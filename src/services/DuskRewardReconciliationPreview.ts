import {
  DuskLedgerBeneficiaryMode,
  DuskLedgerTransactionType,
  DuskReversalResolutionType,
} from "@prisma/client";

import {
  DUSK_REP_WORK_EVALUATION_MAX_EVENTS,
  evaluateDuskRepWorkRewardsFromStore,
  type DuskRepWorkRewardEvaluation,
  type DuskRepWorkRewardEvaluationScope,
  type DuskRepWorkRewardEvent,
  type DuskRepWorkRewardReasonCode,
} from "./DuskRepWorkRewardEvaluator";
import {
  duskLedgerService,
  type DuskRewardReconciliationLedgerSnapshot,
} from "./DuskLedgerService";
import { repWorkActivityService, type RepWorkActivityAuditEvent } from "./RepWorkActivityService";

/** Canonical source-event type for a future rep-work earning claim. */
export const DUSK_REP_WORK_SOURCE_EVENT_TYPE = "rep-work-activity";

/**
 * Ledger idempotency key of a credit written by the M2a Part 3 crediting path. The persisted dedupe key embeds
 * Discord ids, which the ledger refuses in keys, so the credit is keyed by the immutable event id instead.
 */
export function repWorkCreditIdempotencyKey(sourceEventId: string): string {
  return `rep-work-credit:${sourceEventId}`;
}

/** Older aliases are read for reconciliation, but no new identity is derived from them. */
export const DUSK_REP_WORK_SOURCE_EVENT_TYPES = [
  DUSK_REP_WORK_SOURCE_EVENT_TYPE,
  "rep-work",
  "rep-work-activity-event",
  "repwork",
] as const;

export type DuskRewardReconciliationOutcome =
  | "ELIGIBLE_NOT_CLAIMED"
  | "ALREADY_RECORDED"
  | "DUPLICATE_EVIDENCE"
  | "CONFLICTING_CLAIM"
  | "UNKNOWN_EVIDENCE"
  | "SOURCE_EVIDENCE_CHANGED"
  | "REVERSED_CLAIM"
  | "UNRESOLVED_REVERSAL";

export type DuskRewardReconciliationReasonCode =
  | "NO_MATCHING_CLAIM_OBSERVED"
  | "MATCHING_CLAIM_AND_ENTRY"
  | "DUPLICATE_DEDUPE_KEY"
  | "LEDGER_SNAPSHOT_TRUNCATED"
  | "SOURCE_EVENT_WITHOUT_CLAIM"
  | "CLAIM_WITHOUT_LEDGER_ENTRY"
  | "ENTRY_WITHOUT_CLAIM"
  | "LEDGER_AMOUNT_MISMATCH"
  | "LEDGER_WALLET_MISMATCH"
  | "LEDGER_IDENTITY_MISMATCH"
  | "LEDGER_RESPONSIBLE_GUILD_MISMATCH"
  | "LEDGER_DEDUPE_KEY_SOURCE_MISMATCH"
  | "MULTIPLE_CLAIMS_FOR_SOURCE"
  | "REVERSED_LEDGER_ENTRY"
  | "UNRESOLVED_REVERSAL_REQUEST"
  | "DECLINED_REVERSAL_REVIEW"
  | "OBSERVED_SOURCE_UPDATE_NOT_PROVEN_CORRECTION"
  | "MISSING_PERSISTED_IDENTITY"
  | "NON_ATOMIC_LEDGER_SNAPSHOT"
  | "EVALUATOR_UNKNOWN_EVIDENCE";

export type DuskRewardReconciliationLedgerEvidence =
  | "NO_MATCHING_RECORD_OBSERVED"
  | "SOURCE_EVENT_WITHOUT_CLAIM"
  | "MATCHED_CLAIM_AND_ENTRY"
  | "CLAIM_WITHOUT_LEDGER_ENTRY"
  | "ENTRY_WITHOUT_CLAIM"
  | "CONFLICTING_RECORDS"
  | "SNAPSHOT_TRUNCATED";

export type DuskRewardReconciliationEvent = {
  sourceEventType: typeof DUSK_REP_WORK_SOURCE_EVENT_TYPE;
  sourceEventId: string | null;
  canonicalDedupeKey: string | null;
  classification: DuskRepWorkRewardEvent["classification"];
  outcome: DuskRewardReconciliationOutcome;
  reasonCode: DuskRewardReconciliationReasonCode | DuskRepWorkRewardReasonCode;
  discordUserId: string | null;
  simulationOnlyDuskits: number;
  ledgerEvidence: DuskRewardReconciliationLedgerEvidence;
  matchedLedgerEntryId: string | null;
  matchedClaimId: string | null;
  reversalRequestId: string | null;
};

