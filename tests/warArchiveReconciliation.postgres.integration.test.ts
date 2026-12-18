import { describe, expect, it, vi } from "vitest";
import { PrismaClient } from "@prisma/client";
import { assertDisposableDatabaseUrl, DISPOSABLE_DATABASE_MARKER } from "./helpers/disposableDatabase";
import { WarArchiveReconciliationService } from "../src/services/war-events/archiveReconciliation";

const databaseUrl = process.env.WAR_ARCHIVE_TEST_DATABASE_URL;
const integrationEnabled = process.env.CC_ENABLE_WAR_ARCHIVE_POSTGRES === "1" && Boolean(databaseUrl);
const TEST_DATABASE = "war_archive_reconcile_test";
const clanTag = "#TB5WAR1";
const opponentTag = "#TB5OPP1";
const warStartTime = new Date("2026-12-15T12:00:00.000Z");
const warEndTime = new Date("2026-12-16T12:00:00.000Z");
const now = new Date();

function assertTestDatabaseUrl(url: string): void {
  assertDisposableDatabaseUrl(url, TEST_DATABASE as "war_archive_reconcile_test");
}

async function verifyDatabaseMarker(client: PrismaClient): Promise<void> {
  const identity = await client.$queryRaw<Array<{ database: string; schema: string; marker: string | null }>>`
    SELECT current_database()::text AS database,
           current_schema()::text AS schema,
           shobj_description(oid, 'pg_database') AS marker
    FROM pg_database WHERE datname = current_database()
  `;
  if (
    identity.length !== 1 ||
    identity[0].database !== TEST_DATABASE ||
    identity[0].schema !== "public" ||
    identity[0].marker !== DISPOSABLE_DATABASE_MARKER
  ) {
    throw new Error("War archive integration test requires its marked disposable database.");
  }
}

