import { platformGuildAccess } from "../PlatformGuildAccess";
import { runtimeLifecycle } from "../RuntimeLifecycle";
import {
  isRebuiltSinceReconciliation,
  warStartupReconciliationGate,
} from "../WarStartupReconciliationGate";
import { ReminderDispatchStatus, ReminderTargetClanType, ReminderType } from "@prisma/client";
import { Client } from "discord.js";
import { randomUUID } from "node:crypto";
import { formatError } from "../../helper/formatError";
import { dozzleLog } from "../../helper/dozzleLogger";
import { prisma } from "../../prisma";
import {
  isCoCQueueSkippedError,
} from "../CoCRequestQueueService";
import { runWithCoCQueueContext } from "../CoCQueueContext";
import { resolveCurrentCwlSeasonKey } from "../CwlRegistryService";
import { normalizeClanTag } from "../PlayerLinkService";
import { MaintenanceWindowService } from "../MaintenanceWindowService";
import { reminderDispatchService, type ReminderDispatchService } from "./ReminderDispatchService";
import { deriveState } from "../war-events/core";

const DEFAULT_REMINDER_SCHEDULER_INTERVAL_MS = 60 * 1000;
const DEFAULT_REMINDER_SCHEDULER_CATCH_UP_GRACE_MS = 2 * 60 * 1000;
/** How long a send claim stays exclusive before another cycle may recover it. */
export const REMINDER_DISPATCH_CLAIM_LEASE_MS = 2 * 60 * 1000;
const RETRYABLE_WAR_24H_OFFSET_SECONDS = 24 * 60 * 60;
const RETRYABLE_WAR_24H_RETRY_WINDOW_MS = 15 * 60 * 1000;
const RETRYABLE_WAR_24H_ERROR_MESSAGE = "attack_window_not_active";
const REMINDER_CLAIM_MARKER_PREFIX = "reminder_claim|";
const RETRYABLE_WAR_24H_RETRY_LOCK_PREFIX = `${RETRYABLE_WAR_24H_ERROR_MESSAGE}|retry_lock=`;
const reminderRetryWindowExpiredLogKeys = new Set<string>();

type ReminderSchedulerRow = {
  id: string;
  guildId: string;
  channelId: string;
  type: ReminderType;
  isEnabled: boolean;
  createdAt: Date | null;
  times: Array<{ offsetSeconds: number }>;
  targetClans: Array<{ clanTag: string; clanType: ReminderTargetClanType }>;
};

type ReminderEventContext = {
  clanTag: string;
  clanType: ReminderTargetClanType;
  clanName: string | null;
  eventEndsAt: Date;
  eventIdentity: string;
  eventLabel: string;
};

type ReminderContextBundle = {
  warByClanTag: Map<string, ReminderEventContext>;
  cwlWarByClanTag: Map<string, ReminderEventContext>;
  raidByTargetKey: Map<string, ReminderEventContext>;
  gamesByTargetKey: Map<string, ReminderEventContext>;
  clanNameByTag: Map<string, string | null>;
};

type TimedTargetContextRow = {
  clanTag: string | null;
  clanName: string | null;
  raidClanTag: string | null;
  raidClanName: string | null;
  cwlClanTag: string | null;
  cwlClanName: string | null;
  raidActive: boolean;
  raidEndsAt: Date | null;
  gamesActive: boolean;
  gamesEndsAt: Date | null;
  updatedAt: Date;
};

type ReminderSchedulerCounts = {
  evaluated: number;
  fired: number;
  deduped: number;
  failed: number;
};

type ReminderSchedulerStartResult =
  | { started: true }
  | { started: false; reason: "already_started" };

/** Purpose: evaluate and dispatch due reminder triggers on a bounded interval loop. */
export class ReminderSchedulerService {
  private timer: ReturnType<typeof setInterval> | null = null;
  private inFlight = false;

  /** Purpose: initialize reminder scheduler dependencies with safe defaults. */
  constructor(
    private readonly client: Client,
    private readonly dispatch: ReminderDispatchService = reminderDispatchService,
    private readonly intervalMs: number = DEFAULT_REMINDER_SCHEDULER_INTERVAL_MS,
  ) {}

  /** Purpose: start one immediate cycle and register periodic scheduler runs. */
  start(): ReminderSchedulerStartResult {
    dozzleLog.info(
      `[reminders] scheduler start requested interval_ms=${this.intervalMs} has_timer=${Boolean(this.timer)}`,
    );
    if (this.timer) {
      dozzleLog.debug(
        `[reminders] scheduler start skipped reason=already_started interval_ms=${this.intervalMs}`,
      );
      return { started: false, reason: "already_started" };
    }
    void runtimeLifecycle.run(() => this.runCycle()).catch((err) => {
      dozzleLog.error(`[reminders] scheduler immediate_cycle_failed error=${formatError(err)}`);
    });
    this.timer = runtimeLifecycle.setInterval(() => {
      void runtimeLifecycle.run(() => this.runCycle()).catch((err) => {
        dozzleLog.error(`[reminders] scheduler interval_cycle_failed error=${formatError(err)}`);
      });
    }, this.intervalMs);
    dozzleLog.info(`[reminders] scheduler started interval_ms=${this.intervalMs}`);
    return { started: true };
  }

  /** Purpose: stop periodic reminder scheduling for process shutdown or tests. */
  stop(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = null;
  }

  /** Purpose: run one deduped reminder scheduling pass while guarding against overlap. */
  async runCycle(nowMs: number = Date.now()): Promise<ReminderSchedulerCounts> {
    if (this.inFlight) {
      dozzleLog.debug("[reminders] scheduler skipped reason=in_flight");
      return {
        evaluated: 0,
        fired: 0,
        deduped: 0,
        failed: 0,
      };
    }
    this.inFlight = true;
    try {
      const counts = await runWithCoCQueueContext(
        {
          priority: "background",
          source: "guild_reminder_scheduler",
          scheduledAtMs: nowMs,
          nextScheduledAtMs: nowMs + this.intervalMs,
        },
        () =>
          runReminderSchedulerCycle({
            client: this.client,
            dispatch: this.dispatch,
            nowMs,
            intervalMs: this.intervalMs,
          }),
      );
      dozzleLog.debug(
        `[reminders] scheduler evaluated=${counts.evaluated} fired=${counts.fired} deduped=${counts.deduped} failed=${counts.failed}`,
      );
      return counts;
    } catch (err) {
      if (isCoCQueueSkippedError(err)) {
        dozzleLog.warn(`[reminders] scheduler skipped reason=stale_queue ${err.message}`);
        return {
          evaluated: 0,
          fired: 0,
          deduped: 0,
          failed: 0,
        };
      }
      throw err;
    } finally {
      this.inFlight = false;
    }
  }
}

/** Purpose: expose reminder retry-window log suppression behavior for focused tests. */
export function shouldLogReminderRetryWindowExpiredForTest(logKey: string): boolean {
  if (reminderRetryWindowExpiredLogKeys.has(logKey)) return false;
  reminderRetryWindowExpiredLogKeys.add(logKey);
  return true;
}

/** Purpose: reset reminder retry-window log suppression state for isolated tests. */
export function resetReminderRetryWindowExpiredLogStateForTest(): void {
  reminderRetryWindowExpiredLogKeys.clear();
}

