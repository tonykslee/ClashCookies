/** Purpose: publish ticket panels idempotently, keeping one Discord message per panel. */
import { randomUUID } from "node:crypto";
import type { Prisma, TicketPanel, TicketType } from "@prisma/client";
import {
  ActionRowBuilder,
  EmbedBuilder,
  SnowflakeUtil,
  StringSelectMenuBuilder,
  StringSelectMenuOptionBuilder,
  type Guild,
  type Message,
  type TextChannel,
} from "discord.js";
import { dozzleLog } from "../../helper/dozzleLogger";
import { prisma } from "../../prisma";
import { TicketConfigService, ticketConfigService } from "./TicketConfigService";
import { isTicketOpeningEnabled } from "./ticketAvailability";
import { effectiveTranscriptRouting } from "./ticketTranscriptRouting";
import { emojiResolverService } from "../emoji/EmojiResolverService";
import { PUBLISH_EMOJI_LOOKUP_FAILED, checkTicketEmoji, createApplicationEmojiInventory, type TicketEmojiLookup, requirePanelChannel, requireRestrictedTranscriptChannel } from "./ticketDiscordChecks";
import { TICKET_LIMITS, TicketConfigError, resolveEmbedColor } from "./ticketValidation";

export const TICKET_PANEL_SELECT_PREFIX = "ticket:open:";
export const TICKET_OPENING_UNAVAILABLE_TEXT = "Ticket opening is not available yet.";
export const TICKET_OPENING_PILOT_NOTICE_TEXT = "Pilot testing only.";

const PUBLISH_CLAIM_TTL_MS = 2 * 60 * 1000;
/** How long an unconfirmed send may still arrive before its absence from history is trusted. */
const PENDING_SEND_SETTLE_MS = 5 * 60 * 1000;
const RECOVERY_PAGE_SIZE = 100;
const RECOVERY_MAX_PAGES = 20;
/** Allows for clock differences between this host and Discord's message ids. */
const RECOVERY_CLOCK_SKEW_MS = 60 * 1000;
const DISCORD_UNKNOWN_CHANNEL = 10003;
const DISCORD_UNKNOWN_MESSAGE = 10008;

export type TicketPanelDb = Pick<typeof prisma, "ticketPanel" | "ticketType" | "ticketGuildConfig">;

export type TicketPanelPublishResult = {
  outcome: "created" | "updated" | "recovered";
  channelId: string;
  messageId: string;
  /** False while ticket opening is gated off in this environment. */
  menuEnabled: boolean;
  /** Types published without their emoji because Discord can no longer use it. */
  warnings: string[];
};

/** Purpose: read a Discord REST error code from an unknown failure. */
function discordErrorCode(error: unknown): number | null {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "number" ? code : null;
}

type RejectionDetail = { path: string[]; message: string };

/** Purpose: collect the field paths Discord names in a validation refusal. */
function collectRejections(node: unknown, path: string[], out: RejectionDetail[]): void {
  if (!node || typeof node !== "object") return;
  const own = (node as { _errors?: Array<{ message?: string }> })._errors;
  if (Array.isArray(own) && own.length > 0) out.push({ path, message: own[0]?.message ?? "invalid" });
  for (const [key, value] of Object.entries(node)) if (key !== "_errors") collectRejections(value, [...path, key], out);
}

/**
 * Purpose: turn a refused panel message into advice naming the affected type or field where Discord
 * says which one it was. Anything else keeps Discord's own code and wording rather than being hidden.
 */
