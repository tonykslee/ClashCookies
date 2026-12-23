import { ChannelType, OverwriteType, PermissionFlagsBits, type Client } from "discord.js";

const UNKNOWN_MEMBER_CODE = 10007;

/** The alert certainly did not reach Discord, so it is safe to try again later. */
export class OperatorAlertNotSentError extends Error {
  constructor(readonly reason: string) {
    super(`operator_alert_not_sent:${reason}`);
    this.name = "OperatorAlertNotSentError";
  }
}

/**
 * Send to an operator-only destination or not at all. Operators are members with Manage Server, so the destination
 * must be a private text channel of the primary guild that no one else (bar this bot) can view. Anything that cannot
 * be checked is refused.
 */
export async function sendOperatorAlert(input: {
  client: Client;
  guildId: string;
  getChannelId: () => Promise<string | null>;
  content: string;
}): Promise<void> {
  const channel = await resolveOperatorChannel(input).catch((error: unknown) => {
    if (error instanceof OperatorAlertNotSentError) throw error;
    throw new OperatorAlertNotSentError("channel_unverifiable");
  });
  try {
    await channel.send({ content: input.content, allowedMentions: { parse: [] } });
  } catch (error) {
    const status = (error as { status?: unknown }).status;
    if (typeof status === "number" && status >= 400 && status < 500) throw new OperatorAlertNotSentError("send_rejected");
    throw error;
  }
}

async function resolveOperatorChannel(input: { client: Client; guildId: string; getChannelId: () => Promise<string | null> }) {
  const channelId = await input.getChannelId();
  if (!channelId) throw new OperatorAlertNotSentError("channel_not_configured");
  const channel = await input.client.channels.fetch(channelId, { force: true });
  // Announcement channels can be followed and threads have their own audience, so neither qualifies.
  if (!channel || channel.type !== ChannelType.GuildText) throw new OperatorAlertNotSentError("channel_type_not_private_text");
  if (channel.guildId !== input.guildId) throw new OperatorAlertNotSentError("channel_outside_primary_guild");

  const botId = input.client.user?.id;
  for (const role of (await channel.guild.roles.fetch()).values()) {
    if (role.tags?.botId === botId || role.permissions.has(PermissionFlagsBits.ManageGuild)) continue;
    if (channel.permissionsFor(role).has(PermissionFlagsBits.ViewChannel)) {
      throw new OperatorAlertNotSentError("role_without_manage_server_can_view");
    }
  }
  for (const overwrite of channel.permissionOverwrites.cache.values()) {
    if (overwrite.type !== OverwriteType.Member || overwrite.id === botId) continue;
    if (!overwrite.allow.has(PermissionFlagsBits.ViewChannel)) continue;
    const member = await channel.guild.members.fetch(overwrite.id).catch((error: unknown) => {
      if ((error as { code?: unknown }).code === UNKNOWN_MEMBER_CODE) return null;
      throw error;
    });
    if (member && !member.permissions.has(PermissionFlagsBits.ManageGuild)) {
      throw new OperatorAlertNotSentError("member_without_manage_server_can_view");
    }
  }
  return channel;
}
