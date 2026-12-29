import { describe, expect, it, vi } from "vitest";
import {
  BlacklistMemberTieChecker,
  BLACKLIST_TIE_TICK_MS,
  findGuildMemberIds,
  startBlacklistMemberTieScheduler,
} from "../src/services/BlacklistMemberTieService";
import { getCoCQueueContext } from "../src/services/CoCQueueContext";
import { runtimeLifecycle } from "../src/services/RuntimeLifecycle";
import { readServerTies } from "../src/services/BlacklistMemberTieReader";
import { CLAN, CLAN_B, fakeTieDb, SERVER, SERVER_B, tieWorld, user } from "./helpers/blacklistMemberTies";

const START = new Date("2026-03-01T00:30:00.000Z");
const HOUR = 3_600_000;
const later = (hours: number) => new Date(START.getTime() + hours * HOUR);

/** One clan of `roles`, each member linked to its own user unless `owners` says otherwise. */
function setup(roles: string[], options: { owners?: number[]; inServer?: number[] } = {}) {
  const db = fakeTieDb();
  const world = tieWorld(db, START);
  const owners = options.owners ?? roles.map((_, index) => index);
  world.clan(CLAN, roles.map((role, index) => ({ role, owner: owners[index] })));
  world.join(SERVER, (options.inServer ?? owners).map(user));
  const checker = new BlacklistMemberTieChecker(world.deps, db);
  const read = (guildId = SERVER, at = world.now()) => readServerTies(guildId, at, db, db);
  return { db, world, checker, read };
}

describe("blacklist member ties: what is found", () => {
  it("does not flag two members, but returns them", async () => {
    const { checker, read } = setup(["member", "admin"]);
    await checker.runTick();
    expect(await read()).toMatchObject({
      status: "clear",
      checkedAt: START,
      ties: [{ clanTag: CLAN, memberCount: 2, leaderMemberCount: 0, accountCount: 2 }],
    });
  });

  it("flags three members of the same clan", async () => {
    const { checker, read } = setup(["member", "member", "admin"]);
    await checker.runTick();
    expect((await read()).status).toBe("flagged");
  });

  it.each(["coLeader", "leader"])("flags one %s", async (role) => {
    const { checker, read } = setup([role]);
    await checker.runTick();
    expect(await read()).toMatchObject({ status: "flagged", ties: [{ memberCount: 1, leaderMemberCount: 1 }] });
  });

  it("counts one person with three accounts once", async () => {
    const { checker, read } = setup(["member", "member", "member"], { owners: [0, 0, 0] });
    await checker.runTick();
    expect(await read()).toMatchObject({ status: "clear", ties: [{ memberCount: 1, accountCount: 3 }] });
  });

  it("does not add up members across two clans", async () => {
    const { world, checker, read } = setup(["member", "member"]);
    world.clan(CLAN_B, [{ role: "member", owner: 2 }]);
    world.join(SERVER, [0, 1, 2].map(user));
    await checker.runTick();
    await checker.runTick();
    const result = await read();
    expect(result.status).toBe("clear");
    expect(result.ties.map((tie) => [tie.clanTag, tie.memberCount])).toEqual([[CLAN, 2], [CLAN_B, 1]]);
  });

  it("keeps each server to its own members and asks only for linked users", async () => {
    const { world, checker, read } = setup(["member", "member", "member"], { inServer: [0, 1, 2] });
    world.join(SERVER_B, [user(0), user(99)]);
    await checker.runTick();
    expect((await read(SERVER)).ties[0].memberCount).toBe(3);
    expect(await read(SERVER_B)).toMatchObject({ status: "clear", ties: [{ memberCount: 1 }] });
    expect(world.lookups).toEqual([
      [SERVER, [user(0), user(1), user(2)]],
      [SERVER_B, [user(0), user(1), user(2)]],
    ]);
  });

  it("removes the finding once a complete observation finds nobody, keeping firstFoundAt until then", async () => {
    const { db, world, checker, read } = setup(["leader"]);
    await checker.runTick();
    world.setNow(later(24));
    await checker.runTick();
    expect((await read()).ties[0]).toMatchObject({ firstFoundAt: START, lastConfirmedAt: later(24) });
    world.clan(CLAN, []);
    world.setNow(later(48));
    await checker.runTick();
    expect(await read()).toEqual({ status: "clear", ties: [], checkedAt: later(48) });
    expect(db.tables.blacklistMemberTie).toEqual([]);
  });

  it("stores and logs no user ids, player tags or names", async () => {
    const logged: unknown[] = [];
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((level) =>
      vi.spyOn(console, level).mockImplementation((...args) => void logged.push(...args)),
    );
    const { db, world, checker } = setup(["leader", "member"]);
    world.join(SERVER_B, []);
    world.failLookup(SERVER_B);
    await checker.runTick();
    spies.forEach((spy) => spy.mockRestore());
    const written = JSON.stringify([
      db.tables.blacklistMemberTie,
      db.tables.blacklistMemberTieCoverage,
      db.tables.blacklistMemberTieCheck,
      logged,
    ]);
    expect(logged.length).toBeGreaterThan(0);
    for (const secret of [user(0), user(1), ...world.playerTags, "Secret Name"]) expect(written).not.toContain(secret);
  });
});

