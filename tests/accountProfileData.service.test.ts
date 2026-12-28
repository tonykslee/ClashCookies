import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => {
  const table = () => ({ findMany: vi.fn(), findFirst: vi.fn() });
  return {
    cwlRoundMemberHistory: table(), cwlRoundMemberCurrent: table(), guildClanWar: table(), guildClanWarAttack: table(),
    clanWarParticipation: table(), warLookup: table(), raidMemberWeekendRecord: table(), allianceClanMembershipInterval: table(),
    trackedClan: table(), cwlTrackedClan: table(), raidTrackedClan: table(), weightLabAnalysis: table(),
    weightInputDeferment: table(), externalPlayerWeightCurrent: table(), fwaClanMemberCurrent: table(),
  };
});
const state = vi.hoisted(() => ({ todo: vi.fn(), rows: vi.fn(), verified: vi.fn(), signals: vi.fn() }));

vi.mock("../src/prisma", () => ({ prisma: db }));
vi.mock("../src/services/TodoService", () => ({ buildTodoAccountStatus: state.todo }));
vi.mock("../src/services/ActivitySignalService", () => ({ ActivitySignalService: class { getState = state.signals; } }));
vi.mock("../src/services/TodoSnapshotService", () => ({
  resolveRaidWeekendWindow: () => ({ active: true, startMs: Date.parse("2026-12-25T07:00:00Z"), endMs: Date.parse("2026-12-28T07:00:00Z") }),
}));
vi.mock("../src/services/PlayerLinkService", () => ({ listPlayerLinksForDiscordUser: vi.fn().mockResolvedValue([]) }));
vi.mock("../src/services/AccountDisplayService", () => ({ buildAccountDisplayRows: state.rows }));
vi.mock("../src/services/WeightLabHistoryService", () => ({ listVerifiedWeights: state.verified }));

import {
  loadLastObservedActivity,
  loadLivePlayer,
  loadProfileHistory,
  loadProfileStats,
  loadProfileTodo,
  loadProfileWeight,
  resetAccountProfileCacheForTest,
} from "../src/services/AccountProfileDataService";

const TAG = "#PYLQ0289";
const HOME = "900000000000000001";
const at = (value: string) => new Date(`${value}Z`);
const saved = { ...process.env };

beforeEach(() => {
  vi.resetAllMocks();
  resetAccountProfileCacheForTest();
  for (const table of Object.values(db)) {
    table.findMany.mockResolvedValue([]);
    table.findFirst.mockResolvedValue(null);
  }
  state.rows.mockResolvedValue([]);
  state.verified.mockResolvedValue(new Map());
  process.env.DUSK_WEIGHT_LAB_ENABLED = "true";
});
afterEach(() => { process.env = { ...saved }; });

describe("live player reads", () => {
  it("shares one call between pages and does not cache a failure", async () => {
    const cocService = { getPlayerRaw: vi.fn().mockRejectedValueOnce(new Error("down")).mockResolvedValue({ name: "Mira" }) };
    expect(await loadLivePlayer(cocService as never, TAG)).toBeNull();
    const [a, b] = await Promise.all([loadLivePlayer(cocService as never, TAG), loadLivePlayer(cocService as never, TAG)]);
    expect(a).toEqual({ name: "Mira" });
    expect(b).toBe(a);
    expect(cocService.getPlayerRaw).toHaveBeenCalledTimes(2);
  });
});

describe("last observed activity", () => {
  it("takes the newest player action and ignores changes the player may not have caused", async () => {
    const ms = (value: string) => at(value).getTime();
    state.signals.mockResolvedValue({ signalTimes: {
      donations: ms("2026-12-20T00:00:00"), attackWins: ms("2026-12-22T00:00:00"),
      trophies: ms("2026-12-27T00:00:00"), clan: ms("2026-12-27T00:00:00"), troops: ms("2026-12-27T00:00:00"),
    } });
    expect(await loadLastObservedActivity(TAG)).toEqual(at("2026-12-22T00:00:00"));
    state.signals.mockResolvedValue({ signalTimes: { trophies: ms("2026-12-27T00:00:00") }, lastSeenAtMs: ms("2026-12-27T00:00:00") });
    expect(await loadLastObservedActivity(TAG)).toBeNull();
    state.signals.mockResolvedValue(null);
    expect(await loadLastObservedActivity(TAG)).toBeNull();
  });
});

