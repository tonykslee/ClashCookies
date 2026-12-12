import type { NativeReferenceBandLayoutPolicy } from "../helper/nativeHeatMapRefBands";
import { createHash } from "node:crypto";
import {
  evaluateNativeReferenceCohort,
  evaluateNativeReferenceCohortDiagnostic,
  validateNativeReferenceCandidateArtifact,
  NATIVE_REFERENCE_DEFAULT_SAMPLE_THRESHOLD,
  NATIVE_REFERENCE_MIN_DIRECT_WEIGHT_ANCHORS,
  NATIVE_REFERENCE_RETAINED_OBSERVATION_EVIDENCE_TRUST,
  NATIVE_REFERENCE_RETAINED_OBSERVATION_SOURCE_CATEGORY,
  type NativeReferenceBandDefinition,
  type NativeReferenceCandidateArtifact,
  type NativeReferenceCohortEvaluation,
  type NativeReferenceEraPolicy,
} from "../helper/nativeHeatMapRefCandidate";
import {
  buildNativeReferenceCoverageReport,
  countMovedAccounts,
  type NativeReferenceCoverageReport,
} from "../helper/nativeReferenceCoverage";
import {
  buildNativeReferenceAccuracyReport,
  type NativeReferenceAccuracyReport,
} from "../helper/nativeReferenceAccuracy";
import {
  NativeHeatMapRefObservationCandidateService,
  type NativeHeatMapRefObservationCandidateContext,
} from "./NativeHeatMapRefObservationCandidateService";

export const NATIVE_COHORT_AUDIT_SCHEMA_VERSION = "native-cohort-qualification-audit-v2";
export const NATIVE_COHORT_AUDIT_POLICY_VERSION = "native-provisional-v1";
export const NATIVE_COHORT_AUDIT_OWNER_POLICY_STATUS = "OWNER_APPROVED" as const;

type CandidateInput = {
  evaluationAt: Date | string;
  eraPolicy: NativeReferenceEraPolicy;
  sampleThreshold?: number;
  bandDefinitions?: readonly NativeReferenceBandDefinition[];
  bandLayoutPolicy?: NativeReferenceBandLayoutPolicy;
  defermentScope?: { guildId: string; clanTag: string };
  replay?: boolean;
};

/** Actual Town Hall 19 accounts and TH19 weight-bucket accounts are different measures. */
export type NativeCohortAuditTh19Report = {
  qualifiedClanCount: number;
  meanActualTh19CountPerQualifiedClan: number | null;
  meanTh19WeightBucketCountPerQualifiedClan: number | null;
  catalogRepresentativeness: {
    status: "UNAVAILABLE";
    reasonCode: "catalog_actual_th19_count_not_stored";
  };
};

export type NativeCohortAuditAgeUnknownImpact = {
  ageUnknownClanCount: number;
  qualifiedClanCountWithout: number;
  coverageRatioWithout: number | null;
  supportedBandCountWithout: number;
  bands: readonly {
    band: NativeReferenceBandDefinition;
    status: "SUPPORTED" | "UNKNOWN";
    statusWithout: "SUPPORTED" | "UNKNOWN";
    movedAccounts: number | null;
  }[];
};

export type NativeCohortAuditBand = {
  band: NativeReferenceBandDefinition;
  status: "SUPPORTED" | "UNKNOWN";
  reasonCode: "supported" | "no_source" | "insufficient_source" | "invalid_evidence";
  qualifyingDistinctClanCount: number;
  /** Normalized weight-bucket targets for a supported band, otherwise null. */
  weightBucketTargets: Readonly<Record<string, number>> | null;
  excludedCount: number;
  excludedReasonCounts: Readonly<Record<string, number>>;
  resolvedWeightCounts: Readonly<{
    RAW: number;
    DEFERRED: number;
    ESTIMATED: number;
    UNRESOLVED: number;
  }>;
  calculationOutcomeDistribution: Readonly<Record<string, number>>;
  retainedEvidenceQualityDistribution: Readonly<Record<string, number>>;
  uncertaintyAndCoverageGaps: readonly string[];
};

