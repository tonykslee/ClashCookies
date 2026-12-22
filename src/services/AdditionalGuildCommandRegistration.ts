import type { Client, Guild } from "discord.js";
import {
  registerGuildCommandsWithRetry,
  type RegisterGuildCommandsInput,
} from "./StartupCommandRegistrationService";

// Only audited guild-scoped commands. In particular, do not register commands
// that rely on shared ownership or primary-guild automation here. `permission` is guild-scoped
// (policy keys are namespaced per server) and only exposes the targets of the other commands listed.
export const ADDITIONAL_GUILD_COMMAND_NAMES: ReadonlySet<string> = new Set([
  "help",
  "announce",
  "dusk",
  "base-contest",
  "permission",
]);

export function additionalCommandGuildIds(raw: string | undefined, primaryId: string): Set<string> {
  const ids = (raw ?? "").split(",").map((id) => id.trim()).filter(Boolean);
  if (ids.length > 5 || ids.some((id) => !/^[1-9]\d{16,19}$/.test(id))) return new Set();
  return new Set(ids.filter((id) => id !== primaryId));
}

type Input = {
  client: Pick<Client, "guilds" | "on">;
  primaryId: string;
  rawGuildIds: string | undefined;
  commands: Array<{ name: string }>;
  config: RegisterGuildCommandsInput["config"];
  logger?: RegisterGuildCommandsInput["logger"];
};

export async function registerAdditionalGuildCommands(input: Input): Promise<void> {
  const ids = additionalCommandGuildIds(input.rawGuildIds, input.primaryId);
  if (!input.config.enabled || !ids.size) return;
  const commands = input.commands.filter(({ name }) => ADDITIONAL_GUILD_COMMAND_NAMES.has(name));
  if (!commands.length) return;
  const pending = new Set<string>();
  const logger = input.logger ?? console;

  const register = async (guild: Guild): Promise<void> => {
    if (!ids.has(guild.id) || pending.has(guild.id)) return;
    pending.add(guild.id);
    try {
      const result = await registerGuildCommandsWithRetry({ guild, commands, config: input.config, logger });
      logger.info?.(`[startup:commands] additional guild_id=${guild.id} status=${result.status}`);
    } catch {
      logger.warn?.(`[startup:commands] additional registration unavailable guild_id=${guild.id}`);
    } finally {
      pending.delete(guild.id);
    }
  };

  input.client.on("guildCreate", (guild) => { void register(guild); });
  for (const guild of input.client.guilds.cache.values()) await register(guild);
}
