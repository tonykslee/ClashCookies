import { runtimeLifecycle } from "../src/services/RuntimeLifecycle";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ReminderDispatchStatus, ReminderTargetClanType, ReminderType } from "@prisma/client";
import { ActivityService } from "../src/services/ActivityService";
import { playerCurrentService } from "../src/services/PlayerCurrentService";
import { resolveTrackedClanGuildConfig } from "../src/services/TrackedClanGuildConfigService";

const prismaMock = vi.hoisted(() => ({
  reminder: {
    findMany: vi.fn(),
  },
  reminderFireLog: {
    create: vi.fn(),
    findUnique: vi.fn(),
    updateMany: vi.fn(),
    update: vi.fn(),
  },
  maintenanceWindowRuntimeState: {
    findUnique: vi.fn(),
    upsert: vi.fn(),
  },
  currentWar: {
    findMany: vi.fn(),
    findFirst: vi.fn(),
  },
  todoPlayerSnapshot: {
    findMany: vi.fn(),
  },
  trackedClan: {
    findMany: vi.fn(),
  },
  raidTrackedClan: {
    findMany: vi.fn(),
  },
  cwlTrackedClan: {
    findMany: vi.fn(),
  },
}));

vi.mock("../src/prisma", () => ({
  prisma: prismaMock,
}));

vi.mock("../src/services/CwlRegistryService", () => ({
  resolveCurrentCwlSeasonKey: vi.fn(() => "2026-04"),
}));

import {
  buildReminderDedupeKey,
  REMINDER_DISPATCH_CLAIM_LEASE_MS,
  ReminderSchedulerService,
  fireBattleDayTransitionWar24hRemindersForClan,
  runReminderSchedulerCycle,
  resetReminderRetryWindowExpiredLogStateForTest,
  shouldReminderOffsetFireForTest,
  shouldLogReminderRetryWindowExpiredForTest,
} from "../src/services/reminders/ReminderSchedulerService";
import { dozzleConsoleSink } from "../src/helper/dozzleLogger";
import { warStartupReconciliationGate } from "../src/services/WarStartupReconciliationGate";

function setTodoSnapshotRows(input: {
  cwlRows?: Array<{
    cwlClanTag: string | null;
    cwlClanName: string | null;
    cwlPhase: string | null;
    cwlEndsAt: Date | null;
    lastUpdatedAt?: Date;
    updatedAt: Date;
  }>;
  timedRows?: Array<{
    clanTag: string | null;
    clanName: string | null;
    raidClanTag?: string | null;
    raidClanName?: string | null;
    cwlClanTag: string | null;
    cwlClanName: string | null;
    raidActive: boolean;
    raidEndsAt: Date | null;
    gamesActive: boolean;
    gamesEndsAt: Date | null;
    updatedAt: Date;
  }>;
}) {
  const cwlRows = input.cwlRows ?? [];
  const timedRows = input.timedRows ?? [];
  prismaMock.todoPlayerSnapshot.findMany.mockImplementation(async (args: any) => {
    if (args?.select?.cwlPhase) return filterTodoSnapshotRows(cwlRows, args?.where);
    if (args?.select?.raidActive || args?.select?.gamesActive) return filterTodoSnapshotRows(timedRows, args?.where);
    return [];
  });
}

function filterTodoSnapshotRows<T extends Record<string, any>>(rows: T[], where: any): T[] {
  if (!where || Object.keys(where).length === 0) return rows;
  if (Array.isArray(where.OR) && where.OR.length > 0) {
    return rows.filter((row) => where.OR.some((clause: any) => matchesTodoSnapshotClause(row, clause)));
  }
  return rows.filter((row) => matchesTodoSnapshotClause(row, where));
}

function matchesTodoSnapshotClause(row: Record<string, any>, clause: any): boolean {
  if (!clause || typeof clause !== "object") return true;
  if (clause.cwlActive === true && row.cwlActive === false) return false;
  if (clause.raidActive === true && row.raidActive === false) return false;
  if (clause.gamesActive === true && row.gamesActive === false) return false;
  if (clause.clanTag?.in && !clause.clanTag.in.includes(row.clanTag)) return false;
  if (clause.cwlClanTag?.in && !clause.cwlClanTag.in.includes(row.cwlClanTag)) return false;
  if (clause.raidClanTag?.in && !clause.raidClanTag.in.includes(row.raidClanTag)) return false;
  return true;
}

