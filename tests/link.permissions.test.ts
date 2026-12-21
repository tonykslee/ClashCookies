import { describe, expect, it, vi } from "vitest";
import {
  COMMAND_PERMISSION_TARGETS,
  CommandPermissionService,
} from "../src/services/CommandPermissionService";

function buildInteraction(input?: { isAdmin?: boolean; roleIds?: string[] }) {
  const roleIds = input?.roleIds ?? [];
  return {
    guildId: "guild-1",
    user: { id: "user-1" },
    inGuild: vi.fn().mockReturnValue(true),
    memberPermissions: {
      has: vi.fn().mockReturnValue(Boolean(input?.isAdmin)),
    },
    member: {
      roles: {
        cache: new Map(roleIds.map((id) => [id, { id }])),
      },
    },
  } as any;
}

describe("link permission defaults", () => {
  const LINK_ROLE = "444444444444444444";
  const FWA_LEADER_ROLE = "555555555555555555";

  it("keeps verify and status registered as explicit permission targets", () => {
    expect(COMMAND_PERMISSION_TARGETS).toContain("link:verify");
    expect(COMMAND_PERMISSION_TARGETS).toContain("link:status");
  });

  it("keeps raids roster status registered as an explicit permission target", () => {
    expect(COMMAND_PERMISSION_TARGETS).toContain("raids:roster:status");
  });

  it("keeps raids review and other-user history as explicit permission targets", () => {
    expect(COMMAND_PERMISSION_TARGETS).toContain("raids:review");
    expect(COMMAND_PERMISSION_TARGETS).toContain("raids:history");
    expect(COMMAND_PERMISSION_TARGETS).toContain("raids:history:other-user");
  });

  it("keeps fwa match checklist registered as an explicit permission target", () => {
    expect(COMMAND_PERMISSION_TARGETS).toContain("fwa:match-checklist");
  });

  it("keeps fwa blacklist import registered as an explicit permission target", () => {
    expect(COMMAND_PERMISSION_TARGETS).toContain("fwa:blacklist-import");
  });

  it("keeps fwa blacklist sample rebuild registered as an explicit permission target", () => {
    expect(COMMAND_PERMISSION_TARGETS).toContain("fwa:blacklist-samples:rebuild");
  });

  it("keeps repwork registered as an explicit permission target", () => {
    expect(COMMAND_PERMISSION_TARGETS).toContain("repwork");
  });

  it("exposes fwa mail send as an independent permission target", () => {
    expect(COMMAND_PERMISSION_TARGETS).toContain("fwa:mail:send");
  });

  it("exposes autorole refresh as an explicit permission target", () => {
    expect(COMMAND_PERMISSION_TARGETS).toContain("autorole:refresh");
  });

  it("allows non-admin users for verify and status by default", async () => {
    const settings = {
      get: vi.fn().mockResolvedValue(null),
    };
    const service = new CommandPermissionService(settings as any);
    const interaction = buildInteraction({ isAdmin: false, roleIds: [] });

    await expect(
      service.canUseAnyTarget(["link:verify"], interaction),
    ).resolves.toBe(true);
    await expect(
      service.canUseAnyTarget(["link:status"], interaction),
    ).resolves.toBe(true);
  });

  it("still denies admin-default link operations for non-admin users by default", async () => {
    const settings = {
      get: vi.fn().mockResolvedValue(null),
    };
    const service = new CommandPermissionService(settings as any);
    const interaction = buildInteraction({ isAdmin: false, roleIds: [] });

    await expect(
      service.canUseAnyTarget(["link:embed"], interaction),
    ).resolves.toBe(false);
    await expect(
      service.canUseAnyTarget(["link:sync-clashperk"], interaction),
    ).resolves.toBe(false);
  });

  it("does not let a broad link grant authorize sensitive direct overrides", async () => {
    const settings = {
      get: vi.fn(async (key: string) =>
        key === "command_roles:link" ? LINK_ROLE : null,
      ),
    };
    const service = new CommandPermissionService(settings as any);
    const interaction = buildInteraction({ isAdmin: false, roleIds: [LINK_ROLE] });

    await expect(
      service.canUseAnyTarget(["link:create:other-user"], interaction),
    ).resolves.toBe(false);
    await expect(
      service.canUseAnyTarget(["link:delete:admin"], interaction),
    ).resolves.toBe(false);
    await expect(
      service.canUseAnyTarget(["link:embed"], interaction),
    ).resolves.toBe(false);
    await expect(
      service.canUseAnyTarget(["link:sync-clashperk"], interaction),
    ).resolves.toBe(false);
  });

  it("requires and honors explicit sensitive-target grants", async () => {
    const settings = {
      get: vi.fn(async (key: string) =>
        key === "command_roles:link:create:other-user" ? LINK_ROLE : null,
      ),
    };
    const service = new CommandPermissionService(settings as any);
    const interaction = buildInteraction({ isAdmin: false, roleIds: [LINK_ROLE] });

    await expect(
      service.canUseAnyTarget(["link:create:other-user"], interaction),
    ).resolves.toBe(true);
  });

  it("keeps FWA Leader access for creating a link for another user", async () => {
    const settings = {
      get: vi.fn(async (key: string) =>
        key === "fwa_leader_role:guild-1" ? FWA_LEADER_ROLE : null,
      ),
    };
    const service = new CommandPermissionService(settings as any);

    await expect(
      service.canUseAnyTarget(
        ["link:create:other-user"],
        buildInteraction({ roleIds: [FWA_LEADER_ROLE] }),
      ),
    ).resolves.toBe(true);
  });

  it("keeps Administrator bypass unrestricted for sensitive link overrides", async () => {
    const service = new CommandPermissionService({ get: vi.fn().mockResolvedValue(null) } as any);
    const interaction = buildInteraction({ isAdmin: true });

    await expect(
      service.canUseAnyTarget(["link:create:other-user"], interaction),
    ).resolves.toBe(true);
    await expect(
      service.canUseAnyTarget(["link:delete:admin"], interaction),
    ).resolves.toBe(true);
    await expect(
      service.canUseAnyTarget(["link:embed"], interaction),
    ).resolves.toBe(true);
    await expect(
      service.canUseAnyTarget(["link:sync-clashperk"], interaction),
    ).resolves.toBe(true);
  });

  it("allows admins for verify and status too", async () => {
    const settings = {
      get: vi.fn().mockResolvedValue(null),
    };
    const service = new CommandPermissionService(settings as any);
    const interaction = buildInteraction({ isAdmin: true, roleIds: [] });

    await expect(
      service.canUseAnyTarget(["link:verify"], interaction),
    ).resolves.toBe(true);
    await expect(
      service.canUseAnyTarget(["link:status"], interaction),
    ).resolves.toBe(true);
  });

  it("keeps the FWA leader default for fwa mail send", async () => {
    const settings = {
      get: vi
        .fn()
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce("123456789012345678"),
    };
    const service = new CommandPermissionService(settings as any);
    const interaction = buildInteraction({
      isAdmin: false,
      roleIds: ["123456789012345678"],
    });

    await expect(
      service.canUseCommand("fwa:mail:send", interaction),
    ).resolves.toBe(true);
  });

  it("does not let a match-only grant authorize mail send", async () => {
    const settings = {
      get: vi.fn(async (key: string) => {
        if (key === "command_roles_additions:fwa:match") return "666666666666666666";
        return null;
      }),
    };
    const service = new CommandPermissionService(settings as any);
    const matchOnly = buildInteraction({ roleIds: ["666666666666666666"] });

    await expect(service.canUseCommand("fwa:match", matchOnly)).resolves.toBe(true);
    await expect(service.canUseCommand("fwa:mail:send", matchOnly)).resolves.toBe(false);
  });

  it("allows the default fwa leader role for fwa:match-checklist when no explicit whitelist exists", async () => {
    const settings = {
      get: vi
        .fn()
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce("123456789012345678"),
    };
    const service = new CommandPermissionService(settings as any);
    const interaction = buildInteraction({
      isAdmin: false,
      roleIds: ["123456789012345678"],
    });

    await expect(
      service.canUseCommand("fwa:match-checklist", interaction),
    ).resolves.toBe(true);
  });

  it("allows the default fwa leader role for repwork when no explicit whitelist exists", async () => {
    const settings = {
      get: vi
        .fn()
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce("123456789012345678"),
    };
    const service = new CommandPermissionService(settings as any);
    const interaction = buildInteraction({
      isAdmin: false,
      roleIds: ["123456789012345678"],
    });

    await expect(
      service.canUseCommand("repwork", interaction),
    ).resolves.toBe(true);
  });

  it("allows admins for fwa:blacklist-import by default", async () => {
    const settings = {
      get: vi.fn().mockResolvedValue(null),
    };
    const service = new CommandPermissionService(settings as any);
    const interaction = buildInteraction({ isAdmin: true, roleIds: [] });

    await expect(
      service.canUseCommand("fwa:blacklist-import", interaction),
    ).resolves.toBe(true);
  });

  it("allows admins for fwa:blacklist-samples:rebuild by default", async () => {
    const settings = {
      get: vi.fn().mockResolvedValue(null),
    };
    const service = new CommandPermissionService(settings as any);
    const interaction = buildInteraction({ isAdmin: true, roleIds: [] });

    await expect(
      service.canUseCommand("fwa:blacklist-samples:rebuild", interaction),
    ).resolves.toBe(true);
  });

  it("allows admins for fwa:blacklist-profile:rebuild by default", async () => {
    const settings = {
      get: vi.fn().mockResolvedValue(null),
    };
    const service = new CommandPermissionService(settings as any);
    const interaction = buildInteraction({ isAdmin: true, roleIds: [] });

    await expect(
      service.canUseCommand("fwa:blacklist-profile:rebuild", interaction),
    ).resolves.toBe(true);
  });
});
