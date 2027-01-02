import {
  DuskLedgerBeneficiaryMode,
  DuskLedgerEntry,
  DuskLedgerReversalResolution,
  DuskLedgerReversalRequest,
  DuskReversalResolutionType,
  DuskLedgerTransactionType,
  DuskReservationState,
  DuskWalletReservation,
  Prisma,
} from "@prisma/client";

import { prisma } from "../prisma";
import { repWorkActivityService } from "./RepWorkActivityService";
import { isDuskEarningRuntime } from "./DuskEarningPolicy";
import { DuskEarningControlClosedError, readDuskEarningControlLocked } from "./DuskEarningRuntimeControl";
import { admitLevelPresentIssuance } from "./duskPresent/admission";

const MAX_DUSKIT_AMOUNT = 2_147_483_647;
const SERIALIZABLE_RETRY_LIMIT = 6;
const RESERVATION_SOURCE_TYPE = "dusk-reservation";

type CommonLedgerInput = {
  guildId: string;
  discordUserId: string;
  sourceEventType: string;
  sourceEventId: string;
  idempotencyKey: string;
  reason: string;
  actorDiscordUserId?: string | null;
  policyVersion?: string | null;
};

export type DuskEarningInput = CommonLedgerInput & {
  amount: number;
  beneficiaryMode?: DuskLedgerBeneficiaryMode;
  beneficiaryIdentityId?: string | null;
};

/** Sum of unreversed earnings whose idempotency key starts with `bucketPrefix` may not exceed `limit`. */
export type DuskEarningCap = {
  bucketPrefix: string;
  limit: number;
  /** Earnings with these keys do not count towards the limit. */
  ignoreIdempotencyKeys?: string[];
  /** Count only earnings recorded at or after this instant, for a rolling window instead of a fixed bucket. */
  since?: Date;
};

/** Transaction-local companion work for reward sources with a second, cross-wallet cap. */
export type DuskEarningTransactionHook = {
  /** Shared transaction admission fence for runtime controls such as the durable earning hold. */
  admit?: (tx: Prisma.TransactionClient) => Promise<boolean>;
  beforeApply?: (tx: Prisma.TransactionClient, wallet: { walletId: string; identityId: string }) => Promise<void>;
  afterApply?: (tx: Prisma.TransactionClient, entry: DuskLedgerEntry, wallet: { walletId: string; identityId: string }) => Promise<void>;
};

export type DuskLevelPresentSettlementInput = {
  guildId: string;
  identityId: string;
  presentId: string;
  amount: number;
  idempotencyKey: string;
};

export type DuskSpendInput = CommonLedgerInput & {
  amount: number;
};

export type DuskCorrectionInput = CommonLedgerInput & {
  amount: number;
};

export type DuskReversalInput = CommonLedgerInput & {
  originalEntryId: string;
};

export type DuskPendingReversalResolutionInput = {
  guildId: string;
  discordUserId: string;
  reversalRequestId: string;
  resolutionType: DuskReversalResolutionType;
  reason: string;
  actorDiscordUserId: string;
};

export type DuskReserveInput = Omit<CommonLedgerInput, "actorDiscordUserId" | "policyVersion"> & {
  amount: number;
};

export type DuskReservationResolutionInput = {
  guildId: string;
  reservationId: string;
  reason: string;
};

export type DuskBalanceSummary = {
  balance: number;
  /** Held for a purchase in progress; part of the balance but not spendable. */
  reserved: number;
  available: number;
};

export type DuskReservationResult = DuskBalanceSummary & {
  reservation: DuskWalletReservation;
  duplicate: boolean;
};

/** Runs in the same transaction as the reservation change, so a dependent record cannot diverge from it. */
export type DuskReservationHook = (
  tx: Prisma.TransactionClient,
  reservation: DuskWalletReservation,
) => Promise<void>;

export type DuskLedgerAppliedResult = {
  outcome: "applied";
  entry: DuskLedgerEntry;
  balance: number;
  duplicate: boolean;
};

export type DuskLedgerPendingReversalResult = {
  outcome: "pending_review";
  reversalRequest: DuskLedgerReversalRequest;
  balance: number;
  duplicate: boolean;
};

export type DuskLedgerMutationResult = DuskLedgerAppliedResult | DuskLedgerPendingReversalResult;

export type DuskPendingReversalResolutionResult = {
  outcome: "resolved";
  resolution: DuskLedgerReversalResolution;
  entry: DuskLedgerEntry | null;
  balance: number;
  duplicate: boolean;
};

export type DuskLedgerMutationReference = {
  operation: "correction" | "reversal" | "pending-reversal-resolution" | "present-settlement";
  ledgerEntryId?: string;
  idempotencyKey?: string;
  sourceEventType?: string;
  sourceEventId?: string;
  originalEntryId?: string;
  reversalRequestId?: string;
};

export type DuskLedgerEntryCursor = {
  createdAt: Date;
  id: string;
};

export type DuskLedgerEntryPage = {
  entries: DuskLedgerEntry[];
  hasMore: boolean;
  nextCursor: DuskLedgerEntryCursor | null;
};

const DUSK_AUDIT_ENTRY_SELECT = {
  id: true,
  guildId: true,
  walletId: true,
  amount: true,
  transactionType: true,
  beneficiaryMode: true,
  beneficiaryIdentityId: true,
  sourceEventType: true,
  sourceEventId: true,
  idempotencyKey: true,
  policyVersion: true,
  reason: true,
  actorIdentityId: true,
  reversalOfId: true,
  createdAt: true,
  policy: {
    select: {
      version: true,
      policyKey: true,
      definition: true,
      createdByIdentityId: true,
      createdAt: true,
    },
  },
  sourceEventClaim: {
    select: {
      id: true,
      beneficiaryIdentityId: true,
      createdAt: true,
      sourceEvent: {
        select: {
          id: true,
          sourceEventType: true,
          sourceEventId: true,
          beneficiaryMode: true,
          createdAt: true,
          claims: {
            select: {
              id: true,
              beneficiaryIdentityId: true,
              walletId: true,
              ledgerEntryId: true,
              createdAt: true,
            },
            orderBy: [{ createdAt: "asc" }, { id: "asc" }],
            take: 100,
          },
          _count: {
            select: { claims: true },
          },
        },
      },
    },
  },
  reversalOf: {
    select: {
      id: true,
      amount: true,
      transactionType: true,
      createdAt: true,
    },
  },
  reversals: {
    select: {
      id: true,
      amount: true,
      transactionType: true,
      createdAt: true,
    },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    take: 100,
  },
} satisfies Prisma.DuskLedgerEntrySelect;

export type DuskAuditLedgerEntry = Prisma.DuskLedgerEntryGetPayload<{
  select: typeof DUSK_AUDIT_ENTRY_SELECT;
}>;

export type DuskAuditEntryPage = {
  entries: DuskAuditLedgerEntry[];
  hasMore: boolean;
  nextCursor: DuskLedgerEntryCursor | null;
};

const DUSK_AUDIT_REVERSAL_SELECT = {
  id: true,
  guildId: true,
  walletId: true,
  originalEntryId: true,
  requestedAmount: true,
  sourceEventType: true,
  sourceEventId: true,
  idempotencyKey: true,
  policyVersion: true,
  reason: true,
  actorIdentityId: true,
  createdAt: true,
  originalEntry: {
    select: {
      id: true,
      amount: true,
      transactionType: true,
      reason: true,
      createdAt: true,
    },
  },
  resolution: {
    select: {
      id: true,
      guildId: true,
      walletId: true,
      reversalRequestId: true,
      resolutionType: true,
      actorIdentityId: true,
      reason: true,
      resolutionEntryId: true,
      createdAt: true,
    },
  },
} satisfies Prisma.DuskLedgerReversalRequestSelect;

export type DuskAuditReversalRequest = Prisma.DuskLedgerReversalRequestGetPayload<{
  select: typeof DUSK_AUDIT_REVERSAL_SELECT;
}>;

export type DuskOperationalEvidenceStatus =
  | "SUPPORTED"
  | "UNKNOWN"
  | "CONTRADICTED";

export type DuskOperationalEvidence = {
  status: DuskOperationalEvidenceStatus;
  owner: string | null;
  summary: string;
  record: Record<string, unknown> | null;
};

export type DuskSourceEventAudit = {
  entry: Partial<Pick<DuskAuditLedgerEntry, "amount" | "createdAt" | "reason">> & {
    /** Discord user who acted, for hand-made entries. */
    actorDiscordUserId?: string | null;
  } & Pick<
    DuskAuditLedgerEntry,
    "id" | "walletId" | "guildId" | "sourceEventType" | "sourceEventId"
  >;
  sourceEvent: {
    id: string;
    sourceEventType: string;
    sourceEventId: string;
    beneficiaryMode: DuskLedgerBeneficiaryMode;
    responsibleGuildId: string;
    createdAt: Date;
  } | null;
  claims: Array<{
    id: string;
    beneficiaryIdentityId: string | null;
    walletId: string;
    ledgerEntryId: string;
    createdAt: Date;
  }>;
  claimRecordedForEntry: boolean;
  claimsTotal: number;
  claimsSampleTruncated: boolean;
  policy: DuskAuditLedgerEntry["policy"];
  operationalEvidence: DuskOperationalEvidence;
};

const DUSK_REWARD_RECONCILIATION_ENTRY_SELECT = {
  id: true,
  guildId: true,
  walletId: true,
  amount: true,
  transactionType: true,
  beneficiaryMode: true,
  beneficiaryIdentityId: true,
  sourceEventType: true,
  sourceEventId: true,
  idempotencyKey: true,
  reversalOfId: true,
  createdAt: true,
} satisfies Prisma.DuskLedgerEntrySelect;

const DUSK_REWARD_RECONCILIATION_SOURCE_EVENT_SELECT = {
  id: true,
  sourceEventType: true,
  sourceEventId: true,
  beneficiaryMode: true,
  responsibleGuildId: true,
  claims: {
    select: {
      id: true,
      beneficiaryIdentityId: true,
      guildId: true,
      walletId: true,
      ledgerEntryId: true,
      createdAt: true,
    },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    take: 100,
  },
  _count: {
    select: { claims: true },
  },
} satisfies Prisma.DuskLedgerSourceEventSelect;

const DUSK_REWARD_RECONCILIATION_REVERSAL_SELECT = {
  id: true,
  guildId: true,
  walletId: true,
  originalEntryId: true,
  requestedAmount: true,
  sourceEventType: true,
  sourceEventId: true,
  idempotencyKey: true,
  createdAt: true,
  resolution: {
    select: {
      id: true,
      guildId: true,
      walletId: true,
      resolutionType: true,
      resolutionEntryId: true,
      createdAt: true,
    },
  },
} satisfies Prisma.DuskLedgerReversalRequestSelect;

