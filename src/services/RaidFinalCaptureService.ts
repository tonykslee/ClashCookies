import { dozzleLog } from "../helper/dozzleLogger";
import { formatError } from "../helper/formatError";
import type { ClanCapitalRaidSeason, CoCService } from "./CoCService";
import { runWithCoCQueueContext } from "./CoCQueueContext";
import { heldClans } from "./GuildClanHold";
import { collectionGuildIds } from "./GuildCollectionAccess";
import { isRaidClanAuthorized } from "./RaidClanAuthorization";
import { isActivePollingMode, resolveRuntimeEnvironment } from "./PollingModeService";
import { normalizeAttackSections, parseRaidSeasonTimeMs } from "./RaidDashboardService";
import { persistRaidDistrictHitHistoryFromAttackSections } from "./RaidDistrictHitHistoryService";
import { persistRaidMemberWeekendRecords } from "./RaidMemberWeekendRecordService";
import { prisma } from "../prisma";
import { resolveRaidEvidenceFinality, isRaidSeasonFinalized } from "./RaidSeasonFinality";
import { listRaidTrackedClansForDisplay, normalizeRaidTrackedClanTag } from "./RaidTrackedClanService";
import { runtimeLifecycle } from "./RuntimeLifecycle";
import { SettingsService } from "./SettingsService";

export const RAID_FINAL_CAPTURE_STATE_KEY = "raid.final-capture.v1";
export const RAID_FINAL_CAPTURE_INTERVAL_MS = 15 * 60 * 1000;

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
/** The API needs a moment after a weekend closes before it reports the season as ended. */
const FIRST_ATTEMPT_DELAY_MS = 10 * MINUTE_MS;
/** Waits after each unsuccessful attempt. The last attempt falls about three days after the weekend. */
export const RAID_FINAL_CAPTURE_RETRY_DELAYS_MS = [
  15 * MINUTE_MS,
  HOUR_MS,
  3 * HOUR_MS,
  6 * HOUR_MS,
  12 * HOUR_MS,
  24 * HOUR_MS,
  24 * HOUR_MS,
];
export const RAID_FINAL_CAPTURE_MAX_ATTEMPTS = RAID_FINAL_CAPTURE_RETRY_DELAYS_MS.length + 1;

type ClanCaptureState = { attempts: number; nextAttemptAt: string; guildIds: string[] };
type CaptureState = { weekendStart: string; clans: Record<string, ClanCaptureState> };

export type RaidFinalCaptureCounts = { fetched: number; captured: number; incomplete: number; failed: number };

/** Purpose: the newest Friday-to-Monday raid weekend (07:00 UTC) that has already closed. */
export function latestCompletedRaidWeekend(nowMs: number): { startMs: number; endMs: number } {
  const now = new Date(nowMs);
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  let endMs = today - ((now.getUTCDay() + 6) % 7) * DAY_MS + 7 * HOUR_MS;
  if (endMs > nowMs) endMs -= 7 * DAY_MS;
  return { startMs: endMs - 3 * DAY_MS, endMs };
}

/** Unreadable state starts the weekend again: capture writes are idempotent and attempts stay bounded. */
function parseState(raw: string | null, weekendStart: string): CaptureState {
  try {
    const state = JSON.parse(raw ?? "") as CaptureState;
    if (state?.weekendStart === weekendStart && state.clans && typeof state.clans === "object") return state;
  } catch {
    // Missing or malformed: nothing has been captured as far as we can tell.
  }
  return { weekendStart, clans: {} };
}

/**
 * Purpose: store final evidence for each completed raid weekend without anyone opening /raids. Each
 * clan is fetched once and written only to servers authorized for it (`RaidClanAuthorization`); anything
 * missing or incomplete is retried on a bounded schedule that survives restarts.
 */
export class RaidFinalCaptureService {
  private timer: ReturnType<typeof setInterval> | null = null;
  private inFlight = false;

  constructor(
    private readonly cocService: Pick<CoCService, "getClanCapitalRaidSeasons">,
    private readonly settings: Pick<SettingsService, "get" | "set"> = new SettingsService(),
    private readonly env: NodeJS.ProcessEnv = process.env,
  ) {}

  private isOwner(): boolean {
    return isActivePollingMode(this.env) && resolveRuntimeEnvironment(this.env) === "prod";
  }

  start(): boolean {
    if (!this.isOwner() || this.timer) return false;
    const tick = () => {
      void runtimeLifecycle
        .run(() => this.runCycle())
        .catch((error) => dozzleLog.error(`[raid-final-capture] event=cycle_failed error=${formatError(error)}`));
    };
    tick();
    this.timer = runtimeLifecycle.setInterval(tick, RAID_FINAL_CAPTURE_INTERVAL_MS);
    return true;
  }

