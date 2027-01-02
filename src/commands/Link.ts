import {
  ActionRowBuilder,
  ApplicationCommandOptionType,
  AutocompleteInteraction,
  ButtonBuilder,
  ButtonInteraction,
  ButtonStyle,
  ChannelType,
  ChatInputCommandInteraction,
  Client,
  EmbedBuilder,
  MessageFlags,
  ModalBuilder,
  ModalSubmitInteraction,
  PermissionFlagsBits,
  StringSelectMenuBuilder,
  StringSelectMenuInteraction,
  TextInputBuilder,
  TextInputStyle,
  escapeMarkdown,
} from "discord.js";
import { Command } from "../Command";
import { toPositiveCompoWeight } from "../helper/compoActualWeight";
import { deliverDiscordEmbedMessages, packDiscordEmbeds } from "../helper/discordMessagePacker";
import { interactionFollowupIsEphemeral } from "../helper/discordInteractionVisibility";
import { collapseCompoWarWeightBucketForDisplay } from "../helper/compoWarWeightBuckets";
import { prisma } from "../prisma";
import { CoCService } from "../services/CoCService";
import { CommandPermissionService } from "../services/CommandPermissionService";
import { InactiveWarService, type InactiveWarMetricRow } from "../services/InactiveWarService";
import { listFillerAccountTagsForGuild } from "../services/FillerAccountService";
import { resolveLinkListDisplayWeightsByPlayerTags } from "../services/LinkListWeightService";
import { readTrackedClanCurrentComposition } from "../services/CompoActualStateService";
import { WarPlanViolationHistoryService } from "../services/WarPlanViolationHistoryService";
import {
  homeMembershipAnalyticsService,
  type HomeMembershipAnalyticsResult,
} from "../services/HomeMembershipAnalyticsService";
import {
  createPlayerLink,
  createPlayerLinkFromEmbed,
  deletePlayerLink,
  formatLinkedAtUtc,
  listPlayerLinksForClanMembers,
  getPlayerLinkTrustTier,
  getPlayerLinksForDiscordUserWithTrust,
  isPlayerLinkTrustedForAutorole,
  isPlayerLinkVerifiedForAutorole,
  type PlayerLinkTrustTier,
  type PlayerLinkWithTrust,
  type PlayerLinkCreateResult,
  normalizeClanTag,
  normalizePersistedDiscordUsername,
  normalizePlayerTag,
} from "../services/PlayerLinkService";
import { PlayerLinkVerificationService } from "../services/PlayerLinkVerificationService";
import { PlayerLinkSyncService } from "../services/PlayerLinkSyncService";
import { FwaClanMembersSyncService } from "../services/fwa-feeds/FwaClanMembersSyncService";
import {
  buildReminderLinkCancelCustomId,
  buildReminderLinkConfirmCustomId,
  parseReminderLinkButtonCustomId,
  parseReminderLinkCancelCustomId,
  parseReminderLinkConfirmCustomId,
} from "../services/reminders/ReminderLinkActions";
import {
  buildLinkListDescriptionLines,
  buildLinkListOrderedColumnsFromSelection,
  buildDescriptionEmbeds,
  buildTitleWithBadge,
  encodeLinkListColumns,
  formatCompactWeightK,
  formatInactivityMetricLabel,
  formatLinkListClanRole,
  formatLinkListTownHallLabel,
  getLinkListClanRoleSortScore,
  getLinkListColumnLabel,
  getLinkListDefaultColumnsForSortMode,
  getLinkListSelectableColumns,
  getLinkListSortModeLabel,
  getNextLinkListSortMode,
  isLinkListDefaultColumnsForSortMode,
  normalizeLinkListColumns,
  normalizeLinkListSortMode,
  parseLinkListColumnsField,
  resolveLinkListStatusIcons,
  resolveLinkListTownHall,
  formatLinkListViolationCountLabel,
  formatLinkListTenureLabel,
  formatLinkListCompoLabel,
  formatLinkListCompoFreshnessLabel,
  sanitizeInlineCodeCell,
  sanitizeTableText,
  sortLinkListRows,
  truncateWithEllipsis,
  LINK_LIST_DEFAULT_SORT_MODE,
  MAX_IDENTITY_CHARS,
  MAX_LINK_LIST_DISPLAY_NAME_CHARS,
  MAX_PLAYER_NAME_CHARS,
  WEIGHT_PLACEHOLDER,
  type LinkListColumnId,
  type LinkListRowViewModel,
  type LinkListSortMode,
} from "./link/LinkListRender";
import { listTrackedClanRepBadgesForPlayerTags } from "../services/TrackedClanRepService";

type LinkListResolvedMemberRow = {
  isLinked: boolean;
  playerTag: string;
  defaultIndex: number;
  weightValue: number | null;
  inactivityDays: number | null;
  inactivityMissedWars: number | null;
  inactivityParticipationWars: number | null;
  clanRoleSortScore: number;
  playerSort: string;
  discordSort: string;
  violationsValue: number | null;
  clanTenureValue: number | null;
  clanStreakValue: number | null;
  allianceStreakValue: number | null;
  row: LinkListRowViewModel;
};

const permissionService = new CommandPermissionService();
const inactiveWarService = new InactiveWarService();
const linkListMembersSyncService = new FwaClanMembersSyncService();
const warPlanViolationHistoryService = new WarPlanViolationHistoryService();
const LINK_LIST_SELECT_PREFIX = "link-list-select";
const LINK_LIST_SORT_BUTTON_PREFIX = "link-list-sort-cycle";
const LINK_LIST_REFRESH_BUTTON_PREFIX = "link-list-refresh";
const LINK_LIST_COLUMNS_SELECT_PREFIX = "link-list-columns";
const LINK_EMBED_SETUP_MODAL_PREFIX = "link-embed-setup";
const LINK_EMBED_TAG_MODAL_PREFIX = "link-embed-tag";
const LINK_EMBED_BUTTON_PREFIX = "link-embed-account";
const LINK_EMBED_TITLE_FIELD = "embed_title";
const LINK_EMBED_DESCRIPTION_FIELD = "embed_description";
const LINK_EMBED_IMAGE_URL_FIELD = "embed_image_url";
const LINK_EMBED_THUMBNAIL_URL_FIELD = "embed_thumbnail_url";
const LINK_EMBED_PLAYER_TAG_FIELD = "player_tag";
const LINK_STATUS_PLAYER_TAG_FIELD = "player-tag";
const LINK_STATUS_PAGE_PREFIX = "link-status-page";
const LINK_STATUS_PAGE_SIZE = 10;
const LINK_STATUS_PAGE_CONTENT_LIMIT = 1800;
const LINK_STATUS_PLAYER_NAME_MAX_CODE_POINTS = 80;
const LINK_VERIFY_TOKEN_FIELD = "token";
const LINK_EMBED_SUPPORTED_CHANNEL_TYPES = [
  ChannelType.GuildText,
  ChannelType.GuildAnnouncement,
] as const;

const EMBED_DESCRIPTION_LIMIT = 4096;
const LINK_LIST_MAX_EMBEDS = 2;
const LINK_LIST_MAX_TOTAL_DESCRIPTION_CHARS = 5200;
const LINK_LIST_EMBED_DESCRIPTION_SAFE_LIMIT = 1500;
const LINK_LIST_TRIM_SUFFIX_TEMPLATE =
  "...and {hiddenRows} more rows hidden. Use another sort/filter or Refresh Data.";
const LINK_LIST_EMBED_COLOR = 0x5865f2;
const LINK_LIST_INACTIVITY_WARS_WINDOW = 3;
const LINK_EMBED_POST_COLOR = 0x5865f2;
const EMBED_TITLE_LIMIT = 256;
const LINK_EMBED_SETUP_MODAL_TITLE = "Link Account Embed";
const LINK_EMBED_TAG_MODAL_TITLE = "Link Account";
const LINK_EMBED_MODAL_DESCRIPTION_MAX = 4000;

type LinkListComponentMessageFlags = {
  has: (flag: number) => boolean;
};

type LinkListComponentInteractionLike = {
  user: { id: string };
  message?: { flags?: LinkListComponentMessageFlags | null } | null;
};

function isPublicLinkListMessage(
  interaction: LinkListComponentInteractionLike,
): boolean {
  const flags = interaction.message?.flags;
  if (!flags || typeof flags.has !== "function") return false;
  try {
    return !flags.has(MessageFlags.Ephemeral);
  } catch {
    return false;
  }
}

function canUseLinkListComponent(
  interaction: LinkListComponentInteractionLike,
  ownerUserId: string,
): boolean {
  return (
    interaction.user.id === ownerUserId ||
    isPublicLinkListMessage(interaction)
  );
}

type LinkListCurrentMemberRow = {
  playerTag: string;
  playerName: string;
  townHall: number | null;
  role: string | null;
  sourceSyncedAt: Date;
};

type LinkListTownHallRow = {
  playerTag: string;
  townHall: number | null;
};

type LinkListPlayerActivityRow = {
  tag: string;
  lastSeenAt: Date | null;
};

type LinkListTownHallCatalogRow = {
  playerTag: string;
  latestTownHall: number | null;
};

type GuildTrackedClanOption = {
  tag: string;
  name: string;
  badge: string | null;
  displayOrder: number | null;
};

type LinkListRenderResult =
  | {
      ok: true;
      payload: {
        embeds: EmbedBuilder[];
        components: ActionRowBuilder<
          StringSelectMenuBuilder | ButtonBuilder
        >[];
      };
    }
  | { ok: false; message: string };

type LinkListRenderContext = {
  guildId: string;
  clanTag: string;
  sortMode: LinkListSortMode;
};

type LinkListInteraction =
  | ChatInputCommandInteraction
  | StringSelectMenuInteraction
  | ButtonInteraction;

function normalizeUrlInput(input: string): string | null {
  const trimmed = String(input ?? "").trim();
  return trimmed.length > 0 ? trimmed : null;
}

