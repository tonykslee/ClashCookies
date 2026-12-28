import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonInteraction,
  ButtonStyle,
  EmbedBuilder,
} from "discord.js";
import { createHash } from "node:crypto";
import type { LayoutRecord } from "@prisma/client";
import { LayoutAlertMode } from "@prisma/client";
import { formatError } from "../helper/formatError";
import { dozzleLog } from "../helper/dozzleLogger";
import { parseClashLayoutLink } from "./ClashLayoutLinkService";
import {
  deriveLayoutFreshnessTimestamp,
  LayoutService,
  layoutService,
} from "./LayoutService";
import {
  formatLayoutAlertPolicyLine,
  LayoutAlertConfigService,
  layoutAlertConfigService,
} from "./LayoutAlertConfigService";
import { BotLogChannelService, botLogChannelService } from "./BotLogChannelService";
import { deriveLayoutCountdown } from "./LayoutCountdown";
import { buildLayoutOpenUrl } from "./LayoutOpenLink";

const LAYOUT_POST_PREFIX = "layout";
const LAYOUT_POST_CUSTOM_ID_MAX_LENGTH = 100;
const DEFAULT_AUTO_COLLAPSE_DELAY_MS = 2 * 60 * 1000;

export const LAYOUT_POST_AUTO_COLLAPSE_DELAY_MS = DEFAULT_AUTO_COLLAPSE_DELAY_MS;

export type LayoutPostButtonAction = "link" | "confirm" | "close" | "info";

export type LayoutPostRenderMode = "collapsed" | "link" | "info";

export type LayoutPostPayload = {
  content?: string;
  embeds?: EmbedBuilder[];
  components: ActionRowBuilder<ButtonBuilder>[];
  attachments?: [];
  allowedMentions: { parse: []; repliedUser: false };
};

export type LayoutPostImageSource = {
  attachmentName?: string | null;
  attachmentUrl?: string | null;
};

export type LayoutPostImageSourceKind =
  | "attachment_collection"
  | "embedded_attachment"
  | "embedded_discord_attachment"
  | "embedded_url"
  | "none"
  | "metadata_unavailable";

export type LayoutPostImageSourceResolution = {
  source: LayoutPostImageSource;
  kind: LayoutPostImageSourceKind;
};

export type LayoutPostImageSourceResolutionContext = {
  /** The canonical message channel used to verify Discord attachment CDN URLs. */
  canonicalChannelId?: string | null;
};

type LayoutPostImageMessageLike = {
  attachments?: {
    first?: () => {
      name?: string | null;
      url?: string | null;
      contentType?: string | null;
      size?: number | null;
    } | undefined;
  };
  embeds?: Array<{
    image?: { url?: string | null } | null;
  } | null>;
};

export type LayoutPostServiceOptions = {
  layoutService?: Pick<
    LayoutService,
    "findById" | "confirmSuccessfulOpening"
  >;
  autoCollapseDelayMs?: number;
  alertConfigService?: Pick<LayoutAlertConfigService, "getPolicy">;
  botLogChannelService?: Pick<BotLogChannelService, "getChannelIdForType">;
};

export type ParsedLayoutPostCustomId = {
  action: LayoutPostButtonAction;
  layoutId: string;
  /** Missing/null identifies a legacy confirmation control that predates episode tokens. */
  versionToken?: string | null;
};

const LAYOUT_POST_VERSION_TOKEN_LENGTH = 16;

/** Purpose: derive a deterministic, restart-safe token for the exact link episode rendered to a user. */
export function buildLayoutPostVersionToken(
  layoutLink: string,
  submittedAt: Date | null | undefined,
): string {
  const submittedAtIso = submittedAt?.toISOString() ?? null;
  return createHash("sha256")
    .update(JSON.stringify([String(layoutLink ?? "").trim(), submittedAtIso]))
    .digest("hex")
    .slice(0, LAYOUT_POST_VERSION_TOKEN_LENGTH);
}

