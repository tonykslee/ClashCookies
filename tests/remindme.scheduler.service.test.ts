import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  UserActivityReminderDeliveryStatus,
  UserActivityReminderMethod,
  UserActivityReminderType,
} from "@prisma/client";

const prismaMock = vi.hoisted(() => ({
  userActivityReminderRule: {
    findMany: vi.fn(),
  },
  currentWar: {
    findMany: vi.fn(),
  },
  userActivityReminderDelivery: {
    create: vi.fn(),
    update: vi.fn(),
  },
}));

const todoSnapshotServiceMock = vi.hoisted(() => ({
  refreshSnapshotsForPlayerTags: vi.fn(),
  listSnapshotsByPlayerTags: vi.fn(),
}));

vi.mock("../src/prisma", () => ({
  prisma: prismaMock,
}));

vi.mock("../src/services/TodoSnapshotService", async () => {
  const actual = await vi.importActual("../src/services/TodoSnapshotService");
  return {
    ...actual,
    todoSnapshotService: todoSnapshotServiceMock,
  };
});

import {
  UserActivityReminderSchedulerService,
  runUserActivityReminderSchedulerCycle,
  shouldReminderOffsetFireForTest,
} from "../src/services/remindme/UserActivityReminderSchedulerService";

import { warStartupReconciliationGate } from "../src/services/WarStartupReconciliationGate";

function snapshotRow(input: {
  playerTag: string;
  clanTag?: string | null;
  clanName?: string | null;
  warClanTag?: string | null;
  warClanName?: string | null;
  cwlClanTag?: string | null;
  cwlClanName?: string | null;
  warActive?: boolean;
  warAttacksUsed?: number;
  warAttacksMax?: number;
  warEndsAt?: Date | null;
  cwlActive?: boolean;
  cwlAttacksUsed?: number;
  cwlAttacksMax?: number;
  cwlEndsAt?: Date | null;
  raidActive?: boolean;
  raidAttacksUsed?: number;
  raidAttacksMax?: number;
  raidEndsAt?: Date | null;
  raidClanTag?: string | null;
  raidClanName?: string | null;
  gamesActive?: boolean;
  gamesPoints?: number | null;
  gamesTarget?: number | null;
  gamesEndsAt?: Date | null;
  gamesCycleKey?: string | null;
}) {
  return {
    playerTag: input.playerTag,
    playerName: `Player ${input.playerTag}`,
    clanTag: input.clanTag ?? "#PYLQ0289",
    clanName: input.clanName ?? "Clan A",
    warClanTag: input.warClanTag ?? null,
    warClanName: input.warClanName ?? null,
    cwlClanTag: input.cwlClanTag ?? "#QGRJ2222",
    cwlClanName: input.cwlClanName ?? "CWL Clan",
    warActive: input.warActive ?? false,
    warAttacksUsed: input.warAttacksUsed ?? 0,
    warAttacksMax: input.warAttacksMax ?? 2,
    warPhase: "battle day",
    warEndsAt: input.warEndsAt ?? null,
    cwlActive: input.cwlActive ?? false,
    cwlAttacksUsed: input.cwlAttacksUsed ?? 0,
    cwlAttacksMax: input.cwlAttacksMax ?? 1,
    cwlPhase: "battle day",
    cwlEndsAt: input.cwlEndsAt ?? null,
    raidActive: input.raidActive ?? false,
    raidAttacksUsed: input.raidAttacksUsed ?? 0,
    raidAttacksMax: input.raidAttacksMax ?? 6,
    raidEndsAt: input.raidEndsAt ?? null,
    raidClanTag: input.raidClanTag ?? null,
    raidClanName: input.raidClanName ?? null,
    gamesActive: input.gamesActive ?? false,
    gamesPoints: input.gamesPoints ?? 1000,
    gamesTarget: input.gamesTarget ?? 4000,
    gamesChampionTotal: 1000,
    gamesSeasonBaseline: 0,
    gamesCycleKey: input.gamesCycleKey ?? null,
    gamesEndsAt: input.gamesEndsAt ?? null,
    lastUpdatedAt: new Date("2026-03-27T00:00:00.000Z"),
    updatedAt: new Date("2026-03-27T00:00:00.000Z"),
  } as any;
}