export type DuskRewardReconciliationLedgerEntry = Prisma.DuskLedgerEntryGetPayload<{
  select: typeof DUSK_REWARD_RECONCILIATION_ENTRY_SELECT;
}>;

export type DuskRewardReconciliationSourceEvent = Prisma.DuskLedgerSourceEventGetPayload<{
  select: typeof DUSK_REWARD_RECONCILIATION_SOURCE_EVENT_SELECT;
}>;

export type DuskRewardReconciliationReversalRequest = Prisma.DuskLedgerReversalRequestGetPayload<{
  select: typeof DUSK_REWARD_RECONCILIATION_REVERSAL_SELECT;
}>;

export type DuskRewardReconciliationLedgerSnapshot = {
  entries: DuskRewardReconciliationLedgerEntry[];
  sourceEvents: DuskRewardReconciliationSourceEvent[];
  reversalRequests: DuskRewardReconciliationReversalRequest[];
  walletBindings: Array<{ guildId: string; discordUserId: string; walletId: string | null }>;
  truncated: boolean;
  consistency: "REPEATABLE_READ" | "NON_ATOMIC" | "UNKNOWN";
};

export type DuskRewardReconciliationLedgerSnapshotInput = {
  walletScopes: readonly { guildId: string; discordUserId: string }[];
  sourceEventTypes: readonly string[];
  sourceEventIds: readonly string[];
  idempotencyKeys: readonly string[];
  snapshotAt: Date;
  limit: number;
};

export class DuskLedgerValidationError extends Error {
  readonly code = "DUSK_LEDGER_VALIDATION";
}

export class DuskLevelPresentAdmissionClosedError extends Error {
  readonly code = "DUSK_LEVEL_PRESENT_ADMISSION_CLOSED";
  constructor(readonly reason: string) {
    super(`Discord level present admission is closed: ${reason}.`);
  }
}

export class DuskInsufficientBalanceError extends Error {
  readonly code = "DUSK_INSUFFICIENT_BALANCE";
}

export class DuskLedgerIdempotencyConflictError extends Error {
  readonly code = "DUSK_LEDGER_IDEMPOTENCY_CONFLICT";
}

export class DuskLedgerAlreadyReversedError extends Error {
  readonly code = "DUSK_LEDGER_ALREADY_REVERSED";
}

export class DuskLedgerEventAlreadyClaimedError extends Error {
  readonly code = "DUSK_LEDGER_EVENT_ALREADY_CLAIMED";
}

export class DuskEarningCapReachedError extends Error {
  readonly code = "DUSK_EARNING_CAP_REACHED";
}

export class DuskLedgerReversalPendingError extends Error {
  readonly code = "DUSK_LEDGER_REVERSAL_PENDING";
}

export class DuskReservationStateError extends Error {
  readonly code = "DUSK_RESERVATION_STATE";
}

export class DuskLedgerAmbiguousOutcomeError extends Error {
  readonly code = "DUSK_LEDGER_AMBIGUOUS_OUTCOME";
  readonly reference: DuskLedgerMutationReference;
  readonly databaseErrorCode: string | null;

  constructor(reference: DuskLedgerMutationReference, cause?: unknown) {
    super("The Dusk ledger mutation outcome could not be confirmed.");
    this.name = "DuskLedgerAmbiguousOutcomeError";
    this.reference = reference;
    this.databaseErrorCode = getErrorCode(cause);
  }
}

type NormalizedLedgerInput = CommonLedgerInput & {
  amount: number;
  transactionType: DuskLedgerTransactionType;
  beneficiaryMode?: DuskLedgerBeneficiaryMode | null;
  beneficiaryIdentityId?: string | null;
  reversalOfId?: string | null;
  cap?: DuskEarningCap;
  earningHook?: DuskEarningTransactionHook;
};

type PreparedCommonLedgerInput = CommonLedgerInput & {
  walletId: string;
  actorIdentityId: string | null;
};

type PreparedLedgerInput = NormalizedLedgerInput & Pick<PreparedCommonLedgerInput, "walletId" | "actorIdentityId"> & {
  earningWalletIdentityId?: string;
};

type DuskLedgerTransaction = Prisma.TransactionClient;

function normalizeRequiredString(value: string, fieldName: string, maxLength: number): string {
  const normalized = value.trim();
  if (!normalized || normalized.length > maxLength) {
    throw new DuskLedgerValidationError(`${fieldName} must be non-empty and at most ${maxLength} characters.`);
  }
  return normalized;
}

function normalizeDiscordUserId(value: string): string {
  return normalizeRequiredString(value, "discordUserId", 64);
}

function normalizeActorDiscordUserId(value: string | null | undefined): string | null {
  if (!value?.trim()) return null;
  return normalizeRequiredString(value, "actorDiscordUserId", 64);
}

function assertNoDirectPersonalIdentifiers(value: string, fieldName: string): string {
  if (/<@!?\d{17,20}>|\b\d{17,20}\b|(?:^|\s)#[A-Z0-9]{3,12}\b|\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i.test(value)) {
    throw new DuskLedgerValidationError(`${fieldName} must not contain Discord IDs, mentions, player tags, or email addresses.`);
  }
  return value;
}

function normalizeAmount(value: number, allowNegative: boolean): number {
  if (!Number.isSafeInteger(value) || value === 0 || Math.abs(value) > MAX_DUSKIT_AMOUNT) {
    throw new DuskLedgerValidationError("amount must be a non-zero safe integer within the database integer range.");
  }
  if (!allowNegative && value < 0) {
    throw new DuskLedgerValidationError("amount must be positive for this operation.");
  }
  return value;
}

function normalizeCommonInput(input: CommonLedgerInput): CommonLedgerInput {
  const policyVersion = input.policyVersion?.trim() || null;
  if (policyVersion && policyVersion.length > 64) {
    throw new DuskLedgerValidationError("policyVersion must be at most 64 characters.");
  }
  const normalized = {
    guildId: normalizeRequiredString(input.guildId, "guildId", 64),
    discordUserId: normalizeDiscordUserId(input.discordUserId),
    sourceEventType: normalizeRequiredString(input.sourceEventType, "sourceEventType", 64),
    sourceEventId: normalizeRequiredString(input.sourceEventId, "sourceEventId", 128),
    idempotencyKey: normalizeRequiredString(input.idempotencyKey, "idempotencyKey", 128),
    reason: assertNoDirectPersonalIdentifiers(normalizeRequiredString(input.reason, "reason", 500), "reason"),
    actorDiscordUserId: normalizeActorDiscordUserId(input.actorDiscordUserId),
    policyVersion,
  };
  for (const field of ["sourceEventType", "sourceEventId", "idempotencyKey"] as const) {
    assertNoDirectPersonalIdentifiers(normalized[field], field);
  }
  return normalized;
}

function normalizeBeneficiary(input: DuskEarningInput): {
  beneficiaryMode: DuskLedgerBeneficiaryMode;
  beneficiaryIdentityId: string | null;
} {
  const beneficiaryMode = input.beneficiaryMode ?? DuskLedgerBeneficiaryMode.SINGLE_RECIPIENT;
  const beneficiaryIdentityId = input.beneficiaryIdentityId?.trim() || null;
  if (beneficiaryMode === DuskLedgerBeneficiaryMode.SINGLE_RECIPIENT && beneficiaryIdentityId) {
    throw new DuskLedgerValidationError("Single-recipient earning events cannot include a beneficiary identity.");
  }
  if (beneficiaryMode === DuskLedgerBeneficiaryMode.MULTI_BENEFICIARY && !beneficiaryIdentityId) {
    throw new DuskLedgerValidationError("Multi-beneficiary earning events require a beneficiary identity.");
  }
  if (beneficiaryIdentityId && !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(beneficiaryIdentityId)) {
    throw new DuskLedgerValidationError("beneficiaryIdentityId must be an opaque identity UUID.");
  }
  return { beneficiaryMode, beneficiaryIdentityId };
}

function isPrismaErrorCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === code;
}

function getErrorCode(error: unknown): string | null {
  return typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
    ? error.code
    : null;
}

function isDefinitelyUnappliedLedgerError(error: unknown): boolean {
  return (
    error instanceof DuskLedgerValidationError ||
    error instanceof DuskInsufficientBalanceError ||
    error instanceof DuskLedgerIdempotencyConflictError ||
    error instanceof DuskLedgerAlreadyReversedError ||
    error instanceof DuskLedgerEventAlreadyClaimedError ||
    error instanceof DuskEarningCapReachedError ||
    error instanceof DuskLedgerReversalPendingError ||
    error instanceof DuskReservationStateError ||
    error instanceof DuskLedgerAmbiguousOutcomeError
  );
}

function wrapAmbiguousLedgerError(
  error: unknown,
  reference: DuskLedgerMutationReference,
): unknown {
  if (isDefinitelyUnappliedLedgerError(error)) return error;
  return new DuskLedgerAmbiguousOutcomeError(reference, error);
}

function assertSameIdempotentRequest(
  existing: DuskLedgerEntry,
  requested: PreparedCommonLedgerInput & Partial<NormalizedLedgerInput>,
): void {
  if (
    existing.amount !== requested.amount ||
    existing.transactionType !== requested.transactionType ||
    existing.beneficiaryMode !== (requested.beneficiaryMode ?? null) ||
    existing.beneficiaryIdentityId !== (requested.beneficiaryIdentityId ?? null) ||
    existing.sourceEventType !== requested.sourceEventType ||
    existing.sourceEventId !== requested.sourceEventId ||
    existing.reversalOfId !== (requested.reversalOfId ?? null) ||
    existing.policyVersion !== (requested.policyVersion ?? null) ||
    existing.actorIdentityId !== ("actorIdentityId" in requested ? requested.actorIdentityId : null) ||
    existing.reason !== requested.reason ||
    existing.guildId !== requested.guildId
  ) {
    throw new DuskLedgerIdempotencyConflictError(
      `Idempotency key ${requested.idempotencyKey} was already used for a different ledger operation.`,
    );
  }
}

