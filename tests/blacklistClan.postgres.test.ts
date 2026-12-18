import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { prisma } from "../src/prisma";
import { blacklistClanService } from "../src/services/BlacklistClanService";

/**
 * Real PostgreSQL concurrency checks for the confirmed-blacklist registration fence. Skipped unless
 * BLACKLIST_REGISTRY_PG_TEST_URL names a loopback database matching
 * `blacklist_registry_test[_suffix]`, marked `clashcookies:disposable-test-database`,
 * that already has the Prisma schema:
 *   psql -d <database> -c "COMMENT ON DATABASE <database> IS 'clashcookies:disposable-test-database'"
 *   DATABASE_URL=<url> npx prisma db push --skip-generate
 *   BLACKLIST_REGISTRY_PG_TEST_URL=<url> npx vitest run tests/blacklistClan.postgres.test.ts
 * The suite verifies this database marker before making any fixture changes.
 */
const databaseUrl = process.env.BLACKLIST_REGISTRY_PG_TEST_URL;
const expectedTimezone = process.env.BLACKLIST_REGISTRY_EXPECTED_TIMEZONE;
function assertDisposableBlacklistDatabaseUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("Refusing blacklist PostgreSQL tests: database URL is invalid");
  }
  const databaseName = url.pathname.slice(1);
  if (
    (url.protocol !== "postgresql:" && url.protocol !== "postgres:") ||
    !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
    url.search !== "" ||
    url.hash !== "" ||
    !/^blacklist_registry_test(?:_[a-z0-9]+)?$/.test(databaseName)
  ) {
    throw new Error("Refusing blacklist PostgreSQL tests: URL must target a dedicated loopback blacklist_registry_test database");
  }
  return databaseName;
}
const expectedDatabaseName = databaseUrl ? assertDisposableBlacklistDatabaseUrl(databaseUrl) : null;
if (databaseUrl) process.env.DATABASE_URL = databaseUrl;

const OUR_TAG = "#2QG2C08UP";
const OPPONENT_TAG = "#PYLQ0289";
const GUILD = "guild-1";
const START = new Date("2026-05-20T12:00:00.000Z");
const WAR_ID = 4321;

async function seedConfirmedBlWar(over: { warId?: number | null } = {}) {
  await prisma.currentWar.create({
    data: {
      guildId: GUILD,
      clanTag: OUR_TAG,
      channelId: "chan",
      matchType: "BL",
      inferredMatchType: false,
      opponentTag: OPPONENT_TAG,
      startTime: START,
      warId: over.warId ?? null,
    },
  });
}

