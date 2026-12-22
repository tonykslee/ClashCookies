import { describe, expect, it, vi } from "vitest";
import {
  additionalCommandGuildIds,
  isAdditionalGuildCommandAllowed,
  publicGuildCommandRevocationRequested,
  publicGuildCommandRolloutEnabled,
  registerAdditionalGuildCommands,
} from "../src/services/AdditionalGuildCommandRegistration";

const primaryId = "123456789012345678";
const testId = "223456789012345678";
const otherId = "323456789012345678";
const bannedId = "423456789012345678";
const config = { enabled: true, maxAttempts: 1, baseBackoffMs: 1 };
const commandNames = ["help", "dusk", "base-contest", "announce", "sync", "link", "permission", "dusk-admin"];
const commands = commandNames.map((name) => ({ name }));
const safeNames = ["help", "dusk", "base-contest", "announce"];

function guild(id: string, preexisting: string[] = []) {
  const registered = preexisting.map((name) => ({ name, edit: vi.fn(async () => {}), delete: vi.fn(async () => {}) }));
  const create = vi.fn(async (command: { name: string }) => { registered.push({ name: command.name, edit: vi.fn(async () => {}), delete: vi.fn(async () => {}) }); });
  const edit = vi.fn(async () => {});
  return {
    id,
    registered,
    commands: {
      fetch: vi.fn(async () => ({ find: (predicate: (command: { name: string }) => boolean) => registered.find(predicate) })),
      create,
      edit,
    },
  };
}

function clientFor(...guilds: ReturnType<typeof guild>[]) {
  let joinHandler: ((g: ReturnType<typeof guild>) => void) | undefined;
  return {
    client: {
      guilds: { cache: new Map(guilds.map((g) => [g.id, g])) },
      on: vi.fn((_event: string, handler: (g: ReturnType<typeof guild>) => void) => { joinHandler = handler; }),
    },
    join: (g: ReturnType<typeof guild>) => joinHandler?.(g),
  };
}

