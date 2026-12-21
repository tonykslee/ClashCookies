import {
  ActionRowBuilder,
  ApplicationCommandOptionType,
  AutocompleteInteraction,
  ButtonBuilder,
  ButtonInteraction,
  ButtonStyle,
  ChatInputCommandInteraction,
  Client,
  ComponentType,
  EmbedBuilder,
} from "discord.js";
import { Command } from "../Command";
import { formatError } from "../helper/formatError";
import { buildClanProfileMarkdownLink } from "../helper/clanProfileLink";
import { normalizeClashTagBareInput } from "../helper/clashTag";
import { safeReply } from "../helper/safeReply";
import { prisma } from "../prisma";
import {
  buildAccountDisplayRowText,
  buildAccountDisplayRows,
  resolveTownHallEmojiMap,
} from "../services/AccountDisplayService";
import { getTrackedClanAutocompleteChoices } from "../services/TrackedClanAutocompleteService";
import { ActivityService } from "../services/ActivityService";
import { CoCService } from "../services/CoCService";
import { runWithCoCQueueContext } from "../services/CoCQueueContext";
import {
  normalizeClanTag,
  normalizeDiscordUserId,
  normalizePlayerTag,
} from "../services/PlayerLinkService";
import {
  autocompleteSyncTimeZones,
  normalizeSyncTimeZone,
} from "../services/syncTimeZone";
import { playerCurrentService } from "../services/PlayerCurrentService";
import { FwaClanMembersSyncService } from "../services/fwa-feeds/FwaClanMembersSyncService";
import {
  addCwlClanTagsForSeason,
  ensureAndHydrateCwlTrackedClanMetadataForSeason,
  listCwlTrackedClansForSeason,
  removeTrackedClanTagFromRegistries,
  resolveCurrentCwlSeasonKey,
  type TrackedClanRegistryType,
} from "../services/CwlRegistryService";
import {
  buildRaidTrackedClanListLines,
  getRaidTrackedClanJoinTypeEmoji,
  listRaidTrackedClansForDisplay,
  parseRaidTrackedClanTagsInput,
  normalizeRaidTrackedClanTag,
  refreshRaidTrackedClansMetadata,
  upsertRaidTrackedClansForTags,
} from "../services/RaidTrackedClanService";
import {
  buildFwaTrackedClanMinimalListRender,
  listFwaClanMemberCountsForTags,
  listFwaTrackedClansForDisplay,
  loadFwaTrackedClanMinimalListState,
  listCwlTrackedClansForDetailedDisplay,
  observeCwlTrackedClanSpinStatusWithQueueContext,
  formatCwlLeagueMinimalDisplayResolved,
  formatCwlLeagueEmojiResolved,
  resolveCwlTrackedClanEmojiTokens,
  refreshCwlTrackedClanDetailedDisplayWithQueueContext,
  formatCwlSpinStatusEmojiResolved,
  type CwlTrackedClanEmojiTokens,
  type CwlTrackedClanDetailedDisplayRow,
} from "../services/TrackedClanListService";
import {
  loadTrackedClanLeadersView,
  refreshTrackedClanLeadersWithQueueContext,
  type TrackedClanLeadersClan,
  type TrackedClanLeadersRegistry,
  type TrackedClanLeadersSection,
  type TrackedClanLeadersView,
} from "../services/TrackedClanLeadersService";
import {
  listTrackedClanRepTagsForClanTags,
  listTrackedClanRepDisplayRowsForClanTags,
  listTrackedClanRepPlayerTags,
  listTrackedClanRepTimeRowsForClanTags,
  parseTrackedClanRepTagsInput,
  hasTrackedClanRepAssignmentForDiscordUserId,
  addTrackedClanRepForClan,
  removeTrackedClanRepForClan,
  upsertTrackedClanRepUserTimezone,
  autocompleteTrackedClanRepTimezoneUserChoices,
  replaceTrackedClanRepsForClan,
} from "../services/TrackedClanRepService";
import {
  REP_ROLE_UNSAFE_MESSAGES,
  assessRepRoleSafety,
  findClanUsingRoleAsRepRole,
  findRepRoleConflict,
  formatRepRoleReconcileSummary,
  formatRepRoleReleaseSummary,
  getConfiguredGuildId,
  listDiscordUserIdsForPlayerTags,
  noteRepRoleStateChanged,
  runRepRoleTransition,
  reconcileRepRoles,
  reconcileRepRolesForUser,
  releaseRepRole,
  snapshotRepRoleForRelease,
} from "../services/TrackedClanRepRoleSyncService";
import { toFailureTelemetry } from "../services/telemetry/ingest";
import { createCurrentWarRowIfMissing } from "../services/ActiveWarIdentityReconciliationService";
import { upsertTrackedClanGuildConfig } from "../services/TrackedClanGuildConfigService";

const CUSTOM_EMOJI_PATTERN = /^<(a?):([A-Za-z0-9_]+):(\d+)>$/;
const SHORTCODE_EMOJI_PATTERN = /^:([A-Za-z0-9_]+):$/;
const INVALID_TIMEZONE_MESSAGE =
  "Invalid timezone. Use a valid IANA timezone like America/New_York, or a supported US alias like EST, EDT, PST, or PDT.\nReference: https://en.wikipedia.org/wiki/List_of_tz_database_time_zones";

function sanitizeDisplayText(input: unknown): string | null {
  const normalized = String(input ?? "")
    .replace(/\s+/g, " ")
    .trim();
  return normalized.length > 0 ? normalized : null;
}

function normalizeClanShortNameInput(input: string): string | null {
  const normalized = input.trim().toUpperCase();
  return normalized.length > 0 ? normalized : null;
}

function normalizeTrackedClanRepTimezoneUserInput(input: string): string | null {
  const trimmed = String(input ?? "").trim();
  if (!trimmed) return null;
  const mentionMatch = trimmed.match(/^<@!?(\d{15,22})>$/);
  return normalizeDiscordUserId(mentionMatch?.[1] ?? trimmed);
}

function paginateTextLines(lines: string[]): string[] {
  const pages: string[] = [];
  const maxChars = 3900;
  let current: string[] = [];
  let currentLength = 0;

  for (const line of lines) {
    const nextLength = currentLength + (current.length > 0 ? 1 : 0) + line.length;
    if (current.length > 0 && nextLength > maxChars) {
      pages.push(current.join("\n"));
      current = [line];
      currentLength = line.length;
      continue;
    }

    current.push(line);
    currentLength = nextLength;
  }

  if (current.length > 0) {
    pages.push(current.join("\n"));
  }

  return pages;
}

/** Purpose: re-evaluate rep role membership for the Discord user(s) linked to one rep account; never blocks the command. */
async function syncRepRoleForPlayerTagBestEffort(client: Client, playerTag: string): Promise<void> {
  try {
    noteRepRoleStateChanged();
    for (const discordUserId of await listDiscordUserIdsForPlayerTags([playerTag])) {
      await reconcileRepRolesForUser(client, { discordUserId });
    }
  } catch (error) {
    console.error(`[tracked-clan] event=rep_role_sync_failed player_tag=${playerTag} error=${formatError(error)}`);
  }
}

function buildTrackedClanBlock(clan: {
  name: string | null;
  tag: string;
  loseStyle: string;
  mailChannelId: string | null;
  logChannelId: string | null;
  leaderChannelId: string | null;
  chatChannelId?: string | null;
  clanRoleId: string | null;
  leadRoleId: string | null;
  repRoleId?: string | null;
  clanBadge: string | null;
  shortName: string | null;
  repPlayerTags?: string[];
}): string {
  const title = buildClanProfileMarkdownLink(clan.name, clan.tag);
  const clanTag = normalizeClanTag(clan.tag);
  const label = clan.name && clanTag ? `**${title}** \`${clanTag}\`` : `**${title}**`;
  const mailChannel = clan.mailChannelId ? `<#${clan.mailChannelId}>` : "not set";
  const logChannel = clan.logChannelId ? `<#${clan.logChannelId}>` : "not set";
  const leaderChannel = clan.leaderChannelId ? `<#${clan.leaderChannelId}>` : "not set";
  const chatChannel = clan.chatChannelId ? `<#${clan.chatChannelId}>` : "not set";
  const clanRole = clan.clanRoleId ? `<@&${clan.clanRoleId}>` : "not set";
  const leadRole = clan.leadRoleId ? `<@&${clan.leadRoleId}>` : "not set";
  const repRole = clan.repRoleId ? `<@&${clan.repRoleId}>` : "not set";
  const clanBadge = clan.clanBadge ?? "not set";
  const shortName = clan.shortName ?? "not set";
  const repPlayerTags = clan.repPlayerTags ?? [];
  const reps = repPlayerTags.length > 0 ? `\`${repPlayerTags.join(", ")}\`` : "not set";
  return [
    label,
    `shortName: ${shortName}`,
    `lose-style: ${clan.loseStyle}`,
    `mailChannel: ${mailChannel}`,
    `logChannel: ${logChannel}`,
    `leaderChannel: ${leaderChannel}`,
    `chatChannel: ${chatChannel}`,
    `clanRole: ${clanRole}`,
    `leadRole: ${leadRole}`,
    `repRole: ${repRole}`,
    `clanBadge: ${clanBadge}`,
    `reps: ${reps}`,
  ].join("\n");
}

function buildRosterTitleMarkdownLink(title: string | null, url: string | null): string {
  const normalizedTitle = String(title ?? "").replace(/\s+/g, " ").trim();
  if (!normalizedTitle) return "Roster";
  const normalizedUrl = String(url ?? "").trim();
  if (!normalizedUrl) return normalizedTitle;
  return `[${normalizedTitle}](<${normalizedUrl}>)`;
}

function buildCwlTrackedClanBlock(
  clan: CwlTrackedClanDetailedDisplayRow,
  emojiTokens: CwlTrackedClanEmojiTokens,
): string {
  const title = buildClanProfileMarkdownLink(clan.name, clan.tag);
  const clanTag = normalizeClanTag(clan.tag);
  const leagueEmoji = formatCwlLeagueEmojiResolved(clan.leagueLabel, emojiTokens) ?? "-";
  const label = clan.name && clanTag ? `**${title}** \`${clanTag}\` ${leagueEmoji}` : `**${title}** ${leagueEmoji}`;
  const rosterText = clan.rosterTitle
    ? buildRosterTitleMarkdownLink(clan.rosterTitle, clan.rosterPostedMessageUrl)
    : "none";
  const currentClanMemberCount = clan.currentClanMemberCount === null ? "—" : String(clan.currentClanMemberCount);
  return [
    label,
    `Spin status: ${formatCwlSpinStatusEmojiResolved(clan.spinStatus, emojiTokens)}`,
    `Members: ${clan.observedCwlRosterCount} CWL / ${currentClanMemberCount} clan`,
    `Roster: ${rosterText}`,
  ].join("\n");
}

function buildCwlTrackedClanMinimalLine(
  clan: CwlTrackedClanDetailedDisplayRow & { currentClanMemberCount: number | null },
  emojiTokens: CwlTrackedClanEmojiTokens,
): string {
  const title = buildClanProfileMarkdownLink(clan.name, clan.tag);
  const clanTag = normalizeClanTag(clan.tag);
  const leagueDisplay = formatCwlLeagueMinimalDisplayResolved(clan.leagueLabel, emojiTokens);
  const spinEmoji = formatCwlSpinStatusEmojiResolved(clan.spinStatus, emojiTokens);
  const memberCountText = formatTrackedClanMemberCount(clan.currentClanMemberCount);
  const prefix = leagueDisplay;
  return clan.name && clanTag
    ? `${prefix} | ${title} \`${clanTag}\` | ${spinEmoji} | ${memberCountText}`
    : `${prefix} | ${title} | ${spinEmoji} | ${memberCountText}`;
}

function buildCwlTrackedClanListComponents(
  prefix: string,
  page: number,
  totalPages: number,
  refreshing: boolean,
  paginated: boolean,
) {
  const rows: ActionRowBuilder<ButtonBuilder>[] = [];
  if (paginated && totalPages > 1) {
    rows.push(buildTrackedClanListRow(prefix, page, totalPages, refreshing));
  }
  rows.push(buildTrackedClanSummaryRefreshRow(prefix, refreshing));
  return rows;
}

function paginateTrackedClanBlocks(blocks: string[]): string[] {
  const pages: string[] = [];
  const maxChars = 3900;
  let current = "";

  for (const block of blocks) {
    if (current.length === 0) {
      current = block;
      continue;
    }

    const candidate = `${current}\n\n${block}`;
    if (candidate.length <= maxChars) {
      current = candidate;
      continue;
    }

    pages.push(current);
    current = block;
  }

  if (current.length > 0) {
    pages.push(current);
  }

  return pages;
}

function buildTrackedClanListEmbed(total: number, pageContent: string, page: number, pages: number) {
  return new EmbedBuilder()
    .setTitle(`Tracked Clans (${total})`)
    .setDescription(pageContent)
    .setColor(0x57f287)
    .setFooter({ text: `Page ${page + 1}/${pages}` });
}

function buildTrackedClanSectionEmbed(title: string, total: number, description: string) {
  return new EmbedBuilder()
    .setTitle(`Tracked Clans (${title}) (${total})`)
    .setDescription(description)
    .setColor(0x57f287);
}

function buildCwlTrackedClanListEmbed(
  total: number,
  season: string,
  pageContent: string,
  page: number,
  pages: number
) {
  return new EmbedBuilder()
    .setTitle(`Tracked Clans (CWL ${season}) (${total})`)
    .setDescription(pageContent)
    .setColor(0xfee75c)
    .setFooter({ text: `Page ${page + 1}/${pages}` });
}

function buildCwlTrackedClanSeamlessEmbeds(total: number, season: string, pageContents: string[]): EmbedBuilder[] {
  return pageContents.map((pageContent, index) => {
    const embed = new EmbedBuilder()
      .setDescription(pageContent)
      .setColor(0xfee75c);
    if (index === 0) {
      embed.setTitle(`Tracked Clans (CWL ${season}) (${total})`);
    }
    return embed;
  });
}

function buildRaidTrackedClanListEmbed(
  total: number,
  pageContent: string,
  page: number,
  pages: number,
) {
  return new EmbedBuilder()
    .setTitle(`Tracked Clans (RAIDS) (${total})`)
    .setDescription(pageContent)
    .setColor(0x5865f2)
    .setFooter({ text: `Page ${page + 1}/${pages}` });
}

function buildTrackedClanListRow(
  prefix: string,
  page: number,
  totalPages: number,
  disabled = false,
) {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(`${prefix}:prev`)
      .setLabel("Previous")
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(disabled || page <= 0),
    new ButtonBuilder()
      .setCustomId(`${prefix}:next`)
      .setLabel("Next")
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(disabled || page >= totalPages - 1)
  );
}

function buildRaidTrackedClanRefreshRow(prefix: string, refreshing: boolean) {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(`${prefix}:refresh`)
      .setEmoji("🔄")
      .setLabel(refreshing ? "Refreshing..." : "Refresh")
      .setStyle(ButtonStyle.Primary)
      .setDisabled(refreshing),
  );
}

function buildRaidTrackedClanListComponents(
  prefix: string,
  page: number,
  totalPages: number,
  refreshing: boolean,
) {
  const rows: ActionRowBuilder<ButtonBuilder>[] = [];
  if (totalPages > 1) {
    rows.push(buildTrackedClanListRow(prefix, page, totalPages, refreshing));
  }
  rows.push(buildRaidTrackedClanRefreshRow(prefix, refreshing));
  return rows;
}

function buildTrackedClanSummaryRefreshRow(prefix: string, refreshing: boolean) {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(`${prefix}:refresh`)
      .setEmoji("🔄")
      .setLabel(refreshing ? "Refreshing..." : "Refresh")
      .setStyle(ButtonStyle.Primary)
      .setDisabled(refreshing),
  );
}

function buildTrackedClanSummaryRefreshComponents(prefix: string, refreshing: boolean) {
  return [buildTrackedClanSummaryRefreshRow(prefix, refreshing)];
}

function formatTrackedClanMemberCount(memberCount: number | null): string {
  return memberCount === null ? "\u2014 👥" : `${memberCount} 👥`;
}

function buildTrackedClanSummaryLine(clan: {
  name: string | null;
  tag: string;
  memberCount: number | null;
}): string {
  const title = buildClanProfileMarkdownLink(clan.name, clan.tag);
  const clanTag = normalizeClanTag(clan.tag);
  const memberCountText = formatTrackedClanMemberCount(clan.memberCount);
  return clan.name && clanTag
    ? `- ${title} \`${clanTag}\` | ${memberCountText}`
    : `- ${title} | ${memberCountText}`;
}

function buildRaidTrackedClanSummaryLine(clan: {
  clanTag: string;
  clanName: string | null;
  upgrades: number | null;
  joinType: "open" | "inviteOnly" | "closed" | null;
  memberCount: number | null;
}): string {
  const clanTag = normalizeRaidTrackedClanTag(clan.clanTag) || clan.clanTag;
  const upgradesText = clan.upgrades === null ? "\u2014" : String(clan.upgrades);
  const emoji = getRaidTrackedClanJoinTypeEmoji(clan.joinType);
  const title = buildClanProfileMarkdownLink(
    `${clan.clanName ?? clanTag} | ${upgradesText}`,
    clan.clanTag,
  );
  return `- ${emoji} ${title} \`${clanTag}\` | ${formatTrackedClanMemberCount(clan.memberCount)}`;
}

function buildCombinedTrackedClanListDescription(sections: Array<{ title: string; lines: string[] }>) {
  return sections.map((section) => [`**${section.title}**`, ...section.lines].join("\n")).join("\n\n");
}

function buildCombinedTrackedClanListEmbed(total: number, description: string) {
  return new EmbedBuilder()
    .setTitle(`Tracked Clans (All Types) (${total})`)
    .setDescription(description)
    .setColor(0x57f287);
}

