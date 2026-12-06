import { describe, expect, it, vi } from "vitest";
import {
  captureMemoryAttributionSnapshot,
  collectDiscordCacheCardinality,
  MemoryAttributionService,
  runWithAcceptedMemoryWorkload,
  type MemoryAttributionSnapshot,
} from "../src/services/MemoryAttributionService";

function collection<T>(values: T[]): { size: number; values: () => IterableIterator<T> } {
  return {
    size: values.length,
    values: function* valuesIterator() {
      yield* values;
    },
  };
}

function snapshot(rssBytes: number): MemoryAttributionSnapshot {
  return {
    rssBytes,
    heapUsedBytes: rssBytes - 10,
    heapTotalBytes: rssBytes + 10,
    externalBytes: rssBytes + 20,
    arrayBuffersBytes: rssBytes + 30,
    discordCacheCardinality: {},
    cacheSizes: {},
    queueDepths: {},
  };
}

describe("MemoryAttributionService", () => {
  it("handles a realistic mixed Discord.js v14 channel cache", () => {
    const textChannel = {
      isTextBased: () => true,
      isThread: () => false,
      messages: { cache: collection([{}, {}]) },
    };
    const voiceChannel = {
      isTextBased: () => false,
      isThread: () => false,
    };
    const threadChannel = {
      isTextBased: () => true,
      isThread: () => true,
      messages: { cache: collection([{}]) },
    };
    const guildChannelCache = collection([textChannel, voiceChannel, threadChannel]);
    const client = {
      guilds: {
        cache: collection([
          {
            members: { cache: collection([{}, {}]) },
            roles: { cache: collection([{}]) },
            channels: { cache: guildChannelCache },
            presences: { cache: collection([{}, {}]) },
          },
        ]),
      },
      users: { cache: collection([{}, {}, {}]) },
      channels: { cache: guildChannelCache },
    };

    expect(collectDiscordCacheCardinality(client)).toEqual({
      discordGuilds: 1,
      discordUsers: 3,
      discordChannels: 3,
      discordGuildMembers: 2,
      discordGuildRoles: 1,
      discordGuildChannels: 3,
      discordGuildThreads: 1,
      discordGuildPresences: 2,
      discordMessageCaches: 3,
    });
  });

  it("does not claim thread counts when the Discord channel representation is unsupported", () => {
    const result = collectDiscordCacheCardinality({
      guilds: {
        cache: collection([
          {
            channels: { cache: collection([{}]) },
          },
        ]),
      },
      channels: { cache: collection([]) },
    });

    expect(result.discordGuildThreads).toBeNull();
    expect(result.discordMessageCaches).toBe(0);
  });

  it("keeps process memory categories separate and distinguishes unavailable from zero", () => {
    const snapshotWithValues = captureMemoryAttributionSnapshot({
      cacheSizes: { telemetryRollups: 4.8, invalid: -2 },
      queueStatus: {
        queueDepth: 0,
        interactiveQueueDepth: 1,
        backgroundQueueDepth: 2,
        inFlight: 1,
      },
    });
    const unavailable = captureMemoryAttributionSnapshot();

    expect(snapshotWithValues.rssBytes).toBeGreaterThanOrEqual(snapshotWithValues.heapUsedBytes!);
    expect(snapshotWithValues.heapTotalBytes).toBeGreaterThanOrEqual(snapshotWithValues.heapUsedBytes!);
    expect(snapshotWithValues.externalBytes).toBeGreaterThanOrEqual(0);
    expect(snapshotWithValues.arrayBuffersBytes).toBeGreaterThanOrEqual(0);
    expect(snapshotWithValues.cacheSizes).toEqual({ telemetryRollups: 4, invalid: null });
    expect(snapshotWithValues.queueDepths).toEqual({
      cocQueueDepth: 0,
      cocInteractiveQueueDepth: 1,
      cocBackgroundQueueDepth: 2,
      cocInFlight: 1,
    });
    expect(unavailable.discordCacheCardinality.discordGuilds).toBeNull();
    expect(unavailable.queueDepths.cocQueueDepth).toBeNull();
  });

  it("records a transient sampled peak between workload endpoints", () => {
    const captures = [snapshot(100), snapshot(300), snapshot(110)];
    const service = new MemoryAttributionService({
      enabled: true,
      capture: () => captures.shift() ?? snapshot(110),
      log: vi.fn(),
      now: (() => {
        const values = [0, 10];
        return () => values.shift() ?? 10;
      })(),
    });

    const scope = service.beginWorkload("activity_observe_cycle");
    service.sampleNow();
    const measurement = scope.complete();

    expect(measurement).toMatchObject({
      observedSampleCount: 1,
      observedMaxRssBytes: 300,
      observedMaxHeapUsedBytes: 290,
    });
  });

  it("tracks workload-specific concurrent overlap", () => {
    const service = new MemoryAttributionService({ enabled: true, capture: () => snapshot(100), log: vi.fn() });
    const activity = service.beginWorkload("activity_observe_cycle");
    const war = service.beginWorkload("war_event_poll_cycle");

    const activityMeasurement = activity.complete();
    const warMeasurement = war.complete();

    expect(activityMeasurement).toMatchObject({
      peakConcurrentWorkloadCount: 2,
      peakOverlapWorkloadCount: 1,
    });
    expect(warMeasurement).toMatchObject({
      peakConcurrentWorkloadCount: 2,
      peakOverlapWorkloadCount: 1,
    });
    expect(service.getRuntimeDiagnostics()).toMatchObject({
      activeWorkloadCount: 0,
      peakConcurrentWorkloadCount: 2,
    });
  });

  it("does not capture or log when diagnostics are disabled", () => {
    const capture = vi.fn(() => snapshot(100));
    const log = vi.fn();
    const service = new MemoryAttributionService({ enabled: false, capture, log });

    service.startSampler();
    const measurement = service.beginWorkload("activity_observe_cycle").complete();

    expect(measurement).toBeNull();
    expect(capture).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
    expect(service.getRuntimeDiagnostics()).toMatchObject({
      enabled: false,
      activeWorkloadCount: 0,
      sampleCount: 0,
      samplerRunning: false,
    });
  });

  it("defaults diagnostics to disabled when the opt-in flag is absent", () => {
    const previous = process.env.MEMORY_ATTRIBUTION_ENABLED;
    delete process.env.MEMORY_ATTRIBUTION_ENABLED;
    try {
      expect(new MemoryAttributionService().getRuntimeDiagnostics()).toMatchObject({ enabled: false });
    } finally {
      if (previous === undefined) delete process.env.MEMORY_ATTRIBUTION_ENABLED;
      else process.env.MEMORY_ATTRIBUTION_ENABLED = previous;
    }
  });

  it("isolates capture, sampler, and logger failures", async () => {
    const setInterval = vi.fn(() => 1 as unknown as ReturnType<typeof globalThis.setInterval>);
    const clearInterval = vi.fn();
    const service = new MemoryAttributionService({
      enabled: true,
      capture: () => {
        throw new Error("diagnostic source failed");
      },
      log: () => {
        throw new Error("diagnostic logger failed");
      },
      setInterval,
      clearInterval,
    });

    expect(() => service.startSampler()).not.toThrow();
    const scope = service.beginWorkload("activity_observe_cycle");
    expect(() => service.sampleNow()).not.toThrow();
    expect(() => scope.complete()).not.toThrow();
    await expect(
      runWithAcceptedMemoryWorkload(
        async (execute) => ({ ran: true, value: await execute() }),
        "war_event_poll_cycle",
        service,
        async () => {
          throw new Error("workload failed");
        },
      ),
    ).rejects.toThrow("workload failed");
    service.stopSampler();

    expect(setInterval).toHaveBeenCalledTimes(1);
    expect(clearInterval).toHaveBeenCalledTimes(1);
    expect(service.getRuntimeDiagnostics()).toMatchObject({ activeWorkloadCount: 0 });
  });

  it("does not measure a workload skipped by its poll guard", async () => {
    const capture = vi.fn(() => snapshot(100));
    const service = new MemoryAttributionService({ enabled: true, capture, log: vi.fn() });
    const execute = vi.fn(async () => "executed");
    const guard = vi.fn(async () => ({ ran: false }));

    const result = await runWithAcceptedMemoryWorkload(
      guard,
      "activity_observe_cycle",
      service,
      execute,
    );

    expect(result).toEqual({ ran: false });
    expect(execute).not.toHaveBeenCalled();
    expect(capture).not.toHaveBeenCalled();
    expect(service.getRuntimeDiagnostics()).toMatchObject({
      activeWorkloadCount: 0,
      peakConcurrentWorkloadCount: 0,
    });
  });
});
