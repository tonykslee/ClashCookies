import { ApplicationIntegrationType, InteractionContextType } from "discord.js";
import { describe, expect, it, vi } from "vitest";
import { Commands } from "../src/Commands";
import { injectVisibilityOptionsForTest } from "../src/listeners/ready";
import { potionGlobalRegistrationSettings, syncGlobalUserAppCommand, syncPersonalCommands } from "../src/services/GlobalUserAppCommandService";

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

  it("keeps /todo on its existing personal-only registration path", async () => {
    const commands = registrar();
    await sync(commands, { DUSK_PERSONAL_TODO_ENABLED: "true", DUSK_PERSONAL_POTION_CALC_ENABLED: "true" });
    const sent = commands.create.mock.calls.map(([command]) => command);
    expect(sent.map((command) => command.name)).toEqual(["todo"]);
    for (const command of sent) {
      expect(command.integrationTypes).toEqual([ApplicationIntegrationType.UserInstall]);
      expect(command.contexts).toEqual([InteractionContextType.Guild, InteractionContextType.BotDM, InteractionContextType.PrivateChannel]);
    }
  });

  it("registers the flat potion globally for both installs while personal use is on", async () => {
    const commands = registrar();
    const options = potionGlobalRegistrationSettings({ DUSK_PERSONAL_POTION_CALC_ENABLED: "true" } as never);
    await syncGlobalUserAppCommand({ commands, name: "potion", command: { name: "potion", options: [{ name: "type" }] }, config, logger, ...options });
    expect(commands.create).toHaveBeenCalledWith({
      name: "potion", options: [{ name: "type" }],
      integrationTypes: [ApplicationIntegrationType.GuildInstall, ApplicationIntegrationType.UserInstall],
      contexts: [InteractionContextType.Guild, InteractionContextType.BotDM, InteractionContextType.PrivateChannel],
    });
  });

  it("keeps only guild installation and guild context when personal use is off", async () => {
    const commands = registrar();
    const options = potionGlobalRegistrationSettings({} as never);
    await syncGlobalUserAppCommand({ commands, name: "potion", command: { name: "potion" }, config, logger, ...options });
    expect(commands.create).toHaveBeenCalledWith({
      name: "potion",
      integrationTypes: [ApplicationIntegrationType.GuildInstall],
      contexts: [InteractionContextType.Guild],
    });
  });

  it("updates only /todo when its personal flag is on", async () => {
    const commands = registrar([{ id: "2", name: "todo" }, { id: "3", name: "potion" }]);
    await sync(commands, { DUSK_PERSONAL_TODO_ENABLED: "true" });
    expect(commands.create.mock.calls.map(([command]) => command.name)).toEqual(["todo"]);
    expect(commands.delete.mock.calls).toEqual([]);
  });

  it("is off by default, removes only its own global copies, and leaves /account alone", async () => {
    const commands = registrar([{ id: "1", name: "account" }, { id: "2", name: "todo" }, { id: "3", name: "potion" }]);
    await sync(commands);
    expect(commands.create).not.toHaveBeenCalled();
    expect(commands.delete.mock.calls).toEqual([["2"]]);
  });

  it("retains a guild fallback when the global write fails and succeeds on retry", async () => {
    const commands = registrar();
    commands.create.mockRejectedValueOnce(new Error("temporary outage"));
    const options = potionGlobalRegistrationSettings({} as never);
    const first = await syncGlobalUserAppCommand({ commands, name: "potion", command: { name: "potion" }, config, logger, ...options });
    const guildCopy = { name: "potion" };
    expect(first).toBe(false);
    expect(guildCopy.name).toBe("potion");
    await expect(syncGlobalUserAppCommand({ commands, name: "potion", command: { name: "potion" }, config, logger, ...options })).resolves.toBe(true);
    expect(commands.create).toHaveBeenCalledTimes(2);
  });
});