/** Purpose: build one restart-safe persistent layout button custom ID. */
export function buildLayoutPostCustomId(
  action: LayoutPostButtonAction,
  layoutId: string,
  versionToken?: string,
): string {
  if (!isLayoutPostButtonAction(action)) {
    throw new Error(`Unsupported layout post action: ${action}`);
  }

  const normalizedLayoutId = String(layoutId ?? "").trim();
  if (!/^[A-Za-z0-9_-]+$/.test(normalizedLayoutId)) {
    throw new Error("Layout post custom IDs require a safe layout record ID.");
  }

  const normalizedVersionToken = versionToken?.trim() ?? "";
  if (normalizedVersionToken && action !== "confirm") {
    throw new Error("Layout post version tokens are only valid for confirmations.");
  }
  if (normalizedVersionToken && !isLayoutPostVersionToken(normalizedVersionToken)) {
    throw new Error("Layout post confirmation version token is invalid.");
  }

  const customId = normalizedVersionToken
    ? `${LAYOUT_POST_PREFIX}:${action}:${normalizedLayoutId}:${normalizedVersionToken}`
    : `${LAYOUT_POST_PREFIX}:${action}:${normalizedLayoutId}`;
  if (customId.length > LAYOUT_POST_CUSTOM_ID_MAX_LENGTH) {
    throw new Error("Layout post custom ID exceeds Discord's length limit.");
  }
  return customId;
}

/** Purpose: parse a layout post custom ID without trusting its action or record ID. */
export function parseLayoutPostCustomId(
  customId: string,
): ParsedLayoutPostCustomId | null {
  const parts = String(customId ?? "").split(":");
  if ((parts.length !== 3 && parts.length !== 4) || parts[0] !== LAYOUT_POST_PREFIX) return null;

  const action = parts[1] as LayoutPostButtonAction;
  const layoutId = parts[2] ?? "";
  if (!isLayoutPostButtonAction(action) || !/^[A-Za-z0-9_-]+$/.test(layoutId)) {
    return null;
  }
  const versionToken = parts.length === 4 ? parts[3] ?? "" : null;
  if (parts.length === 4 && (action !== "confirm" || !versionToken || !isLayoutPostVersionToken(versionToken))) {
    return null;
  }
  return parts.length === 4
    ? { action, layoutId, versionToken }
    : { action, layoutId };
}

/** Purpose: route persistent layout IDs while safely ignoring obsolete paginator IDs from the removed legacy command. */
export function isLayoutPostCustomId(customId: string): boolean {
  const normalized = String(customId ?? "");
  if (parseLayoutPostCustomId(normalized)) return true;

  const parts = normalized.split(":");
  if (
    parts.length === 3 &&
    parts[0] === LAYOUT_POST_PREFIX &&
    (parts[2] === "prev" || parts[2] === "next")
  ) {
    return false;
  }
  return normalized.startsWith(`${LAYOUT_POST_PREFIX}:`);
}

/** Purpose: identify a fully valid layout post button custom ID for focused routing/tests. */
export function isLayoutPostButtonCustomId(customId: string): boolean {
  return parseLayoutPostCustomId(customId) !== null;
}

/** Purpose: render one edit-safe presentation of the canonical public layout post. */
export function buildLayoutPostPayload(
  record: LayoutRecord,
  mode: LayoutPostRenderMode = "collapsed",
  imageSource: LayoutPostImageSource = {},
  alertLine?: string,
): LayoutPostPayload {
  const embed = new EmbedBuilder();
  const title = record.title?.trim();
  const imageUrl = resolveImageUrl(record, imageSource);
  const openUrl = buildLayoutOpenUrl(record);
  const tracked = openUrl !== record.layoutLink;
  const versionToken = mode === "link" && !tracked
    ? buildLayoutPostVersionToken(record.layoutLink, record.submittedAt)
    : undefined;

  if (title) embed.setTitle(title);
  if (imageUrl) embed.setImage(imageUrl);

  if (mode === "link") {
    embed.setDescription(
      tracked
        ? `[Open Layout](<${openUrl}>)\n\nOpening it restarts this layout's estimated 28-day countdown.`
        : `[Open Layout](<${openUrl}>)\n\nDid the layout open successfully in Clash of Clans?`,
    );
  } else if (mode === "info") {
    embed.setDescription(buildLayoutInfoDescription(record, alertLine));
  }

  const hasVisibleEmbedContent = Boolean(title || imageUrl || mode !== "collapsed");
  return {
    embeds: hasVisibleEmbedContent ? [embed] : [],
    components: [buildLayoutPostButtonRow(record.id, mode, versionToken, tracked)],
    allowedMentions: { parse: [], repliedUser: false },
  };
}

