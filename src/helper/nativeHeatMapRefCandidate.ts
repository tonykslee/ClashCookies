import { createHash } from "node:crypto";
import { getCompoWarWeightBucket } from "./compoWarWeightBuckets";
import {
  ACTIVE_COMPO_WEIGHT_SCHEME,
  computeCompoWeightSchemeFingerprint,
  deriveNativeBucketRegistry,
  resolveCompoWeightSchemeByDefinitionVersion,
  type CompoWeightScheme,
} from "./compoWeightScheme";
import { resolveFwaWeightRows, type FwaResolvedWeightStatus } from "./fwaWeightResolution";
import {
  DEFAULT_NATIVE_REFERENCE_BAND_LAYOUT_POLICY,
  NATIVE_REFERENCE_ESTIMATE_REASON_CODE,
  NATIVE_REFERENCE_SPARSE_ESTIMATE_METHOD,
  deriveAlignedBandLayout,
  interpolateAdjacentAverages,
  isEstimableBand,
  normalizeAveragesToTotal,
  validateAlignedBandLayout,
  type NativeReferenceBandLayoutPolicy,
} from "./nativeHeatMapRefBands";
import {
  NATIVE_REFERENCE_WEIGHT_AGE_CLASSES,
  type NativeReferenceWeightAgeClass,
} from "./nativeReferenceWeightAge";

export const NATIVE_REFERENCE_PROFILE_ID = "fwa-native-composition-reference";
/**
 * Current algorithm identity: epsilon-snapped largest-remainder rounding, aligned dynamic bands and labelled
 * sparse-band estimates. Persisted generations carry it, so they are distinguishable from direct-only v2 ones.
 */
export const NATIVE_REFERENCE_PROFILE_VERSION = "native-reference-v3";
/** Historical identity: seed/explicit bands, direct-only targets and the original floating-point rounding. */
export const NATIVE_REFERENCE_LEGACY_PROFILE_VERSION = "native-reference-v2";
export const NATIVE_REFERENCE_UNCERTAINTY_POLICY_VERSION = "resolved-weight-quality-v2";
export const NATIVE_REFERENCE_SAMPLE_QUALITY_POLICY_VERSION = "anchor-sufficiency-v1";
/** Provisional owner-approved policy: two direct anchors are the minimum for inferred reference evidence. */
export const NATIVE_REFERENCE_MIN_DIRECT_WEIGHT_ANCHORS = 2;
export const NATIVE_REFERENCE_BUCKET_DEFINITION_VERSION = ACTIVE_COMPO_WEIGHT_SCHEME.bucketDefinitionVersion;
export const NATIVE_REFERENCE_ERA_POLICY_VERSION = "explicit-window-v1";
/** Owner-approved provisional native qualification threshold. Authoritative publication has a separate gate. */
export const NATIVE_REFERENCE_DEFAULT_SAMPLE_THRESHOLD = 5;
export const NATIVE_REFERENCE_TARGET_TOTAL = 50;
export const NATIVE_REFERENCE_PERSISTED_SOURCE_CATEGORY = "persisted_fwa_snapshot";
export const NATIVE_REFERENCE_RETAINED_OBSERVATION_SOURCE_CATEGORY = "retained_fwa_observations";
export const NATIVE_REFERENCE_SYNTHETIC_SOURCE_CATEGORY = "synthetic_fixture";
export const NATIVE_REFERENCE_PERSISTED_EVIDENCE_TRUST = "persisted_unverified_source_binding";
export const NATIVE_REFERENCE_RETAINED_OBSERVATION_EVIDENCE_TRUST = "retained_observation_unverified_source_binding";
export const NATIVE_REFERENCE_SYNTHETIC_EVIDENCE_TRUST = "synthetic_untrusted";
export const NATIVE_REFERENCE_OBSERVATION_AGGREGATION_CONTRACT_VERSION = "native-observation-aggregation-v2";
export const NATIVE_REFERENCE_OBSERVATION_SELECTION_POLICY_VERSION = "latest-confirmed-usable-roster-as-of-v3";
export const NATIVE_REFERENCE_OBSERVATION_QUALITY_POLICY_VERSION = "quality-evidence-as-of-v1";

export class NativeReferenceCandidateConfigurationError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "NativeReferenceCandidateConfigurationError";
    this.code = code;
  }
}

export type NativeReferenceBucketDefinition = {
  id: string;
  sourceBuckets: readonly string[];
};

/** Purpose: the native candidate's ordered, normalized bucket contract, derived from the active weight scheme. */
export const NATIVE_REFERENCE_BUCKET_REGISTRY: readonly NativeReferenceBucketDefinition[] =
  deriveNativeBucketRegistry(ACTIVE_COMPO_WEIGHT_SCHEME);

export type NativeReferenceBandDefinition = {
  weightMinInclusive: number;
  weightMaxInclusive: number;
};

export type NativeReferenceSourceMember = {
  clanTag: string;
  playerTag: string;
  position: number | null;
  townHall: number | null;
  rawWeight: number | null;
  effectiveWeight: number | null;
  effectiveWeightStatus: string;
  deferredWeight?: number | null;
  /** Existing /defer row creation time used for as-of eligibility and provenance. */
  deferredCreatedAt?: Date | string | null;
  sourceSyncedAt?: Date | string | null;
};

export type NativeReferenceSourceBindingStatus = "VERIFIED" | "UNAVAILABLE" | "CONFLICTING";
export type NativeReferenceSourceCompletenessStatus = "VERIFIED" | "UNAVAILABLE" | "CONFLICTING";
export type NativeReferenceAuthorityStatus = "VERIFIED" | "UNAVAILABLE" | "CONFLICTING";

/** Purpose: keep diagnostic candidate eligibility separate from publication authority. */
export type NativeReferenceSourceAuthorityDecision = {
  identityStatus: NativeReferenceAuthorityStatus;
  completenessStatus: NativeReferenceAuthorityStatus;
  weightProvenanceStatus: NativeReferenceAuthorityStatus;
  sourceGenerationStatus: NativeReferenceAuthorityStatus;
  replayStatus: NativeReferenceAuthorityStatus;
  candidateEligibilityStatus: NativeReferenceAuthorityStatus;
  referencePublicationStatus: NativeReferenceAuthorityStatus;
  reasonCodes: readonly string[];
};

export type NativeReferenceSourceRoster = {
  clanTag: string;
  rosterSize: number;
  totalRawWeight: number | null;
  totalEffectiveWeight: number | null;
  observedAt: Date | string | null;
  sourceUpdatedAt: Date | string | null;
  sourceWarId: number | null;
  sourceWarStartTime: Date | string | null;
  sourceWarEndTime: Date | string | null;
  sourceWarState: string | null;
  sourceCurrentWarUpdatedAt: Date | string | null;
  sourceIdentityStatus?: NativeReferenceSourceBindingStatus;
  sourceMatchType?: string | null;
  sourceMemberCompletenessStatus?: NativeReferenceSourceCompletenessStatus;
  members: readonly NativeReferenceSourceMember[];
};

export type NativeReferenceEraPolicy = {
  policyId: string;
  policyVersion: string;
  eraStartIso: string;
  eraEndIso: string;
};

export type NativeReferenceExclusionReasonCode =
  | "invalid_clan_identity"
  | "duplicate_clan_observation"
  | "roster_size"
  | "duplicate_player_identity"
  | "missing_or_invalid_position"
  | "duplicate_position"
  | "invalid_weight"
  | "unsupported_weight"
  | "imputed_weight"
  | "unresolved_weight"
  | "insufficient_weight_support"
  | "non_fwa_source"
  | "source_metadata"
  | "era_policy"
  | "observation_timestamp"
  | "member_roster_mismatch"
  | "total_weight_mismatch"
  | "no_reference_band";

export type NativeReferenceExclusion = {
  clanTag: string | null;
  bandKey: string | null;
  bandAttribution: "INDEPENDENT" | "UNATTRIBUTABLE";
  reasonCode: NativeReferenceExclusionReasonCode;
  reason: string;
};

export type NativeReferenceBucketTarget = {
  bucketId: string;
  status: "SUPPORTED" | "UNKNOWN";
  countStatus: "POSITIVE" | "EXPLICIT_ZERO" | "ROUNDED_ZERO" | "MISSING_OR_UNSUPPORTED" | "INVALID_EVIDENCE";
  observedTotal: number | null;
  observedAverage: number | null;
  targetCount: number | null;
  reasonCode: string | null;
};

/**
 * Purpose: a labelled estimate for an interior band without sufficient direct evidence. It never replaces the direct
 * fields of the band, which keep describing only the band's own rosters.
 */
export type NativeReferenceBandEstimate = {
  method: string;
  /** Immediately adjacent, directly supported bands the estimate is derived from. */
  lowerBandKey: string;
  upperBandKey: string;
  lowerQualifyingRosterCount: number;
  upperQualifyingRosterCount: number;
  averageBucketCounts: Readonly<Record<string, number>>;
  targetCounts: Readonly<Record<string, number>>;
  reasonCode: string;
};

export type NativeReferenceBandDiagnostic = {
  band: NativeReferenceBandDefinition;
  status: "SUPPORTED" | "UNKNOWN";
  reasonCode: "supported" | "no_source" | "insufficient_source" | "invalid_evidence";
  /** Independently attributable source roster observations, including rejected observations. */
  observedCandidateCount: number;
  /** Source rosters that passed every eligibility check. */
  qualifyingRosterCount: number;
  /** Qualified rosters plus fully resolved lower-confidence quality-only exclusions. */
  usableRosterCount: number;
  distinctQualifyingClanCount: number;
  excludedRosterCount: number;
  exclusionCounts: Readonly<Record<string, number>>;
  th19ContainingRosterCount: number;
  observedBucketTotals: Readonly<Record<string, number>>;
  averageBucketCounts: Readonly<Record<string, number>>;
  resolvedWeightCounts: Readonly<{
    RAW: number;
    DEFERRED: number;
    ESTIMATED: number;
    UNRESOLVED: number;
  }>;
  normalizedTargets: readonly NativeReferenceBucketTarget[];
  /** Present only for an estimable interior band; absent means the band is direct-only or UNKNOWN. */
  estimate?: NativeReferenceBandEstimate;
};

export type NativeReferenceCandidateArtifact = {
  profileId: string;
  profileVersion: string;
  overallStatus: "SUPPORTED" | "PARTIAL" | "UNKNOWN";
  sourceCategory: string;
  evidenceTrust: string;
  sampleThreshold: number;
  uncertaintyPolicyVersion: string;
  sampleQualityPolicyVersion: string;
  sampleQualityPolicy: {
    minimumDirectWeightAnchors: number;
    deferredWeightsCountAsDirectAnchors: boolean;
    lowerConfidenceSamplesRemainDiagnostic: boolean;
  };
  eraPolicy: NativeReferenceEraPolicy;
  evaluationAtIso: string;
  /** Bounds over every parseable source timestamp supplied to the generator, including rejected evidence. */
  sourceObservationBounds: { minIso: string | null; maxIso: string | null };
  /** Bounds over timestamps belonging only to rosters that passed eligibility. */
  qualifyingSourceObservationBounds: { minIso: string | null; maxIso: string | null };
  bucketDefinitionVersion: string;
  bucketDefinitionFingerprint: string;
  bucketRegistry: readonly NativeReferenceBucketDefinition[];
  bandDefinitions: readonly NativeReferenceBandDefinition[];
  /** Present when the bands follow the aligned fixed-width layout; legacy explicit-band artifacts omit it. */
  bandLayout?: NativeReferenceBandLayoutPolicy;
  exclusions: readonly NativeReferenceExclusion[];
  exclusionCounts: Readonly<Record<string, number>>;
  diagnostics: readonly NativeReferenceBandDiagnostic[];
  sourceEvidenceFingerprint: string;
  sourceAuthority: NativeReferenceSourceAuthorityDecision;
  contentFingerprint: string;
  unknownReason: string | null;
  unattributedExclusionCount: number;
  observationAggregation?: NativeReferenceObservationAggregationMetadata;
};

