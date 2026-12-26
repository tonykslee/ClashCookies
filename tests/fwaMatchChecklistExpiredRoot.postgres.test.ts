import { afterAll, describe, expect, it, vi } from "vitest";

vi.mock("../src/services/CoCService", () => ({ CoCService: vi.fn().mockImplementation(() => ({})) }));

import { PrismaClient } from "@prisma/client";
import { prisma } from "../src/prisma";
import {
  assertDisposableDatabaseUrl,
  DISPOSABLE_DATABASE_MARKER,
  resetDisposableDatabase,
} from "./helpers/disposableDatabase";
import { FwaMatchChecklistAutoPostSchedulerService } from "../src/services/fwa/matchChecklistAutoPostSchedulerService";
import { fwaMatchChecklistAutoPostService } from "../src/services/fwa/matchChecklistAutoPostService";
import { trackedMessageService } from "../src/services/TrackedMessageService";
import { warStartupReconciliationGate } from "../src/services/WarStartupReconciliationGate";

const databaseUrl = process.env.FWA_CHECKLIST_CATCHUP_PG_TEST_URL;
const databaseName = "fwa_checklist_catchup_test";
let db: PrismaClient | null = null;

/** Purpose: verify the integration test cannot truncate a non-disposable database. */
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
  ) throw new Error("Checklist catch-up test requires its marked disposable database.");
}

