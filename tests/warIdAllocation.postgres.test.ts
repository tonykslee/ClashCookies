import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "../src/prisma";
import { WarEventLogService } from "../src/services/WarEventLogService";
import { nextWarId, reserveWarId, resolveArchiveWarId } from "../src/services/war-events/warIdAllocator";
import { WarEventHistoryService } from "../src/services/war-events/history";

/**
 * Real PostgreSQL concurrency regression for war ID allocation. It drives the production
 * identity-completion method, which allocates and persists CurrentWar.warId, and compares the result
 * with IDs from the ClanWarHistory sequence. Skipped unless WAR_ID_PG_TEST_URL names a loopback
 * `war_id_test[_suffix]` database marked `clashcookies:disposable-test-database`.
 */
const databaseUrl = process.env.WAR_ID_PG_TEST_URL;
if (databaseUrl) {
  const url = new URL(databaseUrl);
  if (
    !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
    !/^\/war_id_test(?:_[a-z0-9]+)?$/.test(url.pathname) ||
    url.search !== ""
  ) {
    throw new Error("Refusing war ID tests: URL must target a loopback war_id_test database");
  }
  process.env.DATABASE_URL = databaseUrl;
}

const START = new Date("2026-05-20T12:00:00.000Z");
const CLANS = ["#2QG2C08UP", "#PYLQ0289", "#GRJCUV89"];
const OPPONENT = "#RUV9YYQ9";

async function seedHistory(tag: string, offsetDays: number) {
  const row = await prisma.clanWarHistory.create({
    data: {
      clanTag: tag,
      opponentTag: OPPONENT,
      warStartTime: new Date(START.getTime() - offsetDays * 86_400_000),
      matchType: "FWA",
      syncNumber: 1,
    },
    select: { warId: true },
  });
  // Every archived war also has a lookup row, which the current allocator reads.
  await prisma.warLookup.create({ data: { warId: String(row.warId), clanTag: tag, startTime: START, payload: {} } });
  return row;
}

async function seedLiveWar(clanTag: string) {
  await prisma.currentWar.create({
    data: {
      guildId: "guild-1",
      clanTag,
      channelId: "chan",
      state: "preparation",
      startTime: START,
      opponentTag: OPPONENT,
      warId: null,
    },
  });
}

const service = new WarEventLogService({} as never, {} as never) as any;
const complete = (clanTag: string) =>
  service.ensureCurrentWarIdentityCompletion({
    guildId: "guild-1",
    clanTag,
    warState: "preparation",
    warStartTime: START,
    opponentTag: OPPONENT,
  }) as Promise<{ state: string; warId: number | null }>;

type Allocate = (clanTag: string, warStartTime: Date) => Promise<number>;

/** Holds every allocation until `parties` of them have read, which is the interleaving under test. */
function allocateTogether(parties: number) {
  const original = service.allocateNextWarId.bind(service) as Allocate;
  let waiting = 0;
  let release!: () => void;
  const allRead = new Promise<void>((resolve) => (release = resolve));
  vi.spyOn(service, "allocateNextWarId").mockImplementation(async (...args: unknown[]) => {
    const id = await original(...(args as [string, Date]));
    if (++waiting === parties) release();
    // A correct implementation may serialize callers, so do not wait for a party that is locked out.
    await Promise.race([allRead, new Promise((resolve) => setTimeout(resolve, 500))]);
    return id;
  });
}

