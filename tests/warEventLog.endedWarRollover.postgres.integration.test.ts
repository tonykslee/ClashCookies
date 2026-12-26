import { afterAll, describe, expect, it, vi } from "vitest";
vi.mock("../src/services/CoCService", () => ({
  CoCService: vi.fn().mockImplementation(() => ({})),
}));
import { PrismaClient } from "@prisma/client";
import { assertDisposableDatabaseUrl, DISPOSABLE_DATABASE_MARKER, resetDisposableDatabase } from "./helpers/disposableDatabase";
import { prisma } from "../src/prisma";
import { WarEventLogService } from "../src/services/WarEventLogService";
import { warStartupReconciliationGate } from "../src/services/WarStartupReconciliationGate";
import { FwaMatchChecklistAutoPostSchedulerService } from "../src/services/fwa/matchChecklistAutoPostSchedulerService";
import { fwaMatchChecklistAutoPostService } from "../src/services/fwa/matchChecklistAutoPostService";

const databaseUrl = process.env.WAR_ROLLOVER_TEST_DATABASE_URL;
const integrationEnabled = Boolean(databaseUrl);
const databaseName = "war_rollover_test";
const newStart = new Date("2026-12-12T17:41:58.000Z");
const clanTag = "#TB5WAR1";
const newOpponentTag = "#TB50PP2";
let db: PrismaClient | null = null;
const eventDispatchesByGuild = new Map<string, ReturnType<typeof vi.fn>>();

/** Purpose: reject integration runs unless they target the named disposable database. */
function assertTestDatabaseUrl(url: string): void {
  assertDisposableDatabaseUrl(url, databaseName);
}

/** Purpose: verify this connection points at the explicitly marked disposable test database. */
async function verifyDatabaseMarker(client: PrismaClient): Promise<void> {
  const identity = await client.$queryRaw<Array<{ database: string; schema: string; marker: string | null }>>`
    SELECT current_database()::text AS database,
           current_schema()::text AS schema,
           shobj_description(oid, 'pg_database') AS marker
    FROM pg_database WHERE datname = current_database()
  `;
  if (
    identity.length !== 1 ||
    identity[0].database !== databaseName ||
    identity[0].schema !== "public" ||
    identity[0].marker !== DISPOSABLE_DATABASE_MARKER
  ) {
    throw new Error("War rollover integration test requires its marked disposable database.");
  }
}