/** Purpose: execute one scheduler cycle for enabled reminders, trigger resolution, dedupe, and dispatch. */
export async function runReminderSchedulerCycle(input: {
  client: Client;
  dispatch: ReminderDispatchService;
  nowMs?: number;
  intervalMs?: number;
}): Promise<ReminderSchedulerCounts> {
  const nowMs = Number.isFinite(input.nowMs) ? Number(input.nowMs) : Date.now();
  const intervalMs = Number.isFinite(input.intervalMs)
    ? Math.max(1, Number(input.intervalMs))
    : DEFAULT_REMINDER_SCHEDULER_INTERVAL_MS;

  const reminders = await prisma.reminder.findMany({
    where: {
      isEnabled: true,
    },
    include: {
      times: {
        select: { offsetSeconds: true },
      },
      targetClans: {
        select: { clanTag: true, clanType: true },
      },
    },
  });

  if (reminders.length <= 0) {
    return { evaluated: 0, fired: 0, deduped: 0, failed: 0 };
  }

  const schedulerRows: ReminderSchedulerRow[] = reminders.map((row) => ({
    id: row.id,
    guildId: row.guildId,
    channelId: row.channelId,
    type: row.type,
    isEnabled: row.isEnabled,
    createdAt: row.createdAt ?? null,
    times: row.times,
    targetClans: row.targetClans,
  }));
  const contextBundle = await resolveReminderContextBundle({
    nowMs,
    reminders: schedulerRows,
  });

  let evaluated = 0;
  let fired = 0;
  let deduped = 0;
  let failed = 0;

  for (const reminder of schedulerRows) {
    if (!platformGuildAccess.allows(reminder.guildId)) continue;
    for (const target of reminder.targetClans) {
      const context = resolveContextForReminderType({
        reminderType: reminder.type,
        target,
        contexts: contextBundle,
      });
      if (!context) {
        dozzleLog.info(
          `[reminders] catchup_skip reason=stale_no_active_event reminder_id=${reminder.id} clan=${target.clanTag} type=${reminder.type}`,
        );
        continue;
      }

      let latestDueOffsetSeconds: number | null = null;
      let latestDueTriggerAtMs = Number.NEGATIVE_INFINITY;
      for (const offset of reminder.times) {
        const offsetSeconds = Math.max(1, Math.trunc(Number(offset.offsetSeconds)));
        evaluated += 1;
        const triggerAtMs = context.eventEndsAt.getTime() - offsetSeconds * 1000;
        if (!Number.isFinite(triggerAtMs)) continue;
        if (triggerAtMs > nowMs) continue;
        const reminderCreatedAtMs = reminder.createdAt?.getTime() ?? null;
        if (Number.isFinite(reminderCreatedAtMs) && triggerAtMs < Number(reminderCreatedAtMs)) {
          continue;
        }
        if (triggerAtMs > latestDueTriggerAtMs) {
          latestDueTriggerAtMs = triggerAtMs;
          latestDueOffsetSeconds = offsetSeconds;
        }
      }

      if (latestDueOffsetSeconds == null) {
        continue;
      }

      const dedupeKey = buildReminderDedupeKey({
        guildId: reminder.guildId,
        reminderId: reminder.id,
        clanTag: context.clanTag,
        clanType: context.clanType,
        eventIdentity: context.eventIdentity,
        offsetSeconds: latestDueOffsetSeconds,
      });
      const retryableWar24hFireLog = await resolveRetryableWar24hFireLog({
        reminder,
        context,
        offsetSeconds: latestDueOffsetSeconds,
        nowMs,
      });

      // Do not enter the 24h retry path once shutdown has begun.
      if (runtimeLifecycle.isShuttingDown()) break;
      if (retryableWar24hFireLog) {
        const retryClaim = await claimRetryableWar24hFireLog({
          fireLog: retryableWar24hFireLog.fireLog,
          dedupeKey,
          nowMs,
        });
        if (!retryClaim.claimed) {
          deduped += 1;
          dozzleLog.info(
            `[reminders] catchup_skip reason=already_fired reminder_id=${reminder.id} clan=${context.clanTag} offset_s=${latestDueOffsetSeconds} identity=${context.eventIdentity} outcome=deduped`,
          );
          continue;
        }
        const claimMarker = retryClaim.claimMarker;

        if (String(context.eventIdentity ?? "").startsWith("CWL:")) {
          dozzleLog.info(
            `[reminders] cwl_retry_claim reminder_id=${reminder.id} clan=${context.clanTag} offset_s=${latestDueOffsetSeconds} identity=${context.eventIdentity} prior_status=${retryableWar24hFireLog.fireLog.dispatchStatus} prior_error=${retryableWar24hFireLog.fireLog.errorMessage ?? ""} due_at=${new Date(retryableWar24hFireLog.dueAtMs).toISOString()} now=${new Date(nowMs).toISOString()} outcome=claimed`,
          );
        }
        dozzleLog.debug(
          `[reminders] retry_claim reminder_id=${reminder.id} clan=${context.clanTag} offset_s=${latestDueOffsetSeconds} identity=${context.eventIdentity} prior_status=${retryableWar24hFireLog.fireLog.dispatchStatus} prior_error=${retryableWar24hFireLog.fireLog.errorMessage ?? ""} retry_attempt=1 due_at=${new Date(retryableWar24hFireLog.dueAtMs).toISOString()} now=${new Date(nowMs).toISOString()} outcome=claimed`,
        );

        const dispatchResult = await input.dispatch.dispatchReminder(input.client, {
          guildId: reminder.guildId,
          channelId: reminder.channelId,
          reminderId: reminder.id,
          type: reminder.type,
          clanTag: context.clanTag,
          clanName: context.clanName,
          offsetSeconds: latestDueOffsetSeconds,
          eventIdentity: context.eventIdentity,
          eventEndsAt: context.eventEndsAt,
          eventLabel: context.eventLabel,
        });
        if (dispatchResult.status === "sent") {
          fired += 1;
          await finalizeReminderFireLogSuccess({
            fireLogId: retryableWar24hFireLog.fireLog.id,
            claimMarker,
            messageId: dispatchResult.messageId,
            nowMs,
          });
          dozzleLog.info(
            `[reminders] catchup_fire_latest reminder_id=${reminder.id} clan=${context.clanTag} offset_s=${latestDueOffsetSeconds} identity=${context.eventIdentity} message_id=${dispatchResult.messageId} outcome=sent`,
          );
          continue;
        }

        failed += 1;
        const retryableAgain = isRetryableWar24hAttackWindowInactiveFailure({
          reminderType: reminder.type,
          offsetSeconds: latestDueOffsetSeconds,
          eventIdentity: context.eventIdentity,
          eventEndsAtMs: context.eventEndsAt.getTime(),
          nowMs,
          errorMessage: dispatchResult.errorMessage,
        });
        await finalizeReminderFireLogFailure({
          fireLogId: retryableWar24hFireLog.fireLog.id,
          claimMarker,
          errorMessage: retryableAgain
            ? RETRYABLE_WAR_24H_ERROR_MESSAGE
            : dispatchResult.errorMessage.slice(0, 500),
          nowMs,
        });
        if (retryableAgain && String(context.eventIdentity ?? "").startsWith("CWL:")) {
          const dueAtMs = context.eventEndsAt.getTime() - latestDueOffsetSeconds * 1000;
          dozzleLog.warn(
            `[reminders] cwl_retryable_failure reminder_id=${reminder.id} clan=${context.clanTag} offset_s=${latestDueOffsetSeconds} identity=${context.eventIdentity} prior_error=${dispatchResult.errorMessage} due_at=${new Date(dueAtMs).toISOString()} now=${new Date(nowMs).toISOString()} outcome=retryable_attack_window_not_active`,
          );
        }
        if (retryableAgain) {
          dozzleLog.warn(
            `[reminders] retry_failed reminder_id=${reminder.id} clan=${context.clanTag} offset_s=${latestDueOffsetSeconds} identity=${context.eventIdentity} prior_status=${retryableWar24hFireLog.fireLog.dispatchStatus} prior_error=${retryableWar24hFireLog.fireLog.errorMessage ?? ""} retry_attempt=1 due_at=${new Date(retryableWar24hFireLog.dueAtMs).toISOString()} now=${new Date(nowMs).toISOString()} outcome=retryable_attack_window_not_active error=${dispatchResult.errorMessage}`,
          );
        } else {
          dozzleLog.error(
            `[reminders] retry_failed reminder_id=${reminder.id} clan=${context.clanTag} offset_s=${latestDueOffsetSeconds} identity=${context.eventIdentity} prior_status=${retryableWar24hFireLog.fireLog.dispatchStatus} prior_error=${retryableWar24hFireLog.fireLog.errorMessage ?? ""} retry_attempt=1 due_at=${new Date(retryableWar24hFireLog.dueAtMs).toISOString()} now=${new Date(nowMs).toISOString()} outcome=terminal error=${dispatchResult.errorMessage}`,
          );
        }
        continue;
      }

      const fireLog = await prisma.reminderFireLog.findUnique({
        where: { dedupeKey },
        select: {
          id: true,
          dispatchStatus: true,
          errorMessage: true,
        },
      });
      const existingClaimMarker = readReminderClaimMarker(fireLog?.errorMessage);
      if (fireLog && (!existingClaimMarker || !isAbandonedReminderClaim(existingClaimMarker, nowMs))) {
        deduped += 1;
        dozzleLog.info(
          `[reminders] catchup_skip reason=already_fired reminder_id=${reminder.id} clan=${context.clanTag} offset_s=${latestDueOffsetSeconds} identity=${context.eventIdentity} outcome=deduped`,
        );
        continue;
      }

      // Claim nothing new once shutting down; the next process will send it.
      if (runtimeLifecycle.isShuttingDown()) break;
      const createdFireLog = fireLog
        ? await reclaimAbandonedReminderFireLog({ fireLog, claimMarker: existingClaimMarker!, nowMs })
        : await createReminderFireLogIfFirst({
            dedupeKey,
            reminder,
            context,
            offsetSeconds: latestDueOffsetSeconds,
            nowMs,
          });
      if (!createdFireLog.created) {
        deduped += 1;
        dozzleLog.info(
          `[reminders] catchup_skip reason=already_fired reminder_id=${reminder.id} clan=${context.clanTag} offset_s=${latestDueOffsetSeconds} identity=${context.eventIdentity} outcome=deduped`,
        );
        continue;
      }

      const dispatchResult = await input.dispatch.dispatchReminder(input.client, {
        guildId: reminder.guildId,
        channelId: reminder.channelId,
        reminderId: reminder.id,
        type: reminder.type,
        clanTag: context.clanTag,
        clanName: context.clanName,
        offsetSeconds: latestDueOffsetSeconds,
        eventIdentity: context.eventIdentity,
        eventEndsAt: context.eventEndsAt,
        eventLabel: context.eventLabel,
      });
      if (dispatchResult.status === "sent") {
        fired += 1;
        await finalizeReminderFireLogSuccess({
          fireLogId: createdFireLog.id,
          claimMarker: createdFireLog.claimMarker,
          messageId: dispatchResult.messageId,
          nowMs,
        });
        dozzleLog.info(
          `[reminders] catchup_fire_latest reminder_id=${reminder.id} clan=${context.clanTag} offset_s=${latestDueOffsetSeconds} identity=${context.eventIdentity} message_id=${dispatchResult.messageId} outcome=sent`,
        );
        continue;
      }

      failed += 1;
      await finalizeReminderFireLogFailure({
        fireLogId: createdFireLog.id,
        claimMarker: createdFireLog.claimMarker,
        errorMessage: dispatchResult.errorMessage.slice(0, 500),
        nowMs,
      });
      const retryableAgain = isRetryableWar24hAttackWindowInactiveFailure({
        reminderType: reminder.type,
        offsetSeconds: latestDueOffsetSeconds,
        eventIdentity: context.eventIdentity,
        eventEndsAtMs: context.eventEndsAt.getTime(),
        nowMs,
        errorMessage: dispatchResult.errorMessage,
      });
      if (retryableAgain && String(context.eventIdentity ?? "").startsWith("CWL:")) {
        const dueAtMs = context.eventEndsAt.getTime() - latestDueOffsetSeconds * 1000;
        dozzleLog.warn(
          `[reminders] cwl_retryable_failure reminder_id=${reminder.id} clan=${context.clanTag} offset_s=${latestDueOffsetSeconds} identity=${context.eventIdentity} prior_error=${dispatchResult.errorMessage} due_at=${new Date(dueAtMs).toISOString()} now=${new Date(nowMs).toISOString()} outcome=retryable_attack_window_not_active`,
        );
      }
      dozzleLog.error(
        `[reminders] dispatch_failed reminder_id=${reminder.id} clan=${context.clanTag} offset_s=${latestDueOffsetSeconds} identity=${context.eventIdentity} error=${dispatchResult.errorMessage}`,
      );
    }
  }

  return { evaluated, fired, deduped, failed };
}

