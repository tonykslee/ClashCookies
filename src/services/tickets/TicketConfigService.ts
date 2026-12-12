/** Purpose: sole writer of guild-scoped ticket configuration. */
import { effectiveTranscriptRouting } from "./ticketTranscriptRouting";
import { Prisma, type TicketGuildConfig, type TicketPanel, type TicketType } from "@prisma/client";
import type { Guild } from "discord.js";
import { prisma } from "../../prisma";
import { emojiResolverService } from "../emoji/EmojiResolverService";
import {
  requirePanelChannel,
  requireRestrictedTranscriptChannel,
  requireTicketTypeTargets,
  resolveTicketEmoji,
  type TicketEmojiLookup,
} from "./ticketDiscordChecks";
import {
  TICKET_LIMITS,
  TicketConfigError,
  validateEmbedColor,
  normalizeTicketKey,
  optionalText,
  requireText,
  validateImageUrl,
  validateNameTemplate,
  validateOpeningBody,
  validateOpeningTitle,
  validateSortOrder,
} from "./ticketValidation";

export type TicketConfigDb = Pick<typeof prisma, "ticketGuildConfig" | "ticketPanel" | "ticketType" | "ticketEmbed" | "ticket" | "$transaction">;

export type TicketTypeWithPanel = TicketType & { panel: TicketPanel | null };

/** Fields left `undefined` are unchanged; `null` clears an optional field. */
export type TicketTypePatch = {
  label?: string;
  description?: string | null;
  emoji?: string | null;
  sortOrder?: number;
  panelKey?: string | null;
  categoryId?: string;
  nameTemplate?: string;
  staffRoleIds?: string[];
  mentionRoleIds?: string[];
  mentionOpener?: boolean;
  mentionHere?: boolean;
  claimEnabled?: boolean;
  recruitmentEnabled?: boolean;
  openingImageUrl?: string | null;
  /** Per-type transcript channel; null clears the override so the guild default applies. */
  transcriptChannelId?: string | null;
  /** Per-type transcript staff roles; null or empty clears the override. */
  transcriptViewerRoleIds?: string[] | null;
};

/** Purpose: detect a unique-constraint violation without depending on error class identity. */
function isUniqueViolation(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === "P2002";
}

export class TicketConfigService {
  /** Purpose: initialize with an injectable database client. */
  constructor(
    private readonly db: TicketConfigDb = prisma,
    private readonly emojiResolver: TicketEmojiLookup = emojiResolverService,
  ) {}

  /** Purpose: read one guild's ticket settings. */
  async getGuildConfig(guildId: string): Promise<TicketGuildConfig | null> {
    return this.db.ticketGuildConfig.findUnique({ where: { guildId } });
  }

  /** Purpose: store the restricted transcript destination and optional starting ticket number. */
  async saveGuildSetup(
    guild: Guild,
    input: { transcriptChannelId: string; viewerRoleIds: string[]; startingNumber?: number | null },
  ): Promise<TicketGuildConfig> {
    await requireRestrictedTranscriptChannel(guild, input.transcriptChannelId, input.viewerRoleIds);
    const startingNumber = input.startingNumber ?? null;
    if (startingNumber !== null) {
      if (!Number.isInteger(startingNumber) || startingNumber < 1 || startingNumber > TICKET_LIMITS.startingNumber) {
        throw new TicketConfigError(`Starting number must be from 1 to ${TICKET_LIMITS.startingNumber}.`);
      }
      const latest = await this.db.ticket.findFirst({
        where: { guildId: guild.id },
        orderBy: { number: "desc" },
        select: { number: true },
      });
      if (latest && startingNumber <= latest.number) {
        throw new TicketConfigError(`Starting number must be higher than existing ticket ${latest.number}.`);
      }
    }
    const destination = {
      transcriptChannelId: input.transcriptChannelId,
      transcriptViewerRoleIds: input.viewerRoleIds,
      ...(startingNumber !== null ? { nextNumber: startingNumber } : {}),
    };
    return this.db.ticketGuildConfig.upsert({
      where: { guildId: guild.id },
      create: { guildId: guild.id, ...destination },
      update: destination,
    });
  }

