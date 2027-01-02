import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ME = "111111111111111111";
const OTHER = "222222222222222222";
const HOME = "123456789012345678";
const ELSEWHERE = "555555555555555555";

const db = vi.hoisted(() => {
  const allowed: Record<string, Record<string, ReturnType<typeof vi.fn>>> = {
    playerLink: { findMany: vi.fn() },
    todoPlayerSnapshot: { findMany: vi.fn() },
    botSetting: { findUnique: vi.fn(), upsert: vi.fn() },
    trackedClan: { findMany: vi.fn() },
    currentWar: { findMany: vi.fn() },
    warAttacks: { findMany: vi.fn() },
  };
  const touched: string[] = [];
  // Reaching any other table, such as a server's settings, CWL plans or activation, fails the test that did it.
  const prisma = new Proxy({}, {
    get: (_target, table: string) => new Proxy({}, {
      get: (_model, method: string) => {
        const call = allowed[table]?.[method];
        if (call) return call;
        return () => { touched.push(`${table}.${method}`); throw new Error(`unexpected ${table}.${method}`); };
      },
    }),
  });
  return { allowed, touched, prisma };
});
vi.mock("../src/prisma", () => ({ prisma: db.prisma }));

import { handleTodoPageButtonInteraction, handleTodoRefreshButtonInteraction, Todo } from "../src/commands/Todo";
import { resetAccountProfileCacheForTest } from "../src/services/AccountProfileDataService";
import { cocRequestQueueService } from "../src/services/CoCRequestQueueService";
import { LIVE_CHECKS_IN_FLIGHT, LIVE_READS_IN_FLIGHT, LIVE_READS_PER_MINUTE, LIVE_READS_PER_USER_PER_MINUTE, liveReadAdmission } from "../src/services/LiveReadAdmission";
import { runWithTelemetryContext, type TelemetryCommandContext } from "../src/services/telemetry/context";

const DIGITS = "0289PYLQGRJCUV";
const tagOf = (n: number) => `#2${[...String(n).padStart(6, "0")].map((digit) => DIGITS[Number(digit)]).join("")}`;
const [A, B, CLAN, ENEMY] = [tagOf(1), tagOf(2), tagOf(900001), tagOf(900002)];
const cocTime = (iso: string) => iso.replace(/[-:]/g, "");

let links: Record<string, string[]>;
let snapshots: Array<Record<string, unknown>>;

function coc(overrides: Record<string, unknown> = {}) {
  return {
    getPlayerRaw: vi.fn(async (tag: string) => ({
      name: `Player ${tag}`, townHallLevel: 16, clan: { tag: CLAN, name: "Test Clan" },
      achievements: [{ name: "Games Champion", value: 51_500 }],
    })),
    getCurrentWar: vi.fn(async () => ({
      state: "inWar", attacksPerMember: 2, startTime: cocTime("2026-12-15T00:00:00.000Z"), endTime: cocTime("2026-12-16T00:00:00.000Z"),
      clan: { tag: CLAN, name: "Test Clan", members: [
        { tag: A, mapPosition: 3, attacks: [{ order: 1, defenderTag: tagOf(77), stars: 3, destructionPercentage: 100 }] },
      ] },
      opponent: { tag: ENEMY, name: "Enemy", members: [{ tag: tagOf(77), mapPosition: 4 }] },
    })),
    getClanWarLeagueGroup: vi.fn(async () => null),
    getClanWarLeagueWar: vi.fn(async () => null),
    getClanCapitalRaidSeasons: vi.fn(async () => []),
    ...overrides,
  };
}

function interaction(input: { guildId?: string | null; type?: string; user?: string; owners?: Record<string, string>; customId?: string } = {}) {
  const user = input.user ?? ME;
  return {
    id: "1", customId: input.customId, message: { id: "m1" }, user: { id: user }, guildId: input.guildId ?? null,
    authorizingIntegrationOwners: input.owners ?? { "1": user },
    options: { getString: (name: string) => (name === "type" ? input.type ?? null : null) },
    deferReply: vi.fn(), deferUpdate: vi.fn(), reply: vi.fn(), update: vi.fn(), followUp: vi.fn().mockResolvedValue(undefined),
    editReply: vi.fn().mockResolvedValue(undefined),
  };
}
const last = (target: ReturnType<typeof interaction>) => target.editReply.mock.calls.at(-1)?.[0];
const textOf = (target: ReturnType<typeof interaction>): string => last(target).embeds[0].toJSON().description;
const idsOf = (target: ReturnType<typeof interaction>): string[] =>
  last(target).components.flatMap((row: any) => row.toJSON().components.map((button: any) => button.custom_id));

async function open(input: Parameters<typeof interaction>[0], service = coc()) {
  const target = interaction(input);
  await Todo.run({} as never, target as never, service as never);
  return { target, service };
}
const clock = (iso: string) => vi.setSystemTime(new Date(iso));

