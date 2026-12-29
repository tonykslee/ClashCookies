import { afterEach, describe, expect, it, vi } from "vitest";

import register from "../src/listeners/interactionCreate";
import * as welcome from "../src/services/GuildWelcomeService";
import { platformGuildAccess } from "../src/services/PlatformGuildAccess";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("the welcome message's help button", () => {
  it("is answered where /dusk is available, and refused where it is not", async () => {
    vi.stubEnv("GUILD_ID", "123456789012345678");
    vi.stubEnv("DISCORD_TEST_COMMAND_GUILD_IDS", "");
    vi.spyOn(platformGuildAccess, "allows").mockReturnValue(true);
    const help = vi.spyOn(welcome, "handleGuildWelcomeHelp").mockResolvedValue(undefined);
    const handlers = new Map<string, (interaction: unknown) => Promise<void>>();
    register({ on: (event: string, handler: never) => handlers.set(event, handler) } as never, {} as never);
    const press = async () => {
      const reply = vi.fn().mockResolvedValue(undefined);
      await handlers.get("interactionCreate")!({
        customId: "guild-setup:help", guildId: "555555555555555555", user: { id: "1" }, isButton: () => true, reply,
      });
      return reply;
    };

    vi.stubEnv("DUSK_PUBLIC_GUILD_COMMANDS", "true");
    await press();
    expect(help).toHaveBeenCalledTimes(1);

    vi.stubEnv("DUSK_PUBLIC_GUILD_COMMANDS", "false");
    const refused = await press();
    expect(help).toHaveBeenCalledTimes(1);
    expect(refused).toHaveBeenCalledWith({ ephemeral: true, content: "This interaction is no longer available in this server." });
  });
});