/** Purpose: fire only the 24h WAR_CWL reminder(s) when a battle-day transition is observed for one tracked clan. */
export async function fireBattleDayTransitionWar24hRemindersForClan(input: {
  client: Client;
  dispatch?: ReminderDispatchService;
  guildId: string;
  clanTag: string;
  clanName?: string | null;
  warId?: number | null;
  warStartTime?: Date | null;
  warEndTime?: Date | null;
  nowMs?: number;
  triggerSource?: "battle_day_transition" | "maintenance_over";
}): Promise<ReminderSchedulerCounts> {
  const nowMs = Number.isFinite(input.nowMs) ? Number(input.nowMs) : Date.now();
  const clanTag = normalizeClanTag(input.clanTag);
  const dispatch = input.dispatch ?? reminderDispatchService;
  const warEndTime = input.warEndTime ?? null;
  if (!input.guildId || !clanTag || !warEndTime) {
    dozzleLog.info(
      `[reminders] event=skipped_no_reminder reason=missing_transition_context guild=${input.guildId || "unknown"} clan=${clanTag || input.clanTag} offset_s=${RETRYABLE_WAR_24H_OFFSET_SECONDS}`,
    );
    return { evaluated: 0, fired: 0, deduped: 0, failed: 0 };
  }

  const maintenanceWindowService = new MaintenanceWindowService(input.client);
  const maintenanceActive = await maintenanceWindowService
    .isMaintenanceActive(input.guildId)
    .catch(() => false);
  const allowExpiredRetryAfterMaintenance =
    input.triggerSource === "maintenance_over";

  const reminders = await prisma.reminder.findMany({
    where: {
      guildId: input.guildId,
      isEnabled: true,
      type: ReminderType.WAR_CWL,
      targetClans: {
        some: {
          clanTag,
          clanType: ReminderTargetClanType.FWA,
        },
      },
    },
    include: {
      times: {
        select: { offsetSeconds: true },
      },
    },
  });
  const eligibleReminders = reminders.filter((reminder) =>
    reminder.times.some((time) =>
      isBattleDayTransitionWar24hOffsetDue({
        offsetSeconds: time.offsetSeconds,
        reminderCreatedAt: reminder.createdAt ?? null,
        warEndTime,
        nowMs,
        maintenanceActive,
        allowExpiredRetryAfterMaintenance,
      }),
    ),
  );
  if (eligibleReminders.length <= 0) {
    dozzleLog.info(
      `[reminders] event=skipped_no_reminder guild=${input.guildId} clan=${clanTag} offset_s=${RETRYABLE_WAR_24H_OFFSET_SECONDS} trigger=${input.triggerSource ?? "battle_day_transition"}`,
    );
    return { evaluated: 0, fired: 0, deduped: 0, failed: 0 };
  }

  const eventIdentity = `WAR:${buildWarReminderIdentity({
    clanTag,
    warId: input.warId ?? null,
    warStartTime: input.warStartTime ?? null,
    warEndTime,
  })}`;

  let evaluated = 0;
  let fired = 0;
  let deduped = 0;
  let failed = 0;

  for (const reminder of eligibleReminders) {
    if (!platformGuildAccess.allows(reminder.guildId)) continue;
    if (runtimeLifecycle.isShuttingDown()) break;
    evaluated += 1;
    dozzleLog.info(
      `[reminders] event=transition_triggered reminder_id=${reminder.id} guild=${input.guildId} clan=${clanTag} offset_s=${RETRYABLE_WAR_24H_OFFSET_SECONDS} identity=${eventIdentity} trigger=${input.triggerSource ?? "battle_day_transition"}`,
    );

    const dedupeKey = buildReminderDedupeKey({
      guildId: reminder.guildId,
      reminderId: reminder.id,
      clanTag,
      clanType: ReminderTargetClanType.FWA,
      eventIdentity,
      offsetSeconds: RETRYABLE_WAR_24H_OFFSET_SECONDS,
    });
    const fireLog = await prisma.reminderFireLog.findUnique({
      where: { dedupeKey },
      select: {
        id: true,
        dispatchStatus: true,
        errorMessage: true,
      },
    });
    const existingClaimMarker = readReminderClaimMarker(fireLog?.errorMessage);
    const abandonedClaim = fireLog && existingClaimMarker && isAbandonedReminderClaim(existingClaimMarker, nowMs)
      ? { ...fireLog, claimMarker: existingClaimMarker }
      : null;
    if (
      fireLog?.dispatchStatus === ReminderDispatchStatus.SENT ||
      (existingClaimMarker != null && !abandonedClaim)
    ) {
      deduped += 1;
      dozzleLog.info(
        `[reminders] event=deduped reminder_id=${reminder.id} clan=${clanTag} offset_s=${RETRYABLE_WAR_24H_OFFSET_SECONDS} identity=${eventIdentity} status=${fireLog?.dispatchStatus}`,
      );
      continue;
    }

    const retryableFailure =
      fireLog?.dispatchStatus === ReminderDispatchStatus.FAILED
        ? parseRetryableWar24hFireLogErrorMessage(fireLog.errorMessage)
        : null;
    const retryableFireLog =
      fireLog?.dispatchStatus === ReminderDispatchStatus.FAILED &&
      retryableFailure?.isRetryable === true
        ? fireLog
        : null;

    if (maintenanceActive && !allowExpiredRetryAfterMaintenance) {
      if (!fireLog) {
        const created = await createReminderFireLogIfFirst({
          dedupeKey,
          reminder: {
            id: reminder.id,
            guildId: reminder.guildId,
            channelId: reminder.channelId,
            type: reminder.type,
            isEnabled: reminder.isEnabled,
            createdAt: reminder.createdAt ?? null,
            times: reminder.times,
            targetClans: [],
          },
          context: {
            clanTag,
            clanType: ReminderTargetClanType.FWA,
            clanName: input.clanName ?? null,
            eventEndsAt: warEndTime,
            eventIdentity,
            eventLabel: "war end",
          },
          offsetSeconds: RETRYABLE_WAR_24H_OFFSET_SECONDS,
          nowMs,
        });
        if (created.created) {
          await finalizeReminderFireLogFailure({
            fireLogId: created.id,
            claimMarker: created.claimMarker,
            errorMessage: RETRYABLE_WAR_24H_ERROR_MESSAGE,
            nowMs,
          });
        }
      }
      dozzleLog.warn(
        `[reminders] event=skipped_maintenance_active reminder_id=${reminder.id} clan=${clanTag} offset_s=${RETRYABLE_WAR_24H_OFFSET_SECONDS} identity=${eventIdentity} reason=persisted_maintenance_active`,
      );
      continue;
    }

    let fireLogId: string | null = fireLog?.id ?? null;
    let activeClaimMarker: string | null = null;
    if (!fireLogId) {
      const created = await createReminderFireLogIfFirst({
        dedupeKey,
        reminder: {
          id: reminder.id,
          guildId: reminder.guildId,
          channelId: reminder.channelId,
          type: reminder.type,
          isEnabled: reminder.isEnabled,
          createdAt: reminder.createdAt ?? null,
          times: reminder.times,
          targetClans: [],
        },
        context: {
          clanTag,
          clanType: ReminderTargetClanType.FWA,
          clanName: input.clanName ?? null,
          eventEndsAt: warEndTime,
          eventIdentity,
          eventLabel: "war end",
        },
        offsetSeconds: RETRYABLE_WAR_24H_OFFSET_SECONDS,
        nowMs,
      });
      if (!created.created) {
        const existing = await prisma.reminderFireLog.findUnique({
          where: { dedupeKey },
          select: {
            id: true,
            dispatchStatus: true,
            errorMessage: true,
          },
        });
        if (existing?.dispatchStatus === ReminderDispatchStatus.SENT) {
          deduped += 1;
          dozzleLog.info(
            `[reminders] event=deduped reminder_id=${reminder.id} clan=${clanTag} offset_s=${RETRYABLE_WAR_24H_OFFSET_SECONDS} identity=${eventIdentity} reason=existing_sent`,
          );
          continue;
        }
        if (
          existing?.dispatchStatus === ReminderDispatchStatus.FAILED &&
          parseRetryableWar24hFireLogErrorMessage(existing.errorMessage)
            ?.isRetryable === true
        ) {
          const claimed = await claimRetryableWar24hFireLog({
            fireLog: existing,
            dedupeKey,
            nowMs,
          });
          if (!claimed.claimed) {
            deduped += 1;
            continue;
          }
          fireLogId = existing.id;
          activeClaimMarker = claimed.claimMarker;
        }
      } else {
        fireLogId = created.id;
        activeClaimMarker = created.claimMarker;
      }
    }

    if (!fireLogId) {
      deduped += 1;
      dozzleLog.info(
        `[reminders] event=deduped reminder_id=${reminder.id} clan=${clanTag} offset_s=${RETRYABLE_WAR_24H_OFFSET_SECONDS} identity=${eventIdentity} reason=no_firelog_id`,
      );
      continue;
    }

    if (abandonedClaim) {
      const reclaimed = await reclaimAbandonedReminderFireLog({
        fireLog: abandonedClaim,
        claimMarker: abandonedClaim.claimMarker,
        nowMs,
      });
      if (!reclaimed.created) {
        deduped += 1;
        continue;
      }
      activeClaimMarker = reclaimed.claimMarker;
    }

    if (
      fireLog?.dispatchStatus === ReminderDispatchStatus.FAILED &&
      !retryableFireLog &&
      !abandonedClaim
    ) {
      failed += 1;
      dozzleLog.warn(
        `[reminders] event=failed reminder_id=${reminder.id} clan=${clanTag} offset_s=${RETRYABLE_WAR_24H_OFFSET_SECONDS} identity=${eventIdentity} reason=non_retryable_firelog status=${fireLog.dispatchStatus} error=${fireLog.errorMessage ?? "unknown"}`,
      );
      continue;
    }

    if (retryableFireLog) {
      const claimed = allowExpiredRetryAfterMaintenance
        ? await claimRetryableWar24hFireLog({ fireLog: retryableFireLog, dedupeKey, nowMs })
        : await claimRetryableWar24hFireLog({
            fireLog: retryableFireLog,
            dedupeKey,
            nowMs,
          });
      if (!claimed.claimed) {
        deduped += 1;
        dozzleLog.info(
          `[reminders] event=deduped reminder_id=${reminder.id} clan=${clanTag} offset_s=${RETRYABLE_WAR_24H_OFFSET_SECONDS} identity=${eventIdentity} reason=claim_failed`,
        );
        continue;
      }
      activeClaimMarker = claimed.claimMarker;
    }

    const dispatchResult = await dispatch.dispatchReminder(input.client, {
      guildId: reminder.guildId,
      channelId: reminder.channelId,
      reminderId: reminder.id,
      type: reminder.type,
      clanTag,
      clanName: input.clanName ?? null,
      offsetSeconds: RETRYABLE_WAR_24H_OFFSET_SECONDS,
      eventIdentity,
      eventEndsAt: warEndTime,
      eventLabel: "war end",
    });
    if (dispatchResult.status === "sent") {
      fired += 1;
      await finalizeReminderFireLogSuccess({
        fireLogId,
        claimMarker: activeClaimMarker ?? "",
        messageId: dispatchResult.messageId,
        nowMs,
      });
      dozzleLog.info(
        `[reminders] event=sent reminder_id=${reminder.id} clan=${clanTag} offset_s=${RETRYABLE_WAR_24H_OFFSET_SECONDS} identity=${eventIdentity} message_id=${dispatchResult.messageId}`,
      );
      continue;
    }

    failed += 1;
    const isMaintenanceActive =
      String(dispatchResult.errorMessage ?? "").trim() === RETRYABLE_WAR_24H_ERROR_MESSAGE;
    await finalizeReminderFireLogFailure({
      fireLogId,
      claimMarker: activeClaimMarker ?? "",
      errorMessage: isMaintenanceActive
        ? RETRYABLE_WAR_24H_ERROR_MESSAGE
        : String(dispatchResult.errorMessage ?? "").slice(0, 500),
      nowMs,
    });
    if (isMaintenanceActive) {
      dozzleLog.warn(
        `[reminders] event=skipped_maintenance_active reminder_id=${reminder.id} clan=${clanTag} offset_s=${RETRYABLE_WAR_24H_OFFSET_SECONDS} identity=${eventIdentity} error=${dispatchResult.errorMessage}`,
      );
    } else {
      dozzleLog.error(
        `[reminders] event=failed reminder_id=${reminder.id} clan=${clanTag} offset_s=${RETRYABLE_WAR_24H_OFFSET_SECONDS} identity=${eventIdentity} error=${dispatchResult.errorMessage}`,
      );
    }
  }

  return { evaluated, fired, deduped, failed };
}

