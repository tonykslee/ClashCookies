import { PrismaClient } from "@prisma/client";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { assertDisposableDatabaseUrl, resetDisposableDatabase } from "./helpers/disposableDatabase";
import {
  persistFwaChecklistMetadataUnderBaseSwapLock,
  TrackedMessageService,
  TRACKED_MESSAGE_STATUS,
} from "../src/services/TrackedMessageService";

/** Uses two independent PostgreSQL clients; skipped unless pointed at a marked loopback disposable DB. */
const databaseUrl = process.env.BASE_SWAP_TRACKED_PG_TEST_URL;
if (databaseUrl) {
  assertDisposableDatabaseUrl(databaseUrl, "base_swap_tracking_test");
  process.env.DATABASE_URL = databaseUrl;
}

const GUILD = "base-swap-concurrency-pg-test";
const CLAN = "#PYPY";
const clientA = new PrismaClient(databaseUrl ? { datasources: { db: { url: databaseUrl } } } : undefined);
const clientB = new PrismaClient(databaseUrl ? { datasources: { db: { url: databaseUrl } } } : undefined);
const serviceA = new TrackedMessageService(clientA as any);
const serviceB = new TrackedMessageService(clientB as any);
const expiresAt = new Date("2030-01-01T00:00:00.000Z");

const metadata = (renderVariant?: "single" | "split_part_1" | "split_part_2") => ({
  clanKind: "FWA" as const,
  clanName: "Alpha",
  createdByUserId: "pg-test-user",
  createdAtIso: "2026-06-13T18:00:00.000Z",
  syncMessageId: "pg-test-sync",
  warId: "pg-test-war",
  warStartTimeIso: "2026-06-13T18:00:00.000Z",
  opponentTag: "#OPP1",
  entries: [],
  ...(renderVariant ? { renderVariant } : {}),
  swapReminder: false,
});

const publish = (
  service: TrackedMessageService,
  messages: Array<{ messageId: string; renderVariant?: "single" | "split_part_1" | "split_part_2" }>,
) => service.createFwaBaseSwapTrackedMessages({
  guildId: GUILD,
  clanTag: CLAN,
  expiresAt,
  syncMessageId: "pg-test-sync",
  messages: messages.map(({ messageId, renderVariant }) => ({
    channelId: "base-swap-channel",
    messageId,
    metadata: metadata(renderVariant),
  })),
});