describe("ReminderSchedulerService v1 trigger semantics", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prismaMock.reminderFireLog.findUnique.mockResolvedValue(null);
    prismaMock.reminderFireLog.updateMany.mockResolvedValue({ count: 0 });
    prismaMock.reminderFireLog.update.mockResolvedValue({});
    prismaMock.maintenanceWindowRuntimeState.findUnique.mockResolvedValue(null);
    prismaMock.maintenanceWindowRuntimeState.upsert.mockResolvedValue({});
    prismaMock.currentWar.findMany.mockResolvedValue([]);
    prismaMock.trackedClan.findMany.mockResolvedValue([]);
    prismaMock.raidTrackedClan.findMany.mockReset();
    prismaMock.raidTrackedClan.findMany.mockImplementation(async () => []);
    prismaMock.cwlTrackedClan.findMany.mockResolvedValue([]);
    setTodoSnapshotRows({});
  });

  it("uses WAR_CWL war end time (not preparation boundary) for trigger eligibility", async () => {
    const nowMs = Date.parse("2026-04-05T00:00:00.000Z");
    prismaMock.reminder.findMany.mockResolvedValue([
      {
        id: "rem-war",
        guildId: "guild-1",
        channelId: "channel-1",
        type: ReminderType.WAR_CWL,
        isEnabled: true,
        times: [{ offsetSeconds: 15 * 60 }],
        targetClans: [{ clanTag: "#PYLQ0289", clanType: "FWA" }],
      },
    ]);
    prismaMock.currentWar.findMany.mockResolvedValue([
      {
        clanTag: "#PYLQ0289",
        clanName: "War Clan",
        warId: 901,
        state: "preparation",
        startTime: new Date(nowMs + 10 * 60 * 1000),
        endTime: new Date(nowMs + 24 * 60 * 60 * 1000 + 10 * 60 * 1000),
        updatedAt: new Date(nowMs),
      },
    ]);
    prismaMock.trackedClan.findMany.mockResolvedValue([{ tag: "#PYLQ0289", name: "War Clan" }]);
    const dispatch = {
      dispatchReminder: vi.fn(),
    };

    const counts = await runReminderSchedulerCycle({
      client: {} as any,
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
  });

  it("fires WAR_CWL, RAIDS, and GAMES by end-time context with per-clan independent evaluation", async () => {
    const nowMs = Date.parse("2026-04-05T00:00:00.000Z");
    prismaMock.reminder.findMany.mockResolvedValue([
      {
        id: "rem-war",
        guildId: "guild-1",
        channelId: "channel-war",
        type: ReminderType.WAR_CWL,
        isEnabled: true,
        times: [{ offsetSeconds: 60 * 60 }],
        targetClans: [{ clanTag: "#PYLQ0289", clanType: "FWA" }],
      },
      {
        id: "rem-raids",
        guildId: "guild-1",
        channelId: "channel-raids",
        type: ReminderType.RAIDS,
        isEnabled: true,
        times: [{ offsetSeconds: 60 * 60 }],
        targetClans: [
          { clanTag: "#QGRJ2222", clanType: "FWA" },
          { clanTag: "#2QG2C08UP", clanType: "FWA" },
        ],
      },
      {
        id: "rem-games",
        guildId: "guild-1",
        channelId: "channel-games",
        type: ReminderType.GAMES,
        isEnabled: true,
        times: [{ offsetSeconds: 60 * 60 }],
        targetClans: [{ clanTag: "#P2YLC8R0", clanType: "FWA" }],
      },
    ]);
    prismaMock.currentWar.findMany.mockResolvedValue([
      {
        clanTag: "#PYLQ0289",
        clanName: "War Clan",
        warId: 902,
        state: "inWar",
        startTime: new Date(nowMs - 6 * 60 * 60 * 1000),
        endTime: new Date(nowMs + 60 * 60 * 1000),
        updatedAt: new Date(nowMs),
      },
    ]);
    setTodoSnapshotRows({
      timedRows: [
        {
          clanTag: "#OTHER0001",
          clanName: "Current Clan",
          raidClanTag: "#QGRJ2222",
          raidClanName: "Raid Clan 1",
          cwlClanTag: null,
          cwlClanName: null,
          raidActive: true,
          raidEndsAt: new Date(nowMs + 60 * 60 * 1000),
          gamesActive: false,
          gamesEndsAt: null,
          updatedAt: new Date(nowMs),
        },
        {
          clanTag: "#2QG2C08UP",
          clanName: "Raid Clan 2",
          raidClanTag: null,
          raidClanName: null,
          cwlClanTag: null,
          cwlClanName: null,
          raidActive: false,
          raidEndsAt: new Date(nowMs + 60 * 60 * 1000),
          gamesActive: false,
          gamesEndsAt: null,
          updatedAt: new Date(nowMs),
        },
        {
          clanTag: "#P2YLC8R0",
          clanName: "Games Clan",
          cwlClanTag: null,
          cwlClanName: null,
          raidActive: false,
          raidEndsAt: null,
          gamesActive: true,
          gamesEndsAt: new Date(nowMs + 60 * 60 * 1000),
          updatedAt: new Date(nowMs),
        },
      ],
    });
    prismaMock.trackedClan.findMany.mockResolvedValue([
      { tag: "#PYLQ0289", name: "War Clan" },
      { tag: "#QGRJ2222", name: "Raid Clan 1" },
      { tag: "#2QG2C08UP", name: "Raid Clan 2" },
      { tag: "#P2YLC8R0", name: "Games Clan" },
    ]);
    let fireIndex = 0;
    prismaMock.reminderFireLog.create.mockImplementation(async () => {
      fireIndex += 1;
      return { id: `fire-${fireIndex}` };
    });
    const dispatch = {
      dispatchReminder: vi.fn().mockResolvedValue({
        status: "sent",
        messageId: "msg-1",
      }),
    };

    const counts = await runReminderSchedulerCycle({
      client: {} as any,
      dispatch: dispatch as any,
      nowMs,
      intervalMs: 60_000,
    });

    expect(counts).toEqual({
      evaluated: 3,
      fired: 3,
      deduped: 0,
      failed: 0,
    });
    expect(dispatch.dispatchReminder).toHaveBeenCalledTimes(3);
    const payloads = dispatch.dispatchReminder.mock.calls.map(([, payload]) => payload);
    expect(payloads.map((payload: any) => payload.clanTag).sort()).toEqual([
      "#P2YLC8R0",
      "#PYLQ0289",
      "#QGRJ2222",
    ]);
    expect(payloads.find((payload: any) => payload.clanTag === "#QGRJ2222")).toEqual(
      expect.objectContaining({ clanName: "Raid Clan 1" }),
    );
  });

  it("keeps RAID ownership on the persisted raid clan and GAMES ownership on current membership for a moved player", async () => {
    const nowMs = Date.parse("2026-04-05T00:00:00.000Z");
    prismaMock.reminder.findMany.mockResolvedValue([
      {
        id: "rem-raids",
        guildId: "guild-1",
        channelId: "channel-raids",
        type: ReminderType.RAIDS,
        isEnabled: true,
        times: [{ offsetSeconds: 60 * 60 }],
        targetClans: [{ clanTag: "#PQL0289", clanType: "FWA" }],
      },
      {
        id: "rem-games",
        guildId: "guild-1",
        channelId: "channel-games",
        type: ReminderType.GAMES,
        isEnabled: true,
        times: [{ offsetSeconds: 60 * 60 }],
        targetClans: [{ clanTag: "#QGRJ2222", clanType: "FWA" }],
      },
    ]);
    prismaMock.currentWar.findMany.mockResolvedValue([]);
    prismaMock.trackedClan.findMany.mockImplementation(async ({ where }: any) =>
      [
        { tag: "#QGRJ2222", name: "Current Clan B" },
      ].filter((row) => !where?.tag?.in || where.tag.in.includes(row.tag)),
    );
    prismaMock.raidTrackedClan.findMany.mockImplementation(async ({ where }: any) =>
      [
        { clanTag: "#PQL0289", name: "Raid Clan A" },
      ].filter((row) => !where?.clanTag?.in || where.clanTag.in.includes(row.clanTag)),
    );
    setTodoSnapshotRows({
      timedRows: [
        {
          clanTag: "#QGRJ2222",
          clanName: "Current Clan B",
          raidClanTag: "#PQL0289",
          raidClanName: null,
          cwlClanTag: null,
          cwlClanName: null,
          raidActive: true,
          raidEndsAt: new Date(nowMs + 60 * 60 * 1000),
          gamesActive: true,
          gamesEndsAt: new Date(nowMs + 60 * 60 * 1000),
          updatedAt: new Date(nowMs),
        },
      ],
    });
    let fireIndex = 0;
    prismaMock.reminderFireLog.create.mockImplementation(async () => {
      fireIndex += 1;
      return { id: `fire-moved-${fireIndex}` };
    });
    const dispatch = {
      dispatchReminder: vi.fn().mockResolvedValue({
        status: "sent",
        messageId: "msg-moved",
      }),
    };

    const counts = await runReminderSchedulerCycle({
      client: {} as any,
      dispatch: dispatch as any,
      nowMs,
      intervalMs: 60_000,
    });

    expect(counts).toEqual({
      evaluated: 2,
      fired: 2,
      deduped: 0,
      failed: 0,
    });
    expect(prismaMock.todoPlayerSnapshot.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          OR: expect.arrayContaining([
            expect.objectContaining({ raidClanTag: { in: ["#PQL0289", "#QGRJ2222"] } }),
          ]),
        }),
      }),
    );
    expect(dispatch.dispatchReminder).toHaveBeenCalledTimes(2);
    expect(dispatch.dispatchReminder).toHaveBeenCalledWith(
      {},
      expect.objectContaining({
        type: ReminderType.RAIDS,
        clanTag: "#PQL0289",
        clanName: "Raid Clan A",
      }),
    );
    expect(dispatch.dispatchReminder).toHaveBeenCalledWith(
      {},
      expect.objectContaining({
        type: ReminderType.GAMES,
        clanTag: "#QGRJ2222",
        clanName: "Current Clan B",
      }),
    );
    const payloads = dispatch.dispatchReminder.mock.calls.map(([, payload]) => payload);
    expect(
      payloads.some((payload: any) => payload.type === ReminderType.RAIDS && payload.clanTag === "#QGRJ2222"),
    ).toBe(false);
    expect(
      payloads.some((payload: any) => payload.type === ReminderType.GAMES && payload.clanTag === "#PQL0289"),
    ).toBe(false);
  });

  it("does not let a GAMES-only reminder pick up raidClanTag ownership for a moved player", async () => {
    const nowMs = Date.parse("2026-04-05T00:00:00.000Z");
    prismaMock.reminder.findMany.mockResolvedValue([
      {
        id: "rem-games-raid-isolation",
        guildId: "guild-1",
        channelId: "channel-games",
        type: ReminderType.GAMES,
        isEnabled: true,
        times: [{ offsetSeconds: 60 * 60 }],
        targetClans: [{ clanTag: "#PQL0289", clanType: "FWA" }],
      },
    ]);
    prismaMock.currentWar.findMany.mockResolvedValue([]);
    prismaMock.trackedClan.findMany.mockImplementation(async ({ where }: any) =>
      [{ tag: "#PQL0289", name: "Raid Clan A" }].filter((row) => !where?.tag?.in || where.tag.in.includes(row.tag)),
    );
    prismaMock.raidTrackedClan.findMany.mockImplementation(async ({ where }: any) =>
      [{ clanTag: "#PQL0289", name: "Raid Clan A" }].filter(
        (row) => !where?.clanTag?.in || where.clanTag.in.includes(row.clanTag),
      ),
    );
    setTodoSnapshotRows({
      timedRows: [
        {
          clanTag: "#QGRJ2222",
          clanName: "Current Clan B",
          raidClanTag: "#PQL0289",
          raidClanName: "Raid Clan A",
          cwlClanTag: null,
          cwlClanName: null,
          raidActive: true,
          raidEndsAt: new Date(nowMs + 60 * 60 * 1000),
          gamesActive: true,
          gamesEndsAt: new Date(nowMs + 60 * 60 * 1000),
          updatedAt: new Date(nowMs),
        },
      ],
    });
    const dispatch = {
      dispatchReminder: vi.fn().mockResolvedValue({
        status: "sent",
        messageId: "msg-games-raid-isolation",
      }),
    };

    const counts = await runReminderSchedulerCycle({
      client: {} as any,
      dispatch: dispatch as any,
      nowMs,
      intervalMs: 60_000,
    });

    expect(counts).toEqual({
      evaluated: 0,
      fired: 0,
      deduped: 0,
      failed: 0,
    });
    expect(prismaMock.todoPlayerSnapshot.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          OR: expect.arrayContaining([
            expect.objectContaining({ raidClanTag: { in: ["#PQL0289"] } }),
          ]),
        }),
      }),
    );
    expect(dispatch.dispatchReminder).not.toHaveBeenCalled();
    expect(
      dispatch.dispatchReminder.mock.calls.some(
        ([, payload]: any[]) => payload.type === ReminderType.GAMES && payload.clanTag === "#PQL0289",
      ),
    ).toBe(false);
  });

  it("selects a moved player's persisted raid clan through raidClanTag for RAID-only reminders", async () => {
    const nowMs = Date.parse("2026-04-05T00:00:00.000Z");
    prismaMock.reminder.findMany.mockResolvedValue([
      {
        id: "rem-raids-only",
        guildId: "guild-1",
        channelId: "channel-raids",
        type: ReminderType.RAIDS,
        isEnabled: true,
        times: [{ offsetSeconds: 60 * 60 }],
        targetClans: [{ clanTag: "#PQL0289", clanType: "FWA" }],
      },
    ]);
    prismaMock.currentWar.findMany.mockResolvedValue([]);
    prismaMock.trackedClan.findMany.mockImplementation(async ({ where }: any) =>
      [{ tag: "#PQL0289", name: "Raid Clan A" }].filter(
        (row) => !where?.tag?.in || where.tag.in.includes(row.tag),
      ),
    );
    prismaMock.raidTrackedClan.findMany.mockImplementation(async ({ where }: any) =>
      [{ clanTag: "#PQL0289", name: "Raid Registry A" }].filter(
        (row) => !where?.clanTag?.in || where.clanTag.in.includes(row.clanTag),
      ),
    );
    setTodoSnapshotRows({
      timedRows: [
        {
          clanTag: "#QGRJ2222",
          clanName: "Current Clan B",
          raidClanTag: "#PQL0289",
          raidClanName: null,
          cwlClanTag: null,
          cwlClanName: null,
          raidActive: true,
          raidEndsAt: new Date(nowMs + 60 * 60 * 1000),
          gamesActive: false,
          gamesEndsAt: null,
          updatedAt: new Date(nowMs),
        },
      ],
    });
    const dispatch = {
      dispatchReminder: vi.fn().mockResolvedValue({
        status: "sent",
        messageId: "msg-raids-only",
      }),
    };

    const counts = await runReminderSchedulerCycle({
      client: {} as any,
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
    expect(prismaMock.todoPlayerSnapshot.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          OR: expect.arrayContaining([
            expect.objectContaining({ raidClanTag: { in: ["#PQL0289"] } }),
          ]),
        }),
      }),
    );
    expect(dispatch.dispatchReminder).toHaveBeenCalledTimes(1);
    expect(dispatch.dispatchReminder).toHaveBeenCalledWith(
      {},
      expect.objectContaining({
        type: ReminderType.RAIDS,
        clanTag: "#PQL0289",
        clanName: "Raid Clan A",
      }),
    );
    expect(
      dispatch.dispatchReminder.mock.calls.some(
        ([, payload]: any[]) => payload.type === ReminderType.RAIDS && payload.clanTag === "#QGRJ2222",
      ),
    ).toBe(false);
  });

  it("prefers configured tracked-clan names for explicit RAID owners over current-membership names", async () => {
    const nowMs = Date.parse("2026-04-05T00:00:00.000Z");
    prismaMock.reminder.findMany.mockResolvedValue([
      {
        id: "rem-raids-explicit",
        guildId: "guild-1",
        channelId: "channel-raids",
        type: ReminderType.RAIDS,
        isEnabled: true,
        times: [{ offsetSeconds: 60 * 60 }],
        targetClans: [{ clanTag: "#PQL0289", clanType: "FWA" }],
      },
    ]);
    prismaMock.currentWar.findMany.mockResolvedValue([]);
    prismaMock.trackedClan.findMany.mockImplementation(async ({ where }: any) =>
      [{ tag: "#PQL0289", name: "Configured Raid Clan" }].filter(
        (row) => !where?.tag?.in || where.tag.in.includes(row.tag),
      ),
    );
    prismaMock.raidTrackedClan.findMany.mockImplementation(async ({ where }: any) =>
      [{ clanTag: "#PQL0289", name: "Raid Registry Clan" }].filter(
        (row) => !where?.clanTag?.in || where.clanTag.in.includes(row.clanTag),
      ),
    );
    setTodoSnapshotRows({
      timedRows: [
        {
          clanTag: "#PQL0289",
          clanName: "Stale Membership Label",
          raidClanTag: "#PQL0289",
          raidClanName: null,
          cwlClanTag: null,
          cwlClanName: null,
          raidActive: true,
          raidEndsAt: new Date(nowMs + 60 * 60 * 1000),
          gamesActive: false,
          gamesEndsAt: null,
          updatedAt: new Date(nowMs),
        },
      ],
    });
    const dispatch = {
      dispatchReminder: vi.fn().mockResolvedValue({
        status: "sent",
        messageId: "msg-raids-explicit",
      }),
    };

    await runReminderSchedulerCycle({
      client: {} as any,
      dispatch: dispatch as any,
      nowMs,
      intervalMs: 60_000,
    });

    expect(dispatch.dispatchReminder).toHaveBeenCalledWith(
      {},
      expect.objectContaining({
        type: ReminderType.RAIDS,
        clanTag: "#PQL0289",
        clanName: "Configured Raid Clan",
      }),
    );
    expect(
      dispatch.dispatchReminder.mock.calls.some(
        ([, payload]: any[]) => payload.clanName === "Stale Membership Label",
      ),
    ).toBe(false);
  });

  it("prefers configured tracked-clan names for legacy RAID owners before legacy membership names", async () => {
    const nowMs = Date.parse("2026-04-05T00:00:00.000Z");
    prismaMock.reminder.findMany.mockResolvedValue([
      {
        id: "rem-raids-legacy-configured",
        guildId: "guild-1",
        channelId: "channel-raids",
        type: ReminderType.RAIDS,
        isEnabled: true,
        times: [{ offsetSeconds: 60 * 60 }],
        targetClans: [{ clanTag: "#PQL0289", clanType: "FWA" }],
      },
    ]);
    prismaMock.currentWar.findMany.mockResolvedValue([]);
    prismaMock.trackedClan.findMany.mockImplementation(async ({ where }: any) =>
      [{ tag: "#PQL0289", name: "Configured Raid Clan" }].filter(
        (row) => !where?.tag?.in || where.tag.in.includes(row.tag),
      ),
    );
    prismaMock.raidTrackedClan.findMany.mockImplementation(async ({ where }: any) =>
      [{ clanTag: "#PQL0289", name: "Raid Registry Clan" }].filter(
        (row) => !where?.clanTag?.in || where.clanTag.in.includes(row.clanTag),
      ),
    );
    setTodoSnapshotRows({
      timedRows: [
        {
          clanTag: "#PQL0289",
          clanName: "Legacy Membership Label",
          raidClanTag: null,
          raidClanName: null,
          cwlClanTag: null,
          cwlClanName: null,
          raidActive: true,
          raidEndsAt: new Date(nowMs + 60 * 60 * 1000),
          gamesActive: false,
          gamesEndsAt: null,
          updatedAt: new Date(nowMs),
        },
      ],
    });
    const dispatch = {
      dispatchReminder: vi.fn().mockResolvedValue({
        status: "sent",
        messageId: "msg-raids-legacy-configured",
      }),
    };

    await runReminderSchedulerCycle({
      client: {} as any,
      dispatch: dispatch as any,
      nowMs,
      intervalMs: 60_000,
    });

    expect(dispatch.dispatchReminder).toHaveBeenCalledWith(
      {},
      expect.objectContaining({
        type: ReminderType.RAIDS,
        clanTag: "#PQL0289",
        clanName: "Configured Raid Clan",
      }),
    );
    expect(
      dispatch.dispatchReminder.mock.calls.some(
        ([, payload]: any[]) => payload.clanName === "Legacy Membership Label",
      ),
    ).toBe(false);
  });

  it("uses legacy membership names only when no configured RAID name exists", async () => {
    const nowMs = Date.parse("2026-04-05T00:00:00.000Z");
    prismaMock.reminder.findMany.mockResolvedValue([
      {
        id: "rem-raids-legacy-membership",
        guildId: "guild-1",
        channelId: "channel-raids",
        type: ReminderType.RAIDS,
        isEnabled: true,
        times: [{ offsetSeconds: 60 * 60 }],
        targetClans: [{ clanTag: "#2QG2C08UP", clanType: "FWA" }],
      },
    ]);
    prismaMock.currentWar.findMany.mockResolvedValue([]);
    prismaMock.trackedClan.findMany.mockImplementation(async ({ where }: any) =>
      [].filter((row) => !where?.tag?.in || where.tag.in.includes(row.tag)),
    );
    prismaMock.raidTrackedClan.findMany.mockImplementation(async ({ where }: any) =>
      [].filter((row) => !where?.clanTag?.in || where.clanTag.in.includes(row.clanTag)),
    );
    setTodoSnapshotRows({
      timedRows: [
        {
          clanTag: "#2QG2C08UP",
          clanName: "Legacy Membership Label",
          raidClanTag: null,
          raidClanName: null,
          cwlClanTag: null,
          cwlClanName: null,
          raidActive: true,
          raidEndsAt: new Date(nowMs + 60 * 60 * 1000),
          gamesActive: false,
          gamesEndsAt: null,
          updatedAt: new Date(nowMs),
        },
      ],
    });
    const dispatch = {
      dispatchReminder: vi.fn().mockResolvedValue({
        status: "sent",
        messageId: "msg-raids-legacy-membership",
      }),
    };

    await runReminderSchedulerCycle({
      client: {} as any,
      dispatch: dispatch as any,
      nowMs,
      intervalMs: 60_000,
    });

    expect(dispatch.dispatchReminder).toHaveBeenCalledWith(
      {},
      expect.objectContaining({
        type: ReminderType.RAIDS,
        clanTag: "#2QG2C08UP",
        clanName: "Legacy Membership Label",
      }),
    );
  });

  it("does not dispatch RAID reminders from inactive persisted raid hints", async () => {
    const nowMs = Date.parse("2026-04-05T00:00:00.000Z");
    prismaMock.reminder.findMany.mockResolvedValue([
      {
        id: "rem-raids-inactive",
        guildId: "guild-1",
        channelId: "channel-raids",
        type: ReminderType.RAIDS,
        isEnabled: true,
        times: [{ offsetSeconds: 60 * 60 }],
        targetClans: [{ clanTag: "#PQL0289", clanType: "FWA" }],
      },
    ]);
    prismaMock.currentWar.findMany.mockResolvedValue([]);
    prismaMock.trackedClan.findMany.mockResolvedValue([{ tag: "#PQL0289", name: "Configured Raid Clan" }]);
    prismaMock.raidTrackedClan.findMany.mockResolvedValue([{ clanTag: "#PQL0289", name: "Raid Registry Clan" }]);
    setTodoSnapshotRows({
      timedRows: [
        {
          clanTag: "#QGRJ2222",
          clanName: "Current Clan B",
          raidClanTag: "#PQL0289",
          raidClanName: "Persisted Raid Name",
          cwlClanTag: null,
          cwlClanName: null,
          raidActive: false,
          raidEndsAt: new Date(nowMs + 60 * 60 * 1000),
          gamesActive: false,
          gamesEndsAt: null,
          updatedAt: new Date(nowMs),
        },
      ],
    });
    const dispatch = {
      dispatchReminder: vi.fn().mockResolvedValue({
        status: "sent",
        messageId: "msg-raids-inactive",
      }),
    };

    await runReminderSchedulerCycle({
      client: {} as any,
      dispatch: dispatch as any,
      nowMs,
      intervalMs: 60_000,
    });

    expect(dispatch.dispatchReminder).not.toHaveBeenCalled();
  });

  it("ignores CWL-only ownership when evaluating RAID reminders", async () => {
    const nowMs = Date.parse("2026-04-05T00:00:00.000Z");
    prismaMock.reminder.findMany.mockResolvedValue([
      {
        id: "rem-raids-cwl-isolation",
        guildId: "guild-1",
        channelId: "channel-raids",
        type: ReminderType.RAIDS,
        isEnabled: true,
        times: [{ offsetSeconds: 60 * 60 }],
        targetClans: [{ clanTag: "#PQL0289", clanType: "FWA" }],
      },
    ]);
    prismaMock.currentWar.findMany.mockResolvedValue([]);
    prismaMock.trackedClan.findMany.mockResolvedValue([]);
    prismaMock.raidTrackedClan.findMany.mockResolvedValue([]);
    setTodoSnapshotRows({
      timedRows: [
        {
          clanTag: "#QGRJ2222",
          clanName: "Current Clan B",
          raidClanTag: null,
          raidClanName: null,
          cwlClanTag: "#PQL0289",
          cwlClanName: "CWL Clan A",
          cwlActive: true,
          cwlEndsAt: new Date(nowMs + 60 * 60 * 1000),
          raidActive: false,
          raidEndsAt: new Date(nowMs + 60 * 60 * 1000),
          gamesActive: false,
          gamesEndsAt: null,
          updatedAt: new Date(nowMs),
        },
      ],
    });
    const dispatch = {
      dispatchReminder: vi.fn().mockResolvedValue({
        status: "sent",
        messageId: "msg-raids-cwl-isolation",
      }),
    };

    await runReminderSchedulerCycle({
      client: {} as any,
      dispatch: dispatch as any,
      nowMs,
      intervalMs: 60_000,
    });

    expect(dispatch.dispatchReminder).not.toHaveBeenCalled();
  });

  it("fires a 24h WAR_CWL reminder when the scheduler lands shortly after battle day start", () => {
    const eventEndsAtMs = Date.parse("2026-04-06T00:00:00.000Z");
    const battleDayStartMs = eventEndsAtMs - 24 * 60 * 60 * 1000;

    const slightlyLate = shouldReminderOffsetFireForTest({
      nowMs: battleDayStartMs + 90_000,
      intervalMs: 60_000,
      eventEndsAtMs,
      offsetSeconds: 24 * 60 * 60,
      reminderCreatedAtMs: battleDayStartMs - 10 * 60 * 1000,
    });
    const tooLate = shouldReminderOffsetFireForTest({
      nowMs: battleDayStartMs + 3 * 60 * 1000,
      intervalMs: 60_000,
      eventEndsAtMs,
      offsetSeconds: 24 * 60 * 60,
      reminderCreatedAtMs: battleDayStartMs - 10 * 60 * 1000,
    });
    const expired = shouldReminderOffsetFireForTest({
      nowMs: eventEndsAtMs + 1,
      intervalMs: 60_000,
      eventEndsAtMs,
      offsetSeconds: 24 * 60 * 60,
      reminderCreatedAtMs: battleDayStartMs - 10 * 60 * 1000,
    });

    expect(slightlyLate).toBe(true);
    expect(tooLate).toBe(false);
    expect(expired).toBe(false);
  });

  it("does not fire after the bounded grace window has passed", () => {
    const eventEndsAtMs = Date.parse("2026-04-05T02:00:00.000Z");

    const withinGrace = shouldReminderOffsetFireForTest({
      nowMs: eventEndsAtMs - 30 * 60 * 1000 + 90_000,
      intervalMs: 60_000,
      eventEndsAtMs,
      offsetSeconds: 30 * 60,
      reminderCreatedAtMs: eventEndsAtMs - 60 * 60 * 1000,
    });
    const beyondGrace = shouldReminderOffsetFireForTest({
      nowMs: eventEndsAtMs - 30 * 60 * 1000 + 3 * 60 * 1000,
      intervalMs: 60_000,
      eventEndsAtMs,
      offsetSeconds: 30 * 60,
      reminderCreatedAtMs: eventEndsAtMs - 60 * 60 * 1000,
    });

    expect(withinGrace).toBe(true);
    expect(beyondGrace).toBe(false);
  });

  it("does not backfill a reminder that was created after the trigger time", () => {
    const eventEndsAtMs = Date.parse("2026-04-06T00:00:00.000Z");
    const battleDayStartMs = eventEndsAtMs - 24 * 60 * 60 * 1000;
    const reminderCreatedAtMs = battleDayStartMs + 30_000;

    const backfillBlocked = shouldReminderOffsetFireForTest({
      nowMs: battleDayStartMs + 90_000,
      intervalMs: 60_000,
      eventEndsAtMs,
      offsetSeconds: 24 * 60 * 60,
      reminderCreatedAtMs,
    });

    expect(backfillBlocked).toBe(false);
  });

  it("skips already-missed offsets for a newly created active-war reminder", async () => {
    const nowMs = Date.parse("2026-04-05T01:00:00.000Z");
    const eventEndsAtMs = nowMs + 60 * 60 * 1000;
    prismaMock.reminder.findMany.mockResolvedValue([
      {
        id: "rem-war",
        guildId: "guild-1",
        channelId: "channel-war",
        type: ReminderType.WAR_CWL,
        isEnabled: true,
        times: [
          { offsetSeconds: 24 * 60 * 60 },
          { offsetSeconds: 12 * 60 * 60 },
          { offsetSeconds: 6 * 60 * 60 },
          { offsetSeconds: 60 * 60 },
        ],
        targetClans: [{ clanTag: "#PYLQ0289", clanType: "FWA" }],
      },
    ]);
    prismaMock.currentWar.findMany.mockResolvedValue([
      {
        clanTag: "#PYLQ0289",
        clanName: "War Clan",
        warId: 903,
        state: "inWar",
        startTime: new Date(nowMs - 23 * 60 * 60 * 1000),
        endTime: new Date(eventEndsAtMs),
        updatedAt: new Date(nowMs),
      },
    ]);
    prismaMock.trackedClan.findMany.mockResolvedValue([{ tag: "#PYLQ0289", name: "War Clan" }]);
    prismaMock.reminderFireLog.create.mockImplementation(async ({ data }: any) => ({
      id: `fire-${String(data?.offsetSeconds ?? "x")}`,
    }));
    const dispatch = {
      dispatchReminder: vi.fn().mockResolvedValue({
        status: "sent",
        messageId: "msg-1",
      }),
    };

    const firstCounts = await runReminderSchedulerCycle({
      client: {} as any,
      dispatch: dispatch as any,
      nowMs,
      intervalMs: 60_000,
    });

    expect(firstCounts).toEqual({
      evaluated: 4,
      fired: 1,
      deduped: 0,
      failed: 0,
    });
    expect(dispatch.dispatchReminder).toHaveBeenCalledTimes(1);
    expect(dispatch.dispatchReminder.mock.calls.map(([, payload]) => payload.offsetSeconds)).toEqual([60 * 60]);
  });

  it("fires the latest missed offset first and later fires the next offset when it becomes due", async () => {
    const nowMs = Date.parse("2026-04-05T01:00:00.000Z");
    const eventEndsAtMs = nowMs + 2 * 60 * 60 * 1000;
    prismaMock.reminder.findMany.mockResolvedValue([
      {
        id: "rem-war",
        guildId: "guild-1",
        channelId: "channel-war",
        type: ReminderType.WAR_CWL,
        isEnabled: true,
        times: [
          { offsetSeconds: 24 * 60 * 60 },
          { offsetSeconds: 60 * 60 },
        ],
        targetClans: [{ clanTag: "#PYLQ0289", clanType: "FWA" }],
      },
    ]);
    prismaMock.currentWar.findMany.mockResolvedValue([
      {
        clanTag: "#PYLQ0289",
        clanName: "War Clan",
        warId: 904,
        state: "inWar",
        startTime: new Date(nowMs - 22 * 60 * 60 * 1000),
        endTime: new Date(eventEndsAtMs),
        updatedAt: new Date(nowMs),
      },
    ]);
    prismaMock.trackedClan.findMany.mockResolvedValue([{ tag: "#PYLQ0289", name: "War Clan" }]);
    prismaMock.reminderFireLog.create.mockImplementation(async ({ data }: any) => ({
      id: `fire-${String(data?.offsetSeconds ?? "x")}`,
    }));
    const dispatch = {
      dispatchReminder: vi.fn().mockResolvedValue({
        status: "sent",
        messageId: "msg-1",
      }),
    };

    const initialCounts = await runReminderSchedulerCycle({
      client: {} as any,
      dispatch: dispatch as any,
      nowMs,
      intervalMs: 60_000,
    });
    const laterCounts = await runReminderSchedulerCycle({
      client: {} as any,
      dispatch: dispatch as any,
      nowMs: nowMs + 60 * 60 * 1000 + 30 * 1000,
      intervalMs: 60_000,
    });

    expect(initialCounts).toEqual({
      evaluated: 2,
      fired: 1,
      deduped: 0,
      failed: 0,
    });
    expect(laterCounts).toEqual({
      evaluated: 2,
      fired: 1,
      deduped: 0,
      failed: 0,
    });
    expect(dispatch.dispatchReminder).toHaveBeenCalledTimes(2);
    expect(dispatch.dispatchReminder.mock.calls.map(([, payload]) => payload.offsetSeconds)).toEqual([
      24 * 60 * 60,
      60 * 60,
    ]);
  });

  it("skips a catch-up reminder when the latest missed offset is already logged", async () => {
    const nowMs = Date.parse("2026-04-05T01:00:00.000Z");
    const eventEndsAtMs = nowMs + 2 * 60 * 60 * 1000;
    prismaMock.reminder.findMany.mockResolvedValue([
      {
        id: "rem-war",
        guildId: "guild-1",
        channelId: "channel-war",
        type: ReminderType.WAR_CWL,
        isEnabled: true,
        times: [
          { offsetSeconds: 24 * 60 * 60 },
          { offsetSeconds: 60 * 60 },
        ],
        targetClans: [{ clanTag: "#PYLQ0289", clanType: "FWA" }],
      },
    ]);
    prismaMock.currentWar.findMany.mockResolvedValue([
      {
        clanTag: "#PYLQ0289",
        clanName: "War Clan",
        warId: 905,
        state: "inWar",
        startTime: new Date(nowMs - 22 * 60 * 60 * 1000),
        endTime: new Date(eventEndsAtMs),
        updatedAt: new Date(nowMs),
      },
    ]);
    prismaMock.trackedClan.findMany.mockResolvedValue([{ tag: "#PYLQ0289", name: "War Clan" }]);
    prismaMock.reminderFireLog.findUnique.mockResolvedValue({
      id: "fire-existing",
      dispatchStatus: ReminderDispatchStatus.SENT,
      errorMessage: null,
    });
    const dispatch = {
      dispatchReminder: vi.fn(),
    };
    const logSpy = vi.spyOn(dozzleConsoleSink, "info").mockImplementation(() => undefined);

    const counts = await runReminderSchedulerCycle({
      client: {} as any,
      dispatch: dispatch as any,
      nowMs,
      intervalMs: 60_000,
    });

    expect(counts).toEqual({
      evaluated: 2,
      fired: 0,
      deduped: 1,
      failed: 0,
    });
    expect(dispatch.dispatchReminder).not.toHaveBeenCalled();
    expect(
      logSpy.mock.calls.some(([message]) =>
        String(message).includes("catchup_skip reason=already_fired"),
      ),
    ).toBe(true);
  });

  it("logs a stale no-active-event skip during catch-up", async () => {
    const nowMs = Date.parse("2026-04-05T01:00:00.000Z");
    prismaMock.reminder.findMany.mockResolvedValue([
      {
        id: "rem-war",
        guildId: "guild-1",
        channelId: "channel-war",
        type: ReminderType.WAR_CWL,
        isEnabled: true,
        times: [{ offsetSeconds: 60 * 60 }],
        targetClans: [{ clanTag: "#PYLQ0289", clanType: "FWA" }],
      },
    ]);
    prismaMock.currentWar.findMany.mockResolvedValue([
      {
        clanTag: "#PYLQ0289",
        clanName: "War Clan",
        warId: 906,
        state: "preparation",
        startTime: new Date(nowMs + 30 * 60 * 1000),
        endTime: new Date(nowMs - 10 * 60 * 1000),
        updatedAt: new Date(nowMs),
      },
    ]);
    prismaMock.trackedClan.findMany.mockResolvedValue([{ tag: "#PYLQ0289", name: "War Clan" }]);
    const dispatch = {
      dispatchReminder: vi.fn(),
    };
    const logSpy = vi.spyOn(dozzleConsoleSink, "info").mockImplementation(() => undefined);

    const counts = await runReminderSchedulerCycle({
      client: {} as any,
      dispatch: dispatch as any,
      nowMs,
      intervalMs: 60_000,
    });

    expect(counts).toEqual({
      evaluated: 0,
      fired: 0,
      deduped: 0,
      failed: 0,
    });
    expect(dispatch.dispatchReminder).not.toHaveBeenCalled();
    expect(
      logSpy.mock.calls.some(([message]) =>
        String(message).includes("catchup_skip reason=stale_no_active_event"),
      ),
    ).toBe(true);
  });

  it("dedupes multi-offset deliveries per event and resets eligibility when event identity changes", async () => {
    const nowMs = Date.parse("2026-04-05T00:00:00.000Z");
    prismaMock.reminder.findMany.mockResolvedValue([
      {
        id: "rem-raids",
        guildId: "guild-1",
        channelId: "channel-raids",
        type: ReminderType.RAIDS,
        isEnabled: true,
        times: [{ offsetSeconds: 60 * 60 }],
        targetClans: [{ clanTag: "#QGRJ2222", clanType: "FWA" }],
      },
    ]);
    prismaMock.trackedClan.findMany.mockResolvedValue([{ tag: "#QGRJ2222", name: "Raid Clan 1" }]);
    setTodoSnapshotRows({
      timedRows: [
        {
          clanTag: "#QGRJ2222",
          clanName: "Raid Clan 1",
          cwlClanTag: null,
          cwlClanName: null,
          raidActive: true,
          raidEndsAt: new Date(nowMs + 60 * 60 * 1000),
          gamesActive: false,
          gamesEndsAt: null,
          updatedAt: new Date(nowMs),
        },
      ],
    });
    prismaMock.reminderFireLog.create.mockReset();
    let fireLogCreateCount = 0;
    prismaMock.reminderFireLog.create.mockImplementation(async () => {
      fireLogCreateCount += 1;
      if (fireLogCreateCount === 1 || fireLogCreateCount === 3) {
        return { id: `fire-${fireLogCreateCount}` };
      }
      throw { code: "P2002" };
    });
    const dispatch = {
      dispatchReminder: vi.fn().mockResolvedValue({
        status: "sent",
        messageId: "msg-1",
      }),
    };

    const first = await runReminderSchedulerCycle({
      client: {} as any,
      dispatch: dispatch as any,
      nowMs,
      intervalMs: 60_000,
    });
    const second = await runReminderSchedulerCycle({
      client: {} as any,
      dispatch: dispatch as any,
      nowMs,
      intervalMs: 60_000,
    });

    setTodoSnapshotRows({
      timedRows: [
        {
          clanTag: "#QGRJ2222",
          clanName: "Raid Clan 1",
          cwlClanTag: null,
          cwlClanName: null,
          raidActive: true,
          raidEndsAt: new Date(nowMs + 7 * 24 * 60 * 60 * 1000 + 60 * 60 * 1000),
          gamesActive: false,
          gamesEndsAt: null,
          updatedAt: new Date(nowMs + 7 * 24 * 60 * 60 * 1000),
        },
      ],
    });
    const third = await runReminderSchedulerCycle({
      client: {} as any,
      dispatch: dispatch as any,
      nowMs: nowMs + 7 * 24 * 60 * 60 * 1000,
      intervalMs: 60_000,
    });

    expect(first).toEqual({
      evaluated: 1,
      fired: 1,
      deduped: 0,
      failed: 0,
    });
    expect(second).toEqual({
      evaluated: 1,
      fired: 0,
      deduped: 1,
      failed: 0,
    });
    expect(third).toEqual({
      evaluated: 1,
      fired: 1,
      deduped: 0,
      failed: 0,
    });
    expect(dispatch.dispatchReminder).toHaveBeenCalledTimes(2);
  });

  it("keeps deduped counts but does not emit per-item dedupe log spam by default", async () => {
    const nowMs = Date.parse("2026-04-05T00:00:00.000Z");
    prismaMock.reminder.findMany.mockResolvedValue([
      {
        id: "rem-raids",
        guildId: "guild-1",
        channelId: "channel-raids",
        type: ReminderType.RAIDS,
        isEnabled: true,
        times: [{ offsetSeconds: 60 * 60 }],
        targetClans: [{ clanTag: "#QGRJ2222", clanType: "FWA" }],
      },
    ]);
    prismaMock.trackedClan.findMany.mockResolvedValue([{ tag: "#QGRJ2222", name: "Raid Clan 1" }]);
    setTodoSnapshotRows({
      timedRows: [
        {
          clanTag: "#QGRJ2222",
          clanName: "Raid Clan 1",
          cwlClanTag: null,
          cwlClanName: null,
          raidActive: true,
          raidEndsAt: new Date(nowMs + 60 * 60 * 1000),
          gamesActive: false,
          gamesEndsAt: null,
          updatedAt: new Date(nowMs),
        },
      ],
    });
    prismaMock.reminderFireLog.create.mockReset();
    prismaMock.reminderFireLog.create.mockImplementation(async () => {
      throw { code: "P2002" };
    });
    const dispatch = {
      dispatchReminder: vi.fn(),
    };
    const logSpy = vi.spyOn(dozzleConsoleSink, "info").mockImplementation(() => undefined);

    const counts = await runReminderSchedulerCycle({
      client: {} as any,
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
    expect(
      logSpy.mock.calls.some(([message]) =>
        String(message).includes("[reminders] deduped reminder_id="),
      ),
    ).toBe(false);
  });

  it("does not duplicate sends after disable/re-enable within the same event identity", async () => {
    const nowMs = Date.parse("2026-04-05T00:00:00.000Z");
    prismaMock.reminder.findMany
      .mockResolvedValueOnce([
        {
          id: "rem-raids",
          guildId: "guild-1",
        channelId: "channel-raids",
        type: ReminderType.RAIDS,
        isEnabled: true,
        times: [{ offsetSeconds: 60 * 60 }],
        targetClans: [{ clanTag: "#QGRJ2222", clanType: "FWA" }],
        },
      ])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        {
          id: "rem-raids",
          guildId: "guild-1",
          channelId: "channel-raids",
          type: ReminderType.RAIDS,
          isEnabled: true,
          times: [{ offsetSeconds: 60 * 60 }],
          targetClans: [{ clanTag: "#QGRJ2222", clanType: "FWA" }],
        },
      ]);
    prismaMock.trackedClan.findMany.mockResolvedValue([{ tag: "#QGRJ2222", name: "Raid Clan 1" }]);
    setTodoSnapshotRows({
      timedRows: [
        {
          clanTag: "#QGRJ2222",
          clanName: "Raid Clan 1",
          cwlClanTag: null,
          cwlClanName: null,
          raidActive: true,
          raidEndsAt: new Date(nowMs + 60 * 60 * 1000),
          gamesActive: false,
          gamesEndsAt: null,
          updatedAt: new Date(nowMs),
        },
      ],
    });
    prismaMock.reminderFireLog.create.mockReset();
    let fireLogCreateCount = 0;
    prismaMock.reminderFireLog.create.mockImplementation(async () => {
      fireLogCreateCount += 1;
      if (fireLogCreateCount === 1) {
        return { id: "fire-1" };
      }
      throw { code: "P2002" };
    });
    const dispatch = {
      dispatchReminder: vi.fn().mockResolvedValue({
        status: "sent",
        messageId: "msg-1",
      }),
    };

    const first = await runReminderSchedulerCycle({
      client: {} as any,
      dispatch: dispatch as any,
      nowMs,
      intervalMs: 60_000,
    });
    const disabledCycle = await runReminderSchedulerCycle({
      client: {} as any,
      dispatch: dispatch as any,
      nowMs,
      intervalMs: 60_000,
    });
    const reEnabled = await runReminderSchedulerCycle({
      client: {} as any,
      dispatch: dispatch as any,
      nowMs,
      intervalMs: 60_000,
    });

    expect(first).toEqual({
      evaluated: 1,
      fired: 1,
      deduped: 0,
      failed: 0,
    });
    expect(disabledCycle).toEqual({
      evaluated: 0,
      fired: 0,
      deduped: 0,
      failed: 0,
    });
    expect(reEnabled).toEqual({
      evaluated: 1,
      fired: 0,
      deduped: 1,
      failed: 0,
    });
    expect(dispatch.dispatchReminder).toHaveBeenCalledTimes(1);
  });
});

