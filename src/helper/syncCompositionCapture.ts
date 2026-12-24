import { formatFwaLineupSimilarity, readCapturedFwaLineupSimilarity, type FwaLineupSimilarity } from "./fwaLineupSimilarity";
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
  /** Versioned retrospective score from the sync-time ACTUAL readiness projection. */
  fwaLineupSimilarity?: FwaLineupSimilarity | null;
  retrospectiveReadiness?: {
    algorithmVersion: "compo-actual:readiness:v1";
    deviationScore: number | null;
  };
};

export const SYNC_RETROSPECTIVE_READINESS_ALGORITHM_VERSION = "compo-actual:readiness:v1" as const;

/** Purpose: freeze the observed /compo composition of one clan at the sync boundary. */
export function serializeSyncCompositionCapture(
  clan: CompoActualStateClanContext,
  retrospectiveDeviationScore?: number | null,
  fwaLineupSimilarity?: FwaLineupSimilarity | null,
): string {
  const capture: SyncCompositionCapture = {
    buckets: collapseCompoWarBucketCountsForDisplay(clan.base.bucketCounts) as Record<string, number>,
    weightTotal: clan.base.resolvedTotalWeight,
    weightedMemberCount: clan.members.filter(
      (member) => member.resolvedWeight !== null && Boolean(member.resolvedBucket),
    ).length,
    memberCount: clan.members.length,
    rosterComplete: clan.base.rosterCoverage === "complete",
    ...(fwaLineupSimilarity === undefined ? {} : { fwaLineupSimilarity }),
    ...(retrospectiveDeviationScore === undefined ? {} : {
      retrospectiveReadiness: {
        algorithmVersion: SYNC_RETROSPECTIVE_READINESS_ALGORITHM_VERSION,
        deviationScore: typeof retrospectiveDeviationScore === "number" && Number.isFinite(retrospectiveDeviationScore)
          ? retrospectiveDeviationScore
          : null,
      },
    }),
  };
  return JSON.stringify(capture);
}

/** Purpose: return versioned captured retrospective evidence without interpreting legacy reward fields. */
export function readCapturedRetrospectiveReadiness(value: unknown):
  | { status: "captured"; deviationScore: number | null }
  | { status: "legacy" }
  | { status: "malformed" } {
  if (typeof value !== "string" || !value) return { status: "legacy" };
  let parsed: any;
  try {
    parsed = JSON.parse(value);
  } catch {
    return { status: "malformed" };
  }
  if (!parsed || typeof parsed !== "object" || !Object.hasOwn(parsed, "retrospectiveReadiness")) {
    return { status: "legacy" };
  }
  const evidence = parsed.retrospectiveReadiness;
  if (
    !evidence ||
    evidence.algorithmVersion !== SYNC_RETROSPECTIVE_READINESS_ALGORITHM_VERSION ||
    !(evidence.deviationScore === null || (typeof evidence.deviationScore === "number" && Number.isFinite(evidence.deviationScore)))
  ) return { status: "malformed" };
  return { status: "captured", deviationScore: evidence.deviationScore };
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

/** Purpose: render captured composition and the captured FWA lineup similarity without reading current weights. */
export function formatSyncCompositionRows(input: {
  compositionCapture: unknown;
  deviationScore: number | null;
  projectionComplete: boolean;
}): string[] {
  const capturedSimilarity = readCapturedFwaLineupSimilarity(input.compositionCapture);
  const similarity = `Similar FWA lineups: ${formatFwaLineupSimilarity(capturedSimilarity)}`;
  const capture = parseSyncCompositionCapture(input.compositionCapture);
  const estimateNote = capturedSimilarity?.estimated
    ? ["~ is a conditional estimate from five nearby reference rosters; no weight is assigned to a player."]
    : [];
  if (!capture) return ["Composition and weight were not captured for this sync.", similarity, ...estimateNote];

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
    similarity,
    ...estimateNote,
    ...(capture.rosterComplete ? [] : ["The roster observation at sync was stale or incomplete."]),
  ];
}