/** Purpose: decide whether one 24h WAR reminder is eligible for battle-day / maintenance-over firing. */
function isBattleDayTransitionWar24hOffsetDue(input: {
  offsetSeconds: number;
  reminderCreatedAt: Date | null;
  warEndTime: Date | null;
  nowMs: number;
  maintenanceActive: boolean;
  allowExpiredRetryAfterMaintenance: boolean;
}): boolean {
  if (Math.trunc(input.offsetSeconds) !== RETRYABLE_WAR_24H_OFFSET_SECONDS) {
    return false;
  }
  if (!input.warEndTime) return false;
  const dueAtMs = input.warEndTime.getTime() - input.offsetSeconds * 1000;
  if (!Number.isFinite(dueAtMs)) return false;
  if (input.nowMs < dueAtMs) return false;
  const reminderCreatedAtMs = input.reminderCreatedAt?.getTime() ?? null;
  if (
    Number.isFinite(reminderCreatedAtMs) &&
    dueAtMs < Number(reminderCreatedAtMs)
  ) {
    return false;
  }
  if (input.maintenanceActive) {
    return true;
  }
  if (input.allowExpiredRetryAfterMaintenance) {
    return true;
  }
  return input.nowMs <= dueAtMs + RETRYABLE_WAR_24H_RETRY_WINDOW_MS;
}

