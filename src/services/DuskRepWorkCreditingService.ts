import { DuskLedgerTransactionType } from "@prisma/client";

import { prisma } from "../prisma";
import {
  duskLedgerService,
  DuskLedgerAlreadyReversedError,
  DuskLedgerEventAlreadyClaimedError,
  DuskLedgerIdempotencyConflictError,
  DuskLedgerValidationError,
  type DuskLedgerMutationResult,
  type DuskLedgerService,
} from "./DuskLedgerService";
import {
  DUSK_REP_WORK_SOURCE_EVENT_TYPE,
  repWorkCreditIdempotencyKey,
} from "./DuskRewardReconciliationPreview";
import {
  evaluateDuskRepWorkRewardsFromStore,
  type DuskRepWorkRewardEvaluationScope,
  type DuskRepWorkRewardEvaluationStore,
  type DuskRepWorkRewardEvent,
} from "./DuskRepWorkRewardEvaluator";
import { isActivePollingMode, resolveRuntimeEnvironment } from "./PollingModeService";
import { repWorkActivityService, type RepWorkActivityAuditEvent } from "./RepWorkActivityService";

/**
 * M2a Part 3 crediting path for exactly one persisted rep-work event: a FWA mail the bot itself posted
 * (`MAIL_SENT` / `fwa_match_mail_send`, recorded only after Discord returned the sent message id).
 *
 * The path is off unless `DUSK_REP_WORK_CREDITING_POLICY_VERSION` names an existing, valid
 * `DuskRewardPolicyVersion` row, and it only runs on the active production runtime. Nothing in the
 * application calls it yet; wiring, rates, caps, backfill and activation are separate decisions.
 */
export const DUSK_REP_WORK_CREDITING_POLICY_ENV = "DUSK_REP_WORK_CREDITING_POLICY_VERSION";
export const DUSK_REP_WORK_CREDITING_POLICY_KIND = "rep-work-event-credit";
export const DUSK_REP_WORK_CREDITING_ACTIVITY_TYPE = "MAIL_SENT";
export const DUSK_REP_WORK_CREDITING_SOURCE = "fwa_match_mail_send";
export const DUSK_REP_WORK_CORRECTION_SOURCE_EVENT_TYPE = "rep-work-correction";

const CREDIT_REASON = "Verified FWA mail posted by the bot";
const MAX_RUN_CREDITS = 10_000;

export type DuskRepWorkCreditingPolicy = {
  policyVersion: string;
  duskitsPerEvent: number;
};

export type DuskRepWorkCreditingPolicyResolution =
  | { enabled: true; policy: DuskRepWorkCreditingPolicy }
  | { enabled: false; reason: "POLICY_NOT_CONFIGURED" | "POLICY_NOT_FOUND" | "POLICY_INVALID" };

export type DuskRepWorkCreditingOutcome =
  | "CREDITED"
  | "ALREADY_CREDITED"
  | "ALREADY_CREDITED_REVERSED"
  | "SKIPPED_UNPROVEN_EVIDENCE"
  | "SKIPPED_DUPLICATE_EVIDENCE"
  | "SKIPPED_SOURCE_NOT_ENABLED"
  | "SKIPPED_SOURCE_EVIDENCE_CHANGED"
  | "CONFLICT"
  | "AMBIGUOUS";

export type DuskRepWorkCreditingEventResult = {
  sourceEventId: string | null;
  outcome: DuskRepWorkCreditingOutcome;
  reasonCode: string;
  ledgerEntryId: string | null;
};

export type DuskRepWorkCreditingRun = {
  status: "DISABLED" | "NOT_ACTIVE_PRODUCTION_RUNTIME" | "COMPLETED" | "STOPPED_ON_AMBIGUOUS_OUTCOME";
  reasonCode: string;
  guildId: string;
  policyVersion: string | null;
  counts: Record<DuskRepWorkCreditingOutcome, number>;
  events: DuskRepWorkCreditingEventResult[];
};