/** Purpose: turn a superseded canonical message into a link-only redirect with no active controls. */
export function buildLayoutPostRedirectPayload(jumpUrl: string): LayoutPostPayload {
  return {
    content: `This canonical layout moved to [the new post](${jumpUrl}).`,
    embeds: [],
    components: [],
    attachments: [],
    allowedMentions: { parse: [], repliedUser: false },
  };
}

/** Purpose: build the public Info description without exposing the layout URL. */
export function buildLayoutInfoDescription(record: LayoutRecord, alertLine?: string): string {
  const parsed = tryParseLayoutLink(record.layoutLink);
  const lines: string[] = [];

  if (parsed) {
    lines.push(`TH${parsed.townHall} • ${parsed.layoutKind}`);
  }
  if (record.description?.trim()) {
    lines.push(`Description\n${record.description.trim()}`);
  }
  if (record.postedByDiscordUserId?.trim()) {
    lines.push(`Posted by: <@${record.postedByDiscordUserId.trim()}>`);
  }
  if (record.submittedAt) {
    lines.push(`Submitted: ${formatRelativeDiscordTimestamp(record.submittedAt)}`);
  }
  if (record.lastConfirmedAt) {
    lines.push(
      `Last confirmed active: ${formatRelativeDiscordTimestamp(record.lastConfirmedAt)}`,
    );
  } else if (!deriveLayoutFreshnessTimestamp(record)) {
    lines.push("Freshness: unknown/not yet established");
  }
  if (record.lastConfirmedByDiscordUserId?.trim()) {
    lines.push(`Confirmed by: <@${record.lastConfirmedByDiscordUserId.trim()}>`);
  }
  if (record.lastOpenedAt) {
    lines.push(`Last opened: ${formatRelativeDiscordTimestamp(record.lastOpenedAt)}`);
  }
  const countdown = deriveLayoutCountdown(record);
  if (countdown) {
    lines.push(`Estimated expiration: <t:${Math.floor(countdown.expiresAt.getTime() / 1000)}:D> (estimate)`);
  }
  if (alertLine) lines.push(alertLine);

  return lines.join("\n\n") || "No additional layout information is available.";
}

/** Purpose: format persisted lifecycle timestamps using Discord's relative timestamp rendering. */
export function formatRelativeDiscordTimestamp(value: Date): string {
  return `<t:${Math.floor(value.getTime() / 1000)}:R>`;
}

/** Purpose: coordinate scoped layout interactions and best-effort in-memory auto-collapse timers. */
export class LayoutPostService {
  private readonly layoutService: Pick<
    LayoutService,
    "findById" | "confirmSuccessfulOpening"
  >;
  private readonly autoCollapseDelayMs: number;
  private readonly alertConfigService?: Pick<LayoutAlertConfigService, "getPolicy">;
  private readonly botLogChannelService?: Pick<BotLogChannelService, "getChannelIdForType">;
  private readonly autoCollapseTimers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(options: LayoutPostServiceOptions = {}) {
    this.layoutService = options.layoutService ?? layoutService;
    this.autoCollapseDelayMs = options.autoCollapseDelayMs ?? DEFAULT_AUTO_COLLAPSE_DELAY_MS;
    this.alertConfigService = options.alertConfigService;
    this.botLogChannelService = options.botLogChannelService;
  }

