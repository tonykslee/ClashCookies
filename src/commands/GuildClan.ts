import { ChatInputCommandInteraction, Client, PermissionFlagsBits } from "discord.js";
import { Command } from "../Command";
import { formatError } from "../helper/formatError";
import { truncateDiscordContent } from "../helper/discordContent";
import { formatGuildClanHealth, getGuildClanHealth } from "../services/GuildClanHealthService";
import {
  formatGuildClanAttackLines,
  getGuildClanCwlReport,
  getGuildClanRaidReport,
} from "../services/GuildClanReportService";
import { normalizeClashTagWithHash } from "../helper/clashTag";
import { isPublicGuild } from "../services/GuildCollectionAccess";
import { guildDuskitsOpen } from "../services/AdditionalGuildCommandRegistration";
import { HELD_CLAN_MESSAGE, heldClans } from "../services/GuildClanHold";
import { holdsLeaderRole, isFeatureSwitchedOff } from "../services/GuildFeatureAccess";
import { guildSetupService } from "../services/GuildSetupService";
import { CoCService } from "../services/CoCService";
import { GUILD_CLAN_COMMAND_DEFINITION } from "../services/guildClanCommandDefinition";
import { GUILD_REWARD_FIELDS, GuildRewardAmounts } from "../services/guildRewardFields";
import { getGuildRewards, GUILD_REWARD_MAX, setGuildRewards } from "../services/GuildWarRewardService";
import { GUILD_CLAN_LIMIT, GuildClanService, GuildClanType } from "../services/GuildClanService";
import { getPointsSnapshotForClan } from "./Fwa";

const guildClans = new GuildClanService();

const INVALID_TAG = "That is not a valid clan tag.";
/** What a holder of the server's leader role may run; everything else is for administrators. */
const LEADER_SUBCOMMANDS = new Set(["list", "health", "cwl", "raids"]);
const TYPE_LABELS: Record<GuildClanType, string> = { COMPETITIVE: "competitive", FWA: "FWA" };

const roleIdsOf = (interaction: ChatInputCommandInteraction): string[] => {
  const roles = interaction.member?.roles;
  if (!roles) return [];
  return Array.isArray(roles) ? roles : [...roles.cache.keys()];
};