describe("ReminderSchedulerService startup logging", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const flushEventLoop = async () => {
    await new Promise<void>((resolve) => setImmediate(resolve));
  };

  it("logs startup and registers the scheduler timer", () => {
    const scheduler = new ReminderSchedulerService({} as any, { dispatchReminder: vi.fn() } as any, 12_345);
    const runCycleSpy = vi.spyOn(scheduler, "runCycle").mockResolvedValue({
      evaluated: 0,
      fired: 0,
      deduped: 0,
      failed: 0,
    });
    const logSpy = vi.spyOn(dozzleConsoleSink, "info").mockImplementation(() => undefined);
    let intervalHandler: (() => void) | null = null;
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval").mockImplementation(((handler: TimerHandler, timeout?: number) => {
      intervalHandler = handler as () => void;
      expect(timeout).toBe(12_345);
      return 1 as any;
    }) as any);

    const result = scheduler.start();

    expect(result).toEqual({ started: true });
    expect(intervalHandler).toEqual(expect.any(Function));
    expect(setIntervalSpy).toHaveBeenCalledTimes(1);
    expect(logSpy).toHaveBeenCalledWith("[info] [reminders] scheduler start requested interval_ms=12345 has_timer=false");
    expect(logSpy).toHaveBeenCalledWith("[info] [reminders] scheduler started interval_ms=12345");
    expect(runCycleSpy).toHaveBeenCalledTimes(1);
  });

  it("logs immediate scheduler cycle failures", async () => {
    const scheduler = new ReminderSchedulerService({} as any, { dispatchReminder: vi.fn() } as any, 12_345);
    vi.spyOn(scheduler, "runCycle").mockRejectedValue(new Error("boom"));
    const errorSpy = vi.spyOn(dozzleConsoleSink, "error").mockImplementation(() => undefined);
    vi.spyOn(globalThis, "setInterval").mockImplementation(((handler: TimerHandler, timeout?: number) => {
      expect(timeout).toBe(12_345);
      return 1 as any;
    }) as any);

    const result = scheduler.start();

    expect(result).toEqual({ started: true });
    await flushEventLoop();
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining("[error] [reminders] scheduler immediate_cycle_failed error="),
    );
  });

  it("logs interval scheduler cycle failures", async () => {
    const scheduler = new ReminderSchedulerService({} as any, { dispatchReminder: vi.fn() } as any, 12_345);
    const runCycleSpy = vi
      .spyOn(scheduler, "runCycle")
      .mockResolvedValueOnce({
        evaluated: 0,
        fired: 0,
        deduped: 0,
        failed: 0,
      })
      .mockRejectedValueOnce(new Error("interval boom"));
    const errorSpy = vi.spyOn(dozzleConsoleSink, "error").mockImplementation(() => undefined);
    let intervalHandler: (() => void) | null = null;
    vi.spyOn(globalThis, "setInterval").mockImplementation(((handler: TimerHandler, timeout?: number) => {
      intervalHandler = handler as () => void;
      expect(timeout).toBe(12_345);
      return 1 as any;
    }) as any);

    const result = scheduler.start();

    expect(result).toEqual({ started: true });
    expect(intervalHandler).toEqual(expect.any(Function));
    intervalHandler?.();
    await flushEventLoop();
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining("[error] [reminders] scheduler interval_cycle_failed error="),
    );
    expect(runCycleSpy).toHaveBeenCalledTimes(2);
  });
});

