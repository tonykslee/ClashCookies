import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AutoRoleRuleType } from "@prisma/client";
import { prisma } from "../src/prisma";
import { autoRoleRefreshService } from "../src/services/AutoRoleRefreshService";
import { assertDisposableDatabaseUrl, resetDisposableDatabase } from "./helpers/disposableDatabase";

/**
 * 1,645-member autorole replay against real PostgreSQL, counting member-state statements. Skipped
 * unless AUTOROLE_PG_TEST_URL is set. It EMPTIES autorole and PlayerLink tables, so it refuses anything but
 * a loopback database named autorole_replay or autorole_replay_<suffix>, without URL parameters, that an
 * operator marked as disposable. The server needs shared_preload_libraries=pg_stat_statements:
 *   psql -d autorole_replay -c "COMMENT ON DATABASE autorole_replay IS 'clashcookies:disposable-test-database'"
 *   DATABASE_URL=<url> npx prisma db push --skip-generate
 *   AUTOROLE_PG_TEST_URL=<url> npx vitest run tests/autorole.memberState.postgres.test.ts
 */
const databaseUrl = process.env.AUTOROLE_PG_TEST_URL;
if (databaseUrl) {
  // Throws before Prisma is pointed anywhere, which fails the suite rather than skipping it.
  assertDisposableDatabaseUrl(databaseUrl, "autorole_replay");
  process.env.DATABASE_URL = databaseUrl;
}

const RESET_TABLES = [
  "AutoRoleMemberState",
  "AutoRoleSyncRun",
  "AutoRolePendingRemoval",
  "AutoRoleRoleExclusion",
  "AutoRoleRule",
  "AutoRoleGuildConfig",
  "PlayerLink",
];

vi.mock("../src/helper/dozzleLogger", () => ({
  dozzleLog: { trace: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() },
}));

const GUILD = "100000000000000001";
const OTHER_GUILD = "100000000000000002";
const VERIFIED_ROLE = "200000000000000001";
const EXCLUDED_ROLE = "200000000000000002";
const OLD = new Date("2026-01-01T00:00:00.000Z");
const T1 = new Date("2026-05-01T12:00:00.000Z");

// Ranges over member index: no-op, role added, role add fails, nickname changed, excluded.
const TOTAL = 1645;
const NO_OP_END = 1570;
const ADD_END = 1590;
const FAIL_END = 1600;
const NICKNAME_END = 1610;
const CHANGED_OR_FAILED = NICKNAME_END - NO_OP_END;

const userId = (index: number) => `3${String(index).padStart(17, "0")}`;
const playerTag = (index: number) =>
  `#${index.toString(10).padStart(6, "0").replace(/\d/g, (digit) => "0289PYLQGR"[Number(digit)]!)}`;

function makeGuild() {
  const mutations: string[] = [];
  const members = new Map(
    Array.from({ length: TOTAL }, (_, index) => {
      const id = userId(index);
      const roles = new Set<string>();
      if (index < NO_OP_END || index >= FAIL_END) roles.add(VERIFIED_ROLE);
      if (index >= NICKNAME_END) roles.add(EXCLUDED_ROLE);
      const member = {
        id,
        user: { id, bot: false },
        displayName: index >= FAIL_END && index < NICKNAME_END ? "Old Name" : `P${index}`,
        nickname: null as string | null,
        roles: {
          cache: { keys: () => roles.values(), has: (roleId: string) => roles.has(roleId) },
          add: async (roleId: string) => {
            if (index >= ADD_END && index < FAIL_END) throw new Error("Missing Permissions");
            mutations.push(`add:${index}:${roleId}`);
            roles.add(roleId);
          },
          remove: async (roleId: string) => {
            mutations.push(`remove:${index}:${roleId}`);
            roles.delete(roleId);
          },
        },
        setNickname: async (nickname: string | null) => {
          mutations.push(`nickname:${index}:${nickname}`);
          member.displayName = nickname ?? "";
        },
      };
      return [id, member] as const;
    }),
  );
  const guild = {
    id: GUILD,
    memberCount: TOTAL,
    roles: { cache: { has: () => true } },
    members: { cache: members, fetch: async (id: string) => members.get(id) },
  } as any;
  return { guild, members, mutations };
}

const refresh = (guild: any, now: Date) => autoRoleRefreshService.refreshGuild({ guild, guildId: GUILD, now });

