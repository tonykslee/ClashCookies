import { PrismaClient } from "@prisma/client";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { assertDisposableDatabaseUrl, resetDisposableDatabase } from "./helpers/disposableDatabase";
import { Duskit } from "../src/commands/Dusk";
import { duskLedgerService } from "../src/services/DuskLedgerService";
import { duskEntitlementService } from "../src/services/DuskEntitlementService";
import { DUSK_MARKET_ITEM, duskMarketService } from "../src/services/DuskMarketService";
import { duskMarketEligibilityProvider } from "../src/services/DuskMarketEligibilityService";
import { parseDuskMarketControlArgs, runDuskMarketControl } from "../src/scripts/duskMarketControl";

/** Real PostgreSQL control-state scenarios through the operator CLI and actual private `/duskit` interactions. */
const databaseUrl = process.env.DUSK_MARKET_CONTROL_PG_TEST_URL;
const BASE = "dusk_market_control_test" as const;
if (databaseUrl) {
  assertDisposableDatabaseUrl(databaseUrl, BASE);
  process.env.DATABASE_URL = databaseUrl;
}
const admin = new PrismaClient(databaseUrl ? { datasources: { db: { url: databaseUrl } } } : undefined);
const GUILD = "market-control-guild";
const MEMBER = "200000000000000001";

function interaction() {
  const collector = { on: vi.fn() };
  const message = { createMessageComponentCollector: vi.fn(() => collector) };
  return {
    collector,
    value: {
      id: "market-control-interaction",
      commandName: "duskit",
      guildId: GUILD,
      user: { id: MEMBER },
      deferReply: vi.fn(),
      reply: vi.fn(),
      editReply: vi.fn(),
      fetchReply: vi.fn().mockResolvedValue(message),
      options: { getSubcommand: vi.fn(() => null), getString: vi.fn() },
    },
  };
}

async function showMarket() {
  const { value, collector } = interaction();
  await Duskit.run({} as any, value as any, {} as any);
  const collect = collector.on.mock.calls.find(([event]) => event === "collect")?.[1];
  const button = {
    customId: "dusk:market-control-interaction:market",
    guildId: GUILD,
    user: { id: MEMBER },
    reply: vi.fn(),
    deferUpdate: vi.fn(),
    editReply: vi.fn(),
    followUp: vi.fn(),
  };
  await collect(button);
  return { collector, button, collect };
}

function barrier() {
  let arrive!: () => void;
  let release!: () => void;
  const arrived = new Promise<void>((resolve) => (arrive = resolve));
  const released = new Promise<void>((resolve) => (release = resolve));
  return { arrived, release, async wait() { arrive(); await released; } };
}

