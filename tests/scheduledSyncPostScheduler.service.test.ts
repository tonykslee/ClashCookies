import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "discord.js";
import {
  ScheduledSyncPostSchedulerService,
  SCHEDULED_SYNC_POST_SCHEDULER_DISPLAY_NAME,
  SCHEDULED_SYNC_POST_SCHEDULER_JOB_KEY,
} from "../src/services/ScheduledSyncPostSchedulerService";
import {
  scheduledSyncPostService,
  SCHEDULED_SYNC_POST_STATUS,
} from "../src/services/ScheduledSyncPostService";
import {
  scheduledSyncReadinessPublisherService,
} from "../src/services/SyncTimePostPublisherService";

const mirrorModeMock = vi.hoisted(() => vi.fn(() => false));
const dozzleLogMock = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
}));

vi.mock("../src/services/PollingModeService", () => ({
  isMirrorPollingMode: mirrorModeMock,
}));

vi.mock("../src/helper/dozzleLogger", () => ({
  dozzleLog: dozzleLogMock,
  dozzleConsoleSink: {
    write: vi.fn(),
  },
}));

describe("ScheduledSyncPostSchedulerService", () => {
  let statusService: {
    markStarted: ReturnType<typeof vi.fn>;
    markSucceeded: ReturnType<typeof vi.fn>;
    markFailed: ReturnType<typeof vi.fn>;
    markSkipped: ReturnType<typeof vi.fn>;
    markDisabled: ReturnType<typeof vi.fn>;
  };
  let autoPostService: { runCycle: ReturnType<typeof vi.fn> };
  let homeService: { reconcileLatestExactBoundaries: ReturnType<typeof vi.fn> };
  let homeAwayService: { runCycle: ReturnType<typeof vi.fn> };

  beforeEach(() => {
    vi.clearAllMocks();
    mirrorModeMock.mockReturnValue(false);
    statusService = {
      markStarted: vi.fn().mockResolvedValue(undefined),
      markSucceeded: vi.fn().mockResolvedValue(undefined),
      markFailed: vi.fn().mockResolvedValue(undefined),
      markSkipped: vi.fn().mockResolvedValue(undefined),
      markDisabled: vi.fn().mockResolvedValue(undefined),
    };
    autoPostService = { runCycle: vi.fn().mockResolvedValue(undefined) };
    homeService = { reconcileLatestExactBoundaries: vi.fn().mockResolvedValue(undefined) };
    homeAwayService = { runCycle: vi.fn().mockResolvedValue(undefined) };
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("does not start or invoke sync capture in mirror mode", async () => {
    mirrorModeMock.mockReturnValue(true);
    const syncService = { runCycle: vi.fn().mockResolvedValue(undefined) };
    const scheduler = new ScheduledSyncPostSchedulerService(
      {} as Client,
      15_000,
      statusService as any,
      syncService as any,
      autoPostService as any,
      homeService as any,
      homeAwayService as any,
      { runCycle: vi.fn().mockResolvedValue(undefined) } as any,
    );

    const result = scheduler.start();
    await scheduler.runCycle(new Date("2026-06-15T23:00:00.000Z").getTime());

    expect(result).toEqual({ started: false, reason: "mirror" });
    expect(statusService.markDisabled).toHaveBeenCalledWith(
      SCHEDULED_SYNC_POST_SCHEDULER_JOB_KEY,
      expect.objectContaining({
        displayName: SCHEDULED_SYNC_POST_SCHEDULER_DISPLAY_NAME,
      }),
    );
    expect(syncService.runCycle).not.toHaveBeenCalled();
  });

  it("captures sync boundaries even when scheduled readiness dispatch is disabled", async () => {
    const order: string[] = [];
    const syncService = {
      runCycle: vi.fn().mockImplementation(async () => {
        order.push("sync");
      }),
    };
    const scheduler = new ScheduledSyncPostSchedulerService(
      {} as Client,
      15_000,
      statusService as any,
      syncService as any,
      autoPostService as any,
      homeService as any,
      homeAwayService as any,
      { runCycle: vi.fn().mockResolvedValue(undefined) } as any,
    );
    vi.spyOn(scheduledSyncPostService, "findExpiredScheduledSyncPosts").mockImplementation(async () => {
      order.push("expired");
      return [];
    });
    vi.spyOn(scheduledSyncPostService, "findDueScheduledSyncPosts").mockResolvedValue([]);

    await scheduler.runCycle(new Date("2026-06-15T23:00:00.000Z").getTime());

    expect(syncService.runCycle).toHaveBeenCalledWith();
    expect(order).toEqual(["sync"]);
  });

  it("runs Home reconciliation after capture and isolates retrospective failure", async () => {
    const order: string[] = [];
    const syncService = { runCycle: vi.fn().mockImplementation(async () => order.push("sync")) };
    const autoPostService = { runCycle: vi.fn().mockImplementation(async () => {
      order.push("retrospective");
      throw new Error("retrospective unavailable");
    }) };
    homeService.reconcileLatestExactBoundaries.mockImplementation(async () => {
      order.push("home");
    });
    const scheduler = new ScheduledSyncPostSchedulerService(
      {} as Client,
      15_000,
      statusService as any,
      syncService as any,
      autoPostService as any,
      homeService as any,
      homeAwayService as any,
      { runCycle: vi.fn().mockResolvedValue(undefined) } as any,
    );
    vi.spyOn(scheduledSyncPostService, "findExpiredScheduledSyncPosts").mockImplementation(async () => {
      order.push("expired");
      return [];
    });
    vi.spyOn(scheduledSyncPostService, "findDueScheduledSyncPosts").mockResolvedValue([]);

    await scheduler.runCycle(new Date("2026-06-15T23:00:00.000Z").getTime());

    expect(autoPostService.runCycle).toHaveBeenCalledTimes(1);
    expect(order).toEqual(["sync", "home", "retrospective"]);
    expect(dozzleLogMock.error).toHaveBeenCalledWith(expect.stringContaining("sync_retrospective_auto_post_cycle_failed"));
  });

  it("runs the Home Away alert sibling and isolates its failure", async () => {
    homeAwayService.runCycle.mockRejectedValueOnce(new Error("alert unavailable"));
    const scheduler = new ScheduledSyncPostSchedulerService(
      {} as Client,
      15_000,
      statusService as any,
      undefined,
      autoPostService as any,
      homeService as any,
      homeAwayService as any,
      { runCycle: vi.fn().mockResolvedValue(undefined) } as any,
    );
    vi.spyOn(scheduledSyncPostService, "findExpiredScheduledSyncPosts").mockResolvedValue([]);
    vi.spyOn(scheduledSyncPostService, "findDueScheduledSyncPosts").mockResolvedValue([]);

    await expect(scheduler.runCycle(new Date("2026-06-15T23:00:00.000Z").getTime())).resolves.toMatchObject({
      scanned: 0,
    });
    expect(homeAwayService.runCycle).toHaveBeenCalledWith(expect.any(Date));
    expect(autoPostService.runCycle).toHaveBeenCalledTimes(1);
    expect(dozzleLogMock.error).toHaveBeenCalledWith(expect.stringContaining("home_away_sync_alert_cycle_failed"));
  });

  it("leaves due and previously claimed readiness rows intact, without dispatching at T-2h", async () => {
    const fetch = vi.fn();
    const syncService = { runCycle: vi.fn().mockResolvedValue(undefined) };
    const scheduler = new ScheduledSyncPostSchedulerService(
      { guilds: { fetch } } as unknown as Client, 15_000, statusService as any,
      syncService as any, autoPostService as any, homeService as any, homeAwayService as any,
      { runCycle: vi.fn().mockResolvedValue(undefined) } as any,
    );
    const due = vi.spyOn(scheduledSyncPostService, "findDueScheduledSyncPosts").mockResolvedValue([
      { id: "old-due", status: SCHEDULED_SYNC_POST_STATUS.PENDING } as any,
      { id: "old-claimed", status: SCHEDULED_SYNC_POST_STATUS.CLAIMED } as any,
    ]);
    const claim = vi.spyOn(scheduledSyncPostService, "tryClaimScheduledSyncPost");
    const publish = vi.spyOn(scheduledSyncReadinessPublisherService, "publishScheduledSyncReadinessPost");
    const counts = await scheduler.runCycle(new Date("2026-06-15T23:30:00.000Z").getTime());
    expect(counts.published).toBe(0);
    expect(due).not.toHaveBeenCalled();
    expect(claim).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
    expect(syncService.runCycle).toHaveBeenCalledOnce();
    expect(homeAwayService.runCycle).toHaveBeenCalledOnce();
  });
});
