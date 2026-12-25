import { ActionRowBuilder, ApplicationCommandOptionType, ButtonBuilder, ButtonStyle, ChatInputCommandInteraction, Client, ComponentType } from "discord.js";
import { Command } from "../Command";
import { CoCService } from "../services/CoCService";
import { WeightLabRewardService, weightLabRewardService } from "../services/WeightLabRewardService";

/** Builds the private challenge command around the configured reward service. */
export function createWeightLabLinkCommand(rewards: WeightLabRewardService = weightLabRewardService): Command {
  return {
    name: "weight-lab-link",
    description: "Privately link a verified player to Weight Lab reward evidence",
    options: [
      { type: ApplicationCommandOptionType.String, name: "receipt-id", description: "Opaque receipt ID from the Weight Lab page", required: false },
      { type: ApplicationCommandOptionType.String, name: "evidence-id", description: "Opaque evidence ID from the Weight Lab page", required: false },
      { type: ApplicationCommandOptionType.String, name: "player-tag", description: "Your verified Clash player tag", required: false },
    ],
    async run(_client: Client, interaction: ChatInputCommandInteraction, _coc: CoCService) {
      if (!interaction.guildId || !(await rewards.isLinkageAvailable(interaction.guildId))) {
        await interaction.reply({ content: "Weight Lab reward linkage is unavailable.", ephemeral: true, allowedMentions: { parse: [] } });
        return;
      }
      const receiptId = interaction.options.getString("receipt-id");
      const evidenceId = interaction.options.getString("evidence-id");
      const playerTag = interaction.options.getString("player-tag");
      const supplied = [receiptId, evidenceId, playerTag].filter((value) => value !== null).length;
      if (supplied !== 0 && supplied !== 3) {
        await interaction.reply({ content: "Provide receipt-id, evidence-id, and player-tag together, or leave all three empty.", ephemeral: true, allowedMentions: { parse: [] } });
        return;
      }
      const challenge = await rewards.issueNonce(interaction.user.id);
      if (receiptId && evidenceId && playerTag) {
        const confirmId = `weight-lab-consent:${challenge.nonce}`;
        const cancelId = `weight-lab-cancel:${challenge.nonce}`;
        const buttons = new ActionRowBuilder<ButtonBuilder>().addComponents(
          new ButtonBuilder().setCustomId(confirmId).setLabel("Link and opt in").setStyle(ButtonStyle.Success),
          new ButtonBuilder().setCustomId(cancelId).setLabel("Cancel").setStyle(ButtonStyle.Secondary),
        );
        const response = await interaction.reply({
          content: `Private Weight Lab reward link\nPlayer: \`${playerTag}\`\nReceipt: \`${receiptId}\`\nEvidence: \`${evidenceId}\`\n\nBy choosing **Link and opt in**, you confirm this is your verified player and separately consent to link this receipt for the optional +1 Duskits reward. Research remains anonymous. Staff review and all reward gates still apply.`,
          components: [buttons], ephemeral: true, allowedMentions: { parse: [] }, fetchReply: true,
        });
        try {
          const decision = await response.awaitMessageComponent({
            componentType: ComponentType.Button,
            time: 10 * 60_000,
            filter: (button) => button.user.id === interaction.user.id && [confirmId, cancelId].includes(button.customId),
          });
          if (decision.customId === cancelId) {
            await decision.update({ content: "Weight Lab reward linkage was cancelled.", components: [], allowedMentions: { parse: [] } });
            return;
          }
          await decision.deferUpdate();
          const linked = await rewards.confirmReceiptLink({
            discordUserId: interaction.user.id, receiptId, evidenceId, playerTag, nonce: challenge.nonce,
          });
          if (linked !== "LINKED" && linked !== "DUPLICATE") {
            await interaction.editReply({ content: "The reward link could not be confirmed. Check the verified player and try again.", components: [], allowedMentions: { parse: [] } });
            return;
          }
          const processed = await rewards.processPendingClaims();
          await interaction.editReply({
            content: processed.granted > 0
              ? "Staff-accepted evidence was verified and the eligible +1 Duskit was granted."
              : "The private link is saved. The bot will retry until staff review is complete; eligibility and the runtime reward gates are checked before any grant.",
            components: [], allowedMentions: { parse: [] },
          });
        } catch {
          await interaction.editReply({ content: "The private confirmation expired. Run the command again to create a fresh one-time challenge.", components: [], allowedMentions: { parse: [] } }).catch(() => undefined);
        }
        return;
      }
      await interaction.reply({
        content: `One-time private link code (expires <t:${Math.floor(challenge.expiresAt.getTime() / 1000)}:R>):\n\`${challenge.nonce}\`\nUse it only in the Weight Lab reward-link flow. Do not share it.`,
        ephemeral: true,
        allowedMentions: { parse: [] },
      });
    },
  };
}

export const WeightLabLink = createWeightLabLinkCommand();
