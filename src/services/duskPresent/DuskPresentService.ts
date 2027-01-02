import { DuskLedgerTransactionType, DuskLevelPresentState, Prisma } from "@prisma/client";
import { randomInt } from "node:crypto";
import { prisma } from "../../prisma";
import {
  DiscordLevelPresentIssueRequest,
  DiscordLevelPresentOpenRequest,
  DUSK_DISCORD_LEVEL_PRIVACY_READY,
  DISCORD_LEVEL_PRESENT_POLICY_VERSION,
  evaluateLevelPresentEligibility,
} from "../discordLeveling/contracts";
import { duskEarningWeekStart, isDuskEarningRuntime } from "../DuskEarningPolicy";
import {
  DuskLedgerAmbiguousOutcomeError,
  DuskLedgerIdempotencyConflictError,
  DuskLedgerValidationError,
  duskLedgerService,
} from "../DuskLedgerService";
import { DuskEarningControlClosedError } from "../DuskEarningRuntimeControl";

const MAX_WEEKLY_PRESENT_CAP = 3;
const PRESENT_SOURCE = "discord-level-present";

export type DuskPresentIssueResult =
  | { status: "issued" | "already-issued"; present: Prisma.DuskLevelPresentGetPayload<Record<string, never>> }
  | { status: "not-eligible" | "blocked"; reason: string };

export type DuskPresentOpenResult =
  | { status: "opened" | "already-opened"; present: Prisma.DuskLevelPresentGetPayload<{ include: { ledgerEntry: true } }> }
  | { status: "not-found" | "blocked" | "uncertain"; reason: string };

type PresentLedger = Pick<typeof duskLedgerService, "recordDiscordLevelPresent">;
type PresentDatabase = Pick<typeof prisma, "$transaction" | "discordLevelMilestone" | "duskLevelPresent" | "duskGuildEnrollment">;

export type DuskPresentServiceOptions = {
  ledger?: PresentLedger;
  database?: PresentDatabase;
  sampleReward?: () => number;
};

/** Read one present and its linked ledger evidence without changing either record. */
async function readPresent(presentId: string, db: Pick<typeof prisma, "duskLevelPresent"> = prisma) {
  return db.duskLevelPresent.findUnique({ where: { id: presentId }, include: { ledgerEntry: true } });
}

/** Require the opened state to link the exact earning entry for this fixed present. */
function hasMatchingLedgerSettlement(present: NonNullable<Awaited<ReturnType<typeof readPresent>>>): boolean {
  const entry = present.ledgerEntry;
  return Boolean(
    present.state === DuskLevelPresentState.OPENED && present.ledgerEntryId && entry &&
    entry.id === present.ledgerEntryId && entry.guildId === present.guildId &&
    entry.beneficiaryIdentityId === present.identityId && entry.transactionType === DuskLedgerTransactionType.EARNING &&
    entry.amount === present.rewardAmount && entry.sourceEventType === PRESENT_SOURCE &&
    entry.sourceEventId === present.id && entry.idempotencyKey === `${PRESENT_SOURCE}:${present.id}`
  );
}

/** Restrict a sampled present reward to the approved integer range. */
function isValidReward(amount: number): boolean {
  return Number.isSafeInteger(amount) && amount >= 1 && amount <= 10;
}

/** Issues immutable gifts and settles them through DuskLedgerService only. */
export class DuskPresentService {
  private readonly ledger: PresentLedger;
  private readonly database: PresentDatabase;
  private readonly sampleReward: () => number;

  constructor(options: DuskPresentServiceOptions = {}) {
    this.ledger = options.ledger ?? duskLedgerService;
    this.database = options.database ?? prisma;
    this.sampleReward = options.sampleReward ?? (() => randomInt(1, 11));
  }

