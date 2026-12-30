import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { prisma } from "../src/prisma";
import { readServerTies } from "../src/services/BlacklistMemberTieReader";
import { BlacklistMemberTieChecker, type MemberTieCheckDeps } from "../src/services/BlacklistMemberTieService";
import { assertDisposableDatabaseUrl, resetDisposableDatabase } from "./helpers/disposableDatabase";

/**
 * The blacklist member-tie check against real PostgreSQL and the checked-in migration SQL.
 * Skipped unless BLACKLIST_TIES_PG_TEST_URL is set (see scripts/verify-postgres-suites.sh).
 */
const url = process.env.BLACKLIST_TIES_PG_TEST_URL;
if (url) {
  assertDisposableDatabaseUrl(url, "blacklist_ties_test");
  process.env.DATABASE_URL = url;
}

const CLAN = "#2PYLQ";
const SERVER = "200000000000000001";
const SERVER_B = "200000000000000002";
const USERS = ["300000000000000001", "300000000000000002", "300000000000000003"];
const PLAYERS = ["#PYLQ0", "#PYLQ2", "#PYLQ8"];
const START = new Date("2026-03-01T00:30:00.000Z");
const TABLES = ["BlacklistMemberTie", "BlacklistMemberTieCoverage", "BlacklistMemberTieCheck"];

let now = START;
let members = PLAYERS.map((tag) => ({ tag, role: "member" }));
let failing: "coc" | string | null = null;
let requests = 0;
const deps: MemberTieCheckDeps = {
  coc: {
    getClan: async () => {
      requests += 1;
      if (failing === "coc") throw new Error("unavailable");
      return { memberListPresent: true, declaredMemberCount: members.length, members };
    },
  },
  findMembers: async (guildId, userIds) => {
    if (failing === guildId) throw new Error("no answer");
    return new Set(guildId === SERVER ? userIds : userIds.filter((id) => id === USERS[0]));
  },
  joinedGuildIds: () => new Set([SERVER, SERVER_B]),
  now: () => now,
  isStopping: () => false,
  pause: async () => {},
};
const tick = () => new BlacklistMemberTieChecker(deps).runTick();
const day = (days: number) => new Date(START.getTime() + days * 24 * 3_600_000);

describe.skipIf(!url)("blacklist member ties (PostgreSQL)", () => {
  beforeAll(async () => {
    // Also proves the database is marked disposable before anything is dropped.
    await resetDisposableDatabase(prisma, url!, ["BlacklistClan", "PlayerLink"], "blacklist_ties_test");
    await prisma.blacklistClan.create({
      data: { clanTag: CLAN, sourceLabel: "test", firstSeenAt: START, lastSeenAt: START },
    });
    await prisma.playerLink.createMany({
      data: PLAYERS.map((playerTag, index) => ({ playerTag, discordUserId: USERS[index] })),
    });
    for (const table of TABLES) await prisma.$executeRawUnsafe(`DROP TABLE IF EXISTS "${table}"`);
    // The migration itself, on top of a schema that already holds everything else and data.
    execFileSync(process.execPath, [
      require.resolve("prisma/build/index.js"), "db", "execute", "--url", url!,
      "--file", resolve("prisma/migrations/20261229220000_add_blacklist_member_ties/migration.sql"),
    ], { stdio: "pipe" });
  }, 60_000);

  beforeEach(async () => {
    await prisma.blacklistMemberTie.deleteMany();
    await prisma.blacklistMemberTieCoverage.deleteMany();
    await prisma.blacklistMemberTieCheck.deleteMany();
    await prisma.blacklistClan.updateMany({ data: { active: true } });
    now = START;
    members = PLAYERS.map((tag) => ({ tag, role: "member" }));
    failing = null;
    requests = 0;
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it("stores counts per server and reads them back", async () => {
    await tick();
    expect(await readServerTies(SERVER, now)).toEqual({
      status: "flagged",
      checkedAt: START,
      ties: [{ clanTag: CLAN, memberCount: 3, leaderMemberCount: 0, accountCount: 3, firstFoundAt: START, lastConfirmedAt: START }],
    });
    expect(await readServerTies(SERVER_B, now)).toMatchObject({ status: "clear", ties: [{ memberCount: 1 }] });
    const stored = JSON.stringify([
      await prisma.blacklistMemberTie.findMany(),
      await prisma.blacklistMemberTieCoverage.findMany(),
      await prisma.blacklistMemberTieCheck.findMany(),
    ]);
    for (const secret of [...USERS, ...PLAYERS]) expect(stored).not.toContain(secret);
  });

  it("asks once a day across a restart, updates findings and clears them", async () => {
    await tick();
    await tick();
    expect(requests).toBe(1);
    now = day(1);
    members = [{ tag: PLAYERS[0], role: "coLeader" }];
    await tick();
    expect(requests).toBe(2);
    expect(await readServerTies(SERVER, now)).toMatchObject({
      status: "flagged",
      ties: [{ memberCount: 1, leaderMemberCount: 1, firstFoundAt: START, lastConfirmedAt: day(1) }],
    });
    now = day(2);
    members = [];
    await tick();
    expect(await readServerTies(SERVER, now)).toEqual({ status: "clear", ties: [], checkedAt: day(2) });
    expect(await prisma.blacklistMemberTie.count()).toBe(0);
  });

  it("keeps findings through failures and records why", async () => {
    await tick();
    now = day(1);
    failing = "coc";
    await tick();
    expect(await prisma.blacklistMemberTieCheck.findUnique({ where: { clanTag: CLAN } })).toMatchObject({
      attempts: 1, lastSucceededAt: START, lastFailureCategory: "coc_error",
    });
    now = day(2);
    failing = SERVER_B;
    members = [{ tag: PLAYERS[1], role: "member" }];
    await tick();
    expect(await readServerTies(SERVER, now)).toMatchObject({ status: "clear", ties: [{ memberCount: 1, lastConfirmedAt: day(2) }] });
    expect(await readServerTies(SERVER_B, day(3))).toMatchObject({ status: "unknown", ties: [{ memberCount: 1 }], checkedAt: START });
  });

  it("stops counting a deactivated clan", async () => {
    await tick();
    await prisma.blacklistClan.updateMany({ data: { active: false } });
    expect(await readServerTies(SERVER, now)).toEqual({ status: "unknown", ties: [], checkedAt: null });
    await tick();
    expect(await prisma.blacklistMemberTie.count()).toBe(0);
  });
});
