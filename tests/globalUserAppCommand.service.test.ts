import { ApplicationIntegrationType, InteractionContextType } from "discord.js";
import { describe, expect, it, vi } from "vitest";
import { FLAT_GLOBAL_COMMAND_NAMES, globalRegistrationSettings, syncGlobalUserAppCommand } from "../src/services/GlobalUserAppCommandService";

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

describe("flat global /todo and /potion", () => {
  const both = [ApplicationIntegrationType.GuildInstall, ApplicationIntegrationType.UserInstall];
  const everywhere = [InteractionContextType.Guild, InteractionContextType.BotDM, InteractionContextType.PrivateChannel];
  const flags = { todo: "DUSK_PERSONAL_TODO_ENABLED", potion: "DUSK_PERSONAL_POTION_CALC_ENABLED" } as const;

  it("is exactly /potion and /todo", () => {
    expect([...FLAT_GLOBAL_COMMAND_NAMES].sort()).toEqual(["potion", "todo"]);
  });

  it.each(["todo", "potion"] as const)("registers /%s for both installs while its personal use is on", async (name) => {
    const commands = registrar();
    const options = globalRegistrationSettings(name, { [flags[name]]: "true" } as never);
    await syncGlobalUserAppCommand({ commands, name, command: { name }, config, logger, ...options });
    expect(commands.create).toHaveBeenCalledWith({ name, integrationTypes: both, contexts: everywhere });
  });

  it.each(["todo", "potion"] as const)("keeps /%s to server installs and servers while its personal use is off", async (name) => {
    const commands = registrar();
    // The other command's switch opens nothing here.
    const other = name === "todo" ? flags.potion : flags.todo;
    const options = globalRegistrationSettings(name, { [other]: "true" } as never);
    await syncGlobalUserAppCommand({ commands, name, command: { name }, config, logger, ...options });
    expect(commands.create).toHaveBeenCalledWith({
      name,
      integrationTypes: [ApplicationIntegrationType.GuildInstall],
      contexts: [InteractionContextType.Guild],
    });
  });

  it("reports a failed global write so the server copy can stay, and succeeds on retry", async () => {
    const commands = registrar();
    commands.create.mockRejectedValueOnce(new Error("temporary outage"));
    const input = { commands, name: "todo", command: { name: "todo" }, config, logger, ...globalRegistrationSettings("todo", {} as never) };
    await expect(syncGlobalUserAppCommand(input)).resolves.toBe(false);
    await expect(syncGlobalUserAppCommand(input)).resolves.toBe(true);
    expect(commands.create).toHaveBeenCalledTimes(2);
  });
});