export type NativeCohortAuditSensitivityScenario = {
  minimumDirectWeightAnchors: number;
  minimumDistinctClansPerBand: number;
  overallStatus: NativeReferenceCandidateArtifact["overallStatus"];
  supportedBandCount: number;
  bands: readonly {
    band: NativeReferenceBandDefinition;
    status: "SUPPORTED" | "UNKNOWN";
    reasonCode: "supported" | "no_source" | "insufficient_source" | "invalid_evidence";
    qualifyingDistinctClanCount: number;
  }[];
};

export type NativeCohortQualificationAudit = {
  schemaVersion: string;
  policyVersion: string;
  ownerPolicyStatus: typeof NATIVE_COHORT_AUDIT_OWNER_POLICY_STATUS;
  sourceCategory: typeof NATIVE_REFERENCE_RETAINED_OBSERVATION_SOURCE_CATEGORY;
  evidenceTrust: typeof NATIVE_REFERENCE_RETAINED_OBSERVATION_EVIDENCE_TRUST;
  eraPolicy: NativeReferenceEraPolicy;
  evaluationAtIso: string;
  mode: "PUBLICATION" | "REPLAY";
  observationReadRowCount: number;
  eligibleSemanticLineageCount: number;
  malformedAvailableObservationCount: number;
  coverageStatus: "VERIFIED" | "AMBIGUOUS";
  globalAmbiguityStatus: "NONE" | "AMBIGUOUS";
  aggregate: {
    observationReadRowCount: number;
    eligibleSemanticLineageCount: number;
    malformedAvailableObservationCount: number;
    selectedIndependentClanCount: number;
    skippedSizeObservationCount: number;
    qualityRevisionCount: number;
    structurallyOrQualityExcludedSelectionCount: number;
    fullyResolvedRosterCount: number;
    inferenceDependentRosterCount: number;
    unresolvedRosterCount: number;
    calculationExcludedRosterCount: number;
    unattributedSelectionExclusionCount: number;
    unattributedCalculationExclusionCount: number;
  };
  selectionStageExclusions: {
    total: number;
    reasonCounts: Readonly<Record<string, number>>;
  };
  catalogCoverage: NativeReferenceCoverageReport;
  th19: NativeCohortAuditTh19Report;
  ageUnknownExclusionImpact: NativeCohortAuditAgeUnknownImpact;
  accuracy: NativeReferenceAccuracyReport;
  bands: readonly NativeCohortAuditBand[];
  sensitivity: readonly NativeCohortAuditSensitivityScenario[];
  policyProposals: {
    minimumDirectWeightAnchors: number;
    minimumDistinctClansPerBand: number;
    effectiveSampleThreshold: number;
    alternativesAreDiagnosticOnly: true;
  };
  authorityLimitations: readonly string[];
  sourceEvidenceFingerprint: string;
  candidateContentFingerprint: string;
  contentFingerprint: string;
};

function stableValue(value: unknown): unknown {
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map((entry) => stableValue(entry));
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return Object.fromEntries(Object.keys(record).sort().map((key) => [key, stableValue(record[key])]));
  }
  return value ?? null;
}

function sha256(value: unknown): string {
  const serialized = JSON.stringify(stableValue(value));
  return createHash("sha256").update(serialized).digest("hex");
}

function bandKey(band: NativeReferenceBandDefinition): string {
  return `${band.weightMinInclusive}:${band.weightMaxInclusive}`;
}

function sortedBands(bands: readonly NativeReferenceBandDefinition[]): NativeReferenceBandDefinition[] {
  return [...bands].sort((left, right) => left.weightMinInclusive - right.weightMinInclusive || left.weightMaxInclusive - right.weightMaxInclusive);
}

function countReasons(values: readonly { reasonCode: string | null }[]): Record<string, number> {
  return values.reduce<Record<string, number>>((counts, value) => {
    if (!value.reasonCode) return counts;
    counts[value.reasonCode] = (counts[value.reasonCode] ?? 0) + 1;
    return counts;
  }, {});
}

