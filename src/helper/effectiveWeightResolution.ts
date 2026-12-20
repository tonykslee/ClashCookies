import { toPositiveCompoWeight } from "./compoActualWeight";

export type EffectiveWeightCandidate<TSource extends string> = {
  source: TSource;
  weight: number | null | undefined;
};

export type EffectiveWeightResolution<TSource extends string> = {
  resolvedWeight: number | null;
  resolvedWeightSource: TSource | null;
};

export type DbcWeightSource =
  | "FwaClanMemberCurrent"
  | "FwaClanMemberOffClan"
  | "FwaPlayerCatalog"
  | "WeightInputDeferment"
  | "ExternalPlayerWeightCurrent"
  | "PlayerCurrent"
  | "FwaTrackedClanWarRosterMemberCurrent";

export type DbcWeightEvidence = {
  weight: number | null | undefined;
  source: DbcWeightSource;
  observedAt?: Date | null;
  recordedAt?: Date | null;
  sourceContext?: string | null;
  provenance: "observed" | "recorded" | "unknown";
};

export type DbcWeightResolution = {
  weight: number | null;
  source: DbcWeightSource | null;
  observedAt: Date | null;
  recordedAt: Date | null;
  sourceContext: string | null;
  provenance: "observed" | "recorded" | "unknown" | null;
  status: "current" | "deferred" | "war_context" | "last_known" | "unknown";
};

/**
 * Purpose: apply the DB-C M2 read precedence consistently across account, compo, roster, CWL,
 * link-list and ticket consumers. FWA and active deferments are authoritative; war evidence is
 * explicitly contextual last-known evidence; generic caches are last-known only.
 */
