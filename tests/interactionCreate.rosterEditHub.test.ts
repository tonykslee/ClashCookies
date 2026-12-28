import type { Client } from "discord.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { handleRosterEditHubInteraction } from "../src/commands/Roster";

vi.mock("../src/commands/Roster", async () => ({
  ...(await vi.importActual<typeof import("../src/commands/Roster")>("../src/commands/Roster")),
  handleRosterEditHubInteraction: vi.fn(),
}));

type ListenerHandler = (interaction: unknown) => Promise<void>;

async function loadInteractionHandler(): Promise<ListenerHandler> {
  const { default: register } = await import("../src/listeners/interactionCreate");
  const handlers = new Map<string, ListenerHandler>();
  register({ on: vi.fn((event: string, callback: ListenerHandler) => handlers.set(event, callback)) } as unknown as Client, {} as any);
  return handlers.get("interactionCreate")!;
}

function interaction(kind: "button" | "modal", customId: string) {
  return {
    customId,
    isAutocomplete: () => false,
    isButton: () => kind === "button",
    isChatInputCommand: () => false,
    isModalSubmit: () => kind === "modal",
    isStringSelectMenu: () => false,
    isUserSelectMenu: () => false,
    inGuild: () => true,
    guildId: "guild-1",
    user: { id: "user-1", tag: "tester#0001" },
    deferred: false,
    replied: false,
    reply: vi.fn(),
  };
}

describe("interactionCreate roster settings panel routing", () => {
  beforeEach(() => {
    vi.stubEnv("GUILD_ID", "guild-1");
    vi.mocked(handleRosterEditHubInteraction).mockClear();
  });

  it.each([
    ["button", "roster-hub:tab:user-1:roster-1:signups"],
    ["modal", "roster-hub:modal:user-1:roster-1:name:abc"],
  ] as const)("routes a panel %s", async (kind, customId) => {
    const handler = await loadInteractionHandler();
    const input = interaction(kind, customId);
    await handler(input);
    expect(handleRosterEditHubInteraction).toHaveBeenCalledWith(input, expect.anything());
  }, 30000);
});
