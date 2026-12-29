import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Listener = (interaction: unknown) => Promise<void>;

const PRIMARY = "123456789012345678";
const PILOT = "223456789012345678";
const PUBLIC_ONLY = "323456789012345678";

async function loadDispatcher() {
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  const { default: register } = await import("../src/listeners/interactionCreate");
  const handlers = new Map<string, Listener>();
  register({ on: vi.fn((event: string, handler: Listener) => handlers.set(event, handler)) } as never, {} as never);
  const { Commands } = await import("../src/Commands");
  const { platformGuildAccess } = await import("../src/services/PlatformGuildAccess");
  const { CommandPermissionService } = await import("../src/services/CommandPermissionService");
  const command = Commands.find((c) => c.name === "permission")!;
  const run = vi.spyOn(command, "run").mockResolvedValue(undefined as never);
  const autocomplete = vi.spyOn(command, "autocomplete" as never).mockResolvedValue(undefined as never);
  vi.spyOn(CommandPermissionService.prototype, "canUseAnyTarget").mockResolvedValue(true);
  return { handler: handlers.get("interactionCreate")!, run, autocomplete, platformGuildAccess };
}

function slash(guildId: string) {
  return {
    guildId,
    commandName: "permission",
    id: "i1",
    user: { id: "u1" },
    isAutocomplete: () => false,
    isButton: () => false,
    isUserSelectMenu: () => false,
    isStringSelectMenu: () => false,
    isModalSubmit: () => false,
    isChatInputCommand: () => true,
    isMessageComponent: () => false,
    options: { getSubcommand: () => "list", getSubcommandGroup: () => null, getString: () => null, getBoolean: () => null, data: [] },
    followUp: vi.fn().mockResolvedValue(undefined),
    reply: vi.fn().mockResolvedValue(undefined),
    editReply: vi.fn().mockResolvedValue(undefined),
    deferReply: vi.fn().mockResolvedValue(undefined),
    inGuild: () => true,
  };
}

const typing = (guildId: string) => ({
  guildId,
  commandName: "permission",
  isAutocomplete: () => true,
  respond: vi.fn().mockResolvedValue(undefined),
});

// Loading every command module is slow on a cold start; the gate reads its environment per call.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

beforeEach(() => {
  vi.restoreAllMocks();
  vi.stubEnv("GUILD_ID", PRIMARY);
  vi.stubEnv("DISCORD_TEST_COMMAND_GUILD_IDS", PILOT);
  // Off by default here, so pilot status is what admits a server.
  vi.stubEnv("DUSK_PUBLIC_GUILD_COMMANDS", "");
});
afterEach(() => vi.unstubAllEnvs());

describe("/permission dispatch", () => {
  it("denies a guild that is not a pilot while the public rollout is off, for the command and for autocomplete", async () => {
    const { handler, run, autocomplete, platformGuildAccess } = await loadDispatcher();
    vi.spyOn(platformGuildAccess, "allows").mockReturnValue(true);
    const call = slash(PUBLIC_ONLY);
    await handler(call);
    expect(call.reply).toHaveBeenCalledWith(expect.objectContaining({ ephemeral: true, content: expect.stringContaining("not available") }));
    const typed = typing(PUBLIC_ONLY);
    await handler(typed);
    expect(typed.respond).toHaveBeenCalledWith([]);
    expect(run).not.toHaveBeenCalled();
    expect(autocomplete).not.toHaveBeenCalled();
  });

  it("runs it for an opted-in guild and for the primary guild", async () => {
    const { handler, run, autocomplete, platformGuildAccess } = await loadDispatcher();
    vi.spyOn(platformGuildAccess, "allows").mockReturnValue(true);
    await handler(slash(PILOT));
    await handler(slash(PRIMARY));
    await handler(typing(PILOT));
    expect(run).toHaveBeenCalledTimes(2);
    expect(autocomplete).toHaveBeenCalledTimes(1);
  });

  it("runs it for any allowed guild while the public rollout is on", async () => {
    vi.stubEnv("DUSK_PUBLIC_GUILD_COMMANDS", "true");
    const { handler, run, autocomplete, platformGuildAccess } = await loadDispatcher();
    vi.spyOn(platformGuildAccess, "allows").mockReturnValue(true);
    await handler(slash(PUBLIC_ONLY));
    await handler(typing(PUBLIC_ONLY));
    expect(run).toHaveBeenCalledTimes(1);
    expect(autocomplete).toHaveBeenCalledTimes(1);
  });

  it("denies an opted-in guild once the platform denylist rejects it", async () => {
    const { handler, run, autocomplete, platformGuildAccess } = await loadDispatcher();
    vi.spyOn(platformGuildAccess, "allows").mockImplementation((id) => id !== PILOT);
    const call = slash(PILOT);
    await handler(call);
    const typed = typing(PILOT);
    await handler(typed);
    expect(call.reply).toHaveBeenCalledWith(expect.objectContaining({ ephemeral: true }));
    expect(typed.respond).toHaveBeenCalledWith([]);
    expect(run).not.toHaveBeenCalled();
    expect(autocomplete).not.toHaveBeenCalled();
  });

  it("denies a guild whose pilot status was removed while the public rollout is off", async () => {
    vi.stubEnv("DISCORD_TEST_COMMAND_GUILD_IDS", "");
    const { handler, run, platformGuildAccess } = await loadDispatcher();
    vi.spyOn(platformGuildAccess, "allows").mockReturnValue(true);
    await handler(slash(PILOT));
    expect(run).not.toHaveBeenCalled();
  });

  it("privately rejects a stale list paginator control after pilot removal", async () => {
    vi.stubEnv("DISCORD_TEST_COMMAND_GUILD_IDS", "");
    const { handler, platformGuildAccess } = await loadDispatcher();
    vi.spyOn(platformGuildAccess, "allows").mockReturnValue(true);
    const button = {
      customId: "permission-list-next",
      guildId: PILOT,
      isAutocomplete: () => false,
      isButton: () => true,
      isChatInputCommand: () => false,
      reply: vi.fn().mockResolvedValue(undefined),
      update: vi.fn(),
      deferUpdate: vi.fn(),
    };
    await handler(button);
    expect(button.reply).toHaveBeenCalledWith(expect.objectContaining({ ephemeral: true, content: expect.stringContaining("no longer available") }));
    expect(button.update).not.toHaveBeenCalled();
  });
});

