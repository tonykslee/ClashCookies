import { holdsLeaderRole } from "./GuildFeatureAccess";
import {
  ButtonInteraction,
  ChannelSelectMenuInteraction,
  RoleSelectMenuInteraction,
  ChatInputCommandInteraction,
  ModalSubmitInteraction,
  PermissionFlagsBits,
  StringSelectMenuInteraction,
} from "discord.js";
import { ADDITIONAL_GUILD_COMMAND_NAMES } from "./AdditionalGuildCommandRegistration";
import { SettingsService } from "./SettingsService";

export const MANAGE_COMMAND_ROLES_COMMAND = "permission";

/**
 * Family targets for `!` prefix commands. They share the `/permission` policy store; there is no
 * per-alias ACL. Layout and clan shortcuts are Administrator-only until granted; the others default to
 * everyone and keep their own ticket gates (see PrefixCommandService).
 */
export const PREFIX_COMMAND_PERMISSION_TARGETS = [
  "prefix:layout",
  "prefix:clan",
  "prefix:welcome",
  "prefix:help",
  "prefix:ticket",
] as const;
export type PrefixPermissionTarget = (typeof PREFIX_COMMAND_PERMISSION_TARGETS)[number];

/** Purpose: whether a target is one of the `!` prefix families, which treat `@everyone` as the public-default switch. */
export function isPrefixPermissionTarget(target: string): boolean {
  return (PREFIX_COMMAND_PERMISSION_TARGETS as readonly string[]).includes(target);
}

/** Purpose: label a permission target as the user types it (`/ticket` or `!` families). */
export function formatPermissionTargetLabel(target: string): string {
  return target.startsWith("prefix:") ? `!${target.slice("prefix:".length)} commands` : `/${target}`;
}
export const FWA_LEADER_ROLE_SETTING_KEY = "fwa_leader_role";

export const COMMAND_PERMISSION_TARGETS = [
  "weight-lab-link",
  "release-notes",
  "developer",
  "announce:local-time",
  "announce:template",
  "help",
  "ticket",
  "ticket:setup",
  "ticket:type:create",
  "ticket:type:edit",
  "ticket:type:list",
  "ticket:type:view",
  "ticket:type:enable",
  "ticket:type:disable",
  "ticket:panel:create",
  "ticket:panel:edit",
  "ticket:panel:publish",
  "ticket:panel:view",
  "ticket:panel:list",
  "ticket:settings",
  "ticket:embed:add",
  "ticket:embed:edit",
  "ticket:embed:remove",
  "ticket:embed:move",
  "ticket:embed:list",
  "ticket:embed:preview",
  "ticket:embed:default",
  "ticket:command:set",
  "ticket:command:list",
  "ticket:command:remove",
  "ticket:search",
  "ticket:player:add",
  "ticket:player:remove",
  "ticket:add",
  "ticket:remove",
  "dusk",
  "duskit",
  "transfer-hub",
  "dusk-admin",
  "dusk-admin:audit",
  "dusk-admin:adjust",
  "dusk-admin:reverse",
  "dusk-admin:resolve",
  "dusk-admin:reconcile",
  "dusk-admin:consume-win",
  "transfer-control",
  "emoji",
  "emoji:add",
  "example",
  "lastseen",
  "inactive",
  "role-users",
  "accounts",
  "account",
  "accounts:add-weight",
  "todo",
  "remindme",
  "remindme:set",
  "remindme:list",
  "remindme:remove",
  "reminders",
  "reminders:create",
  "reminders:list",
  "reminders:reconcile-cwl",
  "reminders:audit-cwl",
  "reminders:edit",
  "link",
  "layout",
  "layout-admin",
  "base-contest",
  "base-contest:setup",
  "base-contest:voting",
  "base-contest:results",
  "base-contest:resolve",
  "base-contest:tiebreak",
  "base-contest:publish",
  "base-contest:export",
  "base-contest:feature",
  "base-contest:audit",
  "base-contest:reconcile",
  "dump",
  "link:create",
  "link:create:other-user",
  "link:delete",
  "link:verify",
  "link:status",
  "link:list",
  "link:embed",
  "link:sync-clashperk",
  "link:create:admin",
  "link:delete:admin",
  "war",
  "notify",
  "warplan",
  "clan:configure",
  "clan:rep:add",
  "clan:rep:remove",
  "clan:rep:list",
  "clan:rep:time",
  "clan:rep:timezone",
  "clan:cwl-tags",
  "clan:raid-tags",
  "clan:remove",
  "clan:list",
  "raids",
  "raids:overview",
  "raids:intel",
  "raids:review",
  "raids:history",
  "raids:history:other-user",
  "raids:roster:add",
  "raids:roster:status",
  "sheet:link",
  "sheet:unlink",
  "sheet:show",
  "sheet:refresh",
  "compo:advice",
  "compo:state",
  "compo:place",
  "compo:fill",
  "cc:player",
  "cc:clan",
  "notify:war",
  "fwa:points",
  "fwa:match",
  "fwa:mail:send",
  "fwa:match-checklist",
  "fwa:violations",
  "fwa:layout",
  "fwa:layout-move",
  "fwa:layout-retitle",
  "fwa:blacklist-import",
  "fwa:blacklist-samples:rebuild",
  "fwa:blacklist-profile:rebuild",
  "fwa:compliance",
  "fwa:police",
  "fwa:base-swap",
  "fwa:weight-link",
  "fwa:weight-health",
  "fwa:weight-alert",
  "defer",
  "defer:add",
  "defer:list",
  "defer:config",
  "defer:remove",
  "defer:clear",
  "fwa:leader-role",
  "link:create:admin",
  "link:delete:admin",
  "force:sync:data",
  "force:sync:mail",
  "force:sync:warid",
  "force:mail:update",
  "force:refresh:heatmapref",
  "remaining",
  "remaining:war",
  "remaining:cwl",
  "potion",
  "potion:calc",
  "clan-health",
  "repwork",
  "telemetry",
  "telemetry:report",
  "telemetry:schedule:set",
  "telemetry:schedule:show",
  "telemetry:schedule:disable",
  "telemetry:schedule:run-now",
  "recruitment:show",
  "recruitment:edit",
  "recruitment:dashboard",
  "recruitment:profile:view",
  "recruitment:profile:set",
  "recruitment:profile:list",
  "recruitment:countdown:start",
  "recruitment:countdown:settings",
  "recruitment:countdown:status",
  "kick-list:build",
  "kick-list:add",
  "kick-list:remove",
  "kick-list:show",
  "kick-list:clear",
  "autorole",
  "autorole:config",
  "autorole:config:show",
  "autorole:config:set",
  "autorole:rules",
  "autorole:rules:list",
  "autorole:rules:add",
  "autorole:rules:edit",
  "autorole:rules:remove",
  "autorole:exclusions",
  "autorole:exclusions:list",
  "autorole:exclusions:add-user",
  "autorole:exclusions:remove-user",
  "autorole:exclusions:add-role",
  "autorole:exclusions:remove-role",
  "autorole:refresh:user",
  "autorole:refresh:role",
  "autorole:refresh",
  "fillers",
  "fillers:list",
  "fillers:set",
  "sync",
  "sync:readiness",
  "sync:retrospective",
  "sync:time:post",
  "sync:post:status",
  "say",
  "shop",
  "copy-channel",
  "bot-logs",
  "bot:status",
  "bot:poll:status",
  "ban",
  "ban:add",
  "ban:list",
  "ban:remove",
  "unlinked",
  "unlinked:set-alert",
  "unlinked:list",
  "cwl",
  "cwl:activity",
  "cwl:camping",
  "cwl:members",
  "cwl:rotations",
  "cwl:rotations:show",
  "cwl:rotations:create",
  "cwl:rotations:import",
  "cwl:rotations:export",
  "roster:create",
  "roster:list",
  "roster:show",
  "roster:set",
  "roster:reset",
  "roster:post",
  "roster:manage",
  "roster:ping",
  "roster:edit",
  "roster:delete",
  "roster:report",
  "roster:refresh",
  "roster:season",
  `${MANAGE_COMMAND_ROLES_COMMAND}:add`,
  `${MANAGE_COMMAND_ROLES_COMMAND}:remove`,
  `${MANAGE_COMMAND_ROLES_COMMAND}:list`,
  ...PREFIX_COMMAND_PERMISSION_TARGETS,
] as const;

