import {
  NATIVE_REFERENCE_WEIGHT_AGE_CLASSES,
  type NativeReferenceWeightAgeClass,
} from "./nativeReferenceWeightAge";

/** Ordered: each active catalog clan receives the first category that applies to it. */
export const NATIVE_REFERENCE_COVERAGE_CATEGORIES = [
  "NOT_OBSERVED",
  "AMBIGUOUS_OR_MALFORMED",
  "QUALITY_STRUCTURE_OR_VERSION",
  "ONLY_EMPTY_ROSTERS",
  "NO_FULL_ROSTER",
  "WEIGHTS_STALE",
  "TOO_FEW_KNOWN_WEIGHTS",
  "NO_BUCKET_OR_BAND",
  "QUALIFIED_THIN_BAND",
  "CONTRIBUTES_TO_SUPPORTED_BAND",
] as const;

export type NativeReferenceCoverageCategory = (typeof NATIVE_REFERENCE_COVERAGE_CATEGORIES)[number];

export type NativeReferenceCoverageClanEvidence = {
  clanTag: string;
  ambiguous: boolean;
  selectionReasonCode: string | null;
  onlyEmptyRosters: boolean;
  skippedNewer: "NONE" | "EMPTY_ROSTER" | "OTHER_SIZE";
  weightAgeClass: NativeReferenceWeightAgeClass | null;
  /** Calculation-stage exclusion for a selected roster, if any. */
  cohortReasonCode: string | null;
  inSupportedBand: boolean;
};

export type NativeReferenceCoverageReport = {
  denominatorSource: "active_fwa_catalog";
  /** The catalog is read at run time, so a replay measures an earlier cutoff against today's clans. */
  denominatorIsRunTimeCatalog: true;
  catalogSyncedAtIso: string | null;
  denominator: number;
  categories: Readonly<Record<NativeReferenceCoverageCategory, number>>;
  qualifiedClanCount: number;
  coverageRatio: number | null;
  qualifiedUsingOlderRoster: Readonly<{ EMPTY_ROSTER: number; OTHER_SIZE: number }>;
  qualifiedByWeightAge: Readonly<Record<NativeReferenceWeightAgeClass, number>>;
  observedClansMissingFromCatalog: readonly string[];
};

/** Purpose: assign one clan its single coverage category. */
export function classifyNativeReferenceCoverage(
  evidence: NativeReferenceCoverageClanEvidence | undefined,
): NativeReferenceCoverageCategory {
  if (!evidence) return "NOT_OBSERVED";
  if (evidence.ambiguous) return "AMBIGUOUS_OR_MALFORMED";
  const selection = evidence.selectionReasonCode;
  if (selection === "member_count_mismatch") return evidence.onlyEmptyRosters ? "ONLY_EMPTY_ROSTERS" : "NO_FULL_ROSTER";
  if (selection === "weights_stale") return "WEIGHTS_STALE";
  if (selection) return "QUALITY_STRUCTURE_OR_VERSION";
  const cohort = evidence.cohortReasonCode;
  if (cohort === "insufficient_weight_support" || cohort === "unresolved_weight") return "TOO_FEW_KNOWN_WEIGHTS";
  if (cohort === "unsupported_weight" || cohort === "no_reference_band") return "NO_BUCKET_OR_BAND";
  if (cohort) return "QUALITY_STRUCTURE_OR_VERSION";
  return evidence.inSupportedBand ? "CONTRIBUTES_TO_SUPPORTED_BAND" : "QUALIFIED_THIN_BAND";
}

/** The clans present at the latest catalog sync: the one population used for targets and coverage. */
export type NativeReferenceActivePopulation = {
  syncedAtIso: string | null;
  clanTags: ReadonlySet<string>;
};

/** Purpose: keep only catalog clans seen by the latest sync, dropping clans that have since left. */
export function selectActiveNativeReferencePopulation(
  catalog: readonly { clanTag: string; lastSeenAt: Date }[],
): NativeReferenceActivePopulation {
  const latestSyncMs = catalog.reduce((latest, row) => Math.max(latest, row.lastSeenAt.getTime()), 0);
  const clanTags = new Set(catalog.filter((row) => row.lastSeenAt.getTime() === latestSyncMs).map((row) => row.clanTag));
  return { syncedAtIso: clanTags.size > 0 ? new Date(latestSyncMs).toISOString() : null, clanTags };
}

/** Purpose: measure candidate coverage against the same active population the targets were built from. */
export function buildNativeReferenceCoverageReport(input: {
  population: NativeReferenceActivePopulation;
  clans: readonly NativeReferenceCoverageClanEvidence[];
}): NativeReferenceCoverageReport {
  const active = input.population.clanTags;
  const byClan = new Map(input.clans.map((clan) => [clan.clanTag, clan]));
  const categories = Object.fromEntries(
    NATIVE_REFERENCE_COVERAGE_CATEGORIES.map((category) => [category, 0]),
  ) as Record<NativeReferenceCoverageCategory, number>;
  const olderRoster = { EMPTY_ROSTER: 0, OTHER_SIZE: 0 };
  const weightAge = Object.fromEntries(
    NATIVE_REFERENCE_WEIGHT_AGE_CLASSES.map((ageClass) => [ageClass, 0]),
  ) as Record<NativeReferenceWeightAgeClass, number>;
  for (const clanTag of active) {
    const evidence = byClan.get(clanTag);
    const category = classifyNativeReferenceCoverage(evidence);
    categories[category] += 1;
    if (category !== "QUALIFIED_THIN_BAND" && category !== "CONTRIBUTES_TO_SUPPORTED_BAND") continue;
    if (evidence!.skippedNewer !== "NONE") olderRoster[evidence!.skippedNewer] += 1;
    if (evidence!.weightAgeClass) weightAge[evidence!.weightAgeClass] += 1;
  }
  const qualifiedClanCount = categories.QUALIFIED_THIN_BAND + categories.CONTRIBUTES_TO_SUPPORTED_BAND;
  return {
    denominatorSource: "active_fwa_catalog",
    denominatorIsRunTimeCatalog: true,
    catalogSyncedAtIso: input.population.syncedAtIso,
    denominator: active.size,
    categories,
    qualifiedClanCount,
    coverageRatio: active.size > 0 ? qualifiedClanCount / active.size : null,
    qualifiedUsingOlderRoster: olderRoster,
    qualifiedByWeightAge: weightAge,
    observedClansMissingFromCatalog: input.clans.map((clan) => clan.clanTag).filter((clanTag) => !active.has(clanTag)).sort(),
  };
}

/** Purpose: count how many of a band's accounts change bucket between two normalized target sets. */
export function countMovedAccounts(
  before: Readonly<Record<string, number>>,
  after: Readonly<Record<string, number>>,
): number {
  const bucketIds = new Set([...Object.keys(before), ...Object.keys(after)]);
  let difference = 0;
  for (const bucketId of bucketIds) difference += Math.abs((before[bucketId] ?? 0) - (after[bucketId] ?? 0));
  return difference / 2;
}
