/**
 * Purpose: the weight-bucket table of `/compo advice`: the roster now, the roster once completed and the average
 * composition of the reference band holding its total (#2162). Pure and descriptive; scoring never reads it.
 */
import type { CompoReferenceBand } from "./compoRosterScoring";
import { classifyCompoWeight, deriveSchemeDisplayColumns, type CompoWeightScheme } from "./compoWeightScheme";

export type CompoComparisonRow = Readonly<{
  label: string;
  current: number;
  projected: number | null;
  /** Null when the band has no supported target for a bucket of this row. */
  reference: number | null;
  /** Projected (else current) minus reference; null whenever either side is unknown. */
  delta: number | null;
}>;

export function findCompoReferenceBand(
  bands: readonly CompoReferenceBand[],
  totalWeight: number | null,
): CompoReferenceBand | null {
  if (totalWeight === null) return null;
  return bands.find((band) => totalWeight >= band.weightMinInclusive && totalWeight <= band.weightMaxInclusive) ?? null;
}

export function buildCompoComparisonRows(input: {
  scheme: CompoWeightScheme;
  /** One entry per member; null is an unknown weight and is counted in no row. */
  current: readonly (number | null)[];
  projected: readonly number[] | null;
  band: CompoReferenceBand | null;
}): CompoComparisonRow[] {
  const bucketsOf = (weights: readonly (number | null)[]) =>
    weights.map((weight) => (weight === null ? null : classifyCompoWeight(input.scheme, weight)));
  const current = bucketsOf(input.current);
  const projected = input.projected === null ? null : bucketsOf(input.projected);
  // With a member in no row, the counts are only lower bounds, so no difference can be stated.
  const complete = input.projected !== null || current.every((bucket) => bucket !== null);

  return deriveSchemeDisplayColumns(input.scheme).flatMap((column) => {
    const count = (buckets: readonly (string | null)[]) =>
      buckets.filter((bucket) => bucket !== null && column.sourceBuckets.includes(bucket)).length;
    const targets = column.nativeBucketIds.map((id) => input.band?.targets[id]);
    const reference = targets.every((value): value is number => typeof value === "number")
      ? targets.reduce((total, value) => total + value, 0)
      : null;
    const row = {
      label: column.id,
      current: count(current),
      projected: projected === null ? null : count(projected),
      reference,
      delta: reference === null || !complete ? null : count(projected ?? current) - reference,
    };
    return column.optional && !row.current && !row.projected && !row.reference ? [] : [row];
  });
}
