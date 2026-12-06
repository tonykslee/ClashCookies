import { dozzleLog } from "../helper/dozzleLogger";

type NumericRecord = Record<string, number>;

export type MemoryAttributionQueueStatus = {
  queueDepth: number;
  interactiveQueueDepth: number;
  backgroundQueueDepth: number;
  inFlight: number;
};

export type MemoryAttributionSources = {
  discordClient?: unknown;
  queueStatus?: Partial<MemoryAttributionQueueStatus> | null;
  cacheSizes?: NumericRecord | null;
};

export type MemoryAttributionSnapshot = {
  rssBytes: number;
  heapUsedBytes: number;
  heapTotalBytes: number;
  externalBytes: number;
  arrayBuffersBytes: number;
  discordCacheCardinality: NumericRecord;
  cacheSizes: NumericRecord;
  queueDepths: NumericRecord;
};

export type MemoryAttributionWorkload =
  | "startup_baseline"
  | "activity_observe_cycle"
  | "war_event_poll_cycle"
  | "fwa_clans_catalog_sync"
  | "fwa_clan_members_sync"
  | "fwa_war_members_sweep"
  | "fwa_tracked_clan_wars_watch"
  | "fwa_global_clan_wars_sweep";

type MemoryAttributionScope = {
  complete: (sources?: MemoryAttributionSources) => void;
};

type SourceProvider = () => MemoryAttributionSources;

function finiteNonNegativeInteger(value: unknown): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) return 0;
  return Math.trunc(parsed);
}

function readSize(value: unknown): number {
  return finiteNonNegativeInteger((value as { size?: unknown } | null)?.size);
}

function readCacheSize(value: unknown): number {
  const cache = (value as { cache?: unknown } | null)?.cache;
  return readSize(cache);
}

function readCollectionValues(value: unknown): Iterable<unknown> {
  const collection = value as { values?: (() => IterableIterator<unknown>) | null } | null;
  if (typeof collection?.values !== "function") return [];
  return collection.values();
}

/** Purpose: count only aggregate Discord cache cardinalities without retaining Discord objects. */
export function collectDiscordCacheCardinality(client: unknown): NumericRecord {
  const clientValue = client as {
    guilds?: unknown;
    users?: unknown;
    channels?: unknown;
  } | null;
  const guilds = readCollectionValues((clientValue?.guilds as { cache?: unknown } | null)?.cache);
  const channels = readCollectionValues((clientValue?.channels as { cache?: unknown } | null)?.cache);

  let guildMembers = 0;
  let guildRoles = 0;
  let guildChannels = 0;
  let guildThreads = 0;
  let guildPresences = 0;
  for (const guild of guilds) {
    const guildValue = guild as {
      members?: unknown;
      roles?: unknown;
      channels?: unknown;
      threads?: unknown;
      presences?: unknown;
    };
    guildMembers += readCacheSize(guildValue.members);
    guildRoles += readCacheSize(guildValue.roles);
    guildChannels += readCacheSize(guildValue.channels);
    guildThreads += readCacheSize(guildValue.threads);
    guildPresences += readCacheSize(guildValue.presences);
  }

  let messageCaches = 0;
  for (const channel of channels) {
    messageCaches += readCacheSize((channel as { messages?: unknown }).messages);
  }

  return {
    discordGuilds: readCacheSize(clientValue?.guilds),
    discordUsers: readCacheSize(clientValue?.users),
    discordChannels: readCacheSize(clientValue?.channels),
    discordGuildMembers: guildMembers,
    discordGuildRoles: guildRoles,
    discordGuildChannels: guildChannels,
    discordGuildThreads: guildThreads,
    discordGuildPresences: guildPresences,
    discordMessageCaches: messageCaches,
  };
}