describe("blacklist member ties: unknown is never clear", () => {
  it("is unknown before the first check, and with no active blacklisted clan", async () => {
    const { db, checker, read } = setup(["leader"]);
    expect(await read()).toEqual({ status: "unknown", ties: [], checkedAt: null });
    db.tables.blacklistClan.length = 0;
    await checker.runTick();
    expect(await read()).toEqual({ status: "unknown", ties: [], checkedAt: null });
  });

  it.each([
    ["a CoC error", (world: ReturnType<typeof tieWorld>) => world.failClan(CLAN, { status: 500 }), "coc_error"],
    ["an incomplete member list", (world: ReturnType<typeof tieWorld>) => world.truncate(CLAN), "coc_incomplete"],
    ["a failed Discord lookup", (world: ReturnType<typeof tieWorld>) => world.failLookup(SERVER), "discord_lookup"],
  ])("keeps earlier findings through %s and goes stale after 48 hours", async (_name, fail, category) => {
    const { db, world, checker, read } = setup(["member", "member"]);
    await checker.runTick();
    fail(world);
    world.setNow(later(24));
    await checker.runTick();
    expect(db.tables.blacklistMemberTieCheck[0]).toMatchObject({ lastSucceededAt: START, lastFailureCategory: category });
    expect(await read(SERVER, later(48))).toMatchObject({ status: "clear", ties: [{ memberCount: 2 }] });
    expect(await read(SERVER, new Date(later(48).getTime() + 1))).toMatchObject({
      status: "unknown",
      ties: [{ memberCount: 2 }],
      checkedAt: START,
    });
  });

  it("is unknown for a server whose lookup failed while the others are checked", async () => {
    const { world, checker, read } = setup(["member"]);
    world.join(SERVER_B, [user(0)]);
    world.failLookup(SERVER_B);
    await checker.runTick();
    expect((await read(SERVER)).status).toBe("clear");
    expect((await read(SERVER_B)).status).toBe("unknown");
  });

  it("is unknown for a server joined after the observation, and again after it leaves and returns", async () => {
    const { world, checker, read } = setup(["member"]);
    await checker.runTick();
    world.join(SERVER_B, []);
    expect((await read(SERVER_B)).status).toBe("unknown");
    world.leave(SERVER);
    await checker.runTick();
    world.join(SERVER, [user(0)]);
    expect((await read(SERVER)).status).toBe("unknown");
  });

  it("needs every active clan observed", async () => {
    const { world, checker, read } = setup(["member"]);
    world.clan(CLAN_B, []);
    world.failClan(CLAN_B, { status: 500 });
    await checker.runTick();
    await checker.runTick();
    expect((await read()).status).toBe("unknown");
  });

  it("stops counting a deactivated clan", async () => {
    const { db, world, checker, read } = setup(["leader"]);
    world.clan(CLAN_B, []);
    await checker.runTick();
    await checker.runTick();
    db.tables.blacklistClan[0].active = false;
    expect(await read()).toEqual({ status: "clear", ties: [], checkedAt: START });
    await checker.runTick();
    expect(db.tables.blacklistMemberTie).toEqual([]);
  });

  it("asks nothing while the joined servers are unknown", async () => {
    const { db, world, checker, read } = setup(["leader"]);
    world.forgetServers();
    await checker.runTick();
    expect(world.requests).toEqual([]);
    expect(db.tables.blacklistMemberTieCheck).toEqual([]);
    expect((await read()).status).toBe("unknown");
  });

  it("writes nothing when the runtime stops during a check", async () => {
    const { db, world, checker, read } = setup(["leader"]);
    world.onLookup(() => world.stop());
    await checker.runTick();
    expect(db.tables.blacklistMemberTie).toEqual([]);
    expect((await read()).status).toBe("unknown");
  });
});

