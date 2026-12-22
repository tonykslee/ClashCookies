import { Prisma, PrismaClient } from "@prisma/client";
import type { BaseContestEntry, BaseContestEvent, BaseContestViolation } from "@prisma/client";
import {
  BaseContestError,
  BaseContestGateway,
  BaseContestService,
  lockContestEvent,
} from "./BaseContestService";
import { auditedErrors } from "./BaseContestRanking";

export const BASE_CONTEST_MAX_VIOLATIONS = 8;
export const BASE_CONTEST_MAX_RULE_LENGTH = 80;
export const BASE_CONTEST_MAX_EXPLANATION_LENGTH = 300;

export type EntryAudit = {
  event: BaseContestEvent;
  entry: BaseContestEntry;
  violations: BaseContestViolation[];
  /** Null until a judge completes the review of the current revision. */
  errors: number | null;
};

export type AuditOverview = {
  event: BaseContestEvent;
  eligible: number;
  unaudited: number[];
  unsynced: number[];
};

type AuditTarget = { guildId: string; contestName?: string | null; sequence: number; judgeUserId: string };

function cleanText(input: string, label: string, max: number): string {
  const text = input.replace(/\s+/g, " ").trim();
  if (!text || text.length > max) {
    throw new BaseContestError("INVALID_AUDIT", `A violation needs a ${label} of 1 to ${max} characters.`);
  }
  return text;
}

/**
 * Purpose: own judges' rule findings against the revision frozen at the submission deadline. Rule interpretation stays
 * with the judge; this only records it. Any change reopens the entry's review and drops the manual tie order.
 */
export class BaseContestAuditService {
  private readonly prisma: PrismaClient;
  private readonly now: () => Date;
  private readonly contests: BaseContestService;

  constructor(options: { prisma: PrismaClient; now?: () => Date }) {
    this.prisma = options.prisma;
    this.now = options.now ?? (() => new Date());
    // Only event resolution is borrowed; it never touches the forum gateway.
    this.contests = new BaseContestService({ prisma: options.prisma, gateway: {} as BaseContestGateway, now: this.now });
  }

  async addViolation(input: AuditTarget & { rule: string; explanation: string }): Promise<EntryAudit> {
    const rule = cleanText(input.rule, "rule", BASE_CONTEST_MAX_RULE_LENGTH);
    const explanation = cleanText(input.explanation, "explanation", BASE_CONTEST_MAX_EXPLANATION_LENGTH);
    return this.change(input, async (tx, event, entry) => {
      const all = await this.readViolations(tx, entry.id);
      const active = all.filter((v) => !v.removedAt && v.entryVersion === entry.version);
      if (active.some((v) => v.rule === rule && v.explanation === explanation)) {
        throw new BaseContestError("INVALID_AUDIT", "That violation is already recorded for this entry.");
      }
      if (active.length >= BASE_CONTEST_MAX_VIOLATIONS) {
        throw new BaseContestError("INVALID_AUDIT", `An entry holds at most ${BASE_CONTEST_MAX_VIOLATIONS} violations.`);
      }
      await tx.baseContestViolation.create({
        data: {
          entryId: entry.id,
          number: Math.max(0, ...all.map((v) => v.number)) + 1,
          entryVersion: entry.version,
          rule,
          explanation,
          judgeDiscordUserId: input.judgeUserId,
        },
      });
      await this.reopen(tx, event.id, entry.id);
    });
  }

  /** Purpose: withdraw a mistaken finding; the record is kept with who removed it. */
  async removeViolation(input: AuditTarget & { number: number }): Promise<EntryAudit> {
    return this.change(input, async (tx, event, entry) => {
      const removed = await tx.baseContestViolation.updateMany({
        where: { entryId: entry.id, number: input.number, removedAt: null },
        data: { removedAt: this.now(), removedByDiscordUserId: input.judgeUserId },
      });
      if (removed.count === 0) throw new BaseContestError("INVALID_AUDIT", "That entry has no violation with that number.");
      await this.reopen(tx, event.id, entry.id);
    });
  }

  /** Purpose: finish a review. The judge states the error count, so a clean entry needs an explicit zero. */
  async completeAudit(input: AuditTarget & { errors: number }): Promise<EntryAudit> {
    return this.change(input, async (tx, event, entry) => {
      const count = (await this.readViolations(tx, entry.id))
        .filter((v) => !v.removedAt && v.entryVersion === entry.version).length;
      if (input.errors !== count) {
        throw new BaseContestError(
          "INVALID_AUDIT",
          `Entry #${entry.sequence} has ${count} recorded ${count === 1 ? "violation" : "violations"}; pass \`errors:${count}\` to confirm the review.`,
        );
      }
      if (auditedErrors(entry) === count) return;
      await this.reopen(tx, event.id, entry.id);
      await tx.baseContestEntry.update({
        where: { id: entry.id },
        data: {
          auditedVersion: entry.version,
          auditedErrorCount: count,
          auditedByDiscordUserId: input.judgeUserId,
          auditedAt: this.now(),
        },
      });
    });
  }

