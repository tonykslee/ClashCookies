import { platformGuildAccess } from "./PlatformGuildAccess";
import { runtimeLifecycle } from "./RuntimeLifecycle";
import { Client, Guild, GuildMember, PermissionFlagsBits, Role } from "discord.js";
import { prisma } from "../prisma";
import { dozzleLog } from "../helper/dozzleLogger";
import { fetchGuildMember } from "../helper/discordGuildMember";
import { formatError } from "../helper/formatError";
import { onPlayerLinkChanged } from "./playerLinkChangeNotifier";
import { commandPolicyKeyPrefix } from "./CommandPermissionService";
import { isMirrorPollingMode } from "./PollingModeService";
import {
  isPlayerLinkTrustedForAutorole,
  normalizeClanTag,
  normalizeDiscordUserId,
  normalizePlayerTag,
} from "./PlayerLinkService";

/**
 * Clan rep roles are DB-only notification targets. Source of truth:
 * TrackedClanRep (clan -> player tags) + trusted PlayerLink (player tag -> Discord user).
 * No Clash API calls. Holders are only ever removed after complete source reads.
 *
 * Coordination: every Discord-mutating entry point (full reconcile, user reconcile, release) runs through
 * one process-wide exclusive queue and reads its inputs *inside* the lock. Writers of rep state call
 * `noteRepRoleStateChanged()` after they commit; a pass that started before that point stops writing
 * (`superseded`) and the follow-up reconcile that the writer always runs re-derives membership from fresh
 * state. So the last state change is always reconciled last and obsolete assignments are never applied.
 *
 * Server boundary: TrackedClan/PlayerLink are global, so all role reads/writes are limited to the single
 * configured server (`GUILD_ID`); roles are looked up only there, never in "any cached guild".
 */

export const REP_ROLE_RECONCILE_INTERVAL_MS = 60 * 60 * 1000;

const PRIVILEGED_PERMISSIONS: bigint[] = [
  PermissionFlagsBits.Administrator,
  PermissionFlagsBits.ManageGuild,
  PermissionFlagsBits.ManageRoles,
  PermissionFlagsBits.ManageChannels,
  PermissionFlagsBits.ManageMessages,
  PermissionFlagsBits.ManageWebhooks,
  PermissionFlagsBits.ManageNicknames,
  PermissionFlagsBits.KickMembers,
  PermissionFlagsBits.BanMembers,
  PermissionFlagsBits.ModerateMembers,
  PermissionFlagsBits.MentionEveryone,
  PermissionFlagsBits.ViewAuditLog,
];

// ---- configured-server boundary ---------------------------------------------------------------

/** Purpose: the one server the bot's global clan/link settings belong to (`GUILD_ID`), or null when unset. */
export function getConfiguredGuildId(env: NodeJS.ProcessEnv = process.env): string | null {
  const id = String(env.GUILD_ID ?? "").trim();
  return id.length > 0 ? id : null;
}

function getConfiguredGuild(client: Client): Guild | null {
  const id = getConfiguredGuildId();
  return id ? (client.guilds.cache.get(id) ?? null) : null;
}

// ---- coordination -------------------------------------------------------------------------------

let queueTail: Promise<unknown> = Promise.resolve();
let stateGeneration = 0;

/** Purpose: run one Discord-mutating operation at a time, in submission order. */
function runExclusive<T>(work: () => Promise<T>): Promise<T> {
  const run = queueTail.then(work, work);
  queueTail = run.catch(() => undefined);
  return run;
}

/**
 * Purpose: run a rep-role binding change (read previous binding + membership evidence, then save) as ONE step in the
 * same exclusive queue as reconciles and releases, so overlapping replacements cannot read the same "previous" role
 * and strand an intermediate one. `work` must only use unlocked helpers (prisma, snapshotRepRoleForRelease,
 * findRepRoleConflict); calling reconcile/release inside it would deadlock.
 */
export function runRepRoleTransition<T>(work: () => Promise<T>): Promise<T> {
  return runExclusive(work);
}

/** Purpose: writers call this right after committing rep/binding/link changes so in-flight passes stop writing. */
export function noteRepRoleStateChanged(): void {
  stateGeneration += 1;
}

// ---- role safety --------------------------------------------------------------------------------

export type RepRoleUnsafeReason =
  | "role_not_in_guild"
  | "everyone_role"
  | "managed_role"
  | "privileged_role"
  | "channel_overwrite_role"
  | "bot_cannot_manage_role";

export const REP_ROLE_UNSAFE_MESSAGES: Record<RepRoleUnsafeReason, string> = {
  role_not_in_guild: "that role does not belong to this server",
  everyone_role: "@everyone cannot be used as a rep role",
  managed_role: "integration/bot-managed roles cannot be used as a rep role",
  privileged_role:
    "roles with administrative or moderation permissions cannot be used as a rep role (rep roles are notification targets only)",
  channel_overwrite_role:
    "that role is referenced by channel permission overwrites, so assigning it would change channel access (rep roles are notification targets only)",
  bot_cannot_manage_role:
    "the bot cannot manage that role (it needs Manage Roles and its highest role must be above the rep role)",
};

type RoleLike = Pick<Role, "id" | "managed" | "permissions" | "editable"> & {
  guild: { id: string; channels?: { cache?: { values(): Iterable<object> } } };
};

