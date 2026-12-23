/**
 * Purpose: pure lifecycle rules for scheduled native HeatMapRef regeneration (#2296 Phase 2B): mode, authoritative
 * sync cycle, durable claim transitions, population-shift holds and coverage summaries. No I/O lives here.
 */
import { createHash } from "node:crypto";
import { validateAlignedBandLayout, DEFAULT_NATIVE_REFERENCE_BAND_LAYOUT_POLICY } from "./nativeHeatMapRefBands";

export type NativeRegenMode = "disabled" | "evaluate_only" | "publish";

export const NATIVE_HEATMAPREF_REGEN_MODE_KEY = "native_heatmapref_regen_mode";
export const NATIVE_HEATMAPREF_REGEN_STATE_KEY = "native_heatmapref_regen_state";
export const NATIVE_HEATMAPREF_REGEN_ALERT_KEY = "native_heatmapref_regen_alert";
export const NATIVE_HEATMAPREF_REGEN_APPROVALS_KEY = "native_heatmapref_regen_approvals";

/** Anything other than an explicit known value is disabled. */
export function parseNativeRegenMode(raw: string | null | undefined): NativeRegenMode {
  const value = String(raw ?? "").trim();
  return value === "evaluate_only" || value === "publish" ? value : "disabled";
}

export const NATIVE_REGEN_MAX_ATTEMPTS = 3;
export const NATIVE_REGEN_RETRY_DELAYS_MS: readonly number[] = [5 * 60_000, 30 * 60_000];
export const NATIVE_REGEN_LEASE_MS = 15 * 60_000;
/** Retries keep the first cutoff, and publication rejects cutoffs older than 24h, so give up well before that. */
export const NATIVE_REGEN_RETRY_WINDOW_MS = 12 * 60 * 60_000;
/** An approved review keeps its cutoff, so it must finish before publication treats that cutoff as a replay (24h). */
export const NATIVE_REGEN_APPROVAL_WINDOW_MS = 23 * 60 * 60_000;
/**
 * Alerts are delivered only on fixed UTC boundaries this far apart, so delivery says no more than which half-day the
 * cycle was evaluated in. A single daily slot could land after the 23h approval window; this leaves about 11h.
 */
export const NATIVE_REGEN_ALERT_SLOT_MS = 12 * 60 * 60_000;
/** A full WarMembers sweep takes about 17.5h at default settings; older success means the clan was missed. Provisional. */
export const NATIVE_REGEN_FEED_MAX_AGE_MS = 36 * 60 * 60_000;
export const NATIVE_REGEN_MINIMUM_FRESH_FEED_SHARE = 0.9;
/** A war lasts 47 hours, so two real syncs cannot be closer than this; a closer newer post is a reschedule. */
export const NATIVE_REGEN_MIN_CYCLE_SPACING_SECONDS = 47 * 60 * 60;

export type NativeRegenSyncPostRow = {
  status: string;
  createdAt: Date;
  updatedAt: Date;
  syncEpochSeconds: number;
};

export type NativeRegenCycle = { syncEpochSeconds: number; cycleId: string };

/** Opaque identity: logs, request keys and operator output never carry the sync time itself. */
export function nativeRegenCycleId(syncEpochSeconds: number): string {
  return createHash("sha256").update(`native-heatmapref-cycle:${syncEpochSeconds}`).digest("hex").slice(0, 16);
}

/**
 * Newest non-superseded cycle whose evaluation is due, from the authoritative guild's persisted root sync posts
 * (any order; deleted posts excluded by the caller). Older missed cycles are never back-filled.
 */