/** PUBLICATION uses current catalog submission dates; REPLAY never reads them and cannot be published. */
export type NativeReferenceObservationMode = "PUBLICATION" | "REPLAY";

export type NativeReferenceObservationAggregationMetadata = {
  contractVersion: string;
  mode: NativeReferenceObservationMode;
  selectionPolicyVersion: string;
  qualityPolicyVersion: string;
  coverageStatus: "VERIFIED" | "AMBIGUOUS";
  /** Every well-formed observation processed from the window. */
  observationCount: number;
  /** The active catalog population that targets and coverage are both measured against. */
  population: {
    catalogSyncedAtIso: string | null;
    activeClanCount: number;
    activeClanFingerprint: string;
  };
  selectedObservationCount: number;
  excludedObservationCount: number;
  /** Newer wrong-size rosters stepped over to reach a selected roster. */
  skippedObservationCount: number;
  qualityEvidenceRevisionCount: number;
  selectedObservations: readonly {
    clanTag: string;
    observationId: string;
    rosterFingerprint: string;
    firstObservedAtIso: string;
    observedAtIso: string;
    ingestedAtIso: string;
    /** Latest time the source was seen serving this roster; never evidence that its weights are new. */
    lastConfirmedAtIso: string;
    qualityEvidenceId: string | null;
    qualityFingerprint: string | null;
    qualityFirstObservedAtIso: string | null;
    qualityObservedAtIso: string | null;
    qualityIngestedAtIso: string | null;
    status: "QUALIFYING" | "EXCLUDED";
    reasonCode: string | null;
    /** Present once a roster passed selection; individual weight counts are zero apart from changes when stale. */
    weightAge: {
      class: NativeReferenceWeightAgeClass;
      clanSubmittedAtIso: string | null;
      /** Older observations in lineage that showed different values. */
      changeEvidenceObservationIds: readonly string[];
      changedWeightCount: number;
      unchangedWeightCount: number;
      deferredWeightCount: number;
      estimatedWeightCount: number;
    } | null;
  }[];
  lineage: readonly {
    clanTag: string;
    observationId: string;
    rosterFingerprint: string;
    firstObservedAtIso: string;
    observedAtIso: string;
    ingestedAtIso: string;
    lastConfirmedAtIso: string;
    selectionStatus: "SELECTED" | "SKIPPED_SIZE" | "AMBIGUOUS" | "WEIGHT_CHANGE_EVIDENCE";
    qualityEvidenceIds: readonly string[];
    weightProvenance?: Readonly<{ RAW: number; DEFERRED: number; ESTIMATED: number; UNRESOLVED: number }>;
  }[];
  defermentScope: { guildId: string; clanTag: string } | null;
  authorityLimitations: readonly string[];
};

type NativeCandidateConfig = {
  sourceRosters: readonly NativeReferenceSourceRoster[];
  /** Omit to derive the aligned layout from the evidence; explicit bands are validated against `bandLayoutPolicy` when given. */
  bandDefinitions?: readonly NativeReferenceBandDefinition[];
  bandLayoutPolicy?: NativeReferenceBandLayoutPolicy;
  eraPolicy: NativeReferenceEraPolicy;
  evaluationAt: Date | string;
  sampleThreshold?: number;
  sourceCategory?: string;
  evidenceTrust?: string;
  bucketRegistry?: readonly NativeReferenceBucketDefinition[];
};

export type NativeReferenceQualifiedRoster = {
  clanTag: string;
  band: NativeReferenceBandDefinition;
  bucketCounts: Record<string, number>;
  totalEffectiveWeight: number;
  th19Count: number;
  resolvedWeightCounts: { RAW: number; DEFERRED: number; ESTIMATED: number; UNRESOLVED: number };
  sourceObservationTimes: Date[];
};

export type NativeReferenceCohortEvaluation = {
  qualified: readonly NativeReferenceQualifiedRoster[];
  exclusions: readonly NativeReferenceExclusion[];
};

export type NativeReferenceCohortDiagnosticOptions = {
  /** Enables adjacent-band estimates; the bands must be a valid aligned layout for this policy. */
  bandLayoutPolicy?: NativeReferenceBandLayoutPolicy;
};

export type NativeReferenceCohortEvaluationInput = {
  sourceRosters: readonly NativeReferenceSourceRoster[];
  bandDefinitions: readonly NativeReferenceBandDefinition[];
  eraPolicy: NativeReferenceEraPolicy;
  evaluationAt: Date | string;
  minimumDirectWeightAnchors?: number;
  bucketRegistry?: readonly NativeReferenceBucketDefinition[];
};

export type NativeReferenceCohortDiagnosticEvaluation = NativeReferenceCohortEvaluation & {
  diagnostics: readonly NativeReferenceBandDiagnostic[];
  overallStatus: NativeReferenceCandidateArtifact["overallStatus"];
};

type ParsedDate = Date | null;

function parseDate(value: Date | string | null | undefined): ParsedDate {
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value : null;
  if (typeof value !== "string" || !value.trim()) return null;
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) ? parsed : null;
}

function boundsFromDates(dates: readonly Date[]): { minIso: string | null; maxIso: string | null } {
  if (dates.length === 0) return { minIso: null, maxIso: null };
  return {
    minIso: new Date(Math.min(...dates.map((date) => date.getTime()))).toISOString(),
    maxIso: new Date(Math.max(...dates.map((date) => date.getTime()))).toISOString(),
  };
}

function rawSourceObservationDates(rosters: readonly NativeReferenceSourceRoster[]): Date[] {
  return rosters.flatMap((roster) => [
    roster.observedAt,
    roster.sourceUpdatedAt,
    roster.sourceWarStartTime,
    roster.sourceWarEndTime,
    roster.sourceCurrentWarUpdatedAt,
    ...roster.members.map((member) => member.sourceSyncedAt ?? null),
    ...roster.members.map((member) => member.deferredCreatedAt ?? null),
  ]
    .map((value) => parseDate(value))
    .filter((value): value is Date => Boolean(value)));
}

function normalizeIdentity(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim().toUpperCase();
  return normalized ? (normalized.startsWith("#") ? normalized : `#${normalized}`) : null;
}

function bandKey(band: NativeReferenceBandDefinition): string {
  return `${band.weightMinInclusive}:${band.weightMaxInclusive}`;
}

function sortedBands(bands: readonly NativeReferenceBandDefinition[]): NativeReferenceBandDefinition[] {
  return [...bands].sort((left, right) => {
    const minDelta = left.weightMinInclusive - right.weightMinInclusive;
    return minDelta !== 0 ? minDelta : left.weightMaxInclusive - right.weightMaxInclusive;
  });
}

function stableValue(value: unknown): unknown {
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map((entry) => stableValue(entry));
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(record)
        .sort()
        .map((key) => [key, stableValue(record[key])]),
    );
  }
  return value ?? null;
}

function sha256(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(stableValue(value))).digest("hex");
}