/** Purpose: provide the transaction-safe persistence primitive for the Dusk wallet foundation. */
export class DuskLedgerService {
  /** Purpose: create a zero-balance wallet without creating a ledger entry. */
  async ensureWallet(guildId: string, discordUserId: string): Promise<{ walletId: string; balance: number }> {
    const normalizedGuildId = normalizeRequiredString(guildId, "guildId", 64);
    const identityId = await this.resolveIdentityId(discordUserId, true);
    if (!identityId) throw new DuskLedgerValidationError("The wallet identity could not be resolved.");
    let wallet = await prisma.duskWallet.findUnique({
      where: { guildId_identityId: { guildId: normalizedGuildId, identityId } },
    });
    if (wallet) return { walletId: wallet.walletId, balance: wallet.balance };
    try {
      wallet = await prisma.duskWallet.create({ data: { guildId: normalizedGuildId, identityId } });
    } catch (error) {
      if (!isPrismaErrorCode(error, "P2002")) throw error;
      wallet = await prisma.duskWallet.findUnique({
        where: { guildId_identityId: { guildId: normalizedGuildId, identityId } },
      });
      if (!wallet) throw error;
    }
    return { walletId: wallet.walletId, balance: wallet.balance };
  }

  /** Purpose: the opaque identity used to attribute a non-ledger action, created on first use. */
  async ensureIdentity(discordUserId: string): Promise<string> {
    const identityId = await this.resolveIdentityId(discordUserId, true);
    if (!identityId) throw new DuskLedgerValidationError("The acting principal could not be resolved.");
    return identityId;
  }

  private async resolveIdentityId(discordUserId: string, create: boolean): Promise<string | null> {
    const principalId = normalizeDiscordUserId(discordUserId);
    let binding = await prisma.duskIdentityBinding.findUnique({ where: { discordUserId: principalId } });
    if (!binding && create) {
      try {
        binding = await prisma.$transaction(async (tx) => {
          const identity = await tx.duskIdentity.create({ data: {} });
          return tx.duskIdentityBinding.create({
            data: { discordUserId: principalId, identityId: identity.id },
          });
        });
      } catch (error) {
        if (!isPrismaErrorCode(error, "P2002")) throw error;
        binding = await prisma.duskIdentityBinding.findUnique({ where: { discordUserId: principalId } });
        if (!binding) throw error;
      }
    }
    if (!binding) return null;
    const erasure = await prisma.duskIdentityErasure.findUnique({ where: { identityId: binding.identityId } });
    if (erasure) {
      throw new DuskLedgerValidationError("This Dusk identity is erased and cannot receive new wallet activity.");
    }
    return binding.identityId;
  }

  private async findWalletId(guildId: string, discordUserId: string): Promise<string | null> {
    const identityId = await this.resolveIdentityId(discordUserId, false);
    if (!identityId) return null;
    const wallet = await prisma.duskWallet.findUnique({
      where: { guildId_identityId: { guildId: normalizeRequiredString(guildId, "guildId", 64), identityId } },
      select: { walletId: true },
    });
    return wallet?.walletId ?? null;
  }

  /** Purpose: append a positive earning entry; no reward source calls this in M1a. */
  async recordEarning(input: DuskEarningInput): Promise<DuskLedgerMutationResult> {
    const common = normalizeCommonInput(input);
    const beneficiary = normalizeBeneficiary(input);
    return this.appendSignedEntry({
      ...common,
      amount: normalizeAmount(input.amount, false),
      transactionType: DuskLedgerTransactionType.EARNING,
      ...beneficiary,
    });
  }

  /**
   * Purpose: append an earning only while its cap bucket has room. The sum is read inside the same
   * serializable transaction as the insert, so concurrent earnings cannot overshoot the limit.
   * A replay of an already recorded idempotency key returns that entry without rechecking the cap.
   */
  async recordCappedEarning(
    input: DuskEarningInput,
    cap: DuskEarningCap,
    earningHookOrAdmission?: DuskEarningTransactionHook | ((tx: Prisma.TransactionClient) => Promise<boolean>),
  ): Promise<DuskLedgerMutationResult> {
    const common = normalizeCommonInput(input);
    if (!cap.bucketPrefix || !common.idempotencyKey.startsWith(cap.bucketPrefix)) {
      throw new DuskLedgerValidationError("A capped earning's idempotency key must belong to its cap bucket.");
    }
    return this.appendSignedEntry({
      ...common,
      amount: normalizeAmount(input.amount, false),
      transactionType: DuskLedgerTransactionType.EARNING,
      ...normalizeBeneficiary(input),
      cap,
      ...(typeof earningHookOrAdmission === "function" ? {} : { earningHook: earningHookOrAdmission }),
    }, typeof earningHookOrAdmission === "function" ? earningHookOrAdmission : undefined);
  }

  /**
   * Settle a fixed Discord level present by opaque Dusk identity. The present source claim,
   * wallet credit, and inventory OPENED transition commit together. This source deliberately
   * has no ordinary earning-cap argument and cannot spend or modify regular cap capacity.
   */
  async recordDiscordLevelPresent(input: DuskLevelPresentSettlementInput): Promise<DuskLedgerMutationResult> {
    const guildId = normalizeRequiredString(input.guildId, "guildId", 64);
    const identityId = normalizeRequiredString(input.identityId, "identityId", 36);
    const presentId = normalizeRequiredString(input.presentId, "presentId", 36);
    const idempotencyKey = normalizeRequiredString(input.idempotencyKey, "idempotencyKey", 128);
    const amount = normalizeAmount(input.amount, false);
    const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
    if (!uuidPattern.test(identityId)) {
      throw new DuskLedgerValidationError("identityId must be an opaque identity UUID.");
    }
    if (!uuidPattern.test(presentId)) throw new DuskLedgerValidationError("presentId must be a present UUID.");

    const sourceEventType = "discord-level-present";
    const expectedKey = `${sourceEventType}:${presentId}`;
    if (idempotencyKey !== expectedKey) {
      throw new DuskLedgerValidationError("A present must use its stable source-derived idempotency key.");
    }
    const initialAdmission = await admitLevelPresentIssuance(guildId);
    if (!initialAdmission.allowed) throw new DuskLevelPresentAdmissionClosedError(initialAdmission.reason);
    const preparedCommon = {
      guildId,
      discordUserId: "",
      walletId: "",
      actorIdentityId: null,
      sourceEventType,
      sourceEventId: presentId,
      idempotencyKey,
      reason: "Discord level present opened",
      policyVersion: null,
    };
    const reference: DuskLedgerMutationReference = {
      operation: "present-settlement",
      idempotencyKey,
      sourceEventType,
      sourceEventId: presentId,
    };

    try {
      return await this.runSerializable(async (tx) => {
        const erased = await tx.duskIdentityErasure.findUnique({ where: { identityId }, select: { identityId: true } });
        if (erased) throw new DuskLedgerValidationError("This Dusk identity is erased and cannot receive new wallet activity.");
        const identity = await tx.duskIdentity.findUnique({ where: { id: identityId }, select: { id: true } });
        if (!identity) throw new DuskLedgerValidationError("The present identity could not be resolved.");

        const wallet = await tx.duskWallet.upsert({
          where: { guildId_identityId: { guildId, identityId } },
          create: { guildId, identityId },
          update: {},
          select: { walletId: true, identityId: true },
        });
        const present = await tx.duskLevelPresent.findUnique({ where: { id: presentId }, include: { milestone: true } });
        if (
          !present || present.guildId !== guildId || present.identityId !== identityId ||
          present.rewardAmount !== amount || amount < 1 || amount > 10 ||
          present.milestone.presentOutcome !== "PRESENT_ISSUED" ||
          present.policyVersion !== present.milestone.presentPolicyVersion ||
          (present.state === "UNOPENED" && present.ledgerEntryId !== null) ||
          (present.state === "OPENED" && present.ledgerEntryId === null)
        ) {
          throw new DuskLedgerValidationError("The fixed present does not match this guild, identity, amount, or state.");
        }
        const admission = await admitLevelPresentIssuance(guildId, undefined, tx);
        if (!admission.allowed) throw new DuskLevelPresentAdmissionClosedError(admission.reason);
        const prepared: PreparedLedgerInput = {
          ...preparedCommon,
          walletId: wallet.walletId,
          amount,
          transactionType: DuskLedgerTransactionType.EARNING,
          beneficiaryMode: DuskLedgerBeneficiaryMode.MULTI_BENEFICIARY,
          beneficiaryIdentityId: identityId,
          earningWalletIdentityId: wallet.identityId,
          earningHook: {
            afterApply: async (hookTx, entry) => {
              const opened = await hookTx.duskLevelPresent.updateMany({
                where: {
                  id: present.id,
                  guildId,
                  identityId,
                  state: "UNOPENED",
                  ledgerEntryId: null,
                },
                data: { state: "OPENED", openedAt: new Date(), ledgerEntryId: entry.id },
              });
              if (opened.count !== 1) {
                throw new DuskLedgerIdempotencyConflictError("The present was already opened by another ledger operation.");
              }
            },
          },
        };

        const existing = await tx.duskLedgerEntry.findUnique({
          where: { walletId_idempotencyKey: { walletId: wallet.walletId, idempotencyKey } },
        });
        if (existing) {
          if (present.state !== "OPENED" || present.ledgerEntryId !== existing.id) {
            throw new DuskLedgerIdempotencyConflictError("The existing ledger claim does not match the opened present.");
          }
          assertSameIdempotentRequest(existing, prepared);
          return this.buildMutationResult(tx, existing, true);
        }
        if (present.state !== "UNOPENED") {
          throw new DuskLedgerIdempotencyConflictError("The present is already opened without its matching ledger claim.");
        }

        if (!isDuskEarningRuntime()) throw new DuskEarningControlClosedError();
        const control = await readDuskEarningControlLocked(tx, guildId);
        if (!control.enabled) throw new DuskEarningControlClosedError();
        return this.appendInTransaction(tx, prepared);
      });
    } catch (error) {
      if (
        error instanceof DuskLedgerValidationError ||
        error instanceof DuskLevelPresentAdmissionClosedError ||
        error instanceof DuskLedgerIdempotencyConflictError ||
        error instanceof DuskLedgerEventAlreadyClaimedError ||
        error instanceof DuskEarningControlClosedError
      ) {
        throw error;
      }
      throw wrapAmbiguousLedgerError(error, reference);
    }
  }

  /** Purpose: append a negative spend entry while atomically enforcing sufficient balance. */
  async spend(input: DuskSpendInput): Promise<DuskLedgerMutationResult> {
    const common = normalizeCommonInput(input);
    return this.appendSignedEntry({
      ...common,
      amount: -normalizeAmount(input.amount, false),
      transactionType: DuskLedgerTransactionType.SPEND,
    });
  }