export type DuskRewardReconciliationWeeklyDiagnostic = {
  weekStart: string;
  eligibleRepWorkEvents: number;
  uncappedRepWorkSimulationOnlyDuskits: number;
  cappedRepWorkSimulationOnlyDuskits: number;
  capExceededInRepWorkOnlySimulation: boolean;
  allSourceCapEstablished: false;
};

export type DuskRewardReconciliationPreview = {
  evaluator: DuskRepWorkRewardEvaluation["evaluator"];
  reconciliation: "dusk-reward-reconciliation-preview";
  reconciliationVersion: "1";
  readOnly: true;
  amountsAreSimulationOnly: true;
  scope: DuskRepWorkRewardEvaluation["scope"];
  policy: DuskRepWorkRewardEvaluation["policy"] & {
    capScope: "REP_WORK_ONLY_SIMULATION";
    allSourceCapEstablished: false;
  };
  summary: {
    sourceRows: number;
    previewEvents: number;
    eligibleNotClaimedEvents: number;
    alreadyRecordedEvents: number;
    duplicateEvidenceEvents: number;
    unknownEvidenceEvents: number;
    sourceEvidenceChangedEvents: number;
    conflictingClaimEvents: number;
    reversedClaimEvents: number;
    unresolvedReversalEvents: number;
    manualReviewEvents: number;
    noMatchingRecordObserved: number;
    candidateUncappedSimulationOnlyDuskits: number;
    evaluatedUncappedSimulationOnlyDuskits: number;
    evaluatedCappedRepWorkSimulationOnlyDuskits: number;
    ledgerSnapshotTruncated: boolean;
    outcomeCounts: Record<DuskRewardReconciliationOutcome, number>;
    reasonCounts: Record<string, number>;
  };
  events: DuskRewardReconciliationEvent[];
  weekly: DuskRewardReconciliationWeeklyDiagnostic[];
};

export type DuskRewardReconciliationPreviewStore = {
  listEventsForEvaluation(input: {
    guildId: string;
    from: Date;
    to: Date;
    limit: number;
  }): Promise<readonly RepWorkActivityAuditEvent[]>;
  listRewardReconciliationSnapshot(input: {
    walletScopes: readonly { guildId: string; discordUserId: string }[];
    sourceEventTypes: readonly string[];
    sourceEventIds: readonly string[];
    idempotencyKeys: readonly string[];
    snapshotAt: Date;
    limit: number;
  }): Promise<DuskRewardReconciliationLedgerSnapshot>;
};

const defaultStore: DuskRewardReconciliationPreviewStore = {
  listEventsForEvaluation: (input) => repWorkActivityService.listEventsForEvaluation(input),
  listRewardReconciliationSnapshot: (input) => duskLedgerService.listRewardReconciliationSnapshot(input),
};

const OUTCOMES: readonly DuskRewardReconciliationOutcome[] = [
  "ELIGIBLE_NOT_CLAIMED",
  "ALREADY_RECORDED",
  "DUPLICATE_EVIDENCE",
  "CONFLICTING_CLAIM",
  "UNKNOWN_EVIDENCE",
  "SOURCE_EVIDENCE_CHANGED",
  "REVERSED_CLAIM",
  "UNRESOLVED_REVERSAL",
];

function emptyOutcomeCounts(): Record<DuskRewardReconciliationOutcome, number> {
  return Object.fromEntries(OUTCOMES.map((outcome) => [outcome, 0])) as Record<DuskRewardReconciliationOutcome, number>;
}

function incrementCount(counts: Record<string, number>, key: string): void {
  counts[key] = (counts[key] ?? 0) + 1;
}

function isRepWorkSourceEventType(value: string): boolean {
  return (DUSK_REP_WORK_SOURCE_EVENT_TYPES as readonly string[]).includes(value);
}

function nonEmpty(value: string | null): string | null {
  const normalized = value?.trim() ?? "";
  return normalized || null;
}

function isManualReview(outcome: DuskRewardReconciliationOutcome): boolean {
  return outcome !== "ELIGIBLE_NOT_CLAIMED" && outcome !== "ALREADY_RECORDED" && outcome !== "DUPLICATE_EVIDENCE";
}