describe("additional guild slash commands", () => {
  it("validates pilot config and treats unknown public rollout values as disabled", () => {
    expect([...additionalCommandGuildIds(`${testId},${primaryId},${testId}`, primaryId)]).toEqual([testId]);
    expect([...additionalCommandGuildIds(`${testId},bad`, primaryId)]).toEqual([]);
    expect(publicGuildCommandRolloutEnabled(undefined)).toBe(false);
    expect(publicGuildCommandRolloutEnabled("perhaps")).toBe(false);
    expect(publicGuildCommandRolloutEnabled("true")).toBe(true);
    expect(publicGuildCommandRevocationRequested(undefined)).toBe(false);
    expect(publicGuildCommandRevocationRequested("false")).toBe(true);
  });

  it("adds only audited commands for joined opted-in and allowed public guilds, preserving other registrations", async () => {
    const primary = guild(primaryId), pilot = guild(testId, ["unrelated"]), publicGuild = guild(otherId, ["other-app-feature"]);
    const banned = guild(bannedId);
    const client = clientFor(primary, pilot, publicGuild, banned);
    await registerAdditionalGuildCommands({
      client: client.client as never, rawGuildIds: testId, primaryId, publicRolloutEnabled: true,
      guildPolicyAllows: (id) => id !== bannedId, commands, config, logger: {},
    });
    expect(pilot.commands.create.mock.calls.map(([command]) => command.name)).toEqual(safeNames);
    expect(publicGuild.commands.create.mock.calls.map(([command]) => command.name)).toEqual(safeNames);
    expect(pilot.registered.map(({ name }) => name)).toContain("unrelated");
    expect(publicGuild.registered.map(({ name }) => name)).toContain("other-app-feature");
    expect(primary.commands.create).not.toHaveBeenCalled();
    expect(banned.commands.create).not.toHaveBeenCalled();
  });

  it("fails closed when policy refresh is unknown and keeps the public path off by default", async () => {
    const publicGuild = guild(otherId);
    const client = clientFor(publicGuild);
    const input = { client: client.client as never, rawGuildIds: undefined, primaryId, commands, config, logger: {} };
    await registerAdditionalGuildCommands(input);
    expect(publicGuild.commands.create).not.toHaveBeenCalled();
    await registerAdditionalGuildCommands({ ...input, publicRolloutEnabled: true, refreshGuildPolicy: async () => { throw new Error("unknown"); } });
    expect(publicGuild.commands.create).not.toHaveBeenCalled();
  });

  it("registers joined public guilds after policy refresh and on later joins; denied joins remain unregistered", async () => {
    const allowedGuild = guild(otherId), banned = guild(bannedId), client = clientFor();
    let policyReady = false;
    const refreshPolicy = vi.fn(async () => { policyReady = true; });
    const input = {
      client: client.client as never, rawGuildIds: undefined, primaryId, publicRolloutEnabled: true,
      guildPolicyAllows: (id: string) => policyReady && id !== bannedId,
      refreshGuildPolicy: refreshPolicy, commands, config, logger: {},
    };
    await registerAdditionalGuildCommands(input);
    expect(refreshPolicy).toHaveBeenCalledTimes(1);
    client.join(allowedGuild);
    await vi.waitFor(() => expect(allowedGuild.commands.create).toHaveBeenCalledTimes(safeNames.length));
    expect(refreshPolicy).toHaveBeenCalledTimes(2);
    client.join(banned);
    await Promise.resolve();
    expect(banned.commands.create).not.toHaveBeenCalled();
  });

  it("guards public, pilot, banned, unknown and unsafe command invocations", () => {
    const allowed = (guildId: string) => guildId !== bannedId && guildId !== "unknown";
    const base = { primaryId, pilotGuildIds: testId, publicEnabled: true, guildPolicyAllows: allowed };
    expect(isAdditionalGuildCommandAllowed({ ...base, guildId: primaryId, commandName: "permission" })).toBe(true);
    expect(isAdditionalGuildCommandAllowed({ ...base, guildId: otherId, commandName: "help" })).toBe(true);
    expect(isAdditionalGuildCommandAllowed({ ...base, guildId: testId, commandName: "dusk" })).toBe(true);
    expect(isAdditionalGuildCommandAllowed({ ...base, guildId: bannedId, commandName: "help" })).toBe(false);
    expect(isAdditionalGuildCommandAllowed({ ...base, guildId: testId, commandName: "help", guildPolicyAllows: (id) => id !== testId })).toBe(false);
    expect(isAdditionalGuildCommandAllowed({ ...base, guildId: "unknown", commandName: "help" })).toBe(false);
    expect(isAdditionalGuildCommandAllowed({ ...base, guildId: otherId, commandName: "permission" })).toBe(false);
    expect(isAdditionalGuildCommandAllowed({ ...base, guildId: otherId, commandName: "help", publicEnabled: false, pilotGuildIds: undefined })).toBe(false);
  });

  it("does not claim a registration succeeded after a Discord create failure", async () => {
    const blocked = guild(otherId);
    blocked.commands.create.mockRejectedValueOnce(new Error("Missing Access"));
    const logger = { warn: vi.fn() };
    await registerAdditionalGuildCommands({
      client: clientFor(blocked).client as never, rawGuildIds: undefined, primaryId,
      publicRolloutEnabled: true, guildPolicyAllows: () => true, commands, config, logger,
    });
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("registration unavailable"));
    expect(blocked.commands.create).toHaveBeenCalledTimes(1);
  });

  it("explicitly revokes only safe commands from non-pilot guilds and preserves other registrations", async () => {
    const publicGuild = guild(otherId, ["help", "announce", "unrelated"]);
    const pilot = guild(testId, ["dusk", "unrelated"]);
    const primary = guild(primaryId, ["help", "unrelated"]);
    await registerAdditionalGuildCommands({
      client: clientFor(publicGuild, pilot, primary).client as never, rawGuildIds: testId, primaryId,
      publicRevocationRequested: true, guildPolicyAllows: () => true, commands, config, logger: {},
    });
    expect(publicGuild.registered.find(({ name }) => name === "help")?.delete).toHaveBeenCalledOnce();
    expect(publicGuild.registered.find(({ name }) => name === "announce")?.delete).toHaveBeenCalledOnce();
    expect(publicGuild.registered.filter(({ name }) => ["help", "announce"].includes(name)).map(({ name }) => name)).toEqual(["help", "announce"]);
    expect(publicGuild.registered.find(({ name }) => name === "unrelated")?.delete).not.toHaveBeenCalled();
    expect(pilot.registered.find(({ name }) => name === "dusk")?.delete).not.toHaveBeenCalled();
    expect(primary.registered.find(({ name }) => name === "help")?.delete).not.toHaveBeenCalled();
  });

  it("does not edit already matching registrations and retains configured transient retry", async () => {
    const existing = guild(otherId, ["help"]);
    await registerAdditionalGuildCommands({
      client: clientFor(existing).client as never, rawGuildIds: undefined, primaryId,
      publicRolloutEnabled: true, guildPolicyAllows: () => true,
      commands: [{ name: "help" }], config, logger: {},
    });
    expect(existing.registered[0]?.edit).not.toHaveBeenCalled();

    const flaky = guild(bannedId);
    const timeout = Object.assign(new Error("temporary timeout"), { code: "ETIMEDOUT" });
    flaky.commands.create.mockRejectedValueOnce(timeout);
    await registerAdditionalGuildCommands({
      client: clientFor(flaky).client as never, rawGuildIds: undefined, primaryId,
      publicRolloutEnabled: true, guildPolicyAllows: () => true,
      commands: [{ name: "help" }], config: { ...config, maxAttempts: 2 }, logger: {},
    });
    expect(flaky.commands.create).toHaveBeenCalledTimes(2);
  });
});
