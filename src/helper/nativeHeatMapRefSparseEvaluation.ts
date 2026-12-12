/**
 * Purpose: bounded, deterministic held-out comparison of sparse-band estimators for the native HeatMapRef.
 *
 * Each sufficiently sampled band whose neighbours are both directly supported is treated as if it were sparse:
 * `k` of its rosters are drawn as the "own sparse sample" and the remaining rosters are the held-out truth.
 * Three estimators are scored against that same truth: the direct mean of the k own rosters, the neighbours' rosters
 * pooled, and linear interpolation of the neighbours' means (the shipped method). Error is half the L1 distance
 * between bucket-count vectors, i.e. how many of the 50 accounts sit in the wrong bucket.
 *
 * The result describes only the evidence it is given. It is not production validation unless fed production rosters.
 */

import { normalizeAveragesToTotal } from "./nativeHeatMapRefBands";

export type SparseEvaluationRoster = {
  bandIndex: number;
  counts: Readonly<Record<string, number>>;
};

export type SparseEstimatorName = "direct" | "pooled" | "interpolated";

export type SparseEstimatorScore = {
  estimator: SparseEstimatorName;
  /** Own-sample size for the direct estimator; null for neighbour-only estimators. */
  sampleSize: number | null;
  trials: number;
  meanMisplaced: number;
  medianMisplaced: number;
  p90Misplaced: number;
  /** Same distance after both sides are rounded to integer targets that sum to 50. */
  meanMisplacedNormalized: number;
};

export type SparseEvaluationReport = {
  evaluatedBandCount: number;
  heldOutBands: readonly { bandIndex: number; rosterCount: number; lowerRosterCount: number; upperRosterCount: number }[];
  scores: readonly SparseEstimatorScore[];
  limitations: readonly string[];
};

const TARGET_TOTAL = 50;

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

function meanVector(rows: readonly SparseEvaluationRoster[], bucketIds: readonly string[]): Record<string, number> {
  return Object.fromEntries(bucketIds.map((id) => [id, rows.reduce((sum, row) => sum + (row.counts[id] ?? 0), 0) / rows.length]));
}

function misplaced(left: Readonly<Record<string, number>>, right: Readonly<Record<string, number>>, bucketIds: readonly string[]): number {
  return bucketIds.reduce((sum, id) => sum + Math.abs((left[id] ?? 0) - (right[id] ?? 0)), 0) / 2;
}

function normalized(averages: Readonly<Record<string, number>>, bucketIds: readonly string[]): Record<string, number> {
  return normalizeAveragesToTotal({ averages, bucketIds, targetTotal: TARGET_TOTAL }).counts;
}

function percentile(sorted: readonly number[], fraction: number): number {
  if (sorted.length === 0) return Number.NaN;
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(fraction * sorted.length) - 1))]!;
}

function score(
  estimator: SparseEstimatorName,
  sampleSize: number | null,
  errors: readonly number[],
  normalizedErrors: readonly number[],
): SparseEstimatorScore {
  const sorted = [...errors].sort((left, right) => left - right);
  const mean = (values: readonly number[]) => values.reduce((sum, value) => sum + value, 0) / Math.max(1, values.length);
  return {
    estimator,
    sampleSize,
    trials: errors.length,
    meanMisplaced: mean(errors),
    medianMisplaced: percentile(sorted, 0.5),
    p90Misplaced: percentile(sorted, 0.9),
    meanMisplacedNormalized: mean(normalizedErrors),
  };
}

