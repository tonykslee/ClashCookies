import { ApplicationIntegrationType, InteractionContextType } from "discord.js";
import { PERSONAL_COMMAND_NAMES, personalCommandEnabled } from "../helper/personalUse";

/** The slice of `client.application.commands` used for global commands. */
export type GlobalCommandRegistrar = {
  fetch: () => Promise<{ find: (match: (command: { id: string; name: string }) => boolean) => { id: string } | undefined }>;
  create: (command: never) => Promise<unknown>;
  delete: (id: string) => Promise<unknown>;
};

/** One global `/potion`: guild install is always retained; personal installs add the DM contexts only while enabled. */
export function potionGlobalRegistrationSettings(env: NodeJS.ProcessEnv = process.env): {
  integrationTypes: ApplicationIntegrationType[];
  contexts: InteractionContextType[];
} {
  const personal = personalCommandEnabled("potion", env);
  return personal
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

/**
 * Purpose: offer `/todo` to members who installed Dusk for themselves. `/potion` is reconciled separately because it
 * has one global registration for server and personal installs.
 */
export async function syncPersonalCommands(input: {
  commands: GlobalCommandRegistrar | undefined;
  available: Array<Record<string, unknown> & { name?: string }>;
  config: { enabled: boolean };
  logger?: Pick<Console, "info" | "error">;
  env?: NodeJS.ProcessEnv;
  throwOnError?: boolean;
}): Promise<void> {
  for (const name of PERSONAL_COMMAND_NAMES) {
    const command = input.available.find((entry) => entry.name === name) ?? null;
    await syncGlobalUserAppCommand({
      commands: input.commands,
      name,
      command: command && personalCommandEnabled(name, input.env) ? command : null,
      config: input.config,
      integrationTypes: [ApplicationIntegrationType.UserInstall],
      throwOnError: input.throwOnError,
      logger: input.logger,
    });
  }
}
