import { createHash } from "node:crypto";
import type { Prisma, PrismaClient } from "@prisma/client";
import { prisma } from "../prisma";
import {
  DEFAULT_NATIVE_REFERENCE_BAND_LAYOUT_POLICY,
  NATIVE_REFERENCE_ESTIMATE_REASON_CODE,
  validateAlignedBandLayout,
} from "../helper/nativeHeatMapRefBands";
import { NativeHeatMapRefObservationCandidateService } from "./NativeHeatMapRefObservationCandidateService";
import {
  NATIVE_REFERENCE_BUCKET_REGISTRY,
  NATIVE_REFERENCE_MIN_DIRECT_WEIGHT_ANCHORS,
  NATIVE_REFERENCE_PROFILE_ID,
  NATIVE_REFERENCE_PROFILE_VERSION,
  NATIVE_REFERENCE_LEGACY_PROFILE_VERSION,
  NATIVE_REFERENCE_DEFAULT_SAMPLE_THRESHOLD,
  NATIVE_REFERENCE_RETAINED_OBSERVATION_SOURCE_CATEGORY,
  NATIVE_REFERENCE_RETAINED_OBSERVATION_EVIDENCE_TRUST,
  NATIVE_REFERENCE_BUCKET_DEFINITION_VERSION,
  NATIVE_REFERENCE_ERA_POLICY_VERSION,
  NATIVE_REFERENCE_UNCERTAINTY_POLICY_VERSION,
  NATIVE_REFERENCE_SAMPLE_QUALITY_POLICY_VERSION,
  validateNativeReferenceCandidateArtifact,
  type NativeReferenceCandidateArtifact,
  type NativeReferenceBandDiagnostic,
} from "../helper/nativeHeatMapRefCandidate";
import { isNativeReferenceExpired } from "../helper/nativeHeatMapRefExpiry";
import {
  deriveNativeBucketRegistry,
  evaluateCompoGenerationEligibility,
  resolveCompoWeightSchemeByFingerprint,
  type CompoGenerationEligibility,
} from "../helper/compoWeightScheme";

export const NATIVE_REFERENCE_POLICY_ID = "native-provisional-five-clan";
export const NATIVE_REFERENCE_POLICY_VERSION = "native-provisional-v1";
export const NATIVE_REFERENCE_AUTHORITY_STATUS = "UNKNOWN_UNVERIFIED" as const;

type PreviewTarget = {
  bandOrdinal: number;
  bucketId: string;
  status: "SUPPORTED" | "UNKNOWN";
  targetCount: number | null;
  qualifyingClanCount: number;
  sampleCount: number;
  reasonCode: string | null;
};

export type NativeHeatMapReferenceGenerationPreview = {
  profileId: string;
  profileVersion: string;
  policyId: string;
  policyVersion: string;
  sampleThreshold: number;
  minimumDirectWeightAnchors: number;
  authorityStatus: typeof NATIVE_REFERENCE_AUTHORITY_STATUS;
  evaluationAt: Date;
  eraPolicyId: string;
  eraPolicyVersion: string;
  eraStart: Date;
  eraEnd: Date;
  bucketDefinitionFingerprint: string;
  sourceLineageFingerprint: string;
  contentFingerprint: string;
  candidateFingerprint: string;
  sourceCategory: string;
  evidenceTrust: string;
  coverageStatus: "VERIFIED" | "TRUNCATED" | "AMBIGUOUS";
  bands: readonly NativeReferenceCandidateArtifact["bandDefinitions"][number][];
  buckets: readonly { bucketId: string; sourceBucketIds: readonly string[] }[];
  targets: readonly PreviewTarget[];
  lineage: readonly {
    ordinal: number;
    observationId: string;
    observationContentFingerprint: string;
    role: string;
    inputDigest: string;
    qualityEvidenceIds: readonly string[];
    weightProvenance: Readonly<{ RAW: number; DEFERRED: number; ESTIMATED: number; UNRESOLVED: number; weightAge?: PersistedWeightAgeEvidence }>;
  }[];
};

/** Why a selected roster's weights were accepted, persisted with its lineage row. */
type PersistedWeightAgeEvidence = {
  class: string;
  clanSubmittedAtIso: string | null;
  catalogSyncedAtIso: string | null;
  rosterFirstObservedAtIso: string;
  rosterLastConfirmedAtIso: string;
  changeEvidenceObservationIds: readonly string[];
};

export type NativeHeatMapReferenceRead = {
  status: "CURRENT" | "UNKNOWN";
  informationalOnly: true;
  reason: string | null;
  /** Weight scheme that produced the generation (CURRENT reads only); consumers derive profiles from it. */
  weightScheme?: { schemeId: string; version: string; bucketDefinitionVersion: string; active: boolean };
  /** Readability of the stored generation versus current operational eligibility (never eligible in this slice). */
  eligibility?: CompoGenerationEligibility;
  /** Older than the provisional maximum age: still readable as history, never eligible for operational use. */
  expired?: boolean;
  generationId: string | null;
  fenceToken: bigint | null;
  profileVersion: string;
  policyVersion: string;
  sampleThreshold: number | null;
  evaluationAt: Date | null;
  createdAt: Date | null;
  targets: readonly {
    bandOrdinal: number;
    bucketId: string;
    status: "SUPPORTED" | "UNKNOWN";
    targetCount: number | null;
    qualifyingClanCount: number;
    sampleCount: number;
    reasonCode: string | null;
  }[];
  bands: readonly { weightMinInclusive: number; weightMaxInclusive: number }[];
};

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, entry]) => [key, canonicalize(entry)]),
    );
  }
  return value;
}

function sha256(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(canonicalize(value))).digest("hex");
}

