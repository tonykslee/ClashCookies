/** Purpose: publish ticket panels idempotently, keeping one Discord message per panel. */
import { randomUUID } from "node:crypto";
import type { TicketPanel, TicketType } from "@prisma/client";
import {
  ActionRowBuilder,
  EmbedBuilder,
  StringSelectMenuBuilder,
  StringSelectMenuOptionBuilder,
  type Guild,
  type Message,
  type TextChannel,
} from "discord.js";
import { dozzleLog } from "../../helper/dozzleLogger";
import { prisma } from "../../prisma";
import { resolveRuntimeEnvironment } from "../PollingModeService";
import { TicketConfigService, ticketConfigService } from "./TicketConfigService";
import { requirePanelChannel, requireRestrictedTranscriptChannel } from "./ticketDiscordChecks";
import { TICKET_LIMITS, TicketConfigError } from "./ticketValidation";

export const TICKET_PANEL_SELECT_PREFIX = "ticket:open:";
export const TICKET_OPENING_UNAVAILABLE_TEXT = "Ticket opening is not available yet.";

const PUBLISH_CLAIM_TTL_MS = 2 * 60 * 1000;
const RECOVERY_SCAN_LIMIT = 50;
const DISCORD_UNKNOWN_CHANNEL = 10003;
const DISCORD_UNKNOWN_MESSAGE = 10008;

export type TicketPanelDb = Pick<typeof prisma, "ticketPanel" | "ticketType">;

export type TicketPanelPublishResult = {
  outcome: "created" | "updated" | "recovered";
  channelId: string;
  messageId: string;
  /** False while the menu is disabled because ticket creation is not implemented. */
  menuEnabled: boolean;
};

/** Purpose: read a Discord REST error code from an unknown failure. */
function discordErrorCode(error: unknown): number | null {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "number" ? code : null;
}

/**
 * Purpose: render the public panel. Ticket creation is not implemented, so the menu is disabled
 * everywhere except local development, and the panel says so in every environment.
 */
export function buildTicketPanelPayload(
  panel: Pick<TicketPanel, "id" | "title" | "description" | "imageUrl">,
  types: Array<Pick<TicketType, "id" | "label" | "description" | "emoji">>,
  env: NodeJS.ProcessEnv = process.env,
) {
  const embed = new EmbedBuilder()
    .setTitle(panel.title)
    .setDescription(panel.description)
    .setFooter({ text: TICKET_OPENING_UNAVAILABLE_TEXT });
  if (panel.imageUrl) embed.setImage(panel.imageUrl);
  const menu = new StringSelectMenuBuilder()
    .setCustomId(`${TICKET_PANEL_SELECT_PREFIX}${panel.id}`)
    .setPlaceholder(TICKET_OPENING_UNAVAILABLE_TEXT)
    .setDisabled(resolveRuntimeEnvironment(env) !== "dev")
    .addOptions(
      types.map((type) => {
        const option = new StringSelectMenuOptionBuilder().setLabel(type.label).setValue(type.id);
        if (type.description) option.setDescription(type.description);
        if (type.emoji) option.setEmoji(type.emoji);
        return option;
      }),
    );
  return {
    embeds: [embed],
    components: [new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(menu)],
    allowedMentions: { parse: [] },
  };
}

/** Purpose: recognize a bot-authored message that already carries this panel's menu. */
function isPanelMessage(message: Message, botUserId: string, panelId: string): boolean {
  if (message.author?.id !== botUserId) return false;
  const customId = `${TICKET_PANEL_SELECT_PREFIX}${panelId}`;
  return (message.components as unknown as Array<{ components?: Array<{ customId?: string | null }> }>).some((row) =>
    row.components?.some((component) => component.customId === customId),
  );
}

export class TicketPanelService {
  /** Purpose: initialize with injectable persistence, configuration reads and environment. */
  constructor(
    private readonly db: TicketPanelDb = prisma,
    private readonly config: Pick<TicketConfigService, "getGuildConfig" | "requirePanel"> = ticketConfigService,
    private readonly env: NodeJS.ProcessEnv = process.env,
  ) {}

  /** Purpose: create or refresh a panel message under a short-lived publish claim. */
  async publish(guild: Guild, panelKey: string, now: Date = new Date()): Promise<TicketPanelPublishResult> {
    const settings = await this.config.getGuildConfig(guild.id);
    if (!settings) throw new TicketConfigError("Run `/ticket setup` before publishing a panel.");
    await requireRestrictedTranscriptChannel(guild, settings.transcriptChannelId, settings.transcriptViewerRoleIds);
    const panel = await this.config.requirePanel(guild.id, panelKey);

    const token = randomUUID();
    const claimed = await this.db.ticketPanel.updateMany({
      where: {
        id: panel.id,
        OR: [
          { publishClaimToken: null },
          { publishClaimedAt: { lt: new Date(now.getTime() - PUBLISH_CLAIM_TTL_MS) } },
        ],
      },
      data: { publishClaimToken: token, publishClaimedAt: now },
    });
    if (claimed.count === 0) {
      throw new TicketConfigError("This panel is already being published. Try again in a moment.");
    }

    try {
      // Re-read under the claim so a publish that just finished is not posted a second time.
      const current = await this.config.requirePanel(guild.id, panel.key);
      return await this.publishClaimed(guild, current, token, now);
    } finally {
      await this.db.ticketPanel.updateMany({
        where: { id: panel.id, publishClaimToken: token },
        data: { publishClaimToken: null, publishClaimedAt: null },
      });
    }
  }

