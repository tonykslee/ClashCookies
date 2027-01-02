import {
  ActionRowBuilder,
  ApplicationCommandOptionType,
  AutocompleteInteraction,
  ButtonBuilder,
  ButtonInteraction,
  ButtonStyle,
  ChatInputCommandInteraction,
  Client,
  EmbedBuilder,
  StringSelectMenuBuilder,
  StringSelectMenuInteraction,
  StringSelectMenuOptionBuilder,
} from "discord.js";
import { Command } from "../Command";
import { prisma } from "../prisma";
import { formatError } from "../helper/formatError";
import { safeReply } from "../helper/safeReply";
import { CoCService } from "../services/CoCService";
import {
  buildRaidIntelDescription,
  buildRaidIntelDistrictOptions,
  buildRaidIntelSelectedDistrictLabel,
  applyRaidIntelLayoutGrades,
  applyRaidIntelDefenderUpgrades,
  buildRaidDashboardOverviewDescription,
  buildRaidDashboardSelectChoices,
  buildRaidDashboardSingleClanDescription,
  buildRaidIntelLayoutGradeLabel,
  findRaidIntelDistrictByKey,
  findRaidDashboardClanRow,
  loadRaidIntelSeasonDetailWithQueueContext,
  loadRaidDashboardOverviewForSourceWithQueueContext,
  loadRaidDashboardSeasonDetailWithQueueContext,
  parseRaidSeasonTimeMs,
  RAID_DASHBOARD_HISTORY_LIMIT,
  RaidDashboardDataUnavailableError,
  resolveRaidIntelDefenderUpgrade,
  type RaidDashboardOverviewSourceMode,
  type RaidDashboardClanRow,
  type RaidIntelDistrict,
  type RaidIntelLayoutGrade,
  type RaidIntelLayoutGradeLabel,
} from "../services/RaidDashboardService";
import { normalizeRaidIntelLayoutGrade } from "../helper/raidIntelLayout";
import {
  normalizeRaidTrackedClanTag,
  listRaidTrackedClansForDisplay,
  loadRaidTrackedClanDisplayRowByTag,
  updateRaidTrackedClanUpgrades,
  type RaidTrackedClanDisplayRow,
} from "../services/RaidTrackedClanService";
import { listFwaTrackedClansForDisplay } from "../services/TrackedClanListService";
import {
  addRaidRosterMembersForGuild,
  buildRaidRosterStatusEmbeds,
  listRaidRosterStatusRowsForGuild,
} from "../services/RaidRosterService";
import {
  loadRaidIntelDefenderProfileUpgradesForTags,
  upsertRaidIntelDefenderProfileUpgrades,
} from "../services/RaidIntelDefenderProfileService";
import {
  loadRaidIntelLayoutGradeLookupForSeason,
  upsertRaidIntelDistrictLayoutMark,
} from "../services/RaidIntelLayoutMarkService";
import { refreshRaidTrackedClanListWithQueueContext } from "./TrackedClan";
import { resolveTownHallEmojiMap } from "../helper/townHallEmoji";
import { deliverDiscordEmbedMessages, packDiscordEmbeds, splitDiscordDescriptionLines } from "../helper/discordMessagePacker";
import { interactionFollowupIsEphemeral } from "../helper/discordInteractionVisibility";
import { handleRaidsHistorySubcommand, handleRaidsReviewSubcommand } from "./RaidsReview";

const RAID_DASHBOARD_TIMEOUT_MS = 10 * 60 * 1000;
const RAID_DASHBOARD_PUBLIC_TIMEOUT_MS = 60 * 60 * 1000;
const RAID_DASHBOARD_PREFIX = "raids";
const RAID_DASHBOARD_WEEK_MS = 7 * 24 * 60 * 60 * 1000;
type RaidsDashboardVisibility = "private" | "public";

type RaidsDashboardSession = {
  guildId: string | null;
  userId: string;
  visibility: RaidsDashboardVisibility;
  sourceMode: RaidDashboardOverviewSourceMode;
  customClanTag: string | null;
  selectedClanTag: string | null;
  rows: RaidDashboardClanRow[];
  selectedRaidSeasonStartTimeMs: number | null;
  selectedRaidSeasonEndTimeMs: number | null;
  latestRaidSeasonStartTimeMs: number | null;
  refreshing: boolean;
  timeoutHandle: ReturnType<typeof setTimeout> | null;
};

type RaidIntelTrackedClanRow = RaidTrackedClanDisplayRow;

type RaidIntelSession = {
  guildId: string | null;
  userId: string;
  trackedClanTag: string;
  upgradesOverride: number | null;
  raidSeasonStartTime: Date | null;
  selectedDistrictKey: string | null;
  districtKeyMap: Map<string, RaidIntelDistrict>;
  refreshing: boolean;
};

type RaidIntelDistrictGradeArg = {
  optionName: string;
  districtDisplayName: string;
  districtMatchNames: string[];
  layoutGrade: RaidIntelLayoutGrade;
};

const RAID_INTEL_LAYOUT_GRADE_CHOICES = [
  { name: "Default", value: "DEFAULT" },
  { name: "Custom - Hard", value: "CUSTOM_HARD" },
  { name: "Custom - Medium", value: "CUSTOM_MEDIUM" },
  { name: "Custom - Easy", value: "CUSTOM_EASY" },
] as const;

const RAID_INTEL_DISTRICT_GRADE_OPTIONS = [
  {
    name: "capital_peak",
    displayName: "Capital Peak",
    matchNames: ["Capital Peak", "Capital Hall"],
  },
  {
    name: "barbarian_camp",
    displayName: "Barbarian Camp",
    matchNames: ["Barbarian Camp"],
  },
  {
    name: "wizard_valley",
    displayName: "Wizard Valley",
    matchNames: ["Wizard Valley"],
  },
  {
    name: "balloon_lagoon",
    displayName: "Balloon Lagoon",
    matchNames: ["Balloon Lagoon"],
  },
  {
    name: "builders_workshop",
    displayName: "Builder's Workshop",
    matchNames: ["Builder's Workshop", "Builders Workshop"],
  },
  {
    name: "dragon_cliffs",
    displayName: "Dragon Cliffs",
    matchNames: ["Dragon Cliffs"],
  },
  {
    name: "golem_quarry",
    displayName: "Golem Quarry",
    matchNames: ["Golem Quarry"],
  },
  {
    name: "skeleton_park",
    displayName: "Skeleton Park",
    matchNames: ["Skeleton Park"],
  },
  {
    name: "goblin_mines",
    displayName: "Goblin Mines",
    matchNames: ["Goblin Mines"],
  },
] as const;

const RAID_INTEL_SAVE_MARKS_ERROR_MESSAGE = "Failed to save raid intel layout marks.";

const raidsDashboardSessions = new Map<string, RaidsDashboardSession>();
const raidsIntelSessions = new Map<string, RaidIntelSession>();

function buildRaidsCustomId(
  sessionId: string,
  action: "select" | "refresh" | "back" | "older" | "newer" | "latest",
): string {
  return `${RAID_DASHBOARD_PREFIX}:${sessionId}:${action}`;
}

function parseRaidsCustomId(customId: string): {
  sessionId: string;
  action: "select" | "refresh" | "back" | "older" | "newer" | "latest";
} | null {
  const parts = customId.split(":");
  if (parts.length !== 3 || parts[0] !== RAID_DASHBOARD_PREFIX) return null;
  const sessionId = parts[1]?.trim() ?? "";
  const action = parts[2]?.trim() ?? "";
  if (
    !sessionId ||
    (action !== "select" &&
      action !== "refresh" &&
      action !== "back" &&
      action !== "older" &&
      action !== "newer" &&
      action !== "latest")
  ) {
    return null;
  }
  return { sessionId, action };
}

function getSession(sessionId: string): RaidsDashboardSession | null {
  return raidsDashboardSessions.get(sessionId) ?? null;
}

function normalizeRaidsDashboardVisibility(value: string | null | undefined): RaidsDashboardVisibility {
  return value === "public" ? "public" : "private";
}

