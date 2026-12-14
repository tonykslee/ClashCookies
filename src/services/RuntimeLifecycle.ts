import { dozzleLog } from "../helper/dozzleLogger";
import { formatError } from "../helper/formatError";

/** Leaves room for cleanup inside Docker's default 10s stop grace period. */
export const SHUTDOWN_DRAIN_TIMEOUT_MS = 7_000;
export const SHUTDOWN_CLEANUP_STEP_TIMEOUT_MS = 1_000;
export const SHUTDOWN_HARD_DEADLINE_MS = 9_500;

export type ShutdownStep = { name: string; run: () => unknown };

export type ShutdownSummary = {
  drained: boolean;
  abandoned: number;
};

/** Purpose: own process startup/shutdown state, long-lived timers and in-flight work. */
export class RuntimeLifecycle {
  private startupComplete = false;
  private shuttingDown = false;
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  private readonly inFlight = new Set<Promise<unknown>>();
  private readonly intakeClosers: ShutdownStep[] = [];
  private shutdownResult: Promise<ShutdownSummary> | null = null;

  markStartupComplete(): void {
    this.startupComplete = true;
  }

  isStartupComplete(): boolean {
    return this.startupComplete;
  }

  isShuttingDown(): boolean {
    return this.shuttingDown;
  }

  /** Purpose: register one external intake source to close as soon as shutdown begins. */
  onIntakeClose(name: string, run: () => unknown): void {
    this.intakeClosers.push({ name, run });
  }

  /** Purpose: register an interval that shutdown clears; nothing is scheduled once shutting down. */
  setInterval(callback: () => void, intervalMs: number): ReturnType<typeof setInterval> {
    const timer = setInterval(callback, intervalMs);
    if (this.shuttingDown) clearInterval(timer);
    else this.timers.add(timer);
    return timer;
  }

  /** Purpose: register a one-shot timer that shutdown clears. */
  setTimeout(callback: () => void, delayMs: number): ReturnType<typeof setTimeout> {
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      callback();
    }, delayMs);
    if (this.shuttingDown) clearTimeout(timer);
    else this.timers.add(timer);
    return timer;
  }

  /** Purpose: make shutdown wait for work that is already running. */
  track<T>(work: Promise<T>): Promise<T> {
    this.inFlight.add(work);
    const done = () => {
      this.inFlight.delete(work);
    };
    void Promise.resolve(work).then(done, done);
    return work;
  }

  /** Purpose: start tracked background work, or skip it once shutdown has begun. */
  run<T>(work: () => T | Promise<T>): Promise<T | undefined> {
    if (this.shuttingDown) return Promise.resolve(undefined);
    let started: Promise<T>;
    try {
      started = Promise.resolve(work());
    } catch (error) {
      started = Promise.reject(error);
    }
    return this.track(started);
  }

  /** Purpose: wrap a Discord event handler so new events are ignored and running ones are drained. */
  intake<A extends unknown[]>(
    event: string,
    handler: (...args: A) => unknown,
  ): (...args: A) => Promise<unknown> {
    return (...args: A) => {
      const work = this.run(() => handler(...args));
      work.catch((error) => {
        dozzleLog.error(`[runtime] event=listener_failed listener=${event} error=${formatError(error)}`);
      });
      return work;
    };
  }

  /** Purpose: run the one shutdown sequence; repeated callers share the same result. */
  shutdown(input: {
    cleanup: ShutdownStep[];
    drainTimeoutMs?: number;
    stepTimeoutMs?: number;
  }): Promise<ShutdownSummary> {
    this.shutdownResult ??= this.runShutdown(input);
    return this.shutdownResult;
  }

  private async runShutdown(input: {
    cleanup: ShutdownStep[];
    drainTimeoutMs?: number;
    stepTimeoutMs?: number;
  }): Promise<ShutdownSummary> {
    // Set before anything asynchronous so readiness fails immediately.
    this.shuttingDown = true;

    for (const closer of this.intakeClosers) {
      void this.track(this.attempt(closer));
    }
    for (const timer of this.timers) {
      clearTimeout(timer);
    }
    this.timers.clear();

    const drained = await settlesWithin(
      this.drain(),
      input.drainTimeoutMs ?? SHUTDOWN_DRAIN_TIMEOUT_MS,
    );
    const abandoned = drained ? 0 : this.inFlight.size;
    if (!drained) {
      dozzleLog.warn(`[runtime] event=shutdown_drain_timeout abandoned=${abandoned}`);
    }

    const stepTimeoutMs = input.stepTimeoutMs ?? SHUTDOWN_CLEANUP_STEP_TIMEOUT_MS;
    for (const step of input.cleanup) {
      if (!(await settlesWithin(this.attempt(step), stepTimeoutMs))) {
        dozzleLog.warn(`[runtime] event=shutdown_step_timeout step=${step.name}`);
      }
    }
    return { drained, abandoned };
  }

  private async attempt(step: ShutdownStep): Promise<void> {
    try {
      await step.run();
    } catch (error) {
      dozzleLog.error(`[runtime] event=shutdown_step_failed step=${step.name} error=${formatError(error)}`);
    }
  }

  private async drain(): Promise<void> {
    while (this.inFlight.size > 0) {
      await Promise.allSettled([...this.inFlight]);
    }
  }
}

/** Purpose: wait for work no longer than the bound, reporting whether it finished. */
async function settlesWithin(work: Promise<unknown>, timeoutMs: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), timeoutMs);
  });
  try {
    return await Promise.race([work.then(() => true), timedOut]);
  } finally {
    clearTimeout(timer);
  }
}

/** Purpose: turn SIGTERM/SIGINT into one bounded shutdown followed by process exit. */
export function installShutdownSignalHandlers(input: {
  lifecycle: RuntimeLifecycle;
  cleanup: ShutdownStep[];
  signals?: Pick<NodeJS.Process, "on">;
  exit?: (code: number) => void;
  drainTimeoutMs?: number;
  hardDeadlineMs?: number;
}): void {
  const exit = input.exit ?? ((code: number) => process.exit(code));
  let started = false;
  const handle = (signal: string) => {
    if (started) return;
    started = true;
    dozzleLog.info(`[runtime] event=shutdown_start signal=${signal}`);
    const deadline = setTimeout(() => {
      dozzleLog.error("[runtime] event=shutdown_hard_deadline");
      exit(1);
    }, input.hardDeadlineMs ?? SHUTDOWN_HARD_DEADLINE_MS);
    void input.lifecycle
      .shutdown({ cleanup: input.cleanup, drainTimeoutMs: input.drainTimeoutMs })
      .then(
        (summary) => {
          clearTimeout(deadline);
          dozzleLog.info(
            `[runtime] event=shutdown_complete drained=${summary.drained} abandoned=${summary.abandoned}`,
          );
          exit(0);
        },
        (error) => {
          clearTimeout(deadline);
          dozzleLog.error(`[runtime] event=shutdown_failed error=${formatError(error)}`);
          exit(1);
        },
      );
  };
  const signals = input.signals ?? process;
  signals.on("SIGTERM", () => handle("SIGTERM"));
  signals.on("SIGINT", () => handle("SIGINT"));
}

export const runtimeLifecycle = new RuntimeLifecycle();