function isRecordValue(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function canonicalSortKey(value: unknown): string {
  return JSON.stringify(stableValue(value));
}

function compareCanonical(left: unknown, right: unknown): number {
  const leftKey = canonicalSortKey(left);
  const rightKey = canonicalSortKey(right);
  return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
}

function emptyCounts(registry: readonly NativeReferenceBucketDefinition[]): Record<string, number> {
  return Object.fromEntries(registry.map((bucket) => [bucket.id, 0]));
}

function validateRegistry(
  registry: unknown,
  scheme: CompoWeightScheme = ACTIVE_COMPO_WEIGHT_SCHEME,
): string | null {
  if (!Array.isArray(registry)) return "bucket registry is not an array";
  if (registry.length === 0) return "bucket registry is empty";
  const ids = new Set<string>();
  const mapped = new Map<string, number>();
  for (const bucket of registry) {
    if (!isRecordValue(bucket) || typeof bucket.id !== "string" || !Array.isArray(bucket.sourceBuckets)) {
      return "bucket registry contains a malformed entry";
    }
    if (!bucket.id.trim() || ids.has(bucket.id)) return "bucket registry contains duplicate or empty identifiers";
    ids.add(bucket.id);
    if (bucket.sourceBuckets.length === 0) return `bucket ${bucket.id} has no source buckets`;
    for (const sourceBucket of bucket.sourceBuckets) {
      if (!scheme.bands.some((band) => band.bucket === sourceBucket)) {
        return `source bucket ${String(sourceBucket)} is unsupported`;
      }
      const count = (mapped.get(sourceBucket) ?? 0) + 1;
      if (count > 1) return `source bucket ${sourceBucket} is mapped more than once`;
      mapped.set(sourceBucket, count);
    }
  }
  for (const sourceBucket of scheme.bands.map((band) => band.bucket)) {
    if (!mapped.has(sourceBucket)) return `source bucket ${sourceBucket} is not represented`;
  }
  return null;
}

function validateBandDefinitions(
  bands: unknown,
): string | null {
  if (!Array.isArray(bands) || bands.some((band) => !isRecordValue(band))) {
    return "reference band registry is malformed";
  }
  if (bands.length === 0) return "reference band registry is empty";
  const typedBands = bands as NativeReferenceBandDefinition[];
  const sorted = sortedBands(typedBands);
  for (const band of sorted) {
    if (
      !Number.isInteger(band.weightMinInclusive) ||
      !Number.isInteger(band.weightMaxInclusive) ||
      band.weightMinInclusive < 0 ||
      band.weightMaxInclusive < band.weightMinInclusive
    ) {
      return "reference band contains an invalid boundary";
    }
  }
  for (let index = 1; index < sorted.length; index += 1) {
    if (sorted[index]!.weightMinInclusive <= sorted[index - 1]!.weightMaxInclusive) {
      return "reference bands overlap";
    }
  }
  return null;
}

function validatePolicy(input: NativeCandidateConfig): { policy: NativeReferenceEraPolicy; evaluationAt: Date } | null {
  const evaluationAt = parseDate(input.evaluationAt);
  const eraStart = parseDate(input.eraPolicy.eraStartIso);
  const eraEnd = parseDate(input.eraPolicy.eraEndIso);
  if (
    !evaluationAt ||
    !eraStart ||
    !eraEnd ||
    !input.eraPolicy.policyId.trim() ||
    input.eraPolicy.policyVersion !== NATIVE_REFERENCE_ERA_POLICY_VERSION ||
    eraStart.getTime() > eraEnd.getTime() ||
    evaluationAt.getTime() < eraStart.getTime() ||
    evaluationAt.getTime() > eraEnd.getTime()
  ) {
    return null;
  }
  return {
    policy: {
      ...input.eraPolicy,
      eraStartIso: eraStart.toISOString(),
      eraEndIso: eraEnd.toISOString(),
    },
    evaluationAt,
  };
}

function sourceCategoryFor(input: NativeCandidateConfig): { category: string; trust: string } {
  if (input.sourceCategory === NATIVE_REFERENCE_PERSISTED_SOURCE_CATEGORY) {
    return {
      category: NATIVE_REFERENCE_PERSISTED_SOURCE_CATEGORY,
      trust: input.evidenceTrust ?? NATIVE_REFERENCE_PERSISTED_EVIDENCE_TRUST,
    };
  }
  if (input.sourceCategory === NATIVE_REFERENCE_RETAINED_OBSERVATION_SOURCE_CATEGORY) {
    return {
      category: NATIVE_REFERENCE_RETAINED_OBSERVATION_SOURCE_CATEGORY,
      trust: input.evidenceTrust ?? NATIVE_REFERENCE_RETAINED_OBSERVATION_EVIDENCE_TRUST,
    };
  }
  return {
    category: input.sourceCategory ?? NATIVE_REFERENCE_SYNTHETIC_SOURCE_CATEGORY,
    trust: input.evidenceTrust ?? NATIVE_REFERENCE_SYNTHETIC_EVIDENCE_TRUST,
  };
}

function sourceAuthorityFor(input: NativeCandidateConfig): NativeReferenceSourceAuthorityDecision {
  if (input.sourceCategory === NATIVE_REFERENCE_PERSISTED_SOURCE_CATEGORY) {
    return {
      identityStatus: "UNAVAILABLE",
      completenessStatus: "UNAVAILABLE",
      weightProvenanceStatus: "UNAVAILABLE",
      sourceGenerationStatus: "UNAVAILABLE",
      replayStatus: "UNAVAILABLE",
      candidateEligibilityStatus: "UNAVAILABLE",
      referencePublicationStatus: "UNAVAILABLE",
      reasonCodes: [
        "exact_war_binding_unavailable",
        "source_completeness_proof_unavailable",
        "source_generation_unbound",
        "persisted_current_state_is_latest_only",
      ],
    };
  }
  if (input.sourceCategory === NATIVE_REFERENCE_RETAINED_OBSERVATION_SOURCE_CATEGORY) {
    return {
      identityStatus: "UNAVAILABLE",
      completenessStatus: "UNAVAILABLE",
      weightProvenanceStatus: "UNAVAILABLE",
      sourceGenerationStatus: "UNAVAILABLE",
      replayStatus: "UNAVAILABLE",
      candidateEligibilityStatus: "UNAVAILABLE",
      referencePublicationStatus: "UNAVAILABLE",
      reasonCodes: [
        "exact_war_binding_unavailable",
        "source_generation_unbound",
        "retained_quality_evidence_is_diagnostic_only",
      ],
    };
  }
  return {
    identityStatus: "UNAVAILABLE",
    completenessStatus: "UNAVAILABLE",
    weightProvenanceStatus: "UNAVAILABLE",
    sourceGenerationStatus: "UNAVAILABLE",
    replayStatus: "UNAVAILABLE",
    candidateEligibilityStatus: "UNAVAILABLE",
    referencePublicationStatus: "UNAVAILABLE",
    reasonCodes: ["synthetic_fixture_non_authoritative"],
  };
}

function inferIndependentlySupportableBand(
  roster: NativeReferenceSourceRoster,
  bands: readonly NativeReferenceBandDefinition[],
): NativeReferenceBandDefinition | null {
  const total = independentlySupportableTotalWeight(roster);
  return total === null ? null : findBand(total, bands);
}

/** Total effective weight of a structurally valid, fully classified 50-player roster; null when not independently supportable. */
function independentlySupportableTotalWeight(roster: NativeReferenceSourceRoster): number | null {
  if (
    roster.rosterSize !== NATIVE_REFERENCE_TARGET_TOTAL ||
    !Array.isArray(roster.members) ||
    roster.members.length !== NATIVE_REFERENCE_TARGET_TOTAL ||
    !normalizeIdentity(roster.clanTag)
  ) return null;
  const members = [...roster.members].sort((left, right) =>
    (left.position ?? Number.MAX_SAFE_INTEGER) - (right.position ?? Number.MAX_SAFE_INTEGER) ||
    canonicalSortKey(left).localeCompare(canonicalSortKey(right)),
  );
  const players = new Set<string>();
  const positions = new Set<number>();
  for (const member of members) {
    const clanTag = normalizeIdentity(member.clanTag);
    const playerTag = normalizeIdentity(member.playerTag);
    if (
      clanTag !== normalizeIdentity(roster.clanTag) ||
      !playerTag ||
      players.has(playerTag) ||
      !Number.isInteger(member.position) ||
      (member.position as number) < 1 ||
      (member.position as number) > NATIVE_REFERENCE_TARGET_TOTAL ||
      positions.has(member.position as number)
    ) return null;
    if (member.rawWeight !== null && member.rawWeight !== undefined && (!Number.isInteger(member.rawWeight) || (member.rawWeight as number) < 0)) return null;
    players.add(playerTag);
    positions.add(member.position as number);
  }
  const resolved = resolveFwaWeightRows(members);
  if (resolved.some((member) => member.effectiveWeight === null || !getCompoWarWeightBucket(member.effectiveWeight))) return null;
  const totalRaw = resolved.reduce((sum, member) => sum + (Number.isInteger(member.rawWeight) && (member.rawWeight as number) > 0 ? member.rawWeight as number : 0), 0);
  const totalEffective = resolved.reduce((sum, member) => sum + (member.effectiveWeight ?? 0), 0);
  if (
    !Number.isInteger(roster.totalRawWeight) ||
    !Number.isInteger(roster.totalEffectiveWeight) ||
    roster.totalRawWeight !== totalRaw ||
    roster.totalEffectiveWeight !== totalEffective
  ) return null;
  return totalEffective;
}

function resolvedStatus(value: FwaResolvedWeightStatus): "RAW" | "DEFERRED" | "ESTIMATED" | "UNRESOLVED" {
  return value;
}

function findBand(
  totalWeight: number,
  bands: readonly NativeReferenceBandDefinition[],
): NativeReferenceBandDefinition | null {
  return (
    bands.find(
      (band) =>
        totalWeight >= band.weightMinInclusive && totalWeight <= band.weightMaxInclusive,
    ) ?? null
  );
}

function bucketForSource(
  sourceBucket: string,
  registry: readonly NativeReferenceBucketDefinition[],
): NativeReferenceBucketDefinition | null {
  return (
    registry.find((bucket) => bucket.sourceBuckets.includes(sourceBucket)) ?? null
  );
}

function normalizeAverageCounts(input: {
  averages: Readonly<Record<string, number>>;
  registry: readonly NativeReferenceBucketDefinition[];
  targetTotal: number;
}): { counts: Record<string, number>; invalidReason: string | null } {
  return normalizeAveragesToTotal({
    averages: input.averages,
    bucketIds: input.registry.map((bucket) => bucket.id),
    targetTotal: input.targetTotal,
  });
}

/** Purpose: the v2 rounding exactly as shipped, kept only to re-validate historical direct-only artifacts. */
function normalizeAverageCountsLegacy(input: {
  averages: Readonly<Record<string, number>>;
  registry: readonly NativeReferenceBucketDefinition[];
  targetTotal: number;
}): { counts: Record<string, number>; invalidReason: string | null } {
  const values = input.registry.map((bucket) => input.averages[bucket.id]);
  if (
    values.some((value) => !Number.isFinite(value) || value < 0) ||
    Math.abs(values.reduce((sum, value) => sum + value, 0) - input.targetTotal) > 1e-8
  ) {
    return { counts: {}, invalidReason: "source bucket counts are incomplete or malformed" };
  }
  const floors = values.map((value) => Math.floor(value));
  let remainder = input.targetTotal - floors.reduce((sum, value) => sum + value, 0);
  const order = input.registry
    .map((bucket, index) => ({ bucket, index, fraction: values[index]! - floors[index]! }))
    .sort((left, right) => {
      const fractionDelta = right.fraction - left.fraction;
      return fractionDelta !== 0 ? fractionDelta : left.index - right.index;
    });
  const counts = Object.fromEntries(input.registry.map((bucket, index) => [bucket.id, floors[index]!])) as Record<string, number>;
  for (const entry of order) {
    if (remainder <= 0) break;
    counts[entry.bucket.id] += 1;
    remainder -= 1;
  }
  if (remainder !== 0 || Object.values(counts).some((count) => count < 0 || !Number.isInteger(count))) {
    return { counts: {}, invalidReason: "source bucket counts could not be normalized" };
  }
  return { counts, invalidReason: null };
}

function countReasons(rows: readonly NativeReferenceExclusion[]): Record<string, number> {
  return rows.reduce<Record<string, number>>((counts, row) => {
    counts[row.reasonCode] = (counts[row.reasonCode] ?? 0) + 1;
    return counts;
  }, {});
}

/** Purpose: the one anchor rule, shared by candidate qualification and by readers rebuilding its cohort. */
export function hasSufficientReferenceWeightAnchors(input: {
  raw: number;
  deferred: number;
  estimated: number;
  minimumDirectWeightAnchors: number;
}): boolean {
  const estimatedCount = input.estimated;
  const directAnchorCount = input.raw + input.deferred;
  return estimatedCount === 0 || directAnchorCount >= input.minimumDirectWeightAnchors;
}

function qualifyRoster(input: {
  roster: NativeReferenceSourceRoster;
  normalizedClanTag: string;
  duplicateClan: boolean;
  policy: NativeReferenceEraPolicy;
  evaluationAt: Date;
  bands: readonly NativeReferenceBandDefinition[];
  registry: readonly NativeReferenceBucketDefinition[];
  minimumDirectWeightAnchors: number;
}): { qualified: NativeReferenceQualifiedRoster | null; exclusion: NativeReferenceExclusion | null } {
  const { roster } = input;
  const members = Array.isArray(roster.members)
    ? [...roster.members].sort((left, right) =>
        (left.position ?? Number.MAX_SAFE_INTEGER) - (right.position ?? Number.MAX_SAFE_INTEGER) ||
        canonicalSortKey(left).localeCompare(canonicalSortKey(right)),
      )
    : [];
  const exclusion = (reasonCode: NativeReferenceExclusionReasonCode, reason: string) => ({
    qualified: null,
    exclusion: {
      clanTag: input.normalizedClanTag,
      bandKey: null,
      bandAttribution: "UNATTRIBUTABLE" as const,
      reasonCode,
      reason,
    },
  });
  if (input.duplicateClan) return exclusion("duplicate_clan_observation", "repeated clan observation was rejected");
  if (roster.rosterSize !== NATIVE_REFERENCE_TARGET_TOTAL || members.length !== NATIVE_REFERENCE_TARGET_TOTAL) {
    return exclusion("roster_size", `roster size ${members.length}/${NATIVE_REFERENCE_TARGET_TOTAL}`);
  }
  if (members.some((member) => normalizeIdentity(member.clanTag) !== input.normalizedClanTag)) {
    return exclusion("member_roster_mismatch", "member clan identity does not match containing roster");
  }
  const players = members.map((member) => normalizeIdentity(member.playerTag));
  if (players.some((player) => !player) || new Set(players).size !== NATIVE_REFERENCE_TARGET_TOTAL) {
    return exclusion("duplicate_player_identity", "player identities are missing or not unique");
  }
  const positions = members.map((member) => member.position);
  if (positions.some((position) => !Number.isInteger(position) || (position as number) < 1 || (position as number) > 50)) {
    return exclusion("missing_or_invalid_position", "roster positions are not a complete 1..50 integer set");
  }
  if (new Set(positions).size !== NATIVE_REFERENCE_TARGET_TOTAL) {
    return exclusion("duplicate_position", "roster positions are duplicated");
  }

  if (roster.sourceMatchType && roster.sourceMatchType !== "FWA") {
    return exclusion("non_fwa_source", "source explicitly identifies a non-FWA roster");
  }

  const observedAt = parseDate(roster.observedAt);
  const sourceUpdatedAt = parseDate(roster.sourceUpdatedAt);
  const eraStart = new Date(input.policy.eraStartIso).getTime();
  const eraEnd = new Date(input.policy.eraEndIso).getTime();
  const hasInvalidSuppliedTimestamp = [
    [roster.observedAt, observedAt],
    [roster.sourceUpdatedAt, sourceUpdatedAt],
  ].some(([supplied, parsed]) => supplied !== null && supplied !== undefined && !parsed);
  if (
    !observedAt ||
    hasInvalidSuppliedTimestamp ||
    [observedAt, sourceUpdatedAt]
      .filter((date): date is Date => Boolean(date))
      .some((date) => date.getTime() > eraEnd || date.getTime() > input.evaluationAt.getTime()) ||
    (sourceUpdatedAt && observedAt.getTime() < sourceUpdatedAt.getTime())
  ) {
    return exclusion("source_metadata", "WarMembers observation metadata is malformed or contradictory");
  }
  if (
    [observedAt, sourceUpdatedAt]
      .filter((date): date is Date => Boolean(date))
      .some((date) => date.getTime() < eraStart)
  ) {
    return exclusion("era_policy", "source observation is outside the explicit era window");
  }
  const sourceObservationTimes = [observedAt, sourceUpdatedAt].filter(
    (date): date is Date => Boolean(date),
  );
  const memberSourceValues = members.map((member) => member.sourceSyncedAt);
  const hasMemberSourceTime = memberSourceValues.some((value) => value !== undefined && value !== null);
  const memberSourceTimes = hasMemberSourceTime
    ? memberSourceValues.map((value) => parseDate(value))
    : [];
  if (
    (hasMemberSourceTime && memberSourceTimes.length !== NATIVE_REFERENCE_TARGET_TOTAL) ||
    memberSourceTimes.some((date) => !date || date.getTime() < eraStart || date.getTime() > eraEnd || date.getTime() > input.evaluationAt.getTime()) ||
    (memberSourceTimes.length > 1 && new Set(memberSourceTimes.map((date) => date?.getTime())).size !== 1)
  ) {
    return exclusion("source_metadata", "member source observations are invalid, stale, or inconsistent");
  }
  sourceObservationTimes.push(...memberSourceTimes.filter((date): date is Date => Boolean(date)));

  const resolvedMembers = resolveFwaWeightRows(members);
  const rawWeights: number[] = [];
  const effectiveWeights: number[] = [];
  const bucketCounts = emptyCounts(input.registry);
  let factualTh19Count = 0;
  const resolvedWeightCounts = { RAW: 0, DEFERRED: 0, ESTIMATED: 0, UNRESOLVED: 0 };
  if (members.some((member) => member.rawWeight !== null && member.rawWeight !== undefined && (!Number.isInteger(member.rawWeight) || (member.rawWeight as number) < 0))) {
    return exclusion("invalid_weight", "raw weights are fractional or negative");
  }
  for (const member of resolvedMembers) {
    if (
      !Number.isInteger(member.effectiveWeight) ||
      (member.effectiveWeight as number) <= 0
    ) {
      return exclusion(
        member.effectiveWeight === null ? "unresolved_weight" : "invalid_weight",
        member.effectiveWeight === null
          ? "one or more weights could not be resolved from raw, scoped defer, or rank inference"
          : "weights are missing, fractional, or non-positive",
      );
    }
    const sourceBucket = getCompoWarWeightBucket(member.effectiveWeight);
    if (!sourceBucket) return exclusion("unsupported_weight", "weight is outside the shared classification bands");
    if (sourceBucket === "TH19") factualTh19Count += 1;
    const nativeBucket = bucketForSource(sourceBucket, input.registry);
    if (!nativeBucket) return exclusion("unsupported_weight", `shared bucket ${sourceBucket} is not in the native registry`);
    rawWeights.push(Number.isInteger(member.rawWeight) && (member.rawWeight as number) > 0 ? member.rawWeight as number : 0);
    effectiveWeights.push(member.effectiveWeight as number);
    resolvedWeightCounts[resolvedStatus(member.effectiveWeightStatus)] += 1;
    bucketCounts[nativeBucket.id] += 1;
  }
  if (!hasSufficientReferenceWeightAnchors({
    raw: resolvedWeightCounts.RAW,
    deferred: resolvedWeightCounts.DEFERRED,
    estimated: resolvedWeightCounts.ESTIMATED,
    minimumDirectWeightAnchors: input.minimumDirectWeightAnchors,
  })) {
    return exclusion(
      "insufficient_weight_support",
      `resolved roster has only ${resolvedWeightCounts.RAW + resolvedWeightCounts.DEFERRED} direct weight anchors for ${resolvedWeightCounts.ESTIMATED} estimated members`,
    );
  }
  const totalEffectiveWeight = effectiveWeights.reduce((sum, value) => sum + value, 0);
  const totalRawWeight = rawWeights.reduce((sum, value) => sum + value, 0);
  if (
    !Number.isInteger(roster.totalRawWeight) ||
    !Number.isInteger(roster.totalEffectiveWeight) ||
    roster.totalRawWeight !== totalRawWeight ||
    roster.totalEffectiveWeight !== totalEffectiveWeight
  ) {
    return exclusion("total_weight_mismatch", "roster totals do not equal the selected raw/deferred/inferred member weights");
  }
  const band = findBand(totalEffectiveWeight, input.bands);
  if (!band) return exclusion("no_reference_band", `no reference band for total weight ${totalEffectiveWeight}`);
  return {
    qualified: {
      clanTag: input.normalizedClanTag,
      band,
      bucketCounts,
      totalEffectiveWeight,
      th19Count: factualTh19Count,
      resolvedWeightCounts,
      sourceObservationTimes,
    },
    exclusion: null,
  };
}

/** Purpose: evaluate retained source rosters with the shared native qualification rules for diagnostics and sensitivity analysis. */
export function evaluateNativeReferenceCohort(
  input: NativeReferenceCohortEvaluationInput,
): NativeReferenceCohortEvaluation {
  const registry = input.bucketRegistry ?? NATIVE_REFERENCE_BUCKET_REGISTRY;
  const evaluationAt = parseDate(input.evaluationAt);
  const eraStart = parseDate(input.eraPolicy.eraStartIso);
  const eraEnd = parseDate(input.eraPolicy.eraEndIso);
  const minimumDirectWeightAnchors = input.minimumDirectWeightAnchors ?? NATIVE_REFERENCE_MIN_DIRECT_WEIGHT_ANCHORS;
  if (
    !evaluationAt ||
    !eraStart ||
    !eraEnd ||
    input.eraPolicy.policyVersion !== NATIVE_REFERENCE_ERA_POLICY_VERSION ||
    eraStart.getTime() > eraEnd.getTime() ||
    evaluationAt.getTime() < eraStart.getTime() ||
    evaluationAt.getTime() > eraEnd.getTime() ||
    !Number.isInteger(minimumDirectWeightAnchors) ||
    minimumDirectWeightAnchors < 0
  ) {
    throw new NativeReferenceCandidateConfigurationError(
      "invalid_cohort_evaluation",
      "cohort evaluation policy or direct-anchor threshold is invalid",
    );
  }
  const normalizedRosters = input.sourceRosters.map((roster) => ({
    roster,
    normalizedClanTag: normalizeIdentity(roster.clanTag),
  }));
  const clanCounts = normalizedRosters.reduce<Map<string, number>>((counts, row) => {
    if (row.normalizedClanTag) counts.set(row.normalizedClanTag, (counts.get(row.normalizedClanTag) ?? 0) + 1);
    return counts;
  }, new Map());
  const exclusions: NativeReferenceExclusion[] = [];
  const qualified: NativeReferenceQualifiedRoster[] = [];
  for (const row of normalizedRosters) {
    if (!row.normalizedClanTag) {
      exclusions.push({
        clanTag: null,
        bandKey: null,
        bandAttribution: "UNATTRIBUTABLE",
        reasonCode: "invalid_clan_identity",
        reason: "clan identity is missing or invalid",
      });
      continue;
    }
    const result = qualifyRoster({
      roster: row.roster,
      normalizedClanTag: row.normalizedClanTag,
      duplicateClan: (clanCounts.get(row.normalizedClanTag) ?? 0) > 1,
      policy: input.eraPolicy,
      evaluationAt,
      bands: input.bandDefinitions,
      registry,
      minimumDirectWeightAnchors,
    });
    if (result.qualified) qualified.push(result.qualified);
    if (result.exclusion) {
      const attributableBand = inferIndependentlySupportableBand(row.roster, input.bandDefinitions);
      exclusions.push({
        ...result.exclusion,
        bandKey: attributableBand ? bandKey(attributableBand) : null,
        bandAttribution: attributableBand ? "INDEPENDENT" : "UNATTRIBUTABLE",
      });
    }
  }
  return {
    qualified,
    exclusions: [...exclusions].sort(compareCanonical),
  };
}

/**
 * Purpose: evaluate a cohort under an explicit diagnostic what-if policy.
 * This shares qualification and band aggregation with ordinary candidates but
 * deliberately does not produce a candidate artifact or publication-shaped
 * policy metadata.
 */
export function evaluateNativeReferenceCohortDiagnostic(
  input: NativeReferenceCohortEvaluationInput & NativeReferenceCohortDiagnosticOptions & { sampleThreshold: number },
): NativeReferenceCohortDiagnosticEvaluation {
  if (!Number.isInteger(input.sampleThreshold) || input.sampleThreshold <= 0) {
    throw new NativeReferenceCandidateConfigurationError(
      "invalid_sample_threshold",
      "diagnostic sample threshold must be a positive integer",
    );
  }
  const registry = input.bucketRegistry ?? NATIVE_REFERENCE_BUCKET_REGISTRY;
  const cohort = evaluateNativeReferenceCohort(input);
  const bandDiagnostics = sortedBands(input.bandDefinitions).map((band) => {
    const rows = cohort.qualified.filter((roster) => bandKey(roster.band) === bandKey(band));
    const observedCandidateCount = input.sourceRosters.filter(
      (roster) => bandKey(inferIndependentlySupportableBand(roster, input.bandDefinitions) ?? { weightMinInclusive: -1, weightMaxInclusive: -1 }) === bandKey(band),
    ).length;
    const observedBucketTotals = emptyCounts(registry);
    const resolvedWeightCounts = { RAW: 0, DEFERRED: 0, ESTIMATED: 0, UNRESOLVED: 0 };
    for (const row of rows) {
      for (const bucket of registry) observedBucketTotals[bucket.id] += row.bucketCounts[bucket.id] ?? 0;
      for (const status of Object.keys(resolvedWeightCounts) as Array<keyof typeof resolvedWeightCounts>) {
        resolvedWeightCounts[status] += row.resolvedWeightCounts[status];
      }
    }
    const averages = Object.fromEntries(
      registry.map((bucket) => [bucket.id, rows.length > 0 ? observedBucketTotals[bucket.id]! / rows.length : 0]),
    );
    const normalized = rows.length > 0
      ? normalizeAverageCounts({ averages, registry, targetTotal: NATIVE_REFERENCE_TARGET_TOTAL })
      : { counts: {}, invalidReason: null };
    const bandExclusions = cohort.exclusions.filter(
      (exclusion) => exclusion.bandKey === bandKey(band) && exclusion.bandAttribution === "INDEPENDENT",
    );
    const qualifyingRosterCount = rows.length;
    const distinctQualifyingClanCount = new Set(rows.map((row) => row.clanTag)).size;
    const qualityOnlyExclusionCount = bandExclusions.filter(
      (exclusion) => exclusion.reasonCode === "insufficient_weight_support",
    ).length;
    const supported = qualifyingRosterCount >= input.sampleThreshold && distinctQualifyingClanCount >= input.sampleThreshold && !normalized.invalidReason;
    const reasonCode: NativeReferenceBandDiagnostic["reasonCode"] = qualifyingRosterCount === 0
      ? observedCandidateCount === 0 && bandExclusions.length === 0 ? "no_source" : "invalid_evidence"
      : normalized.invalidReason
        ? "invalid_evidence"
        : qualifyingRosterCount < input.sampleThreshold || distinctQualifyingClanCount < input.sampleThreshold
          ? "insufficient_source"
          : "supported";
    const targets = supported
      ? registry.map((bucket) => ({
          bucketId: bucket.id,
          status: "SUPPORTED" as const,
          countStatus: (observedBucketTotals[bucket.id] ?? 0) === 0
            ? "EXPLICIT_ZERO" as const
            : normalized.counts[bucket.id] === 0
              ? "ROUNDED_ZERO" as const
              : "POSITIVE" as const,
          observedTotal: observedBucketTotals[bucket.id] ?? 0,
          observedAverage: averages[bucket.id] ?? 0,
          targetCount: normalized.counts[bucket.id]!,
          reasonCode: null,
        }))
      : buildUnknownTargets(registry, reasonCode);
    return {
      band,
      status: supported ? "SUPPORTED" as const : "UNKNOWN" as const,
      reasonCode,
      observedCandidateCount,
      qualifyingRosterCount,
      usableRosterCount: qualifyingRosterCount + qualityOnlyExclusionCount,
      distinctQualifyingClanCount,
      excludedRosterCount: bandExclusions.length,
      exclusionCounts: countReasons(bandExclusions),
      th19ContainingRosterCount: rows.filter((row) => row.th19Count > 0).length,
      observedBucketTotals,
      averageBucketCounts: averages,
      resolvedWeightCounts,
      normalizedTargets: targets,
    };
  });
  const diagnostics = input.bandLayoutPolicy
    && validateAlignedBandLayout(sortedBands(input.bandDefinitions), input.bandLayoutPolicy) === null
    ? attachSparseBandEstimates(bandDiagnostics, registry)
    : bandDiagnostics;
  const supportedBandCount = diagnostics.filter((band) => band.status === "SUPPORTED").length;
  return {
    ...cohort,
    diagnostics,
    overallStatus: supportedBandCount === 0 ? "UNKNOWN" : supportedBandCount === diagnostics.length ? "SUPPORTED" : "PARTIAL",
  };
}

/** The estimate a band is entitled to, recomputed identically by generation and validation. */
function deriveBandEstimate(
  diagnostics: readonly NativeReferenceBandDiagnostic[],
  index: number,
  registry: readonly NativeReferenceBucketDefinition[],
): NativeReferenceBandEstimate | null {
  const evidence = diagnostics.map((diagnostic) => ({
    supported: diagnostic.status === "SUPPORTED",
    reasonCode: diagnostic.reasonCode,
    averages: diagnostic.averageBucketCounts,
  }));
  if (!isEstimableBand(evidence, index)) return null;
  const lower = diagnostics[index - 1]!;
  const upper = diagnostics[index + 1]!;
  const bucketIds = registry.map((bucket) => bucket.id);
  const averageBucketCounts = interpolateAdjacentAverages(lower.averageBucketCounts, upper.averageBucketCounts, bucketIds);
  const normalized = normalizeAveragesToTotal({ averages: averageBucketCounts, bucketIds, targetTotal: NATIVE_REFERENCE_TARGET_TOTAL });
  if (normalized.invalidReason) return null;
  return {
    method: NATIVE_REFERENCE_SPARSE_ESTIMATE_METHOD,
    lowerBandKey: bandKey(lower.band),
    upperBandKey: bandKey(upper.band),
    lowerQualifyingRosterCount: lower.qualifyingRosterCount,
    upperQualifyingRosterCount: upper.qualifyingRosterCount,
    averageBucketCounts,
    targetCounts: normalized.counts,
    reasonCode: NATIVE_REFERENCE_ESTIMATE_REASON_CODE,
  };
}

function attachSparseBandEstimates(
  diagnostics: readonly NativeReferenceBandDiagnostic[],
  registry: readonly NativeReferenceBucketDefinition[],
): NativeReferenceBandDiagnostic[] {
  return diagnostics.map((diagnostic, index) => {
    const estimate = deriveBandEstimate(diagnostics, index, registry);
    return estimate ? { ...diagnostic, estimate } : diagnostic;
  });
}

function buildUnknownTargets(
  registry: readonly NativeReferenceBucketDefinition[],
  reasonCode: string,
): NativeReferenceBucketTarget[] {
  return registry.map((bucket) => ({
    bucketId: bucket.id,
    status: "UNKNOWN",
    countStatus: reasonCode === "invalid_evidence" ? "INVALID_EVIDENCE" : "MISSING_OR_UNSUPPORTED",
    observedTotal: null,
    observedAverage: null,
    targetCount: null,
    reasonCode,
  }));
}

function canonicalizeSourceEvidence(rosters: readonly NativeReferenceSourceRoster[]): unknown[] {
  return [...rosters]
    .map((roster) => {
      const membersByPosition = [...roster.members].sort((left, right) =>
        (left.position ?? Number.MAX_SAFE_INTEGER) - (right.position ?? Number.MAX_SAFE_INTEGER) ||
        canonicalSortKey(left).localeCompare(canonicalSortKey(right)),
      );
      const resolvedMembers = resolveFwaWeightRows(membersByPosition);
      return {
      clanTag: normalizeIdentity(roster.clanTag),
      rosterSize: roster.rosterSize,
      totalRawWeight: roster.totalRawWeight,
      totalEffectiveWeight: roster.totalEffectiveWeight,
      observedAt: parseDate(roster.observedAt)?.toISOString() ?? null,
      sourceUpdatedAt: parseDate(roster.sourceUpdatedAt)?.toISOString() ?? null,
      sourceWarId: roster.sourceWarId,
      sourceWarStartTime: parseDate(roster.sourceWarStartTime)?.toISOString() ?? null,
      sourceWarEndTime: parseDate(roster.sourceWarEndTime)?.toISOString() ?? null,
      sourceWarState: roster.sourceWarState,
      sourceCurrentWarUpdatedAt: parseDate(roster.sourceCurrentWarUpdatedAt)?.toISOString() ?? null,
      sourceIdentityStatus: roster.sourceIdentityStatus ?? "UNAVAILABLE",
      sourceMatchType: roster.sourceMatchType ?? null,
      sourceMemberCompletenessStatus: roster.sourceMemberCompletenessStatus ?? "UNAVAILABLE",
      members: resolvedMembers
        .map((member) => ({
          clanTag: normalizeIdentity(member.clanTag),
          playerTag: normalizeIdentity(member.playerTag),
          position: member.position,
          townHall: member.townHall,
          rawWeight: member.rawWeight,
          effectiveWeight: member.effectiveWeight,
          effectiveWeightStatus: member.effectiveWeightStatus,
          deferredWeight: member.deferredWeight ?? null,
          deferredCreatedAt: parseDate(member.deferredCreatedAt)?.toISOString() ?? null,
          sourceSyncedAt: parseDate(member.sourceSyncedAt)?.toISOString() ?? null,
        }))
        .sort(compareCanonical),
      };
    })
    .sort(compareCanonical);
}

/** Purpose: generate a read-only, versioned native candidate from explicitly qualified persisted evidence. */
export function generateNativeHeatMapRefCandidate(input: NativeCandidateConfig): NativeReferenceCandidateArtifact {
  const registry = input.bucketRegistry ?? NATIVE_REFERENCE_BUCKET_REGISTRY;
  const registryError = validateRegistry(registry);
  const layoutPolicy = input.bandLayoutPolicy
    ?? (input.bandDefinitions === undefined ? DEFAULT_NATIVE_REFERENCE_BAND_LAYOUT_POLICY : undefined);
  const bandDefinitions: readonly NativeReferenceBandDefinition[] = input.bandDefinitions
    ?? deriveAlignedBandLayout(
      input.sourceRosters
        .map((roster) => independentlySupportableTotalWeight(roster))
        .filter((total): total is number => total !== null),
      layoutPolicy,
    );
  const bandError = validateBandDefinitions(bandDefinitions)
    ?? (layoutPolicy ? validateAlignedBandLayout(bandDefinitions, layoutPolicy) : null);
  const policyResult = validatePolicy(input);
  const threshold = input.sampleThreshold === undefined
    ? NATIVE_REFERENCE_DEFAULT_SAMPLE_THRESHOLD
    : Number.isInteger(input.sampleThreshold) && input.sampleThreshold > 0
      ? input.sampleThreshold
      : 0;
  if (registryError || bandError || !policyResult || threshold === 0) {
    const code = threshold === 0
      ? "invalid_sample_threshold"
      : registryError
        ? "invalid_bucket_registry"
        : bandError
          ? "invalid_band_definitions"
          : "invalid_era_policy";
    throw new NativeReferenceCandidateConfigurationError(
      code,
      registryError ?? bandError ?? "evaluation timestamp or era policy is invalid",
    );
  }

  const diagnostic = evaluateNativeReferenceCohortDiagnostic({
    sourceRosters: input.sourceRosters,
    bandDefinitions,
    bandLayoutPolicy: layoutPolicy,
    eraPolicy: policyResult.policy,
    evaluationAt: policyResult.evaluationAt,
    minimumDirectWeightAnchors: NATIVE_REFERENCE_MIN_DIRECT_WEIGHT_ANCHORS,
    bucketRegistry: registry,
    sampleThreshold: threshold,
  });
  const exclusions = [...diagnostic.exclusions];
  const qualified = [...diagnostic.qualified];
  const bandDiagnostics = [...diagnostic.diagnostics];

  const sourceEvidence = canonicalizeSourceEvidence(input.sourceRosters);
  const sourceObservationBounds = boundsFromDates(rawSourceObservationDates(input.sourceRosters));
  const qualifyingSourceObservationBounds = boundsFromDates(qualified.flatMap((row) => row.sourceObservationTimes));
  const source = sourceCategoryFor(input);
  const sourceAuthority = sourceAuthorityFor(input);
  const sourceEvidenceFingerprint = sha256({
    sourceCategory: source.category,
    evidenceTrust: source.trust,
    rawSourceObservationBounds: sourceObservationBounds,
    qualifyingSourceObservationBounds,
    sourceEvidence,
  });
  const canonicalExclusions = [...exclusions].sort((left, right) =>
    compareCanonical(left, right),
  );
  const supportedBandCount = bandDiagnostics.filter((band) => band.status === "SUPPORTED").length;
  const artifactBase = {
    profileId: NATIVE_REFERENCE_PROFILE_ID,
    profileVersion: NATIVE_REFERENCE_PROFILE_VERSION,
    overallStatus: supportedBandCount === 0 ? "UNKNOWN" as const : supportedBandCount === bandDiagnostics.length ? "SUPPORTED" as const : "PARTIAL" as const,
    sourceCategory: source.category,
    evidenceTrust: source.trust,
    sampleThreshold: threshold,
    uncertaintyPolicyVersion: NATIVE_REFERENCE_UNCERTAINTY_POLICY_VERSION,
    sampleQualityPolicyVersion: NATIVE_REFERENCE_SAMPLE_QUALITY_POLICY_VERSION,
    sampleQualityPolicy: {
      minimumDirectWeightAnchors: NATIVE_REFERENCE_MIN_DIRECT_WEIGHT_ANCHORS,
      deferredWeightsCountAsDirectAnchors: true,
      lowerConfidenceSamplesRemainDiagnostic: true,
    },
    eraPolicy: policyResult.policy,
    evaluationAtIso: policyResult.evaluationAt.toISOString(),
    sourceObservationBounds,
    qualifyingSourceObservationBounds,
    bucketDefinitionVersion: NATIVE_REFERENCE_BUCKET_DEFINITION_VERSION,
    bucketDefinitionFingerprint: computeNativeReferenceBucketDefinitionFingerprint(registry),
    bucketRegistry: registry,
    bandDefinitions: sortedBands(bandDefinitions),
    ...(layoutPolicy ? { bandLayout: { policyVersion: layoutPolicy.policyVersion, widthWeight: layoutPolicy.widthWeight } } : {}),
    exclusions: canonicalExclusions,
    exclusionCounts: countReasons(canonicalExclusions),
    unattributedExclusionCount: canonicalExclusions.filter((exclusion) => exclusion.bandAttribution === "UNATTRIBUTABLE").length,
    diagnostics: bandDiagnostics,
    sourceEvidenceFingerprint,
    sourceAuthority,
    unknownReason: supportedBandCount === 0
      ? input.sourceRosters.length === 0 ? "no_source_evidence" : qualified.length === 0 ? "rejected_source_evidence" : "insufficient_source_support"
      : null,
  };
  return { ...artifactBase, contentFingerprint: sha256(artifactBase) };
}

export function computeNativeReferenceBucketDefinitionFingerprint(
  registry: readonly NativeReferenceBucketDefinition[] = NATIVE_REFERENCE_BUCKET_REGISTRY,
  weightBands: readonly { bucket: string; minInclusive: number; maxInclusive: number }[] = ACTIVE_COMPO_WEIGHT_SCHEME.bands,
  scheme: CompoWeightScheme = ACTIVE_COMPO_WEIGHT_SCHEME,
): string {
  return computeCompoWeightSchemeFingerprint(scheme, registry, weightBands);
}

/** Purpose: expose the artifact checksum calculation for contract tests and offline tooling. */
export function computeNativeReferenceCandidateContentFingerprint(
  artifact: Omit<NativeReferenceCandidateArtifact, "contentFingerprint">,
): string {
  return sha256(artifact);
}

/** Purpose: require a roster to have been seen inside the window, even if it was first seen earlier. */
function isConfirmedInWindow(row: Record<string, unknown>, eraStartMs: number, evaluationMs: number): boolean {
  const confirmedMs = new Date(String(row.lastConfirmedAtIso)).getTime();
  return confirmedMs >= eraStartMs && confirmedMs <= evaluationMs && confirmedMs >= new Date(String(row.observedAtIso)).getTime();
}

/** Purpose: keep weight-age claims consistent with selection status and replay restrictions. */
function isValidWeightAge(selected: Record<string, unknown>, replay: boolean): boolean {
  const weightAge = selected.weightAge;
  if (weightAge === null) return selected.status === "EXCLUDED" && selected.reasonCode !== "weights_stale";
  if (!isRecordValue(weightAge)) return false;
  const countKeys = ["changedWeightCount", "unchangedWeightCount", "deferredWeightCount", "estimatedWeightCount"];
  const keys = ["class", "clanSubmittedAtIso", "changeEvidenceObservationIds", ...countKeys];
  if (Object.keys(weightAge).length !== keys.length || !keys.every((key) => key in weightAge)) return false;
  if (!countKeys.every((key) => Number.isInteger(weightAge[key]) && (weightAge[key] as number) >= 0)) return false;
  if (!(NATIVE_REFERENCE_WEIGHT_AGE_CLASSES as readonly string[]).includes(String(weightAge.class))) return false;
  const changeIds = weightAge.changeEvidenceObservationIds;
  if (!Array.isArray(changeIds) || changeIds.some((id) => typeof id !== "string" || !id.trim())) return false;
  const submittedAt = weightAge.clanSubmittedAtIso;
  if (submittedAt !== null && (typeof submittedAt !== "string" || !Number.isFinite(new Date(submittedAt).getTime()))) return false;
  if (replay && (submittedAt !== null || !["RECENTLY_CHANGED", "AGE_UNKNOWN"].includes(String(weightAge.class)))) return false;
  return weightAge.class === "STALE"
    ? selected.status === "EXCLUDED" && selected.reasonCode === "weights_stale"
    : selected.status === "QUALIFYING";
}

function validateNativeReferenceCandidateArtifactInternal(
  artifact: unknown,
): artifact is NativeReferenceCandidateArtifact {
  const isIso = (value: unknown): value is string =>
    typeof value === "string" && Number.isFinite(new Date(value).getTime()) && new Date(value).toISOString() === value;
  const hasExactKeys = (value: Record<string, unknown>, keys: readonly string[]) =>
    Object.keys(value).length === keys.length && keys.every((key) => Object.prototype.hasOwnProperty.call(value, key));
  const isNonnegativeInteger = (value: unknown): value is number => Number.isInteger(value) && (value as number) >= 0;
  const isBoundsRecord = (value: unknown): value is { minIso: string | null; maxIso: string | null } =>
    isRecordValue(value) &&
    Object.keys(value).length === 2 &&
    Object.prototype.hasOwnProperty.call(value, "minIso") &&
    Object.prototype.hasOwnProperty.call(value, "maxIso") &&
    (value.minIso === null || isIso(value.minIso)) &&
    (value.maxIso === null || isIso(value.maxIso));
  if (!isRecordValue(artifact)) return false;
  const candidate = artifact;
  if (
    candidate.profileId !== NATIVE_REFERENCE_PROFILE_ID ||
    ![NATIVE_REFERENCE_PROFILE_VERSION, NATIVE_REFERENCE_LEGACY_PROFILE_VERSION].includes(String(candidate.profileVersion)) ||
    // Historical v2 identity predates dynamic layouts and estimates and must not carry them.
    (candidate.profileVersion === NATIVE_REFERENCE_LEGACY_PROFILE_VERSION && candidate.bandLayout !== undefined) ||
    !["SUPPORTED", "PARTIAL", "UNKNOWN"].includes(String(candidate.overallStatus)) ||
    ![NATIVE_REFERENCE_PERSISTED_SOURCE_CATEGORY, NATIVE_REFERENCE_RETAINED_OBSERVATION_SOURCE_CATEGORY, NATIVE_REFERENCE_SYNTHETIC_SOURCE_CATEGORY].includes(String(candidate.sourceCategory)) ||
    (candidate.sourceCategory === NATIVE_REFERENCE_PERSISTED_SOURCE_CATEGORY && candidate.evidenceTrust !== NATIVE_REFERENCE_PERSISTED_EVIDENCE_TRUST) ||
    (candidate.sourceCategory === NATIVE_REFERENCE_RETAINED_OBSERVATION_SOURCE_CATEGORY && candidate.evidenceTrust !== NATIVE_REFERENCE_RETAINED_OBSERVATION_EVIDENCE_TRUST) ||
    (candidate.sourceCategory === NATIVE_REFERENCE_SYNTHETIC_SOURCE_CATEGORY && candidate.evidenceTrust !== NATIVE_REFERENCE_SYNTHETIC_EVIDENCE_TRUST) ||
    !Number.isInteger(candidate.sampleThreshold) ||
    (candidate.sampleThreshold as number) <= 0 ||
    candidate.uncertaintyPolicyVersion !== NATIVE_REFERENCE_UNCERTAINTY_POLICY_VERSION ||
    candidate.sampleQualityPolicyVersion !== NATIVE_REFERENCE_SAMPLE_QUALITY_POLICY_VERSION ||
    !isRecordValue(candidate.sampleQualityPolicy) ||
    !hasExactKeys(candidate.sampleQualityPolicy, [
      "minimumDirectWeightAnchors",
      "deferredWeightsCountAsDirectAnchors",
      "lowerConfidenceSamplesRemainDiagnostic",
    ]) ||
    candidate.sampleQualityPolicy.minimumDirectWeightAnchors !== NATIVE_REFERENCE_MIN_DIRECT_WEIGHT_ANCHORS ||
    candidate.sampleQualityPolicy.deferredWeightsCountAsDirectAnchors !== true ||
    candidate.sampleQualityPolicy.lowerConfidenceSamplesRemainDiagnostic !== true ||
    !isIso(candidate.evaluationAtIso) ||
    !isRecordValue(candidate.eraPolicy) ||
    typeof candidate.eraPolicy.policyId !== "string" ||
    !candidate.eraPolicy.policyId.trim() ||
    candidate.eraPolicy.policyVersion !== NATIVE_REFERENCE_ERA_POLICY_VERSION ||
    !isIso(candidate.eraPolicy.eraStartIso) ||
    !isIso(candidate.eraPolicy.eraEndIso) ||
    new Date(candidate.eraPolicy.eraStartIso).getTime() > new Date(candidate.eraPolicy.eraEndIso as string).getTime() ||
    new Date(candidate.evaluationAtIso).getTime() < new Date(candidate.eraPolicy.eraStartIso).getTime() ||
    new Date(candidate.evaluationAtIso).getTime() > new Date(candidate.eraPolicy.eraEndIso as string).getTime() ||
    !isBoundsRecord(candidate.sourceObservationBounds) ||
    !isBoundsRecord(candidate.qualifyingSourceObservationBounds) ||
    !isRecordValue(candidate.sourceAuthority)
  ) return false;
  const evaluationMs = new Date(candidate.evaluationAtIso as string).getTime();
  const eraStartMs = new Date(candidate.eraPolicy.eraStartIso as string).getTime();
  const sourceAuthority = candidate.sourceAuthority;
  const authorityStatuses = [
    "identityStatus",
    "completenessStatus",
    "weightProvenanceStatus",
    "sourceGenerationStatus",
    "replayStatus",
    "candidateEligibilityStatus",
    "referencePublicationStatus",
  ] as const;
  if (
    authorityStatuses.some((key) => !["VERIFIED", "UNAVAILABLE", "CONFLICTING"].includes(String(sourceAuthority[key]))) ||
    !Array.isArray(sourceAuthority.reasonCodes) ||
    sourceAuthority.reasonCodes.some((reason) => typeof reason !== "string" || !reason.trim())
  ) return false;
  const expectedAuthorityReasons = candidate.sourceCategory === NATIVE_REFERENCE_PERSISTED_SOURCE_CATEGORY
    ? [
        "exact_war_binding_unavailable",
        "source_completeness_proof_unavailable",
        "source_generation_unbound",
        "persisted_current_state_is_latest_only",
      ]
    : candidate.sourceCategory === NATIVE_REFERENCE_RETAINED_OBSERVATION_SOURCE_CATEGORY
      ? [
          "exact_war_binding_unavailable",
          "source_generation_unbound",
          "retained_quality_evidence_is_diagnostic_only",
        ]
    : ["synthetic_fixture_non_authoritative"];
  if (
    authorityStatuses.some((key) => sourceAuthority[key] !== "UNAVAILABLE") ||
    canonicalSortKey(sourceAuthority.reasonCodes) !== canonicalSortKey(expectedAuthorityReasons)
  ) return false;
  const rawBounds = candidate.sourceObservationBounds;
  const qualifyingBounds = candidate.qualifyingSourceObservationBounds;
  for (const bounds of [rawBounds, qualifyingBounds]) {
    if ((bounds.minIso === null) !== (bounds.maxIso === null) || (bounds.minIso !== null && bounds.maxIso !== null && new Date(bounds.minIso).getTime() > new Date(bounds.maxIso).getTime())) return false;
  }
  if (qualifyingBounds.minIso !== null && qualifyingBounds.maxIso !== null) {
    const eraStart = new Date(candidate.eraPolicy.eraStartIso as string).getTime();
    const eraEnd = new Date(candidate.eraPolicy.eraEndIso as string).getTime();
    const evaluation = new Date(candidate.evaluationAtIso).getTime();
    if (new Date(qualifyingBounds.minIso).getTime() < eraStart || new Date(qualifyingBounds.maxIso).getTime() > eraEnd || new Date(qualifyingBounds.maxIso).getTime() > evaluation) return false;
  }
  // A stored candidate is read with the scheme that produced it, not the currently active one.
  const candidateScheme = resolveCompoWeightSchemeByDefinitionVersion(String(candidate.bucketDefinitionVersion));
  if (!candidateScheme) return false;
  if (
    !Array.isArray(candidate.bucketRegistry) ||
    validateRegistry(candidate.bucketRegistry, candidateScheme) !== null ||
    !Array.isArray(candidate.bandDefinitions) ||
    validateBandDefinitions(candidate.bandDefinitions) !== null
  ) return false;
  const registry = candidate.bucketRegistry as NativeReferenceBucketDefinition[];
  const bands = candidate.bandDefinitions as NativeReferenceBandDefinition[];
  if (
    typeof candidate.bucketDefinitionFingerprint !== "string" ||
    candidate.bucketDefinitionFingerprint !== computeNativeReferenceBucketDefinitionFingerprint(registry, candidateScheme.bands, candidateScheme) ||
    !/^[a-f0-9]{64}$/i.test(String(candidate.sourceEvidenceFingerprint)) ||
    !/^[a-f0-9]{64}$/i.test(String(candidate.contentFingerprint)) ||
    !Array.isArray(candidate.exclusions) ||
    !Array.isArray(candidate.diagnostics) ||
    candidate.diagnostics.length !== bands.length ||
    !isNonnegativeInteger(candidate.unattributedExclusionCount)
  ) return false;
  const expectedBandKeys = new Set(bands.map(bandKey));
  const registryIds = registry.map((bucket) => bucket.id);
  const diagnosticKeys = new Set<string>();
  if (canonicalSortKey(bands) !== canonicalSortKey(sortedBands(bands))) return false;
  const exclusionReasonCodes = new Set<NativeReferenceExclusionReasonCode>([
    "invalid_clan_identity", "duplicate_clan_observation", "roster_size", "duplicate_player_identity",
    "missing_or_invalid_position", "duplicate_position", "invalid_weight", "unsupported_weight", "imputed_weight", "unresolved_weight", "insufficient_weight_support", "non_fwa_source",
    "source_metadata", "era_policy", "observation_timestamp", "member_roster_mismatch", "total_weight_mismatch", "no_reference_band",
  ]);
  const exclusionRows = candidate.exclusions as unknown[];
  for (const exclusionValue of exclusionRows) {
    if (!isRecordValue(exclusionValue)) return false;
    const exclusion = exclusionValue;
    if (
      (exclusion.clanTag !== null && (typeof exclusion.clanTag !== "string" || normalizeIdentity(exclusion.clanTag) !== exclusion.clanTag)) ||
      (exclusion.bandAttribution === "INDEPENDENT" && (typeof exclusion.bandKey !== "string" || !expectedBandKeys.has(exclusion.bandKey))) ||
      (exclusion.bandAttribution === "UNATTRIBUTABLE" && exclusion.bandKey !== null) ||
      !["INDEPENDENT", "UNATTRIBUTABLE"].includes(String(exclusion.bandAttribution)) ||
      typeof exclusion.reasonCode !== "string" || !exclusionReasonCodes.has(exclusion.reasonCode as NativeReferenceExclusionReasonCode) ||
      typeof exclusion.reason !== "string" || !exclusion.reason.trim()
    ) return false;
  }
  const expectedExclusionCounts = countReasons(exclusionRows as NativeReferenceExclusion[]);
  if (!isRecordValue(candidate.exclusionCounts) || canonicalSortKey(candidate.exclusionCounts) !== canonicalSortKey(expectedExclusionCounts)) return false;
  if (candidate.unattributedExclusionCount !== exclusionRows.filter((row) => isRecordValue(row) && row.bandAttribution === "UNATTRIBUTABLE").length) return false;
  for (const diagnosticValue of candidate.diagnostics) {
    if (!isRecordValue(diagnosticValue) || !isRecordValue(diagnosticValue.band)) return false;
    const diagnostic = diagnosticValue as unknown as NativeReferenceBandDiagnostic;
    const key = bandKey(diagnostic.band);
    if (
      !Number.isInteger(diagnostic.band.weightMinInclusive) ||
      !Number.isInteger(diagnostic.band.weightMaxInclusive) ||
      !expectedBandKeys.has(key) ||
      diagnosticKeys.has(key)
    ) return false;
    diagnosticKeys.add(key);
    if (
      !["SUPPORTED", "UNKNOWN"].includes(diagnostic.status) ||
      !["supported", "no_source", "insufficient_source", "invalid_evidence"].includes(diagnostic.reasonCode) ||
      ![diagnostic.observedCandidateCount, diagnostic.qualifyingRosterCount, diagnostic.distinctQualifyingClanCount, diagnostic.excludedRosterCount, diagnostic.th19ContainingRosterCount].every(isNonnegativeInteger) ||
      diagnostic.qualifyingRosterCount > diagnostic.observedCandidateCount ||
      diagnostic.distinctQualifyingClanCount > diagnostic.qualifyingRosterCount ||
      diagnostic.th19ContainingRosterCount > diagnostic.qualifyingRosterCount ||
      !isNonnegativeInteger(diagnostic.usableRosterCount) ||
      diagnostic.usableRosterCount > diagnostic.observedCandidateCount ||
      diagnostic.qualifyingRosterCount > diagnostic.usableRosterCount ||
      !isRecordValue(diagnostic.observedBucketTotals) ||
      !isRecordValue(diagnostic.averageBucketCounts) ||
      !isRecordValue(diagnostic.resolvedWeightCounts) ||
      !isRecordValue(diagnostic.exclusionCounts) ||
      !Array.isArray(diagnostic.normalizedTargets) ||
      !hasExactKeys(diagnostic.observedBucketTotals, registryIds) ||
      !hasExactKeys(diagnostic.averageBucketCounts, registryIds)
    ) return false;
    const provenanceKeys = ["RAW", "DEFERRED", "ESTIMATED", "UNRESOLVED"] as const;
    if (
      !hasExactKeys(diagnostic.resolvedWeightCounts, provenanceKeys) ||
      provenanceKeys.some((key) => !isNonnegativeInteger(diagnostic.resolvedWeightCounts[key])) ||
      Object.values(diagnostic.resolvedWeightCounts).reduce((sum, count) => sum + count, 0) !== diagnostic.qualifyingRosterCount * NATIVE_REFERENCE_TARGET_TOTAL
    ) return false;
    if (diagnostic.resolvedWeightCounts.UNRESOLVED !== 0) return false;
    const observedTotal = registry.reduce((sum, bucket) => {
      const value = diagnostic.observedBucketTotals[bucket.id];
      return Number.isInteger(value) && (value as number) >= 0 ? sum + (value as number) : Number.NaN;
    }, 0);
    if (!Number.isFinite(observedTotal) || observedTotal !== diagnostic.qualifyingRosterCount * NATIVE_REFERENCE_TARGET_TOTAL) return false;
    for (const bucket of registry) {
      const total = diagnostic.observedBucketTotals[bucket.id];
      const average = diagnostic.averageBucketCounts[bucket.id];
      if (!Number.isInteger(total) || (total as number) < 0 || !Number.isFinite(average) || (average as number) < 0 || (average as number) !== ((total as number) / Math.max(1, diagnostic.qualifyingRosterCount))) return false;
    }
    const expectedBandExclusionCounts = countReasons(exclusionRows.filter((row) => isRecordValue(row) && row.bandAttribution === "INDEPENDENT" && row.bandKey === key) as NativeReferenceExclusion[]);
    const expectedExcludedRosterCount = Object.values(expectedBandExclusionCounts).reduce((sum, count) => sum + count, 0);
    const expectedQualityOnlyExclusionCount = (exclusionRows.filter(
      (row) => isRecordValue(row) && row.bandAttribution === "INDEPENDENT" && row.bandKey === key && row.reasonCode === "insufficient_weight_support",
    ) as NativeReferenceExclusion[]).length;
    if (
      canonicalSortKey(diagnostic.exclusionCounts) !== canonicalSortKey(expectedBandExclusionCounts) ||
      diagnostic.excludedRosterCount !== expectedExcludedRosterCount ||
      diagnostic.usableRosterCount !== diagnostic.qualifyingRosterCount + expectedQualityOnlyExclusionCount ||
      diagnostic.observedCandidateCount !== diagnostic.qualifyingRosterCount + diagnostic.excludedRosterCount ||
      diagnostic.distinctQualifyingClanCount !== diagnostic.qualifyingRosterCount
    ) return false;
    const targets = diagnostic.normalizedTargets as unknown[];
    if (targets.length !== registry.length) return false;
    for (let index = 0; index < targets.length; index += 1) {
      const targetValue = targets[index];
      if (!isRecordValue(targetValue) || targetValue.bucketId !== registry[index]!.id) return false;
    }
    const normalized = diagnostic.qualifyingRosterCount > 0
      ? (candidate.profileVersion === NATIVE_REFERENCE_LEGACY_PROFILE_VERSION ? normalizeAverageCountsLegacy : normalizeAverageCounts)({ averages: diagnostic.averageBucketCounts, registry, targetTotal: NATIVE_REFERENCE_TARGET_TOTAL })
      : { counts: {}, invalidReason: null };
    const expectedReasonCode: NativeReferenceBandDiagnostic["reasonCode"] = diagnostic.qualifyingRosterCount === 0
      ? diagnostic.observedCandidateCount === 0 ? "no_source" : "invalid_evidence"
      : normalized.invalidReason
        ? "invalid_evidence"
        : diagnostic.qualifyingRosterCount < (candidate.sampleThreshold as number)
          ? "insufficient_source"
          : "supported";
    const supported = expectedReasonCode === "supported";
    if (diagnostic.reasonCode !== expectedReasonCode || diagnostic.status !== (supported ? "SUPPORTED" : "UNKNOWN")) return false;
    if (supported) {
      if (normalized.invalidReason) return false;
      for (let index = 0; index < targets.length; index += 1) {
        const target = targets[index] as Record<string, unknown>;
        const observed = diagnostic.observedBucketTotals[registry[index]!.id];
        const average = diagnostic.averageBucketCounts[registry[index]!.id];
        const expectedCount = normalized.counts[registry[index]!.id]!;
        const expectedCountStatus = observed === 0 ? "EXPLICIT_ZERO" : expectedCount === 0 ? "ROUNDED_ZERO" : "POSITIVE";
        if (
          target.status !== "SUPPORTED" || target.countStatus !== expectedCountStatus || target.observedTotal !== observed || target.observedAverage !== average ||
          target.targetCount !== expectedCount || target.reasonCode !== null
        ) return false;
      }
    } else {
      const expectedCountStatus = diagnostic.reasonCode === "invalid_evidence" ? "INVALID_EVIDENCE" : "MISSING_OR_UNSUPPORTED";
      for (const targetValue of targets) {
        const target = targetValue as Record<string, unknown>;
        if (target.status !== "UNKNOWN" || target.countStatus !== expectedCountStatus || target.observedTotal !== null || target.observedAverage !== null || target.targetCount !== null || target.reasonCode !== diagnostic.reasonCode) return false;
      }
    }
  }
  if (diagnosticKeys.size !== expectedBandKeys.size) return false;
  const diagnostics = candidate.diagnostics as unknown as NativeReferenceBandDiagnostic[];
  // Dynamic layout and sparse-band estimates are recomputed, never trusted: absent layout means no estimates.
  if (candidate.bandLayout !== undefined) {
    if (
      !isRecordValue(candidate.bandLayout) ||
      !hasExactKeys(candidate.bandLayout, ["policyVersion", "widthWeight"]) ||
      validateAlignedBandLayout(bands, candidate.bandLayout) !== null
    ) return false;
  }
  for (let index = 0; index < diagnostics.length; index += 1) {
    if (bandKey(diagnostics[index]!.band) !== bandKey(bands[index]!)) return false;
    const expectedEstimate = candidate.bandLayout !== undefined ? deriveBandEstimate(diagnostics, index, registry) : null;
    const actualEstimate = (diagnostics[index] as { estimate?: unknown }).estimate;
    if ((expectedEstimate === null) !== (actualEstimate === undefined)) return false;
    if (expectedEstimate !== null && canonicalSortKey(expectedEstimate) !== canonicalSortKey(actualEstimate)) return false;
  }
  const totalQualifyingRosterCount = diagnostics.reduce((sum, diagnostic) => sum + diagnostic.qualifyingRosterCount, 0);
  if ((qualifyingBounds.minIso === null) !== (totalQualifyingRosterCount === 0)) return false;
  const supportedCount = diagnostics.filter((diagnostic) => diagnostic.status === "SUPPORTED").length;
  const expectedOverall = supportedCount === 0 ? "UNKNOWN" : supportedCount === bands.length ? "SUPPORTED" : "PARTIAL";
  if (candidate.overallStatus !== expectedOverall) return false;
  if (supportedCount > 0) {
    if (candidate.unknownReason !== null) return false;
  } else {
    const totalObservedCandidateCount = diagnostics.reduce((sum, diagnostic) => sum + diagnostic.observedCandidateCount, 0);
    const expectedUnknownReason = totalQualifyingRosterCount > 0
      ? "insufficient_source_support"
      : totalObservedCandidateCount > 0 || exclusionRows.length > 0
        ? "rejected_source_evidence"
        : "no_source_evidence";
    if (candidate.unknownReason !== expectedUnknownReason) return false;
  }
  if (candidate.sourceCategory === NATIVE_REFERENCE_RETAINED_OBSERVATION_SOURCE_CATEGORY) {
    const aggregation = candidate.observationAggregation;
    if (!isRecordValue(aggregation)) return false;
    if (!hasExactKeys(aggregation, [
      "contractVersion", "mode", "selectionPolicyVersion", "qualityPolicyVersion", "coverageStatus", "observationCount", "population",
      "selectedObservationCount", "excludedObservationCount", "skippedObservationCount", "qualityEvidenceRevisionCount",
      "selectedObservations", "lineage", "defermentScope", "authorityLimitations",
    ])) return false;
    if (
      aggregation.contractVersion !== NATIVE_REFERENCE_OBSERVATION_AGGREGATION_CONTRACT_VERSION ||
      aggregation.selectionPolicyVersion !== NATIVE_REFERENCE_OBSERVATION_SELECTION_POLICY_VERSION ||
      aggregation.qualityPolicyVersion !== NATIVE_REFERENCE_OBSERVATION_QUALITY_POLICY_VERSION ||
      !["PUBLICATION", "REPLAY"].includes(String(aggregation.mode)) ||
      !["VERIFIED", "AMBIGUOUS"].includes(String(aggregation.coverageStatus)) ||
      !isRecordValue(aggregation.population) ||
      !hasExactKeys(aggregation.population, ["catalogSyncedAtIso", "activeClanCount", "activeClanFingerprint"]) ||
      !(aggregation.population.catalogSyncedAtIso === null || isIso(aggregation.population.catalogSyncedAtIso)) ||
      !isNonnegativeInteger(aggregation.population.activeClanCount) ||
      !/^[a-f0-9]{64}$/.test(String(aggregation.population.activeClanFingerprint)) ||
      ![aggregation.observationCount, aggregation.selectedObservationCount, aggregation.excludedObservationCount, aggregation.skippedObservationCount, aggregation.qualityEvidenceRevisionCount].every(isNonnegativeInteger) ||
      !Array.isArray(aggregation.selectedObservations) ||
      !Array.isArray(aggregation.lineage) ||
      !Array.isArray(aggregation.authorityLimitations) ||
      aggregation.authorityLimitations.some((value) => typeof value !== "string" || !value.trim())
    ) return false;
    const selectedObservations = aggregation.selectedObservations as unknown[];
    const lineage = aggregation.lineage as unknown[];
    const selectedIds = new Set<string>();
    const selectedClans = new Set<string>();
    const selectedById = new Map<string, Record<string, unknown>>();
    for (const value of selectedObservations) {
      if (!isRecordValue(value) || !hasExactKeys(value, [
        "clanTag", "observationId", "rosterFingerprint", "firstObservedAtIso", "observedAtIso", "ingestedAtIso", "lastConfirmedAtIso",
        "qualityEvidenceId", "qualityFingerprint", "qualityFirstObservedAtIso", "qualityObservedAtIso", "qualityIngestedAtIso",
        "status", "reasonCode", "weightAge",
      ])) return false;
      if (!isValidWeightAge(value, aggregation.mode === "REPLAY")) return false;
      const clanTag = normalizeIdentity(value.clanTag);
      if (
        !clanTag || value.clanTag !== clanTag || typeof value.observationId !== "string" || !value.observationId.trim() ||
        typeof value.rosterFingerprint !== "string" || !value.rosterFingerprint.trim() ||
        !isIso(value.firstObservedAtIso) || !isIso(value.observedAtIso) || !isIso(value.ingestedAtIso) ||
        new Date(value.firstObservedAtIso).getTime() > new Date(value.observedAtIso).getTime() ||
        new Date(value.observedAtIso).getTime() > new Date(value.ingestedAtIso).getTime() ||
        !isConfirmedInWindow(value, eraStartMs, evaluationMs) ||
        new Date(value.observedAtIso).getTime() > evaluationMs ||
        new Date(value.ingestedAtIso).getTime() > evaluationMs ||
        !["QUALIFYING", "EXCLUDED"].includes(String(value.status)) ||
        (value.status === "QUALIFYING" && value.reasonCode !== null) ||
        (value.status === "EXCLUDED" && (typeof value.reasonCode !== "string" || !value.reasonCode.trim())) ||
        selectedIds.has(value.observationId) || selectedClans.has(clanTag)
      ) return false;
      const qualityFields = [value.qualityEvidenceId, value.qualityFingerprint, value.qualityFirstObservedAtIso, value.qualityObservedAtIso, value.qualityIngestedAtIso];
      const allQualityNull = qualityFields.every((field) => field === null);
      const allQualityPresent = qualityFields.every((field) => field !== null);
      if (
        (!allQualityNull && !allQualityPresent) ||
        (allQualityPresent && (
          typeof value.qualityEvidenceId !== "string" || !value.qualityEvidenceId.trim() ||
          typeof value.qualityFingerprint !== "string" || !value.qualityFingerprint.trim() ||
          !isIso(value.qualityFirstObservedAtIso) || !isIso(value.qualityObservedAtIso) || !isIso(value.qualityIngestedAtIso) ||
          new Date(value.qualityFirstObservedAtIso).getTime() > new Date(value.qualityObservedAtIso).getTime() ||
          new Date(value.qualityObservedAtIso).getTime() > new Date(value.qualityIngestedAtIso).getTime() ||
          // A confirmed roster first seen before the window may carry its quality revision from then.
          (new Date(value.qualityFirstObservedAtIso).getTime() < eraStartMs && new Date(value.firstObservedAtIso).getTime() >= eraStartMs) ||
          new Date(value.qualityIngestedAtIso).getTime() > evaluationMs
        ))) return false;
      if (value.status === "QUALIFYING" && !allQualityPresent) return false;
      selectedIds.add(value.observationId);
      selectedClans.add(clanTag);
      selectedById.set(value.observationId, value);
    }
    if (selectedObservations.filter((value) => isRecordValue(value) && value.status === "QUALIFYING").length > (aggregation.population.activeClanCount as number)) return false;
    if (aggregation.selectedObservationCount !== selectedObservations.length || aggregation.excludedObservationCount !== selectedObservations.filter((value) => isRecordValue(value) && value.status === "EXCLUDED").length) return false;
    const lineageIds = new Set<string>();
    const lineageQualityIds = new Set<string>();
    let skippedCount = 0;
    let ambiguousLineageCount = 0;
    for (const value of lineage) {
      const lineageKeys = ["clanTag", "observationId", "rosterFingerprint", "firstObservedAtIso", "observedAtIso", "ingestedAtIso", "lastConfirmedAtIso", "selectionStatus", "qualityEvidenceIds"];
      if (!isRecordValue(value) || (!hasExactKeys(value, lineageKeys) && !hasExactKeys(value, [...lineageKeys, "weightProvenance"]))) return false;
      const clanTag = normalizeIdentity(value.clanTag);
      if (
        !clanTag || value.clanTag !== clanTag || typeof value.observationId !== "string" || !value.observationId.trim() ||
        typeof value.rosterFingerprint !== "string" || !value.rosterFingerprint.trim() || !isIso(value.firstObservedAtIso) ||
        !isIso(value.observedAtIso) || !isIso(value.ingestedAtIso) ||
        new Date(value.firstObservedAtIso).getTime() > new Date(value.observedAtIso).getTime() ||
        new Date(value.observedAtIso).getTime() > new Date(value.ingestedAtIso).getTime() ||
        !isConfirmedInWindow(value, eraStartMs, evaluationMs) ||
        new Date(value.observedAtIso).getTime() > evaluationMs ||
        new Date(value.ingestedAtIso).getTime() > evaluationMs ||
        !["SELECTED", "SKIPPED_SIZE", "AMBIGUOUS", "WEIGHT_CHANGE_EVIDENCE"].includes(String(value.selectionStatus)) ||
        !Array.isArray(value.qualityEvidenceIds) || value.qualityEvidenceIds.some((id) => typeof id !== "string" || !id.trim() || lineageQualityIds.has(id)) ||
        (value.weightProvenance !== undefined && (!isRecordValue(value.weightProvenance) || !hasExactKeys(value.weightProvenance, ["RAW", "DEFERRED", "ESTIMATED", "UNRESOLVED"]) || ![value.weightProvenance.RAW, value.weightProvenance.DEFERRED, value.weightProvenance.ESTIMATED, value.weightProvenance.UNRESOLVED].every(isNonnegativeInteger))) ||
        lineageIds.has(value.observationId)
      ) return false;
      lineageIds.add(value.observationId);
      for (const id of value.qualityEvidenceIds) lineageQualityIds.add(id as string);
      if (value.selectionStatus === "SKIPPED_SIZE") skippedCount += 1;
      if (value.selectionStatus === "AMBIGUOUS") ambiguousLineageCount += 1;
      if (value.selectionStatus === "SELECTED" && !selectedIds.has(value.observationId)) return false;
      if (value.selectionStatus === "AMBIGUOUS" && !selectedIds.has(value.observationId)) {
        const matchingClan = selectedObservations.some((selected) => isRecordValue(selected) && selected.clanTag === clanTag);
        if (!matchingClan) return false;
      }
      if (["SKIPPED_SIZE", "WEIGHT_CHANGE_EVIDENCE"].includes(String(value.selectionStatus)) && (selectedIds.has(value.observationId) || !selectedClans.has(clanTag))) return false;
    }
    if (
      aggregation.skippedObservationCount !== skippedCount ||
      (aggregation.observationCount as number) < lineage.length ||
      aggregation.qualityEvidenceRevisionCount !== lineageQualityIds.size ||
      aggregation.coverageStatus === "VERIFIED" && ambiguousLineageCount > 0 ||
      aggregation.coverageStatus === "AMBIGUOUS" && ambiguousLineageCount === 0 && !selectedObservations.some((value) => isRecordValue(value) && value.reasonCode === "quality_evidence_ambiguous") && !aggregation.authorityLimitations.includes("malformed_observation_available_as_of_cutoff") ||
      aggregation.coverageStatus !== "AMBIGUOUS" && (ambiguousLineageCount > 0 || selectedObservations.some((value) => isRecordValue(value) && value.reasonCode === "quality_evidence_ambiguous") || aggregation.authorityLimitations.includes("malformed_observation_available_as_of_cutoff")) ||
      aggregation.coverageStatus !== "VERIFIED" && candidate.overallStatus !== "UNKNOWN"
    ) return false;
    if (aggregation.authorityLimitations.includes("malformed_observation_available_as_of_cutoff") && aggregation.coverageStatus !== "AMBIGUOUS") return false;
    for (const [observationId, selected] of selectedById) {
      const entry = lineage.find((value) => isRecordValue(value) && value.observationId === observationId) as Record<string, unknown> | undefined;
      const weightAge = selected.weightAge as { changeEvidenceObservationIds: string[] } | null;
      if (weightAge?.changeEvidenceObservationIds.some((id) => !lineage.some((value) => isRecordValue(value) && value.observationId === id && value.clanTag === selected.clanTag && value.selectionStatus === "WEIGHT_CHANGE_EVIDENCE"))) return false;
      if (!entry || ["SKIPPED_SIZE", "WEIGHT_CHANGE_EVIDENCE"].includes(String(entry.selectionStatus)) || aggregation.coverageStatus === "VERIFIED" && entry.selectionStatus !== "SELECTED") return false;
      if (entry.clanTag !== selected.clanTag || entry.rosterFingerprint !== selected.rosterFingerprint) return false;
    }
    if (aggregation.defermentScope !== null) {
      if (!isRecordValue(aggregation.defermentScope) || !hasExactKeys(aggregation.defermentScope, ["guildId", "clanTag"]) || typeof aggregation.defermentScope.guildId !== "string" || !aggregation.defermentScope.guildId.trim() || normalizeIdentity(aggregation.defermentScope.clanTag) !== aggregation.defermentScope.clanTag) return false;
    }
  } else if (candidate.observationAggregation !== undefined) {
    return false;
  }
  const { contentFingerprint, ...payload } = candidate;
  return sha256(payload) === contentFingerprint;
}

export function validateNativeReferenceCandidateArtifact(
  artifact: unknown,
): artifact is NativeReferenceCandidateArtifact {
  try {
    return validateNativeReferenceCandidateArtifactInternal(artifact);
  } catch {
    return false;
  }
}

export const normalizeNativeReferenceAverageCountsForTest = normalizeAverageCounts;
export const normalizeNativeReferenceAverageCountsLegacyForTest = normalizeAverageCountsLegacy;
export const validateNativeReferenceRegistryForTest = validateRegistry;
