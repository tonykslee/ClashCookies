import { beforeEach, describe, expect, it, vi } from "vitest";
import { PermissionFlagsBits } from "discord.js";
import { prisma } from "../src/prisma";
import * as reserved from "../src/services/duskRewards/reservedRoles";
import { createShopRoleGateway } from "../src/services/duskRewards/shopRoleSafety";

const GUILD = "500000000000000005";

beforeEach(() => {
  vi.restoreAllMocks();
  vi.spyOn(reserved, "listDuskReservedRoleIds").mockResolvedValue(new Set(["plus-one"]));
  vi.spyOn(prisma.autoRoleRule, "findMany").mockResolvedValue([{ discordRoleId: "autorole" }] as never);
  vi.spyOn(prisma.autoRoleGuildConfig, "findUnique").mockResolvedValue({ verifiedRoleId: "verified", familyRoleId: null } as never);
  vi.spyOn(prisma.trackedClan, "findMany").mockResolvedValue([{ clanRoleId: "clan", leadRoleId: null, repRoleId: null }] as never);
  vi.spyOn(prisma.trackedClanGuildConfig, "findMany").mockResolvedValue([{ repRoleId: "rep" }] as never);
  vi.spyOn(prisma.roster, "findMany").mockResolvedValue([{ rosterRoleId: "roster" }] as never);
  vi.spyOn(prisma.guildSetup, "findUnique").mockResolvedValue({ leaderRoleId: "leader" } as never);
  vi.spyOn(prisma.ticketType, "findMany").mockResolvedValue([{ staffRoleIds: ["ticket-staff"] }] as never);
});

function problem(roleId: string, extra: { permissions?: bigint[]; managed?: boolean; position?: number; manageRoles?: boolean; overwrite?: bigint[] } = {}) {
  const guild = {
    id: GUILD,
    roles: {
      fetch: async () => ({
        id: roleId,
        managed: extra.managed ?? false,
        position: extra.position ?? 1,
        permissions: { has: (flag: bigint) => (extra.permissions ?? []).includes(flag) },
      }),
    },
    channels: {
      fetch: async () => [{
        permissionOverwrites: {
          cache: new Map([[roleId, { allow: { has: (flag: bigint) => (extra.overwrite ?? []).includes(flag) } }]]),
        },
      }],
    },
    members: {
      fetchMe: async () => ({
        permissions: { has: () => extra.manageRoles ?? true },
        roles: { highest: { comparePositionTo: (role: { position: number }) => 5 - role.position } },
      }),
    },
  };
  return createShopRoleGateway(guild as never).grantProblem(roleId);
}

describe("which roles a server shop may sell", () => {
  it("sells only a plain role below Dusk", async () => {
    expect(await problem("cosmetic")).toBeNull();
    expect(await problem(GUILD)).toContain("integration");
    expect(await problem("cosmetic", { managed: true })).toContain("integration");
    expect(await problem("cosmetic", { permissions: [PermissionFlagsBits.BanMembers] })).toContain("permissions");
    expect(await problem("cosmetic", { overwrite: [PermissionFlagsBits.ManageMessages] })).toContain("in a channel");
    expect(await problem("cosmetic", { overwrite: [PermissionFlagsBits.ViewChannel] })).toBeNull();
    expect(await problem("cosmetic", { position: 5 })).toContain("below Dusk");
    expect(await problem("cosmetic", { manageRoles: false })).toContain("Manage Roles");
  });

  it("never sells a role a built-in item or another Dusk feature uses", async () => {
    for (const roleId of ["plus-one", "autorole", "verified", "clan", "rep", "roster", "leader", "ticket-staff"]) {
      expect([roleId, await problem(roleId)]).toEqual([roleId, "Dusk already uses that role for something else."]);
    }
  });

  it("sells nothing while those roles cannot be read", async () => {
    vi.spyOn(prisma.autoRoleRule, "findMany").mockRejectedValue(new Error("down"));
    expect(await problem("cosmetic")).toBe("That role could not be checked.");
    vi.spyOn(reserved, "listDuskReservedRoleIds").mockResolvedValue(null);
    expect(await problem("cosmetic")).toBe("That role could not be checked.");
  });
});