export type DuskRepWorkCreditingDeps = {
  env: NodeJS.ProcessEnv;
  store: DuskRepWorkRewardEvaluationStore;
  ledger: Pick<DuskLedgerService, "recordEarning">;
  loadPolicyDefinition: (version: string) => Promise<{ version: string; policyKey: string; definition: unknown } | null>;
  findReversal: (originalEntryId: string) => Promise<boolean>;
};

const defaultDeps: DuskRepWorkCreditingDeps = {
  env: process.env,
  store: repWorkActivityService,
  ledger: duskLedgerService,
  loadPolicyDefinition: (version) =>
    prisma.duskRewardPolicyVersion.findUnique({
      where: { version },
      select: { version: true, policyKey: true, definition: true },
    }),
  findReversal: async (originalEntryId) =>
    Boolean(await prisma.duskLedgerEntry.findUnique({ where: { reversalOfId: originalEntryId }, select: { id: true } })),
};

function emptyCounts(): Record<DuskRepWorkCreditingOutcome, number> {
  return {
    CREDITED: 0,
    ALREADY_CREDITED: 0,
    ALREADY_CREDITED_REVERSED: 0,
    SKIPPED_UNPROVEN_EVIDENCE: 0,
    SKIPPED_DUPLICATE_EVIDENCE: 0,
    SKIPPED_SOURCE_NOT_ENABLED: 0,
    SKIPPED_SOURCE_EVIDENCE_CHANGED: 0,
    CONFLICT: 0,
    AMBIGUOUS: 0,
  };
}

function isActiveProductionRuntime(env: NodeJS.ProcessEnv): boolean {
  return isActivePollingMode(env) && resolveRuntimeEnvironment(env) === "prod";
}

/** Purpose: resolve the explicit reward policy; anything missing or malformed leaves crediting off. */
export async function resolveDuskRepWorkCreditingPolicy(
  deps: Pick<DuskRepWorkCreditingDeps, "env" | "loadPolicyDefinition"> = defaultDeps,
): Promise<DuskRepWorkCreditingPolicyResolution> {
  const version = String(deps.env[DUSK_REP_WORK_CREDITING_POLICY_ENV] ?? "").trim();
  if (!version) return { enabled: false, reason: "POLICY_NOT_CONFIGURED" };
  const row = await deps.loadPolicyDefinition(version);
  if (!row) return { enabled: false, reason: "POLICY_NOT_FOUND" };
  const definition = row.definition;
  if (
    row.policyKey !== DUSK_REP_WORK_CREDITING_POLICY_KIND ||
    !definition ||
    typeof definition !== "object" ||
    Array.isArray(definition)
  ) {
    return { enabled: false, reason: "POLICY_INVALID" };
  }
  const value = definition as Record<string, unknown>;
  const amount = value.duskitsPerEvent;
  if (
    value.schemaVersion !== 1 ||
    value.activityType !== DUSK_REP_WORK_CREDITING_ACTIVITY_TYPE ||
    value.source !== DUSK_REP_WORK_CREDITING_SOURCE ||
    typeof amount !== "number" ||
    !Number.isSafeInteger(amount) ||
    amount < 1
  ) {
    return { enabled: false, reason: "POLICY_INVALID" };
  }
  return { enabled: true, policy: { policyVersion: row.version, duskitsPerEvent: amount } };
}

function metadataText(metadata: unknown, key: string): string {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return "";
  return String((metadata as Record<string, unknown>)[key] ?? "").trim();
}

/**
 * The evaluator already rejects unknown or conflicting rows. This adds the proof specific to a posted mail:
 * the persisted message is the one the writer recorded as sent, and the exact war identity is present.
 */