const register = () =>
  blacklistClanService.registerConfirmedBlacklistOpponent({
    opponentTag: OPPONENT_TAG,
    opponentName: "Opponent",
    warId: WAR_ID,
    warStartTime: START,
    fence: { clanTag: OUR_TAG, guildId: GUILD },
  });

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe.skipIf(!databaseUrl)("confirmed blacklist registration against real PostgreSQL", () => {
  beforeAll(async () => {
    const [database] = await prisma.$queryRaw<Array<{ databaseName: string; schemaName: string; marker: string | null }>>`
      SELECT current_database() AS "databaseName",
             current_schema() AS "schemaName",
             pg_catalog.shobj_description(oid, 'pg_database') AS marker
      FROM pg_catalog.pg_database
      WHERE datname = current_database()`;
    if (
      database?.databaseName !== expectedDatabaseName ||
      database?.schemaName !== "public" ||
      database?.marker !== "clashcookies:disposable-test-database"
    ) {
      throw new Error(
        `Refusing blacklist PostgreSQL tests: connected database identity is not the requested disposable target (${database?.databaseName ?? "<unknown>"})`,
      );
    }
    if (expectedTimezone) {
      const [session] = await prisma.$queryRaw<Array<{ timezone: string }>>`
        SELECT current_setting('TimeZone') AS timezone
      `;
      if (session?.timezone !== expectedTimezone) {
        throw new Error(
          `Expected PostgreSQL session timezone ${expectedTimezone}, got ${session?.timezone ?? "<unknown>"}`,
        );
      }
    }
  });

  beforeEach(async () => {
    await prisma.blacklistClan.deleteMany({ where: { clanTag: OPPONENT_TAG } });
    await prisma.currentWar.deleteMany({ where: { clanTag: OUR_TAG } });
  });
  afterAll(async () => {
    await prisma.$disconnect();
  });

  it("registers a confirmed BL war with a null war id and audit provenance", async () => {
    await seedConfirmedBlWar();
    expect((await register()).outcome).toBe("added");
    const row = await prisma.blacklistClan.findUniqueOrThrow({ where: { clanTag: OPPONENT_TAG } });
    expect(row).toMatchObject({ sourceLabel: `confirmed-war:${WAR_ID}`, active: true, clanName: "Opponent" });
    expect(row.firstSeenAt.toISOString()).toBe(START.toISOString());
  });

  it("rejects a conflicting known war id and accepts a matching one", async () => {
    await seedConfirmedBlWar({ warId: WAR_ID + 1 });
    expect((await register()).outcome).toBe("not_confirmed");
    await prisma.currentWar.updateMany({ where: { clanTag: OUR_TAG }, data: { warId: WAR_ID } });
    expect((await register()).outcome).toBe("added");
  });

  it("does not register after a correction commits first, even if the correction is still open when registration starts", async () => {
    await seedConfirmedBlWar();
    let releaseCorrection!: () => void;
    const correctionMayCommit = new Promise<void>((resolve) => (releaseCorrection = resolve));
    let correctionApplied!: () => void;
    const applied = new Promise<void>((resolve) => (correctionApplied = resolve));
    const correction = prisma.$transaction(async (tx) => {
      await tx.currentWar.updateMany({ where: { clanTag: OUR_TAG }, data: { matchType: "FWA" } });
      correctionApplied();
      await correctionMayCommit;
    });
    await applied;
    let registrationSettled = false;
    const registration = register().then((result) => {
      registrationSettled = true;
      return result;
    });
    await delay(400);
    expect(registrationSettled).toBe(false); // blocked on the row lock, not reading stale BL
    releaseCorrection();
    await correction;
    expect((await registration).outcome).toBe("not_confirmed");
    expect(await prisma.blacklistClan.count()).toBe(0);
  });

  it("makes a concurrent correction wait until the registration commits", async () => {
    await seedConfirmedBlWar();
    // Pause the registration inside its transaction: after the lock and check, before the insert commits.
    let reachedInsert!: () => void;
    const atInsert = new Promise<void>((resolve) => (reachedInsert = resolve));
    let releaseInsert!: () => void;
    const insertMayRun = new Promise<void>((resolve) => (releaseInsert = resolve));
    const original = prisma.blacklistClan.createMany.bind(prisma.blacklistClan);
    // The service runs its insert on the transaction client, so gate the transaction itself instead.
    const gated = prisma.$transaction.bind(prisma) as typeof prisma.$transaction;
    (prisma as any).$transaction = (fn: any, opts: any) =>
      gated(async (tx: any) => {
        const wrapped = new Proxy(tx, {
          get(target, key) {
            if (key !== "blacklistClan") return target[key];
            return new Proxy(target.blacklistClan, {
              get(model, action) {
                if (action !== "createMany") return model[action];
                return async (args: unknown) => {
                  reachedInsert();
                  await insertMayRun;
                  return model.createMany(args);
                };
              },
            });
          },
        });
        return fn(wrapped);
      }, opts);
    void original;
    try {
      const registration = register();
      await atInsert;
      let correctionSettled = false;
      const correction = prisma.currentWar
        .updateMany({ where: { clanTag: OUR_TAG }, data: { matchType: "FWA" } })
        .then(() => (correctionSettled = true));
      await delay(400);
      expect(correctionSettled).toBe(false); // correction cannot slip between check and insert
      releaseInsert();
      expect((await registration).outcome).toBe("added");
      await correction;
      expect(correctionSettled).toBe(true);
      expect((await prisma.currentWar.findFirstOrThrow({ where: { clanTag: OUR_TAG } })).matchType).toBe("FWA");
    } finally {
      (prisma as any).$transaction = gated;
    }
  });

  it("never alters an existing deactivated or manual row", async () => {
    await seedConfirmedBlWar();
    const earlier = new Date("2025-01-01T00:00:00.000Z");
    await prisma.blacklistClan.create({
      data: { clanTag: OPPONENT_TAG, clanName: "Manual", sourceLabel: "manual-import", active: false, firstSeenAt: earlier, lastSeenAt: earlier },
    });
    expect((await register()).outcome).toBe("exists");
    const row = await prisma.blacklistClan.findUniqueOrThrow({ where: { clanTag: OPPONENT_TAG } });
    expect(row).toMatchObject({ active: false, sourceLabel: "manual-import", clanName: "Manual" });
    expect(row.lastSeenAt.toISOString()).toBe(earlier.toISOString());
  });

  it("is idempotent under concurrent registrations", async () => {
    await seedConfirmedBlWar();
    const results = await Promise.all([register(), register(), register()]);
    expect(results.filter((result) => result.outcome === "added")).toHaveLength(1);
    expect(await prisma.blacklistClan.count()).toBe(1);
  });
});
