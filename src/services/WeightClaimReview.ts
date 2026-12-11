/**
 * Purpose: shared, UI-free rules for member-claimed weights that a rep reviews. Recruitment tickets
 * use it now; the standalone submission queue (#2213) is meant to reuse it. Claims are untrusted:
 * nothing here changes effective weight except `commitApprovedWeight`, which goes through the
 * existing deferment owner and never replaces its precedence.
 */
import type { CoCService } from "./CoCService";
import { buildAccountsRows } from "./AccountRowsService";
import {
  addWeightInputDefermentWithPlayerProfile,
  normalizePlayerTag,
  parseDeferWeightInput,
} from "./WeightInputDefermentService";

/** COMMITTING is a weight approval whose deferment write is in flight; it is retried, never skipped. */
export type ClaimStatus = "NONE" | "PENDING" | "COMMITTING" | "APPROVED" | "REJECTED";
export type ClaimComponent = "weight" | "base";

export type ClaimState = {
  status: string;
  revision: number;
};

export const WEIGHT_REJECTION_REASONS = [
  { value: "incorrect_weight", label: "Incorrect or miscalculated weight" },
  { value: "other", label: "Other (note required)" },
] as const;

export const BASE_REJECTION_REASONS = [
  { value: "base_errors", label: "FWA base errors" },
  { value: "home_village", label: "FWA base in home village / not an active war base" },
  { value: "other", label: "Other (note required)" },
] as const;

export const CLAIM_NOTE_LIMIT = 300;

/** Purpose: the reasons a rep may give for rejecting one component. */
export function rejectionReasonsFor(component: ClaimComponent) {
  return component === "weight" ? WEIGHT_REJECTION_REASONS : BASE_REJECTION_REASONS;
}

/** Purpose: parse a claimed weight with the same rules as `/defer add`. */
export function parseClaimedWeight(input: string): { ok: true; weight: number } | { ok: false; error: string } {
  const weight = parseDeferWeightInput(input);
  if (!weight) return { ok: false, error: "Enter a weight such as `145000`, `145,000` or `145k`." };
  return { ok: true, weight };
}

export type ClaimDecision =
  | { ok: true; status: "APPROVED" | "REJECTED"; reasons: string[]; note: string | null }
  | { ok: false; error: "stale" | "not_pending" | "reason_required" | "invalid_reason" | "note_required" };

/**
 * Purpose: validate one rep decision against the revision the rep was shown. A decision on anything
 * but the current pending revision is refused, so an old click can never decide a newer submission.
 */
export function evaluateDecision(
  current: ClaimState,
  input: {
    component: ClaimComponent;
    expectedRevision: number;
    decision: "APPROVE" | "REJECT";
    reasons?: string[];
    note?: string | null;
  },
): ClaimDecision {
  if (current.revision !== input.expectedRevision) return { ok: false, error: "stale" };
  const retryingApproval = current.status === "COMMITTING" && input.decision === "APPROVE";
  if (current.status !== "PENDING" && !retryingApproval) return { ok: false, error: "not_pending" };
  if (input.decision === "APPROVE") return { ok: true, status: "APPROVED", reasons: [], note: null };
  const allowed = new Set<string>(rejectionReasonsFor(input.component).map((reason) => reason.value));
  const reasons = [...new Set(input.reasons ?? [])];
  if (reasons.length === 0) return { ok: false, error: "reason_required" };
  if (reasons.some((reason) => !allowed.has(reason))) return { ok: false, error: "invalid_reason" };
  const note = String(input.note ?? "").trim().slice(0, CLAIM_NOTE_LIMIT) || null;
  if (reasons.includes("other") && !note) return { ok: false, error: "note_required" };
  return { ok: true, status: "REJECTED", reasons, note };
}

/** Purpose: explain a failed decision in words an admin can act on. */
export function describeDecisionError(error: Exclude<ClaimDecision, { ok: true }>["error"]): string {
  switch (error) {
    case "stale":
      return "That submission changed after you opened it. Review the updated panel.";
    case "not_pending":
      return "That submission is not waiting for review.";
    case "reason_required":
      return "Choose at least one reason.";
    case "invalid_reason":
      return "One of the reasons is not valid for this item.";
    case "note_required":
      return "A note is required when the reason is Other.";
  }
}

const AUTHORITATIVE_SOURCES = new Set(["FwaClanMemberCurrent", "FwaPlayerCatalog", "ExternalPlayerWeightCurrent"]);