/** Purpose: decide whether a role is safe for the bot to own as a clan rep role (base permissions AND channel overwrites). */
export function assessRepRoleSafety(role: RoleLike, expectedGuildId: string): RepRoleUnsafeReason | null {
  if (role.guild.id !== expectedGuildId) return "role_not_in_guild";
  if (role.id === expectedGuildId) return "everyone_role";
  if (role.managed) return "managed_role";
  if (PRIVILEGED_PERMISSIONS.some((flag) => role.permissions.has(flag))) return "privileged_role";
  for (const channel of role.guild.channels?.cache?.values() ?? []) {
    const overwrites = (channel as { permissionOverwrites?: { cache?: { has(id: string): boolean } } }).permissionOverwrites;
    if (overwrites?.cache?.has(role.id)) return "channel_overwrite_role";
  }
  if (!role.editable) return "bot_cannot_manage_role";
  return null;
}

// ---- ownership conflicts ------------------------------------------------------------------------

/**
 * Purpose: find roles already owned by another purpose in current config owners (tracked clans, autorole, rosters,
 * notify, tickets, command permissions). Returns roleId -> human reason. Queries are bounded (one per owner).
 */
export async function findRoleOwnershipConflicts(
  roleIds: string[],
  guildId: string,
): Promise<Map<string, string>> {
  const ids = [...new Set(roleIds.filter(Boolean))];
  const conflicts = new Map<string, string>();
  if (ids.length === 0) return conflicts;
  const note = (roleId: string, reason: string) => {
    if (!conflicts.has(roleId)) conflicts.set(roleId, reason);
  };
  const hit = (candidates: Array<string | null | undefined>, reason: string) => {
    for (const candidate of candidates) {
      if (candidate && ids.includes(candidate)) note(candidate, reason);
    }
  };

  const [legacyClans, scopedClans, autoroleConfigs, autoroleRules, autoroleExclusions, rosters, notifies, ticketGuilds, ticketTypes, ticketCommands, syncPosts, commandRoleSettings] =
    await Promise.all([
      prisma.trackedClan.findMany({
        where: { OR: [{ clanRoleId: { in: ids } }, { leadRoleId: { in: ids } }, { notifyRole: { in: ids } }] },
        select: { tag: true, clanRoleId: true, leadRoleId: true, notifyRole: true },
      }),
      guildId === getConfiguredGuildId()
        ? prisma.trackedClanGuildConfig.findMany({
            where: { guildId },
            select: { clanTag: true, clanRoleId: true, leadRoleId: true, notifyRole: true },
          })
        : Promise.resolve([]),
      prisma.autoRoleGuildConfig.findMany({
        where: {
          guildId,
          OR: [
            { verifiedRoleId: { in: ids } },
            { familyRoleId: { in: ids } },
            { cwlClanRoleId: { in: ids } },
            { nonMemberRoleId: { in: ids } },
            { delayedSignupRoleIds: { hasSome: ids } },
            { nicknameExcludeRoleIds: { hasSome: ids } },
          ],
        },
        select: {
          verifiedRoleId: true,
          familyRoleId: true,
          cwlClanRoleId: true,
          nonMemberRoleId: true,
          delayedSignupRoleIds: true,
          nicknameExcludeRoleIds: true,
        },
      }),
      prisma.autoRoleRule.findMany({
        where: { guildId, discordRoleId: { in: ids } },
        select: { discordRoleId: true },
      }),
      prisma.autoRoleRoleExclusion.findMany({
        where: { guildId, discordRoleId: { in: ids } },
        select: { discordRoleId: true },
      }),
      prisma.roster.findMany({
        where: { OR: [{ requiredSignupRoleId: { in: ids } }, { rosterRoleId: { in: ids } }] },
        select: { requiredSignupRoleId: true, rosterRoleId: true },
      }),
      prisma.clanNotifyConfig.findMany({ where: { roleId: { in: ids } }, select: { roleId: true } }),
      prisma.ticketGuildConfig.findMany({
        where: { transcriptViewerRoleIds: { hasSome: ids } },
        select: { transcriptViewerRoleIds: true },
      }),
      prisma.ticketType.findMany({
        where: {
          OR: [
            { staffRoleIds: { hasSome: ids } },
            { mentionRoleIds: { hasSome: ids } },
            { transcriptViewerRoleIds: { hasSome: ids } },
          ],
        },
        select: { staffRoleIds: true, mentionRoleIds: true, transcriptViewerRoleIds: true },
      }),
      prisma.ticketCommand.findMany({ where: { roleIds: { hasSome: ids } }, select: { roleIds: true } }),
      prisma.scheduledSyncPost.findMany({ where: { roleId: { in: ids } }, select: { roleId: true } }),
      prisma.$queryRaw<Array<{ key: string; value: string }>>`
        SELECT "key", "value" FROM "BotSetting"
        WHERE "key" LIKE ${`${commandPolicyKeyPrefix(guildId)}command_roles%`}
          OR "key" = ${`fwa_leader_role:${guildId}`}`,
    ]);

  const scopedTags = new Set(scopedClans.map((clan) => normalizeClanTag(clan.clanTag)));
  for (const clan of legacyClans.filter((row) => !scopedTags.has(normalizeClanTag(row.tag)))) {
    hit([clan.clanRoleId], `it is the clan role for ${clan.tag}`);
    hit([clan.leadRoleId], `it is the lead role for ${clan.tag}`);
    hit([clan.notifyRole], `it is the notify role for ${clan.tag}`);
  }
  for (const clan of scopedClans) {
    hit([clan.clanRoleId], `it is the clan role for ${clan.clanTag}`);
    hit([clan.leadRoleId], `it is the lead role for ${clan.clanTag}`);
    hit([clan.notifyRole], `it is the notify role for ${clan.clanTag}`);
  }
  for (const config of autoroleConfigs) {
    hit(
      [config.verifiedRoleId, config.familyRoleId, config.cwlClanRoleId, config.nonMemberRoleId],
      "it is managed by autorole",
    );
    hit([...(config.delayedSignupRoleIds ?? []), ...(config.nicknameExcludeRoleIds ?? [])], "it is used by autorole");
  }
  hit(autoroleRules.map((r) => r.discordRoleId), "it is managed by an autorole rule");
  hit(autoroleExclusions.map((r) => r.discordRoleId), "it is an autorole exclusion role");
  for (const roster of rosters) hit([roster.requiredSignupRoleId, roster.rosterRoleId], "it is used by a roster");
  hit(notifies.map((n) => n.roleId), "it is a clan notify role");
  for (const g of ticketGuilds) hit(g.transcriptViewerRoleIds, "it is a ticket transcript role");
  for (const t of ticketTypes) {
    hit([...t.staffRoleIds, ...t.mentionRoleIds, ...t.transcriptViewerRoleIds], "it is a ticket staff/mention role");
  }
  for (const c of ticketCommands) hit(c.roleIds, "it is a ticket command role");
  hit(syncPosts.map((p) => p.roleId), "it is a scheduled sync ping role");
  for (const setting of commandRoleSettings) {
    hit(String(setting.value ?? "").split(/[\s,]+/), "it is used by command permissions");
  }
  return conflicts;
}