describe("ReminderSchedulerService retry-window-expired log suppression", () => {
  beforeEach(() => {
    resetReminderRetryWindowExpiredLogStateForTest();
  });

  it("logs once per reminder identity and offset", () => {
    expect(shouldLogReminderRetryWindowExpiredForTest("reminder-1|event-1|0")).toBe(true);
    expect(shouldLogReminderRetryWindowExpiredForTest("reminder-1|event-1|0")).toBe(false);
    expect(shouldLogReminderRetryWindowExpiredForTest("reminder-1|event-1|300")).toBe(true);
    expect(shouldLogReminderRetryWindowExpiredForTest("reminder-2|event-1|0")).toBe(true);
  });
});

type SchedulerFireLogRecord = {
  id: string;
  dedupeKey: string;
  dispatchStatus: ReminderDispatchStatus;
  errorMessage: string | null;
  messageId: string | null;
  dispatchedAt: Date;
};

function installReminderFireLogStore() {
  const byId = new Map<string, SchedulerFireLogRecord>();
  const byDedupeKey = new Map<string, SchedulerFireLogRecord>();
  let nextId = 1;

  prismaMock.reminderFireLog.create.mockImplementation(async ({ data }: any) => {
    const dedupeKey = String(data?.dedupeKey ?? "");
    if (byDedupeKey.has(dedupeKey)) {
      throw { code: "P2002" };
    }
    const record: SchedulerFireLogRecord = {
      id: `fire-${nextId++}`,
      dedupeKey,
      dispatchStatus: data?.dispatchStatus ?? ReminderDispatchStatus.FAILED,
      errorMessage: data?.errorMessage ?? null,
      messageId: null,
      dispatchedAt: new Date(),
    };
    byId.set(record.id, record);
    byDedupeKey.set(record.dedupeKey, record);
    return { id: record.id };
  });
  prismaMock.reminderFireLog.findUnique.mockImplementation(async ({ where }: any) => {
    const record = byDedupeKey.get(String(where?.dedupeKey ?? ""));
    if (!record) return null;
    return {
      id: record.id,
      dispatchStatus: record.dispatchStatus,
      errorMessage: record.errorMessage,
    };
  });
  prismaMock.reminderFireLog.updateMany.mockImplementation(async ({ where, data }: any) => {
    const record = byId.get(String(where?.id ?? ""));
    if (record && where?.dispatchStatus?.not) {
      if (record.dispatchStatus === where.dispatchStatus.not) return { count: 0 };
      Object.assign(record, data);
      return { count: 1 };
    }
    if (
      !record ||
      (where?.dedupeKey != null && String(where.dedupeKey) !== record.dedupeKey) ||
      (where?.dispatchStatus != null && String(where.dispatchStatus) !== record.dispatchStatus) ||
      (Object.prototype.hasOwnProperty.call(where ?? {}, "errorMessage") &&
        String(where.errorMessage ?? "") !== String(record.errorMessage ?? ""))
    ) {
      return { count: 0 };
    }
    Object.assign(record, data);
    return { count: 1 };
  });
  prismaMock.reminderFireLog.update.mockImplementation(async ({ where, data }: any) => {
    const record = byId.get(String(where?.id ?? ""));
    if (!record) return {};
    if (Object.prototype.hasOwnProperty.call(data ?? {}, "dispatchStatus")) {
      record.dispatchStatus = data.dispatchStatus;
    }
    if (Object.prototype.hasOwnProperty.call(data ?? {}, "errorMessage")) {
      record.errorMessage = data.errorMessage ?? null;
    }
    if (Object.prototype.hasOwnProperty.call(data ?? {}, "messageId")) {
      record.messageId = data.messageId ?? null;
    }
    if (Object.prototype.hasOwnProperty.call(data ?? {}, "dispatchedAt")) {
      record.dispatchedAt = data.dispatchedAt ?? record.dispatchedAt;
    }
    return {};
  });

  return {
    byId,
    byDedupeKey,
  };
}

