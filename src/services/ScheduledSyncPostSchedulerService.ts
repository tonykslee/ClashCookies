import { runtimeLifecycle } from "./RuntimeLifecycle";
import { type Client } from "discord.js";
import { formatError } from "../helper/formatError";
import { dozzleLog } from "../helper/dozzleLogger";
import { isMirrorPollingMode } from "./PollingModeService";
import {
  botPollJobStatusService,
  type BotPollJobStatusService,
} from "./BotPollJobStatusService";
import { SyncClanGoalService } from "./SyncClanGoalService";
import { SyncRetrospectiveAutoPostService } from "./SyncRetrospectiveAutoPostService";
import { SyncRetrospectiveClanPostService } from "./SyncRetrospectiveClanPostService";
import {
  clanHomeMembershipService as defaultClanHomeMembershipService,
  type ClanHomeMembershipService,
} from "./ClanHomeMembershipService";
import { HomeAwaySyncAlertService } from "./HomeAwaySyncAlertService";
import { transferSwapService, type TransferSwapService } from "./TransferSwapService";

export const DEFAULT_SCHEDULED_SYNC_POST_INTERVAL_MS = 15 * 1000;
export const SCHEDULED_SYNC_POST_SCHEDULER_JOB_KEY = "scheduled_sync_post_scheduler";
export const SCHEDULED_SYNC_POST_SCHEDULER_DISPLAY_NAME = "Sync follow-up scheduler";

export type ScheduledSyncPostSchedulerStartResult =
  | { started: true }
  | { started: false; reason: "already_started" | "mirror" };

export type ScheduledSyncPostSchedulerCounts = {
  scanned: number;
  due: number;
  claimed: number;
  published: number;
  retried: number;
  expired: number;
  failed: number;
  skipped: number;
};

function zeroCounts(): ScheduledSyncPostSchedulerCounts {
  return {
    scanned: 0,
    due: 0,
    claimed: 0,
    published: 0,
    retried: 0,
    expired: 0,
    failed: 0,
    skipped: 0,
  };
}

/** Purpose: poll the existing sync follow-ups independently of Discord readiness publication. */
export class ScheduledSyncPostSchedulerService {
  private timer: ReturnType<typeof setInterval> | null = null;
  private inFlight = false;

  constructor(
    client: Client,
    private readonly intervalMs: number = DEFAULT_SCHEDULED_SYNC_POST_INTERVAL_MS,
    private readonly statusService: BotPollJobStatusService = botPollJobStatusService,
    private readonly syncClanGoalService: Pick<SyncClanGoalService, "runCycle"> =
      new SyncClanGoalService(client),
    private readonly syncRetrospectiveAutoPostService: Pick<SyncRetrospectiveAutoPostService, "runCycle"> =
      new SyncRetrospectiveAutoPostService(client),
    private readonly clanHomeMembershipService: Pick<ClanHomeMembershipService, "reconcileLatestExactBoundaries"> =
      defaultClanHomeMembershipService,
    private readonly homeAwaySyncAlertService: Pick<HomeAwaySyncAlertService, "runCycle"> =
      new HomeAwaySyncAlertService(client),
    private readonly syncRetrospectiveClanPostService: Pick<SyncRetrospectiveClanPostService, "runCycle"> =
      new SyncRetrospectiveClanPostService(client),
    private readonly transferSwaps: Pick<TransferSwapService, "reconcile"> = transferSwapService,
  ) {}

  start(): ScheduledSyncPostSchedulerStartResult {
    dozzleLog.info(
      `[scheduled-readiness-post] scheduler_start_requested interval_ms=${this.intervalMs} has_timer=${Boolean(this.timer)}`,
    );

    if (isMirrorPollingMode(process.env)) {
      void this.statusService.markDisabled(SCHEDULED_SYNC_POST_SCHEDULER_JOB_KEY, {
        displayName: SCHEDULED_SYNC_POST_SCHEDULER_DISPLAY_NAME,
        intervalMs: this.intervalMs,
        metadata: { reason: "mirror" },
      }).catch((err) => {
        dozzleLog.warn(
          `[scheduled-readiness-post] status_update_failed job_key=${SCHEDULED_SYNC_POST_SCHEDULER_JOB_KEY} stage=disabled error=${formatError(err)}`,
        );
      });
      dozzleLog.info(
        "[polling-mode] event=poller_skipped job=scheduled_sync_post_scheduler mode=mirror",
      );
      return { started: false, reason: "mirror" };
    }

    if (this.timer) {
      dozzleLog.debug(
        `[scheduled-readiness-post] scheduler_start_skipped reason=already_started interval_ms=${this.intervalMs}`,
      );
      return { started: false, reason: "already_started" };
    }

    void runtimeLifecycle.run(() => this.runCycle()).catch((err) => {
      dozzleLog.error(`[scheduled-readiness-post] immediate_cycle_failed error=${formatError(err)}`);
    });
    this.timer = runtimeLifecycle.setInterval(() => {
      void runtimeLifecycle.run(() => this.runCycle()).catch((err) => {
        dozzleLog.error(`[scheduled-readiness-post] interval_cycle_failed error=${formatError(err)}`);
      });
    }, this.intervalMs);

    dozzleLog.info(`[scheduled-readiness-post] scheduler_started interval_ms=${this.intervalMs}`);
    return { started: true };
  }

