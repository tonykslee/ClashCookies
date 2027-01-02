import {
  completeDeferredRegistration,
  publicGuildCommandRevocationRequested,
  publicGuildCommandRolloutEnabled,
  registerAdditionalGuildCommands,
  resyncAdditionalGuildCommands,
} from "../services/AdditionalGuildCommandRegistration";
import { platformGuildAccess } from "../services/PlatformGuildAccess";
import { startPlatformPolicySync } from "../services/PlatformPolicySync";
import { managedPolicy, platformPolicyInUse, platformPolicyUnread, policyOffersCommand, serverFeaturesOfCommand } from "../services/platformPolicy/activePolicy";
import { runtimeLifecycle } from "../services/RuntimeLifecycle";
import { warStartupReconciliationGate } from "../services/WarStartupReconciliationGate";
import {
  ApplicationCommandOptionType,
  Client,
  PermissionFlagsBits,
  version as discordJsVersion,
} from "discord.js";
import { Prisma } from "@prisma/client";
import { Commands } from "../Commands";
import { CoCService } from "../services/CoCService";
import { ActivityService } from "../services/ActivityService";
import { resolveTrackedClanGuildConfig } from "../services/TrackedClanGuildConfigService";
import {
  resolveCurrentCwlSeasonKey,
  rolloverCwlTrackedClanRegistryForSeason,
} from "../services/CwlRegistryService";
import { formatError } from "../helper/formatError";
import { runFetchTelemetryBatch } from "../helper/fetchTelemetry";
import { prisma } from "../prisma";
import { trackedMessageService } from "../services/TrackedMessageService";
import { syncAllSpunAnnouncementService } from "../services/SyncAllSpunAnnouncementService";
import { processRecruitmentCooldownReminders } from "../services/RecruitmentService";
import { processDueRecruitmentReminders } from "../services/RecruitmentReminderService";
import { processWeightInputDefermentStages } from "../services/WeightInputDefermentService";
import { SettingsService } from "../services/SettingsService";
import {
  WarEventLogService,
  type CurrentWarSnapshotCycleContext,
} from "../services/WarEventLogService";
import { CwlFetchCycleCache } from "../services/CwlFetchCycleCache";
import { TelemetryIngestService } from "../services/telemetry/ingest";
import { startTelemetryScheduleLoop } from "../services/telemetry/schedule";
import { refreshAllTrackedWarMailPosts } from "../commands/Fwa";
import {
  backfillMissingDiscordUsernamesForClanMembers,
} from "../services/PlayerLinkService";
import { normalizeClashTagWithHash } from "../helper/clashTag";
import { BotLogChannelService } from "../services/BotLogChannelService";
import { sendOperatorAlert } from "../services/OperatorAlertDelivery";
import { HeatMapRefRebuildService } from "../services/HeatMapRefRebuildService";
import { NativeHeatMapRefRegenerationService } from "../services/NativeHeatMapRefRegenerationService";
import { AutoRoleSchedulerService } from "../services/AutoRoleSchedulerService";
import { getTrackedClanRepRoleSyncRuntime } from "../services/TrackedClanRepRoleSyncService";
import { startActivityObserveLoop } from "../services/ActivityObserveStartupService";
import {
  CollectionCycleReport,
  overlappedCollectionCycle,
} from "../services/CollectionCycleOutcome";
import {
  buildCommandRegistrationDebugSummary,
  formatStartupLogFields,
  getCommandRegistrationConfigFromEnv,
  getStartupErrorDiagnostics,
  getStartupBootstrapRetryConfigFromEnv,
  getStartupRetryLogSummaryEveryFromEnv,
  isTransientRegistrationError,
  registerGuildCommandsWithRetry,
  runWithTransientRetry,
  shouldEmitStartupRetrySummary,
} from "../services/StartupCommandRegistrationService";
import { accountProfileEnabled } from "../commands/Account";
import { FLAT_GLOBAL_COMMAND_NAMES, globalRegistrationSettings, syncGlobalUserAppCommand } from "../services/GlobalUserAppCommandService";
import {
  setNextNotifyRefreshAtMs,
  setNextWarMailRefreshAtMs,
} from "../services/refreshSchedule";
import { FwaFeedSchedulerService } from "../services/fwa-feeds/FwaFeedSchedulerService";
import { FwaWeightAlertDeliveryService } from "../services/FwaWeightAlertDeliveryService";
import {
  DEFAULT_LAYOUT_ALERT_SCHEDULER_INTERVAL_MS,
  LAYOUT_ALERT_SCHEDULER_DISPLAY_NAME,
  LAYOUT_ALERT_SCHEDULER_JOB_KEY,
  LayoutAlertSchedulerService,
} from "../services/LayoutAlertSchedulerService";
import {
  DEFAULT_ROSTER_LIFECYCLE_SCHEDULER_INTERVAL_MS,
  ROSTER_LIFECYCLE_SCHEDULER_DISPLAY_NAME,
  ROSTER_LIFECYCLE_SCHEDULER_JOB_KEY,
  RosterLifecycleSchedulerService,
} from "../services/RosterLifecycleSchedulerService";
import {
  DEFAULT_FWA_BASE_SWAP_DM_REMINDER_INTERVAL_MS,
  FwaBaseSwapDmReminderSchedulerService,
} from "../services/fwa/baseSwapDmReminderSchedulerService";
import {
  DEFAULT_FWA_BASES_CHECKLIST_REMINDER_INTERVAL_MS,
  FwaBasesChecklistReminderSchedulerService,
} from "../services/fwa/basesChecklistReminderSchedulerService";
import {
  DEFAULT_FWA_MATCH_CHECKLIST_AUTO_POST_INTERVAL_MS,
  FWA_MATCH_CHECKLIST_AUTO_POST_SCHEDULER_DISPLAY_NAME,
  FWA_MATCH_CHECKLIST_AUTO_POST_SCHEDULER_JOB_KEY,
  FwaMatchChecklistAutoPostSchedulerService,
} from "../services/fwa/matchChecklistAutoPostSchedulerService";
import {
  DEFAULT_SCHEDULED_SYNC_POST_INTERVAL_MS,
  SCHEDULED_SYNC_POST_SCHEDULER_DISPLAY_NAME,
  SCHEDULED_SYNC_POST_SCHEDULER_JOB_KEY,
  ScheduledSyncPostSchedulerService,
} from "../services/ScheduledSyncPostSchedulerService";
import {
  todoSnapshotService,
  type TodoLiveFetchStats,
} from "../services/TodoSnapshotService";
import { cwlStateService } from "../services/CwlStateService";
import { RaidFinalCaptureService } from "../services/RaidFinalCaptureService";
import { ReminderSchedulerService } from "../services/reminders/ReminderSchedulerService";
import { UserActivityReminderSchedulerService } from "../services/remindme/UserActivityReminderSchedulerService";
import { startDuskEarningScheduler } from "../services/DuskEarningSchedulerService";
import { startDuskGrantScheduler } from "../services/duskRewards/grantScheduler";
import { createShopGrantHandler } from "../services/duskRewards/shopRoleHandler";
import { createNicknameGrantHandler } from "../services/duskRewards/nicknameHandler";
import { createSponsorshipGrantHandler } from "../services/duskRewards/sponsorshipHandler";
import { startBlacklistMemberTieScheduler } from "../services/BlacklistMemberTieService";
import { startGuildClanWarScheduler } from "../services/GuildClanWarEvidenceService";
import { refreshGuildWelcome } from "../services/GuildWelcomeService";
import { startWeightLabRewardScheduler } from "../services/WeightLabRewardSchedulerService";
import { startReleaseNoteWeeklyScheduler } from "../services/ReleaseNoteWeeklySchedulerService";
import {
  botPollJobStatusService,
  type BotPollJobStatusService,
} from "../services/BotPollJobStatusService";
import { botStartupStatusService } from "../services/BotStartupStatusService";
import {
  cocRequestQueueService,
  isCoCQueueSkippedError,
} from "../services/CoCRequestQueueService";
import { PollCycleGuardService } from "../services/PollCycleGuardService";
import { unlinkedMemberAlertService } from "../services/UnlinkedMemberAlertService";
import {
  linkedPlayerCurrentReconcileService,
  type LinkedPlayerCurrentReconcileResult,
} from "../services/LinkedPlayerCurrentReconcileService";
import { runWithCoCQueueContext } from "../services/CoCQueueContext";
import { dozzleLog } from "../helper/dozzleLogger";
import {
  isActivePollingMode,
  resolveMirrorSyncIntervalMsFromEnv,
  resolveRuntimeEnvironment,
  resolvePollingMode,
} from "../services/PollingModeService";
import { ticketLifecycleService } from "../services/tickets/TicketLifecycleService";
import { isMessageContentIntentRequested, isTicketOpeningEnabled } from "../services/tickets/ticketAvailability";
import {
  resolveWarEventPollIntervalMsFromEnv,
} from "../services/WarEventPollScheduleService";
import { MirrorSyncService } from "../services/MirrorSyncService";
import {
  MemoryAttributionService,
  runWithAcceptedMemoryWorkload,
} from "../services/MemoryAttributionService";
import {
  AllianceClanMembershipIntervalService,
  type AllianceClanRosterObservation,
} from "../services/AllianceClanMembershipIntervalService";
import { observeCwlOnlyClanRosters } from "../services/AllianceClanMembershipObservationService";
const DEFAULT_OBSERVE_INTERVAL_MINUTES = 30;
const RECRUITMENT_REMINDER_INTERVAL_MS = 60 * 60 * 1000;
const RECRUITMENT_RULE_REMINDER_INTERVAL_MS = 60 * 1000;
const DEFERMENT_REMINDER_INTERVAL_MS = 60 * 60 * 1000;
const TRACKED_MESSAGE_SWEEP_INTERVAL_MS = 60 * 1000;
const OBSERVE_LAST_RUN_AT_KEY = "activity_observe:last_run_at_ms";
const MIRROR_SYNC_POLL_GUARD_KEY = "mirror_snapshot_sync_cycle";
const BOT_POLL_STATUS_JOB_KEYS = {
  recruitmentCooldownReminders: "recruitment_cooldown_reminders",
  recruitmentRuleReminders: "recruitment_rule_reminders",
  defermentReminders: "deferment_reminders",
  trackedMessageSweep: "tracked_message_sweep",
  heatmaprefRebuildCycle: "heatmapref_rebuild_cycle",
  warEventPollCycle: "war_event_poll_cycle",
  fwaFeedScheduler: "fwa_feed_scheduler",
  fwaBaseSwapDmReminderScheduler: "fwa_base_swap_dm_reminder_scheduler",
  layoutAlertScheduler: LAYOUT_ALERT_SCHEDULER_JOB_KEY,
  rosterLifecycleScheduler: ROSTER_LIFECYCLE_SCHEDULER_JOB_KEY,
  fwaBasesChecklistReminderScheduler: "fwa_bases_checklist_reminder_scheduler",
  fwaMatchChecklistAutoPostScheduler: FWA_MATCH_CHECKLIST_AUTO_POST_SCHEDULER_JOB_KEY,
  scheduledSyncPostScheduler: SCHEDULED_SYNC_POST_SCHEDULER_JOB_KEY,
  mirrorSyncCycle: "mirror_sync_cycle",
  userActivityReminderScheduler: "user_activity_reminder_scheduler",
} as const;
const BOT_POLL_STATUS_DISPLAY_NAMES = {
  recruitmentCooldownReminders: "Recruitment cooldown reminders",
  recruitmentRuleReminders: "Recruitment rule reminders",
  defermentReminders: "Deferment reminders",
  trackedMessageSweep: "Tracked message sweep",
  heatmaprefRebuildCycle: "Heatmapref rebuild",
  warEventPollCycle: "War event poll",
  fwaFeedScheduler: "FWA feed scheduler",
  fwaBaseSwapDmReminderScheduler: "FWA base-swap DM reminder scheduler",
  layoutAlertScheduler: LAYOUT_ALERT_SCHEDULER_DISPLAY_NAME,
  rosterLifecycleScheduler: ROSTER_LIFECYCLE_SCHEDULER_DISPLAY_NAME,
  fwaBasesChecklistReminderScheduler: "FWA bases checklist reminder scheduler",
  fwaMatchChecklistAutoPostScheduler: FWA_MATCH_CHECKLIST_AUTO_POST_SCHEDULER_DISPLAY_NAME,
  scheduledSyncPostScheduler: SCHEDULED_SYNC_POST_SCHEDULER_DISPLAY_NAME,
  mirrorSyncCycle: "Mirror sync",
  userActivityReminderScheduler: "User activity reminder scheduler",
} as const;
const VISIBILITY_OPTION = {
  name: "visibility",
  description: "Response visibility",
  type: ApplicationCommandOptionType.String,
  required: false,
  choices: [
    { name: "private", value: "private" },
    { name: "public", value: "public" },
  ],
};

function createVisibilityOption(): typeof VISIBILITY_OPTION {
  return {
    ...VISIBILITY_OPTION,
    choices: VISIBILITY_OPTION.choices.map((choice) => ({ ...choice })),
  };
}

function hasVisibilityOption(options: any[] | undefined): boolean {
  if (!options) return false;
  return options.some((opt) => opt?.name === "visibility");
}

function sanitizeOption(option: any): any {
  if (!option || typeof option !== "object") return option;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(option)) {
    if (value === undefined) continue;
    if (key === "options" && Array.isArray(value)) {
      out.options = value.map((entry) => sanitizeOption(entry));
      continue;
    }
    if (key === "choices" && Array.isArray(value)) {
      out.choices = value.map((choice) => ({ ...choice }));
      continue;
    }
    out[key] = value;
  }
  return out;
}

async function safePollJobStatusWrite(
  jobKey: string,
  stage: "started" | "succeeded" | "failed" | "skipped" | "disabled",
  write: () => Promise<unknown>,
): Promise<void> {
  try {
    await write();
  } catch (err) {
    console.warn(
      `[poll-status] status_update_failed job_key=${jobKey} stage=${stage} error=${formatError(err)}`,
    );
  }
}

async function safeStartupStatusWrite(
  stage: "phase" | "complete" | "failed",
  write: () => Promise<unknown>,
): Promise<void> {
  try {
    await write();
  } catch (err) {
    console.warn(
      `[startup-status] update_failed stage=${stage} error=${formatError(err)}`,
    );
  }
}