function classifyForCredit(
  event: DuskRepWorkRewardEvent,
): { credit: true } | { credit: false; outcome: DuskRepWorkCreditingOutcome; reasonCode: string } {
  if (event.classification === "INELIGIBLE") {
    return { credit: false, outcome: "SKIPPED_DUPLICATE_EVIDENCE", reasonCode: event.reasonCode };
  }
  if (event.classification !== "ELIGIBLE") {
    return { credit: false, outcome: "SKIPPED_UNPROVEN_EVIDENCE", reasonCode: event.reasonCode };
  }
  if (event.activityType !== DUSK_REP_WORK_CREDITING_ACTIVITY_TYPE || event.source !== DUSK_REP_WORK_CREDITING_SOURCE) {
    return { credit: false, outcome: "SKIPPED_SOURCE_NOT_ENABLED", reasonCode: "SOURCE_NOT_ENABLED_FOR_CREDIT" };
  }
  if (event.sourceCorrectionStatus !== "NONE") {
    return { credit: false, outcome: "SKIPPED_SOURCE_EVIDENCE_CHANGED", reasonCode: "OBSERVED_SOURCE_UPDATE_NOT_PROVEN_CORRECTION" };
  }
  if (
    !event.sourceEventId ||
    !event.discordUserId ||
    !event.sourceMessageId ||
    metadataText(event.sourceMetadata, "mailMessageId") !== event.sourceMessageId ||
    !metadataText(event.sourceMetadata, "mailChannelId")
  ) {
    return { credit: false, outcome: "SKIPPED_UNPROVEN_EVIDENCE", reasonCode: "MAIL_POST_IDENTITY_UNPROVEN" };
  }
  if (!event.warId || !event.warStartTime || !event.clanTag) {
    return { credit: false, outcome: "SKIPPED_UNPROVEN_EVIDENCE", reasonCode: "MAIL_WAR_IDENTITY_UNPROVEN" };
  }
  return { credit: true };
}

function isDefinitelyNotCredited(error: unknown): boolean {
  return (
    error instanceof DuskLedgerEventAlreadyClaimedError ||
    error instanceof DuskLedgerIdempotencyConflictError ||
    error instanceof DuskLedgerValidationError
  );
}

/**
 * Purpose: credit each verified mail-sent event in one bounded UTC-week window exactly once.
 * Safe to repeat, overlap or resume after a restart: the ledger owns idempotency and source-event claims,
 * keyed by the immutable persisted event id inside the requested guild.
 */
