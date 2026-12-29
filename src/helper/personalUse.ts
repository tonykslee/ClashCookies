import { ApplicationIntegrationType } from "discord.js";

/** Commands that also work as a member's own installed app, in DMs, group DMs and any server. */
export const PERSONAL_COMMAND_NAMES = ["todo", "potion"] as const;
/** The only `/potion` subcommand offered outside servers that registered the command themselves. */
export const PERSONAL_POTION_SUBCOMMAND = "calc";

type PersonalContext = { guildId?: string | null; authorizingIntegrationOwners?: unknown };

/** Off unless an operator turns it on, so a release never registers the global copies by itself. */
export function personalCommandsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return ["1", "true", "yes", "on", "enabled"].includes((env.DUSK_PERSONAL_COMMANDS_ENABLED ?? "").trim().toLowerCase());
}

/**
 * Purpose: whether Discord authorized this use through the member's own install and not the server's. Without that
 * evidence it is treated as server use, where the server's own gates apply.
 */
export function isPersonalUse(interaction: PersonalContext): boolean {
  const owners = interaction.authorizingIntegrationOwners as Record<string, string | undefined> | null | undefined;
  if (!owners) return false;
  if (!interaction.guildId) return true;
  return Boolean(owners[ApplicationIntegrationType.UserInstall]) &&
    owners[ApplicationIntegrationType.GuildInstall] !== interaction.guildId;
}

/** Purpose: the one gate that lets a command run without a server's registration, permissions or settings. */
export function isPersonalCommandUse(
  interaction: PersonalContext,
  commandName: string | undefined,
  subcommand?: string | null,
): boolean {
  if (!personalCommandsEnabled() || !isPersonalUse(interaction)) return false;
  if (commandName === "potion") return subcommand === PERSONAL_POTION_SUBCOMMAND;
  return commandName === "todo";
}