/** Purpose: fire only the 24h WAR_CWL reminder(s) for every in-war clan in one guild after maintenance ends. */
export async function fireBattleDayTransitionWar24hRemindersForGuild(input: {
  client: Client;
  dispatch?: ReminderDispatchService;
  guildId: string;
  nowMs?: number;
  triggerSource?: "maintenance_over";
}): Promise<ReminderSchedulerCounts> {
  const nowMs = Number.isFinite(input.nowMs) ? Number(input.nowMs) : Date.now();
  const startupFence = warStartupReconciliationGate.capture();
  const activeWars = await prisma.currentWar.findMany({
    where: {
      guildId: input.guildId,
    },
    select: {
      clanTag: true,
      clanName: true,
      warId: true,
      state: true,
      startTime: true,
      endTime: true,
      updatedAt: true,
    },
  });

  let evaluated = 0;
  let fired = 0;
  let deduped = 0;
  let failed = 0;

  for (const war of activeWars) {
    if (deriveState(String(war.state ?? "")) !== "inWar" || !war.endTime) {
      continue;
    }
    if (!startupFence.isWarReconciled(war.clanTag, input.guildId)) {
      continue;
    }
    const counts = await fireBattleDayTransitionWar24hRemindersForClan({
      client: input.client,
      dispatch: input.dispatch,
      guildId: input.guildId,
      clanTag: war.clanTag,
      clanName: war.clanName,
      warId:
        Number.isFinite(Number(war.warId)) && Number(war.warId) > 0
          ? Math.trunc(Number(war.warId))
          : null,
      warStartTime: war.startTime ?? null,
      warEndTime: war.endTime,
      nowMs,
      triggerSource: input.triggerSource ?? "maintenance_over",
    });
    evaluated += counts.evaluated;
    fired += counts.fired;
    deduped += counts.deduped;
    failed += counts.failed;
  }

  return { evaluated, fired, deduped, failed };
}

/** Purpose: expose trigger-window evaluation for isolated scheduler unit tests. */
export const shouldReminderOffsetFireForTest = shouldReminderOffsetFire;
/** Purpose: expose reminder event-context resolution for isolated scheduler unit tests. */
export const resolveReminderContextBundleForTest = resolveReminderContextBundle;

/** Purpose: detect whether one reminder offset is currently due for firing in the active scheduler window. */
function shouldReminderOffsetFire(input: {
  nowMs: number;
  intervalMs: number;
  eventEndsAtMs: number;
  offsetSeconds: number;
  reminderCreatedAtMs?: number | null;
}): boolean {
  const offsetMs = Math.max(1, Math.trunc(input.offsetSeconds)) * 1000;
  const triggerAtMs = input.eventEndsAtMs - offsetMs;
  if (!Number.isFinite(triggerAtMs)) return false;
  if (input.nowMs >= input.eventEndsAtMs) return false;
  if (Number.isFinite(input.reminderCreatedAtMs) && triggerAtMs < Number(input.reminderCreatedAtMs)) {
    return false;
  }
  const allowedGraceMs = Math.max(
    Math.max(1, Math.trunc(input.intervalMs)),
    DEFAULT_REMINDER_SCHEDULER_CATCH_UP_GRACE_MS,
  );
  return triggerAtMs <= input.nowMs && triggerAtMs >= input.nowMs - allowedGraceMs;
}

/** Purpose: build deterministic dedupe key per reminder+clan+event identity+offset. */
export function buildReminderDedupeKey(input: {
  guildId: string;
  reminderId: string;
  clanTag: string;
  clanType: ReminderTargetClanType;
  eventIdentity: string;
  offsetSeconds: number;
}): string {
  return `${input.guildId}|${input.reminderId}|${input.clanType}|${input.clanTag}|${input.eventIdentity}|${input.offsetSeconds}`;
}

/** Purpose: write one reminder fire-log row if unique key not seen, returning dedupe outcome. */
async function createReminderFireLogIfFirst(input: {
  dedupeKey: string;
  reminder: ReminderSchedulerRow;
  context: ReminderEventContext;
  offsetSeconds: number;
  nowMs: number;
}): Promise<{ created: true; id: string; claimMarker: string } | { created: false }> {
  const claimMarker = buildReminderClaimMarker(Date.now());
  try {
    const created = await prisma.reminderFireLog.create({
      data: {
        reminderId: input.reminder.id,
        guildId: input.reminder.guildId,
        clanTag: input.context.clanTag,
        reminderType: input.reminder.type,
        offsetSeconds: input.offsetSeconds,
        eventIdentity: input.context.eventIdentity,
        dedupeKey: input.dedupeKey,
        channelId: input.reminder.channelId,
        // Never rely on the SENT column default: nothing has been delivered yet.
        dispatchStatus: ReminderDispatchStatus.FAILED,
        errorMessage: claimMarker,
      },
      select: { id: true },
    });
    return { created: true, id: created.id, claimMarker };
  } catch (error) {
    const code = (error as { code?: string } | null | undefined)?.code ?? "";
    if (code === "P2002") {
      return { created: false };
    }
    dozzleLog.error(`[reminders] firelog_create_failed error=${formatError(error)}`);
    return { created: false };
  }
}

/** Purpose: detect a claim whose owner stopped before recording the Discord outcome. */
function buildReminderClaimMarker(acquiredAtMs: number): string {
  return `${REMINDER_CLAIM_MARKER_PREFIX}${randomUUID()}|acquired_at_ms=${Math.trunc(acquiredAtMs)}`;
}

function readReminderClaimMarker(errorMessage: string | null | undefined): string | null {
  const marker = String(errorMessage ?? "");
  return marker.startsWith(REMINDER_CLAIM_MARKER_PREFIX) && /\|acquired_at_ms=\d+$/.test(marker)
    ? marker
    : null;
}

function isAbandonedReminderClaim(claimMarker: string, nowMs: number): boolean {
  const acquiredAtMs = Number(/\|acquired_at_ms=(\d+)$/.exec(claimMarker)?.[1] ?? NaN);
  return !Number.isFinite(acquiredAtMs) || nowMs - acquiredAtMs >= REMINDER_DISPATCH_CLAIM_LEASE_MS;
}

/** Purpose: compare-and-swap an abandoned claim so only one cycle resends it. */
async function reclaimAbandonedReminderFireLog(input: {
  fireLog: { id: string };
  claimMarker: string;
  nowMs: number;
}): Promise<{ created: true; id: string; claimMarker: string } | { created: false }> {
  const claimMarker = buildReminderClaimMarker(Date.now());
  const reclaimed = await prisma.reminderFireLog.updateMany({
    where: {
      id: input.fireLog.id,
      dispatchStatus: ReminderDispatchStatus.FAILED,
      errorMessage: input.claimMarker,
    },
    data: { errorMessage: claimMarker },
  });
  if (reclaimed.count <= 0) return { created: false };
  dozzleLog.warn(`[reminders] event=claim_recovered fire_log_id=${input.fireLog.id}`);
  return { created: true, id: input.fireLog.id, claimMarker };
}

/** Purpose: fetch one previously failed 24h WAR reminder fire log that may retry while battle day is still becoming active. */
async function resolveRetryableWar24hFireLog(input: {
  reminder: ReminderSchedulerRow;
  context: ReminderEventContext;
  offsetSeconds: number;
  nowMs: number;
}): Promise<
  | {
      fireLog: {
        id: string;
        dispatchStatus: ReminderDispatchStatus;
        errorMessage: string | null;
      };
      dueAtMs: number;
    }
  | null