function isLedgerSnapshotIncomplete(snapshot: DuskRewardReconciliationLedgerSnapshot): boolean {
  return snapshot.consistency !== "REPEATABLE_READ" || snapshot.truncated || snapshot.sourceEvents.some(
    (sourceEvent) => sourceEvent._count.claims > sourceEvent.claims.length,
  );
}

function ledgerSnapshotIncompleteReason(snapshot: DuskRewardReconciliationLedgerSnapshot): DuskRewardReconciliationReasonCode {
  return snapshot.consistency !== "REPEATABLE_READ" ? "NON_ATOMIC_LEDGER_SNAPSHOT" : "LEDGER_SNAPSHOT_TRUNCATED";
}

function buildReconciliationEvent(
  event: DuskRepWorkRewardEvent,
  snapshot: DuskRewardReconciliationLedgerSnapshot,
  guildId: string,
): DuskRewardReconciliationEvent {
  const sourceEventId = nonEmpty(event.sourceEventId);
  const canonicalDedupeKey = nonEmpty(event.canonicalDedupeKey);
  const identityMissing = !sourceEventId || !canonicalDedupeKey;
  const base = {
    sourceEventType: DUSK_REP_WORK_SOURCE_EVENT_TYPE as typeof DUSK_REP_WORK_SOURCE_EVENT_TYPE,
    sourceEventId,
    canonicalDedupeKey,
    classification: event.classification,
    discordUserId: nonEmpty(event.discordUserId),
    simulationOnlyDuskits: event.simulationOnlyDuskits,
    matchedLedgerEntryId: null,
    matchedClaimId: null,
    reversalRequestId: null,
  };

  if (event.classification !== "ELIGIBLE") {
    const snapshotIncomplete = isLedgerSnapshotIncomplete(snapshot);
    return {
      ...base,
      outcome: event.reasonCode === "DUPLICATE_DEDUPE_KEY" ? "DUPLICATE_EVIDENCE" : "UNKNOWN_EVIDENCE",
      reasonCode: event.reasonCode === "DUPLICATE_DEDUPE_KEY" ? "DUPLICATE_DEDUPE_KEY" : event.reasonCode,
      ledgerEvidence: snapshotIncomplete ? "SNAPSHOT_TRUNCATED" : "NO_MATCHING_RECORD_OBSERVED",
    };
  }
  if (identityMissing) {
    const snapshotIncomplete = isLedgerSnapshotIncomplete(snapshot);
    return {
      ...base,
      outcome: "UNKNOWN_EVIDENCE",
      reasonCode: "MISSING_PERSISTED_IDENTITY",
      ledgerEvidence: snapshotIncomplete ? "SNAPSHOT_TRUNCATED" : "NO_MATCHING_RECORD_OBSERVED",
    };
  }
  if (event.sourceCorrectionStatus !== "NONE") {
    const snapshotIncomplete = isLedgerSnapshotIncomplete(snapshot);
    return {
      ...base,
      outcome: "SOURCE_EVIDENCE_CHANGED",
      reasonCode: "OBSERVED_SOURCE_UPDATE_NOT_PROVEN_CORRECTION",
      ledgerEvidence: snapshotIncomplete ? "SNAPSHOT_TRUNCATED" : "NO_MATCHING_RECORD_OBSERVED",
    };
  }

  const sourceEvents = snapshot.sourceEvents.filter(
    (sourceEvent) => isRepWorkSourceEventType(sourceEvent.sourceEventType) && sourceEvent.sourceEventId === sourceEventId,
  );
  const walletId = snapshot.walletBindings.find(
    (binding) => binding.guildId === guildId && binding.discordUserId === event.discordUserId,
  )?.walletId ?? null;
  const snapshotIncomplete = isLedgerSnapshotIncomplete(snapshot);
  const claims = sourceEvents.flatMap((sourceEvent) => sourceEvent.claims);
  const directEntries = snapshot.entries.filter(
    (entry) => isRepWorkSourceEventType(entry.sourceEventType) && entry.sourceEventId === sourceEventId,
  );
  const dedupeEntries = snapshot.entries.filter(
    (entry) =>
      isRepWorkSourceEventType(entry.sourceEventType) &&
      (entry.idempotencyKey === canonicalDedupeKey || entry.idempotencyKey === repWorkCreditIdempotencyKey(sourceEventId)),
  );
  const directReversalRequests = snapshot.reversalRequests.filter(
    (request) => isRepWorkSourceEventType(request.sourceEventType) && request.sourceEventId === sourceEventId,
  );

  const creditKey = repWorkCreditIdempotencyKey(sourceEventId);
  // A Part 3 credit is paid under an explicit policy, so its amount is policy-governed, not the draft rate.
  const isRecordedCredit = (entry: (typeof snapshot.entries)[number]) =>
    entry.idempotencyKey === creditKey && entry.amount > 0;
  const matchingEntry = directEntries.find(
    (entry) =>
      entry.guildId === guildId &&
      entry.walletId === walletId &&
      entry.transactionType === DuskLedgerTransactionType.EARNING &&
      entry.beneficiaryMode === DuskLedgerBeneficiaryMode.SINGLE_RECIPIENT &&
      entry.beneficiaryIdentityId === null &&
      ((entry.idempotencyKey === canonicalDedupeKey && entry.amount === event.simulationOnlyDuskits) ||
        isRecordedCredit(entry)),
  );
  const matchingClaim = claims.find(
    (claim) => claim.guildId === guildId && claim.walletId === walletId && claim.beneficiaryIdentityId === null,
  );
  const matchingClaimEntry = matchingClaim
    ? snapshot.entries.find((entry) => entry.id === matchingClaim.ledgerEntryId)
    : null;
  const mismatchedDedupeEntry = snapshot.entries.find(
    (entry) => entry.idempotencyKey === canonicalDedupeKey &&
      (entry.sourceEventId !== sourceEventId || !isRepWorkSourceEventType(entry.sourceEventType)),
  );
  if (sourceEvents.some((sourceEvent) => sourceEvent.responsibleGuildId !== guildId)) {
    return {
      ...base,
      outcome: "CONFLICTING_CLAIM",
      reasonCode: "LEDGER_RESPONSIBLE_GUILD_MISMATCH",
      ledgerEvidence: "CONFLICTING_RECORDS",
      matchedClaimId: null,
      matchedLedgerEntryId: null,
    };
  }
  const reversalEntries = matchingEntry
    ? snapshot.entries.filter((entry) => entry.reversalOfId === matchingEntry.id)
    : [];
  const reversalRequest = matchingEntry
    ? snapshot.reversalRequests.find((request) => request.originalEntryId === matchingEntry.id)
    : directReversalRequests[0];
  const hasAppliedReversal = Boolean(
    reversalEntries.length || reversalRequest?.resolution?.resolutionType === DuskReversalResolutionType.APPLIED,
  );
  const hasPendingReversal = Boolean(reversalRequest && !reversalRequest.resolution);
  const hasDeclinedReversal = reversalRequest?.resolution?.resolutionType === DuskReversalResolutionType.DECLINED;

  if (hasAppliedReversal) {
    return {
      ...base,
      outcome: "REVERSED_CLAIM",
      reasonCode: "REVERSED_LEDGER_ENTRY",
      ledgerEvidence: "MATCHED_CLAIM_AND_ENTRY",
      matchedLedgerEntryId: matchingEntry?.id ?? matchingClaimEntry?.id ?? null,
      matchedClaimId: matchingClaim?.id ?? null,
      reversalRequestId: reversalRequest?.id ?? null,
    };
  }
  if (hasPendingReversal) {
    return {
      ...base,
      outcome: "UNRESOLVED_REVERSAL",
      reasonCode: "UNRESOLVED_REVERSAL_REQUEST",
      ledgerEvidence: matchingEntry ? "MATCHED_CLAIM_AND_ENTRY" : "CONFLICTING_RECORDS",
      matchedLedgerEntryId: matchingEntry?.id ?? matchingClaimEntry?.id ?? null,
      matchedClaimId: matchingClaim?.id ?? null,
      reversalRequestId: reversalRequest?.id ?? null,
    };
  }
  if (hasDeclinedReversal) {
    return {
      ...base,
      outcome: "CONFLICTING_CLAIM",
      reasonCode: "DECLINED_REVERSAL_REVIEW",
      ledgerEvidence: "CONFLICTING_RECORDS",
      matchedLedgerEntryId: matchingEntry?.id ?? matchingClaimEntry?.id ?? null,
      matchedClaimId: matchingClaim?.id ?? null,
      reversalRequestId: reversalRequest?.id ?? null,
    };
  }
  if (mismatchedDedupeEntry) {
    return {
      ...base,
      outcome: "CONFLICTING_CLAIM",
      reasonCode: "LEDGER_DEDUPE_KEY_SOURCE_MISMATCH",
      ledgerEvidence: "CONFLICTING_RECORDS",
      matchedLedgerEntryId: mismatchedDedupeEntry.id,
    };
  }
  if (
    matchingEntry &&
    matchingClaim &&
    matchingClaimEntry?.id === matchingEntry.id &&
    sourceEvents.length === 1 &&
    sourceEvents[0].beneficiaryMode === DuskLedgerBeneficiaryMode.SINGLE_RECIPIENT &&
    directEntries.length === 1 &&
    claims.length === 1 &&
    dedupeEntries.length === 1 &&
    !snapshotIncomplete
  ) {
    return {
      ...base,
      outcome: "ALREADY_RECORDED",
      reasonCode: "MATCHING_CLAIM_AND_ENTRY",
      ledgerEvidence: "MATCHED_CLAIM_AND_ENTRY",
      matchedLedgerEntryId: matchingEntry.id,
      matchedClaimId: matchingClaim.id,
    };
  }
  if (!directEntries.length && !claims.length && !sourceEvents.length && !dedupeEntries.length && !directReversalRequests.length) {
    return {
      ...base,
      outcome: snapshotIncomplete ? "UNKNOWN_EVIDENCE" : "ELIGIBLE_NOT_CLAIMED",
      reasonCode: snapshotIncomplete ? ledgerSnapshotIncompleteReason(snapshot) : "NO_MATCHING_CLAIM_OBSERVED",
      ledgerEvidence: snapshotIncomplete ? "SNAPSHOT_TRUNCATED" : "NO_MATCHING_RECORD_OBSERVED",
    };
  }

  const reasonCode = claims.some((claim) => claim.guildId !== guildId || claim.walletId !== walletId)
    ? "LEDGER_WALLET_MISMATCH"
    : sourceEvents.length && !claims.length
    ? "SOURCE_EVENT_WITHOUT_CLAIM"
    : claims.length && !matchingClaimEntry
      ? "CLAIM_WITHOUT_LEDGER_ENTRY"
      : directEntries.some((entry) => entry.guildId !== guildId || entry.walletId !== walletId)
        ? "LEDGER_WALLET_MISMATCH"
        : directEntries.some((entry) => entry.idempotencyKey !== canonicalDedupeKey && entry.idempotencyKey !== creditKey)
          ? "LEDGER_IDENTITY_MISMATCH"
          : directEntries.some((entry) => entry.amount !== event.simulationOnlyDuskits && !isRecordedCredit(entry))
            ? "LEDGER_AMOUNT_MISMATCH"
            : claims.length > 1
              ? "MULTIPLE_CLAIMS_FOR_SOURCE"
              : "ENTRY_WITHOUT_CLAIM";
  return {
    ...base,
    outcome: "CONFLICTING_CLAIM",
    reasonCode: snapshotIncomplete ? ledgerSnapshotIncompleteReason(snapshot) : reasonCode,
    ledgerEvidence: snapshotIncomplete
      ? "SNAPSHOT_TRUNCATED"
      : claims.length && !matchingClaimEntry
      ? "CLAIM_WITHOUT_LEDGER_ENTRY"
      : directEntries.length && !claims.length
        ? "ENTRY_WITHOUT_CLAIM"
        : sourceEvents.length && !claims.length
          ? "SOURCE_EVENT_WITHOUT_CLAIM"
          : "CONFLICTING_RECORDS",
    matchedLedgerEntryId: matchingEntry?.id ?? matchingClaimEntry?.id ?? null,
    matchedClaimId: matchingClaim?.id ?? null,
    reversalRequestId: reversalRequest?.id ?? null,
  };
}

