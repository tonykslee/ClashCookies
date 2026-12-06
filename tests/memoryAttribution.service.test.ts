import { describe, expect, it } from "vitest";
import {
  captureMemoryAttributionSnapshot,
  collectDiscordCacheCardinality,
  MemoryAttributionService,
} from "../src/services/MemoryAttributionService";

function collection<T>(values: T[]): { size: number; values: () => IterableIterator<T> } {
  return {
    size: values.length,
    values: function* valuesIterator() {
      yield* values;
    },
  };
}

describe("MemoryAttributionService", () => {
  it("reports aggregate Discord cache cardinality without exposing entries", () => {
    const client = {
      guilds: {
        cache: collection([
          {
            members: { cache: collection([{}, {}]) },
            roles: { cache: collection([{}]) },
            channels: { cache: collection([{}, {}]) },
            threads: { cache: collection([{}]) },
            presences: { cache: collection([{}, {}]) },
          },
        ]),
      },
      users: { cache: collection([{}, {}, {}]) },
      channels: {
        cache: collection([
          { messages: { cache: collection([{}, {}]) } },
          { messages: { cache: collection([{}]) } },
        ]),
      },
    };

    expect(collectDiscordCacheCardinality(client)).toEqual({
      discordGuilds: 1,
      discordUsers: 3,
      discordChannels: 2,
      discordGuildMembers: 2,
      discordGuildRoles: 1,
      discordGuildChannels: 2,
      discordGuildThreads: 1,
      discordGuildPresences: 2,
      discordMessageCaches: 3,
    });
  });

  it("keeps process memory categories separate and normalizes numeric sources", () => {
    const snapshot = captureMemoryAttributionSnapshot({
      cacheSizes: {
        telemetryRollups: 4.8,
        invalid: -2,
      },
      queueStatus: {
        queueDepth: 3,
        interactiveQueueDepth: 1,
        backgroundQueueDepth: 2,
        inFlight: 1,
      },
    });

    expect(snapshot.rssBytes).toBeGreaterThanOrEqual(snapshot.heapUsedBytes);
    expect(snapshot.heapTotalBytes).toBeGreaterThanOrEqual(snapshot.heapUsedBytes);
    expect(snapshot.externalBytes).toBeGreaterThanOrEqual(0);
    expect(snapshot.arrayBuffersBytes).toBeGreaterThanOrEqual(0);
    expect(snapshot.cacheSizes).toEqual({ telemetryRollups: 4, invalid: 0 });
    expect(snapshot.queueDepths).toEqual({
      cocQueueDepth: 3,
      cocInteractiveQueueDepth: 1,
      cocBackgroundQueueDepth: 2,
      cocInFlight: 1,
    });
  });

  it("tracks overlapping workload counts without retaining workload payloads", () => {
    const service = new MemoryAttributionService();
    const first = service.beginWorkload("activity_observe_cycle");
    const second = service.beginWorkload("war_event_poll_cycle");

    second.complete();
    first.complete();
    first.complete();

    expect(service.getRuntimeDiagnostics()).toMatchObject({
      activeWorkloadCount: 0,
      peakConcurrentWorkloadCount: 2,
      sampleCount: 2,
    });
  });
});

