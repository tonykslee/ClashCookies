import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CommandRole } from "../src/commands/CommandRole";
import { CommandPermissionService } from "../src/services/CommandPermissionService";

const LEADER_ROLE = "111111111111111111";
const FIRST_ROLE = "222222222222222222";
const SECOND_ROLE = "333333333333333333";

beforeEach(() => {
  // These scenarios run in the configured server; other servers are covered by the PostgreSQL scope suite.
  vi.stubEnv("GUILD_ID", "guild-1");
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function buildSettings(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial));
  return {
    get: vi.fn(async (key: string) => values.get(key) ?? null),
    set: vi.fn(async (key: string, value: string) => {
      values.set(key, value);
    }),
    delete: vi.fn(async (key: string) => {
      values.delete(key);
    }),
    values,
  };
}

function buildInteraction(input?: { roleIds?: string[]; isAdmin?: boolean }) {
  return {
    guildId: "guild-1",
    user: { id: "user-1" },
    inGuild: vi.fn().mockReturnValue(true),
    memberPermissions: {
      has: vi.fn().mockReturnValue(Boolean(input?.isAdmin)),
    },
    member: {
      roles: {
        cache: new Map((input?.roleIds ?? []).map((id) => [id, { id }])),
      },
    },
  } as any;
}