  /** Purpose: handle one persistent layout button after loading and validating canonical post scope. */
  async handleButtonInteraction(interaction: ButtonInteraction): Promise<void> {
    const parsed = parseLayoutPostCustomId(interaction.customId);
    if (!parsed) {
      await replyLayoutPostError(interaction, "This layout action is no longer valid.");
      return;
    }

    try {
      const record = await this.layoutService.findById(parsed.layoutId);
      if (!record || !this.matchesCanonicalPostScope(interaction, record)) {
        this.logScopeMismatch(interaction, parsed.layoutId);
        await replyLayoutPostError(
          interaction,
          "This layout action no longer applies to this post.",
        );
        return;
      }

      if (parsed.action === "confirm") {
        const currentVersionToken = buildLayoutPostVersionToken(record.layoutLink, record.submittedAt);
        if (!parsed.versionToken) {
          this.logConfirmationRejection(interaction, record.id, "legacy_control");
          await replyLayoutPostError(
            interaction,
            "This confirmation control is from an older layout link and can no longer confirm it.",
          );
          return;
        }
        if (parsed.versionToken !== currentVersionToken) {
          this.logConfirmationRejection(interaction, record.id, "stale_link_version");
          await replyLayoutPostError(
            interaction,
            "This confirmation belongs to an older layout link and was not applied.",
          );
          return;
        }
      }

      const imageSource = getCurrentMessageImageSource(interaction, record);
      if (parsed.action === "info") {
        const alertPolicy = this.alertConfigService
          ? await this.alertConfigService.getPolicy(record.id)
          : null;
        const defaultChannelId =
          alertPolicy &&
          (alertPolicy.mode === LayoutAlertMode.DEFAULT_CHANNEL ||
            alertPolicy.mode === LayoutAlertMode.BOTH) &&
          this.botLogChannelService &&
          record.discordGuildId
            ? await this.botLogChannelService.getChannelIdForType(
                record.discordGuildId,
                "layout-alerts",
              )
            : null;
        await interaction.update(
          buildLayoutPostPayload(
            record,
            "info",
            imageSource,
            formatLayoutAlertPolicyLine(alertPolicy, defaultChannelId) ?? undefined,
          ),
        );
        this.scheduleAutoCollapse(interaction, record.id, imageSource);
        return;
      }

      if (parsed.action === "link") {
        await interaction.update(
          buildLayoutPostPayload(record, "link", imageSource),
        );
        this.scheduleAutoCollapse(interaction, record.id, imageSource);
        return;
      }

      this.clearAutoCollapse(interaction.message.id);
      if (parsed.action === "close") {
        await interaction.update(
          buildLayoutPostPayload(record, "collapsed", imageSource),
        );
        return;
      }

      const confirmedRecord = await this.layoutService.confirmSuccessfulOpening({
        id: record.id,
        discordUserId: interaction.user.id,
        expectedLayoutLink: record.layoutLink,
        expectedSubmittedAt: record.submittedAt,
      });
      await interaction.update(
        buildLayoutPostPayload(confirmedRecord, "collapsed", imageSource),
      );
      dozzleLog.info(
        `[layout-post] event=confirmation_succeeded layout_id=${record.id} guild_id=${interaction.guildId} channel_id=${interaction.channelId} message_id=${interaction.message.id} user_id=${interaction.user.id}`,
      );
    } catch (error) {
      dozzleLog.error(
        `[layout-post] event=interaction_failed layout_id=${parsed.layoutId} action=${parsed.action} guild_id=${interaction.guildId ?? "DM"} message_id=${interaction.message.id} error=${formatError(error)}`,
      );
      await replyLayoutPostError(
        interaction,
        "Failed to update this layout post. Please try again shortly.",
      );
    }
  }

