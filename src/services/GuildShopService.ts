import { dozzleLog } from "../helper/dozzleLogger";
import { formatError } from "../helper/formatError";
import { prisma } from "../prisma";
import { duskEarningDigest } from "./DuskEarningPolicy";
import { duskLedgerService, DuskInsufficientBalanceError, DuskReservationStateError } from "./DuskLedgerService";
import { DuskMarketPurchaseClosedError, getDuskMarketPurchaseControl } from "./DuskMarketPurchaseControl";
import { assertDuskRewardPurchaseOpenInTx, checkDuskRewardAdmission } from "./duskRewards/admission";
import {
  DUSK_SECONDS_PER_DAY,
  duskRoleEffectKey,
  DuskTimedRoleGateway,
} from "./duskRewards/contracts";
import { createDuskGrant, findOpenDuskGrant } from "./duskRewards/grantStore";
import { isDuskRewardSaleApproved } from "./duskRewards/saleGate";
import { deliverShopRoleOrder, findShopOrderGrant, resolveShopRoleOrderByAdmin, ShopRoleOutcome } from "./duskRewards/shopRoleDelivery";

export const GUILD_SHOP_ITEM_LIMIT = 25;
export const GUILD_SHOP_PRICE_MAX = 100_000;
export const GUILD_SHOP_NAME_MAX = 60;
export const GUILD_SHOP_DAYS_MAX = 365;
export const GUILD_SHOP_SOURCE_EVENT_TYPE = "dusk-guild-shop";

type BoughtTerms = { purchaseId: string; itemName: string; price: number };

export type GuildShopBuyResult =
  /** A manual item: the price stays held until an administrator delivers or refunds it. */
  | (BoughtTerms & { status: "bought"; roleId: null; available: number })
  | (BoughtTerms & { status: ShopRoleOutcome; roleId: string; expiresAt: Date | null })
  | { status: "role_unavailable"; reason: string }
  /** "already_held": the member has the role. "already_active"/"order_open": this shop already sold it to them. */
  | { status: "unavailable" | "held" | "insufficient" | "not_enrolled" | "closed" | "already_held" | "already_active" | "order_open" };

export function listGuildShopItems(guildId: string) {
  return prisma.guildShopItem.findMany({
    where: { guildId, active: true },
    orderBy: [{ price: "asc" }, { name: "asc" }],
  });
}