describe("ReminderSchedulerService retryable 24h WAR reminder dispatch", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prismaMock.reminderFireLog.findUnique.mockResolvedValue(null);
    prismaMock.reminderFireLog.updateMany.mockResolvedValue({ count: 0 });
    prismaMock.reminderFireLog.update.mockResolvedValue({});
    prismaMock.currentWar.findMany.mockResolvedValue([]);
    prismaMock.trackedClan.findMany.mockResolvedValue([]);
    prismaMock.raidTrackedClan.findMany.mockReset();
    prismaMock.raidTrackedClan.findMany.mockImplementation(async () => []);
    prismaMock.cwlTrackedClan.findMany.mockResolvedValue([]);
    setTodoSnapshotRows({});
  });

  it("retries a failed 24h WAR_CWL attack_window_not_active reminder while battle day becomes active", async () => {
    const nowMs = Date.parse("2026-04-29T13:01:38.901Z");
    const eventEndsAt = new Date(nowMs + 24 * 60 * 60 * 1000);
    const reminder = {
      id: "rem-war",
      guildId: "guild-1",
      channelId: "channel-war",
      type: ReminderType.WAR_CWL,
      isEnabled: true,
      createdAt: new Date("2026-04-28T00:00:00.000Z"),
      times: [{ offsetSeconds: 24 * 60 * 60 }],
      targetClans: [{ clanTag: "#R80L8VYG", clanType: "FWA" }],
    };
    prismaMock.reminder.findMany.mockImplementation(async () => [reminder]);
    prismaMock.trackedClan.findMany.mockResolvedValue([{ tag: "#R80L8VYG", name: "Tracked Clan" }]);
    prismaMock.currentWar.findMany.mockResolvedValue([
      {
        clanTag: "#R80L8VYG",
        clanName: "Tracked Clan",
        warId: 1000267,
        state: "preparation",
        startTime: new Date("2026-04-28T14:03:35.852Z"),
        endTime: eventEndsAt,
        updatedAt: new Date(nowMs),
      },
    ]);
    let currentWarState: "preparation" | "inWar" = "preparation";
    prismaMock.currentWar.findFirst.mockImplementation(async () => ({
      clanTag: "#R80L8VYG",
      clanName: "Tracked Clan",
      warId: 1000267,
      state: currentWarState,
      startTime: new Date("2026-04-28T14:03:35.852Z"),
      endTime: eventEndsAt,
      updatedAt: new Date(nowMs),
    } as any));

    const fireLogs = installReminderFireLogStore();
    const dispatch = {
      dispatchReminder: vi
        .fn()
        .mockResolvedValueOnce({
          status: "failed",
          errorMessage: "attack_window_not_active",
        })
        .mockResolvedValueOnce({
          status: "sent",
          messageId: "msg-retry",
        }),
    };

    const firstCounts = await runReminderSchedulerCycle({
      client: {} as any,
      dispatch: dispatch as any,
      nowMs,
      intervalMs: 60_000,
    });

    currentWarState = "inWar";
    const secondCounts = await runReminderSchedulerCycle({
      client: {} as any,
      dispatch: dispatch as any,
      nowMs: nowMs + 90_000,
      intervalMs: 60_000,
    });
    const thirdCounts = await runReminderSchedulerCycle({
      client: {} as any,
      dispatch: dispatch as any,
      nowMs: nowMs + 150_000,
      intervalMs: 60_000,
    });

    expect(firstCounts).toEqual({
      evaluated: 1,
      fired: 0,
      deduped: 0,
      failed: 1,
    });
    expect(secondCounts).toEqual({
      evaluated: 1,
      fired: 1,
      deduped: 0,
      failed: 0,
    });
    expect(thirdCounts).toEqual({
      evaluated: 1,
      fired: 0,
      deduped: 1,
      failed: 0,
    });
    expect(dispatch.dispatchReminder).toHaveBeenCalledTimes(2);
    expect(prismaMock.reminderFireLog.create).toHaveBeenCalledTimes(1);
    expect(prismaMock.reminderFireLog.updateMany).toHaveBeenCalledTimes(3);
    expect(fireLogs.byDedupeKey.size).toBe(1);
    expect(fireLogs.byId.values().next().value).toMatchObject({
      dispatchStatus: ReminderDispatchStatus.SENT,
      messageId: "msg-retry",
      errorMessage: null,
    });
  });

  it("retries a failed 24h CWL attack_window_not_active reminder while battle day becomes active", async () => {
    const nowMs = Date.parse("2026-06-05T22:37:13.120Z");
    const reminder = {
      id: "rem-cwl",
      guildId: "guild-1",
      channelId: "channel-cwl",
      type: ReminderType.WAR_CWL,
      isEnabled: true,
      createdAt: new Date("2026-06-05T00:00:00.000Z"),
      times: [{ offsetSeconds: 24 * 60 * 60 }],
      targetClans: [{ clanTag: "#2C80JCVJQ", clanType: ReminderTargetClanType.CWL }],
    };
    prismaMock.reminder.findMany.mockImplementation(async () => [reminder]);
    prismaMock.trackedClan.findMany.mockResolvedValue([]);
    prismaMock.cwlTrackedClan.findMany.mockResolvedValue([
      { tag: "#2C80JCVJQ", name: "Rising Dynasty" },
    ]);
    prismaMock.currentWar.findMany.mockResolvedValue([]);
    setTodoSnapshotRows({
      cwlRows: [
        {
          cwlClanTag: "#2C80JCVJQ",
          cwlClanName: "Rising Dynasty",
          cwlPhase: "preparation",
          cwlEndsAt: new Date(nowMs),
          updatedAt: new Date(nowMs),
        },
      ],
    });

    const fireLogs = installReminderFireLogStore();
    const dispatch = {
      dispatchReminder: vi
        .fn()
        .mockResolvedValueOnce({
          status: "failed",
          errorMessage: "attack_window_not_active",
        })
        .mockResolvedValueOnce({
          status: "sent",
          messageId: "msg-cwl-retry",
        }),
    };
    const infoSpy = vi.spyOn(dozzleConsoleSink, "info").mockImplementation(() => undefined);
    const warnSpy = vi.spyOn(dozzleConsoleSink, "warn").mockImplementation(() => undefined);

    const firstCounts = await runReminderSchedulerCycle({
      client: {} as any,
      dispatch: dispatch as any,
      nowMs,
      intervalMs: 60_000,
    });

    const secondCounts = await runReminderSchedulerCycle({
      client: {} as any,
      dispatch: dispatch as any,
      nowMs: nowMs + 90_000,
      intervalMs: 60_000,
    });

    const thirdCounts = await runReminderSchedulerCycle({
      client: {} as any,
      dispatch: dispatch as any,
      nowMs: nowMs + 150_000,
      intervalMs: 60_000,
    });

    expect(firstCounts).toEqual({
      evaluated: 1,
      fired: 0,
      deduped: 0,
      failed: 1,
    });
    expect(secondCounts).toEqual({
      evaluated: 1,
      fired: 1,
      deduped: 0,
      failed: 0,
    });
    expect(thirdCounts).toEqual({
      evaluated: 1,
      fired: 0,
      deduped: 1,
      failed: 0,
    });
    expect(dispatch.dispatchReminder).toHaveBeenCalledTimes(2);
    expect(
      warnSpy.mock.calls.some(([message]) => String(message).includes("cwl_retryable_failure")),
    ).toBe(true);
    expect(
      infoSpy.mock.calls.some(([message]) => String(message).includes("cwl_retry_claim")),
    ).toBe(true);
    expect(fireLogs.byId.size).toBe(1);
    expect(fireLogs.byId.values().next().value).toMatchObject({
      dispatchStatus: ReminderDispatchStatus.SENT,
      messageId: "msg-cwl-retry",
      errorMessage: null,
    });
  });

  it("does not retry a failed 24h WAR_CWL fire log when the failure is non-retryable", async () => {
    const nowMs = Date.parse("2026-04-29T13:01:38.901Z");
    const eventEndsAt = new Date(nowMs + 24 * 60 * 60 * 1000);
    const reminder = {
      id: "rem-war",
      guildId: "guild-1",
      channelId: "channel-war",
      type: ReminderType.WAR_CWL,
      isEnabled: true,
      createdAt: new Date("2026-04-28T00:00:00.000Z"),
      times: [{ offsetSeconds: 24 * 60 * 60 } as any],
      targetClans: [{ clanTag: "#R80L8VYG", clanType: "FWA" }],
    };
    prismaMock.reminder.findMany.mockImplementation(async () => [reminder]);
    prismaMock.trackedClan.findMany.mockResolvedValue([{ tag: "#R80L8VYG", name: "Tracked Clan" }]);
    const fireLogs = installReminderFireLogStore();
    prismaMock.reminderFireLog.findUnique.mockResolvedValue({
      id: "fire-non-retryable",
      dispatchStatus: ReminderDispatchStatus.FAILED,
      errorMessage: "channel_unavailable_or_not_text_based",
    } as any);
    const dispatch = {
      dispatchReminder: vi.fn().mockResolvedValue({
        status: "sent",
        messageId: "msg-should-not-send",
      }),
    };

    const counts = await fireBattleDayTransitionWar24hRemindersForClan({
      client: {} as any,
      guildId: "guild-1",
      clanTag: "#R80L8VYG",
      clanName: "Tracked Clan",
      warId: 1000269,
      warStartTime: new Date("2026-04-28T14:03:35.852Z"),
      warEndTime: eventEndsAt,
      dispatch: dispatch as any,
      nowMs,
    });

    expect(counts).toEqual({
      evaluated: 1,
      fired: 0,
      deduped: 0,
      failed: 1,
    });
    expect(dispatch.dispatchReminder).not.toHaveBeenCalled();
    expect(fireLogs.byId.size).toBe(0);
  });

  it("does not retry a failed 24h CWL fire log after the retry window expires", async () => {
    const nowMs = Date.parse("2026-06-05T22:37:13.120Z");
    const reminder = {
      id: "rem-cwl-expired",
      guildId: "guild-1",
      channelId: "channel-cwl",
      type: ReminderType.WAR_CWL,
      isEnabled: true,
      createdAt: new Date("2026-06-05T00:00:00.000Z"),
      times: [{ offsetSeconds: 24 * 60 * 60 }],
      targetClans: [{ clanTag: "#2C80JCVJQ", clanType: ReminderTargetClanType.CWL }],
    };
    prismaMock.reminder.findMany.mockImplementation(async () => [reminder]);
    prismaMock.trackedClan.findMany.mockResolvedValue([]);
    prismaMock.cwlTrackedClan.findMany.mockResolvedValue([
      { tag: "#2C80JCVJQ", name: "Rising Dynasty" },
    ]);
    prismaMock.currentWar.findMany.mockResolvedValue([]);
    setTodoSnapshotRows({
      cwlRows: [
        {
          cwlClanTag: "#2C80JCVJQ",
          cwlClanName: "Rising Dynasty",
          cwlPhase: "preparation",
          cwlEndsAt: new Date(nowMs),
          updatedAt: new Date(nowMs),
        },
      ],
    });
    const fireLogs = installReminderFireLogStore();
    const dispatch = {
      dispatchReminder: vi
        .fn()
        .mockResolvedValueOnce({
          status: "failed",
          errorMessage: "attack_window_not_active",
        })
        .mockResolvedValueOnce({
          status: "sent",
          messageId: "msg-should-not-send",
        }),
    };

    const firstCounts = await runReminderSchedulerCycle({
      client: {} as any,
      dispatch: dispatch as any,
      nowMs,
      intervalMs: 60_000,
    });
    const secondCounts = await runReminderSchedulerCycle({
      client: {} as any,
      dispatch: dispatch as any,
      nowMs: nowMs + 16 * 60 * 1000,
      intervalMs: 60_000,
    });

    expect(firstCounts).toEqual({
      evaluated: 1,
      fired: 0,
      deduped: 0,
      failed: 1,
    });
    expect(secondCounts).toEqual({
      evaluated: 1,
      fired: 0,
      deduped: 1,
      failed: 0,
    });
    expect(dispatch.dispatchReminder).toHaveBeenCalledTimes(1);
    expect(fireLogs.byId.values().next().value).toMatchObject({
      dispatchStatus: ReminderDispatchStatus.FAILED,
      errorMessage: "attack_window_not_active",
    });
  });

  it("does not retry a 12h attack_window_not_active reminder", async () => {
    const nowMs = Date.parse("2026-04-29T01:01:38.901Z");
    const eventEndsAt = new Date(nowMs + 12 * 60 * 60 * 1000);
    const reminder = {
      id: "rem-war",
      guildId: "guild-1",
      channelId: "channel-war",
      type: ReminderType.WAR_CWL,
      isEnabled: true,
      createdAt: new Date("2026-04-28T00:00:00.000Z"),
      times: [{ offsetSeconds: 12 * 60 * 60 }],
      targetClans: [{ clanTag: "#R80L8VYG", clanType: "FWA" }],
    };
    prismaMock.reminder.findMany.mockResolvedValue([reminder]);
    prismaMock.trackedClan.findMany.mockResolvedValue([{ tag: "#R80L8VYG", name: "Tracked Clan" }]);
    prismaMock.currentWar.findMany.mockResolvedValue([
      {
        clanTag: "#R80L8VYG",
        clanName: "Tracked Clan",
        warId: 1000268,
        state: "preparation",
        startTime: new Date("2026-04-28T14:03:35.852Z"),
        endTime: eventEndsAt,
        updatedAt: new Date(nowMs),
      },
    ]);
    prismaMock.currentWar.findFirst.mockResolvedValue({
      clanTag: "#R80L8VYG",
      clanName: "Tracked Clan",
      warId: 1000268,
      state: "inWar",
      startTime: new Date("2026-04-28T14:03:35.852Z"),
      endTime: eventEndsAt,
      updatedAt: new Date(nowMs),
    });
    installReminderFireLogStore();
    const dispatch = {
      dispatchReminder: vi
        .fn()
        .mockResolvedValueOnce({
          status: "failed",
          errorMessage: "attack_window_not_active",
        })
        .mockResolvedValueOnce({
          status: "sent",
          messageId: "msg-should-not-send",
        }),
    };

    const firstCounts = await runReminderSchedulerCycle({
      client: {} as any,
      dispatch: dispatch as any,
      nowMs,
      intervalMs: 60_000,
    });
    const secondCounts = await runReminderSchedulerCycle({
      client: {} as any,
      dispatch: dispatch as any,
      nowMs: nowMs + 90_000,
      intervalMs: 60_000,
    });

    expect(firstCounts).toEqual({
      evaluated: 1,
      fired: 0,
      deduped: 0,
      failed: 1,
    });
    expect(secondCounts).toEqual({
      evaluated: 1,
      fired: 0,
      deduped: 1,
      failed: 0,
    });
    expect(dispatch.dispatchReminder).toHaveBeenCalledTimes(1);
  });

  it("does not retry a 12h CWL attack_window_not_active reminder", async () => {
    const nowMs = Date.parse("2026-06-05T22:37:13.120Z");
    const reminder = {
      id: "rem-cwl-12h",
      guildId: "guild-1",
      channelId: "channel-cwl",
      type: ReminderType.WAR_CWL,
      isEnabled: true,
      createdAt: new Date("2026-06-05T00:00:00.000Z"),
      times: [{ offsetSeconds: 12 * 60 * 60 }],
      targetClans: [{ clanTag: "#2C80JCVJQ", clanType: ReminderTargetClanType.CWL }],
    };
    prismaMock.reminder.findMany.mockResolvedValue([reminder]);
    prismaMock.trackedClan.findMany.mockResolvedValue([]);
    prismaMock.cwlTrackedClan.findMany.mockResolvedValue([
      { tag: "#2C80JCVJQ", name: "Rising Dynasty" },
    ]);
    prismaMock.currentWar.findMany.mockResolvedValue([]);
    setTodoSnapshotRows({
      cwlRows: [
        {
          cwlClanTag: "#2C80JCVJQ",
          cwlClanName: "Rising Dynasty",
          cwlPhase: "preparation",
          cwlEndsAt: new Date(nowMs - 12 * 60 * 60 * 1000),
          updatedAt: new Date(nowMs),
        },
      ],
    });
    installReminderFireLogStore();
    const dispatch = {
      dispatchReminder: vi
        .fn()
        .mockResolvedValueOnce({
          status: "failed",
          errorMessage: "attack_window_not_active",
        })
        .mockResolvedValueOnce({
          status: "sent",
          messageId: "msg-should-not-send",
        }),
    };

    const firstCounts = await runReminderSchedulerCycle({
      client: {} as any,
      dispatch: dispatch as any,
      nowMs,
      intervalMs: 60_000,
    });
    const secondCounts = await runReminderSchedulerCycle({
      client: {} as any,
      dispatch: dispatch as any,
      nowMs: nowMs + 90_000,
      intervalMs: 60_000,
    });

    expect(firstCounts).toEqual({
      evaluated: 1,
      fired: 0,
      deduped: 0,
      failed: 1,
    });
    expect(secondCounts).toEqual({
      evaluated: 1,
      fired: 0,
      deduped: 1,
      failed: 0,
    });
    expect(dispatch.dispatchReminder).toHaveBeenCalledTimes(1);
  });

  it("does not retry a channel failure for a 24h WAR_CWL reminder", async () => {
    const nowMs = Date.parse("2026-04-29T13:01:38.901Z");
    const eventEndsAt = new Date(nowMs + 24 * 60 * 60 * 1000);
    const reminder = {
      id: "rem-war",
      guildId: "guild-1",
      channelId: "channel-war",
      type: ReminderType.WAR_CWL,
      isEnabled: true,
      createdAt: new Date("2026-04-28T00:00:00.000Z"),
      times: [{ offsetSeconds: 24 * 60 * 60 }],
      targetClans: [{ clanTag: "#R80L8VYG", clanType: "FWA" }],
    };
    prismaMock.reminder.findMany.mockResolvedValue([reminder]);
    prismaMock.trackedClan.findMany.mockResolvedValue([{ tag: "#R80L8VYG", name: "Tracked Clan" }]);
    prismaMock.currentWar.findMany.mockResolvedValue([
      {
        clanTag: "#R80L8VYG",
        clanName: "Tracked Clan",
        warId: 1000267,
        state: "preparation",
        startTime: new Date("2026-04-28T14:03:35.852Z"),
        endTime: eventEndsAt,
        updatedAt: new Date(nowMs),
      },
    ]);
    prismaMock.currentWar.findFirst.mockResolvedValue({
      clanTag: "#R80L8VYG",
      clanName: "Tracked Clan",
      warId: 1000267,
      state: "inWar",
      startTime: new Date("2026-04-28T14:03:35.852Z"),
      endTime: eventEndsAt,
      updatedAt: new Date(nowMs),
    });
    installReminderFireLogStore();
    const dispatch = {
      dispatchReminder: vi
        .fn()
        .mockResolvedValueOnce({
          status: "failed",
          errorMessage: "channel_unavailable_or_not_text_based",
        })
        .mockResolvedValueOnce({
          status: "sent",
          messageId: "msg-should-not-send",
        }),
    };

    const firstCounts = await runReminderSchedulerCycle({
      client: {} as any,
      dispatch: dispatch as any,
      nowMs,
      intervalMs: 60_000,
    });
    const secondCounts = await runReminderSchedulerCycle({
      client: {} as any,
      dispatch: dispatch as any,
      nowMs: nowMs + 90_000,
      intervalMs: 60_000,
    });

    expect(firstCounts).toEqual({
      evaluated: 1,
      fired: 0,
      deduped: 0,
      failed: 1,
    });
    expect(secondCounts).toEqual({
      evaluated: 1,
      fired: 0,
      deduped: 1,
      failed: 0,
    });
    expect(dispatch.dispatchReminder).toHaveBeenCalledTimes(1);
  });

  it("does not retry a channel failure for a 24h CWL reminder", async () => {
    const nowMs = Date.parse("2026-06-05T22:37:13.120Z");
    const reminder = {
      id: "rem-cwl-channel",
      guildId: "guild-1",
      channelId: "channel-cwl",
      type: ReminderType.WAR_CWL,
      isEnabled: true,
      createdAt: new Date("2026-06-05T00:00:00.000Z"),
      times: [{ offsetSeconds: 24 * 60 * 60 }],
      targetClans: [{ clanTag: "#2C80JCVJQ", clanType: ReminderTargetClanType.CWL }],
    };
    prismaMock.reminder.findMany.mockResolvedValue([reminder]);
    prismaMock.trackedClan.findMany.mockResolvedValue([]);
    prismaMock.cwlTrackedClan.findMany.mockResolvedValue([
      { tag: "#2C80JCVJQ", name: "Rising Dynasty" },
    ]);
    prismaMock.currentWar.findMany.mockResolvedValue([]);
    setTodoSnapshotRows({
      cwlRows: [
        {
          cwlClanTag: "#2C80JCVJQ",
          cwlClanName: "Rising Dynasty",
          cwlPhase: "preparation",
          cwlEndsAt: new Date(nowMs),
          updatedAt: new Date(nowMs),
        },
      ],
    });
    installReminderFireLogStore();
    const dispatch = {
      dispatchReminder: vi
        .fn()
        .mockResolvedValueOnce({
          status: "failed",
          errorMessage: "channel_unavailable_or_not_text_based",
        })
        .mockResolvedValueOnce({
          status: "sent",
          messageId: "msg-should-not-send",
        }),
    };

    const firstCounts = await runReminderSchedulerCycle({
      client: {} as any,
      dispatch: dispatch as any,
      nowMs,
      intervalMs: 60_000,
    });
    const secondCounts = await runReminderSchedulerCycle({
      client: {} as any,
      dispatch: dispatch as any,
      nowMs: nowMs + 90_000,
      intervalMs: 60_000,
    });

    expect(firstCounts).toEqual({
      evaluated: 1,
      fired: 0,
      deduped: 0,
      failed: 1,
    });
    expect(secondCounts).toEqual({
      evaluated: 1,
      fired: 0,
      deduped: 1,
      failed: 0,
    });
    expect(dispatch.dispatchReminder).toHaveBeenCalledTimes(1);
  });

  it("stops retrying a 24h WAR_CWL attack_window_not_active reminder after the retry window expires", async () => {
    const nowMs = Date.parse("2026-04-29T13:01:38.901Z");
    const eventEndsAt = new Date(nowMs + 24 * 60 * 60 * 1000);
    const reminder = {
      id: "rem-war",
      guildId: "guild-1",
      channelId: "channel-war",
      type: ReminderType.WAR_CWL,
      isEnabled: true,
      createdAt: new Date("2026-04-28T00:00:00.000Z"),
      times: [{ offsetSeconds: 24 * 60 * 60 }],
      targetClans: [{ clanTag: "#R80L8VYG", clanType: "FWA" }],
    };
    prismaMock.reminder.findMany.mockResolvedValue([reminder]);
    prismaMock.trackedClan.findMany.mockResolvedValue([{ tag: "#R80L8VYG", name: "Tracked Clan" }]);
    prismaMock.currentWar.findMany.mockResolvedValue([
      {
        clanTag: "#R80L8VYG",
        clanName: "Tracked Clan",
        warId: 1000267,
        state: "preparation",
        startTime: new Date("2026-04-28T14:03:35.852Z"),
        endTime: eventEndsAt,
        updatedAt: new Date(nowMs),
      },
    ]);
    prismaMock.currentWar.findFirst.mockResolvedValue({
      clanTag: "#R80L8VYG",
      clanName: "Tracked Clan",
      warId: 1000267,
      state: "inWar",
      startTime: new Date("2026-04-28T14:03:35.852Z"),
      endTime: eventEndsAt,
      updatedAt: new Date(nowMs),
    });
    const fireLogs = installReminderFireLogStore();
    const dispatch = {
      dispatchReminder: vi.fn().mockResolvedValue({
        status: "failed",
        errorMessage: "attack_window_not_active",
      }),
    };

    const firstCounts = await runReminderSchedulerCycle({
      client: {} as any,
      dispatch: dispatch as any,
      nowMs,
      intervalMs: 60_000,
    });
    const secondCounts = await runReminderSchedulerCycle({
      client: {} as any,
      dispatch: dispatch as any,
      nowMs: nowMs + 16 * 60 * 1000,
      intervalMs: 60_000,
    });

    expect(firstCounts).toEqual({
      evaluated: 1,
      fired: 0,
      deduped: 0,
      failed: 1,
    });
    expect(secondCounts).toEqual({
      evaluated: 1,
      fired: 0,
      deduped: 1,
      failed: 0,
    });
    expect(dispatch.dispatchReminder).toHaveBeenCalledTimes(1);
    expect(fireLogs.byId.values().next().value).toMatchObject({
      dispatchStatus: ReminderDispatchStatus.FAILED,
      errorMessage: "attack_window_not_active",
    });
  });
});

