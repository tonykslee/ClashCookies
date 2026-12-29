import { formatError } from "../helper/formatError";
import { dozzleLog } from "../helper/dozzleLogger";
import {
  CoCKeyRejectedError,
  CoCMaintenanceError,
  CoCProviderPausedError,
  isCoCMaintenanceResponse,
  readRetryAfterMs,
} from "./CoCProviderError";
import type { CoCQueuePriority } from "./CoCQueueContext";
import type { TelemetryCommandContext } from "./telemetry/context";
import { TelemetryIngestService } from "./telemetry/ingest";

type CoCQueueTask<T> = {
  operation: string;
  detail?: string;
  priority: CoCQueuePriority;
  source: string;
  scheduledAtMs?: number | null;
  nextScheduledAtMs?: number | null;
  freshnessDeadlineMs?: number | null;
  requestTimeoutMs?: number | null;
  telemetryContext?: TelemetryCommandContext | null;
  run: (signal: AbortSignal) => Promise<T>;
};

type PendingCoCQueueTask<T> = CoCQueueTask<T> & {
  id: number;
  enqueuedAtMs: number;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
};

type CoCQueueStatus = {
  queueDepth: number;
  interactiveQueueDepth: number;
  backgroundQueueDepth: number;
  inFlight: number;
  penaltyMs: number;
  spacingMs: number;
  degraded: boolean;
  lastInteractiveWaitMs: number;
  lastBackgroundWaitMs: number;
  backgroundSkippedCount: number;
  interactiveDispatchedCount: number;
  backgroundDispatchedCount: number;
};

type BackgroundStaleness = {
  stale: boolean;
  reason: string;
  deadlineMs: number | null;
};

/** A command read waits out a provider pause only when this little of it remains. */
const MAX_INTERACTIVE_PAUSE_WAIT_MS = 10_000;

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function toPositiveInt(value: unknown, fallback: number): number {
  const parsed = Math.trunc(Number(value));
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return parsed;
}

function normalizeOptionalTimestamp(value: number | null | undefined): number | null {
  if (!Number.isFinite(value ?? NaN)) return null;
  return Math.max(0, Math.trunc(Number(value)));
}

function resolveHttpStatus(err: unknown): number | null {
  const asAny = err as any;
  const responseStatus = Number(asAny?.response?.status);
  if (Number.isFinite(responseStatus) && responseStatus > 0) {
    return Math.trunc(responseStatus);
  }
  const status = Number(asAny?.status);
  if (Number.isFinite(status) && status > 0) {
    return Math.trunc(status);
  }
  const message = String(asAny?.message ?? "");
  const cocStatus = message.match(/CoC API error\s+(\d{3})/i);
  if (cocStatus) return Math.trunc(Number(cocStatus[1]));
  const genericStatus = message.match(/HTTP[_\s](\d{3})/i);
  if (genericStatus) return Math.trunc(Number(genericStatus[1]));
  return null;
}

/** Purpose: map queue wait times to Dozzle-friendly verbosity without changing queue behavior. */
export function resolveCoCQueueLogLevelForTest(
  priority: CoCQueuePriority,
  waitMs: number,
): "trace" | "debug" | "warn" {
  if (priority === "interactive") {
    if (waitMs >= 30_000) return "warn";
    if (waitMs >= 5_000) return "debug";
    return "trace";
  }
  if (waitMs >= 60_000) return "warn";
  if (waitMs >= 10_000) return "debug";
  return "trace";
}

/** Purpose: signal one background queue task was intentionally skipped after becoming stale. */
export class CoCQueueSkippedError extends Error {
  readonly priority: CoCQueuePriority;
  readonly source: string;
  readonly operation: string;
  readonly waitMs: number;

  constructor(input: {
    priority: CoCQueuePriority;
    source: string;
    operation: string;
    waitMs: number;
    reason: string;
  }) {
    super(
      `CoC queue skipped ${input.priority} task ${input.operation} source=${input.source} reason=${input.reason} wait_ms=${input.waitMs}`,
    );
    this.name = "CoCQueueSkippedError";
    this.priority = input.priority;
    this.source = input.source;
    this.operation = input.operation;
    this.waitMs = input.waitMs;
  }
}

