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
import { TrackedMessageService, trackedMessageService } from "../src/services/TrackedMessageService";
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
    const unnumberedGuildId = "catchup-unnumbered-guild";
    const unnumberedRootId = "catchup-unnumbered-root";
    const unnumberedSyncTime = new Date(Math.floor((nowMs - 20 * 60_000) / 1000) * 1000);
    const competingGuildId = "catchup-competing-schedule-guild";
    const terminalGuildId = "catchup-terminal-schedule-guild";
    const partialGuildId = "catchup-partial-war-guild";
    const reusedGuildId = "catchup-reused-war-id-guild";
    const mismatchGuildId = "catchup-mismatched-cycle-guild";
    const crossGuildId = "catchup-cross-guild-evidence-guild";

    /** Purpose: seed one expired tracked root and its canonical scheduled sync-cycle identity. */
    async function seedScheduleAndCycle(
      targetGuildId: string,
      messageId: string,
      cycleNumber: number,
      at: Date,
      cycleCount = 1,
      participantTags = [clanTag],
    ): Promise<string> {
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
      return schedule.id;
    }

    /** Purpose: build one fully identified preparation row with optional conflicting evidence. */
    function makePreparationWar(
      targetGuildId: string,
      targetClanTag: string,
      warId: number,
      prepStartTime: Date,
      overrides: Record<string, unknown> = {},
    ): any {
      return {
        guildId: targetGuildId,
        clanTag: targetClanTag,
        channelId: `prep-channel-${targetGuildId}-${targetClanTag}`,
        warId,
        state: "preparation",
        syncNumber: null,
        syncNum: null,
        matchType: null,
        prepStartTime,
        startTime: new Date(prepStartTime.getTime() + 23 * 60 * 60_000),
        opponentTag: "#QQQQ",
        ...overrides,
      };
    }

    await seedScheduleAndCycle(guildId, olderRootId, 41, previousSyncTime, 1, currentClanTags);
    await seedScheduleAndCycle(guildId, currentRootId, 42, syncTime, 1, currentClanTags);
    await seedScheduleAndCycle(unrelatedGuildId, "catchup-unrelated-root", 42, syncTime);
    await seedScheduleAndCycle(ambiguousGuildId, "catchup-ambiguous-root", 43, syncTime, 2);
    const staleSyncTime = new Date(nowMs - 49 * 60 * 60_000);
    await seedScheduleAndCycle(staleGuildId, "catchup-stale-root", 44, staleSyncTime);
    await seedScheduleAndCycle(supersededGuildId, "catchup-superseded-root", 45, syncTime);
    await seedScheduleAndCycle(unnumberedGuildId, unnumberedRootId, 46, unnumberedSyncTime, 0, currentClanTags);
    const competingTime = new Date(nowMs - 30 * 60_000);
    await seedScheduleAndCycle(competingGuildId, "catchup-competing-root", 47, competingTime, 0);
    await db.scheduledSyncPost.create({
      data: {
        guildId: competingGuildId,
        channelId: "sync-channel-competing-later",
        createdByUserId: "system",
        roleId: "catchup-role",
        syncTime: new Date(competingTime.getTime() + 10 * 60_000),
        publishAt: new Date(competingTime.getTime() + 10 * 60_000),
      },
    });
    const terminalTime = new Date(nowMs - 25 * 60_000);
    const terminalScheduleId = await seedScheduleAndCycle(terminalGuildId, "catchup-terminal-root", 48, terminalTime, 0);
    await db.scheduledSyncPost.update({ where: { id: terminalScheduleId }, data: { status: "CANCELLED" } });
    const partialTime = new Date(nowMs - 25 * 60_000);
    await seedScheduleAndCycle(partialGuildId, "catchup-partial-root", 49, partialTime, 0);
    const reusedTime = new Date(nowMs - 25 * 60_000);
    await seedScheduleAndCycle(reusedGuildId, "catchup-reused-root", 50, reusedTime, 0, ["#PYPY", "#PYPQ"]);
    const mismatchTime = new Date(nowMs - 25 * 60_000);
    await seedScheduleAndCycle(mismatchGuildId, "catchup-mismatch-root", 51, mismatchTime, 1);
    const crossGuildTime = new Date(nowMs - 25 * 60_000);
    await seedScheduleAndCycle(crossGuildId, "catchup-cross-root", 52, crossGuildTime, 0);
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
        ...currentClanTags.map((participantTag, index) => {
          const prepStartTime = new Date(unnumberedSyncTime.getTime() + [36_000, 72_000, 120_000, 240_000, 360_000, 480_000, 720_000, 1_016_000][index]!);
          return makePreparationWar(unnumberedGuildId, participantTag, 9201 + index, prepStartTime);
        }),
        makePreparationWar(competingGuildId, clanTag, 9301, new Date(competingTime.getTime() + 12 * 60_000)),
        makePreparationWar(terminalGuildId, clanTag, 9302, new Date(terminalTime.getTime() + 2 * 60_000)),
        makePreparationWar(partialGuildId, clanTag, 9303, new Date(partialTime.getTime() + 2 * 60_000), { opponentTag: null }),
        makePreparationWar(reusedGuildId, "#PYPY", 9304, new Date(reusedTime.getTime() + 2 * 60_000)),
        makePreparationWar(reusedGuildId, "#PYPQ", 9304, new Date(reusedTime.getTime() + 3 * 60_000)),
        makePreparationWar(mismatchGuildId, clanTag, 9305, new Date(mismatchTime.getTime() + 2 * 60_000), { syncNumber: 52 }),
        makePreparationWar("catchup-cross-source-guild", clanTag, 9306, new Date(crossGuildTime.getTime() + 2 * 60_000)),
      ],
    });
    const currentWarRows = await db.currentWar.findMany({
      where: { guildId, clanTag: { in: currentClanTags } },
      orderBy: { warId: "asc" },
      select: { warId: true, syncNumber: true, state: true, startTime: true, opponentTag: true },
    });
    expect(currentWarRows.map((war) => war.warId)).toEqual(currentClanTags.map((_, index) => 9102 + index));
    expect(currentWarRows.every((war) => war.syncNumber === 42 && war.state === "preparation" && war.startTime && war.opponentTag)).toBe(true);
    const unnumberedRows = await db.currentWar.findMany({
      where: { guildId: unnumberedGuildId, clanTag: { in: currentClanTags } },
      orderBy: { warId: "asc" },
      select: { warId: true, syncNumber: true, syncNum: true, matchType: true, state: true, prepStartTime: true, startTime: true, opponentTag: true },
    });
    expect(unnumberedRows.map((war) => war.warId)).toEqual(currentClanTags.map((_, index) => 9201 + index));
    expect(unnumberedRows.every((war) => war.syncNumber === null && war.syncNum === null && war.matchType === null && war.state === "preparation" && war.prepStartTime && war.startTime && war.opponentTag)).toBe(true);
    expect(unnumberedRows[0]!.prepStartTime!.getTime() - unnumberedSyncTime.getTime()).toBe(36_000);
    expect(unnumberedRows.at(-1)!.prepStartTime!.getTime() - unnumberedSyncTime.getTime()).toBe(1_016_000);
    const unnumberedSchedule = await db.scheduledSyncPost.findFirst({
      where: { guildId: unnumberedGuildId, syncTime: unnumberedSyncTime },
      select: { status: true, publishedMessageId: true },
    });
    expect(unnumberedSchedule).toEqual({ status: "PENDING", publishedMessageId: null });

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
      ...currentClanTags.map((participantTag) => ({ guildId: unnumberedGuildId, clanTag: participantTag })),
      { guildId: competingGuildId, clanTag },
      { guildId: terminalGuildId, clanTag },
      { guildId: partialGuildId, clanTag },
      { guildId: reusedGuildId, clanTag: "#PYPY" },
      { guildId: reusedGuildId, clanTag: "#PYPQ" },
      { guildId: mismatchGuildId, clanTag },
      { guildId: crossGuildId, clanTag },
    ], nowMs);
    const beforeReconcile = await scheduler.runCycle(nowMs);
    expect(beforeReconcile.posted).toBe(0);
    expect(publicationSpy).not.toHaveBeenCalled();

    for (const participantTag of currentClanTags) {
      warStartupReconciliationGate.markWarReconciled(guildId, participantTag, nowMs);
      warStartupReconciliationGate.markWarReconciled(unnumberedGuildId, participantTag, nowMs);
    }
    for (const [targetGuildId, targetClanTag] of [
      [competingGuildId, clanTag],
      [terminalGuildId, clanTag],
      [partialGuildId, clanTag],
      [reusedGuildId, "#PYPY"],
      [reusedGuildId, "#PYPQ"],
      [mismatchGuildId, clanTag],
      [crossGuildId, clanTag],
    ]) warStartupReconciliationGate.markWarReconciled(targetGuildId!, targetClanTag!, nowMs);
    const recovered = await scheduler.runCycle(nowMs);
    expect(recovered).toMatchObject({ evaluated: 2, due: 4, posted: 3, skipped: 1, failed: 0 });
    expect([...candidates]).toEqual([
      `${guildId}:${currentRootId}:Mail`,
      `${guildId}:${currentRootId}:Bases`,
      `${unnumberedGuildId}:${unnumberedRootId}:Mail`,
      `${unnumberedGuildId}:${unnumberedRootId}:Bases`,
    ]);
    expect(candidates.has(`${guildId}:${olderRootId}:Mail`)).toBe(false);
    expect(candidates.has(`${unrelatedGuildId}:catchup-unrelated-root:Mail`)).toBe(false);
    expect(candidates.has(`${ambiguousGuildId}:catchup-ambiguous-root:Mail`)).toBe(false);
    expect(candidates.has(`${staleGuildId}:catchup-stale-root:Mail`)).toBe(false);
    expect(candidates.has(`${supersededGuildId}:catchup-superseded-root:Mail`)).toBe(false);
    expect(await db.syncCycle.count({ where: { guildId: unnumberedGuildId } })).toBe(0);

    const repeated = await scheduler.runCycle(nowMs);
    expect(repeated).toMatchObject({ posted: 0, due: 4, skipped: 4, failed: 0 });
    expect(await db.trackedMessageClaim.count({ where: { trackedMessageId: priorMailClaim.sourceTrackedMessageId! } })).toBe(2);
    expect(await db.trackedMessage.count({ where: { guildId, referenceId: currentRootId, featureType: "FWA_MATCH_CHECKLIST" } })).toBe(2);
    expect(await db.trackedMessageClaim.count({ where: { trackedMessageId: (await db.trackedMessage.findUnique({ where: { messageId: unnumberedRootId }, select: { id: true } }))!.id } })).toBe(2);
    expect(await db.syncCycle.count({ where: { guildId: unnumberedGuildId } })).toBe(0);
  }, 30_000);

  it("reclaims a completed Bases checklist across persisted cadence slots and stops at its safety cutoff", async () => {
    assertDisposableDatabaseUrl(databaseUrl!, databaseName);
    db ??= new PrismaClient({ datasources: { db: { url: databaseUrl } } });
    await verifyDatabaseMarker(db);
    await resetDisposableDatabase(db, databaseUrl!, ["TrackedMessage"], databaseName);
    Object.assign(prisma as any, { trackedMessage: db.trackedMessage });

    const nowMs = Date.parse("2026-12-27T01:00:00.000Z");
    const intervalMs = 15 * 60 * 1000;
    const safetyCutoffAtMs = nowMs + intervalMs * 2;
    await db.trackedMessage.create({
      data: {
        guildId: "bases-refresh-retry-guild",
        channelId: "bases-refresh-retry-channel",
        messageId: "bases-refresh-retry-message",
        featureType: "FWA_MATCH_CHECKLIST",
        status: "ACTIVE",
        referenceId: "bases-refresh-retry-sync",
        expiresAt: new Date(nowMs + 48 * 60 * 60 * 1000),
        metadata: {
          kind: "bases_checklist",
          createdByUserId: "system",
          createdAtIso: new Date(nowMs - 60 * 60 * 1000).toISOString(),
          autoRefreshLastAttemptAtIso: new Date(nowMs - 30 * 60 * 1000).toISOString(),
          autoRefreshCompletedAtIso: new Date(nowMs - 15 * 60 * 1000).toISOString(),
          rows: [{
            clanTag: "#PYPY",
            compactCopyLine: "RR | ✅ Bases checked and all good",
            matchType: "FWA",
            outcome: "WIN",
            basesStatus: "all_good",
            rosterDigest: "persisted-roster-digest",
          }],
        },
      },
    });

    const serviceAfterRestart = new TrackedMessageService();
    const first = await serviceAfterRestart.claimFwaMatchChecklistAutoRefresh({
      messageId: "bases-refresh-retry-message",
      nowMs,
      safetyCutoffAtMs,
      intervalMs,
    });
    expect(first).toMatchObject({ claimed: true, reason: "claimed" });
    expect(first.metadata?.autoRefreshCompletedAtIso).toBeNull();

    const duplicate = await new TrackedMessageService().claimFwaMatchChecklistAutoRefresh({
      messageId: "bases-refresh-retry-message",
      nowMs,
      safetyCutoffAtMs,
      intervalMs,
    });
    expect(duplicate).toMatchObject({ claimed: false, reason: "not_due" });

    const nextCadence = await new TrackedMessageService().claimFwaMatchChecklistAutoRefresh({
      messageId: "bases-refresh-retry-message",
      nowMs: nowMs + intervalMs,
      safetyCutoffAtMs,
      intervalMs,
    });
    expect(nextCadence).toMatchObject({ claimed: true, reason: "claimed" });
    await expect(new TrackedMessageService().finalizeFwaMatchChecklistAutoRefresh({
      messageId: "bases-refresh-retry-message",
      claimToken: nextCadence.claimToken!,
      expectedTrackedClanTags: ["#PYPY"],
      completedAtIso: new Date(nowMs + intervalMs).toISOString(),
    })).resolves.toBe(true);

    const atSafetyCutoff = await new TrackedMessageService().claimFwaMatchChecklistAutoRefresh({
      messageId: "bases-refresh-retry-message",
      nowMs: safetyCutoffAtMs,
      safetyCutoffAtMs,
      intervalMs,
    });
    expect(atSafetyCutoff).toMatchObject({ claimed: false, reason: "stopped" });
    const afterSafetyCutoff = await new TrackedMessageService().claimFwaMatchChecklistAutoRefresh({
      messageId: "bases-refresh-retry-message",
      nowMs: safetyCutoffAtMs + intervalMs,
      safetyCutoffAtMs,
      intervalMs,
    });
    expect(afterSafetyCutoff).toMatchObject({ claimed: false, reason: "stopped" });
  }, 30_000);
});