describe("additive command permission management", () => {
  it("offers fwa:mail:send in permission target autocomplete", async () => {
    const respond = vi.fn(async () => undefined);
    await CommandRole.autocomplete!({
      guildId: "guild-1",
      options: {
        getFocused: vi.fn().mockReturnValue({ name: "command", value: "fwa:mail" }),
      },
      respond,
    } as any);

    expect(respond).toHaveBeenCalledWith([
      { name: "fwa:mail:send", value: "fwa:mail:send" },
    ]);
  });

  it("adds a role while preserving FWA Leader and Administrator access", async () => {
    const settings = buildSettings({ [`fwa_leader_role:guild-1`]: LEADER_ROLE });
    const service = new CommandPermissionService(settings as any);

    await expect(service.addRoleAccess("autorole:refresh", FIRST_ROLE, "guild-1")).resolves.toMatchObject({
      outcome: "added",
    });
    await expect(
      service.canUseAnyTarget(["autorole:refresh"], buildInteraction({ roleIds: [LEADER_ROLE] })),
    ).resolves.toBe(true);
    await expect(
      service.canUseAnyTarget(["autorole:refresh"], buildInteraction({ roleIds: [FIRST_ROLE] })),
    ).resolves.toBe(true);
    await expect(
      service.canUseAnyTarget(["autorole:refresh"], buildInteraction({ isAdmin: true })),
    ).resolves.toBe(true);
    expect(settings.values.get("command_roles:autorole:refresh")).toBeUndefined();
    expect(settings.values.get("command_roles_additions:autorole:refresh")).toBe(FIRST_ROLE);
  });

  it("supports successive additive grants and is idempotent", async () => {
    const settings = buildSettings();
    const service = new CommandPermissionService(settings as any);

    await expect(service.addRoleAccess("roster:manage", FIRST_ROLE, "guild-1")).resolves.toMatchObject({
      outcome: "added",
    });
    await expect(service.addRoleAccess("roster:manage", SECOND_ROLE, "guild-1")).resolves.toMatchObject({
      outcome: "added",
    });
    await expect(service.addRoleAccess("roster:manage", FIRST_ROLE, "guild-1")).resolves.toMatchObject({
      outcome: "already_allowed",
    });

    await expect(
      service.canUseAnyTarget(["roster:manage"], buildInteraction({ roleIds: [FIRST_ROLE] })),
    ).resolves.toBe(true);
    await expect(
      service.canUseAnyTarget(
        ["roster:manage"],
        buildInteraction({ roleIds: [FIRST_ROLE, SECOND_ROLE] }),
      ),
    ).resolves.toBe(true);
    expect(settings.values.get("command_roles_additions:roster:manage")).toBe(
      `${FIRST_ROLE},${SECOND_ROLE}`,
    );
  });

  it("removes only the selected additive role and never revokes Administrator", async () => {
    const settings = buildSettings();
    const service = new CommandPermissionService(settings as any);
    await service.addRoleAccess("roster:manage", FIRST_ROLE, "guild-1");
    await service.addRoleAccess("roster:manage", SECOND_ROLE, "guild-1");

    await expect(service.removeRoleAccess("roster:manage", FIRST_ROLE, "guild-1")).resolves.toMatchObject({
      outcome: "removed",
    });
    await expect(
      service.canUseAnyTarget(["roster:manage"], buildInteraction({ roleIds: [FIRST_ROLE] })),
    ).resolves.toBe(false);
    await expect(
      service.canUseAnyTarget(["roster:manage"], buildInteraction({ roleIds: [SECOND_ROLE] })),
    ).resolves.toBe(true);
    await expect(
      service.canUseAnyTarget(["roster:manage"], buildInteraction({ isAdmin: true })),
    ).resolves.toBe(true);
  });

  it("keeps a user allowed through a separate role after removing another role", async () => {
    const settings = buildSettings();
    const service = new CommandPermissionService(settings as any);
    await service.addRoleAccess("roster:manage", FIRST_ROLE, "guild-1");
    await service.addRoleAccess("roster:manage", SECOND_ROLE, "guild-1");

    await service.removeRoleAccess("roster:manage", FIRST_ROLE, "guild-1");

    await expect(
      service.canUseAnyTarget(
        ["roster:manage"],
        buildInteraction({ roleIds: [FIRST_ROLE, SECOND_ROLE] }),
      ),
    ).resolves.toBe(true);
  });

  it("keeps public commands public when adding and supports removing/restoring a default role", async () => {
    const settings = buildSettings();
    const service = new CommandPermissionService(settings as any);

    await expect(service.addRoleAccess("help", FIRST_ROLE, "guild-1")).resolves.toMatchObject({
      outcome: "already_allowed",
    });
    await expect(
      service.canUseAnyTarget(["help"], buildInteraction({ roleIds: [SECOND_ROLE] })),
    ).resolves.toBe(true);

    await expect(service.removeRoleAccess("help", FIRST_ROLE, "guild-1")).resolves.toMatchObject({
      outcome: "excluded",
    });
    await expect(
      service.canUseAnyTarget(["help"], buildInteraction({ roleIds: [FIRST_ROLE] })),
    ).resolves.toBe(false);
    await expect(
      service.canUseAnyTarget(["help"], buildInteraction({ roleIds: [SECOND_ROLE] })),
    ).resolves.toBe(true);

    await expect(service.addRoleAccess("help", FIRST_ROLE, "guild-1")).resolves.toMatchObject({
      outcome: "restored",
    });
    await expect(
      service.canUseAnyTarget(["help"], buildInteraction({ roleIds: [FIRST_ROLE] })),
    ).resolves.toBe(true);
    expect(settings.values.get("command_roles_additions:help")).toBeUndefined();
  });

  it("removes and restores the configured FWA Leader default role", async () => {
    const settings = buildSettings({ [`fwa_leader_role:guild-1`]: LEADER_ROLE });
    const service = new CommandPermissionService(settings as any);

    await expect(service.removeRoleAccess("autorole:refresh", LEADER_ROLE, "guild-1")).resolves.toMatchObject({
      outcome: "excluded",
    });
    await expect(
      service.canUseAnyTarget(["autorole:refresh"], buildInteraction({ roleIds: [LEADER_ROLE] })),
    ).resolves.toBe(false);
    await expect(service.addRoleAccess("autorole:refresh", LEADER_ROLE, "guild-1")).resolves.toMatchObject({
      outcome: "restored",
    });
    await expect(
      service.canUseAnyTarget(["autorole:refresh"], buildInteraction({ roleIds: [LEADER_ROLE] })),
    ).resolves.toBe(true);
  });

  it("preserves a legacy restrictive whitelist and does not widen after its last role is removed", async () => {
    const settings = buildSettings({ [`command_roles:roster:manage`]: FIRST_ROLE });
    const service = new CommandPermissionService(settings as any);

    await expect(service.addRoleAccess("roster:manage", SECOND_ROLE, "guild-1")).resolves.toMatchObject({
      outcome: "added",
    });
    expect(settings.values.get("command_roles:roster:manage")).toBe(`${FIRST_ROLE},${SECOND_ROLE}`);
    await expect(service.removeRoleAccess("roster:manage", FIRST_ROLE, "guild-1")).resolves.toMatchObject({
      outcome: "removed",
    });
    await expect(service.removeRoleAccess("roster:manage", SECOND_ROLE, "guild-1")).resolves.toMatchObject({
      outcome: "removed",
    });
    expect(settings.values.get("command_roles:roster:manage")).toBeUndefined();
    expect(settings.values.get("command_roles_restrictive:roster:manage")).toBe("1");
    await expect(
      service.canUseAnyTarget(["roster:manage"], buildInteraction({ roleIds: [FIRST_ROLE] })),
    ).resolves.toBe(false);
    await expect(service.getPolicySummary("roster:manage", "guild-1")).resolves.toContain(
      "Legacy restrictive whitelist",
    );

    await expect(service.addRoleAccess("roster:manage", FIRST_ROLE, "guild-1")).resolves.toMatchObject({
      outcome: "added",
    });
    await expect(
      service.canUseAnyTarget(["roster:manage"], buildInteraction({ roleIds: [FIRST_ROLE] })),
    ).resolves.toBe(true);
  });

  it("keeps child policy precedence while retaining roster:ping inheritance and additive grants", async () => {
    const settings = buildSettings({ [`command_roles:roster:manage`]: FIRST_ROLE });
    const service = new CommandPermissionService(settings as any);

    await expect(
      service.canUseAnyTarget(["roster:ping", "roster:manage"], buildInteraction({ roleIds: [FIRST_ROLE] })),
    ).resolves.toBe(true);
    await service.addRoleAccess("roster:ping", SECOND_ROLE, "guild-1");
    await expect(
      service.canUseAnyTarget(["roster:ping", "roster:manage"], buildInteraction({ roleIds: [FIRST_ROLE] })),
    ).resolves.toBe(true);
    await expect(
      service.canUseAnyTarget(["roster:ping", "roster:manage"], buildInteraction({ roleIds: [SECOND_ROLE] })),
    ).resolves.toBe(true);

    const explicitPing = buildSettings({
      [`command_roles:roster:manage`]: FIRST_ROLE,
      [`command_roles:roster:ping`]: SECOND_ROLE,
    });
    const explicitService = new CommandPermissionService(explicitPing as any);
    await expect(
      explicitService.canUseAnyTarget(["roster:ping", "roster:manage"], buildInteraction({ roleIds: [FIRST_ROLE] })),
    ).resolves.toBe(false);
    await expect(
      explicitService.canUseAnyTarget(["roster:ping", "roster:manage"], buildInteraction({ roleIds: [SECOND_ROLE] })),
    ).resolves.toBe(true);
  });

  it("preserves restrictive parent defaults when a child target is public", async () => {
    const settings = buildSettings();
    const service = new CommandPermissionService(settings as any);

    await expect(
      service.canUseAnyTarget(["help", "roster:manage"], buildInteraction({ roleIds: [FIRST_ROLE] })),
    ).resolves.toBe(false);
    await expect(
      service.canUseAnyTarget(["help", "roster:manage"], buildInteraction({ isAdmin: true })),
    ).resolves.toBe(true);
  });

  it("lets a child-specific grant override an inherited parent exclusion and lists the same policy", async () => {
    const settings = buildSettings({
      [`command_roles_exclusions:sync`]: FIRST_ROLE,
    });
    const service = new CommandPermissionService(settings as any);

    await expect(
      service.addRoleAccess("sync:retrospective", FIRST_ROLE, "guild-1"),
    ).resolves.toMatchObject({ outcome: "added" });
    await expect(
      service.canUseAnyTarget(
        ["sync:retrospective", "sync"],
        buildInteraction({ roleIds: [FIRST_ROLE] }),
      ),
    ).resolves.toBe(true);
    await expect(
      service.getPolicySummary("sync:retrospective", "guild-1"),
    ).resolves.toEqual(expect.stringContaining(`Explicitly added roles: <@&${FIRST_ROLE}>`));
    await expect(
      service.getPolicySummary("sync:retrospective", "guild-1"),
    ).resolves.toEqual(expect.stringContaining(`Excluded roles/defaults: <@&${FIRST_ROLE}>`));
  });

  it("does not let an excluded role deny a separate child grant", async () => {
    const settings = buildSettings({
      [`command_roles_exclusions:sync`]: FIRST_ROLE,
      [`command_roles_additions:sync:retrospective`]: SECOND_ROLE,
    });
    const service = new CommandPermissionService(settings as any);

    await expect(
      service.canUseAnyTarget(
        ["sync:retrospective", "sync"],
        buildInteraction({ roleIds: [FIRST_ROLE, SECOND_ROLE] }),
      ),
    ).resolves.toBe(true);
  });

  it("does not let a restrictive child policy fall through to its parent", async () => {
    const settings = buildSettings({
      [`command_roles:roster:manage`]: FIRST_ROLE,
      [`command_roles:roster:ping`]: SECOND_ROLE,
    });
    const service = new CommandPermissionService(settings as any);

    await expect(
      service.canUseAnyTarget(
        ["roster:ping", "roster:manage"],
        buildInteraction({ roleIds: [FIRST_ROLE] }),
      ),
    ).resolves.toBe(false);
    await expect(
      service.canUseAnyTarget(
        ["roster:ping", "roster:manage"],
        buildInteraction({ roleIds: [SECOND_ROLE] }),
      ),
    ).resolves.toBe(true);
    await expect(
      service.getPolicySummary("roster:ping", "guild-1"),
    ).resolves.toEqual(expect.stringContaining("Legacy restrictive whitelist"));
  });

  it("resolves concise add-response roles from the effective default and grants", async () => {
    const settings = buildSettings();
    const service = new CommandPermissionService(settings as any);

    await expect(
      service.getEffectiveAllowedRoleSummary("link:embed", "guild-1"),
    ).resolves.toEqual({ everyone: false, roleIds: [], excludedRoleIds: [] });

    await service.addRoleAccess("link:embed", FIRST_ROLE, "guild-1");
    await expect(
      service.getEffectiveAllowedRoleSummary("link:embed", "guild-1"),
    ).resolves.toEqual({ everyone: false, roleIds: [FIRST_ROLE], excludedRoleIds: [] });
  });

  it("includes inherited and FWA Leader grants while filtering restrictive exclusions", async () => {
    const settings = buildSettings({
      [`fwa_leader_role:guild-1`]: LEADER_ROLE,
      [`command_roles:roster:manage`]: FIRST_ROLE,
      [`command_roles_additions:roster:manage`]: SECOND_ROLE,
      [`command_roles_exclusions:roster:manage`]: SECOND_ROLE,
      [`command_roles_exclusions:autorole:refresh`]: LEADER_ROLE,
    });
    const service = new CommandPermissionService(settings as any);

    await expect(
      service.getEffectiveAllowedRoleSummary("roster:ping", "guild-1"),
    ).resolves.toEqual({
      everyone: false,
      roleIds: [FIRST_ROLE, SECOND_ROLE],
      excludedRoleIds: [],
    });

    await expect(
      service.getEffectiveAllowedRoleSummary("autorole:refresh", "guild-1"),
    ).resolves.toEqual({ everyone: false, roleIds: [], excludedRoleIds: [] });
  });

  it("reports public defaults as Everyone", async () => {
    const service = new CommandPermissionService(buildSettings() as any);

    await expect(
      service.getEffectiveAllowedRoleSummary("help", "guild-1"),
    ).resolves.toEqual({ everyone: true, roleIds: [], excludedRoleIds: [] });
  });

  it("reports effective exclusions for public defaults without hiding valid grants", async () => {
    const settings = buildSettings({
      [`command_roles_exclusions:help`]: `${FIRST_ROLE},${SECOND_ROLE}`,
      [`command_roles_additions:help`]: SECOND_ROLE,
    });
    const service = new CommandPermissionService(settings as any);

    await expect(
      service.getEffectiveAllowedRoleSummary("help", "guild-1"),
    ).resolves.toEqual({
      everyone: true,
      roleIds: [],
      excludedRoleIds: [FIRST_ROLE],
    });
  });

  it("includes inherited public exclusions and lets a child grant override one", async () => {
    const settings = buildSettings({
      [`command_roles_exclusions:remindme`]: `${FIRST_ROLE},${SECOND_ROLE}`,
      [`command_roles_additions:remindme:set`]: FIRST_ROLE,
    });
    const service = new CommandPermissionService(settings as any);

    await expect(
      service.getEffectiveAllowedRoleSummary("remindme:set", "guild-1"),
    ).resolves.toEqual({
      everyone: true,
      roleIds: [],
      excludedRoleIds: [SECOND_ROLE],
    });
  });

  it("renders only the current effective allowed-role list after add", async () => {
    vi.spyOn(CommandPermissionService.prototype, "addRoleAccess").mockResolvedValue({
      roleId: FIRST_ROLE,
      outcome: "added",
      policy: {} as any,
    });
    vi.spyOn(
      CommandPermissionService.prototype,
      "getEffectiveAllowedRoleSummary",
    ).mockResolvedValue({
      everyone: false,
      roleIds: [FIRST_ROLE, SECOND_ROLE],
      excludedRoleIds: [],
    });

    const editReply = vi.fn(async () => undefined);
    const interaction = {
      guildId: "guild-1",
      commandName: "permission",
      deferred: true,
      replied: false,
      inGuild: vi.fn().mockReturnValue(true),
      deferReply: vi.fn(async () => undefined),
      editReply,
      options: {
        getSubcommand: vi.fn().mockReturnValue("add"),
        getString: vi.fn().mockReturnValue("link:embed"),
        getRole: vi.fn((name: string) =>
          name === "role" ? { id: FIRST_ROLE } : name === "role2" ? { id: SECOND_ROLE } : null,
        ),
      },
    } as any;

    await CommandRole.run({} as any, interaction, {} as any);

    expect(editReply).toHaveBeenCalledWith({
      ephemeral: true,
      content: `/link:embed\nAllowed: Administrator, <@&${FIRST_ROLE}>, <@&${SECOND_ROLE}>`,
    });
  });

  it("adds concise exclusions to a public add response", async () => {
    vi.spyOn(CommandPermissionService.prototype, "addRoleAccess").mockResolvedValue({
      roleId: FIRST_ROLE,
      outcome: "already_allowed",
      policy: {} as any,
    });
    vi.spyOn(
      CommandPermissionService.prototype,
      "getEffectiveAllowedRoleSummary",
    ).mockResolvedValue({
      everyone: true,
      roleIds: [],
      excludedRoleIds: [FIRST_ROLE, SECOND_ROLE, FIRST_ROLE],
    });

    const editReply = vi.fn(async () => undefined);
    const interaction = {
      guildId: "guild-1",
      commandName: "permission",
      deferred: true,
      replied: false,
      inGuild: vi.fn().mockReturnValue(true),
      deferReply: vi.fn(async () => undefined),
      editReply,
      options: {
        getSubcommand: vi.fn().mockReturnValue("add"),
        getString: vi.fn().mockReturnValue("help"),
        getRole: vi.fn((name: string) => (name === "role" ? { id: FIRST_ROLE } : null)),
      },
    } as any;

    await CommandRole.run({} as any, interaction, {} as any);

    expect(editReply).toHaveBeenCalledWith({
      ephemeral: true,
      content: `/help\nAllowed: Everyone\nExcluded: <@&${FIRST_ROLE}>, <@&${SECOND_ROLE}>`,
    });
  });

  it("reports the effective access for a prefix family after @everyone is removed and a role is added", async () => {
    const GUILD = "100000000000000001"; // @everyone shares the guild id
    vi.stubEnv("GUILD_ID", GUILD);
    const settings = buildSettings();
    const { SettingsService } = await import("../src/services/SettingsService");
    vi.spyOn(SettingsService.prototype, "get").mockImplementation(settings.get as any);
    vi.spyOn(SettingsService.prototype, "set").mockImplementation(settings.set as any);
    vi.spyOn(SettingsService.prototype, "delete").mockImplementation(settings.delete as any);

    const call = async (subcommand: "add" | "remove", role: string) => {
      const editReply = vi.fn(async () => undefined);
      await CommandRole.run(
        {} as any,
        {
          guildId: GUILD,
          commandName: "permission",
          deferred: true,
          replied: false,
          inGuild: vi.fn().mockReturnValue(true),
          deferReply: vi.fn(async () => undefined),
          editReply,
          options: {
            getSubcommand: vi.fn().mockReturnValue(subcommand),
            getString: vi.fn().mockReturnValue("prefix:welcome"),
            getRole: vi.fn((name: string) => (name === "role" ? { id: role } : null)),
          },
        } as any,
        {} as any,
      );
      return (editReply.mock.calls[0] as any)[0].content as string;
    };

    expect(await call("remove", GUILD)).toContain("Administrator only");
    const added = await call("add", FIRST_ROLE);
    expect(added).toBe(`!welcome commands\nAllowed: Administrator, <@&${FIRST_ROLE}>`);
    expect(await call("add", FIRST_ROLE)).toBe(added); // idempotent
    const removed = await call("remove", FIRST_ROLE);
    expect(removed).toContain("Removed explicit access");
    expect(removed).toContain("Administrator only");
    expect(await call("add", GUILD)).toBe("!welcome commands\nAllowed: Everyone");
  });
});
