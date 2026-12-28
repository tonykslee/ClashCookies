import { ApplicationIntegrationType, InteractionContextType } from "discord.js";
import { describe, expect, it, vi } from "vitest";
import { syncGlobalUserAppCommand } from "../src/services/GlobalUserAppCommandService";

const registrar = (existing: Array<{ id: string; name: string }> = []) => ({
  fetch: vi.fn().mockResolvedValue(existing),
  create: vi.fn().mockResolvedValue(undefined),
  delete: vi.fn().mockResolvedValue(undefined),
});
const logger = { info: vi.fn(), error: vi.fn() };
const config = { enabled: true };

describe("global user-app command", () => {
  it("registers for server and user installs in servers, bot DMs and private channels", async () => {
    const commands = registrar();
    await expect(syncGlobalUserAppCommand({ commands, name: "account", command: { name: "account" }, config, logger })).resolves.toBe(true);
    expect(commands.create).toHaveBeenCalledWith({
      name: "account",
      integrationTypes: [ApplicationIntegrationType.GuildInstall, ApplicationIntegrationType.UserInstall],
      contexts: [InteractionContextType.Guild, InteractionContextType.BotDM, InteractionContextType.PrivateChannel],
    });
    expect(commands.delete).not.toHaveBeenCalled();
  });

  it("removes only its own global copy when off, and does nothing with registration disabled", async () => {
    const commands = registrar([{ id: "1", name: "other" }, { id: "2", name: "account" }]);
    await syncGlobalUserAppCommand({ commands, name: "account", command: null, config, logger });
    expect(commands.delete.mock.calls).toEqual([["2"]]);
    const idle = registrar();
    await syncGlobalUserAppCommand({ commands: idle, name: "account", command: null, config: { enabled: false }, logger });
    expect(idle.fetch).not.toHaveBeenCalled();
  });

  it("logs a Discord failure without stopping startup", async () => {
    const commands = registrar();
    commands.create.mockRejectedValue(new Error("nope"));
    await expect(syncGlobalUserAppCommand({ commands, name: "account", command: { name: "account" }, config, logger })).resolves.toBe(false);
    expect(logger.error).toHaveBeenCalled();
  });
});
