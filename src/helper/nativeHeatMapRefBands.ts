/**
 * Purpose: pure total-weight band layout and sparse-band estimation rules for the native HeatMapRef candidate.
 *
 * Bands are fixed-width intervals aligned to multiples of the width: band k covers (k*W, (k+1)*W], with the
 * first band starting at 0. The boundaries therefore depend only on the width, never on the evidence, so they are
 * identical across rebuilds and legacy seed boundaries on a 100k multiple (for example 7,200,001-7,300,000) coincide
 * with the dynamic layout. The layout is extended automatically between the lowest and highest independently
 * supportable roster totals and never past them, so unsupported tails are not fabricated.
 */

export const NATIVE_REFERENCE_BAND_LAYOUT_POLICY_VERSION = "fixed-width-aligned-v1";
/** Initial baseline owner-directed in #2296; not a rigid constant of the design (the width is recorded per artifact). */
export const NATIVE_REFERENCE_BAND_WIDTH_WEIGHT = 100_000;
/** Safety bound on a derived layout so one malformed total can never create an unbounded band list. */
export const NATIVE_REFERENCE_MAX_BAND_COUNT = 1_000;
export const NATIVE_REFERENCE_SPARSE_ESTIMATE_METHOD = "adjacent-band-interpolation-v1";
export const NATIVE_REFERENCE_ESTIMATE_REASON_CODE = "estimated_adjacent_band_interpolation";

export type NativeReferenceBandLayoutPolicy = {
  policyVersion: string;
  widthWeight: number;
};

export type NativeReferenceWeightBand = {
  weightMinInclusive: number;
  weightMaxInclusive: number;
};

export const DEFAULT_NATIVE_REFERENCE_BAND_LAYOUT_POLICY: NativeReferenceBandLayoutPolicy = {
  policyVersion: NATIVE_REFERENCE_BAND_LAYOUT_POLICY_VERSION,
  widthWeight: NATIVE_REFERENCE_BAND_WIDTH_WEIGHT,
};

function validWidth(width: unknown): width is number {
  return typeof width === "number" && Number.isSafeInteger(width) && width > 0;
}

/** Zero-based index of the aligned band that holds a total weight; null for an invalid total. */
export function bandIndexForTotalWeight(total: number, widthWeight: number): number | null {
  if (!Number.isSafeInteger(total) || total < 0 || !validWidth(widthWeight)) return null;
  return total <= widthWeight ? 0 : Math.ceil(total / widthWeight) - 1;
}

export function bandForIndex(index: number, widthWeight: number): NativeReferenceWeightBand {
  return {
    weightMinInclusive: index === 0 ? 0 : index * widthWeight + 1,
    weightMaxInclusive: (index + 1) * widthWeight,
  };
}

/**
 * Derive the contiguous aligned layout covering the given totals. Interior bands without evidence are kept (they
 * remain UNKNOWN downstream); nothing outside the observed range is added. No totals yields the first band only,
 * which stays UNKNOWN with no source and can never be published.
 */
export function deriveAlignedBandLayout(
  totals: readonly number[],
  policy: NativeReferenceBandLayoutPolicy = DEFAULT_NATIVE_REFERENCE_BAND_LAYOUT_POLICY,
): NativeReferenceWeightBand[] {
  const indexes = totals
    .map((total) => bandIndexForTotalWeight(total, policy.widthWeight))
    .filter((index): index is number => index !== null);
  const first = indexes.length > 0 ? Math.min(...indexes) : 0;
  const last = indexes.length > 0 ? Math.max(...indexes) : 0;
  if (last - first + 1 > NATIVE_REFERENCE_MAX_BAND_COUNT) {
    throw new Error(`derived band layout would exceed ${NATIVE_REFERENCE_MAX_BAND_COUNT} bands`);
  }
  const bands: NativeReferenceWeightBand[] = [];
  for (let index = first; index <= last; index += 1) bands.push(bandForIndex(index, policy.widthWeight));
  return bands;
}

