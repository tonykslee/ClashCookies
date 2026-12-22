import { describe, expect, it, vi } from "vitest";
import {
  additionalCommandGuildIds,
  registerAdditionalGuildCommands,
} from "../src/services/AdditionalGuildCommandRegistration";

const primaryId = "123456789012345678";
const testId = "223456789012345678";
const otherId = "323456789012345678";
const config = { enabled: true, maxAttempts: 1, baseBackoffMs: 1 };
const commandNames = ["help", "dusk", "base-contest", "announce", "sync", "link", "permission", "dusk-admin"];
const commands = commandNames.map((name) => ({ name }));
const safe = [...commands.slice(0, 4), commands[6]!];

function guild(id: string) {
  return { id, commands: { set: vi.fn(async (_commands: unknown[]) => {}) } };
}

function clientFor(...guilds: ReturnType<typeof guild>[]) {
  return {
    guilds: { cache: new Map(guilds.map((g) => [g.id, g])) },
    on: vi.fn((_event: string, _handler: (g: ReturnType<typeof guild>) => void) => {}),
  };
}

describe("secondary guild slash commands", () => {
  it("validates config and excludes the primary even when listed twice", () => {
    expect([...additionalCommandGuildIds(`${testId},${primaryId},${testId}`, primaryId)]).toEqual([testId]);
    expect([...additionalCommandGuildIds(`${testId},bad`, primaryId)]).toEqual([]);
  });

  it("registers only audited commands in explicitly opted-in guilds", async () => {
    const primary = guild(primaryId), test = guild(testId), other = guild(otherId);
    const client = clientFor(primary, test, other);
    await registerAdditionalGuildCommands({
      client: client as never, rawGuildIds: testId, primaryId, commands, config, logger: {},
    });
    expect(test.commands.set.mock.calls).toEqual([[safe]]);
    expect(primary.commands.set).not.toHaveBeenCalled();
    expect(other.commands.set).not.toHaveBeenCalled();
  });

  it("supports joins after startup and honors the disabled registration switch", async () => {
    const test = guild(testId), client = clientFor();
    const input = { client: client as never, rawGuildIds: testId, primaryId, commands, config, logger: {} };
    await registerAdditionalGuildCommands({ ...input, config: { ...config, enabled: false } });
    expect(client.on).not.toHaveBeenCalled();
    await registerAdditionalGuildCommands(input);
    const [event, handler] = client.on.mock.calls[0]!;
    expect(event).toBe("guildCreate");
    handler(test);
    await vi.waitFor(() => expect(test.commands.set.mock.calls).toEqual([[safe]]));
  });

  it("does not let a failed guild prevent registration in another opted-in guild", async () => {
    const first = guild(testId), second = guild(otherId);
    first.commands.set.mockRejectedValueOnce(new Error("Missing Access"));
    const client = clientFor(first, second);
    await registerAdditionalGuildCommands({
      client: client as never, rawGuildIds: `${testId},${otherId}`, primaryId, commands, config, logger: {},
    });
    expect(second.commands.set.mock.calls).toEqual([[safe]]);
  });
});
