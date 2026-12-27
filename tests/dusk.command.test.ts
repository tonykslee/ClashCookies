import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildMarketRow, Dusk, Duskit } from "../src/commands/Dusk";
import { buildTransferOffersView } from "../src/commands/DuskTransfers";
import { Commands } from "../src/Commands";
import { hasPermissionTargetForCommand } from "../src/services/CommandPermissionService";
import { duskLedgerService } from "../src/services/DuskLedgerService";
import { duskEntitlementService } from "../src/services/DuskEntitlementService";
import { DUSK_MARKET_ITEM, duskMarketService } from "../src/services/DuskMarketService";
import * as transferHold from "../src/services/TransferHold";
import { transferHubService } from "../src/services/TransferHubService";
import { transferSwapService } from "../src/services/TransferSwapService";
import { platformGuildAccess } from "../src/services/PlatformGuildAccess";
import { DUSKIT_EMOJI_ID, DUSKIT_EMOJI_MARKUP, DUSKIT_EMOJI_NAME } from "../src/helper/duskitsDisplay";
import * as duskEarningService from "../src/services/DuskEarningService";
import * as duskEarningPolicy from "../src/services/DuskEarningPolicy";
import * as duskEnrollmentService from "../src/services/DuskGuildEnrollmentService";
import * as duskGuildSettings from "../src/services/DuskGuildEconomySettings";
import * as duskPurchaseControl from "../src/services/DuskMarketPurchaseControl";
import * as duskEarningRuntime from "../src/services/DuskEarningRuntimeControl";
import * as transferHoldControl from "../src/services/TransferHold";
import * as marketEligibility from "../src/services/DuskMarketEligibilityService";
import { prisma } from "../src/prisma";

function makeEntry(overrides: Record<string, unknown> = {}) {
  return {
    id: "entry-1",
    guildId: "guild-1",
    walletId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    amount: 10,
    transactionType: "EARNING",
    beneficiaryMode: "SINGLE_RECIPIENT",
    beneficiaryIdentityId: null,
    sourceEventType: "test",
    sourceEventId: "event-1",
    idempotencyKey: "request-1",
    policyVersion: "draft",
    reason: "verified work",
    actorIdentityId: null,
    reversalOfId: null,
    createdAt: new Date("2026-11-12T20:00:00.000Z"),
    ...overrides,
  } as any;
}

function makeInteraction(userId = "discord-1", guildId: string | null = "guild-1") {
  const collector = {
    on: vi.fn(),
  };
  const message = {
    createMessageComponentCollector: vi.fn(() => collector),
  };
  return {
    interaction: {
      id: "interaction-1",
      commandName: "duskit",
      guildId,
      user: { id: userId },
      reply: vi.fn(),
      deferReply: vi.fn(),
      editReply: vi.fn().mockResolvedValue(undefined),
      fetchReply: vi.fn().mockResolvedValue(message),
      options: {
        getSubcommand: vi.fn(() => null),
        getString: vi.fn(() => {
          throw new Error("/dusk must not inspect target-user options");
        }),
      },
    },
    collector,
  };
}

function customIdForAction(response: any, action: string): string {
  const visit = (value: any): string | null => {
    if (Array.isArray(value)) {
      for (const entry of value) {
        const found = visit(entry);
        if (found) return found;
      }
      return null;
    }
    if (!value || typeof value !== "object") return null;
    if (typeof value.custom_id === "string" && value.custom_id.endsWith(`:${action}`)) return value.custom_id;
    for (const entry of Object.values(value)) {
      const found = visit(entry);
      if (found) return found;
    }
    return null;
  };
  const result = visit(response.components[0].toJSON());
  if (!result) throw new Error(`No component action ${action} was rendered`);
  return result;
}

function makePanelComponent(customId: string, guild: any, kind: "button" | "string" | "user" = "button", values: string[] = []) {
  return {
    customId,
    guildId: "guild-1",
    guild,
    user: { id: "discord-1" },
    values,
    replied: false,
    deferred: false,
    isButton: () => kind === "button",
    isStringSelectMenu: () => kind === "string",
    isUserSelectMenu: () => kind === "user",
    isRoleSelectMenu: () => false,
    reply: vi.fn().mockResolvedValue(undefined),
    deferUpdate: vi.fn(async function (this: { deferred: boolean }) {
      this.deferred = true;
    }),
    followUp: vi.fn().mockResolvedValue(undefined),
  };
}

afterEach(() => vi.unstubAllEnvs());

function mockDuskitEntryDependencies() {
  vi.spyOn(duskEarningPolicy, "findEffectiveDuskEarningProgram").mockImplementation(async (guildId) => ({
    guildId,
    startsAt: new Date("2026-01-01T00:00:00.000Z"),
  }));
  vi.spyOn(duskEnrollmentService, "enrollDuskMember").mockResolvedValue({
    identityId: "test-identity",
    enrolledAt: new Date("2026-01-01T00:00:00.000Z"),
    created: false,
  });
  vi.spyOn(duskLedgerService, "ensureWallet").mockResolvedValue({ walletId: "test-wallet", balance: 0 });
}

