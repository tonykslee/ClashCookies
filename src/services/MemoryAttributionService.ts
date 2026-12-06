import { dozzleLog } from "../helper/dozzleLogger";

type NumericMetric = number | null;
type NumericRecord = Record<string, NumericMetric>;

export type MemoryAttributionQueueStatus = {
  queueDepth: number;
  interactiveQueueDepth: number;
  backgroundQueueDepth: number;
  inFlight: number;
};

export type MemoryAttributionSources = {
  discordClient?: unknown;
  queueStatus?: Partial<MemoryAttributionQueueStatus> | null;
  cacheSizes?: Record<string, unknown> | null;
};

export type MemoryAttributionSnapshot = {
  rssBytes: NumericMetric;
  heapUsedBytes: NumericMetric;
  heapTotalBytes: NumericMetric;
  externalBytes: NumericMetric;
  arrayBuffersBytes: NumericMetric;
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

export type MemoryAttributionMeasurement = {
  workload: MemoryAttributionWorkload;
  durationMs: number;
  observedSampleCount: number;
  peakConcurrentWorkloadCount: number;
  peakOverlapWorkloadCount: number;
  observedMaxRssBytes: NumericMetric;
  observedMaxHeapUsedBytes: NumericMetric;
  observedMaxHeapTotalBytes: NumericMetric;
  observedMaxExternalBytes: NumericMetric;
  observedMaxArrayBuffersBytes: NumericMetric;
};

export type MemoryAttributionScope = {
  complete: (sources?: MemoryAttributionSources) => MemoryAttributionMeasurement | null;
};

type SourceProvider = () => MemoryAttributionSources;
type SnapshotCapture = (sources: MemoryAttributionSources) => MemoryAttributionSnapshot;
type LogFunction = (message: string) => void;

type ActiveWorkload = {
  workload: MemoryAttributionWorkload;
  startedAtMs: number;
  before: MemoryAttributionSnapshot;
  observedMax: MemoryAttributionSnapshot;
  observedSampleCount: number;
  peakConcurrentWorkloadCount: number;
  peakOverlapWorkloadCount: number;
};

export type MemoryAttributionServiceOptions = {
  enabled?: boolean;
  sampleIntervalMs?: number;
  capture?: SnapshotCapture;
  log?: LogFunction;
  now?: () => number;
  setInterval?: typeof setInterval;
  clearInterval?: typeof clearInterval;
};

export type MemoryAttributionGuardResult<T> = {
  ran: boolean;
  value?: T;
};

function finiteNonNegativeInteger(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) return null;
  return Math.trunc(parsed);
}

function readSize(value: unknown): number | null {
  return finiteNonNegativeInteger((value as { size?: unknown } | null)?.size);
}

function readCacheSize(value: unknown): number | null {
  const cache = (value as { cache?: unknown } | null)?.cache;
  return readSize(cache);
}

function readCollectionValues(value: unknown): Iterable<unknown> | null {
  const collection = value as { values?: (() => IterableIterator<unknown>) | null } | null;
  if (typeof collection?.values !== "function") return null;
  return collection.values();
}

function addNullable(left: number | null, right: number | null): number | null {
  if (left === null || right === null) return null;
  return left + right;
}

function readBooleanMethod(value: unknown, methodName: "isTextBased" | "isThread"): boolean | null {
  const candidate = value as Record<string, unknown> | null;
  const method = candidate?.[methodName];
  if (typeof method !== "function") return null;
  try {
    return Boolean((method as () => unknown).call(value));
  } catch {
    return null;
  }
}

function countThreadChannels(channels: unknown): number | null {
  const values = readCollectionValues(channels);
  if (values === null) return null;
  let count = 0;
  for (const channel of values) {
    const isThread = readBooleanMethod(channel, "isThread");
    if (isThread === null) return null;
    if (isThread) count += 1;
  }
  return count;
}

function countMessageCaches(channels: Iterable<unknown> | null): number | null {
  if (channels === null) return null;
  let count = 0;
  for (const channel of channels) {
    const channelValue = channel as { messages?: unknown } | null;
    const isTextBased = readBooleanMethod(channel, "isTextBased");
    if (isTextBased === false) continue;
    const hasMessagesProperty =
      channelValue !== null && typeof channelValue === "object" && "messages" in channelValue;
    if (isTextBased === null && !hasMessagesProperty) {
      return null;
    }
    const messageCacheSize = readCacheSize(channelValue?.messages);
    if (messageCacheSize === null) return null;
    count += messageCacheSize;
  }
  return count;
}

