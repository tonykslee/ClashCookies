import { afterEach, describe, expect, it, vi } from "vitest";
import registerInteractionCreate from "../src/listeners/interactionCreate";
import { platformGuildAccess } from "../src/services/PlatformGuildAccess";

afterEach(() => vi.unstubAllEnvs());

const click = async (customId: string) => {
  let handle: (interaction: unknown) => Promise<void> = async () => undefined;
  registerInteractionCreate({ on: (_event: string, listener: any) => { handle = listener; } } as any, {} as any);
  const interaction = {
    customId, guildId: "200000000000000002", guild: { id: "200000000000000002" }, user: { id: "1" },
    memberPermissions: { has: () => false }, reply: vi.fn(), deferUpdate: vi.fn(),
    isButton: () => true, isModalSubmit: () => false, isAutocomplete: () => false,
  };
  await handle(interaction);
  return interaction;
};

describe("interactionCreate server setup routing", () => {
  it("routes setup controls to the administrator check, and refuses servers without the command", async () => {
    vi.stubEnv("GUILD_ID", "100000000000000001");
    vi.stubEnv("DUSK_PUBLIC_GUILD_COMMANDS", "true");
    vi.spyOn(platformGuildAccess, "allows").mockReturnValue(true);
    const routed = await click("guild-setup:open");
    expect(JSON.stringify(routed.reply.mock.calls[0][0].components[0].toJSON())).toContain("Setup needs an administrator");

    vi.stubEnv("DUSK_PUBLIC_GUILD_COMMANDS", "false");
    const closed = await click("guild-setup:open");
    expect(closed.reply).toHaveBeenCalledWith(expect.objectContaining({ content: "This interaction is no longer available in this server." }));
  });
});