function canonicalNativeReferenceContent(value: {
  profileId: string;
  profileVersion: string;
  policyId: string;
  policyVersion: string;
  sampleThreshold: number;
  minimumDirectWeightAnchors: number;
  authorityStatus: string;
  sourceCategory: string;
  evidenceTrust: string;
  coverageStatus: string;
  evaluationAtIso: string;
  eraPolicy: { policyId: string; policyVersion: string; eraStartIso: string; eraEndIso: string };
  bucketDefinitionFingerprint: string;
  sourceLineageFingerprint: string;
  candidateFingerprint: string | null;
  bands: readonly { ordinal?: number; weightMinInclusive: number; weightMaxInclusive: number }[];
  buckets: readonly { ordinal?: number; bucketId: string; sourceBucketIds: unknown }[];
  targets: readonly { bandOrdinal: number; bucketId: string; status: string; targetCount: number | null; qualifyingClanCount: number; sampleCount: number; reasonCode: string | null }[];
  lineage: readonly { ordinal: number; observationId: string; observationContentFingerprint: string; role: string; inputDigest: string; qualityEvidenceIds: unknown; weightProvenance: unknown }[];
}): unknown {
  return {
    profileId: value.profileId,
    profileVersion: value.profileVersion,
    policyId: value.policyId,
    policyVersion: value.policyVersion,
    sampleThreshold: value.sampleThreshold,
    minimumDirectWeightAnchors: value.minimumDirectWeightAnchors,
    authorityStatus: value.authorityStatus,
    sourceCategory: value.sourceCategory,
    evidenceTrust: value.evidenceTrust,
    coverageStatus: value.coverageStatus,
    evaluationAtIso: value.evaluationAtIso,
    eraPolicy: value.eraPolicy,
    bucketDefinitionFingerprint: value.bucketDefinitionFingerprint,
    sourceLineageFingerprint: value.sourceLineageFingerprint,
    candidateFingerprint: value.candidateFingerprint,
    bands: [...value.bands].sort((left, right) => (left.ordinal ?? 0) - (right.ordinal ?? 0)).map(({ weightMinInclusive, weightMaxInclusive }) => ({ weightMinInclusive, weightMaxInclusive })),
    buckets: [...value.buckets].sort((left, right) => (left.ordinal ?? 0) - (right.ordinal ?? 0)).map(({ bucketId, sourceBucketIds }) => ({ bucketId, sourceBucketIds })),
    targets: [...value.targets].sort((left, right) => left.bandOrdinal - right.bandOrdinal || left.bucketId.localeCompare(right.bucketId)).map(({ bandOrdinal, bucketId, status, targetCount, qualifyingClanCount, sampleCount, reasonCode }) => ({ bandOrdinal, bucketId, status, targetCount, qualifyingClanCount, sampleCount, reasonCode })),
    lineage: [...value.lineage].sort((left, right) => left.ordinal - right.ordinal).map(({ ordinal, observationId, observationContentFingerprint, role, inputDigest, qualityEvidenceIds, weightProvenance }) => ({ ordinal, observationId, observationContentFingerprint, role, inputDigest, qualityEvidenceIds, weightProvenance })),
  };
}

function canonicalNativeReferenceContentFingerprint(value: Parameters<typeof canonicalNativeReferenceContent>[0]): string {
  return sha256(canonicalNativeReferenceContent(value));
}

function parseIso(value: string | null | undefined): Date {
  const date = new Date(value ?? "");
  if (!Number.isFinite(date.getTime())) throw new Error("native reference preview has invalid date metadata");
  return date;
}

function diagnosticForBand(
  candidate: NativeReferenceCandidateArtifact,
  bandOrdinal: number,
): NativeReferenceBandDiagnostic {
  const diagnostic = candidate.diagnostics[bandOrdinal];
  if (!diagnostic) throw new Error(`native reference preview is missing band diagnostic ${bandOrdinal}`);
  return diagnostic;
}

function canonicalPolicyReason(candidate: NativeReferenceCandidateArtifact): string | null {
  if (!candidate || typeof candidate !== "object" || !Array.isArray(candidate.bucketRegistry) || !Array.isArray(candidate.bandDefinitions) || !candidate.sampleQualityPolicy || !candidate.sourceAuthority || !candidate.eraPolicy) return "publication_requires_validated_candidate";

  // Publishing is a current-operational step: only the active scheme may be published, never a historical one.
  const canonicalBuckets = NATIVE_REFERENCE_BUCKET_REGISTRY.map((bucket) => ({
    id: bucket.id,
    sourceBuckets: [...bucket.sourceBuckets],
  }));
  const candidateBuckets = candidate.bucketRegistry.map((bucket) => ({
    id: bucket.id,
    sourceBuckets: [...bucket.sourceBuckets],
  }));
  if (candidate.profileId !== NATIVE_REFERENCE_PROFILE_ID || candidate.profileVersion !== NATIVE_REFERENCE_PROFILE_VERSION) return "publication_requires_canonical_profile";
  if (candidate.sampleThreshold !== NATIVE_REFERENCE_DEFAULT_SAMPLE_THRESHOLD || candidate.sampleQualityPolicy.minimumDirectWeightAnchors !== NATIVE_REFERENCE_MIN_DIRECT_WEIGHT_ANCHORS) return "publication_requires_canonical_sample_policy";
  if (candidate.uncertaintyPolicyVersion !== NATIVE_REFERENCE_UNCERTAINTY_POLICY_VERSION || candidate.sampleQualityPolicyVersion !== NATIVE_REFERENCE_SAMPLE_QUALITY_POLICY_VERSION) return "publication_requires_canonical_quality_policy";
  if (candidate.bucketDefinitionVersion !== NATIVE_REFERENCE_BUCKET_DEFINITION_VERSION) return "publication_requires_canonical_bucket_policy";
  if (JSON.stringify(candidateBuckets) !== JSON.stringify(canonicalBuckets)) return "publication_requires_canonical_bucket_registry";
  // Bands are derived, not seed-bound: the layout must be exactly the canonical aligned fixed-width policy.
  if (
    !candidate.bandLayout ||
    JSON.stringify(candidate.bandLayout) !== JSON.stringify(DEFAULT_NATIVE_REFERENCE_BAND_LAYOUT_POLICY) ||
    validateAlignedBandLayout(candidate.bandDefinitions, candidate.bandLayout) !== null
  ) return "publication_requires_canonical_band_definitions";
  if (candidate.eraPolicy.policyVersion !== NATIVE_REFERENCE_ERA_POLICY_VERSION) return "publication_requires_canonical_era_policy";
  const authorityStatuses = [
    candidate.sourceAuthority.identityStatus,
    candidate.sourceAuthority.completenessStatus,
    candidate.sourceAuthority.weightProvenanceStatus,
    candidate.sourceAuthority.sourceGenerationStatus,
    candidate.sourceAuthority.replayStatus,
    candidate.sourceAuthority.candidateEligibilityStatus,
    candidate.sourceAuthority.referencePublicationStatus,
  ];
  if (candidate.sourceAuthority.referencePublicationStatus === "VERIFIED") return "publication_authority_must_remain_unknown_unverified";
  if (authorityStatuses.some((status) => status !== "UNAVAILABLE")) return "publication_requires_canonical_authority_state";
  return null;
}

