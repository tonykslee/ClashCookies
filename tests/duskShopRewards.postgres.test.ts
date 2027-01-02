import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Client } from "discord.js";
import { prisma } from "../src/prisma";
import type { DuskTimedRoleGateway } from "../src/services/duskRewards/contracts";

/** Built from migration SQL (see scripts/setup-dusk-rewards-test-db.sh): holds and one-open-effect live there. */
const databaseUrl = process.env.DUSK_SHOP_REWARDS_PG_TEST_URL;
if (databaseUrl) process.env.DATABASE_URL = databaseUrl;

const ROLE = "800000000000000008";
const ADMIN = "900000000000000009";

/** What Discord would show: the role set of one member, and how it answers the single request. */
function discord(options: { grant?: "accepted" | "rejected" | "lost" | "unknown"; remove?: "ok" | "refused" } = {}) {
  const state = { has: false, sends: 0, removals: 0, unreadable: false, problem: null as string | null };
  const gateway: DuskTimedRoleGateway = {
    grantProblem: async () => state.problem,
    read: async () => (state.unreadable ? "unknown" : state.has ? "present" : "absent"),
    grant: async () => {
      state.sends += 1;
      const mode = options.grant ?? "accepted";
      if (mode === "accepted") state.has = true;
      return mode === "lost" ? "unknown" : mode;
    },
    remove: async () => {
      state.removals += 1;
      if (options.remove === "refused") return "rejected";
      state.has = false;
      return "accepted";
    },
  };
  return { state, gateway };
}

