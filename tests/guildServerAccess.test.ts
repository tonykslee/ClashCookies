import { beforeEach, describe, expect, it, vi } from "vitest";
import { PermissionsBitField } from "discord.js";
import { Announce } from "../src/commands/Announce";
import { GuildClanCommand } from "../src/commands/GuildClan";
import { Roster } from "../src/commands/Roster";
import {
  isCurrentAdditionalGuildCommandListed,
  registerAdditionalGuildCommands,
} from "../src/services/AdditionalGuildCommandRegistration";
import { blacklistClanService } from "../src/services/BlacklistClanService";
import { CommandPermissionService } from "../src/services/CommandPermissionService";
import { forgetBlacklistRead } from "../src/services/GuildClanHold";
import { usePlatformPolicy } from "../src/services/platformPolicy/activePolicy";
import { initialDocument } from "../src/services/platformPolicy/policyDocument";
import { rosterService } from "../src/services/RosterService";
import { GuildClanService } from "../src/services/GuildClanService";
import { guildSetupService, type GuildFeature } from "../src/services/GuildSetupService";
import { SettingsService } from "../src/services/SettingsService";

const primaryId = "123456789012345678";
const pilotId = "223456789012345678";
const publicId = "323456789012345678";
const leaderRole = "523456789012345678";
const config = { enabled: true, maxAttempts: 1, baseBackoffMs: 1 };
const ALL: GuildFeature[] = ["reports", "cwl", "raids", "ann", "points"];
const clanRow = { clanTag: "#2QG2C08UP", name: "Ours", type: "FWA" as const };

function access(patch: { turnedOn?: boolean; features?: GuildFeature[]; clanFeatures?: GuildFeature[]; leader?: string | null } = {}) {
  const features = patch.features ?? ALL;
  vi.spyOn(guildSetupService, "access").mockResolvedValue({
    turnedOn: patch.turnedOn ?? true,
    features: new Set(features),
    clanFeatures: new Map([[clanRow.clanTag, new Set(patch.clanFeatures ?? features)]]),
    leaderRoleId: patch.leader ?? null,
  });
}

beforeEach(() => {
  vi.restoreAllMocks();
  vi.stubEnv("GUILD_ID", primaryId);
  vi.stubEnv("DISCORD_TEST_COMMAND_GUILD_IDS", pilotId);
  vi.spyOn(GuildClanService.prototype, "list").mockResolvedValue([clanRow]);
});

type Registered = { name: string; delete: ReturnType<typeof vi.fn>; edit: ReturnType<typeof vi.fn>; defaultMemberPermissions?: unknown };
async function register(guildId: string, leader: string | null | undefined, preexisting: Registered[] = []) {
  const registered = [...preexisting];
  const create = vi.fn(async (_command: any) => {});
  const guild = {
    id: guildId,
    commands: { fetch: async () => ({ find: (test: (c: Registered) => boolean) => registered.find(test) }), create },
  };
  await registerAdditionalGuildCommands({
    client: { guilds: { cache: new Map([[guildId, guild]]) }, on: vi.fn() } as never,
    rawGuildIds: pilotId,
    primaryId,
    publicRolloutEnabled: true,
    guildFeatureApproval: async () => false,
    guildLeaderRole: async () => leader,
    commands: [{ name: "clan" }],
    config,
    logger: {},
  });
  return create.mock.calls.map(([command]) => command).find((command) => command.name === "clan");
}
const existing = (admin: boolean): Registered => ({
  name: "clan",
  delete: vi.fn(async () => {}),
  edit: vi.fn(async () => {}),
  defaultMemberPermissions: admin ? new PermissionsBitField(8n) : null,
});
const subcommands = (command: any): string[] => command.options.map((option: { name: string }) => option.name);