/** Purpose: count only aggregate Discord cache cardinalities without retaining Discord objects. */
export function collectDiscordCacheCardinality(client: unknown): NumericRecord {
  const clientValue = client as {
    guilds?: unknown;
    users?: unknown;
    channels?: unknown;
  } | null;
  const guildCache = (clientValue?.guilds as { cache?: unknown } | null)?.cache;
  const channelCache = (clientValue?.channels as { cache?: unknown } | null)?.cache;
  const guilds = readCollectionValues(guildCache);
  const channels = readCollectionValues(channelCache);

  let guildMembers: number | null = guilds === null ? null : 0;
  let guildRoles: number | null = guilds === null ? null : 0;
  let guildChannels: number | null = guilds === null ? null : 0;
  let guildThreads: number | null = guilds === null ? null : 0;
  let guildPresences: number | null = guilds === null ? null : 0;
  if (guilds !== null) {
    for (const guild of guilds) {
      const guildValue = guild as {
        members?: unknown;
        roles?: unknown;
        channels?: unknown;
        presences?: unknown;
      };
      guildMembers = addNullable(guildMembers, readCacheSize(guildValue.members));
      guildRoles = addNullable(guildRoles, readCacheSize(guildValue.roles));
      guildChannels = addNullable(guildChannels, readCacheSize(guildValue.channels));
      guildThreads = addNullable(guildThreads, countThreadChannels((guildValue.channels as { cache?: unknown } | null)?.cache));
      guildPresences = addNullable(guildPresences, readCacheSize(guildValue.presences));
    }
  }

  const messageCaches = countMessageCaches(channels);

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

function unavailableSnapshot(): MemoryAttributionSnapshot {
  return {
    rssBytes: null,
    heapUsedBytes: null,
    heapTotalBytes: null,
    externalBytes: null,
    arrayBuffersBytes: null,
    discordCacheCardinality: {},
    cacheSizes: {},
    queueDepths: {},
  };
}

/** Purpose: capture non-overlapping labels for process memory plus bounded aggregate cache/queue evidence. */
export function captureMemoryAttributionSnapshot(
  sources: MemoryAttributionSources = {},
): MemoryAttributionSnapshot {
  let usage: Partial<NodeJS.MemoryUsage> = {};
  try {
    usage = process.memoryUsage();
  } catch {
    usage = {};
  }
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
    `${prefix}rss_bytes=${snapshot.rssBytes ?? "unavailable"}`,
    `${prefix}heap_used_bytes=${snapshot.heapUsedBytes ?? "unavailable"}`,
    `${prefix}heap_total_bytes=${snapshot.heapTotalBytes ?? "unavailable"}`,
    `${prefix}external_bytes=${snapshot.externalBytes ?? "unavailable"}`,
    `${prefix}array_buffers_bytes=${snapshot.arrayBuffersBytes ?? "unavailable"}`,
    `${prefix}discord_cache=${JSON.stringify(snapshot.discordCacheCardinality)}`,
    `${prefix}app_cache=${JSON.stringify(snapshot.cacheSizes)}`,
    `${prefix}queue=${JSON.stringify(snapshot.queueDepths)}`,
  ].join(" ");
}

function delta(left: number | null, right: number | null): number | "unavailable" {
  return left === null || right === null ? "unavailable" : right - left;
}

function formatDeltas(before: MemoryAttributionSnapshot, after: MemoryAttributionSnapshot): string {
  return [
    `delta_rss_bytes=${delta(before.rssBytes, after.rssBytes)}`,
    `delta_heap_used_bytes=${delta(before.heapUsedBytes, after.heapUsedBytes)}`,
    `delta_heap_total_bytes=${delta(before.heapTotalBytes, after.heapTotalBytes)}`,
    `delta_external_bytes=${delta(before.externalBytes, after.externalBytes)}`,
    `delta_array_buffers_bytes=${delta(before.arrayBuffersBytes, after.arrayBuffersBytes)}`,
  ].join(" ");
}

function parseEnabled(value: string | undefined): boolean {
  return value?.trim().toLowerCase() === "true";
}

function resolveSampleIntervalMs(value: number | undefined): number {
  const parsed = finiteNonNegativeInteger(value ?? process.env.MEMORY_ATTRIBUTION_SAMPLE_INTERVAL_MS);
  return Math.min(60 * 60 * 1000, Math.max(1000, parsed ?? 60 * 1000));
}