const OWNER_ONLY_TARGETS = new Set<string>(["release-notes"]);

function isOwnerOnlyTarget(target: string): boolean {
  return OWNER_ONLY_TARGETS.has(target);
}

export type CommandPermissionTarget =
  (typeof COMMAND_PERMISSION_TARGETS)[number];

/**
 * Purpose: the targets `/permission` may show or change in one server. The configured server
 * (`GUILD_ID`) keeps every target. Any other server only sees targets of commands registered there,
 * so its administrators cannot browse or pre-configure FWA, raid or other unreviewed commands, and the
 * `!` families (answered only in the configured server) are never offered.
 */
export function getPermissionTargetsForGuild(
  guildId: string | null | undefined,
): readonly CommandPermissionTarget[] {
  const primaryId = String(process.env.GUILD_ID ?? "").trim();
  if (guildId && guildId === primaryId) return COMMAND_PERMISSION_TARGETS;
  return COMMAND_PERMISSION_TARGETS.filter(
    (target) =>
      !isPrefixPermissionTarget(target) &&
      ADDITIONAL_GUILD_COMMAND_NAMES.has(target.split(":")[0]) &&
      // Outside `GUILD_ID`, `/clan` is Administrator-only and has no role policy; these targets name the FWA command.
      target.split(":")[0] !== "clan" &&
      !PRIMARY_ONLY_LINKING_TARGETS.has(target),
  );
}

/** Parts of `/link` and `/accounts` that other servers do not get. */
const PRIMARY_ONLY_LINKING_TARGETS: ReadonlySet<string> = new Set([
  "accounts:add-weight",
  "link:create:other-user",
  "link:create:admin",
  "link:delete:admin",
  "link:list",
  "link:embed",
  "link:sync-clashperk",
]);

type GuildInteraction =
  | ButtonInteraction
  | ChatInputCommandInteraction
  | ModalSubmitInteraction
  | StringSelectMenuInteraction
  | RoleSelectMenuInteraction
  | ChannelSelectMenuInteraction;

const ADMIN_DEFAULT_TARGETS = new Set<string>([
  "layout-admin",
  "base-contest:setup",
  "base-contest:voting",
  "base-contest:results",
  "base-contest:resolve",
  "base-contest:tiebreak",
  "base-contest:publish",
  "base-contest:export",
  "base-contest:feature",
  "base-contest:audit",
  "base-contest:reconcile",
  "announce:local-time",
  "ticket",
  "ticket:setup",
  "ticket:type:create",
  "ticket:type:edit",
  "ticket:type:list",
  "ticket:type:view",
  "ticket:type:enable",
  "ticket:type:disable",
  "ticket:panel:create",
  "ticket:panel:edit",
  "ticket:panel:publish",
  "ticket:panel:view",
  "ticket:panel:list",
  "ticket:settings",
  "ticket:embed:add",
  "ticket:embed:edit",
  "ticket:embed:remove",
  "ticket:embed:move",
  "ticket:embed:list",
  "ticket:embed:preview",
  "ticket:embed:default",
  "ticket:command:set",
  "ticket:command:list",
  "ticket:command:remove",
  "dusk-admin:audit",
  "clan:configure",
  "clan:rep:add",
  "clan:rep:remove",
  "clan:rep:timezone",
  "clan:cwl-tags",
  "clan:raid-tags",
  "clan:remove",
  "reminders",
  "reminders:create",
  "reminders:list",
  "reminders:reconcile-cwl",
  "reminders:audit-cwl",
  "reminders:edit",
  "sheet:link",
  "sheet:unlink",
  "sheet:show",
  "emoji:add",
  "example",
  "telemetry",
  "kick-list:clear",
  "notify:war",
  "link:embed",
  "link:sync-clashperk",
  "link:delete:admin",
  "bot-logs",
  "prefix:layout",
  "prefix:clan",
  "bot:status",
  "warplan",
  "ban",
  "ban:add",
  "ban:list",
  "ban:remove",
  "fwa:leader-role",
  "fwa:layout-move",
  "fwa:layout-retitle",
  "force:sync:data",
  "force:sync:mail",
  "force:sync:warid",
  "force:mail:update",
  "force:refresh:heatmapref",
  "cwl:rotations:create",
  "cwl:rotations:import",
  "cwl:rotations:export",
  "roster:create",
  "roster:set",
  "roster:reset",
  "roster:post",
  "roster:manage",
  "roster:ping",
  "roster:edit",
  "roster:delete",
  "roster:report",
  "roster:refresh",
  "roster:season",
  "autorole",
  "autorole:config",
  "autorole:rules",
  "autorole:exclusions",
  "autorole:refresh:user",
  "autorole:refresh:role",
  "fillers",
  "fillers:list",
  "fillers:set",
  "bot:poll:status",
  `${MANAGE_COMMAND_ROLES_COMMAND}:add`,
  `${MANAGE_COMMAND_ROLES_COMMAND}:remove`,
]);

