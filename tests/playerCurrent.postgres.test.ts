import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { prisma } from "../src/prisma";
import { PlayerCurrentService } from "../src/services/PlayerCurrentService";

/**
 * Real PostgreSQL concurrency checks for the PlayerCurrent write guard. Skipped unless
 * PLAYER_CURRENT_PG_TEST_URL names a disposable database that already has the Prisma schema:
 *   psql -d <database> -c "COMMENT ON DATABASE <database> IS 'clashcookies:disposable-test-database'"
 *   DATABASE_URL=<url> npx prisma db push --skip-generate
 *   PLAYER_CURRENT_PG_TEST_URL=<url> npx vitest run tests/playerCurrent.postgres.test.ts
 */
const databaseUrl = process.env.PLAYER_CURRENT_PG_TEST_URL;
if (databaseUrl) process.env.DATABASE_URL = databaseUrl;

const TAG = "#PYLQ0289";
const OTHER_TAG = "#QGRJ2289";
const OLDER = { clanTag: "#2QG2C08UP", at: new Date("2026-03-01T10:00:00.000Z") };
const NEWER = { clanTag: "#9GLGQCCU", at: new Date("2026-03-01T10:05:00.000Z") };

type Observation = { clanTag: string | null; at: Date };

function livePlayer(clanTag: string | null) {
  return {
    name: "Concurrency Player",
    townHallLevel: 16,
    ...(clanTag ? { clan: { tag: clanTag, name: `Clan ${clanTag}` }, role: "member" } : {}),
  };
}

const service = new PlayerCurrentService();

function observe(observation: Observation) {
  return service.upsertPlayerCurrentFromLivePlayer({
    playerTag: TAG,
    livePlayer: livePlayer(observation.clanTag),
    now: observation.at,
  });
}

async function readRow(playerTag = TAG) {
  return prisma.playerCurrent.findUniqueOrThrow({ where: { playerTag } });
}

async function expectStored(observation: Observation) {
  const row = await readRow();
  expect(row.currentClanTag).toBe(observation.clanTag);
  expect(row.lastFetchedAt?.toISOString()).toBe(observation.at.toISOString());
}

/** Holds both writers just before their insert, then releases them in the requested order. */
const insertGate: { order: string[]; waiting: Map<string, () => void> } = {
  order: [],
  waiting: new Map(),
};

function releaseInsertsInOrder(order: Observation[]): void {
  insertGate.order = order.map((observation) => observation.at.toISOString());
  insertGate.waiting.clear();
}