  /** A durable L2 crossing can issue at most one fixed gift, using the existing Monday UTC bucket. */
  async issuePresent(request: DiscordLevelPresentIssueRequest): Promise<DuskPresentIssueResult> {
    const effectivePrivacyReady = request.privacyLifecycleVerified && DUSK_DISCORD_LEVEL_PRIVACY_READY;
    const initial = evaluateLevelPresentEligibility({
      ...request,
      crossingAt: request.milestone.reachedAt,
      privacyLifecycleVerified: effectivePrivacyReady,
    });
    if (!initial.eligible) {
      return {
        status: initial.reason === "PRIVACY_LIFECYCLE_UNVERIFIED" ? "blocked" : "not-eligible",
        reason: initial.reason,
      };
    }
    if (!isDuskEarningRuntime()) return { status: "blocked", reason: "RUNTIME_CANNOT_WRITE" };
    if (!Number.isSafeInteger(request.weeklyCap) || request.weeklyCap < 0 || request.weeklyCap > MAX_WEEKLY_PRESENT_CAP) {
      return { status: "blocked", reason: "INVALID_WEEKLY_ISSUANCE_CAP" };
    }

    try {
      return await this.database.$transaction(async (tx) => {
      const lockKey = `dusk-level-present:${request.milestone.guildId}:${request.milestone.identityId}`;
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${lockKey}))`;
      const milestone = await tx.discordLevelMilestone.findUnique({
        where: {
          guildId_identityId_level: {
            guildId: request.milestone.guildId,
            identityId: request.milestone.identityId,
            level: request.milestone.level,
          },
        },
      });
      if (!milestone || milestone.crossingXp !== request.milestone.crossingXp ||
        milestone.reachedAt.getTime() !== request.milestone.reachedAt.getTime() ||
        milestone.curveVersion !== request.milestone.curveVersion) {
        return { status: "not-eligible", reason: "MILESTONE_NOT_FOUND" } as const;
      }

      const existing = await tx.duskLevelPresent.findUnique({ where: { milestoneId: milestone.id } });
      if (existing) return { status: "already-issued", present: existing } as const;
      if (milestone.presentOutcome !== "PRESENT_ISSUED") {
        return { status: "not-eligible", reason: milestone.presentOutcome } as const;
      }

      const enrollment = await tx.duskGuildEnrollment.findUnique({
        where: { guildId_identityId: { guildId: milestone.guildId, identityId: milestone.identityId } },
        select: { enrolledAt: true },
      });
      const weekStart = duskEarningWeekStart(milestone.reachedAt);
      if (milestone.presentWeekStart && milestone.presentWeekStart.getTime() !== weekStart.getTime()) {
        return { status: "blocked", reason: "MILESTONE_WEEK_MISMATCH" } as const;
      }
      const cap = milestone.presentCapSnapshot ?? request.weeklyCap;
      if (!Number.isSafeInteger(cap) || cap < 0 || cap > MAX_WEEKLY_PRESENT_CAP || cap !== request.weeklyCap) {
        return { status: "blocked", reason: "MILESTONE_CAP_MISMATCH" } as const;
      }
      const bucket = await tx.duskLevelPresentWeek.upsert({
        where: { guildId_identityId_weekStart: { guildId: milestone.guildId, identityId: milestone.identityId, weekStart } },
        create: { guildId: milestone.guildId, identityId: milestone.identityId, weekStart, issuedCount: 0 },
        update: {},
        select: { issuedCount: true },
      });
      const inventoryCount = await tx.duskLevelPresent.count({
        where: { guildId: milestone.guildId, identityId: milestone.identityId, issuedWeekStart: weekStart },
      });
      if (inventoryCount !== bucket.issuedCount) {
        return { status: "blocked", reason: "ISSUANCE_COUNTER_MISMATCH" } as const;
      }
      const eligibility = evaluateLevelPresentEligibility({
        presentsEnabled: request.presentsEnabled,
        crossingAt: milestone.reachedAt,
        enrolledAt: enrollment?.enrolledAt ?? null,
        weeklyCap: cap,
        issuedThisWeek: bucket.issuedCount,
        earningHeld: request.earningHeld,
        privacyLifecycleVerified: effectivePrivacyReady,
      });
      if (!eligibility.eligible) {
        if (eligibility.reason === "WEEKLY_ISSUANCE_CAP") {
          await tx.discordLevelMilestone.update({
            where: { id: milestone.id },
            data: { presentOutcome: "WEEKLY_ISSUANCE_CAP" },
          });
        }
        return { status: "not-eligible", reason: eligibility.reason } as const;
      }

      const rewardAmount = this.sampleReward();
      if (!isValidReward(rewardAmount)) throw new DuskLedgerValidationError("The present reward sampler returned an invalid amount.");
      const incremented = await tx.duskLevelPresentWeek.updateMany({
        where: {
          guildId: milestone.guildId,
          identityId: milestone.identityId,
          weekStart,
          issuedCount: { lt: cap },
        },
        data: { issuedCount: { increment: 1 } },
      });
      if (incremented.count !== 1) {
        await tx.discordLevelMilestone.update({ where: { id: milestone.id }, data: { presentOutcome: "WEEKLY_ISSUANCE_CAP" } });
        return { status: "not-eligible", reason: "WEEKLY_ISSUANCE_CAP" } as const;
      }

      const present = await tx.duskLevelPresent.create({
        data: {
          guildId: milestone.guildId,
          identityId: milestone.identityId,
          level: milestone.level,
          milestoneId: milestone.id,
          rewardAmount,
          policyVersion: DISCORD_LEVEL_PRESENT_POLICY_VERSION,
          issuedWeekStart: weekStart,
        },
      });
      return { status: "issued", present } as const;
      }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
    } catch (error) {
      if (typeof error === "object" && error !== null && "code" in error && error.code === "P2002") {
        const present = await this.database.duskLevelPresent.findUnique({
          where: {
            guildId_identityId_level: {
              guildId: request.milestone.guildId,
              identityId: request.milestone.identityId,
              level: request.milestone.level,
            },
          },
        });
        if (present) return { status: "already-issued", present };
      }
      throw error;
    }
  }

  /** The owning identity, fixed amount and hold are checked before one atomic ledger claim/open. */
  async openPresent(request: DiscordLevelPresentOpenRequest): Promise<DuskPresentOpenResult> {
    if (request.earningHeld) return { status: "blocked", reason: "EARNING_HELD" };
    if (!DUSK_DISCORD_LEVEL_PRIVACY_READY) return { status: "blocked", reason: "PRIVACY_LIFECYCLE_UNVERIFIED" };
    if (request.ledgerSourceEventType !== PRESENT_SOURCE || request.idempotencyKey !== `${PRESENT_SOURCE}:${request.presentId}`) {
      return { status: "blocked", reason: "INVALID_LEDGER_SOURCE" };
    }
    const present = await readPresent(request.presentId, this.database);
    if (!present || present.guildId !== request.guildId || present.identityId !== request.identityId) {
      return { status: "not-found", reason: "PRESENT_NOT_FOUND" };
    }
    if (present.state === DuskLevelPresentState.OPENED) {
      return hasMatchingLedgerSettlement(present)
        ? { status: "already-opened", present }
        : { status: "uncertain", reason: "LEDGER_SETTLEMENT_REQUIRES_RECONCILIATION" };
    }

    try {
      const mutation = await this.ledger.recordDiscordLevelPresent({
        guildId: present.guildId,
        identityId: present.identityId,
        presentId: present.id,
        amount: present.rewardAmount,
        idempotencyKey: `${PRESENT_SOURCE}:${present.id}`,
        onApply: async (tx, entry) => {
          const opened = await tx.duskLevelPresent.updateMany({
            where: {
              id: present.id,
              guildId: present.guildId,
              identityId: present.identityId,
              state: DuskLevelPresentState.UNOPENED,
              ledgerEntryId: null,
            },
            data: {
              state: DuskLevelPresentState.OPENED,
              openedAt: new Date(),
              ledgerEntryId: entry.id,
            },
          });
          if (opened.count !== 1) throw new DuskLedgerIdempotencyConflictError("The present was already opened by another ledger operation.");
        },
      });
      const settled = await readPresent(present.id, this.database);
      if (!settled || !hasMatchingLedgerSettlement(settled)) {
        return { status: "uncertain", reason: "LEDGER_SETTLEMENT_REQUIRES_RECONCILIATION" };
      }
      return { status: mutation.duplicate ? "already-opened" : "opened", present: settled };
    } catch (error) {
      if (error instanceof DuskEarningControlClosedError) return { status: "blocked", reason: "EARNING_HELD" };
      if (error instanceof DuskLedgerAmbiguousOutcomeError) return { status: "uncertain", reason: "LEDGER_SETTLEMENT_REQUIRES_RECONCILIATION" };
      throw error;
    }
  }
}

export const duskPresentService = new DuskPresentService();