/**
 * Ticket staff are not administrators, so these do not inherit `/ticket`'s default. Each one checks
 * the caller's ticket roles itself.
 */
export const TICKET_STAFF_TARGETS = ["ticket:search", "ticket:player:add", "ticket:player:remove", "ticket:add", "ticket:remove"];

const FWA_LEADER_DEFAULT_TARGETS = new Set<string>([
  "clan:list",
  "sheet:refresh",
  "compo:advice",
  "compo:state",
  "compo:place",
  "compo:fill",
  "fwa:points",
  "fwa:match",
  "fwa:match-checklist",
  "fwa:violations",
  "fwa:blacklist-import",
  "fwa:blacklist-samples:rebuild",
  "fwa:blacklist-profile:rebuild",
  "fwa:compliance",
  "fwa:police",
  "fwa:base-swap",
  "fwa:weight-link",
  "fwa:weight-health",
  "fwa:weight-alert",
  "defer",
  "accounts:add-weight",
  "defer:add",
  "defer:list",
  "defer:config",
  "defer:remove",
  "defer:clear",
  "clan:rep:list",
  "clan:rep:time",
  "fwa:mail:send",
  "link:create:other-user",
  "raids:review",
  "raids:history:other-user",
  "recruitment:show",
  "recruitment:edit",
  "recruitment:dashboard",
  "recruitment:profile:view",
  "recruitment:profile:set",
  "recruitment:profile:list",
  "recruitment:countdown:start",
  "recruitment:countdown:settings",
  "recruitment:countdown:status",
  "kick-list:build",
  "kick-list:add",
  "kick-list:remove",
  "kick-list:show",
  "autorole:refresh",
  "fillers",
  "fillers:list",
  "fillers:set",
  "sync:readiness",
  "sync:retrospective",
  "sync:time:post",
  "sync:post:status",
  "inactive",
  "clan-health",
  "repwork",
  "unlinked",
  "unlinked:set-alert",
  "unlinked:list",
  "cwl:activity",
  "cwl:camping",
]);

/** Purpose: command roles key. */
function normalizePermissionTargetNamespace(commandName: string): string {
  const normalized = String(commandName ?? "").trim();
  if (normalized === "clan") return "tracked-clan";
  if (normalized.startsWith("clan:")) return `tracked-clan:${normalized.slice("clan:".length)}`;
  return normalized;
}

/**
 * Purpose: locate the `/permission` policy store belonging to one server. The configured `GUILD_ID`
 * server keeps the original unprefixed keys, so its stored policy needs no migration and an older
 * binary still reads it. Every other server has its own prefix and never reads or writes those keys.
 * With no `GUILD_ID` there is no owner to separate from and the original keys are used; startup
 * requires `GUILD_ID`, so that is not a supported runtime.
 */
export function commandPolicyKeyPrefix(guildId: string): string {
  const owner = String(process.env.GUILD_ID ?? "").trim();
  return !owner || guildId === owner ? "" : `guild:${guildId}:`;
}

/** Purpose: build one server's four setting keys for a permission target. */
function commandPolicyKeys(commandName: string, guildId: string) {
  const prefix = commandPolicyKeyPrefix(guildId);
  const target = normalizePermissionTargetNamespace(commandName);
  return {
    /** Legacy restrictive whitelist. */
    roles: `${prefix}command_roles:${target}`,
    additions: `${prefix}command_roles_additions:${target}`,
    exclusions: `${prefix}command_roles_exclusions:${target}`,
    restrictiveMarker: `${prefix}command_roles_restrictive:${target}`,
  };
}

/** Purpose: fwa leader role key. */
function fwaLeaderRoleKey(guildId: string): string {
  return `${FWA_LEADER_ROLE_SETTING_KEY}:${guildId}`;
}

/** Purpose: parse role ids. */
function parseRoleIds(input: string | null): string[] {
  if (!input) return [];
  const parts = input
    .split(",")
    .map((s) => s.trim())
    .filter((s) => /^\d+$/.test(s));
  return [...new Set(parts)];
}

/** Purpose: stringify role ids. */
function stringifyRoleIds(roleIds: string[]): string {
  return [...new Set(roleIds)].join(",");
}

/** Purpose: get interaction role ids. */
async function getInteractionRoleIds(
  interaction: GuildInteraction,
): Promise<string[]> {
  if (!interaction.inGuild()) return [];

  const member = interaction.member;
  if (member && "roles" in member) {
    const roles = member.roles;
    if (Array.isArray(roles)) {
      return roles;
    }
    if (roles && "cache" in roles) {
      return [...roles.cache.keys()];
    }
  }

  const guild = interaction.guild;
  if (!guild) return [];

  const fetched = await guild.members.fetch(interaction.user.id);
  return [...fetched.roles.cache.keys()];
}

