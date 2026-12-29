import { ChatInputCommandInteraction, Client } from "discord.js";
import { Command } from "../Command";
import { CoCService } from "../services/CoCService";
import {
  GUILD_ACCOUNTS_COMMAND_DEFINITION,
  GUILD_LINK_COMMAND_DEFINITION,
} from "../services/guildServerCommandDefinitions";
import { createPlayerLink, deletePlayerLink } from "../services/PlayerLinkService";
import { createLimiter, LINK_ATTEMPTS } from "../services/web/DiscordWebSession";
import { Accounts } from "./Accounts";
import { GuildClanCommand } from "./GuildClan";
import { Link } from "./Link";

/** One budget per member for every self-service link surface in other servers. */
export const guildLinkAllowed = createLimiter(LINK_ATTEMPTS, Date.now);

export const GuildLinkCommand: Command = {
  ...GUILD_LINK_COMMAND_DEFINITION,
  run: async (client: Client, interaction: ChatInputCommandInteraction, cocService: CoCService) => {
    const subcommand = interaction.options.getSubcommand(true);
    if (subcommand === "verify" || subcommand === "status") {
      await Link.run(client, interaction, cocService);
      return;
    }
    await interaction.deferReply({ ephemeral: true });
    if (subcommand === "create") {
      if (!guildLinkAllowed(interaction.user.id)) {
        await interaction.editReply("Too many link attempts. Wait 10 minutes and try again.");
        return;
      }
      // Self-service like the website: the caller only, and an existing owner is never replaced.
      const result = await createPlayerLink({
        playerTag: interaction.options.getString("player-tag", true),
        targetDiscordUserId: interaction.user.id,
        selfService: true,
      });
      const messages: Partial<Record<typeof result.outcome, string>> = {
        created: `Linked ${result.playerTag} to your account.`,
        already_linked_to_you: `${result.playerTag} is already linked to your account.`,
        already_linked_to_other_user:
          `${result.playerTag} is linked to someone else. If it is your account, use /link verify with its in-game API token.`,
        invalid_tag: "That is not a valid player tag.",
      };
      await interaction.editReply(messages[result.outcome] ?? "Could not link that account. Try again.");
      return;
    }
    if (subcommand !== "delete") {
      await interaction.editReply("That option is not available in this server.");
      return;
    }
    // Never the administrator override: links are shared by every server, so only the owner removes one here.
    const result = await deletePlayerLink({
      playerTag: interaction.options.getString("player-tag", true),
      requestingDiscordUserId: interaction.user.id,
      allowAdminDelete: false,
    });
    const messages: Partial<Record<typeof result.outcome, string>> = {
      deleted: `Removed your link to ${result.playerTag}.`,
      invalid_tag: "That is not a valid player tag.",
      concurrent_change: `${result.playerTag} changed while removing it. Check /link status.`,
    };
    // Someone else's link and no link look the same, so other members' links are not revealed.
    await interaction.editReply(messages[result.outcome] ?? `${result.playerTag} is not linked to your account.`);
  },
};

/** `Accounts` itself limits a non-primary server to the member's own accounts. */
export const GuildAccountsCommand: Command = { ...GUILD_ACCOUNTS_COMMAND_DEFINITION, run: Accounts.run };

/** The command that serves each name outside the primary server, when it differs. */
export const GUILD_SERVER_COMMANDS = new Map<string, Command>(
  [GuildClanCommand, GuildLinkCommand, GuildAccountsCommand].map((command) => [command.name, command]),
);