  /**
   * Purpose: hold available Duskits without spending them. No debit of any kind, including an
   * administrator correction, can take the held amount until the hold is settled or released.
   * Replaying the same request returns the existing hold, whatever its current state.
   * `beforeReservation` runs inside the transaction only when a new hold is about to be created.
   */
  async reserve(
    input: DuskReserveInput,
    onCreate?: DuskReservationHook,
    beforeReservation?: (tx: Prisma.TransactionClient) => Promise<void>,
  ): Promise<DuskReservationResult> {
    const common = normalizeCommonInput({ ...input, actorDiscordUserId: null, policyVersion: null });
    const amount = normalizeAmount(input.amount, false);
    const wallet = await this.ensureWallet(common.guildId, common.discordUserId);
    return this.runSerializable(async (tx) => {
      const existing = await tx.duskWalletReservation.findUnique({
        where: { walletId_idempotencyKey: { walletId: wallet.walletId, idempotencyKey: common.idempotencyKey } },
      });
      if (existing) {
        if (
          existing.amount !== amount ||
          existing.sourceEventType !== common.sourceEventType ||
          existing.sourceEventId !== common.sourceEventId ||
          existing.reason !== common.reason
        ) {
          throw new DuskLedgerIdempotencyConflictError(
            `Idempotency key ${common.idempotencyKey} was already used for a different reservation.`,
          );
        }
        return this.buildReservationResult(tx, existing, true);
      }
      const sourceExisting = await tx.duskWalletReservation.findUnique({
        where: {
          walletId_sourceEventType_sourceEventId: {
            walletId: wallet.walletId,
            sourceEventType: common.sourceEventType,
            sourceEventId: common.sourceEventId,
          },
        },
      });
      if (sourceExisting) {
        throw new DuskLedgerIdempotencyConflictError(
          `Source event ${common.sourceEventType}:${common.sourceEventId} already has a reservation.`,
        );
      }
      await beforeReservation?.(tx);
      const current = await this.readBalanceSummary(tx, wallet.walletId);
      if (current.available < amount) {
        throw new DuskInsufficientBalanceError("The wallet does not have enough available Duskits to reserve.");
      }
      const reservation = await tx.duskWalletReservation.create({
        data: {
          guildId: common.guildId,
          walletId: wallet.walletId,
          amount,
          sourceEventType: common.sourceEventType,
          sourceEventId: common.sourceEventId,
          idempotencyKey: common.idempotencyKey,
          reason: common.reason,
        },
      });
      await onCreate?.(tx, reservation);
      return this.buildReservationResult(tx, reservation, false);
    });
  }

  /** Purpose: turn a hold into exactly one SPEND entry, atomically. Replays return the settled hold. */
  async settle(input: DuskReservationResolutionInput, onSettle?: DuskReservationHook): Promise<DuskReservationResult> {
    return this.resolveReservation(input, DuskReservationState.SETTLED, onSettle);
  }

  /** Purpose: return held Duskits to the available balance without any ledger entry. Replays are no-ops. */
  async release(input: DuskReservationResolutionInput, onRelease?: DuskReservationHook): Promise<DuskReservationResult> {
    return this.resolveReservation(input, DuskReservationState.RELEASED, onRelease);
  }

  /** Purpose: read total, held and spendable Duskits; reading never creates a wallet. */
  async getBalanceSummary(guildId: string, discordUserId: string): Promise<DuskBalanceSummary> {
    const walletId = await this.findWalletId(guildId, discordUserId);
    if (!walletId) return { balance: 0, reserved: 0, available: 0 };
    return this.readBalanceSummary(prisma, walletId);
  }

  private async resolveReservation(
    input: DuskReservationResolutionInput,
    target: Exclude<DuskReservationState, "HELD">,
    hook?: DuskReservationHook,
  ): Promise<DuskReservationResult> {
    const guildId = normalizeRequiredString(input.guildId, "guildId", 64);
    const reservationId = normalizeRequiredString(input.reservationId, "reservationId", 64);
    const reason = assertNoDirectPersonalIdentifiers(normalizeRequiredString(input.reason, "reason", 500), "reason");
    return this.runSerializable(async (tx) => {
      const reservation = await tx.duskWalletReservation.findUnique({ where: { id: reservationId } });
      if (!reservation || reservation.guildId !== guildId) {
        throw new DuskLedgerValidationError("The reservation does not belong to this guild.");
      }
      if (reservation.state === target) return this.buildReservationResult(tx, reservation, true);
      if (reservation.state !== DuskReservationState.HELD) {
        throw new DuskReservationStateError(`The reservation is already ${reservation.state.toLowerCase()}.`);
      }
      // Leaving HELD frees the amount first, so the spend below passes the same guard as any other debit.
      let resolved = await tx.duskWalletReservation.update({
        where: { id: reservation.id, state: DuskReservationState.HELD },
        data: { state: target, resolutionReason: reason, resolvedAt: new Date() },
      });
      if (target === DuskReservationState.SETTLED) {
        const spent = await this.appendInTransaction(tx, {
          guildId,
          discordUserId: "",
          walletId: reservation.walletId,
          actorIdentityId: null,
          amount: -reservation.amount,
          transactionType: DuskLedgerTransactionType.SPEND,
          sourceEventType: RESERVATION_SOURCE_TYPE,
          sourceEventId: reservation.id,
          idempotencyKey: `${RESERVATION_SOURCE_TYPE}:${reservation.id}`,
          policyVersion: null,
          reason: reservation.reason,
        });
        if (spent.outcome !== "applied") throw new Error("A reservation settlement was not applied.");
        resolved = await tx.duskWalletReservation.update({
          where: { id: reservation.id },
          data: { settlementEntryId: spent.entry.id },
        });
      }
      await hook?.(tx, resolved);
      // Prisma can report success when a deferred check rejects the COMMIT, so run them as a statement here.
      await tx.$executeRaw`SET CONSTRAINTS ALL IMMEDIATE`;
      return this.buildReservationResult(tx, resolved, false);
    });
  }

  private async readBalanceSummary(tx: DuskLedgerTransaction, walletId: string): Promise<DuskBalanceSummary> {
    const wallet = await tx.duskWallet.findUnique({
      where: { walletId },
      select: { balance: true, reservedBalance: true },
    });
    const balance = wallet?.balance ?? 0;
    const reserved = wallet?.reservedBalance ?? 0;
    return { balance, reserved, available: balance - reserved };
  }

  private async buildReservationResult(
    tx: DuskLedgerTransaction,
    reservation: DuskWalletReservation,
    duplicate: boolean,
  ): Promise<DuskReservationResult> {
    return { ...(await this.readBalanceSummary(tx, reservation.walletId)), reservation, duplicate };
  }

  /** Purpose: append an explicitly attributed signed correction for a future authorized admin path. */
  async recordCorrection(input: DuskCorrectionInput): Promise<DuskLedgerMutationResult> {
    const common = normalizeCommonInput(input);
    if (!common.actorDiscordUserId) {
      throw new DuskLedgerValidationError("actorDiscordUserId is required for corrections.");
    }
    const normalizedInput = {
      ...common,
      amount: normalizeAmount(input.amount, true),
      transactionType: DuskLedgerTransactionType.CORRECTION,
    };
    try {
      return await this.appendSignedEntry(normalizedInput);
    } catch (error) {
      throw wrapAmbiguousLedgerError(error, {
        operation: "correction",
        idempotencyKey: common.idempotencyKey,
        sourceEventType: common.sourceEventType,
        sourceEventId: common.sourceEventId,
      });
    }
  }

  /** Purpose: append one compensating entry for an original entry without deleting or editing history. */
  async reverse(input: DuskReversalInput): Promise<DuskLedgerMutationResult> {
    const common = normalizeCommonInput(input);
    if (!common.actorDiscordUserId) {
      throw new DuskLedgerValidationError("actorDiscordUserId is required for reversals.");
    }
    const originalEntryId = normalizeRequiredString(input.originalEntryId, "originalEntryId", 64);
    const wallet = await this.ensureWallet(common.guildId, common.discordUserId);
    const actorIdentityId = await this.resolveIdentityId(common.actorDiscordUserId!, true);
    if (!actorIdentityId) throw new DuskLedgerValidationError("The acting principal could not be resolved.");
    const preparedCommon: PreparedCommonLedgerInput = { ...common, walletId: wallet.walletId, actorIdentityId };
    const walletId = wallet.walletId;
    const reference: DuskLedgerMutationReference = {
      operation: "reversal",
      idempotencyKey: common.idempotencyKey,
      sourceEventType: common.sourceEventType,
      sourceEventId: common.sourceEventId,
      originalEntryId,
    };

    try {
      return await this.runSerializable(async (tx) => {
        const existing = await tx.duskLedgerEntry.findUnique({
          where: { walletId_idempotencyKey: { walletId, idempotencyKey: common.idempotencyKey } },
        });
        if (existing) {
          assertSameIdempotentRequest(existing, {
            ...preparedCommon,
            amount: existing.amount,
            transactionType: DuskLedgerTransactionType.REVERSAL,
            reversalOfId: originalEntryId,
          });
          return this.buildMutationResult(tx, existing, true);
        }

        const pendingByKey = await tx.duskLedgerReversalRequest.findUnique({
          where: { walletId_idempotencyKey: { walletId, idempotencyKey: common.idempotencyKey } },
        });
        if (pendingByKey) {
          assertSamePendingReversalRequest(pendingByKey, preparedCommon, originalEntryId);
          return this.buildPendingReversalResult(tx, pendingByKey, true);
        }

        const original = await tx.duskLedgerEntry.findUnique({ where: { id: originalEntryId } });
        if (!original || original.walletId !== walletId) {
          throw new DuskLedgerValidationError("The original ledger entry does not belong to this wallet.");
        }
        if (original.transactionType === DuskLedgerTransactionType.REVERSAL) {
          throw new DuskLedgerValidationError("A reversal cannot itself be reversed.");
        }
        if (
          original.sourceEventType === common.sourceEventType &&
          original.sourceEventId === common.sourceEventId
        ) {
          throw new DuskLedgerValidationError(
            "A reversal must use a distinct durable source reference from the original transaction.",
          );
        }

        const priorReversal = await tx.duskLedgerEntry.findUnique({
          where: { reversalOfId: original.id },
        });
        if (priorReversal) {
          throw new DuskLedgerAlreadyReversedError("The original ledger entry already has a reversal.");
        }
        const pendingForOriginal = await tx.duskLedgerReversalRequest.findUnique({
          where: { originalEntryId: original.id },
        });
        if (pendingForOriginal) {
          throw new DuskLedgerReversalPendingError(
            "The original ledger entry already has a pending reversal review.",
          );
        }

        try {
          return await this.appendInTransaction(tx, {
            ...preparedCommon,
            amount: -original.amount,
            transactionType: DuskLedgerTransactionType.REVERSAL,
            reversalOfId: original.id,
          });
        } catch (error) {
          if (!(error instanceof DuskInsufficientBalanceError)) throw error;
          const reversalRequest = await tx.duskLedgerReversalRequest.create({
            data: {
              guildId: common.guildId,
              walletId,
              originalEntryId: original.id,
              requestedAmount: -original.amount,
              sourceEventType: common.sourceEventType,
              sourceEventId: common.sourceEventId,
              idempotencyKey: common.idempotencyKey,
              policyVersion: common.policyVersion ?? undefined,
              reason: common.reason,
              actorIdentityId,
            },
          });
          return this.buildPendingReversalResult(tx, reversalRequest, false);
        }
      });
    } catch (error) {
      try {
        if (!isPrismaErrorCode(error, "P2002")) throw error;
        return await this.recoverReversalConflict({ common: preparedCommon, originalEntryId, walletId, error });
      } catch (recoveryError) {
        throw wrapAmbiguousLedgerError(recoveryError, reference);
      }
    }
  }