/** Purpose: tag of another clan whose rep role is this role, if any. */
async function findOtherClanBoundToRole(roleId: string, exceptClanTag?: string): Promise<string | null> {
  const except = exceptClanTag ? normalizeClanTag(exceptClanTag) : null;
  const bindings = await loadRoleBindings();
  const other = bindings.find((row) => row.roleId === roleId && row.clanTag !== except);
  return other?.clanTag ?? null;
}

/** Purpose: configure-time check that a proposed rep role is not owned by any other purpose or clan. */
export async function findRepRoleConflict(input: {
  roleId: string;
  guildId: string;
  clanTag: string;
  /** Role IDs from the same configure request that would also be saved. */
  pendingOtherRoleIds?: Array<string | null | undefined>;
}): Promise<string | null> {
  if ((input.pendingOtherRoleIds ?? []).some((id) => id && id === input.roleId)) {
    return "it is also being set as this clan's clan-role/lead-role in the same command";
  }
  const otherClan = await findOtherClanBoundToRole(input.roleId, input.clanTag);
  if (otherClan) return `it is already the rep role for ${otherClan}`;
  const conflicts = await findRoleOwnershipConflicts([input.roleId], input.guildId);
  const reason = conflicts.get(input.roleId);
  return reason ? `${reason}` : null;
}

/** Purpose: tag of a clan using this role as its rep role (so clan-role/lead-role cannot reuse it). */
export async function findClanUsingRoleAsRepRole(roleId: string): Promise<string | null> {
  return findOtherClanBoundToRole(roleId);
}

// ---- results ------------------------------------------------------------------------------------

export type RepRoleReconcileStatus =
  | "synced"
  | "no_role_configured"
  | "guild_not_configured"
  | "role_not_found"
  | "role_unsafe"
  | "role_conflict"
  | "skipped_mirror"
  | "superseded"
  | "error";

export type RepRoleReconcileResult = {
  clanTag: string;
  roleId: string | null;
  status: RepRoleReconcileStatus;
  detail?: string;
  expectedUserCount: number;
  unlinkedRepTagCount: number;
  added: string[];
  removed: string[];
  alreadyCorrect: number;
  /** Expected users not in the guild (cannot be assigned). */
  absentUserIds: string[];
  failedUserIds: string[];
  removalsSkipped: boolean;
};

function emptyResult(clanTag: string, roleId: string | null, status: RepRoleReconcileStatus, detail?: string): RepRoleReconcileResult {
  return {
    clanTag,
    roleId,
    status,
    detail,
    expectedUserCount: 0,
    unlinkedRepTagCount: 0,
    added: [],
    removed: [],
    alreadyCorrect: 0,
    absentUserIds: [],
    failedUserIds: [],
    removalsSkipped: false,
  };
}

/** Purpose: one-line operator/user summary of a reconcile result. */
export function formatRepRoleReconcileSummary(result: RepRoleReconcileResult): string {
  if (result.status === "no_role_configured") return "rep role: not set";
  if (result.status === "skipped_mirror") return "rep role sync skipped (mirror mode)";
  if (result.status === "guild_not_configured") return "rep role sync skipped: configured server (GUILD_ID) is unavailable";
  if (result.status === "role_not_found") return "rep role sync skipped: role not found in the configured server";
  if (result.status === "role_unsafe") return `rep role sync skipped: ${result.detail ?? "role is not manageable"}`;
  if (result.status === "role_conflict") return `rep role sync skipped (no roles changed): ${result.detail ?? "role is used for another purpose"}`;
  if (result.status === "superseded") return "rep role sync superseded by a newer change (a follow-up sync will apply it)";
  if (result.status === "error") return `rep role sync failed (will retry): ${result.detail ?? "unknown error"}`;
  const parts = [
    `+${result.added.length} added`,
    `-${result.removed.length} removed`,
    `${result.alreadyCorrect} unchanged`,
  ];
  if (result.unlinkedRepTagCount > 0) parts.push(`${result.unlinkedRepTagCount} rep account(s) without a trusted Discord link`);
  if (result.absentUserIds.length > 0) parts.push(`${result.absentUserIds.length} rep user(s) not in server`);
  if (result.failedUserIds.length > 0) parts.push(`${result.failedUserIds.length} role write(s) failed (will retry)`);
  if (result.removalsSkipped) parts.push("removals skipped (member list incomplete)");
  return `rep role sync: ${parts.join(", ")}`;
}

/**
 * Purpose: honest summary of an old-role release. Manual cleanup is recommended ONLY when ownership was verified and the
 * role is unmanaged and unowned (write failures / bot cannot manage it). A role that is currently managed or owned by
 * another purpose, or whose state could not be verified, is never recommended for manual removal.
 */
