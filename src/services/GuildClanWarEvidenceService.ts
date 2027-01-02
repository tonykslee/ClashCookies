import { prisma } from "../prisma";
import type { ClanWar } from "../generated/coc-api";
import { formatError } from "../helper/formatError";
import { hasCompleteWarLineups } from "../helper/warLineup";
import { runFetchTelemetryBatch } from "../helper/fetchTelemetry";
import { botPollJobStatusService } from "./BotPollJobStatusService";
import { isDuskEarningRuntime } from "./DuskEarningPolicy";
import { runWithCoCQueueContext } from "./CoCQueueContext";
import { isCoCQueueSkippedError } from "./CoCRequestQueueService";
import type { CoCService } from "./CoCService";
import { CwlFetchCycleCache } from "./CwlFetchCycleCache";
import { cwlStateService } from "./CwlStateService";
import { heldClans, recordHeldClans } from "./GuildClanHold";
import { collectionGuildIds } from "./GuildCollectionAccess";
import { guildSetupService } from "./GuildSetupService";
import { GuildClanSource, recordGuildClanMembers } from "./GuildClanActivityEvidenceService";
import { runtimeLifecycle } from "./RuntimeLifecycle";
import { parseCocTime } from "./war-events/core";

export const GUILD_CLAN_WAR_INTERVAL_MS = 15 * 60 * 1000;
/** Upper bound on clans polled per pass, one Clash API call each. */
export const GUILD_CLAN_WAR_POLL_LIMIT = 100;
export const GUILD_CLAN_CWL_LAST_DAY = 12;
/** Queue source of every read, and the `BotPollJobStatus` row that reports each pass. */
export const GUILD_CLAN_EVIDENCE_JOB_KEY = "server_clan_evidence_cycle";
/** Reads still waiting this long after a pass began are dropped, so a slow pass ends before the next is due. */
const PASS_DEADLINE_MS = GUILD_CLAN_WAR_INTERVAL_MS - 60_000;
const REPORTED_CLAN_LIMIT = 10;

export type GuildClanEvidenceSource = "war" | "cwl" | "members";
/**
 * `answered`: the game answered, including "no war now". `unavailable`: it answered that there is nothing to read (a
 * private war log, or a clan it does not know). `failed`: no usable answer, or it could not be stored.
 */
type SourceCounts = { answered: number; unavailable: number; failed: number };
export type GuildClanEvidenceReport = {
  /** Clans whose reads were attempted. */
  polled: number;
  failed: number;
  /** Clans left for the next pass because this one ran out of time. */
  deferred: number;
  sources: Record<GuildClanEvidenceSource, SourceCounts>;
  failedClanTags: string[];
  /** Why nothing could be decided; absent when the pass ran. */
  skipped?: "joined_servers_unknown";
};

function emptyReport(): GuildClanEvidenceReport {
  const counts = () => ({ answered: 0, unavailable: 0, failed: 0 });
  return { polled: 0, failed: 0, deferred: 0, sources: { war: counts(), cwl: counts(), members: counts() }, failedClanTags: [] };
}

/** Dusk's own rejected key carries no status, so a 403 on a war read is the clan's private war log. */
const hasStatus = (error: unknown, status: number) => (error as { status?: unknown } | null)?.status === status;

type CurrentWarSource = { getCurrentWar(tag: string): Promise<ClanWar | null> };

/**
 * Purpose: keep each pass within the limit while every listed clan still gets its turn. A pass continues from
 * `resumeFrom`; without it, as after a restart, the time picks the slice. `clanTags` must be in ascending order.
 */
export function guildClanPollSlice(
  clanTags: string[],
  now: Date,
  limit = GUILD_CLAN_WAR_POLL_LIMIT,
  resumeFrom: string | null = null,
): string[] {
  let start = 0;
  if (resumeFrom) {
    // The clan may have been removed since; the one after it is next. Past the end, start over.
    start = Math.max(0, clanTags.findIndex((clanTag) => clanTag >= resumeFrom));
  } else if (clanTags.length > limit) {
    start = (Math.floor(now.getTime() / GUILD_CLAN_WAR_INTERVAL_MS) * limit) % clanTags.length;
  }
  return [...clanTags.slice(start), ...clanTags.slice(0, start)].slice(0, limit);
}

/** Whether an attack lacks its order or result. */
const hasIncompleteAttack = (war: ClanWar) =>
  (war.clan?.members ?? []).some((member) =>
    member.attacks?.some((attack) => attack.order == null || attack.stars == null || attack.destructionPercentage == null),
  );