function normalizeNumericRecord(input: Record<string, unknown> | null | undefined): NumericRecord {
  const result: NumericRecord = {};
  for (const [key, value] of Object.entries(input ?? {}).slice(0, 32)) {
    const normalizedKey = String(key).trim().slice(0, 64);
    if (!normalizedKey) continue;
    result[normalizedKey] = finiteNonNegativeInteger(value);
  }
  return result;
}

/** Purpose: capture non-overlapping labels for process memory plus bounded aggregate cache/queue evidence. */
export function captureMemoryAttributionSnapshot(
  sources: MemoryAttributionSources = {},
): MemoryAttributionSnapshot {
  const usage = process.memoryUsage();
  let discordCacheCardinality: NumericRecord = {};
  try {
    discordCacheCardinality = collectDiscordCacheCardinality(sources.discordClient);
  } catch {
    discordCacheCardinality = {};
  }
  return {
    rssBytes: finiteNonNegativeInteger(usage.rss),
    heapUsedBytes: finiteNonNegativeInteger(usage.heapUsed),
    heapTotalBytes: finiteNonNegativeInteger(usage.heapTotal),
    externalBytes: finiteNonNegativeInteger(usage.external),
    arrayBuffersBytes: finiteNonNegativeInteger(usage.arrayBuffers),
    discordCacheCardinality,
    cacheSizes: normalizeNumericRecord(sources.cacheSizes),
    queueDepths: normalizeNumericRecord({
      cocQueueDepth: sources.queueStatus?.queueDepth,
      cocInteractiveQueueDepth: sources.queueStatus?.interactiveQueueDepth,
      cocBackgroundQueueDepth: sources.queueStatus?.backgroundQueueDepth,
      cocInFlight: sources.queueStatus?.inFlight,
    }),
  };
}

function formatSnapshot(prefix: string, snapshot: MemoryAttributionSnapshot): string {
  return [
    `${prefix}rss_bytes=${snapshot.rssBytes}`,
    `${prefix}heap_used_bytes=${snapshot.heapUsedBytes}`,
    `${prefix}heap_total_bytes=${snapshot.heapTotalBytes}`,
    `${prefix}external_bytes=${snapshot.externalBytes}`,
    `${prefix}array_buffers_bytes=${snapshot.arrayBuffersBytes}`,
    `${prefix}discord_cache=${JSON.stringify(snapshot.discordCacheCardinality)}`,
    `${prefix}app_cache=${JSON.stringify(snapshot.cacheSizes)}`,
    `${prefix}queue=${JSON.stringify(snapshot.queueDepths)}`,
  ].join(" ");
}

function formatDeltas(before: MemoryAttributionSnapshot, after: MemoryAttributionSnapshot): string {
  return [
    `delta_rss_bytes=${after.rssBytes - before.rssBytes}`,
    `delta_heap_used_bytes=${after.heapUsedBytes - before.heapUsedBytes}`,
    `delta_heap_total_bytes=${after.heapTotalBytes - before.heapTotalBytes}`,
    `delta_external_bytes=${after.externalBytes - before.externalBytes}`,
    `delta_array_buffers_bytes=${after.arrayBuffersBytes - before.arrayBuffersBytes}`,
  ].join(" ");
}

/** Purpose: emit bounded workload snapshots while tracking overlapping scheduler execution. */
export class MemoryAttributionService {
  private static singleton: MemoryAttributionService | null = null;

  private readonly activeWorkloads = new Map<MemoryAttributionWorkload, number>();
  private readonly sampleEvery = Math.max(
    1,
    finiteNonNegativeInteger(process.env.MEMORY_ATTRIBUTION_SAMPLE_EVERY) || 1,
  );
  private sampleCount = 0;
  private peakConcurrentWorkloads = 0;
  private sourceProvider: SourceProvider | null = null;

  static getInstance(): MemoryAttributionService {
    if (!MemoryAttributionService.singleton) {
      MemoryAttributionService.singleton = new MemoryAttributionService();
    }
    return MemoryAttributionService.singleton;
  }