describe("raid log", () => {
  const nowMs = at("2026-12-27T00:00:00").getTime();
  const stored = { used: null, max: 6, endsAt: at("2026-12-28T07:00:00"), clanTag: null, clanName: null };
  const season = (start: string, members: Array<{ tag: string; attacks: number }>) => ({ startTime: start, endTime: undefined, members });
  const coc = (seasons: unknown) => ({
    getPlayerRaw: vi.fn().mockResolvedValue({ clan: { tag: "#QGRJ2222", name: "Dusk Capital" } }),
    getClanCapitalRaidSeasons: seasons instanceof Error ? vi.fn().mockRejectedValue(seasons) : vi.fn().mockResolvedValue(seasons),
  });
  const load = async (cocService: ReturnType<typeof coc>) => {
    state.todo.mockResolvedValue({ playerName: "Mira", checked: true, war: null, cwl: null, games: null, raids: { ...stored }, freshness: { war: null, cwl: null } });
    return (await loadProfileTodo({ discordUserId: "1", tag: TAG, todoGuildId: null, recordGuildIds: [], cocService: cocService as never, nowMs }))?.status.raids;
  };

  it("reads this weekend's attacks from the current clan and shares one read", async () => {
    const service = coc([season("20261225T070000.000Z", [{ tag: TAG, attacks: 4 }])]);
    expect(await load(service)).toMatchObject({ used: 4, clanTag: "#QGRJ2222", clanName: "Dusk Capital" });
    await load(service);
    expect(service.getClanCapitalRaidSeasons).toHaveBeenCalledTimes(1);
  });

  it("never counts last weekend, and says zero only when the current log was read", async () => {
    expect(await load(coc([season("20261218T070000.000Z", [{ tag: TAG, attacks: 6 }])]))).toMatchObject({ used: 0 });
    resetAccountProfileCacheForTest();
    expect(await load(coc(new Error("down")))).toMatchObject({ used: null, clanTag: null });
  });
});