/**
 * Purpose: store one observed war of a server clan. Idempotent: the lineup and each attack are written once, and an
 * ended war never goes back to in progress. Preparation, unreadable wars and wars without both full lineups write
 * nothing. A finished war with an incomplete attack stays in progress, which readers treat as incomplete, so nobody is
 * shown as having missed it.
 */
export async function recordGuildClanWar(clanTag: string, war: ClanWar | null, now = new Date()): Promise<boolean> {
  const observedState = String(war?.state ?? "");
  if (observedState !== "inWar" && observedState !== "warEnded") return false;
  const warStartTime = parseCocTime(war?.startTime);
  const warEndTime = parseCocTime(war?.endTime);
  const teamSize = war?.teamSize;
  const attacksPerMember = war?.attacksPerMember;
  if (!warStartTime || !warEndTime || !teamSize || !attacksPerMember) return false;
  if (!war || !hasCompleteWarLineups(war, (tag) => tag.trim())) return false;

  const state = hasIncompleteAttack(war) ? "inWar" : observedState;
  const key = { clanTag, warStartTime };
  const defenders = new Map((war?.opponent?.members ?? []).map((member) => [member.tag, member]));
  const members = (war?.clan?.members ?? []).flatMap((member) =>
    member.tag ? [{ ...member, tag: member.tag }] : [],
  );
  const data = {
    warEndTime,
    teamSize,
    attacksPerMember,
    opponentTag: war?.opponent?.tag ?? null,
    // Left as stored when the game omits them; null means never observed.
    clanStars: war?.clan?.stars,
    opponentStars: war?.opponent?.stars,
  };

  await prisma.$transaction(async (tx) => {
    const existing = await tx.guildClanWar.findUnique({
      where: { clanTag_warStartTime: key },
      select: { state: true },
    });
    await tx.guildClanWar.upsert({
      where: { clanTag_warStartTime: key },
      create: { ...key, ...data, state },
      update: { ...data, state: existing?.state === "warEnded" ? "warEnded" : state },
    });
    await tx.guildClanWarMember.createMany({
      data: members.map((member) => ({
        ...key,
        playerTag: member.tag,
        playerName: member.name ?? null,
        mapPosition: member.mapPosition ?? null,
        townHall: member.townhallLevel ?? null,
      })),
      skipDuplicates: true,
    });
    await tx.guildClanWarAttack.createMany({
      data: members.flatMap((member) =>
        (member.attacks ?? []).flatMap((attack) => {
          if (attack.order == null || attack.stars == null || attack.destructionPercentage == null) return [];
          const defender = defenders.get(attack.defenderTag);
          return [
            {
              ...key,
              playerTag: member.tag,
              attackOrder: attack.order,
              defenderTag: attack.defenderTag ?? null,
              defenderPosition: defender?.mapPosition ?? null,
              defenderTownHall: defender?.townhallLevel ?? null,
              stars: attack.stars,
              destruction: attack.destructionPercentage,
              firstSeenAt: observedState === "inWar" ? now : null,
            },
          ];
        }),
      ),
      skipDuplicates: true,
    });
  });
  return true;
}

/** Purpose: read and store one clan's regular war. Throws when the answer cannot be used. */
async function collectWar(coc: CurrentWarSource, clanTag: string, now: Date): Promise<"answered" | "unavailable"> {
  let war: ClanWar | null;
  try {
    war = await coc.getCurrentWar(clanTag);
  } catch (error) {
    if (hasStatus(error, 403)) return "unavailable";
    throw error;
  }
  const state = String(war?.state ?? "");
  if (!war || state === "accessDenied" || state === "clanNotFound") return "unavailable";
  if (!state) throw new Error("war answer has no state");
  if (!(await recordGuildClanWar(clanTag, war, now)) && (state === "inWar" || state === "warEnded")) {
    throw new Error("war answer is incomplete");
  }
  // The rest is stored; the missing part is left out until the game gives it.
  if (hasIncompleteAttack(war)) throw new Error("war answer has an incomplete attack");
  return "answered";
}

/**
 * The clan after the last one read, when a pass did not reach the whole list. The next pass starts there, so every
 * clan gets its turn. After a restart the time of day picks the start instead.
 */
let resumeAt: string | null = null;

/**
 * Purpose: admit waiting servers, then one bounded pass over the clans listed by servers in `collectionGuildIds`. Regular wars are read for competitive clans only; CWL and
 * members for every listed clan. CWL reuses the existing CWL history; raid weekends and Clan Games come from the
 * existing raid capture and linked-player snapshots. A failing source never stops the others. Every read needs the
 * caller's queue context; `startGuildClanWarScheduler` sets it.
 */
