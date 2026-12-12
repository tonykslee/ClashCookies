import type { FwaTrackedClanWarRosterMemberCurrent } from "@prisma/client";
import { ACTIVE_COMPO_WEIGHT_SCHEME, deriveSchemeDisplayColumns } from "./compoWeightScheme";
import {
  type CompoWarDisplayBucket,
  type CompoWarWeightBucket,
  collapseCompoWarWeightBucketForDisplay,
  getCompoWarWeightBucket,
} from "./compoWarWeightBuckets";

export type CompoWarBucketCounts = Record<Exclude<CompoWarWeightBucket, "TH19">, number> & {
  TH19?: number;
};
export type CompoWarDisplayBucketCounts = Record<Exclude<CompoWarDisplayBucket, "TH19">, number> & {
  TH19?: number;
};

/** Zeroed counts derived from the active weight scheme; optional display groups appear only once observed. */
function buildEmptyCounts(): Record<string, number> {
  const optional = new Set(ACTIVE_COMPO_WEIGHT_SCHEME.optionalDisplayGroupIds);
  return Object.fromEntries(
    ACTIVE_COMPO_WEIGHT_SCHEME.bands
      .filter((band) => !optional.has(band.displayGroupId))
      .map((band) => [band.bucket, 0]),
  );
}

export const EMPTY_COMPO_WAR_BUCKET_COUNTS = buildEmptyCounts() as CompoWarBucketCounts;

export const EMPTY_COMPO_WAR_DISPLAY_BUCKET_COUNTS = Object.fromEntries(
  deriveSchemeDisplayColumns(ACTIVE_COMPO_WEIGHT_SCHEME)
    .filter((column) => !column.optional)
    .map((column) => [column.id, 0]),
) as CompoWarDisplayBucketCounts;

/** Purpose: count granular WAR compo buckets from persisted effective member weights. */
export function buildCompoWarBucketCounts(
  members: readonly Pick<FwaTrackedClanWarRosterMemberCurrent, "effectiveWeight">[],
): CompoWarBucketCounts | null {
  const counts: CompoWarBucketCounts = { ...EMPTY_COMPO_WAR_BUCKET_COUNTS };
  for (const member of members) {
    const bucket = getCompoWarWeightBucket(member.effectiveWeight);
    if (!bucket) return null;
    counts[bucket] = (counts[bucket] ?? 0) + 1;
  }
  return counts;
}

/** Purpose: collapse granular WAR compo buckets into the stable external display bucket set. */
export function collapseCompoWarBucketCountsForDisplay(
  counts: CompoWarBucketCounts,
): CompoWarDisplayBucketCounts {
  const collapsed: CompoWarDisplayBucketCounts = {
    ...EMPTY_COMPO_WAR_DISPLAY_BUCKET_COUNTS,
  };
  for (const [bucket, count] of Object.entries(counts) as Array<
    [CompoWarWeightBucket, number]
  >) {
    const displayBucket = collapseCompoWarWeightBucketForDisplay(bucket);
    collapsed[displayBucket] = (collapsed[displayBucket] ?? 0) + count;
  }
  return collapsed;
}
