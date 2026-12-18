import { describe, expect, it, vi } from "vitest";
import { PrismaClient } from "@prisma/client";
import { assertDisposableDatabaseUrl, DISPOSABLE_DATABASE_MARKER } from "./helpers/disposableDatabase";
import { WarArchiveReconciliationService } from "../src/services/war-events/archiveReconciliation";

const databaseUrl = process.env.WAR_ARCHIVE_TEST_DATABASE_URL;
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

describe.skipIf(!databaseUrl)("war archive reconciliation against PostgreSQL", () => {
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
  });
});