/**
 * `/clan` in a server other than `GUILD_ID`. Replies are private, and only this server's clan list is changed. It
 * enforces its own permissions, so the dispatcher's role policy (which names the FWA command) does not apply.
 */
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
    const subcommand = interaction.options.getSubcommand(true);
    if (
      !interaction.memberPermissions?.has(PermissionFlagsBits.Administrator) &&
      !(LEADER_SUBCOMMANDS.has(subcommand) && (await holdsLeaderRole(guildId, roleIdsOf(interaction))))
    ) {
      return reply("Only a server administrator can manage this server's clans.");
    }
    // Public servers reach this command before setup only through an old registration.
    const publicServer = isPublicGuild(guildId);
    if (publicServer && !(await guildSetupService.isTurnedOn(guildId))) {
      return reply("Dusk is not turned on in this server. An administrator can do that in `/dusk setup`.");
    }
    if (subcommand === "rewards") {
      if (!guildDuskitsOpen(guildId)) return reply("Duskit rewards aren't available in this server yet.");
      const changes: Partial<GuildRewardAmounts> = {};
      for (const field of GUILD_REWARD_FIELDS) {
        const amount = interaction.options.getInteger(field.option);
        if (amount !== null) changes[field.key] = amount;
      }
      const changed = Object.keys(changes).length > 0;
      let amounts: GuildRewardAmounts;
      try {
        amounts = changed ? await setGuildRewards(guildId, changes) : await getGuildRewards(guildId);
      } catch (error) {
        if (!(error instanceof RangeError)) throw error;
        return reply(`Amounts must be whole numbers from 0 to ${GUILD_REWARD_MAX}.`);
      }
      return reply(
        [
          `Duskit rewards for this server${changed ? " updated" : ""}:`,
          ...GUILD_REWARD_FIELDS.map((field) => `- ${field.label}: ${amounts[field.key]}`),
          `Regular wars pay for competitive clans only. Paid to enrolled members with linked accounts once Duskits earning is on (\`/dusk setup\`), up to ${GUILD_REWARD_MAX} a week.`,
        ].join("\n"),
      );
    }
    if (subcommand === "list") {
      const clans = await guildClans.list(guildId);
      if (clans.length === 0) return reply("No clans yet. Add one with `/clan add`.");
      const isHeld = await heldClans();
      const lines = clans.map((clan) =>
        `- ${clan.name ?? "Unnamed clan"} \`${clan.clanTag}\` · ${TYPE_LABELS[clan.type]}${
          isHeld(guildId, clan.clanTag) ? `\n  ${HELD_CLAN_MESSAGE}` : ""
        }`,
      );
      return reply([`Clans (${clans.length}/${GUILD_CLAN_LIMIT}):`, ...lines].join("\n"));
    }

    if (subcommand === "points") {
      const asked = interaction.options.getString("tag");
      const askedTag = asked ? normalizeClashTagWithHash(asked) : null;
      if (asked && !askedTag) return reply(INVALID_TAG);
      const matching = (await guildClans.list(guildId)).filter(
        (clan) => clan.type === "FWA" && (!askedTag || clan.clanTag === askedTag),
      );
      if (matching.length === 0) {
        return reply(
          askedTag
            ? `\`${askedTag}\` is not one of this server's FWA clans.`
            : "This server has no FWA clans. Add one with `/clan add` and the FWA type.",
        );
      }
      const isHeld = await heldClans();
      const running = matching.filter((clan) => !isHeld(guildId, clan.clanTag));
      if (running.length === 0) return reply(HELD_CLAN_MESSAGE);
      const fwaClans: typeof matching = [];
      for (const clan of running) {
        if (!(await isFeatureSwitchedOff(guildId, "points", clan.clanTag))) fwaClans.push(clan);
      }
      if (fwaClans.length === 0) return reply("FWA points are turned off in this server's settings.");
      const balance = async (tag: string): Promise<string> => {
        try {
          const points = (await getPointsSnapshotForClan(cocService, tag)).balance;
          return points === null ? "points unavailable" : `${points} points`;
        } catch (error) {
          console.warn(`[guild-clan] points unavailable guild=${guildId} tag=${tag}: ${formatError(error)}`);
          return "points unavailable";
        }
      };
      const lines: string[] = [];
      // One at a time: the points site is shared with the home server.
      for (const clan of fwaClans) {
        lines.push(`**${clan.name ?? "Unnamed clan"}** \`${clan.clanTag}\` · ${await balance(clan.clanTag)}`);
        const war = await cocService.getCurrentWar(clan.clanTag).catch(() => null);
        const opponentTag = war && war.state !== "notInWar" && war.state !== "warEnded"
          ? normalizeClashTagWithHash(war.opponent?.tag ?? "")
          : null;
        if (opponentTag) {
          lines.push(`- against ${war?.opponent?.name ?? "Unknown"} \`${opponentTag}\` · ${await balance(opponentTag)}`);
        }
      }
      return reply(truncateDiscordContent(lines.join("\n")));
    }

    const clanTag = normalizeClashTagWithHash(interaction.options.getString("tag", true));
    if (!clanTag) return reply(INVALID_TAG);
    if (subcommand === "health" || subcommand === "cwl" || subcommand === "raids") {
      // Evidence is shared per clan, so only a clan on this server's list may be asked about.
      const clan = (await guildClans.list(guildId)).find((entry) => entry.clanTag === clanTag);
      if (!clan) return reply(`\`${clanTag}\` is not on this server's list.`);
      if ((await heldClans())(guildId, clanTag)) return reply(HELD_CLAN_MESSAGE);
      const feature = subcommand === "health" ? "reports" : subcommand;
      if (await isFeatureSwitchedOff(guildId, feature, clanTag)) {
        const label = { reports: "Health reports", cwl: "CWL reports", raids: "Raid reports" }[feature];
        return reply(`${label} are turned off for this clan in this server's settings.`);
      }
      const title = `**${clan.name ?? "Unnamed clan"}** \`${clanTag}\``;
      if (subcommand === "cwl") {
        const report = await getGuildClanCwlReport(clanTag);
        if (!report) return reply("No finished CWL round is recorded for this clan this season.");
        return reply(truncateDiscordContent(
          [title, `CWL ${report.season} · ${report.rounds} finished rounds`, ...formatGuildClanAttackLines(report.members, "stars")].join("\n"),
        ));
      }
      if (subcommand === "raids") {
        const report = await getGuildClanRaidReport(guildId, clanTag);
        if (!report) return reply("No raid weekend is recorded for this clan yet.");
        const week = `Raid weekend of ${report.weekendStart.toISOString().slice(0, 10)}${report.final ? "" : " (not final)"}`;
        return reply(truncateDiscordContent([title, week, ...formatGuildClanAttackLines(report.members, "gold")].join("\n")));
      }
      const health = await getGuildClanHealth(clanTag, interaction.options.getInteger("weeks") ?? undefined);
      if (!health) return reply("Nothing has been recorded for this clan yet. Check back after the next update.");
      let names = new Map<string, string>();
      try {
        const members = (await cocService.getClan(clanTag))?.memberList ?? [];
        names = new Map(members.flatMap((member: { tag?: string; name?: string }) => (member.tag && member.name ? [[member.tag, member.name]] : [])));
      } catch (error) {
        console.warn(`[guild-clan] health names unavailable guild=${guildId} tag=${clanTag}: ${formatError(error)}`);
      }
      return reply(
        truncateDiscordContent(
          [title, ...formatGuildClanHealth(health, names)].join("\n"),
        ),
      );
    }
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
    // A pilot server reaches this before setup, where a listed clan is not collected yet.
    const idle = (result === "added" || result === "type_changed" || result === "already_added") &&
      !(await guildSetupService.isTurnedOn(guildId));
    const held = (await heldClans())(guildId, clanTag);
    const note = `${type === "FWA" && !held ? " Check its points with `/clan points`." : ""}${
      idle ? "\nNothing is collected yet: run `/dusk setup` and press **Turn on Dusk**." : ""
    }${held ? `\n${HELD_CLAN_MESSAGE}` : ""}`;
    if (result === "added") return reply(`Added ${name || "clan"} \`${clanTag}\` as ${TYPE_LABELS[type]}.${note}`);
    if (result === "type_changed") return reply(`\`${clanTag}\` is now ${TYPE_LABELS[type]}.${note}`);
    if (result === "already_added") return reply(`\`${clanTag}\` is already on this server's list.${idle || held ? note : ""}`);
    if (result === "limit_reached") {
      return reply(`Servers can have up to ${GUILD_CLAN_LIMIT} clans. Remove one first.`);
    }
    if (result === "capacity_full") {
      return reply("Clan tracking is full right now, so no clan was added. Try again later.");
    }
    return reply(INVALID_TAG);
  },
};