/** Purpose: run the normal rollover flow with deterministic CoC and notification boundaries. */
function buildService(guildId: string, nextWarId: number, raceBeforeCas?: () => Promise<void>) {
  const dispatchDetectedEvent = vi.fn().mockResolvedValue(true);
  eventDispatchesByGuild.set(guildId, dispatchDetectedEvent);
  const service = new WarEventLogService({ channels: { fetch: vi.fn() } } as any, {
    getCurrentWar: vi.fn().mockResolvedValue({
      state: "preparation",
      startTime: "20261212T174158.000Z",
      endTime: "20261213T174158.000Z",
      teamSize: 50,
      opponent: { tag: newOpponentTag, name: "New Opponent" },
      clan: { name: "Test Clan" },
    }),
  } as any);
  (service as any).getCurrentWarSnapshot = vi.fn().mockResolvedValue({
    war: {
      state: "preparation",
      startTime: "20261212T174158.000Z",
      endTime: "20261213T174158.000Z",
      teamSize: 50,
      opponent: { tag: newOpponentTag, name: "New Opponent" },
      clan: { name: "Test Clan" },
    },
    observation: { kind: "success" },
    error: null,
    fetchedLive: true,
  });
  (service as any).maintenanceWindowService.observeWarFetch = vi.fn().mockResolvedValue({
    maintenanceTransition: null,
  });
  (service as any).hasWarEndRecorded = vi.fn().mockResolvedValue(true);
  (service as any).maybeRecoverEndedWarArchive = vi.fn().mockResolvedValue("not_needed");
  (service as any).ensureCurrentWarId = vi.fn().mockResolvedValue(nextWarId);
  (service as any).syncWarAttacksFromWarSnapshot = vi.fn().mockResolvedValue(0);
  (service as any).dispatchDetectedEvent = dispatchDetectedEvent;
  (service as any).reconcileWarEndedPointsDiscrepancy = vi.fn().mockResolvedValue(undefined);
  (service as any).pointsGate = {
    evaluatePollerFetch: vi.fn().mockReturnValue({ allowed: false, fetchReason: "post_war_reconciliation" }),
  };
  (service as any).pointsSync = {
    resetWarStartPointsJob: vi.fn().mockResolvedValue(undefined),
    maybeRunWarStartPointsCheck: vi.fn().mockResolvedValue(undefined),
    getPreviousSyncNum: vi.fn().mockResolvedValue(null),
  };
  (service as any).currentSyncs = {
    markNeedsValidation: vi.fn().mockResolvedValue(undefined),
    getCurrentSyncForClan: vi.fn().mockResolvedValue(null),
  };
  if (raceBeforeCas) {
    const actualDelegate = db!.currentWar;
    (prisma as any).currentWar = {
      findFirst: (...args: any[]) => actualDelegate.findFirst(...args),
      findUnique: (...args: any[]) => actualDelegate.findUnique(...args),
      updateMany: async (args: any) => {
        if (args.data?.pendingEventType === "war_started") await raceBeforeCas();
        return actualDelegate.updateMany(args);
      },
    };
  }
  return service;
}

