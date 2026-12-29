import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonInteraction,
  ButtonStyle,
  Client,
  ContainerBuilder,
  Guild,
  MessageFlags,
  PermissionFlagsBits,
  SectionBuilder,
  TextDisplayBuilder,
  ThumbnailBuilder,
} from "discord.js";
import { formatError } from "../helper/formatError";
import {
  guildRostersAvailable,
  isCurrentAdditionalGuildCommandAllowed,
  isCurrentAdditionalGuildCommandListed,
  resyncAdditionalGuildCommands,
} from "./AdditionalGuildCommandRegistration";
import { guildSetupService, type SetupStatus } from "./GuildSetupService";
import { platformGuildAccess } from "./PlatformGuildAccess";
import { isActivePollingMode } from "./PollingModeService";
import { runtimeLifecycle } from "./RuntimeLifecycle";

export const GUILD_SETUP_OPEN_ID = "guild-setup:open";
export const GUILD_SETUP_HELP_ID = "guild-setup:help";

const ACCENT = 0xffb457;
const RECORD_ATTEMPTS = 3;
const RECORD_RETRY_MS = 500;

/** Commands a member can use before setup, in the order shown. Only those the server has are listed. */
const MEMBER_COMMANDS = [
  ["link", "`/link create`: connect your player tag"],
  ["todo", "`/todo`: what's left on your accounts"],
  ["remindme", "`/remindme set`: a direct message before time runs out"],
  ["accounts", "`/accounts`: your linked accounts"],
  ["help", "`/help`: every command here"],
] as const;

/** Joins being handled, and servers whose welcome is visible but could not be recorded or removed. */
const busy = new Set<string>();

const text = (content: string) => new TextDisplayBuilder().setContent(content);
const button = (customId: string, label: string, style: ButtonStyle) =>
  new ButtonBuilder().setCustomId(customId).setLabel(label).setStyle(style);
const startButton = () => button(GUILD_SETUP_OPEN_ID, "Start setup", ButtonStyle.Primary);
const helpButton = () => button(GUILD_SETUP_HELP_ID, "What can I use now?", ButtonStyle.Secondary);

/** The one welcome message, as first posted and as edited once setup is finished. */
function welcomePayload(guildId: string, status: SetupStatus, avatarUrl: string | undefined) {
  const rosters = guildRostersAvailable(guildId);
  const headline = {
    off: `## Dusk is ready to set up\nWar, CWL and raid reports${rosters ? " and rosters" : ""} for your Clash clans.`,
    on: "## Dusk is set up\nAn administrator can change clans and features with `/dusk setup`.",
    waitlisted: `## Dusk setup is saved\nClan tracking is full right now, so this server is on the waiting list. ${rosters ? "Reports and rosters" : "Reports"} start when a place opens.`,
  }[status];
  const container = new ContainerBuilder().setAccentColor(ACCENT);
  if (avatarUrl) {
    container.addSectionComponents(
      new SectionBuilder()
        .addTextDisplayComponents(text(headline))
        .setThumbnailAccessory(new ThumbnailBuilder().setURL(avatarUrl)),
    );
  } else {
    container.addTextDisplayComponents(text(headline));
  }
  if (status === "off") {
    container.addTextDisplayComponents(text(
      "An administrator can start here, or run `/dusk setup` at any time. Dusk collects nothing and posts nothing else until setup is finished.",
    ));
  }
  container.addActionRowComponents(
    new ActionRowBuilder<ButtonBuilder>().addComponents(
      ...(status === "off" ? [startButton(), helpButton()] : [helpButton()]),
    ),
  );
  return {
    flags: MessageFlags.IsComponentsV2 as const,
    components: [container],
    allowedMentions: { parse: [] },
  };
}

/** The Community updates channel, else the system channel, if Dusk may view and send there. No other channel. */
async function welcomeChannel(guild: Guild) {
  const me = guild.members.me ?? (await guild.members.fetchMe());
  return [guild.publicUpdatesChannel, guild.systemChannel].find((channel) =>
    channel?.permissionsFor(me)?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages]),
  );
}

/** True once this message is the recorded welcome. A failed write is retried, since it may or may not have landed. */
async function keepRecord(guildId: string, message: { channelId: string; messageId: string }): Promise<boolean> {
  for (let attempt = 1; attempt <= RECORD_ATTEMPTS; attempt += 1) {
    try {
      if (await guildSetupService.recordWelcome(guildId, message)) return true;
      // Something is already recorded. It is this message if an earlier attempt committed but its answer was lost.
      return (await guildSetupService.read(guildId)).welcome?.messageId === message.messageId;
    } catch (error) {
      console.warn(`[guild-welcome] event=record_failed guild=${guildId} attempt=${attempt} error=${formatError(error)}`);
      if (attempt < RECORD_ATTEMPTS) await new Promise((resolve) => setTimeout(resolve, RECORD_RETRY_MS * attempt));
    }
  }
  return false;
}

/**
 * Purpose: greet a server Dusk has just joined, once ever. Posts only where `/dusk` is available to that server,
 * and never for `GUILD_ID`, a turned-on server or a mirror runtime. A welcome that cannot be recorded is deleted,
 * so removing and adding Dusk again cannot show a second one.
 */