/** Purpose: identify one queue-skip error without leaking implementation details to callers. */
export function isCoCQueueSkippedError(err: unknown): err is CoCQueueSkippedError {
  return err instanceof CoCQueueSkippedError;
}

/** Purpose: refuse one interactive read because the waiting line is already at its limit. */
export class CoCQueueFullError extends Error {
  readonly operation: string;
  readonly source: string;
  readonly limit: number;
  readonly code = "COC_QUEUE_FULL";

  constructor(input: { operation: string; source: string; limit: number }) {
    super(
      `CoC queue is full (${input.limit} interactive reads waiting) operation=${input.operation} source=${input.source}`,
    );
    this.name = "CoCQueueFullError";
    this.operation = input.operation;
    this.source = input.source;
    this.limit = input.limit;
  }
}

/** Purpose: identify a request that exceeded its execution deadline after queue dispatch. */
export class CoCQueueRequestTimeoutError extends Error {
  readonly operation: string;
  readonly source: string;
  readonly timeoutMs: number;
  readonly code = "ETIMEDOUT";
  readonly timeout = true;
  readonly cause: unknown;

  constructor(input: {
    operation: string;
    source: string;
    timeoutMs: number;
    cause: unknown;
  }) {
    super(
      `CoC API request timed out after ${input.timeoutMs}ms operation=${input.operation} source=${input.source}`,
    );
    this.name = "CoCQueueRequestTimeoutError";
    this.operation = input.operation;
    this.source = input.source;
    this.timeoutMs = input.timeoutMs;
    this.cause = input.cause;
  }
}

/**
 * Purpose: provide one shared paced dispatcher for CoC API requests. Interactive work goes first, but
 * waiting background work receives one dispatch after every `interactiveBurst` interactive dispatches,
 * so sustained command demand cannot starve pollers. Spacing, backoff and single flight are unchanged.
 */
export class CoCRequestQueueService {
  private interactiveQueue: Array<PendingCoCQueueTask<unknown>> = [];
  private backgroundQueue: Array<PendingCoCQueueTask<unknown>> = [];
  private nextAllowedAtMs = 0;
  private inFlight = 0;
  private penaltyMs = 0;
  private lastRateLimitLogAtMs = 0;
  private lastDegradedDelayLogAtMs = 0;
  private lastRecoveredLogAtMs = 0;
  private lastQueueFullLogAtMs = 0;
  private pausedUntilMs = 0;
  private inMaintenance = false;
  private nextProbeAtMs = 0;
  private lastKeyRejectedLogAtMs = 0;
  private dispatchLoop: Promise<void> | null = null;
  private interactiveDispatchesWhileBackgroundWaited = 0;
  private nextTaskId = 1;
  private lastInteractiveWaitMs = 0;
  private lastBackgroundWaitMs = 0;
  private backgroundSkippedCount = 0;
  private interactiveDispatchedCount = 0;
  private backgroundDispatchedCount = 0;
  private readonly telemetryIngest = TelemetryIngestService.getInstance();