function buildWeeklyDiagnostics(evaluation: DuskRepWorkRewardEvaluation): DuskRewardReconciliationWeeklyDiagnostic[] {
  return evaluation.weekly.map((week) => ({
    weekStart: week.weekStart,
    eligibleRepWorkEvents: week.users.reduce((sum, user) => sum + user.eligibleEventCount, 0),
    uncappedRepWorkSimulationOnlyDuskits: week.totalUncappedSimulationOnlyDuskits,
    cappedRepWorkSimulationOnlyDuskits: week.totalCappedSimulationOnlyDuskits,
    capExceededInRepWorkOnlySimulation: week.totalUncappedSimulationOnlyDuskits > week.totalCappedSimulationOnlyDuskits,
    allSourceCapEstablished: false,
  }));
}

/** Purpose: compare read-only evaluated evidence with existing claims and ledger history. */
export function reconcileDuskRepWorkRewardPreview(
  evaluation: DuskRepWorkRewardEvaluation,
  ledgerSnapshot: DuskRewardReconciliationLedgerSnapshot,
): DuskRewardReconciliationPreview {
  const events = evaluation.events.map((event) => buildReconciliationEvent(event, ledgerSnapshot, evaluation.scope.guildId));
  const outcomeCounts = emptyOutcomeCounts();
  const reasonCounts: Record<string, number> = {};
  for (const event of events) {
    incrementCount(outcomeCounts, event.outcome);
    incrementCount(reasonCounts, event.reasonCode);
  }
  const candidates = events.filter((event) => event.outcome === "ELIGIBLE_NOT_CLAIMED");
  return {
    evaluator: evaluation.evaluator,
    reconciliation: "dusk-reward-reconciliation-preview",
    reconciliationVersion: "1",
    readOnly: true,
    amountsAreSimulationOnly: true,
    scope: evaluation.scope,
    policy: {
      ...evaluation.policy,
      capScope: "REP_WORK_ONLY_SIMULATION",
      allSourceCapEstablished: false,
    },
    summary: {
      sourceRows: evaluation.summary.sourceRows,
      previewEvents: events.length,
      eligibleNotClaimedEvents: outcomeCounts.ELIGIBLE_NOT_CLAIMED,
      alreadyRecordedEvents: outcomeCounts.ALREADY_RECORDED,
      duplicateEvidenceEvents: outcomeCounts.DUPLICATE_EVIDENCE,
      unknownEvidenceEvents: outcomeCounts.UNKNOWN_EVIDENCE,
      sourceEvidenceChangedEvents: outcomeCounts.SOURCE_EVIDENCE_CHANGED,
      conflictingClaimEvents: outcomeCounts.CONFLICTING_CLAIM,
      reversedClaimEvents: outcomeCounts.REVERSED_CLAIM,
      unresolvedReversalEvents: outcomeCounts.UNRESOLVED_REVERSAL,
      manualReviewEvents: events.filter((event) => isManualReview(event.outcome)).length,
      noMatchingRecordObserved: events.filter((event) => event.ledgerEvidence === "NO_MATCHING_RECORD_OBSERVED").length,
      candidateUncappedSimulationOnlyDuskits: candidates.reduce((sum, event) => sum + event.simulationOnlyDuskits, 0),
      evaluatedUncappedSimulationOnlyDuskits: evaluation.summary.uncappedSimulationOnlyDuskits,
      evaluatedCappedRepWorkSimulationOnlyDuskits: evaluation.summary.cappedSimulationOnlyDuskits,
      ledgerSnapshotTruncated: isLedgerSnapshotIncomplete(ledgerSnapshot),
      outcomeCounts,
      reasonCounts,
    },
    events,
    weekly: buildWeeklyDiagnostics(evaluation),
  };
}

