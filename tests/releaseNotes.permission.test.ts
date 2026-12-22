import { describe, expect, it, vi } from "vitest";
import { CommandPermissionService, getCommandTargetsFromInteraction, hasPermissionTargetForCommand } from "../src/services/CommandPermissionService";

function interaction(userId: string, administrator = false) {
  return {
    commandName: "release-notes", user: { id: userId }, guildId: "guild-1", inGuild: () => true,
    memberPermissions: { has: () => administrator },
    options: { getSubcommandGroup: () => null, getSubcommand: () => "open" },
  } as any;
}

describe("/release-notes owner-only permission policy", () => {
  it("registers one closed permission target and allows only the configured platform owner", async () => {
    vi.stubEnv("DUSK_PLATFORM_OWNER_ID", "owner-1");
    const service = new CommandPermissionService({ get: vi.fn().mockResolvedValue(null) } as any);
    expect(hasPermissionTargetForCommand("release-notes")).toBe(true);
    expect(getCommandTargetsFromInteraction(interaction("member-1"))).toEqual(["release-notes"]);
    await expect(service.canUseAnyTarget(["release-notes"], interaction("owner-1"))).resolves.toBe(true);
    await expect(service.canUseAnyTarget(["release-notes"], interaction("admin-1", true))).resolves.toBe(false);
    await expect(service.canActorUseAnyTarget(["release-notes"], { userId: "member-1", guildId: "guild-1", isAdministrator: true, roleIds: [] })).resolves.toBe(false);
  });

  it("refuses role delegation for the private control target", async () => {
    const service = new CommandPermissionService({ get: vi.fn().mockResolvedValue(null) } as any);
    await expect(service.addRoleAccess("release-notes", "123", "guild-1")).rejects.toThrow("COMMAND_PERMISSION_OWNER_ONLY");
    await expect(service.removeRoleAccess("release-notes", "123", "guild-1")).rejects.toThrow("COMMAND_PERMISSION_OWNER_ONLY");
  });
});
