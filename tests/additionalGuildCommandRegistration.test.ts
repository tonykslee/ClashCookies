import * as economySettings from "../src/services/DuskGuildEconomySettings";
import * as playerLinks from "../src/services/PlayerLinkService";
import { GuildAccountsCommand, GuildLinkCommand } from "../src/commands/GuildServerCommands";
import { describe, expect, it, vi } from "vitest";
import { GuildClanCommand } from "../src/commands/GuildClan";
import { TrackedClan } from "../src/commands/TrackedClan";
import { resolveSlashCommand } from "../src/listeners/interactionCreate";
import { getPermissionTargetsForGuild } from "../src/services/CommandPermissionService";
import {
  additionalCommandGuildIds,
  additionalSafeComponentCommand,
  guildFeatureApproval,
  isAdditionalGuildCommandAllowed,
  isCurrentAdditionalGuildCommandListed,
  publicGuildCommandRevocationRequested,
  publicGuildCommandRolloutEnabled,
  registerAdditionalGuildCommands,
} from "../src/services/AdditionalGuildCommandRegistration";

const primaryId = "123456789012345678";
const testId = "223456789012345678";
const otherId = "323456789012345678";
const bannedId = "423456789012345678";
const config = { enabled: true, maxAttempts: 1, baseBackoffMs: 1 };
const commandNames = ["help", "dusk", "duskit", "transfer-hub", "base-contest", "announce", "sync", "link", "permission", "dusk-admin"];
const commands = commandNames.map((name) => ({ name }));
/** What an ordinary public server gets from `commands`. */
const safeNames = ["help", "dusk", "announce", "link"];
const pilotNames = ["help", "dusk", "duskit", "transfer-hub", "base-contest", "announce", "link", "permission"];
const noApproval = async () => false as const;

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
      guildPolicyAllows: (id) => id !== bannedId, guildFeatureApproval: noApproval, commands, config, logger: {},
    });
    expect(pilot.commands.create.mock.calls.map(([command]) => command.name)).toEqual(pilotNames);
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
      refreshGuildPolicy: refreshPolicy, guildFeatureApproval: noApproval, commands, config, logger: {},
    };
    await registerAdditionalGuildCommands(input);
    expect(refreshPolicy).toHaveBeenCalledTimes(1);
    client.join(allowedGuild);
    await vi.waitFor(() => expect(allowedGuild.commands.create).toHaveBeenCalledTimes(safeNames.length));
    expect(allowedGuild.registered.map(({ name }) => name)).not.toContain("permission");
    expect(refreshPolicy).toHaveBeenCalledTimes(2);
    client.join(banned);
    await Promise.resolve();
    expect(banned.commands.create).not.toHaveBeenCalled();
  });

  it("gives an ordinary public server exactly the public baseline", async () => {
    const publicGuild = guild(otherId);
    const all = ["help", "announce", "dusk", "link", "accounts", "todo", "remindme", "duskit", "shop", "clan", "roster",
      "permission", "developer", "transfer-hub", "base-contest", "sync"].map((name) => ({ name }));
    await registerAdditionalGuildCommands({
      client: clientFor(publicGuild).client as never, rawGuildIds: undefined, primaryId, publicRolloutEnabled: true,
      guildFeatureApproval: noApproval, commands: all, config, logger: {},
    });
    expect(publicGuild.registered.map(({ name }) => name)).toEqual(["help", "announce", "dusk", "link", "accounts", "todo", "remindme"]);
    for (const { name } of all) {
      expect([name, isAdditionalGuildCommandAllowed({
        guildId: otherId, commandName: name, primaryId, pilotGuildIds: testId, publicEnabled: true,
        guildPolicyAllows: () => true, featureAllows: () => false,
      })]).toEqual([name, publicGuild.registered.some((command) => command.name === name)]);
    }
  });

  it("deletes stale copies of moved commands from a server that is no longer entitled", async () => {
    const moved = ["duskit", "shop", "clan", "roster", "permission", "developer", "transfer-hub", "base-contest"];
    const stale = guild(otherId, [...moved, "unrelated"]);
    await registerAdditionalGuildCommands({
      client: clientFor(stale).client as never, rawGuildIds: testId, primaryId, publicRolloutEnabled: true,
      guildFeatureApproval: noApproval, commands, config, logger: {},
    });
    for (const command of stale.registered) {
      if (moved.includes(command.name)) expect(command.delete).toHaveBeenCalledOnce();
    }
    expect(stale.registered.find(({ name }) => name === "unrelated")?.delete).not.toHaveBeenCalled();
  });

  it("adds a gated command where its approval gate allows, and leaves it alone when the gate is unreadable", async () => {
    const approved = guild(otherId), unknown = guild(bannedId, ["transfer-hub", "base-contest"]);
    await registerAdditionalGuildCommands({
      client: clientFor(approved, unknown).client as never, rawGuildIds: undefined, primaryId, publicRolloutEnabled: true,
      guildFeatureApproval: async (id) => (id === otherId ? true : null), commands, config, logger: {},
    });
    expect(approved.registered.map(({ name }) => name)).toEqual(expect.arrayContaining(["transfer-hub", "base-contest"]));
    expect(unknown.commands.create.mock.calls.map(([command]) => command.name)).toEqual(safeNames);
    for (const command of unknown.registered) expect(command.delete).not.toHaveBeenCalled();
  });

  it("uses the base contest and transfer scope settings as the default gates", async () => {
    vi.stubEnv("BASE_CONTEST_TEST_GUILD_ID", otherId);
    expect(await guildFeatureApproval(otherId, "base-contest")).toBe(true);
    expect(await guildFeatureApproval(bannedId, "base-contest")).toBe(false);
    const base = { primaryId, pilotGuildIds: undefined, publicEnabled: true, guildPolicyAllows: () => true, commandName: "base-contest" };
    expect(isAdditionalGuildCommandAllowed({ ...base, guildId: otherId })).toBe(true);
    expect(isAdditionalGuildCommandAllowed({ ...base, guildId: bannedId })).toBe(false);
    vi.unstubAllEnvs();
  });

  it("lists the transfer hub only where its scope allows, and treats unreadable settings as unknown", async () => {
    const authority = vi.spyOn(economySettings, "getDuskGuildEconomyAuthority").mockResolvedValue({ source: "legacy" });
    vi.stubEnv("GUILD_ID", primaryId);
    vi.stubEnv("DUSK_PUBLIC_GUILD_COMMANDS", "true");
    vi.stubEnv("DISCORD_TEST_COMMAND_GUILD_IDS", testId);
    vi.stubEnv("DUSK_TRANSFER_GUILD_CLANS", `${otherId}=#PY2QGLV,#QGRJ2PY`);
    expect(await isCurrentAdditionalGuildCommandListed(otherId, "transfer-hub")).toBe(true);
    expect(await isCurrentAdditionalGuildCommandListed(bannedId, "transfer-hub")).toBe(false);
    expect(await isCurrentAdditionalGuildCommandListed(testId, "transfer-hub")).toBe(true);
    authority.mockResolvedValue({ source: "unavailable" });
    expect(await guildFeatureApproval(otherId, "transfer-hub")).toBeNull();
    authority.mockRestore();
    vi.unstubAllEnvs();
  });

  const economy = (patch: Partial<ReturnType<typeof economySettings.defaultDuskGuildEconomyConfig>>) =>
    ({ source: "database" as const, config: { ...economySettings.defaultDuskGuildEconomyConfig(otherId), ...patch } });

  it("offers /duskit to a public server only while its Duskits settings are on", async () => {
    const authority = vi.spyOn(economySettings, "getDuskGuildEconomyAuthority").mockResolvedValue(economy({}));
    const off = economySettings.defaultDuskGuildEconomyConfig(otherId);
    expect(await guildFeatureApproval(otherId, "duskit")).toBe(false);
    for (const on of [
      economy({ earning: { ...off.earning, enabled: true } }),
      economy({ market: { ...off.market, mode: "held" } }),
      economy({ transfer: { ...off.transfer, mode: "preview" } }),
    ]) {
      authority.mockResolvedValue(on);
      expect(await guildFeatureApproval(otherId, "duskit")).toBe(true);
    }
    authority.mockResolvedValue({ source: "unavailable" });
    expect(await guildFeatureApproval(otherId, "duskit")).toBeNull();
    authority.mockRestore();
  });

  it("lets a public server's /duskit reach its handler, and never registers or deletes it on unknown settings", async () => {
    const approved = guild(otherId), off = guild(bannedId, ["duskit"]), pilot = guild(testId);
    await registerAdditionalGuildCommands({
      client: clientFor(approved, off, pilot).client as never, rawGuildIds: testId, primaryId, publicRolloutEnabled: true,
      guildFeatureApproval: async (id, name) => name === "duskit" && id === otherId, commands, config, logger: {},
    });
    expect(approved.registered.map(({ name }) => name)).toContain("duskit");
    expect(off.registered.find(({ name }) => name === "duskit")?.delete).toHaveBeenCalledOnce();
    expect(pilot.registered.map(({ name }) => name)).toContain("duskit");

    const unknown = guild(otherId, ["duskit"]), fresh = guild(bannedId);
    await registerAdditionalGuildCommands({
      client: clientFor(unknown, fresh).client as never, rawGuildIds: undefined, primaryId, publicRolloutEnabled: true,
      guildFeatureApproval: async () => null, commands, config, logger: {},
    });
    expect(unknown.registered[0]?.delete).not.toHaveBeenCalled();
    expect(fresh.registered.map(({ name }) => name)).not.toContain("duskit");

    // The synchronous gate admits it; the handler refuses where Duskits are off.
    const gate = { primaryId, pilotGuildIds: testId, publicEnabled: true, guildPolicyAllows: () => true, commandName: "duskit" };
    expect(isAdditionalGuildCommandAllowed({ ...gate, guildId: otherId })).toBe(true);
    expect(isAdditionalGuildCommandAllowed({ ...gate, guildId: otherId, publicEnabled: false })).toBe(false);
  });

  it("hides whole admin-only commands from members outside the primary server only", async () => {
    const pilot = guild(testId);
    const payloads = ["help", "announce", "dusk", "clan", "permission", "transfer-hub"].map((name) => ({ name }));
    await registerAdditionalGuildCommands({
      client: clientFor(pilot).client as never, rawGuildIds: testId, primaryId, commands: payloads, config, logger: {},
    });
    const hidden = pilot.commands.create.mock.calls.map(([command]) => command as any)
      .filter((command) => command.default_member_permissions !== undefined)
      .map((command) => [command.name, command.default_member_permissions]);
    expect(hidden).toEqual([["dusk", "8"], ["clan", "8"]]);
    expect(payloads.every((command) => !("default_member_permissions" in command))).toBe(true);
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
    expect(isAdditionalGuildCommandAllowed({ ...base, guildId: testId, commandName: "permission" })).toBe(true);
    expect(isAdditionalGuildCommandAllowed({ ...base, guildId: otherId, commandName: "help", publicEnabled: false, pilotGuildIds: undefined })).toBe(false);
  });

  it("does not claim a registration succeeded after a Discord create failure", async () => {
    const blocked = guild(otherId);
    blocked.commands.create.mockRejectedValueOnce(new Error("Missing Access"));
    const logger = { warn: vi.fn() };
    await registerAdditionalGuildCommands({
      client: clientFor(blocked).client as never, rawGuildIds: undefined, primaryId,
      publicRolloutEnabled: true, guildPolicyAllows: () => true, guildFeatureApproval: noApproval, commands, config, logger,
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

  describe("/permission is pilot-only", () => {
    const allowed = () => true;
    const gate = (guildId: string, over: Partial<Parameters<typeof isAdditionalGuildCommandAllowed>[0]> = {}) =>
      isAdditionalGuildCommandAllowed({
        guildId, commandName: "permission", primaryId, pilotGuildIds: testId, publicEnabled: false,
        guildPolicyAllows: allowed, ...over,
      });

    it("denies a guild that only the public rollout reaches, with or without the flag", () => {
      expect(gate(otherId, { publicEnabled: true })).toBe(false);
      expect(gate(otherId, { publicEnabled: false })).toBe(false);
      expect(gate(otherId, { publicEnabled: true, commandName: "help" })).toBe(true);
    });

    it("allows an opted-in guild, the primary guild, and nothing else", () => {
      expect(gate(testId)).toBe(true);
      expect(gate(testId, { publicEnabled: true })).toBe(true);
      expect(gate(primaryId, { pilotGuildIds: undefined })).toBe(true);
      expect(gate("")).toBe(false);
      expect(gate(testId, { commandName: "permission-admin" })).toBe(false);
    });

    it("denies a pilot that was removed from the list or denied by the platform policy", () => {
      expect(gate(testId, { pilotGuildIds: otherId, publicEnabled: true })).toBe(false);
      expect(gate(testId, { pilotGuildIds: undefined })).toBe(false);
      expect(gate(testId, { guildPolicyAllows: (id) => id !== testId })).toBe(false);
    });

    it("routes the list paginator controls through the same gate", () => {
      expect(additionalSafeComponentCommand("fwa-dashboard-status")).toBe("sync");
      expect(additionalSafeComponentCommand("permission-list-prev")).toBe("permission");
      expect(additionalSafeComponentCommand("permission-list-next")).toBe("permission");
      expect(additionalSafeComponentCommand("accounts:1:refresh")).toBe("accounts");
      expect(additionalSafeComponentCommand("permission-list-other")).toBeUndefined();
    });

    it("registers it only in pilot guilds and removes a stale copy from non-pilot guilds", async () => {
      const pilot = guild(testId), stale = guild(otherId, ["permission", "help", "unrelated"]), fresh = guild(bannedId);
      await registerAdditionalGuildCommands({
        client: clientFor(pilot, stale, fresh).client as never, rawGuildIds: testId, primaryId,
        publicRolloutEnabled: true, guildPolicyAllows: (id) => id !== bannedId, guildFeatureApproval: noApproval, commands, config, logger: {},
      });
      expect(pilot.registered.map(({ name }) => name)).toContain("permission");
      const permission = stale.registered.find(({ name }) => name === "permission");
      expect(permission?.delete).toHaveBeenCalledOnce();
      expect(stale.registered.find(({ name }) => name === "unrelated")?.delete).not.toHaveBeenCalled();
      expect(stale.registered.find(({ name }) => name === "help")?.delete).not.toHaveBeenCalled();
      expect(stale.commands.create.mock.calls.map(([command]) => command.name)).not.toContain("permission");
      expect(fresh.commands.create).not.toHaveBeenCalled();
    });

    it("keeps a denied guild untouched and does nothing without a pilot or public setting", async () => {
      const denied = guild(testId, ["permission"]);
      await registerAdditionalGuildCommands({
        client: clientFor(denied).client as never, rawGuildIds: testId, primaryId,
        guildPolicyAllows: () => false, commands, config, logger: {},
      });
      expect(denied.commands.create).not.toHaveBeenCalled();
      expect(denied.registered[0]?.delete).not.toHaveBeenCalled();
    });

    it("revokes it with the safe commands from non-pilot guilds but not from a pilot", async () => {
      const publicGuild = guild(otherId, ["permission", "help"]), pilot = guild(testId, ["permission"]);
      await registerAdditionalGuildCommands({
        client: clientFor(publicGuild, pilot).client as never, rawGuildIds: testId, primaryId,
        publicRevocationRequested: true, guildPolicyAllows: () => true, commands, config, logger: {},
      });
      expect(publicGuild.registered.find(({ name }) => name === "permission")?.delete).toHaveBeenCalledOnce();
      expect(pilot.registered.find(({ name }) => name === "permission")?.delete).not.toHaveBeenCalled();
    });
  });

  describe("/clan outside the primary server", () => {
    const fwaClan = { name: "clan", description: "FWA", options: [{ name: "configure" }, { name: "cwl-tags" }] };

    it("registers only the server clan list in pilot guilds, never the FWA options", async () => {
      const primary = guild(primaryId), pilot = guild(testId), publicGuild = guild(otherId, ["clan"]);
      await registerAdditionalGuildCommands({
        client: clientFor(primary, pilot, publicGuild).client as never, rawGuildIds: testId, primaryId,
        publicRolloutEnabled: true, guildFeatureApproval: noApproval, commands: [...commands, fwaClan], config, logger: {},
      });
      const registered = pilot.commands.create.mock.calls.map(([command]) => command).find(({ name }) => name === "clan") as any;
      expect(registered.options.map((option: { name: string }) => option.name)).toEqual(["add", "remove", "rewards", "list", "points", "cwl", "raids", "health"]);
      expect(publicGuild.commands.create.mock.calls.map(([command]) => command.name)).not.toContain("clan");
      // A leftover copy is removed from a server that is not a pilot.
      expect(publicGuild.registered.find(({ name }) => name === "clan")?.delete).toHaveBeenCalled();
    });

    it("offers no role targets for the FWA command of the same name", () => {
      vi.stubEnv("GUILD_ID", primaryId);
      expect(getPermissionTargetsForGuild(testId).filter((target) => target.startsWith("clan"))).toEqual([]);
      expect(getPermissionTargetsForGuild(primaryId)).toContain("clan:configure");
      vi.unstubAllEnvs();
    });

    it("routes /clan to the server clan list everywhere but the primary server", () => {
      vi.stubEnv("GUILD_ID", primaryId);
      expect(resolveSlashCommand("clan", testId)).toBe(GuildClanCommand);
      expect(resolveSlashCommand("clan", primaryId)).toBe(TrackedClan);
      vi.unstubAllEnvs();
    });
  });

  describe("/link and /accounts outside the primary server", () => {
    it("registers only the own-account options in pilot and public guilds", async () => {
      const primary = guild(primaryId), pilot = guild(testId), publicGuild = guild(otherId);
      await registerAdditionalGuildCommands({
        client: clientFor(primary, pilot, publicGuild).client as never, rawGuildIds: testId, primaryId,
        publicRolloutEnabled: true, guildFeatureApproval: noApproval,
        commands: [...commands.filter(({ name }) => name !== "link"), { name: "link", description: "primary", options: [{ name: "create" }, { name: "sync-clashperk" }] }, { name: "accounts", options: [{ name: "tag" }, { name: "discord-id" }] }] as never,
        config, logger: {},
      });
      for (const server of [pilot, publicGuild]) {
        const created = server.commands.create.mock.calls.map(([command]) => command as any);
        const link = created.find(({ name }) => name === "link");
        expect(link.options.map((option: any) => option.name)).toEqual(["create", "verify", "status", "delete"]);
        expect(link.options[0].options.map((option: any) => option.name)).toEqual(["player-tag"]);
        expect(created.find(({ name }) => name === "accounts").options.map((option: any) => option.name)).toEqual(["visibility"]);
      }
    });

    const runCreate = async (outcome: playerLinks.PlayerLinkCreateOutcome) => {
      const create = vi.spyOn(playerLinks, "createPlayerLink").mockResolvedValue({
        outcome, playerTag: "#PY2QGLV", discordUserId: "900000000000000009", existingDiscordUserId: "800000000000000008",
      });
      const editReply = vi.fn(), getUser = vi.fn(() => ({ id: "700000000000000007" }));
      await GuildLinkCommand.run({} as never, {
        user: { id: "900000000000000009" },
        options: { getSubcommand: () => "create", getString: () => "#PY2QGLV", getUser },
        deferReply: vi.fn(), editReply,
      } as never, {} as never);
      return { create, getUser, reply: String(editReply.mock.calls[0]?.[0]) };
    };

    it("creates a tag-only link for the member's own account, never for a chosen user", async () => {
      const { create, getUser, reply } = await runCreate("created");
      expect(create).toHaveBeenCalledWith({ playerTag: "#PY2QGLV", targetDiscordUserId: "900000000000000009", selfService: true });
      expect(getUser).not.toHaveBeenCalled();
      expect(reply).toContain("#PY2QGLV");
      create.mockRestore();
    });

    it("does not reveal who holds a tag that someone else already linked", async () => {
      const { create, reply } = await runCreate("already_linked_to_other_user");
      expect(reply).toContain("/link verify");
      expect(reply).not.toContain("800000000000000008");
      create.mockRestore();
    });

    it("limits how often one member can try to link, without affecting others", async () => {
      const create = vi.spyOn(playerLinks, "createPlayerLink").mockResolvedValue({ outcome: "invalid_tag", playerTag: "" } as never);
      const attempt = async (userId: string) => {
        const editReply = vi.fn();
        await GuildLinkCommand.run({} as never, {
          user: { id: userId }, options: { getSubcommand: () => "create", getString: () => "#PYLQG" },
          deferReply: vi.fn(), editReply,
        } as never, {} as never);
        return String(editReply.mock.calls[0]?.[0]);
      };
      for (let i = 0; i < 10; i += 1) await attempt("600000000000000006");
      expect(await attempt("600000000000000006")).toContain("Too many link attempts");
      expect(create).toHaveBeenCalledTimes(10);
      await attempt("610000000000000006");
      expect(create).toHaveBeenCalledTimes(11);
      create.mockRestore();
    });

    it("routes to the server variants and offers no primary-only permission targets", () => {
      vi.stubEnv("GUILD_ID", primaryId);
      expect(resolveSlashCommand("link", testId)).toBe(GuildLinkCommand);
      expect(resolveSlashCommand("accounts", testId)).toBe(GuildAccountsCommand);
      expect(resolveSlashCommand("link", primaryId)).not.toBe(GuildLinkCommand);
      const targets = getPermissionTargetsForGuild(testId);
      expect(targets).toContain("link:verify");
      expect(targets).toContain("link:create");
      for (const target of ["link:delete:admin", "link:sync-clashperk", "accounts:add-weight"]) {
        expect(targets).not.toContain(target);
      }
    });

    it("never lets an administrator of another server remove someone else's link", async () => {
      const remove = vi.spyOn(playerLinks, "deletePlayerLink").mockResolvedValue({ outcome: "not_owner", playerTag: "#PY2QGLV" });
      const editReply = vi.fn();
      await GuildLinkCommand.run({} as never, {
        user: { id: "900000000000000009" },
        memberPermissions: { has: () => true },
        options: { getSubcommand: () => "delete", getString: () => "#PY2QGLV" },
        deferReply: vi.fn(), editReply,
      } as never, {} as never);
      expect(remove).toHaveBeenCalledWith({ playerTag: "#PY2QGLV", requestingDiscordUserId: "900000000000000009", allowAdminDelete: false });
      expect(editReply).toHaveBeenCalledWith("#PY2QGLV is not linked to your account.");
    });
  });
});
