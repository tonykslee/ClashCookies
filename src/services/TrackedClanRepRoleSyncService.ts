import { Client, Guild, GuildMember, PermissionFlagsBits, Role } from "discord.js";
import { prisma } from "../prisma";
import { dozzleLog } from "../helper/dozzleLogger";
import { formatError } from "../helper/formatError";
import { onPlayerLinkChanged } from "./playerLinkChangeNotifier";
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

export type RepRoleUnsafeReason =
  | "role_not_in_guild"
  | "everyone_role"
  | "managed_role"
  | "privileged_role"
  | "bot_cannot_manage_role";

export const REP_ROLE_UNSAFE_MESSAGES: Record<RepRoleUnsafeReason, string> = {
  role_not_in_guild: "that role does not belong to this server",
  everyone_role: "@everyone cannot be used as a rep role",
  managed_role: "integration/bot-managed roles cannot be used as a rep role",
  privileged_role:
    "roles with administrative or moderation permissions cannot be used as a rep role (rep roles are notification targets only)",
  bot_cannot_manage_role:
    "the bot cannot manage that role (it needs Manage Roles and its highest role must be above the rep role)",
};

type RoleLike = Pick<Role, "id" | "managed" | "permissions" | "editable"> & { guild: { id: string } };

/** Purpose: decide whether a role is safe for the bot to own as a clan rep role. */
export function assessRepRoleSafety(role: RoleLike, expectedGuildId: string): RepRoleUnsafeReason | null {
  if (role.guild.id !== expectedGuildId) return "role_not_in_guild";
  if (role.id === expectedGuildId) return "everyone_role";
  if (role.managed) return "managed_role";
  if (PRIVILEGED_PERMISSIONS.some((flag) => role.permissions.has(flag))) return "privileged_role";
  if (!role.editable) return "bot_cannot_manage_role";
  return null;
}

/** Purpose: find another configured purpose that already owns this role ID (shared/conflicting roles). */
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
  const clans = await prisma.trackedClan.findMany({
    where: {
      OR: [
        { clanRoleId: input.roleId },
        { leadRoleId: input.roleId },
        { notifyRole: input.roleId },
        { repRoleId: input.roleId },
      ],
    },
    select: { tag: true, clanRoleId: true, leadRoleId: true, notifyRole: true, repRoleId: true },
  });
  for (const clan of clans) {
    const sameClan = normalizeClanTag(clan.tag) === normalizeClanTag(input.clanTag);
    if (clan.repRoleId === input.roleId && !sameClan) {
      return `it is already the rep role for ${clan.tag}`;
    }
    if (clan.clanRoleId === input.roleId) return `it is already the clan role for ${clan.tag}`;
    if (clan.leadRoleId === input.roleId) return `it is already the lead role for ${clan.tag}`;
    if (clan.notifyRole === input.roleId) return `it is already the notify role for ${clan.tag}`;
  }
  const [autoroleConfig, autoroleRule] = await Promise.all([
    prisma.autoRoleGuildConfig.findFirst({
      where: {
        guildId: input.guildId,
        OR: [
          { verifiedRoleId: input.roleId },
          { familyRoleId: input.roleId },
          { cwlClanRoleId: input.roleId },
          { nonMemberRoleId: input.roleId },
        ],
      },
      select: { guildId: true },
    }),
    prisma.autoRoleRule.findFirst({
      where: { guildId: input.guildId, discordRoleId: input.roleId },
      select: { id: true },
    }),
  ]);
  if (autoroleConfig || autoroleRule) return "it is already managed by autorole";
  return null;
}

export type RepRoleReconcileStatus =
  | "synced"
  | "no_role_configured"
  | "role_not_found"
  | "role_unsafe"
  | "skipped_mirror"
  | "holders_incomplete"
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
  if (result.status === "role_not_found") return "rep role sync skipped: role not found in a server the bot is in";
  if (result.status === "role_unsafe") return `rep role sync skipped: ${result.detail ?? "role is not manageable"}`;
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