  /** Purpose: set or clear (null) the guild-wide default embed color. Existing messages are not edited. */
  async setDefaultEmbedColor(guildId: string, value: string | null): Promise<TicketGuildConfig> {
    const defaultEmbedColor = validateEmbedColor(value);
    const config = await this.getGuildConfig(guildId);
    if (!config) throw new TicketConfigError("Run `/ticket setup` before setting a default embed color.");
    return this.db.ticketGuildConfig.update({ where: { guildId }, data: { defaultEmbedColor } });
  }

  /** Purpose: list this guild's ticket types in panel display order. */
  async listTypes(guildId: string): Promise<TicketTypeWithPanel[]> {
    return this.db.ticketType.findMany({
      where: { guildId },
      include: { panel: true },
      orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
    });
  }

  /** Purpose: list this guild's panels. */
  async listPanels(guildId: string): Promise<TicketPanel[]> {
    return this.db.ticketPanel.findMany({ where: { guildId }, orderBy: { key: "asc" } });
  }

  /** Purpose: load one type by its stable key within the guild. */
  async requireType(guildId: string, key: string): Promise<TicketType> {
    const normalized = normalizeTicketKey(key, "Type key");
    const type = await this.db.ticketType.findUnique({
      where: { guildId_key: { guildId, key: normalized } },
    });
    if (!type) throw new TicketConfigError(`No ticket type \`${normalized}\` exists in this server.`);
    return type;
  }

  /** Purpose: load one type with its panel for display. */
  async requireTypeWithPanel(guildId: string, key: string): Promise<TicketTypeWithPanel> {
    const type = await this.requireType(guildId, key);
    const panel = type.panelId ? await this.db.ticketPanel.findFirst({ where: { id: type.panelId } }) : null;
    return { ...type, panel };
  }

  /** Purpose: look up a panel by key within the guild. */
  async findPanel(guildId: string, key: string): Promise<TicketPanel | null> {
    return this.db.ticketPanel.findUnique({
      where: { guildId_key: { guildId, key: normalizeTicketKey(key, "Panel key") } },
    });
  }

  /** Purpose: load one panel or explain that it does not exist. */
  async requirePanel(guildId: string, key: string): Promise<TicketPanel> {
    const panel = await this.findPanel(guildId, key);
    if (!panel) throw new TicketConfigError(`No ticket panel \`${normalizeTicketKey(key)}\` exists in this server.`);
    return panel;
  }

  /** Purpose: create a new disabled ticket type with a stable identity. */
  async createType(
    guild: Guild,
    input: { key: string; label: string; categoryId: string; staffRoleIds: string[]; panelKey?: string | null },
  ): Promise<TicketType> {
    const key = normalizeTicketKey(input.key, "Type key");
    const label = requireText(input.label, "Label", TICKET_LIMITS.label);
    await requireTicketTypeTargets(guild, {
      categoryId: input.categoryId,
      staffRoleIds: input.staffRoleIds,
      mentionRoleIds: [],
      mentionHere: false,
    });
    const panel = input.panelKey ? await this.requirePanel(guild.id, input.panelKey) : null;
    try {
      return await this.db.ticketType.create({
        data: {
          guildId: guild.id,
          key,
          label,
          categoryId: input.categoryId,
          staffRoleIds: input.staffRoleIds,
          mentionRoleIds: [],
          panelId: panel?.id ?? null,
        },
      });
    } catch (error) {
      if (isUniqueViolation(error)) throw new TicketConfigError(`Ticket type \`${key}\` already exists.`);
      throw error;
    }
  }

