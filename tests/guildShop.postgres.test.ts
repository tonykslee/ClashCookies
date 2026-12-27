import { PermissionFlagsBits } from "discord.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "../src/prisma";

/** Built from migration SQL (see scripts/verify-postgres-suites.sh): reservations are guarded by triggers. */
const databaseUrl = process.env.GUILD_SHOP_PG_TEST_URL;
if (databaseUrl) process.env.DATABASE_URL = databaseUrl;

describe.skipIf(!databaseUrl)("server Duskit shop", () => {
  const GUILD = "500000000000000005";
  const USER = "600000000000000006";
  const balance = async () => (await import("../src/services/DuskLedgerService")).duskLedgerService.getBalanceSummary(GUILD, USER);

  beforeAll(async () => {
    await prisma.guildShopItem.deleteMany();
    await prisma.guildShopPurchase.deleteMany();
    const { duskLedgerService } = await import("../src/services/DuskLedgerService");
    await duskLedgerService.ensureIdentity(USER);
    await duskLedgerService.recordEarning({
      guildId: GUILD, discordUserId: USER, amount: 30, sourceEventType: "test", sourceEventId: "seed",
      idempotencyKey: "shop-test-seed", reason: "seed",
    });
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it("holds the price once, then spends it on delivery or returns it on refund", async () => {
    const shop = await import("../src/services/GuildShopService");
    expect(await shop.addGuildShopItem({ guildId: GUILD, name: "War MVP", price: 20 })).toBe("added");
    expect(await shop.addGuildShopItem({ guildId: GUILD, name: "war mvp", price: 1 })).toBe("duplicate");
    expect(await shop.addGuildShopItem({ guildId: GUILD, name: "Free", price: 0 })).toBe("invalid");
    const [item] = await shop.listGuildShopItems(GUILD);
    const buy = (requestKey: string) => shop.buyGuildShopItem({ guildId: GUILD, discordUserId: USER, itemId: item.id, requestKey });

    const first = await buy("interaction-1");
    expect(await buy("interaction-1")).toMatchObject({ status: "bought", purchaseId: (first as { purchaseId: string }).purchaseId });
    expect(await balance()).toEqual({ balance: 30, reserved: 20, available: 10 });
    expect(await buy("interaction-2")).toEqual({ status: "insufficient" });
    expect(await prisma.guildShopPurchase.count()).toBe(1);

    const resolve = (outcome: "DELIVERED" | "REFUNDED", guildId = GUILD) =>
      shop.resolveGuildShopPurchase({ guildId, purchaseId: (first as { purchaseId: string }).purchaseId, outcome, actorDiscordUserId: USER });
    expect(await resolve("REFUNDED", "700000000000000007")).toBe("not_found");
    expect(await resolve("REFUNDED")).toBe("done");
    expect(await resolve("DELIVERED")).toBe("already_resolved");
    expect(await balance()).toEqual({ balance: 30, reserved: 0, available: 30 });

    const second = (await buy("interaction-3")) as { purchaseId: string };
    expect(await shop.resolveGuildShopPurchase({ guildId: GUILD, purchaseId: second.purchaseId, outcome: "DELIVERED", actorDiscordUserId: USER })).toBe("done");
    expect(await balance()).toEqual({ balance: 10, reserved: 0, available: 10 });
    expect(await shop.removeGuildShopItem(GUILD, item.id)).toBe(true);
    expect(await buy("interaction-4")).toEqual({ status: "unavailable" });
  });

  it("never sells a role that could control the server", async () => {
    const { isSellableRole } = await import("../src/commands/GuildShop");
    const role = (permissions: bigint[], extra = {}) => ({
      id: "1", guild: { id: GUILD }, managed: false, editable: true,
      permissions: { has: (flag: bigint) => permissions.includes(flag) }, ...extra,
    }) as never;
    expect(isSellableRole(role([]))).toBe(true);
    expect(isSellableRole(role([PermissionFlagsBits.Administrator]))).toBe(false);
    expect(isSellableRole(role([PermissionFlagsBits.BanMembers]))).toBe(false);
    expect(isSellableRole(role([], { managed: true }))).toBe(false);
    expect(isSellableRole(role([], { editable: false }))).toBe(false);
    expect(isSellableRole(role([], { id: GUILD }))).toBe(false);
  });
});
