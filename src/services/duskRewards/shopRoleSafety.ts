/**
 * Purpose: which roles a server shop may sell, and the Discord gateway for selling them. Safety is read
 * fresh, both when an item is added and again when it is bought.
 */
import { Guild, PermissionFlagsBits, Role } from "discord.js";
import { dozzleLog } from "../../helper/dozzleLogger";
import { formatError } from "../../helper/formatError";
import { prisma } from "../../prisma";
import { createDiscordRoleGateway } from "../DuskEntitlementService";
import { DuskTimedRoleGateway } from "./contracts";
import { listDuskReservedRoleIds } from "./reservedRoles";

/** A role carrying any of these is never sold, so buying can't give control over the server. */
const PRIVILEGED = [
  PermissionFlagsBits.Administrator,
  PermissionFlagsBits.ManageGuild,
  PermissionFlagsBits.ManageRoles,
  PermissionFlagsBits.ManageChannels,
  PermissionFlagsBits.ManageWebhooks,
  PermissionFlagsBits.ManageMessages,
  PermissionFlagsBits.ManageThreads,
  PermissionFlagsBits.ManageNicknames,
  PermissionFlagsBits.ManageGuildExpressions,
  PermissionFlagsBits.ManageEvents,
  PermissionFlagsBits.KickMembers,
  PermissionFlagsBits.BanMembers,
  PermissionFlagsBits.ModerateMembers,
  PermissionFlagsBits.MentionEveryone,
  PermissionFlagsBits.ViewAuditLog,
];

export function isSellableRole(role: Pick<Role, "id" | "guild" | "managed" | "editable" | "permissions">): boolean {
  return role.id !== role.guild.id && !role.managed && role.editable && !PRIVILEGED.some((flag) => role.permissions.has(flag, false));
}

/**
 * Purpose: roles a built-in item owns, or that Dusk itself hands out or trusts. Selling one would fight a
 * sync or sell authority. Null when they cannot be read, which callers treat as "sell nothing".
 */
export async function listShopBlockedRoleIds(guildId: string): Promise<Set<string> | null> {
  try {
    const where = { guildId };
    const [reserved, rules, autorole, tracked, guildTracked, rosters, setup, ticketTypes] = await Promise.all([
      listDuskReservedRoleIds(guildId),
      prisma.autoRoleRule.findMany({ where, select: { discordRoleId: true } }),
      prisma.autoRoleGuildConfig.findUnique({
        where,
        select: { verifiedRoleId: true, familyRoleId: true, cwlClanRoleId: true, nonMemberRoleId: true },
      }),
      // Role ids are unique across Discord, so another server's rows can never match by accident.
      prisma.trackedClan.findMany({ select: { clanRoleId: true, leadRoleId: true, repRoleId: true } }),
      prisma.trackedClanGuildConfig.findMany({ where, select: { clanRoleId: true, leadRoleId: true, repRoleId: true } }),
      prisma.roster.findMany({ where: { ...where, rosterRoleId: { not: null } }, select: { rosterRoleId: true } }),
      prisma.guildSetup.findUnique({ where, select: { leaderRoleId: true } }),
      prisma.ticketType.findMany({ where, select: { staffRoleIds: true } }),
    ]);
    if (!reserved) return null;
    const ids = [
      ...reserved,
      ...rules.map((rule) => rule.discordRoleId),
      ...Object.values(autorole ?? {}),
      ...[...tracked, ...guildTracked].flatMap((clan) => Object.values(clan)),
      ...rosters.map((roster) => roster.rosterRoleId),
      setup?.leaderRoleId,
      ...ticketTypes.flatMap((type) => type.staffRoleIds),
    ];
    return new Set(ids.filter((id): id is string => Boolean(id)));
  } catch (error) {
    dozzleLog.warn(`[guild-shop] event=blocked_roles_unreadable guild=${guildId} error=${formatError(error)}`);
    return null;
  }
}

/** Why the shop may not sell this role right now, or null when it safely can. */
export async function shopRoleProblem(guild: Guild, roleId: string): Promise<string | null> {
  try {
    const role = await guild.roles.fetch(roleId, { force: true });
    if (!role || role.id === guild.id || role.managed) return "That role does not exist or belongs to an integration.";
    if (PRIVILEGED.some((flag) => role.permissions.has(flag, false))) return "That role has moderation or management permissions.";
    const bot = await guild.members.fetchMe({ force: true });
    if (!bot.permissions.has(PermissionFlagsBits.ManageRoles)) return "Dusk lacks the Manage Roles permission.";
    if (bot.roles.highest.comparePositionTo(role) <= 0) return "That role is not below Dusk's highest role.";
    const blocked = await listShopBlockedRoleIds(guild.id);
    if (!blocked) return "That role could not be checked.";
    return blocked.has(role.id) ? "Dusk already uses that role for something else." : null;
  } catch {
    return "That role could not be checked.";
  }
}

/**
 * Why this role may not be added to the shop. Stricter than the sale check: it also must not open any
 * channel. Items already listed are only held to the sale check.
 */
export async function shopRoleListingProblem(guild: Guild, roleId: string): Promise<string | null> {
  const problem = await shopRoleProblem(guild, roleId);
  if (problem) return problem;
  try {
    const channels = await guild.channels.fetch();
    const opensAChannel = channels.some((channel) => Boolean(channel?.permissionOverwrites.cache.get(roleId)?.allow.bitfield));
    return opensAChannel ? "That role is allowed extra permissions in a channel. Pick a role with none." : null;
  } catch {
    return "That role's channel permissions could not be checked.";
  }
}

export function createShopRoleGateway(guild: Guild): DuskTimedRoleGateway {
  return {
    ...createDiscordRoleGateway(guild, undefined, { reason: "Duskits shop purchase" }),
    grantProblem: (roleId) => shopRoleProblem(guild, roleId),
  };
}
