import { PrismaClient } from "@prisma/client";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { assertDisposableDatabaseUrl, resetDisposableDatabase } from "./helpers/disposableDatabase";
import { prisma } from "../src/prisma";
import { duskLedgerService, DuskInsufficientBalanceError } from "../src/services/DuskLedgerService";
import {
  DuskEntitlementService,
  type DuskRoleGateway,
  type DuskRoleGrant,
  type DuskRoleRead,
} from "../src/services/DuskEntitlementService";

/**
 * Real PostgreSQL scenarios for Dusk reservations and entitlements. The database is built from the Dusk
 * migration SQL, so the CHECK constraint, triggers and partial index under test are the shipped ones.
 */
const databaseUrl = process.env.DUSK_MARKET_PG_TEST_URL;
const BASE = "dusk_market_test" as const;
if (databaseUrl) {
  assertDisposableDatabaseUrl(databaseUrl, BASE);
  process.env.DATABASE_URL = databaseUrl;
}

const admin = new PrismaClient(databaseUrl ? { datasources: { db: { url: databaseUrl } } } : undefined);
const TABLES = [
  "DuskEntitlement",
  "DuskWalletReservation",
  "DuskLedgerReversalResolution",
  "DuskLedgerReversalRequest",
  "DuskLedgerSourceEventClaim",
  "DuskLedgerSourceEvent",
  "DuskLedgerEntry",
  "DuskWallet",
  "DuskIdentityBinding",
  "DuskIdentityErasure",
  "DuskIdentity",
  "DuskRewardPolicyVersion",
];

const GUILD = "market-guild-a";
const OTHER_GUILD = "market-guild-b";
const MEMBER = "200000000000000001";
const ADMIN = "200000000000000009";
const ENABLED = {
  POLLING_MODE: "active",
  POLLING_ENV: "prod",
  DUSK_MARKET_PURCHASE_GUILD_IDS: GUILD,
} as NodeJS.ProcessEnv;
const eligible = { evaluate: async () => ({ status: "eligible" as const }) };
const market = new DuskEntitlementService({ env: ENABLED, eligibilityProvider: eligible });

/** A stand-in Discord member: `grant` decides the reported result and whether the role really lands. */
function discord(options: { grant?: DuskRoleGrant; lands?: boolean; read?: DuskRoleRead } = {}) {
  const state = { hasRole: false, grants: 0 };
  const roles: DuskRoleGateway = {
    async read() {
      return options.read ?? (state.hasRole ? "present" : "absent");
    },
    async grant() {
      state.grants += 1;
      if (options.lands ?? true) state.hasRole = true;
      return options.grant ?? "accepted";
    },
  };
  return { state, roles };
}

let sequence = 0;
const next = () => `case-${++sequence}`;

function fund(amount: number, guildId = GUILD) {
  const ref = next();
  return duskLedgerService.recordEarning({
    guildId,
    discordUserId: MEMBER,
    amount,
    sourceEventType: "test-earning",
    sourceEventId: ref,
    idempotencyKey: ref,
    reason: "synthetic funding",
  });
}

function hold(amount: number, ref = next(), guildId = GUILD) {
  return duskLedgerService.reserve({
    guildId,
    discordUserId: MEMBER,
    amount,
    sourceEventType: "test-hold",
    sourceEventId: ref,
    idempotencyKey: ref,
    reason: "synthetic hold",
  });
}

function correction(amount: number) {
  const ref = next();
  return duskLedgerService.recordCorrection({
    guildId: GUILD,
    discordUserId: MEMBER,
    actorDiscordUserId: ADMIN,
    amount,
    sourceEventType: "test-correction",
    sourceEventId: ref,
    idempotencyKey: ref,
    reason: "synthetic correction",
  });
}

function spend(amount: number) {
  const ref = next();
  return duskLedgerService.spend({
    guildId: GUILD,
    discordUserId: MEMBER,
    amount,
    sourceEventType: "test-spend",
    sourceEventId: ref,
    idempotencyKey: ref,
    reason: "synthetic spend",
  });
}

const resolution = (reservationId: string) => ({ guildId: GUILD, reservationId, reason: "synthetic resolution" });
const summary = () => duskLedgerService.getBalanceSummary(GUILD, MEMBER);
const spendEntries = () => admin.duskLedgerEntry.count({ where: { transactionType: "SPEND" } });
const buy = (roles: DuskRoleGateway, requestId = next()) =>
  market.purchase({ guildId: GUILD, discordUserId: MEMBER, requestId, roles });

