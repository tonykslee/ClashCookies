import { createHash } from "node:crypto";
/**
 * Purpose: shared, UI-free rules for member-claimed weights that a rep reviews. Recruitment tickets
 * use it now; the standalone submission queue (#2213) is meant to reuse it. Claims are untrusted:
 * nothing here changes effective weight except `commitApprovedWeight`, which goes through the
 * existing deferment owner and never replaces its precedence.
 */
import type { CoCService } from "./CoCService";
import { buildAccountsRows } from "./AccountRowsService";
import type { Prisma } from "@prisma/client";
import {
  commitWeightEntryAtomically,
  normalizePlayerTag,
  parseDeferWeightInput,
  readWeightEntryVersion,
  type WeightEntryVersion,
} from "./WeightInputDefermentService";

export type ClaimStatus = "NONE" | "PENDING" | "APPROVED" | "REJECTED";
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

/** Divisor of the manual storage check: expected gold or elixir storage = submitted weight / 5. */
export const STORAGE_WEIGHT_DIVISOR = 5;

/**
 * Purpose: the expected gold or elixir storage content for a submitted weight (weight / 5), for a rep's
 * manual comparison. Pure and shared (also for standalone weight verification, #2213). A missing,
 * non-finite or non-positive weight yields null, never 0; the result is exact, not rounded.
 */
export function expectedStorageForWeight(weight: number | null | undefined): number | null {
  if (typeof weight !== "number" || !Number.isFinite(weight) || weight <= 0) return null;
  return weight / STORAGE_WEIGHT_DIVISOR;
}

/** Purpose: thousands-separated number; a weight not divisible by 5 keeps its exact tenths. */
function formatStorageNumber(value: number): string {
  return value.toLocaleString("en-US", { maximumFractionDigits: 1 });
}

/**
 * Purpose: the one display of the expected storage, e.g. `Expected gold/elixir storage: **28,200**
 * (141,000 ÷ 5)`. A missing weight is stated as unknown, never shown as 0.
 */