export function resolveDbcPlayerWeight(input: {
  guildId?: string | null;
  clanTag?: string | null;
  fwaCandidates?: DbcWeightEvidence[];
  deferments?: Array<DbcWeightEvidence & { scopeKey: string }>;
  external?: DbcWeightEvidence | null;
  playerCurrent?: DbcWeightEvidence | null;
  warCandidates?: DbcWeightEvidence[];
  legacyDeferWeights?: number[];
}): DbcWeightResolution {
  const positive = (evidence: DbcWeightEvidence | null | undefined, sourceOverride?: DbcWeightSource, status?: DbcWeightResolution["status"]): DbcWeightResolution | null => {
    if (evidence?.source === "PlayerCurrent" && evidence.sourceContext === "WeightInputDeferment") return null;
    const weight = toPositiveCompoWeight(evidence?.weight);
    if (!evidence || weight === null) return null;
    if (evidence.source === "PlayerCurrent" && evidence.provenance === "unknown" && (input.legacyDeferWeights ?? []).some((oldWeight) => toPositiveCompoWeight(oldWeight) === weight)) return null;
    return {
      weight,
      source: sourceOverride ?? evidence.source,
      observedAt: evidence.observedAt ?? null,
      recordedAt: evidence.recordedAt ?? null,
      sourceContext: evidence.sourceContext ?? null,
      provenance: evidence.provenance,
      status: status ?? (evidence.source === "FwaClanMemberCurrent" ? "current" : evidence.source === "WeightInputDeferment" ? "deferred" : evidence.source === "FwaTrackedClanWarRosterMemberCurrent" ? "war_context" : "last_known"),
    };
  };
  const fwaCandidates = input.fwaCandidates ?? [];
  const guildId = String(input.guildId ?? "").trim();
  const clanTag = String(input.clanTag ?? "").trim().toUpperCase().replace(/^#/, "");
  const memberCandidates = fwaCandidates.filter((candidate) => candidate.source === "FwaClanMemberCurrent" && toPositiveCompoWeight(candidate.weight) !== null);
  const currentMember = clanTag ? memberCandidates.find((candidate) => String(candidate.sourceContext ?? "").trim().toUpperCase().replace(/^#/, "") === clanTag) ?? null : null;
  const offClanMember = memberCandidates.find((candidate) => candidate !== currentMember) ?? null;
  const catalogEvidence = fwaCandidates.find((candidate) => candidate.source === "FwaPlayerCatalog") ?? null;
  const fwa = positive(currentMember);
  const guildScope = guildId ? `guild:${guildId}` : null;
  const clanScope = guildId && clanTag ? `${guildScope}|clan:${clanTag}` : null;
  const matchedDefers = (input.deferments ?? [])
    .filter((row) => row.scopeKey === clanScope || row.scopeKey === guildScope)
    .sort((left, right) => {
      const leftPriority = clanScope && left.scopeKey === clanScope ? 0 : 1;
      const rightPriority = clanScope && right.scopeKey === clanScope ? 0 : 1;
      return leftPriority - rightPriority || (right.observedAt?.getTime() ?? 0) - (left.observedAt?.getTime() ?? 0);
    });
  const defer = positive(matchedDefers[0]);
  if (fwa && defer) return (fwa.weight ?? 0) >= (defer.weight ?? 0) ? fwa : defer;
  if (fwa) return fwa;
  if (defer) return defer;

  const catalogFallback = positive(catalogEvidence, "FwaPlayerCatalog", "last_known");
  if (catalogFallback) return catalogFallback;
  const offClan = positive(offClanMember, "FwaClanMemberOffClan", "last_known");
  if (offClan) return offClan;

  const war = (input.warCandidates ?? [])
    .map((candidate) => positive(candidate))
    .filter((candidate): candidate is DbcWeightResolution => candidate !== null)[0] ?? null;
  if (war) return war;
  const external = positive(input.external);
  if (external) return { ...external, status: "last_known" };
  const playerCurrent = positive(input.playerCurrent);
  if (playerCurrent) return { ...playerCurrent, status: "last_known" };
  return {
    weight: null,
    source: null,
    observedAt: null,
    recordedAt: null,
    sourceContext: null,
    provenance: null,
    status: "unknown",
  };
}

function resolveBestPositiveWeight<TSource extends string>(
  candidates: Array<EffectiveWeightCandidate<TSource>>,
): EffectiveWeightResolution<TSource> {
  let bestSource: TSource | null = null;
  let bestWeight: number | null = null;

  for (const candidate of candidates) {
    const normalized = toPositiveCompoWeight(candidate.weight);
    if (normalized === null) continue;
    if (bestWeight === null || normalized > bestWeight) {
      bestWeight = normalized;
      bestSource = candidate.source;
    }
  }

  return {
    resolvedWeight: bestWeight,
    resolvedWeightSource: bestSource,
  };
}

function resolveFirstPositiveWeight<TSource extends string>(
  candidates: Array<EffectiveWeightCandidate<TSource>>,
): EffectiveWeightResolution<TSource> {
  for (const candidate of candidates) {
    const normalized = toPositiveCompoWeight(candidate.weight);
    if (normalized === null) continue;
    return {
      resolvedWeight: normalized,
      resolvedWeightSource: candidate.source,
    };
  }

  return {
    resolvedWeight: null,
    resolvedWeightSource: null,
  };
}

/** Purpose: resolve the highest-confidence player weight while preserving existing fallback-only sources. */
export function resolveEffectivePlayerWeight<TPrimary extends string, TOverride extends string, TFallback extends string>(
  input: {
    primaryCandidates: Array<EffectiveWeightCandidate<TPrimary>>;
    overrideCandidates?: Array<EffectiveWeightCandidate<TOverride>>;
    fallbackCandidates?: Array<EffectiveWeightCandidate<TFallback>>;
  },
): EffectiveWeightResolution<TPrimary | TOverride | TFallback> {
  const primary = resolveBestPositiveWeight(input.primaryCandidates);
  const override = resolveBestPositiveWeight(input.overrideCandidates ?? []);

  if (primary.resolvedWeight !== null || override.resolvedWeight !== null) {
    if (primary.resolvedWeight === null) {
      return override;
    }
    if (override.resolvedWeight === null) {
      return primary;
    }
    if (override.resolvedWeight > primary.resolvedWeight) {
      return override;
    }
    return primary;
  }

  return resolveFirstPositiveWeight(input.fallbackCandidates ?? []);
}