/** Purpose: convert the validated candidate artifact into immutable, publication-ready native rows. */
export function buildNativeHeatMapReferencePreview(
  candidate: NativeReferenceCandidateArtifact,
  input?: { requestKey?: string; policyVersion?: string },
): NativeHeatMapReferenceGenerationPreview {
  if (!validateNativeReferenceCandidateArtifact(candidate)) {
    throw new Error("native reference preview requires a validated candidate artifact");
  }
  if (candidate.sampleThreshold !== NATIVE_REFERENCE_DEFAULT_SAMPLE_THRESHOLD || candidate.sampleQualityPolicy.minimumDirectWeightAnchors !== NATIVE_REFERENCE_MIN_DIRECT_WEIGHT_ANCHORS) {
    throw new Error("native reference preview does not match the approved provisional 2-anchor/5-clan policy");
  }
  const policyVersion = input?.policyVersion ?? NATIVE_REFERENCE_POLICY_VERSION;
  const aggregation = candidate.observationAggregation;
  const selected = aggregation?.lineage ?? [];
  const selectionStatusByObservationId = new Map(
    (aggregation?.selectedObservations ?? []).map((row) => [row.observationId, row.status]),
  );
  const weightAgeByObservationId = new Map<string, PersistedWeightAgeEvidence>(
    (aggregation?.selectedObservations ?? []).flatMap((row) => row.weightAge
      ? [[row.observationId, {
          class: row.weightAge.class,
          clanSubmittedAtIso: row.weightAge.clanSubmittedAtIso,
          catalogSyncedAtIso: aggregation!.population.catalogSyncedAtIso,
          rosterFirstObservedAtIso: row.firstObservedAtIso,
          rosterLastConfirmedAtIso: row.lastConfirmedAtIso,
          changeEvidenceObservationIds: [...row.weightAge.changeEvidenceObservationIds],
        }] as const]
      : []),
  );
  const lineage = selected.map((row, ordinal) => ({
    ordinal,
    observationId: row.observationId,
    observationContentFingerprint: row.rosterFingerprint,
    role: row.selectionStatus === "SELECTED" && selectionStatusByObservationId.get(row.observationId) === "QUALIFYING"
      ? "SELECTED_QUALIFYING"
      : row.selectionStatus,
    inputDigest: sha256({
      observationId: row.observationId,
      rosterFingerprint: row.rosterFingerprint,
      observedAtIso: row.observedAtIso,
      qualityEvidenceIds: row.qualityEvidenceIds,
      defermentScope: aggregation?.defermentScope ?? null,
    }),
    qualityEvidenceIds: [...row.qualityEvidenceIds],
    weightProvenance: {
      RAW: row.weightProvenance?.RAW ?? 0,
      DEFERRED: row.weightProvenance?.DEFERRED ?? 0,
      ESTIMATED: row.weightProvenance?.ESTIMATED ?? 0,
      UNRESOLVED: row.weightProvenance?.UNRESOLVED ?? 0,
      ...(weightAgeByObservationId.has(row.observationId) ? { weightAge: weightAgeByObservationId.get(row.observationId)! } : {}),
    },
  }));
  const bands = candidate.bandDefinitions.map((band) => ({ ...band }));
  const buckets = candidate.bucketRegistry.map((bucket) => ({
    bucketId: bucket.id,
    sourceBucketIds: [...bucket.sourceBuckets],
  }));
  const targets: PreviewTarget[] = [];
  for (let bandOrdinal = 0; bandOrdinal < bands.length; bandOrdinal += 1) {
    const diagnostic = diagnosticForBand(candidate, bandOrdinal);
    if (diagnostic.estimate) {
      // Labelled estimate: persisted as a usable target whose reason code and below-threshold direct counts mark it as estimated.
      for (const bucket of candidate.bucketRegistry) {
        targets.push({
          bandOrdinal,
          bucketId: bucket.id,
          status: "SUPPORTED",
          targetCount: diagnostic.estimate.targetCounts[bucket.id]!,
          qualifyingClanCount: diagnostic.distinctQualifyingClanCount,
          sampleCount: diagnostic.qualifyingRosterCount,
          reasonCode: diagnostic.estimate.reasonCode,
        });
      }
      continue;
    }
    for (const target of diagnostic.normalizedTargets) {
      const supported = diagnostic.status === "SUPPORTED" && target.status === "SUPPORTED";
      targets.push({
        bandOrdinal,
        bucketId: target.bucketId,
        status: supported ? "SUPPORTED" : "UNKNOWN",
        targetCount: supported ? target.targetCount : null,
        qualifyingClanCount: diagnostic.distinctQualifyingClanCount,
        sampleCount: diagnostic.qualifyingRosterCount,
        reasonCode: supported ? null : target.reasonCode ?? diagnostic.reasonCode,
      });
    }
  }
  const sourceLineageFingerprint = sha256(lineage);
  const content = {
    profileId: candidate.profileId || NATIVE_REFERENCE_PROFILE_ID,
    profileVersion: candidate.profileVersion || NATIVE_REFERENCE_PROFILE_VERSION,
    policyId: NATIVE_REFERENCE_POLICY_ID,
    policyVersion,
    sampleThreshold: candidate.sampleThreshold || NATIVE_REFERENCE_DEFAULT_SAMPLE_THRESHOLD,
    minimumDirectWeightAnchors: NATIVE_REFERENCE_MIN_DIRECT_WEIGHT_ANCHORS,
    authorityStatus: NATIVE_REFERENCE_AUTHORITY_STATUS,
    evaluationAtIso: candidate.evaluationAtIso,
    eraPolicy: candidate.eraPolicy,
    bucketDefinitionFingerprint: candidate.bucketDefinitionFingerprint,
    sourceLineageFingerprint,
    candidateFingerprint: candidate.contentFingerprint,
    sourceCategory: candidate.sourceCategory,
    evidenceTrust: candidate.evidenceTrust,
    coverageStatus: aggregation?.coverageStatus ?? "VERIFIED",
    bands,
    buckets,
    targets,
    lineage,
  };
  return {
    profileId: content.profileId,
    profileVersion: content.profileVersion,
    policyId: content.policyId,
    policyVersion: content.policyVersion,
    sampleThreshold: content.sampleThreshold,
    minimumDirectWeightAnchors: content.minimumDirectWeightAnchors,
    authorityStatus: content.authorityStatus,
    evaluationAt: parseIso(candidate.evaluationAtIso),
    eraPolicyId: candidate.eraPolicy.policyId,
    eraPolicyVersion: candidate.eraPolicy.policyVersion,
    eraStart: parseIso(candidate.eraPolicy.eraStartIso),
    eraEnd: parseIso(candidate.eraPolicy.eraEndIso),
    bucketDefinitionFingerprint: content.bucketDefinitionFingerprint,
    sourceLineageFingerprint,
    contentFingerprint: canonicalNativeReferenceContentFingerprint(content),
    candidateFingerprint: candidate.contentFingerprint,
    sourceCategory: content.sourceCategory,
    evidenceTrust: content.evidenceTrust,
    coverageStatus: content.coverageStatus,
    bands,
    buckets,
    targets,
    lineage,
  };
}

function lockKey(profileId: string, policyVersion: string): string {
  return `native-heatmap-reference:${profileId}:${policyVersion}`;
}

