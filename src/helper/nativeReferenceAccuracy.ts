import { createHash } from "node:crypto";
import { COMPO_WAR_WEIGHT_BANDS } from "./compoWarWeightBuckets";
import { resolveFwaWeightRows } from "./fwaWeightResolution";
import type {
  NativeReferenceBandDefinition,
  NativeReferenceCandidateArtifact,
  NativeReferenceSourceRoster,
} from "./nativeHeatMapRefCandidate";
import { countMovedAccounts } from "./nativeReferenceCoverage";

/** Bands with fewer clans than this cannot be split into two halves that each meet the 5-clan minimum. */
export const NATIVE_REFERENCE_THIN_BAND_CLAN_COUNT = 10;
export const NATIVE_REFERENCE_HALF_SAMPLE_TRIALS = 200;
export const NATIVE_REFERENCE_HIDDEN_WEIGHT_COUNTS = [5, 15, 30] as const;
const HIDE_TRIALS_PER_ROSTER = 5;
const ROSTER_SIZE = 50;

export type NativeReferenceAccuracyReport = {
  /** Targets recomputed from the selected rosters by code that shares no aggregation or rounding logic. */
  independentRecalculation: {
    status: "MATCH" | "MISMATCH" | "NOT_APPLICABLE";
    comparedBandCount: number;
    mismatchedBands: readonly string[];
  };
  halfSampleStability: {
    trialsPerBand: number;
    bands: readonly {
      band: NativeReferenceBandDefinition;
      clanCount: number;
      thin: boolean;
      meanMovedAccounts: number;
      maxMovedAccounts: number;
    }[];
  };
  /** Known weights hidden on fully reported rosters and rebuilt with the current estimation rule. */
  estimationBaseline: {
    completeRosterCount: number;
    scenarios: readonly {
      hiddenWeightCount: number;
      trialCount: number;
      meanAbsoluteTotalWeightError: number | null;
      correctBandRate: number | null;
    }[];
  };
};

