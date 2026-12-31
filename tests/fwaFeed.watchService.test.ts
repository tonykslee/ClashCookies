import { beforeEach, describe, expect, it, vi } from "vitest";

const prismaMock = vi.hoisted(() => ({
  trackedClan: {
    findMany: vi.fn(),
  },
  trackedMessage: {
    findMany: vi.fn(),
  },
  fwaClanWarsWatchState: {
    findMany: vi.fn(),
    upsert: vi.fn(),
    update: vi.fn(),
  },
  fwaClanWarLogCurrent: {
    findFirst: vi.fn(),
  },
  syncClanReadinessSnapshot: {
    findMany: vi.fn(),
  },
  syncCycle: {
    findMany: vi.fn(),
  },
}));

vi.mock("../src/prisma", () => ({
  prisma: prismaMock,
}));

import { FwaClanWarsWatchService } from "../src/services/fwa-feeds/FwaClanWarsWatchService";
import { FwaClanMatchStatsCurrentSyncService } from "../src/services/fwa-feeds/FwaClanMatchStatsCurrentSyncService";

function buildSyncMetadata(params: {
  syncEpochSeconds: number;
  clanTags: string[];
}) {
  return {
    syncTimeIso: new Date(params.syncEpochSeconds * 1000).toISOString(),
    syncEpochSeconds: params.syncEpochSeconds,
    roleId: "role-1",
    clans: params.clanTags.map((tag) => ({
      clanTag: tag,
      clanName: tag,
      emojiId: null,
      emojiName: null,
      emojiInline: `:${tag}:`,
    })),
    reminderSentAt: null,
  };
}