function sameExpected(actual: string | null, expected: string | null | undefined): boolean {
  return expected === undefined || actual === expected;
}

export type NativePublicationRetryDecision = {
  eventType: "PUBLISHED" | "REJECTED_STALE" | "REJECTED_CONFLICT";
  reasonCode: "exact_retry" | "request_generation_superseded" | "request_original_parameters_mismatch" | "request_key_content_conflict";
  idempotent: boolean;
};

/** Classify an existing request-key replay before any publication event is appended. */
export function classifyNativePublicationRetry(input: {
  contentMatches: boolean;
  generationStillCurrent: boolean;
  originalParametersMatch: boolean;
}): NativePublicationRetryDecision {
  if (!input.contentMatches) return { eventType: "REJECTED_CONFLICT", reasonCode: "request_key_content_conflict", idempotent: false };
  if (!input.generationStillCurrent) return { eventType: "REJECTED_STALE", reasonCode: "request_generation_superseded", idempotent: false };
  if (!input.originalParametersMatch) return { eventType: "REJECTED_STALE", reasonCode: "request_original_parameters_mismatch", idempotent: false };
  return { eventType: "PUBLISHED", reasonCode: "exact_retry", idempotent: true };
}

type PersistedTargetsInput = {
  profileVersion: string;
  sampleThreshold: number;
  bands: readonly { ordinal: number; weightMinInclusive: number; weightMaxInclusive: number }[];
  buckets: readonly { bucketId: string }[];
  targets: readonly { bandOrdinal: number; bucketId: string; status: string; targetCount: number | null; qualifyingClanCount: number; sampleCount: number; reasonCode: string | null }[];
};

/**
 * Purpose: version-aware structural validation of a persisted generation's targets, shared by readCurrent and
 * publication and rollback. v2 is direct-only; v3 always uses the canonical aligned layout and may carry labelled
 * interior estimates whose support and neighbours are checked; any other algorithm version is invalid. A band is
 * wholly SUPPORTED or wholly UNKNOWN. Returns the first failure reason, or null when valid.
 */
export function validatePersistedNativeGenerationTargets(generation: PersistedTargetsInput): string | null {
  const isV2 = generation.profileVersion === NATIVE_REFERENCE_LEGACY_PROFILE_VERSION;
  const isV3 = generation.profileVersion === NATIVE_REFERENCE_PROFILE_VERSION;
  if (!isV2 && !isV3) return "unknown_algorithm_version";
  const bucketIds = generation.buckets.map((bucket) => bucket.bucketId);
  if (generation.targets.length !== generation.bands.length * bucketIds.length) return "target_count_mismatch";
  const bands = [...generation.bands].sort((left, right) => left.ordinal - right.ordinal);
  const byBand = new Map<number, typeof generation.targets[number][]>();
  for (const band of bands) {
    const targets = generation.targets.filter((target) => target.bandOrdinal === band.ordinal);
    if (targets.length !== bucketIds.length || new Set(targets.map((target) => target.bucketId)).size !== bucketIds.length || targets.some((target) => !bucketIds.includes(target.bucketId))) return "band_target_set_invalid";
    byBand.set(band.ordinal, targets);
  }
  const isDirectSupported = (targets: readonly typeof generation.targets[number][] | undefined) => Boolean(targets) &&
    targets!.every((target) => target.status === "SUPPORTED" && target.reasonCode === null && target.targetCount !== null && target.qualifyingClanCount >= generation.sampleThreshold && target.sampleCount >= generation.sampleThreshold);
  const estimatedBandOrdinals: number[] = [];
  for (const band of bands) {
    const targets = byBand.get(band.ordinal)!;
    for (const target of targets) {
      if (target.status === "SUPPORTED") {
        if (target.targetCount === null || !Number.isSafeInteger(target.targetCount) || target.targetCount < 0) return "supported_target_invalid";
        if (target.reasonCode !== null && !(isV3 && target.reasonCode === NATIVE_REFERENCE_ESTIMATE_REASON_CODE)) return isV2 ? "v2_must_be_direct_only" : "supported_reason_invalid";
      } else if (target.status !== "UNKNOWN" || target.targetCount !== null || !target.reasonCode || target.reasonCode === NATIVE_REFERENCE_ESTIMATE_REASON_CODE) {
        return "unknown_target_invalid";
      }
    }
    const supported = targets.filter((target) => target.status === "SUPPORTED");
    if (supported.length > 0 && supported.length !== targets.length) return "band_status_mixed";
    if (supported.length > 0 && supported.reduce((sum, target) => sum + (target.targetCount ?? 0), 0) !== 50) return "supported_band_not_normalized";
    if (targets.some((target) => target.reasonCode === NATIVE_REFERENCE_ESTIMATE_REASON_CODE)) estimatedBandOrdinals.push(band.ordinal);
    else if (supported.length > 0) {
      const own = targets[0]!;
      if (!isDirectSupported(targets) || targets.some((target) => target.qualifyingClanCount !== own.qualifyingClanCount || target.sampleCount !== own.sampleCount)) return "direct_band_support_invalid";
    }
  }
  if (isV3 && validateAlignedBandLayout(bands, DEFAULT_NATIVE_REFERENCE_BAND_LAYOUT_POLICY) !== null) return "band_layout_not_canonical";
  // Estimated bands: complete label, below-threshold own support, directly supported adjacent aligned bands, plausible values.
  for (const ordinal of estimatedBandOrdinals) {
    const targets = byBand.get(ordinal)!;
    const lower = byBand.get(ordinal - 1);
    const upper = byBand.get(ordinal + 1);
    if (targets.some((target) => target.status !== "SUPPORTED" || target.reasonCode !== NATIVE_REFERENCE_ESTIMATE_REASON_CODE)) return "estimated_band_label_inconsistent";
    const support = new Set(targets.map((target) => `${target.qualifyingClanCount}:${target.sampleCount}`));
    if (support.size !== 1) return "estimated_band_support_inconsistent";
    const own = targets[0]!;
    if (own.qualifyingClanCount !== own.sampleCount || own.sampleCount < 0 || own.sampleCount >= generation.sampleThreshold) return "estimated_band_support_invalid";
    if (!isDirectSupported(lower) || !isDirectSupported(upper)) return "estimated_band_neighbours_not_direct";
    for (const target of targets) {
      const lowerCount = lower!.find((candidate) => candidate.bucketId === target.bucketId)!.targetCount!;
      const upperCount = upper!.find((candidate) => candidate.bucketId === target.bucketId)!.targetCount!;
      // Interpolated average within <1 of each neighbour average, rounding within <1: normalized values stay within 2.
      if (Math.abs(target.targetCount! - (lowerCount + upperCount) / 2) >= 2) return "estimated_target_implausible";
    }
  }
  return null;
}