export async function addGuildShopItem(input: {
  guildId: string;
  name: string;
  price: number;
  roleId?: string | null;
  /** Days a timed role lasts; absent or null is permanent. */
  durationDays?: number | null;
  createdBy?: string | null;
}): Promise<"added" | "invalid" | "duration_needs_role" | "limit_reached" | "duplicate"> {
  const name = input.name.replace(/\s+/g, " ").trim();
  const { guildId, price } = input;
  if (!name || name.length > GUILD_SHOP_NAME_MAX || !Number.isInteger(price) || price < 1 || price > GUILD_SHOP_PRICE_MAX) {
    return "invalid";
  }
  const durationDays = input.durationDays ?? null;
  if (durationDays !== null && (!Number.isInteger(durationDays) || durationDays < 1 || durationDays > GUILD_SHOP_DAYS_MAX)) {
    return "invalid";
  }
  if (durationDays !== null && !input.roleId) return "duration_needs_role";
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`guild-shop:${guildId}`}, 0))`;
    const items = await tx.guildShopItem.findMany({ where: { guildId, active: true }, select: { name: true } });
    if (items.some((item) => item.name.toLowerCase() === name.toLowerCase())) return "duplicate";
    if (items.length >= GUILD_SHOP_ITEM_LIMIT) return "limit_reached";
    await tx.guildShopItem.create({
      data: { guildId, name, price, roleId: input.roleId ?? null, durationDays, createdBy: input.createdBy ?? null },
    });
    return "added";
  });
}

/** Purpose: stop selling an item; purchases already made keep their own copy of its terms. */
export async function removeGuildShopItem(guildId: string, itemId: string, removedBy?: string): Promise<boolean> {
  const result = await prisma.guildShopItem.updateMany({
    where: { id: itemId, guildId, active: true },
    data: { active: false, removedBy: removedBy ?? null, removedAt: new Date() },
  });
  return result.count > 0;
}

/**
 * Purpose: hold the price and record the purchase in one transaction, so Duskits are never held without an order.
 * The Duskits are spent only on delivery. `requestKey` makes a replayed request charge once. A role item also
 * records its grant there, before Discord is asked for anything.
 */
export async function buyGuildShopItem(input: {
  guildId: string;
  discordUserId: string;
  itemId: string;
  requestKey: string;
  /** Required for role items. */
  roles?: DuskTimedRoleGateway;
}): Promise<GuildShopBuyResult> {
  const { guildId, discordUserId, roles } = input;
  const item = await prisma.guildShopItem.findFirst({ where: { id: input.itemId, guildId, active: true } });
  if (!item) return { status: "unavailable" };
  const { roleId, durationDays } = item;

  // The operator's approval for new timed sales. Orders already admitted never ask it.
  if (durationDays !== null && !isDuskRewardSaleApproved("timed-role")) return { status: "closed" };

  let databaseConfigured = false;
  if (roleId) {
    const admission = await checkDuskRewardAdmission({ guildId, discordUserId, requiresActiveRuntime: durationDays !== null });
    if (admission.status === "closed") {
      return { status: admission.reason === "held" || admission.reason === "not_enrolled" ? admission.reason : "closed" };
    }
    databaseConfigured = admission.databaseConfigured;
  } else {
    // The platform purchase hold covers server items too.
    const control = await getDuskMarketPurchaseControl(guildId);
    if (control !== "open" && control !== "uncontrolled") return { status: "held" };
  }

  const effect = roleId ? { guildId, discordUserId, effectKey: duskRoleEffectKey(roleId) } : null;
  const alreadyOpen = async (): Promise<GuildShopBuyResult | null> => {
    const grant = effect && (await findOpenDuskGrant(effect));
    return grant ? { status: grant.state === "ACTIVE" ? "already_active" : "order_open" } : null;
  };
  if (roleId) {
    const open = await alreadyOpen();
    if (open) return open;
    if (!roles) return { status: "role_unavailable", reason: "Roles can't be given out right now." };
    // Checked before charging: the role may have changed since it was added.
    const reason = await roles.grantProblem(roleId);
    if (reason) return { status: "role_unavailable", reason };
    const current = await roles.read(discordUserId, roleId);
    if (current === "present") return { status: "already_held" };
    if (current !== "absent") return { status: "role_unavailable", reason: "Your current Discord roles could not be checked." };
  }

  const key = duskEarningDigest(guildId, input.requestKey);
  let held: Awaited<ReturnType<typeof duskLedgerService.reserve>>;
  try {
    held = await duskLedgerService.reserve(
      {
        guildId,
        discordUserId,
        amount: item.price,
        sourceEventType: GUILD_SHOP_SOURCE_EVENT_TYPE,
        sourceEventId: key,
        idempotencyKey: `${GUILD_SHOP_SOURCE_EVENT_TYPE}:${key}`,
        reason: "Server shop purchase",
      },
      async (tx, reservation) => {
        const purchase = await tx.guildShopPurchase.create({
          data: {
            guildId,
            discordUserId,
            reservationId: reservation.id,
            itemId: item.id,
            itemName: item.name,
            price: item.price,
            roleId,
            durationDays,
          },
        });
        if (!effect) return;
        await createDuskGrant(tx, {
          ...effect,
          sourceType: "shop",
          sourceId: purchase.id,
          roleId,
          durationSeconds: durationDays ? durationDays * DUSK_SECONDS_PER_DAY : null,
          priceDuskits: item.price,
          reservationId: reservation.id,
        });
      },
      effect ? (tx) => assertDuskRewardPurchaseOpenInTx(guildId, tx, databaseConfigured) : undefined,
    );
  } catch (error) {
    // A concurrent purchase may have taken the slot or the funds first.
    const open = await alreadyOpen();
    if (open) return open;
    if (error instanceof DuskMarketPurchaseClosedError) return { status: "held" };
    if (error instanceof DuskInsufficientBalanceError) return { status: "insufficient" };
    throw error;
  }

  const purchase = await prisma.guildShopPurchase.findUniqueOrThrow({ where: { reservationId: held.reservation.id } });
  const terms = { purchaseId: purchase.id, itemName: purchase.itemName, price: purchase.price };
  if (!purchase.roleId) return { ...terms, status: "bought", roleId: null, available: held.available };

  const grant = await findShopOrderGrant(guildId, purchase.id);
  let status: ShopRoleOutcome = "pending";
  try {
    if (grant && roles) status = await deliverShopRoleOrder(grant, roles, "system");
  } catch (error) {
    // The hold and grant are recorded, so the scheduler finishes this; the buyer is told it is held.
    dozzleLog.error(`[guild-shop] event=delivery_failed guild=${guildId} purchase=${purchase.id} error=${formatError(error)}`);
  }
  dozzleLog.info(`[guild-shop] event=role_order guild=${guildId} purchase=${purchase.id} status=${status}`);
  const delivered = await findShopOrderGrant(guildId, purchase.id);
  return { ...terms, status, roleId: purchase.roleId, expiresAt: delivered?.expiresAt ?? null };
}

export function listPendingGuildShopPurchases(guildId: string, take = 25) {
  return prisma.guildShopPurchase.findMany({ where: { guildId, state: "PENDING" }, orderBy: { createdAt: "asc" }, take });
}

/** Purpose: spend (delivered) or return (refunded) a pending purchase's Duskits, together with its state. */
export async function resolveGuildShopPurchase(input: {
  guildId: string;
  purchaseId: string;
  outcome: "DELIVERED" | "REFUNDED";
  actorDiscordUserId: string;
  /** Required for role orders that have a grant. */
  roles?: DuskTimedRoleGateway;
}): Promise<"done" | "already_resolved" | "not_found" | "role_missing" | "may_arrive"> {
  const { guildId, outcome } = input;
  const purchase = await prisma.guildShopPurchase.findFirst({ where: { id: input.purchaseId, guildId } });
  if (!purchase) return "not_found";
  if (purchase.state !== "PENDING") return "already_resolved";
  // Orders made before role grants existed have none and are handled by hand.
  const grant = purchase.roleId ? await findShopOrderGrant(guildId, purchase.id) : null;
  if (grant) {
    if (!input.roles) return "role_missing";
    return resolveShopRoleOrderByAdmin(grant, outcome, input.roles, input.actorDiscordUserId);
  }
  const resolve = outcome === "DELIVERED" ? "settle" : "release";
  try {
    await duskLedgerService[resolve](
      { guildId, reservationId: purchase.reservationId, reason: outcome === "DELIVERED" ? "Shop item delivered" : "Shop purchase refunded" },
      async (tx) => {
        await tx.guildShopPurchase.update({
          where: { id: purchase.id },
          data: { state: outcome, resolvedAt: new Date(), resolvedBy: input.actorDiscordUserId },
        });
      },
    );
    return "done";
  } catch (error) {
    if (error instanceof DuskReservationStateError) return "already_resolved";
    throw error;
  }
}

/** The member's own orders still waiting, for their private inventory. */
export function listMemberPendingGuildShopPurchases(guildId: string, discordUserId: string, take = 10) {
  return prisma.guildShopPurchase.findMany({ where: { guildId, discordUserId, state: "PENDING" }, orderBy: { createdAt: "asc" }, take });
}