/** Null when the bands are exactly a contiguous run of aligned bands for the policy; otherwise the reason. */
export function validateAlignedBandLayout(
  bands: readonly NativeReferenceWeightBand[],
  policy: unknown,
): string | null {
  if (
    !policy ||
    typeof policy !== "object" ||
    (policy as NativeReferenceBandLayoutPolicy).policyVersion !== NATIVE_REFERENCE_BAND_LAYOUT_POLICY_VERSION ||
    !validWidth((policy as NativeReferenceBandLayoutPolicy).widthWeight)
  ) return "band layout policy is missing or unsupported";
  const width = (policy as NativeReferenceBandLayoutPolicy).widthWeight;
  if (bands.length === 0 || bands.length > NATIVE_REFERENCE_MAX_BAND_COUNT) return "band layout size is out of bounds";
  const firstIndex = bandIndexForTotalWeight(bands[0]!.weightMaxInclusive, width);
  if (firstIndex === null) return "band layout boundary is invalid";
  for (let offset = 0; offset < bands.length; offset += 1) {
    const expected = bandForIndex(firstIndex + offset, width);
    if (
      bands[offset]!.weightMinInclusive !== expected.weightMinInclusive ||
      bands[offset]!.weightMaxInclusive !== expected.weightMaxInclusive
    ) return "bands are not contiguous, aligned fixed-width intervals";
  }
  return null;
}

export type DirectBandEvidence = {
  /** True only when the band itself meets the direct support rule. */
  supported: boolean;
  /** Direct support failure code; only an absent or insufficient source may be estimated. */
  reasonCode: string;
  averages: Readonly<Record<string, number>>;
};

/**
 * A band is estimable only when its direct evidence is absent or insufficient and the bands immediately above and
 * below are both directly supported (interior only). Wider gaps, tails and invalid evidence stay UNKNOWN.
 */
export function isEstimableBand(bands: readonly DirectBandEvidence[], index: number): boolean {
  const band = bands[index];
  const lower = bands[index - 1];
  const upper = bands[index + 1];
  return Boolean(
    band &&
    !band.supported &&
    (band.reasonCode === "no_source" || band.reasonCode === "insufficient_source") &&
    lower?.supported &&
    upper?.supported,
  );
}

/** Equal-width adjacent bands put the band midway, so linear interpolation is the mean of the neighbours' averages. */
export function interpolateAdjacentAverages(
  lower: Readonly<Record<string, number>>,
  upper: Readonly<Record<string, number>>,
  bucketIds: readonly string[],
): Record<string, number> {
  return Object.fromEntries(bucketIds.map((id) => [id, ((lower[id] ?? 0) + (upper[id] ?? 0)) / 2]));
}

const NORMALIZATION_EPSILON = 1e-9;

/**
 * Deterministic largest-remainder rounding to an exact integer total. Averages are snapped to 1e-9 first so
 * floating-point noise cannot decide an exact tie or floor a mathematically whole value down; remaining ties go to
 * the earlier registry position.
 */
export function normalizeAveragesToTotal(input: {
  averages: Readonly<Record<string, number>>;
  bucketIds: readonly string[];
  targetTotal: number;
}): { counts: Record<string, number>; invalidReason: string | null } {
  const raw = input.bucketIds.map((id) => input.averages[id]);
  if (
    raw.some((value) => typeof value !== "number" || !Number.isFinite(value) || value < 0) ||
    Math.abs(raw.reduce((sum, value) => sum + (value as number), 0) - input.targetTotal) > 1e-8
  ) {
    return { counts: {}, invalidReason: "source bucket counts are incomplete or malformed" };
  }
  const values = (raw as number[]).map((value) => Math.round(value / NORMALIZATION_EPSILON) * NORMALIZATION_EPSILON);
  const floors = values.map((value) => Math.floor(value + NORMALIZATION_EPSILON / 2));
  let remainder = input.targetTotal - floors.reduce((sum, value) => sum + value, 0);
  const order = input.bucketIds
    .map((id, index) => ({ id, index, fraction: Math.round((values[index]! - floors[index]!) / NORMALIZATION_EPSILON) }))
    .sort((left, right) => right.fraction - left.fraction || left.index - right.index);
  const counts = Object.fromEntries(input.bucketIds.map((id, index) => [id, floors[index]!])) as Record<string, number>;
  if (remainder < 0 || remainder > order.length) {
    return { counts: {}, invalidReason: "source bucket counts could not be normalized" };
  }
  for (const entry of order) {
    if (remainder <= 0) break;
    counts[entry.id] += 1;
    remainder -= 1;
  }
  if (remainder !== 0 || Object.values(counts).some((count) => count < 0 || !Number.isInteger(count))) {
    return { counts: {}, invalidReason: "source bucket counts could not be normalized" };
  }
  return { counts, invalidReason: null };
}