/** Counts this database only: other suites run on the same server at the same time. */
async function memberStateStatements(): Promise<{ calls: number; rows: number }> {
  const [stats] = await prisma.$queryRaw<Array<{ calls: bigint | null; rows: bigint | null }>>`
    SELECT sum(calls)::bigint AS calls, sum(rows)::bigint AS rows FROM pg_stat_statements
    WHERE query LIKE '%"AutoRoleMemberState"%' AND query NOT LIKE '%pg_stat_statements%'
      AND dbid = (SELECT oid FROM pg_database WHERE datname = current_database())`;
  return { calls: Number(stats?.calls ?? 0), rows: Number(stats?.rows ?? 0) };
}

const states = async (guildId = GUILD) =>
  new Map(
    (await prisma.autoRoleMemberState.findMany({ where: { guildId } })).map((row) => [row.discordUserId, row]),
  );

describe.skipIf(!databaseUrl)("autorole member-state persistence against real PostgreSQL", () => {
  beforeEach(async () => {
    // Must stay first: it verifies the connected database before anything changes it.
    await resetDisposableDatabase(prisma, databaseUrl!, RESET_TABLES, "autorole_replay");
    await prisma.$executeRawUnsafe(`CREATE EXTENSION IF NOT EXISTS pg_stat_statements`);
    await prisma.$executeRawUnsafe(`DROP TRIGGER IF EXISTS autorole_replay_fail ON "AutoRoleMemberState"`);
    await prisma.autoRoleGuildConfig.create({
      data: { guildId: GUILD, enabled: true, applyNicknames: true, nicknameTemplate: "{player}" },
    });
    await prisma.autoRoleRule.create({
      data: {
        guildId: GUILD,
        type: AutoRoleRuleType.VERIFIED,
        targetValue: "__verified__",
        discordRoleId: VERIFIED_ROLE,
      },
    });
    await prisma.autoRoleRoleExclusion.create({ data: { guildId: GUILD, discordRoleId: EXCLUDED_ROLE } });
    await prisma.playerLink.createMany({
      data: Array.from({ length: TOTAL }, (_, index) => ({
        playerTag: playerTag(index),
        discordUserId: userId(index),
        playerName: `P${index}`,
        linkSource: "SELF_SERVICE" as const,
        verificationStatus: "VERIFIED" as const,
        verificationMethod: "PLAYER_API_TOKEN" as const,
      })),
    });
    // Even indices already have state; odd ones are new. Another guild shares every user id.
    await prisma.autoRoleMemberState.createMany({
      data: Array.from({ length: TOTAL }, (_, index) => index)
        .flatMap((index) => [
          ...(index % 2 === 0 ? [{ guildId: GUILD, index }] : []),
          { guildId: OTHER_GUILD, index },
        ])
        .map(({ guildId, index }) => ({
          guildId,
          discordUserId: userId(index),
          lastEvaluatedAt: OLD,
          lastAppliedAt: OLD,
          lastResultHash: "old-hash",
          lastError: "old error",
        })),
    });
  });
  afterAll(async () => {
    await prisma.$disconnect();
  });

  it("replays 1,645 members with bounded statements and unchanged outcomes", async () => {
    const { guild, mutations } = makeGuild();
    await prisma.$executeRaw`SELECT pg_stat_statements_reset()`;
    const startedAt = Date.now();

    const result = await refresh(guild, T1);

    const elapsedMs = Date.now() - startedAt;
    const statements = await memberStateStatements();
    process.stdout.write(
      `[replay] member_state_statements=${statements.calls} rows=${statements.rows} elapsed_ms=${elapsedMs}\n`,
    );
    const [pendingRemoval] = await prisma.$queryRaw<Array<{ calls: bigint | null }>>`
      SELECT sum(calls)::bigint AS calls FROM pg_stat_statements
      WHERE query LIKE 'DELETE FROM %"AutoRolePendingRemoval"%'
        AND dbid = (SELECT oid FROM pg_database WHERE datname = current_database())`;
    process.stdout.write(`[replay] pending_removal_delete_statements=${pendingRemoval?.calls ?? 0}\n`);
    expect(result).toMatchObject({
      evaluatedCount: TOTAL,
      addedCount: 20,
      removedCount: 0,
      skippedCount: TOTAL - CHANGED_OR_FAILED,
      failedCount: 10,
    });
    expect(mutations.filter((entry) => entry.startsWith("add:"))).toHaveLength(20);
    expect(mutations.filter((entry) => entry.startsWith("nickname:"))).toHaveLength(10);
    expect(mutations).toHaveLength(30);

    const rows = await states();
    expect(rows.size).toBe(TOTAL);
    for (const [index, lastAppliedAt] of [
      [0, OLD], // existing no-op keeps its applied time
      [1, null], // new no-op
      [1570, T1],
      [1571, T1],
      [1590, OLD], // failed add applied nothing
      [1591, null],
      [1600, T1], // nickname change
      [1610, OLD], // excluded
    ] as const) {
      expect(rows.get(userId(index))).toMatchObject({ lastEvaluatedAt: T1, lastAppliedAt });
      expect(rows.get(userId(index))!.lastResultHash).not.toBe("old-hash");
    }
    expect(rows.get(userId(0))!.lastError).toBeNull();
    expect(rows.get(userId(1590))!.lastError).toContain("Missing Permissions");
    expect(rows.get(userId(1610))!.lastError).toBe(`excluded role ${EXCLUDED_ROLE}`);

    const other = await states(OTHER_GUILD);
    expect(other.size).toBe(TOTAL);
    expect([...other.values()].every((row) => row.lastResultHash === "old-hash")).toBe(true);
    // One statement per changed or failed member plus one per batch of 200.
    expect(statements.calls).toBe(CHANGED_OR_FAILED + Math.ceil((TOTAL - CHANGED_OR_FAILED) / 200));
  }, 120_000);

  it("never lets an older refresh replace newer state", async () => {
    const { guild } = makeGuild();
    const newer = new Date("2026-05-02T12:00:00.000Z");
    await refresh(guild, newer);
    const before = await states();

    // Fresh members would be re-applied by the older run; only lastAppliedAt may reflect that.
    await refresh(makeGuild().guild, T1);

    const after = await states();
    for (const index of [0, 1, 1570, 1590, 1600, 1610]) {
      const id = userId(index);
      expect(after.get(id)).toMatchObject({
        lastEvaluatedAt: newer,
        lastResultHash: before.get(id)!.lastResultHash,
        lastError: before.get(id)!.lastError,
        lastAppliedAt: before.get(id)!.lastAppliedAt,
      });
    }
  }, 120_000);

  it("completes overlapping refreshes without deadlock and keeps the newest run", async () => {
    const newest = new Date("2026-05-03T12:00:00.000Z");

    await Promise.all([refresh(makeGuild().guild, newest), refresh(makeGuild().guild, T1)]);

    const rows = await states();
    expect(rows.size).toBe(TOTAL);
    expect([...rows.values()].every((row) => row.lastEvaluatedAt?.getTime() === newest.getTime())).toBe(true);
  }, 120_000);

  it("keeps committed batches and fails the run when a later batch is rejected", async () => {
    await prisma.$executeRawUnsafe(`
      CREATE OR REPLACE FUNCTION autorole_replay_fail() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW."discordUserId" = '${userId(500)}' AND NEW."guildId" = '${GUILD}' THEN
          RAISE EXCEPTION 'replay batch rejected';
        END IF;
        RETURN NEW;
      END $$`);
    await prisma.$executeRawUnsafe(`
      CREATE TRIGGER autorole_replay_fail BEFORE INSERT ON "AutoRoleMemberState"
      FOR EACH ROW EXECUTE FUNCTION autorole_replay_fail()`);

    await expect(refresh(makeGuild().guild, T1)).rejects.toThrow("replay batch rejected");

    const rows = await states();
    expect(rows.get(userId(0))).toMatchObject({ lastEvaluatedAt: T1 }); // first batch committed
    expect(rows.get(userId(500))).toMatchObject({ lastEvaluatedAt: OLD }); // whole batch rolled back
    expect(rows.get(userId(400))).toMatchObject({ lastEvaluatedAt: OLD });
    const run = await prisma.autoRoleSyncRun.findFirstOrThrow({ where: { guildId: GUILD } });
    expect(run.status).toBe("FAILED");
    expect(run.error).toContain("replay batch rejected");

    await prisma.$executeRawUnsafe(`DROP TRIGGER autorole_replay_fail ON "AutoRoleMemberState"`);
    await refresh(makeGuild().guild, new Date("2026-05-02T12:00:00.000Z"));
    expect([...(await states()).values()].every((row) => row.lastEvaluatedAt!.getTime() > T1.getTime())).toBe(true);
  }, 120_000);

  it("persists a manual single-user refresh immediately", async () => {
    const { guild } = makeGuild();

    await autoRoleRefreshService.refreshUser({ guild, guildId: GUILD, discordUserId: userId(1), now: T1 });

    const rows = await states();
    expect(rows.get(userId(1))).toMatchObject({ lastEvaluatedAt: T1, lastAppliedAt: null, lastError: null });
    expect(rows.get(userId(3))).toBeUndefined();
  }, 120_000);
});