describe.skipIf(!databaseUrl)("PlayerCurrent writes against real PostgreSQL", () => {
  if (databaseUrl) {
    prisma.$use(async (params, next) => {
      if (params.model !== "PlayerCurrent" || params.action !== "createMany") return next(params);
      const key = params.args.data[0]?.lastFetchedAt?.toISOString();
      if (!insertGate.order.includes(key)) return next(params);
      const expectedWriters = insertGate.order.length;
      await new Promise<void>((resolve) => {
        insertGate.waiting.set(key, resolve);
        if (insertGate.waiting.size === expectedWriters) {
          insertGate.waiting.get(insertGate.order[0])?.();
        }
      });
      const result = await next(params);
      insertGate.order = insertGate.order.filter((entry) => entry !== key);
      insertGate.waiting.get(insertGate.order[0])?.();
      return result;
    });
  }

  beforeEach(async () => {
    insertGate.order = [];
    insertGate.waiting.clear();
    await prisma.playerCurrent.deleteMany({ where: { playerTag: { in: [TAG, OTHER_TAG] } } });
  });

  afterAll(async () => {
    await prisma.playerCurrent.deleteMany({ where: { playerTag: { in: [TAG, OTHER_TAG] } } });
    await prisma.$disconnect();
  });

  it.each([
    { first: "older", order: [OLDER, NEWER] },
    { first: "newer", order: [NEWER, OLDER] },
  ])("keeps the newest observation when the $first first insert commits first", async ({ order }) => {
    releaseInsertsInOrder(order);

    await Promise.all([observe(OLDER), observe(NEWER)]);

    await expectStored(NEWER);
  });

  it.each([
    { first: "older", order: [OLDER, NEWER] },
    { first: "newer", order: [NEWER, OLDER] },
  ])("keeps the newest observation when the $first update of an existing row runs first", async ({ order }) => {
    const seed = { clanTag: "#2RVGJYLC0", at: new Date("2026-03-01T09:00:00.000Z") };
    await observe(seed);
    const writes: Promise<unknown>[] = [];

    // A held row lock queues both writers, in order, behind the same row version.
    await prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT 1 FROM "PlayerCurrent" WHERE "playerTag" = ${TAG} FOR UPDATE`;
        for (const [index, observation] of order.entries()) {
          writes.push(observe(observation));
          await waitForBlockedWriters(index + 1);
        }
      },
      { timeout: 20_000 },
    );
    await Promise.all(writes);

    await expectStored(NEWER);
  });

  it("keeps a newer clanless observation over an older membership", async () => {
    const departed = { clanTag: null, at: NEWER.at };
    releaseInsertsInOrder([departed, OLDER]);

    await Promise.all([observe(OLDER), observe(departed)]);

    await expectStored(departed);
    expect((await readRow()).role).toBeNull();
  });

  it("preserves cached weight and provenance across profile refreshes", async () => {
    await observe(NEWER);
    const recordedAt = new Date("2026-03-01T09:30:00.000Z");
    await prisma.playerCurrent.update({
      where: { playerTag: TAG },
      data: { currentWeight: 178000, currentWeightSource: "legacy-generic", currentWeightMeasuredAt: recordedAt },
    });
    const refreshed = { clanTag: NEWER.clanTag, at: new Date("2026-03-01T10:10:00.000Z") };
    await observe(refreshed);

    await expectStored(refreshed);
    expect(await readRow()).toMatchObject({
      currentWeight: 178000,
      currentWeightSource: "legacy-generic",
      currentWeightMeasuredAt: recordedAt,
    });
  });

  it("does not let fallback-only data replace a live row it did not read", async () => {
    await prisma.fwaPlayerCatalog.deleteMany({ where: { playerTag: TAG } });
    await observe(NEWER);
    // The resolver reads before the live row exists, then writes after it.
    const listSpy = service.listPlayerCurrentByTags.bind(service);
    let reads = 0;
    service.listPlayerCurrentByTags = async (tags) => {
      reads += 1;
      return reads === 1 ? new Map() : listSpy(tags);
    };
    await prisma.fwaPlayerCatalog.create({
      data: {
        playerTag: TAG,
        latestName: "Fallback Name",
        latestTownHall: 15,
        lastSeenAt: OLDER.at,
        lastSyncedAt: new Date("2026-03-01T11:00:00.000Z"),
      },
    });

    try {
      const resolved = await service.resolveCurrentPlayersForTags({
        playerTags: [TAG],
        requireFields: ["playerName"],
      });

      await expectStored(NEWER);
      expect(resolved.get(TAG)?.currentClanTag).toBe(NEWER.clanTag);
    } finally {
      service.listPlayerCurrentByTags = listSpy;
      await prisma.fwaPlayerCatalog.deleteMany({ where: { playerTag: TAG } });
    }
  });

  it("dates each response in a batch on arrival, so a later write beats an early response", async () => {
    let releaseSlow: () => void = () => undefined;
    const slow = new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });
    let fastAnswered: () => void = () => undefined;
    const fast = new Promise<void>((resolve) => {
      fastAnswered = resolve;
    });
    const batch = service.resolveCurrentPlayersForTags({
      playerTags: [TAG, OTHER_TAG],
      cocService: {
        getPlayerRaw: async (tag: string) => {
          if (tag === OTHER_TAG) await slow;
          else fastAnswered();
          return livePlayer(OLDER.clanTag);
        },
      } as never,
      requireFields: ["currentClanTag"],
    });
    await fast;
    await delay(20);
    const intervening = { clanTag: NEWER.clanTag, at: new Date() };
    await observe(intervening);
    await delay(20);
    releaseSlow();
    await batch;

    await expectStored(intervening);
    expect((await readRow(OTHER_TAG)).lastFetchedAt!.getTime()).toBeGreaterThan(intervening.at.getTime());
  });
});

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForBlockedWriters(count: number): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const rows = await prisma.$queryRaw<Array<{ blocked: bigint }>>`
      SELECT COUNT(*) AS blocked FROM pg_stat_activity
      WHERE datname = current_database() AND wait_event_type = 'Lock'`;
    if (Number(rows[0]?.blocked ?? 0) >= count) return;
    await delay(25);
  }
  throw new Error(`expected ${count} writer(s) blocked on the row lock`);
}