export async function collectGuildClanEvidence(
  coc: CurrentWarSource & GuildClanSource,
  now = new Date(),
  onPromoted?: (guildId: string) => Promise<unknown>,
): Promise<GuildClanEvidenceReport> {
  const report = emptyReport();
  try {
    for (const guildId of await guildSetupService.promoteWaitlisted()) {
      console.info(`[guild-setup] event=waitlist_promoted guild=${guildId}`);
      // Commands and the welcome catch up without holding up collection.
      void onPromoted?.(guildId).catch((error) => {
        console.warn(`[guild-setup] event=waitlist_follow_up_failed guild=${guildId} error=${String(error)}`);
      });
    }
  } catch (error) {
    // Waiting servers stay waiting; turned-on servers are still collected.
    console.warn(`[guild-setup] event=waitlist_failed error=${String(error)}`);
  }
  const guildIds = await collectionGuildIds();
  if (!guildIds) return { ...report, skipped: "joined_servers_unknown" };
  if (!guildIds.length) return report;
  const listed = await prisma.guildClan.findMany({
    where: { guildId: { in: guildIds } },
    select: { guildId: true, clanTag: true, type: true },
    orderBy: { clanTag: "asc" },
  });
  const isHeld = await heldClans();
  // A held server's listing asks for nothing; another server listing the same clan still does.
  const rows = listed.filter((row) => !isHeld(row.guildId, row.clanTag));
  try {
    await recordHeldClans(listed.filter((row) => isHeld(row.guildId, row.clanTag)), now);
  } catch (error) {
    console.warn(`[guild-clan] event=held_clans_not_noted error=${String(error)}`);
  }
  const competitive = new Set(rows.filter((row) => row.type === "COMPETITIVE").map((row) => row.clanTag));
  const clanTags = [...new Set(rows.map((row) => row.clanTag))];
  if (clanTags.length > GUILD_CLAN_WAR_POLL_LIMIT) {
    console.warn(`[guild-clan] event=poll_limit_reached limit=${GUILD_CLAN_WAR_POLL_LIMIT}`);
  }
  const slice = guildClanPollSlice(clanTags, now, GUILD_CLAN_WAR_POLL_LIMIT, resumeAt);
  const last = slice.at(-1);
  resumeAt = last && slice.length < clanTags.length ? clanTags[(clanTags.indexOf(last) + 1) % clanTags.length]! : null;
  // Clans in the same CWL group share its wars, so each war is read once per pass.
  const cwlFetchCycleCache = new CwlFetchCycleCache(coc as unknown as CoCService);
  for (const clanTag of slice) {
    let outOfTime = false;
    const attempt = async (source: GuildClanEvidenceSource, work: () => Promise<"answered" | "unavailable">) => {
      if (outOfTime) return;
      try {
        report.sources[source][await work()] += 1;
      } catch (error) {
        if (isCoCQueueSkippedError(error)) {
          outOfTime = true;
          return;
        }
        // A failure leaves the evidence unknown rather than recording a guess.
        report.failed += 1;
        report.sources[source].failed += 1;
        if (!report.failedClanTags.includes(clanTag) && report.failedClanTags.length < REPORTED_CLAN_LIMIT) {
          report.failedClanTags.push(clanTag);
        }
        console.warn(`[guild-clan] event=source_failed source=${source} clan=${clanTag} error=${formatError(error)}`);
      }
    };
    if (competitive.has(clanTag)) await attempt("war", () => collectWar(coc, clanTag, now));
    // CWL sign-up, preparation and battle days all fall inside the first days of a month (UTC).
    if (now.getUTCDate() <= GUILD_CLAN_CWL_LAST_DAY) {
      await attempt("cwl", async () => {
        const { fetchFailures } = await cwlStateService.refreshTrackedCwlStateForClan({
          cocService: coc as unknown as CoCService,
          cwlFetchCycleCache,
          clanTag,
          nowMs: now.getTime(),
        });
        // That service keeps what it could read and reports the rest instead of throwing.
        if (fetchFailures?.length) throw fetchFailures[0]!.error;
        return "answered";
      });
    }
    await attempt("members", async () => {
      const clan = await coc.getClan(clanTag).catch((error: unknown) => {
        if (hasStatus(error, 404)) return null;
        throw error;
      });
      if (!clan) return "unavailable";
      const { memberList } = clan;
      if (!Array.isArray(memberList)) throw new Error("clan answer has no member list");
      const incomplete = await recordGuildClanMembers(clanTag, memberList, now);
      if (incomplete) throw new Error(`clan answer has incomplete members count=${incomplete}`);
      return "answered";
    });
    if (outOfTime) {
      // The pass is past its deadline, so the queue would drop every later read unsent too.
      resumeAt = clanTag;
      report.deferred = slice.length - report.polled;
      break;
    }
    report.polled += 1;
  }
  return report;
}