describe("/clan in public servers", () => {
  it("is listed before the server is turned on, and in /help", async () => {
    vi.stubEnv("DUSK_PUBLIC_GUILD_COMMANDS", "true");
    vi.spyOn(guildSetupService, "read").mockResolvedValue({ status: "off", clans: [], leaderRoleId: null } as never);
    expect(await register(publicId, null)).toBeDefined();
    expect(await isCurrentAdditionalGuildCommandListed(publicId, "clan")).toBe(true);
    vi.unstubAllEnvs();
  });

  it("registers without the Duskits subcommand, hidden from members while no leader role is set", async () => {
    const command = await register(publicId, null);
    expect(subcommands(command)).not.toContain("rewards");
    expect(command.default_member_permissions).toBe("8");
    expect(subcommands(await register(pilotId, null))).toContain("rewards");
  });

  it("drops the administrator default when a leader role is set, and restores it when cleared", async () => {
    expect((await register(publicId, leaderRole)).default_member_permissions).toBeNull();
    const hidden = existing(true);
    await register(publicId, leaderRole, [hidden]);
    expect(hidden.edit).toHaveBeenCalledWith(expect.objectContaining({ default_member_permissions: null }));
    const open = existing(false);
    await register(publicId, null, [open]);
    expect(open.edit).toHaveBeenCalledWith(expect.objectContaining({ default_member_permissions: "8" }));
  });

  it("leaves the visibility alone when the leader role cannot be read", async () => {
    const open = existing(false);
    await register(publicId, undefined, [open]);
    expect(open.delete).not.toHaveBeenCalled();
    expect(open.edit.mock.calls[0]?.[0]).not.toHaveProperty("default_member_permissions");
    expect((await register(publicId, undefined)).default_member_permissions).toBe("8");
  });
});

async function clan(sub: string, options: { guildId?: string; admin?: boolean; roles?: string[]; tag?: string | null } = {}) {
  const interaction = {
    guildId: options.guildId ?? publicId,
    memberPermissions: { has: () => options.admin ?? false },
    member: { roles: options.roles ?? [] },
    options: {
      getSubcommand: () => sub,
      getString: (name: string) => (name === "tag" ? (options.tag === undefined ? clanRow.clanTag : options.tag) : null),
      getInteger: () => null,
    },
    deferReply: vi.fn(),
    editReply: vi.fn(),
  };
  await GuildClanCommand.run({} as never, interaction as never, {} as never);
  return String(interaction.editReply.mock.calls.at(-1)?.[0]?.content);
}
const refused = "Only a server administrator";

describe("leader role on /clan", () => {
  it("views reports and the list but changes nothing", async () => {
    access({ leader: leaderRole, features: [] });
    expect(await clan("list", { roles: [leaderRole] })).toContain("Ours");
    for (const sub of ["health", "cwl", "raids"]) {
      expect(await clan(sub, { roles: [leaderRole] })).toContain("turned off");
    }
    for (const sub of ["add", "remove", "rewards", "points"]) {
      expect(await clan(sub, { roles: [leaderRole] })).toContain(refused);
    }
  });

  it("refuses everyone else", async () => {
    access({ leader: leaderRole });
    expect(await clan("list", { roles: ["623456789012345678"] })).toContain(refused);
    access({ leader: null });
    expect(await clan("list", { roles: [leaderRole] })).toContain(refused);
  });
});

describe("/clan where the server is not set up or a feature is off", () => {
  it("refuses a public server that is not turned on, but not a pilot", async () => {
    access({ turnedOn: false });
    expect(await clan("list", { admin: true })).toContain("/dusk setup");
    expect(await clan("list", { admin: true, guildId: pilotId })).toContain("Ours");
  });

  it("tells a pilot administrator that an added clan is not collected until Dusk is turned on", async () => {
    vi.spyOn(GuildClanService.prototype, "add").mockResolvedValue("added");
    const add = async () => {
      const interaction = {
        guildId: pilotId,
        memberPermissions: { has: () => true },
        options: {
          getSubcommand: () => "add",
          getString: (name: string) => (name === "tag" ? clanRow.clanTag : "COMPETITIVE"),
        },
        deferReply: vi.fn(),
        editReply: vi.fn(),
      };
      await GuildClanCommand.run({} as never, interaction as never, { getClan: async () => ({ name: "Ours" }) } as never);
      return String(interaction.editReply.mock.calls.at(-1)?.[0]?.content);
    };
    access({ turnedOn: false });
    const waiting = await add();
    expect(waiting).toContain("Added Ours");
    expect(waiting).toContain("run `/dusk setup` and press **Turn on Dusk**");
    access();
    expect(await add()).not.toContain("Turn on Dusk");
  });

  it("keeps Duskit rewards out of public servers", async () => {
    access();
    expect(await clan("rewards", { admin: true })).toContain("aren't available");
  });

  it("applies the server and per-clan switches", async () => {
    access({ clanFeatures: ["cwl"] });
    for (const sub of ["health", "raids", "points"]) {
      expect(await clan(sub, { admin: true })).toContain("turned off");
    }
  });
});