  /** Purpose: cancel any pending presentation-only collapse for a canonical message. */
  clearAutoCollapse(messageId: string): void {
    const timer = this.autoCollapseTimers.get(messageId);
    if (!timer) return;
    clearTimeout(timer);
    this.autoCollapseTimers.delete(messageId);
  }

  /** Purpose: schedule one replaceable best-effort collapse without persisting presentation state. */
  private scheduleAutoCollapse(
    interaction: ButtonInteraction,
    layoutId: string,
    imageSource: LayoutPostImageSource,
  ): void {
    this.clearAutoCollapse(interaction.message.id);

    let timer: ReturnType<typeof setTimeout>;
    timer = setTimeout(async () => {
      if (this.autoCollapseTimers.get(interaction.message.id) !== timer) return;
      this.autoCollapseTimers.delete(interaction.message.id);

      try {
        const record = await this.layoutService.findById(layoutId);
        if (!record || !this.matchesCanonicalPostScope(interaction, record)) return;
        await interaction.message.edit(
          buildLayoutPostPayload(record, "collapsed", imageSource),
        );
      } catch (error) {
        dozzleLog.error(
          `[layout-post] event=auto_collapse_failed layout_id=${layoutId} message_id=${interaction.message.id} error=${formatError(error)}`,
        );
      }
    }, this.autoCollapseDelayMs);

    this.autoCollapseTimers.set(interaction.message.id, timer);
    const unref = (timer as unknown as { unref?: () => void }).unref;
    unref?.call(timer);
  }

  /** Purpose: enforce the persisted guild/channel/message provenance boundary for every public interaction. */
  private matchesCanonicalPostScope(
    interaction: ButtonInteraction,
    record: LayoutRecord,
  ): boolean {
    return Boolean(
      interaction.guildId &&
        interaction.channelId &&
        record.discordGuildId === interaction.guildId &&
        record.discordChannelId === interaction.channelId &&
        record.discordMessageId === interaction.message.id,
    );
  }

  /** Purpose: log rejected forged, stale, or moved layout buttons without logging the raw layout link. */
  private logScopeMismatch(interaction: ButtonInteraction, layoutId: string): void {
    dozzleLog.warn(
      `[layout-post] event=scope_rejected layout_id=${layoutId} interaction_guild_id=${interaction.guildId ?? "DM"} interaction_channel_id=${interaction.channelId ?? "unknown"} interaction_message_id=${interaction.message.id}`,
    );
  }

  /** Purpose: make stale and legacy confirmation rejection observable without logging the layout URL. */
  private logConfirmationRejection(
    interaction: ButtonInteraction,
    layoutId: string,
    reason: "legacy_control" | "stale_link_version",
  ): void {
    dozzleLog.warn(
      `[layout-post] event=confirmation_rejected layout_id=${layoutId} reason=${reason} interaction_guild_id=${interaction.guildId ?? "DM"} interaction_channel_id=${interaction.channelId ?? "unknown"} interaction_message_id=${interaction.message.id} user_id=${interaction.user.id}`,
    );
  }
}

/** Purpose: route the centralized persistent button dispatcher to the shared layout post service. */
export async function handleLayoutButtonInteraction(
  interaction: ButtonInteraction,
  service: LayoutPostService = layoutPostService,
): Promise<void> {
  await service.handleButtonInteraction(interaction);
}