describe("/dusk setup and /duskit portal", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.stubEnv("GUILD_ID", "guild-1");
    mockDuskitEntryDependencies();
    vi.spyOn(duskLedgerService, "getBalanceSummary").mockResolvedValue({ balance: 0, reserved: 0, available: 0 });
    vi.spyOn(duskLedgerService, "getLifetimeEarned").mockResolvedValue(0);
    vi.spyOn(duskLedgerService, "listEntries").mockResolvedValue([]);
    vi.spyOn(duskLedgerService, "listEntryPage").mockResolvedValue({
      entries: [],
      hasMore: false,
      nextCursor: null,
    });
  });

  it("drops stale purchase confirmation after public rollout is revoked", async () => {
    vi.stubEnv("GUILD_ID", "primary-guild");
    vi.stubEnv("DUSK_PUBLIC_GUILD_COMMANDS", "true");
    vi.stubEnv("DUSK_MARKET_PURCHASE_GUILD_IDS", "public-guild");
    vi.stubEnv("DUSK_EARNING_GUILDS", "public-guild=2026-01-01T00:00:00.000Z");
    vi.stubEnv("POLLING_MODE", "active");
    vi.stubEnv("POLLING_ENV", "prod");
    vi.spyOn(platformGuildAccess, "allows").mockReturnValue(true);
    const purchase = vi.spyOn(duskEntitlementService, "purchase").mockResolvedValue({ status: "pending" });
    const { interaction, collector } = makeInteraction("caller-only", "public-guild");
    await Duskit.run({} as any, interaction as any, {} as any);
    const collect = collector.on.mock.calls.find(([event]) => event === "collect")?.[1];
    expect(collect).toBeTypeOf("function");
    vi.stubEnv("DUSK_PUBLIC_GUILD_COMMANDS", "false");

    const button = { customId: "dusk:interaction-1:confirm", guildId: "public-guild", guild: {}, user: { id: "caller-only" }, deferUpdate: vi.fn(), reply: vi.fn(), editReply: vi.fn() };
    await collect(button);
    expect(purchase).not.toHaveBeenCalled();
    expect(button.deferUpdate).not.toHaveBeenCalled();
    expect(button.reply).not.toHaveBeenCalled();
  });

  it("is registered, permission-targeted, and fixed private by default", () => {
    expect(Commands.find((command) => command.name === "dusk")).toBe(Dusk);
    expect(hasPermissionTargetForCommand("dusk")).toBe(true);
    expect(Dusk.suppressVisibilityOption).toBe(true);
    expect(Dusk.options).toMatchObject([{ name: "setup", type: 1, options: [] }]);
  });

  it("redirects a stale /dusk setup:false interaction privately without opening or enrolling a wallet", async () => {
    const { interaction } = makeInteraction();
    (interaction as any).commandName = "dusk";
    (interaction.options as any).getBoolean = vi.fn(() => false);

    await Dusk.run({} as any, interaction as any, {} as any);

    expect(interaction.reply).toHaveBeenCalledWith(expect.objectContaining({
      content: expect.stringContaining("`/duskit`"),
      ephemeral: true,
    }));
    expect(interaction.deferReply).not.toHaveBeenCalled();
    expect(duskLedgerService.getBalanceSummary).not.toHaveBeenCalled();
    expect(duskEnrollmentService.enrollDuskMember).not.toHaveBeenCalled();
    expect((interaction.options as any).getBoolean).not.toHaveBeenCalled();
  });

  it("keeps /dusk setup administrator-only through its existing runtime check", async () => {
    const { interaction } = makeInteraction();
    (interaction as any).commandName = "dusk";
    (interaction as any).guild = {
      members: { fetch: vi.fn().mockResolvedValue({ permissions: { has: () => false } }) },
    };
    (interaction.options as any).getSubcommand = vi.fn(() => "setup");

    await Dusk.run({} as any, interaction as any, {} as any);

    const denied = interaction.editReply.mock.calls.at(-1)![0] as any;
    expect(JSON.stringify(denied.components[0].toJSON())).toContain("Administrator");
    expect(interaction.fetchReply).not.toHaveBeenCalled();
  });

  it("opens the private setup panel as a Components V2 message with category navigation", async () => {
    const config = duskGuildSettings.defaultDuskGuildEconomyConfig("guild-1");
    vi.spyOn(duskGuildSettings, "getDuskGuildEconomyAuthority").mockResolvedValue({ source: "database", config });
    vi.spyOn(duskGuildSettings, "updateDuskGuildEconomySettings").mockResolvedValue(config);
    vi.spyOn(duskPurchaseControl, "getDuskMarketPurchaseControl").mockResolvedValue("clear");
    vi.spyOn(duskEarningRuntime, "readDuskEarningControlStatus").mockResolvedValue({ enabled: true } as any);
    vi.spyOn(transferHoldControl, "readTransferHold").mockResolvedValue({ offers: false, acceptance: false, payout: false });
    vi.spyOn(prisma.trackedClanGuildConfig, "findMany").mockResolvedValue([] as any);

    const { interaction, collector } = makeInteraction();
    (interaction as any).commandName = "dusk";
    (interaction as any).guild = {
      members: { fetch: vi.fn().mockResolvedValue({ permissions: { has: () => true } }) },
      emojis: { cache: new Map() },
    };
    (interaction.options as any).getSubcommand = vi.fn(() => "setup");

    await Dusk.run({} as any, interaction as any, {} as any);

    expect(interaction.deferReply).toHaveBeenCalledWith({ flags: 32832 });
    const response = interaction.editReply.mock.calls.at(-1)?.[0] as any;
    expect(response.flags & 32768).toBe(32768);
    expect(response.embeds).toBeUndefined();
    expect(response.content).toBeUndefined();
    expect(response.components).toHaveLength(1);
    const json = response.components[0].toJSON();
    expect(json.type).toBe(17);
    expect(JSON.stringify(json)).toContain("Choose a setup category");
    expect(collector.on.mock.calls.some(([event]) => event === "collect")).toBe(true);

    const end = collector.on.mock.calls.find(([event]) => event === "end")?.[1];
    expect(end).toBeTypeOf("function");
    await end!();
    const collectCall = collector.on.mock.calls.find(([event]) => event === "collect");
    if (!collectCall) throw new Error("Setup collector was not registered");
    const collect = collectCall[1];
    const expired = makePanelComponent(customIdForAction(response, "navigate"), (interaction as any).guild, "string", ["earning"]);
    collect(expired);
    await vi.waitFor(() => expect(expired.reply).toHaveBeenCalledWith(expect.objectContaining({ content: expect.stringContaining("expired"), ephemeral: true })));
  });

  it("keeps precondition errors inside Components V2 after the private defer", async () => {
    vi.spyOn(duskGuildSettings, "getDuskGuildEconomyAuthority").mockResolvedValue({ source: "legacy" });
    vi.spyOn(prisma.trackedClanGuildConfig, "findMany").mockResolvedValue([] as any);
    const { interaction } = makeInteraction();
    (interaction as any).commandName = "dusk";
    (interaction as any).guild = {
      name: "Example Guild",
      members: { fetch: vi.fn().mockResolvedValue({ permissions: { has: () => true } }) },
    };
    (interaction.options as any).getSubcommand = vi.fn(() => "setup");

    await Dusk.run({} as any, interaction as any, {} as any);

    expect(interaction.deferReply).toHaveBeenCalledWith({ flags: 32832 });
    const response = interaction.editReply.mock.calls.at(-1)?.[0] as any;
    expect(response.flags).toBe(32768);
    expect(response.content).toBeUndefined();
    expect(response.embeds).toBeUndefined();
    expect(response.components[0].toJSON().type).toBe(17);
    expect(JSON.stringify(response.components[0].toJSON())).toContain("Durable guild settings are not enabled yet");
  });

  it("routes reviewed controls through the V2 collector and rejects a stale confirmation", async () => {
    let config = duskGuildSettings.defaultDuskGuildEconomyConfig("guild-1");
    const update = vi.spyOn(duskGuildSettings, "updateDuskGuildEconomySettings").mockImplementation(async ({ patch }) => {
      config = { ...config, ...patch, revision: config.revision + 1 } as any;
      return config;
    });
    vi.spyOn(duskGuildSettings, "getDuskGuildEconomyAuthority").mockImplementation(async () => ({ source: "database", config }));
    vi.spyOn(duskPurchaseControl, "getDuskMarketPurchaseControl").mockResolvedValue("clear");
    vi.spyOn(duskEarningRuntime, "readDuskEarningControlStatus").mockResolvedValue({ enabled: true } as any);
    vi.spyOn(transferHoldControl, "readTransferHold").mockResolvedValue({ offers: false, acceptance: false, payout: false });
    vi.spyOn(prisma.trackedClanGuildConfig, "findMany").mockResolvedValue([] as any);
    const { interaction, collector } = makeInteraction();
    const guild = {
      name: "Example Guild",
      members: { fetch: vi.fn().mockResolvedValue({ permissions: { has: () => true } }) },
      emojis: { cache: new Map() },
    };
    (interaction as any).commandName = "dusk";
    (interaction as any).guild = guild;
    (interaction.options as any).getSubcommand = vi.fn(() => "setup");
    await Dusk.run({} as any, interaction as any, {} as any);
    const collect = collector.on.mock.calls.find(([event]) => event === "collect")?.[1];
    expect(collect).toBeTypeOf("function");
    const selectCategory = makePanelComponent(customIdForAction(interaction.editReply.mock.calls.at(-1)![0], "navigate"), guild, "string", ["earning"]);
    collect(selectCategory);
    await vi.waitFor(() => expect(interaction.editReply).toHaveBeenCalledTimes(2));
    const earningView = interaction.editReply.mock.calls.at(-1)![0];
    expect(JSON.stringify(earningView.components[0].toJSON())).toContain("Change guild earning");
    expect(update).not.toHaveBeenCalled();

    const review = makePanelComponent(customIdForAction(earningView, "navigate-earning-review"), guild);
    collect(review);
    await vi.waitFor(() => expect(interaction.editReply).toHaveBeenCalledTimes(3));
    const reviewView = interaction.editReply.mock.calls.at(-1)![0];
    expect(JSON.stringify(reviewView.components[0].toJSON())).toContain("Saved now:** Off");
    expect(update).not.toHaveBeenCalled();

    collect(makePanelComponent(customIdForAction(reviewView, "earning-choice"), guild, "string", ["on"]));
    await vi.waitFor(() => expect(interaction.editReply).toHaveBeenCalledTimes(4));
    expect(update).not.toHaveBeenCalled();
    const confirmId = customIdForAction(interaction.editReply.mock.calls.at(-1)![0], "earning-save");
    collect(makePanelComponent(confirmId, guild));
    await vi.waitFor(() => expect(update).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(interaction.editReply).toHaveBeenCalledTimes(5));
    expect(update).toHaveBeenCalledWith(expect.objectContaining({
      guildId: "guild-1",
      expectedRevision: 0,
      actor: "discord-1",
      patch: expect.objectContaining({ earning: expect.objectContaining({ enabled: true }) }),
    }));

    const staleConfirm = makePanelComponent(confirmId, guild);
    collect(staleConfirm);
    await vi.waitFor(() => expect(staleConfirm.reply).toHaveBeenCalled());
    expect(update).toHaveBeenCalledTimes(1);
  });

  it("shows only current Market eligibility evidence while rule and exception capabilities are unavailable", async () => {
    const config = duskGuildSettings.defaultDuskGuildEconomyConfig("guild-1");
    vi.spyOn(duskGuildSettings, "getDuskGuildEconomyAuthority").mockResolvedValue({ source: "database", config });
    vi.spyOn(duskGuildSettings, "updateDuskGuildEconomySettings").mockResolvedValue(config);
    vi.spyOn(duskPurchaseControl, "getDuskMarketPurchaseControl").mockResolvedValue("clear");
    vi.spyOn(duskEarningRuntime, "readDuskEarningControlStatus").mockResolvedValue({ enabled: true } as any);
    vi.spyOn(transferHoldControl, "readTransferHold").mockResolvedValue({ offers: false, acceptance: false, payout: false });
    vi.spyOn(prisma.trackedClanGuildConfig, "findMany").mockResolvedValue([] as any);
    const evaluate = vi.spyOn(marketEligibility.duskMarketEligibilityProvider, "evaluate").mockResolvedValue({
      status: "unavailable",
      reason: "A base-swap request that named you in the last 30 days has no recorded acknowledgment.",
    });
    const { interaction, collector } = makeInteraction();
    const guildMember = {
      id: "discord-1",
      guild: { id: "guild-1" },
      permissions: { has: () => true },
      displayName: "Admin",
      user: { username: "Admin" },
    };
    const targetMember = {
      id: "member-2",
      guild: { id: "guild-1" },
      displayName: "Member Two",
      user: { username: "Member Two" },
    };
    const guild = {
      name: "Example Guild",
      members: { fetch: vi.fn(async (input: any) => input.user === "discord-1" ? guildMember : targetMember) },
      emojis: { cache: new Map() },
    };
    (interaction as any).commandName = "dusk";
    (interaction as any).guild = guild;
    (interaction.options as any).getSubcommand = vi.fn(() => "setup");
    await Dusk.run({} as any, interaction as any, {} as any);
    const collect = collector.on.mock.calls.find(([event]) => event === "collect")?.[1];
    collect(makePanelComponent(customIdForAction(interaction.editReply.mock.calls.at(-1)![0], "navigate"), guild, "string", ["eligibility"]));
    await vi.waitFor(() => expect(interaction.editReply).toHaveBeenCalledTimes(2));
    const eligibilityView = interaction.editReply.mock.calls.at(-1)![0];
    collect(makePanelComponent(customIdForAction(eligibilityView, "navigate-eligibility-member"), guild));
    await vi.waitFor(() => expect(interaction.editReply).toHaveBeenCalledTimes(3));
    const memberView = interaction.editReply.mock.calls.at(-1)![0];
    const memberSelectId = customIdForAction(memberView, "eligibility-member-check");
    collect(makePanelComponent(memberSelectId, guild, "user", ["member-2"]));
    await vi.waitFor(() => expect(interaction.editReply).toHaveBeenCalledTimes(4));
    const resultText = JSON.stringify(interaction.editReply.mock.calls.at(-1)![0].components[0].toJSON());
    expect(evaluate).toHaveBeenCalledWith({ guildId: "guild-1", discordUserId: "member-2" });
    expect(resultText).toContain("A base-swap request that named you in the last 30 days has no recorded acknowledgment.");
    expect(resultText).toContain("Separate actual-compliance evidence is not exposed");
    expect(resultText).toContain("Unavailable from the current service");
    expect(resultText).not.toContain("Review exception");
    expect(resultText).not.toContain("Choose one policy rule");
    expect(guild.members.fetch).toHaveBeenCalledWith({ user: "member-2", force: true });

    const staleSelection = makePanelComponent(memberSelectId, guild, "user", ["member-3"]);
    collect(staleSelection);
    await vi.waitFor(() => expect(staleSelection.reply).toHaveBeenCalled());
    expect(evaluate).toHaveBeenCalledTimes(1);
  });

  it("keeps the price modal private, version-bound, and reviewable before saving", async () => {
    let config = duskGuildSettings.defaultDuskGuildEconomyConfig("guild-1");
    const update = vi.spyOn(duskGuildSettings, "updateDuskGuildEconomySettings").mockImplementation(async ({ patch }) => {
      config = {
        ...config,
        market: { ...config.market, ...patch.market, personalPlusOne: { ...config.market.personalPlusOne, ...patch.market?.personalPlusOne } },
        revision: config.revision + 1,
      } as any;
      return config;
    });
    vi.spyOn(duskGuildSettings, "getDuskGuildEconomyAuthority").mockImplementation(async () => ({ source: "database", config }));
    vi.spyOn(duskPurchaseControl, "getDuskMarketPurchaseControl").mockResolvedValue("clear");
    vi.spyOn(duskEarningRuntime, "readDuskEarningControlStatus").mockResolvedValue({ enabled: true } as any);
    vi.spyOn(transferHoldControl, "readTransferHold").mockResolvedValue({ offers: false, acceptance: false, payout: false });
    vi.spyOn(prisma.trackedClanGuildConfig, "findMany").mockResolvedValue([] as any);
    const { interaction, collector } = makeInteraction();
    const admin = { id: "discord-1", guild: { id: "guild-1" }, permissions: { has: () => true } };
    const guild = {
      name: "Example Guild",
      members: { fetch: vi.fn().mockResolvedValue(admin) },
      emojis: { cache: new Map() },
    };
    (interaction as any).commandName = "dusk";
    (interaction as any).guild = guild;
    (interaction.options as any).getSubcommand = vi.fn(() => "setup");
    await Dusk.run({} as any, interaction as any, {} as any);
    const collectCall = collector.on.mock.calls.find(([event]) => event === "collect");
    if (!collectCall) throw new Error("Setup collector was not registered");
    const collect = collectCall[1];

    const initial = interaction.editReply.mock.calls.at(-1)![0];
    collect(makePanelComponent(customIdForAction(initial, "navigate"), guild, "string", ["market"]));
    await vi.waitFor(() => expect(interaction.editReply).toHaveBeenCalledTimes(2));
    const marketView = interaction.editReply.mock.calls.at(-1)![0];
    collect(makePanelComponent(customIdForAction(marketView, "market-item-select"), guild, "string", ["personal-plus-one"]));
    await vi.waitFor(() => expect(interaction.editReply).toHaveBeenCalledTimes(3));
    const itemView = interaction.editReply.mock.calls.at(-1)![0];
    collect(makePanelComponent(customIdForAction(itemView, "navigate-market-price-review"), guild));
    await vi.waitFor(() => expect(interaction.editReply).toHaveBeenCalledTimes(4));
    const priceReview = interaction.editReply.mock.calls.at(-1)![0];

    const submitted = {
      customId: "modal-custom-id",
      guildId: "guild-1",
      guild,
      user: { id: "discord-1" },
      fields: { getTextInputValue: vi.fn(() => "150") },
      deferReply: vi.fn().mockResolvedValue(undefined),
      editReply: vi.fn().mockResolvedValue(undefined),
    };
    const enterPrice: any = makePanelComponent(customIdForAction(priceReview, "market-price-enter"), guild);
    enterPrice.showModal = vi.fn().mockResolvedValue(undefined);
    enterPrice.awaitModalSubmit = vi.fn().mockResolvedValue(submitted);
    collect(enterPrice);
    await vi.waitFor(() => expect(interaction.editReply).toHaveBeenCalledTimes(6));
    expect(enterPrice.showModal).toHaveBeenCalledOnce();
    const modal = enterPrice.showModal.mock.calls[0][0];
    expect(modal.toJSON().title).toBe("Set personal +1 price");
    expect(modal.toJSON().custom_id.length).toBeLessThanOrEqual(100);
    expect(update).not.toHaveBeenCalled();
    const proposedView = interaction.editReply.mock.calls.at(-1)![0];
    expect(JSON.stringify(proposedView.components[0].toJSON())).toContain("Proposed price: 150 Duskits");
    expect(submitted.deferReply).toHaveBeenCalledWith({ ephemeral: true });
    await vi.waitFor(() => expect(submitted.editReply).toHaveBeenCalled());

    collect(makePanelComponent(customIdForAction(proposedView, "market-price-confirm"), guild));
    await vi.waitFor(() => expect(update).toHaveBeenCalledTimes(1));
    expect(update).toHaveBeenCalledWith(expect.objectContaining({
      expectedRevision: 0,
      patch: { market: { personalPlusOne: { priceDuskits: 150 } } },
    }));
  });

  async function openSetupPanel(guildMembersFetch: ReturnType<typeof vi.fn>) {
    let config = duskGuildSettings.defaultDuskGuildEconomyConfig("guild-1");
    const update = vi.spyOn(duskGuildSettings, "updateDuskGuildEconomySettings").mockImplementation(async ({ patch }) => {
      config = { ...config, ...patch, market: { ...config.market, ...patch.market }, revision: config.revision + 1 } as any;
      return config;
    });
    const authority = vi.spyOn(duskGuildSettings, "getDuskGuildEconomyAuthority").mockImplementation(async () => ({ source: "database", config }));
    vi.spyOn(duskPurchaseControl, "getDuskMarketPurchaseControl").mockResolvedValue("clear");
    vi.spyOn(duskEarningRuntime, "readDuskEarningControlStatus").mockResolvedValue({ enabled: true } as any);
    vi.spyOn(transferHoldControl, "readTransferHold").mockResolvedValue({ offers: false, acceptance: false, payout: false });
    vi.spyOn(prisma.trackedClanGuildConfig, "findMany").mockResolvedValue([] as any);
    const { interaction, collector } = makeInteraction();
    const guild = { name: "Example Guild", members: { fetch: guildMembersFetch }, emojis: { cache: new Map() } };
    (interaction as any).commandName = "dusk";
    (interaction as any).guild = guild;
    (interaction.options as any).getSubcommand = vi.fn(() => "setup");
    await Dusk.run({} as any, interaction as any, {} as any);
    const collect = collector.on.mock.calls.find(([event]) => event === "collect")![1];
    const view = () => interaction.editReply.mock.calls.at(-1)![0];
    const press = async (action: string, kind: "button" | "string" | "user" = "button", values: string[] = []) => {
      const before = interaction.editReply.mock.calls.length;
      const component = makePanelComponent(customIdForAction(view(), action), guild, kind, values);
      await collect(component);
      await vi.waitFor(() => expect(interaction.editReply.mock.calls.length).toBeGreaterThan(before));
      return component;
    };
    return { interaction, collector, collect, guild, update, authority, view, press };
  }

  const adminMember = { id: "discord-1", guild: { id: "guild-1" }, permissions: { has: () => true } };

  it("acknowledges the slash command before the administrator lookup", async () => {
    const { interaction } = makeInteraction();
    (interaction as any).commandName = "dusk";
    (interaction as any).guild = { members: { fetch: vi.fn(() => new Promise(() => undefined)) } };
    (interaction.options as any).getSubcommand = vi.fn(() => "setup");

    void Dusk.run({} as any, interaction as any, {} as any);
    await Promise.resolve();

    expect(interaction.deferReply).toHaveBeenCalledWith({ flags: 32832 });
  });

  it("acknowledges Check Member before any permission, settings or evidence lookup", async () => {
    const fetch = vi.fn().mockResolvedValue(adminMember);
    const panel = await openSetupPanel(fetch);
    await panel.press("navigate", "string", ["eligibility"]);
    await panel.press("navigate-eligibility-member");
    fetch.mockImplementation(() => new Promise(() => undefined));
    panel.authority.mockImplementation(() => new Promise(() => undefined));
    const select = makePanelComponent(customIdForAction(panel.view(), "eligibility-member-check"), panel.guild, "user", ["member-2"]);

    void panel.collect(select);
    await Promise.resolve();

    expect(select.deferUpdate).toHaveBeenCalledOnce();
    expect(select.reply).not.toHaveBeenCalled();
  });

  it("turns the selected Market item off only on Save", async () => {
    const panel = await openSetupPanel(vi.fn().mockResolvedValue(adminMember));
    await panel.press("navigate", "string", ["market"]);
    await panel.press("market-item-select", "string", ["personal-plus-one"]);
    await panel.press("navigate-market-item-status");
    await panel.press("market-item-choice", "string", ["off"]);
    await panel.press("market-item-choice", "string", ["on"]);
    expect(panel.update).not.toHaveBeenCalled();
    await panel.press("market-item-save");

    expect(panel.update).toHaveBeenCalledTimes(1);
    expect(panel.update).toHaveBeenCalledWith(expect.objectContaining({
      patch: { market: { personalPlusOne: { enabled: true } } },
    }));
  });

  it("changes one earning rule from the list and saves only on Save", async () => {
    const panel = await openSetupPanel(vi.fn().mockResolvedValue(adminMember));
    await panel.press("navigate", "string", ["earning"]);
    await panel.press("navigate-earning-rules");
    const rendered = () => JSON.stringify(panel.view().components[0].toJSON());
    expect(rendered()).toContain("FWA war, plan followed:** +4 · on");
    expect(rendered()).toContain("Not payable");
    expect(rendered()).toContain("/clan rewards");

    await panel.press("earning-rule-select", "string", ["fwaWar"]);
    await panel.press("earning-rule-status", "string", ["off"]);
    expect(panel.update).not.toHaveBeenCalled();
    await panel.press("earning-rule-confirm");

    expect(panel.update).toHaveBeenCalledTimes(1);
    expect(panel.update).toHaveBeenCalledWith(expect.objectContaining({
      patch: { earning: { rules: { fwaWar: { enabled: false, amount: 4 } } } },
    }));
  });

  it("saves only the explicitly selected account policy", async () => {
    const panel = await openSetupPanel(vi.fn().mockResolvedValue(adminMember));
    await panel.press("navigate", "string", ["eligibility"]);
    await panel.press("navigate-account-policy-review");
    const saveButton = () => JSON.stringify(panel.view().components[0].toJSON());
    expect(saveButton()).toContain("Allow linked accounts");
    expect(saveButton()).toContain("Require verified accounts");

    // Re-selecting the current value never flips it.
    await panel.press("account-policy-choice", "string", ["linked"]);
    const unchanged = makePanelComponent(customIdForAction(panel.view(), "account-policy-save"), panel.guild);
    await panel.collect(unchanged);
    await vi.waitFor(() => expect(unchanged.deferUpdate).toHaveBeenCalled());
    expect(panel.update).not.toHaveBeenCalled();

    await vi.waitFor(() => expect(panel.view()).toBeDefined());
    await panel.press("account-policy-choice", "string", ["verified"]);
    expect(panel.update).not.toHaveBeenCalled();
    await panel.press("account-policy-save");
    expect(panel.update).toHaveBeenCalledTimes(1);
    expect(panel.update).toHaveBeenCalledWith(expect.objectContaining({
      patch: { accountEligibility: { requireVerifiedAccounts: true } },
    }));
  });

  it("tells the member privately, with no detail, when an eligibility lookup fails", async () => {
    const panel = await openSetupPanel(vi.fn().mockResolvedValue(adminMember));
    vi.spyOn(marketEligibility.duskMarketEligibilityProvider, "evaluate").mockRejectedValue(new Error("secret database detail"));
    await panel.press("navigate", "string", ["eligibility"]);
    await panel.press("navigate-eligibility-member");

    const select = await panel.press("eligibility-member-check", "user", ["discord-1"]);

    await vi.waitFor(() => expect(select.followUp).toHaveBeenCalledWith(expect.objectContaining({
      content: expect.stringContaining("Nothing was changed"),
      ephemeral: true,
    })));
    expect(JSON.stringify(select.followUp.mock.calls)).not.toContain("secret database detail");
  });

  it("changes one eligibility requirement through the list, with explicit values and a review before saving", async () => {
    const panel = await openSetupPanel(vi.fn().mockResolvedValue(adminMember));
    await panel.press("navigate", "string", ["eligibility"]);
    await panel.press("navigate-eligibility-rules");
    const rendered = () => JSON.stringify(panel.view().components[0].toJSON());
    expect(rendered()).toContain("FWA: war plan compliance:** required");
    expect(rendered()).toContain("Other clans: required attacks:** required");

    await panel.press("eligibility-rule-select", "string", ["fwa-attacks"]);
    await panel.press("eligibility-rule-status", "string", ["disabled"]);
    expect(panel.update).not.toHaveBeenCalled();
    await panel.press("navigate-eligibility-rule-review");
    await panel.press("eligibility-rule-confirm");

    expect(panel.update).toHaveBeenCalledTimes(1);
    expect(panel.update).toHaveBeenCalledWith(expect.objectContaining({
      patch: { market: { eligibility: { "fwa-attacks": { enabled: false, days: null } } } },
    }));
  });

  it("saves a configured lookback entered in the days form", async () => {
    const panel = await openSetupPanel(vi.fn().mockResolvedValue(adminMember));
    await panel.press("navigate", "string", ["eligibility"]);
    await panel.press("navigate-eligibility-rules");
    await panel.press("eligibility-rule-select", "string", ["fwa-compliance"]);
    const submitted = {
      guildId: "guild-1", guild: panel.guild, user: { id: "discord-1" },
      fields: { getTextInputValue: () => "14" },
      deferReply: vi.fn(), editReply: vi.fn(),
    };
    const form: any = makePanelComponent(customIdForAction(panel.view(), "eligibility-rule-duration"), panel.guild);
    form.showModal = vi.fn();
    form.awaitModalSubmit = vi.fn().mockResolvedValue(submitted);
    await panel.collect(form);
    await vi.waitFor(() => expect(submitted.editReply).toHaveBeenCalled());
    await panel.press("navigate-eligibility-rule-review");
    await panel.press("eligibility-rule-confirm");

    expect(panel.update).toHaveBeenCalledWith(expect.objectContaining({
      patch: { market: { eligibility: { "fwa-compliance": { enabled: true, days: 14 } } } },
    }));
  });

  it("replaces an expired panel with a readable notice instead of dead controls", async () => {
    const panel = await openSetupPanel(vi.fn().mockResolvedValue(adminMember));
    const end = panel.collector.on.mock.calls.find(([event]) => event === "end")![1];
    await end();
    expect(JSON.stringify(panel.view().components[0].toJSON())).toContain("expired");
  });

  it.each(["history", "market", "buy", "confirm", "wallet"])("acknowledges the %s wallet control before reading anything", async (action) => {
    const config = { ...duskGuildSettings.defaultDuskGuildEconomyConfig("guild-1"), earning: { enabled: true, effectiveStartsAt: null } };
    const authority = vi.spyOn(duskGuildSettings, "getDuskGuildEconomyAuthority").mockResolvedValue({ source: "database", config } as any);
    const { interaction, collector } = makeInteraction();
    await Duskit.run({} as any, interaction as any, {} as any);
    const collect = collector.on.mock.calls.find(([event]) => event === "collect")![1];
    const stuck = () => new Promise<never>(() => undefined);
    authority.mockImplementation(stuck);
    vi.spyOn(duskLedgerService, "listEntryPage").mockImplementation(stuck);
    vi.spyOn(duskLedgerService, "getBalanceSummary").mockImplementation(stuck);
    const button = { ...makePanelComponent(`dusk:interaction-1:${action}`, {}), editReply: vi.fn() };

    void collect(button);
    await Promise.resolve();

    expect(button.deferUpdate).toHaveBeenCalledOnce();
    expect(button.reply).not.toHaveBeenCalled();
  });

  it("shows zero for an uninitialized wallet without creating one", async () => {
    const { interaction } = makeInteraction();

    await Duskit.run({} as any, interaction as any, {} as any);

    expect(interaction.deferReply).toHaveBeenCalledWith({ ephemeral: true });
    expect(duskLedgerService.getBalanceSummary).toHaveBeenCalledWith("guild-1", "discord-1");
    expect(duskLedgerService.getLifetimeEarned).toHaveBeenCalledWith("guild-1", "discord-1");
    expect(duskLedgerService.listEntries).toHaveBeenCalledWith("guild-1", "discord-1", 5);
    const response = interaction.editReply.mock.calls[0][0];
    const embed = response.embeds[0].toJSON();
    expect(embed.fields).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "Available balance", value: "0 Duskits" }),
        expect.objectContaining({ name: "Lifetime earned", value: "0 Duskits" }),
      ]),
    );
    expect(response.components[0].components[0].data.label).toBe("View History");
  });

  it("fails privately outside a guild without looking up a wallet", async () => {
    const { interaction } = makeInteraction("discord-1", null);

    await Duskit.run({} as any, interaction as any, {} as any);

    expect(interaction.reply).toHaveBeenCalledWith(expect.objectContaining({ ephemeral: true }));
    expect(duskLedgerService.getBalanceSummary).not.toHaveBeenCalled();
  });

  it("uses only the caller's Discord identity and displays qualifying lifetime earnings", async () => {
    vi.spyOn(duskLedgerService, "getBalanceSummary").mockResolvedValue({ balance: 35, reserved: 0, available: 35 });
    vi.spyOn(duskLedgerService, "getLifetimeEarned").mockResolvedValue(80);
    vi.spyOn(duskLedgerService, "listEntries").mockResolvedValue([
      makeEntry({ amount: 25 }),
      makeEntry({ id: "entry-2", amount: -10, transactionType: "SPEND", reason: "market" }),
    ]);
    vi.spyOn(duskEarningService, "getDuskQuestProgress").mockResolvedValue({
      quest: { id: "quest", source: "war", title: "War activity", target: 3 },
      completed: 1,
      reward: 5,
    });
    const { interaction } = makeInteraction("caller-only");
    (interaction as any).guild = { emojis: { cache: new Map([[DUSKIT_EMOJI_ID, { id: DUSKIT_EMOJI_ID, name: DUSKIT_EMOJI_NAME, available: true }]]) } };

    await Duskit.run({} as any, interaction as any, {} as any);

    expect(duskLedgerService.getBalanceSummary).toHaveBeenCalledWith("guild-1", "caller-only");
    expect(duskLedgerService.getLifetimeEarned).toHaveBeenCalledWith("guild-1", "caller-only");
    expect(duskLedgerService.listEntries).toHaveBeenCalledWith("guild-1", "caller-only", 5);
    expect(interaction.options.getString).not.toHaveBeenCalled();
    const embed = interaction.editReply.mock.calls[0][0].embeds[0].toJSON();
    expect(embed.fields).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "Available balance", value: `35 ${DUSKIT_EMOJI_MARKUP}` }),
        expect.objectContaining({ name: "Lifetime earned", value: `80 ${DUSKIT_EMOJI_MARKUP}` }),
        expect.objectContaining({ name: "Weekly quest", value: expect.stringContaining(`+5 ${DUSKIT_EMOJI_MARKUP}`) }),
        expect.objectContaining({ name: "Recent transactions", value: expect.stringContaining(`Earned +25 ${DUSKIT_EMOJI_MARKUP}`) }),
      ]),
    );
  });

  it("serializes the market price emoji as a component emoji, not label markup", () => {
    const emoji = { id: DUSKIT_EMOJI_ID, name: DUSKIT_EMOJI_NAME };
    const row = buildMarketRow("dusk:test", "buy", 100, DUSKIT_EMOJI_MARKUP);
    const button = row.toJSON().components[1]!;

    expect(button.label).toBe("Buy for 100");
    expect(button.emoji).toEqual(emoji);
    expect(JSON.stringify(button)).not.toContain(DUSKIT_EMOJI_MARKUP);

    const fallback = buildMarketRow("dusk:test", "buy", 100, null).toJSON().components[1]!;
    expect(fallback.label).toBe("Buy for 100 Duskits");
    expect(fallback.emoji).toBeUndefined();
  });

  it("keeps transfer reward terms in the footer readable plain text", () => {
    const view = buildTransferOffersView("dusk:test", { status: "ok", clans: [], offers: [] } as any, true);
    const footer = view.embeds[0]!.toJSON().footer?.text ?? "";

    expect(footer).toContain("20 Duskits");
    expect(footer).toContain("10 Duskits");
    expect(footer).not.toContain(DUSKIT_EMOJI_MARKUP);
  });

  it("keeps wallet reads and private replies scoped to each invoking guild", async () => {
    const first = makeInteraction("same-user", "guild-a").interaction;
    const second = makeInteraction("same-user", "guild-b").interaction;
    await Duskit.run({} as any, first as any, {} as any);
    await Duskit.run({} as any, second as any, {} as any);
    expect(duskLedgerService.getBalanceSummary.mock.calls).toEqual([["guild-a", "same-user"], ["guild-b", "same-user"]]);
    expect(duskLedgerService.getLifetimeEarned.mock.calls).toEqual([["guild-a", "same-user"], ["guild-b", "same-user"]]);
    expect(first.deferReply).toHaveBeenCalledWith({ ephemeral: true });
    expect(second.deferReply).toHaveBeenCalledWith({ ephemeral: true });
  });

  it("keeps history pagination private and user-scoped", async () => {
    const nextCursor = { id: "entry-1", createdAt: new Date("2026-11-12T20:00:00.000Z") };
    vi.spyOn(duskLedgerService, "listEntryPage")
      .mockResolvedValueOnce({ entries: [makeEntry()], hasMore: true, nextCursor })
      .mockResolvedValueOnce({ entries: [], hasMore: false, nextCursor: null });
    const { interaction, collector } = makeInteraction("caller-only");

    await Duskit.run({} as any, interaction as any, {} as any);
    const collect = collector.on.mock.calls.find(([event]) => event === "collect")?.[1];
    expect(collect).toBeTypeOf("function");

    const unauthorizedButton = {
      customId: "dusk:interaction-1:history",
      user: { id: "different-user" },
      reply: vi.fn(),
      update: vi.fn(),
    };
    await collect(unauthorizedButton);
    expect(unauthorizedButton.reply).toHaveBeenCalledWith({
      content: "This wallet history belongs to another user.",
      ephemeral: true,
    });
    expect(unauthorizedButton.update).not.toHaveBeenCalled();

    const historyButton = {
      customId: "dusk:interaction-1:history",
      user: { id: "caller-only" },
      guild: { emojis: { cache: new Map([[DUSKIT_EMOJI_ID, { id: DUSKIT_EMOJI_ID, name: DUSKIT_EMOJI_NAME, available: true }]]) } },
      reply: vi.fn(),
      deferUpdate: vi.fn(),
      editReply: vi.fn(),
      replied: false,
      deferred: false,
    };
    await collect(historyButton);
    expect(duskLedgerService.listEntryPage).toHaveBeenCalledWith("guild-1", "caller-only", null, 8);
    expect(historyButton.editReply.mock.calls[0][0].embeds[0].toJSON().description).toContain(`Earned +10 ${DUSKIT_EMOJI_MARKUP}`);
    expect(historyButton.editReply).toHaveBeenCalled();

    const olderButton = {
      customId: "dusk:interaction-1:older",
      user: { id: "caller-only" },
      reply: vi.fn(),
      deferUpdate: vi.fn(),
      editReply: vi.fn(),
      replied: false,
      deferred: false,
    };
    await collect(olderButton);
    expect(duskLedgerService.listEntryPage).toHaveBeenCalledWith("guild-1", "caller-only", nextCursor, 8);
    expect(olderButton.editReply).toHaveBeenCalled();
  });

  it("re-reads lifetime earnings on wallet refresh, and reports a failed refresh privately", async () => {
    vi.restoreAllMocks();
    mockDuskitEntryDependencies();
    vi.spyOn(duskLedgerService, "getBalanceSummary").mockResolvedValue({ balance: 20, reserved: 0, available: 20 });
    const lifetime = vi.spyOn(duskLedgerService, "getLifetimeEarned").mockResolvedValueOnce(0).mockResolvedValueOnce(20);
    vi.spyOn(duskLedgerService, "listEntries").mockResolvedValue([]);
    const { interaction, collector } = makeInteraction();
    await Duskit.run({} as any, interaction as any, {} as any);
    const collect = collector.on.mock.calls.find(([event]) => event === "collect")![1];
    const press = () => ({
      customId: "dusk:interaction-1:wallet",
      guildId: "guild-1",
      user: { id: "discord-1" },
      replied: false,
      deferred: false,
      deferUpdate: vi.fn(async function (this: { deferred: boolean }) {
        this.deferred = true;
      }),
      editReply: vi.fn(),
      update: vi.fn(),
      followUp: vi.fn().mockResolvedValue(undefined),
      reply: vi.fn(),
    });
    vi.stubEnv("GUILD_ID", "guild-1");

    const refresh = press();
    await collect(refresh);
    // Read whichever call redrew the message, so a stale value fails on the value itself.
    const redraw = refresh.update.mock.calls[0] ?? refresh.editReply.mock.calls[0];
    const fields = redraw[0].embeds[0].toJSON().fields;
    expect(fields).toContainEqual(expect.objectContaining({ name: "Lifetime earned", value: "20 Duskits" }));

    lifetime.mockRejectedValueOnce(new Error("db unavailable"));
    const failed = press();
    await collect(failed);
    expect(failed.followUp).toHaveBeenCalledWith(expect.objectContaining({ ephemeral: true }));
    expect(failed.editReply).not.toHaveBeenCalled();

    // Discord no longer knows the interaction: neither the acknowledgement nor the notice can be sent.
    const expired = press();
    expired.deferUpdate.mockRejectedValueOnce(new Error("Unknown interaction"));
    expired.reply.mockRejectedValueOnce(new Error("Unknown interaction"));
    await expect(collect(expired)).resolves.toBeUndefined();
    expect(expired.editReply).not.toHaveBeenCalled();
  });

  it("shows a private, read-only Dusk Market preview with unavailable eligibility and no purchase control", async () => {
    vi.stubEnv("DUSK_MARKET_TEST_GUILD_IDS", "other-guild, guild-1");
    const preview = vi.spyOn(duskMarketService, "getPreview").mockResolvedValue({
      item: { key: "DUSKITS_PLUS_ONE", name: "Duskits +1 giveaway entry", priceDuskits: 100, roleId: "role" },
      balance: { balance: 0, reserved: 0, available: 0 },
      eligibility: { status: "unavailable", reason: "evidence is not available" },
    } as any);
    const { interaction, collector } = makeInteraction("caller-only");

    await Duskit.run({} as any, interaction as any, {} as any);
    const labels = (payload: any) =>
      payload.components.flatMap((row: any) => row.toJSON().components.map((button: any) => button.label));
    expect(labels(interaction.editReply.mock.calls[0][0])).toEqual(["View History", "Dusk Market"]);
    const collect = collector.on.mock.calls.find(([event]) => event === "collect")?.[1];

    const otherUser = { customId: "dusk:interaction-1:market", user: { id: "different-user" }, reply: vi.fn(), update: vi.fn() };
    await collect(otherUser);
    expect(otherUser.update).not.toHaveBeenCalled();
    expect(preview).not.toHaveBeenCalled();

    const button = {
      customId: "dusk:interaction-1:market",
      guildId: "guild-1",
      guild: { emojis: { cache: new Map([[DUSKIT_EMOJI_ID, { id: DUSKIT_EMOJI_ID, name: DUSKIT_EMOJI_NAME, available: true }]]) } },
      user: { id: "caller-only" },
      reply: vi.fn(),
      deferUpdate: vi.fn(),
      editReply: vi.fn(),
      followUp: vi.fn(),
      replied: false,
      deferred: false,
    };
    await collect(button);
    expect(preview).toHaveBeenCalledWith({ guildId: "guild-1", discordUserId: "caller-only" });
    const payload = button.editReply.mock.calls[0][0];
    const embed = payload.embeds[0].toJSON();
    const text = JSON.stringify(embed);
    expect(embed.title).toBe("Dusk Market — preview");
    expect(text).toContain("Duskits +1 giveaway entry");
    expect(text).toContain(`100 ${DUSKIT_EMOJI_MARKUP}`);
    expect(text).toContain("Unavailable");
    expect(text).toContain("Not open yet");
    expect(labels(payload)).toEqual(["Wallet"]);
    expect(payload.allowedMentions).toEqual({ parse: [] });
    preview.mockClear();
    vi.stubEnv("DUSK_MARKET_TEST_GUILD_IDS", "");
    await collect(button);
    expect(preview).not.toHaveBeenCalled();
    expect(button.followUp).toHaveBeenCalledWith(expect.objectContaining({ ephemeral: true }));
  });

  it.each([undefined, "", "other-guild"])("hides and rejects Market when not opted in (%s)", async (flag) => {
    vi.stubEnv("DUSK_MARKET_TEST_GUILD_IDS", flag);
    const preview = vi.spyOn(duskMarketService, "getPreview");
    const { interaction, collector } = makeInteraction();
    await Duskit.run({} as any, interaction as any, {} as any);
    const labels = interaction.editReply.mock.calls[0][0].components[0].toJSON().components;
    expect(labels.map((button: any) => button.label)).toEqual(["View History"]);
    const collect = collector.on.mock.calls.find(([event]) => event === "collect")?.[1];
    const button = { customId: "dusk:interaction-1:market", guildId: "guild-1", user: { id: "discord-1" }, reply: vi.fn(), deferUpdate: vi.fn(), editReply: vi.fn(), followUp: vi.fn() };
    await collect(button);
    expect(button.followUp).toHaveBeenCalledWith(expect.objectContaining({ ephemeral: true }));
    expect(button.editReply).not.toHaveBeenCalled();
    expect(preview).not.toHaveBeenCalled();
  });

  it("confirms before buying and replays repeated confirmations as one request", async () => {
    vi.stubEnv("DUSK_MARKET_TEST_GUILD_IDS", "guild-1");
    vi.stubEnv("DUSK_MARKET_PURCHASE_GUILD_IDS", "guild-1");
    vi.stubEnv("DUSK_MARKET_ROLE_IDS", "guild-1:300000000000000001");
    vi.stubEnv("POLLING_MODE", "active");
    vi.stubEnv("POLLING_ENV", "prod");
    vi.spyOn(duskMarketService, "getPreview").mockResolvedValue({
      item: DUSK_MARKET_ITEM,
      balance: { balance: 150, reserved: 0, available: 150 },
      eligibility: { status: "eligible" },
    });
    vi.spyOn(duskEntitlementService, "findOpen").mockResolvedValue(null);
    const purchase = vi.spyOn(duskEntitlementService, "purchase").mockResolvedValue({ status: "pending" });
    const { interaction, collector } = makeInteraction("caller-only");
    await Duskit.run({} as any, interaction as any, {} as any);
    const collect = collector.on.mock.calls.find(([event]) => event === "collect")?.[1];
    const press = async (action: string) => {
      const button = {
        customId: `dusk:interaction-1:${action}`,
        guildId: "guild-1",
        guild: {},
        user: { id: "caller-only" },
        reply: vi.fn(),
        deferUpdate: vi.fn(),
        editReply: vi.fn(),
        followUp: vi.fn(),
      };
      await collect(button);
      return button;
    };
    const labels = (payload: any) =>
      payload.components.flatMap((row: any) => row.toJSON().components.map((component: any) => component.label));

    expect(labels((await press("market")).editReply.mock.calls[0][0])).toEqual(["Wallet", "Buy for 100 Duskits"]);
    expect(labels((await press("buy")).editReply.mock.calls[0][0])).toEqual(["Wallet", "Confirm purchase"]);
    expect(purchase).not.toHaveBeenCalled();
    const confirmed = await press("confirm");
    await press("confirm");
    expect(confirmed.editReply.mock.calls[0][0].content).toContain("held, not spent");
    expect(purchase).toHaveBeenCalledTimes(2);
    expect(purchase.mock.calls[0][0].requestId).toBe(purchase.mock.calls[1][0].requestId);
    expect(purchase.mock.calls[0][0]).toMatchObject({ guildId: "guild-1", discordUserId: "caller-only" });

    purchase.mockClear();
    vi.stubEnv("DUSK_MARKET_PURCHASE_GUILD_IDS", "");
    expect((await press("confirm")).followUp).toHaveBeenCalledWith(expect.objectContaining({ ephemeral: true }));
    expect(purchase).not.toHaveBeenCalled();
  });

  it("shows a private failure message when the DB read fails", async () => {
    vi.spyOn(duskLedgerService, "getBalanceSummary").mockRejectedValue(new Error("db unavailable"));
    const { interaction } = makeInteraction();

    await Duskit.run({} as any, interaction as any, {} as any);

    expect(interaction.editReply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: "Duskits wallet is temporarily unavailable. Please try again later.",
        components: [],
      }),
    );
  });
});

