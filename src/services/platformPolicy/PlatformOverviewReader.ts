/**
 * What the owner console's Servers and Clans screens show: stored evidence only, read in one bounded batch per table.
 * No Discord client, no CoC service, no writes. Each part that cannot be read is null (or flagged unknown) on its
 * own, and nothing unread or unobserved is reported as clear.
 */
import { prisma } from "../../prisma";
import { serverTieStatus, tieFlags } from "../../helper/blacklistTieStatus";
import { normalizeClashTagInput } from "../../helper/clashTag";
import { dozzleLog } from "../../helper/dozzleLogger";
import { formatFwaLineupSimilarity, readCapturedFwaLineupSimilarity } from "../../helper/fwaLineupSimilarityCapture";
import { syncFromFeed, syncFromHistory, type SyncOutcome } from "../../helper/syncOutcome";
import { clanDecisionKey, clanHeld, type ClanDecision, type PolicyDocument } from "./policyDocument";

export type OverviewDb = Pick<
  typeof prisma,
  | "platformPolicyGuild"
  | "guildSetup"
  | "guildClan"
  | "trackedClan"
  | "blacklistClan"
  | "blacklistMemberTie"
  | "blacklistMemberTieCoverage"
  | "clanWarHistory"
  | "fwaClanWarLogCurrent"
  | "syncClanReadinessSnapshot"
  | "linkedClanHealth"
>;

export type ServerOverview = {
  id: string;
  clans: number | null;
  setup: "on" | "waitlisted" | "off" | null;
  ties: {
    status: "flagged" | "clear" | "unknown";
    checkedAt: Date | null;
    /** Only the clans that flag the server. Counts, never who. */
    clans: Array<{ clanTag: string; name: string | null; members: number; leaders: number }>;
  } | null;
};

export type ClanOverview = {
  /** Null only for a home clan while no home server is recorded. */
  guildId: string | null;
  clanTag: string;
  name: string;
  type: "FWA" | "COMPETITIVE";
  home: boolean;
  decision: ClanDecision | "auto";
  check: "held" | "blacklisted" | "allowed" | "clear" | "unknown";
  needsLook: boolean;
  /** From the latest sync capture, or for a clan without one, from its war roster. */
  similar: { short: string; text: string; at: Date; from: "sync" | "war" } | null;
  /** The clan's war lineup figure could not be read. */
  similarUnread?: true;
  /** Oldest first. Null for a war clan that has no syncs, or when they could not be read. */
  syncs: Array<{ outcome: SyncOutcome; at: Date }> | null;
};

export type Overview = {
  blacklistKnown: boolean;
  similarKnown: boolean;
  /** False when the home server's own clan list could not be read. */
  homeKnown: boolean;
  truncated: boolean;
  servers: ServerOverview[] | null;
  clans: ClanOverview[] | null;
};

export const OVERVIEW_CLANS = 500;
const SERVERS = 500;
const LINKED_ROWS = 5_000;
const SYNCS = 5;
/** Enough rows for one clan's wars inside the window below. */
const WARS_PER_CLAN = 40;
const DAY_MS = 24 * 60 * 60_000;
const SYNC_WINDOW_MS = 60 * DAY_MS;
/** A capture older than this is not shown: the roster it compared has likely changed. */
const SIMILAR_WINDOW_MS = 7 * DAY_MS;

/** Purpose: one part of the overview, or null when it cannot be read. */
async function part<T>(name: string, read: () => Promise<T>): Promise<T | null> {
  try {
    return await read();
  } catch {
    dozzleLog.warn(`[owner-console] event=overview_part_unreadable part=${name}`);
    return null;
  }
}

/** Purpose: rows by one string column, keeping their order. */
function groupBy<T>(rows: readonly T[], key: (row: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const group = groups.get(key(row));
    if (group) group.push(row);
    else groups.set(key(row), [row]);
  }
  return groups;
}

