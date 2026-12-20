import { resolveDbcPlayerWeight } from "../helper/effectiveWeightResolution";
import { toPositiveCompoWeight } from "../helper/compoActualWeight";

export const WEIGHT_RESOLUTION_SHADOW_ENV = "DUSK_WEIGHT_RESOLUTION_SHADOW";

export type WeightResolutionShadowSource =
  | "FwaClanMemberCurrent"
  | "FwaPlayerCatalog"
  | "WeightInputDeferment"
  | "ExternalPlayerWeightCurrent"
  | "PlayerCurrent";

export type WeightResolutionShadowCandidate = {
  source: WeightResolutionShadowSource;
  weight: number | null;
  /** Actual source observation time, kept separate from when this copy was stored. */
  sourceObservedAt: Date | null;
  sourceObservedAtScope: "clan" | "unknown";
  /** Time recorded by this cache or row; this is not automatically an observation time. */
  recordedAt: Date | null;
  recordedAtKind: "ingested" | "manual_entry" | "cache_field" | "unknown";
  provenance: "clan_scope_only" | "cache_only" | "unknown";
};

export type WeightResolutionShadowTrace = {
  visible: { weight: number | null; source: string | null };
  shadow: { weight: number | null; source: string | null };
  candidates: WeightResolutionShadowCandidate[];
  difference: "none" | "value" | "source" | "value_and_source";
};

export type WeightResolutionShadowSummary = {
  accountCount: number;
  visibleSourceCounts: Partial<Record<WeightResolutionShadowSource | "unknown", number>>;
  shadowSourceCounts: Partial<Record<WeightResolutionShadowSource | "unknown", number>>;
  valueDifferences: number;
  sourceDifferences: number;
  externalWeightCurrentlyWinning: number;
  clanScopedFwaObservationTimeKnown: number;
  missingFwaObservationTime: number;
  missingDefermentObservationTime: number;
  cacheProvenanceUnknown: number;
};

export function isWeightResolutionShadowEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[WEIGHT_RESOLUTION_SHADOW_ENV] === "1";
}

/**
 * Purpose: compare today's visible account resolution with the DB-C shadow rule without changing
 * the returned value. FWA member evidence wins ties against deferment; an active deferment wins only
 * when it is higher. External and PlayerCurrent values are recorded as caches, not shadow sources.
 */
export function traceWeightResolutionShadow(input: {
  guildId?: string | null;
  clanTag?: string | null;
  visibleWeight: number | null;
  visibleSource: string | null;
  memberRowPresent: boolean;
  memberWeight: number | null;
  memberClanWeightSubmitDate: Date | null;
  memberIngestedAt: Date | null;
  catalogWeight: number | null;
  catalogIngestedAt: Date | null;
  deferredWeight: number | null;
  deferScopeKey?: string | null;
  deferRecordedAt?: Date | null;
  externalWeight: number | null;
  externalRecordedAt: Date | null;
  playerCurrentWeight: number | null;
  playerCurrentRecordedAt: Date | null;
}): WeightResolutionShadowTrace {
  const fwaWeight = input.memberRowPresent ? input.memberWeight : input.catalogWeight;
  const fwaSource: "FwaClanMemberCurrent" | "FwaPlayerCatalog" = input.memberRowPresent
    ? "FwaClanMemberCurrent"
    : "FwaPlayerCatalog";
  const resolution = resolveDbcPlayerWeight({
    guildId: input.guildId,
    clanTag: input.clanTag,
    fwaCandidates: [{ source: fwaSource, weight: fwaWeight, observedAt: input.memberRowPresent ? input.memberClanWeightSubmitDate : null, recordedAt: input.memberRowPresent ? input.memberIngestedAt : input.catalogIngestedAt, sourceContext: input.memberRowPresent ? input.clanTag ?? null : null, provenance: input.memberClanWeightSubmitDate ? "observed" : "unknown" }],
    deferments: input.deferredWeight === null ? [] : [{ source: "WeightInputDeferment", weight: input.deferredWeight, recordedAt: input.deferRecordedAt ?? null, provenance: "unknown", scopeKey: input.deferScopeKey ?? (input.guildId ? (input.clanTag ? `guild:${input.guildId}|clan:${input.clanTag.replace(/^#/, "")}` : `guild:${input.guildId}`) : "") }],
    external: { source: "ExternalPlayerWeightCurrent", weight: input.externalWeight, observedAt: input.externalRecordedAt, provenance: "recorded" },
    playerCurrent: { source: "PlayerCurrent", weight: input.playerCurrentWeight, observedAt: input.playerCurrentRecordedAt, provenance: "unknown" },
  });
  const candidates: WeightResolutionShadowCandidate[] = [
    {
      source: "FwaClanMemberCurrent",
      weight: toPositiveCompoWeight(input.memberWeight),
      sourceObservedAt: input.memberClanWeightSubmitDate,
      sourceObservedAtScope: input.memberClanWeightSubmitDate ? "clan" : "unknown",
      recordedAt: input.memberIngestedAt,
      recordedAtKind: input.memberIngestedAt ? "ingested" : "unknown",
      provenance: input.memberClanWeightSubmitDate ? "clan_scope_only" : "unknown",
    },
    {
      source: "FwaPlayerCatalog",
      weight: toPositiveCompoWeight(input.catalogWeight),
      sourceObservedAt: null,
      sourceObservedAtScope: "unknown",
      recordedAt: input.catalogIngestedAt,
      recordedAtKind: input.catalogIngestedAt ? "ingested" : "unknown",
      provenance: "unknown",
    },
    {
      source: "WeightInputDeferment",
      weight: toPositiveCompoWeight(input.deferredWeight),
      sourceObservedAt: null,
      sourceObservedAtScope: "unknown",
      recordedAt: input.deferRecordedAt ?? null,
      recordedAtKind: input.deferRecordedAt ? "ingested" : "unknown",
      provenance: "unknown",
    },
    {
      source: "ExternalPlayerWeightCurrent",
      weight: toPositiveCompoWeight(input.externalWeight),
      sourceObservedAt: null,
      sourceObservedAtScope: "unknown",
      recordedAt: input.externalRecordedAt,
      recordedAtKind: input.externalRecordedAt ? "manual_entry" : "unknown",
      provenance: "cache_only",
    },
    {
      source: "PlayerCurrent",
      weight: toPositiveCompoWeight(input.playerCurrentWeight),
      sourceObservedAt: null,
      sourceObservedAtScope: "unknown",
      recordedAt: input.playerCurrentRecordedAt,
      recordedAtKind: input.playerCurrentRecordedAt ? "cache_field" : "unknown",
      provenance: "unknown",
    },
  ];
  const valueDiffers = input.visibleWeight !== resolution.weight;
  const sourceDiffers = input.visibleSource !== resolution.source;

  return {
    visible: { weight: input.visibleWeight, source: input.visibleSource },
    shadow: { weight: resolution.weight, source: resolution.source },
    candidates,
    difference: valueDiffers
      ? sourceDiffers ? "value_and_source" : "value"
      : sourceDiffers ? "source" : "none",
  };
}

