/**
 * Deterministic synthetic workload for the shared CoC request queue. Requires vitest fake timers.
 * Every number here is an assumption for comparison between queue policies, not a production measurement.
 */
import { vi } from "vitest";
import {
  CoCQueueSkippedError,
  type CoCRequestQueueService,
} from "../../src/services/CoCRequestQueueService";
import type { CoCQueuePriority } from "../../src/services/CoCQueueContext";

const WAR_INTERVAL_MS = 15 * 60_000;
const OBSERVE_INTERVAL_MS = 30 * 60_000;
const CLANS = 8;
const MEMBERS_PER_CLAN = 25;
const WAR_PLAYER_CHUNK = 25;

export type WorkloadOptions = {
  /** Window in which pollers are scheduled and guilds issue commands. */
  durationMs: number;
  /** Guilds issuing commands at the same time, each waiting for its own reply before the next one. */
  guilds: number;
  /** Player reads in one command (for example one /accounts Refresh). */
  accountsPerCommand: number;
  /** Pause between one guild's reply and its next command. */
  thinkMs: number;
  latencyMinMs: number;
  latencyMaxMs: number;
  /** Every Nth upstream call answers 429. 0 disables. */
  rateLimitEveryNthCall?: number;
};

export type WorkloadResult = {
  upstreamCalls: number;
  maxCallsInAnySecond: number;
  minStartGapMs: number;
  /** Enqueues made while an identical request was still queued or in flight. */
  duplicateAcquisitions: number;
  interactive: {
    commands: number;
    commandP50Ms: number;
    commandP95Ms: number;
    requestWaitP95Ms: number;
    requestWaitMaxMs: number;
  };
  background: {
    requested: number;
    succeeded: number;
    skippedStale: number;
    /** Longest queue wait of a background request that was actually sent. */
    waitMaxMs: number;
    /** Longest stretch of the window with no background response while one was waiting. */
    longestStallMs: number;
    /** Schedule-to-last-response time of each war poll cycle that finished. */
    warCycleMs: number[];
    observeCycleMs: number[];
  };
};

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
}

/** Stable per-request latency so two queue policies see the same upstream. */
function latencyFor(key: string, nth: number, min: number, max: number): number {
  let hash = 2166136261;
  for (const char of `${key}:${nth}`) {
    hash = Math.imul(hash ^ char.charCodeAt(0), 16777619) >>> 0;
  }
  return min + (hash % (max - min + 1));
}