describe("ReminderSchedulerService battle-day transition trigger", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prismaMock.reminder.findMany.mockResolvedValue([]);
    prismaMock.reminderFireLog.findUnique.mockResolvedValue(null);
    prismaMock.reminderFireLog.updateMany.mockResolvedValue({ count: 0 });
    prismaMock.reminderFireLog.update.mockResolvedValue({});
    prismaMock.maintenanceWindowRuntimeState.findUnique.mockResolvedValue(null);
    prismaMock.maintenanceWindowRuntimeState.upsert.mockResolvedValue({});
    prismaMock.currentWar.findFirst.mockResolvedValue(null);
    prismaMock.currentWar.findMany.mockResolvedValue([]);
    prismaMock.trackedClan.findMany.mockResolvedValue([]);
    prismaMock.raidTrackedClan.findMany.mockReset();
    prismaMock.raidTrackedClan.findMany.mockImplementation(async () => []);
    prismaMock.cwlTrackedClan.findMany.mockResolvedValue([]);
    setTodoSnapshotRows({});
  });

  it("defers a 24h WAR_CWL reminder while maintenance is active and still sends once after maintenance over", async () => {
    const nowMs = Date.parse("2026-04-29T13:01:38.901Z");
    const battleDayStartMs = nowMs - 20 * 60 * 1000;
    const eventEndsAt = new Date(nowMs + 23 * 60 * 60 * 1000 + 40 * 60 * 1000);
    const warStartTime = new Date(battleDayStartMs - 6 * 60 * 60 * 1000);
    const reminder = {
      id: "rem-war-transition-maintenance",
      guildId: "guild-1",
      channelId: "channel-war",
      type: ReminderType.WAR_CWL,
      isEnabled: true,
      createdAt: new Date("2026-04-28T00:00:00.000Z"),
      times: [{ offsetSeconds: 24 * 60 * 60 }],
      targetClans: [{ clanTag: "#R80L8VYG", clanType: "FWA" }],
    };
    prismaMock.reminder.findMany.mockResolvedValue([reminder]);
    prismaMock.currentWar.findFirst.mockResolvedValue({
      clanTag: "#R80L8VYG",
      clanName: "Tracked Clan",
      warId: 1000267,
      state: "inWar",
      startTime: warStartTime,
      endTime: eventEndsAt,
      updatedAt: new Date(nowMs),
    });

    const fireLogs = installReminderFireLogStore();
    const dedupeKey =
      "guild-1|rem-war-transition-maintenance|FWA|#R80L8VYG|WAR:war-id:1000267|86400";
    const seedRecord: SchedulerFireLogRecord = {
      id: "fire-seeded-maintenance",
      dedupeKey,
      dispatchStatus: ReminderDispatchStatus.FAILED,
      errorMessage: "attack_window_not_active",
      messageId: null,
      dispatchedAt: new Date(nowMs - 30 * 60 * 1000),
    };
    fireLogs.byId.set(seedRecord.id, seedRecord);
    fireLogs.byDedupeKey.set(dedupeKey, seedRecord);

    const maintenanceRow = {
      guildId: "guild-1",
      active: true,
      detectedAt: new Date(nowMs - 35 * 60 * 1000),
      lastObservedAt: new Date(nowMs - 10 * 60 * 1000),
      lastOverAt: null,
      detectedClanTag: "#R80L8VYG",
      detectedStatusCode: 503,
      lastChannelId: "maintenance-channel",
      lastChannelSource: "maintenance" as const,
      createdAt: new Date(nowMs - 35 * 60 * 1000),
      updatedAt: new Date(nowMs - 10 * 60 * 1000),
    };
    let maintenanceActive = true;
    prismaMock.maintenanceWindowRuntimeState.findUnique.mockImplementation(async () =>
      maintenanceActive ? maintenanceRow : null,
    );

    const dispatch = {
      dispatchReminder: vi.fn().mockResolvedValue({
        status: "sent",
        messageId: "msg-retry",
      }),
    };
    const warnSpy = vi.spyOn(dozzleConsoleSink, "warn").mockImplementation(() => undefined);
    const errorSpy = vi.spyOn(dozzleConsoleSink, "error").mockImplementation(() => undefined);

    const firstCounts = await fireBattleDayTransitionWar24hRemindersForClan({
      client: {} as any,
      dispatch: dispatch as any,
      guildId: "guild-1",
      clanTag: "#R80L8VYG",
      clanName: "Tracked Clan",
      warId: 1000267,
      warStartTime,
      warEndTime: eventEndsAt,
      nowMs,
    });

    maintenanceActive = false;
    const secondCounts = await fireBattleDayTransitionWar24hRemindersForClan({
      client: {} as any,
      dispatch: dispatch as any,
      guildId: "guild-1",
      clanTag: "#R80L8VYG",
      clanName: "Tracked Clan",
      warId: 1000267,
      warStartTime,
      warEndTime: eventEndsAt,
      nowMs: nowMs + 20 * 60_000,
      triggerSource: "maintenance_over",
    });

    const thirdCounts = await fireBattleDayTransitionWar24hRemindersForClan({
      client: {} as any,
      dispatch: dispatch as any,
      guildId: "guild-1",
      clanTag: "#R80L8VYG",
      clanName: "Tracked Clan",
      warId: 1000267,
      warStartTime,
      warEndTime: eventEndsAt,
      nowMs: nowMs + 21 * 60_000,
      triggerSource: "maintenance_over",
    });

    expect(firstCounts).toEqual({
      evaluated: 1,
      fired: 0,
      deduped: 0,
      failed: 0,
    });
    expect(secondCounts).toEqual({
      evaluated: 1,
      fired: 1,
      deduped: 0,
      failed: 0,
    });
    expect(thirdCounts).toEqual({
      evaluated: 1,
      fired: 0,
      deduped: 1,
      failed: 0,
    });
    expect(dispatch.dispatchReminder).toHaveBeenCalledTimes(1);
    expect(
      warnSpy.mock.calls.some(([message]) =>
        String(message).includes("event=skipped_maintenance_active"),
      ),
    ).toBe(true);
    expect(
      warnSpy.mock.calls.some(([message]) =>
        String(message).includes("reason=persisted_maintenance_active"),
      ),
    ).toBe(true);
    expect(errorSpy.mock.calls.some(([message]) => String(message).includes("event=failed"))).toBe(
      false,
    );
    expect(fireLogs.byId.get("fire-seeded-maintenance")?.dispatchStatus).toBe(
      ReminderDispatchStatus.SENT,
    );
    expect(fireLogs.byId.get("fire-seeded-maintenance")?.messageId).toBe("msg-retry");
  });

  it("re-fires a 24h WAR_CWL reminder after maintenance clears and dedupes once sent", async () => {
    const nowMs = Date.parse("2026-04-29T13:01:38.901Z");
    const battleDayStartMs = nowMs - 10 * 60 * 1000;
    const eventEndsAt = new Date(nowMs + 23 * 60 * 60 * 1000 + 50 * 60 * 1000);
    const warStartTime = new Date(battleDayStartMs - 6 * 60 * 60 * 1000);
    const reminder = {
      id: "rem-war-transition",
      guildId: "guild-1",
      channelId: "channel-war",
      type: ReminderType.WAR_CWL,
      isEnabled: true,
      createdAt: new Date("2026-04-28T00:00:00.000Z"),
      times: [{ offsetSeconds: 24 * 60 * 60 }],
      targetClans: [{ clanTag: "#R80L8VYG", clanType: "FWA" }],
    };
    prismaMock.reminder.findMany.mockResolvedValue([reminder]);
    prismaMock.currentWar.findFirst.mockResolvedValue({
      clanTag: "#R80L8VYG",
      clanName: "Tracked Clan",
      warId: 1000267,
      state: "inWar",
      startTime: warStartTime,
      endTime: eventEndsAt,
      updatedAt: new Date(nowMs),
    });

    const fireLogs = installReminderFireLogStore();
    const dedupeKey = "guild-1|rem-war-transition|FWA|#R80L8VYG|WAR:war-id:1000267|86400";
    const seedRecord: SchedulerFireLogRecord = {
      id: "fire-seeded",
      dedupeKey,
      dispatchStatus: ReminderDispatchStatus.FAILED,
      errorMessage: "attack_window_not_active",
      messageId: null,
      dispatchedAt: new Date(nowMs - 30 * 60 * 1000),
    };
    fireLogs.byId.set(seedRecord.id, seedRecord);
    fireLogs.byDedupeKey.set(dedupeKey, seedRecord);

    const dispatch = {
      dispatchReminder: vi
        .fn()
        .mockResolvedValueOnce({
          status: "failed",
          errorMessage: "attack_window_not_active",
        })
        .mockResolvedValueOnce({
          status: "sent",
          messageId: "msg-retry",
        }),
    };
    const infoSpy = vi.spyOn(dozzleConsoleSink, "info").mockImplementation(() => undefined);
    const warnSpy = vi.spyOn(dozzleConsoleSink, "warn").mockImplementation(() => undefined);
    const errorSpy = vi.spyOn(dozzleConsoleSink, "error").mockImplementation(() => undefined);

    const firstCounts = await fireBattleDayTransitionWar24hRemindersForClan({
      client: {} as any,
      dispatch: dispatch as any,
      guildId: "guild-1",
      clanTag: "#R80L8VYG",
      clanName: "Tracked Clan",
      warId: 1000267,
      warStartTime,
      warEndTime: eventEndsAt,
      nowMs,
    });
    const secondCounts = await fireBattleDayTransitionWar24hRemindersForClan({
      client: {} as any,
      dispatch: dispatch as any,
      guildId: "guild-1",
      clanTag: "#R80L8VYG",
      clanName: "Tracked Clan",
      warId: 1000267,
      warStartTime,
      warEndTime: eventEndsAt,
      nowMs: nowMs + 3 * 60_000,
    });
    const thirdCounts = await fireBattleDayTransitionWar24hRemindersForClan({
      client: {} as any,
      dispatch: dispatch as any,
      guildId: "guild-1",
      clanTag: "#R80L8VYG",
      clanName: "Tracked Clan",
      warId: 1000267,
      warStartTime,
      warEndTime: eventEndsAt,
      nowMs: nowMs + 4 * 60_000,
    });

    expect(firstCounts).toEqual({
      evaluated: 1,
      fired: 0,
      deduped: 0,
      failed: 1,
    });
    expect(secondCounts).toEqual({
      evaluated: 1,
      fired: 1,
      deduped: 0,
      failed: 0,
    });
    expect(thirdCounts).toEqual({
      evaluated: 1,
      fired: 0,
      deduped: 1,
      failed: 0,
    });
    expect(dispatch.dispatchReminder).toHaveBeenCalledTimes(2);
    expect(
      infoSpy.mock.calls.some(([message]) =>
        String(message).includes("event=transition_triggered"),
      ),
    ).toBe(true);
    expect(
      infoSpy.mock.calls.some(([message]) =>
        String(message).includes("event=sent"),
      ),
    ).toBe(true);
    expect(
      infoSpy.mock.calls.some(([message]) =>
        String(message).includes("event=deduped"),
      ),
    ).toBe(true);
    expect(
      warnSpy.mock.calls.some(([message]) =>
        String(message).includes("event=skipped_maintenance_active"),
      ),
    ).toBe(true);
    expect(
      errorSpy.mock.calls.some(([message]) =>
        String(message).includes("event=failed"),
      ),
    ).toBe(false);
    expect(fireLogs.byId.get("fire-seeded")?.dispatchStatus).toBe(
      ReminderDispatchStatus.SENT,
    );
    expect(fireLogs.byId.get("fire-seeded")?.messageId).toBe("msg-retry");
  });

  it("logs skipped_no_reminder when no 24h reminder exists", async () => {
    const nowMs = Date.parse("2026-04-29T13:01:38.901Z");
    prismaMock.reminder.findMany.mockResolvedValue([
      {
        id: "rem-war-short",
        guildId: "guild-1",
        channelId: "channel-war",
        type: ReminderType.WAR_CWL,
        isEnabled: true,
        createdAt: new Date("2026-04-28T00:00:00.000Z"),
        times: [{ offsetSeconds: 60 * 60 }],
        targetClans: [{ clanTag: "#R80L8VYG", clanType: "FWA" }],
      },
    ]);
    prismaMock.currentWar.findFirst.mockResolvedValue({
      clanTag: "#R80L8VYG",
      clanName: "Tracked Clan",
      warId: 1000267,
      state: "inWar",
      startTime: new Date("2026-04-28T14:03:35.852Z"),
      endTime: new Date(nowMs + 60 * 60 * 1000),
      updatedAt: new Date(nowMs),
    });
    const infoSpy = vi.spyOn(dozzleConsoleSink, "info").mockImplementation(() => undefined);

    const counts = await fireBattleDayTransitionWar24hRemindersForClan({
      client: {} as any,
      guildId: "guild-1",
      clanTag: "#R80L8VYG",
      clanName: "Tracked Clan",
      warId: 1000267,
      warStartTime: new Date("2026-04-28T14:03:35.852Z"),
      warEndTime: new Date(nowMs + 60 * 60 * 1000),
      nowMs,
    });

    expect(counts).toEqual({
      evaluated: 0,
      fired: 0,
      deduped: 0,
      failed: 0,
    });
    expect(
      infoSpy.mock.calls.some(([message]) =>
        String(message).includes("event=skipped_no_reminder"),
      ),
    ).toBe(true);
  });
});