export function selectDueNativeRegenCycle(
  rows: readonly NativeRegenSyncPostRow[],
  input: { now: Date; delayMs: number },
): NativeRegenCycle | null {
  const newestFirst = [...rows].sort((left, right) => right.createdAt.getTime() - left.createdAt.getTime());
  const kept: number[] = [];
  for (const row of newestFirst) {
    const epoch = row.syncEpochSeconds;
    if (!Number.isSafeInteger(epoch) || epoch <= 0) continue;
    // Replaced before its sync time: that sync never happened.
    if (row.status === "REPLACED" && row.updatedAt.getTime() < epoch * 1000) continue;
    if (kept.some((newer) => newer - epoch < NATIVE_REGEN_MIN_CYCLE_SPACING_SECONDS)) continue;
    kept.push(epoch);
  }
  const due = kept.filter((epoch) => epoch * 1000 + input.delayMs <= input.now.getTime());
  if (due.length === 0) return null;
  const syncEpochSeconds = Math.max(...due);
  return { syncEpochSeconds, cycleId: nativeRegenCycleId(syncEpochSeconds) };
}

export type NativeRegenStatus =
  | "running"
  | "retry"
  | "approved"
  | "refresh"
  | "published"
  | "evaluated"
  | "held"
  | "rejected"
  | "failed";

const STATUSES: ReadonlySet<string> = new Set(["running", "retry", "approved", "refresh", "published", "evaluated", "held", "rejected", "failed"]);

/** Everything an owner approves. A change to any of it needs a new review. */
export type NativeRegenReview = {
  candidateFingerprint: string;
  cutoffIso: string;
  expectedGenerationId: string | null;
  expectedFenceToken: string;
  gatePolicyVersion: string;
  catalogSyncedAtIso: string | null;
  reasonCodes: string[];
};

export function nativeRegenReviewId(review: NativeRegenReview): string {
  return createHash("sha256")
    .update(JSON.stringify([
      review.candidateFingerprint,
      review.cutoffIso,
      review.expectedGenerationId,
      review.expectedFenceToken,
      review.gatePolicyVersion,
      review.catalogSyncedAtIso,
      [...review.reasonCodes].sort(),
    ]))
    .digest("hex")
    .slice(0, 16);
}

export type NativeRegenApproval = { reviewId: string; actorDiscordUserId: string | null; approvedAtIso: string };

export type NativeRegenState = {
  version: 1;
  syncEpochSeconds: number;
  cycleId: string;
  status: NativeRegenStatus;
  cutoffIso: string;
  expectedGenerationId: string | null;
  expectedFenceToken: string;
  attempts: number;
  claimToken: string | null;
  leaseExpiresAtIso: string | null;
  nextAttemptAtIso: string | null;
  reasonCodes: string[];
  /** Evidence behind the current hold, or behind the approval being acted on. */
  review: NativeRegenReview | null;
  approval: NativeRegenApproval | null;
  /** Consecutive cycles held per reason code; drives escalation without relying on identical content. */
  holdStreaks: Record<string, number>;
  /** Outcomes of this cycle already queued for Discord; each is announced once. */
  alerted?: NativeRegenStatus[];
};

export function parseNativeRegenState(raw: string | null | undefined): NativeRegenState | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as NativeRegenState;
    return value && value.version === 1 && Number.isSafeInteger(value.syncEpochSeconds) && STATUSES.has(value.status) &&
      Array.isArray(value.reasonCodes)
      ? value
      : null;
  } catch {
    return null;
  }
}

export type NativeRegenClaimDecision =
  | { kind: "claim"; state: NativeRegenState }
  | { kind: "exhausted"; state: NativeRegenState }
  | { kind: "skip"; reason: string };

export function nativeRegenAttemptWindowMs(state: Pick<NativeRegenState, "approval">): number {
  return state.approval ? NATIVE_REGEN_APPROVAL_WINDOW_MS : NATIVE_REGEN_RETRY_WINDOW_MS;
}