export function describeRejection(error: unknown, types: Array<Pick<TicketType, "key" | "label">>): string {
  const raw = (error as { rawError?: { code?: number; message?: string; errors?: unknown } } | null)?.rawError;
  const details: RejectionDetail[] = [];
  collectRejections(raw?.errors, [], details);
  const named = details.slice(0, 3).map(({ path, message }) => {
    const option = path.indexOf("options");
    const type = option >= 0 ? types[Number(path[option + 1])] : undefined;
    if (type) {
      const field = path[option + 2] ?? "option";
      const fix =
        field === "emoji"
          ? ` Fix it with \`/ticket type edit key:${type.key} emoji:none\`.`
          : ` Check that field with \`/ticket type edit key:${type.key}\`.`;
      return `ticket type \`${type.key}\` (${field}): ${message}.${fix}`;
    }
    const field = path.includes("embeds") ? `panel ${path[path.length - 1] ?? "content"}` : path.join(".") || "request";
    return `${field}: ${message}. Fix it with \`/ticket panel edit\`.`;
  });
  const code = raw?.code !== undefined ? `Discord error ${raw.code}${raw.message ? `: ${raw.message}` : ""}` : null;
  if (named.length > 0) return `Discord rejected the panel. ${named.join(" ")}${code ? ` (${code})` : ""}`;
  return `Discord rejected the panel message${code ? ` (${code})` : ""}. Check the bot's permissions and the image URL.`;
}

/**
 * Purpose: render the public panel. Opening is gated to local development until real Discord
 * acceptance and rollout approval, so elsewhere the menu is disabled and the panel says so.
 */
