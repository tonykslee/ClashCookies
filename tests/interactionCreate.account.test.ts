import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Listener = (interaction: unknown) => Promise<void>;

async function setUp(enabled: boolean) {
  vi.stubEnv("GUILD_ID", "123456789012345678");
  vi.stubEnv("DISCORD_TEST_COMMAND_GUILD_IDS", "");
  vi.stubEnv("DUSK_PUBLIC_GUILD_COMMANDS", "false");
  vi.stubEnv("DUSK_ACCOUNT_PROFILE_ENABLED", enabled ? "true" : "false");
  const { CommandPermissionService } = await import("../src/services/CommandPermissionService");
  const permission = vi.spyOn(CommandPermissionService.prototype, "canUseAnyTarget").mockResolvedValue(false);
  const { Account } = await import("../src/commands/Account");
  const run = vi.spyOn(Account, "run").mockResolvedValue(undefined);
  const { default: register } = await import("../src/listeners/interactionCreate");
  const handlers = new Map<string, Listener>();
  register({ on: vi.fn((event: string, handler: Listener) => handlers.set(event, handler)) } as never, {} as never);
  return { handler: handlers.get("interactionCreate")!, run, permission };
}

function slash(input: { guildId: string | null; owners: Record<string, string> }) {
  return {
    id: "1", commandName: "account", guildId: input.guildId, authorizingIntegrationOwners: input.owners,
    user: { id: "111111111111111111" },
    inGuild: () => Boolean(input.guildId),
    isAutocomplete: () => false, isButton: () => false, isUserSelectMenu: () => false, isStringSelectMenu: () => false,
    isModalSubmit: () => false, isChatInputCommand: () => true,
    options: { data: [], getSubcommand: () => null, getSubcommandGroup: () => null, getString: () => null },
    deferReply: vi.fn(), reply: vi.fn().mockResolvedValue(undefined), editReply: vi.fn().mockResolvedValue(undefined),
  };
}

beforeEach(() => {
  vi.restoreAllMocks();
  vi.resetModules();
});
afterEach(() => vi.unstubAllEnvs());

describe("/account as a personal app", () => {
  it.each([
    ["a DM", null],
    ["a server without Dusk", "555555555555555555"],
  ])("runs in %s without that server's role rules", async (_where, guildId) => {
    const { handler, run, permission } = await setUp(true);
    await handler(slash({ guildId, owners: { "1": "111111111111111111" } }));
    expect(run).toHaveBeenCalledTimes(1);
    expect(permission).not.toHaveBeenCalled();
  });

  it("still applies the server's permission rules where Dusk is installed", async () => {
    const { handler, run, permission } = await setUp(true);
    const target = slash({ guildId: "123456789012345678", owners: { "0": "123456789012345678" } });
    await handler(target);
    expect(permission).toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  it("stays banned where a platform-banned server installed Dusk", async () => {
    const { platformGuildAccess } = await import("../src/services/PlatformGuildAccess");
    vi.spyOn(platformGuildAccess, "allows").mockReturnValue(false);
    const { handler, run } = await setUp(true);
    const guildId = "555555555555555555";
    const target = slash({ guildId, owners: { "0": guildId } });
    await handler(target);
    expect(run).not.toHaveBeenCalled();
    expect(target.reply).toHaveBeenCalledWith(expect.objectContaining({ content: "This command is not available in this server." }));
  });

  it("stays unavailable in DMs while profiles are off", async () => {
    const { handler, run } = await setUp(false);
    const target = slash({ guildId: null, owners: { "1": "111111111111111111" } });
    await handler(target);
    expect(run).not.toHaveBeenCalled();
    expect(target.reply).toHaveBeenCalledWith(expect.objectContaining({ content: "This command is not available in this server." }));
  });
}, 30_000); // The first case pays for loading the whole listener.
