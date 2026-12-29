import {
  ApplicationCommandOptionType as OptionType, ChannelType, MessageFlags, PermissionFlagsBits,
  type ChatInputCommandInteraction,
} from "discord.js";
import type { Command } from "../Command";
import { isFeatureSwitchedOff } from "../services/GuildFeatureAccess";
import { parseAnnouncementTime, type AnnouncementTime } from "../helper/announcementTime";
import {
  isLocalTimeTemplate, LocalTimeAnnouncementSettings, LOCAL_TIME_TEMPLATE_LIMIT,
} from "../services/LocalTimeAnnouncementSettings";

const noMentions = { parse: [] as [], repliedUser: false };
const timeErrors: Record<Extract<AnnouncementTime, { ok: false }>["reason"], string> = {
  format: "Enter a valid date and time as YYYY-MM-DD HH:mm (with a timezone), or ISO with a UTC offset.",
  zone: "Supply an IANA timezone, such as America/Los_Angeles or UTC, or include a UTC offset in the date and time.",
  offset_and_zone: "Use either a UTC offset in the date and time or the timezone option, not both.",
  gap: "That local time does not exist because the clocks change. Pick another time or use ISO with an explicit UTC offset.",
  ambiguous: "That local time occurs twice because the clocks change. Use ISO with the UTC offset you intend.",
};

function say(interaction: ChatInputCommandInteraction, content: string) {
  return interaction.editReply({ content, allowedMentions: noMentions });
}

async function configure(interaction: ChatInputCommandInteraction, guildId: string, settings: LocalTimeAnnouncementSettings) {
  if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) {
    await say(interaction, "You need Manage Server to view or change the announcement template.");
    return;
  }
  const message = interaction.options.getString("message")?.trim() ?? null;
  const reset = interaction.options.getBoolean("reset") === true;
  if (reset && message !== null) {
    await say(interaction, "Choose either a new template or reset, not both.");
    return;
  }
  if (message !== null && !isLocalTimeTemplate(message)) {
    await say(interaction, "Use exactly one `{time}` marker, up to 1,900 characters, with no mentions in the template.");
    return;
  }
  let response: string;
  try {
    if (reset) {
      await settings.reset(guildId);
      response = "This server’s announcement template was reset to the default.";
    } else if (message !== null) {
      await settings.set(guildId, message);
      response = "Saved this server’s announcement template.";
    } else {
      response = `**This server’s announcement template**\n${await settings.get(guildId)}`;
    }
  } catch {
    response = "Could not access this server’s announcement template. Please try again.";
  }
  await say(interaction, response);
}

export const Announce: Command = {
  name: "announce",
  description: "Manually post a date and time in a reusable announcement",
  suppressVisibilityOption: true,
  options: [
    {
      name: "local-time", description: "Post a time that Discord localizes for every reader", type: OptionType.Subcommand,
      options: [
        { name: "date-time", description: "YYYY-MM-DD HH:mm or ISO with a UTC offset", type: OptionType.String, required: true, max_length: 40 },
        { name: "timezone", description: "IANA timezone for local time, e.g. America/Los_Angeles", type: OptionType.String, max_length: 80 },
        { name: "role", description: "Optional role to notify in this channel", type: OptionType.Role },
      ],
    },
    {
      name: "template", description: "View, edit or reset this server's reusable time announcement", type: OptionType.Subcommand,
      options: [
        { name: "message", description: "New template containing exactly one {time} marker", type: OptionType.String, max_length: LOCAL_TIME_TEMPLATE_LIMIT },
        { name: "reset", description: "Restore the default announcement template", type: OptionType.Boolean },
      ],
    },
  ],
  async run(_client, interaction) {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const { guildId, channel, memberPermissions, appPermissions } = interaction;
    if (!guildId) {
      await say(interaction, "Announcements are available only in a server.");
      return;
    }

    if (await isFeatureSwitchedOff(guildId, "ann")) {
      await say(interaction, "Announcements are turned off in this server's settings.");
      return;
    }

    const settings = new LocalTimeAnnouncementSettings();
    const action = interaction.options.getSubcommand();
    if (action === "template") {
      await configure(interaction, guildId, settings);
      return;
    }
    if (action !== "local-time") return;

    if (!channel?.isSendable() ||
        !("guildId" in channel) || channel.guildId !== guildId ||
        ![ChannelType.GuildText, ChannelType.GuildAnnouncement, ChannelType.AnnouncementThread,
          ChannelType.PublicThread, ChannelType.PrivateThread].includes(channel.type)) {
      await say(interaction, "Run this command in a server text channel or thread.");
      return;
    }
    const sendPermission = channel.isThread() ? PermissionFlagsBits.SendMessagesInThreads : PermissionFlagsBits.SendMessages;
    if (!memberPermissions?.has(sendPermission) || !appPermissions?.has(sendPermission)) {
      await say(interaction, "You and the bot both need permission to send messages in this channel.");
      return;
    }

    const dateTime = interaction.options.getString("date-time", true);
    const parsed = parseAnnouncementTime(dateTime, interaction.options.getString("timezone"));
    if (!parsed.ok) {
      await say(interaction, timeErrors[parsed.reason]);
      return;
    }

    const role = interaction.options.getRole("role");
    if (role && (role.id === guildId || ("guild" in role && role.guild.id !== guildId))) {
      await say(interaction, "Choose a role from this server other than @everyone.");
      return;
    }
    if (role && !role.mentionable &&
        (!memberPermissions.has(PermissionFlagsBits.MentionEveryone) || !appPermissions.has(PermissionFlagsBits.MentionEveryone))) {
      await say(interaction, "That role is not mentionable here by both you and the bot. Pick a mentionable role or omit it.");
      return;
    }

    let template: string;
    try {
      template = await settings.get(guildId);
    } catch {
      await say(interaction, "Could not load this server’s announcement template. No announcement was sent.");
      return;
    }
    const timestamp = `<t:${parsed.epochSeconds}:F>`;
    const body = template.replace("{time}", timestamp);
    let url: string;
    try {
      const posted = await channel.send({
        content: role ? `<@&${role.id}> ${body}` : body,
        nonce: interaction.id,
        enforceNonce: true,
        allowedMentions: role ? { ...noMentions, roles: [role.id] } : noMentions,
      });
      url = posted.url;
    } catch {
      // Never automatically retry a send whose outcome might be uncertain.
      await say(interaction, "Could not confirm the announcement was posted. Check this channel before retrying.");
      return;
    }
    await say(interaction, `Posted the announcement for ${timestamp}: ${url}`);
  },
};
