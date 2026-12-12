import {
  ACTIVE_COMPO_WEIGHT_SCHEME,
  classifyCompoWeight,
  getSchemeDisplayGroup,
} from "./compoWeightScheme";

/** Legacy-typed vocabulary of the v1 scheme; scheme-driven code uses string bucket ids instead. */
export type CompoWarWeightBucket =
  | "TH19"
  | "TH18"
  | "TH17"
  | "TH16"
  | "TH15"
  | "TH14"
  | "TH13"
  | "TH12"
  | "TH11"
  | "TH10"
  | "TH9"
  | "TH8_OR_LOWER";

export type CompoWarDisplayBucket =
  | "TH19"
  | "TH18"
  | "TH17"
  | "TH16"
  | "TH15"
  | "TH14"
  | "<=TH13";

export type CompoWarWeightBand = {
  bucket: CompoWarWeightBucket;
  minInclusive: number;
  maxInclusive: number;
};

/**
 * Purpose: ordered weight bands shared by ACTUAL, WAR, placement, and filler flows. Derived from the
 * authoritative active weight scheme (compoWeightScheme.ts); edit the scheme, not this list.
 */
export const COMPO_WAR_WEIGHT_BANDS: readonly CompoWarWeightBand[] = ACTIVE_COMPO_WEIGHT_SCHEME.bands.map(
  (band) => ({
    bucket: band.bucket as CompoWarWeightBucket,
    minInclusive: band.minInclusive,
    maxInclusive: band.maxInclusive,
  }),
);

/** Purpose: classify one persisted effective roster weight into the WAR compo bucket ranges used for sheet parity. */
export function getCompoWarWeightBucket(
  effectiveWeight: number | null,
): CompoWarWeightBucket | null {
  return classifyCompoWeight(ACTIVE_COMPO_WEIGHT_SCHEME, effectiveWeight) as CompoWarWeightBucket | null;
}

/** Purpose: collapse one granular WAR compo weight bucket into the stable display columns used by `/compo`. */
export function collapseCompoWarWeightBucketForDisplay(
  bucket: CompoWarWeightBucket,
): CompoWarDisplayBucket {
  return (getSchemeDisplayGroup(ACTIVE_COMPO_WEIGHT_SCHEME, bucket) ?? bucket) as CompoWarDisplayBucket;
}

/** Purpose: map one raw input or effective weight into the stable `/compo place` display bucket set. */
export function getCompoWarDisplayBucket(
  weight: number | null,
): CompoWarDisplayBucket | null {
  const granular = getCompoWarWeightBucket(weight);
  return granular ? collapseCompoWarWeightBucketForDisplay(granular) : null;
}