/** Purpose: provide a repeatable random sequence so the same inputs always give the same report. */
function seededRandom(seed: string): () => number {
  let state = createHash("sha256").update(seed).digest().readUInt32LE(0);
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = Math.imul(state ^ (state >>> 15), state | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

/** Purpose: draw `count` distinct items without modifying the input. */
function sample<T>(items: readonly T[], count: number, random: () => number): T[] {
  const pool = [...items];
  for (let index = 0; index < count; index += 1) {
    const swap = index + Math.floor(random() * (pool.length - index));
    [pool[index], pool[swap]] = [pool[swap]!, pool[index]!];
  }
  return pool.slice(0, count);
}

type CountedRoster = { clanTag: string; bandKey: string; counts: Record<string, number> };

const keyOf = (band: NativeReferenceBandDefinition) => `${band.weightMinInclusive}:${band.weightMaxInclusive}`;

const findBand = (total: number, bands: readonly NativeReferenceBandDefinition[]) =>
  bands.find((band) => total >= band.weightMinInclusive && total <= band.weightMaxInclusive) ?? null;

/** Purpose: count one resolved roster into reference buckets, or null when it cannot be used. */
function countRoster(
  roster: NativeReferenceSourceRoster,
  candidate: NativeReferenceCandidateArtifact,
): CountedRoster | null {
  const weights = roster.members.map((member) => member.effectiveWeight ?? 0);
  const estimated = roster.members.filter((member) => member.effectiveWeightStatus === "ESTIMATED").length;
  const anchors = roster.members.length - estimated;
  if (weights.length !== ROSTER_SIZE || weights.some((weight) => weight <= 0)) return null;
  if (estimated > 0 && anchors < candidate.sampleQualityPolicy.minimumDirectWeightAnchors) return null;
  const counts: Record<string, number> = Object.fromEntries(candidate.bucketRegistry.map((bucket) => [bucket.id, 0]));
  for (const weight of weights) {
    const source = COMPO_WAR_WEIGHT_BANDS.find((range) => weight >= range.minInclusive && weight <= range.maxInclusive);
    const bucket = candidate.bucketRegistry.find((entry) => source && entry.sourceBuckets.includes(source.bucket));
    if (!bucket) return null;
    counts[bucket.id] = counts[bucket.id]! + 1;
  }
  const band = findBand(weights.reduce((sum, weight) => sum + weight, 0), candidate.bandDefinitions);
  return band ? { clanTag: roster.clanTag, bandKey: keyOf(band), counts } : null;
}

/** Purpose: average bucket counts and round to 50 slots by largest remainder, ties in bucket order. */
function targetsFor(rosters: readonly CountedRoster[], bucketIds: readonly string[]): Record<string, number> {
  const totals = bucketIds.map((id) => rosters.reduce((sum, roster) => sum + roster.counts[id]!, 0));
  // Integer arithmetic avoids floating-point differences when two remainders are equal.
  const targets = totals.map((total) => Math.floor(total / rosters.length));
  let open = ROSTER_SIZE - targets.reduce((sum, value) => sum + value, 0);
  const byRemainder = totals
    .map((total, index) => ({ index, remainder: total % rosters.length }))
    .sort((left, right) => right.remainder - left.remainder || left.index - right.index);
  for (const entry of byRemainder) {
    if (open <= 0) break;
    targets[entry.index] = targets[entry.index]! + 1;
    open -= 1;
  }
  return Object.fromEntries(bucketIds.map((id, index) => [id, targets[index]!]));
}

/** Purpose: check every candidate target against a separate recalculation from the selected rosters. */
function recalculate(
  candidate: NativeReferenceCandidateArtifact,
  counted: readonly CountedRoster[],
): NativeReferenceAccuracyReport["independentRecalculation"] {
  if (candidate.observationAggregation && candidate.observationAggregation.coverageStatus !== "VERIFIED") {
    return { status: "NOT_APPLICABLE", comparedBandCount: 0, mismatchedBands: [] };
  }
  const bucketIds = candidate.bucketRegistry.map((bucket) => bucket.id);
  const mismatched: string[] = [];
  let compared = 0;
  for (const diagnostic of candidate.diagnostics) {
    const rows = counted.filter((roster) => roster.bandKey === keyOf(diagnostic.band));
    const supported = rows.length >= candidate.sampleThreshold;
    if (!supported && diagnostic.status !== "SUPPORTED") continue;
    compared += 1;
    const expected = supported ? targetsFor(rows, bucketIds) : null;
    const matches =
      diagnostic.status === "SUPPORTED" &&
      expected !== null &&
      rows.length === diagnostic.distinctQualifyingClanCount &&
      diagnostic.normalizedTargets.every((target) => target.targetCount === expected[target.bucketId]);
    if (!matches) mismatched.push(keyOf(diagnostic.band));
  }
  return {
    status: compared === 0 ? "NOT_APPLICABLE" : mismatched.length === 0 ? "MATCH" : "MISMATCH",
    comparedBandCount: compared,
    mismatchedBands: mismatched,
  };
}

/** Purpose: measure how far each supported band moves when built from random halves of its clans. */
function halfSampleStability(
  candidate: NativeReferenceCandidateArtifact,
  counted: readonly CountedRoster[],
): NativeReferenceAccuracyReport["halfSampleStability"] {
  const bucketIds = candidate.bucketRegistry.map((bucket) => bucket.id);
  const bands = candidate.diagnostics
    .filter((diagnostic) => diagnostic.status === "SUPPORTED")
    .map((diagnostic) => {
      const key = keyOf(diagnostic.band);
      const rows = counted.filter((roster) => roster.bandKey === key).sort((left, right) => left.clanTag.localeCompare(right.clanTag));
      const full = targetsFor(rows, bucketIds);
      const random = seededRandom(`${candidate.sourceEvidenceFingerprint}:${key}`);
      const moved = Array.from({ length: NATIVE_REFERENCE_HALF_SAMPLE_TRIALS }, () =>
        countMovedAccounts(full, targetsFor(sample(rows, Math.ceil(rows.length / 2), random), bucketIds)),
      );
      return {
        band: diagnostic.band,
        clanCount: rows.length,
        thin: rows.length < NATIVE_REFERENCE_THIN_BAND_CLAN_COUNT,
        meanMovedAccounts: moved.reduce((sum, value) => sum + value, 0) / moved.length,
        maxMovedAccounts: Math.max(...moved),
      };
    });
  return { trialsPerBand: NATIVE_REFERENCE_HALF_SAMPLE_TRIALS, bands };
}

/** Purpose: hide reported weights, rebuild them with the shared rule and compare totals and bands. */
function estimationBaseline(
  candidate: NativeReferenceCandidateArtifact,
  rosters: readonly NativeReferenceSourceRoster[],
): NativeReferenceAccuracyReport["estimationBaseline"] {
  const complete = rosters
    .filter((roster) => roster.members.length === ROSTER_SIZE && roster.members.every((member) => member.effectiveWeightStatus === "RAW"))
    .sort((left, right) => left.clanTag.localeCompare(right.clanTag));
  const scenarios = NATIVE_REFERENCE_HIDDEN_WEIGHT_COUNTS.map((hiddenWeightCount) => {
    let trials = 0;
    let totalError = 0;
    let correctBand = 0;
    for (const roster of complete) {
      const members = [...roster.members].sort((left, right) => (left.position ?? 0) - (right.position ?? 0));
      const actual = members.reduce((sum, member) => sum + (member.rawWeight ?? 0), 0);
      const actualBand = findBand(actual, candidate.bandDefinitions);
      const random = seededRandom(`${candidate.sourceEvidenceFingerprint}:${roster.clanTag}:${hiddenWeightCount}`);
      for (let trial = 0; trial < HIDE_TRIALS_PER_ROSTER; trial += 1) {
        const hidden = new Set(sample(members.map((_, index) => index), hiddenWeightCount, random));
        const rebuilt = resolveFwaWeightRows(
          members.map((member, index) => ({ rawWeight: hidden.has(index) ? null : member.rawWeight })),
        ).reduce((sum, member) => sum + (member.effectiveWeight ?? 0), 0);
        const rebuiltBand = findBand(rebuilt, candidate.bandDefinitions);
        trials += 1;
        totalError += Math.abs(rebuilt - actual);
        if (actualBand && rebuiltBand && keyOf(actualBand) === keyOf(rebuiltBand)) correctBand += 1;
      }
    }
    return {
      hiddenWeightCount,
      trialCount: trials,
      meanAbsoluteTotalWeightError: trials > 0 ? totalError / trials : null,
      correctBandRate: trials > 0 ? correctBand / trials : null,
    };
  });
  return { completeRosterCount: complete.length, scenarios };
}

/** Purpose: bundle the three reference accuracy checks over one candidate and its selected rosters. */
export function buildNativeReferenceAccuracyReport(
  candidate: NativeReferenceCandidateArtifact,
  rosters: readonly NativeReferenceSourceRoster[],
): NativeReferenceAccuracyReport {
  const counted = rosters.flatMap((roster) => countRoster(roster, candidate) ?? []);
  return {
    independentRecalculation: recalculate(candidate, counted),
    halfSampleStability: halfSampleStability(candidate, counted),
    estimationBaseline: estimationBaseline(candidate, rosters),
  };
}
