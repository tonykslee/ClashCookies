import type { Client, Guild } from "discord.js";
import {
  isTransientRegistrationError,
  runWithTransientRetry,
  type RegisterGuildCommandsInput,
} from "./StartupCommandRegistrationService";
import { platformGuildAccess } from "./PlatformGuildAccess";
import { GUILD_SERVER_COMMAND_DEFINITIONS } from "./guildServerCommandDefinitions";

// Audited by #2586. Keep this list deliberately small: no shared-clan, staff,
// raid, role, platform-admin, or cross-guild config command may be added without an audit.
export const ADDITIONAL_SAFE_COMMAND_NAMES = new Set(["help", "announce", "dusk", "duskit", "transfer-hub", "base-contest"]);

// Pilot-only: registered and honored only in servers named by DISCORD_TEST_COMMAND_GUILD_IDS, never by the
// public rollout flag. `/permission` lets a server administrator change policy, so it stays here until it is
// separately approved for public servers. Never add a name to both sets.
// `/clan`, `/link` and `/accounts` here are the reduced server variants (`commands/GuildServerCommands.ts`).
export const ADDITIONAL_PILOT_COMMAND_NAMES = new Set(["permission", "clan", "link", "accounts", "shop", "todo", "remindme", "roster", "developer"]);

/** Every name this module may register or revoke in a non-primary server. */
export const ADDITIONAL_GUILD_COMMAND_NAMES: ReadonlySet<string> = new Set([
  ...ADDITIONAL_SAFE_COMMAND_NAMES,
  ...ADDITIONAL_PILOT_COMMAND_NAMES,
]);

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

/** Interaction custom IDs owned by the audited commands (the four safe ones and the pilot-only `/permission`). */
export function additionalSafeComponentCommand(customId: string): string | undefined {
  // The dashboard status button follows `/sync`, so it stays unavailable wherever that command is.
  if (customId === "fwa-dashboard-status") return "sync";
  if (customId.startsWith("dusk:") || customId.startsWith("dusk-setup:") || customId.startsWith("dusk-hub:")) return "dusk";
  if (customId.startsWith("base-contest:")) return "base-contest";
  if (customId.startsWith("link-status-page:")) return "link";
  if (customId.startsWith("todo-page:") || customId.startsWith("todo-refresh:")) return "todo";
  if (customId.startsWith("remindme:")) return "remindme";
  if (customId.startsWith("roster-")) return "roster";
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
  return Object.entries(desired).every(([key, value]) => stableJson(current[key]) === stableJson(value));
}

/** Runtime guard for stale registrations and direct synthetic invocations. */
export function isAdditionalGuildCommandAllowed(input: {
  guildId: string | null | undefined;
  commandName: string;
  primaryId: string;
  pilotGuildIds: string | undefined;
  publicEnabled: boolean;
  guildPolicyAllows: (guildId: string) => boolean;
}): boolean {
  const guildId = input.guildId?.trim();
  if (!guildId) return false;
  if (guildId === input.primaryId) return true;
  const safe = ADDITIONAL_SAFE_COMMAND_NAMES.has(input.commandName);
  if (!safe && !ADDITIONAL_PILOT_COMMAND_NAMES.has(input.commandName)) return false;
  if (!input.guildPolicyAllows(guildId)) return false;
  const pilot = additionalCommandGuildIds(input.pilotGuildIds, input.primaryId).has(guildId);
  return pilot || (safe && input.publicEnabled);
}

/** Current runtime gate shared by independent component collectors and dispatchers. */
export function isCurrentAdditionalGuildCommandAllowed(
  guildId: string | null | undefined,
  commandName: string,
): boolean {
  return isAdditionalGuildCommandAllowed({
    guildId,
    commandName,
    primaryId: process.env.GUILD_ID ?? "",
    pilotGuildIds: process.env.DISCORD_TEST_COMMAND_GUILD_IDS,
    publicEnabled: publicGuildCommandRolloutEnabled(process.env.DUSK_PUBLIC_GUILD_COMMANDS),
    guildPolicyAllows: (id) => platformGuildAccess.allows(id),
  });
}

type RegisteredCommand = {
  name: string;
  edit: (command: unknown) => Promise<unknown>;
  delete: () => Promise<unknown>;
  toJSON?: () => Record<string, unknown>;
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
  commands: Array<{ name: string }>;
  config: RegisterGuildCommandsInput["config"];
  logger?: RegisterGuildCommandsInput["logger"];
};

/** Register only the audited names. Per-command REST calls preserve unrelated registrations. */
export async function registerAdditionalGuildCommands(input: Input): Promise<void> {
  const ids = additionalCommandGuildIds(input.rawGuildIds, input.primaryId);
  const publicEnabled = input.publicRolloutEnabled === true;
  const revokePublic = input.publicRevocationRequested === true;
  if (!input.config.enabled || (!ids.size && !publicEnabled && !revokePublic)) return;
  const commandsFor = (pilot: boolean) => input.commands
    .filter(({ name }) => ADDITIONAL_SAFE_COMMAND_NAMES.has(name) || (pilot && ADDITIONAL_PILOT_COMMAND_NAMES.has(name)))
    // The primary payloads carry options that other servers must never receive.
    .map((command) => GUILD_SERVER_COMMAND_DEFINITIONS.get(command.name) ?? command);
  if (!commandsFor(true).length) return;
  const logger = input.logger ?? console;
  const allowed = input.guildPolicyAllows ?? (() => true);
  const pending = new Set<string>();
  const retryConfig = {
    baseBackoffMs: input.config.baseBackoffMs,
    maxBackoffMs: input.config.baseBackoffMs * Math.pow(2, Math.max(0, input.config.maxAttempts - 1)),
    maxAttempts: input.config.maxAttempts,
  };

  const updateGuild = async (guild: Guild, revoke: boolean): Promise<void> => {
    if (guild.id === input.primaryId || !allowed(guild.id) || pending.has(guild.id)) return;
    pending.add(guild.id);
    const manager = guild.commands as unknown as CommandManager;
    const pilot = ids.has(guild.id);
    const commandPayloads = revoke
      ? [...ADDITIONAL_GUILD_COMMAND_NAMES].map((name) => ({ name }))
      : commandsFor(pilot);
    // A guild that is no longer (or was never) a pilot must not keep a pilot-only command.
    const staleNames = revoke || pilot ? [] : [...ADDITIONAL_PILOT_COMMAND_NAMES];
    try {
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
              await manager.create(command);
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
      }
    } finally {
      pending.delete(guild.id);
    }
  };

  const handleJoin = async (guild: Guild): Promise<void> => {
    try {
      await input.refreshGuildPolicy?.();
    } catch {
      return; // Unknown policy must never create a registration or revoke on uncertain status.
    }
    if (guild.id === input.primaryId || !allowed(guild.id)) return;
    if (revokePublic && !ids.has(guild.id)) await updateGuild(guild, true);
    else if (ids.has(guild.id) || publicEnabled) await updateGuild(guild, false);
  };

  input.client.on("guildCreate", (guild) => { void handleJoin(guild); });
  try {
    // One current snapshot is enough for all guilds present at startup.
    await input.refreshGuildPolicy?.();
  } catch {
    return;
  }
  for (const guild of input.client.guilds.cache.values()) {
    if (guild.id === input.primaryId || !allowed(guild.id)) continue;
    if (revokePublic && !ids.has(guild.id)) await updateGuild(guild, true);
    else if (ids.has(guild.id) || publicEnabled) await updateGuild(guild, false);
  }
}