> {
  if (
    input.reminder.type !== ReminderType.WAR_CWL ||
    input.offsetSeconds !== RETRYABLE_WAR_24H_OFFSET_SECONDS ||
    !isRetryable24hEventIdentity(input.context.eventIdentity)
  ) {
    return null;
  }
  const dueAtMs = input.context.eventEndsAt.getTime() - input.offsetSeconds * 1000;
  if (!Number.isFinite(dueAtMs)) return null;
  if (input.nowMs < dueAtMs) return null;
  if (input.nowMs > dueAtMs + RETRYABLE_WAR_24H_RETRY_WINDOW_MS) {
    const fireLog = await prisma.reminderFireLog.findUnique({
      where: {
        dedupeKey: buildReminderDedupeKey({
          guildId: input.reminder.guildId,
          reminderId: input.reminder.id,
          clanTag: input.context.clanTag,
          clanType: input.context.clanType,
          eventIdentity: input.context.eventIdentity,
          offsetSeconds: input.offsetSeconds,
        }),
      },
      select: {
        id: true,
        dispatchStatus: true,
        errorMessage: true,
      },
    });
    if (
      fireLog &&
      fireLog.dispatchStatus === ReminderDispatchStatus.FAILED &&
      parseRetryableWar24hFireLogErrorMessage(fireLog.errorMessage)?.isRetryable
    ) {
      const logKey = `${input.reminder.id}|${input.context.eventIdentity}|${input.offsetSeconds}`;
      if (!reminderRetryWindowExpiredLogKeys.has(logKey)) {
        reminderRetryWindowExpiredLogKeys.add(logKey);
        dozzleLog.warn(
          `[reminders] retry_window_expired reminder_id=${input.reminder.id} clan=${input.context.clanTag} offset_s=${input.offsetSeconds} identity=${input.context.eventIdentity} prior_status=${fireLog.dispatchStatus} prior_error=${fireLog.errorMessage ?? ""} due_at=${new Date(dueAtMs).toISOString()} now=${new Date(input.nowMs).toISOString()} outcome=expired`,
        );
      }
    }
    return null;
  }

  const fireLog = await prisma.reminderFireLog.findUnique({
    where: {
      dedupeKey: buildReminderDedupeKey({
        guildId: input.reminder.guildId,
        reminderId: input.reminder.id,
        clanTag: input.context.clanTag,
        clanType: input.context.clanType,
        eventIdentity: input.context.eventIdentity,
        offsetSeconds: input.offsetSeconds,
      }),
    },
    select: {
      id: true,
      dispatchStatus: true,
      errorMessage: true,
    },
  });
  if (
    !fireLog ||
    fireLog.dispatchStatus !== ReminderDispatchStatus.FAILED ||
    !parseRetryableWar24hFireLogErrorMessage(fireLog.errorMessage)?.isRetryable
  ) {
    return null;
  }
  const parsed = parseRetryableWar24hFireLogErrorMessage(fireLog.errorMessage);
  if (parsed?.retryLockExpiresAtMs && parsed.retryLockExpiresAtMs > input.nowMs) {
    return null;
  }
  return {
    fireLog,
    dueAtMs,
  };
}

/** Purpose: encode one transient retry lock into the persisted fire-log failure payload without schema changes. */
function buildRetryableWar24hFireLogErrorMessage(input: {
  lockToken: string;
  lockExpiresAtMs: number;
}): string {
  return `${RETRYABLE_WAR_24H_ERROR_MESSAGE}|retry_lock=${input.lockToken}|retry_lock_expires_at_ms=${Math.trunc(input.lockExpiresAtMs)}`;
}

/** Purpose: parse the retryable WAR 24h fire-log error payload and its optional transient lock metadata. */
function parseRetryableWar24hFireLogErrorMessage(input: string | null): {
  isRetryable: boolean;
  retryLockToken: string | null;
  retryLockExpiresAtMs: number | null;
} | null {
  const errorMessage = String(input ?? "").trim();
  if (errorMessage.length <= 0) return null;
  if (errorMessage === RETRYABLE_WAR_24H_ERROR_MESSAGE) {
    return {
      isRetryable: true,
      retryLockToken: null,
      retryLockExpiresAtMs: null,
    };
  }
  if (!errorMessage.startsWith(RETRYABLE_WAR_24H_RETRY_LOCK_PREFIX)) {
    return null;
  }
  const lockToken = errorMessage.slice(RETRYABLE_WAR_24H_RETRY_LOCK_PREFIX.length).split("|")[0]?.trim() ?? "";
  const expiresMatch = /retry_lock_expires_at_ms=(\d+)/.exec(errorMessage);
  const retryLockExpiresAtMs = Number(expiresMatch?.[1] ?? "");
  if (!lockToken || !Number.isFinite(retryLockExpiresAtMs)) {
    return null;
  }
  return {
    isRetryable: true,
    retryLockToken: lockToken,
    retryLockExpiresAtMs,
  };
}

/** Purpose: compare-and-swap a retryable 24h fire log into a transient lock so only one scheduler tick can retry it. */
async function claimRetryableWar24hFireLog(input: {
  fireLog: {
    id: string;
    dispatchStatus: ReminderDispatchStatus;
    errorMessage: string | null;
  };
  dedupeKey: string;
  nowMs: number;
}): Promise<{ claimed: boolean; claimMarker: string }> {
  const parsed = parseRetryableWar24hFireLogErrorMessage(input.fireLog.errorMessage);
  if (!parsed?.isRetryable || input.fireLog.dispatchStatus !== ReminderDispatchStatus.FAILED) {
    return { claimed: false, claimMarker: "" };
  }
  if (parsed.retryLockExpiresAtMs && parsed.retryLockExpiresAtMs > input.nowMs) {
    return { claimed: false, claimMarker: "" };
  }
  const lockToken = randomUUID();
  const acquiredAtMs = input.nowMs;
  const lockExpiresAtMs = acquiredAtMs + 2 * 60 * 1000;
  const claimMarker = buildRetryableWar24hFireLogErrorMessage({ lockToken, lockExpiresAtMs });
  const claimed = await prisma.reminderFireLog.updateMany({
    where: {
      id: input.fireLog.id,
      dedupeKey: input.dedupeKey,
      dispatchStatus: ReminderDispatchStatus.FAILED,
      errorMessage: input.fireLog.errorMessage ?? RETRYABLE_WAR_24H_ERROR_MESSAGE,
    },
    data: {
      errorMessage: claimMarker,
    },
  });
  return { claimed: claimed.count > 0, claimMarker };
}

/** Purpose: persist a successful reminder send back onto the existing fire-log row. */
async function finalizeReminderFireLogSuccess(input: {
  fireLogId: string;
  claimMarker: string;
  messageId: string;
  nowMs: number;
}): Promise<void> {
  await prisma.reminderFireLog.updateMany({
    where: {
      id: input.fireLogId,
      dispatchStatus: ReminderDispatchStatus.FAILED,
      errorMessage: input.claimMarker,
    },
    data: {
      dispatchStatus: ReminderDispatchStatus.SENT,
      messageId: input.messageId,
      errorMessage: null,
      dispatchedAt: new Date(input.nowMs),
    },
  });
}

/** Purpose: persist a failed reminder send back onto the existing fire-log row. */
async function finalizeReminderFireLogFailure(input: {
  fireLogId: string;
  claimMarker: string;
  errorMessage: string;
  nowMs: number;
}): Promise<void> {
  // A send cut off by shutdown proves nothing; keep the claim so the next process retries it.
  if (runtimeLifecycle.isShuttingDown()) {
    dozzleLog.warn(`[reminders] event=send_interrupted fire_log_id=${input.fireLogId}`);
    return;
  }
  await prisma.reminderFireLog.updateMany({
    // The exact marker fences this sender from newer claims and confirmed delivery.
    where: {
      id: input.fireLogId,
      dispatchStatus: ReminderDispatchStatus.FAILED,
      errorMessage: input.claimMarker,
    },
    data: {
      dispatchStatus: ReminderDispatchStatus.FAILED,
      errorMessage: input.errorMessage,
      dispatchedAt: new Date(input.nowMs),
    },
  });
}

/** Purpose: detect whether a retryable 24h WAR/CWL reminder failure should remain retryable after the latest attempt. */
function isRetryableWar24hAttackWindowInactiveFailure(input: {
  reminderType: ReminderType;
  offsetSeconds: number;
  eventIdentity: string;
  eventEndsAtMs: number;
  nowMs: number;
  errorMessage: string;
}): boolean {
  if (
    input.reminderType !== ReminderType.WAR_CWL ||
    input.offsetSeconds !== RETRYABLE_WAR_24H_OFFSET_SECONDS ||
    !isRetryable24hEventIdentity(input.eventIdentity)
  ) {
    return false;
  }
  const dueAtMs = input.eventEndsAtMs - input.offsetSeconds * 1000;
  if (!Number.isFinite(dueAtMs)) return false;
  if (input.nowMs > dueAtMs + RETRYABLE_WAR_24H_RETRY_WINDOW_MS) return false;
  return String(input.errorMessage ?? "").trim() === RETRYABLE_WAR_24H_ERROR_MESSAGE;
}

/** Purpose: identify retryable 24h WAR/CWL event identities that share the attack-window retry path. */
function isRetryable24hEventIdentity(eventIdentity: string): boolean {
  const identity = String(eventIdentity ?? "");
  return identity.startsWith("WAR:") || identity.startsWith("CWL:");
}