  private readonly baseSpacingMs = toPositiveInt(
    process.env.COC_REQUEST_QUEUE_BASE_SPACING_MS,
    120,
  );
  private readonly interactiveBurst = toPositiveInt(
    process.env.COC_REQUEST_QUEUE_INTERACTIVE_BURST,
    4,
  );
  private readonly maxInteractiveQueued = toPositiveInt(
    process.env.COC_REQUEST_QUEUE_MAX_INTERACTIVE,
    1000,
  );
  private readonly maintenanceProbeMs = toPositiveInt(
    process.env.COC_REQUEST_QUEUE_MAINTENANCE_PROBE_MS,
    30_000,
  );
  private readonly maxPenaltyMs = toPositiveInt(
    process.env.COC_REQUEST_QUEUE_MAX_PENALTY_MS,
    8000,
  );
  private readonly min429PenaltyMs = toPositiveInt(
    process.env.COC_REQUEST_QUEUE_MIN_429_PENALTY_MS,
    1000,
  );
  private readonly recoveryStepMs = toPositiveInt(
    process.env.COC_REQUEST_QUEUE_RECOVERY_STEP_MS,
    100,
  );
  private readonly degradedDelayLogIntervalMs = toPositiveInt(
    process.env.COC_REQUEST_QUEUE_DEGRADED_DELAY_LOG_INTERVAL_MS,
    15_000,
  );
  private readonly rateLimitLogIntervalMs = toPositiveInt(
    process.env.COC_REQUEST_QUEUE_RATE_LIMIT_LOG_INTERVAL_MS,
    10_000,
  );

  /** Purpose: enqueue one CoC-bound request under interactive-first dispatch and shared pacing. */
  async enqueue<T>(task: CoCQueueTask<T>): Promise<T> {
    const priority = task.priority;
    const source = String(task.source ?? "").trim();
    if (priority !== "interactive" && priority !== "background") {
      throw new Error(`COC_QUEUE_PRIORITY_INVALID:${String(task.priority)}`);
    }
    if (!source) {
      throw new Error(`COC_QUEUE_SOURCE_REQUIRED:${task.operation}`);
    }

    return new Promise<T>((resolve, reject) => {
      const pending: PendingCoCQueueTask<T> = {
        ...task,
        source,
        scheduledAtMs: normalizeOptionalTimestamp(task.scheduledAtMs),
        nextScheduledAtMs: normalizeOptionalTimestamp(task.nextScheduledAtMs),
        freshnessDeadlineMs: normalizeOptionalTimestamp(task.freshnessDeadlineMs),
        id: this.nextTaskId++,
        enqueuedAtMs: Date.now(),
        resolve,
        reject,
      };

      if (this.isHeldForMaintenance()) {
        reject(new CoCMaintenanceError());
        return;
      }

      if (priority === "interactive" && this.isPauseTooLongToWait()) {
        reject(new CoCProviderPausedError());
        return;
      }

      if (priority === "interactive") {
        if (this.interactiveQueue.length >= this.maxInteractiveQueued) {
          this.dropExpiredInteractive();
        }
        if (this.interactiveQueue.length >= this.maxInteractiveQueued) {
          this.refuseQueueFull(pending as PendingCoCQueueTask<unknown>);
          return;
        }
        this.interactiveQueue.push(pending as PendingCoCQueueTask<unknown>);
      } else {
        this.backgroundQueue.push(pending as PendingCoCQueueTask<unknown>);
      }

      dozzleLog.trace(
        `[coc-queue] event=enqueue priority=${priority} source=${source} operation=${task.operation} detail=${task.detail ?? "none"} interactive_depth=${this.interactiveQueue.length} background_depth=${this.backgroundQueue.length} in_flight=${this.inFlight}`,
      );
      this.ensureDispatchLoop();
    });
  }

  /** Purpose: expose queue health for guarded command/poller behavior during upstream throttling. */
  getStatus(): CoCQueueStatus {
    const interactiveQueueDepth = this.interactiveQueue.length;
    const backgroundQueueDepth = this.backgroundQueue.length;
    return {
      queueDepth: interactiveQueueDepth + backgroundQueueDepth,
      interactiveQueueDepth,
      backgroundQueueDepth,
      inFlight: this.inFlight,
      penaltyMs: this.penaltyMs,
      spacingMs: this.currentSpacingMs(),
      degraded: this.penaltyMs > 0 || this.inMaintenance || this.pausedUntilMs > Date.now(),
      lastInteractiveWaitMs: this.lastInteractiveWaitMs,
      lastBackgroundWaitMs: this.lastBackgroundWaitMs,
      backgroundSkippedCount: this.backgroundSkippedCount,
      interactiveDispatchedCount: this.interactiveDispatchedCount,
      backgroundDispatchedCount: this.backgroundDispatchedCount,
    };
  }