describe.skipIf(!databaseUrl)("server shop role rewards", () => {
  let run = 0;
  let GUILD = "";
  const USER = "600000000000000006";
  const shop = () => import("../src/services/GuildShopService");
  const delivery = () => import("../src/services/duskRewards/shopRoleDelivery");
  const ledger = async () => (await import("../src/services/DuskLedgerService")).duskLedgerService;
  const balance = async () => (await ledger()).getBalanceSummary(GUILD, USER);
  const grantRow = () => prisma.duskRewardGrant.findFirstOrThrow({ where: { guildId: GUILD } });
  const orderRow = () => prisma.guildShopPurchase.findFirstOrThrow({ where: { guildId: GUILD } });

  /** Each test gets its own guild, so the append-only ledger never has to be cleared. */
  beforeEach(async () => {
    run += 1;
    GUILD = `5${Date.now()}${run}`.slice(0, 18);
    vi.stubEnv("GUILD_ID", GUILD);
    vi.stubEnv("POLLING_MODE", "active");
    vi.stubEnv("POLLING_ENV", "prod");
    vi.stubEnv("DUSK_REWARD_SALES", "timed-role");
    const dusk = await ledger();
    const identityId = await dusk.ensureIdentity(USER);
    await prisma.duskGuildEnrollment.create({ data: { guildId: GUILD, identityId } });
    await dusk.recordEarning({
      guildId: GUILD, discordUserId: USER, amount: 100, sourceEventType: "test", sourceEventId: GUILD,
      idempotencyKey: `shop-reward-${GUILD}`, reason: "seed",
    });
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await prisma.$disconnect();
  });

  async function addItem(extra: { durationDays?: number; name?: string } = {}) {
    const { addGuildShopItem, listGuildShopItems } = await shop();
    const name = extra.name ?? "Blue";
    expect(await addGuildShopItem({ guildId: GUILD, name, price: 20, roleId: ROLE, createdBy: ADMIN, ...extra })).toBe("added");
    return (await listGuildShopItems(GUILD)).find((item) => item.name === name)!.id;
  }
  const buy = async (itemId: string, roles: DuskTimedRoleGateway, requestKey = "i1") =>
    (await shop()).buyGuildShopItem({ guildId: GUILD, discordUserId: USER, itemId, requestKey, roles });

  it("charges once the role is seen, with terms copied at purchase and expiry counted from delivery", async () => {
    const { state, gateway } = discord();
    const itemId = await addItem({ durationDays: 30 });
    const before = Date.now();
    const result = await buy(itemId, gateway);

    expect(result).toMatchObject({ status: "delivered", price: 20 });
    expect(await balance()).toEqual({ balance: 80, reserved: 0, available: 80 });
    const grant = await grantRow();
    expect(grant).toMatchObject({ state: "ACTIVE", durationSeconds: 2_592_000, priceDuskits: 20, roleId: ROLE });
    expect(grant.expiresAt!.getTime()).toBeGreaterThanOrEqual(before + 2_592_000_000);
    expect(await orderRow()).toMatchObject({ state: "DELIVERED", itemId, durationDays: 30 });
    expect(state.sends).toBe(1);
  });

  it("refunds at once when Discord refuses the request", async () => {
    const { state, gateway } = discord({ grant: "rejected" });
    expect(await buy(await addItem(), gateway)).toMatchObject({ status: "not_delivered" });
    expect(await balance()).toEqual({ balance: 100, reserved: 0, available: 100 });
    expect(await grantRow()).toMatchObject({ state: "FAILED" });
    expect(await orderRow()).toMatchObject({ state: "REFUNDED" });
    expect(state.sends).toBe(1);
  });

  it("keeps the Duskits held when the role may still arrive, never resends, and settles when it shows up", async () => {
    const { state, gateway } = discord({ grant: "lost" });
    const itemId = await addItem();
    expect(await buy(itemId, gateway)).toMatchObject({ status: "pending" });
    expect(await balance()).toEqual({ balance: 100, reserved: 20, available: 80 });
    expect(await buy(itemId, gateway, "i2")).toEqual({ status: "order_open" });

    const admin = async (outcome: "DELIVERED" | "REFUNDED") =>
      (await shop()).resolveGuildShopPurchase({
        guildId: GUILD, purchaseId: (await orderRow()).id, outcome, actorDiscordUserId: ADMIN, roles: gateway,
      });
    expect(await admin("REFUNDED")).toBe("may_arrive");
    expect(await admin("DELIVERED")).toBe("role_missing");

    const { reconcileShopRoleOrder } = await delivery();
    expect(await reconcileShopRoleOrder(await grantRow(), gateway, "bot")).toMatchObject({ status: "retry" });
    state.has = true;
    expect(await reconcileShopRoleOrder(await grantRow(), gateway, "bot")).toEqual({ status: "done" });
    expect(await balance()).toEqual({ balance: 80, reserved: 0, available: 80 });
    expect(state.sends).toBe(1);
  });

  it("returns an order that never reached Discord, even if the member got the role another way", async () => {
    const { state, gateway } = discord();
    const itemId = await addItem({ durationDays: 30 });
    // The process stopped after the hold was recorded and before the role was sent.
    const stopped = { ...gateway, grant: async () => Promise.reject(new Error("process stopped")) };
    expect(await buy(itemId, stopped)).toMatchObject({ status: "pending" });
    await prisma.duskRewardGrant.updateMany({ where: { guildId: GUILD }, data: { grantAttemptedAt: null } });
    state.has = true;

    const { reconcileShopRoleOrder } = await delivery();
    expect(await reconcileShopRoleOrder(await grantRow(), gateway, "bot")).toEqual({ status: "done" });
    expect(await balance()).toEqual({ balance: 100, reserved: 0, available: 100 });
    expect(await grantRow()).toMatchObject({ state: "FAILED" });
    expect(state.removals).toBe(0);
  });

  it("holds once and sends once when the same member buys the same role concurrently", async () => {
    const { state, gateway } = discord();
    const first = await addItem();
    const second = await addItem({ name: "Blue again" });
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, index) => buy(index % 2 ? first : second, gateway, `race-${index}`)),
    );
    expect(results.filter((result) => result.status === "delivered")).toHaveLength(1);
    expect(state.sends).toBe(1);
    expect(await balance()).toEqual({ balance: 80, reserved: 0, available: 80 });
    expect(await prisma.guildShopPurchase.count({ where: { guildId: GUILD } })).toBe(1);
    expect(await prisma.duskRewardGrant.count({ where: { guildId: GUILD } })).toBe(1);
  });

  it("never sells a role the member already has", async () => {
    const { state, gateway } = discord();
    state.has = true;
    expect(await buy(await addItem(), gateway)).toEqual({ status: "already_held" });
    expect(await balance()).toEqual({ balance: 100, reserved: 0, available: 100 });
    expect(await prisma.duskRewardGrant.count({ where: { guildId: GUILD } })).toBe(0);
  });

  it("does not sell a timed role outside the active runtime", async () => {
    const { state, gateway } = discord();
    const itemId = await addItem({ durationDays: 30 });
    vi.stubEnv("POLLING_MODE", "mirror");
    expect(await buy(itemId, gateway)).toEqual({ status: "closed" });
    expect(state.sends).toBe(0);
  });

  it("starts no new timed sale until the operator approves it, while permanent sales and expiry carry on", async () => {
    const { state, gateway } = discord();
    const timed = await addItem({ durationDays: 7 });
    await buy(timed, gateway);
    expect(await grantRow()).toMatchObject({ durationSeconds: 604_800 });

    vi.stubEnv("DUSK_REWARD_SALES", "");
    const { expireShopRoleGrant } = await delivery();
    expect(await expireShopRoleGrant(await grantRow(), gateway, new Date(Date.now() + 8 * 86_400_000))).toEqual({ status: "done" });
    expect(await buy(timed, gateway, "closed")).toEqual({ status: "closed" });
    expect(state.sends).toBe(1);
    await (await shop()).removeGuildShopItem(GUILD, timed);
    expect(await buy(await addItem({ name: "Keep" }), gateway, "permanent")).toMatchObject({ status: "delivered" });
  });

  it("removes a timed role at expiry, retries a failed removal and then lets the member buy again", async () => {
    const refused = discord({ remove: "refused" });
    const itemId = await addItem({ durationDays: 30 });
    await buy(itemId, refused.gateway);
    const { expireShopRoleGrant } = await delivery();
    const later = new Date(Date.now() + 31 * 86_400_000);
    expect(await expireShopRoleGrant(await grantRow(), refused.gateway, later)).toMatchObject({ status: "retry" });
    refused.state.unreadable = true;
    expect(await expireShopRoleGrant(await grantRow(), refused.gateway, later)).toMatchObject({ status: "retry" });
    expect(await grantRow()).toMatchObject({ state: "ACTIVE" });

    const working = discord();
    working.state.has = true;
    expect(await expireShopRoleGrant(await grantRow(), working.gateway, later)).toEqual({ status: "done" });
    expect(await grantRow()).toMatchObject({ state: "EXPIRED" });
    expect(working.state).toMatchObject({ has: false, removals: 1 });
    expect(await buy(itemId, working.gateway, "again")).toMatchObject({ status: "delivered" });
  });

  it("holds an expired role for an administrator once it is no longer safe to remove blindly", async () => {
    const { state, gateway } = discord();
    await buy(await addItem({ durationDays: 30 }), gateway);
    state.problem = "Dusk already uses that role for something else.";
    const { listShopRolesAwaitingRemoval } = await delivery();
    const { runDuskGrantPass } = await import("../src/services/duskRewards/grantScheduler");
    const { expireShopRoleGrant } = await delivery();
    const later = new Date(Date.now() + 31 * 86_400_000);
    await runDuskGrantPass({ shop: { reconcile: async () => ({ status: "done" }), expire: (grant, now) => expireShopRoleGrant(grant, gateway, now) } }, later);
    expect(state.removals).toBe(0);
    expect(await listShopRolesAwaitingRemoval(GUILD, later)).toMatchObject([{ lastProblem: state.problem }]);

    state.has = false;
    expect(await expireShopRoleGrant(await grantRow(), gateway, later)).toEqual({ status: "done" });
    expect(await grantRow()).toMatchObject({ state: "EXPIRED" });
  });

  it("charges nothing for another server's item, an unenrolled member, a held market or too few Duskits", async () => {
    const { state, gateway } = discord();
    const itemId = await addItem();
    const { buyGuildShopItem, addGuildShopItem, listGuildShopItems } = await shop();
    const other = { guildId: "700000000000000007", discordUserId: USER, itemId, requestKey: "x", roles: gateway };
    expect(await buyGuildShopItem(other)).toEqual({ status: "unavailable" });
    expect(await buyGuildShopItem({ ...other, guildId: GUILD, discordUserId: "611111111111111111" })).toEqual({ status: "not_enrolled" });

    expect(await addGuildShopItem({ guildId: GUILD, name: "Gold", price: 500, roleId: "810000000000000008" })).toBe("added");
    const gold = (await listGuildShopItems(GUILD)).find((item) => item.name === "Gold")!.id;
    expect(await buy(gold, gateway, "gold")).toEqual({ status: "insufficient" });

    vi.stubEnv("DUSK_MARKET_RUNTIME_CONTROL_GUILD_IDS", GUILD);
    expect(await buy(itemId, gateway, "held")).toEqual({ status: "held" });
    vi.stubEnv("DUSK_MARKET_RUNTIME_CONTROL_GUILD_IDS", "");

    expect(state.sends).toBe(0);
    expect(await balance()).toEqual({ balance: 100, reserved: 0, available: 100 });
    expect(await prisma.duskRewardGrant.count({ where: { guildId: GUILD } })).toBe(0);
  });

  it("keeps the hold when spending it fails after the role arrived, and settles on reconciliation", async () => {
    const { state, gateway } = discord();
    const dusk = await ledger();
    const settle = vi.spyOn(dusk, "settle").mockRejectedValueOnce(new Error("database lost"));
    expect(await buy(await addItem(), gateway)).toMatchObject({ status: "pending" });
    expect(await balance()).toEqual({ balance: 100, reserved: 20, available: 80 });
    const { reconcileShopRoleOrder } = await delivery();
    expect(await reconcileShopRoleOrder(await grantRow(), gateway, "bot")).toEqual({ status: "done" });
    expect(await balance()).toEqual({ balance: 80, reserved: 0, available: 80 });
    expect(state.sends).toBe(1);
    settle.mockRestore();
  });

  it("lets an administrator end an active purchase only after the role is gone", async () => {
    const { state, gateway } = discord();
    const itemId = await addItem();
    await buy(itemId, gateway);
    const { revokeShopRoleGrant } = await delivery();
    const end = () => revokeShopRoleGrant({
      guildId: GUILD, discordUserId: USER, roleId: ROLE, actorDiscordUserId: ADMIN, roles: gateway,
    });
    expect(await end()).toBe("role_present");
    expect(await buy(itemId, gateway, "i2")).toEqual({ status: "already_active" });
    state.has = false;
    expect(await end()).toBe("ended");
    expect(await grantRow()).toMatchObject({ state: "REVOKED", endedByUserId: ADMIN });
    expect(await end()).toBe("not_found");
    expect(await balance()).toEqual({ balance: 80, reserved: 0, available: 80 });
  });

  it("resolves a pending order and removes a role through the scheduler handler", async () => {
    const { createShopGrantHandler } = await import("../src/services/duskRewards/shopRoleHandler");
    const handler = createShopGrantHandler({ guilds: { fetch: async () => Promise.reject(new Error("gone")) } } as unknown as Client);
    await buy(await addItem(), discord({ grant: "lost" }).gateway);
    expect(await handler.reconcile(await grantRow(), new Date())).toMatchObject({ status: "retry" });
    expect(await balance()).toEqual({ balance: 100, reserved: 20, available: 80 });
  });

  it("records who added and removed an item, and bounds timed items to roles and 1-365 days", async () => {
    const { addGuildShopItem, removeGuildShopItem } = await shop();
    expect(await addGuildShopItem({ guildId: GUILD, name: "Hat", price: 5, durationDays: 30 })).toBe("duration_needs_role");
    expect(await addGuildShopItem({ guildId: GUILD, name: "Hat", price: 5, roleId: ROLE, durationDays: 366 })).toBe("invalid");
    expect(await addGuildShopItem({ guildId: GUILD, name: "Hat", price: 5, roleId: ROLE, durationDays: 0 })).toBe("invalid");
    expect(await addGuildShopItem({ guildId: GUILD, name: "Week", price: 5, roleId: ROLE, durationDays: 7 })).toBe("added");
    const itemId = await addItem();
    expect(await removeGuildShopItem(GUILD, itemId, ADMIN)).toBe(true);
    const row = await prisma.guildShopItem.findUniqueOrThrow({ where: { id: itemId } });
    expect(row).toMatchObject({ createdBy: ADMIN, removedBy: ADMIN, active: false });
    expect(row.removedAt).toBeInstanceOf(Date);
  });
});