export function formatRepRoleReleaseSummary(result: RepRoleReconcileResult): string {
  const role = result.roleId ? `<@&${result.roleId}>` : "the previous rep role";
  const holders = result.failedUserIds.slice(0, 10).map((id) => `<@${id}>`).join(", ");
  if (result.status === "synced" && result.failedUserIds.length === 0) {
    return `released ${role} from ${result.removed.length} former rep(s)`;
  }
  if (result.status === "synced") {
    return `OPERATOR ACTION REQUIRED: ${role} is no longer managed here and ${result.failedUserIds.length} removal(s) failed (${holders}); ownership was re-verified, so it may be removed manually from them`;
  }
  if (result.status === "role_unsafe") {
    return `OPERATOR ACTION REQUIRED: ${role} is no longer managed here but could not be released automatically (${result.detail ?? "not manageable"}); it may be removed manually from former reps`;
  }
  if (result.status === "role_conflict") {
    return `${role} was NOT released: it is currently in use (${result.detail ?? "managed or owned elsewhere"}); no further removals were made and it must not be removed manually from its current holders${result.removed.length > 0 ? ` (${result.removed.length} removal(s) happened before this was detected)` : ""}`;
  }
  return `${role} was NOT released (${result.status}${result.detail ? `: ${result.detail}` : ""}); ownership could not be verified, so no removals were made and no manual removal is recommended until it is re-checked`;
}

type RepAssignmentRow = { clanTag: string; playerTag: string };

/** Purpose: resolve expected Discord users per clan from reps + trusted links. Throws on read failure. */
async function loadExpectedRepUsersByClan(clanTags: string[]): Promise<{
  usersByClan: Map<string, Set<string>>;
  unlinkedTagCountByClan: Map<string, number>;
}> {
  const usersByClan = new Map<string, Set<string>>(clanTags.map((tag) => [tag, new Set<string>()]));
  const unlinkedTagCountByClan = new Map<string, number>(clanTags.map((tag) => [tag, 0]));
  if (clanTags.length === 0) return { usersByClan, unlinkedTagCountByClan };

  const reps = (await prisma.trackedClanRep.findMany({
    where: { clanTag: { in: clanTags } },
    select: { clanTag: true, playerTag: true },
  })) as RepAssignmentRow[];
  const playerTags = [...new Set(reps.map((row) => normalizePlayerTag(row.playerTag)).filter(Boolean))];
  const links = playerTags.length
    ? await prisma.playerLink.findMany({
        where: { playerTag: { in: playerTags } },
        select: {
          playerTag: true,
          discordUserId: true,
          linkSource: true,
          verificationStatus: true,
          verificationMethod: true,
        },
      })
    : [];
  const trustedUserByTag = new Map<string, string>();
  for (const link of links) {
    const userId = normalizeDiscordUserId(link.discordUserId);
    if (!userId || !isPlayerLinkTrustedForAutorole(link)) continue;
    trustedUserByTag.set(normalizePlayerTag(link.playerTag), userId);
  }
  for (const rep of reps) {
    const clanTag = normalizeClanTag(rep.clanTag);
    const userId = trustedUserByTag.get(normalizePlayerTag(rep.playerTag));
    if (!usersByClan.has(clanTag)) continue;
    if (userId) usersByClan.get(clanTag)!.add(userId);
    else unlinkedTagCountByClan.set(clanTag, (unlinkedTagCountByClan.get(clanTag) ?? 0) + 1);
  }
  return { usersByClan, unlinkedTagCountByClan };
}

/** Purpose: return all guild members only when Discord's list is provably complete; otherwise null. */
async function loadCompleteMembers(guild: Guild): Promise<Map<string, GuildMember> | null> {
  const cached = guild.members.cache;
  const expected = Math.trunc(Number(guild.memberCount ?? cached.size));
  if (cached.size >= expected) return new Map(cached);
  try {
    const fetched = await guild.members.fetch();
    if (fetched.size < expected) return null;
    return new Map(fetched);
  } catch (error) {
    dozzleLog.warn(
      `[clan-rep-role] event=member_fetch_failed guild_id=${guild.id} error=${formatError(error)}`,
    );
    return null;
  }
}

type RoleBinding = { clanTag: string; roleId: string };

async function loadRoleBindings(): Promise<RoleBinding[]> {
  const guildId = getConfiguredGuildId();
  const scopedRows = guildId
    ? await prisma.trackedClanGuildConfig.findMany({
        where: { guildId },
        select: { clanTag: true, repRoleId: true },
        orderBy: { clanTag: "asc" },
      })
    : [];
  const scopedTags = new Set(scopedRows.map((row) => normalizeClanTag(row.clanTag)));
  const legacyRows = !guildId || guildId === String(process.env.GUILD_ID ?? "").trim()
    ? await prisma.trackedClan.findMany({
        where: { repRoleId: { not: null } },
        select: { tag: true, repRoleId: true },
        orderBy: { tag: "asc" },
      })
    : [];
  return [
    ...scopedRows.map((row) => ({ clanTag: normalizeClanTag(row.clanTag), roleId: String(row.repRoleId ?? "").trim() })),
    ...legacyRows
      .filter((row) => !scopedTags.has(normalizeClanTag(row.tag)))
      .map((row) => ({ clanTag: normalizeClanTag(row.tag), roleId: String(row.repRoleId ?? "").trim() })),
  ].filter((row) => row.clanTag && row.roleId);
}

type ResolvedRole =
  | { ok: true; guild: Guild; role: Role }
  | { ok: false; status: RepRoleReconcileStatus; detail?: string };

