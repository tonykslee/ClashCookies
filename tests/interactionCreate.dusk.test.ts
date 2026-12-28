import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type ListenerHandler = (interaction: unknown) => Promise<void>;

function makeDuskInteraction(commandName = "duskit") {
  const collectorHandlers = new Map<string, (value?: unknown) => Promise<void> | void>();
  const collector = {
    on: vi.fn((event: string, callback: (value?: unknown) => Promise<void> | void) => {
      collectorHandlers.set(event, callback);
      return collector;
    }),
  };
  const message = {
    createMessageComponentCollector: vi.fn(() => collector),
  };
  const interaction: any = {
    id: "dusk-interaction-1",
    commandName,
    guildId: "guild-1",
    guild: {
      id: "guild-1",
      name: "Guild One",
      members: {
        fetch: vi.fn().mockResolvedValue({
          id: "target-1",
          displayName: "Target Member",
          user: { username: "target" },
          permissions: { has: () => false },
        }),
      },
    },
    user: { id: "discord-1", tag: "tester#0001" },
    deferred: false,
    replied: false,
    inGuild: () => true,
    memberPermissions: { has: () => commandName === "dusk-admin" },
    member: { roles: [] },
    isAutocomplete: () => false,
    isButton: () => false,
    isUserSelectMenu: () => false,
    isStringSelectMenu: () => false,
    isModalSubmit: () => false,
    isChatInputCommand: () => true,
    options: {
      data: [],
      getSubcommand: vi.fn(() => (commandName === "dusk-admin" ? "audit" : commandName === "dusk" ? "setup" : null)),
      getSubcommandGroup: vi.fn(() => null),
      getUser: vi.fn(() => ({ id: "target-1" })),
      getInteger: vi.fn(() => 5),
      getString: vi.fn(() => {
        throw new Error("/dusk must not inspect visibility options");
      }),
    },
    deferReply: vi.fn(async () => {
      interaction.deferred = true;
    }),
    reply: vi.fn(async () => {
      interaction.replied = true;
    }),
    editReply: vi.fn().mockResolvedValue(undefined),
    fetchReply: vi.fn().mockResolvedValue(message),
    followUp: vi.fn().mockResolvedValue(undefined),
  };
  return { interaction, collector, collectorHandlers };
}

async function loadInteractionHandler(): Promise<ListenerHandler> {
  vi.stubEnv("GUILD_ID", "guild-1");
  const duskEarningPolicy = await import("../src/services/DuskEarningPolicy");
  vi.spyOn(duskEarningPolicy, "findEffectiveDuskEarningProgram").mockResolvedValue({
    guildId: "guild-1",
    startsAt: new Date("2026-01-01T00:00:00.000Z"),
  });
  const enrollment = await import("../src/services/DuskGuildEnrollmentService");
  vi.spyOn(enrollment, "enrollDuskMember").mockResolvedValue({
    identityId: "test-identity",
    enrolledAt: new Date("2026-01-01T00:00:00.000Z"),
    created: false,
  });
  const ledger = await import("../src/services/DuskLedgerService");
  vi.spyOn(ledger.duskLedgerService, "ensureWallet").mockResolvedValue({ walletId: "test-wallet", balance: 0 });
  const { CommandPermissionService } = await import("../src/services/CommandPermissionService");
  vi.spyOn(CommandPermissionService.prototype, "canUseAnyTarget").mockResolvedValue(true);

  const { default: registerInteractionCreate } = await import("../src/listeners/interactionCreate");
  const handlers = new Map<string, ListenerHandler>();
  const client = {
    on: vi.fn((event: string, callback: ListenerHandler) => {
      handlers.set(event, callback);
    }),
  } as any;
  registerInteractionCreate(client, {} as any);

  const handler = handlers.get("interactionCreate");
  if (!handler) throw new Error("interactionCreate listener was not registered");
  return handler;
}

function responseLabels(payload: any): string[] {
  return (payload?.components ?? []).flatMap((row: any) =>
    (row?.components ?? []).map((component: any) => component?.data?.label ?? component?.label),
  );
}

function expectNoPublicPostButton(payload: any): void {
  expect(responseLabels(payload)).not.toContain("Post to Channel");
}

afterEach(() => vi.unstubAllEnvs());

