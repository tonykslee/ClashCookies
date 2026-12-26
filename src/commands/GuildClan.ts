import { ChatInputCommandInteraction, Client, PermissionFlagsBits } from "discord.js";
import { Command } from "../Command";
import { formatError } from "../helper/formatError";
import { normalizeClashTagWithHash } from "../helper/clashTag";
import { CoCService } from "../services/CoCService";
import { GUILD_CLAN_COMMAND_DEFINITION } from "../services/guildClanCommandDefinition";
import { getGuildWarReward, GUILD_WAR_REWARD_MAX, setGuildWarReward } from "../services/GuildWarRewardService";
import { GUILD_CLAN_LIMIT, GuildClanService, GuildClanType } from "../services/GuildClanService";

const guildClans = new GuildClanService();

const INVALID_TAG = "That is not a valid clan tag.";
const TYPE_LABELS: Record<GuildClanType, string> = { COMPETITIVE: "competitive", FWA: "FWA" };

/** `/clan` in a server other than `GUILD_ID`. Replies are private and it touches only `GuildClan`. */
export const GuildClanCommand: Command = {
  ...GUILD_CLAN_COMMAND_DEFINITION,
  suppressVisibilityOption: true,
  enforcedAudience: { audience: "administrator" },
  run: async (_client: Client, interaction: ChatInputCommandInteraction, cocService: CoCService) => {
    await interaction.deferReply({ ephemeral: true });
    const reply = async (content: string) => {
      await interaction.editReply({ content, allowedMentions: { parse: [] } });
    };
    const { guildId } = interaction;
    if (!guildId) return reply("Use this command in a server.");
    if (!interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)) {
      return reply("Only a server administrator can manage this server's clans.");
    }

    const subcommand = interaction.options.getSubcommand(true);
    if (subcommand === "rewards") {
      const participation = interaction.options.getInteger("participation");
      const sixPackBonus = interaction.options.getInteger("six_pack_bonus");
      const speedBonus = interaction.options.getInteger("speed_bonus");
      const changes = {
        ...(speedBonus === null ? {} : { speedBonus }),
        ...(participation === null ? {} : { participation }),
        ...(sixPackBonus === null ? {} : { sixPackBonus }),
      };
      const changed = Object.keys(changes).length > 0;
      let amounts;
      try {
        amounts = changed ? await setGuildWarReward(guildId, changes) : await getGuildWarReward(guildId);
      } catch (error) {
        if (!(error instanceof RangeError)) throw error;
        return reply(`Amounts must be whole numbers from 0 to ${GUILD_WAR_REWARD_MAX}.`);
      }
      return reply(
        [
          `War Duskits for competitive clans${changed ? " updated" : ""}:`,
          `- Using every attack: ${amounts.participation}`,
          `- Two 3-star attacks, extra: ${amounts.sixPackBonus}`,
          `- Every attack within 12 hours of battle day, extra: ${amounts.speedBonus}`,
          `Paid about a day after a war ends, to enrolled members with linked accounts, once Duskits earning is on (\`/dusk setup\`). Weekly cap: ${GUILD_WAR_REWARD_MAX}.`,
        ].join("\n"),
      );
    }
    if (subcommand === "list") {
      const clans = await guildClans.list(guildId);
      if (clans.length === 0) return reply("No clans yet. Add one with `/clan add`.");
      const lines = clans.map((clan) => `- ${clan.name ?? "Unnamed clan"} \`${clan.clanTag}\` · ${TYPE_LABELS[clan.type]}`);
      return reply([`Clans (${clans.length}/${GUILD_CLAN_LIMIT}):`, ...lines].join("\n"));
    }

    const clanTag = normalizeClashTagWithHash(interaction.options.getString("tag", true));
    if (!clanTag) return reply(INVALID_TAG);
    if (subcommand === "remove") {
      const result = await guildClans.remove({ guildId, clanTag });
      return reply(result === "removed" ? `Removed \`${clanTag}\`.` : `\`${clanTag}\` is not on this server's list.`);
    }

    const type = interaction.options.getString("type", true) === "FWA" ? "FWA" : "COMPETITIVE";
    let name: string;
    try {
      name = String((await cocService.getClan(clanTag))?.name ?? "").trim();
    } catch (error) {
      console.error(`[guild-clan] lookup failed guild=${guildId} tag=${clanTag}: ${formatError(error)}`);
      return reply(`Could not look up \`${clanTag}\`. Check the tag, or try again shortly.`);
    }
    const result = await guildClans.add({ guildId, clanTag, name, type });
    const note = type === "FWA" ? " FWA tools are not available in this server yet." : "";
    if (result === "added") return reply(`Added ${name || "clan"} \`${clanTag}\` as ${TYPE_LABELS[type]}.${note}`);
    if (result === "type_changed") return reply(`\`${clanTag}\` is now ${TYPE_LABELS[type]}.${note}`);
    if (result === "already_added") return reply(`\`${clanTag}\` is already on this server's list.`);
    if (result === "limit_reached") {
      return reply(`This server already has ${GUILD_CLAN_LIMIT} clans. Remove one first.`);
    }
    return reply(INVALID_TAG);
  },
};
