import type { Client, Guild } from "discord.js";
import { isBaseContestEnabled } from "./BaseContestRollout";
import { getDuskGuildEconomyAuthority } from "./DuskGuildEconomySettings";
import { DUSK_DISCORD_LEVEL_PRIVACY_READY } from "./discordLeveling/contracts";
import {
  isTransientRegistrationError,
  runWithTransientRetry,
  type RegisterGuildCommandsInput,
} from "./StartupCommandRegistrationService";
import { platformGuildAccess } from "./PlatformGuildAccess";
import { isActivePollingMode } from "./PollingModeService";
import {
  managedPolicy,
  platformPolicyInUse,
  platformPolicyUnread,
  policyDecision,
  policyOffersCommand,
  serverFeaturesOfCommand,
} from "./platformPolicy/activePolicy";
import { GUILD_SERVER_COMMAND_DEFINITIONS } from "./guildServerCommandDefinitions";
import { FLAT_GLOBAL_COMMAND_NAMES } from "./GlobalUserAppCommandService";

// Which commands a server other than `GUILD_ID` gets. Every availability decision goes through this module. With a
// saved platform policy, its stages take the place of the three sets below and its test servers of
// DISCORD_TEST_COMMAND_GUILD_IDS; the union of the sets still bounds what any policy can register. A new name in any
// set needs an audit (docs/diagnostics/guild-permission-scope-audit.md). Never put a name in two sets.

/** The public baseline: pilots, and every allowed server while the public rollout flag is on. */
export const ADDITIONAL_SAFE_COMMAND_NAMES = new Set([
  "help", "announce", "dusk", "link", "accounts", "todo", "remindme", "clan", "shop", "permission", "developer", "roster",
]);

// Pilot-only: registered and honored only in servers named by DISCORD_TEST_COMMAND_GUILD_IDS, never by the
// public rollout flag. `/duskit` is still being tested.
// `/clan`, `/link` and `/accounts` are the reduced server variants (`commands/GuildServerCommands.ts`).
export const ADDITIONAL_PILOT_COMMAND_NAMES = new Set(["duskit"]);

/** Hidden from ordinary public servers: pilots, or public servers the feature's own approval gate allows. */
export const ADDITIONAL_GATED_COMMAND_NAMES = new Set(["transfer-hub", "base-contest", "level"]);

/** Every name this module may register or revoke in a non-primary server. */
export const ADDITIONAL_GUILD_COMMAND_NAMES: ReadonlySet<string> = new Set([
  ...ADDITIONAL_SAFE_COMMAND_NAMES,
  ...ADDITIONAL_PILOT_COMMAND_NAMES,
  ...ADDITIONAL_GATED_COMMAND_NAMES,
]);

/** All a server has until it finishes `/dusk setup`: setup itself, help and the personal commands. */
export const BEFORE_SETUP_COMMAND_NAMES: ReadonlySet<string> = new Set([
  "dusk", "help", "link", "accounts", "todo", "remindme",
]);

/** Setup-first lists began with onboarding's release. Servers Dusk joined earlier keep what they have. */
export const SETUP_FIRST_SINCE = Date.parse("2026-12-29T23:33:00Z");

/** When Dusk joined a server, from the client registration runs on. */
let joinedAt: (guildId: string) => number | null | undefined = () => null;

/** False for `GUILD_ID`, earlier servers and an unknown join time: none of those waits for setup. */
function setupComesFirst(guildId: string): boolean {
  const at = joinedAt(guildId);
  return guildId !== (process.env.GUILD_ID ?? "") && typeof at === "number" && at >= SETUP_FIRST_SINCE;
}

/** Finished, waiting list included. Null when that could not be read, so no list should change. */
async function readGuildSetupDone(guildId: string): Promise<boolean | null> {
  try {
    return (await (await import("./GuildSetupService")).guildSetupService.read(guildId)).status !== "off";
  } catch {
    return null;
  }
}