describe("interactionCreate Dusk private response integration", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("keeps the initial wallet and collector cleanup private", async () => {
    const { duskLedgerService } = await import("../src/services/DuskLedgerService");
    vi.spyOn(duskLedgerService, "getBalanceSummary").mockResolvedValue({ balance: 12, reserved: 0, available: 12 });
    vi.spyOn(duskLedgerService, "getLifetimeEarned").mockResolvedValue(20);
    vi.spyOn(duskLedgerService, "listEntries").mockResolvedValue([]);
    const handler = await loadInteractionHandler();
    const { interaction, collectorHandlers } = makeDuskInteraction();

    await handler(interaction);

    expect(interaction.deferReply).toHaveBeenCalledWith({ ephemeral: true });
    expect(interaction.options.getString).not.toHaveBeenCalled();
    expectNoPublicPostButton(interaction.editReply.mock.calls[0][0]);

    const end = collectorHandlers.get("end");
    expect(end).toBeTypeOf("function");
    await end?.();
    expect(interaction.editReply).toHaveBeenLastCalledWith({ components: [] });
    expectNoPublicPostButton(interaction.editReply.mock.calls.at(-1)?.[0]);
  }, 30000);

  it("keeps history updates private and scoped to the caller", async () => {
    const { duskLedgerService } = await import("../src/services/DuskLedgerService");
    vi.spyOn(duskLedgerService, "getBalanceSummary").mockResolvedValue({ balance: 12, reserved: 0, available: 12 });
    vi.spyOn(duskLedgerService, "getLifetimeEarned").mockResolvedValue(20);
    vi.spyOn(duskLedgerService, "listEntries").mockResolvedValue([]);
    vi.spyOn(duskLedgerService, "listEntryPage").mockResolvedValue({
      entries: [],
      hasMore: false,
      nextCursor: null,
    });

    const handler = await loadInteractionHandler();
    const { interaction, collectorHandlers } = makeDuskInteraction();

    await handler(interaction);
    const collect = collectorHandlers.get("collect");
    expect(collect).toBeTypeOf("function");

    const historyButton = {
      customId: "dusk:dusk-interaction-1:history",
      user: { id: "discord-1" },
      replied: false,
      deferred: false,
      reply: vi.fn(),
      deferUpdate: vi.fn().mockResolvedValue(undefined),
      editReply: vi.fn().mockResolvedValue(undefined),
    };
    await collect?.(historyButton);

    expect(duskLedgerService.listEntryPage).toHaveBeenCalledWith("guild-1", "discord-1", null, 8);
    expect(historyButton.editReply).toHaveBeenCalledTimes(1);
    expectNoPublicPostButton(historyButton.editReply.mock.calls[0][0]);
  }, 30000);

  it("routes /dusk setup and keeps the panel behind a fresh Administrator check", async () => {
    const handler = await loadInteractionHandler();
    const { interaction } = makeDuskInteraction("dusk");

    await handler(interaction);

    expect(interaction.options.getSubcommand).toHaveBeenCalledWith(false);
    expect(interaction.deferReply).toHaveBeenCalled();
    expect(JSON.stringify(interaction.editReply.mock.calls.at(-1)![0].components[0].toJSON())).toContain("freshly verified Discord Administrator");
    expect(interaction.fetchReply).not.toHaveBeenCalled();
  });

  it("answers a setup control that has no live panel instead of letting it time out", async () => {
    const handler = await loadInteractionHandler();
    const { interaction } = makeDuskInteraction("dusk");
    Object.assign(interaction, { customId: "dusk-setup:gone:state:0:rev:0:navigate", isChatInputCommand: () => false });

    await handler(interaction);

    expect(interaction.reply).toHaveBeenCalledWith(expect.objectContaining({ content: expect.stringContaining("expired"), ephemeral: true }));
  });

  it("privately redirects a stale /dusk setup:false interaction without enrolling", async () => {
    const enrollment = await import("../src/services/DuskGuildEnrollmentService");
    const handler = await loadInteractionHandler();
    const { interaction } = makeDuskInteraction("dusk");
    interaction.options.getSubcommand.mockReturnValue(null);
    interaction.options.getBoolean = vi.fn(() => false);

    await handler(interaction);

    expect(interaction.reply).toHaveBeenCalledWith(expect.objectContaining({
      content: expect.stringContaining("`/duskit`"),
      ephemeral: true,
    }));
    expect(interaction.options.getBoolean).not.toHaveBeenCalled();
    expect(enrollment.enrollDuskMember).not.toHaveBeenCalled();
  });

  it("keeps the Dusk Market preview private, caller-scoped and without a public-post control", async () => {
    vi.stubEnv("DUSK_MARKET_TEST_GUILD_IDS", "other-guild, guild-1");
    const { duskLedgerService } = await import("../src/services/DuskLedgerService");
    const { duskMarketService } = await import("../src/services/DuskMarketService");
    vi.spyOn(duskLedgerService, "getBalanceSummary").mockResolvedValue({ balance: 12, reserved: 0, available: 12 });
    vi.spyOn(duskLedgerService, "getLifetimeEarned").mockResolvedValue(20);
    vi.spyOn(duskLedgerService, "listEntries").mockResolvedValue([]);
    vi.spyOn(duskMarketService, "getPreview").mockResolvedValue({
      item: { key: "DUSKITS_PLUS_ONE", name: "Duskits +1 giveaway entry", priceDuskits: 100, roleId: "role" },
      balance: { balance: 12, reserved: 0, available: 12 },
      eligibility: { status: "unavailable", reason: "evidence is not available" },
    } as any);
    const handler = await loadInteractionHandler();
    const { interaction, collectorHandlers } = makeDuskInteraction();

    await handler(interaction);
    const collect = collectorHandlers.get("collect");
    const marketButton = {
      customId: "dusk:dusk-interaction-1:market",
      guildId: "guild-1",
      user: { id: "discord-1" },
      replied: false,
      deferred: false,
      reply: vi.fn(),
      deferUpdate: vi.fn().mockResolvedValue(undefined),
      editReply: vi.fn().mockResolvedValue(undefined),
    };
    await collect?.(marketButton);

    expect(duskMarketService.getPreview).toHaveBeenCalledWith({ guildId: "guild-1", discordUserId: "discord-1" });
    expect(marketButton.editReply).toHaveBeenCalledTimes(1);
    expectNoPublicPostButton(marketButton.editReply.mock.calls[0][0]);
  }, 30000);

  it("keeps a failed wallet read private without a public-post control", async () => {
    const { duskLedgerService } = await import("../src/services/DuskLedgerService");
    vi.spyOn(duskLedgerService, "getBalanceSummary").mockRejectedValue(new Error("db unavailable"));
    const handler = await loadInteractionHandler();
    const { interaction } = makeDuskInteraction();

    await handler(interaction);

    expect(interaction.deferReply).toHaveBeenCalledWith({ ephemeral: true });
    expect(interaction.editReply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: "Duskits wallet is temporarily unavailable. Please try again later.",
        components: [],
      }),
    );
    expectNoPublicPostButton(interaction.editReply.mock.calls.at(-1)?.[0]);
  }, 30000);

  it("keeps /dusk-admin audit private and outside the global post wrapper", async () => {
    const { duskLedgerService } = await import("../src/services/DuskLedgerService");
    vi.spyOn(duskLedgerService, "getBalanceSummary").mockResolvedValue({ balance: 12, reserved: 0, available: 12 });
    vi.spyOn(duskLedgerService, "getLifetimeEarned").mockResolvedValue(20);
    vi.spyOn(duskLedgerService, "listAuditEntryPage").mockResolvedValue({
      entries: [],
      hasMore: false,
      nextCursor: null,
    });
    vi.spyOn(duskLedgerService, "listReversalRequests").mockResolvedValue([]);
    const handler = await loadInteractionHandler();
    const { interaction } = makeDuskInteraction("dusk-admin");

    await handler(interaction);

    expect(interaction.deferReply).toHaveBeenCalledWith({ ephemeral: true });
    expectNoPublicPostButton(interaction.editReply.mock.calls[0][0]);
    expect(interaction.editReply.mock.calls[0][0].allowedMentions).toEqual({ parse: [] });
  }, 30000);

  it("keeps the administrator mutation preview private and without a global post control", async () => {
    vi.stubEnv("POLLING_MODE", "active");
    vi.stubEnv("POLLING_ENV", "prod");
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("DUSK_WALLET_MUTATIONS_ENABLED", "true");
    const { duskLedgerService } = await import("../src/services/DuskLedgerService");
    vi.spyOn(duskLedgerService, "recordCorrection");
    const handler = await loadInteractionHandler();
    const { interaction } = makeDuskInteraction("dusk-admin");
    interaction.options.getSubcommand.mockReturnValue("adjust");
    interaction.options.getInteger.mockReturnValue(-3);
    interaction.options.getString.mockImplementation((name: string) => ({
      reason: "technical duplicate correction",
      "source-type": "incident",
      "source-id": "listener-case-1",
      "idempotency-key": "listener-case-1-adjust",
    } as Record<string, string>)[name]);

    await handler(interaction);

    expect(interaction.deferReply).toHaveBeenCalledWith({ ephemeral: true });
    expect(interaction.editReply).toHaveBeenCalledWith(expect.objectContaining({ components: expect.any(Array) }));
    expectNoPublicPostButton(interaction.editReply.mock.calls[0][0]);
    expect(interaction.editReply.mock.calls[0][0].allowedMentions).toEqual({ parse: [] });
    expect(duskLedgerService.recordCorrection).not.toHaveBeenCalled();
  }, 30000);
});