describe.skipIf(!databaseUrl)("FWA base-swap publication serialization on PostgreSQL", () => {
  beforeEach(async () => {
    await resetDisposableDatabase(clientA, databaseUrl!, ["TrackedMessage"], "base_swap_tracking_test");
  });
  afterAll(async () => {
    await clientA.$disconnect();
    await clientB.$disconnect();
  });

  it("negative control: two unguarded transactions can both publish an active primary", async () => {
    let readers = 0;
    let releaseReaders!: () => void;
    const bothRead = new Promise<void>((resolve) => { releaseReaders = resolve; });
    const unsafePublish = (client: PrismaClient, messageId: string) => client.$transaction(async (tx) => {
      const existingRows = await tx.trackedMessage.findMany({
        where: {
          guildId: GUILD,
          clanTag: CLAN,
          featureType: "FWA_BASE_SWAP",
          status: { in: ["ACTIVE", "COMPLETED"] },
        },
        select: { messageId: true, metadata: true, status: true, expiresAt: true },
      });
      expect(existingRows).toHaveLength(0);
      readers += 1;
      if (readers === 2) releaseReaders();
      await bothRead;
      await tx.trackedMessage.upsert({
        where: { messageId },
        update: {
          guildId: GUILD,
          channelId: "base-swap-channel",
          featureType: "FWA_BASE_SWAP",
          status: "ACTIVE",
          referenceId: null,
          clanTag: CLAN,
          expiresAt,
          metadata: metadata(),
        },
        create: {
          guildId: GUILD,
          channelId: "base-swap-channel",
          messageId,
          featureType: "FWA_BASE_SWAP",
          status: "ACTIVE",
          referenceId: null,
          clanTag: CLAN,
          expiresAt,
          metadata: metadata(),
        },
      });
    });

    await Promise.all([
      unsafePublish(clientA, "300000000000000301"),
      unsafePublish(clientB, "300000000000000302"),
    ]);
    const activeRows = await clientA.trackedMessage.findMany({
      where: { guildId: GUILD, clanTag: CLAN, status: TRACKED_MESSAGE_STATUS.ACTIVE },
      select: { messageId: true },
    });
    expect(activeRows).toHaveLength(2);
  });

  it("keeps only the newest publication active across concurrent clients and split parts", async () => {
    // The older publication intentionally omits renderVariant to cover the supported legacy single-post shape.
    await Promise.all([
      publish(serviceA, [{ messageId: "200000000000000101" }]),
      publish(serviceB, [
        { messageId: "200000000000000202", renderVariant: "split_part_1" },
        { messageId: "200000000000000203", renderVariant: "split_part_2" },
      ]),
    ]);

    const rows = await clientA.trackedMessage.findMany({
      where: { guildId: GUILD, clanTag: CLAN },
      orderBy: { messageId: "asc" },
      select: { messageId: true, status: true },
    });
    expect(rows).toEqual([
      { messageId: "200000000000000101", status: TRACKED_MESSAGE_STATUS.REPLACED },
      { messageId: "200000000000000202", status: TRACKED_MESSAGE_STATUS.ACTIVE },
      { messageId: "200000000000000203", status: TRACKED_MESSAGE_STATUS.ACTIVE },
    ]);
  });

  it("rejects the first checklist CAS when current war and primary change behind the guild/clan lock", async () => {
    const checklistId = "base-swap-checklist-cas-row";
    const oldStart = new Date("2026-06-13T18:00:00.000Z");
    const newStart = new Date("2026-06-14T18:00:00.000Z");
    const originalMetadata = {
      kind: "bases_checklist",
      rows: [{
        clanTag: CLAN,
        compactCopyLine: "Alpha",
        warId: 301,
        warStartTimeIso: oldStart.toISOString(),
        opponentTag: "#OPP1",
      }],
    };
    await clientA.currentWar.create({
      data: {
        guildId: GUILD,
        clanTag: CLAN,
        channelId: "base-swap-channel",
        warId: 301,
        matchType: "FWA",
        state: "preparation",
        startTime: oldStart,
        opponentTag: "#OPP1",
      },
    });
    await clientA.trackedMessage.create({
      data: {
        id: checklistId,
        guildId: GUILD,
        channelId: "checklist-channel",
        messageId: "300000000000000400",
        featureType: "FWA_MATCH_CHECKLIST",
        status: TRACKED_MESSAGE_STATUS.ACTIVE,
        referenceId: "pg-test-sync",
        clanTag: CLAN,
        expiresAt,
        metadata: originalMetadata,
      },
    });
    await publish(serviceA, [{ messageId: "200000000000000401" }]);

    let blockedCas: Promise<{ persisted: { count: number }; sourceChanged: boolean }> | null = null;
    await clientB.$transaction(async (tx) => {
      const scopeKey = `fwa-base-swap:${GUILD}:${CLAN}`;
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${scopeKey}, 0))`;

      blockedCas = persistFwaChecklistMetadataUnderBaseSwapLock({
        database: clientA,
        guildId: GUILD,
        clanTag: CLAN,
        updateArgs: {
          where: {
            id: checklistId,
            status: TRACKED_MESSAGE_STATUS.ACTIVE,
            metadata: { equals: originalMetadata },
          },
          data: {
            metadata: {
              ...originalMetadata,
              rows: [{ ...originalMetadata.rows[0], baseSwapJumpUrl: "https://discord.test/old-primary" }],
            },
          },
        },
        validateCurrentSource: async (checkTx) => {
          const currentWar = await checkTx.currentWar.findUnique({
            where: { clanTag_guildId: { guildId: GUILD, clanTag: CLAN } },
            select: { warId: true, startTime: true, opponentTag: true, state: true, matchType: true },
          });
          const currentPrimary = await serviceA.findLatestActiveFwaBaseSwapTrackedMessageForClan({
            database: checkTx,
            guildId: GUILD,
            clanTag: CLAN,
            syncMessageId: "pg-test-sync",
            clanKind: "FWA",
            currentWar: {
              warId: 301,
              startTime: oldStart,
              opponentTag: "#OPP1",
              prepStartTime: null,
              endTime: null,
            },
          });
          return currentWar?.warId === 301 && currentPrimary?.messageId === "200000000000000401";
        },
      });

      // The checklist operation is queued behind this transaction's lock. Make both
      // source identities stale before allowing its transaction to validate and CAS.
      await tx.currentWar.update({
        where: { clanTag_guildId: { guildId: GUILD, clanTag: CLAN } },
        data: { warId: 302, startTime: newStart, opponentTag: "#OPP2" },
      });
      await tx.trackedMessage.create({
        data: {
          guildId: GUILD,
          channelId: "base-swap-channel",
          messageId: "200000000000000402",
          featureType: "FWA_BASE_SWAP",
          status: TRACKED_MESSAGE_STATUS.ACTIVE,
          referenceId: "pg-test-sync",
          clanTag: CLAN,
          expiresAt,
          metadata: metadata("single"),
        },
      });
    });

    const result = await blockedCas!;
    const checklist = await clientB.trackedMessage.findUniqueOrThrow({ where: { id: checklistId } });
    expect(result).toEqual({ persisted: { count: 0 }, sourceChanged: true });
    expect(checklist.metadata).toEqual(originalMetadata);
  });
});
