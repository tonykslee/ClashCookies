import { prisma } from "../prisma";
import { normalizeClashTagWithHash } from "../helper/clashTag";
import { buildAccountDisplayRows } from "./AccountDisplayService";
import { applyLiveStatus, resetAccountProfileLiveCacheForTest } from "./AccountProfileLiveService";
import { evictOldest, liveReadAdmission, startLiveRead, type LiveReadScope } from "./LiveReadAdmission";
import { ActivitySignalService } from "./ActivitySignalService";
import type { CoCService } from "./CoCService";
import { resolveCurrentCwlSeasonKey } from "./CwlRegistryService";
import { listPlayerLinksForDiscordUser } from "./PlayerLinkService";
import { buildTodoAccountStatus, type TodoAccountStatus } from "./TodoService";
import { resolveRaidWeekendWindow } from "./TodoSnapshotService";
import { parseCocTime } from "./war-events/core";
import { listVerifiedWeights, type WeightLabVillage } from "./WeightLabHistoryService";
import { totalWarWeight } from "./weightLabCheck";
import { isWeightLabEnabled } from "./web/WeightLabWebServer";

/**
 * Reads behind `/account`, one loader per page so nothing expensive runs before its page opens. It owns no state.
 * Callers prove ownership first; `recordGuildIds` is empty when the viewer may not see server records.
 */

const LIVE_TTL_MS = 60_000;
const LIVE_CACHE_LIMIT = 500;
const HISTORY_LIMIT = 8;

/** Purpose: two record servers store the same event once each; keep the first of every natural key. */
function uniqueBy<T>(rows: T[], key: (row: T) => string): T[] {
  return [...new Map(rows.map((row) => [key(row), row])).values()];
}

type IntervalRow = {
  clanTag: string;
  firstObservedAt: Date;
  lastObservedAt: Date;
  endedAt: Date | null;
  endReason: "TRANSFERRED" | "DEPARTED" | "TRACKING_STOPPED" | null;
};

/** Purpose: one membership per stay, however many record servers observed it. Oldest first. */
function mergeStays(rows: IntervalRow[]): IntervalRow[] {
  const stays: IntervalRow[] = [];
  for (const row of [...rows].sort((a, b) => a.firstObservedAt.getTime() - b.firstObservedAt.getTime())) {
    const stay = stays.find((s) => s.clanTag === row.clanTag && (s.endedAt === null || row.firstObservedAt < s.endedAt));
    if (!stay) {
      stays.push({ ...row });
      continue;
    }
    if (row.lastObservedAt > stay.lastObservedAt) stay.lastObservedAt = row.lastObservedAt;
    if (row.endedAt === null || (stay.endedAt !== null && row.endedAt > stay.endedAt)) {
      stay.endedAt = row.endedAt;
      stay.endReason = row.endReason;
    }
  }
  return stays;
}

export type LivePlayer = {
  name?: string;
  townHallLevel?: number;
  expLevel?: number;
  trophies?: number;
  warStars?: number;
  leagueTier?: { name?: string | null } | null;
  clan?: { tag?: string; name?: string };
  reportedDonations?: number | null;
  donationsReceived?: number;
  achievements?: Array<{ name?: string; value?: number }>;
  troops?: LiveUnit[];
  spells?: LiveUnit[];
  heroes?: Array<LiveUnit & { equipment?: LiveUnit[] }>;
  heroEquipment?: LiveUnit[];
};
export type LiveUnit = { name?: string; level?: number; maxLevel?: number; village?: string };

const liveCache = new Map<string, { at: number; player: Promise<LivePlayer | null> }>();

export function resetAccountProfileCacheForTest(): void {
  raidLogs.clear();
  liveCache.clear();
  resetAccountProfileLiveCacheForTest();
}