function maxMetric(left: number | null, right: number | null): number | null {
  if (left === null) return right;
  if (right === null) return left;
  return Math.max(left, right);
}

/** Purpose: emit bounded process samples while tracking overlapping scheduler execution. */
export class MemoryAttributionService {
  private static singleton: MemoryAttributionService | null = null;

  private readonly enabled: boolean;
  private readonly sampleIntervalMs: number;
  private readonly capture: SnapshotCapture;
  private readonly log: LogFunction;
  private readonly now: () => number;
  private readonly setIntervalFn: typeof setInterval;
  private readonly clearIntervalFn: typeof clearInterval;
  private readonly activeWorkloads = new Map<number, ActiveWorkload>();
  private nextWorkloadId = 1;
  private sampleCount = 0;
  private peakConcurrentWorkloads = 0;
  private sourceProvider: SourceProvider | null = null;
  private sampler: ReturnType<typeof setInterval> | null = null;

  constructor(options: MemoryAttributionServiceOptions = {}) {
    this.enabled = options.enabled ?? parseEnabled(process.env.MEMORY_ATTRIBUTION_ENABLED);
    this.sampleIntervalMs = resolveSampleIntervalMs(options.sampleIntervalMs);
    this.capture = options.capture ?? captureMemoryAttributionSnapshot;
    this.log = options.log ?? ((message) => dozzleLog.info(message));
    this.now = options.now ?? Date.now;
    this.setIntervalFn = options.setInterval ?? setInterval;
    this.clearIntervalFn = options.clearInterval ?? clearInterval;
  }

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

  /** Purpose: start one process-wide sampler; disabled diagnostics do no capture or logging. */
  startSampler(sources: MemoryAttributionSources = {}): void {
    if (!this.enabled || this.sampler !== null) return;
    this.sampleNow(sources);
    try {
      this.sampler = this.setIntervalFn(() => {
        this.sampleNow();
      }, this.sampleIntervalMs);
    } catch {
      this.sampler = null;
    }
  }

  stopSampler(): void {
    if (this.sampler === null) return;
    try {
      this.clearIntervalFn(this.sampler);
    } catch {
      // Diagnostics must never affect runtime shutdown or scheduler progress.
    }
    this.sampler = null;
  }

  sampleNow(sources: MemoryAttributionSources = {}): MemoryAttributionSnapshot | null {
    if (!this.enabled) return null;
    const snapshot = this.captureSnapshot(sources);
    this.sampleCount += 1;
    if (this.activeWorkloads.size === 0) {
      this.safeLog(
        `[memory-attribution] event=sample phase=idle sample_count=${this.sampleCount} ${formatSnapshot("", snapshot)} note=idle_means_no_instrumented_workload_is_active_categories_are_not_additive`,
      );
      return snapshot;
    }
    for (const workload of this.activeWorkloads.values()) {
      workload.observedMax = this.mergeProcessMaxima(workload.observedMax, snapshot);
      workload.observedSampleCount += 1;
    }
    this.updateOverlapPeaks();
    return snapshot;
  }

  /** Purpose: expose aggregate tracker state for deterministic diagnostics tests. */
  getRuntimeDiagnostics(): Record<string, number | boolean> {
    return {
      enabled: this.enabled,
      activeWorkloadCount: this.activeWorkloads.size,
      peakConcurrentWorkloadCount: this.peakConcurrentWorkloads,
      sampleCount: this.sampleCount,
      samplerRunning: this.sampler !== null,
    };
  }

