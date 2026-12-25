import { PrismaClient } from "@prisma/client";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Dusk } from "../src/commands/Dusk";
import { DuskEntitlementService } from "../src/services/DuskEntitlementService";
import { duskLedgerService } from "../src/services/DuskLedgerService";
import {
  DuskGuildEconomyPurchaseConfigChangedError,
  DuskGuildEconomyStaleRevisionError,
  assertDuskGuildEconomyMarketSnapshotForReservation,
  enableDuskGuildEconomyDatabaseAuthority,
  getDuskGuildEconomyAuthority,
  defaultDuskGuildEconomyConfig,
  updateDuskGuildEconomySettings,
} from "../src/services/DuskGuildEconomySettings";
import { snapshotTransferRewardTerms } from "../src/services/TransferSwapState";
import { assertDisposableDatabaseUrl, resetDisposableDatabase } from "./helpers/disposableDatabase";

const databaseUrl = process.env.DUSK_GUILD_ECONOMY_PG_TEST_URL;
const BASE = "dusk_guild_economy_setup_test" as const;
if (databaseUrl) {
  assertDisposableDatabaseUrl(databaseUrl, BASE);
  process.env.DATABASE_URL = databaseUrl;
}
const admin = new PrismaClient(databaseUrl ? { datasources: { db: { url: databaseUrl } } } : undefined);
const GUILD_A = "200000000000000011";
const GUILD_B = "200000000000000012";
const ADMIN_ID = "200000000000000021";

function makeGuild(isAdmin: boolean) {
  return {
    members: { fetch: vi.fn().mockResolvedValue({ permissions: { has: () => isAdmin } }) },
  };
}

function setupInteraction(isAdmin: boolean) {
  const collector = { on: vi.fn() };
  const message = { createMessageComponentCollector: vi.fn(() => collector) };
  const guild = makeGuild(isAdmin);
  return {
    collector,
    guild,
    value: {
      id: "guild-economy-setup-interaction",
      guildId: GUILD_A,
      guild,
      user: { id: ADMIN_ID },
      deferReply: vi.fn(),
      reply: vi.fn(),
      editReply: vi.fn(),
      fetchReply: vi.fn().mockResolvedValue(message),
      options: { getBoolean: vi.fn(() => true) },
    },
  };
}

