import { afterAll, describe, expect, it, vi } from "vitest";
import { prisma } from "../src/prisma";
import { DuskLedgerService } from "../src/services/DuskLedgerService";
import {
  DUSK_MARKET_ITEM,
  DuskMarketService,
  duskMarketService,
  isDuskMarketPurchaseEnabled,
  type DuskMarketEligibility,
  type DuskMarketRoleGrantResult,
  type DuskMarketRolePresence,
  type DuskMarketRoleProvider,
} from "../src/services/DuskMarketService";
import { assertDisposableDatabaseUrl } from "./helpers/disposableDatabase";

/**
 * Dusk Market purchase scenarios against the checked-in migration SQL and a fake Discord role provider.
 * Skipped unless DUSK_MARKET_PG_TEST_URL is set; run it through scripts/verify-dusk-market.sh, which builds the
 * schema from migrations. The ledger is append-only, so every case uses its own guild and users.
 */
const databaseUrl = process.env.DUSK_MARKET_PG_TEST_URL;
if (databaseUrl) {
  assertDisposableDatabaseUrl(databaseUrl, "dusk_market_test");
  process.env.DATABASE_URL = databaseUrl;
}

vi.mock("../src/helper/dozzleLogger", () => ({
  dozzleLog: { trace: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() },
}));

const ledger = new DuskLedgerService();
const PRICE = DUSK_MARKET_ITEM.priceDuskits;
const ROLE_ID = DUSK_MARKET_ITEM.roleId;

let sequence = 0;
const next = () => (sequence += 1);
const guild = () => `7${String(next()).padStart(17, "0")}`;
const user = () => `8${String(next()).padStart(17, "0")}`;
const request = () => `interaction-${next()}`;

/** In-memory stand-in for Discord: role membership plus scripted grant outcomes. No network, no real role. */
class FakeRoleProvider implements DuskMarketRoleProvider {
  readonly members = new Map<string, Set<string>>();
  grantCalls = 0;
  checkCalls = 0;
  /** What grantRole reports. "unknown-applied" and "throw-applied" grant the role but lose the answer. */
  grantMode: "granted" | "failed" | "unknown" | "unknown-applied" | "throw" | "throw-applied" = "granted";
  presenceOverride: DuskMarketRolePresence | null = null;
  async checkRole(input: { guildId: string; discordUserId: string; roleId: string }): Promise<DuskMarketRolePresence> {
    this.checkCalls += 1;
    if (this.presenceOverride) return this.presenceOverride;
    return this.has(input.guildId, input.discordUserId) ? "present" : "absent";
  }
  async grantRole(input: { guildId: string; discordUserId: string; roleId: string }): Promise<DuskMarketRoleGrantResult> {
    this.grantCalls += 1;
    expect(input.roleId).toBe(ROLE_ID);
    if (this.grantMode === "failed") return { status: "failed", code: "MISSING_PERMISSIONS" };
    if (this.grantMode === "unknown") return { status: "unknown" };
    if (this.grantMode === "throw") throw new Error("socket hang up");
    this.give(input.guildId, input.discordUserId);
    if (this.grantMode === "unknown-applied") return { status: "unknown" };
    if (this.grantMode === "throw-applied") throw new Error("socket hang up");
    return { status: "granted" };
  }
  has(guildId: string, userId: string) {
    return this.members.get(guildId)?.has(userId) ?? false;
  }
  give(guildId: string, userId: string) {
    this.members.set(guildId, (this.members.get(guildId) ?? new Set()).add(userId));
  }
  remove(guildId: string, userId: string) {
    this.members.get(guildId)?.delete(userId);
  }
}

type Setup = { eligibility?: DuskMarketEligibility; enabled?: boolean; grantLeaseMs?: number; now?: () => Date };
function build(roles: FakeRoleProvider, over: Setup = {}, ledgerOverride?: ConstructorParameters<typeof DuskMarketService>[0]) {
  return new DuskMarketService({
    ledger,
    roleProvider: roles,
    eligibilityProvider: { evaluate: async () => over.eligibility ?? { status: "eligible" } },
    isEnabled: () => over.enabled ?? true,
    grantLeaseMs: over.grantLeaseMs,
    now: over.now,
    ...ledgerOverride,
  });
}