export function evaluateSparseBandEstimators(input: {
  rosters: readonly SparseEvaluationRoster[];
  bucketIds: readonly string[];
  /** Direct support rule used for the neighbours (the candidate's sample threshold). */
  supportThreshold: number;
  /** A band is held out only with at least this many rosters, so truth keeps enough rosters after the k own ones are drawn. */
  minimumHeldOutRosters: number;
  sampleSizes?: readonly number[];
  repeats?: number;
  seed?: number;
}): SparseEvaluationReport {
  const sampleSizes = input.sampleSizes ?? [1, 2, 3, 4];
  const repeats = input.repeats ?? 200;
  const byBand = new Map<number, SparseEvaluationRoster[]>();
  for (const roster of input.rosters) {
    byBand.set(roster.bandIndex, [...(byBand.get(roster.bandIndex) ?? []), roster]);
  }
  const supported = (index: number) => (byBand.get(index)?.length ?? 0) >= input.supportThreshold;
  const heldOut = [...byBand.keys()]
    .sort((left, right) => left - right)
    .filter((index) =>
      (byBand.get(index)?.length ?? 0) >= Math.max(input.minimumHeldOutRosters, Math.max(...sampleSizes) + 1) &&
      supported(index - 1) &&
      supported(index + 1),
    );
  const limitations = [
    "Truth is the mean of the band's remaining rosters, itself a noisy estimate; absolute errors are therefore upper-bound-ish for the estimators and lower-bound-ish for real sparse bands.",
    "Only interior bands with both neighbours directly supported are evaluated, matching the shipped estimable condition; wider gaps are never estimated.",
    "Bands are held out one at a time; neighbour rosters are the real neighbours, so the result reflects local smoothness of the supplied population only.",
  ];
  if (heldOut.length === 0) {
    return { evaluatedBandCount: 0, heldOutBands: [], scores: [], limitations: [...limitations, "No band qualified for held-out evaluation."] };
  }
  const random = mulberry32(input.seed ?? 1);
  const errors: Record<string, { raw: number[]; norm: number[] }> = {};
  const record = (key: string, raw: number, norm: number) => {
    errors[key] ??= { raw: [], norm: [] };
    errors[key]!.raw.push(raw);
    errors[key]!.norm.push(norm);
  };
  for (const index of heldOut) {
    const band = byBand.get(index)!;
    const lower = byBand.get(index - 1)!;
    const upper = byBand.get(index + 1)!;
    const lowerMean = meanVector(lower, input.bucketIds);
    const upperMean = meanVector(upper, input.bucketIds);
    const interpolated = Object.fromEntries(input.bucketIds.map((id) => [id, (lowerMean[id]! + upperMean[id]!) / 2]));
    const pooled = meanVector([...lower, ...upper], input.bucketIds);
    for (const size of sampleSizes) {
      for (let repeat = 0; repeat < repeats; repeat += 1) {
        const pool = [...band];
        const own: SparseEvaluationRoster[] = [];
        for (let draw = 0; draw < size; draw += 1) {
          own.push(pool.splice(Math.floor(random() * pool.length), 1)[0]!);
        }
        const truth = meanVector(pool, input.bucketIds);
        const truthNormalized = normalized(truth, input.bucketIds);
        const direct = meanVector(own, input.bucketIds);
        record(`direct:${size}`, misplaced(direct, truth, input.bucketIds), misplaced(normalized(direct, input.bucketIds), truthNormalized, input.bucketIds));
        // Neighbour-only estimators do not depend on the draw; recording per draw keeps the truth comparison identical.
        record("pooled", misplaced(pooled, truth, input.bucketIds), misplaced(normalized(pooled, input.bucketIds), truthNormalized, input.bucketIds));
        record("interpolated", misplaced(interpolated, truth, input.bucketIds), misplaced(normalized(interpolated, input.bucketIds), truthNormalized, input.bucketIds));
      }
    }
  }
  const scores: SparseEstimatorScore[] = [];
  for (const size of sampleSizes) {
    const entry = errors[`direct:${size}`]!;
    scores.push(score("direct", size, entry.raw, entry.norm));
  }
  scores.push(score("pooled", null, errors.pooled!.raw, errors.pooled!.norm));
  scores.push(score("interpolated", null, errors.interpolated!.raw, errors.interpolated!.norm));
  return {
    evaluatedBandCount: heldOut.length,
    heldOutBands: heldOut.map((index) => ({
      bandIndex: index,
      rosterCount: byBand.get(index)!.length,
      lowerRosterCount: byBand.get(index - 1)!.length,
      upperRosterCount: byBand.get(index + 1)!.length,
    })),
    scores,
    limitations,
  };
}