export async function creditVerifiedRepWork(
  scope: DuskRepWorkRewardEvaluationScope,
  overrides: Partial<DuskRepWorkCreditingDeps> = {},
): Promise<DuskRepWorkCreditingRun> {
  const deps: DuskRepWorkCreditingDeps = { ...defaultDeps, ...overrides };
  const guildId = String(scope.guildId ?? "").trim();
  const run = (
    status: DuskRepWorkCreditingRun["status"],
    reasonCode: string,
    policyVersion: string | null,
    events: DuskRepWorkCreditingEventResult[] = [],
  ): DuskRepWorkCreditingRun => {
    const counts = emptyCounts();
    for (const event of events) counts[event.outcome] += 1;
    return { status, reasonCode, guildId, policyVersion, counts, events };
  };

  if (!isActiveProductionRuntime(deps.env)) return run("NOT_ACTIVE_PRODUCTION_RUNTIME", "RUNTIME_NOT_ACTIVE_PRODUCTION", null);
  const resolution = await resolveDuskRepWorkCreditingPolicy(deps);
  if (!resolution.enabled) return run("DISABLED", resolution.reason, null);
  const { policy } = resolution;

  const evaluation = await evaluateDuskRepWorkRewardsFromStore(scope, deps.store);
  const results: DuskRepWorkCreditingEventResult[] = [];
  let credits = 0;
  for (const event of evaluation.events) {
    const decision = classifyForCredit(event);
    if (!decision.credit) {
      results.push({ sourceEventId: event.sourceEventId, outcome: decision.outcome, reasonCode: decision.reasonCode, ledgerEntryId: null });
      continue;
    }
    if (credits >= MAX_RUN_CREDITS) break;
    credits += 1;
    let result: DuskLedgerMutationResult;
    try {
      result = await deps.ledger.recordEarning({
        guildId: evaluation.scope.guildId,
        discordUserId: event.discordUserId!,
        amount: policy.duskitsPerEvent,
        sourceEventType: DUSK_REP_WORK_SOURCE_EVENT_TYPE,
        sourceEventId: event.sourceEventId!,
        idempotencyKey: repWorkCreditIdempotencyKey(event.sourceEventId!),
        reason: CREDIT_REASON,
        policyVersion: policy.policyVersion,
      });
    } catch (error) {
      if (isDefinitelyNotCredited(error)) {
        results.push({ sourceEventId: event.sourceEventId, outcome: "CONFLICT", reasonCode: (error as { code?: string }).code ?? "LEDGER_REFUSED", ledgerEntryId: null });
        continue;
      }
      // The write may or may not have committed. The key is deterministic, so a later run resolves it.
      results.push({ sourceEventId: event.sourceEventId, outcome: "AMBIGUOUS", reasonCode: "LEDGER_OUTCOME_UNCONFIRMED", ledgerEntryId: null });
      return run("STOPPED_ON_AMBIGUOUS_OUTCOME", "LEDGER_OUTCOME_UNCONFIRMED", policy.policyVersion, results);
    }
    if (result.outcome !== "applied") {
      results.push({ sourceEventId: event.sourceEventId, outcome: "AMBIGUOUS", reasonCode: "UNEXPECTED_LEDGER_RESULT", ledgerEntryId: null });
      return run("STOPPED_ON_AMBIGUOUS_OUTCOME", "UNEXPECTED_LEDGER_RESULT", policy.policyVersion, results);
    }
    if (!result.duplicate) {
      results.push({ sourceEventId: event.sourceEventId, outcome: "CREDITED", reasonCode: "VERIFIED_MAIL_SENT", ledgerEntryId: result.entry.id });
      continue;
    }
    const reversed = await deps.findReversal(result.entry.id);
    results.push({
      sourceEventId: event.sourceEventId,
      outcome: reversed ? "ALREADY_CREDITED_REVERSED" : "ALREADY_CREDITED",
      reasonCode: reversed ? "CREDIT_REVERSED_BY_CORRECTION" : "MATCHING_CLAIM_AND_ENTRY",
      ledgerEntryId: result.entry.id,
    });
  }
  return run("COMPLETED", "RUN_COMPLETED", policy.policyVersion, results);
}

export type VerifiedRepWorkCorrection = {
  guildId: string;
  /** Immutable `RepWorkActivityEvent.id` that was credited. */
  sourceEventId: string;
  /** Durable identity of the verification decision; it is the correction's idempotency identity. */
  correctionId: string;
  /** Authorized reviewer who verified that the original credit was wrong. */
  actorDiscordUserId: string;
  /** Reason without Discord ids, player tags or email addresses. */
  reason: string;
};

export type DuskRepWorkCorrectionOutcome =
  | "CORRECTION_APPLIED"
  | "CORRECTION_ALREADY_APPLIED"
  | "CORRECTION_PENDING_REVIEW"
  | "NOT_CREDITED"
  | "ALREADY_REVERSED"
  | "REFUSED"
  | "DISABLED"
  | "NOT_ACTIVE_PRODUCTION_RUNTIME";

export type DuskRepWorkCorrectionDeps = {
  env: NodeJS.ProcessEnv;
  ledger: Pick<DuskLedgerService, "reverse">;
  store: { findEventForAudit(eventId: string): Promise<RepWorkActivityAuditEvent | null> };
  loadPolicyDefinition: DuskRepWorkCreditingDeps["loadPolicyDefinition"];
  findCreditEntry: (guildId: string, sourceEventId: string) => Promise<{ id: string; walletId: string } | null>;
};