async function markStartupPhase(
  phase: string,
  metadata?: Record<string, unknown>,
): Promise<void> {
  await safeStartupStatusWrite("phase", () =>
    Promise.resolve(botStartupStatusService.markPhase(phase, metadata)),
  );
}

async function markStartupComplete(
  metadata?: Record<string, unknown>,
): Promise<void> {
  await safeStartupStatusWrite("complete", () =>
    Promise.resolve(botStartupStatusService.markComplete(metadata)),
  );
}

async function markStartupFailed(
  error: unknown,
  metadata?: Record<string, unknown>,
): Promise<void> {
  await safeStartupStatusWrite("failed", () =>
    Promise.resolve(botStartupStatusService.markFailed(error, metadata)),
  );
}

function pollJobInput(input: {
  displayName: string;
  intervalMs?: number | null;
  nextDueAt?: Date | null;
  metadata?: Prisma.InputJsonValue | null;
}) {
  return {
    displayName: input.displayName,
    intervalMs: input.intervalMs ?? null,
    nextDueAt: input.nextDueAt ?? null,
    metadata: input.metadata ?? null,
  };
}

async function markPollJobStarted(input: {
  jobKey: string;
  displayName: string;
  intervalMs?: number | null;
  nextDueAt?: Date | null;
  metadata?: Prisma.InputJsonValue | null;
  statusService?: BotPollJobStatusService;
}): Promise<void> {
  const statusService = input.statusService ?? botPollJobStatusService;
  await safePollJobStatusWrite(input.jobKey, "started", () =>
    statusService.markStarted(input.jobKey, pollJobInput({
      displayName: input.displayName,
      intervalMs: input.intervalMs ?? null,
      nextDueAt: input.nextDueAt ?? null,
      metadata: input.metadata ?? null,
    })),
  );
}

async function markPollJobSucceeded(input: {
  jobKey: string;
  displayName: string;
  intervalMs?: number | null;
  nextDueAt?: Date | null;
  metadata?: Prisma.InputJsonValue | null;
  statusService?: BotPollJobStatusService;
}): Promise<void> {
  const statusService = input.statusService ?? botPollJobStatusService;
  await safePollJobStatusWrite(input.jobKey, "succeeded", () =>
    statusService.markSucceeded(input.jobKey, pollJobInput({
      displayName: input.displayName,
      intervalMs: input.intervalMs ?? null,
      nextDueAt: input.nextDueAt ?? null,
      metadata: input.metadata ?? null,
    })),
  );
}

async function markPollJobFailed(input: {
  jobKey: string;
  displayName: string;
  error: unknown;
  intervalMs?: number | null;
  nextDueAt?: Date | null;
  metadata?: Prisma.InputJsonValue | null;
  statusService?: BotPollJobStatusService;
}): Promise<void> {
  const statusService = input.statusService ?? botPollJobStatusService;
  await safePollJobStatusWrite(input.jobKey, "failed", () =>
    statusService.markFailed(
      input.jobKey,
      input.error,
      pollJobInput({
        displayName: input.displayName,
        intervalMs: input.intervalMs ?? null,
        nextDueAt: input.nextDueAt ?? null,
        metadata: input.metadata ?? null,
      }),
    ),
  );
}

async function markPollJobSkipped(input: {
  jobKey: string;
  displayName: string;
  intervalMs?: number | null;
  nextDueAt?: Date | null;
  metadata?: Prisma.InputJsonValue | null;
  statusService?: BotPollJobStatusService;
}): Promise<void> {
  const statusService = input.statusService ?? botPollJobStatusService;
  await safePollJobStatusWrite(input.jobKey, "skipped", () =>
    statusService.markSkipped(input.jobKey, pollJobInput({
      displayName: input.displayName,
      intervalMs: input.intervalMs ?? null,
      nextDueAt: input.nextDueAt ?? null,
      metadata: input.metadata ?? null,
    })),
  );
}

async function markPollJobDisabled(input: {
  jobKey: string;
  displayName: string;
  intervalMs?: number | null;
  metadata?: Prisma.InputJsonValue | null;
  statusService?: BotPollJobStatusService;
}): Promise<void> {
  const statusService = input.statusService ?? botPollJobStatusService;
  await safePollJobStatusWrite(input.jobKey, "disabled", () =>
    statusService.markDisabled(input.jobKey, pollJobInput({
      displayName: input.displayName,
      intervalMs: input.intervalMs ?? null,
      metadata: input.metadata ?? null,
    })),
  );
}

function withVisibilityOnSubcommand(sub: any): any {
  const cleanSub = sanitizeOption(sub);
  const options = Array.isArray(cleanSub.options) ? [...cleanSub.options] : [];
  if (!hasVisibilityOption(options)) {
    options.push(createVisibilityOption());
  }
  return { ...cleanSub, options };
}

function toRegistrationCommand(command: any): any {
  const out: Record<string, unknown> = {};
  const allowedKeys = new Set([
    "name",
    "name_localizations",
    "description",
    "description_localizations",
    "options",
    "default_member_permissions",
    "dm_permission",
    "nsfw",
    "type",
  ]);
  for (const [key, value] of Object.entries(command ?? {})) {
    if (!allowedKeys.has(key)) continue;
    if (value === undefined) continue;
    if (key === "options" && Array.isArray(value)) {
      out.options = value.map((entry) => sanitizeOption(entry));
      continue;
    }
    out[key] = value;
  }
  return out;
}

function injectVisibilityOptions(command: any): any {
  const registration = toRegistrationCommand(command);
  if (command?.suppressVisibilityOption === true) return registration;
  const options = Array.isArray(registration.options) ? [...registration.options] : [];
  if (options.length === 0) {
    return { ...registration, options: [createVisibilityOption()] };
  }

  const hasSubcommands = options.some(
    (opt) =>
      opt?.type === ApplicationCommandOptionType.Subcommand ||
      opt?.type === ApplicationCommandOptionType.SubcommandGroup
  );

  if (!hasSubcommands) {
    if (!hasVisibilityOption(options)) {
      options.push(createVisibilityOption());
    }
    return { ...registration, options };
  }

  const nextOptions = options.map((opt) => {
    if (opt?.type === ApplicationCommandOptionType.Subcommand) {
      return withVisibilityOnSubcommand(opt);
    }
    if (opt?.type === ApplicationCommandOptionType.SubcommandGroup) {
      const subOptions = Array.isArray(opt.options) ? opt.options : [];
      return {
        ...opt,
        options: subOptions.map((sub: any) =>
          sub?.type === ApplicationCommandOptionType.Subcommand
            ? withVisibilityOnSubcommand(sub)
            : sub
        ),
      };
    }
    return opt;
  });

  return { ...registration, options: nextOptions };
}

export const injectVisibilityOptionsForTest = injectVisibilityOptions;