async function fund(guildId: string, discordUserId: string, amount: number) {
  const n = next();
  await ledger.recordEarning({
    guildId,
    discordUserId,
    amount,
    sourceEventType: "TEST_FIXTURE_FUNDING",
    sourceEventId: `fixture-${n}`,
    idempotencyKey: `fixture-${n}`,
    reason: "Disposable test fixture funding",
  });
}

const spends = async (guildId: string, discordUserId: string) => {
  const ref = await ledger.getWalletRef(guildId, discordUserId);
  if (!ref) return [];
  return prisma.duskLedgerEntry.findMany({ where: { walletId: ref.walletId, transactionType: "SPEND" } });
};
const purchases = async (guildId: string, discordUserId: string) => {
  const ref = await ledger.getWalletRef(guildId, discordUserId);
  if (!ref) return [];
  return prisma.duskMarketPurchase.findMany({ where: { guildId, identityId: ref.identityId }, orderBy: { createdAt: "asc" } });
};
const balance = (guildId: string, discordUserId: string) => ledger.getBalance(guildId, discordUserId);

/** Persists a purchase exactly as an interrupted run would have left it, using the real ledger for the charge. */
async function seedPurchase(
  guildId: string,
  discordUserId: string,
  state: "CHARGE_PENDING" | "CHARGED" | "GRANTING",
  updatedAt = new Date(),
) {
  const ref = await ledger.getWalletRef(guildId, discordUserId);
  if (!ref) throw new Error("fund the wallet before seeding");
  const row = await prisma.duskMarketPurchase.create({
    data: {
      guildId,
      identityId: ref.identityId,
      walletId: ref.walletId,
      requestId: request(),
      itemKey: DUSK_MARKET_ITEM.key,
      priceDuskits: PRICE,
      roleId: ROLE_ID,
      state: "CHARGE_PENDING",
    },
  });
  if (state === "CHARGE_PENDING") return row;
  const charge = await ledger.spend({
    guildId,
    discordUserId,
    amount: PRICE,
    sourceEventType: "DUSK_MARKET_PURCHASE",
    sourceEventId: row.id,
    idempotencyKey: `dusk-market:${row.id}:charge`,
    reason: `Dusk Market purchase: ${DUSK_MARKET_ITEM.name}`,
  });
  if (charge.outcome !== "applied") throw new Error("seed charge failed");
  return prisma.duskMarketPurchase.update({
    where: { id: row.id },
    data: { state, chargeEntryId: charge.entry.id, updatedAt },
  });
}

const adminReverse = async (guildId: string, discordUserId: string, entryId: string) =>
  ledger.reverse({
    guildId,
    discordUserId,
    originalEntryId: entryId,
    sourceEventType: "DUSK_MARKET_TECHNICAL_REVERSAL",
    sourceEventId: `reversal-${next()}`,
    idempotencyKey: `reversal-${next()}`,
    reason: "Proven failed delivery; admin technical reversal",
    actorDiscordUserId: `9${String(next()).padStart(17, "0")}`,
  });