  async runCycle(nowMs: number = Date.now()): Promise<RaidFinalCaptureCounts> {
    const counts: RaidFinalCaptureCounts = { fetched: 0, captured: 0, incomplete: 0, failed: 0 };
    if (!this.isOwner() || this.inFlight) return counts;
    this.inFlight = true;
    try {
      const weekend = latestCompletedRaidWeekend(nowMs);
      if (nowMs < weekend.endMs + FIRST_ATTEMPT_DELAY_MS) return counts;
      const guildIds = await collectionGuildIds();
      if (!guildIds?.length) return counts;

      const weekendStart = new Date(weekend.startMs).toISOString();
      const state = parseState(await this.settings.get(RAID_FINAL_CAPTURE_STATE_KEY), weekendStart);
      // Clans servers list for themselves, captured for those servers only.
      const listed = new Map<string, Set<string>>();
      // Servers that list a clan they are held for get nothing for it, registered or not.
      const holding = new Map<string, Set<string>>();
      const isHeld = await heldClans();
      for (const row of await prisma.guildClan.findMany({ select: { guildId: true, clanTag: true } })) {
        const tag = normalizeRaidTrackedClanTag(row.clanTag);
        const into = isHeld(row.guildId, row.clanTag) ? holding : listed;
        if (tag) into.set(tag, (into.get(tag) ?? new Set()).add(row.guildId));
      }
      const tracked = (await listRaidTrackedClansForDisplay()).map((row) => row.clanTag);
      const trackedTags = new Set(tracked.map((tag) => normalizeRaidTrackedClanTag(tag)));
      for (const clanTag of [...tracked, ...[...listed.keys()].filter((tag) => !trackedTags.has(tag))]) {
        const listedBy = listed.get(normalizeRaidTrackedClanTag(clanTag) ?? "") ?? new Set<string>();
        const registered = trackedTags.has(normalizeRaidTrackedClanTag(clanTag));
        const clan = state.clans[clanTag] ?? { attempts: 0, nextAttemptAt: new Date(0).toISOString(), guildIds: [] };
        const pending = guildIds.filter(
          (guildId) =>
            !clan.guildIds.includes(guildId) &&
            !holding.get(normalizeRaidTrackedClanTag(clanTag) ?? "")?.has(guildId) &&
            (listedBy.has(guildId) || (registered && isRaidClanAuthorized(guildId, clanTag, this.env))),
        );
        if (pending.length === 0 || clan.attempts >= RAID_FINAL_CAPTURE_MAX_ATTEMPTS) continue;
        if (nowMs < Date.parse(clan.nextAttemptAt)) continue;

        // Saved before fetching, so a crash or restart mid-attempt cannot loop on the API.
        const delay = RAID_FINAL_CAPTURE_RETRY_DELAYS_MS[clan.attempts] ?? 0;
        clan.attempts += 1;
        clan.nextAttemptAt = new Date(nowMs + delay).toISOString();
        state.clans[clanTag] = clan;
        await this.save(state);

        try {
          counts.fetched += 1;
          const season = await this.fetchEndedSeason(clanTag, weekend.startMs, nowMs);
          const done = season ? await this.persist(clanTag, season, pending, new Date(nowMs), listedBy) : [];
          clan.guildIds.push(...done);
          if (done.length === pending.length) {
            counts.captured += 1;
            await this.save(state);
          } else {
            counts.incomplete += 1;
            dozzleLog.warn(
              `[raid-final-capture] event=incomplete clan=${clanTag} weekend=${weekendStart} reason=${season ? "partial_payload" : "not_ended"} attempt=${clan.attempts}/${RAID_FINAL_CAPTURE_MAX_ATTEMPTS}`,
            );
            await this.save(state);
          }
        } catch (error) {
          counts.failed += 1;
          dozzleLog.warn(
            `[raid-final-capture] event=failed clan=${clanTag} weekend=${weekendStart} attempt=${clan.attempts}/${RAID_FINAL_CAPTURE_MAX_ATTEMPTS} error=${formatError(error)}`,
          );
        }
      }
      if (counts.fetched > 0) {
        dozzleLog.info(
          `[raid-final-capture] event=cycle_complete weekend=${weekendStart} fetched=${counts.fetched} captured=${counts.captured} incomplete=${counts.incomplete} failed=${counts.failed}`,
        );
      }
      return counts;
    } finally {
      this.inFlight = false;
    }
  }

  private save(state: CaptureState): Promise<unknown> {
    return this.settings.set(RAID_FINAL_CAPTURE_STATE_KEY, JSON.stringify(state));
  }

  private async fetchEndedSeason(
    clanTag: string,
    startMs: number,
    nowMs: number,
  ): Promise<ClanCapitalRaidSeason | null> {
    // Two seasons, because the next weekend may already be listed ahead of the one being captured.
    const seasons = await runWithCoCQueueContext({ priority: "background", source: "raid_final_capture" }, () =>
      this.cocService.getClanCapitalRaidSeasons(clanTag, 2),
    );
    return (
      seasons.find((season) => {
        const start = parseRaidSeasonTimeMs(season.startTime);
        const end = parseRaidSeasonTimeMs(season.endTime);
        return (
          start !== null && end !== null && Math.abs(start - startMs) < DAY_MS && end <= nowMs &&
          isRaidSeasonFinalized(season)
        );
      }) ?? null
    );
  }

  /** Purpose: write one payload to each guild and return the guilds that now hold complete evidence. */
  private async persist(
    clanTag: string,
    season: ClanCapitalRaidSeason,
    guildIds: string[],
    observedAt: Date,
    listedBy: Set<string>,
  ): Promise<string[]> {
    const attackSections = normalizeAttackSections(season);
    const final = resolveRaidEvidenceFinality(season, attackSections);
    const raidSeasonStartTime = new Date(parseRaidSeasonTimeMs(season.startTime) as number);
    const raidSeasonEndTime = new Date(parseRaidSeasonTimeMs(season.endTime) as number);
    const done: string[] = [];
    for (const guildId of guildIds) {
      const input = { guildId, sourceClanTag: clanTag, raidSeasonStartTime, observedAt };
      try {
        await persistRaidDistrictHitHistoryFromAttackSections({ ...input, attackSections, final: final.hits });
        await persistRaidMemberWeekendRecords({
          ...input,
          raidSeasonEndTime,
          season,
          final: final.members,
          serverListed: listedBy.has(guildId),
        });
        if (final.hits && final.members) done.push(guildId);
      } catch (error) {
        // One guild's write failure must not lose the payload for the others.
        dozzleLog.warn(
          `[raid-final-capture] event=persist_failed guild=${guildId} clan=${clanTag} error=${formatError(error)}`,
        );
      }
    }
    return done;
  }
}