function clearSessionTimer(session: RaidsDashboardSession | null | undefined): void {
  if (!session?.timeoutHandle) return;
  clearTimeout(session.timeoutHandle);
  session.timeoutHandle = null;
}

function scheduleSessionTimer(sessionId: string, session: RaidsDashboardSession): void {
  clearSessionTimer(session);
  const timeoutMs =
    session.visibility === "public" ? RAID_DASHBOARD_PUBLIC_TIMEOUT_MS : RAID_DASHBOARD_TIMEOUT_MS;
  const timer = setTimeout(() => {
    raidsDashboardSessions.delete(sessionId);
    session.timeoutHandle = null;
  }, timeoutMs);
  (timer as NodeJS.Timeout & { unref?: () => void }).unref?.();
  session.timeoutHandle = timer;
}

function createRaidIntelSessionTimer(sessionId: string): void {
  const timer = setTimeout(() => {
    raidsIntelSessions.delete(sessionId);
  }, RAID_DASHBOARD_TIMEOUT_MS);
  (timer as NodeJS.Timeout & { unref?: () => void }).unref?.();
}

function normalizeRaidIntelDistrictMatchName(value: string): string {
  return String(value ?? "")
    .replace(/['’]/g, "")
    .replace(/[^a-zA-Z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function formatClanTag(tag: string): string {
  const normalized = normalizeRaidTrackedClanTag(tag);
  return normalized ? `#${normalized}` : tag.trim();
}

function normalizeRaidsOverviewSourceMode(value: string | null | undefined): RaidDashboardOverviewSourceMode {
  const normalized = String(value ?? "").trim().toLowerCase();
  if (normalized === "fwa") return "fwa";
  if (normalized === "custom") return "custom";
  return "raids";
}

function formatPlayerTagListForSummary(tags: string[]): string {
  return tags.length > 0 ? tags.join(", ") : "none";
}

function getRaidsOverviewNoRowsMessage(sourceMode: RaidDashboardOverviewSourceMode): string {
  if (sourceMode === "fwa") {
    return "No tracked FWA clans in the database. Use `/clan configure` first.";
  }
  if (sourceMode === "custom") {
    return "No clan data could be loaded for that tag.";
  }
  return "No RAIDS tracked clans in the database. Use `/clan raid-tags` first.";
}

function getRaidsOverviewNoMatchMessage(sourceMode: RaidDashboardOverviewSourceMode, clanTag: string): string {
  if (sourceMode === "custom") {
    return `No clan matched ${formatClanTag(clanTag)}.`;
  }
  if (sourceMode === "fwa") {
    return `No tracked FWA clan matched ${formatClanTag(clanTag)}.`;
  }
  return `No tracked RAID clan matched ${formatClanTag(clanTag)}.`;
}

function buildRaidIntelCustomId(
  sessionId: string,
  action: "select" | "refresh" | "grade",
  grade?: RaidIntelLayoutGrade,
): string {
  return action === "grade" && grade
    ? `raids:intel:${sessionId}:grade:${grade}`
    : `raids:intel:${sessionId}:${action}`;
}

function parseRaidIntelCustomId(
  customId: string,
):
  | { sessionId: string; action: "select" | "refresh" }
  | { sessionId: string; action: "grade"; grade: RaidIntelLayoutGrade }
  | null {
  const parts = customId.split(":");
  if (parts.length < 4 || parts[0] !== "raids" || parts[1] !== "intel") return null;
  const sessionId = parts[2]?.trim() ?? "";
  const action = parts[3]?.trim() ?? "";
  if (!sessionId) return null;
  if (action === "select" || action === "refresh") {
    return { sessionId, action };
  }
  if (action === "grade") {
    const grade = parts[4]?.trim() ?? "";
    if (grade === "DEFAULT" || grade === "CUSTOM_HARD" || grade === "CUSTOM_MEDIUM" || grade === "CUSTOM_EASY") {
      return { sessionId, action, grade };
    }
  }
  return null;
}

function getRaidIntelSession(sessionId: string): RaidIntelSession | null {
  return raidsIntelSessions.get(sessionId) ?? null;
}

function buildRaidIntelGradeButtonRow(input: {
  sessionId: string;
  selectedDistrict: RaidIntelDistrict | null;
  refreshing: boolean;
}): ActionRowBuilder<ButtonBuilder> {
  const selectedGrade = input.selectedDistrict?.grade ?? "Unmarked";
  const makeButton = (
    grade: RaidIntelLayoutGrade,
    label: string,
    style: ButtonStyle,
  ): ButtonBuilder =>
    new ButtonBuilder()
      .setCustomId(buildRaidIntelCustomId(input.sessionId, "grade", grade))
      .setLabel(label)
      .setStyle(selectedGrade === buildRaidIntelLayoutGradeLabel(grade) ? ButtonStyle.Primary : style)
      .setDisabled(input.refreshing || !input.selectedDistrict);

  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    makeButton("DEFAULT", "Default", ButtonStyle.Secondary),
    makeButton("CUSTOM_HARD", "Hard", ButtonStyle.Secondary),
    makeButton("CUSTOM_MEDIUM", "Medium", ButtonStyle.Secondary),
    makeButton("CUSTOM_EASY", "Easy", ButtonStyle.Secondary),
  );
}

function buildRaidIntelDistrictGradeArgs(interaction: ChatInputCommandInteraction): RaidIntelDistrictGradeArg[] {
  const args: RaidIntelDistrictGradeArg[] = [];
  for (const option of RAID_INTEL_DISTRICT_GRADE_OPTIONS) {
    const rawGrade = interaction.options.getString(option.name, false);
    if (rawGrade === null || rawGrade === undefined || String(rawGrade).trim().length <= 0) {
      continue;
    }
    const layoutGrade = normalizeRaidIntelLayoutGrade(rawGrade);
    if (!layoutGrade) continue;
    args.push({
      optionName: option.name,
      districtDisplayName: option.displayName,
      districtMatchNames: [...option.matchNames],
      layoutGrade,
    });
  }
  return args;
}

async function applyRaidIntelDistrictGradeArgs(input: {
  guildId: string | null;
  sourceClanTag: string;
  raidSeasonStartTime: Date | null;
  detail: Awaited<ReturnType<typeof loadRaidIntelSeasonDetailWithQueueContext>>;
  districtGradeArgs: RaidIntelDistrictGradeArg[];
  markedByDiscordUserId: string;
}): Promise<string | null> {
  if (!input.guildId || !input.raidSeasonStartTime || input.districtGradeArgs.length <= 0) {
    return null;
  }
  if (!input.detail.activeSeason || input.detail.defenders.length <= 0) {
    return null;
  }

  const districtsByName = new Map<
    string,
    Array<{
      defenderTag: string | null;
      districtName: string;
      districtHallLevel: number | null;
    }>
  >();
  for (const defender of input.detail.defenders) {
    for (const district of defender.districts) {
      const normalizedName = normalizeRaidIntelDistrictMatchName(district.name);
      if (!normalizedName) continue;
      const current = districtsByName.get(normalizedName) ?? [];
      current.push({
        defenderTag: defender.defenderTag,
        districtName: district.name,
        districtHallLevel: district.districtHallLevel,
      });
      districtsByName.set(normalizedName, current);
    }
  }

  const skippedDistricts: string[] = [];
  for (const districtArg of input.districtGradeArgs) {
    const matchedDistricts = new Map<
      string,
      {
        defenderTag: string | null;
        districtName: string;
        districtHallLevel: number | null;
      }
    >();
    for (const matchName of districtArg.districtMatchNames) {
      const normalizedName = normalizeRaidIntelDistrictMatchName(matchName);
      const candidates = districtsByName.get(normalizedName) ?? [];
      for (const candidate of candidates) {
        const candidateKey = `${candidate.defenderTag ?? ""}|${candidate.districtName}`;
        matchedDistricts.set(candidateKey, candidate);
      }
    }

    if (matchedDistricts.size <= 0) {
      skippedDistricts.push(districtArg.districtDisplayName);
      continue;
    }

    for (const district of matchedDistricts.values()) {
      try {
        const mark = await upsertRaidIntelDistrictLayoutMark({
          guildId: input.guildId,
          sourceClanTag: input.sourceClanTag,
          raidSeasonStartTime: input.raidSeasonStartTime,
          defenderTag: district.defenderTag ?? "",
          districtName: district.districtName,
          districtHallLevel: district.districtHallLevel,
          layoutGrade: districtArg.layoutGrade,
          markedByDiscordUserId: input.markedByDiscordUserId,
        });
        if (!mark) {
          throw new Error(RAID_INTEL_SAVE_MARKS_ERROR_MESSAGE);
        }
      } catch (err) {
        console.error(
          `[raids] intel slash-arg save failed | clan=${input.sourceClanTag} | season=${
            input.raidSeasonStartTime?.toISOString() ?? "unknown"
          } | arg=${districtArg.optionName} | district=${district.districtName} | ${formatError(err)}`,
        );
        throw new Error(RAID_INTEL_SAVE_MARKS_ERROR_MESSAGE);
      }
    }
  }

  return skippedDistricts.length > 0
    ? skippedDistricts.map((districtName) => `Skipped: ${districtName} was not found in current intel data.`).join("\n")
    : null;
}

type RaidDashboardSeasonMetadata = {
  selectedRaidSeasonStartTimeMs: number | null;
  selectedRaidSeasonEndTimeMs: number | null;
  latestRaidSeasonStartTimeMs: number | null;
};

function formatRaidDashboardUtcDate(ms: number): { month: string; day: string; year: string } | null {
  if (!Number.isFinite(ms)) return null;
  const date = new Date(ms);
  if (!Number.isFinite(date.getTime())) return null;
  const parts = new Intl.DateTimeFormat("en-US", {
    day: "numeric",
    month: "short",
    timeZone: "UTC",
    year: "numeric",
  }).formatToParts(date);
  const values = new Map(parts.map((part) => [part.type, part.value]));
  const month = values.get("month");
  const day = values.get("day");
  const year = values.get("year");
  return month && day && year ? { month, day, year } : null;
}

function buildRaidDashboardWeekendHeading(season: RaidDashboardSeasonMetadata): string {
  const start =
    season.selectedRaidSeasonStartTimeMs === null
      ? null
      : formatRaidDashboardUtcDate(season.selectedRaidSeasonStartTimeMs);
  if (!start) return "Raid Overview";

  const end =
    season.selectedRaidSeasonEndTimeMs === null
      ? null
      : formatRaidDashboardUtcDate(season.selectedRaidSeasonEndTimeMs);
  if (!end) return `Raid Overview — ${start.month} ${start.day}, ${start.year}`;

  const range =
    start.year === end.year
      ? start.month === end.month
        ? `${start.month} ${start.day}–${end.day}, ${start.year}`
        : `${start.month} ${start.day}–${end.month} ${end.day}, ${start.year}`
      : `${start.month} ${start.day}, ${start.year}–${end.month} ${end.day}, ${end.year}`;
  return `Raid Overview — ${range}`;
}

function buildRaidDashboardEmbeds(
  rows: RaidDashboardClanRow[],
  selectedRow: RaidDashboardClanRow | null,
  detail: Awaited<ReturnType<typeof loadRaidDashboardSeasonDetailWithQueueContext>> | null,
  season: RaidDashboardSeasonMetadata,
): EmbedBuilder[] {
  const description = selectedRow
    ? buildRaidDashboardSingleClanDescription(selectedRow, detail)
    : buildRaidDashboardOverviewDescription(rows);
  const split = splitDiscordDescriptionLines(description.split("\n"));
  if (!split.ok) throw new Error(`raids_overview_render_overflow: line ${split.lineIndex + 1} exceeds ${split.limit}`);
  return split.descriptions.map((part, index) => new EmbedBuilder()
    .setTitle(index === 0 ? buildRaidDashboardWeekendHeading(season) : `${buildRaidDashboardWeekendHeading(season)} (continued)`)
    .setDescription(part)
    .setColor(0x5865f2));
}

async function deliverRaidDashboardEmbeds(
  interaction: ChatInputCommandInteraction | ButtonInteraction | StringSelectMenuInteraction,
  embeds: EmbedBuilder[],
  components: Array<ActionRowBuilder<ButtonBuilder | StringSelectMenuBuilder>>,
): Promise<void> {
  const packed = packDiscordEmbeds(embeds);
  if (!packed.ok) {
    await interaction.editReply({ content: `raids_overview_render_overflow: ${packed.reason}.`, embeds: [], components });
    return;
  }
  await deliverDiscordEmbedMessages({
    packed,
    ephemeral: interactionFollowupIsEphemeral(interaction),
    components,
    sendFirst: ({ ephemeral: _ephemeral, ...payload }) => interaction.editReply(payload),
    sendFollowup: (payload) => interaction.followUp(payload),
  });
}

function buildRaidIntelEmbed(input: {
  trackedClan: RaidIntelTrackedClanRow;
  detail: Awaited<ReturnType<typeof loadRaidIntelSeasonDetailWithQueueContext>>;
  selectedDistrictLabel?: string | null;
  controlsHint?: string | null;
  districtArgsNote?: string | null;
  districtControlsNote?: string | null;
  upgradesNote?: string | null;
}) {
  return new EmbedBuilder()
    .setTitle("Raid Intel")
    .setDescription(
      buildRaidIntelDescription({
        trackedClan: input.trackedClan,
        detail: input.detail,
        selectedDistrictLabel: input.selectedDistrictLabel,
        controlsHint: input.controlsHint,
        districtArgsNote: input.districtArgsNote,
        districtControlsNote: input.districtControlsNote,
        upgradesNote: input.upgradesNote,
      }),
    )
    .setColor(0x5865f2);
}

function buildRaidsSelectRow(input: {
  sessionId: string;
  rows: RaidDashboardClanRow[];
  selectedClanTag: string | null;
  refreshing: boolean;
}): ActionRowBuilder<StringSelectMenuBuilder> {
  const menu = new StringSelectMenuBuilder()
    .setCustomId(buildRaidsCustomId(input.sessionId, "select"))
    .setPlaceholder("Choose a raid clan")
    .setMinValues(1)
    .setMaxValues(1)
    .addOptions(
      buildRaidDashboardSelectChoices(input.rows, input.selectedClanTag).map((option) => {
        const menuOption = new StringSelectMenuOptionBuilder()
          .setLabel(option.label)
          .setValue(option.value);
        if (option.description) {
          menuOption.setDescription(option.description);
        }
        if (option.emoji) {
          menuOption.setEmoji(option.emoji);
        }
        menuOption.setDefault(option.selected);
        return menuOption;
      }),
    )
    .setDisabled(input.refreshing || input.rows.length <= 0);

  return new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(menu);
}

function buildRaidsButtonRow(input: {
  sessionId: string;
  selectedClanTag: string | null;
  refreshing: boolean;
  season: RaidDashboardSeasonMetadata;
}): ActionRowBuilder<ButtonBuilder> {
  const buttons: ButtonBuilder[] = [];
  if (input.selectedClanTag) {
    buttons.push(
      new ButtonBuilder()
        .setCustomId(buildRaidsCustomId(input.sessionId, "back"))
        .setLabel("Back to Overview")
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(input.refreshing),
    );
  }

  const latestStart = input.season.latestRaidSeasonStartTimeMs;
  const selectedStart = input.season.selectedRaidSeasonStartTimeMs;
  const hasSeasonSelection = selectedStart !== null && latestStart !== null;
  const historyFloor = hasSeasonSelection
    ? latestStart - (RAID_DASHBOARD_HISTORY_LIMIT - 1) * RAID_DASHBOARD_WEEK_MS
    : null;
  const olderDisabled =
    input.refreshing ||
    !hasSeasonSelection ||
    (historyFloor !== null && selectedStart <= historyFloor);
  const latestDisabled = input.refreshing || !hasSeasonSelection || selectedStart === latestStart;
  const newerDisabled =
    input.refreshing ||
    !hasSeasonSelection ||
    (latestStart !== null && selectedStart >= latestStart);

  buttons.push(
    new ButtonBuilder()
      .setCustomId(buildRaidsCustomId(input.sessionId, "older"))
      .setLabel("◀ Older")
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(olderDisabled),
    new ButtonBuilder()
      .setCustomId(buildRaidsCustomId(input.sessionId, "latest"))
      .setLabel("Latest")
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(latestDisabled),
    new ButtonBuilder()
      .setCustomId(buildRaidsCustomId(input.sessionId, "newer"))
      .setLabel("Newer ▶")
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(newerDisabled),
  );
  buttons.push(
    new ButtonBuilder()
      .setCustomId(buildRaidsCustomId(input.sessionId, "refresh"))
      .setEmoji("🔄")
      .setLabel(input.refreshing ? "Refreshing..." : "Refresh")
      .setStyle(ButtonStyle.Primary)
      .setDisabled(input.refreshing),
  );
  return new ActionRowBuilder<ButtonBuilder>().addComponents(...buttons);
}

function buildRaidIntelSelectRow(input: {
  sessionId: string;
  options: ReturnType<typeof buildRaidIntelDistrictOptions>["options"];
  selectedDistrictKey: string | null;
  refreshing: boolean;
}): ActionRowBuilder<StringSelectMenuBuilder> | null {
  if (input.options.length <= 0) return null;

  const menu = new StringSelectMenuBuilder()
    .setCustomId(buildRaidIntelCustomId(input.sessionId, "select"))
    .setPlaceholder("Choose a district")
    .setMinValues(1)
    .setMaxValues(1)
    .addOptions(
      input.options.map((option) => {
        const menuOption = new StringSelectMenuOptionBuilder()
          .setLabel(option.label)
          .setValue(option.value)
          .setDefault(option.value === input.selectedDistrictKey);
        if (option.description) {
          menuOption.setDescription(option.description);
        }
        return menuOption;
      }),
    )
    .setDisabled(input.refreshing);

  return new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(menu);
}

function buildRaidIntelRefreshRow(input: {
  sessionId: string;
  refreshing: boolean;
}): ActionRowBuilder<ButtonBuilder> {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(buildRaidIntelCustomId(input.sessionId, "refresh"))
      .setEmoji("🔄")
      .setLabel(input.refreshing ? "Refreshing..." : "Refresh")
      .setStyle(ButtonStyle.Primary)
      .setDisabled(input.refreshing),
  );
}

async function buildRaidIntelPayload(input: {
  sessionId: string;
  guildId: string | null;
  userId: string;
  trackedClan: RaidIntelTrackedClanRow;
  upgradesArg: number | null;
  selectedDistrictKey: string | null;
  districtGradeArgs: RaidIntelDistrictGradeArg[];
  cocService: CoCService;
  refreshing: boolean;
  source: string;
}): Promise<{
  embeds: EmbedBuilder[];
  components: Array<ActionRowBuilder<ButtonBuilder | StringSelectMenuBuilder>>;
  detail: Awaited<ReturnType<typeof loadRaidIntelSeasonDetailWithQueueContext>>;
  raidSeasonStartTime: Date | null;
  selectedDistrictKey: string | null;
  districtKeyMap: Map<string, RaidIntelDistrict>;
}> {
  const [trackedClan, trackedClans] = await Promise.all([
    loadRaidTrackedClanDisplayRowByTag({ clanTag: input.trackedClan.clanTag }),
    listRaidTrackedClansForDisplay(),
  ]);
  const currentTrackedClan = trackedClan ?? input.trackedClan;
  const trackedClanByTag = new Map(
    trackedClans.map((row) => [normalizeRaidTrackedClanTag(row.clanTag) ?? row.clanTag, row] as const),
  );
  const detail = await loadRaidIntelSeasonDetailWithQueueContext({
    cocService: input.cocService,
    clanTag: currentTrackedClan.clanTag,
    source: input.source,
  });

  const defenderTags = [
    ...new Set(
      detail.defenders
        .map((defender) => normalizeRaidTrackedClanTag(defender.defenderTag ?? ""))
        .filter((tag): tag is string => Boolean(tag)),
    ),
  ];
  let upgradesNote: string | null = null;
  if (input.upgradesArg !== null) {
    if (defenderTags.length === 1) {
      const defenderTag = defenderTags[0]!;
      const trackedDefender = trackedClanByTag.get(defenderTag) ?? null;
      if (trackedDefender) {
        const persistedTrackedDefender = await updateRaidTrackedClanUpgrades({
          clanTag: defenderTag,
          upgrades: input.upgradesArg,
        });
        if (persistedTrackedDefender) {
          trackedClanByTag.set(defenderTag, persistedTrackedDefender);
        }
      } else {
        await upsertRaidIntelDefenderProfileUpgrades({
          guildId: input.guildId,
          defenderTag,
          upgrades: input.upgradesArg,
        });
      }
    } else {
      upgradesNote = "Upgrades were not saved because the attacked clan was ambiguous.";
    }
  }

  const seasonStartMs = detail.activeSeason?.startTime
    ? parseRaidSeasonTimeMs(detail.activeSeason.startTime)
    : null;
  const seasonStart = seasonStartMs === null ? null : new Date(seasonStartMs);
  const districtArgsNote = await applyRaidIntelDistrictGradeArgs({
    guildId: input.guildId,
    sourceClanTag: currentTrackedClan.clanTag,
    raidSeasonStartTime: seasonStart,
    detail,
    districtGradeArgs: input.districtGradeArgs,
    markedByDiscordUserId: input.userId,
  });
  const gradeLookup =
    detail.activeSeason && input.guildId
        ? await loadRaidIntelLayoutGradeLookupForSeason({
          guildId: input.guildId,
          sourceClanTag: currentTrackedClan.clanTag,
          raidSeasonStartTime: seasonStart,
        })
      : new Map<string, RaidIntelLayoutGradeLabel>();
  const defenderProfileUpgradesByTag = await loadRaidIntelDefenderProfileUpgradesForTags({
    guildId: input.guildId,
    defenderTags,
  });
  const defenderUpgradesByTag = new Map<string, number | null>();
  for (const defender of detail.defenders) {
    const defenderTag = normalizeRaidTrackedClanTag(defender.defenderTag ?? "");
    if (!defenderTag) continue;
    defenderUpgradesByTag.set(
      defenderTag,
      resolveRaidIntelDefenderUpgrade({
        defenderTag,
        trackedClanByTag,
        defenderProfileUpgradesByTag,
      }),
    );
  }
  const markedDetail = applyRaidIntelLayoutGrades(
    applyRaidIntelDefenderUpgrades(detail, defenderUpgradesByTag),
    gradeLookup,
  );
  const districtResult = buildRaidIntelDistrictOptions({ detail: markedDetail });
  const selectedDistrict =
    input.selectedDistrictKey && markedDetail.activeSeason
      ? findRaidIntelDistrictByKey(markedDetail, input.selectedDistrictKey)
      : null;
  const selectedDistrictLabel = selectedDistrict
    ? buildRaidIntelSelectedDistrictLabel(selectedDistrict)
    : null;
  const controlsHint = markedDetail.activeSeason && markedDetail.defenders.length > 0
    ? "Select a district below, then choose a layout grade."
    : null;
  const districtControlsNote = districtResult.truncated
    ? "Showing controls for first 25 districts only."
    : null;

  const embed = buildRaidIntelEmbed({
    trackedClan: currentTrackedClan,
    detail: markedDetail,
    selectedDistrictLabel,
    controlsHint,
    districtArgsNote,
    districtControlsNote,
    upgradesNote,
  });

  const components: Array<ActionRowBuilder<ButtonBuilder | StringSelectMenuBuilder>> = [];
  const selectRow = buildRaidIntelSelectRow({
    sessionId: input.sessionId,
    options: districtResult.options,
    selectedDistrictKey: input.selectedDistrictKey,
    refreshing: input.refreshing,
  });
  if (selectRow) {
    components.push(selectRow);
  }
  if (selectedDistrict) {
    components.push(
      buildRaidIntelGradeButtonRow({
        sessionId: input.sessionId,
        selectedDistrict,
        refreshing: input.refreshing,
      }),
    );
  }
  components.push(
    buildRaidIntelRefreshRow({
      sessionId: input.sessionId,
      refreshing: input.refreshing,
    }),
  );

  return {
    embeds: [embed],
    components,
    detail: markedDetail,
    raidSeasonStartTime: seasonStart,
    selectedDistrictKey: selectedDistrict ? input.selectedDistrictKey : null,
    districtKeyMap: new Map(markedDetail.defenders.flatMap((defender) => defender.districts.map((district) => [district.key, district] as const))),
  };
}

export async function handleRaidsIntelSelectMenuInteraction(
  interaction: StringSelectMenuInteraction,
  cocService: CoCService,
): Promise<void> {
  const parsed = parseRaidIntelCustomId(interaction.customId);
  if (!parsed || parsed.action !== "select") return;

  const session = getRaidIntelSession(parsed.sessionId);
  if (!session) {
    await interaction.reply({
      ephemeral: true,
      content: "This raid intel view expired. Run /raids intel again.",
    });
    return;
  }
  if (session.userId !== interaction.user.id) {
    await interaction.reply({
      ephemeral: true,
      content: "Only the command user can control this raid intel view.",
    });
    return;
  }

  session.selectedDistrictKey = String(interaction.values[0] ?? "").trim() || null;

  await interaction.deferUpdate();
  try {
    const trackedClans = await listRaidTrackedClansForDisplay();
    const trackedClan =
      trackedClans.find((row) => (normalizeRaidTrackedClanTag(row.clanTag) ?? row.clanTag) === session.trackedClanTag) ??
      null;
    if (!trackedClan) {
      await interaction.editReply({
        content: `No tracked RAID clan matched ${formatClanTag(session.trackedClanTag)}.`,
        embeds: [],
        components: [],
      });
      return;
    }

    const payload = await buildRaidIntelPayload({
      sessionId: parsed.sessionId,
      guildId: session.guildId,
      userId: session.userId,
      trackedClan,
      upgradesArg: null,
      selectedDistrictKey: session.selectedDistrictKey,
      districtGradeArgs: [],
      cocService,
      refreshing: false,
      source: "raids:intel:select",
    });
    session.raidSeasonStartTime = payload.raidSeasonStartTime;
    session.selectedDistrictKey = payload.selectedDistrictKey;
    session.districtKeyMap = payload.districtKeyMap;
    await deliverRaidDashboardEmbeds(interaction, payload.embeds, payload.components);
  } catch (err) {
    console.error(`[raids] intel select interaction failed: ${formatError(err)}`);
    await interaction.followUp({
      ephemeral: true,
      content: "Failed to update the raid intel view.",
    });
  }
}

export async function handleRaidsIntelButtonInteraction(
  interaction: ButtonInteraction,
  cocService: CoCService,
): Promise<void> {
  const parsed = parseRaidIntelCustomId(interaction.customId);
  if (!parsed || parsed.action === "select") return;

  const session = getRaidIntelSession(parsed.sessionId);
  if (!session) {
    await interaction.reply({
      ephemeral: true,
      content: "This raid intel view expired. Run /raids intel again.",
    });
    return;
  }
  if (session.userId !== interaction.user.id) {
    await interaction.reply({
      ephemeral: true,
      content: "Only the command user can control this raid intel view.",
    });
    return;
  }

  if (session.refreshing) {
    await interaction.reply({
      ephemeral: true,
      content: "Raid intel view is already refreshing.",
    });
    return;
  }

  if (parsed.action === "grade" && !session.selectedDistrictKey) {
    await interaction.reply({
      ephemeral: true,
      content: "Select a district first.",
    });
    return;
  }

  await interaction.deferUpdate();
  session.refreshing = true;
  try {
    const trackedClans = await listRaidTrackedClansForDisplay();
    const trackedClan =
      trackedClans.find((row) => (normalizeRaidTrackedClanTag(row.clanTag) ?? row.clanTag) === session.trackedClanTag) ??
      null;
    if (!trackedClan) {
      await interaction.editReply({
        content: `No tracked RAID clan matched ${formatClanTag(session.trackedClanTag)}.`,
        embeds: [],
        components: [],
      });
      return;
    }

    const currentPayload = await buildRaidIntelPayload({
      sessionId: parsed.sessionId,
      guildId: session.guildId,
      userId: session.userId,
      trackedClan,
      upgradesArg: null,
      selectedDistrictKey: session.selectedDistrictKey,
      districtGradeArgs: [],
      cocService,
      refreshing: false,
      source: parsed.action === "refresh" ? "raids:intel:refresh" : "raids:intel:grade",
    });
    session.raidSeasonStartTime = currentPayload.raidSeasonStartTime;
    session.selectedDistrictKey = currentPayload.selectedDistrictKey;
    session.districtKeyMap = currentPayload.districtKeyMap;

    if (parsed.action === "grade" && session.selectedDistrictKey) {
      const selectedDistrict = session.districtKeyMap.get(session.selectedDistrictKey) ?? null;
      if (!selectedDistrict) {
        await interaction.editReply({
          content: "Select a district first.",
          embeds: [],
          components: [],
        });
        return;
      }

      const mark = await upsertRaidIntelDistrictLayoutMark({
        guildId: session.guildId,
        sourceClanTag: trackedClan.clanTag,
        raidSeasonStartTime: session.raidSeasonStartTime,
        defenderTag: selectedDistrict.defenderTag ?? "",
        districtName: selectedDistrict.name,
        districtHallLevel: selectedDistrict.districtHallLevel,
        layoutGrade: parsed.grade,
        markedByDiscordUserId: interaction.user.id,
      });
      if (!mark) {
        await interaction.editReply({
          content: "Failed to save raid intel layout mark.",
          embeds: [],
          components: [],
        });
        return;
      }

      const updatedPayload = await buildRaidIntelPayload({
        sessionId: parsed.sessionId,
        guildId: session.guildId,
        userId: session.userId,
        trackedClan,
        upgradesArg: null,
        selectedDistrictKey: session.selectedDistrictKey,
        districtGradeArgs: [],
        cocService,
        refreshing: false,
        source: "raids:intel:grade",
      });
      session.raidSeasonStartTime = updatedPayload.raidSeasonStartTime;
      session.selectedDistrictKey = updatedPayload.selectedDistrictKey;
      session.districtKeyMap = updatedPayload.districtKeyMap;
      await interaction.editReply({
        embeds: updatedPayload.embeds,
        components: updatedPayload.components,
      });
      return;
    }

    await interaction.editReply({
      embeds: currentPayload.embeds,
      components: currentPayload.components,
    });
  } catch (err) {
    console.error(`[raids] intel button interaction failed: ${formatError(err)}`);
    await interaction.followUp({
      ephemeral: true,
      content: "Failed to update the raid intel view.",
    });
  } finally {
    session.refreshing = false;
  }
}

async function buildRaidDashboardPayload(input: {
  sessionId: string;
  selectedClanTag: string | null;
  cocService: CoCService;
  refreshing: boolean;
  sourceMode: RaidDashboardOverviewSourceMode;
  guildId?: string | null;
  customClanTag?: string | null;
  rows?: RaidDashboardClanRow[];
  season?: RaidDashboardSeasonMetadata;
  selectedRaidSeasonStartTimeMs?: number | null;
  detailSource?: string | null;
}): Promise<{
  embeds: EmbedBuilder[];
  components: Array<ActionRowBuilder<ButtonBuilder | StringSelectMenuBuilder>>;
  rows: RaidDashboardClanRow[];
  season: RaidDashboardSeasonMetadata;
}> {
  const overview = input.rows
    ? null
    : await loadRaidDashboardOverviewForSourceWithQueueContext({
        cocService: input.cocService,
        sourceMode: input.sourceMode,
        guildId: input.guildId ?? null,
        customClanTag: input.customClanTag ?? null,
        selectedRaidSeasonStartTimeMs: input.selectedRaidSeasonStartTimeMs,
      });
  const rows = input.rows ?? overview?.rows ?? [];
  const season = overview
    ? {
        selectedRaidSeasonStartTimeMs: overview.selectedRaidSeasonStartTimeMs,
        selectedRaidSeasonEndTimeMs: overview.selectedRaidSeasonEndTimeMs,
        latestRaidSeasonStartTimeMs: overview.latestRaidSeasonStartTimeMs,
      }
    : input.season ?? {
        selectedRaidSeasonStartTimeMs: null,
        selectedRaidSeasonEndTimeMs: null,
        latestRaidSeasonStartTimeMs: null,
      };
  const selectedRow = input.selectedClanTag ? findRaidDashboardClanRow(rows, input.selectedClanTag) : null;
  const effectiveSelectedTag = selectedRow ? normalizeRaidTrackedClanTag(selectedRow.clanTag) ?? selectedRow.clanTag : null;
  const detail =
    selectedRow && input.detailSource
      ? await loadRaidDashboardSeasonDetailWithQueueContext({
          cocService: input.cocService,
          clanTag: selectedRow.clanTag,
          source: input.detailSource,
          raidSeasonStartTimeMs: season.selectedRaidSeasonStartTimeMs,
        })
      : null;
  const embeds = buildRaidDashboardEmbeds(rows, selectedRow, detail, season);
  const components: Array<ActionRowBuilder<ButtonBuilder | StringSelectMenuBuilder>> = [];
  if (rows.length > 0) {
    components.push(
      buildRaidsSelectRow({
        sessionId: input.sessionId,
        rows,
        selectedClanTag: effectiveSelectedTag,
        refreshing: input.refreshing,
      }),
    );
    components.push(
      buildRaidsButtonRow({
        sessionId: input.sessionId,
        selectedClanTag: effectiveSelectedTag,
        refreshing: input.refreshing,
        season,
      }),
    );
  }
  return {
    embeds,
    components,
    rows,
    season,
  };
}

async function loadRaidAutocompleteChoices(
  query: string,
  sourceMode: RaidDashboardOverviewSourceMode,
): Promise<Array<{ name: string; value: string }>> {
  const normalizedQuery = String(query ?? "").trim().toLowerCase();
  if (sourceMode === "custom") {
    return [];
  }

  const clans: Array<
    | { clanTag: string; name: string | null }
    | { tag: string; name: string | null }
  > =
    sourceMode === "fwa"
      ? await listFwaTrackedClansForDisplay()
      : await prisma.raidTrackedClan.findMany({
          orderBy: [{ createdAt: "asc" }, { clanTag: "asc" }],
          select: {
            clanTag: true,
            name: true,
            upgrades: true,
            joinType: true,
          },
        });
  return clans
    .map((clan) => {
      const tag = normalizeRaidTrackedClanTag("clanTag" in clan ? clan.clanTag : clan.tag);
      if (!tag) return null;
      const clanName = clan.name?.trim() ?? "";
      const label = clanName ? `${clanName} (#${tag})` : `#${tag}`;
      return {
        name: label.slice(0, 100),
        value: tag,
      };
    })
    .filter((choice): choice is { name: string; value: string } => {
      if (!choice) return false;
      if (!normalizedQuery) return true;
      return (
        choice.name.toLowerCase().includes(normalizedQuery) ||
        choice.value.toLowerCase().includes(normalizedQuery)
      );
    })
    .slice(0, 25);
}

async function refreshRaidDashboardState(input: {
  cocService: CoCService;
}): Promise<void> {
  await refreshRaidTrackedClanListWithQueueContext({
    cocService: input.cocService,
  }).catch((err) => {
    console.error(`[raids] metadata refresh failed: ${formatError(err)}`);
  });
}

export async function handleRaidsSelectMenuInteraction(
  interaction: StringSelectMenuInteraction,
  cocService: CoCService,
): Promise<void> {
  const parsed = parseRaidsCustomId(interaction.customId);
  if (!parsed || parsed.action !== "select") return;

  const session = getSession(parsed.sessionId);
  if (!session) {
    await interaction.reply({
      ephemeral: true,
      content: "This raids view expired. Run `/raids overview` again.",
    });
    return;
  }
  if (session.visibility !== "public" && session.userId !== interaction.user.id) {
    await interaction.reply({
      ephemeral: true,
      content: "Only the command user can control this raids view.",
    });
    return;
  }

  if (session.refreshing) {
    await interaction.reply({
      ephemeral: true,
      content: "Raids view is already refreshing.",
    });
    return;
  }

  const selectedClanTag = normalizeRaidTrackedClanTag(interaction.values[0] ?? "") ?? null;
  session.refreshing = true;
  try {
    await interaction.deferUpdate();
    session.selectedClanTag = selectedClanTag;
    const payload = await buildRaidDashboardPayload({
      sessionId: parsed.sessionId,
      selectedClanTag,
      cocService,
      refreshing: false,
      sourceMode: session.sourceMode,
      customClanTag: session.customClanTag,
      guildId: session.guildId,
      rows: session.rows,
      season: session,
      detailSource: selectedClanTag ? "raids:overview:detail" : null,
    });
    if (payload.rows.length <= 0) {
      await interaction.editReply({
        content: getRaidsOverviewNoRowsMessage(session.sourceMode),
        embeds: [],
        components: [],
      });
      return;
    }
    await deliverRaidDashboardEmbeds(interaction, payload.embeds, payload.components);
    session.rows = payload.rows;
    if (session.visibility === "public") {
      scheduleSessionTimer(parsed.sessionId, session);
    }
  } catch (err) {
    console.error(`[raids] select interaction failed: ${formatError(err)}`);
    await interaction.followUp({
      ephemeral: true,
      content: "Failed to update the raids view.",
    });
  } finally {
    session.refreshing = false;
  }
}

export async function handleRaidsButtonInteraction(
  interaction: ButtonInteraction,
  cocService: CoCService,
): Promise<void> {
  const parsed = parseRaidsCustomId(interaction.customId);
  if (!parsed || parsed.action === "select") return;

  const session = getSession(parsed.sessionId);
  if (!session) {
    await interaction.reply({
      ephemeral: true,
      content: "This raids view expired. Run `/raids overview` again.",
    });
    return;
  }
  if (session.visibility !== "public" && session.userId !== interaction.user.id) {
    await interaction.reply({
      ephemeral: true,
      content: "Only the command user can control this raids view.",
    });
    return;
  }

  if (session.refreshing) {
    await interaction.reply({
      ephemeral: true,
      content: "Raids view is already refreshing.",
    });
    return;
  }

  session.refreshing = true;
  try {
    await interaction.deferUpdate();
    if (parsed.action === "refresh") {
      await refreshRaidDashboardState({ cocService });
    }

    const isHistoryNavigation =
      parsed.action === "older" || parsed.action === "newer" || parsed.action === "latest";
    let rows = session.rows;
    let season: RaidDashboardSeasonMetadata = session;
    if (parsed.action === "refresh" || isHistoryNavigation) {
      const selectedStart = session.selectedRaidSeasonStartTimeMs;
      const latestStart = session.latestRaidSeasonStartTimeMs;
      let targetStart = selectedStart;
      if (isHistoryNavigation && selectedStart !== null && latestStart !== null) {
        const historyFloor = latestStart - (RAID_DASHBOARD_HISTORY_LIMIT - 1) * RAID_DASHBOARD_WEEK_MS;
        targetStart =
          parsed.action === "older"
            ? Math.max(historyFloor, selectedStart - RAID_DASHBOARD_WEEK_MS)
            : parsed.action === "newer"
              ? Math.min(latestStart, selectedStart + RAID_DASHBOARD_WEEK_MS)
              : latestStart;
      }

      const overview = await loadRaidDashboardOverviewForSourceWithQueueContext({
        cocService,
        sourceMode: session.sourceMode,
        guildId: session.guildId,
        customClanTag: session.customClanTag,
        selectedRaidSeasonStartTimeMs: targetStart,
      });
      rows = overview.rows;
      season = {
        selectedRaidSeasonStartTimeMs: overview.selectedRaidSeasonStartTimeMs,
        selectedRaidSeasonEndTimeMs: overview.selectedRaidSeasonEndTimeMs,
        latestRaidSeasonStartTimeMs: overview.latestRaidSeasonStartTimeMs,
      };
    }

    const nextSelectedClanTag = parsed.action === "back" ? null : session.selectedClanTag;
    if (parsed.action === "back") {
      session.selectedClanTag = null;
    }
    const payload = await buildRaidDashboardPayload({
      sessionId: parsed.sessionId,
      selectedClanTag: nextSelectedClanTag,
      cocService,
      refreshing: false,
      sourceMode: session.sourceMode,
      customClanTag: session.customClanTag,
      guildId: session.guildId,
      rows,
      season,
      detailSource:
        nextSelectedClanTag && parsed.action === "refresh"
          ? "raids:overview:detail:refresh"
          : nextSelectedClanTag && isHistoryNavigation
            ? "raids:overview:detail:history"
          : nextSelectedClanTag
            ? "raids:overview:detail"
            : null,
    });
    if (payload.rows.length <= 0) {
      await interaction.editReply({
        content: getRaidsOverviewNoRowsMessage(session.sourceMode),
        embeds: [],
        components: [],
      });
      return;
    }
    await deliverRaidDashboardEmbeds(interaction, payload.embeds, payload.components);
    session.rows = payload.rows;
    session.selectedRaidSeasonStartTimeMs = payload.season.selectedRaidSeasonStartTimeMs;
    session.selectedRaidSeasonEndTimeMs = payload.season.selectedRaidSeasonEndTimeMs;
    session.latestRaidSeasonStartTimeMs = payload.season.latestRaidSeasonStartTimeMs;
    if (session.visibility === "public") {
      scheduleSessionTimer(parsed.sessionId, session);
    }
  } catch (err) {
    console.error(`[raids] button interaction failed: ${formatError(err)}`);
    await interaction.followUp({
      ephemeral: true,
      content: "Failed to update the raids view.",
    });
  } finally {
    session.refreshing = false;
  }
}

export function isRaidsSelectMenuCustomId(customId: string): boolean {
  const parsed = parseRaidsCustomId(customId);
  return parsed?.action === "select";
}

export function isRaidsButtonCustomId(customId: string): boolean {
  const parsed = parseRaidsCustomId(customId);
  return (
    parsed?.action === "refresh" ||
    parsed?.action === "back" ||
    parsed?.action === "older" ||
    parsed?.action === "newer" ||
    parsed?.action === "latest"
  );
}

export function isRaidsIntelSelectMenuCustomId(customId: string): boolean {
  const parsed = parseRaidIntelCustomId(customId);
  return parsed?.action === "select";
}

export function isRaidsIntelButtonCustomId(customId: string): boolean {
  const parsed = parseRaidIntelCustomId(customId);
  return parsed?.action === "refresh" || parsed?.action === "grade";
}

export const Raids: Command = {
  name: "raids",
  description: "Raid-focused dashboard for tracked RAID clans",
  options: [
    {
      name: "overview",
      description: "View tracked RAID clans",
      type: ApplicationCommandOptionType.Subcommand,
      options: [
        {
          name: "type",
          description: "Raid dashboard source",
          type: ApplicationCommandOptionType.String,
          required: false,
          choices: [
            { name: "raids", value: "raids" },
            { name: "fwa", value: "fwa" },
            { name: "custom", value: "custom" },
          ],
        },
        {
          name: "clan",
          description: "Clan tag or tracked source clan to show",
          type: ApplicationCommandOptionType.String,
          required: false,
          autocomplete: true,
        },
      ],
    },
    {
      name: "review",
      description: "Staff review of unfinished and over-allowance raid districts",
      type: ApplicationCommandOptionType.Subcommand,
      options: [
        {
          name: "clan",
          description: "Tracked RAID clan to review",
          type: ApplicationCommandOptionType.String,
          required: true,
          autocomplete: true,
        },
      ],
    },
    {
      name: "history",
      description: "Raid hits and average weekly Capital Gold for a member and their linked accounts",
      type: ApplicationCommandOptionType.Subcommand,
      options: [
        {
          name: "user",
          description: "Member to view (defaults to you; viewing others needs staff access)",
          type: ApplicationCommandOptionType.User,
          required: false,
        },
      ],
    },
    {
      name: "roster",
      description: "Manage the main raids roster",
      type: ApplicationCommandOptionType.SubcommandGroup,
      options: [
        {
          name: "add",
          description: "Add player tags to the main raids roster",
          type: ApplicationCommandOptionType.Subcommand,
          options: [
            {
              name: "tag",
              description: "Player tag or tag list to add",
              type: ApplicationCommandOptionType.String,
              required: true,
            },
          ],
        },
        {
          name: "status",
          description: "Show raid attack completion for persisted roster members",
          type: ApplicationCommandOptionType.Subcommand,
        },
      ],
    },
    {
      name: "intel",
      description: "View raid intel for one tracked RAID clan",
      type: ApplicationCommandOptionType.Subcommand,
      options: [
        {
          name: "clan",
          description: "Tracked RAID clan to inspect",
          type: ApplicationCommandOptionType.String,
          required: false,
          autocomplete: true,
        },
        ...RAID_INTEL_DISTRICT_GRADE_OPTIONS.map((option) => ({
          name: option.name,
          description: `Pre-mark the ${option.displayName} layout grade`,
          type: ApplicationCommandOptionType.String,
          required: false,
          choices: RAID_INTEL_LAYOUT_GRADE_CHOICES.map((choice) => ({
            name: choice.name,
            value: choice.value,
          })),
        })),
        {
          name: "upgrades",
          description: "Manual upgrades value to display",
          type: ApplicationCommandOptionType.Integer,
          required: false,
          minValue: 1000,
          maxValue: 3331,
        },
      ],
    },
  ],
  autocomplete: async (interaction: AutocompleteInteraction) => {
    const query = interaction.options.getFocused(true);
    if (query.name !== "clan") {
      await interaction.respond([]);
      return;
    }

    const subcommand = interaction.options.getSubcommand(false);
    const sourceMode =
      subcommand === "overview"
        ? normalizeRaidsOverviewSourceMode(interaction.options.getString("type", false))
        : "raids";
    if (sourceMode === "custom") {
      await interaction.respond([]);
      return;
    }

    const choices = await loadRaidAutocompleteChoices(String(query.value ?? ""), sourceMode);
    await interaction.respond(choices);
  },
  run: async (_client: Client, interaction: ChatInputCommandInteraction, cocService: CoCService) => {
    let subcommandGroup: string | null = null;
    let subcommand: string | null = null;
    try {
      subcommandGroup = interaction.options.getSubcommandGroup(false);
      subcommand = interaction.options.getSubcommand(false);
    } catch {
      subcommandGroup = null;
      subcommand = null;
    }
    if (subcommand === "review") {
      await handleRaidsReviewSubcommand(interaction);
      return;
    }
    if (subcommand === "history") {
      await handleRaidsHistorySubcommand(interaction);
      return;
    }
    if (subcommand === "overview") {
      const visibility = normalizeRaidsDashboardVisibility(
        interaction.options.getString("visibility", false),
      );
      await interaction.deferReply({ ephemeral: visibility !== "public" });
      const sourceMode = normalizeRaidsOverviewSourceMode(interaction.options.getString("type", false));
      const rawClan = interaction.options.getString("clan", false) ?? "";
      const requestedClan = normalizeRaidTrackedClanTag(rawClan);
      if (rawClan.trim().length > 0 && !requestedClan) {
        await safeReply(interaction, {
          ephemeral: true,
          content:
            sourceMode === "custom"
              ? "Choose a valid clan with `/raids overview type:custom clan:<tag>`."
              : sourceMode === "fwa"
                ? "Choose a valid FWA clan tag with `/raids overview type:fwa clan:<tag>`."
                : "Choose a valid RAID clan tag with `/raids overview type:raids clan:<tag>`.",
        });
        return;
      }
      if (sourceMode === "custom" && !requestedClan) {
        await safeReply(interaction, {
          ephemeral: true,
          content: "Choose a valid clan with `/raids overview type:custom clan:<tag>`.",
        });
        return;
      }

      const overviewStartedAtMs = Date.now();
      try {
        const overview = await loadRaidDashboardOverviewForSourceWithQueueContext({
        cocService,
        guildId: interaction.guildId ?? null,
        sourceMode,
        customClanTag: sourceMode === "custom" ? requestedClan ?? null : null,
        });
        const rows = overview.rows;
        if (rows.length <= 0) {
        await safeReply(interaction, {
          ephemeral: true,
          content: getRaidsOverviewNoRowsMessage(sourceMode),
        });
        return;
        }

      const requestedSelection = requestedClan;
      const selectedRow = requestedSelection ? findRaidDashboardClanRow(rows, requestedSelection) : null;
      if (requestedSelection && !selectedRow) {
        await safeReply(interaction, {
          ephemeral: true,
          content: getRaidsOverviewNoMatchMessage(sourceMode, requestedSelection),
        });
        return;
      }

      const sessionId = interaction.id;
      raidsDashboardSessions.set(sessionId, {
        guildId: interaction.guildId ?? null,
        userId: interaction.user.id,
        visibility,
        sourceMode,
        customClanTag: sourceMode === "custom" ? requestedClan ?? null : null,
        selectedClanTag: selectedRow ? normalizeRaidTrackedClanTag(selectedRow.clanTag) ?? selectedRow.clanTag : null,
        rows,
        selectedRaidSeasonStartTimeMs: overview.selectedRaidSeasonStartTimeMs,
        selectedRaidSeasonEndTimeMs: overview.selectedRaidSeasonEndTimeMs,
        latestRaidSeasonStartTimeMs: overview.latestRaidSeasonStartTimeMs,
        refreshing: false,
        timeoutHandle: null,
      });
      scheduleSessionTimer(sessionId, raidsDashboardSessions.get(sessionId)!);

      const payload = await buildRaidDashboardPayload({
        sessionId,
        selectedClanTag: selectedRow ? normalizeRaidTrackedClanTag(selectedRow.clanTag) ?? selectedRow.clanTag : null,
        cocService,
        refreshing: false,
        sourceMode,
        customClanTag: sourceMode === "custom" ? requestedClan ?? null : null,
        guildId: interaction.guildId ?? null,
        rows,
        season: overview,
        detailSource: selectedRow ? "raids:overview:detail" : null,
      });
        await deliverRaidDashboardEmbeds(interaction, payload.embeds, payload.components);
        console.info(
          `[raids] event=overview_complete source=${sourceMode} guild=${interaction.guildId ?? "dm"} clans=${rows.length} selected_weekend=${overview.selectedRaidSeasonStartTimeMs ?? "none"} duration_ms=${Date.now() - overviewStartedAtMs}`,
        );
      } catch (err) {
        if (err instanceof RaidDashboardDataUnavailableError) {
          console.warn(
            `[raids] event=overview_failed source=${sourceMode} guild=${interaction.guildId ?? "dm"} clans=${err.clanCount} histories_failed=${err.failedHistoryCount} status=upstream_unavailable duration_ms=${Date.now() - overviewStartedAtMs}`,
          );
          await safeReply(interaction, {
            ephemeral: true,
            content: "Raid weekend data is temporarily unavailable. Please try again shortly.",
          });
          return;
        }
        console.error(
          `[raids] event=overview_failed source=${sourceMode} guild=${interaction.guildId ?? "dm"} status=error duration_ms=${Date.now() - overviewStartedAtMs} error=${formatError(err)}`,
        );
        await safeReply(interaction, {
          ephemeral: true,
          content: "Failed to load the raid overview. Please try again shortly.",
        });
      }
      return;
    }

    await interaction.deferReply({ ephemeral: true });

    if (subcommandGroup === "roster" && subcommand === "add") {
      if (!interaction.guildId) {
        await safeReply(interaction, {
          ephemeral: true,
          content: "This command can only be used in a server.",
        });
        return;
      }

      const rawTags = interaction.options.getString("tag", true);
      const result = await addRaidRosterMembersForGuild({
        guildId: interaction.guildId,
        rawTags,
        createdByDiscordUserId: interaction.user.id,
      });

      await safeReply(interaction, {
        ephemeral: true,
        content: [
          "Updated RAIDS roster.",
          `added: ${formatPlayerTagListForSummary(result.added)}`,
          `already on roster: ${formatPlayerTagListForSummary(result.alreadyOnRoster)}`,
          `invalid: ${formatPlayerTagListForSummary(result.invalidTags)}`,
        ].join("\n"),
      });
      return;
    }

    if (subcommandGroup === "roster" && subcommand === "status") {
      if (!interaction.guildId) {
        await safeReply(interaction, {
          ephemeral: true,
          content: "This command can only be used in a server.",
        });
        return;
      }

      const rows = await listRaidRosterStatusRowsForGuild({
        guildId: interaction.guildId,
        cocService,
      });
      if (rows.length <= 0) {
        await safeReply(interaction, {
          ephemeral: true,
          content: "No RAIDS roster members configured yet. Use `/raids roster add` first.",
        });
        return;
      }

      const embeds = buildRaidRosterStatusEmbeds(
        rows,
        await resolveTownHallEmojiMap(interaction.client),
      );
      await interaction.editReply({
        embeds,
      });
      return;
    }

    if (subcommand === "intel") {
      const trackedClans = await listRaidTrackedClansForDisplay();
      if (trackedClans.length <= 0) {
        await safeReply(interaction, {
          ephemeral: true,
          content: "No RAIDS tracked clans in the database. Use `/clan raid-tags` first.",
        });
        return;
      }

      const requestedClan = normalizeRaidTrackedClanTag(interaction.options.getString("clan", false) ?? "");
      if (!requestedClan) {
        await safeReply(interaction, {
          ephemeral: true,
          content: "Choose a tracked RAID clan with `/raids intel clan:<tag>`.",
        });
        return;
      }

      const trackedClan =
        trackedClans.find((row) => (normalizeRaidTrackedClanTag(row.clanTag) ?? row.clanTag) === requestedClan) ??
        null;
      if (!trackedClan) {
        await safeReply(interaction, {
          ephemeral: true,
          content: `No tracked RAID clan matched ${formatClanTag(requestedClan)}.`,
        });
        return;
      }

      const upgradesArg = interaction.options.getInteger("upgrades", false);
      const sessionId = interaction.id;

      try {
        const payload = await buildRaidIntelPayload({
          sessionId,
          guildId: interaction.guildId ?? null,
          userId: interaction.user.id,
          trackedClan,
          upgradesArg,
          selectedDistrictKey: null,
          districtGradeArgs: buildRaidIntelDistrictGradeArgs(interaction),
          cocService,
          refreshing: false,
          source: "raids:intel",
        });
        const session = getRaidIntelSession(sessionId);
        if (session) {
          session.raidSeasonStartTime = payload.raidSeasonStartTime;
          session.selectedDistrictKey = payload.selectedDistrictKey;
          session.districtKeyMap = payload.districtKeyMap;
        } else {
          raidsIntelSessions.set(sessionId, {
            guildId: interaction.guildId ?? null,
            userId: interaction.user.id,
            trackedClanTag: requestedClan,
            upgradesOverride: null,
            raidSeasonStartTime: payload.raidSeasonStartTime,
            selectedDistrictKey: payload.selectedDistrictKey,
            districtKeyMap: payload.districtKeyMap,
            refreshing: false,
          });
          createRaidIntelSessionTimer(sessionId);
        }
        await interaction.editReply({
          embeds: payload.embeds,
          components: payload.components,
        });
      } catch (err) {
        const errorMessage = formatError(err);
        if (errorMessage.includes(RAID_INTEL_SAVE_MARKS_ERROR_MESSAGE)) {
          await safeReply(interaction, {
            ephemeral: true,
            content: RAID_INTEL_SAVE_MARKS_ERROR_MESSAGE,
          });
          return;
        }
        console.error(`[raids] intel command failed: ${errorMessage}`);
        await safeReply(interaction, {
          ephemeral: true,
          content: "Failed to update the raid intel view.",
        });
      }
      return;
    }

    if (subcommand !== "overview") {
      await safeReply(interaction, {
        ephemeral: true,
        content: "Unsupported raids subcommand. Use `/raids overview`, `/raids intel`, `/raids review`, `/raids history`, `/raids roster add`, or `/raids roster status`.",
      });
      return;
    }
  },
};