/** Purpose: aggregate comparison evidence without retaining or logging player identifiers. */
export function summarizeWeightResolutionShadowTraces(
  traces: readonly WeightResolutionShadowTrace[],
): WeightResolutionShadowSummary {
  return traces.reduce<WeightResolutionShadowSummary>((summary, trace) => {
    summary.accountCount += 1;
    const visibleSource = (trace.visible.source as WeightResolutionShadowSource | null) ?? "unknown";
    const shadowSource = (trace.shadow.source as WeightResolutionShadowSource | null) ?? "unknown";
    summary.visibleSourceCounts[visibleSource] = (summary.visibleSourceCounts[visibleSource] ?? 0) + 1;
    summary.shadowSourceCounts[shadowSource] = (summary.shadowSourceCounts[shadowSource] ?? 0) + 1;
    if (trace.difference === "value" || trace.difference === "value_and_source") {
      summary.valueDifferences += 1;
    }
    if (trace.difference === "source" || trace.difference === "value_and_source") {
      summary.sourceDifferences += 1;
    }
    if (trace.visible.source === "ExternalPlayerWeightCurrent") {
      summary.externalWeightCurrentlyWinning += 1;
    }
    const member = trace.candidates.find((candidate) => candidate.source === "FwaClanMemberCurrent");
    if (member?.weight !== null && member?.sourceObservedAtScope === "clan") {
      summary.clanScopedFwaObservationTimeKnown += 1;
    }
    if (member?.weight !== null && member?.sourceObservedAt === null) {
      summary.missingFwaObservationTime += 1;
    }
    const deferment = trace.candidates.find((candidate) => candidate.source === "WeightInputDeferment");
    if (deferment?.weight !== null && deferment?.sourceObservedAt === null) {
      summary.missingDefermentObservationTime += 1;
    }
    if (trace.candidates.some((candidate) =>
      candidate.weight !== null && candidate.provenance === "unknown")) {
      summary.cacheProvenanceUnknown += 1;
    }
    return summary;
  }, {
    accountCount: 0,
    visibleSourceCounts: {},
    shadowSourceCounts: {},
    valueDifferences: 0,
    sourceDifferences: 0,
    externalWeightCurrentlyWinning: 0,
    clanScopedFwaObservationTimeKnown: 0,
    missingFwaObservationTime: 0,
    missingDefermentObservationTime: 0,
    cacheProvenanceUnknown: 0,
  });
}