/** Purpose: one shared, short-lived live player read, so switching pages does not repeat the game API call. */
export async function loadLivePlayer(cocService: CoCService, tag: string, scope?: LiveReadScope): Promise<LivePlayer | null> {
  const cached = liveCache.get(tag);
  if (cached && Date.now() - cached.at < LIVE_TTL_MS) {
    scope?.onRead?.(cached.at);
    return cached.player;
  }
  liveCache.delete(tag);
  evictOldest(liveCache, LIVE_CACHE_LIMIT);
  const player: Promise<LivePlayer | null> = startLiveRead<LivePlayer | null>(scope, () => cocService.getPlayerRaw(tag))
    .catch(() => null)
    .then((value: LivePlayer | null) => {
      // A failed read is not cached; the next press tries again.
      if (!value) liveCache.delete(tag);
      return value;
    });
  const at = Date.now();
  liveCache.set(tag, { at, player });
  scope?.onRead?.(at);
  return player;
}

export type OwnedAccount = { tag: string; name: string };

/** Purpose: the accounts the viewer holds right now; every private read depends on this. */
export async function listOwnedAccounts(discordUserId: string): Promise<OwnedAccount[]> {
  const links = await listPlayerLinksForDiscordUser({ discordUserId });
  return links.flatMap((link) => {
    const tag = normalizeClashTagWithHash(link.playerTag);
    return tag ? [{ tag, name: link.linkedName?.trim() || tag }] : [];
  });
}

export type ProfileWeight =
  | { kind: "verified" | "recorded" | "estimated"; value: number; source: string; at: Date | null }
  | { kind: "none" };

export type SavedVillage = { savedAt: Date; village: WeightLabVillage } | null;

/** Purpose: the war weight Dusk holds for an owned account, labelled by how it is known, plus the saved village. */
export async function loadProfileWeight(input: {
  discordUserId: string;
  tag: string;
  linkedName: string;
  recordGuildIds: string[];
}): Promise<{ weight: ProfileWeight; village: SavedVillage }> {
  const { discordUserId, tag, recordGuildIds } = input;
  const guildId = recordGuildIds[0] ?? "";
  const lab = isWeightLabEnabled(process.env);
  const [rows, verified, saved] = await Promise.all([
    buildAccountDisplayRows({ guildId, linkedNameByTag: new Map([[tag, input.linkedName]]), tags: [tag] }).catch(() => []),
    lab ? listVerifiedWeights(discordUserId, [tag]).catch(() => new Map<string, number>()) : new Map<string, number>(),
    lab
      ? prisma.weightLabAnalysis.findFirst({
          where: { discordUserId, playerTag: tag },
          orderBy: [{ createdAt: "desc" }, { id: "desc" }],
          select: { measuredWeight: true, measurementMode: true, townHall: true, createdAt: true, village: true },
        }).catch(() => null)
      : null,
  ]);
  const village = saved ? { savedAt: saved.createdAt, village: saved.village as unknown as WeightLabVillage } : null;

  const checked = verified.get(tag);
  if (checked) {
    return { weight: { kind: "verified", value: checked, source: "Saved in Weight Lab and checked against your village", at: saved?.createdAt ?? null }, village };
  }

  const row = rows[0];
  if (row?.weight && row.weight > 0) {
    const value = row.weight;
    switch (row.weightSource) {
      case "WeightInputDeferment": {
        const deferment = await prisma.weightInputDeferment.findFirst({
          where: { guildId, playerTag: tag, status: "open" }, orderBy: { createdAt: "desc" }, select: { createdAt: true },
        });
        return { weight: { kind: "estimated", value, source: "Entered by clan staff and not confirmed yet", at: deferment?.createdAt ?? null }, village };
      }
      case "FwaPlayerCatalog":
        return { weight: { kind: "estimated", value, source: "FWA player catalogue", at: null }, village };
      case "ExternalPlayerWeightCurrent": {
        const external = await prisma.externalPlayerWeightCurrent.findFirst({ where: { playerTag: tag }, select: { measuredAt: true } });
        return { weight: { kind: "recorded", value, source: "External measurement", at: external?.measuredAt ?? null }, village };
      }
      case "FwaClanMemberCurrent":
      case "FwaClanMemberOffClan": {
        const member = await prisma.fwaClanMemberCurrent.findFirst({
          where: { playerTag: tag }, orderBy: { sourceSyncedAt: "desc" }, select: { sourceSyncedAt: true },
        });
        return { weight: { kind: "recorded", value, source: "FWA clan roster", at: member?.sourceSyncedAt ?? null }, village };
      }
      default:
        return { weight: { kind: "recorded", value, source: "Stored in Dusk", at: null }, village };
    }
  }
  if (saved) return { weight: { kind: "recorded", value: totalWarWeight(saved.measuredWeight, saved.townHall, saved.measurementMode as "auto" | "total" | "storage" | null), source: "Saved in Weight Lab", at: saved.createdAt }, village };
  return { weight: { kind: "none" }, village };
}

