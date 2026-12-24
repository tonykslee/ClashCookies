import type { CompoReferenceRoster } from "./compoRosterScoring";
import { normalizeFwaTagBare } from "../services/fwa-feeds/normalize";

export type PartialRosterWeightHypotheses = Readonly<{
  low: readonly number[];
  middle: readonly number[];
  high: readonly number[];
  plausibleWeightRange: Readonly<{ min: number; max: number }>;
}>;

/** Match known weights to nearby complete rosters, then estimate only anonymous unmatched positions. */
export function estimatePartialRosterWeights(
  knownWeights: readonly number[],
  missingCount: number,
  referenceRosters: readonly CompoReferenceRoster[],
  excludeClanTag = "",
): PartialRosterWeightHypotheses | null {
  if (!Number.isInteger(missingCount) || missingCount < 1 || missingCount > 3) return null;
  const known = [...knownWeights].sort((left, right) => right - left);
  const unmatched = (reference: readonly number[]) => {
    const rows = known.length;
    const cols = reference.length;
    const cost = Array.from({ length: rows + 1 }, () => new Float64Array(cols + 1).fill(Number.POSITIVE_INFINITY));
    const matched = Array.from({ length: rows + 1 }, () => new Uint8Array(cols + 1));
    cost[0]!.fill(0);
    for (let row = 1; row <= rows; row += 1) {
      for (let col = 1; col <= cols; col += 1) {
        const skip = cost[row]![col - 1]!;
        const take = cost[row - 1]![col - 1]! + Math.abs(known[row - 1]! - reference[col - 1]!);
        if (take < skip) { cost[row]![col] = take; matched[row]![col] = 1; }
        else cost[row]![col] = skip;
      }
    }
    const selected = new Set<number>();
    let row = rows;
    let col = cols;
    while (row > 0 && col > 0) {
      if (matched[row]![col]) { selected.add(col - 1); row -= 1; }
      col -= 1;
    }
    return {
      distance: cost[rows]![cols]! / Math.max(1, rows),
      weights: reference.filter((_, index) => !selected.has(index)).sort((left, right) => right - left),
    };
  };
  const neighbors = referenceRosters
    .filter((roster) => normalizeFwaTagBare(roster.clanTag) !== normalizeFwaTagBare(excludeClanTag))
    .map((roster) => ({ ...unmatched([...roster.weights].sort((left, right) => right - left)), clanTag: roster.clanTag }))
    .filter((entry) => entry.weights.length === missingCount)
    .sort((left, right) => left.distance - right.distance || left.clanTag.localeCompare(right.clanTag))
    .slice(0, 5);
  if (neighbors.length < 5) return null;
  const quantile = (values: number[], p: number) => values[Math.floor((values.length - 1) * p)]!;
  const bySlot = Array.from({ length: missingCount }, (_, index) => neighbors.map((entry) => entry.weights[index]!).sort((left, right) => left - right));
  const values = bySlot.flat();
  return {
    low: bySlot.map((slot) => quantile(slot, 0.1)),
    middle: bySlot.map((slot) => quantile(slot, 0.5)),
    high: bySlot.map((slot) => quantile(slot, 0.9)),
    plausibleWeightRange: { min: Math.min(...values), max: Math.max(...values) },
  };
}
