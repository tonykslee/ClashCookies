import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { prisma } from "../src/prisma";
import { PlatformFeaturePolicy } from "../src/services/platformPolicy/PlatformFeaturePolicy";
import {
  listClanHolds,
  listPolicyChanges,
  listPolicyGuilds,
  readPolicy,
  savePolicyChange,
  undoPolicyChange,
  type PolicyChangeRequest,
} from "../src/services/platformPolicy/PlatformPolicyStore";
import { createPlatformPolicySync } from "../src/services/PlatformPolicySync";
import { assertDisposableDatabaseUrl, resetDisposableDatabase } from "./helpers/disposableDatabase";

/**
 * The platform policy store against real PostgreSQL and the checked-in migration SQL.
 * Skipped unless PLATFORM_POLICY_PG_TEST_URL is set (see scripts/verify-postgres-suites.sh).
 */
const url = process.env.PLATFORM_POLICY_PG_TEST_URL;
if (url) {
  assertDisposableDatabaseUrl(url, "platform_policy_test");
  process.env.DATABASE_URL = url;
  process.env.POLLING_MODE = "mirror"; // The console is not the active runtime.
}

const OWNER = "100000000000000001";
const OTHER = "100000000000000002";
const SERVER = "200000000000000001";
const LOCK = 721598433;

let sequence = 0;
type Request = Partial<Omit<PolicyChangeRequest, "change">> & { change?: PolicyChangeRequest["change"] };
const request = (expectedVersion: number, overrides: Request = {}): PolicyChangeRequest => ({
  actorId: OWNER,
  ownerId: OWNER,
  requestId: `request-${(sequence += 1)}`,
  expectedVersion,
  change: { kind: "set-stage", feature: "todo", stage: "off" },
  reason: "incident",
  ...overrides,
});
const stage = (feature: string, value: "off" | "test" | "on") => ({ kind: "set-stage" as const, feature, stage: value });
const version = async () => (await readPolicy())?.version ?? 0;