describe.skipIf(!databaseUrl)("Dusk Market runtime control with disposable PostgreSQL", () => {
  beforeEach(async () => {
    vi.restoreAllMocks();
    vi.stubEnv("GUILD_ID", GUILD);
    vi.stubEnv("DUSK_MARKET_TEST_GUILD_IDS", GUILD);
    vi.stubEnv("DUSK_MARKET_PURCHASE_GUILD_IDS", GUILD);
    vi.stubEnv("DUSK_MARKET_RUNTIME_CONTROL_GUILD_IDS", GUILD);
    vi.stubEnv("DUSK_MARKET_ROLE_IDS", `${GUILD}:300000000000000001`);
    vi.stubEnv("POLLING_MODE", "active");
    vi.stubEnv("POLLING_ENV", "prod");
    vi.stubEnv("DUSK_WALLET_MUTATIONS_ENABLED", "true");
    vi.spyOn(duskMarketEligibilityProvider, "evaluate").mockResolvedValue({ status: "eligible" });
    vi.spyOn(duskMarketService, "getPreview").mockResolvedValue({
      item: DUSK_MARKET_ITEM,
      balance: { balance: 100, reserved: 0, available: 100 },
      eligibility: { status: "eligible" },
    });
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
    ], BASE);
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await admin.$disconnect();
  });

  it("fails closed with no row, opens via CLI, and holds future new purchases immediately", async () => {
    expect(await runDuskMarketControl(parseDuskMarketControlArgs(["status", "--guild", GUILD]))).toBe("closed");
    const beforeOpen = await showMarket();
    const closedEmbed = beforeOpen.button.editReply.mock.calls[0][0].embeds[0].toJSON();
    expect(JSON.stringify(closedEmbed)).toContain("temporarily paused by an operator");
    expect(beforeOpen.button.editReply.mock.calls[0][0].components.flatMap((row: any) => row.toJSON().components)).toHaveLength(1);

    expect(await runDuskMarketControl(parseDuskMarketControlArgs([
      "open", "--guild", GUILD, "--actor", "operator", "--reason", "approved pilot", "--confirm",
    ]))).toBe("open");
    const openMarket = await showMarket();
    expect(openMarket.button.editReply.mock.calls[0][0].components.flatMap((row: any) => row.toJSON().components).map((button: any) => button.label))
      .toContain("Buy for 100 Duskits");

    await duskLedgerService.recordEarning({
      guildId: GUILD,
      discordUserId: MEMBER,
      amount: 100,
      sourceEventType: "test-earning",
      sourceEventId: "funded-member",
      idempotencyKey: "funded-member",
      reason: "synthetic funding",
    });

    const eligibilityWait = barrier();
    vi.spyOn(duskMarketEligibilityProvider, "evaluate").mockImplementationOnce(async () => {
      await eligibilityWait.wait();
      return { status: "eligible" };
    });
    const raceRoles = {
      grantProblem: vi.fn().mockResolvedValue(null),
      read: vi.fn().mockResolvedValue("absent"),
      grant: vi.fn().mockResolvedValue("unknown"),
    };
    const racingPurchase = duskEntitlementService.purchase({
      guildId: GUILD,
      discordUserId: MEMBER,
      requestId: "hold-during-eligibility",
      roles: raceRoles,
    });
    await eligibilityWait.arrived;
    expect(await runDuskMarketControl(parseDuskMarketControlArgs([
      "hold", "--guild", GUILD, "--actor", "operator", "--reason", "interleaving test", "--confirm",
    ]))).toBe("held");
    eligibilityWait.release();
    await expect(racingPurchase).resolves.toEqual({ status: "disabled" });
    expect(raceRoles.grant).not.toHaveBeenCalled();
    expect(await duskLedgerService.getBalanceSummary(GUILD, MEMBER)).toMatchObject({ balance: 100, reserved: 0, available: 100 });
    expect(await admin.duskEntitlement.count()).toBe(0);

    expect(await runDuskMarketControl(parseDuskMarketControlArgs([
      "open", "--guild", GUILD, "--actor", "operator", "--reason", "continue fixture", "--confirm",
    ]))).toBe("open");
    let role: "present" | "absent" = "absent";
    const roles = {
      grantProblem: vi.fn().mockResolvedValue(null),
      read: vi.fn(async () => role),
      grant: vi.fn().mockResolvedValue("unknown"),
    };
    await expect(duskEntitlementService.purchase({ guildId: GUILD, discordUserId: MEMBER, requestId: "interrupted-before-hold", roles }))
      .resolves.toEqual({ status: "pending" });
    expect(roles.grant).toHaveBeenCalledTimes(1);

    expect(await runDuskMarketControl(parseDuskMarketControlArgs([
      "hold", "--guild", GUILD, "--actor", "operator", "--reason", "pilot pause", "--confirm",
    ]))).toBe("held");
    const staleBuy = {
      customId: "dusk:market-control-interaction:buy",
      guildId: GUILD,
      guild: {},
      user: { id: MEMBER },
      deferUpdate: vi.fn(),
      editReply: vi.fn(),
      followUp: vi.fn(),
    };
    await openMarket.collect(staleBuy);
    expect(staleBuy.followUp).toHaveBeenCalledWith(expect.objectContaining({ ephemeral: true, content: expect.stringContaining("paused") }));

    const blockedRoles = { grantProblem: vi.fn(), read: vi.fn(), grant: vi.fn() } as any;
    await expect(duskEntitlementService.purchase({
      guildId: GUILD,
      discordUserId: "200000000000000002",
      requestId: "new-after-hold",
      roles: blockedRoles,
    })).resolves.toEqual({ status: "disabled" });
    expect(blockedRoles.grant).not.toHaveBeenCalled();
    expect(await admin.duskLedgerEntry.count({ where: { transactionType: "SPEND" } })).toBe(0);

    role = "present";
    const pending = await duskEntitlementService.findOpen({ guildId: GUILD, discordUserId: MEMBER });
    expect(pending?.state).toBe("PENDING");
    await expect(duskEntitlementService.reconcile({
      guildId: GUILD,
      discordUserId: MEMBER,
      entitlementId: pending!.id,
      reason: "role verified during purchase hold",
      roles,
    })).resolves.toBe("delivered");
    role = "absent";
    await expect(duskEntitlementService.end({
      guildId: GUILD,
      discordUserId: MEMBER,
      entitlementId: pending!.id,
      outcome: "CONSUMED",
      actorDiscordUserId: "200000000000000009",
      reason: "verified synthetic win during hold",
      roles,
    })).resolves.toBe("ended");
    expect(await admin.duskLedgerEntry.count({ where: { transactionType: "SPEND" } })).toBe(1);
    expect(await duskLedgerService.getBalanceSummary(GUILD, MEMBER)).toMatchObject({ balance: 0, reserved: 0, available: 0 });
  });
});