/** Purpose: is admin default target. */
function isAdminDefaultTarget(target: string): boolean {
  return ADMIN_DEFAULT_TARGETS.has(target);
}

/** Purpose: is fwa leader default target. */
function isFwaLeaderDefaultTarget(target: string): boolean {
  return FWA_LEADER_DEFAULT_TARGETS.has(target);
}

/** Purpose: is known target. */
function isKnownTarget(target: string): target is CommandPermissionTarget {
  return (COMMAND_PERMISSION_TARGETS as readonly string[]).includes(target);
}

/** What a server's leader role may do without a grant. Server-wide settings (`set`, `reset`) are not included. */
const LEADER_ROLE_TARGETS: ReadonlySet<string> = new Set(
  ["create", "list", "show", "post", "ping", "manage", "edit", "delete", "report", "refresh"].map((sub) => `roster:${sub}`),
);

type PermissionDefaultKind = "everyone" | "fwa_leader" | "administrator" | "owner";

type StoredPermissionPolicy = {
  legacyRoleIds: string[];
  addedRoleIds: string[];
  excludedRoleIds: string[];
  hasLegacyRestrictivePolicy: boolean;
  hasCustomPolicy: boolean;
};

export type CommandPermissionPolicyLayer = StoredPermissionPolicy & {
  target: string;
};

export type CommandPermissionPolicy = StoredPermissionPolicy & {
  requestedTarget: string;
  sourceTarget: string;
  inheritedFrom: string | null;
  defaultKind: PermissionDefaultKind | "legacy_restrictive";
  layers: CommandPermissionPolicyLayer[];
};

export type PermissionRoleMutation = {
  roleId: string;
  outcome:
    | "added"
    | "restored"
    | "already_allowed"
    | "removed"
    | "excluded"
    | "already_excluded"
    | "administrator_bypass"
    | "no_op";
  policy: CommandPermissionPolicy;
};

export type EffectiveAllowedRoleSummary = {
  everyone: boolean;
  roleIds: string[];
  excludedRoleIds: string[];
};

/** Purpose: identify a target's built-in default policy. */
function getPermissionDefaultKind(target: string): PermissionDefaultKind {
  if (isOwnerOnlyTarget(target)) return "owner";
  if (isFwaLeaderDefaultTarget(target)) return "fwa_leader";
  if (isAdminDefaultTarget(target)) return "administrator";
  return "everyone";
}

/** Purpose: whether `@everyone` (the guild id) is excluded from a prefix family, switching its public default off. */
function prefixPublicDefaultOff(policy: CommandPermissionPolicy, guildId?: string | null): boolean {
  return Boolean(guildId) && policy.excludedRoleIds.includes(guildId!);
}

/** Purpose: format permission role mentions for policy summaries. */
function formatPermissionRoleIds(roleIds: string[]): string {
  return roleIds.length > 0
    ? roleIds.map((roleId) => `<@&${roleId}>`).join(", ")
    : "(none)";
}

/** Purpose: expand permission targets with backward-compatible policy fallbacks. */
function getEffectivePermissionTargets(targets: string[]): string[] {
  const effective: string[] = [];
  for (const target of targets) {
    effective.push(target);
    if (target === "roster:ping") {
      effective.push("roster:manage");
    }
  }
  return [...new Set(effective)];
}

/** Purpose: resolve known parent targets for permission management summaries and mutations. */
function getPermissionManagementTargets(commandName: string): string[] {
  const exactOnlyTargets = new Set([
    ...TICKET_STAFF_TARGETS,
    "autorole:refresh:user",
    "autorole:refresh:role",
    "defer:config",
    "link:create:other-user",
    "raids:review",
    "raids:history:other-user",
    "link:delete:admin",
    "link:embed",
    "link:sync-clashperk",
    "sync:time:post",
    "sync:post:status",
  ]);
  if (exactOnlyTargets.has(commandName)) return [commandName];

  const targets = [commandName];
  const segments = commandName.split(":");
  for (let length = segments.length - 1; length > 0; length -= 1) {
    const parent = segments.slice(0, length).join(":");
    if (isKnownTarget(parent)) targets.push(parent);
  }
  return targets;
}

export function getPermissionTargetPrefixesForCommand(
  commandName: string,
): string[] {
  if (commandName === "find-clan") return ["compo:place"];
  return [commandName];
}

export function hasPermissionTargetForCommand(commandName: string): boolean {
  const prefixes = getPermissionTargetPrefixesForCommand(commandName);
  return COMMAND_PERMISSION_TARGETS.some((target) =>
    prefixes.some(
      (prefix) => target === prefix || target.startsWith(`${prefix}:`),
    ),
  );
}

/** Purpose: get owner bypass ids. */
function getOwnerBypassIds(): Set<string> {
  const raw =
    process.env.OWNER_DISCORD_USER_IDS ?? process.env.OWNER_DISCORD_USER_ID;
  if (!raw) return new Set();
  const ids = raw
    .split(",")
    .map((v) => v.trim())
    .filter((v) => /^\d+$/.test(v));
  return new Set(ids);
}

/** Purpose: has owner bypass. */
function hasOwnerBypass(interaction: GuildInteraction): boolean {
  return hasOwnerBypassForUser(interaction.user.id);
}

/** Purpose: owner bypass for any actor, interaction or message. */
function hasOwnerBypassForUser(userId: string): boolean {
  const owners = getOwnerBypassIds();
  if (owners.size === 0) return false;
  return owners.has(userId);
}

/** Purpose: the identity facts policy evaluation needs, so a message author needs no fake interaction. */
export type PermissionActor = {
  userId: string;
  guildId: string;
  isAdministrator: boolean;
  roleIds: string[];
};