/** Purpose: choose one applicable context for a clan-target based on reminder type semantics. */
function resolveContextForReminderType(input: {
  reminderType: ReminderType;
  target: { clanTag: string; clanType: ReminderTargetClanType };
  contexts: ReminderContextBundle;
}): ReminderEventContext | null {
  if (input.reminderType === ReminderType.WAR_CWL) {
    if (input.target.clanType === ReminderTargetClanType.CWL) {
      return input.contexts.cwlWarByClanTag.get(input.target.clanTag) ?? null;
    }
    return input.contexts.warByClanTag.get(input.target.clanTag) ?? null;
  }

  if (input.reminderType === ReminderType.RAIDS) {
    return input.contexts.raidByTargetKey.get(buildTargetKey(input.target)) ?? null;
  }
  if (input.reminderType === ReminderType.GAMES) {
    return input.contexts.gamesByTargetKey.get(buildTargetKey(input.target)) ?? null;
  }

  // EVENT remains unimplemented in v1 until explicit stored event-timestamp semantics are added.
  if (input.reminderType === ReminderType.EVENT) {
    return null;
  }

  return null;
}

/** Purpose: assemble per-target reminder contexts for WAR/CWL + RAIDS/GAMES using persisted state only. */
async function resolveReminderContextBundle(input: {
  nowMs: number;
  reminders: ReminderSchedulerRow[];
}): Promise<ReminderContextBundle> {
  const clanTagSet = new Set(
    input.reminders.flatMap((reminder) => reminder.targetClans.map((target) => target.clanTag)),
  );
  const clanTags = [...clanTagSet];
  const warByClanTag = new Map<string, ReminderEventContext>();
  const cwlWarByClanTag = new Map<string, ReminderEventContext>();
  const raidByTargetKey = new Map<string, ReminderEventContext>();
  const gamesByTargetKey = new Map<string, ReminderEventContext>();
  const clanNameByTag = new Map<string, string | null>();
  if (clanTags.length <= 0) {
    return {
      warByClanTag,
      cwlWarByClanTag,
      raidByTargetKey,
      gamesByTargetKey,
      clanNameByTag,
    };
  }

  const season = resolveCurrentCwlSeasonKey(input.nowMs);
  const startupFence = warStartupReconciliationGate.capture();
  const [
    warRowsRaw,
    cwlRowsRaw,
    timedRowsRaw,
    trackedClanRowsRaw,
    raidTrackedClanRowsRaw,
    cwlNameRowsRaw,
  ] = await Promise.all([
    prisma.currentWar.findMany({
      where: {
        clanTag: { in: clanTags },
      },
      select: {
        clanTag: true,
        clanName: true,
        warId: true,
        state: true,
        startTime: true,
        endTime: true,
        updatedAt: true,
      },
    }),
    prisma.todoPlayerSnapshot.findMany({
      where: {
        cwlActive: true,
        cwlClanTag: { in: clanTags },
      },
      select: {
        cwlClanTag: true,
        cwlClanName: true,
        cwlPhase: true,
        cwlEndsAt: true,
        lastUpdatedAt: true,
        updatedAt: true,
      },
    }),
    prisma.todoPlayerSnapshot.findMany({
      where: {
        OR: [
          { clanTag: { in: clanTags } },
          { cwlClanTag: { in: clanTags } },
          { raidClanTag: { in: clanTags } },
        ],
      },
      select: {
        clanTag: true,
        clanName: true,
        raidClanTag: true,
        raidClanName: true,
        cwlClanTag: true,
        cwlClanName: true,
        raidActive: true,
        raidEndsAt: true,
        gamesActive: true,
        gamesEndsAt: true,
        updatedAt: true,
      },
    }),
    prisma.trackedClan.findMany({
      where: { tag: { in: clanTags } },
      select: { tag: true, name: true },
    }),
    prisma.raidTrackedClan.findMany({
      where: { clanTag: { in: clanTags } },
      select: { clanTag: true, name: true },
    }),
    prisma.cwlTrackedClan.findMany({
      where: {
        season,
        tag: { in: clanTags },
      },
      select: { tag: true, name: true },
    }),
  ]);
  const warRows = warRowsRaw ?? [];
  // CWL contexts come from Todo snapshots, so the row itself must postdate reconciliation.
  const cwlRows = (cwlRowsRaw ?? []).filter((row) =>
    isRebuiltSinceReconciliation(
      startupFence.cwlTrustedSinceMs(row.cwlClanTag ?? ""),
      row.lastUpdatedAt,
    ),
  );
  const timedRows = timedRowsRaw ?? [];
  const trackedClanRows = trackedClanRowsRaw ?? [];
  const raidTrackedClanRows = raidTrackedClanRowsRaw ?? [];
  const cwlNameRows = cwlNameRowsRaw ?? [];

  const trackedClanNameByTag = new Map(
    trackedClanRows
      .map((row) => [normalizeClanTag(row.tag), sanitizeDisplayText(row.name)] as const)
      .filter((entry): entry is [string, string | null] => Boolean(entry[0])),
  );
  const raidTrackedClanNameByTag = new Map(
    raidTrackedClanRows
      .map((row) => [normalizeClanTag(row.clanTag), sanitizeDisplayText(row.name)] as const)
      .filter((entry): entry is [string, string | null] => Boolean(entry[0])),
  );
  const cwlNameByTag = new Map(
    cwlNameRows
      .map((row) => [normalizeClanTag(row.tag), sanitizeDisplayText(row.name)] as const)
      .filter((entry): entry is [string, string | null] => Boolean(entry[0])),
  );
  const latestWarByTag = pickLatestWarByClanTag(warRows, input.nowMs);
  const latestCwlByTag = pickLatestCwlByClanTag(cwlRows, input.nowMs);

  for (const clanTag of clanTags) {
    clanNameByTag.set(
      clanTag,
      cwlNameByTag.get(clanTag) ?? trackedClanNameByTag.get(clanTag) ?? null,
    );
    const war = latestWarByTag.get(clanTag) ?? null;
    const cwl = latestCwlByTag.get(clanTag) ?? null;
    if (war && startupFence.isWarReconciled(clanTag)) {
      warByClanTag.set(clanTag, {
        clanTag,
        clanType: ReminderTargetClanType.FWA,
        clanName: sanitizeDisplayText(war.clanName) ?? trackedClanNameByTag.get(clanTag) ?? null,
        eventEndsAt: war.warEndsAt,
        eventIdentity: `WAR:${war.warIdentity}`,
        eventLabel: "war end",
      });
    }
    if (cwl) {
      cwlWarByClanTag.set(clanTag, {
        clanTag,
        clanType: ReminderTargetClanType.CWL,
        clanName: sanitizeDisplayText(cwl.cwlClanName) ?? cwlNameByTag.get(clanTag) ?? null,
        eventEndsAt: cwl.warEndsAt,
        eventIdentity: `CWL:${cwl.warIdentity}`,
        eventLabel: "cwl war end",
      });
    }
  }

  const latestRaidByTargetKey = new Map<string, { context: ReminderEventContext; updatedAtMs: number }>();
  const latestGamesByTargetKey = new Map<string, { context: ReminderEventContext; updatedAtMs: number }>();
  for (const row of timedRows) {
    ingestRaidTargetContexts({
      nowMs: input.nowMs,
      row,
      clanTagSet,
      trackedClanNameByTag,
      raidTrackedClanNameByTag,
      latestByTargetKey: latestRaidByTargetKey,
    });
    ingestGamesTargetContexts({
      nowMs: input.nowMs,
      row,
      clanTagSet,
      trackedClanNameByTag,
      latestByTargetKey: latestGamesByTargetKey,
    });
  }

  for (const [targetKey, payload] of latestRaidByTargetKey.entries()) {
    raidByTargetKey.set(targetKey, payload.context);
  }
  for (const [targetKey, payload] of latestGamesByTargetKey.entries()) {
    gamesByTargetKey.set(targetKey, payload.context);
  }

  return {
    warByClanTag,
    cwlWarByClanTag,
    raidByTargetKey,
    gamesByTargetKey,
    clanNameByTag,
  };
}

/** Purpose: keep latest active-war-end context per clan from CurrentWar rows. */
function pickLatestWarByClanTag(
  rows: Array<{
    clanTag: string;
    clanName: string | null;
    warId: number | null;
    state: string | null;
    startTime: Date | null;
    endTime: Date | null;
    updatedAt: Date;
  }>,
  nowMs: number,
): Map<
  string,
  {
    clanName: string | null;
    warIdentity: string;
    warEndsAt: Date;
    updatedAt: Date;
  }
