import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const autoRoleStart = vi.hoisted(() => vi.fn(() => ({ started: true })));
const observeLoopArgs = vi.hoisted(() => ({ current: null as any }));
const observeLoopStart = vi.hoisted(() =>
  vi.fn((args: any) => {
    observeLoopArgs.current = args;
    return { started: true };
  }),
);
const reminderStart = vi.hoisted(() => vi.fn(() => ({ started: true })));
const userActivityReminderStart = vi.hoisted(() => vi.fn(() => ({ started: true })));
const fwaFeedStart = vi.hoisted(() => vi.fn());
const fwaBaseSwapDmReminderSchedulerStart = vi.hoisted(() => vi.fn(() => ({ started: true })));
const fwaBasesChecklistReminderSchedulerStart = vi.hoisted(() => vi.fn(() => ({ started: true })));
const layoutAlertSchedulerStart = vi.hoisted(() => vi.fn(() => ({ started: true })));
const rosterLifecycleSchedulerStart = vi.hoisted(() => vi.fn(() => ({ started: true })));
const statusServiceMock = vi.hoisted(() => ({
  markStarted: vi.fn(),
  markSucceeded: vi.fn(),
  markFailed: vi.fn(),
  markSkipped: vi.fn(),
  markDisabled: vi.fn(),
  listStatuses: vi.fn(),
  getStatus: vi.fn(),
}));
const recruitmentCooldownRemindersMock = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
const recruitmentRuleRemindersMock = vi.hoisted(
  () => vi.fn().mockResolvedValue({ evaluated: 0, sent: 0, failed: 0 }),
);
const defermentRemindersMock = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
const trackedMessageExpirationsMock = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
const trackedMessageSyncRemindersMock = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
const warEventPollMock = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
const warEventRefreshMock = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
const warEventCwlBaseSwapBattleDayRemindersMock = vi.hoisted(() =>
  vi.fn().mockResolvedValue(undefined),
);
const mirrorSyncMock = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
const cwlRegistryMock = vi.hoisted(() => ({
  rolloverCwlTrackedClanRegistryForSeason: vi.fn().mockResolvedValue({
    targetSeason: "2026-04",
    sourceSeason: null,
    copiedCount: 0,
    skippedReason: "target_season_already_populated",
    durationMs: 0,
  }),
  resolveCurrentCwlSeasonKey: vi.fn(() => "2026-04"),
}));
const fwaMatchChecklistAutoPostSchedulerStart = vi.hoisted(() => vi.fn(() => ({ started: true })));
const prismaMock = vi.hoisted(() => ({
  trackedClan: {
    findMany: vi.fn().mockResolvedValue([]),
  },
  trackedClanGuildConfig: {
    findMany: vi.fn().mockResolvedValue([]),
  },
  cwlTrackedClan: {
    findMany: vi.fn().mockResolvedValue([]),
  },
  allianceClanMembershipInterval: {
    findMany: vi.fn().mockResolvedValue([]),
    findFirst: vi.fn().mockResolvedValue(null),
    create: vi.fn().mockResolvedValue({}),
    update: vi.fn().mockResolvedValue({}),
  },
  $transaction: vi.fn(async (callback: any) => callback(prismaMock)),
  trackedMessage: {
    findMany: vi.fn().mockResolvedValue([]),
    findFirst: vi.fn().mockResolvedValue(null),
  },
}));
const isActivePollingModeMock = vi.hoisted(() => vi.fn(() => true));
const isMirrorPollingModeMock = vi.hoisted(() => vi.fn(() => false));
const resolvePollingModeMock = vi.hoisted(() => vi.fn(() => "active"));
const resolveRuntimeEnvironmentMock = vi.hoisted(() => vi.fn(() => "test"));
const activityObserveClanDetailedMock = vi.hoisted(() =>
  vi.fn().mockResolvedValue({
    clanTag: "#CLAN",
    clanName: "Clan",
    memberTags: [],
    members: [],
  }),
);
const linkedPlayerCurrentReconcileMock = vi.hoisted(() => ({
  reconcile: vi.fn().mockResolvedValue({
    linkedPlayersConsidered: 0,
    alreadyObservedTrackedPlayersSkipped: 0,
    departureCandidates: 0,
    staleOutsideOrClanlessCandidates: 0,
    refreshAttempted: 0,
    refreshSucceeded: 0,
    refreshFailed: 0,
    deferredByBatchBound: 0,
    unknownMembershipCandidates: 0,
    failedTrackedClanTags: [],
  }),
}));

vi.mock("../src/Commands", () => ({
  Commands: [],
}));