/** Purpose: get command targets from interaction. */
export function getCommandTargetsFromInteraction(
  interaction: ChatInputCommandInteraction,
): string[] {
  const command = interaction.commandName;
  if (command === "find-clan") return getPermissionTargetPrefixesForCommand(command);
  const group = interaction.options.getSubcommandGroup(false);
  const sub = interaction.options.getSubcommand(false);

  const raw: string[] = [];
  if (command === "ticket") {
    const target = group ? `ticket:${group}:${sub}` : `ticket:${sub}`;
    if (TICKET_STAFF_TARGETS.includes(target)) return [target];
  }
  // Weight-bound clearing is a narrower roster edit and shares its existing staff policy.
  if (command === "roster" && sub === "clear-weight-bound") {
    raw.push("roster:edit");
  }
  if (command === "autorole" && sub === "refresh" && group === null) {
    const user = interaction.options.getUser("user", false);
    const role = interaction.options.getRole("role", false);
    if (user) {
      raw.push("autorole:refresh:user");
    }
    if (role) {
      raw.push("autorole:refresh:role");
    }
    if (!user && !role) {
      raw.push("autorole:refresh");
    }
    raw.push(command);
    return raw.filter((target) => isKnownTarget(target));
  }
  if (command === "fillers" && group === null && sub) {
    if (sub === "list") {
      raw.push("fillers:list");
    } else if (sub === "set") {
      raw.push("fillers:set");
    }
    raw.push(command);
    return raw.filter((target) => isKnownTarget(target));
  }
  if (command === "defer" && group === null && sub === "config") {
    raw.push("defer:config");
    return raw.filter((target) => isKnownTarget(target));
  }
  if (command === "post" && group === "sync" && sub === "time") {
    raw.push("sync:time:post");
  } else if (command === "post" && group === "sync" && sub === "status") {
    raw.push("sync:post:status");
  } else if ((command === "sync" || command === "post") && group === "spin" && sub === "status") {
    raw.push("sync:post:status");
  } else if (group && sub) {
    raw.push(`${command}:${group}:${sub}`);
  }
  if (group) {
    raw.push(`${command}:${group}`);
  }
  if (sub) {
    raw.push(`${command}:${sub}`);
  }
  raw.push(command);

  return raw.filter((target) => isKnownTarget(target));
}

export class CommandPermissionService {
  /** Purpose: initialize service dependencies. */
  constructor(private readonly settings = new SettingsService()) {}

  /** Purpose: get fwa leader role id. */
  async getFwaLeaderRoleId(guildId: string): Promise<string | null> {
    const raw = await this.settings.get(fwaLeaderRoleKey(guildId));
    if (!raw || !/^\d+$/.test(raw.trim())) return null;
    return raw.trim();
  }

  /** Purpose: set fwa leader role id. */
  async setFwaLeaderRoleId(guildId: string, roleId: string): Promise<void> {
    await this.settings.set(fwaLeaderRoleKey(guildId), roleId);
  }

  /** Purpose: get one server's legacy whitelist for a target. */
  async getAllowedRoleIds(commandName: string, guildId: string): Promise<string[]> {
    const raw = await this.settings.get(commandPolicyKeys(commandName, guildId).roles);
    return parseRoleIds(raw);
  }

  /** Purpose: load one server's legacy, additive, and excluded role policy state. */
  private async getStoredPermissionPolicy(
    commandName: string,
    guildId: string | null | undefined,
  ): Promise<StoredPermissionPolicy> {
    // No server means no stored policy to consult: only built-in defaults apply.
    const keys = guildId ? commandPolicyKeys(commandName, guildId) : null;
    const [legacyRaw, additionsRaw, exclusionsRaw, restrictiveMarkerRaw] = keys
      ? await Promise.all([
          this.settings.get(keys.roles),
          this.settings.get(keys.additions),
          this.settings.get(keys.exclusions),
          this.settings.get(keys.restrictiveMarker),
        ])
      : [null, null, null, null];
    const legacyRoleIds = parseRoleIds(legacyRaw);
    const addedRoleIds = parseRoleIds(additionsRaw);
    const excludedRoleIds = parseRoleIds(exclusionsRaw);
    const hasLegacyRestrictivePolicy =
      Boolean(restrictiveMarkerRaw?.trim()) || legacyRaw !== null;

    return {
      legacyRoleIds,
      addedRoleIds,
      excludedRoleIds,
      hasLegacyRestrictivePolicy,
      hasCustomPolicy:
        hasLegacyRestrictivePolicy || addedRoleIds.length > 0 || excludedRoleIds.length > 0,
    };
  }

  /** Purpose: persist one role-id list while deleting empty additive state. */
  private async persistRoleIdList(key: string, roleIds: string[]): Promise<void> {
    const uniqueRoleIds = [...new Set(roleIds)].filter((roleId) => /^\d+$/.test(roleId));
    if (uniqueRoleIds.length === 0) {
      await this.settings.delete(key);
      return;
    }
    await this.settings.set(key, stringifyRoleIds(uniqueRoleIds));
  }

  /** Purpose: persist a legacy restrictive whitelist without widening its defaults. */
  private async persistLegacyRoleIds(
    commandName: string,
    guildId: string,
    roleIds: string[],
  ): Promise<void> {
    const keys = commandPolicyKeys(commandName, guildId);
    const uniqueRoleIds = [...new Set(roleIds)].filter((roleId) => /^\d+$/.test(roleId));
    if (uniqueRoleIds.length === 0) {
      await this.settings.delete(keys.roles);
      await this.settings.set(keys.restrictiveMarker, "1");
      return;
    }
    await this.settings.set(keys.roles, stringifyRoleIds(uniqueRoleIds));
  }