  async getEntryAudit(input: Omit<AuditTarget, "judgeUserId">): Promise<EntryAudit> {
    const event = await this.resolveAuditEvent(input.guildId, input.contestName);
    return this.prisma.$transaction(async (tx) => {
      const locked = await this.lockAfterDeadline(tx, input.guildId, event.id);
      return this.describe(tx, locked, await this.readEntry(tx, locked.id, input.sequence));
    });
  }

  async getOverview(input: { guildId: string; contestName?: string | null }): Promise<AuditOverview> {
    const event = await this.resolveAuditEvent(input.guildId, input.contestName);
    return this.prisma.$transaction(async (tx) => {
      const locked = await this.lockAfterDeadline(tx, input.guildId, event.id);
      const entries = await tx.baseContestEntry.findMany({
        where: { eventId: locked.id, status: { not: "WITHDRAWN" } },
        orderBy: { sequence: "asc" },
      });
      return {
        event: locked,
        eligible: entries.length,
        unaudited: entries.filter((e) => auditedErrors(e) === null).map((e) => e.sequence),
        unsynced: entries.filter((e) => e.status === "PENDING" || e.syncedVersion < e.version).map((e) => e.sequence),
      };
    });
  }

  /** Purpose: without a name, prefer the single locked contest that is not yet being published. */
  private resolveAuditEvent(guildId: string, name?: string | null): Promise<BaseContestEvent> {
    return this.contests.resolveEvent(
      guildId,
      name,
      (event, nowMs) => event.submissionDeadline.getTime() <= nowMs && !event.resultsContent,
    );
  }

  private async change(
    input: AuditTarget,
    apply: (tx: Prisma.TransactionClient, event: BaseContestEvent, entry: BaseContestEntry) => Promise<void>,
  ): Promise<EntryAudit> {
    const event = await this.resolveAuditEvent(input.guildId, input.contestName);
    return this.prisma.$transaction(async (tx) => {
      const locked = await this.lockAfterDeadline(tx, input.guildId, event.id);
      if (locked.resultsContent) {
        throw new BaseContestError("RESULTS_LOCKED", "Results are published or being published; audits are final.");
      }
      const entry = await this.readEntry(tx, locked.id, input.sequence);
      // Adding, removing and completing all change the score, so no judge does any of them for their own entry.
      if (entry.ownerDiscordUserId === input.judgeUserId) {
        throw new BaseContestError("SELF_AUDIT", "You cannot audit your own entry. Another judge must review it.");
      }
      // The forum post is what the judge reads, so it must show the accepted revision.
      if (entry.status !== "PUBLISHED" || entry.syncedVersion < entry.version) {
        throw new BaseContestError(
          "AUDIT_NOT_OPEN",
          "That entry's forum post does not show the submitted revision yet. Use `/base-contest resolve` first.",
        );
      }
      await apply(tx, locked, entry);
      return this.describe(tx, locked, await this.readEntry(tx, locked.id, input.sequence));
    });
  }

  private async lockAfterDeadline(tx: Prisma.TransactionClient, guildId: string, eventId: string): Promise<BaseContestEvent> {
    const event = await lockContestEvent(tx, eventId);
    if (event.guildId !== guildId) throw new BaseContestError("EVENT_NOT_FOUND", "That contest no longer exists.");
    if (this.now().getTime() < event.submissionDeadline.getTime()) {
      throw new BaseContestError("AUDIT_NOT_OPEN", "Audits start after submissions lock.");
    }
    return event;
  }

  private async readEntry(tx: Prisma.TransactionClient, eventId: string, sequence: number): Promise<BaseContestEntry> {
    const entry = await tx.baseContestEntry.findUnique({ where: { eventId_sequence: { eventId, sequence } } });
    if (!entry || entry.status === "WITHDRAWN") {
      throw new BaseContestError("ENTRY_NOT_FOUND", "This contest has no eligible entry with that number.");
    }
    return entry;
  }

  private readViolations(tx: Prisma.TransactionClient, entryId: string): Promise<BaseContestViolation[]> {
    return tx.baseContestViolation.findMany({ where: { entryId }, orderBy: { number: "asc" } });
  }

  private async describe(tx: Prisma.TransactionClient, event: BaseContestEvent, entry: BaseContestEntry): Promise<EntryAudit> {
    const violations = (await this.readViolations(tx, entry.id))
      .filter((v) => !v.removedAt && v.entryVersion === entry.version);
    return { event, entry, violations, errors: auditedErrors(entry) };
  }

  private async reopen(tx: Prisma.TransactionClient, eventId: string, entryId: string): Promise<void> {
    await tx.baseContestEntry.update({
      where: { id: entryId },
      data: { auditedVersion: null, auditedErrorCount: null, auditedByDiscordUserId: null, auditedAt: null },
    });
    // Tie groups depend on the audits, so an order chosen before this change no longer means anything.
    await tx.baseContestEntry.updateMany({ where: { eventId }, data: { tiebreakOrder: null } });
  }
}