  /** Purpose: read one pending or resolved reversal request for an administrator review flow. */
  async getReversalRequest(
    guildId: string,
    discordUserId: string,
    reversalRequestId: string,
  ): Promise<DuskAuditReversalRequest | null> {
    const walletId = await this.findWalletId(guildId, discordUserId);
    if (!walletId) return null;
    const requestId = normalizeRequiredString(reversalRequestId, "reversalRequestId", 64);
    return prisma.duskLedgerReversalRequest.findFirst({
      where: { id: requestId, guildId, walletId },
      select: DUSK_AUDIT_REVERSAL_SELECT,
    });
  }

  /**
   * Purpose: resolve one immutable pending reversal request exactly once.
   * APPLY appends the requested compensating entry only when the wallet can remain nonnegative;
   * DECLINE appends only the immutable review record. The request id and original request
   * idempotency key remain the durable replay provenance because the resolution model is one-to-one.
   */
  async resolvePendingReversal(
    input: DuskPendingReversalResolutionInput,
  ): Promise<DuskPendingReversalResolutionResult> {
    const walletId = await this.findWalletId(input.guildId, input.discordUserId);
    if (!walletId) throw new DuskLedgerValidationError("The reversal request does not belong to this wallet.");
    const requestId = normalizeRequiredString(input.reversalRequestId, "reversalRequestId", 64);
    const reason = assertNoDirectPersonalIdentifiers(normalizeRequiredString(input.reason, "reason", 500), "reason");
    const actorIdentityId = await this.resolveIdentityId(input.actorDiscordUserId, true);
    if (!actorIdentityId) {
      throw new DuskLedgerValidationError("actorDiscordUserId is required for reversal resolution.");
    }
    if (
      input.resolutionType !== DuskReversalResolutionType.APPLIED &&
      input.resolutionType !== DuskReversalResolutionType.DECLINED
    ) {
      throw new DuskLedgerValidationError("resolutionType must be APPLIED or DECLINED.");
    }
    const reference: DuskLedgerMutationReference = {
      operation: "pending-reversal-resolution",
      reversalRequestId: requestId,
    };

    const resolve = async (tx: DuskLedgerTransaction): Promise<DuskPendingReversalResolutionResult> => {
      const request = await tx.duskLedgerReversalRequest.findUnique({
        where: { id: requestId, guildId: input.guildId },
        include: { resolution: true },
      });
      if (!request || request.walletId !== walletId) {
        throw new DuskLedgerValidationError("The reversal request does not belong to this wallet.");
      }

      if (request.resolution) {
        assertSameReversalResolution(request.resolution, input.resolutionType, actorIdentityId, reason);
        const entry = request.resolution.resolutionEntryId
          ? await tx.duskLedgerEntry.findUnique({ where: { id: request.resolution.resolutionEntryId } })
          : null;
        return this.buildPendingResolutionResult(tx, request.resolution, entry, true);
      }

      let entry: DuskLedgerEntry | null = null;
      if (input.resolutionType === DuskReversalResolutionType.APPLIED) {
        const priorReversal = await tx.duskLedgerEntry.findUnique({
          where: { reversalOfId: request.originalEntryId },
        });
        if (priorReversal) {
          throw new DuskLedgerAlreadyReversedError("The original ledger entry already has a reversal.");
        }
        const applied = await this.appendInTransaction(tx, {
          guildId: request.guildId,
          discordUserId: input.discordUserId,
          walletId: request.walletId,
          actorIdentityId,
          amount: request.requestedAmount,
          transactionType: DuskLedgerTransactionType.REVERSAL,
          sourceEventType: request.sourceEventType,
          sourceEventId: request.sourceEventId,
          idempotencyKey: request.idempotencyKey,
          policyVersion: request.policyVersion,
          reason,
          reversalOfId: request.originalEntryId,
        });
        if (applied.outcome !== "applied") {
          throw new Error("A pending reversal resolution unexpectedly remained pending.");
        }
        entry = applied.entry;
      }

      const resolution = await tx.duskLedgerReversalResolution.create({
        data: {
          guildId: request.guildId,
          walletId: request.walletId,
          reversalRequestId: request.id,
          resolutionEntryId: entry?.id ?? undefined,
          resolutionType: input.resolutionType,
          actorIdentityId,
          reason,
        },
      });
      return this.buildPendingResolutionResult(tx, resolution, entry, false);
    };

    try {
      return await this.runSerializable(resolve);
    } catch (error) {
      try {
        if (!isPrismaErrorCode(error, "P2002")) throw error;
        const request = await prisma.duskLedgerReversalRequest.findFirst({
          where: { id: requestId, guildId: input.guildId, walletId },
          select: DUSK_AUDIT_REVERSAL_SELECT,
        });
        const resolution = request?.resolution;
        if (!resolution) throw error;
        assertSameReversalResolution(resolution, input.resolutionType, actorIdentityId, reason);
        const entry = resolution.resolutionEntryId
          ? await prisma.duskLedgerEntry.findUnique({ where: { id: resolution.resolutionEntryId } })
          : null;
        return await this.buildPendingResolutionResult(prisma, resolution, entry, true);
      } catch (recoveryError) {
        throw wrapAmbiguousLedgerError(recoveryError, reference);
      }
    }
  }

  /** Purpose: read the projected balance owned by the wallet, without consulting PlayerLink. */
  async getBalance(guildId: string, discordUserId: string): Promise<number> {
    const walletId = await this.findWalletId(guildId, discordUserId);
    if (!walletId) return 0;
    const wallet = await prisma.duskWallet.findUnique({
      where: { walletId },
      select: { balance: true },
    });
    return wallet?.balance ?? 0;
  }

  /** Purpose: sum only still-valid earning entries; spending and administrative entries are not earnings. */
  async getLifetimeEarned(guildId: string, discordUserId: string): Promise<number> {
    const walletId = await this.findWalletId(guildId, discordUserId);
    if (!walletId) return 0;
    const result = await prisma.duskLedgerEntry.aggregate({
      where: {
        guildId,
        walletId,
        transactionType: DuskLedgerTransactionType.EARNING,
        amount: { gt: 0 },
        reversals: { none: {} },
        reversalRequests: {
          none: {
            OR: [
              { resolution: { is: null } },
              {
                resolution: {
                  is: { resolutionType: DuskReversalResolutionType.APPLIED },
                },
              },
            ],
          },
        },
      },
      _sum: { amount: true },
    });
    return result._sum.amount ?? 0;
  }

  /** Purpose: expose append-only history for a later member/admin read surface. */
  async listEntries(guildId: string, discordUserId: string, take = 100): Promise<DuskLedgerEntry[]> {
    const walletId = await this.findWalletId(guildId, discordUserId);
    if (!walletId) return [];
    const normalizedTake = Math.min(Math.max(Math.trunc(take), 1), 500);
    return prisma.duskLedgerEntry.findMany({
      where: { guildId, walletId },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: normalizedTake,
    });
  }

  /** Purpose: read one bounded, stable history page without loading the user's full ledger. */
  async listEntryPage(
    guildId: string,
    discordUserId: string,
    before: DuskLedgerEntryCursor | null = null,
    take = 10,
  ): Promise<DuskLedgerEntryPage> {
    const normalizedTake = Math.min(Math.max(Math.trunc(take), 1), 100);
    const walletId = await this.findWalletId(guildId, discordUserId);
    if (!walletId) return { entries: [], hasMore: false, nextCursor: null };
    const entries = await prisma.duskLedgerEntry.findMany({
      where: {
        guildId,
        walletId,
        ...(before
          ? {
              OR: [
                { createdAt: { lt: before.createdAt } },
                { createdAt: before.createdAt, id: { lt: before.id } },
              ],
            }
          : {}),
      },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: normalizedTake + 1,
    });
    const hasMore = entries.length > normalizedTake;
    const pageEntries = hasMore ? entries.slice(0, normalizedTake) : entries;
    const lastEntry = pageEntries.at(-1);
    return {
      entries: pageEntries,
      hasMore,
      nextCursor:
        hasMore && lastEntry
          ? { createdAt: lastEntry.createdAt, id: lastEntry.id }
          : null,
    };
  }

  /** Purpose: read a bounded, relation-enriched ledger page for the administrator audit surface. */
  async listAuditEntryPage(
    guildId: string,
    discordUserId: string,
    before: DuskLedgerEntryCursor | null = null,
    take = 8,
  ): Promise<DuskAuditEntryPage> {
    const normalizedTake = Math.min(Math.max(Math.trunc(take), 1), 50);
    const walletId = await this.findWalletId(guildId, discordUserId);
    if (!walletId) return { entries: [], hasMore: false, nextCursor: null };
    const entries = await prisma.duskLedgerEntry.findMany({
      where: {
        guildId,
        walletId,
        ...(before
          ? {
              OR: [
                { createdAt: { lt: before.createdAt } },
                { createdAt: before.createdAt, id: { lt: before.id } },
              ],
            }
          : {}),
      },
      select: DUSK_AUDIT_ENTRY_SELECT,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: normalizedTake + 1,
    });
    const hasMore = entries.length > normalizedTake;
    const pageEntries = hasMore ? entries.slice(0, normalizedTake) : entries;
    const lastEntry = pageEntries.at(-1);
    return {
      entries: pageEntries,
      hasMore,
      nextCursor:
        hasMore && lastEntry
          ? { createdAt: lastEntry.createdAt, id: lastEntry.id }
          : null,
    };
  }