export type ProfileHit = { label: string; position: number | null; stars: number | null; destruction: number | null };

export type ProfileTodo = {
  status: TodoAccountStatus;
  /** This season's used CWL hits, newest day first. */
  cwlHits: ProfileHit[];
  cwlRoundDay: number | null;
  /** The one clan the account was observed in for all of clan games; null when that cannot be shown. */
  gamesClan: { tag: string; name: string | null } | null;
};

/** Purpose: CWL rounds this season, keeping the archived row when a day is in both places. */
async function listSeasonCwlRounds(tag: string) {
  const where = { playerTag: tag, season: resolveCurrentCwlSeasonKey() };
  const [history, current] = await Promise.all([
    prisma.cwlRoundMemberHistory.findMany({ where }),
    prisma.cwlRoundMemberCurrent.findMany({ where }),
  ]);
  const byRound = new Map(current.map((row) => [`${row.eventInstanceId}|${row.roundDay}`, row]));
  for (const row of history) byRound.set(`${row.eventInstanceId}|${row.roundDay}`, { ...row, sourceRoundState: null });
  return [...byRound.values()].sort((a, b) => b.roundDay - a.roundDay);
}

/**
 * Changes only the player can cause. Upgrades finish on their own, and trophies, defences and clan moves can change
 * without the player, so none of those count.
 */
const PLAYER_ACTION_SIGNALS = ["donations", "capitalGold", "warStars", "attackWins", "versusBattleWins", "gamesChampion"] as const;

/** Purpose: when Dusk last saw this account do something. Not a login time; null when nothing reliable was seen. */
export async function loadLastObservedActivity(tag: string): Promise<Date | null> {
  const state = await new ActivitySignalService().getState(tag);
  const times = PLAYER_ACTION_SIGNALS.map((key) => state?.signalTimes?.[key])
    .filter((value): value is number => typeof value === "number" && Number.isFinite(value) && value > 0);
  return times.length ? new Date(Math.max(...times)) : null;
}

/**
 * A raid log is read for this page only and written nowhere, so opening a profile cannot change the stored to-do.
 * One read per clan is shared by everyone who asks within the cache time.
 */
const RAID_LOG_TTL_MS = 60_000;
const RAID_LOG_WAIT_MS = 4000;
type RaidLog = Map<string, number> | null;
const raidLogs = new Map<string, { at: number; log: Promise<RaidLog> }>();

/** Attacks by player tag for this weekend; empty when the clan has not started it, null when it could not be read. */
function readRaidLog(clanTag: string, window: { startMs: number; endMs: number }, cocService: CoCService, nowMs: number, scope?: LiveReadScope): Promise<RaidLog> {
  const cached = raidLogs.get(clanTag);
  if (cached && nowMs - cached.at < RAID_LOG_TTL_MS) {
    scope?.onRead?.(cached.at);
    return cached.log;
  }
  raidLogs.delete(clanTag);
  evictOldest(raidLogs, LIVE_CACHE_LIMIT);
  const log = startLiveRead(scope, () => cocService.getClanCapitalRaidSeasons(clanTag, 2)).then((seasons): RaidLog => {
    const season = seasons.find((entry) =>
      parseCocTime(entry.startTime)?.getTime() === window.startMs || parseCocTime(entry.endTime)?.getTime() === window.endMs);
    return new Map((season?.members ?? []).map((member) => [normalizeClashTagWithHash(String(member.tag ?? "")), Number(member.attacks) || 0]));
  }).catch(() => {
    raidLogs.delete(clanTag);
    return null;
  });
  raidLogs.set(clanTag, { at: nowMs, log });
  scope?.onRead?.(nowMs);
  return log;
}

/**
 * Purpose: this weekend's attacks from the raid logs of the clan already on record and the clan the account is in now.
 * Zero is reported only when the current clan's log was read; otherwise the stored answer stands.
 */