  /** Purpose: provide deterministic reset hook for queue-focused tests. */
  resetForTest(): void {
    this.interactiveQueue = [];
    this.backgroundQueue = [];
    this.nextAllowedAtMs = 0;
    this.inFlight = 0;
    this.penaltyMs = 0;
    this.lastRateLimitLogAtMs = 0;
    this.lastDegradedDelayLogAtMs = 0;
    this.lastRecoveredLogAtMs = 0;
    this.lastQueueFullLogAtMs = 0;
    this.pausedUntilMs = 0;
    this.inMaintenance = false;
    this.nextProbeAtMs = 0;
    this.lastKeyRejectedLogAtMs = 0;
    this.dispatchLoop = null;
    this.interactiveDispatchesWhileBackgroundWaited = 0;
    this.nextTaskId = 1;
    this.lastInteractiveWaitMs = 0;
    this.lastBackgroundWaitMs = 0;
    this.backgroundSkippedCount = 0;
    this.interactiveDispatchedCount = 0;
    this.backgroundDispatchedCount = 0;
  }

  private ensureDispatchLoop(): void {
    if (this.dispatchLoop) return;
    this.dispatchLoop = this.runDispatchLoop()
      .catch((err) => {
        dozzleLog.error(`[coc-queue] event=dispatcher_failed error=${formatError(err)}`);
      })
      .finally(() => {
        this.dispatchLoop = null;
        if (this.hasQueuedTasks()) {
          this.ensureDispatchLoop();
        }
      });
  }

  private async runDispatchLoop(): Promise<void> {
    while (this.hasQueuedTasks()) {
      await this.waitForDispatchTurn();
      const nextTask = this.pickNextDispatchableTask();
      if (!nextTask) {
        continue;
      }
      await this.executeTask(nextTask);
    }
  }

  private hasQueuedTasks(): boolean {
    return this.interactiveQueue.length > 0 || this.backgroundQueue.length > 0;
  }

  private currentSpacingMs(): number {
    return this.baseSpacingMs + this.penaltyMs;
  }

  private async waitForDispatchTurn(): Promise<void> {
    const now = Date.now();
    const delayMs = Math.max(0, this.nextAllowedAtMs - now, this.pausedUntilMs - now);
    if (delayMs <= 0) return;
    if (this.penaltyMs > 0) {
      this.logDegradedDelay(delayMs);
    }
    await sleep(delayMs);
  }

  private pickNextDispatchableTask(): PendingCoCQueueTask<unknown> | null {
    this.dropExpiredInteractiveHead();
    const backgroundTurnDue =
      this.interactiveDispatchesWhileBackgroundWaited >= this.interactiveBurst;
    if (this.interactiveQueue.length > 0 && !backgroundTurnDue) {
      return this.takeInteractive();
    }

    while (this.backgroundQueue.length > 0) {
      const next = this.backgroundQueue[0];
      const staleness = this.resolveBackgroundStaleness(next);
      if (!staleness.stale) {
        this.interactiveDispatchesWhileBackgroundWaited = 0;
        return this.backgroundQueue.shift() ?? null;
      }

      this.backgroundQueue.shift();
      this.noteSkipped(next, staleness);
    }

    // Every waiting background task was stale; the turn goes back to interactive work.
    return this.takeInteractive();
  }

  private takeInteractive(): PendingCoCQueueTask<unknown> | null {
    // Only interactive work that actually overtook waiting background work counts toward its turn.
    this.interactiveDispatchesWhileBackgroundWaited =
      this.backgroundQueue.length > 0 ? this.interactiveDispatchesWhileBackgroundWaited + 1 : 0;
    return this.interactiveQueue.shift() ?? null;
  }