/** Purpose: run the evaluator and reconciliation preview with bounded read-only stores. */
export async function previewDuskRepWorkRewardReconciliationFromStore(
  scope: DuskRepWorkRewardEvaluationScope,
  store: DuskRewardReconciliationPreviewStore = defaultStore,
): Promise<DuskRewardReconciliationPreview> {
  const evaluation = await evaluateDuskRepWorkRewardsFromStore(scope, {
    listEventsForEvaluation: store.listEventsForEvaluation,
  });
  const sourceEventIds = evaluation.events
    .map((event) => event.sourceEventId)
    .filter((value): value is string => Boolean(value));
  const idempotencyKeys = evaluation.events
    .map((event) => event.canonicalDedupeKey)
    .filter((value): value is string => Boolean(value));
  const ledgerSnapshot = await store.listRewardReconciliationSnapshot({
    walletScopes: evaluation.events.flatMap((event) => event.discordUserId
      ? [{ guildId: evaluation.scope.guildId, discordUserId: event.discordUserId }]
      : []),
    sourceEventTypes: DUSK_REP_WORK_SOURCE_EVENT_TYPES,
    sourceEventIds,
    idempotencyKeys,
    snapshotAt: scope.snapshotAt,
    limit: DUSK_REP_WORK_EVALUATION_MAX_EVENTS,
  });
  return reconcileDuskRepWorkRewardPreview(evaluation, ledgerSnapshot);
}