export async function runCoCQueueWorkload(
  queue: CoCRequestQueueService,
  options: WorkloadOptions,
): Promise<WorkloadResult> {
  const startedAtMs = Date.now();
  const endsAtMs = startedAtMs + options.durationMs;
  const starts: number[] = [];
  const occurrences = new Map<string, number>();
  const pendingKeys = new Map<string, number>();
  const interactiveWaits: number[] = [];
  const commandDurations: number[] = [];
  const backgroundWaits: number[] = [];
  const backgroundResponses: Array<{ enqueuedAtMs: number; doneAtMs: number }> = [];
  const warCycleMs: number[] = [];
  const observeCycleMs: number[] = [];
  let duplicateAcquisitions = 0;
  let requested = 0;
  let skippedStale = 0;
  let actorsRunning = 0;

  const request = async (
    priority: CoCQueuePriority,
    operation: string,
    tag: string,
    nextScheduledAtMs?: number,
  ): Promise<void> => {
    const key = `${operation}:${tag}`;
    const enqueuedAtMs = Date.now();
    if ((pendingKeys.get(key) ?? 0) > 0) duplicateAcquisitions += 1;
    pendingKeys.set(key, (pendingKeys.get(key) ?? 0) + 1);
    if (priority === "background") requested += 1;
    try {
      await queue.enqueue({
        operation,
        detail: `tag=${tag}`,
        priority,
        source: priority === "background" ? "synthetic_poller" : "synthetic_command",
        nextScheduledAtMs,
        run: () => {
          const now = Date.now();
          starts.push(now);
          (priority === "background" ? backgroundWaits : interactiveWaits).push(now - enqueuedAtMs);
          const nth = (occurrences.get(key) ?? 0) + 1;
          occurrences.set(key, nth);
          const latency = latencyFor(key, nth, options.latencyMinMs, options.latencyMaxMs);
          const everyNth = options.rateLimitEveryNthCall ?? 0;
          const throttled = everyNth > 0 && starts.length % everyNth === 0;
          return new Promise<void>((resolve, reject) =>
            setTimeout(
              () => (throttled ? reject({ status: 429, message: "throttled" }) : resolve()),
              latency,
            ),
          );
        },
      });
      if (priority === "background") {
        backgroundResponses.push({ enqueuedAtMs, doneAtMs: Date.now() });
      }
    } catch (err) {
      if (err instanceof CoCQueueSkippedError) skippedStale += 1;
      else if ((err as { status?: number }).status !== 429) throw err;
    } finally {
      pendingKeys.set(key, (pendingKeys.get(key) ?? 1) - 1);
    }
  };

  const track = (run: Promise<unknown>): void => {
    actorsRunning += 1;
    void run.finally(() => (actorsRunning -= 1));
  };

  const playerTag = (clan: number, member: number) => `P${clan}_${member}`;

  const warCycle = async (scheduledAtMs: number) => {
    const next = scheduledAtMs + WAR_INTERVAL_MS;
    for (let clan = 0; clan < CLANS; clan += 1) {
      await request("background", "getCurrentWar", `C${clan}`, next);
    }
    const players = Array.from({ length: CLANS * MEMBERS_PER_CLAN }, (_, i) =>
      playerTag(Math.floor(i / MEMBERS_PER_CLAN), i % MEMBERS_PER_CLAN),
    );
    for (let i = 0; i < players.length; i += WAR_PLAYER_CHUNK) {
      await Promise.all(
        players
          .slice(i, i + WAR_PLAYER_CHUNK)
          .map((tag) => request("background", "getPlayerRaw", tag, next)),
      );
    }
    warCycleMs.push(Date.now() - scheduledAtMs);
  };

  const observeCycle = async (scheduledAtMs: number) => {
    const next = scheduledAtMs + OBSERVE_INTERVAL_MS;
    for (let clan = 0; clan < CLANS; clan += 1) {
      await request("background", "getClan", `C${clan}`, next);
      for (let member = 0; member < MEMBERS_PER_CLAN; member += 1) {
        await request("background", "getPlayerRaw", playerTag(clan, member), next);
      }
    }
    observeCycleMs.push(Date.now() - scheduledAtMs);
  };

  // Overlap-guarded like pollCycleGuard: a tick is dropped while the previous cycle still runs.
  const poller = async (intervalMs: number, cycle: (at: number) => Promise<void>) => {
    let running: Promise<void> | null = null;
    while (Date.now() < endsAtMs) {
      if (!running) {
        running = cycle(Date.now()).finally(() => (running = null));
        track(running);
      }
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
  };

  const guild = async (index: number) => {
    let command = 0;
    while (Date.now() < endsAtMs) {
      const commandStartedAtMs = Date.now();
      // Guild members overlap the tracked rosters, and guild 0 and 1 share one alliance.
      const clan = (Math.max(0, index - 1) + command) % CLANS;
      await Promise.all(
        Array.from({ length: options.accountsPerCommand }, (_, member) =>
          request("interactive", "getPlayerRaw", playerTag(clan, member % MEMBERS_PER_CLAN)),
        ),
      );
      commandDurations.push(Date.now() - commandStartedAtMs);
      command += 1;
      await new Promise((resolve) => setTimeout(resolve, options.thinkMs));
    }
  };

  track(poller(WAR_INTERVAL_MS, warCycle));
  track(poller(OBSERVE_INTERVAL_MS, observeCycle));
  for (let index = 0; index < options.guilds; index += 1) track(guild(index));

  do {
    await vi.advanceTimersByTimeAsync(10_000);
  } while (actorsRunning > 0 || queue.getStatus().queueDepth > 0 || queue.getStatus().inFlight > 0);

  // Stall: time inside the demand window during which background work waited and none completed.
  let longestStallMs = 0;
  let lastProgressMs = startedAtMs;
  for (const response of backgroundResponses) {
    const waitingSinceMs = Math.max(lastProgressMs, response.enqueuedAtMs);
    longestStallMs = Math.max(longestStallMs, Math.min(response.doneAtMs, endsAtMs) - waitingSinceMs);
    lastProgressMs = response.doneAtMs;
  }

  let maxCallsInAnySecond = 0;
  let minStartGapMs = Number.POSITIVE_INFINITY;
  for (let i = 0, windowStart = 0; i < starts.length; i += 1) {
    while (starts[i] - starts[windowStart] >= 1_000) windowStart += 1;
    maxCallsInAnySecond = Math.max(maxCallsInAnySecond, i - windowStart + 1);
    if (i > 0) minStartGapMs = Math.min(minStartGapMs, starts[i] - starts[i - 1]);
  }

  return {
    upstreamCalls: starts.length,
    maxCallsInAnySecond,
    minStartGapMs,
    duplicateAcquisitions,
    interactive: {
      commands: commandDurations.length,
      commandP50Ms: percentile(commandDurations, 50),
      commandP95Ms: percentile(commandDurations, 95),
      requestWaitP95Ms: percentile(interactiveWaits, 95),
      requestWaitMaxMs: percentile(interactiveWaits, 100),
    },
    background: {
      requested,
      succeeded: backgroundResponses.length,
      skippedStale,
      waitMaxMs: percentile(backgroundWaits, 100),
      longestStallMs: Math.max(0, longestStallMs),
      warCycleMs,
      observeCycleMs,
    },
  };
}