  /** Purpose: an interactive read is skipped only when its caller gave it a deadline that has passed. */
  private isPastDeadline(task: PendingCoCQueueTask<unknown>): boolean {
    const deadlineMs = task.freshnessDeadlineMs ?? null;
    return deadlineMs !== null && Date.now() >= deadlineMs;
  }

  private dropExpiredInteractiveHead(): void {
    while (this.interactiveQueue.length > 0 && this.isPastDeadline(this.interactiveQueue[0])) {
      this.skipInteractive(this.interactiveQueue.shift()!);
    }
  }

  private dropExpiredInteractive(): void {
    const expired = this.interactiveQueue.filter((task) => this.isPastDeadline(task));
    if (expired.length === 0) return;
    this.interactiveQueue = this.interactiveQueue.filter((task) => !expired.includes(task));
    for (const task of expired) this.skipInteractive(task);
  }

  private skipInteractive(task: PendingCoCQueueTask<unknown>): void {
    this.noteSkipped(task, {
      stale: true,
      reason: "freshness_deadline_elapsed",
      deadlineMs: task.freshnessDeadlineMs ?? null,
    });
  }

  private refuseQueueFull(task: PendingCoCQueueTask<unknown>): void {
    const now = Date.now();
    if (now - this.lastQueueFullLogAtMs >= this.rateLimitLogIntervalMs) {
      this.lastQueueFullLogAtMs = now;
      dozzleLog.warn(
        `[coc-queue] event=queue_full source=${task.source} operation=${task.operation} limit=${this.maxInteractiveQueued} background_depth=${this.backgroundQueue.length}`,
      );
    }
    this.telemetryIngest.recordApiTiming({
      namespace: "coc_queue",
      operation: "queue_full",
      source: "api",
      status: "failure",
      durationMs: 0,
      errorCategory: "rate_limit",
      errorCode: "QUEUE_FULL",
    });
    task.reject(
      new CoCQueueFullError({
        operation: task.operation,
        source: task.source,
        limit: this.maxInteractiveQueued,
      }),
    );
  }

  private resolveBackgroundStaleness(task: PendingCoCQueueTask<unknown>): BackgroundStaleness {
    if (task.priority !== "background") {
      return { stale: false, reason: "not_background", deadlineMs: null };
    }

    const deadlineMs =
      normalizeOptionalTimestamp(task.freshnessDeadlineMs) ??
      normalizeOptionalTimestamp(task.nextScheduledAtMs);
    if (deadlineMs === null) {
      return { stale: false, reason: "no_deadline", deadlineMs: null };
    }
    if (Date.now() < deadlineMs) {
      return { stale: false, reason: "fresh", deadlineMs };
    }
    return {
      stale: true,
      reason:
        normalizeOptionalTimestamp(task.freshnessDeadlineMs) !== null
          ? "freshness_deadline_elapsed"
          : "next_scheduled_run_due",
      deadlineMs,
    };
  }

  private async executeTask(task: PendingCoCQueueTask<unknown>): Promise<void> {
    this.inFlight += 1;
    try {
      const waitMs = Math.max(0, Date.now() - task.enqueuedAtMs);
      this.noteDispatched(task, waitMs);
      const requestTimeoutMs =
        Number.isFinite(task.requestTimeoutMs ?? NaN) && (task.requestTimeoutMs ?? 0) > 0
          ? Math.trunc(task.requestTimeoutMs!)
          : null;
      const controller = new AbortController();
      let timedOut = false;
      const timeoutHandle = requestTimeoutMs
        ? setTimeout(() => {
            timedOut = true;
            controller.abort();
          }, requestTimeoutMs)
        : null;
      const startedAtMs = Date.now();
      try {
        const result = await task.run(controller.signal);
        this.recordProviderTiming(task, Date.now() - startedAtMs, "success");
        this.endMaintenance();
        this.noteSuccess();
        task.resolve(result);
      } catch (err) {
        const failure = timedOut
          ? new CoCQueueRequestTimeoutError({
              operation: task.operation,
              source: task.source,
              timeoutMs: requestTimeoutMs!,
              cause: err,
            })
          : err;
        this.recordProviderTiming(task, Date.now() - startedAtMs, "failure", resolveHttpStatus(failure), timedOut);
        this.noteFailure(failure, task);
        task.reject(failure);
      } finally {
        if (timeoutHandle) clearTimeout(timeoutHandle);
        this.nextAllowedAtMs =
          Math.max(this.nextAllowedAtMs, Date.now()) + this.currentSpacingMs();
      }
    } finally {
      this.inFlight = Math.max(0, this.inFlight - 1);
    }
  }