describe("season stats", () => {
  it("counts three-star hits from CWL and non-FWA wars, and FWA hits only as used", async () => {
    const round = (roundDay: number, stars: number, attacksUsed = 1) => ({ eventInstanceId: "e", roundDay, stars, attacksUsed });
    db.cwlRoundMemberHistory.findMany.mockResolvedValue([round(1, 3), round(2, 2), round(3, 0, 0)]);
    // The same day still in the current table is not counted twice.
    db.cwlRoundMemberCurrent.findMany.mockResolvedValue([round(2, 2)]);
    const warStart = at("2026-12-05T00:00:00");
    db.guildClanWarAttack.findMany.mockResolvedValue([
      { clanTag: "#AAA", warStartTime: warStart, stars: 3 },
      { clanTag: "#BBB", warStartTime: warStart, stars: 3 },
    ]);
    // Only #AAA's war has finished.
    db.guildClanWar.findMany.mockResolvedValue([{ clanTag: "#AAA", warStartTime: warStart }]);
    db.clanWarParticipation.findMany.mockResolvedValue([
      { warId: "1", warStartTime: at("2026-12-03T00:00:00"), matchType: "FWA", attacksUsed: 1, attacksMissed: 1 },
      { warId: "2", warStartTime: at("2026-12-09T00:00:00"), matchType: "BL", attacksUsed: 2, attacksMissed: 0 },
    ]);
    db.warLookup.findMany.mockResolvedValue([{ payload: { attacks: [
      { attackerTag: TAG, stars: 3 }, { attackerTag: TAG, stars: 1 }, { attackerTag: "#QGRJ2222", stars: 3 },
    ] } }]);
    db.raidMemberWeekendRecord.findMany.mockResolvedValue([
      { raidSeasonStartTime: at("2026-12-04T07:00:00"), capitalResourcesLooted: 20000 },
      { raidSeasonStartTime: at("2026-12-11T07:00:00"), capitalResourcesLooted: 24000 },
    ]);

    const stats = await loadProfileStats({ tag: TAG, recordGuildIds: [HOME], now: at("2026-12-28T00:00:00") });

    expect(stats.seasonStart).toEqual(at("2026-12-01T00:00:00"));
    expect(stats.cwl).toEqual({ hits: 2, triples: 1 });
    expect(stats.clanWars).toEqual({ hits: 3, triples: 2 });
    expect(stats.fwa).toEqual({ used: 1, possible: 2 });
    expect(stats.capital).toEqual({ looted: 44000, weekends: 2 });
    expect(db.warLookup.findMany).toHaveBeenCalledWith({ where: { warId: { in: ["2"] } }, select: { payload: true } });
    expect(db.raidMemberWeekendRecord.findMany.mock.calls[0][0].where).toMatchObject({ evidenceFinal: true, guildId: { in: [HOME] } });
  });

  it("counts an event once when two record servers both stored it", async () => {
    const war = { warId: "1", warStartTime: at("2026-12-03T00:00:00"), matchType: "FWA", attacksUsed: 2, attacksMissed: 0 };
    const raid = { sourceClanTag: "#QGRJ2222", raidSeasonStartTime: at("2026-12-04T07:00:00"), capitalResourcesLooted: 20000 };
    db.clanWarParticipation.findMany.mockResolvedValue([war, { ...war }]);
    db.raidMemberWeekendRecord.findMany.mockResolvedValue([raid, { ...raid }]);
    const stats = await loadProfileStats({ tag: TAG, recordGuildIds: [HOME, "2"], now: at("2026-12-28T00:00:00") });
    expect(stats.fwa).toEqual({ used: 2, possible: 2 });
    expect(stats.capital).toEqual({ looted: 20000, weekends: 1 });

    const stay = { clanTag: "#QGRJ2222", firstObservedAt: at("2026-12-01T00:00:00"), lastObservedAt: at("2026-12-20T00:00:00"), endedAt: null, endReason: null };
    db.allianceClanMembershipInterval.findMany.mockResolvedValue([stay, { ...stay, firstObservedAt: at("2026-12-01T00:05:00") }]);
    expect(await loadProfileHistory({ tag: TAG, recordGuildIds: [HOME, "2"] })).toHaveLength(1);
  });

  it("does not query server records it may not show, and reports nothing as missing", async () => {
    const stats = await loadProfileStats({ tag: TAG, recordGuildIds: [] });
    expect(db.clanWarParticipation.findMany).not.toHaveBeenCalled();
    expect(db.raidMemberWeekendRecord.findMany).not.toHaveBeenCalled();
    expect(stats).toMatchObject({ fwa: null, capital: null, records: false });
  });
});

describe("clan history", () => {
  it("returns the latest memberships oldest first, and nothing at all without record access", async () => {
    expect(await loadProfileHistory({ tag: TAG, recordGuildIds: [] })).toBeNull();
    expect(db.allianceClanMembershipInterval.findMany).not.toHaveBeenCalled();
    const row = (clanTag: string, first: string) => ({ clanTag, firstObservedAt: at(first), lastObservedAt: at(first), endedAt: null, endReason: null });
    db.allianceClanMembershipInterval.findMany.mockResolvedValue([row("#QGRJ2222", "2026-12-01T00:00:00"), row("#PYLQ2222", "2026-10-01T00:00:00")]);
    db.trackedClan.findMany.mockResolvedValue([{ tag: "#PYLQ2222", name: "Dusk Ember" }]);
    const history = await loadProfileHistory({ tag: TAG, recordGuildIds: [HOME] });
    expect(history?.map((entry) => entry.clanTag)).toEqual(["#PYLQ2222", "#QGRJ2222"]);
    expect(history?.[0].clanName).toBe("Dusk Ember");
    expect(db.allianceClanMembershipInterval.findMany.mock.calls[0][0]).toMatchObject({ take: 9, orderBy: { firstObservedAt: "desc" } });
  });
});