/** Decide, from durable state alone, whether this tick may evaluate the cycle. */
export function decideNativeRegenClaim(input: {
  state: NativeRegenState | null;
  cycle: NativeRegenCycle;
  now: Date;
  claimToken: string;
  head: { generationId: string | null; fenceToken: bigint };
}): NativeRegenClaimDecision {
  const { state, cycle, now } = input;
  const nowMs = now.getTime();
  const fresh: NativeRegenState = {
    version: 1,
    syncEpochSeconds: cycle.syncEpochSeconds,
    cycleId: cycle.cycleId,
    status: "running",
    cutoffIso: now.toISOString(),
    expectedGenerationId: input.head.generationId,
    expectedFenceToken: input.head.fenceToken.toString(),
    attempts: 1,
    claimToken: input.claimToken,
    leaseExpiresAtIso: new Date(nowMs + NATIVE_REGEN_LEASE_MS).toISOString(),
    nextAttemptAtIso: null,
    reasonCodes: [],
    review: null,
    approval: null,
    holdStreaks: state?.holdStreaks ?? {},
    alerted: state?.cycleId === cycle.cycleId ? state.alerted : undefined,
  };
  if (!state || cycle.syncEpochSeconds > state.syncEpochSeconds) return { kind: "claim", state: fresh };
  // Monotonic: a deleted or re-ordered post can never re-open an older cycle.
  if (cycle.syncEpochSeconds < state.syncEpochSeconds) return { kind: "skip", reason: "superseded_cycle" };
  if (state.status === "refresh") return { kind: "claim", state: fresh };
  if (state.status === "approved") {
    const review = state.review;
    // An approval that can no longer be published is dropped: fresh evidence must be reviewed again.
    if (!review || !state.approval || nowMs - Date.parse(review.cutoffIso) > NATIVE_REGEN_APPROVAL_WINDOW_MS) return { kind: "claim", state: fresh };
    return {
      kind: "claim",
      state: {
        ...fresh,
        cutoffIso: review.cutoffIso,
        expectedGenerationId: review.expectedGenerationId,
        expectedFenceToken: review.expectedFenceToken,
        review,
        approval: state.approval,
      },
    };
  }
  if (state.status === "running" && Date.parse(state.leaseExpiresAtIso ?? "") > nowMs) return { kind: "skip", reason: "claimed" };
  if (state.status === "retry" && Date.parse(state.nextAttemptAtIso ?? "") > nowMs) return { kind: "skip", reason: "retry_backoff" };
  if (state.status !== "running" && state.status !== "retry") return { kind: "skip", reason: `already_${state.status}` };
  if (state.attempts >= NATIVE_REGEN_MAX_ATTEMPTS || nowMs - Date.parse(state.cutoffIso) > nativeRegenAttemptWindowMs(state)) {
    return {
      kind: "exhausted",
      state: {
        ...state,
        status: "failed",
        claimToken: null,
        leaseExpiresAtIso: null,
        nextAttemptAtIso: null,
        reasonCodes: [...new Set([...state.reasonCodes, state.status === "running" ? "claim_lease_expired" : "retries_exhausted"])],
      },
    };
  }
  // Same fixed cutoff and expected head as the first attempt.
  return {
    kind: "claim",
    state: {
      ...state,
      status: "running",
      attempts: state.attempts + 1,
      claimToken: input.claimToken,
      leaseExpiresAtIso: new Date(nowMs + NATIVE_REGEN_LEASE_MS).toISOString(),
      nextAttemptAtIso: null,
    },
  };
}

/** Provisional values from the #2296 proposal. They are NOT owner-approved for production. */
export type NativeRegenGatePolicy = {
  version: string;
  minimumQualifiedClans: number;
  maximumQualifiedClanDropRatio: number;
  maximumLostSupportedBands: number;
  maximumBandMovementAccounts: number;
  holdEscalationCycles: number;
};

export const NATIVE_REGEN_GATE_POLICY: NativeRegenGatePolicy = Object.freeze({
  version: "population-shift-provisional-v2",
  minimumQualifiedClans: 200,
  maximumQualifiedClanDropRatio: 0.05,
  maximumLostSupportedBands: 1,
  maximumBandMovementAccounts: 5,
  holdEscalationCycles: 2,
});

export type NativeRegenReference = {
  bands: readonly { weightMinInclusive: number; weightMaxInclusive: number }[];
  targets: readonly { bandOrdinal: number; bucketId: string; status: string; targetCount: number | null; qualifyingClanCount: number }[];
};