describe("blacklist member ties: bounded schedule", () => {
  it("asks once per clan per day, also after a restart, and at background priority", async () => {
    const { db, world, checker } = setup(["member"]);
    const contexts: unknown[] = [];
    const getClan = world.deps.coc.getClan;
    world.deps.coc.getClan = async (tag) => {
      contexts.push(getCoCQueueContext()?.priority);
      return getClan(tag);
    };
    await checker.runTick();
    for (const hours of [1, 6, 23]) {
      world.setNow(later(hours));
      await new BlacklistMemberTieChecker(world.deps, db).runTick();
    }
    expect(world.requests).toEqual([CLAN]);
    expect(contexts).toEqual(["background"]);
    world.setNow(later(24));
    await new BlacklistMemberTieChecker(world.deps, db).runTick();
    expect(world.requests).toEqual([CLAN, CLAN]);
  });

  it("retries a failing clan an hour apart, three requests a day at most", async () => {
    const { world, checker } = setup(["member"]);
    world.failClan(CLAN, { status: 500 });
    for (let minutes = 0; minutes < 12 * 60; minutes += 10) {
      world.setNow(new Date(START.getTime() + minutes * 60_000));
      await checker.runTick();
    }
    expect(world.requests).toHaveLength(3);
  });

  it("counts a request that was cut short by a restart", async () => {
    const { db, world } = setup(["member"]);
    world.onLookup(() => world.stop());
    await new BlacklistMemberTieChecker(world.deps, db).runTick();
    expect(db.tables.blacklistMemberTieCheck[0]).toMatchObject({ attempts: 1, lastSucceededAt: null });
  });

  it("treats a clan the game says is gone as empty, not as unknown", async () => {
    const { db, world, checker, read } = setup(["member"]);
    world.failClan(CLAN, { response: { status: 404 } });
    await checker.runTick();
    world.setNow(later(5));
    await checker.runTick();
    expect(world.requests).toHaveLength(1);
    expect(db.tables.blacklistMemberTieCheck[0].lastSucceededAt).not.toBeNull();
    expect((await read()).status).toBe("clear");
  });

  it("takes a small batch per tick, longest waiting first, and a failing clan does not stop the rest", async () => {
    const { db, world, checker } = setup([]);
    const tags = Array.from({ length: 144 }, (_, index) => "#C" + String(index).padStart(3, "0").replace(/[0-9]/g, (digit) => "0289PYLQGR"[Number(digit)]));
    db.tables.blacklistClan.length = 0;
    tags.forEach((tag) => world.clan(tag, []));
    world.failClan(tags[0], { status: 500 });
    await checker.runTick();
    expect(world.requests).toEqual(tags.slice(0, 2));
    await checker.runTick();
    expect(world.requests).toEqual(tags.slice(0, 4));
  });

  it("runs one tick at a time", async () => {
    const { world, checker } = setup(["member"]);
    await Promise.all([checker.runTick(), checker.runTick()]);
    expect(world.requests).toHaveLength(1);
  });

  it("asks Discord for one hundred users at a time", async () => {
    const { world, checker, read } = setup(Array.from({ length: 101 }, () => "member"));
    await checker.runTick();
    expect(world.lookups.map(([, ids]) => ids.length)).toEqual([100, 1]);
    expect((await read()).ties[0].memberCount).toBe(101);
  });

  it("starts only in active polling mode, with no work before the first interval", () => {
    const interval = vi.spyOn(runtimeLifecycle, "setInterval").mockReturnValue(0 as never);
    const coc = { getClan: vi.fn() };
    expect(startBlacklistMemberTieScheduler({} as never, coc, { POLLING_MODE: "mirror" })).toBe(false);
    expect(interval).not.toHaveBeenCalled();
    expect(startBlacklistMemberTieScheduler({} as never, coc, { POLLING_MODE: "active" })).toBe(true);
    expect(interval).toHaveBeenCalledWith(expect.any(Function), BLACKLIST_TIE_TICK_MS);
    expect(coc.getClan).not.toHaveBeenCalled();
    interval.mockRestore();
  });

  it("fetches only the given ids, and cannot answer for a server in an outage", async () => {
    const fetch = vi.fn(async () => new Map([[user(1), {}]]));
    const client = (available: boolean) =>
      ({ guilds: { cache: new Map([[SERVER, { available, members: { fetch } }]]) } }) as never;
    expect([...(await findGuildMemberIds(client(true), SERVER, [user(0), user(1)]))]).toEqual([user(1)]);
    expect(fetch).toHaveBeenCalledWith({ user: [user(0), user(1)], time: 15_000 });
    await expect(findGuildMemberIds(client(false), SERVER, [user(0)])).rejects.toThrow();
    await expect(findGuildMemberIds(client(true), SERVER_B, [user(0)])).rejects.toThrow();
  });
});
