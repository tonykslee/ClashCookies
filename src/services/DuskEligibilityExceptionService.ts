import { prisma } from "../prisma";
import { duskLedgerService } from "./DuskLedgerService";
import { isDuskEligibilityRuleId, type DuskEligibilityRuleId } from "./DuskGuildEconomySettings";

/**
 * Member-scoped Market eligibility exceptions: an append-only log whose newest event per rule decides.
 * An exception covers one configurable rule for one member of one guild and never expires. Account,
 * enrollment, ledger and fulfillment safeguards are not rules, so none can be excepted.
 */

export const DUSK_EXCEPTION_REASON_MAX = 300;

export type DuskEligibilityException = {
  ruleId: DuskEligibilityRuleId;
  action: "GRANT" | "REMOVE";
  reason: string;
  actorIdentityId: string;
  createdAt: Date;
};

export type DuskEligibilityExceptionResult = "saved" | "unchanged" | "not_enrolled";

const identityOf = async (discordUserId: string): Promise<string | null> =>
  (await prisma.duskIdentityBinding.findUnique({ where: { discordUserId }, select: { identityId: true } }))?.identityId ?? null;

/** Newest first; bounded because a member only has a handful of rules to change. */
export async function listDuskEligibilityExceptionEvents(guildId: string, discordUserId: string, limit = 200): Promise<DuskEligibilityException[]> {
  const identityId = await identityOf(discordUserId);
  if (!identityId) return [];
  const rows = await prisma.duskEligibilityExceptionEvent.findMany({
    where: { guildId, identityId },
    orderBy: { id: "desc" },
    take: limit,
  });
  return rows.flatMap((row) =>
    isDuskEligibilityRuleId(row.ruleId) && (row.action === "GRANT" || row.action === "REMOVE")
      ? [{ ruleId: row.ruleId, action: row.action, reason: row.reason, actorIdentityId: row.actorIdentityId, createdAt: row.createdAt }]
      : [],
  );
}

export async function activeDuskEligibilityExceptions(guildId: string, discordUserId: string): Promise<Map<DuskEligibilityRuleId, DuskEligibilityException>> {
  const identityId = await identityOf(discordUserId);
  const active = new Map<DuskEligibilityRuleId, DuskEligibilityException>();
  if (!identityId) return active;
  const rows = await prisma.duskEligibilityExceptionEvent.findMany({
    where: { guildId, identityId },
    distinct: ["ruleId"],
    orderBy: { id: "desc" },
  });
  for (const row of rows) {
    if (row.action !== "GRANT" || !isDuskEligibilityRuleId(row.ruleId)) continue;
    active.set(row.ruleId, { ruleId: row.ruleId, action: "GRANT", reason: row.reason, actorIdentityId: row.actorIdentityId, createdAt: row.createdAt });
  }
  return active;
}

/** Append one grant or removal; repeating the current state or the same request records nothing. */
export async function setDuskEligibilityException(input: {
  guildId: string;
  discordUserId: string;
  ruleId: DuskEligibilityRuleId;
  action: "GRANT" | "REMOVE";
  reason: string;
  actorDiscordUserId: string;
  requestId: string;
}): Promise<DuskEligibilityExceptionResult> {
  const guildId = input.guildId.trim();
  const reason = input.reason.trim();
  if (!guildId || !input.requestId) throw new Error("a guild and request are required");
  if (!isDuskEligibilityRuleId(input.ruleId)) throw new Error("unknown eligibility rule");
  if (!reason || reason.length > DUSK_EXCEPTION_REASON_MAX) throw new Error("a reason is required");
  const identityId = await identityOf(input.discordUserId);
  if (!identityId) return "not_enrolled";
  const actorIdentityId = await duskLedgerService.ensureIdentity(input.actorDiscordUserId);
  return prisma.$transaction(async (tx) => {
    const key = `dusk-eligibility-exception:${guildId}:${identityId}:${input.ruleId}`;
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${key}))`;
    if (await tx.duskEligibilityExceptionEvent.findUnique({ where: { requestId: input.requestId } })) return "unchanged";
    const latest = await tx.duskEligibilityExceptionEvent.findFirst({
      where: { guildId, identityId, ruleId: input.ruleId },
      orderBy: { id: "desc" },
    });
    if ((latest?.action === "GRANT") === (input.action === "GRANT")) return "unchanged";
    await tx.duskEligibilityExceptionEvent.create({
      data: { guildId, identityId, ruleId: input.ruleId, action: input.action, reason, actorIdentityId, requestId: input.requestId },
    });
    return "saved";
  });
}