  stop(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = null;
  }

  async runCycle(nowMs: number = Date.now()): Promise<ScheduledSyncPostSchedulerCounts> {
    if (this.inFlight) {
      dozzleLog.debug("[scheduled-readiness-post] cycle_skipped reason=in_flight");
      return zeroCounts();
    }
    if (isMirrorPollingMode(process.env)) {
      void this.statusService.markDisabled(SCHEDULED_SYNC_POST_SCHEDULER_JOB_KEY, {
        displayName: SCHEDULED_SYNC_POST_SCHEDULER_DISPLAY_NAME,
        intervalMs: this.intervalMs,
        metadata: { reason: "mirror" },
      }).catch((err) => {
        dozzleLog.warn(
          `[scheduled-readiness-post] status_update_failed job_key=${SCHEDULED_SYNC_POST_SCHEDULER_JOB_KEY} stage=disabled error=${formatError(err)}`,
        );
      });
      dozzleLog.info(
        "[polling-mode] event=poller_skipped job=scheduled_sync_post_scheduler mode=mirror",
      );
      return zeroCounts();
    }

    this.inFlight = true;
    const now = new Date(nowMs);
    try {
      await this.statusService.markStarted(SCHEDULED_SYNC_POST_SCHEDULER_JOB_KEY, {
        displayName: SCHEDULED_SYNC_POST_SCHEDULER_DISPLAY_NAME,
        intervalMs: this.intervalMs,
        nextDueAt: new Date(nowMs + this.intervalMs),
      }).catch((err) => {
        dozzleLog.warn(
          `[scheduled-readiness-post] status_update_failed job_key=${SCHEDULED_SYNC_POST_SCHEDULER_JOB_KEY} stage=started error=${formatError(err)}`,
        );
      });

      try {
        await this.syncClanGoalService.runCycle();
      } catch (err) {
        dozzleLog.error(
          `[scheduled-readiness-post] sync_clan_goal_cycle_failed error=${formatError(err)}`,
        );
      }

      // Before Home reconciliation and reminders, so both see verified and expired swaps.
      try {
        await this.transferSwaps.reconcile();
      } catch (err) {
        dozzleLog.error(`[scheduled-readiness-post] transfer_swap_reconciliation_failed error=${formatError(err)}`);
      }

      try {
        await this.clanHomeMembershipService.reconcileLatestExactBoundaries();
      } catch (err) {
        dozzleLog.error(
          `[scheduled-readiness-post] home_membership_reconciliation_failed error=${formatError(err)}`,
        );
      }

      try {
        await this.homeAwaySyncAlertService.runCycle(now);
      } catch (err) {
        dozzleLog.error(
          `[scheduled-readiness-post] home_away_sync_alert_cycle_failed error=${formatError(err)}`,
        );
      }

      try {
        await this.syncRetrospectiveAutoPostService.runCycle(now);
      } catch (err) {
        dozzleLog.error(
          `[scheduled-readiness-post] sync_retrospective_auto_post_cycle_failed error=${formatError(err)}`,
        );
      }

      try {
        await this.syncRetrospectiveClanPostService.runCycle(now);
      } catch (err) {
        dozzleLog.error(
          `[scheduled-readiness-post] sync_retrospective_clan_post_cycle_failed error=${formatError(err)}`,
        );
      }

      // Retained schedules still own exact timing for internal consumers. Phase 1 does not
      // claim, send, expire or replay the old T-2h readiness delivery rows.
      const counts = zeroCounts();
      await this.statusService.markSucceeded(SCHEDULED_SYNC_POST_SCHEDULER_JOB_KEY, {
        displayName: SCHEDULED_SYNC_POST_SCHEDULER_DISPLAY_NAME,
        intervalMs: this.intervalMs,
        nextDueAt: new Date(nowMs + this.intervalMs),
        metadata: { ...counts, scheduledReadinessDispatch: "disabled" },
      }).catch((err) => {
        dozzleLog.warn(
          `[scheduled-readiness-post] status_update_failed job_key=${SCHEDULED_SYNC_POST_SCHEDULER_JOB_KEY} stage=succeeded error=${formatError(err)}`,
        );
      });
      return counts;
    } catch (err) {
      dozzleLog.error(`[scheduled-readiness-post] cycle_failed error=${formatError(err)}`);
      await this.statusService.markFailed(SCHEDULED_SYNC_POST_SCHEDULER_JOB_KEY, err, {
        displayName: SCHEDULED_SYNC_POST_SCHEDULER_DISPLAY_NAME,
        intervalMs: this.intervalMs,
        nextDueAt: new Date(nowMs + this.intervalMs),
      }).catch((statusErr) => {
        dozzleLog.warn(
          `[scheduled-readiness-post] status_update_failed job_key=${SCHEDULED_SYNC_POST_SCHEDULER_JOB_KEY} stage=failed error=${formatError(statusErr)}`,
        );
      });
      throw err;
    } finally {
      this.inFlight = false;
    }
  }
}