export type NativeReferenceCoverageSummary = {
  qualifiedClans: number;
  clansInSupportedBands: number;
  supportedBands: number;
  totalBands: number;
};

/** Every band repeats its own-evidence clan count on each bucket row, so one row per band is counted. */
export function summarizeNativeReferenceCoverage(reference: NativeRegenReference): NativeReferenceCoverageSummary {
  let qualifiedClans = 0;
  let clansInSupportedBands = 0;
  let supportedBands = 0;
  for (let ordinal = 0; ordinal < reference.bands.length; ordinal += 1) {
    const targets = reference.targets.filter((target) => target.bandOrdinal === ordinal);
    const clans = targets[0]?.qualifyingClanCount ?? 0;
    qualifiedClans += clans;
    if (targets.length > 0 && targets.every((target) => target.status === "SUPPORTED")) {
      supportedBands += 1;
      clansInSupportedBands += clans;
    }
  }
  return { qualifiedClans, clansInSupportedBands, supportedBands, totalBands: reference.bands.length };
}

function bandKey(band: { weightMinInclusive: number; weightMaxInclusive: number }): string {
  return `${band.weightMinInclusive}-${band.weightMaxInclusive}`;
}

function supportedBandTargets(reference: NativeRegenReference): Map<string, Map<string, number>> {
  const result = new Map<string, Map<string, number>>();
  reference.bands.forEach((band, ordinal) => {
    const targets = reference.targets.filter((target) => target.bandOrdinal === ordinal);
    if (targets.length === 0 || targets.some((target) => target.status !== "SUPPORTED" || target.targetCount === null)) return;
    result.set(bandKey(band), new Map(targets.map((target) => [target.bucketId, target.targetCount!])));
  });
  return result;
}

/**
 * Population-shift holds against the current head. They never replace integrity validation; an owner can waive a
 * named hold, never an integrity failure. Bands are compared by exact bounds, so layout extension is not movement.
 * A retired supported band with no aligned successor cannot be compared at all, so replacing it needs one review.
 */
export function evaluateNativeRegenPopulationGates(input: {
  previous: NativeRegenReference;
  next: NativeRegenReference;
  policy: NativeRegenGatePolicy;
}): string[] {
  const holds: string[] = [];
  const previous = summarizeNativeReferenceCoverage(input.previous);
  const next = summarizeNativeReferenceCoverage(input.next);
  if (previous.qualifiedClans > 0 && (previous.qualifiedClans - next.qualifiedClans) / previous.qualifiedClans > input.policy.maximumQualifiedClanDropRatio) {
    holds.push("qualified_clan_drop");
  }
  const bucketIds = (reference: NativeRegenReference) => [...new Set(reference.targets.map((target) => target.bucketId))].sort().join(",");
  if (bucketIds(input.previous) !== bucketIds(input.next)) return [...holds, "bucket_definition_changed"];
  const before = supportedBandTargets(input.previous);
  const after = supportedBandTargets(input.next);
  let lost = 0;
  let moved = false;
  let uncomparable = false;
  for (const [key, counts] of before) {
    const current = after.get(key);
    if (!current) {
      const [weightMinInclusive, weightMaxInclusive] = key.split("-").map(Number) as [number, number];
      // A historical open-ended catch-all band has no aligned successor: not a loss, but its movement is unmeasured.
      if (validateAlignedBandLayout([{ weightMinInclusive, weightMaxInclusive }], DEFAULT_NATIVE_REFERENCE_BAND_LAYOUT_POLICY) === null) lost += 1;
      else uncomparable = true;
      continue;
    }
    const accounts = [...counts].reduce((sum, [bucketId, count]) => sum + Math.abs(count - (current.get(bucketId) ?? 0)), 0) / 2;
    if (accounts > input.policy.maximumBandMovementAccounts) moved = true;
  }
  if (lost > input.policy.maximumLostSupportedBands) holds.push("supported_band_loss");
  if (moved) holds.push("band_movement");
  if (uncomparable) holds.push("uncomparable_band_layout");
  return holds;
}
