import { ApplicationCommandOptionType, ChannelType } from "discord.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { BotLogs } from "../src/commands/BotLogs";
import { BotLogChannelService } from "../src/services/BotLogChannelService";
import { SettingsService } from "../src/services/SettingsService";

type TestInteractionInput = {
  guildId?: string;
  isAdmin?: boolean;
  type?: string | null;
  enable?: string | null;
  channel?: { id: string; guildId?: string; type?: number } | null;
  cacheChannelId?: string | null;
  fetchChannel?: unknown;
  fetchError?: unknown;
};

/** Purpose: build a mock chat interaction for /bot-logs command tests. */
function createInteraction(input: TestInteractionInput = {}) {
  const guildId = input.guildId ?? "100";
  const reply = vi.fn().mockResolvedValue(undefined);
  const fetch = input.fetchError
    ? vi.fn().mockRejectedValue(input.fetchError)
    : vi.fn().mockResolvedValue(input.fetchChannel ?? null);
  const channelCache = new Map<string, unknown>();
  if (input.cacheChannelId) {
    channelCache.set(input.cacheChannelId, { id: input.cacheChannelId });
  }

  return {
    inGuild: vi.fn().mockReturnValue(true),
    guildId,
    guild: {
      channels: {
        cache: channelCache,
        fetch,
      },
    },
    memberPermissions: {
      has: vi.fn().mockReturnValue(input.isAdmin ?? true),
    },
    options: {
      getString: vi.fn((name: string) => {
        if (name === "type") return input.type ?? null;
        if (name === "enable") return input.enable ?? null;
        return null;
      }),
      getChannel: vi.fn((name: string) => {
        if (name === "channel") return input.channel ?? null;
        return null;
      }),
    },
    reply,
  };
}

describe("/bot-logs command shape", () => {
  it("registers optional type, base-swap enable, and a single channel option", () => {
    const typeOption = BotLogs.options?.find((option) => option.name === "type");
    const setChannelOption = BotLogs.options?.find(
      (option) => option.name === "set-channel"
    );
    const enableOption = BotLogs.options?.find((option) => option.name === "enable");
    const channelOption = BotLogs.options?.find((option) => option.name === "channel");

    expect(typeOption?.type).toBe(ApplicationCommandOptionType.String);
    expect(typeOption?.required).toBe(false);
    expect(typeOption?.choices).toEqual([
      { name: "base-swap", value: "base-swap" },
      { name: "maintenance", value: "maintenance" },
      { name: "sync", value: "sync" },
      { name: "checklist", value: "checklist" },
      { name: "layout-alerts", value: "layout-alerts" },
      { name: "prefix-commands", value: "prefix-commands" },
      { name: "ban-log", value: "ban-log" },
      { name: "ban-join-alert", value: "ban-join-alert" },
      { name: "clan-goals", value: "clan-goals" },
      { name: "sync-retrospective", value: "sync-retrospective" },
      { name: "sync-retrospective-clan", value: "sync-retrospective-clan" },
      { name: "bases-checked", value: "bases-checked" },
      { name: "mail-posted", value: "mail-posted" },
      { name: "mail-confirmed", value: "mail-confirmed" },
      { name: "fwa-police-mirror", value: "fwa-police-mirror" },
    ]);
    expect(setChannelOption).toBeUndefined();
    expect(enableOption?.type).toBe(ApplicationCommandOptionType.String);
    expect(enableOption?.required).toBe(false);
    expect(enableOption?.choices).toEqual([
      { name: "clan-log channel", value: "clan-log channel" },
      { name: "clan-lead channel", value: "clan-lead channel" },
      { name: "clan-chat channel", value: "clan-chat channel" },
      { name: "bot-log channel", value: "bot-log channel" },
      { name: "custom", value: "custom" },
      { name: "false", value: "false" },
    ]);
    expect(channelOption?.type).toBe(ApplicationCommandOptionType.Channel);
    expect(channelOption?.required).toBe(false);
    expect(channelOption?.channel_types).toEqual([
      ChannelType.GuildText,
      ChannelType.GuildAnnouncement,
      ChannelType.PublicThread,
      ChannelType.PrivateThread,
    ]);
  });
});

