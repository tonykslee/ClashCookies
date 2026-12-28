import { ApplicationIntegrationType, InteractionContextType } from "discord.js";

/** The slice of `client.application.commands` used for the one global command. */
export type GlobalCommandRegistrar = {
  fetch: () => Promise<{ find: (match: (command: { id: string; name: string }) => boolean) => { id: string } | undefined }>;
  create: (command: never) => Promise<unknown>;
  delete: (id: string) => Promise<unknown>;
};

/**
 * Purpose: keep a command that also works as a personal app registered globally while its feature is on, and remove
 * it when off so it is never listed beside the server copy. `create` replaces a same-named command only.
 * Returns true only when the global command is registered, so the server copy stays if it is not.
 */
export async function syncGlobalUserAppCommand(input: {
  commands: GlobalCommandRegistrar | undefined;
  name: string;
  command: Record<string, unknown> | null;
  config: { enabled: boolean };
  logger?: Pick<Console, "info" | "error">;
}): Promise<boolean> {
  const logger = input.logger ?? console;
  if (!input.config.enabled || !input.commands) return false;
  try {
    if (input.command) {
      await input.commands.create({
        ...input.command,
        integrationTypes: [ApplicationIntegrationType.GuildInstall, ApplicationIntegrationType.UserInstall],
        contexts: [InteractionContextType.Guild, InteractionContextType.BotDM, InteractionContextType.PrivateChannel],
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
  }
  return false;
}
