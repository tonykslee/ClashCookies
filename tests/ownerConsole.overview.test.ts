import { describe, expect, it } from "vitest";
import { COMPO_SIMILAR_CORE_POLICY } from "../src/helper/compoRosterScoring";
import { syncFromFeed, syncFromHistory } from "../src/helper/syncOutcome";
import {
  OVERVIEW_CLANS,
  readPlatformOverview,
  type Overview,
  type OverviewDb,
} from "../src/services/platformPolicy/PlatformOverviewReader";
import { initialDocument, type PolicyDocument } from "../src/services/platformPolicy/policyDocument";

const history = (matchType: string | null, expectedOutcome: string | null, actualOutcome: string | null, clanStars: number | null) =>
  syncFromHistory({ matchType, expectedOutcome, actualOutcome, clanStars });

describe("sync outcome from Dusk's own war history", () => {
  it.each([
    ["a mismatch", "MM", null, "WIN", 120, "mismatch"],
    ["a blacklisted opponent", "BL", null, "LOSE", 90, "blacklisted"],
    ["an FWA win", "FWA", "WIN", "WIN", 120, "win"],
    ["an FWA loss", "FWA", "LOSE", "LOSE", 90, "loss"],
    ["a lose war won with 101 stars", "FWA", "LOSE", "WIN", 101, "upset"],
    ["a lose war won with exactly 100 stars", "FWA", "LOSE", "WIN", 100, "win"],
    ["a lose war won, stars not stored", "FWA", "LOSE", "WIN", null, "win"],
    ["over 100 stars, expected result not stored", "FWA", null, "WIN", 130, "win"],
    ["over 100 stars, expected to win", "FWA", "WIN", "WIN", 130, "win"],
    ["an FWA war without a result", "FWA", "LOSE", "UNKNOWN", 130, "unknown"],
    ["a tie", "FWA", "LOSE", "TIE", 130, "unknown"],
    ["a skipped sync", "SKIP", null, null, null, "unknown"],
    ["a war of unknown type", null, "LOSE", "WIN", 130, "unknown"],
  ])("%s", (_, matchType, expected, actual, stars, code) => {
    expect(history(matchType, expected, actual, stars)).toBe(code);
  });
});

describe("sync outcome from the stored FWA war log", () => {
  it.each([
    ["fwa", "win", "win"],
    ["FWA", "LOSE", "loss"],
    ["fwa", "tie", "unknown"],
    ["fwa", null, "unknown"],
    ["blacklisted", "win", "blacklisted"],
    // The feed cannot tell a mismatch from an FWA war here, and stores no expected result.
    ["friendly", "win", "unknown"],
    ["unknown", "lose", "unknown"],
    [null, "win", "unknown"],
  ])("opponent %s, result %s is %s", (opponentInfo, result, code) => {
    expect(syncFromFeed({ opponentInfo, result })).toBe(code);
  });
});

const NOW = new Date("2026-03-10T12:00:00.000Z");
const ago = (hours: number) => new Date(NOW.getTime() - hours * 3_600_000);
const HOME = "200000000000000009";
const SERVER = "200000000000000001";
const BAD = "#2QG2C08UP";
const FINE = "#2QG2C08UQ";
const WAR = "#2QG2C08UR";
const OURS = "#2QG2C08UL";

const capture = (similarCount: number) =>
  JSON.stringify({ fwaLineupSimilarity: { algorithmVersion: COMPO_SIMILAR_CORE_POLICY.policyVersion, similarCount, referenceCount: 200 } });