/** Runtime half of setup-first lists, for stale registrations. `/dusk` keeps only `setup` until then. */
export async function commandWaitsForSetup(
  guildId: string | null | undefined,
  commandName: string,
  subcommand?: string | null,
): Promise<boolean> {
  if (!guildId || !setupComesFirst(guildId)) return false;
  const free = BEFORE_SETUP_COMMAND_NAMES.has(commandName) && !(commandName === "dusk" && subcommand === "admin");
  if (free) return false;
  return !(await (await import("./GuildSetupService")).guildSetupService.access(guildId)).setupDone;
}

/** The list of a server still to finish setup. */
function beforeSetupPayloads<T extends { name: string }>(commands: T[]): T[] {
  return commands
    .filter(({ name }) => BEFORE_SETUP_COMMAND_NAMES.has(name))
    .map((command) => {
      const { options } = command as { options?: Array<{ name: string }> };
      return command.name === "dusk" && options
        ? { ...command, options: options.filter((option) => option.name === "setup") }
        : command;
    });
}

/** Administrator by default, so Discord hides them from other members. A leader role opens `/clan` (see below). */
const ADMINISTRATOR_ONLY_COMMAND_NAMES = new Set(["dusk", "clan"]);
const ADMINISTRATOR_PERMISSION = "8";

/** The approval gate of a gated feature. `null` means it could not be read, so nothing should change. */
export async function guildFeatureApproval(guildId: string, commandName: string): Promise<boolean | null> {
  if (commandName === "base-contest") return isBaseContestEnabled(guildId);
  if (commandName === "level") {
    const authority = await getDuskGuildEconomyAuthority(guildId);
    return authority.source === "database"
      ? authority.config.discordLeveling.levelingEnabled &&
        policyDecision("discord-leveling", { guildId }) === "allowed" && DUSK_DISCORD_LEVEL_PRIVACY_READY
      : authority.source === "unavailable" ? null : false;
  }
  if (commandName !== "transfer-hub") return false;
  try {
    if ((await getDuskGuildEconomyAuthority(guildId)).source === "unavailable") return null;
    const { readEffectiveTransferScope } = await import("./TransferHubService");
    return (await readEffectiveTransferScope(guildId, { throwOnReadError: true })) !== null;
  } catch {
    return null;
  }
}

/** The server's leader role, null when it has none, undefined when that could not be read. */
async function readGuildLeaderRole(guildId: string): Promise<string | null | undefined> {
  try {
    return (await (await import("./GuildSetupService")).guildSetupService.read(guildId)).leaderRoleId;
  } catch {
    return undefined;
  }
}

/**
 * `/clan` as one server should have it. Duskit rewards stay with pilots. A leader role lifts the Administrator
 * default so its holders see the command; when the role is unreadable the registered visibility is left alone.
 */
function guildClanPayload(command: { name: string }, pilot: boolean, leaderRoleId: string | null | undefined) {
  const payload: Record<string, unknown> & { name: string } = { ...command };
  if (!pilot && Array.isArray(payload.options)) {
    payload.options = payload.options.filter((option: { name: string }) => option.name !== "rewards");
  }
  if (leaderRoleId === undefined) delete payload.default_member_permissions;
  else if (leaderRoleId) payload.default_member_permissions = null;
  return payload;
}

/** The synchronous half of the gates. The transfer hub needs the database, so its handler enforces it. */
function guildFeatureOpen(guildId: string, commandName: string): boolean {
  return commandName !== "base-contest" || isBaseContestEnabled(guildId);
}

/** Whether a server is, or could be approved to be, given a command. For lists of targets such as `/permission`. */
export function guildCanHaveCommand(guildId: string, commandName: string): boolean {
  if (!ADDITIONAL_GUILD_COMMAND_NAMES.has(commandName)) return false;
  if (managedPolicy()) return policyOffersCommand(guildId, commandName);
  if (additionalCommandGuildIds(process.env.DISCORD_TEST_COMMAND_GUILD_IDS, process.env.GUILD_ID ?? "").has(guildId)) return true;
  return !ADDITIONAL_PILOT_COMMAND_NAMES.has(commandName) && guildFeatureOpen(guildId, commandName);
}