/** Purpose: shared gate before any write: configured server only, role present there, safe, and exclusively ours. */
function resolveManageableRole(
  client: Client,
  roleId: string,
  conflicts: Map<string, string>,
  boundClanCount: number,
): ResolvedRole {
  const guild = getConfiguredGuild(client);
  if (!guild) return { ok: false, status: "guild_not_configured" };
  const role = guild.roles.cache.get(roleId);
  if (!role) return { ok: false, status: "role_not_found" };
  if (boundClanCount > 1) {
    return { ok: false, status: "role_conflict", detail: "the role is configured as the rep role of more than one clan" };
  }
  const conflict = conflicts.get(roleId);
  if (conflict) return { ok: false, status: "role_conflict", detail: `${conflict}; rep sync will not touch its holders` };
  const unsafe = assessRepRoleSafety(role as unknown as RoleLike, guild.id);
  if (unsafe) return { ok: false, status: "role_unsafe", detail: REP_ROLE_UNSAFE_MESSAGES[unsafe] };
  return { ok: true, guild, role };
}

// ---- notification target ------------------------------------------------------------------------

export type RepRoleNotificationTarget =
  | { ok: true; roleId: string }
  | { ok: false; reason: string; detail?: string };

/**
 * Purpose: decide whether a clan's configured rep role may be pinged right now (Phase 2 notification targeting).
 * Reuses the Phase 1 gates: configured server only, role present there, still bound to exactly this clan, not owned by
 * another purpose, still safe (no privileged permissions/channel overwrites) - plus a mention check so a ping that
 * Discord would silently drop is reported instead of assumed. Read-only (no queue, no writes). Never falls back to
 * any other role: callers send without a ping when `ok` is false.
 */
export async function resolveRepRoleNotificationTarget(
  client: Client,
  input: {
    clanTag: string;
    repRoleId: string | null | undefined;
    /** Reminder's guild; must be the configured server. */
    guildId?: string | null;
    /** Destination channel; when given, mention rights are evaluated for this channel (effective overwrites). */
    channel?: {
      guildId?: string | null;
      guild?: { id?: string | null } | null;
      permissionsFor?: (member: unknown) => { has: (flag: bigint) => boolean } | null;
    } | null;
  },
): Promise<RepRoleNotificationTarget> {
  const roleId = String(input.repRoleId ?? "").trim();
  if (!roleId) return { ok: false, reason: "rep_role_not_configured" };
  const clanTag = normalizeClanTag(input.clanTag);
  const guild = getConfiguredGuild(client);
  if (!guild) return { ok: false, reason: "guild_not_configured" };
  if (input.guildId && input.guildId !== guild.id) {
    return { ok: false, reason: "destination_guild_mismatch", detail: "the reminder's server is not the configured server" };
  }
  if (input.channel) {
    const channelGuildId = input.channel.guildId ?? input.channel.guild?.id ?? null;
    if (channelGuildId !== guild.id) {
      return { ok: false, reason: "destination_guild_mismatch", detail: "the destination channel is not in the configured server" };
    }
  }
  const role = guild.roles.cache.get(roleId);
  if (!role) return { ok: false, reason: "role_not_found" };

  let bindings: RoleBinding[];
  let conflicts: Map<string, string>;
  try {
    bindings = (await loadRoleBindings()).filter((b) => b.roleId === roleId);
    conflicts = await findRoleOwnershipConflicts([roleId], guild.id);
  } catch (error) {
    return { ok: false, reason: "validation_read_failed", detail: formatError(error) };
  }
  if (bindings.length === 0 || bindings.some((b) => b.clanTag !== clanTag)) {
    return {
      ok: false,
      reason: bindings.length === 0 ? "binding_changed" : "role_conflict",
      detail: bindings.length === 0 ? "the clan no longer has this rep role configured" : "the role is bound to another clan",
    };
  }
  const conflict = conflicts.get(roleId);
  if (conflict) return { ok: false, reason: "role_conflict", detail: conflict };
  const unsafe = assessRepRoleSafety(role as unknown as RoleLike, guild.id);
  if (unsafe) return { ok: false, reason: `role_unsafe:${unsafe}`, detail: REP_ROLE_UNSAFE_MESSAGES[unsafe] };
  let botCanMention = Boolean((role as { mentionable?: boolean }).mentionable);
  if (!botCanMention) {
    const me = guild.members.me;
    const perms = input.channel?.permissionsFor ? input.channel.permissionsFor(me) : me?.permissions;
    botCanMention = Boolean(me && perms?.has(PermissionFlagsBits.MentionEveryone));
  }
  if (!botCanMention) {
    return { ok: false, reason: "role_not_mentionable", detail: "the role is not mentionable and the bot cannot mention all roles in the destination" };
  }
  return { ok: true, roleId };
}

// ---- full reconcile -----------------------------------------------------------------------------

/**
 * Purpose: reconcile the rep role for the requested clans (or every configured clan).
 * Runs exclusively; reads fresh state inside the lock; stops writing if newer state is committed meanwhile.
 * Removals require complete DB reads and a complete guild member list; adds never do.
 */
export function reconcileRepRoles(
  client: Client,
  options: { clanTags?: string[] } = {},
): Promise<RepRoleReconcileResult[]> {
  return runExclusive(() => reconcileRepRolesLocked(client, options));
}