/** Purpose: locate the guild containing a role from the gateway cache (no API call; role IDs are globally unique). */
function findGuildForRole(client: Client, roleId: string): Guild | null {
  for (const guild of client.guilds.cache.values()) {
    if (guild.roles.cache.has(roleId)) return guild;
  }
  return null;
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

async function fetchMemberOrNull(guild: Guild, userId: string): Promise<GuildMember | "absent" | "error"> {
  try {
    return await guild.members.fetch(userId);
  } catch (error) {
    const code = (error as { code?: number } | null)?.code;
    return code === 10007 || code === 10013 ? "absent" : "error";
  }
}

type RoleBinding = { clanTag: string; roleId: string };

async function loadRoleBindings(): Promise<RoleBinding[]> {
  const rows = await prisma.trackedClan.findMany({
    where: { repRoleId: { not: null } },
    select: { tag: true, repRoleId: true },
    orderBy: { tag: "asc" },
  });
  return rows
    .map((row) => ({ clanTag: normalizeClanTag(row.tag), roleId: String(row.repRoleId ?? "").trim() }))
    .filter((row) => row.clanTag && row.roleId);
}

/**
 * Purpose: reconcile the rep role for one clan, or (clanTag omitted) every configured clan.
 * Removals require complete DB reads and a complete guild member list; adds never do.
 */
export async function reconcileRepRoles(
  client: Client,
  options: { clanTags?: string[]; now?: () => number } = {},
): Promise<RepRoleReconcileResult[]> {
  if (isMirrorPollingMode(process.env)) {
    return (options.clanTags ?? []).map((tag) => emptyResult(tag, null, "skipped_mirror"));
  }
  const requested = options.clanTags?.map((tag) => normalizeClanTag(tag)).filter(Boolean);
  let bindings: RoleBinding[];
  let expected: Awaited<ReturnType<typeof loadExpectedRepUsersByClan>>;
  try {
    bindings = (await loadRoleBindings()).filter((b) => !requested || requested.includes(b.clanTag));
    expected = await loadExpectedRepUsersByClan(bindings.map((b) => b.clanTag));
  } catch (error) {
    dozzleLog.error(`[clan-rep-role] event=source_read_failed error=${formatError(error)}`);
    return (requested ?? []).map((tag) => emptyResult(tag, null, "error", "source read failed"));
  }

  const results: RepRoleReconcileResult[] = [];
  const requestedWithoutRole = (requested ?? []).filter((tag) => !bindings.some((b) => b.clanTag === tag));
  for (const tag of requestedWithoutRole) results.push(emptyResult(tag, null, "no_role_configured"));

  // Group by role so a (legacy/misconfigured) shared role keeps the union of every clan's reps.
  const bindingsByRole = new Map<string, RoleBinding[]>();
  for (const binding of bindings) {
    bindingsByRole.set(binding.roleId, [...(bindingsByRole.get(binding.roleId) ?? []), binding]);
  }
  const memberListByGuild = new Map<string, Map<string, GuildMember> | null>();

  for (const [roleId, roleBindings] of bindingsByRole) {
    const wantedUserIds = new Set<string>();
    let unlinked = 0;
    for (const binding of roleBindings) {
      for (const userId of expected.usersByClan.get(binding.clanTag) ?? []) wantedUserIds.add(userId);
      unlinked += expected.unlinkedTagCountByClan.get(binding.clanTag) ?? 0;
    }
    const guild = findGuildForRole(client, roleId);
    const role = guild?.roles.cache.get(roleId) ?? null;
    const base = (status: RepRoleReconcileStatus, detail?: string) => {
      for (const binding of roleBindings) {
        const result = emptyResult(binding.clanTag, roleId, status, detail);
        result.expectedUserCount = wantedUserIds.size;
        results.push(result);
      }
    };
    if (!guild || !role) {
      base("role_not_found");
      continue;
    }
    const unsafe = assessRepRoleSafety(role, guild.id);
    if (unsafe) {
      base("role_unsafe", REP_ROLE_UNSAFE_MESSAGES[unsafe]);
      continue;
    }

    const result = emptyResult(roleBindings[0]!.clanTag, roleId, "synced");
    result.expectedUserCount = wantedUserIds.size;
    result.unlinkedRepTagCount = unlinked;

    for (const userId of wantedUserIds) {
      const member = await fetchMemberOrNull(guild, userId);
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
      try {
        await member.roles.add(roleId, "Clan rep role sync");
        result.added.push(userId);
      } catch (error) {
        result.failedUserIds.push(userId);
        dozzleLog.warn(
          `[clan-rep-role] event=role_add_failed guild_id=${guild.id} role_id=${roleId} user_id=${userId} error=${formatError(error)}`,
        );
      }
    }

    // Removals: only when the expected set is certain (reads above did not throw) and the holder list is complete.
    if (!memberListByGuild.has(guild.id)) memberListByGuild.set(guild.id, await loadCompleteMembers(guild));
    const members = memberListByGuild.get(guild.id) ?? null;
    if (!members) {
      result.removalsSkipped = true;
    } else {
      for (const member of members.values()) {
        if (!member.roles.cache.has(roleId) || wantedUserIds.has(member.id)) continue;
        try {
          await member.roles.remove(roleId, "Clan rep role sync");
          result.removed.push(member.id);
        } catch (error) {
          result.failedUserIds.push(member.id);
          dozzleLog.warn(
            `[clan-rep-role] event=role_remove_failed guild_id=${guild.id} role_id=${roleId} user_id=${member.id} error=${formatError(error)}`,
          );
        }
      }
    }
    for (const binding of roleBindings) {
      results.push({ ...result, clanTag: binding.clanTag });
    }
  }

  return results;
}

/**
 * Purpose: reconcile a single user across every rep role in one guild (link change, rep add/remove, member join).
 * Scoped to that user, so it never needs a full member list; removal is safe because DB reads either succeed or throw.
 */
export async function reconcileRepRolesForUser(
  client: Client,
  input: { discordUserId: string; guildId?: string },
): Promise<{ added: string[]; removed: string[]; failed: string[] }> {
  const outcome = { added: [] as string[], removed: [] as string[], failed: [] as string[] };
  if (isMirrorPollingMode(process.env)) return outcome;
  const userId = normalizeDiscordUserId(input.discordUserId);
  if (!userId) return outcome;

  const bindings = (await loadRoleBindings()).filter((binding) => {
    const guild = findGuildForRole(client, binding.roleId);
    return guild && (!input.guildId || guild.id === input.guildId);
  });
  if (bindings.length === 0) return outcome;
  const expected = await loadExpectedRepUsersByClan(bindings.map((b) => b.clanTag));

  const wantedByRole = new Map<string, boolean>();
  for (const binding of bindings) {
    const wanted = expected.usersByClan.get(binding.clanTag)?.has(userId) ?? false;
    wantedByRole.set(binding.roleId, (wantedByRole.get(binding.roleId) ?? false) || wanted);
  }

  const memberByGuild = new Map<string, GuildMember | "absent" | "error">();
  for (const [roleId, wanted] of wantedByRole) {
    const guild = findGuildForRole(client, roleId);
    const role = guild?.roles.cache.get(roleId);
    if (!guild || !role || assessRepRoleSafety(role, guild.id)) continue;
    if (!memberByGuild.has(guild.id)) memberByGuild.set(guild.id, await fetchMemberOrNull(guild, userId));
    const member = memberByGuild.get(guild.id)!;
    if (member === "error") {
      outcome.failed.push(roleId);
      continue;
    }
    if (member === "absent") continue;
    const has = member.roles.cache.has(roleId);
    if (wanted === has) continue;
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

/**
 * Purpose: release a role that is no longer configured for a clan (replace/clear/clan removal).
 * Removes it only from users who currently qualify as that clan's reps and who no longer have another reason to hold it;
 * never sweeps other holders and never deletes the role.
 */
export async function releaseRepRole(
  client: Client,
  input: { roleId: string; clanTag: string; userIds?: string[] },
): Promise<RepRoleReconcileResult> {
  const clanTag = normalizeClanTag(input.clanTag);
  const result = emptyResult(clanTag, input.roleId, "synced");
  if (isMirrorPollingMode(process.env)) return { ...result, status: "skipped_mirror" };
  const guild = findGuildForRole(client, input.roleId);
  const role = guild?.roles.cache.get(input.roleId);
  if (!guild || !role) return { ...result, status: "role_not_found" };
  const unsafe = assessRepRoleSafety(role, guild.id);
  if (unsafe) return { ...result, status: "role_unsafe", detail: REP_ROLE_UNSAFE_MESSAGES[unsafe] };
  let userIds: Set<string>;
  try {
    const stillBound = (await loadRoleBindings()).some(
      (b) => b.roleId === input.roleId && b.clanTag !== clanTag,
    );
    if (stillBound) return { ...result, status: "role_unsafe", detail: "role is still used by another clan" };
    if (input.userIds) {
      userIds = new Set(input.userIds);
    } else {
      const expected = await loadExpectedRepUsersByClan([clanTag]);
      userIds = expected.usersByClan.get(clanTag) ?? new Set();
    }
  } catch (error) {
    return { ...result, status: "error", detail: formatError(error) };
  }
  result.expectedUserCount = userIds.size;
  for (const userId of userIds) {
    const member = await fetchMemberOrNull(guild, userId);
    if (member === "absent") continue;
    if (member === "error") {
      result.failedUserIds.push(userId);
      continue;
    }
    if (!member.roles.cache.has(input.roleId)) continue;
    try {
      await member.roles.remove(input.roleId, "Clan rep role released");
      result.removed.push(userId);
    } catch (error) {
      result.failedUserIds.push(userId);
      dozzleLog.warn(
        `[clan-rep-role] event=role_release_failed guild_id=${guild.id} role_id=${input.roleId} user_id=${userId} error=${formatError(error)}`,
      );
    }
  }
  return result;
}

/** Purpose: capture a clan's rep role and qualifying users before the clan row (and its rep rows) is deleted. */
export async function snapshotRepRoleForRelease(
  clanTagInput: string,
): Promise<{ roleId: string; userIds: string[] } | null> {
  const clanTag = normalizeClanTag(clanTagInput);
  const row = await prisma.trackedClan.findUnique({ where: { tag: clanTag }, select: { repRoleId: true } });
  const roleId = String(row?.repRoleId ?? "").trim();
  if (!roleId) return null;
  const expected = await loadExpectedRepUsersByClan([clanTag]);
  return { roleId, userIds: [...(expected.usersByClan.get(clanTag) ?? [])] };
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

/** Purpose: process-wide runtime that serializes reconciles and wires link/join/startup triggers. */
export class TrackedClanRepRoleSyncRuntime {
  private queue: Promise<unknown> = Promise.resolve();
  private timer: ReturnType<typeof setInterval> | null = null;
  private unsubscribe: (() => void) | null = null;

  constructor(private readonly client: Client) {}

  private enqueue(label: string, work: () => Promise<unknown>): void {
    this.queue = this.queue
      .then(work)
      .catch((error) => {
        dozzleLog.error(`[clan-rep-role] event=reconcile_failed trigger=${label} error=${formatError(error)}`);
      });
  }

  /** Purpose: start startup + low-frequency DB-only reconcile (active polling mode only) and link-change listener. */
  start(): void {
    if (this.timer || isMirrorPollingMode(process.env)) return;
    this.unsubscribe = onPlayerLinkChanged((change) => {
      const userIds = (change.discordUserIds ?? []).map((id) => normalizeDiscordUserId(id)).filter(Boolean) as string[];
      const tags = (change.playerTags ?? []).filter(Boolean) as string[];
      this.enqueue("link_change", async () => {
        const users = new Set(userIds);
        for (const id of await listDiscordUserIdsForPlayerTags(tags)) users.add(id);
        for (const userId of users) await reconcileRepRolesForUser(this.client, { discordUserId: userId });
      });
    });
    const runAll = (label: string) =>
      this.enqueue(label, async () => {
        const results = await reconcileRepRoles(this.client);
        for (const r of results) {
          dozzleLog.info(
            `[clan-rep-role] event=reconciled trigger=${label} clan_tag=${r.clanTag} role_id=${r.roleId} status=${r.status} added=${r.added.length} removed=${r.removed.length} failed=${r.failedUserIds.length} removals_skipped=${r.removalsSkipped}`,
          );
        }
      });
    runAll("startup");
    this.timer = setInterval(() => runAll("interval"), REP_ROLE_RECONCILE_INTERVAL_MS);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.unsubscribe?.();
    this.unsubscribe = null;
  }

  /** Purpose: reconcile a joining member (cheap, single-user scope). */
  onMemberJoin(member: GuildMember): void {
    if (isMirrorPollingMode(process.env) || member.user?.bot) return;
    this.enqueue("member_join", () =>
      reconcileRepRolesForUser(this.client, { discordUserId: member.id, guildId: member.guild.id }),
    );
  }
}

let runtime: TrackedClanRepRoleSyncRuntime | null = null;

/** Purpose: create (once) and return the process-wide rep role sync runtime for a client. */
export function getTrackedClanRepRoleSyncRuntime(client: Client): TrackedClanRepRoleSyncRuntime {
  if (!runtime) runtime = new TrackedClanRepRoleSyncRuntime(client);
  return runtime;
}