  /** Purpose: resolve the first specific policy while retaining additive parent inheritance. */
  async getPermissionPolicy(
    targets: string[] | string,
    guildId?: string | null,
    options?: { includeKnownParents?: boolean },
  ): Promise<CommandPermissionPolicy> {
    const requestedTarget = typeof targets === "string" ? targets : targets[0] ?? "";
    const requestedTargets =
      options?.includeKnownParents === true
        ? getPermissionManagementTargets(requestedTarget)
        : typeof targets === "string"
          ? [targets]
          : targets;
    const effectiveTargets = getEffectivePermissionTargets(requestedTargets);
    const storedPolicies = await Promise.all(
      effectiveTargets.map((target) => this.getStoredPermissionPolicy(target, guildId)),
    );
    const restrictiveIndex = storedPolicies.findIndex(
      (policy) => policy.hasLegacyRestrictivePolicy,
    );
    const fwaDefaultIndex = storedPolicies.findIndex((_, index) =>
      isFwaLeaderDefaultTarget(effectiveTargets[index] ?? ""),
    );
    const adminDefaultIndex = storedPolicies.findIndex((_, index) =>
      isAdminDefaultTarget(effectiveTargets[index] ?? ""),
    );
    const defaultIndex = fwaDefaultIndex >= 0 ? fwaDefaultIndex : adminDefaultIndex;
    const sourceIndex = restrictiveIndex >= 0
      ? restrictiveIndex
      : defaultIndex >= 0
        ? defaultIndex
        : 0;
    const sourceTarget = effectiveTargets[sourceIndex] ?? requestedTargets[0] ?? "";
    const sourcePolicy = storedPolicies[sourceIndex] ?? {
      legacyRoleIds: [],
      addedRoleIds: [],
      excludedRoleIds: [],
      hasLegacyRestrictivePolicy: false,
      hasCustomPolicy: false,
    };
    const includedPolicies = restrictiveIndex >= 0
      ? storedPolicies.slice(0, sourceIndex + 1)
      : storedPolicies;
    const includedLayers = includedPolicies.map((policy, index) => ({
      ...policy,
      target: effectiveTargets[index] ?? "",
    }));
    const addedRoleIds = [
      ...new Set(includedPolicies.flatMap((policy) => policy.addedRoleIds)),
    ];
    const excludedRoleIds = [
      ...new Set(includedPolicies.flatMap((policy) => policy.excludedRoleIds)),
    ];

    return {
      requestedTarget: requestedTarget || sourceTarget,
      sourceTarget,
      inheritedFrom:
        sourceTarget && sourceTarget !== (requestedTarget || sourceTarget)
          ? sourceTarget
          : null,
      defaultKind: restrictiveIndex >= 0
        ? "legacy_restrictive"
        : getPermissionDefaultKind(sourceTarget),
      legacyRoleIds: restrictiveIndex >= 0 ? sourcePolicy.legacyRoleIds : [],
      addedRoleIds,
      excludedRoleIds,
      hasLegacyRestrictivePolicy: restrictiveIndex >= 0,
      hasCustomPolicy: storedPolicies.some((policy) => policy.hasCustomPolicy),
      layers: includedLayers,
    };
  }

  /** Purpose: determine whether a role receives access from a resolved policy. */
  private async roleHasPermission(
    policy: CommandPermissionPolicy,
    roleId: string,
    guildId?: string | null,
  ): Promise<boolean> {
    for (const layer of policy.layers) {
      if (layer.legacyRoleIds.includes(roleId) || layer.addedRoleIds.includes(roleId)) {
        return true;
      }
      if (layer.excludedRoleIds.includes(roleId)) return false;
      if (layer.hasLegacyRestrictivePolicy) return false;
    }
    // Prefix families: an explicit @everyone grant makes every member eligible (named exclusions above still win).
    if (isPrefixPermissionTarget(policy.requestedTarget) && guildId && policy.addedRoleIds.includes(guildId)) return true;
    if (policy.defaultKind === "everyone") {
      // Prefix families: excluding @everyone (the guild id) switches the public default off, so a role
      // is then allowed only by an explicit grant (handled above). Slash targets keep the old rule.
      return !isPrefixPermissionTarget(policy.requestedTarget) || !prefixPublicDefaultOff(policy, guildId);
    }
    if (policy.defaultKind !== "fwa_leader" || !guildId) return false;
    const leaderRoleId = await this.getFwaLeaderRoleId(guildId);
    return leaderRoleId === roleId;
  }

  /** Purpose: resolve the concise effective role list used after permission additions. */
  async getEffectiveAllowedRoleSummary(
    commandName: string,
    guildId?: string | null,
  ): Promise<EffectiveAllowedRoleSummary> {
    const policy = await this.getPermissionPolicy(commandName, guildId, {
      includeKnownParents: true,
    });

    const prefix = isPrefixPermissionTarget(policy.requestedTarget);
    const publicOff = prefix && prefixPublicDefaultOff(policy, guildId);
    const excludedRoleIds: string[] = [];
    for (const roleId of [...new Set(policy.excludedRoleIds)]) {
      if (prefix && roleId === guildId) continue; // reported as the switched-off public default
      if (!(await this.roleHasPermission(policy, roleId, guildId))) {
        excludedRoleIds.push(roleId);
      }
    }

    if (policy.defaultKind === "everyone" && !publicOff) {
      return { everyone: true, roleIds: [], excludedRoleIds };
    }
    if (prefix && guildId && policy.addedRoleIds.includes(guildId)) {
      // An explicit @everyone grant is public access; named exclusions still apply.
      return { everyone: true, roleIds: [], excludedRoleIds };
    }

    const candidateRoleIds: string[] = [];
    if (policy.defaultKind === "fwa_leader" && guildId) {
      const leaderRoleId = await this.getFwaLeaderRoleId(guildId);
      if (leaderRoleId) candidateRoleIds.push(leaderRoleId);
    }
    candidateRoleIds.push(...policy.legacyRoleIds, ...policy.addedRoleIds);

    const roleIds: string[] = [];
    for (const roleId of [...new Set(candidateRoleIds)]) {
      if (await this.roleHasPermission(policy, roleId, guildId)) {
        roleIds.push(roleId);
      }
    }

    return { everyone: false, roleIds, excludedRoleIds: prefix ? excludedRoleIds : [] };
  }