function isInferenceDependent(roster: NativeHeatMapRefObservationCandidateContext["sourceRosters"][number]): boolean {
  return roster.members.some((member) => member.effectiveWeightStatus === "ESTIMATED");
}

function isUnresolved(roster: NativeHeatMapRefObservationCandidateContext["sourceRosters"][number]): boolean {
  return roster.members.some((member) => member.effectiveWeightStatus === "UNRESOLVED" || member.effectiveWeight === null);
}

/** Purpose: read a band's normalized targets, or null when the band is unsupported. */
function targetCounts(diagnostic: NativeReferenceCandidateArtifact["diagnostics"][number]): Record<string, number> | null {
  if (diagnostic.status !== "SUPPORTED") return null;
  return Object.fromEntries(diagnostic.normalizedTargets.map((target) => [target.bucketId, target.targetCount ?? 0]));
}

/** Purpose: report actual TH19 accounts separately from TH19 weight-bucket accounts. */
function buildTh19Report(
  rosters: NativeHeatMapRefObservationCandidateContext["sourceRosters"],
  cohort: NativeReferenceCohortEvaluation,
): NativeCohortAuditTh19Report {
  const qualifiedTags = new Set(cohort.qualified.map((roster) => roster.clanTag));
  const actual = rosters
    .filter((roster) => qualifiedTags.has(roster.clanTag))
    .reduce((sum, roster) => sum + roster.members.filter((member) => member.townHall === 19).length, 0);
  const bucket = cohort.qualified.reduce((sum, roster) => sum + roster.th19Count, 0);
  const count = cohort.qualified.length;
  return {
    qualifiedClanCount: count,
    meanActualTh19CountPerQualifiedClan: count > 0 ? actual / count : null,
    meanTh19WeightBucketCountPerQualifiedClan: count > 0 ? bucket / count : null,
    catalogRepresentativeness: { status: "UNAVAILABLE", reasonCode: "catalog_actual_th19_count_not_stored" },
  };
}

/** Purpose: show what coverage and targets would be if every age-unknown clan were excluded. */
function buildAgeUnknownImpact(input: {
  context: NativeHeatMapRefObservationCandidateContext;
  bandDefinitions: readonly NativeReferenceBandDefinition[];
  eraPolicy: NativeReferenceEraPolicy;
  evaluationAt: Date | string;
  sampleThreshold: number;
  catalogDenominator: number;
  activeClanTags: ReadonlySet<string>;
}): NativeCohortAuditAgeUnknownImpact {
  const unknown = new Set(
    input.context.clanSelections
      .filter((clan) => clan.weightAgeClass === "AGE_UNKNOWN" || clan.weightAgeClass === "AGE_CONFLICTING")
      .map((clan) => clan.clanTag),
  );
  const without = evaluateNativeReferenceCohortDiagnostic({
    sourceRosters: input.context.sourceRosters.filter((roster) => !unknown.has(roster.clanTag)),
    bandDefinitions: input.bandDefinitions,
    eraPolicy: input.eraPolicy,
    evaluationAt: input.evaluationAt,
    minimumDirectWeightAnchors: NATIVE_REFERENCE_MIN_DIRECT_WEIGHT_ANCHORS,
    sampleThreshold: input.sampleThreshold,
  });
  const qualifiedWithout = without.qualified.filter((roster) => input.activeClanTags.has(roster.clanTag)).length;
  const verified = input.context.artifact.observationAggregation?.coverageStatus === "VERIFIED";
  return {
    ageUnknownClanCount: unknown.size,
    qualifiedClanCountWithout: qualifiedWithout,
    coverageRatioWithout: input.catalogDenominator > 0 ? qualifiedWithout / input.catalogDenominator : null,
    supportedBandCountWithout: verified ? without.diagnostics.filter((band) => band.status === "SUPPORTED").length : 0,
    bands: without.diagnostics.map((diagnostic) => {
      const current = input.context.artifact.diagnostics.find((value) => bandKey(value.band) === bandKey(diagnostic.band))!;
      const statusWithout = verified ? diagnostic.status : "UNKNOWN" as const;
      const before = targetCounts(current);
      const after = statusWithout === "SUPPORTED" ? targetCounts(diagnostic) : null;
      return {
        band: diagnostic.band,
        status: current.status,
        statusWithout,
        movedAccounts: before && after ? countMovedAccounts(before, after) : null,
      };
    }),
  };
}

