import {
  ApplicationCommandOptionType,
  AutocompleteInteraction,
  ChatInputCommandInteraction,
  Client,
  MessageFlags,
} from "discord.js";
import { Command } from "../Command";
import { normalizeClashTagWithHash } from "../helper/clashTag";
import { resolveCompetitiveLeagueBadgeMap } from "../helper/competitiveLeagueBadge";
import { listPlayerLinksForDiscordUser } from "../services/PlayerLinkService";
import { playerCurrentService } from "../services/PlayerCurrentService";
import { listVerifiedWeights } from "../services/WeightLabHistoryService";
import { isWeightLabEnabled } from "../services/web/WeightLabWebServer";
import { buildAccountProfileView, extractAccountProfileAchievements, resolveProfileWarWeight } from "../services/AccountProfileViewService";
import { buildAccountDisplayRows } from "../services/AccountDisplayService";
import { isAuthoritativeLivePlayerCurrentSource, isPlayerCurrentStaleForSignup } from "../services/PlayerCurrentFreshness";

function profileEnabled(): boolean {
  return ["1", "true", "yes", "on", "enabled"].includes((process.env.DUSK_ACCOUNT_PROFILE_ENABLED ?? "").trim().toLowerCase());
}

export const Account: Command = {
  name: "account",
  description: "Open a compact player profile",
  options: [
    {
      name: "tag",
      description: "Player tag to open, or choose one of your linked accounts",
      type: ApplicationCommandOptionType.String,
      required: true,
      autocomplete: true,
    },
    {
      name: "visibility",
      description: "Show public game profile data in channel or privately",
      type: ApplicationCommandOptionType.String,
      required: false,
      choices: [
        { name: "private", value: "private" },
        { name: "public", value: "public" },
      ],
    },
  ],
  run: async (client: Client, interaction: ChatInputCommandInteraction) => {
    if (!profileEnabled()) {
      await interaction.reply({ content: "Player profiles are not enabled yet.", flags: MessageFlags.Ephemeral });
      return;
    }
    const tag = normalizeClashTagWithHash(interaction.options.getString("tag", true));
    if (!tag) {
      await interaction.reply({ content: "That player tag is not valid.", flags: MessageFlags.Ephemeral });
      return;
    }
    const isPublic = interaction.options.getString("visibility", false) === "public";
    await interaction.deferReply({ flags: isPublic ? undefined : MessageFlags.Ephemeral });

    // Public lookups do not read PlayerLink or any private Dusk data for the target tag.
    const ownLinks = isPublic ? [] : await listPlayerLinksForDiscordUser({ discordUserId: interaction.user.id });
    const isOwnLinkedTag = ownLinks.some((link) => normalizeClashTagWithHash(link.playerTag) === tag);
    const current = (await playerCurrentService.listPlayerCurrentByTags([tag])).get(tag);
    if (!current) {
      await interaction.editReply("No saved public game profile is available for that tag yet.");
      return;
    }

    const weightLabEnabled = isWeightLabEnabled(process.env);
    const [verifiedWeights, storedRows] = isOwnLinkedTag
      ? await Promise.all([
        weightLabEnabled
          ? listVerifiedWeights(interaction.user.id, [tag]).catch(() => new Map<string, number>())
          : Promise.resolve(new Map<string, number>()),
        interaction.guildId
          ? buildAccountDisplayRows({
            guildId: interaction.guildId,
            linkedNameByTag: new Map(ownLinks.map((link) => [normalizeClashTagWithHash(link.playerTag), link.linkedName ?? ""])),
            tags: [tag],
          }).catch(() => [])
          : Promise.resolve([]),
      ])
      : [new Map<string, number>(), []];
    const storedRow = storedRows[0];
    const profileWeight = resolveProfileWarWeight({
      privateView: isOwnLinkedTag,
      weightLabEnabled,
      weightLabValue: verifiedWeights.get(tag),
      storedValue: storedRow?.weight,
      storedSource: storedRow?.weightSource,
    });
    const badges = await resolveCompetitiveLeagueBadgeMap(client);
    const container = buildAccountProfileView({
      name: current.playerName ?? tag,
      tag,
      townHall: current.townHall,
      clanName: current.currentClanName,
      clanTag: current.currentClanTag,
      leagueName: current.leagueName,
      leagueStatus: current.leagueName
        ? isAuthoritativeLivePlayerCurrentSource(current.lastSource) && !isPlayerCurrentStaleForSignup(current, new Date()) ? "current" : "stale"
        : "unavailable",
      trophies: current.trophies,
      builderTrophies: current.builderTrophies,
      warStars: current.warStars,
      expLevel: current.expLevel,
      lastSeenAt: isAuthoritativeLivePlayerCurrentSource(current.lastSource) ? current.lastSeenAt : null,
      achievements: extractAccountProfileAchievements(current.achievementsJson),
      measuredWeight: profileWeight.value,
      weightStatus: profileWeight.status,
      weightProvenance: profileWeight.provenance,
      privateView: isOwnLinkedTag,
      leagueBadges: badges,
    });
    await interaction.editReply({ flags: MessageFlags.IsComponentsV2, components: [container] });
  },
  autocomplete: async (interaction: AutocompleteInteraction) => {
    const focused = interaction.options.getFocused().trim().toLowerCase();
    const links = await listPlayerLinksForDiscordUser({ discordUserId: interaction.user.id }).catch(() => []);
    const choices = links
      .map((link) => ({ tag: normalizeClashTagWithHash(link.playerTag), label: link.linkedName?.trim() || link.playerTag }))
      .filter((row) => row.tag)
      .filter((row) => !focused || row.tag.toLowerCase().includes(focused) || row.label.toLowerCase().includes(focused))
      .slice(0, 25)
      .map((row) => ({ name: `${row.label} · ${row.tag}`.slice(0, 100), value: row.tag }));
    await interaction.respond(choices);
  },
};