describe("ReminderSchedulerService startup fence", () => {
  const nowMs = Date.parse("2026-06-05T22:37:13.120Z");
  const restartedAtMs = nowMs - 60_000;

  beforeEach(() => {
    vi.clearAllMocks();
    prismaMock.reminderFireLog.findUnique.mockResolvedValue(null);
    prismaMock.reminderFireLog.updateMany.mockResolvedValue({ count: 0 });
    prismaMock.reminderFireLog.update.mockResolvedValue({});
    prismaMock.maintenanceWindowRuntimeState.findUnique.mockResolvedValue(null);
    prismaMock.maintenanceWindowRuntimeState.upsert.mockResolvedValue({});
    prismaMock.currentWar.findMany.mockResolvedValue([]);
    prismaMock.trackedClan.findMany.mockResolvedValue([]);
    prismaMock.raidTrackedClan.findMany.mockResolvedValue([]);
    prismaMock.cwlTrackedClan.findMany.mockResolvedValue([]);
    setTodoSnapshotRows({});
    warStartupReconciliationGate.arm(restartedAtMs);
  });

  afterEach(() => {
    warStartupReconciliationGate.reset();
  });

  function setReminder(clanTag: string, clanType: ReminderTargetClanType, offsetSeconds: number) {
    prismaMock.reminder.findMany.mockResolvedValue([
      {
        id: "rem-fence",
        guildId: "guild-1",
        channelId: "channel-1",
        type: ReminderType.WAR_CWL,
        isEnabled: true,
        createdAt: new Date("2026-06-05T00:00:00.000Z"),
        times: [{ offsetSeconds }],
        targetClans: [{ clanTag, clanType }],
      },
    ]);
  }

  function runCycle(dispatch: unknown) {
    return runReminderSchedulerCycle({
      client: {} as any,
      dispatch: dispatch as any,
      nowMs,
      intervalMs: 60_000,
    });
  }

  it("does not send a war row read while held, even if reconciliation completes mid-read", async () => {
    setReminder("#PYLQ0289", ReminderTargetClanType.FWA, 15 * 60);
    warStartupReconciliationGate.setWarPollTargets(
      [{ guildId: "guild-1", clanTag: "#PYLQ0289" }],
      restartedAtMs,
    );
    const war = {
      clanTag: "#PYLQ0289",
      clanName: "War Clan",
      warId: 901,
      state: "inWar",
      startTime: new Date(nowMs - 23 * 60 * 60 * 1000),
      endTime: new Date(nowMs + 15 * 60 * 1000),
      updatedAt: new Date(nowMs),
    };
    prismaMock.currentWar.findMany.mockImplementationOnce(async () => {
      // The war poll commits fresh rows and opens the fence after this query read the old ones.
      warStartupReconciliationGate.markWarReconciled("guild-1", "#PYLQ0289", nowMs);
      return [war];
    });
    prismaMock.currentWar.findMany.mockResolvedValue([war]);
    const fireLogs = installReminderFireLogStore();
    const dispatch = {
      dispatchReminder: vi.fn().mockResolvedValue({ status: "sent", messageId: "msg-1" }),
    };

    await runCycle(dispatch);
    expect(dispatch.dispatchReminder).not.toHaveBeenCalled();
    expect(fireLogs.byId.size).toBe(0);

    await runCycle(dispatch);
    expect(dispatch.dispatchReminder).toHaveBeenCalledTimes(1);
    expect(fireLogs.byId.size).toBe(1);
  });

  it("holds a CWL reminder until its Todo snapshot is rebuilt after reconciliation", async () => {
    setReminder("#2C80JCVJQ", ReminderTargetClanType.CWL, 24 * 60 * 60);
    prismaMock.cwlTrackedClan.findMany.mockResolvedValue([
      { tag: "#2C80JCVJQ", name: "Rising Dynasty" },
    ]);
    const setProjection = (lastUpdatedAt: Date) =>
      setTodoSnapshotRows({
        cwlRows: [
          {
            cwlClanTag: "#2C80JCVJQ",
            cwlClanName: "Rising Dynasty",
            cwlPhase: "preparation",
            cwlEndsAt: new Date(nowMs),
            lastUpdatedAt,
            updatedAt: lastUpdatedAt,
          },
        ],
      });
    const fireLogs = installReminderFireLogStore();
    const dispatch = {
      dispatchReminder: vi.fn().mockResolvedValue({ status: "sent", messageId: "msg-cwl" }),
    };

    // Not yet reconciled.
    setProjection(new Date(restartedAtMs - 60_000));
    await runCycle(dispatch);
    // Reconciled, but the projection still predates it.
    warStartupReconciliationGate.markCwlReconciled("#2C80JCVJQ", nowMs - 10_000);
    await runCycle(dispatch);
    expect(dispatch.dispatchReminder).not.toHaveBeenCalled();
    expect(fireLogs.byId.size).toBe(0);

    setProjection(new Date(nowMs - 5_000));
    await runCycle(dispatch);
    expect(dispatch.dispatchReminder).toHaveBeenCalledTimes(1);
    expect(fireLogs.byId.size).toBe(1);
  });
});

