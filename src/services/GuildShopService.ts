import { prisma } from "../prisma";
import { duskEarningDigest } from "./DuskEarningPolicy";
import { duskLedgerService, DuskInsufficientBalanceError, DuskReservationStateError } from "./DuskLedgerService";
import { getDuskMarketPurchaseControl } from "./DuskMarketPurchaseControl";

export const GUILD_SHOP_ITEM_LIMIT = 25;
export const GUILD_SHOP_PRICE_MAX = 100_000;
export const GUILD_SHOP_NAME_MAX = 60;
export const GUILD_SHOP_SOURCE_EVENT_TYPE = "dusk-guild-shop";

export type GuildShopBuyResult =
  | { status: "bought"; purchaseId: string; itemName: string; price: number; roleId: string | null; available: number }
  | { status: "unavailable" | "held" | "insufficient" };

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
}): Promise<"added" | "invalid" | "limit_reached" | "duplicate"> {
  const name = input.name.replace(/\s+/g, " ").trim();
  const { guildId, price } = input;
  if (!name || name.length > GUILD_SHOP_NAME_MAX || !Number.isInteger(price) || price < 1 || price > GUILD_SHOP_PRICE_MAX) {
    return "invalid";
  }
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`guild-shop:${guildId}`}, 0))`;
    const items = await tx.guildShopItem.findMany({ where: { guildId, active: true }, select: { name: true } });
    if (items.some((item) => item.name.toLowerCase() === name.toLowerCase())) return "duplicate";
    if (items.length >= GUILD_SHOP_ITEM_LIMIT) return "limit_reached";
    await tx.guildShopItem.create({ data: { guildId, name, price, roleId: input.roleId ?? null } });
    return "added";
  });
}

/** Purpose: stop selling an item; purchases already made keep their own copy of its terms. */
export async function removeGuildShopItem(guildId: string, itemId: string): Promise<boolean> {
  const result = await prisma.guildShopItem.updateMany({ where: { id: itemId, guildId, active: true }, data: { active: false } });
  return result.count > 0;
}

/**
 * Purpose: hold the price and record the purchase in one transaction, so Duskits are never held without an order.
 * The Duskits are spent only on delivery. `requestKey` makes a replayed request charge once.
 */
export async function buyGuildShopItem(input: {
  guildId: string;
  discordUserId: string;
  itemId: string;
  requestKey: string;
}): Promise<GuildShopBuyResult> {
  const { guildId, discordUserId } = input;
  const item = await prisma.guildShopItem.findFirst({ where: { id: input.itemId, guildId, active: true } });
  if (!item) return { status: "unavailable" };
  // The platform purchase hold covers server items too.
  const control = await getDuskMarketPurchaseControl(guildId);
  if (control !== "open" && control !== "uncontrolled") return { status: "held" };

  const key = duskEarningDigest(guildId, input.requestKey);
  try {
    const held = await duskLedgerService.reserve(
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
        await tx.guildShopPurchase.create({
          data: {
            guildId,
            discordUserId,
            reservationId: reservation.id,
            itemName: item.name,
            price: item.price,
            roleId: item.roleId,
          },
        });
      },
    );
    const purchase = await prisma.guildShopPurchase.findUniqueOrThrow({ where: { reservationId: held.reservation.id } });
    return {
      status: "bought",
      purchaseId: purchase.id,
      itemName: purchase.itemName,
      price: purchase.price,
      roleId: purchase.roleId,
      available: held.available,
    };
  } catch (error) {
    if (error instanceof DuskInsufficientBalanceError) return { status: "insufficient" };
    throw error;
  }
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
}): Promise<"done" | "already_resolved" | "not_found"> {
  const { guildId, outcome } = input;
  const purchase = await prisma.guildShopPurchase.findFirst({ where: { id: input.purchaseId, guildId } });
  if (!purchase) return "not_found";
  if (purchase.state !== "PENDING") return "already_resolved";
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