export function formatExpectedStorage(weight: number | null | undefined): string {
  const storage = expectedStorageForWeight(weight);
  if (storage === null || typeof weight !== "number") return "Expected gold/elixir storage: unknown (no valid weight submitted)";
  return `Expected gold/elixir storage: **${formatStorageNumber(storage)}** (${weight.toLocaleString("en-US")} ÷ ${STORAGE_WEIGHT_DIVISOR})`;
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
  if (current.status !== "PENDING") return { ok: false, error: "not_pending" };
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

/** The only source that is not itself a recorded weight entry; it is the lowest-precedence fallback. */
const FALLBACK_SOURCE = "PlayerCurrent";

export type WeightConflict = {
  /** The weight existing precedence currently resolves, and where it comes from. */
  effectiveWeight: number | null;
  effectiveSource: string | null;
  /** True when an existing weight entry already reports a different weight than the claim. */
  conflicts: boolean;
  /** What existing precedence will do with an approved claim; it is not decided here. */
  outcome: "no_existing_weight" | "matches" | "claim_higher_applies" | "claim_not_higher_ignored" | "unknown";
};

/**
 * Purpose: describe, without deciding, how a claimed weight relates to what existing precedence
 * resolves today. The resolver keeps the higher of an authoritative weight and a deferred one, and
 * this restates that rule; it adds none. Any recorded entry (FWA data, an external weight or an
 * earlier deferment) that differs from the claim is a conflict the rep must confirm.
 */
export function describeWeightConflict(input: {
  claimedWeight: number;
  effectiveWeight: number | null;
  effectiveSource: string | null;
}): WeightConflict {
  const { effectiveWeight, effectiveSource, claimedWeight } = input;
  if (effectiveWeight === null || effectiveSource === null) {
    return { effectiveWeight: null, effectiveSource: null, conflicts: false, outcome: "no_existing_weight" };
  }
  if (effectiveSource === FALLBACK_SOURCE) {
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

/**
 * Purpose: the conflict a claim has with the entries it would replace or sit beneath. Recording
 * replaces an existing open deferment, so one that differs from the claim is a conflict even when
 * the claim matches the winning FWA weight and the deferment is hidden beneath it.
 */
export function conflictAgainstEntries(
  claimedWeight: number,
  effective: { effectiveWeight: number | null; effectiveSource: string | null },
  version: WeightEntryVersion,
): WeightConflict {
  const conflict = describeWeightConflict({ claimedWeight, ...effective });
  const entry = version.deferment;
  if (!conflict.conflicts && entry && entry.status === "open" && entry.deferredWeight !== claimedWeight) {
    return {
      effectiveWeight: entry.deferredWeight,
      effectiveSource: "WeightInputDeferment",
      conflicts: true,
      outcome: claimedWeight > entry.deferredWeight ? "claim_higher_applies" : "claim_not_higher_ignored",
    };
  }
  return conflict;
}

/** Purpose: render a conflict for the reviewing rep. */
export function formatWeightConflict(conflict: WeightConflict, claimedWeight: number): string | null {
  if (!conflict.conflicts) return null;
  const known = `${conflict.effectiveSource} reports ${conflict.effectiveWeight?.toLocaleString("en-US")}`;
  const claimed = claimedWeight.toLocaleString("en-US");
  if (conflict.effectiveSource === "WeightInputDeferment") {
    return `⚠️ ${known} for this account. Recording ${claimed} replaces that entry, and the higher of it and any FWA weight is used.`;
  }
  return conflict.outcome === "claim_higher_applies"
    ? `⚠️ ${known}. Existing precedence keeps the higher of the two, so approving ${claimed} would take effect.`
    : `⚠️ ${known}. Existing precedence keeps the higher of the two, so approving ${claimed} would not change the effective weight.`;
}

/**
 * Purpose: a short fingerprint of exactly what a rep is shown when confirming a conflict: the scope,
 * the deferment entry (including one that loses to a higher FWA weight), the fallback weight and
 * the effective weight and source. Confirming binds to this, not to the winning number alone.
 */
export function weightConfirmationToken(version: WeightEntryVersion, conflict: WeightConflict): string {
  return createHash("sha256")
    .update(JSON.stringify([version.scopeKey, version.deferment, version.currentWeight, conflict.effectiveWeight, conflict.effectiveSource]))
    .digest("hex")
    .slice(0, 12);
}

/** Raised when a write would cross an existing entry and the caller has not confirmed that entry. */
export class WeightConflictUnconfirmedError extends Error {
  constructor(
    readonly conflict: WeightConflict,
    readonly claimedWeight: number,
    /** Identifies the exact entries shown; the confirmation must echo it back. */
    readonly token: string = "",
  ) {
    super("weight conflict needs confirmation");
  }

  /** Purpose: the message shown to the rep, with the confirmation they must give. */
  describe(): string {
    return formatWeightConflict(this.conflict, this.claimedWeight) ?? "An existing weight needs confirmation.";
  }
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
  | {
      ok: false;
      error:
        | "profile_not_found"
        | "profile_lookup_failed"
        | "write_failed"
        | "entry_changed"
        | "declined";
      /** Why a guard declined, when it did. */
      reason?: string;
    };

export type WeightStateSnapshot = {
  version: WeightEntryVersion;
  conflict: WeightConflict | null;
};

/**
 * Purpose: read, in this order, the version of the weight entries a commit will replace and how the
 * claim relates to what is effective, and refuse (throw) when that crosses an existing entry the
 * caller has not confirmed. `acknowledgedToken` fingerprints the entries the rep was shown; a
 * confirmation of any other state (including a changed hidden entry) does not count.
 */
export async function snapshotAndRequireConfirmation(input: {
  guildId: string;
  channelId: string | null;
  playerTag: string;
  claimedWeight: number;
  /** Token from the confirmation the rep saw; must match the entries read now. */
  acknowledgedToken?: string | null;
}): Promise<WeightStateSnapshot> {
  const version = await readWeightEntryVersion(input);
  const effective = await loadEffectiveWeight(input);
  const conflict = conflictAgainstEntries(input.claimedWeight, effective, version);
  if (conflict.conflicts) {
    const token = weightConfirmationToken(version, conflict);
    if (input.acknowledgedToken !== token) {
      throw new WeightConflictUnconfirmedError(conflict, input.claimedWeight, token);
    }
  }
  return { version, conflict: conflict.conflicts ? conflict : null };
}

/**
 * Purpose: record a rep-approved weight through the deferment owner as one atomic unit: the fallback
 * weight and the deferment change together or not at all, and only while the entries are as read in
 * `expected`. `guard` runs first inside the same transaction (the caller claims its own decision
 * there) so a duplicate, stale or no-longer-permitted approval writes nothing.
 */
export async function commitApprovedWeight(input: {
  guildId: string;
  channelId: string | null;
  playerTag: string;
  weight: number;
  cocService: Pick<CoCService, "getPlayerRaw">;
  expected: WeightEntryVersion;
  guard?: (tx: Prisma.TransactionClient) => Promise<string | null>;
}): Promise<CommitApprovedWeightResult> {
  const result = await commitWeightEntryAtomically({
    guildId: input.guildId,
    channelId: input.channelId,
    playerTag: input.playerTag,
    deferredWeight: input.weight,
    cocService: input.cocService,
    expected: input.expected,
    guard: input.guard,
  });
  switch (result.outcome) {
    case "committed":
      return { ok: true, outcome: result.result.outcome };
    case "player_profile_not_found":
      return { ok: false, error: "profile_not_found" };
    case "player_profile_lookup_failed":
      return { ok: false, error: "profile_lookup_failed" };
    case "entry_changed":
      return { ok: false, error: "entry_changed" };
    case "declined":
      return { ok: false, error: "declined", reason: result.reason };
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
    case "entry_changed":
      return "A newer weight entry was recorded for this account while you were reviewing, so nothing was saved. Review it again.";
    case "declined":
      return "This approval is no longer valid, so nothing was saved.";
    case "write_failed":
      return "The weight could not be saved, and nothing was changed. Try again.";
  }
}
