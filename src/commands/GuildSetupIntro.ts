/**
 * Purpose: the two buttons on the member introduction. They are for any member, so they live outside the
 * administrator-only `guild-setup:` ids, and every answer is private.
 */
import {
  ActionRowBuilder,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  type Interaction,
} from "discord.js";
import { isCurrentAdditionalGuildCommandAllowed } from "../services/AdditionalGuildCommandRegistration";
import type { CoCService } from "../services/CoCService";
import { CommandPermissionService } from "../services/CommandPermissionService";
import { createPlayerLink } from "../services/PlayerLinkService";
import { guildLinkAllowed } from "./GuildServerCommands";
import { LINK_BUTTON, TODO_BUTTON } from "./GuildSetupIntroMessage";
import { runTodo } from "./Todo";

const LINK_MODAL = "dusk-intro:link-modal";
const TAG_FIELD = "player-tag";

export const isGuildIntroCustomId = (customId: string) => customId.startsWith("dusk-intro:");

const permissions = new CommandPermissionService();

export async function handleGuildIntroInteraction(interaction: Interaction, cocService: CoCService): Promise<void> {
  if (!(interaction.isButton() || interaction.isModalSubmit()) || !interaction.guildId) return;
  const refuse = async (content: string) => {
    await interaction.reply({ content, ephemeral: true, allowedMentions: { parse: [] } });
  };
  const command = interaction.customId === TODO_BUTTON ? "todo" : "link";
  if (!isCurrentAdditionalGuildCommandAllowed(interaction.guildId, command)) {
    return refuse("This is not available in this server.");
  }
  // Before the permission read: a form must be the first response.
  if (interaction.isButton() && interaction.customId === LINK_BUTTON) {
    await interaction.showModal(
      new ModalBuilder()
        .setCustomId(LINK_MODAL)
        .setTitle("Link your account")
        .addComponents(
          new ActionRowBuilder<TextInputBuilder>().addComponents(
            new TextInputBuilder()
              .setCustomId(TAG_FIELD)
              .setLabel("Player tag")
              .setPlaceholder("On your profile in the game, under your name")
              .setStyle(TextInputStyle.Short)
              .setRequired(true)
              .setMaxLength(16),
          ),
        ),
    );
    return;
  }
  // The server's `/permission` settings cover these buttons the same as the commands.
  const target = command === "todo" ? "todo" : "link:create";
  if (!(await permissions.canUseAnyTarget([target], interaction))) {
    return refuse(`You do not have permission to use /${command}.`);
  }
  if (interaction.isButton() && interaction.customId === TODO_BUTTON) {
    await runTodo(interaction, cocService, { visibility: "private", type: null });
    return;
  }
  if (!interaction.isModalSubmit() || interaction.customId !== LINK_MODAL) return;
  await interaction.deferReply({ ephemeral: true });
  if (!guildLinkAllowed(interaction.user.id)) {
    await interaction.editReply("Too many link attempts. Wait 10 minutes and try again.");
    return;
  }
  // Self-service like `/link create`: the member only, and an existing owner is never replaced.
  const result = await createPlayerLink({
    playerTag: interaction.fields.getTextInputValue(TAG_FIELD),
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
  await interaction.editReply({
    content: messages[result.outcome] ?? "Could not link that account. Try again.",
    allowedMentions: { parse: [] },
  });
}