function persistedContentFingerprint(generation: {
  profileId: string;
  profileVersion: string;
  policyId: string;
  policyVersion: string;
  sampleThreshold: number;
  minimumDirectWeightAnchors: number;
  authorityStatus: string;
  sourceCategory: string;
  evidenceTrust: string;
  coverageStatus: string;
  evaluationAt: Date;
  eraPolicyId: string;
  eraPolicyVersion: string;
  eraStart: Date;
  eraEnd: Date;
  bucketDefinitionFingerprint: string;
  sourceLineageFingerprint: string;
  candidateFingerprint: string | null;
  bands: readonly { ordinal: number; weightMinInclusive: number; weightMaxInclusive: number }[];
  buckets: readonly { ordinal: number; bucketId: string; sourceBucketIds: unknown }[];
  targets: readonly { bandOrdinal: number; bucketId: string; status: string; targetCount: number | null; qualifyingClanCount: number; sampleCount: number; reasonCode: string | null }[];
  lineage: readonly { ordinal: number; observationId: string; observationContentFingerprint: string; role: string; inputDigest: string; qualityEvidenceIds: unknown; weightProvenance: unknown }[];
}): string {
  return canonicalNativeReferenceContentFingerprint({
    profileId: generation.profileId,
    profileVersion: generation.profileVersion,
    policyId: generation.policyId,
    policyVersion: generation.policyVersion,
    sampleThreshold: generation.sampleThreshold,
    minimumDirectWeightAnchors: generation.minimumDirectWeightAnchors,
    authorityStatus: generation.authorityStatus,
    sourceCategory: generation.sourceCategory,
    evidenceTrust: generation.evidenceTrust,
    coverageStatus: generation.coverageStatus,
    evaluationAtIso: generation.evaluationAt.toISOString(),
    eraPolicy: {
      policyId: generation.eraPolicyId,
      policyVersion: generation.eraPolicyVersion,
      eraStartIso: generation.eraStart.toISOString(),
      eraEndIso: generation.eraEnd.toISOString(),
    },
    bucketDefinitionFingerprint: generation.bucketDefinitionFingerprint,
    sourceLineageFingerprint: generation.sourceLineageFingerprint,
    candidateFingerprint: generation.candidateFingerprint,
    bands: generation.bands,
    buckets: generation.buckets,
    targets: generation.targets,
    lineage: generation.lineage,
  });
}

type PersistedGeneration = Parameters<typeof persistedContentFingerprint>[0] & {
  status: string;
  contentFingerprint: string;
};

/**
 * Purpose: the single definition of a usable persisted generation, applied before a publication commits, on every
 * read and to every rollback target. Returns the first failure reason, or null when valid.
 */
export function validatePersistedNativeGeneration(generation: PersistedGeneration): string | null {
  if (generation.status !== "VERIFIED" || generation.authorityStatus !== NATIVE_REFERENCE_AUTHORITY_STATUS) return "native_generation_unverified";
  if (validatePersistedNativeGenerationTargets(generation) !== null || persistedContentFingerprint(generation) !== generation.contentFingerprint) return "native_generation_integrity_mismatch";
  // Interpret with the scheme that produced the generation, never the current one; unregistered definitions stay UNKNOWN.
  const interpretation = resolveCompoWeightSchemeByFingerprint(generation.bucketDefinitionFingerprint);
  if (interpretation.status !== "KNOWN") return "native_generation_weight_scheme_unknown";
  const expectedBuckets = deriveNativeBucketRegistry(interpretation.scheme);
  const storedBuckets = [...generation.buckets].sort((left, right) => left.ordinal - right.ordinal);
  if (storedBuckets.length !== expectedBuckets.length || storedBuckets.some((bucket, index) => bucket.bucketId !== expectedBuckets[index]!.id || JSON.stringify(bucket.sourceBucketIds) !== JSON.stringify(expectedBuckets[index]!.sourceBuckets))) return "native_generation_bucket_definition_mismatch";
  return null;
}

/** Publication always covers exactly the 30 days before the cutoff, whatever the caller passed. */
export const NATIVE_REFERENCE_PUBLICATION_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

export function validatePublishableCandidate(candidate: NativeReferenceCandidateArtifact): string | null {
  const canonicalReason = canonicalPolicyReason(candidate);
  if (canonicalReason) return canonicalReason;
  if (candidate.sourceCategory !== NATIVE_REFERENCE_RETAINED_OBSERVATION_SOURCE_CATEGORY) return "publication_requires_retained_observation_source";
  if (candidate.evidenceTrust !== NATIVE_REFERENCE_RETAINED_OBSERVATION_EVIDENCE_TRUST) return "publication_requires_retained_observation_trust";
  const aggregation = candidate.observationAggregation;
  if (!aggregation || aggregation.coverageStatus !== "VERIFIED") return "publication_requires_verified_local_coverage";
  if (aggregation.mode !== "PUBLICATION") return "publication_requires_non_replay_candidate";
  if (Date.parse(candidate.evaluationAtIso) - Date.parse(candidate.eraPolicy.eraStartIso) !== NATIVE_REFERENCE_PUBLICATION_WINDOW_MS) return "publication_requires_thirty_day_window";
  if (aggregation.lineage.length === 0 || aggregation.selectedObservations.length === 0) return "publication_requires_nonempty_lineage";
  if (aggregation.lineage.some((row) => !row.observationId.trim() || !row.rosterFingerprint.trim() || row.qualityEvidenceIds.length === 0)) return "publication_requires_quality_evidence_lineage";
  if (candidate.overallStatus === "UNKNOWN" || !candidate.diagnostics.some((diagnostic) => diagnostic.status === "SUPPORTED" && diagnostic.distinctQualifyingClanCount >= candidate.sampleThreshold)) return "publication_requires_supported_band";
  if (candidate.sourceAuthority.referencePublicationStatus === "VERIFIED") return "publication_authority_must_remain_unknown_unverified";
  return null;
}

/**
 * Purpose: the regeneration input for publication revalidation. Candidate-supplied bands are never fed back: the
 * canonical layout is re-derived from the retained evidence at the same cutoff, so a cropped or expanded aligned
 * layout regenerates differently and fails the fingerprint comparison.
 */
export function buildCanonicalRevalidationInput(candidate: NativeReferenceCandidateArtifact) {
  return {
    evaluationAt: candidate.evaluationAtIso,
    eraPolicy: candidate.eraPolicy,
    sampleThreshold: candidate.sampleThreshold,
    bandLayoutPolicy: DEFAULT_NATIVE_REFERENCE_BAND_LAYOUT_POLICY,
    defermentScope: candidate.observationAggregation?.defermentScope ?? undefined,
    recordedCatalogSyncedAtIso: candidate.observationAggregation?.population.catalogSyncedAtIso ?? undefined,
    recordedConfirmedAtIso: new Map(
      (candidate.observationAggregation?.lineage ?? []).map((row) => [row.observationId, row.lastConfirmedAtIso]),
    ),
  };
}