describe.skipIf(!integrationEnabled)("war archive reconciliation against PostgreSQL", () => {
  it("reconciles an exact rollover obligation and retains the alert claim across restart", async () => {
    assertTestDatabaseUrl(databaseUrl!);
    let db = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
    try {
      await verifyDatabaseMarker(db);
      await db.warEvent.deleteMany({ where: { clanTag, eventType: "war_archive_missing" } });
      await db.warEvent.deleteMany({ where: { clanTag, eventType: "war_archive_obligation" } });
      await db.warAttacks.deleteMany({ where: { clanTag } });
      await db.currentWar.deleteMany({ where: { clanTag } });
      await db.warAttacks.create({
        data: {
          warId: 981,
          clanTag,
          opponentClanTag: opponentTag,
          warStartTime,
          warEndTime,
          warState: "inWar",
          playerTag: "#TB5PLAYER1",
          attackOrder: 0,
          attackNumber: 0,
          stars: 0,
          trueStars: 0,
          destruction: 0,
          attackSeenAt: warEndTime,
        },
      });
      await db.currentWar.create({
        data: {
          guildId: "tb5-guild",
          clanTag,
          channelId: "tb5-channel",
          state: "preparation",
          warId: 982,
          startTime: warEndTime,
          opponentTag: "#TB5OPP2",
        },
      });

      const sendAlert = vi.fn(async () => true);
      const history = {
        resolveExactCanonicalWarEndedHistoryRow: vi.fn(async () => null),
        isWarEndArchiveComplete: vi.fn(async () => false),
      } as any;
      const makeService = (client: PrismaClient) =>
        new WarArchiveReconciliationService({
          db: client,
          history,
          coc: {
            getClanWarLogResult: vi.fn(async () => ({
              status: "unavailable" as const,
              statusCode: 403,
            })),
          } as any,
          sendAlert: async (alert: any, claimBeforeSend: () => Promise<void>) => {
            await claimBeforeSend();
            return (await sendAlert(alert)) ? "SENT" : "UNKNOWN";
          },
          now: () => now,
        });
      await makeService(db).recordObservedWar({
        guildId: "tb5-guild",
        warId: 981,
        clanTag,
        opponentTag,
        warStartTime,
        warEndTime,
        expectedTeamSize: 1,
      });
      await db.warEvent.update({
        where: {
          warId_clanTag_eventType: {
            warId: 981,
            clanTag,
            eventType: "war_archive_obligation",
          },
        },
        data: { createdAt: new Date(warEndTime.getTime() + 16 * 60_000) },
      });
      await db.$disconnect();
      db = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
      await verifyDatabaseMarker(db);
      await makeService(db).reconcile({ guildId: "tb5-guild", clanTag });
      expect(sendAlert).toHaveBeenCalledTimes(1);
      expect(sendAlert.mock.calls[0][0]).toMatchObject({
        warId: 981,
        clanTag,
        opponentTag,
        warStartTime,
        evidence: "UNKNOWN",
      });

      await db.$disconnect();
      db = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
      await verifyDatabaseMarker(db);
      await makeService(db).reconcile({ guildId: "tb5-guild", clanTag });
      expect(sendAlert).toHaveBeenCalledTimes(1);
      const durableAlert = await db.warEvent.findUniqueOrThrow({
        where: {
          warId_clanTag_eventType: {
            warId: 981,
            clanTag,
            eventType: "war_archive_missing",
          },
        },
      });
      expect(durableAlert.payload).toMatchObject({
        status: "alerted",
        warStartTime: warStartTime.toISOString(),
        warEndTime: warEndTime.toISOString(),
        warLogEvidence: "UNKNOWN",
      });
    } finally {
      await db.warEvent.deleteMany({ where: { clanTag, eventType: "war_archive_missing" } }).catch(() => undefined);
      await db.warEvent.deleteMany({ where: { clanTag, eventType: "war_archive_obligation" } }).catch(() => undefined);
      await db.warAttacks.deleteMany({ where: { clanTag } }).catch(() => undefined);
      await db.currentWar.deleteMany({ where: { clanTag } }).catch(() => undefined);
      await db.$disconnect();
    }
  }, 15_000);

  it("makes durable progress through more than fifty mixed obligations across restart", async () => {
    assertTestDatabaseUrl(databaseUrl!);
    let db = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
    const firstLiveWarId = 12_000;
    const legacyWarId = 11_999;
    const baseStart = new Date("2026-11-01T00:00:00.000Z");
    const startFor = (offset: number) => new Date(baseStart.getTime() + offset * 60_000);
    const candidateForStart = new Map<string, number>();
    for (let offset = 1; offset <= 55; offset += 1) {
      candidateForStart.set(startFor(offset).toISOString(), offset);
    }
    const oldCreatedAt = new Date("2026-01-01T00:00:00.000Z");
    const resolverCalls: number[] = [];
    const sendAlert = vi.fn(async (_alert: any, claimBeforeSend: () => Promise<void>) => {
      await claimBeforeSend();
      return "SENT" as const;
    });
    let completenessIsSecondPoll = false;
    const history = {
      resolveExactCanonicalWarEndedHistoryRow: vi.fn(async ({ clanTag: queriedClan, warStartTime: queriedStart }: any) => {
        if (queriedClan !== clanTag) throw new Error("unexpected clan scope");
        const offset = candidateForStart.get(queriedStart.toISOString());
        if (offset === undefined) return { warId: 30_000 };
        resolverCalls.push(offset);
        if (offset === 1) throw new Error("upstream unavailable");
        return { warId: firstLiveWarId + offset + 20_000 };
      }),
      isWarEndArchiveComplete: vi.fn(async ({ warId: archiveWarId }: any) => {
        const offset = archiveWarId - firstLiveWarId - 20_000;
        if (offset === 5 || (offset >= 16 && offset <= 30)) return true;
        if (offset === 2 && completenessIsSecondPoll) return true;
        if (archiveWarId === 30_000) return true;
        return false;
      }),
    } as any;
    const makeService = (client: PrismaClient) => new WarArchiveReconciliationService({
      db: client,
      history,
      coc: {
        getClanWarLogResult: vi.fn(async () => ({ status: "unavailable" as const, statusCode: 403 })),
      } as any,
      sendAlert,
      now: () => now,
      warn: vi.fn(),
    });

    try {
      await verifyDatabaseMarker(db);
      await db.warEvent.deleteMany({ where: { clanTag, eventType: { in: ["war_archive_missing", "war_archive_obligation"] } } });
      await db.warAttacks.deleteMany({ where: { clanTag } });
      for (let offset = 1; offset <= 55; offset += 1) {
        const warId = firstLiveWarId + offset;
        const start = startFor(offset);
        await db.warEvent.create({
          data: {
            warId,
            clanTag,
            eventType: "war_archive_obligation",
            createdAt: oldCreatedAt,
            payload: {
              kind: "war_archive_obligation",
              status: "observed",
              guildId: "tb5-guild",
              warId,
              clanTag,
              opponentTag,
              warStartTime: start.toISOString(),
              warEndTime: new Date(start.getTime() + 24 * 60 * 60_000).toISOString(),
              expectedTeamSize: 1,
            },
          },
        });
      }
      const startTwo = startFor(2);
      await db.warEvent.create({
        data: {
          warId: firstLiveWarId + 2,
          clanTag,
          eventType: "war_archive_missing",
          createdAt: oldCreatedAt,
          payload: {
            kind: "war_archive_missing",
            status: "alerted",
            guildId: "tb5-guild",
            warId: firstLiveWarId + 2,
            clanTag,
            opponentTag,
            warStartTime: startTwo.toISOString(),
            warEndTime: new Date(startTwo.getTime() + 24 * 60 * 60_000).toISOString(),
          },
        },
      });
      const startThree = startFor(3);
      await db.warEvent.create({
        data: {
          warId: firstLiveWarId + 3,
          clanTag,
          eventType: "war_archive_missing",
          createdAt: oldCreatedAt,
          payload: {
            kind: "war_archive_missing",
            status: "sending",
            guildId: "tb5-guild",
            warId: firstLiveWarId + 3,
            clanTag,
            opponentTag,
            warStartTime: startThree.toISOString(),
            warEndTime: new Date(startThree.getTime() + 24 * 60 * 60_000).toISOString(),
          },
        },
      });
      const startFour = startFor(4);
      await db.warEvent.create({
        data: {
          warId: firstLiveWarId + 4,
          clanTag,
          eventType: "war_archive_missing",
          createdAt: oldCreatedAt,
          payload: {
            kind: "war_archive_missing",
            status: "observed",
            guildId: "another-guild",
            warId: firstLiveWarId + 4,
            clanTag,
            opponentTag,
            warStartTime: startFour.toISOString(),
            warEndTime: new Date(startFour.getTime() + 24 * 60 * 60_000).toISOString(),
          },
        },
      });
      await db.warEvent.create({
        data: {
          warId: legacyWarId,
          clanTag,
          eventType: "war_ended",
          payload: { kind: "war_ended" },
        },
      });
      await db.warAttacks.create({
        data: {
          warId: legacyWarId,
          clanTag,
          opponentClanTag: opponentTag,
          warStartTime: new Date("2026-10-01T00:00:00.000Z"),
          warEndTime: new Date("2026-10-02T00:00:00.000Z"),
          warState: "warEnded",
          playerTag: "#TB5LEGACY1",
          attackOrder: 0,
          attackNumber: 0,
          stars: 3,
          trueStars: 3,
          destruction: 100,
          attackSeenAt: new Date("2026-10-02T00:00:00.000Z"),
          createdAt: oldCreatedAt,
        },
      });

      const initial = await makeService(db).reconcile({ guildId: "tb5-guild", clanTag });
      expect(initial.examined).toBe(50);
      expect(resolverCalls).toHaveLength(49);
      const completedWithDifferentId = await db.warEvent.findUniqueOrThrow({
        where: { warId_clanTag_eventType: { warId: firstLiveWarId + 5, clanTag, eventType: "war_archive_obligation" } },
      });
      expect(completedWithDifferentId.payload).toMatchObject({
        status: "archived",
        canonicalArchiveWarId: firstLiveWarId + 5 + 20_000,
      });
      expect(sendAlert.mock.calls.map(([alert]) => alert.warId)).not.toContain(firstLiveWarId + 5);
      const ambiguousAfterRestart = await db.warEvent.findUniqueOrThrow({
        where: { warId_clanTag_eventType: { warId: firstLiveWarId + 3, clanTag, eventType: "war_archive_missing" } },
      });
      expect(ambiguousAfterRestart.payload).toMatchObject({ status: "delivery_unknown" });
      expect(sendAlert).toHaveBeenCalledTimes(29);
      expect(sendAlert.mock.calls.map(([alert]) => alert.warId)).not.toContain(firstLiveWarId + 4);

      await db.$disconnect();
      db = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
      await verifyDatabaseMarker(db);
      completenessIsSecondPoll = true;
      const afterRestart = await makeService(db).reconcile({ guildId: "tb5-guild", clanTag });
      expect(afterRestart.examined).toBeGreaterThan(0);
      expect(resolverCalls).toContain(55);
      expect(resolverCalls.filter((offset) => offset === 1)).toHaveLength(2);
      const terminalAlertCompletion = await db.warEvent.findUniqueOrThrow({
        where: { warId_clanTag_eventType: { warId: firstLiveWarId + 2, clanTag, eventType: "war_archive_obligation" } },
      });
      expect(terminalAlertCompletion.payload).toMatchObject({
        status: "archived",
        canonicalArchiveWarId: firstLiveWarId + 2 + 20_000,
      });
      const legacyObligation = await db.warEvent.findUniqueOrThrow({
        where: { warId_clanTag_eventType: { warId: legacyWarId, clanTag, eventType: "war_archive_obligation" } },
      });
      expect(legacyObligation.payload).toMatchObject({ status: "archived", guildId: "tb5-guild" });
      const legacyCallCount = history.resolveExactCanonicalWarEndedHistoryRow.mock.calls.filter(
        ([argument]: any[]) => argument.warStartTime.toISOString() === "2026-10-01T00:00:00.000Z",
      ).length;
      expect(legacyCallCount).toBe(1);

      await db.$disconnect();
      db = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
      await makeService(db).reconcile({ guildId: "tb5-guild", clanTag });
      expect(history.resolveExactCanonicalWarEndedHistoryRow.mock.calls.filter(
        ([argument]: any[]) => argument.warStartTime.toISOString() === "2026-10-01T00:00:00.000Z",
      )).toHaveLength(legacyCallCount);
      expect(sendAlert).toHaveBeenCalledTimes(35);
      expect(await makeService(db).reconcile({ guildId: "another-guild", clanTag }))
        .toMatchObject({ examined: 0, archived: 0, alerted: 0, unknown: 0 });
      expect(sendAlert).toHaveBeenCalledTimes(35);

      const fallbackStart = new Date("2026-10-03T00:00:00.000Z");
      await db.warAttacks.create({
        data: {
          warId: 11_998,
          clanTag,
          opponentClanTag: opponentTag,
          warStartTime: fallbackStart,
          warEndTime: new Date("2026-10-04T00:00:00.000Z"),
          warState: "inWar",
          playerTag: "#TB5FALLBACK1",
          attackOrder: 0,
          attackNumber: 0,
          stars: 0,
          trueStars: 0,
          destruction: 0,
          attackSeenAt: fallbackStart,
        },
      });
      const resolvedLiveId = await makeService(db).recordObservedWar({
        guildId: "tb5-guild",
        warId: null,
        clanTag,
        opponentTag,
        warStartTime: fallbackStart,
        warEndTime: new Date("2026-10-04T00:00:00.000Z"),
        expectedTeamSize: 1,
      });
      expect(resolvedLiveId).toBe(11_998);
      expect(await db.warEvent.findUniqueOrThrow({
        where: { warId_clanTag_eventType: { warId: 11_998, clanTag, eventType: "war_archive_obligation" } },
      })).toMatchObject({ payload: { status: "observed", guildId: "tb5-guild", warId: 11_998 } });
      await expect(makeService(db).recordObservedWar({
        guildId: "tb5-guild",
        warId: null,
        clanTag,
        opponentTag,
        warStartTime: new Date("2026-10-05T00:00:00.000Z"),
        warEndTime: new Date("2026-10-06T00:00:00.000Z"),
        expectedTeamSize: 1,
      })).rejects.toThrow("war ID unresolved; archive evidence remains pending");

      for (const [warId, day, playerTag] of [
        [0, "2026-10-08", "#TB5ZERO1"],
        [-1, "2026-10-09", "#TB5NEGATIVE1"],
      ] as const) {
        const invalidStart = new Date(`${day}T00:00:00.000Z`);
        await db.warAttacks.create({
          data: {
            warId,
            clanTag,
            opponentClanTag: opponentTag,
            warStartTime: invalidStart,
            warEndTime: new Date(invalidStart.getTime() + 24 * 60 * 60_000),
            warState: "inWar",
            playerTag,
            attackOrder: 0,
            attackNumber: 0,
            stars: 0,
            trueStars: 0,
            destruction: 0,
            attackSeenAt: invalidStart,
          },
        });
        await expect(makeService(db).recordObservedWar({
          guildId: "tb5-guild",
          warId: null,
          clanTag,
          opponentTag,
          warStartTime: invalidStart,
          warEndTime: new Date(invalidStart.getTime() + 24 * 60 * 60_000),
          expectedTeamSize: 1,
        })).rejects.toThrow("war ID unresolved; archive evidence remains pending");
      }
    } finally {
      await db.warEvent.deleteMany({ where: { clanTag, eventType: { in: ["war_archive_missing", "war_archive_obligation", "war_ended"] } } }).catch(() => undefined);
      await db.warAttacks.deleteMany({ where: { clanTag } }).catch(() => undefined);
      await db.$disconnect();
    }
  }, 20_000);
});
