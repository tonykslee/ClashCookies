import { ApplicationIntegrationType } from "discord.js";
import { managedStage } from "../services/platformPolicy/activePolicy";

/** Commands that also work as a member's own installed app, in DMs, group DMs and any server. */
export const PERSONAL_COMMAND_NAMES = ["todo", "potion"] as const;
/** The only `/potion` subcommand offered outside servers that registered the command themselves. */
export const PERSONAL_POTION_SUBCOMMAND = "calc";

/** Where anyone can link an account, also without a server that has `/link`. */
export const LINK_ACCOUNTS_URL = "https://duskhq.xyz/account";

type PersonalContext = { guildId?: string | null; authorizingIntegrationOwners?: unknown };

/** One switch each: `/potion calc` asks the game nothing, while `/todo` spends the shared game request queue. */
const ENABLED_BY = {
  todo: "DUSK_PERSONAL_TODO_ENABLED",
  potion: "DUSK_PERSONAL_POTION_CALC_ENABLED",
} as const satisfies Record<(typeof PERSONAL_COMMAND_NAMES)[number], string>;

/**
 * Off unless turned on, so a release never registers the global copies by itself. A saved platform policy replaces
 * the switch: on in "test" too, where the policy gate refuses everyone but the owner and testers.
 */
export function personalCommandEnabled(
  name: (typeof PERSONAL_COMMAND_NAMES)[number],
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const stage = managedStage(`personal-${name}`);
  if (stage) return stage !== "off";
  return ["1", "true", "yes", "on", "enabled"].includes((env[ENABLED_BY[name]] ?? "").trim().toLowerCase());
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
  if (!isPersonalUse(interaction)) return false;
  if (commandName === "potion") return subcommand === PERSONAL_POTION_SUBCOMMAND && personalCommandEnabled("potion");
  return commandName === "todo" && personalCommandEnabled("todo");
}