/** Purpose: build the button row for one canonical layout post presentation. */
function buildLayoutPostButtonRow(
  layoutId: string,
  mode: LayoutPostRenderMode,
  versionToken?: string,
  tracked = false,
): ActionRowBuilder<ButtonBuilder> {
  const buttons = mode === "collapsed"
    ? [
        new ButtonBuilder()
          .setCustomId(buildLayoutPostCustomId("link", layoutId))
          .setLabel("Layout Link")
          .setStyle(ButtonStyle.Primary),
        new ButtonBuilder()
          .setCustomId(buildLayoutPostCustomId("info", layoutId))
          .setLabel("Info")
          .setStyle(ButtonStyle.Secondary),
      ]
    : mode === "link"
      ? [
          // The tracked redirect records the open itself, so there is nothing left to confirm.
          ...(tracked
            ? []
            : [
                new ButtonBuilder()
                  .setCustomId(buildLayoutPostCustomId("confirm", layoutId, versionToken))
                  .setLabel("Yes, It Opened")
                  .setStyle(ButtonStyle.Success),
              ]),
          new ButtonBuilder()
            .setCustomId(buildLayoutPostCustomId("close", layoutId))
            .setLabel("Close")
            .setStyle(ButtonStyle.Secondary),
          new ButtonBuilder()
            .setCustomId(buildLayoutPostCustomId("info", layoutId))
            .setLabel("Info")
            .setStyle(ButtonStyle.Secondary),
        ]
      : [
          new ButtonBuilder()
            .setCustomId(buildLayoutPostCustomId("link", layoutId))
            .setLabel("Layout Link")
            .setStyle(ButtonStyle.Primary),
          new ButtonBuilder()
            .setCustomId(buildLayoutPostCustomId("close", layoutId))
            .setLabel("Close")
            .setStyle(ButtonStyle.Secondary),
        ];

  return new ActionRowBuilder<ButtonBuilder>().addComponents(buttons);
}

/** Purpose: keep the action union centralized for custom-ID construction and parsing. */
function isLayoutPostButtonAction(value: string): value is LayoutPostButtonAction {
  return value === "link" || value === "confirm" || value === "close" || value === "info";
}

/** Purpose: validate the bounded hash token carried by a version-aware confirmation custom ID. */
function isLayoutPostVersionToken(value: string): boolean {
  return new RegExp(`^[a-f0-9]{${LAYOUT_POST_VERSION_TOKEN_LENGTH}}$`).test(value);
}

/** Purpose: choose the persisted external image or a same-message attachment reference without re-uploading. */
function resolveImageUrl(
  record: LayoutRecord,
  imageSource: LayoutPostImageSource,
): string | null {
  const persistedImageUrl = record.imageUrl?.trim();
  if (persistedImageUrl) return persistedImageUrl;
  const attachmentName = imageSource.attachmentName?.trim();
  if (attachmentName) return `attachment://${attachmentName}`;
  const attachmentUrl = imageSource.attachmentUrl?.trim();
  if (attachmentUrl) return attachmentUrl;
  return null;
}

/** Purpose: extract the current canonical message attachment so button edits preserve it. */
function getCurrentMessageImageSource(
  interaction: ButtonInteraction,
  record: LayoutRecord,
): LayoutPostImageSource {
  const resolution = resolveLayoutPostImageSource(interaction.message, {
    canonicalChannelId: record.discordChannelId,
  });
  logImageSourceResolution(resolution, interaction.message.id, "interaction");
  return resolution.source;
}

/** Purpose: recover only image metadata needed to rebuild a presentation without copying stale embeds. */
export function resolveLayoutPostImageSource(
  message: LayoutPostImageMessageLike,
  context: LayoutPostImageSourceResolutionContext = {},
): LayoutPostImageSourceResolution {
  const attachment = message.attachments?.first?.();
  if (attachment?.name?.trim() || attachment?.url?.trim()) {
    return {
      source: {
        attachmentName: attachment.name ?? null,
        attachmentUrl: attachment.url ?? null,
      },
      kind: "attachment_collection",
    };
  }

  const embeddedImageUrl = message.embeds?.find((embed) => embed?.image?.url)?.image?.url?.trim();
  if (!embeddedImageUrl) {
    return {
      source: { attachmentName: null, attachmentUrl: null },
      kind: message.embeds?.some((embed) => embed?.image) ? "metadata_unavailable" : "none",
    };
  }

  if (embeddedImageUrl.toLowerCase().startsWith("attachment://")) {
    const attachmentName = decodeAttachmentName(embeddedImageUrl.slice("attachment://".length));
    if (attachmentName) {
      return {
        source: { attachmentName, attachmentUrl: null },
        kind: "embedded_attachment",
      };
    }
    return {
      source: { attachmentName: null, attachmentUrl: null },
      kind: "metadata_unavailable",
    };
  }

  if (/^https?:\/\//i.test(embeddedImageUrl)) {
    const attachmentName = resolveCanonicalDiscordAttachmentName(
      embeddedImageUrl,
      context.canonicalChannelId,
    );
    if (attachmentName) {
      return {
        // Keep the CDN URL available for relocation/download paths, but rebuild
        // interaction embeds from the native attachment reference.
        source: { attachmentName, attachmentUrl: embeddedImageUrl },
        kind: "embedded_discord_attachment",
      };
    }
    return {
      // This is presentation-only metadata. It is never persisted as LayoutRecord.imageUrl.
      source: { attachmentName: null, attachmentUrl: embeddedImageUrl },
      kind: "embedded_url",
    };
  }

  return {
    source: { attachmentName: null, attachmentUrl: null },
    kind: "metadata_unavailable",
  };
}

