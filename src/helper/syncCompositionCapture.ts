import type { CompoActualStateClanContext } from "../services/CompoActualStateService";
import { collapseCompoWarBucketCountsForDisplay } from "./compoWarBucketCounts";
import { ACTIVE_COMPO_WEIGHT_SCHEME, deriveSchemeDisplayColumns } from "./compoWeightScheme";

export type SyncCompositionCapture = {
  /** Display bucket id to observed member count; estimated fill slots are never included. */
  buckets: Record<string, number>;
  weightTotal: number;
  weightedMemberCount: number;
  memberCount: number;
  rosterComplete: boolean;
};

/** Purpose: freeze the observed /compo composition of one clan at the sync boundary. */
export function serializeSyncCompositionCapture(clan: CompoActualStateClanContext): string {
  const capture: SyncCompositionCapture = {
    buckets: collapseCompoWarBucketCountsForDisplay(clan.base.bucketCounts) as Record<string, number>,
    weightTotal: clan.base.resolvedTotalWeight,
    weightedMemberCount: clan.members.filter(
      (member) => member.resolvedWeight !== null && Boolean(member.resolvedBucket),
    ).length,
    memberCount: clan.members.length,
    rosterComplete: clan.base.rosterCoverage === "complete",
  };
  return JSON.stringify(capture);
}

function isCount(value: unknown): value is number {
  return Number.isInteger(value) && (value as number) >= 0;
}

/** Purpose: read a stored capture, treating anything malformed as not captured. */
export function parseSyncCompositionCapture(value: unknown): SyncCompositionCapture | null {
  if (typeof value !== "string" || !value) return null;
  try {
    const parsed = JSON.parse(value) as SyncCompositionCapture;
    if (!parsed || typeof parsed.buckets !== "object" || parsed.buckets === null) return null;
    if (!Object.values(parsed.buckets).every(isCount)) return null;
    if (![parsed.weightTotal, parsed.weightedMemberCount, parsed.memberCount].every(isCount)) return null;
    if (parsed.weightedMemberCount > parsed.memberCount) return null;
    return parsed;
  } catch {
    return null;
  }
}

/** Purpose: render captured composition and the captured /compo deviation without reading current weights. */
export function formatSyncCompositionRows(input: {
  compositionCapture: unknown;
  deviationScore: number | null;
  projectionComplete: boolean;
}): string[] {
  const deviation = input.projectionComplete && input.deviationScore !== null
    ? `Deviation: ${input.deviationScore}`
    : "Deviation: unavailable (no complete reference comparison was captured)";
  const capture = parseSyncCompositionCapture(input.compositionCapture);
  if (!capture) return ["Composition and weight were not captured for this sync.", deviation];

  const buckets = deriveSchemeDisplayColumns(ACTIVE_COMPO_WEIGHT_SCHEME)
    .filter((column) => capture.buckets[column.id] !== undefined)
    .map((column) => `${column.id}: ${capture.buckets[column.id]}`)
    .join(" · ");
  const complete = capture.memberCount > 0 && capture.weightedMemberCount === capture.memberCount;
  const total = capture.weightTotal.toLocaleString("en-US");
  return [
    buckets,
    complete ? `Total weight: ${total}` : `Known weight subtotal: ${total}`,
    `Weight coverage: ${capture.weightedMemberCount}/${capture.memberCount} members`,
    deviation,
    ...(capture.rosterComplete ? [] : ["The roster observation at sync was stale or incomplete."]),
  ];
}