  /** Purpose: add one role without replacing defaults or existing grants. */
  async addRoleAccess(
    commandName: string,
    roleId: string,
    guildId: string,
  ): Promise<PermissionRoleMutation> {
    if (isOwnerOnlyTarget(commandName)) throw new Error("COMMAND_PERMISSION_OWNER_ONLY");
    const normalizedRoleId = String(roleId ?? "").trim();
    if (!guildId) throw new Error("COMMAND_PERMISSION_GUILD_REQUIRED");
    const keys = commandPolicyKeys(commandName, guildId);
    const stored = await this.getStoredPermissionPolicy(commandName, guildId);
    if (!/^\d+$/.test(normalizedRoleId)) {
      return {
        roleId: normalizedRoleId,
        outcome: "no_op",
        policy: await this.getPermissionPolicy(commandName, guildId, {
          includeKnownParents: true,
        }),
      };
    }

    if (stored.excludedRoleIds.includes(normalizedRoleId)) {
      await this.persistRoleIdList(
        keys.exclusions,
        stored.excludedRoleIds.filter((id) => id !== normalizedRoleId),
      );
      if (stored.hasLegacyRestrictivePolicy && !stored.legacyRoleIds.includes(normalizedRoleId)) {
        await this.persistLegacyRoleIds(commandName, guildId, [
          ...stored.legacyRoleIds,
          normalizedRoleId,
        ]);
      } else if (!stored.hasLegacyRestrictivePolicy) {
        const restoredPolicy = await this.getPermissionPolicy(commandName, guildId, {
          includeKnownParents: true,
        });
        if (!(await this.roleHasPermission(restoredPolicy, normalizedRoleId, guildId))) {
          await this.persistRoleIdList(keys.additions, [
            ...stored.addedRoleIds,
            normalizedRoleId,
          ]);
        }
      }
      return {
        roleId: normalizedRoleId,
        outcome: "restored",
        policy: await this.getPermissionPolicy(commandName, guildId, {
          includeKnownParents: true,
        }),
      };
    }

    if (stored.hasLegacyRestrictivePolicy) {
      if (stored.legacyRoleIds.includes(normalizedRoleId)) {
        return {
          roleId: normalizedRoleId,
          outcome: "already_allowed",
          policy: await this.getPermissionPolicy(commandName, guildId, {
            includeKnownParents: true,
          }),
        };
      }
      await this.persistLegacyRoleIds(commandName, guildId, [
        ...stored.legacyRoleIds,
        normalizedRoleId,
      ]);
      return {
        roleId: normalizedRoleId,
        outcome: "added",
        policy: await this.getPermissionPolicy(commandName, guildId, {
          includeKnownParents: true,
        }),
      };
    }

    const policy = await this.getPermissionPolicy(commandName, guildId, {
      includeKnownParents: true,
    });
    if (await this.roleHasPermission(policy, normalizedRoleId, guildId)) {
      return {
        roleId: normalizedRoleId,
        outcome: "already_allowed",
        policy,
      };
    }

    if (stored.addedRoleIds.includes(normalizedRoleId)) {
      return {
        roleId: normalizedRoleId,
        outcome: "already_allowed",
        policy,
      };
    }
    await this.persistRoleIdList(keys.additions, [
      ...stored.addedRoleIds,
      normalizedRoleId,
    ]);
    return {
      roleId: normalizedRoleId,
      outcome: "added",
      policy: await this.getPermissionPolicy(commandName, guildId, {
        includeKnownParents: true,
      }),
    };
  }

  /** Purpose: remove one role while preserving defaults, exclusions, and restrictive policy state. */
  async removeRoleAccess(
    commandName: string,
    roleId: string,
    guildId: string,
  ): Promise<PermissionRoleMutation> {
    if (isOwnerOnlyTarget(commandName)) throw new Error("COMMAND_PERMISSION_OWNER_ONLY");
    const normalizedRoleId = String(roleId ?? "").trim();
    if (!guildId) throw new Error("COMMAND_PERMISSION_GUILD_REQUIRED");
    const keys = commandPolicyKeys(commandName, guildId);
    const stored = await this.getStoredPermissionPolicy(commandName, guildId);
    if (!/^\d+$/.test(normalizedRoleId)) {
      return {
        roleId: normalizedRoleId,
        outcome: "no_op",
        policy: await this.getPermissionPolicy(commandName, guildId, {
          includeKnownParents: true,
        }),
      };
    }
    if (stored.excludedRoleIds.includes(normalizedRoleId)) {
      return {
        roleId: normalizedRoleId,
        outcome: "already_excluded",
        policy: await this.getPermissionPolicy(commandName, guildId, {
          includeKnownParents: true,
        }),
      };
    }

    const hadLegacyGrant = stored.legacyRoleIds.includes(normalizedRoleId);
    const hadAddedGrant = stored.addedRoleIds.includes(normalizedRoleId);
    if (hadLegacyGrant) {
      await this.persistLegacyRoleIds(
        commandName,
        guildId,
        stored.legacyRoleIds.filter((id) => id !== normalizedRoleId),
      );
    }
    if (hadAddedGrant) {
      await this.persistRoleIdList(
        keys.additions,
        stored.addedRoleIds.filter((id) => id !== normalizedRoleId),
      );
    }

    if (hadLegacyGrant || hadAddedGrant) {
      const remainingPolicy = await this.getPermissionPolicy(commandName, guildId, {
        includeKnownParents: true,
      });
      if (!hadLegacyGrant && (await this.roleHasPermission(remainingPolicy, normalizedRoleId, guildId))) {
        await this.persistRoleIdList(keys.exclusions, [
          ...stored.excludedRoleIds,
          normalizedRoleId,
        ]);
        return {
          roleId: normalizedRoleId,
          outcome: "excluded",
          policy: await this.getPermissionPolicy(commandName, guildId, {
            includeKnownParents: true,
          }),
        };
      }
      return {
        roleId: normalizedRoleId,
        outcome: "removed",
        policy: remainingPolicy,
      };
    }

    const policy = await this.getPermissionPolicy(commandName, guildId, {
      includeKnownParents: true,
    });
    if (!(await this.roleHasPermission(policy, normalizedRoleId, guildId))) {
      return {
        roleId: normalizedRoleId,
        outcome: "no_op",
        policy,
      };
    }

    await this.persistRoleIdList(keys.exclusions, [
      ...stored.excludedRoleIds,
      normalizedRoleId,
    ]);
    return {
      roleId: normalizedRoleId,
      outcome: "excluded",
      policy: await this.getPermissionPolicy(commandName, guildId, {
        includeKnownParents: true,
      }),
    };
  }