vi.mock("../src/services/StartupCommandRegistrationService", () => ({
  buildCommandRegistrationDebugSummary: vi.fn(() => ({
    commandCount: 0,
    rosterIncluded: false,
    rosterCreateOptionNames: [],
    rosterEditOptionNames: [],
  })),
  formatStartupLogFields: vi.fn((fields: Record<string, unknown>) =>
    Object.entries(fields)
      .map(([key, value]) => `${key}=${String(value)}`)
      .join(" "),
  ),
  getCommandRegistrationConfigFromEnv: vi.fn(() => ({})),
  getStartupErrorDiagnostics: vi.fn(() => ({
    code: "none",
    name: "Error",
    message: "none",
    causeCode: "none",
    causeName: "Error",
    causeMessage: "none",
    status: undefined,
    httpStatus: undefined,
    transientReason: "none",
    stackHead: "none",
  })),
  getStartupBootstrapRetryConfigFromEnv: vi.fn(() => ({
    baseBackoffMs: 1,
    maxBackoffMs: 1,
  })),
  getStartupRetryLogSummaryEveryFromEnv: vi.fn(() => 0),
  isTransientRegistrationError: vi.fn(() => false),
  registerGuildCommandsWithRetry: vi.fn().mockResolvedValue({ status: "success" }),
  runWithTransientRetry: vi.fn(async () => {
    const me = {
      permissions: {
        has: vi.fn(() => true),
      },
    };
    return {
      status: "success",
      attempts: 1,
      value: {
        guildId: "111111111111111111",
        guild: {
          id: "111111111111111111",
          members: {
            fetch: vi.fn().mockResolvedValue(me),
          },
        },
        me,
      },
    };
  }),
  shouldEmitStartupRetrySummary: vi.fn(() => false),
}));

vi.mock("../src/services/ActivityObserveStartupService", () => ({
  startActivityObserveLoop: observeLoopStart,
}));

vi.mock("../src/services/BotPollJobStatusService", () => ({
  botPollJobStatusService: statusServiceMock,
}));

vi.mock("../src/services/ReminderSchedulerService", () => ({
  ReminderSchedulerService: vi.fn().mockImplementation(() => ({
    start: reminderStart,
  })),
}));

vi.mock("../src/services/remindme/UserActivityReminderSchedulerService", () => ({
  UserActivityReminderSchedulerService: vi.fn().mockImplementation(() => ({
    start: userActivityReminderStart,
  })),
}));

vi.mock("../src/services/AutoRoleSchedulerService", () => ({
  AutoRoleSchedulerService: vi.fn().mockImplementation(() => ({
    start: autoRoleStart,
  })),
}));

vi.mock("../src/services/CwlRegistryService", () => ({
  rolloverCwlTrackedClanRegistryForSeason: cwlRegistryMock.rolloverCwlTrackedClanRegistryForSeason,
  resolveCurrentCwlSeasonKey: cwlRegistryMock.resolveCurrentCwlSeasonKey,
}));

vi.mock("../src/services/SettingsService", () => ({
  SettingsService: vi.fn().mockImplementation(() => ({
    get: vi.fn().mockResolvedValue(null),
    set: vi.fn().mockResolvedValue(undefined),
  })),
}));

vi.mock("../src/services/ActivityService", () => ({
  ActivityService: vi.fn().mockImplementation(() => ({
    observeClanDetailed: activityObserveClanDetailedMock,
  })),
}));

vi.mock("../src/services/LinkedPlayerCurrentReconcileService", () => ({
  linkedPlayerCurrentReconcileService: linkedPlayerCurrentReconcileMock,
}));

vi.mock("../src/services/WarEventLogService", () => ({
  WarEventLogService: vi.fn().mockImplementation(() => ({
    poll: warEventPollMock,
    refreshBattleDayPosts: warEventRefreshMock,
    sendCwlBaseSwapBattleDayReminders: warEventCwlBaseSwapBattleDayRemindersMock,
  })),
}));