export async function readRaidProgress(
  tag: string,
  stored: NonNullable<TodoAccountStatus["raids"]>,
  cocService: CoCService,
  nowMs: number,
  scope?: LiveReadScope,
): Promise<NonNullable<TodoAccountStatus["raids"]>> {
  const window = resolveRaidWeekendWindow(nowMs);
  const live = await loadLivePlayer(cocService, tag, scope);
  const currentClan = normalizeClashTagWithHash(live?.clan?.tag ?? "") || null;
  for (const clanTag of new Set([stored.clanTag, currentClan].filter((clan): clan is string => Boolean(clan)))) {
    const log = await readRaidLog(clanTag, window, cocService, nowMs, scope);
    const used = log?.get(tag);
    const clanName = clanTag === currentClan ? live?.clan?.name ?? null : stored.clanName;
    if (used !== undefined) return { ...stored, used: Math.min(used, stored.max), clanTag, clanName };
    // Not in the current clan's log, and nothing on record says they raided elsewhere.
    if (log && clanTag === currentClan && !stored.used) return { ...stored, used: 0, clanTag, clanName };
  }
  return stored;
}

async function withRaidLog(
  tag: string,
  stored: NonNullable<TodoAccountStatus["raids"]>,
  cocService: CoCService,
  nowMs: number,
  scope?: LiveReadScope,
): Promise<NonNullable<TodoAccountStatus["raids"]>> {
  let timer: NodeJS.Timeout | undefined;
  const result = await Promise.race([
    readRaidProgress(tag, stored, cocService, nowMs, scope).catch(() => stored),
    new Promise<typeof stored>((resolve) => { timer = setTimeout(() => resolve(stored), RAID_LOG_WAIT_MS); }),
  ]);
  clearTimeout(timer);
  return result;
}

/** Purpose: the stored status brought up to date for one account; marked unsure when the player cannot be read. */
async function checkLive(tag: string, status: TodoAccountStatus, cocService: CoCService, nowMs: number, scope: LiveReadScope): Promise<TodoAccountStatus> {
  const player = await loadLivePlayer(cocService, tag);
  if (!player) return { ...status, stale: status.checked };
  const window = resolveRaidWeekendWindow(nowMs);
  const stored = status.raids ?? (!status.checked && window.active
    ? { used: null, max: 6, endsAt: new Date(window.endMs), clanTag: null, clanName: null }
    : null);
  const raids = (stored ? withRaidLog(tag, stored, cocService, nowMs, scope) : Promise.resolve(null)).then((value) => ({
    value,
    // The raid check hands the stored answer straight back when the log could not settle it.
    known: !stored || value !== stored || stored.used === stored.max,
  }));
  return applyLiveStatus({ tag, status, player, cocService, nowMs, raids, scope });
}

