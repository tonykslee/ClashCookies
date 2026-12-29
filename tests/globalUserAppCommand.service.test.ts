import { ApplicationIntegrationType, InteractionContextType } from "discord.js";
import { describe, expect, it, vi } from "vitest";
import { Commands } from "../src/Commands";
import { injectVisibilityOptionsForTest } from "../src/listeners/ready";
import { syncGlobalUserAppCommand, syncPersonalCommands } from "../src/services/GlobalUserAppCommandService";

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

describe("personal commands", () => {
  const available = Commands.map((command) => injectVisibilityOptionsForTest(command));
  const sync = (commands: ReturnType<typeof registrar>, env: Record<string, string> = {}) =>
    syncPersonalCommands({ commands, available, config, logger, env: env as never });

  it("registers only /todo and /potion calc, for personal installs only", async () => {
    const commands = registrar();
    await sync(commands, { DUSK_PERSONAL_TODO_ENABLED: "true", DUSK_PERSONAL_POTION_CALC_ENABLED: "true" });
    const sent = commands.create.mock.calls.map(([command]) => command);
    expect(sent.map((command) => command.name)).toEqual(["todo", "potion"]);
    for (const command of sent) {
      expect(command.integrationTypes).toEqual([ApplicationIntegrationType.UserInstall]);
      expect(command.contexts).toEqual([InteractionContextType.Guild, InteractionContextType.BotDM, InteractionContextType.PrivateChannel]);
    }
    expect(sent[1].options.map((option: { name: string }) => option.name)).toEqual(["calc"]);
  });

  it("leaves out any /potion subcommand other than calc", async () => {
    const commands = registrar();
    await syncPersonalCommands({
      commands, available: [{ name: "potion", options: [{ name: "calc" }, { name: "settings" }] }], config, logger,
      env: { DUSK_PERSONAL_POTION_CALC_ENABLED: "true" } as never,
    });
    expect(commands.create.mock.calls[0][0].options).toEqual([{ name: "calc" }]);
  });

  it.each([
    ["DUSK_PERSONAL_POTION_CALC_ENABLED", "potion", "2"],
    ["DUSK_PERSONAL_TODO_ENABLED", "todo", "3"],
  ])("%s alone registers only /%s and removes the other", async (setting, name, removedId) => {
    const commands = registrar([{ id: "2", name: "todo" }, { id: "3", name: "potion" }]);
    await sync(commands, { [setting]: "true" });
    expect(commands.create.mock.calls.map(([command]) => command.name)).toEqual([name]);
    expect(commands.delete.mock.calls).toEqual([[removedId]]);
  });

  it("is off by default, removes only its own global copies, and leaves /account alone", async () => {
    const commands = registrar([{ id: "1", name: "account" }, { id: "2", name: "todo" }, { id: "3", name: "potion" }]);
    await sync(commands);
    expect(commands.create).not.toHaveBeenCalled();
    expect(commands.delete.mock.calls).toEqual([["2"], ["3"]]);
  });
});
