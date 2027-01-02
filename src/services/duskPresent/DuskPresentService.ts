import { DuskLedgerTransactionType, DuskLevelPresentState, Prisma } from "@prisma/client";
import { prisma } from "../../prisma";
import {
  DuskLedgerAmbiguousOutcomeError,
  DuskLedgerValidationError,
  DuskLevelPresentAdmissionClosedError,
  duskLedgerService,
} from "../DuskLedgerService";
import { isValidDuskLevelPresentValues, type DiscordLevelPresentOpenRequest } from "../discordLeveling/contracts";
import { admitLevelPresentIssuance } from "./admission";

const PRESENT_SOURCE = "discord-level-present";

export type DuskPresentOpenResult =
  | { status: "opened" | "already-opened"; present: Prisma.DuskLevelPresentGetPayload<{ include: { ledgerEntry: true } }> }
  | { status: "not-found" | "blocked" | "uncertain"; reason: string };

type PresentLedger = Pick<typeof duskLedgerService, "recordDiscordLevelPresent">;
type PresentDatabase = Pick<typeof prisma, "duskLevelPresent">;

export type DuskPresentServiceOptions = {
  ledger?: PresentLedger;
  database?: PresentDatabase;
};

/** Read one present and its linked ledger evidence without changing either record. */
async function readPresent(presentId: string, db: PresentDatabase = prisma) {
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

/** Open fixed inventory only through the ledger's independently gated atomic settlement boundary. */
export class DuskPresentService {
  private readonly ledger: PresentLedger;
  private readonly database: PresentDatabase;

  constructor(options: DuskPresentServiceOptions = {}) {
    this.ledger = options.ledger ?? duskLedgerService;
    this.database = options.database ?? prisma;
  }

  async openPresent(request: DiscordLevelPresentOpenRequest): Promise<DuskPresentOpenResult> {
    if (request.earningHeld) return { status: "blocked", reason: "EARNING_HELD" };
    if (request.ledgerSourceEventType !== PRESENT_SOURCE || request.idempotencyKey !== `${PRESENT_SOURCE}:${request.presentId}`) {
      return { status: "blocked", reason: "INVALID_LEDGER_SOURCE" };
    }
    const admission = await admitLevelPresentIssuance(request.guildId);
    if (!admission.allowed) return { status: "blocked", reason: admission.reason };

    const present = await readPresent(request.presentId, this.database);
    if (!present || present.guildId !== request.guildId || present.identityId !== request.identityId) {
      return { status: "not-found", reason: "PRESENT_NOT_FOUND" };
    }
    if (!isValidDuskLevelPresentValues(present)) return { status: "blocked", reason: "INVALID_PRESENT_RECORD" };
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
      });
      const settled = await readPresent(present.id, this.database);
      if (!settled || !hasMatchingLedgerSettlement(settled)) {
        return { status: "uncertain", reason: "LEDGER_SETTLEMENT_REQUIRES_RECONCILIATION" };
      }
      return { status: mutation.duplicate ? "already-opened" : "opened", present: settled };
    } catch (error) {
      if (error instanceof DuskLevelPresentAdmissionClosedError) return { status: "blocked", reason: error.reason };
      if (error instanceof DuskLedgerValidationError) return { status: "blocked", reason: "INVALID_PRESENT" };
      if (error instanceof DuskLedgerAmbiguousOutcomeError) return { status: "uncertain", reason: "LEDGER_SETTLEMENT_REQUIRES_RECONCILIATION" };
      throw error;
    }
  }
}

export const duskPresentService = new DuskPresentService();