  /** Purpose: expose unresolved reversal requests for a future audited M1b review surface. */
  async listPendingReversals(guildId: string, discordUserId: string, take = 100): Promise<DuskLedgerReversalRequest[]> {
    const walletId = await this.findWalletId(guildId, discordUserId);
    if (!walletId) return [];
    const normalizedTake = Math.min(Math.max(Math.trunc(take), 1), 500);
    return prisma.duskLedgerReversalRequest.findMany({
      where: { guildId, walletId, resolution: null },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      take: normalizedTake,
    });
  }

  /** Purpose: read bounded pending and resolved reversal requests without changing their state. */
  async listReversalRequests(
    guildId: string,
    discordUserId: string,
    take = 50,
  ): Promise<DuskAuditReversalRequest[]> {
    const normalizedTake = Math.min(Math.max(Math.trunc(take), 1), 100);
    const walletId = await this.findWalletId(guildId, discordUserId);
    if (!walletId) return [];
    return prisma.duskLedgerReversalRequest.findMany({
      where: { guildId, walletId },
      select: DUSK_AUDIT_REVERSAL_SELECT,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: normalizedTake,
    });
  }

  /** Purpose: resolve one wallet-owned source event, its claims, and independent operational evidence. */
  async getSourceEventAudit(
    guildId: string,
    discordUserId: string,
    entryId: string,
  ): Promise<DuskSourceEventAudit | null> {
    const walletId = await this.findWalletId(guildId, discordUserId);
    if (!walletId) return null;
    const normalizedEntryId = normalizeRequiredString(entryId, "entryId", 64);
    const entry = await prisma.duskLedgerEntry.findFirst({
      where: { id: normalizedEntryId, guildId, walletId },
      select: {
        id: true,
        guildId: true,
        walletId: true,
        sourceEventType: true,
        sourceEventId: true,
        amount: true,
        createdAt: true,
        reason: true,
        actorIdentityId: true,
        policy: {
          select: {
            version: true,
            policyKey: true,
            definition: true,
            createdByIdentityId: true,
            createdAt: true,
          },
        },
        sourceEventClaim: {
          select: {
            ledgerEntryId: true,
            sourceEvent: {
              select: {
                id: true,
                sourceEventType: true,
                sourceEventId: true,
                beneficiaryMode: true,
                responsibleGuildId: true,
                createdAt: true,
                claims: {
                  where: { guildId },
                  select: {
                    id: true,
                    beneficiaryIdentityId: true,
                    guildId: true,
                    walletId: true,
                    ledgerEntryId: true,
                    createdAt: true,
                  },
                  orderBy: [{ createdAt: "asc" }, { id: "asc" }],
                  take: 100,
                },
                _count: {
                  select: { claims: { where: { guildId } } },
                },
              },
            },
          },
        },
      },
    });
    if (!entry) return null;

    const storedSourceEvent = entry.sourceEventClaim?.sourceEvent ??
      (await prisma.duskLedgerSourceEvent.findFirst({
        where: {
          sourceEventType: entry.sourceEventType,
          sourceEventId: entry.sourceEventId,
          responsibleGuildId: guildId,
        },
        select: {
          id: true,
          sourceEventType: true,
          sourceEventId: true,
          beneficiaryMode: true,
          responsibleGuildId: true,
          createdAt: true,
          claims: {
            where: { guildId },
            select: {
              id: true,
              beneficiaryIdentityId: true,
              guildId: true,
              walletId: true,
              ledgerEntryId: true,
              createdAt: true,
            },
            orderBy: [{ createdAt: "asc" }, { id: "asc" }],
            take: 100,
          },
          _count: {
            select: { claims: { where: { guildId } } },
          },
        },
      }));
    const responsibleSourceEvent = storedSourceEvent?.responsibleGuildId === guildId ? storedSourceEvent : null;
    const claims = responsibleSourceEvent?.claims ?? [];
    const claimsTotal = responsibleSourceEvent?._count?.claims ?? claims.length;
    const operationalEvidence = await this.resolveOperationalEvidence({
      walletId,
      sourceEventType: entry.sourceEventType,
      sourceEventId: entry.sourceEventId,
      guildId,
    });

    const actor = entry.actorIdentityId
      ? await prisma.duskIdentityBinding.findFirst({ where: { identityId: entry.actorIdentityId }, select: { discordUserId: true } })
      : null;

    return {
      entry: {
        id: entry.id,
        walletId: entry.walletId,
        sourceEventType: entry.sourceEventType,
        sourceEventId: entry.sourceEventId,
        guildId: entry.guildId,
        amount: entry.amount,
        createdAt: entry.createdAt,
        reason: entry.reason,
        actorDiscordUserId: actor?.discordUserId ?? null,
      },
      sourceEvent: responsibleSourceEvent
        ? {
            id: responsibleSourceEvent.id,
            sourceEventType: responsibleSourceEvent.sourceEventType,
            sourceEventId: responsibleSourceEvent.sourceEventId,
            beneficiaryMode: responsibleSourceEvent.beneficiaryMode,
            responsibleGuildId: responsibleSourceEvent.responsibleGuildId,
            createdAt: responsibleSourceEvent.createdAt,
          }
        : null,
      claims,
      claimRecordedForEntry: Boolean(entry.sourceEventClaim),
      claimsTotal,
      claimsSampleTruncated: claimsTotal > claims.length,
      policy: entry.policy,
      operationalEvidence,
    };
  }