describe("/permission list paginator collector", () => {
  async function openList(guildId: string) {
    const { CommandRole } = await import("../src/commands/CommandRole");
    const { platformGuildAccess } = await import("../src/services/PlatformGuildAccess");
    const { SettingsService } = await import("../src/services/SettingsService");
    vi.spyOn(SettingsService.prototype, "get").mockResolvedValue(null);
    const handlers: Record<string, (arg?: unknown) => Promise<void>> = {};
    const collector = {
      on: vi.fn((event: string, fn: (arg?: unknown) => Promise<void>) => void (handlers[event] = fn)),
      stop: vi.fn(),
    };
    const editReply = vi.fn().mockResolvedValue(undefined);
    await CommandRole.run({} as never, {
      guildId,
      user: { id: "u1" },
      inGuild: () => true,
      deferReply: vi.fn().mockResolvedValue(undefined),
      editReply,
      fetchReply: vi.fn().mockResolvedValue({ createMessageComponentCollector: () => collector }),
      guild: { iconURL: () => null },
      options: { getSubcommand: () => "list", getString: () => null },
    } as never, {} as never);
    const button = () => ({
      user: { id: "u1" },
      customId: "permission-list-next",
      reply: vi.fn().mockResolvedValue(undefined),
      update: vi.fn().mockResolvedValue(undefined),
    });
    return { handlers, collector, editReply, button, platformGuildAccess };
  }

  it("keeps paging while the guild stays allowed", async () => {
    const { platformGuildAccess } = await import("../src/services/PlatformGuildAccess");
    vi.spyOn(platformGuildAccess, "allows").mockReturnValue(true);
    const { handlers, collector, button } = await openList(PILOT);
    const click = button();
    await handlers.collect(click);
    expect(click.update).toHaveBeenCalledOnce();
    expect(collector.stop).not.toHaveBeenCalled();
  });

  it("stops without editing or answering once the guild is denied or loses pilot status", async () => {
    const { platformGuildAccess } = await import("../src/services/PlatformGuildAccess");
    const allows = vi.spyOn(platformGuildAccess, "allows").mockReturnValue(true);
    const { handlers, collector, editReply, button } = await openList(PILOT);
    const before = editReply.mock.calls.length;

    allows.mockReturnValue(false);
    const denied = button();
    await handlers.collect(denied);
    expect(denied.update).not.toHaveBeenCalled();
    expect(denied.reply).not.toHaveBeenCalled();
    expect(collector.stop).toHaveBeenCalledWith("guild_not_allowed");
    await handlers.end();
    expect(editReply.mock.calls.length).toBe(before);

    allows.mockReturnValue(true);
    vi.stubEnv("DISCORD_TEST_COMMAND_GUILD_IDS", "");
    const removed = button();
    await handlers.collect(removed);
    expect(removed.update).not.toHaveBeenCalled();
  });

  it("is unchanged in the primary guild", async () => {
    const { platformGuildAccess } = await import("../src/services/PlatformGuildAccess");
    vi.spyOn(platformGuildAccess, "allows").mockReturnValue(false);
    vi.stubEnv("DISCORD_TEST_COMMAND_GUILD_IDS", "");
    const { handlers, button, editReply } = await openList(PRIMARY);
    const click = button();
    await handlers.collect(click);
    expect(click.update).toHaveBeenCalledOnce();
    const before = editReply.mock.calls.length;
    await handlers.end();
    expect(editReply.mock.calls.length).toBe(before + 1);
  });
});
