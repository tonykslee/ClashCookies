import { RepWorkActivityType, SyncCycleResolutionSource } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "../src/prisma";
import { WarEventLogService } from "../src/services/WarEventLogService";
import { nextWarId, reserveWarId, resolveArchiveWarId } from "../src/services/war-events/warIdAllocator";
import { WarEventHistoryService } from "../src/services/war-events/history";
import { HistoricalWarImportService, parseImportInput } from "../src/services/HistoricalWarImportService";
import { encodeSkipSyncToken, recordSkipSync, undoSkipSync } from "../src/services/SkipSyncService";
import {
  parseRecoveryInput,
  UnarchivedWarRecoveryService,
  type RecoveryDb,
} from "../src/services/UnarchivedWarRecoveryService";
import { page, rawWar } from "./helpers/historicalWarPage";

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

const WRITER_TABLES = [
  "ScheduledSyncPost", "SyncCycle", "TrackedClan", "ClanPointsSync", "WarMailLifecycle",
  "WarEvent", "FwaPoliceHandledViolation", "FwaTrackedClanWarRosterCurrent", "TodoPlayerSnapshot",
  "ClanPostedMessage", "RepWorkActivityEvent", "BlacklistMatchSample",
].map((table) => `"${table}"`).join(", ");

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
      `TRUNCATE ${WRITER_TABLES}, "CurrentWar", "WarAttacks", "WarLookup", "ClanWarHistory", "WarIdReservation", "ClanWarParticipation" RESTART IDENTITY CASCADE`,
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

  it("skips an occupied ID without waiting for the counter to pass it, rewriting nothing", async () => {
    await seedLiveWar(CLANS[1]);
    await prisma.currentWar.updateMany({ where: { clanTag: CLANS[1] }, data: { warId: 900 } });

    // A distant occupied ID does not move the counter.
    expect(await nextWarId()).toBe(6);
    await counterNext(900);
    expect(await nextWarId()).toBe(901);
    expect(await prisma.currentWar.findFirst({ where: { clanTag: CLANS[1] } })).toMatchObject({ warId: 900 });
    expect((await prisma.clanWarHistory.findMany({ orderBy: { warId: "asc" } })).map((r) => r.warId)).toEqual([1, 2, 3, 4, 5]);
  });

  it("hands out distinct free IDs to many concurrent callers inside a long occupied run", async () => {
    await prisma.$executeRawUnsafe(`
      INSERT INTO "WarEvent" ("warId","clanTag","eventType","payload")
      SELECT id, '${CLANS[1]}', 'war_ended', '{}'::jsonb FROM generate_series(6, 2500) AS id WHERE id <> 1200`);

    const ids = await Promise.all(Array.from({ length: 12 }, () => nextWarId()));

    expect(new Set(ids).size).toBe(12);
    expect(ids.filter((id) => id >= 6 && id <= 2500 && id !== 1200)).toEqual([]);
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

  const HIGH = 700;
  /** Makes `value` the next one the counter hands out. */
  const counterNext = (value: number) =>
    prisma.$executeRawUnsafe(`SELECT setval('"ClanWarHistory_warId_seq"', ${value}, false)`);
  const occupant: Array<[string, () => Promise<unknown>]> = [
    ["ClanWarHistory", () => prisma.clanWarHistory.create({ data: { warId: HIGH, clanTag: CLANS[1], opponentTag: OPPONENT, warStartTime: START, matchType: "FWA", syncNumber: 1 } })],
    ["WarIdReservation", () => prisma.warIdReservation.create({ data: { warId: HIGH, clanTag: CLANS[1], warStartTime: START } })],
    ["CurrentWar", () => prisma.currentWar.create({ data: { warId: HIGH, guildId: "guild-1", clanTag: CLANS[1], channelId: "chan" } })],
    ["WarAttacks", () => prisma.warAttacks.create({ data: { warId: HIGH, clanTag: CLANS[1], warStartTime: START, playerTag: "#P", attackOrder: 0, attackNumber: 0, stars: 0, trueStars: 0, destruction: 0, attackSeenAt: START } as never })],
    ["WarEvent", () => prisma.warEvent.create({ data: { warId: HIGH, clanTag: CLANS[1], eventType: "war_ended", payload: {} } })],
    ["WarMailLifecycle", () => prisma.warMailLifecycle.create({ data: { warId: HIGH, guildId: "guild-1", clanTag: CLANS[1] } })],
    ["FwaPoliceHandledViolation", () => prisma.fwaPoliceHandledViolation.create({ data: { warId: HIGH, clanTag: CLANS[1], playerTag: "#P", violationKey: "k" } })],
    ["FwaTrackedClanWarRosterCurrent", () => prisma.fwaTrackedClanWarRosterCurrent.create({ data: { sourceWarId: HIGH, clanTag: CLANS[1], rosterSize: 1, observedAt: START } })],
    ["TodoPlayerSnapshot", () => prisma.todoPlayerSnapshot.create({ data: { warOwnerWarId: HIGH, playerTag: "#P", playerName: "P" } })],
    ["WarLookup", () => prisma.warLookup.create({ data: { warId: String(HIGH), clanTag: CLANS[1], startTime: START, payload: {} } })],
    ["ClanWarParticipation", () => prisma.clanWarParticipation.create({ data: { warId: String(HIGH), guildId: "guild-1", clanTag: CLANS[1], playerTag: "#P", warStartTime: START, matchType: "FWA", attacksUsed: 0, attacksMissed: 2, missedBoth: true, starsEarned: 0, trueStars: 0 } as never })],
    ["ClanPointsSync", () => prisma.clanPointsSync.create({ data: { warId: String(HIGH), guildId: "guild-1", clanTag: CLANS[1], warStartTime: START, syncNum: 1, opponentTag: OPPONENT, clanPoints: 1, opponentPoints: 1, isFwa: true } })],
    ["ClanPostedMessage", () => prisma.clanPostedMessage.create({ data: { warId: String(HIGH), guildId: "guild-1", clanTag: CLANS[1], type: "mail", channelId: "c", messageId: "m", messageUrl: "u" } })],
    ["RepWorkActivityEvent", () => prisma.repWorkActivityEvent.create({ data: { warId: String(HIGH), guildId: "guild-1", activityType: Object.values(RepWorkActivityType)[0], discordUserId: "u", clanTag: CLANS[1], sourceMessageId: "m", eventAt: START, dedupeKey: "d" } })],
    ["BlacklistMatchSample", () => prisma.blacklistMatchSample.create({ data: { warId: String(HIGH), sourceClanTag: CLANS[1], opponentBlacklistTag: OPPONENT, warStartTime: START, rosterSize: 1, totalRosterWeight: 1, missingWeightCount: 0, th18Count: 0, th17Count: 0, th16Count: 0, th15Count: 0, th14Count: 0, th13Count: 0, th12Count: 0, th11PlusCount: 0, sampleQuality: "q", confidence: "c" } })],
  ];

  it.each(occupant)("skips an ID held only by %s", async (_source, occupy) => {
    await occupy();
    await counterNext(HIGH);
    expect(await nextWarId()).toBe(HIGH + 1);
  });

  /** A live ID the old allocator wrote above the sequence. */
  const seedOldAllocatorWar = (warId: number) =>
    prisma.currentWar.create({
      data: { guildId: "guild-1", clanTag: CLANS[1], channelId: "chan", warId, startTime: START },
    });

  async function seedSkipSync() {
    const syncTime = new Date("2026-05-22T12:00:00.000Z");
    await prisma.scheduledSyncPost.create({
      data: { guildId: "guild-1", channelId: "chan", createdByUserId: "u", roleId: "r", syncTime, publishAt: syncTime } as never,
    });
    await prisma.syncCycle.create({
      data: { guildId: "guild-1", syncNumber: 7, syncTime, resolvedAt: syncTime, resolutionSource: Object.values(SyncCycleResolutionSource)[0] },
    });
    await prisma.trackedClan.create({ data: { tag: CLANS[2], name: "Skipper" } });
    await prisma.currentWar.create({ data: { guildId: "guild-1", clanTag: CLANS[2], channelId: "chan", state: "notInWar" } });
    return {
      guildId: "guild-1",
      clanTag: CLANS[2],
      clanName: "Skipper",
      syncToken: encodeSkipSyncToken({ syncNumber: 7, syncTime }),
      liveWar: { state: "notInWar" },
      now: new Date(syncTime.getTime() + 3_600_000),
    };
  }
  const skipRow = () => prisma.clanWarHistory.findFirstOrThrow({ where: { clanTag: CLANS[2], matchType: "SKIP" } });

  it("gives a skipped sync an ID that no live war holds, and keeps it after Undo", async () => {
    await seedOldAllocatorWar(900);
    const skip = await seedSkipSync();
    await counterNext(900);

    expect((await recordSkipSync(skip)).status).toBe("recorded");
    const first = (await skipRow()).warId;
    expect(first).toBeGreaterThan(900);

    await undoSkipSync(skip);
    expect((await recordSkipSync(skip)).status).toBe("recorded");
    expect((await skipRow()).warId).toBe(first);
  });

  it("does not reuse a skipped sync's old ID once a live war holds it", async () => {
    const skip = await seedSkipSync();
    await recordSkipSync(skip);
    const first = (await skipRow()).warId;
    await undoSkipSync(skip);
    // The old allocator could hand an undone ID to a live war.
    await prisma.currentWar.create({ data: { guildId: "guild-1", clanTag: CLANS[1], channelId: "chan", warId: first } });

    await recordSkipSync(skip);

    expect((await skipRow()).warId).not.toBe(first);
  });

  it("imports a past war above every ID, leaving a live reservation alone", async () => {
    await seedOldAllocatorWar(900);
    await counterNext(900);
    const recordStart = new Date("2026-01-02T10:00:01.000Z");
    await prisma.currentWar.create({ data: { guildId: "guild-1", clanTag: "#AAA", channelId: "chan" } });
    await prisma.syncCycle.create({
      data: { guildId: "guild-1", syncNumber: 10, syncTime: new Date("2026-01-01T09:00:00.000Z"), resolvedAt: recordStart, resolutionSource: Object.values(SyncCycleResolutionSource)[0] },
    });
    await prisma.clanPointsSync.create({
      data: { guildId: "guild-1", clanTag: "#AAA", warStartTime: recordStart, opponentTag: "#BBB", syncNum: 10, clanPoints: 1, opponentPoints: 1, isFwa: true, confirmedByClanMail: true, lastKnownMatchType: "FWA", lastKnownOutcome: "WIN" },
    });
    const importer = new HistoricalWarImportService(prisma, () => new Date("2026-02-01T00:00:00.000Z"));
    const input = (extra = {}) => parseImportInput({ guildId: "guild-1", wars: [rawWar(extra)] }, () => page());

    const [plan] = await importer.run(input(), { apply: false });
    const [applied] = await importer.run(input({ planFingerprint: plan.planFingerprint }), { apply: true });

    expect([plan.status, applied.status, applied.reasons]).toEqual(["ready", "imported", []]);
    const row = await prisma.clanWarHistory.findFirstOrThrow({ where: { clanTag: "#AAA" } });
    expect(row.warId).toBeGreaterThan(900);
    expect(await reserveWarId(war(CLANS[1]))).toBe(900);
  });

  it("archives under the reservation when another war holds the live ID", async () => {
    const reserved = await reserveWarId(war(CLANS[1]));

    expect(await archiveId(CLANS[1], 3)).toBe(reserved);
  });

  it("skips occupied IDs when the sequence has never been used", async () => {
    await prisma.$executeRawUnsafe(`SELECT setval('"ClanWarHistory_warId_seq"', 1, false)`);

    expect(await nextWarId()).toBe(6);
  });

  it("lets two processes archive one war at once", async () => {
    const live = await reserveWarId(war(CLANS[1]));
    const archive = () =>
      prisma.$transaction(async (tx) => {
        const warId = await resolveArchiveWarId(tx, { ...war(CLANS[1]), opponentTag: OPPONENT, liveWarId: live });
        await new Promise((resolve) => setTimeout(resolve, 200));
        await tx.$executeRaw`
          INSERT INTO "ClanWarHistory" ("warId","clanTag","opponentTag","warStartTime","matchType","syncNumber","updatedAt")
          VALUES (${warId},${CLANS[1]},${OPPONENT},${START},'FWA',1,NOW())
          ON CONFLICT ("warStartTime","clanTag","opponentTag") DO UPDATE SET "updatedAt" = NOW()`;
        return warId;
      });

    expect(await Promise.all([archive(), archive()])).toEqual([live, live]);
  });

  const STAGED_START = new Date("2026-01-02T10:00:00.000Z");
  async function recoverStagedWar(stagedWarId: number) {
    const warEndTime = new Date("2026-01-03T10:00:00.000Z");
    const clanTag = CLANS[1];
    const players = Array.from({ length: 5 }, (_, index) => `#P${index + 1}`);
    const row = (playerTag: string, position: number, attack: number) => ({
      warId: stagedWarId, clanTag, warStartTime: STAGED_START, warEndTime, warState: "warEnded",
      clanName: "Alpha", opponentClanTag: OPPONENT, opponentClanName: "Bravo",
      playerTag, playerName: playerTag, playerPosition: position,
      attacksUsed: 1, attackOrder: attack ? position : 0, attackNumber: attack,
      defenderPosition: attack ? position : null, defenderTag: attack ? `#D${position}` : null,
      stars: attack ? 2 : 0, trueStars: attack ? 2 : 0, destruction: attack ? 60 : 0, attackSeenAt: STAGED_START,
    });
    await prisma.warAttacks.createMany({
      data: players.flatMap((tag, index) => [row(tag, index + 1, 0), row(tag, index + 1, 1)]),
    });
    await prisma.currentWar.create({ data: { guildId: "guild-1", clanTag, channelId: "chan", state: "notInWar", startTime: new Date("2026-01-09T00:00:00.000Z") } });
    await prisma.syncCycle.create({
      data: { guildId: "guild-1", syncNumber: 10, syncTime: new Date("2026-01-01T11:00:00.000Z"), resolvedAt: STAGED_START, resolutionSource: Object.values(SyncCycleResolutionSource)[0] },
    });
    await prisma.clanPointsSync.create({
      data: { guildId: "guild-1", clanTag, warStartTime: STAGED_START, opponentTag: OPPONENT, syncNum: 10, clanPoints: 1, opponentPoints: 1, isFwa: true, confirmedByClanMail: true, lastKnownMatchType: "FWA", lastKnownOutcome: "WIN" },
    });
    const recovery = new UnarchivedWarRecoveryService(
      prisma as unknown as RecoveryDb,
      undefined,
      () => new Date("2026-02-01T00:00:00.000Z"),
    );
    const input = (planFingerprint?: string) =>
      parseRecoveryInput({
        guildId: "guild-1",
        wars: [{
          clanTag, opponentTag: OPPONENT, warStartTime: STAGED_START.toISOString(), syncNumber: 10,
          matchType: "FWA", expectedOutcome: "WIN", planFingerprint,
          warLog: {
            endTime: "20260103T100000.000Z", teamSize: 5, result: "win",
            clan: { stars: 10, destructionPercentage: 60, attacks: 5 },
            opponent: { tag: OPPONENT, stars: 3, destructionPercentage: 30 },
          },
        }],
      });
    const [plan] = await recovery.run(input(), { apply: false });
    const [applied] = await recovery.run(input(plan.planFingerprint), { apply: true });
    expect([plan.status, plan.reasons, applied.status, applied.reasons]).toEqual(["ready", [], "recovered", []]);
    return (await prisma.clanWarHistory.findFirstOrThrow({ where: { clanTag, warStartTime: STAGED_START } })).warId;
  }

  it("recovers a staged war under its live ID when that ID is free", async () => {
    expect(await recoverStagedWar(400)).toBe(400);
  });

  it("recovers a staged war under a new ID when another clan archived its live ID", async () => {
    expect(await recoverStagedWar(3)).toBeGreaterThan(5);
    expect(await prisma.clanWarHistory.findUnique({ where: { warId: 3 } })).toMatchObject({ clanTag: CLANS[0] });
  });
});