describe("/duskit clan transfers", () => {
  const panel = {
    clans: [
      { clanTag: "#2PPP", clanName: "Alpha", ready: true },
      { clanTag: "#2QQQ", clanName: "Bravo", ready: true },
    ],
    accounts: [
      {
        playerTag: "#PG00",
        playerName: "@everyone",
        optedIn: true,
        clanTag: "#2PPP",
        homeClanTag: "#2PPP",
        blockers: [],
        residenceProven: true,
      },
    ],
    destinationClanTags: [],
  };

  beforeEach(() => {
    vi.restoreAllMocks();
    vi.stubEnv("GUILD_ID", "guild-1");
    mockDuskitEntryDependencies();
    vi.spyOn(duskLedgerService, "getBalanceSummary").mockResolvedValue({ balance: 0, reserved: 0, available: 0 });
    vi.spyOn(duskLedgerService, "getLifetimeEarned").mockResolvedValue(0);
    vi.spyOn(duskLedgerService, "listEntries").mockResolvedValue([]);
  });

  const component = (action: string, extra: Record<string, unknown> = {}) => ({
    customId: `dusk:interaction-1:${action}`,
    guildId: "guild-1",
    user: { id: "discord-1" },
    values: [] as string[],
    isButton: () => true,
    isStringSelectMenu: () => false,
    reply: vi.fn(),
    update: vi.fn(),
    deferUpdate: vi.fn(),
    editReply: vi.fn(),
    followUp: vi.fn().mockResolvedValue(undefined),
    replied: false,
    deferred: false,
    ...extra,
  });
  const select = (action: string, values: string[]) =>
    component(action, { values, isButton: () => false, isStringSelectMenu: () => true });
  const ids = (payload: any) =>
    payload.components.flatMap((row: any) => row.toJSON().components.map((entry: any) => entry.custom_id.split(":")[2]));

  async function open() {
    const { interaction, collector } = makeInteraction();
    await Duskit.run({} as any, interaction as any, {} as any);
    const collect = collector.on.mock.calls.find(([event]) => event === "collect")?.[1];
    return { interaction, collect };
  }

  it("is hidden and rejected unless this server is in scope", async () => {
    vi.stubEnv("DUSK_TRANSFER_GUILD_CLANS", "other=#2PPP,#2QQQ");
    const getPanel = vi.spyOn(transferHubService, "getPanel");
    const { interaction, collect } = await open();

    expect(ids(interaction.editReply.mock.calls[0][0])).toEqual(["history"]);
    const forged = component("transfers");
    await collect(forged);
    expect(forged.followUp).toHaveBeenCalledWith(expect.objectContaining({ ephemeral: true }));
    expect(forged.editReply).not.toHaveBeenCalled();
    expect(getPanel).not.toHaveBeenCalled();
  });

  it("saves the caller's selections and shows a private preview with no accept control", async () => {
    vi.stubEnv("DUSK_TRANSFER_GUILD_CLANS", "guild-1=#2PPP,#2QQQ");
    vi.spyOn(transferHubService, "getPanel").mockResolvedValue(panel);
    const saveAccounts = vi.spyOn(transferHubService, "setOptedInAccounts").mockResolvedValue();
    const saveDestinations = vi.spyOn(transferHubService, "setDestinations").mockResolvedValue();
    vi.spyOn(transferHubService, "getPreview").mockResolvedValue({
      ...panel,
      status: "ok",
      names: { "#PG00": "Mine", "#YG00": "Theirs" },
      offers: [
        {
          gain: 1,
          moves: [
            { playerTag: "#PG00", fromClanTag: "#2PPP", toClanTag: "#2QQQ" },
            { playerTag: "#YG00", fromClanTag: "#2QQQ", toClanTag: "#2PPP" },
          ],
          effects: [
            { clanTag: "#2PPP", clanName: "Alpha", similarCountBefore: 0, similarCountAfter: 6, referenceCount: 6 },
          ],
        },
      ],
    });
    const { interaction, collect } = await open();
    expect(ids(interaction.editReply.mock.calls[0][0])).toEqual(["history", "transfers"]);

    const stranger = component("transfers", { user: { id: "someone-else" } });
    await collect(stranger);
    expect(stranger.deferUpdate).not.toHaveBeenCalled();

    const openPanel = component("transfers");
    await collect(openPanel);
    const panelPayload = openPanel.editReply.mock.calls[0][0];
    expect(ids(panelPayload)).toEqual(["xfer-accounts", "xfer-dest", "xfer-offers", "transfers", "wallet"]);
    expect(panelPayload.embeds[0].toJSON().description).not.toContain("**@everyone");
    expect(panelPayload.allowedMentions).toEqual({ parse: [] });

    await collect(select("xfer-accounts", ["#PG00"]));
    expect(saveAccounts).toHaveBeenCalledWith("guild-1", "discord-1", ["#PG00"]);
    await collect(select("xfer-dest", ["#2QQQ"]));
    expect(saveDestinations).toHaveBeenCalledWith("guild-1", "discord-1", ["#2QQQ"]);

    const find = component("xfer-offers");
    await collect(find);
    expect(find.deferUpdate).toHaveBeenCalled();
    const offers = find.editReply.mock.calls[0][0];
    const text = JSON.stringify(offers.embeds[0].toJSON());
    expect(text).toContain("similar rosters 0 → 6 of 6");
    expect(text).toContain("no Duskits are awarded");
    expect(ids(offers)).toEqual(["xfer-offers", "transfers", "wallet"]);
  });

  it("guides an unverified account privately and distinguishes unavailable scoring from no eligible pair or no beneficial swap", async () => {
    vi.stubEnv("DUSK_TRANSFER_GUILD_CLANS", "guild-1=#2PPP,#2QQQ");
    const unverified = {
      ...panel,
      accounts: [
        {
          ...panel.accounts[0],
          optedIn: false,
          blockers: ["ownership_unverified"],
          residenceProven: false,
        },
      ],
    };
    vi.spyOn(transferHubService, "getPanel").mockResolvedValue(unverified as any);
    vi.spyOn(transferHubService, "getPreview")
      .mockResolvedValueOnce({ ...unverified, status: "no_eligible_pair", offers: [], names: {} } as any)
      .mockResolvedValueOnce({ ...unverified, status: "reference_unavailable", offers: [], names: {} } as any)
      .mockResolvedValueOnce({ ...unverified, status: "ok", offers: [], names: {} } as any);

    const { interaction, collect } = await open();
    expect(interaction.deferReply).toHaveBeenCalledWith({ ephemeral: true });
    const transfers = component("transfers");
    await collect(transfers);
    const panelText = JSON.stringify(transfers.editReply.mock.calls[0][0].embeds[0].toJSON());
    expect(panelText).toContain("/link verify");
    expect(panelText).toContain("#PG00");
    expect(panelText).toContain("player tag");
    expect(panelText).toContain("API token");

    const noPair = component("xfer-offers");
    await collect(noPair);
    const noPairText = JSON.stringify(noPair.editReply.mock.calls[0][0].embeds[0].toJSON());
    expect(noPairText).toContain("No eligible opted-in pair is available");
    expect(noPairText).not.toContain("name-#YG00");

    const unavailable = component("xfer-offers");
    await collect(unavailable);
    const unavailableText = JSON.stringify(unavailable.editReply.mock.calls[0][0].embeds[0].toJSON());
    expect(unavailableText).toContain("Composition scoring is unavailable");
    expect(unavailableText).not.toContain("No beneficial swap right now");

    const noBeneficialSwap = component("xfer-offers");
    await collect(noBeneficialSwap);
    const noBeneficialSwapText = JSON.stringify(noBeneficialSwap.editReply.mock.calls[0][0].embeds[0].toJSON());
    expect(noBeneficialSwapText).toContain("No beneficial swap right now");
  });

  it("offers propose and accept controls only where swaps are open, and messages the other member", async () => {
    vi.stubEnv("DUSK_TRANSFER_GUILD_CLANS", "guild-1=#2PPP,#2QQQ");
    vi.stubEnv("DUSK_TRANSFER_ACCEPT_GUILDS", "guild-1");
    vi.spyOn(transferHubService, "getPanel").mockResolvedValue(panel);
    vi.spyOn(transferSwapService, "listForMember").mockResolvedValue([
      {
        id: "swap-1",
        status: "PROPOSED",
        proposerDiscordUserId: "discord-2",
        counterpartDiscordUserId: "discord-1",
        legs: [
          { playerTag: "#PG00", toClanTag: "#2QQQ" },
          { playerTag: "#YG00", toClanTag: "#2PPP" },
        ],
      } as any,
    ]);
    const accept = vi.spyOn(transferSwapService, "accept").mockResolvedValue({
      ok: true,
      swapId: "swap-1",
      proposerDiscordUserId: "discord-2",
      counterpartDiscordUserId: "discord-1",
    });
    const propose = vi.spyOn(transferSwapService, "propose").mockResolvedValue({ ok: false, reason: "already_in_swap" });
    const send = vi.fn().mockRejectedValue(new Error("DMs closed"));
    const discord = { guild: { name: "Test", members: { fetch: vi.fn() } }, client: { users: { send } } };
    const { collect } = await open();

    const answer = component("xfer-swap", {
      ...discord,
      values: ["accept:swap-1"],
      isButton: () => false,
      isStringSelectMenu: () => true,
    });
    await collect(answer);
    expect(accept).toHaveBeenCalledWith(expect.objectContaining({ guildId: "guild-1", swapId: "swap-1" }));
    expect(send).toHaveBeenCalledWith("discord-2", expect.objectContaining({ allowedMentions: { parse: [] } }));
    const payload = answer.editReply.mock.calls[0][0];
    expect(ids(payload)).toContain("xfer-swap");
    expect(JSON.stringify(payload.embeds[0].toJSON())).toContain("could not be messaged");

    const request = component("xfer-propose", {
      ...discord,
      values: ["#PG00|#YG00"],
      isButton: () => false,
      isStringSelectMenu: () => true,
    });
    await collect(request);
    expect(propose).toHaveBeenCalledWith(
      expect.objectContaining({ playerTag: "#PG00", counterpartPlayerTag: "#YG00" }),
    );
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("shows the caller how their recent swaps ended", async () => {
    vi.stubEnv("DUSK_TRANSFER_GUILD_CLANS", "guild-1=#2PPP,#2QQQ");
    vi.stubEnv("DUSK_TRANSFER_ACCEPT_GUILDS", "guild-1");
    vi.spyOn(transferHubService, "getPanel").mockResolvedValue(panel);
    const hold = vi.spyOn(transferHold, "readTransferHold");
    hold.mockResolvedValue({ offers: false, acceptance: false, payout: false });
    const swap = (id: string, status: string, closedReason: string | null, moveReward: string, retention: string) => ({
      id,
      status,
      closedReason,
      proposerDiscordUserId: "discord-1",
      counterpartDiscordUserId: "discord-2",
      legs: [
        { playerTag: "#PG00", toClanTag: "#2QQQ", discordUserId: "discord-1", moveReward, retention },
        { playerTag: "#YG00", toClanTag: "#2PPP", discordUserId: "discord-2", moveReward: "PENDING", retention: "PENDING" },
      ],
    });
    vi.spyOn(transferSwapService, "listForMember").mockResolvedValue([
      swap("paid", "VERIFIED", null, "PAID", "PENDING"),
      swap("limited", "VERIFIED", null, "SKIPPED", "SKIPPED"),
      swap("expired", "EXPIRED", "not_moved_by_second_sync", "PENDING", "PENDING"),
      swap("open", "ACCEPTED", null, "PENDING", "PENDING"),
    ] as any);
    const { collect } = await open();
    const openPanel = component("transfers");

    await collect(openPanel);

    const payload = openPanel.editReply.mock.calls[0][0];
    const text = payload.embeds[0].toJSON().fields.find((field: any) => field.name === "Your swaps").value;
    expect(text).toContain("**Verified — Home moved** (20 Duskits paid; 10 Duskits more after 14 days):");
    expect(text).toContain("**Verified — Home moved** (no Duskits: one rewarded swap per 30 days):");
    expect(text).toContain("**Ended — not both moved by the second sync:**");
    expect(text.startsWith("**Accepted — move before the second sync:**")).toBe(true);
    expect(ids(payload)).not.toContain("xfer-swap");
  });

  it("tells the caller privately when the transfer read fails", async () => {
    vi.stubEnv("DUSK_TRANSFER_GUILD_CLANS", "guild-1=#2PPP,#2QQQ");
    vi.spyOn(transferHubService, "getPanel").mockRejectedValue(new Error("db unavailable"));
    const { collect } = await open();
    const button = component("transfers", { deferred: true });

    await collect(button);

    expect(button.followUp).toHaveBeenCalledWith(expect.objectContaining({ ephemeral: true }));
    expect(button.editReply).not.toHaveBeenCalled();
  });
  it("keeps Market and transfer controls available together", async () => {
    vi.stubEnv("DUSK_MARKET_TEST_GUILD_IDS", "guild-1");
    vi.stubEnv("DUSK_TRANSFER_GUILD_CLANS", "guild-1=#2PPP,#2QQQ");
    const { interaction } = await open();
    expect(ids(interaction.editReply.mock.calls[0][0])).toEqual(["history", "market", "transfers"]);
  });

  it("drops stale transfer selections after public rollout is revoked", async () => {
    vi.stubEnv("GUILD_ID", "primary-guild");
    vi.stubEnv("DUSK_PUBLIC_GUILD_COMMANDS", "true");
    vi.stubEnv("DUSK_TRANSFER_GUILD_CLANS", "public-guild=#2PPP,#2QQQ");
    vi.spyOn(platformGuildAccess, "allows").mockReturnValue(true);
    const saveAccounts = vi.spyOn(transferHubService, "setOptedInAccounts").mockResolvedValue();
    const { interaction, collector } = makeInteraction("discord-1", "public-guild");
    await Duskit.run({} as any, interaction as any, {} as any);
    const collect = collector.on.mock.calls.find(([event]) => event === "collect")?.[1];
    vi.stubEnv("DUSK_PUBLIC_GUILD_COMMANDS", "false");

    const select = { customId: "dusk:interaction-1:xfer-accounts", values: ["#PG00"], user: { id: "discord-1" }, deferUpdate: vi.fn(), reply: vi.fn(), editReply: vi.fn(), followUp: vi.fn(), replied: false, deferred: false };
    await collect(select);
    expect(saveAccounts).not.toHaveBeenCalled();
    expect(select.deferUpdate).not.toHaveBeenCalled();
    expect(select.reply).not.toHaveBeenCalled();
    expect(select.followUp).not.toHaveBeenCalled();
  });
});