  /** Purpose: supply existing runtime owners to every workload measurement without changing their behavior. */
  setSourceProvider(provider: SourceProvider | null): void {
    this.sourceProvider = provider;
  }

  /** Purpose: emit one startup snapshot using only aggregate numeric measurements. */
  logBaseline(sources: MemoryAttributionSources = {}): void {
    const snapshot = captureMemoryAttributionSnapshot(this.mergeSources(sources));
    dozzleLog.info(
      `[memory-attribution] event=baseline workload=startup_baseline active_workload_count=${this.totalActiveWorkloads()} peak_concurrent_workload_count=${this.peakConcurrentWorkloads} ${formatSnapshot("", snapshot)} note=rss_is_process_envelope_heap_total_includes_heap_used_array_buffers_are_reported_separately_and_may_be_in_external`,
    );
  }

  /** Purpose: expose aggregate tracker state for deterministic diagnostics tests. */
  getRuntimeDiagnostics(): Record<string, number> {
    return {
      activeWorkloadCount: this.totalActiveWorkloads(),
      peakConcurrentWorkloadCount: this.peakConcurrentWorkloads,
      sampleCount: this.sampleCount,
    };
  }

  /** Purpose: begin one bounded before/after workload measurement. */
  beginWorkload(
    workload: MemoryAttributionWorkload,
    sources: MemoryAttributionSources = {},
  ): MemoryAttributionScope {
    this.sampleCount += 1;
    const shouldLog = this.sampleCount % this.sampleEvery === 0;
    const startedAtMs = Date.now();
    const before = shouldLog
      ? captureMemoryAttributionSnapshot(this.mergeSources(sources))
      : null;
    const activeCount = this.incrementWorkload(workload);
    this.peakConcurrentWorkloads = Math.max(this.peakConcurrentWorkloads, activeCount);
    let completed = false;

    return {
      complete: (completionSources = {}) => {
        if (completed) return;
        completed = true;
        const remaining = this.decrementWorkload(workload);
        if (!shouldLog || !before) return;
        const after = captureMemoryAttributionSnapshot(this.mergeSources(completionSources));
        dozzleLog.info(
          `[memory-attribution] event=workload_complete workload=${workload} duration_ms=${Math.max(0, Date.now() - startedAtMs)} active_workload_count=${this.totalActiveWorkloads()} peak_concurrent_workload_count=${this.peakConcurrentWorkloads} ${formatSnapshot("before_", before)} ${formatSnapshot("after_", after)} ${formatDeltas(before, after)} remaining_workload_count=${remaining} note=categories_are_not_additive`,
        );
      },
    };
  }

  private mergeSources(sources: MemoryAttributionSources): MemoryAttributionSources {
    let defaults: MemoryAttributionSources = {};
    try {
      defaults = this.sourceProvider?.() ?? {};
    } catch {
      defaults = {};
    }
    return {
      ...defaults,
      ...sources,
      cacheSizes: {
        ...(defaults.cacheSizes ?? {}),
        ...(sources.cacheSizes ?? {}),
      },
      queueStatus: sources.queueStatus ?? defaults.queueStatus ?? null,
      discordClient: sources.discordClient ?? defaults.discordClient,
    };
  }

  private incrementWorkload(workload: MemoryAttributionWorkload): number {
    this.activeWorkloads.set(workload, (this.activeWorkloads.get(workload) ?? 0) + 1);
    return this.totalActiveWorkloads();
  }

  private decrementWorkload(workload: MemoryAttributionWorkload): number {
    const next = Math.max(0, (this.activeWorkloads.get(workload) ?? 1) - 1);
    if (next === 0) this.activeWorkloads.delete(workload);
    else this.activeWorkloads.set(workload, next);
    return this.totalActiveWorkloads();
  }

  private totalActiveWorkloads(): number {
    let total = 0;
    for (const count of this.activeWorkloads.values()) total += count;
    return total;
  }
}