async function reconcileRepRolesLocked(
  client: Client,
  options: { clanTags?: string[] },
): Promise<RepRoleReconcileResult[]> {
  const requested = options.clanTags?.map((tag) => normalizeClanTag(tag)).filter(Boolean);
  if (isMirrorPollingMode(process.env)) {
    return (requested ?? []).map((tag) => emptyResult(tag, null, "skipped_mirror"));
  }
  const startGeneration = stateGeneration;
  let bindings: RoleBinding[];
  let conflicts: Map<string, string>;
  let expected: Awaited<ReturnType<typeof loadExpectedRepUsersByClan>>;
  const guild = getConfiguredGuild(client);
  try {
    // Group over ALL bindings first so a duplicated role is detected even when only one clan is requested.
    const all = await loadRoleBindings();
    bindings = all;
    conflicts = guild
      ? await findRoleOwnershipConflicts([...new Set(all.map((b) => b.roleId))], guild.id)
      : new Map();
    expected = await loadExpectedRepUsersByClan(all.map((b) => b.clanTag));
  } catch (error) {
    dozzleLog.error(`[clan-rep-role] event=source_read_failed error=${formatError(error)}`);
    return (requested ?? []).map((tag) => emptyResult(tag, null, "error", "source read failed"));
  }

  const results: RepRoleReconcileResult[] = [];
  for (const tag of (requested ?? []).filter((t) => !bindings.some((b) => b.clanTag === t))) {
    results.push(emptyResult(tag, null, "no_role_configured"));
  }

  const bindingsByRole = new Map<string, RoleBinding[]>();
  for (const binding of bindings) {
    bindingsByRole.set(binding.roleId, [...(bindingsByRole.get(binding.roleId) ?? []), binding]);
  }
  const memberListByGuild = new Map<string, Map<string, GuildMember> | null>();
  const superseded = () => stateGeneration !== startGeneration;

  for (const [roleId, roleBindings] of bindingsByRole) {
    if (requested && !roleBindings.some((b) => requested.includes(b.clanTag))) continue;
    const reportClans = roleBindings.filter((b) => !requested || requested.includes(b.clanTag));
    const wantedUserIds = new Set<string>();
    let unlinked = 0;
    for (const binding of roleBindings) {
      for (const userId of expected.usersByClan.get(binding.clanTag) ?? []) wantedUserIds.add(userId);
      unlinked += expected.unlinkedTagCountByClan.get(binding.clanTag) ?? 0;
    }
    const push = (result: RepRoleReconcileResult) => {
      for (const binding of reportClans) results.push({ ...result, clanTag: binding.clanTag });
    };

    const resolved = resolveManageableRole(client, roleId, conflicts, roleBindings.length);
    if (!resolved.ok) {
      const r = emptyResult(roleBindings[0]!.clanTag, roleId, resolved.status, resolved.detail);
      r.expectedUserCount = wantedUserIds.size;
      if (resolved.status === "role_conflict") {
        dozzleLog.warn(
          `[clan-rep-role] event=role_conflict role_id=${roleId} clans=${roleBindings.map((b) => b.clanTag).join(",")} detail=${resolved.detail}`,
        );
      }
      push(r);
      continue;
    }
    const { guild: roleGuild } = resolved;

    const result = emptyResult(roleBindings[0]!.clanTag, roleId, "synced");
    result.expectedUserCount = wantedUserIds.size;
    result.unlinkedRepTagCount = unlinked;

    for (const userId of wantedUserIds) {
      if (superseded()) {
        result.status = "superseded";
        break;
      }
      const member = await fetchGuildMember(roleGuild, userId);
      if (member === "absent") {
        result.absentUserIds.push(userId);
        continue;
      }
      if (member === "error") {
        result.failedUserIds.push(userId);
        continue;
      }
      if (member.roles.cache.has(roleId)) {
        result.alreadyCorrect += 1;
        continue;
      }
      if (superseded()) {
        result.status = "superseded";
        break;
      }
      try {
        await member.roles.add(roleId, "Clan rep role sync");
        result.added.push(userId);
      } catch (error) {
        result.failedUserIds.push(userId);
        dozzleLog.warn(
          `[clan-rep-role] event=role_add_failed guild_id=${roleGuild.id} role_id=${roleId} user_id=${userId} error=${formatError(error)}`,
        );
      }
    }

    if (result.status === "superseded") {
      push(result);
      continue;
    }

    // Removals: only when the expected set is certain (reads above did not throw) and the holder list is complete.
    if (!memberListByGuild.has(roleGuild.id)) memberListByGuild.set(roleGuild.id, await loadCompleteMembers(roleGuild));
    const members = memberListByGuild.get(roleGuild.id) ?? null;
    if (!members) {
      result.removalsSkipped = true;
    } else {
      for (const member of members.values()) {
        if (!member.roles.cache.has(roleId) || wantedUserIds.has(member.id)) continue;
        if (superseded()) {
          result.status = "superseded";
          break;
        }
        try {
          await member.roles.remove(roleId, "Clan rep role sync");
          result.removed.push(member.id);
        } catch (error) {
          result.failedUserIds.push(member.id);
          dozzleLog.warn(
            `[clan-rep-role] event=role_remove_failed guild_id=${roleGuild.id} role_id=${roleId} user_id=${member.id} error=${formatError(error)}`,
          );
        }
      }
    }
    push(result);
  }

  return results;
}

// ---- user-scoped reconcile ----------------------------------------------------------------------

export type RepRoleUserReconcileOutcome = { added: string[]; removed: string[]; failed: string[]; skipped: string[] };

/**
 * Purpose: reconcile a single user across every rep role (link change, rep add/remove, member join).
 * Scoped to that user so no full member list is needed; same lock, freshness and safety gates as the full pass.
 */
export function reconcileRepRolesForUser(
  client: Client,
  input: { discordUserId: string },
): Promise<RepRoleUserReconcileOutcome> {
  return runExclusive(() => reconcileRepRolesForUserLocked(client, input));
}