/** Purpose: names for clan tags from the clan lists Dusk keeps. */
async function resolveClanNames(tags: string[]): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  if (tags.length === 0) return names;
  const [tracked, cwl, raid] = await Promise.all([
    prisma.trackedClan.findMany({ where: { tag: { in: tags } }, select: { tag: true, name: true } }),
    prisma.cwlTrackedClan.findMany({ where: { tag: { in: tags } }, select: { tag: true, name: true } }),
    prisma.raidTrackedClan.findMany({
      where: { clanTag: { in: [...tags, ...tags.map((tag) => tag.replace(/^#/, ""))] } },
      select: { clanTag: true, name: true },
    }),
  ]);
  for (const row of [...raid.map((r) => ({ tag: r.clanTag, name: r.name })), ...cwl, ...tracked]) {
    const tag = normalizeClashTagWithHash(row.tag);
    if (tag && row.name) names.set(tag, row.name);
  }
  return names;
}

export async function loadProfileTodo(input: {
  discordUserId: string;
  tag: string;
  todoGuildId: string | null;
  recordGuildIds: string[];
  nowMs?: number;
  /** Given when the caller can wait for a live check against the game. */
  cocService?: CoCService;
}): Promise<ProfileTodo | null> {
  const nowMs = input.nowMs ?? Date.now();
  let status = await buildTodoAccountStatus({
    discordUserId: input.discordUserId,
    playerTag: input.tag,
    guildScopeId: input.todoGuildId,
    nowMs,
  });
  if (!status) return null;
  // The status exists only for an account the viewer holds.
  if (input.cocService) status = await checkLive(input.tag, status, input.cocService, nowMs, {
    admit: () => liveReadAdmission.admit(input.discordUserId),
  });

  // Server clan wars keep their attacks in their own table.
  if (status.war && status.war.attacks.length === 0 && status.war.used > 0 && status.war.clanTag) {
    const war = await prisma.guildClanWar.findFirst({ where: { clanTag: status.war.clanTag }, orderBy: { warStartTime: "desc" } });
    if (war && war.warEndTime.getTime() === status.war.endsAt?.getTime()) {
      const attacks = await prisma.guildClanWarAttack.findMany({
        where: { clanTag: war.clanTag, warStartTime: war.warStartTime, playerTag: input.tag },
        orderBy: { attackOrder: "asc" },
      });
      status.war.attacks = attacks.map((a) => ({ position: a.defenderPosition, stars: a.stars, destruction: a.destruction }));
    }
  }

  const rounds = await listSeasonCwlRounds(input.tag);
  const cwlHits = rounds.filter((row) => row.attacksUsed > 0).map((row) => ({
    label: `Day ${row.roundDay}`,
    position: row.defenderPosition,
    stars: row.stars,
    destruction: row.destruction,
  }));
  const cwlRoundDay = status.cwl && rounds.length > 0 ? rounds[0].roundDay : null;

  let gamesClan: ProfileTodo["gamesClan"] = null;
  const startedAt = status.games?.startedAt;
  if (startedAt && input.recordGuildIds.length > 0) {
    // Confirmed only if the one stay covers all of the event, or all of it so far.
    const until = status.games?.ended ? status.games.earningEndsAt?.getTime() ?? nowMs : nowMs;
    const intervals = await prisma.allianceClanMembershipInterval.findMany({
      where: {
        guildId: { in: input.recordGuildIds },
        playerTag: input.tag,
        OR: [{ endedAt: null }, { endedAt: { gt: startedAt } }],
        firstObservedAt: { lte: new Date(nowMs) },
      },
    });
    const stays = mergeStays(intervals);
    const only = stays.length === 1 ? stays[0] : null;
    if (only && only.firstObservedAt <= startedAt && (only.endedAt?.getTime() ?? nowMs) >= until) {
      const names = await resolveClanNames([only.clanTag]);
      gamesClan = { tag: only.clanTag, name: names.get(only.clanTag) ?? null };
    }
  }
  return { status, cwlHits, cwlRoundDay, gamesClan };
}

export type ProfileStats = {
  seasonStart: Date;
  /** Stars in every hit made: three-star hits over hits, from CWL and clan wars that are not FWA wars. */
  cwl: { triples: number; hits: number };
  clanWars: { triples: number; hits: number };
  fwa: { used: number; possible: number } | null;
  capital: { looted: number; weekends: number } | null;
  /** False when server records are hidden from this viewer. */
  records: boolean;
};

function seasonStart(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
}

/** Purpose: this calendar month's war and raid figures from stored evidence only. */
export async function loadProfileStats(input: {
  tag: string;
  recordGuildIds: string[];
  now?: Date;
}): Promise<ProfileStats> {
  const { tag, recordGuildIds } = input;
  const now = input.now ?? new Date();
  const since = seasonStart(now);
  const [rounds, serverAttacks, participationRows, raidRows] = await Promise.all([
    listSeasonCwlRounds(tag),
    prisma.guildClanWarAttack.findMany({ where: { playerTag: tag, warStartTime: { gte: since } } }),
    recordGuildIds.length
      ? prisma.clanWarParticipation.findMany({ where: { guildId: { in: recordGuildIds }, playerTag: tag, warStartTime: { gte: since } } })
      : [],
    recordGuildIds.length
      ? prisma.raidMemberWeekendRecord.findMany({
          where: {
            guildId: { in: recordGuildIds },
            playerTag: { in: [tag, tag.replace(/^#/, "")] },
            evidenceFinal: true,
            raidSeasonStartTime: { gte: since },
            capitalResourcesLooted: { not: null },
          },
        })
      : [],
  ]);

  // A player is in one war at a time, and has one record per raid clan and weekend.
  const participation = uniqueBy(participationRows, (row) => String(row.warStartTime.getTime()));
  const raids = uniqueBy(raidRows, (row) => `${row.sourceClanTag}|${row.raidSeasonStartTime.getTime()}`);

  // Only finished CWL days count; a hit in a running day is still counted, a missed one never is.
  const cwlUsed = rounds.filter((row) => row.attacksUsed > 0);
  const cwl = { hits: cwlUsed.length, triples: cwlUsed.filter((row) => row.stars >= 3).length };

  const finished = serverAttacks.length
    ? await prisma.guildClanWar.findMany({
        where: {
          clanTag: { in: [...new Set(serverAttacks.map((a) => a.clanTag))] },
          warStartTime: { gte: since },
          warEndTime: { lte: now },
        },
        select: { clanTag: true, warStartTime: true },
      })
    : [];
  const finishedKeys = new Set(finished.map((war) => `${war.clanTag}|${war.warStartTime.getTime()}`));
  const serverHits = serverAttacks.filter((a) => finishedKeys.has(`${a.clanTag}|${a.warStartTime.getTime()}`));
  const clanWars = { hits: serverHits.length, triples: serverHits.filter((a) => a.stars >= 3).length };

  const rateWarIds = [...new Set(participation.filter((row) => row.matchType !== "FWA" && row.attacksUsed > 0).map((row) => row.warId))];
  if (rateWarIds.length > 0) {
    const lookups = await prisma.warLookup.findMany({ where: { warId: { in: rateWarIds } }, select: { payload: true } });
    for (const { payload } of lookups) {
      const attacks = (payload as { attacks?: unknown } | null)?.attacks;
      for (const attack of Array.isArray(attacks) ? attacks : []) {
        const hit = attack as { attackerTag?: unknown; stars?: unknown };
        if (normalizeClashTagWithHash(String(hit.attackerTag ?? "")) !== tag || typeof hit.stars !== "number") continue;
        clanWars.hits += 1;
        if (hit.stars >= 3) clanWars.triples += 1;
      }
    }
  }

  const fwaRows = participation.filter((row) => row.matchType === "FWA");
  const fwa = fwaRows.length
    ? {
        used: fwaRows.reduce((sum, row) => sum + row.attacksUsed, 0),
        possible: fwaRows.reduce((sum, row) => sum + row.attacksUsed + row.attacksMissed, 0),
      }
    : null;
  const capital = raids.length
    ? {
        looted: raids.reduce((sum, row) => sum + (row.capitalResourcesLooted ?? 0), 0),
        weekends: new Set(raids.map((row) => row.raidSeasonStartTime.getTime())).size,
      }
    : null;
  return { seasonStart: since, cwl, clanWars, fwa, capital, records: recordGuildIds.length > 0 };
}

export type ProfileMembership = {
  clanTag: string;
  clanName: string | null;
  firstSeen: Date;
  lastSeen: Date;
  endedAt: Date | null;
  endReason: "TRANSFERRED" | "DEPARTED" | "TRACKING_STOPPED" | null;
};

/** Purpose: the latest observed memberships in tracked clans, oldest first. Null when records are hidden. */
export async function loadProfileHistory(input: { tag: string; recordGuildIds: string[] }): Promise<ProfileMembership[] | null> {
  if (input.recordGuildIds.length === 0) return null;
  const rows = await prisma.allianceClanMembershipInterval.findMany({
    where: { guildId: { in: input.recordGuildIds }, playerTag: input.tag },
    orderBy: { firstObservedAt: "desc" },
    // One extra stay, per record server, tells whether the oldest one shown was a join.
    take: (HISTORY_LIMIT + 1) * input.recordGuildIds.length,
  });
  const names = await resolveClanNames([...new Set(rows.map((row) => row.clanTag))]);
  return mergeStays(rows).slice(-(HISTORY_LIMIT + 1)).map((row) => ({
    clanTag: row.clanTag,
    clanName: names.get(row.clanTag) ?? null,
    firstSeen: row.firstObservedAt,
    lastSeen: row.lastObservedAt,
    endedAt: row.endedAt,
    endReason: row.endReason,
  }));
}