function evaluateScenario(input: {
  context: NativeHeatMapRefObservationCandidateContext;
  bandDefinitions: readonly NativeReferenceBandDefinition[];
  eraPolicy: NativeReferenceEraPolicy;
  evaluationAt: Date | string;
  minimumDirectWeightAnchors: number;
  minimumDistinctClansPerBand: number;
}): NativeCohortAuditSensitivityScenario {
  if (input.context.artifact.observationAggregation?.coverageStatus !== "VERIFIED") {
    return {
      minimumDirectWeightAnchors: input.minimumDirectWeightAnchors,
      minimumDistinctClansPerBand: input.minimumDistinctClansPerBand,
      overallStatus: "UNKNOWN",
      supportedBandCount: 0,
      bands: sortedBands(input.bandDefinitions).map((band) => ({
        band,
        status: "UNKNOWN",
        reasonCode: "invalid_evidence",
        qualifyingDistinctClanCount: 0,
      })),
    };
  }
  const diagnostic = evaluateNativeReferenceCohortDiagnostic({
    sourceRosters: input.context.sourceRosters,
    bandDefinitions: input.bandDefinitions,
    eraPolicy: input.eraPolicy,
    evaluationAt: input.evaluationAt,
    minimumDirectWeightAnchors: input.minimumDirectWeightAnchors,
    sampleThreshold: input.minimumDistinctClansPerBand,
  });
  return {
    minimumDirectWeightAnchors: input.minimumDirectWeightAnchors,
    minimumDistinctClansPerBand: input.minimumDistinctClansPerBand,
    overallStatus: diagnostic.overallStatus,
    supportedBandCount: diagnostic.diagnostics.filter((band) => band.status === "SUPPORTED").length,
    bands: diagnostic.diagnostics.map((diagnostic) => ({
      band: diagnostic.band,
      status: diagnostic.status,
      reasonCode: diagnostic.reasonCode,
      qualifyingDistinctClanCount: diagnostic.distinctQualifyingClanCount,
    })),
  };
}