/** Holds the store's own lock until both writers wait for it, so the two really do overlap. */
async function contend<A, B>(first: () => Promise<A>, second: () => Promise<B>): Promise<[A, B]> {
  let both: Promise<[A, B]> | undefined;
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${LOCK}::bigint)`;
    both = Promise.all([first(), second()]);
    const deadline = Date.now() + 2500;
    while (Date.now() < deadline) {
      const [row] = await tx.$queryRaw<Array<{ waiting: number }>>`
        SELECT count(*)::int AS waiting FROM pg_locks
        WHERE locktype = 'advisory' AND NOT granted AND objid = ${LOCK}::oid
          AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`;
      if (row.waiting === 2) return;
      await new Promise((done) => setTimeout(done, 20));
    }
    throw new Error("Both saves must wait for the policy lock");
  });
  return both!;
}

describe.skipIf(!url)("platform policy (PostgreSQL)", () => {
  beforeAll(async () => {
    // Also proves the database is marked disposable before anything is dropped.
    await resetDisposableDatabase(prisma, url!, ["BotSetting"], "platform_policy_test");
    await prisma.$executeRaw`INSERT INTO "BotSetting" ("key", "value", "updatedAt") VALUES ('kept', 'yes', now())`;
    for (const table of ["PlatformPolicyState", "PlatformPolicyChange", "PlatformPolicyRuntime", "PlatformPolicyGuild"]) {
      await prisma.$executeRawUnsafe(`DROP TABLE IF EXISTS "${table}"`);
    }
    // The migration itself, on top of a schema that already holds everything else and data.
    for (const migration of ["20261229120000_add_platform_policy", "20261230010000_add_platform_policy_guild"]) {
      execFileSync(process.execPath, [
        require.resolve("prisma/build/index.js"), "db", "execute", "--url", url!,
        "--file", resolve(`prisma/migrations/${migration}/migration.sql`),
      ], { stdio: "pipe" });
    }
  }, 60_000);

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it("keeps what was already in the database and starts with no policy", async () => {
    expect(await prisma.botSetting.findUnique({ where: { key: "kept" } })).toMatchObject({ value: "yes" });
    expect(await readPolicy()).toBeNull();
    expect(await listPolicyChanges()).toEqual([]);
  });

  it("refuses everyone but the owner, bad input and stages above the code limit, writing nothing", async () => {
    expect(await savePolicyChange(request(0, { actorId: OTHER }))).toEqual({ outcome: "not_owner" });
    expect(await savePolicyChange(request(0, { ownerId: undefined }))).toEqual({ outcome: "not_owner" });
    for (const bad of [
      { reason: "   " },
      { reason: "x".repeat(251) },
      { requestId: "" },
      { change: stage("nothing", "off") },
      { change: stage("todo", "beta" as never) },
      { change: { kind: "set-test-server" as const, guildId: "123", on: true } },
      { change: { kind: "set-tester" as const, userId: "not-an-id", on: true } },
      { change: stage("help", "off") },
    ]) {
      expect(await savePolicyChange(request(0, bad))).toMatchObject({ outcome: "invalid" });
    }
    for (const change of [stage("ticket", "on"), stage("compo", "on"), stage("farm-war", "on")]) {
      expect(await savePolicyChange(request(0, { change }))).toMatchObject({ outcome: "above_ceiling" });
    }
    expect(await readPolicy()).toBeNull();
    expect(await prisma.platformPolicyChange.count()).toBe(0);
  });

  it("lets one of two first saves win and tells the other it is out of date", async () => {
    const results = await contend(
      () => savePolicyChange(request(0, { change: stage("todo", "off") })),
      () => savePolicyChange(request(0, { change: stage("announce", "off") })),
    );
    expect(results.map((r) => r.outcome).sort()).toEqual(["conflict", "saved"]);
    expect(results).toContainEqual({ outcome: "conflict", version: 1 });
    expect(await version()).toBe(1);
    expect(await prisma.platformPolicyChange.count()).toBe(1);
  });

  it("lets one of two later saves on the same version win", async () => {
    const results = await contend(
      () => savePolicyChange(request(1, { change: stage("duskit", "on") })),
      () => savePolicyChange(request(1, { change: stage("duskit", "off") })),
    );
    expect(results.map((r) => r.outcome).sort()).toEqual(["conflict", "saved"]);
    expect(await version()).toBe(2);
  });

  it("saves a repeated request once and refuses its id for anything else", async () => {
    const first = request(2, { change: { kind: "set-test-server", guildId: SERVER, on: true }, reason: "  pilot  " });
    const [a, b] = await contend(() => savePolicyChange(first), () => savePolicyChange(first));
    expect([a.outcome, b.outcome].sort()).toEqual(["duplicate", "saved"]);
    const repeat = await savePolicyChange(first);
    expect(repeat).toMatchObject({ outcome: "duplicate", original: { version: 3, reason: "pilot" } });
    expect(await savePolicyChange({ ...first, change: stage("todo", "on") }))
      .toEqual({ outcome: "invalid", problem: "request_reused" });
    expect(await savePolicyChange({ ...first, reason: "different" }))
      .toEqual({ outcome: "invalid", problem: "request_reused" });
    expect(await version()).toBe(3);
    expect((await readPolicy())!.document.testServers).toEqual([SERVER]);
  });

  it("records nothing for a change that is already so", async () => {
    expect(await savePolicyChange(request(3, { change: { kind: "set-test-server", guildId: SERVER, on: true } })))
      .toEqual({ outcome: "unchanged", version: 3 });
    expect(await version()).toBe(3);
  });

  it("saves state, history and version together or not at all", async () => {
    await prisma.$executeRawUnsafe(
      `ALTER TABLE "PlatformPolicyChange" ADD CONSTRAINT "refuse_history" CHECK ("reason" <> 'boom')`,
    );
    const before = await readPolicy();
    await expect(savePolicyChange(request(3, { change: stage("clan", "off"), reason: "boom" }))).rejects.toThrow();
    expect(await readPolicy()).toEqual(before);
    await prisma.$executeRawUnsafe(`ALTER TABLE "PlatformPolicyChange" DROP CONSTRAINT "refuse_history"`);
  });

  it("undoes a change with a new one, unless something newer changed the same thing", async () => {
    await savePolicyChange(request(3, { change: stage("clan", "off") })); // 4
    await savePolicyChange(request(4, { change: stage("remindme", "off") })); // 5
    const undo = (target: number, expectedVersion: number, requestId = `undo-${(sequence += 1)}`) =>
      undoPolicyChange({ actorId: OWNER, ownerId: OWNER, requestId, expectedVersion, version: target, reason: "undo" });

    expect(await undo(4, 4)).toEqual({ outcome: "conflict", version: 5 });
    expect(await undo(4, 5, "undo-clan")).toEqual({ outcome: "saved", version: 6 });
    expect((await readPolicy())!.document.stages).toMatchObject({ clan: "on", remindme: "off" });
    expect(await undo(4, 5, "undo-clan")).toMatchObject({ outcome: "duplicate", original: { version: 6 } });
    expect(await undo(5, 6, "undo-clan")).toEqual({ outcome: "invalid", problem: "request_reused" });
    expect(await undo(4, 6)).toEqual({ outcome: "superseded", version: 6 });
    expect(await undo(99, 6)).toEqual({ outcome: "invalid", problem: "no_such_change" });
    expect(await undoPolicyChange({ actorId: OTHER, ownerId: OWNER, requestId: "x", expectedVersion: 6, version: 5, reason: "no" }))
      .toEqual({ outcome: "not_owner" });

    const [newest] = await listPolicyChanges({ limit: 1 });
    expect(newest).toMatchObject({ version: 6, kind: "set-stage", target: "clan", before: "off", after: "on", undoesVersion: 4 });
  });

  it("holds an undo to the code limit too", async () => {
    // A stage the code allowed before a release lowered its limit.
    await prisma.platformPolicyChange.create({
      data: {
        version: 7, requestId: "old-release", actorId: OWNER, kind: "set-stage", target: "ticket",
        before: "on", after: "test", reason: "older release",
      },
    });
    await prisma.platformPolicyState.update({ where: { id: 1 }, data: { version: 7 } });
    expect(await undoPolicyChange({ actorId: OWNER, ownerId: OWNER, requestId: "undo-ticket", expectedVersion: 7, version: 7, reason: "undo" }))
      .toMatchObject({ outcome: "above_ceiling" });
    expect(await version()).toBe(7);
  });

  it("lists history newest first, in bounded pages", async () => {
    expect((await listPolicyChanges({ limit: 2 })).map((c) => c.version)).toEqual([7, 6]);
    expect((await listPolicyChanges({ before: 6, limit: 2 })).map((c) => c.version)).toEqual([5, 4]);
    expect(await listPolicyChanges({ limit: 1000 })).toHaveLength(7);
    for (let at = await version(); at < 105; at += 1) {
      await savePolicyChange(request(at, { change: { kind: "set-tester", userId: OTHER, on: at % 2 === 1 } }));
    }
    expect(await listPolicyChanges({ limit: 1000 })).toHaveLength(100);
  }, 60_000);

  it("is picked up by the runtime, which records what it applied", async () => {
    const runtime = new PlatformFeaturePolicy({ isActive: () => true });
    await runtime.refresh();
    const use = { guildId: SERVER, userId: OTHER, isPrimary: false };
    expect(runtime.decide("remindme", use)).toBe("refused");
    const at = await version();
    await savePolicyChange(request(at, { change: stage("remindme", "on") }));
    await runtime.refresh();
    expect(runtime.decide("remindme", use)).toBe("allowed");
    expect(await prisma.platformPolicyRuntime.findMany()).toEqual([
      expect.objectContaining({ appliedVersion: at + 1, refusal: null }),
    ]);
  });

  it("keeps one row per server through a join, an outage, a rename and a leave", async () => {
    const handlers = new Map<string, (...args: any[]) => void>();
    const server = { id: SERVER, name: "Test server" };
    const cache = new Map([[SERVER, server]]);
    await prisma.platformPolicyGuild.create({
      data: { guildId: "200000000000000009", name: "Left while stopped", isPrimary: false, joined: true, version: 1, status: "updated", attempts: 1, updatedAt: new Date() },
    });
    const sync = createPlatformPolicySync({
      client: { guilds: { cache }, on: (event: string, handler: never) => handlers.set(event, handler) } as never,
      primaryId: "200000000000000000",
      config: { enabled: false } as never,
      primary: { commands: [], applicationCommands: undefined },
      isActive: () => true,
    });
    sync.watch();
    await sync.run();
    const rows = async () => (await listPolicyGuilds()).map(({ guildId, name, joined, version, status }) => ({ guildId, name, joined, version, status }));
    expect(await rows()).toEqual([
      { guildId: SERVER, name: "Test server", joined: true, version: 0, status: "updated" },
      { guildId: "200000000000000009", name: "Left while stopped", joined: false, version: 1, status: "updated" },
    ]);
    handlers.get("guildUpdate")!(server, { ...server, name: "Renamed" });
    await vi.waitFor(async () => expect(await rows()).toContainEqual(expect.objectContaining({ guildId: SERVER, name: "Renamed" })));
    // Joined again while Discord has no name for it: the recorded name stays.
    handlers.get("guildCreate")!({ id: SERVER, name: "" });
    await new Promise((done) => setTimeout(done, 200));
    expect(await rows()).toContainEqual(expect.objectContaining({ guildId: SERVER, name: "Renamed", joined: true }));
    handlers.get("guildDelete")!(server);
    await vi.waitFor(async () => expect(await rows()).toContainEqual({ guildId: SERVER, name: "Renamed", joined: false, version: 0, status: "updated" }));
  });
});

describe.skipIf(!url)("linked clan holds (PostgreSQL)", () => {
  const HELD = "#2QG2C08UP";
  const FINE = "#2RVGJYLC0";
  const HOME = "300000000000000001";
  const at = new Date("2026-12-01T00:00:00Z");
  const decide = (value: "allow" | "hold" | "auto", clanTag = HELD, guildId = SERVER) =>
    ({ kind: "set-clan-decision" as const, guildId, clanTag, value });
  const autoHold = (on: boolean) => ({ kind: "set-auto-hold" as const, on });
  const save = async (change: PolicyChangeRequest["change"]) => savePolicyChange(request(await version(), { change }));
  const undo = async (target: number) =>
    undoPolicyChange({ actorId: OWNER, ownerId: OWNER, requestId: `undo-${(sequence += 1)}`,
      expectedVersion: await version(), version: target, reason: "undo" });
  const read = async () => listClanHolds((await readPolicy())?.document ?? null);
  const rows = async () => (await read()).clans.map((row) => [row.clanTag, row.decision, row.blacklisted, row.held]);

  beforeAll(async () => {
    await prisma.platformPolicyState.deleteMany();
    await prisma.platformPolicyChange.deleteMany();
    await prisma.platformPolicyGuild.deleteMany();
    await prisma.guildClan.deleteMany();
    await prisma.blacklistClan.deleteMany();
    for (const [guildId, clanTag] of [[SERVER, HELD], [SERVER, FINE], [HOME, HELD]]) {
      await prisma.guildClan.create({ data: { guildId: guildId!, clanTag: clanTag!, name: "Synthetic" } });
    }
    await prisma.blacklistClan.create({ data: { clanTag: HELD, sourceLabel: "synthetic", firstSeenAt: at, lastSeenAt: at } });
    await prisma.platformPolicyGuild.create({
      data: { guildId: HOME, name: "Home", isPrimary: true, joined: true, version: 0, status: "updated", attempts: 0, updatedAt: at },
    });
  });

  it("lists blacklisted links, holding none before a policy is saved and never the home server", async () => {
    expect(await read()).toEqual({
      blacklistKnown: true,
      truncated: false,
      clans: [{ guildId: SERVER, clanTag: HELD, name: "Synthetic", type: "COMPETITIVE",
        decision: "auto", blacklisted: true, held: false }],
    });
  });

  it("saves decisions and the automatic switch with history, and undoes them", async () => {
    expect(await save(autoHold(true))).toMatchObject({ outcome: "unchanged" });
    expect(await save(decide("allow"))).toEqual({ outcome: "saved", version: 1 });
    expect(await rows()).toEqual([[HELD, "allow", true, false]]);
    expect(await save(decide("allow"))).toEqual({ outcome: "unchanged", version: 1 });
    expect(await save(autoHold(false))).toEqual({ outcome: "saved", version: 2 });
    expect(await save(decide("hold", FINE))).toEqual({ outcome: "saved", version: 3 });
    expect(await rows()).toEqual([[HELD, "allow", true, false], [FINE, "hold", false, true]]);
    expect((await listPolicyChanges()).map((row) => [row.kind, row.target, row.before, row.after])).toEqual([
      ["set-clan-decision", `${SERVER}:${FINE}`, "auto", "hold"],
      ["set-auto-hold", "automatic", true, false],
      ["set-clan-decision", `${SERVER}:${HELD}`, "auto", "allow"],
    ]);

    expect(await undo(1)).toEqual({ outcome: "saved", version: 4 });
    expect(await undo(2)).toEqual({ outcome: "saved", version: 5 });
    expect((await readPolicy())!.document).toMatchObject({ autoHold: true, clanDecisions: { [`${SERVER}:${FINE}`]: "hold" } });
    expect(await rows()).toEqual([[HELD, "auto", true, true], [FINE, "hold", false, true]]);
  });

  it("decides only for clans a server links, and can always go back to automatic", async () => {
    for (const change of [decide("hold", "#PYLQ0289"), decide("allow", HELD, "400000000000000001")]) {
      expect(await save(change)).toEqual({ outcome: "invalid", problem: "clan_not_linked" });
    }
    for (const change of [decide("maybe" as never), decide("hold", "not a tag"), autoHold("yes" as never)]) {
      expect(await save(change)).toMatchObject({ outcome: "invalid" });
    }
    await prisma.guildClan.delete({ where: { guildId_clanTag: { guildId: SERVER, clanTag: FINE } } });
    expect(await save(decide("auto", FINE))).toMatchObject({ outcome: "saved" });
    expect((await readPolicy())!.document.clanDecisions).toEqual({});
  });

  it("says the blacklist is unknown instead of clear", async () => {
    await save(decide("allow"));
    await prisma.$executeRawUnsafe(`ALTER TABLE "BlacklistClan" RENAME TO "BlacklistClanAway"`);
    try {
      expect(await read()).toMatchObject({ blacklistKnown: false, clans: [{ clanTag: HELD, blacklisted: null, held: false }] });
    } finally {
      await prisma.$executeRawUnsafe(`ALTER TABLE "BlacklistClanAway" RENAME TO "BlacklistClan"`);
    }
  });
});