const defaultCorrectionDeps: DuskRepWorkCorrectionDeps = {
  env: process.env,
  ledger: duskLedgerService,
  store: repWorkActivityService,
  loadPolicyDefinition: defaultDeps.loadPolicyDefinition,
  findCreditEntry: (guildId, sourceEventId) =>
    prisma.duskLedgerEntry.findFirst({
      where: {
        guildId,
        sourceEventType: DUSK_REP_WORK_SOURCE_EVENT_TYPE,
        sourceEventId,
        transactionType: DuskLedgerTransactionType.EARNING,
      },
      select: { id: true, walletId: true },
    }),
};

/**
 * Purpose: undo one credit by appending a compensating REVERSAL entry. History is never rewritten, and a
 * mere update to the source row is not a correction; only this explicit, attributed verification is.
 * If the wallet cannot cover the reversal the ledger records a pending review instead of overdrawing it.
 */
export async function applyVerifiedRepWorkCorrection(
  input: VerifiedRepWorkCorrection,
  overrides: Partial<DuskRepWorkCorrectionDeps> = {},
): Promise<{ outcome: DuskRepWorkCorrectionOutcome; reasonCode: string; ledgerEntryId: string | null }> {
  const deps: DuskRepWorkCorrectionDeps = { ...defaultCorrectionDeps, ...overrides };
  const result = (outcome: DuskRepWorkCorrectionOutcome, reasonCode: string, ledgerEntryId: string | null = null) => ({
    outcome,
    reasonCode,
    ledgerEntryId,
  });
  if (!isActiveProductionRuntime(deps.env)) return result("NOT_ACTIVE_PRODUCTION_RUNTIME", "RUNTIME_NOT_ACTIVE_PRODUCTION");
  const resolution = await resolveDuskRepWorkCreditingPolicy(deps);
  if (!resolution.enabled) return result("DISABLED", resolution.reason);

  const guildId = String(input.guildId ?? "").trim();
  const sourceEventId = String(input.sourceEventId ?? "").trim();
  const correctionId = String(input.correctionId ?? "").trim();
  if (!guildId || !sourceEventId || !correctionId) return result("REFUSED", "CORRECTION_IDENTITY_MISSING");

  const event = await deps.store.findEventForAudit(sourceEventId);
  if (!event || event.guildId !== guildId) return result("NOT_CREDITED", "EVENT_NOT_IN_GUILD");
  const original = await deps.findCreditEntry(guildId, sourceEventId);
  if (!original) return result("NOT_CREDITED", "NO_CREDIT_FOR_EVENT");

  try {
    const reversal = await deps.ledger.reverse({
      guildId,
      discordUserId: event.discordUserId,
      sourceEventType: DUSK_REP_WORK_CORRECTION_SOURCE_EVENT_TYPE,
      sourceEventId: correctionId,
      idempotencyKey: `rep-work-correction:${correctionId}`,
      reason: input.reason,
      actorDiscordUserId: input.actorDiscordUserId,
      policyVersion: resolution.policy.policyVersion,
      originalEntryId: original.id,
    });
    if (reversal.outcome === "pending_review") {
      return result("CORRECTION_PENDING_REVIEW", "INSUFFICIENT_BALANCE_PENDING_REVIEW");
    }
    return reversal.duplicate
      ? result("CORRECTION_ALREADY_APPLIED", "REPLAYED_CORRECTION", reversal.entry.id)
      : result("CORRECTION_APPLIED", "COMPENSATING_ENTRY_APPENDED", reversal.entry.id);
  } catch (error) {
    if (error instanceof DuskLedgerAlreadyReversedError) return result("ALREADY_REVERSED", "ORIGINAL_ALREADY_REVERSED");
    if (isDefinitelyNotCredited(error)) return result("REFUSED", (error as { code?: string }).code ?? "LEDGER_REFUSED");
    throw error;
  }
}