function buildBandAudit(input: {
  artifact: NativeReferenceCandidateArtifact;
  cohort: NativeReferenceCohortEvaluation;
  bandDefinitions: readonly NativeReferenceBandDefinition[];
  authorityLimitations: readonly string[];
  selectionExclusionCount: number;
}): NativeCohortAuditBand[] {
  return sortedBands(input.bandDefinitions).map((band) => {
    const key = bandKey(band);
    const diagnostic = input.artifact.diagnostics.find((value) => bandKey(value.band) === key)!;
    const qualified = input.cohort.qualified.filter((value) => bandKey(value.band) === key);
    const exclusions = input.cohort.exclusions.filter((value) => value.bandAttribution === "INDEPENDENT" && value.bandKey === key);
    const calculationOutcomeDistribution: Record<string, number> = { CALCULATION_QUALIFIED: qualified.length };
    for (const exclusion of exclusions) {
      const label = `CALCULATION_EXCLUDED:${exclusion.reasonCode}`;
      calculationOutcomeDistribution[label] = (calculationOutcomeDistribution[label] ?? 0) + 1;
    }
    const selectedByClan = new Map(
      (input.artifact.observationAggregation?.selectedObservations ?? []).map((row) => [row.clanTag, row]),
    );
    const independentlyAttributableClanTags = new Set([
      ...qualified.map((roster) => roster.clanTag),
      ...exclusions.flatMap((exclusion) => exclusion.clanTag ? [exclusion.clanTag] : []),
    ]);
    const retainedEvidenceQualityDistribution: Record<string, number> = {};
    for (const clanTag of independentlyAttributableClanTags) {
      const selected = selectedByClan.get(clanTag);
      if (selected?.status === "QUALIFYING" && selected.qualityEvidenceId) {
        retainedEvidenceQualityDistribution.QUALITY_ELIGIBLE = (retainedEvidenceQualityDistribution.QUALITY_ELIGIBLE ?? 0) + 1;
      }
    }
    const gaps = [...input.authorityLimitations];
    if (input.selectionExclusionCount > 0) gaps.push("selection_stage_exclusions_not_band_attributable");
    if (input.artifact.observationAggregation?.coverageStatus !== "VERIFIED") gaps.push(`global_coverage_${input.artifact.observationAggregation?.coverageStatus.toLowerCase()}`);
    return {
      band,
      status: diagnostic.status,
      reasonCode: diagnostic.reasonCode,
      qualifyingDistinctClanCount: diagnostic.distinctQualifyingClanCount,
      weightBucketTargets: targetCounts(diagnostic),
      excludedCount: diagnostic.excludedRosterCount,
      excludedReasonCounts: diagnostic.exclusionCounts,
      resolvedWeightCounts: diagnostic.resolvedWeightCounts,
      calculationOutcomeDistribution,
      retainedEvidenceQualityDistribution,
      uncertaintyAndCoverageGaps: [...new Set(gaps)].sort(),
    };
  });
}

/** Purpose: produce a read-only, aggregate cohort readiness audit over the complete retained window. */
export class NativeHeatMapRefCohortAuditService {
  private readonly observationService: NativeHeatMapRefObservationCandidateService;

  constructor(observationService = new NativeHeatMapRefObservationCandidateService()) {
    this.observationService = observationService;
  }