vi.mock("../src/commands/Fwa", () => ({
  refreshAllTrackedWarMailPosts: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("../src/services/TelemetryIngestService", () => ({
  TelemetryIngestService: {
    getInstance: () => ({
      startAutoFlush: vi.fn(),
    }),
  },
}));

vi.mock("../src/services/telemetry/schedule", () => ({
  startTelemetryScheduleLoop: vi.fn(),
}));

vi.mock("../src/services/RecruitmentService", () => ({
  processRecruitmentCooldownReminders: recruitmentCooldownRemindersMock,
}));

vi.mock("../src/services/RecruitmentReminderService", () => ({
  processDueRecruitmentReminders: recruitmentRuleRemindersMock,
}));

vi.mock("../src/services/WeightInputDefermentService", () => ({
  processWeightInputDefermentStages: defermentRemindersMock,
}));

vi.mock("../src/services/TrackedMessageService", async () => {
  const actual = await vi.importActual<any>(
    "../src/services/TrackedMessageService",
  );
  return {
    ...actual,
    trackedMessageService: {
      processDueExpirations: trackedMessageExpirationsMock,
      processDueSyncReminders: trackedMessageSyncRemindersMock,
    },
  };
});

vi.mock("../src/services/HeatMapRefRebuildService", () => ({
  HeatMapRefRebuildService: vi.fn().mockImplementation(() => ({
    runScheduledRebuildCycle: vi.fn().mockResolvedValue({ status: "skipped" }),
  })),
}));

const nativeRegenRunTick = vi.hoisted(() => vi.fn().mockResolvedValue({ status: "skipped" }));
vi.mock("../src/services/NativeHeatMapRefRegenerationService", () => ({
  NativeHeatMapRefRegenerationService: vi.fn().mockImplementation(() => ({ runTick: nativeRegenRunTick })),
}));

vi.mock("../src/services/TodoSnapshotService", () => ({
  todoSnapshotService: {
    refreshActivatedTodoLinkedPlayerSnapshots: vi.fn().mockResolvedValue({
      activatedUserCount: 0,
      selectedPlayerCount: 0,
      trackedPlayerCount: 0,
      nonTrackedPlayerCount: 0,
      skippedNeverUsedUserCount: 0,
    }),
  },
}));

vi.mock("../src/services/CwlStateService", () => ({
  cwlStateService: {
    refreshTrackedCwlState: vi.fn().mockResolvedValue({}),
  },
}));

vi.mock("../src/services/UnlinkedMemberAlertService", () => ({
  unlinkedMemberAlertService: {
    reconcileGuildAlerts: vi.fn().mockResolvedValue({
      unresolvedCount: 0,
      resolvedCount: 0,
      alertedCount: 0,
    }),
  },
}));

vi.mock("../src/services/CoCQueueContext", () => ({
  runWithCoCQueueContext: vi.fn(async (_context: any, execute: any) => execute()),
}));

vi.mock("../src/services/CoCRequestQueueService", () => ({
  cocRequestQueueService: {
    getStatus: vi.fn(() => ({
      degraded: false,
      spacingMs: 0,
      penaltyMs: 0,
      queueDepth: 0,
      interactiveQueueDepth: 0,
      backgroundQueueDepth: 0,
      inFlight: 0,
    })),
  },
  isCoCQueueSkippedError: (error: unknown) => (error as Error | undefined)?.name === "CoCQueueSkippedError",
}));

vi.mock("../src/services/PollCycleGuardService", () => ({
  PollCycleGuardService: vi.fn().mockImplementation(() => ({
    run: vi.fn(async (_key: string, execute: any) => ({
      ran: true,
      value: await execute(),
    })),
  })),
}));

vi.mock("../src/services/PollingModeService", () => ({
  isActivePollingMode: isActivePollingModeMock,
  isMirrorPollingMode: isMirrorPollingModeMock,
  resolveMirrorSyncIntervalMsFromEnv: vi.fn(() => 60_000),
  resolveRuntimeEnvironment: resolveRuntimeEnvironmentMock,
  resolvePollingMode: resolvePollingModeMock,
}));

vi.mock("../src/services/WarEventPollScheduleService", () => ({
  resolveWarEventPollIntervalMsFromEnv: vi.fn(() => 60_000),
}));

vi.mock("../src/services/fwa-feeds/FwaFeedSchedulerService", () => ({
  FwaFeedSchedulerService: vi.fn().mockImplementation(() => ({
    start: fwaFeedStart,
  })),
}));

vi.mock("../src/services/fwa/baseSwapDmReminderSchedulerService", () => ({
  DEFAULT_FWA_BASE_SWAP_DM_REMINDER_INTERVAL_MS: 60_000,
  FwaBaseSwapDmReminderSchedulerService: vi.fn().mockImplementation(() => ({
    start: fwaBaseSwapDmReminderSchedulerStart,
  })),
}));

vi.mock("../src/services/LayoutAlertSchedulerService", () => ({
  DEFAULT_LAYOUT_ALERT_SCHEDULER_INTERVAL_MS: 60_000,
  LAYOUT_ALERT_SCHEDULER_JOB_KEY: "layout_alert_scheduler",
  LAYOUT_ALERT_SCHEDULER_DISPLAY_NAME: "Layout expiration-alert scheduler",
  LayoutAlertSchedulerService: vi.fn().mockImplementation(() => ({
    start: layoutAlertSchedulerStart,
  })),
}));

vi.mock("../src/services/RosterLifecycleSchedulerService", () => ({
  DEFAULT_ROSTER_LIFECYCLE_SCHEDULER_INTERVAL_MS: 60_000,
  ROSTER_LIFECYCLE_SCHEDULER_JOB_KEY: "roster_lifecycle_scheduler",
  ROSTER_LIFECYCLE_SCHEDULER_DISPLAY_NAME: "Roster lifecycle scheduler",
  RosterLifecycleSchedulerService: vi.fn().mockImplementation(() => ({
    start: rosterLifecycleSchedulerStart,
  })),
}));

vi.mock("../src/services/fwa/basesChecklistReminderService", () => ({
  DEFAULT_FWA_BASES_CHECKLIST_REMINDER_INTERVAL_MS: 60_000,
  findPendingFwaBasesChecklistReminderCandidates: vi.fn().mockResolvedValue([]),
  buildFwaBasesChecklistReminderContent: vi.fn(() => "Bases reminder"),
}));

vi.mock("../src/services/fwa/basesChecklistReminderSchedulerService", () => ({
  DEFAULT_FWA_BASES_CHECKLIST_REMINDER_INTERVAL_MS: 60_000,
  FwaBasesChecklistReminderSchedulerService: vi.fn().mockImplementation(() => ({
    start: fwaBasesChecklistReminderSchedulerStart,
  })),
}));

vi.mock("../src/services/fwa/matchChecklistAutoPostSchedulerService", () => ({
  DEFAULT_FWA_MATCH_CHECKLIST_AUTO_POST_INTERVAL_MS: 60_000,
  FWA_MATCH_CHECKLIST_AUTO_POST_SCHEDULER_JOB_KEY:
    "fwa_match_checklist_auto_post_scheduler",
  FWA_MATCH_CHECKLIST_AUTO_POST_SCHEDULER_DISPLAY_NAME:
    "FWA match checklist auto-post scheduler",
  FwaMatchChecklistAutoPostSchedulerService: vi.fn().mockImplementation(() => ({
    start: fwaMatchChecklistAutoPostSchedulerStart,
  })),
}));

vi.mock("../src/services/MirrorSyncService", () => ({
  MirrorSyncService: vi.fn().mockImplementation(() => ({
    syncNow: mirrorSyncMock,
  })),
}));

vi.mock("../src/services/PlayerLinkService", () => ({
  backfillMissingDiscordUsernamesForClanMembers: vi.fn().mockResolvedValue({
    candidateLinks: 0,
    uniqueUsers: 0,
    resolvedUsers: 0,
    updatedLinks: 0,
  }),
}));

vi.mock("../src/helper/dozzleLogger", () => ({
  dozzleLog: {
    info: vi.fn(),
    debug: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    fatal: vi.fn(),
    trace: vi.fn(),
  },
}));

vi.mock("../src/prisma", () => ({
  prisma: prismaMock,
}));

vi.mock("../src/helper/formatError", () => ({
  formatError: (error: unknown) => (error instanceof Error ? error.message : String(error)),
}));

import { botStartupStatusService } from "../src/services/BotStartupStatusService";
import { cwlStateService } from "../src/services/CwlStateService";
import { unlinkedMemberAlertService } from "../src/services/UnlinkedMemberAlertService";
import { todoSnapshotService } from "../src/services/TodoSnapshotService";
import { warStartupReconciliationGate } from "../src/services/WarStartupReconciliationGate";
import ready from "../src/listeners/ready";

describe("ready listener startup", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("GUILD_ID", "111111111111111111");
    observeLoopArgs.current = null;
    activityObserveClanDetailedMock.mockReset();
    activityObserveClanDetailedMock.mockResolvedValue({
      clanTag: "#CLAN",
      clanName: "Clan",
      memberTags: [],
      members: [],
    });
    isActivePollingModeMock.mockReturnValue(true);
    resolvePollingModeMock.mockReturnValue("active");
    resolveRuntimeEnvironmentMock.mockReturnValue("test");
    statusServiceMock.markStarted.mockResolvedValue({});
    statusServiceMock.markSucceeded.mockResolvedValue({});
    statusServiceMock.markFailed.mockResolvedValue({});
    statusServiceMock.markSkipped.mockResolvedValue({});
    statusServiceMock.markDisabled.mockResolvedValue({});
    botStartupStatusService.markPhase("ready_start", { test: true });
    prismaMock.trackedMessage.findMany.mockResolvedValue([]);
    prismaMock.trackedMessage.findFirst.mockResolvedValue(null);
    prismaMock.trackedClan.findMany.mockResolvedValue([]);
    prismaMock.cwlTrackedClan.findMany.mockResolvedValue([]);
    prismaMock.allianceClanMembershipInterval.findMany.mockResolvedValue([]);
    prismaMock.allianceClanMembershipInterval.findFirst.mockResolvedValue(null);
  });

  afterEach(() => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();
  });

  async function startStartup(
    applicationPresent = true,
    options?: {
      guildFetchResult?: unknown;
    },
  ) {
    let capturedReadyHandler: (() => Promise<void>) | undefined;
    const guildFetchResult =
      options?.guildFetchResult ??
      {
        channels: {
          fetch: vi.fn().mockResolvedValue({
            isTextBased: () => true,
            send: vi.fn(),
          }),
        },
      };
    const client = {
      once: vi.fn((event: string, handler: () => Promise<void>) => {
        if (event === "ready") {
          capturedReadyHandler = handler;
        }
      }),
      application: applicationPresent
        ? {
            fetch: vi.fn().mockResolvedValue(undefined),
            emojis: {
              fetch: vi.fn(),
            },
          }
        : null,
      guilds: {
        fetch: vi.fn().mockResolvedValue(guildFetchResult),
      },
      user: {
        id: "bot-user",
        username: "ClashCookies",
      },
      users: {
        cache: new Map(),
        fetch: vi.fn(),
      },
    } as any;

    ready(client, {} as any);
    expect(capturedReadyHandler).toBeTypeOf("function");
    const startupPromise = capturedReadyHandler!();
    return { client, startupPromise };
  }

  async function runStartup() {
    const { client, startupPromise } = await startStartup();
    await expect(startupPromise).resolves.toBeUndefined();
    return { client };
  }

  it("continues startup while activity observe work is still pending", async () => {
    await runStartup();
    const snapshot = botStartupStatusService.getSnapshot();
    expect(snapshot.status).toBe("online");
    expect(snapshot.phase).toBe("complete");
    expect(observeLoopStart).toHaveBeenCalledTimes(1);
    expect(autoRoleStart).toHaveBeenCalledTimes(1);
    expect(fwaFeedStart).toHaveBeenCalledTimes(1);
    expect(userActivityReminderStart).toHaveBeenCalledTimes(1);
    expect(statusServiceMock.markStarted).toHaveBeenCalledWith(
      "recruitment_cooldown_reminders",
      expect.objectContaining({
        displayName: "Recruitment cooldown reminders",
      }),
    );
    expect(statusServiceMock.markSucceeded).toHaveBeenCalledWith(
      "recruitment_rule_reminders",
      expect.objectContaining({
        displayName: "Recruitment rule reminders",
        metadata: expect.objectContaining({
          evaluated: 0,
          sent: 0,
          failed: 0,
        }),
      }),
    );
    expect(statusServiceMock.markStarted).toHaveBeenCalledWith(
      "tracked_message_sweep",
      expect.objectContaining({
        displayName: "Tracked message sweep",
      }),
    );
    expect(statusServiceMock.markSucceeded).toHaveBeenCalledWith(
      "tracked_message_sweep",
      expect.objectContaining({
        displayName: "Tracked message sweep",
      }),
    );
    expect(fwaBaseSwapDmReminderSchedulerStart).toHaveBeenCalledTimes(1);
    expect(fwaBasesChecklistReminderSchedulerStart).toHaveBeenCalledTimes(1);
    expect(layoutAlertSchedulerStart).toHaveBeenCalledTimes(1);
    expect(rosterLifecycleSchedulerStart).toHaveBeenCalledTimes(1);
    expect(statusServiceMock.markSucceeded).toHaveBeenCalledWith(
      "layout_alert_scheduler",
      expect.objectContaining({
        displayName: "Layout expiration-alert scheduler",
      }),
    );
    expect(warEventPollMock).toHaveBeenCalledWith(
      expect.objectContaining({
        sendBattleDaySwapReminders: true,
        currentWarSnapshotCycleContext: expect.objectContaining({
          currentWarSnapshotByClanTag: expect.any(Map),
        }),
      }),
    );
    expect(todoSnapshotService.refreshActivatedTodoLinkedPlayerSnapshots).toHaveBeenCalledWith(
      expect.objectContaining({
        cadence: "tracked",
        preloadedCurrentWarSnapshotsByClanTag: expect.any(Map),
      }),
    );
    const cwlStateCall = (cwlStateService.refreshTrackedCwlState as any).mock.calls[0]?.[0];
    const warEventPollCall = (warEventPollMock as any).mock.calls[0]?.[0];
    const todoSnapshotCall = (
      todoSnapshotService.refreshActivatedTodoLinkedPlayerSnapshots as any
    ).mock.calls[0]?.[0];
    expect(cwlStateCall?.cwlFetchCycleCache).toBeDefined();
    expect(cwlStateCall?.cwlFetchCycleCache).toBe(todoSnapshotCall?.cwlFetchCycleCache);
    expect(todoSnapshotCall?.preloadedCurrentWarSnapshotsByClanTag).toBe(
      warEventPollCall?.currentWarSnapshotCycleContext?.currentWarSnapshotByClanTag,
    );
    expect(cwlRegistryMock.rolloverCwlTrackedClanRegistryForSeason).toHaveBeenCalledWith({
      season: "2026-04",
      nowMs: expect.any(Number),
    });
    expect(
      (cwlRegistryMock.rolloverCwlTrackedClanRegistryForSeason as any).mock.invocationCallOrder[0],
    ).toBeLessThan((cwlStateService.refreshTrackedCwlState as any).mock.invocationCallOrder[0]);
    expect(warEventCwlBaseSwapBattleDayRemindersMock).toHaveBeenCalledTimes(1);
    expect(statusServiceMock.markSucceeded).toHaveBeenCalledWith(
      "war_event_poll_cycle",
      expect.objectContaining({
        displayName: "War event poll",
      }),
    );
    expect(
      (cwlStateService.refreshTrackedCwlState as any).mock.invocationCallOrder[0],
    ).toBeLessThan(
      (warEventCwlBaseSwapBattleDayRemindersMock as any).mock.invocationCallOrder[0],
    );
    expect(statusServiceMock.markStarted).toHaveBeenCalledWith(
      "fwa_base_swap_dm_reminder_scheduler",
      expect.objectContaining({
        displayName: "FWA base-swap DM reminder scheduler",
        metadata: expect.objectContaining({
          started: true,
        }),
      }),
    );
    expect(statusServiceMock.markSucceeded).toHaveBeenCalledWith(
      "fwa_base_swap_dm_reminder_scheduler",
      expect.objectContaining({
        displayName: "FWA base-swap DM reminder scheduler",
        metadata: expect.objectContaining({
          started: true,
        }),
      }),
    );
    expect(statusServiceMock.markStarted).toHaveBeenCalledWith(
      "fwa_bases_checklist_reminder_scheduler",
      expect.objectContaining({
        displayName: "FWA bases checklist reminder scheduler",
        metadata: expect.objectContaining({
          started: true,
        }),
      }),
    );
    expect(statusServiceMock.markSucceeded).toHaveBeenCalledWith(
      "fwa_bases_checklist_reminder_scheduler",
      expect.objectContaining({
        displayName: "FWA bases checklist reminder scheduler",
        metadata: expect.objectContaining({
          started: true,
        }),
      }),
    );
  });

  it("passes successful and failed tracked-clan coverage to linked-player reconciliation", async () => {
    prismaMock.trackedClan.findMany.mockResolvedValue([
      { tag: "#CLANA", name: "Clan A", logChannelId: null },
      { tag: "#CLANB", name: "Clan B", logChannelId: null },
    ]);
    activityObserveClanDetailedMock
      .mockResolvedValueOnce({
        clanTag: "#CLANA",
        clanName: "Clan A",
        memberTags: ["#PYLQ0289"],
        members: [{ playerTag: "#PYLQ0289", playerName: "Alpha" }],
        observedPlayerCurrent: [],
      })
      .mockRejectedValueOnce(new Error("Clan B unavailable"));

    await runStartup();
    await observeLoopArgs.current.runObservedCycle(123);

    expect(linkedPlayerCurrentReconcileMock.reconcile).toHaveBeenCalledWith(
      expect.objectContaining({
        configuredTrackedClanTags: ["#CLANA", "#CLANB"],
        successfullyObservedTrackedClanTags: ["#CLANA"],
        observedTrackedClans: [{ clanTag: "#CLANA", memberTags: ["#PYLQ0289"] }],
        failedTrackedClanTags: ["#CLANB"],
        now: new Date(123),
      }),
    );
  });

  it("skips membership reconciliation when the CWL registry read fails but continues downstream activity work", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    prismaMock.cwlTrackedClan.findMany.mockRejectedValueOnce(new Error("registry unavailable"));

    await runStartup();
    const todoRefreshesBeforeCycle = todoSnapshotService.refreshActivatedTodoLinkedPlayerSnapshots.mock.calls.length;
    const unlinkedAlertsBeforeCycle = unlinkedMemberAlertService.reconcileGuildAlerts.mock.calls.length;
    await observeLoopArgs.current.runObservedCycle(123);

    expect(prismaMock.$transaction).not.toHaveBeenCalled();
    expect(linkedPlayerCurrentReconcileMock.reconcile).toHaveBeenCalledTimes(1);
    expect(todoSnapshotService.refreshActivatedTodoLinkedPlayerSnapshots).toHaveBeenCalledTimes(
      todoRefreshesBeforeCycle + 1,
    );
    expect(unlinkedMemberAlertService.reconcileGuildAlerts).toHaveBeenCalledTimes(
      unlinkedAlertsBeforeCycle + 1,
    );
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining("current_cwl_registry_read_failed season=2026-04"),
    );
    errorSpy.mockRestore();
  });

  it("allows a successful empty CWL registry to close previously monitored intervals", async () => {
    prismaMock.allianceClanMembershipInterval.findMany.mockResolvedValueOnce([
      {
        id: "interval-1",
        guildId: "111111111111111111",
        playerTag: "#PYLQ2222",
        clanTag: "#QGRJ2222",
        firstObservedAt: new Date(100),
        lastObservedAt: new Date(100),
        endedAt: null,
        endReason: null,
      },
    ]);

    await runStartup();
    await observeLoopArgs.current.runObservedCycle(123);

    expect(prismaMock.cwlTrackedClan.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { season: "2026-04" } }),
    );
    expect(prismaMock.allianceClanMembershipInterval.update).toHaveBeenCalledWith({
      where: { id: "interval-1" },
      data: {
        endedAt: new Date(123),
        endReason: "TRACKING_STOPPED",
      },
    });
  });

  it("records tracked message sweep and war event poll failures without throwing", async () => {
    trackedMessageExpirationsMock.mockRejectedValueOnce(new Error("tracked sweep boom"));
    warEventPollMock.mockRejectedValueOnce(new Error("war boom"));

    await runStartup();

    expect(statusServiceMock.markFailed).toHaveBeenCalledWith(
      "tracked_message_sweep",
      expect.any(Error),
      expect.objectContaining({
        displayName: "Tracked message sweep",
      }),
    );
    expect(statusServiceMock.markFailed).toHaveBeenCalledWith(
      "war_event_poll_cycle",
      expect.any(Error),
      expect.objectContaining({
        displayName: "War event poll",
      }),
    );
    expect(cwlRegistryMock.rolloverCwlTrackedClanRegistryForSeason).toHaveBeenCalledTimes(1);
  });

  it("ticks native HeatMapRef regeneration from the sweep in the active runtime", async () => {
    await runStartup();

    expect(nativeRegenRunTick).toHaveBeenCalledWith(expect.objectContaining({ pollingMode: "active" }));
  });

  it.each([
    ["failure", "markFailed"],
    ["deferred", "markSkipped"],
  ] as const)("does not report success when a war fetch ends in %s", async (kind, expected) => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    warEventPollMock.mockImplementationOnce(async (input: any) => {
      input.currentWarSnapshotCycleContext.unsuccessfulFetchByClanTag = new Map([
        ["#2QG2C08UP", { observation: { kind }, error: null }],
      ]);
    });

    await runStartup();

    const jobKeys = (mock: { mock: { calls: unknown[][] } }) => mock.mock.calls.map((call) => call[0]);
    expect(jobKeys(statusServiceMock[expected])).toContain("war_event_poll_cycle");
    expect(jobKeys(statusServiceMock.markSucceeded)).not.toContain("war_event_poll_cycle");
    expect(todoSnapshotService.refreshActivatedTodoLinkedPlayerSnapshots).toHaveBeenCalledTimes(1);
  });

  it("keeps later war, CWL, and todo work attempted when rollover fails", async () => {
    cwlRegistryMock.rolloverCwlTrackedClanRegistryForSeason.mockRejectedValueOnce(new Error("rollover boom"));

    await runStartup();

    expect(cwlRegistryMock.rolloverCwlTrackedClanRegistryForSeason).toHaveBeenCalledTimes(1);
    expect(warEventPollMock).toHaveBeenCalledTimes(1);
    expect(warEventRefreshMock).toHaveBeenCalledTimes(1);
    expect(cwlStateService.refreshTrackedCwlState).toHaveBeenCalledTimes(1);
    expect(warEventCwlBaseSwapBattleDayRemindersMock).toHaveBeenCalledTimes(1);
    expect(todoSnapshotService.refreshActivatedTodoLinkedPlayerSnapshots).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["failed", new Error("api down"), "markFailed"],
    [
      "left out",
      Object.assign(new Error("past deadline"), { name: "CoCQueueSkippedError" }),
      "markSkipped",
    ],
  ] as const)("does not report success when a clan's CWL read was %s, and keeps later work", async (_, error, expected) => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    cwlStateService.refreshTrackedCwlState.mockResolvedValueOnce({ fetchFailures: [{ clanTag: "#2QG2C08UP", error }] });

    await runStartup();

    const jobKeys = (mock: { mock: { calls: unknown[][] } }) => mock.mock.calls.map((call) => call[0]);
    expect(jobKeys(statusServiceMock[expected])).toContain("war_event_poll_cycle");
    expect(jobKeys(statusServiceMock.markSucceeded)).not.toContain("war_event_poll_cycle");
    expect(warEventCwlBaseSwapBattleDayRemindersMock).toHaveBeenCalledTimes(1);
    expect(todoSnapshotService.refreshActivatedTodoLinkedPlayerSnapshots).toHaveBeenCalledTimes(1);
  });

  it("records partial CWL persistence as a failed poll and skips CWL base-swap reminders", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    cwlStateService.refreshTrackedCwlState.mockRejectedValueOnce(
      new Error(
        "[cwl-state] tracked state refresh partially persisted failed_clan_count=1 failed_clan_tag_sample=#2QG2C08UP",
      ),
    );

    await runStartup();

    expect(cwlStateService.refreshTrackedCwlState).toHaveBeenCalledTimes(1);
    expect(warEventCwlBaseSwapBattleDayRemindersMock).not.toHaveBeenCalled();
    expect(statusServiceMock.markFailed).toHaveBeenCalledWith(
      "war_event_poll_cycle",
      expect.any(Error),
      expect.objectContaining({
        displayName: "War event poll",
      }),
    );
    expect(
      statusServiceMock.markSucceeded.mock.calls.some(
        ([jobKey]: [string]) => jobKey === "war_event_poll_cycle",
      ),
    ).toBe(false);
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining("stage=cwl_state_refresh"),
    );
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining("failed_clan_count=1"),
    );
  });

  it("does not auto-post the checklist after sync time", async () => {
    prismaMock.trackedMessage.findMany.mockResolvedValue([
      {
        guildId: "guild-1",
        channelId: "channel-1",
        messageId: "sync-message-1",
        metadata: {
          syncTimeIso: new Date().toISOString(),
          syncEpochSeconds: Math.trunc(Date.now() / 1000) - 180,
          roleId: "role-1",
          clans: [
            {
              code: "RR",
              clanTag: "#RR",
              clanName: "Rocky Road",
              emojiId: "111",
              emojiName: "rr",
              emojiInline: "<:rr:111>",
            },
          ],
        },
      },
    ]);

    await runStartup();

  });

  it("marks active-only poll jobs disabled in mirror mode", async () => {
    isActivePollingModeMock.mockReturnValue(false);
    resolvePollingModeMock.mockReturnValue("mirror");

    await runStartup();

    const disabledJobKeys = statusServiceMock.markDisabled.mock.calls.map((call) => call[0]);
    expect(disabledJobKeys).toEqual(
      expect.arrayContaining([
        "war_event_poll_cycle",
        "fwa_feed_scheduler",
        "fwa_base_swap_dm_reminder_scheduler",
        "fwa_match_checklist_auto_post_scheduler",
        "fwa_bases_checklist_reminder_scheduler",
        "user_activity_reminder_scheduler",
        "layout_alert_scheduler",
        "roster_lifecycle_scheduler",
      ]),
    );
    expect(statusServiceMock.markDisabled).toHaveBeenCalledWith(
      "war_event_poll_cycle",
      expect.objectContaining({
        displayName: "War event poll",
      }),
    );
    expect(statusServiceMock.markDisabled).toHaveBeenCalledWith(
      "fwa_feed_scheduler",
      expect.objectContaining({
        displayName: "FWA feed scheduler",
      }),
    );
    expect(statusServiceMock.markDisabled).toHaveBeenCalledWith(
      "fwa_base_swap_dm_reminder_scheduler",
      expect.objectContaining({
        displayName: "FWA base-swap DM reminder scheduler",
      }),
    );
    expect(statusServiceMock.markDisabled).toHaveBeenCalledWith(
      "fwa_match_checklist_auto_post_scheduler",
      expect.objectContaining({
        displayName: "FWA match checklist auto-post scheduler",
      }),
    );
    expect(statusServiceMock.markDisabled).toHaveBeenCalledWith(
      "fwa_bases_checklist_reminder_scheduler",
      expect.objectContaining({
        displayName: "FWA bases checklist reminder scheduler",
      }),
    );
    expect(statusServiceMock.markDisabled).toHaveBeenCalledWith(
      "user_activity_reminder_scheduler",
      expect.objectContaining({
        displayName: "User activity reminder scheduler",
      }),
    );
    expect(cwlRegistryMock.rolloverCwlTrackedClanRegistryForSeason).not.toHaveBeenCalled();
    expect(layoutAlertSchedulerStart).not.toHaveBeenCalled();
    expect(rosterLifecycleSchedulerStart).not.toHaveBeenCalled();
  });

  it("starts the layout alert scheduler in active production", async () => {
    resolveRuntimeEnvironmentMock.mockReturnValue("prod");

    await runStartup();

    expect(layoutAlertSchedulerStart).toHaveBeenCalledTimes(1);
    expect(rosterLifecycleSchedulerStart).toHaveBeenCalledTimes(1);
    expect(statusServiceMock.markStarted).toHaveBeenCalledWith(
      "layout_alert_scheduler",
      expect.objectContaining({ metadata: { started: true } }),
    );
  });

  it("disables the layout alert scheduler in staging", async () => {
    resolveRuntimeEnvironmentMock.mockReturnValue("staging");

    await runStartup();

    expect(layoutAlertSchedulerStart).not.toHaveBeenCalled();
    expect(statusServiceMock.markDisabled).toHaveBeenCalledWith(
      "layout_alert_scheduler",
      expect.objectContaining({ metadata: { reason: "staging" } }),
    );
  });

  it("keeps startup working when a poll-status write fails", async () => {
    statusServiceMock.markStarted.mockRejectedValueOnce(new Error("status down"));

    await runStartup();

    expect(observeLoopStart).toHaveBeenCalledTimes(1);
    expect(autoRoleStart).toHaveBeenCalledTimes(1);
  });

  it("initializes independent schedulers while the first war poll is still pending", async () => {
    warEventPollMock.mockImplementationOnce(() => new Promise<void>(() => undefined));
    resolveRuntimeEnvironmentMock.mockReturnValue("production");

    await runStartup();

    expect(warEventPollMock).toHaveBeenCalledTimes(1);
    expect(botStartupStatusService.getSnapshot().status).toBe("online");
    // Schedulers are running, but war-dependent notifications are still held.
    expect(warStartupReconciliationGate.isWarReconciled("#CLAN", "guild-1")).toBe(false);
    expect(warStartupReconciliationGate.isCwlReconciled("#CLAN")).toBe(false);
    for (const start of [
      autoRoleStart,
      fwaFeedStart,
      fwaMatchChecklistAutoPostSchedulerStart,
      layoutAlertSchedulerStart,
      rosterLifecycleSchedulerStart,
      fwaBaseSwapDmReminderSchedulerStart,
      userActivityReminderStart,
      fwaBasesChecklistReminderSchedulerStart,
    ]) {
      expect(start).toHaveBeenCalledTimes(1);
    }
  });

  it("does not report an observe cycle with failed player requests as succeeded", async () => {
    prismaMock.trackedClan.findMany.mockResolvedValue([{ tag: "#CLAN", name: "Clan" }]);
    activityObserveClanDetailedMock.mockResolvedValue({
      clanTag: "#CLAN",
      clanName: "Clan",
      memberTags: [],
      members: [],
      playerFetches: { attempted: 3, succeeded: 2, failed: 1, deferred: 0, persistFailed: 0 },
    });
    await runStartup();

    await expect(observeLoopArgs.current.runObservedCycle(Date.now())).resolves.toMatchObject({
      outcome: "partial",
      hasFailures: true,
      requests: { attempted: 3, succeeded: 2, failed: 1, deferred: 0 },
    });
  });

  it("reports a batch-capped linked refresh as succeeded without full coverage", async () => {
    linkedPlayerCurrentReconcileMock.reconcile.mockResolvedValueOnce({
      linkedPlayersConsidered: 80,
      alreadyObservedTrackedPlayersSkipped: 0,
      departureCandidates: 0,
      staleOutsideOrClanlessCandidates: 80,
      refreshAttempted: 50,
      refreshSucceeded: 50,
      refreshFailed: 0,
      refreshDeferred: 0,
      deferredByBatchBound: 27,
      deferredByRetryBackoff: 3,
      unknownMembershipCandidates: 0,
      failedTrackedClanTags: [],
    });
    prismaMock.trackedClan.findMany.mockResolvedValue([{ tag: "#CLAN", name: "Clan" }]);
    await runStartup();

    await expect(observeLoopArgs.current.runObservedCycle(Date.now())).resolves.toMatchObject({
      outcome: "succeeded",
      coverage: { complete: false, deferredByBatchLimit: 27, deferredByRetryBackoff: 3 },
    });
  });

  it("marks a war poll with failed player requests as failed", async () => {
    vi.mocked(todoSnapshotService.refreshActivatedTodoLinkedPlayerSnapshots).mockResolvedValueOnce({
      liveFetch: { attempted: 3, succeeded: 2, failed: 1, deferred: 0 },
    } as any);
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    await runStartup();

    await vi.waitFor(() =>
      expect(statusServiceMock.markFailed).toHaveBeenCalledWith(
        "war_event_poll_cycle",
        expect.objectContaining({ message: expect.stringContaining("player_requests_failed=1") }),
        expect.anything(),
      ),
    );
  });

  it("marks startup failed when client.application is missing", async () => {
    const { startupPromise } = await startStartup(false);
    await expect(startupPromise).rejects.toThrow("client.application is unavailable during ready startup");
    const snapshot = botStartupStatusService.getSnapshot();
    expect(snapshot.status).toBe("failed");
    expect(snapshot.phase).toBe("failed");
    expect(snapshot.lastError).toContain("client.application is unavailable during ready startup");
  });
});