function resolveCanonicalDiscordAttachmentName(
  imageUrl: string,
  canonicalChannelId: string | null | undefined,
): string | null {
  const expectedChannelId = canonicalChannelId?.trim();
  if (!expectedChannelId) return null;

  try {
    const parsed = new URL(imageUrl);
    if (
      parsed.protocol !== "https:" ||
      (parsed.hostname !== "cdn.discordapp.com" && parsed.hostname !== "media.discordapp.net")
    ) {
      return null;
    }

    const segments = parsed.pathname.split("/").filter(Boolean);
    if (segments.length !== 4 || segments[0] !== "attachments") return null;
    if (segments[1] !== expectedChannelId || !/^\d+$/.test(segments[2] ?? "")) return null;

    const filename = decodeAttachmentName(segments[3] ?? "");
    if (!isSafeAttachmentFilename(filename)) return null;
    return filename;
  } catch {
    return null;
  }
}

function isSafeAttachmentFilename(value: string | null): value is string {
  if (!value || value.includes("/") || value.includes("\\")) return false;
  return [...value].every((character) => {
    const code = character.charCodeAt(0);
    return code >= 32 && code !== 127;
  });
}

function decodeAttachmentName(value: string): string | null {
  const normalized = value.trim();
  if (!normalized) return null;
  try {
    return decodeURIComponent(normalized) || null;
  } catch {
    return normalized;
  }
}

function logImageSourceResolution(
  resolution: LayoutPostImageSourceResolution,
  messageId: string,
  phase: "interaction" | "publication",
): void {
  if (
    resolution.kind === "embedded_attachment" ||
    resolution.kind === "embedded_discord_attachment" ||
    resolution.kind === "embedded_url"
  ) {
    dozzleLog.debug(
      `[layout-post] event=image_source_fallback phase=${phase} source=${resolution.kind} message_id=${messageId}`,
    );
  } else if (resolution.kind === "metadata_unavailable") {
    dozzleLog.warn(
      `[layout-post] event=image_source_unresolved phase=${phase} reason=metadata_unavailable message_id=${messageId}`,
    );
  }
}

/** Purpose: parse layout metadata for Info while tolerating legacy malformed links without exposing them. */
function tryParseLayoutLink(layoutLink: string): ReturnType<typeof parseClashLayoutLink> | null {
  try {
    return parseClashLayoutLink(layoutLink);
  } catch {
    return null;
  }
}

/** Purpose: respond safely to invalid, stale, or failed persistent layout interactions. */
async function replyLayoutPostError(
  interaction: ButtonInteraction,
  content: string,
): Promise<void> {
  if (interaction.replied || interaction.deferred) return;
  await interaction.reply({
    ephemeral: true,
    content,
    allowedMentions: { parse: [], repliedUser: false },
  });
}

export const layoutPostService = new LayoutPostService({
  alertConfigService: layoutAlertConfigService,
  botLogChannelService,
});