describe("FwaClanWarsWatchService", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prismaMock.syncClanReadinessSnapshot.findMany.mockResolvedValue([]);
    prismaMock.syncCycle.findMany.mockResolvedValue([]);
  });

  it("reuses the canonical persisted sync boundary when the sync-time post is gone", async () => {
    const now = new Date("2026-03-19T12:03:00.000Z");
    const syncTime = new Date("2026-03-19T12:00:00.000Z");
    prismaMock.trackedClan.findMany.mockResolvedValue([{ tag: "#AAA111" }]);
    prismaMock.trackedMessage.findMany.mockResolvedValue([]);
    prismaMock.syncCycle.findMany.mockResolvedValue([
      { guildId: "guild-1", syncTime },
    ]);
    prismaMock.syncClanReadinessSnapshot.findMany.mockResolvedValue([
      { guildId: "guild-1", clanTag: "#AAA111", syncTime },
    ]);
    prismaMock.fwaClanWarsWatchState.findMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        {
          clanTag: "#AAA111",
          pollingActive: true,
          currentWarCycleKey: "#AAA111:2026-03-19T12:00:00.000Z",
          stopReason: null,
          lastObservedContentHash: "same-hash",
        },
      ]);
    prismaMock.fwaClanWarLogCurrent.findFirst.mockResolvedValue({ endTime: null });
    const clanWarsSync = { syncClan: vi.fn().mockResolvedValue({ contentHash: "same-hash" }) } as any;
    const warMembersSync = { syncClan: vi.fn().mockResolvedValue({ status: "SUCCESS" }) } as any;

    const result = await new FwaClanWarsWatchService(clanWarsSync, warMembersSync).runWatchTick({ now });

    expect(clanWarsSync.syncClan).toHaveBeenCalledWith("#AAA111", expect.objectContaining({ now }));
    expect(warMembersSync.syncClan).toHaveBeenCalledWith("#AAA111", expect.objectContaining({ now }));
    expect(result.polledClanCount).toBe(1);
    expect(prismaMock.fwaClanWarsWatchState.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { clanTag: "#AAA111" },
        update: expect.objectContaining({
          nextSyncTimeAt: syncTime,
          currentWarCycleKey: "#AAA111:2026-03-19T12:00:00.000Z",
          pollingActive: true,
        }),
      }),
    );
  });

  it("restores a previously persisted in-window watch after scheduler restart", async () => {
    const now = new Date("2026-03-19T12:10:00.000Z");
    const syncTime = new Date("2026-03-19T12:00:00.000Z");
    const persistedState = {
      clanTag: "#AAA111",
      syncTimeSourceMessageId: "expired-sync-msg",
      nextSyncTimeAt: syncTime,
      pollWindowStartAt: new Date("2026-03-19T11:55:00.000Z"),
      pollingActive: false,
      currentWarCycleKey: "#AAA111:2026-03-19T12:00:00.000Z",
      stopReason: "waiting_for_window",
      lastObservedContentHash: "same-hash",
    };
    prismaMock.trackedClan.findMany.mockResolvedValue([{ tag: "#AAA111" }]);
    prismaMock.trackedMessage.findMany.mockResolvedValue([]);
    prismaMock.fwaClanWarsWatchState.findMany
      .mockResolvedValueOnce([persistedState])
      .mockResolvedValueOnce([
        { ...persistedState, pollingActive: true, stopReason: null },
      ]);
    prismaMock.fwaClanWarLogCurrent.findFirst.mockResolvedValue({ endTime: null });
    const clanWarsSync = { syncClan: vi.fn().mockResolvedValue({ contentHash: "same-hash" }) } as any;
    const warMembersSync = { syncClan: vi.fn().mockResolvedValue({ status: "SUCCESS" }) } as any;

    const result = await new FwaClanWarsWatchService(clanWarsSync, warMembersSync).runWatchTick({ now });

    expect(clanWarsSync.syncClan).toHaveBeenCalledTimes(1);
    expect(warMembersSync.syncClan).toHaveBeenCalledTimes(1);
    expect(result.polledClanCount).toBe(1);
    expect(prismaMock.syncCycle.findMany).not.toHaveBeenCalled();
  });

  it("does not extend a missing-post watch beyond the 12-hour acquisition expiry", async () => {
    const now = new Date("2026-03-20T00:00:00.001Z");
    prismaMock.trackedClan.findMany.mockResolvedValue([{ tag: "#AAA111" }]);
    prismaMock.trackedMessage.findMany.mockResolvedValue([]);
    prismaMock.syncCycle.findMany.mockResolvedValue([]);
    prismaMock.fwaClanWarsWatchState.findMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);
    const clanWarsSync = { syncClan: vi.fn() } as any;
    const warMembersSync = { syncClan: vi.fn() } as any;

    const result = await new FwaClanWarsWatchService(clanWarsSync, warMembersSync).runWatchTick({ now });

    expect(clanWarsSync.syncClan).not.toHaveBeenCalled();
    expect(warMembersSync.syncClan).not.toHaveBeenCalled();
    expect(result.activeClanCount).toBe(0);
    expect(prismaMock.fwaClanWarsWatchState.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        update: expect.objectContaining({ pollingActive: false, stopReason: "missing_sync_time" }),
      }),
    );
  });

  it("polls only tracked clans with active watch windows", async () => {
    const now = new Date("2026-03-19T11:57:00.000Z");
    const syncEpoch = Math.floor(new Date("2026-03-19T12:00:00.000Z").getTime() / 1000);
    prismaMock.trackedClan.findMany.mockResolvedValue([{ tag: "#AAA111" }, { tag: "#BBB222" }]);
    prismaMock.trackedMessage.findMany.mockResolvedValue([
      {
        messageId: "sync-msg-1",
        metadata: buildSyncMetadata({
          syncEpochSeconds: syncEpoch,
          clanTags: ["#AAA111", "#BBB222"],
        }),
      },
    ]);
    prismaMock.fwaClanWarsWatchState.findMany
      .mockResolvedValueOnce([
        {
          clanTag: "#BBB222",
          pollingActive: false,
          currentWarCycleKey: "#BBB222:2026-03-19T12:00:00.000Z",
          stopReason: "update_acquired",
          lastObservedContentHash: "hash-b",
        },
      ])
      .mockResolvedValueOnce([
        {
          clanTag: "#AAA111",
          pollingActive: true,
          currentWarCycleKey: "#AAA111:2026-03-19T12:00:00.000Z",
          stopReason: null,
          lastObservedContentHash: "oldhash",
        },
      ]);
    prismaMock.fwaClanWarLogCurrent.findFirst.mockResolvedValue({ endTime: new Date("2026-03-19T10:00:00.000Z") });

    const clanWarsSync = {
      syncClan: vi.fn().mockResolvedValue({
        rowCount: 3,
        changedRowCount: 3,
        contentHash: "oldhash",
        status: "SUCCESS",
      }),
    } as any;
    const warMembersSync = {
      syncClan: vi.fn().mockResolvedValue({
        rowCount: 50,
        changedRowCount: 50,
        contentHash: "membershash",
        status: "SUCCESS",
      }),
    } as any;
    const service = new FwaClanWarsWatchService(clanWarsSync, warMembersSync);

    const result = await service.runWatchTick({ now, concurrency: 2 });

    expect(clanWarsSync.syncClan).toHaveBeenCalledTimes(1);
    expect(clanWarsSync.syncClan).toHaveBeenCalledWith("#AAA111", expect.any(Object));
    expect(warMembersSync.syncClan).toHaveBeenCalledTimes(1);
    expect(warMembersSync.syncClan).toHaveBeenCalledWith("#AAA111", expect.any(Object));
    expect(result.trackedClanCount).toBe(2);
    expect(result.activeClanCount).toBe(1);
    expect(result.polledClanCount).toBe(1);
  });

  it("stops war-log polling and keeps roster refresh active once an update is acquired", async () => {
    const now = new Date("2026-03-19T11:57:00.000Z");
    const syncEpoch = Math.floor(new Date("2026-03-19T12:00:00.000Z").getTime() / 1000);
    prismaMock.trackedClan.findMany.mockResolvedValue([{ tag: "#AAA111" }]);
    prismaMock.trackedMessage.findMany.mockResolvedValue([
      {
        messageId: "sync-msg-1",
        metadata: buildSyncMetadata({
          syncEpochSeconds: syncEpoch,
          clanTags: ["#AAA111"],
        }),
      },
    ]);
    prismaMock.fwaClanWarsWatchState.findMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        {
          clanTag: "#AAA111",
          pollingActive: true,
          currentWarCycleKey: "#AAA111:2026-03-19T12:00:00.000Z",
          stopReason: null,
          lastObservedContentHash: "oldhash",
        },
      ]);
    prismaMock.fwaClanWarLogCurrent.findFirst.mockResolvedValue({ endTime: new Date("2026-03-19T10:00:00.000Z") });

    const clanWarsSync = {
      syncClan: vi.fn().mockResolvedValue({
        rowCount: 3,
        changedRowCount: 3,
        contentHash: "newhash",
        status: "SUCCESS",
      }),
    } as any;
    const warMembersSync = {
      syncClan: vi.fn().mockResolvedValue({
        rowCount: 50,
        changedRowCount: 0,
        contentHash: "membershash",
        status: "NOOP",
      }),
    } as any;
    const rebuildSpy = vi
      .spyOn(FwaClanMatchStatsCurrentSyncService.prototype, "rebuildCurrentStats")
      .mockResolvedValue({ clanCount: 1, sourceRowCount: 1, evaluatedWarCount: 1 } as any);
    const service = new FwaClanWarsWatchService(clanWarsSync, warMembersSync);

    const result = await service.runWatchTick({ now, concurrency: 1 });

    expect(result.updateAcquiredCount).toBe(1);
    expect(warMembersSync.syncClan).toHaveBeenCalledWith("#AAA111", expect.any(Object));
    expect(rebuildSpy).toHaveBeenCalledTimes(1);
    expect(rebuildSpy).toHaveBeenCalledWith({ now });
    expect(prismaMock.fwaClanWarsWatchState.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { clanTag: "#AAA111" },
        data: expect.objectContaining({
          pollingActive: true,
          stopReason: "update_acquired",
        }),
      }),
    );
  });

  it("keeps a deduplicated, backoff-limited roster retry active after war-log acquisition", async () => {
    const now = new Date("2026-03-19T12:20:00.000Z");
    const syncEpoch = Math.floor(new Date("2026-03-19T12:00:00.000Z").getTime() / 1000);
    prismaMock.trackedClan.findMany.mockResolvedValue([{ tag: "#AAA111" }]);
    prismaMock.trackedMessage.findMany.mockResolvedValue([
      {
        messageId: "sync-msg-1",
        metadata: buildSyncMetadata({ syncEpochSeconds: syncEpoch, clanTags: ["#AAA111"] }),
      },
    ]);
    prismaMock.fwaClanWarsWatchState.findMany
      .mockResolvedValueOnce([
        {
          clanTag: "#AAA111",
          pollingActive: false,
          currentWarCycleKey: "#AAA111:2026-03-19T12:00:00.000Z",
          stopReason: "update_acquired",
          lastObservedContentHash: "newhash",
        },
      ])
      .mockResolvedValueOnce([
        {
          clanTag: "#AAA111",
          pollingActive: true,
          currentWarCycleKey: "#AAA111:2026-03-19T12:00:00.000Z",
          stopReason: "update_acquired",
          lastObservedContentHash: "newhash",
        },
      ]);
    const clanWarsSync = { syncClan: vi.fn() } as any;
    const warMembersSync = { syncClan: vi.fn().mockResolvedValue({ status: "SUCCESS" }) } as any;

    const result = await new FwaClanWarsWatchService(clanWarsSync, warMembersSync).runWatchTick({ now });

    expect(clanWarsSync.syncClan).not.toHaveBeenCalled();
    expect(warMembersSync.syncClan).toHaveBeenCalledTimes(1);
    expect(warMembersSync.syncClan).toHaveBeenCalledWith(
      "#AAA111",
      expect.objectContaining({ force: false, minimumIntervalMs: 15 * 60 * 1000, now }),
    );
    expect(result.polledClanCount).toBe(1);
  });
});