describe.skipIf(!databaseUrl)("Dusk Market on real PostgreSQL", () => {
  beforeEach(async () => {
    await resetDisposableDatabase(admin, databaseUrl!, TABLES, BASE);
  });

  afterAll(async () => {
    await admin.$disconnect();
    await prisma.$disconnect();
  });

  describe("reservations", () => {
    it("keeps held Duskits away from spends, admin corrections and reversals", async () => {
      const earned = await fund(150);
      await hold(100);
      expect(await summary()).toEqual({ balance: 150, reserved: 100, available: 50 });

      await expect(spend(51)).rejects.toBeInstanceOf(DuskInsufficientBalanceError);
      await expect(correction(-51)).rejects.toBeInstanceOf(DuskInsufficientBalanceError);
      const reversal = await duskLedgerService.reverse({
        guildId: GUILD,
        discordUserId: MEMBER,
        actorDiscordUserId: ADMIN,
        originalEntryId: (earned as { entry: { id: string } }).entry.id,
        sourceEventType: "test-reversal",
        sourceEventId: next(),
        idempotencyKey: next(),
        reason: "synthetic reversal",
      });
      expect(reversal.outcome).toBe("pending_review");
      await expect(
        duskLedgerService.resolvePendingReversal({
          guildId: GUILD,
          discordUserId: MEMBER,
          actorDiscordUserId: ADMIN,
          reversalRequestId: (reversal as { reversalRequest: { id: string } }).reversalRequest.id,
          resolutionType: "APPLIED",
          reason: "synthetic apply",
        }),
      ).rejects.toBeInstanceOf(DuskInsufficientBalanceError);

      await correction(-50);
      expect(await summary()).toEqual({ balance: 100, reserved: 100, available: 0 });
    });

    it("lets the database refuse an overdraft from a writer that ignores holds", async () => {
      await fund(150);
      await hold(100);
      await expect(admin.$executeRawUnsafe(`UPDATE "DuskWallet" SET "balance" = "balance" - 51`)).rejects.toThrow(
        "DuskWallet_reserved_within_balance",
      );
    });

    it("never holds more than the balance under concurrent reservations", async () => {
      await fund(250);
      const results = await Promise.allSettled([hold(100), hold(100), hold(100), hold(100)]);
      expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(2);
      for (const result of results) {
        if (result.status === "rejected") expect(result.reason).toBeInstanceOf(DuskInsufficientBalanceError);
      }
      expect(await summary()).toEqual({ balance: 250, reserved: 200, available: 50 });
    });

    it("lets only one of a hold and a competing debit take the same Duskits", async () => {
      for (let round = 0; round < 5; round += 1) {
        await resetDisposableDatabase(admin, databaseUrl!, TABLES, BASE);
        await fund(100);
        const results = await Promise.allSettled([hold(100), correction(-100)]);
        expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
        const after = await summary();
        expect(after.available).toBe(0);
        expect([after.balance, after.reserved]).toEqual(results[0].status === "fulfilled" ? [100, 100] : [0, 0]);
      }
    });

    it("returns one hold for concurrent replays of the same request and rejects changed terms", async () => {
      await fund(300);
      const results = await Promise.all([hold(100, "replay"), hold(100, "replay"), hold(100, "replay")]);
      expect(new Set(results.map((result) => result.reservation.id)).size).toBe(1);
      expect((await summary()).reserved).toBe(100);
      await expect(hold(101, "replay")).rejects.toMatchObject({ code: "DUSK_LEDGER_IDEMPOTENCY_CONFLICT" });
    });

    it("settles a hold into exactly one spend under concurrent replays", async () => {
      await fund(100);
      const { reservation } = await hold(100);
      const results = await Promise.all([1, 2, 3].map(() => duskLedgerService.settle(resolution(reservation.id))));
      expect(results.filter((result) => !result.duplicate)).toHaveLength(1);
      expect(await summary()).toEqual({ balance: 0, reserved: 0, available: 0 });
      expect(await spendEntries()).toBe(1);
      await expect(duskLedgerService.release(resolution(reservation.id))).rejects.toMatchObject({
        code: "DUSK_RESERVATION_STATE",
      });
    });

    it("lets exactly one of a concurrent settle and release win", async () => {
      for (let round = 0; round < 5; round += 1) {
        await resetDisposableDatabase(admin, databaseUrl!, TABLES, BASE);
        await fund(100);
        const { reservation } = await hold(100);
        const results = await Promise.allSettled([
          duskLedgerService.settle(resolution(reservation.id)),
          duskLedgerService.release(resolution(reservation.id)),
        ]);
        expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
        const settled = results[0].status === "fulfilled";
        expect(await summary()).toEqual({ balance: settled ? 0 : 100, reserved: 0, available: settled ? 0 : 100 });
        expect(await spendEntries()).toBe(settled ? 1 : 0);
      }
    });

    it("releases without a ledger entry, idempotently, and only within the owning guild", async () => {
      await fund(100);
      const { reservation } = await hold(100);
      await expect(
        duskLedgerService.release({ ...resolution(reservation.id), guildId: OTHER_GUILD }),
      ).rejects.toMatchObject({ code: "DUSK_LEDGER_VALIDATION" });
      await duskLedgerService.release(resolution(reservation.id));
      expect((await duskLedgerService.release(resolution(reservation.id))).duplicate).toBe(true);
      expect(await summary()).toEqual({ balance: 100, reserved: 0, available: 100 });
      expect(await spendEntries()).toBe(0);
    });

    it("refuses deletion, edited terms and a settlement without its spend", async () => {
      await fund(100);
      const { reservation } = await hold(100);
      await expect(admin.duskWalletReservation.delete({ where: { id: reservation.id } })).rejects.toThrow(
        "cannot be deleted",
      );
      await expect(
        admin.duskWalletReservation.update({ where: { id: reservation.id }, data: { amount: 1 } }),
      ).rejects.toThrow("immutable");
      await expect(
        admin.duskWalletReservation.update({
          where: { id: reservation.id },
          data: { state: "SETTLED", resolvedAt: new Date() },
        }),
      ).rejects.toThrow("requires its matching spend");
      expect(await summary()).toEqual({ balance: 100, reserved: 100, available: 0 });
    });
  });

  describe("entitlements", () => {
    it("charges once and only after the role is verified", async () => {
      await fund(150);
      const { state, roles } = discord();
      expect(await buy(roles, "first")).toEqual({ status: "delivered" });
      expect(await buy(roles, "first")).toEqual({ status: "delivered" });
      expect(await buy(roles)).toEqual({ status: "already_active" });
      expect(state.grants).toBe(1);
      expect(await summary()).toEqual({ balance: 50, reserved: 0, available: 50 });
      expect(await spendEntries()).toBe(1);
    });

    it("gives one entitlement, one grant and one charge to concurrent purchases", async () => {
      await fund(500);
      const { state, roles } = discord();
      const results = await Promise.all([buy(roles), buy(roles), buy(roles), buy(roles, "same"), buy(roles, "same")]);
      expect(results.map((result) => result.status)).toContain("delivered");
      expect(state.grants).toBe(1);
      expect(await admin.duskEntitlement.count()).toBe(1);
      expect(await summary()).toEqual({ balance: 400, reserved: 0, available: 400 });
      expect(await spendEntries()).toBe(1);
    });

    it("returns the hold when Discord definitely refuses, and allows a later purchase", async () => {
      await fund(100);
      expect(await buy(discord({ grant: "rejected", lands: false }).roles)).toEqual({ status: "not_delivered" });
      expect(await summary()).toEqual({ balance: 100, reserved: 0, available: 100 });
      expect(await buy(discord().roles)).toEqual({ status: "delivered" });
    });

    it("holds an unknown outcome, never grants again, and settles once the role appears", async () => {
      await fund(200);
      const { state, roles } = discord({ grant: "unknown", lands: false });
      expect(await buy(roles)).toEqual({ status: "pending" });
      expect(await buy(roles)).toEqual({ status: "pending" });
      expect(state.grants).toBe(1);
      expect(await summary()).toEqual({ balance: 200, reserved: 100, available: 100 });
      expect(await spendEntries()).toBe(0);

      state.hasRole = true;
      expect(await buy(roles)).toEqual({ status: "delivered" });
      expect(state.grants).toBe(1);
      expect(await summary()).toEqual({ balance: 100, reserved: 0, available: 100 });
    });

    it("releases a held purchase for an administrator only when the role is verified absent", async () => {
      await fund(100);
      const { state, roles } = discord({ grant: "unknown", lands: false });
      await buy(roles);
      const entitlement = (await market.findOpen({ guildId: GUILD, discordUserId: MEMBER }))!;
      const request = {
        guildId: GUILD,
        discordUserId: MEMBER,
        entitlementId: entitlement.id,
        reason: "synthetic failed delivery",
        roles,
      };
      state.hasRole = true;
      expect(await market.releaseUndelivered(request)).toBe("refused");
      expect(await market.releaseUndelivered({ ...request, roles: discord({ read: "unknown" }).roles })).toBe("refused");
      state.hasRole = false;
      expect(await market.releaseUndelivered(request)).toBe("released");
      expect(await summary()).toEqual({ balance: 100, reserved: 0, available: 100 });
    });

    it("does not treat a missing role as a win, and allows a rebuy after a recorded consumption", async () => {
      await fund(200);
      const { state, roles } = discord();
      await buy(roles);
      state.hasRole = false;
      expect(await buy(roles)).toEqual({ status: "already_active" });

      const entitlement = (await market.findOpen({ guildId: GUILD, discordUserId: MEMBER }))!;
      expect(
        await market.end({
          guildId: GUILD,
          discordUserId: MEMBER,
          entitlementId: entitlement.id,
          outcome: "CONSUMED",
          actorDiscordUserId: ADMIN,
          reason: "synthetic giveaway win",
          roles,
        }),
      ).toBe("ended");
      expect(await buy(roles)).toEqual({ status: "delivered" });
      expect(await summary()).toEqual({ balance: 0, reserved: 0, available: 0 });
    });

    it("finishes a purchase interrupted before the grant, or releases it if no longer eligible", async () => {
      const interrupted = async () => {
        await fund(100);
        const { reservation } = await hold(100);
        await admin.duskEntitlement.create({
          data: {
            guildId: GUILD,
            walletId: reservation.walletId,
            itemKey: "DUSKITS_PLUS_ONE",
            roleId: "synthetic-role",
            reservationId: reservation.id,
            requestId: next(),
          },
        });
      };
      await interrupted();
      const granted = discord();
      expect(await buy(granted.roles)).toEqual({ status: "delivered" });
      expect(granted.state.grants).toBe(1);

      await resetDisposableDatabase(admin, databaseUrl!, TABLES, BASE);
      await interrupted();
      const refused = discord();
      const lapsed = new DuskEntitlementService({
        env: ENABLED,
        eligibilityProvider: { evaluate: async () => ({ status: "ineligible", reason: "lapsed" }) },
      });
      expect(
        await lapsed.purchase({ guildId: GUILD, discordUserId: MEMBER, requestId: next(), roles: refused.roles }),
      ).toMatchObject({ status: "ineligible" });
      expect(refused.state.grants).toBe(0);
      expect(await summary()).toEqual({ balance: 100, reserved: 0, available: 100 });
    });

    it("lets a different item key stack with the personal entry", async () => {
      await fund(200);
      await buy(discord().roles);
      const { reservation } = await hold(100);
      await admin.duskEntitlement.create({
        data: {
          guildId: GUILD,
          walletId: reservation.walletId,
          itemKey: "SYNTHETIC_OTHER_ITEM",
          roleId: "synthetic-role",
          reservationId: reservation.id,
          requestId: "synthetic-other",
        },
      });
      expect(await admin.duskEntitlement.count()).toBe(2);
    });

    it("charges and grants nothing when disabled, ineligible, unfunded or already holding the role", async () => {
      await fund(100);
      const { state, roles } = discord();
      const request = { guildId: GUILD, discordUserId: MEMBER, requestId: "blocked", roles };
      for (const env of [
        { ...ENABLED, DUSK_MARKET_PURCHASE_GUILD_IDS: "" },
        { ...ENABLED, DUSK_MARKET_PURCHASE_GUILD_IDS: OTHER_GUILD },
        { ...ENABLED, POLLING_MODE: "mirror" },
        { ...ENABLED, POLLING_ENV: "staging" },
      ]) {
        const closed = new DuskEntitlementService({ env, eligibilityProvider: eligible });
        expect(await closed.purchase(request)).toEqual({ status: "disabled" });
      }
      const unproven = new DuskEntitlementService({ env: ENABLED });
      expect((await unproven.purchase(request)).status).toBe("unavailable");
      expect(await buy(discord({ read: "present" }).roles)).toEqual({ status: "role_already_held" });
      await correction(-1);
      expect(await buy(roles)).toEqual({ status: "insufficient" });
      expect(state.grants).toBe(0);
      expect(await admin.duskWalletReservation.count()).toBe(0);
    });
  });
});
