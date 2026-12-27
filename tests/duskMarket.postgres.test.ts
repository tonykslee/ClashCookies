import { PrismaClient } from "@prisma/client";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { DiscordAPIError, PermissionFlagsBits, PermissionsBitField, REST } from "discord.js";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { assertDisposableDatabaseUrl, resetDisposableDatabase } from "./helpers/disposableDatabase";
import { prisma } from "../src/prisma";
import { duskLedgerService, DuskInsufficientBalanceError } from "../src/services/DuskLedgerService";
import { Duskit } from "../src/commands/Dusk";
import { DuskAdmin } from "../src/commands/DuskAdmin";
import { duskMarketEligibilityProvider } from "../src/services/DuskMarketEligibilityService";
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

describe("Dusk Market process worker database guard", () => {
  it("rejects a worker URL that differs from DATABASE_URL before loading the command path", () => {
    const worker = resolve(__dirname, "helpers/duskMarketProcessWorker.cjs");
    const result = spawnSync(
      process.execPath,
      ["--require", require.resolve("ts-node/register/transpile-only"), worker, "invalid-phase"],
      {
        cwd: resolve(__dirname, ".."),
        env: {
          ...process.env,
          DATABASE_URL: "postgresql://localhost/dusk_market_test",
          DUSK_MARKET_PG_TEST_URL: "postgresql://localhost/dusk_market_test_other",
        },
        encoding: "utf8",
        timeout: 10_000,
      },
    );

    expect(result.error).toBeUndefined();
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("DATABASE_URL must exactly match DUSK_MARKET_PG_TEST_URL");
    expect(result.stderr).not.toContain("Unknown worker phase");
  });

  it("rejects a matching URL that is not a loopback disposable database", () => {
    const worker = resolve(__dirname, "helpers/duskMarketProcessWorker.cjs");
    const externalUrl = "postgresql://example.invalid/dusk_market_test";
    const result = spawnSync(
      process.execPath,
      ["--require", require.resolve("ts-node/register/transpile-only"), worker, "invalid-phase"],
      {
        cwd: resolve(__dirname, ".."),
        env: {
          ...process.env,
          DATABASE_URL: externalUrl,
          DUSK_MARKET_PG_TEST_URL: externalUrl,
        },
        encoding: "utf8",
        timeout: 10_000,
      },
    );

    expect(result.error).toBeUndefined();
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("the host is not loopback");
    expect(result.stderr).not.toContain("Unknown worker phase");
  });
});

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
const ROLE = "300000000000000001";
const ENABLED = {
  DUSK_MARKET_ROLE_IDS: `${GUILD}:${ROLE},${OTHER_GUILD}:300000000000000002`,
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
    async grantProblem() {
      return null;
    },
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

/** A one-shot barrier: the code under test reports arrival, then waits until the test opens it. */
function gate() {
  let arrive!: () => void;
  let open!: () => void;
  const arrived = new Promise<void>((resolve) => (arrive = resolve));
  const opened = new Promise<void>((resolve) => (open = resolve));
  return {
    arrived,
    open,
    async wait() {
      arrive();
      await opened;
    },
  };
}

const pendingId = async () => (await market.findOpen({ guildId: GUILD, discordUserId: MEMBER }))!.id;
const reconcile = async (roles: DuskRoleGateway, entitlementId?: string) =>
  market.reconcile({
    guildId: GUILD,
    discordUserId: MEMBER,
    entitlementId: entitlementId ?? (await pendingId()),
    reason: "synthetic reconciliation",
    roles,
  });

/** A purchase that stopped after holding funds and before any grant was sent. */
async function interrupted() {
  await fund(100);
  const { reservation } = await hold(100);
  const entitlement = await admin.duskEntitlement.create({
    data: {
      guildId: GUILD,
      walletId: reservation.walletId,
      itemKey: "DUSKITS_PLUS_ONE",
      roleId: ROLE,
      reservationId: reservation.id,
      requestId: next(),
    },
  });
  return { reservation, entitlement };
}

const HELD = { balance: 100, reserved: 100, available: 0 };
const RETURNED = { balance: 100, reserved: 0, available: 100 };
const CHARGED = { balance: 0, reserved: 0, available: 0 };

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

    it("rejects an unrelated spend of the same amount as a hold's settlement", async () => {
      await fund(300);
      const { reservation } = await hold(100);
      const other = await hold(100);
      const settleWith = (entryId: string) =>
        admin.$transaction(async (tx) => {
          await tx.duskWalletReservation.update({
            where: { id: reservation.id },
            data: { state: "SETTLED", resolvedAt: new Date() },
          });
          await tx.duskWalletReservation.update({
            where: { id: reservation.id },
            data: { settlementEntryId: entryId },
          });
          await tx.$executeRawUnsafe("SET CONSTRAINTS ALL IMMEDIATE");
        });

      const unrelated = (await spend(100)) as { entry: { id: string } };
      await expect(settleWith(unrelated.entry.id)).rejects.toThrow("requires its matching spend");
      // Another hold's identity, or only half of this one's, is not this hold's spend either.
      for (const [sourceEventId, idempotencyKey] of [
        [other.reservation.id, `dusk-reservation:${other.reservation.id}`],
        [reservation.id, next()],
      ]) {
        const forged = await admin.duskLedgerEntry.create({
          data: {
            guildId: GUILD,
            walletId: reservation.walletId,
            amount: -100,
            transactionType: "SPEND",
            sourceEventType: "dusk-reservation",
            sourceEventId,
            idempotencyKey,
            reason: "synthetic forged spend",
          },
        });
        await expect(settleWith(forged.id)).rejects.toThrow("requires its matching spend");
      }
      // A writer that commits without forcing the check is still rolled back, whatever its client reports.
      await admin
        .$transaction(async (tx) => {
          await tx.duskWalletReservation.update({
            where: { id: reservation.id },
            data: { state: "SETTLED", resolvedAt: new Date() },
          });
          await tx.duskWalletReservation.update({
            where: { id: reservation.id },
            data: { settlementEntryId: unrelated.entry.id },
          });
        })
        .catch(() => undefined);
      expect((await admin.duskWalletReservation.findUniqueOrThrow({ where: { id: reservation.id } })).state).toBe(
        "HELD",
      );
      expect((await summary()).reserved).toBe(200);
    });

    it("keeps the held total equal to the HELD reservations", async () => {
      await fund(300);
      const first = await hold(100);
      const second = await hold(50);
      for (const reserved of [0, 100, 151]) {
        await expect(
          admin.$executeRawUnsafe(`UPDATE "DuskWallet" SET "reservedBalance" = ${reserved}`),
        ).rejects.toThrow("must equal its HELD reservations");
      }
      const drift = async () => {
        const [row] = await admin.$queryRawUnsafe<{ drift: bigint }[]>(
          `SELECT COUNT(*) AS drift FROM "DuskWallet" w WHERE w."reservedBalance" <>
             (SELECT COALESCE(SUM(r."amount"), 0) FROM "DuskWalletReservation" r
              WHERE r."walletId" = w."walletId" AND r."state" = 'HELD')`,
        );
        return Number(row.drift);
      };
      await Promise.allSettled([
        duskLedgerService.settle(resolution(first.reservation.id)),
        duskLedgerService.release(resolution(second.reservation.id)),
        hold(40),
        hold(40),
      ]);
      expect(await drift()).toBe(0);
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

  describe("release versus delivery", () => {
    it("keeps the hold while the grant is still in flight, then charges once when it lands", async () => {
      await fund(100);
      const inFlight = gate();
      const { state, roles } = discord();
      const slow: DuskRoleGateway = {
        grantProblem: roles.grantProblem,
        read: roles.read,
        grant: async (userId, roleId) => {
          await inFlight.wait();
          return roles.grant(userId, roleId);
        },
      };
      const purchase = buy(slow);
      await inFlight.arrived;

      expect(await reconcile(roles)).toBe("held");
      expect(await summary()).toEqual(HELD);

      inFlight.open();
      expect(await purchase).toEqual({ status: "delivered" });
      expect(state.grants).toBe(1);
      expect(await summary()).toEqual(CHARGED);
    });

    it("never releases an uncertain grant on an absent member or role, and settles a late landing", async () => {
      await fund(100);
      const { state, roles } = discord({ grant: "unknown", lands: false });
      expect(await buy(roles)).toEqual({ status: "pending" });
      expect(await reconcile(roles)).toBe("held");
      expect(await reconcile(discord({ read: "member_absent" }).roles)).toBe("held");
      expect(await reconcile(discord({ read: "unknown" }).roles)).toBe("held");
      expect(await summary()).toEqual(HELD);

      state.hasRole = true;
      expect(await reconcile(roles)).toBe("delivered");
      expect(state.grants).toBe(1);
      expect(await summary()).toEqual(CHARGED);
    });

    it("never sends a grant once reconciliation has released an unsent purchase", async () => {
      const { entitlement } = await interrupted();
      const rechecking = gate();
      const slow = new DuskEntitlementService({
        env: ENABLED,
        eligibilityProvider: {
          evaluate: async () => {
            await rechecking.wait();
            return { status: "eligible" };
          },
        },
      });
      const { state, roles } = discord();
      const purchase = slow.purchase({ guildId: GUILD, discordUserId: MEMBER, requestId: next(), roles });
      await rechecking.arrived;

      expect(await reconcile(roles, entitlement.id)).toBe("released");
      rechecking.open();
      expect(await purchase).toEqual({ status: "not_delivered" });
      expect(state.grants).toBe(0);
      expect(await summary()).toEqual(RETURNED);
    });

    it("refuses a release whose unsent evidence went stale while the role was being read", async () => {
      const { entitlement } = await interrupted();
      const reading = gate();
      const granting = gate();
      const { state, roles } = discord();
      const reconciling = reconcile(
        {
          grantProblem: roles.grantProblem,
          grant: roles.grant,
          read: async () => {
            await reading.wait();
            return "absent";
          },
        },
        entitlement.id,
      );
      await reading.arrived;
      const purchase = buy({
        grantProblem: roles.grantProblem,
        read: roles.read,
        grant: async (userId, roleId) => {
          await granting.wait();
          return roles.grant(userId, roleId);
        },
      });
      await granting.arrived;

      reading.open();
      expect(await reconciling).toBe("held");
      expect(await summary()).toEqual(HELD);
      granting.open();
      expect(await purchase).toEqual({ status: "delivered" });
      expect(state.grants).toBe(1);
      expect(await summary()).toEqual(CHARGED);
    });

    it("lets exactly one of a concurrent release and first grant win", async () => {
      for (let round = 0; round < 10; round += 1) {
        await resetDisposableDatabase(admin, databaseUrl!, TABLES, BASE);
        const { entitlement } = await interrupted();
        const { state, roles } = discord();
        // The same request ID resumes this purchase rather than starting a new one after a release.
        await Promise.all([reconcile(roles, entitlement.id), buy(roles, entitlement.requestId)]);
        const after = await admin.duskEntitlement.findFirstOrThrow({ where: { id: entitlement.id } });
        if (after.state === "FAILED") {
          expect(state.grants).toBe(0);
        } else {
          expect([after.state, state.grants]).toEqual(["ACTIVE", 1]);
          expect(await summary()).toEqual(CHARGED);
        }
      }
    });

    it("releases a recorded refusal left behind by an interrupted release", async () => {
      const { entitlement } = await interrupted();
      await admin.duskEntitlement.update({
        where: { id: entitlement.id },
        data: { grantAttemptedAt: new Date(), grantRejectedAt: new Date() },
      });
      const { state, roles } = discord();
      expect(await reconcile(roles, entitlement.id)).toBe("released");
      expect(state.grants).toBe(0);
      expect(await summary()).toEqual(RETURNED);
    });

    it("lets the database refuse an unproven release from any writer", async () => {
      const { reservation, entitlement } = await interrupted();
      await admin.duskEntitlement.update({ where: { id: entitlement.id }, data: { grantAttemptedAt: new Date() } });
      await expect(duskLedgerService.release(resolution(reservation.id))).rejects.toThrow("keeps its reservation held");
      await expect(
        duskLedgerService.release(resolution(reservation.id), async (tx) => {
          await tx.duskEntitlement.update({ where: { id: entitlement.id }, data: { state: "FAILED" } });
        }),
      ).rejects.toThrow("requires proof");
      await expect(
        admin.duskEntitlement.update({ where: { id: entitlement.id }, data: { grantAttemptedAt: null } }),
      ).rejects.toThrow("evidence is immutable");
      expect(await summary()).toEqual(HELD);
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
      expect(await summary()).toEqual(RETURNED);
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
      const unproven = new DuskEntitlementService({
        env: ENABLED,
        eligibilityProvider: { evaluate: async () => ({ status: "unavailable", reason: "no evidence" }) },
      });
      expect((await unproven.purchase(request)).status).toBe("unavailable");
      expect(await buy(discord({ read: "present" }).roles)).toEqual({ status: "role_already_held" });
      await correction(-1);
      expect(await buy(roles)).toEqual({ status: "insufficient" });
      expect(state.grants).toBe(0);
      expect(await admin.duskWalletReservation.count()).toBe(0);
    });
  });

  it("refuses a role the bot cannot grant, or a guild without its own mapping, before holding funds", async () => {
    await fund(100);
    const { roles, state } = discord();
    const request = { guildId: GUILD, discordUserId: MEMBER, requestId: next() };
    const blocked = { ...roles, grantProblem: async () => "above the bot" };
    expect(await market.purchase({ ...request, roles: blocked })).toEqual({ status: "unavailable", reason: "above the bot" });
    const unmapped = new DuskEntitlementService({
      env: { ...ENABLED, DUSK_MARKET_ROLE_IDS: `${OTHER_GUILD}:${ROLE}` },
      eligibilityProvider: eligible,
    });
    expect((await unmapped.purchase({ ...request, roles })).status).toBe("unavailable");
    expect(state.grants).toBe(0);
    expect(await admin.duskWalletReservation.count()).toBe(0);
  });

  it("delivers the accepted role snapshot when the configured role changes before delivery", async () => {
    const { entitlement } = await interrupted();
    const changed = new DuskEntitlementService({
      env: { ...ENABLED, DUSK_MARKET_ROLE_IDS: `${GUILD}:300000000000000009` },
      eligibilityProvider: eligible,
    });
    const { roles, state } = discord();
    const result = await changed.purchase({
      guildId: GUILD,
      discordUserId: MEMBER,
      requestId: entitlement.requestId,
      roles,
    });
    expect(result.status).toBe("delivered");
    expect(state.grants).toBe(1);
    expect((await admin.duskEntitlement.findUniqueOrThrow({ where: { id: entitlement.id } })).roleId).toBe(ROLE);
    expect(await summary()).toEqual(CHARGED);
  });

  describe("command path with a fake Discord", () => {
    const WIN = `https://discord.com/channels/900000000000000001/900000000000000002/900000000000000003`;
    const HOME = "900000000000000001";
    let server: ReturnType<typeof fakeServer>;

    function fakeServer() {
      const state = { hasRole: false, puts: 0, put: "lands" as "lands" | "refused" | "lost", mentions: MEMBER, winAt: 0, messageGuild: "" };
      vi.spyOn(REST.prototype, "put").mockImplementation(async () => {
        state.puts += 1;
        if (state.put === "refused") {
          throw new DiscordAPIError({ code: 50013, message: "synthetic" }, 50013, 403, "PUT", "https://discord.invalid", {});
        }
        if (state.put === "lost") throw new Error("socket hang up");
        state.hasRole = true;
        return undefined;
      });
      const guild = (id: string) => ({
        id,
        client: { token: "synthetic-token" },
        roles: { fetch: async () => ({ id: ROLE, managed: false, permissions: new PermissionsBitField(0n) }) },
        members: {
          fetchMe: async () => ({
            permissions: new PermissionsBitField(PermissionFlagsBits.ManageRoles),
            roles: { highest: { comparePositionTo: () => 1 } },
          }),
          fetch: async ({ user }: { user: string }) => ({
            id: user,
            displayName: "Synthetic",
            roles: { cache: new Set(state.hasRole ? [ROLE] : []) },
          }),
        },
        channels: {
          fetch: async () => ({
            isTextBased: () => true,
            messages: {
              fetch: async () => ({
                mentions: { users: new Set([state.mentions]) },
                guildId: state.messageGuild || id,
                createdTimestamp: state.winAt || Date.now() + 1000,
              }),
            },
          }),
        },
      });
      return { state, guild };
    }

    function collecting() {
      let collect: ((component: any) => Promise<void>) | undefined;
      const collector = {
        on: (event: string, listener: any) => {
          if (event === "collect") collect = listener;
        },
        stop: () => undefined,
      };
      return {
        message: { createMessageComponentCollector: () => collector },
        press: async (component: any) => collect!(component),
      };
    }

    let interactions = 0;
    async function openMarket(guildId = HOME) {
      const id = `market-${++interactions}`;
      const ui = collecting();
      await Duskit.run(
        {} as never,
        {
          id,
          commandName: "duskit",
          guildId,
          user: { id: MEMBER },
          reply: vi.fn(),
          deferReply: vi.fn(),
          editReply: vi.fn(),
          fetchReply: async () => ui.message,
        } as never,
        {} as never,
      );
      const press = async (action: string) => {
        const button = {
          customId: `dusk:${id}:${action}`,
          user: { id: MEMBER },
          guildId,
          guild: server.guild(guildId),
          update: vi.fn(),
          reply: vi.fn(),
          deferUpdate: vi.fn(),
          editReply: vi.fn(),
        };
        await ui.press(button);
        return button;
      };
      await press("market");
      return press;
    }

    async function admin_(subcommand: "reconcile" | "consume-win", options: { win?: string; guildId?: string } = {}) {
      const id = `admin-${++interactions}`;
      const guildId = options.guildId ?? HOME;
      const ui = collecting();
      const actor = {
        user: { id: ADMIN },
        guildId,
        guild: server.guild(guildId),
        member: {},
        memberPermissions: { has: () => true },
        inGuild: () => true,
      };
      const interaction = {
        ...actor,
        id,
        options: {
          getSubcommand: () => subcommand,
          getUser: () => ({ id: MEMBER }),
          getString: (name: string) => (name === "win-message" ? (options.win ?? WIN) : "synthetic"),
        },
        reply: vi.fn(),
        deferReply: vi.fn(),
        editReply: vi.fn(),
        fetchReply: async () => ui.message,
      };
      await DuskAdmin.run({} as never, interaction as never, {} as never);
      const preview = interaction.editReply.mock.calls.at(-1)?.[0];
      if (!preview?.components?.length) return String(preview?.content);
      const confirm = {
        ...actor,
        customId: `dusk-admin:entitlement:${id}:confirm`,
        deferUpdate: vi.fn(),
        editReply: vi.fn(),
        update: vi.fn(),
        reply: vi.fn(),
      };
      await ui.press(confirm);
      return String(confirm.editReply.mock.calls.at(-1)?.[0].content);
    }

    const homeSummary = () => duskLedgerService.getBalanceSummary(HOME, MEMBER);
    const states = async () =>
      (await admin.duskEntitlement.findMany({ orderBy: { createdAt: "asc" } })).map((row) => row.state);

    beforeEach(() => {
      server = fakeServer();
      for (const [name, value] of Object.entries({
        GUILD_ID: HOME,
        POLLING_MODE: "active",
        POLLING_ENV: "prod",
        NODE_ENV: "production",
        DEPLOY_ENV: "",
        APP_ENV: "",
        ENVIRONMENT: "",
        DUSK_WALLET_MUTATIONS_ENABLED: "true",
        DUSK_MARKET_TEST_GUILD_IDS: HOME,
        DUSK_MARKET_PURCHASE_GUILD_IDS: HOME,
        DUSK_MARKET_ROLE_IDS: `${HOME}:${ROLE}`,
      })) {
        vi.stubEnv(name, value);
      }
      vi.spyOn(duskMarketEligibilityProvider, "evaluate").mockResolvedValue({ status: "eligible" });
    });

    afterEach(() => {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
    });

    it("buys once, records a verified win after the role is removed, and lets the member rebuy", async () => {
      await fund(200, HOME);
      const press = await openMarket();
      await press("buy");
      await Promise.all([press("confirm"), press("confirm")]);
      expect(server.state.puts).toBe(1);
      expect(await homeSummary()).toEqual({ balance: 100, reserved: 0, available: 100 });

      expect(await admin_("consume-win")).toContain("Remove the member's Duskits +1 role");
      expect(await states()).toEqual(["ACTIVE"]);

      server.state.hasRole = false;
      server.state.mentions = "200000000000000077";
      expect(await admin_("consume-win")).toContain("does not mention");
      server.state.mentions = MEMBER;
      server.state.winAt = 1;
      expect(await admin_("consume-win")).toContain("older than");
      server.state.winAt = 0;
      expect(await admin_("consume-win", { win: WIN.replace(HOME, "900000000000000099") })).toContain("this server");
      expect(await admin_("consume-win", { guildId: "900000000000000099" })).toContain("no active Duskits entry");
      server.state.messageGuild = "900000000000000099";
      expect(await admin_("consume-win")).toContain("this server");
      server.state.messageGuild = "";
      expect(await states()).toEqual(["ACTIVE"]);

      expect(await admin_("consume-win")).toContain("Entry consumed");
      expect(await states()).toEqual(["CONSUMED"]);
      const again = await openMarket();
      await again("confirm");
      expect(await states()).toEqual(["CONSUMED", "ACTIVE"]);
      expect(await homeSummary()).toEqual({ balance: 0, reserved: 0, available: 0 });
    });

    it("keeps an uncertain grant held through retries until the role is proven", async () => {
      await fund(100, HOME);
      server.state.put = "lost";
      const press = await openMarket();
      await press("confirm");
      await press("confirm");
      expect(await admin_("reconcile")).toContain("stay held");
      expect(server.state.puts).toBe(1);
      expect(await homeSummary()).toEqual(HELD);

      server.state.hasRole = true;
      expect(await admin_("reconcile")).toContain("charged and active");
      expect(await states()).toEqual(["ACTIVE"]);
      expect(await homeSummary()).toEqual(CHARGED);
    });

    it("recovers a held purchase through a fresh command process after restart", async () => {
      await fund(100, HOME);
      const worker = resolve(__dirname, "helpers/duskMarketProcessWorker.cjs");
      const env = {
        ...process.env,
        DATABASE_URL: databaseUrl!,
        DUSK_MARKET_PG_TEST_URL: databaseUrl!,
        GUILD_ID: HOME,
        POLLING_MODE: "active",
        POLLING_ENV: "prod",
        NODE_ENV: "production",
        DEPLOY_ENV: "",
        APP_ENV: "",
        ENVIRONMENT: "",
        DUSK_WALLET_MUTATIONS_ENABLED: "true",
        DUSK_MARKET_TEST_GUILD_IDS: HOME,
        DUSK_MARKET_PURCHASE_GUILD_IDS: HOME,
        DUSK_MARKET_ROLE_IDS: `${HOME}:${ROLE}`,
      };
      const first = spawnSync(
        process.execPath,
        ["--require", require.resolve("ts-node/register/transpile-only"), worker, "purchase"],
        { cwd: resolve(__dirname, ".."), env, encoding: "utf8", timeout: 30_000 },
      );
      expect(first.error).toBeUndefined();
      expect(first.status, first.stderr).toBe(0);
      expect(first.stdout).toContain("PURCHASE_PROCESS_EXITED_PENDING");

      const held = await admin.duskEntitlement.findFirstOrThrow({ where: { guildId: HOME, state: "PENDING" } });
      expect(held.grantAttemptedAt).not.toBeNull();
      expect(held.grantRejectedAt).toBeNull();
      expect(await homeSummary()).toEqual(HELD);
      expect(await spendEntries()).toBe(0);

      const second = spawnSync(
        process.execPath,
        ["--require", require.resolve("ts-node/register/transpile-only"), worker, "reconcile"],
        { cwd: resolve(__dirname, ".."), env: env, encoding: "utf8", timeout: 30_000 },
      );
      expect(second.error).toBeUndefined();
      expect(second.status, second.stderr).toBe(0);
      expect(second.stdout).toContain("RECOVERY_PROCESS_CONFIRMED_ROLE_AND_SETTLED");
      expect(await admin.duskEntitlement.findUniqueOrThrow({ where: { id: held.id } })).toMatchObject({ state: "ACTIVE" });
      expect(await homeSummary()).toEqual(CHARGED);
      expect(await spendEntries()).toBe(1);
    }, 65_000);

    it("returns the hold when Discord refuses the grant", async () => {
      await fund(100, HOME);
      server.state.put = "refused";
      const press = await openMarket();
      const confirmed = await press("confirm");
      expect(confirmed.editReply.mock.calls[0][0].content).toContain("nothing was spent");
      expect(await homeSummary()).toEqual(RETURNED);
      expect(await states()).toEqual(["FAILED"]);
    });

    it("changes nothing for an admin outside the enabled production runtime", async () => {
      await fund(100, HOME);
      server.state.put = "lost";
      await (await openMarket())("confirm");
      server.state.hasRole = true;
      vi.stubEnv("DUSK_WALLET_MUTATIONS_ENABLED", "");
      expect(await admin_("reconcile")).toContain("disabled outside");
      expect(await homeSummary()).toEqual(HELD);
    });
  });
});