  /** Purpose: reconcile the stored message reference with Discord and persist the result. */
  private async publishClaimed(
    guild: Guild,
    panel: TicketPanel,
    token: string,
    now: Date,
  ): Promise<TicketPanelPublishResult> {
    const types = await this.db.ticketType.findMany({
      where: { guildId: guild.id, panelId: panel.id, enabled: true },
      orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
    });
    if (types.length === 0) {
      throw new TicketConfigError("Assign and enable at least one ticket type on this panel first.");
    }
    if (types.length > TICKET_LIMITS.typesPerPanel) {
      throw new TicketConfigError(`A panel supports at most ${TICKET_LIMITS.typesPerPanel} enabled ticket types.`);
    }
    const channel = await requirePanelChannel(guild, panel.channelId);
    const payload = buildTicketPanelPayload(panel, types, this.env);

    let existing: Message | null = null;
    if (panel.messageId && panel.messageChannelId === channel.id) {
      existing = await this.fetchPanelMessage(channel, panel.messageId);
    } else if (panel.messageId && panel.messageChannelId) {
      await this.removePreviousMessage(guild, panel.messageChannelId, panel.messageId);
    }

    let outcome: TicketPanelPublishResult["outcome"] = "updated";
    if (!existing) {
      // Adopt a message that was sent but never recorded, for example after a restart mid-publish.
      existing = await this.findUnrecordedMessage(guild, channel, panel.id);
      outcome = existing ? "recovered" : "created";
    }

    let message: Message;
    try {
      message = existing ? await existing.edit(payload) : await channel.send(payload);
    } catch (error) {
      dozzleLog.warn(
        `[ticket-panel] event=publish_failed guild=${guild.id} panel=${panel.id} code=${discordErrorCode(error) ?? "unknown"}`,
      );
      throw new TicketConfigError(
        "Discord rejected the panel message. Check the bot's permissions, the configured emojis and the image URL.",
      );
    }

    await this.db.ticketPanel.updateMany({
      where: { id: panel.id, publishClaimToken: token },
      data: { messageId: message.id, messageChannelId: channel.id, publishedAt: now },
    });
    return {
      outcome,
      channelId: channel.id,
      messageId: message.id,
      menuEnabled: resolveRuntimeEnvironment(this.env) === "dev",
    };
  }

  /** Purpose: fetch the recorded panel message, returning null only when Discord says it is gone. */
  private async fetchPanelMessage(channel: TextChannel, messageId: string): Promise<Message | null> {
    try {
      return await channel.messages.fetch({ message: messageId, force: true });
    } catch (error) {
      if (discordErrorCode(error) === DISCORD_UNKNOWN_MESSAGE) return null;
      throw new TicketConfigError("Could not check the existing panel message. Nothing was posted; try again.");
    }
  }

  /** Purpose: delete the old panel after its destination channel changed, so only one stays live. */
  private async removePreviousMessage(guild: Guild, channelId: string, messageId: string): Promise<void> {
    try {
      const channel = await guild.channels.fetch(channelId);
      if (!channel?.isTextBased()) return;
      await channel.messages.delete(messageId);
    } catch (error) {
      const code = discordErrorCode(error);
      if (code === DISCORD_UNKNOWN_CHANNEL || code === DISCORD_UNKNOWN_MESSAGE) return;
      throw new TicketConfigError(
        `Could not remove the previous panel message in <#${channelId}>. Delete it, then publish again.`,
      );
    }
  }

  /** Purpose: search recent history for this panel's message before posting another. */
  private async findUnrecordedMessage(guild: Guild, channel: TextChannel, panelId: string): Promise<Message | null> {
    const botUserId = guild.client.user?.id;
    if (!botUserId) return null;
    let recent;
    try {
      recent = await channel.messages.fetch({ limit: RECOVERY_SCAN_LIMIT });
    } catch {
      throw new TicketConfigError("Could not check the panel channel for an existing panel. Nothing was posted; try again.");
    }
    return [...recent.values()].find((message) => isPanelMessage(message, botUserId, panelId)) ?? null;
  }
}

export const ticketPanelService = new TicketPanelService();