describe("UserActivityReminderSchedulerService", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prismaMock.userActivityReminderRule.findMany.mockResolvedValue([]);
    prismaMock.currentWar.findMany.mockResolvedValue([]);
    prismaMock.userActivityReminderDelivery.create.mockResolvedValue({ id: "delivery-1" });
    prismaMock.userActivityReminderDelivery.update.mockResolvedValue({});
    todoSnapshotServiceMock.refreshSnapshotsForPlayerTags.mockResolvedValue({
      playerCount: 0,
      updatedCount: 0,
    });
    todoSnapshotServiceMock.listSnapshotsByPlayerTags.mockResolvedValue([]);
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  function createStatusServiceMock() {
    return {
      markStarted: vi.fn().mockResolvedValue({}),
      markSucceeded: vi.fn().mockResolvedValue({}),
      markFailed: vi.fn().mockResolvedValue({}),
      markSkipped: vi.fn().mockResolvedValue({}),
    };
  }

  it("holds WAR reminders until reconciled war state and a rebuilt snapshot exist", async () => {
    const nowMs = new Date("2026-03-27T12:00:00.000Z").getTime();
    prismaMock.userActivityReminderRule.findMany.mockResolvedValue([
      {
        id: "rule-war",
        discordUserId: "111",
        type: UserActivityReminderType.WAR,
        playerTag: "#P1",
        method: UserActivityReminderMethod.DM,
        offsetMinutes: 60,
        surfaceChannelId: null,
        isActive: true,
      },
    ]);
    const staleSnapshot = snapshotRow({
      playerTag: "#P1",
      warActive: true,
      warEndsAt: new Date(nowMs + 30 * 60 * 1000),
    });
    todoSnapshotServiceMock.listSnapshotsByPlayerTags.mockResolvedValue([staleSnapshot]);
    const dispatch = {
      dispatchReminder: vi.fn().mockResolvedValue({ status: "sent", deliverySurface: "DM" }),
    };
    const run = () =>
      runUserActivityReminderSchedulerCycle({
        client: {} as any,
        cocService: {} as any,
        dispatch: dispatch as any,
        nowMs,
      });
    warStartupReconciliationGate.arm(nowMs - 60_000);

    try {
      // Nothing reconciled yet.
      await run();
      expect(prismaMock.userActivityReminderDelivery.create).not.toHaveBeenCalled();

      // War reconciled, but the snapshot refresh failed and the pre-restart row remains.
      warStartupReconciliationGate.markWarReconciled("guild-1", "#PYLQ0289", nowMs - 30_000);
      todoSnapshotServiceMock.refreshSnapshotsForPlayerTags.mockRejectedValueOnce(
        new Error("refresh failed"),
      );
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      await run();
      expect(prismaMock.userActivityReminderDelivery.create).not.toHaveBeenCalled();
      expect(dispatch.dispatchReminder).not.toHaveBeenCalled();

      // A later refresh rebuilds the snapshot, so the held reminder fires.
      todoSnapshotServiceMock.listSnapshotsByPlayerTags.mockResolvedValue([
        { ...staleSnapshot, lastUpdatedAt: new Date(nowMs) },
      ]);
      await expect(run()).resolves.toMatchObject({ fired: 1 });
    } finally {
      warStartupReconciliationGate.reset();
    }
  });

  it("does not hold RAIDS reminders behind war reconciliation", async () => {
    const nowMs = new Date("2026-03-27T12:00:00.000Z").getTime();
    prismaMock.userActivityReminderRule.findMany.mockResolvedValue([
      {
        id: "rule-raid",
        discordUserId: "111",
        type: UserActivityReminderType.RAIDS,
        playerTag: "#P1",
        method: UserActivityReminderMethod.DM,
        offsetMinutes: 60,
        surfaceChannelId: null,
        isActive: true,
      },
    ]);
    todoSnapshotServiceMock.listSnapshotsByPlayerTags.mockResolvedValue([
      snapshotRow({
        playerTag: "#P1",
        raidActive: true,
        raidEndsAt: new Date(nowMs + 30 * 60 * 1000),
      }),
    ]);
    const dispatch = {
      dispatchReminder: vi.fn().mockResolvedValue({ status: "sent", deliverySurface: "DM" }),
    };
    warStartupReconciliationGate.arm(nowMs);

    try {
      await expect(
        runUserActivityReminderSchedulerCycle({
          client: {} as any,
          cocService: {} as any,
          dispatch: dispatch as any,
          nowMs,
        }),
      ).resolves.toMatchObject({ fired: 1 });
    } finally {
      warStartupReconciliationGate.reset();
    }
  });

  it("contains startup and interval failures while allowing later cycles to recover", async () => {
    vi.useFakeTimers();
    const statusService = createStatusServiceMock();
    statusService.markFailed.mockRejectedValueOnce({ code: "P2024" });
    prismaMock.userActivityReminderRule.findMany
      .mockRejectedValueOnce({ code: "P2024" })
      .mockRejectedValueOnce({ code: "P2024" })
      .mockResolvedValueOnce([]);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const scheduler = new UserActivityReminderSchedulerService(
      {} as any,
      {} as any,
      {} as any,
      100,
      statusService as any,
    );

    scheduler.start();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(100);
    await vi.advanceTimersByTimeAsync(100);

    expect(prismaMock.userActivityReminderRule.findMany).toHaveBeenCalledTimes(3);
    expect(statusService.markFailed).toHaveBeenCalledTimes(2);
    expect(statusService.markSucceeded).toHaveBeenCalledTimes(1);
    expect(errorSpy).toHaveBeenCalledWith(
      "[remindme] event=automatic_cycle_failed scheduler=user_activity_reminder_scheduler trigger=startup failure_code=P2024",
    );
    expect(errorSpy).toHaveBeenCalledWith(
      "[remindme] event=automatic_cycle_failed scheduler=user_activity_reminder_scheduler trigger=interval failure_code=P2024",
    );
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining(
        "[poll-status] status_update_failed job_key=user_activity_reminder_scheduler stage=failed",
      ),
    );

    scheduler.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps direct runCycle failures observable and releases the overlap guard", async () => {
    const statusService = createStatusServiceMock();
    let releaseGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
      prismaMock.userActivityReminderRule.findMany.mockImplementationOnce(
        async () => {
          await gate;
          throw { code: "P2024" };
        },
      );
    });
    const scheduler = new UserActivityReminderSchedulerService(
      {} as any,
      {} as any,
      {} as any,
      100,
      statusService as any,
    );

    const firstCycle = scheduler.runCycle();
    await expect(scheduler.runCycle()).resolves.toEqual({
      evaluated: 0,
      fired: 0,
      deduped: 0,
      failed: 0,
    });
    releaseGate();
    await expect(firstCycle).rejects.toMatchObject({ code: "P2024" });

    prismaMock.userActivityReminderRule.findMany.mockResolvedValueOnce([]);
    await expect(scheduler.runCycle()).resolves.toEqual({
      evaluated: 0,
      fired: 0,
      deduped: 0,
      failed: 0,
    });
    expect(statusService.markSkipped).toHaveBeenCalledTimes(1);
  });

  it("fires one due reminder per active type context (WAR/CWL/RAIDS/GAMES)", async () => {
    const nowMs = Date.parse("2026-03-27T12:00:00.000Z");
    prismaMock.userActivityReminderRule.findMany.mockResolvedValue([
      {
        id: "rule-war",
        discordUserId: "111111111111111111",
        type: UserActivityReminderType.WAR,
        playerTag: "#P1111111",
        method: UserActivityReminderMethod.DM,
        offsetMinutes: 60,
        isActive: true,
        surfaceChannelId: null,
      },
      {
        id: "rule-cwl",
        discordUserId: "111111111111111111",
        type: UserActivityReminderType.CWL,
        playerTag: "#P2222222",
        method: UserActivityReminderMethod.DM,
        offsetMinutes: 60,
        isActive: true,
        surfaceChannelId: null,
      },
      {
        id: "rule-raids",
        discordUserId: "111111111111111111",
        type: UserActivityReminderType.RAIDS,
        playerTag: "#P3333333",
        method: UserActivityReminderMethod.DM,
        offsetMinutes: 60,
        isActive: true,
        surfaceChannelId: null,
      },
      {
        id: "rule-games",
        discordUserId: "111111111111111111",
        type: UserActivityReminderType.GAMES,
        playerTag: "#P4444444",
        method: UserActivityReminderMethod.DM,
        offsetMinutes: 60,
        isActive: true,
        surfaceChannelId: null,
      },
    ]);
    prismaMock.currentWar.findMany.mockResolvedValue([
      {
        clanTag: "#PYLQ0289",
        warId: 991,
        startTime: new Date(nowMs - 6 * 60 * 60 * 1000),
        endTime: new Date(nowMs + 30 * 60 * 1000),
        state: "inWar",
        updatedAt: new Date(nowMs),
      },
    ]);
    todoSnapshotServiceMock.listSnapshotsByPlayerTags.mockResolvedValue([
      snapshotRow({
        playerTag: "#P1111111",
        clanTag: "#2QG2C08UP",
        clanName: "Current Clan",
        warClanTag: "#PYLQ0289",
        warClanName: "War Clan",
        warActive: true,
        warEndsAt: new Date(nowMs + 30 * 60 * 1000),
      }),
      snapshotRow({
        playerTag: "#P2222222",
        cwlClanTag: "#QGRJ2222",
        cwlClanName: "CWL Clan",
        cwlActive: true,
        cwlEndsAt: new Date(nowMs + 30 * 60 * 1000),
      }),
      snapshotRow({
        playerTag: "#P3333333",
        clanTag: "#OTHER0001",
        clanName: "Current Clan",
        raidClanTag: "#2QG2C08UP",
        raidClanName: "Raid Clan",
        raidActive: true,
        raidEndsAt: new Date(nowMs + 30 * 60 * 1000),
      }),
      snapshotRow({
        playerTag: "#P4444444",
        clanTag: "#P2YLC8R0",
        clanName: "Games Clan",
        gamesActive: true,
        gamesEndsAt: new Date(nowMs + 30 * 60 * 1000),
        gamesCycleKey: "cycle-2026-03",
      }),
    ]);
    prismaMock.userActivityReminderDelivery.create
      .mockResolvedValueOnce({ id: "delivery-1" })
      .mockResolvedValueOnce({ id: "delivery-2" })
      .mockResolvedValueOnce({ id: "delivery-3" })
      .mockResolvedValueOnce({ id: "delivery-4" });
    const dispatch = {
      dispatchReminder: vi.fn().mockResolvedValue({
        status: "sent",
        messageId: "msg-1",
        deliverySurface: "DM:123",
      }),
    };

    const counts = await runUserActivityReminderSchedulerCycle({
      client: {} as any,
      cocService: {} as any,
      dispatch: dispatch as any,
      nowMs,
      intervalMs: 60_000,
    });

    expect(counts).toEqual({
      evaluated: 4,
      fired: 4,
      deduped: 0,
      failed: 0,
    });
    expect(todoSnapshotServiceMock.refreshSnapshotsForPlayerTags).toHaveBeenCalledWith({
      playerTags: ["#P1111111", "#P2222222", "#P3333333", "#P4444444"],
      cocService: {},
      nowMs,
    });
    expect(dispatch.dispatchReminder).toHaveBeenCalledTimes(4);
    expect(
      dispatch.dispatchReminder.mock.calls.map((call: any[]) => call[1].eventInstanceKey),
    ).toEqual(
      expect.arrayContaining([
        "WAR:#PYLQ0289:war-id:991",
        `CWL:#QGRJ2222:${new Date(nowMs + 30 * 60 * 1000).getTime()}`,
        `RAIDS:#2QG2C08UP:${new Date(nowMs + 30 * 60 * 1000).getTime()}`,
        "GAMES:#P2YLC8R0:cycle-2026-03",
      ]),
    );
    expect(
      dispatch.dispatchReminder.mock.calls.find(
        (call: any[]) => call[1].reminderType === UserActivityReminderType.RAIDS,
      )?.[1],
    ).toEqual(expect.objectContaining({ clanName: "Raid Clan" }));
    expect(prismaMock.userActivityReminderDelivery.update).toHaveBeenCalledWith({
      where: { id: "delivery-1" },
      data: {
        deliveryStatus: UserActivityReminderDeliveryStatus.SENT,
        sentAt: new Date(nowMs),
        deliverySurface: "DM:123",
      },
    });
  });

  it("uses CurrentWar.endTime for prep-day WAR reminders instead of the prep end snapshot", async () => {
    const nowMs = Date.parse("2026-03-27T11:30:00.000Z");
    const prepStart = new Date("2026-03-27T12:00:00.000Z");
    const battleEnd = new Date("2026-03-28T12:00:00.000Z");
    prismaMock.userActivityReminderRule.findMany.mockResolvedValue([
      {
        id: "rule-war",
        discordUserId: "111111111111111111",
        type: UserActivityReminderType.WAR,
        playerTag: "#P1111111",
        method: UserActivityReminderMethod.DM,
        offsetMinutes: 60,
        isActive: true,
        surfaceChannelId: null,
      },
    ]);
    prismaMock.currentWar.findMany.mockResolvedValue([
      {
        clanTag: "#PYLQ0289",
        warId: 991,
        startTime: prepStart,
        endTime: battleEnd,
        state: "preparation",
        updatedAt: new Date(nowMs),
      },
    ]);
    todoSnapshotServiceMock.listSnapshotsByPlayerTags.mockResolvedValue([
      snapshotRow({
        playerTag: "#P1111111",
        clanTag: "#2QG2C08UP",
        clanName: "Current Clan",
        warClanTag: "#PYLQ0289",
        warClanName: "War Clan",
        warActive: true,
        warEndsAt: prepStart,
      }),
    ]);
    const dispatch = {
      dispatchReminder: vi.fn().mockResolvedValue({
        status: "sent",
        messageId: "msg-1",
        deliverySurface: "DM:123",
      }),
    };

    const counts = await runUserActivityReminderSchedulerCycle({
      client: {} as any,
      cocService: {} as any,
      dispatch: dispatch as any,
      nowMs,
      intervalMs: 60_000,
    });

    expect(counts).toEqual({
      evaluated: 1,
      fired: 0,
      deduped: 0,
      failed: 0,
    });
    expect(dispatch.dispatchReminder).not.toHaveBeenCalled();
    expect(prismaMock.userActivityReminderDelivery.create).not.toHaveBeenCalled();
  });

  it("uses CurrentWar.endTime for battle-day WAR reminders", async () => {
    const nowMs = Date.parse("2026-03-28T11:30:00.000Z");
    const warEnd = new Date("2026-03-28T12:00:00.000Z");
    prismaMock.userActivityReminderRule.findMany.mockResolvedValue([
      {
        id: "rule-war",
        discordUserId: "111111111111111111",
        type: UserActivityReminderType.WAR,
        playerTag: "#P1111111",
        method: UserActivityReminderMethod.DM,
        offsetMinutes: 60,
        isActive: true,
        surfaceChannelId: null,
      },
    ]);
    prismaMock.currentWar.findMany.mockResolvedValue([
      {
        clanTag: "#PYLQ0289",
        warId: 992,
        startTime: new Date("2026-03-27T12:00:00.000Z"),
        endTime: warEnd,
        state: "inWar",
        updatedAt: new Date(nowMs),
      },
    ]);
    todoSnapshotServiceMock.listSnapshotsByPlayerTags.mockResolvedValue([
      snapshotRow({
        playerTag: "#P1111111",
        clanTag: "#2QG2C08UP",
        clanName: "Current Clan",
        warClanTag: "#PYLQ0289",
        warClanName: "War Clan",
        warActive: true,
        warEndsAt: warEnd,
      }),
    ]);
    prismaMock.userActivityReminderDelivery.create.mockResolvedValue({ id: "delivery-war" });
    const dispatch = {
      dispatchReminder: vi.fn().mockResolvedValue({
        status: "sent",
        messageId: "msg-war",
        deliverySurface: "DM:123",
      }),
    };

    const counts = await runUserActivityReminderSchedulerCycle({
      client: {} as any,
      cocService: {} as any,
      dispatch: dispatch as any,
      nowMs,
      intervalMs: 60_000,
    });

    expect(counts).toEqual({
      evaluated: 1,
      fired: 1,
      deduped: 0,
      failed: 0,
    });
    expect(dispatch.dispatchReminder).toHaveBeenCalledWith(
      {},
      expect.objectContaining({
        reminderType: UserActivityReminderType.WAR,
        clanName: "War Clan",
        eventEndsAt: warEnd,
        eventInstanceKey: "WAR:#PYLQ0289:war-id:992",
      }),
    );
  });

  it("falls back to the legacy current clan when warClanTag is missing on an active WAR snapshot", async () => {
    const nowMs = Date.parse("2026-03-28T11:30:00.000Z");
    const warEnd = new Date("2026-03-28T12:00:00.000Z");
    prismaMock.userActivityReminderRule.findMany.mockResolvedValue([
      {
        id: "rule-war-legacy",
        discordUserId: "111111111111111111",
        type: UserActivityReminderType.WAR,
        playerTag: "#P1111111",
        method: UserActivityReminderMethod.DM,
        offsetMinutes: 60,
        isActive: true,
        surfaceChannelId: null,
      },
    ]);
    prismaMock.currentWar.findMany.mockResolvedValue([
      {
        clanTag: "#PYLQ0289",
        warId: 993,
        startTime: new Date("2026-03-27T12:00:00.000Z"),
        endTime: warEnd,
        state: "inWar",
        updatedAt: new Date(nowMs),
      },
    ]);
    todoSnapshotServiceMock.listSnapshotsByPlayerTags.mockResolvedValue([
      snapshotRow({
        playerTag: "#P1111111",
        clanTag: "#PYLQ0289",
        clanName: "Legacy Clan",
        warClanTag: null,
        warClanName: null,
        warActive: true,
        warEndsAt: warEnd,
      }),
    ]);
    prismaMock.userActivityReminderDelivery.create.mockResolvedValue({ id: "delivery-legacy-war" });
    const dispatch = {
      dispatchReminder: vi.fn().mockResolvedValue({
        status: "sent",
        messageId: "msg-legacy-war",
        deliverySurface: "DM:123",
      }),
    };

    const counts = await runUserActivityReminderSchedulerCycle({
      client: {} as any,
      cocService: {} as any,
      dispatch: dispatch as any,
      nowMs,
      intervalMs: 60_000,
    });

    expect(counts).toEqual({
      evaluated: 1,
      fired: 1,
      deduped: 0,
      failed: 0,
    });
    expect(dispatch.dispatchReminder).toHaveBeenCalledWith(
      {},
      expect.objectContaining({
        reminderType: UserActivityReminderType.WAR,
        clanName: "Legacy Clan",
        eventEndsAt: warEnd,
        eventInstanceKey: "WAR:#PYLQ0289:war-id:993",
      }),
    );
  });

  it("uses the observed WAR clan name instead of the current membership clan when warClanTag is explicit", async () => {
    const nowMs = Date.parse("2026-03-28T11:30:00.000Z");
    const warEnd = new Date("2026-03-28T12:00:00.000Z");
    prismaMock.userActivityReminderRule.findMany.mockResolvedValue([
      {
        id: "rule-war-observed",
        discordUserId: "111111111111111111",
        type: UserActivityReminderType.WAR,
        playerTag: "#P1111111",
        method: UserActivityReminderMethod.DM,
        offsetMinutes: 60,
        isActive: true,
        surfaceChannelId: null,
      },
    ]);
    prismaMock.currentWar.findMany.mockResolvedValue([
      {
        clanTag: "#PYLQ0289",
        clanName: "War Clan",
        warId: 994,
        startTime: new Date("2026-03-27T12:00:00.000Z"),
        endTime: warEnd,
        state: "inWar",
        updatedAt: new Date(nowMs),
      },
    ]);
    todoSnapshotServiceMock.listSnapshotsByPlayerTags.mockResolvedValue([
      snapshotRow({
        playerTag: "#P1111111",
        clanTag: "#2QG2C08UP",
        clanName: "Current Clan",
        warClanTag: "#PYLQ0289",
        warClanName: null,
        warActive: true,
        warEndsAt: warEnd,
      }),
    ]);
    prismaMock.userActivityReminderDelivery.create.mockResolvedValue({ id: "delivery-war-observed" });
    const dispatch = {
      dispatchReminder: vi.fn().mockResolvedValue({
        status: "sent",
        messageId: "msg-war-observed",
        deliverySurface: "DM:123",
      }),
    };

    const counts = await runUserActivityReminderSchedulerCycle({
      client: {} as any,
      cocService: {} as any,
      dispatch: dispatch as any,
      nowMs,
      intervalMs: 60_000,
    });

    expect(counts).toEqual({
      evaluated: 1,
      fired: 1,
      deduped: 0,
      failed: 0,
    });
    expect(dispatch.dispatchReminder).toHaveBeenCalledWith(
      {},
      expect.objectContaining({
        reminderType: UserActivityReminderType.WAR,
        clanName: "War Clan",
        eventEndsAt: warEnd,
        eventInstanceKey: "WAR:#PYLQ0289:war-id:994",
      }),
    );
  });

  it("falls back to snapshot warEndsAt when CurrentWar is unavailable", async () => {
    const nowMs = Date.parse("2026-03-28T11:30:00.000Z");
    const snapshotWarEndsAt = new Date("2026-03-28T12:00:00.000Z");
    prismaMock.userActivityReminderRule.findMany.mockResolvedValue([
      {
        id: "rule-war",
        discordUserId: "111111111111111111",
        type: UserActivityReminderType.WAR,
        playerTag: "#P1111111",
        method: UserActivityReminderMethod.DM,
        offsetMinutes: 60,
        isActive: true,
        surfaceChannelId: null,
      },
    ]);
    prismaMock.currentWar.findMany.mockResolvedValue([]);
    todoSnapshotServiceMock.listSnapshotsByPlayerTags.mockResolvedValue([
      snapshotRow({
        playerTag: "#P1111111",
        clanTag: "#PYLQ0289",
        clanName: "War Clan",
        warActive: true,
        warEndsAt: snapshotWarEndsAt,
      }),
    ]);
    prismaMock.userActivityReminderDelivery.create.mockResolvedValue({ id: "delivery-war" });
    const dispatch = {
      dispatchReminder: vi.fn().mockResolvedValue({
        status: "sent",
        messageId: "msg-war",
        deliverySurface: "DM:123",
      }),
    };

    const counts = await runUserActivityReminderSchedulerCycle({
      client: {} as any,
      cocService: {} as any,
      dispatch: dispatch as any,
      nowMs,
      intervalMs: 60_000,
    });

    expect(counts).toEqual({
      evaluated: 1,
      fired: 1,
      deduped: 0,
      failed: 0,
    });
    expect(dispatch.dispatchReminder).toHaveBeenCalledWith(
      {},
      expect.objectContaining({
        reminderType: UserActivityReminderType.WAR,
        eventEndsAt: snapshotWarEndsAt,
        eventInstanceKey: `WAR:#PYLQ0289:${snapshotWarEndsAt.getTime()}`,
      }),
    );
  });

  it("does not fall back to the current clan name for explicit RAID clan tags when the RAID name is unavailable", async () => {
    const nowMs = Date.parse("2026-03-27T12:00:00.000Z");
    prismaMock.userActivityReminderRule.findMany.mockResolvedValue([
      {
        id: "rule-raids-explicit",
        discordUserId: "111111111111111111",
        type: UserActivityReminderType.RAIDS,
        playerTag: "#P3333333",
        method: UserActivityReminderMethod.DM,
        offsetMinutes: 60,
        isActive: true,
        surfaceChannelId: null,
      },
    ]);
    todoSnapshotServiceMock.listSnapshotsByPlayerTags.mockResolvedValue([
      snapshotRow({
        playerTag: "#P3333333",
        clanTag: "#QGRJ2222",
        clanName: "Current Clan",
        raidActive: true,
        raidEndsAt: new Date(nowMs + 30 * 60 * 1000),
        raidClanTag: "#PQL0289",
        raidClanName: null,
      }),
    ]);
    prismaMock.userActivityReminderDelivery.create.mockResolvedValue({ id: "delivery-raids-explicit" });
    const dispatch = {
      dispatchReminder: vi.fn().mockResolvedValue({
        status: "sent",
        messageId: "msg-raids-explicit",
        deliverySurface: "DM:123",
      }),
    };

    const counts = await runUserActivityReminderSchedulerCycle({
      client: {} as any,
      cocService: {} as any,
      dispatch: dispatch as any,
      nowMs,
      intervalMs: 60_000,
    });

    expect(counts).toEqual({
      evaluated: 1,
      fired: 1,
      deduped: 0,
      failed: 0,
    });
    expect(dispatch.dispatchReminder).toHaveBeenCalledWith(
      {},
      expect.objectContaining({
        reminderType: UserActivityReminderType.RAIDS,
        clanName: null,
        eventInstanceKey: `RAIDS:#PQL0289:${new Date(nowMs + 30 * 60 * 1000).getTime()}`,
      }),
    );
  });

  it("keeps GAMES ownership on current membership instead of inheriting cwlClanTag", async () => {
    const nowMs = Date.parse("2026-03-27T12:00:00.000Z");
    prismaMock.userActivityReminderRule.findMany.mockResolvedValue([
      {
        id: "rule-games-current",
        discordUserId: "111111111111111111",
        type: UserActivityReminderType.GAMES,
        playerTag: "#P4444444",
        method: UserActivityReminderMethod.DM,
        offsetMinutes: 60,
        isActive: true,
        surfaceChannelId: null,
      },
    ]);
    todoSnapshotServiceMock.listSnapshotsByPlayerTags.mockResolvedValue([
      snapshotRow({
        playerTag: "#P4444444",
        clanTag: "",
        clanName: "",
        cwlClanTag: "#QGRJ2222",
        cwlClanName: "CWL Clan",
        gamesActive: true,
        gamesEndsAt: new Date(nowMs + 30 * 60 * 1000),
        gamesCycleKey: "cycle-2026-03",
      }),
    ]);
    prismaMock.userActivityReminderDelivery.create.mockResolvedValue({ id: "delivery-games-current" });
    const dispatch = {
      dispatchReminder: vi.fn().mockResolvedValue({
        status: "sent",
        messageId: "msg-games-current",
        deliverySurface: "DM:123",
      }),
    };

    const counts = await runUserActivityReminderSchedulerCycle({
      client: {} as any,
      cocService: {} as any,
      dispatch: dispatch as any,
      nowMs,
      intervalMs: 60_000,
    });

    expect(counts).toEqual({
      evaluated: 1,
      fired: 1,
      deduped: 0,
      failed: 0,
    });
    expect(dispatch.dispatchReminder).toHaveBeenCalledWith(
      {},
      expect.objectContaining({
        reminderType: UserActivityReminderType.GAMES,
        clanName: null,
        eventInstanceKey: `GAMES:#P4444444:cycle-2026-03`,
      }),
    );
  });

  it("dedupes already-sent rule/event identities before dispatch", async () => {
    const nowMs = Date.parse("2026-03-27T12:00:00.000Z");
    prismaMock.userActivityReminderRule.findMany.mockResolvedValue([
      {
        id: "rule-raids",
        discordUserId: "111111111111111111",
        type: UserActivityReminderType.RAIDS,
        playerTag: "#P3333333",
        method: UserActivityReminderMethod.DM,
        offsetMinutes: 60,
        isActive: true,
        surfaceChannelId: null,
      },
    ]);
    todoSnapshotServiceMock.listSnapshotsByPlayerTags.mockResolvedValue([
      snapshotRow({
        playerTag: "#P3333333",
        clanTag: "#2QG2C08UP",
        clanName: "Raid Clan",
        raidActive: true,
        raidEndsAt: new Date(nowMs + 30 * 60 * 1000),
      }),
    ]);
    prismaMock.userActivityReminderDelivery.create.mockRejectedValue({ code: "P2002" });
    const dispatch = {
      dispatchReminder: vi.fn(),
    };

    const counts = await runUserActivityReminderSchedulerCycle({
      client: {} as any,
      cocService: {} as any,
      dispatch: dispatch as any,
      nowMs,
      intervalMs: 60_000,
    });

    expect(counts).toEqual({
      evaluated: 1,
      fired: 0,
      deduped: 1,
      failed: 0,
    });
    expect(dispatch.dispatchReminder).not.toHaveBeenCalled();
  });

  it("does not redispatch a claimed reminder after dispatch succeeds but delivery persistence fails", async () => {
    const nowMs = Date.parse("2026-03-27T12:00:00.000Z");
    prismaMock.userActivityReminderRule.findMany.mockResolvedValue([
      {
        id: "rule-raids-after-dispatch",
        discordUserId: "111111111111111111",
        type: UserActivityReminderType.RAIDS,
        playerTag: "#P3333333",
        method: UserActivityReminderMethod.DM,
        offsetMinutes: 60,
        isActive: true,
        surfaceChannelId: null,
      },
    ]);
    todoSnapshotServiceMock.listSnapshotsByPlayerTags.mockResolvedValue([
      snapshotRow({
        playerTag: "#P3333333",
        clanTag: "#2QG2C08UP",
        clanName: "Raid Clan",
        raidActive: true,
        raidEndsAt: new Date(nowMs + 30 * 60 * 1000),
      }),
    ]);
    prismaMock.userActivityReminderDelivery.create
      .mockResolvedValueOnce({ id: "delivery-claimed" })
      .mockRejectedValueOnce({ code: "P2002" });
    prismaMock.userActivityReminderDelivery.update.mockRejectedValueOnce({
      code: "P2024",
    });
    const dispatch = {
      dispatchReminder: vi.fn().mockResolvedValue({
        status: "sent",
        messageId: "msg-delivered",
        deliverySurface: "DM:111111111111111111",
      }),
    };

    await expect(
      runUserActivityReminderSchedulerCycle({
        client: {} as any,
        cocService: {} as any,
        dispatch: dispatch as any,
        nowMs,
        intervalMs: 60_000,
      }),
    ).rejects.toMatchObject({ code: "P2024" });

    const retryCounts = await runUserActivityReminderSchedulerCycle({
      client: {} as any,
      cocService: {} as any,
      dispatch: dispatch as any,
      nowMs: nowMs + 60_000,
      intervalMs: 60_000,
    });

    expect(retryCounts).toEqual({
      evaluated: 1,
      fired: 0,
      deduped: 1,
      failed: 0,
    });
    expect(dispatch.dispatchReminder).toHaveBeenCalledTimes(1);
  });

  it("skips due reminders when targeted activity is already completed for each type", async () => {
    const nowMs = Date.parse("2026-03-27T12:00:00.000Z");
    prismaMock.userActivityReminderRule.findMany.mockResolvedValue([
      {
        id: "rule-war-complete",
        discordUserId: "111111111111111111",
        type: UserActivityReminderType.WAR,
        playerTag: "#PWARDONE",
        method: UserActivityReminderMethod.DM,
        offsetMinutes: 60,
        isActive: true,
        surfaceChannelId: null,
      },
      {
        id: "rule-cwl-complete",
        discordUserId: "111111111111111111",
        type: UserActivityReminderType.CWL,
        playerTag: "#PCWLDONE",
        method: UserActivityReminderMethod.DM,
        offsetMinutes: 60,
        isActive: true,
        surfaceChannelId: null,
      },
      {
        id: "rule-raids-complete",
        discordUserId: "111111111111111111",
        type: UserActivityReminderType.RAIDS,
        playerTag: "#PRAIDDONE",
        method: UserActivityReminderMethod.DM,
        offsetMinutes: 60,
        isActive: true,
        surfaceChannelId: null,
      },
      {
        id: "rule-games-complete",
        discordUserId: "111111111111111111",
        type: UserActivityReminderType.GAMES,
        playerTag: "#PGAMESDONE",
        method: UserActivityReminderMethod.DM,
        offsetMinutes: 60,
        isActive: true,
        surfaceChannelId: null,
      },
    ]);
    prismaMock.currentWar.findMany.mockResolvedValue([
      {
        clanTag: "#PYLQ0289",
        warId: 991,
        startTime: new Date(nowMs - 6 * 60 * 60 * 1000),
        endTime: new Date(nowMs + 30 * 60 * 1000),
        state: "inWar",
        updatedAt: new Date(nowMs),
      },
    ]);
    todoSnapshotServiceMock.listSnapshotsByPlayerTags.mockResolvedValue([
      snapshotRow({
        playerTag: "#PWARDONE",
        warActive: true,
        warAttacksUsed: 2,
        warAttacksMax: 2,
        warEndsAt: new Date(nowMs + 30 * 60 * 1000),
      }),
      snapshotRow({
        playerTag: "#PCWLDONE",
        cwlActive: true,
        cwlAttacksUsed: 1,
        cwlAttacksMax: 1,
        cwlEndsAt: new Date(nowMs + 30 * 60 * 1000),
      }),
      snapshotRow({
        playerTag: "#PRAIDDONE",
        raidActive: true,
        raidAttacksUsed: 6,
        raidAttacksMax: 6,
        raidEndsAt: new Date(nowMs + 30 * 60 * 1000),
      }),
      snapshotRow({
        playerTag: "#PGAMESDONE",
        gamesActive: true,
        gamesPoints: 4000,
        gamesTarget: 4000,
        gamesEndsAt: new Date(nowMs + 30 * 60 * 1000),
        gamesCycleKey: "cycle-2026-03",
      }),
    ]);
    prismaMock.userActivityReminderDelivery.create
      .mockResolvedValueOnce({ id: "delivery-complete-1" })
      .mockResolvedValueOnce({ id: "delivery-complete-2" })
      .mockResolvedValueOnce({ id: "delivery-complete-3" })
      .mockResolvedValueOnce({ id: "delivery-complete-4" });
    const dispatch = {
      dispatchReminder: vi.fn(),
    };

    const counts = await runUserActivityReminderSchedulerCycle({
      client: {} as any,
      cocService: {} as any,
      dispatch: dispatch as any,
      nowMs,
      intervalMs: 60_000,
    });

    expect(counts).toEqual({
      evaluated: 4,
      fired: 0,
      deduped: 0,
      failed: 0,
    });
    expect(dispatch.dispatchReminder).not.toHaveBeenCalled();
    expect(prismaMock.userActivityReminderDelivery.update).toHaveBeenCalledTimes(4);
    const updateData = prismaMock.userActivityReminderDelivery.update.mock.calls.map(
      (call: any[]) => call[0]?.data,
    );
    expect(updateData).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          deliveryStatus: UserActivityReminderDeliveryStatus.SKIPPED,
          errorMessage: "completed_before_send:WAR:2/2",
        }),
        expect.objectContaining({
          deliveryStatus: UserActivityReminderDeliveryStatus.SKIPPED,
          errorMessage: "completed_before_send:CWL:1/1",
        }),
        expect.objectContaining({
          deliveryStatus: UserActivityReminderDeliveryStatus.SKIPPED,
          errorMessage: "completed_before_send:RAIDS:6/6",
        }),
        expect.objectContaining({
          deliveryStatus: UserActivityReminderDeliveryStatus.SKIPPED,
          errorMessage: "completed_before_send:GAMES:4000/4000",
        }),
      ]),
    );
  });

  it("does not resurrect a completion-skipped reminder for the same rule and event identity", async () => {
    const nowMs = Date.parse("2026-03-27T12:00:00.000Z");
    prismaMock.userActivityReminderRule.findMany.mockResolvedValue([
      {
        id: "rule-raids",
        discordUserId: "111111111111111111",
        type: UserActivityReminderType.RAIDS,
        playerTag: "#P3333333",
        method: UserActivityReminderMethod.DM,
        offsetMinutes: 60,
        isActive: true,
        surfaceChannelId: null,
      },
    ]);
    const firstSnapshot = snapshotRow({
      playerTag: "#P3333333",
      clanTag: "#2QG2C08UP",
      clanName: "Raid Clan",
      raidActive: true,
      raidAttacksUsed: 6,
      raidAttacksMax: 6,
      raidEndsAt: new Date(nowMs + 30 * 60 * 1000),
    });
    const secondSnapshot = snapshotRow({
      playerTag: "#P3333333",
      clanTag: "#2QG2C08UP",
      clanName: "Raid Clan",
      raidActive: true,
      raidAttacksUsed: 2,
      raidAttacksMax: 6,
      raidEndsAt: new Date(nowMs + 30 * 60 * 1000),
    });
    todoSnapshotServiceMock.listSnapshotsByPlayerTags
      .mockResolvedValueOnce([firstSnapshot])
      .mockResolvedValueOnce([secondSnapshot]);
    prismaMock.userActivityReminderDelivery.create
      .mockResolvedValueOnce({ id: "delivery-complete-1" })
      .mockRejectedValueOnce({ code: "P2002" });
    const dispatch = {
      dispatchReminder: vi.fn(),
    };

    const firstCounts = await runUserActivityReminderSchedulerCycle({
      client: {} as any,
      cocService: {} as any,
      dispatch: dispatch as any,
      nowMs,
      intervalMs: 60_000,
    });
    const secondCounts = await runUserActivityReminderSchedulerCycle({
      client: {} as any,
      cocService: {} as any,
      dispatch: dispatch as any,
      nowMs,
      intervalMs: 60_000,
    });

    expect(firstCounts).toEqual({
      evaluated: 1,
      fired: 0,
      deduped: 0,
      failed: 0,
    });
    expect(secondCounts).toEqual({
      evaluated: 1,
      fired: 0,
      deduped: 1,
      failed: 0,
    });
    expect(prismaMock.userActivityReminderDelivery.update).toHaveBeenCalledWith({
      where: { id: "delivery-complete-1" },
      data: {
        deliveryStatus: UserActivityReminderDeliveryStatus.SKIPPED,
        errorMessage: "completed_before_send:RAIDS:6/6",
      },
    });
    expect(dispatch.dispatchReminder).not.toHaveBeenCalled();
  });

  it("fires when trigger window crossed or late before end, but never after end", () => {
    const endMs = Date.parse("2026-03-27T14:00:00.000Z");

    expect(
      shouldReminderOffsetFireForTest({
        nowMs: endMs - 30 * 60 * 1000,
        intervalMs: 60_000,
        eventEndsAtMs: endMs,
        offsetMinutes: 30,
      }),
    ).toBe(true);
    expect(
      shouldReminderOffsetFireForTest({
        nowMs: endMs - 5 * 60 * 1000,
        intervalMs: 60_000,
        eventEndsAtMs: endMs,
        offsetMinutes: 30,
      }),
    ).toBe(true);
    expect(
      shouldReminderOffsetFireForTest({
        nowMs: endMs + 1,
        intervalMs: 60_000,
        eventEndsAtMs: endMs,
        offsetMinutes: 30,
      }),
    ).toBe(false);
  });
});