function stored(tag: string, fields: Record<string, unknown>) {
  return {
    playerTag: tag, playerName: `Stored ${tag}`, townHall: 15, clanTag: CLAN, clanName: "Test Clan", warClanTag: null, warClanName: null,
    warPosition: null, warSourceUpdatedAt: null, warActive: false, warAttacksUsed: 0, warAttacksMax: 2, warPhase: null, warEndsAt: null,
    cwlActive: false, cwlClanTag: null, cwlClanName: null, cwlAttacksUsed: 0, cwlAttacksMax: 1, cwlPhase: null, cwlEndsAt: null,
    raidActive: false, raidClanTag: null, raidClanName: null, raidAttacksUsed: 0, raidAttacksMax: 6, raidEndsAt: null, raidSourceUpdatedAt: null,
    gamesActive: false, gamesPoints: null, gamesTarget: null, gamesChampionTotal: null, gamesSeasonBaseline: null, gamesCycleKey: null,
    gamesEndsAt: null, lastUpdatedAt: new Date("2026-12-15T02:00:00Z"), updatedAt: new Date("2026-12-15T02:00:00Z"), ...fields,
  };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  clock("2026-12-15T12:00:00Z");
  vi.stubEnv("GUILD_ID", HOME);
  resetAccountProfileCacheForTest();
  links = { [ME]: [A, B], [OTHER]: [tagOf(5)] };
  snapshots = [];
  db.touched.length = 0;
  db.allowed.playerLink.findMany.mockReset().mockImplementation(async ({ where }: any) =>
    (links[where.discordUserId] ?? []).map((playerTag) => ({
      playerTag, discordUserId: where.discordUserId, playerName: `Linked ${playerTag}`, createdAt: new Date(0), updatedAt: new Date(0),
      // Not proven with an in-game token; ordinary /todo has never needed that.
      linkSource: "SELF_SERVICE", verificationStatus: "UNVERIFIED", verificationMethod: null,
    })));
  db.allowed.todoPlayerSnapshot.findMany.mockReset().mockImplementation(async ({ where }: any) =>
    snapshots.filter((row) => where.playerTag.in.includes(row.playerTag)));
  db.allowed.botSetting.findUnique.mockReset().mockResolvedValue(null);
  db.allowed.botSetting.upsert.mockReset().mockResolvedValue({});
  db.allowed.trackedClan.findMany.mockReset().mockResolvedValue([]);
  db.allowed.currentWar.findMany.mockReset().mockResolvedValue([]);
  db.allowed.warAttacks.findMany.mockReset().mockResolvedValue([]);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  // Also proves that no view activated background refresh or read a server's data.
  expect(db.touched).toEqual([]);
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("/todo from a personal install", () => {
  it.each([["a DM or group DM", null], ["a server without Dusk", ELSEWHERE], ["the home server", HOME]])(
    "shows only the member's own unverified links in %s", async (_where, guildId) => {
      const { target, service } = await open({ guildId, type: "WAR" });
      expect(target.deferReply).toHaveBeenCalledWith({ ephemeral: true });
      const text = textOf(target);
      expect(text).toContain(`**[Test Clan](https://link.clashofclans.com/en?action=OpenClanProfile&tag=${CLAN.slice(1)}) \`${CLAN}\` - war ends`);
      expect(text).toContain(`#3 Player ${A} - \`1 / 2\` | :dagger: #4 ★ ★ ★`);
      expect(text).not.toMatch(/grey_question|green_circle|100★/);
      expect(service.getPlayerRaw.mock.calls.map(([tag]) => tag)).toEqual([A, B]);
      expect(service.getCurrentWar).toHaveBeenCalledTimes(1);
      expect(idsOf(target)).toEqual([
        ...["WAR", "CWL", "RAIDS", "GAMES"].map((type) => `todo-page:me:${ME}:${ME}:${type}`), `todo-refresh:me:${ME}:${ME}:WAR`,
      ]);
    });

  it("links to account linking when nothing is linked", async () => {
    links[ME] = [];
    const { target, service } = await open({ type: "WAR" });
    expect(last(target)).toContain("https://duskhq.xyz/account");
    expect(service.getPlayerRaw).not.toHaveBeenCalled();
  });

  it("shows CWL and raid attacks from the game", async () => {
    clock("2026-12-03T12:00:00Z");
    const war = { state: "inWar", endTime: cocTime("2026-12-04T00:00:00.000Z"), clan: { tag: CLAN, name: "Test Clan", members: [{ tag: A, attacks: [] }] }, opponent: { tag: ENEMY } };
    const cwl = await open({ type: "CWL" }, coc({
      getClanWarLeagueGroup: vi.fn(async () => ({ rounds: [{ warTags: ["#1"] }] })), getClanWarLeagueWar: vi.fn(async () => war),
    }));
    expect(textOf(cwl.target)).toContain("CWL Status: 0 / 1 attacks completed");
    expect(textOf(cwl.target)).not.toContain("planned sub in");

    clock("2026-12-26T12:00:00Z");
    const raids = await open({ type: "RAIDS" }, coc({
      getClanCapitalRaidSeasons: vi.fn(async () => [{ startTime: cocTime("2026-12-25T07:00:00.000Z"), endTime: cocTime("2026-12-28T07:00:00.000Z"), members: [{ tag: A, attacks: 4 }] }]),
    }));
    expect(textOf(raids.target)).toContain(`Player ${A} - 4 / 6`);
    expect(textOf(raids.target)).toContain(`Player ${B} - 0 / 6`);
  });

  it("asks the game nothing when the calendar already answers", async () => {
    const raids = await open({ type: "RAIDS" });
    expect(textOf(raids.target)).toContain("No raids active");
    const cwl = await open({ type: "CWL" });
    expect(textOf(cwl.target)).toContain("No CWL active");
    for (const { service } of [raids, cwl]) expect(service.getPlayerRaw).not.toHaveBeenCalled();
  });

  it("shows clan games points only with a total from the start of the same event", async () => {
    clock("2026-12-24T12:00:00Z");
    const start = Date.UTC(2026, 11, 22, 8);
    snapshots = [stored(A, { gamesCycleKey: String(start), gamesSeasonBaseline: 50_000, gamesPoints: 0, gamesTarget: 4000 })];
    const { target } = await open({ type: "GAMES" });
    expect(textOf(target)).toContain("clan games points: 1500/4000");
    expect(textOf(target)).toContain(`can't be worked out for: Linked ${B}`);
    expect(textOf(target)).not.toContain("0/4000 ");
    // Afterwards, an account without a result is not called a non-participant.
    clock("2026-12-29T12:00:00Z");
    const after = await open({ type: "GAMES" });
    expect(textOf(after.target)).toContain("latest clan games points: 1500/4000");
    expect(textOf(after.target)).not.toContain("non-participant");
  });
});

describe("data that could not be checked", () => {
  it("never says there is no war when the game did not answer", async () => {
    const { target } = await open({ type: "WAR" }, coc({ getCurrentWar: vi.fn().mockRejectedValue(new Error("down")) }));
    expect(textOf(target)).toContain("Could not check right now");
    expect(textOf(target)).toContain("last updated unknown");
    expect(textOf(target)).not.toContain("No war active");
    expect(last(target).embeds[0].toJSON().color).toBe(0x5865f2);
  });

  it("counts as a failed use only when no account could be checked", async () => {
    const answered = async (service: ReturnType<typeof coc>) => {
      const context: TelemetryCommandContext = { runId: "r", guildId: "global", userId: ME, commandName: "todo", subcommand: "", interactionId: "1" };
      await runWithTelemetryContext(context, () => open({ type: "WAR" }, service));
      return context.answeredWithError ?? false;
    };
    expect(await answered(coc({ getPlayerRaw: vi.fn().mockRejectedValue(new Error("down")) }))).toBe(true);
    clock("2026-12-15T12:05:00Z");
    const player = coc().getPlayerRaw;
    expect(await answered(coc({
      getPlayerRaw: vi.fn(async (tag: string) => { if (tag === B) throw new Error("down"); return player(tag); }),
    }))).toBe(false);
  });

  it("marks a stored war as old while it is still on, and drops it once it has ended", async () => {
    const seen = new Date("2026-12-15T02:00:00Z");
    snapshots = [stored(A, { warActive: true, warClanTag: CLAN, warClanName: "Test Clan", warPhase: "battle day", warEndsAt: new Date("2026-12-15T20:00:00Z"), warAttacksUsed: 1, warSourceUpdatedAt: seen })];
    const down = () => coc({ getPlayerRaw: vi.fn().mockRejectedValue(new Error("down")), getCurrentWar: vi.fn().mockRejectedValue(new Error("down")) });
    const { target } = await open({ type: "WAR" }, down());
    expect(textOf(target)).toContain("`1 / 2` - :hourglass:");
    expect(textOf(target)).toContain(`war data updated <t:${seen.getTime() / 1000}:R>`);
    clock("2026-12-15T21:00:00Z");
    const ended = await open({ type: "WAR" }, down());
    expect(textOf(ended.target)).not.toContain("1 / 2");
    expect(textOf(ended.target)).toContain("Could not check right now");
  });

  it("names a private war log", async () => {
    const { target } = await open({ type: "WAR" }, coc({ getCurrentWar: vi.fn().mockRejectedValue(Object.assign(new Error("x"), { status: 403 })) }));
    expect(textOf(target)).toContain("war log is private");
  });

  it("reuses an answer for a minute, dates it to when it was read, and then asks again", async () => {
    const service = coc();
    await open({ type: "WAR" }, service);
    clock("2026-12-15T12:00:50Z");
    const { target } = await open({ type: "WAR" }, service);
    expect(service.getCurrentWar).toHaveBeenCalledTimes(1);
    expect(textOf(target)).toContain(`<t:${Date.UTC(2026, 11, 15, 12) / 1000}:R>`);
    clock("2026-12-15T12:01:01Z");
    await open({ type: "WAR" }, service);
    expect(service.getCurrentWar).toHaveBeenCalledTimes(2);
  });
});

describe("the same war data as the server version", () => {
  const ends = new Date("2026-12-16T00:00:00.000Z");
  const row = (fields: Record<string, unknown> = {}) => ({
    clanTag: CLAN, clanName: "Test Clan", warId: 7, startTime: new Date("2026-12-15T00:00:00.000Z"), endTime: ends, matchType: "FWA",
    outcome: "LOSE", state: "inWar", clanStars: 40, inferredMatchType: false, updatedAt: new Date(), ...fields,
  });
  const inStoredWar = (tag: string, fields: Record<string, unknown> = {}) => stored(tag, {
    warActive: true, warClanTag: CLAN, warClanName: "Test Clan", warPhase: "battle day", warEndsAt: ends, warAttacksUsed: 2, warPosition: 23, warOwnerWarId: 7, ...fields,
  });
  const track = () => db.allowed.trackedClan.findMany.mockResolvedValue([{ tag: CLAN }]);

  it.each([
    ["a loss", row(), ":red_circle:"], ["a win", row({ outcome: "WIN" }), ":green_circle:"], ["a mismatch", row({ matchType: "BL" }), ":black_circle:"],
  ])("shows %s for a tracked FWA clan, without its badge", async (_name, war, emoji) => {
    track();
    db.allowed.currentWar.findMany.mockResolvedValue([war]);
    const { target } = await open({ type: "WAR" });
    expect(textOf(target)).toContain(`\`${CLAN}\` ${emoji} - war ends`);
    expect(db.allowed.trackedClan.findMany.mock.calls[0][0].select).toEqual({ tag: true });
  });

  it("shows no marker for other clans, for a result from another war, or when it cannot be read", async () => {
    const marker = /_circle:|question/;
    db.allowed.currentWar.findMany.mockResolvedValue([row()]);
    expect(textOf((await open({ type: "WAR" })).target)).not.toMatch(marker);
    expect(db.allowed.currentWar.findMany).not.toHaveBeenCalled();
    track();
    db.allowed.currentWar.findMany.mockResolvedValue([row({ endTime: new Date("2026-12-14T00:00:00.000Z") })]);
    expect(textOf((await open({ type: "WAR" })).target)).not.toMatch(marker);
    db.allowed.currentWar.findMany.mockRejectedValue(new Error("db"));
    const { target } = await open({ type: "WAR" });
    expect(textOf(target)).not.toMatch(marker);
    expect(textOf(target)).toContain(`#3 Player ${A} - \`1 / 2\``);
  });

  it("checks a clan once for many accounts, with no player lookups, so the read limit does not leave some out", async () => {
    const many = Array.from({ length: 40 }, (_, n) => tagOf(8000 + n));
    links[ME] = many;
    snapshots = many.map((tag) => inStoredWar(tag));
    const service = coc({ getCurrentWar: vi.fn(async () => ({
      state: "inWar", attacksPerMember: 2, endTime: cocTime(ends.toISOString()),
      clan: { tag: CLAN, name: "Test Clan", members: many.map((tag, n) => ({ tag, mapPosition: n + 1, attacks: [1, 2].map((order) => ({ order, defenderTag: tagOf(77), stars: 1 })) })) },
      opponent: { tag: ENEMY, name: "Enemy", members: [{ tag: tagOf(77), mapPosition: 4 }] },
    })) });
    const { target } = await open({ type: "WAR" }, service);
    expect(service.getPlayerRaw).not.toHaveBeenCalled();
    expect(service.getCurrentWar).toHaveBeenCalledTimes(1);
    expect(textOf(target).match(/`2 \/ 2` \| :dagger: #4 ★ ☆ ☆ \| :dagger: #4 ★ ☆ ☆/g)).toHaveLength(40);
    expect(textOf(target)).not.toContain("saved data");
  });

  it("reads a running CWL war once for many accounts, with no player lookups", async () => {
    clock("2026-12-03T12:00:00Z");
    const cwlEnds = new Date("2026-12-04T00:00:00.000Z");
    links[ME] = [A, B];
    snapshots = [A, B].map((tag) => stored(tag, { cwlActive: true, cwlClanTag: CLAN, cwlClanName: "Test Clan", cwlPhase: "battle day", cwlEndsAt: cwlEnds }));
    const service = coc({
      getClanWarLeagueGroup: vi.fn(async () => ({ rounds: [{ warTags: ["#1"] }] })),
      getClanWarLeagueWar: vi.fn(async () => ({ state: "inWar", endTime: cocTime(cwlEnds.toISOString()), clan: { tag: CLAN, name: "Test Clan", members: [{ tag: A, attacks: [{ stars: 3 }] }, { tag: B }] }, opponent: { tag: ENEMY } })),
    });
    const { target } = await open({ type: "CWL" }, service);
    expect(textOf(target)).toContain("CWL Status: 1 / 2 attacks completed");
    expect(service.getPlayerRaw).not.toHaveBeenCalled();
    expect(service.getClanWarLeagueWar).toHaveBeenCalledTimes(1);
  });

  it("does not put a new war's marker on a saved older war of the same clan", async () => {
    track();
    db.allowed.currentWar.findMany.mockResolvedValue([row()]);
    links[ME] = [A, B];
    snapshots = [inStoredWar(B, { warClanTag: CLAN, warEndsAt: new Date("2026-12-15T13:00:00Z") })];
    let calls = 0;
    const live = coc().getCurrentWar;
    const { target } = await open({ type: "WAR" }, coc({ getCurrentWar: vi.fn(async () => { if (++calls === 1) throw new Error("down"); return live(); }),
      getPlayerRaw: vi.fn(async (tag: string) => { await new Promise((done) => setImmediate(done)); return { name: tag, clan: { tag: CLAN, name: "Test Clan" } }; }) }));
    expect(textOf(target).match(/:red_circle:/g)).toHaveLength(1);
    expect(textOf(target)).toContain(`Showing saved data, not checked just now: Stored ${B}`);
  });

  it.each([["null", async () => null], ["failed", async () => { throw new Error("down"); }]])(
    "finds this month's CWL war when last month's stored clan gives a %s answer", async (_name, oldClan) => {
      clock("2026-12-03T12:00:00Z");
      const OLD = tagOf(900003);
      links[ME] = [A];
      snapshots = [stored(A, { cwlActive: true, cwlClanTag: OLD, cwlPhase: "battle day", cwlEndsAt: new Date("2026-11-10T00:00:00Z") })];
      const cwl = (own: string[]) => coc({
        getClanWarLeagueGroup: vi.fn(async (tag: string) => (tag === OLD ? oldClan() : { rounds: [{ warTags: ["#1"] }] })),
        getClanWarLeagueWar: vi.fn(async () => ({ state: "inWar", endTime: cocTime("2026-12-04T00:00:00.000Z"), clan: { tag: CLAN, name: "Test Clan", members: own.map((tag) => ({ tag })) }, opponent: { tag: ENEMY } })),
      });
      expect(textOf((await open({ type: "CWL" }, cwl([A]))).target)).toContain("CWL Status: 0 / 1 attacks completed");
      resetAccountProfileCacheForTest();
      // Last month's clan says nothing about this month either way.
      expect(textOf((await open({ type: "CWL" }, cwl([]))).target)).toContain("No CWL active");
    });

  // The round or phase stored last has ended, or its end was never stored, but the war goes on.
  it.each([["ended an hour ago", "2026-12-03T11:00:00Z"], ["ended days ago", "2026-11-28T12:00:00Z"], ["has no stored end", null]])(
    "asks the stored CWL clan first, with no player lookup, when the stored round %s", async (_name, endsAt) => {
      clock("2026-12-03T12:00:00Z");
      links[ME] = [A];
      snapshots = [stored(A, { cwlActive: true, cwlClanTag: CLAN, cwlEndsAt: endsAt && new Date(endsAt), lastUpdatedAt: new Date("2026-12-02T12:00:00Z") })];
      const { target, service } = await open({ type: "CWL" }, coc({
        getClanWarLeagueGroup: vi.fn(async () => ({ rounds: [{ warTags: ["#1"] }] })),
        getClanWarLeagueWar: vi.fn(async () => ({ state: "inWar", endTime: cocTime("2026-12-04T00:00:00.000Z"), clan: { tag: CLAN, name: "Test Clan", members: [{ tag: A }] }, opponent: { tag: ENEMY } })),
      }));
      expect(textOf(target)).toContain("CWL Status: 0 / 1 attacks completed");
      expect(service.getPlayerRaw).not.toHaveBeenCalled();
    });

  it.each([["ended an hour ago", "2026-12-15T11:00:00Z"], ["has no stored end", null]])(
    "asks the stored war clan first, with no player lookup, when the stored phase %s", async (_name, endsAt) => {
      links[ME] = [A];
      snapshots = [inStoredWar(A, { warEndsAt: endsAt && new Date(endsAt) })];
      const { target, service } = await open({ type: "WAR" });
      expect(textOf(target)).toContain("`1 / 2`");
      expect(service.getPlayerRaw).not.toHaveBeenCalled();
    });

  it("finds the current war when a stored, ended war's clan cannot be read", async () => {
    const OLD = tagOf(900003);
    links[ME] = [A];
    snapshots = [inStoredWar(A, { warClanTag: OLD, warEndsAt: new Date("2026-12-14T00:00:00Z") })];
    const { getCurrentWar } = coc();
    const { target } = await open({ type: "WAR" }, coc({ getCurrentWar: vi.fn(async (tag: string) => { if (tag === OLD) throw new Error("down"); return getCurrentWar(); }) }));
    expect(textOf(target)).toContain(`#3 Player ${A} - \`1 / 2\` | :dagger: #4 ★ ★ ★`);
  });

  it("says a private war log is the reason for saved data, not to try again", async () => {
    links[ME] = [A];
    snapshots = [inStoredWar(A)];
    const { target } = await open({ type: "WAR" }, coc({ getCurrentWar: vi.fn().mockRejectedValue(Object.assign(new Error("x"), { status: 403 })) }));
    expect(textOf(target)).toContain(`war log is private, so this is saved data for: Stored ${A}`);
    expect(textOf(target)).not.toContain("to try again");
  });

  it("looks the player up when the stored clan was last seen too long ago", async () => {
    links[ME] = [A];
    snapshots = [stored(A, { clanTag: tagOf(900003), clanMembershipObservedAt: new Date("2026-12-15T10:00:00Z") })];
    const { target, service } = await open({ type: "WAR" });
    expect(service.getCurrentWar.mock.calls).toEqual([[CLAN]]);
    expect(textOf(target)).toContain(`#3 Player ${A}`);
  });

  it("shows stored attacks and says the data is saved when an account cannot be checked", async () => {
    links[ME] = [A];
    snapshots = [inStoredWar(A)];
    db.allowed.warAttacks.findMany.mockResolvedValue([1, 2].map((defenderPosition) => ({ warId: 7, playerTag: A, defenderPosition, stars: 1, destruction: 60 })));
    const down = vi.fn().mockRejectedValue(new Error("down"));
    const { target } = await open({ type: "WAR" }, coc({ getPlayerRaw: down, getCurrentWar: down }));
    expect(textOf(target)).toContain(`#23 Stored ${A} - \`2 / 2\` | :dagger: #1 ★ ☆ ☆ | :dagger: #2 ★ ☆ ☆`);
    expect(textOf(target)).toContain(`Showing saved data, not checked just now: Stored ${A}`);
    expect(db.allowed.warAttacks.findMany.mock.calls[0][0].where.OR).toEqual([{ warId: 7, playerTag: A }]);
  });
});

describe("personal buttons", () => {
  const refreshLabel = (payload: any) => {
    const button = payload.components[1].toJSON().components[0];
    return [button.label, button.disabled];
  };

  it("keeps the newest page when an older press answers late", async () => {
    let finish = (_value: unknown) => {};
    const service = coc({ getPlayerRaw: vi.fn(() => new Promise((resolve) => { finish = resolve; })) });
    links[ME] = [A];
    const slow = interaction({ customId: `todo-page:me:${ME}:${ME}:WAR` });
    const waiting = handleTodoPageButtonInteraction(slow as never, service as never);
    await vi.waitFor(() => expect(service.getPlayerRaw).toHaveBeenCalled());
    const newer = interaction({ customId: `todo-page:me:${ME}:${ME}:RAIDS` });
    await handleTodoPageButtonInteraction(newer as never, service as never);
    expect(textOf(newer)).toContain("Type: RAIDS");
    finish({ name: "Player", clan: { tag: CLAN } });
    await waiting;
    expect(slow.editReply).not.toHaveBeenCalled();
  });

  it("gives the buttons back when a page fails", async () => {
    db.allowed.playerLink.findMany.mockRejectedValue(new Error("db"));
    const target = interaction({ customId: `todo-refresh:me:${ME}:${ME}:WAR` });
    await handleTodoRefreshButtonInteraction(target as never, coc() as never);
    expect(refreshLabel(target.update.mock.calls[0][0])).toEqual(["Refreshing", true]);
    expect(refreshLabel(last(target))).toEqual([undefined, undefined]);
    expect(target.followUp).toHaveBeenCalled();
  });

  it("goes back to the page still on screen when switching page fails", async () => {
    db.allowed.playerLink.findMany.mockRejectedValue(new Error("db"));
    const target = { ...interaction({ customId: `todo-page:me:${ME}:${ME}:CWL` }), message: { id: "m1", embeds: [{ title: "Todo - RAIDS" }] } };
    await handleTodoPageButtonInteraction(target as never, coc() as never);
    expect(last(target).components[1].toJSON().components[0].custom_id).toBe(`todo-refresh:me:${ME}:${ME}:RAIDS`);
    expect(last(target).components[0].toJSON().components.map((button: any) => button.style)).toEqual([2, 2, 1, 2]);
  });

  const press = async (handler: typeof handleTodoPageButtonInteraction, input: Parameters<typeof interaction>[0], service = coc()) => {
    const target = interaction(input);
    await handler(target as never, service as never);
    return { target, service };
  };

  it("switches page and refreshes in a DM and a server without Dusk", async () => {
    const page = await press(handleTodoPageButtonInteraction, { customId: `todo-page:me:${ME}:${ME}:RAIDS` });
    expect(refreshLabel(page.target.update.mock.calls[0][0])).toEqual(["Refreshing", true]);
    expect(refreshLabel(last(page.target))).toEqual([undefined, undefined]);
    expect(textOf(page.target)).toContain("Type: RAIDS");
    const refresh = await press(handleTodoRefreshButtonInteraction, { customId: `todo-refresh:me:${ME}:${ME}:WAR`, guildId: ELSEWHERE });
    expect(textOf(refresh.target)).toContain(`Player ${A}`);
  });

  it("refuses another member, another target, and crossing between personal and server views", async () => {
    for (const [customId, user, guildId, owners] of [
      [`todo-page:me:${ME}:${ME}:WAR`, OTHER, null, undefined],
      [`todo-page:me:${OTHER}:${ME}:WAR`, OTHER, null, undefined],
      [`todo-page:${HOME}:${ME}:${ME}:WAR`, ME, null, undefined],
      [`todo-page:me:${ME}:${ME}:WAR`, ME, HOME, { "0": HOME }],
    ] as const) {
      const { target, service } = await press(handleTodoPageButtonInteraction, { customId, user, guildId, owners });
      expect(target.reply).toHaveBeenCalledWith(expect.objectContaining({ ephemeral: true }));
      expect(target.editReply).not.toHaveBeenCalled();
      expect(service.getPlayerRaw).not.toHaveBeenCalled();
    }
  });

  it("stops showing an account as soon as it is unlinked", async () => {
    links[ME] = [B];
    const { service } = await press(handleTodoRefreshButtonInteraction, { customId: `todo-refresh:me:${ME}:${ME}:WAR` });
    expect(service.getPlayerRaw.mock.calls.map(([tag]) => tag)).toEqual([B]);
  });
});

describe("launch load", () => {
  const reads = (service: ReturnType<typeof coc>) =>
    [service.getPlayerRaw, service.getCurrentWar, service.getClanWarLeagueGroup, service.getClanWarLeagueWar, service.getClanCapitalRaidSeasons]
      .reduce((sum, call) => sum + call.mock.calls.length, 0);

  it("answers 2,000 new members in one minute without exceeding the shared read budget", async () => {
    let active = 0;
    let peak = 0;
    const service = coc({ getPlayerRaw: vi.fn(async (tag: string) => {
      peak = Math.max(peak, ++active);
      await new Promise((resolve) => setImmediate(resolve));
      active -= 1;
      return { name: tag, clan: { tag: `#${tag.slice(1)}9`, name: "Clan" } };
    }) });
    const users = Array.from({ length: 2000 }, (_, n) => String(300000000000000000n + BigInt(n)));
    users.forEach((user, n) => { links[user] = [tagOf(1000 + n * 2), tagOf(1001 + n * 2)]; });
    const opened = await Promise.all(users.map((user) => open({ user, type: "WAR" }, service)));
    expect(reads(service)).toBeLessThanOrEqual(LIVE_READS_PER_MINUTE);
    expect(peak).toBeLessThanOrEqual(LIVE_READS_IN_FLIGHT);
    // Everyone gets an answer, and nobody who was turned away is told there is no war.
    const refused = opened.filter(({ target }) => textOf(target).includes("Could not check right now"));
    expect(refused.length).toBeGreaterThan(1900);
    expect(refused.every(({ target }) => !textOf(target).includes("No war active\n"))).toBe(true);
    // An hour with nobody pressing anything reads nothing more: installs do not become polling.
    const before = reads(service);
    clock("2026-12-15T13:00:00Z");
    await new Promise((resolve) => setImmediate(resolve));
    expect(reads(service)).toBe(before);
  });

  it("asks once per clan when many members of it open the page together", async () => {
    const service = coc();
    const users = Array.from({ length: 20 }, (_, n) => String(400000000000000000n + BigInt(n)));
    users.forEach((user, n) => { links[user] = [tagOf(5000 + n)]; });
    await Promise.all(users.map((user) => open({ user, type: "WAR" }, service)));
    expect(service.getCurrentWar).toHaveBeenCalledTimes(1);
  });

  it("limits one member and leaves room for others", async () => {
    links[ME] = Array.from({ length: 80 }, (_, n) => tagOf(7000 + n));
    const service = coc();
    await open({ type: "WAR" }, service);
    expect(reads(service)).toBe(LIVE_READS_PER_USER_PER_MINUTE);
    const other = await open({ type: "WAR", user: OTHER }, service);
    expect(textOf(other.target)).not.toContain("Could not check");
  });

  it("serves stored answers while the game is rate limiting or the queue is long", async () => {
    const healthy = cocRequestQueueService.getStatus();
    for (const status of [{ ...healthy, degraded: true }, { ...healthy, interactiveQueueDepth: LIVE_READS_IN_FLIGHT }]) {
      vi.spyOn(cocRequestQueueService, "getStatus").mockReturnValue(status);
      const { target, service } = await open({ type: "WAR" });
      expect(reads(service)).toBe(0);
      expect(textOf(target)).toContain("Could not check right now");
    }
  });

  describe("player lookups come before checks", () => {
    const take = (kind: "player" | "check", tries = 100) => {
      let admitted = 0;
      for (let n = 0; n < tries; n += 1) {
        const release = liveReadAdmission.admit(`member-${n}`, kind);
        if (release) admitted += 1;
        release?.();
      }
      return admitted;
    };

    it("leaves lookups 45 reads at the start of a minute, and never passes 60", () => {
      expect(take("check")).toBe(15);
      expect(take("player")).toBe(45);
      expect(take("check") + take("player")).toBe(0);
    });

    it("frees unused reads for checks as the minute passes, and never passes 60", () => {
      expect(take("player", 1)).toBe(1);
      clock("2026-12-15T12:00:20Z");
      expect(take("check")).toBe(29);
      clock("2026-12-15T12:00:59.999Z");
      expect(take("check")).toBe(30);
      expect(take("check") + take("player")).toBe(0);
      clock("2026-12-15T12:01:00Z");
      expect(take("check")).toBe(15);
    });

    it("lets lookups use a whole minute", () => {
      expect(take("player")).toBe(LIVE_READS_PER_MINUTE);
      expect(take("check")).toBe(0);
    });

    it("keeps places free for lookups while checks are running", () => {
      const running = Array.from({ length: LIVE_READS_IN_FLIGHT }, (_, n) => liveReadAdmission.admit(`member-${n}`, "check"));
      expect(running.filter(Boolean)).toHaveLength(LIVE_CHECKS_IN_FLIGHT);
      const lookups = Array.from({ length: LIVE_READS_IN_FLIGHT }, (_, n) => liveReadAdmission.admit(`member-${n}`, "player"));
      expect(lookups.filter(Boolean)).toHaveLength(LIVE_READS_IN_FLIGHT - LIVE_CHECKS_IN_FLIGHT);
      running[0]!();
      expect(liveReadAdmission.admit(ME, "check")).not.toBeNull();
    });
  });

  it("frees the slot when a read fails and starts a new window after a minute", () => {
    for (let n = 0; n < LIVE_READS_PER_USER_PER_MINUTE; n += 1) liveReadAdmission.admit(ME, "player")!();
    expect(liveReadAdmission.admit(ME, "player")).toBeNull();
    clock("2026-12-15T12:01:00Z");
    expect(liveReadAdmission.admit(ME, "player")).not.toBeNull();
  });
});

describe("clan-wide standings and stored freshness on the personal page", () => {
  const liveWar = (ours?: number, theirs?: number) => coc({
    getCurrentWar: vi.fn(async () => ({
      state: "inWar", attacksPerMember: 2, startTime: cocTime("2026-12-15T00:00:00.000Z"), endTime: cocTime("2026-12-16T00:00:00.000Z"),
      // The member's clan is listed as the opponent side: ours must still come first.
      clan: { tag: ENEMY, name: "Enemy", stars: theirs, members: [] },
      opponent: { tag: CLAN, name: "Test Clan", stars: ours, members: [{ tag: A, mapPosition: 3, attacks: [] }] },
    })),
  });

  it("puts our live clan-wide stars first", async () => {
    const { target } = await open({ type: "WAR" }, liveWar(31, 28));
    expect(textOf(target)).toContain(`**\`31★\` vs \`28★\` | [Test Clan]`);
    expect(textOf(target)).toContain("- war ends <t:");
  });

  it("omits the standings when the game gives no score", async () => {
    const { target } = await open({ type: "WAR" }, liveWar(31, undefined));
    expect(textOf(target)).not.toContain("★` vs");
  });

  it("calls a saved active war's age unknown instead of borrowing the record's newest write", async () => {
    snapshots = [stored(A, {
      warActive: true, warClanTag: CLAN, warClanName: "Test Clan", warPhase: "battle day",
      warEndsAt: new Date("2026-12-16T00:00:00.000Z"), warSourceUpdatedAt: null,
    })];
    links = { [ME]: [A] };
    const { target } = await open({ type: "WAR" }, coc({ getCurrentWar: vi.fn(async () => { throw new Error("down"); }) }));
    expect(textOf(target)).toContain("war data updated unknown");
    expect(textOf(target)).toContain("saved data");
  });
});