  async generate(input: CandidateInput): Promise<NativeCohortQualificationAudit> {
    const context = await this.observationService.generateWithContext({
      ...input,
      sampleThreshold: input.sampleThreshold ?? NATIVE_REFERENCE_DEFAULT_SAMPLE_THRESHOLD,
    });
    if (!validateNativeReferenceCandidateArtifact(context.artifact)) {
      throw new Error("retained candidate artifact failed validation");
    }
    // The audit follows the candidate's own band layout (dynamic unless the caller pinned explicit bands).
    const bandDefinitions = context.artifact.bandDefinitions;
    const aggregation = context.artifact.observationAggregation!;
    const selectedRows = aggregation.selectedObservations;
    const selectionExclusions = selectedRows.filter((row) => row.status === "EXCLUDED");
    const fullyResolvedRosterCount = context.sourceRosters.filter((roster) => !isInferenceDependent(roster) && !isUnresolved(roster)).length;
    const inferenceDependentRosterCount = context.sourceRosters.filter((roster) => isInferenceDependent(roster) && !isUnresolved(roster)).length;
    const unresolvedRosterCount = context.sourceRosters.filter((roster) => isUnresolved(roster)).length;
    const cohort = evaluateNativeReferenceCohort({
      sourceRosters: context.sourceRosters,
      bandDefinitions,
      eraPolicy: input.eraPolicy,
      evaluationAt: input.evaluationAt,
      minimumDirectWeightAnchors: NATIVE_REFERENCE_MIN_DIRECT_WEIGHT_ANCHORS,
    });
    const authorityLimitations = [
      ...context.artifact.sourceAuthority.reasonCodes,
      ...aggregation.authorityLimitations,
    ];
    const cohortExclusions = new Map(cohort.exclusions.map((value) => [value.clanTag, value.reasonCode]));
    const supportedBandKeys = new Set(context.artifact.diagnostics.filter((band) => band.status === "SUPPORTED").map((band) => bandKey(band.band)));
    const supportedClanTags = new Set(cohort.qualified.filter((roster) => supportedBandKeys.has(bandKey(roster.band))).map((roster) => roster.clanTag));
    const ambiguousClanTags = new Set(aggregation.lineage.filter((row) => row.selectionStatus === "AMBIGUOUS").map((row) => row.clanTag));
    const catalogCoverage = buildNativeReferenceCoverageReport({
      population: context.activePopulation,
      clans: [
        ...context.clanSelections.map((clan) => ({
          clanTag: clan.clanTag,
          ambiguous: ambiguousClanTags.has(clan.clanTag) || clan.reasonCode === "quality_evidence_ambiguous",
          selectionReasonCode: clan.reasonCode,
          onlyEmptyRosters: clan.onlyEmptyRosters,
          skippedNewer: clan.skippedNewer,
          weightAgeClass: clan.weightAgeClass,
          cohortReasonCode: cohortExclusions.get(clan.clanTag) ?? null,
          inSupportedBand: supportedClanTags.has(clan.clanTag),
        })),
        ...context.malformedClanTags.map((clanTag) => ({
          clanTag,
          ambiguous: true,
          selectionReasonCode: null,
          onlyEmptyRosters: false,
          skippedNewer: "NONE" as const,
          weightAgeClass: null,
          cohortReasonCode: null,
          inSupportedBand: false,
        })),
      ],
    });
    const bands = buildBandAudit({
      artifact: context.artifact,
      cohort,
      bandDefinitions,
      authorityLimitations,
      selectionExclusionCount: selectionExclusions.length,
    });
    const anchorThresholds = [1, NATIVE_REFERENCE_MIN_DIRECT_WEIGHT_ANCHORS, 3];
    // Keep the ten-clan scenario diagnostic even though the owner-approved provisional policy is five.
    const clanThresholds = [1, 5, 10, 15];
    const sensitivity = anchorThresholds.flatMap((minimumDirectWeightAnchors) => clanThresholds.map((minimumDistinctClansPerBand) => evaluateScenario({
      context,
      bandDefinitions,
      eraPolicy: input.eraPolicy,
      evaluationAt: input.evaluationAt,
      minimumDirectWeightAnchors,
      minimumDistinctClansPerBand,
    })));
    const withoutFingerprint: Omit<NativeCohortQualificationAudit, "contentFingerprint"> = {
      schemaVersion: NATIVE_COHORT_AUDIT_SCHEMA_VERSION,
      policyVersion: NATIVE_COHORT_AUDIT_POLICY_VERSION,
      ownerPolicyStatus: NATIVE_COHORT_AUDIT_OWNER_POLICY_STATUS,
      sourceCategory: NATIVE_REFERENCE_RETAINED_OBSERVATION_SOURCE_CATEGORY,
      evidenceTrust: NATIVE_REFERENCE_RETAINED_OBSERVATION_EVIDENCE_TRUST,
      eraPolicy: input.eraPolicy,
      evaluationAtIso: new Date(input.evaluationAt).toISOString(),
      mode: aggregation.mode,
      observationReadRowCount: context.readRowCount,
      eligibleSemanticLineageCount: context.eligibleSemanticLineageCount,
      malformedAvailableObservationCount: context.malformedAvailableObservationCount,
      coverageStatus: aggregation.coverageStatus,
      globalAmbiguityStatus: aggregation.coverageStatus === "AMBIGUOUS" ? "AMBIGUOUS" as const : "NONE" as const,
      aggregate: {
        observationReadRowCount: context.readRowCount,
        eligibleSemanticLineageCount: context.eligibleSemanticLineageCount,
        malformedAvailableObservationCount: context.malformedAvailableObservationCount,
        selectedIndependentClanCount: selectedRows.length,
        skippedSizeObservationCount: aggregation.skippedObservationCount,
        qualityRevisionCount: aggregation.qualityEvidenceRevisionCount,
        structurallyOrQualityExcludedSelectionCount: selectionExclusions.length,
        fullyResolvedRosterCount,
        inferenceDependentRosterCount,
        unresolvedRosterCount,
        calculationExcludedRosterCount: cohort.exclusions.length,
        unattributedSelectionExclusionCount: selectionExclusions.length,
        unattributedCalculationExclusionCount: cohort.exclusions.filter((value) => value.bandAttribution === "UNATTRIBUTABLE").length,
      },
      selectionStageExclusions: {
        total: selectionExclusions.length,
        reasonCounts: countReasons(selectionExclusions),
      },
      catalogCoverage,
      th19: buildTh19Report(context.sourceRosters, cohort),
      ageUnknownExclusionImpact: buildAgeUnknownImpact({
        context,
        bandDefinitions,
        eraPolicy: input.eraPolicy,
        evaluationAt: input.evaluationAt,
        sampleThreshold: input.sampleThreshold ?? NATIVE_REFERENCE_DEFAULT_SAMPLE_THRESHOLD,
        catalogDenominator: catalogCoverage.denominator,
        activeClanTags: context.activePopulation.clanTags,
      }),
      accuracy: buildNativeReferenceAccuracyReport(context.artifact, context.sourceRosters),
      bands,
      sensitivity,
      policyProposals: {
        minimumDirectWeightAnchors: NATIVE_REFERENCE_MIN_DIRECT_WEIGHT_ANCHORS,
        minimumDistinctClansPerBand: NATIVE_REFERENCE_DEFAULT_SAMPLE_THRESHOLD,
        effectiveSampleThreshold: input.sampleThreshold ?? NATIVE_REFERENCE_DEFAULT_SAMPLE_THRESHOLD,
        alternativesAreDiagnosticOnly: true as const,
      },
      authorityLimitations: [...new Set(authorityLimitations)].sort(),
      sourceEvidenceFingerprint: context.artifact.sourceEvidenceFingerprint,
      candidateContentFingerprint: context.artifact.contentFingerprint,
    };
    return {
      ...withoutFingerprint,
      contentFingerprint: computeNativeHeatMapRefCohortQualificationAuditFingerprint(withoutFingerprint),
    };
  }
}