async function reconcileRepRolesForUserLocked(
  client: Client,
  input: { discordUserId: string },
): Promise<RepRoleUserReconcileOutcome> {
  const outcome: RepRoleUserReconcileOutcome = { added: [], removed: [], failed: [], skipped: [] };
  if (isMirrorPollingMode(process.env)) return outcome;
  const userId = normalizeDiscordUserId(input.discordUserId);
  const guild = getConfiguredGuild(client);
  if (!userId || !guild) return outcome;
  const startGeneration = stateGeneration;

  const bindings = await loadRoleBindings();
  if (bindings.length === 0) return outcome;
  const roleIds = [...new Set(bindings.map((b) => b.roleId))];
  const conflicts = await findRoleOwnershipConflicts(roleIds, guild.id);
  const expected = await loadExpectedRepUsersByClan(bindings.map((b) => b.clanTag));

  const wantedByRole = new Map<string, boolean>();
  const bindingCountByRole = new Map<string, number>();
  for (const binding of bindings) {
    const wanted = expected.usersByClan.get(binding.clanTag)?.has(userId) ?? false;
    wantedByRole.set(binding.roleId, (wantedByRole.get(binding.roleId) ?? false) || wanted);
    bindingCountByRole.set(binding.roleId, (bindingCountByRole.get(binding.roleId) ?? 0) + 1);
  }

  let member: GuildMember | "absent" | "error" | null = null;
  for (const [roleId, wanted] of wantedByRole) {
    const resolved = resolveManageableRole(client, roleId, conflicts, bindingCountByRole.get(roleId) ?? 1);
    if (!resolved.ok) {
      outcome.skipped.push(roleId);
      continue;
    }
    if (member === null) member = await fetchGuildMember(guild, userId);
    if (member === "error") {
      outcome.failed.push(roleId);
      continue;
    }
    if (member === "absent") continue;
    if (wanted === member.roles.cache.has(roleId)) continue;
    if (stateGeneration !== startGeneration) {
      outcome.skipped.push(roleId);
      continue;
    }
    try {
      if (wanted) await member.roles.add(roleId, "Clan rep role sync");
      else await member.roles.remove(roleId, "Clan rep role sync");
      (wanted ? outcome.added : outcome.removed).push(roleId);
    } catch (error) {
      outcome.failed.push(roleId);
      dozzleLog.warn(
        `[clan-rep-role] event=user_role_write_failed guild_id=${guild.id} role_id=${roleId} user_id=${userId} error=${formatError(error)}`,
      );
    }
  }
  return outcome;
}

// ---- release of a no-longer-managed role --------------------------------------------------------

/**
 * Purpose: capture a clan's current rep role binding and its qualifying users BEFORE the binding/reps change
 * (replace, clear, clan removal). Throws on read failure so callers can refuse the change instead of losing evidence.
 */
export async function snapshotRepRoleForRelease(
  clanTagInput: string,
  scopedRoleId?: string,
): Promise<{ roleId: string; userIds: string[] } | null> {
  const clanTag = normalizeClanTag(clanTagInput);
  const row = await prisma.trackedClan.findUnique({ where: { tag: clanTag }, select: { repRoleId: true } });
  const guildId = getConfiguredGuildId();
  const scoped = guildId
    ? await prisma.trackedClanGuildConfig.findUnique({
        where: { guildId_clanTag: { guildId, clanTag } },
        select: { repRoleId: true },
      })
    : null;
  const legacyAllowed = guildId === String(process.env.GUILD_ID ?? "").trim();
  const roleId = String(scopedRoleId ?? scoped?.repRoleId ?? (legacyAllowed ? row?.repRoleId : null) ?? "").trim();
  if (!roleId) return null;
  const expected = await loadExpectedRepUsersByClan([clanTag]);
  return { roleId, userIds: [...(expected.usersByClan.get(clanTag) ?? [])] };
}

/**
 * Purpose: remove a no-longer-managed rep role from the *previous* rep users (snapshot evidence). Never deletes the
 * role, never sweeps other holders, refuses roles now owned by another purpose or clan, retries each failure once and
 * reports anything left so the operator can finish manually.
 */
export function releaseRepRole(
  client: Client,
  input: { roleId: string; clanTag: string; userIds: string[] },
): Promise<RepRoleReconcileResult> {
  return runExclusive(() => releaseRepRoleLocked(client, input));
}