  /** Purpose: apply a partial edit while keeping the type's key and id unchanged. */
  async updateType(guild: Guild, key: string, patch: TicketTypePatch): Promise<TicketType> {
    const current = await this.requireType(guild.id, key);
    const data: Prisma.TicketTypeUncheckedUpdateInput = {};
    if (patch.label !== undefined) data.label = requireText(patch.label, "Label", TICKET_LIMITS.label);
    if (patch.description !== undefined) {
      data.description = optionalText(patch.description, "Description", TICKET_LIMITS.optionDescription);
    }
    if (patch.emoji !== undefined) {
      data.emoji = await resolveTicketEmoji(guild, patch.emoji, this.emojiResolver);
    }
    if (patch.sortOrder !== undefined) data.sortOrder = validateSortOrder(patch.sortOrder);
    if (patch.nameTemplate !== undefined) data.nameTemplate = validateNameTemplate(patch.nameTemplate);
    if (patch.openingImageUrl !== undefined) data.openingImageUrl = validateImageUrl(patch.openingImageUrl);
    if (patch.mentionOpener !== undefined) data.mentionOpener = patch.mentionOpener;
    if (patch.claimEnabled !== undefined) data.claimEnabled = patch.claimEnabled;
    if (patch.recruitmentEnabled !== undefined) data.recruitmentEnabled = patch.recruitmentEnabled;

    const targetsChanged =
      patch.categoryId !== undefined ||
      patch.staffRoleIds !== undefined ||
      patch.mentionRoleIds !== undefined ||
      patch.mentionHere !== undefined;
    if (targetsChanged) {
      const targets = {
        categoryId: patch.categoryId ?? current.categoryId,
        staffRoleIds: patch.staffRoleIds ?? current.staffRoleIds,
        mentionRoleIds: patch.mentionRoleIds ?? current.mentionRoleIds,
        mentionHere: patch.mentionHere ?? current.mentionHere,
      };
      await requireTicketTypeTargets(guild, targets);
      Object.assign(data, targets);
    }

    if (patch.transcriptChannelId !== undefined || patch.transcriptViewerRoleIds !== undefined) {
      const channelId = patch.transcriptChannelId === undefined ? current.transcriptChannelId : patch.transcriptChannelId;
      const roleIds =
        patch.transcriptViewerRoleIds === undefined ? current.transcriptViewerRoleIds ?? [] : patch.transcriptViewerRoleIds ?? [];
      const defaults = await this.getGuildConfig(guild.id);
      if (!defaults) throw new TicketConfigError("Run `/ticket setup` before setting a transcript override.");
      // Validate exactly what will be in effect. An override that is unsafe is rejected here and is
      // never replaced by the default channel.
      const routing = effectiveTranscriptRouting(defaults, { transcriptChannelId: channelId, transcriptViewerRoleIds: roleIds });
      await requireRestrictedTranscriptChannel(guild, routing.channelId, routing.viewerRoleIds);
      data.transcriptChannelId = channelId;
      data.transcriptViewerRoleIds = roleIds;
    }

    if (patch.panelKey !== undefined) {
      const panel = patch.panelKey ? await this.requirePanel(guild.id, patch.panelKey) : null;
      if (panel && current.enabled && panel.id !== current.panelId) await this.assertPanelHasRoom(panel.id, current.id);
      data.panelId = panel?.id ?? null;
    }

    if (Object.keys(data).length === 0) throw new TicketConfigError("Nothing to change.");
    return this.db.ticketType.update({ where: { id: current.id }, data });
  }

