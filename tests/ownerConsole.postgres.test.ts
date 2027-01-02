import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import http from "node:http";
import { createServer, type AddressInfo } from "node:net";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { COMPO_SIMILAR_CORE_POLICY } from "../src/helper/compoRosterScoring";
import { prisma } from "../src/prisma";
import { assertDisposableDatabaseUrl, resetDisposableDatabase } from "./helpers/disposableDatabase";

/**
 * The owner console as its own process, connected to real PostgreSQL only through the checked-in
 * least-privilege role. Skipped unless OWNER_CONSOLE_PG_TEST_URL is set (see scripts/verify-postgres-suites.sh).
 */
const url = process.env.OWNER_CONSOLE_PG_TEST_URL;
if (url) {
  assertDisposableDatabaseUrl(url, "owner_console_test");
  process.env.DATABASE_URL = url;
}

const root = resolve(__dirname, "..");
const OWNER = "100000000000000001";
const SERVER = "200000000000000001";
const HOST = "console.example";
const ORIGIN = `https://${HOST}`;
const LOCK = 721598433;
const ROLE_SQL = "ops/owner-console/database-role.sql";

const prismaCli = (args: string[], input?: string) =>
  spawnSync(process.execPath, [require.resolve("prisma/build/index.js"), ...args], { cwd: root, input, encoding: "utf8" });

let roleUrl = "";
let child: ChildProcess;
let port = 0;
let output = "";
let cookie = "";

const freePort = () =>
  new Promise<number>((done) => {
    const probe = createServer().listen(0, "127.0.0.1", () => {
      const { port: free } = probe.address() as AddressInfo;
      probe.close(() => done(free));
    });
  });

function send(path: string, payload?: object): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: any }> {
  return new Promise((done, reject) => {
    const headers = { host: HOST, cookie, ...(payload ? { origin: ORIGIN, "content-type": "application/json" } : {}) };
    const request = http.request(
      { host: "127.0.0.1", port, path, method: payload ? "POST" : "GET", headers, agent: false },
      (response) => {
        let text = "";
        response.on("data", (chunk) => (text += chunk));
        response.on("end", () => done({ status: response.statusCode!, headers: response.headers, body: text ? JSON.parse(text) : null }));
      },
    );
    request.on("error", reject);
    request.end(payload ? JSON.stringify(payload) : undefined);
  });
}

const first = (values: string[] | undefined) => values![0].split(";")[0];

async function signIn(): Promise<void> {
  cookie = "";
  const login = await send("/auth/discord/login");
  cookie = first(login.headers["set-cookie"]);
  const state = new URL(String(login.headers.location)).searchParams.get("state")!;
  const done = await send(`/auth/discord/callback?code=abc&state=${state}`);
  cookie = done.headers["set-cookie"]!.map((value) => value.split(";")[0]).find((value) => value.startsWith("__Host-dusk_console_session="))!;
}

const save = (requestId: string, expectedVersion: number, change: object) =>
  send("/api/policy/changes", { requestId, expectedVersion, reason: "incident", change });
const stage = (feature: string, value: string) => ({ kind: "set-stage", feature, stage: value });

