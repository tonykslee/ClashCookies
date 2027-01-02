/**
 * Purpose: finish, end and remove server shop role orders from Discord evidence. The price is spent only
 * after a fresh read shows the role, and returned only when Dusk's request certainly cannot deliver it.
 * Only `deliverShopRoleOrder` ever sends the role.
 */
import { DuskRewardGrant } from "@prisma/client";
import { prisma } from "../../prisma";
import { DuskReservationStateError, duskLedgerService } from "../DuskLedgerService";
import { DuskGrantStep, duskRoleEffectKey, DuskTimedRoleGateway } from "./contracts";
import {
  activateDuskGrant,
  claimDuskGrantAttempt,
  DuskGrantTransitionError,
  endDuskGrant,
  failDuskGrant,
  findOpenDuskGrant,
  recordDuskGrantRejected,
} from "./grantStore";

/** "pending" keeps the Duskits held: the role may still arrive. */
export type ShopRoleOutcome = "delivered" | "pending" | "not_delivered";

export function findShopOrderGrant(guildId: string, purchaseId: string): Promise<DuskRewardGrant | null> {
  return prisma.duskRewardGrant.findFirst({ where: { guildId, sourceType: "shop", sourceId: purchaseId } });
}

const reload = (id: string) => prisma.duskRewardGrant.findUniqueOrThrow({ where: { id } });

const outcomeOf = (grant: DuskRewardGrant): ShopRoleOutcome =>
  grant.state === "PENDING" ? "pending" : grant.state === "FAILED" ? "not_delivered" : "delivered";

/** Nothing was sent, or Discord refused the one request: Dusk's grant can no longer arrive. */
const cannotArrive = (grant: DuskRewardGrant): "never_attempted" | "rejected" | null =>
  grant.grantRejectedAt ? "rejected" : grant.grantAttemptedAt ? null : "never_attempted";

/** Spends or returns the hold together with the order and grant. False when another caller got there first. */
async function resolveOrder(
  grant: DuskRewardGrant,
  state: "DELIVERED" | "REFUNDED",
  actorDiscordUserId: string,
  reason: string,
): Promise<boolean> {
  const input = { guildId: grant.guildId, reservationId: grant.reservationId!, reason };
  try {
    await duskLedgerService[state === "DELIVERED" ? "settle" : "release"](input, async (tx) => {
      if (state === "DELIVERED") await activateDuskGrant(tx, grant.id);
      else await failDuskGrant(tx, grant.id, cannotArrive(grant)!, reason);
      const updated = await tx.guildShopPurchase.updateMany({
        where: { id: grant.sourceId, guildId: grant.guildId, state: "PENDING" },
        data: { state, resolvedAt: new Date(), resolvedBy: actorDiscordUserId },
      });
      if (updated.count !== 1) throw new DuskGrantTransitionError("The order is no longer pending.");
    });
    return true;
  } catch (error) {
    if (error instanceof DuskReservationStateError || error instanceof DuskGrantTransitionError) return false;
    throw error;
  }
}

/** Purpose: resolve a pending order from what is already recorded and a fresh read. Sends nothing. */
async function finishShopRoleOrder(
  grantId: string,
  roles: DuskTimedRoleGateway,
  actorDiscordUserId: string,
): Promise<ShopRoleOutcome> {
  const grant = await reload(grantId);
  if (grant.state !== "PENDING") return outcomeOf(grant);
  if (cannotArrive(grant)) {
    // A role seen now was given some other way, so it is neither charged for nor ever removed.
    await resolveOrder(grant, "REFUNDED", actorDiscordUserId, "The role was not given");
  } else if ((await roles.read(grant.discordUserId, grant.roleId!)) === "present") {
    await resolveOrder(grant, "DELIVERED", actorDiscordUserId, "Role delivery verified");
  }
  return outcomeOf(await reload(grantId));
}

/** Purpose: send the role once for a new order, then resolve it. Safe to repeat: only one call ever sends. */
export async function deliverShopRoleOrder(
  grant: DuskRewardGrant,
  roles: DuskTimedRoleGateway,
  actorDiscordUserId: string,
): Promise<ShopRoleOutcome> {
  if (grant.state !== "PENDING") return outcomeOf(grant);
  if (await claimDuskGrantAttempt(grant.id)) {
    if ((await roles.grant(grant.discordUserId, grant.roleId!)) === "rejected") await recordDuskGrantRejected(grant.id);
  }
  return finishShopRoleOrder(grant.id, roles, actorDiscordUserId);
}

