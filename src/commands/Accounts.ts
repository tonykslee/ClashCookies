import {
  ActionRowBuilder,
  ApplicationCommandOptionType,
  AutocompleteInteraction,
  ButtonBuilder,
  ButtonStyle,
  ChatInputCommandInteraction,
  Client,
  ComponentType,
  EmbedBuilder,
  MessageFlags,
  StringSelectMenuBuilder,
} from "discord.js";
import { formatCompetitiveLeagueBadge, resolveCompetitiveLeagueBadgeMap, type CompetitiveLeagueBadgeMap } from "../helper/competitiveLeagueBadge";
import { Command } from "../Command";
import { canAddWeight, runAddWeightFlow } from "./AccountsAddWeight";
import { formatError } from "../helper/formatError";
import { prisma } from "../prisma";
import {
  normalizeClashTagBareInput,
  normalizeClashTagInput,
  normalizeClashTagWithHash,
} from "../helper/clashTag";
import { listPlayerLinksForDiscordUser } from "../services/PlayerLinkService";
import { playerCurrentService } from "../services/PlayerCurrentService";
import { runWithCoCQueueContext } from "../services/CoCQueueContext";
import {
  buildAccountDisplayRowText,
  buildAccountDisplayRows,
  resolveTownHallEmojiMap,
  type AccountDisplayEmojiMap,
  type AccountDisplayRow,
} from "../services/AccountDisplayService";
import { toFailureTelemetry } from "../services/telemetry/ingest";
import { HOME_VILLAGE_LEAGUE_TIER_RECORDS, normalizeHomeVillageLeagueMatchText } from "../services/HomeVillageLeagueTaxonomy";
import { isWeightLabEnabled } from "../services/web/WeightLabWebServer";
import { openSelfTodoFromAccounts } from "./Todo";
import { buildAccountProfileView, canOpenLinkedAccountProfile, extractAccountProfileAchievements, resolveProfileWarWeight } from "../services/AccountProfileViewService";
import { isAuthoritativeLivePlayerCurrentSource } from "../services/PlayerCurrentFreshness";

type ClanGroup = {
  key: string;
  clanTag: string | null;
  clanName: string | null;
  clanState: "known" | "no_clan" | "unknown";
  isTrackedFwaClan: boolean;
  trackedClanSortOrder: number | null;
  entries: AccountDisplayRow[];
};

type AccountAutocompleteRow = {
  playerTag: string;
  playerName: string | null;
  discordUserId: string | null;
};

type AccountAutocompleteChoice = {
  name: string;
  value: string;
};

type AccountsView = "overview" | "competitive";

const ACCOUNTS_DESCRIPTION_LIMIT = 4096;
const ACCOUNTS_DESCRIPTION_RESERVE = 100;
const ACCOUNTS_USABLE_DESCRIPTION_LIMIT = ACCOUNTS_DESCRIPTION_LIMIT - ACCOUNTS_DESCRIPTION_RESERVE;
const ACCOUNTS_TRUNCATION_LINE = "\u2026and more accounts not shown.";
const ACCOUNTS_REFRESH_QUEUE_SOURCE = "accounts:list:refresh";
const ACCOUNT_OBSERVATION_WINDOW_MS = 24 * 60 * 60 * 1000;
const ACCOUNT_OBSERVATION_WARNING = "⚠️";
const COMPETITIVE_RANK_BY_NAME = new Map(
  HOME_VILLAGE_LEAGUE_TIER_RECORDS.map((record) => [normalizeHomeVillageLeagueMatchText(record.name), record.id]),
);

function competitiveSortRank(row: AccountDisplayRow): number {
  if (row.competitive.status !== "current") return -1;
  return COMPETITIVE_RANK_BY_NAME.get(normalizeHomeVillageLeagueMatchText(row.competitive.leagueName)) ?? -1;
}

function lacksRecentAccountObservation(row: AccountDisplayRow, nowMs: number): boolean {
  const observedAt = row.observedAt?.clan?.getTime();
  return observedAt == null || !Number.isFinite(observedAt) || observedAt > nowMs
    || nowMs - observedAt >= ACCOUNT_OBSERVATION_WINDOW_MS;
}

type AccountsGuildMember = {
  joinedAt?: Date | null;
  joinedTimestamp?: number | null;
};

function normalizeTag(input: string): string {
  return normalizeClashTagInput(input);
}

function sanitizeDisplayText(input: unknown): string | null {
  const normalized = String(input ?? "")
    .replace(/\s+/g, " ")
    .trim();
  return normalized.length > 0 ? normalized : null;
}

function normalizeAutocompleteQuery(input: string): string {
  return normalizeClashTagBareInput(input).toLowerCase();
}