describe.skipIf(!url)("owner console process (PostgreSQL, restricted role)", () => {
  beforeAll(async () => {
    // Proves the database is marked disposable before a role is created or anything else is written.
    await resetDisposableDatabase(
      prisma,
      url!,
      ["PlatformPolicyState", "PlatformPolicyChange", "PlatformPolicyRuntime", "PlatformPolicyGuild", "BotSetting",
        "GuildClan", "BlacklistClan", "GuildSetup", "TrackedClan", "ClanWarHistory", "FwaClanWarLogCurrent",
        "SyncClanReadinessSnapshot", "BlacklistMemberTie", "BlacklistMemberTieCoverage", "LinkedClanHealth",
        "TelemetryUserCommandAggregate"],
      "owner_console_test",
    );
    for (let run = 0; run < 2; run += 1) {
      const applied = prismaCli(["db", "execute", "--url", url!, "--file", ROLE_SQL]);
      expect(applied.status, applied.stderr).toBe(0);
    }
    const password = randomBytes(24).toString("hex");
    await prisma.$executeRawUnsafe(`ALTER ROLE dusk_owner_console PASSWORD '${password}'`);
    const restricted = new URL(url!);
    restricted.username = "dusk_owner_console";
    restricted.password = password;
    roleUrl = restricted.toString();

    port = await freePort();
    child = spawn(
      process.execPath,
      ["-r", "ts-node/register/transpile-only", "-r", "./tests/helpers/ownerConsoleDiscordStub.cjs", "src/OwnerConsole.ts"],
      {
        cwd: root,
        env: {
          PATH: process.env.PATH,
          DUSK_OWNER_CONSOLE_ENABLED: "true",
          DUSK_OWNER_CONSOLE_ORIGIN: ORIGIN,
          DUSK_OWNER_CONSOLE_PORT: String(port),
          DUSK_OWNER_CONSOLE_SESSION_SECRET: randomBytes(32).toString("hex"),
          DUSK_OWNER_CONSOLE_DATABASE_URL: roleUrl,
          DISCORD_OAUTH_CLIENT_ID: "client-id",
          DISCORD_OAUTH_CLIENT_SECRET: "client-secret",
          DUSK_PLATFORM_OWNER_ID: OWNER,
          OWNER_CONSOLE_STUB_ACCOUNT: OWNER,
          // Unreachable: the process must connect with its own URL, never this one.
          DATABASE_URL: "postgresql://bot@127.0.0.1:1/bot",
        },
      },
    );
    for (const stream of [child.stdout!, child.stderr!]) stream.on("data", (chunk) => (output += chunk));
    const deadline = Date.now() + 45_000;
    while (!output.includes("event=listening")) {
      if (Date.now() > deadline || child.exitCode !== null) throw new Error(`The console did not start: ${output}`);
      await new Promise((done) => setTimeout(done, 50));
    }
    await signIn();
  }, 90_000);

  afterAll(async () => {
    if (child && child.exitCode === null) child.kill("SIGKILL");
    await prisma.$disconnect();
  });

  it("saves, undoes and reads history with no bot running", async () => {
    expect((await send("/api/policy")).body).toMatchObject({ saved: false, version: 0, runtime: { known: false } });
    expect(await save("a", 0, stage("todo", "off"))).toMatchObject({ status: 201, body: { outcome: "saved", version: 1 } });
    expect(await save("b", 1, { kind: "set-test-server", guildId: SERVER, on: true })).toMatchObject({ status: 201 });
    expect(await save("a", 0, stage("todo", "off"))).toMatchObject({ status: 200, body: { outcome: "duplicate" } });
    expect(await save("c", 0, stage("link", "off"))).toMatchObject({ status: 409, body: { outcome: "conflict", version: 2 } });
    expect(await save("d", 2, stage("ticket", "on"))).toMatchObject({ status: 422, body: { outcome: "above_ceiling" } });
    expect(await send("/api/policy/undo", { requestId: "e", expectedVersion: 2, reason: "resolved", version: 1 })).toMatchObject({
      status: 201,
      body: { outcome: "saved", version: 3 },
    });

    const at = new Date("2026-01-02T03:04:05.000Z");
    await prisma.platformPolicyRuntime.create({ data: { id: 1, appliedVersion: 2, appliedAt: at, heartbeatAt: at } });
    const server = { guildId: SERVER, name: "Test server", isPrimary: false, joined: true, version: 2, status: "waiting", attempts: 1 };
    await prisma.platformPolicyGuild.create({ data: { ...server, errorCategory: "rate_limited", updatedAt: at } });
    const policy = (await send("/api/policy")).body;
    expect(policy.servers).toEqual([{ id: SERVER, name: "Test server", isPrimary: false, joined: true, status: "waiting",
      version: 2, attempts: 1, errorCategory: "rate_limited", updatedAt: at.toISOString() }]);
    expect(policy).toMatchObject({ saved: true, version: 3, testServers: [SERVER], runtime: { known: true, appliedVersion: 2 } });
    expect(policy.features.find((feature: any) => feature.id === "todo").stage).toBe("on");

    const page = (await send("/api/history?limit=2")).body;
    expect(page.changes.map((row: any) => [row.version, row.actorId, row.undoesVersion])).toEqual([[3, OWNER, 1], [2, OWNER, null]]);
    expect((await send(`/api/history?before=${page.nextBefore}`)).body.changes.map((row: any) => row.version)).toEqual([1]);
  }, 30_000);

  it.each([
    ['UPDATE "PlatformPolicyChange" SET "reason" = \'rewritten\'', "PlatformPolicyChange"],
    ['DELETE FROM "PlatformPolicyChange"', "PlatformPolicyChange"],
    ['TRUNCATE "PlatformPolicyChange"', "PlatformPolicyChange"],
    ['DELETE FROM "PlatformPolicyState"', "PlatformPolicyState"],
    ['UPDATE "PlatformPolicyRuntime" SET "refusal" = NULL', "PlatformPolicyRuntime"],
    ['UPDATE "PlatformPolicyGuild" SET "status" = \'updated\'', "PlatformPolicyGuild"],
    ['INSERT INTO "PlatformPolicyGuild" VALUES (\'1\', \'x\', false, true, 0, \'updated\', 0, NULL, now())', "PlatformPolicyGuild"],
    ['DELETE FROM "PlatformPolicyGuild"', "PlatformPolicyGuild"],
    ['UPDATE "GuildClan" SET "name" = NULL', "GuildClan"],
    ['DELETE FROM "GuildClan"', "GuildClan"],
    ['UPDATE "BlacklistClan" SET "active" = false', "BlacklistClan"],
    ['DELETE FROM "BlacklistClan"', "BlacklistClan"],
    ['SELECT * FROM "BotSetting"', "BotSetting"],
    ['SELECT * FROM "PlayerLink"', "PlayerLink"],
    ['SELECT "fillerPlayerTags" FROM "SyncClanReadinessSnapshot"', "SyncClanReadinessSnapshot"],
    ['SELECT "leaderChannelId" FROM "TrackedClan"', "TrackedClan"],
    ['SELECT "leaderRoleId" FROM "GuildSetup"', "GuildSetup"],
    ['SELECT "opponentName" FROM "ClanWarHistory"', "ClanWarHistory"],
    ['SELECT "clanName" FROM "FwaClanWarLogCurrent"', "FwaClanWarLogCurrent"],
    ['SELECT "warLogConsoleOnly" FROM "LinkedClanHealth"', "LinkedClanHealth"],
    ['UPDATE "LinkedClanHealth" SET "lineupCapture" = NULL', "LinkedClanHealth"],
    ['DELETE FROM "BlacklistMemberTie"', "BlacklistMemberTie"],
    ['UPDATE "BlacklistMemberTieCoverage" SET "observedAt" = now()', "BlacklistMemberTieCoverage"],
    ['UPDATE "TrackedClan" SET "name" = NULL', "TrackedClan"],
    ['SELECT "totalDurationMs" FROM "TelemetryUserCommandAggregate"', "TelemetryUserCommandAggregate"],
    ['UPDATE "TelemetryUserCommandAggregate" SET "count" = 0', "TelemetryUserCommandAggregate"],
    ['DELETE FROM "TelemetryUserCommandAggregate"', "TelemetryUserCommandAggregate"],
    ['CREATE TABLE "Extra" ("id" INTEGER)', "schema public"],
  ])("refuses the role: %s", (statement, what) => {
    const run = prismaCli(["db", "execute", "--url", roleUrl, "--stdin"], `${statement};`);
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("permission denied");
    expect(run.stderr).toContain(what);
  }, 30_000);

  it("shows linked clan holds, saves a decision, and says unknown without the grants", async () => {
    const at = new Date("2026-01-02T03:04:05.000Z");
    const clanTag = "#2QG2C08UP";
    await prisma.guildClan.create({ data: { guildId: SERVER, clanTag, name: "Synthetic" } });
    await prisma.blacklistClan.create({ data: { clanTag, sourceLabel: "synthetic", firstSeenAt: at, lastSeenAt: at } });
    const holds = async () => (await send("/api/policy")).body.holds;
    const row = { guildId: SERVER, clanTag, name: "Synthetic", type: "COMPETITIVE", blacklisted: true };
    expect(await holds()).toEqual({
      autoHold: true, blacklistKnown: true, truncated: false, clans: [{ ...row, decision: "auto", held: true }],
    });
    const at3 = (await send("/api/policy")).body.version;
    expect(await save("h", at3, { kind: "set-clan-decision", guildId: SERVER, clanTag, value: "allow" }))
      .toMatchObject({ status: 201 });
    expect((await holds()).clans).toEqual([{ ...row, decision: "allow", held: false }]);

    const revoke = (table: string) => prisma.$executeRawUnsafe(`REVOKE SELECT ON "${table}" FROM dusk_owner_console`);
    await revoke("BlacklistClan");
    expect(await holds()).toMatchObject({ blacklistKnown: false, clans: [{ clanTag, blacklisted: null }] });
    await revoke("GuildClan");
    expect(await holds()).toMatchObject({ autoHold: true, clans: null });
    // The rest of the policy stays readable.
    expect((await send("/api/policy")).body.saved).toBe(true);
    await prisma.$executeRawUnsafe(`GRANT SELECT ON "GuildClan", "BlacklistClan" TO dusk_owner_console`);
  }, 30_000);

  it("reads the Servers and Clans screens through the column grants, and loses only what it may not read", async () => {
    const hours = (count: number) => new Date(Date.now() - count * 3_600_000);
    const home = "200000000000000009";
    const [bad, ours] = ["#2QG2C08UP", "#2QG2C08UL"];
    await prisma.platformPolicyGuild.create({
      data: { guildId: home, name: "Home", isPrimary: true, joined: true, version: 0, status: "updated", attempts: 0, updatedAt: hours(1) },
    });
    await prisma.guildSetup.create({ data: { guildId: SERVER, activatedAt: hours(100) } });
    await prisma.trackedClan.create({ data: { tag: ours, name: "Ours" } });
    await prisma.clanWarHistory.create({
      data: { clanTag: ours, matchType: "FWA", expectedOutcome: "LOSE", actualOutcome: "WIN", clanStars: 101,
        warStartTime: hours(48), warEndTime: hours(24) },
    });
    await prisma.fwaClanWarLogCurrent.create({
      data: { clanTag: bad, endTime: hours(24), teamSize: 50, opponentTag: "#2QG2C08UG", opponentInfo: "fwa", result: "win",
        sourceSyncedAt: hours(1) },
    });
    await prisma.syncClanReadinessSnapshot.create({
      data: { guildId: home, syncTime: hours(20), clanTag: ours, memberCount: 50, unresolvedWeightCount: 0,
        projectionComplete: true, algorithmVersion: "synthetic", compositionCapture: JSON.stringify({ fwaLineupSimilarity: {
          algorithmVersion: COMPO_SIMILAR_CORE_POLICY.policyVersion, similarCount: 10, referenceCount: 40 } }) },
    });
    await prisma.blacklistMemberTie.create({
      data: { guildId: SERVER, clanTag: bad, memberCount: 4, leaderMemberCount: 1, accountCount: 4,
        firstFoundAt: hours(30), lastConfirmedAt: hours(30) },
    });
    await prisma.blacklistMemberTieCoverage.create({ data: { guildId: SERVER, clanTag: bad, observedAt: hours(30) } });
    // The type the database holds for a server's clan here, as linked in the test above.
    await prisma.guildClan.update({ where: { guildId_clanTag: { guildId: SERVER, clanTag: bad } }, data: { type: "FWA" } });

    await prisma.linkedClanHealth.create({
      data: { clanTag: bad, rosterSyncedAt: hours(20), lineupCapture: JSON.stringify({ fwaLineupSimilarity: {
        algorithmVersion: COMPO_SIMILAR_CORE_POLICY.policyVersion, similarCount: 20, referenceCount: 40 } }) },
    });

    // The read above is cached for this policy version, so each reading starts with a save.
    const overview = async (requestId: string) => {
      const version = (await send("/api/policy")).body.version;
      await save(requestId, version, { kind: "set-tester", userId: requestId.padStart(18, "3"), on: true });
      return (await send("/api/overview")).body;
    };
    const full = await overview("41");
    expect(full).toMatchObject({ blacklistKnown: true, similarKnown: true, homeKnown: true, truncated: false });
    expect(full.servers.find((row: any) => row.id === SERVER)).toMatchObject({
      clans: 1, setup: "on", ties: { status: "flagged", clans: [{ clanTag: bad, members: 4, leaders: 1 }] },
    });
    expect(full.clans.find((row: any) => row.clanTag === ours)).toMatchObject({
      name: "Ours", home: true, type: "FWA", similar: { short: "25%" }, syncs: [{ outcome: "upset" }],
    });
    expect(full.clans.find((row: any) => row.clanTag === bad)).toMatchObject({
      home: false, syncs: [{ outcome: "win" }], similar: { short: "50%", from: "war" },
    });

    const tables = ["ClanWarHistory", "BlacklistMemberTie", "LinkedClanHealth"];
    for (const table of tables) await prisma.$executeRawUnsafe(`REVOKE SELECT ON "${table}" FROM dusk_owner_console`);
    await prisma.$executeRawUnsafe(`REVOKE SELECT ("clanTag") ON "ClanWarHistory" FROM dusk_owner_console`);
    await prisma.$executeRawUnsafe(`REVOKE SELECT ("clanTag") ON "LinkedClanHealth" FROM dusk_owner_console`);
    const partial = await overview("42");
    expect(partial.servers.find((row: any) => row.id === SERVER)).toMatchObject({ clans: 1, ties: null });
    expect(partial.clans.find((row: any) => row.clanTag === ours)).toMatchObject({ syncs: null, similar: { short: "25%" } });
    expect(partial.clans.find((row: any) => row.clanTag === bad)).toMatchObject({ similar: null, similarUnread: true });
    expect(prismaCli(["db", "execute", "--url", url!, "--file", ROLE_SQL]).status).toBe(0);
    expect((await overview("43")).clans.find((row: any) => row.clanTag === ours).syncs).toHaveLength(1);
  }, 60_000);

  it("counts personal use only outside servers Dusk is or was in, and says unknown without the grant", async () => {
    const hours = (count: number) => new Date(Date.now() - count * 3_600_000);
    const [with_, left, without] = [SERVER, "200000000000000007", "200000000000000008"];
    const [ann, ben, cat] = ["300000000000000001", "300000000000000002", "300000000000000003"];
    await prisma.platformPolicyGuild.create({
      data: { guildId: left, name: "Left", isPrimary: false, joined: false, version: 0, status: "updated", attempts: 0, updatedAt: hours(1) },
    });
    const use = (commandName: string, guildId: string, userId: string, count: number, failureCount = 0, bucketStart = hours(2), subcommand = "") =>
      ({ commandName, guildId, userId, count, failureCount, bucketStart, subcommand });
    await prisma.telemetryUserCommandAggregate.createMany({
      data: [
        use("todo", "global", ann, 3, 1),
        use("todo", "global", ann, 2, 0, hours(30)),
        use("todo", without, ann, 1),
        use("todo", without, ben, 4),
        use("account", without, ben, 1, 0, hours(3), "view"),
        // Through a server that has Dusk, or had it: never personal use.
        use("todo", with_, cat, 50),
        use("potion", left, cat, 50),
        // Not a personal command, before personal use began, and older than the period.
        use("link", "global", cat, 50),
        use("potion", "global", cat, 50, 0, new Date("2026-12-27T23:00:00.000Z")),
        use("potion", "global", cat, 50, 0, hours(31 * 24), "old"),
      ],
    });
    const read = async () => (await send("/api/personal-use")).body;

    await prisma.$executeRawUnsafe(`REVOKE SELECT ("userId") ON "TelemetryUserCommandAggregate" FROM dusk_owner_console`);
    expect((await read()).use).toBeNull();
    // The rest of the console keeps working.
    expect((await send("/api/policy")).body.saved).toBe(true);
    expect(prismaCli(["db", "execute", "--url", url!, "--file", ROLE_SQL]).status).toBe(0);

    const answer = await read();
    const row = (command: string) => answer.use.commands.find((entry: any) => entry.command === command);
    expect(answer.use.people).toBe(2);
    expect(row("todo")).toMatchObject({
      total: { people: 2, uses: 10, failed: 1 },
      direct: { people: 1, uses: 5, failed: 1 },
      server: { people: 2, uses: 5, failed: 0 },
    });
    expect(row("todo").total.lastUsedAt).toBe(row("todo").direct.lastUsedAt);
    expect(row("account").total).toMatchObject({ people: 1, uses: 1 });
    expect(row("potion").total).toEqual({ people: 0, uses: 0, failed: 0, lastUsedAt: null });
    for (const id of [ann, ben, cat, without, left]) expect(JSON.stringify(answer)).not.toContain(id);
  }, 60_000);

  it("finishes the request in flight on SIGTERM, then exits 0 having logged no value", async () => {
    const exited = new Promise<number | null>((done) => child.on("exit", done));
    const before = (await send("/api/policy")).body.version;
    let pending: ReturnType<typeof save> | undefined;
    // Holding the store's lock keeps the save unfinished while the signal arrives.
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${LOCK}::bigint)`;
      pending = save("f", before, stage("link", "off"));
      const deadline = Date.now() + 3000;
      for (;;) {
        const [row] = await tx.$queryRaw<Array<{ waiting: number }>>`
          SELECT count(*)::int AS waiting FROM pg_locks
          WHERE locktype = 'advisory' AND NOT granted AND objid = ${LOCK}::oid
            AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`;
        if (row.waiting === 1) break;
        if (Date.now() > deadline) throw new Error("The save must be waiting for the policy lock");
        await new Promise((done) => setTimeout(done, 20));
      }
      child.kill("SIGTERM");
      await new Promise((done) => setTimeout(done, 200));
      await expect(send("/api/session")).rejects.toThrow(/ECONNREFUSED/);
    }, { timeout: 8000 });
    expect(await pending).toMatchObject({ status: 201, body: { version: before + 1 } });
    expect(await exited).toBe(0);
    expect(output).toContain("event=stopped");
    for (const value of [new URL(roleUrl).password, cookie.split("=")[1], OWNER, SERVER]) expect(output).not.toContain(value);
  }, 30_000);
});