describe("ReminderSchedulerService recovery after a process dies before dispatch", () => {
  const nowMs = Date.parse("2026-04-05T00:00:00.000Z");
  const rows = new Map<string, any>();

  beforeEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
    vi.spyOn(Date, "now").mockReturnValue(nowMs);
    rows.clear();
    prismaMock.reminder.findMany.mockResolvedValue([
      {
        id: "rem-crash",
        guildId: "guild-1",
        channelId: "channel-1",
        type: ReminderType.WAR_CWL,
        isEnabled: true,
        times: [{ offsetSeconds: 60 * 60 }],
        targetClans: [{ clanTag: "#PYLQ0289", clanType: "FWA" }],
      },
    ]);
    prismaMock.currentWar.findMany.mockResolvedValue([
      {
        clanTag: "#PYLQ0289",
        clanName: "War Clan",
        warId: 901,
        state: "inWar",
        startTime: new Date(nowMs - 23 * 60 * 60 * 1000),
        endTime: new Date(nowMs + 30 * 60 * 1000),
        updatedAt: new Date(nowMs),
      },
    ]);
    prismaMock.trackedClan.findMany.mockResolvedValue([]);
    prismaMock.raidTrackedClan.findMany.mockResolvedValue([]);
    prismaMock.cwlTrackedClan.findMany.mockResolvedValue([]);
    setTodoSnapshotRows({});

    prismaMock.reminderFireLog.create.mockImplementation(async ({ data }: any) => {
      if (rows.has(data.dedupeKey)) throw { code: "P2002" };
      // Mirrors the column default, so omitting the status would read as delivered.
      const row = { id: "fire-1", dispatchStatus: ReminderDispatchStatus.SENT, errorMessage: null, ...data };
      rows.set(data.dedupeKey, row);
      return { id: row.id };
    });
    prismaMock.reminderFireLog.findUnique.mockImplementation(async ({ where }: any) => {
      const row = rows.get(where.dedupeKey);
      return row ? { ...row } : null;
    });
    prismaMock.reminderFireLog.updateMany.mockImplementation(async ({ where, data }: any) => {
      const row = [...rows.values()].find((entry) => entry.id === where.id);
      const matches = where.dispatchStatus?.not
        ? row?.dispatchStatus !== where.dispatchStatus.not
        : row?.dispatchStatus === where.dispatchStatus && row?.errorMessage === where.errorMessage;
      if (!row || !matches) {
        return { count: 0 };
      }
      Object.assign(row, data);
      return { count: 1 };
    });
    prismaMock.reminderFireLog.update.mockImplementation(async ({ where, data }: any) => {
      Object.assign([...rows.values()].find((entry) => entry.id === where.id), data);
      return {};
    });
  });

  const cycle = (dispatchReminder: ReturnType<typeof vi.fn>, atMs: number) =>
    runReminderSchedulerCycle({
      client: {} as any,
      dispatch: { dispatchReminder } as any,
      nowMs: atMs,
      intervalMs: 60_000,
    });

  /** Claim a row, then never return from Discord, as a killed process would. */
  async function dieDuringDispatch(): Promise<void> {
    const hung = vi.fn(() => new Promise<never>(() => undefined));
    void cycle(hung, nowMs);
    await vi.waitFor(() => expect(hung).toHaveBeenCalledTimes(1));
  }

  const onlyRow = () => [...rows.values()][0];
  const sent = () => vi.fn().mockResolvedValue({ status: "sent", messageId: "msg-1" });

  it("delivers the same observed war independently to each guild and dedupes each guild separately", async () => {
    const clanTag = "#2QG2C08UP";
    const getClan = vi.fn().mockResolvedValue({ tag: clanTag, name: "Shared API Clan", members: [] });
    vi.spyOn(playerCurrentService, "listPlayerCurrentByTags").mockResolvedValue(new Map());
    const activity = new ActivityService({ getClan } as any);
    const pollCycleId = `tb8-scheduler-${Date.now()}`;
    const [observedA, observedB] = await Promise.all([
      activity.observeClanDetailed("guild-a", clanTag, { activityObserveCycleId: pollCycleId }),
      activity.observeClanDetailed("guild-b", clanTag, { activityObserveCycleId: pollCycleId }),
    ]);
    expect(getClan).toHaveBeenCalledTimes(1);
    expect(observedA.clanName).toBe("Shared API Clan");
    expect(observedB.clanName).toBe(observedA.clanName);
    const legacyConfig = {
      tag: clanTag, clanBadge: null, shortName: null, mailChannelId: null, logChannelId: null,
      leaderChannelId: null, chatChannelId: null, clanRoleId: null, leadRoleId: null, repRoleId: null,
      notifyChannelId: null, notifyRole: null, notifyEnabled: false,
    };
    const guildConfig = (guildId: string) => resolveTrackedClanGuildConfig(guildId, clanTag, legacyConfig, {
      id: `config-${guildId}`, guildId, clanTag, clanBadge: `badge-${guildId}`,
      notifyChannelId: `channel-${guildId}`,
    } as any);
    expect(guildConfig("guild-a").clanBadge).toBe("badge-guild-a");
    expect(guildConfig("guild-b").clanBadge).toBe("badge-guild-b");

    prismaMock.reminder.findMany.mockResolvedValue(["guild-a", "guild-b"].map((guildId) => ({
      id: `rem-${guildId}`,
      guildId,
      channelId: guildConfig(guildId).notifyChannelId!,
      type: ReminderType.WAR_CWL,
      isEnabled: true,
      times: [{ offsetSeconds: 3600 }],
      targetClans: [{ clanTag, clanType: "FWA" }],
    })));
    prismaMock.currentWar.findMany.mockResolvedValue(["guild-a", "guild-b"].map((guildId) => ({
      guildId,
      clanTag,
      clanName: "Shared API Clan",
      warId: 777,
      state: "inWar",
      startTime: new Date(nowMs - 23 * 60 * 60 * 1000),
      endTime: new Date(nowMs + 30 * 60 * 1000),
      updatedAt: new Date(nowMs),
    })));
    const firstDispatch = sent();

    await expect(cycle(firstDispatch, nowMs)).resolves.toMatchObject({ fired: 2, deduped: 0 });
    expect(firstDispatch).toHaveBeenCalledTimes(2);
    expect(firstDispatch).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ guildId: "guild-a", channelId: "channel-guild-a" }));
    expect(firstDispatch).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ guildId: "guild-b", channelId: "channel-guild-b" }));
    expect([...rows.keys()]).toEqual(expect.arrayContaining([
      expect.stringContaining("guild-a|rem-guild-a|"),
      expect.stringContaining("guild-b|rem-guild-b|"),
    ]));

    const secondDispatch = sent();
    await expect(cycle(secondDispatch, nowMs + 1)).resolves.toMatchObject({ fired: 0, deduped: 2 });
    expect(secondDispatch).not.toHaveBeenCalled();
  });

  it("suppresses a legacy reminder claim after the migration guild-prefix rewrite", async () => {
    const guildId = "guild-a";
    const reminderId = "rem-legacy-a";
    const clanTag = "#2QG2C08UP";
    const eventIdentity = "WAR:war-id:777";
    prismaMock.reminder.findMany.mockResolvedValue([{
      id: reminderId,
      guildId,
      channelId: "channel-a",
      type: ReminderType.WAR_CWL,
      isEnabled: true,
      times: [{ offsetSeconds: 3600 }],
      targetClans: [{ clanTag, clanType: "FWA" }],
    }]);
    prismaMock.currentWar.findMany.mockResolvedValue([{
      guildId,
      clanTag,
      clanName: "Shared API Clan",
      warId: 777,
      state: "inWar",
      startTime: new Date(nowMs - 23 * 60 * 60 * 1000),
      endTime: new Date(nowMs + 30 * 60 * 1000),
      updatedAt: new Date(nowMs),
    }]);
    const migratedKey = buildReminderDedupeKey({
      guildId, reminderId, clanTag, clanType: ReminderTargetClanType.FWA, eventIdentity, offsetSeconds: 3600,
    });
    const preMigrationKey = migratedKey.slice(`${guildId}|`.length);
    expect(migratedKey).toBe(`${guildId}|${preMigrationKey}`);
    rows.set(migratedKey, {
      id: "migrated-old-claim",
      dedupeKey: migratedKey,
      guildId,
      dispatchStatus: ReminderDispatchStatus.SENT,
      errorMessage: null,
      messageId: "historic-message",
    });

    const dispatch = sent();
    await expect(cycle(dispatch, nowMs)).resolves.toMatchObject({ fired: 0, deduped: 1 });
    expect(dispatch).not.toHaveBeenCalled();
    expect(rows.has(preMigrationKey)).toBe(false);
  });

  it("leaves an unconfirmed send marked in FAILED rather than sent", async () => {
    await dieDuringDispatch();
    expect(onlyRow()).toMatchObject({ dispatchStatus: ReminderDispatchStatus.FAILED });
    expect(onlyRow().errorMessage).toMatch(new RegExp(`^reminder_claim\\|[^|]+\\|acquired_at_ms=${nowMs}$`));
  });

  it("does not resend while the claim lease is still live", async () => {
    await dieDuringDispatch();
    const dispatch = sent();
    await expect(cycle(dispatch, nowMs + REMINDER_DISPATCH_CLAIM_LEASE_MS - 1)).resolves.toMatchObject({
      fired: 0,
      deduped: 1,
    });
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("timestamps acquisition after a slow scheduler cycle snapshot", async () => {
    const hung = vi.fn(() => new Promise<never>(() => undefined));
    void cycle(hung, nowMs - 10 * 60_000);
    await vi.waitFor(() => expect(hung).toHaveBeenCalledTimes(1));

    const dispatch = sent();
    await expect(cycle(dispatch, nowMs + REMINDER_DISPATCH_CLAIM_LEASE_MS - 1)).resolves.toMatchObject({
      fired: 0,
      deduped: 1,
    });
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("recovers and sends once after the lease expires, then never again", async () => {
    await dieDuringDispatch();
    const dispatch = sent();
    await expect(cycle(dispatch, nowMs + REMINDER_DISPATCH_CLAIM_LEASE_MS)).resolves.toMatchObject({
      fired: 1,
    });
    expect(onlyRow()).toMatchObject({ dispatchStatus: ReminderDispatchStatus.SENT, messageId: "msg-1", errorMessage: null });
    await cycle(dispatch, nowMs + 3 * REMINDER_DISPATCH_CLAIM_LEASE_MS);
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it("retries after restart a send that shutdown cut off", async () => {
    const shuttingDown = vi.spyOn(runtimeLifecycle, "isShuttingDown").mockReturnValue(false);
    try {
      // client.destroy() makes an in-flight send fail although nothing was rejected by Discord.
      const interrupted = vi.fn(async () => {
        shuttingDown.mockReturnValue(true);
        return { status: "failed", errorMessage: "Expected token to be set for this request" };
      });
      await cycle(interrupted, nowMs);
      expect(onlyRow()).toMatchObject({ dispatchStatus: ReminderDispatchStatus.FAILED });
    } finally {
      shuttingDown.mockRestore();
    }
    const dispatch = sent();
    await expect(cycle(dispatch, nowMs + REMINDER_DISPATCH_CLAIM_LEASE_MS)).resolves.toMatchObject({ fired: 1 });
    expect(onlyRow()).toMatchObject({ dispatchStatus: ReminderDispatchStatus.SENT });
  });

  it("keeps a confirmed delivery when a superseded sender fails late", async () => {
    let failLate!: () => void;
    const slow = vi.fn(
      () =>
        new Promise((resolve) => {
          failLate = () => resolve({ status: "failed", errorMessage: "request timed out" });
        }),
    );
    const first = cycle(slow, nowMs);
    await vi.waitFor(() => expect(slow).toHaveBeenCalledTimes(1));
    await cycle(sent(), nowMs + REMINDER_DISPATCH_CLAIM_LEASE_MS);
    failLate();
    await first;
    expect(onlyRow()).toMatchObject({ dispatchStatus: ReminderDispatchStatus.SENT, errorMessage: null });
  });

  it("keeps a newer claim when a stale sender fails", async () => {
    let failOld!: () => void;
    const oldSender = vi.fn(() => new Promise((resolve) => {
      failOld = () => resolve({ status: "failed", errorMessage: "request timed out" });
    }));
    const oldAttempt = cycle(oldSender, nowMs);
    await vi.waitFor(() => expect(oldSender).toHaveBeenCalledTimes(1));
    const oldMarker = onlyRow().errorMessage;

    let confirmNew!: () => void;
    const newSender = vi.fn(() => new Promise((resolve) => {
      confirmNew = () => resolve({ status: "sent", messageId: "msg-new" });
    }));
    const newAttempt = cycle(newSender, nowMs + REMINDER_DISPATCH_CLAIM_LEASE_MS);
    await vi.waitFor(() => expect(newSender).toHaveBeenCalledTimes(1));
    const newMarker = onlyRow().errorMessage;
    expect(newMarker).not.toBe(oldMarker);

    failOld();
    await oldAttempt;
    expect(onlyRow()).toMatchObject({ dispatchStatus: ReminderDispatchStatus.FAILED, errorMessage: newMarker });

    confirmNew();
    await newAttempt;
    expect(onlyRow()).toMatchObject({ dispatchStatus: ReminderDispatchStatus.SENT, messageId: "msg-new" });
  });

  it("lets only one caller win an expired claim", async () => {
    await dieDuringDispatch();
    prismaMock.reminderFireLog.updateMany.mockResolvedValueOnce({ count: 0 });
    const dispatch = sent();
    await cycle(dispatch, nowMs + REMINDER_DISPATCH_CLAIM_LEASE_MS);
    expect(dispatch).not.toHaveBeenCalled();
  });
});