const jobStatus = (startedAtMs: number) => ({
  displayName: "Server clan evidence",
  intervalMs: GUILD_CLAN_WAR_INTERVAL_MS,
  nextDueAt: new Date(startedAtMs + GUILD_CLAN_WAR_INTERVAL_MS),
});

/** Purpose: show a finished pass in `/bot poll-status` as what it was: failed or left-out work is never a success. */
async function recordPass(startedAtMs: number, report: GuildClanEvidenceReport): Promise<void> {
  const { failed, polled, deferred, sources, skipped } = report;
  const reason = skipped ?? (deferred ? `clans_deferred=${deferred}` : undefined);
  const status = { ...jobStatus(startedAtMs), metadata: { ...report, ...(reason ? { reason } : {}) } };
  if (failed) {
    const bySource = (["war", "cwl", "members"] as const)
      .filter((source) => sources[source].failed)
      .map((source) => `${source}_failed=${sources[source].failed}`);
    await botPollJobStatusService.markFailed(
      GUILD_CLAN_EVIDENCE_JOB_KEY,
      new Error(`partial: ${bySource.join(" ")} clans=${polled}`),
      status,
    );
  } else if (reason) {
    await botPollJobStatusService.markSkipped(GUILD_CLAN_EVIDENCE_JOB_KEY, status);
  } else {
    await botPollJobStatusService.markSucceeded(GUILD_CLAN_EVIDENCE_JOB_KEY, status);
  }
}

/** Purpose: a status row that cannot be written must not stop collection. */
const saveStatus = (write: Promise<unknown>) =>
  write.catch((error) => console.warn(`[guild-clan] event=status_not_recorded error=${formatError(error)}`));

let running = false;

/**
 * Purpose: poll every 15 minutes, only on the production-active runtime. This is the entry point that gives every
 * read its place in the shared Clash request queue: background, dropped unsent when the pass runs out of time.
 */
export function startGuildClanWarScheduler(
  coc: CurrentWarSource & GuildClanSource,
  env: NodeJS.ProcessEnv = process.env,
  onPromoted?: (guildId: string) => Promise<unknown>,
): boolean {
  if (!isDuskEarningRuntime(env)) return false;
  const runOnce = async () => {
    if (running) return;
    running = true;
    const startedAtMs = Date.now();
    try {
      await saveStatus(botPollJobStatusService.markStarted(GUILD_CLAN_EVIDENCE_JOB_KEY, jobStatus(startedAtMs)));
      const report = await runWithCoCQueueContext(
        {
          priority: "background",
          source: GUILD_CLAN_EVIDENCE_JOB_KEY,
          scheduledAtMs: startedAtMs,
          nextScheduledAtMs: startedAtMs + GUILD_CLAN_WAR_INTERVAL_MS,
          freshnessDeadlineMs: startedAtMs + PASS_DEADLINE_MS,
        },
        () =>
          runFetchTelemetryBatch(GUILD_CLAN_EVIDENCE_JOB_KEY, () =>
            collectGuildClanEvidence(coc, new Date(startedAtMs), onPromoted),
          ),
      );
      await saveStatus(recordPass(startedAtMs, report));
      const sources = Object.entries(report.sources)
        .map(([source, count]) => `${source}=${count.answered}/${count.unavailable}/${count.failed}`)
        .join(" ");
      console.info(
        `[guild-clan] event=run polled=${report.polled} failed=${report.failed} deferred=${report.deferred} answered/unavailable/failed: ${sources}${report.skipped ? ` skipped=${report.skipped}` : ""}`,
      );
    } catch (error) {
      await saveStatus(botPollJobStatusService.markFailed(GUILD_CLAN_EVIDENCE_JOB_KEY, error, jobStatus(startedAtMs)));
      console.error(`[guild-clan] event=run_failed error=${formatError(error)}`);
    } finally {
      running = false;
    }
  };
  runtimeLifecycle.setInterval(() => void runOnce(), GUILD_CLAN_WAR_INTERVAL_MS);
  void runOnce();
  return true;
}
