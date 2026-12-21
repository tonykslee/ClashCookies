import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChannelType } from "discord.js";
import { Defer } from "../src/commands/Defer";
import {
  handleDeferConfigResetChannelButtonInteraction,
  isDeferConfigResetChannelButtonCustomId,
} from "../src/commands/Defer";
import { CommandPermissionService } from "../src/services/CommandPermissionService";
import { SettingsService } from "../src/services/SettingsService";

const prismaMock = vi.hoisted(() => ({
  clanNotifyConfig: {
    findMany: vi.fn(),
  },
  trackedClan: {
    findFirst: vi.fn(),
    findMany: vi.fn(),
  },
  currentWar: {
    findMany: vi.fn(),
  },
  fwaPlayerCatalog: {
    findMany: vi.fn(),
  },
  fwaFeedSyncState: {
    findFirst: vi.fn(),
  },
  fwaClanMemberCurrent: {
    findMany: vi.fn(),
  },
  weightInputDeferment: {
    findMany: vi.fn(),
    findUnique: vi.fn(),
    upsert: vi.fn(),
    updateMany: vi.fn(),
  },
  playerCurrent: {
    findMany: vi.fn(),
    updateMany: vi.fn(),
    createMany: vi.fn(),
  },
}));

vi.mock("../src/prisma", () => ({
  prisma: prismaMock,
}));

beforeEach(() => {
  prismaMock.playerCurrent.findMany.mockResolvedValue([]);
  prismaMock.playerCurrent.updateMany.mockResolvedValue({ count: 1 });
  vi.spyOn(SettingsService.prototype, "get").mockResolvedValue(null);
  vi.spyOn(SettingsService.prototype, "set").mockResolvedValue(undefined);
  vi.spyOn(SettingsService.prototype, "delete").mockResolvedValue(undefined);
  vi.spyOn(CommandPermissionService.prototype, "getFwaLeaderRoleId").mockResolvedValue(
    "123456789012345678",
  );
});

afterEach(() => {
  vi.restoreAllMocks();
});

function makeInteraction(input: {
  playerTag?: string;
  weight?: string;
  subcommand?: "add" | "list" | "config" | "remove" | "check" | "clear";
  clan?: string | null;
}) {
  return {
    guildId: "guild-1",
    channelId: "channel-1",
    deferReply: vi.fn().mockResolvedValue(undefined),
    editReply: vi.fn().mockResolvedValue(undefined),
    options: {
      getSubcommand: vi.fn().mockReturnValue(input.subcommand ?? "add"),
      getString: vi.fn((name: string) => {
        if (name === "player-tag") return input.playerTag ?? null;
        if (name === "weight") return input.weight ?? null;
        if (name === "clan") return input.clan ?? null;
        return null;
      }),
      getChannel: vi.fn().mockReturnValue(null),
      getRole: vi.fn().mockReturnValue(null),
      getBoolean: vi.fn().mockReturnValue(null),
    },
  };
}

function makeConfigInteraction(input: {
  channelId?: string | null;
  roleId?: string | null;
  enablePing?: boolean | null;
  enabled?: boolean | null;
}) {
  return {
    guildId: "guild-1",
    channelId: "channel-1",
    user: { id: "user-1" },
    deferReply: vi.fn().mockResolvedValue(undefined),
    editReply: vi.fn().mockResolvedValue(undefined),
    options: {
      getSubcommand: vi.fn().mockReturnValue("config"),
      getString: vi.fn().mockReturnValue(null),
      getChannel: vi.fn((name: string) => {
        if (name !== "channel") return null;
        if (!input.channelId) return null;
        return {
          id: input.channelId,
          guildId: "guild-1",
          type: ChannelType.GuildText,
        };
      }),
      getRole: vi.fn((name: string) => {
        if (name !== "ping_role") return null;
        if (!input.roleId) return null;
        return {
          id: input.roleId,
          guildId: "guild-1",
        };
      }),
      getBoolean: vi.fn((name: string) => {
        if (name === "enable_ping") return input.enablePing ?? null;
        if (name === "enable") return input.enabled ?? null;
        return null;
      }),
    },
  };
}

