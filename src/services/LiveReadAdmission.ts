import { cocRequestQueueService } from "./CoCRequestQueueService";

/**
 * Bounds on-demand game reads made for a member looking at their own accounts. All game requests share one paced
 * queue with the pollers, so a burst of new installs must be refused here, not queued: a refused read shows the stored
 * answer or "could not check", never a guess.
 */
export const LIVE_READS_PER_USER_PER_MINUTE = 30;
/**
 * The shared queue waits for each answer before the next request, so it sends an estimated 120 to 240 a minute, not the
 * 500 its spacing suggests. This is a quarter to half of that; pollers and server commands keep the rest.
 */
export const LIVE_READS_PER_MINUTE = 60;
/** Kept for player lookups when a minute starts, so profiles open first. What is not needed is freed as it passes. */
export const LIVE_LOOKUPS_RESERVED = 45;
/** About what the queue can answer before a waiting page gives up. */
export const LIVE_READS_IN_FLIGHT = 12;
/** War, CWL and raid checks may hold only this many of those places, so one CWL page cannot block lookups. */
export const LIVE_CHECKS_IN_FLIGHT = 8;
const WINDOW_MS = 60_000;
const MAX_TRACKED_USERS = 5_000;

export class LiveReadRefusedError extends Error {
  constructor() {
    super("Live game read refused: too much on-demand work right now");
    this.name = "LiveReadRefusedError";
  }
}

/** A player lookup opens a profile; a check fills in its war, CWL or raids. */
export type LiveReadKind = "player" | "check";

/** Passed down to every shared read. `admit` runs only when the answer is not already cached. */
export type LiveReadScope = {
  /** Returns a release callback, or null when the read may not start. */
  admit?: (kind: LiveReadKind) => (() => void) | null;
  /** When the answer being used was read, cached or new. */
  onRead?: (atMs: number) => void;
};

type Window = { startedAt: number; count: number };

export class LiveReadAdmission {
  private inFlight = 0;
  private checksInFlight = 0;
  private overall: Window = { startedAt: 0, count: 0 };
  private readonly byUser = new Map<string, Window>();

  constructor(private readonly queue: Pick<typeof cocRequestQueueService, "getStatus"> = cocRequestQueueService) {}

  resetForTest(): void {
    this.inFlight = 0;
    this.checksInFlight = 0;
    this.overall = { startedAt: 0, count: 0 };
    this.byUser.clear();
  }

  admit(discordUserId: string, kind: LiveReadKind, nowMs = Date.now()): (() => void) | null {
    const status = this.queue.getStatus();
    if (status.degraded || status.interactiveQueueDepth >= LIVE_READS_IN_FLIGHT) return null;
    if (this.inFlight >= LIVE_READS_IN_FLIGHT) return null;
    if (nowMs - this.overall.startedAt >= WINDOW_MS) this.overall = { startedAt: nowMs, count: 0 };
    if (this.overall.count >= LIVE_READS_PER_MINUTE) return null;
    if (kind === "check") {
      const reserved = LIVE_LOOKUPS_RESERVED * (1 - (nowMs - this.overall.startedAt) / WINDOW_MS);
      if (this.checksInFlight >= LIVE_CHECKS_IN_FLIGHT || this.overall.count + reserved >= LIVE_READS_PER_MINUTE) return null;
    }
    const user = this.userWindow(discordUserId, nowMs);
    if (user.count >= LIVE_READS_PER_USER_PER_MINUTE) return null;

    user.count += 1;
    this.overall.count += 1;
    if (kind === "check") this.checksInFlight += 1;
    this.inFlight += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.inFlight = Math.max(0, this.inFlight - 1);
      if (kind === "check") this.checksInFlight = Math.max(0, this.checksInFlight - 1);
    };
  }

  private userWindow(discordUserId: string, nowMs: number): Window {
    const known = this.byUser.get(discordUserId);
    if (known && nowMs - known.startedAt < WINDOW_MS) return known;
    // Re-inserted, so the map stays ordered by window start and the oldest goes first.
    this.byUser.delete(discordUserId);
    if (this.byUser.size >= MAX_TRACKED_USERS) evictOldest(this.byUser, MAX_TRACKED_USERS);
    const fresh = { startedAt: nowMs, count: 0 };
    this.byUser.set(discordUserId, fresh);
    return fresh;
  }
}

/** Purpose: make room for one entry. Clearing everything would drop shared reads in progress just when they matter. */
export function evictOldest(map: Map<string, unknown>, limit: number): void {
  while (map.size >= limit) {
    const oldest = map.keys().next();
    if (oldest.done) return;
    map.delete(oldest.value);
  }
}

/** Purpose: start a read only when allowed. Rejects without asking the game otherwise. */
export function startLiveRead<T>(scope: LiveReadScope | undefined, kind: LiveReadKind, read: () => Promise<T>): Promise<T> {
  if (!scope?.admit) return Promise.resolve().then(read);
  const release = scope.admit(kind);
  if (!release) return Promise.reject(new LiveReadRefusedError());
  return Promise.resolve().then(read).finally(release);
}

export const liveReadAdmission = new LiveReadAdmission();

/** Purpose: one member's reads for one page. `refused` tells "Dusk is busy" apart from "the game did not answer". */
export function memberLiveReads(discordUserId: string): LiveReadScope & { refused: boolean } {
  const reads = {
    refused: false,
    admit: (kind: LiveReadKind) => {
      const release = liveReadAdmission.admit(discordUserId, kind);
      if (!release) reads.refused = true;
      return release;
    },
  };
  return reads;
}