async function releaseRepRoleLocked(
  client: Client,
  input: { roleId: string; clanTag: string; userIds: string[] },
): Promise<RepRoleReconcileResult> {
  const clanTag = normalizeClanTag(input.clanTag);
  const result = emptyResult(clanTag, input.roleId, "synced");
  result.expectedUserCount = input.userIds.length;
  if (isMirrorPollingMode(process.env)) return { ...result, status: "skipped_mirror" };
  const guild = getConfiguredGuild(client);
  if (!guild) return { ...result, status: "guild_not_configured", failedUserIds: [...input.userIds] };
  const role = guild.roles.cache.get(input.roleId);
  if (!role) return { ...result, status: "role_not_found", failedUserIds: [...input.userIds] };

  // Ownership is re-verified before the first write AND before every individual removal, so a role that was
  // rebound (or taken by another purpose) while this release was running is never stripped.
  const blockedBy = async (): Promise<{ status: RepRoleReconcileStatus; detail: string } | null> => {
    try {
      const bound = (await loadRoleBindings()).some((b) => b.roleId === input.roleId);
      if (bound) return { status: "role_conflict", detail: "the role is currently configured as a rep role" };
      const conflict = (await findRoleOwnershipConflicts([input.roleId], guild.id)).get(input.roleId);
      if (conflict) return { status: "role_conflict", detail: conflict };
    } catch (error) {
      return { status: "error", detail: formatError(error) };
    }
    const unsafe = assessRepRoleSafety(role as unknown as RoleLike, guild.id);
    if (unsafe) return { status: "role_unsafe", detail: REP_ROLE_UNSAFE_MESSAGES[unsafe] };
    return null;
  };
  const unreleased = (userIds: string[]) => [...new Set(userIds)].filter((id) => !result.removed.includes(id));
  const initial = await blockedBy();
  if (initial) return { ...result, ...initial, failedUserIds: [...new Set(input.userIds)] };

  type ReleaseOutcome = "removed" | "skipped" | "failed" | { blocked: { status: RepRoleReconcileStatus; detail: string } };
  const releaseOne = async (userId: string): Promise<ReleaseOutcome> => {
    const member = await fetchGuildMember(guild, userId);
    if (member === "absent") return "skipped";
    if (member === "error") return "failed";
    if (!member.roles.cache.has(input.roleId)) return "skipped";
    const blocked = await blockedBy();
    if (blocked) return { blocked };
    try {
      await member.roles.remove(input.roleId, "Clan rep role released");
      return "removed";
    } catch (error) {
      dozzleLog.warn(
        `[clan-rep-role] event=role_release_failed guild_id=${guild.id} role_id=${input.roleId} user_id=${userId} error=${formatError(error)}`,
      );
      return "failed";
    }
  };
  const failedFirst: string[] = [];
  const attempted = [...new Set(input.userIds)];
  for (const [index, userId] of attempted.entries()) {
    const outcome = await releaseOne(userId);
    if (typeof outcome === "object") {
      return { ...result, ...outcome.blocked, failedUserIds: unreleased(attempted.slice(index)) };
    }
    if (outcome === "removed") result.removed.push(userId);
    else if (outcome === "failed") failedFirst.push(userId);
  }
  for (const [index, userId] of failedFirst.entries()) {
    const outcome = await releaseOne(userId);
    if (typeof outcome === "object") {
      return { ...result, ...outcome.blocked, failedUserIds: unreleased(failedFirst.slice(index)) };
    }
    if (outcome === "removed") result.removed.push(userId);
    else if (outcome === "failed") result.failedUserIds.push(userId);
  }
  return result;
}

/** Purpose: map a rep player tag to the Discord user(s) it is linked to, for scoped reconcile after rep add/remove. */
export async function listDiscordUserIdsForPlayerTags(playerTags: string[]): Promise<string[]> {
  const tags = [...new Set(playerTags.map((t) => normalizePlayerTag(t)).filter(Boolean))];
  if (tags.length === 0) return [];
  const rows = await prisma.playerLink.findMany({
    where: { playerTag: { in: tags } },
    select: { discordUserId: true },
  });
  return [...new Set(rows.map((r) => normalizeDiscordUserId(r.discordUserId)).filter((id): id is string => Boolean(id)))];
}

// ---- runtime wiring -----------------------------------------------------------------------------

/** Purpose: process-wide runtime that wires link/join/startup/hourly triggers onto the shared locked paths. */
export class TrackedClanRepRoleSyncRuntime {
  private timer: ReturnType<typeof setInterval> | null = null;
  private unsubscribe: (() => void) | null = null;

  constructor(private readonly client: Client) {}

  private fire(label: string, work: () => Promise<unknown>): void {
    if (!platformGuildAccess.allows(getConfiguredGuildId())) return;
    void runtimeLifecycle.run(work).catch((error) => {
      dozzleLog.error(`[clan-rep-role] event=reconcile_failed trigger=${label} error=${formatError(error)}`);
    });
  }

  /** Purpose: start startup + low-frequency DB-only reconcile (active polling mode only) and link-change listener. */
  start(): void {
    if (this.timer || isMirrorPollingMode(process.env)) return;
    this.unsubscribe = onPlayerLinkChanged((change) => {
      noteRepRoleStateChanged();
      const userIds = (change.discordUserIds ?? []).map((id) => normalizeDiscordUserId(id)).filter(Boolean) as string[];
      const tags = (change.playerTags ?? []).filter(Boolean) as string[];
      this.fire("link_change", async () => {
        const users = new Set(userIds);
        for (const id of await listDiscordUserIdsForPlayerTags(tags)) users.add(id);
        for (const userId of users) await reconcileRepRolesForUser(this.client, { discordUserId: userId });
      });
    });
    const runAll = (label: string) =>
      this.fire(label, async () => {
        const results = await reconcileRepRoles(this.client);
        for (const r of results) {
          dozzleLog.info(
            `[clan-rep-role] event=reconciled trigger=${label} clan_tag=${r.clanTag} role_id=${r.roleId} status=${r.status} added=${r.added.length} removed=${r.removed.length} failed=${r.failedUserIds.length} removals_skipped=${r.removalsSkipped}`,
          );
        }
      });
    runAll("startup");
    this.timer = runtimeLifecycle.setInterval(() => runAll("interval"), REP_ROLE_RECONCILE_INTERVAL_MS);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.unsubscribe?.();
    this.unsubscribe = null;
  }

  /** Purpose: reconcile a joining member of the configured server (cheap, single-user scope). */
  onMemberJoin(member: GuildMember): void {
    if (isMirrorPollingMode(process.env) || member.user?.bot) return;
    if (member.guild.id !== getConfiguredGuildId()) return;
    this.fire("member_join", () => reconcileRepRolesForUser(this.client, { discordUserId: member.id }));
  }
}

let runtime: TrackedClanRepRoleSyncRuntime | null = null;

/** Purpose: create (once) and return the process-wide rep role sync runtime for a client. */
export function getTrackedClanRepRoleSyncRuntime(client: Client): TrackedClanRepRoleSyncRuntime {
  if (!runtime) runtime = new TrackedClanRepRoleSyncRuntime(client);
  return runtime;
}
