/**
 * Purpose: record every recognized `!` command attempt to the configured `/bot-logs type:prefix-commands`
 * destination, with a structured runtime log line as the always-available fallback. It never throws and
 * never retries, so an audit failure cannot repeat or undo a user-facing effect.
 */
import type { Guild } from "discord.js";
import { dozzleLog } from "../../helper/dozzleLogger";
import { BotLogChannelService } from "../BotLogChannelService";
import { describeTicketError } from "../tickets/ticketErrorLog";
import type { PrefixAuditEvent } from "./prefixTypes";

const OUTCOME_ICON: Record<PrefixAuditEvent["outcome"], string> = {
  success: "✅",
  denied: "⛔",
  failure: "❌",
  partial: "⚠️",
};

/**
 * Purpose: one safe line: ids and codes only, never message content, links or ticket details. Inside a
 * ticket the destination may be a public channel, so the ticket's channel and the exact trigger (which can
 * name the clan an applicant is being welcomed into) are left out; the runtime log keeps them.
 */
export function formatPrefixAuditLine(event: PrefixAuditEvent, at: Date): string {
  const when = `<t:${Math.floor(at.getTime() / 1000)}:f>`;
  const result = `${event.outcome}: \`${event.reason}\``;
  if (event.ticketContext) {
    return `${OUTCOME_ICON[event.outcome]} ticket \`!${event.family}\` command by <@${event.actorId}> · ${result} · ${when}`;
  }
  return `${OUTCOME_ICON[event.outcome]} \`${event.trigger}\` (${event.family}) by <@${event.actorId}> in <#${event.channelId}> · ${result} · ${when}`;
}

export class PrefixAuditService {
  constructor(
    private readonly botLogs: Pick<BotLogChannelService, "getChannelIdForType"> = new BotLogChannelService(),
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** Purpose: log one event; every failure is contained. */
  async record(guild: Guild, event: PrefixAuditEvent): Promise<void> {
    dozzleLog.info(
      `[prefix] event=command guild=${event.guildId} channel=${event.channelId} actor=${event.actorId} family=${event.family} trigger=${event.trigger} outcome=${event.outcome} reason=${event.reason}`,
    );
    try {
      const channelId = await this.botLogs.getChannelIdForType(guild.id, "prefix-commands");
      if (!channelId) return;
      const channel = guild.channels.cache?.get(channelId) ?? (await guild.channels.fetch(channelId));
      if (!channel || !channel.isTextBased() || !("send" in channel)) {
        dozzleLog.warn(`[prefix] event=audit_unavailable guild=${guild.id} reason=channel_unusable`);
        return;
      }
      await channel.send({ content: formatPrefixAuditLine(event, this.now()), allowedMentions: { parse: [] } });
    } catch (error) {
      dozzleLog.warn(`[prefix] event=audit_failed guild=${guild.id} ${describeTicketError(error)}`);
    }
  }
}

export const prefixAuditService = new PrefixAuditService();