function buildClanProfileMarkdownLink(
  clanName: string | null,
  clanTag: string | null,
): string {
  const normalizedClanTag = normalizeTag(clanTag ?? "");
  const label = sanitizeDisplayText(clanName) || normalizedClanTag || "Unknown Clan";
  if (!normalizedClanTag) return label;
  const encodedTag = normalizedClanTag.replace(/^#/, "");
  return `[${label}](https://link.clashofclans.com/en?action=OpenClanProfile&tag=${encodedTag})`;
}

function buildClanHeadingLabel(group: Pick<ClanGroup, "clanName" | "clanTag">): string {
  const fallbackTag = sanitizeDisplayText(group.clanTag) ?? "Unknown Clan";
  return sanitizeDisplayText(group.clanName) ?? fallbackTag;
}

function buildClanHeadingMarkdown(group: Pick<ClanGroup, "clanName" | "clanTag">): string {
  const label = buildClanHeadingLabel(group);
  const clanTag = normalizeTag(group.clanTag ?? "");
  return clanTag ? buildClanProfileMarkdownLink(label, clanTag) : label;
}

function formatAccountTownHall(entry: AccountDisplayRow, emojiByLevel: AccountDisplayEmojiMap): string {
  const townHall = entry.townHall;
  if (!Number.isInteger(townHall) || Number(townHall) <= 0) return "TH?";
  return emojiByLevel.get(Number(townHall)) ?? `TH${Number(townHall)}`;
}

function buildAccountGroupBlockLines(
  group: ClanGroup,
  townHallEmojiByLevel: AccountDisplayEmojiMap,
  view: AccountsView,
  competitiveBadges: CompetitiveLeagueBadgeMap,
  nowMs: number,
): string[] {
  const lines: string[] = [
    `**${
      group.clanState === "known" && group.clanTag
        ? buildClanHeadingMarkdown(group)
        : group.clanState === "unknown"
          ? "Unknown Clan"
          : "No Clan"
    }**`,
  ];

  for (const entry of group.entries) {
    if (view === "overview") {
      const competitive = entry.competitive;
      const league = competitive.leagueName
        ? competitive.status === "stale"
          ? competitive.leagueName + " (stale)"
          : formatCompetitiveLeagueBadge(competitive.leagueName, competitive.status === "current", competitiveBadges)
        : null;
      const warning = lacksRecentAccountObservation(entry, nowMs) ? ACCOUNT_OBSERVATION_WARNING : null;
      const leading = [league, warning].filter(Boolean).join(" ");
      const row = buildAccountDisplayRowText(entry, townHallEmojiByLevel);
      lines.push(leading ? leading + " " + row : row);
      continue;
    }
    const playerName = sanitizeDisplayText(entry.name) || entry.tag;
    const encodedTag = normalizeTag(entry.tag).replace(/^#/, "");
    const competitive = entry.competitive;
    const league = formatCompetitiveLeagueBadge(competitive.leagueName, competitive.status === "current", competitiveBadges);
    const trophies = competitive.trophies === null
      ? "Trophies unavailable"
      : `${competitive.trophies.toLocaleString("en-US")} trophies`;
    const freshness = competitive.status === "unavailable"
      ? "unavailable · "
      : competitive.status === "stale" ? "stale · " : "";
    lines.push(`${formatAccountTownHall(entry, townHallEmojiByLevel)} [${playerName}](<https://link.clashofclans.com/en/?action=OpenPlayerProfile&tag=${encodedTag}>) \`${entry.tag}\` — ${freshness}${league} · ${trophies}`);
  }

  return lines;
}

function renderAccountPageText(
  lines: string[],
  linkedDiscordLine: string | null,
  headerLines: string[],
): string {
  const body = lines.join("\n").trim();
  const prefixLines = [
    ...(linkedDiscordLine ? [linkedDiscordLine] : []),
    ...headerLines,
  ];
  const prefix = linkedDiscordLine
    ? `${linkedDiscordLine}\n\n${headerLines.join("\n")}`
    : prefixLines.join("\n");
  if (!body) return prefix;
  return prefix ? `${prefix}\n\n${body}` : body;
}

function appendBlockIfFits(
  currentLines: string[],
  blockLines: string[],
  linkedDiscordLine: string | null,
  headerLines: string[],
): string[] | null {
  const nextLines = currentLines.length > 0 ? [...currentLines, "", ...blockLines] : [...blockLines];
  return renderAccountPageText(nextLines, linkedDiscordLine, headerLines).length <= ACCOUNTS_USABLE_DESCRIPTION_LIMIT
    ? nextLines
    : null;
}

function truncateGroupBlockToFit(
  blockLines: string[],
  linkedDiscordLine: string | null,
  headerLines: string[],
): string[] {
  const truncated: string[] = [];
  for (const line of blockLines) {
    const nextLines = [...truncated, line];
    if (renderAccountPageText(nextLines, linkedDiscordLine, headerLines).length > ACCOUNTS_USABLE_DESCRIPTION_LIMIT) {
      break;
    }
    truncated.push(line);
  }

  if (truncated.length < blockLines.length) {
    while (
      truncated.length > 0 &&
      renderAccountPageText([...truncated, ACCOUNTS_TRUNCATION_LINE], linkedDiscordLine, headerLines).length >
        ACCOUNTS_USABLE_DESCRIPTION_LIMIT
    ) {
      truncated.pop();
    }
    if (
      renderAccountPageText([...truncated, ACCOUNTS_TRUNCATION_LINE], linkedDiscordLine, headerLines).length <=
      ACCOUNTS_USABLE_DESCRIPTION_LIMIT
    ) {
      truncated.push(ACCOUNTS_TRUNCATION_LINE);
    }
  }

  return truncated;
}

function buildAccountsTagAutocompleteChoices(
  rows: AccountAutocompleteRow[],
  query: string,
): AccountAutocompleteChoice[] {
  const normalizedQuery = normalizeAutocompleteQuery(query);
  const deduped = new Map<
    string,
    { tag: string; linkedName: string | null; hasDiscordUserId: boolean }
  >();

  for (const row of rows) {
    const tag = normalizeTag(row.playerTag);
    if (!tag) continue;
    const linkedName = sanitizeDisplayText(row.playerName);
    const hasDiscordUserId = Boolean(String(row.discordUserId ?? "").trim());
    const existing = deduped.get(tag);
    if (!existing) {
      deduped.set(tag, { tag, linkedName, hasDiscordUserId });
      continue;
    }

    if (hasDiscordUserId && !existing.hasDiscordUserId) {
      deduped.set(tag, { tag, linkedName, hasDiscordUserId });
      continue;
    }
    if (hasDiscordUserId === existing.hasDiscordUserId && linkedName && !existing.linkedName) {
      deduped.set(tag, { tag, linkedName, hasDiscordUserId });
    }
  }

  const ranked = [...deduped.values()]
    .map((row) => {
      const tagNoHash = row.tag.replace(/^#/, "").toLowerCase();
      const linkedNameLower = row.linkedName?.toLowerCase() ?? "";
      const exactTagMatch = normalizedQuery.length > 0 && tagNoHash === normalizedQuery;
      const prefixTagMatch =
        normalizedQuery.length > 0 &&
        tagNoHash.startsWith(normalizedQuery) &&
        !exactTagMatch;
      const nameMatch =
        normalizedQuery.length > 0 &&
        row.linkedName !== null &&
        linkedNameLower.includes(normalizedQuery);
      const matchRank =
        normalizedQuery.length === 0
          ? 3
          : exactTagMatch
            ? 0
            : prefixTagMatch
              ? 1
              : nameMatch
                ? 2
                : 99;
      return {
        ...row,
        matchRank,
        sortName: row.linkedName?.toLowerCase() ?? "\uffff",
        sortTag: tagNoHash,
      };
    })
    .filter((row) => row.matchRank !== 99)
    .sort((a, b) => {
      if (a.matchRank !== b.matchRank) return a.matchRank - b.matchRank;
      const byName = a.sortName.localeCompare(b.sortName, undefined, {
        sensitivity: "base",
      });
      if (byName !== 0) return byName;
      return a.sortTag.localeCompare(b.sortTag, undefined, { sensitivity: "base" });
    })
    .slice(0, 25);

  return ranked.map((row) => ({
    name: (row.linkedName ? `${row.linkedName} (${row.tag})` : row.tag).slice(0, 100),
    value: row.tag,
  }));
}

function buildGroups(rows: AccountDisplayRow[]): ClanGroup[] {
  const grouped = new Map<string, ClanGroup>();

  for (const row of rows) {
    const clanName = sanitizeDisplayText(row.clanName);
    const clanTag = row.clanTag ? normalizeTag(row.clanTag) : null;
    const key = clanTag ?? (row.clanState === "unknown" ? "__UNKNOWN_CLAN__" : "__NO_CLAN__");

    const bucket = grouped.get(key);
    if (!bucket) {
      grouped.set(key, {
        key,
        clanTag,
        clanName,
        clanState: row.clanState,
        isTrackedFwaClan: row.isTrackedFwaClan,
        trackedClanSortOrder: row.trackedClanSortOrder,
        entries: [row],
      });
    } else {
      if (clanName && !bucket.clanName) bucket.clanName = clanName;
      if (bucket.clanState === "unknown" && row.clanState !== "unknown") {
        bucket.clanState = row.clanState;
      }
      if (!bucket.isTrackedFwaClan && row.isTrackedFwaClan) {
        bucket.isTrackedFwaClan = true;
      }
      if (
        bucket.trackedClanSortOrder === null &&
        row.trackedClanSortOrder !== null &&
        row.trackedClanSortOrder !== undefined
      ) {
        bucket.trackedClanSortOrder = row.trackedClanSortOrder;
      }
      bucket.entries.push(row);
    }
  }

  const groups: ClanGroup[] = [...grouped.entries()]
    .sort((a, b) => {
      const rank = (group: ClanGroup) => {
        if (group.clanState !== "known") {
          return group.clanState === "unknown" ? 2 : 3;
        }
        return group.isTrackedFwaClan ? 0 : 1;
      };
      const rankDelta = rank(a[1]) - rank(b[1]);
      if (rankDelta !== 0) return rankDelta;
      if (a[1].clanState === "known" && b[1].clanState === "known") {
        if (a[1].isTrackedFwaClan !== b[1].isTrackedFwaClan) {
          return a[1].isTrackedFwaClan ? -1 : 1;
        }
        if (a[1].isTrackedFwaClan) {
          const leftSort = a[1].trackedClanSortOrder ?? Number.MAX_SAFE_INTEGER;
          const rightSort = b[1].trackedClanSortOrder ?? Number.MAX_SAFE_INTEGER;
          if (leftSort !== rightSort) return leftSort - rightSort;
        }
      }
      const byLabel = buildClanHeadingLabel(a[1]).localeCompare(buildClanHeadingLabel(b[1]), undefined, {
        sensitivity: "base",
      });
      if (byLabel !== 0) return byLabel;
      return (a[1].clanTag ?? "").localeCompare(b[1].clanTag ?? "", undefined, {
        sensitivity: "base",
      });
    })
    .map(([, value]) => value);

  for (const group of groups) {
    group.entries.sort((a, b) =>
      (b.weight ?? -1) - (a.weight ?? -1)
      || competitiveSortRank(b) - competitiveSortRank(a)
      || a.name.localeCompare(b.name)
      || a.tag.localeCompare(b.tag),
    );
  }

  return groups;
}

function buildPages(input: {
  groups: ClanGroup[];
  townHallEmojiByLevel: AccountDisplayEmojiMap;
  linkedDiscordLine: string | null;
  headerLines: string[];
  view: AccountsView;
  competitiveBadges: CompetitiveLeagueBadgeMap;
  nowMs: number;
}): string[] {
  const { groups, townHallEmojiByLevel, linkedDiscordLine, headerLines, view, competitiveBadges, nowMs } = input;
  const pages: string[] = [];
  let lines: string[] = [];

  for (const group of groups) {
    const groupLines = buildAccountGroupBlockLines(group, townHallEmojiByLevel, view, competitiveBadges, nowMs);
    const appended = appendBlockIfFits(lines, groupLines, linkedDiscordLine, headerLines);
    if (appended !== null) {
      lines = appended;
      continue;
    }

    if (lines.length > 0) {
      pages.push(renderAccountPageText(lines, linkedDiscordLine, headerLines));
      lines = [];
    }

    if (renderAccountPageText(groupLines, linkedDiscordLine, headerLines).length <= ACCOUNTS_USABLE_DESCRIPTION_LIMIT) {
      lines = groupLines;
      continue;
    }

    const truncatedLines = truncateGroupBlockToFit(groupLines, linkedDiscordLine, headerLines);
    if (truncatedLines.length > 0) {
      lines = truncatedLines;
    }
  }

  if (lines.length > 0) {
    pages.push(renderAccountPageText(lines, linkedDiscordLine, headerLines));
  }

  if (pages.length > 0) return pages;
  return linkedDiscordLine
    ? [renderAccountPageText(["No accounts found."], linkedDiscordLine, headerLines)]
    : [renderAccountPageText(["No accounts found."], null, headerLines)];
}

function buildAccountsControlsRow(
  prefix: string,
  page: number,
  totalPages: number,
  refreshing: boolean,
  showAddWeight = false,
  showTodo = false,
  view: AccountsView = "overview",
) {
  const row = new ActionRowBuilder<ButtonBuilder>();
  if (totalPages > 1) {
    row.addComponents(
      new ButtonBuilder()
        .setCustomId(`${prefix}:prev`)
        .setLabel("Prev")
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(page <= 0),
      new ButtonBuilder()
        .setCustomId(`${prefix}:next`)
        .setLabel("Next")
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(page >= totalPages - 1),
    );
  }
  row.addComponents(
    new ButtonBuilder()
      .setCustomId(`${prefix}:refresh`)
      .setLabel(refreshing ? "Refreshing..." : "Refresh")
      .setStyle(ButtonStyle.Primary)
      .setDisabled(refreshing),
  );
  if (showAddWeight) {
    row.addComponents(
      new ButtonBuilder().setCustomId(`${prefix}:addweight`).setLabel("Add Weight").setStyle(ButtonStyle.Secondary),
    );
  }
  if (showTodo) row.addComponents(new ButtonBuilder().setCustomId(`${prefix}:todo`).setLabel("To-do").setStyle(ButtonStyle.Secondary));
  const viewRow = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(`${prefix}:view:overview`)
      .setLabel("Overview")
      .setStyle(view === "overview" ? ButtonStyle.Primary : ButtonStyle.Secondary)
      .setDisabled(view === "overview"),
    new ButtonBuilder()
      .setCustomId(`${prefix}:view:competitive`)
      .setLabel("Competitive")
      .setStyle(view === "competitive" ? ButtonStyle.Primary : ButtonStyle.Secondary)
      .setDisabled(view === "competitive"),
  );
  return [row, viewRow];
}

function profileSelectRow(prefix: string, rows: AccountDisplayRow[]) {
  if (rows.length === 0) return null;
  const select = new StringSelectMenuBuilder()
    .setCustomId(`${prefix}:profile`)
    .setPlaceholder("Open player profile")
    .addOptions(rows.slice(0, 25).map((row) => ({
      label: `${row.name} · TH${row.townHall ?? "?"}`.slice(0, 100),
      value: row.tag,
      description: row.tag,
    })));
  return new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(select);
}

function profileFeatureEnabled(): boolean {
  return ["1", "true", "yes", "on", "enabled"].includes((process.env.DUSK_ACCOUNT_PROFILE_ENABLED ?? "").trim().toLowerCase());
}

function buildEmbeds(
  rows: AccountDisplayRow[],
  townHallEmojiByLevel: AccountDisplayEmojiMap,
  linkedDiscordUserId?: string | null,
  serverMemberSince = "unavailable",
  view: AccountsView = "overview",
  competitiveBadges: CompetitiveLeagueBadgeMap = new Map(),
): EmbedBuilder[] {
  const groups = buildGroups(rows);
  const linkedDiscordLine = linkedDiscordUserId
    ? `Linked Discord: <@${linkedDiscordUserId}>`
    : null;
  const nowMs = Date.now();
  const headerLines = [
    `Server member since: ${serverMemberSince}`,
    ...(view === "overview" && rows.some((row) => lacksRecentAccountObservation(row, nowMs))
      ? [`${ACCOUNT_OBSERVATION_WARNING} No confirmed account observation in the last 24h`]
      : []),
  ];
  const pages = buildPages({ groups, townHallEmojiByLevel, linkedDiscordLine, headerLines, view, competitiveBadges, nowMs });
  return pages.map((description, index) =>
    new EmbedBuilder()
      .setTitle(`${view === "competitive" ? "Competitive Accounts" : "Accounts by Clan"} (${rows.length})`)
      .setDescription(description)
      .setFooter({ text: `Page ${index + 1}/${pages.length}` }),
  );
}

/** Purpose: resolve the displayed target user's current guild membership without substituting the invoker. */
async function resolveTargetGuildMember(
  interaction: ChatInputCommandInteraction,
  targetDiscordUserId: string,
): Promise<AccountsGuildMember | null> {
  const guild = interaction.guild;
  if (!guild?.members?.fetch) return null;
  try {
    return await guild.members.fetch(targetDiscordUserId);
  } catch (err) {
    console.warn(
      `[accounts] command=/accounts stage=target_member_fetch_failed guild=${guild.id} user=${targetDiscordUserId} error=${formatError(err)}`,
    );
    return null;
  }
}

/** Purpose: render the native Discord relative timestamp for the target user's current guild membership. */
function formatServerMemberSince(member: AccountsGuildMember | null): string {
  const joinedAtMs = member?.joinedTimestamp ?? member?.joinedAt?.getTime() ?? null;
  if (joinedAtMs === null || !Number.isFinite(joinedAtMs) || joinedAtMs < 0) return "unavailable";
  return `<t:${Math.floor(joinedAtMs / 1000)}:R>`;
}

async function refreshAccountsPlayerCurrentData(input: {
  cocService: unknown;
  tags: string[];
  guildId: string;
  userId: string;
}): Promise<void> {
  const coc = input.cocService as { getPlayerRaw?: (tag: string) => Promise<any> } | null;
  const getPlayerRaw = coc?.getPlayerRaw?.bind(coc) ?? null;
  if (!getPlayerRaw) return;

  const existingByTag = await playerCurrentService.listPlayerCurrentByTags(input.tags);
  await Promise.all(
    input.tags.map(async (tag) => {
      let livePlayer: any = null;
      try {
        livePlayer = await getPlayerRaw(tag);
      } catch (err) {
        const failure = toFailureTelemetry(err);
        console.error(
          `[accounts] command=/accounts source=${ACCOUNTS_REFRESH_QUEUE_SOURCE} stage=fetch guild=${input.guildId} user=${input.userId} tag=${tag} errorCategory=${failure.errorCategory} errorCode=${failure.errorCode} error=${formatError(err)}`,
        );
        return;
      }

      if (!livePlayer) return;

      try {
        await playerCurrentService.upsertPlayerCurrentFromLivePlayer({
          playerTag: tag,
          livePlayer,
          existing: existingByTag.get(tag) ?? null,
          source: "accounts-refresh",
        });
      } catch (err) {
        const failure = toFailureTelemetry(err);
        console.error(
          `[accounts] command=/accounts source=${ACCOUNTS_REFRESH_QUEUE_SOURCE} stage=upsert guild=${input.guildId} user=${input.userId} tag=${tag} errorCategory=${failure.errorCategory} errorCode=${failure.errorCode} error=${formatError(err)}`,
        );
      }
    }),
  );
}

export const Accounts: Command = {
  name: "accounts",
  description: "List linked accounts grouped by current clan",
  options: [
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
    {
      name: "tag",
      description: "Player tag. Resolves linked Discord ID from local PlayerLink.",
      type: ApplicationCommandOptionType.String,
      required: false,
      autocomplete: true,
    },
    {
      name: "discord-id",
      description: "Discord user to inspect linked accounts",
      required: false,
      type: ApplicationCommandOptionType.User,
    },
  ],
  run: async (
    client: Client,
    interaction: ChatInputCommandInteraction,
    cocService: unknown,
  ) => {
    const guildId = interaction.guildId;
    if (!guildId) {
      await interaction.reply({ ephemeral: true, content: "This command can only be used in a server." });
      return;
    }
    const visibility = interaction.options.getString("visibility", false) ?? "private";
    const isPublic = visibility === "public";
    await interaction.deferReply({ ephemeral: !isPublic });

    // Links are shared by every server, so another server only ever shows a member their own.
    const selfOnly = Boolean(process.env.GUILD_ID && guildId !== process.env.GUILD_ID);
    const rawTag = selfOnly ? "" : (interaction.options.getString("tag", false)?.trim() ?? "");
    const selectedDiscordUser = selfOnly ? null : interaction.options.getUser("discord-id", false);
    if (rawTag && selectedDiscordUser) {
      await interaction.editReply("Use only one of `tag` or `discord-id`.");
      return;
    }

    let targetDiscordUserId = interaction.user.id;
    let linkedDiscordHeaderId: string | null = null;
    let sourceLabel = "your Discord account";
    if (selectedDiscordUser) {
      targetDiscordUserId = selectedDiscordUser.id;
      linkedDiscordHeaderId = selectedDiscordUser.id;
      sourceLabel = `Discord user <@${selectedDiscordUser.id}>`;
    } else if (rawTag) {
      const tag = normalizeClashTagWithHash(rawTag);
      if (!tag) {
        await interaction.editReply("Invalid `tag`.");
        return;
      }

      const local = await prisma.playerLink.findUnique({
        where: { playerTag: tag },
        select: { discordUserId: true },
      });

      const linkedDiscordId = local?.discordUserId ?? null;

      if (!linkedDiscordId) {
        await interaction.editReply(`No Discord link found for player tag \`${tag}\`.`);
        return;
      }
      targetDiscordUserId = linkedDiscordId;
      linkedDiscordHeaderId = linkedDiscordId;
      sourceLabel = `player tag \`${tag}\` (linked Discord ID \`${linkedDiscordId}\`)`;
    }

    const links = await listPlayerLinksForDiscordUser({
      discordUserId: targetDiscordUserId,
    });

    if (links.length === 0) {
      await interaction.editReply(
        `No linked player tags were found for ${sourceLabel}.`,
      );
      return;
    }

    const tags = links
      .map((l) => normalizeTag(l.playerTag))
      .filter((t) => Boolean(t));
    const uniqueTags = [...new Set(tags)];
    const linkedNameByTag = new Map(
      links
        .map((link) => [normalizeTag(link.playerTag), sanitizeDisplayText(link.linkedName)] as const)
        .filter((entry): entry is [string, string] => Boolean(entry[0] && entry[1])),
    );
    const townHallEmojiByLevel = await resolveTownHallEmojiMap(client);
    // Weight Lab history is private, so its verified weights show only to the member they belong to.
    const verifiedWeightsFor = isWeightLabEnabled(process.env) && targetDiscordUserId === interaction.user.id ? targetDiscordUserId : null;
    const [rows, targetGuildMember] = await Promise.all([
      buildAccountDisplayRows({
        includeObservations: true,
        guildId,
        linkedNameByTag,
        tags: uniqueTags,
        verifiedWeightsFor,
      }),
      resolveTargetGuildMember(interaction, targetDiscordUserId),
    ]);
    const competitiveBadges = await resolveCompetitiveLeagueBadgeMap(client);
    let embedsByView = {
      overview: buildEmbeds(rows, townHallEmojiByLevel, linkedDiscordHeaderId, formatServerMemberSince(targetGuildMember), "overview", competitiveBadges),
      competitive: buildEmbeds(rows, townHallEmojiByLevel, linkedDiscordHeaderId, formatServerMemberSince(targetGuildMember), "competitive", competitiveBadges),
    };
    const prefix = `accounts:${interaction.id}`;
    // Only authorized members are offered Add Weight; every use re-checks.
    const showAddWeight = !selfOnly && (await canAddWeight(interaction));
    const showTodo = !selfOnly && !rawTag && targetDiscordUserId === interaction.user.id;
    const showProfiles = profileFeatureEnabled() && !rawTag && !selectedDiscordUser && targetDiscordUserId === interaction.user.id;
    const profiles = showProfiles ? profileSelectRow(prefix, rows) : null;
    let page = 0;
    let refreshing = false;
    let view: AccountsView = "overview";
    const controls = () => [
      ...buildAccountsControlsRow(prefix, page, embedsByView[view].length, refreshing, showAddWeight, showTodo, view),
      ...(profiles ? [profiles] : []),
    ];

    const reply = await interaction.editReply({
      embeds: [embedsByView[view][page]],
      components: controls(),
    });

    const collector = reply.createMessageComponentCollector({
      componentType: ComponentType.Button,
      time: 5 * 60 * 1000,
      filter: (btn) =>
        btn.user.id === interaction.user.id &&
        (
          btn.customId === `${prefix}:prev` ||
          btn.customId === `${prefix}:next` ||
          btn.customId === `${prefix}:refresh` ||
          btn.customId === `${prefix}:addweight` ||
          btn.customId === `${prefix}:todo` ||
          btn.customId === `${prefix}:view:overview` ||
          btn.customId === `${prefix}:view:competitive`
        ),
    });

    collector.on("collect", async (btn) => {
      if (btn.customId === `${prefix}:view:overview` || btn.customId === `${prefix}:view:competitive`) {
        view = btn.customId.endsWith(":competitive") ? "competitive" : "overview";
        page = 0;
        await btn.update({
          embeds: [embedsByView[view][page]],
          components: controls(),
        });
        return;
      }
      if (btn.customId === `${prefix}:todo`) {
        await openSelfTodoFromAccounts({ interaction: btn, cocService: cocService as never, targetDiscordUserId });
        return;
      }
      if (btn.customId === `${prefix}:addweight`) {
        try {
          await runAddWeightFlow({
            button: btn,
            guildId,
            targetDiscordUserId,
            displayedTags: uniqueTags,
            cocService: cocService as never,
            onCommitted: async () => {
              const [freshRows, freshMember] = await Promise.all([
                buildAccountDisplayRows({ includeObservations: true, guildId, linkedNameByTag, tags: uniqueTags, verifiedWeightsFor }),
                resolveTargetGuildMember(interaction, targetDiscordUserId),
              ]);
              const freshEmbedsByView = {
                overview: buildEmbeds(freshRows, townHallEmojiByLevel, linkedDiscordHeaderId, formatServerMemberSince(freshMember), "overview", competitiveBadges),
                competitive: buildEmbeds(freshRows, townHallEmojiByLevel, linkedDiscordHeaderId, formatServerMemberSince(freshMember), "competitive", competitiveBadges),
              };
              rows.splice(0, rows.length, ...freshRows);
              embedsByView = freshEmbedsByView;
              if (page >= embedsByView[view].length) page = Math.max(0, embedsByView[view].length - 1);
              await interaction.editReply({
                embeds: [embedsByView[view][page]],
                components: controls(),
              });
            },
          });
        } catch {
          await btn.editReply("Add Weight failed. Nothing was saved unless it says so; try again.").catch(() => undefined);
        }
        return;
      }
      if (btn.customId === `${prefix}:refresh`) {
        if (refreshing) return;
        refreshing = true;
        try {
          await btn.update({
            embeds: [embedsByView[view][page]],
            components: controls(),
          });
          try {
            await runWithCoCQueueContext(
              {
                priority: "interactive",
                source: ACCOUNTS_REFRESH_QUEUE_SOURCE,
              },
              () =>
                refreshAccountsPlayerCurrentData({
                  cocService,
                  tags: uniqueTags,
                  guildId,
                  userId: interaction.user.id,
                }),
            );
            const [refreshedRows, refreshedTargetGuildMember] = await Promise.all([
              buildAccountDisplayRows({
                includeObservations: true,
                guildId,
                linkedNameByTag,
                tags: uniqueTags,
                verifiedWeightsFor,
              }),
              resolveTargetGuildMember(interaction, targetDiscordUserId),
            ]);
            const refreshedEmbedsByView = {
              overview: buildEmbeds(refreshedRows, townHallEmojiByLevel, linkedDiscordHeaderId, formatServerMemberSince(refreshedTargetGuildMember), "overview", competitiveBadges),
              competitive: buildEmbeds(refreshedRows, townHallEmojiByLevel, linkedDiscordHeaderId, formatServerMemberSince(refreshedTargetGuildMember), "competitive", competitiveBadges),
            };
            rows.splice(0, rows.length, ...refreshedRows);
            embedsByView = refreshedEmbedsByView;
            if (page >= embedsByView[view].length) page = Math.max(0, embedsByView[view].length - 1);
          } finally {
            await interaction.editReply({
              embeds: [embedsByView[view][page]],
              components: controls(),
            }).catch(() => undefined);
          }
        } finally {
          refreshing = false;
        }
        return;
      }

      if (btn.customId.endsWith(":prev")) page = Math.max(0, page - 1);
      if (btn.customId.endsWith(":next")) page = Math.min(embedsByView[view].length - 1, page + 1);
      await btn.update({
        embeds: [embedsByView[view][page]],
        components: controls(),
      });
    });

    if (showProfiles && profiles) {
      const profileCollector = reply.createMessageComponentCollector({
        componentType: ComponentType.StringSelect,
        time: 5 * 60 * 1000,
        filter: (select) => select.user.id === interaction.user.id && select.customId === `${prefix}:profile`,
      });
      profileCollector.on("collect", async (select) => {
        const selectedTag = normalizeTag(select.values[0] ?? "");
        const freshLinks = await listPlayerLinksForDiscordUser({ discordUserId: interaction.user.id }).catch(() => []);
        if (!canOpenLinkedAccountProfile({
          requesterId: interaction.user.id,
          interactionUserId: select.user.id,
          selectedTag,
          linkedTags: freshLinks.map((link) => link.playerTag),
        })) {
          await select.reply({ content: "That linked account is no longer available to you.", flags: MessageFlags.Ephemeral });
          return;
        }
        const current = (await playerCurrentService.listPlayerCurrentByTags([selectedTag])).get(selectedTag);
        if (!current) {
          await select.reply({ content: "No saved game profile is available for that account yet.", flags: MessageFlags.Ephemeral });
          return;
        }
        const selectedRow = rows.find((row) => normalizeTag(row.tag) === selectedTag);
        const weightLabEnabled = isWeightLabEnabled(process.env);
        const profileWeight = resolveProfileWarWeight({
          privateView: true,
          weightLabEnabled,
          weightLabValue: selectedRow?.verifiedWeight,
          storedValue: selectedRow?.weight,
          storedSource: selectedRow?.weightSource,
        });
        const profile = buildAccountProfileView({
          name: current.playerName ?? selectedTag,
          tag: selectedTag,
          townHall: current.townHall,
          clanName: current.currentClanName,
          clanTag: current.currentClanTag,
          leagueName: current.leagueName,
          leagueStatus: selectedRow?.competitive.status ?? "unavailable",
          trophies: current.trophies,
          builderTrophies: current.builderTrophies,
          warStars: current.warStars,
          expLevel: current.expLevel,
          lastSeenAt: isAuthoritativeLivePlayerCurrentSource(current.lastSource) ? current.lastSeenAt : null,
          achievements: extractAccountProfileAchievements(current.achievementsJson),
          measuredWeight: profileWeight.value,
          weightStatus: profileWeight.status,
          weightProvenance: profileWeight.provenance,
          privateView: true,
          leagueBadges: competitiveBadges,
        });
        await select.reply({ flags: MessageFlags.Ephemeral | MessageFlags.IsComponentsV2, components: [profile] });
      });
    }

    collector.on("end", async () => {
      await interaction
        .editReply({ embeds: [embedsByView[view][page]], components: [] })
        .catch(() => undefined);
    });
  },
  autocomplete: async (interaction: AutocompleteInteraction) => {
    const focused = interaction.options.getFocused(true);
    if (focused.name !== "tag") {
      await interaction.respond([]);
      return;
    }

    const query = String(focused.value ?? "");
    const rows = await prisma.playerLink.findMany({
      select: {
        discordUserId: true,
        playerName: true,
        playerTag: true,
      },
    });

    const choices = buildAccountsTagAutocompleteChoices(
      rows as AccountAutocompleteRow[],
      query,
    );
    await interaction.respond(choices);
  },
};

export { resolveTownHallEmojiMap };
