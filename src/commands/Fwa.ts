import axios from "axios";
import { loadFwaBasesCurrentRosterEvidence } from "../services/fwa/FwaBasesRosterEvidence";
import { Prisma } from "@prisma/client";
import { createHash, randomUUID } from "node:crypto";
import {
  ActionRowBuilder,
  ApplicationCommandOptionType,
  AutocompleteInteraction,
  ChannelType,
  ButtonInteraction,
  ButtonBuilder,
  ButtonStyle,
  ChatInputCommandInteraction,
  Client,
  EmbedBuilder,
  PermissionFlagsBits,
  StringSelectMenuBuilder,
  StringSelectMenuInteraction,
} from "discord.js";
import { Command } from "../Command";
import { normalizeClashTagWithHash } from "../helper/clashTag";
import {
  DISCORD_CONTENT_LIMIT,
  truncateDiscordContent,
} from "../helper/discordContent";
import { recordFetchEvent } from "../helper/fetchTelemetry";
import { formatError } from "../helper/formatError";
import {
  resolveSteadyStateLogLevel,
  SteadyStateLogGate,
} from "../helper/steadyStateLogGate";
import { prisma } from "../prisma";
import {
  describeSkipSyncDecline,
  encodeSkipSyncToken,
  findSkippedClans,
  recordSkipSync,
  resolveSkipSyncTarget,
  undoSkipSync,
} from "../services/SkipSyncService";
import { CoCService } from "../services/CoCService";
import { listPlayerLinksForClanMembers } from "../services/PlayerLinkService";
import {
  CommandPermissionService,
} from "../services/CommandPermissionService";
import {
  buildBaseSwapClanAutocompleteChoices,
  resolveBaseSwapRosterForClan,
  type BaseSwapClanKind,
  type BaseSwapRosterMember,
  type BaseSwapRosterResolution,
} from "../services/BaseSwapRosterService";
import { GoogleSheetsService } from "../services/GoogleSheetsService";
import { SettingsService } from "../services/SettingsService";
import {
  trackedMessageService,
  type FwaMatchChecklistTrackedRow,
} from "../services/TrackedMessageService";
import {
  buildFwaMatchChecklistContextKeyByTag,
  buildFwaMatchChecklistRowsFromCopyView,
  postFwaMatchChecklistMessage,
} from "../services/FwaMatchChecklistService";
import { buildFwaMatchChecklistRenderStateForGuild } from "../services/FwaMatchChecklistStateService";
import { getSourceOfTruthSync as getSourceOfTruthSyncService } from "../services/FwaSourceOfTruthService";
import { blacklistClanService } from "../services/BlacklistClanService";
import {
  blacklistMatchSampleService,
  type BlacklistMatchSampleRebuildResult,
} from "../services/BlacklistMatchSampleService";
import {
  blacklistHeatmapRefService,
  type BlacklistHeatmapRefRebuildResult,
} from "../services/BlacklistHeatmapRefService";
import { wrapDiscordLink } from "../services/FwaLayoutService";
import {
  BotLogChannelService,
  type BaseSwapBotLogRoutingMode,
} from "../services/BotLogChannelService";
import {
  WarComplianceService,
  type WarComplianceIssue,
} from "../services/WarComplianceService";
import {
  fwaPoliceService,
  type FwaPoliceStatusReport,
} from "../services/FwaPoliceService";
import {
  FWA_POLICE_VIOLATION_CHOICES,
  normalizeFwaPoliceText,
  type FwaPoliceViolation,
} from "../services/FwaPoliceTemplateCatalog";
import {
  WarEventLogService,
  canonicalCurrentWarSnapshotClanKey,
  getCurrentWarRefreshCycleSummary,
  getSuccessfulCurrentWarCycleSnapshot,
  invalidateCurrentWarCycleSnapshot,
  isCurrentWarSnapshotCompatibleWithPersistedRow,
  recordSuccessfulCurrentWarCycleSnapshot,
  reserveCurrentWarSnapshotRequest,
  runWithTargetedWarReconciliation,
  type CurrentWarSnapshotCycleContext,
  getWarReconciliationCoordinatorState,
  waitForObservedWarReconciliation,
} from "../services/WarEventLogService";
import { buildComplianceWarPlanText } from "../services/warPlanDisplay";
import { getClanScopedWarIdAutocompleteChoices } from "../services/WarIdAutocompleteService";
import {
  FWA_VIOLATIONS_SUBCOMMAND,
  autocompleteFwaViolationsCommand,
  runFwaViolationsCommand,
} from "./fwa/violationsCommand";
import {
  FWA_LAYOUT_SUBCOMMAND,
  runFwaLayoutCommand,
} from "./fwa/layoutCommand";
import {
  FWA_LAYOUT_MOVE_SUBCOMMAND,
  runFwaLayoutMoveCommand,
} from "./fwa/layoutMoveCommand";
import {
  FWA_LAYOUT_RETITLE_SUBCOMMAND,
  runFwaLayoutRetitleCommand,
} from "./fwa/layoutRetitleCommand";
import {
  fwaWeightCatalogService,
  type FwaCatalogWeightAge,
} from "../services/FwaWeightCatalogService";
import { getNextWarMailRefreshAtMs } from "../services/refreshSchedule";
import { emojiResolverService } from "../services/emoji/EmojiResolverService";
import { WarEventHistoryService } from "../services/war-events/history";
import {
  buildOutcomeMismatchWarning,
  buildPointsMismatchWarning,
  buildPointsSyncStatusLine,
  buildSyncMismatchWarning,
  deriveWarState,
  deriveOpponentBalanceFromPrimarySnapshot,
  formatMatchTypeLabel,
  formatWarStateLabel,
  getWarStateRemaining,
  isMissedSyncClan,
  isPointsSiteUpdatedForOpponent,
  type WarStateForSync,
  withSyncModeLabel,
} from "./fwa/matchState";
import { resolveFwaMatchStateEmoji } from "./fwa/matchStateEmoji";
import {
  asMailConfigInputJson,
  buildDiscordMessageUrl,
  type MatchMailConfig,
  parseForceMailMessageType,
  parseMatchMailConfig,
} from "./fwa/mailConfig";
import { PostedMessageService } from "../services/PostedMessageService";
import { repWorkActivityService } from "../services/RepWorkActivityService";
import { fwaAccountabilityNotificationService } from "../services/FwaAccountabilityNotificationService";
import {
  ActiveWarSyncResolutionService,
  buildActiveWarSyncIdentity,
  logActiveWarSyncResolution,
  resolveActiveWarSyncNumber,
  resolveActiveWarSyncNumberReadOnly,
  resolveCurrentWarSyncIdentity,
  type ActiveWarSyncIdentity,
} from "../services/ActiveWarSyncResolutionService";
import type { ActiveWarCycleContext } from "../services/SyncCycleService";
import {
  encodeCurrentWarToken,
  reconcileActiveWarIdentity,
  resolveActiveWarIdentityPatch,
  saveCurrentWarMatchState,
  toCurrentWarIdentity,
  type CurrentWarIdentity,
} from "../services/ActiveWarIdentityReconciliationService";
import { isActivePollingMode } from "../services/PollingModeService";
import {
  WarMailLifecycleService,
  type WarMailLifecycleSendClaimAcquireResult,
  type WarMailLifecycleReconciliationOutcome,
  type WarMailLifecycleNormalizedStatus,
  type WarMailLifecycleStatusDebugInfo,
} from "../services/WarMailLifecycleService";
import type { PointsApiFetchReason } from "../services/PointsFetchTypes";
import { PointsSyncService } from "../services/PointsSyncService";
import {
  chooseMatchTypeResolution,
  compareActiveWarIdentities,
  deriveFwaProjectedOutcomeFromPreparedSync,
  inferMatchTypeFromOpponentPoints,
  resolveCurrentWarMatchTypeSignal,
  resolveMatchTypeFromStoredSyncRow,
  resolveMatchTypeWithPreparedStoredSync,
  resolveFwaOutcomeFromPreparedEvidence,
  type PreparedMatchTypeFallbackResolution,
  type KnownBlacklistEvidenceSource,
  type MatchTypeResolution,
  type MatchTypeResolutionSource,
} from "../services/MatchTypeResolutionService";
import {
  PointsEstimateResolverService,
  resolveSafeFwaPointsProjectionFromMatchup,
  type PointsEstimateResult,
  type ResolvedFwaPointsMatchup,
} from "../services/PointsEstimateResolverService";
import { knownBlacklistEvidenceService } from "../services/KnownBlacklistEvidenceService";
import {
  PointsDirectFetchGateService,
  type PollerPointsFetchDecision,
  type PointsDirectFetchCaller,
  PointsDirectFetchBlockedError,
  isPointsDirectFetchBlockedError,
} from "../services/PointsDirectFetchGateService";
import {
  buildFwaMailBackCustomId,
  buildFwaMailGateResumeCustomId,
  buildFwaBaseSwapSplitPostCustomId,
  createTransientFwaKey,
  buildFwaMailConfirmCustomId,
  buildFwaMailConfirmNoPingCustomId,
  buildFwaMailOutcomeSelectionCustomId,
  buildFwaMailRefreshCustomId,
  buildFwaMatchAllianceCustomId,
  buildFwaMatchCopyCustomId,
  buildFwaMatchSelectCustomId,
  buildFwaMatchSendMailCustomId,
  buildFwaMatchTieBreakerCustomId,
  buildFwaWeightViewCustomId,
  buildMatchSkipSyncActionCustomId,
  buildMatchSkipSyncConfirmCustomId,
  buildMatchSkipSyncUndoCustomId,
  buildMatchSyncActionCustomId,
  buildMatchTypeActionCustomId,
  buildMatchTypeEditCustomId,
  buildOutcomeActionCustomId,
  buildPointsPostButtonCustomId,
  parseFwaMailBackCustomId,
  parseFwaMailGateResumeCustomId,
  parseFwaBaseSwapSplitPostCustomId,
  parseFwaComplianceViewCustomId,
  parseFwaMailConfirmCustomId,
  parseFwaMailConfirmNoPingCustomId,
  parseFwaMailOutcomeSelectionCustomId,
  parseFwaMailRefreshCustomId,
  parseFwaMatchAllianceCustomId,
  parseFwaMatchCopyCustomId,
  parseFwaMatchSelectCustomId,
  parseFwaMatchSendMailCustomId,
  parseFwaMatchTieBreakerCustomId,
  parseFwaWeightViewCustomId,
  parseMatchSkipSyncActionCustomId,
  parseMatchSkipSyncConfirmCustomId,
  parseMatchSkipSyncUndoCustomId,
  parseMatchSyncActionCustomId,
  parseMatchTypeActionCustomId,
  parseMatchTypeEditCustomId,
  parseOutcomeActionCustomId,
  parsePointsPostButtonCustomId,
  isPointsPostButtonCustomId,
  type OutcomeActionParams,
  type FwaWeightViewScope,
} from "./fwa/customIds";
import {
  CWL_PREVIEW_TTL_MS,
  applyCwlPreviewCorrection,
  bumpCwlPreviewRevision,
  getSelectedCwlPreviewEntry,
  hasUnresolvedCwlPreviewEntries,
  buildCwlPreviewCandidates,
  buildCwlPreviewComponents,
  buildCwlPreviewEntries,
  buildCwlPreviewLineupKey,
  deleteCwlPreviewSession,
  getCwlPreviewSession,
  parseCwlPreviewCustomId,
  reconcileCwlPreviewWithRoster,
  removeCwlPreviewEntry,
  renderCwlPreviewContent,
  storeCwlPreviewSession,
  toConfirmedAnnouncementEntries,
  type CwlPreviewSession,
} from "./fwa/baseSwapCwlPreview";
import {
  classifyPointsLookupState,
  extractActiveFwa,
  extractField,
  extractMatchupBalances,
  extractMatchupHeader,
  extractPointBalance,
  extractSyncNumber,
  extractTagsFromText,
  extractTopSectionText,
  extractWinnerBoxText,
  hasWinnerBoxNotMarkedFwaSignal,
  parseCocApiTime,
  type PointsLookupState,
  sanitizeClanName,
  toPlainText,
} from "./fwa/dataParsers";
import {
  buildLimitedMessage,
  formatPoints,
  getWinnerMarkerForSide,
  limitDiscordContent,
} from "./fwa/matchUtils";
import { getSyncMode } from "../helper/fwaProjection";
import {
  resolveWarMailEmbedColor,
  type WarMailExpectedOutcome,
  type WarMailMatchType,
} from "./fwa/mailEmbedColor";
import {
  buildFwaComplianceEmbedView,
  type FwaComplianceActiveView,
} from "./fwa/complianceEmbedView";
import {
  WEIGHT_SEVERE_STALE_DAYS,
  WEIGHT_STALE_DAYS,
  formatWeightSubmissionZoneLine,
  formatWeightHealthLine,
  getWeightSubmissionZone,
  getWeightHealthState,
} from "./fwa/weightView";
import { fwaWeightAlertConfigService } from "../services/FwaWeightAlertConfigService";
import {
  deriveSyncActionSiteOutcome,
  evaluatePostSyncValidation,
  hasRenderedOutcomeMismatch,
} from "./fwa/syncAction";
import { buildActionableSyncStateLine } from "./fwa/syncDisplay";
import {
  selectWarScopedReuseRow,
  type WarScopedSyncReuseRow,
} from "./fwa/warScopedReuse";
export { isMissedSyncClanForTest } from "./fwa/matchState";
export {
  isFwaComplianceViewButtonCustomId,
  isFwaWeightViewButtonCustomId,
  isFwaBaseSwapSplitPostButtonCustomId,
  isFwaMailBackButtonCustomId,
  isFwaMailGateResumeButtonCustomId,
  isFwaMailConfirmButtonCustomId,
  isFwaMailConfirmNoPingButtonCustomId,
  isFwaMailOutcomeSelectionButtonCustomId,
  isFwaMailRefreshButtonCustomId,
  isFwaMatchAllianceButtonCustomId,
  isFwaMatchCopyButtonCustomId,
  isFwaMatchSelectCustomId,
  isFwaMatchSendMailButtonCustomId,
  isFwaMatchTieBreakerButtonCustomId,
  isFwaMatchSkipSyncActionButtonCustomId,
  isFwaMatchSkipSyncConfirmButtonCustomId,
  isFwaMatchSkipSyncUndoButtonCustomId,
  isFwaMatchSyncActionButtonCustomId,
  isFwaMatchTypeActionButtonCustomId,
  isFwaMatchTypeEditButtonCustomId,
  isFwaOutcomeActionButtonCustomId,
  isPointsPostButtonCustomId,
} from "./fwa/customIds";
const POINTS_BASE_URL = "https://points.fwafarm.com/clan?tag=";
const POINTS_CACHE_VERSION = 5;
const POINTS_SNAPSHOT_CACHE_TTL_MS = 90 * 1000;
const WAR_MAIL_REFRESH_MS = 20 * 60 * 1000;
const MAILBOX_SENT_EMOJI = "📬";
const MAILBOX_NOT_SENT_EMOJI = "📭";
const postedMessageService = new PostedMessageService();
const warMailLifecycleService = new WarMailLifecycleService();
const pointsSyncService = new PointsSyncService();
const pointsEstimateResolver = new PointsEstimateResolverService();
const activeWarSyncResolutionService = new ActiveWarSyncResolutionService(
  pointsSyncService,
);
const warComplianceService = new WarComplianceService();
const pointsDirectFetchGate = new PointsDirectFetchGateService();

type FwaWeightTarget = { tag: string; clanName: string };

/** Purpose: resolve the same tracked-clan ordering and single-tag scope for weight views. */
async function resolveFwaWeightTargetsForScope(
  scope: FwaWeightViewScope,
  guildId: string | null,
): Promise<FwaWeightTarget[]> {
  if (scope !== "all") {
    const trackedRow = guildId
      ? await prisma.trackedClan.findFirst({
          where: {
            OR: [
              { tag: { equals: `#${scope}`, mode: "insensitive" } },
              { tag: { equals: scope, mode: "insensitive" } },
            ],
          },
          select: { name: true },
        })
      : null;
    return [
      {
        tag: scope,
        clanName: sanitizeClanName(trackedRow?.name) ?? `#${scope}`,
      },
    ];
  }

  if (!guildId) return [];
  const tracked = await prisma.trackedClan.findMany({
    orderBy: { createdAt: "asc" },
    select: { tag: true, name: true },
  });
  return tracked.map((row) => {
    const normalizedTag = normalizeTag(row.tag);
    return {
      tag: normalizedTag,
      clanName: sanitizeClanName(row.name) ?? `#${normalizedTag}`,
    };
  });
}

/** Purpose: render the DB-backed health or rules-derived zones view without external requests. */
function renderFwaWeightViewContent(
  view: "health" | "zones",
  targets: FwaWeightTarget[],
  results: Map<string, FwaCatalogWeightAge>,
): string {
  const resultRows = targets
    .map((target) => results.get(target.tag))
    .filter((result): result is NonNullable<typeof result> => Boolean(result));

  if (view === "health") {
    const lines = targets.map((target) => {
      const result = results.get(target.tag);
      if (!result)
        return `${target.clanName} (#${target.tag}) — unavailable ❓`;
      return formatWeightHealthLine({
        clanName: target.clanName,
        clanTag: target.tag,
        result,
        staleThresholdDays: WEIGHT_STALE_DAYS,
        severeThresholdDays: WEIGHT_SEVERE_STALE_DAYS,
      });
    });
    const recentCount = resultRows.filter(
      (row) =>
        getWeightHealthState(
          row.ageDays,
          WEIGHT_STALE_DAYS,
          WEIGHT_SEVERE_STALE_DAYS,
        ) === "recent",
    ).length;
    const outdatedCount = resultRows.filter(
      (row) =>
        getWeightHealthState(
          row.ageDays,
          WEIGHT_STALE_DAYS,
          WEIGHT_SEVERE_STALE_DAYS,
        ) === "outdated",
    ).length;
    const severeCount = resultRows.filter(
      (row) =>
        getWeightHealthState(
          row.ageDays,
          WEIGHT_STALE_DAYS,
          WEIGHT_SEVERE_STALE_DAYS,
        ) === "severely_outdated",
    ).length;
    const unknownCount =
      targets.length - (recentCount + outdatedCount + severeCount);
    return buildLimitedMessage(
      `FWA Weight Health (${targets.length})`,
      lines,
      [
        "",
        "Legend:",
        "✅ recent",
        "⚠️ outdated",
        "❌ severely outdated",
        "❓ unavailable/unknown",
        `Thresholds: outdated > ${WEIGHT_STALE_DAYS}d, severe >= ${WEIGHT_SEVERE_STALE_DAYS}d`,
        `Summary: recent=${recentCount}, outdated=${outdatedCount}, severe=${severeCount}, unknown=${unknownCount}`,
        "Source: persisted FwaClanCatalog.weightSubmitDate",
      ].join("\n"),
    );
  }

  const lines = targets.map((target) => {
    const result = results.get(target.tag);
    if (!result)
      return `${target.clanName} (#${target.tag}) — unavailable ❓ Unknown`;
    return formatWeightSubmissionZoneLine({
      clanName: target.clanName,
      clanTag: target.tag,
      result,
    });
  });
  const currentCount = resultRows.filter(
    (row) => getWeightSubmissionZone(row.ageDays) === "current",
  ).length;
  const yellowCount = resultRows.filter(
    (row) => getWeightSubmissionZone(row.ageDays) === "yellow",
  ).length;
  const redCount = resultRows.filter(
    (row) => getWeightSubmissionZone(row.ageDays) === "red",
  ).length;
  const unknownCount = targets.length - (currentCount + yellowCount + redCount);
  return buildLimitedMessage(
    `FWA Weight Submission Zones (${targets.length})`,
    lines,
    [
      "",
      `Summary: current=${currentCount}, yellow=${yellowCount}, red=${redCount}, unknown=${unknownCount}`,
      "",
      "Official FWA weight rules:",
      "🟢 Current: submit within 4 weeks.",
      "🟡 Yellow: 4+ weeks old, up to 2 weeks before red.",
      "🔴 Red: overdue beyond Yellow; update before the next sync or potential wins are forfeited until weights are submitted.",
      "Sanctions: -1 on entering Red; -1 for each additional sync while Red. CWL has no excuse or exemption; admin discretion applies.",
      "Assessment timing: sanctions are assessed and updated daily at 10pm CST/CDT regardless of sync time; the recurring sanction is per additional sync while Red, not a daily point drain.",
      "Source: official FWA rules and sanctions; this view uses persisted FwaClanCatalog.weightSubmitDate.",
      "Disclaimer: zones are derived from the persisted date and these rules; they are not an authoritative admin assignment and actual admin assignment may differ.",
    ].join("\n"),
  );
}

/** Purpose: build the single toggle control while keeping the caller's clan scope. */
function buildFwaWeightViewToggleRow(
  userId: string,
  view: "health" | "zones",
  scope: FwaWeightViewScope,
): ActionRowBuilder<ButtonBuilder> {
  const nextView = view === "health" ? "zones" : "health";
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(
        buildFwaWeightViewCustomId({ userId, view: nextView, scope }),
      )
      .setLabel(view === "health" ? "Weight Submission Zones" : "Weight Health")
      .setStyle(ButtonStyle.Secondary),
  );
}

/** Purpose: preserve the existing private-message posting control across stateless weight-view toggles. */
function hasPostToChannelControl(interaction: ButtonInteraction): boolean {
  return interaction.message.components.some((row) => {
    if (!("components" in row)) return false;
    return row.components.some((component) => {
      const customId = "customId" in component ? component.customId : null;
      return (
        typeof customId === "string" && isPointsPostButtonCustomId(customId)
      );
    });
  });
}

/** Purpose: rebuild weight-view controls from durable Discord message state without adding controls to public posts. */
function buildFwaWeightViewComponents(
  interaction: ButtonInteraction,
  view: "health" | "zones",
  scope: FwaWeightViewScope,
): ActionRowBuilder<ButtonBuilder>[] {
  const components = [
    buildFwaWeightViewToggleRow(interaction.user.id, view, scope),
  ];
  if (hasPostToChannelControl(interaction)) {
    components.push(
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
          .setCustomId(buildPointsPostButtonCustomId(interaction.user.id))
          .setLabel("Post to Channel")
          .setStyle(ButtonStyle.Secondary),
      ),
    );
  }
  return components;
}

type FwaBaseSwapSection = "war_bases" | "base_errors" | "fwa_bases";
type FwaBaseSwapClanKind = BaseSwapClanKind;

type FwaBaseSwapPositionSelectionLabel =
  "war-bases" | "base-errors" | "fwa-bases";

type FwaBaseSwapPositionSelectionInput = {
  label: FwaBaseSwapPositionSelectionLabel;
  section: FwaBaseSwapSection;
  raw: string | null | undefined;
};

type ParsedFwaBaseSwapPositionSelection = {
  label: FwaBaseSwapPositionSelectionLabel;
  section: FwaBaseSwapSection;
  positions: number[];
  baseErrorNotes?: Array<{
    position: number;
    note: string;
  }>;
};

type FwaBaseSwapRosterMember = BaseSwapRosterMember;

type FwaBaseSwapAnnouncementEntry = {
  position: number;
  playerTag: string;
  playerName: string;
  discordUserId: string | null;
  townhallLevel: number | null;
  section: FwaBaseSwapSection;
  acknowledged: boolean;
  baseErrorNote?: string | null;
};

type FwaBaseSwapLayoutLink = {
  townhall: number;
  layoutLink: string;
};

type FwaBaseSwapAnnouncementState = {
  clanKind?: FwaBaseSwapClanKind;
  guildId: string;
  channelId: string;
  messageId: string;
  clanTag: string;
  clanName: string;
  createdByUserId: string;
  entries: FwaBaseSwapAnnouncementEntry[];
  layoutLinks?: FwaBaseSwapLayoutLink[];
  clanRoleId?: string | null;
  swapReminder?: boolean;
  phaseTimingLine?: string | null;
  alertEmoji?: string | null;
  fwaAlertEmoji?: string | null;
  layoutBulletEmoji?: string | null;
  createdAtIso: string;
};

const FWA_BASE_SWAP_TTL_MS = 48 * 60 * 60 * 1000;
export const FWA_BASE_SWAP_ACK_EMOJI = "✅";
const FWA_BASE_SWAP_LAYOUT_TYPE = "RISINGDAWN";
const FWA_BASE_SWAP_ALERT_EMOJI_NAME = "alert";
const FWA_BASE_SWAP_FWA_ALERT_EMOJI_NAME = "alert_blue";
const FWA_BASE_SWAP_LAYOUT_BULLET_EMOJI_NAME = "arrow_arrow";
export const FWA_BASE_SWAP_ALERT_FALLBACK_EMOJI = "\u26A0\uFE0F";
export const FWA_BASE_SWAP_LAYOUT_BULLET_FALLBACK_EMOJI = "\u27A1\uFE0F";
const FWA_BASE_SWAP_DM_ACTIVE_PREFIX = "ACTIVE WAR BASE: swap to FWA now";
const FWA_BASE_SWAP_DM_ACTIVE_LABEL = "Active war base messages:";
const FWA_BASE_SWAP_DM_FWA_PREFIX = "ACTIVE FWA BASE: swap to WAR BASE now";
const FWA_BASE_SWAP_DM_FWA_LABEL = "FWA base swap messages:";
const CWL_BASE_SWAP_DM_FWA_PREFIX = "ACTIVE CWL LINEUP: swap to WAR BASE now";
const CWL_BASE_SWAP_DM_FWA_LABEL = "CWL lineup swap messages:";
const FWA_BASE_SWAP_DM_BASE_ERROR_LABEL = "Base error messages:";
const CWL_BASE_SWAP_DM_BASE_ERROR_LABEL = "CWL base error messages:";
const FWA_BASE_SWAP_DM_SECTION_SEPARATOR = "----------";
const FWA_BASE_SWAP_DM_MAX_PINGS_PER_LINE = 5;
const FWA_BASE_SWAP_DM_MAX_LINE_CHARS = 256;
const FWA_BASE_SWAP_DM_FAILURE_NOTICE =
  "Posted the base-swap message, but I couldn't DM you the in-game ping messages.";
const FWA_BASE_SWAP_SECTION_SEPARATOR = "──────────────────────────────────";
const FWA_BASE_SWAP_REACT_LINE = `👇 React with ${FWA_BASE_SWAP_ACK_EMOJI} once your base is fixed.`;
const FWA_BASE_SWAP_SPLIT_PROMPT =
  "This base-swap post is too large for one Discord message. Post it as 2 separate posts?";
const FWA_BASE_SWAP_FWA_ANNOUNCEMENT_HEADING =
  "# {emoji} YOU HAVE AN ACTIVE FWA BASE {emoji}";
const FWA_BASE_SWAP_FWA_ANNOUNCEMENT_NOTE =
  "These players currently have an active FWA base. Please swap to an active war base to increase our chances of beating the blacklisted clan!";
const CWL_BASE_SWAP_ANNOUNCEMENT_HEADING =
  "# {emoji} YOU HAVE AN ACTIVE FWA BASE IN CWL {emoji}";
const CWL_BASE_SWAP_ANNOUNCEMENT_NOTE =
  "These players currently have an active base in competitive CWL. Please swap to an active war base.";
const FWA_BASE_SWAP_AUDIT_LOG_LIMIT = 1800;
type FwaBaseSwapRenderVariant = "single" | "split_part_1" | "split_part_2";
type FwaBaseSwapAuditLogMode =
  | "bot-log channel"
  | "clan-log channel"
  | "clan-lead channel"
  | "custom"
  | "false";

type FwaBaseSwapRenderPlan = {
  singleContent: string;
  splitContents: [string, string] | null;
  fitsSingleMessage: boolean;
};

type FwaBaseSwapSplitPostPayload = {
  clanKind?: FwaBaseSwapClanKind;
  userId: string;
  username: string;
  displayName?: string | null;
  guildId: string;
  channelId: string;
  mailChannelId: string;
  clanTag: string;
  clanName: string;
  clanRoleId: string | null;
  commandText: string;
  entries: FwaBaseSwapAnnouncementEntry[];
  layoutLinks?: FwaBaseSwapLayoutLink[];
  phaseTimingLine?: string | null;
  alertEmoji?: string | null;
  fwaAlertEmoji?: string | null;
  layoutBulletEmoji?: string | null;
  mentionUserIds: string[];
  swapReminder: boolean;
  createdAtIso: string;
  syncMessageId?: string | null;
  warId?: string | number | null;
  warStartTime?: Date | null;
  opponentTag?: string | null;
  splitContents: [string, string];
};

type FwaBaseSwapResolvedInlineEmojis = {
  alertEmoji: string;
  fwaAlertEmoji: string;
  layoutBulletEmoji: string;
};

type FwaBaseSwapAuditLogChannelLike = {
  id: string;
  guildId?: string | null;
  isTextBased?: () => boolean;
  send?: (payload: {
    content: string;
    allowedMentions: { parse: [] };
  }) => Promise<unknown>;
};

type FwaBaseSwapAuditLogDestination = {
  channelId: string;
  send: (payload: {
    content: string;
    allowedMentions: { parse: [] };
  }) => Promise<unknown>;
};

function isFwaBaseSwapExpired(
  state: FwaBaseSwapAnnouncementState,
  nowMs: number = Date.now(),
): boolean {
  const createdAtMs = Date.parse(state.createdAtIso);
  if (!Number.isFinite(createdAtMs)) return true;
  return nowMs - createdAtMs >= FWA_BASE_SWAP_TTL_MS;
}

export async function expireFwaBaseSwapAnnouncementState(
  messageId: string,
): Promise<void> {
  await trackedMessageService.markMessageDeleted(messageId);
}

export async function sweepExpiredFwaBaseSwapAnnouncementStates(): Promise<number> {
  return trackedMessageService.processDueExpirations();
}

export async function handleFwaBaseSwapReaction(
  messageId: string,
  reactorUserId: string,
  message: {
    id: string;
    channelId: string;
    client: Client;
    edit: (payload: {
      content: string;
      allowedMentions: { users?: string[]; roles?: string[] };
    }) => Promise<unknown>;
  },
): Promise<boolean> {
  return trackedMessageService.handleFwaBaseSwapReaction({
    messageId,
    reactorUserId,
    message,
    render: renderFwaBaseSwapAnnouncement,
    resolveMessageForEdit: async ({
      channelId,
      messageId: targetMessageId,
    }) => {
      if (targetMessageId === message.id) return message;
      const channel = await message.client.channels
        .fetch(channelId)
        .catch(() => null);
      if (!channel || !channel.isTextBased() || !("messages" in channel)) {
        return null;
      }
      return (channel as any).messages.fetch(targetMessageId).catch(() => null);
    },
  });
}

async function recordFwaBaseSwapRepWorkActivity(params: {
  guildId: string;
  clanTag: string;
  discordUserId: string;
  sourceMessageId: string;
  syncMessageId?: string | null;
  warStartTime?: Date | null;
  opponentTag?: string | null;
  source?: "single" | "split";
  clanKind?: BaseSwapClanKind;
}): Promise<void> {
  try {
    const sourceTrackedMessage = await trackedMessageService
      .findLatestActiveFwaBaseSwapTrackedMessageForClan({
        guildId: params.guildId,
        clanTag: params.clanTag,
        syncMessageId: params.syncMessageId ?? null,
      })
      .catch(() => null);
    await repWorkActivityService.recordBasesChecked({
      guildId: params.guildId,
      discordUserId: params.discordUserId,
      clanTag: params.clanTag,
      syncMessageId: params.syncMessageId ?? null,
      sourceMessageId: params.sourceMessageId,
      sourceTrackedMessageId: sourceTrackedMessage?.id ?? null,
      warStartTime: params.warStartTime ?? null,
      opponentTag: params.opponentTag ?? null,
      eventAt: new Date(),
      metadata: {
        source: "fwa_base_swap",
        sourceVariant: params.source ?? "single",
        clanKind: params.clanKind ?? "FWA",
        sourceMessageId: params.sourceMessageId,
        sourceTrackedMessageId: sourceTrackedMessage?.id ?? null,
        syncMessageId: params.syncMessageId ?? null,
        warStartTimeIso: params.warStartTime?.toISOString() ?? null,
        opponentTag: params.opponentTag ?? null,
      },
    });
  } catch (err) {
    console.error(
      `[fwa base-swap] rep-work capture failed guild=${params.guildId} clan=${params.clanTag} user=${params.discordUserId} error=${formatError(
        err,
      )}`,
    );
  }
}

/** Purpose: publish confirmed base-swap entries (single or split) with tracked messages, pins, audit and DM copy lines. Returns false when nothing was posted. */
async function publishFwaBaseSwapAnnouncement(input: {
  interaction: ChatInputCommandInteraction | ButtonInteraction;
  guildId: string;
  reply: (content: string) => Promise<void>;
  clanKind: FwaBaseSwapClanKind;
  clanTag: string;
  clanName: string;
  entries: FwaBaseSwapAnnouncementEntry[];
  trackedConfig: Awaited<ReturnType<typeof getTrackedClanBaseSwapRoutingConfig>>;
  effectiveSwapReminder: boolean;
  commandText: string;
  baseSwapPhaseTimingLine: string | null;
  currentWarIdentity: BaseSwapRosterResolution["currentWarIdentity"];
  /** "publish" (CWL, already confirmed in the preview) posts both split parts directly instead of prompting again. */
  splitMode?: "prompt" | "publish";
}): Promise<boolean> {
  const {
    interaction,
    guildId,
    reply,
    clanKind,
    clanTag,
    clanName,
    entries,
    trackedConfig,
    effectiveSwapReminder,
    commandText,
    baseSwapPhaseTimingLine,
    currentWarIdentity,
    splitMode,
  } = input;
  const resolvedPublishChannel = await resolveFwaBaseSwapPublishChannel({
    client: interaction.client,
    guildId: guildId,
    clanDisplay: clanName,
    clanKind,
    mailChannelId: trackedConfig?.mailChannelId ?? null,
    invocationChannel: interaction.channel,
  });
  if ("error" in resolvedPublishChannel) {
    await reply(resolvedPublishChannel.error);
    return false;
  }
  const { channel: publishChannel, channelId: publishChannelId } =
    resolvedPublishChannel;

  const townhalls = collectBaseSwapTownhallLevels(entries);
  const layoutRows =
    townhalls.length > 0
      ? await prisma.fwaLayouts.findMany({
          where: {
            Type: FWA_BASE_SWAP_LAYOUT_TYPE,
            Townhall: { in: townhalls },
          },
          select: {
            Townhall: true,
            LayoutLink: true,
          },
        })
      : [];
  const layoutLinks = buildBaseSwapLayoutLinks(entries, layoutRows);
  const inlineEmojis = await resolveFwaBaseSwapInlineEmojis(
    interaction.client,
  );

  const createdAtIso = new Date().toISOString();
  const renderPlan = buildFwaBaseSwapRenderPlan({
    clanKind,
    entries,
    layoutLinks,
    clanRoleId:
      clanKind === "CWL" ? null : (trackedConfig?.clanRoleId ?? null),
    swapReminder: effectiveSwapReminder,
    phaseTimingLine: baseSwapPhaseTimingLine,
    alertEmoji: inlineEmojis.alertEmoji,
    fwaAlertEmoji: inlineEmojis.fwaAlertEmoji,
    layoutBulletEmoji: inlineEmojis.layoutBulletEmoji,
  });
  const mentionUserIds = buildFwaBaseSwapMentionUserIds(entries);
  const allowedMentions = { users: mentionUserIds };
  const unlinked = entries.filter((entry) => !entry.discordUserId);

  if (!renderPlan.fitsSingleMessage) {
    if (!renderPlan.splitContents) {
      await reply(
        "This base-swap announcement exceeds Discord message limits and could not be safely split into 2 posts. Reduce the selected positions and try again.",
      );
      return false;
    }

    const key = createTransientFwaKey();
    const syncIdentity = await trackedMessageService
      .resolveFwaBaseSwapSyncIdentityForClanWar({
        guildId: guildId,
        clanTag,
        battleDayStart:
          currentWarIdentity?.startTime ?? null,
        prepStartTime:
          currentWarIdentity?.prepStartTime ??
          null,
      })
      .catch(() => ({ syncMessageId: null, source: "none" as const }));
    const syncMessageId = syncIdentity.syncMessageId ?? null;
    fwaBaseSwapSplitPostPayloads.set(key, {
      userId: interaction.user.id,
      username: interaction.user.username,
      displayName: resolveFwaBaseSwapDisplayName(interaction),
      guildId: guildId,
      channelId: interaction.channelId,
      mailChannelId: publishChannelId,
      clanRoleId: trackedConfig?.clanRoleId ?? null,
      clanTag,
      clanName,
      clanKind,
      commandText,
      entries,
      layoutLinks,
      phaseTimingLine: baseSwapPhaseTimingLine,
      alertEmoji: inlineEmojis.alertEmoji,
      fwaAlertEmoji: inlineEmojis.fwaAlertEmoji,
      layoutBulletEmoji: inlineEmojis.layoutBulletEmoji,
      mentionUserIds,
      swapReminder: effectiveSwapReminder,
      createdAtIso,
      syncMessageId,
      warId: currentWarIdentity?.warId ?? null,
      warStartTime:
        currentWarIdentity?.startTime ?? null,
      opponentTag:
        currentWarIdentity?.opponentTag ?? null,
      splitContents: renderPlan.splitContents,
    });

    if (splitMode === "publish" && interaction.isButton()) {
      try {
        const result = await publishFwaBaseSwapSplitPayload({
          interaction,
          payload: fwaBaseSwapSplitPostPayloads.get(key)!,
          key,
        });
        if (!result.ok) {
          await reply(result.error);
          return false;
        }
        await reply(
          [
            `Posted split base swap announcements for **${clanName}** (#${clanTag}).`,
            ...result.urls,
          ].join("\n"),
        );
        return true;
      } finally {
        fwaBaseSwapSplitPostPayloads.delete(key);
      }
    }

    await interaction.editReply({
      content: [
        FWA_BASE_SWAP_SPLIT_PROMPT,
        "Click **Yes** to publish 2 linked posts, or **Cancel** to stop.",
        unlinked.length > 0
          ? `Unlinked positions: ${[
              ...new Set(
                unlinked.map(
                  (entry) => `#${entry.position} ${entry.playerName}`,
                ),
              ),
            ].join(", ")}`
          : "All listed players have linked Discord users.",
      ].join("\n"),
      components: buildFwaBaseSwapSplitPromptComponents(
        interaction.user.id,
        key,
      ),
    });
    return true;
  }

  const posted = await publishChannel.send({
    content: renderPlan.singleContent,
    allowedMentions,
  });
  await bestEffortPinFwaBaseSwapMessage({
    guildId: guildId,
    channelId: publishChannelId,
    message: posted,
    clanKind,
    clanTag,
    clanName,
    context: "single",
  });
  const reminderMessages: string[] = [posted.url];
  const expiresAt = new Date(Date.now() + FWA_BASE_SWAP_TTL_MS);
  const syncIdentity = await trackedMessageService
    .resolveFwaBaseSwapSyncIdentityForClanWar({
      guildId: guildId,
      clanTag,
      battleDayStart:
        currentWarIdentity?.startTime ?? null,
      prepStartTime:
        currentWarIdentity?.prepStartTime ??
        null,
    })
    .catch(() => null);
  const syncMessageId = syncIdentity?.syncMessageId ?? null;
  await trackedMessageService.createFwaBaseSwapTrackedMessages({
    guildId: guildId,
    clanTag,
    expiresAt,
    syncMessageId,
    messages: [
      {
        channelId: publishChannelId,
        messageId: posted.id,
        metadata: {
          clanName,
          createdByUserId: interaction.user.id,
          createdAtIso,
          syncMessageId,
          warId:
            currentWarIdentity?.warId ?? null,
          warStartTimeIso:
            currentWarIdentity?.startTime?.toISOString() ??
            null,
          opponentTag:
            currentWarIdentity?.opponentTag ??
            null,
          entries,
          layoutLinks,
          phaseTimingLine: baseSwapPhaseTimingLine,
          alertEmoji: inlineEmojis.alertEmoji,
          fwaAlertEmoji: inlineEmojis.fwaAlertEmoji,
          layoutBulletEmoji: inlineEmojis.layoutBulletEmoji,
          clanKind,
          clanRoleId:
            clanKind === "CWL" ? null : (trackedConfig?.clanRoleId ?? null),
          renderVariant: "single",
          swapReminder: effectiveSwapReminder,
        },
      },
    ],
  });

  await recordFwaBaseSwapRepWorkActivity({
    guildId: guildId,
    clanTag,
    discordUserId: interaction.user.id,
    sourceMessageId: posted.id,
    syncMessageId,
    warStartTime:
      currentWarIdentity?.startTime ?? null,
    opponentTag: null,
    source: "single",
    clanKind,
  });

  await posted.react(FWA_BASE_SWAP_ACK_EMOJI).catch((err: unknown) => {
    console.error(
      `[fwa base-swap] react failed guild=${guildId} channel=${publishChannelId} message=${posted.id} emoji=${FWA_BASE_SWAP_ACK_EMOJI} user=${interaction.user.id} error=${formatError(
        err,
      )}`,
    );
  });

  await logFwaBaseSwapPublication({
    client: interaction.client,
    guildId: guildId,
    sourceChannelId: publishChannelId,
    userId: interaction.user.id,
    username: interaction.user.username,
    displayName: resolveFwaBaseSwapDisplayName(interaction),
    clanKind,
    clanTag,
    clanName,
    commandText,
    messageUrls: reminderMessages,
  });

  await reply(
    [
      `Posted base swap announcement for **${clanName}** (#${clanTag}).`,
      unlinked.length > 0
        ? `Unlinked positions: ${[...new Set(unlinked.map((entry) => `#${entry.position} ${entry.playerName}`))].join(", ")}`
        : "All listed players have linked Discord users.",
      posted.url,
    ].join("\n"),
  );
  await deliverFwaBaseSwapDmMessages({
    clanKind,
    entries,
    guildId: guildId,
    channelId: publishChannelId,
    clanTag,
    userId: interaction.user.id,
    sendDm: async (content) => interaction.user.send({ content }),
    sendFailureNotice: async (content) =>
      interaction.followUp({ content, ephemeral: true }),
  });
  return true;
}

/** Purpose: handle CWL base-swap preview controls (select/remove/page/cancel/confirm) for the requester only. */
export async function handleFwaBaseSwapCwlPreviewInteraction(
  interaction: ButtonInteraction | StringSelectMenuInteraction,
): Promise<void> {
  const parsed = parseCwlPreviewCustomId(interaction.customId);
  if (!parsed) return;
  const noMentions = { parse: [] as never[] };
  if (interaction.user.id !== parsed.userId) {
    await interaction.reply({
      ephemeral: true,
      content: "Only the command requester can use this base-swap preview.",
    });
    return;
  }
  const session = getCwlPreviewSession(parsed.key);
  if (!session || session.userId !== interaction.user.id) {
    await interaction.update({
      content: "This base-swap preview expired. Please run `/fwa base-swap` again. Nothing was posted.",
      components: [],
      allowedMentions: noMentions,
    });
    return;
  }
  if (
    interaction.guildId !== session.guildId ||
    interaction.channelId !== session.channelId
  ) {
    await interaction.reply({
      ephemeral: true,
      content: "This base-swap preview belongs to a different channel.",
    });
    return;
  }
  if (session.status === "publishing") {
    await interaction.reply({
      ephemeral: true,
      content: "This base-swap is already being published.",
    });
    return;
  }
  // Controls are bound to the revision they were rendered for: an outdated click never acts on newer state.
  if (parsed.revision !== session.revision) {
    await interaction.reply({
      ephemeral: true,
      content: "This preview changed since that control was shown. Use the controls on the latest preview.",
    });
    return;
  }

  const refresh = async (): Promise<void> => {
    bumpCwlPreviewRevision(session);
    await interaction.update({
      content: renderCwlPreviewContent(session),
      components: buildCwlPreviewComponents(session),
      allowedMentions: noMentions,
    });
  };

  if (parsed.action === "cancel") {
    deleteCwlPreviewSession(session.key);
    await interaction.update({
      content: "Cancelled. Nothing was posted and nobody was pinged.",
      components: [],
      allowedMentions: noMentions,
    });
    return;
  }

  if (parsed.action === "epage" || parsed.action === "ppage") {
    const delta = parsed.arg === "next" ? 1 : -1;
    if (parsed.action === "epage") {
      session.entryPage = Math.max(0, session.entryPage + delta);
    } else {
      session.playerPage = Math.max(0, session.playerPage + delta);
    }
    await refresh();
    return;
  }

  if (parsed.action === "entry" && interaction.isStringSelectMenu()) {
    const entryId = String(interaction.values[0] ?? "");
    if (session.entries.some((entry) => entry.id === entryId)) {
      session.selectedEntryId = entryId;
      session.playerPage = 0;
      session.notice = null;
    }
    await refresh();
    return;
  }

  if (parsed.action === "player" && interaction.isStringSelectMenu()) {
    const selected = getSelectedCwlPreviewEntry(session);
    if (!selected) {
      session.notice = "Choose an entry first.";
    } else {
      const result = applyCwlPreviewCorrection(
        session,
        selected.id,
        String(interaction.values[0] ?? ""),
      );
      session.notice = result.ok ? null : result.error;
      if (result.ok) session.selectedEntryId = null;
    }
    await refresh();
    return;
  }

  if (parsed.action === "remove") {
    const selected = getSelectedCwlPreviewEntry(session);
    if (!selected) {
      session.notice = "Choose an entry to remove first.";
    } else {
      removeCwlPreviewEntry(session, selected.id);
      session.notice = null;
    }
    await refresh();
    return;
  }

  if (parsed.action !== "confirm" || !interaction.isButton()) return;

  // Claim the session synchronously so a repeated or concurrent confirmation cannot publish twice.
  session.status = "publishing";
  let published = false;
  try {
    await interaction.deferUpdate();
    const reviewNeeded = async (notice: string): Promise<void> => {
      session.notice = notice;
      session.selectedEntryId = null;
      // New revision before the session is editable again, so any queued older control is rejected.
      bumpCwlPreviewRevision(session);
      session.status = "editing";
      await interaction.editReply({
        content: renderCwlPreviewContent(session),
        components: buildCwlPreviewComponents(session),
        allowedMentions: noMentions,
      });
    };
    if (hasUnresolvedCwlPreviewEntries(session)) {
      await reviewNeeded("Every entry needs a player before sending. Nothing was posted.");
      return;
    }
    const permissionService = new CommandPermissionService();
    if (!(await permissionService.canUseCommand("fwa:base-swap", interaction))) {
      await reviewNeeded("You no longer have permission to use /fwa base-swap. Nothing was posted.");
      return;
    }
    const resolved = await resolveBaseSwapRosterForClan({
      clanRef: `cwl:${session.clanTag}`,
      guildId: session.guildId,
    });
    if (!resolved.ok) {
      await reviewNeeded(`${resolved.error} Nothing was posted.`);
      return;
    }
    const reconciled = reconcileCwlPreviewWithRoster(session, resolved.roster);
    if (reconciled.changed) {
      await reviewNeeded(
        `${reconciled.reasons.slice(0, 4).join(" ")} Review the updated entries and confirm again. Nothing was posted.`,
      );
      return;
    }
    if (session.entries.length === 0) {
      await reviewNeeded("No entries left to post.");
      return;
    }
    const trackedConfig = await getTrackedClanBaseSwapRoutingConfig(session.clanTag);
    const phaseTiming = resolved.roster.phaseTiming;
    const entries = toConfirmedAnnouncementEntries(session.entries);
    let lastReply = "";
    published = true;
    // Single and split delivery both run here, under this one-shot confirmation (no second legacy prompt).
    const posted = await publishFwaBaseSwapAnnouncement({
      interaction,
      guildId: session.guildId,
      reply: async (content) => {
        lastReply = content;
        await interaction.editReply({
          content: truncateDiscordContent(content),
          components: [],
          allowedMentions: noMentions,
        });
      },
      clanKind: "CWL",
      clanTag: session.clanTag,
      clanName: session.clanName,
      entries,
      trackedConfig,
      effectiveSwapReminder: session.swapReminder,
      commandText: session.commandText,
      baseSwapPhaseTimingLine: phaseTiming
        ? buildFwaBaseSwapPhaseTimingLine({
            warState: deriveWarState(phaseTiming.warState),
            prepEndMs: phaseTiming.prepEndMs,
            warEndMs: phaseTiming.warEndMs,
          })
        : null,
      currentWarIdentity: resolved.roster.currentWarIdentity,
      splitMode: "publish",
    });
    if (posted) {
      deleteCwlPreviewSession(session.key);
    } else {
      // Nothing was posted (for example the destination is unavailable): keep the edits for another attempt.
      published = false;
      await reviewNeeded(`${lastReply || "Could not publish."} Nothing was posted.`);
    }
  } catch (err) {
    console.error(
      `[fwa base-swap] cwl confirm failed guild=${session.guildId} clan=#${session.clanTag} user=${session.userId} published=${published} error=${formatError(err)}`,
    );
    if (published) {
      // Publication may be partial: never offer a second send from the same preview.
      deleteCwlPreviewSession(session.key);
      await interaction
        .editReply({
          content:
            "Publishing the base-swap hit an error and may be partial. Check the channel before running the command again.",
          components: [],
          allowedMentions: noMentions,
        })
        .catch(() => undefined);
      return;
    }
    // Nothing was posted. Session state (lineup/link refresh) may have changed since the requester last saw it,
    // so retry controls are only offered together with the complete current preview; otherwise invalidate.
    bumpCwlPreviewRevision(session);
    session.status = "editing";
    session.notice = session.notice
      ? `${session.notice} Could not finish confirming; nothing was posted.`
      : "Could not confirm the base-swap; nothing was posted. Review and confirm again.";
    const rendered = await interaction
      .editReply({
        content: renderCwlPreviewContent(session),
        components: buildCwlPreviewComponents(session),
        allowedMentions: noMentions,
      })
      .then(() => true)
      .catch(() => false);
    if (!rendered) deleteCwlPreviewSession(session.key);
  }
}

/** Purpose: publish both split posts from a stored payload (tracked messages, rep work, audit, DM copy lines). Throws on failure. */
async function publishFwaBaseSwapSplitPayload(input: {
  interaction: ButtonInteraction;
  payload: FwaBaseSwapSplitPostPayload;
  key: string;
}): Promise<{ ok: true; urls: [string, string] } | { ok: false; error: string }> {
  const { interaction, payload, key } = input;
  const resolvedPublishChannel = await resolveFwaBaseSwapPublishChannel({
    client: interaction.client,
    guildId: payload.guildId,
    clanDisplay: payload.clanName,
    clanKind: payload.clanKind ?? "FWA",
    mailChannelId: payload.mailChannelId,
    invocationChannel: interaction.channel,
  });
  if ("error" in resolvedPublishChannel) {
    return { ok: false, error: resolvedPublishChannel.error };
  }
  const { channel: publishChannel, channelId: publishChannelId } =
    resolvedPublishChannel;
  const syncMessageId = payload.syncMessageId ?? null;

  {
    const clanKind = payload.clanKind ?? "FWA";
    const postedA = await publishChannel.send({
      content: payload.splitContents[0],
      allowedMentions: { users: payload.mentionUserIds },
    });
    await bestEffortPinFwaBaseSwapMessage({
      guildId: payload.guildId,
      channelId: publishChannelId,
      message: postedA,
      clanKind,
      clanTag: payload.clanTag,
      clanName: payload.clanName,
      context: "split",
    });
    const postedB = await publishChannel.send({
      content: payload.splitContents[1],
      allowedMentions: { users: payload.mentionUserIds },
    });
    await bestEffortPinFwaBaseSwapMessage({
      guildId: payload.guildId,
      channelId: publishChannelId,
      message: postedB,
      clanKind,
      clanTag: payload.clanTag,
      clanName: payload.clanName,
      context: "split",
    });

    const expiresAt = new Date(Date.now() + FWA_BASE_SWAP_TTL_MS);
    await trackedMessageService.createFwaBaseSwapTrackedMessages({
      guildId: payload.guildId,
      clanTag: payload.clanTag,
      expiresAt,
      referenceId: `fwa-base-swap:${key}`,
      syncMessageId,
      messages: [
        {
          channelId: publishChannelId,
          messageId: postedA.id,
          metadata: {
            clanKind,
            clanName: payload.clanName,
            createdByUserId: payload.userId,
            createdAtIso: payload.createdAtIso,
            syncMessageId,
            warId: payload.warId ?? null,
            warStartTimeIso: payload.warStartTime?.toISOString() ?? null,
            opponentTag: payload.opponentTag ?? null,
            entries: payload.entries,
            layoutLinks: payload.layoutLinks,
            phaseTimingLine: payload.phaseTimingLine,
            alertEmoji: payload.alertEmoji,
            layoutBulletEmoji: payload.layoutBulletEmoji,
            clanRoleId: clanKind === "CWL" ? null : payload.clanRoleId,
            swapReminder: payload.swapReminder,
            renderVariant: "split_part_1",
          },
        },
        {
          channelId: publishChannelId,
          messageId: postedB.id,
          metadata: {
            clanKind,
            clanName: payload.clanName,
            createdByUserId: payload.userId,
            createdAtIso: payload.createdAtIso,
            syncMessageId,
            warId: payload.warId ?? null,
            warStartTimeIso: payload.warStartTime?.toISOString() ?? null,
            opponentTag: payload.opponentTag ?? null,
            entries: payload.entries,
            layoutLinks: payload.layoutLinks,
            phaseTimingLine: payload.phaseTimingLine,
            alertEmoji: payload.alertEmoji,
            layoutBulletEmoji: payload.layoutBulletEmoji,
            clanRoleId: clanKind === "CWL" ? null : payload.clanRoleId,
            swapReminder: payload.swapReminder,
            renderVariant: "split_part_2",
          },
        },
      ],
    });

    await recordFwaBaseSwapRepWorkActivity({
      guildId: payload.guildId,
      clanTag: payload.clanTag,
      discordUserId: payload.userId,
      sourceMessageId: postedA.id,
      syncMessageId,
      warStartTime: payload.warStartTime ?? null,
      opponentTag: payload.opponentTag ?? null,
      source: "split",
      clanKind,
    });

    await postedA.react(FWA_BASE_SWAP_ACK_EMOJI).catch((err: unknown) => {
      console.error(
        `[fwa base-swap] react failed guild=${payload.guildId} channel=${publishChannelId} message=${postedA.id} emoji=${FWA_BASE_SWAP_ACK_EMOJI} user=${payload.userId} error=${formatError(
          err,
        )}`,
      );
    });
    await postedB.react(FWA_BASE_SWAP_ACK_EMOJI).catch((err: unknown) => {
      console.error(
        `[fwa base-swap] react failed guild=${payload.guildId} channel=${publishChannelId} message=${postedB.id} emoji=${FWA_BASE_SWAP_ACK_EMOJI} user=${payload.userId} error=${formatError(
          err,
        )}`,
      );
    });

    const reminderMessages: string[] = [postedA.url, postedB.url];
    await logFwaBaseSwapPublication({
      client: interaction.client,
      guildId: payload.guildId,
      sourceChannelId: publishChannelId,
      userId: payload.userId,
      username: payload.username,
      displayName: payload.displayName ?? payload.username,
      clanKind,
      clanTag: payload.clanTag,
      clanName: payload.clanName,
      commandText: payload.commandText,
      messageUrls: reminderMessages,
    });

    await deliverFwaBaseSwapDmMessages({
      clanKind,
      entries: payload.entries,
      guildId: payload.guildId,
      channelId: publishChannelId,
      clanTag: payload.clanTag,
      userId: payload.userId,
      sendDm: async (content) => interaction.user.send({ content }),
      sendFailureNotice: async (content) =>
        interaction.followUp({ content, ephemeral: true }),
    });

    return { ok: true, urls: [postedA.url, postedB.url] };
  }
}

export async function handleFwaBaseSwapSplitPostButton(
  interaction: ButtonInteraction,
): Promise<void> {
  const parsed = parseFwaBaseSwapSplitPostCustomId(interaction.customId);
  if (!parsed) return;
  if (interaction.user.id !== parsed.userId) {
    await interaction.reply({
      ephemeral: true,
      content: "Only the command requester can use this button.",
    });
    return;
  }

  const payload = fwaBaseSwapSplitPostPayloads.get(parsed.key);
  if (!payload) {
    await interaction.reply({
      ephemeral: true,
      content:
        "This base-swap split prompt expired. Please run `/fwa base-swap` again.",
    });
    return;
  }

  if (parsed.action === "cancel") {
    fwaBaseSwapSplitPostPayloads.delete(parsed.key);
    await interaction.update({
      content: "Cancelled. No split base-swap posts were published.",
      components: [],
    });
    return;
  }

  if (interaction.guildId !== payload.guildId) {
    await interaction.reply({
      ephemeral: true,
      content: "Could not post split base-swap messages in this channel.",
    });
    return;
  }

  let result: Awaited<ReturnType<typeof publishFwaBaseSwapSplitPayload>>;
  try {
    result = await publishFwaBaseSwapSplitPayload({
      interaction,
      payload,
      key: parsed.key,
    });
  } catch (err) {
    console.error(
      `[fwa base-swap] split publish failed guild=${payload.guildId} channel=${payload.mailChannelId} clan=#${payload.clanTag} user=${payload.userId} error=${formatError(
        err,
      )}`,
    );
    await interaction.reply({
      ephemeral: true,
      content:
        "Failed to publish split base-swap posts. Please try `/fwa base-swap` again.",
    });
    return;
  }
  if (!result.ok) {
    await interaction.reply({ ephemeral: true, content: result.error });
    return;
  }
  fwaBaseSwapSplitPostPayloads.delete(parsed.key);
  await interaction.update({
    content: [
      `Posted split base swap announcements for **${payload.clanName}** (#${payload.clanTag}).`,
      ...result.urls,
    ]
      .filter((line) => Boolean(String(line ?? "").trim()))
      .join("\n"),
    components: [],
  });
}

function parseBaseSwapPositionList(input: string | null | undefined): {
  positions: number[];
  invalidTokens: string[];
  duplicatePositions: number[];
} {
  if (!input) {
    return {
      positions: [],
      invalidTokens: [],
      duplicatePositions: [],
    };
  }

  const seen = new Set<number>();
  const positions: number[] = [];
  const invalidTokens: string[] = [];
  const duplicatePositions: number[] = [];
  for (const part of String(input)
    .split(/[\s,]+/)
    .map((value) => value.trim())
    .filter(Boolean)) {
    if (!/^\d+$/.test(part)) {
      invalidTokens.push(part);
      continue;
    }
    const parsed = Number.parseInt(part, 10);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      invalidTokens.push(part);
      continue;
    }
    if (seen.has(parsed)) {
      duplicatePositions.push(parsed);
      continue;
    }
    seen.add(parsed);
    positions.push(parsed);
  }
  return {
    positions,
    invalidTokens,
    duplicatePositions,
  };
}

type ParsedFwaBaseSwapBaseErrorGroup = {
  positions: number[];
  note: string | null;
};

/** Purpose: parse comma-delimited base-error groups into leading positions plus an optional note. */
function parseFwaBaseSwapBaseErrorGroups(input: string | null | undefined):
  | {
      ok: true;
      groups: ParsedFwaBaseSwapBaseErrorGroup[];
    }
  | {
      ok: false;
      error: string;
    } {
  if (!input) {
    return { ok: true, groups: [] };
  }

  const groups: ParsedFwaBaseSwapBaseErrorGroup[] = [];
  for (const rawGroup of String(input).split(",")) {
    const group = rawGroup.trim();
    if (!group) continue;

    const tokens = group
      .split(/\s+/)
      .map((value) => value.trim())
      .filter(Boolean);
    const positions: number[] = [];
    const noteTokens: string[] = [];
    let noteStarted = false;

    for (const token of tokens) {
      const parsed = Number(token);
      const isPositiveInteger =
        /^\d+$/.test(token) && Number.isFinite(parsed) && parsed > 0;
      if (!noteStarted && isPositiveInteger) {
        positions.push(parsed);
        continue;
      }

      if (!noteStarted && Number.isFinite(parsed)) {
        return {
          ok: false,
          error: `Invalid \`base-errors\` position token \`${token}\` in \`${group}\`: use unsigned positive roster positions before any explanation text.`,
        };
      }

      noteStarted = true;
      noteTokens.push(token);
    }

    if (positions.length === 0) {
      return {
        ok: false,
        error: `Invalid \`base-errors\` group \`${group}\`: each group must begin with one or more positive roster positions.`,
      };
    }

    const note =
      noteTokens.length > 0
        ? noteTokens.join(" ").replace(/\s+/g, " ").trim()
        : null;
    if (note && note.length > 160) {
      return {
        ok: false,
        error: `Base-error explanation for \`${group}\` is too long. Keep each note to 160 characters or fewer.`,
      };
    }

    groups.push({
      positions,
      note,
    });
  }

  const duplicatePositions: number[] = [];
  const seenPositions = new Set<number>();
  for (const group of groups) {
    for (const position of group.positions) {
      if (seenPositions.has(position)) {
        duplicatePositions.push(position);
        continue;
      }
      seenPositions.add(position);
    }
  }
  if (duplicatePositions.length > 0) {
    return {
      ok: false,
      error: `Duplicate positions in \`base-errors\`: ${formatBaseSwapPositionList([...new Set(duplicatePositions)])}.`,
    };
  }

  return { ok: true, groups };
}

function formatBaseSwapPositionList(values: readonly number[]): string {
  return values.map((value) => `#${value}`).join(", ");
}

function formatBaseSwapPositionSelectionLabels(
  labels: readonly FwaBaseSwapPositionSelectionLabel[],
): string {
  return labels.map((label) => `\`${label}\``).join(" and ");
}

function buildBaseSwapPositionSelectionErrorMessage(input: {
  label: FwaBaseSwapPositionSelectionLabel;
  result: ReturnType<typeof parseBaseSwapPositionList>;
}): string | null {
  if (input.result.invalidTokens.length > 0) {
    const hasTextTokens = input.result.invalidTokens.some(
      (token) => !/^\d+$/.test(token),
    );
    if (input.label === "base-errors") {
      return [
        `Invalid positions in \`${input.label}\`: ${input.result.invalidTokens.join(", ")}.`,
        "Use comma-separated or space-separated positive roster positions like `1, 4, 7`.",
      ].join(" ");
    }
    if (!hasTextTokens) {
      return [
        `Invalid positions in \`${input.label}\`: ${input.result.invalidTokens.join(", ")}.`,
        "Use comma-separated or space-separated positive roster positions like `1, 4, 7`.",
      ].join(" ");
    }
    return [
      `Explanations are supported only in \`base-errors\`; \`${input.label}\` accepts positions only.`,
      "Use comma-separated or space-separated positive roster positions like `1, 4, 7`.",
    ].join(" ");
  }
  if (input.result.duplicatePositions.length > 0) {
    return `Duplicate positions in \`${input.label}\`: ${formatBaseSwapPositionList(input.result.duplicatePositions)}.`;
  }
  return null;
}

function findFwaBaseSwapExclusiveOverlap(input: {
  fwaSelection: ParsedFwaBaseSwapPositionSelection | null;
  otherSelections: readonly ParsedFwaBaseSwapPositionSelection[];
}): {
  labels: [
    FwaBaseSwapPositionSelectionLabel,
    FwaBaseSwapPositionSelectionLabel,
  ];
  positions: number[];
} | null {
  if (!input.fwaSelection) return null;
  const fwaPositions = new Set(input.fwaSelection.positions);
  for (const selection of input.otherSelections) {
    const overlap = selection.positions.filter((position) =>
      fwaPositions.has(position),
    );
    if (overlap.length === 0) continue;
    return {
      labels: [selection.label, input.fwaSelection.label],
      positions: [...new Set(overlap)],
    };
  }
  return null;
}

function parseFwaBaseSwapPositionSelections(input: {
  selections: readonly FwaBaseSwapPositionSelectionInput[];
}):
  | { ok: true; selections: ParsedFwaBaseSwapPositionSelection[] }
  | { ok: false; error: string } {
  const parsedSelections = input.selections.map((selection) => {
    if (selection.section === "base_errors") {
      const result = parseFwaBaseSwapBaseErrorGroups(selection.raw);
      if (!result.ok) {
        return {
          label: selection.label,
          section: selection.section,
          positions: [],
          error: result.error,
        };
      }

      const positions = result.groups.flatMap((group) => group.positions);
      const baseErrorNotes = result.groups.flatMap((group) =>
        group.note
          ? group.positions.map((position) => ({
              position,
              note: group.note as string,
            }))
          : [],
      );

      return {
        label: selection.label,
        section: selection.section,
        positions,
        baseErrorNotes: baseErrorNotes.length > 0 ? baseErrorNotes : undefined,
      };
    }

    const result = parseBaseSwapPositionList(selection.raw);
    return {
      label: selection.label,
      section: selection.section,
      positions: result.positions,
      invalidTokens: result.invalidTokens,
      duplicatePositions: result.duplicatePositions,
    };
  });

  for (const parsed of parsedSelections) {
    if ("error" in parsed) {
      return {
        ok: false,
        error: String(parsed.error ?? "Invalid base-swap positions."),
      };
    }
    if (parsed.section === "base_errors") {
      continue;
    }
    const numericParsed = parsed as {
      label: FwaBaseSwapPositionSelectionLabel;
      positions: number[];
      invalidTokens: string[];
      duplicatePositions: number[];
    };
    const error = buildBaseSwapPositionSelectionErrorMessage({
      label: numericParsed.label,
      result: {
        positions: numericParsed.positions,
        invalidTokens: numericParsed.invalidTokens,
        duplicatePositions: numericParsed.duplicatePositions,
      },
    });
    if (error) {
      return { ok: false, error };
    }
  }

  const allPositions = parsedSelections.flatMap(
    (selection) => selection.positions,
  );
  if (allPositions.length === 0) {
    return {
      ok: false,
      error:
        "Provide at least one position in `war-bases`, `base-errors`, or `fwa-bases`.",
    };
  }

  const fwaSelection = parsedSelections.find(
    (selection) => selection.section === "fwa_bases",
  );
  const overlap = findFwaBaseSwapExclusiveOverlap({
    fwaSelection: fwaSelection ?? null,
    otherSelections: parsedSelections.filter(
      (selection) => selection.section !== "fwa_bases",
    ),
  });
  if (overlap) {
    return {
      ok: false,
      error: `Positions cannot appear in both ${formatBaseSwapPositionSelectionLabels(overlap.labels)}: ${formatBaseSwapPositionList(overlap.positions)}.`,
    };
  }

  return {
    ok: true,
    selections: parsedSelections.map((selection) => ({
      label: selection.label,
      section: selection.section,
      positions: selection.positions,
      ...("baseErrorNotes" in selection && selection.baseErrorNotes
        ? { baseErrorNotes: selection.baseErrorNotes }
        : {}),
    })),
  };
}

function buildBaseSwapAnnouncementEntries(input: {
  clanKind: FwaBaseSwapClanKind;
  clanTag: string;
  roster: readonly FwaBaseSwapRosterMember[];
  selections: readonly ParsedFwaBaseSwapPositionSelection[];
  /**
   * CWL preview only: keep requested positions the lineup cannot resolve (missing or conflicting map position)
   * as unresolved entries for the leader to correct, as long as they are inside this legitimate lineup size.
   */
  cwlUnresolved?: { lineupSize: number };
}):
  | {
      ok: true;
      entries: FwaBaseSwapAnnouncementEntry[];
      unresolvedIndices?: number[];
    }
  | { ok: false; error: string } {
  const memberByPosition = new Map(
    input.roster.map((member) => [member.position, member]),
  );
  const requestedPositions = input.selections.flatMap(
    (selection) => selection.positions,
  );
  if (input.clanKind === "CWL") {
    const highestPosition = Math.max(
      input.roster.reduce((max, member) => Math.max(max, member.position), 0),
      input.cwlUnresolved?.lineupSize ?? 0,
    );
    const outOfRangePositions = [
      ...new Set(
        requestedPositions.filter(
          (position) => position < 1 || position > highestPosition,
        ),
      ),
    ];
    if (outOfRangePositions.length > 0) {
      return {
        ok: false,
        error: [
          `Invalid positions in the current active CWL lineup for #${input.clanTag}: ${formatBaseSwapPositionList(outOfRangePositions)}.`,
          `Valid range is #1-#${highestPosition}.`,
        ].join(" "),
      };
    }
  }
  const missingPositions = requestedPositions.filter(
    (position) => !memberByPosition.has(position),
  );
  const allowUnresolved = input.clanKind === "CWL" && Boolean(input.cwlUnresolved);
  if (missingPositions.length > 0 && !allowUnresolved) {
    return {
      ok: false,
      error:
        input.clanKind === "CWL"
          ? `These positions were not found in the current active CWL lineup for #${input.clanTag}: ${formatBaseSwapPositionList([...new Set(missingPositions)])}.`
          : `These positions were not found in the current war roster for #${input.clanTag}: ${formatBaseSwapPositionList([...new Set(missingPositions)])}`,
    };
  }

  const entries: FwaBaseSwapAnnouncementEntry[] = [];
  const unresolvedIndices: number[] = [];
  for (const selection of input.selections) {
    const baseErrorNoteByPosition = new Map(
      (selection.baseErrorNotes ?? []).map((entry) => [
        entry.position,
        entry.note,
      ]),
    );
    for (const position of selection.positions) {
      const member = memberByPosition.get(position);
      if (!member && !allowUnresolved) continue;
      if (!member) unresolvedIndices.push(entries.length);
      entries.push({
        position,
        playerTag: member?.playerTag ?? "",
        playerName: member?.playerName ?? "Unresolved",
        discordUserId: member?.discordUserId ?? null,
        townhallLevel: member?.townhallLevel ?? null,
        section: selection.section,
        acknowledged: false,
        baseErrorNote:
          selection.section === "base_errors"
            ? (baseErrorNoteByPosition.get(position) ?? null)
            : null,
      });
    }
  }

  return {
    ok: true,
    entries,
    ...(allowUnresolved ? { unresolvedIndices } : {}),
  };
}

function buildFwaBaseSwapAnnouncementEntries(input: {
  clanTag: string;
  roster: readonly FwaBaseSwapRosterMember[];
  selections: readonly ParsedFwaBaseSwapPositionSelection[];
}):
  | { ok: true; entries: FwaBaseSwapAnnouncementEntry[] }
  | { ok: false; error: string } {
  return buildBaseSwapAnnouncementEntries({
    clanKind: "FWA",
    clanTag: input.clanTag,
    roster: input.roster,
    selections: input.selections,
  });
}

function toPositiveIntegerOrNull(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  const parsed = Math.trunc(value);
  return parsed > 0 ? parsed : null;
}

function getBaseSwapTownhallLevel(member: unknown): number | null {
  if (!member || typeof member !== "object") return null;
  const record = member as Record<string, unknown>;
  const rawTownhall = record.townhallLevel ?? record.townHallLevel;
  return toPositiveIntegerOrNull(rawTownhall);
}

function collectBaseSwapTownhallLevels(
  entries: readonly FwaBaseSwapAnnouncementEntry[],
  sections: readonly FwaBaseSwapSection[] = ["war_bases", "base_errors"],
): number[] {
  const sectionSet = new Set(sections);
  return [
    ...new Set(
      entries
        .filter((entry) => sectionSet.has(entry.section))
        .map((entry) => entry.townhallLevel),
    ),
  ]
    .filter(
      (townhall): townhall is number =>
        typeof townhall === "number" &&
        Number.isInteger(townhall) &&
        townhall > 0,
    )
    .sort((a, b) => b - a);
}

function resolveRenderableBaseSwapLayoutLinks(
  entries: readonly FwaBaseSwapAnnouncementEntry[],
  layoutLinks: readonly FwaBaseSwapLayoutLink[] | undefined,
): FwaBaseSwapLayoutLink[] {
  if (!Array.isArray(layoutLinks) || layoutLinks.length === 0) return [];
  const townhalls = collectBaseSwapTownhallLevels(entries);
  if (townhalls.length === 0) return [];

  const linkByTownhall = new Map<number, string>();
  for (const row of layoutLinks) {
    if (!row || typeof row !== "object") continue;
    const townhall = toPositiveIntegerOrNull(row.townhall);
    const layoutLink = String(row.layoutLink ?? "").trim();
    if (townhall === null || !layoutLink || linkByTownhall.has(townhall))
      continue;
    linkByTownhall.set(townhall, layoutLink);
  }

  return townhalls.flatMap((townhall) => {
    const layoutLink = linkByTownhall.get(townhall);
    if (!layoutLink) return [];
    return [{ townhall, layoutLink }];
  });
}

function buildBaseSwapLayoutLinks(
  entries: readonly FwaBaseSwapAnnouncementEntry[],
  rows: ReadonlyArray<{ Townhall: number; LayoutLink: string }>,
): FwaBaseSwapLayoutLink[] {
  if (rows.length === 0) return [];
  const rowLinks: FwaBaseSwapLayoutLink[] = rows.map((row) => ({
    townhall: row.Townhall,
    layoutLink: row.LayoutLink,
  }));
  return resolveRenderableBaseSwapLayoutLinks(entries, rowLinks);
}

function renderBaseSwapLine(entry: FwaBaseSwapAnnouncementEntry): string {
  const mention = entry.discordUserId
    ? `<@${entry.discordUserId}>`
    : "*(unlinked)*";
  const mark = entry.acknowledged ? "✅" : ":x:";
  const note =
    entry.section === "base_errors"
      ? String(entry.baseErrorNote ?? "").trim()
      : "";
  return note
    ? `#${entry.position} - ${mention} - ${entry.playerName} - ${mark} — ${note}`
    : `#${entry.position} - ${mention} - ${entry.playerName} - ${mark}`;
}

function getFwaBaseSwapEntriesBySection(
  entries: readonly FwaBaseSwapAnnouncementEntry[],
  section: FwaBaseSwapSection,
): FwaBaseSwapAnnouncementEntry[] {
  return entries.filter((entry) => entry.section === section);
}

/** Purpose: derive the live FWA war-base progress line from unique FWA-base positions. */
function buildFwaBaseSwapWarBaseProgressLine(input: {
  clanKind: FwaBaseSwapClanKind;
  entries: readonly FwaBaseSwapAnnouncementEntry[];
}): string | null {
  if (input.clanKind === "CWL") return null;

  const acknowledgedByPosition = new Map<number, boolean>();
  for (const entry of input.entries) {
    if (entry.section !== "fwa_bases") continue;
    const position = Number(entry.position);
    if (!Number.isInteger(position) || position < 1 || position > 50) continue;
    acknowledgedByPosition.set(
      position,
      Boolean(acknowledgedByPosition.get(position)) || entry.acknowledged,
    );
  }
  if (acknowledgedByPosition.size === 0) return null;

  const totalFwaBaseEntries = acknowledgedByPosition.size;
  const acknowledgedFwaBaseEntries = [
    ...acknowledgedByPosition.values(),
  ].filter(Boolean).length;
  const warBaseCount = 50 - totalFwaBaseEntries + acknowledgedFwaBaseEntries;
  return `## ${warBaseCount} / 50 war bases`;
}

function buildFwaBaseSwapAnnouncementSectionLines(input: {
  lines: string[];
  entries: readonly FwaBaseSwapAnnouncementEntry[];
  section: FwaBaseSwapSection;
  headingLine: string;
  noteLine?: string | null;
  noteLines?: readonly string[] | null;
  separatorBefore?: boolean;
}): void {
  const sectionLines = getFwaBaseSwapEntriesBySection(
    input.entries,
    input.section,
  ).map(renderBaseSwapLine);
  if (sectionLines.length === 0) return;
  if (input.separatorBefore && input.lines.length > 0) {
    input.lines.push("", FWA_BASE_SWAP_SECTION_SEPARATOR, "");
  }
  input.lines.push(input.headingLine, "", ...sectionLines);
  if (input.noteLines && input.noteLines.length > 0) {
    input.lines.push("", ...input.noteLines);
  } else if (input.noteLine) {
    input.lines.push("", input.noteLine);
  }
}

/** Purpose: normalize one in-game ping token from a base-swap entry using the existing player-name source. */
function buildFwaBaseSwapInGamePingToken(
  entry: FwaBaseSwapAnnouncementEntry,
): string | null {
  const normalizedPlayerName = String(entry.playerName ?? "")
    .replace(/\s+/g, " ")
    .trim();
  if (!normalizedPlayerName) return null;
  return normalizedPlayerName.startsWith("@")
    ? normalizedPlayerName
    : `@${normalizedPlayerName}`;
}

/** Purpose: pack ping tokens into single-line copy blocks under deterministic ping-count and character limits. */
function batchFwaBaseSwapPingLines(
  prefix: string,
  pingTokens: readonly string[],
): string[] {
  const normalizedPrefix = String(prefix).replace(/\s+/g, " ").trim();
  if (!normalizedPrefix) return [];
  const lines: string[] = [];
  let currentTokens: string[] = [];

  const flushCurrent = () => {
    if (currentTokens.length === 0) return;
    lines.push(`${normalizedPrefix} ${currentTokens.join(" ")}`);
    currentTokens = [];
  };

  for (const rawToken of pingTokens) {
    const token = String(rawToken).replace(/\s+/g, " ").trim();
    if (!token) continue;
    const singleTokenLine = `${normalizedPrefix} ${token}`;
    if (singleTokenLine.length > FWA_BASE_SWAP_DM_MAX_LINE_CHARS) continue;

    if (currentTokens.length === 0) {
      currentTokens.push(token);
      continue;
    }

    const candidateTokens = [...currentTokens, token];
    const candidateLine = `${normalizedPrefix} ${candidateTokens.join(" ")}`;
    const exceedsPingLimit =
      candidateTokens.length > FWA_BASE_SWAP_DM_MAX_PINGS_PER_LINE;
    const exceedsCharLimit =
      candidateLine.length > FWA_BASE_SWAP_DM_MAX_LINE_CHARS;
    if (exceedsPingLimit || exceedsCharLimit) {
      flushCurrent();
      currentTokens.push(token);
      continue;
    }

    currentTokens.push(token);
  }

  flushCurrent();
  return lines;
}

function resolveFwaBaseSwapAnnouncementHeading(
  clanKind: FwaBaseSwapClanKind,
  emoji: string,
): string {
  return (
    clanKind === "CWL"
      ? CWL_BASE_SWAP_ANNOUNCEMENT_HEADING
      : FWA_BASE_SWAP_FWA_ANNOUNCEMENT_HEADING
  )
    .split("{emoji}")
    .join(emoji);
}

function resolveFwaBaseSwapAnnouncementNote(
  clanKind: FwaBaseSwapClanKind,
): string {
  return clanKind === "CWL"
    ? CWL_BASE_SWAP_ANNOUNCEMENT_NOTE
    : FWA_BASE_SWAP_FWA_ANNOUNCEMENT_NOTE;
}

function resolveFwaBaseSwapFwaDmPrefix(clanKind: FwaBaseSwapClanKind): string {
  return clanKind === "CWL"
    ? CWL_BASE_SWAP_DM_FWA_PREFIX
    : FWA_BASE_SWAP_DM_FWA_PREFIX;
}

function resolveFwaBaseSwapFwaDmLabel(clanKind: FwaBaseSwapClanKind): string {
  return clanKind === "CWL"
    ? CWL_BASE_SWAP_DM_FWA_LABEL
    : FWA_BASE_SWAP_DM_FWA_LABEL;
}

function resolveFwaBaseSwapBaseErrorDmLabel(
  clanKind: FwaBaseSwapClanKind,
): string {
  return clanKind === "CWL"
    ? CWL_BASE_SWAP_DM_BASE_ERROR_LABEL
    : FWA_BASE_SWAP_DM_BASE_ERROR_LABEL;
}

function resolveFwaBaseSwapBaseErrorPrefix(
  clanKind: FwaBaseSwapClanKind,
  townhall: number,
): string {
  return clanKind === "CWL"
    ? `TH${townhall} update CWL layout: !th${townhall}`
    : `TH${townhall} update FWA layout: !th${townhall}`;
}

/** Purpose: build copy/paste lines for one base-swap section from finalized announcement ordering. */
function buildFwaBaseSwapSectionDmLines(
  entries: readonly FwaBaseSwapAnnouncementEntry[],
  section: FwaBaseSwapSection,
  prefix: string,
): string[] {
  const pingTokens = getFwaBaseSwapEntriesBySection(entries, section).flatMap(
    (entry) => {
      const token = buildFwaBaseSwapInGamePingToken(entry);
      return token ? [token] : [];
    },
  );
  return batchFwaBaseSwapPingLines(prefix, pingTokens);
}

/** Purpose: build ACTIVE WAR BASE copy/paste lines from finalized base-swap announcement ordering. */
function buildFwaBaseSwapActiveWarDmLines(
  entries: readonly FwaBaseSwapAnnouncementEntry[],
): string[] {
  return buildFwaBaseSwapSectionDmLines(
    entries,
    "war_bases",
    FWA_BASE_SWAP_DM_ACTIVE_PREFIX,
  );
}

/** Purpose: build ACTIVE FWA/CWL lineup copy/paste lines from finalized base-swap announcement ordering. */
function buildFwaBaseSwapFwaBaseDmLines(
  entries: readonly FwaBaseSwapAnnouncementEntry[],
  clanKind: FwaBaseSwapClanKind = "FWA",
): string[] {
  return buildFwaBaseSwapSectionDmLines(
    entries,
    "fwa_bases",
    resolveFwaBaseSwapFwaDmPrefix(clanKind),
  );
}

/** Purpose: build TH-grouped base-error copy/paste lines while preserving original member order within each TH group. */
function buildFwaBaseSwapBaseErrorDmLines(
  entries: readonly FwaBaseSwapAnnouncementEntry[],
  clanKind: FwaBaseSwapClanKind = "FWA",
): string[] {
  const orderedTownhalls: number[] = [];
  const tokensByTownhall = new Map<number, string[]>();
  for (const entry of entries) {
    if (entry.section !== "base_errors") continue;
    const townhall =
      typeof entry.townhallLevel === "number" &&
      Number.isFinite(entry.townhallLevel) &&
      entry.townhallLevel > 0
        ? Math.trunc(entry.townhallLevel)
        : null;
    if (townhall === null) continue;
    const token = buildFwaBaseSwapInGamePingToken(entry);
    if (!token) continue;
    if (!tokensByTownhall.has(townhall)) {
      tokensByTownhall.set(townhall, []);
      orderedTownhalls.push(townhall);
    }
    tokensByTownhall.get(townhall)!.push(token);
  }

  const lines: string[] = [];
  for (const townhall of orderedTownhalls) {
    const thTokens = tokensByTownhall.get(townhall) ?? [];
    if (thTokens.length === 0) continue;
    const prefix = resolveFwaBaseSwapBaseErrorPrefix(clanKind, townhall);
    lines.push(...batchFwaBaseSwapPingLines(prefix, thTokens));
  }
  return lines;
}

/** Purpose: present each generated copy line as an individually copyable inline-code block in DMs. */
function wrapFwaBaseSwapDmCopyLine(line: string): string {
  return `\`${line}\``;
}

/** Purpose: compose the final DM body with optional sections and separator while preserving raw line constraints. */
function buildFwaBaseSwapDmContent(
  entries: readonly FwaBaseSwapAnnouncementEntry[],
  clanKind: FwaBaseSwapClanKind = "FWA",
): string | null {
  const activeWarLines = buildFwaBaseSwapActiveWarDmLines(entries);
  const fwaBaseLines = buildFwaBaseSwapFwaBaseDmLines(entries, clanKind);
  const baseErrorLines = buildFwaBaseSwapBaseErrorDmLines(entries, clanKind);
  const lines: string[] = [];

  if (activeWarLines.length > 0) {
    lines.push(FWA_BASE_SWAP_DM_ACTIVE_LABEL);
    lines.push(...activeWarLines.map(wrapFwaBaseSwapDmCopyLine));
  }
  if (
    activeWarLines.length > 0 &&
    (fwaBaseLines.length > 0 || baseErrorLines.length > 0)
  ) {
    lines.push("", FWA_BASE_SWAP_DM_SECTION_SEPARATOR, "");
  }
  if (fwaBaseLines.length > 0) {
    lines.push(resolveFwaBaseSwapFwaDmLabel(clanKind));
    lines.push(...fwaBaseLines.map(wrapFwaBaseSwapDmCopyLine));
  }
  if (fwaBaseLines.length > 0 && baseErrorLines.length > 0) {
    lines.push("", FWA_BASE_SWAP_DM_SECTION_SEPARATOR, "");
  }
  if (baseErrorLines.length > 0) {
    lines.push(resolveFwaBaseSwapBaseErrorDmLabel(clanKind));
    lines.push(...baseErrorLines.map(wrapFwaBaseSwapDmCopyLine));
  }

  if (lines.length === 0) return null;
  return lines.join("\n");
}

/** Purpose: attempt post-send DM delivery and preserve command success by downgrading DM transport failures to an ephemeral notice. */
async function deliverFwaBaseSwapDmMessages(input: {
  clanKind?: FwaBaseSwapClanKind;
  entries: readonly FwaBaseSwapAnnouncementEntry[];
  guildId: string | null;
  channelId: string | null;
  clanTag: string;
  userId: string;
  sendDm: (content: string) => Promise<unknown>;
  sendFailureNotice: (content: string) => Promise<unknown>;
}): Promise<"sent" | "skipped_empty" | "failed_notified" | "failed_unnoticed"> {
  const dmContent = buildFwaBaseSwapDmContent(
    input.entries,
    input.clanKind ?? "FWA",
  );
  if (!dmContent) {
    console.info(
      `[fwa base-swap] dm status=skipped_empty guild=${input.guildId ?? "dm"} channel=${input.channelId ?? "dm"} clan=#${input.clanTag} user=${input.userId}`,
    );
    return "skipped_empty";
  }

  try {
    await input.sendDm(dmContent);
    console.info(
      `[fwa base-swap] dm status=sent guild=${input.guildId ?? "dm"} channel=${input.channelId ?? "dm"} clan=#${input.clanTag} user=${input.userId}`,
    );
    return "sent";
  } catch (err) {
    console.error(
      `[fwa base-swap] dm status=failed guild=${input.guildId ?? "dm"} channel=${input.channelId ?? "dm"} clan=#${input.clanTag} user=${input.userId} error=${formatError(
        err,
      )}`,
    );
  }

  try {
    await input.sendFailureNotice(FWA_BASE_SWAP_DM_FAILURE_NOTICE);
    return "failed_notified";
  } catch (noticeErr) {
    console.error(
      `[fwa base-swap] dm status=failed_notice guild=${input.guildId ?? "dm"} channel=${input.channelId ?? "dm"} clan=#${input.clanTag} user=${input.userId} error=${formatError(
        noticeErr,
      )}`,
    );
    return "failed_unnoticed";
  }
}

async function resolveFwaBaseSwapDirectAuditLogChannel(input: {
  client: Client;
  guildId: string | null;
  clanTag: string;
  clanName: string;
  routingMode: FwaBaseSwapAuditLogMode;
  destinationChannelId: string | null;
  providedChannel?: FwaBaseSwapAuditLogChannelLike | null;
}): Promise<FwaBaseSwapAuditLogDestination | null> {
  const destinationChannelId = String(input.destinationChannelId ?? "").trim();
  const channel = input.providedChannel ?? null;
  if (!channel && !destinationChannelId) {
    logFwaBaseSwapAuditRoutingIssue({
      guildId: input.guildId,
      clanTag: input.clanTag,
      routingMode: input.routingMode,
      destinationChannelId: null,
      reason: "missing",
    });
    return null;
  }

  let fetchedChannel: FwaBaseSwapAuditLogChannelLike | null = channel;
  if (!fetchedChannel) {
    try {
      fetchedChannel = (await input.client.channels.fetch(
        destinationChannelId,
      )) as FwaBaseSwapAuditLogChannelLike | null;
    } catch (error) {
      const code = (error as { code?: number } | null | undefined)?.code;
      logFwaBaseSwapAuditRoutingIssue({
        guildId: input.guildId,
        clanTag: input.clanTag,
        routingMode: input.routingMode,
        destinationChannelId,
        reason: code === 10003 ? "missing" : "fetch_failed",
      });
      return null;
    }
  }

  if (!fetchedChannel) {
    logFwaBaseSwapAuditRoutingIssue({
      guildId: input.guildId,
      clanTag: input.clanTag,
      routingMode: input.routingMode,
      destinationChannelId,
      reason: "missing",
    });
    return null;
  }

  if (
    input.guildId &&
    !isGuildScopedAuditLogChannel(fetchedChannel, input.guildId)
  ) {
    logFwaBaseSwapAuditRoutingIssue({
      guildId: input.guildId,
      clanTag: input.clanTag,
      routingMode: input.routingMode,
      destinationChannelId: fetchedChannel.id,
      reason: "guild_mismatch",
    });
    return null;
  }
  if (!isSupportedFwaBaseSwapAuditLogChannel(fetchedChannel)) {
    logFwaBaseSwapAuditRoutingIssue({
      guildId: input.guildId,
      clanTag: input.clanTag,
      routingMode: input.routingMode,
      destinationChannelId: fetchedChannel.id,
      reason:
        typeof fetchedChannel.isTextBased === "function" &&
        !fetchedChannel.isTextBased()
          ? "not_text_based"
          : "not_sendable",
    });
    return null;
  }

  const send = fetchedChannel.send;
  if (typeof send !== "function") {
    logFwaBaseSwapAuditRoutingIssue({
      guildId: input.guildId,
      clanTag: input.clanTag,
      routingMode: input.routingMode,
      destinationChannelId: fetchedChannel.id,
      reason: "not_sendable",
    });
    return null;
  }

  return {
    channelId: fetchedChannel.id,
    send: send.bind(fetchedChannel),
  };
}

async function resolveTypedFwaBaseSwapBotLogChannel(input: {
  client: Client;
  guildId: string;
  clanTag: string;
  clanName: string;
  botLogChannelService: BotLogChannelService;
}): Promise<FwaBaseSwapAuditLogDestination | null> {
  const configuredTypedChannelId =
    await input.botLogChannelService.getChannelIdForType(
      input.guildId,
      "base-swap",
    );
  if (!configuredTypedChannelId) {
    return null;
  }

  let fetchedChannel: unknown;
  try {
    fetchedChannel = await input.client.channels.fetch(
      configuredTypedChannelId,
    );
  } catch (error) {
    const code = (error as { code?: number } | null | undefined)?.code;
    if (code === 10003) {
      await input.botLogChannelService.clearChannelIdForType(
        input.guildId,
        "base-swap",
      );
      logFwaBaseSwapAuditRoutingIssue({
        guildId: input.guildId,
        clanTag: input.clanTag,
        routingMode: "bot-log channel",
        destinationChannelId: configuredTypedChannelId,
        reason: "missing",
      });
      return null;
    }
    logFwaBaseSwapAuditRoutingIssue({
      guildId: input.guildId,
      clanTag: input.clanTag,
      routingMode: "bot-log channel",
      destinationChannelId: configuredTypedChannelId,
      reason: "fetch_failed",
    });
    return null;
  }

  if (!fetchedChannel) {
    await input.botLogChannelService.clearChannelIdForType(
      input.guildId,
      "base-swap",
    );
    logFwaBaseSwapAuditRoutingIssue({
      guildId: input.guildId,
      clanTag: input.clanTag,
      routingMode: "bot-log channel",
      destinationChannelId: configuredTypedChannelId,
      reason: "missing",
    });
    return null;
  }

  const typedChannel = fetchedChannel as FwaBaseSwapAuditLogChannelLike;
  if (!isGuildScopedAuditLogChannel(typedChannel, input.guildId)) {
    await input.botLogChannelService.clearChannelIdForType(
      input.guildId,
      "base-swap",
    );
    logFwaBaseSwapAuditRoutingIssue({
      guildId: input.guildId,
      clanTag: input.clanTag,
      routingMode: "bot-log channel",
      destinationChannelId: configuredTypedChannelId,
      reason: "guild_mismatch",
    });
    return null;
  }
  if (!isSupportedFwaBaseSwapAuditLogChannel(typedChannel)) {
    logFwaBaseSwapAuditRoutingIssue({
      guildId: input.guildId,
      clanTag: input.clanTag,
      routingMode: "bot-log channel",
      destinationChannelId: configuredTypedChannelId,
      reason:
        typeof typedChannel.isTextBased === "function" &&
        !typedChannel.isTextBased()
          ? "not_text_based"
          : "not_sendable",
    });
    return null;
  }

  const send = typedChannel.send;
  if (typeof send !== "function") {
    logFwaBaseSwapAuditRoutingIssue({
      guildId: input.guildId,
      clanTag: input.clanTag,
      routingMode: "bot-log channel",
      destinationChannelId: configuredTypedChannelId,
      reason: "not_sendable",
    });
    return null;
  }

  return {
    channelId: configuredTypedChannelId,
    send: send.bind(typedChannel),
  };
}

async function resolveConfiguredBotLogChannel(input: {
  client: Client;
  guildId: string;
  clanTag: string;
  clanName: string;
  botLogChannelService: BotLogChannelService;
  routingMode: FwaBaseSwapAuditLogMode;
}): Promise<FwaBaseSwapAuditLogDestination | null> {
  const configuredChannelId = await input.botLogChannelService.getChannelId(
    input.guildId,
  );
  if (!configuredChannelId) {
    logFwaBaseSwapAuditRoutingIssue({
      guildId: input.guildId,
      clanTag: input.clanTag,
      routingMode: input.routingMode,
      destinationChannelId: null,
      reason: "missing",
    });
    return null;
  }

  let fetchedChannel: unknown;
  try {
    fetchedChannel = await input.client.channels.fetch(configuredChannelId);
  } catch (error) {
    const code = (error as { code?: number } | null | undefined)?.code;
    if (code === 10003) {
      await input.botLogChannelService.clearChannelId(input.guildId);
    }
    logFwaBaseSwapAuditRoutingIssue({
      guildId: input.guildId,
      clanTag: input.clanTag,
      routingMode: input.routingMode,
      destinationChannelId: configuredChannelId,
      reason: code === 10003 ? "missing" : "fetch_failed",
    });
    return null;
  }

  if (!fetchedChannel) {
    await input.botLogChannelService.clearChannelId(input.guildId);
    logFwaBaseSwapAuditRoutingIssue({
      guildId: input.guildId,
      clanTag: input.clanTag,
      routingMode: input.routingMode,
      destinationChannelId: configuredChannelId,
      reason: "missing",
    });
    return null;
  }

  const logChannel = fetchedChannel as FwaBaseSwapAuditLogChannelLike;
  if (!isGuildScopedAuditLogChannel(logChannel, input.guildId)) {
    await input.botLogChannelService.clearChannelId(input.guildId);
    logFwaBaseSwapAuditRoutingIssue({
      guildId: input.guildId,
      clanTag: input.clanTag,
      routingMode: input.routingMode,
      destinationChannelId: configuredChannelId,
      reason: "guild_mismatch",
    });
    return null;
  }
  if (!isSupportedFwaBaseSwapAuditLogChannel(logChannel)) {
    logFwaBaseSwapAuditRoutingIssue({
      guildId: input.guildId,
      clanTag: input.clanTag,
      routingMode: input.routingMode,
      destinationChannelId: configuredChannelId,
      reason:
        typeof logChannel.isTextBased === "function" &&
        !logChannel.isTextBased()
          ? "not_text_based"
          : "not_sendable",
    });
    return null;
  }

  const send = logChannel.send;
  if (typeof send !== "function") {
    logFwaBaseSwapAuditRoutingIssue({
      guildId: input.guildId,
      clanTag: input.clanTag,
      routingMode: input.routingMode,
      destinationChannelId: configuredChannelId,
      reason: "not_sendable",
    });
    return null;
  }

  return {
    channelId: configuredChannelId,
    send: send.bind(logChannel),
  };
}

async function resolveFwaBaseSwapBotLogChannel(
  client: Client,
  guildId: string | null,
  botLogChannelService: BotLogChannelService,
  context: {
    clanTag: string;
    clanName: string;
  },
): Promise<FwaBaseSwapAuditLogDestination | null> {
  if (!guildId) return null;

  const typedChannel = await resolveTypedFwaBaseSwapBotLogChannel({
    client,
    guildId,
    clanTag: context.clanTag,
    clanName: context.clanName,
    botLogChannelService,
  });
  if (typedChannel) {
    return typedChannel;
  }

  return resolveConfiguredBotLogChannel({
    client,
    guildId,
    clanTag: context.clanTag,
    clanName: context.clanName,
    botLogChannelService,
    routingMode: "bot-log channel",
  });
}

async function resolveFwaBaseSwapMailChannel(input: {
  client: Client;
  guildId: string | null;
  clanDisplay: string;
  mailChannelId: string | null;
}): Promise<
  | {
      channelId: string;
      channel: {
        send: (payload: {
          content: string;
          allowedMentions: { users?: string[]; roles?: string[] };
        }) => Promise<any>;
      };
    }
  | { error: string }
> {
  const clanDisplay = String(input.clanDisplay ?? "").trim() || "unknown clan";
  const mailChannelId = String(input.mailChannelId ?? "").trim();
  if (!mailChannelId) {
    return {
      error: `No mail channel configured for ${clanDisplay}. Set the tracked clan mail channel first.`,
    };
  }

  let fetchedChannel: unknown;
  try {
    fetchedChannel = await input.client.channels.fetch(mailChannelId);
  } catch {
    return {
      error: `Configured mail channel for ${clanDisplay} is unavailable or not sendable.`,
    };
  }
  if (!fetchedChannel) {
    return {
      error: `Configured mail channel for ${clanDisplay} is unavailable or not sendable.`,
    };
  }

  const channel = fetchedChannel as {
    guildId?: string;
    isTextBased?: () => boolean;
    send?: (payload: {
      content: string;
      allowedMentions: { users?: string[]; roles?: string[] };
    }) => Promise<any>;
  };
  if (input.guildId) {
    const channelGuildId = String(channel.guildId ?? "").trim();
    if (!channelGuildId || channelGuildId !== input.guildId) {
      return {
        error: `Configured mail channel for ${clanDisplay} is unavailable or not sendable.`,
      };
    }
  }
  if (typeof channel.isTextBased !== "function" || !channel.isTextBased()) {
    return {
      error: `Configured mail channel for ${clanDisplay} is unavailable or not sendable.`,
    };
  }
  if (typeof channel.send !== "function") {
    return {
      error: `Configured mail channel for ${clanDisplay} is unavailable or not sendable.`,
    };
  }

  return {
    channelId: mailChannelId,
    channel: {
      send: channel.send.bind(channel),
    },
  };
}

async function resolveFwaBaseSwapPublishChannel(input: {
  client: Client;
  guildId: string | null;
  clanDisplay: string;
  clanKind: FwaBaseSwapClanKind;
  mailChannelId: string | null;
  invocationChannel: {
    id?: string;
    guildId?: string;
    isTextBased?: () => boolean;
    send?: (payload: {
      content: string;
      allowedMentions: { users?: string[]; roles?: string[] };
    }) => Promise<any>;
  } | null;
}): Promise<
  | {
      channelId: string;
      channel: {
        send: (payload: {
          content: string;
          allowedMentions: { users?: string[]; roles?: string[] };
        }) => Promise<any>;
      };
    }
  | { error: string }
> {
  if (input.clanKind !== "CWL") {
    return resolveFwaBaseSwapMailChannel({
      client: input.client,
      guildId: input.guildId,
      clanDisplay: input.clanDisplay,
      mailChannelId: input.mailChannelId,
    });
  }

  const clanDisplay = String(input.clanDisplay ?? "").trim() || "unknown clan";
  const invocationChannel = input.invocationChannel;
  const invocationChannelId = String(invocationChannel?.id ?? "").trim();
  if (!invocationChannel || !invocationChannelId) {
    return {
      error: `No publish channel available for ${clanDisplay}. Use the base-swap command in a server text channel.`,
    };
  }
  if (
    typeof invocationChannel.isTextBased !== "function" ||
    !invocationChannel.isTextBased()
  ) {
    return {
      error: `The publish channel for ${clanDisplay} is unavailable or not sendable.`,
    };
  }
  if (typeof invocationChannel.send !== "function") {
    return {
      error: `The publish channel for ${clanDisplay} is unavailable or not sendable.`,
    };
  }
  if (input.guildId) {
    const channelGuildId = String(invocationChannel.guildId ?? "").trim();
    if (!channelGuildId || channelGuildId !== input.guildId) {
      return {
        error: `The publish channel for ${clanDisplay} is unavailable or not sendable.`,
      };
    }
  }

  return {
    channelId: invocationChannelId,
    channel: {
      send: invocationChannel.send.bind(invocationChannel),
    },
  };
}

async function bestEffortPinFwaBaseSwapMessage(input: {
  guildId: string | null;
  channelId: string;
  message: { id: string; pin?: () => Promise<unknown> } | null;
  clanKind?: FwaBaseSwapClanKind;
  clanTag: string;
  clanName: string;
  context: "single" | "split";
}): Promise<void> {
  if (input.clanKind !== "CWL") return;
  if (!input.message || typeof input.message.pin !== "function") return;
  await input.message.pin().catch((err: unknown) => {
    console.warn(
      `[fwa base-swap] pin failed guild=${input.guildId ?? "unknown"} channel=${input.channelId} message=${input.message?.id ?? "unknown"} clan=#${input.clanTag} clan_name=${input.clanName} context=${input.context} error=${formatError(err)}`,
    );
  });
}

function formatFwaBaseSwapAuditBlock(input: string | null | undefined): string {
  const normalized = String(input ?? "").trim();
  if (!normalized) return "(none)";
  return truncateDiscordContent(normalized.replaceAll("```", "'''"), 1200);
}

function buildFwaBaseSwapAuditLogContent(input: {
  clanKind?: FwaBaseSwapClanKind;
  userId: string;
  username: string;
  displayName?: string | null;
  sourceChannelId: string | null;
  clanTag: string;
  clanName: string;
  commandText: string;
  messageUrls: readonly string[];
}): string {
  const displayName =
    String(input.displayName ?? "").trim() ||
    String(input.username ?? "").trim() ||
    "unknown";
  const links = input.messageUrls
    .map((url) => String(url ?? "").trim())
    .filter(Boolean);
  const lines = [
    input.clanKind === "CWL"
      ? "**CWL base-swap announcement posted**"
      : "**FWA base-swap announcement posted**",
    `<@${input.userId}> (${displayName}, ${input.userId}) posted /fwa base-swap in ${input.sourceChannelId ? `<#${input.sourceChannelId}>` : "unknown"} for ${input.clanName} (#${input.clanTag})`,
    links.length > 0
      ? `Posted message link(s): ${links[0]}${
          links.length > 1
            ? `\n${links
                .slice(1)
                .map((link) => `- ${link}`)
                .join("\n")}`
            : ""
        }`
      : "Posted message link(s): (none)",
    `Command: \`${formatFwaBaseSwapAuditBlock(input.commandText)}\``,
  ];
  return truncateDiscordContent(
    lines.join("\n"),
    FWA_BASE_SWAP_AUDIT_LOG_LIMIT,
  );
}

function buildFwaBaseSwapCommandText(input: {
  clanTag: string;
  warBases: string | null;
  fwaBases: string | null;
  baseErrors: string | null;
  swapReminder: boolean | null;
}): string {
  const parts = [`/fwa base-swap clan:${input.clanTag}`];
  const appendOption = (name: string, value: string | null) => {
    const normalized = String(value ?? "").trim();
    if (!normalized) return;
    parts.push(`${name}:${normalized}`);
  };
  appendOption("war-bases", input.warBases);
  appendOption("fwa-bases", input.fwaBases);
  appendOption("base-errors", input.baseErrors);
  if (input.swapReminder !== null) {
    parts.push(`swap-reminder:${input.swapReminder ? "true" : "false"}`);
  }
  return parts.join(" ");
}

function resolveFwaBaseSwapDisplayName(
  interaction: Pick<ChatInputCommandInteraction, "member" | "user">,
): string {
  const member = interaction.member;
  const memberDisplayName =
    member && typeof member === "object" && "displayName" in member
      ? String(member.displayName ?? "").trim()
      : "";
  return (
    memberDisplayName ||
    String(interaction.user.globalName ?? "").trim() ||
    String(interaction.user.username ?? "").trim() ||
    "unknown"
  );
}

function validateFwaBaseSwapSwapReminderOption(input: {
  clanKind: FwaBaseSwapClanKind;
  fwaBasesRaw: string | null;
  swapReminderRaw: boolean | null;
}): string | null {
  if (input.swapReminderRaw === null) {
    return null;
  }
  if (input.clanKind === "CWL") {
    return "`swap-reminder` is supported only for tracked FWA `fwa-bases` posts.";
  }
  if (input.fwaBasesRaw === null) {
    return "`swap-reminder` can only be used when `fwa-bases` is provided for a tracked FWA clan.";
  }
  return null;
}

export const validateFwaBaseSwapSwapReminderOptionForTest =
  validateFwaBaseSwapSwapReminderOption;

async function logFwaBaseSwapPublication(input: {
  clanKind?: FwaBaseSwapClanKind;
  client: Client;
  guildId: string | null;
  sourceChannelId: string | null;
  userId: string;
  username: string;
  displayName?: string | null;
  clanTag: string;
  clanName: string;
  commandText: string;
  messageUrls: readonly string[];
}): Promise<void> {
  const botLogChannelService = new BotLogChannelService();
  const routingConfig = input.guildId
    ? await botLogChannelService.getBaseSwapRoutingConfig(input.guildId)
    : null;
  const trackedConfig =
    routingConfig?.routingMode === "CLAN_LOG" ||
    routingConfig?.routingMode === "CLAN_LEAD"
      ? await getTrackedClanBaseSwapRoutingConfig(input.clanTag)
      : null;
  const routingMode = routingConfig?.routingMode ?? null;
  if (routingMode === "DISABLED") return;

  const modeByRoutingMode = new Map<
    BaseSwapBotLogRoutingMode,
    FwaBaseSwapAuditLogMode
  >([
    ["CLAN_LOG", "clan-log channel"],
    ["CLAN_LEAD", "clan-lead channel"],
    ["BOT_LOG", "bot-log channel"],
    ["CUSTOM", "custom"],
    ["DISABLED", "false"],
  ]);
  const directMode = routingMode
    ? (modeByRoutingMode.get(routingMode) ?? null)
    : null;
  const logChannel = !routingConfig
    ? await resolveFwaBaseSwapBotLogChannel(
        input.client,
        input.guildId,
        botLogChannelService,
        {
          clanTag: input.clanTag,
          clanName: input.clanName,
        },
      )
    : routingMode === "BOT_LOG"
      ? await resolveConfiguredBotLogChannel({
          client: input.client,
          guildId: input.guildId ?? "",
          clanTag: input.clanTag,
          clanName: input.clanName,
          botLogChannelService,
          routingMode: "bot-log channel",
        })
      : routingMode === "CLAN_LOG" ||
          routingMode === "CLAN_LEAD" ||
          routingMode === "CUSTOM"
        ? await resolveFwaBaseSwapDirectAuditLogChannel({
            client: input.client,
            guildId: input.guildId,
            clanTag: input.clanTag,
            clanName: input.clanName,
            routingMode: directMode ?? "custom",
            destinationChannelId:
              routingMode === "CLAN_LOG"
                ? (trackedConfig?.logChannelId ?? null)
                : routingMode === "CLAN_LEAD"
                  ? (trackedConfig?.leaderChannelId ?? null)
                  : routingConfig.channelId,
          })
        : null;
  if (!logChannel) return;

  try {
    await logChannel.send({
      content: buildFwaBaseSwapAuditLogContent({
        clanKind: input.clanKind ?? "FWA",
        userId: input.userId,
        username: input.username,
        displayName: input.displayName ?? input.username,
        sourceChannelId: input.sourceChannelId,
        clanTag: input.clanTag,
        clanName: input.clanName,
        commandText: input.commandText,
        messageUrls: input.messageUrls,
      }),
      // Keep the requester mention clickable without notifying them.
      allowedMentions: { parse: [] },
    });
  } catch {
    // non-blocking: base-swap publishing must succeed even if bot-log posting fails
  }
}

/** Purpose: derive unique mentioned Discord user ids from base-swap entries. */
function buildFwaBaseSwapMentionUserIds(
  entries: readonly FwaBaseSwapAnnouncementEntry[],
): string[] {
  return [
    ...new Set(
      entries.flatMap((entry) =>
        entry.discordUserId ? [entry.discordUserId] : [],
      ),
    ),
  ];
}

/** Purpose: build yes/cancel controls for oversized base-swap split-post confirmation. */
function buildFwaBaseSwapSplitPromptComponents(
  userId: string,
  key: string,
): Array<ActionRowBuilder<ButtonBuilder>> {
  return [
    new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(
          buildFwaBaseSwapSplitPostCustomId({
            userId,
            key,
            action: "yes",
          }),
        )
        .setLabel("Yes")
        .setStyle(ButtonStyle.Success),
      new ButtonBuilder()
        .setCustomId(
          buildFwaBaseSwapSplitPostCustomId({
            userId,
            key,
            action: "cancel",
          }),
        )
        .setLabel("Cancel")
        .setStyle(ButtonStyle.Secondary),
    ),
  ];
}

async function resolveFwaBaseSwapInlineEmojis(
  client: Client,
): Promise<FwaBaseSwapResolvedInlineEmojis> {
  const fallback: FwaBaseSwapResolvedInlineEmojis = {
    alertEmoji: FWA_BASE_SWAP_ALERT_FALLBACK_EMOJI,
    fwaAlertEmoji: FWA_BASE_SWAP_ALERT_FALLBACK_EMOJI,
    layoutBulletEmoji: FWA_BASE_SWAP_LAYOUT_BULLET_FALLBACK_EMOJI,
  };
  const inventoryResult =
    await emojiResolverService.fetchApplicationEmojiInventory(client);
  if (!inventoryResult.ok) {
    return fallback;
  }

  const { snapshot } = inventoryResult;
  const resolveByName = (name: string): string | null => {
    const exact = snapshot.exactByName.get(name);
    if (exact?.rendered) return exact.rendered;
    const lowered = snapshot.lowercaseByName.get(name.toLowerCase());
    if (lowered?.rendered) return lowered.rendered;
    return null;
  };

  return {
    alertEmoji:
      resolveByName(FWA_BASE_SWAP_ALERT_EMOJI_NAME) ?? fallback.alertEmoji,
    fwaAlertEmoji:
      resolveByName(FWA_BASE_SWAP_FWA_ALERT_EMOJI_NAME) ?? fallback.alertEmoji,
    layoutBulletEmoji:
      resolveByName(FWA_BASE_SWAP_LAYOUT_BULLET_EMOJI_NAME) ??
      fallback.layoutBulletEmoji,
  };
}

function renderBaseSwapLayoutLinkLine(
  link: FwaBaseSwapLayoutLink,
  layoutBulletEmoji: string,
): string {
  return `${layoutBulletEmoji} TH${link.townhall}: ${wrapDiscordLink(link.layoutLink)}`;
}

function buildFwaBaseSwapPhaseTimingLine(input: {
  warState: WarStateForSync;
  prepEndMs: number | null;
  warEndMs: number | null;
}): string | null {
  if (input.warState !== "preparation" && input.warState !== "inWar") {
    return null;
  }
  const targetMs =
    input.warState === "preparation" ? input.prepEndMs : input.warEndMs;
  if (targetMs === null || !Number.isFinite(targetMs)) return null;
  return `## ${mailStatusLabelForState(input.warState)} ends ${formatDiscordFullAndRelativeMs(targetMs)}`;
}

/** Purpose: materialize deterministic line tokens for base-swap rendering so sizing/splitting can be evaluated before posting. */
function buildFwaBaseSwapAnnouncementLines(state: {
  clanKind?: FwaBaseSwapClanKind;
  entries: FwaBaseSwapAnnouncementEntry[];
  layoutLinks?: FwaBaseSwapLayoutLink[];
  clanRoleId?: string | null;
  swapReminder?: boolean;
  phaseTimingLine?: string | null;
  alertEmoji?: string | null;
  fwaAlertEmoji?: string | null;
  layoutBulletEmoji?: string | null;
}): string[] {
  const alertEmoji =
    String(state.alertEmoji ?? "").trim() || FWA_BASE_SWAP_ALERT_FALLBACK_EMOJI;
  const fwaAlertEmoji =
    String(state.fwaAlertEmoji ?? state.alertEmoji ?? "").trim() ||
    FWA_BASE_SWAP_ALERT_FALLBACK_EMOJI;
  const layoutBulletEmoji =
    String(state.layoutBulletEmoji ?? "").trim() ||
    FWA_BASE_SWAP_LAYOUT_BULLET_FALLBACK_EMOJI;
  const clanKind = state.clanKind ?? "FWA";
  const warBaseLines = getFwaBaseSwapEntriesBySection(
    state.entries,
    "war_bases",
  ).map(renderBaseSwapLine);
  const fwaBaseLines = getFwaBaseSwapEntriesBySection(
    state.entries,
    "fwa_bases",
  ).map(renderBaseSwapLine);
  const baseErrorLines = getFwaBaseSwapEntriesBySection(
    state.entries,
    "base_errors",
  ).map(renderBaseSwapLine);
  const layoutLinkLines = resolveRenderableBaseSwapLayoutLinks(
    state.entries,
    state.layoutLinks,
  ).map((link) => renderBaseSwapLayoutLinkLine(link, layoutBulletEmoji));

  const lines: string[] = [];
  if (warBaseLines.length > 0) {
    buildFwaBaseSwapAnnouncementSectionLines({
      lines,
      entries: state.entries,
      section: "war_bases",
      headingLine: `# ${alertEmoji} YOU HAVE AN ACTIVE WAR BASE ${alertEmoji}`,
      noteLine:
        "**Failure to comply + acknowledge will result in __kick__ before the next sync**",
    });
  }

  if (fwaBaseLines.length > 0) {
    buildFwaBaseSwapAnnouncementSectionLines({
      lines,
      entries: state.entries,
      section: "fwa_bases",
      headingLine: resolveFwaBaseSwapAnnouncementHeading(
        clanKind,
        fwaAlertEmoji,
      ),
      noteLine: resolveFwaBaseSwapAnnouncementNote(clanKind),
      separatorBefore: true,
    });
    const warBaseProgressLine = buildFwaBaseSwapWarBaseProgressLine({
      clanKind,
      entries: state.entries,
    });
    if (warBaseProgressLine) lines.push("", warBaseProgressLine);
  }

  if (baseErrorLines.length > 0) {
    buildFwaBaseSwapAnnouncementSectionLines({
      lines,
      entries: state.entries,
      section: "base_errors",
      headingLine: "# :warning: YOU HAVE BASE ERRORS :warning:",
      separatorBefore: true,
    });
  }

  if (lines.length > 0) {
    lines.push("", FWA_BASE_SWAP_SECTION_SEPARATOR);
    if (clanKind === "CWL") {
      if (layoutLinkLines.length > 0) lines.push(...layoutLinkLines);
      if (state.phaseTimingLine) lines.push(state.phaseTimingLine);
    } else {
      if (layoutLinkLines.length > 0) lines.push("", ...layoutLinkLines);
      if (state.phaseTimingLine) lines.push("", state.phaseTimingLine);
    }
    lines.push("", FWA_BASE_SWAP_REACT_LINE);
  }

  return lines;
}

/** Purpose: score split boundaries to prefer separators/section starts while keeping output balanced and deterministic. */
function scoreFwaBaseSwapSplitBoundary(input: {
  allLines: readonly string[];
  splitIndex: number;
}): number {
  const prev = input.allLines[input.splitIndex - 1] ?? "";
  const next = input.allLines[input.splitIndex] ?? "";
  let score = 0;
  if (
    prev === FWA_BASE_SWAP_SECTION_SEPARATOR ||
    next === FWA_BASE_SWAP_SECTION_SEPARATOR
  ) {
    score += 1000;
  }
  if (next.startsWith("# ")) score += 200;
  if (next.startsWith("## ")) score += 100;
  if (!prev.trim() || !next.trim()) score += 25;
  return score;
}

/** Purpose: split oversized base-swap content into exactly two valid Discord messages without breaking individual lines. */
function splitFwaBaseSwapAnnouncementLines(
  lines: readonly string[],
): [string, string] | null {
  if (lines.length < 2) return null;
  let best: { first: string; second: string; score: number } | null = null;

  for (let index = 1; index < lines.length; index += 1) {
    const first = lines.slice(0, index).join("\n");
    const second = lines.slice(index).join("\n");
    if (
      first.length > DISCORD_CONTENT_LIMIT ||
      second.length > DISCORD_CONTENT_LIMIT
    ) {
      continue;
    }
    if (!first.trim() || !second.trim()) continue;
    const balancePenalty = Math.abs(first.length - second.length);
    const score =
      scoreFwaBaseSwapSplitBoundary({ allLines: lines, splitIndex: index }) -
      balancePenalty;
    if (!best || score > best.score) {
      best = { first, second, score };
    }
  }
  return best ? [best.first, best.second] : null;
}

/** Purpose: build posting plan for base-swap messages and determine whether split fallback is available without truncation. */
function buildFwaBaseSwapRenderPlan(state: {
  clanKind?: FwaBaseSwapClanKind;
  entries: FwaBaseSwapAnnouncementEntry[];
  layoutLinks?: FwaBaseSwapLayoutLink[];
  clanRoleId?: string | null;
  swapReminder?: boolean;
  phaseTimingLine?: string | null;
  alertEmoji?: string | null;
  fwaAlertEmoji?: string | null;
  layoutBulletEmoji?: string | null;
}): FwaBaseSwapRenderPlan {
  const lines = buildFwaBaseSwapAnnouncementLines(state);
  const singleContent = lines.join("\n");
  if (singleContent.length <= DISCORD_CONTENT_LIMIT) {
    return {
      singleContent,
      splitContents: null,
      fitsSingleMessage: true,
    };
  }
  return {
    singleContent,
    splitContents: splitFwaBaseSwapAnnouncementLines(lines),
    fitsSingleMessage: false,
  };
}

function renderFwaBaseSwapAnnouncement(state: {
  clanKind?: FwaBaseSwapClanKind;
  entries: FwaBaseSwapAnnouncementEntry[];
  layoutLinks?: FwaBaseSwapLayoutLink[];
  clanRoleId?: string | null;
  swapReminder?: boolean;
  phaseTimingLine?: string | null;
  alertEmoji?: string | null;
  fwaAlertEmoji?: string | null;
  layoutBulletEmoji?: string | null;
  renderVariant?: FwaBaseSwapRenderVariant;
}): string {
  const plan = buildFwaBaseSwapRenderPlan(state);
  if (state.renderVariant === "split_part_1" && plan.splitContents) {
    return plan.splitContents[0];
  }
  if (state.renderVariant === "split_part_2" && plan.splitContents) {
    return plan.splitContents[1];
  }
  return plan.singleContent;
}
const POINTS_REQUEST_HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36",
  Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "Accept-Language": "en-US,en;q=0.9",
  Referer: "https://points.fwafarm.com/",
  Origin: "https://points.fwafarm.com",
};

type PointsSnapshot = {
  version: number;
  tag: string;
  url: string;
  snapshotSource: "direct" | "tracked_clan_fallback";
  lookupState: PointsLookupState;
  balance: number | null;
  clanName: string | null;
  activeFwa: boolean | null;
  notFound: boolean;
  winnerBoxText: string | null;
  winnerBoxTags: string[];
  winnerBoxSync: number | null;
  effectiveSync: number | null;
  syncMode: "low" | "high" | null;
  winnerBoxHasTag: boolean;
  headerPrimaryName?: string | null;
  headerOpponentName?: string | null;
  fallbackCurrentForWar?: boolean;
  fallbackExtractedOpponentTag?: string | null;
  headerPrimaryTag: string | null;
  headerOpponentTag: string | null;
  headerPrimaryBalance: number | null;
  headerOpponentBalance: number | null;
  warEndMs: number | null;
  lastWarCheckAtMs: number;
  fetchedAtMs: number;
  refreshedForWarEndMs: number | null;
};

type PointsSnapshotCacheEntry = {
  snapshot: PointsSnapshot;
  expiresAtMs: number;
  requestContext?: PointsSnapshotRequestContext | null;
};

type PointsSnapshotRequestContext = {
  guildId?: string | null;
  warId?: string | number | null;
  warStartTime?: Date | null;
  opponentTag?: string | null;
  currentSyncNumber?: number | null;
  sourceSyncNumber?: number | null;
};

type SyncValidationState = {
  siteCurrent: boolean;
  syncRowMissing: boolean;
  differences: string[];
  statusLine: string;
};

function getOwnerBypassIds(): Set<string> {
  const raw =
    process.env.OWNER_DISCORD_USER_IDS ??
    process.env.OWNER_DISCORD_USER_ID ??
    "";
  const ids = raw
    .split(",")
    .map((v) => v.trim())
    .filter((v) => /^\d+$/.test(v));
  return new Set(ids);
}

function hasOwnerBypassUserId(userId: string): boolean {
  return getOwnerBypassIds().has(userId);
}

async function canUseFwaMailSendFromButton(
  interaction: ButtonInteraction,
): Promise<boolean> {
  if (!interaction.inGuild() || !interaction.guildId) return false;
  const permissionService = new CommandPermissionService();
  return permissionService.canUseAnyTarget(["fwa:mail:send"], interaction);
}

/** Purpose: gate `/fwa match` mail debug details to the same leadership/admin policy as mail send. */
async function canViewFwaMatchMailDebug(
  interaction: ChatInputCommandInteraction,
): Promise<boolean> {
  if (!interaction.inGuild() || !interaction.guildId) return false;
  const permissionService = new CommandPermissionService();
  return permissionService.canUseCommand("fwa:mail:send", interaction);
}

function formatFwaPoliceBoolean(value: boolean): string {
  return value ? "yes" : "no";
}

function formatFwaPoliceChannelMention(channelId: string | null): string {
  return channelId ? `<#${channelId}>` : "not configured";
}

function formatFwaPoliceChannelHealthLabel(health: string): string {
  if (health === "ok") return "ok";
  if (health === "not_configured") return "not configured";
  if (health === "missing_or_inaccessible") return "missing or inaccessible";
  if (health === "not_text_sendable") return "not text-sendable";
  return health;
}

function formatFwaPoliceLogSourceLabel(source: string): string {
  if (source === "tracked_clan") return "tracked-clan log-channel";
  if (source === "bot_logs") return "/bot-logs fallback";
  return "unresolved";
}

function formatFwaPoliceStatusReport(report: FwaPoliceStatusReport): string {
  const lines: string[] = [
    `FWA Police status (${report.scope === "clan" ? "clan scope" : "guild scope"})`,
    `FWA Police enabled: ${formatFwaPoliceBoolean(report.policeEnabled)}`,
    `DM sending enabled: ${formatFwaPoliceBoolean(report.dmEnabled)}`,
    `Log sending enabled: ${formatFwaPoliceBoolean(report.logEnabled)}`,
    `Stored police log override: ${formatFwaPoliceChannelMention(report.storedPoliceLogChannelOverrideId)}`,
    `Stored /bot-logs fallback: ${formatFwaPoliceChannelMention(report.storedBotLogChannelId)} (${formatFwaPoliceChannelHealthLabel(report.storedBotLogChannelHealth)})`,
    `Effective fallback behavior: ${report.fallbackBehavior}`,
  ];

  if (report.clan) {
    lines.push(
      `Clan: ${report.clan.clanName ?? `#${report.clan.clanTag}`} (${report.clan.clanTag})`,
      `Stored tracked-clan log-channel: ${formatFwaPoliceChannelMention(report.clan.storedTrackedLogChannelId)} (${formatFwaPoliceChannelHealthLabel(report.clan.storedTrackedLogChannelHealth)})`,
      `Effective log destination: ${formatFwaPoliceChannelMention(report.clan.effectiveLogChannelId)} (${formatFwaPoliceLogSourceLabel(report.clan.effectiveLogChannelSource)}, ${formatFwaPoliceChannelHealthLabel(report.clan.effectiveLogChannelHealth)})`,
    );
  } else {
    lines.push(
      `Tracked clans: ${report.trackedClanSummary.total}`,
      `Tracked clans with police enabled: ${report.trackedClanSummary.policeEnabled}`,
      `Tracked clans with DM enabled: ${report.trackedClanSummary.dmEnabled}`,
      `Tracked clans with log enabled: ${report.trackedClanSummary.logEnabled}`,
      `Tracked clans with stored log-channel: ${report.trackedClanSummary.withTrackedLogChannel}`,
      `Log-enabled clans without tracked log-channel: ${report.trackedClanSummary.logEnabledWithoutTrackedLogChannel}`,
      `Enabled clans: ${report.enabledClanShortNamesLine}`,
      `DM enabled: ${report.dmEnabledClanShortNamesLine}`,
      `Log enabled: ${report.logEnabledClanShortNamesLine}`,
    );
  }

  lines.push(
    `Enabled enforcement types: ${report.enabledViolationTypes.join(", ")} (canonical set)`,
  );

  if (report.warnings.length > 0) {
    lines.push("", "Warnings:");
    for (const warning of report.warnings) {
      lines.push(`- ${warning}`);
    }
  } else {
    lines.push("", "Warnings: none");
  }

  return lines.join("\n");
}

function normalizeTag(input: string): string {
  return input.trim().toUpperCase().replace(/^#/, "");
}

function formatBlacklistSampleRebuildReply(
  result: BlacklistMatchSampleRebuildResult,
): string {
  const headline =
    result.status === "success"
      ? "Blacklist matchup samples rebuilt."
      : result.status === "noop"
        ? "No blacklist matchup samples were rebuilt."
        : "Blacklist matchup sample rebuild skipped.";
  return [headline, "", ...result.summaryLines].join("\n");
}

function formatBlacklistHeatmapRefRebuildReply(
  result: BlacklistHeatmapRefRebuildResult,
): string {
  const headline =
    result.status === "success"
      ? "Blacklist heatmapref profile rebuilt."
      : result.status === "noop"
        ? "No blacklist heatmapref profile rows were rebuilt."
        : "Blacklist heatmapref profile rebuild skipped.";
  return [headline, "", ...result.summaryLines].join("\n");
}

type ComplianceWarTarget =
  | { scope: "current"; warId: number; requested: "current" }
  | { scope: "war_id"; warId: number; requested: "war_id" };

/**
 * The purpose of this function is to parse and validate the `war-id` input for compliance warplan text resolution,
 * supporting both "current" scope and explicit war ID lookups, while providing structured error feedback for invalid inputs.
 *
 * @param input
 * @returns
 */
/** Purpose: parse `/fwa compliance war-id` text into deterministic scope selection. */
function parseComplianceWarTarget(
  input: string | null | undefined,
): { ok: true; value: ComplianceWarTarget } | { ok: false; error: string } {
  const raw = String(input ?? "").trim();
  if (!raw) {
    return {
      ok: false,
      error:
        "Please choose a `war-id` from autocomplete (`Ongoing`, opponent name, or a numeric war ID).",
    };
  }

  const lowered = raw.toLowerCase();
  if (lowered === "ongoing") {
    return {
      ok: true,
      value: { scope: "current", warId: -1, requested: "current" },
    };
  }

  if (/^\d+$/.test(raw)) {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed > 0) {
      return {
        ok: true,
        value: {
          scope: "war_id",
          warId: Math.trunc(parsed),
          requested: "war_id",
        },
      };
    }
  }

  return {
    ok: false,
    error:
      "Invalid `war-id`. Use `Ongoing` or select a numeric war ID from autocomplete.",
  };
}

/** Purpose: render a stored compliance-view payload into message-safe embed/components. */
function renderComplianceViewPayload(input: {
  key: string;
  payload: FwaComplianceViewPayload;
}): {
  embeds: EmbedBuilder[];
  components: ActionRowBuilder<ButtonBuilder>[];
} {
  const rendered = buildFwaComplianceEmbedView({
    userId: input.payload.userId,
    key: input.key,
    isFwa: input.payload.isFwa,
    clanName: input.payload.clanName,
    warPlanText: input.payload.warPlanText,
    warId: input.payload.warId,
    expectedOutcome: input.payload.expectedOutcome,
    fwaWinGateConfig: input.payload.fwaWinGateConfig,
    warStartTime: input.payload.warStartTime,
    warEndTime: input.payload.warEndTime,
    participantsCount: input.payload.participantsCount,
    attacksCount: input.payload.attacksCount,
    missedBoth: input.payload.missedBoth,
    notFollowingPlan: input.payload.notFollowingPlan,
    activeView: input.payload.activeView,
    mainPage: input.payload.mainPage,
    missedPage: input.payload.missedPage,
  });
  input.payload.mainPage = rendered.mainPage;
  input.payload.missedPage = rendered.missedPage;
  return {
    embeds: [rendered.embed],
    components: rendered.components,
  };
}

/** Purpose: resolve compliance warplan text from the same active plan source used by war mail, then format it for compliance display. */
async function resolveComplianceWarPlanText(input: {
  guildId: string;
  clanTag: string;
  clanName: string;
  opponentName: string | null;
  matchType: "FWA" | "BL" | "MM" | "SKIP" | null;
  expectedOutcome: "WIN" | "LOSE" | null;
  forcedLoseStyle?: "TRADITIONAL" | "TRIPLE_TOP_30" | null;
  cocService: CoCService;
}): Promise<string> {
  if (input.matchType !== "FWA") {
    return buildComplianceWarPlanText(null);
  }
  const history = new WarEventHistoryService(input.cocService);
  const planText = await history.buildWarPlanText(
    input.guildId,
    input.matchType,
    input.expectedOutcome,
    input.clanTag,
    input.opponentName,
    "battle",
    input.clanName,
    { forcedLoseStyle: input.forcedLoseStyle ?? null },
  );
  return buildComplianceWarPlanText(planText);
}

/** Purpose: normalize stored role values to a raw Discord role ID. */
function normalizeDiscordRoleId(
  input: string | null | undefined,
): string | null {
  const raw = String(input ?? "").trim();
  if (!raw) return null;
  const idMatch = raw.match(/\d{5,}/);
  return idMatch?.[0] ?? null;
}

function buildPointsUrl(tag: string): string {
  const normalizedTag = normalizeTag(tag);
  const proxyBase = (process.env.POINTS_PROXY_URL ?? "").trim();
  if (!proxyBase) {
    return `${POINTS_BASE_URL}${normalizedTag}`;
  }

  const proxyUrl = new URL(proxyBase);
  proxyUrl.searchParams.set("tag", normalizedTag);
  return proxyUrl.toString();
}

function buildOfficialPointsUrl(tag: string): string {
  return `${POINTS_BASE_URL}${normalizeTag(tag)}`;
}

function buildCcVerifyUrl(tag: string): string {
  return `https://cc.fwafarm.com/cc_n/clan.php?tag=${normalizeTag(tag)}`;
}

const FWA_MATCH_TIEBREAKER_RULES_URL = "https://i.imgur.com/lvoJgZB.png";

/** Purpose: build shared single-clan link presentation to keep render paths consistent. */
function buildSingleClanMatchLinks(input: {
  trackedClanTag: string;
  opponentTag: string;
}): {
  pointsFieldName: string;
  linksFieldName: string;
  linksFieldValue: string;
  copyLines: string[];
} {
  const trackedCcUrl = buildCcVerifyUrl(input.trackedClanTag);
  const opponentCcUrl = buildCcVerifyUrl(input.opponentTag);
  const opponentPointsUrl = buildOfficialPointsUrl(input.opponentTag);
  const trackedPointsUrl = buildOfficialPointsUrl(input.trackedClanTag);
  return {
    pointsFieldName: "Points",
    linksFieldName: "Links",
    linksFieldValue: [
      `[cc.fwafarm (them)](<${opponentCcUrl}>)`,
      `[cc.fwafarm (us)](<${trackedCcUrl}>)`,
      `[points.fwafarm (them)](<${opponentPointsUrl}>)`,
      `[points.fwafarm (us)](<${trackedPointsUrl}>)`,
    ].join("\n"),
    copyLines: [
      `CC (them): [cc.fwafarm](<${opponentCcUrl}>)`,
      `CC (us): [cc.fwafarm](<${trackedCcUrl}>)`,
      `Points (them): [points.fwafarm](<${opponentPointsUrl}>)`,
      `Points (us): [points.fwafarm](<${trackedPointsUrl}>)`,
    ],
  };
}

/** Purpose: sanitize copy text so inline-code formatting stays intact in compact match rows. */
function sanitizeFwaMatchCopyText(input: string | null | undefined): string {
  return String(input ?? "").replace(/`/g, "'");
}

const FWA_MATCH_CHECKLIST_UNCHECKED = "☐";
const FWA_MATCH_CHECKLIST_TTL_MS = 48 * 60 * 60 * 1000;

/** Purpose: normalize `/fwa match` response visibility and copy-paste flags before any reply is chosen. */
function normalizeFwaMatchResponseMode(params: {
  visibility: string | null | undefined;
  copyPaste: boolean | null | undefined;
}): {
  normalizedCopyPaste: boolean;
  normalizedVisibility: "private" | "public";
  isPublic: boolean;
} {
  const normalizedCopyPaste = Boolean(params.copyPaste);
  const requestedVisibility =
    params.visibility === "public" ? "public" : "private";
  const normalizedVisibility = normalizedCopyPaste
    ? "public"
    : requestedVisibility;
  return {
    normalizedCopyPaste,
    normalizedVisibility,
    isPublic: normalizedVisibility === "public",
  };
}

export function normalizeFwaMatchResponseModeForTest(params: {
  visibility: string | null | undefined;
  copyPaste: boolean | null | undefined;
}): {
  normalizedCopyPaste: boolean;
  normalizedVisibility: "private" | "public";
  isPublic: boolean;
} {
  return normalizeFwaMatchResponseMode(params);
}

/** Purpose: choose the compact copy label for a tracked clan, preferring the configured short name. */
function resolveFwaMatchCompactClanLabel(params: {
  shortName: string | null | undefined;
  clanName: string | null | undefined;
  fallbackLabel?: string | null | undefined;
}): string {
  const shortName = sanitizeFwaMatchCopyText(params.shortName?.trim() || null);
  if (shortName) return shortName;
  const clanName = sanitizeFwaMatchCopyText(params.clanName);
  if (clanName.trim()) return clanName;
  const fallbackLabel = sanitizeFwaMatchCopyText(params.fallbackLabel);
  return fallbackLabel.trim() || "unknown";
}

/** Purpose: build one mobile-friendly compact copy row for /fwa match overview and single-clan views. */
function buildFwaMatchCompactCopyLine(params: {
  mailStatusEmoji?: string;
  checklist?: boolean;
  clanShortName?: string | null | undefined;
  clanName: string | null | undefined;
  opponentName: string | null | undefined;
  opponentTag: string | null | undefined;
  matchType: "FWA" | "BL" | "MM" | "SKIP" | "UNKNOWN" | null | undefined;
  outcome: "WIN" | "LOSE" | "UNKNOWN" | null | undefined;
}): string {
  const mailStatusEmoji = params.mailStatusEmoji ?? MAILBOX_NOT_SENT_EMOJI;
  const clanName = resolveFwaMatchCompactClanLabel({
    shortName: params.clanShortName,
    clanName: params.clanName,
  });
  const opponentName =
    sanitizeFwaMatchCopyText(params.opponentName) || "unknown";
  const opponentTagRaw = normalizeTag(String(params.opponentTag ?? ""));
  const opponentTag = opponentTagRaw
    ? sanitizeFwaMatchCopyText(`#${opponentTagRaw}`)
    : "—";
  const matchStateEmoji = resolveFwaMatchStateEmoji({
    matchType: params.matchType,
    outcome: params.outcome,
  });
  const checklistColumn = params.checklist
    ? ` | ${FWA_MATCH_CHECKLIST_UNCHECKED}`
    : "";

  return `${mailStatusEmoji} | ${matchStateEmoji}${checklistColumn} | ${clanName} vs \`${opponentName}\` (\`${opponentTag}\`)`;
}

const INFERRED_MATCHTYPE_MAIL_BLOCK_REASON =
  "Match type is inferred. Confirm match type before sending mail.";
const UNRESOLVED_FWA_OUTCOME_MAIL_BLOCK_REASON =
  "FWA expected outcome is unresolved. Wait for sync parity evidence before sending mail.";
const UP_TO_DATE_MAIL_BLOCK_REASON =
  "Current mail is already up to date. Change match config before sending again.";
const MATCHTYPE_WARNING_LEGEND = `:warning: ${INFERRED_MATCHTYPE_MAIL_BLOCK_REASON}`;
const POINTS_CLAN_NOT_FOUND_STATUS_LINE =
  ":interrobang: Clan not found on points.fwafarm";

/** Purpose: keep mail preview/send entry behavior consistent by routing inferred match-type blocks back to `/fwa match`. */
function shouldRedirectToFwaMatchForMailGateReason(
  reason: string | null | undefined,
): boolean {
  return reason === INFERRED_MATCHTYPE_MAIL_BLOCK_REASON;
}

type FwaMailBlockedSendReason =
  | "match_type"
  | "outcome"
  | "war_identity"
  | "permissions"
  | "duplicate_mail";

/** Purpose: emit bounded reason-code telemetry for every user-visible mail-send block. */
function logFwaMailBlockedSend(params: {
  stage: string;
  reason: FwaMailBlockedSendReason;
  guildId: string | null | undefined;
  clanTag: string | null | undefined;
  userId?: string | null;
}): void {
  console.info(
    `[fwa-mail-gate] stage=${params.stage} reason=${params.reason} guild=${params.guildId ?? "none"} clan=#${params.clanTag ? normalizeTag(params.clanTag) : "unknown"} user=${params.userId ?? "unknown"}`,
  );
}

/** Purpose: map shared mail-gate text to the bounded send-block telemetry taxonomy. */
function getFwaMailBlockedSendReason(
  reason: string | null | undefined,
): FwaMailBlockedSendReason | null {
  if (reason === INFERRED_MATCHTYPE_MAIL_BLOCK_REASON) return "match_type";
  if (reason === UNRESOLVED_FWA_OUTCOME_MAIL_BLOCK_REASON) return "outcome";
  if (reason === UP_TO_DATE_MAIL_BLOCK_REASON) return "duplicate_mail";
  return null;
}

function logFwaMatchTelemetry(event: string, detail: string): void {
  console.log(`[telemetry-fwa-match] event=${event} ${detail}`);
}

type MatchTypeResolutionLogStage =
  "mail_embed" | "alliance_view" | "single_view";

/** Purpose: build stable match-type log identity for one clan+war+stage. */
function buildMatchTypeResolutionLogIdentity(params: {
  stage: MatchTypeResolutionLogStage;
  clanTag: string;
  warId: number | null | undefined;
}): string {
  const warIdText =
    params.warId !== null &&
    params.warId !== undefined &&
    Number.isFinite(params.warId)
      ? String(Math.trunc(params.warId))
      : "unknown";
  return `matchtype|stage=${params.stage}|clan=${normalizeTag(params.clanTag)}|war=${warIdText}`;
}

/** Purpose: build match-type state signature used for steady-state info suppression. */
function buildMatchTypeResolutionLogSignature(params: {
  source: MatchTypeResolutionSource;
  matchType: "FWA" | "BL" | "MM" | "SKIP";
  inferred: boolean;
  confirmed: boolean;
}): string {
  return `source=${params.source}|match_type=${params.matchType}|inferred=${params.inferred ? "1" : "0"}|confirmed=${params.confirmed ? "1" : "0"}`;
}

/** Purpose: emit info only when match-type state changes for the same clan+war+stage identity. */
function resolveMatchTypeResolutionLogLevel(params: {
  stage: MatchTypeResolutionLogStage;
  clanTag: string;
  warId: number | null | undefined;
  source: MatchTypeResolutionSource;
  matchType: "FWA" | "BL" | "MM" | "SKIP";
  inferred: boolean;
  confirmed: boolean;
}): "info" | "debug" {
  return resolveSteadyStateLogLevel({
    gate: fwaMatchTypeResolutionLogGate,
    identity: buildMatchTypeResolutionLogIdentity({
      stage: params.stage,
      clanTag: params.clanTag,
      warId: params.warId,
    }),
    signature: buildMatchTypeResolutionLogSignature({
      source: params.source,
      matchType: params.matchType,
      inferred: params.inferred,
      confirmed: params.confirmed,
    }),
  });
}

/** Purpose: build stable routine blocked-fetch identity for one guild+clan+fetch reason. */
function buildRoutineBlockedPointsFetchLogIdentity(params: {
  guildId: string;
  clanTag: string;
  fetchReason: PointsApiFetchReason;
}): string {
  return `points_skip|guild=${params.guildId}|clan=${normalizeTag(params.clanTag)}|fetch_reason=${params.fetchReason}`;
}

/** Purpose: build routine blocked-fetch state signature for steady-state suppression. */
function buildRoutineBlockedPointsFetchLogSignature(params: {
  outcome: PollerPointsFetchDecision["outcome"];
  decisionCode: PollerPointsFetchDecision["decisionCode"];
}): string {
  return `outcome=${params.outcome}|code=${params.decisionCode}`;
}

/** Purpose: emit info only when routine blocked-fetch state changes for one guild+clan reason. */
function resolveRoutineBlockedPointsFetchSkipLogLevel(params: {
  guildId: string;
  clanTag: string;
  fetchReason: PointsApiFetchReason;
  outcome: PollerPointsFetchDecision["outcome"];
  decisionCode: PollerPointsFetchDecision["decisionCode"];
}): "info" | "debug" {
  return resolveSteadyStateLogLevel({
    gate: fwaRoutinePointsSkipLogGate,
    identity: buildRoutineBlockedPointsFetchLogIdentity({
      guildId: params.guildId,
      clanTag: params.clanTag,
      fetchReason: params.fetchReason,
    }),
    signature: buildRoutineBlockedPointsFetchLogSignature({
      outcome: params.outcome,
      decisionCode: params.decisionCode,
    }),
  });
}

/** Purpose: clear in-memory steady-state log trackers for deterministic tests. */
function resetFwaSteadyStateLogTrackers(): void {
  fwaMatchTypeResolutionLogGate.clear();
  fwaRoutinePointsSkipLogGate.clear();
  fwaMailOutcomeResolutionLogGate.clear();
}

type FwaMailOutcomeSource =
  | "confirmed_current_war"
  | "validated_current_website"
  | "safe_persisted_projection"
  | "unresolved";

/** Purpose: emit one bounded diagnostic when the active FWA mail outcome source changes. */
function logFwaMailOutcomeResolution(params: {
  stage: "overview" | "mail_embed";
  guildId: string | null | undefined;
  clanTag: string;
  opponentTag: string | null | undefined;
  warId: string | number | null | undefined;
  syncNumber: number | null | undefined;
  source: FwaMailOutcomeSource;
  outcome: "WIN" | "LOSE" | "UNKNOWN";
}): void {
  const identity = `fwa-mail-outcome|stage=${params.stage}|guild=${params.guildId ?? "none"}|clan=${normalizeTag(params.clanTag)}|war=${normalizeWarIdText(params.warId) ?? "unknown"}`;
  const signature = `source=${params.source}|outcome=${params.outcome}|sync=${params.syncNumber ?? "unknown"}|opponent=${normalizeTag(String(params.opponentTag ?? ""))}`;
  const level = resolveSteadyStateLogLevel({
    gate: fwaMailOutcomeResolutionLogGate,
    identity,
    signature,
  });
  const line = `[fwa-mail-outcome] stage=${params.stage} guild=${params.guildId ?? "none"} clan=#${normalizeTag(params.clanTag)} opponent=#${normalizeTag(String(params.opponentTag ?? "")) || "unknown"} war_id=${normalizeWarIdText(params.warId) ?? "unknown"} sync=${params.syncNumber ?? "unknown"} source=${params.source} outcome=${params.outcome}`;
  if (level === "info") console.info(line);
  else console.debug(line);
}

/** Purpose: emit structured logs for match-type source/inference/confirmation decisions. */
function logMatchTypeResolution(params: {
  stage: MatchTypeResolutionLogStage;
  clanTag: string;
  opponentTag: string | null;
  warId: number | null | undefined;
  source: MatchTypeResolutionSource;
  matchType: "FWA" | "BL" | "MM" | "SKIP";
  inferred: boolean;
  confirmed: boolean;
}): void {
  const warIdText =
    params.warId !== null &&
    params.warId !== undefined &&
    Number.isFinite(params.warId)
      ? String(Math.trunc(params.warId))
      : "unknown";
  const opponent = normalizeTag(String(params.opponentTag ?? ""));
  const line = `[fwa-matchtype] stage=${params.stage} clan=#${normalizeTag(params.clanTag)} opponent=${opponent ? `#${opponent}` : "unknown"} war_id=${warIdText} source=${params.source} match_type=${params.matchType} inferred=${params.inferred ? "1" : "0"} confirmed=${params.confirmed ? "1" : "0"}`;
  const logLevel = resolveMatchTypeResolutionLogLevel({
    stage: params.stage,
    clanTag: params.clanTag,
    warId: params.warId,
    source: params.source,
    matchType: params.matchType,
    inferred: params.inferred,
    confirmed: params.confirmed,
  });
  if (logLevel === "info") {
    console.info(line);
    return;
  }
  console.debug(line);
}

type MatchView = {
  embed: EmbedBuilder;
  copyText: string;
  matchTypeAction?: { tag: string; currentType: "FWA" | "BL" | "MM" } | null;
  matchTypeCurrent?: "FWA" | "BL" | "MM" | "SKIP" | null;
  inferredMatchType?: boolean;
  outcomeAction?: { tag: string; currentOutcome: "WIN" | "LOSE" } | null;
  syncAction?: {
    tag: string;
    siteMatchType: "FWA" | "BL" | "MM" | null;
    siteFwaPoints: number | null;
    siteOpponentFwaPoints: number | null;
    siteOutcome: "WIN" | "LOSE" | null;
    siteSyncNumber: number | null;
  } | null;
  clanName?: string;
  clanTag?: string;
  mailStatusEmoji?: string;
  mailAction?: { tag: string; enabled: boolean; reason: string | null };
  skipSyncAction?: { tag: string } | null;
  undoSkipSyncAction?: { tag: string; syncToken: string } | null;
  lifecycleStatus?: WarMailLifecycleNormalizedStatus;
  hasMailChannel?: boolean;
  liveRevisionFields?: MatchRevisionFields | null;
  confirmedRevisionBaseline?: MatchRevisionFields | null;
  effectiveRevisionFields?: MatchRevisionFields | null;
  appliedDraftRevision?: MatchRevisionFields | null;
  draftDiffersFromBaseline?: boolean;
  projectedFwaOutcome?: "WIN" | "LOSE" | null;
  /** War this view was rendered for; match-state buttons act only on that war. */
  warToken?: string | null;
};

type MatchRevisionFields = {
  warId: string | null;
  opponentTag: string | null;
  matchType: "FWA" | "BL" | "MM" | "UNKNOWN";
  expectedOutcome: "WIN" | "LOSE" | "UNKNOWN" | null;
};

type FwaMatchCopyPayload = {
  userId: string;
  guildId: string | null;
  includePostButton: boolean;
  allianceView: MatchView;
  allianceViewIsScoped: boolean;
  singleViews: Record<string, MatchView>;
  currentScope: "alliance" | "single";
  currentTag: string | null;
  revisionDraftByTag: Record<string, MatchRevisionFields>;
  mailGateResumeTag?: string | null;
};

type FwaMailPreviewPayload = {
  userId: string;
  guildId: string;
  tag: string;
  sourceMatchPayloadKey?: string;
  sourceChannelId?: string;
  sourceMessageId?: string;
  sourceShowMode?: "embed" | "copy";
  revisionOverride?: MatchRevisionFields | null;
};

type FwaComplianceViewPayload = {
  userId: string;
  guildId: string;
  clanName: string;
  clanTag: string;
  isFwa: boolean;
  warPlanText: string | null;
  warId: number | null;
  expectedOutcome: "WIN" | "LOSE" | null;
  fwaWinGateConfig: {
    nonMirrorTripleMinClanStars: number;
    allBasesOpenHoursLeft: number;
  } | null;
  warStartTime: Date | null;
  warEndTime: Date | null;
  participantsCount: number;
  attacksCount: number;
  missedBoth: WarComplianceIssue[];
  notFollowingPlan: WarComplianceIssue[];
  activeView: FwaComplianceActiveView;
  mainPage: number;
  missedPage: number;
};

const fwaMatchCopyPayloads = new Map<string, FwaMatchCopyPayload>();
const fwaMailPreviewPayloads = new Map<string, FwaMailPreviewPayload>();
const fwaComplianceViewPayloads = new Map<string, FwaComplianceViewPayload>();
const fwaBaseSwapSplitPostPayloads = new Map<
  string,
  FwaBaseSwapSplitPostPayload
>();
const fwaMailPollers = new Map<string, ReturnType<typeof setInterval>>();
const pointsSnapshotCache = new Map<string, PointsSnapshotCacheEntry>();
const pointsSnapshotInFlight = new Map<string, Promise<PointsSnapshot>>();
const fwaMatchTypeResolutionLogGate = new SteadyStateLogGate();
const fwaRoutinePointsSkipLogGate = new SteadyStateLogGate();
const fwaMailOutcomeResolutionLogGate = new SteadyStateLogGate();

export function setFwaBaseSwapSplitPostPayloadForTest(
  key: string,
  payload: FwaBaseSwapSplitPostPayload,
): void {
  fwaBaseSwapSplitPostPayloads.set(key, payload);
}

export function clearFwaBaseSwapSplitPostPayloadsForTest(): void {
  fwaBaseSwapSplitPostPayloads.clear();
}

export function setFwaMatchCopyPayloadForTest(
  key: string,
  payload: FwaMatchCopyPayload | null,
): void {
  const normalizedKey = String(key ?? "").trim();
  if (!normalizedKey) return;
  if (!payload) {
    fwaMatchCopyPayloads.delete(normalizedKey);
    return;
  }
  fwaMatchCopyPayloads.set(normalizedKey, payload);
}

export function clearFwaMatchCopyPayloadsForTest(): void {
  fwaMatchCopyPayloads.clear();
}

/** Purpose: normalize any war id input to a comparable string key. */
function normalizeWarIdText(
  warId: string | number | null | undefined,
): string | null {
  if (typeof warId === "number" && Number.isFinite(warId)) {
    return String(Math.trunc(warId));
  }
  const text = String(warId ?? "").trim();
  if (!text) return null;
  const numeric = Number(text);
  if (!Number.isFinite(numeric)) return null;
  return String(Math.trunc(numeric));
}

/** Purpose: coerce revision fields into a canonical mail-defining comparison shape. */
function normalizeRevisionFields(
  value: MatchRevisionFields | null | undefined,
): MatchRevisionFields | null {
  if (!value) return null;
  const warId = normalizeWarIdText(value.warId);
  const opponentTag = normalizeTag(String(value.opponentTag ?? ""));
  if (!warId || !opponentTag) return null;
  const matchType =
    value.matchType === "FWA" ||
    value.matchType === "BL" ||
    value.matchType === "MM"
      ? value.matchType
      : "UNKNOWN";
  const expectedOutcome =
    matchType === "FWA"
      ? value.expectedOutcome === "WIN" || value.expectedOutcome === "LOSE"
        ? value.expectedOutcome
        : "UNKNOWN"
      : null;
  return {
    warId,
    opponentTag,
    matchType,
    expectedOutcome,
  };
}

/** Purpose: compare mail-defining revision fields while ignoring unrelated dynamic values. */
function areRevisionFieldsEqual(
  left: MatchRevisionFields | null | undefined,
  right: MatchRevisionFields | null | undefined,
): boolean {
  const normalizedLeft = normalizeRevisionFields(left);
  const normalizedRight = normalizeRevisionFields(right);
  if (!normalizedLeft || !normalizedRight) return false;
  return (
    normalizedLeft.warId === normalizedRight.warId &&
    normalizedLeft.opponentTag === normalizedRight.opponentTag &&
    normalizedLeft.matchType === normalizedRight.matchType &&
    normalizedLeft.expectedOutcome === normalizedRight.expectedOutcome
  );
}

/** Purpose: scope a payload draft to the active war/opponent identity. */
function resolveScopedDraftRevision(params: {
  draft: MatchRevisionFields | null | undefined;
  liveFields: MatchRevisionFields | null | undefined;
}): MatchRevisionFields | null {
  const normalizedDraft = normalizeRevisionFields(params.draft);
  const normalizedLive = normalizeRevisionFields(params.liveFields);
  if (!normalizedDraft || !normalizedLive) return null;
  if (
    normalizedDraft.warId !== normalizedLive.warId ||
    normalizedDraft.opponentTag !== normalizedLive.opponentTag
  ) {
    return null;
  }
  return normalizedDraft;
}

/** Purpose: build a canonical live mail-defining snapshot for current war identity. */
function buildLiveRevisionFields(params: {
  warId: number | string | null | undefined;
  opponentTag: string;
  matchType: "FWA" | "BL" | "MM" | "UNKNOWN";
  expectedOutcome: "WIN" | "LOSE" | "UNKNOWN" | null;
}): MatchRevisionFields | null {
  return normalizeRevisionFields({
    warId: normalizeWarIdText(params.warId),
    opponentTag: normalizeTag(params.opponentTag),
    matchType: params.matchType,
    expectedOutcome: params.expectedOutcome,
  });
}

type FwaMailSendClaimKeyInput = {
  guildId: string;
  clanTag: string;
  warId: number;
  warStartTime: Date;
  opponentTag: string;
  revision: MatchRevisionFields | null;
};

/** Purpose: derive one canonical active-war mail send key that ignores ping state and UI-only differences. */
function buildFwaMailSendClaimKey(
  input: FwaMailSendClaimKeyInput,
): string | null {
  const guildId = String(input.guildId ?? "").trim();
  const clanTag = normalizeTag(input.clanTag);
  const warId =
    Number.isFinite(input.warId) && Math.trunc(input.warId) > 0
      ? Math.trunc(input.warId)
      : null;
  const warStartTimeMs =
    input.warStartTime instanceof Date &&
    Number.isFinite(input.warStartTime.getTime())
      ? input.warStartTime.getTime()
      : null;
  const opponentTag = normalizeTag(String(input.opponentTag ?? ""));
  const revision = normalizeRevisionFields(input.revision);
  if (
    !guildId ||
    !clanTag ||
    warId === null ||
    warId <= 0 ||
    warStartTimeMs === null ||
    !opponentTag ||
    !revision
  ) {
    return null;
  }
  const canonical = JSON.stringify({
    guildId,
    clanTag,
    warId,
    warStartTimeMs,
    opponentTag,
    revision,
  });
  return `wml:${createHash("sha256").update(canonical).digest("hex")}`;
}

export const buildFwaMailSendClaimKeyForTest = buildFwaMailSendClaimKey;

/** Purpose: derive confirmed active-war revision baseline from persisted sync/lifecycle owners. */
function resolveConfirmedRevisionBaseline(params: {
  syncRow: {
    warId: string | null;
    opponentTag: string;
    lastKnownMatchType: string | null;
    lastKnownOutcome: string | null;
    isFwa: boolean | null;
    confirmedByClanMail: boolean;
  } | null;
  mailConfig: Pick<
    MatchMailConfig,
    "lastWarId" | "lastOpponentTag" | "lastMatchType" | "lastExpectedOutcome"
  > | null;
  liveFields: MatchRevisionFields | null;
  lifecycleStatus: WarMailLifecycleNormalizedStatus;
}): MatchRevisionFields | null {
  const normalizedLive = normalizeRevisionFields(params.liveFields);
  if (!normalizedLive) return null;
  if (params.syncRow?.confirmedByClanMail) {
    const matchType =
      params.syncRow.lastKnownMatchType === "FWA" ||
      params.syncRow.lastKnownMatchType === "BL" ||
      params.syncRow.lastKnownMatchType === "MM"
        ? params.syncRow.lastKnownMatchType
        : params.syncRow.isFwa === true
          ? "FWA"
          : "UNKNOWN";
    const knownOutcome =
      params.syncRow.lastKnownOutcome === "WIN" ||
      params.syncRow.lastKnownOutcome === "LOSE" ||
      params.syncRow.lastKnownOutcome === "UNKNOWN"
        ? params.syncRow.lastKnownOutcome
        : null;
    const syncCandidate = normalizeRevisionFields({
      warId: normalizeWarIdText(params.syncRow.warId) ?? normalizedLive.warId,
      opponentTag: params.syncRow.opponentTag,
      matchType,
      expectedOutcome: knownOutcome,
    });
    if (
      syncCandidate &&
      syncCandidate.warId === normalizedLive.warId &&
      syncCandidate.opponentTag === normalizedLive.opponentTag
    ) {
      return syncCandidate;
    }
  }

  if (params.lifecycleStatus === "posted") {
    const mailConfigCandidate = resolveRevisionBaselineFromMailConfig(
      params.mailConfig,
    );
    if (
      mailConfigCandidate &&
      mailConfigCandidate.warId === normalizedLive.warId &&
      mailConfigCandidate.opponentTag === normalizedLive.opponentTag
    ) {
      return mailConfigCandidate;
    }
  }
  return null;
}

/** Purpose: normalize tracked-clan mail-config baseline as a fallback when no sync checkpoint exists. */
function resolveRevisionBaselineFromMailConfig(
  mailConfig:
    | Pick<
        MatchMailConfig,
        | "lastWarId"
        | "lastOpponentTag"
        | "lastMatchType"
        | "lastExpectedOutcome"
      >
    | null
    | undefined,
): MatchRevisionFields | null {
  const warId = normalizeWarIdText(mailConfig?.lastWarId ?? null);
  const opponentTag = normalizeTag(String(mailConfig?.lastOpponentTag ?? ""));
  if (!warId || !opponentTag) return null;
  const matchType =
    mailConfig?.lastMatchType === "FWA" ||
    mailConfig?.lastMatchType === "BL" ||
    mailConfig?.lastMatchType === "MM"
      ? mailConfig.lastMatchType
      : "UNKNOWN";
  const expectedOutcome =
    matchType === "FWA"
      ? mailConfig?.lastExpectedOutcome === "WIN" ||
        mailConfig?.lastExpectedOutcome === "LOSE"
        ? mailConfig.lastExpectedOutcome
        : "UNKNOWN"
      : null;
  return normalizeRevisionFields({
    warId,
    opponentTag,
    matchType,
    expectedOutcome,
  });
}

/** Purpose: normalize posted mail-defining fields from a ClanPointsSync row. */
function resolvePostedRevisionFromSyncRow(
  syncRow: {
    lastKnownMatchType: string | null;
    lastKnownOutcome: string | null;
    isFwa: boolean | null;
  } | null,
): {
  matchType: "FWA" | "BL" | "MM" | "UNKNOWN";
  expectedOutcome: "WIN" | "LOSE" | "UNKNOWN" | null;
} | null {
  if (!syncRow) return null;
  const matchType =
    syncRow.lastKnownMatchType === "FWA" ||
    syncRow.lastKnownMatchType === "BL" ||
    syncRow.lastKnownMatchType === "MM"
      ? syncRow.lastKnownMatchType
      : syncRow.isFwa === true
        ? "FWA"
        : "UNKNOWN";
  const expectedOutcome =
    matchType === "FWA"
      ? syncRow.lastKnownOutcome === "WIN" ||
        syncRow.lastKnownOutcome === "LOSE"
        ? syncRow.lastKnownOutcome
        : "UNKNOWN"
      : null;
  return { matchType, expectedOutcome };
}

/** Purpose: compute effective revision state using draft-over-baseline precedence. */
function resolveEffectiveRevisionState(params: {
  liveFields: MatchRevisionFields | null;
  confirmedBaseline: MatchRevisionFields | null;
  draft: MatchRevisionFields | null;
}): {
  baseline: MatchRevisionFields | null;
  effective: MatchRevisionFields | null;
  appliedDraft: MatchRevisionFields | null;
  draftDiffersFromBaseline: boolean;
} {
  const baseline =
    normalizeRevisionFields(params.confirmedBaseline) ??
    normalizeRevisionFields(params.liveFields);
  const scopedDraft = resolveScopedDraftRevision({
    draft: params.draft,
    liveFields: params.liveFields,
  });
  const draftDiffersFromBaseline = Boolean(
    scopedDraft && baseline && !areRevisionFieldsEqual(scopedDraft, baseline),
  );
  const appliedDraft = draftDiffersFromBaseline ? scopedDraft : null;
  return {
    baseline,
    effective:
      appliedDraft ?? baseline ?? normalizeRevisionFields(params.liveFields),
    appliedDraft,
    draftDiffersFromBaseline,
  };
}

/** Purpose: derive mail-send blocking reason with posted baseline-vs-draft rules. */
function getMailBlockedReasonFromRevisionState(params: {
  inferredMatchType: boolean;
  hasMailChannel: boolean;
  mailStatus: WarMailLifecycleNormalizedStatus;
  appliedDraft: MatchRevisionFields | null;
  draftDiffersFromBaseline: boolean;
  hasConfirmedBaseline: boolean;
  effectiveMatchType: MatchRevisionFields["matchType"];
  effectiveExpectedOutcome: MatchRevisionFields["expectedOutcome"];
}): string | null {
  if (!params.hasMailChannel) {
    return "Mail channel is not configured. Use /clan configure with a mail channel.";
  }
  if (params.inferredMatchType) {
    return INFERRED_MATCHTYPE_MAIL_BLOCK_REASON;
  }
  if (
    params.effectiveMatchType === "FWA" &&
    params.effectiveExpectedOutcome !== "WIN" &&
    params.effectiveExpectedOutcome !== "LOSE"
  ) {
    return UNRESOLVED_FWA_OUTCOME_MAIL_BLOCK_REASON;
  }
  if (params.mailStatus === "posted") {
    if (!params.hasConfirmedBaseline) return null;
    if (params.appliedDraft && params.draftDiffersFromBaseline) return null;
    return UP_TO_DATE_MAIL_BLOCK_REASON;
  }
  return null;
}

/** Purpose: avoid duplicate inferred-warning rendering when shared mail gate already emits the same reason. */
function buildInferredMatchWarningLines(params: {
  inferredMatchType: boolean;
  mailBlockedReason: string | null | undefined;
  includeSpacer?: boolean;
}): string[] {
  if (!params.inferredMatchType) return [];
  if (params.mailBlockedReason === INFERRED_MATCHTYPE_MAIL_BLOCK_REASON) {
    return [];
  }
  if (params.includeSpacer) {
    return [MATCHTYPE_WARNING_LEGEND, "\u200B"];
  }
  return [MATCHTYPE_WARNING_LEGEND];
}

/** Purpose: keep inferred-match warnings visible until the user explicitly applies a draft/confirmation. */
function shouldDisplayInferredMatchType(params: {
  inferredMatchType: boolean;
  appliedDraft: MatchRevisionFields | null | undefined;
}): boolean {
  return Boolean(
    params.inferredMatchType && !normalizeRevisionFields(params.appliedDraft),
  );
}

/** Purpose: return the persisted baseline used when evaluating whether a draft is a true revision. */
type MatchRevisionViewFields = Pick<
  MatchView,
  | "confirmedRevisionBaseline"
  | "liveRevisionFields"
  | "effectiveRevisionFields"
  | "appliedDraftRevision"
>;

function getRevisionBaselineForView(
  view: MatchRevisionViewFields,
): MatchRevisionFields | null {
  return (
    normalizeRevisionFields(view.confirmedRevisionBaseline) ??
    normalizeRevisionFields(view.liveRevisionFields)
  );
}

/** Purpose: return the currently effective revision snapshot for the rendered single view. */
function getEffectiveRevisionForView(
  view: MatchRevisionViewFields,
): MatchRevisionFields | null {
  return (
    normalizeRevisionFields(view.appliedDraftRevision) ??
    normalizeRevisionFields(view.effectiveRevisionFields) ??
    getRevisionBaselineForView(view)
  );
}

/** Purpose: normalize outcome-like values to WIN/LOSE only for FWA-effective comparisons. */
function toWinLoseOutcome(
  value: "WIN" | "LOSE" | "UNKNOWN" | null | undefined,
): "WIN" | "LOSE" | null {
  if (value === "WIN" || value === "LOSE") return value;
  return null;
}

/** Purpose: resolve displayed FWA expected outcome with draft-explicit precedence and projection fallback. */
function resolveEffectiveFwaOutcome(params: {
  matchType: "FWA" | "BL" | "MM" | "SKIP" | "UNKNOWN" | null | undefined;
  explicitOutcome: "WIN" | "LOSE" | "UNKNOWN" | null | undefined;
  projectedOutcome: "WIN" | "LOSE" | "UNKNOWN" | null | undefined;
}): "WIN" | "LOSE" | "UNKNOWN" | null {
  if (params.matchType !== "FWA") return null;
  return (
    toWinLoseOutcome(params.explicitOutcome) ??
    toWinLoseOutcome(params.projectedOutcome) ??
    "UNKNOWN"
  );
}

/** Purpose: discard inferred/materialized CurrentWar outcomes before applying fresh FWA projection evidence. */
function resolveFwaOutcomeFromCurrentWarState(params: {
  matchType: "FWA" | "BL" | "MM" | "SKIP" | "UNKNOWN" | null | undefined;
  currentWarOutcome: "WIN" | "LOSE" | "UNKNOWN" | null | undefined;
  currentWarOutcomeConfirmed: boolean;
  projectedOutcome: "WIN" | "LOSE" | null | undefined;
}): "WIN" | "LOSE" | null {
  const resolved = resolveFwaOutcomeFromPreparedEvidence({
    matchType: params.matchType,
    currentOutcome: params.currentWarOutcome,
    currentOutcomeConfirmed: params.currentWarOutcomeConfirmed,
    projectedOutcome: params.projectedOutcome,
  });
  return resolved === "WIN" || resolved === "LOSE" ? resolved : null;
}

/** Purpose: keep single-clan `/fwa match` color aligned to the exact effective state shown in the card. */
function resolveSingleClanMatchEmbedColor(params: {
  effectiveMatchType: WarMailMatchType;
  effectiveExpectedOutcome: WarMailExpectedOutcome;
}): number {
  return resolveWarMailEmbedColor({
    matchType: params.effectiveMatchType,
    expectedOutcome: params.effectiveExpectedOutcome,
  });
}

/** Purpose: evaluate mismatch warnings from the effective state currently shown in the view. */
function buildEffectiveMatchMismatchWarnings(params: {
  siteUpdated: boolean;
  effectiveMatchType:
    "FWA" | "BL" | "MM" | "SKIP" | "UNKNOWN" | null | undefined;
  effectiveExpectedOutcome: "WIN" | "LOSE" | "UNKNOWN" | null | undefined;
  projectedOutcome: "WIN" | "LOSE" | null | undefined;
  opponentActiveFwaEvidence: boolean | null | undefined;
}): { outcomeMismatch: string | null; matchTypeVsFwaMismatch: string | null } {
  if (!params.siteUpdated) {
    return { outcomeMismatch: null, matchTypeVsFwaMismatch: null };
  }
  const effectiveMatchType =
    params.effectiveMatchType === "FWA" ||
    params.effectiveMatchType === "BL" ||
    params.effectiveMatchType === "MM"
      ? params.effectiveMatchType
      : null;
  if (!effectiveMatchType) {
    return { outcomeMismatch: null, matchTypeVsFwaMismatch: null };
  }
  const outcomeMismatch =
    effectiveMatchType === "FWA"
      ? buildOutcomeMismatchWarning(
          toWinLoseOutcome(params.effectiveExpectedOutcome),
          toWinLoseOutcome(params.projectedOutcome),
        )
      : null;
  const matchTypeVsFwaMismatch =
    (effectiveMatchType === "BL" || effectiveMatchType === "MM") &&
    params.opponentActiveFwaEvidence === true
      ? ":warning: Points site reports Active FWA: YES but match type is BL/MM"
      : null;
  return { outcomeMismatch, matchTypeVsFwaMismatch };
}

/** Purpose: resolve whether current-war opponent evidence explicitly reports Active FWA yes/no. */
function resolveOpponentActiveFwaEvidence(params: {
  opponentActiveFwa: boolean | null | undefined;
  opponentNotFound: boolean | null | undefined;
  resolutionSource: MatchTypeResolutionSource | null | undefined;
}): boolean | null {
  if (params.opponentNotFound === true) return null;
  if (params.resolutionSource === "live_points_active_fwa_yes") return true;
  if (params.resolutionSource === "live_points_active_fwa_no") return false;
  if (params.opponentActiveFwa === true || params.opponentActiveFwa === false) {
    return params.opponentActiveFwa;
  }
  return null;
}

/** Purpose: detect alliance-only low-confidence evidence scenarios where mismatch bullets should be hidden. */
function isLowConfidenceAllianceMismatchScenario(params: {
  siteUpdated: boolean;
  opponentNotFound: boolean;
  opponentActiveFwaEvidence: boolean | null | undefined;
  resolutionSource: MatchTypeResolutionSource | null | undefined;
}): boolean {
  if (!params.siteUpdated) return true;
  if (params.opponentNotFound) return true;
  if (params.resolutionSource === "live_points_winner_box_not_marked_fwa")
    return true;
  return (
    params.opponentActiveFwaEvidence !== true &&
    params.opponentActiveFwaEvidence !== false
  );
}

/** Purpose: build next draft when a user chooses a different match type. */
function buildDraftFromMatchTypeSelection(params: {
  view: MatchView;
  targetType: "FWA" | "BL" | "MM";
}): MatchRevisionFields | null {
  const baseline = getRevisionBaselineForView(params.view);
  const effective = getEffectiveRevisionForView(params.view);
  if (!baseline || !effective) return null;
  const nextDraft = normalizeRevisionFields({
    ...effective,
    matchType: params.targetType,
    expectedOutcome: resolveEffectiveFwaOutcome({
      matchType: params.targetType,
      explicitOutcome: effective.expectedOutcome,
      projectedOutcome: params.view.projectedFwaOutcome ?? null,
    }),
  });
  if (!nextDraft || areRevisionFieldsEqual(nextDraft, baseline)) return null;
  return nextDraft;
}

type ActiveWarMatchInferenceOptions = {
  currentWarState?: "preparation" | "inWar" | "notInWar" | null;
  currentWarClanAttacksUsed?: number | null;
  currentWarClanStars?: number | null;
  currentWarOpponentStars?: number | null;
};

/** Purpose: pass only battle-relevant active-war evidence into shared BL/MM inference. */
function buildActiveWarMatchInferenceOptions(params: {
  warState: WarStateForSync | null | undefined;
  clanAttacksUsed?: number | null | undefined;
  clanStars?: number | null | undefined;
  opponentStars?: number | null | undefined;
}): ActiveWarMatchInferenceOptions {
  const normalizeFiniteInt = (
    value: number | null | undefined,
  ): number | null =>
    value !== null && value !== undefined && Number.isFinite(value)
      ? Math.trunc(value)
      : null;
  return {
    currentWarState: params.warState ?? null,
    currentWarClanAttacksUsed: normalizeFiniteInt(params.clanAttacksUsed),
    currentWarClanStars: normalizeFiniteInt(params.clanStars),
    currentWarOpponentStars: normalizeFiniteInt(params.opponentStars),
  };
}

type MatchTypeSelectionResolution = {
  draft: MatchRevisionFields | null;
  explicitConfirmation: {
    matchType: "FWA" | "BL" | "MM";
    expectedOutcome: "WIN" | "LOSE" | "UNKNOWN" | null;
  } | null;
};

/** Purpose: treat inferred match-type selections as explicit confirmation; use drafts only for already-confirmed states. */
function resolveMatchTypeSelection(params: {
  view: MatchView;
  targetType: "FWA" | "BL" | "MM";
}): MatchTypeSelectionResolution {
  const currentType = params.view.matchTypeCurrent;
  const effective = getEffectiveRevisionForView(params.view);
  if (params.view.inferredMatchType) {
    return {
      draft: null,
      explicitConfirmation: {
        matchType: params.targetType,
        expectedOutcome:
          params.targetType === "FWA"
            ? (effective?.expectedOutcome ?? "UNKNOWN")
            : null,
      },
    };
  }
  const draft = buildDraftFromMatchTypeSelection(params);
  if (draft) {
    return { draft, explicitConfirmation: null };
  }
  return { draft: null, explicitConfirmation: null };
}

/** Purpose: build next draft when a user toggles expected outcome for an FWA revision. */
function buildDraftFromOutcomeToggle(params: {
  view: MatchView;
  currentOutcome: "WIN" | "LOSE";
}): MatchRevisionFields | null {
  const baseline = getRevisionBaselineForView(params.view);
  const effective = getEffectiveRevisionForView(params.view);
  if (!baseline || !effective || effective.matchType !== "FWA") return null;
  const nextOutcome = params.currentOutcome === "WIN" ? "LOSE" : "WIN";
  const nextDraft = normalizeRevisionFields({
    ...effective,
    matchType: "FWA",
    expectedOutcome: nextOutcome,
  });
  if (!nextDraft || areRevisionFieldsEqual(nextDraft, baseline)) return null;
  return nextDraft;
}

/** Purpose: build a same-war revision when a leader explicitly chooses WIN or LOSE from UNKNOWN. */
function buildDraftFromOutcomeSelection(params: {
  view: MatchRevisionViewFields;
  selectedOutcome: "WIN" | "LOSE";
}): MatchRevisionFields | null {
  const baseline = getRevisionBaselineForView(params.view);
  const effective = getEffectiveRevisionForView(params.view);
  if (!baseline || !effective || effective.matchType !== "FWA") return null;
  const nextDraft = normalizeRevisionFields({
    ...effective,
    matchType: "FWA",
    expectedOutcome: params.selectedOutcome,
  });
  if (!nextDraft || areRevisionFieldsEqual(nextDraft, baseline)) return null;
  return nextDraft;
}

async function rebuildTrackedPayloadForTag(
  payload: FwaMatchCopyPayload,
  guildId: string | null,
  tag: string,
  client?: Client | null,
): Promise<FwaMatchCopyPayload | null> {
  if (!guildId) return null;
  const settings = new SettingsService();
  const sourceSync = await getSourceOfTruthSync(settings, guildId);
  const cocService = new CoCService();
  const warLookupCache: WarLookupCache = new Map();
  const scopedOverview = await buildTrackedMatchOverview(
    cocService,
    sourceSync,
    guildId,
    warLookupCache,
    client ?? null,
    {
      onlyClanTags: [tag],
      includeActualSheet: false,
      revisionDraftByTag: payload.revisionDraftByTag,
    },
  );
  const trackedSingleView = scopedOverview.singleViews[tag];
  if (!trackedSingleView) return null;
  const allianceFields = [...(payload.allianceView.embed.data.fields ?? [])];
  const scopedField =
    (scopedOverview.embed.data.fields ?? []).find((field) =>
      String(field.name ?? "").includes(`(#${tag})`),
    ) ?? (scopedOverview.embed.data.fields ?? [])[0];
  if (scopedField) {
    const index = allianceFields.findIndex((field) =>
      String(field.name ?? "").includes(`(#${tag})`),
    );
    if (index >= 0) {
      allianceFields[index] = scopedField;
    } else {
      allianceFields.push(scopedField);
    }
  }
  const nextAllianceEmbed = EmbedBuilder.from(payload.allianceView.embed);
  if (allianceFields.length > 0) {
    nextAllianceEmbed.setFields(allianceFields);
  }
  const nextRevisionDraftByTag = { ...payload.revisionDraftByTag };
  if (
    trackedSingleView.appliedDraftRevision &&
    trackedSingleView.draftDiffersFromBaseline
  ) {
    nextRevisionDraftByTag[tag] = trackedSingleView.appliedDraftRevision;
  } else {
    delete nextRevisionDraftByTag[tag];
  }
  return {
    ...payload,
    guildId,
    allianceView: {
      ...payload.allianceView,
      embed: nextAllianceEmbed,
    },
    singleViews: {
      ...payload.singleViews,
      [tag]: trackedSingleView,
    },
    revisionDraftByTag: nextRevisionDraftByTag,
    currentScope: "single",
    currentTag: tag,
  };
}

function applyMailGateResumeStateToPayload(
  payload: FwaMatchCopyPayload,
  tag: string,
): FwaMatchCopyPayload {
  const normalizedTag = normalizeTag(tag);
  return {
    ...payload,
    currentScope: "single",
    currentTag: normalizedTag,
    mailGateResumeTag: normalizedTag,
  };
}

function buildScopedFwaMatchPayload(params: {
  guildId: string;
  userId: string;
  tag: string;
  includePostButton: boolean;
  overview: {
    embed: EmbedBuilder;
    copyText: string;
    singleViews: Record<string, MatchView>;
  };
  mailGateResumeTag?: string | null;
}): { payload: FwaMatchCopyPayload; view: MatchView } | null {
  const normalizedTag = normalizeTag(params.tag);
  const trackedSingleView = params.overview.singleViews[normalizedTag];
  if (!trackedSingleView) return null;
  const payload: FwaMatchCopyPayload = {
    userId: params.userId,
    guildId: params.guildId,
    includePostButton: params.includePostButton,
    allianceView: {
      embed: params.overview.embed,
      copyText: params.overview.copyText,
      matchTypeAction: null,
    },
    allianceViewIsScoped: true,
    singleViews: params.overview.singleViews,
    currentScope: "single",
    currentTag: normalizedTag,
    revisionDraftByTag: {},
    mailGateResumeTag: params.mailGateResumeTag
      ? normalizeTag(params.mailGateResumeTag)
      : null,
  };
  return { payload, view: trackedSingleView };
}

async function buildScopedFwaMatchPayloadForTag(params: {
  guildId: string;
  userId: string;
  tag: string;
  includePostButton: boolean;
  client?: Client | null;
  mailGateResumeTag?: string | null;
}): Promise<{ payload: FwaMatchCopyPayload; view: MatchView } | null> {
  const normalizedTag = normalizeTag(params.tag);
  const settings = new SettingsService();
  const sourceSync = await getSourceOfTruthSync(settings, params.guildId);
  const cocService = new CoCService();
  const warLookupCache: WarLookupCache = new Map();
  const overview = await buildTrackedMatchOverview(
    cocService,
    sourceSync,
    params.guildId,
    warLookupCache,
    params.client ?? null,
    { onlyClanTags: [normalizedTag] },
  );
  return buildScopedFwaMatchPayload({
    guildId: params.guildId,
    userId: params.userId,
    tag: normalizedTag,
    includePostButton: params.includePostButton,
    overview,
    mailGateResumeTag: params.mailGateResumeTag ?? null,
  });
}

async function prepareMailGateResumeMatchPayloadForTag(params: {
  guildId: string;
  userId: string;
  tag: string;
  sourceMatchPayloadKey?: string;
  client?: Client | null;
}): Promise<{
  key: string;
  payload: FwaMatchCopyPayload;
  view: MatchView;
} | null> {
  const normalizedTag = normalizeTag(params.tag);
  const sourceKey = params.sourceMatchPayloadKey?.trim() ?? "";
  if (sourceKey) {
    const existing = fwaMatchCopyPayloads.get(sourceKey);
    if (existing) {
      const refreshed = await rebuildTrackedPayloadForTag(
        existing,
        params.guildId,
        normalizedTag,
        params.client ?? null,
      ).catch(() => null);
      const active = refreshed ?? existing;
      const view = active.singleViews[normalizedTag];
      if (view) {
        const nextPayload = applyMailGateResumeStateToPayload(
          active,
          normalizedTag,
        );
        fwaMatchCopyPayloads.set(sourceKey, nextPayload);
        return { key: sourceKey, payload: nextPayload, view };
      }
    }
  }

  const scoped = await buildScopedFwaMatchPayloadForTag({
    guildId: params.guildId,
    userId: params.userId,
    tag: normalizedTag,
    includePostButton: false,
    client: params.client ?? null,
    mailGateResumeTag: normalizedTag,
  });
  if (!scoped) return null;
  const key = createTransientFwaKey();
  fwaMatchCopyPayloads.set(key, scoped.payload);
  return { key, payload: scoped.payload, view: scoped.view };
}

export function buildFwaMatchViewRenderPayload(params: {
  payload: FwaMatchCopyPayload;
  key: string;
  view: MatchView;
  showMode: "embed" | "copy";
  includeComponents?: boolean;
}): {
  content: string | undefined;
  embeds: EmbedBuilder[];
  components: Array<
    ActionRowBuilder<ButtonBuilder> | ActionRowBuilder<StringSelectMenuBuilder>
  >;
} {
  return {
    content:
      params.showMode === "copy"
        ? limitDiscordContent(params.view.copyText)
        : undefined,
    embeds: params.showMode === "embed" ? [params.view.embed] : [],
    components:
      params.includeComponents === false
        ? []
        : buildFwaMatchCopyComponents(
            params.payload,
            params.payload.userId,
            params.key,
            params.showMode,
          ),
  };
}

/** Purpose: hydrate a scoped-alliance payload to full alliance data when user requests Alliance View. */
async function hydrateAlliancePayloadIfScoped(
  payload: FwaMatchCopyPayload,
  cocService: CoCService,
  client?: Client | null,
): Promise<FwaMatchCopyPayload> {
  if (!payload.allianceViewIsScoped || !payload.guildId) return payload;
  const settings = new SettingsService();
  const sourceSync = await getSourceOfTruthSync(settings, payload.guildId);
  const warLookupCache: WarLookupCache = new Map();
  const fullOverview = await buildTrackedMatchOverview(
    cocService,
    sourceSync,
    payload.guildId,
    warLookupCache,
    client ?? null,
    {
      revisionDraftByTag: payload.revisionDraftByTag,
    },
  );
  const mergedSingleViews = {
    ...fullOverview.singleViews,
    ...Object.fromEntries(
      Object.entries(payload.singleViews).filter(
        ([tag]) => !fullOverview.singleViews[tag],
      ),
    ),
  };
  console.info(
    `[fwa-match-payload] stage=alliance_hydrate scope=scoped_to_full guild=${payload.guildId} single_count_before=${Object.keys(payload.singleViews).length} single_count_after=${Object.keys(mergedSingleViews).length}`,
  );
  return {
    ...payload,
    allianceView: {
      embed: fullOverview.embed,
      copyText: fullOverview.copyText,
      matchTypeAction: null,
    },
    allianceViewIsScoped: false,
    singleViews: mergedSingleViews,
  };
}

/** Purpose: decide if Alliance View click must rebuild a full overview from a scoped payload. */
function shouldHydrateAlliancePayload(payload: {
  allianceViewIsScoped: boolean;
  guildId: string | null;
}): boolean {
  return payload.allianceViewIsScoped && Boolean(payload.guildId);
}

async function getTrackedClanMailConfig(tag: string): Promise<{
  tag: string;
  name: string | null;
  mailChannelId: string | null;
  clanRoleId: string | null;
} | null> {
  const normalizedTag = normalizeTag(tag);
  const rows = await prisma.$queryRaw<
    Array<{
      tag: string;
      name: string | null;
      mailChannelId: string | null;
      clanRoleId: string | null;
    }>
  >(
    Prisma.sql`
      SELECT "tag","name","mailChannelId","clanRoleId"
      FROM "TrackedClan"
      WHERE UPPER(REPLACE("tag",'#','')) = ${normalizedTag}
      LIMIT 1
    `,
  );
  const row = rows[0] ?? null;
  if (!row) return null;
  return {
    tag: normalizeTag(row.tag),
    name: sanitizeClanName(row.name ?? "") ?? null,
    mailChannelId: row.mailChannelId ?? null,
    clanRoleId: normalizeDiscordRoleId(row.clanRoleId ?? null),
  };
}

async function getTrackedClanBaseSwapRoutingConfig(tag: string): Promise<{
  tag: string;
  name: string | null;
  mailChannelId: string | null;
  clanRoleId: string | null;
  logChannelId: string | null;
  leaderChannelId: string | null;
} | null> {
  const normalizedTag = normalizeTag(tag);
  const rows = await prisma.$queryRaw<
    Array<{
      tag: string;
      name: string | null;
      mailChannelId: string | null;
      clanRoleId: string | null;
      logChannelId: string | null;
      leaderChannelId: string | null;
    }>
  >(
    Prisma.sql`
      SELECT "tag","name","mailChannelId","clanRoleId","logChannelId","leaderChannelId"
      FROM "TrackedClan"
      WHERE UPPER(REPLACE("tag",'#','')) = ${normalizedTag}
      LIMIT 1
    `,
  );
  const row = rows[0] ?? null;
  if (!row) return null;
  return {
    tag: normalizeTag(row.tag),
    name: sanitizeClanName(row.name ?? "") ?? null,
    mailChannelId: row.mailChannelId ?? null,
    clanRoleId: normalizeDiscordRoleId(row.clanRoleId ?? null),
    logChannelId: normalizeDiscordRoleId(row.logChannelId ?? null),
    leaderChannelId: normalizeDiscordRoleId(row.leaderChannelId ?? null),
  };
}

function isMatchTypeValue(
  value: unknown,
): value is "FWA" | "BL" | "MM" | "SKIP" | "UNKNOWN" {
  return (
    value === "FWA" ||
    value === "BL" ||
    value === "MM" ||
    value === "SKIP" ||
    value === "UNKNOWN"
  );
}

function isGuildScopedAuditLogChannel(
  channel: FwaBaseSwapAuditLogChannelLike,
  guildId: string,
): boolean {
  return String(channel.guildId ?? "").trim() === guildId;
}

function isSupportedFwaBaseSwapAuditLogChannel(
  channel: FwaBaseSwapAuditLogChannelLike,
): boolean {
  return (
    typeof channel.isTextBased === "function" &&
    channel.isTextBased() &&
    typeof channel.send === "function"
  );
}

function logFwaBaseSwapAuditRoutingIssue(input: {
  guildId: string | null;
  clanTag: string;
  routingMode: FwaBaseSwapAuditLogMode;
  destinationChannelId: string | null;
  reason: string;
}): void {
  console.warn(
    `[fwa base-swap] audit-log routing guild=${input.guildId ?? "unknown"} clan=#${normalizeTag(
      input.clanTag,
    )} mode=${input.routingMode} destination=${input.destinationChannelId ?? "none"} reason=${input.reason}`,
  );
}

function isExpectedOutcomeValue(
  value: unknown,
): value is "WIN" | "LOSE" | "UNKNOWN" {
  return value === "WIN" || value === "LOSE" || value === "UNKNOWN";
}

function formatMailBlockedReason(
  reason: string | null | undefined,
): string | null {
  if (!reason) return null;
  if (reason === UP_TO_DATE_MAIL_BLOCK_REASON) {
    return `:envelope_with_arrow: ${reason}`;
  }
  return `:warning: ${reason}`;
}

/** Purpose: identify lifecycle reconciliation outcomes that make tracked active-war mail unusable. */
function isUnusableLifecycleOutcome(
  outcome: WarMailLifecycleReconciliationOutcome,
): boolean {
  return (
    outcome === "message_missing_confirmed" ||
    outcome === "channel_missing_confirmed" ||
    outcome === "channel_inaccessible"
  );
}

async function getCurrentWarMailConfig(
  guildId: string,
  tag: string,
): Promise<MatchMailConfig> {
  const normalizedTag = normalizeTag(tag);
  const row = await prisma.trackedClan.findUnique({
    where: { tag: `#${normalizedTag}` },
    select: { mailConfig: true },
  });
  return parseMatchMailConfig(
    row?.mailConfig as Prisma.JsonValue | null | undefined,
  );
}

async function saveCurrentWarMailConfig(params: {
  guildId: string;
  tag: string;
  channelId: string;
  mailConfig: MatchMailConfig;
}): Promise<void> {
  const normalizedTag = normalizeTag(params.tag);
  await prisma.trackedClan.update({
    where: { tag: `#${normalizedTag}` },
    data: {
      mailConfig: asMailConfigInputJson(params.mailConfig),
    },
  });
}

async function markMatchLiveDataChanged(params: {
  guildId: string;
  tag: string;
  channelId: string;
  needsValidation?: boolean;
}): Promise<void> {
  const current = await getCurrentWarMailConfig(params.guildId, params.tag);
  const live = await prisma.currentWar.findUnique({
    where: {
      clanTag_guildId: {
        guildId: params.guildId,
        clanTag: `#${normalizeTag(params.tag)}`,
      },
    },
    select: { matchType: true, outcome: true, warId: true, startTime: true },
  });
  const liveMatchType = isMatchTypeValue(live?.matchType)
    ? live.matchType
    : null;
  const liveOutcome = isExpectedOutcomeValue(live?.outcome)
    ? live.outcome
    : null;
  const nowUnix = Math.floor(Date.now() / 1000);
  const next: MatchMailConfig = {
    ...current,
    lastMatchType: liveMatchType,
    lastExpectedOutcome: liveOutcome,
    lastDataChangedAtUnix: nowUnix,
  };
  await saveCurrentWarMailConfig({
    guildId: params.guildId,
    tag: params.tag,
    channelId: params.channelId,
    mailConfig: next,
  });
  const lifecycleUpdate =
    params.needsValidation === false
      ? pointsSyncService.clearNeedsValidation({
          guildId: params.guildId,
          clanTag: params.tag,
          warId: live?.warId ?? null,
          warStartTime: live?.startTime ?? null,
        })
      : pointsSyncService.markNeedsValidation({
          guildId: params.guildId,
          clanTag: params.tag,
          warId: live?.warId ?? null,
          warStartTime: live?.startTime ?? null,
        });
  await lifecycleUpdate.catch(() => undefined);
}

export const markMatchLiveDataChangedForTest = markMatchLiveDataChanged;

function buildMatchStatusHeader(params: {
  clanName: string;
  clanTag: string;
  opponentName: string;
  opponentTag: string;
  matchType: "FWA" | "BL" | "MM" | "SKIP" | "UNKNOWN";
  outcome: "WIN" | "LOSE" | "UNKNOWN" | null;
  mailStatusEmoji?: string;
}): string {
  let mailbox = params.mailStatusEmoji ?? MAILBOX_NOT_SENT_EMOJI;
  const status = resolveMatchStatusHeaderEmoji({
    matchType: params.matchType,
    outcome: params.outcome,
  });
  return `${mailbox} | ${params.clanName} (#${params.clanTag}) vs ${params.opponentName} (#${params.opponentTag}) ${status}`;
}

function resolveMatchStatusHeaderEmoji(params: {
  matchType: "FWA" | "BL" | "MM" | "SKIP" | "UNKNOWN";
  outcome: "WIN" | "LOSE" | "UNKNOWN" | null;
}): string {
  if (params.matchType === "BL") return ":pirate_flag:";
  if (params.matchType !== "FWA") return ":white_circle:";
  if (params.outcome === "WIN") return ":green_circle:";
  if (params.outcome === "LOSE") return ":red_circle:";
  return ":white_circle:";
}

function mailStatusLabelForState(state: WarStateForSync): string {
  if (state === "preparation") return "Preparation Day";
  if (state === "inWar") return "Battle Day";
  return "Not In War";
}

function formatWarResultLabel(
  result: "WIN" | "LOSE" | "TIE" | "UNKNOWN",
): "WIN" | "LOSS" | "DRAW" | "UNKNOWN" {
  if (result === "LOSE") return "LOSS";
  if (result === "TIE") return "DRAW";
  return result;
}

function formatDiscordRelativeMs(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) return "unknown";
  return `<t:${Math.floor(ms / 1000)}:R>`;
}

function formatDiscordFullAndRelativeMs(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) return "unknown";
  const seconds = Math.floor(ms / 1000);
  return `<t:${seconds}:F> (<t:${seconds}:R>)`;
}

function formatWarStatCellLeft(value: string): string {
  return value.padStart(10, " ");
}

function formatWarStatCellRight(value: string): string {
  return value.padEnd(10, " ");
}

function formatWarStatLine(left: string, emoji: string, right: string): string {
  return `\`${formatWarStatCellLeft(left)}\` ${emoji} \`${formatWarStatCellRight(right)}\``;
}

function formatWarInt(input: unknown): string {
  const value = Number(input);
  if (!Number.isFinite(value)) return "?";
  return String(Math.max(0, Math.trunc(value)));
}

function formatWarPercent(input: unknown): string {
  const value = Number(input);
  if (!Number.isFinite(value)) return "?";
  const rounded = Math.round(value * 100) / 100;
  const withPrecision = Number.isInteger(rounded)
    ? `${rounded}`
    : `${rounded.toFixed(2)}`;
  return `${withPrecision.replace(/\.00$/, "")}%`;
}

function buildWarStatsLines(input: {
  clanStars: unknown;
  opponentStars: unknown;
  clanAttacks: unknown;
  opponentAttacks: unknown;
  teamSize: unknown;
  attacksPerMember: unknown;
  clanDestruction: unknown;
  opponentDestruction: unknown;
}): string[] {
  const starsLeft = formatWarInt(input.clanStars);
  const starsRight = formatWarInt(input.opponentStars);
  const attacksPerMember = Number.isFinite(Number(input.attacksPerMember))
    ? Math.max(1, Math.trunc(Number(input.attacksPerMember)))
    : 2;
  const teamSize = Number.isFinite(Number(input.teamSize))
    ? Math.max(1, Math.trunc(Number(input.teamSize)))
    : 0;
  const totalAttacks = teamSize > 0 ? teamSize * attacksPerMember : 0;
  const attacksLeft = formatWarInt(input.clanAttacks);
  const attacksRight = formatWarInt(input.opponentAttacks);
  const attacksLeftText =
    totalAttacks > 0 ? `${attacksLeft}/${totalAttacks}` : `${attacksLeft}/?`;
  const attacksRightText =
    totalAttacks > 0 ? `${attacksRight}/${totalAttacks}` : `${attacksRight}/?`;
  return [
    formatWarStatLine(starsLeft, ":star:", starsRight),
    formatWarStatLine(attacksLeftText, ":crossed_swords:", attacksRightText),
    formatWarStatLine(
      formatWarPercent(input.clanDestruction),
      ":boom:",
      formatWarPercent(input.opponentDestruction),
    ),
  ];
}

function mailStatusTitleForState(state: WarStateForSync): string {
  if (state === "preparation") return "War Started";
  if (state === "inWar") return "Battle Day Started";
  return "War Ended";
}

const warMailCurrentWarRenderSelect =
  Prisma.validator<Prisma.CurrentWarSelect>()({
    warId: true,
    matchType: true,
    inferredMatchType: true,
    outcome: true,
    fwaPoints: true,
    opponentFwaPoints: true,
    prepStartTime: true,
    startTime: true,
    state: true,
    endTime: true,
    opponentTag: true,
    opponentName: true,
    clanStars: true,
    opponentStars: true,
    updatedAt: true,
  });

type WarMailCurrentWarRenderRow = Prisma.CurrentWarGetPayload<{
  select: typeof warMailCurrentWarRenderSelect;
}>;

type WarMailResolvedCurrentWarIdentity = {
  warId: number;
  startTime: Date;
  opponentTag: string;
};

type WarMailCurrentWarRowClassification = {
  samePhysicalWar: boolean;
  exactIdentity: WarMailResolvedCurrentWarIdentity | null;
};

function isActiveWarMailState(
  state: string | null | undefined,
): state is "preparation" | "inWar" {
  const normalized = String(state ?? "").trim();
  return normalized === "preparation" || normalized === "inWar";
}

function classifyWarMailCurrentWarRow(
  row: WarMailCurrentWarRenderRow | null | undefined,
  input: {
    liveWarState: WarStateForSync;
    liveWarStartMs: number | null;
    liveOpponentTag: string | null;
  },
): WarMailCurrentWarRowClassification {
  if (input.liveWarState === "notInWar") {
    return { samePhysicalWar: false, exactIdentity: null };
  }
  if (!row || !isActiveWarMailState(row.state)) {
    return { samePhysicalWar: false, exactIdentity: null };
  }
  if (input.liveWarStartMs === null || input.liveOpponentTag === null) {
    return { samePhysicalWar: false, exactIdentity: null };
  }

  const rowStartMs = toWarStartMs(row.startTime);
  const rowOpponentTag = normalizeTag(String(row.opponentTag ?? ""));
  const samePhysicalWar =
    rowStartMs !== null &&
    rowStartMs === Math.trunc(input.liveWarStartMs) &&
    rowOpponentTag === input.liveOpponentTag;
  if (!samePhysicalWar) {
    return { samePhysicalWar: false, exactIdentity: null };
  }

  const rowWarId = toComparableSyncNumber(row.warId ?? null);
  const exactIdentity =
    rowWarId !== null && rowWarId > 0
      ? {
          warId: rowWarId,
          startTime: row.startTime!,
          opponentTag: rowOpponentTag,
        }
      : null;

  return {
    samePhysicalWar: true,
    exactIdentity,
  };
}

function resolveExactCurrentWarMailIdentityForRow(
  row: WarMailCurrentWarRenderRow | null | undefined,
  input: {
    liveWarState: WarStateForSync;
    liveWarStartMs: number | null;
    liveOpponentTag: string | null;
  },
): WarMailResolvedCurrentWarIdentity | null {
  return classifyWarMailCurrentWarRow(row, input).exactIdentity;
}

async function loadWarMailCurrentWarRenderRow(params: {
  guildId: string;
  normalizedTag: string;
}): Promise<WarMailCurrentWarRenderRow | null> {
  if (!params.guildId || !params.normalizedTag) return null;
  return prisma.currentWar.findUnique({
    where: {
      clanTag_guildId: {
        guildId: params.guildId,
        clanTag: `#${params.normalizedTag}`,
      },
    },
    select: warMailCurrentWarRenderSelect,
  });
}

function buildWarMailCurrentWarRevisionFingerprint(
  row: WarMailCurrentWarRenderRow | null | undefined,
): string | null {
  if (!row) return null;
  return JSON.stringify([
    row.warId,
    row.state,
    row.startTime?.getTime() ?? null,
    canonicalCurrentWarSnapshotClanKey(row.opponentTag ?? ""),
    row.clanStars,
    row.opponentStars,
    row.updatedAt?.getTime() ?? null,
  ]);
}

export const loadWarMailCurrentWarRenderRowForTest =
  loadWarMailCurrentWarRenderRow;

export const classifyWarMailCurrentWarRowForTest = classifyWarMailCurrentWarRow;

export const resolveExactCurrentWarMailIdentityForTagForTest =
  resolveExactCurrentWarMailIdentityForRow;

type FwaMailPreSendGuardRetryDecision = {
  retryable: boolean;
  reason: FwaMailPreSendGuardOutcomeReason;
  storedOpponentTagForm: "bare" | "canonical" | "missing";
  retryIdentity: FwaMailConfirmGuardIdentity | null;
};

function classifyFwaMailPreSendGuardRetryDecision(params: {
  expectedIdentity: FwaMailConfirmGuardIdentity;
  storedOpponentTag: string;
  rereadRow: WarMailCurrentWarRenderRow | null | undefined;
}): FwaMailPreSendGuardRetryDecision {
  if (!params.rereadRow) {
    return {
      retryable: false,
      reason: "row_missing",
      storedOpponentTagForm: "missing",
      retryIdentity: null,
    };
  }
  const storedOpponentTagForm = describeStoredOpponentTagForm(
    params.rereadRow.opponentTag,
  );
  if (!isActiveWarMailState(params.rereadRow.state)) {
    return {
      retryable: false,
      reason: "war_inactive",
      storedOpponentTagForm,
      retryIdentity: null,
    };
  }
  const rowWarId = toComparableSyncNumber(params.rereadRow.warId ?? null);
  const rowStartMs = toWarStartMs(params.rereadRow.startTime);
  const rowOpponentTag = normalizeTag(
    String(params.rereadRow.opponentTag ?? ""),
  );
  if (
    rowWarId === null ||
    rowWarId !== params.expectedIdentity.warId ||
    rowStartMs === null ||
    rowStartMs !== params.expectedIdentity.startTime.getTime() ||
    rowOpponentTag !== params.expectedIdentity.opponentTag
  ) {
    return {
      retryable: false,
      reason: "identity_changed",
      storedOpponentTagForm,
      retryIdentity: null,
    };
  }
  const updatedAt = params.rereadRow.updatedAt;
  if (!(updatedAt instanceof Date) || !Number.isFinite(updatedAt.getTime())) {
    return {
      retryable: false,
      reason: "revision_changed",
      storedOpponentTagForm,
      retryIdentity: null,
    };
  }
  const originalStoredOpponentTagForm = describeStoredOpponentTagForm(
    params.storedOpponentTag,
  );
  const reason =
    storedOpponentTagForm !== originalStoredOpponentTagForm
      ? "raw_tag_form_changed"
      : "revision_changed";
  return {
    retryable: true,
    reason,
    storedOpponentTagForm,
    retryIdentity: {
      ...params.expectedIdentity,
      updatedAt,
      storedOpponentTag: String(params.rereadRow.opponentTag ?? ""),
    },
  };
}

async function getCurrentWarIdForClan(
  guildId: string,
  normalizedTag: string,
  _warStartMs: number | null,
): Promise<number | null> {
  if (!guildId || !normalizedTag) return null;
  const current = await prisma.currentWar.findUnique({
    where: {
      clanTag_guildId: {
        guildId,
        clanTag: `#${normalizedTag}`,
      },
    },
    select: { warId: true },
  });
  return current?.warId ?? null;
}

const TARGETED_WAR_RECONCILIATION_WAIT_MS = 10_000;

type TargetedWarReconcileCoordinatorState =
  "idle" | "global_active" | "global_queued" | "targeted_active";

type TargetedWarReconcileTerminalReason =
  | "exact_existing"
  | "targeted_processed_resolved"
  | "targeted_processed_unresolved"
  | "targeted_poll_failed"
  | "global_completed"
  | "global_completed_identity_missing"
  | "global_failed_but_row_repaired"
  | "global_failed_identity_missing"
  | "timeout_but_row_repaired"
  | "wait_timeout"
  | "coordinator_still_busy"
  | "mirror_mode"
  | "insufficient_live_identity";

function formatTargetedWarReconcileLog(params: {
  guildId: string;
  clanTag: string;
  liveWarStartMs: number | null;
  liveOpponentTag: string | null;
  result:
    | "waiting"
    | "retrying"
    | "resolved"
    | "unresolved"
    | "skipped"
    | "exact_existing";
  reason:
    | TargetedWarReconcileTerminalReason
    | "global_active"
    | "global_queued"
    | "coordinator_idle_after_wait";
  coordinatorState: TargetedWarReconcileCoordinatorState;
  waitMs?: number | null;
  targetedRetryAttempted?: boolean;
  finalExactIdentityResolved?: boolean;
}): string {
  const waitMsText =
    params.waitMs !== null && params.waitMs !== undefined
      ? ` wait_ms=${Math.trunc(params.waitMs)}`
      : "";
  return (
    `[fwa-mail] event=targeted_war_reconcile guild=${params.guildId} clan=#${params.clanTag}` +
    ` live_war_start=${params.liveWarStartMs !== null ? new Date(params.liveWarStartMs).toISOString() : "none"}` +
    ` live_opponent=${params.liveOpponentTag ? `#${params.liveOpponentTag}` : "none"}` +
    ` coordinator_state=${params.coordinatorState}` +
    ` result=${params.result}` +
    ` reason=${params.reason}` +
    `${waitMsText}` +
    ` targeted_retry_attempted=${params.targetedRetryAttempted ? "yes" : "no"}` +
    ` final_exact_identity=${params.finalExactIdentityResolved ? "yes" : "no"}`
  );
}

function logTargetedWarReconcile(params: {
  level: "info" | "warn";
  guildId: string;
  clanTag: string;
  liveWarStartMs: number | null;
  liveOpponentTag: string | null;
  result:
    | "waiting"
    | "retrying"
    | "resolved"
    | "unresolved"
    | "skipped"
    | "exact_existing";
  reason:
    | TargetedWarReconcileTerminalReason
    | "global_active"
    | "global_queued"
    | "coordinator_idle_after_wait";
  coordinatorState: TargetedWarReconcileCoordinatorState;
  waitMs?: number | null;
  targetedRetryAttempted?: boolean;
  finalExactIdentityResolved?: boolean;
}): void {
  const line = formatTargetedWarReconcileLog(params);
  if (params.level === "warn") {
    console.warn(line);
    return;
  }
  console.info(line);
}

export const targetedWarMailIdentityResolver = {
  /** Purpose: resolve a war-mail identity only after targeted one-clan reconciliation. */
  async resolve(params: {
    client: Client | null | undefined;
    cocService: CoCService;
    guildId: string;
    normalizedTag: string;
    liveWarState: WarStateForSync;
    liveWarStartMs: number | null;
    liveOpponentTag: string | null;
    activeWarSyncIdentity: ActiveWarSyncIdentity;
    currentWarRow: WarMailCurrentWarRenderRow | null;
  }): Promise<{
    identity: WarMailResolvedCurrentWarIdentity | null;
    currentWarRow: WarMailCurrentWarRenderRow | null;
    reconciled: boolean;
  }> {
    const normalizedGuildId = String(params.guildId ?? "").trim();
    const normalizedTag = normalizeTag(params.normalizedTag);
    if (!normalizedGuildId || !normalizedTag) {
      return {
        identity: null,
        currentWarRow: params.currentWarRow,
        reconciled: false,
      };
    }
    const initialClassification = classifyWarMailCurrentWarRow(
      params.currentWarRow,
      {
        liveWarState: params.liveWarState,
        liveWarStartMs: params.liveWarStartMs,
        liveOpponentTag: params.liveOpponentTag,
      },
    );
    const initialExact = initialClassification.exactIdentity;
    if (initialExact) {
      return {
        identity: initialExact,
        currentWarRow: params.currentWarRow,
        reconciled: false,
      };
    }
    const initialRenderableRow = initialClassification.samePhysicalWar
      ? params.currentWarRow
      : null;
    const coordinatorStateToLabel = (
      state: ReturnType<typeof getWarReconciliationCoordinatorState>,
    ): TargetedWarReconcileCoordinatorState =>
      state.observedState === "global_active" ||
      state.observedState === "global_queued" ||
      state.observedState === "targeted_active"
        ? state.observedState
        : "idle";

    const readExactCurrentWar = async (): Promise<{
      row: WarMailCurrentWarRenderRow | null;
      identity: WarMailResolvedCurrentWarIdentity | null;
    }> => {
      const row = await loadWarMailCurrentWarRenderRow({
        guildId: normalizedGuildId,
        normalizedTag,
      });
      return {
        row,
        identity: resolveExactCurrentWarMailIdentityForRow(row, {
          liveWarState: params.liveWarState,
          liveWarStartMs: params.liveWarStartMs,
          liveOpponentTag: params.liveOpponentTag,
        }),
      };
    };

    const attemptTargetedPoll = async (): Promise<{
      pollResult: Awaited<ReturnType<typeof warEvents.pollClan>>;
      row: WarMailCurrentWarRenderRow | null;
      identity: WarMailResolvedCurrentWarIdentity | null;
    }> => {
      const pollResult = await warEvents.pollClan({
        guildId: normalizedGuildId,
        clanTag: normalizedTag,
        sendBattleDaySwapReminders: false,
      });
      if (!pollResult.processed) {
        return { pollResult, row: null, identity: null };
      }
      const reread = await readExactCurrentWar();
      return {
        pollResult,
        row: reread.row,
        identity: reread.identity,
      };
    };

    const respondResolved = (input: {
      reason: TargetedWarReconcileTerminalReason;
      row: WarMailCurrentWarRenderRow | null;
      identity: WarMailResolvedCurrentWarIdentity;
      coordinatorState: TargetedWarReconcileCoordinatorState;
      waitMs?: number | null;
      targetedRetryAttempted?: boolean;
    }) => {
      logTargetedWarReconcile({
        level: "info",
        guildId: normalizedGuildId,
        clanTag: normalizedTag,
        liveWarStartMs: params.liveWarStartMs,
        liveOpponentTag: params.liveOpponentTag,
        result: "resolved",
        reason: input.reason,
        coordinatorState: input.coordinatorState,
        waitMs: input.waitMs ?? null,
        targetedRetryAttempted: input.targetedRetryAttempted ?? false,
        finalExactIdentityResolved: true,
      });
      return {
        identity: input.identity,
        currentWarRow: input.row,
        reconciled: true,
      };
    };

    const respondUnresolved = (input: {
      reason: TargetedWarReconcileTerminalReason;
      coordinatorState: TargetedWarReconcileCoordinatorState;
      waitMs?: number | null;
      targetedRetryAttempted?: boolean;
      finalExactIdentityResolved?: boolean;
    }) => {
      logTargetedWarReconcile({
        level: "warn",
        guildId: normalizedGuildId,
        clanTag: normalizedTag,
        liveWarStartMs: params.liveWarStartMs,
        liveOpponentTag: params.liveOpponentTag,
        result: "unresolved",
        reason: input.reason,
        coordinatorState: input.coordinatorState,
        waitMs: input.waitMs ?? null,
        targetedRetryAttempted: input.targetedRetryAttempted ?? false,
        finalExactIdentityResolved: input.finalExactIdentityResolved ?? false,
      });
      return {
        identity: null,
        currentWarRow: initialRenderableRow,
        reconciled: false,
      };
    };

    if (!isActivePollingMode()) {
      console.warn(
        `[fwa-mail] event=targeted_war_reconcile guild=${normalizedGuildId} clan=#${normalizedTag} result=skipped reason=mirror_mode`,
      );
      return {
        identity: null,
        currentWarRow: initialRenderableRow,
        reconciled: false,
      };
    }

    if (
      !params.client ||
      params.liveWarState === "notInWar" ||
      params.liveWarStartMs === null ||
      params.liveOpponentTag === null ||
      (params.activeWarSyncIdentity.warId !== null &&
        params.activeWarSyncIdentity.warId !== undefined &&
        Number.isFinite(Number(params.activeWarSyncIdentity.warId)) &&
        Math.trunc(Number(params.activeWarSyncIdentity.warId)) > 0)
    ) {
      return {
        identity: null,
        currentWarRow: initialRenderableRow,
        reconciled: false,
      };
    }

    const warEvents = new WarEventLogService(params.client, params.cocService);
    let firstAttempt: Awaited<ReturnType<typeof attemptTargetedPoll>>;
    try {
      firstAttempt = await attemptTargetedPoll();
    } catch (error) {
      console.warn(
        `[fwa-mail] event=targeted_war_reconcile guild=${normalizedGuildId} clan=#${normalizedTag} result=failed reason=targeted_poll_failed error=${formatError(error)}`,
      );
      return respondUnresolved({
        reason: "targeted_poll_failed",
        coordinatorState: "idle",
      });
    }
    if (firstAttempt.pollResult.processed) {
      if (firstAttempt.identity) {
        return respondResolved({
          reason: "targeted_processed_resolved",
          row: firstAttempt.row,
          identity: firstAttempt.identity,
          coordinatorState: "idle",
        });
      }
      return respondUnresolved({
        reason: "targeted_processed_unresolved",
        coordinatorState: "idle",
        finalExactIdentityResolved: false,
      });
    }

    const firstObservation =
      firstAttempt.pollResult.coordinatorObservation ?? null;
    if (firstObservation?.observedState === "targeted_active") {
      return respondUnresolved({
        reason: "coordinator_still_busy",
        coordinatorState: "targeted_active",
      });
    }

    if (
      firstObservation?.observedState === "global_active" ||
      firstObservation?.observedState === "global_queued"
    ) {
      logTargetedWarReconcile({
        level: "info",
        guildId: normalizedGuildId,
        clanTag: normalizedTag,
        liveWarStartMs: params.liveWarStartMs,
        liveOpponentTag: params.liveOpponentTag,
        result: "waiting",
        reason:
          firstObservation.observedState === "global_active"
            ? "global_active"
            : "global_queued",
        coordinatorState: firstObservation.observedState,
        targetedRetryAttempted: false,
        finalExactIdentityResolved: false,
      });

      const waitResult = await waitForObservedWarReconciliation(
        firstObservation,
        TARGETED_WAR_RECONCILIATION_WAIT_MS,
      );
      const waitMs =
        waitResult.kind === "completed" || waitResult.kind === "timeout"
          ? waitResult.waitedMs
          : null;

      const rereadAfterWait = await readExactCurrentWar();
      if (rereadAfterWait.identity) {
        return respondResolved({
          reason:
            waitResult.kind === "completed" &&
            waitResult.outcome.status === "failed"
              ? "global_failed_but_row_repaired"
              : waitResult.kind === "timeout"
                ? "timeout_but_row_repaired"
                : "global_completed",
          row: rereadAfterWait.row,
          identity: rereadAfterWait.identity,
          coordinatorState: firstObservation.observedState,
          waitMs,
        });
      }

      if (waitResult.kind === "timeout") {
        return respondUnresolved({
          reason: "wait_timeout",
          coordinatorState: firstObservation.observedState,
          waitMs,
          finalExactIdentityResolved: false,
        });
      }

      const postWaitState = getWarReconciliationCoordinatorState();
      const postWaitLabel = coordinatorStateToLabel(postWaitState);
      if (postWaitLabel !== "idle") {
        return respondUnresolved({
          reason: "coordinator_still_busy",
          coordinatorState: postWaitLabel,
          waitMs,
        });
      }

      logTargetedWarReconcile({
        level: "info",
        guildId: normalizedGuildId,
        clanTag: normalizedTag,
        liveWarStartMs: params.liveWarStartMs,
        liveOpponentTag: params.liveOpponentTag,
        result: "retrying",
        reason: "coordinator_idle_after_wait",
        coordinatorState: postWaitLabel,
        waitMs,
        targetedRetryAttempted: true,
        finalExactIdentityResolved: false,
      });

      let retryAttempt: Awaited<ReturnType<typeof attemptTargetedPoll>>;
      try {
        retryAttempt = await attemptTargetedPoll();
      } catch (error) {
        console.warn(
          `[fwa-mail] event=targeted_war_reconcile guild=${normalizedGuildId} clan=#${normalizedTag} result=failed reason=targeted_poll_failed error=${formatError(error)}`,
        );
        return respondUnresolved({
          reason: "targeted_poll_failed",
          coordinatorState: "idle",
          waitMs,
          targetedRetryAttempted: true,
        });
      }

      const finalRetryReread = await readExactCurrentWar();
      if (finalRetryReread.identity) {
        return respondResolved({
          reason:
            waitResult.kind === "completed" &&
            waitResult.outcome.status === "failed"
              ? "global_failed_but_row_repaired"
              : retryAttempt.pollResult.processed
                ? "targeted_processed_resolved"
                : "global_completed",
          row: finalRetryReread.row,
          identity: finalRetryReread.identity,
          coordinatorState: "idle",
          waitMs,
          targetedRetryAttempted: true,
        });
      }

      const retryObservation =
        retryAttempt.pollResult.coordinatorObservation ?? null;
      if (retryObservation?.observedState === "targeted_active") {
        return respondUnresolved({
          reason: "coordinator_still_busy",
          coordinatorState: "targeted_active",
          waitMs,
          targetedRetryAttempted: true,
        });
      }
      if (
        retryObservation?.observedState === "global_active" ||
        retryObservation?.observedState === "global_queued"
      ) {
        return respondUnresolved({
          reason: "coordinator_still_busy",
          coordinatorState: retryObservation.observedState,
          waitMs,
          targetedRetryAttempted: true,
        });
      }

      const retryState = getWarReconciliationCoordinatorState();
      const retryLabel = coordinatorStateToLabel(retryState);
      if (retryLabel !== "idle") {
        return respondUnresolved({
          reason: "coordinator_still_busy",
          coordinatorState: retryLabel,
          waitMs,
          targetedRetryAttempted: true,
        });
      }

      return respondUnresolved({
        reason:
          waitResult.kind === "completed" &&
          waitResult.outcome.status === "failed"
            ? "global_failed_identity_missing"
            : retryAttempt.pollResult.processed
              ? "targeted_processed_unresolved"
              : "global_completed_identity_missing",
        coordinatorState: retryLabel,
        waitMs,
        targetedRetryAttempted: true,
      });
    }

    const idleReread = await readExactCurrentWar();
    if (idleReread.identity) {
      return respondResolved({
        reason: "global_completed",
        row: idleReread.row,
        identity: idleReread.identity,
        coordinatorState: "idle",
      });
    }

    const idleState = getWarReconciliationCoordinatorState();
    const idleLabel = coordinatorStateToLabel(idleState);
    if (idleLabel !== "idle") {
      return respondUnresolved({
        reason: "coordinator_still_busy",
        coordinatorState: idleLabel,
      });
    }

    let retryAttempt: Awaited<ReturnType<typeof attemptTargetedPoll>>;
    try {
      retryAttempt = await attemptTargetedPoll();
    } catch (error) {
      console.warn(
        `[fwa-mail] event=targeted_war_reconcile guild=${normalizedGuildId} clan=#${normalizedTag} result=failed reason=targeted_poll_failed error=${formatError(error)}`,
      );
      return respondUnresolved({
        reason: "targeted_poll_failed",
        coordinatorState: "idle",
        targetedRetryAttempted: true,
      });
    }

    const finalIdleReread = await readExactCurrentWar();
    if (finalIdleReread.identity) {
      return respondResolved({
        reason: retryAttempt.pollResult.processed
          ? "targeted_processed_resolved"
          : "global_completed",
        row: finalIdleReread.row,
        identity: finalIdleReread.identity,
        coordinatorState: "idle",
        targetedRetryAttempted: true,
      });
    }

    const retryObservation =
      retryAttempt.pollResult.coordinatorObservation ?? null;
    if (retryObservation?.observedState === "targeted_active") {
      return respondUnresolved({
        reason: "coordinator_still_busy",
        coordinatorState: "targeted_active",
        targetedRetryAttempted: true,
      });
    }
    if (
      retryObservation?.observedState === "global_active" ||
      retryObservation?.observedState === "global_queued"
    ) {
      return respondUnresolved({
        reason: "coordinator_still_busy",
        coordinatorState: retryObservation.observedState,
        targetedRetryAttempted: true,
      });
    }

    const finalIdleState = getWarReconciliationCoordinatorState();
    const finalIdleLabel = coordinatorStateToLabel(finalIdleState);
    if (finalIdleLabel !== "idle") {
      return respondUnresolved({
        reason: "coordinator_still_busy",
        coordinatorState: finalIdleLabel,
        targetedRetryAttempted: true,
      });
    }

    return respondUnresolved({
      reason: retryAttempt.pollResult.processed
        ? "targeted_processed_unresolved"
        : "global_completed_identity_missing",
      coordinatorState: finalIdleLabel,
      targetedRetryAttempted: true,
    });
  },
};

export const resolveWarMailCurrentWarRenderContextForTest =
  targetedWarMailIdentityResolver.resolve;

type WarMailCurrentWarRenderState = {
  warId: number | null;
  matchType: "FWA" | "BL" | "MM" | "SKIP" | null;
  inferredMatchType: boolean | null;
  outcome: "WIN" | "LOSE" | null;
  fwaPoints: number | null;
  opponentFwaPoints: number | null;
  prepStartTime: Date | null;
  startTime: Date | null;
  endTime: Date | null;
  opponentTag: string | null;
  opponentName: string | null;
  clanStars: number | null;
  opponentStars: number | null;
};

function buildWarMailCurrentWarRenderState(
  currentWarRow: WarMailCurrentWarRenderRow | null,
): WarMailCurrentWarRenderState {
  if (!currentWarRow) {
    return {
      warId: null,
      matchType: null,
      inferredMatchType: null,
      outcome: null,
      fwaPoints: null,
      opponentFwaPoints: null,
      prepStartTime: null,
      startTime: null,
      endTime: null,
      opponentTag: null,
      opponentName: null,
      clanStars: null,
      opponentStars: null,
    };
  }

  return {
    warId:
      currentWarRow.warId !== null &&
      Number.isFinite(Number(currentWarRow.warId))
        ? Math.trunc(Number(currentWarRow.warId))
        : null,
    matchType:
      (currentWarRow.matchType as "FWA" | "BL" | "MM" | "SKIP" | null) ?? null,
    inferredMatchType: Boolean(currentWarRow.inferredMatchType),
    outcome: (currentWarRow.outcome as "WIN" | "LOSE" | null) ?? null,
    fwaPoints:
      currentWarRow.fwaPoints !== null &&
      currentWarRow.fwaPoints !== undefined &&
      Number.isFinite(Number(currentWarRow.fwaPoints))
        ? Number(currentWarRow.fwaPoints)
        : null,
    opponentFwaPoints:
      currentWarRow.opponentFwaPoints !== null &&
      currentWarRow.opponentFwaPoints !== undefined &&
      Number.isFinite(Number(currentWarRow.opponentFwaPoints))
        ? Number(currentWarRow.opponentFwaPoints)
        : null,
    prepStartTime: currentWarRow.prepStartTime ?? null,
    startTime: currentWarRow.startTime ?? null,
    endTime: currentWarRow.endTime ?? null,
    opponentTag: normalizeTag(String(currentWarRow.opponentTag ?? "")),
    opponentName: sanitizeClanName(String(currentWarRow.opponentName ?? "")),
    clanStars:
      currentWarRow.clanStars !== null &&
      currentWarRow.clanStars !== undefined &&
      Number.isFinite(Number(currentWarRow.clanStars))
        ? Number(currentWarRow.clanStars)
        : null,
    opponentStars:
      currentWarRow.opponentStars !== null &&
      currentWarRow.opponentStars !== undefined &&
      Number.isFinite(Number(currentWarRow.opponentStars))
        ? Number(currentWarRow.opponentStars)
        : null,
  };
}

export const buildWarMailCurrentWarRenderStateForTest =
  buildWarMailCurrentWarRenderState;

const ACTIVE_WAR_PREPARATION_FALLBACK_MS = 24 * 60 * 60 * 1000;

/** Purpose: choose the schedule-boundary timestamp without changing physical war identity semantics. */
function resolveActiveWarPreparationStartTime(input: {
  livePreparationStartTime?: Date | number | null;
  persistedPreparationStartTime?: Date | null;
  warStartTime?: Date | null;
}): Date | null {
  const livePreparationStartTime = input.livePreparationStartTime;
  if (
    typeof livePreparationStartTime === "number" &&
    Number.isFinite(livePreparationStartTime)
  ) {
    return new Date(livePreparationStartTime);
  }
  if (
    livePreparationStartTime instanceof Date &&
    Number.isFinite(livePreparationStartTime.getTime())
  ) {
    return livePreparationStartTime;
  }
  const persistedPreparationStartTime = input.persistedPreparationStartTime;
  if (
    persistedPreparationStartTime instanceof Date &&
    Number.isFinite(persistedPreparationStartTime.getTime())
  ) {
    return persistedPreparationStartTime;
  }
  const warStartTime = input.warStartTime;
  if (warStartTime instanceof Date && Number.isFinite(warStartTime.getTime())) {
    return new Date(
      warStartTime.getTime() - ACTIVE_WAR_PREPARATION_FALLBACK_MS,
    );
  }
  return null;
}

/** Purpose: keep the shared active-cycle context aligned with live-war reconciliation. */
function resolveTrackedActiveWarPreparationStartTime(input: {
  livePreparationStartTime?: Date | number | null;
  liveIdentityPatch?: ReturnType<typeof resolveActiveWarIdentityPatch> | null;
  persistedPreparationStartTime?: Date | null;
  warStartTime?: Date | null;
}): Date | null {
  const livePreparationStartTime = resolveActiveWarPreparationStartTime({
    livePreparationStartTime: input.livePreparationStartTime,
  });
  if (livePreparationStartTime) return livePreparationStartTime;

  if (input.liveIdentityPatch && !input.liveIdentityPatch.sameWar) {
    return input.liveIdentityPatch.patch.prepStartTime;
  }

  return resolveActiveWarPreparationStartTime({
    persistedPreparationStartTime: input.persistedPreparationStartTime,
    warStartTime: input.warStartTime,
  });
}

export const resolveTrackedActiveWarPreparationStartTimeForTest =
  resolveTrackedActiveWarPreparationStartTime;

/** Purpose: only a confirmed FWA may create a new canonical active SyncCycle. */
function shouldPersistActiveFwaSync(input: {
  matchType?: string | null;
  inferredMatchType?: boolean | null;
  confirmed?: boolean | null;
}): boolean {
  return (
    String(input.matchType ?? "").trim().toUpperCase() === "FWA" &&
    input.inferredMatchType !== true &&
    input.confirmed === true
  );
}

async function buildWarMailEmbedForTag(
  cocService: CoCService,
  guildId: string,
  tag: string,
  options?: {
    fetchReason?: PointsApiFetchReason;
    routine?: boolean;
    revisionOverride?: MatchRevisionFields | null;
    targetedWarReconcileClient?: Client | null;
    activeCycleSyncNumber?: number | null;
    activeCycleConflict?: boolean;
    pointsEstimateResolver?: Pick<
      PointsEstimateResolverService,
      "resolveMatchup"
    >;
    currentWarRefreshObservation?: {
      war: Awaited<ReturnType<CoCService["getCurrentWar"]>>;
    };
    currentWarSnapshotCycleContext?: CurrentWarSnapshotCycleContext;
  },
): Promise<{
  embed: EmbedBuilder;
  planText: string;
  inferredMatchType: boolean;
  mailChannelId: string | null;
  clanRoleId: string | null;
  warId: number | null;
  opponentTag: string | null;
  warStartMs: number | null;
  freezeRefresh: boolean;
  currentWarRevisionFingerprint: string | null;
  /** The live war could not be read, so "no live war" in this render is not evidence. */
  liveWarUnavailable: boolean;
  unavailableReasons: string[];
  matchType: "FWA" | "BL" | "MM" | "UNKNOWN";
  expectedOutcome: "WIN" | "LOSE" | "UNKNOWN" | null;
  mailRevisionDecision: MailRevisionDecisionContract;
  renderResult: WarMailEmbedRenderResult;
}> {
  const normalizedTag = normalizeTag(tag);
  const trackedConfig = await getTrackedClanMailConfig(normalizedTag);
  if (!trackedConfig) {
    throw new Error(`Tracked clan #${normalizedTag} not found.`);
  }

  const settings = new SettingsService();
  const sourceSync = await getSourceOfTruthSync(settings, guildId);

  const refreshContext = options?.currentWarSnapshotCycleContext;
  const cycleObservation = refreshContext
    ? getSuccessfulCurrentWarCycleSnapshot(refreshContext, normalizedTag)
    : null;
  let usedCycleWarObservation = refreshContext
    ? Boolean(cycleObservation)
    : Boolean(options?.currentWarRefreshObservation);
  const recordMailFetchAttempt = (identityMismatch = false): void => {
    if (!refreshContext) return;
    const summary = getCurrentWarRefreshCycleSummary(refreshContext);
    summary.mailRefetchAttempts += 1;
    const miss = refreshContext.unsuccessfulFetchByClanTag?.get(
      canonicalCurrentWarSnapshotClanKey(tag),
    );
    if (identityMismatch) summary.mailRefetchReasons.identity_mismatch += 1;
    else if (miss?.observation.kind === "deferred") summary.mailRefetchReasons.previous_deferred += 1;
    else if (miss) summary.mailRefetchReasons.previous_failure += 1;
    else summary.mailRefetchReasons.missing_snapshot += 1;
  };
  const fetchCurrentWar = async (identityMismatch = false) => {
    recordMailFetchAttempt(identityMismatch);
    const requestOrder = refreshContext
      ? reserveCurrentWarSnapshotRequest(refreshContext)
      : 0;
    const liveWar = await cocService.getCurrentWar(`#${normalizedTag}`).catch(() => null);
    if (refreshContext && liveWar) {
      return recordSuccessfulCurrentWarCycleSnapshot(
        refreshContext,
        normalizedTag,
        liveWar,
        requestOrder,
      )?.war ?? null;
    }
    return liveWar;
  };
  let war = refreshContext
    ? cycleObservation?.war ?? null
    : options?.currentWarRefreshObservation?.war ?? null;
  if (!war) war = await fetchCurrentWar();
  const initialCurrentWar = await loadWarMailCurrentWarRenderRow({
    guildId,
    normalizedTag,
  });
  if (
    usedCycleWarObservation &&
    !isCurrentWarSnapshotCompatibleWithPersistedRow(war, initialCurrentWar)
  ) {
    invalidateCurrentWarCycleSnapshot(refreshContext!, normalizedTag);
    usedCycleWarObservation = false;
    war = await fetchCurrentWar(true);
  }
  if (refreshContext && usedCycleWarObservation) {
    getCurrentWarRefreshCycleSummary(refreshContext).mailReuse += 1;
  }
  const warState = deriveWarState(war?.state);
  const livePreparationStartTime = parseCocApiTime(
    war?.preparationStartTime ?? null,
  );
  const opponentTag = normalizeTag(String(war?.opponent?.tag ?? ""));
  const opponentName =
    sanitizeClanName(String(war?.opponent?.name ?? "")) ?? "Unknown";
  const clanName =
    trackedConfig.name ??
    sanitizeClanName(String(war?.clan?.name ?? "")) ??
    `#${normalizedTag}`;

  const syncIdentity = resolveCurrentWarSyncIdentity({
    clanTag: tag,
    warState,
    liveWarStartTime: war?.startTime ?? null,
    liveOpponentTag: opponentTag || null,
    currentWarId: initialCurrentWar?.warId ?? null,
    currentWarStartTime: initialCurrentWar?.startTime ?? null,
    currentWarOpponentTag: initialCurrentWar?.opponentTag ?? null,
  });
  const reconciledContext = await targetedWarMailIdentityResolver.resolve({
    client: options?.targetedWarReconcileClient ?? null,
    cocService,
    guildId,
    normalizedTag,
    liveWarState: warState,
    liveWarStartMs: parseCocApiTime(war?.startTime),
    liveOpponentTag: opponentTag || null,
    activeWarSyncIdentity: syncIdentity,
    currentWarRow: initialCurrentWar,
  });
  const currentWarForRender = reconciledContext.currentWarRow;
  const currentWarRenderState =
    buildWarMailCurrentWarRenderState(currentWarForRender);
  const resolvedCurrentWarIdentity = reconciledContext.identity;
  const syncIdentityForRender = resolvedCurrentWarIdentity
    ? buildActiveWarSyncIdentity({
        warState,
        warId: resolvedCurrentWarIdentity.warId,
        warStartTime: resolvedCurrentWarIdentity.startTime,
        opponentTag: resolvedCurrentWarIdentity.opponentTag,
      })
    : syncIdentity;
  const warIdForSync = syncIdentityForRender.warId;
  const warStartTimeForSync = syncIdentityForRender.warStartTime;
  const preparationStartTimeForSync = resolveActiveWarPreparationStartTime({
    livePreparationStartTime,
    persistedPreparationStartTime: currentWarRenderState.prepStartTime,
    warStartTime: warStartTimeForSync,
  });
  const activeWarCycleContext =
    guildId && preparationStartTimeForSync
      ? await activeWarSyncResolutionService.loadActiveWarCycleContext({
          guildId,
          preparationStartTimes: [preparationStartTimeForSync],
        })
      : null;
  const warIdForSyncNumber =
    warIdForSync !== null && Number.isFinite(Number(warIdForSync))
      ? Math.trunc(Number(warIdForSync))
      : null;
  const fallbackResolution = await resolveMatchTypeWithFallback({
    guildId,
    clanTag: normalizedTag,
    opponentTag,
    warState,
    currentWarId: syncIdentityForRender.warId ?? null,
    currentWarStartTime: syncIdentityForRender.warStartTime ?? null,
    currentWarOpponentTag: syncIdentityForRender.opponentTag ?? null,
    activeWarId: warIdForSync,
    activeWarStartTime: warStartTimeForSync,
    activeOpponentTag: syncIdentityForRender.opponentTag ?? opponentTag,
    existingMatchType: currentWarRenderState.matchType,
    existingInferredMatchType: currentWarRenderState.inferredMatchType ?? null,
  });
  let appliedResolution = chooseMatchTypeResolution({
    confirmedCurrent: fallbackResolution.confirmedCurrent,
    liveOpponent: null,
    storedSync: fallbackResolution.storedSync,
    unconfirmedCurrent: fallbackResolution.unconfirmedCurrent,
  });
  let inferredMatchType =
    appliedResolution?.inferred ??
    Boolean(currentWarRenderState.inferredMatchType);
  let matchType: "FWA" | "BL" | "MM" | "UNKNOWN" =
    appliedResolution?.matchType === "SKIP"
      ? "UNKNOWN"
      : (appliedResolution?.matchType ?? "UNKNOWN");
  let outcome = resolveFwaOutcomeFromCurrentWarState({
    matchType,
    currentWarOutcome: currentWarRenderState.outcome,
    currentWarOutcomeConfirmed: appliedResolution?.confirmed === true,
    projectedOutcome: null,
  });
  const fallbackOpponentTag = currentWarRenderState.opponentTag ?? null;
  const effectiveOpponentTag = opponentTag || fallbackOpponentTag;
  const effectiveOpponentName = opponentTag
    ? opponentName
    : (currentWarRenderState.opponentName ?? opponentName);
  const hasLiveWar = warState !== "notInWar" && Boolean(opponentTag);
  const hasStoredWarIdentity = Boolean(
    (currentWarRenderState.warId !== null &&
      currentWarRenderState.warId !== undefined &&
      Number.isFinite(Number(currentWarRenderState.warId))) ||
    currentWarRenderState.startTime,
  );
  const freezeRefresh =
    !hasLiveWar && hasStoredWarIdentity && Boolean(effectiveOpponentTag);
  const syncRow = await pointsSyncService
    .getCurrentSyncForClan({
      guildId,
      clanTag: normalizedTag,
      warId: warIdForSync,
      warStartTime: warStartTimeForSync,
    })
    .catch(() => null);
  const canonicalActiveCycle =
    options?.activeCycleSyncNumber === undefined &&
    options?.activeCycleConflict === undefined &&
    guildId &&
    syncIdentityForRender.positivelyResolved &&
    opponentTag
      ? await activeWarSyncResolutionService.resolveActiveWarSyncFromCanonicalCycle(
          {
            guildId,
            identity: syncIdentityForRender,
            preparationStartTime: preparationStartTimeForSync,
            matchType: appliedResolution?.matchType ?? null,
            inferredMatchType: appliedResolution?.inferred ?? inferredMatchType,
            sameWarPersistedSyncNumber:
              syncRow && syncRow.needsValidation === false
                ? syncRow.syncNum
                : null,
            activeCycleContext: activeWarCycleContext ?? undefined,
            persistCanonical: shouldPersistActiveFwaSync({
              matchType: appliedResolution?.matchType,
              inferredMatchType:
                appliedResolution?.inferred ?? inferredMatchType,
              confirmed: appliedResolution?.confirmed,
            }),
          },
        )
      : null;
  const activeCycleDiscovery =
    options?.activeCycleSyncNumber !== undefined ||
    options?.activeCycleConflict !== undefined
      ? {
          syncNumber: options?.activeCycleSyncNumber ?? null,
          conflict: options?.activeCycleConflict === true,
        }
      : canonicalActiveCycle?.source === "active_war_ambiguous"
        ? { syncNumber: null, conflict: true }
        : canonicalActiveCycle?.syncNumber !== null &&
            canonicalActiveCycle?.syncNumber !== undefined
          ? { syncNumber: canonicalActiveCycle.syncNumber, conflict: false }
          : { syncNumber: null, conflict: false };
  let activeWarSyncConflict =
    canonicalActiveCycle?.source === "active_war_ambiguous";
  const syncResolution = resolveActiveWarSyncNumberReadOnly({
    identity: syncIdentityForRender,
    latestPersistedSyncNumber: sourceSync,
    // A needs-validation row is lifecycle-dirty evidence, not an authoritative
    // current-war sync. Keep it available below for status/diagnostics, but do
    // not let it participate in parity resolution.
    sameWarPersistedSyncNumber:
      canonicalActiveCycle?.source === "active_war_ambiguous"
        ? null
        : syncRow && syncRow.needsValidation === false
          ? syncRow.syncNum
          : null,
    activeCycleSyncNumber: activeCycleDiscovery.syncNumber,
    activeCycleConflict: activeCycleDiscovery.conflict,
  });
  let resolvedCurrentSyncNum = syncResolution.syncNumber;
  const lifecycle =
    syncRow === null
      ? null
      : {
          confirmedByClanMail: Boolean(syncRow.confirmedByClanMail),
          needsValidation: Boolean(syncRow.needsValidation),
          lastSuccessfulPointsApiFetchAt:
            syncRow.lastSuccessfulPointsApiFetchAt ?? null,
          lastKnownSyncNumber:
            syncRow.lastKnownSyncNumber !== null &&
            syncRow.lastKnownSyncNumber !== undefined &&
            Number.isFinite(syncRow.lastKnownSyncNumber)
              ? Math.trunc(syncRow.lastKnownSyncNumber)
              : null,
          warId: syncRow.warId ?? null,
          opponentTag: syncRow.opponentTag ?? null,
          warStartTime: syncRow.warStartTime ?? null,
        };
  const routineDecision = options?.routine
    ? await pointsDirectFetchGate.evaluatePollerFetch({
        guildId,
        clanTag: normalizedTag,
        pollerSource: "mail_refresh_loop",
        requestedReason: options?.fetchReason ?? "mail_refresh",
        preferredAllowedReason: options?.fetchReason ?? "mail_refresh",
        warState,
        warStartTime: warStartTimeForSync,
        warEndTime: currentWarRenderState.endTime ?? null,
        currentSyncNumber: resolvedCurrentSyncNum,
        lifecycle,
        activeWarId: warIdForSync,
        activeOpponentTag: effectiveOpponentTag || null,
      })
    : {
        allowed: true,
        outcome: "allowed" as const,
        decisionCode: "manual_override" as const,
        reason: "Manual mail preview fetch.",
        fetchReason: options?.fetchReason ?? ("mail_preview" as const),
        lockState: "unlocked" as const,
      };
  const fetchReason =
    options?.fetchReason ??
    routineDecision.fetchReason ??
    (options?.routine ? "mail_refresh" : "mail_preview");
  logActiveWarSyncResolution({
    stage: "fwa_match_mail_embed",
    guildId,
    clanTag: normalizedTag,
    pointsLockPreventedLiveValidation: options?.routine
      ? !routineDecision.allowed
      : null,
    resolution: syncResolution,
  });
  if (options?.routine && !routineDecision.allowed) {
    const line = `[fwa-mail] points fetch skipped guild=${guildId} clan=#${normalizedTag} outcome=${routineDecision.outcome} code=${routineDecision.decisionCode} reason=${routineDecision.reason}`;
    const logLevel = resolveRoutineBlockedPointsFetchSkipLogLevel({
      guildId,
      clanTag: normalizedTag,
      fetchReason,
      outcome: routineDecision.outcome,
      decisionCode: routineDecision.decisionCode,
    });
    if (logLevel === "info") {
      console.info(line);
    } else {
      console.debug(line);
    }
  }

  const currentWarStoredIdentitySafe = canPreserveCurrentWarPointsForActiveWar({
    currentWar: currentWarForRender,
    activeWarId: warIdForSync,
    activeWarStartTime: warStartTimeForSync,
    activeOpponentTag: effectiveOpponentTag || null,
  });
  const syncStoredIdentitySafe =
    syncRow !== null &&
    canPreserveCurrentWarPointsForActiveWar({
      currentWar: {
        warId: syncRow.warId ?? null,
        startTime: syncRow.warStartTime ?? null,
        opponentTag: syncRow.opponentTag ?? null,
      },
      activeWarId: warIdForSync,
      activeWarStartTime: warStartTimeForSync,
      activeOpponentTag: effectiveOpponentTag || null,
    });
  const storedPrimaryBalance = currentWarStoredIdentitySafe
    ? (currentWarRenderState.fwaPoints ??
      (syncStoredIdentitySafe ? (syncRow?.clanPoints ?? null) : null))
    : syncStoredIdentitySafe
      ? syncRow?.clanPoints ?? null
      : null;
  const storedOpponentBalance = currentWarStoredIdentitySafe
    ? (currentWarRenderState.opponentFwaPoints ??
      (syncStoredIdentitySafe ? (syncRow?.opponentPoints ?? null) : null))
    : syncStoredIdentitySafe
      ? syncRow?.opponentPoints ?? null
      : null;
  let validatedPrimaryBalance: number | null = null;
  let validatedOpponentBalance: number | null = null;
  let primarySnapshot: PointsSnapshot | null = null;
  let opponentSnapshot: PointsSnapshot | null = null;
  let pointsInference: MatchTypeResolution | null = null;
  if (opponentTag && hasLiveWar && routineDecision.allowed) {
    primarySnapshot = await getClanPointsCached(
      settings,
      cocService,
      normalizedTag,
      resolvedCurrentSyncNum,
      undefined,
      {
        requiredOpponentTag: opponentTag,
        fetchReason,
        warContext: {
          guildId,
          warId: warIdForSync,
          warStartTime: warStartTimeForSync,
          opponentTag,
          currentSyncNumber: resolvedCurrentSyncNum,
          sourceSyncNumber: sourceSync,
        },
      },
    ).catch(() => null);
    opponentSnapshot = await getClanPointsCached(
      settings,
      cocService,
      opponentTag,
      resolvedCurrentSyncNum,
      undefined,
      {
        requiredOpponentTag: normalizedTag,
        fetchReason,
        fallbackTrackedClanTag: normalizedTag,
        warContext: {
          guildId,
          warId: warIdForSync,
          warStartTime: warStartTimeForSync,
          opponentTag: normalizedTag,
          currentSyncNumber: resolvedCurrentSyncNum,
          sourceSyncNumber: sourceSync,
        },
      },
    ).catch(() => null);
  }
  const siteCurrentFromPrimary = Boolean(
    opponentTag &&
    primarySnapshot !== null &&
    isPointsSiteUpdatedForOpponent(primarySnapshot, opponentTag, sourceSync),
  );
  const siteCurrent = opponentTag
    ? isPointsValidationCurrentForMatchup({
        primarySnapshot,
        opponentSnapshot,
        opponentTag,
        sourceSync,
      })
    : false;
  if (opponentTag) {
    validatedPrimaryBalance = resolveCurrentMatchupBalance(
      primarySnapshot,
      siteCurrent,
    );
    validatedOpponentBalance = resolveCurrentMatchupBalance(
      opponentSnapshot,
      siteCurrent,
    );
  }
  const storedPointsFallbackAvailable =
    options?.routine === true &&
    !siteCurrent &&
    storedPrimaryBalance !== null &&
    storedOpponentBalance !== null;
  if (opponentTag) {
    const knownBlacklistEvidence = await findKnownBlacklistEvidence([opponentTag]);
    const winnerBoxNotMarkedFwa = hasWinnerBoxNotMarkedFwaSignal(
      primarySnapshot?.winnerBoxText ?? null,
    );
    const strongOpponentEvidencePresent =
      opponentSnapshot?.notFound === true ||
      opponentSnapshot?.activeFwa === true ||
      opponentSnapshot?.activeFwa === false;
    const activeWarInference = buildActiveWarMatchInferenceOptions({
      warState,
      clanAttacksUsed: war?.clan?.attacks ?? null,
      clanStars: war?.clan?.stars ?? currentWarRenderState.clanStars ?? null,
      opponentStars:
        war?.opponent?.stars ?? currentWarRenderState.opponentStars ?? null,
    });
    pointsInference = toMatchTypeResolutionFromPointsInference(
      inferMatchTypeFromPointsSnapshots(primarySnapshot, opponentSnapshot, {
        knownBlacklistSource: resolveKnownBlacklistSource(
          knownBlacklistEvidence,
          opponentTag,
        ),
        winnerBoxNotMarkedFwa,
        opponentEvidenceMissingOrNotCurrent:
          !siteCurrent || !strongOpponentEvidencePresent,
        ...activeWarInference,
      }),
    );
    const guardedFallbackResolution =
      applyExplicitOpponentNotFoundFallbackGuard({
        fallbackResolution,
        opponentNotFoundExplicitly: opponentSnapshot?.notFound === true,
        hasSameWarExplicitFwaConfirmation: hasSameWarExplicitFwaConfirmation({
          fallbackResolution,
          currentWarStartTime: currentWarRenderState.startTime ?? null,
          currentWarOpponentTag: currentWarRenderState.opponentTag ?? null,
          activeWarStartTime: getWarStartDateForSync(null, war),
          activeOpponentTag: opponentTag,
        }),
      });
    appliedResolution = chooseMatchTypeResolution({
      confirmedCurrent: guardedFallbackResolution.confirmedCurrent,
      liveOpponent: pointsInference,
      storedSync: guardedFallbackResolution.storedSync,
      unconfirmedCurrent: guardedFallbackResolution.unconfirmedCurrent,
    });
    inferredMatchType =
      appliedResolution?.inferred ??
      Boolean(currentWarRenderState.inferredMatchType);
    matchType =
      appliedResolution?.matchType === "SKIP"
        ? "UNKNOWN"
        : (appliedResolution?.matchType ?? "UNKNOWN");
    if (
      options?.activeCycleSyncNumber === undefined &&
      options?.activeCycleConflict === undefined &&
      guildId &&
      syncIdentityForRender.positivelyResolved &&
      opponentTag
    ) {
      const canonicalActiveCycleAfterInference =
        await activeWarSyncResolutionService.resolveActiveWarSyncFromCanonicalCycle(
          {
            guildId,
            identity: syncIdentityForRender,
            preparationStartTime: preparationStartTimeForSync,
            matchType,
            inferredMatchType,
            sameWarPersistedSyncNumber:
              syncRow && syncRow.needsValidation === false
                ? syncRow.syncNum
                : null,
            activeCycleContext: activeWarCycleContext ?? undefined,
            persistCanonical: shouldPersistActiveFwaSync({
              matchType,
              inferredMatchType,
              confirmed: appliedResolution?.confirmed,
            }),
          },
        );
      if (
        canonicalActiveCycleAfterInference.source === "active_war_ambiguous"
      ) {
        activeWarSyncConflict = true;
        resolvedCurrentSyncNum = null;
      } else if (canonicalActiveCycleAfterInference.syncNumber !== null) {
        resolvedCurrentSyncNum = canonicalActiveCycleAfterInference.syncNumber;
      }
    }
    if (appliedResolution) {
      logMatchTypeResolution({
        stage: "mail_embed",
        clanTag: normalizedTag,
        opponentTag,
        warId: currentWarRenderState.warId ?? null,
        source: appliedResolution.source,
        matchType: appliedResolution.matchType,
        inferred: appliedResolution.inferred,
        confirmed: appliedResolution.confirmed,
      });
    }
    const syncIsFwaSignal =
      appliedResolution?.syncIsFwa ??
      (matchType === "FWA" ? true : matchType === "BL" ? false : false);
    if (opponentSnapshot) {
      console.info(
        `[fwa-matchtype] stage=mail_embed_active_fwa clan=#${normalizedTag} opponent=#${opponentTag} parsed_active_fwa=${opponentSnapshot.activeFwa === null ? "unknown" : opponentSnapshot.activeFwa ? "yes" : "no"} not_found=${opponentSnapshot.notFound ? "1" : "0"} source=${appliedResolution?.source ?? "none"} sync_is_fwa=${syncIsFwaSignal ? "1" : "0"}`,
      );
    }
    const siteSyncObservedForWrite = resolveObservedSyncNumberForMatchup({
      primarySnapshot,
      opponentSnapshot,
    });
    const finalResolvedCurrentSyncNum = resolveFinalActiveWarSyncNumber({
      baseSyncNumber: resolvedCurrentSyncNum,
      row: syncRow,
      observedSyncNumber: siteSyncObservedForWrite,
      siteCurrent,
      opponentNotFound: opponentSnapshot?.notFound === true,
      warId: warIdForSync,
      warStartTime: warStartTimeForSync,
      activeCycleConflict: activeWarSyncConflict,
    });
    const safeFwaPointsProjection =
      !siteCurrent && matchType === "FWA" && warStartTimeForSync
        ? await resolveSafeFwaPointsProjection({
            guildId,
            clanTag: normalizedTag,
            opponentTag,
            activeWar: {
              trackedClanTag: normalizedTag,
              warId: warIdForSync,
              warStartTime: warStartTimeForSync,
              prepStartTime: preparationStartTimeForSync,
              syncNumber: finalResolvedCurrentSyncNum,
              matchType,
              inferredMatchType,
              warState,
            },
            resolver: options?.pointsEstimateResolver,
          }).catch((error) => {
            console.debug(
              `[fwa-points-estimate] stage=mail_embed outcome=unavailable clan=#${normalizedTag} opponent=#${opponentTag} error=${String(error)}`,
            );
            return null;
          })
        : null;
    const safeProjectedOutcome = safeFwaPointsProjection
      ? deriveProjectedOutcome(
          normalizedTag,
          opponentTag,
          safeFwaPointsProjection.clanBalance,
          safeFwaPointsProjection.opponentBalance,
          finalResolvedCurrentSyncNum,
        )
      : null;
    const derivedOutcome = deriveProjectedOutcome(
      normalizedTag,
      opponentTag,
      validatedPrimaryBalance,
      validatedOpponentBalance,
      finalResolvedCurrentSyncNum,
    );
    outcome = resolveFwaOutcomeFromCurrentWarState({
      matchType,
      currentWarOutcome: currentWarRenderState.outcome,
      currentWarOutcomeConfirmed: appliedResolution?.confirmed === true,
      projectedOutcome: siteCurrent ? derivedOutcome : safeProjectedOutcome,
    });
    const outcomeSource: FwaMailOutcomeSource =
      appliedResolution?.confirmed === true &&
      toWinLoseOutcome(currentWarRenderState.outcome) !== null
        ? "confirmed_current_war"
        : siteCurrent && toWinLoseOutcome(outcome) !== null
          ? "validated_current_website"
          : safeProjectedOutcome !== null
            ? "safe_persisted_projection"
            : "unresolved";
    logFwaMailOutcomeResolution({
      stage: "mail_embed",
      guildId,
      clanTag: normalizedTag,
      opponentTag,
      warId: warIdForSync,
      syncNumber: finalResolvedCurrentSyncNum,
      source: outcomeSource,
      outcome: toWinLoseOutcome(outcome) ?? "UNKNOWN",
    });
    if (
      siteCurrent &&
      !siteCurrentFromPrimary &&
      opponentSnapshot?.snapshotSource === "tracked_clan_fallback"
    ) {
      console.info(
        `[fwa-sync-validation] stage=mail_embed proof=tracked_fallback clan=#${normalizedTag} opponent=#${opponentTag} sync=${siteSyncObservedForWrite ?? "unknown"}`,
      );
    }
    await persistClanPointsSyncIfCurrent({
      guildId,
      clanTag: normalizedTag,
      warId: warIdForSyncNumber,
      warStartTime: warStartTimeForSync,
      siteCurrent,
      syncNum: siteSyncObservedForWrite,
      opponentTag,
      clanPoints: primarySnapshot?.balance ?? null,
      opponentPoints: opponentSnapshot?.balance ?? null,
      outcome: matchType === "FWA" ? outcome : null,
      isFwa: syncIsFwaSignal,
      fetchedAtMs: primarySnapshot?.fetchedAtMs ?? null,
      fetchReason,
      matchType,
      opponentNotFound: opponentSnapshot?.notFound ?? false,
    });
  }

  const mailRevisionDecision =
    await resolveMailRevisionDecisionForRenderedState({
      client: null,
      guildId,
      tag: normalizedTag,
      hasMailChannel: Boolean(trackedConfig.mailChannelId),
      inferredMatchType,
      warId: warIdForSyncNumber,
      warStartMs: warStartTimeForSync?.getTime?.() ?? null,
      opponentTag: effectiveOpponentTag || null,
      matchType:
        matchType === "FWA" || matchType === "BL" || matchType === "MM"
          ? matchType
          : "UNKNOWN",
      expectedOutcome: matchType === "FWA" ? (outcome ?? "UNKNOWN") : null,
      draft: options?.revisionOverride ?? null,
    });
  const effectiveRevisionFields = mailRevisionDecision.effectiveRevisionFields;
  const mailMatchType = effectiveRevisionFields?.matchType ?? matchType;
  const mailInferredMatchType = mailRevisionDecision.appliedDraftRevision
    ? false
    : mailRevisionDecision.confirmedRevisionBaseline
      ? false
      : inferredMatchType;
  const mailExpectedOutcome =
    mailMatchType === "FWA"
      ? (effectiveRevisionFields?.expectedOutcome ?? outcome ?? "UNKNOWN")
      : null;

  const history = new WarEventHistoryService(cocService);
  let planText = "War plan unavailable.";
  const customOrDefaultPlan = await history.buildWarPlanText(
    guildId,
    mailMatchType === "UNKNOWN" ? "FWA" : mailMatchType,
    mailExpectedOutcome,
    normalizedTag,
    effectiveOpponentName,
    hasLiveWar && warState === "inWar" ? "battle" : "prep",
    clanName,
  );
  if (customOrDefaultPlan) {
    planText = customOrDefaultPlan;
  } else if (mailMatchType === "BL") {
    planText = [
      `# ⚫ ${clanName} vs ${effectiveOpponentName} 🏴‍☠️`,
      "Everyone switch to WAR BASES!!",
      "This is our opportunity to gain some extra FWA points!",
      "➕ 30+ people switch to war base = +1 point",
      "➕ 60% total destruction = +1 point",
      "➕ win war = +1 point",
      "---",
      "If you need war base, check https://clashofclans-layouts.com/ or bases",
    ].join("\n");
  } else if (mailMatchType === "MM") {
    planText = [
      `# ⚪ ${clanName} vs ${effectiveOpponentName} :sob:`,
      "Keep WA base active, attack what you can!",
    ].join("\n");
  }

  const battleTargetMs = parseCocApiTime(war?.endTime);
  const warStartMs = parseCocApiTime(war?.startTime);
  const fallbackWarStartMs = currentWarRenderState.startTime
    ? currentWarRenderState.startTime.getTime()
    : null;
  const effectiveWarStartMs =
    syncIdentityForRender.warStartTime?.getTime() ??
    warStartMs ??
    fallbackWarStartMs;
  const liveExpectedOutcome =
    matchType === "FWA" ? (outcome ?? "UNKNOWN") : null;
  const remainingText = formatDiscordRelativeMs(
    warState === "preparation" ? effectiveWarStartMs : battleTargetMs,
  );
  const warId = syncIdentityForRender.warId
    ? Math.trunc(Number(syncIdentityForRender.warId))
    : null;
  const effectiveOpponentTagForRender =
    syncIdentityForRender.opponentTag ?? effectiveOpponentTag;
  let displayClanStars = war?.clan?.stars ?? null;
  let displayOpponentStars = war?.opponent?.stars ?? null;
  let displayClanDestruction = war?.clan?.destructionPercentage ?? null;
  let displayOpponentDestruction = war?.opponent?.destructionPercentage ?? null;
  let statusLabel = mailStatusLabelForState(warState);
  let timeFieldName =
    warState === "preparation" ? "Prep Day Remaining" : "Battle Day Remaining";
  let timeFieldValue = remainingText;
  let finalOutcomeLabel: "WIN" | "LOSS" | "DRAW" | "UNKNOWN" | null = null;
  if (freezeRefresh) {
    const finalResult = await history.getWarEndResultSnapshot({
      clanTag: normalizedTag,
      opponentTag: effectiveOpponentTag ?? opponentTag,
      fallbackClanStars: currentWarRenderState.clanStars ?? null,
      fallbackOpponentStars: currentWarRenderState.opponentStars ?? null,
      warStartTime: currentWarRenderState.startTime ?? null,
    });
    const endedAtMs =
      finalResult.warEndTime?.getTime() ??
      currentWarRenderState.endTime?.getTime() ??
      battleTargetMs ??
      null;
    displayClanStars = finalResult.clanStars;
    displayOpponentStars = finalResult.opponentStars;
    displayClanDestruction = finalResult.clanDestruction;
    displayOpponentDestruction = finalResult.opponentDestruction;
    statusLabel = "War Ended";
    timeFieldName = "Time Ended";
    timeFieldValue = formatDiscordFullAndRelativeMs(endedAtMs);
    finalOutcomeLabel = formatWarResultLabel(finalResult.resultLabel);
  }
  const warStatsLines = buildWarStatsLines({
    clanStars: displayClanStars,
    opponentStars: displayOpponentStars,
    clanAttacks: war?.clan?.attacks ?? null,
    opponentAttacks: war?.opponent?.attacks ?? null,
    teamSize: war?.teamSize ?? null,
    attacksPerMember: war?.attacksPerMember ?? null,
    clanDestruction: displayClanDestruction,
    opponentDestruction: displayOpponentDestruction,
  });

  const unavailableReasons: string[] = [];
  if (!trackedConfig.mailChannelId) {
    unavailableReasons.push("Tracked clan mail channel is not configured.");
  }

  const embed = new EmbedBuilder()
    .setTitle(
      `Event: ${mailStatusTitleForState(warState)} - ${clanName} (#${normalizedTag})`,
    )
    .setColor(
      resolveWarMailEmbedColor({
        matchType: mailMatchType,
        expectedOutcome: mailExpectedOutcome,
      }),
    )
    .setFooter({ text: `War ID: ${warId ?? "unknown"}` })
    .setTimestamp(new Date());
  embed.addFields(
    {
      name: "Opponent",
      value: `${effectiveOpponentName} (${effectiveOpponentTagForRender ? `#${effectiveOpponentTagForRender}` : "unknown"})`,
      inline: false,
    },
    {
      name: "War Status",
      value: statusLabel,
      inline: true,
    },
    {
      name: timeFieldName,
      value: timeFieldValue,
      inline: true,
    },
    {
      name: "Match Type",
      value: mailMatchType,
      inline: true,
    },
  );
  if (mailMatchType === "FWA" && mailExpectedOutcome) {
    embed.addFields({
      name: "Expected Outcome",
      value: mailExpectedOutcome,
      inline: true,
    });
  }
  if (finalOutcomeLabel) {
    embed.addFields({
      name: "Final Result",
      value: finalOutcomeLabel,
      inline: true,
    });
  }
  embed.addFields({
    name: "War Stats",
    value: warStatsLines.join("\n"),
    inline: false,
  });
  if (storedPointsFallbackAvailable) {
    embed.addFields({
      name: "Stored Points",
      value: `${storedPrimaryBalance} - ${storedOpponentBalance} (current points unavailable)`,
      inline: true,
    });
  }
  if (unavailableReasons.length > 0) {
    embed.addFields({
      name: "Warnings",
      value: unavailableReasons
        .map((reason) => `:warning: ${reason}`)
        .join("\n"),
      inline: false,
    });
  }

  const renderResult = buildWarMailEmbedRenderResult({
    matchType: mailMatchType,
    expectedOutcome: mailExpectedOutcome,
    unavailableReasons,
  });

  return {
    embed,
    planText,
    inferredMatchType: mailInferredMatchType,
    mailChannelId: trackedConfig.mailChannelId,
    clanRoleId: trackedConfig.clanRoleId,
    warId,
    opponentTag: effectiveOpponentTagForRender || null,
    warStartMs: effectiveWarStartMs,
    freezeRefresh,
    currentWarRevisionFingerprint: buildWarMailCurrentWarRevisionFingerprint(currentWarForRender ?? initialCurrentWar),
    liveWarUnavailable: war === null,
    unavailableReasons,
    matchType: mailMatchType,
    expectedOutcome: mailExpectedOutcome,
    mailRevisionDecision,
    renderResult,
  };
}

export const buildWarMailEmbedForTagForTest = buildWarMailEmbedForTag;

type FwaMailConfirmExpectedIdentity = Readonly<{
  guildId: string;
  clanTag: string;
  warId: number;
  startTime: Date;
  opponentTag: string;
}>;

type FwaMailConfirmGuardIdentity = FwaMailConfirmExpectedIdentity &
  Readonly<{
    updatedAt: Date;
    storedOpponentTag: string;
  }>;

type FwaMailConfirmPreviousPostedSnapshot = Readonly<{
  channelId: string;
  messageId: string;
  matchType: "FWA" | "BL" | "MM" | "SKIP" | "UNKNOWN";
  expectedOutcome: "WIN" | "LOSE" | "UNKNOWN" | null;
}>;

type FwaMailRefreshRenderer = (
  guildId: string,
  tag: string,
  options?: {
    fetchReason?: PointsApiFetchReason;
    routine?: boolean;
    activeCycleSyncNumber?: number | null;
    activeCycleConflict?: boolean;
    currentWarRefreshObservation?: {
      war: Awaited<ReturnType<CoCService["getCurrentWar"]>>;
    };
    currentWarSnapshotCycleContext?: CurrentWarSnapshotCycleContext;
  },
) => ReturnType<typeof buildWarMailEmbedForTag>;

const buildWarMailEmbedForTagForRefreshDefault: FwaMailRefreshRenderer = async (
  guildId,
  tag,
  options,
) => buildWarMailEmbedForTag(new CoCService(), guildId, tag, options);

let buildWarMailEmbedForTagForRefresh: FwaMailRefreshRenderer =
  buildWarMailEmbedForTagForRefreshDefault;

type FwaMailConfirmRendererOptions = NonNullable<
  Parameters<typeof buildWarMailEmbedForTag>[3]
>;

type FwaMailConfirmRenderer = (
  guildId: string,
  tag: string,
  options: FwaMailConfirmRendererOptions &
    Required<
      Pick<
        FwaMailConfirmRendererOptions,
        "fetchReason" | "targetedWarReconcileClient"
      >
    >,
) => ReturnType<typeof buildWarMailEmbedForTag>;

type FwaMailConfirmRuntime = {
  render: FwaMailConfirmRenderer;
  refreshCurrentNotifyPost: (
    guildId: string,
    clanTag: string,
  ) => Promise<boolean>;
};

type FwaMailConfirmRuntimeFactory = (client: Client) => FwaMailConfirmRuntime;

const createFwaMailConfirmRuntimeDefault: FwaMailConfirmRuntimeFactory = (
  client,
) => {
  const cocService = new CoCService();
  return {
    render: (guildId, tag, options) =>
      buildWarMailEmbedForTag(cocService, guildId, tag, options),
    refreshCurrentNotifyPost: (guildId, clanTag) =>
      new WarEventLogService(client, cocService).refreshCurrentNotifyPost(
        guildId,
        clanTag,
      ),
  };
};

export const createFwaMailConfirmRuntimeDefaultForTest =
  createFwaMailConfirmRuntimeDefault;

let createFwaMailConfirmRuntime: FwaMailConfirmRuntimeFactory =
  createFwaMailConfirmRuntimeDefault;

export function setFwaMailPreviewPayloadForTest(
  key: string,
  payload: FwaMailPreviewPayload | null,
): void {
  const normalizedKey = String(key ?? "").trim();
  if (!normalizedKey) return;
  if (!payload) {
    fwaMailPreviewPayloads.delete(normalizedKey);
    return;
  }
  fwaMailPreviewPayloads.set(normalizedKey, payload);
}

export function clearFwaMailPreviewPayloadsForTest(): void {
  fwaMailPreviewPayloads.clear();
}

export function setFwaMailConfirmRendererForTest(
  renderer: FwaMailConfirmRenderer | null,
): void {
  createFwaMailConfirmRuntime = renderer
    ? (client) => ({
        render: renderer,
        refreshCurrentNotifyPost: () => Promise.resolve(true),
      })
    : createFwaMailConfirmRuntimeDefault;
}

export function setFwaMailConfirmRuntimeFactoryForTest(
  factory: FwaMailConfirmRuntimeFactory | null,
): void {
  createFwaMailConfirmRuntime = factory ?? createFwaMailConfirmRuntimeDefault;
}

export function setFwaMailRefreshRendererForTest(
  renderer: FwaMailRefreshRenderer | null,
): void {
  buildWarMailEmbedForTagForRefresh =
    renderer ?? buildWarMailEmbedForTagForRefreshDefault;
}

function buildFwaMailConfirmExpectedIdentity(params: {
  guildId: string;
  clanTag: string;
  warId: number | null | undefined;
  startTime: Date | null | undefined;
  opponentTag: string | null | undefined;
}): FwaMailConfirmExpectedIdentity | null {
  const guildId = String(params.guildId ?? "").trim();
  const clanTag = normalizeTag(params.clanTag);
  const warId =
    params.warId !== null &&
    params.warId !== undefined &&
    Number.isFinite(params.warId)
      ? Math.trunc(params.warId)
      : null;
  const startTime =
    params.startTime instanceof Date &&
    Number.isFinite(params.startTime.getTime())
      ? new Date(params.startTime.getTime())
      : null;
  const opponentTag = normalizeTag(String(params.opponentTag ?? ""));
  if (
    !guildId ||
    !clanTag ||
    warId === null ||
    warId <= 0 ||
    !startTime ||
    !opponentTag
  ) {
    return null;
  }
  return Object.freeze({
    guildId,
    clanTag,
    warId,
    startTime,
    opponentTag,
  });
}

async function rereadExactCurrentWarForFwaMailConfirm(
  identity: FwaMailConfirmExpectedIdentity,
): Promise<WarMailCurrentWarRenderRow | null> {
  const row = await loadWarMailCurrentWarRenderRow({
    guildId: identity.guildId,
    normalizedTag: identity.clanTag,
  });
  if (!row || !isActiveWarMailState(row.state)) return null;
  const rowWarId = toComparableSyncNumber(row.warId ?? null);
  const rowStartTimeMs = toWarStartMs(row.startTime);
  const rowOpponentTag = normalizeTag(String(row.opponentTag ?? ""));
  if (
    rowWarId !== identity.warId ||
    rowStartTimeMs !== identity.startTime.getTime() ||
    rowOpponentTag !== identity.opponentTag
  ) {
    return null;
  }
  return row;
}

function describeStoredOpponentTagForm(
  opponentTag: string | null | undefined,
): "bare" | "canonical" | "missing" {
  const trimmed = String(opponentTag ?? "").trim();
  if (!trimmed) return "missing";
  return trimmed.startsWith("#") ? "canonical" : "bare";
}

function canonicalizeStoredOpponentTag(
  opponentTag: string | null | undefined,
  fallbackOpponentTag: string,
): string {
  const canonical = normalizeClashTagWithHash(opponentTag ?? "");
  if (canonical) return canonical;
  return `#${fallbackOpponentTag}`;
}

type FwaMailPreSendGuardOutcomeReason =
  | "exact_identity"
  | "row_missing"
  | "war_inactive"
  | "identity_changed"
  | "revision_changed"
  | "raw_tag_form_changed"
  | "db_error";

function logWarMailPreSendGuardOutcome(params: {
  guildId: string;
  clanTag: string;
  warId: number;
  startTime: Date;
  opponentTag: string;
  storedOpponentTagForm: "bare" | "canonical" | "missing";
  result: "owned" | "retry_owned" | "stale" | "conflict" | "failed";
  reason: FwaMailPreSendGuardOutcomeReason;
  initialUpdateCount: number;
  retryUpdateCount?: number | null;
  interactionChannelId: string;
  interactionUserId: string;
  error?: unknown;
}): void {
  const context = [
    `guild=${params.guildId}`,
    `clan=#${params.clanTag}`,
    `war_id=${params.warId}`,
    `war_start=${params.startTime.toISOString()}`,
    `opponent=#${params.opponentTag}`,
    `stored_opponent_tag_form=${params.storedOpponentTagForm}`,
    `result=${params.result}`,
    `reason=${params.reason}`,
    `initial_update_count=${params.initialUpdateCount}`,
    params.retryUpdateCount !== undefined && params.retryUpdateCount !== null
      ? `retry_update_count=${params.retryUpdateCount}`
      : null,
    `interaction_channel_id=${params.interactionChannelId}`,
    `interaction_user_id=${params.interactionUserId}`,
  ]
    .filter((value): value is string => Boolean(value))
    .join(" ");
  const message = params.error
    ? `[fwa-mail] event=pre_send_guard ${context} error=${formatError(params.error)}`
    : `[fwa-mail] event=pre_send_guard ${context}`;
  if (params.result === "failed") {
    console.error(message);
  } else if (params.result === "stale" || params.result === "conflict") {
    console.warn(message);
  } else {
    console.info(message);
  }
}

async function updateExactCurrentWarAfterFwaMailConfirm(params: {
  identity: FwaMailConfirmGuardIdentity;
  channelId: string;
  currentWarState: CurrentWarConfirmedState | null;
}): Promise<number> {
  const data: Prisma.CurrentWarUpdateManyMutationInput = {
    channelId: params.channelId,
    inferredMatchType: params.currentWarState?.inferredMatchType ?? true,
    outcome: params.currentWarState?.outcome ?? null,
    updatedAt: new Date(),
  };
  if (params.currentWarState?.matchType != null) {
    data.matchType = params.currentWarState?.matchType;
  }
  data.opponentTag = canonicalizeStoredOpponentTag(
    params.identity.storedOpponentTag,
    params.identity.opponentTag,
  );
  const result = await prisma.currentWar.updateMany({
    where: {
      guildId: params.identity.guildId,
      clanTag: `#${params.identity.clanTag}`,
      warId: params.identity.warId,
      startTime: params.identity.startTime,
      opponentTag: params.identity.storedOpponentTag,
      updatedAt: params.identity.updatedAt,
      state: {
        in: ["preparation", "inWar"],
      },
    },
    data,
  });
  return result.count;
}

function logWarMailDiscordSendFailed(params: {
  guildId: string;
  clanTag: string;
  warId: number;
  startTime: Date;
  opponentTag: string;
  channelId: string;
  interactionChannelId: string;
  interactionUserId: string;
  error: unknown;
}): void {
  console.error(
    `[fwa-mail] event=discord_send_failed guild=${params.guildId} clan=#${params.clanTag} war_id=${params.warId} war_start=${params.startTime.toISOString()} opponent=#${params.opponentTag} mail_channel_id=${params.channelId} interaction_channel_id=${params.interactionChannelId} interaction_user_id=${params.interactionUserId} result=failed error=${formatError(params.error)}`,
  );
}

function logWarMailSendClaimFinalizeFailedAfterSend(params: {
  guildId: string;
  clanTag: string;
  warId: number;
  startTime: Date;
  opponentTag: string;
  channelId: string;
  messageId: string;
  interactionChannelId: string;
  interactionUserId: string;
  reason: "stale_claim" | "finalize_error";
  error?: unknown;
}): void {
  console.error(
    `[fwa-mail] event=send_claim_finalize_failed_after_send guild=${params.guildId} clan=#${params.clanTag} war_id=${params.warId} war_start=${params.startTime.toISOString()} opponent=#${params.opponentTag} mail_channel_id=${params.channelId} message_id=${params.messageId} interaction_channel_id=${params.interactionChannelId} interaction_user_id=${params.interactionUserId} result=orphaned_public_message reason=${params.reason}${params.error ? ` error=${formatError(params.error)}` : ""}`,
  );
}

function logWarMailSendClaimAcquireFailed(params: {
  guildId: string;
  clanTag: string;
  warId: number;
  startTime: Date;
  opponentTag: string;
  error: unknown;
}): void {
  console.error(
    `[fwa-mail] event=mail_send_claim guild=${params.guildId} clan=#${params.clanTag} war_id=${params.warId} war_start=${params.startTime.toISOString()} opponent=#${params.opponentTag} result=failed reason=acquire_error error=${formatError(params.error)}`,
  );
}

async function releaseFwaMailSendClaimForConfirm(params: {
  guildId: string;
  clanTag: string;
  warId: number;
  startTime: Date;
  opponentTag: string;
  sendKey: string;
  claimToken: string;
  reason: string;
  channelId?: string;
  messageId?: string;
}): Promise<boolean> {
  const context = [
    `guild=${params.guildId}`,
    `clan=#${params.clanTag}`,
    `war_id=${params.warId}`,
    `war_start=${params.startTime.toISOString()}`,
    `opponent=#${params.opponentTag}`,
    params.channelId ? `mail_channel_id=${params.channelId}` : null,
    params.messageId ? `message_id=${params.messageId}` : null,
  ]
    .filter((value): value is string => Boolean(value))
    .join(" ");
  try {
    const released = await warMailLifecycleService.releaseSendClaim({
      guildId: params.guildId,
      clanTag: params.clanTag,
      warId: params.warId,
      warStartTime: params.startTime,
      opponentTag: params.opponentTag,
      sendKey: params.sendKey,
      claimToken: params.claimToken,
      reason: params.reason,
    });
    if (released) {
      console.info(
        `[fwa-mail] event=mail_send_claim_release ${context} result=released reason=${params.reason}`,
      );
      return true;
    }
    console.warn(
      `[fwa-mail] event=mail_send_claim_release ${context} result=failed reason=${params.reason}`,
    );
    return false;
  } catch (error) {
    console.error(
      `[fwa-mail] event=mail_send_claim_release ${context} result=failed reason=${params.reason} error=${formatError(error)}`,
    );
    return false;
  }
}

function logWarMailPosted(params: {
  guildId: string;
  clanTag: string;
  warId: number;
  startTime: Date;
  opponentTag: string;
  channelId: string;
  messageId: string;
  interactionChannelId: string;
  interactionUserId: string;
  pingRole: boolean;
}): void {
  console.info(
    `[fwa-mail] event=mail_posted guild=${params.guildId} clan=#${params.clanTag} war_id=${params.warId} war_start=${params.startTime.toISOString()} opponent=#${params.opponentTag} mail_channel_id=${params.channelId} message_id=${params.messageId} interaction_channel_id=${params.interactionChannelId} interaction_user_id=${params.interactionUserId} ping_role=${params.pingRole ? "yes" : "no"} result=posted`,
  );
}

type ResolveLiveWarMailStatusParams = {
  client: Client | null | undefined;
  guildId: string | null;
  tag: string;
  warId: number | null | undefined;
  warStartTime?: Date | null;
  opponentTag?: string | null;
  emitDebugLog?: boolean;
};

type ResolvedLiveWarMailStatus = {
  status: WarMailLifecycleNormalizedStatus;
  mailStatusEmoji: string;
  debug: WarMailLifecycleStatusDebugInfo;
};

type ActiveWarMailLifecycleIdentity = {
  guildId: string;
  clanTag: string;
  warId: number | null;
  warStartTime: Date | null;
  opponentTag: string | null;
  channelId: string;
  messageId: string;
  postedAt?: Date;
};

type FwaMatchMailStatusDebugRow = {
  clanTag: string;
  clanName: string;
  warId: number | null;
  status: WarMailLifecycleNormalizedStatus;
  debug: WarMailLifecycleStatusDebugInfo;
};

type WarMailDebugTrackedTarget = {
  warId: string | null;
  channelId: string;
  messageId: string;
  source?: string | null;
};

/** Purpose: materialize structured mail-status debug snapshot for command rendering/logging. */
function buildWarMailStatusDebugSnapshot(params: {
  currentWarId: string | null;
  trackedTarget: WarMailDebugTrackedTarget | null;
  matchesCurrentMailConfig: boolean;
  status: WarMailLifecycleNormalizedStatus;
  reconciliationOutcome: WarMailLifecycleReconciliationOutcome;
  trackingCleared?: boolean;
}): WarMailLifecycleStatusDebugInfo {
  const trackedMailWarId =
    params.trackedTarget?.warId && params.trackedTarget.warId.trim()
      ? params.trackedTarget.warId.trim()
      : null;
  const trackedMessageExists =
    params.reconciliationOutcome === "exists"
      ? "yes"
      : params.reconciliationOutcome === "message_missing_confirmed" ||
          params.reconciliationOutcome === "channel_missing_confirmed"
        ? "no"
        : "unknown";
  const reconciliationCertainty =
    params.reconciliationOutcome === "exists" ||
    params.reconciliationOutcome === "message_missing_confirmed" ||
    params.reconciliationOutcome === "channel_missing_confirmed"
      ? "definitive"
      : params.reconciliationOutcome === "not_checked"
        ? "not_checked"
        : "uncertain";
  const debugReasonCode =
    params.status === "posted" && params.reconciliationOutcome === "exists"
      ? "live_matching_post_exists"
      : params.status === "deleted" &&
          params.reconciliationOutcome === "message_missing_confirmed"
        ? "tracked_post_missing_message"
        : params.status === "deleted" &&
            params.reconciliationOutcome === "channel_missing_confirmed"
          ? "tracked_post_missing_channel"
          : params.status === "deleted" &&
              params.reconciliationOutcome === "channel_inaccessible"
            ? "tracked_post_inaccessible_channel"
            : params.status === "posted" &&
                params.reconciliationOutcome === "transient_error"
              ? "transient_unverified"
              : "no_post_tracked";
  const debugReason =
    debugReasonCode === "live_matching_post_exists"
      ? "Tracked lifecycle message exists for the active war."
      : debugReasonCode === "tracked_post_missing_message"
        ? "Tracked lifecycle message is missing/deleted; lifecycle marked DELETED."
        : debugReasonCode === "tracked_post_missing_channel"
          ? "Tracked lifecycle channel is missing; lifecycle marked DELETED."
          : debugReasonCode === "tracked_post_inaccessible_channel"
            ? "Tracked lifecycle channel is inaccessible; lifecycle marked DELETED."
            : debugReasonCode === "transient_unverified"
              ? "Tracked lifecycle message could not be verified due to transient error."
              : "No tracked lifecycle message exists for this war.";
  return {
    currentWarId: params.currentWarId,
    trackedMailWarId,
    trackedChannelId: params.trackedTarget?.channelId ?? null,
    trackedMessageId: params.trackedTarget?.messageId ?? null,
    trackedMessageExists,
    currentWarConfigMatchesTrackedMessage: params.matchesCurrentMailConfig,
    winningSource: params.trackedTarget ? "WarMailLifecycle" : "none",
    finalNormalizedStatus: params.status,
    reconciliationOutcome: params.reconciliationOutcome,
    reconciliationCertainty,
    debugReasonCode,
    debugReason,
    environmentMismatchSignal:
      Boolean(params.currentWarId) &&
      Boolean(trackedMailWarId) &&
      params.currentWarId !== trackedMailWarId,
    trackingCleared: Boolean(params.trackingCleared),
  };
}

/** Purpose: render operator-focused lines that explain authoritative tracked mail status. */
function buildMailStatusDebugLines(
  debug: WarMailLifecycleStatusDebugInfo,
): string[] {
  const trackedExistsText =
    debug.trackedMessageExists === "yes"
      ? "yes"
      : debug.trackedMessageExists === "no"
        ? "no"
        : "unknown";
  const lines = [
    "`[MAIL DEBUG]`",
    `- Current war id: ${debug.currentWarId ?? "unknown"}`,
    `- Tracked mail war id: ${debug.trackedMailWarId ?? "none"}`,
    `- Tracked channel id: ${debug.trackedChannelId ?? "none"}`,
    `- Tracked message id: ${debug.trackedMessageId ?? "none"}`,
    `- Tracked message exists: ${trackedExistsText}`,
    `- Current war/config matches tracked: ${debug.currentWarConfigMatchesTrackedMessage ? "yes" : "no"}`,
    `- Winning source: ${debug.winningSource}`,
    `- Reconciliation outcome: ${debug.reconciliationOutcome} (${debug.reconciliationCertainty})`,
    `- Final normalized status: ${debug.finalNormalizedStatus}`,
    `- Diagnosis: ${debug.debugReason}`,
    `- Tracking repaired: ${debug.trackingCleared ? "yes" : "no"}`,
  ];
  if (debug.environmentMismatchSignal) {
    lines.push(
      "- Environment mismatch signal: current war id differs from tracked mail war id.",
    );
  }
  return lines;
}

/** Purpose: collect lifecycle-only debug rows for `/fwa match debug-mail-status` without running heavy match flows. */
async function collectFwaMatchMailStatusDebugRows(params: {
  client: Client | null | undefined;
  guildId: string;
  tag: string;
}): Promise<FwaMatchMailStatusDebugRow[]> {
  const tracked = await prisma.trackedClan.findMany({
    where: params.tag
      ? {
          OR: [
            { tag: { equals: `#${params.tag}`, mode: "insensitive" } },
            { tag: { equals: params.tag, mode: "insensitive" } },
          ],
        }
      : undefined,
    orderBy: { createdAt: "asc" },
    select: { tag: true, name: true },
  });
  if (tracked.length === 0) return [];
  const normalizedTags = tracked.map((row) => normalizeTag(row.tag));
  const currentWars = await prisma.currentWar.findMany({
    where: {
      guildId: params.guildId,
      clanTag: { in: normalizedTags.map((tag) => `#${tag}`) },
    },
    select: { clanTag: true, warId: true, startTime: true, opponentTag: true },
  });
  const currentWarIdentityByTag = new Map(
    currentWars.map((row) => [
      normalizeTag(row.clanTag),
      {
        warId:
          row.warId !== null &&
          row.warId !== undefined &&
          Number.isFinite(row.warId)
            ? Math.trunc(row.warId)
            : null,
        warStartTime: row.startTime ?? null,
        opponentTag: row.opponentTag ?? null,
      },
    ]),
  );

  const rows = await Promise.all(
    tracked.map(async (row) => {
      const normalizedTag = normalizeTag(row.tag);
      const currentWarIdentity =
        currentWarIdentityByTag.get(normalizedTag) ?? null;
      const warId = currentWarIdentity?.warId ?? null;
      const resolved = await resolveLiveWarMailStatus({
        client: params.client,
        guildId: params.guildId,
        tag: normalizedTag,
        warId,
        warStartTime: currentWarIdentity?.warStartTime ?? null,
        opponentTag: currentWarIdentity?.opponentTag ?? null,
        emitDebugLog: true,
      });
      return {
        clanTag: normalizedTag,
        clanName: sanitizeClanName(row.name) ?? `#${normalizedTag}`,
        warId,
        status: resolved.status,
        debug: resolved.debug,
      };
    }),
  );

  return rows;
}

/** Purpose: render concise lifecycle diagnostics for `/fwa match debug-mail-status`. */
function buildFwaMatchMailStatusDebugSummaryLines(
  rows: FwaMatchMailStatusDebugRow[],
): string[] {
  return rows.flatMap((row) => [
    `${row.clanName} (#${row.clanTag})`,
    `- war_id=${row.warId ?? "none"}`,
    `- status=${row.status}`,
    `- message_id=${row.debug.trackedMessageId ?? "none"}`,
    `- channel_id=${row.debug.trackedChannelId ?? "none"}`,
    `- message_exists=${row.debug.trackedMessageExists}`,
    `- reconciliation=${row.debug.reconciliationOutcome}`,
    `- action=${row.debug.trackingCleared ? "mark_deleted" : "no_change"}`,
    "",
  ]);
}

/** Purpose: reconcile tracked war-mail state with live Discord message existence and return normalized status. */
async function resolveLiveWarMailStatus(
  params: ResolveLiveWarMailStatusParams,
): Promise<ResolvedLiveWarMailStatus> {
  const result = await warMailLifecycleService.resolveStatusForCurrentWar({
    client: params.client,
    guildId: params.guildId,
    clanTag: params.tag,
    warId: params.warId ?? null,
    warStartTime: params.warStartTime ?? null,
    opponentTag: params.opponentTag ?? null,
    emitDebugLog: params.emitDebugLog,
    sentEmoji: MAILBOX_SENT_EMOJI,
    unsentEmoji: MAILBOX_NOT_SENT_EMOJI,
  });
  console.info(
    `[fwa-mail-status] guild=${params.guildId ?? "none"} clan=#${normalizeTag(params.tag)} war_id=${result.debug.currentWarId ?? "unknown"} status=${result.status} reconciliation=${result.debug.reconciliationOutcome} source=${result.debug.winningSource}`,
  );
  return result;
}

/** Purpose: derive Send Mail blocking reason from normalized mail-status and command prerequisites. */
function getMailBlockedReasonFromStatus(params: {
  inferredMatchType: boolean;
  hasMailChannel: boolean;
  mailStatus: WarMailLifecycleNormalizedStatus;
}): string | null {
  return getMailBlockedReasonFromRevisionState({
    inferredMatchType: params.inferredMatchType,
    hasMailChannel: params.hasMailChannel,
    mailStatus: params.mailStatus,
    appliedDraft: null,
    draftDiffersFromBaseline: false,
    hasConfirmedBaseline: false,
    effectiveMatchType: "UNKNOWN",
    effectiveExpectedOutcome: null,
  });
}

type WarMailFreshnessStatus =
  "unsent" | "sent_up_to_date" | "sent_out_of_date" | "deleted";

/** Purpose: classify active-war mail freshness from lifecycle + baseline revision drift. */
function resolveWarMailFreshnessStatus(params: {
  lifecycleStatus: WarMailLifecycleNormalizedStatus;
  hasConfirmedBaseline: boolean;
  draftDiffersFromBaseline: boolean;
}): WarMailFreshnessStatus {
  if (params.lifecycleStatus === "deleted") return "deleted";
  if (params.lifecycleStatus !== "posted") return "unsent";
  if (!params.hasConfirmedBaseline || params.draftDiffersFromBaseline) {
    return "sent_out_of_date";
  }
  return "sent_up_to_date";
}

/** Purpose: render lifecycle + freshness-aware mail status copy for `/fwa match` cards. */
function formatMailLifecycleStatusLine(
  status: WarMailLifecycleNormalizedStatus,
  options?: {
    hasConfirmedBaseline?: boolean;
    draftDiffersFromBaseline?: boolean;
  },
): string {
  if (!options) {
    if (status === "posted") return "Mail status: **Mail Sent**";
    if (status === "deleted")
      return "Mail status: **Mail Deleted / Resend Available**";
    return "Mail status: **Send Mail Available**";
  }
  const freshness = resolveWarMailFreshnessStatus({
    lifecycleStatus: status,
    hasConfirmedBaseline: Boolean(options?.hasConfirmedBaseline),
    draftDiffersFromBaseline: Boolean(options?.draftDiffersFromBaseline),
  });
  if (freshness === "sent_up_to_date") {
    return "Mail status: **Mail Sent (Up to Date)**";
  }
  if (freshness === "sent_out_of_date") {
    return "Mail status: **Mail Sent (Out of Date)**";
  }
  if (freshness === "deleted") {
    return "Mail status: **Mail Deleted / Resend Available**";
  }
  return "Mail status: **Send Mail Available**";
}

type NonActiveMailProjectionMode = "pre_war" | "no_opponent";

type NonActiveMailProjection = {
  mode: NonActiveMailProjectionMode;
  mailStatusEmoji: string;
  mailStatusLine: string;
  mailDebugLines: string[];
  mailAction: MatchView["mailAction"] | undefined;
};

/** Purpose: project non-active mail status/action semantics shared by overview + direct single-tag renders. */
function buildNonActiveMailProjection(params: {
  mode: NonActiveMailProjectionMode;
  tag: string;
  resolvedStatus: ResolvedLiveWarMailStatus;
  mailStatusDebugEnabled?: boolean;
}): NonActiveMailProjection {
  return {
    mode: params.mode,
    mailStatusEmoji: params.resolvedStatus.mailStatusEmoji,
    mailStatusLine: formatMailLifecycleStatusLine(params.resolvedStatus.status),
    mailDebugLines: params.mailStatusDebugEnabled
      ? buildMailStatusDebugLines(params.resolvedStatus.debug)
      : [],
    mailAction:
      params.mode === "no_opponent"
        ? {
            tag: normalizeTag(params.tag),
            enabled: false,
            reason: "No active war opponent.",
          }
        : undefined,
  };
}

/** Purpose: resolve lifecycle and project non-active mail status/action semantics for overview + direct single-tag renders. */
async function resolveNonActiveMailProjection(params: {
  mode: NonActiveMailProjectionMode;
  client: Client | null | undefined;
  guildId: string | null;
  tag: string;
  warId: number | null | undefined;
  emitDebugLog?: boolean;
  mailStatusDebugEnabled?: boolean;
}): Promise<NonActiveMailProjection> {
  const resolved = await resolveLiveWarMailStatus({
    client: params.client,
    guildId: params.guildId,
    tag: params.tag,
    warId: params.warId ?? null,
    emitDebugLog: params.emitDebugLog,
  });
  return buildNonActiveMailProjection({
    mode: params.mode,
    tag: params.tag,
    resolvedStatus: resolved,
    mailStatusDebugEnabled: params.mailStatusDebugEnabled,
  });
}

/** Purpose: compute shared mail-send gating from lifecycle status + persisted baseline for one rendered war state. */
async function resolveMailSendGateForRenderedState(params: {
  client: Client | null | undefined;
  guildId: string;
  tag: string;
  hasMailChannel: boolean;
  inferredMatchType: boolean;
  emitDebugLog?: boolean;
  warId: number | null | undefined;
  warStartMs: number | null | undefined;
  opponentTag: string | null | undefined;
  matchType: "FWA" | "BL" | "MM" | "UNKNOWN";
  expectedOutcome: "WIN" | "LOSE" | "UNKNOWN" | null;
}): Promise<MailSendGateDecision> {
  const decision = await resolveMailRevisionDecisionForRenderedState({
    client: params.client,
    guildId: params.guildId,
    tag: params.tag,
    hasMailChannel: params.hasMailChannel,
    inferredMatchType: params.inferredMatchType,
    emitDebugLog: params.emitDebugLog,
    warId: params.warId,
    warStartMs: params.warStartMs,
    opponentTag: params.opponentTag,
    matchType: params.matchType,
    expectedOutcome: params.expectedOutcome,
    draft: null,
  });
  return buildMailSendGateDecision(decision);
}

type MailRevisionDecisionContract = {
  mailStatus: ResolvedLiveWarMailStatus;
  liveRevisionFields: MatchRevisionFields | null;
  confirmedRevisionBaseline: MatchRevisionFields | null;
  effectiveRevisionFields: MatchRevisionFields | null;
  appliedDraftRevision: MatchRevisionFields | null;
  draftDiffersFromBaseline: boolean;
  mailBlockedReason: string | null;
};

export type WarMailEmbedRenderResult =
  | {
      kind: "resolved_fwa";
      matchType: "FWA";
      expectedOutcome: "WIN" | "LOSE";
    }
  | {
      kind: "resolved_blmm";
      matchType: "BL" | "MM";
      expectedOutcome: null;
    }
  | {
      kind: "unresolved_fwa_expected_outcome";
      matchType: "FWA";
      expectedOutcome: "UNKNOWN" | null;
    }
  | {
      kind: "unresolved_match_type";
      matchType: "UNKNOWN";
      expectedOutcome: "WIN" | "LOSE" | "UNKNOWN" | null;
      unavailableReasons: string[];
    }
  | {
      kind: "unavailable";
      matchType: "FWA" | "BL" | "MM";
      expectedOutcome: "WIN" | "LOSE" | "UNKNOWN" | null;
      unavailableReasons: string[];
    };

function buildWarMailEmbedRenderResult(input: {
  matchType: "FWA" | "BL" | "MM" | "UNKNOWN";
  expectedOutcome: "WIN" | "LOSE" | "UNKNOWN" | null;
  unavailableReasons: string[];
}): WarMailEmbedRenderResult {
  if (input.matchType === "UNKNOWN") {
    return {
      kind: "unresolved_match_type",
      matchType: "UNKNOWN",
      expectedOutcome: input.expectedOutcome,
      unavailableReasons: [...input.unavailableReasons],
    };
  }
  if (input.unavailableReasons.length > 0) {
    return {
      kind: "unavailable",
      matchType: input.matchType,
      expectedOutcome: input.expectedOutcome,
      unavailableReasons: [...input.unavailableReasons],
    };
  }
  if (input.matchType === "FWA") {
    if (input.expectedOutcome === "WIN" || input.expectedOutcome === "LOSE") {
      return {
        kind: "resolved_fwa",
        matchType: "FWA",
        expectedOutcome: input.expectedOutcome,
      };
    }
    return {
      kind: "unresolved_fwa_expected_outcome",
      matchType: "FWA",
      expectedOutcome: input.expectedOutcome,
    };
  }
  return {
    kind: "resolved_blmm",
    matchType: input.matchType,
    expectedOutcome: null,
  };
}

type MailSendGateDecision = {
  mailStatus: ResolvedLiveWarMailStatus;
  liveRevisionFields: MatchRevisionFields | null;
  confirmedRevisionBaseline: MatchRevisionFields | null;
  draftDiffersFromBaseline: boolean;
  mailBlockedReason: string | null;
};

/** Purpose: project the shared revision decision into gate fields consumed by `/fwa match` views. */
function buildMailSendGateDecision(
  decision: MailRevisionDecisionContract,
): MailSendGateDecision {
  return {
    mailStatus: decision.mailStatus,
    liveRevisionFields: decision.liveRevisionFields,
    confirmedRevisionBaseline: decision.confirmedRevisionBaseline,
    draftDiffersFromBaseline: decision.draftDiffersFromBaseline,
    mailBlockedReason: decision.mailBlockedReason,
  };
}

type OverviewMailDecisionProjection = {
  effectiveInferredMatchType: boolean;
  mailBlockedReason: string | null;
  mailBlockedReasonLine: string | null;
  mailLifecycleStatusLine: string;
  lifecycleStatus: WarMailLifecycleNormalizedStatus;
  hasConfirmedBaseline: boolean;
  draftDiffersFromBaseline: boolean;
  mailActionEnabled: boolean;
};

/** Purpose: project shared mail decision fields into the overview/scoped active-war presentation model. */
function buildOverviewMailDecisionProjection(params: {
  decision: MailRevisionDecisionContract;
  inferredMatchType: boolean;
}): OverviewMailDecisionProjection {
  const mailSendGate = buildMailSendGateDecision(params.decision);
  const effectiveInferredMatchType = shouldDisplayInferredMatchType({
    inferredMatchType: params.inferredMatchType,
    appliedDraft: params.decision.appliedDraftRevision,
  });
  const mailBlockedReason = mailSendGate.mailBlockedReason;
  return {
    effectiveInferredMatchType,
    mailBlockedReason,
    mailBlockedReasonLine: formatMailBlockedReason(mailBlockedReason),
    mailLifecycleStatusLine: formatMailLifecycleStatusLine(
      mailSendGate.mailStatus.status,
      {
        hasConfirmedBaseline: Boolean(mailSendGate.confirmedRevisionBaseline),
        draftDiffersFromBaseline: mailSendGate.draftDiffersFromBaseline,
      },
    ),
    lifecycleStatus: mailSendGate.mailStatus.status,
    hasConfirmedBaseline: Boolean(mailSendGate.confirmedRevisionBaseline),
    draftDiffersFromBaseline: mailSendGate.draftDiffersFromBaseline,
    mailActionEnabled:
      mailBlockedReason === null ||
      canOpenWarMailPreviewForManualFwaOutcome({
        mailBlockedReason,
        inferredMatchType: params.inferredMatchType,
        effectiveRevisionFields: params.decision.effectiveRevisionFields,
      }),
  };
}

async function resolveMailRevisionDecisionForRenderedState(params: {
  client: Client | null | undefined;
  guildId: string;
  tag: string;
  hasMailChannel: boolean;
  inferredMatchType: boolean;
  emitDebugLog?: boolean;
  warId: number | null | undefined;
  warStartMs: number | null | undefined;
  opponentTag: string | null | undefined;
  matchType: "FWA" | "BL" | "MM" | "UNKNOWN";
  expectedOutcome: "WIN" | "LOSE" | "UNKNOWN" | null;
  draft: MatchRevisionFields | null;
}): Promise<MailRevisionDecisionContract> {
  const mailStatus = await resolveLiveWarMailStatus({
    client: params.client,
    guildId: params.guildId,
    tag: params.tag,
    warId: params.warId ?? null,
    emitDebugLog: params.emitDebugLog,
  });
  const warIdText = normalizeWarIdText(params.warId ?? null);
  const warStartTime =
    params.warStartMs !== null &&
    params.warStartMs !== undefined &&
    Number.isFinite(params.warStartMs)
      ? new Date(Math.trunc(params.warStartMs))
      : null;
  const syncRow = await pointsSyncService
    .getCurrentSyncForClan({
      guildId: params.guildId,
      clanTag: params.tag,
      warId: warIdText,
      warStartTime,
    })
    .catch(() => null);
  const mailConfig = await getCurrentWarMailConfig(params.guildId, params.tag);
  const liveRevisionFields = buildLiveRevisionFields({
    warId: warIdText ?? normalizeWarIdText(mailStatus.debug.currentWarId),
    opponentTag: params.opponentTag ?? "",
    matchType: params.matchType,
    expectedOutcome:
      params.matchType === "FWA" ? (params.expectedOutcome ?? "UNKNOWN") : null,
  });
  const confirmedRevisionBaseline = resolveConfirmedRevisionBaseline({
    syncRow: syncRow
      ? {
          warId: syncRow.warId ?? null,
          opponentTag: syncRow.opponentTag,
          lastKnownMatchType: syncRow.lastKnownMatchType ?? null,
          lastKnownOutcome: syncRow.lastKnownOutcome ?? null,
          isFwa: syncRow.isFwa ?? null,
          confirmedByClanMail: Boolean(syncRow.confirmedByClanMail),
        }
      : null,
    mailConfig: {
      lastWarId: mailConfig.lastWarId,
      lastOpponentTag: mailConfig.lastOpponentTag,
      lastMatchType: mailConfig.lastMatchType,
      lastExpectedOutcome: mailConfig.lastExpectedOutcome,
    },
    liveFields: liveRevisionFields,
    lifecycleStatus: mailStatus.status,
  });
  const effectiveRevisionState = resolveEffectiveRevisionState({
    liveFields: liveRevisionFields,
    confirmedBaseline: confirmedRevisionBaseline,
    draft: params.draft ?? null,
  });
  const draftDiffersFromBaseline =
    effectiveRevisionState.draftDiffersFromBaseline;
  const mailBlockedReason = getMailBlockedReasonFromRevisionState({
    inferredMatchType: params.inferredMatchType,
    hasMailChannel: params.hasMailChannel,
    mailStatus: mailStatus.status,
    appliedDraft: effectiveRevisionState.appliedDraft,
    draftDiffersFromBaseline,
    hasConfirmedBaseline: Boolean(confirmedRevisionBaseline),
    effectiveMatchType:
      effectiveRevisionState.effective?.matchType ?? "UNKNOWN",
    effectiveExpectedOutcome:
      effectiveRevisionState.effective?.expectedOutcome ?? null,
  });
  return {
    mailStatus,
    liveRevisionFields,
    confirmedRevisionBaseline,
    effectiveRevisionFields: effectiveRevisionState.effective,
    appliedDraftRevision: effectiveRevisionState.appliedDraft,
    draftDiffersFromBaseline,
    mailBlockedReason,
  };
}

function formatOutcomeForRevision(
  outcome: "WIN" | "LOSE" | "UNKNOWN" | null,
): string {
  return outcome ?? "N/A";
}

function buildWarMailRevisionLines(params: {
  previousMatchType: "FWA" | "BL" | "MM" | "SKIP" | "UNKNOWN";
  previousExpectedOutcome: "WIN" | "LOSE" | "UNKNOWN" | null;
  nextMatchType: "FWA" | "BL" | "MM" | "SKIP" | "UNKNOWN";
  nextExpectedOutcome: "WIN" | "LOSE" | "UNKNOWN" | null;
}): string[] {
  const lines: string[] = [];
  if (params.previousMatchType !== params.nextMatchType) {
    lines.push(
      `- Match Type: **${params.previousMatchType}** -> **${params.nextMatchType}**`,
    );
  }
  if (params.previousExpectedOutcome !== params.nextExpectedOutcome) {
    lines.push(
      `- Expected outcome: **${formatOutcomeForRevision(params.previousExpectedOutcome)}** -> **${formatOutcomeForRevision(params.nextExpectedOutcome)}**`,
    );
  }
  return lines;
}

export const buildWarMailRevisionLinesForTest = buildWarMailRevisionLines;
export const buildFwaMatchMailStatusDebugSummaryLinesForTest =
  buildFwaMatchMailStatusDebugSummaryLines;

function buildSupersededWarMailDescription(params: {
  changedAtMs: number;
  revisionLines: string[];
}): string {
  const changedAtSec = Math.floor(params.changedAtMs / 1000);
  return [`Superseded at <t:${changedAtSec}:F>`, ...params.revisionLines].join(
    "\n",
  );
}

export const buildSupersededWarMailDescriptionForTest =
  buildSupersededWarMailDescription;

function buildSupersededWarMailContent(params: {
  changedAtMs: number;
  revisionLines: string[];
}): string {
  return limitDiscordContent(
    `:warning: ${buildSupersededWarMailDescription(params)}`,
  );
}

function stopWarMailPolling(key: string): void {
  const timer = fwaMailPollers.get(key);
  if (timer) {
    clearInterval(timer);
    fwaMailPollers.delete(key);
  }
}

async function annotatePreviousWarMailRevision(params: {
  client: Client;
  previous: {
    channelId: string;
    messageId: string;
    matchType: "FWA" | "BL" | "MM" | "SKIP" | "UNKNOWN";
    expectedOutcome: "WIN" | "LOSE" | "UNKNOWN" | null;
  };
  nextMatchType: "FWA" | "BL" | "MM" | "UNKNOWN";
  nextExpectedOutcome: "WIN" | "LOSE" | "UNKNOWN" | null;
  changedAtMs: number;
}): Promise<boolean> {
  const revisionLines = buildWarMailRevisionLines({
    previousMatchType: params.previous.matchType,
    previousExpectedOutcome: params.previous.expectedOutcome,
    nextMatchType: params.nextMatchType,
    nextExpectedOutcome: params.nextExpectedOutcome,
  });
  if (revisionLines.length === 0) return false;

  const channel = await params.client.channels
    .fetch(params.previous.channelId)
    .catch(() => null);
  if (!channel || !channel.isTextBased()) return false;
  const message = await (channel as any).messages
    .fetch(params.previous.messageId)
    .catch(() => null);
  if (!message) return false;
  const supersededSummary = buildSupersededWarMailDescription({
    changedAtMs: params.changedAtMs,
    revisionLines,
  });
  const previousEmbed = message.embeds[0]
    ? EmbedBuilder.from(message.embeds[0])
    : new EmbedBuilder();
  previousEmbed.setDescription(supersededSummary.slice(0, 4096));
  await message.edit({
    content: buildSupersededWarMailContent({
      changedAtMs: params.changedAtMs,
      revisionLines,
    }),
    embeds: [previousEmbed],
    components: [],
  });
  return true;
}

function buildWarMailPreviewComponents(params: {
  userId: string;
  key: string;
  enabled: boolean;
  showBack?: boolean;
  outcomeSelection?: boolean;
}): Array<ActionRowBuilder<ButtonBuilder>> {
  const rows: Array<ActionRowBuilder<ButtonBuilder>> = [];
  if (params.outcomeSelection) {
    rows.push(
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
          .setCustomId(
            buildFwaMailOutcomeSelectionCustomId({
              userId: params.userId,
              key: params.key,
              outcome: "WIN",
            }),
          )
          .setLabel("Confirm WIN")
          .setStyle(ButtonStyle.Success),
        new ButtonBuilder()
          .setCustomId(
            buildFwaMailOutcomeSelectionCustomId({
              userId: params.userId,
              key: params.key,
              outcome: "LOSE",
            }),
          )
          .setLabel("Confirm LOSE")
          .setStyle(ButtonStyle.Danger),
      ),
    );
  }
  const buttons = [
    new ButtonBuilder()
      .setCustomId(buildFwaMailConfirmCustomId(params.userId, params.key))
      .setLabel("Confirm and Send")
      .setStyle(ButtonStyle.Primary)
      .setDisabled(!params.enabled),
    new ButtonBuilder()
      .setCustomId(buildFwaMailConfirmNoPingCustomId(params.userId, params.key))
      .setLabel("Send Without Ping")
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(!params.enabled),
  ];
  if (params.showBack) {
    buttons.push(
      new ButtonBuilder()
        .setCustomId(buildFwaMailBackCustomId(params.userId, params.key))
        .setLabel("Back")
        .setStyle(ButtonStyle.Secondary),
    );
  }
  rows.push(new ActionRowBuilder<ButtonBuilder>().addComponents(buttons));
  return rows;
}

/** Purpose: expose manual WIN/LOSE controls only after FWA match type is explicit. */
function shouldOfferManualFwaOutcomeSelection(params: {
  matchType: WarMailMatchType;
  expectedOutcome: WarMailExpectedOutcome;
  inferredMatchType: boolean;
}): boolean {
  return (
    params.matchType === "FWA" &&
    params.expectedOutcome === "UNKNOWN" &&
    !params.inferredMatchType
  );
}

/** Purpose: let an explicit-FWA UNKNOWN outcome open the disabled mail preview so its manual controls are reachable. */
function canOpenWarMailPreviewForManualFwaOutcome(params: {
  mailBlockedReason: string | null;
  inferredMatchType: boolean;
  effectiveRevisionFields: MatchRevisionFields | null | undefined;
}): boolean {
  return (
    params.mailBlockedReason === UNRESOLVED_FWA_OUTCOME_MAIL_BLOCK_REASON &&
    shouldOfferManualFwaOutcomeSelection({
      matchType: params.effectiveRevisionFields?.matchType ?? "UNKNOWN",
      expectedOutcome:
        params.effectiveRevisionFields?.expectedOutcome ?? "UNKNOWN",
      inferredMatchType: params.inferredMatchType,
    })
  );
}

/** Purpose: prefer tracked-clan fallback sync when it is the proof source for current-war validation. */
function resolveObservedSyncNumberForMatchup(params: {
  primarySnapshot: {
    effectiveSync: number | null;
    winnerBoxSync?: number | null;
    winnerBoxHasTag?: boolean;
  } | null;
  opponentSnapshot: {
    snapshotSource: PointsSnapshot["snapshotSource"];
    fallbackCurrentForWar?: boolean;
    effectiveSync: number | null;
    winnerBoxSync?: number | null;
    winnerBoxHasTag?: boolean;
  } | null;
}): number | null {
  const resolveSnapshotSync = (snapshot: {
    effectiveSync: number | null;
    winnerBoxSync?: number | null;
    winnerBoxHasTag?: boolean;
  }): number | null => {
    const winnerBoxSync = snapshot.winnerBoxSync;
    if (
      winnerBoxSync !== null &&
      winnerBoxSync !== undefined &&
      Number.isFinite(winnerBoxSync) &&
      snapshot.winnerBoxHasTag !== false
    ) {
      return Math.trunc(winnerBoxSync);
    }
    const effectiveSync = snapshot.effectiveSync;
    if (
      effectiveSync !== null &&
      effectiveSync !== undefined &&
      Number.isFinite(effectiveSync)
    ) {
      return Math.trunc(effectiveSync);
    }
    return winnerBoxSync !== null &&
      winnerBoxSync !== undefined &&
      Number.isFinite(winnerBoxSync)
      ? Math.trunc(winnerBoxSync)
      : null;
  };
  const fallbackSync =
    params.opponentSnapshot?.snapshotSource === "tracked_clan_fallback" &&
    params.opponentSnapshot.fallbackCurrentForWar
      ? resolveSnapshotSync(params.opponentSnapshot)
      : null;
  if (fallbackSync !== null) {
    return fallbackSync;
  }
  if (!params.primarySnapshot) return null;
  return resolveSnapshotSync(params.primarySnapshot);
}

function buildWarMailPostedComponents(
  key: string,
): Array<ActionRowBuilder<ButtonBuilder>> {
  return [
    new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(buildFwaMailRefreshCustomId(key))
        .setLabel("Refresh")
        .setStyle(ButtonStyle.Secondary),
    ),
  ];
}

/** Purpose: build deterministic poll/refresh lookup key from lifecycle identity only. */
function buildWarMailPollKey(
  guildId: string,
  tag: string,
  warId: number | null,
  warStartMs?: number | null,
): string {
  return `${guildId}|${normalizeTag(tag)}|${warId ?? 0}|${
    warStartMs !== null &&
    warStartMs !== undefined &&
    Number.isFinite(warStartMs)
      ? Math.trunc(warStartMs)
      : 0
  }`;
}

/** Purpose: parse deterministic poll/refresh lookup key into lifecycle identity. */
function parseWarMailPollKey(
  key: string,
): {
  guildId: string;
  tag: string;
  warId: number | null;
  warStartMs: number | null;
} | null {
  const parts = key.split("|");
  if (parts.length !== 3 && parts.length !== 4) return null;
  const guildId = parts[0]?.trim() ?? "";
  const tag = normalizeTag(parts[1] ?? "");
  const warIdRaw = Number(parts[2]);
  const warStartMsRaw = parts.length === 4 ? Number(parts[3]) : NaN;
  if (!guildId || !tag) return null;
  const warId =
    Number.isFinite(warIdRaw) && Math.trunc(warIdRaw) > 0
      ? Math.trunc(warIdRaw)
      : null;
  const warStartMs =
    Number.isFinite(warStartMsRaw) && Math.trunc(warStartMsRaw) > 0
      ? Math.trunc(warStartMsRaw)
      : null;
  return { guildId, tag, warId, warStartMs };
}

function buildNextRefreshRelativeLabel(
  intervalMs: number,
  nowMs = Date.now(),
  nextScheduledAtMs?: number | null,
): string {
  const nextAtMs =
    nextScheduledAtMs !== null &&
    nextScheduledAtMs !== undefined &&
    Number.isFinite(nextScheduledAtMs)
      ? Math.trunc(nextScheduledAtMs)
      : Math.trunc(nowMs + intervalMs);
  return `Next refresh <t:${Math.floor(nextAtMs / 1000)}:R>`;
}

function buildWarMailPostedContent(
  roleId?: string | null,
  nowMs?: number,
  options?: {
    pingRole?: boolean;
    planText?: string;
    includeNextRefresh?: boolean;
  },
): string {
  const normalizedRoleId = normalizeDiscordRoleId(roleId);
  const includeNextRefresh = options?.includeNextRefresh !== false;
  const nextRefresh = includeNextRefresh
    ? buildNextRefreshRelativeLabel(
        WAR_MAIL_REFRESH_MS,
        nowMs,
        getNextWarMailRefreshAtMs(),
      )
    : "";
  const planText = String(options?.planText ?? "").trim();
  if (!planText) {
    if (normalizedRoleId && options?.pingRole !== false) {
      return includeNextRefresh
        ? `<@&${normalizedRoleId}>\n${nextRefresh}`
        : `<@&${normalizedRoleId}>`;
    }
    return nextRefresh || "War plan unavailable.";
  }
  const sections: string[] = [];
  sections.push(planText);
  if (normalizedRoleId && options?.pingRole !== false) {
    sections.push(`<@&${normalizedRoleId}>`);
  }
  if (nextRefresh) {
    sections.push(nextRefresh);
  }
  return limitDiscordContent(sections.join("\n\n"));
}

export const buildWarMailPostedContentForTest = buildWarMailPostedContent;
export const buildWarMailNextRefreshLabelForTest =
  buildNextRefreshRelativeLabel;

function buildWarMailSendPayload(
  roleId: string | null | undefined,
  nowMs: number | undefined,
  options: {
    pingRole: boolean;
    planText: string | null | undefined;
    includeNextRefresh: boolean;
  },
): {
  content: string;
  allowedMentions: { roles: string[] } | undefined;
} {
  const normalizedRoleId = normalizeDiscordRoleId(roleId);
  return {
    content: buildWarMailPostedContent(normalizedRoleId, nowMs, {
      pingRole: options.pingRole,
      planText: options.planText ?? undefined,
      includeNextRefresh: options.includeNextRefresh,
    }),
    allowedMentions:
      options.pingRole && normalizedRoleId
        ? { roles: [normalizedRoleId] }
        : undefined,
  };
}

export const buildWarMailSendPayloadForTest = buildWarMailSendPayload;

/** Purpose: keep an already-visible role mention on refresh edits without deriving new mention state. */
function extractPostedWarMailMentionRoleId(
  existingPostedContent: string | null | undefined,
): string | null {
  const match = String(existingPostedContent ?? "").match(/<@&(\d{5,})>/);
  if (match?.[1]) return normalizeDiscordRoleId(match[1]);
  return null;
}

/** Purpose: build refresh edit payload while preserving visible mention text and suppressing re-pings. */
function buildWarMailRefreshEditPayload(
  existingPostedContent: string | null | undefined,
  planText: string | null | undefined,
  nowMs?: number,
  options?: {
    includeNextRefresh?: boolean;
    mentionRoleId?: string | null;
  },
): {
  content: string;
  allowedMentions: { parse: [] };
} {
  const persistedMentionRoleId =
    normalizeDiscordRoleId(options?.mentionRoleId ?? null) ??
    extractPostedWarMailMentionRoleId(existingPostedContent);
  return {
    content: buildWarMailPostedContent(persistedMentionRoleId, nowMs, {
      planText: String(planText ?? ""),
      includeNextRefresh: options?.includeNextRefresh !== false,
    }),
    allowedMentions: { parse: [] },
  };
}

export const buildWarMailRefreshEditPayloadForTest =
  buildWarMailRefreshEditPayload;

function hasWarIdentityShifted(params: {
  postedWarId?: string | null;
  postedWarStartMs?: number | null;
  postedOpponentTag?: string | null;
  renderedWarId?: number | null;
  renderedWarStartMs?: number | null;
  renderedOpponentTag?: string | null;
  expectedWarId?: string | null;
  expectedWarStartMs?: number | null;
  expectedOpponentTag?: string | null;
}): boolean {
  const postedWarId =
    typeof params.postedWarId === "string" && params.postedWarId.trim()
      ? params.postedWarId.trim()
      : null;
  const expectedWarId =
    typeof params.expectedWarId === "string" && params.expectedWarId.trim()
      ? params.expectedWarId.trim()
      : null;
  const identityWarId = expectedWarId ?? postedWarId;
  const renderedWarId =
    params.renderedWarId !== null &&
    params.renderedWarId !== undefined &&
    Number.isFinite(params.renderedWarId)
      ? String(Math.trunc(params.renderedWarId))
      : null;
  if (identityWarId && renderedWarId && identityWarId !== renderedWarId)
    return true;

  const postedWarStartMs =
    typeof params.postedWarStartMs === "number" &&
    Number.isFinite(params.postedWarStartMs)
      ? Math.trunc(params.postedWarStartMs)
      : null;
  const expectedWarStartMs =
    typeof params.expectedWarStartMs === "number" &&
    Number.isFinite(params.expectedWarStartMs)
      ? Math.trunc(params.expectedWarStartMs)
      : null;
  const identityWarStartMs = expectedWarStartMs ?? postedWarStartMs;
  const renderedWarStartMs =
    typeof params.renderedWarStartMs === "number" &&
    Number.isFinite(params.renderedWarStartMs)
      ? Math.trunc(params.renderedWarStartMs)
      : null;
  if (
    identityWarStartMs !== null &&
    renderedWarStartMs !== null &&
    identityWarStartMs !== renderedWarStartMs
  ) {
    return true;
  }
  const normalizeIdentityTag = (
    value: string | null | undefined,
  ): string | null => {
    const normalized = normalizeTag(String(value ?? ""));
    return normalized || null;
  };
  const postedOpponentTag = normalizeIdentityTag(params.postedOpponentTag);
  const expectedOpponentTag = normalizeIdentityTag(params.expectedOpponentTag);
  const identityOpponentTag = expectedOpponentTag ?? postedOpponentTag;
  const renderedOpponentTag = normalizeIdentityTag(params.renderedOpponentTag);
  if (
    identityOpponentTag &&
    renderedOpponentTag &&
    identityOpponentTag !== renderedOpponentTag
  ) {
    return true;
  }
  return false;
}

export const hasWarIdentityShiftedForTest = hasWarIdentityShifted;

export type PostedMailRefreshAuthorityDecision =
  | { state: "authoritative" }
  | {
      state: "temporarily_unavailable";
      reason:
        | "war_id_missing"
        | "war_start_missing"
        | "opponent_missing"
        | "match_type_unknown"
        | "expected_outcome_unknown"
        | "render_unavailable";
    }
  | { state: "different_physical_war" };

/** Purpose: decide whether a posted mail refresh may edit the existing Discord message. */
function resolvePostedMailRefreshAuthority(params: {
  postedWarId?: string | null;
  postedOpponentTag?: string | null;
  renderedWarId?: number | null;
  renderedWarStartMs?: number | null;
  renderedOpponentTag?: string | null;
  expectedWarId?: string | null;
  expectedWarStartMs?: number | null;
  expectedOpponentTag?: string | null;
  renderResult: WarMailEmbedRenderResult;
}): PostedMailRefreshAuthorityDecision {
  const renderedWarId =
    params.renderedWarId !== null &&
    params.renderedWarId !== undefined &&
    Number.isFinite(params.renderedWarId)
      ? Math.trunc(params.renderedWarId)
      : null;
  if (renderedWarId === null) {
    return { state: "temporarily_unavailable", reason: "war_id_missing" };
  }

  const renderedWarStartMs =
    typeof params.renderedWarStartMs === "number" &&
    Number.isFinite(params.renderedWarStartMs)
      ? Math.trunc(params.renderedWarStartMs)
      : null;
  if (renderedWarStartMs === null) {
    return { state: "temporarily_unavailable", reason: "war_start_missing" };
  }

  const renderedOpponentTag = String(params.renderedOpponentTag ?? "")
    .trim()
    .toUpperCase()
    .replace(/^#/, "");
  if (!renderedOpponentTag) {
    return { state: "temporarily_unavailable", reason: "opponent_missing" };
  }

  if (params.renderResult.kind === "unresolved_match_type") {
    return { state: "temporarily_unavailable", reason: "match_type_unknown" };
  }
  if (params.renderResult.kind === "unresolved_fwa_expected_outcome") {
    return {
      state: "temporarily_unavailable",
      reason: "expected_outcome_unknown",
    };
  }
  if (params.renderResult.kind === "unavailable") {
    return { state: "temporarily_unavailable", reason: "render_unavailable" };
  }

  if (
    hasWarIdentityShifted({
      postedWarId: params.postedWarId,
      postedOpponentTag: params.postedOpponentTag,
      renderedWarId,
      renderedWarStartMs,
      renderedOpponentTag,
      expectedWarId: params.expectedWarId,
      expectedWarStartMs: params.expectedWarStartMs,
      expectedOpponentTag: params.expectedOpponentTag,
    })
  ) {
    return { state: "different_physical_war" };
  }

  return { state: "authoritative" };
}

export const resolvePostedMailRefreshAuthorityForTest =
  resolvePostedMailRefreshAuthority;

type WarMailRefreshIdentityDecision = {
  action: "edit" | "freeze";
  identityShifted: boolean;
};

/** Purpose: deterministically choose whether a posted war-mail refresh can edit or must freeze. */
function resolveWarMailRefreshIdentityDecision(params: {
  postedWarId?: string | null;
  postedWarStartMs?: number | null;
  postedOpponentTag?: string | null;
  renderedWarId?: number | null;
  renderedWarStartMs?: number | null;
  renderedOpponentTag?: string | null;
  expectedWarId?: string | null;
  expectedWarStartMs?: number | null;
  expectedOpponentTag?: string | null;
}): WarMailRefreshIdentityDecision {
  const hasExpectedWarIdentity = Boolean(
    (typeof params.expectedWarId === "string" && params.expectedWarId.trim()) ||
    (typeof params.expectedWarStartMs === "number" &&
      Number.isFinite(params.expectedWarStartMs)),
  );
  const hasPostedIdentity = Boolean(
    (typeof params.postedWarId === "string" && params.postedWarId.trim()) ||
    (typeof params.postedWarStartMs === "number" &&
      Number.isFinite(params.postedWarStartMs)) ||
    normalizeTag(String(params.postedOpponentTag ?? "")),
  );
  if (!hasExpectedWarIdentity && !hasPostedIdentity) {
    return {
      action: "freeze",
      identityShifted: true,
    };
  }
  const identityShifted = hasWarIdentityShifted(params);
  return {
    action: identityShifted ? "freeze" : "edit",
    identityShifted,
  };
}

async function refreshWarMailPost(
  client: Client,
  key: string,
): Promise<"refreshed" | "frozen" | "missing" | "skipped"> {
  const parsed = parseWarMailPollKey(key);
  if (!parsed || parsed.warId === null) {
    stopWarMailPolling(key);
    return "missing";
  }
  const lifecycle = await warMailLifecycleService
    .getLifecycleForWar({
      guildId: parsed.guildId,
      clanTag: parsed.tag,
      warId: parsed.warId,
      warStartTime:
        parsed.warStartMs !== null ? new Date(parsed.warStartMs) : null,
    })
    .catch(() => null);
  if (
    !lifecycle ||
    lifecycle.status !== "POSTED" ||
    !lifecycle.channelId ||
    !lifecycle.messageId
  ) {
    stopWarMailPolling(key);
    return "missing";
  }
  const refreshed = await refreshWarMailPostByResolvedTarget({
    client,
    guildId: parsed.guildId,
    tag: parsed.tag,
    channelId: lifecycle.channelId,
    messageId: lifecycle.messageId,
    key,
    expectedWarId: String(parsed.warId),
    expectedWarStartMs:
      parsed.warStartMs ??
      (await resolveExpectedWarStartMsForRefresh({
        guildId: parsed.guildId,
        tag: parsed.tag,
        warId: parsed.warId,
      })),
    fetchReason: "mail_refresh",
    routine: true,
    lifecycleStatus: lifecycle.status,
  });
  if (refreshed === "missing" || refreshed === "frozen") {
    stopWarMailPolling(key);
  }
  return refreshed;
}

export async function refreshWarMailPostByResolvedTargetForTest(params: {
  client: Client;
  guildId: string;
  tag: string;
  channelId: string;
  messageId: string;
  key?: string;
  expectedWarId?: string | null;
  expectedWarStartMs?: number | null;
  expectedOpponentTag?: string | null;
  fetchReason?: PointsApiFetchReason;
  routine?: boolean;
  lifecycleStatus?: "POSTED" | "NOT_POSTED" | "DELETED" | null;
  currentWarRefreshObservation?: { war: Awaited<ReturnType<CoCService["getCurrentWar"]>> };
  currentWarSnapshotCycleContext?: CurrentWarSnapshotCycleContext;
}): Promise<"refreshed" | "frozen" | "missing" | "skipped"> {
  const normalizedTag = normalizeTag(params.tag);
  if (!normalizedTag) return "missing";
  const logIdentityDecision = (input: {
    action: "edit" | "freeze" | "missing";
    identityShifted: boolean;
    renderedWarId?: number | null;
    renderedWarStartMs?: number | null;
    renderedOpponentTag?: string | null;
    postedWarId?: string | null;
    postedOpponentTag?: string | null;
  }): void => {
    const expectedWarIdText =
      typeof params.expectedWarId === "string" && params.expectedWarId.trim()
        ? params.expectedWarId.trim()
        : "none";
    const expectedWarStartText =
      typeof params.expectedWarStartMs === "number" &&
      Number.isFinite(params.expectedWarStartMs)
        ? String(Math.trunc(params.expectedWarStartMs))
        : "none";
    const expectedOpponentText = String(params.expectedOpponentTag ?? "")
      .trim()
      .toUpperCase()
      .replace(/^#/, "");
    const renderedWarIdText =
      input.renderedWarId !== null &&
      input.renderedWarId !== undefined &&
      Number.isFinite(input.renderedWarId)
        ? String(Math.trunc(input.renderedWarId))
        : "unknown";
    const renderedWarStartText =
      typeof input.renderedWarStartMs === "number" &&
      Number.isFinite(input.renderedWarStartMs)
        ? String(Math.trunc(input.renderedWarStartMs))
        : "unknown";
    const renderedOpponentTag = String(input.renderedOpponentTag ?? "")
      .trim()
      .toUpperCase()
      .replace(/^#/, "");
    const postedWarIdText =
      typeof input.postedWarId === "string" && input.postedWarId.trim()
        ? input.postedWarId.trim()
        : "unknown";
    const postedOpponentTag = String(input.postedOpponentTag ?? "")
      .trim()
      .toUpperCase()
      .replace(/^#/, "");
    console.info(
      `[fwa-mail-refresh-identity] guild=${params.guildId} clan=#${normalizedTag} message_id=${params.messageId} expected_war_id=${expectedWarIdText} expected_war_start_ms=${expectedWarStartText} expected_opponent=${expectedOpponentText ? `#${expectedOpponentText}` : "unknown"} posted_war_id=${postedWarIdText} posted_opponent=${postedOpponentTag ? `#${postedOpponentTag}` : "unknown"} rendered_war_id=${renderedWarIdText} rendered_war_start_ms=${renderedWarStartText} rendered_opponent=${renderedOpponentTag ? `#${renderedOpponentTag}` : "unknown"} identity_shifted=${input.identityShifted ? "1" : "0"} action=${input.action}`,
    );
  };
  const logSkippedRefresh = (
    reason:
      | "war_id_missing"
      | "war_start_missing"
      | "opponent_missing"
      | "match_type_unknown"
      | "expected_outcome_unknown"
      | "render_unavailable"
      | "live_war_unavailable"
      | "current_war_revision_changed",
  ) => {
    const confirmedBaselineAvailable = Boolean(
      rendered.mailRevisionDecision.confirmedRevisionBaseline,
    );
    const warStartTimeText =
      typeof rendered.warStartMs === "number" &&
      Number.isFinite(rendered.warStartMs)
        ? new Date(Math.trunc(rendered.warStartMs)).toISOString()
        : "unknown";
    console.info(
      `[fwa-mail-refresh] event=war_mail_refresh result=skipped reason=${reason} guild=${params.guildId} clan=#${normalizedTag} war_id=${rendered.warId ?? "unknown"} war_start_time=${warStartTimeText} opponent=${rendered.opponentTag ? `#${rendered.opponentTag}` : "unknown"} lifecycle_status=${params.lifecycleStatus ?? "unknown"} confirmed_baseline=${confirmedBaselineAvailable ? "1" : "0"}`,
    );
  };
  const reconcileMissingExplicitTarget = async (): Promise<void> => {
    const expectedWarIdNumber =
      typeof params.expectedWarId === "string" &&
      params.expectedWarId.trim() &&
      Number.isFinite(Number(params.expectedWarId))
        ? Number(params.expectedWarId)
        : null;
    if (expectedWarIdNumber === null) return;
    const deletionResult = await warMailLifecycleService
      .markDeletedIfTrackedMessageMatches({
        guildId: params.guildId,
        clanTag: normalizedTag,
        warId: expectedWarIdNumber,
        warStartTime:
          typeof params.expectedWarStartMs === "number" &&
          Number.isFinite(params.expectedWarStartMs)
            ? new Date(Math.trunc(params.expectedWarStartMs))
            : null,
        channelId: params.channelId,
        messageId: params.messageId,
      })
      .catch(() => "missing_row" as const);
    if (deletionResult === "stale_target") {
      console.info(
        `[fwa-mail-refresh-reconcile] guild=${params.guildId} clan=#${normalizedTag} war_id=${expectedWarIdNumber} action=skip_stale_target channel_id=${params.channelId} message_id=${params.messageId}`,
      );
    }
  };
  let channel: any = null;
  try {
    channel = await params.client.channels.fetch(params.channelId);
  } catch (err) {
    const code = Number(
      (err as { code?: unknown } | null | undefined)?.code ?? NaN,
    );
    if (
      (code === 10003 || code === 10008 || code === 50001 || code === 50013) &&
      params.expectedWarId
    ) {
      await reconcileMissingExplicitTarget().catch(() => undefined);
    }
    logIdentityDecision({
      action: "missing",
      identityShifted: false,
    });
    return "missing";
  }
  if (!channel || !channel.isTextBased()) {
    logIdentityDecision({
      action: "missing",
      identityShifted: false,
    });
    return "missing";
  }
  let message: any = null;
  let messageVerifiedViaRest = false;
  try {
    // Force REST validation so deleted-message checks cannot be satisfied by stale cache.
    message = await (channel as any).messages.fetch({
      message: params.messageId,
      force: true,
    });
    messageVerifiedViaRest = true;
  } catch (err) {
    const code = Number(
      (err as { code?: unknown } | null | undefined)?.code ?? NaN,
    );
    if (
      (code === 10003 || code === 10008 || code === 50001 || code === 50013) &&
      params.expectedWarId
    ) {
      await reconcileMissingExplicitTarget().catch(() => undefined);
    }
    logIdentityDecision({
      action: "missing",
      identityShifted: false,
    });
    return "missing";
  }
  if (!message) {
    if (params.expectedWarId) {
      await reconcileMissingExplicitTarget().catch(() => undefined);
    }
    logIdentityDecision({
      action: "missing",
      identityShifted: false,
    });
    return "missing";
  }
  const postedWarId = extractWarMailIdFromMessage(message);
  const postedOpponentTag = extractWarMailOpponentTagFromMessage(message);
  const identityDecision = resolveWarMailRefreshIdentityDecision({
    postedWarId,
    postedOpponentTag,
    renderedWarId: null,
    renderedWarStartMs: null,
    renderedOpponentTag: null,
    expectedWarId: params.expectedWarId,
    expectedWarStartMs: params.expectedWarStartMs,
  });
  if (
    identityDecision.action === "freeze" &&
    !params.currentWarSnapshotCycleContext
  ) {
    logIdentityDecision({
      action: "freeze",
      identityShifted: identityDecision.identityShifted,
      postedWarId,
      postedOpponentTag,
    });
    await message
      .edit({
        components: [],
      })
      .catch(() => undefined);
    if (params.key) stopWarMailPolling(params.key);
    return "frozen";
  }
  const rendered = await buildWarMailEmbedForTagForRefresh(
    params.guildId,
    normalizedTag,
    {
      fetchReason: params.fetchReason,
      routine: params.routine,
      currentWarRefreshObservation: params.currentWarRefreshObservation,
      currentWarSnapshotCycleContext: params.currentWarSnapshotCycleContext,
    },
  );
  if (rendered.liveWarUnavailable) {
    logSkippedRefresh("live_war_unavailable");
    return "skipped";
  }
  const applyRenderedMailRefresh = async (): Promise<
    "refreshed" | "frozen" | "missing" | "skipped"
  > => {
    const refreshAuthority = resolvePostedMailRefreshAuthority({
      postedWarId,
      postedOpponentTag,
      renderedWarId: rendered.warId,
      renderedWarStartMs: rendered.warStartMs,
      renderedOpponentTag: rendered.opponentTag,
      expectedWarId: params.expectedWarId,
      expectedWarStartMs: params.expectedWarStartMs,
      expectedOpponentTag: params.expectedOpponentTag,
      renderResult: rendered.renderResult,
    });
    if (refreshAuthority.state === "temporarily_unavailable") {
      logSkippedRefresh(refreshAuthority.reason);
      return "skipped";
    }
    if (refreshAuthority.state === "different_physical_war") {
      logIdentityDecision({
        action: "freeze",
        identityShifted: true,
        renderedWarId: rendered.warId,
        renderedWarStartMs: rendered.warStartMs,
        renderedOpponentTag: rendered.opponentTag,
        postedWarId,
        postedOpponentTag,
      });
      await message
        .edit({
          components: [],
        })
        .catch(() => undefined);
      if (params.key) stopWarMailPolling(params.key);
      return "frozen";
    }
    logIdentityDecision({
      action: "edit",
      identityShifted: false,
      renderedWarId: rendered.warId,
      renderedWarStartMs: rendered.warStartMs,
      renderedOpponentTag: rendered.opponentTag,
      postedWarId,
      postedOpponentTag,
    });
    const nextWarIdText =
      rendered.warId !== null &&
      rendered.warId !== undefined &&
      Number.isFinite(rendered.warId)
        ? String(Math.trunc(rendered.warId))
        : (params.expectedWarId ?? null);
    const refreshKey =
      params.key ??
      buildWarMailPollKey(
        params.guildId,
        normalizedTag,
        nextWarIdText && Number.isFinite(Number(nextWarIdText))
          ? Number(nextWarIdText)
          : null,
        rendered.warStartMs,
      );
    const refreshEditPayload = buildWarMailRefreshEditPayload(
      String(message?.content ?? ""),
      rendered.planText,
      undefined,
      {
        includeNextRefresh: !rendered.freezeRefresh,
        mentionRoleId: rendered.clanRoleId,
      },
    );
    await message.edit({
      content: refreshEditPayload.content,
      allowedMentions: refreshEditPayload.allowedMentions,
      embeds: [rendered.embed],
      components: rendered.freezeRefresh
        ? []
        : buildWarMailPostedComponents(refreshKey),
    });
    const lifecycleWarIdText =
      typeof params.expectedWarId === "string" && params.expectedWarId.trim()
        ? params.expectedWarId.trim()
        : nextWarIdText;
    if (
      messageVerifiedViaRest &&
      lifecycleWarIdText &&
      Number.isFinite(Number(lifecycleWarIdText)) &&
      params.channelId &&
      params.messageId
    ) {
      await warMailLifecycleService
        .markPosted({
          guildId: params.guildId,
          clanTag: normalizedTag,
          warId: Number(lifecycleWarIdText),
          warStartTime:
            typeof rendered.warStartMs === "number" &&
            Number.isFinite(rendered.warStartMs)
              ? new Date(Math.trunc(rendered.warStartMs))
              : null,
          opponentTag: rendered.opponentTag ?? null,
          channelId: params.channelId,
          messageId: params.messageId,
        })
        .catch(() => undefined);
    }
    if (rendered.freezeRefresh && params.key) {
      stopWarMailPolling(params.key);
    }
    return rendered.freezeRefresh ? "frozen" : "refreshed";
  };
  if (!params.currentWarSnapshotCycleContext) return applyRenderedMailRefresh();
  if (!rendered.currentWarRevisionFingerprint) {
    logSkippedRefresh("current_war_revision_changed");
    return "skipped";
  }
  const coordinated = await runWithTargetedWarReconciliation(async () => {
    const latestRow = await loadWarMailCurrentWarRenderRow({
      guildId: params.guildId,
      normalizedTag,
    });
    if (
      buildWarMailCurrentWarRevisionFingerprint(latestRow) !==
      rendered.currentWarRevisionFingerprint
    ) {
      return { authorized: false as const };
    }
    return {
      authorized: true as const,
      result: await applyRenderedMailRefresh(),
    };
  });
  if (!coordinated.acquired || !coordinated.value.authorized) {
    logSkippedRefresh("current_war_revision_changed");
    return "skipped";
  }
  return coordinated.value.result;
}

function extractWarMailTagFromMessage(
  message: ButtonInteraction["message"],
): string | null {
  const title = String(message.embeds?.[0]?.title ?? "");
  const match = title.match(/\(#([A-Z0-9]+)\)\s*$/i);
  if (!match?.[1]) return null;
  return normalizeTag(match[1]);
}

function extractWarMailIdFromMessage(
  message: ButtonInteraction["message"],
): string | null {
  const footerText = String(message.embeds?.[0]?.footer?.text ?? "");
  const match = footerText.match(/war\s*id:\s*(\d+)/i);
  if (!match?.[1]) return null;
  return match[1];
}

function extractWarMailOpponentTagFromMessage(
  message: ButtonInteraction["message"],
): string | null {
  const fields = message.embeds?.[0]?.fields ?? [];
  const opponentField = fields.find(
    (field) =>
      String(field?.name ?? "")
        .trim()
        .toLowerCase() === "opponent",
  );
  const opponentValue = String(opponentField?.value ?? "");
  const match = opponentValue.match(/#([A-Z0-9]+)/i);
  if (!match?.[1]) return null;
  return normalizeTag(match[1]);
}

type ForceSyncMailReferenceValidationResult =
  | {
      ok: true;
      channelId: string;
      messageId: string;
    }
  | {
      ok: false;
      reason: string;
    };

/** Purpose: validate a forced mail-reference repair target against current channel + active-war identity before lifecycle writes. */
async function validateForceSyncMailReferenceForActiveWar(params: {
  interaction: ChatInputCommandInteraction;
  tag: string;
  messageId: string;
  expectedWarId: string;
  expectedOpponentTag: string | null;
}): Promise<ForceSyncMailReferenceValidationResult> {
  const interactionChannel = params.interaction.channel;
  const channel = interactionChannel as
    | {
        id?: string;
        isTextBased?: () => boolean;
        messages?: {
          fetch: (options: {
            message: string;
            force?: boolean;
          }) => Promise<unknown>;
        };
      }
    | null
    | undefined;
  if (
    !channel ||
    !channel.isTextBased ||
    !channel.isTextBased() ||
    !channel.messages ||
    typeof channel.messages.fetch !== "function"
  ) {
    return {
      ok: false,
      reason:
        "current channel is not message-fetch capable for mail validation.",
    };
  }

  let resolvedMessage: unknown;
  try {
    resolvedMessage = await channel.messages.fetch({
      message: params.messageId,
      force: true,
    });
  } catch (err) {
    const code = Number(
      (err as { code?: unknown } | null | undefined)?.code ?? NaN,
    );
    if (code === 10008) {
      return {
        ok: false,
        reason: "message id was not found in this channel.",
      };
    }
    if (code === 50001 || code === 50013) {
      return {
        ok: false,
        reason: "bot cannot access that message in this channel.",
      };
    }
    return {
      ok: false,
      reason: "message could not be fetched due to a transient Discord error.",
    };
  }
  if (!resolvedMessage) {
    return {
      ok: false,
      reason: "message id was not found in this channel.",
    };
  }

  const message = resolvedMessage as ButtonInteraction["message"] & {
    author?: { id?: string | null } | null;
    channelId?: string;
    id?: string;
  };
  const requesterClientUserId = params.interaction.client.user?.id ?? null;
  const authorId = message.author?.id ?? null;
  if (requesterClientUserId && authorId && authorId !== requesterClientUserId) {
    return {
      ok: false,
      reason:
        "message was not authored by this bot, so it cannot be tracked as active war mail.",
    };
  }

  const postedClanTag = extractWarMailTagFromMessage(message);
  if (!postedClanTag || postedClanTag !== normalizeTag(params.tag)) {
    return {
      ok: false,
      reason: `message clan identity does not match #${normalizeTag(params.tag)}.`,
    };
  }
  const postedWarId = extractWarMailIdFromMessage(message);
  if (!postedWarId || postedWarId !== params.expectedWarId) {
    return {
      ok: false,
      reason: `message war identity does not match active war id ${params.expectedWarId}.`,
    };
  }
  const normalizedExpectedOpponentTag =
    normalizeTag(String(params.expectedOpponentTag ?? "")) || null;
  if (normalizedExpectedOpponentTag) {
    const postedOpponentTag = extractWarMailOpponentTagFromMessage(message);
    if (
      !postedOpponentTag ||
      postedOpponentTag !== normalizedExpectedOpponentTag
    ) {
      return {
        ok: false,
        reason: `message opponent identity does not match active opponent #${normalizedExpectedOpponentTag}.`,
      };
    }
  }

  return {
    ok: true,
    channelId: String(
      message.channelId ?? channel.id ?? params.interaction.channelId,
    ),
    messageId: String(message.id ?? params.messageId),
  };
}

async function resolveExpectedWarStartMsForRefresh(params: {
  guildId: string;
  tag: string;
  warId: number | null | undefined;
}): Promise<number | null> {
  if (
    params.warId === null ||
    params.warId === undefined ||
    !Number.isFinite(params.warId)
  ) {
    return null;
  }
  const warId = Math.trunc(params.warId);
  const row = await prisma.currentWar
    .findUnique({
      where: {
        clanTag_guildId: {
          guildId: params.guildId,
          clanTag: `#${normalizeTag(params.tag)}`,
        },
      },
      select: {
        warId: true,
        startTime: true,
      },
    })
    .catch(() => null);
  if (
    !row ||
    row.warId === null ||
    row.warId === undefined ||
    !Number.isFinite(row.warId) ||
    Math.trunc(row.warId) !== warId ||
    !(row.startTime instanceof Date)
  ) {
    return null;
  }
  return row.startTime.getTime();
}

async function findWarMailTargetFromLifecycle(params: {
  guildId: string;
  channelId: string;
  messageId: string;
  warId?: string | null;
  warStartMs?: number | null;
  opponentTag?: string | null;
}): Promise<{
  tag: string;
  warId: string | null;
  channelId: string;
  messageId: string;
} | null> {
  const requestedWarId =
    typeof params.warId === "string" && params.warId.trim()
      ? Math.trunc(Number(params.warId))
      : null;
  const row = await warMailLifecycleService.findLifecycleByMessage({
    guildId: params.guildId,
    channelId: params.channelId,
    messageId: params.messageId,
    warId:
      requestedWarId !== null && Number.isFinite(requestedWarId)
        ? requestedWarId
        : null,
    warStartTime:
      typeof params.warStartMs === "number" &&
      Number.isFinite(params.warStartMs)
        ? new Date(Math.trunc(params.warStartMs))
        : null,
    opponentTag: params.opponentTag ?? null,
  });
  if (!row || !row.channelId || !row.messageId) return null;
  return {
    tag: normalizeTag(row.clanTag ?? ""),
    warId:
      row.warId !== null &&
      row.warId !== undefined &&
      Number.isFinite(row.warId)
        ? String(Math.trunc(row.warId))
        : null,
    channelId: row.channelId,
    messageId: row.messageId,
  };
}

function startWarMailPolling(client: Client, key: string): void {
  stopWarMailPolling(key);
  const timer = setInterval(() => {
    refreshWarMailPost(client, key).catch(() => undefined);
  }, WAR_MAIL_REFRESH_MS);
  fwaMailPollers.set(key, timer);
}

/** Purpose: append a compact alliance dropdown state indicator aligned to the effective displayed match state. */
function resolveAllianceDropdownMatchStateEmoji(
  view: MatchView | null | undefined,
): "⚪" | "⚫" | "🟢" | "🔴" | "🔘" {
  return resolveFwaMatchStateEmoji({
    matchType: view?.matchTypeCurrent ?? null,
    outcome: view?.outcomeAction?.currentOutcome ?? null,
  });
}

function buildFwaMatchCopyComponents(
  payload: FwaMatchCopyPayload,
  userId: string,
  key: string,
  showMode: "embed" | "copy",
): Array<
  ActionRowBuilder<ButtonBuilder> | ActionRowBuilder<StringSelectMenuBuilder>
> {
  const view =
    payload.currentScope === "alliance" || !payload.currentTag
      ? payload.allianceView
      : (payload.singleViews[payload.currentTag] ?? payload.allianceView);
  const matchTypeAction = view.matchTypeAction ?? null;
  const outcomeAction = view.outcomeAction ?? null;
  const syncAction = view.syncAction ?? null;
  const mailAction = view.mailAction ?? null;
  const skipSyncAction = view.skipSyncAction ?? null;
  const undoSkipSyncAction = view.undoSkipSyncAction ?? null;
  const mailGateResumeActive =
    payload.currentScope === "single" &&
    Boolean(payload.currentTag) &&
    payload.currentTag === payload.mailGateResumeTag &&
    (Boolean(view.inferredMatchType) ||
      view.mailAction?.reason === INFERRED_MATCHTYPE_MAIL_BLOCK_REASON);
  const toggleMode = showMode === "embed" ? "copy" : "embed";
  const toggleLabel = showMode === "embed" ? "Copy/Paste View" : "Embed View";
  const baseRow = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(buildFwaMatchCopyCustomId(userId, key, toggleMode))
      .setLabel(toggleLabel)
      .setStyle(ButtonStyle.Secondary),
  );
  if (payload.includePostButton) {
    baseRow.addComponents(
      new ButtonBuilder()
        .setCustomId(buildPointsPostButtonCustomId(userId))
        .setLabel("Post to Channel")
        .setStyle(ButtonStyle.Secondary),
    );
  }
  if (payload.currentScope === "single") {
    baseRow.addComponents(
      new ButtonBuilder()
        .setCustomId(buildFwaMatchAllianceCustomId(userId, key))
        .setLabel("Alliance View")
        .setStyle(ButtonStyle.Secondary),
    );
  }
  if (
    payload.currentScope === "single" &&
    payload.currentTag &&
    showMode === "embed"
  ) {
    baseRow.addComponents(
      new ButtonBuilder()
        .setCustomId(
          buildFwaMatchTieBreakerCustomId({
            userId,
            key,
            tag: payload.currentTag,
          }),
        )
        .setLabel("Tie-breaker rules")
        .setStyle(ButtonStyle.Secondary),
    );
  }
  const rows: Array<
    ActionRowBuilder<ButtonBuilder> | ActionRowBuilder<StringSelectMenuBuilder>
  > = [];
  if (mailGateResumeActive && payload.currentTag) {
    rows.push(
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
          .setCustomId(
            buildFwaMailGateResumeCustomId({
              userId,
              key,
              tag: payload.currentTag,
              action: "continue",
            }),
          )
          .setLabel("Review match + continue")
          .setStyle(ButtonStyle.Primary),
        new ButtonBuilder()
          .setCustomId(
            buildFwaMailGateResumeCustomId({
              userId,
              key,
              tag: payload.currentTag,
              action: "cancel",
            }),
          )
          .setLabel("Cancel")
          .setStyle(ButtonStyle.Secondary),
      ),
    );
  }
  rows.push(baseRow);
  if (
    payload.currentScope === "single" &&
    payload.currentTag &&
    mailAction &&
    !mailGateResumeActive
  ) {
    rows.push(
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
          .setCustomId(
            buildFwaMatchSendMailCustomId(userId, key, payload.currentTag),
          )
          .setLabel("Send Mail")
          .setStyle(ButtonStyle.Primary)
          .setDisabled(!mailAction.enabled),
      ),
    );
  }
  if (matchTypeAction) {
    const actionRow = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(
          buildMatchTypeActionCustomId({
            userId,
            tag: matchTypeAction.tag,
            targetType: "FWA",
            warToken: view.warToken,
          }),
        )
        .setLabel("FWA")
        .setStyle(ButtonStyle.Success),
      new ButtonBuilder()
        .setCustomId(
          buildMatchTypeActionCustomId({
            userId,
            tag: matchTypeAction.tag,
            targetType: "BL",
            warToken: view.warToken,
          }),
        )
        .setLabel("BL")
        .setStyle(ButtonStyle.Danger),
      new ButtonBuilder()
        .setCustomId(
          buildMatchTypeActionCustomId({
            userId,
            tag: matchTypeAction.tag,
            targetType: "MM",
            warToken: view.warToken,
          }),
        )
        .setLabel("MM")
        .setStyle(ButtonStyle.Secondary),
    );
    rows.push(actionRow);
  } else if (payload.currentScope === "single" && view.matchTypeCurrent) {
    rows.push(
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
          .setCustomId(buildMatchTypeEditCustomId({ userId, key }))
          .setLabel("Change Match Type")
          .setStyle(ButtonStyle.Secondary),
      ),
    );
  }
  if (outcomeAction) {
    const outcomeRow = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(
          buildOutcomeActionCustomId({
            userId,
            key,
            tag: outcomeAction.tag,
            currentOutcome: outcomeAction.currentOutcome,
          }),
        )
        .setLabel("Reverse Outcome")
        .setStyle(ButtonStyle.Primary),
    );
    rows.push(outcomeRow);
  } else if (
    payload.currentScope === "single" &&
    payload.currentTag &&
    view.matchTypeCurrent === "FWA" &&
    !view.inferredMatchType &&
    toWinLoseOutcome(view.effectiveRevisionFields?.expectedOutcome) === null
  ) {
    rows.push(
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
          .setCustomId(
            buildOutcomeActionCustomId({
              userId,
              key,
              tag: payload.currentTag,
              currentOutcome: "WIN",
            }),
          )
          .setLabel("Confirm WIN")
          .setStyle(ButtonStyle.Success),
        new ButtonBuilder()
          .setCustomId(
            buildOutcomeActionCustomId({
              userId,
              key,
              tag: payload.currentTag,
              currentOutcome: "LOSE",
            }),
          )
          .setLabel("Confirm LOSE")
          .setStyle(ButtonStyle.Danger),
      ),
    );
  }
  if (syncAction) {
    rows.push(
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
          .setCustomId(
            buildMatchSyncActionCustomId({
              userId,
              key,
              tag: syncAction.tag,
              warToken: view.warToken,
            }),
          )
          .setLabel("Sync Data")
          .setStyle(ButtonStyle.Danger),
      ),
    );
  }
  if (skipSyncAction) {
    rows.push(
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
          .setCustomId(
            buildMatchSkipSyncActionCustomId({
              userId,
              key,
              tag: skipSyncAction.tag,
            }),
          )
          .setLabel("SKIP SYNC")
          .setStyle(ButtonStyle.Secondary),
      ),
    );
  }
  if (undoSkipSyncAction) {
    rows.push(
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
          .setCustomId(
            buildMatchSkipSyncUndoCustomId({
              userId,
              key,
              tag: undoSkipSyncAction.tag,
              syncToken: undoSkipSyncAction.syncToken,
            }),
          )
          .setLabel("UNDO")
          .setStyle(ButtonStyle.Danger),
      ),
    );
  }
  if (payload.currentScope === "alliance") {
    const entries = Object.keys(payload.singleViews).slice(0, 25);
    if (entries.length > 0) {
      const select = new StringSelectMenuBuilder()
        .setCustomId(buildFwaMatchSelectCustomId(userId, key))
        .setPlaceholder("Open clan match view")
        .addOptions(
          entries.map((tag) => {
            const viewForTag = payload.singleViews[tag];
            const clanName = (viewForTag?.clanName ?? `#${tag}`).trim();
            const warningSuffix = viewForTag?.inferredMatchType ? " ⚠️" : "";
            const mailStatusEmoji =
              viewForTag?.mailStatusEmoji ?? MAILBOX_NOT_SENT_EMOJI;
            const matchStateEmoji =
              resolveAllianceDropdownMatchStateEmoji(viewForTag);
            return {
              label:
                `${mailStatusEmoji} ${clanName} ${matchStateEmoji}${warningSuffix}`.slice(
                  0,
                  100,
                ),
              description: (viewForTag?.inferredMatchType
                ? `#${tag} | Match type is inferred`
                : `#${tag}`
              ).slice(0, 100),
              value: tag,
            };
          }),
        );
      rows.push(
        new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(select),
      );
    }
  }
  return rows;
}

export async function handleFwaComplianceViewButton(
  interaction: ButtonInteraction,
): Promise<void> {
  const parsed = parseFwaComplianceViewCustomId(interaction.customId);
  if (!parsed) return;
  if (interaction.user.id !== parsed.userId) {
    await interaction.reply({
      ephemeral: true,
      content: "Only the command requester can use this button.",
    });
    return;
  }

  const payload = fwaComplianceViewPayloads.get(parsed.key);
  if (!payload) {
    await interaction.reply({
      ephemeral: true,
      content:
        "This compliance view expired. Please run /fwa compliance again.",
    });
    return;
  }

  if (parsed.action === "open_missed") {
    payload.activeView = "missed";
  } else if (parsed.action === "open_main") {
    if (payload.isFwa) {
      payload.activeView = "fwa_main";
    }
  } else if (parsed.action === "prev") {
    if (payload.activeView === "fwa_main") {
      payload.mainPage = Math.max(0, payload.mainPage - 1);
    } else {
      payload.missedPage = Math.max(0, payload.missedPage - 1);
    }
  } else if (parsed.action === "next") {
    if (payload.activeView === "fwa_main") {
      payload.mainPage += 1;
    } else {
      payload.missedPage += 1;
    }
  }

  const rendered = renderComplianceViewPayload({
    key: parsed.key,
    payload,
  });
  fwaComplianceViewPayloads.set(parsed.key, payload);
  await interaction.update({
    content: undefined,
    embeds: rendered.embeds,
    components: rendered.components,
  });
}

export async function handleFwaWeightViewButton(
  interaction: ButtonInteraction,
): Promise<void> {
  const parsed = parseFwaWeightViewCustomId(interaction.customId);
  if (!parsed) {
    await interaction.reply({
      ephemeral: true,
      content:
        "This weight view interaction is invalid or expired. Please run /fwa weight-health again.",
    });
    return;
  }
  if (interaction.user.id !== parsed.userId) {
    await interaction.reply({
      ephemeral: true,
      content: "Only the command requester can use this button.",
    });
    return;
  }

  const startedAtMs = Date.now();
  const targets = await resolveFwaWeightTargetsForScope(
    parsed.scope,
    interaction.guildId ?? null,
  );
  if (targets.length === 0) {
    await interaction.update({
      content:
        "No tracked clans configured. Please configure tracked clans first.",
      components: [],
    });
    return;
  }

  const results = await fwaWeightCatalogService.getWeightAges(
    targets.map((target) => target.tag),
  );
  const content = renderFwaWeightViewContent(parsed.view, targets, results);
  await interaction.update({
    content: truncateDiscordContent(content),
    components: buildFwaWeightViewComponents(
      interaction,
      parsed.view,
      parsed.scope,
    ),
  });
  console.info(
    `[fwa-weight] event=view_switch view=${parsed.view} guild=${interaction.guildId ?? "dm"} user=${interaction.user.id} scope=${parsed.scope === "all" ? "all" : `#${parsed.scope}`} clans=${targets.length} duration_ms=${Date.now() - startedAtMs}`,
  );
}

export async function handleFwaMatchCopyButton(
  interaction: ButtonInteraction,
): Promise<void> {
  const parsed = parseFwaMatchCopyCustomId(interaction.customId);
  if (!parsed) return;
  logFwaMatchTelemetry(
    "copy_toggle_click",
    `user=${interaction.user.id} mode=${parsed.mode} key=${parsed.key}`,
  );

  if (interaction.user.id !== parsed.userId) {
    await interaction.reply({
      ephemeral: true,
      content: "Only the command requester can use this button.",
    });
    return;
  }

  const payload = fwaMatchCopyPayloads.get(parsed.key);
  if (!payload) {
    await interaction.reply({
      ephemeral: true,
      content: "This match view expired. Please run /fwa match again.",
    });
    return;
  }

  const view =
    payload.currentScope === "single" && payload.currentTag
      ? (payload.singleViews[payload.currentTag] ?? payload.allianceView)
      : payload.allianceView;
  if (parsed.mode === "copy") {
    await interaction.update({
      content: limitDiscordContent(view.copyText),
      embeds: [],
      components: buildFwaMatchCopyComponents(
        payload,
        payload.userId,
        parsed.key,
        "copy",
      ),
    });
    return;
  }

  await interaction.update({
    content: undefined,
    embeds: [view.embed],
    components: buildFwaMatchCopyComponents(
      payload,
      payload.userId,
      parsed.key,
      "embed",
    ),
  });
}

export async function handleFwaMatchSelectMenu(
  interaction: StringSelectMenuInteraction,
): Promise<void> {
  const parsed = parseFwaMatchSelectCustomId(interaction.customId);
  if (!parsed) return;
  logFwaMatchTelemetry(
    "single_select_click",
    `user=${interaction.user.id} key=${parsed.key}`,
  );
  if (interaction.user.id !== parsed.userId) {
    await interaction.reply({
      ephemeral: true,
      content: "Only the command requester can use this menu.",
    });
    return;
  }
  const payload = fwaMatchCopyPayloads.get(parsed.key);
  if (!payload) {
    await interaction.reply({
      ephemeral: true,
      content: "This match view expired. Please run /fwa match again.",
    });
    return;
  }
  const selectedTag = normalizeTag(interaction.values[0] ?? "");
  if (!selectedTag || !payload.singleViews[selectedTag]) {
    await interaction.reply({
      ephemeral: true,
      content: "Could not open that clan view.",
    });
    return;
  }
  payload.currentScope = "single";
  payload.currentTag = selectedTag;
  fwaMatchCopyPayloads.set(parsed.key, payload);
  const view = payload.singleViews[selectedTag];
  await interaction.update({
    content: undefined,
    embeds: [view.embed],
    components: buildFwaMatchCopyComponents(
      payload,
      payload.userId,
      parsed.key,
      "embed",
    ),
  });
}

export async function handleFwaMatchAllianceButton(
  interaction: ButtonInteraction,
  cocService?: CoCService,
): Promise<void> {
  const parsed = parseFwaMatchAllianceCustomId(interaction.customId);
  if (!parsed) return;
  logFwaMatchTelemetry(
    "alliance_view_click",
    `user=${interaction.user.id} key=${parsed.key}`,
  );
  if (interaction.user.id !== parsed.userId) {
    await interaction.reply({
      ephemeral: true,
      content: "Only the command requester can use this button.",
    });
    return;
  }
  const payload = fwaMatchCopyPayloads.get(parsed.key);
  if (!payload) {
    await interaction.reply({
      ephemeral: true,
      content: "This match view expired. Please run /fwa match again.",
    });
    return;
  }
  if (shouldHydrateAlliancePayload(payload)) {
    await interaction.deferUpdate();
    const clearProcessing = await showProcessingNotice(
      interaction,
      "Loading alliance view...",
    );
    try {
      const hydrated = await hydrateAlliancePayloadIfScoped(
        payload,
        cocService ?? new CoCService(),
        interaction.client,
      );
      hydrated.currentScope = "alliance";
      hydrated.currentTag = null;
      fwaMatchCopyPayloads.set(parsed.key, hydrated);
      await interaction.message.edit({
        content: undefined,
        embeds: [hydrated.allianceView.embed],
        components: buildFwaMatchCopyComponents(
          hydrated,
          hydrated.userId,
          parsed.key,
          "embed",
        ),
      });
    } finally {
      await clearProcessing();
    }
    return;
  }
  payload.currentScope = "alliance";
  payload.currentTag = null;
  fwaMatchCopyPayloads.set(parsed.key, payload);
  await interaction.update({
    content: undefined,
    embeds: [payload.allianceView.embed],
    components: buildFwaMatchCopyComponents(
      payload,
      payload.userId,
      parsed.key,
      "embed",
    ),
  });
}

export async function handleFwaMatchTieBreakerButton(
  interaction: ButtonInteraction,
): Promise<void> {
  const parsed = parseFwaMatchTieBreakerCustomId(interaction.customId);
  if (!parsed) return;

  if (interaction.user.id !== parsed.userId) {
    await interaction.reply({
      ephemeral: true,
      content: "Only the command requester can use this button.",
    });
    return;
  }

  await interaction.reply({
    ephemeral: true,
    embeds: [
      new EmbedBuilder()
        .setTitle("Tie-breaker rules")
        .setImage(FWA_MATCH_TIEBREAKER_RULES_URL),
    ],
  });
}

/** Purpose: show a short-lived ephemeral processing notice for slow button actions. */
async function showProcessingNotice(
  interaction: ButtonInteraction,
  content: string,
): Promise<() => Promise<void>> {
  const notice = await interaction
    .followUp({
      ephemeral: true,
      content,
    })
    .catch(() => null);
  return async () => {
    if (!notice) return;
    await interaction.deleteReply(notice.id).catch(() => undefined);
  };
}

const CURRENT_WAR_NOT_ADVANCED_MESSAGE =
  "Dusk has not finished switching to the new war, so nothing was saved. Please try again shortly.";
const CURRENT_WAR_UNVERIFIED_MESSAGE =
  "Dusk could not confirm which war this view is for, so nothing was saved. Please try again shortly.";
const STALE_WAR_VIEW_MESSAGE =
  "This view is not for the current war, so nothing was saved. Please run /fwa match again.";

/** Purpose: run the war poller for one clan, waiting once for an in-flight global poll. */
async function pollClanBeforeCurrentWarSave(params: {
  client: Client;
  cocService: CoCService;
  guildId: string;
  clanTag: string;
}): Promise<void> {
  if (!isActivePollingMode()) return;
  const warEvents = new WarEventLogService(params.client, params.cocService);
  const poll = () =>
    warEvents.pollClan({
      guildId: params.guildId,
      clanTag: params.clanTag,
      sendBattleDaySwapReminders: false,
    });
  try {
    const first = await poll();
    const observation = first.coordinatorObservation;
    if (first.processed || !observation?.observedRun) return;
    const waited = await waitForObservedWarReconciliation(
      observation,
      TARGETED_WAR_RECONCILIATION_WAIT_MS,
    );
    if (waited.kind !== "timeout") await poll();
  } catch (error) {
    console.warn(
      `[fwa-match-identity] action=targeted_poll_failed guild=${params.guildId} clan=#${params.clanTag} error=${formatError(error)}`,
    );
  }
}

/**
 * Purpose: decide whether a button may save onto CurrentWar. The live war and the
 * stored row must both be the war the view was rendered for; a lagging row is
 * first moved by the poller. Without a live lookup only a matching row will do.
 */
async function resolveWarActionTarget(params: {
  client: Client;
  cocService: CoCService;
  guildId: string;
  tag: string;
  warToken: string;
}): Promise<
  | {
      ok: true;
      war: CurrentWarIdentity;
      liveWar: Awaited<ReturnType<CoCService["getCurrentWar"]>> | null;
    }
  | { ok: false; message: string }
> {
  const liveWar = await params.cocService
    .getCurrentWar(`#${params.tag}`)
    .catch(() => null);
  const live = toCurrentWarIdentity(liveWar?.startTime, liveWar?.opponent?.tag);
  if (live && encodeCurrentWarToken(live) !== params.warToken) {
    return { ok: false, message: STALE_WAR_VIEW_MESSAGE };
  }
  const readRow = () =>
    prisma.currentWar.findUnique({
      where: {
        clanTag_guildId: {
          guildId: params.guildId,
          clanTag: `#${params.tag}`,
        },
      },
      select: { startTime: true, opponentTag: true },
    });
  const rowIdentity = (row: Awaited<ReturnType<typeof readRow>>) =>
    toCurrentWarIdentity(row?.startTime, row?.opponentTag);
  let row = await readRow();
  if (row && live && encodeCurrentWarToken(rowIdentity(row)) !== params.warToken) {
    await pollClanBeforeCurrentWarSave({
      client: params.client,
      cocService: params.cocService,
      guildId: params.guildId,
      clanTag: params.tag,
    });
    row = await readRow();
  }
  const war = row ? rowIdentity(row) : live;
  if (war && encodeCurrentWarToken(war) === params.warToken) {
    return { ok: true, war, liveWar };
  }
  return {
    ok: false,
    message: live
      ? CURRENT_WAR_NOT_ADVANCED_MESSAGE
      : CURRENT_WAR_UNVERIFIED_MESSAGE,
  };
}

function buildFwaMatchTypeConfirmationUpsertInput(params: {
  guildId: string;
  channelId: string;
  tag: string;
  matchType: "FWA" | "BL" | "MM";
  expectedOutcome: "WIN" | "LOSE" | "UNKNOWN" | null;
  identityPatch: ReturnType<typeof resolveActiveWarIdentityPatch> | null;
}): Parameters<typeof prisma.currentWar.upsert>[0] {
  const normalizedTag = normalizeTag(params.tag);
  const canonicalOpponentTag = params.identityPatch
    ? normalizeClashTagWithHash(params.identityPatch.patch.opponentTag)
    : "";
  return {
    where: {
      clanTag_guildId: {
        guildId: params.guildId,
        clanTag: `#${normalizedTag}`,
      },
    },
    create: {
      guildId: params.guildId,
      clanTag: `#${normalizedTag}`,
      channelId: params.channelId,
      notify: false,
      matchType: params.matchType,
      inferredMatchType: false,
      outcome:
        params.matchType === "FWA" &&
        (params.expectedOutcome === "WIN" || params.expectedOutcome === "LOSE")
          ? params.expectedOutcome
          : null,
      ...(params.identityPatch
        ? {
            state: params.identityPatch.patch.state,
            prepStartTime: params.identityPatch.patch.prepStartTime,
            startTime: params.identityPatch.patch.startTime,
            endTime: params.identityPatch.patch.endTime,
            opponentTag:
              canonicalOpponentTag || params.identityPatch.patch.opponentTag,
            opponentName: params.identityPatch.patch.opponentName,
            clanName: params.identityPatch.patch.clanName,
            warId: params.identityPatch.patch.warId,
          }
        : {}),
    },
    update: {
      matchType: params.matchType,
      inferredMatchType: false,
      outcome:
        params.matchType === "FWA" &&
        (params.expectedOutcome === "WIN" || params.expectedOutcome === "LOSE")
          ? params.expectedOutcome
          : null,
      updatedAt: new Date(),
    },
  };
}

export const buildFwaMatchTypeConfirmationUpsertInputForTest =
  buildFwaMatchTypeConfirmationUpsertInput;

export async function handleFwaMatchTypeActionButton(
  interaction: ButtonInteraction,
): Promise<void> {
  const parsed = parseMatchTypeActionCustomId(interaction.customId);
  if (!parsed) return;
  logFwaMatchTelemetry(
    "match_type_confirm_click",
    `user=${interaction.user.id} tag=${parsed.tag} type=${parsed.targetType}`,
  );

  if (interaction.user.id !== parsed.userId) {
    await interaction.reply({
      ephemeral: true,
      content: "Only the command requester can use this button.",
    });
    return;
  }

  if (!interaction.guildId) {
    await interaction.reply({
      ephemeral: true,
      content: "This action can only be used in a server.",
    });
    return;
  }
  await interaction.deferUpdate();
  const clearProcessing = await showProcessingNotice(
    interaction,
    "Updating match type...",
  );
  try {
    let sawOtherWarView = false;
    for (const [key, payload] of fwaMatchCopyPayloads.entries()) {
      if (payload.userId !== parsed.userId) continue;
      if (
        payload.currentScope !== "single" ||
        payload.currentTag !== parsed.tag
      )
        continue;
      const currentView = payload.singleViews[parsed.tag];
      if (!currentView) continue;
      if (!parsed.warToken || currentView.warToken !== parsed.warToken) {
        sawOtherWarView = true;
        continue;
      }

      const selection = resolveMatchTypeSelection({
        view: currentView,
        targetType: parsed.targetType,
      });
      const nextDraftByTag = { ...payload.revisionDraftByTag };
      if (selection.draft) {
        nextDraftByTag[parsed.tag] = selection.draft;
      } else {
        delete nextDraftByTag[parsed.tag];
      }
      if (selection.explicitConfirmation) {
        const actionTarget = await resolveWarActionTarget({
          client: interaction.client,
          cocService: new CoCService(),
          guildId: interaction.guildId,
          tag: parsed.tag,
          warToken: parsed.warToken,
        });
        if (!actionTarget.ok) {
          await interaction.followUp({
            ephemeral: true,
            content: actionTarget.message,
          });
          return;
        }
        const liveCurrentWar = actionTarget.liveWar;
        const confirmationWar = await prisma.currentWar
          .findUnique({
            where: {
              clanTag_guildId: {
                guildId: interaction.guildId,
                clanTag: `#${parsed.tag}`,
              },
            },
            select: {
              warId: true,
              startTime: true,
              opponentTag: true,
              state: true,
              prepStartTime: true,
              endTime: true,
              opponentName: true,
              clanName: true,
              matchType: true,
              inferredMatchType: true,
              outcome: true,
              channelId: true,
              notify: true,
              pingRole: true,
              notifyRole: true,
            },
          })
          .catch(() => null);
        const identityPatch = resolveActiveWarIdentityPatch({
          guildId: interaction.guildId,
          clanTag: parsed.tag,
          liveWar: liveCurrentWar,
          currentWar: confirmationWar,
        });
        if (identityPatch) {
          console.info(
            `[fwa-match-identity] action=confirmed guild=${interaction.guildId} clan=#${parsed.tag} warStart=${identityPatch.patch.startTime.toISOString()} opponent=#${identityPatch.patch.opponentTag} matchType=${selection.explicitConfirmation.matchType}`,
          );
        }
        const confirmation = buildFwaMatchTypeConfirmationUpsertInput({
          guildId: interaction.guildId,
          channelId: interaction.channelId,
          tag: parsed.tag,
          matchType: selection.explicitConfirmation.matchType,
          expectedOutcome: selection.explicitConfirmation.expectedOutcome,
          identityPatch,
        });
        const saved = await saveCurrentWarMatchState({
          war: actionTarget.war,
          create: confirmation.create as Prisma.CurrentWarCreateManyInput,
          update: confirmation.update as Prisma.CurrentWarUpdateManyMutationInput,
        });
        if (!saved) {
          await interaction.followUp({
            ephemeral: true,
            content: STALE_WAR_VIEW_MESSAGE,
          });
          return;
        }
        await markMatchLiveDataChanged({
          guildId: interaction.guildId,
          tag: parsed.tag,
          channelId: interaction.channelId,
          needsValidation: false,
        });
      }
      const draftPayload: FwaMatchCopyPayload = {
        ...payload,
        revisionDraftByTag: nextDraftByTag,
      };
      const refreshed = await rebuildTrackedPayloadForTag(
        draftPayload,
        interaction.guildId ?? null,
        parsed.tag,
        interaction.client,
      );
      if (!refreshed) {
        await interaction.followUp({
          ephemeral: true,
          content:
            "Could not refresh this match view. Please run /fwa match again.",
        });
        return;
      }
      const refreshedView = refreshed.singleViews[parsed.tag];
      if (!refreshedView) {
        await interaction.followUp({
          ephemeral: true,
          content:
            "Could not refresh this clan view. Please run /fwa match again.",
        });
        return;
      }
      refreshed.singleViews[parsed.tag] = {
        ...refreshedView,
        matchTypeAction: null,
      };
      fwaMatchCopyPayloads.set(key, refreshed);
      const showMode = interaction.message.embeds.length > 0 ? "embed" : "copy";
      const nextView = refreshed.singleViews[parsed.tag];
      await interaction.editReply({
        content:
          showMode === "copy"
            ? limitDiscordContent(nextView.copyText)
            : undefined,
        embeds: showMode === "embed" ? [nextView.embed] : [],
        components: buildFwaMatchCopyComponents(
          refreshed,
          refreshed.userId,
          key,
          showMode,
        ),
      });
      return;
    }

    await interaction.followUp({
      ephemeral: true,
      content: sawOtherWarView
        ? STALE_WAR_VIEW_MESSAGE
        : "This match view expired. Please run /fwa match again.",
    });
  } finally {
    await clearProcessing();
  }
}

export async function handleFwaMatchTypeEditButton(
  interaction: ButtonInteraction,
): Promise<void> {
  const parsed = parseMatchTypeEditCustomId(interaction.customId);
  if (!parsed) return;
  logFwaMatchTelemetry(
    "match_type_edit_click",
    `user=${interaction.user.id} key=${parsed.key}`,
  );
  if (interaction.user.id !== parsed.userId) {
    await interaction.reply({
      ephemeral: true,
      content: "Only the command requester can use this button.",
    });
    return;
  }
  const payload = fwaMatchCopyPayloads.get(parsed.key);
  if (!payload) {
    await interaction.reply({
      ephemeral: true,
      content: "This match view expired. Please run /fwa match again.",
    });
    return;
  }
  if (payload.currentScope !== "single" || !payload.currentTag) {
    await interaction.reply({
      ephemeral: true,
      content: "Open a single clan view first.",
    });
    return;
  }
  const tag = payload.currentTag;
  const view = payload.singleViews[tag];
  if (!view || !view.matchTypeCurrent) {
    await interaction.reply({
      ephemeral: true,
      content: "Match type is unavailable for this clan.",
    });
    return;
  }
  payload.singleViews[tag] = {
    ...view,
    matchTypeAction:
      view.matchTypeCurrent === "FWA" ||
      view.matchTypeCurrent === "BL" ||
      view.matchTypeCurrent === "MM"
        ? { tag, currentType: view.matchTypeCurrent }
        : null,
  };
  fwaMatchCopyPayloads.set(parsed.key, payload);
  await interaction.update({
    content: undefined,
    embeds: [payload.singleViews[tag].embed],
    components: buildFwaMatchCopyComponents(
      payload,
      payload.userId,
      parsed.key,
      "embed",
    ),
  });
}

type FwaOutcomeActionTarget = {
  key: string;
  payload: FwaMatchCopyPayload;
  view: MatchView;
};

/** Purpose: resolve one originating match payload, keeping keyed manual actions isolated while legacy IDs retain fallback behavior. */
function resolveFwaOutcomeActionTarget(
  parsed: OutcomeActionParams,
): FwaOutcomeActionTarget | null {
  const matches = (key: string, payload: FwaMatchCopyPayload): FwaOutcomeActionTarget | null => {
    if (
      payload.userId !== parsed.userId ||
      payload.currentScope !== "single" ||
      payload.currentTag !== parsed.tag
    ) {
      return null;
    }
    const view = payload.singleViews[parsed.tag];
    return view ? { key, payload, view } : null;
  };

  if (parsed.key) {
    const payload = fwaMatchCopyPayloads.get(parsed.key);
    return payload ? matches(parsed.key, payload) : null;
  }

  for (const [key, payload] of fwaMatchCopyPayloads.entries()) {
    const target = matches(key, payload);
    if (target) return target;
  }
  return null;
}

export async function handleFwaOutcomeActionButton(
  interaction: ButtonInteraction,
): Promise<void> {
  const parsed = parseOutcomeActionCustomId(interaction.customId);
  if (!parsed) return;
  logFwaMatchTelemetry(
    "outcome_reverse_click",
    `user=${interaction.user.id} tag=${parsed.tag} from=${parsed.currentOutcome}`,
  );

  if (interaction.user.id !== parsed.userId) {
    await interaction.reply({
      ephemeral: true,
      content: "Only the command requester can use this button.",
    });
    return;
  }

  if (!interaction.guildId) {
    await interaction.reply({
      ephemeral: true,
      content: "This action can only be used in a server.",
    });
    return;
  }

  const target = resolveFwaOutcomeActionTarget(parsed);
  const currentOutcome = toWinLoseOutcome(
    target?.view.effectiveRevisionFields?.expectedOutcome,
  );
  const manualOutcomeSelection =
    target?.view.matchTypeCurrent === "FWA" && currentOutcome === null;
  const inferredManualOutcomeSelection =
    manualOutcomeSelection && Boolean(target?.view.inferredMatchType);

  await interaction.deferUpdate();
  if (inferredManualOutcomeSelection) {
    await interaction.followUp({
      ephemeral: true,
      content: "Confirm the FWA match type before selecting an outcome.",
    });
    return;
  }
  if (manualOutcomeSelection) {
    const allowed = await canUseFwaMailSendFromButton(interaction);
    if (!allowed) {
      logFwaMailBlockedSend({
        stage: "outcome_selection",
        reason: "permissions",
        guildId: interaction.guildId,
        clanTag: parsed.tag,
        userId: interaction.user.id,
      });
      await interaction.followUp({
        ephemeral: true,
        content:
          "You do not have permission to confirm war-mail outcomes. Default access is `/fwa leader-role` + Administrator.",
      });
      return;
    }
  }
  const clearProcessing = await showProcessingNotice(
    interaction,
    "Updating expected outcome...",
  );
  try {
    if (!target) {
      await interaction.followUp({
        ephemeral: true,
        content: "This match view expired. Please run /fwa match again.",
      });
      return;
    }
    const nextDraft =
      target.view.matchTypeCurrent === "FWA" && currentOutcome === null
        ? buildDraftFromOutcomeSelection({
            view: target.view,
            selectedOutcome: parsed.currentOutcome,
          })
        : buildDraftFromOutcomeToggle({
            view: target.view,
            currentOutcome: parsed.currentOutcome,
          });
    const nextDraftByTag = { ...target.payload.revisionDraftByTag };
    if (nextDraft) {
      nextDraftByTag[parsed.tag] = nextDraft;
    } else {
      delete nextDraftByTag[parsed.tag];
    }
    const draftPayload: FwaMatchCopyPayload = {
      ...target.payload,
      revisionDraftByTag: nextDraftByTag,
    };
    const refreshed = await rebuildTrackedPayloadForTag(
      draftPayload,
      interaction.guildId ?? null,
      parsed.tag,
      interaction.client,
    );
    if (!refreshed) {
      await interaction.followUp({
        ephemeral: true,
        content: "Could not refresh this match view. Please run /fwa match again.",
      });
      return;
    }
    const nextView = refreshed.singleViews[parsed.tag];
    if (!nextView) {
      await interaction.followUp({
        ephemeral: true,
        content: "Could not refresh this clan view. Please run /fwa match again.",
      });
      return;
    }
    fwaMatchCopyPayloads.set(target.key, refreshed);
    const showMode = interaction.message.embeds.length > 0 ? "embed" : "copy";
    await interaction.editReply({
      content:
        showMode === "copy" ? limitDiscordContent(nextView.copyText) : undefined,
      embeds: showMode === "embed" ? [nextView.embed] : [],
      components: buildFwaMatchCopyComponents(
        refreshed,
        refreshed.userId,
        target.key,
        showMode,
      ),
    });
  } finally {
    await clearProcessing();
  }
}

export async function handleFwaMatchSyncActionButton(
  interaction: ButtonInteraction,
): Promise<void> {
  const parsed = parseMatchSyncActionCustomId(interaction.customId);
  if (!parsed) return;
  logFwaMatchTelemetry(
    "sync_action_click",
    `user=${interaction.user.id} tag=${parsed.tag}`,
  );

  if (interaction.user.id !== parsed.userId) {
    await interaction.reply({
      ephemeral: true,
      content: "Only the command requester can use this button.",
    });
    return;
  }
  if (!interaction.guildId) {
    await interaction.reply({
      ephemeral: true,
      content: "This action can only be used in a server.",
    });
    return;
  }

  const payload = fwaMatchCopyPayloads.get(parsed.key);
  if (!payload) {
    await interaction.reply({
      ephemeral: true,
      content: "This match view expired. Please run /fwa match again.",
    });
    return;
  }
  const view = payload.singleViews[parsed.tag];
  const syncAction = view?.syncAction ?? null;
  if (!view || !syncAction) {
    logFwaMatchTelemetry(
      "sync_action_skipped",
      `user=${interaction.user.id} tag=${parsed.tag} reason=no_out_of_sync_data`,
    );
    await interaction.reply({
      ephemeral: true,
      content: "No out-of-sync data found for this clan.",
    });
    return;
  }
  const warToken = parsed.warToken;
  if (!warToken || view.warToken !== warToken) {
    await interaction.reply({
      ephemeral: true,
      content: STALE_WAR_VIEW_MESSAGE,
    });
    return;
  }

  await interaction.deferUpdate();
  const clearProcessing = await showProcessingNotice(
    interaction,
    "⏳ Syncing data...",
  );
  try {
    const actionTarget = await resolveWarActionTarget({
      client: interaction.client,
      cocService: new CoCService(),
      guildId: interaction.guildId,
      tag: parsed.tag,
      warToken,
    });
    if (!actionTarget.ok) {
      await interaction.followUp({
        ephemeral: true,
        content: actionTarget.message,
      });
      return;
    }
    const persistedAfterApply = await prisma.$transaction(async (tx) => {
      const saved = await saveCurrentWarMatchState({
        db: tx,
        war: actionTarget.war,
        create: {
          guildId: interaction.guildId!,
          clanTag: `#${parsed.tag}`,
          channelId: interaction.channelId,
          notify: false,
          fwaPoints: syncAction.siteFwaPoints,
          opponentFwaPoints: syncAction.siteOpponentFwaPoints,
          matchType: syncAction.siteMatchType ?? undefined,
          inferredMatchType: syncAction.siteMatchType !== null,
          outcome: syncAction.siteOutcome,
        },
        update: {
          fwaPoints: syncAction.siteFwaPoints,
          opponentFwaPoints: syncAction.siteOpponentFwaPoints,
          matchType: syncAction.siteMatchType ?? undefined,
          inferredMatchType: syncAction.siteMatchType !== null,
          outcome: syncAction.siteOutcome,
          updatedAt: new Date(),
        },
      });
      if (!saved) return null;
      return tx.currentWar.findUnique({
        where: {
          clanTag_guildId: {
            guildId: interaction.guildId!,
            clanTag: `#${parsed.tag}`,
          },
        },
        select: {
          matchType: true,
          outcome: true,
          fwaPoints: true,
          opponentFwaPoints: true,
        },
      });
    });
    if (!persistedAfterApply) {
      await interaction.followUp({
        ephemeral: true,
        content: STALE_WAR_VIEW_MESSAGE,
      });
      return;
    }
    logFwaMatchTelemetry(
      "sync_action_applied",
      `user=${interaction.user.id} tag=${parsed.tag} site_sync=${syncAction.siteSyncNumber ?? "unknown"} site_match_type=${syncAction.siteMatchType ?? "unknown"} site_outcome=${syncAction.siteOutcome ?? "UNKNOWN"} site_points=${syncAction.siteFwaPoints ?? "unknown"} opponent_points=${syncAction.siteOpponentFwaPoints ?? "unknown"}`,
    );
    const postSyncValidation = evaluatePostSyncValidation({
      persistedMatchType: persistedAfterApply?.matchType ?? null,
      persistedOutcome: persistedAfterApply?.outcome ?? null,
      persistedFwaPoints: persistedAfterApply?.fwaPoints ?? null,
      persistedOpponentFwaPoints:
        persistedAfterApply?.opponentFwaPoints ?? null,
      siteMatchType: syncAction.siteMatchType,
      siteOutcome: syncAction.siteOutcome,
      siteFwaPoints: syncAction.siteFwaPoints,
      siteOpponentFwaPoints: syncAction.siteOpponentFwaPoints,
    });
    logFwaMatchTelemetry(
      "post_sync_validation",
      `user=${interaction.user.id} tag=${parsed.tag} fully_aligned=${postSyncValidation.fullyAligned ? 1 : 0} match_type_aligned=${postSyncValidation.matchTypeAligned ? 1 : 0} outcome_aligned=${postSyncValidation.outcomeAligned ? 1 : 0} points_aligned=${postSyncValidation.pointsAligned ? 1 : 0} persisted_match_type=${persistedAfterApply?.matchType ?? "unknown"} persisted_outcome=${persistedAfterApply?.outcome ?? "UNKNOWN"}`,
    );
    await markMatchLiveDataChanged({
      guildId: interaction.guildId,
      tag: parsed.tag,
      channelId: interaction.channelId,
    });

    const refreshed = await rebuildTrackedPayloadForTag(
      payload,
      interaction.guildId,
      parsed.tag,
      interaction.client,
    );
    if (!refreshed) {
      logFwaMatchTelemetry(
        "post_sync_render_state",
        `user=${interaction.user.id} tag=${parsed.tag} status=refresh_failed`,
      );
      await interaction.followUp({
        ephemeral: true,
        content: "Data synced, but this view could not be refreshed.",
      });
      return;
    }
    fwaMatchCopyPayloads.set(parsed.key, refreshed);
    const showMode = interaction.message.embeds.length > 0 ? "embed" : "copy";
    const nextView = refreshed.singleViews[parsed.tag];
    if (!nextView) {
      logFwaMatchTelemetry(
        "post_sync_render_state",
        `user=${interaction.user.id} tag=${parsed.tag} status=view_missing`,
      );
      await interaction.followUp({
        ephemeral: true,
        content: "Data synced, but clan view is unavailable now.",
      });
      return;
    }
    const renderedDescription = String(nextView.embed.data.description ?? "");
    logFwaMatchTelemetry(
      "post_sync_render_state",
      `user=${interaction.user.id} tag=${parsed.tag} status=render_ready sync_action_visible=${nextView.syncAction ? 1 : 0} outcome_mismatch=${hasRenderedOutcomeMismatch(renderedDescription) ? 1 : 0}`,
    );
    await interaction.editReply({
      content:
        showMode === "copy"
          ? limitDiscordContent(nextView.copyText)
          : undefined,
      embeds: showMode === "embed" ? [nextView.embed] : [],
      components: buildFwaMatchCopyComponents(
        refreshed,
        refreshed.userId,
        parsed.key,
        showMode,
      ),
    });
  } finally {
    await clearProcessing();
  }
}

const STALE_SKIP_BUTTON_MESSAGE =
  "This SKIP button is out of date. Run /fwa match again.";

export async function handleFwaMatchSkipSyncActionButton(
  interaction: ButtonInteraction,
): Promise<void> {
  const parsed = parseMatchSkipSyncActionCustomId(interaction.customId);
  if (!parsed) return;

  if (interaction.user.id !== parsed.userId) {
    await interaction.reply({
      ephemeral: true,
      content: "Only the command requester can use this button.",
    });
    return;
  }
  if (!interaction.guildId) {
    await interaction.reply({
      ephemeral: true,
      content: "This action can only be used in a server.",
    });
    return;
  }
  const payload = fwaMatchCopyPayloads.get(parsed.key);
  if (!payload) {
    await interaction.reply({
      ephemeral: true,
      content: "This match view expired. Please run /fwa match again.",
    });
    return;
  }
  const view = payload.singleViews[parsed.tag];
  if (!view?.skipSyncAction) {
    await interaction.reply({
      ephemeral: true,
      content: "Skip sync is unavailable for this clan view.",
    });
    return;
  }
  const resolution = await resolveSkipSyncTarget(interaction.guildId);
  if (!resolution.ok) {
    await interaction.reply({
      ephemeral: true,
      content: describeSkipSyncDecline(resolution.reason),
    });
    return;
  }
  const { syncNumber, syncTime } = resolution.target;
  await interaction.reply({
    ephemeral: true,
    content: `Record SKIP for sync #${syncNumber} (<t:${Math.floor(syncTime.getTime() / 1000)}:f>)? This writes a SKIP row to ClanWarHistory and can affect clan logs.`,
    components: [
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
          .setCustomId(
            buildMatchSkipSyncConfirmCustomId({
              ...parsed,
              syncToken: encodeSkipSyncToken(resolution.target),
            }),
          )
          .setLabel("Confirm SKIP")
          .setStyle(ButtonStyle.Danger),
      ),
    ],
  });
}

export async function handleFwaMatchSkipSyncConfirmButton(
  interaction: ButtonInteraction,
): Promise<void> {
  const parsed = parseMatchSkipSyncConfirmCustomId(interaction.customId);
  if (!parsed) return;
  if (interaction.user.id !== parsed.userId) {
    await interaction.reply({
      ephemeral: true,
      content: "Only the command requester can use this button.",
    });
    return;
  }
  if (!interaction.guildId) {
    await interaction.reply({
      ephemeral: true,
      content: "This action can only be used in a server.",
    });
    return;
  }
  const payload = fwaMatchCopyPayloads.get(parsed.key);
  if (!payload) {
    await interaction.reply({
      ephemeral: true,
      content: "This match view expired. Please run /fwa match again.",
    });
    return;
  }
  const view = payload.singleViews[parsed.tag];
  if (!view?.skipSyncAction) {
    await interaction.reply({
      ephemeral: true,
      content: "Skip sync is unavailable for this clan view.",
    });
    return;
  }

  if (!parsed.syncToken) {
    await interaction.reply({ ephemeral: true, content: STALE_SKIP_BUTTON_MESSAGE });
    return;
  }

  await interaction.deferUpdate();
  const clearProcessing = await showProcessingNotice(
    interaction,
    "⏳ Applying SKIP sync...",
  );
  try {
    const liveWar = await new CoCService()
      .getCurrentWar(`#${parsed.tag}`)
      .catch(() => null);
    const tracked = await prisma.trackedClan.findFirst({
      where: { tag: { equals: `#${parsed.tag}`, mode: "insensitive" } },
      select: { name: true },
    });
    const result = await recordSkipSync({
      guildId: interaction.guildId,
      clanTag: parsed.tag,
      clanName: tracked?.name ?? view.clanName ?? `#${parsed.tag}`,
      syncToken: parsed.syncToken,
      liveWar,
    });
    if (result.status === "declined") {
      await interaction.followUp({
        ephemeral: true,
        content: `SKIP not recorded. ${describeSkipSyncDecline(result.reason)}`,
      });
      return;
    }

    const refreshed = await rebuildTrackedPayloadForTag(
      payload,
      interaction.guildId,
      parsed.tag,
      interaction.client,
    );
    if (!refreshed) {
      await interaction.followUp({
        ephemeral: true,
        content: "Skip sync applied, but this view could not be refreshed.",
      });
      return;
    }
    fwaMatchCopyPayloads.set(parsed.key, refreshed);
    const nextView = refreshed.singleViews[parsed.tag];
    if (!nextView) {
      await interaction.followUp({
        ephemeral: true,
        content: "Skip sync applied, but clan view is unavailable now.",
      });
      return;
    }
    // The private prompt becomes the updated clan view. Only the interaction can
    // edit an ephemeral message.
    await interaction.editReply({
      content: null,
      embeds: [nextView.embed],
      components: buildFwaMatchCopyComponents(
        refreshed,
        refreshed.userId,
        parsed.key,
        "embed",
      ),
    });
    await interaction.followUp({
      ephemeral: true,
      content: `SKIP confirmed for sync #${result.target.syncNumber}. Clan logs updated.`,
    });
  } finally {
    await clearProcessing();
  }
}

export async function handleFwaMatchSkipSyncUndoButton(
  interaction: ButtonInteraction,
): Promise<void> {
  const parsed = parseMatchSkipSyncUndoCustomId(interaction.customId);
  if (!parsed) return;
  if (interaction.user.id !== parsed.userId) {
    await interaction.reply({
      ephemeral: true,
      content: "Only the command requester can use this button.",
    });
    return;
  }
  if (!interaction.guildId) {
    await interaction.reply({
      ephemeral: true,
      content: "This action can only be used in a server.",
    });
    return;
  }
  const payload = fwaMatchCopyPayloads.get(parsed.key);
  if (!payload) {
    await interaction.reply({
      ephemeral: true,
      content: "This match view expired. Please run /fwa match again.",
    });
    return;
  }
  const view = payload.singleViews[parsed.tag];
  if (!view?.undoSkipSyncAction) {
    await interaction.reply({
      ephemeral: true,
      content: "Undo is unavailable for this clan view.",
    });
    return;
  }
  if (!parsed.syncToken) {
    await interaction.reply({ ephemeral: true, content: STALE_SKIP_BUTTON_MESSAGE });
    return;
  }
  await interaction.deferUpdate();
  const clearProcessing = await showProcessingNotice(
    interaction,
    "⏳ Undoing SKIP sync...",
  );
  try {
    const result = await undoSkipSync({
      guildId: interaction.guildId,
      clanTag: parsed.tag,
      syncToken: parsed.syncToken,
    });
    if (result.status === "declined") {
      await interaction.followUp({
        ephemeral: true,
        content: `Undo not applied. ${describeSkipSyncDecline(result.reason)}`,
      });
      return;
    }
    const refreshed = await rebuildTrackedPayloadForTag(
      payload,
      interaction.guildId,
      parsed.tag,
      interaction.client,
    );
    if (!refreshed) {
      await interaction.followUp({
        ephemeral: true,
        content: "Undo applied, but this view could not be refreshed.",
      });
      return;
    }
    fwaMatchCopyPayloads.set(parsed.key, refreshed);
    const showMode = interaction.message.embeds.length > 0 ? "embed" : "copy";
    const nextView = refreshed.singleViews[parsed.tag];
    if (!nextView) {
      await interaction.followUp({
        ephemeral: true,
        content: "Undo applied, but clan view is unavailable now.",
      });
      return;
    }
    // The view may be ephemeral, which only the interaction can edit.
    await interaction.editReply({
      content:
        showMode === "copy" ? limitDiscordContent(nextView.copyText) : null,
      embeds: showMode === "embed" ? [nextView.embed] : [],
      components: buildFwaMatchCopyComponents(
        refreshed,
        refreshed.userId,
        parsed.key,
        showMode,
      ),
    });
  } finally {
    await clearProcessing();
  }
}

async function showWarMailPreview(
  interaction: ChatInputCommandInteraction | ButtonInteraction,
  guildId: string,
  userId: string,
  tag: string,
  sourceMatchPayloadKey?: string,
  revisionOverride?: MatchRevisionFields | null,
  previewKeyOverride?: string,
  sourcePreviewPayload?: FwaMailPreviewPayload | null,
): Promise<void> {
  const rendered = await createFwaMailConfirmRuntime(interaction.client).render(
    guildId,
    tag,
    {
      fetchReason: "pre_fwa_validation",
      revisionOverride: revisionOverride ?? null,
      targetedWarReconcileClient: interaction.client,
    },
  );
  const mailSendGate = rendered.mailRevisionDecision;
  const blockedSendReason = getFwaMailBlockedSendReason(
    mailSendGate.mailBlockedReason,
  );
  if (blockedSendReason) {
    logFwaMailBlockedSend({
      stage: "preview",
      reason: blockedSendReason,
      guildId,
      clanTag: tag,
      userId,
    });
  }
  if (
    shouldRedirectToFwaMatchForMailGateReason(mailSendGate.mailBlockedReason)
  ) {
    const handoff = await prepareMailGateResumeMatchPayloadForTag({
      guildId,
      userId,
      tag,
      sourceMatchPayloadKey,
      client: interaction.client,
    });
    if (!handoff) {
      const fallbackMessage = `:warning: ${INFERRED_MATCHTYPE_MAIL_BLOCK_REASON}`;
      if (interaction.isButton() && !interaction.deferred && !interaction.replied) {
        await interaction.update({
          content: fallbackMessage,
          embeds: [],
          components: [],
        });
      } else {
        await interaction.editReply({
          content: fallbackMessage,
          embeds: [],
          components: [],
        });
      }
      return;
    }
    const showMode =
      interaction.isButton() && interaction.message.embeds.length === 0
        ? "copy"
        : "embed";
    const response = buildFwaMatchViewRenderPayload({
      payload: handoff.payload,
      key: handoff.key,
      view: handoff.view,
      showMode,
    });
    if (interaction.isButton() && !interaction.deferred && !interaction.replied) {
      await interaction.update(response);
    } else {
      await interaction.editReply(response);
    }
    return;
  }

  const previewKey =
    previewKeyOverride ??
    `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const sourceShowMode =
    interaction.isButton() && interaction.message.embeds.length > 0
      ? "embed"
      : "copy";
  fwaMailPreviewPayloads.set(previewKey, {
    userId,
    guildId,
    tag,
    sourceMatchPayloadKey:
      sourcePreviewPayload?.sourceMatchPayloadKey ?? sourceMatchPayloadKey,
    sourceChannelId: sourcePreviewPayload?.sourceChannelId ??
      (interaction.isButton() && interaction.channelId
        ? interaction.channelId
        : undefined),
    sourceMessageId: sourcePreviewPayload?.sourceMessageId ??
      (interaction.isButton() ? interaction.message.id : undefined),
    sourceShowMode: sourcePreviewPayload?.sourceShowMode ??
      (interaction.isButton() ? sourceShowMode : undefined),
    revisionOverride: revisionOverride ?? null,
  });

  const channel = rendered.mailChannelId
    ? await interaction.client.channels
        .fetch(rendered.mailChannelId)
        .catch(() => null)
    : null;
  const channelAvailable = Boolean(channel && channel.isTextBased());
  const warnings = [
    ...new Set([
      ...rendered.unavailableReasons.map((reason) => `:warning: ${reason}`),
      rendered.mailChannelId && !channelAvailable
        ? ":warning: Configured mail channel is unavailable."
        : "",
      formatMailBlockedReason(mailSendGate.mailBlockedReason) ?? "",
    ]),
  ].filter((line) => line.length > 0);
  const enabled =
    rendered.unavailableReasons.length === 0 &&
    channelAvailable &&
    mailSendGate.mailBlockedReason === null;
  const previewSummary = enabled
    ? "Review mail preview and confirm send."
    : ["Cannot send yet.", ...warnings].join("\n");
  const previewMentionRoleId = normalizeDiscordRoleId(rendered.clanRoleId);
  const previewMailText = buildWarMailPostedContent(
    previewMentionRoleId,
    undefined,
    {
      pingRole: true,
      planText: rendered.planText,
      includeNextRefresh: !rendered.freezeRefresh,
    },
  );
  const content = limitDiscordContent(
    [previewSummary, "", "**Mail Text Preview**", previewMailText]
      .filter((part) => part.trim().length > 0)
      .join("\n"),
  );

  if (interaction.isButton() && !interaction.deferred && !interaction.replied) {
    await interaction.update({
      content,
      allowedMentions: { parse: [] },
      embeds: [rendered.embed],
      components: buildWarMailPreviewComponents({
        userId,
        key: previewKey,
        enabled,
        showBack: Boolean(sourceMatchPayloadKey),
        outcomeSelection: shouldOfferManualFwaOutcomeSelection({
          matchType: rendered.matchType,
          expectedOutcome: rendered.expectedOutcome,
          inferredMatchType: rendered.inferredMatchType,
        }),
      }),
    });
    return;
  }

  await interaction.editReply({
    content,
    allowedMentions: { parse: [] },
    embeds: [rendered.embed],
    components: buildWarMailPreviewComponents({
      userId,
      key: previewKey,
      enabled,
      showBack: Boolean(sourceMatchPayloadKey),
      outcomeSelection: shouldOfferManualFwaOutcomeSelection({
        matchType: rendered.matchType,
        expectedOutcome: rendered.expectedOutcome,
        inferredMatchType: rendered.inferredMatchType,
      }),
    }),
  });
}

export async function handleFwaMatchSendMailButton(
  interaction: ButtonInteraction,
): Promise<void> {
  const parsed = parseFwaMatchSendMailCustomId(interaction.customId);
  if (!parsed) return;
  if (interaction.user.id !== parsed.userId) {
    await interaction.reply({
      ephemeral: true,
      content: "Only the command requester can use this button.",
    });
    return;
  }
  if (!interaction.guildId) {
    await interaction.reply({
      ephemeral: true,
      content: "This action can only be used in a server.",
    });
    return;
  }
  await interaction.deferUpdate();
  const allowed = await canUseFwaMailSendFromButton(interaction);
  if (!allowed) {
    logFwaMailBlockedSend({
      stage: "match_send_entry",
      reason: "permissions",
      guildId: interaction.guildId,
      clanTag: parsed.tag,
      userId: interaction.user.id,
    });
    await interaction.followUp({
      ephemeral: true,
      content:
        "You do not have permission to send war mail. Default access is `/fwa leader-role` + Administrator.",
    });
    return;
  }
  const payload = fwaMatchCopyPayloads.get(parsed.key);
  if (!payload) {
    await interaction.followUp({
      ephemeral: true,
      content: "This match view expired. Please run /fwa match again.",
    });
    return;
  }
  const refreshedPayload = await rebuildTrackedPayloadForTag(
    payload,
    interaction.guildId ?? null,
    parsed.tag,
    interaction.client,
  );
  const activePayload = refreshedPayload ?? payload;
  if (refreshedPayload) {
    fwaMatchCopyPayloads.set(parsed.key, refreshedPayload);
  }
  const view = activePayload.singleViews[parsed.tag];
  if (!view) {
    await interaction.followUp({
      ephemeral: true,
      content:
        "This clan view is no longer available. Please run /fwa match again.",
    });
    return;
  }
  const revisionOverride = normalizeRevisionFields(
    view.appliedDraftRevision ?? null,
  );
  await showWarMailPreview(
    interaction,
    interaction.guildId,
    interaction.user.id,
    parsed.tag,
    parsed.key,
    revisionOverride,
  );
}

/** Purpose: apply an explicit WIN/LOSE draft from the mail preview without persisting points evidence. */
export async function handleFwaMailOutcomeSelectionButton(
  interaction: ButtonInteraction,
): Promise<void> {
  const parsed = parseFwaMailOutcomeSelectionCustomId(interaction.customId);
  if (!parsed) return;
  if (interaction.user.id !== parsed.userId) {
    await interaction.reply({
      ephemeral: true,
      content: "Only the command requester can use this button.",
    });
    return;
  }
  if (!interaction.guildId) {
    await interaction.reply({
      ephemeral: true,
      content: "This action can only be used in a server.",
    });
    return;
  }
  await interaction.deferUpdate();
  const allowed = await canUseFwaMailSendFromButton(interaction);
  if (!allowed) {
    logFwaMailBlockedSend({
      stage: "outcome_selection",
      reason: "permissions",
      guildId: interaction.guildId,
      clanTag: null,
      userId: interaction.user.id,
    });
    await interaction.followUp({
      ephemeral: true,
      content:
        "You do not have permission to confirm war-mail outcomes. Default access is `/fwa leader-role` + Administrator.",
    });
    return;
  }
  const payload = fwaMailPreviewPayloads.get(parsed.key);
  if (!payload) {
    await interaction.followUp({
      ephemeral: true,
      content: "This mail preview expired. Open /fwa match and use Send Mail again.",
    });
    return;
  }

  const runtime = createFwaMailConfirmRuntime(interaction.client);
  const rendered = await runtime.render(
    payload.guildId,
    normalizeTag(payload.tag),
    {
      fetchReason: "pre_fwa_validation",
      revisionOverride: payload.revisionOverride ?? null,
      targetedWarReconcileClient: interaction.client,
    },
  );
  const currentDecision = rendered.mailRevisionDecision;
  const draft = buildDraftFromOutcomeSelection({
    view: {
      confirmedRevisionBaseline: currentDecision.confirmedRevisionBaseline,
      liveRevisionFields: currentDecision.liveRevisionFields,
      effectiveRevisionFields: currentDecision.effectiveRevisionFields,
      appliedDraftRevision: null,
    },
    selectedOutcome: parsed.outcome,
  });
  if (!draft) {
    await interaction.followUp({
      ephemeral: true,
      content:
        "The active FWA outcome is no longer unresolved. Please refresh the mail preview.",
    });
    return;
  }
  await showWarMailPreview(
    interaction,
    payload.guildId,
    payload.userId,
    normalizeTag(payload.tag),
    payload.sourceMatchPayloadKey,
    draft,
    parsed.key,
    payload,
  );
}

export async function handleFwaMailGateResumeButton(
  interaction: ButtonInteraction,
): Promise<void> {
  const parsed = parseFwaMailGateResumeCustomId(interaction.customId);
  if (!parsed) return;
  if (interaction.user.id !== parsed.userId) {
    await interaction.reply({
      ephemeral: true,
      content: "Only the command requester can use this button.",
    });
    return;
  }
  const payload = fwaMatchCopyPayloads.get(parsed.key);
  if (!payload) {
    await interaction.reply({
      ephemeral: true,
      content: "This match view expired. Please run /fwa match again.",
    });
    return;
  }
  const tag = normalizeTag(parsed.tag);
  if (parsed.action === "cancel") {
    fwaMatchCopyPayloads.delete(parsed.key);
    await interaction.update({
      content: "Cancelled.",
      embeds: [],
      components: [],
    });
    return;
  }
  const refreshed = await rebuildTrackedPayloadForTag(
    payload,
    payload.guildId,
    tag,
    interaction.client,
  ).catch(() => null);
  const activePayload = refreshed ?? payload;
  const nextView = activePayload.singleViews[tag];
  if (!nextView) {
    await interaction.reply({
      ephemeral: true,
      content:
        "This clan view is no longer available. Please run /fwa match again.",
    });
    return;
  }
  const nextPayload: FwaMatchCopyPayload = {
    ...activePayload,
    currentScope: "single",
    currentTag: tag,
    mailGateResumeTag: null,
  };
  fwaMatchCopyPayloads.set(parsed.key, nextPayload);
  const showMode = interaction.message.embeds.length > 0 ? "embed" : "copy";
  await interaction.update(
    buildFwaMatchViewRenderPayload({
      payload: nextPayload,
      key: parsed.key,
      view: nextView,
      showMode,
    }),
  );
}

async function refreshSourceMatchMessageAfterMailSend(
  interaction: ButtonInteraction,
  previewPayload: FwaMailPreviewPayload,
): Promise<{
  refreshed: FwaMatchCopyPayload | null;
  showMode: "embed" | "copy";
  sourceUpdated: boolean;
}> {
  const sourceKey = previewPayload.sourceMatchPayloadKey;
  const showMode = previewPayload.sourceShowMode ?? "embed";
  if (!sourceKey || !previewPayload.guildId) {
    return { refreshed: null, showMode, sourceUpdated: false };
  }

  const existing = fwaMatchCopyPayloads.get(sourceKey);
  if (!existing) return { refreshed: null, showMode, sourceUpdated: false };
  const refreshed = await rebuildTrackedPayloadForTag(
    existing,
    previewPayload.guildId,
    normalizeTag(previewPayload.tag),
    interaction.client,
  ).catch(() => null);
  if (!refreshed) return { refreshed: null, showMode, sourceUpdated: false };
  fwaMatchCopyPayloads.set(sourceKey, refreshed);

  if (!previewPayload.sourceChannelId || !previewPayload.sourceMessageId) {
    return { refreshed, showMode, sourceUpdated: false };
  }
  const channel = await interaction.client.channels
    .fetch(previewPayload.sourceChannelId)
    .catch(() => null);
  if (!channel || !channel.isTextBased()) {
    return { refreshed, showMode, sourceUpdated: false };
  }
  const message = await (channel as any).messages
    .fetch(previewPayload.sourceMessageId)
    .catch(() => null);
  if (!message) return { refreshed, showMode, sourceUpdated: false };

  const currentView =
    refreshed.currentScope === "single" && refreshed.currentTag
      ? (refreshed.singleViews[refreshed.currentTag] ?? refreshed.allianceView)
      : refreshed.allianceView;
  await message.edit({
    content:
      showMode === "copy"
        ? limitDiscordContent(currentView.copyText)
        : undefined,
    embeds: showMode === "embed" ? [currentView.embed] : [],
    components: buildFwaMatchCopyComponents(
      refreshed,
      refreshed.userId,
      sourceKey,
      showMode,
    ),
  });
  return { refreshed, showMode, sourceUpdated: true };
}

async function restoreSourceMatchMessageFromMailPreview(
  interaction: ButtonInteraction,
  previewPayload: FwaMailPreviewPayload,
): Promise<boolean> {
  const sourceKey = previewPayload.sourceMatchPayloadKey;
  const showMode = previewPayload.sourceShowMode ?? "embed";
  if (!sourceKey || !previewPayload.guildId) return false;

  const existing = fwaMatchCopyPayloads.get(sourceKey);
  if (!existing) return false;
  const refreshed = await rebuildTrackedPayloadForTag(
    existing,
    previewPayload.guildId,
    normalizeTag(previewPayload.tag),
    interaction.client,
  ).catch(() => null);
  if (!refreshed) return false;
  refreshed.currentScope = "single";
  refreshed.currentTag = normalizeTag(previewPayload.tag);
  fwaMatchCopyPayloads.set(sourceKey, refreshed);

  const currentView =
    refreshed.singleViews[normalizeTag(previewPayload.tag)] ??
    refreshed.allianceView;
  await interaction.editReply({
    content:
      showMode === "copy"
        ? limitDiscordContent(currentView.copyText)
        : undefined,
    embeds: showMode === "embed" ? [currentView.embed] : [],
    components: buildFwaMatchCopyComponents(
      refreshed,
      refreshed.userId,
      sourceKey,
      showMode,
    ),
  });
  return true;
}

async function persistActiveWarMailLifecycle(
  input: ActiveWarMailLifecycleIdentity,
): Promise<void> {
  await warMailLifecycleService.markPosted({
    guildId: input.guildId,
    clanTag: input.clanTag,
    warId: input.warId,
    warStartTime: input.warStartTime,
    opponentTag: input.opponentTag,
    channelId: input.channelId,
    messageId: input.messageId,
    postedAt: input.postedAt,
  });
}

type CurrentWarConfirmedState = {
  warId: number;
  startTime: Date | null;
  opponentTag: string | null;
  matchType: "FWA" | "BL" | "MM" | null;
  inferredMatchType: boolean;
  outcome: "WIN" | "LOSE" | null;
};

/** Purpose: derive canonical current-war fields from final mail confirmation so rerenders keep explicit match confirmation. */
function buildCurrentWarConfirmedState(input: {
  warId: number | null | undefined;
  warStartMs: number | null | undefined;
  opponentTag: string | null | undefined;
  matchType: WarMailMatchType;
  expectedOutcome: WarMailExpectedOutcome;
}): CurrentWarConfirmedState | null {
  const warId =
    input.warId !== null &&
    input.warId !== undefined &&
    Number.isFinite(input.warId)
      ? Math.trunc(input.warId)
      : null;
  if (warId === null || warId <= 0) return null;

  const matchType =
    input.matchType === "FWA" ||
    input.matchType === "BL" ||
    input.matchType === "MM"
      ? input.matchType
      : null;
  const inferredMatchType = matchType ? false : true;
  const outcome =
    matchType === "FWA" &&
    (input.expectedOutcome === "WIN" || input.expectedOutcome === "LOSE")
      ? input.expectedOutcome
      : null;
  const opponentTag = normalizeTag(String(input.opponentTag ?? ""));
  return {
    warId,
    startTime:
      input.warStartMs !== null &&
      input.warStartMs !== undefined &&
      Number.isFinite(input.warStartMs)
        ? new Date(Math.trunc(input.warStartMs))
        : null,
    opponentTag: opponentTag ? `#${opponentTag}` : null,
    matchType,
    inferredMatchType,
    outcome,
  };
}

export const buildCurrentWarConfirmedStateForTest =
  buildCurrentWarConfirmedState;

async function handleFwaMailConfirmAction(
  interaction: ButtonInteraction,
  options: { pingRole: boolean },
): Promise<void> {
  const parsed = options.pingRole
    ? parseFwaMailConfirmCustomId(interaction.customId)
    : parseFwaMailConfirmNoPingCustomId(interaction.customId);
  if (!parsed) return;
  if (interaction.user.id !== parsed.userId) {
    await interaction.reply({
      ephemeral: true,
      content: "Only the command requester can use this button.",
    });
    return;
  }
  const allowed = await canUseFwaMailSendFromButton(interaction);
  if (!allowed) {
    logFwaMailBlockedSend({
      stage: "final_confirm",
      reason: "permissions",
      guildId: interaction.guildId,
      clanTag: null,
      userId: interaction.user.id,
    });
    await interaction.reply({
      ephemeral: true,
      content:
        "You do not have permission to send war mail. Default access is `/fwa leader-role` + Administrator.",
    });
    return;
  }
  const payload = fwaMailPreviewPayloads.get(parsed.key);
  if (!payload) {
    await interaction.reply({
      ephemeral: true,
      content:
        "This mail preview expired. Open /fwa match and use Send Mail again.",
    });
    return;
  }
  const normalizedGuildId = String(payload.guildId ?? "").trim();
  const normalizedClanTag = normalizeTag(payload.tag);
  if (!normalizedGuildId || !normalizedClanTag) {
    await interaction.reply({
      ephemeral: true,
      content:
        "Cannot send mail because the active war changed. Please run /fwa match again.",
    });
    return;
  }
  await interaction.deferUpdate();
  await interaction
    .editReply({
      content: "Sending war mail... please wait.",
      embeds: [],
      components: [],
    })
    .catch(() => undefined);
  const runtime = createFwaMailConfirmRuntime(interaction.client);
  const rendered = await runtime.render(normalizedGuildId, normalizedClanTag, {
    fetchReason: "pre_fwa_validation",
    revisionOverride: payload.revisionOverride ?? null,
    targetedWarReconcileClient: interaction.client,
  });
  if (!rendered.mailChannelId || rendered.unavailableReasons.length > 0) {
    await interaction.editReply({
      content: `Cannot send mail: ${rendered.unavailableReasons.join(" ") || "mail channel unavailable."}`,
      embeds: [],
      components: buildWarMailPreviewComponents({
        userId: parsed.userId,
        key: parsed.key,
        enabled: true,
      }),
    });
    return;
  }
  const channel = await interaction.client.channels
    .fetch(rendered.mailChannelId)
    .catch(() => null);
  if (!channel || !channel.isTextBased()) {
    await interaction.editReply({
      content: "Configured mail channel is unavailable.",
      embeds: [],
      components: buildWarMailPreviewComponents({
        userId: parsed.userId,
        key: parsed.key,
        enabled: true,
      }),
    });
    return;
  }
  if (
    rendered.warId === null ||
    rendered.warId === undefined ||
    !Number.isFinite(rendered.warId)
  ) {
    logFwaMailBlockedSend({
      stage: "final_confirm",
      reason: "war_identity",
      guildId: normalizedGuildId,
      clanTag: normalizedClanTag,
      userId: parsed.userId,
    });
    await interaction.editReply({
      content: "Cannot send mail: active war id is unresolved for this clan.",
      embeds: [],
      components: buildWarMailPreviewComponents({
        userId: parsed.userId,
        key: parsed.key,
        enabled: true,
      }),
    });
    return;
  }
  const mailSendGate = rendered.mailRevisionDecision;
  if (mailSendGate.mailBlockedReason) {
    const blockedSendReason = getFwaMailBlockedSendReason(
      mailSendGate.mailBlockedReason,
    );
    if (blockedSendReason) {
      logFwaMailBlockedSend({
        stage: "final_confirm",
        reason: blockedSendReason,
        guildId: normalizedGuildId,
        clanTag: normalizedClanTag,
        userId: parsed.userId,
      });
    }
    if (
      shouldRedirectToFwaMatchForMailGateReason(mailSendGate.mailBlockedReason)
    ) {
      const handoff = await prepareMailGateResumeMatchPayloadForTag({
        guildId: normalizedGuildId,
        userId: parsed.userId,
        tag: normalizedClanTag,
        sourceMatchPayloadKey: payload.sourceMatchPayloadKey,
        client: interaction.client,
      });
      if (!handoff) {
        await interaction.editReply({
          content: `Cannot send mail: ${formatMailBlockedReason(mailSendGate.mailBlockedReason) ?? mailSendGate.mailBlockedReason}`,
          embeds: [],
          components: [],
        });
      } else {
        const showMode =
          payload.sourceShowMode ??
          (interaction.message.embeds.length > 0 ? "embed" : "copy");
        await interaction.editReply(
          buildFwaMatchViewRenderPayload({
            payload: handoff.payload,
            key: handoff.key,
            view: handoff.view,
            showMode,
          }),
        );
      }
      fwaMailPreviewPayloads.delete(parsed.key);
      return;
    }
    await interaction.editReply({
      content: `Cannot send mail: ${
        formatMailBlockedReason(mailSendGate.mailBlockedReason) ??
        mailSendGate.mailBlockedReason
      }`,
      embeds: [],
      components: buildWarMailPreviewComponents({
        userId: parsed.userId,
        key: parsed.key,
        enabled: false,
        showBack: Boolean(payload.sourceMatchPayloadKey),
        outcomeSelection: shouldOfferManualFwaOutcomeSelection({
          matchType: rendered.matchType,
          expectedOutcome: rendered.expectedOutcome,
          inferredMatchType: rendered.inferredMatchType,
        }),
      }),
    });
    return;
  }
  const renderedWarIdNumber =
    rendered.warId !== null &&
    rendered.warId !== undefined &&
    Number.isFinite(rendered.warId)
      ? Math.trunc(rendered.warId)
      : null;
  const renderedWarStartTime =
    rendered.warStartMs !== null &&
    rendered.warStartMs !== undefined &&
    Number.isFinite(rendered.warStartMs)
      ? new Date(Math.trunc(rendered.warStartMs))
      : null;
  const exactCurrentWarIdentity = buildFwaMailConfirmExpectedIdentity({
    guildId: normalizedGuildId,
    clanTag: normalizedClanTag,
    warId: renderedWarIdNumber,
    startTime: renderedWarStartTime,
    opponentTag: rendered.opponentTag ?? null,
  });
  if (!exactCurrentWarIdentity) {
    logFwaMailBlockedSend({
      stage: "final_confirm",
      reason: "war_identity",
      guildId: normalizedGuildId,
      clanTag: normalizedClanTag,
      userId: parsed.userId,
    });
    logWarMailPreSendGuardOutcome({
      guildId: normalizedGuildId,
      clanTag: normalizedClanTag,
      warId: renderedWarIdNumber ?? -1,
      startTime: renderedWarStartTime ?? new Date(0),
      opponentTag: normalizeTag(rendered.opponentTag ?? ""),
      storedOpponentTagForm: describeStoredOpponentTagForm(
        rendered.opponentTag,
      ),
      result: "stale",
      reason: "identity_changed",
      initialUpdateCount: 0,
      interactionChannelId: interaction.channelId,
      interactionUserId: parsed.userId,
    });
    await interaction.editReply({
      content:
        "Cannot send mail because the active war changed. Please run /fwa match again.",
      embeds: [],
      components: [],
    });
    return;
  }
  const rereadCurrentWarRow = await rereadExactCurrentWarForFwaMailConfirm(
    exactCurrentWarIdentity,
  );
  if (!rereadCurrentWarRow) {
    logFwaMailBlockedSend({
      stage: "final_confirm",
      reason: "war_identity",
      guildId: exactCurrentWarIdentity.guildId,
      clanTag: exactCurrentWarIdentity.clanTag,
      userId: parsed.userId,
    });
    logWarMailPreSendGuardOutcome({
      guildId: exactCurrentWarIdentity.guildId,
      clanTag: exactCurrentWarIdentity.clanTag,
      warId: exactCurrentWarIdentity.warId,
      startTime: exactCurrentWarIdentity.startTime,
      opponentTag: exactCurrentWarIdentity.opponentTag,
      storedOpponentTagForm: "missing",
      result: "stale",
      reason: "row_missing",
      initialUpdateCount: 0,
      interactionChannelId: interaction.channelId,
      interactionUserId: parsed.userId,
    });
    await interaction.editReply({
      content:
        "Cannot send mail because the active war changed. Please run /fwa match again.",
      embeds: [],
      components: [],
    });
    return;
  }
  if (
    !(rereadCurrentWarRow.updatedAt instanceof Date) ||
    !Number.isFinite(rereadCurrentWarRow.updatedAt.getTime())
  ) {
    logFwaMailBlockedSend({
      stage: "final_confirm",
      reason: "war_identity",
      guildId: exactCurrentWarIdentity.guildId,
      clanTag: exactCurrentWarIdentity.clanTag,
      userId: parsed.userId,
    });
    logWarMailPreSendGuardOutcome({
      guildId: exactCurrentWarIdentity.guildId,
      clanTag: exactCurrentWarIdentity.clanTag,
      warId: exactCurrentWarIdentity.warId,
      startTime: exactCurrentWarIdentity.startTime,
      opponentTag: exactCurrentWarIdentity.opponentTag,
      storedOpponentTagForm: describeStoredOpponentTagForm(
        rereadCurrentWarRow.opponentTag,
      ),
      result: "stale",
      reason: "revision_changed",
      initialUpdateCount: 0,
      interactionChannelId: interaction.channelId,
      interactionUserId: parsed.userId,
    });
    await interaction.editReply({
      content:
        "Cannot send mail because the active war changed. Please run /fwa match again.",
      embeds: [],
      components: [],
    });
    return;
  }
  const sendKey = buildFwaMailSendClaimKey({
    guildId: exactCurrentWarIdentity.guildId,
    clanTag: exactCurrentWarIdentity.clanTag,
    warId: exactCurrentWarIdentity.warId,
    warStartTime: exactCurrentWarIdentity.startTime,
    opponentTag: exactCurrentWarIdentity.opponentTag,
    revision: rendered.mailRevisionDecision.effectiveRevisionFields,
  });
  if (!sendKey) {
    logFwaMailBlockedSend({
      stage: "final_confirm",
      reason: "war_identity",
      guildId: exactCurrentWarIdentity.guildId,
      clanTag: exactCurrentWarIdentity.clanTag,
      userId: parsed.userId,
    });
    logWarMailPreSendGuardOutcome({
      guildId: exactCurrentWarIdentity.guildId,
      clanTag: exactCurrentWarIdentity.clanTag,
      warId: exactCurrentWarIdentity.warId,
      startTime: exactCurrentWarIdentity.startTime,
      opponentTag: exactCurrentWarIdentity.opponentTag,
      storedOpponentTagForm: describeStoredOpponentTagForm(
        rereadCurrentWarRow.opponentTag,
      ),
      result: "stale",
      reason: "revision_changed",
      initialUpdateCount: 0,
      interactionChannelId: interaction.channelId,
      interactionUserId: parsed.userId,
    });
    await interaction.editReply({
      content:
        "Cannot send mail because the active war changed. Please run /fwa match again.",
      embeds: [],
      components: [],
    });
    return;
  }
  const claimToken = randomUUID();
  let sendClaimResult: WarMailLifecycleSendClaimAcquireResult;
  try {
    sendClaimResult = await warMailLifecycleService.acquireSendClaim({
      guildId: exactCurrentWarIdentity.guildId,
      clanTag: exactCurrentWarIdentity.clanTag,
      warId: exactCurrentWarIdentity.warId,
      warStartTime: exactCurrentWarIdentity.startTime,
      opponentTag: exactCurrentWarIdentity.opponentTag,
      sendKey,
      claimToken,
      claimedAt: new Date(),
    });
  } catch (error) {
    logWarMailSendClaimAcquireFailed({
      guildId: exactCurrentWarIdentity.guildId,
      clanTag: exactCurrentWarIdentity.clanTag,
      warId: exactCurrentWarIdentity.warId,
      startTime: exactCurrentWarIdentity.startTime,
      opponentTag: exactCurrentWarIdentity.opponentTag,
      error,
    });
    await interaction.editReply({
      content: "Failed to reserve war mail send. Please try again.",
      embeds: [],
      components: [],
    });
    return;
  }
  if (sendClaimResult.result === "already_in_flight") {
    logFwaMailBlockedSend({
      stage: "final_confirm",
      reason: "duplicate_mail",
      guildId: exactCurrentWarIdentity.guildId,
      clanTag: exactCurrentWarIdentity.clanTag,
      userId: parsed.userId,
    });
    console.warn(
      `[fwa-mail] event=send_claim_blocked guild=${exactCurrentWarIdentity.guildId} clan=#${exactCurrentWarIdentity.clanTag} war_id=${exactCurrentWarIdentity.warId} war_start=${exactCurrentWarIdentity.startTime.toISOString()} opponent=#${exactCurrentWarIdentity.opponentTag} interaction_channel_id=${interaction.channelId} interaction_user_id=${parsed.userId} result=blocked reason=in_flight`,
    );
    await interaction.editReply({
      content: "War mail is already being sent for this war.",
      embeds: [],
      components: [],
    });
    return;
  }
  if (sendClaimResult.result === "already_completed") {
    logFwaMailBlockedSend({
      stage: "final_confirm",
      reason: "duplicate_mail",
      guildId: exactCurrentWarIdentity.guildId,
      clanTag: exactCurrentWarIdentity.clanTag,
      userId: parsed.userId,
    });
    console.warn(
      `[fwa-mail] event=send_claim_blocked guild=${exactCurrentWarIdentity.guildId} clan=#${exactCurrentWarIdentity.clanTag} war_id=${exactCurrentWarIdentity.warId} war_start=${exactCurrentWarIdentity.startTime.toISOString()} opponent=#${exactCurrentWarIdentity.opponentTag} interaction_channel_id=${interaction.channelId} interaction_user_id=${parsed.userId} result=blocked reason=already_completed`,
    );
    await interaction.editReply({
      content: "This war mail revision has already been posted.",
      embeds: [],
      components: [],
    });
    return;
  }
  if (sendClaimResult.result === "invalid_identity") {
    logFwaMailBlockedSend({
      stage: "final_confirm",
      reason: "war_identity",
      guildId: exactCurrentWarIdentity.guildId,
      clanTag: exactCurrentWarIdentity.clanTag,
      userId: parsed.userId,
    });
    console.warn(
      `[fwa-mail] event=send_claim_blocked guild=${exactCurrentWarIdentity.guildId} clan=#${exactCurrentWarIdentity.clanTag} war_id=${exactCurrentWarIdentity.warId} war_start=${exactCurrentWarIdentity.startTime.toISOString()} opponent=#${exactCurrentWarIdentity.opponentTag} interaction_channel_id=${interaction.channelId} interaction_user_id=${parsed.userId} result=failed reason=invalid_identity`,
    );
    await interaction.editReply({
      content:
        "Cannot send mail because the active war changed. Please run /fwa match again.",
      embeds: [],
      components: [],
    });
    return;
  }
  const guardIdentity = {
    ...exactCurrentWarIdentity,
    updatedAt: rereadCurrentWarRow.updatedAt,
    storedOpponentTag: String(rereadCurrentWarRow.opponentTag ?? ""),
  } satisfies FwaMailConfirmGuardIdentity;
  const confirmedCurrentWarState = buildCurrentWarConfirmedState({
    warId: renderedWarIdNumber,
    warStartMs: rendered.warStartMs ?? null,
    opponentTag: rendered.opponentTag ?? null,
    matchType: rendered.matchType,
    expectedOutcome: rendered.expectedOutcome,
  });
  const postKey = buildWarMailPollKey(
    normalizedGuildId,
    normalizedClanTag,
    renderedWarIdNumber,
    rendered.warStartMs,
  );
  const respondToPreSendGuardDbError = async (params: {
    releaseReason: string;
    storedOpponentTagForm: "bare" | "canonical" | "missing";
    initialUpdateCount: number;
    retryUpdateCount?: number | null;
    error: unknown;
  }): Promise<void> => {
    logWarMailPreSendGuardOutcome({
      guildId: exactCurrentWarIdentity.guildId,
      clanTag: exactCurrentWarIdentity.clanTag,
      warId: exactCurrentWarIdentity.warId,
      startTime: exactCurrentWarIdentity.startTime,
      opponentTag: exactCurrentWarIdentity.opponentTag,
      storedOpponentTagForm: params.storedOpponentTagForm,
      result: "failed",
      reason: "db_error",
      initialUpdateCount: params.initialUpdateCount,
      retryUpdateCount: params.retryUpdateCount ?? null,
      interactionChannelId: interaction.channelId,
      interactionUserId: parsed.userId,
      error: params.error,
    });
    const releaseSucceeded = await releaseFwaMailSendClaimForConfirm({
      guildId: exactCurrentWarIdentity.guildId,
      clanTag: exactCurrentWarIdentity.clanTag,
      warId: exactCurrentWarIdentity.warId,
      startTime: exactCurrentWarIdentity.startTime,
      opponentTag: exactCurrentWarIdentity.opponentTag,
      sendKey,
      claimToken,
      reason: params.releaseReason,
      channelId: channel.id,
    });
    await interaction.editReply({
      content: releaseSucceeded
        ? "Could not verify the active war due to a temporary database error. Please try Send Mail again."
        : "Could not verify the active war, and the send lock could not be released. Please contact an administrator.",
      embeds: [],
      components: [],
    });
  };
  let updatedCount = 0;
  try {
    updatedCount = await updateExactCurrentWarAfterFwaMailConfirm({
      identity: guardIdentity,
      channelId: channel.id,
      currentWarState: confirmedCurrentWarState,
    });
  } catch (error) {
    await respondToPreSendGuardDbError({
      releaseReason: "currentWar_update_failed",
      storedOpponentTagForm: describeStoredOpponentTagForm(
        guardIdentity.storedOpponentTag,
      ),
      initialUpdateCount: 0,
      error,
    });
    return;
  }
  if (updatedCount !== 1) {
    let rereadCurrentWarAfterGuard: WarMailCurrentWarRenderRow | null;
    try {
      rereadCurrentWarAfterGuard = await loadWarMailCurrentWarRenderRow({
        guildId: normalizedGuildId,
        normalizedTag: normalizedClanTag,
      });
    } catch (error) {
      await respondToPreSendGuardDbError({
        releaseReason: "currentWar_update_no_rows",
        storedOpponentTagForm: describeStoredOpponentTagForm(
          guardIdentity.storedOpponentTag,
        ),
        initialUpdateCount: updatedCount,
        error,
      });
      return;
    }
    const retryDecision = classifyFwaMailPreSendGuardRetryDecision({
      expectedIdentity: guardIdentity,
      storedOpponentTag: guardIdentity.storedOpponentTag,
      rereadRow: rereadCurrentWarAfterGuard,
    });
    if (!retryDecision.retryable || !retryDecision.retryIdentity) {
      logWarMailPreSendGuardOutcome({
        guildId: exactCurrentWarIdentity.guildId,
        clanTag: exactCurrentWarIdentity.clanTag,
        warId: exactCurrentWarIdentity.warId,
        startTime: exactCurrentWarIdentity.startTime,
        opponentTag: exactCurrentWarIdentity.opponentTag,
        storedOpponentTagForm: retryDecision.storedOpponentTagForm,
        result: "stale",
        reason: retryDecision.reason,
        initialUpdateCount: updatedCount,
        interactionChannelId: interaction.channelId,
        interactionUserId: parsed.userId,
      });
      const releaseSucceeded = await releaseFwaMailSendClaimForConfirm({
        guildId: exactCurrentWarIdentity.guildId,
        clanTag: exactCurrentWarIdentity.clanTag,
        warId: exactCurrentWarIdentity.warId,
        startTime: exactCurrentWarIdentity.startTime,
        opponentTag: exactCurrentWarIdentity.opponentTag,
        sendKey,
        claimToken,
        reason: "currentWar_update_no_rows",
        channelId: channel.id,
      });
      await interaction.editReply({
        content: releaseSucceeded
          ? "Cannot send mail because the active war changed. Please run /fwa match again."
          : "The active war changed, but the previous send lock could not be released. Please contact an administrator.",
        embeds: [],
        components: [],
      });
      return;
    }
    let retryUpdatedCount = 0;
    try {
      retryUpdatedCount = await updateExactCurrentWarAfterFwaMailConfirm({
        identity: retryDecision.retryIdentity,
        channelId: channel.id,
        currentWarState: confirmedCurrentWarState,
      });
    } catch (error) {
      await respondToPreSendGuardDbError({
        releaseReason: "currentWar_update_no_rows",
        storedOpponentTagForm: retryDecision.storedOpponentTagForm,
        initialUpdateCount: updatedCount,
        retryUpdateCount: retryUpdatedCount,
        error,
      });
      return;
    }
    if (retryUpdatedCount !== 1) {
      logWarMailPreSendGuardOutcome({
        guildId: exactCurrentWarIdentity.guildId,
        clanTag: exactCurrentWarIdentity.clanTag,
        warId: exactCurrentWarIdentity.warId,
        startTime: exactCurrentWarIdentity.startTime,
        opponentTag: exactCurrentWarIdentity.opponentTag,
        storedOpponentTagForm: retryDecision.storedOpponentTagForm,
        result: "conflict",
        reason: retryDecision.reason,
        initialUpdateCount: updatedCount,
        retryUpdateCount: retryUpdatedCount,
        interactionChannelId: interaction.channelId,
        interactionUserId: parsed.userId,
      });
      const releaseSucceeded = await releaseFwaMailSendClaimForConfirm({
        guildId: exactCurrentWarIdentity.guildId,
        clanTag: exactCurrentWarIdentity.clanTag,
        warId: exactCurrentWarIdentity.warId,
        startTime: exactCurrentWarIdentity.startTime,
        opponentTag: exactCurrentWarIdentity.opponentTag,
        sendKey,
        claimToken,
        reason: "currentWar_update_no_rows",
        channelId: channel.id,
      });
      await interaction.editReply({
        content: releaseSucceeded
          ? "War data refreshed while mail was being sent. Please try Send Mail again."
          : "War data refreshed, but the send lock could not be released. Please contact an administrator.",
        embeds: [],
        components: [],
      });
      return;
    }
    logWarMailPreSendGuardOutcome({
      guildId: exactCurrentWarIdentity.guildId,
      clanTag: exactCurrentWarIdentity.clanTag,
      warId: exactCurrentWarIdentity.warId,
      startTime: exactCurrentWarIdentity.startTime,
      opponentTag: exactCurrentWarIdentity.opponentTag,
      storedOpponentTagForm: retryDecision.storedOpponentTagForm,
      result: "retry_owned",
      reason: retryDecision.reason,
      initialUpdateCount: updatedCount,
      retryUpdateCount: retryUpdatedCount,
      interactionChannelId: interaction.channelId,
      interactionUserId: parsed.userId,
    });
  } else {
    logWarMailPreSendGuardOutcome({
      guildId: exactCurrentWarIdentity.guildId,
      clanTag: exactCurrentWarIdentity.clanTag,
      warId: exactCurrentWarIdentity.warId,
      startTime: exactCurrentWarIdentity.startTime,
      opponentTag: exactCurrentWarIdentity.opponentTag,
      storedOpponentTagForm: describeStoredOpponentTagForm(
        guardIdentity.storedOpponentTag,
      ),
      result: "owned",
      reason: "exact_identity",
      initialUpdateCount: updatedCount,
      interactionChannelId: interaction.channelId,
      interactionUserId: parsed.userId,
    });
  }
  const renderedWarIdText =
    renderedWarIdNumber !== null ? String(renderedWarIdNumber) : null;
  const checkpointWarStartTime =
    rendered.warStartMs !== null &&
    rendered.warStartMs !== undefined &&
    Number.isFinite(rendered.warStartMs)
      ? new Date(Math.trunc(rendered.warStartMs))
      : null;
  let checkpointSyncRow: Awaited<
    ReturnType<typeof pointsSyncService.getCurrentSyncForClan>
  > | null = null;
  try {
    checkpointSyncRow = await pointsSyncService.getCurrentSyncForClan({
      guildId: normalizedGuildId,
      clanTag: normalizedClanTag,
      warId: renderedWarIdText,
      warStartTime: checkpointWarStartTime,
    });
  } catch {
    checkpointSyncRow = null;
  }
  const previousRevision = resolvePostedRevisionFromSyncRow(
    checkpointSyncRow
      ? {
          lastKnownMatchType: checkpointSyncRow.lastKnownMatchType ?? null,
          lastKnownOutcome: checkpointSyncRow.lastKnownOutcome ?? null,
          isFwa: checkpointSyncRow.isFwa ?? null,
        }
      : null,
  );
  let previousPostedSnapshot: FwaMailConfirmPreviousPostedSnapshot | null =
    null;
  if (exactCurrentWarIdentity.warId !== null) {
    try {
      const row = await warMailLifecycleService.getLifecycleForWar({
        guildId: normalizedGuildId,
        clanTag: normalizedClanTag,
        warId: exactCurrentWarIdentity.warId,
        warStartTime: exactCurrentWarIdentity.startTime,
        opponentTag: exactCurrentWarIdentity.opponentTag,
      });
      previousPostedSnapshot =
        row && row.status === "POSTED" && row.channelId && row.messageId
          ? {
              channelId: row.channelId,
              messageId: row.messageId,
              matchType: previousRevision?.matchType ?? "UNKNOWN",
              expectedOutcome: previousRevision?.expectedOutcome ?? null,
            }
          : null;
    } catch {
      previousPostedSnapshot = null;
    }
  }
  const sendPayload = buildWarMailSendPayload(rendered.clanRoleId, undefined, {
    pingRole: options.pingRole,
    planText: rendered.planText,
    includeNextRefresh: !rendered.freezeRefresh,
  });
  let sent;
  try {
    sent = await (channel as any).send({
      content: sendPayload.content,
      allowedMentions: sendPayload.allowedMentions,
      embeds: [rendered.embed],
      components: rendered.freezeRefresh
        ? []
        : buildWarMailPostedComponents(postKey),
    });
  } catch (error) {
    logWarMailDiscordSendFailed({
      guildId: exactCurrentWarIdentity.guildId,
      clanTag: exactCurrentWarIdentity.clanTag,
      warId: exactCurrentWarIdentity.warId,
      startTime: exactCurrentWarIdentity.startTime,
      opponentTag: exactCurrentWarIdentity.opponentTag,
      channelId: channel.id,
      interactionChannelId: interaction.channelId,
      interactionUserId: parsed.userId,
      error,
    });
    const releaseSucceeded = await releaseFwaMailSendClaimForConfirm({
      guildId: exactCurrentWarIdentity.guildId,
      clanTag: exactCurrentWarIdentity.clanTag,
      warId: exactCurrentWarIdentity.warId,
      startTime: exactCurrentWarIdentity.startTime,
      opponentTag: exactCurrentWarIdentity.opponentTag,
      sendKey,
      claimToken,
      reason: "discord_send_failed",
      channelId: channel.id,
    });
    await interaction.editReply(
      releaseSucceeded
        ? {
            content: "Failed to send war mail.",
            embeds: [],
            components: buildWarMailPreviewComponents({
              userId: parsed.userId,
              key: parsed.key,
              enabled: true,
              showBack: Boolean(payload.sourceMatchPayloadKey),
            }),
          }
        : {
            content:
              "Failed to send war mail, and the send lock could not be released. Please contact an administrator.",
            embeds: [],
            components: [],
          },
    );
    return;
  }
  const nowMs = Date.now();
  let claimFinalized = false;
  try {
    claimFinalized = await warMailLifecycleService.finalizeSendClaim({
      guildId: exactCurrentWarIdentity.guildId,
      clanTag: exactCurrentWarIdentity.clanTag,
      warId: exactCurrentWarIdentity.warId,
      warStartTime: exactCurrentWarIdentity.startTime,
      opponentTag: exactCurrentWarIdentity.opponentTag,
      sendKey,
      claimToken,
      channelId: channel.id,
      messageId: sent.id,
      postedAt: new Date(nowMs),
    });
  } catch (error) {
    logWarMailSendClaimFinalizeFailedAfterSend({
      guildId: exactCurrentWarIdentity.guildId,
      clanTag: exactCurrentWarIdentity.clanTag,
      warId: exactCurrentWarIdentity.warId,
      startTime: exactCurrentWarIdentity.startTime,
      opponentTag: exactCurrentWarIdentity.opponentTag,
      channelId: channel.id,
      messageId: sent.id,
      interactionChannelId: interaction.channelId,
      interactionUserId: parsed.userId,
      reason: "finalize_error",
      error,
    });
    await interaction.editReply({
      content:
        "War mail was posted, but tracking could not be finalized. Please contact an administrator.",
      embeds: [],
      components: [],
    });
    return;
  }
  if (!claimFinalized) {
    logWarMailSendClaimFinalizeFailedAfterSend({
      guildId: exactCurrentWarIdentity.guildId,
      clanTag: exactCurrentWarIdentity.clanTag,
      warId: exactCurrentWarIdentity.warId,
      startTime: exactCurrentWarIdentity.startTime,
      opponentTag: exactCurrentWarIdentity.opponentTag,
      channelId: channel.id,
      messageId: sent.id,
      interactionChannelId: interaction.channelId,
      interactionUserId: parsed.userId,
      reason: "stale_claim",
    });
    await interaction.editReply({
      content:
        "War mail was posted, but tracking could not be finalized. Please contact an administrator.",
      embeds: [],
      components: [],
    });
    return;
  }
  let revisedPrevious = false;
  if (previousPostedSnapshot && previousPostedSnapshot.messageId !== sent.id) {
    revisedPrevious = await annotatePreviousWarMailRevision({
      client: interaction.client,
      previous: {
        channelId: previousPostedSnapshot.channelId,
        messageId: previousPostedSnapshot.messageId,
        matchType: previousPostedSnapshot.matchType,
        expectedOutcome: previousPostedSnapshot.expectedOutcome,
      },
      nextMatchType: rendered.matchType,
      nextExpectedOutcome: rendered.expectedOutcome,
      changedAtMs: nowMs,
    }).catch(() => false);
  }
  if (!rendered.freezeRefresh) {
    startWarMailPolling(interaction.client, postKey);
  }
  logWarMailPosted({
    guildId: normalizedGuildId,
    clanTag: normalizedClanTag,
    warId: exactCurrentWarIdentity.warId,
    startTime: exactCurrentWarIdentity.startTime,
    opponentTag: exactCurrentWarIdentity.opponentTag,
    channelId: channel.id,
    messageId: sent.id,
    interactionChannelId: interaction.channelId,
    interactionUserId: parsed.userId,
    pingRole: options.pingRole,
  });
  await fwaAccountabilityNotificationService
    .notifyMailPosted({
      client: interaction.client,
      guildId: normalizedGuildId,
      clanTag: normalizedClanTag,
      actorUserId: parsed.userId,
      publicationIdentity: sendKey,
      resent: Boolean(previousPostedSnapshot),
      warId: exactCurrentWarIdentity.warId,
      warStartTime: exactCurrentWarIdentity.startTime,
      opponentTag: exactCurrentWarIdentity.opponentTag,
      mailChannelId: channel.id,
      mailMessageId: sent.id,
    })
    .catch((error) => {
      console.error(
        `[fwa-accountability] mail notification failed guild=${normalizedGuildId} clan=${normalizedClanTag} message=${sent.id} error=${formatError(error)}`,
      );
    });
  await repWorkActivityService.recordMailSent({
    guildId: normalizedGuildId,
    discordUserId: parsed.userId,
    clanTag: `#${normalizedClanTag}`,
    sourceMessageId: sent.id,
    sourceTrackedMessageId: payload.sourceMessageId ?? null,
    warId: renderedWarIdText,
    warStartTime: renderedWarStartTime,
    opponentTag: rendered.opponentTag ?? null,
    eventAt: new Date(nowMs),
    metadata: {
      source: "fwa_match_mail_send",
      mailChannelId: channel.id,
      mailMessageId: sent.id,
      sourceMatchPayloadKey: payload.sourceMatchPayloadKey ?? null,
      sourceMatchMessageId: payload.sourceMessageId ?? null,
      pingRole: options.pingRole,
    },
  });
  await pointsSyncService
    .markConfirmedByClanMail({
      guildId: normalizedGuildId,
      clanTag: normalizedClanTag,
      warId: renderedWarIdText,
      warStartTime: checkpointWarStartTime,
      matchType: rendered.matchType,
      outcome: rendered.expectedOutcome,
      syncNum: checkpointSyncRow?.syncNum ?? null,
      points: checkpointSyncRow?.clanPoints ?? null,
    })
    .catch(() => undefined);
  const existingMailConfig = await getCurrentWarMailConfig(
    normalizedGuildId,
    normalizedClanTag,
  );
  const nextMailConfig: MatchMailConfig = {
    ...existingMailConfig,
    lastPostedMessageId: sent.id,
    lastPostedChannelId: channel.id,
    lastPostedAtUnix: Math.floor(nowMs / 1000),
    lastWarStartMs:
      rendered.warStartMs !== null &&
      rendered.warStartMs !== undefined &&
      Number.isFinite(rendered.warStartMs)
        ? Math.trunc(rendered.warStartMs)
        : null,
    lastWarId: renderedWarIdText,
    lastOpponentTag: normalizeTag(String(rendered.opponentTag ?? "")) || null,
    lastMatchType: rendered.matchType,
    lastExpectedOutcome:
      rendered.matchType === "FWA"
        ? rendered.expectedOutcome === "WIN" ||
          rendered.expectedOutcome === "LOSE" ||
          rendered.expectedOutcome === "UNKNOWN"
          ? rendered.expectedOutcome
          : "UNKNOWN"
        : null,
  };
  await saveCurrentWarMailConfig({
    guildId: normalizedGuildId,
    tag: normalizedClanTag,
    channelId: channel.id,
    mailConfig: nextMailConfig,
  });
  await runtime
    .refreshCurrentNotifyPost(normalizedGuildId, normalizedClanTag)
    .catch((err) => {
      console.error(
        `[fwa-mail] notify refresh after mail send failed guild=${normalizedGuildId} clan=#${normalizedClanTag} error=${formatError(err)}`,
      );
    });
  if (payload.sourceMatchPayloadKey) {
    const sourcePayload = fwaMatchCopyPayloads.get(
      payload.sourceMatchPayloadKey,
    );
    if (sourcePayload) {
      const nextDraftByTag = { ...sourcePayload.revisionDraftByTag };
      delete nextDraftByTag[normalizedClanTag];
      fwaMatchCopyPayloads.set(payload.sourceMatchPayloadKey, {
        ...sourcePayload,
        revisionDraftByTag: nextDraftByTag,
      });
    }
  }
  fwaMailPreviewPayloads.delete(parsed.key);
  const refreshedSource = await refreshSourceMatchMessageAfterMailSend(
    interaction,
    payload,
  ).catch(() => ({
    refreshed: null,
    showMode: "embed" as const,
    sourceUpdated: false,
  }));
  if (payload.sourceMatchPayloadKey) {
    const sourcePayload =
      refreshedSource.refreshed ??
      fwaMatchCopyPayloads.get(payload.sourceMatchPayloadKey) ??
      null;
    if (sourcePayload) {
      const showMode = refreshedSource.showMode ?? "embed";
      const currentView =
        sourcePayload.currentScope === "single" && sourcePayload.currentTag
          ? (sourcePayload.singleViews[sourcePayload.currentTag] ??
            sourcePayload.allianceView)
          : sourcePayload.allianceView;
      const deliveryText = options.pingRole
        ? "War mail sent"
        : "War mail sent without ping";
      await interaction.editReply({
        content:
          showMode === "copy"
            ? limitDiscordContent(currentView.copyText)
            : revisedPrevious
              ? `${deliveryText} to <#${channel.id}>. Previous mail was updated with a revision log.`
              : `${deliveryText} to <#${channel.id}>.`,
        embeds: showMode === "embed" ? [currentView.embed] : [],
        components: buildFwaMatchCopyComponents(
          sourcePayload,
          sourcePayload.userId,
          payload.sourceMatchPayloadKey,
          showMode,
        ),
      });
      return;
    }
  }

  await interaction.deleteReply().catch(() => undefined);
  const deliveryText = options.pingRole
    ? "War mail sent"
    : "War mail sent without ping";
  await interaction.followUp({
    ephemeral: true,
    content: revisedPrevious
      ? `${deliveryText} to <#${channel.id}>. Previous mail was updated with a revision log.`
      : `${deliveryText} to <#${channel.id}>.`,
  });
  if (
    !refreshedSource.sourceUpdated &&
    refreshedSource.refreshed &&
    payload.sourceMatchPayloadKey
  ) {
    const currentView =
      refreshedSource.refreshed.currentScope === "single" &&
      refreshedSource.refreshed.currentTag
        ? (refreshedSource.refreshed.singleViews[
            refreshedSource.refreshed.currentTag
          ] ?? refreshedSource.refreshed.allianceView)
        : refreshedSource.refreshed.allianceView;
    await interaction.followUp({
      ephemeral: true,
      content:
        refreshedSource.showMode === "copy"
          ? limitDiscordContent(currentView.copyText)
          : "Updated match view:",
      embeds: refreshedSource.showMode === "embed" ? [currentView.embed] : [],
      components: buildFwaMatchCopyComponents(
        refreshedSource.refreshed,
        refreshedSource.refreshed.userId,
        payload.sourceMatchPayloadKey,
        refreshedSource.showMode,
      ),
    });
  }
}

export async function handleFwaMailConfirmButton(
  interaction: ButtonInteraction,
): Promise<void> {
  await handleFwaMailConfirmAction(interaction, { pingRole: true });
}

export async function handleFwaMailConfirmNoPingButton(
  interaction: ButtonInteraction,
): Promise<void> {
  await handleFwaMailConfirmAction(interaction, { pingRole: false });
}

export async function handleFwaMailBackButton(
  interaction: ButtonInteraction,
): Promise<void> {
  const parsed = parseFwaMailBackCustomId(interaction.customId);
  if (!parsed) return;
  if (interaction.user.id !== parsed.userId) {
    await interaction.reply({
      ephemeral: true,
      content: "Only the command requester can use this button.",
    });
    return;
  }
  const payload = fwaMailPreviewPayloads.get(parsed.key);
  if (!payload) {
    await interaction.reply({
      ephemeral: true,
      content: "This mail preview expired. Please run /fwa match again.",
    });
    return;
  }
  await interaction.deferUpdate();
  const restored = await restoreSourceMatchMessageFromMailPreview(
    interaction,
    payload,
  ).catch(() => false);
  if (!restored) {
    await interaction
      .followUp({
        ephemeral: true,
        content:
          "Could not restore the match view. Please run /fwa match again.",
      })
      .catch(() => undefined);
    return;
  }
  fwaMailPreviewPayloads.delete(parsed.key);
}

export async function handleFwaMailRefreshButton(
  interaction: ButtonInteraction,
): Promise<void> {
  const parsed = parseFwaMailRefreshCustomId(interaction.customId);
  if (!parsed) return;
  const refreshedByKey = await refreshWarMailPost(
    interaction.client,
    parsed.key,
  ).catch(() => "missing" as const);
  if (refreshedByKey !== "missing") {
    await interaction.reply({
      ephemeral: true,
      content:
        refreshedByKey === "frozen"
          ? "War mail frozen for the ended war."
          : refreshedByKey === "skipped"
            ? "War mail refresh skipped until the render is authoritative."
            : "War mail refreshed.",
    });
    return;
  }
  const guildId = interaction.guildId ?? "";
  const fallbackTag = extractWarMailTagFromMessage(interaction.message);
  const fallbackWarId = extractWarMailIdFromMessage(interaction.message);
  const fallbackOpponentTag = extractWarMailOpponentTagFromMessage(
    interaction.message,
  );
  const fallbackWarStartMs =
    guildId && fallbackTag && fallbackWarId
      ? await resolveExpectedWarStartMsForRefresh({
          guildId,
          tag: fallbackTag,
          warId: Number(fallbackWarId),
        }).catch(() => null)
      : null;
  const fallbackTarget =
    guildId && fallbackTag
      ? {
          tag: fallbackTag,
          warId: fallbackWarId,
          channelId: interaction.channelId,
          messageId: interaction.message.id,
        }
      : guildId
        ? await findWarMailTargetFromLifecycle({
            guildId,
            channelId: interaction.channelId,
            messageId: interaction.message.id,
            warId: fallbackWarId,
            warStartMs: fallbackWarStartMs,
            opponentTag: fallbackOpponentTag,
          })
        : null;
  if (!guildId || !fallbackTarget) {
    await interaction.reply({
      ephemeral: true,
      content: "This mail post can no longer be refreshed.",
    });
    return;
  }
  const refreshed = await refreshWarMailPostByResolvedTarget({
    client: interaction.client,
    guildId,
    tag: fallbackTarget.tag,
    channelId: fallbackTarget.channelId,
    messageId: fallbackTarget.messageId,
    expectedWarId: fallbackTarget.warId ?? null,
    expectedWarStartMs: fallbackWarStartMs,
    expectedOpponentTag: fallbackOpponentTag,
    fetchReason: "mail_refresh",
    routine: true,
    lifecycleStatus: "POSTED",
  }).catch(() => "missing" as const);
  await interaction.reply({
    ephemeral: true,
    content:
      refreshed === "missing"
        ? "This mail post can no longer be refreshed."
        : refreshed === "frozen"
          ? "War mail frozen for the ended war."
          : refreshed === "skipped"
            ? "War mail refresh skipped until the render is authoritative."
            : "War mail refreshed.",
  });
}

async function refreshWarMailPostByResolvedTarget(params: {
  client: Client;
  guildId: string;
  tag: string;
  channelId: string;
  messageId: string;
  key?: string;
  expectedWarId?: string | null;
  expectedWarStartMs?: number | null;
  expectedOpponentTag?: string | null;
  fetchReason?: PointsApiFetchReason;
  routine?: boolean;
  lifecycleStatus?: "POSTED" | "NOT_POSTED" | "DELETED" | null;
  currentWarRefreshObservation?: { war: Awaited<ReturnType<CoCService["getCurrentWar"]>> };
  currentWarSnapshotCycleContext?: CurrentWarSnapshotCycleContext;
}): Promise<"refreshed" | "frozen" | "missing" | "skipped"> {
  return refreshWarMailPostByResolvedTargetForTest(params);
}

export async function refreshAllTrackedWarMailPosts(
  client: Client,
  currentWarSnapshotCycleContext?: CurrentWarSnapshotCycleContext,
): Promise<void> {
  const rows = await prisma.currentWar.findMany({
    select: {
      guildId: true,
      clanTag: true,
      warId: true,
      startTime: true,
      opponentTag: true,
    },
  });

  for (const row of rows) {
    const guildId = row.guildId?.trim() ?? "";
    if (!guildId) continue;
    const warIdNumber =
      row.warId !== null &&
      row.warId !== undefined &&
      Number.isFinite(row.warId)
        ? Math.trunc(row.warId)
        : null;
    if (warIdNumber === null) continue;
    const lifecycle = await warMailLifecycleService
      .getLifecycleForWar({
        guildId,
        clanTag: row.clanTag,
        warId: warIdNumber,
        warStartTime: row.startTime ?? null,
        opponentTag: row.opponentTag ?? null,
      })
      .catch(() => null);
    if (
      !lifecycle ||
      lifecycle.status !== "POSTED" ||
      !lifecycle.channelId ||
      !lifecycle.messageId
    ) {
      continue;
    }
    const pollKey = buildWarMailPollKey(
      guildId,
      row.clanTag,
      warIdNumber,
      row.startTime ? row.startTime.getTime() : null,
    );
    const cycleWar = currentWarSnapshotCycleContext
      ? getSuccessfulCurrentWarCycleSnapshot(currentWarSnapshotCycleContext, row.clanTag)
      : null;
    const refreshed = await refreshWarMailPostByResolvedTarget({
      client,
      guildId,
      tag: row.clanTag,
      channelId: lifecycle.channelId,
      messageId: lifecycle.messageId,
      key: pollKey,
      expectedWarId: String(warIdNumber),
      expectedWarStartMs: row.startTime ? row.startTime.getTime() : null,
      expectedOpponentTag: row.opponentTag ?? null,
      fetchReason: "mail_refresh",
      routine: true,
      lifecycleStatus: lifecycle.status,
      currentWarRefreshObservation: cycleWar ? { war: cycleWar.war } : undefined,
      currentWarSnapshotCycleContext,
    }).catch(() => "missing" as const);
    if (refreshed === "refreshed") {
      startWarMailPolling(client, pollKey);
    } else if (refreshed === "missing" || refreshed === "frozen") {
      stopWarMailPolling(pollKey);
    }
  }
}

export async function runForceMailUpdateCommand(
  interaction: ChatInputCommandInteraction,
): Promise<void> {
  const visibility =
    interaction.options.getString("visibility", false) ?? "private";
  const isPublic = visibility === "public";
  await interaction.deferReply({ ephemeral: !isPublic });

  if (!interaction.guildId) {
    await interaction.editReply("This command can only be used in a server.");
    return;
  }

  const tag = normalizeTag(interaction.options.getString("tag", true));
  const trackedClan = await prisma.trackedClan.findFirst({
    where: { tag: { equals: `#${tag}`, mode: "insensitive" } },
    select: { tag: true, name: true },
  });
  if (!trackedClan) {
    await interaction.editReply(`Clan #${tag} is not in tracked clans.`);
    return;
  }

  const currentWar = await prisma.currentWar.findUnique({
    where: {
      clanTag_guildId: {
        guildId: interaction.guildId,
        clanTag: `#${tag}`,
      },
    },
    select: {
      warId: true,
      startTime: true,
      opponentTag: true,
    },
  });
  const currentWarIdNumber =
    currentWar?.warId !== null &&
    currentWar?.warId !== undefined &&
    Number.isFinite(currentWar?.warId)
      ? Math.trunc(currentWar.warId)
      : null;
  if (currentWarIdNumber === null) {
    await interaction.editReply(
      `No active war id found for #${tag}. Send mail from an active war view first.`,
    );
    return;
  }
  const currentWarIdText = String(currentWarIdNumber);
  const currentWarStartMs = currentWar?.startTime
    ? currentWar.startTime.getTime()
    : null;
  const lifecycle = await warMailLifecycleService
    .resolveStatusForCurrentWar({
      client: interaction.client,
      guildId: interaction.guildId,
      clanTag: tag,
      warId: currentWarIdNumber,
      warStartTime: currentWar?.startTime ?? null,
      opponentTag: currentWar?.opponentTag ?? null,
      sentEmoji: MAILBOX_SENT_EMOJI,
      unsentEmoji: MAILBOX_NOT_SENT_EMOJI,
    })
    .catch(() => null);
  const trackedChannelId = lifecycle?.debug.trackedChannelId ?? null;
  const trackedMessageId = lifecycle?.debug.trackedMessageId ?? null;
  const hasTrackedTarget = Boolean(trackedChannelId && trackedMessageId);
  if (
    lifecycle &&
    lifecycle.status === "deleted" &&
    hasTrackedTarget &&
    isUnusableLifecycleOutcome(lifecycle.debug.reconciliationOutcome)
  ) {
    await interaction.editReply(
      [
        `Tracked mail reference for #${tag} is missing, inaccessible, or otherwise unusable.`,
        "Lifecycle state was corrected for the active war: **WarMailLifecycle -> DELETED**.",
        "Send mail again or repair the reference with `/force sync mail`.",
      ].join("\n"),
    );
    return;
  }
  if (!lifecycle || lifecycle.status !== "posted" || !hasTrackedTarget) {
    await interaction.editReply(
      `No active sent mail reference found for #${tag}. Send mail first or sync it via \`/force sync mail\`.`,
    );
    return;
  }
  const stored = {
    channelId: trackedChannelId as string,
    messageId: trackedMessageId as string,
  };
  const pollKey = buildWarMailPollKey(
    interaction.guildId,
    tag,
    currentWarIdNumber,
    currentWarStartMs,
  );

  const refreshed = await refreshWarMailPostByResolvedTarget({
    client: interaction.client,
    guildId: interaction.guildId,
    tag,
    channelId: stored.channelId,
    messageId: stored.messageId,
    key: pollKey,
    expectedWarId: currentWarIdText,
    expectedWarStartMs: currentWarStartMs,
    fetchReason: "manual_refresh",
    routine: false,
    lifecycleStatus: lifecycle.status.toUpperCase() as
      "POSTED" | "NOT_POSTED" | "DELETED",
  }).catch(() => "missing" as const);
  if (refreshed === "missing") {
    await interaction.editReply(
      `Could not refresh #${tag} mail in place. The stored message was missing or inaccessible.`,
    );
    return;
  }
  if (refreshed === "skipped") {
    await interaction.editReply(
      [
        `Force mail update skipped for #${tag}.`,
        "The active FWA outcome is still unresolved or the render is otherwise incomplete, so the existing message was left unchanged.",
      ].join("\n"),
    );
    return;
  }
  const channelId = stored.channelId;
  const messageId = stored.messageId;
  if (refreshed === "refreshed") {
    startWarMailPolling(interaction.client, pollKey);
  } else {
    stopWarMailPolling(pollKey);
  }

  await interaction.editReply(
    [
      `Force mail update complete for #${tag}.`,
      "Updated existing message in place (no new ping).",
      refreshed === "frozen"
        ? "Refresh tracking stopped because the war has ended."
        : "20-minute refresh tracking is active for this post.",
      `Message: https://discord.com/channels/${interaction.guildId}/${channelId}/${messageId}`,
    ].join("\n"),
  );
}

export async function handlePointsPostButton(
  interaction: ButtonInteraction,
): Promise<void> {
  const parsed = parsePointsPostButtonCustomId(interaction.customId);
  if (!parsed) return;

  if (interaction.user.id !== parsed.userId) {
    await interaction.reply({
      ephemeral: true,
      content: "Only the command requester can use this button.",
    });
    return;
  }

  const channel = interaction.channel;
  if (!channel?.isTextBased() || !("send" in channel)) {
    await interaction.reply({
      ephemeral: true,
      content: "Could not post to this channel.",
    });
    return;
  }

  try {
    await channel.send({
      content: truncateDiscordContent(
        interaction.message.content || "Points result",
      ),
      embeds: interaction.message.embeds.map((embed) => embed.toJSON()),
    });
    await interaction.reply({
      ephemeral: true,
      content: "Posted to channel.",
    });
  } catch {
    await interaction.reply({
      ephemeral: true,
      content:
        "Failed to post to channel. Check bot permissions and try again.",
    });
  }
}

export async function getSourceOfTruthSync(
  _settings: SettingsService,
  _guildId?: string | null,
): Promise<number | null> {
  return getSourceOfTruthSyncService(_settings, _guildId ?? null);
}

function getWarStartDateForSync(
  currentStartTime: Date | null | undefined,
  war: { startTime?: string | null } | null | undefined,
): Date | null {
  if (currentStartTime instanceof Date) return currentStartTime;
  const startMs = parseCocApiTime(war?.startTime);
  if (startMs === null || !Number.isFinite(startMs)) return null;
  return new Date(startMs);
}

/** Purpose: choose the best war-scoped ClanPointsSync row for the active-war identity. */
function resolveCurrentWarScopedSyncRow(input: {
  rows: WarScopedSyncReuseRow[];
  warId: string | null;
  warStartTime: Date | null;
  opponentTag: string | null;
}): WarScopedSyncReuseRow | null {
  const expectedOpponentTag = normalizeTag(String(input.opponentTag ?? ""));
  if (input.warStartTime instanceof Date) {
    for (const row of input.rows) {
      if (row.needsValidation) continue;
      if (expectedOpponentTag) {
        const rowOpponentTag = normalizeTag(String(row.opponentTag ?? ""));
        if (rowOpponentTag !== expectedOpponentTag) continue;
      }
      if (
        row.warStartTime instanceof Date &&
        Number.isFinite(row.warStartTime.getTime()) &&
        row.warStartTime.getTime() === input.warStartTime.getTime()
      ) {
        console.info(
          `[fwa-sync-row] resolution=war_start_time war_start=${input.warStartTime.toISOString()} war_id=${input.warId ?? "none"} opponent=${expectedOpponentTag ? `#${expectedOpponentTag}` : "none"}`,
        );
        return row;
      }
    }
    return null;
  }
  if (input.warId) {
    for (const row of input.rows) {
      if (row.needsValidation) continue;
      if (expectedOpponentTag) {
        const rowOpponentTag = normalizeTag(String(row.opponentTag ?? ""));
        if (rowOpponentTag !== expectedOpponentTag) continue;
      }
      if (normalizeWarIdText(row.warId ?? null) === input.warId) {
        const warStartTime = input.warStartTime as Date | null;
        const warStartText = warStartTime ? warStartTime.toISOString() : "none";
        console.info(
          `[fwa-sync-row] resolution=war_id_fallback war_start=${warStartText} war_id=${input.warId} opponent=${expectedOpponentTag ? `#${expectedOpponentTag}` : "none"}`,
        );
        return row;
      }
    }
  }
  return null;
}

/** Purpose: retain a same-war checkpoint row even when its raw lifecycle row is dirty. */
function resolveCurrentWarScopedSyncCheckpointRow(input: {
  rows: WarScopedSyncReuseRow[];
  warId: string | null;
  warStartTime: Date | null;
  opponentTag: string | null;
}): WarScopedSyncReuseRow | null {
  const expectedOpponentTag = normalizeTag(String(input.opponentTag ?? ""));
  const candidates = input.rows.filter((row) => {
    if (
      expectedOpponentTag &&
      normalizeTag(String(row.opponentTag ?? "")) !== expectedOpponentTag
    ) {
      return false;
    }
    return isSameWarIdentityForCanonicalSync({
      row,
      warId: input.warId,
      warStartTime: input.warStartTime,
    });
  });
  return candidates.reduce<WarScopedSyncReuseRow | null>((best, row) => {
    const rowCheckpoint = toComparableSyncNumber(row.lastKnownSyncNumber);
    if (best === null) return row;
    const bestCheckpoint = toComparableSyncNumber(best.lastKnownSyncNumber);
    if (
      rowCheckpoint !== null &&
      (bestCheckpoint === null || rowCheckpoint > bestCheckpoint)
    ) {
      return row;
    }
    return best;
  }, null);
}

function normalizeFwaOutcomeForValidation(
  value: string | null | undefined,
): "WIN" | "LOSE" | "UNKNOWN" | null {
  const normalized = String(value ?? "")
    .trim()
    .toUpperCase();
  if (
    normalized === "WIN" ||
    normalized === "LOSE" ||
    normalized === "UNKNOWN"
  ) {
    return normalized;
  }
  return null;
}

function normalizeDisplayMatchTypeForValidation(
  value: string | null | undefined,
): "FWA" | "BL" | "MM" | null {
  const normalized = String(value ?? "")
    .trim()
    .toUpperCase();
  if (normalized === "FWA" || normalized === "BL" || normalized === "MM")
    return normalized;
  return null;
}

function resolvePersistedMatchTypeForValidation(input: {
  lastKnownMatchType: string | null | undefined;
  isFwa: boolean | null | undefined;
}): "FWA" | "BL" | "MM" | "BL/MM" | null {
  const stored = normalizeDisplayMatchTypeForValidation(
    input.lastKnownMatchType,
  );
  if (stored) return stored;
  if (input.isFwa === true) return "FWA";
  if (input.isFwa === false) return "BL/MM";
  return null;
}

function isMatchTypeValidationAligned(
  currentMatchType: "FWA" | "BL" | "MM" | null,
  persistedMatchType: "FWA" | "BL" | "MM" | "BL/MM" | null,
): boolean {
  if (!currentMatchType || !persistedMatchType)
    return currentMatchType === persistedMatchType;
  if (persistedMatchType === "BL/MM") {
    return currentMatchType === "BL" || currentMatchType === "MM";
  }
  return currentMatchType === persistedMatchType;
}

function buildSyncValidationState(input: {
  syncRow: {
    syncNum: number;
    opponentTag: string;
    clanPoints: number;
    opponentPoints: number;
    warStartTime: Date;
    syncFetchedAt: Date;
    outcome: string | null;
    isFwa: boolean | null;
    lastKnownMatchType?: string | null;
  } | null;
  currentWarId?: string | number | null;
  currentWarStartTime: Date | null;
  siteCurrent: boolean;
  syncNum: number | null;
  opponentTag: string;
  clanPoints: number | null;
  opponentPoints: number | null;
  outcome: string | null;
  isFwa: boolean | null;
  effectiveMatchType?: "FWA" | "BL" | "MM" | "SKIP" | "UNKNOWN" | null;
  effectiveExpectedOutcome?: "WIN" | "LOSE" | "UNKNOWN" | null;
  opponentNotFound?: boolean;
}): SyncValidationState {
  if (!input.siteCurrent) {
    return {
      siteCurrent: false,
      syncRowMissing: input.syncRow === null,
      differences: [],
      statusLine:
        input.opponentNotFound === true
          ? POINTS_CLAN_NOT_FOUND_STATUS_LINE
          : ":hourglass_flowing_sand: points.fwafarm is not updated for this matchup yet.",
    };
  }

  const suppressMissingPersistedRowDifference =
    input.syncRow === null &&
    input.opponentNotFound === true &&
    input.syncNum !== null &&
    Number.isFinite(input.syncNum) &&
    (input.opponentPoints === null || !Number.isFinite(input.opponentPoints)) &&
    (normalizeWarIdText(input.currentWarId) !== null ||
      (input.currentWarStartTime instanceof Date &&
        Number.isFinite(input.currentWarStartTime.getTime())));
  const differences: string[] = [];
  if (!input.syncRow) {
    if (!suppressMissingPersistedRowDifference) {
      differences.push("- Missing persisted sync validation row for this war");
    }
  } else {
    const currentSyncLabel =
      input.syncNum !== null && Number.isFinite(input.syncNum)
        ? "#" + String(Math.trunc(input.syncNum))
        : "unknown";
    const persistedSyncLabel = "#" + String(Math.trunc(input.syncRow.syncNum));
    if (
      input.syncNum === null ||
      !Number.isFinite(input.syncNum) ||
      Math.trunc(input.syncNum) !== Math.trunc(input.syncRow.syncNum)
    ) {
      differences.push(
        "- Sync # mismatch: current " +
          currentSyncLabel +
          ", persisted " +
          persistedSyncLabel,
      );
    }
    const currentOpponentTag = normalizeTag(input.opponentTag);
    const persistedOpponentTag = normalizeTag(input.syncRow.opponentTag);
    if (persistedOpponentTag !== currentOpponentTag) {
      differences.push(
        "- Opponent mismatch: current #" +
          (currentOpponentTag || "unknown") +
          ", persisted #" +
          (persistedOpponentTag || "unknown"),
      );
    }

    const currentMatchType =
      normalizeDisplayMatchTypeForValidation(
        input.effectiveMatchType ?? null,
      ) ?? (input.isFwa === true ? "FWA" : input.isFwa === false ? "BL" : null);
    const persistedMatchType = resolvePersistedMatchTypeForValidation({
      lastKnownMatchType: input.syncRow.lastKnownMatchType ?? null,
      isFwa: input.syncRow.isFwa ?? null,
    });
    if (!isMatchTypeValidationAligned(currentMatchType, persistedMatchType)) {
      differences.push(
        "- Match type mismatch: current " +
          (currentMatchType ?? "UNKNOWN") +
          ", persisted " +
          (persistedMatchType ?? "UNKNOWN"),
      );
    }

    const currentOutcome =
      currentMatchType === "FWA"
        ? (normalizeFwaOutcomeForValidation(
            input.effectiveExpectedOutcome ?? input.outcome,
          ) ?? "UNKNOWN")
        : null;
    const persistedOutcome =
      persistedMatchType === "FWA"
        ? (normalizeFwaOutcomeForValidation(input.syncRow.outcome) ?? "UNKNOWN")
        : null;
    if (currentOutcome !== persistedOutcome) {
      differences.push(
        "- Outcome mismatch: current " +
          (currentOutcome ?? "N/A") +
          ", persisted " +
          (persistedOutcome ?? "N/A"),
      );
    }
  }

  const showNotFoundStatus = input.opponentNotFound === true;
  return {
    siteCurrent: true,
    syncRowMissing: input.syncRow === null,
    differences,
    statusLine:
      showNotFoundStatus &&
      (differences.length > 0 || suppressMissingPersistedRowDifference)
        ? POINTS_CLAN_NOT_FOUND_STATUS_LINE
        : differences.length > 0
          ? ":warning: Data not fully synced with points.fwafarm"
          : "✅ Data is in sync with points.fwafarm",
  };
}
function buildStoredSyncSummary(input: {
  syncRow: {
    syncNum: number;
    lastKnownSyncNumber: number | null;
    warId: string | null;
    warStartTime: Date;
    syncFetchedAt: Date;
    lastSuccessfulPointsApiFetchAt: Date | null;
    needsValidation: boolean;
  } | null;
  canonicalSyncNum: number | null;
  warId: string | number | null | undefined;
  warStartTime: Date | null;
  opponentNotFound: boolean;
  validationState: SyncValidationState;
}): {
  syncLine: string;
  updatedLine: string | null;
  stateLine: string;
} {
  const syncNumber = resolveRenderedSyncNumberForStoredSummary({
    canonicalSyncNum: input.canonicalSyncNum,
  });
  const syncLine =
    syncNumber !== null && Number.isFinite(syncNumber)
      ? `#${Math.trunc(syncNumber)} (${Math.trunc(syncNumber) % 2 === 0 ? "High Sync" : "Low Sync"})`
      : "unknown";
  const syncFetchedAtMs =
    input.syncRow?.lastSuccessfulPointsApiFetchAt?.getTime?.() ??
    input.syncRow?.syncFetchedAt?.getTime?.() ??
    NaN;
  const updatedLine =
    Number.isFinite(syncFetchedAtMs) && syncFetchedAtMs > 0
      ? `<t:${Math.floor(syncFetchedAtMs / 1000)}:R>`
      : null;
  const stateLine = buildActionableSyncStateLine({
    syncRow: input.syncRow
      ? { needsValidation: input.syncRow.needsValidation }
      : null,
    siteCurrent: input.validationState.siteCurrent,
    differenceCount: input.validationState.differences.length,
  });
  return { syncLine, updatedLine, stateLine };
}

/** Purpose: render one resolved sync number with parity label for user-facing FWA match displays. */
function formatResolvedSyncDisplay(syncNumber: number | null): string {
  const comparableSyncNumber = toComparableSyncNumber(syncNumber);
  if (comparableSyncNumber === null) return "unknown";
  const syncMode = getSyncMode(comparableSyncNumber);
  if (syncMode === "high") {
    return `#${comparableSyncNumber} (High Sync)`;
  }
  if (syncMode === "low") {
    return `#${comparableSyncNumber} (Low Sync)`;
  }
  return `#${comparableSyncNumber}`;
}

/** Purpose: render the exact persisted sync number used by the alliance points footer. */
function formatFwaPointsSyncFooter(syncNumber: number | null): string {
  const comparableSyncNumber = toComparableSyncNumber(syncNumber);
  return comparableSyncNumber === null
    ? "Sync#: unknown"
    : `Sync#: #${comparableSyncNumber}`;
}

/** Purpose: select one safe alliance-footer sync without applying presentation arithmetic. */
function resolveFwaPointsFooterSync(input: {
  sourceSync: number | null;
  activeCycleSyncNumber?: number | null;
  activeCycleConflict?: boolean;
  resolvedActiveSyncNumbers?: number[];
  exactResolvedActiveSyncNumbers?: number[];
  activeCurrentClanCount?: number;
}): number | null {
  const resolvedActiveSyncNumbers = [...(input.resolvedActiveSyncNumbers ?? [])]
    .map((value) => toComparableSyncNumber(value))
    .filter((value): value is number => value !== null);
  const distinctResolvedSyncNumbers = [...new Set(resolvedActiveSyncNumbers)];
  const exactResolvedActiveSyncNumbers = [
    ...(input.exactResolvedActiveSyncNumbers ?? []),
  ]
    .map((value) => toComparableSyncNumber(value))
    .filter((value): value is number => value !== null);
  const distinctExactResolvedSyncNumbers = [
    ...new Set(exactResolvedActiveSyncNumbers),
  ];
  if (input.activeCycleConflict) {
    return null;
  }
  if (distinctExactResolvedSyncNumbers.length > 1) return null;
  if (distinctExactResolvedSyncNumbers.length === 1) {
    const exactSyncNumber = distinctExactResolvedSyncNumbers[0];
    return distinctResolvedSyncNumbers.length === 1 &&
      distinctResolvedSyncNumbers[0] === exactSyncNumber
      ? exactSyncNumber
      : distinctResolvedSyncNumbers.length === 0
        ? exactSyncNumber
        : null;
  }
  if (
    input.activeCycleSyncNumber !== null &&
    input.activeCycleSyncNumber !== undefined
  ) {
    return toComparableSyncNumber(input.activeCycleSyncNumber);
  }
  if ((input.activeCurrentClanCount ?? 0) > 0) {
    return distinctResolvedSyncNumbers.length === 1
      ? distinctResolvedSyncNumbers[0]
      : null;
  }
  return input.sourceSync;
}

/** Purpose: prove that CurrentWar metadata independently matches the live war before trusting its canonical sync. */
function isFwaPointsCurrentWarSyncEligible(input: {
  liveWarStartTime: string | null | undefined;
  liveOpponentTag: string | null | undefined;
  currentWarStartTime: Date | null | undefined;
  currentWarOpponentTag: string | null | undefined;
}): boolean {
  const liveWarStartMs = parseCocApiTime(input.liveWarStartTime ?? null);
  const currentWarStartMs =
    input.currentWarStartTime instanceof Date
      ? input.currentWarStartTime.getTime()
      : NaN;
  const liveOpponentTag = normalizeTag(String(input.liveOpponentTag ?? ""));
  const currentWarOpponentTag = normalizeTag(
    String(input.currentWarOpponentTag ?? ""),
  );
  return (
    liveWarStartMs !== null &&
    Number.isFinite(currentWarStartMs) &&
    liveWarStartMs === currentWarStartMs &&
    liveOpponentTag !== "" &&
    currentWarOpponentTag !== "" &&
    liveOpponentTag === currentWarOpponentTag
  );
}

/** Purpose: keep exact points-row lookup on independently observed live war identity. */
function buildFwaPointsStrictLiveSyncIdentity(input: {
  warState: WarStateForSync;
  liveWarStartTime: string | null | undefined;
  liveOpponentTag: string | null | undefined;
}): ActiveWarSyncIdentity {
  const liveWarStartMs = parseCocApiTime(input.liveWarStartTime ?? null);
  return buildActiveWarSyncIdentity({
    warState: input.warState,
    warStartTime: liveWarStartMs === null ? null : new Date(liveWarStartMs),
    opponentTag: input.liveOpponentTag ?? null,
  });
}

/** Purpose: render the resolved current sync used by tag-specific points output. */
function formatFwaPointsSyncDisplay(syncNumber: number | null): string {
  return formatResolvedSyncDisplay(syncNumber);
}

/** Purpose: resolve points-command syncs through the canonical active-war resolver. */
function resolveFwaPointsCurrentSync(input: {
  identity: ActiveWarSyncIdentity;
  sourceSync: number | null;
  sameWarPersistedSyncNumber?: number | null;
  currentWarSyncNumber?: number | null;
  activeCycleSyncNumber?: number | null;
  activeCycleConflict?: boolean;
}): number | null {
  return resolveActiveWarSyncNumberReadOnly({
    identity: input.identity,
    latestPersistedSyncNumber: input.sourceSync,
    sameWarPersistedSyncNumber: input.sameWarPersistedSyncNumber ?? null,
    currentWarSyncNumber: input.currentWarSyncNumber ?? null,
    activeCycleSyncNumber: input.activeCycleSyncNumber ?? null,
    activeCycleConflict: input.activeCycleConflict ?? false,
  }).syncNumber;
}

export const formatFwaPointsSyncFooterForTest = formatFwaPointsSyncFooter;
export const resolveFwaPointsFooterSyncForTest = resolveFwaPointsFooterSync;
export const isFwaPointsCurrentWarSyncEligibleForTest =
  isFwaPointsCurrentWarSyncEligible;
export const buildFwaPointsStrictLiveSyncIdentityForTest =
  buildFwaPointsStrictLiveSyncIdentity;
export const formatFwaPointsSyncDisplayForTest = formatFwaPointsSyncDisplay;
export const resolveFwaPointsCurrentSyncForTest = resolveFwaPointsCurrentSync;

/** Purpose: normalize optional sync values into comparable integers. */
function toComparableSyncNumber(
  value: number | null | undefined,
): number | null {
  if (value === null || value === undefined || !Number.isFinite(value))
    return null;
  return Math.trunc(value);
}

/** Purpose: normalize optional war-start timestamps to epoch milliseconds for identity matching. */
function toWarStartMs(value: Date | null | undefined): number | null {
  if (!(value instanceof Date)) return null;
  const ms = value.getTime();
  return Number.isFinite(ms) ? ms : null;
}

/** Purpose: render the exact canonical sync already resolved for this active war. */
function resolveRenderedSyncNumberForStoredSummary(input: {
  canonicalSyncNum: number | null;
}): number | null {
  return toComparableSyncNumber(input.canonicalSyncNum);
}

type CanonicalCurrentWarSyncRow = {
  syncNum?: number | null;
  lastKnownSyncNumber?: number | null;
  warId?: string | number | null;
  warStartTime?: Date | null;
  needsValidation?: boolean | null;
};

function isSameWarIdentityForCanonicalSync(input: {
  row: CanonicalCurrentWarSyncRow;
  warId: string | number | null | undefined;
  warStartTime: Date | null | undefined;
}): boolean {
  const targetStartMs = toWarStartMs(input.warStartTime);
  const rowStartMs = toWarStartMs(input.row.warStartTime);
  if (targetStartMs !== null && rowStartMs !== null) {
    return targetStartMs === rowStartMs;
  }
  const targetWarId = normalizeWarIdText(input.warId);
  const rowWarId = normalizeWarIdText(input.row.warId);
  return targetWarId !== null && rowWarId !== null && targetWarId === rowWarId;
}

/** Purpose: promote only current-war checkpoint evidence that has an explicit live opponent-not-found proof. */
function resolveFinalActiveWarSyncNumber(input: {
  baseSyncNumber: number | null;
  row: CanonicalCurrentWarSyncRow | null;
  observedSyncNumber: number | null;
  siteCurrent: boolean;
  opponentNotFound: boolean;
  warId: string | number | null | undefined;
  warStartTime: Date | null | undefined;
  activeCycleConflict?: boolean;
}): number | null {
  if (input.activeCycleConflict === true) return null;
  const baseSyncNumber = toComparableSyncNumber(input.baseSyncNumber);
  if (!input.siteCurrent || !input.opponentNotFound) return baseSyncNumber;

  const candidates = [baseSyncNumber];
  const rowIsSameWar =
    input.row !== null &&
    isSameWarIdentityForCanonicalSync({
      row: input.row,
      warId: input.warId,
      warStartTime: input.warStartTime,
    });
  if (rowIsSameWar && input.row) {
    // A dirty row's raw syncNum remains non-authoritative. Its checkpoint is
    // trusted only under the explicit current-war proof above.
    candidates.push(toComparableSyncNumber(input.row.lastKnownSyncNumber));
    if (input.row.needsValidation !== true) {
      candidates.push(toComparableSyncNumber(input.row.syncNum));
    }
  }

  // A current, explicitly proven opponent-not-found observation is safe to
  // use even when checkpointCurrentWarSync could not update a row.
  if (
    normalizeWarIdText(input.warId) !== null ||
    toWarStartMs(input.warStartTime) !== null
  ) {
    candidates.push(toComparableSyncNumber(input.observedSyncNumber));
  }

  const knownSyncNumbers = candidates.filter(
    (value): value is number => value !== null,
  );
  return knownSyncNumbers.length > 0 ? Math.max(...knownSyncNumbers) : null;
}

/** Purpose: classify whether points-site data is current for this matchup, including tracked-clan fallback proof. */
function isPointsValidationCurrentForMatchup(input: {
  primarySnapshot: Pick<
    PointsSnapshot,
    "winnerBoxTags" | "winnerBoxSync"
  > | null;
  opponentSnapshot: Pick<
    PointsSnapshot,
    | "snapshotSource"
    | "fallbackCurrentForWar"
    | "fallbackExtractedOpponentTag"
    | "winnerBoxSync"
  > | null;
  opponentTag: string;
  sourceSync: number | null;
}): boolean {
  const normalizedOpponentTag = normalizeTag(input.opponentTag);
  const primaryCurrent =
    input.primarySnapshot !== null &&
    input.primarySnapshot.winnerBoxTags
      .map((tag) => normalizeTag(tag))
      .includes(normalizedOpponentTag) &&
    !(
      input.sourceSync !== null &&
      input.primarySnapshot.winnerBoxSync !== null &&
      Number.isFinite(input.primarySnapshot.winnerBoxSync) &&
      Math.trunc(input.primarySnapshot.winnerBoxSync) <=
        Math.trunc(input.sourceSync)
    );
  if (primaryCurrent) return true;

  if (!input.opponentSnapshot) return false;
  if (input.opponentSnapshot.snapshotSource !== "tracked_clan_fallback")
    return false;
  if (!input.opponentSnapshot.fallbackCurrentForWar) return false;
  const fallbackOpponentTag = normalizeTag(
    String(input.opponentSnapshot.fallbackExtractedOpponentTag ?? ""),
  );
  if (fallbackOpponentTag !== normalizedOpponentTag) return false;
  const fallbackSync = input.opponentSnapshot.winnerBoxSync;
  if (
    input.sourceSync !== null &&
    fallbackSync !== null &&
    Number.isFinite(fallbackSync) &&
    Math.trunc(fallbackSync) <= Math.trunc(input.sourceSync)
  ) {
    return false;
  }
  return true;
}

async function persistClanPointsSyncIfCurrent(input: {
  guildId: string | null | undefined;
  clanTag: string;
  warId: number | null | undefined;
  warStartTime: Date | null;
  siteCurrent: boolean;
  syncNum: number | null;
  opponentTag: string;
  clanPoints: number | null;
  opponentPoints: number | null;
  outcome: string | null;
  isFwa: boolean | null;
  fetchedAtMs?: number | null;
  fetchReason?: PointsApiFetchReason;
  matchType?: "FWA" | "BL" | "MM" | "SKIP" | "UNKNOWN" | null;
  opponentNotFound?: boolean;
}): Promise<"none" | "full" | "checkpoint"> {
  if (!input.guildId || !input.siteCurrent) return "none";
  if (
    input.warStartTime &&
    input.syncNum !== null &&
    Number.isFinite(input.syncNum) &&
    input.clanPoints !== null &&
    Number.isFinite(input.clanPoints) &&
    input.opponentPoints !== null &&
    Number.isFinite(input.opponentPoints) &&
    Boolean(input.opponentTag)
  ) {
    await pointsSyncService.upsertPointsSync({
      guildId: input.guildId,
      clanTag: input.clanTag,
      warId:
        input.warId !== null &&
        input.warId !== undefined &&
        Number.isFinite(input.warId)
          ? String(Math.trunc(input.warId))
          : null,
      warStartTime: input.warStartTime,
      syncNum: Math.trunc(input.syncNum),
      opponentTag: input.opponentTag,
      clanPoints: Math.trunc(input.clanPoints),
      opponentPoints: Math.trunc(input.opponentPoints),
      outcome: input.outcome ?? null,
      isFwa: input.isFwa ?? false,
      fetchedAt:
        input.fetchedAtMs !== null &&
        input.fetchedAtMs !== undefined &&
        Number.isFinite(input.fetchedAtMs)
          ? new Date(Math.trunc(input.fetchedAtMs))
          : undefined,
      fetchReason: input.fetchReason ?? "match_render",
      matchType: input.matchType ?? null,
      needsValidation: false,
    });
    return "full";
  }

  const hasWarIdentity =
    (input.warId !== null &&
      input.warId !== undefined &&
      Number.isFinite(input.warId)) ||
    input.warStartTime instanceof Date;
  const canCheckpointSync =
    input.opponentNotFound === true &&
    hasWarIdentity &&
    input.syncNum !== null &&
    Number.isFinite(input.syncNum) &&
    (input.opponentPoints === null || !Number.isFinite(input.opponentPoints));
  if (!canCheckpointSync) return "none";
  const checkpointSyncNum = toComparableSyncNumber(input.syncNum);
  if (checkpointSyncNum === null) return "none";

  const checkpointed = await pointsSyncService.checkpointCurrentWarSync({
    guildId: input.guildId,
    clanTag: input.clanTag,
    warId:
      input.warId !== null &&
      input.warId !== undefined &&
      Number.isFinite(input.warId)
        ? String(Math.trunc(input.warId))
        : null,
    warStartTime: input.warStartTime,
    syncNum: checkpointSyncNum,
    fetchedAt:
      input.fetchedAtMs !== null &&
      input.fetchedAtMs !== undefined &&
      Number.isFinite(input.fetchedAtMs)
        ? new Date(Math.trunc(input.fetchedAtMs))
        : undefined,
    fetchReason: input.fetchReason ?? "match_render",
  });
  return checkpointed ? "checkpoint" : "none";
}

type MatchTypeFallbackResolution = PreparedMatchTypeFallbackResolution;

/** Purpose: verify confirmed FWA fallback comes from the same live-war identity. */
export const resolveMatchTypeWithPreparedStoredSyncForTest =
  resolveMatchTypeWithPreparedStoredSync;

function hasSameWarExplicitFwaConfirmation(input: {
  fallbackResolution: MatchTypeFallbackResolution;
  currentWarStartTime: Date | null | undefined;
  currentWarOpponentTag: string | null | undefined;
  activeWarStartTime: Date | null | undefined;
  activeOpponentTag: string | null | undefined;
}): boolean {
  const confirmed = input.fallbackResolution.confirmedCurrent;
  if (
    !confirmed ||
    confirmed.matchType !== "FWA" ||
    confirmed.confirmed !== true
  )
    return false;
  return compareActiveWarIdentities({
    persisted: {
      warStartTime: input.currentWarStartTime ?? null,
      opponentTag: input.currentWarOpponentTag ?? null,
    },
    active: {
      warStartTime: input.activeWarStartTime ?? null,
      opponentTag: input.activeOpponentTag ?? null,
    },
  }).sameWar;
}

/** Purpose: block fallback FWA-family auto-selection on explicit opponent not-found unless same-war confirmation exists. */
function applyExplicitOpponentNotFoundFallbackGuard(input: {
  fallbackResolution: MatchTypeFallbackResolution;
  opponentNotFoundExplicitly: boolean;
  hasSameWarExplicitFwaConfirmation: boolean;
}): MatchTypeFallbackResolution {
  if (
    !input.opponentNotFoundExplicitly ||
    input.hasSameWarExplicitFwaConfirmation
  ) {
    return input.fallbackResolution;
  }
  const dropFallbackFwa = (
    resolution: MatchTypeResolution | null,
  ): MatchTypeResolution | null => {
    if (!resolution) return null;
    if (resolution.matchType !== "FWA") return resolution;
    return null;
  };
  return {
    confirmedCurrent: dropFallbackFwa(
      input.fallbackResolution.confirmedCurrent,
    ),
    storedSync: dropFallbackFwa(input.fallbackResolution.storedSync),
    unconfirmedCurrent: dropFallbackFwa(
      input.fallbackResolution.unconfirmedCurrent,
    ),
  };
}

export const getMailBlockedReasonFromStatusForTest =
  getMailBlockedReasonFromStatus;
export const shouldRedirectToFwaMatchForMailGateReasonForTest =
  shouldRedirectToFwaMatchForMailGateReason;
export const collectBaseSwapTownhallLevelsForTest =
  collectBaseSwapTownhallLevels;
export const buildBaseSwapLayoutLinksForTest = buildBaseSwapLayoutLinks;
export const batchFwaBaseSwapPingLinesForTest = batchFwaBaseSwapPingLines;
export const parseFwaBaseSwapPositionSelectionsForTest =
  parseFwaBaseSwapPositionSelections;
export const buildBaseSwapAnnouncementEntriesForTest =
  buildBaseSwapAnnouncementEntries;
export const buildFwaBaseSwapAnnouncementEntriesForTest =
  buildFwaBaseSwapAnnouncementEntries;
export const buildFwaBaseSwapActiveWarDmLinesForTest =
  buildFwaBaseSwapActiveWarDmLines;
export const buildFwaBaseSwapFwaBaseDmLinesForTest =
  buildFwaBaseSwapFwaBaseDmLines;
export const buildFwaBaseSwapBaseErrorDmLinesForTest =
  buildFwaBaseSwapBaseErrorDmLines;
export const buildFwaBaseSwapDmContentForTest = buildFwaBaseSwapDmContent;
export const deliverFwaBaseSwapDmMessagesForTest = deliverFwaBaseSwapDmMessages;
export const buildFwaBaseSwapAuditLogContentForTest =
  buildFwaBaseSwapAuditLogContent;
export const buildFwaBaseSwapCommandTextForTest = buildFwaBaseSwapCommandText;
export const logFwaBaseSwapPublicationForTest = logFwaBaseSwapPublication;
export const buildFwaBaseSwapRenderPlanForTest = buildFwaBaseSwapRenderPlan;
export const splitFwaBaseSwapAnnouncementLinesForTest =
  splitFwaBaseSwapAnnouncementLines;
export const buildFwaBaseSwapPhaseTimingLineForTest =
  buildFwaBaseSwapPhaseTimingLine;
export const renderFwaBaseSwapAnnouncementForTest =
  renderFwaBaseSwapAnnouncement;
export const getMailBlockedReasonFromRevisionStateForTest =
  getMailBlockedReasonFromRevisionState;
export const resolveMatchStatusHeaderEmojiForTest =
  resolveMatchStatusHeaderEmoji;
export const resolveWarMailFreshnessStatusForTest =
  resolveWarMailFreshnessStatus;
export const formatMailLifecycleStatusLineForTest =
  formatMailLifecycleStatusLine;
export const buildNonActiveMailProjectionForTest = buildNonActiveMailProjection;
export const buildMailSendGateDecisionForTest = buildMailSendGateDecision;
export const buildInferredMatchWarningLinesForTest =
  buildInferredMatchWarningLines;
export const buildOverviewMailDecisionProjectionForTest =
  buildOverviewMailDecisionProjection;
export const buildWarMailStatusDebugSnapshotForTest =
  buildWarMailStatusDebugSnapshot;
export const buildMailStatusDebugLinesForTest = buildMailStatusDebugLines;
export const resolveScopedDraftRevisionForTest = resolveScopedDraftRevision;
export const resolveEffectiveRevisionStateForTest =
  resolveEffectiveRevisionState;
export const resolveConfirmedRevisionBaselineForTest =
  resolveConfirmedRevisionBaseline;
export const shouldDisplayInferredMatchTypeForTest =
  shouldDisplayInferredMatchType;
export const resolveObservedSyncNumberForMatchupForTest =
  resolveObservedSyncNumberForMatchup;
export const buildDraftFromMatchTypeSelectionForTest =
  buildDraftFromMatchTypeSelection;
export const resolveMatchTypeSelectionForTest = resolveMatchTypeSelection;
export const buildDraftFromOutcomeToggleForTest = buildDraftFromOutcomeToggle;
export const buildDraftFromOutcomeSelectionForTest =
  buildDraftFromOutcomeSelection;
export const buildFwaMatchCopyComponentsForTest = buildFwaMatchCopyComponents;
export const resolveFwaOutcomeActionTargetForTest =
  resolveFwaOutcomeActionTarget;
export const canOpenWarMailPreviewForManualFwaOutcomeForTest =
  canOpenWarMailPreviewForManualFwaOutcome;
export const shouldOfferManualFwaOutcomeSelectionForTest =
  shouldOfferManualFwaOutcomeSelection;
export const getFwaMailBlockedSendReasonForTest =
  getFwaMailBlockedSendReason;
export const resolveEffectiveFwaOutcomeForTest = resolveEffectiveFwaOutcome;
export const resolveFwaOutcomeFromCurrentWarStateForTest =
  resolveFwaOutcomeFromCurrentWarState;
export const buildEffectiveMatchMismatchWarningsForTest =
  buildEffectiveMatchMismatchWarnings;
export const resolveOpponentActiveFwaEvidenceForTest =
  resolveOpponentActiveFwaEvidence;
export const isLowConfidenceAllianceMismatchScenarioForTest =
  isLowConfidenceAllianceMismatchScenario;
export const resolveSingleClanMatchEmbedColorForTest =
  resolveSingleClanMatchEmbedColor;
export const buildFwaMatchCompactCopyStateEmojiForTest =
  resolveFwaMatchStateEmoji;
export const buildFwaMatchCompactCopyLineForTest = buildFwaMatchCompactCopyLine;
export {
  addFwaMatchChecklistReactionsForTest,
  buildFwaMatchChecklistContextKeyByTag,
  buildFwaMatchChecklistComponents,
  buildFwaMatchChecklistExpiresAt,
  buildFwaMatchChecklistMessageContent,
  buildFwaMatchChecklistRowsFromCopyView,
  buildFwaMatchChecklistTrackedMessageInput,
  handleFwaMatchChecklistRefreshButton,
  handleFwaMatchChecklistNewPlayersButton,
} from "../services/FwaMatchChecklistService";
export { isFwaMatchChecklistRefreshButtonCustomId } from "./fwa/customIds";
export { isFwaMatchChecklistNewPlayersButtonCustomId } from "../services/fwaCustomIds";
export const buildSingleClanMatchLinksForTest = buildSingleClanMatchLinks;
export const resolveAllianceDropdownMatchStateEmojiForTest =
  resolveAllianceDropdownMatchStateEmoji;
export const buildOpponentSnapshotFromTrackedClanFallbackForTest =
  buildOpponentSnapshotFromTrackedClanFallback;
export const resolveForceSyncMatchupEvidenceForTest =
  resolveForceSyncMatchupEvidence;
export const isPointsValidationCurrentForMatchupForTest =
  isPointsValidationCurrentForMatchup;
export const isPointsSnapshotEligibleForOpponentForTest =
  isPointsSnapshotEligibleForOpponent;
export const classifyPointsSnapshotMatchupForTest =
  classifyPointsSnapshotMatchup;
export const resolveCurrentMatchupBalanceForTest =
  resolveCurrentMatchupBalance;
export const canPreserveCurrentWarPointsForActiveWarForTest =
  canPreserveCurrentWarPointsForActiveWar;
export const buildCurrentWarPointsUpdateForTest = buildCurrentWarPointsUpdate;
export const buildPointsSnapshotRequestKeyForTest =
  buildPointsSnapshotRequestKey;
export const getClanPointsCachedForTest = getClanPointsCached;
/** Purpose: isolate points cache state between cache behavior tests. */
export function clearPointsSnapshotCachesForTest(): void {
  pointsSnapshotCache.clear();
  pointsSnapshotInFlight.clear();
}
/** Purpose: seed one points cache entry for deterministic cache behavior tests. */
export function setPointsSnapshotCacheForTest(input: {
  tag: string;
  snapshot: PointsSnapshot;
  expiresAtMs?: number;
  requestContext?: PointsSnapshotRequestContext | null;
}): void {
  pointsSnapshotCache.set(normalizeTag(input.tag), {
    snapshot: input.snapshot,
    expiresAtMs: input.expiresAtMs ?? Date.now() + POINTS_SNAPSHOT_CACHE_TTL_MS,
    requestContext: normalizePointsSnapshotRequestContext(input.requestContext),
  });
}
export const shouldHydrateAlliancePayloadForTest = shouldHydrateAlliancePayload;
export const resolveCurrentWarSyncIdentityForTest =
  resolveCurrentWarSyncIdentity;
export const resolveCurrentWarScopedSyncRowForTest =
  resolveCurrentWarScopedSyncRow;
export const getCurrentWarIdForClanForTest = getCurrentWarIdForClan;
export const persistActiveWarMailLifecycleForTest =
  persistActiveWarMailLifecycle;
export const deriveProjectedOutcomeForTest = deriveProjectedOutcome;

export const resolveMatchTypeFromStoredSyncRowForTest =
  resolveMatchTypeFromStoredSyncRow;
export const buildSyncValidationStateForTest = buildSyncValidationState;
export const resolveRenderedSyncNumberForStoredSummaryForTest =
  resolveRenderedSyncNumberForStoredSummary;
export const resolveFinalActiveWarSyncNumberForTest =
  resolveFinalActiveWarSyncNumber;
export const hasSameWarExplicitFwaConfirmationForTest =
  hasSameWarExplicitFwaConfirmation;
export const applyExplicitOpponentNotFoundFallbackGuardForTest =
  applyExplicitOpponentNotFoundFallbackGuard;
export const resolveMatchTypeResolutionLogLevelForTest =
  resolveMatchTypeResolutionLogLevel;
export const resolveRoutineBlockedPointsFetchSkipLogLevelForTest =
  resolveRoutineBlockedPointsFetchSkipLogLevel;
export const resetFwaSteadyStateLogTrackersForTest =
  resetFwaSteadyStateLogTrackers;
export const resolveWarMailRefreshIdentityDecisionForTest =
  resolveWarMailRefreshIdentityDecision;

/** Purpose: resolve active blacklist evidence for command-side match inference without changing command behavior on lookup failure. */
async function findKnownBlacklistEvidence(
  tags: Iterable<string>,
): Promise<ReadonlyMap<string, KnownBlacklistEvidenceSource>> {
  return knownBlacklistEvidenceService.resolve(tags).catch(() => new Map());
}

/** Purpose: select canonical known-blacklist provenance for one command-side opponent tag. */
function resolveKnownBlacklistSource(
  evidence: ReadonlyMap<string, KnownBlacklistEvidenceSource>,
  opponentTag: string | null | undefined,
): KnownBlacklistEvidenceSource | null {
  const canonicalTag = normalizeClashTagWithHash(opponentTag);
  if (canonicalTag) return evidence.get(canonicalTag) ?? null;

  const rawCandidate = String(opponentTag ?? "")
    .trim()
    .toUpperCase()
    .replace(/^#/, "");
  if (!/^[A-Z0-9]{4,15}$/.test(rawCandidate)) return null;
  return evidence.get(`#${rawCandidate}`) ?? null;
}

/** Purpose: compare command-side opponent tags with the blacklist registry's canonical #TAG set. */
function isKnownActiveBlacklistTag(
  activeTags: ReadonlySet<string>,
  opponentTag: string | null | undefined,
): boolean {
  const canonicalTag = normalizeClashTagWithHash(opponentTag);
  if (canonicalTag) return activeTags.has(canonicalTag);

  // Keep malformed/empty candidates out while accepting legacy command-side
  // alphanumeric tag values that are not yet in the strict tag alphabet.
  const rawCandidate = String(opponentTag ?? "")
    .trim()
    .toUpperCase()
    .replace(/^#/, "");
  if (!/^[A-Z0-9]{4,15}$/.test(rawCandidate)) return false;
  return activeTags.has(`#${rawCandidate}`);
}

export const isKnownActiveBlacklistTagForTest = isKnownActiveBlacklistTag;
export const resolveKnownBlacklistSourceForTest = resolveKnownBlacklistSource;

/** Purpose: infer match type strictly from opponent points-site signals. */
function inferMatchTypeFromPointsSnapshots(
  _primaryPoints: Pick<PointsSnapshot, "activeFwa"> | null,
  opponentPoints: Pick<
    PointsSnapshot,
    "balance" | "activeFwa" | "notFound"
  > | null,
  options?: {
    winnerBoxNotMarkedFwa?: boolean | null;
    knownBlacklisted?: boolean | null;
    knownBlacklistSource?: KnownBlacklistEvidenceSource | null;
    opponentEvidenceMissingOrNotCurrent?: boolean | null;
    currentWarState?: "preparation" | "inWar" | "notInWar" | null;
    currentWarClanAttacksUsed?: number | null;
    currentWarClanStars?: number | null;
    currentWarOpponentStars?: number | null;
  },
): MatchTypeResolution | null {
  return inferMatchTypeFromOpponentPoints({
    available: opponentPoints !== null,
    balance: opponentPoints?.balance ?? null,
    activeFwa: opponentPoints?.activeFwa ?? null,
    notFound: opponentPoints?.notFound ?? false,
    knownBlacklisted: options?.knownBlacklisted ?? false,
    knownBlacklistSource: options?.knownBlacklistSource ?? null,
    winnerBoxNotMarkedFwa: options?.winnerBoxNotMarkedFwa ?? false,
    opponentEvidenceMissingOrNotCurrent:
      options?.opponentEvidenceMissingOrNotCurrent ?? false,
    currentWarState: options?.currentWarState ?? null,
    currentWarClanAttacksUsed: options?.currentWarClanAttacksUsed ?? null,
    currentWarClanStars: options?.currentWarClanStars ?? null,
    currentWarOpponentStars: options?.currentWarOpponentStars ?? null,
  });
}

export const inferMatchTypeFromPointsSnapshotsForTest =
  inferMatchTypeFromPointsSnapshots;

/** Purpose: normalize points-based inference into the shared resolution shape. */
function toMatchTypeResolutionFromPointsInference(
  pointsInference: MatchTypeResolution | null,
): MatchTypeResolution | null {
  return pointsInference;
}

/** Purpose: resolve match type from persisted sync data when live state is unset. */
async function resolveMatchTypeFromStoredSync(params: {
  guildId: string | null;
  clanTag: string;
  opponentTag: string;
  warId?: string | number | null;
  warStartTime?: Date | null;
}): Promise<MatchTypeResolution | null> {
  if (!params.guildId || !params.opponentTag) return null;
  const warIdText =
    params.warId !== null &&
    params.warId !== undefined &&
    Number.isFinite(Number(params.warId))
      ? String(Math.trunc(Number(params.warId)))
      : null;
  const warStartTime =
    params.warStartTime instanceof Date ? params.warStartTime : null;
  if (!warIdText && !warStartTime) return null;
  const syncRow = await pointsSyncService.getCurrentSyncForClan({
    guildId: params.guildId,
    clanTag: params.clanTag,
    warId: warIdText,
    warStartTime,
  });
  return resolveMatchTypeFromStoredSyncRow({
    syncRow: syncRow
      ? {
          opponentTag: syncRow.opponentTag,
          isFwa: syncRow.isFwa ?? null,
          lastKnownMatchType: syncRow.lastKnownMatchType ?? null,
        }
      : null,
    opponentTag: params.opponentTag,
  });
}

/** Purpose: resolve match type with DB-backed fallback before live inference. */
async function resolveMatchTypeWithFallback(params: {
  guildId: string | null;
  clanTag: string;
  opponentTag: string;
  warState: WarStateForSync;
  currentWarId?: number | string | null;
  currentWarStartTime?: Date | null;
  currentWarOpponentTag?: string | null;
  activeWarId?: number | string | null;
  activeWarStartTime?: Date | null;
  activeOpponentTag?: string | null;
  existingMatchType: "FWA" | "BL" | "MM" | "SKIP" | null | undefined;
  existingInferredMatchType?: boolean | null | undefined;
}): Promise<MatchTypeFallbackResolution> {
  const sameActiveWar =
    params.warState === "notInWar"
      ? true
      : compareActiveWarIdentities({
          persisted: {
            warId: params.currentWarId ?? null,
            warStartTime: params.currentWarStartTime ?? null,
            opponentTag: params.currentWarOpponentTag ?? null,
          },
          active: {
            warId: params.activeWarId ?? null,
            warStartTime: params.activeWarStartTime ?? null,
            opponentTag: params.activeOpponentTag ?? params.opponentTag,
          },
        }).sameWar;
  const currentResolution = resolveCurrentWarMatchTypeSignal({
    matchType: sameActiveWar ? (params.existingMatchType ?? null) : null,
    inferredMatchType: sameActiveWar
      ? (params.existingInferredMatchType ?? true)
      : true,
  });
  const lookupWarId =
    params.warState === "notInWar"
      ? (params.currentWarId ?? params.activeWarId ?? null)
      : (params.activeWarId ?? null);
  const lookupWarStartTime =
    params.warState === "notInWar"
      ? (params.currentWarStartTime ?? params.activeWarStartTime ?? null)
      : (params.activeWarStartTime ?? null);
  const lookupOpponentTag =
    params.warState === "notInWar"
      ? (params.currentWarOpponentTag ??
        params.activeOpponentTag ??
        params.opponentTag)
      : (params.activeOpponentTag ?? params.opponentTag);
  const hasWarIdentity =
    (lookupWarId !== null &&
      lookupWarId !== undefined &&
      Number.isFinite(Number(lookupWarId))) ||
    lookupWarStartTime instanceof Date;
  if (params.warState === "notInWar") {
    return {
      confirmedCurrent: currentResolution.confirmed,
      storedSync: hasWarIdentity
        ? await resolveMatchTypeFromStoredSync({
            guildId: params.guildId,
            clanTag: params.clanTag,
            opponentTag: lookupOpponentTag,
            warId: lookupWarId,
            warStartTime: lookupWarStartTime,
          })
        : null,
      unconfirmedCurrent: currentResolution.unconfirmed,
    };
  }
  return {
    confirmedCurrent: currentResolution.confirmed,
    storedSync: hasWarIdentity
      ? await resolveMatchTypeFromStoredSync({
          guildId: params.guildId,
          clanTag: params.clanTag,
          opponentTag: lookupOpponentTag,
          warId: lookupWarId,
          warStartTime: lookupWarStartTime,
        })
      : null,
    unconfirmedCurrent: currentResolution.unconfirmed,
  };
}

export const resolveMatchTypeWithFallbackForTest = resolveMatchTypeWithFallback;

/** Purpose: apply source-of-truth sync number over a scraped points snapshot. */
function applySourceSync(
  snapshot: PointsSnapshot,
  sourceSync: number | null,
): PointsSnapshot {
  if (sourceSync === null) return snapshot;
  return {
    ...snapshot,
    effectiveSync: sourceSync,
    syncMode: getSyncMode(sourceSync),
  };
}

type TrackedClanOpponentFallbackResult = {
  snapshot: PointsSnapshot | null;
  extractedOpponentTag: string | null;
  extractedOpponentName: string | null;
  currentForWar: boolean;
  normalizedWinnerBoxText: string | null;
};

function normalizeTrackedFallbackWinnerBoxText(
  text: string | null | undefined,
): string | null {
  if (!text) return null;
  if (hasWinnerBoxNotMarkedFwaSignal(text)) {
    return "Not marked as an FWA match.";
  }
  const normalized = text.trim();
  return normalized || null;
}

/** Purpose: materialize opponent validation snapshot from tracked-clan points page when opponent page is missing. */
function buildOpponentSnapshotFromTrackedClanFallback(params: {
  requestedOpponentTag: string;
  trackedClanTag: string;
  trackedSnapshot: PointsSnapshot | null;
}): TrackedClanOpponentFallbackResult {
  const requestedOpponentTag = normalizeTag(params.requestedOpponentTag);
  const trackedClanTag = normalizeTag(params.trackedClanTag);
  const trackedSnapshot = params.trackedSnapshot;
  const normalizedWinnerBoxText = normalizeTrackedFallbackWinnerBoxText(
    trackedSnapshot?.winnerBoxText ?? null,
  );

  if (!requestedOpponentTag || !trackedClanTag || !trackedSnapshot) {
    return {
      snapshot: null,
      extractedOpponentTag: null,
      extractedOpponentName: null,
      currentForWar: false,
      normalizedWinnerBoxText,
    };
  }

  const headerPrimaryTag = normalizeTag(
    String(trackedSnapshot.headerPrimaryTag ?? ""),
  );
  const headerOpponentTag = normalizeTag(
    String(trackedSnapshot.headerOpponentTag ?? ""),
  );
  let extractedOpponentTag: string | null = null;
  let extractedOpponentName: string | null = null;

  if (
    headerPrimaryTag &&
    headerPrimaryTag === trackedClanTag &&
    headerOpponentTag
  ) {
    extractedOpponentTag = headerOpponentTag;
    extractedOpponentName = sanitizeClanName(
      trackedSnapshot.headerOpponentName ?? null,
    );
  } else if (
    headerOpponentTag &&
    headerOpponentTag === trackedClanTag &&
    headerPrimaryTag
  ) {
    extractedOpponentTag = headerPrimaryTag;
    extractedOpponentName = sanitizeClanName(
      trackedSnapshot.headerPrimaryName ?? null,
    );
  }

  if (!extractedOpponentTag) {
    const winnerBoxTags = trackedSnapshot.winnerBoxTags
      .map((value) => normalizeTag(value))
      .filter((value): value is string => Boolean(value));
    const nonTrackedTag =
      winnerBoxTags.find((value) => value !== trackedClanTag) ?? null;
    if (nonTrackedTag) {
      extractedOpponentTag = nonTrackedTag;
    }
  }

  const currentForWar = extractedOpponentTag === requestedOpponentTag;
  const opponentBalance = deriveOpponentBalanceFromPrimarySnapshot(
    trackedSnapshot,
    trackedClanTag,
    requestedOpponentTag,
  );
  if (
    !currentForWar ||
    opponentBalance === null ||
    !Number.isFinite(opponentBalance)
  ) {
    return {
      snapshot: null,
      extractedOpponentTag,
      extractedOpponentName,
      currentForWar,
      normalizedWinnerBoxText,
    };
  }

  const winnerBoxTags = Array.from(
    new Set([
      ...trackedSnapshot.winnerBoxTags
        .map((value) => normalizeTag(value))
        .filter(Boolean),
      trackedClanTag,
      requestedOpponentTag,
    ]),
  );

  return {
    snapshot: {
      ...trackedSnapshot,
      tag: requestedOpponentTag,
      snapshotSource: "tracked_clan_fallback",
      lookupState: "clan_not_found",
      clanName: extractedOpponentName ?? trackedSnapshot.clanName ?? null,
      balance: Math.trunc(opponentBalance),
      activeFwa: null,
      notFound: true,
      fallbackCurrentForWar: true,
      fallbackExtractedOpponentTag: extractedOpponentTag,
      winnerBoxText: normalizedWinnerBoxText,
      winnerBoxTags,
      winnerBoxHasTag: true,
    },
    extractedOpponentTag,
    extractedOpponentName,
    currentForWar,
    normalizedWinnerBoxText,
  };
}

/** Purpose: align force-sync matchup-current evidence selection with /fwa match contract, including tracked fallback proof. */
function resolveForceSyncMatchupEvidence(input: {
  trackedClanTag: string;
  opponentTag: string;
  sourceSync: number | null;
  primarySnapshot: PointsSnapshot | null;
  directOpponentSnapshot: PointsSnapshot | null;
}): {
  opponentSnapshot: PointsSnapshot | null;
  siteCurrent: boolean;
  siteCurrentFromPrimary: boolean;
  usedTrackedFallback: boolean;
} {
  const normalizedOpponentTag = normalizeTag(input.opponentTag);
  if (!normalizedOpponentTag) {
    return {
      opponentSnapshot: input.directOpponentSnapshot ?? null,
      siteCurrent: false,
      siteCurrentFromPrimary: false,
      usedTrackedFallback: false,
    };
  }

  const siteCurrentFromPrimary = Boolean(
    input.primarySnapshot &&
    isPointsSiteUpdatedForOpponent(
      input.primarySnapshot,
      normalizedOpponentTag,
      input.sourceSync,
    ),
  );
  const directSiteCurrent = isPointsValidationCurrentForMatchup({
    primarySnapshot: input.primarySnapshot,
    opponentSnapshot: input.directOpponentSnapshot,
    opponentTag: normalizedOpponentTag,
    sourceSync: input.sourceSync,
  });
  if (directSiteCurrent) {
    return {
      opponentSnapshot: input.directOpponentSnapshot ?? null,
      siteCurrent: true,
      siteCurrentFromPrimary,
      usedTrackedFallback: false,
    };
  }

  const trackedFallback = buildOpponentSnapshotFromTrackedClanFallback({
    requestedOpponentTag: normalizedOpponentTag,
    trackedClanTag: input.trackedClanTag,
    trackedSnapshot: input.primarySnapshot,
  });
  const fallbackSnapshot = trackedFallback.snapshot;
  const fallbackSiteCurrent = isPointsValidationCurrentForMatchup({
    primarySnapshot: input.primarySnapshot,
    opponentSnapshot: fallbackSnapshot,
    opponentTag: normalizedOpponentTag,
    sourceSync: input.sourceSync,
  });
  if (fallbackSnapshot && fallbackSiteCurrent) {
    return {
      opponentSnapshot: fallbackSnapshot,
      siteCurrent: true,
      siteCurrentFromPrimary,
      usedTrackedFallback: true,
    };
  }

  return {
    opponentSnapshot: fallbackSnapshot ?? input.directOpponentSnapshot ?? null,
    siteCurrent: false,
    siteCurrentFromPrimary,
    usedTrackedFallback: false,
  };
}

type FreshMatchupEvidence = {
  primarySnapshot: PointsSnapshot;
  opponentSnapshot: PointsSnapshot | null;
  siteCurrent: boolean;
  siteCurrentFromPrimary: boolean;
  usedTrackedFallback: boolean;
};

/** Purpose: choose the manual-match freshness baseline immediately before the resolved current sync. */
function resolveManualMatchupFreshnessSourceSync(input: {
  sourceSync: number | null;
  resolvedCurrentSyncNum: number | null;
}): number | null {
  if (
    input.resolvedCurrentSyncNum !== null &&
    Number.isFinite(input.resolvedCurrentSyncNum)
  ) {
    const resolvedCurrentSyncNum = Math.trunc(input.resolvedCurrentSyncNum);
    if (resolvedCurrentSyncNum > 0) {
      return resolvedCurrentSyncNum - 1;
    }
  }
  return input.sourceSync;
}

export const resolveManualMatchupFreshnessSourceSyncForTest =
  resolveManualMatchupFreshnessSourceSync;

/** Purpose: fetch fresh points proof for manual match rendering before applying the strict currentness check. */
async function resolveFreshMatchupEvidence(input: {
  trackedClanTag: string;
  opponentTag: string;
  sourceSync: number | null;
  fetchClanPoints: (tag: string) => Promise<PointsSnapshot>;
}): Promise<FreshMatchupEvidence> {
  const primarySnapshot = await input.fetchClanPoints(input.trackedClanTag);
  const directOpponentSnapshot = input.opponentTag
    ? await input.fetchClanPoints(input.opponentTag).catch(() => null)
    : null;
  const evidence = resolveForceSyncMatchupEvidence({
    trackedClanTag: input.trackedClanTag,
    opponentTag: input.opponentTag,
    sourceSync: input.sourceSync,
    primarySnapshot,
    directOpponentSnapshot,
  });
  return {
    primarySnapshot,
    ...evidence,
  };
}

export const resolveFreshMatchupEvidenceForTest = resolveFreshMatchupEvidence;

type ActualSheetClanSnapshot = {
  totalWeight: string | null;
  weightCompo: string | null;
  weightDeltas: string | null;
  compoAdvice: string | null;
};

const ACTUAL_FIXED_LAYOUT_RANGE = "AllianceDashboard!A6:BE500";
const ACTUAL_COL_CLAN_TAG = 1; // B
const ACTUAL_COL_TOTAL_WEIGHT = 3; // D
const ACTUAL_COL_MISSING_WEIGHT = 20; // U
const ACTUAL_COL_TOTAL_PLAYERS = 21; // V
const ACTUAL_COL_BUCKET_START = 22; // W (was 21 / V)
const ACTUAL_COL_BUCKET_END = 27; // AB (was 26 / AA)
const ACTUAL_COL_ADJUSTMENT = 54; // BC (was 53 / BB)
const ACTUAL_COL_MODE = 56; // BE (was 55 / BD)
const ACTUAL_SHEET_CACHE_TTL_MS = 60 * 1000;

let actualSheetSnapshotCache: {
  snapshot: Map<string, ActualSheetClanSnapshot>;
  expiresAtMs: number;
} | null = null;

function normalizeTagBare(input: string): string {
  return normalizeTag(input).replace(/^#/, "");
}

async function readActualSheetSnapshotByTag(
  settings: SettingsService,
): Promise<Map<string, ActualSheetClanSnapshot>> {
  const sheets = new GoogleSheetsService(settings);
  const rows = await sheets.readLinkedValues(
    ACTUAL_FIXED_LAYOUT_RANGE,
    "actual",
  );
  const out = new Map<string, ActualSheetClanSnapshot>();
  for (const row of rows) {
    const mode = String(row[ACTUAL_COL_MODE] ?? "")
      .trim()
      .toUpperCase();
    if (mode !== "ACTUAL") continue;
    const clanTag = normalizeTagBare(String(row[ACTUAL_COL_CLAN_TAG] ?? ""));
    if (!clanTag) continue;
    const totalWeightRaw = String(row[ACTUAL_COL_TOTAL_WEIGHT] ?? "").trim();
    const missingRaw = String(row[ACTUAL_COL_MISSING_WEIGHT] ?? "").trim();
    const bucketValues = [
      String(row[ACTUAL_COL_BUCKET_START] ?? "").trim(),
      String(row[ACTUAL_COL_BUCKET_START + 1] ?? "").trim(),
      String(row[ACTUAL_COL_BUCKET_START + 2] ?? "").trim(),
      String(row[ACTUAL_COL_BUCKET_START + 3] ?? "").trim(),
      String(row[ACTUAL_COL_BUCKET_START + 4] ?? "").trim(),
      String(row[ACTUAL_COL_BUCKET_END] ?? "").trim(),
    ];
    const compoRaw = bucketValues
      .map((value, index) => {
        const label = ["TH18", "TH17", "TH16", "TH15", "TH14", "<=TH13"][index];
        return `${label}:${value || "0"}`;
      })
      .join(" | ");
    const weightDeltasRaw = `Missing:${missingRaw || "0"} | ${compoRaw}`;
    const adviceRaw = String(row[ACTUAL_COL_ADJUSTMENT] ?? "").trim();
    out.set(clanTag, {
      totalWeight: totalWeightRaw || null,
      weightCompo: compoRaw || null,
      weightDeltas: weightDeltasRaw || null,
      compoAdvice: adviceRaw || null,
    });
  }
  return out;
}

/** Purpose: cache ACTUAL sheet reads to keep /fwa match refreshes responsive. */
async function getActualSheetSnapshotCached(
  settings: SettingsService,
): Promise<Map<string, ActualSheetClanSnapshot>> {
  const now = Date.now();
  if (actualSheetSnapshotCache && actualSheetSnapshotCache.expiresAtMs > now) {
    return actualSheetSnapshotCache.snapshot;
  }
  const snapshot = await readActualSheetSnapshotByTag(settings);
  actualSheetSnapshotCache = {
    snapshot,
    expiresAtMs: now + ACTUAL_SHEET_CACHE_TTL_MS,
  };
  return snapshot;
}

function getHttpStatus(err: unknown): number | null {
  const status =
    (err as { status?: number } | null | undefined)?.status ??
    (err as { response?: { status?: number } } | null | undefined)?.response
      ?.status;
  return typeof status === "number" ? status : null;
}

type CurrentWarResult = Awaited<ReturnType<CoCService["getCurrentWar"]>>;
type WarLookupCache = Map<string, Promise<CurrentWarResult>>;

function getCurrentWarCached(
  cocService: CoCService,
  tag: string,
  warLookupCache?: WarLookupCache,
): Promise<CurrentWarResult> {
  const normalized = `#${normalizeTag(tag)}`;
  if (!warLookupCache) return cocService.getCurrentWar(normalized);
  const cached = warLookupCache.get(normalized);
  if (cached) return cached;
  const pending = cocService.getCurrentWar(normalized);
  warLookupCache.set(normalized, pending);
  return pending;
}

async function scrapeClanPoints(
  tag: string,
  reason: PointsApiFetchReason = "match_render",
  options?: {
    manualForceBypass?: boolean;
    caller?: PointsDirectFetchCaller;
  },
): Promise<PointsSnapshot> {
  const normalizedTag = normalizeTag(tag);
  const caller: PointsDirectFetchCaller = options?.caller ?? "command";
  const gateDecision = await pointsDirectFetchGate.evaluateFetchAccess({
    clanTag: normalizedTag,
    fetchReason: reason,
    caller,
    manualForceBypass: options?.manualForceBypass ?? false,
  });
  if (!gateDecision.allowed) {
    recordFetchEvent({
      namespace: "points",
      operation: "clan_points_fetch",
      source: "fallback_cache",
      detail: `tag=${normalizedTag} blocked=1 code=${gateDecision.decisionCode} reason=${reason} caller=${caller}`,
      status: "failure",
      errorCategory: "validation",
      errorCode: gateDecision.decisionCode,
    });
    throw new PointsDirectFetchBlockedError(gateDecision);
  }
  const url = buildPointsUrl(normalizedTag);
  const startedAtMs = Date.now();
  const response = await axios.get<string>(url, {
    timeout: 15000,
    responseType: "text",
    headers: POINTS_REQUEST_HEADERS,
    validateStatus: () => true,
  });
  if (response.status === 403) {
    recordFetchEvent({
      namespace: "points",
      operation: "clan_points_fetch",
      source: "web",
      detail: `tag=${normalizedTag} status=403 blocked=true reason=${reason}`,
      durationMs: Date.now() - startedAtMs,
      status: "failure",
      errorCategory: "permission",
      errorCode: "HTTP_403",
    });
    console.info(
      `[points-fetch] source=web tag=${normalizedTag} reason=${reason} status=403`,
    );
    throw { status: 403, message: "points site returned 403" };
  }
  if (response.status >= 400) {
    recordFetchEvent({
      namespace: "points",
      operation: "clan_points_fetch",
      source: "web",
      detail: `tag=${normalizedTag} status=${response.status} reason=${reason}`,
      durationMs: Date.now() - startedAtMs,
      status: "failure",
      errorCategory: response.status >= 500 ? "upstream_api" : "validation",
      errorCode: `HTTP_${response.status}`,
    });
    console.info(
      `[points-fetch] source=web tag=${normalizedTag} reason=${reason} status=${response.status}`,
    );
    throw {
      status: response.status,
      message: `points site returned ${response.status}`,
    };
  }
  recordFetchEvent({
    namespace: "points",
    operation: "clan_points_fetch",
    source: "web",
    detail: `tag=${normalizedTag} status=${response.status} reason=${reason}`,
    durationMs: Date.now() - startedAtMs,
    status: "success",
  });
  console.info(
    `[points-fetch] source=web tag=${normalizedTag} reason=${reason} status=${response.status}`,
  );

  const html = String(response.data ?? "");
  const balance = extractPointBalance(html);
  const plain = toPlainText(html);
  const topSection = extractTopSectionText(html);
  const topHeader = extractMatchupHeader(topSection);
  const activeFwa = extractActiveFwa(topSection, plain);
  const clanNameFromHeader =
    topHeader.primaryTag === normalizedTag
      ? topHeader.primaryName
      : topHeader.opponentTag === normalizedTag
        ? topHeader.opponentName
        : null;
  const clanName =
    clanNameFromHeader ??
    extractField(topSection, "Clan Name") ??
    extractField(plain, "Clan Name");
  const lookupState = classifyPointsLookupState(topSection, plain);
  const notFound = lookupState === "clan_not_found";
  const winnerBoxText = extractWinnerBoxText(html);
  const winnerBoxTags = extractTagsFromText(topSection || winnerBoxText || "");
  const winnerBoxSync =
    topHeader.syncNumber ??
    extractSyncNumber(topSection || winnerBoxText || "");
  const matchupBalances = extractMatchupBalances(
    topSection || winnerBoxText || "",
  );
  const winnerBoxHasTag = winnerBoxTags.includes(normalizedTag);
  const effectiveSync =
    winnerBoxSync === null
      ? null
      : winnerBoxHasTag
        ? winnerBoxSync
        : winnerBoxSync + 1;
  const syncMode = getSyncMode(effectiveSync);

  const fetchedAtMs = Date.now();
  await pointsDirectFetchGate
    .recordObservedPointValue({
      clanTag: normalizedTag,
      observedPoints: balance,
      nowMs: fetchedAtMs,
    })
    .catch(() => undefined);
  return {
    version: POINTS_CACHE_VERSION,
    tag: normalizedTag,
    url,
    snapshotSource: "direct",
    lookupState,
    balance,
    clanName,
    activeFwa,
    notFound,
    winnerBoxText,
    winnerBoxTags,
    winnerBoxSync,
    effectiveSync,
    syncMode,
    winnerBoxHasTag,
    headerPrimaryName: topHeader.primaryName,
    headerOpponentName: topHeader.opponentName,
    headerPrimaryTag: topHeader.primaryTag,
    headerOpponentTag: topHeader.opponentTag,
    headerPrimaryBalance: matchupBalances.primaryBalance,
    headerOpponentBalance: matchupBalances.opponentBalance,
    warEndMs: null,
    lastWarCheckAtMs: fetchedAtMs,
    fetchedAtMs,
    refreshedForWarEndMs: null,
  };
}

type ClanPointsFetchOptions = {
  requiredOpponentTag?: string | null;
  fetchReason?: PointsApiFetchReason;
  warScopedSnapshot?: PointsSnapshot | null;
  fallbackTrackedClanTag?: string | null;
  warContext?: PointsSnapshotRequestContext | null;
};

type WarScopedSyncReuseDbRow = WarScopedSyncReuseRow & {
  clanTag: string;
};

/** Purpose: bucket reusable sync rows by clan for O(1) lookup in match rendering loops. */
function groupWarScopedSyncRowsByClanTag(
  rows: WarScopedSyncReuseDbRow[],
): Map<string, WarScopedSyncReuseRow[]> {
  const grouped = new Map<string, WarScopedSyncReuseRow[]>();
  for (const row of rows) {
    const tag = normalizeTag(row.clanTag);
    const list = grouped.get(tag) ?? [];
    list.push({
      warId: row.warId ?? null,
      warStartTime: row.warStartTime,
      syncNum: row.syncNum,
      opponentTag: row.opponentTag,
      clanPoints: row.clanPoints,
      opponentPoints: row.opponentPoints,
      isFwa: row.isFwa ?? null,
      lastKnownMatchType: row.lastKnownMatchType ?? null,
      needsValidation: row.needsValidation,
      lastSuccessfulPointsApiFetchAt:
        row.lastSuccessfulPointsApiFetchAt ?? null,
      syncFetchedAt: row.syncFetchedAt,
    });
    grouped.set(tag, list);
  }
  return grouped;
}

/** Purpose: build a synthetic points snapshot from a validated war-scoped ClanPointsSync row. */
function buildPointsSnapshotFromWarScopedSyncRow(input: {
  clanTag: string;
  row: WarScopedSyncReuseRow;
}): PointsSnapshot {
  const clanTag = normalizeTag(input.clanTag);
  const opponentTag = normalizeTag(input.row.opponentTag);
  const fetchedAtMs =
    input.row.lastSuccessfulPointsApiFetchAt?.getTime?.() ??
    input.row.syncFetchedAt?.getTime?.() ??
    Date.now();
  const resolvedFetchedAtMs =
    Number.isFinite(fetchedAtMs) && fetchedAtMs > 0
      ? Math.trunc(fetchedAtMs)
      : Date.now();
  return {
    version: POINTS_CACHE_VERSION,
    tag: clanTag,
    url: buildPointsUrl(clanTag),
    snapshotSource: "direct",
    lookupState: "ok",
    balance: Math.trunc(input.row.clanPoints),
    clanName: null,
    activeFwa: input.row.isFwa ?? null,
    notFound: false,
    winnerBoxText: null,
    winnerBoxTags: [opponentTag, clanTag],
    winnerBoxSync: Math.trunc(input.row.syncNum),
    effectiveSync: Math.trunc(input.row.syncNum),
    syncMode: getSyncMode(Math.trunc(input.row.syncNum)),
    winnerBoxHasTag: true,
    headerPrimaryTag: clanTag,
    headerOpponentTag: opponentTag,
    headerPrimaryBalance: Math.trunc(input.row.clanPoints),
    headerOpponentBalance: Math.trunc(input.row.opponentPoints),
    warEndMs: null,
    lastWarCheckAtMs: resolvedFetchedAtMs,
    fetchedAtMs: resolvedFetchedAtMs,
    refreshedForWarEndMs: null,
  };
}

/** Purpose: select and materialize war-scoped persisted points for a clan, when eligible. */
function resolveWarScopedSnapshotForMatch(input: {
  rows: WarScopedSyncReuseRow[];
  clanTag: string;
  warId: string | null;
  warStartTime: Date | null;
  opponentTag: string;
  currentSyncNumber: number | null;
  sourceSyncNumber: number | null;
}): PointsSnapshot | null {
  const reusableRow = selectWarScopedReuseRow({
    rows: input.rows,
    warId: input.warId,
    warStartTime: input.warStartTime,
    opponentTag: input.opponentTag,
    currentSyncNumber: input.currentSyncNumber,
    sourceSyncNumber: input.sourceSyncNumber,
  });
  if (!reusableRow) return null;
  return buildPointsSnapshotFromWarScopedSyncRow({
    clanTag: input.clanTag,
    row: reusableRow,
  });
}

/** Purpose: load latest reusable persisted points snapshot for lock-blocked fetch fallbacks. */
async function getPersistedPointsSnapshotFallback(
  clanTag: string,
  requiredOpponentTag?: string | null,
  warContext?: PointsSnapshotRequestContext | null,
): Promise<PointsSnapshot | null> {
  const normalizedTag = normalizeTag(clanTag);
  const normalizedContext = normalizePointsSnapshotRequestContext(warContext);
  const normalizedOpponentTag = normalizeTag(
    String(requiredOpponentTag ?? normalizedContext?.opponentTag ?? ""),
  );
  if (normalizedOpponentTag && hasWarIdentity(normalizedContext)) {
    if (!normalizedContext?.guildId) return null;
    const warIdentityFilters = [
      normalizedContext.warStartTime
        ? { warStartTime: normalizedContext.warStartTime }
        : null,
      normalizedContext.warId
        ? { warId: String(normalizedContext.warId) }
        : null,
    ].filter(
      (clause): clause is NonNullable<typeof clause> => clause !== null,
    );
    if (warIdentityFilters.length === 0) return null;

    const rows = await prisma.clanPointsSync.findMany({
      where: {
        guildId: normalizedContext.guildId,
        clanTag: `#${normalizedTag}`,
        opponentTag: `#${normalizedOpponentTag}`,
        needsValidation: false,
        OR: warIdentityFilters,
      },
      select: {
        warId: true,
        warStartTime: true,
        syncNum: true,
        lastKnownSyncNumber: true,
        opponentTag: true,
        clanPoints: true,
        opponentPoints: true,
        isFwa: true,
        needsValidation: true,
        lastSuccessfulPointsApiFetchAt: true,
        syncFetchedAt: true,
      },
      orderBy: [
        { warStartTime: "desc" },
        { syncFetchedAt: "desc" },
        { updatedAt: "desc" },
      ],
    });
    const reusableRow = selectWarScopedReuseRow({
      rows,
      warId: normalizedContext.warId
        ? String(normalizedContext.warId)
        : null,
      warStartTime: normalizedContext.warStartTime ?? null,
      opponentTag: normalizedOpponentTag,
      currentSyncNumber: normalizedContext.currentSyncNumber ?? null,
      sourceSyncNumber: normalizedContext.sourceSyncNumber ?? null,
    });
    if (!reusableRow) return null;
    return buildPointsSnapshotFromWarScopedSyncRow({
      clanTag: normalizedTag,
      row: reusableRow,
    });
  }

  // Non-war callers retain the historical latest-row behavior. A scoped
  // matchup request without an established active identity must not turn a
  // historical row into current-war evidence.
  if (normalizedOpponentTag) return null;
  const row = await prisma.clanPointsSync.findFirst({
    where: {
      clanTag: `#${normalizedTag}`,
      needsValidation: false,
      ...(normalizedOpponentTag
        ? { opponentTag: `#${normalizedOpponentTag}` }
        : {}),
    },
    select: {
      warId: true,
      warStartTime: true,
      syncNum: true,
      lastKnownSyncNumber: true,
      opponentTag: true,
      clanPoints: true,
      opponentPoints: true,
      isFwa: true,
      needsValidation: true,
      lastSuccessfulPointsApiFetchAt: true,
      syncFetchedAt: true,
    },
    orderBy: [
      { warStartTime: "desc" },
      { syncFetchedAt: "desc" },
      { updatedAt: "desc" },
    ],
  });
  if (!row) return null;
  const snapshot = buildPointsSnapshotFromWarScopedSyncRow({
    clanTag: normalizedTag,
    row: {
      warId: row.warId ?? null,
      warStartTime: row.warStartTime,
      syncNum: row.syncNum,
      opponentTag: row.opponentTag,
      clanPoints: row.clanPoints,
      opponentPoints: row.opponentPoints,
      isFwa: row.isFwa ?? null,
      needsValidation: row.needsValidation,
      lastSuccessfulPointsApiFetchAt:
        row.lastSuccessfulPointsApiFetchAt ?? null,
      syncFetchedAt: row.syncFetchedAt,
    },
  });
  return snapshot;
}

/** Purpose: determine whether a points snapshot proves the requested opponent matchup. */
type PointsSnapshotMatchupEligibility =
  | "matchup_current"
  | "clan_not_found"
  | "mismatched";

/** Purpose: classify whether a snapshot can satisfy a requested matchup without treating not-found as matchup proof. */
function classifyPointsSnapshotMatchup(
  snapshot: PointsSnapshot | null,
  requiredOpponentTag?: string | null,
): PointsSnapshotMatchupEligibility {
  const normalizedOpponentTag = normalizeTag(
    String(requiredOpponentTag ?? ""),
  );
  if (!normalizedOpponentTag) return "matchup_current";
  if (snapshot === null) return "mismatched";
  if (
    snapshot.snapshotSource === "direct" &&
    snapshot.lookupState === "clan_not_found" &&
    snapshot.notFound === true
  ) {
    return "clan_not_found";
  }
  if (!isPointsSiteUpdatedForOpponent(snapshot, normalizedOpponentTag, null)) {
    return "mismatched";
  }

  const snapshotTag = normalizeTag(snapshot.tag);
  const headerPrimaryTag = normalizeTag(
    String(snapshot.headerPrimaryTag ?? ""),
  );
  const headerOpponentTag = normalizeTag(
    String(snapshot.headerOpponentTag ?? ""),
  );
  if (!headerPrimaryTag || !headerOpponentTag || !snapshotTag) {
    return "matchup_current";
  }
  return (
    (headerPrimaryTag === snapshotTag &&
      headerOpponentTag === normalizedOpponentTag) ||
    (headerOpponentTag === snapshotTag &&
      headerPrimaryTag === normalizedOpponentTag)
  )
    ? "matchup_current"
    : "mismatched";
}

/** Purpose: determine whether a points snapshot can be reused for the requested opponent. */
function isPointsSnapshotEligibleForOpponent(
  snapshot: PointsSnapshot | null,
  requiredOpponentTag?: string | null,
): boolean {
  return classifyPointsSnapshotMatchup(snapshot, requiredOpponentTag) !==
    "mismatched";
}

/** Purpose: normalize the active-war and sync context attached to a points request. */
function normalizePointsSnapshotRequestContext(
  context?: PointsSnapshotRequestContext | null,
): PointsSnapshotRequestContext | null {
  if (!context) return null;
  const warId =
    context.warId !== null &&
    context.warId !== undefined &&
    String(context.warId).trim().length > 0
      ? String(context.warId).trim()
      : null;
  const warStartTime =
    context.warStartTime instanceof Date &&
    Number.isFinite(context.warStartTime.getTime())
      ? context.warStartTime
      : null;
  const opponentTag = normalizeTag(String(context.opponentTag ?? "")) || null;
  const toSync = (value: number | null | undefined): number | null =>
    value !== null && value !== undefined && Number.isFinite(value)
      ? Math.trunc(value)
      : null;
  return {
    guildId: context.guildId?.trim() || null,
    warId,
    warStartTime,
    opponentTag,
    currentSyncNumber: toSync(context.currentSyncNumber),
    sourceSyncNumber: toSync(context.sourceSyncNumber),
  };
}

/** Purpose: require an established active-war identity before using persisted matchup history. */
function hasWarIdentity(
  context: PointsSnapshotRequestContext | null | undefined,
): boolean {
  return Boolean(context?.warStartTime || context?.warId);
}

/** Purpose: compare war identity using the same start-time-first, war-ID fallback used by persisted reuse. */
function isSamePointsWarContext(
  stored: PointsSnapshotRequestContext | null | undefined,
  requested: PointsSnapshotRequestContext | null | undefined,
): boolean {
  if (!stored || !requested) return false;
  if (stored.warStartTime && requested.warStartTime) {
    return stored.warStartTime.getTime() === requested.warStartTime.getTime();
  }
  if (stored.warId && requested.warId) {
    return stored.warId === requested.warId;
  }
  return false;
}

/** Purpose: use only sync evidence present in a raw points snapshot for active-war cache reuse. */
function isPointsSnapshotSyncCompatible(
  snapshot: PointsSnapshot,
  context: PointsSnapshotRequestContext,
): boolean {
  const observedSync =
    snapshot.winnerBoxSync !== null &&
    snapshot.winnerBoxSync !== undefined &&
    Number.isFinite(snapshot.winnerBoxSync)
      ? Math.trunc(snapshot.winnerBoxSync)
      : snapshot.effectiveSync !== null &&
          snapshot.effectiveSync !== undefined &&
          Number.isFinite(snapshot.effectiveSync)
        ? Math.trunc(snapshot.effectiveSync)
        : null;
  if (context.currentSyncNumber !== null && context.currentSyncNumber !== undefined) {
    return observedSync === context.currentSyncNumber;
  }
  return (
    observedSync !== null &&
    context.sourceSyncNumber !== null &&
    context.sourceSyncNumber !== undefined &&
    observedSync > context.sourceSyncNumber
  );
}

/** Purpose: validate matchup, war identity, and sync before reusing any cached snapshot. */
function isPointsSnapshotEligibleForRequest(input: {
  snapshot: PointsSnapshot | null;
  requiredOpponentTag?: string | null;
  warContext?: PointsSnapshotRequestContext | null;
  storedContext?: PointsSnapshotRequestContext | null;
  allowFreshNotFound?: boolean;
}): boolean {
  const context = normalizePointsSnapshotRequestContext(input.warContext);
  const scopedRequest = input.warContext !== null && input.warContext !== undefined;
  const requiredOpponentTag = normalizeTag(
    String(input.requiredOpponentTag ?? context?.opponentTag ?? ""),
  );
  const matchup = classifyPointsSnapshotMatchup(
    input.snapshot,
    requiredOpponentTag,
  );
  if (matchup === "mismatched") return false;
  if (!context) return true;
  // A supplied context with no active-war identity is still scoped. Only a
  // fresh direct not-found fetch may proceed without historical provenance;
  // cached and stale reuse must fail closed.
  if (!hasWarIdentity(context)) {
    return (
      scopedRequest &&
      input.storedContext === undefined &&
      input.allowFreshNotFound === true &&
      matchup === "clan_not_found"
    );
  }
  // A scoped cache/stale entry created by an unscoped points read has no
  // provenance tying it to this active war.
  if (scopedRequest && input.storedContext === null) return false;
  if (
    input.storedContext &&
    (!isSamePointsWarContext(input.storedContext, context) ||
      (normalizeTag(String(input.storedContext.opponentTag ?? "")) &&
        requiredOpponentTag &&
        normalizeTag(String(input.storedContext.opponentTag ?? "")) !==
          requiredOpponentTag) ||
      (context?.currentSyncNumber !== null &&
        context?.currentSyncNumber !== undefined &&
        input.storedContext.currentSyncNumber !== context.currentSyncNumber) ||
      (context?.currentSyncNumber === null &&
        context?.sourceSyncNumber !== null &&
        context?.sourceSyncNumber !== undefined &&
        input.storedContext.currentSyncNumber === null &&
        input.storedContext.sourceSyncNumber !== context.sourceSyncNumber))
  ) {
    return false;
  }
  // A direct fetch may prove that the requested page is absent without
  // carrying war/sync tags. Reused not-found evidence must still be scoped to
  // the active war and compatible sync before it can influence inference.
  if (matchup === "clan_not_found") {
    if (
      input.storedContext &&
      context.currentSyncNumber === null &&
      context.sourceSyncNumber !== null &&
      context.sourceSyncNumber !== undefined &&
      input.storedContext.currentSyncNumber !== null &&
      input.storedContext.currentSyncNumber !== undefined &&
      input.storedContext.currentSyncNumber <= context.sourceSyncNumber
    ) {
      return false;
    }
    return input.allowFreshNotFound === true || input.storedContext != null;
  }
  return (
    input.snapshot !== null &&
    isPointsSnapshotSyncCompatible(input.snapshot, context)
  );
}

/** Purpose: reject a successfully fetched snapshot that does not prove the requested matchup before caching it. */
function validateFetchedPointsSnapshot(
  snapshot: PointsSnapshot,
  clanTag: string,
  requiredOpponentTag: string,
  warContext?: PointsSnapshotRequestContext | null,
): PointsSnapshot {
  const eligibility = classifyPointsSnapshotMatchup(
    snapshot,
    requiredOpponentTag,
  );
  if (
    eligibility !== "mismatched" &&
    isPointsSnapshotEligibleForRequest({
      snapshot,
      requiredOpponentTag,
      warContext,
      allowFreshNotFound: true,
    })
  ) {
    return snapshot;
  }
  const rejectionCode =
    eligibility === "mismatched" ? "MATCHUP_MISMATCH" : "WAR_SYNC_MISMATCH";
  recordFetchEvent({
    namespace: "points",
    operation: "clan_points_snapshot",
    source: "web",
    detail: `tag=${clanTag} required_opponent=${requiredOpponentTag} rejected=${rejectionCode.toLowerCase()}`,
    status: "failure",
    errorCategory: "validation",
    errorCode: rejectionCode,
  });
  console.info(
    `[points-fetch] source=web tag=${clanTag} required_opponent=${requiredOpponentTag} rejected=${rejectionCode.toLowerCase()}`,
  );
  throw new Error(
    eligibility === "mismatched"
      ? `Points snapshot for #${clanTag} did not prove opponent #${requiredOpponentTag}.`
      : `Points snapshot for #${clanTag} did not prove the active war sync for opponent #${requiredOpponentTag}.`,
  );
}

/** Purpose: suppress balances unless the points snapshots prove the current matchup. */
function resolveCurrentMatchupBalance(
  snapshot: Pick<PointsSnapshot, "balance"> | null,
  siteCurrent: boolean,
): number | null {
  if (
    !siteCurrent ||
    snapshot === null ||
    snapshot.balance === null ||
    !Number.isFinite(snapshot.balance)
  ) {
    return null;
  }
  return Math.trunc(snapshot.balance);
}

/** Purpose: preserve CurrentWar point materialization only for a proven same-war row. */
function canPreserveCurrentWarPointsForActiveWar(input: {
  currentWar: {
    warId?: string | number | null;
    startTime?: Date | null;
    opponentTag?: string | null;
  } | null | undefined;
  activeWarId: string | number | null;
  activeWarStartTime: Date | null;
  activeOpponentTag: string | null;
}): boolean {
  if (
    !input.currentWar ||
    !(input.currentWar.startTime instanceof Date) ||
    !input.activeWarStartTime ||
    !input.activeOpponentTag
  ) {
    return false;
  }
  return compareActiveWarIdentities({
    persisted: {
      warId: input.currentWar.warId ?? null,
      warStartTime: input.currentWar.startTime,
      opponentTag: input.currentWar.opponentTag ?? null,
    },
    active: {
      warId: input.activeWarId,
      warStartTime: input.activeWarStartTime,
      opponentTag: input.activeOpponentTag,
    },
  }).sameWar;
}

/** Purpose: build the CurrentWar point write without allowing unavailable evidence to erase a proven same-war value. */
function buildCurrentWarPointsUpdate(input: {
  currentWar: {
    warId?: string | number | null;
    startTime?: Date | null;
    opponentTag?: string | null;
  } | null | undefined;
  activeWarId: string | number | null;
  activeWarStartTime: Date | null;
  activeOpponentTag: string | null;
  currentPrimaryBalance: number | null;
  currentOpponentBalance: number | null;
}): {
  fwaPoints: number | null | undefined;
  opponentFwaPoints: number | null | undefined;
  warStartFwaPoints: { set: number } | undefined;
} {
  const preserveCurrentWarPoints =
    input.currentPrimaryBalance === null &&
    input.currentOpponentBalance === null &&
    canPreserveCurrentWarPointsForActiveWar(input);
  return {
    fwaPoints: preserveCurrentWarPoints ? undefined : input.currentPrimaryBalance,
    opponentFwaPoints: preserveCurrentWarPoints
      ? undefined
      : input.currentOpponentBalance,
    warStartFwaPoints: preserveCurrentWarPoints
      ? undefined
      : input.currentPrimaryBalance !== null
        ? { set: input.currentPrimaryBalance }
        : undefined,
  };
}

/** Purpose: retain already-loaded same-war balances for diagnostics after a resolver read failure. */
function resolveFwaStoredParticipantEvidence(input: {
  currentWar: {
    warId?: string | number | null;
    startTime?: Date | null;
    opponentTag?: string | null;
    fwaPoints?: number | null;
    opponentFwaPoints?: number | null;
  } | null | undefined;
  activeWarId: string | number | null;
  activeWarStartTime: Date | null;
  activeOpponentTag: string | null;
  sameWarSyncRow: WarScopedSyncReuseRow | null;
}): {
  clan: FwaStoredParticipantEvidence;
  opponent: FwaStoredParticipantEvidence;
} {
  const empty = (): FwaStoredParticipantEvidence => ({
    balance: null,
    label: null,
  });
  const clan = empty();
  const opponent = empty();
  const isFiniteBalance = (value: number | null | undefined): value is number =>
    value !== null && value !== undefined && Number.isFinite(Number(value));

  if (
    canPreserveCurrentWarPointsForActiveWar({
      currentWar: input.currentWar,
      activeWarId: input.activeWarId,
      activeWarStartTime: input.activeWarStartTime,
      activeOpponentTag: input.activeOpponentTag,
    })
  ) {
    if (isFiniteBalance(input.currentWar?.fwaPoints)) {
      clan.balance = Math.trunc(Number(input.currentWar.fwaPoints));
      clan.label = "Last known, stored CurrentWar";
    }
    if (isFiniteBalance(input.currentWar?.opponentFwaPoints)) {
      opponent.balance = Math.trunc(Number(input.currentWar.opponentFwaPoints));
      opponent.label = "Last known, stored CurrentWar";
    }
  }

  const row = input.sameWarSyncRow;
  if (row && !row.needsValidation) {
    const syncLabel = Number.isFinite(Number(row.syncNum))
      ? `, sync #${Math.trunc(Number(row.syncNum))}`
      : "";
    if (clan.balance === null && isFiniteBalance(row.clanPoints)) {
      clan.balance = Math.trunc(Number(row.clanPoints));
      clan.label = `Last known, stored ClanPointsSync${syncLabel}`;
    }
    if (opponent.balance === null && isFiniteBalance(row.opponentPoints)) {
      opponent.balance = Math.trunc(Number(row.opponentPoints));
      opponent.label = `Last known, stored ClanPointsSync${syncLabel}`;
    }
  }

  return { clan, opponent };
}

/** Purpose: preserve explicit opponent-not-found handling by deriving a proven snapshot from the tracked clan page. */
async function resolveTrackedClanFallbackSnapshot(input: {
  settings: SettingsService;
  cocService: CoCService;
  requestedClanTag: string;
  sourceSync: number | null;
  warLookupCache?: WarLookupCache;
  reason: PointsApiFetchReason;
  fallbackTrackedClanTag?: string | null;
  warContext?: PointsSnapshotRequestContext | null;
  snapshot: PointsSnapshot;
}): Promise<PointsSnapshot> {
  const fallbackTrackedClanTag = normalizeTag(
    String(input.fallbackTrackedClanTag ?? ""),
  );
  if (
    !input.snapshot.notFound ||
    !fallbackTrackedClanTag ||
    fallbackTrackedClanTag === input.requestedClanTag
  ) {
    return input.snapshot;
  }

  const trackedSnapshot = await getClanPointsCached(
    input.settings,
    input.cocService,
    fallbackTrackedClanTag,
    input.sourceSync,
    input.warLookupCache,
    {
      fetchReason: input.reason,
      warContext: input.warContext
        ? {
            ...input.warContext,
            opponentTag: input.requestedClanTag,
          }
        : null,
    },
  ).catch(() => null);
  const fallback = buildOpponentSnapshotFromTrackedClanFallback({
    requestedOpponentTag: input.requestedClanTag,
    trackedClanTag: fallbackTrackedClanTag,
    trackedSnapshot,
  });
  console.info(
    `[fwa-points-fallback] path=tracked_clan_page requested=#${input.requestedClanTag} tracked=#${fallbackTrackedClanTag} extracted_opponent=${fallback.extractedOpponentTag ? `#${fallback.extractedOpponentTag}` : "unknown"} current=${fallback.currentForWar ? "1" : "0"} applied=${fallback.snapshot ? "1" : "0"}`,
  );
  if (!fallback.snapshot) {
    recordFetchEvent({
      namespace: "points",
      operation: "clan_points_snapshot",
      source: "fallback_cache",
      detail: `tag=${input.requestedClanTag} reason=${input.reason} fallback=tracked_clan_page current=0`,
    });
    return input.snapshot;
  }

  recordFetchEvent({
    namespace: "points",
    operation: "clan_points_snapshot",
    source: "fallback_cache",
    detail: `tag=${input.requestedClanTag} reason=${input.reason} fallback=tracked_clan_page current=1`,
  });
  return fallback.snapshot;
}

/** Purpose: keep concurrent points fetch reuse isolated to the requested matchup. */
function buildPointsSnapshotRequestKey(
  clanTag: string,
  requiredOpponentTag?: string | null,
  warContext?: PointsSnapshotRequestContext | null,
): string {
  const context = normalizePointsSnapshotRequestContext(warContext);
  const normalizedOpponentTag = normalizeTag(
    String(requiredOpponentTag ?? context?.opponentTag ?? ""),
  );
  const warStart = context?.warStartTime?.getTime() ?? "";
  const sourceSync =
    context?.currentSyncNumber === null ||
    context?.currentSyncNumber === undefined
      ? context?.sourceSyncNumber ?? ""
      : "";
  return `${normalizeTag(clanTag)}|opponent=${normalizedOpponentTag}|guild=${context?.guildId ?? ""}|war=${context?.warId ?? ""}|start=${warStart}|current=${context?.currentSyncNumber ?? ""}|source=${sourceSync}`;
}

async function getClanPointsCached(
  _settings: SettingsService,
  _cocService: CoCService,
  tag: string,
  sourceSync: number | null,
  _warLookupCache?: WarLookupCache,
  options?: ClanPointsFetchOptions,
): Promise<PointsSnapshot> {
  const normalizedTag = normalizeTag(tag);
  const reason = options?.fetchReason ?? "match_render";
  const now = Date.now();
  const warContext = normalizePointsSnapshotRequestContext(
    options?.warContext,
  );
  const requiredOpponentTag = normalizeTag(
    String(options?.requiredOpponentTag ?? warContext?.opponentTag ?? ""),
  );
  const cached = pointsSnapshotCache.get(normalizedTag);
  if (
    cached &&
    cached.expiresAtMs > now &&
    isPointsSnapshotEligibleForRequest({
      snapshot: cached.snapshot,
      requiredOpponentTag,
      warContext: options?.warContext,
      storedContext: cached.requestContext ?? null,
    })
  ) {
    recordFetchEvent({
      namespace: "points",
      operation: "clan_points_snapshot",
      source: "cache_hit",
      detail: `tag=${normalizedTag} reason=${reason}`,
    });
    return applySourceSync(cached.snapshot, sourceSync);
  }

  const warScopedSnapshotRaw = options?.warScopedSnapshot ?? null;
  const warScopedSnapshot =
    warScopedSnapshotRaw &&
    isPointsSnapshotEligibleForRequest({
      snapshot: warScopedSnapshotRaw,
      requiredOpponentTag,
      warContext: options?.warContext,
      storedContext: warContext,
    })
      ? warScopedSnapshotRaw
      : null;
  if (warScopedSnapshot) {
    recordFetchEvent({
      namespace: "points",
      operation: "clan_points_snapshot",
      source: "cache_hit",
      detail: `tag=${normalizedTag} reason=${reason} reuse=war_scoped_persisted`,
    });
    pointsSnapshotCache.set(normalizedTag, {
      snapshot: warScopedSnapshot,
      expiresAtMs: now + POINTS_SNAPSHOT_CACHE_TTL_MS,
      requestContext: warContext,
    });
    console.info(
      `[points-fetch] source=persisted tag=${normalizedTag} reason=${reason} reuse=war_scoped_persisted`,
    );
    return applySourceSync(warScopedSnapshot, sourceSync);
  }

  const requestKey = buildPointsSnapshotRequestKey(
    normalizedTag,
    requiredOpponentTag,
    warContext,
  );
  const existingPending = pointsSnapshotInFlight.get(requestKey);
  if (existingPending) {
    recordFetchEvent({
      namespace: "points",
      operation: "clan_points_snapshot",
      source: "fallback_cache",
      detail: `tag=${normalizedTag} reason=${reason}`,
    });
    const snapshot = validateFetchedPointsSnapshot(
      await existingPending,
      normalizedTag,
      requiredOpponentTag,
      warContext,
    );
    const resolvedSnapshot = await resolveTrackedClanFallbackSnapshot({
      settings: _settings,
      cocService: _cocService,
      requestedClanTag: normalizedTag,
      sourceSync,
      warLookupCache: _warLookupCache,
      reason,
      fallbackTrackedClanTag: options?.fallbackTrackedClanTag,
      warContext,
      snapshot,
    });
    if (resolvedSnapshot !== snapshot) {
      pointsSnapshotCache.set(normalizedTag, {
        snapshot: resolvedSnapshot,
        expiresAtMs: Date.now() + POINTS_SNAPSHOT_CACHE_TTL_MS,
        requestContext: warContext,
      });
    }
    return applySourceSync(resolvedSnapshot, sourceSync);
  }

  recordFetchEvent({
    namespace: "points",
    operation: "clan_points_snapshot",
    source: "cache_miss",
    detail: `tag=${normalizedTag} reason=${reason}`,
  });
  const pending = scrapeClanPoints(normalizedTag, reason)
    .then((snapshot) => {
      const validatedSnapshot = validateFetchedPointsSnapshot(
        snapshot,
        normalizedTag,
        requiredOpponentTag,
        warContext,
      );
      pointsSnapshotCache.set(normalizedTag, {
        snapshot: validatedSnapshot,
        expiresAtMs: Date.now() + POINTS_SNAPSHOT_CACHE_TTL_MS,
        requestContext: warContext,
      });
      return validatedSnapshot;
    })
    .catch(async (err) => {
      if (!isPointsDirectFetchBlockedError(err)) throw err;

      const staleSnapshot =
        pointsSnapshotCache.get(normalizedTag)?.snapshot ?? null;
      if (
        staleSnapshot &&
        isPointsSnapshotEligibleForRequest({
          snapshot: staleSnapshot,
          requiredOpponentTag,
          warContext: options?.warContext,
          storedContext:
            pointsSnapshotCache.get(normalizedTag)?.requestContext ?? null,
        })
      ) {
        pointsSnapshotCache.set(normalizedTag, {
          snapshot: staleSnapshot,
          expiresAtMs: Date.now() + POINTS_SNAPSHOT_CACHE_TTL_MS,
          requestContext: warContext,
        });
        recordFetchEvent({
          namespace: "points",
          operation: "clan_points_snapshot",
          source: "fallback_cache",
          detail: `tag=${normalizedTag} reason=${reason} fallback=stale_cache code=${err.decision.decisionCode}`,
        });
        console.info(
          `[points-lock] fallback_used clan=#${normalizedTag} reason=${reason} fallback=stale_cache code=${err.decision.decisionCode}`,
        );
        return staleSnapshot;
      }

      const persistedSnapshot = await getPersistedPointsSnapshotFallback(
        normalizedTag,
        requiredOpponentTag || null,
        warContext,
      );
      if (persistedSnapshot) {
        pointsSnapshotCache.set(normalizedTag, {
          snapshot: persistedSnapshot,
          expiresAtMs: Date.now() + POINTS_SNAPSHOT_CACHE_TTL_MS,
          requestContext: warContext,
        });
        recordFetchEvent({
          namespace: "points",
          operation: "clan_points_snapshot",
          source: "fallback_cache",
          detail: `tag=${normalizedTag} reason=${reason} fallback=persisted_sync code=${err.decision.decisionCode}`,
        });
        console.info(
          `[points-lock] fallback_used clan=#${normalizedTag} reason=${reason} fallback=persisted_sync code=${err.decision.decisionCode}`,
        );
        return persistedSnapshot;
      }

      console.info(
        `[points-lock] fallback_miss clan=#${normalizedTag} reason=${reason} code=${err.decision.decisionCode}`,
      );
      throw err;
    })
    .finally(() => {
      pointsSnapshotInFlight.delete(requestKey);
    });
  pointsSnapshotInFlight.set(requestKey, pending);
  let snapshot = await pending;
  const resolvedSnapshot = await resolveTrackedClanFallbackSnapshot({
    settings: _settings,
    cocService: _cocService,
    requestedClanTag: normalizedTag,
    sourceSync,
    warLookupCache: _warLookupCache,
    reason,
    fallbackTrackedClanTag: options?.fallbackTrackedClanTag,
    warContext,
    snapshot,
  });
  if (resolvedSnapshot !== snapshot) {
    snapshot = resolvedSnapshot;
    pointsSnapshotCache.set(normalizedTag, {
      snapshot,
      expiresAtMs: Date.now() + POINTS_SNAPSHOT_CACHE_TTL_MS,
      requestContext: warContext,
    });
  }
  return applySourceSync(snapshot, sourceSync);
}

export async function getPointsSnapshotForClan(
  cocService: CoCService,
  tag: string,
): Promise<PointsSnapshot> {
  const settings = new SettingsService();
  const sourceSync = await getSourceOfTruthSync(settings, null);
  return getClanPointsCached(settings, cocService, tag, sourceSync);
}

function deriveProjectedOutcome(
  clanTag: string,
  opponentTag: string,
  clanPoints: number | null,
  opponentPoints: number | null,
  syncNumber: number | null,
): "WIN" | "LOSE" | null {
  return deriveFwaProjectedOutcomeFromPreparedSync({
    clanTag,
    opponentTag,
    clanPoints,
    opponentPoints,
    syncNum: syncNumber,
  });
}

type SafeFwaPointsProjection = {
  clanBalance: number;
  opponentBalance: number;
  syncNumber?: number;
  estimated: boolean;
};

type FwaPointsParticipantDisplayKind =
  | "current"
  | "estimated"
  | "persisted"
  | "last_known"
  | "unavailable";

type FwaPointsParticipantDisplay = {
  balance: number | null;
  kind: FwaPointsParticipantDisplayKind;
  label: string | null;
  anchorSyncNumber: number | null;
};

type FwaStoredParticipantEvidence = {
  balance: number | null;
  label: string | null;
};

type FwaPointsMatchupEvidence = {
  matchup: ResolvedFwaPointsMatchup;
  safeProjection: SafeFwaPointsProjection | null;
};

type FwaPointsProjectionInput = {
  guildId: string | null;
  clanTag: string;
  opponentTag: string;
  activeWar: {
    trackedClanTag: string;
    warId: string | number | null;
    warStartTime: Date;
    prepStartTime?: Date | null;
    syncNumber: number | null;
    matchType: "FWA" | "BL" | "MM" | "SKIP" | null;
    inferredMatchType: boolean | null;
    warState: "preparation" | "inWar" | "notInWar";
  };
  resolver?: Pick<PointsEstimateResolverService, "resolveMatchup">;
};

function toFiniteDisplayBalance(value: number | null): number | null {
  return value !== null && Number.isFinite(value) ? Math.trunc(value) : null;
}

function resolveFwaParticipantDisplay(input: {
  currentBalance: number | null;
  result: PointsEstimateResult | null;
  siteUpdatedForAlert: boolean;
  activeSyncNumber: number | null;
  storedEvidence?: FwaStoredParticipantEvidence | null;
}): FwaPointsParticipantDisplay {
  const currentBalance = toFiniteDisplayBalance(input.currentBalance);
  if (input.siteUpdatedForAlert && currentBalance !== null) {
    return {
      balance: currentBalance,
      kind: "current",
      label: null,
      anchorSyncNumber: null,
    };
  }

  const resultBalance = toFiniteDisplayBalance(input.result?.balance ?? null);
  const anchorSyncNumber =
    input.result?.baseline?.syncNumber ??
    input.result?.provenance?.syncNumber ??
    null;
  const resultSyncNumber = input.result?.syncNumber ?? null;
  const syncAligned =
    input.activeSyncNumber !== null &&
    resultSyncNumber !== null &&
    resultSyncNumber === input.activeSyncNumber;
  if (
    input.result &&
    resultBalance !== null &&
    input.result.projectionSafe === true &&
    input.result.coverage === "complete_reconstruction" &&
    syncAligned
  ) {
    const estimated = input.result.isEstimate === true;
    return {
      balance: resultBalance,
      kind: estimated ? "estimated" : "persisted",
      label: estimated ? "Estimated" : "Persisted",
      anchorSyncNumber,
    };
  }

  if (
    input.result &&
    resultBalance !== null &&
    input.result.coverage === "last_known_unresolved_history"
  ) {
    const syncLimitation =
      input.activeSyncNumber === null
        ? "active sync unresolved"
        : resultSyncNumber !== null && resultSyncNumber !== input.activeSyncNumber
          ? `sync conflict (#${resultSyncNumber} vs active #${input.activeSyncNumber})`
          : "history incomplete";
    return {
      balance: resultBalance,
      kind: "last_known",
      label: `Last known, ${syncLimitation}${anchorSyncNumber !== null ? `, anchor sync #${anchorSyncNumber}` : ""}`,
      anchorSyncNumber,
    };
  }

  if (input.result && resultBalance !== null) {
    const syncLimitation =
      input.activeSyncNumber === null
        ? "active sync unresolved"
        : resultSyncNumber !== null && resultSyncNumber !== input.activeSyncNumber
          ? `sync conflict (#${resultSyncNumber} vs active #${input.activeSyncNumber})`
          : "projection not safe";
    return {
      balance: resultBalance,
      kind: "last_known",
      label: `Last known, ${syncLimitation}${anchorSyncNumber !== null ? `, anchor sync #${anchorSyncNumber}` : ""}`,
      anchorSyncNumber,
    };
  }

  const storedBalance = toFiniteDisplayBalance(
    input.storedEvidence?.balance ?? null,
  );
  if (storedBalance !== null) {
    return {
      balance: storedBalance,
      kind: "last_known",
      label: input.storedEvidence?.label ?? "Last known, diagnostic",
      anchorSyncNumber: null,
    };
  }

  return {
    balance: null,
    kind: "unavailable",
    label: null,
    anchorSyncNumber,
  };
}

function formatFwaParticipantDisplay(
  name: string,
  participant: FwaPointsParticipantDisplay,
): string {
  if (participant.balance === null) {
    return `${name}: unavailable`;
  }
  return participant.label
    ? `${name}: ${participant.balance} (${participant.label})`
    : `${name}: ${participant.balance}`;
}

function hasFiniteFwaBalance(
  participant: FwaPointsParticipantDisplay,
): boolean {
  return participant.balance !== null && Number.isFinite(participant.balance);
}

async function resolveFwaPointsMatchupEvidence(
  input: FwaPointsProjectionInput,
): Promise<FwaPointsMatchupEvidence | null> {
  if (
    !input.guildId ||
    input.activeWar.matchType !== "FWA"
  ) {
    return null;
  }

  const matchup = await (input.resolver ?? pointsEstimateResolver).resolveMatchup({
    guildId: input.guildId,
    clanTag: input.clanTag,
    activeWar: {
      trackedClanTag: input.activeWar.trackedClanTag,
      warId: input.activeWar.warId,
      warStartTime: input.activeWar.warStartTime,
      prepStartTime: input.activeWar.prepStartTime ?? null,
      opponentTag: input.opponentTag,
      syncNumber: input.activeWar.syncNumber,
      matchType: input.activeWar.matchType,
      inferredMatchType: input.activeWar.inferredMatchType,
      warState: input.activeWar.warState,
    },
  });
  return {
    matchup,
    safeProjection:
      input.activeWar.syncNumber === null
        ? null
        : resolveSafeFwaPointsProjectionFromMatchup({
            matchup,
            syncNumber: input.activeWar.syncNumber,
          }),
  };
}

/** Purpose: preserve CurrentWar lifecycle state while keeping estimates display-only. */
function resolveCurrentWarOutcomeForPersistence(input: {
  displayOnlyProjection: boolean;
  liveExpectedOutcome: "WIN" | "LOSE" | null;
}): "WIN" | "LOSE" | null | undefined {
  return input.displayOnlyProjection && input.liveExpectedOutcome === null
    ? undefined
    : input.liveExpectedOutcome;
}

export const resolveCurrentWarOutcomeForPersistenceForTest =
  resolveCurrentWarOutcomeForPersistence;

/** Purpose: accept only a complete, same-sync DB projection for the active FWA matchup. */
async function resolveSafeFwaPointsProjection(
  input: FwaPointsProjectionInput,
): Promise<SafeFwaPointsProjection | null> {
  if (input.activeWar.syncNumber === null) return null;
  const evidence = await resolveFwaPointsMatchupEvidence(input);
  return evidence?.safeProjection ?? null;
}

export const resolveSafeFwaPointsProjectionForTest =
  resolveSafeFwaPointsProjection;

type FwaMatchDisplayState = {
  primaryBalance: number | null;
  opponentBalance: number | null;
  primaryDisplay: FwaPointsParticipantDisplay;
  opponentDisplay: FwaPointsParticipantDisplay;
  estimated: boolean;
  displayOnlyFallback: boolean;
  warningLine: string | null;
  projectedOutcome: "WIN" | "LOSE" | null;
};

/** Purpose: keep alliance and single-clan views on one estimated display decision. */
function resolveFwaMatchDisplayState(input: {
  clanTag: string;
  opponentTag: string;
  syncNumber: number | null;
  currentPrimaryBalance: number | null;
  currentOpponentBalance: number | null;
  matchupEvidence?: FwaPointsMatchupEvidence | null;
  safeProjection: SafeFwaPointsProjection | null;
  storedEvidence?: {
    clan: FwaStoredParticipantEvidence;
    opponent: FwaStoredParticipantEvidence;
  } | null;
  siteUpdatedForAlert: boolean;
}): FwaMatchDisplayState {
  const matchup =
    input.matchupEvidence?.matchup ??
    (input.safeProjection
      ? {
          clan: {
            balance: input.safeProjection.clanBalance,
            isEstimate: input.safeProjection.estimated,
            projectionSafe: true,
            coverage: "complete_reconstruction",
            syncNumber: input.safeProjection.syncNumber ?? input.syncNumber,
          } as PointsEstimateResult,
          opponent: {
            balance: input.safeProjection.opponentBalance,
            isEstimate: input.safeProjection.estimated,
            projectionSafe: true,
            coverage: "complete_reconstruction",
            syncNumber: input.safeProjection.syncNumber ?? input.syncNumber,
          } as PointsEstimateResult,
        }
      : null);
  const primaryDisplay = resolveFwaParticipantDisplay({
    currentBalance: input.currentPrimaryBalance,
    result: matchup?.clan ?? null,
    siteUpdatedForAlert: input.siteUpdatedForAlert,
    activeSyncNumber: input.syncNumber,
    storedEvidence: input.storedEvidence?.clan ?? null,
  });
  const opponentDisplay = resolveFwaParticipantDisplay({
    currentBalance: input.currentOpponentBalance,
    result: matchup?.opponent ?? null,
    siteUpdatedForAlert: input.siteUpdatedForAlert,
    activeSyncNumber: input.syncNumber,
    storedEvidence: input.storedEvidence?.opponent ?? null,
  });
  const primaryBalance = primaryDisplay.balance;
  const opponentBalance = opponentDisplay.balance;
  const estimated =
    primaryDisplay.kind === "estimated" || opponentDisplay.kind === "estimated";
  const displayOnlyFallback =
    input.siteUpdatedForAlert === false &&
    (primaryDisplay.kind !== "unavailable" ||
      opponentDisplay.kind !== "unavailable");
  const hasPartialDiagnostic =
    primaryDisplay.kind === "last_known" ||
    opponentDisplay.kind === "last_known" ||
    primaryDisplay.kind === "unavailable" ||
    opponentDisplay.kind === "unavailable";
  return {
    primaryBalance,
    opponentBalance,
    primaryDisplay,
    opponentDisplay,
    estimated,
    displayOnlyFallback,
    warningLine: displayOnlyFallback && hasPartialDiagnostic
      ? ":warning: Some points are last known or unavailable; diagnostic only, not a current matchup projection."
      : displayOnlyFallback
        ? estimated
          ? ":warning: Points projected from persisted evidence; not current points.fwafarm data."
          : ":warning: Points from persisted fallback evidence; not current points.fwafarm data."
      : null,
    projectedOutcome: input.safeProjection
      ? deriveProjectedOutcome(
          input.clanTag,
          input.opponentTag,
          input.safeProjection.clanBalance,
          input.safeProjection.opponentBalance,
          input.safeProjection.syncNumber ?? input.syncNumber,
        )
      : input.siteUpdatedForAlert
        ? deriveProjectedOutcome(
            input.clanTag,
            input.opponentTag,
            primaryBalance,
            opponentBalance,
            input.syncNumber,
          )
        : null,
  };
}

export const resolveFwaMatchDisplayStateForTest =
  resolveFwaMatchDisplayState;

async function _buildLastWarMatchOverview(
  clanTag: string,
  guildId: string | null,
  previousSync: number | null,
): Promise<string | null> {
  const normalizedTag = normalizeTag(clanTag);
  const lastWar = await prisma.warAttacks.findFirst({
    where: {
      clanTag: `#${normalizedTag}`,
      warEndTime: { not: null },
      attackOrder: 0,
    },
    orderBy: { warStartTime: "desc" },
    select: {
      warStartTime: true,
      opponentClanTag: true,
      opponentClanName: true,
      clanName: true,
    },
  });

  if (!lastWar) return null;

  const participants = await prisma.warAttacks.findMany({
    where: {
      clanTag: `#${normalizedTag}`,
      warStartTime: lastWar.warStartTime,
      attackOrder: 0,
    },
    select: { attacksUsed: true },
  });

  const missedHits = participants.reduce((sum, p) => {
    const used = Math.max(0, Math.min(2, Number(p.attacksUsed ?? 0)));
    return sum + (2 - used);
  }, 0);
  const missedBoth = participants.filter(
    (p) => Number(p.attacksUsed ?? 0) <= 0,
  ).length;

  const starsRow = await prisma.$queryRaw<Array<{ stars: number }>>`
    SELECT COALESCE(SUM("trueStars"), 0)::int AS "stars"
    FROM "WarAttacks"
    WHERE "clanTag" = ${`#${normalizedTag}`} AND "warStartTime" = ${lastWar.warStartTime}
  `;
  const clanStarsTracked = Number(starsRow[0]?.stars ?? 0);

  const sub = await prisma.currentWar.findFirst({
    where: {
      clanTag: `#${normalizedTag}`,
      ...(guildId ? { guildId } : {}),
    },
    select: {
      matchType: true,
      inferredMatchType: true,
      outcome: true,
      clanStars: true,
      opponentStars: true,
      warStartFwaPoints: true,
      warEndFwaPoints: true,
    },
  });

  const clanStars = sub?.clanStars ?? clanStarsTracked;
  const opponentStars = sub?.opponentStars ?? null;
  const actualOutcome =
    opponentStars === null
      ? "UNKNOWN"
      : clanStars > opponentStars
        ? "WIN"
        : clanStars < opponentStars
          ? "LOSE"
          : "TIE";

  const pointsDelta =
    sub?.warStartFwaPoints !== null &&
    sub?.warStartFwaPoints !== undefined &&
    sub?.warEndFwaPoints !== null &&
    sub?.warEndFwaPoints !== undefined
      ? sub.warEndFwaPoints - sub.warStartFwaPoints
      : null;

  const syncLabel = previousSync !== null ? `#${previousSync}` : "unknown";
  const clanName = sanitizeClanName(lastWar.clanName) ?? `#${normalizedTag}`;
  const opponentName =
    sanitizeClanName(lastWar.opponentClanName) ?? "Unknown Opponent";
  const opponentTag = normalizeTag(lastWar.opponentClanTag ?? "");

  return limitDiscordContent(
    [
      `Match overview for Sync ${syncLabel}`,
      `${clanName} (#${normalizedTag}) vs ${opponentName}${opponentTag ? ` (#${opponentTag})` : ""}`,
      `Match type: **${formatMatchTypeLabel(
        (sub?.matchType ?? "UNKNOWN") as "FWA" | "BL" | "MM" | "UNKNOWN",
        Boolean(sub?.inferredMatchType),
      )}**`,
      `Expected outcome: **${sub?.outcome ?? "UNKNOWN"}**`,
      `Actual outcome: **${actualOutcome}**`,
      `Total stars: ${clanName} ${clanStars} - ${opponentName} ${opponentStars ?? "unknown"}`,
      `Missed hits (${clanName}): ${missedHits}`,
      `Members missed both hits (${clanName}): ${missedBoth}`,
      `FWA points gained (${clanName}): ${pointsDelta === null ? "unknown" : pointsDelta >= 0 ? `+${pointsDelta}` : String(pointsDelta)}`,
    ].join("\n"),
  );
}

type SkippedClans = Awaited<ReturnType<typeof findSkippedClans>>;

/** Purpose: read SKIP status for non-active views; a failed read only hides Undo. */
async function loadSkippedClans(
  guildId: string | null | undefined,
  clanTags: string[],
): Promise<SkippedClans> {
  if (!guildId) return null;
  return findSkippedClans(guildId, clanTags).catch((error) => {
    console.warn(
      `[fwa-match] event=skip_status_read outcome=failure guild_id=${guildId} error=${formatError(error)}`,
    );
    return null;
  });
}

/**
 * Purpose: take SKIP only from the sync's history record, ignoring a SKIP left on
 * CurrentWar, which describes the previous war.
 */
function resolveNonActiveMatchType(
  skipped: SkippedClans,
  tag: string,
  storedMatchType: string | null | undefined,
): "FWA" | "BL" | "MM" | "SKIP" | null {
  if (skipped?.clanTags.has(tag)) return "SKIP";
  return storedMatchType === "FWA" ||
    storedMatchType === "BL" ||
    storedMatchType === "MM"
    ? storedMatchType
    : null;
}

function buildSkipSyncViewActions(
  skipped: SkippedClans,
  tag: string,
): Pick<MatchView, "skipSyncAction" | "undoSkipSyncAction"> {
  return skipped?.clanTags.has(tag)
    ? {
        skipSyncAction: null,
        undoSkipSyncAction: { tag, syncToken: skipped.syncToken },
      }
    : { skipSyncAction: { tag }, undoSkipSyncAction: null };
}

async function buildTrackedMatchOverview(
  cocService: CoCService,
  sourceSync: number | null,
  guildId: string | null,
  warLookupCache?: WarLookupCache,
  client?: Client | null,
  options?: {
    onlyClanTags?: string[];
    includeActualSheet?: boolean;
    mailStatusDebugEnabled?: boolean;
    revisionDraftByTag?: Record<string, MatchRevisionFields>;
    compactChecklist?: boolean;
    pointsEstimateResolver?: Pick<
      PointsEstimateResolverService,
      "resolveMatchup"
    >;
    pointsSnapshotProvider?: (
      tag: string,
      sourceSync: number | null,
      fetchOptions?: ClanPointsFetchOptions,
    ) => Promise<PointsSnapshot>;
  },
): Promise<{
  embed: EmbedBuilder;
  copyText: string;
  singleViews: Record<string, MatchView>;
}> {
  const settings = new SettingsService();
  const includeActualSheet = options?.includeActualSheet ?? true;
  const mailStatusDebugEnabled = options?.mailStatusDebugEnabled ?? false;
  const revisionDraftByTag = options?.revisionDraftByTag ?? {};
  const compactChecklist = options?.compactChecklist ?? false;
  const scopedTagSet =
    options?.onlyClanTags && options.onlyClanTags.length > 0
      ? new Set(options.onlyClanTags.map((tag) => normalizeTag(tag)))
      : null;
  const actualByTag = includeActualSheet
    ? await getActualSheetSnapshotCached(settings).catch(
        () => new Map<string, ActualSheetClanSnapshot>(),
      )
    : new Map<string, ActualSheetClanSnapshot>();
  const tracked = await prisma.trackedClan.findMany({
    orderBy: { createdAt: "asc" },
    select: { tag: true, name: true, shortName: true, mailChannelId: true },
  });
  const scopedTracked = scopedTagSet
    ? tracked.filter((clan) => scopedTagSet.has(normalizeTag(clan.tag)))
    : tracked;
  const mailChannelByTag = new Map(
    scopedTracked.map((row) => [
      normalizeTag(row.tag),
      row.mailChannelId ?? null,
    ]),
  );
  if (scopedTracked.length === 0) {
    return {
      embed: new EmbedBuilder()
        .setTitle("FWA Match Overview")
        .setDescription(
          "No tracked clans configured. Use `/clan configure` first.",
        ),
      copyText: "No tracked clans configured. Use `/clan configure` first.",
      singleViews: {},
    };
  }

  const subscriptions = await prisma.currentWar.findMany({
    where: guildId ? { guildId } : undefined,
    select: {
      clanTag: true,
      warId: true,
      startTime: true,
      opponentTag: true,
      state: true,
      prepStartTime: true,
      endTime: true,
      opponentName: true,
      clanName: true,
      channelId: true,
      notify: true,
      pingRole: true,
      notifyRole: true,
      matchType: true,
      inferredMatchType: true,
      outcome: true,
      fwaPoints: true,
      opponentFwaPoints: true,
    },
  });
  const subByTag = new Map(
    subscriptions.map((s) => [normalizeTag(s.clanTag), s]),
  );
  const scopedTrackedTags = scopedTracked.map(
    (clan) => `#${normalizeTag(clan.tag)}`,
  );

  const skipped = await loadSkippedClans(
    guildId,
    scopedTracked.map((clan) => clan.tag),
  );

  const warByClanTag = new Map<string, CurrentWarResult | null>();
  const warStateByClanTag = new Map<string, WarStateForSync>();
  const warStartMsByClanTag = new Map<string, number | null>();
  const syncIdentityByClanTag = new Map<string, ActiveWarSyncIdentity>();
  const activeWarStarts: number[] = [];

  await Promise.all(
    scopedTracked.map(async (clan) => {
      const clanTag = normalizeTag(clan.tag);
      const war = await getCurrentWarCached(
        cocService,
        clanTag,
        warLookupCache,
      ).catch(() => null);
      const warState = deriveWarState(war?.state);
      const warStartMs = parseCocApiTime(war?.startTime);
      warByClanTag.set(clanTag, war);
      warStateByClanTag.set(clanTag, warState);
      warStartMsByClanTag.set(clanTag, warStartMs);
      if (
        warState !== "notInWar" &&
        warStartMs !== null &&
        Number.isFinite(warStartMs)
      ) {
        activeWarStarts.push(warStartMs);
      }
    }),
  );
  const baselineWarStartMs =
    activeWarStarts.length > 0 ? Math.min(...activeWarStarts) : null;
  const nowMs = Date.now();
  const missedSyncTags = new Set<string>();
  for (const clan of scopedTracked) {
    const clanTag = normalizeTag(clan.tag);
    const clanWarState = warStateByClanTag.get(clanTag) ?? "notInWar";
    const clanWarStartMs = warStartMsByClanTag.get(clanTag) ?? null;
    if (
      isMissedSyncClan({
        baselineWarStartMs,
        clanWarState,
        clanWarStartMs,
        nowMs,
      })
    ) {
      missedSyncTags.add(clanTag);
    }
  }
  for (const clan of scopedTracked) {
    const clanTag = normalizeTag(clan.tag);
    const war = warByClanTag.get(clanTag) ?? null;
    const warState =
      warStateByClanTag.get(clanTag) ?? deriveWarState(war?.state);
    const sub = subByTag.get(clanTag);
    syncIdentityByClanTag.set(
      clanTag,
      resolveCurrentWarSyncIdentity({
        clanTag,
        warState,
        liveWarStartTime: war?.startTime ?? null,
        liveOpponentTag: war?.opponent?.tag ?? null,
        currentWarId: sub?.warId ?? null,
        currentWarStartTime: sub?.startTime ?? null,
        currentWarOpponentTag: sub?.opponentTag ?? null,
      }),
    );
  }
  const activeWarPreparationStartTimeByClanTag = new Map<
    string,
    Date
  >();
  const liveIdentityPatchByClanTag = new Map<
    string,
    ReturnType<typeof resolveActiveWarIdentityPatch> | null
  >();
  for (const clan of scopedTracked) {
    const clanTag = normalizeTag(clan.tag);
    const war = warByClanTag.get(clanTag) ?? null;
    const identity = syncIdentityByClanTag.get(clanTag);
    if (
      missedSyncTags.has(clanTag) ||
      !identity?.positivelyResolved ||
      identity.warState === "notInWar"
    ) {
      continue;
    }
    const liveIdentityPatch =
      guildId && war
        ? resolveActiveWarIdentityPatch({
            guildId,
            clanTag,
            liveWar: war,
            currentWar: subByTag.get(clanTag) ?? null,
          })
        : null;
    liveIdentityPatchByClanTag.set(clanTag, liveIdentityPatch);
    const preparationStartTime = resolveTrackedActiveWarPreparationStartTime({
      livePreparationStartTime: parseCocApiTime(
        war?.preparationStartTime ?? null,
      ),
      liveIdentityPatch,
      persistedPreparationStartTime: subByTag.get(clanTag)?.prepStartTime ?? null,
      warStartTime: identity.warStartTime,
    });
    if (preparationStartTime) {
      activeWarPreparationStartTimeByClanTag.set(
        clanTag,
        preparationStartTime,
      );
    }
  }
  const scopedSyncWarIds = [
    ...new Set(
      [...syncIdentityByClanTag.values()]
        .map((identity) => identity.warId)
        .filter((value): value is string => Boolean(value)),
    ),
  ];
  const scopedSyncWarStarts = [
    ...new Set(
      [...syncIdentityByClanTag.values()]
        .map((identity) =>
          identity.warStartTime instanceof Date
            ? identity.warStartTime.toISOString()
            : null,
        )
        .filter((value): value is string => Boolean(value)),
    ),
  ].map((iso) => new Date(iso));
  const reuseIdentityFilters = [
    scopedSyncWarIds.length > 0 ? { warId: { in: scopedSyncWarIds } } : null,
    scopedSyncWarStarts.length > 0
      ? { warStartTime: { in: scopedSyncWarStarts } }
      : null,
  ].filter((clause): clause is NonNullable<typeof clause> => clause !== null);
  const warScopedSyncRows =
    guildId && scopedTrackedTags.length > 0 && reuseIdentityFilters.length > 0
      ? await prisma.clanPointsSync.findMany({
          where: {
            guildId,
            clanTag: { in: scopedTrackedTags },
            OR: reuseIdentityFilters,
          },
          select: {
            clanTag: true,
            warId: true,
            warStartTime: true,
            syncNum: true,
            lastKnownSyncNumber: true,
            lastKnownMatchType: true,
            opponentTag: true,
            clanPoints: true,
            opponentPoints: true,
            isFwa: true,
            needsValidation: true,
            lastSuccessfulPointsApiFetchAt: true,
            syncFetchedAt: true,
          },
          orderBy: [
            { warStartTime: "desc" },
            { syncFetchedAt: "desc" },
            { updatedAt: "desc" },
          ],
        })
      : [];
  const warScopedSyncRowsByClanTag =
    groupWarScopedSyncRowsByClanTag(warScopedSyncRows);
  const preLiveFallbackResolutionByClanTag = new Map<
    string,
    MatchTypeFallbackResolution
  >();
  for (const clan of scopedTracked) {
    const clanTag = normalizeTag(clan.tag);
    const war = warByClanTag.get(clanTag) ?? null;
    const warState =
      warStateByClanTag.get(clanTag) ?? deriveWarState(war?.state);
    if (warState === "notInWar") continue;
    const identity = syncIdentityByClanTag.get(clanTag);
    if (!identity?.positivelyResolved) continue;
    const liveIdentityPatch = liveIdentityPatchByClanTag.get(clanTag) ?? null;
    const sub = subByTag.get(clanTag);
    const sameWarSyncRow = resolveCurrentWarScopedSyncRow({
      rows: warScopedSyncRowsByClanTag.get(clanTag) ?? [],
      warId: identity.warId,
      warStartTime: identity.warStartTime,
      opponentTag: identity.opponentTag,
    });
    const sameWar = liveIdentityPatch?.sameWar !== false;
    preLiveFallbackResolutionByClanTag.set(
      clanTag,
      resolveMatchTypeWithPreparedStoredSync({
        opponentTag: identity.opponentTag ?? "",
        warState,
        currentWarId: sub?.warId ?? null,
        currentWarStartTime: sub?.startTime ?? null,
        currentWarOpponentTag: sub?.opponentTag ?? null,
        activeWarId: identity.warId,
        activeWarStartTime: identity.warStartTime,
        activeOpponentTag: identity.opponentTag,
        existingMatchType: sameWar ? (sub?.matchType ?? null) : null,
        existingInferredMatchType: sameWar
          ? (sub?.inferredMatchType ?? true)
          : true,
        storedSyncRow: sameWarSyncRow,
      }),
    );
  }
  const activeWarCycleContext: ActiveWarCycleContext | null =
    guildId && activeWarPreparationStartTimeByClanTag.size > 0
      ? await activeWarSyncResolutionService.loadActiveWarCycleContext({
          guildId,
          preparationStartTimes: [
            ...activeWarPreparationStartTimeByClanTag.values(),
          ],
        })
      : null;
  if (guildId && activeWarCycleContext) {
    await activeWarSyncResolutionService.primeActiveWarCycleContext(
      activeWarCycleContext,
      scopedTracked.flatMap((clan) => {
        const clanTag = normalizeTag(clan.tag);
        if (missedSyncTags.has(clanTag)) return [];
        const war = warByClanTag.get(clanTag) ?? null;
        const identity = syncIdentityByClanTag.get(clanTag);
        const preparationStartTime =
          activeWarPreparationStartTimeByClanTag.get(clanTag);
        const sameWarSyncRow = resolveCurrentWarScopedSyncRow({
          rows: warScopedSyncRowsByClanTag.get(clanTag) ?? [],
          warId: identity?.warId ?? null,
          warStartTime: identity?.warStartTime ?? null,
          opponentTag:
            normalizeTag(String(war?.opponent?.tag ?? "")) ||
            (identity?.opponentTag ?? null),
        });
        if (
          !identity?.positivelyResolved ||
          !normalizeTag(String(war?.opponent?.tag ?? "")) ||
          !preparationStartTime
        ) {
          return [];
        }
        const fallbackResolution =
          preLiveFallbackResolutionByClanTag.get(clanTag);
        const effectiveMatchType =
          fallbackResolution?.confirmedCurrent?.matchType ??
          fallbackResolution?.unconfirmedCurrent?.matchType ??
          fallbackResolution?.storedSync?.matchType ??
          null;
        const effectiveInferredMatchType =
          fallbackResolution?.confirmedCurrent?.inferred ??
          fallbackResolution?.unconfirmedCurrent?.inferred ??
          fallbackResolution?.storedSync?.inferred ??
          null;
        return [
          {
            guildId,
            identity,
            preparationStartTime,
            matchType: effectiveMatchType,
            inferredMatchType: effectiveInferredMatchType,
            sameWarPersistedSyncNumber: sameWarSyncRow?.syncNum ?? null,
          },
        ];
      }),
    );
  }
  const includedTracked = scopedTracked.filter(
    (clan) => !missedSyncTags.has(normalizeTag(clan.tag)),
  );
  const embed = new EmbedBuilder().setTitle(
    `FWA Match Overview (${includedTracked.length})`,
  );
  const copyLines: string[] = [];
  const singleViews: Record<string, MatchView> = {};
  const knownBlacklistEvidence = await findKnownBlacklistEvidence(
    scopedTracked.flatMap((clan) => {
      const opponentTag = normalizeTag(
        String(warByClanTag.get(normalizeTag(clan.tag))?.opponent?.tag ?? ""),
      );
      return opponentTag ? [opponentTag] : [];
    }),
  );
  let hasAnyInferredMatchType = false;
  let syncActionAvailableCount = 0;
  const sourceOfTruthSyncLine = `Latest persisted sync: ${formatResolvedSyncDisplay(
    sourceSync,
  )}`;

  for (const clan of scopedTracked) {
    const clanTag = normalizeTag(clan.tag);
    const includeInOverview = !missedSyncTags.has(clanTag);
    const clanName = sanitizeClanName(clan.name) ?? `#${clanTag}`;
    const war = warByClanTag.get(clanTag) ?? null;
    const warState =
      warStateByClanTag.get(clanTag) ?? deriveWarState(war?.state);
    let clanSyncLine = formatResolvedSyncDisplay(
      resolveActiveWarSyncNumber({
        identity: buildActiveWarSyncIdentity({ warState }),
        latestPersistedSyncNumber: sourceSync,
        sameWarPersistedSyncNumber: null,
      }).syncNumber,
    );
    const clanWarStateLine = formatWarStateLabel(warState);
    const clanTimeRemainingLine = getWarStateRemaining(war, warState);
    let sub = subByTag.get(clanTag);
    if (warState === "notInWar") {
      const nonActiveMailProjection = await resolveNonActiveMailProjection({
        mode: "pre_war",
        client: client ?? null,
        guildId,
        tag: clanTag,
        warId: sub?.warId ?? null,
        emitDebugLog: mailStatusDebugEnabled,
        mailStatusDebugEnabled,
      });
      const mailStatusEmoji = nonActiveMailProjection.mailStatusEmoji;
      const preWarMailDebugLines = nonActiveMailProjection.mailDebugLines;
      const clanProfile = await cocService
        .getClan(`#${clanTag}`)
        .catch(() => null);
      const memberCount = Number.isFinite(Number(clanProfile?.members))
        ? Number(clanProfile?.members)
        : null;
      const livePoints = await getClanPointsCached(
        settings,
        cocService,
        clanTag,
        sourceSync,
        warLookupCache,
      ).catch(() => null);
      const clanPoints = livePoints?.balance ?? sub?.fwaPoints ?? null;
      const outOfSync =
        sub?.fwaPoints !== null &&
        sub?.fwaPoints !== undefined &&
        livePoints?.balance !== null &&
        livePoints?.balance !== undefined &&
        Number(sub.fwaPoints) !== Number(livePoints.balance);
      const actual = actualByTag.get(clanTag) ?? null;
      const preWarHeader = `${mailStatusEmoji} | ${clanName} (#${clanTag})`;
      const preWarLines = [
        outOfSync
          ? ":warning: out of sync with points site"
          : ":white_check_mark: data in sync with points site",
        `Clan points: **${clanPoints !== null && clanPoints !== undefined ? clanPoints : "unknown"}**`,
        `Members: **${memberCount ?? "?"}/50**`,
        `Total weight (ACTUAL): **${actual?.totalWeight ?? "unknown"}**`,
        `Weight compo (ACTUAL): ${actual?.weightCompo ?? "unknown"}`,
        `Weight deltas (ACTUAL): ${actual?.weightDeltas ?? "unknown"}`,
        `Compo advice (ACTUAL): ${actual?.compoAdvice ?? "none"}`,
        `War State: **${clanWarStateLine}**`,
        `Time Remaining: **${clanTimeRemainingLine}**`,
        `Sync: **${clanSyncLine}**`,
        nonActiveMailProjection.mailStatusLine,
        ...preWarMailDebugLines,
      ];
      const nonActiveMatchType = resolveNonActiveMatchType(
        skipped,
        clanTag,
        sub?.matchType,
      );
      const preWarCopyLine = buildFwaMatchCompactCopyLine({
        mailStatusEmoji,
        checklist: compactChecklist,
        clanShortName: clan.shortName,
        clanName,
        opponentName: "unknown",
        opponentTag: null,
        matchType: nonActiveMatchType ?? "UNKNOWN",
        outcome: null,
      });
      if (includeInOverview) {
        embed.addFields({
          name: preWarHeader,
          value: preWarLines.join("\n"),
          inline: false,
        });
        copyLines.push(preWarCopyLine);
      }
      singleViews[clanTag] = {
        embed: new EmbedBuilder()
          .setTitle(preWarHeader)
          .setDescription(preWarLines.join("\n"))
          .setColor(
            resolveSingleClanMatchEmbedColor({
              effectiveMatchType: nonActiveMatchType ?? "UNKNOWN",
              effectiveExpectedOutcome: null,
            }),
          ),
        copyText: limitDiscordContent(preWarCopyLine),
        matchTypeAction: null,
        matchTypeCurrent: nonActiveMatchType,
        inferredMatchType: false,
        outcomeAction: null,
        syncAction: null,
        warToken: encodeCurrentWarToken(
          toCurrentWarIdentity(sub?.startTime, sub?.opponentTag),
        ),
        clanName,
        clanTag,
        mailStatusEmoji,
        ...buildSkipSyncViewActions(skipped, clanTag),
      };
      continue;
    }

    const opponentTag = normalizeTag(String(war?.opponent?.tag ?? ""));
    const opponentName =
      sanitizeClanName(String(war?.opponent?.name ?? "")) ?? "Unknown";
    const syncIdentity =
      syncIdentityByClanTag.get(clanTag) ??
      buildActiveWarSyncIdentity({ warState });
    const liveIdentityPatch = liveIdentityPatchByClanTag.get(clanTag) ?? null;
    if (guildId && liveIdentityPatch) {
      const reconciliation = await reconcileActiveWarIdentity({
        guildId,
        clanTag,
        liveWar: war,
        currentWar: sub ?? null,
      });
      if (reconciliation.currentWar) {
        sub = reconciliation.currentWar as NonNullable<typeof sub>;
        subByTag.set(clanTag, sub);
      }
    }
    const preparationStartTimeForSync =
      activeWarPreparationStartTimeByClanTag.get(clanTag) ??
      resolveTrackedActiveWarPreparationStartTime({
        livePreparationStartTime: parseCocApiTime(
          war?.preparationStartTime ?? null,
        ),
        liveIdentityPatch,
        persistedPreparationStartTime: sub?.prepStartTime ?? null,
        warStartTime: syncIdentity.warStartTime,
      });
    const fallbackResolution =
      preLiveFallbackResolutionByClanTag.get(clanTag) ??
      (await resolveMatchTypeWithFallback({
        guildId,
        clanTag,
        opponentTag,
        warState,
        currentWarId: sub?.warId ?? null,
        currentWarStartTime: sub?.startTime ?? null,
        currentWarOpponentTag: sub?.opponentTag ?? null,
        activeWarId: syncIdentity.warId,
        activeWarStartTime: syncIdentity.warStartTime,
        activeOpponentTag: syncIdentity.opponentTag ?? opponentTag,
        existingMatchType: sub?.matchType ?? null,
        existingInferredMatchType: sub?.inferredMatchType ?? null,
      }));
    const warIdForReuse = syncIdentity.warId;
    const warStartTimeForReuse = syncIdentity.warStartTime;
    const preCanonicalSameWarSyncRow = resolveCurrentWarScopedSyncRow({
      rows: warScopedSyncRowsByClanTag.get(clanTag) ?? [],
      warId: warIdForReuse,
      warStartTime: warStartTimeForReuse,
      opponentTag: opponentTag || syncIdentity.opponentTag,
    });

    const canonicalActiveCycle =
      !missedSyncTags.has(clanTag) &&
      guildId &&
      syncIdentity.positivelyResolved &&
      opponentTag
        ? await activeWarSyncResolutionService.resolveActiveWarSyncFromCanonicalCycle(
            {
              guildId,
              identity: syncIdentity,
              preparationStartTime: preparationStartTimeForSync,
              matchType:
                fallbackResolution.confirmedCurrent?.matchType ??
                fallbackResolution.unconfirmedCurrent?.matchType ??
                fallbackResolution.storedSync?.matchType ??
                sub?.matchType ??
                null,
              inferredMatchType:
                fallbackResolution.confirmedCurrent?.inferred ??
                fallbackResolution.unconfirmedCurrent?.inferred ??
                fallbackResolution.storedSync?.inferred ??
                sub?.inferredMatchType ??
                null,
              sameWarPersistedSyncNumber:
                preCanonicalSameWarSyncRow?.syncNum ?? null,
              activeCycleContext: activeWarCycleContext ?? undefined,
              shareDerivedCandidate: false,
              persistCanonical: shouldPersistActiveFwaSync({
                matchType:
                  fallbackResolution.confirmedCurrent?.matchType ??
                  fallbackResolution.unconfirmedCurrent?.matchType ??
                  fallbackResolution.storedSync?.matchType ??
                  sub?.matchType ??
                  null,
                inferredMatchType:
                  fallbackResolution.confirmedCurrent?.inferred ??
                  fallbackResolution.unconfirmedCurrent?.inferred ??
                  fallbackResolution.storedSync?.inferred ??
                  sub?.inferredMatchType ??
                  null,
                confirmed:
                  fallbackResolution.confirmedCurrent?.confirmed ??
                  fallbackResolution.storedSync?.confirmed ??
                  false,
              }),
            },
          )
        : null;
    const clanActiveCycleDiscovery =
      canonicalActiveCycle?.source === "active_war_ambiguous"
        ? { syncNumber: null, conflict: true }
        : canonicalActiveCycle?.syncNumber !== null &&
            canonicalActiveCycle?.syncNumber !== undefined
          ? { syncNumber: canonicalActiveCycle.syncNumber, conflict: false }
          : { syncNumber: null, conflict: false };

    if (!opponentTag) {
      const nonActiveMailProjection = await resolveNonActiveMailProjection({
        mode: "no_opponent",
        client: client ?? null,
        guildId,
        tag: clanTag,
        warId: sub?.warId ?? null,
        emitDebugLog: mailStatusDebugEnabled,
        mailStatusDebugEnabled,
      });
      const mailStatusEmoji = nonActiveMailProjection.mailStatusEmoji;
      const noOpponentMailDebugLines = nonActiveMailProjection.mailDebugLines;
      const noOpponentHeader = `${mailStatusEmoji} | ${clanName} (#${clanTag}) vs Unknown`;
      const noOpponentLines = [
        "No active war opponent",
        `War State: **${clanWarStateLine}**`,
        `Time Remaining: **${clanTimeRemainingLine}**`,
        `Sync: **${clanSyncLine}**`,
        nonActiveMailProjection.mailStatusLine,
        ...noOpponentMailDebugLines,
      ];
      const nonActiveMatchType = resolveNonActiveMatchType(
        skipped,
        clanTag,
        sub?.matchType,
      );
      const noOpponentCopyLine = buildFwaMatchCompactCopyLine({
        mailStatusEmoji,
        checklist: compactChecklist,
        clanShortName: clan.shortName,
        clanName,
        opponentName: "unknown",
        opponentTag: null,
        matchType: nonActiveMatchType ?? "UNKNOWN",
        outcome: null,
      });
      if (includeInOverview) {
        embed.addFields({
          name: noOpponentHeader,
          value: noOpponentLines.join("\n"),
          inline: false,
        });
        copyLines.push(noOpponentCopyLine);
      }
      singleViews[clanTag] = {
        embed: new EmbedBuilder()
          .setTitle(noOpponentHeader)
          .setDescription(noOpponentLines.join("\n"))
          .setColor(
            resolveSingleClanMatchEmbedColor({
              effectiveMatchType: nonActiveMatchType ?? "UNKNOWN",
              effectiveExpectedOutcome: null,
            }),
          ),
        copyText: limitDiscordContent(noOpponentCopyLine),
        matchTypeAction: null,
        matchTypeCurrent: nonActiveMatchType,
        inferredMatchType: false,
        outcomeAction: null,
        syncAction: null,
        warToken: encodeCurrentWarToken(
          toCurrentWarIdentity(sub?.startTime, sub?.opponentTag),
        ),
        clanName,
        clanTag,
        mailStatusEmoji,
        mailAction: nonActiveMailProjection.mailAction,
        ...buildSkipSyncViewActions(skipped, clanTag),
      };
      continue;
    }

    const confirmedCurrentWarSyncRow = resolveCurrentWarScopedSyncRow({
      rows: warScopedSyncRowsByClanTag.get(clanTag) ?? [],
      warId: warIdForReuse,
      warStartTime: warStartTimeForReuse,
      opponentTag: opponentTag || syncIdentity.opponentTag,
    });
    const currentWarSyncCheckpointRow =
      resolveCurrentWarScopedSyncCheckpointRow({
        rows: warScopedSyncRowsByClanTag.get(clanTag) ?? [],
        warId: warIdForReuse,
        warStartTime: warStartTimeForReuse,
        opponentTag: opponentTag || syncIdentity.opponentTag,
      });
    const syncResolution = resolveActiveWarSyncNumberReadOnly({
      identity: syncIdentity,
      latestPersistedSyncNumber: sourceSync,
      sameWarPersistedSyncNumber:
        canonicalActiveCycle?.source === "active_war_ambiguous"
          ? null
          : confirmedCurrentWarSyncRow?.syncNum ?? null,
      activeCycleSyncNumber: clanActiveCycleDiscovery.syncNumber,
      activeCycleConflict: clanActiveCycleDiscovery.conflict,
    });
    let resolvedCurrentSyncNum = syncResolution.syncNumber;
    const trackedFreshSourceSync = resolveManualMatchupFreshnessSourceSync({
      sourceSync,
      resolvedCurrentSyncNum,
    });
    clanSyncLine = formatResolvedSyncDisplay(resolvedCurrentSyncNum);
    logActiveWarSyncResolution({
      stage: "fwa_match_alliance_view",
      guildId,
      clanTag,
      pointsLockPreventedLiveValidation: false,
      resolution: syncResolution,
    });
    const warIdForReuseNumber =
      warIdForReuse !== null && Number.isFinite(Number(warIdForReuse))
        ? Math.trunc(Number(warIdForReuse))
        : null;
    const warScopedSnapshot = resolveWarScopedSnapshotForMatch({
      rows: warScopedSyncRowsByClanTag.get(clanTag) ?? [],
      clanTag,
      warId: warIdForReuse,
      warStartTime: warStartTimeForReuse,
      opponentTag,
      currentSyncNumber: resolvedCurrentSyncNum,
      sourceSyncNumber: sourceSync,
    });
    const loadMatchPointsSnapshot = (
      requestedTag: string,
      requestedSourceSync: number | null,
      fetchOptions?: ClanPointsFetchOptions,
    ): Promise<PointsSnapshot> =>
      options?.pointsSnapshotProvider
        ? options.pointsSnapshotProvider(
            requestedTag,
            requestedSourceSync,
            fetchOptions,
          )
        : getClanPointsCached(
            settings,
            cocService,
            requestedTag,
            requestedSourceSync,
            warLookupCache,
            fetchOptions,
          );
    const primaryPoints = await loadMatchPointsSnapshot(
      clanTag,
      resolvedCurrentSyncNum,
      {
        requiredOpponentTag: opponentTag,
        fetchReason: "match_render",
        warScopedSnapshot,
        warContext: {
          guildId,
          warId: warIdForReuse,
          warStartTime: warStartTimeForReuse,
          opponentTag,
          currentSyncNumber: resolvedCurrentSyncNum,
          sourceSyncNumber: sourceSync,
        },
      },
    ).catch(() => null);
    let opponentPoints: PointsSnapshot | null = null;
    if (primaryPoints) {
      const siteUpdated = isPointsSiteUpdatedForOpponent(
        primaryPoints,
        opponentTag,
        trackedFreshSourceSync,
      );
      const opponentFromPrimary = siteUpdated
        ? deriveOpponentBalanceFromPrimarySnapshot(
            primaryPoints,
            clanTag,
            opponentTag,
          )
        : null;
      if (opponentFromPrimary !== null && !Number.isNaN(opponentFromPrimary)) {
        opponentPoints = {
          ...primaryPoints,
          tag: opponentTag,
          balance: opponentFromPrimary,
          clanName: opponentName,
          activeFwa: null,
          winnerBoxHasTag: true,
        };
      }
    }
    const needsLiveOpponentResolution =
      fallbackResolution.confirmedCurrent === null;
    if (!opponentPoints || needsLiveOpponentResolution) {
      opponentPoints = await loadMatchPointsSnapshot(
        opponentTag,
        resolvedCurrentSyncNum,
        {
          requiredOpponentTag: clanTag,
          fetchReason: "match_render",
          fallbackTrackedClanTag: clanTag,
          warContext: {
            guildId,
            warId: warIdForReuse,
            warStartTime: warStartTimeForReuse,
            opponentTag: clanTag,
            currentSyncNumber: resolvedCurrentSyncNum,
            sourceSyncNumber: sourceSync,
          },
        },
      ).catch(() => null);
    }
    const siteSyncObservedForWrite = resolveObservedSyncNumberForMatchup({
      primarySnapshot: primaryPoints,
      opponentSnapshot: opponentPoints,
    });
    const siteUpdatedFromPrimaryEvidence = Boolean(
      primaryPoints &&
      isPointsSiteUpdatedForOpponent(
        primaryPoints,
        opponentTag,
        trackedFreshSourceSync,
      ),
    );
    const siteUpdatedForAlert = isPointsValidationCurrentForMatchup({
      primarySnapshot: primaryPoints,
      opponentSnapshot: opponentPoints,
      opponentTag,
      sourceSync: trackedFreshSourceSync,
    });
    const currentPrimaryBalance = resolveCurrentMatchupBalance(
      primaryPoints,
      siteUpdatedForAlert,
    );
    const currentOpponentBalance = resolveCurrentMatchupBalance(
      opponentPoints,
      siteUpdatedForAlert,
    );
    if (
      siteUpdatedForAlert &&
      !siteUpdatedFromPrimaryEvidence &&
      opponentPoints?.snapshotSource === "tracked_clan_fallback"
    ) {
      console.info(
        `[fwa-sync-validation] stage=alliance_view proof=tracked_fallback clan=#${clanTag} opponent=#${opponentTag} sync=${siteSyncObservedForWrite ?? "unknown"}`,
      );
    }
    const winnerBoxNotMarkedFwa = hasWinnerBoxNotMarkedFwaSignal(
      primaryPoints?.winnerBoxText ?? null,
    );
    const strongOpponentEvidencePresent =
      opponentPoints?.notFound === true ||
      opponentPoints?.activeFwa === true ||
      opponentPoints?.activeFwa === false;
    const activeWarInference = buildActiveWarMatchInferenceOptions({
      warState,
      clanAttacksUsed: war?.clan?.attacks ?? null,
      clanStars: war?.clan?.stars ?? null,
      opponentStars: war?.opponent?.stars ?? null,
    });
    const inferredFromPointsType = inferMatchTypeFromPointsSnapshots(
      primaryPoints,
      opponentPoints,
      {
        knownBlacklistSource: resolveKnownBlacklistSource(
          knownBlacklistEvidence,
          opponentTag,
        ),
        winnerBoxNotMarkedFwa,
        opponentEvidenceMissingOrNotCurrent:
          !siteUpdatedForAlert || !strongOpponentEvidencePresent,
        ...activeWarInference,
      },
    );
    const pointsResolution = toMatchTypeResolutionFromPointsInference(
      inferredFromPointsType,
    );
    const guardedFallbackResolution =
      applyExplicitOpponentNotFoundFallbackGuard({
        fallbackResolution,
        opponentNotFoundExplicitly: opponentPoints?.notFound === true,
        hasSameWarExplicitFwaConfirmation: hasSameWarExplicitFwaConfirmation({
          fallbackResolution,
          currentWarStartTime: sub?.startTime ?? null,
          currentWarOpponentTag: sub?.opponentTag ?? null,
          activeWarStartTime: getWarStartDateForSync(null, war),
          activeOpponentTag: opponentTag,
        }),
      });
    const appliedResolution = chooseMatchTypeResolution({
      confirmedCurrent: guardedFallbackResolution.confirmedCurrent,
      liveOpponent: pointsResolution,
      storedSync: guardedFallbackResolution.storedSync,
      unconfirmedCurrent: guardedFallbackResolution.unconfirmedCurrent,
    });
    if (!appliedResolution) {
      continue;
    }
    const matchType = appliedResolution.matchType;
    const inferredMatchType = appliedResolution.inferred;
    const canonicalActiveCycleAfterInference =
      guildId &&
      syncIdentity.positivelyResolved &&
      opponentTag
        ? await activeWarSyncResolutionService.resolveActiveWarSyncFromCanonicalCycle(
            {
              guildId,
              identity: syncIdentity,
              preparationStartTime: preparationStartTimeForSync,
              matchType,
              inferredMatchType,
              sameWarPersistedSyncNumber:
                confirmedCurrentWarSyncRow?.syncNum ?? null,
              activeCycleContext: activeWarCycleContext ?? undefined,
              shareDerivedCandidate: false,
              persistCanonical: shouldPersistActiveFwaSync({
                matchType,
                inferredMatchType,
                confirmed: appliedResolution.confirmed,
              }),
            },
          )
        : null;
    if (canonicalActiveCycleAfterInference?.source === "active_war_ambiguous") {
      resolvedCurrentSyncNum = null;
    } else if (
      canonicalActiveCycleAfterInference?.syncNumber !== null &&
      canonicalActiveCycleAfterInference?.syncNumber !== undefined
    ) {
      resolvedCurrentSyncNum = canonicalActiveCycleAfterInference.syncNumber;
    }
    const syncIsFwaSignal =
      appliedResolution.syncIsFwa ??
      (matchType === "FWA" ? true : matchType === "BL" ? false : false);
    logMatchTypeResolution({
      stage: "alliance_view",
      clanTag,
      opponentTag,
      warId: sub?.warId ?? null,
      source: appliedResolution.source,
      matchType: appliedResolution.matchType,
      inferred: appliedResolution.inferred,
      confirmed: appliedResolution.confirmed,
    });
    console.info(
      `[fwa-matchtype] stage=alliance_view_active_fwa clan=#${clanTag} opponent=#${opponentTag} parsed_active_fwa=${opponentPoints?.activeFwa === null || opponentPoints?.activeFwa === undefined ? "unknown" : opponentPoints.activeFwa ? "yes" : "no"} not_found=${opponentPoints?.notFound ? "1" : "0"} source=${appliedResolution.source} sync_is_fwa=${syncIsFwaSignal ? "1" : "0"}`,
    );
    const finalResolvedCurrentSyncNum = resolveFinalActiveWarSyncNumber({
      baseSyncNumber: resolvedCurrentSyncNum,
      row: currentWarSyncCheckpointRow,
      observedSyncNumber: siteSyncObservedForWrite,
      siteCurrent: siteUpdatedForAlert,
      opponentNotFound: opponentPoints?.notFound === true,
      warId: warIdForReuse,
      warStartTime: warStartTimeForReuse,
      activeCycleConflict:
        canonicalActiveCycle?.source === "active_war_ambiguous" ||
        canonicalActiveCycleAfterInference?.source === "active_war_ambiguous",
    });
    clanSyncLine = formatResolvedSyncDisplay(finalResolvedCurrentSyncNum);
    const estimateWarStartTime =
      warStartTimeForReuse ?? syncIdentity.warStartTime;
    const fwaPointsMatchupEvidence =
      !siteUpdatedForAlert && matchType === "FWA" && estimateWarStartTime
        ? await resolveFwaPointsMatchupEvidence({
            guildId,
            clanTag,
            opponentTag,
            activeWar: {
              trackedClanTag: clanTag,
              warId: warIdForReuse,
              warStartTime: estimateWarStartTime,
              prepStartTime: preparationStartTimeForSync,
              syncNumber: finalResolvedCurrentSyncNum,
              matchType,
              inferredMatchType,
              warState,
            },
            resolver: options?.pointsEstimateResolver,
          }).catch((error) => {
            console.debug(
              `[fwa-points-estimate] stage=alliance_view outcome=unavailable clan=#${clanTag} opponent=#${opponentTag} error=${String(error)}`,
            );
            return null;
          })
        : null;
    const safeFwaPointsProjection =
      fwaPointsMatchupEvidence?.safeProjection ?? null;
    const storedFwaParticipantEvidence =
      !siteUpdatedForAlert
        ? resolveFwaStoredParticipantEvidence({
            currentWar: sub,
            activeWarId: warIdForReuse,
            activeWarStartTime: warStartTimeForReuse,
            activeOpponentTag: opponentTag,
            sameWarSyncRow: confirmedCurrentWarSyncRow,
          })
        : null;
    const displayState = resolveFwaMatchDisplayState({
      clanTag,
      opponentTag,
      syncNumber: finalResolvedCurrentSyncNum,
      currentPrimaryBalance,
      currentOpponentBalance,
      matchupEvidence: fwaPointsMatchupEvidence,
      safeProjection: safeFwaPointsProjection,
      storedEvidence: storedFwaParticipantEvidence,
      siteUpdatedForAlert,
    });
    const displayPrimaryBalance = displayState.primaryBalance;
    const displayOpponentBalance = displayState.opponentBalance;
    const hasPrimarySnapshot =
      primaryPoints !== null &&
      primaryPoints.balance !== null &&
      Number.isFinite(primaryPoints.balance);
    const usesEstimatedProjection = displayState.estimated;
    const usesDisplayOnlyProjection = displayState.displayOnlyFallback;
    const projectionWarningLine = displayState.warningLine;
    const derivedOutcome = displayState.projectedOutcome;
    const liveExpectedOutcome = resolveFwaOutcomeFromCurrentWarState({
      matchType,
      currentWarOutcome: sub?.outcome as "WIN" | "LOSE" | null | undefined,
      currentWarOutcomeConfirmed: appliedResolution.confirmed === true,
      projectedOutcome: usesDisplayOnlyProjection ? null : derivedOutcome,
    });
    const persistedCurrentWarOutcome =
      resolveCurrentWarOutcomeForPersistence({
        displayOnlyProjection: usesDisplayOnlyProjection,
        liveExpectedOutcome,
      });
    const currentWarPointsUpdate = buildCurrentWarPointsUpdate({
      currentWar: sub,
      activeWarId: warIdForReuse,
      activeWarStartTime: warStartTimeForReuse,
      activeOpponentTag: opponentTag,
      currentPrimaryBalance,
      currentOpponentBalance,
    });
    const preserveCurrentWarPoints =
      currentWarPointsUpdate.fwaPoints === undefined;
    if (preserveCurrentWarPoints) {
      console.debug(
        `[fwa-points-materialization] action=preserve_same_war_points clan=#${clanTag} opponent=#${opponentTag} reason=no_current_evidence`,
      );
    }
    const renderedWar = toCurrentWarIdentity(
      war?.startTime,
      war?.opponent?.tag,
    );
    if (guildId && renderedWar) {
      await saveCurrentWarMatchState({
        war: renderedWar,
        create: {
          guildId,
          clanTag: `#${clanTag}`,
          notify: false,
          channelId: "",
          matchType: matchType,
          inferredMatchType,
          fwaPoints: currentPrimaryBalance,
          opponentFwaPoints: currentOpponentBalance,
          outcome: usesDisplayOnlyProjection ? null : liveExpectedOutcome,
          warStartFwaPoints: currentPrimaryBalance,
          warEndFwaPoints: null,
        },
        update: {
          matchType: matchType,
          inferredMatchType,
          ...currentWarPointsUpdate,
          outcome: persistedCurrentWarOutcome,
          warEndFwaPoints: undefined,
        },
      });
    }
    const hasBothDisplayedBalances =
      hasFiniteFwaBalance(displayState.primaryDisplay) &&
      hasFiniteFwaBalance(displayState.opponentDisplay);
    const pointsLine =
      hasBothDisplayedBalances && safeFwaPointsProjection !== null
        ? `${usesEstimatedProjection ? "Estimated points" : "Persisted points"}: ${displayPrimaryBalance} - ${displayOpponentBalance}`
        : hasBothDisplayedBalances && !usesDisplayOnlyProjection
          ? `Points: ${displayPrimaryBalance} - ${displayOpponentBalance}`
          : `Points:\n${formatFwaParticipantDisplay(clanName, displayState.primaryDisplay)}\n${formatFwaParticipantDisplay(opponentName, displayState.opponentDisplay)}`;
    const verifyLink = `[cc:${opponentTag}](${buildCcVerifyUrl(opponentTag)})`;
    const warStartTimeForSync = warStartTimeForReuse;
    await persistClanPointsSyncIfCurrent({
      guildId,
      clanTag,
      warId: warIdForReuseNumber,
      warStartTime: warStartTimeForSync,
      siteCurrent: siteUpdatedForAlert,
      syncNum: siteSyncObservedForWrite,
      opponentTag,
      clanPoints: currentPrimaryBalance,
      opponentPoints: currentOpponentBalance,
      outcome: derivedOutcome,
      isFwa: syncIsFwaSignal,
      fetchedAtMs: primaryPoints?.fetchedAtMs ?? null,
      fetchReason: "match_render",
      matchType,
      opponentNotFound: opponentPoints?.notFound ?? false,
    });
    const syncRow = await pointsSyncService.getCurrentSyncForClan({
      guildId: guildId ?? "",
      clanTag,
      warId: warIdForReuse,
      warStartTime: warStartTimeForSync,
    });
    const primaryMismatch = siteUpdatedForAlert
      ? buildPointsMismatchWarning(
          clanName,
          sub?.fwaPoints ?? null,
          primaryPoints?.balance ?? null,
        )
      : null;
    const opponentMismatch = siteUpdatedForAlert
      ? buildPointsMismatchWarning(
          opponentName,
          sub?.opponentFwaPoints ?? null,
          opponentPoints?.balance ?? null,
        )
      : null;
    const siteSyncObserved = resolveObservedSyncNumberForMatchup({
      primarySnapshot: primaryPoints,
      opponentSnapshot: opponentPoints,
    });
    const syncMismatch = siteUpdatedForAlert
      ? buildSyncMismatchWarning(finalResolvedCurrentSyncNum, siteSyncObserved)
      : null;
    const siteMatchType: "FWA" | "BL" | "MM" | null =
      inferredFromPointsType &&
      (inferredFromPointsType.matchType === "FWA" ||
        inferredFromPointsType.matchType === "BL" ||
        inferredFromPointsType.matchType === "MM")
        ? inferredFromPointsType.matchType
        : null;
    const singleClanLinks = buildSingleClanMatchLinks({
      trackedClanTag: clanTag,
      opponentTag,
    });
    const mailChannelId = mailChannelByTag.get(clanTag) ?? null;
    const matchTypeForMailDecision =
      matchType === "FWA" || matchType === "BL" || matchType === "MM"
        ? matchType
        : "UNKNOWN";
    const hasConfirmedCurrentOutcome =
      appliedResolution.confirmed === true &&
      toWinLoseOutcome(sub?.outcome as "WIN" | "LOSE" | null | undefined) !==
        null;
    const safeProjectedMailOutcome =
      usesDisplayOnlyProjection &&
      matchType === "FWA" &&
      !hasConfirmedCurrentOutcome
        ? toWinLoseOutcome(derivedOutcome)
        : null;
    const mailOutcomeForDecision =
      safeProjectedMailOutcome ?? toWinLoseOutcome(liveExpectedOutcome);
    const mailOutcomeSource: FwaMailOutcomeSource =
      appliedResolution.confirmed === true &&
      toWinLoseOutcome(sub?.outcome as "WIN" | "LOSE" | null | undefined) !==
        null
        ? "confirmed_current_war"
        : siteUpdatedForAlert && mailOutcomeForDecision !== null
          ? "validated_current_website"
          : safeProjectedMailOutcome !== null
            ? "safe_persisted_projection"
            : "unresolved";
    logFwaMailOutcomeResolution({
      stage: "overview",
      guildId,
      clanTag,
      opponentTag,
      warId: warIdForReuse,
      syncNumber: finalResolvedCurrentSyncNum,
      source: mailOutcomeSource,
      outcome: mailOutcomeForDecision ?? "UNKNOWN",
    });
    const mailRevisionDecision =
      await resolveMailRevisionDecisionForRenderedState({
        client: client ?? null,
        guildId: guildId ?? "",
        tag: clanTag,
        hasMailChannel: Boolean(mailChannelId),
        inferredMatchType,
        emitDebugLog: mailStatusDebugEnabled,
        warId: warIdForReuseNumber,
        warStartMs: warStartTimeForSync?.getTime?.() ?? null,
        opponentTag,
        matchType: matchTypeForMailDecision,
        expectedOutcome:
          matchTypeForMailDecision === "FWA"
            ? (mailOutcomeForDecision ?? "UNKNOWN")
            : null,
        draft: revisionDraftByTag[clanTag] ?? null,
      });
    const mailSendGate = buildMailSendGateDecision(mailRevisionDecision);
    const mailProjection = buildOverviewMailDecisionProjection({
      decision: mailRevisionDecision,
      inferredMatchType,
    });
    const liveMailStatus = mailSendGate.mailStatus;
    const liveRevisionFields = mailSendGate.liveRevisionFields;
    const confirmedRevisionBaseline = mailSendGate.confirmedRevisionBaseline;
    const effectiveMatchType =
      mailRevisionDecision.effectiveRevisionFields?.matchType === "FWA" ||
      mailRevisionDecision.effectiveRevisionFields?.matchType === "BL" ||
      mailRevisionDecision.effectiveRevisionFields?.matchType === "MM"
        ? mailRevisionDecision.effectiveRevisionFields.matchType
        : matchType;
    const usesFwaDisplayOnlyProjection =
      effectiveMatchType === "FWA" && usesDisplayOnlyProjection;
    const projectedFwaOutcome =
      toWinLoseOutcome(liveExpectedOutcome) ?? toWinLoseOutcome(derivedOutcome);
    const effectiveExpectedOutcome = resolveEffectiveFwaOutcome({
      matchType: effectiveMatchType,
      explicitOutcome:
        mailRevisionDecision.effectiveRevisionFields?.expectedOutcome ?? null,
      projectedOutcome: projectedFwaOutcome,
    });
    const validationState = buildSyncValidationState({
      syncRow,
      currentWarId: warIdForReuse,
      currentWarStartTime: warStartTimeForSync,
      siteCurrent: siteUpdatedForAlert,
      syncNum: siteSyncObservedForWrite,
      opponentTag,
      clanPoints: primaryPoints?.balance ?? null,
      opponentPoints: opponentPoints?.balance ?? null,
      outcome: derivedOutcome,
      isFwa: syncIsFwaSignal,
      effectiveMatchType,
      effectiveExpectedOutcome,
      opponentNotFound: opponentPoints?.notFound ?? false,
    });
    const pointsSyncStatus = validationState.statusLine;
    const storedSyncSummary = buildStoredSyncSummary({
      syncRow,
      canonicalSyncNum: finalResolvedCurrentSyncNum,
      warId: warIdForReuse,
      warStartTime: warStartTimeForSync,
      opponentNotFound: opponentPoints?.notFound ?? false,
      validationState,
    });
    const opponentActiveFwaEvidence = resolveOpponentActiveFwaEvidence({
      opponentActiveFwa: opponentPoints?.activeFwa,
      opponentNotFound: opponentPoints?.notFound ?? false,
      resolutionSource: appliedResolution.source,
    });
    const effectiveMismatchWarnings = buildEffectiveMatchMismatchWarnings({
      siteUpdated: siteUpdatedForAlert,
      effectiveMatchType,
      effectiveExpectedOutcome,
      projectedOutcome: derivedOutcome,
      opponentActiveFwaEvidence,
    });
    const validationMismatchLines = storedSyncSummary.stateLine
      ? validationState.differences.join("\n")
      : "";
    const allianceLowConfidenceMismatchEvidence =
      isLowConfidenceAllianceMismatchScenario({
        siteUpdated: siteUpdatedForAlert,
        opponentNotFound: opponentPoints?.notFound ?? false,
        opponentActiveFwaEvidence,
        resolutionSource: appliedResolution.source,
      });
    const isWarChangingState = Boolean(storedSyncSummary.stateLine);
    const mismatchLines = allianceLowConfidenceMismatchEvidence
      ? ""
      : isWarChangingState
        ? validationMismatchLines
        : [
            primaryMismatch,
            opponentMismatch,
            syncMismatch,
            effectiveMismatchWarnings.outcomeMismatch,
            effectiveMismatchWarnings.matchTypeVsFwaMismatch,
            validationMismatchLines,
          ]
            .filter(Boolean)
            .join("\n");
    const hasMismatch = Boolean(
      primaryMismatch ||
      opponentMismatch ||
      syncMismatch ||
      effectiveMismatchWarnings.outcomeMismatch ||
      effectiveMismatchWarnings.matchTypeVsFwaMismatch ||
      validationState.differences.length > 0,
    );
    const effectiveInferredMatchType =
      mailProjection.effectiveInferredMatchType;
    if (effectiveInferredMatchType) hasAnyInferredMatchType = true;
    const mailStatusEmoji = liveMailStatus.mailStatusEmoji;
    const mailBlockedReason = mailProjection.mailBlockedReason;
    const mailBlockedReasonLine = mailProjection.mailBlockedReasonLine;
    const inferredWarningLines = buildInferredMatchWarningLines({
      inferredMatchType: effectiveInferredMatchType,
      mailBlockedReason,
      includeSpacer: true,
    });
    const mailLifecycleStatusLine = mailProjection.mailLifecycleStatusLine;
    const mailDebugLines = mailStatusDebugEnabled
      ? buildMailStatusDebugLines(liveMailStatus.debug)
      : [];
    const compactCopyLine = buildFwaMatchCompactCopyLine({
      mailStatusEmoji,
      clanName,
      opponentName,
      opponentTag: opponentTag || null,
      matchType: effectiveMatchType,
      outcome: effectiveExpectedOutcome ?? "UNKNOWN",
    });

    if (effectiveMatchType === "FWA") {
      const warnSuffix = effectiveInferredMatchType
        ? ` :warning: ${verifyLink}`
        : "";
      const matchHeader = buildMatchStatusHeader({
        clanName,
        clanTag,
        opponentName,
        opponentTag,
        matchType: effectiveMatchType,
        outcome: effectiveExpectedOutcome ?? "UNKNOWN",
        mailStatusEmoji,
      });
      if (includeInOverview) {
        embed.addFields({
          name: matchHeader,
          value: [
            projectionWarningLine,
            pointsLine,
            pointsSyncStatus,
            storedSyncSummary.stateLine,
            mailLifecycleStatusLine,
            `Match Type: **FWA${warnSuffix}**`,
            `Outcome: **${effectiveExpectedOutcome ?? "UNKNOWN"}**`,
            `War State: **${clanWarStateLine}**`,
            `Time Remaining: **${clanTimeRemainingLine}**`,
            mismatchLines,
            ...mailDebugLines,
          ]
            .filter(Boolean)
            .join("\n"),
          inline: false,
        });
        copyLines.push(compactCopyLine);
      }
    } else {
      const warnSuffix = effectiveInferredMatchType
        ? ` :warning: ${verifyLink}`
        : "";
      const matchHeader = buildMatchStatusHeader({
        clanName,
        clanTag,
        opponentName,
        opponentTag,
        matchType: effectiveMatchType,
        outcome: effectiveExpectedOutcome ?? "UNKNOWN",
        mailStatusEmoji,
      });
      if (includeInOverview) {
        embed.addFields({
          name: matchHeader,
          value: [
            pointsSyncStatus,
            storedSyncSummary.stateLine,
            mailLifecycleStatusLine,
            `Match Type: **${effectiveMatchType}${warnSuffix}**`,
            `War State: **${clanWarStateLine}**`,
            `Time Remaining: **${clanTimeRemainingLine}**`,
            mismatchLines,
            ...mailDebugLines,
          ]
            .filter(Boolean)
            .join("\n"),
          inline: false,
        });
        copyLines.push(compactCopyLine);
      }
    }

    const clanWinnerMarker = getWinnerMarkerForSide(
      effectiveExpectedOutcome ?? null,
      "clan",
    );
    const opponentWinnerMarker = getWinnerMarkerForSide(
      effectiveExpectedOutcome ?? null,
      "opponent",
    );
    const singleDescription = [
      pointsSyncStatus,
      storedSyncSummary.stateLine,
      ...inferredWarningLines,
      projectionWarningLine ?? "",
      mailBlockedReasonLine ?? "",
      mailLifecycleStatusLine,
      `Match Type: **${effectiveMatchType}${effectiveInferredMatchType ? " :warning:" : ""}**${
        effectiveInferredMatchType ? ` ${verifyLink}` : ""
      }`,
      effectiveMatchType === "FWA"
        ? `Expected outcome: **${effectiveExpectedOutcome ?? "UNKNOWN"}**`
        : "",
      `War state: **${formatWarStateLabel(warState)}**`,
      `Time remaining: **${getWarStateRemaining(war, warState)}**`,
      `Sync #: **${storedSyncSummary.syncLine}**`,
      storedSyncSummary.updatedLine
        ? `Last points fetch: **${storedSyncSummary.updatedLine}**`
        : "",
      mismatchLines,
      ...mailDebugLines,
    ]
      .filter(Boolean)
      .join("\n");
    const syncActionSiteOutcome = deriveSyncActionSiteOutcome({
      siteMatchType,
      projectedOutcome: derivedOutcome,
    });
    const syncAction: MatchView["syncAction"] =
      siteUpdatedForAlert && hasMismatch
        ? {
            tag: clanTag,
            siteMatchType,
            siteFwaPoints: primaryPoints?.balance ?? null,
            siteOpponentFwaPoints: opponentPoints?.balance ?? null,
            siteOutcome: syncActionSiteOutcome,
            siteSyncNumber: siteSyncObserved,
          }
        : null;
    if (syncAction) syncActionAvailableCount += 1;
    singleViews[clanTag] = {
      embed: new EmbedBuilder()
        .setTitle(
          buildMatchStatusHeader({
            clanName,
            clanTag,
            opponentName,
            opponentTag,
            matchType: effectiveMatchType,
            outcome: effectiveExpectedOutcome ?? "UNKNOWN",
            mailStatusEmoji,
          }),
        )
        .setDescription(singleDescription)
        .setColor(
          resolveSingleClanMatchEmbedColor({
            effectiveMatchType,
            effectiveExpectedOutcome,
          }),
        )
        .addFields(
          {
            name: usesFwaDisplayOnlyProjection && safeFwaPointsProjection !== null
              ? usesEstimatedProjection
                ? "Estimated Points"
                : "Persisted Points"
              : singleClanLinks.pointsFieldName,
            value:
              effectiveMatchType === "FWA"
                ? safeFwaPointsProjection !== null &&
                  displayPrimaryBalance !== null &&
                  displayOpponentBalance !== null
                  ? `${clanName}: **${displayPrimaryBalance}**${clanWinnerMarker}\n${opponentName}: **${displayOpponentBalance}**${opponentWinnerMarker}`
                  : `${formatFwaParticipantDisplay(clanName, displayState.primaryDisplay)}\n${formatFwaParticipantDisplay(opponentName, displayState.opponentDisplay)}`
                : hasPrimarySnapshot
                  ? `${clanName}: **${primaryPoints?.balance}**`
                  : "Unavailable",
            inline: true,
          },
          {
            name: singleClanLinks.linksFieldName,
            value: singleClanLinks.linksFieldValue,
            inline: true,
          },
        ),
      copyText: limitDiscordContent(compactCopyLine),
      matchTypeAction:
        effectiveInferredMatchType &&
        (effectiveMatchType === "FWA" ||
          effectiveMatchType === "BL" ||
          effectiveMatchType === "MM")
          ? { tag: clanTag, currentType: effectiveMatchType }
          : null,
      matchTypeCurrent: effectiveMatchType as "FWA" | "BL" | "MM" | "SKIP",
      inferredMatchType: effectiveInferredMatchType,
      outcomeAction:
        effectiveMatchType === "FWA" &&
        (effectiveExpectedOutcome === "WIN" ||
          effectiveExpectedOutcome === "LOSE")
          ? { tag: clanTag, currentOutcome: effectiveExpectedOutcome }
          : null,
      syncAction,
      warToken: encodeCurrentWarToken(renderedWar),
      clanName,
      clanTag,
      mailStatusEmoji,
      lifecycleStatus: mailProjection.lifecycleStatus,
      hasMailChannel: Boolean(mailChannelId),
      liveRevisionFields,
      confirmedRevisionBaseline,
      effectiveRevisionFields: mailRevisionDecision.effectiveRevisionFields,
      appliedDraftRevision: mailRevisionDecision.appliedDraftRevision,
      draftDiffersFromBaseline: mailRevisionDecision.draftDiffersFromBaseline,
      projectedFwaOutcome,
      mailAction: {
        tag: clanTag,
        enabled: mailProjection.mailActionEnabled,
        reason: mailBlockedReason,
      },
    };
  }

  const overviewNotes: string[] = [];
  overviewNotes.push(`Source of truth ${sourceOfTruthSyncLine}`);
  if (hasAnyInferredMatchType) {
    overviewNotes.push(MATCHTYPE_WARNING_LEGEND);
  }
  if (missedSyncTags.size > 0) {
    overviewNotes.push(
      `Ignored missed sync clans: **${missedSyncTags.size}** (started >2h after alliance war start or still no war past 2h).`,
    );
  }
  if (overviewNotes.length > 0) {
    embed.setDescription(overviewNotes.join("\n\n"));
  }
  logFwaMatchTelemetry(
    "overview_built",
    `clans=${includedTracked.length} inferred_match_type=${hasAnyInferredMatchType ? 1 : 0} sync_action_available=${syncActionAvailableCount} missed_sync=${missedSyncTags.size} source_sync=${sourceSync ?? "unknown"}`,
  );

  return {
    embed,
    copyText: limitDiscordContent(copyLines.join("\n")),
    singleViews,
  };
}

export const buildTrackedMatchOverviewForTest = buildTrackedMatchOverview;

export async function runForceSyncDataCommand(
  interaction: ChatInputCommandInteraction,
  cocService: CoCService,
): Promise<void> {
  const visibility =
    interaction.options.getString("visibility", false) ?? "private";
  const isPublic = visibility === "public";
  const warLookupCache: WarLookupCache = new Map();
  await interaction.deferReply({ ephemeral: !isPublic });

  const rawTag = interaction.options.getString("tag", true);
  const tag = normalizeTag(rawTag);
  const datapoint = interaction.options.getString("datapoint", false) ?? "all";
  const trackedClan = await prisma.trackedClan.findFirst({
    where: { tag: { equals: `#${tag}`, mode: "insensitive" } },
    select: { tag: true, name: true },
  });
  if (!trackedClan) {
    await interaction.editReply(`Clan #${tag} is not in tracked clans.`);
    return;
  }

  const settings = new SettingsService();
  const sourceSync = await getSourceOfTruthSync(
    settings,
    interaction.guildId ?? null,
  );
  const war = await getCurrentWarCached(cocService, tag, warLookupCache).catch(
    () => null,
  );
  const opponentTag = normalizeTag(String(war?.opponent?.tag ?? ""));
  const fresh = await scrapeClanPoints(tag, "manual_refresh", {
    manualForceBypass: true,
    caller: "command",
  });
  const directOpponentSnapshot = opponentTag
    ? await scrapeClanPoints(opponentTag, "manual_refresh", {
        manualForceBypass: true,
        caller: "command",
      }).catch(() => null)
    : null;
  const matchupEvidence = resolveForceSyncMatchupEvidence({
    trackedClanTag: tag,
    opponentTag,
    sourceSync,
    primarySnapshot: fresh,
    directOpponentSnapshot,
  });
  const opponentSnapshot = matchupEvidence.opponentSnapshot;
  const siteCurrent = matchupEvidence.siteCurrent;
  const siteSyncNum = resolveObservedSyncNumberForMatchup({
    primarySnapshot: fresh,
    opponentSnapshot,
  });
  const opponentBalanceFromSnapshot =
    opponentSnapshot?.balance !== null &&
    opponentSnapshot?.balance !== undefined &&
    Number.isFinite(opponentSnapshot.balance)
      ? Math.trunc(opponentSnapshot.balance)
      : null;
  const opponentBalanceFromPrimary = opponentTag
    ? deriveOpponentBalanceFromPrimarySnapshot(fresh, tag, opponentTag)
    : null;
  const opponentBalance =
    opponentBalanceFromSnapshot ??
    (opponentBalanceFromPrimary !== null &&
    Number.isFinite(opponentBalanceFromPrimary)
      ? Math.trunc(opponentBalanceFromPrimary)
      : null);
  const currentWar = interaction.guildId
    ? await prisma.currentWar.findUnique({
        where: {
          clanTag_guildId: {
            guildId: interaction.guildId,
            clanTag: `#${tag}`,
          },
        },
        select: {
          warId: true,
          startTime: true,
        },
      })
    : null;
  const warStartTimeForSync = getWarStartDateForSync(
    currentWar?.startTime ?? null,
    war,
  );
  const projectedOutcome =
    opponentTag &&
    fresh.balance !== null &&
    Number.isFinite(fresh.balance) &&
    opponentBalance !== null &&
    Number.isFinite(opponentBalance)
      ? deriveProjectedOutcome(
          tag,
          opponentTag,
          fresh.balance,
          opponentBalance,
          siteSyncNum,
        )
      : null;
  const persistenceOutcome = await persistClanPointsSyncIfCurrent({
    guildId: interaction.guildId,
    clanTag: tag,
    warId: currentWar?.warId ?? null,
    warStartTime: warStartTimeForSync,
    siteCurrent,
    syncNum: siteSyncNum,
    opponentTag,
    clanPoints:
      fresh.balance !== null && Number.isFinite(fresh.balance)
        ? Math.trunc(fresh.balance)
        : null,
    opponentPoints: opponentBalance,
    outcome: projectedOutcome,
    isFwa: fresh.activeFwa,
    fetchedAtMs: fresh.fetchedAtMs,
    fetchReason: "manual_refresh",
    opponentNotFound: opponentSnapshot?.notFound ?? false,
  });
  const currentnessLine = !opponentTag
    ? "Current-matchup proof: unavailable (no active war opponent)."
    : siteCurrent
      ? matchupEvidence.usedTrackedFallback &&
        !matchupEvidence.siteCurrentFromPrimary
        ? "Current-matchup proof: established via tracked-clan fallback evidence."
        : matchupEvidence.siteCurrentFromPrimary
          ? "Current-matchup proof: established via primary winner-box evidence."
          : "Current-matchup proof: established via direct opponent evidence."
      : "Current-matchup proof: not established from primary/direct/fallback evidence for the active opponent.";
  const hasWarIdentity =
    (currentWar?.warId !== null &&
      currentWar?.warId !== undefined &&
      Number.isFinite(currentWar.warId)) ||
    warStartTimeForSync instanceof Date;
  const persistenceLine =
    persistenceOutcome === "full"
      ? "ClanPointsSync updated for current war."
      : persistenceOutcome === "checkpoint"
        ? "ClanPointsSync sync checkpoint updated for current war."
        : !interaction.guildId
          ? "ClanPointsSync not updated (server context required)."
          : !siteCurrent
            ? "ClanPointsSync not updated because current-matchup proof is still missing."
            : !hasWarIdentity
              ? "ClanPointsSync not updated because active-war identity could not be resolved."
              : "ClanPointsSync not updated (no eligible same-war row for checkpoint-only write).";

  await interaction.editReply(
    [
      `Forced sync complete for #${tag} (${datapoint === "all" ? "points + syncNum" : datapoint}).`,
      `Point balance: ${
        fresh.balance !== null && Number.isFinite(fresh.balance)
          ? `**${formatPoints(fresh.balance)}**`
          : "unavailable"
      }`,
      `Site sync #: ${siteSyncNum !== null ? `#${siteSyncNum}` : "unknown"}`,
      `Active FWA: ${fresh.activeFwa === null ? "unknown" : fresh.activeFwa ? "YES" : "NO"}`,
      currentnessLine,
      persistenceLine,
    ].join("\n"),
  );
}

export async function runForceSyncMailCommand(
  interaction: ChatInputCommandInteraction,
  cocService: CoCService,
): Promise<void> {
  const visibility =
    interaction.options.getString("visibility", false) ?? "private";
  const isPublic = visibility === "public";
  await interaction.deferReply({ ephemeral: !isPublic });

  if (!interaction.guildId) {
    await interaction.editReply("This command can only be used in a server.");
    return;
  }

  const tag = normalizeTag(interaction.options.getString("tag", true));
  const messageID = interaction.options.getString("message_id", true).trim();
  const messageTypeRaw = interaction.options.getString("message_type", true);
  const parsedType = parseForceMailMessageType(messageTypeRaw);
  if (!parsedType) {
    await interaction.editReply("Invalid `message_type`.");
    return;
  }
  if (!messageID) {
    await interaction.editReply("Please provide `message_id`.");
    return;
  }

  const trackedClan = await prisma.trackedClan.findFirst({
    where: { tag: { equals: `#${tag}`, mode: "insensitive" } },
    select: { tag: true, name: true },
  });
  if (!trackedClan) {
    await interaction.editReply(`Clan #${tag} is not in tracked clans.`);
    return;
  }

  const existing = await prisma.currentWar.findUnique({
    where: {
      clanTag_guildId: {
        guildId: interaction.guildId,
        clanTag: `#${tag}`,
      },
    },
    select: {
      warId: true,
      matchType: true,
      outcome: true,
      startTime: true,
      opponentTag: true,
    },
  });
  const currentWar = await getCurrentWarCached(cocService, tag).catch(
    () => null,
  );
  const opponentTag =
    normalizeTag(String(currentWar?.opponent?.tag ?? "")) ||
    normalizeTag(String(existing?.opponentTag ?? ""));
  const warStartMsFromApi = parseCocApiTime(currentWar?.startTime);
  const warStartMs =
    existing?.startTime?.getTime() ?? warStartMsFromApi ?? null;
  const warIdText =
    existing?.warId !== null &&
    existing?.warId !== undefined &&
    Number.isFinite(existing.warId)
      ? String(Math.trunc(existing.warId))
      : null;
  let validatedMailReference: { channelId: string; messageId: string } | null =
    null;
  if (parsedType.messageType === "mail") {
    if (!warIdText || !Number.isFinite(Number(warIdText))) {
      await interaction.editReply(
        "Cannot sync mail lifecycle: active war id is unresolved for this clan.",
      );
      return;
    }
    const validated = await validateForceSyncMailReferenceForActiveWar({
      interaction,
      tag,
      messageId: messageID,
      expectedWarId: warIdText,
      expectedOpponentTag: opponentTag || null,
    });
    if (!validated.ok) {
      await interaction.editReply(
        [
          `Could not sync active-war mail reference for #${tag}.`,
          `Validation failed: ${validated.reason}`,
          "Lifecycle row was not updated.",
        ].join("\n"),
      );
      return;
    }
    validatedMailReference = {
      channelId: validated.channelId,
      messageId: validated.messageId,
    };
  }
  const nowUnix = Math.floor(Date.now() / 1000);
  const syncBaselineRow = await pointsSyncService
    .getCurrentSyncForClan({
      guildId: interaction.guildId,
      clanTag: tag,
      warId: warIdText,
      warStartTime:
        warStartMs !== null && Number.isFinite(warStartMs)
          ? new Date(Math.trunc(warStartMs))
          : null,
    })
    .catch(() => null);
  const syncBaseline = resolvePostedRevisionFromSyncRow(
    syncBaselineRow
      ? {
          lastKnownMatchType: syncBaselineRow.lastKnownMatchType ?? null,
          lastKnownOutcome: syncBaselineRow.lastKnownOutcome ?? null,
          isFwa: syncBaselineRow.isFwa ?? null,
        }
      : null,
  );
  const current = await getCurrentWarMailConfig(interaction.guildId, tag);
  const matchType = existing?.matchType ?? syncBaseline?.matchType ?? "UNKNOWN";
  const expectedOutcome: "WIN" | "LOSE" | "UNKNOWN" | null =
    existing?.outcome === "WIN" || existing?.outcome === "LOSE"
      ? existing.outcome
      : (syncBaseline?.expectedOutcome ?? "UNKNOWN");

  const next: MatchMailConfig = {
    ...current,
    lastWarStartMs: warStartMs,
    lastWarId: warIdText,
    lastOpponentTag: opponentTag || null,
    lastMatchType: matchType,
    lastExpectedOutcome: expectedOutcome,
  };
  if (parsedType.messageType === "mail") {
    next.lastDataChangedAtUnix = nowUnix;
  }

  await saveCurrentWarMailConfig({
    guildId: interaction.guildId,
    tag,
    channelId: interaction.channelId,
    mailConfig: next,
  });

  if (parsedType.messageType === "mail") {
    await persistActiveWarMailLifecycle({
      guildId: interaction.guildId,
      clanTag: tag,
      warId: Number(warIdText),
      warStartTime: existing?.startTime ?? null,
      opponentTag: opponentTag || null,
      channelId: validatedMailReference?.channelId ?? interaction.channelId,
      messageId: validatedMailReference?.messageId ?? messageID,
    });
    const checkpointSyncRow = await pointsSyncService
      .getCurrentSyncForClan({
        guildId: interaction.guildId,
        clanTag: tag,
        warId: warIdText,
        warStartTime: existing?.startTime ?? null,
      })
      .catch(() => null);
    await pointsSyncService
      .markConfirmedByClanMail({
        guildId: interaction.guildId,
        clanTag: tag,
        warId: warIdText,
        warStartTime: existing?.startTime ?? null,
        matchType: next.lastMatchType ?? null,
        outcome: next.lastExpectedOutcome ?? null,
        syncNum: checkpointSyncRow?.syncNum ?? null,
        points: checkpointSyncRow?.clanPoints ?? null,
      })
      .catch(() => undefined);
  } else {
    await postedMessageService.savePostedMessage({
      guildId: interaction.guildId,
      clanTag: tag,
      type: parsedType.messageType,
      event:
        parsedType.messageType === "notify"
          ? (parsedType.notifyType ?? null)
          : null,
      warId: warIdText,
      syncNum: null,
      channelId: interaction.channelId,
      messageId: messageID,
      messageUrl: buildDiscordMessageUrl(
        interaction.guildId,
        interaction.channelId,
        messageID,
      ),
      configHash: null,
    });
  }

  const messageTypeLabel =
    parsedType.messageType === "mail"
      ? "mail"
      : `notify:${parsedType.notifyType?.replace("_", " ") ?? "unknown"}`;
  await interaction.editReply(
    [
      `Force message-reference repair complete for #${tag}.`,
      `Message type: **${messageTypeLabel}**`,
      `Message ID: \`${messageID}\``,
      `War start: ${warStartMs !== null ? `<t:${Math.floor(warStartMs / 1000)}:F>` : "unknown"}`,
      `Match type: **${next.lastMatchType ?? "UNKNOWN"}**`,
      `Expected outcome: **${next.lastExpectedOutcome ?? "UNKNOWN"}**`,
      parsedType.messageType === "mail"
        ? "Validation: tracked message exists in this channel and matches active-war identity."
        : null,
      parsedType.messageType === "mail"
        ? `Mail lifecycle saved in **WarMailLifecycle**.`
        : `Posted message tracking saved in **ClanPostedMessage**.`,
    ]
      .filter((line): line is string => Boolean(line))
      .join("\n"),
  );
}

export async function runForceSyncWarIdCommand(
  interaction: ChatInputCommandInteraction,
): Promise<void> {
  const visibility =
    interaction.options.getString("visibility", false) ?? "private";
  const isPublic = visibility === "public";
  await interaction.deferReply({ ephemeral: !isPublic });

  type WarIdTable = "currentwar" | "clanwarhistory" | "warattacks";
  const table = interaction.options.getString(
    "table",
    false,
  ) as WarIdTable | null;
  if (table) {
    const tagRaw = interaction.options.getString("tag", false);
    const tag = tagRaw ? normalizeTag(tagRaw) : null;
    const confirm = interaction.options.getBoolean("confirm", false) ?? false;
    const overwrite =
      interaction.options.getBoolean("overwrite", false) ?? false;
    const setWarId = interaction.options.getInteger("set_war_id", false);
    const filterWarId = interaction.options.getInteger("filter_war_id", false);
    const syncNumber = interaction.options.getInteger("sync_number", false);
    const opponentTagRaw = interaction.options.getString("opponent_tag", false);
    const opponentTag = opponentTagRaw ? normalizeTag(opponentTagRaw) : null;
    const warStartTimeRaw =
      interaction.options.getString("war_start_time", false)?.trim() ?? null;
    const warStartTime = warStartTimeRaw ? new Date(warStartTimeRaw) : null;
    if (warStartTime && Number.isNaN(warStartTime.getTime())) {
      await interaction.editReply(
        "Invalid `war_start_time`. Use ISO UTC, e.g. `2026-03-04T07:00:00.000Z`.",
      );
      return;
    }
    if (setWarId !== null && setWarId <= 0) {
      await interaction.editReply("`set_war_id` must be a positive integer.");
      return;
    }
    if (filterWarId !== null && filterWarId <= 0) {
      await interaction.editReply(
        "`filter_war_id` must be a positive integer.",
      );
      return;
    }

    if (table === "warattacks") {
      await interaction.editReply(
        "`table=warattacks` is deprecated. WarAttacks is current-war staging only now; repair `CurrentWar` or `ClanWarHistory` instead.",
      );
      return;
    }

    if (table === "currentwar") {
      if (
        setWarId !== null &&
        overwrite &&
        (tag === null || warStartTime === null)
      ) {
        await interaction.editReply(
          "For `table=currentwar` with `set_war_id`, include both `tag` and `war_start_time` so only one row is targeted.",
        );
        return;
      }
      const rows = await prisma.$queryRaw<
        Array<{
          id: number;
          clanTag: string;
          warStartTime: Date | null;
          syncNumber: number | null;
          opponentTag: string | null;
          existingWarId: number | null;
          targetWarId: number | null;
        }>
      >(
        Prisma.sql`
          WITH base_max AS (
            SELECT GREATEST(
              COALESCE((SELECT MAX("warId") FROM "ClanWarHistory"), 0),
              COALESCE((SELECT MAX("warId") FROM "CurrentWar"), 0)
            ) AS max_war_id
          ),
          candidates AS (
            SELECT
              cw."id",
              cw."clanTag",
              cw."startTime" AS "warStartTime",
              cw."syncNum" AS "syncNumber",
              cw."opponentTag" AS "opponentTag",
              cw."warId" AS "existingWarId",
              ROW_NUMBER() OVER (ORDER BY cw."id" ASC) AS rn
            FROM "CurrentWar" cw
            WHERE 1=1
              ${tag ? Prisma.sql`AND UPPER(REPLACE(cw."clanTag",'#','')) = ${tag}` : Prisma.empty}
              ${warStartTime ? Prisma.sql`AND cw."startTime" = ${warStartTime}` : Prisma.empty}
              ${syncNumber !== null ? Prisma.sql`AND cw."syncNum" = ${syncNumber}` : Prisma.empty}
              ${opponentTag ? Prisma.sql`AND UPPER(REPLACE(cw."opponentTag",'#','')) = ${opponentTag}` : Prisma.empty}
              ${filterWarId !== null ? Prisma.sql`AND cw."warId" = ${filterWarId}` : Prisma.empty}
              ${overwrite ? Prisma.empty : Prisma.sql`AND cw."warId" IS NULL`}
          )
          SELECT
            c."id",
            c."clanTag",
            c."warStartTime",
            c."syncNumber",
            c."opponentTag",
            c."existingWarId",
            ${
              setWarId !== null
                ? Prisma.sql`${setWarId}`
                : Prisma.sql`(b.max_war_id + c.rn)::int`
            } AS "targetWarId"
          FROM candidates c
          CROSS JOIN base_max b
          WHERE c."existingWarId" IS DISTINCT FROM ${
            setWarId !== null
              ? Prisma.sql`${setWarId}`
              : Prisma.sql`(b.max_war_id + c.rn)::int`
          }
          ORDER BY c."clanTag" ASC
        `,
      );
      if (setWarId !== null && rows.length > 1) {
        await interaction.editReply(
          "Refusing to set one `set_war_id` across multiple CurrentWar rows. Add tighter filters.",
        );
        return;
      }
      if (setWarId !== null && rows.length === 1) {
        const existingWarIdRows = await prisma.$queryRaw<
          Array<{ count: bigint | number }>
        >(
          Prisma.sql`
            SELECT SUM(cnt)::bigint AS count
            FROM (
              SELECT COUNT(*)::bigint AS cnt
              FROM "ClanWarHistory"
              WHERE "warId" = ${setWarId}
              UNION ALL
              SELECT COUNT(*)::bigint AS cnt
              FROM "CurrentWar"
              WHERE "warId" = ${setWarId}
                AND "id" <> ${rows[0].id}
            ) s
          `,
        );
        const taken = Number(existingWarIdRows[0]?.count ?? 0);
        if (taken > 0) {
          await interaction.editReply(
            `set_war_id=${setWarId} is already used in CurrentWar/ClanWarHistory. Choose a unique warId.`,
          );
          return;
        }
      }
      const previewLines = rows.slice(0, 20).map((row) => {
        const warStart = row.warStartTime
          ? row.warStartTime.toISOString()
          : "unknown";
        const sync = row.syncNumber ?? "unknown";
        const opp = row.opponentTag
          ? `#${normalizeTag(row.opponentTag)}`
          : "unknown";
        return `CurrentWar row: warStartTime=${warStart}, syncNumber=${sync}, clanTag=#${normalizeTag(
          row.clanTag,
        )}, opponentTag=${opp}, existingWarId=${row.existingWarId ?? "null"} -> targetWarId=${row.targetWarId}`;
      });
      const lines = [
        "Table: CurrentWar",
        `Matched rows: ${rows.length}`,
        ...previewLines,
        rows.length > 20 ? `...and ${rows.length - 20} more row(s).` : "",
      ].filter(Boolean);
      if (!confirm) {
        lines.push("No writes executed. Re-run with `confirm:true` to apply.");
        await interaction.editReply(truncateDiscordContent(lines.join("\n")));
        return;
      }
      const updated = Number(
        await prisma.$executeRaw(
          Prisma.sql`
            WITH base_max AS (
              SELECT GREATEST(
                COALESCE((SELECT MAX("warId") FROM "ClanWarHistory"), 0),
                COALESCE((SELECT MAX("warId") FROM "CurrentWar"), 0)
              ) AS max_war_id
            ),
            base_rows AS (
              SELECT
                cw."id",
                cw."warId" AS "existingWarId",
                ROW_NUMBER() OVER (ORDER BY cw."id" ASC) AS rn
              FROM "CurrentWar" cw
              WHERE 1=1
                ${tag ? Prisma.sql`AND UPPER(REPLACE(cw."clanTag",'#','')) = ${tag}` : Prisma.empty}
                ${warStartTime ? Prisma.sql`AND cw."startTime" = ${warStartTime}` : Prisma.empty}
                ${syncNumber !== null ? Prisma.sql`AND cw."syncNum" = ${syncNumber}` : Prisma.empty}
                ${opponentTag ? Prisma.sql`AND UPPER(REPLACE(cw."opponentTag",'#','')) = ${opponentTag}` : Prisma.empty}
                ${filterWarId !== null ? Prisma.sql`AND cw."warId" = ${filterWarId}` : Prisma.empty}
                ${overwrite ? Prisma.empty : Prisma.sql`AND cw."warId" IS NULL`}
            ),
            candidates AS (
              SELECT
                br."id",
                ${
                  setWarId !== null
                    ? Prisma.sql`${setWarId}`
                    : Prisma.sql`(b.max_war_id + br.rn)::int`
                } AS "targetWarId"
              FROM base_rows br
              CROSS JOIN base_max b
              WHERE br."existingWarId" IS DISTINCT FROM ${
                setWarId !== null
                  ? Prisma.sql`${setWarId}`
                  : Prisma.sql`(b.max_war_id + br.rn)::int`
              }
            )
            UPDATE "CurrentWar" cw
            SET "warId" = c."targetWarId"
            FROM candidates c
            WHERE cw."id" = c."id"
          `,
        ),
      );
      lines.push(`Updated CurrentWar rows: **${updated}**`);
      lines.push(
        "Note: This command is DB-only (no external API scrape calls).",
      );
      await interaction.editReply(truncateDiscordContent(lines.join("\n")));
      return;
    }

    if (table === "clanwarhistory") {
      if (setWarId === null) {
        await interaction.editReply(
          "For `table=clanwarhistory`, provide `set_war_id` (explicit target warId).",
        );
        return;
      }
      const rows = await prisma.$queryRaw<
        Array<{
          clanTag: string;
          warStartTime: Date;
          syncNumber: number | null;
          opponentTag: string | null;
          warId: number;
        }>
      >(
        Prisma.sql`
          SELECT h."clanTag", h."warStartTime", h."syncNumber", h."opponentTag", h."warId"
          FROM "ClanWarHistory" h
          WHERE 1=1
            ${tag ? Prisma.sql`AND UPPER(REPLACE(h."clanTag",'#','')) = ${tag}` : Prisma.empty}
            ${warStartTime ? Prisma.sql`AND h."warStartTime" = ${warStartTime}` : Prisma.empty}
            ${syncNumber !== null ? Prisma.sql`AND h."syncNumber" = ${syncNumber}` : Prisma.empty}
            ${opponentTag ? Prisma.sql`AND UPPER(REPLACE(h."opponentTag",'#','')) = ${opponentTag}` : Prisma.empty}
            ${filterWarId !== null ? Prisma.sql`AND h."warId" = ${filterWarId}` : Prisma.empty}
            ${overwrite ? Prisma.empty : Prisma.sql`AND h."warId" IS DISTINCT FROM ${setWarId}`}
          ORDER BY h."warStartTime" DESC
        `,
      );
      const lines = [
        "Table: ClanWarHistory",
        `Matched rows: ${rows.length}`,
        ...rows.slice(0, 20).map((row) => {
          const warStart = row.warStartTime
            ? row.warStartTime.toISOString()
            : "unknown";
          const opp = row.opponentTag
            ? `#${normalizeTag(row.opponentTag)}`
            : "unknown";
          return `ClanWarHistory row: warStartTime=${warStart}, syncNumber=${row.syncNumber ?? "unknown"}, clanTag=#${normalizeTag(
            row.clanTag,
          )}, opponentTag=${opp}, existingWarId=${row.warId} -> targetWarId=${setWarId}`;
        }),
        rows.length > 20 ? `...and ${rows.length - 20} more row(s).` : "",
      ].filter(Boolean);
      if (!confirm) {
        lines.push("No writes executed. Re-run with `confirm:true` to apply.");
        await interaction.editReply(truncateDiscordContent(lines.join("\n")));
        return;
      }
      if (rows.length !== 1) {
        await interaction.editReply(
          "For ClanWarHistory updates, filters must resolve to exactly 1 row.",
        );
        return;
      }
      const updated = Number(
        await prisma.$executeRaw(
          Prisma.sql`
            UPDATE "ClanWarHistory" h
            SET "warId" = ${setWarId}
            WHERE 1=1
              ${tag ? Prisma.sql`AND UPPER(REPLACE(h."clanTag",'#','')) = ${tag}` : Prisma.empty}
              ${warStartTime ? Prisma.sql`AND h."warStartTime" = ${warStartTime}` : Prisma.empty}
              ${syncNumber !== null ? Prisma.sql`AND h."syncNumber" = ${syncNumber}` : Prisma.empty}
              ${opponentTag ? Prisma.sql`AND UPPER(REPLACE(h."opponentTag",'#','')) = ${opponentTag}` : Prisma.empty}
              ${filterWarId !== null ? Prisma.sql`AND h."warId" = ${filterWarId}` : Prisma.empty}
          `,
        ),
      );
      lines.push(`Updated ClanWarHistory rows: **${updated}**`);
      lines.push(
        "Note: This command is DB-only (no external API scrape calls).",
      );
      await interaction.editReply(truncateDiscordContent(lines.join("\n")));
      return;
    }

    await interaction.editReply(`Unsupported table: ${table}`);
    return;
  }

  const tagRaw = interaction.options.getString("tag", false);
  const tag = tagRaw ? normalizeTag(tagRaw) : null;
  const confirm = interaction.options.getBoolean("confirm", false) ?? false;
  const tagFilterHistory = tag
    ? Prisma.sql`AND UPPER(REPLACE("clanTag",'#','')) = ${tag}`
    : Prisma.empty;
  const tagFilterHistoryAlias = tag
    ? Prisma.sql`AND UPPER(REPLACE(h."clanTag",'#','')) = ${tag}`
    : Prisma.empty;
  const tagFilterCurrentAlias = tag
    ? Prisma.sql`AND UPPER(REPLACE(cw."clanTag",'#','')) = ${tag}`
    : Prisma.empty;
  const tagFilterCurrent = tag
    ? Prisma.sql`AND UPPER(REPLACE("clanTag",'#','')) = ${tag}`
    : Prisma.empty;

  if (!confirm) {
    const previewRows = await prisma.$queryRaw<
      Array<{
        clanTag: string;
        warStartTime: Date | null;
        syncNumber: number | null;
        opponentTag: string | null;
        proposedWarId: number | null;
      }>
    >(
      Prisma.sql`
        WITH history_latest AS (
          SELECT DISTINCT ON (UPPER(REPLACE(h."clanTag",'#','')))
            UPPER(REPLACE(h."clanTag",'#','')) AS clan_norm,
            h."warId"
          FROM "ClanWarHistory" h
          WHERE h."warId" IS NOT NULL
            ${tagFilterHistory}
          ORDER BY UPPER(REPLACE(h."clanTag",'#','')), h."warStartTime" DESC, h."warId" DESC
        )
        SELECT
          cw."clanTag",
          cw."startTime" AS "warStartTime",
          cw."syncNum" AS "syncNumber",
          cw."opponentTag" AS "opponentTag",
          COALESCE(h_exact."warId", history_latest."warId") AS "proposedWarId"
        FROM "CurrentWar" cw
        LEFT JOIN "ClanWarHistory" h_exact
          ON UPPER(REPLACE(cw."clanTag",'#','')) = UPPER(REPLACE(h_exact."clanTag",'#',''))
         AND cw."startTime" = h_exact."warStartTime"
         AND h_exact."warId" IS NOT NULL
        LEFT JOIN history_latest
          ON UPPER(REPLACE(cw."clanTag",'#','')) = history_latest.clan_norm
        WHERE cw."warId" IS NULL
          ${tagFilterCurrentAlias}
        ORDER BY cw."clanTag" ASC
      `,
    );

    const lines: string[] = [
      `Preview mode only. No database writes were made.`,
      `Re-run with \`/force sync warid${tag ? ` tag:${tag}` : ""} confirm:true\` to apply.`,
      "",
    ];

    const deterministicRows = previewRows.filter(
      (row) => row.proposedWarId !== null,
    );
    if (deterministicRows.length === 0) {
      lines.push("No deterministic CurrentWar backfill rows found.");
    }

    for (const row of deterministicRows) {
      const attacksCountRows = await prisma.$queryRaw<
        Array<{ count: bigint | number }>
      >(
        Prisma.sql`
          SELECT COUNT(*)::bigint AS count
          FROM "WarAttacks" wa
          WHERE wa."warId" IS NULL
            AND UPPER(REPLACE(wa."clanTag",'#','')) = UPPER(REPLACE(${row.clanTag},'#',''))
            AND wa."warStartTime" = ${row.warStartTime}
        `,
      );
      const attacksCount = Number(attacksCountRows[0]?.count ?? 0);
      const warStartDisplay =
        row.warStartTime instanceof Date
          ? row.warStartTime.toISOString()
          : "unknown";
      const syncDisplay =
        row.syncNumber !== null && Number.isFinite(row.syncNumber)
          ? `#${Math.trunc(row.syncNumber)}`
          : "unknown";
      const clanDisplay = `#${normalizeTag(row.clanTag)}`;
      const oppDisplay = row.opponentTag
        ? `#${normalizeTag(row.opponentTag)}`
        : "unknown";
      const warIdDisplay = Math.trunc(Number(row.proposedWarId));
      lines.push(
        `CurrentWar row candidate: warStartTime=${warStartDisplay}, syncNumber=${syncDisplay}, clanTag=${clanDisplay} -> warId=${warIdDisplay}. Confirm?`,
      );
      lines.push(
        `WarAttacks row candidates: ${attacksCount} row(s) where warStartTime=${warStartDisplay}, clanTag=${clanDisplay}, opponentTag=${oppDisplay} -> warId=${warIdDisplay}. Confirm?`,
      );
      lines.push("");
    }

    const allocationCandidatesRows = await prisma.$queryRaw<
      Array<{ count: bigint | number }>
    >(
      Prisma.sql`
        SELECT COUNT(*)::bigint AS count
        FROM "CurrentWar"
        WHERE "warId" IS NULL
          AND "state" IN ('preparation','inWar')
          ${tagFilterCurrent}
      `,
    );
    const allocationCandidates = Number(
      allocationCandidatesRows[0]?.count ?? 0,
    );
    lines.push(
      `Active-war allocation candidates (new sequence warId at execution time): ${allocationCandidates}`,
    );

    await interaction.editReply(truncateDiscordContent(lines.join("\n")));
    return;
  }

  const summary = await prisma.$transaction(async (tx) => {
    let historyAssigned = 0;

    const historyNullRows = await tx.$queryRaw<
      Array<{ clanTag: string; warStartTime: Date }>
    >(
      Prisma.sql`
        SELECT "clanTag","warStartTime"
        FROM "ClanWarHistory"
        WHERE "warId" IS NULL
        ${tagFilterHistory}
        ORDER BY "warStartTime" ASC
      `,
    );

    for (const row of historyNullRows) {
      const nextRows = await tx.$queryRaw<Array<{ warId: bigint | number }>>(
        Prisma.sql`SELECT nextval(pg_get_serial_sequence('"ClanWarHistory"', 'warId')) AS "warId"`,
      );
      const raw = nextRows[0]?.warId;
      const nextWarId = raw === undefined || raw === null ? null : Number(raw);
      if (nextWarId === null || !Number.isFinite(nextWarId)) continue;
      const updated = await tx.$executeRaw(
        Prisma.sql`
          UPDATE "ClanWarHistory"
          SET "warId" = ${Math.trunc(nextWarId)}
          WHERE "warId" IS NULL
            AND "clanTag" = ${row.clanTag}
            AND "warStartTime" = ${row.warStartTime}
        `,
      );
      historyAssigned += Number(updated ?? 0);
    }

    const warAttacksUpdated = Number(
      await tx.$executeRaw(
        Prisma.sql`
          WITH candidate AS (
            SELECT
              wa."id",
              wa."playerTag",
              wa."attackNumber",
              h."warId",
              ROW_NUMBER() OVER (
                PARTITION BY h."warId", wa."playerTag", wa."attackNumber"
                ORDER BY wa."id" ASC
              ) AS rn
            FROM "WarAttacks" wa
            JOIN "ClanWarHistory" h
              ON UPPER(REPLACE(wa."clanTag",'#','')) = UPPER(REPLACE(h."clanTag",'#',''))
             AND wa."warStartTime" = h."warStartTime"
            WHERE wa."warId" IS NULL
              AND h."warId" IS NOT NULL
              ${tagFilterHistoryAlias}
          ),
          safe AS (
            SELECT c."id", c."warId"
            FROM candidate c
            WHERE c.rn = 1
              AND NOT EXISTS (
                SELECT 1
                FROM "WarAttacks" existing
                WHERE existing."warId" = c."warId"
                  AND existing."playerTag" = c."playerTag"
                  AND existing."attackNumber" = c."attackNumber"
              )
          )
          UPDATE "WarAttacks" wa
          SET "warId" = s."warId"
          FROM safe s
          WHERE wa."id" = s."id"
        `,
      ),
    );

    const currentWarUpdated = Number(
      await tx.$executeRaw(
        Prisma.sql`
          UPDATE "CurrentWar" cw
          SET "warId" = h."warId"
          FROM "ClanWarHistory" h
          WHERE cw."warId" IS NULL
            AND UPPER(REPLACE(cw."clanTag",'#','')) = UPPER(REPLACE(h."clanTag",'#',''))
            AND cw."startTime" = h."warStartTime"
            AND h."warId" IS NOT NULL
            ${tagFilterCurrentAlias}
        `,
      ),
    );

    const currentWarRowsNeedingAllocation = await tx.$queryRaw<
      Array<{ id: number; clanTag: string; startTime: Date | null }>
    >(
      Prisma.sql`
        SELECT "id","clanTag","startTime"
        FROM "CurrentWar"
        WHERE "warId" IS NULL
          AND "state" IN ('preparation','inWar')
          ${tagFilterCurrent}
      `,
    );

    let currentWarAllocated = 0;
    let warAttacksFromCurrentAllocated = 0;
    for (const row of currentWarRowsNeedingAllocation) {
      const nextRows = await tx.$queryRaw<Array<{ warId: bigint | number }>>(
        Prisma.sql`SELECT nextval(pg_get_serial_sequence('"ClanWarHistory"', 'warId')) AS "warId"`,
      );
      const raw = nextRows[0]?.warId;
      const nextWarId = raw === undefined || raw === null ? null : Number(raw);
      if (nextWarId === null || !Number.isFinite(nextWarId)) continue;
      const warId = Math.trunc(nextWarId);

      const updatedCurrent = Number(
        await tx.$executeRaw(
          Prisma.sql`
            UPDATE "CurrentWar"
            SET "warId" = ${warId}
            WHERE "id" = ${row.id}
              AND "warId" IS NULL
          `,
        ),
      );
      currentWarAllocated += updatedCurrent;

      if (updatedCurrent > 0 && row.startTime) {
        const updatedAttacks = Number(
          await tx.$executeRaw(
            Prisma.sql`
              WITH candidate AS (
                SELECT
                  wa."id",
                  wa."playerTag",
                  wa."attackNumber",
                  ROW_NUMBER() OVER (
                    PARTITION BY wa."playerTag", wa."attackNumber"
                    ORDER BY wa."id" ASC
                  ) AS rn
                FROM "WarAttacks" wa
                WHERE wa."warId" IS NULL
                  AND UPPER(REPLACE(wa."clanTag",'#','')) = UPPER(REPLACE(${row.clanTag},'#',''))
                  AND wa."warStartTime" = ${row.startTime}
              ),
              safe AS (
                SELECT c."id"
                FROM candidate c
                WHERE c.rn = 1
                  AND NOT EXISTS (
                    SELECT 1
                    FROM "WarAttacks" existing
                    WHERE existing."warId" = ${warId}
                      AND existing."playerTag" = c."playerTag"
                      AND existing."attackNumber" = c."attackNumber"
                  )
              )
              UPDATE "WarAttacks" wa
              SET "warId" = ${warId}
              FROM safe s
              WHERE wa."id" = s."id"
            `,
          ),
        );
        warAttacksFromCurrentAllocated += updatedAttacks;
      }
    }

    const currentWarUpdatedFromLatestHistory = Number(
      await tx.$executeRaw(
        Prisma.sql`
          UPDATE "CurrentWar" cw
          SET "warId" = history_latest."warId"
          FROM (
            SELECT DISTINCT ON (UPPER(REPLACE(h."clanTag",'#','')))
              UPPER(REPLACE(h."clanTag",'#','')) AS clan_norm,
              h."warId"
            FROM "ClanWarHistory" h
            WHERE h."warId" IS NOT NULL
              ${tagFilterHistory}
            ORDER BY UPPER(REPLACE(h."clanTag",'#','')), h."warStartTime" DESC, h."warId" DESC
          ) history_latest
          WHERE cw."warId" IS NULL
            AND UPPER(REPLACE(cw."clanTag",'#','')) = history_latest.clan_norm
            AND history_latest."warId" IS NOT NULL
            ${tagFilterCurrentAlias}
        `,
      ),
    );

    const warAttacksUpdatedFromSingleHistoryClan = Number(
      await tx.$executeRaw(
        Prisma.sql`
          WITH single_history AS (
            SELECT
              UPPER(REPLACE("clanTag",'#','')) AS clan_norm,
              MIN("warId") AS "warId"
            FROM "ClanWarHistory"
            WHERE "warId" IS NOT NULL
              ${tagFilterHistory}
            GROUP BY 1
            HAVING COUNT(DISTINCT "warId") = 1
          ),
          candidate AS (
            SELECT
              wa."id",
              wa."playerTag",
              wa."attackNumber",
              sh."warId",
              ROW_NUMBER() OVER (
                PARTITION BY sh."warId", wa."playerTag", wa."attackNumber"
                ORDER BY wa."id" ASC
              ) AS rn
            FROM "WarAttacks" wa
            JOIN single_history sh
              ON UPPER(REPLACE(wa."clanTag",'#','')) = sh.clan_norm
            WHERE wa."warId" IS NULL
          ),
          safe AS (
            SELECT c."id", c."warId"
            FROM candidate c
            WHERE c.rn = 1
              AND NOT EXISTS (
                SELECT 1
                FROM "WarAttacks" existing
                WHERE existing."warId" = c."warId"
                  AND existing."playerTag" = c."playerTag"
                  AND existing."attackNumber" = c."attackNumber"
              )
          )
          UPDATE "WarAttacks" wa
          SET "warId" = s."warId"
          FROM safe s
          WHERE wa."id" = s."id"
        `,
      ),
    );

    return {
      historyAssigned,
      warAttacksUpdated,
      currentWarUpdated,
      currentWarAllocated,
      warAttacksFromCurrentAllocated,
      currentWarUpdatedFromLatestHistory,
      warAttacksUpdatedFromSingleHistoryClan,
    };
  });

  await interaction.editReply(
    [
      `Force warId backfill complete${tag ? ` for #${tag}` : ""}.`,
      `ClanWarHistory warId assigned: **${summary.historyAssigned}**`,
      `WarAttacks warId updated: **${summary.warAttacksUpdated}**`,
      `CurrentWar warId updated: **${summary.currentWarUpdated}**`,
      `CurrentWar warId allocated (active wars): **${summary.currentWarAllocated}**`,
      `WarAttacks warId updated from CurrentWar allocation: **${summary.warAttacksFromCurrentAllocated}**`,
      `CurrentWar warId updated from latest ClanWarHistory: **${summary.currentWarUpdatedFromLatestHistory}**`,
      `WarAttacks warId updated from single-history clans: **${summary.warAttacksUpdatedFromSingleHistoryClan}**`,
      "Note: This command is DB-only (no external API scrape calls).",
    ].join("\n"),
  );
}

export const Fwa: Command = {
  name: "fwa",
  description: "FWA points and matchup tools",
  options: [
    {
      name: "points",
      description: "Get FWA points for one clan or all tracked clans",
      type: ApplicationCommandOptionType.Subcommand,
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
          description:
            "Clan tag (with or without #). Leave blank for all tracked clans.",
          type: ApplicationCommandOptionType.String,
          required: false,
          autocomplete: true,
        },
      ],
    },
    {
      name: "match",
      description: "Project FWA matchup using current war opponent and points",
      type: ApplicationCommandOptionType.Subcommand,
      options: [
        {
          name: "tag",
          description: "Your clan tag (with or without #)",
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
        {
          name: "copy_paste",
          description: "Render the compact copy/paste view directly",
          type: ApplicationCommandOptionType.Boolean,
          required: false,
        },
        {
          name: "debug-mail-status",
          description:
            "Show admin-only mail status diagnostics for tracked Discord post state",
          type: ApplicationCommandOptionType.Boolean,
          required: false,
        },
      ],
    },
    {
      name: "match-checklist",
      description: "Post or preview the clan mail or bases checklist",
      type: ApplicationCommandOptionType.Subcommand,
      options: [
        {
          name: "type",
          description: "Checklist view type",
          type: ApplicationCommandOptionType.String,
          required: false,
          choices: [
            { name: "Mail", value: "Mail" },
            { name: "Bases", value: "Bases" },
          ],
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
        {
          name: "clan",
          description: "Tracked clan tag or short name for Bases completion",
          type: ApplicationCommandOptionType.String,
          required: false,
        },
        {
          name: "checked",
          description: "Mark the clan as bases checked and all good",
          type: ApplicationCommandOptionType.Boolean,
          required: false,
        },
      ],
    },
    {
      name: "blacklist-import",
      description: "Import or update known blacklist clan tags",
      type: ApplicationCommandOptionType.Subcommand,
      options: [
        {
          name: "tags",
          description:
            "Comma-separated, space-separated, or mixed-separated clan tags (with or without #)",
          type: ApplicationCommandOptionType.String,
          required: true,
        },
        {
          name: "source-label",
          description:
            "Label stored with the import batch (defaults to manual-import)",
          type: ApplicationCommandOptionType.String,
          required: false,
        },
        {
          name: "active",
          description: "Mark imported clans active or inactive",
          type: ApplicationCommandOptionType.Boolean,
          required: false,
        },
      ],
    },
    {
      name: "blacklist-samples",
      description: "Manage persisted blacklist matchup samples",
      type: ApplicationCommandOptionType.SubcommandGroup,
      options: [
        {
          name: "rebuild",
          description:
            "Rebuild persisted samples from stored FWA war history and blacklist registry rows",
          type: ApplicationCommandOptionType.Subcommand,
        },
      ],
    },
    {
      name: "blacklist-profile",
      description: "Manage persisted blacklist heatmapref profile rows",
      type: ApplicationCommandOptionType.SubcommandGroup,
      options: [
        {
          name: "rebuild",
          description:
            "Rebuild persisted blacklist heatmapref rows from persisted blacklist matchup samples",
          type: ApplicationCommandOptionType.Subcommand,
        },
      ],
    },
    {
      name: "base-swap",
      description: "Post a base swap / base error acknowledgement announcement",
      type: ApplicationCommandOptionType.Subcommand,
      options: [
        {
          name: "clan",
          description:
            "Tracked FWA or current-season CWL clan tag (with or without #)",
          type: ApplicationCommandOptionType.String,
          required: true,
          autocomplete: true,
        },
        {
          name: "war-bases",
          description: "Comma-separated war-base positions, e.g. 1,4,7",
          type: ApplicationCommandOptionType.String,
          required: false,
        },
        {
          name: "base-errors",
          description:
            "Grouped base-error positions with optional notes; commas separate groups",
          type: ApplicationCommandOptionType.String,
          required: false,
        },
        {
          name: "fwa-bases",
          description:
            "Comma-separated FWA/CWL base positions that need a swap back to war bases, e.g. 5,6,7",
          type: ApplicationCommandOptionType.String,
          required: false,
        },
        {
          name: "swap-reminder",
          description:
            "Optional FWA battle-day reminder; defaults true for FWA fwa-bases",
          type: ApplicationCommandOptionType.Boolean,
          required: false,
        },
      ],
    },
    {
      name: "compliance",
      description: "Review war-plan compliance for a tracked clan",
      type: ApplicationCommandOptionType.Subcommand,
      options: [
        {
          name: "tag",
          description: "Tracked clan tag (with or without #)",
          type: ApplicationCommandOptionType.String,
          required: true,
          autocomplete: true,
        },
        {
          name: "war-id",
          description:
            "War target: `Ongoing` or a specific historical war (war ID / opponent from autocomplete)",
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
      ...FWA_VIOLATIONS_SUBCOMMAND,
    },
    {
      ...FWA_LAYOUT_SUBCOMMAND,
    },
    {
      ...FWA_LAYOUT_MOVE_SUBCOMMAND,
    },
    {
      ...FWA_LAYOUT_RETITLE_SUBCOMMAND,
    },
    {
      name: "police",
      description: "Manage FWA police automation, status, and preview delivery",
      type: ApplicationCommandOptionType.SubcommandGroup,
      options: [
        {
          name: "status",
          description:
            "Show effective FWA police configuration and log-resolution status",
          type: ApplicationCommandOptionType.Subcommand,
          options: [
            {
              name: "clan",
              description:
                "Optional tracked clan tag (with or without #) for clan-specific resolution",
              type: ApplicationCommandOptionType.String,
              required: false,
              autocomplete: true,
            },
          ],
        },
        {
          name: "configure",
          description: "Configure automatic FWA warplan-violation enforcement",
          type: ApplicationCommandOptionType.Subcommand,
          options: [
            {
              name: "clan",
              description: "Tracked clan tag (with or without #)",
              type: ApplicationCommandOptionType.String,
              required: true,
              autocomplete: true,
            },
            {
              name: "enable-dm",
              description: "Enable DM notifications to linked violators",
              type: ApplicationCommandOptionType.Boolean,
              required: true,
            },
            {
              name: "enable-log",
              description:
                "Enable clan-channel logging for detected violations",
              type: ApplicationCommandOptionType.Boolean,
              required: true,
            },
          ],
        },
        {
          name: "send",
          description:
            "Send one rendered sample violation message to DM or clan log channel",
          type: ApplicationCommandOptionType.Subcommand,
          options: [
            {
              name: "clan",
              description: "Tracked clan tag (with or without #)",
              type: ApplicationCommandOptionType.String,
              required: true,
              autocomplete: true,
            },
            {
              name: "show",
              description: "Where to deliver the sample message",
              type: ApplicationCommandOptionType.String,
              required: true,
              choices: [
                { name: "DM", value: "DM" },
                { name: "LOG", value: "LOG" },
              ],
            },
            {
              name: "violation",
              description: "Canonical police violation",
              type: ApplicationCommandOptionType.String,
              required: true,
              choices: FWA_POLICE_VIOLATION_CHOICES,
            },
          ],
        },
      ],
    },
    {
      name: "weight-link",
      description: "Return FWA Stats weight page links",
      type: ApplicationCommandOptionType.Subcommand,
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
          description:
            "Clan tag (with or without #). Leave blank for all tracked clans.",
          type: ApplicationCommandOptionType.String,
          required: false,
          autocomplete: true,
        },
      ],
    },
    {
      name: "weight-health",
      description: "Show stale FWA Stats weight submissions",
      type: ApplicationCommandOptionType.Subcommand,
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
          description:
            "Clan tag (with or without #). Leave blank for all tracked clans.",
          type: ApplicationCommandOptionType.String,
          required: false,
          autocomplete: true,
        },
      ],
    },
    {
      name: "weight-alert",
      description: "Configure persisted FWA weight alert settings",
      type: ApplicationCommandOptionType.Subcommand,
      options: [
        {
          name: "tag",
          description: "Tracked FWA clan tag (with or without #)",
          type: ApplicationCommandOptionType.String,
          required: true,
          autocomplete: true,
        },
        {
          name: "after-days",
          description:
            "Alert threshold in days (1-365); enables unless enabled:false",
          type: ApplicationCommandOptionType.Integer,
          required: false,
          min_value: 1,
          max_value: 365,
        },
        {
          name: "enabled",
          description: "Explicitly enable or disable this alert configuration",
          type: ApplicationCommandOptionType.Boolean,
          required: false,
        },
      ],
    },
    {
      name: "leader-role",
      description: "Set the default FWA leader role",
      type: ApplicationCommandOptionType.Subcommand,
      options: [
        {
          name: "role",
          description: "Role to set as the FWA leader role",
          type: ApplicationCommandOptionType.Role,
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
    const subcommandGroup = interaction.options.getSubcommandGroup(false);
    const subcommand = interaction.options.getSubcommand(true);
    if (subcommand === "violations") {
      await runFwaViolationsCommand(interaction, cocService);
      return;
    }
    if (subcommand === "layout") {
      await runFwaLayoutCommand(interaction);
      return;
    }
    if (subcommand === "layout-move") {
      await runFwaLayoutMoveCommand(interaction);
      return;
    }
    if (subcommand === "layout-retitle") {
      await runFwaLayoutRetitleCommand(interaction);
      return;
    }
    const requestedVisibility =
      interaction.options.getString("visibility", false) ?? "private";
    let visibility = requestedVisibility;
    let isPublic = visibility === "public";
    let copyPaste = false;
    if (subcommand === "match") {
      const normalizedMatchResponseMode = normalizeFwaMatchResponseMode({
        visibility: requestedVisibility,
        copyPaste:
          interaction.options.getBoolean?.("copy_paste", false) ?? false,
      });
      ({
        normalizedCopyPaste: copyPaste,
        normalizedVisibility: visibility,
        isPublic,
      } = normalizedMatchResponseMode);
    }
    const defaultComponents = !isPublic
      ? [
          new ActionRowBuilder<ButtonBuilder>().addComponents(
            new ButtonBuilder()
              .setCustomId(buildPointsPostButtonCustomId(interaction.user.id))
              .setLabel("Post to Channel")
              .setStyle(ButtonStyle.Secondary),
          ),
        ]
      : [];

    const editReplySafe = async (
      content: string,
      embeds?: EmbedBuilder[],
      componentsOverride?: Array<
        | ActionRowBuilder<ButtonBuilder>
        | ActionRowBuilder<StringSelectMenuBuilder>
      >,
    ): Promise<void> => {
      const normalized = content.trim();
      await interaction.editReply({
        content: normalized ? truncateDiscordContent(normalized) : undefined,
        embeds,
        components: componentsOverride ?? defaultComponents,
      });
    };

    const checklistTypeOption =
      subcommand === "match-checklist"
        ? ((interaction.options.getString("type", false) as
            "Mail" | "Bases" | null) ?? "Mail")
        : null;
    const checklistClanOption =
      subcommand === "match-checklist"
        ? interaction.options.getString("clan", false)
        : null;
    const checklistCheckedOption =
      subcommand === "match-checklist"
        ? interaction.options.getBoolean("checked", false)
        : null;
    const checklistStateChangeRequested =
      subcommand === "match-checklist" &&
      checklistTypeOption === "Bases" &&
      checklistClanOption !== null &&
      checklistCheckedOption !== null;

    await interaction.deferReply({
      ephemeral: !isPublic || checklistStateChangeRequested,
    });
    const settings = new SettingsService();
    const warLookupCache: WarLookupCache = new Map();
    const sourceSync = await getSourceOfTruthSync(
      settings,
      interaction.guildId ?? null,
    );
    const rawTag = interaction.options.getString("tag", false);
    const tag = normalizeTag(rawTag ?? "");
    const debugMailStatusRequested =
      subcommand === "match"
        ? (interaction.options.getBoolean("debug-mail-status", false) ?? false)
        : false;
    const debugMailStatusAllowed = debugMailStatusRequested
      ? await canViewFwaMatchMailDebug(interaction)
      : false;
    const matchMailStatusDebugEnabled =
      debugMailStatusRequested && debugMailStatusAllowed;
    if (debugMailStatusRequested) {
      console.info(
        `[fwa-mail-status-debug] event=invocation guild=${interaction.guildId ?? "dm"} user=${interaction.user.id} scope=${tag ? "single" : "alliance"} clan=${tag ? `#${tag}` : "all"} allowed=${matchMailStatusDebugEnabled ? "1" : "0"}`,
      );
    }
    const resolveWeightTargets = async (): Promise<
      Array<{ tag: string; clanName: string }>
    > => {
      if (tag) {
        const trackedRow = interaction.guildId
          ? await prisma.trackedClan.findFirst({
              where: {
                OR: [
                  { tag: { equals: `#${tag}`, mode: "insensitive" } },
                  { tag: { equals: tag, mode: "insensitive" } },
                ],
              },
              select: { name: true },
            })
          : null;
        return [
          {
            tag,
            clanName: sanitizeClanName(trackedRow?.name) ?? `#${tag}`,
          },
        ];
      }

      if (!interaction.guildId) return [];
      const tracked = await prisma.trackedClan.findMany({
        orderBy: { createdAt: "asc" },
        select: { tag: true, name: true },
      });
      return tracked.map((row) => {
        const normalizedTag = normalizeTag(row.tag);
        return {
          tag: normalizedTag,
          clanName: sanitizeClanName(row.name) ?? `#${normalizedTag}`,
        };
      });
    };

    if (subcommand === "match-checklist") {
      if (!interaction.inGuild() || !interaction.guildId) {
        await editReplySafe("This command can only be used in a server.");
        return;
      }
      const checklistType = checklistTypeOption ?? "Mail";
      if (
        checklistType === "Mail" &&
        (checklistClanOption !== null || checklistCheckedOption !== null)
      ) {
        await editReplySafe("`clan` and `checked` only apply to `type:Bases`.");
        return;
      }
      if (
        checklistType === "Bases" &&
        (checklistClanOption !== null || checklistCheckedOption !== null) &&
        !checklistStateChangeRequested
      ) {
        await editReplySafe(
          "When using `type:Bases`, provide both `clan` and `checked` to update completion state, or omit both to render the snapshot.",
        );
        return;
      }
      if (checklistStateChangeRequested) {
        const inputClan = String(checklistClanOption ?? "").trim();
        const trackedClans = await prisma.trackedClan.findMany({
          orderBy: { createdAt: "asc" },
          select: { tag: true, name: true, shortName: true },
        });
        const normalizedInputClan = normalizeTag(inputClan);
        const resolvedClan =
          trackedClans.find((clan) => {
            const normalizedTag = normalizeTag(clan.tag);
            const shortName = String(clan.shortName ?? "")
              .trim()
              .toLowerCase();
            const normalizedShortName = shortName ? shortName : null;
            return (
              normalizedTag === normalizedInputClan ||
              (normalizedShortName !== null &&
                normalizedShortName === inputClan.toLowerCase())
            );
          }) ?? null;
        if (!resolvedClan) {
          await editReplySafe(`Clan ${inputClan} is not in tracked clans.`);
          return;
        }
        const normalizedResolvedClanTag = normalizeTag(resolvedClan.tag);
        const currentWar = await prisma.currentWar.findFirst({
          where: {
            guildId: interaction.guildId,
            OR: [
              { clanTag: normalizedResolvedClanTag },
              {
                clanTag: normalizedResolvedClanTag
                  ? `#${normalizedResolvedClanTag}`
                  : normalizedResolvedClanTag,
              },
              { clanTag: resolvedClan.tag },
            ],
          },
          select: {
            warId: true,
            prepStartTime: true,
            startTime: true,
            opponentTag: true,
            state: true,
          },
        });
        if (
          !currentWar ||
          String(currentWar.state ?? "")
            .trim()
            .toLowerCase() === "notinwar"
        ) {
          await editReplySafe(
            `Clan ${resolvedClan.tag} is not in an active war.`,
          );
          return;
        }
        const syncIdentity = await trackedMessageService
          .resolveFwaBaseSwapSyncIdentityForClanWar({
            guildId: interaction.guildId,
            clanTag: resolvedClan.tag,
            battleDayStart: currentWar.startTime ?? null,
            prepStartTime: currentWar.prepStartTime ?? null,
          })
          .catch(() => ({ syncMessageId: null }));
        // Bind the explicit confirmation to the roster that exists right now (validated evidence only).
        const reviewedRoster =
          checklistCheckedOption &&
          currentWar.warId !== null &&
          currentWar.warId !== undefined &&
          currentWar.startTime instanceof Date &&
          currentWar.opponentTag
            ? await loadFwaBasesCurrentRosterEvidence({
                guildId: interaction.guildId ?? "",
                clanTag: resolvedClan.tag,
                warId: Number(currentWar.warId),
                startTime: currentWar.startTime,
                opponentTag: normalizeTag(currentWar.opponentTag),
              }).catch(() => null)
            : null;
        const updated =
          await trackedMessageService.setFwaMatchChecklistBasesCompletion({
            guildId: interaction.guildId ?? "",
            channelId: interaction.channelId,
            createdByUserId: interaction.user.id,
            reviewedRosterTags: reviewedRoster?.members.map((member) => member.playerTag) ?? null,
            clanTag: resolvedClan.tag,
            clanName:
              sanitizeClanName(resolvedClan.shortName) ??
              sanitizeClanName(resolvedClan.name) ??
              `#${normalizeTag(resolvedClan.tag)}`,
            warId: currentWar.warId ?? null,
            warStartTime: currentWar.startTime ?? null,
            opponentTag: currentWar.opponentTag ?? null,
            checked: Boolean(checklistCheckedOption),
            completionActorUserId: interaction.user.id,
            syncMessageId: syncIdentity.syncMessageId ?? null,
          });
        if (!updated?.persisted) {
          await editReplySafe("Unable to update bases completion state.");
          return;
        }
        if (
          checklistCheckedOption &&
          updated.transition === "COMMITTED" &&
          updated.committedByUserId === interaction.user.id
        ) {
          const completeWarIdentity =
            currentWar.warId !== null &&
            currentWar.warId !== undefined &&
            currentWar.startTime instanceof Date &&
            Number.isFinite(currentWar.startTime.getTime()) &&
            Boolean(currentWar.opponentTag)
              ? {
                  warId: currentWar.warId,
                  warStartTime: currentWar.startTime,
                  opponentTag: currentWar.opponentTag,
                }
              : {
                  warId: null,
                  warStartTime: null,
                  opponentTag: null,
                };
          if (
            completeWarIdentity.warId !== null &&
            completeWarIdentity.warStartTime !== null &&
            completeWarIdentity.opponentTag !== null
          ) {
            await fwaAccountabilityNotificationService
              .notifyBasesChecked({
                client: interaction.client,
                guildId: interaction.guildId,
                clanTag: resolvedClan.tag,
                clanName:
                  sanitizeClanName(resolvedClan.shortName) ??
                  sanitizeClanName(resolvedClan.name) ??
                  `#${normalizeTag(resolvedClan.tag)}`,
                actorUserId: updated.committedByUserId,
                ...completeWarIdentity,
              })
              .catch((error) => {
                console.error(
                  `[fwa-accountability] bases notification failed guild=${interaction.guildId} clan=${resolvedClan.tag} error=${formatError(error)}`,
                );
              });
          }
        }
        const clanLabel =
          sanitizeClanName(resolvedClan.shortName) ??
          sanitizeClanName(resolvedClan.name) ??
          `#${normalizeTag(resolvedClan.tag)}`;
        await editReplySafe(
          checklistCheckedOption
            ? `✅ Bases checked and all good saved for ${clanLabel} (${normalizeTag(resolvedClan.tag)}) for the current war.`
            : `Cleared all-good bases state for ${clanLabel} (${normalizeTag(resolvedClan.tag)}) for the current war.`,
        );
        return;
      }
      const checklistState = await buildFwaMatchChecklistRenderStateForGuild({
        cocService,
        guildId: interaction.guildId ?? "",
        warLookupCache,
        client: interaction.client,
        viewType: checklistType,
      });
      await postFwaMatchChecklistMessage({
        interaction,
        isPublic,
        viewType: checklistType,
        rows: checklistState.rows,
        clanTag: null,
        scopeKey: checklistState.scopeKey,
        checkedClanTags: checklistState.checkedClanTags,
        referenceId: checklistState.referenceId,
        expiresAt: checklistState.expiresAt,
        expectedTrackedClanTags: checklistState.expectedTrackedClanTags,
      });
      return;
    }

    if (subcommand === "blacklist-import") {
      if (!interaction.inGuild() || !interaction.guildId) {
        await editReplySafe("This command can only be used in a server.");
        return;
      }
      const isOwnerBypass = hasOwnerBypassUserId(interaction.user.id);
      if (
        !isOwnerBypass &&
        !interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)
      ) {
        await editReplySafe("Only administrators can use this command.");
        return;
      }
      const rawTags = interaction.options.getString("tags", true);
      const sourceLabel =
        interaction.options.getString("source-label", false) ?? undefined;
      const active = interaction.options.getBoolean("active", false);
      const result = await blacklistClanService.upsertBlacklistClanTags({
        rawTags,
        sourceLabel,
        active,
      });
      if (result.added.length + result.updated.length <= 0) {
        const invalidText =
          result.invalid.length > 0
            ? ` Invalid tags: ${result.invalid.map((tag) => `\`${tag}\``).join(", ")}.`
            : "";
        await editReplySafe(
          `No valid clan tags found.${invalidText || " Use comma-separated, space-separated, or mixed-separated clan tags with or without #."}`,
        );
        return;
      }
      const statusLabel = result.active ? "active" : "inactive";
      const summaryLines = [
        `Blacklist registry updated from \`${result.sourceLabel}\` (${statusLabel}).`,
        `Added: **${result.added.length}**  Updated: **${result.updated.length}**  Invalid: **${result.invalid.length}**  Duplicate in request: **${result.duplicateInRequest.length}**`,
      ];
      await editReplySafe(summaryLines.join("\n"));
      return;
    }

    if (subcommandGroup === "blacklist-samples" && subcommand === "rebuild") {
      if (!interaction.inGuild() || !interaction.guildId) {
        await editReplySafe("This command can only be used in a server.");
        return;
      }
      const permissionService = new CommandPermissionService();
      const allowed = await permissionService.canUseCommand(
        "fwa:blacklist-samples:rebuild",
        interaction,
      );
      if (!allowed) {
        await editReplySafe("Only administrators can use this command.");
        return;
      }
      try {
        const result =
          await blacklistMatchSampleService.rebuildBlacklistMatchSamples();
        await editReplySafe(formatBlacklistSampleRebuildReply(result));
      } catch (error) {
        console.error(
          `[fwa blacklist-samples rebuild] failed guild=${interaction.guildId} user=${interaction.user.id} error=${formatError(error)}`,
        );
        await editReplySafe(
          `Blacklist sample rebuild failed.\n${formatError(error)}`,
        );
      }
      return;
    }

    if (subcommandGroup === "blacklist-profile" && subcommand === "rebuild") {
      if (!interaction.inGuild() || !interaction.guildId) {
        await editReplySafe("This command can only be used in a server.");
        return;
      }
      const permissionService = new CommandPermissionService();
      const allowed = await permissionService.canUseCommand(
        "fwa:blacklist-profile:rebuild",
        interaction,
      );
      if (!allowed) {
        await editReplySafe("Only administrators can use this command.");
        return;
      }
      try {
        const result =
          await blacklistHeatmapRefService.rebuildBlacklistHeatmapRef();
        await editReplySafe(formatBlacklistHeatmapRefRebuildReply(result));
      } catch (error) {
        console.error(
          `[fwa blacklist-profile rebuild] failed guild=${interaction.guildId} user=${interaction.user.id} error=${formatError(error)}`,
        );
        await editReplySafe(
          `Blacklist heatmapref profile rebuild failed.\n${formatError(error)}`,
        );
      }
      return;
    }

    if (subcommand === "leader-role") {
      if (!interaction.inGuild()) {
        await editReplySafe("This command can only be used in a server.");
        return;
      }
      const isOwnerBypass = (() => {
        const raw =
          process.env.OWNER_DISCORD_USER_IDS ??
          process.env.OWNER_DISCORD_USER_ID ??
          "";
        const owners = new Set(
          raw
            .split(",")
            .map((v) => v.trim())
            .filter((v) => /^\d+$/.test(v)),
        );
        return owners.has(interaction.user.id);
      })();
      if (
        !isOwnerBypass &&
        !interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)
      ) {
        await editReplySafe("Only administrators can use this command.");
        return;
      }
      const role = interaction.options.getRole("role", true);
      if (!("id" in role)) {
        await editReplySafe("Invalid role selected.");
        return;
      }
      const permissionService = new CommandPermissionService();
      await permissionService.setFwaLeaderRoleId(interaction.guildId, role.id);
      await editReplySafe(`FWA leader role set to <@&${role.id}>.`);
      return;
    }

    if (subcommand === "base-swap") {
      if (
        !interaction.inGuild() ||
        !interaction.guildId ||
        !interaction.channel
      ) {
        await editReplySafe(
          "This command can only be used in a server channel.",
        );
        return;
      }
      const clanRef = interaction.options.getString("clan", true);
      const warBasesRaw = interaction.options.getString("war-bases", false);
      const fwaBasesRaw = interaction.options.getString("fwa-bases", false);
      const baseErrorsRaw = interaction.options.getString("base-errors", false);
      const swapReminderRaw = interaction.options.getBoolean(
        "swap-reminder",
        false,
      );
      const parsedSelectionsResult = parseFwaBaseSwapPositionSelections({
        selections: [
          {
            label: "war-bases",
            section: "war_bases",
            raw: warBasesRaw,
          },
          {
            label: "base-errors",
            section: "base_errors",
            raw: baseErrorsRaw,
          },
          {
            label: "fwa-bases",
            section: "fwa_bases",
            raw: fwaBasesRaw,
          },
        ],
      });
      if (!parsedSelectionsResult.ok) {
        await editReplySafe(parsedSelectionsResult.error);
        return;
      }
      const parsedSelectionsByLabel = new Map(
        parsedSelectionsResult.selections.map((selection) => [
          selection.label,
          selection,
        ]),
      );
      const renderSelections = [
        parsedSelectionsByLabel.get("war-bases"),
        parsedSelectionsByLabel.get("fwa-bases"),
        parsedSelectionsByLabel.get("base-errors"),
      ].filter(Boolean) as ParsedFwaBaseSwapPositionSelection[];
      const resolvedRosterResult = await resolveBaseSwapRosterForClan({
        clanRef,
        guildId: interaction.guildId,
        cocService,
      });
      if (!resolvedRosterResult.ok) {
        await editReplySafe(resolvedRosterResult.error);
        return;
      }

      const { clanKind, clanTag, clanName, rosterMembers, phaseTiming } =
        resolvedRosterResult.roster;
      const trackedConfig = await getTrackedClanBaseSwapRoutingConfig(clanTag);
      const swapReminderError = validateFwaBaseSwapSwapReminderOption({
        clanKind,
        fwaBasesRaw,
        swapReminderRaw,
      });
      if (swapReminderError) {
        await editReplySafe(swapReminderError);
        return;
      }
      const effectiveSwapReminder =
        swapReminderRaw === null
          ? clanKind === "FWA" && fwaBasesRaw !== null
          : swapReminderRaw;
      const commandTextSwapReminder =
        swapReminderRaw === null
          ? clanKind === "FWA" && fwaBasesRaw !== null
            ? true
            : null
          : swapReminderRaw;
      if (
        effectiveSwapReminder &&
        !String(trackedConfig?.clanRoleId ?? "").trim()
      ) {
        await editReplySafe(
          `No clan role configured for ${clanName}. Set the tracked clan clan role first.`,
        );
        return;
      }
      const commandText = buildFwaBaseSwapCommandText({
        clanTag,
        warBases: warBasesRaw,
        fwaBases: fwaBasesRaw,
        baseErrors: baseErrorsRaw,
        swapReminder: commandTextSwapReminder,
      });
      const baseSwapPhaseTimingLine = phaseTiming
        ? buildFwaBaseSwapPhaseTimingLine({
            warState: deriveWarState(phaseTiming.warState),
            prepEndMs: phaseTiming.prepEndMs,
            warEndMs: phaseTiming.warEndMs,
          })
        : null;
      const entriesResult = buildBaseSwapAnnouncementEntries({
        clanKind,
        clanTag,
        roster: rosterMembers,
        selections: renderSelections,
        cwlUnresolved:
          clanKind === "CWL"
            ? {
                lineupSize:
                  rosterMembers.length +
                  (resolvedRosterResult.roster.unpositionedMembers?.length ?? 0),
              }
            : undefined,
      });
      if (!entriesResult.ok) {
        await editReplySafe(entriesResult.error);
        return;
      }
      const entries = entriesResult.entries;
      const cwlEntriesResult = entriesResult;

      if (entries.length === 0) {
        await editReplySafe("No announcement entries were generated.");
        return;
      }

      if (clanKind === "CWL") {
        // CWL positions can map to the wrong player, so the leader reviews and confirms stable player identities first.
        const cwlLineup = resolvedRosterResult.roster.cwlLineup;
        if (!cwlLineup) {
          await editReplySafe("No active CWL lineup found for this tracked CWL clan.");
          return;
        }
        const previewChannel = await resolveFwaBaseSwapPublishChannel({
          client: interaction.client,
          guildId: interaction.guildId,
          clanDisplay: clanName,
          clanKind,
          mailChannelId: trackedConfig?.mailChannelId ?? null,
          invocationChannel: interaction.channel,
        });
        if ("error" in previewChannel) {
          await editReplySafe(previewChannel.error);
          return;
        }
        const session: CwlPreviewSession = {
          key: createTransientFwaKey(),
          userId: interaction.user.id,
          guildId: interaction.guildId,
          channelId: previewChannel.channelId,
          clanTag,
          clanName,
          commandText,
          swapReminder: effectiveSwapReminder,
          lineupKey: buildCwlPreviewLineupKey(cwlLineup),
          candidates: buildCwlPreviewCandidates(resolvedRosterResult.roster),
          entries: buildCwlPreviewEntries(
            entries,
            new Set(cwlEntriesResult.unresolvedIndices ?? []),
          ),
          revision: 1,
          nextEntryId: entries.length + 1,
          selectedEntryId: null,
          entryPage: 0,
          playerPage: 0,
          notice: null,
          status: "editing",
          expiresAtMs: Date.now() + CWL_PREVIEW_TTL_MS,
        };
        storeCwlPreviewSession(session);
        await interaction.editReply({
          content: renderCwlPreviewContent(session),
          components: buildCwlPreviewComponents(session),
          allowedMentions: { parse: [] },
        });
        return;
      }
      await publishFwaBaseSwapAnnouncement({
        interaction,
        guildId: interaction.guildId,
        reply: editReplySafe,
        clanKind,
        clanTag,
        clanName,
        entries,
        trackedConfig,
        effectiveSwapReminder,
        commandText,
        baseSwapPhaseTimingLine,
        currentWarIdentity: resolvedRosterResult.roster.currentWarIdentity,
      });
      return;
    }

    if (subcommandGroup === "police") {
      if (!interaction.inGuild() || !interaction.guildId) {
        await editReplySafe("This command can only be used in a server.");
        return;
      }

      if (subcommand === "status") {
        if (
          !hasOwnerBypassUserId(interaction.user.id) &&
          !interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)
        ) {
          await editReplySafe(
            "Only administrators can use `/fwa police status`.",
          );
          return;
        }
        const rawStatusClanTag = interaction.options.getString("clan", false);
        const statusClanTag = rawStatusClanTag
          ? normalizeTag(rawStatusClanTag)
          : null;
        if (rawStatusClanTag && !statusClanTag) {
          await editReplySafe("Please provide a valid optional `clan` tag.");
          return;
        }

        const status = await fwaPoliceService.getStatusReport({
          client: interaction.client,
          guildId: interaction.guildId,
          clanTag: statusClanTag,
        });
        if (!status.ok) {
          await editReplySafe(
            `Clan ${status.clanTag} is not in tracked clans.`,
          );
          return;
        }

        await editReplySafe(formatFwaPoliceStatusReport(status.report), [], []);
        return;
      }

      const clanTag = normalizeTag(interaction.options.getString("clan", true));
      if (!clanTag) {
        await editReplySafe("Please provide a valid `clan`.");
        return;
      }

      if (subcommand === "configure") {
        const enableDm = interaction.options.getBoolean("enable-dm", true);
        const enableLog = interaction.options.getBoolean("enable-log", true);
        const saved = await fwaPoliceService.setClanConfig({
          clanTag,
          enableDm,
          enableLog,
        });
        if (!saved) {
          await editReplySafe(`Clan #${clanTag} is not in tracked clans.`);
          return;
        }

        const actionSummary =
          saved.enableDm || saved.enableLog
            ? [
                saved.enableDm ? "DM alerts: ON" : "DM alerts: OFF",
                saved.enableLog ? "Clan logs: ON" : "Clan logs: OFF",
              ].join(" | ")
            : "Both DM and log actions are OFF (automation disabled for this clan).";
        await editReplySafe(
          [
            `FWA police updated for **${saved.clanName ?? `#${saved.clanTag}`}** (${saved.clanTag}).`,
            actionSummary,
          ].join("\n"),
        );
        return;
      }

      if (subcommand === "send") {
        const selectedViolationRaw = interaction.options.getString(
          "violation",
          false,
        );
        const selectedViolation = selectedViolationRaw
          ? (selectedViolationRaw as FwaPoliceViolation)
          : null;
        if (!selectedViolation) {
          await editReplySafe("Please provide a valid `violation`.");
          return;
        }
        const showTargetRaw = interaction.options.getString("show", true);
        const showTarget = normalizeFwaPoliceText(showTargetRaw).toUpperCase();
        if (showTarget !== "DM" && showTarget !== "LOG") {
          await editReplySafe("`show` must be `DM` or `LOG`.");
          return;
        }
        const sendResult = await fwaPoliceService.sendSampleMessage({
          client: interaction.client,
          guildId: interaction.guildId,
          clanTag,
          violation: selectedViolation,
          destination: showTarget,
          requestingUserId: interaction.user.id,
        });
        if (!sendResult.ok) {
          if (sendResult.error === "LOG_CHANNEL_NOT_CONFIGURED") {
            await editReplySafe(
              `Cannot send LOG sample for #${clanTag}: no tracked clan log channel or \`/bot-logs\` fallback channel is configured.`,
            );
            return;
          }
          if (sendResult.error === "LOG_CHANNEL_UNAVAILABLE") {
            await editReplySafe(
              `Cannot send LOG sample for #${clanTag}: configured log channel is unavailable.`,
            );
            return;
          }
          if (sendResult.error === "DM_UNAVAILABLE") {
            await editReplySafe(
              "Could not open a DM channel for sample delivery.",
            );
            return;
          }
          await editReplySafe(`Clan #${clanTag} is not in tracked clans.`);
          return;
        }
        await editReplySafe(
          `Sent ${sendResult.deliveredTo} sample message for \`${selectedViolation}\` on #${clanTag}.`,
        );
        return;
      }

      await editReplySafe("Unsupported `/fwa police` usage.");
      return;
    }

    if (subcommand === "compliance") {
      const startedAtMs = Date.now();
      const parsedWarTarget = parseComplianceWarTarget(
        interaction.options.getString("war-id", false),
      );
      if (!parsedWarTarget.ok) {
        await editReplySafe(parsedWarTarget.error);
        return;
      }
      const selectedWarTarget = parsedWarTarget.value;

      let resolvedWarTarget = selectedWarTarget;
      if (selectedWarTarget.scope === "current") {
        const guildId = interaction.guildId;
        if (!guildId) {
          await editReplySafe("This command must be used in a server.");
          return;
        }

        const currentWarRow = await prisma.currentWar.findFirst({
          where: {
            guildId,
            AND: [
              {
                OR: [{ clanTag: `#${tag}` }, { clanTag: tag }],
              },
              {
                OR: [
                  { state: { equals: "preparation", mode: "insensitive" } },
                  { state: { equals: "inWar", mode: "insensitive" } },
                ],
              },
            ],
          },
          orderBy: [{ updatedAt: "desc" }],
          select: { warId: true },
        });

        const resolvedCurrentWarId =
          currentWarRow?.warId !== null &&
          currentWarRow?.warId !== undefined &&
          Number.isFinite(Number(currentWarRow.warId)) &&
          Math.trunc(Number(currentWarRow.warId)) > 0
            ? Math.trunc(Number(currentWarRow.warId))
            : null;

        if (resolvedCurrentWarId === null) {
          await editReplySafe("No ongoing war found for that clan.");
          return;
        }

        resolvedWarTarget = {
          scope: "current",
          warId: resolvedCurrentWarId,
          requested: "current" as const,
        };
      }

      console.info(
        `[fwa-compliance] event=start guild=${interaction.guildId ?? "dm"} user=${interaction.user.id} clan=#${tag || "unknown"} scope=${resolvedWarTarget.scope} requested=${resolvedWarTarget.requested} war_id=${resolvedWarTarget.warId}`,
      );
      if (!interaction.inGuild() || !interaction.guildId) {
        await editReplySafe("This command can only be used in a server.");
        return;
      }
      if (!tag) {
        await editReplySafe("Please provide `tag`.");
        return;
      }

      const trackedClan = await prisma.trackedClan.findFirst({
        where: {
          OR: [
            { tag: { equals: `#${tag}`, mode: "insensitive" } },
            { tag: { equals: tag, mode: "insensitive" } },
          ],
        },
        select: { name: true, tag: true },
      });
      if (!trackedClan) {
        await editReplySafe(`Clan #${tag} is not in tracked clans.`);
        return;
      }

      const evaluation =
        await warComplianceService.evaluateComplianceForCommand({
          guildId: interaction.guildId,
          clanTag: tag,
          scope: resolvedWarTarget.scope,
          warId: resolvedWarTarget.warId,
        });
      const clanDisplayName = trackedClan.name?.trim() || `#${tag}`;
      const startedLabel =
        evaluation.warStartTime instanceof Date
          ? `<t:${Math.floor(evaluation.warStartTime.getTime() / 1000)}:f>`
          : "unknown";
      const endedLabel =
        evaluation.warEndTime instanceof Date
          ? `<t:${Math.floor(evaluation.warEndTime.getTime() / 1000)}:R>`
          : "unknown";

      if (evaluation.status === "no_active_war") {
        await editReplySafe(
          [
            `War compliance for **${clanDisplayName}** (#${tag})`,
            "No active war to evaluate.",
          ].join("\n"),
        );
        console.info(
          `[fwa-compliance] event=complete guild=${interaction.guildId} user=${interaction.user.id} clan=#${tag} scope=${evaluation.scope} source=${evaluation.source ?? "none"} war_resolution_source=${evaluation.warResolutionSource ?? "none"} war_id=${evaluation.warId ?? "unknown"} status=no_active_war duration_ms=${Date.now() - startedAtMs}`,
        );
        return;
      }

      if (evaluation.status === "war_not_found") {
        const requestedWarId =
          selectedWarTarget.scope === "war_id"
            ? String(selectedWarTarget.warId)
            : "unknown";
        await editReplySafe(
          [
            `War compliance for **${clanDisplayName}** (#${tag})`,
            `No ended war found for #${tag} with war ID ${requestedWarId}.`,
          ].join("\n"),
        );
        console.info(
          `[fwa-compliance] event=complete guild=${interaction.guildId} user=${interaction.user.id} clan=#${tag} scope=${evaluation.scope} source=${evaluation.source ?? "none"} war_resolution_source=${evaluation.warResolutionSource ?? "none"} war_id=${selectedWarTarget.scope === "war_id" ? selectedWarTarget.warId : "unknown"} status=war_not_found duration_ms=${Date.now() - startedAtMs}`,
        );
        return;
      }

      if (evaluation.status === "not_applicable") {
        const key = createTransientFwaKey();
        const payload: FwaComplianceViewPayload = {
          userId: interaction.user.id,
          guildId: interaction.guildId,
          clanName: clanDisplayName,
          clanTag: tag,
          isFwa: false,
          warPlanText: null,
          warId: evaluation.warId,
          expectedOutcome: evaluation.expectedOutcome,
          fwaWinGateConfig: null,
          warStartTime: evaluation.warStartTime,
          warEndTime: evaluation.warEndTime,
          participantsCount: evaluation.participantsCount,
          attacksCount: evaluation.attacksCount,
          missedBoth: evaluation.report?.missedBoth ?? [],
          notFollowingPlan: [],
          activeView: "missed",
          mainPage: 0,
          missedPage: 0,
        };
        const rendered = renderComplianceViewPayload({ key, payload });
        fwaComplianceViewPayloads.set(key, payload);
        await interaction.editReply({
          content: undefined,
          embeds: rendered.embeds,
          components: rendered.components,
        });
        console.info(
          `[fwa-compliance] event=complete guild=${interaction.guildId} user=${interaction.user.id} clan=#${tag} scope=${evaluation.scope} source=${evaluation.source ?? "none"} war_resolution_source=${evaluation.warResolutionSource ?? "none"} war_id=${evaluation.warId ?? "unknown"} status=not_applicable match_type=${evaluation.matchType ?? "UNKNOWN"} missed_both=${payload.missedBoth.length} duration_ms=${Date.now() - startedAtMs}`,
        );
        return;
      }

      if (evaluation.status === "insufficient_data" || !evaluation.report) {
        await editReplySafe(
          [
            `War compliance for **${clanDisplayName}** (#${tag})`,
            `War: **${evaluation.warId ?? "unknown"}** | Started ${startedLabel} | Ended ${endedLabel}`,
            "Insufficient data to evaluate compliance for this war.",
          ].join("\n"),
        );
        console.info(
          `[fwa-compliance] event=complete guild=${interaction.guildId} user=${interaction.user.id} clan=#${tag} scope=${evaluation.scope} source=${evaluation.source ?? "none"} war_resolution_source=${evaluation.warResolutionSource ?? "none"} war_id=${evaluation.warId ?? "unknown"} status=insufficient_data participants=${evaluation.participantsCount} attacks=${evaluation.attacksCount} duration_ms=${Date.now() - startedAtMs}`,
        );
        return;
      }

      const warPlanText = await resolveComplianceWarPlanText({
        guildId: interaction.guildId,
        clanTag: evaluation.report.clanTag,
        clanName: evaluation.report.clanName || clanDisplayName,
        opponentName: evaluation.report.opponentName,
        matchType: evaluation.report.matchType,
        expectedOutcome: evaluation.report.expectedOutcome,
        forcedLoseStyle: evaluation.report.loseStyle,
        cocService,
      });

      const key = createTransientFwaKey();
      const payload: FwaComplianceViewPayload = {
        userId: interaction.user.id,
        guildId: interaction.guildId,
        clanName: clanDisplayName,
        clanTag: tag,
        isFwa: true,
        warPlanText,
        warId: evaluation.report.warId ?? evaluation.warId,
        expectedOutcome:
          evaluation.report.expectedOutcome ?? evaluation.expectedOutcome,
        fwaWinGateConfig: evaluation.report.fwaWinGateConfig,
        warStartTime: evaluation.report.warStartTime ?? evaluation.warStartTime,
        warEndTime: evaluation.report.warEndTime ?? evaluation.warEndTime,
        participantsCount: evaluation.report.participantsCount,
        attacksCount: evaluation.report.attacksCount,
        missedBoth: evaluation.report.missedBoth,
        notFollowingPlan: evaluation.report.notFollowingPlan,
        activeView: "fwa_main",
        mainPage: 0,
        missedPage: 0,
      };
      const rendered = renderComplianceViewPayload({ key, payload });
      fwaComplianceViewPayloads.set(key, payload);
      await interaction.editReply({
        content: undefined,
        embeds: rendered.embeds,
        components: rendered.components,
      });
      console.info(
        `[fwa-compliance] event=complete guild=${interaction.guildId} user=${interaction.user.id} clan=#${tag} scope=${evaluation.scope} source=${evaluation.source ?? "none"} war_resolution_source=${evaluation.warResolutionSource ?? "none"} war_id=${evaluation.report.warId ?? evaluation.warId ?? "unknown"} status=ok missed_both=${evaluation.report.missedBoth.length} not_following=${evaluation.report.notFollowingPlan.length} participants=${evaluation.report.participantsCount} attacks=${evaluation.report.attacksCount} war_end_time=${evaluation.timingInputs.warEndTimeIso ?? "unknown"} first_attack_seen_at=${evaluation.timingInputs.firstAttackSeenAtIso ?? "unknown"} last_attack_seen_at=${evaluation.timingInputs.lastAttackSeenAtIso ?? "unknown"} duration_ms=${Date.now() - startedAtMs}`,
      );
      return;
    }

    if (subcommand === "weight-link") {
      const targets = await resolveWeightTargets();
      if (targets.length === 0) {
        await editReplySafe(
          "No tracked clans configured. Provide `tag` or configure tracked clans first.",
        );
        return;
      }
      const lines = targets.map(
        (target) =>
          `${target.clanName} (#${target.tag})\nhttps://fwastats.com/Clan/${target.tag}/Weight`,
      );
      await editReplySafe(
        buildLimitedMessage(
          `FWA Stats Weight Links (${targets.length})`,
          lines,
          "",
        ),
      );
      return;
    }

    if (subcommand === "weight-health") {
      const targets = await resolveWeightTargets();
      if (targets.length === 0) {
        await editReplySafe(
          "No tracked clans configured. Provide `tag` or configure tracked clans first.",
        );
        return;
      }

      console.info(
        `[fwa-weight] event=command_start cmd=${subcommand} guild=${interaction.guildId ?? "dm"} user=${interaction.user.id} clans=${targets.length}`,
      );
      const startedAtMs = Date.now();
      const results = await fwaWeightCatalogService.getWeightAges(
        targets.map((target) => target.tag),
      );
      const healthContent = renderFwaWeightViewContent(
        "health",
        targets,
        results,
      );
      const resultRows = targets
        .map((target) => results.get(target.tag))
        .filter((result): result is NonNullable<typeof result> =>
          Boolean(result),
        );
      const recentCount = resultRows.filter(
        (row) =>
          getWeightHealthState(
            row.ageDays,
            WEIGHT_STALE_DAYS,
            WEIGHT_SEVERE_STALE_DAYS,
          ) === "recent",
      ).length;
      const outdatedCount = resultRows.filter(
        (row) =>
          getWeightHealthState(
            row.ageDays,
            WEIGHT_STALE_DAYS,
            WEIGHT_SEVERE_STALE_DAYS,
          ) === "outdated",
      ).length;
      const severeCount = resultRows.filter(
        (row) =>
          getWeightHealthState(
            row.ageDays,
            WEIGHT_STALE_DAYS,
            WEIGHT_SEVERE_STALE_DAYS,
          ) === "severely_outdated",
      ).length;
      const unknownCount =
        targets.length - (recentCount + outdatedCount + severeCount);
      await editReplySafe(healthContent, undefined, [
        buildFwaWeightViewToggleRow(
          interaction.user.id,
          "health",
          tag || "all",
        ),
        ...defaultComponents,
      ]);
      console.info(
        `[fwa-weight] event=command_complete cmd=weight-health guild=${interaction.guildId ?? "dm"} user=${interaction.user.id} clans=${targets.length} recent=${recentCount} outdated=${outdatedCount} severe=${severeCount} unknown=${unknownCount} duration_ms=${Date.now() - startedAtMs}`,
      );
      return;
    }

    if (subcommand === "weight-alert") {
      const rawAlertTag = interaction.options.getString("tag", true);
      const afterDays = interaction.options.getInteger("after-days", false);
      const enabled = interaction.options.getBoolean("enabled", false);
      const hasMutation = afterDays !== null || enabled !== null;

      try {
        const status = hasMutation
          ? await fwaWeightAlertConfigService.update(
              rawAlertTag,
              interaction.user.id,
              {
                ...(afterDays !== null ? { thresholdDays: afterDays } : {}),
                ...(enabled !== null ? { enabled } : {}),
              },
            )
          : await fwaWeightAlertConfigService.getStatus(rawAlertTag);

        if (!status) {
          await editReplySafe(`Clan ${rawAlertTag} is not in tracked clans.`);
          return;
        }

        const configState = status.config
          ? status.config.enabled
            ? "enabled"
            : "disabled"
          : "not configured (disabled)";
        const threshold = status.config
          ? `${status.config.thresholdDays} day(s)`
          : "not configured";
        const leaderChannel = status.leaderChannelId
          ? `<#${status.leaderChannelId}> (configured)`
          : "not configured";
        const leadRole = status.leadRoleId
          ? `<@&${status.leadRoleId}> (configured)`
          : "not configured";
        await editReplySafe(
          [
            `FWA weight alert for **${sanitizeClanName(status.clanName) ?? status.clanTag}** (${status.clanTag})`,
            `State: **${configState}**`,
            `Threshold: **${threshold}**`,
            `Leader channel: ${leaderChannel}`,
            `Lead role: ${leadRole}`,
            `Routing readiness: **${status.routingReady ? "READY" : "NOT READY"}**${status.routingReady ? "" : " (leader channel and lead role are both required)"}`,
            "Automatic delivery is evaluated after successful fresh Clans.json catalog syncs.",
          ].join("\n"),
        );
      } catch (error) {
        await editReplySafe(
          error instanceof Error
            ? error.message
            : "Unable to update FWA weight alert configuration.",
        );
      }
      return;
    }

    if (subcommand === "points" && !tag) {
      const tracked = await prisma.trackedClan.findMany({
        orderBy: { createdAt: "asc" },
        select: { name: true, tag: true },
      });
      const subByTag = new Map<string, {
        clanTag: string;
        fwaPoints: number | null;
        warId: number | null;
        startTime: Date | null;
        opponentTag: string | null;
        state: string | null;
        prepStartTime: Date | null;
        matchType: string | null;
        inferredMatchType: boolean | null;
      }>();
      if (interaction.guildId) {
        const subs = await prisma.currentWar.findMany({
          where: { guildId: interaction.guildId },
          select: {
            clanTag: true,
            fwaPoints: true,
            warId: true,
            startTime: true,
            opponentTag: true,
            state: true,
            prepStartTime: true,
            matchType: true,
            inferredMatchType: true,
          },
        });
        for (const sub of subs) {
          subByTag.set(normalizeTag(sub.clanTag), sub);
        }
      }

      if (tracked.length === 0) {
        await editReplySafe(
          "No tracked clans configured. Use `/clan configure` or provide a clan tag.",
        );
        return;
      }

      const lines: string[] = [];
      let failedCount = 0;
      let forbiddenCount = 0;
      const warStateByTag = new Map<string, WarStateForSync>();
      const warStartMsByTag = new Map<string, number | null>();
      const warByTag = new Map<string, CurrentWarResult | null>();
      const syncIdentityByTag = new Map<string, ActiveWarSyncIdentity>();
      const liveIdentityPatchByTag = new Map<
        string,
        ReturnType<typeof resolveActiveWarIdentityPatch> | null
      >();
      const preparationStartTimeByTag = new Map<string, Date>();
      const activeWarStarts: number[] = [];
      for (const clan of tracked) {
        const trackedTag = normalizeTag(clan.tag);
        const war = await getCurrentWarCached(
          cocService,
          trackedTag,
          warLookupCache,
        ).catch(() => null);
        const warState = deriveWarState(war?.state);
        const warStartMs = parseCocApiTime(war?.startTime);
        warStateByTag.set(trackedTag, warState);
        warStartMsByTag.set(trackedTag, warStartMs);
        warByTag.set(trackedTag, war);
        if (
          warState !== "notInWar" &&
          warStartMs !== null &&
          Number.isFinite(warStartMs)
        ) {
          activeWarStarts.push(warStartMs);
        }
      }

      const baselineWarStartMs =
        activeWarStarts.length > 0 ? Math.min(...activeWarStarts) : null;
      const nowMs = Date.now();
      const missedSyncTags = new Set<string>();
      for (const clan of tracked) {
        const trackedTag = normalizeTag(clan.tag);
        const warState = warStateByTag.get(trackedTag) ?? "notInWar";
        const warStartMs = warStartMsByTag.get(trackedTag) ?? null;
        if (
          isMissedSyncClan({
            baselineWarStartMs,
            clanWarState: warState,
            clanWarStartMs: warStartMs,
            nowMs,
          })
        ) {
          missedSyncTags.add(trackedTag);
        }
      }

      for (const clan of tracked) {
        const trackedTag = normalizeTag(clan.tag);
        const war = warByTag.get(trackedTag) ?? null;
        const warState = warStateByTag.get(trackedTag) ?? "notInWar";
        const sub = subByTag.get(trackedTag);
        const identity = resolveCurrentWarSyncIdentity({
          clanTag: trackedTag,
          warState,
          liveWarStartTime: war?.startTime ?? null,
          liveOpponentTag: war?.opponent?.tag ?? null,
          currentWarId: sub?.warId ?? null,
          currentWarStartTime: sub?.startTime ?? null,
          currentWarOpponentTag: sub?.opponentTag ?? null,
        });
        syncIdentityByTag.set(trackedTag, identity);
        if (missedSyncTags.has(trackedTag)) continue;
        if (interaction.guildId && war && identity.positivelyResolved) {
          const liveIdentityPatch = resolveActiveWarIdentityPatch({
            guildId: interaction.guildId,
            clanTag: trackedTag,
            liveWar: war,
            currentWar: sub ?? null,
          });
          liveIdentityPatchByTag.set(trackedTag, liveIdentityPatch);
          const preparationStartTime =
            resolveTrackedActiveWarPreparationStartTime({
              livePreparationStartTime: parseCocApiTime(
                war.preparationStartTime ?? null,
              ),
              liveIdentityPatch,
              persistedPreparationStartTime: sub?.prepStartTime ?? null,
              warStartTime: identity.warStartTime,
            });
          if (preparationStartTime) {
            preparationStartTimeByTag.set(trackedTag, preparationStartTime);
          }
        }
      }

      const warScopedSyncRows =
        interaction.guildId && activeWarStarts.length > 0
          ? await prisma.clanPointsSync.findMany({
              where: {
                guildId: interaction.guildId,
                clanTag: {
                  in: tracked.map((clan) => `#${normalizeTag(clan.tag)}`),
                },
                needsValidation: false,
                warStartTime: {
                  in: [...new Set(activeWarStarts)].map(
                    (value) => new Date(value),
                  ),
                },
              },
              select: {
                clanTag: true,
                warId: true,
                warStartTime: true,
                syncNum: true,
                lastKnownSyncNumber: true,
                lastKnownMatchType: true,
                opponentTag: true,
                clanPoints: true,
                opponentPoints: true,
                isFwa: true,
                needsValidation: true,
                lastSuccessfulPointsApiFetchAt: true,
                syncFetchedAt: true,
              },
              orderBy: [
                { warStartTime: "desc" },
                { syncFetchedAt: "desc" },
                { updatedAt: "desc" },
              ],
            })
          : [];
      const warScopedSyncRowsByClanTag =
        groupWarScopedSyncRowsByClanTag(warScopedSyncRows);
      const preLiveFallbackResolutionByTag = new Map<
        string,
        MatchTypeFallbackResolution
      >();
      for (const clan of tracked) {
        const trackedTag = normalizeTag(clan.tag);
        if (missedSyncTags.has(trackedTag)) continue;
        const identity = syncIdentityByTag.get(trackedTag);
        if (!identity?.positivelyResolved) continue;
        const sub = subByTag.get(trackedTag);
        const liveIdentityPatch =
          liveIdentityPatchByTag.get(trackedTag) ?? null;
        const sameWarSyncRow = resolveCurrentWarScopedSyncRow({
          rows: warScopedSyncRowsByClanTag.get(trackedTag) ?? [],
          warId: identity.warId,
          warStartTime: identity.warStartTime,
          opponentTag: identity.opponentTag,
        });
        const sameWar = liveIdentityPatch?.sameWar !== false;
        preLiveFallbackResolutionByTag.set(
          trackedTag,
          resolveMatchTypeWithPreparedStoredSync({
            opponentTag: identity.opponentTag ?? "",
            warState: warStateByTag.get(trackedTag) ?? "notInWar",
            currentWarId: sub?.warId ?? null,
            currentWarStartTime: sub?.startTime ?? null,
            currentWarOpponentTag: sub?.opponentTag ?? null,
            activeWarId: identity.warId,
            activeWarStartTime: identity.warStartTime,
            activeOpponentTag: identity.opponentTag,
            existingMatchType: sameWar
              ? (sub?.matchType as
                  | "FWA"
                  | "BL"
                  | "MM"
                  | "SKIP"
                  | null
                  | undefined)
              : null,
            existingInferredMatchType: sameWar
              ? (sub?.inferredMatchType ?? true)
              : true,
            storedSyncRow: sameWarSyncRow,
          }),
        );
      }
      const activeWarCycleContext =
        interaction.guildId && preparationStartTimeByTag.size > 0
          ? await activeWarSyncResolutionService.loadActiveWarCycleContext({
              guildId: interaction.guildId,
              preparationStartTimes: [
                ...preparationStartTimeByTag.values(),
              ],
            })
          : null;
      if (interaction.guildId && activeWarCycleContext) {
        await activeWarSyncResolutionService.primeActiveWarCycleContext(
          activeWarCycleContext,
          tracked.flatMap((clan) => {
            const trackedTag = normalizeTag(clan.tag);
            if (missedSyncTags.has(trackedTag)) return [];
            const identity = syncIdentityByTag.get(trackedTag);
            const preparationStartTime =
              preparationStartTimeByTag.get(trackedTag);
            const sameWarSyncRow = resolveCurrentWarScopedSyncRow({
              rows: warScopedSyncRowsByClanTag.get(trackedTag) ?? [],
              warId: identity?.warId ?? null,
              warStartTime: identity?.warStartTime ?? null,
              opponentTag: identity?.opponentTag ?? null,
            });
            if (!identity?.positivelyResolved || !preparationStartTime) {
              return [];
            }
            const fallbackResolution =
              preLiveFallbackResolutionByTag.get(trackedTag);
            if (!fallbackResolution) return [];
            return [
              {
                guildId: interaction.guildId ?? "",
                identity,
                preparationStartTime,
                matchType:
                  fallbackResolution.confirmedCurrent?.matchType ??
                  fallbackResolution.unconfirmedCurrent?.matchType ??
                  fallbackResolution.storedSync?.matchType ??
                  null,
                inferredMatchType:
                  fallbackResolution.confirmedCurrent?.inferred ??
                  fallbackResolution.unconfirmedCurrent?.inferred ??
                  fallbackResolution.storedSync?.inferred ??
                  null,
                sameWarPersistedSyncNumber: sameWarSyncRow?.syncNum ?? null,
              },
            ];
          }),
        );
      }

      const resolvedActiveSyncNumbers: number[] = [];
      const exactResolvedActiveSyncNumbers: number[] = [];
      let activeCycleConflict = false;
      let activeCurrentClanCount = 0;
      for (const clan of tracked) {
        const trackedTag = normalizeTag(clan.tag);
        try {
          const war =
            warByTag.get(trackedTag) ??
            (await getCurrentWarCached(
              cocService,
              trackedTag,
              warLookupCache,
            ).catch(() => null));
          const warState =
            warStateByTag.get(trackedTag) ?? deriveWarState(war?.state);
          const syncIdentity =
            syncIdentityByTag.get(trackedTag) ??
            buildActiveWarSyncIdentity({
              warState,
              warStartTime: getWarStartDateForSync(null, war),
              opponentTag: String(war?.opponent?.tag ?? ""),
            });
          const sameWarSyncRow = resolveCurrentWarScopedSyncRow({
            rows: warScopedSyncRowsByClanTag.get(trackedTag) ?? [],
            warId: syncIdentity.warId,
            warStartTime: syncIdentity.warStartTime,
            opponentTag: syncIdentity.opponentTag,
          });
          const fallbackResolution =
            preLiveFallbackResolutionByTag.get(trackedTag);
          const effectiveMatchType =
            fallbackResolution?.confirmedCurrent?.matchType ??
            fallbackResolution?.unconfirmedCurrent?.matchType ??
            fallbackResolution?.storedSync?.matchType ??
            null;
          const effectiveInferredMatchType =
            fallbackResolution?.confirmedCurrent?.inferred ??
            fallbackResolution?.unconfirmedCurrent?.inferred ??
            fallbackResolution?.storedSync?.inferred ??
            null;
          const canonicalActiveCycle =
            !missedSyncTags.has(trackedTag) &&
            interaction.guildId &&
            syncIdentity.positivelyResolved &&
            syncIdentity.opponentTag
              ? await activeWarSyncResolutionService.resolveActiveWarSyncFromCanonicalCycle(
                  {
                    guildId: interaction.guildId,
                    identity: syncIdentity,
                    preparationStartTime:
                      preparationStartTimeByTag.get(trackedTag) ?? null,
                    matchType: effectiveMatchType,
                    inferredMatchType: effectiveInferredMatchType,
                    sameWarPersistedSyncNumber: sameWarSyncRow?.syncNum ?? null,
                    activeCycleContext: activeWarCycleContext ?? undefined,
                    shareDerivedCandidate: false,
                    persistCanonical: false,
                  },
                )
              : null;
          const resolvedCurrentSync = resolveFwaPointsCurrentSync({
            identity: syncIdentity,
            sourceSync,
            sameWarPersistedSyncNumber:
              canonicalActiveCycle?.source === "active_war_ambiguous"
                ? null
                : sameWarSyncRow?.syncNum ?? null,
            activeCycleSyncNumber: canonicalActiveCycle?.syncNumber ?? null,
            activeCycleConflict:
              canonicalActiveCycle?.source === "active_war_ambiguous",
          });
          const includedActiveCurrent =
            !missedSyncTags.has(trackedTag) && warState !== "notInWar";
          if (
            includedActiveCurrent &&
            canonicalActiveCycle?.source === "active_war_ambiguous"
          ) {
            activeCycleConflict = true;
          }
          if (includedActiveCurrent) {
            activeCurrentClanCount += 1;
            if (resolvedCurrentSync !== null) {
              resolvedActiveSyncNumbers.push(resolvedCurrentSync);
              if (sameWarSyncRow?.syncNum === resolvedCurrentSync) {
                exactResolvedActiveSyncNumbers.push(resolvedCurrentSync);
              }
            }
          }
          const freshnessBaseline = resolveManualMatchupFreshnessSourceSync({
            sourceSync,
            resolvedCurrentSyncNum: resolvedCurrentSync,
          });
          const result = await getClanPointsCached(
            settings,
            cocService,
            trackedTag,
            resolvedCurrentSync,
            warLookupCache,
            {
              fetchReason: "points_command",
            },
          );
          if (result.balance === null || Number.isNaN(result.balance)) {
            failedCount += 1;
            lines.push(`- ${clan.name ?? `#${trackedTag}`}: unavailable`);
            continue;
          }
          const label =
            sanitizeClanName(clan.name) ??
            sanitizeClanName(result.clanName) ??
            `#${trackedTag}`;
          const trueOpponentTag = normalizeTag(
            String(war?.opponent?.tag ?? ""),
          );
          const mismatch =
            trueOpponentTag &&
            isPointsSiteUpdatedForOpponent(
              result,
              trueOpponentTag,
              freshnessBaseline,
            )
              ? buildPointsMismatchWarning(
                  label,
                  subByTag.get(trackedTag)?.fwaPoints ?? null,
                  result.balance,
                )
              : null;
          lines.push(
            `- ${label} (#${trackedTag}): **${formatPoints(result.balance)}**${
              mismatch ? `\n  ${mismatch}` : ""
            }`,
          );
        } catch (err) {
          failedCount += 1;
          if (getHttpStatus(err) === 403) forbiddenCount += 1;
          console.error(
            `[points] bulk request failed tag=${trackedTag} error=${formatError(err)}`,
          );
          lines.push(`- ${clan.name ?? `#${trackedTag}`}: unavailable`);
        }
      }

      const header = `Tracked clan points (${tracked.length})`;
      let summary = "";
      if (failedCount > 0) {
        summary = `\n\n${failedCount} clan(s) could not be fetched right now.`;
      }
      if (forbiddenCount > 0) {
        summary += `\n${forbiddenCount} request(s) were blocked by points.fwafarm.com (HTTP 403).`;
      }
      summary += `\n${formatFwaPointsSyncFooter(
        resolveFwaPointsFooterSync({
          sourceSync,
          activeCycleSyncNumber: null,
          activeCycleConflict,
          resolvedActiveSyncNumbers,
          exactResolvedActiveSyncNumbers,
          activeCurrentClanCount,
        }),
      )}`;
      if (missedSyncTags.size > 0) {
        summary += `\nIgnored for Sync#: ${missedSyncTags.size} missed-sync clan(s).`;
      }
      await editReplySafe(buildLimitedMessage(header, lines, summary));
      return;
    }

    if (subcommand === "match") {
      if (tag) {
        const trackedClan = await prisma.trackedClan.findFirst({
          where: { tag: { equals: `#${tag}`, mode: "insensitive" } },
          select: { tag: true },
        });
        if (!trackedClan) {
          await editReplySafe(`Clan #${tag} is not in tracked clans.`);
          return;
        }
      }
      if (debugMailStatusRequested) {
        if (!matchMailStatusDebugEnabled) {
          await editReplySafe(
            "You do not have permission to use `/fwa match debug-mail-status` in this server.",
          );
          return;
        }
        if (!interaction.inGuild() || !interaction.guildId) {
          await editReplySafe("This command can only be used in a server.");
          return;
        }
        const debugRows = await collectFwaMatchMailStatusDebugRows({
          client: interaction.client,
          guildId: interaction.guildId,
          tag,
        });
        if (debugRows.length === 0) {
          await editReplySafe(
            tag
              ? `Clan #${tag} is not in tracked clans.`
              : "No tracked clans configured. Use `/clan configure` first.",
          );
          return;
        }
        const debugLines = buildFwaMatchMailStatusDebugSummaryLines(debugRows);
        await editReplySafe(
          buildLimitedMessage(
            `FWA Mail Lifecycle Debug (${debugRows.length})`,
            debugLines,
            "Lifecycle-only diagnostics (no points/war API fetches).",
          ),
          [],
          [],
        );
        return;
      }
      logFwaMatchTelemetry(
        "command",
        `user=${interaction.user.id} guild=${interaction.guildId ?? "dm"} scope=${tag ? "single" : "alliance"} tag=${tag ?? "all"} visibility=${isPublic ? "public" : "private"} source_sync=${sourceSync ?? "unknown"}`,
      );
      const overview = await buildTrackedMatchOverview(
        cocService,
        sourceSync,
        interaction.guildId ?? null,
        warLookupCache,
        interaction.client,
        {
          onlyClanTags: tag ? [tag] : undefined,
          mailStatusDebugEnabled: matchMailStatusDebugEnabled,
          compactChecklist: false,
        },
      );
      const key = interaction.id;
      if (!tag) {
        console.info(
          `[fwa-match-payload] stage=command_build scope=full guild=${interaction.guildId ?? "none"} source=alliance`,
        );
        const payload = {
          userId: interaction.user.id,
          guildId: interaction.guildId ?? null,
          includePostButton: !isPublic,
          allianceView: {
            embed: overview.embed,
            copyText: overview.copyText,
            matchTypeAction: null,
          },
          allianceViewIsScoped: false,
          singleViews: overview.singleViews,
          currentScope: "alliance",
          currentTag: null,
          revisionDraftByTag: {},
        } satisfies FwaMatchCopyPayload;
        if (copyPaste) {
          const response = buildFwaMatchViewRenderPayload({
            payload,
            key,
            view: payload.allianceView,
            showMode: "copy",
            includeComponents: false,
          });
          await editReplySafe(
            response.content ?? "",
            response.embeds,
            response.components,
          );
          return;
        }
        fwaMatchCopyPayloads.set(key, payload);
        await editReplySafe(
          "",
          [overview.embed],
          buildFwaMatchCopyComponents(
            payload,
            interaction.user.id,
            key,
            "embed",
          ),
        );
        return;
      }

      const trackedSingleView = overview.singleViews[tag];
      if (trackedSingleView) {
        console.info(
          `[fwa-match-payload] stage=command_build scope=scoped guild=${interaction.guildId ?? "none"} source=single_tag tag=#${tag}`,
        );
        const payload = {
          userId: interaction.user.id,
          guildId: interaction.guildId ?? null,
          includePostButton: !isPublic,
          allianceView: {
            embed: overview.embed,
            copyText: overview.copyText,
            matchTypeAction: null,
          },
          allianceViewIsScoped: true,
          singleViews: overview.singleViews,
          currentScope: "single",
          currentTag: tag,
          revisionDraftByTag: {},
        } satisfies FwaMatchCopyPayload;
        if (copyPaste) {
          const response = buildFwaMatchViewRenderPayload({
            payload,
            key,
            view: trackedSingleView,
            showMode: "copy",
            includeComponents: false,
          });
          await editReplySafe(
            response.content ?? "",
            response.embeds,
            response.components,
          );
          return;
        }
        fwaMatchCopyPayloads.set(key, payload);
        await editReplySafe(
          "",
          [trackedSingleView.embed],
          buildFwaMatchCopyComponents(
            payload,
            interaction.user.id,
            key,
            "embed",
          ),
        );
        return;
      }

      let opponentTag = "";
      try {
        const war = await getCurrentWarCached(cocService, tag, warLookupCache);
        const warState = deriveWarState(war?.state);
        const warRemaining = getWarStateRemaining(war, warState);
        const trackedClanMeta = await prisma.trackedClan.findFirst({
          where: { tag: { equals: `#${tag}`, mode: "insensitive" } },
          select: { name: true },
        });
        const subscription = interaction.guildId
          ? await prisma.currentWar.findUnique({
              where: {
                clanTag_guildId: {
                  guildId: interaction.guildId,
                  clanTag: `#${tag}`,
                },
              },
              select: {
                state: true,
                warId: true,
                prepStartTime: true,
                startTime: true,
                opponentTag: true,
                matchType: true,
                inferredMatchType: true,
                outcome: true,
                fwaPoints: true,
                opponentFwaPoints: true,
                warStartFwaPoints: true,
                warEndFwaPoints: true,
              },
            })
          : null;
        opponentTag = normalizeTag(String(war?.opponent?.tag ?? ""));
        const syncIdentity = resolveCurrentWarSyncIdentity({
          clanTag: tag,
          warState,
          liveWarStartTime: war?.startTime ?? null,
          liveOpponentTag: opponentTag || null,
          currentWarId: subscription?.warId ?? null,
          currentWarStartTime: subscription?.startTime ?? null,
          currentWarOpponentTag: subscription?.opponentTag ?? null,
        });
        const warIdForReuse = syncIdentity.warId;
        const warStartTimeForReuse = syncIdentity.warStartTime;
        const preparationStartTimeForSync =
          resolveActiveWarPreparationStartTime({
            livePreparationStartTime: parseCocApiTime(
              war?.preparationStartTime ?? null,
            ),
            persistedPreparationStartTime: subscription?.prepStartTime ?? null,
            warStartTime: warStartTimeForReuse,
          });
        const activeWarCycleContext =
          interaction.guildId && preparationStartTimeForSync
            ? await activeWarSyncResolutionService.loadActiveWarCycleContext({
                guildId: interaction.guildId,
                preparationStartTimes: [preparationStartTimeForSync],
              })
            : null;
        const warIdForReuseNumber =
          warIdForReuse !== null && Number.isFinite(Number(warIdForReuse))
            ? Math.trunc(Number(warIdForReuse))
            : null;
        const warScopedIdentityFilters = [
          warIdForReuse ? { warId: warIdForReuse } : null,
          warStartTimeForReuse ? { warStartTime: warStartTimeForReuse } : null,
        ].filter(
          (clause): clause is NonNullable<typeof clause> => clause !== null,
        );
        const warScopedSyncRows =
          interaction.guildId && warScopedIdentityFilters.length > 0
            ? await prisma.clanPointsSync.findMany({
                where: {
                  guildId: interaction.guildId,
                  clanTag: `#${tag}`,
                  OR: warScopedIdentityFilters,
                },
                select: {
                  clanTag: true,
                  warId: true,
                  warStartTime: true,
                  syncNum: true,
                  lastKnownSyncNumber: true,
                  lastKnownMatchType: true,
                  opponentTag: true,
                  clanPoints: true,
                  opponentPoints: true,
                  isFwa: true,
                  needsValidation: true,
                  lastSuccessfulPointsApiFetchAt: true,
                  syncFetchedAt: true,
                },
                orderBy: [
                  { warStartTime: "desc" },
                  { syncFetchedAt: "desc" },
                  { updatedAt: "desc" },
                ],
              })
            : [];
        const warScopedSyncRowsByClanTag =
          groupWarScopedSyncRowsByClanTag(warScopedSyncRows);
        const confirmedCurrentWarSyncRow = resolveCurrentWarScopedSyncRow({
          rows: warScopedSyncRowsByClanTag.get(tag) ?? [],
          warId: warIdForReuse,
          warStartTime: warStartTimeForReuse,
          opponentTag: opponentTag || syncIdentity.opponentTag,
        });
        const currentWarSyncCheckpointRow =
          resolveCurrentWarScopedSyncCheckpointRow({
            rows: warScopedSyncRowsByClanTag.get(tag) ?? [],
            warId: warIdForReuse,
            warStartTime: warStartTimeForReuse,
            opponentTag: opponentTag || syncIdentity.opponentTag,
          });
        const canonicalActiveCycleBeforeInference =
          interaction.guildId &&
          syncIdentity.positivelyResolved &&
          opponentTag
            ? await activeWarSyncResolutionService.resolveActiveWarSyncFromCanonicalCycle(
                {
                  guildId: interaction.guildId,
                  identity: syncIdentity,
                  preparationStartTime: preparationStartTimeForSync,
                  matchType: subscription?.matchType ?? null,
                  inferredMatchType: subscription?.inferredMatchType ?? null,
                  sameWarPersistedSyncNumber:
                    confirmedCurrentWarSyncRow?.syncNum ?? null,
                  activeCycleContext: activeWarCycleContext ?? undefined,
                  persistCanonical: false,
                },
              )
            : null;
        const syncResolution = resolveActiveWarSyncNumberReadOnly({
          identity: syncIdentity,
          latestPersistedSyncNumber: sourceSync,
          sameWarPersistedSyncNumber:
            canonicalActiveCycleBeforeInference?.source ===
            "active_war_ambiguous"
              ? null
              : confirmedCurrentWarSyncRow?.syncNum ?? null,
          activeCycleSyncNumber:
            canonicalActiveCycleBeforeInference?.syncNumber ?? null,
          activeCycleConflict:
            canonicalActiveCycleBeforeInference?.source ===
            "active_war_ambiguous",
        });
        let resolvedCurrentSyncNum = syncResolution.syncNumber;
        logActiveWarSyncResolution({
          stage: "fwa_match_single_view",
          guildId: interaction.guildId ?? null,
          clanTag: tag,
          pointsLockPreventedLiveValidation: false,
          resolution: syncResolution,
        });
        if (
          warState === "notInWar" ||
          !opponentTag ||
          subscription?.state === "notInWar"
        ) {
          const nonActiveMode: NonActiveMailProjectionMode =
            warState === "notInWar" || subscription?.state === "notInWar"
              ? "pre_war"
              : "no_opponent";
          const nonActiveMailProjection = await resolveNonActiveMailProjection({
            mode: nonActiveMode,
            client: interaction.client,
            guildId: interaction.guildId ?? null,
            tag,
            warId: subscription?.warId ?? null,
            emitDebugLog: matchMailStatusDebugEnabled,
            mailStatusDebugEnabled: matchMailStatusDebugEnabled,
          });
          const mailStatusEmoji = nonActiveMailProjection.mailStatusEmoji;
          const nonActiveMailDebugLines =
            nonActiveMailProjection.mailDebugLines;
          const clanName =
            sanitizeClanName(trackedClanMeta?.name ?? "") ?? `#${tag}`;

          const skipped = await loadSkippedClans(interaction.guildId, [tag]);
          const nonActiveMatchType = resolveNonActiveMatchType(
            skipped,
            tag,
            subscription?.matchType,
          );

          let singleView: MatchView;
          if (nonActiveMode === "no_opponent") {
            singleView = {
              embed: new EmbedBuilder()
                .setTitle(
                  `${mailStatusEmoji} | ${clanName} (#${tag}) vs Unknown`,
                )
                .setDescription(
                  [
                    "No active war opponent",
                    `War State: **${formatWarStateLabel(warState)}**`,
                    `Time Remaining: **${warRemaining}**`,
                    `Sync: **${formatResolvedSyncDisplay(resolvedCurrentSyncNum)}**`,
                    nonActiveMailProjection.mailStatusLine,
                    ...nonActiveMailDebugLines,
                  ].join("\n"),
                )
                .setColor(
                  resolveSingleClanMatchEmbedColor({
                    effectiveMatchType: nonActiveMatchType ?? "UNKNOWN",
                    effectiveExpectedOutcome: null,
                  }),
                ),
              copyText: limitDiscordContent(
                [
                  `# ${mailStatusEmoji} | ${clanName} (#${tag}) vs Unknown`,
                  "No active war opponent",
                  `War State: ${formatWarStateLabel(warState)}`,
                  `Time Remaining: ${warRemaining}`,
                  `Sync: ${formatResolvedSyncDisplay(resolvedCurrentSyncNum)}`,
                  nonActiveMailProjection.mailStatusLine.replace(/\*\*/g, ""),
                  ...nonActiveMailDebugLines,
                ].join("\n"),
              ),
              matchTypeAction: null,
              matchTypeCurrent: nonActiveMatchType,
              inferredMatchType: false,
              outcomeAction: null,
              syncAction: null,
              warToken: encodeCurrentWarToken(
                toCurrentWarIdentity(
                  subscription?.startTime,
                  subscription?.opponentTag,
                ),
              ),
              clanName,
              clanTag: tag,
              mailStatusEmoji,
              mailAction: nonActiveMailProjection.mailAction,
              ...buildSkipSyncViewActions(skipped, tag),
            };
          } else {
            const clanProfile = await cocService
              .getClan(`#${tag}`)
              .catch(() => null);
            const memberCount = Array.isArray(clanProfile?.members)
              ? clanProfile.members.length
              : Number.isFinite(Number(clanProfile?.members))
                ? Number(clanProfile?.members)
                : null;
            const livePoints = await getClanPointsCached(
              settings,
              cocService,
              tag,
              sourceSync,
              warLookupCache,
            ).catch(() => null);
            const clanPoints =
              livePoints?.balance ?? subscription?.fwaPoints ?? null;
            const outOfSync =
              subscription?.fwaPoints !== null &&
              subscription?.fwaPoints !== undefined &&
              livePoints?.balance !== null &&
              livePoints?.balance !== undefined &&
              Number(subscription.fwaPoints) !== Number(livePoints.balance);
            const actualByTag = await getActualSheetSnapshotCached(
              settings,
            ).catch(() => new Map<string, ActualSheetClanSnapshot>());
            const actual = actualByTag.get(tag) ?? null;
            const preWarHeader = `${mailStatusEmoji} | ${clanName} (#${tag})`;
            const preWarLines = [
              outOfSync
                ? ":warning: out of sync with points site"
                : ":white_check_mark: data in sync with points site",
              `Clan points: **${clanPoints !== null && clanPoints !== undefined ? clanPoints : "unknown"}**`,
              `Members: **${memberCount ?? "?"}/50**`,
              `Total weight (ACTUAL): **${actual?.totalWeight ?? "unknown"}**`,
              `Weight compo (ACTUAL): ${actual?.weightCompo ?? "unknown"}`,
              `Weight deltas (ACTUAL): ${actual?.weightDeltas ?? "unknown"}`,
              `Compo advice (ACTUAL): ${actual?.compoAdvice ?? "none"}`,
              `War State: **${formatWarStateLabel(warState)}**`,
              `Time Remaining: **${warRemaining}**`,
              `Sync: **${formatResolvedSyncDisplay(resolvedCurrentSyncNum)}**`,
              nonActiveMailProjection.mailStatusLine,
              ...nonActiveMailDebugLines,
            ];
            singleView = {
              embed: new EmbedBuilder()
                .setTitle(preWarHeader)
                .setDescription(preWarLines.join("\n"))
                .setColor(
                  resolveSingleClanMatchEmbedColor({
                    effectiveMatchType: nonActiveMatchType ?? "UNKNOWN",
                    effectiveExpectedOutcome: null,
                  }),
                ),
              copyText: limitDiscordContent(
                [`# ${preWarHeader}`, ...preWarLines].join("\n"),
              ),
              matchTypeAction: null,
              matchTypeCurrent: nonActiveMatchType,
              inferredMatchType: false,
              outcomeAction: null,
              syncAction: null,
              warToken: encodeCurrentWarToken(
                toCurrentWarIdentity(
                  subscription?.startTime,
                  subscription?.opponentTag,
                ),
              ),
              clanName,
              clanTag: tag,
              mailStatusEmoji,
              ...buildSkipSyncViewActions(skipped, tag),
            };
          }
          const payload = {
            userId: interaction.user.id,
            guildId: interaction.guildId ?? null,
            includePostButton: !isPublic,
            allianceView: {
              embed: overview.embed,
              copyText: overview.copyText,
              matchTypeAction: null,
            },
            allianceViewIsScoped: true,
            singleViews: {
              ...overview.singleViews,
              [tag]: singleView,
            },
            currentScope: "single",
            currentTag: tag,
            revisionDraftByTag: {},
          } satisfies FwaMatchCopyPayload;
          if (copyPaste) {
            const response = buildFwaMatchViewRenderPayload({
              payload,
              key,
              view: singleView,
              showMode: "copy",
              includeComponents: false,
            });
            await editReplySafe(
              response.content ?? "",
              response.embeds,
              response.components,
            );
            return;
          }
          console.info(
            `[fwa-match-payload] stage=command_build scope=scoped guild=${interaction.guildId ?? "none"} source=${nonActiveMode === "no_opponent" ? "single_tag_no_opponent" : "single_tag_prewar"} tag=#${tag}`,
          );
          fwaMatchCopyPayloads.set(key, payload);
          await editReplySafe(
            "",
            [singleView.embed],
            buildFwaMatchCopyComponents(
              payload,
              interaction.user.id,
              key,
              "embed",
            ),
          );
          return;
        }

        const manualFreshSourceSync = resolveManualMatchupFreshnessSourceSync({
          sourceSync,
          resolvedCurrentSyncNum,
        });
        const freshMatchupEvidence = await resolveFreshMatchupEvidence({
          trackedClanTag: tag,
          opponentTag,
          sourceSync: manualFreshSourceSync,
          fetchClanPoints: (clanTag) =>
            scrapeClanPoints(clanTag, "manual_refresh", {
              manualForceBypass: true,
              caller: "command",
            }),
        });
        const primary = freshMatchupEvidence.primarySnapshot;
        let opponent: PointsSnapshot | null =
          freshMatchupEvidence.opponentSnapshot;
        const siteUpdatedFromPrimary =
          freshMatchupEvidence.siteCurrentFromPrimary;
        const opponentFromPrimary = siteUpdatedFromPrimary
          ? deriveOpponentBalanceFromPrimarySnapshot(primary, tag, opponentTag)
          : null;
        if (
          opponentFromPrimary !== null &&
          !Number.isNaN(opponentFromPrimary)
        ) {
          opponent = {
            ...primary,
            tag: opponentTag,
            balance: opponentFromPrimary,
            clanName:
              sanitizeClanName(String(war?.opponent?.name ?? "")) ??
              opponentTag,
            activeFwa: null,
            winnerBoxHasTag: true,
          };
        } else if (!opponent) {
          opponent = await scrapeClanPoints(opponentTag, "manual_refresh", {
            manualForceBypass: true,
            caller: "command",
          }).catch(() => null);
        }
        if (!opponent) {
          await editReplySafe(
            `Could not fetch point balance for #${opponentTag}.`,
          );
          return;
        }
        const fallbackResolution = await resolveMatchTypeWithFallback({
          guildId: interaction.guildId ?? null,
          clanTag: tag,
          opponentTag,
          warState,
          currentWarId: subscription?.warId ?? null,
          currentWarStartTime: subscription?.startTime ?? null,
          currentWarOpponentTag: subscription?.opponentTag ?? null,
          activeWarId: warIdForReuse,
          activeWarStartTime: warStartTimeForReuse,
          activeOpponentTag: syncIdentity.opponentTag ?? opponentTag,
          existingMatchType: subscription?.matchType ?? null,
          existingInferredMatchType: subscription?.inferredMatchType ?? null,
        });
        const trackedPair = await prisma.trackedClan.findMany({
          select: { name: true, shortName: true, tag: true },
        });
        const trackedClanByTag = new Map(
          trackedPair.map((c) => [
            normalizeTag(c.tag),
            {
              name: sanitizeClanName(c.name),
              shortName: sanitizeFwaMatchCopyText(c.shortName?.trim() || null),
            },
          ]),
        );

        const hasPrimaryPoints =
          primary.balance !== null && !Number.isNaN(primary.balance);
        const hasOpponentPoints =
          opponent.balance !== null && !Number.isNaN(opponent.balance);
        const siteUpdated = freshMatchupEvidence.siteCurrent;
        const siteSyncObservedForWrite = resolveObservedSyncNumberForMatchup({
          primarySnapshot: primary,
          opponentSnapshot: opponent,
        });
        if (
          siteUpdated &&
          !siteUpdatedFromPrimary &&
          opponent.snapshotSource === "tracked_clan_fallback"
        ) {
          console.info(
            `[fwa-sync-validation] stage=single_view proof=tracked_fallback clan=#${tag} opponent=#${opponentTag} sync=${siteSyncObservedForWrite ?? "unknown"}`,
          );
        }
        const winnerBoxNotMarkedFwa = hasWinnerBoxNotMarkedFwaSignal(
          primary.winnerBoxText ?? null,
        );
        const strongOpponentEvidencePresent =
          opponent.notFound === true ||
          opponent.activeFwa === true ||
          opponent.activeFwa === false;
        const activeWarInference = buildActiveWarMatchInferenceOptions({
          warState,
          clanAttacksUsed: war?.clan?.attacks ?? null,
          clanStars: war?.clan?.stars ?? null,
          opponentStars: war?.opponent?.stars ?? null,
        });
        if (!hasPrimaryPoints && hasOpponentPoints) {
          await editReplySafe(`Could not fetch point balance for #${tag}.`);
          return;
        }
        if (hasPrimaryPoints && !hasOpponentPoints) {
          await editReplySafe(
            `Could not fetch point balance for #${opponentTag}.`,
          );
          return;
        }
        const inferredFromPointsType = inferMatchTypeFromPointsSnapshots(
          primary,
          opponent,
          {
            knownBlacklistSource: resolveKnownBlacklistSource(
              await findKnownBlacklistEvidence([opponentTag]),
              opponentTag,
            ),
            winnerBoxNotMarkedFwa,
            opponentEvidenceMissingOrNotCurrent:
              !siteUpdated || !strongOpponentEvidencePresent,
            ...activeWarInference,
          },
        );
        const pointsResolution = toMatchTypeResolutionFromPointsInference(
          inferredFromPointsType,
        );
        const guardedFallbackResolution =
          applyExplicitOpponentNotFoundFallbackGuard({
            fallbackResolution,
            opponentNotFoundExplicitly: opponent.notFound === true,
            hasSameWarExplicitFwaConfirmation:
              hasSameWarExplicitFwaConfirmation({
                fallbackResolution,
                currentWarStartTime: subscription?.startTime ?? null,
                currentWarOpponentTag: subscription?.opponentTag ?? null,
                activeWarStartTime: getWarStartDateForSync(null, war),
                activeOpponentTag: opponentTag,
              }),
          });
        const appliedResolution = chooseMatchTypeResolution({
          confirmedCurrent: guardedFallbackResolution.confirmedCurrent,
          liveOpponent: pointsResolution,
          storedSync: guardedFallbackResolution.storedSync,
          unconfirmedCurrent: guardedFallbackResolution.unconfirmedCurrent,
        });
        if (!appliedResolution) {
          await editReplySafe(
            "Unable to resolve match type from current data.",
          );
          return;
        }
        const matchType = appliedResolution.matchType;
        const canonicalActiveCycle =
          interaction.guildId &&
          syncIdentity.positivelyResolved &&
          opponentTag
            ? await activeWarSyncResolutionService.resolveActiveWarSyncFromCanonicalCycle(
                {
                  guildId: interaction.guildId,
                  identity: syncIdentity,
                  preparationStartTime: preparationStartTimeForSync,
                  matchType,
                  inferredMatchType: appliedResolution.inferred,
                  sameWarPersistedSyncNumber:
                    confirmedCurrentWarSyncRow?.syncNum ?? null,
                  activeCycleContext: activeWarCycleContext ?? undefined,
                  persistCanonical: shouldPersistActiveFwaSync({
                    matchType,
                    inferredMatchType: appliedResolution.inferred,
                    confirmed: appliedResolution.confirmed,
                  }),
                },
              )
            : null;
        if (canonicalActiveCycle?.source === "active_war_ambiguous") {
          resolvedCurrentSyncNum = null;
        } else if (
          canonicalActiveCycle?.syncNumber !== null &&
          canonicalActiveCycle?.syncNumber !== undefined
        ) {
          resolvedCurrentSyncNum = canonicalActiveCycle.syncNumber;
        }
        const syncIsFwaSignal =
          appliedResolution.syncIsFwa ??
          (matchType === "FWA" ? true : matchType === "BL" ? false : false);
        logMatchTypeResolution({
          stage: "single_view",
          clanTag: tag,
          opponentTag,
          warId: subscription?.warId ?? null,
          source: appliedResolution.source,
          matchType: appliedResolution.matchType,
          inferred: appliedResolution.inferred,
          confirmed: appliedResolution.confirmed,
        });
        console.info(
          `[fwa-matchtype] stage=single_view_active_fwa clan=#${tag} opponent=#${opponentTag} parsed_active_fwa=${opponent.activeFwa === null || opponent.activeFwa === undefined ? "unknown" : opponent.activeFwa ? "yes" : "no"} not_found=${opponent.notFound ? "1" : "0"} source=${appliedResolution.source} sync_is_fwa=${syncIsFwaSignal ? "1" : "0"}`,
        );
        const finalResolvedCurrentSyncNum = resolveFinalActiveWarSyncNumber({
          baseSyncNumber: resolvedCurrentSyncNum,
          row: currentWarSyncCheckpointRow,
          observedSyncNumber: siteSyncObservedForWrite,
          siteCurrent: siteUpdated,
          opponentNotFound: opponent.notFound === true,
          warId: warIdForReuse,
          warStartTime: warStartTimeForReuse,
          activeCycleConflict:
            canonicalActiveCycleBeforeInference?.source ===
              "active_war_ambiguous" ||
            canonicalActiveCycle?.source === "active_war_ambiguous",
        });
        const derivedOutcome = deriveProjectedOutcome(
          tag,
          opponentTag,
          primary.balance,
          opponent.balance,
          finalResolvedCurrentSyncNum,
        );
        const inferredMatchType = appliedResolution.inferred;
        const effectiveOutcome = resolveFwaOutcomeFromCurrentWarState({
          matchType,
          currentWarOutcome: subscription?.outcome as
            "WIN" | "LOSE" | null | undefined,
          currentWarOutcomeConfirmed: appliedResolution.confirmed === true,
          projectedOutcome: derivedOutcome,
        });
        const effectiveExpectedOutcome = resolveEffectiveFwaOutcome({
          matchType,
          explicitOutcome: effectiveOutcome,
          projectedOutcome: derivedOutcome,
        });
        const renderedWar = toCurrentWarIdentity(
          war?.startTime,
          war?.opponent?.tag,
        );
        if (interaction.guildId && renderedWar) {
          await saveCurrentWarMatchState({
            war: renderedWar,
            create: {
              guildId: interaction.guildId,
              clanTag: `#${tag}`,
              notify: false,
              channelId: interaction.channelId,
              matchType: matchType,
              inferredMatchType,
              fwaPoints: primary.balance,
              opponentFwaPoints: opponent.balance,
              outcome: effectiveOutcome,
              warStartFwaPoints: primary.balance,
              warEndFwaPoints: subscription?.warEndFwaPoints ?? null,
            },
            update: {
              matchType: matchType,
              inferredMatchType,
              fwaPoints: primary.balance,
              opponentFwaPoints: opponent.balance,
              outcome: effectiveOutcome,
              warStartFwaPoints: { set: primary.balance },
              warEndFwaPoints: undefined,
            },
          });
        }

        recordFetchEvent({
          namespace: "points",
          operation: "matchup_projection",
          source: "cache_hit",
          detail: `tag=${tag} opponent=${opponentTag}`,
        });

        const trackedPrimaryClan = trackedClanByTag.get(tag) ?? null;
        const trackedOpponentClan = trackedClanByTag.get(opponentTag) ?? null;
        const resolvedPrimaryName =
          trackedPrimaryClan?.name ??
          sanitizeClanName(String(war?.clan?.name ?? "")) ??
          sanitizeClanName(primary.clanName);
        const resolvedOpponentName =
          trackedOpponentClan?.name ??
          sanitizeClanName(String(war?.opponent?.name ?? "")) ??
          sanitizeClanName(opponent.clanName);
        const [primaryNameFromApi, opponentNameFromApi] = await Promise.all([
          resolvedPrimaryName
            ? Promise.resolve<string | null>(null)
            : cocService
                .getClanName(tag)
                .then((name) => sanitizeClanName(name))
                .catch(() => null),
          resolvedOpponentName
            ? Promise.resolve<string | null>(null)
            : cocService
                .getClanName(opponentTag)
                .then((name) => sanitizeClanName(name))
                .catch(() => null),
        ]);

        const leftName = resolvedPrimaryName ?? primaryNameFromApi ?? tag;
        const rightName =
          resolvedOpponentName ?? opponentNameFromApi ?? opponentTag;
        const trackedMismatch = siteUpdated
          ? buildPointsMismatchWarning(
              leftName,
              subscription?.fwaPoints ?? null,
              primary.balance,
            )
          : null;
        const opponentMismatch = siteUpdated
          ? buildPointsMismatchWarning(
              rightName,
              subscription?.opponentFwaPoints ?? null,
              opponent.balance,
            )
          : null;
        const warStartTimeForSync = warStartTimeForReuse;
        await persistClanPointsSyncIfCurrent({
          guildId: interaction.guildId,
          clanTag: tag,
          warId: warIdForReuseNumber,
          warStartTime: warStartTimeForSync,
          siteCurrent: siteUpdated,
          syncNum: siteSyncObservedForWrite,
          opponentTag,
          clanPoints: primary.balance,
          opponentPoints: opponent.balance,
          outcome: effectiveOutcome,
          isFwa: syncIsFwaSignal,
          fetchedAtMs: primary.fetchedAtMs,
          fetchReason: "match_render",
          matchType,
          opponentNotFound: opponent.notFound,
        });
        const syncRow = await pointsSyncService.getCurrentSyncForClan({
          guildId: interaction.guildId ?? "",
          clanTag: tag,
          warId: warIdForReuse,
          warStartTime: warStartTimeForSync,
        });
        const validationState = buildSyncValidationState({
          syncRow,
          currentWarId: warIdForReuse,
          currentWarStartTime: warStartTimeForSync,
          siteCurrent: siteUpdated,
          syncNum: siteSyncObservedForWrite,
          opponentTag,
          clanPoints: primary.balance,
          opponentPoints: opponent.balance,
          outcome: effectiveOutcome,
          isFwa: syncIsFwaSignal,
          effectiveMatchType: matchType,
          effectiveExpectedOutcome,
          opponentNotFound: opponent.notFound,
        });
        const storedSyncSummary = buildStoredSyncSummary({
          syncRow,
          canonicalSyncNum: finalResolvedCurrentSyncNum,
          warId: warIdForReuse,
          warStartTime: warStartTimeForSync,
          opponentNotFound: opponent.notFound,
          validationState,
        });
        const siteSyncObserved = resolveObservedSyncNumberForMatchup({
          primarySnapshot: primary,
          opponentSnapshot: opponent,
        });
        const syncMismatch = siteUpdated
          ? buildSyncMismatchWarning(
              finalResolvedCurrentSyncNum,
              siteSyncObserved,
            )
          : null;
        const effectiveMismatchWarnings = buildEffectiveMatchMismatchWarnings({
          siteUpdated,
          effectiveMatchType: matchType,
          effectiveExpectedOutcome,
          projectedOutcome: derivedOutcome,
          opponentActiveFwaEvidence: resolveOpponentActiveFwaEvidence({
            opponentActiveFwa: opponent.activeFwa,
            opponentNotFound: opponent.notFound,
            resolutionSource: appliedResolution.source,
          }),
        });
        const validationMismatchLines = storedSyncSummary.stateLine
          ? validationState.differences.join("\n")
          : "";
        const isWarChangingState = Boolean(storedSyncSummary.stateLine);
        const mismatchLines = isWarChangingState
          ? validationMismatchLines
          : [
              trackedMismatch,
              opponentMismatch,
              syncMismatch,
              effectiveMismatchWarnings.outcomeMismatch,
              effectiveMismatchWarnings.matchTypeVsFwaMismatch,
              validationMismatchLines,
            ]
              .filter(Boolean)
              .join("\n");
        const hasMismatch = Boolean(
          trackedMismatch ||
          opponentMismatch ||
          syncMismatch ||
          effectiveMismatchWarnings.outcomeMismatch ||
          effectiveMismatchWarnings.matchTypeVsFwaMismatch ||
          validationState.differences.length > 0,
        );
        const siteStatusLine = validationState.statusLine;
        const trackedMailConfig = await getTrackedClanMailConfig(tag);
        const renderedMatchTypeForMailGate =
          matchType === "FWA" || matchType === "BL" || matchType === "MM"
            ? matchType
            : "UNKNOWN";
        const mailSendGate = await resolveMailSendGateForRenderedState({
          client: interaction.client,
          guildId: interaction.guildId ?? "",
          tag,
          hasMailChannel: Boolean(trackedMailConfig?.mailChannelId),
          inferredMatchType,
          emitDebugLog: matchMailStatusDebugEnabled,
          warId: warIdForReuseNumber,
          warStartMs: warStartTimeForSync?.getTime?.() ?? null,
          opponentTag,
          matchType: renderedMatchTypeForMailGate,
          expectedOutcome:
            renderedMatchTypeForMailGate === "FWA"
              ? (effectiveExpectedOutcome ?? "UNKNOWN")
              : null,
        });
        const liveMailStatus = mailSendGate.mailStatus;
        const mailBlockedReason = mailSendGate.mailBlockedReason;
        const mailStatusLine = formatMailLifecycleStatusLine(
          mailSendGate.mailStatus.status,
          {
            hasConfirmedBaseline: Boolean(
              mailSendGate.confirmedRevisionBaseline,
            ),
            draftDiffersFromBaseline: mailSendGate.draftDiffersFromBaseline,
          },
        );
        const mailBlockedReasonLine =
          formatMailBlockedReason(mailBlockedReason);
        const inferredWarningLines = buildInferredMatchWarningLines({
          inferredMatchType,
          mailBlockedReason,
          includeSpacer: true,
        });
        const mailDebugLines = matchMailStatusDebugEnabled
          ? buildMailStatusDebugLines(liveMailStatus.debug)
          : [];
        const outcomeLine =
          matchType === "FWA" ? `${effectiveExpectedOutcome ?? "UNKNOWN"}` : "";
        const matchTypeText = `${matchType}${inferredMatchType ? " :warning:" : ""}`;
        const verifyLink = inferredMatchType
          ? `[cc:${opponentTag}](${buildCcVerifyUrl(opponentTag)})`
          : "";
        const singleClanLinks = buildSingleClanMatchLinks({
          trackedClanTag: tag,
          opponentTag,
        });
        const singleHeader = buildMatchStatusHeader({
          clanName: leftName,
          clanTag: tag,
          opponentName: rightName,
          opponentTag,
          matchType,
          outcome: effectiveExpectedOutcome ?? "UNKNOWN",
          mailStatusEmoji: liveMailStatus.mailStatusEmoji,
        });
        const leftWinnerMarker = getWinnerMarkerForSide(
          effectiveExpectedOutcome ?? null,
          "clan",
        );
        const rightWinnerMarker = getWinnerMarkerForSide(
          effectiveExpectedOutcome ?? null,
          "opponent",
        );
        const singleDescription = [
          ...inferredWarningLines,
          `Match Type: **${matchTypeText}**${verifyLink ? ` ${verifyLink}` : ""}`,
          outcomeLine ? `Expected outcome: **${outcomeLine}**` : "",
          siteStatusLine,
          storedSyncSummary.stateLine,
          mailStatusLine,
          mailBlockedReasonLine ?? "",
          `War state: **${formatWarStateLabel(warState)}**`,
          `Time remaining: **${warRemaining}**`,
          `Sync #: **${storedSyncSummary.syncLine}**`,
          storedSyncSummary.updatedLine
            ? `Last points fetch: **${storedSyncSummary.updatedLine}**`
            : "",
          mismatchLines,
          ...mailDebugLines,
        ]
          .filter(Boolean)
          .join("\n");
        const embed = new EmbedBuilder()
          .setTitle(singleHeader)
          .setDescription(singleDescription)
          .setColor(
            resolveSingleClanMatchEmbedColor({
              effectiveMatchType: matchType,
              effectiveExpectedOutcome,
            }),
          )
          .addFields(
            {
              name: singleClanLinks.pointsFieldName,
              value:
                matchType === "FWA"
                  ? hasPrimaryPoints && hasOpponentPoints
                    ? `${leftName}: **${primary.balance}**${leftWinnerMarker}\n${rightName}: **${opponent.balance}**${rightWinnerMarker}`
                    : "Unavailable on both clans."
                  : hasPrimaryPoints
                    ? `${leftName}: **${primary.balance}**`
                    : "Unavailable",
              inline: true,
            },
            {
              name: singleClanLinks.linksFieldName,
              value: singleClanLinks.linksFieldValue,
              inline: true,
            },
          );
        const compactCopyLine = buildFwaMatchCompactCopyLine({
          mailStatusEmoji: liveMailStatus.mailStatusEmoji,
          clanShortName: trackedPrimaryClan?.shortName ?? null,
          clanName: leftName,
          opponentName: rightName,
          opponentTag: opponentTag || null,
          matchType,
          outcome: effectiveExpectedOutcome ?? "UNKNOWN",
        });
        const copyText = limitDiscordContent(compactCopyLine);
        let alliance = overview;
        const syncActionSiteMatchType: "FWA" | "BL" | "MM" | null =
          inferredFromPointsType &&
          (inferredFromPointsType.matchType === "FWA" ||
            inferredFromPointsType.matchType === "BL" ||
            inferredFromPointsType.matchType === "MM")
            ? inferredFromPointsType.matchType
            : null;
        const syncActionSiteOutcome = deriveSyncActionSiteOutcome({
          siteMatchType: syncActionSiteMatchType,
          projectedOutcome: derivedOutcome,
        });
        const singleView: MatchView = {
          embed,
          copyText,
          warToken: encodeCurrentWarToken(renderedWar),
          matchTypeAction:
            inferredMatchType &&
            (matchType === "FWA" || matchType === "BL" || matchType === "MM")
              ? { tag, currentType: matchType }
              : null,
          matchTypeCurrent: matchType as "FWA" | "BL" | "MM" | "SKIP",
          inferredMatchType,
          outcomeAction:
            matchType === "FWA" &&
            (effectiveExpectedOutcome === "WIN" ||
              effectiveExpectedOutcome === "LOSE")
              ? { tag, currentOutcome: effectiveExpectedOutcome }
              : null,
          syncAction:
            siteUpdated && hasMismatch
              ? {
                  tag,
                  siteMatchType: syncActionSiteMatchType,
                  siteFwaPoints: primary.balance,
                  siteOpponentFwaPoints: opponent.balance,
                  siteOutcome: syncActionSiteOutcome,
                  siteSyncNumber: siteSyncObserved,
                }
              : null,
          mailAction: {
            tag,
            enabled:
              !mailBlockedReason ||
              canOpenWarMailPreviewForManualFwaOutcome({
                mailBlockedReason,
                inferredMatchType,
                effectiveRevisionFields: {
                  warId:
                    warIdForReuseNumber === null
                      ? null
                      : String(warIdForReuseNumber),
                  opponentTag: opponentTag ? normalizeTag(opponentTag) : null,
                  matchType: renderedMatchTypeForMailGate,
                  expectedOutcome:
                    renderedMatchTypeForMailGate === "FWA"
                      ? (effectiveExpectedOutcome ?? "UNKNOWN")
                      : null,
                },
              }),
            reason: mailBlockedReason,
          },
        };
        alliance = {
          ...alliance,
          singleViews: {
            ...alliance.singleViews,
            [tag]: singleView,
          },
        };
        console.info(
          `[fwa-match-payload] stage=command_build scope=scoped guild=${interaction.guildId ?? "none"} source=single_tag_live tag=#${tag}`,
        );
        const payload = {
          userId: interaction.user.id,
          guildId: interaction.guildId ?? null,
          includePostButton: !isPublic,
          allianceView: {
            embed: alliance.embed,
            copyText: alliance.copyText,
            matchTypeAction: null,
          },
          allianceViewIsScoped: true,
          singleViews: alliance.singleViews,
          currentScope: "single",
          currentTag: tag,
          revisionDraftByTag: {},
        } satisfies FwaMatchCopyPayload;
        if (copyPaste) {
          const response = buildFwaMatchViewRenderPayload({
            payload,
            key,
            view: singleView,
            showMode: "copy",
            includeComponents: false,
          });
          await editReplySafe(
            response.content ?? "",
            response.embeds,
            response.components,
          );
          return;
        }
        fwaMatchCopyPayloads.set(key, payload);
        await editReplySafe(
          "",
          [embed],
          buildFwaMatchCopyComponents(
            payload,
            interaction.user.id,
            key,
            "embed",
          ),
        );
        return;
      } catch (err) {
        console.error(
          `[points] matchup request failed tag=${tag} opponent=${opponentTag} error=${formatError(err)}`,
        );
        if (getHttpStatus(err) === 403) {
          await editReplySafe(
            "points.fwafarm.com blocked this request (HTTP 403). Try again later.",
          );
          return;
        }
        await editReplySafe(
          "Failed to fetch points matchup. Check both tags and try again.",
        );
        return;
      }
    }

    try {
      if (!tag) {
        await editReplySafe("Please provide `tag`.");
        return;
      }
      const war = await getCurrentWarCached(
        cocService,
        tag,
        warLookupCache,
      ).catch(() => null);
      const warState = deriveWarState(war?.state);
      const warRemaining = getWarStateRemaining(war, warState);
      const subscription = interaction.guildId
        ? await prisma.currentWar.findUnique({
            where: {
              clanTag_guildId: {
                guildId: interaction.guildId,
                clanTag: `#${tag}`,
              },
            },
            select: {
              warId: true,
              syncNumber: true,
              startTime: true,
              prepStartTime: true,
              opponentTag: true,
              fwaPoints: true,
              outcome: true,
              matchType: true,
              inferredMatchType: true,
            },
          })
        : null;
      const syncIdentity = resolveCurrentWarSyncIdentity({
        clanTag: tag,
        warState,
        liveWarStartTime: war?.startTime ?? null,
        liveOpponentTag: war?.opponent?.tag ?? null,
        currentWarId: subscription?.warId ?? null,
        currentWarStartTime: subscription?.startTime ?? null,
        currentWarOpponentTag: subscription?.opponentTag ?? null,
      });
      const liveIdentityPatch =
        interaction.guildId && war
          ? resolveActiveWarIdentityPatch({
              guildId: interaction.guildId,
              clanTag: tag,
              liveWar: war,
              currentWar: subscription ?? null,
            })
          : null;
      const preparationStartTimeForSync =
        resolveTrackedActiveWarPreparationStartTime({
          livePreparationStartTime: parseCocApiTime(
            war?.preparationStartTime ?? null,
          ),
          liveIdentityPatch,
          persistedPreparationStartTime: subscription?.prepStartTime ?? null,
          warStartTime: syncIdentity.warStartTime,
        });
      const activeWarCycleContext =
        interaction.guildId && preparationStartTimeForSync
          ? await activeWarSyncResolutionService.loadActiveWarCycleContext({
              guildId: interaction.guildId,
              preparationStartTimes: [preparationStartTimeForSync],
            })
          : null;
      const strictLiveSyncIdentity = buildFwaPointsStrictLiveSyncIdentity({
        warState,
        liveWarStartTime: war?.startTime ?? null,
        liveOpponentTag: war?.opponent?.tag ?? null,
      });
      const strictLiveWarStartTime = strictLiveSyncIdentity.warStartTime;
      const strictLiveOpponentTag = strictLiveSyncIdentity.opponentTag;
      const sameWarSyncRow =
        interaction.guildId &&
        strictLiveSyncIdentity.positivelyResolved &&
        strictLiveWarStartTime !== null &&
        strictLiveOpponentTag !== null
          ? await prisma.clanPointsSync.findFirst({
              where: {
                guildId: interaction.guildId,
                clanTag: `#${tag}`,
                needsValidation: false,
                warStartTime: strictLiveWarStartTime,
                opponentTag: `#${strictLiveOpponentTag}`,
              },
              select: {
                clanTag: true,
                warId: true,
                warStartTime: true,
                syncNum: true,
                lastKnownSyncNumber: true,
                lastKnownMatchType: true,
                opponentTag: true,
                clanPoints: true,
                opponentPoints: true,
                isFwa: true,
                needsValidation: true,
                lastSuccessfulPointsApiFetchAt: true,
                syncFetchedAt: true,
              },
              orderBy: [{ syncFetchedAt: "desc" }, { updatedAt: "desc" }],
            })
          : null;
      const preparedFallbackResolution =
        resolveMatchTypeWithPreparedStoredSync({
          opponentTag: strictLiveOpponentTag ?? "",
          warState,
          currentWarId: subscription?.warId ?? null,
          currentWarStartTime: subscription?.startTime ?? null,
          currentWarOpponentTag: subscription?.opponentTag ?? null,
          activeWarId: syncIdentity.warId,
          activeWarStartTime: syncIdentity.warStartTime,
          activeOpponentTag: syncIdentity.opponentTag ?? strictLiveOpponentTag,
          existingMatchType:
            liveIdentityPatch?.sameWar === false
              ? null
              : (subscription?.matchType as
                  | "FWA"
                  | "BL"
                  | "MM"
                  | "SKIP"
                  | null
                  | undefined),
          existingInferredMatchType:
            liveIdentityPatch?.sameWar === false
              ? true
              : (subscription?.inferredMatchType ?? true),
          storedSyncRow: sameWarSyncRow,
        });
      const effectiveMatchType =
        preparedFallbackResolution.confirmedCurrent?.matchType ??
        preparedFallbackResolution.unconfirmedCurrent?.matchType ??
        preparedFallbackResolution.storedSync?.matchType ??
        null;
      const effectiveInferredMatchType =
        preparedFallbackResolution.confirmedCurrent?.inferred ??
        preparedFallbackResolution.unconfirmedCurrent?.inferred ??
        preparedFallbackResolution.storedSync?.inferred ??
        null;
      const canonicalActiveCycleBeforeInference =
        interaction.guildId &&
        syncIdentity.positivelyResolved &&
        strictLiveSyncIdentity.opponentTag
          ? await activeWarSyncResolutionService.resolveActiveWarSyncFromCanonicalCycle(
              {
                guildId: interaction.guildId,
                identity: syncIdentity,
                preparationStartTime: preparationStartTimeForSync,
                matchType: effectiveMatchType,
                inferredMatchType: effectiveInferredMatchType,
                sameWarPersistedSyncNumber: sameWarSyncRow?.syncNum ?? null,
                activeCycleContext: activeWarCycleContext ?? undefined,
                shareDerivedCandidate: false,
                persistCanonical: false,
              },
            )
          : null;
      const resolvedCurrentSync = resolveFwaPointsCurrentSync({
        identity: syncIdentity,
        sourceSync,
        sameWarPersistedSyncNumber:
          canonicalActiveCycleBeforeInference?.source === "active_war_ambiguous"
            ? null
            : sameWarSyncRow?.syncNum ?? null,
        activeCycleSyncNumber:
          canonicalActiveCycleBeforeInference?.syncNumber ?? null,
        activeCycleConflict:
          canonicalActiveCycleBeforeInference?.source ===
          "active_war_ambiguous",
      });
      const freshnessBaseline = resolveManualMatchupFreshnessSourceSync({
        sourceSync,
        resolvedCurrentSyncNum: resolvedCurrentSync,
      });
      const result = await getClanPointsCached(
        settings,
        cocService,
        tag,
        resolvedCurrentSync,
        warLookupCache,
        {
          fetchReason: "points_command",
        },
      );
      const balance = result.balance;
      if (balance === null || Number.isNaN(balance)) {
        if (result.notFound) {
          await editReplySafe(
            `No points data found for #${tag}. Check the clan tag and try again.`,
          );
          return;
        }

        console.error(
          `[points] could not parse point balance for tag=${tag} url=${result.url}`,
        );
        await editReplySafe(
          "Could not parse point balance from points.fwafarm.com right now. Try again later.",
        );
        return;
      }

      const trackedClan = await prisma.trackedClan.findFirst({
        where: { tag: { equals: `#${tag}`, mode: "insensitive" } },
        select: { name: true },
      });
      const trackedName = sanitizeClanName(trackedClan?.name);
      const scrapedName = sanitizeClanName(result.clanName);
      const apiName =
        trackedName || scrapedName
          ? null
          : await cocService
              .getClanName(tag)
              .then((name) => sanitizeClanName(name))
              .catch(() => null);
      const displayName =
        trackedName ?? scrapedName ?? apiName ?? "Unknown Clan";
      const trueOpponentTag = normalizeTag(String(war?.opponent?.tag ?? ""));
      const siteUpdatedForCurrentWar = trueOpponentTag
        ? isPointsSiteUpdatedForOpponent(
            result,
            trueOpponentTag,
            freshnessBaseline,
          )
        : false;
      const pointsMismatch = siteUpdatedForCurrentWar
        ? buildPointsMismatchWarning(
            displayName,
            subscription?.fwaPoints ?? null,
            balance,
          )
        : null;
      const expectedSync = resolvedCurrentSync;
      const siteSyncObserved = result.winnerBoxSync ?? null;
      const syncMismatch = siteUpdatedForCurrentWar
        ? buildSyncMismatchWarning(expectedSync, siteSyncObserved)
        : null;
      const opponentBalanceForOutcome = trueOpponentTag
        ? deriveOpponentBalanceFromPrimarySnapshot(result, tag, trueOpponentTag)
        : null;
      const siteOutcome =
        siteUpdatedForCurrentWar && trueOpponentTag
          ? deriveProjectedOutcome(
              tag,
              trueOpponentTag,
              balance,
              opponentBalanceForOutcome,
              siteSyncObserved,
            )
          : null;
      const outcomeMismatch =
        siteUpdatedForCurrentWar && subscription?.matchType === "FWA"
          ? buildOutcomeMismatchWarning(
              (subscription?.outcome as "WIN" | "LOSE" | null | undefined) ??
                null,
              siteOutcome,
            )
          : null;
      const mismatchLines = [pointsMismatch, syncMismatch, outcomeMismatch]
        .filter(Boolean)
        .join("\n");
      const syncStatusLine = buildPointsSyncStatusLine(
        siteUpdatedForCurrentWar,
        Boolean(pointsMismatch || syncMismatch || outcomeMismatch),
      );

      await editReplySafe(
        `Clan Name: **${displayName}**\nTag: #${tag}\nPoint Balance: **${formatPoints(
          balance,
        )}**\nWar state: ${formatWarStateLabel(warState)}\nTime remaining: ${warRemaining}\nSync: ${formatFwaPointsSyncDisplay(
          resolvedCurrentSync,
        )}\n${syncStatusLine}${mismatchLines ? `\n${mismatchLines}` : ""}\n${buildOfficialPointsUrl(tag)}`,
      );
    } catch (err) {
      console.error(
        `[points] request failed tag=${tag} error=${formatError(err)}`,
      );
      if (getHttpStatus(err) === 403) {
        await editReplySafe(
          "points.fwafarm.com blocked this request (HTTP 403). Try again later.",
        );
        return;
      }
      await editReplySafe(
        "Failed to fetch points. Check the tag and try again.",
      );
    }
  },
  autocomplete: async (interaction: AutocompleteInteraction) => {
    const focused = interaction.options.getFocused(true);
    const subcommand = interaction.options.getSubcommand(false);
    if (subcommand === "compliance" && focused.name === "war-id") {
      const choices = await getClanScopedWarIdAutocompleteChoices({
        rawClanTag: interaction.options.getString("tag", false),
        focusedText: String(focused.value ?? ""),
        includeOngoing: true,
        guildId: interaction.guildId,
      });
      await interaction.respond(choices);
      return;
    }

    if (subcommand === "base-swap" && focused.name === "clan") {
      const choices = await buildBaseSwapClanAutocompleteChoices({
        query: String(focused.value ?? ""),
      });
      await interaction.respond(choices);
      return;
    }

    if (subcommand === "violations") {
      await autocompleteFwaViolationsCommand(interaction);
      return;
    }

    if (
      focused.name !== "tag" &&
      focused.name !== "clan" &&
      focused.name !== "clan-tag"
    ) {
      await interaction.respond([]);
      return;
    }

    const query = String(focused.value ?? "")
      .trim()
      .toLowerCase();
    const tracked = await prisma.trackedClan.findMany({
      orderBy: { createdAt: "asc" },
      select: { name: true, tag: true },
    });

    const choices = tracked
      .map((c) => {
        const normalized = normalizeTag(c.tag);
        const label = c.name?.trim()
          ? `${c.name.trim()} (#${normalized})`
          : `#${normalized}`;
        return { name: label.slice(0, 100), value: normalized };
      })
      .filter(
        (c) =>
          c.name.toLowerCase().includes(query) ||
          c.value.toLowerCase().includes(query),
      )
      .slice(0, 25);

    await interaction.respond(choices);
  },
};