  private noteDispatched(task: PendingCoCQueueTask<unknown>, waitMs: number): void {
    if (task.priority === "interactive") {
      this.interactiveDispatchedCount += 1;
      this.lastInteractiveWaitMs = waitMs;
    } else {
      this.backgroundDispatchedCount += 1;
      this.lastBackgroundWaitMs = waitMs;
    }

    dozzleLog[resolveCoCQueueLogLevelForTest(task.priority, waitMs)](
      `[coc-queue] event=dispatch priority=${task.priority} source=${task.source} operation=${task.operation} detail=${task.detail ?? "none"} wait_ms=${waitMs} interactive_depth=${this.interactiveQueue.length} background_depth=${this.backgroundQueue.length} in_flight=${this.inFlight} penalty_ms=${this.penaltyMs} spacing_ms=${this.currentSpacingMs()}`,
    );
    this.recordDispatchTelemetry(task, waitMs);
  }

  /** Purpose: record the provider's share of a read's time, apart from its wait in the queue. */
  private recordProviderTiming(
    task: PendingCoCQueueTask<unknown>,
    durationMs: number,
    status: "success" | "failure",
    httpStatus: number | null = null,
    timeout = false,
  ): void {
    this.telemetryIngest.recordApiTiming({
      namespace: "coc_provider",
      operation: task.operation,
      source: "api",
      status,
      guildId: task.telemetryContext?.guildId ?? null,
      commandName: task.telemetryContext?.commandName ?? null,
      durationMs,
      errorCode: httpStatus ? `HTTP_${httpStatus}` : undefined,
      timeout,
    });
  }

  private noteSkipped(
    task: PendingCoCQueueTask<unknown>,
    staleness: BackgroundStaleness,
  ): void {
    const waitMs = Math.max(0, Date.now() - task.enqueuedAtMs);
    if (task.priority === "background") {
      this.backgroundSkippedCount += 1;
      this.lastBackgroundWaitMs = waitMs;
    }

    dozzleLog.warn(
      `[coc-queue] event=${task.priority}_skipped source=${task.source} operation=${task.operation} detail=${task.detail ?? "none"} wait_ms=${waitMs} reason=${staleness.reason} scheduled_at_ms=${task.scheduledAtMs ?? "none"} next_scheduled_at_ms=${task.nextScheduledAtMs ?? "none"} freshness_deadline_ms=${task.freshnessDeadlineMs ?? "none"} stale_deadline_ms=${staleness.deadlineMs ?? "none"} interactive_depth=${this.interactiveQueue.length} background_depth=${this.backgroundQueue.length}`,
    );
    this.telemetryIngest.recordApiTiming({
      namespace: "coc_queue",
      operation: `${task.priority}_skipped`,
      source: "api",
      status: "failure",
      durationMs: waitMs,
      errorCategory: "stale",
      errorCode:
        task.priority === "background" ? "BACKGROUND_STALE_SKIPPED" : "INTERACTIVE_DEADLINE_SKIPPED",
    });
    task.reject(
      new CoCQueueSkippedError({
        priority: task.priority,
        source: task.source,
        operation: task.operation,
        waitMs,
        reason: staleness.reason,
      }),
    );
  }