/** Purpose: both written forms of a tag; history and feeds are not all stored alike. */
const spellings = (tags: readonly string[]) => tags.flatMap((tag) => [tag, tag.replace(/^#/, "")]);

/** Purpose: each server's recorded setup, clan count and blacklist ties. */
function describeServers(
  ids: readonly string[],
  setups: Array<{ guildId: string; activatedAt: Date | null; waitlistedAt: Date | null }> | null,
  linked: Array<{ guildId: string; preSetup: boolean }> | null,
  blacklist: ReadonlyMap<string, string | null> | null,
  ties: Array<{ guildId: string; clanTag: string; memberCount: number; leaderMemberCount: number }> | null,
  coverage: Array<{ guildId: string; observedAt: Date }> | null,
  now: Date,
): ServerOverview[] {
  const setupOf = new Map(setups?.map((row) => [row.guildId, row]));
  const clansOf = linked && groupBy(linked, (row) => row.guildId);
  const tiesOf = ties && groupBy(ties, (row) => row.guildId);
  const coverageOf = coverage && groupBy(coverage, (row) => row.guildId);
  return ids.map((id) => {
    const setup = setupOf.get(id);
    const own = clansOf?.get(id) ?? [];
    // Servers that linked a clan before setup existed count as turned on.
    const on = !!setup?.activatedAt || own.some((row) => row.preSetup);
    const known = on || (!!setups && !!clansOf);
    const found = tiesOf?.get(id) ?? [];
    return {
      id,
      clans: clansOf ? own.length : null,
      setup: !known ? null : on ? "on" : setup?.waitlistedAt ? "waitlisted" : "off",
      ties: blacklist && tiesOf && coverageOf
        ? {
            ...serverTieStatus(blacklist.size, found, coverageOf.get(id) ?? [], now),
            clans: found.filter(tieFlags).map((tie) => ({
              clanTag: tie.clanTag,
              name: blacklist.get(tie.clanTag) ?? null,
              members: tie.memberCount,
              leaders: tie.leaderMemberCount,
            })),
          }
        : null,
    };
  });
}

/** Purpose: everything the two screens need. `document` is the saved policy, null before the first save. */
export async function readPlatformOverview(
  document: PolicyDocument | null,
  db: OverviewDb = prisma,
  now: Date = new Date(),
): Promise<Overview> {
  const [guilds, blacklistRows, linked, tracked] = await Promise.all([
    part("servers", () => db.platformPolicyGuild.findMany({
      select: { guildId: true, isPrimary: true },
      orderBy: [{ isPrimary: "desc" }, { joined: "desc" }, { name: "asc" }, { guildId: "asc" }],
      take: SERVERS,
    })),
    part("blacklist", () => db.blacklistClan.findMany({ where: { active: true }, select: { clanTag: true, clanName: true } })),
    part("server_clans", () => db.guildClan.findMany({
      select: { guildId: true, clanTag: true, name: true, type: true, preSetup: true },
      orderBy: [{ guildId: "asc" }, { clanTag: "asc" }],
      take: LINKED_ROWS + 1,
    })),
    part("home_clans", () => db.trackedClan.findMany({ select: { tag: true, name: true }, orderBy: { tag: "asc" }, take: OVERVIEW_CLANS })),
  ]);
  const blacklist = blacklistRows && new Map(blacklistRows.map((row) => [row.clanTag, row.clanName]));
  // An empty blacklist checks nothing, so it cannot call a clan clear.
  const listed = blacklist?.size ? blacklist : null;

  const ids = guilds?.map((row) => row.guildId) ?? [];
  const tieWhere = { guildId: { in: ids }, clanTag: { in: [...(blacklist?.keys() ?? [])] } };
  const [setups, [ties, coverage]] = await Promise.all([
    part("setup", () => db.guildSetup.findMany({
      where: { guildId: { in: ids } },
      select: { guildId: true, activatedAt: true, waitlistedAt: true },
    })),
    blacklist
      ? Promise.all([
          part("ties", () => db.blacklistMemberTie.findMany({
            where: tieWhere,
            select: { guildId: true, clanTag: true, memberCount: true, leaderMemberCount: true },
            orderBy: [{ guildId: "asc" }, { clanTag: "asc" }],
          })),
          part("tie_coverage", () => db.blacklistMemberTieCoverage.findMany({ where: tieWhere, select: { guildId: true, observedAt: true } })),
        ])
      : ([null, null] as const),
  ]);

  const home = guilds?.find((row) => row.isPrimary)?.guildId ?? null;
  const homeNames = new Map(tracked?.map((row) => [normalizeClashTagInput(row.tag), row.name]));
  const decisions = document?.clanDecisions ?? {};

  /** Purpose: one clan's check state, before its syncs and lineups are read. */
  const describe = (guildId: string | null, clanTag: string, name: string | null, type: string): ClanOverview => {
    const isHome = guildId === null || guildId === home;
    const blacklisted = listed ? listed.has(clanTag) : null;
    const key = clanDecisionKey(guildId ?? "", clanTag);
    const decision = (!isHome && decisions[key]) || "auto";
    // The home server is never held, and nothing is held before the first save.
    const held = isHome || !document ? false : clanHeld(document, blacklisted, key);
    return {
      guildId,
      clanTag,
      name: name || homeNames.get(clanTag) || clanTag,
      type: type === "FWA" || homeNames.has(clanTag) ? "FWA" : "COMPETITIVE",
      home: isHome,
      decision,
      check: held ? "held" : decision === "allow" ? "allowed" : blacklisted ? "blacklisted" : blacklisted === null ? "unknown" : "clear",
      needsLook: blacklisted === true && decision === "auto",
      similar: null,
      syncs: null,
    };
  };

  let clans: ClanOverview[] | null = null;
  let truncated = false;
  if (linked) {
    const own = new Set(linked.filter((row) => row.guildId === home).map((row) => row.clanTag));
    const all = [
      ...linked.slice(0, LINKED_ROWS).map((row) => describe(row.guildId, row.clanTag, row.name, row.type)),
      ...[...homeNames.keys()].filter((tag) => !own.has(tag)).map((tag) => describe(home, tag, null, "FWA")),
    ];
    // What needs a decision, then what was decided, is never what the limit cuts.
    const rank = (clan: ClanOverview) => (clan.needsLook ? 0 : clan.decision !== "auto" ? 1 : 2);
    all.sort((left, right) => rank(left) - rank(right));
    truncated = linked.length > LINKED_ROWS || all.length > OVERVIEW_CLANS;
    clans = all.slice(0, OVERVIEW_CLANS);
  }

  const fwaTags = [...new Set((clans ?? []).filter((clan) => clan.type === "FWA").map((clan) => clan.clanTag))];
  const since = new Date(now.getTime() - SYNC_WINDOW_MS);
  const [history, captures, lineups] = await Promise.all([
    part("war_history", () => db.clanWarHistory.findMany({
      where: { clanTag: { in: spellings(fwaTags) }, warStartTime: { gte: since }, warEndTime: { not: null } },
      select: { clanTag: true, matchType: true, expectedOutcome: true, actualOutcome: true, clanStars: true, warStartTime: true },
      orderBy: { warStartTime: "desc" },
      take: fwaTags.length * WARS_PER_CLAN,
    })),
    part("similar", () => db.syncClanReadinessSnapshot.findMany({
      where: { clanTag: { in: fwaTags }, syncTime: { gte: new Date(now.getTime() - SIMILAR_WINDOW_MS), lte: now } },
      select: { clanTag: true, syncTime: true, compositionCapture: true },
      orderBy: { syncTime: "desc" },
      take: fwaTags.length * WARS_PER_CLAN,
    })),
    part("war_lineups", () => db.linkedClanHealth.findMany({
      where: { clanTag: { in: fwaTags }, rosterSyncedAt: { gte: new Date(now.getTime() - SIMILAR_WINDOW_MS) } },
      select: { clanTag: true, lineupCapture: true, rosterSyncedAt: true },
    })),
  ]);
  const historyOf = history && groupBy(history, (row) => normalizeClashTagInput(row.clanTag));
  // The war log stands in only for clans Dusk keeps no history for and does not track itself.
  const feedTags = historyOf ? fwaTags.filter((tag) => !historyOf.has(tag) && !homeNames.has(tag)) : [];
  const feed = await part("war_log", () => db.fwaClanWarLogCurrent.findMany({
    where: { clanTag: { in: feedTags }, endTime: { gte: since, lte: now } },
    select: { clanTag: true, endTime: true, result: true, opponentInfo: true },
    orderBy: { endTime: "desc" },
    take: feedTags.length * WARS_PER_CLAN,
  }));
  const feedOf = feed && groupBy(feed, (row) => row.clanTag);
  const capturesOf = captures && groupBy(captures, (row) => row.clanTag);
  const lineupOf = new Map(lineups?.map((row) => [row.clanTag, row]));

  /** Purpose: the last five syncs, oldest first; null when the source they would come from was not read. */
  const syncsOf = (tag: string): ClanOverview["syncs"] => {
    if (!historyOf) return null;
    const wars = historyOf.get(tag)?.map((war) => ({ outcome: syncFromHistory(war), at: war.warStartTime })) ??
      (homeNames.has(tag) ? [] : feedOf && (feedOf.get(tag)?.map((war) => ({ outcome: syncFromFeed(war), at: war.endTime })) ?? []));
    return wars ? wars.slice(0, SYNCS).reverse() : null;
  };
  /** Purpose: one stored capture as shown, or null when it holds no comparison. */
  const shown = (capture: unknown, at: Date, from: "sync" | "war"): ClanOverview["similar"] => {
    const value = readCapturedFwaLineupSimilarity(capture);
    if (!value) return null;
    const text = formatFwaLineupSimilarity(value);
    return { short: text.split(" (")[0], text, at, from };
  };
  /** Purpose: the similarity captured at the clan's latest sync, or null when that sync could not compare it. */
  const similarOf = (tag: string): ClanOverview["similar"] => {
    const rows = capturesOf?.get(tag) ?? [];
    for (const row of rows) {
      if (row.syncTime.getTime() !== rows[0].syncTime.getTime()) break;
      const found = shown(row.compositionCapture, row.syncTime, "sync");
      if (found) return found;
    }
    return null;
  };
  for (const clan of clans ?? []) {
    if (clan.type !== "FWA") continue;
    clan.syncs = syncsOf(clan.clanTag);
    // Clans Dusk tracks have sync captures; any other clan is compared from its war roster.
    if (homeNames.has(clan.clanTag) || capturesOf?.has(clan.clanTag)) clan.similar = similarOf(clan.clanTag);
    else if (!lineups) clan.similarUnread = true;
    else {
      const row = lineupOf.get(clan.clanTag);
      clan.similar = row?.rosterSyncedAt ? shown(row.lineupCapture, row.rosterSyncedAt, "war") : null;
    }
  }

  return {
    blacklistKnown: listed !== null,
    similarKnown: captures !== null,
    homeKnown: tracked !== null,
    truncated,
    servers: guilds && describeServers(ids, setups, linked && linked.length <= LINKED_ROWS ? linked : null, blacklist, ties, coverage, now),
    clans,
  };
}