describe("/defer add", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prismaMock.clanNotifyConfig.findMany.mockResolvedValue([]);
    prismaMock.trackedClan.findFirst.mockResolvedValue({
      tag: "#PQL0289",
    });
    prismaMock.trackedClan.findMany.mockResolvedValue([
      {
        tag: "#PQL0289",
      },
    ]);
    prismaMock.currentWar.findMany.mockResolvedValue([]);
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([]);
    prismaMock.weightInputDeferment.findMany.mockResolvedValue([]);
    prismaMock.weightInputDeferment.findUnique.mockResolvedValue(null);
    prismaMock.weightInputDeferment.upsert.mockResolvedValue({
      id: "defer-1",
      guildId: "guild-1",
      clanTag: "#PQL0289",
      scopeKey: "guild:guild-1|clan:PQL0289",
      playerTag: "#PYLQ0289",
      deferredWeight: 145000,
      createdAt: new Date("2026-04-01T00:00:00.000Z"),
      status: "open",
    });
    prismaMock.playerCurrent.updateMany.mockResolvedValue({ count: 1 });
  });

  it("writes the deferment and upserts the fetched player profile weight", async () => {
    const interaction = makeInteraction({
      playerTag: "#pylq0289",
      weight: "145k",
    });
    const cocService = {
      getPlayerRaw: vi.fn().mockResolvedValue({
        tag: "#PYLQ0289",
        name: "Live Player",
        townHallLevel: 16,
        clan: {
          tag: "#PQL0289",
          name: "Alpha Clan",
        },
      }),
    };

    await Defer.run({} as any, interaction as any, cocService as any);

    expect(cocService.getPlayerRaw).toHaveBeenCalledWith("#PYLQ0289");
    expect(prismaMock.playerCurrent.updateMany).toHaveBeenCalledTimes(1);
    expect(prismaMock.weightInputDeferment.upsert).toHaveBeenCalledTimes(1);
    expect(
      prismaMock.playerCurrent.updateMany.mock.invocationCallOrder[0],
    ).toBeLessThan(prismaMock.weightInputDeferment.upsert.mock.invocationCallOrder[0]);
    expect(prismaMock.weightInputDeferment.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({
          playerTag: "#PYLQ0289",
          deferredWeight: 145000,
        }),
      }),
    );
    expect(prismaMock.playerCurrent.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ playerTag: "#PYLQ0289" }),
        data: expect.objectContaining({
          playerName: "Live Player",
          townHall: 16,
          currentClanTag: "#PQL0289",
          currentClanName: "Alpha Clan",
        }),
      }),
    );
    expect(interaction.editReply).toHaveBeenCalledWith(
      "created: #PYLQ0289 queued at 145000 in #PQL0289.",
    );
  });

  it.each([
    ["short", "#PYL"],
    ["long", "#" + "P".repeat(16)],
  ])("rejects an alphabet-only %s player tag before lookup or writes", async (_length, playerTag) => {
    const interaction = makeInteraction({ playerTag, weight: "145000" });
    const cocService = { getPlayerRaw: vi.fn() };

    await Defer.run({} as any, interaction as any, cocService as any);

    expect(interaction.editReply).toHaveBeenCalledWith(
      "not_found: invalid player tag. Use Clash tags with characters `PYLQGRJCUV0289`.",
    );
    expect(cocService.getPlayerRaw).not.toHaveBeenCalled();
    expect(prismaMock.clanNotifyConfig.findMany).not.toHaveBeenCalled();
    expect(prismaMock.trackedClan.findMany).not.toHaveBeenCalled();
    expect(prismaMock.currentWar.findMany).not.toHaveBeenCalled();
    expect(prismaMock.playerCurrent.updateMany).not.toHaveBeenCalled();
    expect(prismaMock.weightInputDeferment.upsert).not.toHaveBeenCalled();
  });

  it("updates the same deferment row on a second add instead of creating a duplicate", async () => {
    const firstInteraction = makeInteraction({
      playerTag: "#pylq0289",
      weight: "145k",
    });
    const secondInteraction = makeInteraction({
      playerTag: "#pylq0289",
      weight: "150k",
    });
    const cocService = {
      getPlayerRaw: vi.fn().mockResolvedValue({
        tag: "#PYLQ0289",
        name: "Live Player",
        townHallLevel: 16,
        clan: {
          tag: "#PQL0289",
          name: "Alpha Clan",
        },
      }),
    };
    prismaMock.weightInputDeferment.findUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        id: "defer-1",
        guildId: "guild-1",
        clanTag: "#PQL0289",
        scopeKey: "guild:guild-1|clan:PQL0289",
        playerTag: "#PYLQ0289",
        deferredWeight: 145000,
        createdAt: new Date("2026-04-01T00:00:00.000Z"),
        status: "open",
      });
    prismaMock.weightInputDeferment.upsert
      .mockResolvedValueOnce({
        id: "defer-1",
        guildId: "guild-1",
        clanTag: "#PQL0289",
        scopeKey: "guild:guild-1|clan:PQL0289",
        playerTag: "#PYLQ0289",
        deferredWeight: 145000,
        createdAt: new Date("2026-04-01T00:00:00.000Z"),
        status: "open",
      })
      .mockResolvedValueOnce({
        id: "defer-1",
        guildId: "guild-1",
        clanTag: "#PQL0289",
        scopeKey: "guild:guild-1|clan:PQL0289",
        playerTag: "#PYLQ0289",
        deferredWeight: 150000,
        createdAt: new Date("2026-04-01T00:00:00.000Z"),
        status: "open",
      });

    await Defer.run({} as any, firstInteraction as any, cocService as any);
    await Defer.run({} as any, secondInteraction as any, cocService as any);

    expect(cocService.getPlayerRaw).toHaveBeenCalledTimes(2);
    expect(prismaMock.weightInputDeferment.findUnique).toHaveBeenCalledTimes(2);
    expect(prismaMock.weightInputDeferment.upsert).toHaveBeenCalledTimes(2);
    expect(firstInteraction.editReply).toHaveBeenCalledWith(
      "created: #PYLQ0289 queued at 145000 in #PQL0289.",
    );
    expect(secondInteraction.editReply).toHaveBeenCalledWith(
      "updated: #PYLQ0289 queued at 150000 in #PQL0289.",
    );
  });

  it("uses one canonical add key for O/o, case, hash, and surrounding-space variants", async () => {
    const canonicalInteraction = makeInteraction({ playerTag: "#Y0UQQGYP2", weight: "145k" });
    const variantInteraction = makeInteraction({ playerTag: " yoUqqgyp2 ", weight: "150k" });
    const cocService = {
      getPlayerRaw: vi.fn().mockResolvedValue({
        tag: "#Y0UQQGYP2",
        name: "Live Player",
        townHallLevel: 16,
        clan: { tag: "#PQL0289", name: "Alpha Clan" },
      }),
    };
    prismaMock.weightInputDeferment.findUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        id: "defer-1",
        guildId: "guild-1",
        clanTag: "#PQL0289",
        scopeKey: "guild:guild-1|clan:PQL0289",
        playerTag: "#Y0UQQGYP2",
        deferredWeight: 145000,
        createdAt: new Date("2026-04-01T00:00:00.000Z"),
        status: "open",
      });

    await Defer.run({} as any, canonicalInteraction as any, cocService as any);
    await Defer.run({} as any, variantInteraction as any, cocService as any);

    expect(cocService.getPlayerRaw.mock.calls).toEqual([["#Y0UQQGYP2"], ["#Y0UQQGYP2"]]);
    expect(prismaMock.weightInputDeferment.findUnique.mock.calls.map((call) => call[0].where.scopeKey_playerTag)).toEqual([
      { scopeKey: "guild:guild-1|clan:PQL0289", playerTag: "#Y0UQQGYP2" },
      { scopeKey: "guild:guild-1|clan:PQL0289", playerTag: "#Y0UQQGYP2" },
    ]);
    expect(prismaMock.weightInputDeferment.upsert.mock.calls.map((call) => call[0].where.scopeKey_playerTag.playerTag)).toEqual([
      "#Y0UQQGYP2",
      "#Y0UQQGYP2",
    ]);
    expect(variantInteraction.editReply).toHaveBeenCalledWith(
      "updated: #Y0UQQGYP2 queued at 150000 in #PQL0289.",
    );
  });

  it("normalizes O/o on remove and continues rejecting comma-separated tags", async () => {
    const removeInteraction = makeInteraction({ subcommand: "remove", playerTag: " #yoUQQGYP2 " });
    prismaMock.weightInputDeferment.updateMany.mockResolvedValue({ count: 1 });

    await Defer.run({} as any, removeInteraction as any, {} as any);

    expect(prismaMock.weightInputDeferment.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ playerTag: "#Y0UQQGYP2", status: "open" }),
    }));

    vi.clearAllMocks();
    const invalidInteraction = makeInteraction({ subcommand: "add", playerTag: "#Y0UQQGYP2,#PYLQ0289", weight: "145k" });
    const cocService = { getPlayerRaw: vi.fn() };
    await Defer.run({} as any, invalidInteraction as any, cocService as any);
    expect(cocService.getPlayerRaw).not.toHaveBeenCalled();
    expect(prismaMock.weightInputDeferment.upsert).not.toHaveBeenCalled();
    expect(invalidInteraction.editReply).toHaveBeenCalledWith(
      "not_found: invalid player tag. Use Clash tags with characters `PYLQGRJCUV0289`.",
    );
  });

  it("returns not_found when the player profile cannot be fetched", async () => {
    const interaction = makeInteraction({
      playerTag: "#220PUR9JG",
      weight: "145k",
    });
    const cocService = {
      getPlayerRaw: vi.fn().mockResolvedValue(null),
    };

    await Defer.run({} as any, interaction as any, cocService as any);

    expect(cocService.getPlayerRaw).toHaveBeenCalledWith("#220PUR9JG");
    expect(prismaMock.weightInputDeferment.upsert).not.toHaveBeenCalled();
    expect(prismaMock.playerCurrent.updateMany).not.toHaveBeenCalled();
    expect(interaction.editReply).toHaveBeenCalledWith(
      "not_found: player profile for #220PUR9JG could not be resolved.",
    );
  });

  it("returns a lookup failure message when getPlayerRaw throws", async () => {
    const interaction = makeInteraction({
      playerTag: "#220PUR9JG",
      weight: "145k",
    });
    const cocService = {
      getPlayerRaw: vi.fn().mockRejectedValue(new Error("cooc timeout")),
    };

    await Defer.run({} as any, interaction as any, cocService as any);

    expect(cocService.getPlayerRaw).toHaveBeenCalledWith("#220PUR9JG");
    expect(prismaMock.weightInputDeferment.upsert).not.toHaveBeenCalled();
    expect(prismaMock.playerCurrent.updateMany).not.toHaveBeenCalled();
    expect(interaction.editReply).toHaveBeenCalledWith(
      "failed: player profile lookup failed for #220PUR9JG. Check bot logs.",
    );
  });

  it("does not write the deferment row when playerCurrent upsert fails", async () => {
    const interaction = makeInteraction({
      playerTag: "#220PUR9JG",
      weight: "145k",
    });
    const cocService = {
      getPlayerRaw: vi.fn().mockResolvedValue({
        tag: "#220PUR9JG",
        name: "Live Player",
        townHallLevel: 16,
        clan: {
          tag: "#PQL0289",
          name: "Alpha Clan",
        },
      }),
    };
    prismaMock.playerCurrent.updateMany.mockRejectedValueOnce(
      new Error("player_current_failed"),
    );

    await Defer.run({} as any, interaction as any, cocService as any);

    expect(cocService.getPlayerRaw).toHaveBeenCalledWith("#220PUR9JG");
    expect(prismaMock.playerCurrent.updateMany).toHaveBeenCalledTimes(1);
    expect(prismaMock.weightInputDeferment.upsert).not.toHaveBeenCalled();
    expect(interaction.editReply).toHaveBeenCalledWith(
      "failed: unable to save deferment for #220PUR9JG. Check bot logs.",
    );
  });

  it("does not write the deferment row when the deferment insert fails", async () => {
    const interaction = makeInteraction({
      playerTag: "#220PUR9JG",
      weight: "145k",
    });
    const cocService = {
      getPlayerRaw: vi.fn().mockResolvedValue({
        tag: "#220PUR9JG",
        name: "Live Player",
        townHallLevel: 16,
        clan: {
          tag: "#PQL0289",
          name: "Alpha Clan",
        },
      }),
    };
    prismaMock.weightInputDeferment.upsert.mockRejectedValueOnce(
      new Error("deferment_failed"),
    );

    await Defer.run({} as any, interaction as any, cocService as any);

    expect(cocService.getPlayerRaw).toHaveBeenCalledWith("#220PUR9JG");
    expect(prismaMock.playerCurrent.updateMany).toHaveBeenCalledTimes(1);
    expect(prismaMock.weightInputDeferment.upsert).toHaveBeenCalledTimes(1);
    expect(interaction.editReply).toHaveBeenCalledWith(
      "failed: unable to save deferment for #220PUR9JG. Check bot logs.",
    );
  });

  it("lists clan-filtered deferments using current clan membership and guild-scoped rows", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-02T12:00:00.000Z"));
    try {
      prismaMock.trackedClan.findFirst.mockResolvedValue({
        tag: "#AAA111",
      });
      prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([
        {
          clanTag: "#AAA111",
          playerTag: "#PYLQ0289",
        },
        {
          clanTag: "#AAA111",
          playerTag: "#QGRJ2222",
        },
      ]);
      prismaMock.weightInputDeferment.findMany.mockResolvedValue([
        {
          id: "row-1",
          guildId: "guild-1",
          clanTag: "#AAA111",
          scopeKey: "guild:guild-1|clan:AAA111",
          playerTag: "#PYLQ0289",
          deferredWeight: 145000,
          createdAt: new Date("2026-04-02T11:00:00.000Z"),
          status: "open",
        },
        {
          id: "row-2",
          guildId: "guild-1",
          clanTag: null,
          scopeKey: "guild:guild-1",
          playerTag: "#QGRJ2222",
          deferredWeight: 150000,
          createdAt: new Date("2026-04-02T10:00:00.000Z"),
          status: "open",
        },
        {
          id: "row-3",
          guildId: "guild-1",
          clanTag: "#AAA111",
          scopeKey: "guild:guild-1|clan:AAA111",
          playerTag: "#ZZZZ9999",
          deferredWeight: 155000,
          createdAt: new Date("2026-04-03T00:00:00.000Z"),
          status: "open",
        },
      ]);

      const interaction = makeInteraction({
        subcommand: "list",
        clan: "#AAA111",
      });

      await Defer.run({} as any, interaction as any, {} as any);

      expect(interaction.editReply).toHaveBeenCalledWith(
        [
          "open_deferments: 2 in #AAA111",
          "- #PYLQ0289 | weight 145000 | age 0d 1h | scope clan",
          "- #QGRJ2222 | weight 150000 | age 0d 2h | scope guild",
        ].join("\n"),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("checks clan-filtered deferments and reports resolved vs still-open counts", async () => {
    const syncedAt = new Date();
    prismaMock.fwaPlayerCatalog.findMany.mockResolvedValue([
      { playerTag: "#PYLQ0289", latestKnownWeight: 145000, lastSyncedAt: syncedAt },
      { playerTag: "#QGRJ2222", latestKnownWeight: null, lastSyncedAt: syncedAt },
    ]);
    prismaMock.trackedClan.findFirst.mockResolvedValue({
      tag: "#AAA111",
    });
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([
      {
        clanTag: "#AAA111",
        playerTag: "#PYLQ0289",
        weight: 145000,
        sourceSyncedAt: syncedAt,
      },
      {
        clanTag: "#AAA111",
        playerTag: "#QGRJ2222",
        weight: null,
        sourceSyncedAt: syncedAt,
      },
    ]);
    prismaMock.weightInputDeferment.findMany.mockResolvedValue([
      {
        id: "row-1",
        guildId: "guild-1",
        clanTag: "#AAA111",
        scopeKey: "guild:guild-1|clan:AAA111",
        playerTag: "#PYLQ0289",
        deferredWeight: 145000,
        createdAt: new Date("2026-04-02T10:00:00.000Z"),
        status: "open",
      },
      {
        id: "row-2",
        guildId: "guild-1",
        clanTag: null,
        scopeKey: "guild:guild-1",
        playerTag: "#PYLQ0289",
        deferredWeight: 145000,
        createdAt: new Date("2026-04-02T09:00:00.000Z"),
        status: "open",
      },
      {
        id: "row-3",
        guildId: "guild-1",
        clanTag: "#AAA111",
        scopeKey: "guild:guild-1|clan:AAA111",
        playerTag: "#QGRJ2222",
        deferredWeight: 145000,
        createdAt: new Date("2026-04-02T08:00:00.000Z"),
        status: "open",
      },
    ]);
    prismaMock.weightInputDeferment.updateMany.mockResolvedValue({ count: 1 });

    const interaction = makeInteraction({
      subcommand: "check",
      clan: "#AAA111",
    });

    await Defer.run({} as any, interaction as any, {} as any);

    expect(interaction.editReply).toHaveBeenCalledWith(
      [
        "checked_deferments: 2 in #AAA111",
        "resolved_deferments: 1",
        "still_open_weight_not_confirmed_current: 1",
      ].join("\n"),
    );
  });

  it("stores defer routing overrides and renders a reset button", async () => {
    const settingsStore = new Map<string, string>();
    vi.mocked(SettingsService.prototype.get).mockImplementation(async (key: string) => {
      return settingsStore.get(key) ?? null;
    });
    vi.mocked(SettingsService.prototype.set).mockImplementation(async (key: string, value: string) => {
      settingsStore.set(key, value);
    });
    vi.mocked(SettingsService.prototype.delete).mockImplementation(async (key: string) => {
      settingsStore.delete(key);
    });

    const interaction = makeConfigInteraction({
      channelId: "123456789012345679",
      roleId: "234567890123456789",
      enablePing: false,
      enabled: false,
    });

    await Defer.run({} as any, interaction as any, {} as any);

    expect(SettingsService.prototype.set).toHaveBeenCalledWith(
      expect.stringContaining("defer_config_channel:guild-1"),
      "123456789012345679",
    );
    expect(SettingsService.prototype.set).toHaveBeenCalledWith(
      expect.stringContaining("defer_config_ping_role:guild-1"),
      "234567890123456789",
    );
    expect(SettingsService.prototype.set).toHaveBeenCalledWith(
      expect.stringContaining("defer_config_enable_ping:guild-1"),
      "false",
    );
    expect(SettingsService.prototype.set).toHaveBeenCalledWith(
      expect.stringContaining("defer_config_enable:guild-1"),
      "false",
    );

    const response = interaction.editReply.mock.calls[0]?.[0];
    const responseEmbed = response?.embeds?.[0];
    expect(
      responseEmbed?.toJSON?.().title ?? responseEmbed?.title ?? responseEmbed?.data?.title,
    ).toBe("Defer Routing Config");
    expect(JSON.stringify(response?.components ?? [])).toContain(
      "defer-config:reset-channel:guild-1:user-1",
    );
  });

  it("reset-channel button clears only the channel override", async () => {
    const interaction = {
      customId: "defer-config:reset-channel:guild-1:user-1",
      guildId: "guild-1",
      user: { id: "user-1" },
      inGuild: () => true,
      reply: vi.fn().mockResolvedValue(undefined),
      update: vi.fn().mockResolvedValue(undefined),
    } as any;

    await handleDeferConfigResetChannelButtonInteraction(interaction);

    expect(isDeferConfigResetChannelButtonCustomId(interaction.customId)).toBe(true);
    expect(SettingsService.prototype.delete).toHaveBeenCalledWith(
      expect.stringContaining("defer_config_channel:guild-1"),
    );
    expect(interaction.update).toHaveBeenCalledTimes(1);
  });
});

describe("/defer remove", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prismaMock.clanNotifyConfig.findMany.mockResolvedValue([]);
    prismaMock.trackedClan.findMany.mockResolvedValue([]);
    prismaMock.currentWar.findMany.mockResolvedValue([]);
  });

  it("rejects malformed tags that are not eligible for legacy cleanup", async () => {
    const playerTag = "#PYL!";
    const interaction = makeInteraction({ playerTag, subcommand: "remove" });

    await Defer.run({} as any, interaction as any, {} as any);

    expect(interaction.editReply).toHaveBeenCalledWith(
      "not_found: invalid player tag. Use Clash tags with characters `PYLQGRJCUV0289`.",
    );
    expect(prismaMock.clanNotifyConfig.findMany).not.toHaveBeenCalled();
    expect(prismaMock.trackedClan.findMany).not.toHaveBeenCalled();
    expect(prismaMock.currentWar.findMany).not.toHaveBeenCalled();
    expect(prismaMock.weightInputDeferment.updateMany).not.toHaveBeenCalled();
  });

  it("removes a valid tag from the currently resolved scope", async () => {
    prismaMock.trackedClan.findMany.mockResolvedValue([{ tag: "#PQL0289" }]);
    prismaMock.weightInputDeferment.updateMany.mockResolvedValue({ count: 1 });
    const interaction = makeInteraction({ playerTag: "#PYLQ0289", subcommand: "remove" });

    await Defer.run({} as any, interaction as any, {} as any);

    expect(prismaMock.weightInputDeferment.updateMany).toHaveBeenCalledWith({
      where: { scopeKey: "guild:guild-1|clan:PQL0289", playerTag: "#PYLQ0289", status: "open" },
      data: expect.objectContaining({ status: "resolved" }),
    });
    expect(interaction.editReply).toHaveBeenCalledWith(
      "removed: #PYLQ0289 resolved in #PQL0289.",
    );
  });

  it("cleans an old canonical tag only from this guild's exact guild-wide legacy key", async () => {
    prismaMock.trackedClan.findMany.mockResolvedValue([{ tag: "#PQL0289" }]);
    prismaMock.weightInputDeferment.updateMany.mockResolvedValue({ count: 1 });
    const interaction = makeInteraction({ playerTag: " #pyl ", subcommand: "remove" });

    await Defer.run({} as any, interaction as any, {} as any);

    expect(prismaMock.weightInputDeferment.updateMany).toHaveBeenCalledWith({
      where: { scopeKey: "guild:guild-1", guildId: "guild-1", playerTag: "#PYL", status: "open" },
      data: expect.objectContaining({ status: "resolved" }),
    });
    expect(prismaMock.weightInputDeferment.updateMany).toHaveBeenCalledTimes(1);
    expect(prismaMock.playerCurrent.findMany).not.toHaveBeenCalled();
    expect(interaction.editReply).toHaveBeenCalledWith(
      "removed: #PYL resolved in #PQL0289.",
    );
  });
});