  /**
   * Purpose: read a bounded source-event/ledger/reversal snapshot for a
   * reconciliation preview. This method intentionally has no wallet or ledger
   * mutation side effects and does not infer identity from mutable evidence.
   */
  async listRewardReconciliationSnapshot(
    input: DuskRewardReconciliationLedgerSnapshotInput,
  ): Promise<DuskRewardReconciliationLedgerSnapshot> {
    return prisma.$transaction(
      (tx) => this.readRewardReconciliationSnapshot(tx, input),
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
  }

  private async readRewardReconciliationSnapshot(
    db: Prisma.TransactionClient,
    input: DuskRewardReconciliationLedgerSnapshotInput,
  ): Promise<DuskRewardReconciliationLedgerSnapshot> {
    if (!(input.snapshotAt instanceof Date) || !Number.isFinite(input.snapshotAt.getTime())) {
      throw new DuskLedgerValidationError("snapshotAt must be a valid date.");
    }
    const sourceEventTypes = [...new Set(input.sourceEventTypes.map((value) => value.trim()).filter(Boolean))];
    const sourceEventIds = [...new Set(input.sourceEventIds.map((value) => value.trim()).filter(Boolean))];
    const idempotencyKeys = [...new Set(input.idempotencyKeys.map((value) => value.trim()).filter(Boolean))];
    const scopeGuildIds = [...new Set(input.walletScopes.map((scope) => scope.guildId))];
    const limit = Math.min(Math.max(Math.trunc(input.limit), 1), 50_000);
    if (!sourceEventTypes.length || (!sourceEventIds.length && !idempotencyKeys.length)) {
      return { entries: [], sourceEvents: [], reversalRequests: [], walletBindings: [], truncated: false, consistency: "REPEATABLE_READ" };
    }

    const sourceEventSelect = {
      ...DUSK_REWARD_RECONCILIATION_SOURCE_EVENT_SELECT,
      claims: {
        ...DUSK_REWARD_RECONCILIATION_SOURCE_EVENT_SELECT.claims,
        where: { guildId: { in: scopeGuildIds }, createdAt: { lte: input.snapshotAt } },
      },
      _count: {
        select: {
          claims: { where: { guildId: { in: scopeGuildIds }, createdAt: { lte: input.snapshotAt } } },
        },
      },
    } satisfies Prisma.DuskLedgerSourceEventSelect;
    const reversalRequestSelect = {
      ...DUSK_REWARD_RECONCILIATION_REVERSAL_SELECT,
      resolution: {
        ...DUSK_REWARD_RECONCILIATION_REVERSAL_SELECT.resolution,
        where: { createdAt: { lte: input.snapshotAt } },
      },
    } satisfies Prisma.DuskLedgerReversalRequestSelect;
    const sourceEventsWithOverflow = sourceEventIds.length
      ? await db.duskLedgerSourceEvent.findMany({
          where: {
            sourceEventType: { in: sourceEventTypes },
            sourceEventId: { in: sourceEventIds },
            createdAt: { lte: input.snapshotAt },
          },
          select: sourceEventSelect,
          orderBy: [{ sourceEventType: "asc" }, { sourceEventId: "asc" }, { id: "asc" }],
          take: limit + 1,
        })
      : [];
    const sourceEvents = sourceEventsWithOverflow.slice(0, limit);
    const claimEntryIds = sourceEvents.flatMap((sourceEvent) => sourceEvent.claims.map((claim) => claim.ledgerEntryId));
    const entryWhere = [
      ...(sourceEventIds.length ? [{
        sourceEventType: { in: sourceEventTypes },
        sourceEventId: { in: sourceEventIds },
        createdAt: { lte: input.snapshotAt },
      }] : []),
      ...(idempotencyKeys.length ? [{ idempotencyKey: { in: idempotencyKeys }, createdAt: { lte: input.snapshotAt } }] : []),
      ...(claimEntryIds.length ? [{ id: { in: claimEntryIds }, createdAt: { lte: input.snapshotAt } }] : []),
    ];
    const entriesWithOverflow = await db.duskLedgerEntry.findMany({
      where: { OR: entryWhere },
      select: DUSK_REWARD_RECONCILIATION_ENTRY_SELECT,
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      take: limit + 1,
    });
    const entries = entriesWithOverflow.slice(0, limit);
    const entryIds = entries.map((entry) => entry.id);
    const reversalWhere = [
      ...(sourceEventIds.length ? [{
        sourceEventType: { in: sourceEventTypes },
        sourceEventId: { in: sourceEventIds },
        createdAt: { lte: input.snapshotAt },
      }] : []),
      ...(entryIds.length ? [{ originalEntryId: { in: entryIds }, createdAt: { lte: input.snapshotAt } }] : []),
    ];
    const reversalRequestsWithOverflow = await db.duskLedgerReversalRequest.findMany({
      where: { OR: reversalWhere },
      select: reversalRequestSelect,
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      take: limit + 1,
    });

    const reversalEntriesWithOverflow = entryIds.length
      ? await db.duskLedgerEntry.findMany({
          where: { reversalOfId: { in: entryIds }, createdAt: { lte: input.snapshotAt } },
          select: DUSK_REWARD_RECONCILIATION_ENTRY_SELECT,
          orderBy: [{ createdAt: "asc" }, { id: "asc" }],
          take: limit + 1,
        })
      : [];
    const scopes = [...new Map(input.walletScopes.map((scope) => [
      `${scope.guildId}\u0000${scope.discordUserId}`,
      { guildId: scope.guildId, discordUserId: scope.discordUserId },
    ])).values()];
    const principals = [...new Set(scopes.map((scope) => scope.discordUserId))];
    const bindings = principals.length
      ? await db.duskIdentityBinding.findMany({
          where: { discordUserId: { in: principals } },
          select: { discordUserId: true, identityId: true },
        })
      : [];
    const identityByPrincipal = new Map(bindings.map((binding) => [binding.discordUserId, binding.identityId]));
    const identityIds = [...new Set(bindings.map((binding) => binding.identityId))];
    const scopeGuilds = [...new Set(scopes.map((scope) => scope.guildId))];
    const walletRows = identityIds.length && scopeGuilds.length
      ? await db.duskWallet.findMany({
          where: { guildId: { in: scopeGuilds }, identityId: { in: identityIds } },
          select: { walletId: true, guildId: true, identityId: true },
        })
      : [];
    const walletByScope = new Map(walletRows.map((wallet) => [`${wallet.guildId}\u0000${wallet.identityId}`, wallet.walletId]));
    const walletBindings = scopes.map((scope) => {
      const identityId = identityByPrincipal.get(scope.discordUserId);
      return {
        ...scope,
        walletId: identityId ? walletByScope.get(`${scope.guildId}\u0000${identityId}`) ?? null : null,
      };
    });
    const allEntries = [...entries, ...reversalEntriesWithOverflow.slice(0, limit)].filter(
      (entry, index, rows) => rows.findIndex((candidate) => candidate.id === entry.id) === index,
    );
    return {
      entries: allEntries,
      sourceEvents,
      reversalRequests: reversalRequestsWithOverflow.slice(0, limit),
      walletBindings,
      consistency: "REPEATABLE_READ",
      truncated:
        sourceEventsWithOverflow.length > limit ||
        entriesWithOverflow.length > limit ||
        reversalRequestsWithOverflow.length > limit ||
        reversalEntriesWithOverflow.length > limit,
    };
  }

  private async resolveOperationalEvidence(input: {
    walletId: string;
    sourceEventType: string;
    sourceEventId: string;
    guildId?: string | null;
  }): Promise<DuskOperationalEvidence> {
    const normalizedType = input.sourceEventType
      .trim()
      .toLowerCase()
      .replaceAll("_", "-");
    const repWorkTypes = new Set([
      "rep-work",
      "rep-work-activity",
      "rep-work-activity-event",
      "repwork",
    ]);
    if (!repWorkTypes.has(normalizedType)) {
      return {
        status: "UNKNOWN",
        owner: null,
        summary: "No supported operational evidence owner is registered for this source type.",
        record: null,
      };
    }

    const record = await repWorkActivityService.findEventForAudit(input.sourceEventId);
    if (!record) {
      return {
        status: "UNKNOWN",
        owner: "RepWorkActivityService",
        summary: "The referenced rep-work event is not available.",
        record: null,
      };
    }

    const [recordIdentityId, wallet] = await Promise.all([
      this.resolveIdentityId(record.discordUserId, false),
      prisma.duskWallet.findUnique({ where: { walletId: input.walletId }, select: { identityId: true } }),
    ]);
    const matchesWallet = Boolean(wallet?.identityId && recordIdentityId === wallet.identityId);
    const matchesGuild = !input.guildId || record.guildId === input.guildId;
    if (!matchesWallet || !matchesGuild) {
      return {
        status: "CONTRADICTED",
        owner: "RepWorkActivityService",
        summary: "The stored operational event does not match this wallet and guild scope.",
        record: null,
      };
    }

    return {
      status: "SUPPORTED",
      owner: "RepWorkActivityService",
      summary: "Matched a persisted RepWorkActivityEvent owned by RepWorkActivityService.",
      record,
    };
  }

  private async appendSignedEntry(
    input: NormalizedLedgerInput,
    admission?: (tx: Prisma.TransactionClient) => Promise<boolean>,
  ): Promise<DuskLedgerMutationResult> {
    const wallet = await this.ensureWallet(input.guildId, input.discordUserId);
    const actorIdentityId = input.actorDiscordUserId
      ? await this.resolveIdentityId(input.actorDiscordUserId, true)
      : null;
    if (input.actorDiscordUserId && !actorIdentityId) {
      throw new DuskLedgerValidationError("The acting principal could not be resolved.");
    }
    const prepared: PreparedLedgerInput = { ...input, walletId: wallet.walletId, actorIdentityId };
    const walletIdentityId = input.earningHook
      ? await prisma.duskWallet.findUnique({ where: { walletId: wallet.walletId }, select: { identityId: true } })
      : null;
    if (input.earningHook && !walletIdentityId) throw new DuskLedgerValidationError("The earning wallet identity could not be resolved.");
    try {
      return await this.runSerializable(async (tx) => {
        // Preserve an already admitted, idempotent award even if ownership or guild policy changed later.
        const existing = await tx.duskLedgerEntry.findUnique({
          where: { walletId_idempotencyKey: { walletId: prepared.walletId, idempotencyKey: input.idempotencyKey } },
        });
        if (existing) {
          assertSameIdempotentRequest(existing, prepared);
          return this.buildMutationResult(tx, existing, true);
        }
        if (admission && !(await admission(tx))) throw new DuskEarningControlClosedError();
        return this.appendInTransaction(tx, {
          ...prepared,
          ...(walletIdentityId ? { earningWalletIdentityId: walletIdentityId.identityId } : {}),
        });
      });
    } catch (error) {
      if (!isPrismaErrorCode(error, "P2002")) throw error;
      const existing = await prisma.duskLedgerEntry.findUnique({
        where: {
          walletId_idempotencyKey: {
            walletId: wallet.walletId,
            idempotencyKey: input.idempotencyKey,
          },
        },
      });
      if (!existing) {
        if (input.transactionType === DuskLedgerTransactionType.EARNING) {
          const sourceEvent = await prisma.duskLedgerSourceEvent.findUnique({
            where: {
              sourceEventType_sourceEventId: {
                sourceEventType: input.sourceEventType,
                sourceEventId: input.sourceEventId,
              },
            },
          });
          if (sourceEvent) {
            const matchingClaim = await prisma.duskLedgerSourceEventClaim.findFirst({
              where: {
                sourceEventId: sourceEvent.id,
                beneficiaryIdentityId: input.beneficiaryIdentityId ?? null,
              },
            });
            const singleRecipientClaim =
              input.beneficiaryMode === DuskLedgerBeneficiaryMode.SINGLE_RECIPIENT
                ? await prisma.duskLedgerSourceEventClaim.findFirst({
                    where: { sourceEventId: sourceEvent.id },
                  })
                : null;
            if (
              sourceEvent.responsibleGuildId !== input.guildId ||
              sourceEvent.beneficiaryMode !== input.beneficiaryMode ||
              matchingClaim ||
              singleRecipientClaim
            ) {
              throw new DuskLedgerEventAlreadyClaimedError(
                `Source event ${input.sourceEventType}:${input.sourceEventId} was already claimed.`,
              );
            }
          }
        }
        const sourceExisting = await prisma.duskLedgerEntry.findFirst({
            where: {
              walletId: wallet.walletId,
            sourceEventType: input.sourceEventType,
            sourceEventId: input.sourceEventId,
            beneficiaryIdentityId: input.beneficiaryIdentityId ?? null,
          },
        });
        if (sourceExisting) {
          throw new DuskLedgerIdempotencyConflictError(
            `Source event ${input.sourceEventType}:${input.sourceEventId} was already recorded with another idempotency key.`,
          );
        }
        throw error;
      }
      assertSameIdempotentRequest(existing, prepared);
      return {
        outcome: "applied",
        entry: existing,
        balance: await this.getBalance(input.guildId, input.discordUserId),
        duplicate: true,
      };
    }
  }

  private async appendInTransaction(
    tx: DuskLedgerTransaction,
    input: PreparedLedgerInput,
  ): Promise<DuskLedgerMutationResult> {
    if (input.earningHook?.admit && !(await input.earningHook.admit(tx))) {
      throw new DuskLedgerValidationError("This earning is outside its active runtime admission window.");
    }
    const existing = await tx.duskLedgerEntry.findUnique({
      where: { walletId_idempotencyKey: { walletId: input.walletId, idempotencyKey: input.idempotencyKey } },
    });
    if (existing) {
      assertSameIdempotentRequest(existing, input);
      return this.buildMutationResult(tx, existing, true);
    }

    let sourceEventId: string | null = null;
    if (input.transactionType === DuskLedgerTransactionType.EARNING) {
      sourceEventId = await this.ensureEarningSourceEvent(tx, input);
    }

    if (input.cap) {
      const bucket = await tx.duskLedgerEntry.aggregate({
        where: {
          walletId: input.walletId,
          transactionType: DuskLedgerTransactionType.EARNING,
          idempotencyKey: { startsWith: input.cap.bucketPrefix, notIn: input.cap.ignoreIdempotencyKeys ?? [] },
          ...(input.cap.since ? { createdAt: { gte: input.cap.since } } : {}),
          reversals: { none: {} },
        },
        _sum: { amount: true },
      });
      if ((bucket._sum.amount ?? 0) + input.amount > input.cap.limit) {
        throw new DuskEarningCapReachedError("The weekly earning cap has no room for this reward.");
      }
    }

    const earningWallet = { walletId: input.walletId, identityId: input.earningWalletIdentityId ?? "" };
    if (input.earningHook && !earningWallet.identityId) throw new DuskLedgerValidationError("The earning wallet identity could not be resolved.");
    await input.earningHook?.beforeApply?.(tx, earningWallet);

    if (input.amount < 0) {
      // Held Duskits are never spendable. The reservedBalance match makes a concurrent new hold
      // miss rather than overdraw; the database CHECK is the final guard.
      const { reserved } = await this.readBalanceSummary(tx, input.walletId);
      const debit = await tx.duskWallet.updateMany({
        where: {
          walletId: input.walletId,
          guildId: input.guildId,
          balance: { gte: reserved - input.amount },
          reservedBalance: reserved,
        },
        data: { balance: { decrement: -input.amount } },
      });
      if (debit.count !== 1) {
        throw new DuskInsufficientBalanceError("The wallet does not have enough available Duskits for this operation.");
      }
    } else {
      await tx.duskWallet.update({
        where: { walletId: input.walletId },
        data: { balance: { increment: input.amount } },
      });
    }

    const entry = await tx.duskLedgerEntry.create({
      data: {
        guildId: input.guildId,
        walletId: input.walletId,
        amount: input.amount,
        transactionType: input.transactionType,
        beneficiaryMode: input.beneficiaryMode ?? undefined,
        beneficiaryIdentityId: input.beneficiaryIdentityId ?? undefined,
        sourceEventType: input.sourceEventType,
        sourceEventId: input.sourceEventId,
        idempotencyKey: input.idempotencyKey,
        policyVersion: input.policyVersion ?? undefined,
        reason: input.reason,
        actorIdentityId: input.actorIdentityId ?? undefined,
        reversalOfId: input.reversalOfId ?? undefined,
      },
    });
    if (sourceEventId) {
      await tx.duskLedgerSourceEventClaim.create({
        data: {
          sourceEventId,
          beneficiaryIdentityId: input.beneficiaryIdentityId ?? undefined,
          guildId: input.guildId,
          walletId: input.walletId,
          ledgerEntryId: entry.id,
        },
      });
    }
    await input.earningHook?.afterApply?.(tx, entry, earningWallet);
    return this.buildMutationResult(tx, entry, false);
  }

  private async ensureEarningSourceEvent(
    tx: DuskLedgerTransaction,
    input: NormalizedLedgerInput,
  ): Promise<string> {
    if (!input.beneficiaryMode) {
      throw new DuskLedgerValidationError("Earning entries require beneficiary semantics.");
    }
    const sourceEventKey = {
      sourceEventType: input.sourceEventType,
      sourceEventId: input.sourceEventId,
    };
    let sourceEvent = await tx.duskLedgerSourceEvent.findUnique({
      where: { sourceEventType_sourceEventId: sourceEventKey },
    });
    if (!sourceEvent) {
      sourceEvent = await tx.duskLedgerSourceEvent.create({
        data: {
          ...sourceEventKey,
          beneficiaryMode: input.beneficiaryMode,
          responsibleGuildId: input.guildId,
        },
      });
    }
    if (sourceEvent.responsibleGuildId !== input.guildId) {
      throw new DuskLedgerEventAlreadyClaimedError(
        `Source event ${input.sourceEventType}:${input.sourceEventId} belongs to another responsible guild.`,
      );
    }
    if (sourceEvent.beneficiaryMode !== input.beneficiaryMode) {
      throw new DuskLedgerEventAlreadyClaimedError(
        `Source event ${input.sourceEventType}:${input.sourceEventId} has different beneficiary semantics.`,
      );
    }

    const existingClaim = await tx.duskLedgerSourceEventClaim.findFirst({
      where: {
        sourceEventId: sourceEvent.id,
        beneficiaryIdentityId: input.beneficiaryIdentityId ?? null,
      },
    });
    if (existingClaim) {
      throw new DuskLedgerEventAlreadyClaimedError(
        `Source event ${input.sourceEventType}:${input.sourceEventId} is already claimed for this beneficiary.`,
      );
    }
    if (input.beneficiaryMode === DuskLedgerBeneficiaryMode.SINGLE_RECIPIENT) {
      const anyClaim = await tx.duskLedgerSourceEventClaim.findFirst({
        where: { sourceEventId: sourceEvent.id },
      });
      if (anyClaim) {
        throw new DuskLedgerEventAlreadyClaimedError(
          `Single-recipient source event ${input.sourceEventType}:${input.sourceEventId} is already claimed.`,
        );
      }
    }
    return sourceEvent.id;
  }

  private async buildMutationResult(
    tx: DuskLedgerTransaction,
    entry: DuskLedgerEntry,
    duplicate: boolean,
  ): Promise<DuskLedgerMutationResult> {
    const wallet = await tx.duskWallet.findUnique({
      where: { walletId: entry.walletId },
      select: { balance: true },
    });
    if (!wallet) throw new Error("Dusk wallet disappeared while reading the ledger result.");
    return { outcome: "applied", entry, balance: wallet.balance, duplicate };
  }

  private async buildPendingReversalResult(
    tx: DuskLedgerTransaction,
    reversalRequest: DuskLedgerReversalRequest,
    duplicate: boolean,
  ): Promise<DuskLedgerPendingReversalResult> {
    const wallet = await tx.duskWallet.findUnique({
      where: { walletId: reversalRequest.walletId },
      select: { balance: true },
    });
    if (!wallet) throw new Error("Dusk wallet disappeared while reading the pending reversal result.");
    return { outcome: "pending_review", reversalRequest, balance: wallet.balance, duplicate };
  }

  private async buildPendingResolutionResult(
    tx: DuskLedgerTransaction,
    resolution: DuskLedgerReversalResolution,
    entry: DuskLedgerEntry | null,
    duplicate: boolean,
  ): Promise<DuskPendingReversalResolutionResult> {
    const walletId = entry?.walletId ?? null;
    const wallet = walletId
      ? await tx.duskWallet.findUnique({ where: { walletId }, select: { balance: true } })
      : null;
    if (!walletId || !wallet) {
      const request = await tx.duskLedgerReversalRequest.findUnique({
        where: { id: resolution.reversalRequestId, guildId: resolution.guildId },
        select: { walletId: true },
      });
      if (!request) throw new Error("Dusk reversal request disappeared while reading its resolution.");
      const fallbackWallet = await tx.duskWallet.findUnique({
        where: { walletId: request.walletId },
        select: { balance: true },
      });
      if (!fallbackWallet) throw new Error("Dusk wallet disappeared while reading the resolution result.");
      return { outcome: "resolved", resolution, entry, balance: fallbackWallet.balance, duplicate };
    }
    return { outcome: "resolved", resolution, entry, balance: wallet.balance, duplicate };
  }

  private async recoverReversalConflict({
    common,
    originalEntryId,
    walletId,
    error,
  }: {
    common: PreparedCommonLedgerInput;
    originalEntryId: string;
    walletId: string;
    error: unknown;
  }): Promise<DuskLedgerMutationResult> {
    const existing = await prisma.duskLedgerEntry.findUnique({
      where: { walletId_idempotencyKey: { walletId, idempotencyKey: common.idempotencyKey } },
    });
    if (existing) {
      assertSameIdempotentRequest(existing, {
        ...common,
        amount: existing.amount,
        transactionType: DuskLedgerTransactionType.REVERSAL,
        reversalOfId: originalEntryId,
      });
      return this.buildMutationResult(prisma, existing, true);
    }

    const pendingByKey = await prisma.duskLedgerReversalRequest.findUnique({
      where: { walletId_idempotencyKey: { walletId, idempotencyKey: common.idempotencyKey } },
    });
    if (pendingByKey) {
      assertSamePendingReversalRequest(pendingByKey, common, originalEntryId);
      return this.buildPendingReversalResult(prisma, pendingByKey, true);
    }

    const entryWithSource = await prisma.duskLedgerEntry.findFirst({
      where: {
        walletId,
        guildId: common.guildId,
        sourceEventType: common.sourceEventType,
        sourceEventId: common.sourceEventId,
        beneficiaryIdentityId: null,
      },
    });
    if (entryWithSource) {
      throw new DuskLedgerIdempotencyConflictError(
        `Source event ${common.sourceEventType}:${common.sourceEventId} was already used for another ledger entry.`,
      );
    }

    const requestWithSource = await prisma.duskLedgerReversalRequest.findUnique({
      where: {
        sourceEventType_sourceEventId: {
          sourceEventType: common.sourceEventType,
          sourceEventId: common.sourceEventId,
        },
      },
    });
    if (requestWithSource) {
      throw new DuskLedgerIdempotencyConflictError(
        `Source event ${common.sourceEventType}:${common.sourceEventId} was already used for another reversal.`,
      );
    }

    const priorReversal = await prisma.duskLedgerEntry.findUnique({ where: { reversalOfId: originalEntryId } });
    if (priorReversal) {
      throw new DuskLedgerAlreadyReversedError("The original ledger entry already has a reversal.");
    }
    const pendingForOriginal = await prisma.duskLedgerReversalRequest.findUnique({
      where: { originalEntryId },
    });
    if (pendingForOriginal) {
      throw new DuskLedgerReversalPendingError(
        "The original ledger entry already has a pending reversal review.",
      );
    }
    throw error;
  }

  private async runSerializable<T>(work: (tx: DuskLedgerTransaction) => Promise<T>): Promise<T> {
    for (let attempt = 1; attempt <= SERIALIZABLE_RETRY_LIMIT; attempt += 1) {
      try {
        return await prisma.$transaction(work, {
          isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
        });
      } catch (error) {
        if (!(isPrismaErrorCode(error, "P2034") || isPrismaErrorCode(error, "P2002")) || attempt === SERIALIZABLE_RETRY_LIMIT) {
          throw error;
        }
        await new Promise((resolve) => setTimeout(resolve, Math.floor(Math.random() * 10 * attempt)));
      }
    }
    throw new Error("Unreachable serializable transaction retry state.");
  }
}

function assertSamePendingReversalRequest(
  existing: DuskLedgerReversalRequest,
  requested: PreparedCommonLedgerInput,
  originalEntryId: string,
): void {
  if (
    existing.originalEntryId !== originalEntryId ||
    existing.sourceEventType !== requested.sourceEventType ||
    existing.sourceEventId !== requested.sourceEventId ||
    existing.policyVersion !== (requested.policyVersion ?? null) ||
    existing.actorIdentityId !== ("actorIdentityId" in requested ? requested.actorIdentityId : null) ||
    existing.reason !== requested.reason ||
    existing.guildId !== requested.guildId
  ) {
    throw new DuskLedgerIdempotencyConflictError(
      `Idempotency key ${requested.idempotencyKey} was already used for a different reversal request.`,
    );
  }
}

function assertSameReversalResolution(
  existing: DuskLedgerReversalResolution,
  resolutionType: DuskReversalResolutionType,
  actorIdentityId: string,
  reason: string,
): void {
  if (
    existing.resolutionType !== resolutionType ||
    existing.actorIdentityId !== actorIdentityId ||
    existing.reason !== reason
  ) {
    throw new DuskLedgerIdempotencyConflictError(
      `Reversal request ${existing.reversalRequestId} was already resolved with different review data.`,
    );
  }
}

export const duskLedgerService = new DuskLedgerService();