describe.skipIf(!databaseUrl)("expired FWA checklist sync-root catch-up against PostgreSQL", () => {
  afterAll(async () => {
    vi.restoreAllMocks();
    warStartupReconciliationGate.reset();
    if (db) await db.$disconnect();
  });

  it("recovers only the reconciled current cycle and preserves existing publication claims", async () => {
    assertDisposableDatabaseUrl(databaseUrl!, databaseName);
    db = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
    await verifyDatabaseMarker(db);
    await resetDisposableDatabase(
      db,
      databaseUrl!,
      ["TrackedMessage", "ScheduledSyncPost", "SyncCycle", "CurrentWar"],
      databaseName,
    );
    Object.assign(prisma as any, {
      trackedMessage: db.trackedMessage,
      trackedMessageClaim: db.trackedMessageClaim,
      scheduledSyncPost: db.scheduledSyncPost,
      syncCycle: db.syncCycle,
      currentWar: db.currentWar,
    });

    const nowMs = Date.now();
    const syncTime = new Date(Math.floor((nowMs - 5 * 60_000) / 1000) * 1000);
    const previousSyncTime = new Date(syncTime.getTime() - 7 * 24 * 60 * 60_000);
    const clanTag = "#PYPY";
    const currentClanTags = ["#PYPY", "#PYPQ", "#PYPR", "#PYPS", "#PYPT", "#PYPU", "#PYPV", "#PYPW"];
    const guildId = "catchup-current-guild";
    const olderRootId = "catchup-old-sync-root";
    const currentRootId = "catchup-current-sync-root";
    const unrelatedGuildId = "catchup-unrelated-guild";
    const ambiguousGuildId = "catchup-ambiguous-guild";
    const staleGuildId = "catchup-expired-war-guild";
    const supersededGuildId = "catchup-superseded-guild";

    /** Purpose: seed one expired tracked root and its canonical scheduled sync-cycle identity. */
    async function seedScheduleAndCycle(
      targetGuildId: string,
      messageId: string,
      cycleNumber: number,
      at: Date,
      cycleCount = 1,
      participantTags = [clanTag],
    ): Promise<void> {
      const schedule = await db!.scheduledSyncPost.create({
        data: {
          guildId: targetGuildId,
          channelId: `sync-channel-${targetGuildId}`,
          createdByUserId: "system",
          roleId: "catchup-role",
          syncTime: at,
          publishAt: at,
        },
      });
      for (let index = 0; index < cycleCount; index += 1) {
        await db!.syncCycle.create({
          data: {
            guildId: targetGuildId,
            syncNumber: cycleNumber + index,
            syncTime: new Date(at.getTime() + index),
            scheduledSyncPostId: schedule.id,
            resolvedAt: at,
            resolutionSource: "ACTIVE_WAR_CONFIRMED",
          },
        });
      }
      await db!.trackedMessage.create({
        data: {
          guildId: targetGuildId,
          channelId: `sync-channel-${targetGuildId}`,
          messageId,
          featureType: "SYNC_TIME_POST",
          status: "EXPIRED",
          expiresAt: new Date(nowMs - 60_000),
          createdAt: new Date(at.getTime() + 30_000),
          metadata: {
            syncTimeIso: at.toISOString(),
            syncEpochSeconds: Math.floor(at.getTime() / 1000),
            roleId: "catchup-role",
            clans: participantTags.map((participantTag) => ({
              clanTag: participantTag,
              clanName: "Test Clan",
              emojiInline: "⚔️",
            })),
          },
        },
      });
    }

    await seedScheduleAndCycle(guildId, olderRootId, 41, previousSyncTime, 1, currentClanTags);
    await seedScheduleAndCycle(guildId, currentRootId, 42, syncTime, 1, currentClanTags);
    await seedScheduleAndCycle(unrelatedGuildId, "catchup-unrelated-root", 42, syncTime);
    await seedScheduleAndCycle(ambiguousGuildId, "catchup-ambiguous-root", 43, syncTime, 2);
    const staleSyncTime = new Date(nowMs - 49 * 60 * 60_000);
    await seedScheduleAndCycle(staleGuildId, "catchup-stale-root", 44, staleSyncTime);
    await seedScheduleAndCycle(supersededGuildId, "catchup-superseded-root", 45, syncTime);
    await db.trackedMessage.create({
      data: {
        guildId: supersededGuildId,
        channelId: "sync-channel-superseded",
        messageId: "catchup-newer-deleted-root",
        featureType: "SYNC_TIME_POST",
        status: "DELETED",
        expiresAt: new Date(nowMs - 60_000),
        createdAt: new Date(nowMs - 2 * 60_000),
        metadata: {
          syncTimeIso: syncTime.toISOString(),
          syncEpochSeconds: Math.floor(syncTime.getTime() / 1000),
          roleId: "catchup-role",
          clans: [{ clanTag, clanName: "Test Clan", emojiInline: "⚔️" }],
        },
      },
    });

    await db.currentWar.createMany({
      data: [
        ...currentClanTags.map((participantTag, index) => ({
          guildId,
          clanTag: participantTag,
          channelId: `current-war-channel-${index}`,
          warId: 9102 + index,
          syncNumber: 42,
          state: "preparation",
          startTime: new Date(syncTime.getTime() + 23 * 60 * 60_000),
          opponentTag: "#QQQQ",
        })),
        {
          guildId: "catchup-other-war-guild",
          clanTag,
          channelId: "other-war-channel",
          warId: 9102,
          syncNumber: 42,
          state: "preparation",
          startTime: new Date(syncTime.getTime() + 23 * 60 * 60_000),
          opponentTag: "#QQQQ",
        },
        {
          guildId: ambiguousGuildId,
          clanTag,
          channelId: "ambiguous-war-channel",
          warId: 9103,
          syncNumber: 43,
          state: "preparation",
          startTime: new Date(syncTime.getTime() + 23 * 60 * 60_000),
          opponentTag: "#QQQQ",
        },
        {
          guildId: staleGuildId,
          clanTag,
          channelId: "expired-war-channel",
          warId: 9104,
          syncNumber: 44,
          state: "preparation",
          startTime: new Date(staleSyncTime.getTime() + 23 * 60 * 60_000),
          opponentTag: "#QQQQ",
        },
        {
          guildId: supersededGuildId,
          clanTag,
          channelId: "superseded-war-channel",
          warId: 9105,
          syncNumber: 45,
          state: "preparation",
          startTime: new Date(syncTime.getTime() + 23 * 60 * 60_000),
          opponentTag: "#QQQQ",
        },
      ],
    });
    const currentWarRows = await db.currentWar.findMany({
      where: { guildId, clanTag: { in: currentClanTags } },
      orderBy: { warId: "asc" },
      select: { warId: true, syncNumber: true, state: true, startTime: true, opponentTag: true },
    });
    expect(currentWarRows.map((war) => war.warId)).toEqual(currentClanTags.map((_, index) => 9102 + index));
    expect(currentWarRows.every((war) => war.syncNumber === 42 && war.state === "preparation" && war.startTime && war.opponentTag)).toBe(true);

    const priorMailClaim = await trackedMessageService.claimFwaMatchChecklistPublication({
      guildId,
      syncMessageId: currentRootId,
      viewType: "Mail",
    });
    expect(priorMailClaim.claimed).toBe(true);
    await db.trackedMessage.create({
      data: {
        guildId,
        channelId: "checklist-channel",
        messageId: "existing-mail-checklist",
        featureType: "FWA_MATCH_CHECKLIST",
        status: "ACTIVE",
        referenceId: currentRootId,
        expiresAt: new Date(syncTime.getTime() + 48 * 60 * 60_000),
        metadata: { kind: "mail_checklist", rows: [] },
      },
    });

    const candidates = new Set<string>();
    const publicationSpy = vi.spyOn(fwaMatchChecklistAutoPostService, "postForSyncTrackedMessage")
      .mockImplementation(async ({ tracked, viewType }) => {
        candidates.add(`${tracked.guildId}:${tracked.messageId}:${viewType}`);
        const claim = await trackedMessageService.claimFwaMatchChecklistPublication({
          guildId: tracked.guildId,
          syncMessageId: tracked.messageId,
          viewType,
        });
        if (!claim.claimed) return { posted: 0, skipped: 1, failed: 0 };
        await db!.trackedMessage.create({
          data: {
            guildId: tracked.guildId,
            channelId: "checklist-channel",
            messageId: `published-${tracked.guildId}-${viewType}`,
            featureType: "FWA_MATCH_CHECKLIST",
            status: "ACTIVE",
            referenceId: tracked.messageId,
            expiresAt: tracked.fallbackExpiresAt,
            metadata: { kind: viewType === "Mail" ? "mail_checklist" : "bases_checklist", rows: [] },
          },
        });
        return { posted: 1, skipped: 0, failed: 0 };
      });
    vi.spyOn(trackedMessageService, "findCurrentFwaMatchChecklistAutoRefreshTargets").mockResolvedValue([]);
    warStartupReconciliationGate.arm(nowMs);
    const scheduler = new FwaMatchChecklistAutoPostSchedulerService({ channels: { fetch: vi.fn() } } as any);
    warStartupReconciliationGate.setWarPollTargets([
      ...currentClanTags.map((participantTag) => ({ guildId, clanTag: participantTag })),
      { guildId: unrelatedGuildId, clanTag },
      { guildId: ambiguousGuildId, clanTag },
      { guildId: staleGuildId, clanTag },
      { guildId: supersededGuildId, clanTag },
    ], nowMs);
    const beforeReconcile = await scheduler.runCycle(nowMs);
    expect(beforeReconcile.posted).toBe(0);
    expect(publicationSpy).not.toHaveBeenCalled();

    for (const participantTag of currentClanTags) {
      warStartupReconciliationGate.markWarReconciled(guildId, participantTag, nowMs);
    }
    const recovered = await scheduler.runCycle(nowMs);
    expect(recovered).toMatchObject({ evaluated: 1, due: 2, posted: 1, skipped: 1, failed: 0 });
    expect([...candidates]).toEqual([
      `${guildId}:${currentRootId}:Mail`,
      `${guildId}:${currentRootId}:Bases`,
    ]);
    expect(candidates.has(`${guildId}:${olderRootId}:Mail`)).toBe(false);
    expect(candidates.has(`${unrelatedGuildId}:catchup-unrelated-root:Mail`)).toBe(false);
    expect(candidates.has(`${ambiguousGuildId}:catchup-ambiguous-root:Mail`)).toBe(false);
    expect(candidates.has(`${staleGuildId}:catchup-stale-root:Mail`)).toBe(false);
    expect(candidates.has(`${supersededGuildId}:catchup-superseded-root:Mail`)).toBe(false);

    const repeated = await scheduler.runCycle(nowMs);
    expect(repeated).toMatchObject({ posted: 0, due: 2, skipped: 2, failed: 0 });
    expect(await db.trackedMessageClaim.count({ where: { trackedMessageId: priorMailClaim.sourceTrackedMessageId! } })).toBe(2);
    expect(await db.trackedMessage.count({ where: { guildId, referenceId: currentRootId, featureType: "FWA_MATCH_CHECKLIST" } })).toBe(2);
  }, 30_000);
});
