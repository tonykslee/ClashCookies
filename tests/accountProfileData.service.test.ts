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
  resolveRaidWeekendWindow: (nowMs: number) => ({ active: nowMs < Date.parse("2026-12-28T07:00:00Z"), startMs: Date.parse("2026-12-25T07:00:00Z"), endMs: Date.parse("2026-12-28T07:00:00Z") }),
  resolveClanGamesWindow: (nowMs: number) => ({ active: nowMs < Date.parse("2026-12-28T08:00:00Z") }),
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
import { summarizeLeftToDo } from "../src/services/AccountProfileViewService";
import { LIVE_READS_PER_MINUTE, liveReadAdmission } from "../src/services/LiveReadAdmission";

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

describe("live check of what is left", () => {
  const CLAN = "#2QPLY8GV";
  const WAR_CLAN = "#QGRJ2222";
  const nowMs = at("2026-12-29T09:00:00").getTime();
  const stored = (over: object = {}) => ({
    playerName: "Mira", checked: true, war: null, cwl: null, raids: null, games: null, stale: true,
    freshness: { war: null, cwl: null }, ...over,
  });
  const member = (hits: number) => ({
    tag: TAG, attacks: Array.from({ length: hits }, (_, order) => ({ order, defenderTag: "#D1", stars: 3, destructionPercentage: 100 })),
  });
  const war = (state: string, hits: number, clanTag = CLAN) => ({
    state, endTime: "20261230T070000.000Z", startTime: "20261229T070000.000Z", attacksPerMember: 2,
    clan: { tag: clanTag, name: "Dusk Vanguard", members: [member(hits)] },
    opponent: { tag: "#9999", name: "Them", members: [{ tag: "#D1", mapPosition: 4 }] },
  });
  const coc = (over: Record<string, unknown> = {}) => ({
    getPlayerRaw: vi.fn().mockResolvedValue({ clan: { tag: CLAN, name: "Dusk Vanguard" }, achievements: [] }),
    getCurrentWar: vi.fn().mockResolvedValue({ state: "notInWar", clan: { members: [] }, opponent: { members: [] } }),
    getClanWarLeagueGroup: vi.fn().mockResolvedValue(null),
    getClanWarLeagueWar: vi.fn(),
    getClanCapitalRaidSeasons: vi.fn().mockResolvedValue([]),
    ...over,
  });
  const load = async (cocService: ReturnType<typeof coc>, status: object = stored(), now = nowMs) => {
    state.todo.mockResolvedValue(status);
    return (await loadProfileTodo({ discordUserId: "1", tag: TAG, todoGuildId: null, recordGuildIds: [], cocService: cocService as never, nowMs: now }))!.status;
  };

  it("still looks the player up when the checks for this minute are used, and says it could not check", async () => {
    // One read is left: the lookup takes it, whatever the time within the minute.
    for (let n = 0; n < LIVE_READS_PER_MINUTE - 1; n += 1) liveReadAdmission.admit(`other-${n}`, "player")!();
    const service = coc();
    const status = await load(service, { ...stored(), checked: false, war: null, cwl: null, raids: null, games: null });
    expect(service.getPlayerRaw).toHaveBeenCalledTimes(1);
    expect(service.getCurrentWar).not.toHaveBeenCalled();
    expect(summarizeLeftToDo({ status } as never)).toContain("could not check");
  });

  it("replaces an old stored answer with the game's current war", async () => {
    const status = await load(coc({ getCurrentWar: vi.fn().mockResolvedValue(war("inWar", 1)) }));
    expect(status.stale).toBe(false);
    expect(status.war).toMatchObject({ preparation: false, used: 1, max: 2, clanTag: CLAN, attacks: [{ position: 4, stars: 3, destruction: 100 }] });
  });

  it("trusts nothing to do once every check answered", async () => {
    const status = await load(coc(), stored({ war: { preparation: false, used: 1, max: 2, endsAt: null, clanTag: CLAN, clanName: null, attacks: [], stale: true } }));
    expect(status).toMatchObject({ war: null, stale: false });
  });

  it("finds a war in the stored war clan after the account has moved on", async () => {
    const getCurrentWar = vi.fn(async (tag: string) => tag === WAR_CLAN ? war("inWar", 2, WAR_CLAN) : { state: "notInWar", clan: { members: [] } });
    const status = await load(coc({ getCurrentWar }), stored({ war: { preparation: false, used: 0, max: 2, endsAt: null, clanTag: WAR_CLAN, clanName: null, attacks: [], stale: true } }));
    expect(status.war).toMatchObject({ used: 2, clanTag: WAR_CLAN });
  });

  it("keeps the stored answer and stays unsure when the war cannot be read", async () => {
    const kept = { preparation: false, used: 1, max: 2, endsAt: null, clanTag: CLAN, clanName: null, attacks: [], stale: true };
    for (const getCurrentWar of [vi.fn().mockRejectedValue(new Error("403")), vi.fn().mockResolvedValue(null)]) {
      resetAccountProfileCacheForTest();
      const status = await load(coc({ getCurrentWar }), stored({ war: { ...kept } }));
      expect(status).toMatchObject({ stale: true, war: { used: 1 } });
    }
  });

  it("shares one war read for a minute, then reads again", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const service = coc({ getCurrentWar: vi.fn().mockResolvedValue(war("inWar", 1)) });
      await load(service);
      await load(service);
      expect(service.getCurrentWar).toHaveBeenCalledTimes(1);
      vi.setSystemTime(Date.now() + 61_000);
      await load(service, stored(), nowMs + 61_000);
      expect(service.getCurrentWar).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reads the CWL battle day, not the preparation day after it", async () => {
    const wars: Record<string, unknown> = { "#W1": war("warEnded", 1), "#W2": war("inWar", 0), "#W3": war("preparation", 0) };
    const service = coc({
      getClanWarLeagueGroup: vi.fn().mockResolvedValue({ rounds: [{ warTags: ["#W1"] }, { warTags: ["#W2"] }, { warTags: ["#W3"] }, { warTags: ["#0"] }] }),
      getClanWarLeagueWar: vi.fn(async (tag: string) => wars[tag]),
    });
    const status = await load(service, stored(), at("2026-12-03T09:00:00").getTime());
    expect(status.cwl).toMatchObject({ preparation: false, used: 0, max: 1, clanTag: CLAN });
    expect(service.getClanWarLeagueWar).not.toHaveBeenCalledWith("#W1");
  });

  it("does not ask about CWL outside the CWL part of the month", async () => {
    const service = coc();
    await load(service);
    expect(service.getClanWarLeagueGroup).not.toHaveBeenCalled();
  });

  it("counts clan games from the game's total", async () => {
    const getPlayerRaw = vi.fn().mockResolvedValue({ achievements: [{ name: "Games Champion", value: 53000 }] });
    const games = { points: 1000, target: 4000, endsAt: null, startedAt: null, ended: false, championBaseline: 50000 };
    const status = await load(coc({ getPlayerRaw }), stored({ games }), at("2026-12-27T09:00:00").getTime());
    expect(status.games).toMatchObject({ points: 3000 });
    expect(status.stale).toBe(false);
  });

  it("answers for an account Dusk has not stored yet", async () => {
    const status = await load(coc({ getCurrentWar: vi.fn().mockResolvedValue(war("inWar", 0)) }), stored({ checked: false, stale: false }));
    expect(status).toMatchObject({ checked: true, stale: false, war: { used: 0 } });
  });

  it("marks the stored answer unsure when the player cannot be read", async () => {
    const status = await load(coc({ getPlayerRaw: vi.fn().mockRejectedValue(new Error("down")) }), stored({ stale: false }));
    expect(status).toMatchObject({ stale: true, war: null });
  });

  it("marks a recent stored answer unsure when the war read fails", async () => {
    const status = await load(coc({ getCurrentWar: vi.fn().mockRejectedValue(new Error("down")) }), stored({ stale: false }));
    expect(status).toMatchObject({ stale: true });
  });

  it("says a private war log hides the war instead of asking the user to retry", async () => {
    const hidden = Object.assign(new Error("CoC API error 403"), { status: 403 });
    const status = await load(coc({ getCurrentWar: vi.fn().mockRejectedValue(hidden) }));
    expect(status).toMatchObject({ stale: false, warHidden: true, war: null });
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