describe("/bot-logs behavior", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(BotLogChannelService.prototype, "getChannelId").mockResolvedValue(null);
    vi.spyOn(BotLogChannelService.prototype, "getChannelIdForType").mockResolvedValue(null);
    vi.spyOn(BotLogChannelService.prototype, "getRoutingConfigForType").mockImplementation(
      async (_guildId, type) =>
        type === "ban-join-alert"
          ? {
              routingMode: "CLAN_LEAD",
              channelId: null,
              legacy: false,
              configured: false,
            }
          : {
              routingMode: "DISABLED",
              channelId: null,
              legacy: false,
              configured: false,
            },
    );
    vi.spyOn(BotLogChannelService.prototype, "getBaseSwapRoutingConfig").mockResolvedValue(null);
    vi.spyOn(BotLogChannelService.prototype, "setBaseSwapRoutingConfig").mockResolvedValue(undefined);
    vi.spyOn(BotLogChannelService.prototype, "setRoutingConfigForType").mockResolvedValue(undefined);
    vi.spyOn(BotLogChannelService.prototype, "clearRoutingConfigForType").mockResolvedValue(undefined);
    vi.spyOn(SettingsService.prototype, "delete").mockResolvedValue(undefined);
  });

  it("configures sync-retrospective custom, bot-log, and disabled routes", async () => {
    const setRoutingConfigForType = vi.mocked(
      BotLogChannelService.prototype.setRoutingConfigForType,
    );
    const custom = createInteraction({
      guildId: "111",
      type: "sync-retrospective",
      channel: { id: "222222222222222222", guildId: "111", type: ChannelType.GuildText },
    });
    await BotLogs.run({} as any, custom as any, {} as any);
    expect(setRoutingConfigForType).toHaveBeenCalledWith({
      guildId: "111", type: "sync-retrospective", routingMode: "CUSTOM", channelId: "222222222222222222",
    });

    const botLog = createInteraction({ guildId: "111", type: "sync-retrospective", enable: "bot-log channel" });
    await BotLogs.run({} as any, botLog as any, {} as any);
    expect(setRoutingConfigForType).toHaveBeenCalledWith({
      guildId: "111", type: "sync-retrospective", routingMode: "BOT_LOG", channelId: null,
    });

    const disabled = createInteraction({ guildId: "111", type: "sync-retrospective", enable: "false" });
    await BotLogs.run({} as any, disabled as any, {} as any);
    expect(setRoutingConfigForType).toHaveBeenCalledWith({
      guildId: "111", type: "sync-retrospective", routingMode: "DISABLED", channelId: null,
    });
  });

  it("rejects clan-scoped sync-retrospective routing and custom without a channel", async () => {
    const setRoutingConfigForType = vi.mocked(
      BotLogChannelService.prototype.setRoutingConfigForType,
    );
    const clanLog = createInteraction({ type: "sync-retrospective", enable: "clan-log channel" });
    await BotLogs.run({} as any, clanLog as any, {} as any);
    expect(setRoutingConfigForType).not.toHaveBeenCalled();
    expect(clanLog.reply).toHaveBeenCalledWith(expect.objectContaining({
      content: "Invalid sync-retrospective routing mode. Use bot-log channel, custom, or false.",
    }));

    const missingChannel = createInteraction({ type: "sync-retrospective", enable: "custom" });
    await BotLogs.run({} as any, missingChannel as any, {} as any);
    expect(missingChannel.reply).toHaveBeenCalledWith(expect.objectContaining({
      content: "`enable:custom` requires `channel`.",
    }));
  });

  it("saves provided channel for the current guild and confirms ephemerally", async () => {
    const setChannelId = vi
      .spyOn(BotLogChannelService.prototype, "setChannelId")
      .mockResolvedValue(undefined);
    vi.spyOn(BotLogChannelService.prototype, "getChannelId").mockResolvedValue(null);
    const interaction = createInteraction({
      guildId: "111",
      channel: {
        id: "222222222222222222",
        guildId: "111",
        type: ChannelType.GuildText,
      },
      isAdmin: true,
    });

    await BotLogs.run({} as any, interaction as any, {} as any);

    expect(setChannelId).toHaveBeenCalledWith("111", "222222222222222222");
    expect(interaction.reply).toHaveBeenCalledWith({
      ephemeral: true,
      content: "Bot-log channel saved: <#222222222222222222>.",
    });
  });

  it("saves base-swap typed channel when type is provided", async () => {
    const setChannelIdForType = vi
      .spyOn(BotLogChannelService.prototype, "setChannelIdForType")
      .mockResolvedValue(undefined);
    const setBaseSwapRoutingConfig = vi.mocked(
      BotLogChannelService.prototype.setBaseSwapRoutingConfig,
    );
    const interaction = createInteraction({
      guildId: "111",
      type: "base-swap",
      channel: {
        id: "222222222222222222",
        guildId: "111",
        type: ChannelType.GuildText,
      },
      isAdmin: true,
    });

    await BotLogs.run({} as any, interaction as any, {} as any);

    expect(setBaseSwapRoutingConfig).toHaveBeenCalledWith({
      guildId: "111",
      routingMode: "CUSTOM",
      channelId: "222222222222222222",
    });
    expect(setChannelIdForType).toHaveBeenCalledWith(
      "111",
      "base-swap",
      "222222222222222222",
    );
    expect(interaction.reply).toHaveBeenCalledWith({
      ephemeral: true,
      content: "Base-swap audit-log routing saved: custom <#222222222222222222>.",
    });
  });

  it("saves base-swap audit routing from enable choices", async () => {
    const setBaseSwapRoutingConfig = vi.mocked(
      BotLogChannelService.prototype.setBaseSwapRoutingConfig,
    );
    const interaction = createInteraction({
      guildId: "111",
      type: "base-swap",
      enable: "clan-lead channel",
    });

    await BotLogs.run({} as any, interaction as any, {} as any);

    expect(setBaseSwapRoutingConfig).toHaveBeenCalledWith({
      guildId: "111",
      routingMode: "CLAN_LEAD",
      channelId: null,
    });
    expect(interaction.reply).toHaveBeenCalledWith({
      ephemeral: true,
      content: "Base-swap audit-log routing saved: clan-lead channel.",
    });
  });

  it("saves disabled base-swap audit routing", async () => {
    const setBaseSwapRoutingConfig = vi.mocked(
      BotLogChannelService.prototype.setBaseSwapRoutingConfig,
    );
    const interaction = createInteraction({
      guildId: "111",
      type: "base-swap",
      enable: "false",
    });

    await BotLogs.run({} as any, interaction as any, {} as any);

    expect(setBaseSwapRoutingConfig).toHaveBeenCalledWith({
      guildId: "111",
      routingMode: "DISABLED",
      channelId: null,
    });
    expect(interaction.reply).toHaveBeenCalledWith({
      ephemeral: true,
      content: "Base-swap audit-log routing saved: false.",
    });
  });

  it("saves ban-log custom routing when a channel is provided", async () => {
    const setRoutingConfigForType = vi
      .spyOn(BotLogChannelService.prototype, "setRoutingConfigForType")
      .mockResolvedValue(undefined);
    const interaction = createInteraction({
      guildId: "111",
      type: "ban-log",
      channel: {
        id: "777777777777777777",
        guildId: "111",
        type: ChannelType.GuildText,
      },
      isAdmin: true,
    });

    await BotLogs.run({} as any, interaction as any, {} as any);

    expect(setRoutingConfigForType).toHaveBeenCalledWith({
      guildId: "111",
      type: "ban-log",
      routingMode: "CUSTOM",
      channelId: "777777777777777777",
    });
    expect(interaction.reply).toHaveBeenCalledWith({
      ephemeral: true,
      content: "Ban log routing saved: custom <#777777777777777777>.",
    });
  });

  it("saves ban-log routing from enable choices", async () => {
    const setRoutingConfigForType = vi
      .spyOn(BotLogChannelService.prototype, "setRoutingConfigForType")
      .mockResolvedValue(undefined);
    const interaction = createInteraction({
      guildId: "111",
      type: "ban-log",
      enable: "bot-log channel",
    });

    await BotLogs.run({} as any, interaction as any, {} as any);

    expect(setRoutingConfigForType).toHaveBeenCalledWith({
      guildId: "111",
      type: "ban-log",
      routingMode: "BOT_LOG",
      channelId: null,
    });
    expect(interaction.reply).toHaveBeenCalledWith({
      ephemeral: true,
      content: "Ban log routing saved: bot-log channel.",
    });
  });

  it("rejects clan-log routing for ban-log", async () => {
    const setRoutingConfigForType = vi.mocked(
      BotLogChannelService.prototype.setRoutingConfigForType,
    );
    const interaction = createInteraction({
      guildId: "111",
      type: "ban-log",
      enable: "clan-log channel",
    });

    await BotLogs.run({} as any, interaction as any, {} as any);

    expect(setRoutingConfigForType).not.toHaveBeenCalled();
    expect(interaction.reply).toHaveBeenCalledWith({
      ephemeral: true,
      content: "Invalid ban-log routing mode. Use bot-log channel, custom, or false.",
    });
  });

  it("saves ban-join-alert routing from enable choices", async () => {
    const setRoutingConfigForType = vi
      .spyOn(BotLogChannelService.prototype, "setRoutingConfigForType")
      .mockResolvedValue(undefined);
    const interaction = createInteraction({
      guildId: "111",
      type: "ban-join-alert",
      enable: "clan-lead channel",
    });

    await BotLogs.run({} as any, interaction as any, {} as any);

    expect(setRoutingConfigForType).toHaveBeenCalledWith({
      guildId: "111",
      type: "ban-join-alert",
      routingMode: "CLAN_LEAD",
      channelId: null,
    });
    expect(interaction.reply).toHaveBeenCalledWith({
      ephemeral: true,
      content: "Ban join alert routing saved: clan-lead channel.",
    });
  });

  it("saves ban-join-alert custom routing when a channel is provided", async () => {
    const setRoutingConfigForType = vi
      .spyOn(BotLogChannelService.prototype, "setRoutingConfigForType")
      .mockResolvedValue(undefined);
    const interaction = createInteraction({
      guildId: "111",
      type: "ban-join-alert",
      channel: {
        id: "888888888888888888",
        guildId: "111",
        type: ChannelType.GuildAnnouncement,
      },
      isAdmin: true,
    });

    await BotLogs.run({} as any, interaction as any, {} as any);

    expect(setRoutingConfigForType).toHaveBeenCalledWith({
      guildId: "111",
      type: "ban-join-alert",
      routingMode: "CUSTOM",
      channelId: "888888888888888888",
    });
    expect(interaction.reply).toHaveBeenCalledWith({
      ephemeral: true,
      content: "Ban join alert routing saved: custom <#888888888888888888>.",
    });
  });

  it.each([
    ["clan-log channel", "CLAN_LOG", "clan-log channel"],
    ["clan-lead channel", "CLAN_LEAD", "clan-lead channel"],
    ["clan-chat channel", "CLAN_CHAT", "clan-chat channel"],
    ["bot-log channel", "BOT_LOG", "bot-log channel"],
    ["false", "DISABLED", "disabled"],
  ] as const)("saves clan-goals %s routing", async (enable, routingMode, label) => {
    const setRoutingConfigForType = vi
      .spyOn(BotLogChannelService.prototype, "setRoutingConfigForType")
      .mockResolvedValue(undefined);
    const interaction = createInteraction({
      guildId: "111",
      type: "clan-goals",
      enable,
    });

    await BotLogs.run({} as any, interaction as any, {} as any);

    expect(setRoutingConfigForType).toHaveBeenCalledWith({
      guildId: "111",
      type: "clan-goals",
      routingMode,
      channelId: null,
    });
    expect(interaction.reply).toHaveBeenCalledWith({
      ephemeral: true,
      content: `Clan goals routing saved: ${label}.`,
    });
  });

  it("rejects clan-chat for unsupported routed types and base-swap", async () => {
    const setRoutingConfigForType = vi.mocked(
      BotLogChannelService.prototype.setRoutingConfigForType,
    );
    const setBaseSwapRoutingConfig = vi.mocked(
      BotLogChannelService.prototype.setBaseSwapRoutingConfig,
    );

    const banLog = createInteraction({ type: "ban-log", enable: "clan-chat channel" });
    await BotLogs.run({} as any, banLog as any, {} as any);
    expect(setRoutingConfigForType).not.toHaveBeenCalled();
    expect(banLog.reply).toHaveBeenCalledWith(expect.objectContaining({
      content: "Invalid ban-log routing mode. Use bot-log channel, custom, or false.",
    }));

    const baseSwap = createInteraction({ type: "base-swap", enable: "clan-chat channel" });
    await BotLogs.run({} as any, baseSwap as any, {} as any);
    expect(setBaseSwapRoutingConfig).not.toHaveBeenCalled();
    expect(baseSwap.reply).toHaveBeenCalledWith(expect.objectContaining({
      content: "Invalid base-swap routing mode.",
    }));
  });

  it("saves clan-goals custom routing when a channel is provided", async () => {
    const setRoutingConfigForType = vi
      .spyOn(BotLogChannelService.prototype, "setRoutingConfigForType")
      .mockResolvedValue(undefined);
    const interaction = createInteraction({
      guildId: "111",
      type: "clan-goals",
      enable: "custom",
      channel: {
        id: "999999999999999999",
        guildId: "111",
        type: ChannelType.GuildText,
      },
    });

    await BotLogs.run({} as any, interaction as any, {} as any);

    expect(setRoutingConfigForType).toHaveBeenCalledWith({
      guildId: "111",
      type: "clan-goals",
      routingMode: "CUSTOM",
      channelId: "999999999999999999",
    });
    expect(interaction.reply).toHaveBeenCalledWith({
      ephemeral: true,
      content: "Clan goals routing saved: custom <#999999999999999999>.",
    });
  });

  it("rejects clan-goals custom routing without a channel", async () => {
    const setRoutingConfigForType = vi.mocked(
      BotLogChannelService.prototype.setRoutingConfigForType,
    );
    const interaction = createInteraction({
      type: "clan-goals",
      enable: "custom",
    });

    await BotLogs.run({} as any, interaction as any, {} as any);

    expect(setRoutingConfigForType).not.toHaveBeenCalled();
    expect(interaction.reply).toHaveBeenCalledWith({
      ephemeral: true,
      content: "`enable:custom` requires `channel`.",
    });
  });

  it("configures an FB-020 route independently and exposes its default inspection", async () => {
    const setRoutingConfigForType = vi
      .spyOn(BotLogChannelService.prototype, "setRoutingConfigForType")
      .mockResolvedValue(undefined);
    const configured = createInteraction({
      guildId: "111",
      type: "mail-posted",
      enable: "custom",
      channel: {
        id: "999999999999999999",
        guildId: "111",
        type: ChannelType.GuildText,
      },
    });
    await BotLogs.run({} as any, configured as any, {} as any);
    expect(setRoutingConfigForType).toHaveBeenCalledWith({
      guildId: "111",
      type: "mail-posted",
      routingMode: "CUSTOM",
      channelId: "999999999999999999",
    });

    vi.mocked(BotLogChannelService.prototype.getRoutingConfigForType).mockResolvedValue({
      routingMode: "CLAN_LEAD",
      channelId: null,
      legacy: false,
      configured: false,
    });
    const inspect = createInteraction({ guildId: "111", type: "mail-confirmed" });
    await BotLogs.run({} as any, inspect as any, {} as any);
    expect(inspect.reply).toHaveBeenCalledWith({
      ephemeral: true,
      content: "Mail confirmed routing defaults to clan-lead channel.",
    });
  });

  it.each([
    ["clan-log channel", "CLAN_LOG", "FWA Police mirror routing saved: clan-log channel."],
    ["clan-lead channel", "CLAN_LEAD", "FWA Police mirror routing saved: clan-lead channel."],
    ["bot-log channel", "BOT_LOG", "FWA Police mirror routing saved: bot-log channel."],
    ["false", "DISABLED", "FWA Police mirror routing saved: disabled."],
  ])("saves fwa-police-mirror enable:%s", async (enable, mode, content) => {
    const set = vi
      .spyOn(BotLogChannelService.prototype, "setRoutingConfigForType")
      .mockResolvedValue(undefined);
    const interaction = createInteraction({ guildId: "111", type: "fwa-police-mirror", enable });
    await BotLogs.run({} as any, interaction as any, {} as any);
    expect(set).toHaveBeenCalledWith({
      guildId: "111",
      type: "fwa-police-mirror",
      routingMode: mode,
      channelId: null,
    });
    expect(interaction.reply).toHaveBeenCalledWith({ ephemeral: true, content });
  });

  it("saves fwa-police-mirror custom routing and validates channel boundaries", async () => {
    const set = vi
      .spyOn(BotLogChannelService.prototype, "setRoutingConfigForType")
      .mockResolvedValue(undefined);
    const ok = createInteraction({
      guildId: "111",
      type: "fwa-police-mirror",
      enable: "custom",
      channel: { id: "999999999999999999", guildId: "111", type: ChannelType.GuildText },
    });
    await BotLogs.run({} as any, ok as any, {} as any);
    expect(set).toHaveBeenCalledWith({
      guildId: "111",
      type: "fwa-police-mirror",
      routingMode: "CUSTOM",
      channelId: "999999999999999999",
    });
    expect(ok.reply).toHaveBeenCalledWith({
      ephemeral: true,
      content: "FWA Police mirror routing saved: custom <#999999999999999999>.",
    });

    set.mockClear();
    const foreign = createInteraction({
      guildId: "111",
      type: "fwa-police-mirror",
      enable: "custom",
      channel: { id: "999999999999999999", guildId: "222", type: ChannelType.GuildText },
    });
    await BotLogs.run({} as any, foreign as any, {} as any);
    const voice = createInteraction({
      guildId: "111",
      type: "fwa-police-mirror",
      enable: "custom",
      channel: { id: "999999999999999999", guildId: "111", type: ChannelType.GuildVoice },
    });
    await BotLogs.run({} as any, voice as any, {} as any);
    const missing = createInteraction({ guildId: "111", type: "fwa-police-mirror", enable: "custom" });
    await BotLogs.run({} as any, missing as any, {} as any);
    const withChannelNonCustom = createInteraction({
      guildId: "111",
      type: "fwa-police-mirror",
      enable: "bot-log channel",
      channel: { id: "999999999999999999", guildId: "111", type: ChannelType.GuildText },
    });
    await BotLogs.run({} as any, withChannelNonCustom as any, {} as any);
    expect(set).not.toHaveBeenCalled();
    expect(foreign.reply).toHaveBeenCalledWith({ ephemeral: true, content: "Selected channel must belong to this server." });
    expect(voice.reply).toHaveBeenCalledWith({
      ephemeral: true,
      content: "Selected channel must be a server text, announcement, or thread channel.",
    });
    expect(missing.reply).toHaveBeenCalledWith({ ephemeral: true, content: "`enable:custom` requires `channel`." });
    expect(withChannelNonCustom.reply).toHaveBeenCalledWith({
      ephemeral: true,
      content: "`channel` is only valid with `type:fwa-police-mirror enable:custom`.",
    });
  });

  it("rejects clan-chat and non-admin fwa-police-mirror changes without persisting", async () => {
    const set = vi
      .spyOn(BotLogChannelService.prototype, "setRoutingConfigForType")
      .mockResolvedValue(undefined);
    const chat = createInteraction({ type: "fwa-police-mirror", enable: "clan-chat channel" });
    await BotLogs.run({} as any, chat as any, {} as any);
    expect(chat.reply).toHaveBeenCalledWith({
      ephemeral: true,
      content:
        "Invalid fwa-police-mirror routing mode. Use clan-log channel, clan-lead channel, bot-log channel, custom, or false.",
    });
    const nonAdmin = createInteraction({ type: "fwa-police-mirror", enable: "false", isAdmin: false });
    await BotLogs.run({} as any, nonAdmin as any, {} as any);
    expect(nonAdmin.reply).toHaveBeenCalledWith({
      ephemeral: true,
      content: "You do not have permission to use /bot-logs.",
    });
    expect(set).not.toHaveBeenCalled();
  });

  it("inspects fwa-police-mirror as disabled by default and reflects configured routing", async () => {
    const get = vi.mocked(BotLogChannelService.prototype.getRoutingConfigForType);
    get.mockResolvedValue({ routingMode: "DISABLED", channelId: null, legacy: false, configured: false });
    const unset = createInteraction({ type: "fwa-police-mirror" });
    await BotLogs.run({} as any, unset as any, {} as any);
    expect(unset.reply).toHaveBeenCalledWith({
      ephemeral: true,
      content: "FWA Police mirror routing is disabled.",
    });
    get.mockResolvedValue({ routingMode: "CLAN_LEAD", channelId: null, legacy: false, configured: true });
    const lead = createInteraction({ type: "fwa-police-mirror" });
    await BotLogs.run({} as any, lead as any, {} as any);
    expect(lead.reply).toHaveBeenCalledWith({
      ephemeral: true,
      content: "Current fwa police mirror routing: clan-lead channel.",
    });
  });

  it("does not accept a channel argument with clan-chat routing", async () => {
    const setRoutingConfigForType = vi.mocked(
      BotLogChannelService.prototype.setRoutingConfigForType,
    );
    const interaction = createInteraction({
      type: "clan-goals",
      enable: "clan-chat channel",
      channel: {
        id: "999999999999999999",
        guildId: "100",
        type: ChannelType.GuildText,
      },
    });

    await BotLogs.run({} as any, interaction as any, {} as any);

    expect(setRoutingConfigForType).not.toHaveBeenCalled();
    expect(interaction.reply).toHaveBeenCalledWith({
      ephemeral: true,
      content: "`channel` is only valid with `type:clan-goals enable:custom`.",
    });
  });

  it("inspects and lists clan-chat routing without resolving a channel id", async () => {
    vi.mocked(BotLogChannelService.prototype.getRoutingConfigForType).mockResolvedValue({
      routingMode: "CLAN_CHAT",
      channelId: null,
      legacy: false,
      configured: true,
    });
    const inspect = createInteraction({ type: "clan-goals" });
    await BotLogs.run({} as any, inspect as any, {} as any);
    expect(inspect.reply).toHaveBeenCalledWith({
      ephemeral: true,
      content: "Current clan goals routing: clan-chat channel.",
    });

    const summary = createInteraction();
    await BotLogs.run({} as any, summary as any, {} as any);
    expect(summary.reply).toHaveBeenCalledWith(expect.objectContaining({
      content: expect.stringContaining("Clan goals: clan-chat channel"),
    }));
  });

  it("shows clan-goals disabled by default when inspected", async () => {
    const interaction = createInteraction({ type: "clan-goals" });

    await BotLogs.run({} as any, interaction as any, {} as any);

    expect(interaction.reply).toHaveBeenCalledWith({
      ephemeral: true,
      content: "Clan goals routing is disabled.",
    });
  });

  it("shows the default ban-join-alert routing when inspected with no args", async () => {
    vi.mocked(BotLogChannelService.prototype.getRoutingConfigForType).mockResolvedValue({
      routingMode: "CLAN_LEAD",
      channelId: null,
      legacy: false,
      configured: false,
    });
    const interaction = createInteraction({
      type: "ban-join-alert",
    });

    await BotLogs.run({} as any, interaction as any, {} as any);

    expect(interaction.reply).toHaveBeenCalledWith({
      ephemeral: true,
      content: "Ban join alert routing defaults to clan-lead channel.",
    });
  });

  it("shows disabled ban-log routing when inspected with no args", async () => {
    vi.mocked(BotLogChannelService.prototype.getRoutingConfigForType).mockResolvedValue({
      routingMode: "DISABLED",
      channelId: null,
      legacy: false,
      configured: false,
    });
    const interaction = createInteraction({
      type: "ban-log",
    });

    await BotLogs.run({} as any, interaction as any, {} as any);

    expect(interaction.reply).toHaveBeenCalledWith({
      ephemeral: true,
      content: "Ban log routing is disabled.",
    });
  });

  it("saves custom base-swap audit routing only when a channel is provided", async () => {
    const setBaseSwapRoutingConfig = vi.mocked(
      BotLogChannelService.prototype.setBaseSwapRoutingConfig,
    );
    const interaction = createInteraction({
      guildId: "111",
      type: "base-swap",
      enable: "custom",
      channel: {
        id: "555555555555555555",
        guildId: "111",
        type: ChannelType.GuildText,
      },
    });

    await BotLogs.run({} as any, interaction as any, {} as any);

    expect(setBaseSwapRoutingConfig).toHaveBeenCalledWith({
      guildId: "111",
      routingMode: "CUSTOM",
      channelId: "555555555555555555",
    });
    expect(interaction.reply).toHaveBeenCalledWith({
      ephemeral: true,
      content: "Base-swap audit-log routing saved: custom <#555555555555555555>.",
    });
  });

  it("rejects custom base-swap audit routing without a channel", async () => {
    const setBaseSwapRoutingConfig = vi.mocked(
      BotLogChannelService.prototype.setBaseSwapRoutingConfig,
    );
    const interaction = createInteraction({
      type: "base-swap",
      enable: "custom",
    });

    await BotLogs.run({} as any, interaction as any, {} as any);

    expect(setBaseSwapRoutingConfig).not.toHaveBeenCalled();
    expect(interaction.reply).toHaveBeenCalledWith({
      ephemeral: true,
      content: "`enable:custom` requires `channel`.",
    });
  });

  it("rejects base-swap custom channel unless enable is custom", async () => {
    const setBaseSwapRoutingConfig = vi.mocked(
      BotLogChannelService.prototype.setBaseSwapRoutingConfig,
    );
    const interaction = createInteraction({
      type: "base-swap",
      enable: "bot-log channel",
      channel: {
        id: "555555555555555555",
        guildId: "100",
        type: ChannelType.GuildText,
      },
    });

    await BotLogs.run({} as any, interaction as any, {} as any);

    expect(setBaseSwapRoutingConfig).not.toHaveBeenCalled();
    expect(interaction.reply).toHaveBeenCalledWith({
      ephemeral: true,
      content: "`channel` is only valid with `type:base-swap enable:custom`.",
    });
  });

  it("rejects enable outside type:base-swap", async () => {
    const setBaseSwapRoutingConfig = vi.mocked(
      BotLogChannelService.prototype.setBaseSwapRoutingConfig,
    );
    const interaction = createInteraction({
      type: "maintenance",
      enable: "false",
    });

    await BotLogs.run({} as any, interaction as any, {} as any);

    expect(setBaseSwapRoutingConfig).not.toHaveBeenCalled();
    expect(interaction.reply).toHaveBeenCalledWith({
      ephemeral: true,
        content:
          "`enable` is only supported with `type:base-swap`, `type:ban-log`, `type:ban-join-alert`, `type:clan-goals`, `type:sync-retrospective`, `type:sync-retrospective-clan`, `type:bases-checked`, `type:mail-posted`, `type:mail-confirmed`, or `type:fwa-police-mirror`.",
    });
  });

  it("saves maintenance typed channel when type is provided", async () => {
    const setChannelIdForType = vi
      .spyOn(BotLogChannelService.prototype, "setChannelIdForType")
      .mockResolvedValue(undefined);
    const interaction = createInteraction({
      guildId: "111",
      type: "maintenance",
      channel: {
        id: "333333333333333333",
        guildId: "111",
        type: ChannelType.GuildText,
      },
      isAdmin: true,
    });

    await BotLogs.run({} as any, interaction as any, {} as any);

    expect(setChannelIdForType).toHaveBeenCalledWith(
      "111",
      "maintenance",
      "333333333333333333",
    );
    expect(interaction.reply).toHaveBeenCalledWith({
      ephemeral: true,
      content: "Maintenance bot-log channel saved: <#333333333333333333>.",
    });
  });

  it("saves sync typed channel with the preferred channel option", async () => {
    const setChannelIdForType = vi
      .spyOn(BotLogChannelService.prototype, "setChannelIdForType")
      .mockResolvedValue(undefined);
    const deleteLegacy = vi.mocked(SettingsService.prototype.delete);
    const interaction = createInteraction({
      guildId: "111",
      type: "sync",
      channel: {
        id: "444444444444444444",
        guildId: "111",
        type: ChannelType.GuildText,
      },
      isAdmin: true,
    });

    await BotLogs.run({} as any, interaction as any, {} as any);

    expect(setChannelIdForType).toHaveBeenCalledWith(
      "111",
      "sync",
      "444444444444444444",
    );
    expect(deleteLegacy).toHaveBeenCalledWith("guild_sync_post_channel:111");
    expect(interaction.reply).toHaveBeenCalledWith({
      ephemeral: true,
      content: "Sync bot-log channel saved: <#444444444444444444>.",
    });
  });

  it("saves checklist typed channel with the channel option", async () => {
    const setChannelIdForType = vi
      .spyOn(BotLogChannelService.prototype, "setChannelIdForType")
      .mockResolvedValue(undefined);
    const interaction = createInteraction({
      guildId: "111",
      type: "checklist",
      channel: {
        id: "555555555555555555",
        guildId: "111",
        type: ChannelType.GuildAnnouncement,
      },
      isAdmin: true,
    });

    await BotLogs.run({} as any, interaction as any, {} as any);

    expect(setChannelIdForType).toHaveBeenCalledWith(
      "111",
      "checklist",
      "555555555555555555",
    );
    expect(interaction.reply).toHaveBeenCalledWith({
      ephemeral: true,
      content: "Checklist bot-log channel saved: <#555555555555555555>.",
    });
  });

  it("shows all configured bot-log channels when no args are provided", async () => {
    vi.spyOn(BotLogChannelService.prototype, "getChannelId").mockResolvedValue(
      "333333333333333333",
    );
    vi.mocked(BotLogChannelService.prototype.getBaseSwapRoutingConfig).mockResolvedValue({
      routingMode: "CUSTOM",
      channelId: "222222222222222222",
      legacy: false,
    });
    vi.mocked(BotLogChannelService.prototype.getChannelIdForType).mockImplementation(
      async (_guildId, type) => {
        if (type === "maintenance") return "444444444444444444";
        if (type === "sync") return "555555555555555555";
        if (type === "checklist") return "666666666666666666";
        return null;
      },
    );
    const interaction = createInteraction({
      fetchChannel: { id: "fetched-channel" },
    });

    await BotLogs.run({} as any, interaction as any, {} as any);

    expect(interaction.reply).toHaveBeenCalledWith({
      ephemeral: true,
      content: [
        "Bot-log configurations",
        "Generic: <#333333333333333333>",
        "Base-swap: custom <#222222222222222222>",
        "Maintenance: <#444444444444444444>",
        "Sync: <#555555555555555555>",
        "Checklist: <#666666666666666666>",
        "Layout alerts: Not configured",
        "Prefix commands: Not configured",
        "Ban log: Disabled",
        "Ban join alert: Default clan-lead channel",
        "Clan goals: Disabled",
        "Sync retrospective: Disabled",
        "Per-clan sync retrospective: Disabled",
        "Bases checked: Disabled",
        "Mail posted: Disabled",
        "Mail confirmed: Disabled",
        "FWA Police mirror: Disabled",
      ].join("\n"),
    });
  });

  it("returns the configured base-swap channel mention when no update args are provided", async () => {
    vi.mocked(BotLogChannelService.prototype.getBaseSwapRoutingConfig).mockResolvedValue({
      routingMode: "CUSTOM",
      channelId: "333333333333333333",
      legacy: false,
    });
    const interaction = createInteraction({
      type: "base-swap",
      cacheChannelId: "333333333333333333",
    });

    await BotLogs.run({} as any, interaction as any, {} as any);

    expect(interaction.reply).toHaveBeenCalledWith({
      ephemeral: true,
      content: "Current base-swap audit-log routing: custom <#333333333333333333>.",
    });
  });

  it("returns non-custom base-swap audit routing when configured", async () => {
    vi.mocked(BotLogChannelService.prototype.getBaseSwapRoutingConfig).mockResolvedValue({
      routingMode: "CLAN_LOG",
      channelId: null,
      legacy: false,
    });
    const interaction = createInteraction({
      type: "base-swap",
    });

    await BotLogs.run({} as any, interaction as any, {} as any);

    expect(interaction.reply).toHaveBeenCalledWith({
      ephemeral: true,
      content: "Current base-swap audit-log routing: clan-log channel.",
    });
  });

  it("returns the configured maintenance channel mention when no update args are provided", async () => {
    vi.mocked(BotLogChannelService.prototype.getChannelIdForType).mockResolvedValue(
      "444444444444444444",
    );
    const interaction = createInteraction({
      type: "maintenance",
      cacheChannelId: "444444444444444444",
    });

    await BotLogs.run({} as any, interaction as any, {} as any);

    expect(interaction.reply).toHaveBeenCalledWith({
      ephemeral: true,
      content: "Current maintenance bot-log channel: <#444444444444444444>.",
    });
  });

  it("returns the configured sync channel mention when no update args are provided", async () => {
    vi.mocked(BotLogChannelService.prototype.getChannelIdForType).mockResolvedValue(
      "444444444444444444",
    );
    const interaction = createInteraction({
      type: "sync",
      cacheChannelId: "444444444444444444",
    });

    await BotLogs.run({} as any, interaction as any, {} as any);

    expect(interaction.reply).toHaveBeenCalledWith({
      ephemeral: true,
      content: "Current sync bot-log channel: <#444444444444444444>.",
    });
  });

  it("returns the configured checklist channel mention when no update args are provided", async () => {
    vi.mocked(BotLogChannelService.prototype.getChannelIdForType).mockResolvedValue(
      "555555555555555555",
    );
    const interaction = createInteraction({
      type: "checklist",
      cacheChannelId: "555555555555555555",
    });

    await BotLogs.run({} as any, interaction as any, {} as any);

    expect(interaction.reply).toHaveBeenCalledWith({
      ephemeral: true,
      content: "Current checklist bot-log channel: <#555555555555555555>.",
    });
  });

  it("sets and inspects the typed layout-alerts destination without generic fallback", async () => {
    const setChannelIdForType = vi.spyOn(
      BotLogChannelService.prototype,
      "setChannelIdForType",
    ).mockResolvedValue(undefined);
    const setChannelId = vi.spyOn(
      BotLogChannelService.prototype,
      "setChannelId",
    ).mockResolvedValue(undefined);
    const configured = createInteraction({
      guildId: "100",
      type: "layout-alerts",
      channel: { id: "777777777777777777", guildId: "100", type: ChannelType.GuildText },
    });

    await BotLogs.run({} as any, configured as any, {} as any);

    expect(setChannelIdForType).toHaveBeenCalledWith(
      "100",
      "layout-alerts",
      "777777777777777777",
    );
    expect(configured.reply).toHaveBeenCalledWith(expect.objectContaining({
      content: "Layout alerts bot-log channel saved: <#777777777777777777>.",
    }));

    vi.mocked(BotLogChannelService.prototype.getChannelIdForType).mockResolvedValue(
      "777777777777777777",
    );
    const inspect = createInteraction({ type: "layout-alerts", cacheChannelId: "777777777777777777" });
    await BotLogs.run({} as any, inspect as any, {} as any);
    expect(inspect.reply).toHaveBeenCalledWith(expect.objectContaining({
      content: "Current layout alerts bot-log channel: <#777777777777777777>.",
    }));
    expect(setChannelId).not.toHaveBeenCalled();
  });

  it("sets and inspects the typed prefix-commands destination without generic fallback", async () => {
    const setChannelIdForType = vi.spyOn(
      BotLogChannelService.prototype,
      "setChannelIdForType",
    ).mockResolvedValue(undefined);
    const setChannelId = vi.spyOn(
      BotLogChannelService.prototype,
      "setChannelId",
    ).mockResolvedValue(undefined);
    const configured = createInteraction({
      guildId: "100",
      type: "prefix-commands",
      channel: { id: "777777777777777777", guildId: "100", type: ChannelType.GuildText },
    });

    await BotLogs.run({} as any, configured as any, {} as any);

    expect(setChannelIdForType).toHaveBeenCalledWith("100", "prefix-commands", "777777777777777777");
    expect(configured.reply).toHaveBeenCalledWith(expect.objectContaining({
      content: "Prefix commands bot-log channel saved: <#777777777777777777>.",
    }));

    vi.mocked(BotLogChannelService.prototype.getChannelIdForType).mockResolvedValue("777777777777777777");
    const inspect = createInteraction({ type: "prefix-commands", cacheChannelId: "777777777777777777" });
    await BotLogs.run({} as any, inspect as any, {} as any);
    expect(inspect.reply).toHaveBeenCalledWith(expect.objectContaining({
      content: "Current prefix commands bot-log channel: <#777777777777777777>.",
    }));
    expect(setChannelId).not.toHaveBeenCalled();
  });

  it("shows unset bot-log rows when no args are provided", async () => {
    const interaction = createInteraction();

    await BotLogs.run({} as any, interaction as any, {} as any);

    expect(interaction.reply).toHaveBeenCalledWith({
      ephemeral: true,
      content: [
        "Bot-log configurations",
        "Generic: Not configured",
        "Base-swap: Default",
        "Maintenance: Not configured",
        "Sync: Not configured",
        "Checklist: Not configured",
        "Layout alerts: Not configured",
        "Prefix commands: Not configured",
        "Ban log: Disabled",
        "Ban join alert: Default clan-lead channel",
        "Clan goals: Disabled",
        "Sync retrospective: Disabled",
        "Per-clan sync retrospective: Disabled",
        "Bases checked: Disabled",
        "Mail posted: Disabled",
        "Mail confirmed: Disabled",
        "FWA Police mirror: Disabled",
      ].join("\n"),
    });
  });

  it("shows non-custom base-swap routing in the no-arg summary", async () => {
    vi.mocked(BotLogChannelService.prototype.getBaseSwapRoutingConfig).mockResolvedValue({
      routingMode: "CLAN_LOG",
      channelId: null,
      legacy: false,
    });
    const interaction = createInteraction();

    await BotLogs.run({} as any, interaction as any, {} as any);

    expect(interaction.reply).toHaveBeenCalledWith({
      ephemeral: true,
      content: [
        "Bot-log configurations",
        "Generic: Not configured",
        "Base-swap: clan-log channel",
        "Maintenance: Not configured",
        "Sync: Not configured",
        "Checklist: Not configured",
        "Layout alerts: Not configured",
        "Prefix commands: Not configured",
        "Ban log: Disabled",
        "Ban join alert: Default clan-lead channel",
        "Clan goals: Disabled",
        "Sync retrospective: Disabled",
        "Per-clan sync retrospective: Disabled",
        "Bases checked: Disabled",
        "Mail posted: Disabled",
        "Mail confirmed: Disabled",
        "FWA Police mirror: Disabled",
      ].join("\n"),
    });
  });

  it("shows inaccessible bot-log rows without clearing config", async () => {
    const clearChannelId = vi
      .spyOn(BotLogChannelService.prototype, "clearChannelId")
      .mockResolvedValue(undefined);
    const clearChannelIdForType = vi
      .spyOn(BotLogChannelService.prototype, "clearChannelIdForType")
      .mockResolvedValue(undefined);
    vi.spyOn(BotLogChannelService.prototype, "getChannelId").mockResolvedValue(
      "333333333333333333",
    );
    vi.mocked(BotLogChannelService.prototype.getBaseSwapRoutingConfig).mockResolvedValue({
      routingMode: "CUSTOM",
      channelId: "222222222222222222",
      legacy: false,
    });
    vi.mocked(BotLogChannelService.prototype.getChannelIdForType).mockImplementation(
      async (_guildId, type) => {
        if (type === "maintenance") return "444444444444444444";
        if (type === "sync") return "555555555555555555";
        if (type === "checklist") return "666666666666666666";
        return null;
      },
    );
    const interaction = createInteraction({
      fetchError: { code: 50013 },
    });

    await BotLogs.run({} as any, interaction as any, {} as any);

    expect(clearChannelId).not.toHaveBeenCalled();
    expect(clearChannelIdForType).not.toHaveBeenCalled();
    expect(interaction.reply).toHaveBeenCalledWith({
      ephemeral: true,
      content: [
        "Bot-log configurations",
        "Generic: Inaccessible <#333333333333333333>",
        "Base-swap: Inaccessible custom <#222222222222222222>",
        "Maintenance: Inaccessible <#444444444444444444>",
        "Sync: Inaccessible <#555555555555555555>",
        "Checklist: Inaccessible <#666666666666666666>",
        "Layout alerts: Not configured",
        "Prefix commands: Not configured",
        "Ban log: Disabled",
        "Ban join alert: Default clan-lead channel",
        "Clan goals: Disabled",
        "Sync retrospective: Disabled",
        "Per-clan sync retrospective: Disabled",
        "Bases checked: Disabled",
        "Mail posted: Disabled",
        "Mail confirmed: Disabled",
        "FWA Police mirror: Disabled",
      ].join("\n"),
    });
  });

  it("clears only the stale typed setting in the no-arg summary", async () => {
    const clearChannelIdForType = vi
      .spyOn(BotLogChannelService.prototype, "clearChannelIdForType")
      .mockResolvedValue(undefined);
    vi.spyOn(BotLogChannelService.prototype, "getChannelId").mockResolvedValue(null);
    vi.mocked(BotLogChannelService.prototype.getBaseSwapRoutingConfig).mockResolvedValue(null);
    vi.mocked(BotLogChannelService.prototype.getChannelIdForType).mockImplementation(
      async (_guildId, type) => {
        if (type === "maintenance") return "444444444444444444";
        return null;
      },
    );
    const interaction = createInteraction({
      fetchChannel: null,
    });

    await BotLogs.run({} as any, interaction as any, {} as any);

    expect(clearChannelIdForType).toHaveBeenCalledWith("100", "maintenance");
    expect(clearChannelIdForType).not.toHaveBeenCalledWith("100", "sync");
    expect(clearChannelIdForType).not.toHaveBeenCalledWith("100", "checklist");
    expect(clearChannelIdForType).not.toHaveBeenCalledWith("100", "base-swap");
    expect(interaction.reply).toHaveBeenCalledWith({
      ephemeral: true,
      content: [
        "Bot-log configurations",
        "Generic: Not configured",
        "Base-swap: Default",
        "Maintenance: Stale <#444444444444444444> (cleared)",
        "Sync: Not configured",
        "Checklist: Not configured",
        "Layout alerts: Not configured",
        "Prefix commands: Not configured",
        "Ban log: Disabled",
        "Ban join alert: Default clan-lead channel",
        "Clan goals: Disabled\n" +
        "Sync retrospective: Disabled\n" +
        "Per-clan sync retrospective: Disabled\n" +
        "Bases checked: Disabled\n" +
        "Mail posted: Disabled\n" +
        "Mail confirmed: Disabled\n" +
        "FWA Police mirror: Disabled",
      ].join("\n"),
    });
  });

  it("returns no-config message when no base-swap channel is configured", async () => {
    vi.mocked(BotLogChannelService.prototype.getBaseSwapRoutingConfig).mockResolvedValue(null);
    const interaction = createInteraction({
      type: "base-swap",
    });

    await BotLogs.run({} as any, interaction as any, {} as any);

    expect(interaction.reply).toHaveBeenCalledWith({
      ephemeral: true,
      content:
        "Base-swap audit-log routing is using the default: typed base-swap bot-log channel if configured, otherwise generic bot-log channel.",
    });
  });

  it("returns no-config message when no maintenance channel is configured", async () => {
    vi.mocked(BotLogChannelService.prototype.getChannelIdForType).mockResolvedValue(null);
    const interaction = createInteraction({
      type: "maintenance",
    });

    await BotLogs.run({} as any, interaction as any, {} as any);

    expect(interaction.reply).toHaveBeenCalledWith({
      ephemeral: true,
      content: "No maintenance bot-log channel is configured yet.",
    });
  });

  it("returns no-config message when no sync channel is configured", async () => {
    vi.mocked(BotLogChannelService.prototype.getChannelIdForType).mockResolvedValue(null);
    const interaction = createInteraction({
      type: "sync",
    });

    await BotLogs.run({} as any, interaction as any, {} as any);

    expect(interaction.reply).toHaveBeenCalledWith({
      ephemeral: true,
      content: "No sync bot-log channel is configured yet.",
    });
  });

  it("returns no-config message when no checklist channel is configured", async () => {
    vi.mocked(BotLogChannelService.prototype.getChannelIdForType).mockResolvedValue(null);
    const interaction = createInteraction({
      type: "checklist",
    });

    await BotLogs.run({} as any, interaction as any, {} as any);

    expect(interaction.reply).toHaveBeenCalledWith({
      ephemeral: true,
      content: "No checklist bot-log channel is configured yet.",
    });
  });

  it("clears stale config when saved channel no longer exists", async () => {
    vi.spyOn(BotLogChannelService.prototype, "getChannelId").mockResolvedValue(
      "444444444444444444"
    );
    const clearChannelId = vi
      .spyOn(BotLogChannelService.prototype, "clearChannelId")
      .mockResolvedValue(undefined);
    const interaction = createInteraction({
      fetchChannel: null,
    });

    await BotLogs.run({} as any, interaction as any, {} as any);

    expect(clearChannelId).toHaveBeenCalledWith("100");
    expect(interaction.reply).toHaveBeenCalledWith({
      ephemeral: true,
      content:
        "Bot-log configurations\n" +
        "Generic: Stale <#444444444444444444> (cleared)\n" +
        "Base-swap: Default\n" +
        "Maintenance: Not configured\n" +
        "Sync: Not configured\n" +
        "Checklist: Not configured\n" +
        "Layout alerts: Not configured\n" +
        "Prefix commands: Not configured\n" +
        "Ban log: Disabled\n" +
        "Ban join alert: Default clan-lead channel\n" +
        "Clan goals: Disabled\n" +
        "Sync retrospective: Disabled\n" +
        "Per-clan sync retrospective: Disabled\n" +
        "Bases checked: Disabled\n" +
        "Mail posted: Disabled\n" +
        "Mail confirmed: Disabled\n" +
        "FWA Police mirror: Disabled",
    });
  });

  it("clears stale base-swap config when saved channel no longer exists", async () => {
    vi.mocked(BotLogChannelService.prototype.getBaseSwapRoutingConfig).mockResolvedValue({
      routingMode: "CUSTOM",
      channelId: "444444444444444444",
      legacy: false,
    });
    const clearChannelIdForType = vi
      .spyOn(BotLogChannelService.prototype, "clearChannelIdForType")
      .mockResolvedValue(undefined);
    const clearBaseSwapRoutingConfig = vi
      .spyOn(BotLogChannelService.prototype, "clearBaseSwapRoutingConfig")
      .mockResolvedValue(undefined);
    const interaction = createInteraction({
      type: "base-swap",
      fetchChannel: null,
    });

    await BotLogs.run({} as any, interaction as any, {} as any);

    expect(clearBaseSwapRoutingConfig).toHaveBeenCalledWith("100");
    expect(clearChannelIdForType).toHaveBeenCalledWith("100", "base-swap");
    expect(interaction.reply).toHaveBeenCalledWith({
      ephemeral: true,
      content:
        "Configured base-swap audit-log channel <#444444444444444444> no longer exists. " +
        "Set a new one with `/bot-logs type:base-swap enable:custom channel:<channel>`.",
    });
  });

  it("clears stale maintenance config when saved channel no longer exists", async () => {
    vi.mocked(BotLogChannelService.prototype.getChannelIdForType).mockResolvedValue(
      "444444444444444444",
    );
    const clearChannelIdForType = vi
      .spyOn(BotLogChannelService.prototype, "clearChannelIdForType")
      .mockResolvedValue(undefined);
    const interaction = createInteraction({
      type: "maintenance",
      fetchChannel: null,
    });

    await BotLogs.run({} as any, interaction as any, {} as any);

    expect(clearChannelIdForType).toHaveBeenCalledWith("100", "maintenance");
    expect(interaction.reply).toHaveBeenCalledWith({
      ephemeral: true,
      content:
        "Configured maintenance bot-log channel <#444444444444444444> no longer exists. " +
        "I cleared the saved setting. Set a new one with `/bot-logs type:maintenance channel:<channel>`.",
    });
  });

  it("clears stale sync config without touching other typed settings", async () => {
    vi.mocked(BotLogChannelService.prototype.getChannelIdForType).mockResolvedValue(
      "444444444444444444",
    );
    const clearChannelIdForType = vi
      .spyOn(BotLogChannelService.prototype, "clearChannelIdForType")
      .mockResolvedValue(undefined);
    const interaction = createInteraction({
      type: "sync",
      fetchChannel: null,
    });

    await BotLogs.run({} as any, interaction as any, {} as any);

    expect(clearChannelIdForType).toHaveBeenCalledWith("100", "sync");
    expect(clearChannelIdForType).not.toHaveBeenCalledWith("100", "maintenance");
    expect(clearChannelIdForType).not.toHaveBeenCalledWith("100", "base-swap");
    expect(clearChannelIdForType).not.toHaveBeenCalledWith("100", "checklist");
    expect(interaction.reply).toHaveBeenCalledWith({
      ephemeral: true,
      content:
        "Configured sync bot-log channel <#444444444444444444> no longer exists. " +
        "I cleared the saved setting. Set a new one with `/bot-logs type:sync channel:<channel>`.",
    });
  });

  it("clears stale checklist config without touching other typed settings", async () => {
    vi.mocked(BotLogChannelService.prototype.getChannelIdForType).mockResolvedValue(
      "555555555555555555",
    );
    const clearChannelIdForType = vi
      .spyOn(BotLogChannelService.prototype, "clearChannelIdForType")
      .mockResolvedValue(undefined);
    const interaction = createInteraction({
      type: "checklist",
      fetchChannel: null,
    });

    await BotLogs.run({} as any, interaction as any, {} as any);

    expect(clearChannelIdForType).toHaveBeenCalledWith("100", "checklist");
    expect(clearChannelIdForType).not.toHaveBeenCalledWith("100", "maintenance");
    expect(clearChannelIdForType).not.toHaveBeenCalledWith("100", "sync");
    expect(clearChannelIdForType).not.toHaveBeenCalledWith("100", "base-swap");
    expect(interaction.reply).toHaveBeenCalledWith({
      ephemeral: true,
      content:
        "Configured checklist bot-log channel <#555555555555555555> no longer exists. " +
        "I cleared the saved setting. Set a new one with `/bot-logs type:checklist channel:<channel>`.",
    });
  });

  it("reports inaccessible configured channels without crashing", async () => {
    vi.spyOn(BotLogChannelService.prototype, "getChannelId").mockResolvedValue(
      "555555555555555555"
    );
    const clearChannelId = vi
      .spyOn(BotLogChannelService.prototype, "clearChannelId")
      .mockResolvedValue(undefined);
    const interaction = createInteraction({
      fetchError: { code: 50013 },
    });

    await BotLogs.run({} as any, interaction as any, {} as any);

    expect(clearChannelId).not.toHaveBeenCalled();
    expect(interaction.reply).toHaveBeenCalledWith({
      ephemeral: true,
      content:
        "Bot-log configurations\n" +
        "Generic: Inaccessible <#555555555555555555>\n" +
        "Base-swap: Default\n" +
        "Maintenance: Not configured\n" +
        "Sync: Not configured\n" +
        "Checklist: Not configured\n" +
        "Layout alerts: Not configured\n" +
        "Prefix commands: Not configured\n" +
        "Ban log: Disabled\n" +
        "Ban join alert: Default clan-lead channel\n" +
        "Clan goals: Disabled\n" +
        "Sync retrospective: Disabled\n" +
        "Per-clan sync retrospective: Disabled\n" +
        "Bases checked: Disabled\n" +
        "Mail posted: Disabled\n" +
        "Mail confirmed: Disabled\n" +
        "FWA Police mirror: Disabled",
    });
  });

  it("reports inaccessible configured base-swap channels without crashing", async () => {
    vi.mocked(BotLogChannelService.prototype.getBaseSwapRoutingConfig).mockResolvedValue({
      routingMode: "CUSTOM",
      channelId: "555555555555555555",
      legacy: false,
    });
    const clearChannelIdForType = vi
      .spyOn(BotLogChannelService.prototype, "clearChannelIdForType")
      .mockResolvedValue(undefined);
    const interaction = createInteraction({
      type: "base-swap",
      fetchError: { code: 50013 },
    });

    await BotLogs.run({} as any, interaction as any, {} as any);

    expect(clearChannelIdForType).not.toHaveBeenCalled();
    expect(interaction.reply).toHaveBeenCalledWith({
      ephemeral: true,
      content:
        "Configured base-swap audit-log channel <#555555555555555555> is no longer accessible. " +
        "Set a new one with `/bot-logs type:base-swap enable:custom channel:<channel>`.",
    });
  });

  it("reports inaccessible configured maintenance channels without crashing", async () => {
    vi.mocked(BotLogChannelService.prototype.getChannelIdForType).mockResolvedValue(
      "555555555555555555",
    );
    const clearChannelIdForType = vi
      .spyOn(BotLogChannelService.prototype, "clearChannelIdForType")
      .mockResolvedValue(undefined);
    const interaction = createInteraction({
      type: "maintenance",
      fetchError: { code: 50013 },
    });

    await BotLogs.run({} as any, interaction as any, {} as any);

    expect(clearChannelIdForType).not.toHaveBeenCalled();
    expect(interaction.reply).toHaveBeenCalledWith({
      ephemeral: true,
      content:
        "Configured maintenance bot-log channel <#555555555555555555> is no longer accessible. " +
        "Set a new one with `/bot-logs type:maintenance channel:<channel>`.",
    });
  });

  it("reports inaccessible configured checklist channels without crashing", async () => {
    vi.mocked(BotLogChannelService.prototype.getChannelIdForType).mockResolvedValue(
      "666666666666666666",
    );
    const clearChannelIdForType = vi
      .spyOn(BotLogChannelService.prototype, "clearChannelIdForType")
      .mockResolvedValue(undefined);
    const interaction = createInteraction({
      type: "checklist",
      fetchError: { code: 50013 },
    });

    await BotLogs.run({} as any, interaction as any, {} as any);

    expect(clearChannelIdForType).not.toHaveBeenCalled();
    expect(interaction.reply).toHaveBeenCalledWith({
      ephemeral: true,
      content:
        "Configured checklist bot-log channel <#666666666666666666> is no longer accessible. " +
        "Set a new one with `/bot-logs type:checklist channel:<channel>`.",
    });
  });

  it("blocks non-admin users", async () => {
    const setChannelId = vi
      .spyOn(BotLogChannelService.prototype, "setChannelId")
      .mockResolvedValue(undefined);
    const interaction = createInteraction({
      isAdmin: false,
      channel: {
        id: "666666666666666666",
        guildId: "100",
        type: ChannelType.GuildText,
      },
    });

    await BotLogs.run({} as any, interaction as any, {} as any);

    expect(setChannelId).not.toHaveBeenCalled();
    expect(interaction.reply).toHaveBeenCalledWith({
      ephemeral: true,
      content: "You do not have permission to use /bot-logs.",
    });
  });

  it("rejects channel from another guild", async () => {
    const setChannelId = vi
      .spyOn(BotLogChannelService.prototype, "setChannelId")
      .mockResolvedValue(undefined);
    const interaction = createInteraction({
      guildId: "100",
      channel: {
        id: "777777777777777777",
        guildId: "999",
        type: ChannelType.GuildText,
      },
    });

    await BotLogs.run({} as any, interaction as any, {} as any);

    expect(setChannelId).not.toHaveBeenCalled();
    expect(interaction.reply).toHaveBeenCalledWith({
      ephemeral: true,
      content: "Selected channel must belong to this server.",
    });
  });

  it("rejects unsupported channel types for generic channel", async () => {
    const setChannelId = vi
      .spyOn(BotLogChannelService.prototype, "setChannelId")
      .mockResolvedValue(undefined);
    const interaction = createInteraction({
      channel: {
        id: "888888888888888888",
        guildId: "100",
        type: ChannelType.GuildVoice,
      },
    });

    await BotLogs.run({} as any, interaction as any, {} as any);

    expect(setChannelId).not.toHaveBeenCalled();
    expect(interaction.reply).toHaveBeenCalledWith({
      ephemeral: true,
      content: "Selected channel must be a server text or announcement channel.",
    });
  });
});
