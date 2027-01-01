import { ApplicationIntegrationType, InteractionContextType } from "discord.js";
import { personalCommandEnabled, type PersonalCommandName } from "../helper/personalUse";

/** The slice of `client.application.commands` used for global commands. */
export type GlobalCommandRegistrar = {
  fetch: () => Promise<{ find: (match: (command: { id: string; name: string }) => boolean) => { id: string } | undefined }>;
  create: (command: never) => Promise<unknown>;
  delete: (id: string) => Promise<unknown>;
};

/** Flat commands registered once, globally, for both server and personal installs; servers keep no copy of them. */
export const FLAT_GLOBAL_COMMAND_NAMES = ["potion", "todo"] as const satisfies readonly PersonalCommandName[];

/** Guild install is always retained; personal installs add the DM contexts only while enabled. */
export function globalRegistrationSettings(name: PersonalCommandName, env: NodeJS.ProcessEnv = process.env): {
  integrationTypes: ApplicationIntegrationType[];
  contexts: InteractionContextType[];
} {
  return personalCommandEnabled(name, env)
    ? {
        integrationTypes: [ApplicationIntegrationType.GuildInstall, ApplicationIntegrationType.UserInstall],
        contexts: [InteractionContextType.Guild, InteractionContextType.BotDM, InteractionContextType.PrivateChannel],
      }
    : {
        integrationTypes: [ApplicationIntegrationType.GuildInstall],
        contexts: [InteractionContextType.Guild],
      };
}

/**
 * Purpose: reconcile one global command with its requested installation and context scopes. `create` replaces a
 * same-named command only. Returns true only when the global command is registered, so guild fallbacks can stay on
 * failure.
 */
export async function syncGlobalUserAppCommand(input: {
  commands: GlobalCommandRegistrar | undefined;
  name: string;
  command: Record<string, unknown> | null;
  config: { enabled: boolean };
  /** Both installs by default. */
  integrationTypes?: ApplicationIntegrationType[];
  contexts?: InteractionContextType[];
  /** Let a caller that retries see the failure; it is logged either way. */
  throwOnError?: boolean;
  logger?: Pick<Console, "info" | "error">;
}): Promise<boolean> {
  const logger = input.logger ?? console;
  if (!input.config.enabled || !input.commands) return false;
  try {
    if (input.command) {
      await input.commands.create({
        ...input.command,
        integrationTypes: input.integrationTypes ?? [ApplicationIntegrationType.GuildInstall, ApplicationIntegrationType.UserInstall],
        contexts: input.contexts ?? [InteractionContextType.Guild, InteractionContextType.BotDM, InteractionContextType.PrivateChannel],
      } as never);
      logger.info(`[startup:commands] global command registered name=${input.name}`);
      return true;
    }
    const existing = (await input.commands.fetch()).find((command) => command.name === input.name);
    if (existing) {
      await input.commands.delete(existing.id);
      logger.info(`[startup:commands] global command removed name=${input.name}`);
    }
  } catch (err) {
    logger.error(`[startup:commands] global command sync failed name=${input.name} error=${err instanceof Error ? err.message : String(err)}`);
    if (input.throwOnError) throw err;
  }
  return false;
}