  /** Purpose: begin one bounded workload measurement after its poll guard has accepted execution. */
  beginWorkload(
    workload: MemoryAttributionWorkload,
    sources: MemoryAttributionSources = {},
  ): MemoryAttributionScope {
    if (!this.enabled) return { complete: () => null };
    const before = this.captureSnapshot(sources);
    const state: ActiveWorkload = {
      workload,
      startedAtMs: this.now(),
      before,
      observedMax: before,
      observedSampleCount: 0,
      peakConcurrentWorkloadCount: 0,
      peakOverlapWorkloadCount: 0,
    };
    const id = this.nextWorkloadId;
    this.nextWorkloadId += 1;
    this.activeWorkloads.set(id, state);
    this.updateOverlapPeaks();
    let completed = false;

    return {
      complete: (completionSources = {}) => {
        if (completed) return null;
        completed = true;
        let measurement: MemoryAttributionMeasurement | null = null;
        try {
          const after = this.captureSnapshot(completionSources);
          state.observedMax = this.mergeProcessMaxima(state.observedMax, after);
          measurement = {
            workload: state.workload,
            durationMs: Math.max(0, this.now() - state.startedAtMs),
            observedSampleCount: state.observedSampleCount,
            peakConcurrentWorkloadCount: state.peakConcurrentWorkloadCount,
            peakOverlapWorkloadCount: state.peakOverlapWorkloadCount,
            observedMaxRssBytes: state.observedMax.rssBytes,
            observedMaxHeapUsedBytes: state.observedMax.heapUsedBytes,
            observedMaxHeapTotalBytes: state.observedMax.heapTotalBytes,
            observedMaxExternalBytes: state.observedMax.externalBytes,
            observedMaxArrayBuffersBytes: state.observedMax.arrayBuffersBytes,
          };
          this.safeLog(
            `[memory-attribution] event=workload_complete workload=${state.workload} duration_ms=${measurement.durationMs} observed_sample_count=${measurement.observedSampleCount} peak_concurrent_workload_count=${measurement.peakConcurrentWorkloadCount} peak_overlap_workload_count=${measurement.peakOverlapWorkloadCount} ${formatSnapshot("before_", state.before)} ${formatSnapshot("after_", after)} observed_max_rss_bytes=${measurement.observedMaxRssBytes ?? "unavailable"} observed_max_heap_used_bytes=${measurement.observedMaxHeapUsedBytes ?? "unavailable"} observed_max_heap_total_bytes=${measurement.observedMaxHeapTotalBytes ?? "unavailable"} observed_max_external_bytes=${measurement.observedMaxExternalBytes ?? "unavailable"} observed_max_array_buffers_bytes=${measurement.observedMaxArrayBuffersBytes ?? "unavailable"} ${formatDeltas(state.before, after)} note=overlap_counts_cover_only_instrumented_workloads_categories_are_not_additive_and_observed_maxima_are_sampled`,
          );
        } catch {
          // Capture and logging are diagnostic-only and cannot mask the workload.
        } finally {
          this.activeWorkloads.delete(id);
        }
        return measurement;
      },
    };
  }

  private captureSnapshot(sources: MemoryAttributionSources): MemoryAttributionSnapshot {
    try {
      return this.capture(this.mergeSources(sources));
    } catch {
      return unavailableSnapshot();
    }
  }

  private safeLog(message: string): void {
    try {
      this.log(message);
    } catch {
      // Diagnostic logging is best effort and must not affect application work.
    }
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

  private mergeProcessMaxima(
    left: MemoryAttributionSnapshot,
    right: MemoryAttributionSnapshot,
  ): MemoryAttributionSnapshot {
    return {
      ...left,
      rssBytes: maxMetric(left.rssBytes, right.rssBytes),
      heapUsedBytes: maxMetric(left.heapUsedBytes, right.heapUsedBytes),
      heapTotalBytes: maxMetric(left.heapTotalBytes, right.heapTotalBytes),
      externalBytes: maxMetric(left.externalBytes, right.externalBytes),
      arrayBuffersBytes: maxMetric(left.arrayBuffersBytes, right.arrayBuffersBytes),
    };
  }

  private updateOverlapPeaks(): void {
    const activeCount = this.activeWorkloads.size;
    this.peakConcurrentWorkloads = Math.max(this.peakConcurrentWorkloads, activeCount);
    for (const workload of this.activeWorkloads.values()) {
      workload.peakConcurrentWorkloadCount = Math.max(workload.peakConcurrentWorkloadCount, activeCount);
      workload.peakOverlapWorkloadCount = Math.max(
        workload.peakOverlapWorkloadCount,
        Math.max(0, activeCount - 1),
      );
    }
  }
}

/** Purpose: keep memory scopes inside accepted poll-guard callbacks so skipped attempts are not measured. */
export async function runWithAcceptedMemoryWorkload<T>(
  runGuard: (execute: () => Promise<T>) => Promise<MemoryAttributionGuardResult<T>>,
  workload: MemoryAttributionWorkload,
  service: MemoryAttributionService,
  execute: () => Promise<T>,
): Promise<MemoryAttributionGuardResult<T>> {
  return runGuard(async () => {
    const scope = service.beginWorkload(workload);
    try {
      return await execute();
    } finally {
      scope.complete();
    }
  });
}
