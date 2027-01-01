import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Listener = (interaction: unknown) => Promise<void>;
const HOME = "123456789012345678";
const ELSEWHERE = "555555555555555555";
const ME = "111111111111111111";
const personal = { "1": ME };

async function setUp(enabled: { todo?: boolean; potion?: boolean } = { todo: true, potion: true }) {
  vi.stubEnv("GUILD_ID", HOME);
  vi.stubEnv("DISCORD_TEST_COMMAND_GUILD_IDS", "");
  vi.stubEnv("DUSK_PUBLIC_GUILD_COMMANDS", "false");
  vi.stubEnv("DUSK_PERSONAL_TODO_ENABLED", enabled.todo ? "true" : "");
  vi.stubEnv("DUSK_PERSONAL_POTION_CALC_ENABLED", enabled.potion ? "true" : "");
  const { CommandPermissionService } = await import("../src/services/CommandPermissionService");
  const permission = vi.spyOn(CommandPermissionService.prototype, "canUseAnyTarget").mockResolvedValue(true);
  const todoModule = await import("../src/commands/Todo");
  const todo = vi.spyOn(todoModule.Todo, "run").mockResolvedValue(undefined);
  const { default: register } = await import("../src/listeners/interactionCreate");
  const handlers = new Map<string, Listener>();
  register({ on: vi.fn((event: string, handler: Listener) => handlers.set(event, handler)) } as never, {} as never);
  return { handler: handlers.get("interactionCreate")!, permission, todo };
}

function slash(name: string, input: { guildId: string | null; owners: Record<string, string>; sub?: string; type?: string }) {
  const values: Record<string, string> = { type: input.type ?? "builder", "time-left": "1d" };
  return {
    id: "1", commandName: name, guildId: input.guildId, authorizingIntegrationOwners: input.owners, user: { id: ME },
    inGuild: () => Boolean(input.guildId), isAutocomplete: () => false, isButton: () => false, isUserSelectMenu: () => false,
    isStringSelectMenu: () => false, isModalSubmit: () => false, isChatInputCommand: () => true,
    options: {
      data: [], getSubcommand: () => input.sub ?? null, getSubcommandGroup: () => null,
      getString: (option: string) => values[option] ?? null, getInteger: (option: string) => (option === "num-pots" ? 2 : null),
    },
    deferReply: vi.fn(), reply: vi.fn().mockResolvedValue(undefined), editReply: vi.fn().mockResolvedValue(undefined), followUp: vi.fn(),
  };
}
const refused = expect.objectContaining({ content: "This command is not available in this server." });

beforeEach(() => { vi.restoreAllMocks(); vi.resetModules(); });
afterEach(() => vi.unstubAllEnvs());

describe("personal installs of /todo and /potion", () => {
  it("run in DMs and servers without Dusk, without that server's role rules", async () => {
    const { handler, todo, permission } = await setUp();
    for (const guildId of [null, HOME, ELSEWHERE]) {
      await handler(slash("todo", { guildId, owners: personal }));
      const potion = slash("potion", { guildId, owners: personal });
      // The listener wraps `reply` on the interaction, so the original is what Discord receives.
      const sent = potion.reply;
      await handler(potion);
      const reply = sent.mock.calls[0][0];
      expect(reply.ephemeral).toBe(true);
      expect(reply.embeds[0].toJSON().title).toBe("Builder Potion Calculator");
      // The button would post through the bot, which is not in this channel.
      expect(reply.components).toBeUndefined();
    }
    expect(todo).toHaveBeenCalledTimes(3);
    expect(permission).not.toHaveBeenCalled();
  });

  it("keeps the server version of both under the server's permissions", async () => {
    const { handler, todo, permission } = await setUp();
    const owners = { "0": HOME, "1": ME };
    await handler(slash("todo", { guildId: HOME, owners }));
    const potion = slash("potion", { guildId: HOME, owners });
    const sent = potion.reply;
    await handler(potion);
    expect(todo).toHaveBeenCalledTimes(1);
    expect(permission).toHaveBeenCalledTimes(2);
    expect(sent.mock.calls[0][0].components).toHaveLength(1);
  });

  it("keeps guild potion use available when personal scope is off", async () => {
    const { handler, permission } = await setUp({ potion: false });
    const potion = slash("potion", { guildId: HOME, owners: { "0": HOME } });
    const sent = potion.reply;
    await handler(potion);
    expect(permission).toHaveBeenCalledOnce();
    expect(sent.mock.calls[0][0].ephemeral).toBe(true);
    expect(sent.mock.calls[0][0].embeds).toHaveLength(1);
  });

  it("opens nothing else: other commands, other subcommands and server installs stay closed", async () => {
    const { handler } = await setUp();
    for (const [name, sub] of [["potion", "settings"], ["accounts"], ["fwa", "match"], ["remindme", "list"], ["link", "create"]]) {
      for (const guildId of [null, ELSEWHERE]) {
        const target = slash(name, { guildId, owners: personal, sub });
        await handler(target);
        expect(target.reply).toHaveBeenCalledWith(refused);
      }
    }
    const installed = slash("todo", { guildId: ELSEWHERE, owners: { "0": ELSEWHERE, "1": ME } });
    await handler(installed);
    expect(installed.reply).toHaveBeenCalledWith(refused);
  });

  it.each([
    [{}, false, false],
    [{ potion: true }, false, true],
    [{ todo: true }, true, false],
  ])("open only what is switched on: %o", async (enabled, todoOpen, potionOpen) => {
    const { handler, todo } = await setUp(enabled);
    const todoUse = slash("todo", { guildId: null, owners: personal });
    const potionUse = slash("potion", { guildId: null, owners: personal });
    const [todoReply, potionReply] = [todoUse.reply, potionUse.reply];
    await handler(todoUse);
    await handler(potionUse);
    expect(todo).toHaveBeenCalledTimes(todoOpen ? 1 : 0);
    if (!todoOpen) expect(todoReply).toHaveBeenCalledWith(refused);
    if (potionOpen) expect(potionReply.mock.calls[0][0].embeds).toHaveLength(1);
    else expect(potionReply).toHaveBeenCalledWith(refused);
  });

  it("let only personal /todo buttons through outside a registered server", async () => {
    const { handler } = await setUp();
    const button = (customId: string, owners: Record<string, string>) => ({
      ...slash("", { guildId: ELSEWHERE, owners }), customId, isButton: () => true, isChatInputCommand: () => false, message: { id: "m" },
    });
    const gone = expect.objectContaining({ content: "This interaction is no longer available in this server." });
    // Someone else's view, so the handler itself answers: the press got through the gate.
    const own = button("todo-page:me:222222222222222222:222222222222222222:WAR", personal);
    await handler(own);
    expect(own.reply).toHaveBeenCalledWith(expect.objectContaining({ content: "Only the command requester can use this button." }));
    for (const [customId, owners] of [["remindme:x", personal], ["roster-x", personal], ["todo-page:me:1:1:WAR", { "0": ELSEWHERE }]] as const) {
      const target = button(customId, owners as Record<string, string>);
      await handler(target);
      expect(target.reply).toHaveBeenCalledWith(gone);
    }
  });
}, 60_000); // The first case pays for loading the whole listener.