  private noteSuccess(): void {
    if (this.penaltyMs <= 0) return;
    const previousPenalty = this.penaltyMs;
    this.penaltyMs = Math.max(0, this.penaltyMs - this.recoveryStepMs);
    if (previousPenalty > 0 && this.penaltyMs === 0) {
      const now = Date.now();
      if (now - this.lastRecoveredLogAtMs >= this.rateLimitLogIntervalMs) {
        this.lastRecoveredLogAtMs = now;
        dozzleLog.info(
          `[coc-queue] event=recovered penalty_ms=0 spacing_ms=${this.currentSpacingMs()} interactive_depth=${this.interactiveQueue.length} background_depth=${this.backgroundQueue.length}`,
        );
        this.telemetryIngest.recordApiTiming({
          namespace: "coc_queue",
          operation: "recovered",
          source: "api",
          status: "success",
          durationMs: 0,
        });
      }
    }
  }

  private isPauseTooLongToWait(): boolean {
    return this.pausedUntilMs - Date.now() > MAX_INTERACTIVE_PAUSE_WAIT_MS;
  }

  /** Purpose: hold every new start until the provider allows one, and free waiting commands if that is long. */
  private pauseForProvider(retryAfterMs: number, status: number): void {
    const now = Date.now();
    const alreadyPaused = this.pausedUntilMs > now;
    // A later answer extends the one pause; pauses never add up.
    this.pausedUntilMs = Math.max(this.pausedUntilMs, now + retryAfterMs);
    if (!alreadyPaused) {
      dozzleLog.warn(
        `[coc-queue] event=provider_paused status=${status} pause_ms=${retryAfterMs} interactive_depth=${this.interactiveQueue.length} background_depth=${this.backgroundQueue.length}`,
      );
    }
    if (!this.isPauseTooLongToWait()) return;
    const waiting = this.interactiveQueue;
    this.interactiveQueue = [];
    for (const queued of waiting) queued.reject(new CoCProviderPausedError());
  }

  /** Purpose: during maintenance only one read at a time goes out, and only once a probe is due. */
  private isHeldForMaintenance(): boolean {
    if (!this.inMaintenance) return false;
    return Date.now() < this.nextProbeAtMs || this.inFlight > 0 || this.hasQueuedTasks();
  }

  private startMaintenance(err: unknown): void {
    const now = Date.now();
    this.nextProbeAtMs = now + (readRetryAfterMs(err, now) ?? this.maintenanceProbeMs);
    if (!this.inMaintenance) {
      this.inMaintenance = true;
      dozzleLog.warn(
        `[coc-queue] event=maintenance_started probe_in_ms=${this.nextProbeAtMs - now} dropped=${this.interactiveQueue.length + this.backgroundQueue.length}`,
      );
      this.telemetryIngest.recordApiTiming({
        namespace: "coc_queue",
        operation: "maintenance_started",
        source: "api",
        status: "failure",
        durationMs: 0,
        errorCategory: "upstream_api",
        errorCode: "HTTP_503",
      });
    }
    const waiting = [...this.interactiveQueue, ...this.backgroundQueue];
    this.interactiveQueue = [];
    this.backgroundQueue = [];
    for (const queued of waiting) queued.reject(new CoCMaintenanceError());
  }

  private endMaintenance(): void {
    if (!this.inMaintenance) return;
    this.inMaintenance = false;
    this.nextProbeAtMs = 0;
    dozzleLog.info("[coc-queue] event=maintenance_ended");
  }

  private noteKeyRejected(err: CoCKeyRejectedError, task: PendingCoCQueueTask<unknown>): void {
    const now = Date.now();
    if (now - this.lastKeyRejectedLogAtMs < this.rateLimitLogIntervalMs) return;
    this.lastKeyRejectedLogAtMs = now;
    dozzleLog.error(
      `[coc-queue] event=key_rejected reason=${err.reason} source=${task.source} operation=${task.operation}`,
    );
  }