export async function handleGuildWelcomeJoin(guild: Guild): Promise<void> {
  if (!isActivePollingMode() || guild.id === String(process.env.GUILD_ID ?? "").trim() || busy.has(guild.id)) return;
  busy.add(guild.id);
  let keepBusy = false;
  try {
    // Unknown platform status must not post.
    await platformGuildAccess.refresh();
    if (!isCurrentAdditionalGuildCommandAllowed(guild.id, "dusk")) return;
    const state = await guildSetupService.read(guild.id);
    if (state.welcome || state.status !== "off") return;
    const channel = await welcomeChannel(guild);
    if (!channel) {
      console.info(`[guild-welcome] event=no_channel guild=${guild.id}`);
      return;
    }
    const message = await channel.send(welcomePayload(guild.id, "off", guild.client.user?.displayAvatarURL()));
    if (await keepRecord(guild.id, { channelId: channel.id, messageId: message.id })) {
      console.info(`[guild-welcome] event=posted guild=${guild.id}`);
      return;
    }
    await message.delete().catch((error: unknown) => {
      keepBusy = true;
      console.error(`[guild-welcome] event=unrecorded_left guild=${guild.id} error=${formatError(error)}`);
    });
  } catch (error) {
    console.warn(`[guild-welcome] event=join_failed guild=${guild.id} error=${formatError(error)}`);
  } finally {
    if (!keepBusy) busy.delete(guild.id);
  }
}

/**
 * Purpose: hold the shared clan limit when Dusk is added back to a turned-on server. One that no longer fits moves to
 * the waiting list, and its commands and welcome follow. Never writes on a mirror runtime. Never throws.
 */
export async function handleGuildRejoin(guild: Guild): Promise<void> {
  if (!isActivePollingMode()) return;
  try {
    // Unknown platform status must not move a server.
    await platformGuildAccess.refresh();
    if (!platformGuildAccess.allows(guild.id)) return;
    if ((await guildSetupService.recheckCapacity(guild.id)) !== "waitlisted") return;
    console.info(`[guild-setup] event=rejoin_waitlisted guild=${guild.id}`);
    await resyncAdditionalGuildCommands(guild);
    await refreshGuildWelcome(guild.client, guild.id);
  } catch (error) {
    console.warn(`[guild-setup] event=rejoin_check_failed guild=${guild.id} error=${formatError(error)}`);
  }
}

/** `guildCreate` fires only for servers joined while running, not for those already joined at startup. */
export function registerGuildWelcome(client: Pick<Client, "on">): void {
  client.on("guildCreate", runtimeLifecycle.intake("guildCreate", handleGuildWelcomeJoin));
  client.on("guildCreate", runtimeLifecycle.intake("guildCreate", handleGuildRejoin));
}

/**
 * Purpose: after "Turn on Dusk" (or a waiting server's promotion), edit the saved welcome to match. Does nothing
 * when there is no saved welcome or setup is unfinished. Never throws and never posts a new message.
 */
export async function refreshGuildWelcome(client: Client, guildId: string): Promise<void> {
  try {
    const { welcome, status } = await guildSetupService.read(guildId);
    if (!welcome || status === "off") return;
    const channel = await client.channels.fetch(welcome.channelId);
    if (!channel?.isTextBased() || !("messages" in channel)) return;
    await channel.messages.edit(welcome.messageId, welcomePayload(guildId, status, client.user?.displayAvatarURL()));
  } catch (error) {
    console.warn(`[guild-welcome] event=refresh_failed guild=${guildId} error=${formatError(error)}`);
  }
}

/** `What can I use now?`: a private list of the member commands this server really has. */
export async function handleGuildWelcomeHelp(interaction: ButtonInteraction): Promise<void> {
  const { guildId } = interaction;
  if (!guildId) return;
  await interaction.deferReply({ flags: MessageFlags.Ephemeral | MessageFlags.IsComponentsV2 });
  const lines: string[] = [];
  for (const [command, line] of MEMBER_COMMANDS) {
    if (await isCurrentAdditionalGuildCommandListed(guildId, command)) lines.push(line);
  }
  // Unreadable setup state leaves out what depends on it.
  const status = await guildSetupService.read(guildId).then((state) => state.status, () => null);
  const container = new ContainerBuilder().setAccentColor(ACCENT).addTextDisplayComponents(
    text(lines.length
      ? `## Ready now\n${lines.join("\n")}`
      : "## Nothing yet\nNo member commands are available in this server right now."),
  );
  const starts = guildRostersAvailable(guildId) ? "Clan reports and rosters" : "Clan reports";
  if (status === "off") {
    container.addTextDisplayComponents(text(`-# ${starts} start after an administrator finishes setup.`));
    container.addActionRowComponents(new ActionRowBuilder<ButtonBuilder>().addComponents(startButton()));
  } else if (status === "waitlisted") {
    container.addTextDisplayComponents(text(`-# ${starts} start when a place opens.`));
  }
  await interaction.editReply({ flags: MessageFlags.IsComponentsV2, components: [container], allowedMentions: { parse: [] } });
}