export function buildTicketPanelPayload(
  panel: Pick<TicketPanel, "id" | "title" | "description" | "imageUrl">,
  types: Array<Pick<TicketType, "id" | "label" | "description" | "emoji">>,
  env: NodeJS.ProcessEnv = process.env,
  defaultColor: string | null = null,
) {
  const enabled = isTicketOpeningEnabled(env);
  const embed = new EmbedBuilder()
    .setTitle(panel.title)
    .setDescription(panel.description)
    .setFooter({ text: enabled ? TICKET_OPENING_PILOT_NOTICE_TEXT : TICKET_OPENING_UNAVAILABLE_TEXT });
  if (panel.imageUrl) embed.setImage(panel.imageUrl);
  const color = resolveEmbedColor(null, defaultColor);
  if (color !== undefined) embed.setColor(color);
  const menu = new StringSelectMenuBuilder()
    .setCustomId(`${TICKET_PANEL_SELECT_PREFIX}${panel.id}`)
    .setPlaceholder(enabled ? "Choose a ticket type" : TICKET_OPENING_UNAVAILABLE_TEXT)
    .setDisabled(!enabled)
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
    private readonly emojiResolver: TicketEmojiLookup = emojiResolverService,
  ) {}

  /** Purpose: create or refresh a panel message under a short-lived publish claim. */
  async publish(guild: Guild, panelKey: string, now: Date = new Date()): Promise<TicketPanelPublishResult> {
    const settings = await this.config.getGuildConfig(guild.id);
    if (!settings) throw new TicketConfigError("Run `/ticket setup` before publishing a panel.");
    const panel = await this.config.requirePanel(guild.id, panelKey);

    const startedAtMs = Date.now();
    /** Purpose: advance from the supplied start time so claim renewals reflect real elapsed time. */
    const clock = () => new Date(now.getTime() + (Date.now() - startedAtMs));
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
      return await this.publishClaimed(guild, current, token, clock);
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
    clock: () => Date,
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
    const config = await this.db.ticketGuildConfig.findUnique({ where: { guildId: guild.id } });
    if (!config) throw new TicketConfigError("Run `/ticket setup` before publishing a panel.");
    // Every enabled type is validated against its own effective transcript destination, not only the
    // default, so a panel never offers a type whose archive could not be written safely.
    const validated = new Set<string>();
    for (const type of types) {
      const routing = effectiveTranscriptRouting(config, type);
      const key = `${routing.channelId}|${[...routing.viewerRoleIds].sort().join(",")}`;
      if (validated.has(key)) continue;
      validated.add(key);
      await requireRestrictedTranscriptChannel(guild, routing.channelId, routing.viewerRoleIds);
    }
    // A deleted custom emoji makes Discord refuse the whole panel, so that option is published
    // without it and the administrator is told which type to fix. The emoji inventory is read at most
    // once for the whole publication; if it cannot be read, nothing is sent or stored, because a
    // confirmed deletion cannot be told apart from an unread inventory.
    const warnings: string[] = [];
    const publishable: typeof types = [];
    const inventory = createApplicationEmojiInventory(guild, this.emojiResolver);
    for (const type of types) {
      if (!type.emoji) {
        publishable.push(type);
        continue;
      }
      const checked = await checkTicketEmoji(guild, type.emoji, inventory);
      if (checked.status === "usable") {
        publishable.push({ ...type, emoji: checked.token });
      } else if (checked.status === "lookup_failed") {
        throw new TicketConfigError(PUBLISH_EMOJI_LOOKUP_FAILED);
      } else {
        warnings.push(
          `Type \`${type.key}\` was published without its emoji because ${type.emoji} is no longer available. Set a new one with \`/ticket type edit key:${type.key} emoji:<emoji>\`, or clear it with \`emoji:none\`.`,
        );
        publishable.push({ ...type, emoji: null });
      }
    }
    const payload = buildTicketPanelPayload(panel, publishable, this.env, config?.defaultEmbedColor ?? null);
    const { state, recovered } = await this.reconcilePendingSend(guild, panel, token, clock);

    let existing: Message | null = null;
    if (state.messageId && state.messageChannelId === channel.id) {
      existing = await this.fetchPanelMessage(channel, state.messageId);
    } else if (state.messageId && state.messageChannelId) {
      await this.holdClaim(panel.id, token, clock);
      await this.removePreviousMessage(guild, state.messageChannelId, state.messageId);
    }

    let message: Message;
    if (existing) {
      await this.holdClaim(panel.id, token, clock);
      try {
        message = await existing.edit(payload);
      } catch (error) {
        throw this.rejectedByDiscord(guild.id, panel.id, error, publishable);
      }
    } else {
      message = await this.sendRecorded(guild.id, panel.id, channel, payload, token, clock, publishable);
    }

    await this.holdClaim(panel.id, token, clock, {
      messageId: message.id,
      messageChannelId: channel.id,
      publishedAt: clock(),
      pendingSendAt: null,
      pendingSendChannelId: null,
    });
    return {
      outcome: !existing ? "created" : recovered ? "recovered" : "updated",
      channelId: channel.id,
      messageId: message.id,
      menuEnabled: isTicketOpeningEnabled(this.env),
      warnings,
    };
  }

  /**
   * Purpose: renew this worker's claim, optionally saving fields with it, and stop if another worker
   * has taken over. Called before every Discord write and when recording its result.
   */
  private async holdClaim(
    panelId: string,
    token: string,
    clock: () => Date,
    data: Prisma.TicketPanelUpdateManyMutationInput = {},
  ): Promise<void> {
    const held = await this.db.ticketPanel.updateMany({
      where: { id: panelId, publishClaimToken: token },
      data: { publishClaimedAt: clock(), ...data },
    });
    if (held.count === 0) {
      throw new TicketConfigError(
        "Publishing took too long and another publish took over. Run `/ticket panel publish` again to confirm the panel.",
      );
    }
  }

  /** Purpose: post a new panel, first saving enough to find it if the result is never recorded. */
  private async sendRecorded(
    guildId: string,
    panelId: string,
    channel: TextChannel,
    payload: ReturnType<typeof buildTicketPanelPayload>,
    token: string,
    clock: () => Date,
    types: Array<Pick<TicketType, "key" | "label">>,
  ): Promise<Message> {
    await this.holdClaim(panelId, token, clock, { pendingSendAt: clock(), pendingSendChannelId: channel.id });
    try {
      return await channel.send(payload);
    } catch (error) {
      const status = (error as { status?: unknown } | null)?.status;
      if (typeof status === "number" && status >= 400 && status < 500) {
        // Discord refused the request, so nothing was posted and a retry is safe immediately.
        await this.holdClaim(panelId, token, clock, { pendingSendAt: null, pendingSendChannelId: null });
        throw this.rejectedByDiscord(guildId, panelId, error, types);
      }
      this.logPublishFailure(guildId, panelId, error);
      throw new TicketConfigError(
        "Discord did not confirm the panel message. Publish again in a few minutes; the bot will check whether it arrived.",
      );
    }
  }

  /** Purpose: record a Discord failure without logging message content. */
  private logPublishFailure(guildId: string, panelId: string, error: unknown): void {
    dozzleLog.warn(
      `[ticket-panel] event=publish_failed guild=${guildId} panel=${panelId} code=${discordErrorCode(error) ?? "unknown"}`,
    );
  }

  /** Purpose: explain a refused panel message to the admin. */
  private rejectedByDiscord(
    guildId: string,
    panelId: string,
    error: unknown,
    types: Array<Pick<TicketType, "key" | "label">>,
  ): TicketConfigError {
    this.logPublishFailure(guildId, panelId, error);
    return new TicketConfigError(describeRejection(error, types));
  }

  /**
   * Purpose: resolve a send that was started but never recorded. Adopts the message if it is found,
   * clears the marker if history proves it never arrived, and otherwise refuses to continue.
   */
  private async reconcilePendingSend(
    guild: Guild,
    panel: TicketPanel,
    token: string,
    clock: () => Date,
  ): Promise<{ state: TicketPanel; recovered: boolean }> {
    const { pendingSendAt, pendingSendChannelId } = panel;
    if (!pendingSendAt || !pendingSendChannelId) return { state: panel, recovered: false };

    const found = await this.findPendingMessage(guild, pendingSendChannelId, panel.id, pendingSendAt);
    if (!found && clock().getTime() - pendingSendAt.getTime() < PENDING_SEND_SETTLE_MS) {
      throw new TicketConfigError(
        "An earlier publish was not confirmed and may still arrive. Nothing was posted; try again in a few minutes.",
      );
    }
    const resolved = {
      pendingSendAt: null,
      pendingSendChannelId: null,
      ...(found ? { messageId: found.id, messageChannelId: pendingSendChannelId } : {}),
    };
    await this.holdClaim(panel.id, token, clock, resolved);
    return { state: { ...panel, ...resolved }, recovered: Boolean(found) };
  }

  /**
   * Purpose: search all history since an unrecorded send for its message. Returns null only when the
   * whole range was read or the channel no longer exists; throws if that cannot be established.
   */
  private async findPendingMessage(
    guild: Guild,
    channelId: string,
    panelId: string,
    sentAt: Date,
  ): Promise<Message | null> {
    const unchecked = new TicketConfigError(
      `Could not check <#${channelId}> for an earlier panel message. Nothing was posted; try again.`,
    );
    try {
      await guild.channels.fetch(channelId);
    } catch (error) {
      if (discordErrorCode(error) === DISCORD_UNKNOWN_CHANNEL) return null;
      throw unchecked;
    }
    // Without Read Message History, Discord returns an empty list that would look like proof of absence.
    const channel = await requirePanelChannel(guild, channelId);
    const botUserId = guild.client.user?.id;
    if (!botUserId) throw unchecked;

    let after = SnowflakeUtil.generate({ timestamp: sentAt.getTime() - RECOVERY_CLOCK_SKEW_MS }).toString();
    for (let page = 0; page < RECOVERY_MAX_PAGES; page += 1) {
      let batch;
      try {
        batch = await channel.messages.fetch({ after, limit: RECOVERY_PAGE_SIZE, cache: false });
      } catch {
        throw unchecked;
      }
      const messages = [...batch.values()];
      const match = messages.find((message) => isPanelMessage(message, botUserId, panelId));
      if (match) return match;
      if (messages.length < RECOVERY_PAGE_SIZE) return null;
      after = messages.reduce((newest, message) => (BigInt(message.id) > BigInt(newest) ? message.id : newest), after);
    }
    throw new TicketConfigError(
      `Too many messages in <#${channelId}> to confirm whether an earlier panel was posted. Nothing was posted. Delete any old panel there, then create a panel under a new key and move the ticket types to it.`,
    );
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
}

export const ticketPanelService = new TicketPanelService();