describe("/announce switch", () => {
  const announce = async (guildId: string) => {
    const interaction = {
      guildId,
      memberPermissions: new PermissionsBitField(32n),
      appPermissions: new PermissionsBitField(0n),
      options: { getSubcommand: () => "template", getString: () => null, getBoolean: () => null },
      deferReply: vi.fn(),
      editReply: vi.fn(),
    };
    await Announce.run({} as never, interaction as never, {} as never);
    return String(interaction.editReply.mock.calls.at(-1)?.[0]?.content);
  };

  it("is refused where announcements are off, never in the primary server", async () => {
    vi.spyOn(SettingsService.prototype, "get").mockResolvedValue(null);
    access({ features: ["reports"] });
    expect(await announce(publicId)).toContain("turned off");
    expect(await announce(primaryId)).toContain("announcement template");
  });
});

const rosterInteraction = (sub: string, options: { group?: string; strings?: Record<string, string>; roles?: string[] } = {}) => ({
  guildId: publicId,
  commandName: "roster",
  inGuild: () => true,
  user: { id: "723456789012345678" },
  member: { roles: options.roles ?? [leaderRole] },
  memberPermissions: { has: () => false },
  options: {
    getSubcommand: () => sub,
    getSubcommandGroup: () => options.group ?? null,
    getString: (name: string) => options.strings?.[name] ?? null,
    getBoolean: () => null,
    getRole: () => null,
    getUser: () => null,
    getInteger: () => null,
  },
  deferReply: vi.fn(),
  editReply: vi.fn(),
});

describe("leader role on /roster", () => {
  const can = (targets: string[], options?: { leaderRole?: boolean }) => {
    vi.spyOn(SettingsService.prototype, "get").mockResolvedValue(null);
    return new CommandPermissionService().canUseAnyTarget(targets, rosterInteraction("manage") as never, options);
  };

  it("manages rosters but not roster settings or other commands", async () => {
    access({ leader: leaderRole });
    for (const target of ["create", "post", "ping", "manage", "edit", "delete", "report", "refresh"]) {
      expect([target, await can([`roster:${target}`])]).toEqual([target, true]);
    }
    for (const target of ["roster:set", "roster:reset", "clan:remove", "permission:add"]) {
      expect([target, await can([target])]).toEqual([target, false]);
    }
    expect(await can(["roster:manage"], { leaderRole: false })).toBe(false);
    access({ leader: null });
    expect(await can(["roster:manage"])).toBe(false);
  });

  const run = async (interaction: ReturnType<typeof rosterInteraction>) => {
    await Roster.run({} as never, interaction as never, {} as never);
    return String(interaction.editReply.mock.calls.at(-1)?.[0]);
  };

  it("cannot attach a Discord role or change delayed signup roles", async () => {
    access({ leader: leaderRole });
    vi.spyOn(SettingsService.prototype, "get").mockResolvedValue(null);
    for (const sub of ["create", "edit"]) {
      expect(await run(rosterInteraction(sub, { strings: { roster_role: leaderRole } }))).toContain("administrator");
    }
    expect(await run(rosterInteraction("add", { group: "delayed-signup-role" }))).toContain("permission");
  });

  it("is refused while CWL is off", async () => {
    access({ features: ["reports"] });
    expect(await run(rosterInteraction("list"))).toContain("turned off");
  });
});

describe("/roster and a held clan", () => {
  it("links no new or edited roster to it", async () => {
    access({ leader: leaderRole });
    vi.spyOn(SettingsService.prototype, "get").mockResolvedValue(null);
    vi.spyOn(blacklistClanService, "listBlacklistClans").mockResolvedValue([{ clanTag: clanRow.clanTag } as never]);
    forgetBlacklistRead();
    usePlatformPolicy({
      current: () => ({ managed: true, version: 1, document: initialDocument() }),
      decide: () => "allowed",
      offers: () => true,
    } as never);
    vi.spyOn(rosterService, "findGuildRosterById").mockResolvedValue({ id: "r", guildId: publicId, rosterType: "CWL" } as never);
    try {
      for (const sub of ["create", "edit"]) {
        const interaction = rosterInteraction(sub, { strings: { clan: clanRow.clanTag, roster: "r" } });
        await Roster.run({} as never, interaction as never, {} as never);
        expect([sub, interaction.editReply.mock.calls.at(-1)?.[0]]).toEqual([sub, "Dusk isn't running for this clan right now."]);
      }
    } finally {
      usePlatformPolicy(null);
    }
  });
});