describe.skipIf(!integrationEnabled)("ended-war rollover against PostgreSQL", () => {
  afterAll(async () => {
    vi.restoreAllMocks();
    warStartupReconciliationGate.reset();
    if (db) await db.$disconnect();
  });

  it("rolls eight NULL-opponent rows through processSubscription and protects stale and repeated writes", async () => {
    assertTestDatabaseUrl(databaseUrl!);
    db = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
    await verifyDatabaseMarker(db);
    await resetDisposableDatabase(db, databaseUrl!, ["CurrentWar", "TrackedMessage"], databaseName);
    (prisma as any).$queryRaw = (...args: any[]) => db!.$queryRaw(...args);
    (prisma as any).currentWar = db.currentWar;
    (prisma as any).trackedMessage = db.trackedMessage;

    const guildIds = Array.from({ length: 8 }, (_, index) => `rollover-guild-${index + 1}`);
    warStartupReconciliationGate.arm();
    warStartupReconciliationGate.setWarPollTargets(guildIds.map((guildId) => ({ guildId, clanTag })));
    for (const [index, guildId] of guildIds.entries()) {
      await db.currentWar.create({
        data: {
          guildId,
          clanTag,
          channelId: `rollover-channel-${index + 1}`,
          warId: null,
          syncNumber: null,
          state: "notInWar",
          startTime: null,
          endTime: null,
          opponentTag: null,
          opponentName: "Legacy opponentless row",
          clanName: "Test Clan",
        },
      });
    }
    const beforeIds = await db.currentWar.findMany({
      where: { guildId: { in: guildIds }, clanTag },
      select: { guildId: true, warId: true, startTime: true, opponentTag: true, syncNumber: true },
      orderBy: { guildId: "asc" },
    });
    expect(beforeIds).toHaveLength(8);
    expect(beforeIds.every((row) => row.warId === null && row.startTime === null && row.opponentTag === null && row.syncNumber === null)).toBe(true);

    for (const [index, guildId] of guildIds.entries()) {
      const service = buildService(guildId, 8001 + index);
      await (service as any).processSubscription(guildId, clanTag, { previousSync: null, activeSync: null });
    }

    const rolledRows = await db.currentWar.findMany({
      where: { guildId: { in: guildIds }, clanTag },
      select: { guildId: true, warId: true, state: true, startTime: true, opponentTag: true, syncNumber: true },
      orderBy: { guildId: "asc" },
    });
    expect(rolledRows.map((row) => row.warId)).toEqual(Array.from({ length: 8 }, (_, index) => 8001 + index));
    expect(rolledRows.every((row) => row.state === "preparation" && row.opponentTag === newOpponentTag)).toBe(true);
    expect(guildIds.every((guildId) => eventDispatchesByGuild.get(guildId)?.mock.calls.length === 1)).toBe(true);
    expect(guildIds.every((guildId) => warStartupReconciliationGate.capture().isGuildWarReconciled(guildId))).toBe(true);

    const nowMs = Date.now();
    const syncEpochSeconds = Math.floor((nowMs - 5 * 60_000) / 1000);
    await db.trackedMessage.create({
      data: {
        guildId: guildIds[0]!,
        channelId: "rollover-checklist-channel",
        messageId: "rollover-sync-message",
        featureType: "SYNC_TIME_POST",
        status: "ACTIVE",
        referenceId: null,
        expiresAt: new Date(nowMs + 24 * 60 * 60_000),
        metadata: {
          syncTimeIso: new Date(syncEpochSeconds * 1000).toISOString(),
          syncEpochSeconds,
          roleId: "rollover-role",
          clans: [{ clanTag, clanName: "Test Clan", emojiInline: "⚔️" }],
        },
      },
    });
    const mailAndBasesPosts = vi.spyOn(fwaMatchChecklistAutoPostService, "postForSyncTrackedMessage")
      .mockResolvedValue({ posted: 1, skipped: 0, failed: 0 });
    vi.spyOn(fwaMatchChecklistAutoPostService, "postPreparationCountdownForSync")
      .mockResolvedValue({ posted: 0, skipped: 1, failed: 0 });
    const checklistCycle = await new FwaMatchChecklistAutoPostSchedulerService({ channels: { fetch: vi.fn() } } as any)
      .runCycle(nowMs);
    expect(checklistCycle).toMatchObject({ evaluated: 1, due: 2, posted: 2, failed: 0 });
    expect(mailAndBasesPosts.mock.calls.map(([input]) => input.viewType)).toEqual(["Mail", "Bases"]);

    const staleGuild = "rollover-stale-guild";
    await db.currentWar.create({
      data: {
        guildId: staleGuild,
        clanTag,
        channelId: "rollover-stale-channel",
        warId: null,
        syncNumber: null,
        state: "notInWar",
        startTime: null,
        endTime: newStart,
        opponentTag: null,
        clanName: "Test Clan",
      },
    });
    const staleRevision = new Date(Date.now() + 60_000);
    const staleService = buildService(staleGuild, 8100, async () => {
      await db!.currentWar.update({
        where: { clanTag_guildId: { clanTag, guildId: staleGuild } },
        data: { updatedAt: staleRevision },
      });
    });
    await (staleService as any).processSubscription(staleGuild, clanTag, { previousSync: null, activeSync: null });
    const staleRow = await db.currentWar.findUnique({
      where: { clanTag_guildId: { clanTag, guildId: staleGuild } },
    });
    expect(staleRow).toMatchObject({ warId: null, state: "notInWar", startTime: null, opponentTag: null, updatedAt: staleRevision });

    const duplicateGuild = guildIds[0]!;
    const duplicateService = buildService(duplicateGuild, 8001);
    await (duplicateService as any).processSubscription(duplicateGuild, clanTag, { previousSync: null, activeSync: null });
    const duplicateRow = await db.currentWar.findUnique({
      where: { clanTag_guildId: { clanTag, guildId: duplicateGuild } },
    });
    expect(duplicateRow).toMatchObject({ warId: 8001, state: "preparation", opponentTag: newOpponentTag });
    expect(eventDispatchesByGuild.get(duplicateGuild)).not.toHaveBeenCalled();
  }, 30_000);
});