/** Every table the reader touches, holding one small alliance. A test replaces what it is about. */
function fakeDb(rows: Record<string, unknown[]> = {}) {
  const tables: Record<string, unknown[]> = {
    platformPolicyGuild: [{ guildId: HOME, isPrimary: true }, { guildId: SERVER, isPrimary: false }],
    guildSetup: [{ guildId: SERVER, activatedAt: ago(100), waitlistedAt: null }],
    blacklistClan: [{ clanTag: BAD, clanName: "Synthetic Bad", active: true }],
    blacklistMemberTie: [],
    blacklistMemberTieCoverage: [],
    guildClan: [
      { guildId: SERVER, clanTag: BAD, name: "Bad", type: "FWA", preSetup: false },
      { guildId: SERVER, clanTag: FINE, name: "Fine", type: "FWA", preSetup: false },
      { guildId: SERVER, clanTag: WAR, name: null, type: "COMPETITIVE", preSetup: false },
    ],
    trackedClan: [{ tag: OURS, name: "Ours" }],
    clanWarHistory: [],
    fwaClanWarLogCurrent: [],
    syncClanReadinessSnapshot: [],
    linkedClanHealth: [],
    ...rows,
  };
  const calls: string[] = [];
  const table = (name: string) => ({
    findMany: async (args: any = {}) => {
      calls.push(name);
      const matches = (row: any, where: any = {}): boolean => Object.entries(where).every(([key, want]: [string, any]) => {
        if (key === "OR") return want.some((part: any) => matches(row, part));
        if (key === "NOT") return !matches(row, want);
        if (want && typeof want === "object" && !(want instanceof Date)) {
          return (!want.in || want.in.includes(row[key])) && (!("not" in want) || row[key] !== want.not) &&
            (!want.gte || row[key] >= want.gte) && (!want.lte || row[key] <= want.lte);
        }
        return row[key] === want;
      });
      const found = (tables[name] as any[]).filter((row) => matches(row, args.where));
      const [field, direction] = Object.entries([args.orderBy ?? []].flat()[0] ?? {})[0] ?? [];
      if (direction === "desc") found.sort((a, b) => b[field as string] - a[field as string]);
      return found.slice(0, args.take ?? found.length);
    },
  });
  const db = Object.fromEntries(Object.keys(tables).map((name) => [name, table(name)]));
  return { db: db as unknown as OverviewDb, calls, tables };
}

const read = (db: OverviewDb, document: PolicyDocument | null = initialDocument()) => readPlatformOverview(document, db, NOW);
const clan = (overview: Overview, tag: string) => overview.clans!.find((row) => row.clanTag === tag)!;
const server = (overview: Overview, id = SERVER) => overview.servers!.find((row) => row.id === id)!;
const war = (clanTag: string, hours: number, expectedOutcome: string, actualOutcome: string, extra = {}) =>
  ({ clanTag, matchType: "FWA", expectedOutcome, actualOutcome, clanStars: 120, warStartTime: ago(hours), warEndTime: ago(hours - 24), ...extra });