describe("to-do", () => {
  const startedAt = at("2026-12-22T08:00:00");
  const status = () => ({
    playerName: "Mira", checked: true, war: null, cwl: null, raids: null,
    games: { points: 1, target: 4000, endsAt: at("2026-12-29T08:00:00"), startedAt, ended: false },
    freshness: { war: null, cwl: null },
  });
  const interval = (first: string, ended: string | null) => ({ clanTag: "#2QPLY8GV", firstObservedAt: at(first), endedAt: ended ? at(ended) : null });
  const load = () => loadProfileTodo({ discordUserId: "1", tag: TAG, todoGuildId: HOME, recordGuildIds: [HOME], nowMs: at("2026-12-28T00:00:00").getTime() });

  it("names a games clan only for one membership covering all of clan games", async () => {
    state.todo.mockImplementation(async () => status());
    db.allianceClanMembershipInterval.findMany.mockResolvedValue([interval("2026-11-01T00:00:00", null)]);
    expect((await load())?.gamesClan).toEqual({ tag: "#2QPLY8GV", name: null });
    for (const rows of [
      [interval("2026-12-23T00:00:00", null)],
      [interval("2026-11-01T00:00:00", "2026-12-25T00:00:00")],
      [interval("2026-11-01T00:00:00", "2026-12-23T00:00:00"), interval("2026-12-23T00:00:00", null)],
      [],
    ]) {
      db.allianceClanMembershipInterval.findMany.mockResolvedValue(rows);
      expect((await load())?.gamesClan).toBeNull();
    }
  });

  it("returns nothing for an account the viewer no longer holds", async () => {
    state.todo.mockResolvedValue(null);
    expect(await load()).toBeNull();
    expect(db.cwlRoundMemberHistory.findMany).not.toHaveBeenCalled();
  });
});

describe("war weight", () => {
  const load = () => loadProfileWeight({ discordUserId: "1", tag: TAG, linkedName: "Mira", recordGuildIds: [HOME] });
  const entry = { measuredWeight: 150000, createdAt: at("2026-12-20T00:00:00"), village: { timestamp: 1 } };

  it("prefers a checked Weight Lab weight, labels staff and catalogue values as estimates, and reports none", async () => {
    expect((await load()).weight).toEqual({ kind: "none" });
    state.rows.mockResolvedValue([{ weight: 165000, weightSource: "WeightInputDeferment" }]);
    expect((await load()).weight).toMatchObject({ kind: "estimated", value: 165000 });
    state.rows.mockResolvedValue([{ weight: 160000, weightSource: "FwaPlayerCatalog" }]);
    expect((await load()).weight).toMatchObject({ kind: "estimated", value: 160000 });
    state.rows.mockResolvedValue([{ weight: 168400, weightSource: "FwaClanMemberCurrent" }]);
    expect((await load()).weight).toMatchObject({ kind: "recorded", value: 168400, source: "FWA clan roster" });
    db.weightLabAnalysis.findFirst.mockResolvedValue(entry);
    state.verified.mockResolvedValue(new Map([[TAG, 150000]]));
    const result = await load();
    expect(result.weight).toMatchObject({ kind: "verified", value: 150000 });
    expect(result.village?.savedAt).toEqual(entry.createdAt);
  });

  it("reads no Weight Lab history while Weight Lab is off", async () => {
    delete process.env.DUSK_WEIGHT_LAB_ENABLED;
    await load();
    expect(db.weightLabAnalysis.findFirst).not.toHaveBeenCalled();
    expect(state.verified).not.toHaveBeenCalled();
  });
});
