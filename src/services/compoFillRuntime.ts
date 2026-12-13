/**
 * Purpose: keep `/compo fill` from overwhelming the runtime (#2164): one expensive calculation at a time with a short
 * queue, identical work shared while it runs, and a small requester-scoped page cache. In-process only; nothing is
 * persisted and no reference population is retained.
 */
export const COMPO_FILL_RUNTIME_LIMITS = Object.freeze({
  maxActive: 1,
  maxWaiting: 4,
  maxCachedResults: 20,
  cacheTtlMs: 10 * 60 * 1000,
});

export class CompoFillBusyError extends Error {
  constructor() {
    super("Compo fill is busy with other requests. Try again in a moment.");
    this.name = "CompoFillBusyError";
  }
}

export type CompoFillRuntime<T> = Readonly<{
  /** Runs an expensive calculation in turn; callers with the same key while it is pending share its result. */
  run<R>(key: string | null, work: () => Promise<R>): Promise<R>;
  /** Joins an identical operation that is already running instead of starting another. Not queued. */
  share<R>(key: string, work: () => Promise<R>): Promise<R>;
  /** The retained result of one requester, or null once it is missing or too old. */
  recall(owner: string): T | null;
  remember(owner: string, value: T): void;
  forget(owner: string): void;
}>;

export function createCompoFillRuntime<T>(
  options: Partial<typeof COMPO_FILL_RUNTIME_LIMITS> & { now?: () => number } = {},
): CompoFillRuntime<T> {
  const limits = { ...COMPO_FILL_RUNTIME_LIMITS, ...options };
  const now = options.now ?? Date.now;
  const pending = new Map<string, Promise<unknown>>();
  /** Insertion order is age order: the first entry is evicted first. */
  const retained = new Map<string, { value: T; storedAt: number }>();
  const waiting: Array<() => void> = [];
  let active = 0;

  const share = <R>(key: string, work: () => Promise<R>): Promise<R> => {
    const running = pending.get(key) as Promise<R> | undefined;
    if (running) return running;
    const started = work().finally(() => pending.delete(key));
    pending.set(key, started);
    return started;
  };

  const inTurn = async <R>(work: () => Promise<R>): Promise<R> => {
    if (active >= limits.maxActive) {
      if (waiting.length >= limits.maxWaiting) throw new CompoFillBusyError();
      // The finishing calculation hands over its place, so the count does not change.
      await new Promise<void>((resolve) => waiting.push(resolve));
    } else {
      active += 1;
    }
    try {
      return await work();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active -= 1;
    }
  };

  return {
    run: (key, work) => (key === null ? inTurn(work) : share(`run:${key}`, () => inTurn(work))),
    share: (key, work) => share(`share:${key}`, work),
    recall(owner) {
      const entry = retained.get(owner);
      if (!entry) return null;
      if (now() - entry.storedAt >= limits.cacheTtlMs) {
        retained.delete(owner);
        return null;
      }
      return entry.value;
    },
    remember(owner, value) {
      retained.delete(owner);
      retained.set(owner, { value, storedAt: now() });
      for (const oldest of retained.keys()) {
        if (retained.size <= limits.maxCachedResults) break;
        retained.delete(oldest);
      }
    },
    forget(owner) {
      retained.delete(owner);
    },
  };
}