export async function reconcileShopRoleOrder(
  grant: DuskRewardGrant,
  roles: DuskTimedRoleGateway,
  actorDiscordUserId: string,
): Promise<DuskGrantStep> {
  const outcome = await finishShopRoleOrder(grant.id, roles, actorDiscordUserId);
  return outcome === "pending" ? { status: "retry", problem: "role delivery is not confirmed" } : { status: "done" };
}

/**
 * Purpose: an administrator's answer for a pending role order, held to the same evidence. Delivering needs
 * the role on the member; refunding needs proof that Dusk's request cannot still deliver it.
 */
export async function resolveShopRoleOrderByAdmin(
  grant: DuskRewardGrant,
  outcome: "DELIVERED" | "REFUNDED",
  roles: DuskTimedRoleGateway,
  actorDiscordUserId: string,
): Promise<"done" | "already_resolved" | "role_missing" | "may_arrive"> {
  if (grant.state !== "PENDING") return "already_resolved";
  if (outcome === "DELIVERED") {
    if ((await roles.read(grant.discordUserId, grant.roleId!)) !== "present") return "role_missing";
  } else if (!cannotArrive(grant)) {
    return "may_arrive";
  }
  const reason = outcome === "DELIVERED" ? "Shop item delivered" : "Shop purchase refunded";
  if (await resolveOrder(grant, outcome, actorDiscordUserId, reason)) return "done";
  // A delivery may have started between the read above and the refund.
  return (await reload(grant.id)).state === "PENDING" ? "may_arrive" : "already_resolved";
}

/**
 * Purpose: remove a timed role at its expiry. Ends the grant only once a read shows the role is gone. A role
 * that has since gained power, or that something else now uses, is left for an administrator to look at.
 */
export async function expireShopRoleGrant(
  grant: DuskRewardGrant,
  roles: DuskTimedRoleGateway,
  now: Date,
): Promise<DuskGrantStep> {
  const roleId = grant.roleId!;
  let role = await roles.read(grant.discordUserId, roleId);
  if (role === "present") {
    const problem = await roles.grantProblem(roleId);
    if (problem) return { status: "retry", problem };
    await roles.remove(grant.discordUserId, roleId);
    role = await roles.read(grant.discordUserId, roleId);
  }
  if (role === "present") return { status: "retry", problem: "the role could not be removed" };
  if (role === "unknown") return { status: "retry", problem: "the member's roles could not be read" };
  await endDuskGrant({ id: grant.id, outcome: "EXPIRED", reason: "The purchased time ended", now });
  return { status: "done" };
}

/** Timed roles past their time that are still on the member, with why, for an administrator. */
export function listShopRolesAwaitingRemoval(guildId: string, now = new Date(), take = 10): Promise<DuskRewardGrant[]> {
  return prisma.duskRewardGrant.findMany({
    where: { guildId, sourceType: "shop", state: "ACTIVE", expiresAt: { lte: now }, lastProblem: { not: null } },
    orderBy: { expiresAt: "asc" },
    take,
  });
}

/** Purpose: let an administrator close a role purchase whose role is gone, so the member can buy it again. */
export async function revokeShopRoleGrant(input: {
  guildId: string;
  discordUserId: string;
  roleId: string;
  actorDiscordUserId: string;
  roles: DuskTimedRoleGateway;
}): Promise<"ended" | "not_found" | "pending" | "role_present" | "unverified"> {
  const grant = await findOpenDuskGrant({
    guildId: input.guildId,
    discordUserId: input.discordUserId,
    effectKey: duskRoleEffectKey(input.roleId),
  });
  if (!grant || grant.sourceType !== "shop") return "not_found";
  if (grant.state === "PENDING") return "pending";
  const role = await input.roles.read(input.discordUserId, input.roleId);
  if (role === "present") return "role_present";
  if (role === "unknown") return "unverified";
  const ended = await endDuskGrant({
    id: grant.id,
    outcome: "REVOKED",
    reason: "Ended by an administrator",
    endedByUserId: input.actorDiscordUserId,
  });
  return ended ? "ended" : "not_found";
}
