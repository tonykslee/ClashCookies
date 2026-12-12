import { describe, expect, it, vi } from "vitest";
import {
  BotLogChannelService,
} from "../src/services/BotLogChannelService";

function createSettingsStub() {
  const storage = new Map<string, string>();
  return {
    storage,
    settings: {
      get: async (key: string) => storage.get(key) ?? null,
      set: async (key: string, value: string) => {
        storage.set(key, value);
      },
      delete: async (key: string) => {
        storage.delete(key);
      },
    },
  };
}

describe("BotLogChannelService typed routing", () => {
  it("supports only alliance-level sync-retrospective routing and preserves enabledAt", async () => {
    const stub = createSettingsStub();
    const service = new BotLogChannelService(stub.settings as any);
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-15T12:00:00.000Z"));
    try {
      await expect(service.getRoutingConfigForType("guild-1", "sync-retrospective")).resolves.toMatchObject({
        routingMode: "DISABLED",
        configured: false,
      });
      await expect(service.setRoutingConfigForType({
        guildId: "guild-1", type: "sync-retrospective", routingMode: "CLAN_LOG",
      })).rejects.toThrow("INVALID_ROUTED_BOT_LOG_ROUTING");
      await expect(service.setRoutingConfigForType({
        guildId: "guild-1", type: "sync-retrospective", routingMode: "CLAN_LEAD",
      })).rejects.toThrow("INVALID_ROUTED_BOT_LOG_ROUTING");

      await service.setRoutingConfigForType({
        guildId: "guild-1", type: "sync-retrospective", routingMode: "CUSTOM", channelId: "111111111111111111",
      });
      const firstEnabledAt = await service.getSyncRetrospectiveEnabledAt("guild-1");
      expect(firstEnabledAt).toEqual(new Date("2026-08-15T12:00:00.000Z"));

      vi.setSystemTime(new Date("2026-08-15T13:00:00.000Z"));
      await service.setRoutingConfigForType({
        guildId: "guild-1", type: "sync-retrospective", routingMode: "BOT_LOG",
      });
      await service.setRoutingConfigForType({
        guildId: "guild-1", type: "sync-retrospective", routingMode: "CUSTOM", channelId: "222222222222222222",
      });
      expect(await service.getSyncRetrospectiveEnabledAt("guild-1")).toEqual(firstEnabledAt);

      await service.setRoutingConfigForType({
        guildId: "guild-1", type: "sync-retrospective", routingMode: "DISABLED",
      });
      expect(await service.getSyncRetrospectiveEnabledAt("guild-1")).toBeNull();

      vi.setSystemTime(new Date("2026-08-15T14:00:00.000Z"));
      await service.setRoutingConfigForType({
        guildId: "guild-1", type: "sync-retrospective", routingMode: "BOT_LOG",
      });
      expect(await service.getSyncRetrospectiveEnabledAt("guild-1")).toEqual(new Date("2026-08-15T14:00:00.000Z"));
    } finally {
      vi.useRealTimers();
    }
  });

  it("repairs enabledAt after a partial enabled-route write", async () => {
    const stub = createSettingsStub();
    const originalSet = stub.settings.set;
    let failEnabledAtWrite = true;
    vi.spyOn(stub.settings, "set").mockImplementation(async (key, value) => {
      if (failEnabledAtWrite && key.includes("sync_retrospective_enabled_at")) {
        throw new Error("enabledAt write failed");
      }
      await originalSet(key, value);
    });
    const service = new BotLogChannelService(stub.settings as any);
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-08-15T12:00:00.000Z"));
      await expect(service.setRoutingConfigForType({
        guildId: "guild-1", type: "sync-retrospective", routingMode: "CUSTOM", channelId: "111111111111111111",
      })).rejects.toThrow("enabledAt write failed");
      expect(await service.getRoutingConfigForType("guild-1", "sync-retrospective"))
        .toMatchObject({ configured: true, routingMode: "CUSTOM" });
      expect(await service.getSyncRetrospectiveEnabledAt("guild-1")).toBeNull();

      failEnabledAtWrite = false;
      vi.setSystemTime(new Date("2026-08-15T13:00:00.000Z"));
      await service.setRoutingConfigForType({
        guildId: "guild-1", type: "sync-retrospective", routingMode: "CUSTOM", channelId: "111111111111111111",
      });
      const repairedAt = await service.getSyncRetrospectiveEnabledAt("guild-1");
      expect(repairedAt).toEqual(new Date("2026-08-15T13:00:00.000Z"));

      vi.setSystemTime(new Date("2026-08-15T14:00:00.000Z"));
      await service.setRoutingConfigForType({
        guildId: "guild-1", type: "sync-retrospective", routingMode: "BOT_LOG",
      });
      expect(await service.getSyncRetrospectiveEnabledAt("guild-1")).toEqual(repairedAt);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the generic and base-swap channel settings separate", async () => {
    const stub = createSettingsStub();
    const service = new BotLogChannelService(stub.settings as any);

    await service.setChannelId("guild-1", "111111111111111111");
    await service.setChannelIdForType(
      "guild-1",
      "base-swap",
      "222222222222222222",
    );
    await service.setChannelIdForType(
      "guild-1",
      "sync",
      "333333333333333333",
    );
    await service.setChannelIdForType(
      "guild-1",
      "checklist",
      "444444444444444444",
    );

    expect(stub.storage.get("bot_logs_channel:guild-1")).toBe(
      "111111111111111111",
    );
    expect(stub.storage.get("bot_logs_channel:guild-1:base-swap")).toBe(
      "222222222222222222",
    );
    expect(stub.storage.get("bot_logs_channel:guild-1:sync")).toBe(
      "333333333333333333",
    );
    expect(stub.storage.get("bot_logs_channel:guild-1:checklist")).toBe(
      "444444444444444444",
    );
    expect(await service.getChannelId("guild-1")).toBe("111111111111111111");
    expect(await service.getChannelIdForType("guild-1", "base-swap")).toBe(
      "222222222222222222",
    );
    expect(await service.getChannelIdForType("guild-1", "sync")).toBe(
      "333333333333333333",
    );
    expect(await service.getChannelIdForType("guild-1", "checklist")).toBe(
      "444444444444444444",
    );

    await service.clearChannelIdForType("guild-1", "base-swap");

    expect(stub.storage.get("bot_logs_channel:guild-1")).toBe(
      "111111111111111111",
    );
    expect(stub.storage.get("bot_logs_channel:guild-1:base-swap")).toBeUndefined();
    expect(stub.storage.get("bot_logs_channel:guild-1:sync")).toBe(
      "333333333333333333",
    );
    expect(stub.storage.get("bot_logs_channel:guild-1:checklist")).toBe(
      "444444444444444444",
    );
    expect(await service.getChannelId("guild-1")).toBe("111111111111111111");
    expect(await service.getChannelIdForType("guild-1", "base-swap")).toBeNull();
  });

  it("keeps routed ban-log settings separate from the typed bot-log channels", async () => {
    const stub = createSettingsStub();
    const service = new BotLogChannelService(stub.settings as any);

    await service.setRoutingConfigForType({
      guildId: "guild-1",
      type: "ban-log",
      routingMode: "BOT_LOG",
    });
    await service.setRoutingConfigForType({
      guildId: "guild-1",
      type: "ban-join-alert",
      routingMode: "CUSTOM",
      channelId: "555555555555555555",
    });

    expect(stub.storage.get("bot_logs_routing:guild-1:ban-log")).toBe(
      JSON.stringify({ routingMode: "BOT_LOG", channelId: null }),
    );
    expect(stub.storage.get("bot_logs_routing:guild-1:ban-join-alert")).toBe(
      JSON.stringify({ routingMode: "CUSTOM", channelId: "555555555555555555" }),
    );
    await expect(service.getRoutingConfigForType("guild-1", "ban-log")).resolves.toEqual({
      routingMode: "BOT_LOG",
      channelId: null,
      legacy: false,
      configured: true,
    });
    await expect(service.getRoutingConfigForType("guild-1", "ban-join-alert")).resolves.toEqual({
      routingMode: "CUSTOM",
      channelId: "555555555555555555",
      legacy: false,
      configured: true,
    });
  });

  it("defaults ban-log to disabled and ban-join-alert to clan-lead when unset", async () => {
    const stub = createSettingsStub();
    const service = new BotLogChannelService(stub.settings as any);

    await expect(service.getRoutingConfigForType("guild-1", "ban-log")).resolves.toEqual({
      routingMode: "DISABLED",
      channelId: null,
      legacy: false,
      configured: false,
    });
    await expect(service.getRoutingConfigForType("guild-1", "ban-join-alert")).resolves.toEqual({
      routingMode: "CLAN_LEAD",
      channelId: null,
      legacy: false,
      configured: false,
    });
    await expect(service.getRoutingConfigForType("guild-1", "clan-goals")).resolves.toEqual({
      routingMode: "DISABLED",
      channelId: null,
      legacy: false,
      configured: false,
    });
  });

  it("defaults each FB-020 route to clan-lead and keeps them independently configurable", async () => {
    const stub = createSettingsStub();
    const service = new BotLogChannelService(stub.settings as any);
    for (const type of ["bases-checked", "mail-posted", "mail-confirmed"] as const) {
      await expect(service.getRoutingConfigForType("guild-1", type)).resolves.toMatchObject({
        routingMode: "CLAN_LEAD",
        configured: false,
      });
    }

    await service.setRoutingConfigForType({
      guildId: "guild-1",
      type: "bases-checked",
      routingMode: "CLAN_LOG",
    });
    await service.setRoutingConfigForType({
      guildId: "guild-1",
      type: "mail-posted",
      routingMode: "CUSTOM",
      channelId: "777777777777777777",
    });
    await service.setRoutingConfigForType({
      guildId: "guild-1",
      type: "mail-confirmed",
      routingMode: "DISABLED",
    });

    await expect(service.getRoutingConfigForType("guild-1", "bases-checked")).resolves.toMatchObject({ routingMode: "CLAN_LOG", configured: true });
    await expect(service.getRoutingConfigForType("guild-1", "mail-posted")).resolves.toMatchObject({ routingMode: "CUSTOM", channelId: "777777777777777777", configured: true });
    await expect(service.getRoutingConfigForType("guild-1", "mail-confirmed")).resolves.toMatchObject({ routingMode: "DISABLED", configured: true });
  });

  it("persists all clan-goals routed modes in the shared routed setting", async () => {
    const stub = createSettingsStub();
    const service = new BotLogChannelService(stub.settings as any);
    const modes = [
      ["CLAN_LOG", null],
      ["CLAN_LEAD", null],
      ["CLAN_CHAT", null],
      ["BOT_LOG", null],
      ["CUSTOM", "666666666666666666"],
      ["DISABLED", null],
    ] as const;

    for (const [routingMode, channelId] of modes) {
      await service.setRoutingConfigForType({
        guildId: "guild-1",
        type: "clan-goals",
        routingMode,
        channelId,
      });
      await expect(service.getRoutingConfigForType("guild-1", "clan-goals")).resolves.toMatchObject({
        routingMode,
        channelId,
        configured: true,
      });
    }
  });

  it("allows clan-chat only for clan-goals and keeps base-swap and other routed types closed", async () => {
    const stub = createSettingsStub();
    const service = new BotLogChannelService(stub.settings as any);

    await service.setRoutingConfigForType({
      guildId: "guild-1",
      type: "clan-goals",
      routingMode: "CLAN_CHAT",
    });
    await expect(service.getRoutingConfigForType("guild-1", "clan-goals")).resolves.toEqual({
      routingMode: "CLAN_CHAT",
      channelId: null,
      legacy: false,
      configured: true,
    });

    await expect(service.setRoutingConfigForType({
      guildId: "guild-1",
      type: "ban-log",
      routingMode: "CLAN_CHAT",
    } as any)).rejects.toThrow("INVALID_ROUTED_BOT_LOG_ROUTING");
    await expect(service.setRoutingConfigForType({
      guildId: "guild-1",
      type: "ban-join-alert",
      routingMode: "CLAN_CHAT",
    } as any)).rejects.toThrow("INVALID_ROUTED_BOT_LOG_ROUTING");
    await expect(service.setRoutingConfigForType({
      guildId: "guild-1",
      type: "sync-retrospective",
      routingMode: "CLAN_CHAT",
    } as any)).rejects.toThrow("INVALID_ROUTED_BOT_LOG_ROUTING");
    await expect(service.setBaseSwapRoutingConfig({
      guildId: "guild-1",
      routingMode: "CLAN_CHAT",
    } as any)).rejects.toThrow("INVALID_BASE_SWAP_BOT_LOG_ROUTING");
  });

  it("persists base-swap routing config separately from legacy typed channels", async () => {
    const stub = createSettingsStub();
    const service = new BotLogChannelService(stub.settings as any);

    await service.setBaseSwapRoutingConfig({
      guildId: "guild-1",
      routingMode: "CLAN_LOG",
    });

    expect(stub.storage.get("bot_logs_base_swap_routing:guild-1")).toBe(
      JSON.stringify({ routingMode: "CLAN_LOG", channelId: null }),
    );
    await expect(service.getBaseSwapRoutingConfig("guild-1")).resolves.toEqual({
      routingMode: "CLAN_LOG",
      channelId: null,
      legacy: false,
    });

    await service.setBaseSwapRoutingConfig({
      guildId: "guild-1",
      routingMode: "CUSTOM",
      channelId: "333333333333333333",
    });
    await expect(service.getBaseSwapRoutingConfig("guild-1")).resolves.toEqual({
      routingMode: "CUSTOM",
      channelId: "333333333333333333",
      legacy: false,
    });

    await service.clearBaseSwapRoutingConfig("guild-1");

    expect(stub.storage.get("bot_logs_base_swap_routing:guild-1")).toBeUndefined();
    await expect(service.getBaseSwapRoutingConfig("guild-1")).resolves.toBeNull();
  });

  it("treats legacy typed base-swap channels as custom routing until explicit config exists", async () => {
    const stub = createSettingsStub();
    const service = new BotLogChannelService(stub.settings as any);

    await service.setChannelIdForType(
      "guild-1",
      "base-swap",
      "222222222222222222",
    );

    await expect(service.getBaseSwapRoutingConfig("guild-1")).resolves.toEqual({
      routingMode: "CUSTOM",
      channelId: "222222222222222222",
      legacy: true,
    });

    await service.setBaseSwapRoutingConfig({
      guildId: "guild-1",
      routingMode: "DISABLED",
    });

    await expect(service.getBaseSwapRoutingConfig("guild-1")).resolves.toEqual({
      routingMode: "DISABLED",
      channelId: null,
      legacy: false,
    });
  });

  it("defaults fwa-police-mirror to disabled and persists each supported mode independently", async () => {
    const stub = createSettingsStub();
    const service = new BotLogChannelService(stub.settings as any);
    await expect(service.getRoutingConfigForType("guild-1", "fwa-police-mirror")).resolves.toEqual({
      routingMode: "DISABLED",
      channelId: null,
      legacy: false,
      configured: false,
    });
    const modes = [
      ["CLAN_LOG", null],
      ["CLAN_LEAD", null],
      ["BOT_LOG", null],
      ["CUSTOM", "555555555555555555"],
      ["DISABLED", null],
    ] as const;
    for (const [routingMode, channelId] of modes) {
      await service.setRoutingConfigForType({
        guildId: "guild-1",
        type: "fwa-police-mirror",
        routingMode,
        channelId,
      });
      await expect(service.getRoutingConfigForType("guild-1", "fwa-police-mirror")).resolves.toEqual({
        routingMode,
        channelId,
        legacy: false,
        configured: true,
      });
    }
    await expect(service.getRoutingConfigForType("guild-2", "fwa-police-mirror")).resolves.toMatchObject({ configured: false });
    await expect(service.getRoutingConfigForType("guild-1", "mail-posted")).resolves.toMatchObject({ configured: false, routingMode: "CLAN_LEAD" });
  });

  it("rejects clan-chat and malformed custom routing for fwa-police-mirror", async () => {
    const service = new BotLogChannelService(createSettingsStub().settings as any);
    await expect(
      service.setRoutingConfigForType({ guildId: "g", type: "fwa-police-mirror", routingMode: "CLAN_CHAT" }),
    ).rejects.toThrow("INVALID_ROUTED_BOT_LOG_ROUTING");
    await expect(
      service.setRoutingConfigForType({ guildId: "g", type: "fwa-police-mirror", routingMode: "CUSTOM" }),
    ).rejects.toThrow("INVALID_ROUTED_BOT_LOG_CHANNEL");
    await expect(
      service.setRoutingConfigForType({ guildId: "g", type: "fwa-police-mirror", routingMode: "BOT_LOG", channelId: "1" }),
    ).rejects.toThrow("INVALID_ROUTED_BOT_LOG_CHANNEL");
  });
});