export function additionalCommandGuildIds(raw: string | undefined, primaryId: string): Set<string> {
  const ids = (raw ?? "").split(",").map((id) => id.trim()).filter(Boolean);
  if (ids.length > 5 || ids.some((id) => !/^[1-9]\d{16,19}$/.test(id))) return new Set();
  return new Set(ids.filter((id) => id !== primaryId));
}

/** Public install is an explicit operator opt-in. Invalid and unknown values stay off. */
export function publicGuildCommandRolloutEnabled(raw: string | undefined): boolean {
  return ["1", "true", "yes", "on"].includes((raw ?? "").trim().toLowerCase());
}

/** An explicit false value requests cleanup; an absent setting is simply the default-off state. */
export function publicGuildCommandRevocationRequested(raw: string | undefined): boolean {
  return ["0", "false", "no", "off"].includes((raw ?? "").trim().toLowerCase());
}

/** Interaction custom IDs owned by the audited commands. */
export function additionalSafeComponentCommand(customId: string): string | undefined {
  if (customId.startsWith("dlevel:")) return "level";
  // The dashboard status button follows `/sync`, so it stays unavailable wherever that command is.
  if (customId === "fwa-dashboard-status") return "sync";
  if (customId.startsWith("dusk:") || customId.startsWith("dusk-setup:") || customId.startsWith("dusk-hub:")) return "dusk";
  if (customId.startsWith("guild-setup:")) return "dusk";
  if (customId === "dusk-intro:todo") return "todo";
  if (customId.startsWith("dusk-intro:")) return "link";
  if (customId.startsWith("base-contest:")) return "base-contest";
  if (customId.startsWith("link-status-page:")) return "link";
  if (customId.startsWith("accounts:")) return "accounts";
  if (customId.startsWith("todo-page:") || customId.startsWith("todo-refresh:")) return "todo";
  if (customId.startsWith("remindme:")) return "remindme";
  if (customId.startsWith("roster-") || customId.startsWith("cwl-season:")) return "roster";
  if (customId.startsWith("developer:")) return "developer";
  if (customId === "permission-list-prev" || customId === "permission-list-next") return "permission";
  if (["help-prev:", "help-next:", "help-back:", "help-close:", "help-post-channel:", "help-select:"]
    .some((prefix) => customId.startsWith(prefix))) return "help";
  return undefined;
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value).sort(([a], [b]) => a.localeCompare(b))
      .map(([key, nested]) => `${JSON.stringify(key)}:${stableJson(nested)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function commandMatches(registered: RegisteredCommand, desired: Record<string, unknown>): boolean {
  const current = registered.toJSON?.() ?? registered;
  return Object.entries(desired).every(([key, value]) => {
    // discord.js exposes this one only under its camelCase name.
    const actual = key !== "default_member_permissions" ? current[key]
      : registered.defaultMemberPermissions ? String(registered.defaultMemberPermissions.bitfield) : current[key] ?? null;
    return stableJson(actual) === stableJson(value);
  });
}

/** Runtime guard for stale registrations and direct synthetic invocations. */
export function isAdditionalGuildCommandAllowed(input: {
  guildId: string | null | undefined;
  commandName: string;
  primaryId: string;
  pilotGuildIds: string | undefined;
  publicEnabled: boolean;
  guildPolicyAllows: (guildId: string) => boolean;
  featureAllows?: (guildId: string, commandName: string) => boolean;
}): boolean {
  const guildId = input.guildId?.trim();
  if (!guildId) return false;
  if (guildId === input.primaryId) return true;
  if (!ADDITIONAL_GUILD_COMMAND_NAMES.has(input.commandName)) return false;
  if (!input.guildPolicyAllows(guildId)) return false;
  if (additionalCommandGuildIds(input.pilotGuildIds, input.primaryId).has(guildId)) return true;
  if (!input.publicEnabled) return false;
  if (ADDITIONAL_SAFE_COMMAND_NAMES.has(input.commandName)) return true;
  return ADDITIONAL_GATED_COMMAND_NAMES.has(input.commandName)
    && (input.featureAllows ?? guildFeatureOpen)(guildId, input.commandName);
}

/** The platform policy's refusal, on top of every other check. Never true without a saved or unread policy. */
function policyRefuses(guildId: string, commandName: string): boolean {
  return serverFeaturesOfCommand(commandName).some((id) => policyDecision(id, { guildId }) === "refused");
}

/** Current runtime gate shared by independent component collectors and dispatchers. */
export function isCurrentAdditionalGuildCommandAllowed(
  guildId: string | null | undefined,
  commandName: string,
): boolean {
  const id = guildId?.trim();
  if (id && policyRefuses(id, commandName)) return false;
  const primaryId = process.env.GUILD_ID ?? "";
  const publicEnabled = publicGuildCommandRolloutEnabled(process.env.DUSK_PUBLIC_GUILD_COMMANDS);
  const policy = managedPolicy();
  if (policy && id && id !== primaryId) {
    return ADDITIONAL_GUILD_COMMAND_NAMES.has(commandName) && platformGuildAccess.allows(id)
      && (policy.testServers.includes(id) || publicEnabled);
  }
  return isAdditionalGuildCommandAllowed({
    guildId,
    commandName,
    primaryId,
    pilotGuildIds: process.env.DISCORD_TEST_COMMAND_GUILD_IDS,
    publicEnabled,
    guildPolicyAllows: (other) => platformGuildAccess.allows(other),
  });
}

/** Whether setup and welcome copy may mention rosters and sign-ups to this server: only where it has `/roster`. */
export function guildRostersAvailable(guildId: string): boolean {
  return isCurrentAdditionalGuildCommandAllowed(guildId, "roster");
}

/** Whether this server is told about Duskits (`/clan rewards`, the wallet hint). Pilots only without a policy. */
export function guildDuskitsOpen(guildId: string): boolean {
  if (managedPolicy() || platformPolicyUnread()) return isCurrentAdditionalGuildCommandAllowed(guildId, "duskit");
  const primaryId = String(process.env.GUILD_ID ?? "").trim();
  return guildId === primaryId || additionalCommandGuildIds(process.env.DISCORD_TEST_COMMAND_GUILD_IDS, primaryId).has(guildId);
}

/** For lists such as `/help`: what this server has registered, including the database-backed gates. */
export async function isCurrentAdditionalGuildCommandListed(guildId: string, commandName: string): Promise<boolean> {
  if (!isCurrentAdditionalGuildCommandAllowed(guildId, commandName)) return false;
  if (await commandWaitsForSetup(guildId, commandName)) return false;
  if (!ADDITIONAL_GATED_COMMAND_NAMES.has(commandName)) return true;
  const policy = managedPolicy();
  const pilot = policy
    ? policy.testServers.includes(guildId)
    : additionalCommandGuildIds(process.env.DISCORD_TEST_COMMAND_GUILD_IDS, process.env.GUILD_ID ?? "").has(guildId);
  if (commandName === "level") return (await guildFeatureApproval(guildId, commandName)) === true;
  if (pilot) return true;
  return (await guildFeatureApproval(guildId, commandName)) === true;
}

type RegisteredCommand = {
  name: string;
  edit: (command: unknown) => Promise<unknown>;
  delete: () => Promise<unknown>;
  toJSON?: () => Record<string, unknown>;
  defaultMemberPermissions?: { bitfield: bigint } | null;
  [key: string]: unknown;
};
type CommandManager = {
  fetch: () => Promise<{ find: (predicate: (command: { name: string }) => boolean) => RegisteredCommand | undefined }>;
  create: (command: unknown) => Promise<unknown>;
};
type Input = {
  client: Pick<Client, "guilds" | "on">;
  primaryId: string;
  rawGuildIds: string | undefined;
  publicRolloutEnabled?: boolean;
  publicRevocationRequested?: boolean;
  guildPolicyAllows?: (guildId: string) => boolean;
  refreshGuildPolicy?: () => Promise<void>;
  guildFeatureApproval?: typeof guildFeatureApproval;
  guildLeaderRole?: typeof readGuildLeaderRole;
  guildSetupDone?: typeof readGuildSetupDone;
  /** Whether a flat command is registered globally, so no server may list it too. */
  globalRegistrationReady?: (name: string) => boolean;
  commands: Array<{ name: string }>;
  config: RegisterGuildCommandsInput["config"];
  logger?: RegisterGuildCommandsInput["logger"];
};

/** What a policy-driven sync did to one server. `skipped` means this server is not registered at all. */
export type GuildCommandSync =
  | { outcome: "updated" | "unchanged" | "skipped" }
  | { outcome: "failed"; error: unknown };

let resyncRegisteredGuild: ((guild: Guild) => Promise<void>) | null = null;
let syncRegisteredGuild: ((guild: Guild) => Promise<GuildCommandSync>) | null = null;
let finishDeferredStartup: (() => Promise<void>) | null = null;

/** Apply a changed feature approval to one server now, under the same rules as startup. */
export async function resyncAdditionalGuildCommands(guild: Guild): Promise<void> {
  await resyncRegisteredGuild?.(guild);
}

/** Bring one server up to the applied policy, skipping it when its commands would not change. */
export async function syncPolicyGuildCommands(guild: Guild): Promise<GuildCommandSync> {
  return syncRegisteredGuild ? syncRegisteredGuild(guild) : { outcome: "skipped" };
}

/** Run the startup registration that had to wait because the policy could not be read; otherwise nothing. */
export async function completeDeferredRegistration(): Promise<void> {
  await finishDeferredStartup?.();
}

/** A server's lists change only when the policy was read, and under a saved one only from the active runtime. */
function mayRegister(): boolean {
  return !platformPolicyUnread() && (!managedPolicy() || isActivePollingMode());
}

/** Register only the audited names. Per-command REST calls preserve unrelated registrations. */
export async function registerAdditionalGuildCommands(input: Input): Promise<void> {
  joinedAt = (guildId) => input.client.guilds.cache?.get(guildId)?.joinedTimestamp;
  const ids = additionalCommandGuildIds(input.rawGuildIds, input.primaryId);
  const publicEnabled = input.publicRolloutEnabled === true;
  const revokePublic = input.publicRevocationRequested === true;
  if (!input.config.enabled || (!ids.size && !publicEnabled && !revokePublic && !platformPolicyInUse())) return;
  // The primary payloads carry options that other servers must never receive.
  const serverCommands = input.commands
    .filter(({ name }) => ADDITIONAL_GUILD_COMMAND_NAMES.has(name))
    .map((command) => GUILD_SERVER_COMMAND_DEFINITIONS.get(command.name) ?? command)
    .map((command) => ADMINISTRATOR_ONLY_COMMAND_NAMES.has(command.name)
      ? { ...command, default_member_permissions: ADMINISTRATOR_PERMISSION }
      : command);
  if (!serverCommands.length) return;
  const approval = input.guildFeatureApproval ?? guildFeatureApproval;
  const leaderRole = input.guildLeaderRole ?? readGuildLeaderRole;
  const setupDone = input.guildSetupDone ?? readGuildSetupDone;

  /** What one server should have, and which audited names it must lose. */
  const entitlements = async (guildId: string) => {
    const policy = managedPolicy();
    const pilot = policy ? policy.testServers.includes(guildId) : ids.has(guildId);
    const rewards = policy ? policyOffersCommand(guildId, "duskit") && (pilot || publicEnabled) : pilot;
    const personalize = async (commands: typeof serverCommands) => Promise.all(commands.map(async (command) =>
      command.name === "clan" ? guildClanPayload(command, rewards, await leaderRole(guildId)) : command));
    if (policy) {
      const wanted: typeof serverCommands = [];
      const staleNames: string[] = [];
      for (const name of ADDITIONAL_GUILD_COMMAND_NAMES) {
        const offered = (pilot || publicEnabled) && policyOffersCommand(guildId, name);
        // The transfer hub keeps its own approval outside test servers; an unreadable one changes nothing.
        const approved = !offered ? false
          : name === "level" ? await approval(guildId, name)
            : pilot || name !== "transfer-hub" ? true : await approval(guildId, name);
        if (approved === false) staleNames.push(name);
        const command = approved && serverCommands.find((candidate) => candidate.name === name);
        if (command) wanted.push(command);
      }
      return { wanted: await personalize(wanted), staleNames };
    }
    if (pilot) {
      const levelApproval = serverCommands.some(({ name }) => name === "level") ? await approval(guildId, "level") : false;
      const wanted = serverCommands.filter(({ name }) => name !== "level");
      if (levelApproval === true) {
        const level = serverCommands.find(({ name }) => name === "level");
        if (level) wanted.push(level);
      }
      return { wanted: await personalize(wanted), staleNames: levelApproval === false ? ["level"] : [] };
    }
    const wanted = serverCommands.filter(({ name }) => ADDITIONAL_SAFE_COMMAND_NAMES.has(name));
    const staleNames = [...ADDITIONAL_PILOT_COMMAND_NAMES];
    for (const name of ADDITIONAL_GATED_COMMAND_NAMES) {
      const approved = await approval(guildId, name);
      if (approved === false) staleNames.push(name);
      const command = approved && serverCommands.find((candidate) => candidate.name === name);
      if (command) wanted.push(command);
    }
    return { wanted: await personalize(wanted), staleNames };
  };
  const logger = input.logger ?? console;
  const allowed = input.guildPolicyAllows ?? (() => true);
  // One run at a time per server, so a later change is applied after the run that may have missed it.
  const queued = new Map<string, Promise<unknown>>();
  const retryConfig = {
    baseBackoffMs: input.config.baseBackoffMs,
    maxBackoffMs: input.config.baseBackoffMs * Math.pow(2, Math.max(0, input.config.maxAttempts - 1)),
    maxAttempts: input.config.maxAttempts,
  };

  // What each server was last given, so a policy change leaves unaffected servers alone.
  const applied = new Map<string, string>();

  const runUpdate = async (guild: Guild, revoke: boolean, skipUnchanged: boolean): Promise<GuildCommandSync> => {
    const manager = guild.commands as unknown as CommandManager;
    let { wanted: commandPayloads, staleNames } = revoke
      ? { wanted: [...ADDITIONAL_GUILD_COMMAND_NAMES].map((name) => ({ name })), staleNames: [] as string[] }
      : await entitlements(guild.id);
    if (!revoke && setupComesFirst(guild.id)) {
      const done = await setupDone(guild.id);
      if (done === null) return { outcome: "failed", error: new Error("setup state unreadable") };
      if (!done) {
        const held = commandPayloads.filter(({ name }) => !BEFORE_SETUP_COMMAND_NAMES.has(name));
        staleNames = [...staleNames, ...held.map(({ name }) => name)];
        commandPayloads = beforeSetupPayloads(commandPayloads);
      }
    }
    // Older releases registered the flat commands per server. Once global, remove only those copies.
    const global = FLAT_GLOBAL_COMMAND_NAMES.filter((name) => input.globalRegistrationReady?.(name));
    commandPayloads = commandPayloads.filter(({ name }) => !global.some((flat) => flat === name));
    staleNames = [...new Set([...staleNames, ...global])];
    const desired = stableJson([revoke, commandPayloads, staleNames]);
    if (skipUnchanged && applied.get(guild.id) === desired) return { outcome: "unchanged" };
    applied.delete(guild.id);
    const result = await runWithTransientRetry({
      execute: async () => {
        const existing = await manager.fetch();
        for (const command of commandPayloads) {
          const match = existing.find((registered) => registered.name === command.name);
          if (revoke) {
            if (match) await match.delete();
          } else if (match) {
            if (!commandMatches(match, command as Record<string, unknown>)) await match.edit(command);
          } else {
            // A new `/clan` starts hidden even when the leader role could not be read.
            await manager.create(command.name === "clan" && !("default_member_permissions" in command)
              ? { ...command, default_member_permissions: ADMINISTRATOR_PERMISSION }
              : command);
          }
        }
        for (const name of staleNames) {
          const stale = existing.find((registered) => registered.name === name);
          if (stale) await stale.delete();
        }
      },
      config: retryConfig,
      isTransientError: isTransientRegistrationError,
    });
    logger.info?.(`[startup:commands] additional guild_id=${guild.id} status=${result.status}${revoke ? " action=revoke" : ""}`);
    if (result.status === "failed") {
      logger.warn?.(`[startup:commands] additional registration unavailable guild_id=${guild.id} attempts=${result.attempts}`);
      return { outcome: "failed", error: result.error };
    }
    applied.set(guild.id, desired);
    return { outcome: "updated" };
  };

  const updateGuild = (guild: Guild, revoke: boolean, skipUnchanged = false): Promise<GuildCommandSync> => {
    if (guild.id === input.primaryId || !allowed(guild.id)) return Promise.resolve({ outcome: "skipped" });
    const run = (queued.get(guild.id) ?? Promise.resolve()).catch(() => undefined)
      .then(() => runUpdate(guild, revoke, skipUnchanged));
    queued.set(guild.id, run);
    return run;
  };

  /** Startup and join: what the server should have now, including an explicitly requested public revocation. */
  const reconcile = async (guild: Guild): Promise<void> => {
    if (!mayRegister()) return;
    if (managedPolicy()) await updateGuild(guild, false);
    else if (revokePublic && !ids.has(guild.id)) await updateGuild(guild, true);
    else if (ids.has(guild.id) || publicEnabled) await updateGuild(guild, false);
  };

  const handleJoin = async (guild: Guild): Promise<void> => {
    try {
      await input.refreshGuildPolicy?.();
    } catch {
      return; // Unknown policy must never create a registration or revoke on uncertain status.
    }
    if (guild.id === input.primaryId || !allowed(guild.id)) return;
    await reconcile(guild);
  };

  const registerJoined = async (): Promise<void> => {
    try {
      // One current snapshot is enough for all guilds present at startup.
      await input.refreshGuildPolicy?.();
    } catch {
      return;
    }
    for (const guild of input.client.guilds.cache.values()) {
      if (guild.id === input.primaryId || !allowed(guild.id)) continue;
      await reconcile(guild);
    }
  };

  resyncRegisteredGuild = async (guild) => {
    if (!mayRegister()) return;
    if (managedPolicy() || ids.has(guild.id) || publicEnabled) await updateGuild(guild, false);
  };
  syncRegisteredGuild = async (guild) => {
    if (!mayRegister() || !managedPolicy()) return { outcome: "skipped" };
    try {
      await input.refreshGuildPolicy?.();
    } catch (error) {
      return { outcome: "failed", error };
    }
    return updateGuild(guild, false, true);
  };
  input.client.on("guildCreate", (guild) => { void handleJoin(guild); });
  let deferred = platformPolicyUnread();
  finishDeferredStartup = async () => {
    if (!deferred || platformPolicyUnread()) return;
    deferred = false;
    await registerJoined();
  };
  if (!deferred) await registerJoined();
}
