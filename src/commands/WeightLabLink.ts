import { ChatInputCommandInteraction, Client } from "discord.js";
import { Command } from "../Command";
import { CoCService } from "../services/CoCService";
import { WeightLabRewardService, weightLabRewardService } from "../services/WeightLabRewardService";

/** Builds the private challenge command around the configured reward service. */
export function createWeightLabLinkCommand(rewards: WeightLabRewardService = weightLabRewardService): Command {
  return {
    name: "weight-lab-link",
    description: "Privately create a one-time Weight Lab reward-link challenge",
    async run(_client: Client, interaction: ChatInputCommandInteraction, _coc: CoCService) {
      if (!interaction.guildId || !(await rewards.isLinkageAvailable(interaction.guildId))) {
        await interaction.reply({ content: "Weight Lab reward linkage is unavailable.", ephemeral: true, allowedMentions: { parse: [] } });
        return;
      }
      const challenge = await rewards.issueNonce(interaction.user.id);
      await interaction.reply({
        content: `One-time private link code (expires <t:${Math.floor(challenge.expiresAt.getTime() / 1000)}:R>):\n\`${challenge.nonce}\`\nUse it only in the Weight Lab reward-link flow. Do not share it.`,
        ephemeral: true,
        allowedMentions: { parse: [] },
      });
    },
  };
}

export const WeightLabLink = createWeightLabLinkCommand();
