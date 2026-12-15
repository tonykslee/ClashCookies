import { runtimeLifecycle } from "./RuntimeLifecycle";
import { formatError } from "../helper/formatError";
import { isCoCQueueSkippedError } from "./CoCRequestQueueService";
import type { CollectionCycleOutcome } from "./CollectionCycleOutcome";
import {
  botPollJobStatusService,
  type BotPollJobStatusService,
} from "./BotPollJobStatusService";

type RunObservedCycle = (scheduledAtMs?: number) => Promise<CollectionCycleOutcome | void>;

export type ActivityObserveLoopStartArgs = {
  activePollingEnabled: boolean;
  intervalMinutes: number;
  intervalMs: number;
  initialObserveDelayMs: number;
  runObservedCycle: RunObservedCycle;
  statusService?: BotPollJobStatusService;
};

export type ActivityObserveLoopStartResult = {
  started: boolean;
};

const ACTIVITY_OBSERVE_JOB_KEY = "activity_observe_cycle";
const ACTIVITY_OBSERVE_DISPLAY_NAME = "Activity observe";

function scheduleObservedCycle(
  runObservedCycle: RunObservedCycle,
  statusService: BotPollJobStatusService,
  intervalMs: number,
  trigger: "startup" | "scheduled" | "delayed",
): void {
  const startedAtMs = Date.now();
  const nextDueAt = new Date(startedAtMs + intervalMs);
  void runtimeLifecycle.run(async () => {
    await statusService.markStarted(ACTIVITY_OBSERVE_JOB_KEY, {
      displayName: ACTIVITY_OBSERVE_DISPLAY_NAME,
      intervalMs,
      nextDueAt,
      metadata: {
        trigger,
      },
    }).catch((err) => {
      console.warn(
        `[activity-observe] status_update_failed job_key=${ACTIVITY_OBSERVE_JOB_KEY} stage=started error=${formatError(err)}`,
      );
    });

    try {
      const result = await runObservedCycle(startedAtMs);
      const status = {
        displayName: ACTIVITY_OBSERVE_DISPLAY_NAME,
        intervalMs,
        nextDueAt,
        metadata: {
          trigger,
          ...(result
            ? {
                outcome: result.outcome,
                reason: result.reason,
                requests: result.requests,
                coverage: result.coverage,
              }
            : {}),
        },
      };
      const stage = !result || result.outcome === "succeeded"
        ? "succeeded"
        : result.hasFailures
          ? "failed"
          : "skipped";
      const write =
        stage === "succeeded"
          ? statusService.markSucceeded(ACTIVITY_OBSERVE_JOB_KEY, status)
          : stage === "failed"
            ? statusService.markFailed(
                ACTIVITY_OBSERVE_JOB_KEY,
                new Error(`${result!.outcome}: ${result!.reason}`),
                status,
              )
            : statusService.markSkipped(ACTIVITY_OBSERVE_JOB_KEY, status);
      await write.catch((err) => {
        console.warn(
          `[activity-observe] status_update_failed job_key=${ACTIVITY_OBSERVE_JOB_KEY} stage=${stage} error=${formatError(err)}`,
        );
      });
    } catch (err) {
      if (isCoCQueueSkippedError(err)) {
        console.warn(`[activity-observe] ${trigger}_run_skipped reason=${err.message}`);
        await statusService.markSkipped(ACTIVITY_OBSERVE_JOB_KEY, {
          displayName: ACTIVITY_OBSERVE_DISPLAY_NAME,
          intervalMs,
          nextDueAt,
          metadata: {
            trigger,
            reason: err.message,
          },
        }).catch((statusErr) => {
          console.warn(
            `[activity-observe] status_update_failed job_key=${ACTIVITY_OBSERVE_JOB_KEY} stage=skipped error=${formatError(statusErr)}`,
          );
        });
        return;
      }

      console.error(`observeTrackedClans ${trigger} run failed: ${formatError(err)}`);
      await statusService.markFailed(ACTIVITY_OBSERVE_JOB_KEY, err, {
        displayName: ACTIVITY_OBSERVE_DISPLAY_NAME,
        intervalMs,
        nextDueAt,
        metadata: {
          trigger,
        },
      }).catch((statusErr) => {
        console.warn(
          `[activity-observe] status_update_failed job_key=${ACTIVITY_OBSERVE_JOB_KEY} stage=failed error=${formatError(statusErr)}`,
        );
      });
    }
  }).catch((err) => {
    console.error(
      `observeTrackedClans ${trigger} status wrapper failed: ${formatError(err)}`,
    );
  });
}

export function startActivityObserveLoop(
  args: ActivityObserveLoopStartArgs,
): ActivityObserveLoopStartResult {
  const statusService = args.statusService ?? botPollJobStatusService;
  if (!args.activePollingEnabled) {
    void statusService.markDisabled(ACTIVITY_OBSERVE_JOB_KEY, {
      displayName: ACTIVITY_OBSERVE_DISPLAY_NAME,
      intervalMs: args.intervalMs,
      metadata: { reason: "mirror" },
    }).catch((err) => {
      console.warn(
        `[activity-observe] status_update_failed job_key=${ACTIVITY_OBSERVE_JOB_KEY} stage=disabled error=${formatError(err)}`,
      );
    });
    console.log("[polling-mode] event=poller_skipped job=activity_observe_cycle mode=mirror");
    return { started: false };
  }

  const registerInterval = (): void => {
    runtimeLifecycle.setInterval(() => {
      scheduleObservedCycle(args.runObservedCycle, statusService, args.intervalMs, "scheduled");
    }, args.intervalMs);
  };

  if (args.initialObserveDelayMs === 0) {
    registerInterval();
    scheduleObservedCycle(args.runObservedCycle, statusService, args.intervalMs, "startup");
  } else {
    const initialObserveDelayMin = Math.ceil(args.initialObserveDelayMs / 60000);
    console.log(
      `Skipping startup activity observe run; next run in ${initialObserveDelayMin} minute(s).`,
    );
    runtimeLifecycle.setTimeout(() => {
      scheduleObservedCycle(args.runObservedCycle, statusService, args.intervalMs, "delayed");
      registerInterval();
    }, args.initialObserveDelayMs);
  }

  console.log(`Activity observe loop enabled (every ${args.intervalMinutes} minute(s)).`);
  return { started: true };
}