function isValidHttpUrl(input: string): boolean {
  try {
    const parsed = new URL(input);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

type LinkCreateTagInput = {
  raw: string;
  normalized: string;
};

/** Purpose: split free-form player-tag input into normalized tag candidates. */
function parseFreeFormPlayerTags(rawInput: string): LinkCreateTagInput[] {
  return String(rawInput ?? "")
    .split(/[\s,]+/g)
    .map((part) => part.trim())
    .filter(Boolean)
    .map((raw) => ({
      raw,
      normalized: normalizePlayerTag(raw),
    }));
}

function getUniqueValidPlayerTags(entries: LinkCreateTagInput[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const entry of entries) {
    if (!entry.normalized || seen.has(entry.normalized)) continue;
    seen.add(entry.normalized);
    result.push(entry.normalized);
  }
  return result;
}

function getUniqueInvalidPlayerTags(entries: LinkCreateTagInput[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const entry of entries) {
    if (entry.normalized || seen.has(entry.raw)) continue;
    seen.add(entry.raw);
    result.push(entry.raw);
  }
  return result;
}

function buildLinkDeleteSummaryLines(input: {
  deleted: string[];
  notLinked: string[];
  invalid: string[];
  unauthorized: string[];
  ownershipChanged: string[];
}): string[] {
  const lines: string[] = [];
  if (input.deleted.length > 0) {
    lines.push(`deleted: ${input.deleted.join(", ")}.`);
  }
  if (input.notLinked.length > 0) {
    lines.push(`not linked: ${input.notLinked.join(", ")}.`);
  }
  if (input.invalid.length > 0) {
    lines.push(`invalid: ${input.invalid.join(", ")}.`);
  }
  if (input.unauthorized.length > 0) {
    lines.push(`unauthorized: ${input.unauthorized.join(", ")}.`);
  }
  if (input.ownershipChanged.length > 0) {
    lines.push(`ownership changed; retry: ${input.ownershipChanged.join(", ")}.`);
  }
  if (lines.length === 0) {
    lines.push("invalid_tag: use Clash tags with characters `PYLQGRJCUV0289`.");
  }
  return lines;
}

function formatLinkCreateResultMessage(input: {
  outcome: PlayerLinkCreateResult["outcome"];
  playerTag: string;
  existingDiscordUserId?: string | null;
  targetDiscordUserId: string;
  isSelfCreate: boolean;
}): string {
  if (input.outcome === "created") {
    const owner = input.isSelfCreate ? "you" : `<@${input.targetDiscordUserId}>`;
    return `created: ${input.playerTag} linked to ${owner}.`;
  }
  if (input.outcome === "already_linked_to_you") {
    return `already_linked_to_you: ${input.playerTag}.`;
  }
  if (input.outcome === "already_linked_to_target_user") {
    return `already_linked_to_target_user: ${input.playerTag} -> <@${input.targetDiscordUserId}>.`;
  }
  if (input.outcome === "already_linked_to_other_user") {
    return `already_linked_to_other_user: ${input.playerTag} is linked to <@${input.existingDiscordUserId}>. delete-first is required.`;
  }
  if (input.outcome === "invalid_user") {
    return "invalid_user: expected a Discord user.";
  }
  return "invalid_tag: use Clash tags with characters `PYLQGRJCUV0289`.";
}

function formatPlayerLinkTrustTierLabel(tier: PlayerLinkTrustTier): string {
  if (tier === "verified") return "Verified";
  if (tier === "trusted") return "Trusted";
  if (tier === "legacy") return "Legacy";
  if (tier === "revoked") return "Revoked";
  return "Untrusted";
}

function formatPlayerLinkSourceLabel(source: string): string {
  return source.replace(/_/g, " ").toLowerCase();
}

function buildPlayerLinkStatusLines(link: PlayerLinkWithTrust): string[] {
  const lines = [
    `- ${link.playerTag}${link.playerName ? ` (${link.playerName})` : ""}`,
    `  source: ${formatPlayerLinkSourceLabel(link.linkSource)}`,
    `  verification: ${link.verificationStatus.toLowerCase()}`,
    `  verification method: ${link.verificationMethod ?? "none"}`,
    `  trusted for autorole: ${isPlayerLinkTrustedForAutorole(link) ? "yes" : "no"}`,
    `  verified for autorole: ${isPlayerLinkVerifiedForAutorole(link) ? "yes" : "no"}`,
    `  trust tier: ${formatPlayerLinkTrustTierLabel(getPlayerLinkTrustTier(link))}`,
    `  verified at: ${link.verifiedAt ? formatLinkedAtUtc(link.verifiedAt) : "never"}`,
    `  last verified at: ${link.lastVerifiedAt ? formatLinkedAtUtc(link.lastVerifiedAt) : "never"}`,
  ];
  if (link.verificationFailureReason) {
    lines.push(`  verification failure: ${link.verificationFailureReason}`);
  }
  if (link.importBatchKey) {
    lines.push(`  import batch: ${link.importBatchKey}`);
  }
  return lines;
}

function tryParseFiniteNumber(input: unknown): number | null {
  if (typeof input === "number" && Number.isFinite(input)) return input;
  if (typeof input === "string" && input.trim().length > 0) {
    const parsed = Number(input.trim());
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function extractDisplayOrderFromMailConfig(mailConfig: unknown): number | null {
  if (!mailConfig || typeof mailConfig !== "object") return null;
  const obj = mailConfig as Record<string, unknown>;
  const direct =
    tryParseFiniteNumber(obj.displayOrder) ??
    tryParseFiniteNumber(obj.sortOrder) ??
    tryParseFiniteNumber(obj.order);
  if (direct !== null) return direct;

  const nested = obj.display;
  if (nested && typeof nested === "object") {
    const nestedObj = nested as Record<string, unknown>;
    return (
      tryParseFiniteNumber(nestedObj.order) ??
      tryParseFiniteNumber(nestedObj.displayOrder) ??
      null
    );
  }

  return null;
}

function sortTrackedClanOptions(
  a: GuildTrackedClanOption,
  b: GuildTrackedClanOption,
): number {
  if (
    a.displayOrder !== null &&
    b.displayOrder !== null &&
    a.displayOrder !== b.displayOrder
  ) {
    return a.displayOrder - b.displayOrder;
  }
  if (a.displayOrder !== null && b.displayOrder === null) return -1;
  if (a.displayOrder === null && b.displayOrder !== null) return 1;

  const byName = a.name.localeCompare(b.name, undefined, {
    sensitivity: "accent",
  });
  if (byName !== 0) return byName;
  return a.tag.localeCompare(b.tag, undefined, { sensitivity: "accent" });
}

function selectTrackedClanMenuOptions(
  ordered: GuildTrackedClanOption[],
  currentClanTag: string,
): GuildTrackedClanOption[] {
  if (ordered.length <= 25) return ordered;
  const first25 = ordered.slice(0, 25);
  if (first25.some((row) => row.tag === currentClanTag)) return first25;

  const current = ordered.find((row) => row.tag === currentClanTag);
  if (!current) return first25;
  const remainder = ordered
    .filter((row) => row.tag !== currentClanTag)
    .slice(0, 24);
  return [current, ...remainder];
}

async function getTrackedClansForGuild(
  guildId: string,
): Promise<GuildTrackedClanOption[]> {
  const guildWarRows = await prisma.currentWar.findMany({
    where: { guildId },
    select: { clanTag: true },
  });
  const tags = [
    ...new Set(
      guildWarRows.map((row) => normalizeClanTag(row.clanTag)).filter(Boolean),
    ),
  ];
  if (tags.length === 0) return [];

  const tracked = await prisma.trackedClan.findMany({
    where: { tag: { in: tags } },
    select: {
      tag: true,
      name: true,
      clanBadge: true,
      mailConfig: true,
    },
  });

  return tracked
    .map((row) => {
      const tag = normalizeClanTag(row.tag);
      if (!tag) return null;
      return {
        tag,
        name: sanitizeTableText(row.name ?? "") || tag,
        badge: row.clanBadge?.trim() || null,
        displayOrder: extractDisplayOrderFromMailConfig(row.mailConfig),
      } as GuildTrackedClanOption;
    })
    .filter((row): row is GuildTrackedClanOption => row !== null)
    .sort(sortTrackedClanOptions);
}

function buildClanSelectRows(input: {
  trackedClans: GuildTrackedClanOption[];
  currentClanTag: string;
  commandUserId: string;
  sortMode: LinkListSortMode;
  columns: LinkListColumnId[];
}): ActionRowBuilder<StringSelectMenuBuilder>[] {
  if (input.trackedClans.length === 0) return [];
  const selectedSet = selectTrackedClanMenuOptions(
    input.trackedClans,
    input.currentClanTag,
  );

  const options = selectedSet.map((row) => {
    const label = `${row.name} ${row.tag}`.trim().slice(0, 100);
    const description = row.badge
      ? `badge: ${sanitizeTableText(row.badge)}`.slice(0, 100)
      : undefined;
    return {
      label,
      value: row.tag,
      default: row.tag === input.currentClanTag,
      ...(description ? { description } : {}),
    };
  });

  const select = new StringSelectMenuBuilder()
    .setCustomId(
      buildLinkListSelectCustomId(
        input.commandUserId,
        input.sortMode,
        input.columns,
      ),
    )
    .setPlaceholder("Select tracked clan")
    .addOptions(options);

  return [
    new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(select),
  ];
}

function buildLinkListSortRow(input: {
  commandUserId: string;
  currentClanTag: string;
  sortMode: LinkListSortMode;
  columns: LinkListColumnId[];
}): ActionRowBuilder<ButtonBuilder> {
  const sortLabel = getLinkListSortModeLabel(input.sortMode);
  const button = new ButtonBuilder()
    .setCustomId(
      buildLinkListSortButtonCustomId(
        input.commandUserId,
        input.currentClanTag,
        input.sortMode,
        input.columns,
      ),
    )
    .setLabel(`Sort: ${sortLabel}`)
    .setStyle(ButtonStyle.Secondary);
  return new ActionRowBuilder<ButtonBuilder>().addComponents(button);
}

function buildLinkListRefreshRow(input: {
  commandUserId: string;
  currentClanTag: string;
  sortMode: LinkListSortMode;
  columns: LinkListColumnId[];
}): ActionRowBuilder<ButtonBuilder> {
  const button = new ButtonBuilder()
    .setCustomId(
      buildLinkListRefreshButtonCustomId(
        input.commandUserId,
        input.currentClanTag,
        input.sortMode,
        input.columns,
      ),
    )
    .setLabel("Refresh Data")
    .setStyle(ButtonStyle.Primary);
  return new ActionRowBuilder<ButtonBuilder>().addComponents(button);
}

function buildLinkListColumnsRow(input: {
  commandUserId: string;
  currentClanTag: string;
  sortMode: LinkListSortMode;
  columns: LinkListColumnId[];
}): ActionRowBuilder<StringSelectMenuBuilder> {
  const selectedSet = new Set(input.columns);
  const select = new StringSelectMenuBuilder()
    .setCustomId(
      buildLinkListColumnsSelectCustomId(
        input.commandUserId,
        input.currentClanTag,
        input.sortMode,
        input.columns,
      ),
    )
    .setPlaceholder("Columns")
    .setMinValues(1)
    .setMaxValues(5)
    .addOptions(
      getLinkListSelectableColumns().map((columnId) => ({
        label: getLinkListColumnLabel(columnId),
        value: columnId,
        default: selectedSet.has(columnId),
      })),
    );
  return new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(select);
}

function buildLinkListControlRows(input: {
  trackedClans: GuildTrackedClanOption[];
  currentClanTag: string;
  commandUserId: string;
  sortMode: LinkListSortMode;
  columns: LinkListColumnId[];
  includeSortButton?: boolean;
}): ActionRowBuilder<StringSelectMenuBuilder | ButtonBuilder>[] {
  const rows: ActionRowBuilder<StringSelectMenuBuilder | ButtonBuilder>[] = [
    buildLinkListRefreshRow(input),
  ];
  if (input.includeSortButton !== false) {
    rows.push(buildLinkListSortRow(input));
  }
  rows.push(buildLinkListColumnsRow(input));
  const selectRows = buildClanSelectRows(input);
  rows.push(...selectRows);
  return rows;
}

function resolveLinkedDiscordDisplayName(
  interaction: LinkListInteraction,
  discordUserId: string,
  persistedDiscordUsername: string | null,
): string {
  const member = interaction.guild?.members?.cache.get(discordUserId) ?? null;
  const memberDisplay = sanitizeTableText(member?.displayName ?? "");
  if (memberDisplay.length > 0) return memberDisplay;

  const globalName = sanitizeTableText(member?.user?.globalName ?? "");
  if (globalName.length > 0) return globalName;

  const username = sanitizeTableText(member?.user?.username ?? "");
  if (username.length > 0) return username;

  const persisted = sanitizeTableText(persistedDiscordUsername ?? "");
  if (persisted.length > 0) return persisted;

  return "Unknown User";
}

function resolveLinkedDiscordUsername(
  interaction: LinkListInteraction,
  discordUserId: string,
  persistedDiscordUsername: string | null,
): string {
  const member = interaction.guild?.members?.cache.get(discordUserId) ?? null;
  const username = sanitizeTableText(member?.user?.username ?? "");
  if (username.length > 0) return username;

  const persisted = sanitizeTableText(
    normalizePersistedDiscordUsername(persistedDiscordUsername) ?? "",
  );
  if (persisted.length > 0) return persisted;

  return "—";
}

function calculateLinkListDaysInactive(lastSeenAt: Date | null): number | null {
  if (!lastSeenAt) return null;
  const diffMs = Date.now() - lastSeenAt.getTime();
  return Math.max(0, Math.floor(diffMs / 86400000));
}

function rightAlign(value: string, width: number): string {
  if (value.length >= width) return value;
  return `${" ".repeat(width - value.length)}${value}`;
}

function describeLinkListViolationHistoryFailure(err: unknown): string {
  if (!err || typeof err !== "object") {
    return "errorClass=unknown";
  }

  const typed = err as {
    code?: unknown;
    status?: unknown;
    statusCode?: unknown;
    name?: unknown;
    constructor?: { name?: unknown } | null;
  };
  if (typeof typed.code === "string" && /^P\d{4}$/u.test(typed.code.trim())) {
    return `errorCode=${typed.code.trim()}`;
  }
  if (typeof typed.status === "number" && Number.isFinite(typed.status)) {
    return `errorStatus=${Math.trunc(typed.status)}`;
  }
  if (typeof typed.statusCode === "number" && Number.isFinite(typed.statusCode)) {
    return `errorStatus=${Math.trunc(typed.statusCode)}`;
  }
  const safeClassNames = new Set(["Error", "TypeError", "PrismaClientKnownRequestError"]);
  if (typeof typed.name === "string" && safeClassNames.has(typed.name.trim())) {
    return `errorClass=${typed.name.trim()}`;
  }
  if (typeof typed.constructor?.name === "string" && safeClassNames.has(typed.constructor.name.trim())) {
    return `errorClass=${typed.constructor.name.trim()}`;
  }
  return "errorClass=unknown";
}

type LinkListRowInput = LinkListRowViewModel;

export const buildLinkListDescriptionLinesForTest = buildLinkListDescriptionLines;
export const getLinkListDefaultColumnsForSortModeForTest = getLinkListDefaultColumnsForSortMode;
export const getLinkListSelectableColumnsForTest = getLinkListSelectableColumns;
export const getLinkListColumnLabelForTest = getLinkListColumnLabel;
export const buildLinkListColumnsSelectCustomIdForTest = buildLinkListColumnsSelectCustomId;
export const parseLinkListColumnsSelectCustomIdForTest = parseLinkListColumnsSelectCustomId;

async function buildLinkListView(input: {
  interaction: LinkListInteraction;
  clanTag: string;
  commandUserId: string;
  sortMode?: LinkListSortMode;
  columns?: LinkListColumnId[];
}): Promise<LinkListRenderResult> {
  const sortMode = normalizeLinkListSortMode(input.sortMode);
  const activeColumns = normalizeLinkListColumns(input.columns, sortMode);
  const needsViolationCounts =
    sortMode === "violations" || activeColumns.includes("violations");
  const needsHomeAnalytics = sortMode === "tenure" || activeColumns.includes("tenure");
  const needsCompo = activeColumns.includes("compo");

  if (!input.interaction.guildId) {
    return { ok: false, message: "This command can only be used in a server." };
  }

  const [currentMembers, tracked] = await Promise.all([
    prisma.fwaClanMemberCurrent.findMany({
      where: { clanTag: input.clanTag },
      orderBy: [{ rank: "asc" }, { playerTag: "asc" }],
      select: {
        playerTag: true,
        playerName: true,
        townHall: true,
        role: true,
        sourceSyncedAt: true,
      },
    }),
    prisma.trackedClan.findUnique({
      where: { tag: input.clanTag },
      select: { clanBadge: true, name: true },
    }),
  ]) as [LinkListCurrentMemberRow[], { clanBadge: string | null; name: string | null } | null];

  if (currentMembers.length === 0) {
    const trackedClans = await getTrackedClansForGuild(input.interaction.guildId);
    const components = buildLinkListControlRows({
      trackedClans,
      currentClanTag: input.clanTag,
      commandUserId: input.commandUserId,
      sortMode,
      columns: activeColumns,
      includeSortButton: false,
    });
    const clanName = sanitizeTableText(String(tracked?.name ?? "")) || input.clanTag;
    const title = buildTitleWithBadge({
      clanName,
      clanTag: input.clanTag,
      badge: tracked?.clanBadge?.trim() ?? null,
    });
    return {
      ok: true,
      payload: {
        embeds: buildDescriptionEmbeds(
          title,
          [
            `empty_list: no saved current clan members for ${input.clanTag}. Use Refresh Data or wait for sync.`,
          ],
          sortMode,
        ).embeds,
        components,
      },
    };
  }

  const memberTags = currentMembers
    .map((row) => normalizePlayerTag(row.playerTag))
    .filter((tag): tag is string => Boolean(tag));
  const inactivityNeeded = sortMode === "inactivity" || activeColumns.includes("inactivity");
  const homeAnalyticsPromise = needsHomeAnalytics
    ? homeMembershipAnalyticsService.getAnalyticsForPlayers({
        guildId: input.interaction.guildId,
        playerTags: memberTags,
      })
    : Promise.resolve(null);
  const repBadgeTokensByTagPromise = listTrackedClanRepBadgesForPlayerTags(memberTags);
  const violationCountsPromise = needsViolationCounts
      ? warPlanViolationHistoryService
        .getClanPlayerViolationCounts({
          guildId: input.interaction.guildId,
          clanTag: input.clanTag,
          playerTags: memberTags,
          period: "30d",
        })
        .catch((err) => {
          console.warn(
            `[link-list] event=link_list_violations_failed guildId=${input.interaction.guildId} clanTag=${input.clanTag} sortMode=${sortMode} ${describeLinkListViolationHistoryFailure(err)}`,
          );
          return null;
        })
    : Promise.resolve(null);
  const [catalogRows, playerCurrentRows, playerActivityRows, inactivityMetricRows, repBadgeTokensByTag, violationCountsResult, homeAnalytics] = await Promise.all([
    prisma.fwaPlayerCatalog.findMany({
      where: { playerTag: { in: memberTags } },
      select: { playerTag: true, latestTownHall: true },
    }),
    prisma.playerCurrent.findMany({
      where: { playerTag: { in: memberTags } },
      select: { playerTag: true, townHall: true },
    }),
    inactivityNeeded
      ? prisma.playerActivity.findMany({
        where: {
          guildId: input.interaction.guildId,
          tag: { in: memberTags },
        },
        select: { tag: true, lastSeenAt: true },
      })
      : Promise.resolve([]),
    inactivityNeeded
      ? inactiveWarService.buildInactiveWarMetricByPlayerTag({
          guildId: input.interaction.guildId,
          wars: LINK_LIST_INACTIVITY_WARS_WINDOW,
          clanTag: input.clanTag,
        }).then((result) => result.metricsByPlayerTag)
      : Promise.resolve(new Map<string, InactiveWarMetricRow>()),
      repBadgeTokensByTagPromise,
      violationCountsPromise,
      homeAnalyticsPromise,
    ]) as [
    LinkListTownHallCatalogRow[],
    LinkListTownHallRow[],
    LinkListPlayerActivityRow[],
    Map<string, InactiveWarMetricRow>,
    Map<string, string[]>,
    Awaited<ReturnType<WarPlanViolationHistoryService["getClanPlayerViolationCounts"]>> | null,
    HomeMembershipAnalyticsResult[] | null,
  ];
  const homeAnalyticsByTag = new Map((homeAnalytics ?? []).map((result) => [result.playerTag, result]));
  let violationCountsAvailable = false;
  const violationCountByTag = new Map<string, number>();
  if (violationCountsResult) {
    violationCountsAvailable = violationCountsResult.hasCompletedEvaluations;
    for (const [playerTag, count] of violationCountsResult.violationCountByPlayerTag.entries()) {
      violationCountByTag.set(playerTag, count);
    }
  }
  const townHallByTag = new Map<string, number | null>();
  for (const row of currentMembers) {
    const normalizedTag = normalizePlayerTag(row.playerTag);
    if (!normalizedTag) continue;
    const catalogTownHall =
      catalogRows.find((entry) => entry.playerTag === normalizedTag)?.latestTownHall ?? null;
    const playerCurrentTownHall =
      playerCurrentRows.find((entry) => entry.playerTag === normalizedTag)?.townHall ?? null;
    townHallByTag.set(
      normalizedTag,
      resolveLinkListTownHall({
        memberTownHall: row.townHall,
        catalogTownHall,
        playerCurrentTownHall,
      }),
    );
  }
  const links = await listPlayerLinksForClanMembers({
    memberTagsInOrder: memberTags,
  });
  const compoComposition = needsCompo
    ? await readTrackedClanCurrentComposition({
        comparison: "current-informational",
        guildId: input.interaction.guildId,
        trackedClan: {
          tag: input.clanTag,
          name: tracked?.name ?? input.clanTag,
        },
      })
    : null;
  const weightByTag = needsCompo && compoComposition
    ? new Map(
        (compoComposition?.members ?? []).map((member) => [
          member.playerTag,
          { weight: member.resolvedWeight, status: member.resolvedWeight === null ? "unknown" : member.resolvedWeightSource === "member" || member.resolvedWeightSource === "defer" ? "current" : member.resolvedWeightSource === "war" ? "war_context" : "last_known" },
        ]),
      )
    : await resolveLinkListDisplayWeightsByPlayerTags({
        playerTagsInOrder: memberTags,
        guildId: input.interaction.guildId,
        clanTag: input.clanTag,
      });
  const compoMemberByTag = new Map(
    (compoComposition?.members ?? []).map((member) => [member.playerTag, member]),
  );
  const compoFreshnessLabel = needsCompo
    ? formatLinkListCompoFreshnessLabel({
        sourceSyncedAt: compoComposition?.sourceSyncedAt,
        partial:
          !compoComposition ||
          compoComposition.memberCount !== 50 ||
          compoComposition.unresolvedWeightCount > 0 ||
          !compoComposition.selectedHeatMapRefAvailable ||
          Object.values(compoComposition.projection.deltaByBucket).some(
            (delta) => delta === null,
          ),
      })
    : undefined;
  const fillerTags = input.interaction.guildId
    ? await listFillerAccountTagsForGuild({
        guildId: input.interaction.guildId,
      }).catch(() => [])
    : [];
  const fillerTagSet = new Set(fillerTags);
  const inactivityDaysByTag = new Map<string, number | null>();
  for (const row of playerActivityRows) {
    const normalizedTag = normalizePlayerTag(row.tag);
    if (!normalizedTag) continue;
    inactivityDaysByTag.set(
      normalizedTag,
      calculateLinkListDaysInactive(row.lastSeenAt),
    );
  }
  const inactivityByTag = inactivityMetricRows;

  const linkByTag = new Map(links.map((row) => [row.playerTag, row]));
  const resolvedRows: LinkListResolvedMemberRow[] = [];

  currentMembers.forEach((member, index) => {
    const playerTag = normalizePlayerTag(member.playerTag);
    if (!playerTag) return;
    const playerName = sanitizeInlineCodeCell(
      truncateWithEllipsis(
        sanitizeInlineCodeCell(member.playerName) || "Unknown",
        MAX_PLAYER_NAME_CHARS,
      ),
    );
    const weightResolution = weightByTag.get(playerTag) ?? { weight: null, status: "unknown" };
    const weightValue = weightResolution.weight;
    const inactivityRow = inactivityByTag.get(playerTag) ?? null;
    const inactivityDays = inactivityDaysByTag.get(playerTag) ?? null;
    const homeAnalyticsRow = homeAnalyticsByTag.get(playerTag) ?? null;
      const inactivityMissedWars = inactivityRow?.missedWars ?? null;
      const inactivityParticipationWars = inactivityRow?.participationWars ?? null;
      const violationsValue = violationCountsAvailable
        ? violationCountByTag.get(playerTag) ?? 0
        : null;
      const link = linkByTag.get(playerTag);
      const discordDisplayName = link
        ? sanitizeInlineCodeCell(
          truncateWithEllipsis(
            sanitizeInlineCodeCell(
              resolveLinkedDiscordDisplayName(
                input.interaction,
                link.discordUserId,
                link.discordUsername,
              ),
            ),
            MAX_IDENTITY_CHARS,
          ),
        )
      : sanitizeInlineCodeCell(WEIGHT_PLACEHOLDER);
    const discordUsername = link
      ? sanitizeInlineCodeCell(
          truncateWithEllipsis(
            sanitizeInlineCodeCell(
              resolveLinkedDiscordUsername(
                input.interaction,
                link.discordUserId,
                link.discordUsername,
              ) ?? WEIGHT_PLACEHOLDER,
            ),
            MAX_IDENTITY_CHARS,
          ),
        )
      : sanitizeInlineCodeCell(WEIGHT_PLACEHOLDER);
    const weightLabel = sanitizeInlineCodeCell(weightValue === null ? "?" : `${weightResolution.status === "current" ? "" : "~"}${formatCompactWeightK(weightValue)}`);
    const compoMember = compoMemberByTag.get(playerTag);
    const compoLabel = sanitizeInlineCodeCell(
      formatLinkListCompoLabel({
        displayBucket: compoMember?.resolvedBucket
          ? collapseCompoWarWeightBucketForDisplay(compoMember.resolvedBucket)
          : null,
        deltaByBucket: compoComposition?.projection.deltaByBucket,
      }),
    );
    const inactivityLabel = sanitizeInlineCodeCell(
      formatInactivityMetricLabel({
        daysInactive: inactivityDays,
        missedWars: inactivityMissedWars,
      }),
    );
    const clanRoleLabel = sanitizeInlineCodeCell(formatLinkListClanRole(member.role));
    const tenureLabel = sanitizeInlineCodeCell(formatLinkListTenureLabel(homeAnalyticsRow));
    const discordSort =
      sortMode === "player-tags"
        ? playerTag
        : link
          ? discordDisplayName
          : playerTag;
    const isLinked = Boolean(link);

    resolvedRows.push({
      isLinked,
      playerTag,
      defaultIndex: index,
      weightValue,
      inactivityDays,
      inactivityMissedWars,
      inactivityParticipationWars,
        clanRoleSortScore: getLinkListClanRoleSortScore(member.role),
        playerSort: sanitizeTableText(member.playerName) || "Unknown",
        discordSort: sanitizeTableText(discordSort),
        violationsValue,
        clanTenureValue: homeAnalyticsRow?.clanTenureSyncs ?? null,
        clanStreakValue: homeAnalyticsRow?.clanStreakSyncs ?? null,
        allianceStreakValue: homeAnalyticsRow?.allianceStreakSyncs ?? null,
        row: {
          townHallLabel: formatLinkListTownHallLabel(
            townHallByTag.get(playerTag) ?? member.townHall ?? null,
          ),
          playerName,
        displayValue: null,
        discordDisplayName,
        discordUsername,
        weightLabel,
          inactivityLabel,
          clanRoleLabel,
          playerTag,
          violationsLabel: sanitizeInlineCodeCell(
            formatLinkListViolationCountLabel(violationsValue),
          ),
          tenureLabel,
          compoLabel,
          clanTenureValue: homeAnalyticsRow?.clanTenureSyncs ?? null,
          clanTenureIsLowerBound: homeAnalyticsRow?.clanTenureIsLowerBound ?? false,
          clanStreakValue: homeAnalyticsRow?.clanStreakSyncs ?? null,
          clanStreakIsLowerBound: homeAnalyticsRow?.clanStreakIsLowerBound ?? false,
          allianceStreakValue: homeAnalyticsRow?.allianceStreakSyncs ?? null,
          allianceStreakIsLowerBound: homeAnalyticsRow?.allianceStreakIsLowerBound ?? false,
          linkedStatusMarkerOverride: isLinked
            ? repBadgeTokensByTag.get(playerTag)?.[0] ?? null
            : null,
          clanRole: member.role,
        rightMarker: fillerTagSet.has(playerTag) ? "\u{1F9CD}" : null,
        isLinked,
      },
    });
  });

  const sortedRows = sortLinkListRows(resolvedRows, sortMode);
  const linkedRows: LinkListRowInput[] = [];
  const unlinkedRows: LinkListRowInput[] = [];
  const columns = activeColumns;

  for (const row of sortedRows) {
    if (row.isLinked) {
      linkedRows.push(row.row);
      continue;
    }
    unlinkedRows.push(row.row);
  }

  const statusIcons = resolveLinkListStatusIcons();
  const lines = buildLinkListDescriptionLines({
    linkedRows,
    unlinkedRows,
    statusIcons,
    sortMode,
    columns,
    compoFreshnessLabel,
  });

  if (lines.length === 0) {
    return {
      ok: false,
      message: `empty_list: no linked players found for ${input.clanTag}.`,
    };
  }

  const clanName = sanitizeTableText(String(tracked?.name ?? "")) || input.clanTag;
  const title = buildTitleWithBadge({
    clanName,
    clanTag: input.clanTag,
    badge: tracked?.clanBadge?.trim() ?? null,
  });

  const descriptionRender = buildDescriptionEmbeds(title, lines, sortMode);
  if (descriptionRender.trimmed) {
    console.info(
      `[link-list] event=link_list_payload_trimmed guildId=${input.interaction.guildId} clanTag=${input.clanTag} sortMode=${sortMode} renderedRows=${descriptionRender.renderedRows} hiddenRows=${descriptionRender.hiddenRows} embedCount=${descriptionRender.embedCount} totalDescriptionChars=${descriptionRender.totalDescriptionChars}`,
    );
  }

  const trackedClans = await getTrackedClansForGuild(input.interaction.guildId);
  const components = buildLinkListControlRows({
    trackedClans,
    currentClanTag: input.clanTag,
    commandUserId: input.commandUserId,
    sortMode,
    columns: activeColumns,
    includeSortButton: true,
  });

  return {
    ok: true,
    payload: { embeds: descriptionRender.embeds, components },
  };
}

async function buildLinkStatusMessage(input: {
  discordUserId: string;
  playerTag?: string | null;
}): Promise<string> {
  const normalizedPlayerTag = input.playerTag
    ? normalizePlayerTag(input.playerTag)
    : null;
  if (input.playerTag && !normalizedPlayerTag) {
    return "invalid_tag: use Clash tags with characters `PYLQGRJCUV0289`.";
  }

  const links = await getPlayerLinksForDiscordUserWithTrust({
    discordUserId: input.discordUserId,
  });
  const filtered = normalizedPlayerTag
    ? links.filter((link) => link.playerTag === normalizedPlayerTag)
    : links;

  if (normalizedPlayerTag && filtered.length === 0) {
    return `not_found: ${normalizedPlayerTag} is not linked to your Discord account.`;
  }

  if (filtered.length === 0) {
    return "No linked player tags found.";
  }

  return [
    "Link trust state:",
    ...filtered.flatMap((link) => buildPlayerLinkStatusLines(link)),
  ].join("\n");
}

type LinkStatusPage = { guildId: string; userId: string; page: number };

/** Purpose: bind each private status control to its guild, owner and requested page. */
function buildLinkStatusPageCustomId(input: LinkStatusPage): string {
  return `${LINK_STATUS_PAGE_PREFIX}:${input.guildId}:${input.userId}:${input.page}`;
}

/** Purpose: parse status controls while rejecting malformed page identities. */
function parseLinkStatusPageCustomId(customId: string): LinkStatusPage | null {
  const match = /^link-status-page:([^:]+):([^:]+):(\d+)$/.exec(customId);
  if (!match) return null;
  const page = Number(match[3]);
  return Number.isSafeInteger(page)
    ? { guildId: match[1], userId: match[2], page }
    : null;
}

/** Purpose: clean and cap account names without splitting Unicode surrogate pairs. */
function formatLinkStatusPlayerName(playerName: string | null): string {
  const rawName = Array.from(String(playerName ?? "Unknown player"))
    .filter((character) => {
      const codePoint = character.codePointAt(0) ?? 0;
      return codePoint >= 32 && (codePoint < 127 || codePoint > 159);
    })
    .join("")
    .replace(/\s+/g, " ")
    .trim();
  const codePoints = Array.from(rawName || "Unknown player");
  const safeName = codePoints.length > LINK_STATUS_PLAYER_NAME_MAX_CODE_POINTS
    ? `${codePoints.slice(0, LINK_STATUS_PLAYER_NAME_MAX_CODE_POINTS - 3).join("")}...`
    : codePoints.join("");
  return escapeMarkdown(safeName).replace(/@/g, "@\u200b");
}

/** Purpose: pack whole account lines under a conservative Discord content budget. */
function buildLinkStatusPageContents(lines: readonly string[], accountCount: number): string[] {
  const pages: string[] = [];
  let startIndex = 0;
  while (startIndex < lines.length) {
    const pageLines: string[] = [];
    while (startIndex + pageLines.length < lines.length && pageLines.length < LINK_STATUS_PAGE_SIZE) {
      const candidateLines = [...pageLines, lines[startIndex + pageLines.length]];
      const first = startIndex + 1;
      const last = startIndex + candidateLines.length;
      const candidate = `Linked accounts ${first}–${last} of ${accountCount}\n${candidateLines.join("\n")}`;
      if (candidate.length > LINK_STATUS_PAGE_CONTENT_LIMIT) {
        if (pageLines.length > 0) break;
        throw new Error("link status account row exceeds the safe Discord content limit");
      }
      pageLines.push(lines[startIndex + pageLines.length]);
    }
    const first = startIndex + 1;
    const last = startIndex + pageLines.length;
    pages.push(`Linked accounts ${first}–${last} of ${accountCount}\n${pageLines.join("\n")}`);
    startIndex += pageLines.length;
  }
  return pages;
}

/** Purpose: recognize only status pagination buttons in the interaction router. */
export function isLinkStatusPageButtonCustomId(customId: string): boolean {
  return parseLinkStatusPageCustomId(customId) !== null;
}

/** Purpose: render a bounded private summary page without changing detailed status output. */
function buildLinkStatusListPayload(input: {
  links: PlayerLinkWithTrust[];
  guildId: string;
  userId: string;
  page: number;
}): {
  content: string;
  components: ActionRowBuilder<ButtonBuilder>[];
  allowedMentions: { parse: [] };
} {
  if (input.links.length === 0) {
    return {
      content: "No linked player tags found.",
      components: [],
      allowedMentions: { parse: [] },
    };
  }

  const lines = input.links.map((link) => {
    const name = formatLinkStatusPlayerName(link.playerName);
    const tag = String(link.playerTag).replace(/`/g, "ˋ");
    return `• ${name} — \`${tag}\` — verified: ${isPlayerLinkVerifiedForAutorole(link) ? "true" : "false"}`;
  });
  const pageContents = buildLinkStatusPageContents(lines, input.links.length);
  const pageCount = pageContents.length;
  const page = Math.min(Math.max(input.page, 0), pageCount - 1);

  const components: ActionRowBuilder<ButtonBuilder>[] = [];
  if (pageCount > 1) {
    components.push(
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
          .setCustomId(buildLinkStatusPageCustomId({
            guildId: input.guildId,
            userId: input.userId,
            page: Math.max(page - 1, 0),
          }))
          .setLabel("Previous")
          .setStyle(ButtonStyle.Secondary)
          .setDisabled(page === 0),
        new ButtonBuilder()
          .setCustomId(buildLinkStatusPageCustomId({
            guildId: input.guildId,
            userId: input.userId,
            page: Math.min(page + 1, pageCount - 1),
          }))
          .setLabel("Next")
          .setStyle(ButtonStyle.Secondary)
          .setDisabled(page === pageCount - 1),
      ),
    );
  }

  return {
    content: pageContents[page],
    components,
    allowedMentions: { parse: [] },
  };
}

/** Purpose: authorize status pagination against its original guild and Discord member. */
export async function handleLinkStatusPageButton(
  interaction: ButtonInteraction,
): Promise<void> {
  const parsed = parseLinkStatusPageCustomId(interaction.customId);
  if (!parsed) return;
  if (interaction.guildId !== parsed.guildId || interaction.user.id !== parsed.userId) {
    await interaction.reply({
      ephemeral: true,
      content: "Only the command requester can use this status page.",
    });
    return;
  }

  await interaction.deferUpdate();
  const links = await getPlayerLinksForDiscordUserWithTrust({
    discordUserId: parsed.userId,
  });
  await interaction.editReply({
    ...buildLinkStatusListPayload({
      links,
      guildId: parsed.guildId,
      userId: parsed.userId,
      page: parsed.page,
    }),
  });
}

async function updateDeferredLinkListInteraction(
  interaction: StringSelectMenuInteraction | ButtonInteraction,
  result: LinkListRenderResult,
  context: LinkListRenderContext,
): Promise<void> {
  try {
    if (!result.ok) {
      await interaction.editReply({
        content: result.message,
        embeds: [],
        components: [],
      });
      return;
    }

    const packed = packDiscordEmbeds(result.payload.embeds);
    if (!packed.ok) throw new Error(`packer_rejected:${packed.reason}`);
    await deliverDiscordEmbedMessages({
      packed,
      ephemeral: interactionFollowupIsEphemeral(interaction),
      components: result.payload.components,
      sendFirst: ({ ephemeral: _ephemeral, ...payload }) => interaction.editReply({ ...payload, content: null }),
      sendFollowup: (payload) => interaction.followUp(payload),
    });
  } catch (err) {
    const code =
      (err as { code?: unknown; status?: unknown; response?: { status?: unknown } } | null)?.code ??
      (err as { status?: unknown } | null)?.status ??
      (err as { response?: { status?: unknown } } | null)?.response?.status ??
      "unknown";
    const message = String((err as { message?: unknown })?.message ?? err).slice(0, 200);
    console.warn(
      `[link-list] event=link_list_edit_failed guildId=${context.guildId} clanTag=${context.clanTag} sortMode=${context.sortMode} code=${code} message=${message}`,
    );
    await interaction.followUp({
      ephemeral: true,
      content:
        "link_list_too_large: this view was too large to render. Trimmed output will be used after rerun.",
    });
  }
}

export function buildLinkListSelectCustomId(
  userId: string,
  sortMode: LinkListSortMode = LINK_LIST_DEFAULT_SORT_MODE,
  columns?: LinkListColumnId[],
): string {
  const normalizedSort = normalizeLinkListSortMode(sortMode);
  const encodedColumns = encodeLinkListColumns(
    columns ?? getLinkListDefaultColumnsForSortMode(normalizedSort),
  );
  return `${LINK_LIST_SELECT_PREFIX}:${userId}:${normalizedSort}:${encodedColumns}`;
}

export function isLinkListSelectCustomId(customId: string): boolean {
  return customId.startsWith(`${LINK_LIST_SELECT_PREFIX}:`);
}

function parseLinkListSelectCustomId(
  customId: string,
): { userId: string; sortMode: LinkListSortMode; columns: LinkListColumnId[] } | null {
  const parts = customId.split(":");
  if ((parts.length !== 4 && parts.length !== 3) || parts[0] !== LINK_LIST_SELECT_PREFIX) {
    return null;
  }
  const userId = parts[1]?.trim() ?? "";
  if (!userId) return null;
  const sortMode = normalizeLinkListSortMode(parts[2]);
  return {
    userId,
    sortMode,
    columns: parseLinkListColumnsField(parts[3], sortMode),
  };
}

export function buildLinkListSortButtonCustomId(
  userId: string,
  clanTag: string,
  sortMode: LinkListSortMode,
  columns?: LinkListColumnId[],
): string {
  const normalizedSort = normalizeLinkListSortMode(sortMode);
  const encodedColumns = encodeLinkListColumns(
    columns ?? getLinkListDefaultColumnsForSortMode(normalizedSort),
  );
  return `${LINK_LIST_SORT_BUTTON_PREFIX}:${userId}:${clanTag}:${normalizedSort}:${encodedColumns}`;
}

export function isLinkListSortButtonCustomId(customId: string): boolean {
  return customId.startsWith(`${LINK_LIST_SORT_BUTTON_PREFIX}:`);
}

function parseLinkListSortButtonCustomId(
  customId: string,
): { userId: string; clanTag: string; sortMode: LinkListSortMode; columns: LinkListColumnId[] } | null {
  const parts = String(customId ?? "").split(":");
  if ((parts.length !== 5 && parts.length !== 4) || parts[0] !== LINK_LIST_SORT_BUTTON_PREFIX) {
    return null;
  }
  const userId = parts[1]?.trim() ?? "";
  const clanTag = normalizeClanTag(parts[2] ?? "");
  if (!userId || !clanTag) return null;
  const sortMode = normalizeLinkListSortMode(parts[3]);
  return {
    userId,
    clanTag,
    sortMode,
    columns: parseLinkListColumnsField(parts[4], sortMode),
  };
}

export function buildLinkListRefreshButtonCustomId(
  userId: string,
  clanTag: string,
  sortMode: LinkListSortMode,
  columns?: LinkListColumnId[],
): string {
  const normalizedSort = normalizeLinkListSortMode(sortMode);
  const encodedColumns = encodeLinkListColumns(
    columns ?? getLinkListDefaultColumnsForSortMode(normalizedSort),
  );
  return `${LINK_LIST_REFRESH_BUTTON_PREFIX}:${userId}:${clanTag}:${normalizedSort}:${encodedColumns}`;
}

export function isLinkListRefreshButtonCustomId(customId: string): boolean {
  return customId.startsWith(`${LINK_LIST_REFRESH_BUTTON_PREFIX}:`);
}

function parseLinkListRefreshButtonCustomId(
  customId: string,
): { userId: string; clanTag: string; sortMode: LinkListSortMode; columns: LinkListColumnId[] } | null {
  const parts = String(customId ?? "").split(":");
  if ((parts.length !== 5 && parts.length !== 4) || parts[0] !== LINK_LIST_REFRESH_BUTTON_PREFIX) {
    return null;
  }
  const userId = parts[1]?.trim() ?? "";
  const clanTag = normalizeClanTag(parts[2] ?? "");
  if (!userId || !clanTag) return null;
  const sortMode = normalizeLinkListSortMode(parts[3]);
  return {
    userId,
    clanTag,
    sortMode,
    columns: parseLinkListColumnsField(parts[4], sortMode),
  };
}

export function buildLinkListColumnsSelectCustomId(
  userId: string,
  clanTag: string,
  sortMode: LinkListSortMode,
  columns?: LinkListColumnId[],
): string {
  const normalizedSort = normalizeLinkListSortMode(sortMode);
  const encodedColumns = encodeLinkListColumns(
    columns ?? getLinkListDefaultColumnsForSortMode(normalizedSort),
  );
  return `${LINK_LIST_COLUMNS_SELECT_PREFIX}:${userId}:${clanTag}:${normalizedSort}:${encodedColumns}`;
}

export function isLinkListColumnsSelectCustomId(customId: string): boolean {
  return customId.startsWith(`${LINK_LIST_COLUMNS_SELECT_PREFIX}:`);
}

function parseLinkListColumnsSelectCustomId(
  customId: string,
): {
  userId: string;
  clanTag: string;
  sortMode: LinkListSortMode;
  columns: LinkListColumnId[];
} | null {
  const parts = String(customId ?? "").split(":");
  if (parts.length !== 5 || parts[0] !== LINK_LIST_COLUMNS_SELECT_PREFIX) {
    return null;
  }
  const userId = parts[1]?.trim() ?? "";
  const clanTag = normalizeClanTag(parts[2] ?? "");
  if (!userId || !clanTag) return null;
  const sortMode = normalizeLinkListSortMode(parts[3]);
  return {
    userId,
    clanTag,
    sortMode,
    columns: parseLinkListColumnsField(parts[4], sortMode),
  };
}

export function buildLinkEmbedSetupModalCustomId(
  userId: string,
  channelId: string,
): string {
  return `${LINK_EMBED_SETUP_MODAL_PREFIX}:${userId}:${channelId}`;
}

function parseLinkEmbedSetupModalCustomId(
  customId: string,
): { userId: string; channelId: string } | null {
  const parts = String(customId ?? "").split(":");
  if (parts.length !== 3 || parts[0] !== LINK_EMBED_SETUP_MODAL_PREFIX)
    return null;
  const userId = parts[1]?.trim() ?? "";
  const channelId = parts[2]?.trim() ?? "";
  if (!userId || !channelId) return null;
  return { userId, channelId };
}

export function buildLinkEmbedTagModalCustomId(guildId: string): string {
  return `${LINK_EMBED_TAG_MODAL_PREFIX}:${guildId}`;
}

function parseLinkEmbedTagModalCustomId(
  customId: string,
): { guildId: string } | null {
  const parts = String(customId ?? "").split(":");
  if (parts.length !== 2 || parts[0] !== LINK_EMBED_TAG_MODAL_PREFIX)
    return null;
  const guildId = parts[1]?.trim() ?? "";
  if (!guildId) return null;
  return { guildId };
}

export function buildLinkEmbedAccountButtonCustomId(guildId: string): string {
  return `${LINK_EMBED_BUTTON_PREFIX}:${guildId}`;
}

function parseLinkEmbedAccountButtonCustomId(
  customId: string,
): { guildId: string } | null {
  const parts = String(customId ?? "").split(":");
  if (parts.length !== 2 || parts[0] !== LINK_EMBED_BUTTON_PREFIX) return null;
  const guildId = parts[1]?.trim() ?? "";
  if (!guildId) return null;
  return { guildId };
}

export function isLinkEmbedAccountButtonCustomId(customId: string): boolean {
  return String(customId ?? "").startsWith(`${LINK_EMBED_BUTTON_PREFIX}:`);
}

function buildReminderLinkConfirmationRows(input: {
  channelId: string;
  messageId: string;
  playerTag: string;
}): ActionRowBuilder<ButtonBuilder>[] {
  return [
    new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(
          buildReminderLinkConfirmCustomId({
            channelId: input.channelId,
            messageId: input.messageId,
            playerTag: input.playerTag,
          }),
        )
        .setLabel("Confirm")
        .setStyle(ButtonStyle.Success),
      new ButtonBuilder()
        .setCustomId(
          buildReminderLinkCancelCustomId({
            channelId: input.channelId,
            messageId: input.messageId,
            playerTag: input.playerTag,
          }),
        )
        .setLabel("Cancel")
        .setStyle(ButtonStyle.Secondary),
    ),
  ];
}

function resolveReminderLinkPlayerDisplayName(input: {
  messageContent: string;
  playerTag: string;
}): string {
  const normalizedTag = normalizePlayerTag(input.playerTag);
  const firstLine = sanitizeTableText(String(input.messageContent ?? "").split("\n")[0] ?? "");
  if (!normalizedTag || !firstLine) return normalizedTag || "";

  const backtickedTag = `\`${normalizedTag}\``;
  const backtickedIndex = firstLine.indexOf(backtickedTag);
  if (backtickedIndex >= 0) {
    const beforeTag = firstLine.slice(0, backtickedIndex);
    const displayName = sanitizeTableText(
      beforeTag.replace(/^(?:#\d+\s*-\s*)?(?:❌|:no:)\s+/, ""),
    );
    if (displayName) return displayName;
  }

  const rowMatch = firstLine.match(
    /^(?:#\d+\s*-\s*)?(?:❌|:no:)\s+(.+?)\s+-\s+\d+\s+\/\s+\d+$/,
  );
  if (rowMatch?.[1]) {
    const displayName = sanitizeTableText(rowMatch[1]);
    if (displayName) return displayName;
  }

  return normalizedTag;
}

export function isReminderLinkButtonCustomId(customId: string): boolean {
  return parseReminderLinkButtonCustomId(customId) !== null;
}

export function isReminderLinkConfirmButtonCustomId(customId: string): boolean {
  return parseReminderLinkConfirmCustomId(customId) !== null;
}

export function isReminderLinkCancelButtonCustomId(customId: string): boolean {
  return parseReminderLinkCancelCustomId(customId) !== null;
}

function buildReminderLinkRejectedMessage(input: {
  playerTag: string;
  existingDiscordUserId?: string | null;
  outcome: PlayerLinkCreateResult["outcome"];
  targetDiscordUserId: string;
}): string {
  return formatLinkCreateResultMessage({
    outcome: input.outcome,
    playerTag: input.playerTag,
    existingDiscordUserId: input.existingDiscordUserId ?? null,
    targetDiscordUserId: input.targetDiscordUserId,
    isSelfCreate: true,
  });
}

export function isLinkEmbedModalCustomId(customId: string): boolean {
  const input = String(customId ?? "");
  return (
    input.startsWith(`${LINK_EMBED_SETUP_MODAL_PREFIX}:`) ||
    input.startsWith(`${LINK_EMBED_TAG_MODAL_PREFIX}:`)
  );
}

function isSupportedLinkEmbedChannel(
  channel: { type?: number } | null | undefined,
): boolean {
  if (!channel || typeof channel.type !== "number") return false;
  return LINK_EMBED_SUPPORTED_CHANNEL_TYPES.includes(
    channel.type as (typeof LINK_EMBED_SUPPORTED_CHANNEL_TYPES)[number],
  );
}

async function resolveGuildMemberMe(
  interaction: ChatInputCommandInteraction | ModalSubmitInteraction,
) {
  if (!interaction.guild) return null;
  if (interaction.guild.members.me) return interaction.guild.members.me;
  try {
    return await interaction.guild.members.fetchMe();
  } catch {
    return null;
  }
}

async function validateLinkEmbedTargetChannel(input: {
  interaction: ChatInputCommandInteraction | ModalSubmitInteraction;
  channel: any;
}): Promise<string | null> {
  const { interaction, channel } = input;
  if (!interaction.guildId || !interaction.guild) {
    return "This command can only be used in a server.";
  }

  const channelGuildId = String(channel?.guildId ?? "");
  if (!channelGuildId || channelGuildId !== interaction.guildId) {
    return "invalid_channel: channel must belong to this server.";
  }

  if (!isSupportedLinkEmbedChannel(channel)) {
    return "invalid_channel_type: use a server text or announcement channel.";
  }

  if (!channel || typeof channel.send !== "function") {
    return "invalid_channel_type: selected channel cannot accept messages.";
  }

  const me = await resolveGuildMemberMe(interaction);
  const permissions =
    me && typeof channel.permissionsFor === "function"
      ? channel.permissionsFor(me)
      : null;
  const missing: string[] = [];
  if (!permissions?.has(PermissionFlagsBits.ViewChannel))
    missing.push("ViewChannel");
  if (!permissions?.has(PermissionFlagsBits.SendMessages))
    missing.push("SendMessages");
  if (!permissions?.has(PermissionFlagsBits.EmbedLinks))
    missing.push("EmbedLinks");

  if (missing.length > 0) {
    return `missing_bot_permissions: ${missing.join(", ")}`;
  }

  return null;
}

export async function handleLinkListSelectMenu(
  interaction: StringSelectMenuInteraction,
  _cocService: CoCService,
): Promise<void> {
  const parsed = parseLinkListSelectCustomId(interaction.customId);
  if (!parsed) return;

  if (!canUseLinkListComponent(interaction, parsed.userId)) {
    await interaction.reply({
      ephemeral: true,
      content: "Only the command requester can use this menu.",
    });
    return;
  }

  const selectedTagRaw = interaction.values[0] ?? "";
  const selectedTag = normalizeClanTag(selectedTagRaw);
  if (!selectedTag) {
    await interaction.reply({
      ephemeral: true,
      content: "invalid_tag: use Clash tags with characters `PYLQGRJCUV0289`.",
    });
    return;
  }

  await interaction.deferUpdate();
  const result = await buildLinkListView({
    interaction,
    clanTag: selectedTag,
    commandUserId: parsed.userId,
    sortMode: parsed.sortMode,
    columns: parsed.columns,
  });
  await updateDeferredLinkListInteraction(interaction, result, {
    guildId: interaction.guildId ?? "",
    clanTag: selectedTag,
    sortMode: parsed.sortMode,
  });
}

export async function handleLinkListColumnsSelectMenu(
  interaction: StringSelectMenuInteraction,
  _cocService: CoCService,
): Promise<void> {
  const parsed = parseLinkListColumnsSelectCustomId(interaction.customId);
  if (!parsed) return;

  if (!canUseLinkListComponent(interaction, parsed.userId)) {
    await interaction.reply({
      ephemeral: true,
      content: "Only the command requester can use this menu.",
    });
    return;
  }

  if (!interaction.guildId) {
    await interaction.reply({
      ephemeral: true,
      content: "This command can only be used in a server.",
    });
    return;
  }

  const selectedColumns = buildLinkListOrderedColumnsFromSelection({
    previousColumns: parsed.columns,
    selectedColumns: interaction.values,
    sortMode: parsed.sortMode,
  });

  await interaction.deferUpdate();
  const result = await buildLinkListView({
    interaction,
    clanTag: parsed.clanTag,
    commandUserId: parsed.userId,
    sortMode: parsed.sortMode,
    columns: selectedColumns,
  });
  await updateDeferredLinkListInteraction(interaction, result, {
    guildId: interaction.guildId,
    clanTag: parsed.clanTag,
    sortMode: parsed.sortMode,
  });
}

export async function handleLinkListSortButton(
  interaction: ButtonInteraction,
  _cocService: CoCService,
): Promise<void> {
  const parsed = parseLinkListSortButtonCustomId(interaction.customId);
  if (!parsed) return;

  if (!canUseLinkListComponent(interaction, parsed.userId)) {
    await interaction.reply({
      ephemeral: true,
      content: "Only the command requester can use this button.",
    });
    return;
  }

  const nextSortMode = getNextLinkListSortMode(parsed.sortMode);
  const nextColumns = isLinkListDefaultColumnsForSortMode(parsed.columns, parsed.sortMode)
    ? getLinkListDefaultColumnsForSortMode(nextSortMode)
    : parsed.columns;
  await interaction.deferUpdate();
  const result = await buildLinkListView({
    interaction,
    clanTag: parsed.clanTag,
    commandUserId: parsed.userId,
    sortMode: nextSortMode,
    columns: nextColumns,
  });
  await updateDeferredLinkListInteraction(interaction, result, {
    guildId: interaction.guildId ?? "",
    clanTag: parsed.clanTag,
    sortMode: nextSortMode,
  });
}

export async function handleLinkListRefreshButton(
  interaction: ButtonInteraction,
  cocService: CoCService,
): Promise<void> {
  const parsed = parseLinkListRefreshButtonCustomId(interaction.customId);
  if (!parsed) return;

  if (!canUseLinkListComponent(interaction, parsed.userId)) {
    await interaction.reply({
      ephemeral: true,
      content: "Only the command requester can use this button.",
    });
    return;
  }

  if (!interaction.guildId) {
    await interaction.reply({
      ephemeral: true,
      content: "This button can only be used in a server.",
    });
    return;
  }

  await interaction.deferUpdate();

  const clanTag = parsed.clanTag;
  let clan: Awaited<ReturnType<CoCService["getClan"]>> | null = null;
  try {
    clan = await cocService.getClan(clanTag);
  } catch (err) {
    const status =
      (err as { status?: unknown; response?: { status?: unknown } } | null)?.status ??
      (err as { response?: { status?: unknown } } | null)?.response?.status ??
      null;
    const code =
      (err as { code?: unknown } | null)?.code ?? null;
    console.warn(
      `[link-list] event=refresh_failed guild_id=${interaction.guildId} clan_tag=${clanTag} command_user_id=${parsed.userId} interaction_user_id=${interaction.user.id} status=${status ?? "unknown"} code=${code ?? "unknown"} error=${String((err as { message?: unknown })?.message ?? err).slice(0, 200)}`,
    );
    await interaction.followUp({
      ephemeral: true,
      content: `refresh_failed: CoC API failed for ${clanTag}. Showing last saved roster.`,
    });
    return;
  }

  try {
    const members = Array.isArray(clan?.members) ? clan.members : [];
    const refreshResult = await linkListMembersSyncService.refreshCurrentClanMembersForClanTags(
      [clanTag],
      {
        cocService: {
          getClan: async () => clan,
        } as unknown as CoCService,
      },
    );
    if (refreshResult.failedClans.includes(clanTag)) {
      console.warn(
        `[link-list] event=refresh_failed guild_id=${interaction.guildId} clan_tag=${clanTag} command_user_id=${parsed.userId} interaction_user_id=${interaction.user.id} status=sync_failed code=sync_failed error=selected clan refresh failed`,
      );
      await interaction.followUp({
        ephemeral: true,
        content: `refresh_failed: CoC API failed for ${clanTag}. Showing last saved roster.`,
      });
      return;
    }
    console.info(
      `[link-list] event=refresh_success guild_id=${interaction.guildId} clan_tag=${clanTag} command_user_id=${parsed.userId} interaction_user_id=${interaction.user.id} member_count=${members.length}`,
    );
  } catch (err) {
    const errorCode =
      (err as { code?: unknown } | null)?.code ?? "unknown";
    console.warn(
      `[link-list] event=refresh_failed guild_id=${interaction.guildId} clan_tag=${clanTag} command_user_id=${parsed.userId} interaction_user_id=${interaction.user.id} status=sync_failed code=${errorCode} error=${String((err as { message?: unknown })?.message ?? err).slice(0, 200)}`,
    );
    await interaction.followUp({
      ephemeral: true,
      content: `refresh_failed: CoC API failed for ${clanTag}. Showing last saved roster.`,
    });
    return;
  }

  const result = await buildLinkListView({
    interaction,
    clanTag,
    commandUserId: parsed.userId,
    sortMode: parsed.sortMode,
    columns: parsed.columns,
  });
  await updateDeferredLinkListInteraction(interaction, result, {
    guildId: interaction.guildId ?? "",
    clanTag,
    sortMode: parsed.sortMode,
  });
}

export async function handleLinkEmbedButtonInteraction(
  interaction: ButtonInteraction,
): Promise<void> {
  const parsed = parseLinkEmbedAccountButtonCustomId(interaction.customId);
  if (!parsed) return;

  if (!interaction.guildId || interaction.guildId !== parsed.guildId) {
    await interaction.reply({
      ephemeral: true,
      content:
        "invalid_context: this link button can only be used in its original server.",
    });
    return;
  }

  const modal = new ModalBuilder()
    .setCustomId(buildLinkEmbedTagModalCustomId(interaction.guildId))
    .setTitle(LINK_EMBED_TAG_MODAL_TITLE)
    .addComponents(
      new ActionRowBuilder<TextInputBuilder>().addComponents(
        new TextInputBuilder()
          .setCustomId(LINK_EMBED_PLAYER_TAG_FIELD)
          .setLabel("Player Tag")
          .setStyle(TextInputStyle.Short)
          .setRequired(true)
          .setMaxLength(16),
      ),
    );

  await interaction.showModal(modal);
}

export async function handleReminderLinkButtonInteraction(
  interaction: ButtonInteraction,
): Promise<void> {
  const parsed = parseReminderLinkButtonCustomId(interaction.customId);
  if (!parsed) return;

  if (!interaction.guildId || interaction.guildId !== parsed.guildId) {
    await interaction.reply({
      ephemeral: true,
      content:
        "invalid_context: this reminder link button can only be used in its original server.",
    });
    return;
  }

  if (!interaction.channelId) {
    await interaction.reply({
      ephemeral: true,
      content: "invalid_context: unable to open reminder link confirmation.",
    });
    return;
  }

  const playerName = resolveReminderLinkPlayerDisplayName({
    messageContent: interaction.message?.content ?? "",
    playerTag: parsed.playerTag,
  });
  const confirmationIdentity =
    playerName && playerName !== parsed.playerTag
      ? `${playerName} ${parsed.playerTag}`
      : parsed.playerTag;

  await interaction.reply({
    ephemeral: true,
    content: `Link ${confirmationIdentity} to your Discord account?`,
    components: buildReminderLinkConfirmationRows({
      channelId: interaction.channelId,
      messageId: interaction.message.id,
      playerTag: parsed.playerTag,
    }),
  });
}

export async function handleReminderLinkConfirmButtonInteraction(
  interaction: ButtonInteraction,
): Promise<void> {
  const parsed = parseReminderLinkConfirmCustomId(interaction.customId);
  if (!parsed) return;

  if (!interaction.guildId || interaction.channelId !== parsed.channelId) {
    await interaction.reply({
      ephemeral: true,
      content:
        "invalid_context: this reminder link confirmation can only be used in its original channel.",
    });
    return;
  }

  await interaction.deferUpdate();

  const result = await createPlayerLink({
    playerTag: parsed.playerTag,
    targetDiscordUserId: interaction.user.id,
    selfService: true,
  });

  if (result.outcome === "created") {
    await disableReminderLinkButtonOnOriginalMessage({
      interaction,
      channelId: parsed.channelId,
      messageId: parsed.messageId,
      playerTag: parsed.playerTag,
    });
  }

  await interaction.editReply(
    buildReminderLinkRejectedMessage({
      outcome: result.outcome,
      playerTag: result.playerTag,
      existingDiscordUserId: result.existingDiscordUserId,
      targetDiscordUserId: interaction.user.id,
    }),
  );
}

export async function handleReminderLinkCancelButtonInteraction(
  interaction: ButtonInteraction,
): Promise<void> {
  const parsed = parseReminderLinkCancelCustomId(interaction.customId);
  if (!parsed) return;

  if (!interaction.guildId || interaction.channelId !== parsed.channelId) {
    await interaction.reply({
      ephemeral: true,
      content:
        "invalid_context: this reminder link cancellation can only be used in its original channel.",
    });
    return;
  }

  await interaction.update({
    content: "Canceled.",
    components: [],
  });
}

function disableReminderLinkButtonOnOriginalMessage(input: {
  interaction: ButtonInteraction;
  channelId: string;
  messageId: string;
  playerTag: string;
}): Promise<void> {
  return (async () => {
    const channel = await input.interaction.client.channels.fetch(input.channelId).catch(() => null);
    if (!channel || !channel.isTextBased() || !("messages" in channel)) {
      return;
    }

    const message = await channel.messages.fetch(input.messageId).catch(() => null);
    if (!message) return;

    const updatedComponents = message.components.map((row) => {
      const rowJson = row.toJSON() as {
        type?: number;
        components?: Array<Record<string, unknown>>;
      };
      return {
        ...rowJson,
        components: Array.isArray(rowJson.components)
          ? rowJson.components.map((component) => {
              const customId = String(component.custom_id ?? component.customId ?? "");
              if (
                customId.startsWith("reminder-link:claim:") &&
                customId.endsWith(`:${input.playerTag}`)
              ) {
                return {
                  ...component,
                  disabled: true,
                };
              }
              return component;
            })
          : [],
      };
    });

    await message.edit({ components: updatedComponents as any }).catch(() => undefined);
  })();
}

export async function handleLinkEmbedModalSubmit(
  interaction: ModalSubmitInteraction,
): Promise<void> {
  const setupParsed = parseLinkEmbedSetupModalCustomId(interaction.customId);
  if (setupParsed) {
    const canUse = await permissionService.canUseAnyTarget(
      ["link:embed"],
      interaction,
    );
    if (!canUse) {
      await interaction.reply({
        ephemeral: true,
        content: "You do not have permission to use /link embed.",
      });
      return;
    }

    if (interaction.user.id !== setupParsed.userId) {
      await interaction.reply({
        ephemeral: true,
        content: "Only the user who opened this modal can submit it.",
      });
      return;
    }

    if (!interaction.guild) {
      await interaction.reply({
        ephemeral: true,
        content: "This action can only be used in a server.",
      });
      return;
    }

    const targetChannel =
      interaction.guild.channels.cache.get(setupParsed.channelId) ??
      (await interaction.guild.channels
        .fetch(setupParsed.channelId)
        .catch(() => null));

    const channelError = await validateLinkEmbedTargetChannel({
      interaction,
      channel: targetChannel,
    });
    if (channelError) {
      await interaction.reply({ ephemeral: true, content: channelError });
      return;
    }

    const rawTitle = interaction.fields.getTextInputValue(
      LINK_EMBED_TITLE_FIELD,
    );
    const rawDescription = interaction.fields.getTextInputValue(
      LINK_EMBED_DESCRIPTION_FIELD,
    );
    const title = String(rawTitle ?? "").trim();
    const description = String(rawDescription ?? "").trim();
    if (!title || !description) {
      await interaction.reply({
        ephemeral: true,
        content: "invalid_embed_fields: title and description are required.",
      });
      return;
    }
    if (title.length > EMBED_TITLE_LIMIT) {
      await interaction.reply({
        ephemeral: true,
        content: `invalid_embed_title_length: max ${EMBED_TITLE_LIMIT} characters.`,
      });
      return;
    }
    if (description.length > EMBED_DESCRIPTION_LIMIT) {
      await interaction.reply({
        ephemeral: true,
        content: `invalid_embed_description_length: max ${EMBED_DESCRIPTION_LIMIT} characters.`,
      });
      return;
    }

    const imageUrl = normalizeUrlInput(
      interaction.fields.getTextInputValue(LINK_EMBED_IMAGE_URL_FIELD),
    );
    if (imageUrl && !isValidHttpUrl(imageUrl)) {
      await interaction.reply({
        ephemeral: true,
        content:
          "invalid_image_url: provide an absolute http:// or https:// URL.",
      });
      return;
    }

    const thumbnailUrl = normalizeUrlInput(
      interaction.fields.getTextInputValue(LINK_EMBED_THUMBNAIL_URL_FIELD),
    );
    if (thumbnailUrl && !isValidHttpUrl(thumbnailUrl)) {
      await interaction.reply({
        ephemeral: true,
        content:
          "invalid_thumbnail_url: provide an absolute http:// or https:// URL.",
      });
      return;
    }

    const embed = new EmbedBuilder()
      .setColor(LINK_EMBED_POST_COLOR)
      .setTitle(title)
      .setDescription(description);
    if (imageUrl) embed.setImage(imageUrl);
    if (thumbnailUrl) embed.setThumbnail(thumbnailUrl);

    const guildId = interaction.guildId ?? interaction.guild.id;
    const buttonRow = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(buildLinkEmbedAccountButtonCustomId(guildId))
        .setLabel("Link Account")
        .setStyle(ButtonStyle.Primary),
    );

    try {
      const sendableChannel = targetChannel as {
        id: string;
        send: (payload: unknown) => Promise<{ url?: string }>;
      };
      const sent = await sendableChannel.send({
        embeds: [embed],
        components: [buttonRow],
      });
      const location = sent?.url ? ` ${sent.url}` : "";
      await interaction.reply({
        ephemeral: true,
        content: `link_embed_posted: posted to <#${sendableChannel.id}>.${location}`,
      });
    } catch {
      await interaction.reply({
        ephemeral: true,
        content: "send_failed: unable to post link embed in that channel.",
      });
    }
    return;
  }

  const tagParsed = parseLinkEmbedTagModalCustomId(interaction.customId);
  if (!tagParsed) return;

  if (!interaction.guildId || interaction.guildId !== tagParsed.guildId) {
    await interaction.reply({
      ephemeral: true,
      content:
        "invalid_context: this link action can only be used in its original server.",
    });
    return;
  }

  const rawTag = interaction.fields.getTextInputValue(
    LINK_EMBED_PLAYER_TAG_FIELD,
  );
  const normalizedTag = normalizePlayerTag(rawTag);
  if (!normalizedTag) {
    await interaction.reply({
      ephemeral: true,
      content: "invalid_tag: use Clash tags with characters `PYLQGRJCUV0289`.",
    });
    return;
  }

  try {
    const result = await createPlayerLinkFromEmbed({
      playerTag: normalizedTag,
      submittingDiscordUserId: interaction.user.id,
      submittingDiscordUsername:
        normalizePersistedDiscordUsername(interaction.user.username) ??
        "unknown",
    });
    if (result.outcome === "created") {
      await interaction.reply({
        ephemeral: true,
        content: `created: ${result.playerTag} linked to you.`,
      });
      return;
    }
    if (result.outcome === "already_linked") {
      await interaction.reply({
        ephemeral: true,
        content: `already_linked: ${result.playerTag} already has a link. run \`/link delete player-tag:${result.playerTag}\` first.`,
      });
      return;
    }
    if (result.outcome === "invalid_tag") {
      await interaction.reply({
        ephemeral: true,
        content:
          "invalid_tag: use Clash tags with characters `PYLQGRJCUV0289`.",
      });
      return;
    }
    await interaction.reply({
      ephemeral: true,
      content: "invalid_user: expected a valid Discord user.",
    });
  } catch {
    await interaction.reply({
      ephemeral: true,
      content: "db_error: unable to persist this link right now.",
    });
  }
}

function canAdminBypass(interaction: ChatInputCommandInteraction): boolean {
  return (
    interaction.memberPermissions?.has(PermissionFlagsBits.Administrator) ??
    false
  );
}

const IMPORT_CONFLICT_TAG_LIMIT = 20;

/** Purpose: name conflicting tags without exceeding the Discord message limit. */
function formatImportConflictTags(tags: readonly string[]): string[] {
  if (tags.length === 0) return [];
  const hidden = tags.length - IMPORT_CONFLICT_TAG_LIMIT;
  return [
    `conflicting tags: ${tags.slice(0, IMPORT_CONFLICT_TAG_LIMIT).join(", ")}${hidden > 0 ? ` (+${hidden} more)` : ""}`,
  ];
}

async function canUseAdminCreateOverride(
  interaction: ChatInputCommandInteraction,
): Promise<boolean> {
  if (canAdminBypass(interaction)) return true;
  return permissionService.canUseAnyTarget(
    ["link:create:other-user"],
    interaction,
  );
}

async function canUseAdminDeleteOverride(
  interaction: ChatInputCommandInteraction,
): Promise<boolean> {
  if (canAdminBypass(interaction)) return true;
  return permissionService.canUseAnyTarget(["link:delete:admin"], interaction);
}

async function canUseLinkEmbed(
  interaction: ChatInputCommandInteraction,
): Promise<boolean> {
  if (canAdminBypass(interaction)) return true;
  return permissionService.canUseAnyTarget(["link:embed"], interaction);
}

async function canUseLinkSyncClashperk(
  interaction: ChatInputCommandInteraction,
): Promise<boolean> {
  if (canAdminBypass(interaction)) return true;
  return permissionService.canUseAnyTarget(
    ["link:sync-clashperk"],
    interaction,
  );
}

export const Link: Command = {
  name: "link",
  description: "Manage local Discord-player links",
  options: [
    {
      name: "create",
      description: "Create a local player-tag link",
      type: ApplicationCommandOptionType.Subcommand,
      options: [
        {
          name: "player-tag",
          description:
            "Player tag(s), comma-separated, space-separated, or mixed-separated; with or without #",
          type: ApplicationCommandOptionType.String,
          required: true,
        },
        {
          name: "user",
          description: "Selected Discord user override (FWA Leader/Admin)",
          type: ApplicationCommandOptionType.User,
          required: false,
        },
      ],
    },
    {
      name: "delete",
      description: "Delete one or more local player-tag links",
      type: ApplicationCommandOptionType.Subcommand,
      options: [
        {
          name: "player-tag",
          description: "Player tag(s), comma-separated, space-separated, or mixed-separated; with or without #",
          type: ApplicationCommandOptionType.String,
          required: true,
        },
      ],
    },
    {
      name: "verify",
      description: "Verify, create, or recover ownership of a player tag",
      type: ApplicationCommandOptionType.Subcommand,
      options: [
        {
          name: LINK_STATUS_PLAYER_TAG_FIELD,
          description: "Player tag (with or without #)",
          type: ApplicationCommandOptionType.String,
          required: true,
        },
        {
          name: LINK_VERIFY_TOKEN_FIELD,
          description: "Player API token from the in-game settings",
          type: ApplicationCommandOptionType.String,
          required: true,
        },
      ],
    },
    {
      name: "status",
      description: "Show your linked accounts or one account's detailed trust state",
      type: ApplicationCommandOptionType.Subcommand,
      options: [
        {
          name: LINK_STATUS_PLAYER_TAG_FIELD,
          description: "Player tag (with or without #)",
          type: ApplicationCommandOptionType.String,
          required: false,
        },
      ],
    },
    {
      name: "list",
      description: "List linked players for a clan's current roster",
      type: ApplicationCommandOptionType.Subcommand,
      options: [
        {
          name: "clan-tag",
          description: "Clan tag (with or without #)",
          type: ApplicationCommandOptionType.String,
          required: true,
          autocomplete: true,
        },
        {
          name: "visibility",
          description: "Response visibility",
          type: ApplicationCommandOptionType.String,
          required: false,
          choices: [
            { name: "private", value: "private" },
            { name: "public", value: "public" },
          ],
        },
      ],
    },
    {
      name: "embed",
      description:
        "Post a reusable Link Account embed with self-service button",
      type: ApplicationCommandOptionType.Subcommand,
      options: [
        {
          name: "channel",
          description: "Target text channel for the Link Account embed",
          type: ApplicationCommandOptionType.Channel,
          required: true,
          channelTypes: [ChannelType.GuildText, ChannelType.GuildAnnouncement],
        },
      ],
    },
    {
      name: "sync-clashperk",
      description:
        "Import missing PlayerLink rows from a public ClashPerk Google Sheet",
      type: ApplicationCommandOptionType.Subcommand,
      options: [
        {
          name: "sheet-url",
          description: "Public Google Sheet URL (or sheet ID)",
          type: ApplicationCommandOptionType.String,
          required: true,
        },
      ],
    },
  ],
  run: async (
    _client: Client,
    interaction: ChatInputCommandInteraction,
    cocService: CoCService,
  ) => {
    if (!interaction.guildId) {
      await interaction.reply({
        ephemeral: true,
        content: "This command can only be used in a server.",
      });
      return;
    }

    const subcommand = interaction.options.getSubcommand(true);

    if (subcommand === "embed") {
      const allowed = await canUseLinkEmbed(interaction);
      if (!allowed) {
        await interaction.reply({
          ephemeral: true,
          content: "not_allowed: only admins can use /link embed.",
        });
        return;
      }

      const channel = interaction.options.getChannel("channel", true);
      const channelError = await validateLinkEmbedTargetChannel({
        interaction,
        channel,
      });
      if (channelError) {
        await interaction.reply({
          ephemeral: true,
          content: channelError,
        });
        return;
      }

      const modal = new ModalBuilder()
        .setCustomId(
          buildLinkEmbedSetupModalCustomId(interaction.user.id, channel.id),
        )
        .setTitle(LINK_EMBED_SETUP_MODAL_TITLE)
        .addComponents(
          new ActionRowBuilder<TextInputBuilder>().addComponents(
            new TextInputBuilder()
              .setCustomId(LINK_EMBED_TITLE_FIELD)
              .setLabel("Embed Title")
              .setStyle(TextInputStyle.Short)
              .setRequired(true)
              .setMaxLength(EMBED_TITLE_LIMIT),
          ),
          new ActionRowBuilder<TextInputBuilder>().addComponents(
            new TextInputBuilder()
              .setCustomId(LINK_EMBED_DESCRIPTION_FIELD)
              .setLabel("Embed Description")
              .setStyle(TextInputStyle.Paragraph)
              .setRequired(true)
              .setMaxLength(LINK_EMBED_MODAL_DESCRIPTION_MAX),
          ),
          new ActionRowBuilder<TextInputBuilder>().addComponents(
            new TextInputBuilder()
              .setCustomId(LINK_EMBED_IMAGE_URL_FIELD)
              .setLabel("Image URL")
              .setStyle(TextInputStyle.Short)
              .setRequired(false)
              .setMaxLength(512),
          ),
          new ActionRowBuilder<TextInputBuilder>().addComponents(
            new TextInputBuilder()
              .setCustomId(LINK_EMBED_THUMBNAIL_URL_FIELD)
              .setLabel("Thumbnail URL")
              .setStyle(TextInputStyle.Short)
              .setRequired(false)
              .setMaxLength(512),
          ),
        );

      await interaction.showModal(modal);
      return;
    }

    await interaction.deferReply({ ephemeral: subcommand === "verify" || subcommand === "status" });

    if (subcommand === "create") {
      const rawTag = interaction.options.getString("player-tag", true);
      const parsedTags = parseFreeFormPlayerTags(rawTag);
      const validTags = getUniqueValidPlayerTags(parsedTags);
      const invalidTags = getUniqueInvalidPlayerTags(parsedTags);
      if (validTags.length === 0) {
        await interaction.editReply(
          "invalid_tag: use Clash tags with characters `PYLQGRJCUV0289`.",
        );
        return;
      }

      const requestedUser = interaction.options.getUser("user", false);
      const targetDiscordUserId = requestedUser?.id ?? interaction.user.id;
      const isSelfCreate = targetDiscordUserId === interaction.user.id;
      if (!isSelfCreate) {
        const allowed = await canUseAdminCreateOverride(interaction);
        if (!allowed) {
          await interaction.editReply(
            "not_allowed: only admins or FWA Leaders can create links for another Discord user.",
          );
          return;
        }
      }

      if (validTags.length === 1 && invalidTags.length === 0) {
        const result = await createPlayerLink({
          playerTag: validTags[0],
          targetDiscordUserId,
          selfService: isSelfCreate,
        });

        await interaction.editReply(
          formatLinkCreateResultMessage({
            outcome: result.outcome,
            playerTag: result.playerTag,
            existingDiscordUserId: result.existingDiscordUserId,
            targetDiscordUserId,
            isSelfCreate,
          }),
        );
        return;
      }

      const resultLines: string[] = [];
      for (const playerTag of validTags) {
        const result = await createPlayerLink({
          playerTag,
          targetDiscordUserId,
          selfService: isSelfCreate,
        });
        resultLines.push(
          formatLinkCreateResultMessage({
            outcome: result.outcome,
            playerTag: result.playerTag,
            existingDiscordUserId: result.existingDiscordUserId,
            targetDiscordUserId,
            isSelfCreate,
          }),
        );
      }
      for (const invalidTag of invalidTags) {
        resultLines.push(`invalid_tag: ${invalidTag} is not a valid Clash tag.`);
      }

      await interaction.editReply(resultLines.join("\n"));
      return;
    }

    if (subcommand === "delete") {
      const rawTag = interaction.options.getString("player-tag", true);
      const parsedTags = parseFreeFormPlayerTags(rawTag);
      const validTags = getUniqueValidPlayerTags(parsedTags);
      const invalidTags = getUniqueInvalidPlayerTags(parsedTags);
      if (validTags.length === 0 && invalidTags.length === 0) {
        await interaction.editReply(
          "invalid_tag: use Clash tags with characters `PYLQGRJCUV0289`.",
        );
        return;
      }

      const canDeleteAny = await canUseAdminDeleteOverride(interaction);
      const deleted: string[] = [];
      const notLinked: string[] = [];
      const unauthorized: string[] = [];
      const ownershipChanged: string[] = [];

      for (const playerTag of validTags) {
        const result = await deletePlayerLink({
          playerTag,
          requestingDiscordUserId: interaction.user.id,
          allowAdminDelete: canDeleteAny,
        });

        if (result.outcome === "deleted") {
          deleted.push(result.playerTag);
          continue;
        }
        if (result.outcome === "not_found") {
          notLinked.push(result.playerTag);
          continue;
        }
        if (result.outcome === "not_owner") {
          unauthorized.push(result.playerTag);
          continue;
        }
        if (result.outcome === "concurrent_change") {
          ownershipChanged.push(result.playerTag);
          continue;
        }
        invalidTags.push(result.playerTag);
      }

      await interaction.editReply(
        buildLinkDeleteSummaryLines({
          deleted,
          notLinked,
          invalid: invalidTags,
          unauthorized,
          ownershipChanged,
        }).join("\n"),
      );
      return;
    }

    if (subcommand === "verify") {
      const rawTag = interaction.options.getString(LINK_STATUS_PLAYER_TAG_FIELD, true);
      const token = interaction.options.getString(LINK_VERIFY_TOKEN_FIELD, true);
      const verificationService = new PlayerLinkVerificationService(cocService);
      const result = await verificationService.verifyPlayerToken({
        playerTag: rawTag,
        discordUserId: interaction.user.id,
        token,
        discordUsername: interaction.user.username,
      });

      if (result.outcome === "verified") {
        await interaction.editReply(
          `verified: ${result.playerTag} is linked to you with verified ownership.`,
        );
        return;
      }
      if (result.outcome === "invalid_tag") {
        await interaction.editReply(
          "invalid_tag: use Clash tags with characters `PYLQGRJCUV0289`.",
        );
        return;
      }
      if (result.outcome === "invalid_user") {
        await interaction.editReply(
          "invalid_user: expected a Discord user.",
        );
        return;
      }
      if (result.outcome === "concurrent_change") {
        await interaction.editReply(`ownership_changed: ${result.playerTag} changed during verification. Run /link verify again to confirm the current owner.`);
        return;
      }
      if (result.outcome === "service_error") {
        await interaction.editReply(
          `verification_failed: ${result.playerTag} could not be verified right now.`,
        );
        return;
      }
      await interaction.editReply(
        `invalid_token: ${result.playerTag} could not be verified.`,
      );
      return;
    }

    if (subcommand === "status") {
      const rawTag = interaction.options.getString(LINK_STATUS_PLAYER_TAG_FIELD, false);
      if (rawTag) {
        const result = await buildLinkStatusMessage({
          discordUserId: interaction.user.id,
          playerTag: rawTag,
        });
        await interaction.editReply(result);
        return;
      }

      const links = await getPlayerLinksForDiscordUserWithTrust({
        discordUserId: interaction.user.id,
      });
      await interaction.editReply({
        ...buildLinkStatusListPayload({
          links,
          guildId: interaction.guildId,
          userId: interaction.user.id,
          page: 0,
        }),
      });
      return;
    }

    if (subcommand === "sync-clashperk") {
      const allowed = await canUseLinkSyncClashperk(interaction);
      if (!allowed) {
        await interaction.editReply(
          "not_allowed: only admins can use /link sync-clashperk.",
        );
        return;
      }

      const sheetUrl = interaction.options.getString("sheet-url", true);
      const syncService = new PlayerLinkSyncService();
      const result = await syncService.syncFromPublicGoogleSheet(sheetUrl);

      await interaction.editReply(
        [
          `sync_complete: inserted ${result.insertedCount} new link(s).`,
          `updated existing links: ${result.updatedCount}`,
          `unchanged existing links skipped: ${result.unchangedCount}`,
          `eligible rows: ${result.eligibleRowCount}`,
          `duplicate sheet tags skipped: ${result.duplicateTagCount}`,
          `rows missing Tag, ID, or Username skipped: ${result.missingRequiredCount}`,
          `invalid tags skipped: ${result.invalidTagCount}`,
          `invalid discord ids skipped: ${result.invalidDiscordUserIdCount}`,
          `conflicting links left unchanged: ${result.conflictCount}`,
          ...formatImportConflictTags(result.conflictTags),
        ].join("\n"),
      );
      return;
    }

    const rawClanTag = interaction.options.getString("clan-tag", true);
    const normalizedClanTag = normalizeClanTag(rawClanTag);
    if (!normalizedClanTag) {
      await interaction.editReply(
        "invalid_tag: use Clash tags with characters `PYLQGRJCUV0289`.",
      );
      return;
    }

    const result = await buildLinkListView({
      interaction,
      clanTag: normalizedClanTag,
      commandUserId: interaction.user.id,
      sortMode: LINK_LIST_DEFAULT_SORT_MODE,
    });
    if (!result.ok) {
      await interaction.editReply(result.message);
      return;
    }

    const packed = packDiscordEmbeds(result.payload.embeds);
    if (!packed.ok) {
      await interaction.editReply({ content: `link_list_too_large: unable to render complete list (${packed.reason}).`, embeds: [], components: [] });
      return;
    }
    await deliverDiscordEmbedMessages({
      packed,
      ephemeral: false,
      components: result.payload.components,
      sendFirst: ({ ephemeral: _ephemeral, ...payload }) => interaction.editReply({ ...payload, content: null }),
      sendFollowup: (payload) => interaction.followUp(payload),
    });
  },
  autocomplete: async (interaction: AutocompleteInteraction) => {
    const focused = interaction.options.getFocused(true);
    if (focused.name !== "clan-tag") {
      await interaction.respond([]);
      return;
    }

    const query = String(focused.value ?? "")
      .trim()
      .toUpperCase()
      .replace(/^#/, "");
    const tracked = await prisma.trackedClan.findMany({
      orderBy: { createdAt: "asc" },
      select: { name: true, tag: true },
    });

    const choices = tracked
      .map((row) => {
        const normalized = normalizeClanTag(row.tag).replace(/^#/, "");
        const title = row.name?.trim()
          ? `${row.name.trim()} (#${normalized})`
          : `#${normalized}`;
        return { name: title.slice(0, 100), value: normalized };
      })
      .filter(
        (choice) =>
          choice.value.toLowerCase().includes(query.toLowerCase()) ||
          choice.name.toLowerCase().includes(query.toLowerCase()),
      )
      .slice(0, 25);
    await interaction.respond(choices);
  },
};