describe.skipIf(!databaseUrl)("war ID allocation on PostgreSQL", () => {
  beforeAll(async () => {
    const [row] = await prisma.$queryRaw<Array<{ marker: string | null }>>`
      SELECT shobj_description(oid, 'pg_database') AS marker FROM pg_database WHERE datname = current_database()`;
    if (row?.marker !== "clashcookies:disposable-test-database") {
      throw new Error("Refusing war ID tests: database is not marked disposable");
    }
  });
  beforeEach(async () => {
    vi.restoreAllMocks();
    await prisma.$executeRawUnsafe(
      `TRUNCATE "CurrentWar", "WarAttacks", "WarLookup", "ClanWarHistory", "WarIdReservation", "ClanWarParticipation" RESTART IDENTITY CASCADE`,
    );
    // The history sequence is not owned by its column, so RESTART IDENTITY leaves it where it was.
    await prisma.$executeRawUnsafe(`ALTER SEQUENCE "ClanWarHistory_warId_seq" RESTART WITH 1`);
    for (let day = 1; day <= 5; day += 1) await seedHistory(CLANS[0], day);
  });
  afterAll(async () => {
    await prisma.$disconnect();
  });

  it("gives two clans that allocate at the same moment different IDs", async () => {
    for (const tag of CLANS.slice(0, 2)) await seedLiveWar(tag);
    allocateTogether(2);
    const results = await Promise.all(CLANS.slice(0, 2).map(complete));
    expect(results.map((r) => r.state)).toEqual(["saved", "saved"]);
    expect(new Set(results.map((r) => r.warId)).size).toBe(2);
  });

  it("never gives an archived war an ID that a live war holds", async () => {
    await seedLiveWar(CLANS[1]);
    const live = await complete(CLANS[1]);
    const archived = await seedHistory(CLANS[2], 0);
    expect(live.state).toBe("saved");
    expect(archived.warId).not.toBe(live.warId);
  });

  it("gives one war one ID when two guilds track the same clan", async () => {
    await seedLiveWar(CLANS[1]);
    await prisma.currentWar.create({
      data: { guildId: "guild-2", clanTag: CLANS[1], channelId: "chan", state: "preparation", startTime: START, opponentTag: OPPONENT },
    });
    allocateTogether(2);
    const results = await Promise.all(
      ["guild-1", "guild-2"].map((guildId) =>
        service.ensureCurrentWarIdentityCompletion({
          guildId,
          clanTag: CLANS[1],
          warState: "preparation",
          warStartTime: START,
          opponentTag: OPPONENT,
        }),
      ),
    );
    expect(new Set(results.map((r: { warId: number | null }) => r.warId)).size).toBe(1);
  });

  const war = (clanTag: string) => ({ clanTag, warStartTime: START });
  const archiveId = (clanTag: string, liveWarId: number | null) =>
    prisma.$transaction((tx) =>
      resolveArchiveWarId(tx, { ...war(clanTag), opponentTag: OPPONENT, liveWarId }),
    );
  const sequenceAt = async () => {
    const [row] = await prisma.$queryRaw<Array<{ last_value: bigint }>>`
      SELECT last_value FROM "ClanWarHistory_warId_seq"`;
    return Number(row.last_value);
  };

  it("starts above every occupied ID when the sequence is behind, without rewriting any", async () => {
    await seedLiveWar(CLANS[1]);
    await prisma.currentWar.updateMany({ where: { clanTag: CLANS[1] }, data: { warId: 900 } });

    expect(await nextWarId()).toBeGreaterThan(900);
    expect(await prisma.currentWar.findFirst({ where: { clanTag: CLANS[1] } })).toMatchObject({ warId: 900 });
    expect((await prisma.clanWarHistory.findMany({ orderBy: { warId: "asc" } })).map((r) => r.warId)).toEqual([1, 2, 3, 4, 5]);
  });

  it("hands out distinct IDs to many concurrent callers catching up a sequence", async () => {
    await seedLiveWar(CLANS[1]);
    await prisma.currentWar.updateMany({ where: { clanTag: CLANS[1] }, data: { warId: 500 } });

    const ids = await Promise.all(Array.from({ length: 12 }, () => nextWarId()));

    expect(new Set(ids).size).toBe(12);
    expect(Math.min(...ids)).toBeGreaterThan(500);
  });

  it("reserves one ID per war for concurrent callers", async () => {
    const ids = await Promise.all(Array.from({ length: 8 }, () => reserveWarId(war(CLANS[1]))));

    expect(new Set(ids).size).toBe(1);
    expect(await prisma.warIdReservation.count()).toBe(1);
  });

  it("archives a war under the ID it had while live", async () => {
    const live = await reserveWarId(war(CLANS[1]));
    const moved = await sequenceAt();

    expect(await archiveId(CLANS[1], live)).toBe(live);
    expect(await archiveId(CLANS[1], null)).toBe(live);
    expect(await sequenceAt()).toBe(moved);
  });

  it("keeps a live ID issued by the old allocator when no other war owns it", async () => {
    expect(await archiveId(CLANS[1], 6)).toBe(6);
  });

  it("gives a war a new ID when its live ID already belongs to an archived war", async () => {
    const before = await prisma.clanWarHistory.findUnique({ where: { warId: 3 } });

    const id = await archiveId(CLANS[1], 3);

    expect(id).toBeGreaterThan(5);
    expect(await prisma.clanWarHistory.findUnique({ where: { warId: 3 } })).toEqual(before);
  });

  it("does not reserve an ID that another clan already archived", async () => {
    await seedLiveWar(CLANS[1]);
    await prisma.currentWar.updateMany({ where: { clanTag: CLANS[1] }, data: { warId: 2 } });

    expect(await reserveWarId(war(CLANS[1]))).toBeGreaterThan(5);
  });

  it("moves a live war into the archive under the same ID", async () => {
    await seedLiveWar(CLANS[1]);
    const live = await complete(CLANS[1]);
    const base = {
      warId: live.warId!,
      clanTag: CLANS[1],
      opponentClanTag: OPPONENT,
      warStartTime: START,
      playerTag: "#PLAYER",
      playerName: "Player",
      playerPosition: 1,
      attacksUsed: 1,
      stars: 0,
      trueStars: 0,
      destruction: 0,
      attackSeenAt: START,
    };
    await prisma.warAttacks.createMany({
      data: [
        { ...base, attackOrder: 0, attackNumber: 0 },
        { ...base, attackOrder: 1, attackNumber: 1, defenderTag: "#DEF", defenderPosition: 1, stars: 3, trueStars: 3, destruction: 100 },
      ],
    });
    const history = new WarEventHistoryService({ getClanWarLogResult: async () => ({ status: "unavailable" }) } as never);

    const archived = await history.persistWarEndHistory({
      eventType: "war_ended",
      guildId: "guild-1",
      clanTag: CLANS[1],
      clanName: "Clan",
      opponentTag: OPPONENT,
      opponentName: "Opponent",
      syncNumber: 2,
      notifyRole: null,
      fwaPoints: null,
      opponentFwaPoints: null,
      outcome: null,
      matchType: "MM",
      warStartFwaPoints: null,
      warEndFwaPoints: null,
      clanStars: 3,
      opponentStars: 0,
      teamSize: 1,
      prepStartTime: null,
      warStartTime: START,
    } as never);

    expect(archived).toBe(live.warId);
    expect(await prisma.clanWarHistory.findUnique({ where: { warId: live.warId! } })).toMatchObject({ clanTag: CLANS[1] });
    expect(await prisma.warLookup.findUnique({ where: { warId: String(live.warId) } })).toMatchObject({ clanTag: CLANS[1] });
    expect(await prisma.clanWarParticipation.findMany({ select: { warId: true } })).toEqual([{ warId: String(live.warId) }]);
    expect(await prisma.warAttacks.count()).toBe(0);
  });
});