describe("platform overview", () => {
  it("lists every server clan and the home clans with their check state", async () => {
    const overview = await read(fakeDb().db);
    expect(overview.clans!.map((row) => [row.clanTag, row.name, row.home, row.check, row.needsLook]).sort()).toEqual([
      [OURS, "Ours", true, "clear", false],
      [BAD, "Bad", false, "held", true],
      [FINE, "Fine", false, "clear", false],
      [WAR, WAR, false, "clear", false],
    ].sort());
    expect(overview.truncated).toBe(false);
  });

  it("says what the owner decided, and that nothing is held without a saved policy", async () => {
    const allowed = initialDocument();
    allowed.clanDecisions[`${SERVER}:${BAD}`] = "allow";
    expect(clan(await read(fakeDb().db, allowed), BAD)).toMatchObject({ check: "allowed", decision: "allow", needsLook: false });
    expect(clan(await read(fakeDb().db, null), BAD)).toMatchObject({ check: "blacklisted", decision: "auto", needsLook: true });
  });

  it.each([
    ["cannot be read", null],
    ["is empty", []],
  ])("never calls a clan clear when the blacklist %s", async (_, rows) => {
    const { db } = fakeDb(rows ? { blacklistClan: rows } : {});
    if (!rows) db.blacklistClan.findMany = (async () => Promise.reject(new Error("denied"))) as never;
    const overview = await read(db);
    expect(overview.blacklistKnown).toBe(false);
    expect(overview.clans!.map((row) => row.check)).toEqual(["unknown", "unknown", "unknown", "unknown"]);
    expect(server(overview).ties).toEqual(rows ? { status: "unknown", checkedAt: null, clans: [] } : null);
  });

  it("flags a server from counts alone, and calls it unchecked or clear only on the evidence", async () => {
    const tie = { guildId: SERVER, clanTag: BAD, memberCount: 3, leaderMemberCount: 0 };
    expect(server(await read(fakeDb({ blacklistMemberTie: [tie] }).db)).ties).toEqual({
      status: "flagged", checkedAt: null, clans: [{ clanTag: BAD, name: "Synthetic Bad", members: 3, leaders: 0 }],
    });
    expect(server(await read(fakeDb().db)).ties).toEqual({ status: "unknown", checkedAt: null, clans: [] });
    const covered = (hours: number) => ({ blacklistMemberTieCoverage: [{ guildId: SERVER, clanTag: BAD, observedAt: ago(hours) }] });
    expect(server(await read(fakeDb(covered(1)).db)).ties).toMatchObject({ status: "clear" });
    expect(server(await read(fakeDb(covered(49)).db)).ties).toMatchObject({ status: "unknown", checkedAt: ago(49) });
  });

  it("counts a server's clans and says whether it is turned on", async () => {
    expect(server(await read(fakeDb().db))).toMatchObject({ clans: 3, setup: "on" });
    expect(server(await read(fakeDb({ guildSetup: [] }).db))).toMatchObject({ setup: "off" });
    expect(server(await read(fakeDb({ guildSetup: [{ guildId: SERVER, activatedAt: null, waitlistedAt: ago(1) }] }).db)))
      .toMatchObject({ setup: "waitlisted" });
    const earlier = { guildSetup: [], guildClan: [{ guildId: SERVER, clanTag: FINE, name: "Fine", type: "FWA", preSetup: true }] };
    expect(server(await read(fakeDb(earlier).db))).toMatchObject({ setup: "on" });
  });

  it("gives the last five syncs oldest first, from history for tracked clans and the war log otherwise", async () => {
    const history = [
      war(OURS, 30, "LOSE", "WIN"),
      ...[60, 90, 120, 150, 180].map((hours) => war(OURS, hours, "WIN", "WIN")),
    ];
    const log = [{ clanTag: FINE, endTime: ago(20), opponentInfo: "blacklisted", result: "win" },
      { clanTag: OURS, endTime: ago(1), opponentInfo: "fwa", result: "lose" },
      { clanTag: WAR, endTime: ago(20), opponentInfo: "fwa", result: "win" }];
    const overview = await read(fakeDb({ clanWarHistory: history, fwaClanWarLogCurrent: log }).db);
    expect(clan(overview, OURS).syncs!.map((sync) => sync.outcome)).toEqual(["win", "win", "win", "win", "upset"]);
    expect(clan(overview, FINE).syncs).toEqual([{ outcome: "blacklisted", at: ago(20) }]);
    expect(clan(overview, BAD).syncs).toEqual([]);
    // A war clan has no syncs, whatever a feed holds.
    expect(clan(overview, WAR).syncs).toBeNull();
  });

  it("shows the similar lineups captured at the latest sync, and nothing older than a week", async () => {
    const snapshot = (clanTag: string, hours: number, compositionCapture: string | null) =>
      ({ clanTag, syncTime: ago(hours), compositionCapture });
    const overview = await read(fakeDb({ syncClanReadinessSnapshot: [
      snapshot(OURS, 70, capture(20)), snapshot(OURS, 20, capture(74)),
      snapshot(FINE, 24 * 8, capture(100)), snapshot(BAD, 20, null), snapshot(BAD, 70, capture(100)),
    ] }).db);
    expect(clan(overview, OURS).similar).toEqual({ short: "37%", text: "37% (74 of 200)", at: ago(20), from: "sync" });
    expect(clan(overview, FINE).similar).toBeNull();
    expect(clan(overview, BAD).similar).toBeNull();
  });

  it("uses the war lineup only for a clan Dusk does not track, linked, and at most a week old", async () => {
    const row = (clanTag: string, hours: number, lineupCapture: string | null) =>
      ({ clanTag, lineupCapture, rosterSyncedAt: ago(hours) });
    const rows = [row(FINE, 24 * 7, capture(20)), row(BAD, 24 * 7 + 1, capture(100)), row(OURS, 1, capture(100)),
      row("#2QG2C08UX", 1, capture(100))];
    const overview = await read(fakeDb({ linkedClanHealth: rows }).db);
    expect(clan(overview, FINE).similar).toEqual({ short: "10%", text: "10% (20 of 200)", at: ago(24 * 7), from: "war" });
    expect(clan(overview, BAD).similar).toBeNull();
    // A tracked clan is only ever compared at its syncs, and a clan no server links is not listed.
    expect(clan(overview, OURS).similar).toBeNull();
    expect(overview.clans!.map((found) => found.clanTag)).not.toContain("#2QG2C08UX");
    const uncompared = await read(fakeDb({ linkedClanHealth: [row(FINE, 1, null)] }).db);
    expect(clan(uncompared, FINE).similar).toBeNull();
  });

  it("calls the war lineup unread, not missing, when its table cannot be read", async () => {
    const { db } = fakeDb();
    (db as any).linkedClanHealth.findMany = async () => Promise.reject(new Error("permission denied"));
    const overview = await read(db);
    expect([clan(overview, FINE).similarUnread, clan(overview, OURS).similarUnread, overview.similarKnown]).toEqual([true, undefined, true]);
  });

  it.each([
    ["clanWarHistory", (o: Overview) => expect(clan(o, OURS).syncs).toBeNull()],
    ["fwaClanWarLogCurrent", (o: Overview) => expect(clan(o, FINE).syncs).toBeNull()],
    ["syncClanReadinessSnapshot", (o: Overview) => expect(o.similarKnown).toBe(false)],
    ["guildSetup", (o: Overview) => expect(server(o).setup).toBeNull()],
    ["blacklistMemberTie", (o: Overview) => expect(server(o).ties).toBeNull()],
    ["guildClan", (o: Overview) => expect([o.clans, server(o).clans, server(o).setup]).toEqual([null, null, "on"])],
    ["trackedClan", (o: Overview) => expect([o.homeKnown, o.clans!.length]).toEqual([false, 3])],
    ["platformPolicyGuild", (o: Overview) => expect(o.servers).toBeNull()],
  ])("loses only that part when %s cannot be read", async (name, check) => {
    const { db } = fakeDb();
    (db as any)[name].findMany = async () => Promise.reject(new Error("permission denied"));
    check(await read(db));
  });

  it("reads each table once or twice however many clans there are, and says when the list is cut", async () => {
    const many = Array.from({ length: 700 }, (_, index) =>
      ({ guildId: SERVER, clanTag: `#P${index}`, name: null, type: "FWA", preSetup: false }));
    const { db, calls } = fakeDb({ guildClan: [...many, { guildId: SERVER, clanTag: BAD, name: "Bad", type: "FWA", preSetup: false }] });
    const overview = await read(db);
    expect(overview.truncated).toBe(true);
    expect(overview.clans).toHaveLength(OVERVIEW_CLANS);
    // The clan needing a decision is never the one cut.
    expect(clan(overview, BAD).check).toBe("held");
    expect(calls.length).toBeLessThanOrEqual(12);
  });
});