  /** Purpose: save the opening title and body submitted for one type in this guild. */
  async setOpeningMessage(
    guildId: string,
    typeId: string,
    input: { title: string | null; body: string },
    version?: number,
  ): Promise<TicketType> {
    const openingTitle = validateOpeningTitle(input.title);
    const openingBody = validateOpeningBody(input.body);
    const missing = "That ticket type no longer exists in this server.";
    if (version === undefined) {
      const type = await this.db.ticketType.findFirst({ where: { id: typeId, guildId } });
      if (!type) throw new TicketConfigError(missing);
      return this.db.ticketType.update({ where: { id: type.id }, data: { openingTitle, openingBody } });
    }
    // The version is part of the write's condition, so a form opened before a later change cannot
    // overwrite it, even when that change lands between a check and the save.
    const saved = await this.db.ticketType.updateMany({
      where: { id: typeId, guildId, updatedAt: new Date(version) },
      data: { openingTitle, openingBody },
    });
    const type = await this.db.ticketType.findFirst({ where: { id: typeId, guildId } });
    if (!type) throw new TicketConfigError(missing);
    if (saved.count === 0) {
      throw new TicketConfigError(
        "This ticket type changed after you opened the editor, so nothing was saved. Run `/ticket type edit` again.",
      );
    }
    return type;
  }

  /** Purpose: enable a type only once it is complete and safe, or disable it without deleting it. */
  async setTypeEnabled(guild: Guild, key: string, enabled: boolean): Promise<TicketType> {
    const type = await this.requireType(guild.id, key);
    if (enabled) {
      const config = await this.getGuildConfig(guild.id);
      if (!config) throw new TicketConfigError("Run `/ticket setup` before enabling ticket types.");
      if (!type.openingBody && (await this.db.ticketEmbed.count({ where: { typeId: type.id } })) === 0) {
        throw new TicketConfigError(
          `Set the intro first: add an embed with \`/ticket embed add key:${type.key}\`, or run \`/ticket type edit key:${type.key}\` with no other options for a single opening message.`,
        );
      }
      const routing = effectiveTranscriptRouting(config, type);
      await requireRestrictedTranscriptChannel(guild, routing.channelId, routing.viewerRoleIds);
      await requireTicketTypeTargets(guild, type);
      if (type.panelId) await this.assertPanelHasRoom(type.panelId, type.id);
    }
    if (!enabled) return this.db.ticketType.update({ where: { id: type.id }, data: { enabled } });
    // Enabling and removing a type's last intro serialize on the type's row. The intro is checked
    // again here, against state read after the lock is held.
    return this.db.$transaction(async (tx) => {
      const locked = await tx.ticketType.update({ where: { id: type.id }, data: { updatedAt: new Date() } });
      if (!locked.openingBody && (await tx.ticketEmbed.count({ where: { typeId: type.id } })) === 0) {
        throw new TicketConfigError(
          `\`${type.key}\` no longer has an intro. Add an embed or an opening message, then enable it.`,
        );
      }
      return tx.ticketType.update({ where: { id: type.id }, data: { enabled: true } });
    });
  }

  /** Purpose: create or update a panel's content and destination. */
  async savePanel(
    guild: Guild,
    input: { key: string; channelId: string; title: string; description: string; imageUrl: string | null },
  ): Promise<TicketPanel> {
    const key = normalizeTicketKey(input.key, "Panel key");
    const content = {
      channelId: input.channelId,
      title: requireText(input.title, "Panel title", TICKET_LIMITS.title),
      description: requireText(input.description, "Panel description", TICKET_LIMITS.modalBody),
      imageUrl: validateImageUrl(input.imageUrl),
    };
    await requirePanelChannel(guild, input.channelId);
    return this.db.ticketPanel.upsert({
      where: { guildId_key: { guildId: guild.id, key } },
      create: { guildId: guild.id, key, ...content },
      update: content,
    });
  }

  /** Purpose: enforce Discord's select-menu option limit for one panel. */
  private async assertPanelHasRoom(panelId: string, typeId: string): Promise<void> {
    const others = await this.db.ticketType.count({
      where: { panelId, enabled: true, id: { not: typeId } },
    });
    if (others >= TICKET_LIMITS.typesPerPanel) {
      throw new TicketConfigError(`A panel supports at most ${TICKET_LIMITS.typesPerPanel} enabled ticket types.`);
    }
  }
}

export const ticketConfigService = new TicketConfigService();