describe.skipIf(!databaseUrl)("guild Dusk economy setup with disposable PostgreSQL", () => {
  beforeEach(async () => {
    vi.restoreAllMocks();
    await resetDisposableDatabase(admin, databaseUrl!, [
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
      "BotSetting",
      "TrackedClanGuildConfig",
    ], BASE);
  });

  afterAll(async () => {
    await admin.$disconnect();
  });

  it("uses the actual private /dusk setup component path and requires a freshly verified administrator", async () => {
    const refused = setupInteraction(false);
    await Dusk.run({} as never, refused.value as never, {} as never);
    expect(refused.value.reply).toHaveBeenCalledWith(expect.objectContaining({ ephemeral: true }));
    expect(refused.collector.on).not.toHaveBeenCalled();
    expect((await getDuskGuildEconomyAuthority(GUILD_A)).source).toBe("legacy");

    await enableDuskGuildEconomyDatabaseAuthority({ actor: "test-operator", reason: "test database authority", expectedImportedGuilds: [] });

    const opened = setupInteraction(true);
    await Dusk.run({} as never, opened.value as never, {} as never);
    const collect = opened.collector.on.mock.calls.find(([event]) => event === "collect")?.[1];
    expect(collect).toBeTypeOf("function");
    const click = {
      customId: "dusk-setup:guild-economy-setup-interaction:rev:0:earning",
      guildId: GUILD_A,
      guild: opened.guild,
      user: { id: ADMIN_ID },
      isButton: () => true,
      deferUpdate: vi.fn(),
      followUp: vi.fn(),
    };
    const beforeClick = Date.now();
    await collect(click);
    expect(click.deferUpdate).toHaveBeenCalledOnce();
    const authority = await getDuskGuildEconomyAuthority(GUILD_A);
    expect(authority.source).toBe("database");
    if (authority.source !== "database") throw new Error("expected persisted guild settings");
    expect(authority.config.earning.enabled).toBe(true);
    expect(Date.parse(authority.config.earning.effectiveStartsAt!)).toBeGreaterThanOrEqual(beforeClick);
    expect(authority.config.audit.at(-1)).toMatchObject({ actor: ADMIN_ID, reason: "Guild administrator enabled earning" });
  });

  it("keeps settings guild-local and rejects stale edits and stale Market reservation snapshots", async () => {
    const a = await updateDuskGuildEconomySettings({
      guildId: GUILD_A,
      expectedRevision: 0,
      actor: ADMIN_ID,
      reason: "configure guild A item",
      patch: { market: { personalPlusOne: { enabled: true, roleId: "300000000000000001", priceDuskits: 125 }, mode: "open" } },
    });
    const b = await updateDuskGuildEconomySettings({
      guildId: GUILD_B,
      expectedRevision: 0,
      actor: "200000000000000022",
      reason: "configure guild B item",
      patch: { market: { personalPlusOne: { enabled: true, roleId: "300000000000000002", priceDuskits: 250 }, mode: "open" } },
    });
    expect(a.market.personalPlusOne).toMatchObject({ roleId: "300000000000000001", priceDuskits: 125 });
    expect(b.market.personalPlusOne).toMatchObject({ roleId: "300000000000000002", priceDuskits: 250 });
    await expect(updateDuskGuildEconomySettings({
      guildId: GUILD_A,
      expectedRevision: 0,
      actor: ADMIN_ID,
      reason: "stale edit",
      patch: { market: { mode: "held" } },
    })).rejects.toBeInstanceOf(DuskGuildEconomyStaleRevisionError);

    await updateDuskGuildEconomySettings({
      guildId: GUILD_A,
      expectedRevision: a.revision,
      actor: ADMIN_ID,
      reason: "change price prospectively",
      patch: { market: { personalPlusOne: { priceDuskits: 300 } } },
    });
    await expect(admin.$transaction((tx) => assertDuskGuildEconomyMarketSnapshotForReservation(GUILD_A, a.revision, tx)))
      .rejects.toBeInstanceOf(DuskGuildEconomyPurchaseConfigChangedError);
    const currentB = await getDuskGuildEconomyAuthority(GUILD_B);
    expect(currentB.source).toBe("database");
    if (currentB.source === "database") expect(currentB.config.market.personalPlusOne.priceDuskits).toBe(250);
  });

  it("starts new earning and paid-transfer admissions at their configured boundary and keeps holds effective", async () => {
    await enableDuskGuildEconomyDatabaseAuthority({ actor: "test-operator", reason: "test database authority", expectedImportedGuilds: [] });
    const at = new Date(Date.now() + 60_000);
    const setup = defaultDuskGuildEconomyConfig(GUILD_A);
    const seeded = await admin.botSetting.create({ key: `dusk_guild_economy:${GUILD_A}`, value: JSON.stringify({ ...setup, revision: 0 }) });
    expect(seeded.key).toBe(`dusk_guild_economy:${GUILD_A}`);
    const active = await updateDuskGuildEconomySettings({
      guildId: GUILD_A,
      expectedRevision: 0,
      actor: ADMIN_ID,
      reason: "enable earning and paid transfer preview",
      at,
      patch: {
        earning: { enabled: true, effectiveStartsAt: new Date(at.getTime() - 60_000).toISOString() },
        transfer: { mode: "on", paidEnabled: true, clanTags: ["#ABC123", "#DEF456"], effectiveStartsAt: new Date(at.getTime() - 60_000).toISOString(), paidEffectiveStartsAt: new Date(at.getTime() + 60_000).toISOString() },
      },
    });
    expect(Date.parse(active.earning.effectiveStartsAt!)).toBeGreaterThanOrEqual(at.getTime());
    expect(Date.parse(active.transfer.effectiveStartsAt!)).toBeGreaterThanOrEqual(at.getTime());
    const beforePaidStart = await admin.$transaction((tx) => snapshotTransferRewardTerms(GUILD_A, at, "policy-test", tx));
    expect(beforePaidStart).toMatchObject({ acceptanceEnabled: true, paidRewardAtAcceptance: false, paidRewardStartsAt: null, rewardPolicyVersion: null });
    const paidTerms = await admin.$transaction((tx) => snapshotTransferRewardTerms(GUILD_A, new Date(at.getTime() + 60_001), "policy-test", tx));
    expect(paidTerms).toMatchObject({ acceptanceEnabled: true, paidRewardAtAcceptance: true, rewardPolicyVersion: "policy-test" });
    const held = await updateDuskGuildEconomySettings({
      guildId: GUILD_A,
      expectedRevision: active.revision,
      actor: ADMIN_ID,
      reason: "hold new transfers",
      at: new Date(at.getTime() + 1),
      patch: { transfer: { mode: "off", paidEnabled: false } },
    });
    const heldTerms = await admin.$transaction((tx) => snapshotTransferRewardTerms(GUILD_A, new Date(at.getTime() + 2), "policy-test", tx));
    expect(held.transfer.mode).toBe("off");
    expect(heldTerms.acceptanceEnabled).toBe(false);
  });

  it("keeps a pending Market reservation's original price and role through later edits and a local hold", async () => {
    await enableDuskGuildEconomyDatabaseAuthority({ actor: "test-operator", reason: "test database authority", expectedImportedGuilds: [] });
    const config = await updateDuskGuildEconomySettings({
      guildId: GUILD_A,
      expectedRevision: 0,
      actor: ADMIN_ID,
      reason: "open supported item",
      patch: { market: { mode: "open", personalPlusOne: { enabled: true, priceDuskits: 125, roleId: "300000000000000001" } } },
    });
    await duskLedgerService.recordEarning({
      guildId: GUILD_A,
      discordUserId: ADMIN_ID,
      amount: 500,
      sourceEventType: "test-funding",
      sourceEventId: "market-snapshot-funding",
      idempotencyKey: "market-snapshot-funding",
      reason: "synthetic test funding",
    });
    let reads = 0;
    const roles = {
      grantProblem: vi.fn(async (roleId: string) => roleId === "300000000000000001" ? null : "wrong role"),
      read: vi.fn(async () => ++reads === 1 ? "absent" as const : reads === 2 ? "unknown" as const : "present" as const),
      grant: vi.fn().mockResolvedValue("accepted" as const),
    };
    const service = new DuskEntitlementService({
      env: { POLLING_MODE: "active", POLLING_ENV: "prod" },
      eligibilityProvider: { evaluate: async () => ({ status: "eligible" }) },
    });
    await expect(service.purchase({ guildId: GUILD_A, discordUserId: ADMIN_ID, requestId: "snapshot-reservation", expectedConfigRevision: config.revision, roles }))
      .resolves.toMatchObject({ status: "pending" });
    const entitlement = await admin.duskEntitlement.findFirstOrThrow({ where: { requestId: "snapshot-reservation" } });
    expect(entitlement).toMatchObject({ roleId: "300000000000000001" });
    const reservation = await admin.duskWalletReservation.findUniqueOrThrow({ where: { id: entitlement.reservationId } });
    expect(reservation.amount).toBe(125);

    await updateDuskGuildEconomySettings({
      guildId: GUILD_A,
      expectedRevision: config.revision,
      actor: ADMIN_ID,
      reason: "prospective item edit and local hold",
      patch: { market: { mode: "held", personalPlusOne: { priceDuskits: 300, roleId: "300000000000000002" } } },
    });
    await expect(service.purchase({ guildId: GUILD_A, discordUserId: ADMIN_ID, requestId: "resume-snapshot", roles }))
      .resolves.toMatchObject({ status: "delivered" });
    expect(roles.grantProblem).toHaveBeenNthCalledWith(1, "300000000000000001");
    expect(await admin.duskEntitlement.findUniqueOrThrow({ where: { id: entitlement.id } })).toMatchObject({ state: "ACTIVE", roleId: "300000000000000001" });
    expect(await duskLedgerService.getBalanceSummary(GUILD_A, ADMIN_ID)).toMatchObject({ balance: 375, reserved: 0, available: 375 });
  });

  it("rejects a Market confirmation whose guild price revision changes during eligibility", async () => {
    await enableDuskGuildEconomyDatabaseAuthority({ actor: "test-operator", reason: "test database authority", expectedImportedGuilds: [] });
    const config = await updateDuskGuildEconomySettings({
      guildId: GUILD_B,
      expectedRevision: 0,
      actor: ADMIN_ID,
      reason: "open supported item",
      patch: { market: { mode: "open", personalPlusOne: { enabled: true, priceDuskits: 100, roleId: "300000000000000003" } } },
    });
    await duskLedgerService.recordEarning({
      guildId: GUILD_B,
      discordUserId: ADMIN_ID,
      amount: 500,
      sourceEventType: "test-funding",
      sourceEventId: "market-stale-funding",
      idempotencyKey: "market-stale-funding",
      reason: "synthetic test funding",
    });
    let release!: () => void;
    let arrived!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const waiting = new Promise<void>((resolve) => (arrived = resolve));
    const service = new DuskEntitlementService({
      env: { POLLING_MODE: "active", POLLING_ENV: "prod" },
      eligibilityProvider: { evaluate: async () => { arrived(); await gate; return { status: "eligible" }; } },
    });
    const roles = { grantProblem: vi.fn().mockResolvedValue(null), read: vi.fn().mockResolvedValue("absent" as const), grant: vi.fn().mockResolvedValue("accepted" as const) };
    const purchase = service.purchase({ guildId: GUILD_B, discordUserId: ADMIN_ID, requestId: "stale-market-confirm", expectedConfigRevision: config.revision, roles });
    await waiting;
    await updateDuskGuildEconomySettings({
      guildId: GUILD_B,
      expectedRevision: config.revision,
      actor: ADMIN_ID,
      reason: "change price during purchase confirmation",
      patch: { market: { personalPlusOne: { priceDuskits: 101 } } },
    });
    release();
    await expect(purchase).resolves.toMatchObject({ status: "unavailable", reason: expect.stringContaining("settings changed") });
    expect(await admin.duskEntitlement.count({ where: { guildId: GUILD_B } })).toBe(0);
    expect(await duskLedgerService.getBalanceSummary(GUILD_B, ADMIN_ID)).toMatchObject({ balance: 500, reserved: 0, available: 500 });
  });
});