export default (client: Client, cocService: CoCService): void => {
  client.once("ready", async () => {
    let startupPhase = "ready_start";
    await markStartupPhase(startupPhase);
    try {
      if (!client.application) {
        throw new Error("client.application is unavailable during ready startup");
      }

      dozzleLog.info("ClashCookies is starting...");
      let applicationFetchAttempted = false;
      let applicationFetchSucceeded = false;
      if (client.application) {
        applicationFetchAttempted = true;
        try {
          await client.application.fetch();
          applicationFetchSucceeded = true;
        } catch {
          applicationFetchSucceeded = false;
        }
      }
      const hasApplicationEmojiFetch = Boolean(
        client.application &&
          client.application.emojis &&
          typeof client.application.emojis.fetch === "function"
      );
      dozzleLog.debug(
        `[startup:discord] discord_js_version=${discordJsVersion} application_present=${Boolean(client.application)} application_fetch_attempted=${applicationFetchAttempted} application_fetch_succeeded=${applicationFetchSucceeded} application_emoji_fetch_available=${hasApplicationEmojiFetch}`
      );

    const bootstrapConfig = getStartupBootstrapRetryConfigFromEnv(process.env);
    const summaryEvery = getStartupRetryLogSummaryEveryFromEnv(process.env);
    const startupBootstrapStartMs = Date.now();
    const guildIdRaw = String(process.env.GUILD_ID ?? "").trim();
    const guildIdPresent = guildIdRaw.length > 0;
    let firstFailureMs: number | null = null;
    let totalFailures = 0;
    let bootstrapStage = "guild_fetch";
    dozzleLog.info(
      `[startup:bootstrap] start ${formatStartupLogFields({
        base_backoff_ms: bootstrapConfig.baseBackoffMs,
        guild_id_present: guildIdPresent,
        max_backoff_ms: bootstrapConfig.maxBackoffMs,
        retry_summary_every: summaryEvery,
      })}`
    );
    const bootstrap = await runWithTransientRetry({
      execute: async () => {
        if (!guildIdRaw) {
          throw new Error("MISSING_GUILD_ID");
        }
        bootstrapStage = "guild_fetch";
        const guild = await client.guilds.fetch(guildIdRaw);
        bootstrapStage = "member_fetch";
        const me = await guild.members.fetch(client.user!.id);
        bootstrapStage = "complete";
        return { guildId: guildIdRaw, guild, me };
      },
      config: bootstrapConfig,
      isTransientError: isTransientRegistrationError,
      onFailure: (context) => {
        totalFailures += 1;
        const now = Date.now();
        if (firstFailureMs === null) firstFailureMs = now;
        const diagnostics = getStartupErrorDiagnostics(context.error);
        const baseLog = formatStartupLogFields({
          attempt: context.attempt,
          backoff_ms: context.backoffMs ?? 0,
          client_user_present: Boolean(client.user),
          elapsed_ms: now - startupBootstrapStartMs,
          error_code: diagnostics.code,
          error_name: diagnostics.name,
          error_message: diagnostics.message,
          error_cause_code: diagnostics.causeCode,
          error_cause_name: diagnostics.causeName,
          error_cause_message: diagnostics.causeMessage,
          error_status: diagnostics.status,
          error_http_status: diagnostics.httpStatus,
          error_transient_reason: diagnostics.transientReason,
          error_stack_head: diagnostics.stackHead,
          guild_id_present: guildIdPresent,
          next_attempt: context.willRetry ? context.attempt + 1 : 0,
          stage: bootstrapStage,
          total_failures: totalFailures,
          transient: context.transient,
        });
        if (context.willRetry && context.backoffMs !== null) {
          dozzleLog.warn(`[startup:bootstrap] retry ${baseLog}`);
          if (shouldEmitStartupRetrySummary(totalFailures, summaryEvery)) {
            dozzleLog.warn(
              `[startup:bootstrap] retry_summary ${formatStartupLogFields({
                every: summaryEvery,
                first_failure_ms_ago: firstFailureMs === null ? 0 : now - firstFailureMs,
                last_error_code: diagnostics.code,
                last_error_name: diagnostics.name,
                last_error_reason: diagnostics.transientReason,
                retries: totalFailures,
                since_start_ms: now - startupBootstrapStartMs,
                stage: bootstrapStage,
              })}`
            );
          }
          return;
        }

        dozzleLog.fatal(`[startup:bootstrap] fatal_non_transient ${baseLog}`);
      },
    });
    if (bootstrap.status !== "success") {
      process.exit(1);
      return;
    }

    dozzleLog.info(
      `[startup:bootstrap] success ${formatStartupLogFields({
        attempts: bootstrap.attempts,
        elapsed_ms: Date.now() - startupBootstrapStartMs,
        guild_id_present: guildIdPresent,
        stage: bootstrapStage,
        total_failures: totalFailures,
      })}`
    );
    const { guildId, guild, me } = bootstrap.value;
    const guildPerms = me.permissions;
    const maybePinMessagesBit = (PermissionFlagsBits as Record<string, bigint>).PinMessages;
    const requiredGuildPerms: Array<[bigint, string]> = [
      [PermissionFlagsBits.ViewChannel, "View Channels"],
      [PermissionFlagsBits.SendMessages, "Send Messages"],
      [PermissionFlagsBits.EmbedLinks, "Embed Links"],
      [PermissionFlagsBits.ReadMessageHistory, "Read Message History"],
      [PermissionFlagsBits.AddReactions, "Add Reactions (for sync-time clan badge reactions)"],
      [PermissionFlagsBits.MentionEveryone, "Mention Everyone (for non-mentionable role pings)"],
    ];
    if (maybePinMessagesBit) {
      requiredGuildPerms.push([maybePinMessagesBit, "Pin Messages (for pin/unpin)"]);
    }
    const missingGuildPerms = requiredGuildPerms
      .filter(([bit]) => !guildPerms.has(bit))
      .map(([, label]) => label);
    if (missingGuildPerms.length > 0) {
    dozzleLog.warn(
      `Bot is missing recommended guild permissions: ${missingGuildPerms.join(", ")}.`
    );
      dozzleLog.warn(
        "Some commands may partially fail depending on channel overrides. Update role/channel permissions and redeploy."
      );
    }

    // Register ONLY guild commands
    const commandsWithVisibility = Commands.map((cmd) => injectVisibilityOptions(cmd));
    const registrationDebugSummary = buildCommandRegistrationDebugSummary(commandsWithVisibility);
    const runtimeEnvironment = resolveRuntimeEnvironment(process.env);
    dozzleLog.info(
      `[startup:commands] env=${runtimeEnvironment} bot_id=${client.user?.id ?? "unknown"} bot_username=${
        client.user?.username ?? "unknown"
      } guild_id=${guildId} scope=guild payload_count=${registrationDebugSummary.commandCount} roster_included=${
        registrationDebugSummary.rosterIncluded ? 1 : 0
      } roster_create_options=${
        registrationDebugSummary.rosterCreateOptionNames.length > 0
          ? registrationDebugSummary.rosterCreateOptionNames.join(",")
          : "none"
      } roster_edit_options=${
        registrationDebugSummary.rosterEditOptionNames.length > 0
          ? registrationDebugSummary.rosterEditOptionNames.join(",")
          : "none"
      }`
    );
    const registrationConfig = getCommandRegistrationConfigFromEnv(process.env);
    // Flat commands Discord has accepted globally; their server copies are removed only once listed here.
    const globallyRegistered = new Set<string>();
    const registerHomeCommands = async (): Promise<void> => {
      // With profiles on, /account is global (so it also works as a personal app) and left out of the server set.
      const userAppCommand = accountProfileEnabled()
        ? commandsWithVisibility.find((command) => command.name === "account") ?? null
        : null;
      // Under a saved platform policy only the active runtime registers; an unread policy removes nothing.
      const policy = managedPolicy();
      const mayRegister = !policy || isActivePollingMode(process.env);
      const mayChangeGlobals = mayRegister && !platformPolicyUnread();
      const registeredGlobally = mayChangeGlobals && await syncGlobalUserAppCommand({
        commands: client.application?.commands as never,
        name: "account",
        command: userAppCommand,
        config: registrationConfig,
        logger: console,
      });
      const registeredFlat = new Set<string>();
      for (const name of mayChangeGlobals && registrationConfig.enabled ? FLAT_GLOBAL_COMMAND_NAMES : []) {
        const command = commandsWithVisibility.find((entry) => entry.name === name) ?? null;
        const result = await runWithTransientRetry({
          execute: async () => {
            const registered = await syncGlobalUserAppCommand({
              commands: client.application?.commands as never,
              name,
              command,
              ...globalRegistrationSettings(name),
              config: registrationConfig,
              logger: console,
              throwOnError: true,
            });
            if (!registered) throw new Error(`global ${name} registration unavailable`);
          },
          config: {
            baseBackoffMs: registrationConfig.baseBackoffMs,
            maxBackoffMs: registrationConfig.baseBackoffMs * Math.pow(2, Math.max(0, registrationConfig.maxAttempts - 1)),
            maxAttempts: registrationConfig.maxAttempts,
          },
          isTransientError: isTransientRegistrationError,
        });
        if (result.status === "success") {
          registeredFlat.add(name);
          globallyRegistered.add(name);
        } else {
          dozzleLog.warn(`[startup:commands] global ${name} registration unavailable; retaining guild fallback`);
        }
      }
      // The home server's list leaves out what the saved policy turned off.
      const homeCommands = commandsWithVisibility.filter((command) =>
        (!registeredGlobally || command !== userAppCommand) &&
        !registeredFlat.has(command.name) &&
        !(command.name === "account" && policy?.stages["personal-account"] === "off") &&
        (!policy || !serverFeaturesOfCommand(command.name).length || policyOffersCommand(guildId, command.name)));
      const registrationResult = mayRegister
        ? await registerGuildCommandsWithRetry({
            guild,
            commands: homeCommands,
            config: registrationConfig,
            logger: console,
          })
        : { status: "skipped" as const };
      if (registrationResult.status === "success") {
        dozzleLog.info(`[startup:commands] registration complete count=${Commands.length}`);
      } else if (registrationResult.status === "skipped") {
        dozzleLog.warn(
          `[startup:commands] registration skipped by config. payload_count=${Commands.length}`
        );
      } else {
        console.error(
          "Command registration payload summary:",
          commandsWithVisibility.map((c: any) => ({
            name: c?.name,
            optionCount: Array.isArray(c?.options) ? c.options.length : 0,
          }))
        );
        dozzleLog.warn(
          `[startup:commands] registration unavailable after ${registrationResult.attempts} attempt(s); startup continuing.`
        );
      }
    };
    // A policy that could not be read defers the global commands, so this runs again once it can be.
    let homeDeferred = platformPolicyUnread();
    await registerHomeCommands();

    void registerAdditionalGuildCommands({
      client,
      primaryId: guildId,
      rawGuildIds: process.env.DISCORD_TEST_COMMAND_GUILD_IDS,
      publicRolloutEnabled: publicGuildCommandRolloutEnabled(process.env.DUSK_PUBLIC_GUILD_COMMANDS),
      publicRevocationRequested: publicGuildCommandRevocationRequested(process.env.DUSK_PUBLIC_GUILD_COMMANDS),
      guildPolicyAllows: (id) => platformGuildAccess.allows(id),
      refreshGuildPolicy: () => platformGuildAccess.refresh(),
      commands: commandsWithVisibility,
      config: registrationConfig,
      globalRegistrationReady: (name) => globallyRegistered.has(name),
    });
    // After the registration above has installed its per-server queue.
    if (platformPolicyInUse()) {
      startPlatformPolicySync({
        client,
        primaryId: guildId,
        config: registrationConfig,
        primary: {
          commands: commandsWithVisibility as never,
          applicationCommands: client.application?.commands as never,
          globalRegistrationReady: async (names) => {
            const added = names.filter((name) => !globallyRegistered.has(name));
            if (!added.length) return;
            added.forEach((name) => globallyRegistered.add(name));
            await Promise.all([...client.guilds.cache.values()]
              .filter((joinedGuild) => joinedGuild.id !== guildId)
              .map((joinedGuild) => resyncAdditionalGuildCommands(joinedGuild)));
          },
        },
        completeStartup: async () => {
          if (homeDeferred) {
            homeDeferred = false;
            await registerHomeCommands();
          }
          await completeDeferredRegistration();
        },
      });
    }

    // Armed before any war-dependent scheduler starts: their notifications stay suppressed
    // until this process has reconciled the relevant war.
    if (isActivePollingMode(process.env)) {
      warStartupReconciliationGate.arm();
    }

    dozzleLog.debug("[reminders] ready_start begin");
    const reminderScheduler = new ReminderSchedulerService(client);
    const reminderSchedulerStart = reminderScheduler.start();
    dozzleLog.info(
      reminderSchedulerStart.started
        ? "[reminders] ready_start complete started=true"
        : `[reminders] ready_start complete started=false reason=${reminderSchedulerStart.reason}`,
    );

    TelemetryIngestService.getInstance().startAutoFlush();
    startTelemetryScheduleLoop(client);
    dozzleLog.info("Telemetry ingest + schedule loops enabled.");

    const activityService = new ActivityService(cocService);
    const allianceClanMembershipIntervalService = new AllianceClanMembershipIntervalService();
    const warEventLogService = new WarEventLogService(client, cocService);
    const settings = new SettingsService();
    const pollCycleGuard = new PollCycleGuardService();
    const pollingMode = resolvePollingMode(process.env);
    const activePollingEnabled = isActivePollingMode(process.env);
    const mirrorSyncService = new MirrorSyncService();
    const heatMapRefRebuildService = new HeatMapRefRebuildService();
    // Native regeneration is disabled until a mode is persisted; GUILD_ID's sync posts are its only cycle source.
    const nativeHeatMapRefRegeneration = new NativeHeatMapRefRegenerationService({
      notify: (content) => sendOperatorAlert({
        client,
        guildId,
        getChannelId: () => new BotLogChannelService().getChannelId(guildId),
        content,
      }),
    });
    const warLookupCache: Map<string, Promise<unknown>> = new Map();
    const memoryAttributionService = MemoryAttributionService.getInstance();
    const telemetryIngest = TelemetryIngestService.getInstance();
    memoryAttributionService.setSourceProvider(() => ({
      discordClient: client,
      queueStatus: cocRequestQueueService.getStatus(),
      cacheSizes: {
        ...telemetryIngest.getMemoryDiagnostics(),
        ...todoSnapshotService.getMemoryDiagnostics(),
        warLookupInFlight: warLookupCache.size,
      },
    }));
    memoryAttributionService.startSampler();
    dozzleLog.info(`[polling-mode] mode=${pollingMode}`);

    const observeTrackedClans = async (activityObserveCycleId: string, scheduledAtMs: number): Promise<{
      trackedClanCount: number;
      configuredTrackedClanTags: string[];
      successfullyObservedTrackedClanTags: string[];
      observedTrackedClans: Array<{ clanTag: string; memberTags: string[] }>;
      failedTrackedClanTags: string[];
      observedTags: string[];
      observedPlayerCurrent: Array<{
        playerTag: string;
        clanTag: string | null;
        townHall: number | null;
        observedAt: Date;
      }>;
      observedFwaClans: Array<{
        clanTag: string;
        clanName: string;
        logChannelId: string | null;
        members: Array<{ playerTag: string; playerName: string }>;
      }>;
      monitoredMembershipClanTags: string[];
      membershipRegistryAvailable: boolean;
      successfullyObservedMembershipRosters: AllianceClanRosterObservation[];
      cwlOnlyFetches: number;
      failedCwlOnlyClanTags: string[];
      fwaRostersReused: number;
      playerFetches: {
        attempted: number;
        succeeded: number;
        failed: number;
        deferred: number;
        persistFailed: number;
      };
    }> => {
      const playerFetches = {
        attempted: 0,
        succeeded: 0,
        failed: 0,
        deferred: 0,
        persistFailed: 0,
      };
      const legacyTracked = await prisma.trackedClan.findMany({
        orderBy: { createdAt: "asc" },
        select: {
          tag: true,
          name: true,
          clanBadge: true,
          shortName: true,
          mailChannelId: true,
          logChannelId: true,
          leaderChannelId: true,
          chatChannelId: true,
          clanRoleId: true,
          leadRoleId: true,
          repRoleId: true,
          notifyChannelId: true,
          notifyRole: true,
          notifyEnabled: true,
          mailConfig: true,
        },
      });
      const guildConfigRows = guildId
        ? await prisma.trackedClanGuildConfig.findMany({ where: { guildId } })
        : [];
      const guildConfigByTag = new Map(guildConfigRows.map((row) => [row.clanTag, row]));
      const legacyByTag = new Map(legacyTracked.map((row) => [row.tag, row]));
      const isLegacyOwnerGuild = String(process.env.GUILD_ID ?? "").trim() === guildId;
      const dbTracked = isLegacyOwnerGuild
        ? legacyTracked
        : guildConfigRows.map((config) => ({
            tag: config.clanTag,
            name: legacyByTag.get(config.clanTag)?.name ?? null,
            logChannelId: config.logChannelId,
          }));

      const trackedTags = dbTracked.map((c) => c.tag);
      const currentCwlSeason = resolveCurrentCwlSeasonKey(scheduledAtMs);
      let dbCwlTracked = [] as Array<{ tag: string }>;
      let membershipRegistryAvailable = true;
      try {
        dbCwlTracked = await prisma.cwlTrackedClan.findMany({
          where: { season: currentCwlSeason },
          orderBy: [{ createdAt: "asc" }, { tag: "asc" }],
          select: { tag: true },
        });
      } catch (err) {
        membershipRegistryAvailable = false;
        console.error(
          `[alliance-membership-history] current_cwl_registry_read_failed season=${currentCwlSeason} error=${formatError(err)}`,
        );
      }
      const monitoredMembershipClanTags = [
        ...new Set(
          [...trackedTags, ...dbCwlTracked.map((clan) => clan.tag)]
            .map((tag) => normalizeClashTagWithHash(tag))
            .filter(Boolean),
        ),
      ];

      if (trackedTags.length === 0 && dbCwlTracked.length === 0) {
        console.warn(
          "No tracked clans configured. Use /clan configure."
        );
        return {
          trackedClanCount: 0,
          configuredTrackedClanTags: [],
          successfullyObservedTrackedClanTags: [],
          observedTrackedClans: [],
          failedTrackedClanTags: [],
          observedTags: [],
          observedPlayerCurrent: [],
          observedFwaClans: [],
          monitoredMembershipClanTags,
          membershipRegistryAvailable,
          successfullyObservedMembershipRosters: [],
          cwlOnlyFetches: 0,
          failedCwlOnlyClanTags: [],
          fwaRostersReused: 0,
          playerFetches,
        };
      }

      const observedMemberTags = new Set<string>();
      const successfullyObservedTrackedClanTags: string[] = [];
      const observedTrackedClans: Array<{ clanTag: string; memberTags: string[] }> = [];
      const failedTrackedClanTags: string[] = [];
      const observedPlayerCurrentByTag = new Map<
        string,
        { clanTag: string | null; townHall: number | null; observedAt: Date }
      >();
      const observedFwaClans: Array<{
        clanTag: string;
        clanName: string;
        logChannelId: string | null;
        members: Array<{ playerTag: string; playerName: string }>;
      }> = [];
      const successfullyObservedMembershipRosters: AllianceClanRosterObservation[] = [];
      for (const trackedClan of dbTracked) {
        try {
          const observedClan = await activityService.observeClanDetailed(
            guildId,
            trackedClan.tag,
            {
              activityObserveCycleId,
              scheduledAtMs,
            },
          );
          for (const memberTag of observedClan.memberTags) {
            observedMemberTags.add(memberTag);
          }
          playerFetches.attempted += observedClan.playerFetches?.attempted ?? 0;
          playerFetches.succeeded += observedClan.playerFetches?.succeeded ?? 0;
          playerFetches.failed += observedClan.playerFetches?.failed ?? 0;
          playerFetches.deferred += observedClan.playerFetches?.deferred ?? 0;
          playerFetches.persistFailed += observedClan.playerFetches?.persistFailed ?? 0;
          successfullyObservedTrackedClanTags.push(trackedClan.tag);
          observedTrackedClans.push({
            clanTag: trackedClan.tag,
            memberTags: observedClan.memberTags,
          });
          successfullyObservedMembershipRosters.push({
            clanTag: observedClan.clanTag,
            playerTags: observedClan.memberTags,
          });
          for (const entry of observedClan.observedPlayerCurrent ?? []) {
            const playerTag = String(entry?.playerTag ?? "").trim();
            if (!playerTag || observedPlayerCurrentByTag.has(playerTag)) {
              continue;
            }
            observedPlayerCurrentByTag.set(playerTag, {
              clanTag: entry?.clanTag ?? null,
              townHall: Number.isFinite(Number(entry?.townHall))
                ? Math.trunc(Number(entry?.townHall))
                : null,
              observedAt: entry.observedAt,
            });
          }
          observedFwaClans.push({
            clanTag: observedClan.clanTag,
            clanName: observedClan.clanName,
            logChannelId: resolveTrackedClanGuildConfig(
              guildId,
              trackedClan.tag,
              legacyByTag.get(trackedClan.tag) ?? {
                tag: trackedClan.tag,
                clanBadge: null,
                shortName: null,
                mailChannelId: null,
                logChannelId: trackedClan.logChannelId ?? null,
                leaderChannelId: null,
                chatChannelId: null,
                clanRoleId: null,
                leadRoleId: null,
                repRoleId: null,
                notifyChannelId: null,
                notifyRole: null,
                notifyEnabled: false,
              },
              guildConfigByTag.get(trackedClan.tag) ?? null,
            ).logChannelId,
            members: observedClan.members,
          });
        } catch (err) {
          failedTrackedClanTags.push(trackedClan.tag);
          console.error(
            `observeClan failed for ${trackedClan.tag}: ${formatError(err)}`
          );
        }
      }

      const cwlOnlyObservation = await observeCwlOnlyClanRosters({
        cwlClanTags: dbCwlTracked.map((clan) => clan.tag),
        alreadyObservedClanTags: trackedTags,
        cocService,
      });
      successfullyObservedMembershipRosters.push(...cwlOnlyObservation.rosters);

      return {
        trackedClanCount: dbTracked.length,
        configuredTrackedClanTags: trackedTags,
        successfullyObservedTrackedClanTags,
        observedTrackedClans,
        failedTrackedClanTags,
        observedTags: [...observedMemberTags],
        observedPlayerCurrent: [...observedPlayerCurrentByTag.entries()].map(
          ([playerTag, value]) => ({
            playerTag,
            clanTag: value.clanTag,
            townHall: value.townHall,
            observedAt: value.observedAt,
          }),
        ),
        observedFwaClans,
        monitoredMembershipClanTags,
        membershipRegistryAvailable,
        successfullyObservedMembershipRosters,
        cwlOnlyFetches: cwlOnlyObservation.attemptedFetches,
        failedCwlOnlyClanTags: cwlOnlyObservation.failedClanTags,
        fwaRostersReused: successfullyObservedTrackedClanTags.length,
        playerFetches,
      };
    };

    const markObserveRun = async () => {
      await settings.set(OBSERVE_LAST_RUN_AT_KEY, String(Date.now()));
    };

    const resolveDiscordUsernameForBackfill = async (
      discordUserId: string
    ): Promise<string | null> => {
      const cachedUsername = String(client.users.cache.get(discordUserId)?.username ?? "").trim();
      if (cachedUsername.length > 0) return cachedUsername;

      try {
        const user = await client.users.fetch(discordUserId);
        const fetchedUsername = String(user?.username ?? "").trim();
        return fetchedUsername.length > 0 ? fetchedUsername : null;
      } catch {
        return null;
      }
    };

    const runObservedCycle = async (scheduledAtMs: number = Date.now()) => {
      const activityObserveCycleId = `activity_observe_cycle:${scheduledAtMs}`;
      const observedCycleStartedAtMs = Date.now();
      let observedClanCount = 0;
      let liveClanFetchCount = 0;
      let linkedPlayerCurrentReconcile: LinkedPlayerCurrentReconcileResult = {
        linkedPlayersConsidered: 0,
        alreadyObservedTrackedPlayersSkipped: 0,
        departureCandidates: 0,
        staleOutsideOrClanlessCandidates: 0,
        refreshAttempted: 0,
        refreshSucceeded: 0,
        refreshFailed: 0,
        refreshDeferred: 0,
        deferredByBatchBound: 0,
        deferredByRetryBackoff: 0,
        unknownMembershipCandidates: 0,
        failedTrackedClanTags: [],
      };
      const report = new CollectionCycleReport();
      let guardRan = false;
      await runWithCoCQueueContext(
        {
          priority: "background",
          source: "activity_observe_cycle",
          scheduledAtMs,
          nextScheduledAtMs: scheduledAtMs + intervalMs,
        },
        async () => {
          const guardResult = await runWithAcceptedMemoryWorkload(
            (execute) => pollCycleGuard.run("activity_observe_cycle", execute),
            "activity_observe_cycle",
            memoryAttributionService,
            async () => {
            const queueStatus = cocRequestQueueService.getStatus();
            if (queueStatus.degraded) {
              console.warn(
                `[poll-cycle] event=degraded_mode job=activity_observe_cycle spacing_ms=${queueStatus.spacingMs} penalty_ms=${queueStatus.penaltyMs} queue_depth=${queueStatus.queueDepth} interactive_depth=${queueStatus.interactiveQueueDepth} background_depth=${queueStatus.backgroundQueueDepth} in_flight=${queueStatus.inFlight}`,
              );
            }
            await runFetchTelemetryBatch("activity_observe_cycle", async () => {
              const observed = await observeTrackedClans(activityObserveCycleId, scheduledAtMs);
              observedClanCount = observed.trackedClanCount;
              liveClanFetchCount = observed.observedFwaClans.length;
              report.addRequests(observed.playerFetches);
              if (observed.playerFetches.persistFailed > 0) {
                report.addFailure(`player_writes_failed=${observed.playerFetches.persistFailed}`);
              }
              const failedClanCount =
                observed.failedTrackedClanTags.length + observed.failedCwlOnlyClanTags.length;
              if (failedClanCount > 0) {
                report.addFailure(`clans_failed=${failedClanCount}`);
              }
              if (observed.membershipRegistryAvailable) {
                await allianceClanMembershipIntervalService.reconcileCycle({
                  guildId,
                  observedAt: new Date(scheduledAtMs),
                  monitoredClanTags: observed.monitoredMembershipClanTags,
                  successfullyObservedClanRosters: observed.successfullyObservedMembershipRosters,
                  collectionSummary: {
                    fwaRostersReused: observed.fwaRostersReused,
                    cwlOnlyFetches: observed.cwlOnlyFetches,
                    failedClans:
                      observed.failedTrackedClanTags.length + observed.failedCwlOnlyClanTags.length,
                  },
                });
              } else {
                report.addFailure("membership_registry_unavailable");
                dozzleLog.info(
                  `[alliance-membership-history] event=reconcile_cycle_skipped reason=membership_registry_unavailable`,
                );
              }
              try {
                linkedPlayerCurrentReconcile = await linkedPlayerCurrentReconcileService.reconcile({
                  configuredTrackedClanTags: observed.configuredTrackedClanTags,
                  successfullyObservedTrackedClanTags: observed.successfullyObservedTrackedClanTags,
                  observedTrackedClans: observed.observedTrackedClans,
                  failedTrackedClanTags: observed.failedTrackedClanTags,
                  cocService,
                  now: new Date(scheduledAtMs),
                });
                const deferred = linkedPlayerCurrentReconcile.refreshDeferred ?? 0;
                report.addRequests({
                  attempted: linkedPlayerCurrentReconcile.refreshAttempted - deferred,
                  succeeded: linkedPlayerCurrentReconcile.refreshSucceeded,
                  failed: linkedPlayerCurrentReconcile.refreshFailed,
                  notFound: linkedPlayerCurrentReconcile.refreshNotFound,
                  deferred,
                });
                report.addBoundedDeferrals({
                  batchLimit: linkedPlayerCurrentReconcile.deferredByBatchBound,
                  retryBackoff: linkedPlayerCurrentReconcile.deferredByRetryBackoff,
                });
              } catch (err) {
                report.addFailure("linked_player_reconcile");
                console.error(
                  `[activity-observe] event=linked_player_current_reconcile_failed error=${formatError(err)}`,
                );
              }
              try {
                const backfill = await backfillMissingDiscordUsernamesForClanMembers({
                  memberTagsInOrder: observed.observedTags,
                  resolveDiscordUsername: resolveDiscordUsernameForBackfill,
                });
                if (backfill.candidateLinks > 0) {
                  console.log(
                    `[activity-observe] playerlink_discord_username_backfill candidates=${backfill.candidateLinks} unique_users=${backfill.uniqueUsers} resolved_users=${backfill.resolvedUsers} updated=${backfill.updatedLinks}`,
                  );
                }
              } catch (err) {
                report.addFailure("discord_username_backfill");
                console.error(
                  `[activity-observe] playerlink_discord_username_backfill failed: ${formatError(err)}`,
                );
              }
              try {
                const todoRefresh = await todoSnapshotService.refreshActivatedTodoLinkedPlayerSnapshots(
                  {
                    cadence: "observe",
                    cocService,
                    nowMs: scheduledAtMs,
                    observedLivePlayerCurrent: observed.observedPlayerCurrent,
                  },
                );
                report.addRequests(todoRefresh.liveFetch);
                if (todoRefresh.selectedPlayerCount > 0) {
                  console.log(
                    `[todo-snapshot] event=observe_cycle_refresh activated_users=${todoRefresh.activatedUserCount} selected_players=${todoRefresh.selectedPlayerCount} tracked_players=${todoRefresh.trackedPlayerCount} non_tracked_players=${todoRefresh.nonTrackedPlayerCount} skipped_never_used_users=${todoRefresh.skippedNeverUsedUserCount}`,
                  );
                }
              } catch (err) {
                report.addFailure("todo_snapshot_refresh");
                console.error(
                  `[todo-snapshot] event=observe_cycle_refresh_failed error=${formatError(err)}`,
                );
              }
              try {
                const result = await unlinkedMemberAlertService.reconcileGuildAlerts({
                  client: client as any,
                  guildId,
                  cocService,
                  observedFwaClans: observed.observedFwaClans,
                });
                if (result.unresolvedCount > 0 || result.resolvedCount > 0 || result.alertedCount > 0) {
                  console.log(
                    `[unlinked] reconcile_complete guild=${guildId} unresolved=${result.unresolvedCount} alerted=${result.alertedCount} resolved=${result.resolvedCount}`,
                  );
                }
              } catch (err) {
                if (isCoCQueueSkippedError(err)) {
                  report.addDeferral("unlinked_reconcile");
                  console.warn(`[unlinked] reconcile_skipped guild=${guildId} reason=${err.message}`);
                  return;
                }
                report.addFailure("unlinked_reconcile");
                console.error(
                  `[unlinked] reconcile_failed guild=${guildId} error=${formatError(err)}`,
                );
              }
              try {
                await markObserveRun();
              } catch (err) {
                report.addFailure("observe_run_timestamp");
                console.error(`observe run timestamp write failed: ${formatError(err)}`);
              }
            });
            },
          );
          guardRan = guardResult.ran;
        },
      );
      const cycle = guardRan ? report.build() : overlappedCollectionCycle();
      dozzleLog.info(
        `[activity-observe] event=activity_observe_cycle_summary source=activity_observe_cycle activity_observe_cycle_id=${activityObserveCycleId} scheduled_at_ms=${scheduledAtMs} observed_clan_count=${observedClanCount} live_clan_fetch_count=${liveClanFetchCount} linked_players_considered=${linkedPlayerCurrentReconcile.linkedPlayersConsidered} linked_players_already_observed_skipped=${linkedPlayerCurrentReconcile.alreadyObservedTrackedPlayersSkipped} linked_player_departure_candidates=${linkedPlayerCurrentReconcile.departureCandidates} linked_player_unknown_membership_candidates=${linkedPlayerCurrentReconcile.unknownMembershipCandidates} linked_player_stale_outside_or_clanless_candidates=${linkedPlayerCurrentReconcile.staleOutsideOrClanlessCandidates} linked_player_refresh_attempted=${linkedPlayerCurrentReconcile.refreshAttempted} linked_player_refresh_succeeded=${linkedPlayerCurrentReconcile.refreshSucceeded} linked_player_refresh_failed=${linkedPlayerCurrentReconcile.refreshFailed} linked_player_refresh_deferred=${linkedPlayerCurrentReconcile.deferredByBatchBound} linked_player_refresh_queue_deferred=${linkedPlayerCurrentReconcile.refreshDeferred ?? 0} linked_player_refresh_backoff_deferred=${linkedPlayerCurrentReconcile.deferredByRetryBackoff ?? 0} linked_player_failed_clan_count=${linkedPlayerCurrentReconcile.failedTrackedClanTags.length} duration_ms=${Date.now() - observedCycleStartedAtMs} outcome=${cycle.outcome} player_requests_attempted=${cycle.requests.attempted} player_requests_succeeded=${cycle.requests.succeeded} player_requests_failed=${cycle.requests.failed} player_requests_deferred=${cycle.requests.deferred} coverage_complete=${cycle.coverage.complete} reason=${cycle.reason ?? "none"}`,
      );
      return cycle;
    };

    const getInitialObserveDelayMs = async (): Promise<number> => {
      const configuredIntervalMinutes = Number(
        process.env.ACTIVITY_OBSERVE_INTERVAL_MINUTES ?? DEFAULT_OBSERVE_INTERVAL_MINUTES
      );
      const intervalMinutes =
        Number.isFinite(configuredIntervalMinutes) && configuredIntervalMinutes > 0
          ? configuredIntervalMinutes
          : DEFAULT_OBSERVE_INTERVAL_MINUTES;
      const intervalMs = Math.floor(intervalMinutes * 60 * 1000);

      const rawLastRun = await settings.get(OBSERVE_LAST_RUN_AT_KEY);
      const lastRunAtMs = Number(rawLastRun ?? "");
      if (!Number.isFinite(lastRunAtMs) || lastRunAtMs <= 0) {
        return 0;
      }

      const elapsedMs = Date.now() - lastRunAtMs;
      if (elapsedMs >= intervalMs) {
        return 0;
      }

      return Math.max(0, intervalMs - elapsedMs);
    };

    const configuredIntervalMinutes = Number(
      process.env.ACTIVITY_OBSERVE_INTERVAL_MINUTES ?? DEFAULT_OBSERVE_INTERVAL_MINUTES
    );
    const intervalMinutes =
      Number.isFinite(configuredIntervalMinutes) && configuredIntervalMinutes > 0
        ? configuredIntervalMinutes
        : DEFAULT_OBSERVE_INTERVAL_MINUTES;
    const intervalMs = Math.floor(intervalMinutes * 60 * 1000);
    const initialObserveDelayMs = await getInitialObserveDelayMs();
    startupPhase = "activity_observe_loop";
    await markStartupPhase(startupPhase, { pollingMode });
    startActivityObserveLoop({
      activePollingEnabled,
      intervalMinutes,
      intervalMs,
      initialObserveDelayMs,
      runObservedCycle,
    });

    if (activePollingEnabled) {
      startupPhase = "autorole_scheduler";
      await markStartupPhase(startupPhase, { pollingMode });
      const autoRoleScheduler = new AutoRoleSchedulerService(client, cocService);
      autoRoleScheduler.start();
      console.log("Autorole scheduler loop initialized.");
      // Final raid-weekend evidence is captured here so it never depends on someone opening /raids.
      new RaidFinalCaptureService(cocService).start();
      // DB-only clan rep role reconcile (startup + hourly); no Clash API calls.
      getTrackedClanRepRoleSyncRuntime(client).start();
    } else {
      startupPhase = "autorole_scheduler";
      await markStartupPhase(startupPhase, { pollingMode, skipped: true });
      console.log(
        "[polling-mode] event=poller_skipped job=autorole_scheduler mode=mirror",
      );
    }

    if (activePollingEnabled) {
      startupPhase = "scheduled_sync_post_scheduler";
      await markStartupPhase(startupPhase, { pollingMode });
      const scheduledSyncPostScheduler = new ScheduledSyncPostSchedulerService(client);
      await markPollJobStarted({
        jobKey: BOT_POLL_STATUS_JOB_KEYS.scheduledSyncPostScheduler,
        displayName: BOT_POLL_STATUS_DISPLAY_NAMES.scheduledSyncPostScheduler,
        intervalMs: DEFAULT_SCHEDULED_SYNC_POST_INTERVAL_MS,
        nextDueAt: new Date(Date.now() + DEFAULT_SCHEDULED_SYNC_POST_INTERVAL_MS),
        metadata: { started: true },
      });
      const startResult = scheduledSyncPostScheduler.start();
      if (startResult.started) {
        await markPollJobSucceeded({
          jobKey: BOT_POLL_STATUS_JOB_KEYS.scheduledSyncPostScheduler,
          displayName: BOT_POLL_STATUS_DISPLAY_NAMES.scheduledSyncPostScheduler,
          intervalMs: DEFAULT_SCHEDULED_SYNC_POST_INTERVAL_MS,
          nextDueAt: new Date(Date.now() + DEFAULT_SCHEDULED_SYNC_POST_INTERVAL_MS),
          metadata: { started: true },
        });
        console.log("Scheduled sync post scheduler loop initialized.");
      } else {
        await markPollJobSkipped({
          jobKey: BOT_POLL_STATUS_JOB_KEYS.scheduledSyncPostScheduler,
          displayName: BOT_POLL_STATUS_DISPLAY_NAMES.scheduledSyncPostScheduler,
          intervalMs: DEFAULT_SCHEDULED_SYNC_POST_INTERVAL_MS,
          nextDueAt: new Date(Date.now() + DEFAULT_SCHEDULED_SYNC_POST_INTERVAL_MS),
          metadata: {
            started: false,
            reason: startResult.reason,
          },
        });
        dozzleLog.info(
          `[polling-mode] event=poller_skipped job=scheduled_sync_post_scheduler mode=${startResult.reason}`,
        );
      }
    } else {
      startupPhase = "scheduled_sync_post_scheduler";
      await markStartupPhase(startupPhase, { pollingMode, skipped: true });
      await markPollJobDisabled({
        jobKey: BOT_POLL_STATUS_JOB_KEYS.scheduledSyncPostScheduler,
        displayName: BOT_POLL_STATUS_DISPLAY_NAMES.scheduledSyncPostScheduler,
        intervalMs: null,
        metadata: { reason: "mirror" },
      });
      dozzleLog.info(
        "[polling-mode] event=poller_skipped job=scheduled_sync_post_scheduler mode=mirror",
      );
    }

    const runRecruitmentReminders = async () => {
      const now = new Date();
      await markPollJobStarted({
        jobKey: BOT_POLL_STATUS_JOB_KEYS.recruitmentCooldownReminders,
        displayName: BOT_POLL_STATUS_DISPLAY_NAMES.recruitmentCooldownReminders,
        intervalMs: RECRUITMENT_REMINDER_INTERVAL_MS,
        nextDueAt: new Date(now.getTime() + RECRUITMENT_REMINDER_INTERVAL_MS),
        metadata: { guildId },
      });
      await runFetchTelemetryBatch("recruitment_reminder_cycle", async () => {
        try {
          await processRecruitmentCooldownReminders(client, guildId);
          await markPollJobSucceeded({
            jobKey: BOT_POLL_STATUS_JOB_KEYS.recruitmentCooldownReminders,
            displayName: BOT_POLL_STATUS_DISPLAY_NAMES.recruitmentCooldownReminders,
            intervalMs: RECRUITMENT_REMINDER_INTERVAL_MS,
            nextDueAt: new Date(now.getTime() + RECRUITMENT_REMINDER_INTERVAL_MS),
            metadata: { guildId },
          });
        } catch (err) {
          console.error(`[recruitment] reminder loop failed: ${formatError(err)}`);
          await markPollJobFailed({
            jobKey: BOT_POLL_STATUS_JOB_KEYS.recruitmentCooldownReminders,
            displayName: BOT_POLL_STATUS_DISPLAY_NAMES.recruitmentCooldownReminders,
            error: err,
            intervalMs: RECRUITMENT_REMINDER_INTERVAL_MS,
            nextDueAt: new Date(now.getTime() + RECRUITMENT_REMINDER_INTERVAL_MS),
            metadata: { guildId },
          });
        }
      });
    };

    startupPhase = "recruitment_reminders";
    await markStartupPhase(startupPhase, { pollingMode });
    await runtimeLifecycle.run(runRecruitmentReminders);
    runtimeLifecycle.setInterval(() => {
      runtimeLifecycle.run(runRecruitmentReminders).catch((err) => {
        console.error(`[recruitment] reminder interval failed: ${formatError(err)}`);
      });
    }, RECRUITMENT_REMINDER_INTERVAL_MS);
    console.log("Recruitment reminder loop enabled (every 60 minute(s)).");

    const runRecruitmentRuleReminders = async () => {
      const now = new Date();
      await markPollJobStarted({
        jobKey: BOT_POLL_STATUS_JOB_KEYS.recruitmentRuleReminders,
        displayName: BOT_POLL_STATUS_DISPLAY_NAMES.recruitmentRuleReminders,
        intervalMs: RECRUITMENT_RULE_REMINDER_INTERVAL_MS,
        nextDueAt: new Date(now.getTime() + RECRUITMENT_RULE_REMINDER_INTERVAL_MS),
      });
      await runFetchTelemetryBatch("recruitment_rule_reminder_cycle", async () => {
        try {
          const counts = await processDueRecruitmentReminders({
            client,
            now,
          });
          console.log(
            `[recruitment-reminder] evaluated=${counts.evaluated} sent=${counts.sent} failed=${counts.failed}`,
          );
          await markPollJobSucceeded({
            jobKey: BOT_POLL_STATUS_JOB_KEYS.recruitmentRuleReminders,
            displayName: BOT_POLL_STATUS_DISPLAY_NAMES.recruitmentRuleReminders,
            intervalMs: RECRUITMENT_RULE_REMINDER_INTERVAL_MS,
            nextDueAt: new Date(now.getTime() + RECRUITMENT_RULE_REMINDER_INTERVAL_MS),
            metadata: {
              evaluated: counts.evaluated,
              sent: counts.sent,
              failed: counts.failed,
            },
          });
        } catch (err) {
          console.error(`[recruitment-reminder] loop failed: ${formatError(err)}`);
          await markPollJobFailed({
            jobKey: BOT_POLL_STATUS_JOB_KEYS.recruitmentRuleReminders,
            displayName: BOT_POLL_STATUS_DISPLAY_NAMES.recruitmentRuleReminders,
            error: err,
            intervalMs: RECRUITMENT_RULE_REMINDER_INTERVAL_MS,
            nextDueAt: new Date(now.getTime() + RECRUITMENT_RULE_REMINDER_INTERVAL_MS),
          });
        }
      });
    };

    await runtimeLifecycle.run(runRecruitmentRuleReminders);
    runtimeLifecycle.setInterval(() => {
      runtimeLifecycle.run(runRecruitmentRuleReminders).catch((err) => {
        console.error(`[recruitment-reminder] interval failed: ${formatError(err)}`);
      });
    }, RECRUITMENT_RULE_REMINDER_INTERVAL_MS);
    console.log("Recruitment rule reminder loop enabled (every 1 minute).");

    const runDefermentReminders = async () => {
      const now = new Date();
      await markPollJobStarted({
        jobKey: BOT_POLL_STATUS_JOB_KEYS.defermentReminders,
        displayName: BOT_POLL_STATUS_DISPLAY_NAMES.defermentReminders,
        intervalMs: DEFERMENT_REMINDER_INTERVAL_MS,
        nextDueAt: new Date(now.getTime() + DEFERMENT_REMINDER_INTERVAL_MS),
        metadata: { guildId },
      });
      await runFetchTelemetryBatch("deferment_reminder_cycle", async () => {
        try {
          await processWeightInputDefermentStages(client, guildId);
          await markPollJobSucceeded({
            jobKey: BOT_POLL_STATUS_JOB_KEYS.defermentReminders,
            displayName: BOT_POLL_STATUS_DISPLAY_NAMES.defermentReminders,
            intervalMs: DEFERMENT_REMINDER_INTERVAL_MS,
            nextDueAt: new Date(now.getTime() + DEFERMENT_REMINDER_INTERVAL_MS),
            metadata: { guildId },
          });
        } catch (err) {
          console.error(`[defer] reminder loop failed: ${formatError(err)}`);
          await markPollJobFailed({
            jobKey: BOT_POLL_STATUS_JOB_KEYS.defermentReminders,
            displayName: BOT_POLL_STATUS_DISPLAY_NAMES.defermentReminders,
            error: err,
            intervalMs: DEFERMENT_REMINDER_INTERVAL_MS,
            nextDueAt: new Date(now.getTime() + DEFERMENT_REMINDER_INTERVAL_MS),
            metadata: { guildId },
          });
        }
      });
    };

    startupPhase = "deferment_reminders";
    await markStartupPhase(startupPhase, { pollingMode });
    await runtimeLifecycle.run(runDefermentReminders);
    runtimeLifecycle.setInterval(() => {
      runtimeLifecycle.run(runDefermentReminders).catch((err) => {
        console.error(`[defer] reminder interval failed: ${formatError(err)}`);
      });
    }, DEFERMENT_REMINDER_INTERVAL_MS);
    console.log("Deferment reminder loop enabled (every 60 minute(s)).");

    const runTrackedMessageSweep = async () => {
      const now = new Date();
      await markPollJobStarted({
        jobKey: BOT_POLL_STATUS_JOB_KEYS.trackedMessageSweep,
        displayName: BOT_POLL_STATUS_DISPLAY_NAMES.trackedMessageSweep,
        intervalMs: TRACKED_MESSAGE_SWEEP_INTERVAL_MS,
        nextDueAt: new Date(now.getTime() + TRACKED_MESSAGE_SWEEP_INTERVAL_MS),
      });
      let sweepError: unknown = null;
      let heatmaprefStatus: string | null = null;
      let heatmaprefRows = 0;
      let heatmaprefQualifying = 0;
      let heatmaprefExcluded = 0;
      try {
        await trackedMessageService.processDueExpirations();
        await trackedMessageService.processDueSyncReminders(client);
      } catch (err) {
        sweepError = err;
        console.error(`[tracked-messages] sweep failed: ${formatError(err)}`);
      }
      try {
        await syncAllSpunAnnouncementService.reconcileDue(client, now);
      } catch (err) {
        sweepError ??= err;
        console.error(`[sync-all-spun] recovery failed: ${formatError(err)}`);
      }
      try {
        await markPollJobStarted({
          jobKey: BOT_POLL_STATUS_JOB_KEYS.heatmaprefRebuildCycle,
          displayName: BOT_POLL_STATUS_DISPLAY_NAMES.heatmaprefRebuildCycle,
          intervalMs: TRACKED_MESSAGE_SWEEP_INTERVAL_MS,
          nextDueAt: new Date(now.getTime() + TRACKED_MESSAGE_SWEEP_INTERVAL_MS),
        });
        const guardResult = await pollCycleGuard.run("heatmapref_rebuild_cycle", async () => {
          const result = await heatMapRefRebuildService.runScheduledRebuildCycle({
            client,
            guildId,
            pollingMode: activePollingEnabled ? "active" : "mirror",
            now,
          });
          heatmaprefStatus = result.status;
          heatmaprefRows = result.rowCount;
          heatmaprefQualifying = result.qualifyingRosterCount;
          heatmaprefExcluded = result.excludedRosterCount;
          if (result.status !== "skipped") {
            console.log(
              `[heatmapref] status=${result.status} cycle=${result.cycleKey ?? "none"} fwa_clans=${result.trackedClanCount} rosters=${result.sourceRosterCount} qualifying=${result.qualifyingRosterCount} excluded=${result.excludedRosterCount} rows=${result.rowCount} alerted=${result.alertSent}`,
            );
          } else if (result.evaluationPerformed) {
            const boundedSummary = (result.summaryLines ?? []).slice(0, 8).join(" | ");
            console.warn(
              `[heatmapref] evaluation=blocked cycle=${result.cycleKey ?? "none"} reason_code=${result.blockReasonCode ?? "unknown"} reason=${result.reason ?? "none"} summary=${boundedSummary}`,
            );
          }
          if (result.status === "failed") {
            await markPollJobFailed({
              jobKey: BOT_POLL_STATUS_JOB_KEYS.heatmaprefRebuildCycle,
              displayName: BOT_POLL_STATUS_DISPLAY_NAMES.heatmaprefRebuildCycle,
              error: new Error(result.reason ?? "Heatmapref rebuild failed"),
              intervalMs: TRACKED_MESSAGE_SWEEP_INTERVAL_MS,
              nextDueAt: new Date(now.getTime() + TRACKED_MESSAGE_SWEEP_INTERVAL_MS),
              metadata: {
                status: result.status,
                cycleKey: result.cycleKey,
                rows: result.rowCount,
                qualifying: result.qualifyingRosterCount,
                excluded: result.excludedRosterCount,
                alerted: result.alertSent,
              },
            });
          } else if (result.status === "skipped") {
            await markPollJobSkipped({
              jobKey: BOT_POLL_STATUS_JOB_KEYS.heatmaprefRebuildCycle,
              displayName: BOT_POLL_STATUS_DISPLAY_NAMES.heatmaprefRebuildCycle,
              intervalMs: TRACKED_MESSAGE_SWEEP_INTERVAL_MS,
              nextDueAt: new Date(now.getTime() + TRACKED_MESSAGE_SWEEP_INTERVAL_MS),
              metadata: {
                status: result.status,
                reason: result.reason,
                cycleKey: result.cycleKey,
                evaluationPerformed: result.evaluationPerformed ?? false,
                blockReasonCode: result.blockReasonCode ?? null,
                summary: (result.summaryLines ?? []).slice(0, 8).join(" | "),
              },
            });
          } else {
            await markPollJobSucceeded({
              jobKey: BOT_POLL_STATUS_JOB_KEYS.heatmaprefRebuildCycle,
              displayName: BOT_POLL_STATUS_DISPLAY_NAMES.heatmaprefRebuildCycle,
              intervalMs: TRACKED_MESSAGE_SWEEP_INTERVAL_MS,
              nextDueAt: new Date(now.getTime() + TRACKED_MESSAGE_SWEEP_INTERVAL_MS),
              metadata: {
                status: result.status,
                cycleKey: result.cycleKey,
                rows: result.rowCount,
                qualifying: result.qualifyingRosterCount,
                excluded: result.excludedRosterCount,
                alerted: result.alertSent,
              },
            });
          }
        });
        if (!guardResult.ran) {
          heatmaprefStatus = "skipped";
          await markPollJobSkipped({
            jobKey: BOT_POLL_STATUS_JOB_KEYS.heatmaprefRebuildCycle,
            displayName: BOT_POLL_STATUS_DISPLAY_NAMES.heatmaprefRebuildCycle,
            intervalMs: TRACKED_MESSAGE_SWEEP_INTERVAL_MS,
            nextDueAt: new Date(now.getTime() + TRACKED_MESSAGE_SWEEP_INTERVAL_MS),
            metadata: {
              status: "skipped",
              reason: "in_flight",
            },
          });
        }
      } catch (err) {
        sweepError ??= err;
        console.error(`[tracked-messages] heatmapref failed: ${formatError(err)}`);
      }
      // Deliberately not awaited: an evaluation must not hold up the sweep or the legacy rebuild.
      void runtimeLifecycle
        .run(() =>
          pollCycleGuard.run("heatmapref_native_regen", () =>
            nativeHeatMapRefRegeneration.runTick({ guildId, pollingMode: activePollingEnabled ? "active" : "mirror" }),
          ),
        )
        .catch((err) => {
          console.error(`[heatmapref-native] tick_failed error=${formatError(err)}`);
        });
      if (sweepError) {
        await markPollJobFailed({
          jobKey: BOT_POLL_STATUS_JOB_KEYS.trackedMessageSweep,
          displayName: BOT_POLL_STATUS_DISPLAY_NAMES.trackedMessageSweep,
          error: sweepError,
          intervalMs: TRACKED_MESSAGE_SWEEP_INTERVAL_MS,
          nextDueAt: new Date(now.getTime() + TRACKED_MESSAGE_SWEEP_INTERVAL_MS),
          metadata: {
            heatmaprefStatus,
            heatmaprefRows,
            heatmaprefQualifying,
            heatmaprefExcluded,
          },
        });
      } else {
        await markPollJobSucceeded({
          jobKey: BOT_POLL_STATUS_JOB_KEYS.trackedMessageSweep,
          displayName: BOT_POLL_STATUS_DISPLAY_NAMES.trackedMessageSweep,
          intervalMs: TRACKED_MESSAGE_SWEEP_INTERVAL_MS,
          nextDueAt: new Date(now.getTime() + TRACKED_MESSAGE_SWEEP_INTERVAL_MS),
          metadata: {
            heatmaprefStatus,
            heatmaprefRows,
            heatmaprefQualifying,
            heatmaprefExcluded,
          },
        });
      }
    };

    startupPhase = "tracked_message_sweep";
    await markStartupPhase(startupPhase, { pollingMode });
    await runtimeLifecycle.run(runTrackedMessageSweep);
    runtimeLifecycle.setInterval(() => {
      runtimeLifecycle.run(runTrackedMessageSweep).catch((err) => {
        console.error(`[tracked-messages] interval failed: ${formatError(err)}`);
      });
    }, TRACKED_MESSAGE_SWEEP_INTERVAL_MS);
    console.log("Tracked message sweep enabled (every 1 minute).");

    const warEventPollMs = resolveWarEventPollIntervalMsFromEnv(process.env);
    const warEventPollMinutes = Math.round(warEventPollMs / 60_000);

    const runWarEventPoll = async (scheduledAtMs: number = Date.now()) => {
      const nextDueAt = new Date(scheduledAtMs + warEventPollMs);
      const currentWarSnapshotCycleContext: CurrentWarSnapshotCycleContext = {
        currentWarSnapshotByClanTag: new Map(),
      };
      const cwlFetchCycleCache = new CwlFetchCycleCache(cocService);
      await markPollJobStarted({
        jobKey: BOT_POLL_STATUS_JOB_KEYS.warEventPollCycle,
        displayName: BOT_POLL_STATUS_DISPLAY_NAMES.warEventPollCycle,
        intervalMs: warEventPollMs,
        nextDueAt,
        metadata: {
          mode: activePollingEnabled ? "active" : "mirror",
        },
      });
      let pollError: unknown = null;
      let skippedReason: string | null = null;
      let guardRan = false;
      let playerRequests: TodoLiveFetchStats | null = null;
      await runWithCoCQueueContext(
        {
          priority: "background",
          source: "war_event_poll_cycle",
          scheduledAtMs,
          nextScheduledAtMs: scheduledAtMs + warEventPollMs,
        },
        async () => {
          const guardResult = await runWithAcceptedMemoryWorkload(
            (execute) => pollCycleGuard.run("war_event_poll_cycle", execute),
            "war_event_poll_cycle",
            memoryAttributionService,
            async () => {
            const queueStatus = cocRequestQueueService.getStatus();
            if (queueStatus.degraded) {
              console.warn(
                `[poll-cycle] event=degraded_mode job=war_event_poll_cycle spacing_ms=${queueStatus.spacingMs} penalty_ms=${queueStatus.penaltyMs} queue_depth=${queueStatus.queueDepth} interactive_depth=${queueStatus.interactiveQueueDepth} background_depth=${queueStatus.backgroundQueueDepth} in_flight=${queueStatus.inFlight}`,
              );
            }
            await runFetchTelemetryBatch("war_event_poll_cycle", async () => {
              const recordCycleFailure = (stage: string, err: unknown): void => {
                if (!pollError) {
                  pollError = err;
                }
                console.error(
                  `[war-events] event=war_event_poll_cycle stage=${stage} failed error=${formatError(err)}`,
                );
              };

              try {
                await rolloverCwlTrackedClanRegistryForSeason({
                  season: resolveCurrentCwlSeasonKey(scheduledAtMs),
                  nowMs: scheduledAtMs,
                });
              } catch (err) {
                if (isCoCQueueSkippedError(err)) {
                  console.warn(`[war-events] poll_skipped reason=${err.message}`);
                  skippedReason = err.message;
                } else {
                  recordCycleFailure("cwl_registry_rollover", err);
                }
              }

              try {
                await warEventLogService.poll({
                  sendBattleDaySwapReminders: true,
                  currentWarSnapshotCycleContext,
                });
              } catch (err) {
                if (isCoCQueueSkippedError(err)) {
                  console.warn(`[war-events] poll_skipped reason=${err.message}`);
                  skippedReason = skippedReason ?? err.message;
                } else {
                  recordCycleFailure("war_event_poll", err);
                }
              }

              const unsuccessfulWarFetches = [
                ...(currentWarSnapshotCycleContext.unsuccessfulFetchByClanTag?.values() ?? []),
              ];
              const deferredWarFetches = unsuccessfulWarFetches.filter(
                (fetch) => fetch.observation.kind === "deferred",
              ).length;
              const failedWarFetches = unsuccessfulWarFetches.length - deferredWarFetches;
              if (failedWarFetches > 0) {
                recordCycleFailure(
                  "current_war_fetch",
                  new Error(
                    `partial: war_requests_failed=${failedWarFetches} attempted=${currentWarSnapshotCycleContext.currentWarSnapshotByClanTag.size}`,
                  ),
                );
              }
              if (deferredWarFetches > 0) {
                skippedReason = skippedReason ?? `war_requests_deferred=${deferredWarFetches}`;
              }

              try {
                await warEventLogService.refreshBattleDayPosts();
              } catch (err) {
                if (isCoCQueueSkippedError(err)) {
                  console.warn(`[war-events] poll_skipped reason=${err.message}`);
                  skippedReason = skippedReason ?? err.message;
                } else {
                  recordCycleFailure("war_battle_day_posts", err);
                }
              }

              try {
                await refreshAllTrackedWarMailPosts(client);
              } catch (err) {
                if (isCoCQueueSkippedError(err)) {
                  console.warn(`[war-events] poll_skipped reason=${err.message}`);
                  skippedReason = skippedReason ?? err.message;
                } else {
                  recordCycleFailure("war_mail_posts", err);
                }
              }

              let cwlStateRefreshSucceeded = false;
              try {
                await cwlStateService.refreshTrackedCwlState({
                  cocService,
                  cwlFetchCycleCache,
                });
                cwlStateRefreshSucceeded = true;
              } catch (err) {
                recordCycleFailure("cwl_state_refresh", err);
              }

              if (cwlStateRefreshSucceeded) {
                try {
                  await warEventLogService.sendCwlBaseSwapBattleDayReminders();
                } catch (err) {
                  recordCycleFailure("cwl_base_swap_battle_day_reminders", err);
                }
              }

              try {
                const todoRefresh =
                  await todoSnapshotService.refreshActivatedTodoLinkedPlayerSnapshots({
                    cadence: "tracked",
                    cocService,
                    nowMs: scheduledAtMs,
                    cwlFetchCycleCache,
                    preloadedCurrentWarSnapshotsByClanTag:
                      currentWarSnapshotCycleContext.currentWarSnapshotByClanTag,
                  });
                playerRequests = todoRefresh.liveFetch ?? null;
                if (playerRequests && playerRequests.failed > 0) {
                  recordCycleFailure(
                    "todo_snapshot_refresh",
                    new Error(
                      `partial: player_requests_failed=${playerRequests.failed} attempted=${playerRequests.attempted}`,
                    ),
                  );
                }
                if (playerRequests && playerRequests.deferred > 0) {
                  skippedReason =
                    skippedReason ?? `player_requests_deferred=${playerRequests.deferred}`;
                }
              } catch (err) {
                recordCycleFailure("todo_snapshot_refresh", err);
              }

              const cwlFetchStats = cwlFetchCycleCache.getStats();
              console.info(
                `[cwl-fetch-cycle] event=war_event_poll_cycle group_hit_count=${cwlFetchStats.groupHitCount} group_miss_count=${cwlFetchStats.groupMissCount} war_hit_count=${cwlFetchStats.warHitCount} war_miss_count=${cwlFetchStats.warMissCount} cached_group_count=${cwlFetchStats.cachedGroupCount} cached_war_count=${cwlFetchStats.cachedWarCount}`,
              );
            });
            },
          );
          guardRan = guardResult.ran;
        },
      );
      if (!guardRan) {
        skippedReason = skippedReason ?? "in_flight";
        await markPollJobSkipped({
          jobKey: BOT_POLL_STATUS_JOB_KEYS.warEventPollCycle,
          displayName: BOT_POLL_STATUS_DISPLAY_NAMES.warEventPollCycle,
          intervalMs: warEventPollMs,
          nextDueAt,
          metadata: {
            mode: activePollingEnabled ? "active" : "mirror",
            skippedReason,
          },
        });
        return;
      }

      if (pollError) {
        await markPollJobFailed({
          jobKey: BOT_POLL_STATUS_JOB_KEYS.warEventPollCycle,
          displayName: BOT_POLL_STATUS_DISPLAY_NAMES.warEventPollCycle,
          error: pollError,
          intervalMs: warEventPollMs,
          nextDueAt,
          metadata: {
            mode: activePollingEnabled ? "active" : "mirror",
            playerRequests,
          },
        });
        return;
      }

      if (skippedReason) {
        await markPollJobSkipped({
          jobKey: BOT_POLL_STATUS_JOB_KEYS.warEventPollCycle,
          displayName: BOT_POLL_STATUS_DISPLAY_NAMES.warEventPollCycle,
          intervalMs: warEventPollMs,
          nextDueAt,
          metadata: {
            mode: activePollingEnabled ? "active" : "mirror",
            skippedReason,
            playerRequests,
          },
        });
        return;
      }

      await markPollJobSucceeded({
        jobKey: BOT_POLL_STATUS_JOB_KEYS.warEventPollCycle,
        displayName: BOT_POLL_STATUS_DISPLAY_NAMES.warEventPollCycle,
        intervalMs: warEventPollMs,
        nextDueAt,
        metadata: {
          mode: activePollingEnabled ? "active" : "mirror",
        },
      });
    };

    if (activePollingEnabled) {
      startupPhase = "war_event_poll";
      await markStartupPhase(startupPhase, { pollingMode });
      setNextNotifyRefreshAtMs(Date.now() + warEventPollMs);
      setNextWarMailRefreshAtMs(Date.now() + warEventPollMs);
      const startWarEventPoll = (trigger: "startup" | "interval") => {
        runtimeLifecycle.run(() => runWarEventPoll(Date.now())).catch((err) => {
          if (isCoCQueueSkippedError(err)) {
            console.warn(`[war-events] poll_skipped reason=${err.message}`);
            return;
          }
          console.error(`[war-events] poll ${trigger} failed: ${formatError(err)}`);
        });
      };
      // Not awaited: later schedulers read persisted state and must not wait on collection.
      // pollCycleGuard keeps the first interval tick from overlapping a still-running first poll.
      startWarEventPoll("startup");
      runtimeLifecycle.setInterval(() => {
        setNextNotifyRefreshAtMs(Date.now() + warEventPollMs);
        setNextWarMailRefreshAtMs(Date.now() + warEventPollMs);
        startWarEventPoll("interval");
      }, warEventPollMs);
      console.log(
        `War event poll + refresh loop enabled (every ${warEventPollMinutes} minute(s)).`
      );

      const fwaWeightAlertDeliveryService =
        runtimeEnvironment === "staging" ? null : new FwaWeightAlertDeliveryService();
      const fwaFeedScheduler = new FwaFeedSchedulerService({
        onFreshClansCatalogSync: fwaWeightAlertDeliveryService
          ? ({ now }) =>
              fwaWeightAlertDeliveryService.evaluateAndDeliver({
                client,
                now,
                pollingMode,
                runtimeEnvironment,
              }).then(() => undefined)
          : undefined,
      });
      startupPhase = "fwa_feed_scheduler";
      await markStartupPhase(startupPhase, { pollingMode });
      await markPollJobStarted({
        jobKey: BOT_POLL_STATUS_JOB_KEYS.fwaFeedScheduler,
        displayName: BOT_POLL_STATUS_DISPLAY_NAMES.fwaFeedScheduler,
        intervalMs: null,
        metadata: {
          started: true,
        },
      });
      try {
        fwaFeedScheduler.start();
        await markPollJobSucceeded({
          jobKey: BOT_POLL_STATUS_JOB_KEYS.fwaFeedScheduler,
          displayName: BOT_POLL_STATUS_DISPLAY_NAMES.fwaFeedScheduler,
          intervalMs: null,
          metadata: {
            started: true,
          },
        });
      } catch (err) {
        await markPollJobFailed({
          jobKey: BOT_POLL_STATUS_JOB_KEYS.fwaFeedScheduler,
          displayName: BOT_POLL_STATUS_DISPLAY_NAMES.fwaFeedScheduler,
          error: err,
          intervalMs: null,
          metadata: {
            started: true,
          },
        });
      }
      console.log("FWA feed scheduler loops initialized.");

      if (runtimeEnvironment !== "staging") {
        const fwaMatchChecklistAutoPostScheduler = new FwaMatchChecklistAutoPostSchedulerService(client);
        startupPhase = "fwa_match_checklist_auto_post_scheduler";
        await markStartupPhase(startupPhase, { pollingMode });
        await markPollJobStarted({
          jobKey: BOT_POLL_STATUS_JOB_KEYS.fwaMatchChecklistAutoPostScheduler,
          displayName: BOT_POLL_STATUS_DISPLAY_NAMES.fwaMatchChecklistAutoPostScheduler,
          intervalMs: DEFAULT_FWA_MATCH_CHECKLIST_AUTO_POST_INTERVAL_MS,
          nextDueAt: new Date(Date.now() + DEFAULT_FWA_MATCH_CHECKLIST_AUTO_POST_INTERVAL_MS),
          metadata: {
            started: true,
          },
        });
        try {
          const startResult = fwaMatchChecklistAutoPostScheduler.start();
          if (startResult.started) {
            await markPollJobSucceeded({
              jobKey: BOT_POLL_STATUS_JOB_KEYS.fwaMatchChecklistAutoPostScheduler,
              displayName: BOT_POLL_STATUS_DISPLAY_NAMES.fwaMatchChecklistAutoPostScheduler,
              intervalMs: DEFAULT_FWA_MATCH_CHECKLIST_AUTO_POST_INTERVAL_MS,
              nextDueAt: new Date(Date.now() + DEFAULT_FWA_MATCH_CHECKLIST_AUTO_POST_INTERVAL_MS),
              metadata: {
                started: true,
              },
            });
            console.log("FWA match checklist auto-post scheduler loop initialized.");
          } else {
            await markPollJobSkipped({
              jobKey: BOT_POLL_STATUS_JOB_KEYS.fwaMatchChecklistAutoPostScheduler,
              displayName: BOT_POLL_STATUS_DISPLAY_NAMES.fwaMatchChecklistAutoPostScheduler,
              intervalMs: DEFAULT_FWA_MATCH_CHECKLIST_AUTO_POST_INTERVAL_MS,
              nextDueAt: new Date(Date.now() + DEFAULT_FWA_MATCH_CHECKLIST_AUTO_POST_INTERVAL_MS),
              metadata: {
                started: false,
                reason: startResult.reason,
              },
            });
            dozzleLog.info(
              `[polling-mode] event=poller_skipped job=fwa_match_checklist_auto_post_scheduler mode=${startResult.reason}`,
            );
          }
        } catch (err) {
          await markPollJobFailed({
            jobKey: BOT_POLL_STATUS_JOB_KEYS.fwaMatchChecklistAutoPostScheduler,
            displayName: BOT_POLL_STATUS_DISPLAY_NAMES.fwaMatchChecklistAutoPostScheduler,
            error: err,
            intervalMs: DEFAULT_FWA_MATCH_CHECKLIST_AUTO_POST_INTERVAL_MS,
            nextDueAt: new Date(Date.now() + DEFAULT_FWA_MATCH_CHECKLIST_AUTO_POST_INTERVAL_MS),
            metadata: {
              started: true,
            },
          });
          throw err;
        }

        const layoutAlertScheduler = new LayoutAlertSchedulerService(client);
        startupPhase = "layout_alert_scheduler";
        await markStartupPhase(startupPhase, { pollingMode });
        await markPollJobStarted({
          jobKey: BOT_POLL_STATUS_JOB_KEYS.layoutAlertScheduler,
          displayName: BOT_POLL_STATUS_DISPLAY_NAMES.layoutAlertScheduler,
          intervalMs: DEFAULT_LAYOUT_ALERT_SCHEDULER_INTERVAL_MS,
          nextDueAt: new Date(Date.now() + DEFAULT_LAYOUT_ALERT_SCHEDULER_INTERVAL_MS),
          metadata: { started: true },
        });
        try {
          const startResult = layoutAlertScheduler.start();
          if (startResult.started) {
            await markPollJobSucceeded({
              jobKey: BOT_POLL_STATUS_JOB_KEYS.layoutAlertScheduler,
              displayName: BOT_POLL_STATUS_DISPLAY_NAMES.layoutAlertScheduler,
              intervalMs: DEFAULT_LAYOUT_ALERT_SCHEDULER_INTERVAL_MS,
              nextDueAt: new Date(Date.now() + DEFAULT_LAYOUT_ALERT_SCHEDULER_INTERVAL_MS),
              metadata: { started: true },
            });
          } else {
            await markPollJobSkipped({
              jobKey: BOT_POLL_STATUS_JOB_KEYS.layoutAlertScheduler,
              displayName: BOT_POLL_STATUS_DISPLAY_NAMES.layoutAlertScheduler,
              intervalMs: DEFAULT_LAYOUT_ALERT_SCHEDULER_INTERVAL_MS,
              nextDueAt: new Date(Date.now() + DEFAULT_LAYOUT_ALERT_SCHEDULER_INTERVAL_MS),
              metadata: { started: false, reason: startResult.reason },
            });
          }
        } catch (err) {
          await markPollJobFailed({
            jobKey: BOT_POLL_STATUS_JOB_KEYS.layoutAlertScheduler,
            displayName: BOT_POLL_STATUS_DISPLAY_NAMES.layoutAlertScheduler,
            error: err,
            intervalMs: DEFAULT_LAYOUT_ALERT_SCHEDULER_INTERVAL_MS,
            nextDueAt: new Date(Date.now() + DEFAULT_LAYOUT_ALERT_SCHEDULER_INTERVAL_MS),
            metadata: { started: true },
          });
          throw err;
        }

        const rosterLifecycleScheduler = new RosterLifecycleSchedulerService(client);
        startupPhase = "roster_lifecycle_scheduler";
        await markStartupPhase(startupPhase, { pollingMode });
        await markPollJobStarted({
          jobKey: BOT_POLL_STATUS_JOB_KEYS.rosterLifecycleScheduler,
          displayName: BOT_POLL_STATUS_DISPLAY_NAMES.rosterLifecycleScheduler,
          intervalMs: DEFAULT_ROSTER_LIFECYCLE_SCHEDULER_INTERVAL_MS,
          nextDueAt: new Date(Date.now() + DEFAULT_ROSTER_LIFECYCLE_SCHEDULER_INTERVAL_MS),
          metadata: { started: true, runtime: runtimeEnvironment },
        });
        try {
          const startResult = rosterLifecycleScheduler.start();
          if (startResult.started) {
            await markPollJobSucceeded({
              jobKey: BOT_POLL_STATUS_JOB_KEYS.rosterLifecycleScheduler,
              displayName: BOT_POLL_STATUS_DISPLAY_NAMES.rosterLifecycleScheduler,
              intervalMs: DEFAULT_ROSTER_LIFECYCLE_SCHEDULER_INTERVAL_MS,
              nextDueAt: new Date(Date.now() + DEFAULT_ROSTER_LIFECYCLE_SCHEDULER_INTERVAL_MS),
              metadata: { started: true, runtime: runtimeEnvironment },
            });
          } else {
            await markPollJobSkipped({
              jobKey: BOT_POLL_STATUS_JOB_KEYS.rosterLifecycleScheduler,
              displayName: BOT_POLL_STATUS_DISPLAY_NAMES.rosterLifecycleScheduler,
              intervalMs: DEFAULT_ROSTER_LIFECYCLE_SCHEDULER_INTERVAL_MS,
              nextDueAt: new Date(Date.now() + DEFAULT_ROSTER_LIFECYCLE_SCHEDULER_INTERVAL_MS),
              metadata: { started: false, reason: startResult.reason, runtime: runtimeEnvironment },
            });
          }
        } catch (err) {
          await markPollJobFailed({
            jobKey: BOT_POLL_STATUS_JOB_KEYS.rosterLifecycleScheduler,
            displayName: BOT_POLL_STATUS_DISPLAY_NAMES.rosterLifecycleScheduler,
            error: err,
            intervalMs: DEFAULT_ROSTER_LIFECYCLE_SCHEDULER_INTERVAL_MS,
            nextDueAt: new Date(Date.now() + DEFAULT_ROSTER_LIFECYCLE_SCHEDULER_INTERVAL_MS),
            metadata: { started: true, runtime: runtimeEnvironment },
          });
          throw err;
        }
      } else {
        await markPollJobDisabled({
          jobKey: BOT_POLL_STATUS_JOB_KEYS.fwaMatchChecklistAutoPostScheduler,
          displayName: BOT_POLL_STATUS_DISPLAY_NAMES.fwaMatchChecklistAutoPostScheduler,
          intervalMs: DEFAULT_FWA_MATCH_CHECKLIST_AUTO_POST_INTERVAL_MS,
          metadata: { reason: "staging" },
        });
        dozzleLog.info(
          "[polling-mode] event=poller_skipped job=fwa_match_checklist_auto_post_scheduler mode=staging",
        );
        await markPollJobDisabled({
          jobKey: BOT_POLL_STATUS_JOB_KEYS.layoutAlertScheduler,
          displayName: BOT_POLL_STATUS_DISPLAY_NAMES.layoutAlertScheduler,
          intervalMs: DEFAULT_LAYOUT_ALERT_SCHEDULER_INTERVAL_MS,
          metadata: { reason: "staging" },
        });
        await markPollJobDisabled({
          jobKey: BOT_POLL_STATUS_JOB_KEYS.rosterLifecycleScheduler,
          displayName: BOT_POLL_STATUS_DISPLAY_NAMES.rosterLifecycleScheduler,
          intervalMs: DEFAULT_ROSTER_LIFECYCLE_SCHEDULER_INTERVAL_MS,
          metadata: { reason: "staging" },
        });
        dozzleLog.info(
          "[polling-mode] event=poller_skipped job=layout_alert_scheduler mode=staging",
        );
      }

      if (runtimeEnvironment !== "staging") {
        const fwaBaseSwapDmReminderScheduler = new FwaBaseSwapDmReminderSchedulerService(client);
        startupPhase = "fwa_base_swap_dm_reminder_scheduler";
        await markStartupPhase(startupPhase, { pollingMode });
        await markPollJobStarted({
          jobKey: BOT_POLL_STATUS_JOB_KEYS.fwaBaseSwapDmReminderScheduler,
          displayName: BOT_POLL_STATUS_DISPLAY_NAMES.fwaBaseSwapDmReminderScheduler,
          intervalMs: DEFAULT_FWA_BASE_SWAP_DM_REMINDER_INTERVAL_MS,
          nextDueAt: new Date(Date.now() + DEFAULT_FWA_BASE_SWAP_DM_REMINDER_INTERVAL_MS),
          metadata: {
            started: true,
          },
        });
        try {
          const startResult = fwaBaseSwapDmReminderScheduler.start();
          if (startResult.started) {
            await markPollJobSucceeded({
              jobKey: BOT_POLL_STATUS_JOB_KEYS.fwaBaseSwapDmReminderScheduler,
              displayName: BOT_POLL_STATUS_DISPLAY_NAMES.fwaBaseSwapDmReminderScheduler,
              intervalMs: DEFAULT_FWA_BASE_SWAP_DM_REMINDER_INTERVAL_MS,
              nextDueAt: new Date(Date.now() + DEFAULT_FWA_BASE_SWAP_DM_REMINDER_INTERVAL_MS),
              metadata: {
                started: true,
              },
            });
            console.log("FWA base-swap DM reminder scheduler loop initialized.");
          } else {
            await markPollJobSkipped({
              jobKey: BOT_POLL_STATUS_JOB_KEYS.fwaBaseSwapDmReminderScheduler,
              displayName: BOT_POLL_STATUS_DISPLAY_NAMES.fwaBaseSwapDmReminderScheduler,
              intervalMs: DEFAULT_FWA_BASE_SWAP_DM_REMINDER_INTERVAL_MS,
              nextDueAt: new Date(Date.now() + DEFAULT_FWA_BASE_SWAP_DM_REMINDER_INTERVAL_MS),
              metadata: {
                started: false,
                reason: startResult.reason,
              },
            });
          }
        } catch (err) {
          await markPollJobFailed({
            jobKey: BOT_POLL_STATUS_JOB_KEYS.fwaBaseSwapDmReminderScheduler,
            displayName: BOT_POLL_STATUS_DISPLAY_NAMES.fwaBaseSwapDmReminderScheduler,
            error: err,
            intervalMs: DEFAULT_FWA_BASE_SWAP_DM_REMINDER_INTERVAL_MS,
            nextDueAt: new Date(Date.now() + DEFAULT_FWA_BASE_SWAP_DM_REMINDER_INTERVAL_MS),
            metadata: {
              started: true,
            },
          });
          throw err;
        }
      } else {
        await markPollJobDisabled({
          jobKey: BOT_POLL_STATUS_JOB_KEYS.fwaBaseSwapDmReminderScheduler,
          displayName: BOT_POLL_STATUS_DISPLAY_NAMES.fwaBaseSwapDmReminderScheduler,
          intervalMs: DEFAULT_FWA_BASE_SWAP_DM_REMINDER_INTERVAL_MS,
          metadata: { reason: "staging" },
        });
        dozzleLog.info(
          "[polling-mode] event=poller_skipped job=fwa_base_swap_dm_reminder_scheduler mode=staging",
        );
      }
    } else {
      await markPollJobDisabled({
        jobKey: BOT_POLL_STATUS_JOB_KEYS.warEventPollCycle,
        displayName: BOT_POLL_STATUS_DISPLAY_NAMES.warEventPollCycle,
        intervalMs: warEventPollMs,
        metadata: { reason: "mirror" },
      });
      await markPollJobDisabled({
        jobKey: BOT_POLL_STATUS_JOB_KEYS.fwaFeedScheduler,
        displayName: BOT_POLL_STATUS_DISPLAY_NAMES.fwaFeedScheduler,
        metadata: { reason: "mirror" },
      });
      await markPollJobDisabled({
        jobKey: BOT_POLL_STATUS_JOB_KEYS.fwaBaseSwapDmReminderScheduler,
        displayName: BOT_POLL_STATUS_DISPLAY_NAMES.fwaBaseSwapDmReminderScheduler,
        intervalMs: DEFAULT_FWA_BASE_SWAP_DM_REMINDER_INTERVAL_MS,
        metadata: { reason: "mirror" },
      });
      await markPollJobDisabled({
        jobKey: BOT_POLL_STATUS_JOB_KEYS.layoutAlertScheduler,
        displayName: BOT_POLL_STATUS_DISPLAY_NAMES.layoutAlertScheduler,
        intervalMs: DEFAULT_LAYOUT_ALERT_SCHEDULER_INTERVAL_MS,
        metadata: { reason: "mirror" },
      });
      await markPollJobDisabled({
        jobKey: BOT_POLL_STATUS_JOB_KEYS.rosterLifecycleScheduler,
        displayName: BOT_POLL_STATUS_DISPLAY_NAMES.rosterLifecycleScheduler,
        intervalMs: DEFAULT_ROSTER_LIFECYCLE_SCHEDULER_INTERVAL_MS,
        metadata: { reason: "mirror" },
      });
      await markPollJobDisabled({
        jobKey: BOT_POLL_STATUS_JOB_KEYS.fwaMatchChecklistAutoPostScheduler,
        displayName: BOT_POLL_STATUS_DISPLAY_NAMES.fwaMatchChecklistAutoPostScheduler,
        intervalMs: DEFAULT_FWA_MATCH_CHECKLIST_AUTO_POST_INTERVAL_MS,
        metadata: { reason: "mirror" },
      });
      await markPollJobDisabled({
        jobKey: BOT_POLL_STATUS_JOB_KEYS.scheduledSyncPostScheduler,
        displayName: BOT_POLL_STATUS_DISPLAY_NAMES.scheduledSyncPostScheduler,
        intervalMs: DEFAULT_SCHEDULED_SYNC_POST_INTERVAL_MS,
        metadata: { reason: "mirror" },
      });
      console.log(
        "[polling-mode] event=poller_skipped job=war_event_poll_cycle mode=mirror",
      );
      console.log(
        "[polling-mode] event=poller_skipped job=fwa_feed_scheduler mode=mirror",
      );
      console.log(
        "[polling-mode] event=poller_skipped job=fwa_base_swap_dm_reminder_scheduler mode=mirror",
      );
      console.log(
        "[polling-mode] event=poller_skipped job=fwa_match_checklist_auto_post_scheduler mode=mirror",
      );
      console.log(
        "[polling-mode] event=poller_skipped job=roster_lifecycle_scheduler mode=mirror",
      );
      console.log(
        "[polling-mode] event=poller_skipped job=scheduled_sync_post_scheduler mode=mirror",
      );
    }

    if (!activePollingEnabled) {
      startupPhase = "mirror_sync";
      await markStartupPhase(startupPhase, { pollingMode });
      const mirrorSyncIntervalMs = resolveMirrorSyncIntervalMsFromEnv(process.env);
      const mirrorSyncIntervalMinutes = Math.max(
        1,
        Math.trunc(mirrorSyncIntervalMs / 60_000),
      );

      const runMirrorSyncCycle = async (trigger: "startup" | "scheduled") => {
        const nextDueAt = new Date(Date.now() + mirrorSyncIntervalMs);
        await markPollJobStarted({
          jobKey: BOT_POLL_STATUS_JOB_KEYS.mirrorSyncCycle,
          displayName: BOT_POLL_STATUS_DISPLAY_NAMES.mirrorSyncCycle,
          intervalMs: mirrorSyncIntervalMs,
          nextDueAt,
          metadata: { trigger },
        });
        let cycleError: unknown = null;
        let skippedReason: string | null = null;
        const guardResult = await pollCycleGuard.run(MIRROR_SYNC_POLL_GUARD_KEY, async () => {
          try {
            await mirrorSyncService.syncNow("scheduled");
            await markPollJobSucceeded({
              jobKey: BOT_POLL_STATUS_JOB_KEYS.mirrorSyncCycle,
              displayName: BOT_POLL_STATUS_DISPLAY_NAMES.mirrorSyncCycle,
              intervalMs: mirrorSyncIntervalMs,
              nextDueAt,
              metadata: { trigger },
            });
          } catch (err) {
            cycleError = err;
            console.error(`[mirror-sync] event=${trigger}_failed error=${formatError(err)}`);
          }
        });
        if (!guardResult.ran) {
          skippedReason = "in_flight";
        }
        if (skippedReason) {
          await markPollJobSkipped({
            jobKey: BOT_POLL_STATUS_JOB_KEYS.mirrorSyncCycle,
            displayName: BOT_POLL_STATUS_DISPLAY_NAMES.mirrorSyncCycle,
            intervalMs: mirrorSyncIntervalMs,
            nextDueAt,
            metadata: { trigger, reason: skippedReason },
          });
          return;
        }
        if (cycleError) {
          await markPollJobFailed({
            jobKey: BOT_POLL_STATUS_JOB_KEYS.mirrorSyncCycle,
            displayName: BOT_POLL_STATUS_DISPLAY_NAMES.mirrorSyncCycle,
            error: cycleError,
            intervalMs: mirrorSyncIntervalMs,
            nextDueAt,
            metadata: { trigger },
          });
        }
      };

      await runtimeLifecycle.run(() => runMirrorSyncCycle("startup"));
      runtimeLifecycle.setInterval(() => {
        runtimeLifecycle.run(() => runMirrorSyncCycle("scheduled")).catch((err) => {
          console.error(`[mirror-sync] event=scheduled_failed error=${formatError(err)}`);
        });
      }, mirrorSyncIntervalMs);
      console.log(
        `[mirror-sync] event=scheduler_started interval_minutes=${mirrorSyncIntervalMinutes}`,
      );
    } else {
      startupPhase = "mirror_sync";
      await markStartupPhase(startupPhase, { pollingMode, skipped: true });
      await markPollJobDisabled({
        jobKey: BOT_POLL_STATUS_JOB_KEYS.mirrorSyncCycle,
        displayName: BOT_POLL_STATUS_DISPLAY_NAMES.mirrorSyncCycle,
        metadata: { reason: "active" },
      });
    }

    if (activePollingEnabled) {
      startupPhase = "user_activity_reminder_scheduler";
      await markStartupPhase(startupPhase, { pollingMode });
      const userActivityReminderScheduler = new UserActivityReminderSchedulerService(
        client,
        cocService
      );
      userActivityReminderScheduler.start();
      console.log("User activity reminder scheduler loop initialized.");
      if (startDuskEarningScheduler()) console.log("Dusk earning loop enabled (every 60 minute(s)).");
      // One job finishes admitted Market rewards and removes expired ones; purchase holds do not stop it.
      if (startDuskGrantScheduler({
        shop: createShopGrantHandler(client),
        nickname: createNicknameGrantHandler(client),
        sponsorship: createSponsorshipGrantHandler(client),
      })) console.log("Dusk reward loop enabled (every 60 second(s)).");
      if (startBlacklistMemberTieScheduler(client, cocService)) console.log("Blacklist member-tie loop enabled (every 10 minute(s)).");
      const afterPromotion = async (promotedId: string): Promise<void> => {
        const promoted = client.guilds.cache.get(promotedId);
        if (promoted) await resyncAdditionalGuildCommands(promoted);
        await refreshGuildWelcome(client, promotedId);
      };
      if (startGuildClanWarScheduler(cocService, process.env, afterPromotion)) console.log("Server clan war loop enabled (every 15 minute(s)).");
      if (startWeightLabRewardScheduler(client)) console.log("Weight Lab reward retry loop enabled (every 60 second(s)).");
      if (startReleaseNoteWeeklyScheduler(client)) console.log("Owner-reviewed release note weekly check enabled by explicit day/time/timezone configuration.");

      if (runtimeEnvironment !== "staging") {
        const fwaBasesChecklistReminderScheduler = new FwaBasesChecklistReminderSchedulerService(client);
        startupPhase = "fwa_bases_checklist_reminder_scheduler";
        await markStartupPhase(startupPhase, { pollingMode });
        await markPollJobStarted({
          jobKey: BOT_POLL_STATUS_JOB_KEYS.fwaBasesChecklistReminderScheduler,
          displayName: BOT_POLL_STATUS_DISPLAY_NAMES.fwaBasesChecklistReminderScheduler,
          intervalMs: DEFAULT_FWA_BASES_CHECKLIST_REMINDER_INTERVAL_MS,
          nextDueAt: new Date(Date.now() + DEFAULT_FWA_BASES_CHECKLIST_REMINDER_INTERVAL_MS),
          metadata: {
            started: true,
          },
        });
        const fwaBasesChecklistReminderSchedulerStart =
          fwaBasesChecklistReminderScheduler.start();
        if (fwaBasesChecklistReminderSchedulerStart.started) {
          await markPollJobSucceeded({
            jobKey: BOT_POLL_STATUS_JOB_KEYS.fwaBasesChecklistReminderScheduler,
            displayName: BOT_POLL_STATUS_DISPLAY_NAMES.fwaBasesChecklistReminderScheduler,
            intervalMs: DEFAULT_FWA_BASES_CHECKLIST_REMINDER_INTERVAL_MS,
            nextDueAt: new Date(Date.now() + DEFAULT_FWA_BASES_CHECKLIST_REMINDER_INTERVAL_MS),
            metadata: {
              started: true,
            },
          });
          console.log("FWA bases checklist reminder scheduler loop initialized.");
        } else {
          await markPollJobSkipped({
            jobKey: BOT_POLL_STATUS_JOB_KEYS.fwaBasesChecklistReminderScheduler,
            displayName: BOT_POLL_STATUS_DISPLAY_NAMES.fwaBasesChecklistReminderScheduler,
            intervalMs: DEFAULT_FWA_BASES_CHECKLIST_REMINDER_INTERVAL_MS,
            nextDueAt: new Date(Date.now() + DEFAULT_FWA_BASES_CHECKLIST_REMINDER_INTERVAL_MS),
            metadata: {
              started: false,
              reason: fwaBasesChecklistReminderSchedulerStart.reason,
            },
          });
          dozzleLog.info(
            `[polling-mode] event=poller_skipped job=fwa_bases_checklist_reminder_scheduler mode=${fwaBasesChecklistReminderSchedulerStart.reason}`,
          );
        }
      } else {
        startupPhase = "fwa_bases_checklist_reminder_scheduler";
        await markStartupPhase(startupPhase, { pollingMode, skipped: true });
        await markPollJobDisabled({
          jobKey: BOT_POLL_STATUS_JOB_KEYS.fwaBasesChecklistReminderScheduler,
          displayName: BOT_POLL_STATUS_DISPLAY_NAMES.fwaBasesChecklistReminderScheduler,
          intervalMs: null,
          metadata: { reason: "staging" },
        });
        dozzleLog.info(
          "[polling-mode] event=poller_skipped job=fwa_bases_checklist_reminder_scheduler mode=staging",
        );
      }
    } else {
      startupPhase = "user_activity_reminder_scheduler";
      await markStartupPhase(startupPhase, { pollingMode, skipped: true });
      await markPollJobDisabled({
        jobKey: BOT_POLL_STATUS_JOB_KEYS.userActivityReminderScheduler,
        displayName: BOT_POLL_STATUS_DISPLAY_NAMES.userActivityReminderScheduler,
        intervalMs: null,
        metadata: { reason: "mirror" },
      });
      console.log(
        "[polling-mode] event=poller_skipped job=user_activity_reminder_scheduler mode=mirror",
      );

      startupPhase = "fwa_bases_checklist_reminder_scheduler";
      await markStartupPhase(startupPhase, { pollingMode, skipped: true });
      await markPollJobDisabled({
        jobKey: BOT_POLL_STATUS_JOB_KEYS.fwaBasesChecklistReminderScheduler,
        displayName: BOT_POLL_STATUS_DISPLAY_NAMES.fwaBasesChecklistReminderScheduler,
        intervalMs: null,
        metadata: { reason: "mirror" },
      });
      console.log(
        "[polling-mode] event=poller_skipped job=fwa_bases_checklist_reminder_scheduler mode=mirror",
      );
    }

    // Off in production unless explicitly enabled; only the active runtime writes.
    const ticketsEnabled = activePollingEnabled && isTicketOpeningEnabled(process.env);
    const messageContentIntent = isMessageContentIntentRequested(process.env);
    console.log(`[ticket] event=availability enabled=${ticketsEnabled} message_content_intent=${messageContentIntent}`);
    if (ticketsEnabled && !messageContentIntent) {
      console.warn("[ticket] event=intent_missing Tickets cannot open or close until DISCORD_MESSAGE_CONTENT_INTENT=true.");
    }
    if (ticketsEnabled) {
      ticketLifecycleService.startRecovery(client);
    }

    await markStartupComplete({ pollingMode });
    runtimeLifecycle.markStartupComplete();
    console.log("ClashCookies is online");
    } catch (err) {
      await markStartupFailed(err, { phase: startupPhase });
      console.error(`[startup] ready startup failed at phase=${startupPhase}: ${formatError(err)}`);
      throw err;
    }
  });
};
