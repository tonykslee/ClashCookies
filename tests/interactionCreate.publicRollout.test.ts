import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Listener = (interaction: unknown) => Promise<void>;

async function loadHandler(): Promise<Listener> {
  const { default: register } = await import("../src/listeners/interactionCreate");
  const handlers = new Map<string, Listener>();
  register({ on: vi.fn((event: string, handler: Listener) => handlers.set(event, handler)) } as never, {} as never);
  const handler = handlers.get("interactionCreate");
  if (!handler) throw new Error("interactionCreate listener was not registered");
  return handler;
}

function staleButton(customId: string) {
  return {
    customId,
    guildId: "public-guild",
    isAutocomplete: () => false,
    isButton: () => true,
    isUserSelectMenu: () => false,
    isStringSelectMenu: () => false,
    isModalSubmit: () => false,
    isChatInputCommand: () => false,
    reply: vi.fn().mockResolvedValue(undefined),
    update: vi.fn(),
    deferUpdate: vi.fn(),
  };
}

beforeEach(() => {
  vi.restoreAllMocks();
  vi.resetModules();
  vi.stubEnv("GUILD_ID", "123456789012345678");
  vi.stubEnv("DISCORD_TEST_COMMAND_GUILD_IDS", "");
});
afterEach(() => vi.unstubAllEnvs());

describe("additional guild stale component revocation", () => {
  it("privately rejects a Dusk button after rollout-off before a collector can mutate state", async () => {
    vi.stubEnv("DUSK_PUBLIC_GUILD_COMMANDS", "false");
    const { platformGuildAccess } = await import("../src/services/PlatformGuildAccess");
    vi.spyOn(platformGuildAccess, "allows").mockReturnValue(true);
    const handler = await loadHandler();
    const interaction = staleButton("dusk:old-interaction:market");

    await handler(interaction);

    expect(interaction.reply).toHaveBeenCalledWith(expect.objectContaining({ ephemeral: true, content: expect.stringContaining("no longer available") }));
    expect(interaction.update).not.toHaveBeenCalled();
    expect(interaction.deferUpdate).not.toHaveBeenCalled();
  }, 15000);

  it("privately rejects a base-contest control when the owner denylist disallows its guild", async () => {
    vi.stubEnv("DUSK_PUBLIC_GUILD_COMMANDS", "true");
    const { platformGuildAccess } = await import("../src/services/PlatformGuildAccess");
    vi.spyOn(platformGuildAccess, "allows").mockReturnValue(false);
    const handler = await loadHandler();
    const interaction = staleButton("base-contest:vs:event-1:0");

    await handler(interaction);

    expect(interaction.reply).toHaveBeenCalledWith(expect.objectContaining({ ephemeral: true, content: expect.stringContaining("no longer available") }));
    expect(interaction.update).not.toHaveBeenCalled();
    expect(interaction.deferUpdate).not.toHaveBeenCalled();
  });

  it.each([
    ["select menu", "help-select:old-interaction", { isButton: () => false, isStringSelectMenu: () => true }],
    ["modal", "base-contest:modal:old-event", { isButton: () => false, isModalSubmit: () => true }],
  ] as const)("rejects a stale %s before its handler runs", async (_kind, customId, kind) => {
    vi.stubEnv("DUSK_PUBLIC_GUILD_COMMANDS", "false");
    const { platformGuildAccess } = await import("../src/services/PlatformGuildAccess");
    vi.spyOn(platformGuildAccess, "allows").mockReturnValue(true);
    const handler = await loadHandler();
    const interaction = { ...staleButton(customId), ...kind };

    await handler(interaction);

    expect(interaction.reply).toHaveBeenCalledWith(expect.objectContaining({ ephemeral: true }));
    expect(interaction.update).not.toHaveBeenCalled();
    expect(interaction.deferUpdate).not.toHaveBeenCalled();
  });
});