  async canUseCommand(
    commandName: string,
    interaction: GuildInteraction,
  ): Promise<boolean> {
    return this.canUseAnyTarget([commandName], interaction);
  }

  async canUseAnyTarget(
    targets: string[],
    interaction: GuildInteraction,
    /** `leaderRole: false` leaves out the server's leader role, for actions that change settings. */
    options: { leaderRole?: boolean } = {},
  ): Promise<boolean> {
    if (targets.some(isOwnerOnlyTarget)) {
      return Boolean(process.env.DUSK_PLATFORM_OWNER_ID && interaction.user.id === process.env.DUSK_PLATFORM_OWNER_ID);
    }
    if (hasOwnerBypass(interaction)) return true;

    if (targets.length === 0) return true;

    if (!interaction.inGuild()) return true;

    if (interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)) {
      return true;
    }

    const userRoles = await getInteractionRoleIds(interaction);
    if (await this.rolesAllowTargets(targets, interaction.guildId, userRoles)) return true;
    const { guildId } = interaction;
    // A subcommand's own target decides: the bare `roster` parent never widens it.
    const asked = targets.filter((target) => target.includes(":"));
    if (options.leaderRole === false || !guildId || !asked.length || !asked.every((t) => LEADER_ROLE_TARGETS.has(t))) {
      return false;
    }
    return holdsLeaderRole(guildId, userRoles);
  }

  /**
   * Purpose: evaluate the same policy for a non-interaction actor (a message author). Owner and
   * Administrator bypass, defaults, additions, exclusions and legacy whitelists behave exactly as for
   * `canUseAnyTarget`. With `exclusionsWin`, holding any excluded role denies access even when another
   * held role (such as @everyone) is allowed, so `/permission remove` on a default-open target restricts
   * real members, who always hold several roles. Slash commands keep their existing per-role evaluation.
   */
  async canActorUseAnyTarget(
    targets: string[],
    actor: PermissionActor,
    options: { exclusionsWin?: boolean } = {},
  ): Promise<boolean> {
    if (targets.some(isOwnerOnlyTarget)) return Boolean(process.env.DUSK_PLATFORM_OWNER_ID && actor.userId === process.env.DUSK_PLATFORM_OWNER_ID);
    if (hasOwnerBypassForUser(actor.userId)) return true;
    if (targets.length === 0) return true;
    if (actor.isAdministrator) return true;
    return this.rolesAllowTargets(targets, actor.guildId, actor.roleIds, options.exclusionsWin === true);
  }

  /** Purpose: shared role evaluation against the resolved policy. */
  private async rolesAllowTargets(
    targets: string[],
    guildId: string | null,
    userRoles: string[],
    exclusionsWin = false,
  ): Promise<boolean> {
    if (targets.some(isOwnerOnlyTarget)) return false;
    const policy = await this.getPermissionPolicy(targets, guildId);
    if (targets.length === 1 && isPrefixPermissionTarget(targets[0]!)) {
      // Prefix families: every member holds @everyone (the guild id). Excluding it only switches the
      // public default off; excluding a named role denies its holders even when another role grants access.
      const held = new Set(guildId ? [...userRoles, guildId] : userRoles);
      if ([...held].some((roleId) => roleId !== guildId && policy.excludedRoleIds.includes(roleId))) return false;
      for (const roleId of held) {
        if (await this.roleHasPermission(policy, roleId, guildId)) return true;
      }
      return false;
    }
    if (exclusionsWin && userRoles.some((roleId) => policy.excludedRoleIds.includes(roleId))) return false;
    if (userRoles.length === 0) return policy.defaultKind === "everyone";
    for (const roleId of userRoles) {
      if (await this.roleHasPermission(policy, roleId, guildId)) return true;
    }
    return false;
  }

  /** Purpose: get policy summary. */
  async getPolicySummary(
    commandName: string,
    guildId?: string | null,
  ): Promise<string> {
    const policy = await this.getPermissionPolicy(commandName, guildId, {
      includeKnownParents: true,
    });
    const lines: string[] = [];
    if (policy.inheritedFrom) {
      lines.push(`Inherited from \`/${policy.inheritedFrom}\`.`);
    }

    if (policy.defaultKind === "owner") {
      lines.push("Effective default: configured platform owner only. Role grants cannot authorize this command.");
    } else if (policy.defaultKind === "legacy_restrictive") {
      lines.push("Effective default: Legacy restrictive whitelist (built-in defaults excluded).");
      lines.push(
        `Explicitly allowed roles: ${formatPermissionRoleIds(policy.legacyRoleIds)}`,
      );
    } else if (policy.defaultKind === "fwa_leader") {
      if (!guildId) {
        lines.push("Effective default: FWA Leader role + Administrator.");
      } else {
        const leaderRoleId = await this.getFwaLeaderRoleId(guildId);
        lines.push(
          leaderRoleId
            ? `Effective default: FWA Leader role <@&${leaderRoleId}> + Administrator.`
            : "Effective default: Administrator only (set /fwa leader-role).",
        );
      }
    } else if (policy.defaultKind === "administrator") {
      lines.push("Effective default: Administrator only.");
    } else if (isPrefixPermissionTarget(policy.requestedTarget) && prefixPublicDefaultOff(policy, guildId)) {
      lines.push("Effective default: Administrator only (public access removed; only explicitly added roles can use it).");
    } else {
      lines.push("Effective default: Everyone can use this command.");
    }

    if (policy.addedRoleIds.length > 0) {
      lines.push(`Explicitly added roles: ${formatPermissionRoleIds(policy.addedRoleIds)}`);
    }
    if (policy.excludedRoleIds.length > 0) {
      lines.push(`Excluded roles/defaults: ${formatPermissionRoleIds(policy.excludedRoleIds)}`);
    }
    if (policy.defaultKind !== "owner") lines.push("Administrator bypass: always allowed.");
    return lines.join(" ");
  }
}