export type WeightConflict = {
  /** The weight existing precedence currently resolves, and where it comes from. */
  effectiveWeight: number | null;
  effectiveSource: string | null;
  /** True when an authoritative source already reports a different weight than the claim. */
  conflicts: boolean;
  /** What existing precedence will do with an approved claim; it is not decided here. */
  outcome: "no_existing_weight" | "matches" | "claim_higher_applies" | "claim_not_higher_ignored" | "unknown";
};

/**
 * Purpose: describe, without deciding, how a claimed weight relates to what existing precedence
 * resolves today. The resolver keeps the higher of an authoritative weight and a deferred one, and
 * this restates that rule; it adds none.
 */
export function describeWeightConflict(input: {
  claimedWeight: number;
  effectiveWeight: number | null;
  effectiveSource: string | null;
}): WeightConflict {
  const { effectiveWeight, effectiveSource, claimedWeight } = input;
  const authoritative = effectiveSource !== null && AUTHORITATIVE_SOURCES.has(effectiveSource);
  if (effectiveWeight === null || effectiveSource === null) {
    return { effectiveWeight: null, effectiveSource: null, conflicts: false, outcome: "no_existing_weight" };
  }
  if (!authoritative) {
    return { effectiveWeight, effectiveSource, conflicts: false, outcome: "unknown" };
  }
  if (effectiveWeight === claimedWeight) {
    return { effectiveWeight, effectiveSource, conflicts: false, outcome: "matches" };
  }
  return {
    effectiveWeight,
    effectiveSource,
    conflicts: true,
    outcome: claimedWeight > effectiveWeight ? "claim_higher_applies" : "claim_not_higher_ignored",
  };
}

/** Purpose: render a conflict for the reviewing rep. */
export function formatWeightConflict(conflict: WeightConflict, claimedWeight: number): string | null {
  if (!conflict.conflicts) return null;
  const known = `${conflict.effectiveSource} reports ${conflict.effectiveWeight?.toLocaleString("en-US")}`;
  return conflict.outcome === "claim_higher_applies"
    ? `⚠️ ${known}. Existing precedence keeps the higher of the two, so approving ${claimedWeight.toLocaleString("en-US")} would take effect.`
    : `⚠️ ${known}. Existing precedence keeps the higher of the two, so approving ${claimedWeight.toLocaleString("en-US")} would not change the effective weight.`;
}

/** Purpose: read the weight existing precedence resolves for one account, for conflict display. */
export async function loadEffectiveWeight(input: {
  guildId: string;
  playerTag: string;
}): Promise<{ effectiveWeight: number | null; effectiveSource: string | null }> {
  const tag = normalizePlayerTag(input.playerTag);
  if (!tag) return { effectiveWeight: null, effectiveSource: null };
  const rows = await buildAccountsRows({ guildId: input.guildId, linkedNameByTag: new Map(), tags: [tag] });
  const row = rows.find((candidate) => candidate.tag === tag);
  return { effectiveWeight: row?.weight ?? null, effectiveSource: row?.weightSource ?? null };
}

export type CommitApprovedWeightResult =
  | { ok: true; outcome: "created" | "updated" }
  | { ok: false; error: "profile_not_found" | "profile_lookup_failed" | "write_failed" };

/**
 * Purpose: record a rep-approved weight through the existing deferment owner. Only an explicit rep
 * action reaches this; a failure is reported as a failure and nothing is claimed as saved.
 */
export async function commitApprovedWeight(input: {
  guildId: string;
  channelId: string | null;
  playerTag: string;
  weight: number;
  cocService: Pick<CoCService, "getPlayerRaw">;
}): Promise<CommitApprovedWeightResult> {
  const result = await addWeightInputDefermentWithPlayerProfile({
    guildId: input.guildId,
    channelId: input.channelId,
    playerTag: input.playerTag,
    deferredWeight: input.weight,
    cocService: input.cocService,
  });
  switch (result.outcome) {
    case "created":
    case "updated":
      return { ok: true, outcome: result.outcome };
    case "player_profile_not_found":
      return { ok: false, error: "profile_not_found" };
    case "player_profile_lookup_failed":
      return { ok: false, error: "profile_lookup_failed" };
    default:
      return { ok: false, error: "write_failed" };
  }
}

/** Purpose: explain a failed commit to the rep. */
export function describeCommitError(error: Exclude<CommitApprovedWeightResult, { ok: true }>["error"]): string {
  switch (error) {
    case "profile_not_found":
      return "That player profile could not be found, so nothing was saved.";
    case "profile_lookup_failed":
      return "The player profile lookup failed, so nothing was saved. Try again.";
    case "write_failed":
      return "The weight could not be saved. Try again.";
  }
}