/** Purpose: compare two replay audits so coverage loss and composition movement between cutoffs are visible. */
export function compareNativeCohortAudits(
  baseline: NativeCohortQualificationAudit,
  comparison: NativeCohortQualificationAudit,
  maxMovedAccounts: number,
): {
  baselineEvaluationAtIso: string;
  comparisonEvaluationAtIso: string;
  baselineCoverageRatio: number | null;
  comparisonCoverageRatio: number | null;
  coverageChangePoints: number | null;
  maxMovedAccounts: number;
  bands: readonly { band: NativeReferenceBandDefinition; movedAccounts: number }[];
  warnings: readonly string[];
} {
  if (baseline.mode !== "REPLAY" || comparison.mode !== "REPLAY") {
    throw new Error("audit comparison requires replay mode for both cutoffs");
  }
  const bands = baseline.bands.flatMap((before) => {
    const after = comparison.bands.find((value) => bandKey(value.band) === bandKey(before.band));
    return before.weightBucketTargets && after?.weightBucketTargets
      ? [{ band: before.band, movedAccounts: countMovedAccounts(before.weightBucketTargets, after.weightBucketTargets) }]
      : [];
  });
  const left = baseline.catalogCoverage.coverageRatio;
  const right = comparison.catalogCoverage.coverageRatio;
  return {
    baselineEvaluationAtIso: baseline.evaluationAtIso,
    comparisonEvaluationAtIso: comparison.evaluationAtIso,
    baselineCoverageRatio: left,
    comparisonCoverageRatio: right,
    coverageChangePoints: left === null || right === null ? null : (right - left) * 100,
    maxMovedAccounts,
    bands,
    warnings: bands
      .filter((value) => value.movedAccounts > maxMovedAccounts)
      .map((value) => `composition_movement:${bandKey(value.band)}:${value.movedAccounts}`),
  };
}

export function computeNativeHeatMapRefCohortQualificationAuditFingerprint(
  audit: Omit<NativeCohortQualificationAudit, "contentFingerprint">,
): string {
  return sha256(audit);
}