  private noteFailure(err: unknown, task: PendingCoCQueueTask<unknown>): void {
    const status = resolveHttpStatus(err);
    if (isCoCMaintenanceResponse(err)) {
      this.startMaintenance(err);
      return;
    }
    if (err instanceof CoCKeyRejectedError) {
      this.endMaintenance();
      this.noteKeyRejected(err, task);
      return;
    }
    if (status !== null) {
      this.endMaintenance();
    } else if (this.inMaintenance) {
      // A probe that got no answer says nothing, so wait for the next one.
      this.nextProbeAtMs = Date.now() + this.maintenanceProbeMs;
    }
    if (status === 429 || status === 503) {
      const retryAfterMs = readRetryAfterMs(err, Date.now());
      if (retryAfterMs !== null) this.pauseForProvider(retryAfterMs, status);
    }
    if (status !== 429) return;

    const previousPenalty = this.penaltyMs;
    const raisedPenalty =
      previousPenalty <= 0
        ? this.min429PenaltyMs
        : Math.max(this.min429PenaltyMs, previousPenalty * 2);
    this.penaltyMs = Math.min(this.maxPenaltyMs, raisedPenalty);
    this.nextAllowedAtMs = Math.max(
      this.nextAllowedAtMs,
      Date.now() + this.penaltyMs,
    );

    const now = Date.now();
    if (
      this.penaltyMs !== previousPenalty ||
      now - this.lastRateLimitLogAtMs >= this.rateLimitLogIntervalMs
    ) {
      this.lastRateLimitLogAtMs = now;
      dozzleLog.warn(
        `[coc-queue] event=rate_limited status=429 priority=${task.priority} source=${task.source} operation=${task.operation} detail=${task.detail ?? "none"} penalty_ms=${this.penaltyMs} spacing_ms=${this.currentSpacingMs()} interactive_depth=${this.interactiveQueue.length} background_depth=${this.backgroundQueue.length} in_flight=${this.inFlight} error=${formatError(err)}`,
      );
      this.telemetryIngest.recordApiTiming({
        namespace: "coc_queue",
        operation: "rate_limited",
        source: "api",
        status: "failure",
        durationMs: this.penaltyMs,
        errorCategory: "rate_limit",
        errorCode: "HTTP_429",
      });
    }
  }

  private logDegradedDelay(delayMs: number): void {
    const now = Date.now();
    if (now - this.lastDegradedDelayLogAtMs < this.degradedDelayLogIntervalMs) {
      return;
    }
    this.lastDegradedDelayLogAtMs = now;
    const interactivePresent = this.interactiveQueue.length > 0;
    dozzleLog.warn(
      `[coc-queue] event=degraded_delay delay_ms=${delayMs} penalty_ms=${this.penaltyMs} spacing_ms=${this.currentSpacingMs()} interactive_depth=${this.interactiveQueue.length} background_depth=${this.backgroundQueue.length} in_flight=${this.inFlight} interactive_present=${interactivePresent}`,
    );
    this.telemetryIngest.recordApiTiming({
      namespace: "coc_queue",
      operation: interactivePresent ? "interactive_degraded_wait" : "background_degraded_wait",
      source: "api",
      status: "failure",
      durationMs: delayMs,
      timeout: false,
    });
  }

  private recordDispatchTelemetry(task: PendingCoCQueueTask<unknown>, waitMs: number): void {
    const telemetry = task.telemetryContext ?? null;
    this.telemetryIngest.recordApiTiming({
      namespace: "coc_queue",
      operation: task.priority === "interactive" ? "interactive_wait" : "background_wait",
      source: "api",
      status: "success",
      guildId: telemetry?.guildId ?? null,
      commandName: telemetry?.commandName ?? null,
      durationMs: waitMs,
    });

    if (!telemetry || task.priority !== "interactive") {
      return;
    }
    this.telemetryIngest.recordStageTiming({
      stage: "coc_queue_wait",
      status: "success",
      guildId: telemetry.guildId,
      commandName: telemetry.commandName,
      subcommand: telemetry.subcommand,
      runId: telemetry.runId,
      durationMs: waitMs,
    });
  }
}

export const cocRequestQueueService = new CoCRequestQueueService();