export class NativeHeatMapReferencePublicationService {
  constructor(
    private readonly db: PrismaClient = prisma,
    private readonly revalidateCandidate: (candidate: NativeReferenceCandidateArtifact) => Promise<NativeReferenceCandidateArtifact> = async (candidate) => new NativeHeatMapRefObservationCandidateService(db).generate(buildCanonicalRevalidationInput(candidate)),
  ) {}

  private async recordRejectedPublication(
    input: { preview: NativeHeatMapReferenceGenerationPreview; requestKey: string },
    reason: string,
  ): Promise<{ published: boolean; idempotent: boolean; generationId: string | null; fenceToken: bigint | null; reason: string }> {
    return this.db.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey(input.preview.profileId, input.preview.policyVersion)}, 0))`;
      const head = await tx.nativeHeatMapReferenceHead.findUnique({
        where: { profileId_policyVersion: { profileId: input.preview.profileId, policyVersion: input.preview.policyVersion } },
      });
      await tx.nativeHeatMapReferencePublicationEvent.create({
        data: {
          profileId: input.preview.profileId,
          policyVersion: input.preview.policyVersion,
          eventType: "REJECTED_INVALID",
          requestKey: input.requestKey,
          reasonCode: reason,
          contentFingerprint: input.preview.contentFingerprint,
          previousGenerationId: head?.generationId ?? null,
          previousFenceToken: head?.fenceToken ?? 0n,
        },
      });
      return { published: false, idempotent: false, generationId: null, fenceToken: head?.fenceToken ?? 0n, reason };
    });
  }

  async preview(candidate: NativeReferenceCandidateArtifact, requestKey?: string) {
    const preview = buildNativeHeatMapReferencePreview(candidate, { requestKey });
    return { ...preview, requestKey: requestKey ?? null, publicationAllowed: false };
  }

  /** Purpose: publish one immutable generation under a native advisory lock; this never writes legacy references. */
  async publish(input: {
    candidate: NativeReferenceCandidateArtifact;
    preview: NativeHeatMapReferenceGenerationPreview;
    requestKey: string;
    actorDiscordUserId?: string | null;
    expectedGenerationId: string | null;
    expectedFenceToken: bigint | number;
    /** Optional caller fence checked under the publication lock; a returned reason aborts without writing. */
    guard?: (tx: Prisma.TransactionClient) => Promise<string | null>;
  }): Promise<{ published: boolean; idempotent: boolean; generationId: string | null; fenceToken: bigint | null; reason?: string }> {
    if (!input.requestKey.trim()) throw new Error("native reference publication requires requestKey");
    if (input.expectedGenerationId === undefined || input.expectedFenceToken === undefined) throw new Error("native reference publication requires expectedGenerationId and expectedFenceToken");
    const requestedFence = BigInt(input.expectedFenceToken);
    const candidateReason = validatePublishableCandidate(input.candidate);
    if (candidateReason) return this.recordRejectedPublication(input, candidateReason);
    let liveCandidate: NativeReferenceCandidateArtifact;
    try {
      liveCandidate = await this.revalidateCandidate(input.candidate);
    } catch {
      return this.recordRejectedPublication(input, "retained_observation_revalidation_failed");
    }
    const liveCandidateReason = validatePublishableCandidate(liveCandidate);
    if (liveCandidateReason) return this.recordRejectedPublication(input, liveCandidateReason);
    const livePreview = buildNativeHeatMapReferencePreview(liveCandidate, { requestKey: input.requestKey });
    if (liveCandidate.contentFingerprint !== input.candidate.contentFingerprint || livePreview.contentFingerprint !== input.preview.contentFingerprint) {
      return this.recordRejectedPublication(input, "retained_observation_revalidation_mismatch");
    }
    return this.db.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey(livePreview.profileId, livePreview.policyVersion)}, 0))`;
      const head = await tx.nativeHeatMapReferenceHead.findUnique({
        where: { profileId_policyVersion: { profileId: livePreview.profileId, policyVersion: livePreview.policyVersion } },
      });
      const guardReason = input.guard ? await input.guard(tx) : null;
      if (guardReason) return { published: false, idempotent: false, generationId: null, fenceToken: head?.fenceToken ?? 0n, reason: guardReason };
      const existing = await tx.nativeHeatMapReferenceGeneration.findUnique({
        where: { profileId_policyVersion_requestKey: { profileId: livePreview.profileId, policyVersion: livePreview.policyVersion, requestKey: input.requestKey } },
      });
      if (existing) {
        const successfulEvent = await tx.nativeHeatMapReferencePublicationEvent.findFirst({
          where: { profileId: livePreview.profileId, policyVersion: livePreview.policyVersion, requestKey: input.requestKey, generationId: existing.generationId, eventType: "PUBLISHED" },
          orderBy: [{ createdAt: "asc" }, { eventId: "asc" }],
        });
        const contentMatches = existing.contentFingerprint === livePreview.contentFingerprint;
        const originalParametersMatch = Boolean(
          successfulEvent &&
          successfulEvent.previousGenerationId === input.expectedGenerationId &&
          successfulEvent.previousFenceToken === requestedFence,
        );
        const generationStillCurrent = head?.generationId === existing.generationId;
        const retryDecision = classifyNativePublicationRetry({ contentMatches, generationStillCurrent, originalParametersMatch });
        await tx.nativeHeatMapReferencePublicationEvent.create({ data: {
          profileId: livePreview.profileId,
          policyVersion: livePreview.policyVersion,
          generationId: existing.generationId,
          eventType: retryDecision.eventType,
          requestKey: input.requestKey,
          reasonCode: retryDecision.reasonCode,
          contentFingerprint: livePreview.contentFingerprint,
          previousGenerationId: head?.generationId ?? null,
          previousFenceToken: head?.fenceToken ?? 0n,
        } });
        return retryDecision.idempotent
          ? { published: true, idempotent: true, generationId: existing.generationId, fenceToken: head?.fenceToken ?? 0n }
          : { published: false, idempotent: false, generationId: existing.generationId, fenceToken: head?.fenceToken ?? 0n, reason: retryDecision.reasonCode };
      }
      const currentGenerationId = head?.generationId ?? null;
      const currentFence = head?.fenceToken ?? 0n;
      if (!sameExpected(currentGenerationId, input.expectedGenerationId) || currentFence !== requestedFence) {
        await tx.nativeHeatMapReferencePublicationEvent.create({ data: {
          profileId: livePreview.profileId,
          policyVersion: livePreview.policyVersion,
          eventType: "REJECTED_STALE",
          requestKey: input.requestKey,
          reasonCode: "expected_head_or_fence_mismatch",
          contentFingerprint: livePreview.contentFingerprint,
          previousGenerationId: currentGenerationId,
          previousFenceToken: currentFence,
        } });
        return { published: false, idempotent: false, generationId: null, fenceToken: currentFence, reason: "expected_head_or_fence_mismatch" };
      }
      const currentGeneration = currentGenerationId
        ? await tx.nativeHeatMapReferenceGeneration.findUnique({ where: { generationId: currentGenerationId }, select: { evaluationAt: true } })
        : null;
      if (currentGeneration && livePreview.evaluationAt.getTime() < currentGeneration.evaluationAt.getTime()) {
        await tx.nativeHeatMapReferencePublicationEvent.create({ data: {
          profileId: livePreview.profileId,
          policyVersion: livePreview.policyVersion,
          eventType: "REJECTED_STALE",
          requestKey: input.requestKey,
          reasonCode: "evaluation_cutoff_older_than_head",
          contentFingerprint: livePreview.contentFingerprint,
          previousGenerationId: currentGenerationId,
          previousFenceToken: currentFence,
        } });
        return { published: false, idempotent: false, generationId: null, fenceToken: currentFence, reason: "evaluation_cutoff_older_than_head" };
      }
      const generation = await tx.nativeHeatMapReferenceGeneration.create({ data: {
        profileId: livePreview.profileId,
        profileVersion: livePreview.profileVersion,
        policyId: livePreview.policyId,
        policyVersion: livePreview.policyVersion,
        sampleThreshold: livePreview.sampleThreshold,
        minimumDirectWeightAnchors: livePreview.minimumDirectWeightAnchors,
        authorityStatus: livePreview.authorityStatus,
        sourceCategory: livePreview.sourceCategory,
        evidenceTrust: livePreview.evidenceTrust,
        coverageStatus: livePreview.coverageStatus,
        evaluationAt: livePreview.evaluationAt,
        eraPolicyId: livePreview.eraPolicyId,
        eraPolicyVersion: livePreview.eraPolicyVersion,
        eraStart: livePreview.eraStart,
        eraEnd: livePreview.eraEnd,
        status: "VERIFIED",
        bucketDefinitionFingerprint: livePreview.bucketDefinitionFingerprint,
        sourceLineageFingerprint: livePreview.sourceLineageFingerprint,
        contentFingerprint: livePreview.contentFingerprint,
        requestKey: input.requestKey,
        candidateFingerprint: livePreview.candidateFingerprint,
        verifiedAt: new Date(),
      } });
      await tx.nativeHeatMapReferenceGenerationBand.createMany({ data: livePreview.bands.map((band, ordinal) => ({ generationId: generation.generationId, ordinal, ...band })) });
      await tx.nativeHeatMapReferenceGenerationBucket.createMany({ data: livePreview.buckets.map((bucket, ordinal) => ({ generationId: generation.generationId, ordinal, bucketId: bucket.bucketId, sourceBucketIds: bucket.sourceBucketIds })) });
      await tx.nativeHeatMapReferenceTarget.createMany({ data: livePreview.targets.map((target) => ({ generationId: generation.generationId, ...target })) });
      await tx.nativeHeatMapReferenceLineage.createMany({ data: livePreview.lineage.map((row) => ({ generationId: generation.generationId, ...row, qualityEvidenceIds: row.qualityEvidenceIds, weightProvenance: row.weightProvenance })) });
      const persisted = await tx.nativeHeatMapReferenceGeneration.findUnique({
        where: { generationId: generation.generationId },
        include: { bands: true, buckets: true, targets: true, lineage: true },
      });
      if (!persisted || persisted.bands.length !== livePreview.bands.length || persisted.buckets.length !== livePreview.buckets.length || persisted.targets.length !== livePreview.targets.length || persisted.lineage.length !== livePreview.lineage.length || persistedContentFingerprint(persisted) !== livePreview.contentFingerprint) {
        throw new Error("native reference persisted generation integrity verification failed");
      }
      const persistedReason = validatePersistedNativeGeneration(persisted);
      if (persistedReason) throw new Error(`native reference persisted generation is not readable: ${persistedReason}`);
      const nextFence = currentFence + 1n;
      const event = await tx.nativeHeatMapReferencePublicationEvent.create({ data: {
        profileId: livePreview.profileId,
        policyVersion: livePreview.policyVersion,
        generationId: generation.generationId,
        eventType: "PUBLISHED",
        previousGenerationId: currentGenerationId,
        newGenerationId: generation.generationId,
        previousFenceToken: currentFence,
        newFenceToken: nextFence,
        actorDiscordUserId: input.actorDiscordUserId ?? null,
        requestKey: input.requestKey,
        contentFingerprint: livePreview.contentFingerprint,
      } });
      await tx.nativeHeatMapReferenceHead.upsert({
        where: { profileId_policyVersion: { profileId: livePreview.profileId, policyVersion: livePreview.policyVersion } },
        create: { profileId: livePreview.profileId, policyVersion: livePreview.policyVersion, generationId: generation.generationId, generationProfileId: generation.profileId, generationPolicyVersion: generation.policyVersion, fenceToken: nextFence, lastPublicationEventId: event.eventId },
        update: { generationId: generation.generationId, generationProfileId: generation.profileId, generationPolicyVersion: generation.policyVersion, fenceToken: nextFence, lastPublicationEventId: event.eventId },
      });
      return { published: true, idempotent: false, generationId: generation.generationId, fenceToken: nextFence };
    });
  }

  async readCurrent(input?: { profileId?: string; policyVersion?: string; now?: Date }): Promise<NativeHeatMapReferenceRead> {
    const profileId = input?.profileId ?? NATIVE_REFERENCE_PROFILE_ID;
    const policyVersion = input?.policyVersion ?? NATIVE_REFERENCE_POLICY_VERSION;
    return this.db.$transaction(async (tx) => {
      const head = await tx.nativeHeatMapReferenceHead.findUnique({ where: { profileId_policyVersion: { profileId, policyVersion } } });
      if (!head?.generationId) return { status: "UNKNOWN", informationalOnly: true, reason: "native_head_unavailable", generationId: null, fenceToken: head?.fenceToken ?? null, profileVersion: NATIVE_REFERENCE_PROFILE_VERSION, policyVersion, sampleThreshold: null, evaluationAt: null, createdAt: null, targets: [], bands: [] };
      if (head.generationProfileId !== profileId || head.generationPolicyVersion !== policyVersion) return { status: "UNKNOWN", informationalOnly: true, reason: "native_head_profile_policy_mismatch", generationId: head.generationId, fenceToken: head.fenceToken, profileVersion: NATIVE_REFERENCE_PROFILE_VERSION, policyVersion, sampleThreshold: null, evaluationAt: null, createdAt: null, targets: [], bands: [] };
      const generation = await tx.nativeHeatMapReferenceGeneration.findUnique({ where: { generationId: head.generationId }, include: { targets: true, bands: true, buckets: true, lineage: true } });
      if (!generation || generation.profileId !== profileId || generation.policyVersion !== policyVersion) return { status: "UNKNOWN", informationalOnly: true, reason: "native_generation_unverified", generationId: head.generationId, fenceToken: head.fenceToken, profileVersion: generation?.profileVersion ?? NATIVE_REFERENCE_PROFILE_VERSION, policyVersion, sampleThreshold: generation?.sampleThreshold ?? null, evaluationAt: generation?.evaluationAt ?? null, createdAt: generation?.createdAt ?? null, targets: [], bands: [] };
      const invalidReason = validatePersistedNativeGeneration(generation);
      const interpretation = resolveCompoWeightSchemeByFingerprint(generation.bucketDefinitionFingerprint);
      if (invalidReason || interpretation.status !== "KNOWN") {
        const reason = invalidReason ?? "native_generation_weight_scheme_unknown";
        const schemeFailure = reason === "native_generation_weight_scheme_unknown" || reason === "native_generation_bucket_definition_mismatch";
        return { status: "UNKNOWN", informationalOnly: true, reason, generationId: head.generationId, fenceToken: head.fenceToken, profileVersion: generation.profileVersion, policyVersion, sampleThreshold: generation.sampleThreshold, evaluationAt: generation.evaluationAt, createdAt: generation.createdAt, targets: [], bands: [], ...(schemeFailure ? { eligibility: evaluateCompoGenerationEligibility(interpretation.status === "KNOWN" ? { status: "UNKNOWN", reason } : interpretation) } : {}) };
      }
      const expired = isNativeReferenceExpired(generation.evaluationAt, input?.now ?? new Date());
      return { status: "CURRENT", expired, informationalOnly: true, reason: null, weightScheme: { schemeId: interpretation.scheme.schemeId, version: interpretation.scheme.version, bucketDefinitionVersion: interpretation.scheme.bucketDefinitionVersion, active: interpretation.active }, eligibility: evaluateCompoGenerationEligibility(interpretation, { expired }), generationId: generation.generationId, fenceToken: head.fenceToken, profileVersion: generation.profileVersion, policyVersion: generation.policyVersion, sampleThreshold: generation.sampleThreshold, evaluationAt: generation.evaluationAt, createdAt: generation.createdAt, bands: [...generation.bands].sort((left, right) => left.ordinal - right.ordinal).map((band) => ({ weightMinInclusive: band.weightMinInclusive, weightMaxInclusive: band.weightMaxInclusive })), targets: [...generation.targets].sort((left, right) => left.bandOrdinal - right.bandOrdinal || left.bucketId.localeCompare(right.bucketId)).map((target) => ({ bandOrdinal: target.bandOrdinal, bucketId: target.bucketId, status: target.status, targetCount: target.targetCount, qualifyingClanCount: target.qualifyingClanCount, sampleCount: target.sampleCount, reasonCode: target.reasonCode })) };
    }, { isolationLevel: "RepeatableRead" });
  }

  async rollback(input: { profileId?: string; policyVersion?: string; expectedGenerationId: string; expectedFenceToken: bigint | number; actorDiscordUserId?: string | null }) {
    const profileId = input.profileId ?? NATIVE_REFERENCE_PROFILE_ID;
    const policyVersion = input.policyVersion ?? NATIVE_REFERENCE_POLICY_VERSION;
    return this.db.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey(profileId, policyVersion)}, 0))`;
      const head = await tx.nativeHeatMapReferenceHead.findUnique({ where: { profileId_policyVersion: { profileId, policyVersion } } });
      if (!head || head.generationId !== input.expectedGenerationId || head.fenceToken !== BigInt(input.expectedFenceToken)) return { rolledBack: false, reason: "expected_head_or_fence_mismatch" };
      const nextFence = head.fenceToken + 1n;
      const publication = await tx.nativeHeatMapReferencePublicationEvent.findFirst({
        where: { profileId, policyVersion, eventType: "PUBLISHED", newGenerationId: head.generationId },
        orderBy: [{ createdAt: "asc" }, { eventId: "asc" }],
      });
      let prior = null;
      if (publication?.previousGenerationId) {
        const candidate = await tx.nativeHeatMapReferenceGeneration.findUnique({ where: { generationId: publication.previousGenerationId }, include: { bands: true, buckets: true, targets: true, lineage: true } });
        if (candidate && candidate.profileId === profileId && candidate.policyVersion === policyVersion && validatePersistedNativeGeneration(candidate) === null) {
          prior = candidate;
        }
      }
      if (!prior) {
        const event = await tx.nativeHeatMapReferencePublicationEvent.create({ data: { profileId, policyVersion, generationId: null, eventType: "ROLLBACK", previousGenerationId: head.generationId, newGenerationId: null, previousFenceToken: head.fenceToken, newFenceToken: nextFence, actorDiscordUserId: input.actorDiscordUserId ?? null, reasonCode: "deactivated_first_publication" } });
        await tx.nativeHeatMapReferenceHead.update({ where: { profileId_policyVersion: { profileId, policyVersion } }, data: { generationId: null, generationProfileId: null, generationPolicyVersion: null, fenceToken: nextFence, lastPublicationEventId: event.eventId } });
        return { rolledBack: true, generationId: null, fenceToken: nextFence, reason: "deactivated_first_publication" };
      }
      const event = await tx.nativeHeatMapReferencePublicationEvent.create({ data: { profileId, policyVersion, generationId: prior.generationId, eventType: "ROLLBACK", previousGenerationId: head.generationId, newGenerationId: prior.generationId, previousFenceToken: head.fenceToken, newFenceToken: nextFence, actorDiscordUserId: input.actorDiscordUserId ?? null, reasonCode: "operator_rollback", contentFingerprint: prior.contentFingerprint } });
      await tx.nativeHeatMapReferenceHead.update({ where: { profileId_policyVersion: { profileId, policyVersion } }, data: { generationId: prior.generationId, generationProfileId: prior.profileId, generationPolicyVersion: prior.policyVersion, fenceToken: nextFence, lastPublicationEventId: event.eventId } });
      return { rolledBack: true, generationId: prior.generationId, fenceToken: nextFence };
    });
  }
}

export const NATIVE_REFERENCE_BUCKET_REGISTRY_FOR_PUBLICATION = NATIVE_REFERENCE_BUCKET_REGISTRY;

export const persistedNativeGenerationContentFingerprintForTest = persistedContentFingerprint;