describe.skipIf(!databaseUrl)("Dusk Market purchase (PostgreSQL)", () => {
  afterAll(async () => {
    await prisma.$disconnect();
  });

  describe("default-off gate and unavailable evidence", () => {
    it("charges and grants nothing while the gate is off", async () => {
      const g = guild();
      const u = user();
      await fund(g, u, 500);
      const roles = new FakeRoleProvider();
      const result = await build(roles, { enabled: false }).purchase({ guildId: g, discordUserId: u, requestId: request() });
      expect(result).toEqual({ outcome: "disabled" });
      expect(await balance(g, u)).toBe(500);
      expect(await purchases(g, u)).toHaveLength(0);
      expect(roles.grantCalls + roles.checkCalls).toBe(0);
    });

    it("is off by default in every environment and in the production wiring", async () => {
      expect(isDuskMarketPurchaseEnabled({})).toBe(false);
      expect(isDuskMarketPurchaseEnabled({ POLLING_MODE: "active", POLLING_ENV: "production" })).toBe(false);
      expect(isDuskMarketPurchaseEnabled({ DUSK_MARKET_PURCHASES_ENABLED: "true" })).toBe(false);
      expect(isDuskMarketPurchaseEnabled({ POLLING_MODE: "mirror", POLLING_ENV: "production", DUSK_MARKET_PURCHASES_ENABLED: "true" })).toBe(false);
      expect(isDuskMarketPurchaseEnabled({ POLLING_MODE: "active", POLLING_ENV: "staging", DUSK_MARKET_PURCHASES_ENABLED: "true" })).toBe(false);
      expect(isDuskMarketPurchaseEnabled({ POLLING_MODE: "active", POLLING_ENV: "production", NODE_ENV: "development", DUSK_MARKET_PURCHASES_ENABLED: "true" })).toBe(false);
      expect(isDuskMarketPurchaseEnabled({ POLLING_MODE: "active", POLLING_ENV: "production", DUSK_MARKET_PURCHASES_ENABLED: "true" })).toBe(true);
      const g = guild();
      const u = user();
      await fund(g, u, 500);
      expect(await duskMarketService.purchase({ guildId: g, discordUserId: u, requestId: request() })).toEqual({ outcome: "disabled" });
      // Even with the gate forced open, the shipped providers can neither verify eligibility nor grant a role.
      const opened = new DuskMarketService({ ledger, isEnabled: () => true });
      expect((await opened.purchase({ guildId: g, discordUserId: u, requestId: request() })).outcome).toBe("eligibility_unavailable");
      expect(await balance(g, u)).toBe(500);
      expect(await purchases(g, u)).toHaveLength(0);
    });

    it.each([
      ["unavailable", { status: "unavailable", reason: "no evidence" } as const, "eligibility_unavailable"],
      ["ineligible", { status: "ineligible", reason: "violation in the last 30 days" } as const, "ineligible"],
    ])("never charges when eligibility is %s", async (_label, eligibility, outcome) => {
      const g = guild();
      const u = user();
      await fund(g, u, 500);
      const roles = new FakeRoleProvider();
      const result = await build(roles, { eligibility }).purchase({ guildId: g, discordUserId: u, requestId: request() });
      expect(result.outcome).toBe(outcome);
      expect(await balance(g, u)).toBe(500);
      expect(await purchases(g, u)).toHaveLength(0);
      expect(roles.grantCalls).toBe(0);
    });

    it("refuses without charging when the role is already held or cannot be verified", async () => {
      const g = guild();
      const u = user();
      await fund(g, u, 500);
      const roles = new FakeRoleProvider();
      roles.give(g, u);
      expect((await build(roles).purchase({ guildId: g, discordUserId: u, requestId: request() })).outcome).toBe("role_already_held");
      roles.remove(g, u);
      roles.presenceOverride = "unknown";
      expect((await build(roles).purchase({ guildId: g, discordUserId: u, requestId: request() })).outcome).toBe("role_unverifiable");
      expect(await balance(g, u)).toBe(500);
      expect(await purchases(g, u)).toHaveLength(0);
      expect(roles.grantCalls).toBe(0);
    });
  });

  describe("charge and grant", () => {
    it("charges exactly 100 once, records the ledger entry and grants the dedicated role once", async () => {
      const g = guild();
      const u = user();
      await fund(g, u, PRICE);
      const roles = new FakeRoleProvider();
      const requestId = request();
      const result = await build(roles).purchase({ guildId: g, discordUserId: u, requestId });
      expect(result).toMatchObject({ outcome: "purchased", duplicate: false });
      expect(await balance(g, u)).toBe(0);
      const [entry] = await spends(g, u);
      expect(entry).toMatchObject({ amount: -PRICE, sourceEventType: "DUSK_MARKET_PURCHASE" });
      const [purchase] = await purchases(g, u);
      expect(purchase).toMatchObject({ state: "ACTIVE", chargeEntryId: entry!.id, priceDuskits: PRICE, roleId: ROLE_ID });
      expect(entry!.sourceEventId).toBe(purchase!.id);
      expect(roles.grantCalls).toBe(1);
      expect(roles.has(g, u)).toBe(true);
    });

    it("keeps insufficient funds free: no row, no charge, no grant, and a later purchase still works", async () => {
      const g = guild();
      const u = user();
      await fund(g, u, PRICE - 1);
      const roles = new FakeRoleProvider();
      const market = build(roles);
      expect(await market.purchase({ guildId: g, discordUserId: u, requestId: request() })).toEqual({ outcome: "insufficient_funds", balance: PRICE - 1 });
      expect(await balance(g, u)).toBe(PRICE - 1);
      expect(await purchases(g, u)).toHaveLength(0);
      expect(roles.grantCalls).toBe(0);
      await fund(g, u, 1);
      expect((await market.purchase({ guildId: g, discordUserId: u, requestId: request() })).outcome).toBe("purchased");
      expect(await spends(g, u)).toHaveLength(1);
    });

    it("never overdraws when the balance disappears between the check and the charge", async () => {
      const g = guild();
      const u = user();
      await fund(g, u, PRICE);
      const roles = new FakeRoleProvider();
      const raced = await seedPurchase(g, u, "CHARGE_PENDING");
      // Another spend takes the balance before the pending purchase is charged.
      await ledger.spend({
        guildId: g, discordUserId: u, amount: PRICE, sourceEventType: "TEST_FIXTURE_SPEND", sourceEventId: `s-${next()}`,
        idempotencyKey: `s-${next()}`, reason: "Disposable test fixture spend",
      });
      const result = await build(roles).purchase({ guildId: g, discordUserId: u, requestId: raced.requestId });
      expect(result).toMatchObject({ outcome: "insufficient_funds" });
      expect(await balance(g, u)).toBe(0);
      expect((await purchases(g, u))[0]!.state).toBe("NOT_CHARGED");
      expect(roles.grantCalls).toBe(0);
      // The released slot allows a fresh purchase once funded again.
      await fund(g, u, PRICE);
      expect((await build(roles).purchase({ guildId: g, discordUserId: u, requestId: request() })).outcome).toBe("purchased");
    });

    it("limits a member to one active entitlement and does not charge a second time", async () => {
      const g = guild();
      const u = user();
      await fund(g, u, PRICE * 3);
      const roles = new FakeRoleProvider();
      const market = build(roles);
      await market.purchase({ guildId: g, discordUserId: u, requestId: request() });
      const again = await market.purchase({ guildId: g, discordUserId: u, requestId: request() });
      expect(again).toMatchObject({ outcome: "purchased", duplicate: true });
      expect(await balance(g, u)).toBe(PRICE * 2);
      expect(await spends(g, u)).toHaveLength(1);
      expect(roles.grantCalls).toBe(1);
    });

    it("keeps entitlements independent per guild", async () => {
      const u = user();
      const [g1, g2] = [guild(), guild()];
      await fund(g1, u, PRICE);
      await fund(g2, u, PRICE);
      const roles = new FakeRoleProvider();
      const market = build(roles);
      expect((await market.purchase({ guildId: g1, discordUserId: u, requestId: request() })).outcome).toBe("purchased");
      expect((await market.purchase({ guildId: g2, discordUserId: u, requestId: request() })).outcome).toBe("purchased");
      expect(roles.grantCalls).toBe(2);
    });
  });

  describe("duplicate clicks and replay", () => {
    it("replaying a completed request changes nothing", async () => {
      const g = guild();
      const u = user();
      await fund(g, u, PRICE * 2);
      const roles = new FakeRoleProvider();
      const market = build(roles);
      const requestId = request();
      await market.purchase({ guildId: g, discordUserId: u, requestId });
      const replay = await market.purchase({ guildId: g, discordUserId: u, requestId });
      expect(replay).toMatchObject({ outcome: "purchased", duplicate: true });
      expect(await spends(g, u)).toHaveLength(1);
      expect(roles.grantCalls).toBe(1);
      expect(await balance(g, u)).toBe(PRICE);
    });

    it.each([
      ["the same interaction", () => "shared-click"],
      ["different interactions", () => request()],
    ])("charges and grants once for ten concurrent clicks from %s", async (_label, requestFor) => {
      const g = guild();
      const u = user();
      await fund(g, u, PRICE * 5);
      const roles = new FakeRoleProvider();
      const markets = Array.from({ length: 10 }, () => build(roles));
      const results = await Promise.all(
        markets.map((market) => market.purchase({ guildId: g, discordUserId: u, requestId: `${requestFor()}-${g}` })),
      );
      for (const result of results) expect(["purchased", "in_progress"]).toContain(result.outcome);
      expect(await spends(g, u)).toHaveLength(1);
      expect(await balance(g, u)).toBe(PRICE * 4);
      expect(roles.grantCalls).toBe(1);
      const held = (await purchases(g, u)).filter((row) => row.state !== "NOT_CHARGED" && row.state !== "REVERSED");
      expect(held).toHaveLength(1);
      expect(held[0]!.state).toBe("ACTIVE");
    });

    it("finishes after a restart that lost the ledger response, with one charge", async () => {
      const g = guild();
      const u = user();
      await fund(g, u, PRICE);
      const roles = new FakeRoleProvider();
      const lossy = {
        getWalletRef: ledger.getWalletRef.bind(ledger),
        hasReversal: ledger.hasReversal.bind(ledger),
        // The debit commits, then the process "dies" before it can record the result.
        spend: async (input: Parameters<typeof ledger.spend>[0]) => {
          await ledger.spend(input);
          throw new Error("connection lost after commit");
        },
      };
      const requestId = request();
      const first = await build(roles, {}, { ledger: lossy }).purchase({ guildId: g, discordUserId: u, requestId });
      expect(first).toMatchObject({ outcome: "in_progress", state: "CHARGE_PENDING" });
      expect(await balance(g, u)).toBe(0);
      expect(roles.grantCalls).toBe(0);
      // A new process, a new interaction id, the real ledger: the pending purchase is resumed, not repeated.
      const resumed = await build(roles).purchase({ guildId: g, discordUserId: u, requestId: request() });
      expect(resumed).toMatchObject({ outcome: "purchased" });
      expect(await spends(g, u)).toHaveLength(1);
      expect(await balance(g, u)).toBe(0);
      expect(roles.grantCalls).toBe(1);
      expect((await purchases(g, u))).toHaveLength(1);
    });

    it("grants once when a restart finds a charged purchase that was never granted", async () => {
      const g = guild();
      const u = user();
      await fund(g, u, PRICE);
      const seeded = await seedPurchase(g, u, "CHARGED");
      const roles = new FakeRoleProvider();
      const result = await build(roles).purchase({ guildId: g, discordUserId: u, requestId: seeded.requestId });
      expect(result.outcome).toBe("purchased");
      expect(roles.grantCalls).toBe(1);
      expect(await spends(g, u)).toHaveLength(1);
    });
  });

  describe("failed role grant", () => {
    it("holds the charge, never retries blindly, and releases only after an admin reversal", async () => {
      const g = guild();
      const u = user();
      await fund(g, u, PRICE);
      const roles = new FakeRoleProvider();
      roles.grantMode = "failed";
      const market = build(roles);
      const first = await market.purchase({ guildId: g, discordUserId: u, requestId: request() });
      expect(first.outcome).toBe("grant_failed");
      expect(roles.has(g, u)).toBe(false);
      expect(await balance(g, u)).toBe(0);

      // Even once Discord would work, a second click must not charge or grant on top of the held purchase.
      roles.grantMode = "granted";
      const second = await market.purchase({ guildId: g, discordUserId: u, requestId: request() });
      expect(second.outcome).toBe("grant_failed");
      expect(await spends(g, u)).toHaveLength(1);
      expect(roles.grantCalls).toBe(1);

      const [held] = await purchases(g, u);
      expect(held).toMatchObject({ state: "GRANT_FAILED", detailCode: "MISSING_PERMISSIONS" });
      await adminReverse(g, u, held!.chargeEntryId!);
      expect(await balance(g, u)).toBe(PRICE);

      // The next click sees the immutable reversal, releases the slot, and only a following click buys again.
      expect((await market.purchase({ guildId: g, discordUserId: u, requestId: request() })).outcome).toBe("reversed");
      expect((await purchases(g, u))[0]!.state).toBe("REVERSED");
      const rebuy = await market.purchase({ guildId: g, discordUserId: u, requestId: request() });
      expect(rebuy.outcome).toBe("purchased");
      expect(await balance(g, u)).toBe(0);
      expect(roles.has(g, u)).toBe(true);
    });
  });

  describe("unknown grant outcome", () => {
    it.each([["throws", "throw-applied"], ["answers unknown", "unknown-applied"]] as const)(
      "confirms from observed presence, without a second grant or charge, when the provider %s after granting",
      async (_label, mode) => {
        const g = guild();
        const u = user();
        await fund(g, u, PRICE * 2);
        const roles = new FakeRoleProvider();
        roles.grantMode = mode;
        const market = build(roles);
        // The grant took effect but its answer was lost: the role itself is the evidence.
        const first = await market.purchase({ guildId: g, discordUserId: u, requestId: request() });
        expect(first).toMatchObject({ outcome: "purchased", duplicate: false });
        expect(roles.grantCalls).toBe(1);
        expect(await spends(g, u)).toHaveLength(1);
        expect(await balance(g, u)).toBe(PRICE);
        expect((await purchases(g, u))[0]).toMatchObject({ state: "ACTIVE", detailCode: "RECONCILED_PRESENT" });
      },
    );

    it("treats an absent role after an unknown outcome as unresolved, not as failure or a win, until the role is seen", async () => {
      const g = guild();
      const u = user();
      await fund(g, u, PRICE * 2);
      const roles = new FakeRoleProvider();
      roles.grantMode = "unknown";
      const market = build(roles);
      expect((await market.purchase({ guildId: g, discordUserId: u, requestId: request() })).outcome).toBe("under_review");
      roles.grantMode = "granted";
      for (let click = 0; click < 3; click += 1) {
        expect((await market.purchase({ guildId: g, discordUserId: u, requestId: request() })).outcome).toBe("under_review");
      }
      expect(roles.grantCalls).toBe(1);
      expect(await spends(g, u)).toHaveLength(1);
      expect(await balance(g, u)).toBe(PRICE);
      expect((await purchases(g, u))[0]!.state).toBe("GRANT_UNKNOWN");
      // Discord later shows the role: that is the proof, and it is still the original single charge.
      roles.give(g, u);
      expect(await market.purchase({ guildId: g, discordUserId: u, requestId: request() })).toMatchObject({ outcome: "purchased" });
      expect(roles.grantCalls).toBe(1);
      expect(await spends(g, u)).toHaveLength(1);
    });

    it("does not auto-release when the role is present although the charge was reversed", async () => {
      const g = guild();
      const u = user();
      await fund(g, u, PRICE);
      const roles = new FakeRoleProvider();
      roles.grantMode = "unknown";
      const market = build(roles);
      await market.purchase({ guildId: g, discordUserId: u, requestId: request() });
      await adminReverse(g, u, (await purchases(g, u))[0]!.chargeEntryId!);
      roles.give(g, u);
      expect((await market.purchase({ guildId: g, discordUserId: u, requestId: request() })).outcome).toBe("under_review");
      expect((await purchases(g, u))[0]!.state).toBe("GRANT_UNKNOWN");
    });

    it("releases an unknown purchase once an admin reversed it and the role is confirmed absent", async () => {
      const g = guild();
      const u = user();
      await fund(g, u, PRICE);
      const roles = new FakeRoleProvider();
      roles.grantMode = "unknown";
      const market = build(roles);
      await market.purchase({ guildId: g, discordUserId: u, requestId: request() });
      await adminReverse(g, u, (await purchases(g, u))[0]!.chargeEntryId!);
      expect((await market.purchase({ guildId: g, discordUserId: u, requestId: request() })).outcome).toBe("reversed");
      expect(await balance(g, u)).toBe(PRICE);
    });
  });

  describe("interrupted grant and missing roles", () => {
    it("leaves a grant that is still within its lease alone", async () => {
      const g = guild();
      const u = user();
      await fund(g, u, PRICE);
      const roles = new FakeRoleProvider();
      const now = new Date();
      const seeded = await seedPurchase(g, u, "GRANTING", now);
      const result = await build(roles, { now: () => new Date(now.getTime() + 1000), grantLeaseMs: 60_000 }).purchase({
        guildId: g, discordUserId: u, requestId: seeded.requestId,
      });
      expect(result).toMatchObject({ outcome: "in_progress", state: "GRANTING" });
      expect(roles.grantCalls + roles.checkCalls).toBe(0);
    });

    it("confirms a stale grant from presence and never regrants", async () => {
      const g = guild();
      const u = user();
      await fund(g, u, PRICE);
      const roles = new FakeRoleProvider();
      roles.give(g, u);
      const seeded = await seedPurchase(g, u, "GRANTING", new Date(Date.now() - 3_600_000));
      const result = await build(roles).purchase({ guildId: g, discordUserId: u, requestId: seeded.requestId });
      expect(result.outcome).toBe("purchased");
      expect(roles.grantCalls).toBe(0);
      expect((await purchases(g, u))[0]).toMatchObject({ state: "ACTIVE", detailCode: "OBSERVED_PRESENT" });
    });

    it("sends a stale grant with no role to review instead of regranting", async () => {
      const g = guild();
      const u = user();
      await fund(g, u, PRICE);
      const roles = new FakeRoleProvider();
      const seeded = await seedPurchase(g, u, "GRANTING", new Date(Date.now() - 3_600_000));
      const result = await build(roles).purchase({ guildId: g, discordUserId: u, requestId: seeded.requestId });
      expect(result.outcome).toBe("under_review");
      expect(roles.grantCalls).toBe(0);
      expect((await purchases(g, u))[0]!.state).toBe("GRANT_UNKNOWN");
    });

    it("does not treat a missing role as proof of a win, a refund or a new purchase right", async () => {
      const g = guild();
      const u = user();
      await fund(g, u, PRICE * 3);
      const roles = new FakeRoleProvider();
      const market = build(roles);
      await market.purchase({ guildId: g, discordUserId: u, requestId: request() });
      roles.remove(g, u);
      const result = await market.purchase({ guildId: g, discordUserId: u, requestId: request() });
      expect(result).toMatchObject({ outcome: "purchased", duplicate: true });
      expect(roles.grantCalls).toBe(1);
      expect(await spends(g, u)).toHaveLength(1);
      expect(await balance(g, u)).toBe(PRICE * 2);
      expect((await purchases(g, u))[0]!.state).toBe("ACTIVE");
    });
  });

  describe("database guards", () => {
    it("rejects a second slot-holding purchase and allows one after the slot is released", async () => {
      const g = guild();
      const u = user();
      await fund(g, u, PRICE * 2);
      const first = await seedPurchase(g, u, "CHARGE_PENDING");
      const ref = (await ledger.getWalletRef(g, u))!;
      const insert = () =>
        prisma.duskMarketPurchase.create({
          data: {
            guildId: g, identityId: ref.identityId, walletId: ref.walletId, requestId: request(),
            itemKey: DUSK_MARKET_ITEM.key, priceDuskits: PRICE, roleId: ROLE_ID, state: "CHARGE_PENDING",
          },
        });
      await expect(insert()).rejects.toMatchObject({ code: "P2002" });
      await prisma.duskMarketPurchase.update({ where: { id: first.id }, data: { state: "NOT_CHARGED" } });
      await expect(insert()).resolves.toMatchObject({ state: "CHARGE_PENDING" });
    });

    it("never deletes purchases, never rewrites their identity or charge evidence, and freezes released ones", async () => {
      const g = guild();
      const u = user();
      await fund(g, u, PRICE * 2);
      const charged = await seedPurchase(g, u, "CHARGED");
      await expect(prisma.duskMarketPurchase.delete({ where: { id: charged.id } })).rejects.toThrow(/never deleted/);
      await expect(prisma.duskMarketPurchase.update({ where: { id: charged.id }, data: { priceDuskits: 1 } })).rejects.toThrow(/immutable/);
      await expect(prisma.duskMarketPurchase.update({ where: { id: charged.id }, data: { chargeEntryId: null } })).rejects.toThrow(/immutable|charge_evidence/);
      await prisma.duskMarketPurchase.update({ where: { id: charged.id }, data: { state: "REVERSED" } });
      await expect(prisma.duskMarketPurchase.update({ where: { id: charged.id }, data: { state: "ACTIVE" } })).rejects.toThrow(/cannot change state/);
    });

    it("requires charge evidence for every state after the charge and ties one ledger entry to one purchase", async () => {
      const g = guild();
      const u = user();
      await fund(g, u, PRICE * 2);
      const pending = await seedPurchase(g, u, "CHARGE_PENDING");
      await expect(prisma.duskMarketPurchase.update({ where: { id: pending.id }, data: { state: "ACTIVE" } })).rejects.toThrow();
      const ref = (await ledger.getWalletRef(g, u))!;
      await prisma.duskMarketPurchase.update({ where: { id: pending.id }, data: { state: "NOT_CHARGED" } });
      await expect(
        prisma.duskMarketPurchase.create({
          data: {
            guildId: g, identityId: ref.identityId, walletId: ref.walletId, requestId: request(),
            itemKey: DUSK_MARKET_ITEM.key, priceDuskits: PRICE, roleId: ROLE_ID, state: "CHARGED",
          },
        }),
      ).rejects.toThrow(/charge_evidence/);
      // A ledger entry can back at most one purchase.
      const charged = await seedPurchase(g, u, "CHARGED");
      await prisma.duskMarketPurchase.update({ where: { id: charged.id }, data: { state: "REVERSED" } });
      await expect(
        prisma.duskMarketPurchase.create({
          data: {
            guildId: g, identityId: ref.identityId, walletId: ref.walletId, requestId: request(),
            itemKey: DUSK_MARKET_ITEM.key, priceDuskits: PRICE, roleId: ROLE_ID, state: "REVERSED",
            chargeEntryId: charged.chargeEntryId,
          },
        }),
      ).rejects.toMatchObject({ code: "P2002" });
    });
  });

  describe("preview", () => {
    it("is read-only: a member without a wallet gets a zero balance and no rows are created", async () => {
      const g = guild();
      const u = user();
      const roles = new FakeRoleProvider();
      const preview = await build(roles, { enabled: false, eligibility: { status: "unavailable", reason: "no evidence" } }).getPreview({ guildId: g, discordUserId: u });
      expect(preview).toMatchObject({ purchasesOpen: false, balance: 0, heldState: null, eligibility: { status: "unavailable" } });
      expect(preview.item).toMatchObject({ priceDuskits: 100, roleId: ROLE_ID });
      expect(await ledger.getWalletRef(g, u)).toBeNull();
      expect(roles.grantCalls + roles.checkCalls).toBe(0);
    });

    it("reports the held entitlement state without changing anything", async () => {
      const g = guild();
      const u = user();
      await fund(g, u, PRICE);
      const roles = new FakeRoleProvider();
      const market = build(roles);
      await market.purchase({ guildId: g, discordUserId: u, requestId: request() });
      const before = await purchases(g, u);
      const preview = await market.getPreview({ guildId: g, discordUserId: u });
      expect(preview).toMatchObject({ balance: 0, heldState: "ACTIVE" });
      expect(await purchases(g, u)).toEqual(before);
      expect(roles.grantCalls).toBe(1);
    });
  });
});