> {
  const latest = new Map<
    string,
    {
      clanName: string | null;
      warIdentity: string;
      warEndsAt: Date;
      updatedAt: Date;
    }
  >();
  for (const row of rows) {
    const clanTag = normalizeClanTag(row.clanTag);
    if (!clanTag || !isActiveWarState(row.state) || !row.endTime) continue;
    if (row.endTime.getTime() <= nowMs) continue;
    const existing = latest.get(clanTag);
    if (!existing || row.updatedAt > existing.updatedAt) {
      latest.set(clanTag, {
        clanName: row.clanName,
        warIdentity: buildWarReminderIdentity({
          clanTag,
          warId: row.warId ?? null,
          warStartTime: row.startTime ?? null,
          warEndTime: row.endTime ?? null,
        }),
        warEndsAt: row.endTime,
        updatedAt: row.updatedAt,
      });
    }
  }
  return latest;
}

/** Purpose: derive stable WAR reminder identity from current-war fields for scheduler and transition-trigger dedupe. */
function buildWarReminderIdentity(input: {
  clanTag: string;
  warId: number | null;
  warStartTime: Date | null;
  warEndTime: Date | null;
}): string {
  if (Number.isFinite(Number(input.warId)) && Number(input.warId) > 0) {
    return `war-id:${Math.trunc(Number(input.warId))}`;
  }
  return `derived:${input.clanTag}:${input.warStartTime?.getTime() ?? 0}:${input.warEndTime?.getTime() ?? 0}`;
}

/** Purpose: keep latest active-CWL war-end context per clan from snapshot rows. */
function pickLatestCwlByClanTag(
  rows: Array<{
    cwlClanTag: string | null;
    cwlClanName: string | null;
    cwlPhase: string | null;
    cwlEndsAt: Date | null;
    updatedAt: Date;
  }>,
  nowMs: number,
): Map<
  string,
  {
    cwlClanName: string | null;
    warIdentity: string;
    warEndsAt: Date;
    updatedAt: Date;
  }
> {
  const latest = new Map<
    string,
    {
      cwlClanName: string | null;
      warIdentity: string;
      warEndsAt: Date;
      updatedAt: Date;
    }
  >();
  for (const row of rows) {
    const clanTag = normalizeClanTag(row.cwlClanTag ?? "");
    const phaseEndsAt = row.cwlEndsAt;
    if (!clanTag || !phaseEndsAt) continue;
    const normalizedPhase = String(row.cwlPhase ?? "").toLowerCase();
    const warEndsAt = normalizedPhase.includes("preparation")
      ? new Date(phaseEndsAt.getTime() + 24 * 60 * 60 * 1000)
      : phaseEndsAt;
    if (warEndsAt.getTime() <= nowMs) continue;
    const existing = latest.get(clanTag);
    if (!existing || row.updatedAt > existing.updatedAt) {
      latest.set(clanTag, {
        cwlClanName: row.cwlClanName,
        warIdentity: `${clanTag}:${warEndsAt.getTime()}`,
        warEndsAt,
        updatedAt: row.updatedAt,
      });
    }
  }
  return latest;
}

/** Purpose: normalize display text into compact deterministic labels. */
function sanitizeDisplayText(input: unknown): string | null {
  const normalized = String(input ?? "")
    .replace(/\s+/g, " ")
    .trim();
  return normalized.length > 0 ? normalized : null;
}

/** Purpose: normalize reminder target identity into a deterministic map key. */
function buildTargetKey(input: {
  clanTag: string;
  clanType: ReminderTargetClanType;
}): string {
  return `${input.clanType}|${input.clanTag}`;
}

/** Purpose: classify persisted war-state values into active/non-active buckets. */
function isActiveWarState(state: unknown): boolean {
  const normalized = String(state ?? "").toLowerCase();
  return normalized.includes("preparation") || normalized.includes("inwar");
}

/** Purpose: ingest one snapshot row into per-target RAID timed event maps without owner mixing. */
function ingestRaidTargetContexts(input: {
  nowMs: number;
  row: TimedTargetContextRow;
  clanTagSet: Set<string>;
  trackedClanNameByTag: Map<string, string | null>;
  raidTrackedClanNameByTag: Map<string, string | null>;
  latestByTargetKey: Map<string, { context: ReminderEventContext; updatedAtMs: number }>;
}): void {
  if (!input.row.raidActive || !input.row.raidEndsAt) return;
  if (input.row.raidEndsAt.getTime() <= input.nowMs) return;

  const persistedRaidClanTag = normalizeClanTag(input.row.raidClanTag ?? "");
  const legacyRaidClanTag = persistedRaidClanTag ? "" : normalizeClanTag(input.row.clanTag ?? "");
  const raidClanTag = persistedRaidClanTag || legacyRaidClanTag;
  if (!raidClanTag || !input.clanTagSet.has(raidClanTag)) return;

  const raidClanName = resolveRaidReminderClanName({
    row: input.row,
    raidClanTag,
    trackedClanNameByTag: input.trackedClanNameByTag,
    raidTrackedClanNameByTag: input.raidTrackedClanNameByTag,
  });
  const targetKey = buildTargetKey({
    clanTag: raidClanTag,
    clanType: ReminderTargetClanType.FWA,
  });
  const nextUpdatedAtMs = input.row.updatedAt.getTime();
  const existing = input.latestByTargetKey.get(targetKey);
  if (!existing || nextUpdatedAtMs >= existing.updatedAtMs) {
    input.latestByTargetKey.set(targetKey, {
      context: {
        clanTag: raidClanTag,
        clanType: ReminderTargetClanType.FWA,
        clanName: raidClanName,
        eventEndsAt: input.row.raidEndsAt,
        eventIdentity: `RAIDS:${targetKey}:${input.row.raidEndsAt.getTime()}`,
        eventLabel: "raid weekend",
      },
      updatedAtMs: nextUpdatedAtMs,
    });
  }
}

/** Purpose: ingest one snapshot row into per-target GAMES timed event maps using current-membership ownership only. */
function ingestGamesTargetContexts(input: {
  nowMs: number;
  row: TimedTargetContextRow;
  clanTagSet: Set<string>;
  trackedClanNameByTag: Map<string, string | null>;
  latestByTargetKey: Map<string, { context: ReminderEventContext; updatedAtMs: number }>;
}): void {
  if (!input.row.gamesActive || !input.row.gamesEndsAt) return;
  if (input.row.gamesEndsAt.getTime() <= input.nowMs) return;

  const clanTag = normalizeClanTag(input.row.clanTag ?? "");
  if (!clanTag || !input.clanTagSet.has(clanTag)) return;

  const clanName = sanitizeDisplayText(input.row.clanName) ?? input.trackedClanNameByTag.get(clanTag) ?? null;
  const targetKey = buildTargetKey({
    clanTag,
    clanType: ReminderTargetClanType.FWA,
  });
  const nextUpdatedAtMs = input.row.updatedAt.getTime();
  const existing = input.latestByTargetKey.get(targetKey);
  if (!existing || nextUpdatedAtMs >= existing.updatedAtMs) {
    input.latestByTargetKey.set(targetKey, {
      context: {
        clanTag,
        clanType: ReminderTargetClanType.FWA,
        clanName,
        eventEndsAt: input.row.gamesEndsAt,
        eventIdentity: `GAMES:${targetKey}:${input.row.gamesEndsAt.getTime()}`,
        eventLabel: "clan games",
      },
      updatedAtMs: nextUpdatedAtMs,
    });
  }
}

/** Purpose: resolve RAID reminder clan names without leaking current-membership ownership into the RAID context. */
function resolveRaidReminderClanName(input: {
  row: TimedTargetContextRow;
  raidClanTag: string;
  trackedClanNameByTag: Map<string, string | null>;
  raidTrackedClanNameByTag: Map<string, string | null>;
}): string | null {
  const persistedRaidClanTag = normalizeClanTag(input.row.raidClanTag ?? "");
  const legacyMembershipClanName = sanitizeDisplayText(input.row.clanName);
  if (persistedRaidClanTag === input.raidClanTag) {
    return (
      sanitizeDisplayText(input.row.raidClanName) ??
      input.trackedClanNameByTag.get(input.raidClanTag) ??
      input.raidTrackedClanNameByTag.get(input.raidClanTag) ??
      null
    );
  }
  return (
    sanitizeDisplayText(input.row.raidClanName) ??
    input.trackedClanNameByTag.get(input.raidClanTag) ??
    input.raidTrackedClanNameByTag.get(input.raidClanTag) ??
    legacyMembershipClanName ??
    null
  );
}




