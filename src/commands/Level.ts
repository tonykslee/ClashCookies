import { ChatInputCommandInteraction, Client, MessageFlags } from "discord.js";
import type { Command } from "../Command";
import { readEffectiveDiscordLevelSettings } from "../services/discordLeveling/effectiveSettings";
import { discordLevelProgressReader } from "../services/discordLeveling/progressReader";
import { loadDiscordLevelProgressView } from "../services/discordLeveling/viewAdapters";
import { renderDiscordLevelProgress } from "../services/discordLeveling/views";

export const Level: Command = {
  name: "level",
  description: "View your private level progress in this server",
  suppressVisibilityOption: true,
  run: async (_client: Client, interaction: ChatInputCommandInteraction) => {
    if (!interaction.guildId || !interaction.guild) {
      await interaction.reply({ content: "`/level` is available only inside a server.", flags: MessageFlags.Ephemeral });
      return;
    }
    await interaction.deferReply({ flags: MessageFlags.Ephemeral | MessageFlags.IsComponentsV2 });
    try {
      const settings = await readEffectiveDiscordLevelSettings(interaction.guildId);
      const view = await loadDiscordLevelProgressView({
        context: { guildId: interaction.guildId, ownerId: interaction.user.id },
        settings,
        reader: discordLevelProgressReader,
        displayName: (discordUserId) => {
          const member = interaction.guild!.members.cache.get(discordUserId);
          return member?.displayName ?? null;
        },
      });
      await interaction.editReply({
        ...renderDiscordLevelProgress(view),
        allowedMentions: { parse: [] },
      });
    } catch {
      await interaction.editReply({
        flags: MessageFlags.Ephemeral | MessageFlags.IsComponentsV2,
        components: renderDiscordLevelProgress({
          context: { guildId: interaction.guildId, ownerId: interaction.user.id },
          status: "unavailable",
          reason: "Level progress could not be verified right now.",
        }).components,
        allowedMentions: { parse: [] },
      });
    }
  },
};