function escapeTrackedClanLeaderPlayerName(input: string): string {
  return String(input ?? "")
    .replace(/\\/g, "\\\\")
    .replace(/([`*_{}[\]()#+\-.!|>~])/g, "\\$1");
}

const TRACKED_CLAN_LEADER_FRESHNESS_LABEL: Record<TrackedClanLeadersClan["freshness"], string> = {
  CURRENT: "CURRENT",
  STALE: "STALE",
  REFRESH_FAILED: "REFRESH FAILED",
  UNAVAILABLE: "UNAVAILABLE",
};

function formatTrackedClanLeaderStatus(
  freshness: TrackedClanLeadersClan["freshness"],
  observedAt: Date | null,
  timestampLabel: "updated" | "oldest" = "updated",
): string {
  const observedAtUnix = observedAt ? Math.floor(observedAt.getTime() / 1000) : null;
  const timestamp = observedAtUnix ? ` <t:${observedAtUnix}:R>` : "";
  if (freshness === "CURRENT") return `CURRENT — ${timestampLabel} update${timestamp}`;
  if (freshness === "STALE") return `STALE — ${timestampLabel} persisted roster${timestamp}`;
  if (freshness === "REFRESH_FAILED") {
    return `REFRESH FAILED — ${timestampLabel} persisted roster not confirmed current${timestamp}`;
  }
  return "UNAVAILABLE — no persisted current roster data";
}

function formatTrackedClanLeadersSectionStatus(section: TrackedClanLeadersSection): string {
  const oldestObservedAt = section.clans
    .map((clan) => clan.observedAt)
    .filter((observedAt): observedAt is Date => observedAt instanceof Date && Number.isFinite(observedAt.getTime()))
    .sort((left, right) => left.getTime() - right.getTime())[0] ?? null;
  const counts = new Map<TrackedClanLeadersClan["freshness"], number>();
  for (const clan of section.clans) counts.set(clan.freshness, (counts.get(clan.freshness) ?? 0) + 1);

  if (counts.size === 1) {
    const freshness = section.clans[0]?.freshness ?? "UNAVAILABLE";
    return formatTrackedClanLeaderStatus(freshness, oldestObservedAt, "oldest");
  }

  const countText = (Object.keys(TRACKED_CLAN_LEADER_FRESHNESS_LABEL) as Array<TrackedClanLeadersClan["freshness"]>)
    .filter((freshness) => counts.has(freshness))
    .map((freshness) => `${TRACKED_CLAN_LEADER_FRESHNESS_LABEL[freshness]} ${counts.get(freshness)}`)
    .join(", ");
  const oldestTimestamp = oldestObservedAt ? ` — oldest observation <t:${Math.floor(oldestObservedAt.getTime() / 1000)}:R>` : "";
  return `MIXED — ${countText}${oldestTimestamp}`;
}

function buildTrackedClanLeadersClanLines(clan: TrackedClanLeadersClan, warning: boolean): string[] {
  const title = buildClanProfileMarkdownLink(clan.name, clan.clanTag);
  const badge = clan.clanBadge ?? clan.registryIcon;
  const league = clan.leagueLabel ? ` | ${escapeTrackedClanLeaderPlayerName(clan.leagueLabel)}` : "";
  const lines = [`${warning ? "⚠️ " : ""}${badge} ${title} \`${clan.clanTag}\`${league}`];

  if (clan.freshness === "UNAVAILABLE") {
    lines.push("Roster unavailable — roster data cannot establish current leadership.");
    return lines;
  }

  if (clan.leaderGroups.length === 0) {
    lines.push(
      clan.freshness === "CURRENT"
        ? "No current leader/co-leader accounts found."
        : "No qualifying accounts in the persisted roster snapshot.",
    );
    return lines;
  }

  for (const group of clan.leaderGroups) {
    const accounts = group.accounts
      .map(
        (account) =>
          `${account.role === "leader" ? "👑 " : ""}${escapeTrackedClanLeaderPlayerName(account.playerName)} \`${account.playerTag}\``,
      )
      .join("; ");
    if (group.discordUserId) {
      lines.push(`<@${group.discordUserId}> — ${accounts}`);
      continue;
    }
    for (const account of group.accounts) {
      lines.push(
        `${account.role === "leader" ? "👑 " : ""}${escapeTrackedClanLeaderPlayerName(account.playerName)} \`${account.playerTag}\``,
      );
    }
  }

  return lines;
}

function splitTrackedClanLeadersClanUnits(clan: TrackedClanLeadersClan, warning: boolean): string[] {
  const maxChars = 3600;
  const lines = buildTrackedClanLeadersClanLines(clan, warning);
  const clanHeader = lines[0] ?? `${clan.registryIcon} ${clan.clanTag}`;
  const body = lines.slice(1);
  const chunks: string[] = [];
  let currentBody: string[] = [];
  let currentLength = clanHeader.length;

  for (const line of body) {
    const nextLength = currentLength + 1 + line.length;
    if (currentBody.length > 0 && nextLength > maxChars) {
      chunks.push(`${clanHeader}\n${currentBody.join("\n")}`);
      currentBody = [];
      currentLength = `${clanHeader} (continued)`.length;
    }
    currentBody.push(line);
    currentLength += 1 + line.length;
  }
  if (currentBody.length > 0 || chunks.length === 0) {
    const title = chunks.length > 0 ? `${clanHeader} (continued)` : clanHeader;
    chunks.push(`${title}${currentBody.length > 0 ? `\n${currentBody.join("\n")}` : ""}`);
  }
  return chunks;
}

export function buildTrackedClanLeadersPages(view: TrackedClanLeadersView): string[] {
  const pages: string[] = [];
  let current = "";
  let currentRegistry: TrackedClanLeadersRegistry | null = null;
  for (const section of view.sections) {
    const sectionHeader = `**${section.registry}**\nStatus: ${formatTrackedClanLeadersSectionStatus(section)}`;
    const mixedFreshness = new Set(section.clans.map((clan) => clan.freshness)).size > 1;
    for (const clan of section.clans) {
      const clanUnits = splitTrackedClanLeadersClanUnits(clan, mixedFreshness && clan.freshness !== "CURRENT");
      for (const clanUnit of clanUnits) {
        const includeSectionHeader = currentRegistry !== section.registry || current.length === 0;
        const nextUnit = includeSectionHeader ? `${sectionHeader}\n${clanUnit}` : clanUnit;
        const candidate = current ? `${current}\n\n${nextUnit}` : nextUnit;
        if (current && candidate.length > 3900) {
          pages.push(current);
          current = `${sectionHeader}\n${clanUnit}`;
        } else {
          current = candidate;
        }
        currentRegistry = section.registry;
      }
    }
  }
  if (current) pages.push(current);
  return pages.length > 0 ? pages : ["No tracked clans in the database."];
}

function buildTrackedClanLeadersEmbed(view: TrackedClanLeadersView, pages: string[], page: number) {
  return new EmbedBuilder()
    .setTitle(`Tracked Clan Leaders (${view.totalClanCount})`)
    .setDescription(pages[page] ?? pages[0] ?? "")
    .setColor(0x57f287)
    .setFooter({ text: `Page ${page + 1}/${pages.length}` });
}

function buildTrackedClanLeadersComponents(prefix: string, page: number, pages: number, refreshing: boolean) {
  const rows: ActionRowBuilder<ButtonBuilder>[] = [];
  if (pages > 1) rows.push(buildTrackedClanListRow(prefix, page, pages, refreshing));
  rows.push(
    new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(`${prefix}:refresh`)
        .setEmoji("🔄")
        .setLabel(refreshing ? "Refreshing Leaders..." : "Refresh Leaders")
        .setStyle(ButtonStyle.Primary)
        .setDisabled(refreshing),
    ),
  );
  return rows;
}

function formatTagListForSummary(tags: string[]): string {
  if (tags.length <= 0) return "none";
  return tags.join(", ");
}

type TrackedClanRepResolvedIdentity = {
  playerTag: string;
  playerName: string | null;
  discordUserId: string | null;
  discordMention: string | null;
};

type TrackedClanRepIdentitySource = "player_current" | "player_link" | "player_activity" | "coc" | "tag";

type TrackedClanRepResolvedIdentityWithSource = TrackedClanRepResolvedIdentity & {
  source: TrackedClanRepIdentitySource;
};

type TrackedClanRepIdentityLookupOptions = {
  guildId: string | null;
  playerTag: string;
  cocService?: CoCService | null;
  allowLiveLookup: boolean;
};

type TrackedClanRepAutocompleteIdentityRow = {
  playerTag: string;
  playerName: string | null;
  discordUserId: string | null;
};

type TrackedClanRepListDisplayRow = Awaited<ReturnType<typeof buildAccountDisplayRows>>[number];

const TRACKED_CLAN_REP_AUTOCOMPLETE_TAG_BODY_REGEX = /^[PYLQGRJCUV0289]+$/;

function formatDiscordMention(discordUserId: string | null): string | null {
  return discordUserId ? `<@${discordUserId}>` : null;
}

function formatTrackedClanRepIdentityLabel(identity: Pick<TrackedClanRepResolvedIdentity, "playerName" | "playerTag">): string {
  const playerName = sanitizeDisplayText(identity.playerName);
  const playerTag = normalizePlayerTag(identity.playerTag) || identity.playerTag;
  return playerName ? `${playerName} (${playerTag})` : playerTag;
}

function formatTrackedClanRepOutcomeLine(outcome: string): string {
  if (outcome === "created") return "Rep assignment added";
  if (outcome === "already_exists") return "Rep assignment already existed";
  if (outcome === "removed") return "Rep assignment removed";
  if (outcome === "not_found") return "Rep assignment was not assigned";
  if (outcome === "clan_not_found") return "Tracked clan not found";
  return "Updated";
}

function normalizeTrackedClanRepAutocompleteNameQuery(input: string): string {
  return sanitizeDisplayText(input)?.toLowerCase() ?? "";
}

function normalizeTrackedClanRepAutocompleteTagQuery(input: string): string {
  const normalized = normalizeClashTagBareInput(input).toUpperCase();
  return TRACKED_CLAN_REP_AUTOCOMPLETE_TAG_BODY_REGEX.test(normalized) ? normalized : "";
}

async function loadTrackedClanRepIdentityRows(input: {
  guildId: string | null;
  playerTags: string[];
}): Promise<Map<string, TrackedClanRepResolvedIdentityWithSource>> {
  const normalizedTags = [...new Set(input.playerTags.map((tag) => normalizePlayerTag(tag)).filter(Boolean))];
  const rowsByTag = new Map<string, TrackedClanRepResolvedIdentityWithSource>();
  if (normalizedTags.length === 0) {
    return rowsByTag;
  }

  const [playerLinkRows, playerCurrentRows, playerActivityRows] = await Promise.all([
    prisma.playerLink.findMany({
      where: { playerTag: { in: normalizedTags } },
      select: {
        playerTag: true,
        discordUserId: true,
        playerName: true,
      },
    }),
    playerCurrentService.listPlayerCurrentByTags(normalizedTags),
    input.guildId
      ? prisma.playerActivity.findMany({
          where: { guildId: input.guildId, tag: { in: normalizedTags } },
          select: {
            tag: true,
            name: true,
          },
        })
      : Promise.resolve([]),
  ]);

  const playerLinkByTag = new Map(
    playerLinkRows.map((row) => {
      const playerTag = normalizePlayerTag(row.playerTag);
      return [
        playerTag,
        {
          playerTag,
          playerName: sanitizeDisplayText(row.playerName),
          discordUserId: String(row.discordUserId ?? "").trim() || null,
        },
      ] as const;
    }).filter((entry): entry is readonly [string, TrackedClanRepAutocompleteIdentityRow] => Boolean(entry[0])),
  );
  const playerCurrentByTag = new Map<string, any>(
    [...playerCurrentRows.entries()]
      .map(([playerTag, row]) => [normalizePlayerTag(playerTag), row] as const)
      .filter((entry): entry is readonly [string, any] => Boolean(entry[0])),
  );
  const playerActivityByTag = new Map(
    (playerActivityRows as Array<{ tag: string; name: string | null }>).map((row) => {
      const playerTag = normalizePlayerTag(row.tag);
      return [playerTag, sanitizeDisplayText(row.name)] as const;
    }).filter((entry): entry is readonly [string, string | null] => Boolean(entry[0])),
  );

  for (const playerTag of normalizedTags) {
    const playerCurrent = playerCurrentByTag.get(playerTag) ?? null;
    const playerLink = playerLinkByTag.get(playerTag) ?? null;
    const playerActivityName = playerActivityByTag.get(playerTag) ?? null;
    const hasPlayerCurrent = playerCurrentByTag.has(playerTag);
    const hasPlayerLink = playerLinkByTag.has(playerTag);
    const hasPlayerActivity = playerActivityByTag.has(playerTag);
    const playerName =
      sanitizeDisplayText(playerCurrent?.playerName) ??
      sanitizeDisplayText(playerLink?.playerName) ??
      playerActivityName;
    const discordUserId = String(playerLink?.discordUserId ?? "").trim() || null;
    rowsByTag.set(playerTag, {
      playerTag,
      playerName,
      discordUserId,
      discordMention: formatDiscordMention(discordUserId),
      source: hasPlayerCurrent
        ? "player_current"
        : hasPlayerLink
          ? "player_link"
          : hasPlayerActivity
            ? "player_activity"
            : "tag",
    });
  }

  return rowsByTag;
}

async function resolveTrackedClanRepIdentity(
  input: TrackedClanRepIdentityLookupOptions,
): Promise<TrackedClanRepResolvedIdentityWithSource | { outcome: "not_found"; playerTag: string } | { outcome: "lookup_failed"; playerTag: string; error: unknown }> {
  const normalizedPlayerTag = normalizePlayerTag(input.playerTag);
  if (!normalizedPlayerTag) {
    return { outcome: "not_found", playerTag: "" };
  }

  const persisted = await loadTrackedClanRepIdentityRows({
    guildId: input.guildId,
    playerTags: [normalizedPlayerTag],
  });
  const existing = persisted.get(normalizedPlayerTag) ?? null;
  if (existing && existing.source !== "tag") {
    return existing;
  }

  if (!input.allowLiveLookup || !input.cocService) {
    return existing ?? {
      playerTag: normalizedPlayerTag,
      playerName: null,
      discordUserId: null,
      discordMention: null,
      source: "tag",
    };
  }

  try {
    const livePlayer = await runWithCoCQueueContext(
      {
        priority: "interactive",
        source: "tracked-clan:rep:add:player-lookup",
      },
      () => input.cocService!.getPlayerRaw(normalizedPlayerTag, { suppressTelemetry: false }),
    );
    if (!livePlayer) {
      return { outcome: "not_found", playerTag: normalizedPlayerTag };
    }

    const liveName = sanitizeDisplayText(livePlayer?.name ?? null);
    const resolved: TrackedClanRepResolvedIdentityWithSource = {
      playerTag: normalizedPlayerTag,
      playerName: liveName,
      discordUserId: existing?.discordUserId ?? null,
      discordMention: existing?.discordMention ?? null,
      source: "coc",
    };
    return resolved;
  } catch (error) {
    return {
      outcome: "lookup_failed",
      playerTag: normalizedPlayerTag,
      error,
    };
  }
}

function buildTrackedClanRepMutationReply(input: {
  outcome: "created" | "already_exists" | "removed" | "not_found" | "clan_not_found";
  clanTag: string;
  clanName: string | null;
  playerTag: string;
  playerName: string | null;
  discordMention: string | null;
}): string {
  const clanLabel = input.clanName ? `${input.clanName} (${input.clanTag})` : input.clanTag;
  const playerLabel = formatTrackedClanRepIdentityLabel({
    playerTag: input.playerTag,
    playerName: input.playerName,
  });
  const discordLine = input.discordMention ?? "Not linked to Discord";
  return [
    `${formatTrackedClanRepOutcomeLine(input.outcome)}.`,
    `Clan: ${clanLabel}`,
    `Player: ${playerLabel}`,
    `Discord: ${discordLine}`,
  ].join("\n");
}

function compareTrackedClanRepListRows(
  a: TrackedClanRepListDisplayRow,
  b: TrackedClanRepListDisplayRow,
): number {
  const aTownHall = a.townHall;
  const bTownHall = b.townHall;
  if (aTownHall === null && bTownHall !== null) return 1;
  if (aTownHall !== null && bTownHall === null) return -1;
  if (aTownHall !== null && bTownHall !== null && aTownHall !== bTownHall) {
    return bTownHall - aTownHall;
  }

  const aWeight = a.weight;
  const bWeight = b.weight;
  if (aWeight === null && bWeight !== null) return 1;
  if (aWeight !== null && bWeight === null) return -1;
  if (aWeight !== null && bWeight !== null && aWeight !== bWeight) {
    return bWeight - aWeight;
  }

  const byName = a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
  if (byName !== 0) return byName;
  return a.tag.localeCompare(b.tag, undefined, { sensitivity: "base" });
}

function buildTrackedClanRepSectionBlocks(input: {
  clanTag: string;
  clanName: string | null;
  playerRows: TrackedClanRepListDisplayRow[];
  townHallEmojiByLevel: Map<number, string>;
}): string[] {
  const title = buildClanProfileMarkdownLink(input.clanName, input.clanTag);
  const header = input.clanName
    ? `**${title}** \`${input.clanTag}\``
    : `**${title}**`;
  const rows = [...input.playerRows].sort(compareTrackedClanRepListRows);
  const lines =
    rows.length > 0
      ? rows.map((row) => buildAccountDisplayRowText(row, input.townHallEmojiByLevel))
      : ["No reps configured."];

  const maxChars = 3900;
  const chunks: string[] = [];
  let currentLines: string[] = [];
  let currentLength = 0;

  for (const line of [header, ...lines]) {
    const nextLength = currentLength + (currentLines.length > 0 ? 1 : 0) + line.length;
    if (currentLines.length > 0 && nextLength > maxChars) {
      chunks.push(currentLines.join("\n"));
      currentLines = [header, line];
      currentLength = header.length + 1 + line.length;
      continue;
    }
    currentLines.push(line);
    currentLength = nextLength;
  }

  if (currentLines.length > 0) {
    chunks.push(currentLines.join("\n"));
  }

  return chunks;
}

function formatTrackedClanRepTimeZoneLabel(timeZone: string | null): string {
  const normalized = normalizeSyncTimeZone(timeZone ?? "");
  return normalized ?? "timezone not set";
}

function formatTrackedClanRepLocalTime(now: Date, timeZone: string | null): string {
  const normalized = normalizeSyncTimeZone(timeZone ?? "");
  if (!normalized) {
    return "timezone not set";
  }

  try {
    return new Intl.DateTimeFormat("en-US", {
      timeZone: normalized,
      hour: "numeric",
      minute: "2-digit",
    }).format(now);
  } catch {
    return "timezone not set";
  }
}

function formatTrackedClanRepLocalTimeHeader(now: Date, timeZone: string | null): string {
  const normalized = normalizeSyncTimeZone(timeZone ?? "");
  if (!normalized) {
    return "time not set";
  }

  try {
    return new Intl.DateTimeFormat("en-US", {
      timeZone: normalized,
      hour: "numeric",
      minute: "2-digit",
    }).format(now);
  } catch {
    return "time not set";
  }
}

function formatTrackedClanRepCompactTownHallLabel(
  townHall: number | null,
  townHallEmojiByLevel: Map<number, string>,
): string {
  const normalizedTownHall = Number.isFinite(Number(townHall)) ? Math.trunc(Number(townHall)) : null;
  if (normalizedTownHall === null || normalizedTownHall <= 0) {
    return "TH?";
  }
  return townHallEmojiByLevel.get(normalizedTownHall) ?? `TH${normalizedTownHall}`;
}

function buildTrackedClanRepPlayerProfileMarkdownLink(
  playerName: string | null,
  playerTag: string,
): string {
  const normalizedPlayerTag = normalizePlayerTag(playerTag) || playerTag;
  const label = sanitizeDisplayText(playerName) || normalizedPlayerTag || "Unknown Player";
  if (!normalizedPlayerTag) {
    return label;
  }
  const encodedTag = normalizedPlayerTag.replace(/^#/, "");
  return `[${label}](<https://link.clashofclans.com/en/?action=OpenPlayerProfile&tag=${encodedTag}>)`;
}

function buildTrackedClanRepCompactTimeBlocks(input: {
  groups: Array<{
    headerLabel: string;
    timeLabel: string;
    playerRows: Array<{
      playerTag: string;
      playerName: string | null;
      townHall: number | null;
      clanBadge: string | null;
    }>;
  }>;
  townHallEmojiByLevel: Map<number, string>;
}): string[] {
  const blocks = input.groups.map((group) => {
    const lines = [
      `${group.headerLabel} | ${group.timeLabel}`,
      ...group.playerRows.map((row) => {
        const badge = sanitizeDisplayText(row.clanBadge) ?? "";
        const badgePrefix = badge.length > 0 ? `${badge} ` : "";
        const townHall = formatTrackedClanRepCompactTownHallLabel(
          row.townHall,
          input.townHallEmojiByLevel,
        );
        const playerLink = buildTrackedClanRepPlayerProfileMarkdownLink(row.playerName, row.playerTag);
        return `${badgePrefix}${townHall} ${playerLink}`;
      }),
    ];
    return lines.join("\n");
  });

  const maxChars = 3900;
  const chunks: string[] = [];
  let currentLines: string[] = [];
  let currentLength = 0;

  for (const block of blocks) {
    const nextLength = currentLength + (currentLines.length > 0 ? 2 : 0) + block.length;
    if (currentLines.length > 0 && nextLength > maxChars) {
      chunks.push(currentLines.join("\n\n"));
      currentLines = [block];
      currentLength = block.length;
      continue;
    }
    currentLines.push(block);
    currentLength = nextLength;
  }

  if (currentLines.length > 0) {
    chunks.push(currentLines.join("\n\n"));
  }

  return chunks;
}

async function loadLinkedNameByTagForPlayerTags(playerTags: string[]): Promise<Map<string, string>> {
  const normalizedPlayerTags = [
    ...new Set(playerTags.map((tag) => normalizePlayerTag(tag)).filter(Boolean)),
  ];
  if (normalizedPlayerTags.length === 0) {
    return new Map();
  }

  const rows = await prisma.playerLink.findMany({
    where: { playerTag: { in: normalizedPlayerTags } },
    select: { playerTag: true, playerName: true },
  });

  const linkedNameByTag = new Map<string, string>();
  for (const row of rows) {
    const tag = normalizePlayerTag(row.playerTag);
    if (!tag) continue;
    const linkedName = sanitizeDisplayText(row.playerName);
    if (linkedName !== null) {
      linkedNameByTag.set(tag, linkedName);
    }
  }

  return linkedNameByTag;
}

function logTrackedClanRepListOutcome(input: {
  outcome: "invalid_clan_tag" | "tracked_clan_not_found" | "no_tracked_clans" | "success";
  guildId: string | null;
  actorDiscordId: string;
  clanFilter: string | null;
  displayedClanCount: number;
  totalAssignmentCount: number;
  uniquePlayerCount: number;
  pageCount: number;
}): void {
  console.info(
    `[tracked-clan] event=rep_list command=clan:rep:list guild_id=${input.guildId ?? "none"} actor_discord_id=${input.actorDiscordId} clan_filter=${input.clanFilter ?? "none"} displayed_clan_count=${input.displayedClanCount} total_assignment_count=${input.totalAssignmentCount} unique_player_count=${input.uniquePlayerCount} page_count=${input.pageCount} outcome=${input.outcome}`,
  );
}

async function autocompleteTrackedClanRepPlayerChoices(input: {
  guildId: string | null;
  clanTag: string;
  query: string;
}): Promise<{ name: string; value: string }[]> {
  const clanTag = normalizeClanTag(input.clanTag);
  if (!clanTag) return [];

  const repTagsByClan = await listTrackedClanRepTagsForClanTags([clanTag]);
  const repTags = repTagsByClan.get(clanTag) ?? [];
  if (repTags.length === 0) return [];

  const identities = await loadTrackedClanRepIdentityRows({
    guildId: input.guildId,
    playerTags: repTags,
  });
  const normalizedQuery = normalizeTrackedClanRepAutocompleteNameQuery(input.query);
  const normalizedTagQuery = normalizeTrackedClanRepAutocompleteTagQuery(input.query).toLowerCase();

  return repTags
    .map((playerTag) => {
      const identity = identities.get(playerTag) ?? null;
      const label = formatTrackedClanRepIdentityLabel({
        playerTag,
        playerName: identity?.playerName ?? null,
      });
      const tagBody = playerTag.replace(/^#/, "").toLowerCase();
      const nameLower = identity?.playerName?.toLowerCase() ?? "";
      const exactTagMatch = normalizedTagQuery.length > 0 && tagBody === normalizedTagQuery;
      const prefixTagMatch =
        normalizedTagQuery.length > 0 && tagBody.startsWith(normalizedTagQuery) && !exactTagMatch;
      const nameMatch =
        normalizedQuery.length > 0 &&
        identity?.playerName !== null &&
        nameLower.includes(normalizedQuery);
      const matchRank =
        normalizedTagQuery.length === 0 && normalizedQuery.length === 0
          ? 3
          : exactTagMatch
            ? 0
            : prefixTagMatch
              ? 1
              : nameMatch
                ? 2
                : 99;
      return {
        name: label.slice(0, 100),
        value: playerTag,
        matchRank,
        sortName: nameLower || "\uffff",
        sortTag: tagBody,
      };
    })
    .filter((row) => row.matchRank !== 99)
    .sort((a, b) => {
      if (a.matchRank !== b.matchRank) return a.matchRank - b.matchRank;
      const byName = a.sortName.localeCompare(b.sortName, undefined, { sensitivity: "base" });
      if (byName !== 0) return byName;
      return a.sortTag.localeCompare(b.sortTag, undefined, { sensitivity: "base" });
    })
    .slice(0, 25)
    .map(({ name, value }) => ({ name, value }));
}

async function autocompleteTrackedClanRepConfiguredPlayerChoices(
  query: string,
): Promise<{ name: string; value: string }[]> {
  const repTags = await listTrackedClanRepPlayerTags();
  if (repTags.length === 0) {
    return [];
  }

  const identities = await loadTrackedClanRepIdentityRows({
    guildId: null,
    playerTags: repTags,
  });

  const normalizedQuery = normalizeTrackedClanRepAutocompleteNameQuery(query);
  const normalizedTagQuery = normalizeTrackedClanRepAutocompleteTagQuery(query).toLowerCase();

  return repTags
    .map((playerTag) => identities.get(playerTag) ?? null)
    .filter((entry): entry is TrackedClanRepResolvedIdentityWithSource => Boolean(entry))
    .map((row) => {
      const label = formatTrackedClanRepIdentityLabel({
        playerTag: row.playerTag,
        playerName: row.playerName,
      });
      const tagBody = row.playerTag.replace(/^#/, "").toLowerCase();
      const nameLower = row.playerName?.toLowerCase() ?? "";
      const exactTagMatch = normalizedTagQuery.length > 0 && tagBody === normalizedTagQuery;
      const prefixTagMatch =
        normalizedTagQuery.length > 0 &&
        tagBody.startsWith(normalizedTagQuery) &&
        !exactTagMatch;
      const nameMatch =
        normalizedQuery.length > 0 &&
        row.playerName !== null &&
        nameLower.includes(normalizedQuery);
      const matchRank =
        normalizedQuery.length === 0 && normalizedTagQuery.length === 0
          ? 3
          : exactTagMatch
            ? 0
            : prefixTagMatch
              ? 1
              : nameMatch
                ? 2
                : 99;
      return {
        name: label.slice(0, 100),
        value: row.playerTag,
        matchRank,
        sortName: nameLower || "\uffff",
        sortTag: tagBody,
      };
    })
    .filter((row) => row.matchRank !== 99)
    .sort((a, b) => {
      if (a.matchRank !== b.matchRank) return a.matchRank - b.matchRank;
      const byName = a.sortName.localeCompare(b.sortName, undefined, { sensitivity: "base" });
      if (byName !== 0) return byName;
      return a.sortTag.localeCompare(b.sortTag, undefined, { sensitivity: "base" });
    })
    .slice(0, 25)
    .map(({ name, value }) => ({ name, value }));
}

async function autocompleteTrackedClanRepAddPlayerChoices(query: string): Promise<{ name: string; value: string }[]> {
  const normalizedQuery = normalizeTrackedClanRepAutocompleteNameQuery(query);
  const queryTagBody = normalizeTrackedClanRepAutocompleteTagQuery(query).toLowerCase();
  const linkedWhereClauses: Array<Record<string, unknown>> = [];
  const currentWhereClauses: Array<Record<string, unknown>> = [];
  if (queryTagBody.length > 0) {
    linkedWhereClauses.push({ playerTag: { contains: queryTagBody, mode: "insensitive" as const } });
    currentWhereClauses.push({ playerTag: { contains: queryTagBody, mode: "insensitive" as const } });
  }
  if (normalizedQuery.length > 0) {
    linkedWhereClauses.push({ playerName: { contains: normalizedQuery, mode: "insensitive" as const } });
    currentWhereClauses.push({ playerName: { contains: normalizedQuery, mode: "insensitive" as const } });
  }
  const [linkedRows, currentRows] = await Promise.all([
    prisma.playerLink.findMany({
      ...(linkedWhereClauses.length > 0 ? { where: { OR: linkedWhereClauses } } : {}),
      orderBy: [{ playerName: "asc" }, { playerTag: "asc" }],
      take: 100,
      select: {
        playerTag: true,
        playerName: true,
        discordUserId: true,
      },
    }),
    prisma.playerCurrent.findMany({
      ...(currentWhereClauses.length > 0 ? { where: { OR: currentWhereClauses } } : {}),
      orderBy: [{ playerName: "asc" }, { playerTag: "asc" }],
      take: 100,
      select: {
        playerTag: true,
        playerName: true,
      },
    }),
  ]);

  const deduped = new Map<
    string,
    { playerTag: string; playerName: string | null; hasDiscordUserId: boolean }
  >();
  for (const row of [
    ...linkedRows.map((entry) => ({
      playerTag: normalizePlayerTag(entry.playerTag),
      playerName: sanitizeDisplayText(entry.playerName),
      hasDiscordUserId: Boolean(String(entry.discordUserId ?? "").trim()),
    })),
    ...currentRows.map((entry) => ({
      playerTag: normalizePlayerTag(entry.playerTag),
      playerName: sanitizeDisplayText(entry.playerName),
      hasDiscordUserId: false,
    })),
  ]) {
    if (!row.playerTag) continue;
    const existing = deduped.get(row.playerTag);
    if (!existing) {
      deduped.set(row.playerTag, row);
      continue;
    }
    if (row.hasDiscordUserId && !existing.hasDiscordUserId) {
      deduped.set(row.playerTag, row);
      continue;
    }
    if (row.hasDiscordUserId === existing.hasDiscordUserId && row.playerName && !existing.playerName) {
      deduped.set(row.playerTag, row);
    }
  }

  return [...deduped.values()]
    .map((row) => {
      const tagBody = row.playerTag.replace(/^#/, "").toLowerCase();
      const nameLower = row.playerName?.toLowerCase() ?? "";
      const hasTagQuery = queryTagBody.length > 0;
      const exactTagMatch = hasTagQuery && tagBody === queryTagBody;
      const prefixTagMatch =
        hasTagQuery && tagBody.startsWith(queryTagBody) && !exactTagMatch;
      const nameMatch = normalizedQuery.length > 0 && row.playerName !== null && nameLower.includes(normalizedQuery);
      const matchRank =
        normalizedQuery.length === 0 && !hasTagQuery
          ? 3
          : exactTagMatch
            ? 0
            : prefixTagMatch
              ? 1
              : nameMatch
                ? 2
                : 99;
      return {
        name: formatTrackedClanRepIdentityLabel({
          playerTag: row.playerTag,
          playerName: row.playerName,
        }).slice(0, 100),
        value: row.playerTag,
        matchRank,
        sortName: nameLower || "\uffff",
        sortTag: tagBody,
      };
    })
    .filter((row) => row.matchRank !== 99)
    .sort((a, b) => {
      if (a.matchRank !== b.matchRank) return a.matchRank - b.matchRank;
      const byName = a.sortName.localeCompare(b.sortName, undefined, { sensitivity: "base" });
      if (byName !== 0) return byName;
      return a.sortTag.localeCompare(b.sortTag, undefined, { sensitivity: "base" });
    })
    .slice(0, 25)
    .map(({ name, value }) => ({ name, value }));
}

type TrackedClanSummaryRefreshRenderer = (input: {
  memberCountByTag: Map<string, number>;
  refreshing: boolean;
}) => {
  embeds: EmbedBuilder[];
  components: ActionRowBuilder<ButtonBuilder>[];
};

const fwaClanMembersSyncService = new FwaClanMembersSyncService();

async function refreshTrackedClanSummaryView(params: {
  button: ButtonInteraction;
  interaction: ChatInputCommandInteraction;
  cocService: CoCService;
  viewName: string;
  displayedClanTags: string[];
  currentMemberCounts: Map<string, number>;
  render: TrackedClanSummaryRefreshRenderer;
}): Promise<{ refreshedMemberCounts: Map<string, number> }> {
  const refreshTags = [...new Set(params.displayedClanTags)];
  let currentMemberCounts = params.currentMemberCounts;

  try {
    await params.button.update(params.render({ memberCountByTag: currentMemberCounts, refreshing: true }));
  } catch (error) {
    console.error(
      `[tracked-clan] stage=list_member_counts_refresh_update_failed command=list view=${params.viewName} displayed_count=${refreshTags.length} error=${formatError(error)}`,
    );
    if (!params.button.replied && !params.button.deferred) {
      try {
        await params.button.deferUpdate();
      } catch {
        // no-op
      }
    }
  }

  try {
    const refreshResult = await runWithCoCQueueContext(
      {
        priority: "interactive",
        source: `tracked-clan:list:member-counts-refresh:${params.viewName}`,
      },
      () =>
        fwaClanMembersSyncService.refreshCurrentClanMembersForClanTags(refreshTags, {
          cocService: params.cocService,
        }),
    );
    currentMemberCounts = await listFwaClanMemberCountsForTags(refreshTags);

    if (refreshResult.failedClans.length > 0) {
      console.error(
        `[tracked-clan] stage=list_member_counts_refresh command=list view=${params.viewName} status=${
          refreshResult.failedClans.length >= refreshTags.length ? "FAILURE" : "PARTIAL"
        } displayed_count=${refreshTags.length} failed_tags=${formatTagListForSummary(refreshResult.failedClans)}`,
      );
    }

    await params.interaction.editReply(
      params.render({ memberCountByTag: currentMemberCounts, refreshing: false }),
    );

    if (refreshResult.failedClans.length > 0) {
      const failedMessage =
        refreshResult.failedClans.length >= refreshTags.length
          ? "Failed to refresh member counts for the displayed clans."
          : `Failed to refresh some clan member counts: ${formatTagListForSummary(refreshResult.failedClans)}`;
      await params.button.followUp({
        ephemeral: true,
        content: failedMessage,
      });
    }
  } catch (error) {
    console.error(
      `[tracked-clan] stage=list_member_counts_refresh command=list view=${params.viewName} status=FAILURE displayed_count=${refreshTags.length} error=${formatError(error)}`,
    );
    await params.interaction.editReply(
      params.render({ memberCountByTag: currentMemberCounts, refreshing: false }),
    );
    await params.button.followUp({
      ephemeral: true,
      content: "Failed to refresh member counts for the displayed clans.",
    });
  }

  return { refreshedMemberCounts: currentMemberCounts };
}

export async function refreshRaidTrackedClanListWithQueueContext(input: {
  cocService: CoCService;
}): Promise<Awaited<ReturnType<typeof refreshRaidTrackedClansMetadata>>> {
  return runWithCoCQueueContext(
    {
      priority: "interactive",
      source: "tracked-clan:list:raids:refresh",
    },
    () => refreshRaidTrackedClansMetadata({ cocService: input.cocService }),
  );
}

async function runTrackedClanLeadersList(input: {
  interaction: ChatInputCommandInteraction;
  cocService: CoCService;
  registry: TrackedClanLeadersRegistry | null;
}): Promise<void> {
  let view = await loadTrackedClanLeadersView({ registry: input.registry });
  if (view.totalClanCount === 0) {
    await safeReply(input.interaction, {
      ephemeral: true,
      content: input.registry
        ? `No ${input.registry} tracked clans in the database.`
        : "No tracked clans in the database.",
    });
    return;
  }

  let pages = buildTrackedClanLeadersPages(view);
  let page = 0;
  let refreshing = false;
  const paginatorPrefix = `tracked-clan-list:leaders:${input.registry ?? "all"}:${input.interaction.id}`;
  const allowedMentions = { users: [], roles: [] };
  const render = () => ({
    embeds: [buildTrackedClanLeadersEmbed(view, pages, page)],
    components: buildTrackedClanLeadersComponents(paginatorPrefix, page, pages.length, refreshing),
    allowedMentions,
  });

  await input.interaction.editReply(render());
  const message = await input.interaction.fetchReply();
  const collector = message.createMessageComponentCollector({
    componentType: ComponentType.Button,
    time: 10 * 60 * 1000,
    filter: (button: ButtonInteraction) =>
      button.user.id === input.interaction.user.id &&
      (button.customId === `${paginatorPrefix}:refresh` ||
        button.customId === `${paginatorPrefix}:prev` ||
        button.customId === `${paginatorPrefix}:next`),
  });

  collector.on("collect", async (button: ButtonInteraction) => {
    try {
      if (button.user.id !== input.interaction.user.id) {
        await button.reply({
          content: "Only the command user can control this leaders view.",
          ephemeral: true,
          allowedMentions,
        });
        return;
      }
      if (button.customId === `${paginatorPrefix}:refresh`) {
        if (refreshing) return;
        refreshing = true;
        await button.update(render());
        try {
          const refreshResult = await refreshTrackedClanLeadersWithQueueContext({
            cocService: input.cocService,
            registry: input.registry,
            season: view.season,
          });
          view = refreshResult.view;
          pages = buildTrackedClanLeadersPages(view);
          page = Math.min(page, pages.length - 1);
          refreshing = false;
          await input.interaction.editReply(render());
          if (refreshResult.blockedReason === "MIRROR_MODE_DISABLED" || refreshResult.failedClanTags.length > 0) {
            const failureMessage = refreshResult.blockedReason === "MIRROR_MODE_DISABLED"
              ? "Leaders refresh is disabled while polling mode is mirror. Persisted freshness was preserved."
              : `Failed to refresh leadership roster for: ${formatTagListForSummary(refreshResult.failedClanTags)}`;
            await button.followUp({ content: failureMessage, ephemeral: true, allowedMentions });
          }
        } catch (error) {
          refreshing = false;
          console.error(`tracked-clan leaders refresh failed: ${formatError(error)}`);
          await input.interaction.editReply(render());
          await button.followUp({
            content: "Failed to refresh leadership roster data. Persisted results were kept.",
            ephemeral: true,
            allowedMentions,
          });
        }
        return;
      }

      if (button.customId.endsWith(":prev")) page = Math.max(0, page - 1);
      if (button.customId.endsWith(":next")) page = Math.min(pages.length - 1, page + 1);
      await button.update(render());
    } catch (error) {
      console.error(`tracked-clan leaders paginator failed: ${formatError(error)}`);
      if (!button.replied && !button.deferred) {
        await button.reply({
          content: "Failed to update the tracked clan leaders view.",
          ephemeral: true,
          allowedMentions,
        });
      }
    }
  });

  collector.on("end", async () => {
    try {
      await input.interaction.editReply({ ...render(), components: [], allowedMentions });
    } catch {
      // no-op
    }
  });
}

async function normalizeClanBadgeInput(
  interaction: ChatInputCommandInteraction,
  input: string
): Promise<string | null> {
  const value = input.trim();
  if (!value) return null;

  const customMatch = value.match(CUSTOM_EMOJI_PATTERN);
  if (customMatch) {
    const animated = customMatch[1] === "a";
    const name = customMatch[2];
    const id = customMatch[3];
    return `<${animated ? "a" : ""}:${name}:${id}>`;
  }

  const shortcodeMatch = value.match(SHORTCODE_EMOJI_PATTERN);
  if (shortcodeMatch) {
    const guild = interaction.guild;
    if (!guild) {
      throw new Error("CLAN_BADGE_GUILD_REQUIRED");
    }

    const shortcodeName = shortcodeMatch[1];
    let emoji = guild.emojis.cache.find((e) => e.name === shortcodeName);
    if (!emoji) {
      await guild.emojis.fetch();
      emoji = guild.emojis.cache.find((e) => e.name === shortcodeName);
    }
    if (!emoji) {
      throw new Error("CLAN_BADGE_SHORTCODE_NOT_FOUND");
    }

    return `<${emoji.animated ? "a" : ""}:${emoji.name}:${emoji.id}>`;
  }

  return value;
}

export const TrackedClan: Command = {
  name: "clan",
  description: "Configure, remove, list, or time tracked clans and rep assignments",
  options: [
    {
      name: "configure",
      description: "Add or update a tracked clan configuration",
      type: ApplicationCommandOptionType.Subcommand,
      options: [
        {
          name: "tag",
          description: "Clan tag (example: #2QG2C08UP)",
          type: ApplicationCommandOptionType.String,
          required: true,
          autocomplete: true,
        },
        {
          name: "lose-style",
          description: "FWA lose-war plan style for this clan",
          type: ApplicationCommandOptionType.String,
          required: false,
          choices: [
            { name: "Triple-top-30", value: "TRIPLE_TOP_30" },
            { name: "Traditional", value: "TRADITIONAL" },
          ],
        },
        {
          name: "mail-channel",
          description: "Discord channel to receive tracked clan war mail",
          type: ApplicationCommandOptionType.Channel,
          required: false,
        },
        {
          name: "log-channel",
          description: "Discord channel for tracked clan logs",
          type: ApplicationCommandOptionType.Channel,
          required: false,
        },
        {
          name: "leader-channel",
          description: "Discord channel for tracked clan leader updates",
          type: ApplicationCommandOptionType.Channel,
          required: false,
        },
        {
          name: "chat-channel",
          description: "Designated Discord chat channel for this tracked clan",
          type: ApplicationCommandOptionType.Channel,
          required: false,
        },
        {
          name: "clan-role",
          description: "Discord role associated with this tracked clan",
          type: ApplicationCommandOptionType.Role,
          required: false,
        },
        {
          name: "lead-role",
          description: "Discord role automatically assigned to tracked clan leaders",
          type: ApplicationCommandOptionType.Role,
          required: false,
        },
        {
          name: "clan-rep",
          description: "Existing role auto-assigned to this clan's reps (notification target only)",
          type: ApplicationCommandOptionType.Role,
          required: false,
        },
        {
          name: "clear-clan-rep",
          description: "Stop managing this clan's rep role (the Discord role is not deleted)",
          type: ApplicationCommandOptionType.Boolean,
          required: false,
        },
        {
          name: "clan-badge",
          description: "Emoji badge for this tracked clan",
          type: ApplicationCommandOptionType.String,
          required: false,
        },
        {
          name: "short-name",
          description: "Short name/abbreviation for this tracked clan",
          type: ApplicationCommandOptionType.String,
          required: false,
        },
        {
          name: "reps",
          description:
            "Rep player tags for this tracked FWA clan (array, comma, or space separated; use reps:[] to clear)",
          type: ApplicationCommandOptionType.String,
          required: false,
        },
      ],
    },
    {
      name: "rep",
      description: "Add, remove, or list tracked clan rep assignments",
      type: ApplicationCommandOptionType.SubcommandGroup,
      options: [
        {
          name: "add",
          description: "Add one rep player to one tracked clan",
          type: ApplicationCommandOptionType.Subcommand,
          options: [
            {
              name: "clan",
              description: "Tracked clan tag",
              type: ApplicationCommandOptionType.String,
              required: true,
              autocomplete: true,
            },
            {
              name: "player",
              description: "Player tag to assign as a rep",
              type: ApplicationCommandOptionType.String,
              required: true,
              autocomplete: true,
            },
          ],
        },
        {
          name: "remove",
          description: "Remove one rep player from one tracked clan",
          type: ApplicationCommandOptionType.Subcommand,
          options: [
            {
              name: "clan",
              description: "Tracked clan tag",
              type: ApplicationCommandOptionType.String,
              required: true,
              autocomplete: true,
            },
            {
              name: "player",
              description: "Player tag to remove from the clan",
              type: ApplicationCommandOptionType.String,
              required: true,
              autocomplete: true,
            },
          ],
        },
        {
          name: "list",
          description: "List tracked clan rep assignments",
          type: ApplicationCommandOptionType.Subcommand,
          options: [
            {
              name: "clan",
              description: "Optional tracked clan tag",
              type: ApplicationCommandOptionType.String,
              required: false,
              autocomplete: true,
            },
          ],
        },
        {
          name: "timezone",
          description: "Set one rep user's timezone profile",
          type: ApplicationCommandOptionType.Subcommand,
          options: [
            {
              name: "user",
              description: "Linked Discord user owning rep accounts",
              type: ApplicationCommandOptionType.String,
              required: true,
              autocomplete: true,
            },
            {
              name: "timezone",
              description: "IANA timezone or supported alias",
              type: ApplicationCommandOptionType.String,
              required: true,
              autocomplete: true,
            },
          ],
        },
        {
          name: "time",
          description: "Show the current local time for all configured reps",
          type: ApplicationCommandOptionType.Subcommand,
          options: [
            {
              name: "clan",
              description: "Optional tracked clan tag",
              type: ApplicationCommandOptionType.String,
              required: false,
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
      ],
    },
    {
      name: "remove",
      description: "Remove a clan from tracked clans",
      type: ApplicationCommandOptionType.Subcommand,
      options: [
        {
          name: "tag",
          description: "Clan tag to remove",
          type: ApplicationCommandOptionType.String,
          required: true,
          autocomplete: true,
        },
        {
          name: "type",
          description: "Registry type to remove from (omit for auto/safe lookup)",
          type: ApplicationCommandOptionType.String,
          required: false,
          choices: [
            { name: "FWA", value: "FWA" },
            { name: "CWL", value: "CWL" },
            { name: "RAIDS", value: "RAIDS" },
          ],
        },
      ],
    },
    {
      name: "list",
      description: "List tracked clans",
      type: ApplicationCommandOptionType.Subcommand,
      options: [
        {
          name: "type",
          description: "Registry type to list",
          type: ApplicationCommandOptionType.String,
          required: false,
          choices: [
            { name: "FWA", value: "FWA" },
            { name: "CWL", value: "CWL" },
            { name: "RAIDS", value: "RAIDS" },
          ],
        },
        {
          name: "display",
          description: "Typed list display mode",
          type: ApplicationCommandOptionType.String,
          required: false,
          choices: [
            { name: "Minimal", value: "minimal" },
            { name: "Detailed", value: "detailed" },
            { name: "Leaders", value: "leaders" },
          ],
        },
        {
          name: "tag",
          description: "One tracked FWA clan tag to inspect",
          type: ApplicationCommandOptionType.String,
          required: false,
          autocomplete: true,
        },
      ],
    },
    {
      name: "cwl-tags",
      description: "Add one or more CWL tracked clan tags for the current season",
      type: ApplicationCommandOptionType.Subcommand,
      options: [
        {
          name: "cwl-tags",
          description: "Array-style or comma-separated clan tags (with or without #)",
          type: ApplicationCommandOptionType.String,
          required: true,
        },
      ],
    },
    {
      name: "raid-tags",
      description: "Add or update one or more RAIDS tracked clan tags",
      type: ApplicationCommandOptionType.Subcommand,
      options: [
        {
          name: "raid-tags",
          description: "Array-style or comma-separated raid tags (with or without #)",
          type: ApplicationCommandOptionType.String,
          required: true,
        },
        {
          name: "upgrades",
          description: "Optional manual upgrade count for one raid tag",
          type: ApplicationCommandOptionType.Integer,
          required: false,
        },
      ],
    },
  ],
  run: async (
    client: Client,
    interaction: ChatInputCommandInteraction,
    cocService: CoCService
  ) => {
    try {
      console.info(
        `[tracked-clan] stage=command_entered command=tracked-clan guild=${interaction.guildId ?? "none"} user=${interaction.user.id}`,
      );
      const subcommandGroup = interaction.options.getSubcommandGroup(false);
      const subcommand = interaction.options.getSubcommand(true);
      const visibility =
        subcommandGroup === "rep" && subcommand === "time"
          ? interaction.options.getString("visibility", false) ?? "private"
          : "private";
      await interaction.deferReply({ ephemeral: visibility !== "public" });
      console.info(
        `[tracked-clan] stage=interaction_deferred command=tracked-clan guild=${interaction.guildId ?? "none"} user=${interaction.user.id}`,
      );

      if (
        subcommandGroup === "rep" &&
        (subcommand === "add" || subcommand === "remove") &&
        (!getConfiguredGuildId() || interaction.guildId !== getConfiguredGuildId())
      ) {
        await safeReply(interaction, {
          ephemeral: true,
          content: "Representative eligibility can only be changed in the configured server (the alliance owner).",
        });
        return;
      }

      if (subcommandGroup === "rep") {
        if (subcommand === "list") {
          const clanInput = interaction.options.getString("clan", false);
          const normalizedFilterClanTag =
            clanInput === null ? null : normalizeClanTag(clanInput);
          if (clanInput !== null && !normalizedFilterClanTag) {
            logTrackedClanRepListOutcome({
              outcome: "invalid_clan_tag",
              guildId: interaction.guildId ?? null,
              actorDiscordId: interaction.user.id,
              clanFilter: null,
              displayedClanCount: 0,
              totalAssignmentCount: 0,
              uniquePlayerCount: 0,
              pageCount: 0,
            });
            await safeReply(interaction, {
              ephemeral: true,
              content: "Invalid clan tag format. Use a valid clan tag with or without `#`.",
            });
            return;
          }

          let displayedClanCount = 0;
          let totalAssignmentCount = 0;
          let uniquePlayerCount = 0;
          let pageCount = 0;

          try {
            const displayRows = await listTrackedClanRepDisplayRowsForClanTags(
              normalizedFilterClanTag ? [normalizedFilterClanTag] : null,
            );

            if (normalizedFilterClanTag && displayRows.length === 0) {
              logTrackedClanRepListOutcome({
                outcome: "tracked_clan_not_found",
                guildId: interaction.guildId ?? null,
                actorDiscordId: interaction.user.id,
                clanFilter: normalizedFilterClanTag,
                displayedClanCount: 0,
                totalAssignmentCount: 0,
                uniquePlayerCount: 0,
                pageCount: 0,
              });
              await safeReply(interaction, {
                ephemeral: true,
                content: `Tracked clan ${normalizedFilterClanTag} was not found.`,
              });
              return;
            }

            if (!normalizedFilterClanTag && displayRows.length === 0) {
              logTrackedClanRepListOutcome({
                outcome: "no_tracked_clans",
                guildId: interaction.guildId ?? null,
                actorDiscordId: interaction.user.id,
                clanFilter: null,
                displayedClanCount: 0,
                totalAssignmentCount: 0,
                uniquePlayerCount: 0,
                pageCount: 0,
              });
              await safeReply(interaction, {
                ephemeral: true,
                content: "No tracked clans in the database.",
              });
              return;
            }

            displayedClanCount = displayRows.length;
            totalAssignmentCount = displayRows.reduce(
              (sum, row) => sum + row.repPlayerTags.length,
              0,
            );

            const uniquePlayerTags = [
              ...new Set(displayRows.flatMap((row) => row.repPlayerTags)),
            ];
            uniquePlayerCount = uniquePlayerTags.length;

            const linkedNameByTag = await loadLinkedNameByTagForPlayerTags(uniquePlayerTags);
            const accountRows =
              uniquePlayerTags.length > 0
                ? await buildAccountDisplayRows({
                    guildId: interaction.guildId ?? "",
                    linkedNameByTag,
                    tags: uniquePlayerTags,
                  })
                : [];
            const accountRowByTag = new Map(
              accountRows.map((row) => [row.tag, row] as const),
            );
            const townHallEmojiByLevel = await resolveTownHallEmojiMap(client);

            const sectionBlocks = displayRows.flatMap((clanRow) =>
              buildTrackedClanRepSectionBlocks({
                clanTag: clanRow.clanTag,
                clanName: clanRow.clanName,
                playerRows: clanRow.repPlayerTags
                  .map((tag) => accountRowByTag.get(tag) ?? null)
                  .filter((row): row is TrackedClanRepListDisplayRow => Boolean(row)),
                townHallEmojiByLevel,
              }),
            );
            const pageContents = paginateTrackedClanBlocks(sectionBlocks);
            pageCount = pageContents.length > 0 ? pageContents.length : 1;
            const refreshPrefix = `tracked-clan-rep-list:${interaction.id}`;
            let page = 0;
            const renderPage = (pageIndex: number) => ({
              embeds: [
                new EmbedBuilder()
                  .setTitle(`Tracked Clan Reps (${totalAssignmentCount})`)
                  .setDescription(pageContents[pageIndex] ?? "")
                  .setColor(0x57f287)
                  .setFooter({ text: `Page ${pageIndex + 1}/${pageCount}` }),
              ],
              components:
                pageCount > 1
                  ? [buildTrackedClanListRow(refreshPrefix, pageIndex, pageCount)]
                  : [],
            });

            await interaction.editReply(renderPage(page));

            const message = await interaction.fetchReply();
            if (pageCount > 1) {
              const collector = message.createMessageComponentCollector({
                componentType: ComponentType.Button,
                time: 10 * 60 * 1000,
                filter: (button) =>
                  button.user.id === interaction.user.id &&
                  button.customId.startsWith(`${refreshPrefix}:`),
              });

              collector.on("collect", async (button: ButtonInteraction) => {
                try {
                  if (button.user.id !== interaction.user.id) {
                    return;
                  }
                  if (button.customId === `${refreshPrefix}:prev`) {
                    page = Math.max(0, page - 1);
                  } else if (button.customId === `${refreshPrefix}:next`) {
                    page = Math.min(pageCount - 1, page + 1);
                  } else {
                    return;
                  }
                  await button.update(renderPage(page));
                } catch (error) {
                  console.error(
                    `[tracked-clan] stage=rep_list_pagination_update_failed command=clan:rep:list guild_id=${interaction.guildId ?? "none"} actor_discord_id=${interaction.user.id} page=${page + 1} error=${formatError(error)}`,
                  );
                  if (!button.replied && !button.deferred) {
                    try {
                      await button.deferUpdate();
                    } catch {
                      // no-op
                    }
                  }
                }
              });

              collector.on("end", async () => {
                try {
                  await interaction.editReply({
                    embeds: renderPage(page).embeds,
                    components: [],
                  });
                } catch {
                  // no-op
                }
              });
            }

            logTrackedClanRepListOutcome({
              outcome: "success",
              guildId: interaction.guildId ?? null,
              actorDiscordId: interaction.user.id,
              clanFilter: normalizedFilterClanTag,
              displayedClanCount,
              totalAssignmentCount,
              uniquePlayerCount,
              pageCount,
            });
            return;
          } catch (error) {
            const failure = toFailureTelemetry(error);
            console.error(
              `[tracked-clan] event=rep_list command=clan:rep:list guild_id=${interaction.guildId ?? "none"} actor_discord_id=${interaction.user.id} clan_filter=${normalizedFilterClanTag ?? "none"} displayed_clan_count=${displayedClanCount} total_assignment_count=${totalAssignmentCount} unique_player_count=${uniquePlayerCount} page_count=${pageCount} outcome=failed error_category=${failure.errorCategory} error_code=${failure.errorCode} timeout=${failure.timeout} error=${formatError(error)}`,
            );
            throw error;
          }
        }

        if (subcommand === "timezone") {
          const userInput = interaction.options.getString("user", true);
          const discordUserId = normalizeTrackedClanRepTimezoneUserInput(userInput);
          if (!discordUserId) {
            await safeReply(interaction, {
              ephemeral: true,
              content: "Invalid Discord user format. Use a valid Discord user ID.",
            });
            return;
          }

          const isTrackedRep = await hasTrackedClanRepAssignmentForDiscordUserId(discordUserId);
          if (!isTrackedRep) {
            await safeReply(interaction, {
              ephemeral: true,
              content: `<@${discordUserId}> is not currently linked to any configured tracked clan rep account.`,
            });
            return;
          }

          const timeZoneInput = interaction.options.getString("timezone", true);
          const normalizedTimeZone = normalizeSyncTimeZone(timeZoneInput);
          if (!normalizedTimeZone) {
            await safeReply(interaction, {
              ephemeral: true,
              content: INVALID_TIMEZONE_MESSAGE,
            });
            return;
          }

          const saved = await upsertTrackedClanRepUserTimezone(prisma as any, {
            discordUserId,
            timeZone: normalizedTimeZone,
            updatedByDiscordUserId: interaction.user.id,
          });
          if (!saved) {
            await safeReply(interaction, {
              ephemeral: true,
              content: "Failed to save the rep timezone profile.",
            });
            return;
          }

          const previewNow = new Date();
          const localTimePreview = formatTrackedClanRepLocalTime(previewNow, saved.timeZone);
          await safeReply(interaction, {
            ephemeral: true,
            content: [
              `Set timezone for <@${discordUserId}> to ${saved.timeZone}.`,
              `Current local time: ${localTimePreview}.`,
            ].join("\n"),
          });
          return;
        }

        if (subcommand === "time") {
          const clanInput = interaction.options.getString("clan", false);
          const normalizedFilterClanTag =
            clanInput === null ? null : normalizeClanTag(clanInput);
          if (clanInput !== null && !normalizedFilterClanTag) {
            await safeReply(interaction, {
              ephemeral: true,
              content: "Invalid clan tag format. Use a valid clan tag with or without `#`.",
            });
            return;
          }

          const now = new Date();
          const timeRows = await listTrackedClanRepTimeRowsForClanTags(
            normalizedFilterClanTag ? [normalizedFilterClanTag] : null,
          );

          if (normalizedFilterClanTag && timeRows.length === 0) {
            const trackedClan = await prisma.trackedClan.findUnique({
              where: { tag: normalizedFilterClanTag },
              select: { tag: true },
            });
            await safeReply(interaction, {
              ephemeral: visibility !== "public",
              content: trackedClan
                ? `Tracked clan ${normalizedFilterClanTag} has no configured reps yet.`
                : `Tracked clan ${normalizedFilterClanTag} was not found.`,
            });
            return;
          }

          if (!normalizedFilterClanTag && timeRows.length === 0) {
            await safeReply(interaction, {
              ephemeral: visibility !== "public",
              content: "No tracked clan reps in the database.",
            });
            return;
          }

          const uniquePlayerTags = [
            ...new Set(timeRows.flatMap((row) => row.repRows.map((repRow) => repRow.playerTag))),
          ];
          const linkedNameByTag = await loadLinkedNameByTagForPlayerTags(uniquePlayerTags);
          const accountRows =
            uniquePlayerTags.length > 0
              ? await buildAccountDisplayRows({
                  guildId: interaction.guildId ?? "",
                  linkedNameByTag,
                  tags: uniquePlayerTags,
                })
              : [];
          const accountRowByTag = new Map(accountRows.map((row) => [row.tag, row] as const));
          const identityRows = await loadTrackedClanRepIdentityRows({
            guildId: interaction.guildId ?? null,
            playerTags: uniquePlayerTags,
          });
          const identityByTag = new Map(identityRows.entries());
          const townHallEmojiByLevel = await resolveTownHallEmojiMap(client);

          const groupsByUser = new Map<
            string,
            {
              headerLabel: string;
              playerRows: Array<{
                playerTag: string;
                playerName: string | null;
                townHall: number | null;
                clanBadge: string | null;
                timeZone: string | null;
              }>;
            }
          >();
          const groupOrder: string[] = [];
          for (const clanRow of timeRows) {
            for (const repRow of clanRow.repRows) {
              const identity = identityByTag.get(repRow.playerTag) ?? null;
              const accountRow = accountRowByTag.get(repRow.playerTag) ?? null;
              const userKey = identity?.discordUserId ?? `unlinked:${repRow.playerTag}`;
              let group = groupsByUser.get(userKey);
              if (!group) {
                group = {
                  headerLabel:
                    identity?.discordMention ??
                    (identity?.discordUserId
                      ? `<@${identity.discordUserId}>`
                      : accountRow?.name ?? "Unlinked rep"),
                  playerRows: [],
                };
                groupsByUser.set(userKey, group);
                groupOrder.push(userKey);
              }

              group.playerRows.push({
                playerTag: repRow.playerTag,
                playerName: accountRow?.name ?? null,
                townHall: accountRow?.townHall ?? null,
                clanBadge: clanRow.clanBadge,
                timeZone: repRow.timeZone,
              });
            }
          }

          const blocks = groupOrder.map((userKey) => {
            const group = groupsByUser.get(userKey);
            if (!group) {
              return "";
            }
            const firstTimeZone = group.playerRows.find((row) => normalizeSyncTimeZone(row.timeZone ?? ""))?.timeZone ?? null;
            return buildTrackedClanRepCompactTimeBlocks({
              townHallEmojiByLevel,
              groups: [
                {
                  headerLabel: group.headerLabel,
                  timeLabel: formatTrackedClanRepLocalTimeHeader(now, firstTimeZone),
                  playerRows: group.playerRows.map((row) => ({
                    playerTag: row.playerTag,
                    playerName: row.playerName,
                    townHall: row.townHall,
                    clanBadge: row.clanBadge,
                  })),
                },
              ],
            })[0] ?? "";
          }).filter((block) => block.length > 0);

          const pageContents = paginateTrackedClanBlocks(blocks);
          const pageCount = pageContents.length > 0 ? pageContents.length : 1;
          const paginatorPrefix = `tracked-clan-rep-time:${interaction.id}`;
          let page = 0;
          const renderPage = (pageIndex: number) => {
            const embed = new EmbedBuilder()
              .setTitle(`Tracked Clan Rep Time (${uniquePlayerTags.length})`)
              .setDescription(pageContents[pageIndex] ?? "")
              .setColor(0x57f287);
            if (pageCount > 1) {
              embed.setFooter({ text: `Page ${pageIndex + 1}/${pageCount}` });
            }
            return {
              embeds: [embed],
              components:
                pageCount > 1 ? [buildTrackedClanListRow(paginatorPrefix, pageIndex, pageCount)] : [],
            };
          };

          await interaction.editReply(renderPage(page));
          const message = await interaction.fetchReply();
          if (pageCount > 1) {
            const collector = message.createMessageComponentCollector({
              componentType: ComponentType.Button,
              time: 10 * 60 * 1000,
              filter: (button) =>
                button.user.id === interaction.user.id &&
                button.customId.startsWith(`${paginatorPrefix}:`),
            });

            collector.on("collect", async (button: ButtonInteraction) => {
              try {
                if (button.user.id !== interaction.user.id) {
                  return;
                }
                if (button.customId === `${paginatorPrefix}:prev`) {
                  page = Math.max(0, page - 1);
                } else if (button.customId === `${paginatorPrefix}:next`) {
                  page = Math.min(pageCount - 1, page + 1);
                } else {
                  return;
                }
                await button.update(renderPage(page));
              } catch (error) {
                console.error(
                  `[tracked-clan] stage=rep_time_pagination_update_failed command=clan:rep:time guild_id=${interaction.guildId ?? "none"} actor_discord_id=${interaction.user.id} page=${page + 1} error=${formatError(error)}`,
                );
                if (!button.replied && !button.deferred) {
                  try {
                    await button.deferUpdate();
                  } catch {
                    // no-op
                  }
                }
              }
            });

            collector.on("end", async () => {
              try {
                await interaction.editReply({
                  embeds: renderPage(page).embeds,
                  components: [],
                });
              } catch {
                // no-op
              }
            });
          }
          return;
        }

        const clanInput = interaction.options.getString("clan", true);
        const clanTag = normalizeClanTag(clanInput);
        if (!clanTag) {
          await safeReply(interaction, {
            ephemeral: true,
            content: "Invalid clan tag format. Use a valid clan tag with or without `#`.",
          });
          return;
        }

        const playerInput = interaction.options.getString("player", true);
        const playerTag = normalizePlayerTag(playerInput);
        if (!playerTag) {
          await safeReply(interaction, {
            ephemeral: true,
            content: "Invalid player tag format. Use a valid player tag with or without `#`.",
          });
          return;
        }

        const trackedClan = await prisma.trackedClan.findUnique({
          where: { tag: clanTag },
          select: { tag: true, name: true },
        });
        if (!trackedClan) {
          await safeReply(interaction, {
            ephemeral: true,
            content: `Tracked clan ${clanTag} was not found.`,
          });
          return;
        }

        if (subcommand === "add") {
          const identityResult = await resolveTrackedClanRepIdentity({
            guildId: interaction.guildId ?? null,
            playerTag,
            cocService,
            allowLiveLookup: true,
          });
          if ("outcome" in identityResult) {
            if (identityResult.outcome === "not_found") {
              await safeReply(interaction, {
                ephemeral: true,
                content: `No persisted identity was found for player ${playerTag}, and the live CoC lookup did not find that player.`,
              });
              return;
            }

            const failure = toFailureTelemetry(identityResult.error);
            console.error(
              `[tracked-clan] event=rep_mutation command=clan:rep:add guild_id=${interaction.guildId ?? "none"} actor_discord_id=${interaction.user.id} clan_tag=${clanTag} player_tag=${playerTag} result=lookup_failed error_category=${failure.errorCategory} error_code=${failure.errorCode} timeout=${failure.timeout} error=${formatError(identityResult.error)}`,
            );
            await safeReply(interaction, {
              ephemeral: true,
              content: "Could not look up that player right now. Please try again or confirm the player tag is correct.",
            });
            return;
          }

          const mutation = await addTrackedClanRepForClan(prisma as any, {
            clanTag,
            playerTag,
            trackedClan,
          });

          const reply = buildTrackedClanRepMutationReply({
            outcome: mutation.outcome,
            clanTag: mutation.clanTag,
            clanName: mutation.clanName,
            playerTag: identityResult.playerTag,
            playerName: identityResult.playerName,
            discordMention: identityResult.discordMention,
          });
          console.info(
            `[tracked-clan] event=rep_mutation command=clan:rep:add guild_id=${interaction.guildId ?? "none"} actor_discord_id=${interaction.user.id} clan_tag=${mutation.clanTag} player_tag=${identityResult.playerTag} result=${mutation.outcome} clan_name=${mutation.clanName ?? "unknown"} player_name=${identityResult.playerName ?? identityResult.playerTag} discord_mention=${identityResult.discordMention ?? "Not linked to Discord"}`,
          );
          if (mutation.outcome === "created") {
            await syncRepRoleForPlayerTagBestEffort(interaction.client, mutation.playerTag);
          }
          await safeReply(interaction, {
            ephemeral: true,
            content: reply,
          });
          return;
        }

        if (subcommand === "remove") {
          const mutation = await removeTrackedClanRepForClan(prisma as any, {
            clanTag,
            playerTag,
            trackedClan,
          });
          let identityResult:
            | TrackedClanRepResolvedIdentityWithSource
            | { outcome: "not_found"; playerTag: string }
            | { outcome: "lookup_failed"; playerTag: string; error: unknown };
          try {
            identityResult = await resolveTrackedClanRepIdentity({
              guildId: interaction.guildId ?? null,
              playerTag,
              allowLiveLookup: false,
            });
          } catch (error) {
            const failure = toFailureTelemetry(error);
            console.error(
              `[tracked-clan] event=rep_mutation_display_enrichment_failed command=clan:rep:remove guild_id=${interaction.guildId ?? "none"} actor_discord_id=${interaction.user.id} clan_tag=${mutation.clanTag} player_tag=${mutation.playerTag} result=${mutation.outcome} error_category=${failure.errorCategory} error_code=${failure.errorCode} timeout=${failure.timeout} error=${formatError(error)}`,
            );
            identityResult = { outcome: "not_found", playerTag: mutation.playerTag };
          }
          const displayIdentity =
            "outcome" in identityResult
              ? {
                  playerTag: mutation.playerTag,
                  playerName: null,
                  discordMention: null,
                }
              : identityResult;
          const reply = buildTrackedClanRepMutationReply({
            outcome: mutation.outcome,
            clanTag: mutation.clanTag,
            clanName: mutation.clanName,
            playerTag: displayIdentity.playerTag,
            playerName: displayIdentity.playerName,
            discordMention: displayIdentity.discordMention,
          });
          console.info(
            `[tracked-clan] event=rep_mutation command=clan:rep:remove guild_id=${interaction.guildId ?? "none"} actor_discord_id=${interaction.user.id} clan_tag=${mutation.clanTag} player_tag=${playerTag} result=${mutation.outcome} clan_name=${mutation.clanName ?? "unknown"} player_name=${displayIdentity.playerName ?? displayIdentity.playerTag} discord_mention=${displayIdentity.discordMention ?? "Not linked to Discord"}`,
          );
          if (mutation.outcome === "removed") {
            await syncRepRoleForPlayerTagBestEffort(interaction.client, mutation.playerTag);
          }
          await safeReply(interaction, {
            ephemeral: true,
            content: reply,
          });
          return;
        }
      }

      if (subcommand === "list") {
        const listType = interaction.options.getString("type", false) as
          | TrackedClanRegistryType
          | null;
        const requestedDisplay = interaction.options.getString("display", false) as
          | "minimal"
          | "detailed"
          | "leaders"
          | null;
        const tagInput = interaction.options.getString("tag", false);
        if (tagInput !== null) {
          if (listType !== null || requestedDisplay !== null) {
            await safeReply(interaction, {
              ephemeral: true,
              content: "`tag` cannot be combined with `type` or `display`.",
            });
            return;
          }

          const tag = normalizeClanTag(tagInput);
          if (!tag) {
            await safeReply(interaction, {
              ephemeral: true,
              content: "Invalid clan tag format. Use a valid clan tag with or without `#`.",
            });
            return;
          }

          const tracked = await listFwaTrackedClansForDisplay({ tag });
          if (tracked.length === 0) {
            await safeReply(interaction, {
              ephemeral: true,
              content: `Tracked clan not found: ${tag}.`,
            });
            return;
          }

          await interaction.editReply({
            embeds: [buildTrackedClanListEmbed(1, buildTrackedClanBlock(tracked[0]), 0, 1)],
            components: [],
          });
          return;
        }
        const displayMode = listType === null ? null : requestedDisplay ?? "minimal";
        if (requestedDisplay === "leaders") {
          await runTrackedClanLeadersList({
            interaction,
            cocService,
            registry: listType as TrackedClanLeadersRegistry | null,
          });
          return;
        }
        if (listType === null) {
          const season = resolveCurrentCwlSeasonKey();
          const [fwaTracked, cwlTracked, raidTracked] = await Promise.all([
            listFwaTrackedClansForDisplay(),
            listCwlTrackedClansForSeason({ season }),
            listRaidTrackedClansForDisplay(),
          ]);

          if (fwaTracked.length === 0 && cwlTracked.length === 0 && raidTracked.length === 0) {
            await safeReply(interaction, {
              ephemeral: true,
              content: "No tracked clans in the database.",
            });
            return;
          }

          const refreshPrefix = `tracked-clan-list:summary:${interaction.id}`;
          const refreshTags = [
            ...fwaTracked.map((clan) => clan.tag),
            ...cwlTracked.map((clan) => clan.tag),
            ...raidTracked.map((clan) => clan.clanTag),
          ];
          let memberCountByTag = await listFwaClanMemberCountsForTags(refreshTags);
          const totalTracked = fwaTracked.length + cwlTracked.length + raidTracked.length;
          const renderOverview = (input: { memberCountByTag: Map<string, number>; refreshing: boolean }) => {
            const sections: Array<{ title: string; lines: string[] }> = [];
            if (fwaTracked.length > 0) {
              sections.push({
                title: "FWA",
                lines: fwaTracked.map((clan) =>
                  buildTrackedClanSummaryLine({
                    ...clan,
                    memberCount: input.memberCountByTag.get(normalizeClanTag(clan.tag) || clan.tag) ?? null,
                  }),
                ),
              });
            }
            if (cwlTracked.length > 0) {
              sections.push({
                title: "CWL",
                lines: cwlTracked.map((clan) =>
                  buildTrackedClanSummaryLine({
                    ...clan,
                    memberCount: input.memberCountByTag.get(normalizeClanTag(clan.tag) || clan.tag) ?? null,
                  }),
                ),
              });
            }
            if (raidTracked.length > 0) {
              sections.push({
                title: "RAIDS",
                lines: raidTracked.map((clan) =>
                  buildRaidTrackedClanSummaryLine({
                    ...clan,
                    memberCount: input.memberCountByTag.get(normalizeClanTag(clan.clanTag) || clan.clanTag) ?? null,
                  }),
                ),
              });
            }

            return {
              embeds: [buildCombinedTrackedClanListEmbed(totalTracked, buildCombinedTrackedClanListDescription(sections))],
              components: buildTrackedClanSummaryRefreshComponents(refreshPrefix, input.refreshing),
            };
          };

          await interaction.editReply(renderOverview({ memberCountByTag, refreshing: false }));

          const message = await interaction.fetchReply();
          const collector = message.createMessageComponentCollector({
            componentType: ComponentType.Button,
            time: 10 * 60 * 1000,
            filter: (button) =>
              button.user.id === interaction.user.id &&
              button.customId === `${refreshPrefix}:refresh`,
          });

          collector.on("collect", async (button: ButtonInteraction) => {
            try {
              if (button.user.id !== interaction.user.id || button.customId !== `${refreshPrefix}:refresh`) {
                return;
              }
              const refreshResult = await refreshTrackedClanSummaryView({
                button,
                interaction,
                cocService,
                viewName: "overview",
                displayedClanTags: refreshTags,
                currentMemberCounts: memberCountByTag,
                render: ({ memberCountByTag: counts, refreshing }) =>
                  renderOverview({ memberCountByTag: counts, refreshing }),
              });
              memberCountByTag = refreshResult.refreshedMemberCounts;
            } catch (err) {
              console.error(`tracked-clan overview member-count refresh failed: ${formatError(err)}`);
              if (!button.replied && !button.deferred) {
                await button.reply({
                  ephemeral: true,
                  content: "Failed to refresh tracked clan member counts.",
                });
              } else {
                await button.followUp({
                  ephemeral: true,
                  content: "Failed to refresh tracked clan member counts.",
                });
              }
            }
          });

          collector.on("end", async () => {
            try {
              await interaction.editReply({
                embeds: renderOverview({ memberCountByTag, refreshing: false }).embeds,
                components: [],
              });
            } catch {
              // no-op
            }
          });
          return;
        }

        if (listType === "CWL") {
          const season = resolveCurrentCwlSeasonKey();
          const tracked = await listCwlTrackedClansForSeason({ season });
          if (tracked.length === 0) {
            await safeReply(interaction, {
              ephemeral: true,
              content: `No CWL tracked clans for season ${season}.`,
            });
            return;
          }

          const cwlEmojiTokens = await resolveCwlTrackedClanEmojiTokens(client);

          if (displayMode === "minimal") {
            const refreshPrefix = `tracked-clan-list:cwl-summary:${interaction.id}`;
            let detailedRows = await listCwlTrackedClansForDetailedDisplay({
              season,
              guildId: interaction.guildId ?? null,
            });
            const renderCwlMinimal = (refreshing: boolean) => {
              const lines = detailedRows.map((clan) =>
                buildCwlTrackedClanMinimalLine(clan, cwlEmojiTokens),
              );
              return {
                embeds: [
                  buildTrackedClanSectionEmbed(
                    "CWL",
                    detailedRows.length,
                    buildCombinedTrackedClanListDescription([{ title: "CWL", lines }]),
                  ),
                ],
                components: buildTrackedClanSummaryRefreshComponents(refreshPrefix, refreshing),
              };
            };
            await interaction.editReply(renderCwlMinimal(false));

            const message = await interaction.fetchReply();
            const collector = message.createMessageComponentCollector({
              componentType: ComponentType.Button,
              time: 10 * 60 * 1000,
              filter: (button) =>
                button.user.id === interaction.user.id &&
                button.customId === `${refreshPrefix}:refresh`,
            });

            collector.on("collect", async (button: ButtonInteraction) => {
              try {
                if (button.user.id !== interaction.user.id || button.customId !== `${refreshPrefix}:refresh`) {
                  return;
                }
                try {
                  await button.update(renderCwlMinimal(true));
                } catch (error) {
                  console.error(
                    `[tracked-clan] stage=cwl_minimal_refresh_update_failed season=${season} error=${formatError(error)}`,
                  );
                  if (!button.replied && !button.deferred) {
                    try {
                      await button.deferUpdate();
                    } catch {
                      // no-op
                    }
                  }
                }

                const refreshResult = await refreshCwlTrackedClanDetailedDisplayWithQueueContext({
                  season,
                  guildId: interaction.guildId ?? null,
                  cocService,
                });
                detailedRows = refreshResult.rows;
                await interaction.editReply(renderCwlMinimal(false));
                if (refreshResult.failedClanCount > 0) {
                  const failedMessage =
                    refreshResult.failedClanCount >= detailedRows.length
                      ? "Failed to refresh tracked clan CWL details for the displayed clans."
                      : "Failed to refresh some tracked clan CWL details.";
                  await button.followUp({
                    ephemeral: true,
                    content: failedMessage,
                  });
                }
              } catch (err) {
                console.error(`tracked-clan CWL detailed refresh failed: ${formatError(err)}`);
                try {
                  await interaction.editReply(renderCwlMinimal(false));
                } catch (restoreErr) {
                  console.error(
                    `[tracked-clan] stage=cwl_minimal_refresh_restore_failed season=${season} displayed_count=${detailedRows.length} error=${formatError(restoreErr)}`,
                  );
                }
                if (!button.replied && !button.deferred) {
                  await button.reply({
                    ephemeral: true,
                    content: "Failed to refresh tracked clan CWL details.",
                  });
                } else {
                  await button.followUp({
                    ephemeral: true,
                    content: "Failed to refresh tracked clan CWL details.",
                  });
                }
              }
            });

            collector.on("end", async () => {
              try {
                await interaction.editReply({
                  embeds: renderCwlMinimal(false).embeds,
                  components: [],
                });
              } catch {
                // no-op
              }
            });
            return;
          }

          let detailedRows = await listCwlTrackedClansForDetailedDisplay({
            season,
            guildId: interaction.guildId ?? null,
          });
          const paginatorPrefix = `tracked-clan-list:cwl:${interaction.id}`;
          let page = 0;
          let refreshing = false;
          let autoRefreshTimer: ReturnType<typeof setInterval> | null = null;
          let autoRefreshStopped = false;
          type DetailedRefreshSummary = {
            displayedCount: number;
            failedCount: number;
            matchedCount: number;
            searchingCount: number;
            idleCount: number;
          };
          const summarizeDetailedRows = (
            rows: CwlTrackedClanDetailedDisplayRow[],
            failedCount = 0,
          ): DetailedRefreshSummary => {
            let matchedCount = 0;
            let searchingCount = 0;
            let idleCount = 0;
            for (const row of rows) {
              if (row.spinStatus === "matched") {
                matchedCount += 1;
              } else if (row.spinStatus === "searching") {
                searchingCount += 1;
              } else {
                idleCount += 1;
              }
            }
            return {
              displayedCount: rows.length,
              failedCount,
              matchedCount,
              searchingCount,
              idleCount,
            };
          };
          let detailedRefreshSummary = summarizeDetailedRows(detailedRows);
          const formatDetailedRefreshSummary = (summary: DetailedRefreshSummary = detailedRefreshSummary): string =>
            `displayed_count=${summary.displayedCount} matched_count=${summary.matchedCount} searching_count=${summary.searchingCount} idle_count=${summary.idleCount} failed_count=${summary.failedCount}`;
          const logDetailedRefresh = (
            status: "started" | "tick_success" | "tick_failed" | "stopped",
            reason?: string,
            error?: unknown,
          ) => {
            const reasonSuffix = reason ? ` reason=${reason}` : "";
            const errorSuffix = error ? ` error=${formatError(error)}` : "";
            const logLine =
              `[tracked-clan] stage=cwl_detailed_refresh_auto status=${status} season=${season} ${formatDetailedRefreshSummary()}${reasonSuffix}${errorSuffix}`;
            if (status === "tick_failed") {
              console.error(logLine);
              return;
            }
            console.info(logLine);
          };
          const buildDetailedLayout = (refreshing: boolean) => {
            const blocks = detailedRows.map((clan) => buildCwlTrackedClanBlock(clan, cwlEmojiTokens));
            const pageContents = paginateTrackedClanBlocks(blocks);
            const aggregateChars =
              pageContents.reduce((sum, value) => sum + value.length, 0) +
              `Tracked Clans (CWL ${season}) (${detailedRows.length})`.length;
            const canRenderSeamlessly = pageContents.length <= 10 && aggregateChars <= 5800;
            if (canRenderSeamlessly) {
              page = 0;
              return {
                embeds: buildCwlTrackedClanSeamlessEmbeds(detailedRows.length, season, pageContents),
                components: buildCwlTrackedClanListComponents(
                  paginatorPrefix,
                  page,
                  pageContents.length,
                  refreshing,
                  false,
                ),
                totalPages: 1,
                paginated: false,
              };
            }

            const totalPages = Math.max(1, pageContents.length);
            if (page >= totalPages) {
              page = totalPages - 1;
            }
            const pageContent = pageContents[page] ?? "";
            return {
              embeds: [
                buildCwlTrackedClanListEmbed(detailedRows.length, season, pageContent, page, totalPages),
              ],
              components: buildCwlTrackedClanListComponents(
                paginatorPrefix,
                page,
                totalPages,
                refreshing,
                true,
              ),
              totalPages,
              paginated: true,
            };
          };

          const stopAutoRefreshTimer = (
            reason: "all_matched" | "collector_ended" | "message_unavailable" | "no_searching_rows",
          ) => {
            if (autoRefreshTimer !== null) {
              clearInterval(autoRefreshTimer);
              autoRefreshTimer = null;
            }
            if (!autoRefreshStopped) {
              autoRefreshStopped = true;
              logDetailedRefresh("stopped", reason);
            }
          };

          const hasSearchingRows = () => detailedRows.some((row) => row.spinStatus === "searching");

          const maybeStartAutoRefreshTimer = () => {
            if (autoRefreshTimer !== null || autoRefreshStopped || refreshing || !hasSearchingRows()) {
              return;
            }
            autoRefreshTimer = setInterval(() => {
              if (refreshing) {
                return;
              }
              void runDetailedRefresh("auto");
            }, 5 * 60 * 1000);
            logDetailedRefresh("started");
          };

          const isPermanentDetailedEditFailure = (err: unknown): boolean => {
            const normalized = formatError(err).toLowerCase();
            return (
              normalized.includes("unknown message") ||
              normalized.includes("unknown interaction") ||
              normalized.includes("unknown webhook") ||
              normalized.includes("missing access") ||
              normalized.includes("message unavailable") ||
              normalized.includes("cannot edit")
            );
          };

          const runDetailedRefresh = async (source: "manual" | "auto", button?: ButtonInteraction) => {
            if (refreshing) {
              if (source === "manual" && button && !button.replied && !button.deferred) {
                try {
                  await button.deferUpdate();
                } catch {
                  // no-op
                }
              }
              return;
            }

            refreshing = true;
            try {
              if (source === "manual" && button) {
                try {
                  await button.update(buildDetailedLayout(true));
                } catch (err) {
                  if (isPermanentDetailedEditFailure(err)) {
                    stopAutoRefreshTimer("message_unavailable");
                    return;
                  }
                  if (!button.replied && !button.deferred) {
                    try {
                      await button.deferUpdate();
                    } catch {
                      // no-op
                    }
                  }
                }
              } else if (source === "auto") {
                try {
                  await interaction.editReply(buildDetailedLayout(true));
                } catch (err) {
                  if (isPermanentDetailedEditFailure(err)) {
                    logDetailedRefresh("tick_failed", "message_unavailable", err);
                    stopAutoRefreshTimer("message_unavailable");
                    return;
                  }
                  throw err;
                }
              }

              let failedCount = 0;
              let failedTags: string[] = [];
              if (source === "manual") {
                const refreshResult = await refreshCwlTrackedClanDetailedDisplayWithQueueContext({
                  season,
                  guildId: interaction.guildId ?? null,
                  cocService,
                });
                detailedRows = refreshResult.rows;
                failedCount = refreshResult.failedClanCount;
                failedTags = refreshResult.failedClanTags;
              } else {
                const searchingTags = detailedRows
                  .filter((row) => row.spinStatus === "searching")
                  .map((row) => row.tag);
                const observedStatuses = await observeCwlTrackedClanSpinStatusWithQueueContext({
                  season,
                  clanTags: searchingTags,
                  cocService,
                });
                detailedRows = detailedRows.map((row) => {
                  const status = observedStatuses.statusesByTag.get(row.tag);
                  return status ? { ...row, spinStatus: status } : row;
                });
                failedTags = observedStatuses.failedClanTags;
                failedCount = failedTags.length;
              }
              detailedRefreshSummary = summarizeDetailedRows(detailedRows, failedCount);
              try {
                await interaction.editReply(buildDetailedLayout(false));
              } catch (err) {
                if (isPermanentDetailedEditFailure(err)) {
                  if (source === "auto") {
                    logDetailedRefresh("tick_failed", "message_unavailable", err);
                  }
                  stopAutoRefreshTimer("message_unavailable");
                  return;
                }
                throw err;
              }
              if (source === "auto") {
                logDetailedRefresh("tick_success");
              }
              if (!hasSearchingRows()) {
                stopAutoRefreshTimer("no_searching_rows");
              }
              if (source === "manual" && button && failedCount > 0) {
                const failedMessage =
                  failedCount >= detailedRows.length
                    ? "Failed to refresh detailed CWL clan data."
                    : `Failed to refresh some CWL clan data: ${failedTags.join(", ")}`;
                await button.followUp({
                  ephemeral: true,
                  content: failedMessage,
                });
              }
            } catch (err) {
              console.error(`tracked-clan CWL detailed refresh failed: ${formatError(err)}`);
              if (source === "auto") {
                logDetailedRefresh("tick_failed", undefined, err);
              }
              try {
                await interaction.editReply(buildDetailedLayout(false));
              } catch (editErr) {
                if (isPermanentDetailedEditFailure(editErr)) {
                  if (source === "auto") {
                    logDetailedRefresh("tick_failed", "message_unavailable", editErr);
                  }
                  stopAutoRefreshTimer("message_unavailable");
                  return;
                }
              }
              if (source === "manual" && button) {
                if (!button.replied && !button.deferred) {
                  await button.reply({
                    ephemeral: true,
                    content: "Failed to update clan CWL list page.",
                  });
                }
              }
            } finally {
              refreshing = false;
              if (!autoRefreshStopped && hasSearchingRows()) {
                maybeStartAutoRefreshTimer();
              }
            }
          };

          await interaction.editReply(buildDetailedLayout(false));
          maybeStartAutoRefreshTimer();

          const message = await interaction.fetchReply();
          const collector = message.createMessageComponentCollector({
            componentType: ComponentType.Button,
            time: 10 * 60 * 1000,
          });

          collector.on("collect", async (button: ButtonInteraction) => {
            try {
              if (button.user.id !== interaction.user.id) {
                await button.reply({
                  content: "Only the command user can control this paginator.",
                  ephemeral: true,
                });
                return;
              }
              if (
                button.customId !== `${paginatorPrefix}:prev` &&
                button.customId !== `${paginatorPrefix}:next` &&
                button.customId !== `${paginatorPrefix}:refresh`
              ) {
                return;
              }

              if (button.customId === `${paginatorPrefix}:refresh`) {
                await runDetailedRefresh("manual", button);
                return;
              }

              const currentRender = buildDetailedLayout(false);
              if (currentRender.paginated) {
                if (button.customId.endsWith(":prev")) page = Math.max(0, page - 1);
                if (button.customId.endsWith(":next")) page = Math.min(currentRender.totalPages - 1, page + 1);

                const nextRender = buildDetailedLayout(false);
                await button.update({
                  embeds: nextRender.embeds,
                  components: nextRender.components,
                });
              }
            } catch (err) {
              console.error(`tracked-clan CWL detailed refresh failed: ${formatError(err)}`);
              if (!button.replied && !button.deferred) {
                await button.reply({
                  ephemeral: true,
                  content: "Failed to update clan CWL list page.",
                });
              }
            }
          });

          collector.on("end", async () => {
            if (autoRefreshTimer !== null) {
              clearInterval(autoRefreshTimer);
              autoRefreshTimer = null;
            }
            if (!autoRefreshStopped) {
              autoRefreshStopped = true;
              logDetailedRefresh("stopped", "collector_ended");
            }
            try {
              await interaction.editReply({
                ...buildDetailedLayout(false),
                components: [],
              });
            } catch {
              // no-op
            }
          });
          return;
        }

        if (listType === "RAIDS") {
          let tracked = await listRaidTrackedClansForDisplay();
          if (tracked.length === 0) {
            await safeReply(interaction, {
              ephemeral: true,
              content: "No RAIDS tracked clans in the database.",
            });
            return;
          }

          if (displayMode === "minimal") {
            const refreshPrefix = `tracked-clan-list:raids-summary:${interaction.id}`;
            const refreshTags = tracked.map((clan) => normalizeRaidTrackedClanTag(clan.clanTag) || clan.clanTag);
            let memberCountByTag = await listFwaClanMemberCountsForTags(refreshTags);
            const renderRaidsMinimal = (input: { memberCountByTag: Map<string, number>; refreshing: boolean }) => {
              const lines = tracked.map((clan) =>
                buildRaidTrackedClanSummaryLine({
                  ...clan,
                  memberCount: input.memberCountByTag.get(normalizeClanTag(clan.clanTag) || clan.clanTag) ?? null,
                }),
              );
              return {
                embeds: [
                  buildTrackedClanSectionEmbed(
                    "RAIDS",
                    tracked.length,
                    buildCombinedTrackedClanListDescription([{ title: "RAIDS", lines }]),
                  ),
                ],
                components: buildTrackedClanSummaryRefreshComponents(refreshPrefix, input.refreshing),
              };
            };
            await interaction.editReply(renderRaidsMinimal({ memberCountByTag, refreshing: false }));

            const message = await interaction.fetchReply();
            const collector = message.createMessageComponentCollector({
              componentType: ComponentType.Button,
              time: 10 * 60 * 1000,
              filter: (button) =>
                button.user.id === interaction.user.id &&
                button.customId === `${refreshPrefix}:refresh`,
            });

            collector.on("collect", async (button: ButtonInteraction) => {
              try {
                if (button.user.id !== interaction.user.id || button.customId !== `${refreshPrefix}:refresh`) {
                  return;
                }
                const refreshResult = await refreshTrackedClanSummaryView({
                  button,
                  interaction,
                  cocService,
                  viewName: "raids-minimal",
                  displayedClanTags: refreshTags,
                  currentMemberCounts: memberCountByTag,
                  render: ({ memberCountByTag: counts, refreshing }) =>
                    renderRaidsMinimal({ memberCountByTag: counts, refreshing }),
                });
                memberCountByTag = refreshResult.refreshedMemberCounts;
              } catch (err) {
                console.error(`tracked-clan RAIDS member-count refresh failed: ${formatError(err)}`);
                if (!button.replied && !button.deferred) {
                  await button.reply({
                    ephemeral: true,
                    content: "Failed to refresh tracked clan member counts.",
                  });
                } else {
                  await button.followUp({
                    ephemeral: true,
                    content: "Failed to refresh tracked clan member counts.",
                  });
                }
              }
            });

            collector.on("end", async () => {
              try {
                await interaction.editReply({
                  embeds: renderRaidsMinimal({ memberCountByTag, refreshing: false }).embeds,
                  components: [],
                });
              } catch {
                // no-op
              }
            });
            return;
          }

          let blocks = buildRaidTrackedClanListLines(tracked);
          let pages = paginateTextLines(blocks);
          let page = 0;
          let refreshing = false;
          const paginatorPrefix = `tracked-clan-list:raids:${interaction.id}`;

          await interaction.editReply({
            embeds: [buildRaidTrackedClanListEmbed(tracked.length, pages[page], page, pages.length)],
            components: buildRaidTrackedClanListComponents(
              paginatorPrefix,
              page,
              pages.length,
              refreshing,
            ),
          });

          const message = await interaction.fetchReply();
          const collector = message.createMessageComponentCollector({
            componentType: ComponentType.Button,
            time: 10 * 60 * 1000,
            filter: (button) =>
              button.user.id === interaction.user.id &&
              (button.customId === `${paginatorPrefix}:refresh` ||
                button.customId === `${paginatorPrefix}:prev` ||
                button.customId === `${paginatorPrefix}:next`),
          });

          collector.on("collect", async (button: ButtonInteraction) => {
            try {
              if (button.user.id !== interaction.user.id) {
                await button.reply({
                  content: "Only the command user can control this paginator.",
                  ephemeral: true,
                });
                return;
              }

              if (button.customId === `${paginatorPrefix}:refresh`) {
                if (refreshing) {
                  return;
                }

                refreshing = true;
                const currentEmbed = buildRaidTrackedClanListEmbed(
                  tracked.length,
                  pages[page],
                  page,
                  pages.length,
                );
                await button.update({
                  embeds: [currentEmbed],
                  components: buildRaidTrackedClanListComponents(
                    paginatorPrefix,
                    page,
                    pages.length,
                    true,
                  ),
                });

                try {
                  const refreshResult = await refreshRaidTrackedClanListWithQueueContext({
                    cocService,
                  });
                  tracked = await listRaidTrackedClansForDisplay();
                  blocks = buildRaidTrackedClanListLines(tracked);
                  pages = paginateTextLines(blocks);
                  page = Math.min(page, pages.length - 1);
                  if (tracked.length === 0 || pages.length === 0) {
                    await interaction.editReply({
                      content: "No RAIDS tracked clans in the database.",
                      embeds: [],
                      components: [],
                    });
                    return;
                  }

                  if (refreshResult.joinTypeRefreshFailures.length > 0) {
                    console.error(
                      `[tracked-clan] stage=raids_refresh_failed tags=${formatTagListForSummary(refreshResult.joinTypeRefreshFailures)}`,
                    );
                  }

                  await interaction.editReply({
                    embeds: [buildRaidTrackedClanListEmbed(tracked.length, pages[page], page, pages.length)],
                    components: buildRaidTrackedClanListComponents(
                      paginatorPrefix,
                      page,
                      pages.length,
                      false,
                    ),
                  });
                } catch (err) {
                  console.error(`tracked-clan RAIDS list refresh failed: ${formatError(err)}`);
                  await interaction.editReply({
                    embeds: [currentEmbed],
                    components: buildRaidTrackedClanListComponents(
                      paginatorPrefix,
                      page,
                      pages.length,
                      false,
                    ),
                  });
                  await button.followUp({
                    ephemeral: true,
                    content: "Failed to refresh tracked-clan RAIDS data.",
                  });
                } finally {
                  refreshing = false;
                }
                return;
              }

              if (button.customId !== `${paginatorPrefix}:prev` && button.customId !== `${paginatorPrefix}:next`) {
                return;
              }

              if (button.customId.endsWith(":prev")) page = Math.max(0, page - 1);
              if (button.customId.endsWith(":next")) page = Math.min(pages.length - 1, page + 1);

              await button.update({
                embeds: [buildRaidTrackedClanListEmbed(tracked.length, pages[page], page, pages.length)],
                components: buildRaidTrackedClanListComponents(
                  paginatorPrefix,
                  page,
                  pages.length,
                  false,
                ),
              });
            } catch (err) {
              console.error(`tracked-clan RAIDS list paginator failed: ${formatError(err)}`);
              if (!button.replied && !button.deferred) {
                await button.reply({
                  ephemeral: true,
                  content: "Failed to update clan RAIDS list page.",
                });
              }
            }
          });

          collector.on("end", async () => {
            try {
              await interaction.editReply({
                embeds: [buildRaidTrackedClanListEmbed(tracked.length, pages[page], page, pages.length)],
                components: [],
              });
            } catch {
              // no-op
            }
          });
          return;
        }

        if (listType === "FWA" && displayMode === "minimal") {
          const fwaMinimalState = await loadFwaTrackedClanMinimalListState();
          if (fwaMinimalState.trackedClans.length === 0) {
            await safeReply(interaction, {
              ephemeral: true,
              content:
              "No tracked clans in the database. You can still set TRACKED_CLANS in .env as fallback.",
            });
            return;
          }
          const refreshPrefix = `tracked-clan-list:fwa-summary:${interaction.id}`;
          let memberCountByTag = fwaMinimalState.memberCountByTag;
          const renderFwaMinimal = (input: { memberCountByTag: Map<string, number>; refreshing: boolean }) =>
            buildFwaTrackedClanMinimalListRender({
              refreshPrefix,
              trackedClans: fwaMinimalState.trackedClans,
              memberCountByTag: input.memberCountByTag,
              refreshing: input.refreshing,
            });
          await interaction.editReply(renderFwaMinimal({ memberCountByTag, refreshing: false }));

          const message = await interaction.fetchReply();
          const collector = message.createMessageComponentCollector({
            componentType: ComponentType.Button,
            time: 10 * 60 * 1000,
            filter: (button) =>
              button.user.id === interaction.user.id &&
              button.customId === `${refreshPrefix}:refresh`,
          });

          collector.on("collect", async (button: ButtonInteraction) => {
            try {
              if (button.user.id !== interaction.user.id || button.customId !== `${refreshPrefix}:refresh`) {
                return;
              }
              const refreshResult = await refreshTrackedClanSummaryView({
                button,
                interaction,
                cocService,
                viewName: "fwa-minimal",
                displayedClanTags: fwaMinimalState.refreshTags,
                currentMemberCounts: memberCountByTag,
                render: ({ memberCountByTag: counts, refreshing }) =>
                  renderFwaMinimal({ memberCountByTag: counts, refreshing }),
              });
              memberCountByTag = refreshResult.refreshedMemberCounts;
            } catch (err) {
              console.error(`tracked-clan FWA member-count refresh failed: ${formatError(err)}`);
              if (!button.replied && !button.deferred) {
                await button.reply({
                  ephemeral: true,
                  content: "Failed to refresh tracked clan member counts.",
                });
              } else {
                await button.followUp({
                  ephemeral: true,
                  content: "Failed to refresh tracked clan member counts.",
                });
              }
            }
          });

          collector.on("end", async () => {
            try {
              await interaction.editReply({
                embeds: renderFwaMinimal({ memberCountByTag, refreshing: false }).embeds,
                components: [],
              });
            } catch {
              // no-op
            }
          });
          return;
        }

        const tracked = await listFwaTrackedClansForDisplay();

        if (tracked.length === 0) {
          await safeReply(interaction, {
            ephemeral: true,
            content:
              "No tracked clans in the database. You can still set TRACKED_CLANS in .env as fallback.",
          });
          return;
        }

        const blocks = tracked.map((clan) => buildTrackedClanBlock(clan));
        const pages = paginateTrackedClanBlocks(blocks);
        let page = 0;
        const paginatorPrefix = `tracked-clan-list:${interaction.id}`;

        await interaction.editReply({
          embeds: [buildTrackedClanListEmbed(tracked.length, pages[page], page, pages.length)],
          components: pages.length > 1 ? [buildTrackedClanListRow(paginatorPrefix, page, pages.length)] : [],
        });

        if (pages.length <= 1) {
          return;
        }

        const message = await interaction.fetchReply();
        const collector = message.createMessageComponentCollector({
          componentType: ComponentType.Button,
          time: 10 * 60 * 1000,
        });

        collector.on("collect", async (button: ButtonInteraction) => {
          try {
            if (button.user.id !== interaction.user.id) {
              await button.reply({
                content: "Only the command user can control this paginator.",
                ephemeral: true,
              });
              return;
            }
            if (
              button.customId !== `${paginatorPrefix}:prev` &&
              button.customId !== `${paginatorPrefix}:next`
            ) {
              return;
            }

            if (button.customId.endsWith(":prev")) page = Math.max(0, page - 1);
            if (button.customId.endsWith(":next")) page = Math.min(pages.length - 1, page + 1);

            await button.update({
              embeds: [buildTrackedClanListEmbed(tracked.length, pages[page], page, pages.length)],
              components: [buildTrackedClanListRow(paginatorPrefix, page, pages.length)],
            });
          } catch (err) {
            console.error(`tracked-clan list paginator failed: ${formatError(err)}`);
            if (!button.replied && !button.deferred) {
              await button.reply({ ephemeral: true, content: "Failed to update clan list page." });
            }
          }
        });

        collector.on("end", async () => {
          try {
            await interaction.editReply({
              embeds: [buildTrackedClanListEmbed(tracked.length, pages[page], page, pages.length)],
              components: [],
            });
          } catch {
            // no-op
          }
        });
        return;
      }

      if (subcommand === "cwl-tags") {
        const rawCwlTags = interaction.options.getString("cwl-tags", true);
        const result = await addCwlClanTagsForSeason({
          rawTags: rawCwlTags,
        });
        const hydrationTags = [...new Set([...result.added, ...result.alreadyExisting])];
        const hydrationPromise =
          cocService && hydrationTags.length > 0
            ? ensureAndHydrateCwlTrackedClanMetadataForSeason({
                season: result.season,
                clanTags: hydrationTags,
                cocService,
                ensureRows: false,
              })
            : Promise.resolve({
                season: result.season,
                requestedCount: 0,
                ensuredCount: 0,
                hydratedCount: 0,
                skippedCount: 0,
              });

        await safeReply(interaction, {
          ephemeral: true,
          content: [
            `Updated CWL tracked clans for season ${result.season}.`,
            `added: ${formatTagListForSummary(result.added)}`,
            `already existed: ${formatTagListForSummary(result.alreadyExisting)}`,
            `invalid: ${formatTagListForSummary(result.invalid)}`,
            `duplicates in request: ${formatTagListForSummary(result.duplicateInRequest)}`,
          ].join("\n"),
        });
        console.info(
          `[tracked-clan] stage=cwl_tags_final_reply_sent season=${result.season} added_count=${result.added.length} existing_count=${result.alreadyExisting.length}`,
        );
        await hydrationPromise.catch((err) => {
          console.error(
            `[tracked-clan] stage=cwl_tags_metadata_hydration_unhandled_error season=${result.season} error=${formatError(err)}`,
          );
        });
        return;
      }

      if (subcommand === "raid-tags") {
        const rawRaidTags = interaction.options.getString("raid-tags", true);
        if (!String(rawRaidTags ?? "").trim()) {
          await safeReply(interaction, {
            ephemeral: true,
            content: "Please provide at least one raid tag.",
          });
          return;
        }

        const parsedRaidTags = parseRaidTrackedClanTagsInput(rawRaidTags);
        if (parsedRaidTags.validTags.length === 0) {
          await safeReply(interaction, {
            ephemeral: true,
            content: "Raid tags must be valid Clash tags.",
          });
          return;
        }

        const upgrades = interaction.options.getInteger("upgrades", false);
        if (upgrades !== null && parsedRaidTags.validTags.length !== 1) {
          await safeReply(interaction, {
            ephemeral: true,
            content: "upgrades can only be set when exactly one raid tag is provided.",
          });
          return;
        }
        if (upgrades !== null && (upgrades < 2000 || upgrades > 3331)) {
          await safeReply(interaction, {
            ephemeral: true,
            content: "upgrades must be a whole number between 2000 and 3331.",
          });
          return;
        }

        const result = await upsertRaidTrackedClansForTags({
          rawTags: rawRaidTags,
          upgrades,
          cocService,
        });

        await safeReply(interaction, {
          ephemeral: true,
          content: [
            "Updated RAIDS tracked clans.",
            `added: ${formatTagListForSummary(result.added)}`,
            `updated upgrades: ${formatTagListForSummary(result.updated)}`,
            `already-existing: ${formatTagListForSummary(result.alreadyExisting)}`,
            `invalid: ${formatTagListForSummary(result.invalid)}`,
            `duplicates-ignored: ${formatTagListForSummary(result.duplicateInRequest)}`,
            ...(result.joinTypeRefreshFailures.length > 0
              ? [
                  `joinType refresh failures: ${formatTagListForSummary(result.joinTypeRefreshFailures)}`,
                ]
              : []),
          ].join("\n"),
        });
        return;
      }

      if (subcommand === "configure") {
        const tagInput = interaction.options.getString("tag", true);
        const tag = normalizeClanTag(tagInput);
        if (!tag) {
          await safeReply(interaction, {
            ephemeral: true,
            content: "Invalid clan tag format. Use a valid clan tag with or without `#`.",
          });
          return;
        }

        const loseStyle = interaction.options.getString("lose-style", false) as
          | "TRIPLE_TOP_30"
          | "TRADITIONAL"
          | null;
        const mailChannel = interaction.options.getChannel("mail-channel", false);
        const logChannel = interaction.options.getChannel("log-channel", false);
        const leaderChannel = interaction.options.getChannel("leader-channel", false);
        const chatChannel = interaction.options.getChannel("chat-channel", false);
        const clanRole = interaction.options.getRole("clan-role", false);
        const leadRole = interaction.options.getRole("lead-role", false);
        const clanRep = interaction.options.getRole("clan-rep", false);
        const clearClanRep = interaction.options.getBoolean("clear-clan-rep", false) === true;
        const clanBadgeInput = interaction.options.getString("clan-badge", false);
        const shortNameInput = interaction.options.getString("short-name", false);
        const repsInput = interaction.options.getString("reps", false);
        let clanBadge: string | null = null;
        const shortName = shortNameInput ? normalizeClanShortNameInput(shortNameInput) : null;
        const parsedReps = repsInput === null ? null : parseTrackedClanRepTagsInput(repsInput);
        if (mailChannel && (!("isTextBased" in mailChannel) || !(mailChannel as any).isTextBased())) {
          await safeReply(interaction, {
            ephemeral: true,
            content: "Mail channel must be a text-based channel.",
          });
          return;
        }
        if (logChannel && (!("isTextBased" in logChannel) || !(logChannel as any).isTextBased())) {
          await safeReply(interaction, {
            ephemeral: true,
            content: "Log channel must be a text-based channel.",
          });
          return;
        }
        if (leaderChannel && (!("isTextBased" in leaderChannel) || !(leaderChannel as any).isTextBased())) {
          await safeReply(interaction, {
            ephemeral: true,
            content: "Leader channel must be a text-based channel.",
          });
          return;
        }
        if (chatChannel && (!("isTextBased" in chatChannel) || !(chatChannel as any).isTextBased())) {
          await safeReply(interaction, {
            ephemeral: true,
            content: "Chat channel must be a text-based channel.",
          });
          return;
        }
        if (clanRole && !("id" in clanRole)) {
          await safeReply(interaction, {
            ephemeral: true,
            content: "Invalid clan role selected.",
          });
          return;
        }
        if (leadRole && !("id" in leadRole)) {
          await safeReply(interaction, {
            ephemeral: true,
            content: "Invalid lead role selected.",
          });
          return;
        }
        if (clanRep && clearClanRep) {
          await safeReply(interaction, {
            ephemeral: true,
            content: "Use either `clan-rep` or `clear-clan-rep`, not both.",
          });
          return;
        }
        if (clanRep || clearClanRep || loseStyle !== null || repsInput !== null) {
          const configuredGuildId = getConfiguredGuildId();
          if (!configuredGuildId || interaction.guildId !== configuredGuildId) {
            await safeReply(interaction, {
              ephemeral: true,
              content: "Shared FWA policy and representative eligibility can only be changed in the configured server (the alliance owner).",
            });
            return;
          }
        }
        for (const [label, role] of [["clan-role", clanRole], ["lead-role", leadRole]] as const) {
          const repOwner = role ? await findClanUsingRoleAsRepRole(role.id) : null;
          if (role && repOwner) {
            await safeReply(interaction, {
              ephemeral: true,
              content: `Cannot use <@&${role.id}> as ${label}: it is the rep role for ${repOwner}.`,
            });
            return;
          }
        }
        if (clanRep) {
          const guildId = interaction.guildId;
          const repRoleReject = !guildId
            ? "Clan rep roles can only be configured in a server."
            : await (async () => {
                const guildRole =
                  interaction.guild?.roles.cache.get(clanRep.id) ??
                  (await interaction.guild?.roles.fetch(clanRep.id).catch(() => null)) ??
                  null;
                if (!guildRole) return `Cannot use <@&${clanRep.id}> as clan-rep: that role was not found in this server.`;
                const unsafe = assessRepRoleSafety(guildRole, guildId);
                if (unsafe) return `Cannot use <@&${clanRep.id}> as clan-rep: ${REP_ROLE_UNSAFE_MESSAGES[unsafe]}.`;
                const conflict = await findRepRoleConflict({
                  roleId: clanRep.id,
                  guildId,
                  clanTag: tag,
                  pendingOtherRoleIds: [clanRole?.id, leadRole?.id],
                });
                return conflict ? `Cannot use <@&${clanRep.id}> as clan-rep: ${conflict}.` : null;
              })();
          if (repRoleReject) {
            await safeReply(interaction, { ephemeral: true, content: repRoleReject });
            return;
          }
        }
        if (parsedReps && parsedReps.invalidTags.length > 0) {
          await safeReply(interaction, {
            ephemeral: true,
            content: `Invalid rep player tags: ${formatTagListForSummary(parsedReps.invalidTags)}.`,
          });
          return;
        }
        if (clanBadgeInput) {
          try {
            clanBadge = await normalizeClanBadgeInput(interaction, clanBadgeInput);
          } catch (badgeErr) {
            const badgeCode = formatError(badgeErr);
            const badgeHint =
              badgeCode === "CLAN_BADGE_GUILD_REQUIRED"
                ? "Custom clan-badge shortcodes can only be resolved in a server."
                : badgeCode === "CLAN_BADGE_SHORTCODE_NOT_FOUND"
                  ? "Could not find that emoji in this server. Use an existing server emoji, unicode emoji, or full custom emoji format like `<:Logo_Gabbar:123456789012345678>`."
                  : "Invalid clan-badge value. Use unicode emoji, `:emoji_name:` from this server, or full custom emoji format.";
            await safeReply(interaction, {
              ephemeral: true,
              content: badgeHint,
            });
            return;
          }
        }
        const createLoseStyle = loseStyle ?? "TRIPLE_TOP_30";
        const clan = await cocService.getClan(tag);
        const activityService = new ActivityService(cocService);
        // Read the previous binding, capture its membership evidence, revalidate ownership and save as ONE step in the
        // shared exclusive queue, so overlapping configures/removals/reconciles cannot interleave (no stranded
        // intermediate roles, no stale "previous role" evidence).
        const transition = await runRepRoleTransition(async () => {
          const current = await prisma.trackedClan.findUnique({ where: { tag } });
          const currentGuildConfig = interaction.guildId
            ? await prisma.trackedClanGuildConfig.findUnique({
                where: { guildId_clanTag: { guildId: interaction.guildId, clanTag: tag } },
              })
            : null;
          const legacyFallback = interaction.guildId === getConfiguredGuildId() ? current : null;
          const previousRepRoleId = currentGuildConfig
            ? currentGuildConfig.repRoleId
            : current?.repRoleId ?? null;
          const changing =
            Boolean(previousRepRoleId) && (clearClanRep || (clanRep !== null && clanRep.id !== previousRepRoleId));
          if (clanRep) {
            const conflict = await findRepRoleConflict({
              roleId: clanRep.id,
              guildId: interaction.guildId ?? "",
              clanTag: tag,
              pendingOtherRoleIds: [clanRole?.id, leadRole?.id],
            });
            if (conflict) return { kind: "rejected" as const, message: `Cannot use <@&${clanRep.id}> as clan-rep: ${conflict}.` };
          }
          for (const [label, role] of [["clan-role", clanRole], ["lead-role", leadRole]] as const) {
            const repOwner = role ? await findClanUsingRoleAsRepRole(role.id) : null;
            if (role && repOwner && repOwner !== current?.tag) {
              return { kind: "rejected" as const, message: `Cannot use <@&${role.id}> as ${label}: it is the rep role for ${repOwner}.` };
            }
            if (role && repOwner && repOwner === current?.tag) {
              return { kind: "rejected" as const, message: `Cannot use <@&${role.id}> as ${label}: it is this clan's rep role.` };
            }
          }
          let evidence: { roleId: string; userIds: string[] } | null = null;
          if (changing) {
            try {
              evidence = await snapshotRepRoleForRelease(tag, previousRepRoleId ?? undefined);
            } catch (snapshotErr) {
              console.error(`tracked-clan configure rep role snapshot failed for ${tag}: ${formatError(snapshotErr)}`);
              return {
                kind: "rejected" as const,
                message:
                  "Could not read the current rep role membership, so the rep role was not changed (nothing was saved). Please retry.",
              };
            }
          }
          try {
            const row = await prisma.$transaction(async (tx) => {
              const upserted = await tx.trackedClan.upsert({
                where: { tag },
                create: {
                  tag,
                  name: clan.name ?? null,
                  loseStyle: createLoseStyle,
                  mailChannelId: null,
                  logChannelId: null,
                  leaderChannelId: null,
                  chatChannelId: null,
                  clanRoleId: null,
                  leadRoleId: null,
                  repRoleId: null,
                  clanBadge: null,
                  shortName: null,
                },
                update: {
                  name: clan.name ?? null,
                  ...(loseStyle ? { loseStyle } : {}),
                },
              });
              let savedGuildConfig = null;
              if (interaction.guildId) {
                savedGuildConfig = await upsertTrackedClanGuildConfig({
                  db: tx,
                  guildId: interaction.guildId,
                  clanTag: tag,
                  legacy: legacyFallback,
                  update: {
                    ...(mailChannel ? { mailChannelId: mailChannel.id } : {}),
                    ...(logChannel ? { logChannelId: logChannel.id } : {}),
                    ...(leaderChannel ? { leaderChannelId: leaderChannel.id } : {}),
                    ...(chatChannel ? { chatChannelId: chatChannel.id } : {}),
                    ...(clanRole ? { clanRoleId: clanRole.id } : {}),
                    ...(leadRole ? { leadRoleId: leadRole.id } : {}),
                    ...(clanRep ? { repRoleId: clanRep.id } : clearClanRep ? { repRoleId: null } : {}),
                    ...(clanBadgeInput !== null ? { clanBadge } : {}),
                    ...(shortName ? { shortName } : {}),
                  },
                });
              }
              if (repsInput !== null) {
                await replaceTrackedClanRepsForClan(tx as any, {
                  clanTag: tag,
                  playerTags: parsedReps?.validTags ?? [],
                });
              }
              return savedGuildConfig
                ? {
                    ...upserted,
                    clanBadge: savedGuildConfig.clanBadge,
                    shortName: savedGuildConfig.shortName,
                    mailChannelId: savedGuildConfig.mailChannelId,
                    logChannelId: savedGuildConfig.logChannelId,
                    leaderChannelId: savedGuildConfig.leaderChannelId,
                    chatChannelId: savedGuildConfig.chatChannelId,
                    clanRoleId: savedGuildConfig.clanRoleId,
                    leadRoleId: savedGuildConfig.leadRoleId,
                    repRoleId: savedGuildConfig.repRoleId,
                  }
                : upserted;
            });
            noteRepRoleStateChanged();
            return { kind: "saved" as const, saved: row, existing: current, changing, evidence };
          } catch (saveErr) {
            if ((saveErr as { code?: string } | null)?.code === "P2002" && clanRep) {
              return {
                kind: "rejected" as const,
                message: `Cannot use <@&${clanRep.id}> as clan-rep: it is already the rep role of another clan.`,
              };
            }
            throw saveErr;
          }
        });
        if (transition.kind === "rejected") {
          await safeReply(interaction, { ephemeral: true, content: transition.message });
          return;
        }
        const { saved, existing, evidence: repRoleReleaseEvidence } = transition;
        const repRoleChanging = transition.changing;

        if (!existing && interaction.guildId) {
          try {
            await activityService.observeClan(interaction.guildId, tag);
          } catch (observeErr) {
            console.error(
              `tracked-clan configure observe failed for ${tag}: ${formatError(observeErr)}`
            );
          }
        }

        if (interaction.guildId) {
          const activeWar = await cocService.getCurrentWar(tag).catch(() => null);
          const state = String(activeWar?.state ?? "notInWar");
          const opponentTag = normalizeClanTag(String(activeWar?.opponent?.tag ?? ""));
          const opponentName = String(activeWar?.opponent?.name ?? "").trim() || null;
          const warStartTimeRaw = String(activeWar?.startTime ?? "");
          const warStartMatch = warStartTimeRaw.match(
            /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})\.\d{3}Z$/
          );
          const warStartTime = warStartMatch
            ? new Date(
                Date.UTC(
                  Number(warStartMatch[1]),
                  Number(warStartMatch[2]) - 1,
                  Number(warStartMatch[3]),
                  Number(warStartMatch[4]),
                  Number(warStartMatch[5]),
                  Number(warStartMatch[6])
                )
              )
            : null;
          const prepStartTimeRaw = String(activeWar?.preparationStartTime ?? "");
          const prepStartMatch = prepStartTimeRaw.match(
            /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})\.\d{3}Z$/
          );
          const prepStartTime = prepStartMatch
            ? new Date(
                Date.UTC(
                  Number(prepStartMatch[1]),
                  Number(prepStartMatch[2]) - 1,
                  Number(prepStartMatch[3]),
                  Number(prepStartMatch[4]),
                  Number(prepStartMatch[5]),
                  Number(prepStartMatch[6])
                )
              )
            : null;
          const warEndTimeRaw = String(activeWar?.endTime ?? "");
          const warEndMatch = warEndTimeRaw.match(
            /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})\.\d{3}Z$/
          );
          const warEndTime = warEndMatch
            ? new Date(
                Date.UTC(
                  Number(warEndMatch[1]),
                  Number(warEndMatch[2]) - 1,
                  Number(warEndMatch[3]),
                  Number(warEndMatch[4]),
                  Number(warEndMatch[5]),
                  Number(warEndMatch[6])
                )
              )
            : null;
          // The war poller owns existing war state; configure only seeds a new row.
          await createCurrentWarRowIfMissing({
            guildId: interaction.guildId,
            clanTag: tag,
            channelId: interaction.channelId,
            notify: false,
            state,
            prepStartTime,
            startTime: warStartTime,
            endTime: warEndTime,
            opponentTag: opponentTag || null,
            opponentName: opponentName,
            clanName: saved.name ?? null,
          });
        }

        // Rep role sync: persistence above is authoritative; Discord writes are best-effort and retried by the
        // hourly reconcile. The replaced/cleared role is released from the PREVIOUS reps (captured before the save);
        // anything not released is reported so no role is silently stranded.
        const repRoleSyncLines: string[] = [];
        if (repRoleChanging && repRoleReleaseEvidence) {
          try {
            const released = await releaseRepRole(interaction.client, {
              roleId: repRoleReleaseEvidence.roleId,
              clanTag: tag,
              userIds: repRoleReleaseEvidence.userIds,
            });
            repRoleSyncLines.push(formatRepRoleReleaseSummary(released));
          } catch (releaseErr) {
            console.error(`tracked-clan configure rep role release failed for ${tag}: ${formatError(releaseErr)}`);
            repRoleSyncLines.push(
              `<@&${repRoleReleaseEvidence.roleId}> release failed unexpectedly and was not completed; ownership was not verified, so re-check that it is unused before any manual cleanup`,
            );
          }
        }
        if (saved.repRoleId && (clanRep || repsInput !== null)) {
          try {
            const [synced] = await reconcileRepRoles(interaction.client, { clanTags: [tag] });
            if (synced) repRoleSyncLines.push(formatRepRoleReconcileSummary(synced));
          } catch (repRoleErr) {
            repRoleSyncLines.push("rep role sync failed (will retry automatically)");
            console.error(`tracked-clan configure rep role sync failed for ${tag}: ${formatError(repRoleErr)}`);
          }
        }
        const repRoleSyncLine = repRoleSyncLines.length > 0 ? repRoleSyncLines.join("; ") : null;

        const repPlayerTags =
          repsInput === null
            ? (await listTrackedClanRepTagsForClanTags([tag])).get(tag) ?? []
            : parsedReps?.validTags ?? [];
        const summary = [
          `lose-style: ${saved.loseStyle}`,
          `mailChannel: ${saved.mailChannelId ? `<#${saved.mailChannelId}>` : "not set"}`,
          `logChannel: ${saved.logChannelId ? `<#${saved.logChannelId}>` : "not set"}`,
          `leaderChannel: ${saved.leaderChannelId ? `<#${saved.leaderChannelId}>` : "not set"}`,
          `chatChannel: ${saved.chatChannelId ? `<#${saved.chatChannelId}>` : "not set"}`,
          `clanRole: ${saved.clanRoleId ? `<@&${saved.clanRoleId}>` : "not set"}`,
          `leadRole: ${saved.leadRoleId ? `<@&${saved.leadRoleId}>` : "not set"}`,
          `repRole: ${saved.repRoleId ? `<@&${saved.repRoleId}>` : "not set"}`,
          `clanBadge: ${saved.clanBadge ?? "not set"}`,
          `reps: ${repPlayerTags.length > 0 ? repPlayerTags.join(", ") : "not set"}`,
          `shortName: ${saved.shortName ?? "not set"}`,
          ...(repsInput !== null && parsedReps?.duplicateTagsInRequest.length
            ? [`reps duplicates ignored: ${parsedReps.duplicateTagsInRequest.join(", ")}`]
            : []),
          ...(repRoleSyncLine ? [repRoleSyncLine] : []),
        ].join(" | ");

        await safeReply(interaction, {
          ephemeral: true,
          content: existing
            ? `Updated tracked clan ${saved.name ?? "Unknown Clan"} (${saved.tag}) | ${summary}`
            : `Now tracking ${saved.name ?? "Unknown Clan"} (${saved.tag}) | ${summary}`,
        });
        return;
      }

      if (subcommand === "remove") {
        const tagInput = interaction.options.getString("tag", true);
        const tag = normalizeClanTag(tagInput);
        if (!tag) {
          await safeReply(interaction, {
            ephemeral: true,
            content: "Invalid clan tag format. Use a valid clan tag with or without `#`.",
          });
          return;
        }
        const requestedType =
          (interaction.options.getString("type", false) as TrackedClanRegistryType | null) ?? null;
        // Capture rep role evidence and remove the clan as ONE step in the shared exclusive queue (the rep rows go with
        // the clan, so the evidence must be read first). If it cannot be read, refuse rather than strand the role.
        const removal = await runRepRoleTransition(async () => {
          let snapshot: { roleId: string; userIds: string[] } | null = null;
          if (requestedType === null || requestedType === "FWA") {
            try {
              snapshot = await snapshotRepRoleForRelease(tag);
            } catch (snapshotErr) {
              console.error(`tracked-clan remove rep role snapshot failed for ${tag}: ${formatError(snapshotErr)}`);
              return { refused: true as const };
            }
          }
          const outcome = await removeTrackedClanTagFromRegistries({ tag, type: requestedType });
          if (outcome.outcome === "removed" && outcome.removedFrom === "FWA") noteRepRoleStateChanged();
          return { refused: false as const, outcome, snapshot };
        });
        if (removal.refused) {
          await safeReply(interaction, {
            ephemeral: true,
            content: `Could not read ${tag}'s rep role membership, so the clan was not removed. Please retry.`,
          });
          return;
        }
        const { outcome: result, snapshot: repRoleSnapshot } = removal;
        if (result.outcome === "not_found") {
          await safeReply(interaction, {
            ephemeral: true,
            content: `${tag} was not found in ${requestedType ? `${requestedType} tracked clans` : "FWA tracked clans or current-season CWL tracked clans"}.`,
          });
          return;
        }
        if (result.outcome === "ambiguous") {
          await safeReply(interaction, {
            ephemeral: true,
            content:
              `Ambiguous remove for ${tag}: it exists in multiple tracked-clan registries (${result.season}).\n` +
              "Re-run `/clan remove` with `type:FWA`, `type:CWL`, or `type:RAIDS`.",
          });
          return;
        }

        let repRoleReleaseNote = "";
        if (result.removedFrom === "FWA" && repRoleSnapshot) {
          // Release (never delete) the rep role from the removed clan's former reps; report anything left over.
          try {
            const released = await releaseRepRole(interaction.client, { clanTag: tag, ...repRoleSnapshot });
            repRoleReleaseNote = ` Rep role: ${formatRepRoleReleaseSummary(released)}.`;
          } catch (releaseErr) {
            console.error(`tracked-clan remove rep role release failed for ${tag}: ${formatError(releaseErr)}`);
            repRoleReleaseNote = ` Rep role: <@&${repRoleSnapshot.roleId}> release failed unexpectedly and was not completed; ownership was not verified, so re-check that it is unused before any manual cleanup.`;
          }
        }

        if (result.removedFrom === "FWA" && interaction.guildId) {
          await prisma.currentWar.deleteMany({
            where: {
              guildId: interaction.guildId,
              clanTag: tag,
            },
          });
        }

        await safeReply(interaction, {
          ephemeral: true,
          content:
            result.removedFrom === "FWA"
              ? `Removed tracked clan ${tag} from FWA registry.${repRoleReleaseNote}`
              : result.removedFrom === "CWL"
                ? `Removed tracked clan ${tag} from CWL registry for season ${result.season}.`
                : `Removed tracked clan ${tag} from RAIDS registry.`,
        });
      }
    } catch (err) {
      console.error(`tracked-clan command failed: ${formatError(err)}`);
      await safeReply(interaction, {
        ephemeral: true,
        content: "Failed to update tracked clans. Check the clan tag and try again.",
      });
    }
  },
  autocomplete: async (interaction: AutocompleteInteraction) => {
    const focused = interaction.options.getFocused(true);
    const group = interaction.options.getSubcommandGroup(false);
    const subcommand = interaction.options.getSubcommand(false);

    if (group === "rep") {
      if (focused.name === "clan") {
        await interaction.respond(
          await getTrackedClanAutocompleteChoices({
            focusedText: String(focused.value ?? ""),
            limit: 25,
          }),
        );
        return;
      }

      if (focused.name === "player" && subcommand === "add") {
        await interaction.respond(
          await autocompleteTrackedClanRepAddPlayerChoices(String(focused.value ?? "")),
        );
        return;
      }

      if (focused.name === "player" && subcommand === "remove") {
        const clanInput = interaction.options.getString("clan", false);
        const clanTag = normalizeClanTag(clanInput ?? "");
        if (!clanTag) {
          await interaction.respond([]);
          return;
        }
        await interaction.respond(
          await autocompleteTrackedClanRepPlayerChoices({
            guildId: interaction.guildId ?? null,
            clanTag,
            query: String(focused.value ?? ""),
          }),
        );
        return;
      }

      if (focused.name === "user" && subcommand === "timezone") {
        await interaction.respond(
          await autocompleteTrackedClanRepTimezoneUserChoices(String(focused.value ?? "")),
        );
        return;
      }

      if (focused.name === "timezone" && subcommand === "timezone") {
        await interaction.respond(
          autocompleteSyncTimeZones(String(focused.value ?? "")),
        );
        return;
      }

      await interaction.respond([]);
      return;
    }

    if (focused.name !== "tag") {
      await interaction.respond([]);
      return;
    }

    if (subcommand === "list") {
      await interaction.respond(
        await getTrackedClanAutocompleteChoices({
          focusedText: String(focused.value ?? ""),
          limit: 25,
        }),
      );
      return;
    }

    const query = String(focused.value ?? "").trim().toLowerCase();
    if (subcommand === "remove") {
      const season = resolveCurrentCwlSeasonKey();
      const [trackedFwa, trackedCwl, trackedRaid] = await Promise.all([
        prisma.trackedClan.findMany({
          orderBy: { createdAt: "asc" },
          select: { name: true, tag: true },
        }),
        prisma.cwlTrackedClan.findMany({
          where: { season },
          orderBy: { createdAt: "asc" },
          select: { name: true, tag: true },
        }),
        prisma.raidTrackedClan.findMany({
          orderBy: [{ createdAt: "asc" }, { clanTag: "asc" }],
          select: { clanTag: true },
        }),
      ]);

      const choiceByTag = new Map<string, { name: string; value: string }>();
      for (const clan of trackedFwa) {
        const tag = normalizeClanTag(clan.tag);
        if (!tag) continue;
        const label = clan.name?.trim() ? `${clan.name.trim()} (${tag}) [FWA]` : `${tag} [FWA]`;
        choiceByTag.set(tag, { name: label.slice(0, 100), value: tag });
      }
      for (const clan of trackedCwl) {
        const tag = normalizeClanTag(clan.tag);
        if (!tag) continue;
        const existing = choiceByTag.get(tag);
        if (existing) {
          const merged = existing.name.includes(`[CWL ${season}]`)
            ? existing.name
            : `${existing.name} [CWL ${season}]`;
          choiceByTag.set(tag, {
            name: merged.slice(0, 100),
            value: tag,
          });
          continue;
        }
        const label = clan.name?.trim()
          ? `${clan.name.trim()} (${tag}) [CWL ${season}]`
          : `${tag} [CWL ${season}]`;
        choiceByTag.set(tag, { name: label.slice(0, 100), value: tag });
      }
      for (const clan of trackedRaid) {
        const tag = normalizeRaidTrackedClanTag(clan.clanTag);
        if (!tag) continue;
        const existing = choiceByTag.get(`#${tag}`);
        if (existing) {
          const merged = existing.name.includes("[RAIDS]")
            ? existing.name
            : `${existing.name} [RAIDS]`;
          choiceByTag.set(`#${tag}`, {
            name: merged.slice(0, 100),
            value: `#${tag}`,
          });
          continue;
        }
        choiceByTag.set(`#${tag}`, {
          name: `${tag} [RAIDS]`.slice(0, 100),
          value: `#${tag}`,
        });
      }

      const choices = [...choiceByTag.values()]
        .filter(
          (choice) =>
            choice.name.toLowerCase().includes(query) || choice.value.toLowerCase().includes(query)
        )
        .slice(0, 25);

      await interaction.respond(choices);
      return;
    }

    const tracked = await prisma.trackedClan.findMany({
      orderBy: { createdAt: "asc" },
      select: { name: true, tag: true },
    });
    const choices = tracked
      .map((clan) => {
        const tag = normalizeClanTag(clan.tag);
        const label = clan.name?.trim() ? `${clan.name.trim()} (${tag})` : tag;
        return { name: label.slice(0, 100), value: tag };
      })
      .filter(
        (choice) =>
          choice.name.toLowerCase().includes(query) || choice.value.toLowerCase().includes(query)
      )
      .slice(0, 25);

    await interaction.respond(choices);
  },
};

