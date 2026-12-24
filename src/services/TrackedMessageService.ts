import { recordBaseSwapAcknowledgments } from "./DuskBaseSwapFollowUp";
import { platformGuildAccess } from "./PlatformGuildAccess";
import { readDashboardReminderOptIns } from "./SyncClaimEpochService";
import { Client, EmbedBuilder } from "discord.js";
import { Prisma } from "@prisma/client";
import { normalizeClanTag, normalizeDiscordUserId, normalizePlayerTag } from "./PlayerLinkService";
import { loadFwaBasesCurrentRosterEvidence } from "./fwa/FwaBasesRosterEvidence";
import {
  lookupClanLeadershipForPairs,
  type ClanLeadershipLookupPair,
  type ClanLeadershipLookupResult,
} from "./ClanLeadershipLookupService";
import { resolveFwaMatchStateEmoji } from "./FwaMatchStateEmojiService";
import { prisma } from "../prisma";
import { formatError } from "../helper/formatError";
import { dozzleLog } from "../helper/dozzleLogger";
import { BotLogChannelService } from "./BotLogChannelService";
import { repWorkActivityService } from "./RepWorkActivityService";
import { fwaAccountabilityNotificationService } from "./FwaAccountabilityNotificationService";
import { buildSyncLeaderAccountsButtonComponents } from "./SyncLeaderAccountsViewService";
import { isMirrorPollingMode } from "./PollingModeService";
import { normalizeTag as normalizeSyncTag } from "./war-events/core";

export const TRACKED_MESSAGE_FEATURE_TYPE = {
  FWA_BASE_SWAP: "FWA_BASE_SWAP",
  SYNC_TIME_POST: "SYNC_TIME_POST",
  FWA_MATCH_CHECKLIST: "FWA_MATCH_CHECKLIST",
} as const;

export const TRACKED_MESSAGE_STATUS = {
  ACTIVE: "ACTIVE",
  COMPLETED: "COMPLETED",
  EXPIRED: "EXPIRED",
  REPLACED: "REPLACED",
  DELETED: "DELETED",
} as const;

export type TrackedMessageFeatureType =
  (typeof TRACKED_MESSAGE_FEATURE_TYPE)[keyof typeof TRACKED_MESSAGE_FEATURE_TYPE];
export type TrackedMessageStatus =
  (typeof TRACKED_MESSAGE_STATUS)[keyof typeof TRACKED_MESSAGE_STATUS];

export type FwaBaseSwapTrackedMetadata = {
  clanKind?: "FWA" | "CWL";
  clanName: string;
  createdByUserId: string;
  createdAtIso: string;
  syncMessageId?: string | null;
  /** Derived CurrentWar identity snapshot for safe message scoping; CurrentWar remains authoritative. */
  warId?: string | number | null;
  warStartTimeIso?: string | null;
  opponentTag?: string | null;
  clanRoleId?: string | null;
  pingRoleId?: string | null;
  /** Discord users who were pinged in the immediately preceding clan war and again here. */
  repeatPingUserIds?: string[];
  /** Explicitly distinguishes missing prior-war evidence from a verified no-repeat result. */
  repeatPingHistoryUnavailable?: boolean;
  swapReminder: boolean;
  renderVariant?: "single" | "split_part_1" | "split_part_2";
  phaseTimingLine?: string | null;
  alertEmoji?: string | null;
  fwaAlertEmoji?: string | null;
  layoutBulletEmoji?: string | null;
  entries: Array<{
    position: number;
    playerTag: string;
    playerName: string;
    discordUserId: string | null;
    townhallLevel: number | null;
    section: "war_bases" | "base_errors" | "fwa_bases";
    acknowledged: boolean;
    baseErrorNote?: string | null;
  }>;
  layoutLinks?: Array<{
    townhall: number;
    layoutLink: string;
  }>;
};

export type FwaBaseSwapCurrentWarIdentity = {
  warId?: string | number | null;
  prepStartTime?: Date | null;
  startTime?: Date | null;
  endTime?: Date | null;
  opponentTag?: string | null;
};

export type FwaBaseSwapReminderCandidate = {
  id: string;
  guildId: string;
  channelId: string;
  messageId: string;
  referenceId: string | null;
  clanTag: string | null;
  createdAt: Date;
  expiresAt: Date | null;
  metadata: FwaBaseSwapTrackedMetadata;
};

function buildFwaBaseSwapBattleDayReminderClaimKey(params: {
  guildId: string;
  clanTag: string;
  referenceId: string;
  battleDayIdentity?: string | null;
}): string {
  const battleDayIdentity = String(params.battleDayIdentity ?? "").trim();
  const identitySuffix = battleDayIdentity ? `:${battleDayIdentity}` : "";
  return `fwa-base-swap-battle-day-reminder:${String(params.guildId ?? "").trim()}:${normalizeTagBare(params.clanTag)}:${String(params.referenceId ?? "").trim()}${identitySuffix}`;
}

export type SyncTimeTrackedMetadata = {
  syncTimeIso: string;
  dashboardClaimsOnly?: boolean;
  syncEpochSeconds: number;
  roleId: string;
  clans: Array<{
    code: string;
    clanTag: string;
    clanName: string;
    emojiId: string | null;
    emojiName: string | null;
    emojiInline: string;
  }>;
  reminderSentAt?: string | null;
  statusPostedAt?: string | null;
  fwaClanListEnabled?: boolean;
  fwaReadinessEnabled?: boolean;
  fwaClanListRefreshExpiresAtIso?: string | null;
  fwaClanListLastRefreshedAtIso?: string | null;
  fwaClanListLastSuccessfulRefreshAtIso?: string | null;
  fwaClanListRefreshInProgressAtIso?: string | null;
  fwaClanListRefreshInProgressByUserId?: string | null;
  fwaClanListRefreshLockToken?: string | null;
};

export type SyncReadinessTrackedMetadata = {
  readinessEnabled: true;
  createdAtIso: string;
  refreshExpiresAtIso?: string | null;
  lastRefreshedAtIso?: string | null;
  lastSuccessfulRefreshAtIso?: string | null;
  refreshInProgressAtIso?: string | null;
  refreshInProgressByUserId?: string | null;
  refreshLockToken?: string | null;
};

export type FwaMatchChecklistTrackedRow = {
  clanTag: string;
  compactCopyLine: string;
  badgeEmojiId: string | null;
  badgeEmojiName: string | null;
  badgeEmojiInline: string;
  basesStatus?: "not_checked" | "issues" | "all_good" | "skipped" | "carried_forward" | null;
  matchType?: "FWA" | "BL" | "MM" | "SKIP" | "UNKNOWN" | null;
  /** True when the displayed match state came from unconfirmed/current or persisted inference. */
  matchStateInferred?: boolean;
  outcomeInferred?: boolean;
  /** Typed outcome used by automatic completion decisions; older rows may omit it. */
  outcome?: "WIN" | "LOSE" | "UNKNOWN" | null;
  contextKey?: string | null;
  detailLines?: string[] | null;
  /** Digest of the current-war roster tags this row was rendered against (Bases view, FWA rows only). */
  rosterDigest?: string | null;
  warId?: string | number | null;
  opponentTag?: string | null;
  warStartTimeIso?: string | null;
  /** Canonical tracked FWA base-swap post for this exact clan war. */
  baseSwapJumpUrl?: string | null;
};

export type FwaMatchChecklistTrackedMetadata = {
  kind?: "mail_checklist" | "bases_checklist" | "prep_countdown";
  createdByUserId: string;
  createdAtIso: string;
  scopeKey?: string | null;
  referenceId?: string | null;
  syncNumber?: number | null;
  checkedClanTags?: string[];
  basesReactionBaselines?: FwaMatchChecklistReactionBaseline[];
  rows: FwaMatchChecklistTrackedRow[];
  guildId?: string | null;
  channelId?: string | null;
  messageId?: string | null;
  clanTag?: string | null;
  clanName?: string | null;
  warId?: string | number | null;
  opponentTag?: string | null;
  warStartTimeIso?: string | null;
  /** Durable automatic-refresh cadence state. */
  expectedTrackedClanTags?: string[];
  autoRefreshLastAttemptAtIso?: string | null;
  autoRefreshCompletedAtIso?: string | null;
  autoRefreshStoppedAtIso?: string | null;
  autoRefreshClaimToken?: string | null;
  preparationCountdownAtIso?: string | null;
  preparationCountdownSourceClanTag?: string | null;
};

export type FwaMatchChecklistReactionBaseline = {
  contextKey: string;
  reactionKey: string;
  userCount: number | null;
  status?: "captured" | "pending";
};

type FwaChecklistReactionObservation = {
  cache: FwaMatchChecklistReactionCache;
  fetchAttempted: boolean;
  fetchSucceeded: boolean;
};

export type FwaBaseSwapTrackedMessageSnapshot = {
  id: string;
  guildId: string;
  channelId: string;
  messageId: string;
  referenceId: string | null;
  clanTag: string | null;
  createdAt: Date;
  expiresAt: Date | null;
  status: (typeof TRACKED_MESSAGE_STATUS)[keyof typeof TRACKED_MESSAGE_STATUS];
  metadata: FwaBaseSwapTrackedMetadata;
};

export type FwaBaseSwapIssueSummary = {
  hasIssues: boolean;
  statusText: string;
  detailLines: string[];
};

export type FwaMatchChecklistReactionChange = {
  kind: "add" | "remove";
  reactorUserId?: string | null;
  reaction: {
    emoji: { id: string | null; name: string | null };
    count?: number | null;
  };
};

export type FwaMatchChecklistRefreshOptions = {
  rows?: FwaMatchChecklistTrackedRow[];
  /** Apply a narrow row update to the latest persisted rows while holding the per-message refresh lock. */
  updateRows?: (rows: FwaMatchChecklistTrackedRow[]) => FwaMatchChecklistTrackedRow[] | null;
  /** Reject an obsolete narrow update before reaction observations or completion writes run. */
  validateUpdate?: (tx: Prisma.TransactionClient) => boolean | Promise<boolean>;
  /** Clan scope sharing the base-swap publication lock during a checklist CAS retry. */
  baseSwapScopeClanTag?: string;
  expectedReferenceId?: string | null;
  scopeKey?: string | null;
  expiresAt?: Date | null;
  syncNumber?: number | null;
  expectedTrackedClanTags?: string[];
  automatic?: boolean;
  autoRefreshClaimToken?: string | null;
  autoRefreshCompletedAtIso?: string | null;
  client?: import("discord.js").Client;
  deadlineAtMs?: number;
  savedMatchRevision?: {
    clanTag: string;
    warId: string | number;
    warStartTime: Date;
    opponentTag: string;
    matchType: NonNullable<FwaMatchChecklistTrackedRow["matchType"]>;
    outcome: NonNullable<FwaMatchChecklistTrackedRow["outcome"]>;
    inferredMatchType: boolean;
    syncReferenceId: string;
  };
};

type FwaMatchChecklistDiscordMessage = {
  id: string;
  content?: string | null;
  partial?: boolean;
  fetch?: () => Promise<any>;
  react?: (emoji: string) => Promise<unknown>;
  reactions: {
    cache: {
      size?: number;
      values(): IterableIterator<{
        emoji: { id: string | null; name: string | null };
        count?: number | null;
      }>;
    };
  };
  edit: (payload: {
    content: string;
    allowedMentions?: { parse: [] };
  }) => Promise<unknown>;
};

export type FwaMatchChecklistAutoRefreshClaim = {
  claimed: boolean;
  reason:
    | "claimed"
    | "missing_metadata"
    | "not_due"
    | "completed"
    | "stopped"
    | "expired"
    | "concurrent_update";
  claimToken: string | null;
  metadata: FwaMatchChecklistTrackedMetadata | null;
};

export type FwaMatchChecklistAutoRefreshTarget = {
  guildId: string;
  channelId: string;
  messageId: string;
  referenceId: string;
  expiresAt: Date;
  status: (typeof TRACKED_MESSAGE_STATUS)[keyof typeof TRACKED_MESSAGE_STATUS];
  metadata: unknown;
  syncIdentity: string;
  syncEpochSeconds: number;
};

export type FwaMatchChecklistBasesCompletionMetadata = {
  kind: "bases_completion";
  createdByUserId: string;
  createdAtIso: string;
  checkedByUserId?: string | null;
  checkedAtIso?: string | null;
  syncMessageId?: string | null;
  syncReferenceId?: string | null;
  clanTag: string;
  clanName: string | null;
  checked: boolean;
  warId: string | null;
  opponentTag: string | null;
  warStartTimeIso: string | null;
  /** Normalized player tags of the roster the confirming human actually reviewed; absent on legacy rows. */
  reviewedRosterTags?: string[] | null;
  /** Later genuine reviews that extended the reviewed roster (actor attribution preserved). */
  reviewedRosterUpdates?: Array<{ userId: string | null; atIso: string; addedTags: string[] }> | null;
};

export type FwaMatchChecklistBasesCompletionSnapshot = {
  id: string;
  guildId: string;
  channelId: string;
  messageId: string;
  referenceId: string | null;
  clanTag: string | null;
  createdAt: Date;
  expiresAt: Date | null;
  metadata: FwaMatchChecklistBasesCompletionMetadata;
};

export type FwaMatchChecklistBasesCompletionTransition = {
  persisted: boolean;
  messageId: string;
  transition:
    | "COMMITTED"
    | "ALREADY_COMPLETED"
    | "CLEARED"
    | "ALREADY_CLEARED"
    | "FAILED";
  committedByUserId: string | null;
};

export type FwaBasesChecklistReminderMetadata = {
  kind: "bases_check_reminder";
  createdByUserId: string;
  createdAtIso: string;
  guildId: string;
  clanTag: string;
  clanName: string | null;
  warId: string | null;
  opponentTag: string | null;
  warStartTimeIso: string | null;
  bucketHours: number;
  destinationChannelId: string | null;
  destinationChannelKind: "leader" | "notify" | "log" | null;
  clanRoleId: string | null;
};

export type FwaBasesChecklistReminderSnapshot = {
  id: string;
  guildId: string;
  channelId: string;
  messageId: string;
  clanTag: string | null;
  createdAt: Date;
  expiresAt: Date | null;
  metadata: FwaBasesChecklistReminderMetadata;
};

const FWA_MATCH_CHECKLIST_CHECKED_EMOJI = "✅";
const FWA_MATCH_CHECKLIST_UNCHECKED_EMOJI = "☐";
const FWA_CHECKLIST_SYNC_FALLBACK_LOOKBACK_MS = 30 * 60 * 60 * 1000;
const FWA_CHECKLIST_SYNC_FALLBACK_PREP_LOOKBACK_MS = 6 * 60 * 60 * 1000;
const FWA_CHECKLIST_SYNC_FALLBACK_LOOKAHEAD_MS = 6 * 60 * 60 * 1000;
const FWA_CHECKLIST_SYNC_FALLBACK_LIMIT = 25;
const FWA_CHECKLIST_METADATA_RECONCILIATION_ATTEMPTS = 2;
const FWA_BASE_SWAP_SYNC_REPAIR_WINDOW_MS = 48 * 60 * 60 * 1000;
const CUSTOM_EMOJI_INLINE_PATTERN = /^<(a?):([A-Za-z0-9_]{2,32}):(\d{1,22})>$/;

export type FwaBasesChecklistRepairSummary = {
  guildId: string;
  currentSyncMessageId: string | null;
  currentSyncCreatedAtIso: string | null;
  dryRun: boolean;
  basesCompletionCandidates: number;
  basesCompletionReplaced: number;
  baseSwapCandidates: number;
  baseSwapExpiredCandidates: number;
  baseSwapOlderThanCurrentSyncCandidates: number;
  baseSwapReplaced: number;
};

export type FwaBaseSwapSyncIdentitySource =
  | "active_sync_post"
  | "expired_sync_post_fallback"
  | "none";

export type FwaBaseSwapSyncIdentityResolution = {
  syncMessageId: string | null;
  source: FwaBaseSwapSyncIdentitySource;
};

export type FwaBaseSwapSyncIdentityRepairSummary = {
  guildId: string;
  dryRun: boolean;
  scannedRows: number;
  eligibleRows: number;
  repairedRows: number;
  skippedNoCurrentWar: number;
  skippedNoSyncIdentity: number;
  skippedInvalidMetadata: number;
  skippedOutsideWindow: number;
};

type FwaBaseSwapCurrentWarSnapshot = {
  clanTag: string;
  state: string | null;
  prepStartTime: Date | null;
  startTime: Date | null;
  endTime: Date | null;
  updatedAt: Date | null;
};

const FWA_MATCH_CHECKLIST_BASES_COMPLETION_PREFIX = "fwa_match_checklist_bases_completion|";

/** Purpose: sanitize copy text so inline-code formatting stays intact in compact match rows. */
export function sanitizeFwaMatchCopyText(input: string | null | undefined): string {
  return String(input ?? "").replace(/`/g, "'");
}

/** Purpose: determine whether `/fwa match` should render the checklist column in compact copy output. */
export function resolveFwaMatchChecklistEnabled(params: {
  copyPaste: boolean;
  checklist: boolean | null | undefined;
}): boolean {
  return params.copyPaste ? Boolean(params.checklist) : false;
}

/** Purpose: choose the compact copy label for a tracked clan, preferring the configured short name. */
export function resolveFwaMatchCompactClanLabel(params: {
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
export function buildFwaMatchCompactCopyLine(params: {
  mailStatusEmoji?: string;
  checklist?: boolean;
  checklistChecked?: boolean;
  clanShortName?: string | null | undefined;
  clanName: string | null | undefined;
  opponentName: string | null | undefined;
  opponentTag: string | null | undefined;
  matchType: "FWA" | "BL" | "MM" | "SKIP" | "UNKNOWN" | null | undefined;
  outcome: "WIN" | "LOSE" | "UNKNOWN" | null | undefined;
}): string {
  const mailStatusEmoji = params.mailStatusEmoji ?? "📬";
  const clanName = resolveFwaMatchCompactClanLabel({
    shortName: params.clanShortName,
    clanName: params.clanName,
  });
  const opponentName = sanitizeFwaMatchCopyText(params.opponentName).trim() || "-";
  const opponentTagInput = String(params.opponentTag ?? "").trim();
  const opponentTagRaw = normalizeTagBare(opponentTagInput);
  const opponentTag =
    opponentTagInput === "-"
      ? "-"
      : opponentTagRaw
        ? sanitizeFwaMatchCopyText(`#${opponentTagRaw}`)
        : "—";
  const matchStateEmoji = resolveFwaMatchStateEmoji({
    matchType: params.matchType,
    outcome: params.outcome,
  });
  const checklistColumn = params.checklist
    ? ` | ${params.checklistChecked ? FWA_MATCH_CHECKLIST_CHECKED_EMOJI : FWA_MATCH_CHECKLIST_UNCHECKED_EMOJI}`
    : "";

  if (opponentTagInput === "-") {
    return `${mailStatusEmoji} | ${matchStateEmoji}${checklistColumn} | ${clanName} vs \`${opponentName}\``;
  }

  return `${mailStatusEmoji} | ${matchStateEmoji}${checklistColumn} | ${clanName} vs \`${opponentName}\` (\`${opponentTag}\`)`;
}

export function buildFwaMatchChecklistContent(input: {
  rows: Iterable<FwaMatchChecklistTrackedRow>;
  checkedClanTags: Iterable<string>;
}): string {
  const checkedSet = new Set(
    [...input.checkedClanTags]
      .map((clanTag) => normalizeChecklistClanTag(clanTag))
      .filter((clanTag): clanTag is string => Boolean(clanTag)),
  );
  return [...input.rows]
    .map((row) =>
      insertFwaMatchChecklistColumn(row.compactCopyLine, checkedSet.has(normalizeChecklistClanTag(row.clanTag))),
    )
    .join("\n");
}

/** Purpose: build the full visible checklist message content. */
export function buildFwaMatchChecklistMessageContent(input: {
  rows: Iterable<FwaMatchChecklistTrackedRow>;
  checkedClanTags: Iterable<string>;
  syncNumber?: number | null;
}): string {
  return [
    "# Clan Mail Checklist",
    "",
    "React with your clan's badge to indicate that the in-game mails have been sent.",
    "",
    buildFwaMatchChecklistContent(input),
  ].join("\n");
}

function insertFwaMatchChecklistColumn(line: string, checked: boolean): string {
  const normalized = stripFwaMatchChecklistColumn(String(line ?? "").trim());
  if (!normalized) return normalized;
  const firstSeparator = normalized.indexOf(" | ");
  if (firstSeparator < 0) return normalized;
  const secondSeparator = normalized.indexOf(" | ", firstSeparator + 3);
  if (secondSeparator < 0) return normalized;
  const mark = checked ? FWA_MATCH_CHECKLIST_CHECKED_EMOJI : FWA_MATCH_CHECKLIST_UNCHECKED_EMOJI;
  return `${normalized.slice(0, secondSeparator + 3)}${mark} | ${normalized.slice(secondSeparator + 3)}`;
}

function stripFwaMatchChecklistColumn(line: string): string {
  const normalized = String(line ?? "").trim();
  if (!normalized) return normalized;
  const firstSeparator = normalized.indexOf(" | ");
  if (firstSeparator < 0) return normalized;
  const secondSeparator = normalized.indexOf(" | ", firstSeparator + 3);
  if (secondSeparator < 0) return normalized;
  const thirdSeparator = normalized.indexOf(" | ", secondSeparator + 3);
  if (thirdSeparator < 0) return normalized;
  const checklistValue = normalized.slice(secondSeparator + 3, thirdSeparator).trim();
  if (checklistValue !== FWA_MATCH_CHECKLIST_CHECKED_EMOJI && checklistValue !== FWA_MATCH_CHECKLIST_UNCHECKED_EMOJI) {
    return normalized;
  }
  return `${normalized.slice(0, secondSeparator + 3)}${normalized.slice(thirdSeparator + 3)}`;
}

function activeWhere(featureType?: TrackedMessageFeatureType) {
  return {
    status: TRACKED_MESSAGE_STATUS.ACTIVE,
    ...(featureType ? { featureType: featureType as any } : {}),
  };
}

function activeRootSyncWhere(guildId: string) {
  return {
    guildId: String(guildId ?? "").trim(),
    referenceId: null,
    ...activeWhere(TRACKED_MESSAGE_FEATURE_TYPE.SYNC_TIME_POST),
  };
}

type SyncReactionDb = {
  trackedMessage: {
    findUnique: (args: any) => Promise<any>;
    findFirst: (args: any) => Promise<any>;
    findMany?: (args: any) => Promise<any[]>;
  };
  trackedMessageClaim: {
    findUnique: (args: any) => Promise<any>;
    create: (args: any) => Promise<any>;
    deleteMany: (args: any) => Promise<{ count: number }>;
  };
  syncReactionHistory: {
    create: (args: any) => Promise<any>;
  };
};

type SyncReactionContext = {
  tracked: any;
  root: any;
  metadata: SyncTimeTrackedMetadata;
  syncTime: Date;
  observationPhase: "PRE_SYNC" | "POST_SYNC";
};

/** Purpose: accept only a metadata sync time whose ISO and epoch fields agree exactly. */
function resolveExactSyncTime(metadata: SyncTimeTrackedMetadata, rawMetadata: unknown): Date | null {
  const rawEpochSeconds =
    rawMetadata && typeof rawMetadata === "object"
      ? Number((rawMetadata as { syncEpochSeconds?: unknown }).syncEpochSeconds)
      : Number.NaN;
  if (!Number.isSafeInteger(rawEpochSeconds)) return null;
  const syncTime = new Date(metadata.syncTimeIso);
  if (!Number.isFinite(syncTime.getTime())) return null;
  if (Math.floor(syncTime.getTime() / 1000) !== rawEpochSeconds) return null;
  return syncTime;
}

/** Purpose: resolve one active source/status reaction to its current canonical sync root. */
async function resolveSyncReactionContext(
  db: SyncReactionDb,
  messageId: string,
  observedAt: Date,
): Promise<SyncReactionContext | null> {
  const select = {
    id: true,
    guildId: true,
    channelId: true,
    messageId: true,
    featureType: true,
    status: true,
    referenceId: true,
    expiresAt: true,
    createdAt: true,
    metadata: true,
  };
  const tracked = await db.trackedMessage.findUnique({
    where: { messageId },
    select,
  });
  if (
    !tracked ||
    tracked.featureType !== TRACKED_MESSAGE_FEATURE_TYPE.SYNC_TIME_POST ||
    tracked.status !== TRACKED_MESSAGE_STATUS.ACTIVE
  ) {
    return null;
  }
  if (tracked.expiresAt instanceof Date && tracked.expiresAt.getTime() <= observedAt.getTime()) {
    return null;
  }

  const root = tracked.referenceId
    ? await db.trackedMessage.findUnique({
        where: { messageId: tracked.referenceId },
        select,
      })
    : tracked;
  if (
    !root ||
    root.guildId !== tracked.guildId ||
    root.referenceId !== null ||
    root.featureType !== TRACKED_MESSAGE_FEATURE_TYPE.SYNC_TIME_POST ||
    root.status !== TRACKED_MESSAGE_STATUS.ACTIVE
  ) {
    return null;
  }
  if (root.expiresAt instanceof Date && root.expiresAt.getTime() <= observedAt.getTime()) {
    return null;
  }

  const metadata = parseSyncTimeMetadata(root.metadata);
  if (!metadata || (!tracked.referenceId && metadata.dashboardClaimsOnly)) return null;
  const trackedMetadata = parseSyncTimeMetadata(tracked.metadata);
  if (
    !trackedMetadata ||
    (tracked.referenceId !== null && tracked.referenceId !== root.messageId) ||
    !hasSameSyncTimeMetadataIdentity(metadata, trackedMetadata)
  ) {
    return null;
  }
  const syncTime = resolveExactSyncTime(metadata, root.metadata);
  if (!syncTime) return null;

  const latestRoot = await db.trackedMessage.findFirst({
    where: activeRootSyncWhere(root.guildId),
    orderBy: [{ createdAt: "desc" }, { messageId: "desc" }],
    select: { messageId: true },
  });
  if (!latestRoot || latestRoot.messageId !== root.messageId) return null;

  return {
    tracked,
    root,
    metadata,
    syncTime,
    observationPhase: syncTime.getTime() <= observedAt.getTime() ? "POST_SYNC" : "PRE_SYNC",
  };
}

/** Purpose: classify the current-claim unique race without masking other transaction failures. */
function isUniqueConstraintError(error: unknown): boolean {
  return String((error as { code?: unknown } | null | undefined)?.code ?? "") === "P2002";
}

function normalizeTagBare(tag: string): string {
  return String(tag ?? "")
    .trim()
    .replace(/^#/, "")
    .toUpperCase();
}

/** Purpose: use the same normalized clan/user identity for reminder enrichment as the shared lookup. */
function syncReminderLeadershipPairKey(clanTag: string, discordUserId: string): string {
  return `${normalizeClanTag(clanTag) || normalizeTagBare(clanTag)}:${discordUserId}`;
}

/** Purpose: escape player-controlled names before placing them in a reminder DM. */
function escapeSyncReminderPlayerName(input: string): string {
  const unsafeCharacters = new Set("\\`*_{}[]()#+-.!|>~<@".split(""));
  return [...String(input ?? "")].map((character) =>
    unsafeCharacters.has(character) ? `\\${character}` : character,
  ).join("");
}

function normalizeChecklistClanTag(tag: string): string {
  const normalized = normalizeClanTag(tag);
  return normalized || normalizeTagBare(tag);
}

function fwaBaseSwapPublicationLockKey(guildId: string, clanTag: string): string {
  return `fwa-base-swap:${String(guildId ?? "").trim()}:${normalizeChecklistClanTag(clanTag)}`;
}

type FwaChecklistMetadataCasArgs = {
  where: Prisma.TrackedMessageWhereInput;
  data: Prisma.TrackedMessageUpdateManyMutationInput;
};

/** Validate and persist one checklist CAS while holding the base-swap publication lock. */
export async function persistFwaChecklistMetadataUnderBaseSwapLock(input: {
  database: typeof prisma;
  guildId: string;
  clanTag: string;
  updateArgs: FwaChecklistMetadataCasArgs;
  validateCurrentSource: (tx: Prisma.TransactionClient) => boolean | Promise<boolean>;
}): Promise<{ persisted: { count: number }; sourceChanged: boolean }> {
  return input.database.$transaction(async (tx) => {
    const scopeKey = fwaBaseSwapPublicationLockKey(input.guildId, input.clanTag);
    await tx.$executeRaw`
      SELECT pg_advisory_xact_lock(hashtextextended(${scopeKey}, 0))
    `;
    if (!(await input.validateCurrentSource(tx))) {
      return { persisted: { count: 0 }, sourceChanged: true };
    }
    return {
      persisted: await tx.trackedMessage.updateMany(input.updateArgs),
      sourceChanged: false,
    };
  });
}

function normalizeWarIdText(input: string | number | null | undefined): string | null {
  const raw = String(input ?? "").trim();
  return raw ? raw : null;
}

function normalizeDateTimeIso(input: Date | null | undefined): string | null {
  if (!(input instanceof Date)) return null;
  return Number.isFinite(input.getTime()) ? input.toISOString() : null;
}

/** Purpose: pass only complete war metadata to accountability identity construction; sync is the fallback when enrichment is incomplete. */
function buildAccountabilityWarIdentity(input: {
  warId?: string | number | null;
  warStartTime?: Date | null;
  opponentTag?: string | null;
}): {
  warId: string | number | null;
  warStartTime: Date | null;
  opponentTag: string | null;
} {
  const warId = normalizeWarIdText(input.warId ?? null);
  const warStartTime = input.warStartTime instanceof Date && Number.isFinite(input.warStartTime.getTime())
    ? input.warStartTime
    : null;
  const opponentTag = normalizeClanTag(String(input.opponentTag ?? "")) || null;
  return warId && warStartTime && opponentTag
    ? { warId, warStartTime, opponentTag }
    : { warId: null, warStartTime: null, opponentTag: null };
}

function normalizeDateMs(input: Date | null | undefined): number | null {
  if (!(input instanceof Date)) return null;
  return Number.isFinite(input.getTime()) ? input.getTime() : null;
}

function checklistMetadataValueEqual(left: unknown, right: unknown): boolean {
  return JSON.stringify(left ?? null) === JSON.stringify(right ?? null);
}

const FWA_CHECKLIST_WAR_IDENTITY_ROW_FIELDS = new Set([
  "compactCopyLine",
  "basesStatus",
  "matchType",
  "matchStateInferred",
  "outcomeInferred",
  "outcome",
  "contextKey",
  "detailLines",
  "rosterDigest",
  "warId",
  "opponentTag",
  "warStartTimeIso",
  "baseSwapJumpUrl",
]);

function fwaChecklistRowWarIdentity(row: FwaMatchChecklistTrackedRow): unknown[] {
  return [
    normalizeWarIdText(row.warId ?? null),
    normalizeChecklistClanTag(row.opponentTag ?? "") || null,
    String(row.warStartTimeIso ?? "").trim() || null,
    String(row.contextKey ?? "").trim() || null,
  ];
}

function mergeFwaMatchChecklistRowsAfterConflict(params: {
  baseRows: FwaMatchChecklistTrackedRow[];
  desiredRows: FwaMatchChecklistTrackedRow[];
  latestRows: FwaMatchChecklistTrackedRow[];
}): FwaMatchChecklistTrackedRow[] {
  const baseByTag = new Map(
    params.baseRows.map((row) => [normalizeChecklistClanTag(row.clanTag), row]),
  );
  const latestByTag = new Map(
    params.latestRows.map((row) => [normalizeChecklistClanTag(row.clanTag), row]),
  );
  const mergedTags = new Set<string>();
  const mergedRows: FwaMatchChecklistTrackedRow[] = [];

  for (const desiredRow of params.desiredRows) {
    const tag = normalizeChecklistClanTag(desiredRow.clanTag);
    if (!tag || mergedTags.has(tag)) continue;
    mergedTags.add(tag);
    const baseRow = baseByTag.get(tag);
    const latestRow = latestByTag.get(tag);
    if (!latestRow) {
      // A row removed from the latest snapshot is a newer deletion; do not
      // resurrect it from the stale refresh input.
      if (!baseRow) mergedRows.push({ ...desiredRow });
      continue;
    }
    if (!baseRow) {
      mergedRows.push({ ...latestRow });
      continue;
    }
    const mergedRow: Record<string, unknown> = {};
    const atomicSource = !checklistMetadataValueEqual(
      fwaChecklistRowWarIdentity(latestRow),
      fwaChecklistRowWarIdentity(baseRow),
    )
      ? latestRow
      : !checklistMetadataValueEqual(
            fwaChecklistRowWarIdentity(desiredRow),
            fwaChecklistRowWarIdentity(baseRow),
          )
        ? desiredRow
        : null;
    for (const key of new Set([
      ...Object.keys(baseRow),
      ...Object.keys(desiredRow),
      ...Object.keys(latestRow),
    ])) {
      if (atomicSource && FWA_CHECKLIST_WAR_IDENTITY_ROW_FIELDS.has(key)) {
        mergedRow[key] = (atomicSource as unknown as Record<string, unknown>)[key];
        continue;
      }
      const latestValue = (latestRow as unknown as Record<string, unknown>)[key];
      const baseValue = (baseRow as unknown as Record<string, unknown>)[key];
      const desiredValue = (desiredRow as unknown as Record<string, unknown>)[key];
      mergedRow[key] = checklistMetadataValueEqual(latestValue, baseValue)
        ? desiredValue
        : latestValue;
    }
    mergedRows.push(mergedRow as FwaMatchChecklistTrackedRow);
  }

  for (const latestRow of params.latestRows) {
    const tag = normalizeChecklistClanTag(latestRow.clanTag);
    if (!tag || mergedTags.has(tag)) continue;
    const baseRow = baseByTag.get(tag);
    if (!baseRow || !checklistMetadataValueEqual(latestRow, baseRow)) {
      mergedTags.add(tag);
      mergedRows.push({ ...latestRow });
    }
  }
  return mergedRows;
}

function mergeFwaMatchChecklistMetadataAfterConflict(params: {
  base: FwaMatchChecklistTrackedMetadata;
  desired: FwaMatchChecklistTrackedMetadata;
  latest: FwaMatchChecklistTrackedMetadata;
}): FwaMatchChecklistTrackedMetadata {
  const merged: Record<string, unknown> = { ...params.desired };
  const keys = new Set([
    ...Object.keys(params.base),
    ...Object.keys(params.desired),
    ...Object.keys(params.latest),
  ]);
  for (const key of keys) {
    if (key === "rows") {
      merged.rows = mergeFwaMatchChecklistRowsAfterConflict({
        baseRows: params.base.rows,
        desiredRows: params.desired.rows,
        latestRows: params.latest.rows,
      });
      continue;
    }
    if (key === "checkedClanTags") {
      const normalizeTags = (tags: string[] | undefined): Set<string> =>
        new Set(
          (tags ?? [])
            .map((clanTag) => normalizeChecklistClanTag(clanTag))
            .filter((clanTag): clanTag is string => Boolean(clanTag)),
        );
      const baseTags = normalizeTags(params.base.checkedClanTags);
      const desiredTags = normalizeTags(params.desired.checkedClanTags);
      const latestTags = normalizeTags(params.latest.checkedClanTags);
      const mergedTags = new Set<string>();
      for (const clanTag of new Set([...baseTags, ...desiredTags, ...latestTags])) {
        const desiredChanged = desiredTags.has(clanTag) !== baseTags.has(clanTag);
        const latestChanged = latestTags.has(clanTag) !== baseTags.has(clanTag);
        const checked = latestChanged
          ? latestTags.has(clanTag)
          : desiredChanged
            ? desiredTags.has(clanTag)
            : baseTags.has(clanTag);
        if (checked) mergedTags.add(clanTag);
      }
      merged.checkedClanTags = [...mergedTags];
      continue;
    }
    const baseValue = (params.base as unknown as Record<string, unknown>)[key];
    const latestValue = (params.latest as unknown as Record<string, unknown>)[key];
    if (!checklistMetadataValueEqual(latestValue, baseValue)) {
      merged[key] = latestValue;
    }
  }
  return merged as FwaMatchChecklistTrackedMetadata;
}

function isCurrentWarOwnedUnscopedBaseSwap(input: {
  rowCreatedAt: Date;
  metadata: FwaBaseSwapTrackedMetadata;
  currentWar?: FwaBaseSwapCurrentWarIdentity | null;
  now: Date;
}): { owned: boolean; reason: "current_war_identity" | "legacy_time_window" | "previous_war" | "no_safe_current_war_candidate" } {
  const currentWar = input.currentWar ?? null;
  if (!currentWar) return { owned: false, reason: "no_safe_current_war_candidate" };
  const metadataWarId = normalizeWarIdText(input.metadata.warId ?? null);
  const currentWarId = normalizeWarIdText(currentWar.warId ?? null);
  const metadataStartMs = input.metadata.warStartTimeIso
    ? Date.parse(input.metadata.warStartTimeIso)
    : null;
  const currentStartMs = normalizeDateMs(currentWar.startTime ?? null);
  const metadataOpponent = normalizeChecklistClanTag(input.metadata.opponentTag ?? "");
  const currentOpponent = normalizeChecklistClanTag(currentWar.opponentTag ?? "");
  const hasPersistedIdentity = Boolean(metadataWarId || Number.isFinite(metadataStartMs));

  if (hasPersistedIdentity) {
    if (metadataWarId && (!currentWarId || metadataWarId !== currentWarId)) {
      return { owned: false, reason: "previous_war" };
    }
    if (Number.isFinite(metadataStartMs) && (currentStartMs === null || metadataStartMs !== currentStartMs)) {
      return { owned: false, reason: "previous_war" };
    }
    if (metadataOpponent && (!currentOpponent || metadataOpponent !== currentOpponent)) {
      return { owned: false, reason: "previous_war" };
    }
    return { owned: true, reason: "current_war_identity" };
  }

  const createdAtMs = normalizeDateMs(input.rowCreatedAt);
  const prepStartMs = normalizeDateMs(currentWar.prepStartTime ?? null);
  const endMs = normalizeDateMs(currentWar.endTime ?? null);
  if (createdAtMs === null || prepStartMs === null) {
    return { owned: false, reason: "no_safe_current_war_candidate" };
  }
  if (createdAtMs < prepStartMs || createdAtMs > input.now.getTime() || (endMs !== null && createdAtMs >= endMs)) {
    return { owned: false, reason: "previous_war" };
  }
  return { owned: true, reason: "legacy_time_window" };
}

async function resolveChecklistWarStartTimeFromCurrentWar(input: {
  guildId: string;
  clanTag: string;
  warId?: string | number | null;
  opponentTag?: string | null;
}): Promise<Date | null> {
  const guildId = String(input.guildId ?? "").trim();
  const clanTag = normalizeChecklistClanTag(String(input.clanTag ?? ""));
  if (!guildId || !clanTag) return null;

  const currentWar = await prisma.currentWar.findUnique({
    where: {
      clanTag_guildId: {
        guildId,
        clanTag,
      },
    },
    select: {
      warId: true,
      startTime: true,
      opponentTag: true,
    },
  });
  const startTime = currentWar?.startTime ?? null;
  if (!(startTime instanceof Date) || !Number.isFinite(startTime.getTime())) {
    return null;
  }

  const requestedWarId = normalizeWarIdText(input.warId ?? null);
  const currentWarId = normalizeWarIdText(currentWar?.warId ?? null);
  if (requestedWarId && currentWarId && requestedWarId !== currentWarId) {
    return null;
  }

  const requestedOpponentTag =
    normalizeChecklistClanTag(String(input.opponentTag ?? "")) || null;
  const currentOpponentTag = normalizeChecklistClanTag(String(currentWar?.opponentTag ?? "")) || null;
  if (requestedOpponentTag && currentOpponentTag && requestedOpponentTag !== currentOpponentTag) {
    return null;
  }

  return startTime;
}

function resolveSyncTrackedMetadataTimeMs(metadata: SyncTimeTrackedMetadata): number | null {
  const syncEpochSeconds = Number(metadata.syncEpochSeconds);
  if (Number.isFinite(syncEpochSeconds) && syncEpochSeconds > 0) {
    return Math.trunc(syncEpochSeconds) * 1000;
  }
  const parsed = Date.parse(metadata.syncTimeIso);
  return Number.isFinite(parsed) ? parsed : null;
}

export function normalizeTrackedMessageId(input: string | null | undefined): string | null {
  const trimmed = String(input ?? "").trim();
  return trimmed || null;
}

export function resolveTrackedMessageSyncIdentity(input: {
  messageId?: string | null;
  referenceId?: string | null;
} | null | undefined): string | null {
  return (
    normalizeTrackedMessageId(input?.messageId ?? null) ??
    normalizeTrackedMessageId(input?.referenceId ?? null)
  );
}

export type FwaMatchChecklistKind = "mail_checklist" | "bases_checklist" | "prep_countdown";
export type FwaMatchChecklistViewType = "Mail" | "Bases";

export function normalizeFwaMatchChecklistKind(
  value: unknown,
): FwaMatchChecklistKind | null {
  const normalized = String(value ?? "").trim().toLowerCase();
  if (normalized === "mail" || normalized === "mail_checklist") {
    return "mail_checklist";
  }
  if (normalized === "bases" || normalized === "bases_checklist") {
    return "bases_checklist";
  }
  if (normalized === "prep_countdown" || normalized === "preparation_countdown") {
    return "prep_countdown";
  }
  return null;
}

export function resolveFwaMatchChecklistKindFromViewType(
  viewType: FwaMatchChecklistViewType | string | null | undefined,
): FwaMatchChecklistKind {
  return normalizeFwaMatchChecklistKind(viewType) ?? "mail_checklist";
}

export function buildFwaMatchChecklistPublicationClaimKey(params: {
  guildId: string;
  syncMessageId: string;
  viewType: FwaMatchChecklistViewType | string | null | undefined;
}): string | null {
  const guildId = String(params.guildId ?? "").trim();
  const syncMessageId = normalizeTrackedMessageId(params.syncMessageId ?? null);
  if (!guildId || !syncMessageId) return null;
  const kind = resolveFwaMatchChecklistKindFromViewType(params.viewType);
  return [
    "fwa_match_checklist_publication",
    `guild=${guildId}`,
    `sync=${syncMessageId}`,
    `feature=${TRACKED_MESSAGE_FEATURE_TYPE.FWA_MATCH_CHECKLIST}`,
    `kind=${kind}`,
  ].join("|");
}

function buildFwaMatchChecklistBasesCompletionKey(params: {
  guildId: string;
  clanTag: string;
  warId?: string | number | null;
  opponentTag?: string | null;
  warStartTime?: Date | null;
  syncMessageId?: string | null;
  syncReferenceId?: string | null;
}): string | null {
  const guildId = String(params.guildId ?? "").trim();
  const clanTag = normalizeChecklistClanTag(String(params.clanTag ?? ""));
  const warId = normalizeWarIdText(params.warId ?? null);
  const opponentTag = normalizeChecklistClanTag(String(params.opponentTag ?? ""));
  const warStartTimeIso = normalizeDateTimeIso(params.warStartTime ?? null);
  const syncIdentity = resolveTrackedMessageSyncIdentity({
    messageId: params.syncMessageId ?? null,
    referenceId: params.syncReferenceId ?? null,
  });
  if (!guildId || !clanTag) return null;
  if (!warId && !opponentTag && !warStartTimeIso && !syncIdentity) return null;
  const hasCompleteWarIdentity = Boolean(warId && opponentTag && warStartTimeIso);
  const parts = [
    "fwa_match_checklist_bases_completion",
    `guild=${guildId}`,
    `clan=${clanTag}`,
    `war=${warId || "none"}`,
    `opponent=${opponentTag || "none"}`,
    `start=${warStartTimeIso || "none"}`,
  ];
  // Once all war identity components are authoritative, the war is the durable
  // completion scope.  In particular, a later reaction may not have the sync
  // message id that the command path observed.
  if (syncIdentity && !hasCompleteWarIdentity) {
    parts.push(`sync=${syncIdentity}`);
  }
  return parts.join("|");
}

function hasCompleteFwaBasesWarIdentity(params: {
  warId?: string | number | null;
  warStartTime?: Date | null;
  opponentTag?: string | null;
}): boolean {
  return Boolean(
    normalizeWarIdText(params.warId ?? null) &&
      normalizeDateTimeIso(params.warStartTime ?? null) &&
      normalizeChecklistClanTag(String(params.opponentTag ?? "")),
  );
}

function matchesCompleteFwaBasesWarIdentity(input: {
  metadata: FwaMatchChecklistBasesCompletionMetadata;
  clanTag: string;
  warId?: string | number | null;
  warStartTime?: Date | null;
  opponentTag?: string | null;
  syncIdentity?: string | null;
}): boolean {
  if (!hasCompleteFwaBasesWarIdentity(input)) return false;
  const rowSyncIdentity = resolveTrackedMessageSyncIdentity({
    messageId: input.metadata.syncMessageId,
    referenceId: input.metadata.syncReferenceId,
  });
  if (input.syncIdentity && rowSyncIdentity && input.syncIdentity !== rowSyncIdentity) {
    return false;
  }
  return (
    normalizeChecklistClanTag(input.metadata.clanTag) ===
      normalizeChecklistClanTag(input.clanTag) &&
    normalizeWarIdText(input.metadata.warId) === normalizeWarIdText(input.warId ?? null) &&
    normalizeDateTimeIso(input.warStartTime) === input.metadata.warStartTimeIso &&
    normalizeChecklistClanTag(input.metadata.opponentTag ?? "") ===
      normalizeChecklistClanTag(String(input.opponentTag ?? ""))
  );
}

function isLegacyUnscopedBasesCompletionTrackedMessage(row: {
  messageId: string;
  referenceId: string | null;
  metadata: unknown;
}): boolean {
  if (!String(row.messageId ?? "").trim().startsWith(FWA_MATCH_CHECKLIST_BASES_COMPLETION_PREFIX)) {
    return false;
  }
  if (normalizeTrackedMessageId(row.referenceId ?? null)) return false;
  const metadata = parseFwaMatchChecklistBasesCompletionMetadata(row.metadata);
  if (!metadata) return true;
  return !metadata.syncMessageId && !metadata.syncReferenceId;
}

export function buildFwaBasesChecklistReminderMessageId(params: {
  guildId: string;
  clanTag: string;
  warId?: string | number | null;
  opponentTag?: string | null;
  warStartTime?: Date | null;
  bucketHours: number;
}): string | null {
  const guildId = String(params.guildId ?? "").trim();
  const clanTag = normalizeChecklistClanTag(String(params.clanTag ?? ""));
  const warId = normalizeWarIdText(params.warId ?? null);
  const opponentTag = normalizeChecklistClanTag(String(params.opponentTag ?? ""));
  const warStartTimeIso = normalizeDateTimeIso(params.warStartTime ?? null);
  const bucketHours = Math.trunc(Number(params.bucketHours));
  if (!guildId || !clanTag || !warStartTimeIso || !Number.isFinite(bucketHours) || bucketHours <= 0) {
    return null;
  }
  return [
    "fwa_match_checklist_bases_reminder",
    `guild=${guildId}`,
    `clan=${clanTag}`,
    `war=${warId || "none"}`,
    `opponent=${opponentTag || "none"}`,
    `start=${warStartTimeIso}`,
    `bucket=${bucketHours}`,
  ].join("|");
}

function resolveExtendedChecklistExpiresAt(
  currentExpiresAt: Date | null | undefined,
  refreshedExpiresAt: Date | null | undefined,
): Date | null {
  const currentTime =
    currentExpiresAt instanceof Date && Number.isFinite(currentExpiresAt.getTime())
      ? currentExpiresAt.getTime()
      : null;
  const refreshedTime =
    refreshedExpiresAt instanceof Date && Number.isFinite(refreshedExpiresAt.getTime())
      ? refreshedExpiresAt.getTime()
      : null;
  if (refreshedTime === null) return currentTime !== null ? currentExpiresAt ?? null : null;
  if (currentTime === null) return refreshedExpiresAt ?? null;
  return refreshedTime > currentTime ? refreshedExpiresAt ?? null : currentExpiresAt ?? null;
}

export function buildFwaBaseSwapIssueSummary(
  metadata: FwaBaseSwapTrackedMetadata,
  matchType?: string | null,
): FwaBaseSwapIssueSummary {
  const normalizedMatchType = String(matchType ?? "").trim().toUpperCase();
  const includeFwaBasesAsIssues = normalizedMatchType === "BL";
  const activeIssueEntries = metadata.entries.filter(
    (entry) =>
      !entry.acknowledged &&
      (entry.section === "war_bases" ||
        entry.section === "base_errors" ||
        (includeFwaBasesAsIssues && entry.section === "fwa_bases")),
  );
  if (activeIssueEntries.length === 0) {
    return {
      hasIssues: false,
      statusText: "❌ Bases not checked",
      detailLines: [],
    };
  }

  const detailLines: string[] = [];
  const sections: Array<{
    section: "war_bases" | "base_errors" | "fwa_bases";
    label: string;
  }> = [
    { section: "war_bases", label: "War bases" },
    { section: "base_errors", label: "Base errors" },
  ];
  if (includeFwaBasesAsIssues) {
    sections.push({ section: "fwa_bases", label: "Fwa bases" });
  }
  for (const { section, label } of sections) {
    const sectionEntries = activeIssueEntries
      .filter((entry) => entry.section === section)
      .sort((a, b) => a.position - b.position);
    if (sectionEntries.length === 0) continue;
    detailLines.push(`  ${label}:`);
    for (const entry of sectionEntries) {
      detailLines.push(`    - #${entry.position} ${entry.playerName}`);
    }
  }

  return {
    hasIssues: true,
    statusText: "⚠️ Bases checked - issues found",
    detailLines,
  };
}

/** Purpose: build a stable identity fragment for a checklist row when a live match/sync context exists. */
export function buildFwaMatchChecklistRowContextKey(params: {
  clanTag: string;
  warId: string | number | null | undefined;
  opponentTag: string | null | undefined;
}): string | null {
  const clanTag = normalizeChecklistClanTag(params.clanTag);
  const warIdText =
    typeof params.warId === "number"
      ? Number.isFinite(params.warId)
        ? String(Math.trunc(params.warId))
        : ""
      : String(params.warId ?? "").trim();
  const normalizedWarId =
    warIdText &&
    Number.isFinite(Number(warIdText)) &&
    Math.trunc(Number(warIdText)) > 0
      ? String(Math.trunc(Number(warIdText)))
      : "";
  const opponentTag = normalizeChecklistClanTag(String(params.opponentTag ?? ""));
  if (!clanTag || !normalizedWarId || !opponentTag) return null;
  return `clan=${clanTag}|war=${normalizedWarId}|opponent=${opponentTag}`;
}

/** Purpose: build the stable persistence scope for one checklist render. */
export function buildFwaMatchChecklistScopeKey(params: {
  guildId: string;
  clanTag: string | null;
  rows: Iterable<FwaMatchChecklistTrackedRow>;
}): string {
  const guildId = String(params.guildId ?? "").trim() || "unknown";
  const clanTag = normalizeChecklistClanTag(String(params.clanTag ?? ""));
  const rowTokens = [...params.rows]
    .map((row) =>
      String(row.contextKey ?? row.compactCopyLine ?? row.clanTag ?? "")
        .trim()
        .toLowerCase(),
    )
    .filter((token) => Boolean(token))
    .sort();
  return [
    "fwa_match_checklist",
    `guild=${guildId}`,
    `clan=${clanTag || "all"}`,
    `rows=${rowTokens.join("|") || "none"}`,
  ].join("|");
}

/** Purpose: read the most recent checklist state for a matching guild/clan/scope combination. */
export async function findLatestFwaMatchChecklistCheckedClanTags(params: {
  guildId: string;
  clanTag: string | null;
  scopeKey: string | null;
  syncMessageId?: string | null;
  syncReferenceId?: string | null;
}): Promise<string[]> {
  const scopeKey = String(params.scopeKey ?? "").trim();
  if (!scopeKey) return [];
  const clanTag = normalizeChecklistClanTag(String(params.clanTag ?? ""));
  const syncIdentity = resolveTrackedMessageSyncIdentity({
    messageId: params.syncMessageId ?? null,
    referenceId: params.syncReferenceId ?? null,
  });
  const rows = await prisma.trackedMessage.findMany({
    where: {
      guildId: String(params.guildId ?? "").trim(),
      featureType: TRACKED_MESSAGE_FEATURE_TYPE.FWA_MATCH_CHECKLIST as any,
      status: {
        in: [
          TRACKED_MESSAGE_STATUS.ACTIVE,
          TRACKED_MESSAGE_STATUS.REPLACED,
        ],
      },
      ...(clanTag
        ? {
            OR: [{ clanTag }, { clanTag: `#${clanTag}` }],
          }
        : {}),
    },
    orderBy: [{ createdAt: "desc" }],
    select: { metadata: true, referenceId: true },
  });
  let syncScopedFallback: string[] | null = null;
  for (const row of rows) {
    const metadata = parseFwaMatchChecklistMetadata(row.metadata);
    if (!metadata || resolveFwaMatchChecklistViewType(row.metadata) !== "Mail") continue;
    const rowSyncIdentity = normalizeTrackedMessageId(row.referenceId ?? null);
    if (
      metadata.scopeKey === scopeKey &&
      (!syncIdentity || rowSyncIdentity === syncIdentity)
    ) {
      return metadata.checkedClanTags ?? [];
    }
    if (
      syncScopedFallback === null &&
      syncIdentity &&
      rowSyncIdentity === syncIdentity
    ) {
      syncScopedFallback = metadata.checkedClanTags ?? [];
    }
  }
  return syncScopedFallback ?? [];
}

export function parseFwaMatchChecklistBadgeInline(input: string | null | undefined): {
  badgeEmojiId: string | null;
  badgeEmojiName: string | null;
  badgeEmojiInline: string;
} {
  const trimmed = String(input ?? "").trim();
  if (!trimmed) {
    return {
      badgeEmojiId: null,
      badgeEmojiName: null,
      badgeEmojiInline: "",
    };
  }
  const custom = trimmed.match(CUSTOM_EMOJI_INLINE_PATTERN);
  if (custom) {
    return {
      badgeEmojiId: custom[3],
      badgeEmojiName: custom[2],
      badgeEmojiInline: `<${custom[1] ? "a" : ""}:${custom[2]}:${custom[3]}>`,
    };
  }
  return {
    badgeEmojiId: null,
    badgeEmojiName: trimmed,
    badgeEmojiInline: trimmed,
  };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function parseDiscordMessageSnowflake(value: unknown): bigint | null {
  const messageId = String(value ?? "").trim();
  return /^\d+$/.test(messageId) ? BigInt(messageId) : null;
}

function isPrimaryFwaBaseSwapMessage(metadata: unknown): boolean {
  return !isObject(metadata) || String(metadata.renderVariant ?? "").trim() !== "split_part_2";
}

function resolveSyncClanCode(input: { code?: unknown; clanTag: string; clanName: string }): string {
  const explicitCode = String(input.code ?? "").replace(/\s+/g, " ").trim();
  if (explicitCode) return explicitCode.toUpperCase();

  const source = String(input.clanName ?? "").replace(/\s+/g, " ").trim() || input.clanTag.replace(/^#/, "");
  const lettersAndNumbers = source
    .normalize("NFKC")
    .replace(/["'`]/g, "")
    .replace(/[^A-Za-z0-9 ]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "");
  const base = lettersAndNumbers.length > 0 ? lettersAndNumbers : source.replace(/\s+/g, "");
  const tagBase = input.clanTag.replace(/^#/, "").toUpperCase();
  return (base + tagBase).slice(0, 3).toUpperCase();
}

/** Purpose: return the canonical participant identity represented by sync metadata. */
function normalizeSyncMetadataClanTag(value: unknown): string | null {
  const normalized = normalizeSyncTag(String(value ?? ""));
  return normalized || null;
}

export function parseFwaBaseSwapMetadata(value: unknown): FwaBaseSwapTrackedMetadata | null {
  if (!isObject(value) || !Array.isArray(value.entries)) return null;
  const clanKindRaw = String(value.clanKind ?? "").trim().toUpperCase();
  const clanKind =
    clanKindRaw === "CWL"
      ? "CWL"
      : "FWA";
  const clanName = String(value.clanName ?? "").trim();
  const createdByUserId = String(value.createdByUserId ?? "").trim();
  const createdAtIso = String(value.createdAtIso ?? "").trim();
  if (!clanName || !createdByUserId || !createdAtIso) return null;
  const swapReminder =
    value.swapReminder === true ||
    String(value.swapReminder ?? "").trim().toLowerCase() === "true";
  const syncMessageId = normalizeTrackedMessageId(value.syncMessageId as string | null | undefined);
  const warId = normalizeWarIdText(value.warId as string | number | null | undefined);
  const warStartTimeIsoRaw = String(value.warStartTimeIso ?? "").trim();
  const warStartTimeIso = warStartTimeIsoRaw && Number.isFinite(Date.parse(warStartTimeIsoRaw))
    ? new Date(warStartTimeIsoRaw).toISOString()
    : null;
  const opponentTag = normalizeChecklistClanTag(String(value.opponentTag ?? "")) || null;
  const clanRoleId = String(value.clanRoleId ?? "").trim() || null;
  const pingRoleId = String(value.pingRoleId ?? "").trim() || null;
  const repeatPingUserIds = Array.isArray(value.repeatPingUserIds)
    ? [...new Set(value.repeatPingUserIds.map((id: unknown) => String(id ?? "").trim()).filter((id: string) => /^\d+$/.test(id)))]
    : undefined;
  const entries = value.entries
    .map((entry) => {
      if (!isObject(entry)) return null;
      const position = Number(entry.position);
      const playerTag = String(entry.playerTag ?? "").trim();
      const playerName = String(entry.playerName ?? "").trim();
      const discordUserIdRaw = String(entry.discordUserId ?? "").trim();
      const townhallLevel = Number(entry.townhallLevel);
      const section =
        entry.section === "base_errors"
          ? "base_errors"
          : entry.section === "fwa_bases"
            ? "fwa_bases"
            : "war_bases";
      return {
        position: Number.isFinite(position) ? Math.trunc(position) : 0,
        playerTag,
        playerName,
        discordUserId: discordUserIdRaw || null,
        townhallLevel:
          Number.isFinite(townhallLevel) && Math.trunc(townhallLevel) > 0
            ? Math.trunc(townhallLevel)
            : null,
        section,
        acknowledged: Boolean(entry.acknowledged),
        baseErrorNote:
          String(entry.baseErrorNote ?? "").trim() || null,
      };
    })
    .filter((entry) =>
      Boolean(entry && entry.position > 0 && entry.playerTag && entry.playerName),
    ) as FwaBaseSwapTrackedMetadata["entries"];
  if (entries.length === 0) return null;
  const layoutLinks = Array.isArray(value.layoutLinks)
    ? value.layoutLinks
        .map((layoutLink) => {
          if (!isObject(layoutLink)) return null;
          const townhall = Number(layoutLink.townhall);
          const resolvedLink = String(layoutLink.layoutLink ?? "").trim();
          if (!Number.isFinite(townhall) || Math.trunc(townhall) <= 0 || !resolvedLink) return null;
          return {
            townhall: Math.trunc(townhall),
            layoutLink: resolvedLink,
          };
        })
        .filter(
          (layoutLink): layoutLink is NonNullable<FwaBaseSwapTrackedMetadata["layoutLinks"]>[number] =>
            Boolean(layoutLink)
        )
    : undefined;
  const phaseTimingLineRaw = String(value.phaseTimingLine ?? "").trim();
  const alertEmojiRaw = String(value.alertEmoji ?? "").trim();
  const fwaAlertEmojiRaw = String(value.fwaAlertEmoji ?? "").trim();
  const layoutBulletEmojiRaw = String(value.layoutBulletEmoji ?? "").trim();
  const rawRenderVariant = String(value.renderVariant ?? "").trim();
  const renderVariant: FwaBaseSwapTrackedMetadata["renderVariant"] =
    rawRenderVariant === "split_part_1" || rawRenderVariant === "split_part_2"
      ? rawRenderVariant
      : "single";
  return {
    clanKind,
    clanName,
    createdByUserId,
    createdAtIso,
    syncMessageId,
    ...(Object.prototype.hasOwnProperty.call(value, "warId") ? { warId } : {}),
    ...(Object.prototype.hasOwnProperty.call(value, "warStartTimeIso") ? { warStartTimeIso } : {}),
    ...(Object.prototype.hasOwnProperty.call(value, "opponentTag") ? { opponentTag } : {}),
    clanRoleId,
    pingRoleId,
    ...(repeatPingUserIds ? { repeatPingUserIds } : {}),
    ...(Object.prototype.hasOwnProperty.call(value, "repeatPingHistoryUnavailable")
      ? { repeatPingHistoryUnavailable: value.repeatPingHistoryUnavailable === true }
      : {}),
    renderVariant,
    phaseTimingLine: phaseTimingLineRaw || null,
    alertEmoji: alertEmojiRaw || null,
    fwaAlertEmoji: fwaAlertEmojiRaw || null,
    layoutBulletEmoji: layoutBulletEmojiRaw || null,
    swapReminder,
    entries,
    layoutLinks,
  };
}

export function shouldSendFwaBaseSwapBattleDayReminder(
  metadata: FwaBaseSwapTrackedMetadata | null | undefined,
): boolean {
  if (!metadata) return false;
  if (metadata.swapReminder !== true) return false;
  return metadata.entries.some((entry) => entry.section === "fwa_bases");
}

export type SyncTimeMetadataParseOptions = {
  fallbackEmojiInline?: string;
};

/** Purpose: parse persisted sync metadata without reducing a malformed participant snapshot. */
export function parseSyncTimeMetadata(
  value: unknown,
  options: SyncTimeMetadataParseOptions = {},
): SyncTimeTrackedMetadata | null {
  if (!isObject(value) || !Array.isArray(value.clans)) return null;
  const syncTimeIso = String(value.syncTimeIso ?? "").trim();
  const syncEpochSeconds = Number(value.syncEpochSeconds);
  const roleId = String(value.roleId ?? "").trim();
  if (!syncTimeIso || !Number.isSafeInteger(syncEpochSeconds) || !roleId) return null;
  const fallbackEmojiInline = String(options.fallbackEmojiInline ?? "").trim();
  const clans = value.clans.map((clan) => {
      if (!isObject(clan)) return null;
      const clanCode = resolveSyncClanCode({
        code: clan.code,
        clanTag: String(clan.clanTag ?? "").trim(),
        clanName: String(clan.clanName ?? "").trim(),
      });
      const clanTag = String(clan.clanTag ?? "").trim();
      const clanName = String(clan.clanName ?? "").trim();
      const emojiInline = String(clan.emojiInline ?? "").trim() || fallbackEmojiInline;
      const emojiIdRaw = String(clan.emojiId ?? "").trim();
      const emojiNameRaw = String(clan.emojiName ?? "").trim();
      if (!normalizeSyncMetadataClanTag(clanTag) || !clanName || !emojiInline) return null;
      return {
        code: clanCode,
        clanTag,
        clanName,
        emojiId: emojiIdRaw || null,
        emojiName: emojiNameRaw || null,
        emojiInline,
      };
    });
  if (clans.length === 0 || clans.some((clan) => !clan)) return null;
  const normalizedParticipantTags = clans.map((clan) => normalizeSyncMetadataClanTag(clan!.clanTag));
  if (
    normalizedParticipantTags.some((clanTag) => !clanTag) ||
    new Set(normalizedParticipantTags).size !== normalizedParticipantTags.length
  ) return null;
  const validClans = clans as SyncTimeTrackedMetadata["clans"];
  const reminderSentAt = typeof value.reminderSentAt === "string" ? value.reminderSentAt : null;
  const statusPostedAt = typeof value.statusPostedAt === "string" ? value.statusPostedAt : null;
  const fwaClanListEnabled = value.fwaClanListEnabled === true;
  const fwaReadinessEnabled = value.fwaReadinessEnabled === true;
  const fwaClanListRefreshExpiresAtIso =
    typeof value.fwaClanListRefreshExpiresAtIso === "string"
      ? value.fwaClanListRefreshExpiresAtIso
      : null;
  const fwaClanListLastRefreshedAtIso =
    typeof value.fwaClanListLastRefreshedAtIso === "string"
      ? value.fwaClanListLastRefreshedAtIso
      : null;
  const fwaClanListLastSuccessfulRefreshAtIso =
    typeof value.fwaClanListLastSuccessfulRefreshAtIso === "string"
      ? value.fwaClanListLastSuccessfulRefreshAtIso
      : null;
  const fwaClanListRefreshInProgressAtIso =
    typeof value.fwaClanListRefreshInProgressAtIso === "string"
      ? value.fwaClanListRefreshInProgressAtIso
      : null;
  const fwaClanListRefreshInProgressByUserId =
    typeof value.fwaClanListRefreshInProgressByUserId === "string"
      ? value.fwaClanListRefreshInProgressByUserId
      : null;
  const fwaClanListRefreshLockToken =
    typeof value.fwaClanListRefreshLockToken === "string"
      ? value.fwaClanListRefreshLockToken
      : null;
  return {
    syncTimeIso,
    syncEpochSeconds,
    roleId,
    clans: validClans,
    ...(value.dashboardClaimsOnly === true ? { dashboardClaimsOnly: true } : {}),
    ...(reminderSentAt ? { reminderSentAt } : {}),
    ...(statusPostedAt ? { statusPostedAt } : {}),
    ...(fwaClanListEnabled ? { fwaClanListEnabled } : {}),
    ...(fwaReadinessEnabled ? { fwaReadinessEnabled } : {}),
    ...(fwaClanListRefreshExpiresAtIso ? { fwaClanListRefreshExpiresAtIso } : {}),
    ...(fwaClanListLastRefreshedAtIso ? { fwaClanListLastRefreshedAtIso } : {}),
    ...(fwaClanListLastSuccessfulRefreshAtIso
      ? { fwaClanListLastSuccessfulRefreshAtIso }
      : {}),
    ...(fwaClanListRefreshInProgressAtIso
      ? { fwaClanListRefreshInProgressAtIso }
      : {}),
    ...(fwaClanListRefreshInProgressByUserId
      ? { fwaClanListRefreshInProgressByUserId }
      : {}),
    ...(fwaClanListRefreshLockToken ? { fwaClanListRefreshLockToken } : {}),
  };
}

/** Purpose: compare the immutable sync identity shared by a root and one child post. */
export function hasSameSyncTimeMetadataIdentity(
  left: SyncTimeTrackedMetadata,
  right: SyncTimeTrackedMetadata,
): boolean {
  if (
    left.syncEpochSeconds !== right.syncEpochSeconds ||
    new Date(left.syncTimeIso).getTime() !== new Date(right.syncTimeIso).getTime() ||
    left.roleId !== right.roleId
  ) return false;
  const leftTags = new Set(left.clans.map((clan) => normalizeSyncMetadataClanTag(clan.clanTag)));
  const rightTags = new Set(right.clans.map((clan) => normalizeSyncMetadataClanTag(clan.clanTag)));
  if (leftTags.size !== left.clans.length || rightTags.size !== right.clans.length) return false;
  if (leftTags.size !== rightTags.size) return false;
  return [...leftTags].every((clanTag) => clanTag && rightTags.has(clanTag));
}

/** Purpose: expose the canonical participant snapshot for aggregate claim readers. */
export function getSyncTimeParticipantTags(metadata: SyncTimeTrackedMetadata): Set<string> {
  return new Set(
    metadata.clans
      .map((clan) => normalizeSyncMetadataClanTag(clan.clanTag))
      .filter((clanTag): clanTag is string => Boolean(clanTag)),
  );
}

function canonicalizeSyncMetadata(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((entry) => canonicalizeSyncMetadata(entry));
  if (!isObject(value)) return value;
  return Object.fromEntries(
    Object.entries(value)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, entry]) => [key, canonicalizeSyncMetadata(entry)]),
  );
}

/** Purpose: compare the complete persisted sync snapshot, including participant presentation. */
export function hasSameSyncTimeMetadataSnapshot(left: unknown, right: unknown): boolean {
  return JSON.stringify(canonicalizeSyncMetadata(left)) === JSON.stringify(canonicalizeSyncMetadata(right));
}

function hasSameNullableDate(left: unknown, right: unknown): boolean {
  if (left === null || right === null) return left === right;
  return left instanceof Date && right instanceof Date && left.getTime() === right.getTime();
}

export type ValidatedSyncClaimAggregation = {
  root: {
    id: string;
    guildId: string;
    channelId: string;
    messageId: string;
    referenceId: null;
    featureType: string;
    status: string;
    expiresAt: Date | null;
    metadata: SyncTimeTrackedMetadata;
  };
  metadata: SyncTimeTrackedMetadata;
  syncTime: Date;
  participatingClanTags: Set<string>;
  claimedClanTags: Set<string>;
  invalidChildIdentityCount: number;
  eligibleRows: Array<{
    id: string;
    guildId: string;
    channelId: string;
    messageId: string;
    referenceId: string | null;
    featureType: string;
    status: string;
    expiresAt: Date | null;
    metadata: unknown;
    claims: Array<{ clanTag: string }>;
  }>;
};

/** Purpose: load one current, canonical root/status claim view for every sync consumer. */
export async function loadValidatedSyncClaimAggregation(
  db: Pick<SyncReactionDb, "trackedMessage">,
  messageId: string,
  now: Date = new Date(),
  options: {
    trackedOverride?: any;
    requireLatestRoot?: boolean;
    checkExpiration?: boolean;
    checkSyncTime?: boolean;
  } = {},
): Promise<ValidatedSyncClaimAggregation | null> {
  if (!(now instanceof Date) || !Number.isFinite(now.getTime())) return null;
  const select = {
    id: true,
    guildId: true,
    channelId: true,
    messageId: true,
    referenceId: true,
    featureType: true,
    status: true,
    expiresAt: true,
    metadata: true,
  };
  const tracked = options.trackedOverride ?? await db.trackedMessage.findUnique({
    where: { messageId },
    select,
  });
  if (
    !tracked ||
    tracked.featureType !== TRACKED_MESSAGE_FEATURE_TYPE.SYNC_TIME_POST ||
    tracked.status !== TRACKED_MESSAGE_STATUS.ACTIVE
  ) return null;
  if (
    options.checkExpiration !== false &&
    tracked.expiresAt instanceof Date &&
    tracked.expiresAt.getTime() <= now.getTime()
  ) return null;

  const root = tracked.referenceId
    ? await db.trackedMessage.findUnique({
        where: { messageId: tracked.referenceId },
        select,
      })
    : tracked;
  if (
    !root ||
    root.guildId !== tracked.guildId ||
    root.referenceId !== null ||
    root.featureType !== TRACKED_MESSAGE_FEATURE_TYPE.SYNC_TIME_POST ||
    root.status !== TRACKED_MESSAGE_STATUS.ACTIVE
  ) return null;
  if (
    options.checkExpiration !== false &&
    root.expiresAt instanceof Date &&
    root.expiresAt.getTime() <= now.getTime()
  ) return null;

  const metadata = parseSyncTimeMetadata(root.metadata);
  const trackedMetadata = parseSyncTimeMetadata(tracked.metadata);
  if (
    !metadata ||
    !trackedMetadata ||
    (tracked.referenceId !== null && tracked.referenceId !== root.messageId) ||
    !hasSameSyncTimeMetadataIdentity(metadata, trackedMetadata)
  ) return null;
  const syncTime = resolveExactSyncTime(metadata, root.metadata);
  if (!syncTime || (options.checkSyncTime !== false && syncTime.getTime() > now.getTime())) return null;

  if (options.requireLatestRoot !== false) {
    const latestRoot = await db.trackedMessage.findFirst({
      where: activeRootSyncWhere(root.guildId),
      orderBy: [{ createdAt: "desc" }, { messageId: "desc" }],
      select: { messageId: true },
    });
    if (!latestRoot || latestRoot.messageId !== root.messageId) return null;
  }
  if (!db.trackedMessage.findMany) return null;

  const rows = await db.trackedMessage.findMany({
    where: {
      OR: [
        { id: root.id },
        {
          guildId: root.guildId,
          referenceId: root.messageId,
          featureType: TRACKED_MESSAGE_FEATURE_TYPE.SYNC_TIME_POST,
          status: TRACKED_MESSAGE_STATUS.ACTIVE,
          OR: [
            { expiresAt: null },
            { expiresAt: { gt: now } },
          ],
        },
      ],
    },
    select: {
      id: true,
      guildId: true,
      channelId: true,
      messageId: true,
      referenceId: true,
      featureType: true,
      status: true,
      expiresAt: true,
      metadata: true,
      claims: { select: { clanTag: true } },
    },
  });

  const rootRow = rows.find((row) => String(row.id) === String(root.id));
  if (
    !rootRow ||
    String(rootRow.id) !== String(root.id) ||
    rootRow.guildId !== root.guildId ||
    rootRow.channelId !== root.channelId ||
    rootRow.messageId !== root.messageId ||
    rootRow.referenceId !== null ||
    rootRow.featureType !== TRACKED_MESSAGE_FEATURE_TYPE.SYNC_TIME_POST ||
    rootRow.status !== TRACKED_MESSAGE_STATUS.ACTIVE ||
    !hasSameNullableDate(rootRow.expiresAt, root.expiresAt) ||
    (options.checkExpiration !== false &&
      rootRow.expiresAt instanceof Date &&
      rootRow.expiresAt.getTime() <= now.getTime()) ||
    !hasSameSyncTimeMetadataSnapshot(rootRow.metadata, root.metadata) ||
    !Array.isArray(rootRow.claims)
  ) return null;
  const rootRowMetadata = parseSyncTimeMetadata(rootRow.metadata);
  if (
    !rootRowMetadata ||
    !hasSameSyncTimeMetadataIdentity(metadata, rootRowMetadata) ||
    !resolveExactSyncTime(rootRowMetadata, rootRow.metadata)
  ) return null;

  const participatingClanTags = getSyncTimeParticipantTags(metadata);
  if (participatingClanTags.size === 0) return null;
  const claimedClanTags = new Set<string>();
  const eligibleRows: ValidatedSyncClaimAggregation["eligibleRows"] = [];
  let invalidChildIdentityCount = 0;
  for (const row of rows) {
    const isRoot = String(row.id) === String(root.id);
    if (!isRoot) {
      const validLifecycle =
        row.guildId === root.guildId &&
        row.messageId !== root.messageId &&
        row.referenceId === root.messageId &&
        row.featureType === TRACKED_MESSAGE_FEATURE_TYPE.SYNC_TIME_POST &&
        row.status === TRACKED_MESSAGE_STATUS.ACTIVE &&
        (options.checkExpiration === false ||
          !(row.expiresAt instanceof Date && row.expiresAt.getTime() <= now.getTime()));
      if (!validLifecycle) continue;
      const rowMetadata = parseSyncTimeMetadata(row.metadata);
      if (!rowMetadata || !hasSameSyncTimeMetadataIdentity(metadata, rowMetadata)) {
        invalidChildIdentityCount += 1;
        continue;
      }
    }

    const eligibleRow = {
      ...row,
      id: String(row.id),
      guildId: String(row.guildId ?? "").trim(),
      channelId: String(row.channelId ?? "").trim(),
      messageId: String(row.messageId ?? "").trim(),
      referenceId: row.referenceId ?? null,
      featureType: String(row.featureType ?? ""),
      status: String(row.status ?? ""),
      expiresAt: row.expiresAt instanceof Date ? row.expiresAt : null,
      claims: Array.isArray(row.claims) ? row.claims : [],
    };
    eligibleRows.push(eligibleRow);
    if (!isRoot) {
      // Root claims are reminder opt-ins. Only claims owned by an eligible
      // status child are spin confirmations and may affect completion.
      for (const claim of eligibleRow.claims) {
        const clanTag = normalizeSyncMetadataClanTag(String(claim.clanTag ?? ""));
        if (clanTag && participatingClanTags.has(clanTag)) claimedClanTags.add(clanTag);
      }
    }
  }

  return {
    root: {
      id: String(root.id),
      guildId: String(root.guildId ?? "").trim(),
      channelId: String(root.channelId ?? "").trim(),
      messageId: String(root.messageId ?? "").trim(),
      referenceId: null,
      featureType: String(root.featureType ?? ""),
      status: String(root.status ?? ""),
      expiresAt: root.expiresAt instanceof Date ? root.expiresAt : null,
      metadata,
    },
    metadata,
    syncTime,
    participatingClanTags,
    claimedClanTags,
    invalidChildIdentityCount,
    eligibleRows,
  };
}

function parseFwaMatchChecklistRow(value: unknown): FwaMatchChecklistTrackedRow | null {
  if (!isObject(value)) return null;
  const clanTag = String(value.clanTag ?? "").trim();
  const compactCopyLine = String(value.compactCopyLine ?? "").trim();
  const badgeEmojiInline = String(value.badgeEmojiInline ?? "").trim();
  if (!clanTag || !compactCopyLine) return null;
  const badgeEmojiId = String(value.badgeEmojiId ?? "").trim();
  const badgeEmojiName = String(value.badgeEmojiName ?? "").trim();
  const basesStatusRaw = String(value.basesStatus ?? "").trim().toLowerCase();
  const basesStatus =
    basesStatusRaw === "not_checked" ||
    basesStatusRaw === "issues" ||
    basesStatusRaw === "all_good" ||
    basesStatusRaw === "carried_forward" ||
    basesStatusRaw === "skipped"
      ? basesStatusRaw
      : null;
  const matchTypeRaw = String(value.matchType ?? "").trim().toUpperCase();
  const matchType =
    matchTypeRaw === "FWA" ||
    matchTypeRaw === "BL" ||
    matchTypeRaw === "MM" ||
    matchTypeRaw === "SKIP" ||
    matchTypeRaw === "UNKNOWN"
      ? matchTypeRaw
      : null;
  const detailLines = Array.isArray(value.detailLines)
    ? value.detailLines
        .map((line) => String(line ?? "").trimEnd())
        .filter((line) => Boolean(line.trim()))
    : null;
  return {
    clanTag,
    compactCopyLine,
    badgeEmojiId: badgeEmojiId || null,
    badgeEmojiName: badgeEmojiName || null,
    badgeEmojiInline: badgeEmojiInline || "",
    basesStatus,
    matchType,
    matchStateInferred: value.matchStateInferred === true,
    ...(value.outcomeInferred === true ? { outcomeInferred: true } : {}),
    outcome:
      String(value.outcome ?? "").trim().toUpperCase() === "WIN" ||
      String(value.outcome ?? "").trim().toUpperCase() === "LOSE" ||
      String(value.outcome ?? "").trim().toUpperCase() === "UNKNOWN"
        ? (String(value.outcome).trim().toUpperCase() as "WIN" | "LOSE" | "UNKNOWN")
        : null,
    contextKey: String(value.contextKey ?? "").trim() || null,
    detailLines: detailLines && detailLines.length > 0 ? detailLines : null,
    rosterDigest: String(value.rosterDigest ?? "").trim() || null,
    warId: normalizeWarIdText(value.warId as string | number | null | undefined),
    opponentTag: String(value.opponentTag ?? "").trim() || null,
    warStartTimeIso: String(value.warStartTimeIso ?? "").trim() || null,
  };
}

function parseFwaMatchChecklistBasesCompletionMetadata(
  value: unknown,
): FwaMatchChecklistBasesCompletionMetadata | null {
  if (!isObject(value)) return null;
  if (String(value.kind ?? "").trim() !== "bases_completion") return null;
  const createdByUserId = String(value.createdByUserId ?? "").trim();
  const createdAtIso = String(value.createdAtIso ?? "").trim();
  const checkedByUserId = String(value.checkedByUserId ?? "").trim() || null;
  const checkedAtIso = String(value.checkedAtIso ?? "").trim() || null;
  const clanTag = normalizeChecklistClanTag(String(value.clanTag ?? ""));
  const clanName = String(value.clanName ?? "").trim() || null;
  const warId = normalizeWarIdText(value.warId as string | number | null | undefined);
  const opponentTag = normalizeChecklistClanTag(String(value.opponentTag ?? ""));
  const warStartTimeIso = String(value.warStartTimeIso ?? "").trim() || null;
  const syncMessageId = normalizeTrackedMessageId(value.syncMessageId as string | null | undefined);
  const syncReferenceId = normalizeTrackedMessageId(
    value.syncReferenceId as string | null | undefined,
  );
  if (!createdByUserId || !createdAtIso || !clanTag) return null;
  return {
    kind: "bases_completion",
    createdByUserId,
    createdAtIso,
    checkedByUserId,
    checkedAtIso,
    syncMessageId,
    syncReferenceId,
    clanTag,
    clanName,
    checked:
      value.checked === true ||
      String(value.checked ?? "").trim().toLowerCase() === "true",
    warId,
    opponentTag: opponentTag || null,
    warStartTimeIso,
    reviewedRosterTags: parseReviewedRosterTags(value.reviewedRosterTags),
    reviewedRosterUpdates: parseReviewedRosterUpdates(value.reviewedRosterUpdates),
  };
}

function parseReviewedRosterTags(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const tags = [...new Set(value.map((tag) => normalizePlayerTag(String(tag ?? ""))).filter(Boolean))].sort();
  return tags.length > 0 ? tags : null;
}

function parseReviewedRosterUpdates(
  value: unknown,
): Array<{ userId: string | null; atIso: string; addedTags: string[] }> | null {
  if (!Array.isArray(value)) return null;
  const updates = value
    .filter(isObject)
    .map((entry) => ({
      userId: String(entry.userId ?? "").trim() || null,
      atIso: String(entry.atIso ?? "").trim(),
      addedTags: parseReviewedRosterTags(entry.addedTags) ?? [],
    }))
    .filter((entry) => entry.atIso && entry.addedTags.length > 0);
  return updates.length > 0 ? updates : null;
}

/** Purpose: accept a Bases completion only when its persisted identity proves the requested current scope. */
function matchesFwaMatchChecklistBasesCompletionIdentity(input: {
  metadata: FwaMatchChecklistBasesCompletionMetadata;
  rowReferenceId?: string | null;
  guildId: string;
  clanTag: string;
  warId?: string | number | null;
  warStartTime?: Date | null;
  opponentTag?: string | null;
  syncMessageId?: string | null;
  syncReferenceId?: string | null;
}): boolean {
  const expectedGuildId = String(input.guildId ?? "").trim();
  const expectedClanTag = normalizeChecklistClanTag(String(input.clanTag ?? ""));
  const metadataClanTag = normalizeChecklistClanTag(input.metadata.clanTag);
  if (!expectedGuildId || !expectedClanTag || metadataClanTag !== expectedClanTag) {
    return false;
  }

  const expectedSyncIdentities = [
    normalizeTrackedMessageId(input.syncMessageId ?? null),
    normalizeTrackedMessageId(input.syncReferenceId ?? null),
  ].filter((value): value is string => Boolean(value));
  const rowSyncIdentities = [
    normalizeTrackedMessageId(input.metadata.syncMessageId ?? null),
    normalizeTrackedMessageId(input.rowReferenceId ?? null),
    normalizeTrackedMessageId(input.metadata.syncReferenceId ?? null),
  ].filter((value): value is string => Boolean(value));
  const expectedSyncIdentity = expectedSyncIdentities[0] ?? null;
  const rowSyncIdentity = rowSyncIdentities[0] ?? null;
  if (new Set(expectedSyncIdentities).size > 1 || new Set(rowSyncIdentities).size > 1) {
    return false;
  }
  if (expectedSyncIdentity) {
    if (rowSyncIdentity !== expectedSyncIdentity) return false;
  } else if (rowSyncIdentity) {
    return false;
  }

  const expectedWarId = normalizeWarIdText(input.warId ?? null);
  const actualWarId = normalizeWarIdText(input.metadata.warId ?? null);
  const expectedOpponentTag = normalizeChecklistClanTag(String(input.opponentTag ?? "")) || null;
  const actualOpponentTag = normalizeChecklistClanTag(String(input.metadata.opponentTag ?? "")) || null;
  const expectedWarStartTimeIso = normalizeDateTimeIso(input.warStartTime ?? null);
  const actualWarStartTimeIso = String(input.metadata.warStartTimeIso ?? "").trim() || null;

  if (expectedWarId && actualWarId && expectedWarId !== actualWarId) return false;
  if (expectedOpponentTag && actualOpponentTag && expectedOpponentTag !== actualOpponentTag) {
    return false;
  }
  if (
    expectedWarStartTimeIso &&
    actualWarStartTimeIso &&
    expectedWarStartTimeIso !== actualWarStartTimeIso
  ) {
    return false;
  }

  // A canonical sync identity is sufficient even when the completion predates a known war identity.
  if (expectedSyncIdentity) return true;

  // Without a sync identity, every supplied war identity component must be present and match.
  if (expectedWarId && actualWarId !== expectedWarId) return false;
  if (expectedOpponentTag && actualOpponentTag !== expectedOpponentTag) return false;
  if (expectedWarStartTimeIso && actualWarStartTimeIso !== expectedWarStartTimeIso) {
    return false;
  }

  // Require a matching war ID or start time as positive war evidence.
  return Boolean(
    (expectedWarId && actualWarId === expectedWarId) ||
      (expectedWarStartTimeIso && actualWarStartTimeIso === expectedWarStartTimeIso),
  );
}

export function parseFwaMatchChecklistMetadata(
  value: unknown,
): FwaMatchChecklistTrackedMetadata | null {
  if (!isObject(value) || !Array.isArray(value.rows)) return null;
  const createdByUserId = String(value.createdByUserId ?? "").trim();
  const createdAtIso = String(value.createdAtIso ?? "").trim();
  if (!createdByUserId || !createdAtIso) return null;
  const scopeKey = String(value.scopeKey ?? "").trim();
  const checkedClanTags = Array.isArray(value.checkedClanTags)
    ? [
        ...new Set(
          value.checkedClanTags
            .map((clanTag) => normalizeChecklistClanTag(String(clanTag ?? "")))
            .filter((clanTag): clanTag is string => Boolean(clanTag)),
        ),
      ]
    : [];
  const basesReactionBaselines = Array.isArray(value.basesReactionBaselines)
    ? [...new Map(
        value.basesReactionBaselines
          .map((baseline) => parseFwaMatchChecklistReactionBaseline(baseline))
          .filter((baseline): baseline is FwaMatchChecklistReactionBaseline => Boolean(baseline))
          .map((baseline) => [buildFwaMatchChecklistReactionBaselineKey(baseline), baseline]),
      ).values()]
    : [];
  const rows = value.rows
    .map((row) => parseFwaMatchChecklistRow(row))
    .filter(
      (row): row is FwaMatchChecklistTrackedRow =>
        Boolean(row && row.clanTag),
    );
  const kind = normalizeFwaMatchChecklistKind(value.kind);
  if (rows.length === 0 && kind !== "prep_countdown") return null;
  return {
    kind: kind ?? undefined,
    createdByUserId,
    createdAtIso,
    scopeKey: scopeKey || null,
    referenceId: String(value.referenceId ?? "").trim() || null,
    syncNumber:
      Number.isSafeInteger(value.syncNumber) && Number(value.syncNumber) > 0
        ? Number(value.syncNumber)
        : null,
    checkedClanTags,
    basesReactionBaselines,
    expectedTrackedClanTags: Array.isArray(value.expectedTrackedClanTags)
      ? [
          ...new Set(
            value.expectedTrackedClanTags
              .map((clanTag) => normalizeChecklistClanTag(String(clanTag ?? "")))
              .filter((clanTag): clanTag is string => Boolean(clanTag)),
          ),
        ]
      : undefined,
    autoRefreshLastAttemptAtIso: String(value.autoRefreshLastAttemptAtIso ?? "").trim() || null,
    autoRefreshCompletedAtIso: String(value.autoRefreshCompletedAtIso ?? "").trim() || null,
    autoRefreshStoppedAtIso: String(value.autoRefreshStoppedAtIso ?? "").trim() || null,
    autoRefreshClaimToken: String(value.autoRefreshClaimToken ?? "").trim() || null,
    preparationCountdownAtIso: String(value.preparationCountdownAtIso ?? "").trim() || null,
    preparationCountdownSourceClanTag: normalizeChecklistClanTag(String(value.preparationCountdownSourceClanTag ?? "")) || null,
    rows,
  };
}

/**
 * Purpose: identify rows that later evidence may still change: inferred values, or a war that
 * started before this sync and is therefore the previous sync's war.
 */
function isProvisionalFwaMatchChecklistRow(
  row: FwaMatchChecklistTrackedRow,
  syncEpochMs: number | null | undefined,
): boolean {
  if (row.matchStateInferred === true || row.outcomeInferred === true) return true;
  const warStartTimeMs = row.warStartTimeIso ? Date.parse(row.warStartTimeIso) : NaN;
  return Boolean(syncEpochMs) && Number.isFinite(warStartTimeMs) && warStartTimeMs <= syncEpochMs!;
}

/** Purpose: decide automatic-refresh completion from typed row state, never rendered Discord text. */
export function assessFwaMatchChecklistCompletion(params: {
  rows: FwaMatchChecklistTrackedRow[];
  expectedTrackedClanTags?: string[] | null;
  viewType?: "Mail" | "Bases";
  syncEpochMs?: number | null;
}): { complete: boolean; unresolvedCount: number; reason: string } {
  const expected = [
    ...new Set(
      (params.expectedTrackedClanTags ?? [])
        .map((clanTag) => normalizeChecklistClanTag(clanTag))
        .filter((clanTag): clanTag is string => Boolean(clanTag)),
    ),
  ];
  if (expected.length === 0) {
    return { complete: false, unresolvedCount: 1, reason: "missing_expected_roster" };
  }

  const rowsByTag = new Map<string, FwaMatchChecklistTrackedRow>();
  for (const row of params.rows) {
    const clanTag = normalizeChecklistClanTag(row.clanTag);
    if (clanTag && !rowsByTag.has(clanTag)) rowsByTag.set(clanTag, row);
  }
  let unresolvedCount = 0;
  for (const clanTag of expected) {
    const row = rowsByTag.get(clanTag);
    if (!row) {
      unresolvedCount += 1;
      continue;
    }
    const opponentTag = normalizeChecklistClanTag(row.opponentTag ?? "");
    const hasActualOpponent = Boolean(
      opponentTag &&
        !["-", "?", "UNKNOWN", "NONE", "NULL", "N/A", "NA"].includes(opponentTag),
    );
    const warId = normalizeWarIdText(row.warId ?? null);
    const warStartTimeMs = row.warStartTimeIso ? Date.parse(row.warStartTimeIso) : NaN;
    const hasValidWarIdentity = Boolean(warId || Number.isFinite(warStartTimeMs));
    const matchType = String(row.matchType ?? "").trim().toUpperCase();
    const resolvedMatchType = matchType === "FWA" || matchType === "BL" || matchType === "MM";
    const outcome = String(row.outcome ?? "").trim().toUpperCase();
    const resolvedOutcome = outcome === "WIN" || outcome === "LOSE";
    const resolved =
      !isProvisionalFwaMatchChecklistRow(row, params.syncEpochMs) &&
      hasActualOpponent &&
      hasValidWarIdentity &&
      resolvedMatchType &&
      (matchType === "BL" || matchType === "MM" || resolvedOutcome) &&
      (params.viewType !== "Bases" ||
        matchType !== "FWA" ||
        row.basesStatus === "skipped" ||
        row.basesStatus === "all_good" ||
        Boolean(row.rosterDigest));
    if (!resolved) unresolvedCount += 1;
  }
  const rowCoverageMatches =
    rowsByTag.size === expected.length && expected.every((clanTag) => rowsByTag.has(clanTag));
  if (!rowCoverageMatches) {
    unresolvedCount += Math.max(0, rowsByTag.size - expected.length);
  }
  return {
    complete: rowCoverageMatches && unresolvedCount === 0,
    unresolvedCount,
    reason: rowCoverageMatches ? "typed_rows_unresolved" : "incomplete_row_coverage",
  };
}

/** Purpose: compare render-relevant typed checklist state while ignoring reaction acknowledgments. */
export function areFwaMatchChecklistRowsEqual(
  currentRows: FwaMatchChecklistTrackedRow[],
  nextRows: FwaMatchChecklistTrackedRow[],
): boolean {
  if (currentRows.length !== nextRows.length) return false;
  const normalize = (row: FwaMatchChecklistTrackedRow) => ({
    clanTag: normalizeChecklistClanTag(row.clanTag),
    compactCopyLine: row.compactCopyLine,
    badgeEmojiId: row.badgeEmojiId ?? null,
    badgeEmojiName: row.badgeEmojiName ?? null,
    badgeEmojiInline: row.badgeEmojiInline ?? "",
    basesStatus: row.basesStatus ?? null,
    matchType: row.matchType ?? null,
    matchStateInferred: row.matchStateInferred === true,
    outcomeInferred: row.outcomeInferred === true,
    outcome: row.outcome ?? null,
    contextKey: row.contextKey ?? null,
    detailLines: row.detailLines ?? null,
    rosterDigest: row.rosterDigest ?? null,
    warId: normalizeWarIdText(row.warId ?? null),
    opponentTag: normalizeChecklistClanTag(row.opponentTag ?? "") || null,
    warStartTimeIso: row.warStartTimeIso ?? null,
  });
  return currentRows.every((row, index) =>
    JSON.stringify(normalize(row)) === JSON.stringify(normalize(nextRows[index])),
  );
}

type FwaMatchChecklistReactionCacheEntry = {
  emoji: { id: string | null; name: string | null };
  me?: boolean | null;
  count?: number | null;
};

type FwaMatchChecklistReactionCache = {
  size?: number;
  values(): IterableIterator<FwaMatchChecklistReactionCacheEntry>;
};

function parseFwaMatchChecklistReactionBaseline(
  value: unknown,
): FwaMatchChecklistReactionBaseline | null {
  if (!isObject(value)) return null;
  const contextKey = String(value.contextKey ?? "").trim();
  const reactionKey = String(value.reactionKey ?? "").trim();
  const status = normalizeFwaMatchChecklistReactionBaselineStatus(value.status);
  if (!contextKey || !reactionKey) return null;
  if (status === "pending") {
    return {
      contextKey,
      reactionKey,
      userCount: null,
      status,
    };
  }
  const userCount = Math.max(0, Math.trunc(Number(value.userCount ?? 0)));
  return {
    contextKey,
    reactionKey,
    userCount,
  };
}

function normalizeFwaMatchChecklistReactionBaselineStatus(
  value: unknown,
): "captured" | "pending" | null {
  const status = String(value ?? "").trim();
  if (status === "captured" || status === "pending") return status;
  return null;
}

function buildFwaMatchChecklistReactionKey(input: {
  emojiId: string | null;
  emojiName: string | null;
}): string | null {
  const emojiId = String(input.emojiId ?? "").trim();
  if (emojiId) return `custom:${emojiId}`;
  const emojiName = normalizeChecklistEmojiName(input.emojiName);
  if (!emojiName) return null;
  return `unicode:${emojiName}`;
}

function buildFwaMatchChecklistReactionBaselineKey(
  baseline: Pick<FwaMatchChecklistReactionBaseline, "contextKey" | "reactionKey">,
): string {
  return `${baseline.contextKey}::${baseline.reactionKey}`;
}

function getFwaMatchChecklistReactionUserCount(
  reaction: Pick<FwaMatchChecklistReactionCacheEntry, "count" | "me">,
): number {
  return Math.max(0, Math.trunc(Number(reaction.count ?? 0)) - (reaction.me === true ? 1 : 0));
}

function findFwaMatchChecklistReactionEntry(
  cache: FwaMatchChecklistReactionCache,
  row: Pick<FwaMatchChecklistTrackedRow, "badgeEmojiId" | "badgeEmojiName">,
): FwaMatchChecklistReactionCacheEntry | undefined {
  return [...cache.values()].find((candidate) =>
    emojiMatches(candidate, {
      emojiId: row.badgeEmojiId,
      emojiName: row.badgeEmojiName,
    }),
  );
}

function findFwaMatchChecklistReactionBaseline(
  baselines: Iterable<FwaMatchChecklistReactionBaseline>,
  row: Pick<FwaMatchChecklistTrackedRow, "contextKey" | "badgeEmojiId" | "badgeEmojiName">,
): FwaMatchChecklistReactionBaseline | null {
  const contextKey = String(row.contextKey ?? "").trim();
  if (!contextKey) return null;
  const reactionKey = buildFwaMatchChecklistReactionKey({
    emojiId: row.badgeEmojiId,
    emojiName: row.badgeEmojiName,
  });
  if (!reactionKey) return null;
  const baselineKey = buildFwaMatchChecklistReactionBaselineKey({
    contextKey,
    reactionKey,
  });
  return [...baselines].find(
    (baseline) => buildFwaMatchChecklistReactionBaselineKey(baseline) === baselineKey,
  ) ?? null;
}

function buildFwaMatchChecklistReactionBaselinesByKey(
  baselines: Iterable<FwaMatchChecklistReactionBaseline>,
): Map<string, FwaMatchChecklistReactionBaseline> {
  return new Map(
    [...baselines].map((baseline) => [buildFwaMatchChecklistReactionBaselineKey(baseline), baseline]),
  );
}

function isFwaMatchChecklistReactionBaselinePending(
  baseline: Pick<FwaMatchChecklistReactionBaseline, "status"> | null | undefined,
): boolean {
  return baseline?.status === "pending";
}

function isFwaMatchChecklistReactionObservationAuthoritative(params: {
  reaction?: Pick<FwaMatchChecklistReactionCacheEntry, "me"> | null;
  observation: Pick<FwaChecklistReactionObservation, "fetchSucceeded">;
}): boolean {
  if (params.reaction) {
    return params.reaction.me !== undefined;
  }
  return params.observation.fetchSucceeded === true;
}

function collectFwaMatchChecklistReactionBaselines(params: {
  rows: FwaMatchChecklistTrackedRow[];
  previousRowsByTag: Map<string, FwaMatchChecklistTrackedRow>;
  reactionCache: FwaMatchChecklistReactionCache;
  observation?: Pick<FwaChecklistReactionObservation, "fetchSucceeded">;
  existingBaselines?: Iterable<FwaMatchChecklistReactionBaseline>;
}): FwaMatchChecklistReactionBaseline[] {
  const existingByKey = buildFwaMatchChecklistReactionBaselinesByKey(
    params.existingBaselines ?? [],
  );
  const nextByKey = new Map<string, FwaMatchChecklistReactionBaseline>();
  for (const row of params.rows) {
    if (!shouldApplyFwaMatchChecklistBadgeReaction(row, "Bases")) continue;
    const contextKey = String(row.contextKey ?? "").trim();
    if (!contextKey) continue;
    const reactionKey = buildFwaMatchChecklistReactionKey({
      emojiId: row.badgeEmojiId,
      emojiName: row.badgeEmojiName,
    });
    if (!reactionKey) continue;
    const baselineKey = buildFwaMatchChecklistReactionBaselineKey({
      contextKey,
      reactionKey,
    });
    const previousRow = params.previousRowsByTag.get(normalizeChecklistClanTag(row.clanTag)) ?? null;
    const previousContextKey = String(previousRow?.contextKey ?? "").trim();
    const previousReactionKey = previousRow
      ? buildFwaMatchChecklistReactionKey({
          emojiId: previousRow.badgeEmojiId,
          emojiName: previousRow.badgeEmojiName,
        })
      : null;
    const shouldCapture =
      (previousRow?.basesStatus === "skipped" && row.basesStatus !== "skipped") ||
      (previousContextKey !== "" && previousContextKey !== contextKey && row.basesStatus !== "skipped") ||
      (previousReactionKey !== null && previousReactionKey !== reactionKey && row.basesStatus !== "skipped");
    const existing = existingByKey.get(baselineKey) ?? null;
    const reaction = findFwaMatchChecklistReactionEntry(params.reactionCache, row);
    if (isFwaMatchChecklistReactionBaselinePending(existing)) {
      if (params.observation?.fetchSucceeded === true) {
        if (reaction && reaction.me !== undefined) {
          nextByKey.set(baselineKey, {
            contextKey,
            reactionKey,
            userCount: getFwaMatchChecklistReactionUserCount(reaction),
          });
          continue;
        }
        if (!reaction) {
          nextByKey.set(baselineKey, {
            contextKey,
            reactionKey,
            userCount: 0,
          });
          continue;
        }
      }
      if (existing) {
        nextByKey.set(baselineKey, existing);
        continue;
      }
      continue;
    }

    if (!shouldCapture) {
      if (existing) nextByKey.set(baselineKey, existing);
      continue;
    }

    if (reaction && reaction.me !== undefined) {
      nextByKey.set(baselineKey, {
        contextKey,
        reactionKey,
        userCount: getFwaMatchChecklistReactionUserCount(reaction),
      });
      continue;
    }
    if (params.observation?.fetchSucceeded === true) {
      nextByKey.set(baselineKey, {
        contextKey,
        reactionKey,
        userCount: 0,
      });
      continue;
    }
    nextByKey.set(baselineKey, {
      contextKey,
      reactionKey,
      userCount: null,
      status: "pending",
    });
  }
  return [...nextByKey.values()];
}

function isFwaMatchChecklistReactionObservationCompleteForRows(params: {
  rows: FwaMatchChecklistTrackedRow[];
  reactionCache: FwaMatchChecklistReactionCache;
  viewType: "Mail" | "Bases";
  messagePartial?: boolean;
}): boolean {
  if (params.messagePartial === true) {
    return false;
  }
  for (const row of params.rows) {
    if (!shouldApplyFwaMatchChecklistBadgeReaction(row, params.viewType)) continue;
    const reaction = findFwaMatchChecklistReactionEntry(params.reactionCache, row);
    if (!reaction || reaction.me === undefined) {
      return false;
    }
  }
  return true;
}

async function observeFwaMatchChecklistReactionCacheForRows(params: {
  guildId: string;
  messageId: string;
  viewType: "Mail" | "Bases";
  message: {
    reactions: {
      cache: FwaMatchChecklistReactionCache;
    };
    fetch?: () => Promise<any>;
    partial?: boolean;
  };
  rows: FwaMatchChecklistTrackedRow[];
  observation?: FwaChecklistReactionObservation;
  forceFetch?: boolean;
}): Promise<FwaChecklistReactionObservation> {
  const currentObservation: FwaChecklistReactionObservation =
    params.observation ?? {
      cache: params.message.reactions.cache,
      fetchAttempted: false,
      fetchSucceeded: false,
    };
  if (
    params.forceFetch !== true &&
    isFwaMatchChecklistReactionObservationCompleteForRows({
      rows: params.rows,
      reactionCache: currentObservation.cache,
      viewType: params.viewType,
      messagePartial: params.message.partial,
    })
  ) {
    return currentObservation;
  }
  if (currentObservation.fetchAttempted) {
    return currentObservation;
  }
  if (typeof params.message.fetch !== "function") {
    console.error(
      `[tracked-message] fwa checklist bases reaction hydration unavailable guild=${params.guildId} message=${params.messageId} reason=fetch_unavailable cache_size=${[...currentObservation.cache.values()].length}`,
    );
    return {
      cache: currentObservation.cache,
      fetchAttempted: true,
      fetchSucceeded: false,
    };
  }

  try {
    const fetchedMessage = await params.message.fetch();
    const fetchedCache = fetchedMessage?.reactions?.cache as FwaMatchChecklistReactionCache | null;
    if (fetchedCache) {
      return {
        cache: fetchedCache,
        fetchAttempted: true,
        fetchSucceeded: true,
      };
    }
    console.error(
      `[tracked-message] fwa checklist bases reaction hydration unavailable guild=${params.guildId} message=${params.messageId} reason=no_reaction_cache cache_size=${[...currentObservation.cache.values()].length}`,
    );
  } catch (err) {
    console.error(
      `[tracked-message] fwa checklist bases reaction hydration failed guild=${params.guildId} message=${params.messageId} error=${formatError(err)}`,
    );
  }
  return {
    cache: currentObservation.cache,
    fetchAttempted: true,
    fetchSucceeded: false,
  };
}

export function resolveFwaMatchChecklistViewType(
  metadata: unknown,
): "Mail" | "Bases" {
  if (!isObject(metadata)) return "Mail";
  return normalizeFwaMatchChecklistKind(metadata.kind) === "bases_checklist" ? "Bases" : "Mail";
}

/** Purpose: render the current sync spin/claim state into one embed shared by the scheduler and the manual command. */
export function buildSyncSpinStatusEmbed(input: {
  guildId: string;
  sourceChannelId: string;
  sourceMessageId: string;
  metadata: SyncTimeTrackedMetadata;
  claimedClanTags: Iterable<string>;
  title?: string;
}): EmbedBuilder {
  const claimedSet = new Set(
    [...input.claimedClanTags]
      .map((clanTag) => normalizeClanTag(clanTag))
      .filter((clanTag): clanTag is string => Boolean(clanTag)),
  );
  const claimedCount = input.metadata.clans.filter((clan) => claimedSet.has(normalizeClanTag(clan.clanTag))).length;

  const embed = new EmbedBuilder()
    .setTitle(input.title ?? "Sync Spin Status")
    .setDescription(
      [
        `Message: https://discord.com/channels/${input.guildId}/${input.sourceChannelId}/${input.sourceMessageId}`,
        `Sync time: <t:${input.metadata.syncEpochSeconds}:F> (<t:${input.metadata.syncEpochSeconds}:R>)`,
        "",
        `Claimed: **${claimedCount}/${input.metadata.clans.length}**`,
        "",
        "**Clan Status**",
        ...input.metadata.clans.map((clan) => {
          const prefix = claimedSet.has(normalizeClanTag(clan.clanTag)) ? "✅" : "-";
          return `${prefix} ${clan.emojiInline} **${clan.code}** (${clan.clanName})`;
        }),
      ].join("\n"),
  );
  return embed;
}

const SYNC_REMINDER_DM_CONTENT_LIMIT = 2000;

type SyncReminderClanLine = {
  clanName: string;
  claimedCount: number;
  exclusive: boolean;
  rosterUnavailable: boolean;
  enrichmentFailed: boolean;
  accountNames: string[];
};

/** Purpose: build one bounded reminder line while making account-name overflow explicit. */
function formatSyncReminderClanLine(
  clan: SyncReminderClanLine,
  displayedAccountCount: number,
): string {
  if (clan.enrichmentFailed) return `- ${clan.clanName} (${clan.claimedCount})`;
  if (clan.rosterUnavailable) return `- ${clan.clanName} (roster unavailable)`;
  if (clan.accountNames.length === 0) return `- ${clan.clanName} (no linked leader/co-leader found)`;
  const displayedNames = clan.accountNames.slice(0, displayedAccountCount);
  const hiddenCount = clan.accountNames.length - displayedNames.length;
  const suffix = hiddenCount > 0
    ? `${displayedNames.length > 0 ? ", " : ""}… +${hiddenCount} more`
    : "";
  return `- ${clan.clanName} (${displayedNames.join(", ")}${suffix})`;
}

/** Purpose: preserve one DM per recipient while explicitly bounding excessive account-name output. */
function buildSyncReminderDmContent(
  userId: string,
  syncEpochSeconds: number,
  clans: SyncReminderClanLine[],
): string {
  const opening = `<@${userId}> sync reminder for <t:${syncEpochSeconds}:F> (<t:${syncEpochSeconds}:R>).`;
  const prefix = [opening, "You opted into these clans:"];
  const fullLines = clans.map((clan) => formatSyncReminderClanLine(clan, clan.accountNames.length));
  const fullContent = [...prefix, ...fullLines].join("\n");
  if (fullContent.length <= SYNC_REMINDER_DM_CONTENT_LIMIT) return fullContent;

  const displayedCounts = clans.map(() => 0);
  const boundedLines = () => clans.map((clan, index) => formatSyncReminderClanLine(clan, displayedCounts[index] ?? 0));
  for (let clanIndex = 0; clanIndex < clans.length; clanIndex += 1) {
    const clan = clans[clanIndex];
    for (let accountIndex = 0; accountIndex < clan.accountNames.length; accountIndex += 1) {
      displayedCounts[clanIndex] = accountIndex + 1;
      if ([...prefix, ...boundedLines()].join("\n").length > SYNC_REMINDER_DM_CONTENT_LIMIT) {
        displayedCounts[clanIndex] = accountIndex;
        break;
      }
    }
  }

  const boundedContent = [...prefix, ...boundedLines()].join("\n");
  if (boundedContent.length <= SYNC_REMINDER_DM_CONTENT_LIMIT) return boundedContent;

  const minimalLines = clans.map((clan) => `- ${clan.clanName}`);
  const minimalContent = [...prefix, ...minimalLines, "- Account details omitted due to message length; see the sync post for the complete list."].join("\n");
  if (minimalContent.length <= SYNC_REMINDER_DM_CONTENT_LIMIT) return minimalContent;

  // Clan names are persisted metadata and normally well below Discord's limit.
  // If even the names cannot fit, make the omission explicit rather than cutting
  // a clan line in the middle or silently dropping the remainder.
  const overflowMarker = "- Additional claimed clans omitted due to message length; see the sync post for the complete list.";
  const visibleLines: string[] = [];
  let omittedClanCount = 0;
  for (const line of minimalLines) {
    const candidate = [...prefix, ...visibleLines, line, overflowMarker].join("\n");
    if (candidate.length <= SYNC_REMINDER_DM_CONTENT_LIMIT) {
      visibleLines.push(line);
    } else {
      omittedClanCount += 1;
    }
  }
  const finalMarker = omittedClanCount > 0
    ? `- ${omittedClanCount} additional claimed clan${omittedClanCount === 1 ? "" : "s"} omitted due to message length; see the sync post for the complete list.`
    : overflowMarker;
  return [...prefix, ...visibleLines, finalMarker].join("\n");
}

/** Purpose: collect unique valid claim/metadata pairs for one DB-only reminder enrichment batch. */
function buildSyncReminderLeadershipPairs(input: {
  tracked: { claims: Array<{ clanTag: string; userId: string }> };
  metadata: SyncTimeTrackedMetadata;
}): ClanLeadershipLookupPair[] {
  const metadataClanTags = new Set(input.metadata.clans.map((clan) => normalizeClanTag(clan.clanTag)));
  return [...new Map(
    input.tracked.claims
      .map((claim) => {
        const clanTag = normalizeClanTag(claim.clanTag);
        const discordUserId = normalizeDiscordUserId(claim.userId);
        if (!clanTag || !metadataClanTags.has(clanTag) || !discordUserId) return null;
        return [syncReminderLeadershipPairKey(clanTag, discordUserId), { clanTag, discordUserId }] as const;
      })
      .filter((pair): pair is readonly [string, ClanLeadershipLookupPair] => pair !== null),
  ).values()];
}

async function sendSyncTimeReminderDms(input: {
  guildId: string;
  client: Client;
  tracked: {
    messageId: string;
    claims: Array<{
      clanTag: string;
      userId: string;
    }>;
  };
  metadata: SyncTimeTrackedMetadata;
  leadershipLookup: ClanLeadershipLookupResult | null;
  leadershipLookupFailed: boolean;
}): Promise<void> {
  const leadershipByPair = new Map(
    (input.leadershipLookup?.entries ?? []).map((entry) => [
      syncReminderLeadershipPairKey(entry.clanTag, entry.discordUserId),
      entry,
    ]),
  );
  const claimsByUser = new Map<string, string[]>();
  const countByClan = new Map<string, number>();
  for (const claim of input.tracked.claims) {
    claimsByUser.set(claim.userId, [...(claimsByUser.get(claim.userId) ?? []), claim.clanTag]);
    countByClan.set(claim.clanTag, (countByClan.get(claim.clanTag) ?? 0) + 1);
  }

  for (const [userId, clanTags] of claimsByUser.entries()) {
    const user = await input.client.users.fetch(userId).catch(() => null);
    if (!user) continue;

    const uniqueClanTags = [...new Set(clanTags)];
    const clans = uniqueClanTags
      .map((clanTag) => {
        const clan = input.metadata.clans.find((entry) => entry.clanTag === clanTag);
        if (!clan) return null;
        const claimedCount = countByClan.get(clanTag) ?? 0;
        return {
          clanTag,
          clanName: clan.clanName,
          claimedCount,
          exclusive: claimedCount === 1,
        };
      })
      .filter((entry): entry is { clanTag: string; clanName: string; claimedCount: number; exclusive: boolean } => Boolean(entry))
      .sort((a, b) => {
        if (a.exclusive !== b.exclusive) return a.exclusive ? -1 : 1;
        return a.clanName.localeCompare(b.clanName, undefined, { sensitivity: "base" });
      });
    if (clans.length === 0) continue;

    const enrichedClans: SyncReminderClanLine[] = clans.map((clan) => {
      const entry = leadershipByPair.get(syncReminderLeadershipPairKey(clan.clanTag, userId));
      if (input.leadershipLookupFailed || !entry) {
        return {
          ...clan,
          rosterUnavailable: !input.leadershipLookupFailed,
          enrichmentFailed: input.leadershipLookupFailed,
          accountNames: [],
        };
      }
      return {
        ...clan,
        rosterUnavailable: !entry.rosterAvailable,
        enrichmentFailed: false,
        accountNames: entry.accounts.map((account) =>
          `${account.role === "leader" ? "👑 " : ""}${escapeSyncReminderPlayerName(account.playerName)}`,
        ),
      };
    });
    const content = buildSyncReminderDmContent(userId, input.metadata.syncEpochSeconds, enrichedClans);
    if (!platformGuildAccess.allows(input.guildId)) return;
    await user
      .send({ content, allowedMentions: { parse: [] } })
      .catch((err) => {
        console.error(
          `[tracked-message] sync reminder DM failed user=${userId} message=${input.tracked.messageId} error=${formatError(err)}`,
        );
      });
  }
}

function emojiMatches(
  reaction: { emoji: { id: string | null; name: string | null } },
  target: { emojiId: string | null; emojiName: string | null },
): boolean {
  const reactionEmojiId = String(reaction.emoji.id ?? "").trim();
  const targetEmojiId = String(target.emojiId ?? "").trim();
  if (reactionEmojiId || targetEmojiId) {
    return Boolean(reactionEmojiId && targetEmojiId && reactionEmojiId === targetEmojiId);
  }
  const reactionEmojiName = normalizeChecklistEmojiName(reaction.emoji.name);
  const targetEmojiName = normalizeChecklistEmojiName(target.emojiName);
  if (!reactionEmojiName || !targetEmojiName) return false;
  return reactionEmojiName === targetEmojiName;
}

/** Purpose: normalize checklist emoji names so Unicode reactions compare consistently across refreshes. */
function normalizeChecklistEmojiName(value: string | null | undefined): string {
  return String(value ?? "").trim().normalize("NFC");
}

type FwaMatchChecklistReconcileSource = "listener" | "button" | "scheduled";

type FwaMatchChecklistReconcileTarget = {
  clanTag: string;
  badgeEmojiInline: string;
  badgeEmojiId: string | null;
  badgeEmojiName: string | null;
  emojiType: "custom" | "unicode";
  reactionKey: string;
};

/** Purpose: describe one final checklist row as a bot-managed badge reaction target. */
function buildFwaMatchChecklistReconcileTarget(
  row: Pick<
    FwaMatchChecklistTrackedRow,
    "clanTag" | "badgeEmojiInline" | "badgeEmojiId" | "badgeEmojiName" | "basesStatus"
  >,
  viewType: "Mail" | "Bases",
): FwaMatchChecklistReconcileTarget | null {
  if (!shouldApplyFwaMatchChecklistBadgeReaction(row, viewType)) return null;
  const badgeEmojiInline = String(row.badgeEmojiInline ?? "").trim();
  if (!badgeEmojiInline) return null;
  const customMatch = /^<a?:([A-Za-z0-9_]{2,32}):(\d{1,22})>$/.exec(badgeEmojiInline);
  if (customMatch) {
    return {
      clanTag: normalizeChecklistClanTag(row.clanTag),
      badgeEmojiInline,
      badgeEmojiId: customMatch[2] ?? null,
      badgeEmojiName: customMatch[1] ?? null,
      emojiType: "custom",
      reactionKey: `custom:${customMatch[2]}`,
    };
  }
  const badgeEmojiName = normalizeChecklistEmojiName(row.badgeEmojiName ?? badgeEmojiInline);
  if (!badgeEmojiName || !looksLikeUnicodeChecklistEmoji(badgeEmojiName)) return null;
  return {
    clanTag: normalizeChecklistClanTag(row.clanTag),
    badgeEmojiInline,
    badgeEmojiId: null,
    badgeEmojiName,
    emojiType: "unicode",
    reactionKey: `unicode:${badgeEmojiName}`,
  };
}

/** Purpose: accept only emoji-like Unicode checklist identifiers, not plain text placeholders. */
function looksLikeUnicodeChecklistEmoji(value: string): boolean {
  const normalized = normalizeChecklistEmojiName(value);
  if (!normalized) return false;
  if (/^<a?:/.test(normalized)) return false;
  return Array.from(normalized).some((character) => {
    const codePoint = character.codePointAt(0);
    if (codePoint == null) return false;
    return (
      (codePoint >= 0x1f1e6 && codePoint <= 0x1f1ff) ||
      /\p{Extended_Pictographic}/u.test(character) ||
      codePoint === 0x200d ||
      codePoint === 0xfe0f
    );
  });
}

/** Purpose: reconcile bot-managed checklist badge reactions from the final rendered checklist rows. */
async function reconcileChecklistBadgeReactions(params: {
  guildId: string;
  messageId: string;
  message: {
    partial?: boolean;
    fetch?: () => Promise<any>;
    react?: (emoji: string) => Promise<unknown>;
    reactions: {
      cache: FwaMatchChecklistReactionCache;
    };
  };
  rows: FwaMatchChecklistTrackedRow[];
  source: FwaMatchChecklistReconcileSource;
  viewType: "Mail" | "Bases";
  reactionObservation: FwaChecklistReactionObservation;
  blockedReactionKeys?: ReadonlySet<string>;
}): Promise<void> {
  const targets: FwaMatchChecklistReconcileTarget[] = [];
  const deferredTargets = new Set<string>();
  let failedCount = 0;
  for (const row of params.rows) {
    if (!shouldApplyFwaMatchChecklistBadgeReaction(row, params.viewType)) continue;
    const target = buildFwaMatchChecklistReconcileTarget(row, params.viewType);
    if (!target) {
      failedCount += 1;
      console.warn(
        `[fwa-checklist] event=reaction_reconcile_failed guild=${params.guildId} message=${params.messageId} badge=${normalizeChecklistClanTag(row.clanTag)} emoji_type=invalid failure=invalid_emoji_config`,
      );
      continue;
    }
    const targetKey = buildFwaMatchChecklistReactionBaselineKey({
      contextKey: String(row.contextKey ?? "").trim(),
      reactionKey: target.reactionKey,
    });
    if (params.blockedReactionKeys?.has(targetKey)) {
      deferredTargets.add(targetKey);
      continue;
    }
    targets.push(target);
  }
  const uniqueTargets = [...new Map(targets.map((target) => [target.reactionKey, target])).values()];
  if (uniqueTargets.length === 0) return;

  const findMatchingReaction = (
    cache: FwaMatchChecklistReactionCache,
    target: FwaMatchChecklistReconcileTarget,
  ) =>
    [...cache.values()].find((candidate) =>
      emojiMatches(candidate, {
        emojiId: target.badgeEmojiId,
        emojiName: target.badgeEmojiName,
      }),
    ) as (FwaMatchChecklistReactionCacheEntry & { remove?: () => Promise<unknown> }) | undefined;

  const reactionObservation = await observeFwaMatchChecklistReactionCacheForRows({
    guildId: params.guildId,
    messageId: params.messageId,
    viewType: params.viewType,
    message: params.message,
    rows: params.rows,
    observation: params.reactionObservation,
  });
  const reactionCache = reactionObservation.cache;

  const existingTargets = uniqueTargets.filter((target) => {
    const reaction = findMatchingReaction(reactionCache, target);
    return reaction?.me === true;
  });
  let addedCount = 0;
  for (const target of uniqueTargets) {
    const reaction = findMatchingReaction(reactionCache, target);
    const targetAuthoritative = reaction
      ? reaction.me !== undefined
      : reactionObservation.fetchSucceeded === true;
    if (!targetAuthoritative || reaction?.me === true) continue;
    if (typeof params.message.react !== "function") {
      failedCount += 1;
      console.warn(
        `[fwa-checklist] event=reaction_reconcile_failed guild=${params.guildId} message=${params.messageId} badge=${target.clanTag} emoji_type=${target.emojiType} failure=react_unavailable`,
      );
      continue;
    }
    try {
      await params.message.react(target.badgeEmojiInline);
      addedCount += 1;
    } catch (err) {
      failedCount += 1;
      console.warn(
        `[fwa-checklist] event=reaction_reconcile_failed guild=${params.guildId} message=${params.messageId} badge=${target.clanTag} emoji_type=${target.emojiType} failure=${summarizeChecklistReactionFailureCategory(err)}`,
      );
    }
  }

  console.debug(
    `[fwa-checklist] event=reaction_reconcile guild=${params.guildId} message=${params.messageId} expected=${uniqueTargets.length} existing=${existingTargets.length} added=${addedCount} failed=${failedCount} deferred=${deferredTargets.size} source=${params.source}`,
  );
}

/** Purpose: summarize checklist reaction-add failures with bounded telemetry categories. */
function summarizeChecklistReactionFailureCategory(err: unknown): string {
  const code = (err as { code?: number } | null | undefined)?.code;
  if (code === 50013 || code === 50001) return "permission_denied";
  if (code === 10014) return "unknown_emoji";
  if (typeof code === "number") return `discord_error_${code}`;
  return "unknown_error";
}

export function shouldApplyFwaMatchChecklistBadgeReaction(
  row: Pick<FwaMatchChecklistTrackedRow, "badgeEmojiInline" | "basesStatus">,
  viewType: "Mail" | "Bases" = "Mail",
): boolean {
  if (!String(row.badgeEmojiInline ?? "").trim()) return false;
  if (viewType === "Bases" && row.basesStatus === "skipped") return false;
  return true;
}

/** Apply a completion event without overriding the canonical issue/skipped precedence. */
export function applyFwaMatchChecklistBasesCompletionToRow(
  row: FwaMatchChecklistTrackedRow,
  checked: boolean,
): FwaMatchChecklistTrackedRow {
  if (row.basesStatus === "issues" || row.basesStatus === "skipped") {
    return { ...row };
  }
  const nextStatus = checked ? "all_good" : "not_checked";
  // A human confirmation/uncheck replaces carried-forward and delta wording with the canonical text.
  const stripped = row.compactCopyLine
    .replace(/Base check not required \(carried forward\)/, checked ? "✅ Bases checked and all good" : "❌ Bases not checked")
    .replace(/(❌ Bases not checked) · Check .*?(?= ⚠️|$)/, "$1");
  const nextCompactCopyLine = checked
    ? stripped.replace("❌ Bases not checked", "✅ Bases checked and all good")
    : stripped.replace("✅ Bases checked and all good", "❌ Bases not checked");
  return {
    ...row,
    basesStatus: nextStatus,
    compactCopyLine: nextCompactCopyLine,
    detailLines: checked ? null : row.detailLines ?? null,
  };
}

function findChecklistRowTagForReaction(
  rows: FwaMatchChecklistTrackedRow[],
  reaction: { emoji: { id: string | null; name: string | null } },
): string | null {
  const matched = rows.find((row) =>
    emojiMatches(reaction, {
      emojiId: row.badgeEmojiId,
      emojiName: row.badgeEmojiName,
    }),
  );
  return matched ? normalizeChecklistClanTag(matched.clanTag) : null;
}

export class TrackedMessageService {
  constructor(private readonly database: typeof prisma = prisma) {}

  private readonly fwaChecklistRefreshLocks = new Map<string, Promise<void>>();
  private readonly syncSpinStatusRefreshLocks = new Map<string, Promise<void>>();
  private readonly syncSpinStatusRefreshGenerations = new Map<string, number>();

  /** Purpose: serialize refresh ownership for one tracked checklist within this runtime. */
  private async withFwaChecklistRefreshLock<T>(
    messageId: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    const previous = this.fwaChecklistRefreshLocks.get(messageId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.fwaChecklistRefreshLocks.set(messageId, current);
    await previous.catch(() => undefined);
    try {
      return await operation();
    } finally {
      release();
      if (this.fwaChecklistRefreshLocks.get(messageId) === current) {
        this.fwaChecklistRefreshLocks.delete(messageId);
      }
    }
  }

  /** Purpose: serialize status edits and let only the newest queued refresh write. */
  private async withSyncSpinStatusRefreshLock<T>(
    rootMessageId: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    const previous = this.syncSpinStatusRefreshLocks.get(rootMessageId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.syncSpinStatusRefreshLocks.set(rootMessageId, current);
    await previous.catch(() => undefined);
    try {
      return await operation();
    } finally {
      release();
      if (this.syncSpinStatusRefreshLocks.get(rootMessageId) === current) {
        this.syncSpinStatusRefreshLocks.delete(rootMessageId);
      }
    }
  }

  private beginSyncSpinStatusRefresh(rootMessageId: string): number {
    const generation = (this.syncSpinStatusRefreshGenerations.get(rootMessageId) ?? 0) + 1;
    this.syncSpinStatusRefreshGenerations.set(rootMessageId, generation);
    return generation;
  }

  private isCurrentSyncSpinStatusRefresh(rootMessageId: string, generation: number): boolean {
    return this.syncSpinStatusRefreshGenerations.get(rootMessageId) === generation;
  }

  private buildSyncSpinStatusEditPayload(
    aggregation: ValidatedSyncClaimAggregation,
  ): {
    embeds: EmbedBuilder[];
    components: ReturnType<typeof buildSyncLeaderAccountsButtonComponents>;
  } {
    return {
      embeds: [buildSyncSpinStatusEmbed({
        guildId: aggregation.root.guildId,
        sourceChannelId: aggregation.root.channelId,
        sourceMessageId: aggregation.root.messageId,
        metadata: aggregation.metadata,
        claimedClanTags: aggregation.claimedClanTags,
        title: "Sync Spin Status",
      })],
      components: buildSyncLeaderAccountsButtonComponents(aggregation.root.messageId),
    };
  }

  /** Purpose: revalidate a scheduled claim immediately before its Discord side effect. */
  private async stillOwnsFwaChecklistRefreshClaim(params: {
    trackedMessageId: string;
    claimToken: string;
  }): Promise<boolean> {
    const tracked = await prisma.trackedMessage.findUnique({
      where: { id: params.trackedMessageId },
      select: { status: true, metadata: true },
    });
    if (!tracked || tracked.status !== TRACKED_MESSAGE_STATUS.ACTIVE) return false;
    const metadata = parseFwaMatchChecklistMetadata(tracked.metadata);
    return metadata?.autoRefreshClaimToken === params.claimToken;
  }

  /** Purpose: reconcile a Discord edit with newer tracked metadata after a failed CAS. */
  /**
   * Purpose: refreshed Bases posts created before the New players button existed must still expose the full
   * incoming list. Best-effort, only when the live message's component rows are known and lack the button.
   */
  private async ensureFwaBasesNewPlayersComponent(
    message: FwaMatchChecklistDiscordMessage,
    rows: ReadonlyArray<{ detailLines?: string[] | null }>,
    checklistService: { buildFwaMatchChecklistComponents: (params?: any) => unknown[] },
  ): Promise<void> {
    if (!rows.some((row) => row.detailLines && row.detailLines.length > 0)) return;
    const live = message as unknown as {
      components?: unknown;
      edit: (payload: { components: unknown[]; allowedMentions: { parse: [] } }) => Promise<unknown>;
    };
    if (!Array.isArray(live.components)) return;
    const hasButton = JSON.stringify(live.components).includes("fwa-match-checklist-new-players");
    if (hasButton) return;
    try {
      await live.edit({
        components: checklistService.buildFwaMatchChecklistComponents({ viewType: "Bases" }),
        allowedMentions: { parse: [] },
      });
    } catch (err) {
      console.warn(
        `[tracked-message] event=fwa_checklist_new_players_component_failed messageId=${message.id} error=${formatError(err)}`,
      );
    }
  }

  private async reconcileFwaChecklistMetadataAfterConflict(params: {
    tracked: {
      id: string;
      messageId: string;
      guildId: string;
      status: string;
      expiresAt: Date | null;
      metadata: Prisma.JsonValue | null;
    };
    baseMetadata: FwaMatchChecklistTrackedMetadata;
    desiredMetadata: FwaMatchChecklistTrackedMetadata;
    extendedExpiresAt: Date | null;
    message: FwaMatchChecklistDiscordMessage;
    automaticClaimToken?: string | null;
    revalidateBeforeConflict?: ((tx: Prisma.TransactionClient) => Promise<boolean> | boolean) | null;
    revalidationScopeClanTag?: string | null;
    recoveryExpectedContents: readonly string[];
    renderContent: (metadata: FwaMatchChecklistTrackedMetadata) => string;
  }): Promise<{
    metadata: FwaMatchChecklistTrackedMetadata;
    appliedCheckedClanTags: string[];
  } | null> {
    const normalizedCheckedTags = (value: string[] | undefined): Set<string> =>
      new Set(
        (value ?? [])
          .map((clanTag) => normalizeChecklistClanTag(clanTag))
          .filter((clanTag): clanTag is string => Boolean(clanTag)),
      );
    const baseCheckedTags = normalizedCheckedTags(params.baseMetadata.checkedClanTags);
    const desiredCheckedTags = normalizedCheckedTags(params.desiredMetadata.checkedClanTags);
    const desiredAddedCheckedTags = [...desiredCheckedTags].filter(
      (clanTag) => !baseCheckedTags.has(clanTag),
    );
    const recoveryExpectedContents = new Set(params.recoveryExpectedContents);
    const editAfterPersist = async (
      metadata: FwaMatchChecklistTrackedMetadata,
      phase: "initial_edit" | "reconciliation_edit",
      attempt?: number,
    ): Promise<boolean> => {
      recoveryExpectedContents.add(params.renderContent(params.baseMetadata));
      recoveryExpectedContents.add(params.renderContent(metadata));
      try {
        await params.message.edit({
          content: params.renderContent(metadata),
          allowedMentions: { parse: [] },
        });
        return true;
      } catch (err) {
        console.error(
          `[tracked-message] event=fwa_checklist_refresh_failed guild=${params.tracked.guildId} messageId=${params.tracked.messageId} phase=${phase}${attempt === undefined ? "" : ` attempt=${attempt}`} error=${formatError(err)}`,
        );
        await this.recoverFwaChecklistDiscordState({
          ...params,
          recoveryExpectedContents,
        });
        return false;
      }
    };
    // A newly confirmed completion must reach the CAS before Discord is edited.
    // Refresh-only row changes retain the established edit/reconcile ordering because
    // they do not create a new completion claim.
    const completionChanged = !checklistMetadataValueEqual(
      params.baseMetadata.checkedClanTags ?? [],
      params.desiredMetadata.checkedClanTags ?? [],
    );
    const transactionScopedSourceValidation = Boolean(params.revalidateBeforeConflict);
    if (!completionChanged && !transactionScopedSourceValidation) {
      try {
        await params.message.edit({
          content: params.renderContent(params.desiredMetadata),
          allowedMentions: { parse: [] },
        });
      } catch (err) {
        console.error(
          `[tracked-message] event=fwa_checklist_refresh_failed guild=${params.tracked.guildId} messageId=${params.tracked.messageId} phase=initial_edit error=${formatError(err)}`,
        );
        throw err;
      }
    }
    let initialPersisted: { count: number };
    let initialSourceChanged = false;
    try {
      const updateArgs = {
        where: {
          id: params.tracked.id,
          status: TRACKED_MESSAGE_STATUS.ACTIVE,
          metadata: {
            equals: params.tracked.metadata === null ? Prisma.DbNull : params.tracked.metadata,
          },
        },
        data: {
          ...(params.extendedExpiresAt ? { expiresAt: params.extendedExpiresAt } : {}),
          metadata: params.desiredMetadata as Prisma.InputJsonValue,
        },
      };
      if (params.revalidateBeforeConflict) {
        if (!params.revalidationScopeClanTag) {
          initialSourceChanged = true;
          initialPersisted = { count: 0 };
        } else {
          const result = await persistFwaChecklistMetadataUnderBaseSwapLock({
            database: this.database,
            guildId: params.tracked.guildId,
            clanTag: params.revalidationScopeClanTag,
            updateArgs,
            validateCurrentSource: params.revalidateBeforeConflict,
          });
          initialPersisted = result.persisted;
          initialSourceChanged = result.sourceChanged;
        }
      } else {
        initialPersisted = await this.database.trackedMessage.updateMany(updateArgs);
      }
    } catch (_err) {
      console.error(
        `[tracked-message] event=fwa_checklist_refresh_failed guild=${params.tracked.guildId} messageId=${params.tracked.messageId} phase=initial_cas reason=database_error`,
      );
      await this.recoverFwaChecklistDiscordState({
        ...params,
        recoveryExpectedContents,
      });
      return null;
    }
    if (initialPersisted.count === 1) {
      if (!completionChanged && !transactionScopedSourceValidation) {
        return { metadata: params.desiredMetadata, appliedCheckedClanTags: [] };
      }
      return (await editAfterPersist(params.desiredMetadata, "initial_edit"))
        ? { metadata: params.desiredMetadata, appliedCheckedClanTags: desiredAddedCheckedTags }
        : null;
    }
    if (initialSourceChanged) {
      console.info(
        `[tracked-message] event=fwa_checklist_reconciliation_failed guild=${params.tracked.guildId} messageId=${params.tracked.messageId} reason=source_changed_before_initial_cas`,
      );
      await this.recoverFwaChecklistDiscordState({
        ...params,
        recoveryExpectedContents,
      });
      return null;
    }
    console.warn(
      `[tracked-message] event=fwa_checklist_metadata_conflict guild=${params.tracked.guildId} messageId=${params.tracked.messageId} phase=initial_cas`,
    );
    for (let attempt = 1; attempt <= FWA_CHECKLIST_METADATA_RECONCILIATION_ATTEMPTS; attempt += 1) {
      const latestTracked = await prisma.trackedMessage.findUnique({
        where: { id: params.tracked.id },
      }).catch((err) => {
        console.error(
          `[tracked-message] event=fwa_checklist_refresh_failed guild=${params.tracked.guildId} messageId=${params.tracked.messageId} phase=reconciliation_read attempt=${attempt} error=${formatError(err)}`,
        );
        return null;
      });
      if (!latestTracked || latestTracked.status !== TRACKED_MESSAGE_STATUS.ACTIVE) {
        console.warn(
          `[tracked-message] event=fwa_checklist_reconciliation_failed guild=${params.tracked.guildId} messageId=${params.tracked.messageId} attempt=${attempt} reason=tracked_message_unavailable`,
        );
        await this.recoverFwaChecklistDiscordState({
          ...params,
          recoveryExpectedContents,
        });
        return null;
      }
      if (
        latestTracked.expiresAt instanceof Date &&
        latestTracked.expiresAt.getTime() <= Date.now()
      ) {
        console.info(
          `[tracked-message] event=fwa_checklist_reconciliation_expired guild=${params.tracked.guildId} messageId=${params.tracked.messageId} attempt=${attempt}`,
        );
        await this.recoverFwaChecklistDiscordState({
          ...params,
          recoveryExpectedContents,
        });
        return null;
      }
      const latestMetadata = parseFwaMatchChecklistMetadata(latestTracked.metadata);
      if (!latestMetadata) {
        console.warn(
          `[tracked-message] event=fwa_checklist_reconciliation_failed guild=${params.tracked.guildId} messageId=${params.tracked.messageId} attempt=${attempt} reason=invalid_metadata`,
        );
        await this.recoverFwaChecklistDiscordState({
          ...params,
          recoveryExpectedContents,
        });
        return null;
      }
      if (
        params.automaticClaimToken &&
        latestMetadata.autoRefreshClaimToken !== params.automaticClaimToken
      ) {
        console.warn(
          `[tracked-message] event=fwa_checklist_reconciliation_failed guild=${params.tracked.guildId} messageId=${params.tracked.messageId} attempt=${attempt} reason=claim_changed`,
        );
        await this.recoverFwaChecklistDiscordState({
          ...params,
          recoveryExpectedContents,
        });
        return null;
      }

      const mergedMetadata = mergeFwaMatchChecklistMetadataAfterConflict({
        base: params.baseMetadata,
        desired: params.desiredMetadata,
        latest: latestMetadata,
      });
      const latestExpiry =
        latestTracked.expiresAt instanceof Date && Number.isFinite(latestTracked.expiresAt.getTime())
          ? latestTracked.expiresAt
          : null;
      const reconciledExpiresAt =
        params.extendedExpiresAt && latestExpiry
          ? new Date(Math.max(params.extendedExpiresAt.getTime(), latestExpiry.getTime()))
          : params.extendedExpiresAt ?? latestExpiry;
      if (!completionChanged && !transactionScopedSourceValidation) {
        recoveryExpectedContents.add(params.renderContent(mergedMetadata));
        try {
          await params.message.edit({
            content: params.renderContent(mergedMetadata),
            allowedMentions: { parse: [] },
          });
        } catch (err) {
          console.error(
            `[tracked-message] event=fwa_checklist_refresh_failed guild=${params.tracked.guildId} messageId=${params.tracked.messageId} phase=reconciliation_edit attempt=${attempt} error=${formatError(err)}`,
          );
          await this.recoverFwaChecklistDiscordState({
            ...params,
            recoveryExpectedContents,
          });
          return null;
        }
      }
      let persisted: { count: number };
      let sourceChanged = false;
      try {
        const updateArgs = {
          where: {
            id: latestTracked.id,
            status: TRACKED_MESSAGE_STATUS.ACTIVE,
            metadata: {
              equals: latestTracked.metadata === null ? Prisma.DbNull : latestTracked.metadata,
            },
          },
          data: {
            ...(reconciledExpiresAt ? { expiresAt: reconciledExpiresAt } : {}),
            metadata: mergedMetadata as Prisma.InputJsonValue,
          },
        };
        if (params.revalidateBeforeConflict) {
          if (!params.revalidationScopeClanTag) {
            sourceChanged = true;
            persisted = { count: 0 };
          } else {
            const result = await persistFwaChecklistMetadataUnderBaseSwapLock({
              database: this.database,
              guildId: params.tracked.guildId,
              clanTag: params.revalidationScopeClanTag,
              updateArgs,
              validateCurrentSource: params.revalidateBeforeConflict,
            });
            persisted = result.persisted;
            sourceChanged = result.sourceChanged;
          }
        } else {
          persisted = await this.database.trackedMessage.updateMany(updateArgs);
        }
      } catch (_err) {
        console.error(
          `[tracked-message] event=fwa_checklist_refresh_failed guild=${params.tracked.guildId} messageId=${params.tracked.messageId} phase=reconciliation_cas attempt=${attempt} reason=database_error`,
        );
        await this.recoverFwaChecklistDiscordState({
          ...params,
          recoveryExpectedContents,
        });
        return null;
      }
      if (sourceChanged) {
        console.info(
          `[tracked-message] event=fwa_checklist_reconciliation_failed guild=${params.tracked.guildId} messageId=${params.tracked.messageId} attempt=${attempt} reason=source_changed_before_retry`,
        );
        await this.recoverFwaChecklistDiscordState({
          ...params,
          recoveryExpectedContents,
        });
        return null;
      }
      if (persisted.count === 1) {
        if (
          (completionChanged || transactionScopedSourceValidation) &&
          !(await editAfterPersist(mergedMetadata, "reconciliation_edit", attempt))
        ) {
          return null;
        }
        console.info(
          `[tracked-message] event=fwa_checklist_reconciliation_succeeded guild=${params.tracked.guildId} messageId=${params.tracked.messageId} attempt=${attempt}`,
        );
        const latestCheckedTags = normalizedCheckedTags(latestMetadata.checkedClanTags);
        const appliedCheckedClanTags = desiredAddedCheckedTags.filter(
          (clanTag) => !latestCheckedTags.has(clanTag) && normalizedCheckedTags(mergedMetadata.checkedClanTags).has(clanTag),
        );
        return { metadata: mergedMetadata, appliedCheckedClanTags };
      }
      console.warn(
        `[tracked-message] event=fwa_checklist_metadata_conflict guild=${params.tracked.guildId} messageId=${params.tracked.messageId} phase=reconciliation_cas attempt=${attempt}`,
      );
    }
    console.error(
      `[tracked-message] event=fwa_checklist_refresh_failed guild=${params.tracked.guildId} messageId=${params.tracked.messageId} phase=reconciliation_exhausted attempts=${FWA_CHECKLIST_METADATA_RECONCILIATION_ATTEMPTS}`,
    );
    await this.recoverFwaChecklistDiscordState({
      ...params,
      recoveryExpectedContents,
    });
    return null;
  }

  /** Purpose: restore Discord from the latest active metadata without claiming or mutating ownership. */
  private async recoverFwaChecklistDiscordState(params: {
    tracked: { id: string; messageId: string; guildId: string; status: string; expiresAt: Date | null; metadata: unknown };
    message: FwaMatchChecklistDiscordMessage;
    automaticClaimToken?: string | null;
    recoveryExpectedContents: ReadonlySet<string>;
    renderContent: (metadata: FwaMatchChecklistTrackedMetadata) => string;
  }): Promise<void> {
    const latestTracked = await prisma.trackedMessage.findUnique({
      where: { id: params.tracked.id },
    }).catch((err) => {
      console.error(
        `[tracked-message] event=fwa_checklist_recovery_failed guild=${params.tracked.guildId} messageId=${params.tracked.messageId} reason=read error=${formatError(err)}`,
      );
      return null;
    });
    if (!latestTracked || latestTracked.status !== TRACKED_MESSAGE_STATUS.ACTIVE) {
      console.warn(
        `[tracked-message] event=fwa_checklist_recovery_skipped guild=${params.tracked.guildId} messageId=${params.tracked.messageId} reason=tracked_message_unavailable retry=existing_lifecycle`,
      );
      return;
    }
    if (
      latestTracked.expiresAt instanceof Date &&
      latestTracked.expiresAt.getTime() <= Date.now()
    ) {
      console.info(
        `[tracked-message] event=fwa_checklist_recovery_skipped guild=${params.tracked.guildId} messageId=${params.tracked.messageId} reason=expired retry=existing_lifecycle`,
      );
      return;
    }
    const latestMetadata = parseFwaMatchChecklistMetadata(latestTracked.metadata);
    if (!latestMetadata) {
      console.warn(
        `[tracked-message] event=fwa_checklist_recovery_skipped guild=${params.tracked.guildId} messageId=${params.tracked.messageId} reason=invalid_metadata retry=existing_lifecycle`,
      );
      return;
    }

    const observeDiscordContent = async (): Promise<string | null> => {
      if (typeof params.message.fetch === "function") {
        const fetched = await params.message.fetch();
        return typeof fetched?.content === "string" ? fetched.content : null;
      }
      return typeof params.message.content === "string" ? params.message.content : null;
    };
    let observedContent: string | null;
    try {
      observedContent = await observeDiscordContent();
    } catch (err) {
      console.error(
        `[tracked-message] event=fwa_checklist_recovery_failed guild=${params.tracked.guildId} messageId=${params.tracked.messageId} reason=discord_read error=${formatError(err)}`,
      );
      return;
    }
    if (observedContent === null) {
      console.warn(
        `[tracked-message] event=fwa_checklist_recovery_skipped guild=${params.tracked.guildId} messageId=${params.tracked.messageId} reason=discord_observation_unavailable retry=existing_lifecycle`,
      );
      return;
    }
    if (!params.recoveryExpectedContents.has(observedContent)) {
      console.warn(
        `[tracked-message] event=fwa_checklist_recovery_skipped guild=${params.tracked.guildId} messageId=${params.tracked.messageId} reason=discord_changed retry=existing_lifecycle`,
      );
      return;
    }

    const confirmedTracked = await prisma.trackedMessage.findUnique({
      where: { id: params.tracked.id },
    }).catch((err) => {
      console.error(
        `[tracked-message] event=fwa_checklist_recovery_failed guild=${params.tracked.guildId} messageId=${params.tracked.messageId} reason=confirm_read error=${formatError(err)}`,
      );
      return null;
    });
    if (!confirmedTracked || confirmedTracked.status !== TRACKED_MESSAGE_STATUS.ACTIVE) {
      console.warn(
        `[tracked-message] event=fwa_checklist_recovery_skipped guild=${params.tracked.guildId} messageId=${params.tracked.messageId} reason=tracked_message_changed retry=existing_lifecycle`,
      );
      return;
    }
    if (
      confirmedTracked.expiresAt instanceof Date &&
      confirmedTracked.expiresAt.getTime() <= Date.now()
    ) {
      console.info(
        `[tracked-message] event=fwa_checklist_recovery_skipped guild=${params.tracked.guildId} messageId=${params.tracked.messageId} reason=expired_after_read retry=existing_lifecycle`,
      );
      return;
    }
    const confirmedMetadata = parseFwaMatchChecklistMetadata(confirmedTracked.metadata);
    if (!confirmedMetadata) {
      console.warn(
        `[tracked-message] event=fwa_checklist_recovery_skipped guild=${params.tracked.guildId} messageId=${params.tracked.messageId} reason=invalid_metadata_after_read retry=existing_lifecycle`,
      );
      return;
    }

    let confirmedContent: string | null;
    try {
      confirmedContent = await observeDiscordContent();
    } catch (err) {
      console.error(
        `[tracked-message] event=fwa_checklist_recovery_failed guild=${params.tracked.guildId} messageId=${params.tracked.messageId} reason=discord_recheck error=${formatError(err)}`,
      );
      return;
    }
    if (confirmedContent !== observedContent) {
      console.warn(
        `[tracked-message] event=fwa_checklist_recovery_skipped guild=${params.tracked.guildId} messageId=${params.tracked.messageId} reason=discord_changed_during_recovery retry=existing_lifecycle`,
      );
      return;
    }

    const finalTracked = await prisma.trackedMessage.findUnique({
      where: { id: params.tracked.id },
    }).catch((err) => {
      console.error(
        `[tracked-message] event=fwa_checklist_recovery_failed guild=${params.tracked.guildId} messageId=${params.tracked.messageId} reason=final_confirm_read error=${formatError(err)}`,
      );
      return null;
    });
    if (
      !finalTracked ||
      finalTracked.status !== TRACKED_MESSAGE_STATUS.ACTIVE ||
      (finalTracked.expiresAt instanceof Date && finalTracked.expiresAt.getTime() <= Date.now()) ||
      !checklistMetadataValueEqual(finalTracked.metadata, confirmedTracked.metadata)
    ) {
      console.warn(
        `[tracked-message] event=fwa_checklist_recovery_skipped guild=${params.tracked.guildId} messageId=${params.tracked.messageId} reason=state_changed_during_recovery retry=existing_lifecycle`,
      );
      return;
    }
    const finalMetadata = parseFwaMatchChecklistMetadata(finalTracked.metadata);
    if (!finalMetadata) {
      console.warn(
        `[tracked-message] event=fwa_checklist_recovery_skipped guild=${params.tracked.guildId} messageId=${params.tracked.messageId} reason=invalid_metadata_final retry=existing_lifecycle`,
      );
      return;
    }
    let finalContent: string | null;
    try {
      finalContent = await observeDiscordContent();
    } catch (err) {
      console.error(
        `[tracked-message] event=fwa_checklist_recovery_failed guild=${params.tracked.guildId} messageId=${params.tracked.messageId} reason=discord_final_recheck error=${formatError(err)}`,
      );
      return;
    }
    if (finalContent !== confirmedContent) {
      console.warn(
        `[tracked-message] event=fwa_checklist_recovery_skipped guild=${params.tracked.guildId} messageId=${params.tracked.messageId} reason=discord_changed_before_edit retry=existing_lifecycle`,
      );
      return;
    }
    const recoveryContent = params.renderContent(finalMetadata);
    const claimChanged = Boolean(
      params.automaticClaimToken &&
      finalMetadata.autoRefreshClaimToken !== params.automaticClaimToken,
    );
    try {
      await params.message.edit({
        content: recoveryContent,
        allowedMentions: { parse: [] },
      });
      console.info(
        `[tracked-message] event=fwa_checklist_recovery_succeeded guild=${params.tracked.guildId} messageId=${params.tracked.messageId} claim_changed=${claimChanged ? "yes" : "no"} ownership=preserved`,
      );
    } catch (err) {
      console.error(
        `[tracked-message] event=fwa_checklist_recovery_failed guild=${params.tracked.guildId} messageId=${params.tracked.messageId} reason=edit error=${formatError(err)}`,
      );
    }
  }

  async createFwaBaseSwapTrackedMessages(params: {
    guildId: string;
    clanTag: string;
    expiresAt: Date;
    referenceId?: string | null;
    syncMessageId?: string | null;
    messages: Array<{
      channelId: string;
      messageId: string;
      metadata: FwaBaseSwapTrackedMetadata;
    }>;
  }): Promise<void> {
    if (!Array.isArray(params.messages) || params.messages.length === 0) return;
    const syncMessageId = normalizeTrackedMessageId(params.syncMessageId ?? null);
    await this.database.$transaction(async (tx) => {
      const scopeKey = fwaBaseSwapPublicationLockKey(params.guildId, params.clanTag);
      await tx.$executeRaw`
        SELECT pg_advisory_xact_lock(hashtextextended(${scopeKey}, 0))
      `;
      const now = new Date();
      const existingRows = await tx.trackedMessage.findMany({
        where: {
          guildId: params.guildId,
          clanTag: params.clanTag,
          featureType: TRACKED_MESSAGE_FEATURE_TYPE.FWA_BASE_SWAP as any,
          status: { in: [TRACKED_MESSAGE_STATUS.ACTIVE, TRACKED_MESSAGE_STATUS.COMPLETED] },
        },
        select: { messageId: true, metadata: true, status: true, expiresAt: true },
      });
      const incomingPrimaryIds = params.messages
        .filter((message) => isPrimaryFwaBaseSwapMessage(message.metadata))
        .map((message) => parseDiscordMessageSnowflake(message.messageId))
        .filter((messageId): messageId is bigint => messageId !== null);
      const currentPrimaryIds = existingRows
        .filter((message) => message.expiresAt instanceof Date && message.expiresAt.getTime() > now.getTime())
        .filter((message) => isPrimaryFwaBaseSwapMessage(message.metadata))
        .map((message) => parseDiscordMessageSnowflake(message.messageId))
        .filter((messageId): messageId is bigint => messageId !== null);
      const newestIncomingId = incomingPrimaryIds.length
        ? incomingPrimaryIds.reduce((latest, messageId) => messageId > latest ? messageId : latest)
        : null;
      const newestExistingId = currentPrimaryIds.length
        ? currentPrimaryIds.reduce((latest, messageId) => messageId > latest ? messageId : latest)
        : null;
      // A late persistence completion may follow a newer Discord send. Keep the
      // newer active publication and store this older one as replaced.
      const incomingIsNewest = newestIncomingId === null || newestExistingId === null || newestIncomingId >= newestExistingId;
      if (incomingIsNewest && existingRows.some((row) => row.status === TRACKED_MESSAGE_STATUS.ACTIVE)) {
        await tx.trackedMessage.updateMany({
          where: {
            guildId: params.guildId,
            clanTag: params.clanTag,
            ...activeWhere(TRACKED_MESSAGE_FEATURE_TYPE.FWA_BASE_SWAP),
          },
          data: { status: TRACKED_MESSAGE_STATUS.REPLACED },
        });
      }

      for (const message of params.messages) {
        await tx.trackedMessage.upsert({
          where: { messageId: message.messageId },
          update: {
            guildId: params.guildId,
            channelId: message.channelId,
            featureType: TRACKED_MESSAGE_FEATURE_TYPE.FWA_BASE_SWAP as any,
            status: incomingIsNewest ? TRACKED_MESSAGE_STATUS.ACTIVE : TRACKED_MESSAGE_STATUS.REPLACED,
            referenceId: params.referenceId ?? null,
            clanTag: params.clanTag,
            expiresAt: params.expiresAt,
            metadata: {
              ...message.metadata,
              ...(syncMessageId ? { syncMessageId } : {}),
            } as any,
          },
          create: {
            guildId: params.guildId,
            channelId: message.channelId,
            messageId: message.messageId,
            featureType: TRACKED_MESSAGE_FEATURE_TYPE.FWA_BASE_SWAP as any,
            status: incomingIsNewest ? TRACKED_MESSAGE_STATUS.ACTIVE : TRACKED_MESSAGE_STATUS.REPLACED,
            referenceId: params.referenceId ?? null,
            clanTag: params.clanTag,
            expiresAt: params.expiresAt,
            metadata: {
              ...message.metadata,
              ...(syncMessageId ? { syncMessageId } : {}),
            } as any,
          },
        });
      }
    });
  }

  async createFwaBaseSwapTrackedMessage(params: {
    guildId: string;
    channelId: string;
    messageId: string;
    clanTag: string;
    expiresAt: Date;
    syncMessageId?: string | null;
    metadata: FwaBaseSwapTrackedMetadata;
  }): Promise<void> {
    await this.createFwaBaseSwapTrackedMessages({
      guildId: params.guildId,
      clanTag: params.clanTag,
      expiresAt: params.expiresAt,
      syncMessageId: params.syncMessageId ?? null,
      messages: [
        {
          channelId: params.channelId,
          messageId: params.messageId,
          metadata: params.metadata,
        },
      ],
    });
  }

  /** Purpose: resolve the latest sync-scoped or current-war-safe FWA base-swap tracked message for a clan. */
  async findLatestActiveFwaBaseSwapTrackedMessageForClan(params: {
    guildId: string;
    clanTag: string;
    database?: Pick<Prisma.TransactionClient, "trackedMessage">;
    syncMessageId?: string | null;
    clanKind?: "FWA" | "CWL";
    currentWar?: FwaBaseSwapCurrentWarIdentity | null;
  }): Promise<FwaBaseSwapTrackedMessageSnapshot | null> {
    const guildId = String(params.guildId ?? "").trim();
    const normalizedClanTag = normalizeChecklistClanTag(String(params.clanTag ?? ""));
    const syncIdentity = normalizeTrackedMessageId(params.syncMessageId ?? null);
    const expectedClanKind = String(params.clanKind ?? "FWA").trim().toUpperCase();
    if (!guildId || !normalizedClanTag) return null;
    const now = new Date();

    const database = params.database ?? prisma;
    const rows = await database.trackedMessage.findMany({
      where: {
        guildId,
        featureType: TRACKED_MESSAGE_FEATURE_TYPE.FWA_BASE_SWAP as any,
        status: { in: [TRACKED_MESSAGE_STATUS.ACTIVE, TRACKED_MESSAGE_STATUS.COMPLETED] },
        expiresAt: { gt: now },
        OR: [
          { clanTag: { equals: normalizedClanTag, mode: "insensitive" } },
          {
            clanTag: {
              equals: normalizedClanTag.replace(/^#/, ""),
              mode: "insensitive",
            },
          },
          {
            clanTag: {
              equals: `#${normalizedClanTag.replace(/^#/, "")}`,
              mode: "insensitive",
            },
          },
        ],
      },
      orderBy: [{ createdAt: "desc" }],
      select: {
        id: true,
        guildId: true,
        channelId: true,
        messageId: true,
        referenceId: true,
        clanTag: true,
        createdAt: true,
        expiresAt: true,
        status: true,
        metadata: true,
      },
    });

    // Discord message IDs are snowflakes, so their numeric order is the successful
    // publication order even when two tracked rows share a DB createdAt (or a
    // slower DB write finishes after a later Discord send).
    const publicationRows = [...rows].sort((left, right) => {
      const leftId = parseDiscordMessageSnowflake(left.messageId);
      const rightId = parseDiscordMessageSnowflake(right.messageId);
      if (leftId !== null && rightId !== null && leftId !== rightId) {
        return leftId > rightId ? -1 : 1;
      }
      if (leftId !== null && rightId === null) return -1;
      if (leftId === null && rightId !== null) return 1;
      return right.createdAt.getTime() - left.createdAt.getTime();
    });

    let rejectedStaleUnscopedCount = 0;
    for (const row of publicationRows) {
      const metadata = parseFwaBaseSwapMetadata(row.metadata);
      if (!metadata) continue;
      // Split part two is a continuation only; part one is the canonical
      // jump target for the successful publication.
      if (!isPrimaryFwaBaseSwapMessage(metadata)) continue;
      const metadataClanKind = String(metadata.clanKind ?? "FWA").trim().toUpperCase();
      if (expectedClanKind && metadataClanKind !== expectedClanKind) continue;
      const rowSyncIdentity = normalizeTrackedMessageId(metadata.syncMessageId ?? null);
      const snapshot = {
        id: row.id,
        guildId: row.guildId,
        channelId: row.channelId,
        messageId: row.messageId,
        referenceId: row.referenceId ?? null,
        clanTag: row.clanTag ?? null,
        createdAt: row.createdAt,
        expiresAt: row.expiresAt ?? null,
        status: row.status as (typeof TRACKED_MESSAGE_STATUS)[keyof typeof TRACKED_MESSAGE_STATUS],
        metadata,
      };
      if (syncIdentity) {
        if (rowSyncIdentity === syncIdentity) {
          console.debug(
            `[tracked-message] fwa_base_swap_lookup guild=${guildId} clan=${normalizedClanTag} syncMessageId=${syncIdentity} selection=matched_sync messageId=${row.messageId} createdAt=${row.createdAt.toISOString()}`,
          );
          return snapshot;
        }
        if (!rowSyncIdentity) {
          rejectedStaleUnscopedCount += 1;
          console.debug(
            `[tracked-message] fwa_base_swap_lookup guild=${guildId} clan=${normalizedClanTag} syncMessageId=${syncIdentity} selection=rejected_stale_unscoped messageId=${row.messageId} createdAt=${row.createdAt.toISOString()}`,
          );
        }
        continue;
      }
      if (!rowSyncIdentity) {
        const ownership = isCurrentWarOwnedUnscopedBaseSwap({
          rowCreatedAt: row.createdAt,
          metadata,
          currentWar: params.currentWar,
          now,
        });
        if (ownership.owned) {
          console.debug(
            `[tracked-message] fwa_base_swap_lookup guild=${guildId} clan=${normalizedClanTag} selection=matched_current_war_unscoped reason=${ownership.reason} status=${row.status} messageId=${row.messageId} createdAt=${row.createdAt.toISOString()}`,
          );
          return snapshot;
        }
        console.debug(
          `[tracked-message] fwa_base_swap_lookup guild=${guildId} clan=${normalizedClanTag} selection=${ownership.reason === "no_safe_current_war_candidate" ? "no_safe_current_war_candidate" : "rejected_previous_war_unscoped"} status=${row.status} messageId=${row.messageId} createdAt=${row.createdAt.toISOString()}`,
        );
      }
    }
    if (syncIdentity) {
      console.debug(
        `[tracked-message] fwa_base_swap_lookup guild=${guildId} clan=${normalizedClanTag} syncMessageId=${syncIdentity} selection=no_match rejectedStaleUnscopedCount=${rejectedStaleUnscopedCount}`,
      );
    }
    return null;
  }

  async getActiveByMessageId(messageId: string) {
    return prisma.trackedMessage.findUnique({ where: { messageId } });
  }

  async findLatestActiveFwaBaseSwapReminderCandidate(params: {
    guildId: string;
    clanTag: string;
  }): Promise<FwaBaseSwapReminderCandidate | null> {
    const now = new Date();
    const normalizedClanTag = String(params.clanTag ?? "").trim();
    if (!params.guildId || !normalizedClanTag) return null;
    const logPrefix = `[fwa base-swap] reminder candidate guild=${params.guildId} clan=${normalizedClanTag}`;

    const rows = await prisma.trackedMessage.findMany({
        where: {
          guildId: params.guildId,
          featureType: TRACKED_MESSAGE_FEATURE_TYPE.FWA_BASE_SWAP as any,
          status: TRACKED_MESSAGE_STATUS.ACTIVE,
        expiresAt: { gt: now },
        OR: [
          { clanTag: { equals: normalizedClanTag, mode: "insensitive" } },
          {
            clanTag: {
              equals: normalizedClanTag.replace(/^#/, ""),
              mode: "insensitive",
            },
          },
          {
            clanTag: {
              equals: `#${normalizedClanTag.replace(/^#/, "")}`,
              mode: "insensitive",
            },
          },
        ],
      },
      orderBy: [{ createdAt: "desc" }],
      select: {
        id: true,
        guildId: true,
        channelId: true,
        messageId: true,
        referenceId: true,
        clanTag: true,
        createdAt: true,
        expiresAt: true,
        metadata: true,
      },
    });

    for (const row of rows) {
      const metadata = parseFwaBaseSwapMetadata(row.metadata);
      if (!metadata) continue;
      const clanKind = String(metadata.clanKind ?? "").trim().toUpperCase();
      if (clanKind === "CWL") {
        console.log(
          `${logPrefix} message=${row.messageId} reference=${row.referenceId ?? row.messageId} skipped=clanKind_cwl`,
        );
        continue;
      }
      if (!metadata.swapReminder) {
        console.log(
          `${logPrefix} message=${row.messageId} reference=${row.referenceId ?? row.messageId} skipped=swapReminder_false`,
        );
        continue;
      }
      if (!metadata.entries.some((entry) => entry.section === "fwa_bases")) {
        console.log(
          `${logPrefix} message=${row.messageId} reference=${row.referenceId ?? row.messageId} skipped=no_fwa_bases_entry`,
        );
        continue;
      }
      console.log(
        `${logPrefix} message=${row.messageId} reference=${row.referenceId ?? row.messageId} selected=true`,
      );
      return {
        id: row.id,
        guildId: row.guildId,
        channelId: row.channelId,
        messageId: row.messageId,
        referenceId: row.referenceId ?? null,
        clanTag: row.clanTag ?? null,
        createdAt: row.createdAt,
        expiresAt: row.expiresAt ?? null,
        metadata,
      };
    }

    console.log(`${logPrefix} selected=false reason=no_qualifying_candidate`);
    return null;
  }

  async claimFwaBaseSwapBattleDayReminder(params: {
    guildId: string;
    clanTag: string;
    referenceId: string;
    battleDayIdentity?: string | null;
  }): Promise<boolean> {
    const guildId = String(params.guildId ?? "").trim();
    const clanTag = normalizeTagBare(params.clanTag);
    const referenceId = String(params.referenceId ?? "").trim();
    if (!guildId || !clanTag || !referenceId) return false;

    const claimKey = buildFwaBaseSwapBattleDayReminderClaimKey({
      guildId,
      clanTag,
      referenceId,
      battleDayIdentity: params.battleDayIdentity ?? null,
    });
    const rows = await prisma.trackedMessage.findMany({
      where: {
        guildId,
        featureType: TRACKED_MESSAGE_FEATURE_TYPE.FWA_BASE_SWAP,
        status: TRACKED_MESSAGE_STATUS.ACTIVE,
        expiresAt: { gt: new Date() },
        OR: [
          { referenceId },
          { messageId: referenceId },
          { clanTag: { equals: clanTag, mode: "insensitive" } },
          { clanTag: { equals: `#${clanTag}`, mode: "insensitive" } },
        ],
      },
      orderBy: [{ createdAt: "desc" }],
      select: { id: true },
    });
    if (rows.length === 0) return false;

    const existingClaim = await prisma.trackedMessageClaim.findFirst({
      where: {
        trackedMessageId: { in: rows.map((row) => row.id) },
        userId: claimKey,
        clanTag: claimKey,
      },
      select: { id: true },
    });
    if (existingClaim) return false;

    const claimed = await prisma.trackedMessageClaim.createMany({
      data: [
        {
          trackedMessageId: rows[0].id,
          userId: claimKey,
          clanTag: claimKey,
        },
      ],
      skipDuplicates: true,
    });
    return claimed.count > 0;
  }

  async markMessageDeleted(messageId: string): Promise<void> {
    const tracked = await prisma.trackedMessage.findUnique({ where: { messageId } });
    if (!tracked) return;
    if (tracked.status === TRACKED_MESSAGE_STATUS.DELETED) return;
    await prisma.$transaction([
      prisma.trackedMessage.update({
        where: { messageId },
        data: { status: TRACKED_MESSAGE_STATUS.DELETED },
      }),
      ...(tracked.referenceId
        ? []
        : [
            prisma.trackedMessage.updateMany({
              where: {
                referenceId: messageId,
                featureType: TRACKED_MESSAGE_FEATURE_TYPE.SYNC_TIME_POST,
                status: TRACKED_MESSAGE_STATUS.ACTIVE,
              },
              data: { status: TRACKED_MESSAGE_STATUS.DELETED },
            }),
          ]),
    ]);
  }

  async handleFwaBaseSwapReaction(params: {
    messageId: string;
    reactorUserId: string;
    message: {
      id: string;
      channelId: string;
      edit: (payload: {
        content: string;
        allowedMentions: { users: string[]; roles?: string[] };
      }) => Promise<unknown>;
    };
    render: (metadata: FwaBaseSwapTrackedMetadata) => string;
    resolveMessageForEdit?: (input: {
      channelId: string;
      messageId: string;
    }) => Promise<
      | {
          edit: (payload: {
            content: string;
            allowedMentions: { users: string[]; roles?: string[] };
          }) => Promise<unknown>;
        }
      | null
    >;
  }): Promise<boolean> {
    const tracked = await prisma.trackedMessage.findUnique({ where: { messageId: params.messageId } });
    if (!tracked || tracked.status !== TRACKED_MESSAGE_STATUS.ACTIVE) return false;
    if (tracked.featureType !== TRACKED_MESSAGE_FEATURE_TYPE.FWA_BASE_SWAP) return false;

    const metadata = parseFwaBaseSwapMetadata(tracked.metadata);
    if (!metadata) {
      await prisma.trackedMessage.update({
        where: { messageId: params.messageId },
        data: { status: TRACKED_MESSAGE_STATUS.EXPIRED },
      });
      return false;
    }

    const acknowledged = metadata.entries.filter(
      (entry) => entry.discordUserId === params.reactorUserId && !entry.acknowledged,
    );
    if (acknowledged.length === 0) return false;
    for (const entry of acknowledged) entry.acknowledged = true;
    // Stored before the edits, so a Discord failure cannot lose the time of the reaction.
    await recordBaseSwapAcknowledgments({
      tracked,
      clanKind: metadata.clanKind ?? "FWA",
      warStartTimeIso: metadata.warStartTimeIso ?? null,
      discordUserId: params.reactorUserId,
      entries: acknowledged,
    });

    const relatedRows =
      tracked.referenceId
        ? await prisma.trackedMessage.findMany({
            where: {
              referenceId: tracked.referenceId,
              featureType: TRACKED_MESSAGE_FEATURE_TYPE.FWA_BASE_SWAP,
              ...activeWhere(TRACKED_MESSAGE_FEATURE_TYPE.FWA_BASE_SWAP),
            },
            orderBy: [{ createdAt: "asc" }],
          })
        : [tracked];
    const rowsToUpdate = relatedRows.length > 0 ? relatedRows : [tracked];

    for (const row of rowsToUpdate) {
      const rowMetadataRaw = parseFwaBaseSwapMetadata(row.metadata);
      if (!rowMetadataRaw) continue;
      const rowMetadata: FwaBaseSwapTrackedMetadata = {
        ...rowMetadataRaw,
        entries: metadata.entries.map((entry) => ({ ...entry })),
      };
      const editTarget =
        row.messageId === params.message.id
          ? params.message
          : params.resolveMessageForEdit
            ? await params.resolveMessageForEdit({
                channelId: row.channelId,
                messageId: row.messageId,
              })
            : null;
      if (!editTarget) continue;
      await editTarget.edit({
        content: params.render(rowMetadata),
        // The post was already pinged when first published; edits must never notify everyone again.
        allowedMentions: { users: [] },
      });
    }

    const allAcknowledged = metadata.entries.every((entry) => !entry.discordUserId || entry.acknowledged);
    await prisma.$transaction(
      rowsToUpdate.map((row) => {
        const rowMetadataRaw = parseFwaBaseSwapMetadata(row.metadata);
        if (!rowMetadataRaw) {
          return prisma.trackedMessage.update({
            where: { messageId: row.messageId },
            data: { status: TRACKED_MESSAGE_STATUS.EXPIRED },
          });
        }
        return prisma.trackedMessage.update({
          where: { messageId: row.messageId },
          data: {
            status: allAcknowledged
              ? TRACKED_MESSAGE_STATUS.COMPLETED
              : TRACKED_MESSAGE_STATUS.ACTIVE,
            metadata: {
              ...rowMetadataRaw,
              entries: metadata.entries.map((entry) => ({ ...entry })),
            } as any,
          },
        });
      }),
    );
    return true;
  }

  async createSyncTimeTrackedMessage(params: {
    guildId: string;
    channelId: string;
    messageId: string;
    remindAt?: Date | null;
    expiresAt: Date;
    referenceId?: string | null;
    metadata: SyncTimeTrackedMetadata;
  }): Promise<void> {
    await prisma.trackedMessage.upsert({
      where: { messageId: params.messageId },
      update: {
        guildId: params.guildId,
        channelId: params.channelId,
        featureType: TRACKED_MESSAGE_FEATURE_TYPE.SYNC_TIME_POST as any,
        status: TRACKED_MESSAGE_STATUS.ACTIVE,
        referenceId: params.referenceId ?? null,
        remindAt: params.remindAt ?? null,
        expiresAt: params.expiresAt,
        metadata: params.metadata as any,
      },
      create: {
        guildId: params.guildId,
        channelId: params.channelId,
        messageId: params.messageId,
        featureType: TRACKED_MESSAGE_FEATURE_TYPE.SYNC_TIME_POST as any,
        status: TRACKED_MESSAGE_STATUS.ACTIVE,
        referenceId: params.referenceId ?? null,
        remindAt: params.remindAt ?? null,
        expiresAt: params.expiresAt,
        metadata: params.metadata as any,
      },
    });
  }

  async replacePriorRootSyncTimeTrackedMessagesForGuildAndCreate(params: {
    guildId: string;
    channelId: string;
    messageId: string;
    remindAt?: Date | null;
    expiresAt: Date;
    metadata: SyncTimeTrackedMetadata;
  }): Promise<number> {
    const guildId = String(params.guildId ?? "").trim();
    const channelId = String(params.channelId ?? "").trim();
    const messageId = String(params.messageId ?? "").trim();
    const remindAt = params.remindAt ?? null;
    const expiresAt = params.expiresAt;
    const metadata = params.metadata;
    if (!guildId || !channelId || !messageId || !(expiresAt instanceof Date)) {
      throw new Error("Missing required sync root ownership fields.");
    }

    const syncEpochSeconds = Number(metadata.syncEpochSeconds);
    if (!Number.isFinite(syncEpochSeconds)) {
      throw new Error("Missing sync epoch metadata for sync root ownership.");
    }

    const replacedRootCount = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw(Prisma.sql`
        SELECT pg_advisory_xact_lock(hashtext(${guildId})::bigint)
      `);

      const replaced = await tx.trackedMessage.updateMany({
        where: {
          ...activeRootSyncWhere(guildId),
          messageId: { not: messageId },
        },
        data: {
          status: TRACKED_MESSAGE_STATUS.REPLACED,
        },
      });

      await tx.trackedMessage.upsert({
        where: { messageId },
        update: {
          guildId,
          channelId,
          featureType: TRACKED_MESSAGE_FEATURE_TYPE.SYNC_TIME_POST as any,
          status: TRACKED_MESSAGE_STATUS.ACTIVE,
          referenceId: null,
          remindAt,
          expiresAt,
          metadata: metadata as any,
        },
        create: {
          guildId,
          channelId,
          messageId,
          featureType: TRACKED_MESSAGE_FEATURE_TYPE.SYNC_TIME_POST as any,
          status: TRACKED_MESSAGE_STATUS.ACTIVE,
          referenceId: null,
          remindAt,
          expiresAt,
          metadata: metadata as any,
        },
      });

      return replaced.count;
    });

    console.info(
      `[tracked-message] sync_root_ownership_switched guild_id=${guildId} new_message_id=${messageId} replaced_root_count=${replacedRootCount} sync_epoch=${syncEpochSeconds}`,
    );

    return replacedRootCount;
  }

  async createSyncReadinessTrackedMessage(params: {
    guildId: string;
    channelId: string;
    messageId: string;
    referenceId?: string | null;
    metadata: SyncReadinessTrackedMetadata;
  }): Promise<void> {
    await prisma.trackedMessage.upsert({
      where: { messageId: params.messageId },
      update: {
        guildId: params.guildId,
        channelId: params.channelId,
        featureType: TRACKED_MESSAGE_FEATURE_TYPE.SYNC_TIME_POST as any,
        status: TRACKED_MESSAGE_STATUS.COMPLETED,
        referenceId: params.referenceId ?? params.messageId,
        remindAt: null,
        expiresAt: null,
        metadata: params.metadata as any,
      },
      create: {
        guildId: params.guildId,
        channelId: params.channelId,
        messageId: params.messageId,
        featureType: TRACKED_MESSAGE_FEATURE_TYPE.SYNC_TIME_POST as any,
        status: TRACKED_MESSAGE_STATUS.COMPLETED,
        referenceId: params.referenceId ?? params.messageId,
        remindAt: null,
        expiresAt: null,
        metadata: params.metadata as any,
      },
    });
  }

  async replacePriorSyncReadinessTrackedMessagesForGuildAndCreate(params: {
    guildId: string;
    channelId: string;
    messageId: string;
    referenceId?: string | null;
    metadata: SyncReadinessTrackedMetadata;
  }): Promise<number> {
    return prisma.$transaction(async (tx) => {
      const rows = await tx.trackedMessage.findMany({
        where: {
          guildId: String(params.guildId ?? "").trim(),
          messageId: { not: String(params.messageId ?? "").trim() },
          featureType: TRACKED_MESSAGE_FEATURE_TYPE.SYNC_TIME_POST as any,
          status: { in: [TRACKED_MESSAGE_STATUS.ACTIVE, TRACKED_MESSAGE_STATUS.COMPLETED] },
        },
        orderBy: [{ createdAt: "asc" }],
      });

      let replacedCount = 0;
      for (const row of rows) {
        const metadata = row.metadata as Record<string, unknown> | null;
        if (!metadata || metadata.readinessEnabled !== true || typeof metadata.createdAtIso !== "string") {
          continue;
        }
        await tx.trackedMessage.update({
          where: { messageId: row.messageId },
          data: { status: TRACKED_MESSAGE_STATUS.REPLACED },
        });
        replacedCount += 1;
      }

      await tx.trackedMessage.upsert({
        where: { messageId: params.messageId },
        update: {
          guildId: params.guildId,
          channelId: params.channelId,
          featureType: TRACKED_MESSAGE_FEATURE_TYPE.SYNC_TIME_POST as any,
          status: TRACKED_MESSAGE_STATUS.COMPLETED,
          referenceId: params.referenceId ?? params.messageId,
          remindAt: null,
          expiresAt: null,
          metadata: params.metadata as any,
        },
        create: {
          guildId: params.guildId,
          channelId: params.channelId,
          messageId: params.messageId,
          featureType: TRACKED_MESSAGE_FEATURE_TYPE.SYNC_TIME_POST as any,
          status: TRACKED_MESSAGE_STATUS.COMPLETED,
          referenceId: params.referenceId ?? params.messageId,
          remindAt: null,
          expiresAt: null,
          metadata: params.metadata as any,
        },
      });

      return replacedCount;
    });
  }

  async replacePriorSyncReadinessTrackedMessagesForGuild(params: {
    guildId: string;
    currentMessageId: string;
  }): Promise<number> {
    const rows = await prisma.trackedMessage.findMany({
      where: {
        guildId: String(params.guildId ?? "").trim(),
        messageId: { not: String(params.currentMessageId ?? "").trim() },
        featureType: TRACKED_MESSAGE_FEATURE_TYPE.SYNC_TIME_POST as any,
        status: { in: [TRACKED_MESSAGE_STATUS.ACTIVE, TRACKED_MESSAGE_STATUS.COMPLETED] },
      },
      orderBy: [{ createdAt: "asc" }],
    });

    let replacedCount = 0;
    for (const row of rows) {
      const metadata = row.metadata as Record<string, unknown> | null;
      if (!metadata || metadata.readinessEnabled !== true || typeof metadata.createdAtIso !== "string") {
        continue;
      }
      await prisma.trackedMessage.update({
        where: { messageId: row.messageId },
        data: { status: TRACKED_MESSAGE_STATUS.REPLACED },
      });
      replacedCount += 1;
    }
    return replacedCount;
  }

  async createFwaMatchChecklistTrackedMessage(params: {
    guildId: string;
    channelId: string;
    messageId: string;
    clanTag?: string | null;
    expiresAt?: Date | null;
    referenceId?: string | null;
    metadata: FwaMatchChecklistTrackedMetadata;
  }): Promise<void> {
    await prisma.trackedMessage.upsert({
      where: { messageId: params.messageId },
      update: {
        guildId: params.guildId,
        channelId: params.channelId,
        featureType: TRACKED_MESSAGE_FEATURE_TYPE.FWA_MATCH_CHECKLIST as any,
        status: TRACKED_MESSAGE_STATUS.ACTIVE,
        referenceId: params.referenceId ?? null,
        clanTag: params.clanTag ?? null,
        expiresAt: params.expiresAt ?? null,
        metadata: params.metadata as any,
      },
      create: {
        guildId: params.guildId,
        channelId: params.channelId,
        messageId: params.messageId,
        featureType: TRACKED_MESSAGE_FEATURE_TYPE.FWA_MATCH_CHECKLIST as any,
        status: TRACKED_MESSAGE_STATUS.ACTIVE,
        referenceId: params.referenceId ?? null,
        clanTag: params.clanTag ?? null,
        expiresAt: params.expiresAt ?? null,
        metadata: params.metadata as any,
      },
    });
  }

  async claimFwaMatchChecklistPublication(params: {
    guildId: string;
    syncMessageId: string;
    viewType: FwaMatchChecklistViewType | string | null | undefined;
  }): Promise<{
    claimed: boolean;
    claimKey: string | null;
    sourceTrackedMessageId: string | null;
    claimCreatedAt: Date | null;
  }> {
    const guildId = String(params.guildId ?? "").trim();
    const syncMessageId = normalizeTrackedMessageId(params.syncMessageId ?? null);
    const claimKey = buildFwaMatchChecklistPublicationClaimKey({
      guildId,
      syncMessageId: syncMessageId ?? "",
      viewType: params.viewType,
    });
    if (!guildId || !syncMessageId || !claimKey) {
      return {
        claimed: false,
        claimKey: null,
        sourceTrackedMessageId: null,
        claimCreatedAt: null,
      };
    }

    const sourceTracked = await prisma.trackedMessage.findUnique({
      where: { messageId: syncMessageId },
      select: { id: true, guildId: true, messageId: true, featureType: true },
    });
    if (
      !sourceTracked ||
      sourceTracked.guildId !== guildId ||
      (sourceTracked.featureType as string) !== TRACKED_MESSAGE_FEATURE_TYPE.SYNC_TIME_POST
    ) {
      return {
        claimed: false,
        claimKey,
        sourceTrackedMessageId: sourceTracked?.id ?? null,
        claimCreatedAt: null,
      };
    }

    const claimed = await prisma.trackedMessageClaim.createMany({
      data: [
        {
          trackedMessageId: sourceTracked.id,
          userId: claimKey,
          clanTag: claimKey,
        },
      ],
      skipDuplicates: true,
    });

    return {
      claimed: claimed.count > 0,
      claimKey,
      sourceTrackedMessageId: sourceTracked.id,
      claimCreatedAt: await prisma.trackedMessageClaim.findFirst({
        where: { trackedMessageId: sourceTracked.id, userId: claimKey, clanTag: claimKey },
        select: { createdAt: true },
      }).then((row) => row?.createdAt ?? null),
    };
  }

  async releaseFwaMatchChecklistPublicationClaim(params: {
    sourceTrackedMessageId: string;
    claimKey: string;
  }): Promise<boolean> {
    const sourceTrackedMessageId = String(params.sourceTrackedMessageId ?? "").trim();
    const claimKey = String(params.claimKey ?? "").trim();
    if (!sourceTrackedMessageId || !claimKey) return false;

    const result = await prisma.trackedMessageClaim.deleteMany({
      where: {
        trackedMessageId: sourceTrackedMessageId,
        userId: claimKey,
        clanTag: claimKey,
      },
    });
    return result.count > 0;
  }

  async findFwaMatchChecklistPublicationBySyncReference(params: {
    guildId: string;
    syncMessageId: string;
    viewType: FwaMatchChecklistViewType | string | null | undefined;
  }): Promise<{
    id: string;
    messageId: string;
    referenceId: string | null;
    guildId: string;
    channelId: string;
    expiresAt: Date | null;
    status: (typeof TRACKED_MESSAGE_STATUS)[keyof typeof TRACKED_MESSAGE_STATUS];
    metadata: unknown;
  } | null> {
    const guildId = String(params.guildId ?? "").trim();
    const syncMessageId = normalizeTrackedMessageId(params.syncMessageId ?? null);
    const kind = normalizeFwaMatchChecklistKind(params.viewType);
    if (!guildId || !syncMessageId || !kind) return null;

    const rows = await prisma.trackedMessage.findMany({
      where: {
        guildId,
        referenceId: syncMessageId,
        featureType: TRACKED_MESSAGE_FEATURE_TYPE.FWA_MATCH_CHECKLIST as any,
      },
      orderBy: [{ createdAt: "desc" }],
      select: {
        id: true,
        guildId: true,
        channelId: true,
        messageId: true,
        referenceId: true,
        expiresAt: true,
        status: true,
        metadata: true,
      },
    });

    for (const row of rows) {
      const metadata = parseFwaMatchChecklistMetadata(row.metadata);
      if (!metadata) continue;
      if (metadata.kind !== kind) continue;
      return {
        id: row.id,
        guildId: row.guildId,
        channelId: row.channelId,
        messageId: row.messageId,
        referenceId: row.referenceId ?? null,
        expiresAt: row.expiresAt ?? null,
        status: row.status,
        metadata: row.metadata,
      };
    }

    return null;
  }

  /** Purpose: bulk-discover active checklist targets owned by each guild's latest legitimate sync root. */
  async findCurrentFwaMatchChecklistAutoRefreshTargets(
    nowMs: number = Date.now(),
    scope?: { guildId?: string; syncReference?: string },
  ): Promise<FwaMatchChecklistAutoRefreshTarget[]> {
    const checklistRows = await prisma.trackedMessage.findMany({
      where: {
        ...(scope?.guildId ? { guildId: scope.guildId } : {}),
        featureType: TRACKED_MESSAGE_FEATURE_TYPE.FWA_MATCH_CHECKLIST as any,
        status: TRACKED_MESSAGE_STATUS.ACTIVE,
        referenceId: scope?.syncReference ?? { not: null },
        expiresAt: { gt: new Date(nowMs) },
      },
      orderBy: [{ createdAt: "asc" }],
      take: 1000,
      select: {
        guildId: true,
        channelId: true,
        messageId: true,
        referenceId: true,
        expiresAt: true,
        status: true,
        metadata: true,
      },
    });
    if (checklistRows.length === 0) return [];

    const guildIds = [...new Set(checklistRows.map((row) => row.guildId).filter(Boolean))];
    const rootRows = await prisma.trackedMessage.findMany({
      where: {
        guildId: { in: guildIds },
        featureType: TRACKED_MESSAGE_FEATURE_TYPE.SYNC_TIME_POST as any,
        referenceId: null,
        status: { in: [TRACKED_MESSAGE_STATUS.ACTIVE, TRACKED_MESSAGE_STATUS.EXPIRED] },
        createdAt: { lte: new Date(nowMs) },
      },
      orderBy: [{ createdAt: "desc" }, { messageId: "desc" }],
      take: 2000,
      select: {
        guildId: true,
        messageId: true,
        createdAt: true,
        metadata: true,
      },
    });
    const latestRootByGuild = new Map<
      string,
      { messageId: string; syncEpochSeconds: number; createdAt: Date }
    >();
    for (const root of rootRows) {
      const metadata = parseSyncTimeMetadata(root.metadata);
      if (!metadata) continue;
      const current = latestRootByGuild.get(root.guildId);
      if (
        !current ||
        root.createdAt.getTime() > current.createdAt.getTime() ||
        (root.createdAt.getTime() === current.createdAt.getTime() &&
          root.messageId > current.messageId)
      ) {
        latestRootByGuild.set(root.guildId, {
          messageId: root.messageId,
          syncEpochSeconds: metadata.syncEpochSeconds,
          createdAt: root.createdAt,
        });
      }
    }

    return checklistRows.flatMap((row) => {
      const referenceId = normalizeTrackedMessageId(row.referenceId ?? null);
      const latestRoot = referenceId ? latestRootByGuild.get(row.guildId) : null;
      if (
        !referenceId ||
        !latestRoot ||
        latestRoot.messageId !== referenceId ||
        !(row.expiresAt instanceof Date) ||
        !Number.isFinite(row.expiresAt.getTime())
      ) {
        return [];
      }
      return [{
        guildId: row.guildId,
        channelId: row.channelId,
        messageId: row.messageId,
        referenceId,
        expiresAt: row.expiresAt,
        status: row.status,
        metadata: row.metadata,
        syncIdentity: latestRoot.messageId,
        syncEpochSeconds: latestRoot.syncEpochSeconds,
      }];
    });
  }

  /** Purpose: atomically claim one persisted automatic-refresh interval without holding a network transaction. */
  async claimFwaMatchChecklistAutoRefresh(params: {
    messageId: string;
    nowMs: number;
    safetyCutoffAtMs: number;
    intervalMs: number;
    syncEpochMs?: number;
  }): Promise<FwaMatchChecklistAutoRefreshClaim> {
    const tracked = await prisma.trackedMessage.findUnique({
      where: { messageId: params.messageId },
    });
    if (!tracked || tracked.status !== TRACKED_MESSAGE_STATUS.ACTIVE) {
      return { claimed: false, reason: "expired", claimToken: null, metadata: null };
    }
    if (!(tracked.expiresAt instanceof Date) || tracked.expiresAt.getTime() <= params.nowMs) {
      return { claimed: false, reason: "expired", claimToken: null, metadata: null };
    }
    const metadata = parseFwaMatchChecklistMetadata(tracked.metadata);
    if (!metadata) {
      return { claimed: false, reason: "missing_metadata", claimToken: null, metadata: null };
    }
    const hasUnboundFwaBasesRows =
      metadata.kind === "bases_checklist" &&
      metadata.rows.some(
        (row) =>
          String(row.matchType ?? "").trim().toUpperCase() === "FWA" &&
          row.basesStatus !== "skipped" &&
          row.basesStatus !== "all_good" &&
          !row.rosterDigest,
      );
    const reopen =
      hasUnboundFwaBasesRows ||
      metadata.rows.some((row) => isProvisionalFwaMatchChecklistRow(row, params.syncEpochMs));
    if (metadata.autoRefreshCompletedAtIso && !reopen) {
      return { claimed: false, reason: "completed", claimToken: null, metadata };
    }
    if (metadata.autoRefreshStoppedAtIso) {
      return { claimed: false, reason: "stopped", claimToken: null, metadata };
    }
    if (params.nowMs >= params.safetyCutoffAtMs) {
      const stoppedAtIso = new Date(params.nowMs).toISOString();
      const stoppedMetadata: FwaMatchChecklistTrackedMetadata = {
        ...metadata,
        autoRefreshStoppedAtIso: stoppedAtIso,
        autoRefreshClaimToken: null,
      };
      await prisma.trackedMessage
        .updateMany({
          where: {
            id: tracked.id,
            status: TRACKED_MESSAGE_STATUS.ACTIVE,
            metadata: tracked.metadata as any,
          },
          data: { metadata: stoppedMetadata as any },
        })
        .catch(() => undefined);
      return { claimed: false, reason: "stopped", claimToken: null, metadata };
    }
    const anchorMs = Date.parse(metadata.createdAtIso);
    if (!Number.isFinite(anchorMs)) {
      return { claimed: false, reason: "missing_metadata", claimToken: null, metadata };
    }
    const elapsedMs = params.nowMs - anchorMs;
    if (elapsedMs < params.intervalMs) {
      return { claimed: false, reason: "not_due", claimToken: null, metadata };
    }
    const cadenceSlotAtMs = anchorMs + Math.floor(elapsedMs / params.intervalMs) * params.intervalMs;
    const lastAttemptMs = metadata.autoRefreshLastAttemptAtIso
      ? Date.parse(metadata.autoRefreshLastAttemptAtIso)
      : NaN;
    if (Number.isFinite(lastAttemptMs) && lastAttemptMs >= cadenceSlotAtMs) {
      return { claimed: false, reason: "not_due", claimToken: null, metadata };
    }

    const claimToken = `fwa-checklist-auto-refresh:${params.messageId}:${params.nowMs}:${Math.random().toString(36).slice(2)}`;
    const nextMetadata: FwaMatchChecklistTrackedMetadata = {
      ...metadata,
      ...(reopen ? { autoRefreshCompletedAtIso: null } : {}),
      autoRefreshLastAttemptAtIso: new Date(params.nowMs).toISOString(),
      autoRefreshClaimToken: claimToken,
    };
    const claimed = await prisma.trackedMessage.updateMany({
      where: {
        id: tracked.id,
        status: TRACKED_MESSAGE_STATUS.ACTIVE,
        expiresAt: { gt: new Date(params.nowMs) },
        metadata: tracked.metadata as any,
      },
      data: { metadata: nextMetadata as any },
    });
    if (claimed.count !== 1) {
      return { claimed: false, reason: "concurrent_update", claimToken: null, metadata };
    }
    return { claimed: true, reason: "claimed", claimToken, metadata: nextMetadata };
  }

  /** Purpose: persist automatic-refresh completion/stop state only if this worker still owns its claim. */
  async finalizeFwaMatchChecklistAutoRefresh(params: {
    messageId: string;
    claimToken: string;
    expectedTrackedClanTags?: string[] | null;
    completedAtIso?: string | null;
    stoppedAtIso?: string | null;
  }): Promise<boolean> {
    const tracked = await prisma.trackedMessage.findUnique({
      where: { messageId: params.messageId },
    });
    if (!tracked || tracked.status !== TRACKED_MESSAGE_STATUS.ACTIVE) return false;
    const metadata = parseFwaMatchChecklistMetadata(tracked.metadata);
    if (!metadata || metadata.autoRefreshClaimToken !== params.claimToken) return false;
    const nextMetadata: FwaMatchChecklistTrackedMetadata = {
      ...metadata,
      autoRefreshClaimToken: null,
      ...(params.expectedTrackedClanTags
        ? { expectedTrackedClanTags: params.expectedTrackedClanTags }
        : {}),
      ...(params.completedAtIso ? { autoRefreshCompletedAtIso: params.completedAtIso } : {}),
      ...(params.stoppedAtIso ? { autoRefreshStoppedAtIso: params.stoppedAtIso } : {}),
    };
    const updated = await prisma.trackedMessage.updateMany({
      where: {
        id: tracked.id,
        status: TRACKED_MESSAGE_STATUS.ACTIVE,
        metadata: tracked.metadata as any,
      },
      data: { metadata: nextMetadata as any },
    });
    return updated.count === 1;
  }

  async claimFwaBasesChecklistReminderMarker(params: {
    guildId: string;
    channelId: string;
    clanTag: string;
    clanName?: string | null;
    warId?: string | number | null;
    opponentTag?: string | null;
    warStartTime?: Date | null;
    bucketHours: number;
    destinationChannelId?: string | null;
    destinationChannelKind?: "leader" | "notify" | "log" | null;
    clanRoleId?: string | null;
    createdByUserId?: string | null;
    createdAtIso?: string | null;
  }): Promise<boolean> {
    const messageId = buildFwaBasesChecklistReminderMessageId({
      guildId: params.guildId,
      clanTag: params.clanTag,
      warId: params.warId ?? null,
      opponentTag: params.opponentTag ?? null,
      warStartTime: params.warStartTime ?? null,
      bucketHours: params.bucketHours,
    });
    if (!messageId) return false;

    const createdByUserId = String(params.createdByUserId ?? "system").trim() || "system";
    const createdAtIso = String(params.createdAtIso ?? "").trim() || new Date().toISOString();
    const clanTag = normalizeChecklistClanTag(params.clanTag);
    const clanName = String(params.clanName ?? "").trim() || null;
    const metadata: FwaBasesChecklistReminderMetadata = {
      kind: "bases_check_reminder",
      createdByUserId,
      createdAtIso,
      guildId: String(params.guildId ?? "").trim(),
      clanTag,
      clanName,
      warId: normalizeWarIdText(params.warId ?? null),
      opponentTag: normalizeChecklistClanTag(String(params.opponentTag ?? "")) || null,
      warStartTimeIso: normalizeDateTimeIso(params.warStartTime ?? null),
      bucketHours: Math.trunc(Number(params.bucketHours)),
      destinationChannelId: String(params.destinationChannelId ?? "").trim() || null,
      destinationChannelKind:
        params.destinationChannelKind === "leader" ||
        params.destinationChannelKind === "notify" ||
        params.destinationChannelKind === "log"
          ? params.destinationChannelKind
          : null,
      clanRoleId: String(params.clanRoleId ?? "").trim() || null,
    };
    const markerData = {
      guildId: String(params.guildId ?? "").trim(),
      channelId:
        String(params.channelId ?? "").trim() ||
        String(params.destinationChannelId ?? "").trim() ||
        "missing-channel",
      messageId,
      featureType: TRACKED_MESSAGE_FEATURE_TYPE.FWA_MATCH_CHECKLIST as any,
      status: TRACKED_MESSAGE_STATUS.ACTIVE,
      referenceId: null,
      clanTag,
      expiresAt: params.warStartTime ?? null,
      metadata: metadata as any,
    };

    try {
      await prisma.trackedMessage.create({
        data: markerData,
      });
      return true;
    } catch (err) {
      const code = (err as { code?: string } | null | undefined)?.code ?? "";
      if (code === "P2002") {
        const reactivated = await prisma.trackedMessage.updateMany({
          where: {
            messageId,
            featureType: TRACKED_MESSAGE_FEATURE_TYPE.FWA_MATCH_CHECKLIST as any,
            status: TRACKED_MESSAGE_STATUS.REPLACED,
          },
          data: markerData,
        });
        return reactivated.count === 1;
      }
      throw err;
    }
  }

  /** Purpose: release a reminder marker that was claimed but never delivered, allowing a later retry. */
  async releaseFwaBasesChecklistReminderMarker(params: {
    guildId: string;
    clanTag: string;
    warId?: string | number | null;
    opponentTag?: string | null;
    warStartTime?: Date | null;
    bucketHours: number;
    claimCreatedAtIso: string;
  }): Promise<boolean> {
    const messageId = buildFwaBasesChecklistReminderMessageId({
      guildId: params.guildId,
      clanTag: params.clanTag,
      warId: params.warId ?? null,
      opponentTag: params.opponentTag ?? null,
      warStartTime: params.warStartTime ?? null,
      bucketHours: params.bucketHours,
    });
    if (!messageId) return false;

    const row = await prisma.trackedMessage.findUnique({
      where: { messageId },
    });
    if (
      !row ||
      row.featureType !== TRACKED_MESSAGE_FEATURE_TYPE.FWA_MATCH_CHECKLIST ||
      row.status !== TRACKED_MESSAGE_STATUS.ACTIVE
    ) {
      return false;
    }
    const metadata = row.metadata as Partial<FwaBasesChecklistReminderMetadata> | null;
    if (
      metadata?.kind !== "bases_check_reminder" ||
      metadata.createdAtIso !== String(params.claimCreatedAtIso ?? "").trim()
    ) {
      return false;
    }

    const released = await prisma.trackedMessage.updateMany({
      where: {
        id: row.id,
        status: TRACKED_MESSAGE_STATUS.ACTIVE,
        metadata: { equals: row.metadata as any },
      },
      data: { status: TRACKED_MESSAGE_STATUS.REPLACED },
    });
    return released.count === 1;
  }

  async replaceOlderFwaMatchChecklistMessages(params: {
    guildId: string;
    channelId: string;
    messageId: string;
    resolveMessageForCleanup?: (input: {
      channelId: string;
      messageId: string;
    }) => Promise<
      | {
          pinned?: boolean | null;
          unpin: () => Promise<unknown>;
        }
      | null
    >;
  }): Promise<number> {
    const rows = await prisma.trackedMessage.findMany({
      where: {
        guildId: String(params.guildId ?? "").trim(),
        channelId: String(params.channelId ?? "").trim(),
        messageId: { not: String(params.messageId ?? "").trim() },
        featureType: TRACKED_MESSAGE_FEATURE_TYPE.FWA_MATCH_CHECKLIST as any,
        status: TRACKED_MESSAGE_STATUS.ACTIVE,
      },
      orderBy: [{ createdAt: "asc" }],
    });

    let replacedCount = 0;
    for (const row of rows) {
      if (resolveFwaMatchChecklistViewType(row.metadata) !== "Bases") continue;
      const currentMessage =
        params.resolveMessageForCleanup
          ? await params.resolveMessageForCleanup({
              channelId: row.channelId,
              messageId: row.messageId,
            }).catch((err) => {
              console.error(
                `[tracked-message] fwa checklist cleanup fetch failed guild=${params.guildId} channel=${params.channelId} message=${row.messageId} error=${formatError(err)}`,
              );
              return null;
            })
          : null;
      if (!currentMessage) {
        console.error(
          `[tracked-message] fwa checklist cleanup missing message guild=${params.guildId} channel=${params.channelId} message=${row.messageId}`,
        );
      } else if (currentMessage.pinned !== false) {
        await currentMessage.unpin().catch((err) => {
          console.error(
            `[tracked-message] fwa checklist cleanup unpin failed guild=${params.guildId} channel=${params.channelId} message=${row.messageId} error=${formatError(err)}`,
          );
        });
      }

      await prisma.trackedMessage.update({
        where: { messageId: row.messageId },
        data: { status: TRACKED_MESSAGE_STATUS.REPLACED },
      });
      replacedCount += 1;
    }

    return replacedCount;
  }

  async setFwaMatchChecklistBasesCompletion(params: {
    guildId: string;
    channelId: string;
    createdByUserId: string;
    clanTag: string;
    clanName?: string | null;
    warId?: string | number | null;
    warStartTime?: Date | null;
    opponentTag?: string | null;
    checked: boolean;
    completionActorUserId?: string | null;
    syncMessageId?: string | null;
    syncReferenceId?: string | null;
    /** Roster tags the confirming human reviewed; omitted when unproven (legacy-compatible). */
    reviewedRosterTags?: readonly string[] | null;
  }): Promise<FwaMatchChecklistBasesCompletionTransition> {
    const canonicalMessageId = buildFwaMatchChecklistBasesCompletionKey({
      guildId: params.guildId,
      clanTag: params.clanTag,
      warId: params.warId ?? null,
      opponentTag: params.opponentTag ?? null,
      warStartTime: params.warStartTime ?? null,
      syncMessageId: params.syncMessageId ?? null,
      syncReferenceId: params.syncReferenceId ?? null,
    });
    if (!canonicalMessageId) {
      return {
        persisted: false,
        messageId: "",
        transition: "FAILED",
        committedByUserId: null,
      };
    }
    const createdAtIso = new Date().toISOString();
    const normalizedClanTag = normalizeChecklistClanTag(params.clanTag);
    const syncIdentity = resolveTrackedMessageSyncIdentity({
      messageId: params.syncMessageId ?? null,
      referenceId: params.syncReferenceId ?? null,
    });
    const metadata: FwaMatchChecklistBasesCompletionMetadata = {
      kind: "bases_completion",
      createdByUserId: params.createdByUserId,
      createdAtIso,
      checkedByUserId: params.checked
        ? String(params.completionActorUserId ?? "").trim() || null
        : null,
      checkedAtIso: params.checked ? createdAtIso : null,
      syncMessageId: normalizeTrackedMessageId(params.syncMessageId ?? null),
      syncReferenceId: normalizeTrackedMessageId(params.syncReferenceId ?? null),
      clanTag: normalizedClanTag,
      clanName: String(params.clanName ?? "").trim() || null,
      checked: params.checked,
      warId: normalizeWarIdText(params.warId ?? null),
      opponentTag: normalizeChecklistClanTag(String(params.opponentTag ?? "")) || null,
      warStartTimeIso: normalizeDateTimeIso(params.warStartTime ?? null),
      ...(params.checked && params.reviewedRosterTags?.length
        ? { reviewedRosterTags: parseReviewedRosterTags([...params.reviewedRosterTags]) }
        : {}),
    };
    const baseData = {
      guildId: params.guildId,
      channelId: params.channelId,
      featureType: TRACKED_MESSAGE_FEATURE_TYPE.FWA_MATCH_CHECKLIST as any,
      referenceId: syncIdentity,
      clanTag: normalizedClanTag,
      expiresAt: null,
      metadata: metadata as any,
    };
    const result = (
      messageId: string,
      transition: FwaMatchChecklistBasesCompletionTransition["transition"],
      committedByUserId: string | null,
      persisted = true,
    ): FwaMatchChecklistBasesCompletionTransition => ({
      persisted,
      messageId,
      transition,
      committedByUserId,
    });
    const isUniqueViolation = (error: unknown): boolean =>
      (error as { code?: unknown } | null | undefined)?.code === "P2002";
    const committedActor = (row: any): string | null => {
      const currentMetadata = parseFwaMatchChecklistBasesCompletionMetadata(
        row?.metadata,
      );
      return currentMetadata?.checkedByUserId ?? null;
    };
    const completeWarIdentity = hasCompleteFwaBasesWarIdentity(params);
    const legacyWarAndSyncMessageId =
      completeWarIdentity && syncIdentity
        ? [
            "fwa_match_checklist_bases_completion",
            `guild=${String(params.guildId ?? "").trim()}`,
            `clan=${normalizedClanTag}`,
            `war=${normalizeWarIdText(params.warId ?? null) || "none"}`,
            `opponent=${normalizeChecklistClanTag(String(params.opponentTag ?? "")) || "none"}`,
            `start=${normalizeDateTimeIso(params.warStartTime ?? null) || "none"}`,
            `sync=${syncIdentity}`,
          ].join("|")
        : null;
    const legacySyncScopedMessageId =
      completeWarIdentity && syncIdentity
        ? buildFwaMatchChecklistBasesCompletionKey({
            guildId: params.guildId,
            clanTag: params.clanTag,
            syncMessageId: syncIdentity,
          })
        : null;
    const normalizedClanWithoutHash = normalizedClanTag.replace(/^#/, "");
    const warRows = async () =>
      completeWarIdentity
        ? (await prisma.trackedMessage.findMany({
            where: {
              guildId: String(params.guildId ?? "").trim(),
              featureType: TRACKED_MESSAGE_FEATURE_TYPE.FWA_MATCH_CHECKLIST as any,
              OR: [
                { clanTag: { equals: normalizedClanTag, mode: "insensitive" } },
                { clanTag: { equals: normalizedClanWithoutHash, mode: "insensitive" } },
                { clanTag: { equals: `#${normalizedClanWithoutHash}`, mode: "insensitive" } },
              ],
              messageId: {
                startsWith: FWA_MATCH_CHECKLIST_BASES_COMPLETION_PREFIX,
              },
            },
          })) ?? []
        : [];
    const readEquivalentRows = async (): Promise<Array<{ messageId: string; row: any }>> => {
      const candidateIds = [
        canonicalMessageId,
        legacyWarAndSyncMessageId,
        legacySyncScopedMessageId,
      ].filter((value, index, values): value is string => Boolean(value) && values.indexOf(value) === index);
      const rowsByMessageId = new Map<string, any>();
      for (const candidateId of candidateIds) {
        const row = await prisma.trackedMessage.findUnique({
          where: { messageId: candidateId },
        });
        if (!row) continue;
        if (completeWarIdentity) {
          const metadata = parseFwaMatchChecklistBasesCompletionMetadata(row.metadata);
          if (!metadata) continue;
          const matchesCanonicalWar = matchesCompleteFwaBasesWarIdentity({
            metadata,
            clanTag: params.clanTag,
            warId: params.warId,
            warStartTime: params.warStartTime,
            opponentTag: params.opponentTag,
            syncIdentity,
          });
          const matchesLegacySync = matchesFwaMatchChecklistBasesCompletionIdentity({
            metadata,
            rowReferenceId: row.referenceId,
            guildId: params.guildId,
            clanTag: params.clanTag,
            warId: params.warId,
            warStartTime: params.warStartTime,
            opponentTag: params.opponentTag,
            syncMessageId: params.syncMessageId,
            syncReferenceId: params.syncReferenceId,
          });
          if (
            candidateId === canonicalMessageId
              ? !matchesCanonicalWar
              : !matchesLegacySync
          ) continue;
        }
        rowsByMessageId.set(candidateId, row);
      }
      for (const row of await warRows()) {
        const metadata = parseFwaMatchChecklistBasesCompletionMetadata(row?.metadata);
        if (
          row?.guildId === String(params.guildId ?? "").trim() &&
          metadata &&
          matchesCompleteFwaBasesWarIdentity({
            metadata,
            clanTag: params.clanTag,
            warId: params.warId,
            warStartTime: params.warStartTime,
            opponentTag: params.opponentTag,
            syncIdentity,
          })
        ) {
          rowsByMessageId.set(row.messageId, row);
        }
      }
      return [...candidateIds, ...rowsByMessageId.keys()]
        .filter((messageId, index, values) => values.indexOf(messageId) === index)
        .filter((messageId) => rowsByMessageId.has(messageId))
        .map((messageId) => ({ messageId, row: rowsByMessageId.get(messageId) }));
    };
    const updateData = {
      ...baseData,
      status: params.checked
        ? TRACKED_MESSAGE_STATUS.ACTIVE
        : TRACKED_MESSAGE_STATUS.REPLACED,
    };

    const equivalentRows = await readEquivalentRows();
    const candidate = params.checked
      ? equivalentRows.find(
          ({ row }) =>
            row?.status === TRACKED_MESSAGE_STATUS.ACTIVE &&
            parseFwaMatchChecklistBasesCompletionMetadata(row?.metadata)?.checked === true,
        ) ?? equivalentRows[0]
      : equivalentRows[0];
    let messageId = candidate?.messageId ?? canonicalMessageId;
    let current = candidate?.row ?? null;
    const readCurrent = () =>
      prisma.trackedMessage.findUnique({ where: { messageId } });
    /**
     * Extend (never replace) the reviewed roster when a genuine later review covers more players.
     * Compare-and-swap on the row version (updatedAt) with bounded re-read/revalidation; a zero-row update is
     * never reported as success. Returns "failed" when the extension could not be proven persisted.
     */
    const extendReviewedRoster = async (initial: any): Promise<"noop" | "extended" | "failed"> => {
      const provided = metadata.reviewedRosterTags ?? null;
      if (!provided?.length) return "noop";
      let row = initial;
      for (let attempt = 0; attempt < 5; attempt += 1) {
        if (row?.status !== TRACKED_MESSAGE_STATUS.ACTIVE) return "failed";
        const existing = parseFwaMatchChecklistBasesCompletionMetadata(row?.metadata);
        if (!existing || existing.checked !== true) return "failed";
        const known = new Set(existing.reviewedRosterTags ?? []);
        const added = provided.filter((tag) => !known.has(tag));
        if (added.length === 0) return "noop";
        const merged = {
          ...existing,
          reviewedRosterTags: parseReviewedRosterTags([...known, ...added]),
          reviewedRosterUpdates: [
            ...(existing.reviewedRosterUpdates ?? []),
            {
              userId: String(params.completionActorUserId ?? "").trim() || null,
              atIso: createdAtIso,
              addedTags: added,
            },
          ],
        };
        const updated = await prisma.trackedMessage.updateMany({
          where: {
            messageId,
            status: TRACKED_MESSAGE_STATUS.ACTIVE,
            ...(row?.updatedAt ? { updatedAt: row.updatedAt } : {}),
          },
          data: { metadata: merged as any },
        });
        if (updated.count === 1) return "extended";
        row = await readCurrent();
      }
      return "failed";
    };
    if (params.checked) {
      if (
        current?.status === TRACKED_MESSAGE_STATUS.ACTIVE &&
        parseFwaMatchChecklistBasesCompletionMetadata(current.metadata)?.checked === true
      ) {
        const extension = await extendReviewedRoster(current);
        if (extension === "failed") return result(messageId, "FAILED", null, false);
        return result(messageId, "ALREADY_COMPLETED", committedActor(current));
      }

      if (current) {
        const updated = await prisma.trackedMessage.updateMany({
          where: {
            messageId,
            status: TRACKED_MESSAGE_STATUS.REPLACED,
          },
          data: updateData,
        });
        if (updated.count === 1) {
          return result(messageId, "COMMITTED", metadata.checkedByUserId ?? null);
        }
        current = await readCurrent();
        if (
          current?.status === TRACKED_MESSAGE_STATUS.ACTIVE &&
          parseFwaMatchChecklistBasesCompletionMetadata(current.metadata)?.checked === true
        ) {
          // The winning writer may not have reviewed our roster; extend or report failure honestly.
          if ((await extendReviewedRoster(current)) === "failed") return result(messageId, "FAILED", null, false);
          return result(messageId, "ALREADY_COMPLETED", committedActor(current));
        }
        return result(messageId, "FAILED", null, false);
      }

      try {
        await prisma.trackedMessage.create({
          data: {
            ...baseData,
            messageId,
            status: TRACKED_MESSAGE_STATUS.ACTIVE,
          },
        });
        return result(messageId, "COMMITTED", metadata.checkedByUserId ?? null);
      } catch (error) {
        if (!isUniqueViolation(error)) throw error;
        current = await readCurrent();
        if (
          current?.status === TRACKED_MESSAGE_STATUS.ACTIVE &&
          parseFwaMatchChecklistBasesCompletionMetadata(current.metadata)?.checked === true
        ) {
          // The winning writer may not have reviewed our roster; extend or report failure honestly.
          if ((await extendReviewedRoster(current)) === "failed") return result(messageId, "FAILED", null, false);
          return result(messageId, "ALREADY_COMPLETED", committedActor(current));
        }
        return result(messageId, "FAILED", null, false);
      }
    }

    const activeEquivalentRows = equivalentRows.filter(
      ({ row }) => row?.status === TRACKED_MESSAGE_STATUS.ACTIVE,
    );
    let clearedEquivalentCount = 0;
    let createdReplacement = false;
    for (const equivalent of activeEquivalentRows) {
      const cleared = await prisma.trackedMessage.updateMany({
        where: {
          messageId: equivalent.messageId,
          status: TRACKED_MESSAGE_STATUS.ACTIVE,
        },
        data: updateData,
      });
      clearedEquivalentCount += cleared.count;
    }
    if (clearedEquivalentCount === 0 && current?.status !== TRACKED_MESSAGE_STATUS.REPLACED) {
      try {
        await prisma.trackedMessage.create({
          data: {
            ...baseData,
            messageId,
            status: TRACKED_MESSAGE_STATUS.REPLACED,
          },
        });
        createdReplacement = true;
      } catch (error) {
        if (!isUniqueViolation(error)) throw error;
        current = await readCurrent();
        if (current?.status !== TRACKED_MESSAGE_STATUS.REPLACED) {
          return result(messageId, "FAILED", null, false);
        }
        return result(messageId, "ALREADY_CLEARED", committedActor(current));
      }
    }
    if (clearedEquivalentCount === 0 && !createdReplacement) {
      return result(messageId, "ALREADY_CLEARED", committedActor(current));
    }
    return result(messageId, "CLEARED", metadata.checkedByUserId ?? null);
  }

  /** Purpose: list persisted Bases completion rows (active confirmations and cleared markers) for one clan, newest first. */
  async listFwaMatchChecklistBasesCompletionRowsForClan(params: {
    guildId: string;
    clanTag: string;
    take?: number;
  }): Promise<
    Array<{
      messageId: string;
      status: string;
      referenceId: string | null;
      metadata: FwaMatchChecklistBasesCompletionMetadata;
    }>
  > {
    const guildId = String(params.guildId ?? "").trim();
    const clanTag = normalizeChecklistClanTag(String(params.clanTag ?? ""));
    if (!guildId || !clanTag) return [];
    const bare = clanTag.replace(/^#/, "");
    const rows = await prisma.trackedMessage.findMany({
      where: {
        guildId,
        featureType: TRACKED_MESSAGE_FEATURE_TYPE.FWA_MATCH_CHECKLIST as any,
        status: { in: [TRACKED_MESSAGE_STATUS.ACTIVE, TRACKED_MESSAGE_STATUS.REPLACED] },
        messageId: { startsWith: FWA_MATCH_CHECKLIST_BASES_COMPLETION_PREFIX },
        OR: [
          { clanTag: { equals: clanTag, mode: "insensitive" } },
          { clanTag: { equals: bare, mode: "insensitive" } },
        ],
      },
      orderBy: [{ updatedAt: "desc" }],
      take: Math.max(1, Math.min(500, Math.trunc(params.take ?? 200))),
      select: { messageId: true, status: true, referenceId: true, guildId: true, metadata: true },
    });
    return rows.flatMap((row) => {
      const metadata = parseFwaMatchChecklistBasesCompletionMetadata(row.metadata);
      if (!metadata || row.guildId !== guildId) return [];
      return [{ messageId: row.messageId, status: row.status, referenceId: row.referenceId ?? null, metadata }];
    });
  }

  /**
   * Purpose: true when any base-swap post created since `since` still has unacknowledged issues.
   * Expiry is deliberately NOT resolution evidence: an expired or deleted unresolved post still blocks.
   */
  async hasUnresolvedFwaBaseSwapIssuesForClan(params: {
    guildId: string;
    clanTag: string;
    since: Date;
  }): Promise<boolean> {
    const guildId = String(params.guildId ?? "").trim();
    const clanTag = normalizeChecklistClanTag(String(params.clanTag ?? ""));
    if (!guildId || !clanTag || !Number.isFinite(params.since.getTime())) return true;
    const bare = clanTag.replace(/^#/, "");
    const rows = await prisma.trackedMessage.findMany({
      where: {
        guildId,
        featureType: TRACKED_MESSAGE_FEATURE_TYPE.FWA_BASE_SWAP as any,
        status: { not: TRACKED_MESSAGE_STATUS.REPLACED },
        createdAt: { gte: params.since },
        OR: [
          { clanTag: { equals: clanTag, mode: "insensitive" } },
          { clanTag: { equals: bare, mode: "insensitive" } },
        ],
      },
      select: { metadata: true },
    });
    return rows.some((row) => {
      const metadata = parseFwaBaseSwapMetadata(row.metadata);
      if (!metadata) return true; // unreadable post: continuity unproven
      if (String(metadata.clanKind ?? "FWA").trim().toUpperCase() !== "FWA") return false;
      return buildFwaBaseSwapIssueSummary(metadata, null).hasIssues;
    });
  }

  async findLatestFwaMatchChecklistBasesCompletionForClan(params: {
    guildId: string;
    clanTag: string;
    warId?: string | number | null;
    warStartTime?: Date | null;
    opponentTag?: string | null;
    syncMessageId?: string | null;
    syncReferenceId?: string | null;
  }): Promise<FwaMatchChecklistBasesCompletionSnapshot | null> {
    const messageId = buildFwaMatchChecklistBasesCompletionKey({
      guildId: params.guildId,
      clanTag: params.clanTag,
      warId: params.warId ?? null,
      opponentTag: params.opponentTag ?? null,
      warStartTime: params.warStartTime ?? null,
      syncMessageId: params.syncMessageId ?? null,
      syncReferenceId: params.syncReferenceId ?? null,
    });
    if (!messageId) return null;
    const row = await prisma.trackedMessage.findUnique({
      where: { messageId },
    });
    if (!row || row.status !== TRACKED_MESSAGE_STATUS.ACTIVE) return null;
    if ((row.featureType as string) !== TRACKED_MESSAGE_FEATURE_TYPE.FWA_MATCH_CHECKLIST) return null;
    const metadata = parseFwaMatchChecklistBasesCompletionMetadata(row.metadata);
    if (!metadata || !metadata.checked) return null;
    if (
      row.guildId !== String(params.guildId ?? "").trim() ||
      !matchesFwaMatchChecklistBasesCompletionIdentity({
        metadata,
        rowReferenceId: row.referenceId,
        guildId: params.guildId,
        clanTag: params.clanTag,
        warId: params.warId,
        warStartTime: params.warStartTime,
        opponentTag: params.opponentTag,
        syncMessageId: params.syncMessageId,
        syncReferenceId: params.syncReferenceId,
      })
    ) {
      return null;
    }
    return {
      id: row.id,
      guildId: row.guildId,
      channelId: row.channelId,
      messageId: row.messageId,
      referenceId: row.referenceId ?? null,
      clanTag: row.clanTag ?? null,
      createdAt: row.createdAt,
      expiresAt: row.expiresAt ?? null,
      metadata,
    };
  }

  async findLatestActiveFwaMatchChecklistBasesCompletionForClan(params: {
    guildId: string;
    clanTag: string;
    warId?: string | number | null;
    warStartTime?: Date | null;
    opponentTag?: string | null;
    syncMessageId?: string | null;
    syncReferenceId?: string | null;
  }): Promise<FwaMatchChecklistBasesCompletionSnapshot | null> {
    const exact = await this.findLatestFwaMatchChecklistBasesCompletionForClan(params);
    if (exact) return exact;

    const guildId = String(params.guildId ?? "").trim();
    const normalizedClanTag = normalizeChecklistClanTag(String(params.clanTag ?? ""));
    if (!guildId || !normalizedClanTag) return null;

    const rows = await prisma.trackedMessage.findMany({
      where: {
        guildId,
        featureType: TRACKED_MESSAGE_FEATURE_TYPE.FWA_MATCH_CHECKLIST as any,
        status: TRACKED_MESSAGE_STATUS.ACTIVE,
        messageId: {
          startsWith: FWA_MATCH_CHECKLIST_BASES_COMPLETION_PREFIX,
        },
        OR: [
          { clanTag: { equals: normalizedClanTag, mode: "insensitive" } },
          {
            clanTag: {
              equals: normalizedClanTag.replace(/^#/, ""),
              mode: "insensitive",
            },
          },
          {
            clanTag: {
              equals: `#${normalizedClanTag.replace(/^#/, "")}`,
              mode: "insensitive",
            },
          },
        ],
      },
      orderBy: [{ createdAt: "desc" }],
      select: {
        id: true,
        guildId: true,
        channelId: true,
        messageId: true,
        referenceId: true,
        clanTag: true,
        createdAt: true,
        expiresAt: true,
        metadata: true,
      },
    });

    const expectedWarId = normalizeWarIdText(params.warId ?? null);
    const expectedWarStartTimeIso = normalizeDateTimeIso(params.warStartTime ?? null);
    const expectedSyncIdentity = resolveTrackedMessageSyncIdentity({
      messageId: params.syncMessageId ?? null,
      referenceId: params.syncReferenceId ?? null,
    });
    if (!expectedWarId && !expectedWarStartTimeIso && !expectedSyncIdentity) return null;

    for (const row of rows) {
      const metadata = parseFwaMatchChecklistBasesCompletionMetadata(row.metadata);
      if (!metadata || !metadata.checked) continue;
      if (
        row.guildId !== guildId ||
        !(
          (hasCompleteFwaBasesWarIdentity(params) &&
            matchesCompleteFwaBasesWarIdentity({
              metadata,
              clanTag: normalizedClanTag,
              warId: params.warId,
              warStartTime: params.warStartTime,
              opponentTag: params.opponentTag,
              syncIdentity: expectedSyncIdentity,
            })) ||
          matchesFwaMatchChecklistBasesCompletionIdentity({
            metadata,
            rowReferenceId: row.referenceId,
            guildId,
            clanTag: normalizedClanTag,
            warId: params.warId,
            warStartTime: params.warStartTime,
            opponentTag: params.opponentTag,
            syncMessageId: params.syncMessageId,
            syncReferenceId: params.syncReferenceId,
          })
        )
      ) {
        continue;
      }
      return {
        id: row.id,
        guildId: row.guildId,
        channelId: row.channelId,
        messageId: row.messageId,
        referenceId: row.referenceId ?? null,
        clanTag: row.clanTag ?? null,
        createdAt: row.createdAt,
        expiresAt: row.expiresAt ?? null,
        metadata,
      };
    }

    return null;
  }

  async recordSyncClaim(
    messageId: string,
    userId: string,
    reaction: { emoji: { id: string | null; name: string | null } },
    observedAt: Date = new Date(),
  ): Promise<boolean> {
    if (isMirrorPollingMode()) return false;
    if (!(observedAt instanceof Date) || !Number.isFinite(observedAt.getTime())) return false;
    try {
      const result = await prisma.$transaction(async (tx) => {
        const context = await resolveSyncReactionContext(tx, messageId, observedAt);
        if (!context) return { valid: false, transitioned: false, observationPhase: null };
        const matchedClan = context.metadata.clans.find((clan) => emojiMatches(reaction, clan));
        if (!matchedClan) return { valid: false, transitioned: false, observationPhase: null };

        const clanTag = normalizeClanTag(matchedClan.clanTag);
        if (!clanTag) return { valid: false, transitioned: false, observationPhase: null };
        const existingClaim = await tx.trackedMessageClaim.findUnique({
          where: {
            trackedMessageId_userId_clanTag: {
              trackedMessageId: context.tracked.id,
              userId,
              clanTag,
            },
          },
          select: { id: true },
        });
        if (!existingClaim) {
          await tx.trackedMessageClaim.create({
            data: {
              trackedMessageId: context.tracked.id,
              userId,
              clanTag,
            },
          });
          await tx.syncReactionHistory.create({
            data: {
              guildId: context.root.guildId,
              syncTime: context.syncTime,
              syncRootTrackedId: context.root.id,
              syncRootMessageId: context.root.messageId,
              trackedMessageId: context.tracked.id,
              messageId: context.tracked.messageId,
              discordUserId: userId,
              clanTag,
              action: "ADD",
              observationPhase: context.observationPhase,
              observedAt,
            },
          });
        }
        return {
          valid: true,
          transitioned: !existingClaim,
          guildId: context.root.guildId,
          rootMessageId: context.root.messageId,
          actualMessageId: context.tracked.messageId,
          syncTime: context.syncTime,
          clanTag,
          observationPhase: context.observationPhase,
        };
      });
      if (result.transitioned && result.syncTime) {
        dozzleLog.debug(
          `[sync-reaction-history] event=transition_recorded action=ADD phase=${result.observationPhase ?? "UNKNOWN"} guild_id=${result.guildId} root_message_id=${result.rootMessageId} message_id=${result.actualMessageId} sync_time=${result.syncTime.toISOString()} clan_tag=${result.clanTag}`,
        );
      }
      return result.valid;
    } catch (error) {
      if (isUniqueConstraintError(error)) return true;
      dozzleLog.error(
        `[sync-reaction-history] event=transition_failed action=ADD message_id=${messageId} error=${formatError(error)}`,
      );
      throw error;
    }
  }

  async removeSyncClaim(
    messageId: string,
    userId: string,
    reaction: { emoji: { id: string | null; name: string | null } },
    observedAt: Date = new Date(),
  ): Promise<boolean> {
    if (isMirrorPollingMode()) return false;
    if (!(observedAt instanceof Date) || !Number.isFinite(observedAt.getTime())) return false;
    try {
      const result = await prisma.$transaction(async (tx) => {
        const context = await resolveSyncReactionContext(tx, messageId, observedAt);
        if (!context) return { valid: false, transitioned: false, observationPhase: null };
        const matchedClan = context.metadata.clans.find((clan) => emojiMatches(reaction, clan));
        if (!matchedClan) return { valid: false, transitioned: false, observationPhase: null };

        const clanTag = normalizeClanTag(matchedClan.clanTag);
        if (!clanTag) return { valid: false, transitioned: false, observationPhase: null };
        const removed = await tx.trackedMessageClaim.deleteMany({
          where: {
            trackedMessageId: context.tracked.id,
            userId,
            clanTag,
          },
        });
        if (removed.count === 1) {
          await tx.syncReactionHistory.create({
            data: {
              guildId: context.root.guildId,
              syncTime: context.syncTime,
              syncRootTrackedId: context.root.id,
              syncRootMessageId: context.root.messageId,
              trackedMessageId: context.tracked.id,
              messageId: context.tracked.messageId,
              discordUserId: userId,
              clanTag,
              action: "REMOVE",
              observationPhase: context.observationPhase,
              observedAt,
            },
          });
        }
        return {
          valid: true,
          transitioned: removed.count === 1,
          guildId: context.root.guildId,
          rootMessageId: context.root.messageId,
          actualMessageId: context.tracked.messageId,
          syncTime: context.syncTime,
          clanTag,
          observationPhase: context.observationPhase,
        };
      });
      if (result.transitioned && result.syncTime) {
        dozzleLog.debug(
          `[sync-reaction-history] event=transition_recorded action=REMOVE phase=${result.observationPhase ?? "UNKNOWN"} guild_id=${result.guildId} root_message_id=${result.rootMessageId} message_id=${result.actualMessageId} sync_time=${result.syncTime.toISOString()} clan_tag=${result.clanTag}`,
        );
      }
      return result.valid;
    } catch (error) {
      dozzleLog.error(
        `[sync-reaction-history] event=transition_failed action=REMOVE message_id=${messageId} error=${formatError(error)}`,
      );
      throw error;
    }
  }

  async resolveLatestActiveSyncPost(guildId: string) {
    return prisma.trackedMessage.findFirst({
      where: activeRootSyncWhere(guildId),
      orderBy: [{ createdAt: "desc" }, { messageId: "desc" }],
    });
  }

  async resolveLatestSyncPost(guildId: string, now: Date = new Date()) {
    return prisma.trackedMessage.findFirst({
      where: {
        guildId,
        referenceId: null,
        featureType: TRACKED_MESSAGE_FEATURE_TYPE.SYNC_TIME_POST,
        OR: [
          { remindAt: null },
          {
            remindAt: {
              lte: now,
            },
          },
        ],
      },
      orderBy: [{ remindAt: "desc" }, { createdAt: "desc" }],
    });
  }

  async resolveLatestRelevantSyncPostForClanWar(params: {
    guildId: string;
    clanTag: string;
    battleDayStart?: Date | null;
    prepStartTime?: Date | null;
    now?: Date;
  }): Promise<string | null> {
    const guildId = String(params.guildId ?? "").trim();
    const normalizedClanTag = normalizeChecklistClanTag(String(params.clanTag ?? ""));
    const battleDayStartMs = normalizeDateMs(params.battleDayStart ?? null);
    const prepStartTimeMs = normalizeDateMs(params.prepStartTime ?? null);
    const referenceTimeMs = prepStartTimeMs ?? battleDayStartMs;
    const now =
      params.now instanceof Date && Number.isFinite(params.now.getTime())
        ? params.now
        : new Date();
    if (!guildId || !normalizedClanTag || referenceTimeMs === null) return null;

    const lowerBoundMs =
      prepStartTimeMs !== null
        ? referenceTimeMs - FWA_CHECKLIST_SYNC_FALLBACK_PREP_LOOKBACK_MS
        : referenceTimeMs - FWA_CHECKLIST_SYNC_FALLBACK_LOOKBACK_MS;
    const upperBoundMs = referenceTimeMs + FWA_CHECKLIST_SYNC_FALLBACK_LOOKAHEAD_MS;
    const rows = await prisma.trackedMessage.findMany({
      where: {
        guildId,
        featureType: TRACKED_MESSAGE_FEATURE_TYPE.SYNC_TIME_POST as any,
        status: TRACKED_MESSAGE_STATUS.EXPIRED,
        referenceId: null,
        createdAt: {
          lte: now,
        },
      },
      orderBy: [{ createdAt: "desc" }, { expiresAt: "desc" }],
      take: FWA_CHECKLIST_SYNC_FALLBACK_LIMIT,
      select: {
        messageId: true,
        metadata: true,
      },
    });

    for (const row of rows) {
      const metadata = parseSyncTimeMetadata(row.metadata);
      if (!metadata) continue;
      const clanMatches = metadata.clans.some(
        (clan) => normalizeChecklistClanTag(clan.clanTag) === normalizedClanTag,
      );
      if (!clanMatches) continue;
      const syncTimeMs = resolveSyncTrackedMetadataTimeMs(metadata);
      if (syncTimeMs === null) continue;
      if (syncTimeMs < lowerBoundMs || syncTimeMs > upperBoundMs) continue;
      return normalizeTrackedMessageId(row.messageId);
    }

    return null;
  }

  async resolveFwaBaseSwapSyncIdentityForClanWar(params: {
    guildId: string;
    clanTag: string;
    battleDayStart?: Date | null;
    prepStartTime?: Date | null;
    now?: Date;
  }): Promise<FwaBaseSwapSyncIdentityResolution> {
    const guildId = String(params.guildId ?? "").trim();
    if (!guildId) {
      return { syncMessageId: null, source: "none" };
    }

    const latestActiveSyncPost = await this.resolveLatestActiveSyncPost(guildId).catch(() => null);
    const activeSyncMessageId = normalizeTrackedMessageId(latestActiveSyncPost?.messageId ?? null);
    if (activeSyncMessageId) {
      return {
        syncMessageId: activeSyncMessageId,
        source: "active_sync_post",
      };
    }

    const fallbackSyncMessageId = await this.resolveLatestRelevantSyncPostForClanWar({
      guildId,
      clanTag: params.clanTag,
      battleDayStart: params.battleDayStart ?? null,
      prepStartTime: params.prepStartTime ?? null,
      now: params.now,
    }).catch(() => null);
    if (fallbackSyncMessageId) {
      return {
        syncMessageId: fallbackSyncMessageId,
        source: "expired_sync_post_fallback",
      };
    }

    return {
      syncMessageId: null,
      source: "none",
    };
  }

  async repairStaleFwaBasesChecklistState(params: {
    guildId: string;
    now?: Date;
    apply?: boolean;
  }): Promise<FwaBasesChecklistRepairSummary> {
    const guildId = String(params.guildId ?? "").trim();
    const now = params.now instanceof Date && Number.isFinite(params.now.getTime()) ? params.now : new Date();
    const apply = params.apply ?? false;
    const latestSyncPost = guildId
      ? await this.resolveLatestSyncPost(guildId, now).catch(() => null)
      : null;
    const currentSyncMessageId = resolveTrackedMessageSyncIdentity(latestSyncPost);
    const currentSyncCreatedAtIso =
      latestSyncPost?.createdAt instanceof Date &&
      Number.isFinite(latestSyncPost.createdAt.getTime())
        ? latestSyncPost.createdAt.toISOString()
        : null;
    const currentSyncCreatedAtMs =
      latestSyncPost?.createdAt instanceof Date &&
      Number.isFinite(latestSyncPost.createdAt.getTime())
        ? latestSyncPost.createdAt.getTime()
        : null;

    const basesCompletionRows = guildId
      ? await prisma.trackedMessage.findMany({
          where: {
            guildId,
            featureType: TRACKED_MESSAGE_FEATURE_TYPE.FWA_MATCH_CHECKLIST as any,
            status: TRACKED_MESSAGE_STATUS.ACTIVE,
            referenceId: null,
            messageId: {
              startsWith: FWA_MATCH_CHECKLIST_BASES_COMPLETION_PREFIX,
            },
          },
          select: {
            id: true,
            createdAt: true,
            messageId: true,
            referenceId: true,
            metadata: true,
          },
        })
      : [];
    const basesCompletionCandidateRows = basesCompletionRows.filter((row) => {
      if (!isLegacyUnscopedBasesCompletionTrackedMessage(row)) return false;
      if (currentSyncCreatedAtMs === null) return false;
      return row.createdAt.getTime() < currentSyncCreatedAtMs;
    });
    const basesCompletionIds = basesCompletionCandidateRows.map((row) => row.id);

    const baseSwapRows = guildId
      ? await prisma.trackedMessage.findMany({
          where: {
            guildId,
            featureType: TRACKED_MESSAGE_FEATURE_TYPE.FWA_BASE_SWAP as any,
            status: TRACKED_MESSAGE_STATUS.ACTIVE,
          },
          select: {
            id: true,
            createdAt: true,
            expiresAt: true,
            metadata: true,
          },
        })
      : [];
    const baseSwapExpiredRows: Array<{ id: string }> = [];
    const baseSwapOlderRows: Array<{ id: string }> = [];
    for (const row of baseSwapRows) {
      const metadata = parseFwaBaseSwapMetadata(row.metadata);
      if (!metadata) continue;
      if (metadata.syncMessageId) continue;
      const expiresAtMs =
        row.expiresAt instanceof Date && Number.isFinite(row.expiresAt.getTime())
          ? row.expiresAt.getTime()
          : null;
      if (expiresAtMs !== null && expiresAtMs <= now.getTime()) {
        baseSwapExpiredRows.push({ id: row.id });
        continue;
      }
      if (currentSyncCreatedAtMs !== null && row.createdAt.getTime() < currentSyncCreatedAtMs) {
        baseSwapOlderRows.push({ id: row.id });
      }
    }

    const baseSwapIds = [...new Set([...baseSwapExpiredRows, ...baseSwapOlderRows].map((row) => row.id))];
    if (apply && guildId) {
      if (basesCompletionIds.length > 0) {
        await prisma.trackedMessage.updateMany({
          where: {
            guildId,
            id: { in: basesCompletionIds },
            status: TRACKED_MESSAGE_STATUS.ACTIVE,
            featureType: TRACKED_MESSAGE_FEATURE_TYPE.FWA_MATCH_CHECKLIST as any,
          },
          data: { status: TRACKED_MESSAGE_STATUS.REPLACED },
        });
      }
      if (baseSwapIds.length > 0) {
        await prisma.trackedMessage.updateMany({
          where: {
            guildId,
            id: { in: baseSwapIds },
            status: TRACKED_MESSAGE_STATUS.ACTIVE,
            featureType: TRACKED_MESSAGE_FEATURE_TYPE.FWA_BASE_SWAP as any,
          },
          data: { status: TRACKED_MESSAGE_STATUS.REPLACED },
        });
      }
    }

    return {
      guildId,
      currentSyncMessageId,
      currentSyncCreatedAtIso,
      dryRun: !apply,
      basesCompletionCandidates: basesCompletionCandidateRows.length,
      basesCompletionReplaced: basesCompletionIds.length,
      baseSwapCandidates: baseSwapIds.length,
      baseSwapExpiredCandidates: baseSwapExpiredRows.length,
      baseSwapOlderThanCurrentSyncCandidates: baseSwapOlderRows.length,
      baseSwapReplaced: baseSwapIds.length,
    };
  }

  async repairUnscopedFwaBaseSwapSyncIdentity(params: {
    guildId: string;
    now?: Date;
    apply?: boolean;
  }): Promise<FwaBaseSwapSyncIdentityRepairSummary> {
    const guildId = String(params.guildId ?? "").trim();
    const now = params.now instanceof Date && Number.isFinite(params.now.getTime())
      ? params.now
      : new Date();
    const apply = params.apply ?? false;
    if (!guildId) {
      return {
        guildId,
        dryRun: !apply,
        scannedRows: 0,
        eligibleRows: 0,
        repairedRows: 0,
        skippedNoCurrentWar: 0,
        skippedNoSyncIdentity: 0,
        skippedInvalidMetadata: 0,
        skippedOutsideWindow: 0,
      };
    }

    const [candidateRows, currentWarRows] = await Promise.all([
      prisma.trackedMessage.findMany({
        where: {
          guildId,
          featureType: TRACKED_MESSAGE_FEATURE_TYPE.FWA_BASE_SWAP as any,
          status: TRACKED_MESSAGE_STATUS.ACTIVE,
        },
        select: {
          id: true,
          clanTag: true,
          createdAt: true,
          expiresAt: true,
          metadata: true,
        },
      }),
      prisma.currentWar.findMany({
        where: { guildId },
        select: {
          clanTag: true,
          state: true,
          prepStartTime: true,
          startTime: true,
          endTime: true,
          updatedAt: true,
        },
      }),
    ]);

    const currentWarByClan = new Map<string, FwaBaseSwapCurrentWarSnapshot>();
    for (const row of currentWarRows) {
      const normalizedClanTag = normalizeChecklistClanTag(row.clanTag);
      if (!normalizedClanTag) continue;
      const updatedAt = row.updatedAt instanceof Date && Number.isFinite(row.updatedAt.getTime())
        ? row.updatedAt
        : null;
      const existing = currentWarByClan.get(normalizedClanTag);
      if (!existing) {
        currentWarByClan.set(normalizedClanTag, {
          clanTag: normalizedClanTag,
          state: String(row.state ?? "").trim() || null,
          prepStartTime: row.prepStartTime ?? null,
          startTime: row.startTime ?? null,
          endTime: row.endTime ?? null,
          updatedAt,
        });
        continue;
      }
      const existingUpdatedAtMs = existing.updatedAt?.getTime() ?? Number.NEGATIVE_INFINITY;
      const nextUpdatedAtMs = updatedAt?.getTime() ?? Number.NEGATIVE_INFINITY;
      if (nextUpdatedAtMs >= existingUpdatedAtMs) {
        currentWarByClan.set(normalizedClanTag, {
          clanTag: normalizedClanTag,
          state: String(row.state ?? "").trim() || null,
          prepStartTime: row.prepStartTime ?? null,
          startTime: row.startTime ?? null,
          endTime: row.endTime ?? null,
          updatedAt,
        });
      }
    }

    let scannedRows = 0;
    let eligibleRows = 0;
    let repairedRows = 0;
    let skippedNoCurrentWar = 0;
    let skippedNoSyncIdentity = 0;
    let skippedInvalidMetadata = 0;
    let skippedOutsideWindow = 0;

    for (const row of candidateRows) {
      scannedRows += 1;
      const metadata = parseFwaBaseSwapMetadata(row.metadata);
      if (!metadata) {
        skippedInvalidMetadata += 1;
        continue;
      }
      if (normalizeTrackedMessageId(metadata.syncMessageId ?? null)) {
        continue;
      }

      const normalizedClanTag = normalizeChecklistClanTag(row.clanTag ?? "");
      const currentWar = normalizedClanTag ? currentWarByClan.get(normalizedClanTag) ?? null : null;
      if (!currentWar) {
        skippedNoCurrentWar += 1;
        continue;
      }

      const syncIdentity = await this.resolveFwaBaseSwapSyncIdentityForClanWar({
        guildId,
        clanTag: normalizedClanTag,
        battleDayStart: currentWar.startTime,
        prepStartTime: currentWar.prepStartTime,
        now,
      }).catch(() => ({ syncMessageId: null, source: "none" as const }));
      const syncMessageId = normalizeTrackedMessageId(syncIdentity.syncMessageId ?? null);
      if (!syncMessageId) {
        skippedNoSyncIdentity += 1;
        continue;
      }

      const syncRow = await prisma.trackedMessage.findUnique({
        where: { messageId: syncMessageId },
        select: {
          createdAt: true,
          messageId: true,
        },
      }).catch(() => null);
      if (
        !syncRow ||
        !(syncRow.createdAt instanceof Date) ||
        !Number.isFinite(syncRow.createdAt.getTime())
      ) {
        skippedInvalidMetadata += 1;
        continue;
      }

      const rowCreatedAtMs = row.createdAt.getTime();
      const syncCreatedAtMs = syncRow.createdAt.getTime();
      if (
        rowCreatedAtMs < syncCreatedAtMs ||
        rowCreatedAtMs > syncCreatedAtMs + FWA_BASE_SWAP_SYNC_REPAIR_WINDOW_MS
      ) {
        skippedOutsideWindow += 1;
        continue;
      }

      eligibleRows += 1;
      if (!apply) continue;

      await prisma.trackedMessage.update({
        where: { id: row.id },
        data: {
          metadata: {
            ...metadata,
            syncMessageId,
          } as any,
        },
      });
      repairedRows += 1;
    }

    return {
      guildId,
      dryRun: !apply,
      scannedRows,
      eligibleRows,
      repairedRows,
      skippedNoCurrentWar,
      skippedNoSyncIdentity,
      skippedInvalidMetadata,
      skippedOutsideWindow,
    };
  }

  async processDueExpirations(): Promise<number> {
    const now = new Date();
    const result = await prisma.trackedMessage.updateMany({
      where: {
        status: TRACKED_MESSAGE_STATUS.ACTIVE,
        expiresAt: { lte: now },
      },
      data: { status: TRACKED_MESSAGE_STATUS.EXPIRED },
    });
    return result.count;
  }

  async processDueSyncReminders(client: Client): Promise<number> {
    const now = new Date();
    const due = await prisma.trackedMessage.findMany({
      where: {
        featureType: TRACKED_MESSAGE_FEATURE_TYPE.SYNC_TIME_POST,
        status: TRACKED_MESSAGE_STATUS.ACTIVE,
        referenceId: null,
        remindAt: { lte: now },
      },
      include: { claims: true },
      orderBy: [{ remindAt: "asc" }, { createdAt: "asc" }],
    });

    const dueWithMetadata: Array<{
      tracked: (typeof due)[number];
      metadata: SyncTimeTrackedMetadata;
      reminderClaims: Array<{ clanTag: string; userId: string }> | null;
    }> = [];
    for (const tracked of due) {
      if (!platformGuildAccess.allows(tracked.guildId)) continue;
      const metadata = parseSyncTimeMetadata(tracked.metadata);
      if (!metadata) {
        await prisma.trackedMessage.update({
          where: { id: tracked.id },
          data: { status: TRACKED_MESSAGE_STATUS.EXPIRED },
        });
        continue;
      }
      const syncTime = resolveExactSyncTime(metadata, tracked.metadata);
      const epochClaims = metadata.dashboardClaimsOnly && !metadata.reminderSentAt && syncTime
        ? await readDashboardReminderOptIns({
            guildId: tracked.guildId, rootMessageId: tracked.messageId, scheduledSyncTime: syncTime, now,
          }).catch((err) => {
            dozzleLog.warn(`[battle-day-dashboard] reminder_lookup_failed guild=${tracked.guildId} root=${tracked.messageId} error=${formatError(err)}`);
            return null;
          })
        : null;
      const reminderClaims = metadata.dashboardClaimsOnly
        ? epochClaims?.flatMap((claim) => {
            const clan = metadata.clans.find((row) => normalizeClanTag(row.clanTag) === normalizeClanTag(claim.clanTag));
            return clan ? [{ ...claim, clanTag: clan.clanTag }] : [];
          }) ?? null
        : tracked.claims;
      dueWithMetadata.push({ tracked, metadata, reminderClaims });
    }

    const reminderPairs = dueWithMetadata
      .filter(({ metadata }) => !metadata.reminderSentAt)
      .flatMap(({ reminderClaims, metadata }) => buildSyncReminderLeadershipPairs({
        tracked: { claims: reminderClaims ?? [] },
        metadata,
      }));
    let leadershipLookup: ClanLeadershipLookupResult | null = null;
    let leadershipLookupFailed = false;
    if (reminderPairs.length > 0) {
      try {
        leadershipLookup = await lookupClanLeadershipForPairs(reminderPairs);
        const matchedAccountCount = leadershipLookup.entries.reduce(
          (count, entry) => count + entry.accounts.length,
          0,
        );
        const unavailablePairCount = leadershipLookup.entries.filter((entry) => !entry.rosterAvailable).length;
        console.info(
          `[tracked-message] sync reminder leadership_enrichment status=SUCCESS pair_count=${reminderPairs.length} matched_account_count=${matchedAccountCount} unavailable_pair_count=${unavailablePairCount}`,
        );
      } catch (err) {
        leadershipLookupFailed = true;
        console.error(
          `[tracked-message] sync reminder leadership_enrichment status=FAILURE pair_count=${reminderPairs.length} error=${formatError(err)}`,
        );
      }
    }

    let sentCount = 0;
    for (const { tracked, metadata, reminderClaims } of dueWithMetadata) {
      const existingStatus = await prisma.trackedMessage.findFirst({
        where: {
          featureType: TRACKED_MESSAGE_FEATURE_TYPE.SYNC_TIME_POST,
          status: TRACKED_MESSAGE_STATUS.ACTIVE,
          referenceId: tracked.messageId,
        },
        select: { id: true },
      });

      let didWork = false;
      // Missing/ineligible epoch evidence is not a completed DM run. Status
      // remains independent and a transient schedule-write race can retry.
      if (!metadata.reminderSentAt && reminderClaims !== null) {
        await sendSyncTimeReminderDms({
          guildId: tracked.guildId,
          client,
          tracked: {
            messageId: tracked.messageId,
            claims: reminderClaims,
          },
          metadata,
          leadershipLookup,
          leadershipLookupFailed,
        });
        metadata.reminderSentAt = now.toISOString();
        await prisma.trackedMessage.update({
          where: { id: tracked.id },
          data: { metadata: metadata as any },
        });
        didWork = true;
      }

      if (existingStatus) {
        if (!metadata.statusPostedAt) {
          metadata.statusPostedAt = now.toISOString();
          await prisma.trackedMessage.update({
            where: { id: tracked.id },
            data: { metadata: metadata as any },
          });
          didWork = true;
        }
        if (didWork) sentCount += 1;
        continue;
      }

      const guild = await client.guilds.fetch(tracked.guildId).catch(() => null);
      if (!guild) {
        console.error(
          `[tracked-message] sync status post skipped guild_missing message=${tracked.messageId}`,
        );
        if (didWork) sentCount += 1;
        continue;
      }
      const botLogChannelService = new BotLogChannelService();
      const typedSyncChannelId = await botLogChannelService.getChannelIdForType(
        tracked.guildId,
        "sync",
      );
      let destinationChannelId = tracked.channelId;
      if (typedSyncChannelId) {
        destinationChannelId = typedSyncChannelId;
      }

      let channel = await guild.channels.fetch(destinationChannelId).catch((err) => {
        console.error(
          `[tracked-message] sync status destination fetch failed event=sync_status_destination_fetch_failed guild=${tracked.guildId} configured_channel=${destinationChannelId} fallback_channel=${tracked.channelId} typed_sync_channel=${typedSyncChannelId ?? "none"} message=${tracked.messageId} error=${formatError(err)}`,
        );
        return null;
      });
      if (
        typedSyncChannelId &&
        (!channel || !channel.isTextBased() || !("send" in channel))
      ) {
        console.error(
          `[tracked-message] sync status typed destination unavailable event=sync_status_typed_destination_unavailable guild=${tracked.guildId} configured_channel=${typedSyncChannelId} fallback_channel=${tracked.channelId} message=${tracked.messageId}`,
        );
        channel = await guild.channels.fetch(tracked.channelId).catch((err) => {
          console.error(
            `[tracked-message] sync status fallback fetch failed event=sync_status_fallback_fetch_failed guild=${tracked.guildId} fallback_channel=${tracked.channelId} message=${tracked.messageId} error=${formatError(err)}`,
          );
          return null;
        });
        destinationChannelId = tracked.channelId;
      }
      if (!channel || !channel.isTextBased() || !("send" in channel)) {
        console.error(
          `[tracked-message] sync status post skipped channel_unavailable guild=${tracked.guildId} channel=${destinationChannelId} source_channel=${tracked.channelId} message=${tracked.messageId}`,
        );
        if (didWork) sentCount += 1;
        continue;
      }

      const aggregation = await loadValidatedSyncClaimAggregation(
        prisma,
        tracked.messageId,
        now,
        {
          checkSyncTime: false,
        },
      );
      if (!aggregation) {
        console.warn(
          `[tracked-message] sync status post skipped event=sync_status_invalid_root message=${tracked.messageId} reference=${tracked.referenceId ?? "none"} status=${tracked.status} feature=${tracked.featureType} expires=${tracked.expiresAt instanceof Date ? tracked.expiresAt.toISOString() : "none"}`,
        );
        if (didWork) sentCount += 1;
        continue;
      }
      const embed = buildSyncSpinStatusEmbed({
        guildId: aggregation.root.guildId,
        sourceChannelId: aggregation.root.channelId,
        sourceMessageId: aggregation.root.messageId,
        metadata: aggregation.metadata,
        claimedClanTags: aggregation.claimedClanTags,
        title: "Sync Spin Status",
      });

      const sentMessage = await channel.send({
        embeds: [embed],
        components: buildSyncLeaderAccountsButtonComponents(tracked.messageId),
        allowedMentions: { parse: [] },
      }).catch((err) => {
        console.error(
          `[tracked-message] sync status post failed guild=${tracked.guildId} channel=${destinationChannelId} source_channel=${tracked.channelId} message=${tracked.messageId} error=${formatError(err)}`,
        );
        return null;
      });
      if (!sentMessage) {
        if (didWork) sentCount += 1;
        continue;
      }

      metadata.statusPostedAt = now.toISOString();
      await prisma.trackedMessage.update({
        where: { id: tracked.id },
        data: { metadata: metadata as any },
      });

      await prisma.trackedMessage.upsert({
        where: { messageId: sentMessage.id },
        update: {
          guildId: tracked.guildId,
          channelId: destinationChannelId,
          featureType: TRACKED_MESSAGE_FEATURE_TYPE.SYNC_TIME_POST,
          status: TRACKED_MESSAGE_STATUS.ACTIVE,
          clanTag: tracked.clanTag ?? null,
          referenceId: tracked.messageId,
          remindAt: null,
          expiresAt: tracked.expiresAt,
          metadata: metadata as any,
        },
        create: {
          guildId: tracked.guildId,
          channelId: destinationChannelId,
          messageId: sentMessage.id,
          featureType: TRACKED_MESSAGE_FEATURE_TYPE.SYNC_TIME_POST,
          status: TRACKED_MESSAGE_STATUS.ACTIVE,
          clanTag: tracked.clanTag ?? null,
          referenceId: tracked.messageId,
          remindAt: null,
          expiresAt: tracked.expiresAt,
          metadata: metadata as any,
        },
      });

      for (const clan of metadata.clans) {
        try {
          await sentMessage.react(clan.emojiInline);
        } catch (err) {
          console.error(
            `[tracked-message] sync status post react failed guild=${tracked.guildId} channel=${tracked.channelId} message=${sentMessage.id} clan=${clan.clanTag} emoji=${clan.emojiInline} error=${formatError(err)}`,
          );
        }
      }
      didWork = true;
      sentCount += 1;
    }
    return sentCount;
  }

  async fetchSyncTrackedMessageWithClaims(messageId: string) {
    return prisma.trackedMessage.findUnique({
      where: { messageId },
      include: { claims: true },
    });
  }

  async getValidatedSyncClaimAggregation(
    messageId: string,
    now: Date = new Date(),
    options: { checkSyncTime?: boolean } = {},
  ): Promise<ValidatedSyncClaimAggregation | null> {
    return loadValidatedSyncClaimAggregation(prisma, messageId, now, options);
  }

  async refreshSyncSpinStatusMessage(message: {
    id: string;
    edit: (payload: {
      embeds: EmbedBuilder[];
      components?: ReturnType<typeof buildSyncLeaderAccountsButtonComponents>;
    }) => Promise<unknown>;
  }): Promise<boolean> {
    const tracked = await prisma.trackedMessage.findUnique({
      where: { messageId: message.id },
      select: { featureType: true, status: true, referenceId: true },
    });
    if (
      !tracked ||
      tracked.featureType !== TRACKED_MESSAGE_FEATURE_TYPE.SYNC_TIME_POST ||
      tracked.status !== TRACKED_MESSAGE_STATUS.ACTIVE ||
      !tracked.referenceId
    ) return false;
    const rootMessageId = String(tracked.referenceId);
    const generation = this.beginSyncSpinStatusRefresh(rootMessageId);
    return this.withSyncSpinStatusRefreshLock(rootMessageId, async () => {
      const aggregation = await loadValidatedSyncClaimAggregation(
        prisma,
        message.id,
        new Date(),
        { checkSyncTime: false },
      );
      if (
        !aggregation ||
        aggregation.root.messageId === message.id ||
        !this.isCurrentSyncSpinStatusRefresh(rootMessageId, generation)
      ) return false;
      await message.edit(this.buildSyncSpinStatusEditPayload(aggregation));
      return true;
    });
  }

  /** Purpose: refresh every active status child from one validated root/claim snapshot. */
  async refreshSyncSpinStatusMessages(client: Client, messageId: string): Promise<number> {
    const initial = await loadValidatedSyncClaimAggregation(
      prisma,
      messageId,
      new Date(),
      { checkSyncTime: false },
    );
    if (!initial) return 0;
    const rootMessageId = initial.root.messageId;
    const generation = this.beginSyncSpinStatusRefresh(rootMessageId);
    return this.withSyncSpinStatusRefreshLock(rootMessageId, async () => {
      const aggregation = await loadValidatedSyncClaimAggregation(
        prisma,
        rootMessageId,
        new Date(),
        { checkSyncTime: false },
      );
      if (
        !aggregation ||
        !this.isCurrentSyncSpinStatusRefresh(rootMessageId, generation)
      ) return 0;

      const guild = await client.guilds.fetch(aggregation.root.guildId).catch(() => null);
      if (!guild) return 0;
      let refreshedCount = 0;
      for (const row of aggregation.eligibleRows) {
        if (
          row.messageId === rootMessageId ||
          row.referenceId !== rootMessageId ||
          row.status !== TRACKED_MESSAGE_STATUS.ACTIVE ||
          !this.isCurrentSyncSpinStatusRefresh(rootMessageId, generation)
        ) continue;
        const channel = await guild.channels.fetch(row.channelId).catch(() => null);
        const statusMessage = channel && "messages" in channel
          ? await (channel as any).messages.fetch(row.messageId).catch(() => null)
          : null;
        if (!statusMessage || typeof statusMessage.edit !== "function") continue;
        await statusMessage.edit(this.buildSyncSpinStatusEditPayload(aggregation));
        refreshedCount += 1;
      }
      return refreshedCount;
    });
  }

  /** Purpose: serialize and refresh one checklist without allowing stale metadata to win. */
  async refreshFwaMatchChecklistMessage(
    message: FwaMatchChecklistDiscordMessage,
    change?: FwaMatchChecklistReactionChange | null,
    options?: FwaMatchChecklistRefreshOptions,
  ): Promise<boolean> {
    return this.withFwaChecklistRefreshLock(message.id, () =>
      this.refreshFwaMatchChecklistMessageUnlocked(message, change, options),
    );
  }

  /** Purpose: execute a checklist refresh while holding the per-message ownership lock. */
  private async refreshFwaMatchChecklistMessageUnlocked(
    message: FwaMatchChecklistDiscordMessage,
    change?: FwaMatchChecklistReactionChange | null,
    options?: FwaMatchChecklistRefreshOptions,
  ): Promise<boolean> {
    if (options?.deadlineAtMs !== undefined && Date.now() >= options.deadlineAtMs) {
      console.info(
        `[fwa-checklist-saved-revision] message_id=${message.id} result=skipped reason=followup_deadline_elapsed`,
      );
      return false;
    }
    const tracked = await prisma.trackedMessage.findUnique({
      where: { messageId: message.id },
    });
    if (!tracked || tracked.status !== TRACKED_MESSAGE_STATUS.ACTIVE) return false;
    if ((tracked.featureType as string) !== TRACKED_MESSAGE_FEATURE_TYPE.FWA_MATCH_CHECKLIST) return false;
    if (options?.expectedReferenceId !== undefined &&
        normalizeTrackedMessageId(tracked.referenceId ?? null) !== normalizeTrackedMessageId(options.expectedReferenceId)) return false;
    if (tracked.expiresAt instanceof Date && tracked.expiresAt.getTime() <= Date.now()) {
      await prisma.trackedMessage.update({
        where: { messageId: message.id },
        data: { status: TRACKED_MESSAGE_STATUS.EXPIRED },
      });
      return false;
    }

    const metadata = parseFwaMatchChecklistMetadata(tracked.metadata);
    if (!metadata) {
      await prisma.trackedMessage.update({
        where: { messageId: message.id },
        data: { status: TRACKED_MESSAGE_STATUS.EXPIRED },
      });
      return false;
    }
    if (options?.updateRows && metadata.kind !== "bases_checklist") return false;
    if (
      options?.automatic === true &&
      (!options.autoRefreshClaimToken ||
        metadata.autoRefreshClaimToken !== options.autoRefreshClaimToken)
    ) {
      return false;
    }

    const savedMatchRevision = options?.savedMatchRevision;
    if (savedMatchRevision) {
      const expectedClanTag = normalizeChecklistClanTag(savedMatchRevision.clanTag);
      const suppliedRow = (options.rows ?? []).find(
        (row) => normalizeChecklistClanTag(row.clanTag) === expectedClanTag,
      );
      const trackedSyncReference = normalizeTrackedMessageId(tracked.referenceId ?? null);
      const suppliedWarStartTime = suppliedRow?.warStartTimeIso
        ? new Date(suppliedRow.warStartTimeIso)
        : null;
      const suppliedRevisionMatches = Boolean(
        suppliedRow &&
          normalizeWarIdText(suppliedRow.warId) === normalizeWarIdText(savedMatchRevision.warId) &&
          suppliedWarStartTime instanceof Date &&
          Number.isFinite(suppliedWarStartTime.getTime()) &&
          suppliedWarStartTime.getTime() === savedMatchRevision.warStartTime.getTime() &&
          normalizeChecklistClanTag(suppliedRow.opponentTag ?? "") ===
            normalizeChecklistClanTag(savedMatchRevision.opponentTag) &&
          String(suppliedRow.matchType ?? "UNKNOWN").toUpperCase() === savedMatchRevision.matchType &&
          String(suppliedRow.outcome ?? "UNKNOWN").toUpperCase() === savedMatchRevision.outcome &&
          Boolean(suppliedRow.matchStateInferred) === savedMatchRevision.inferredMatchType
      );
      if (
        trackedSyncReference !== savedMatchRevision.syncReferenceId ||
        !suppliedRevisionMatches
      ) {
        console.info(
          `[fwa-checklist-saved-revision] message_id=${message.id} result=skipped reason=target_or_rows_obsolete`,
        );
        return false;
      }
      const currentWar = await prisma.currentWar.findUnique({
        where: {
          clanTag_guildId: {
            guildId: tracked.guildId,
            clanTag: `#${expectedClanTag.replace(/^#/, "")}`,
          },
        },
        select: {
          warId: true,
          startTime: true,
          opponentTag: true,
          state: true,
          matchType: true,
          inferredMatchType: true,
          outcome: true,
        },
      });
      const currentWarStartTime = currentWar?.startTime;
      const currentWarMatchesSavedRevision = Boolean(
        currentWar &&
          ["preparation", "inwar"].includes(String(currentWar.state ?? "").toLowerCase()) &&
          normalizeWarIdText(currentWar.warId) === normalizeWarIdText(savedMatchRevision.warId) &&
          currentWarStartTime instanceof Date &&
          currentWarStartTime.getTime() === savedMatchRevision.warStartTime.getTime() &&
          normalizeChecklistClanTag(currentWar.opponentTag ?? "") ===
            normalizeChecklistClanTag(savedMatchRevision.opponentTag) &&
          String(currentWar.matchType ?? "UNKNOWN").toUpperCase() === savedMatchRevision.matchType &&
          String(currentWar.outcome ?? "UNKNOWN").toUpperCase() === savedMatchRevision.outcome &&
          Boolean(currentWar.inferredMatchType) === savedMatchRevision.inferredMatchType
      );
      if (!currentWarMatchesSavedRevision) {
        console.info(
          `[fwa-checklist-saved-revision] message_id=${message.id} result=skipped reason=saved_revision_obsolete`,
        );
        return false;
      }
    }

    const viewType = resolveFwaMatchChecklistViewType(tracked.metadata);
    const reconcileSource: FwaMatchChecklistReconcileSource = change
      ? "listener"
      : options?.automatic
        ? "scheduled"
        : options?.rows
          ? "button"
          : "scheduled";
    if (viewType === "Bases") {
      const syncReferenceId = normalizeTrackedMessageId(tracked.referenceId ?? null);
      let reactionObservation: FwaChecklistReactionObservation = {
        cache: message.reactions.cache,
        fetchAttempted: false,
        fetchSucceeded: false,
      };
      console.debug(
        `[fwa_checklist_bases_refresh_state] checklistMessageId=${message.id} trackedReferenceId=${tracked.referenceId ?? "none"} syncIdentityUsed=${syncReferenceId ?? "none"} rowCount=${(options?.rows ?? metadata.rows).length}`,
      );
      const sourceRows = options?.rows ?? metadata.rows;
      const currentWarByClanTag = new Map<
        string,
        {
          warId: string | number | null;
          opponentTag: string | null;
          prepStartTime: Date | null;
          startTime: Date | null;
          endTime: Date | null;
          state: string | null;
        }
      >();
      const needsCurrentWarEnrichment = sourceRows.some((row) => {
        if (row.basesStatus === "skipped") return false;
        const rowWarId = normalizeWarIdText(row.warId ?? null);
        const rowWarStartTime = row.warStartTimeIso ? new Date(row.warStartTimeIso) : null;
        const validRowWarStartTime =
          rowWarStartTime instanceof Date && Number.isFinite(rowWarStartTime.getTime());
        const rowOpponentTag = normalizeChecklistClanTag(row.opponentTag ?? "");
        return !(rowWarId && validRowWarStartTime && rowOpponentTag);
      });
      if (sourceRows.length > 0 && (!syncReferenceId || needsCurrentWarEnrichment)) {
        const clanTagVariants = [
          ...new Set(
            sourceRows.flatMap((row) => {
              const normalized = normalizeChecklistClanTag(row.clanTag);
              const bare = normalized.replace(/^#/, "");
              return bare ? [bare, `#${bare}`] : [];
            }),
          ),
        ];
        if (clanTagVariants.length > 0) {
          const currentWarRows = await prisma.currentWar.findMany({
            where: {
              guildId: tracked.guildId,
              clanTag: { in: clanTagVariants },
            },
            orderBy: [{ updatedAt: "desc" }],
            select: {
              clanTag: true,
              warId: true,
              opponentTag: true,
              prepStartTime: true,
              startTime: true,
              endTime: true,
              state: true,
            },
          }).catch(() => []);
          for (const currentWar of currentWarRows) {
            const clanTag = normalizeChecklistClanTag(String(currentWar.clanTag ?? ""));
            if (!clanTag || currentWarByClanTag.has(clanTag)) continue;
            currentWarByClanTag.set(clanTag, {
              warId: currentWar.warId ?? null,
              opponentTag: currentWar.opponentTag ?? null,
              prepStartTime: currentWar.prepStartTime ?? null,
              startTime: currentWar.startTime ?? null,
              endTime: currentWar.endTime ?? null,
              state: currentWar.state ?? null,
            });
          }
        }
      }
      const previousRowsByTag = new Map(
        metadata.rows.map((row) => [normalizeChecklistClanTag(row.clanTag), row]),
      );
      const existingReactionBaselines = metadata.basesReactionBaselines ?? [];
      const existingPendingReactionBaselineKeys = new Set(
        existingReactionBaselines
          .filter((baseline) => isFwaMatchChecklistReactionBaselinePending(baseline))
          .map((baseline) =>
            buildFwaMatchChecklistReactionBaselineKey({
              contextKey: baseline.contextKey,
              reactionKey: baseline.reactionKey,
            }),
          ),
      );
      reactionObservation = await observeFwaMatchChecklistReactionCacheForRows({
        guildId: tracked.guildId,
        messageId: message.id,
        viewType: "Bases",
        message,
        rows: sourceRows,
        observation: reactionObservation,
        forceFetch: existingPendingReactionBaselineKeys.size > 0,
      });
      const reactionCacheForObservation = reactionObservation.cache;
      const sourceTransitionBaselines = collectFwaMatchChecklistReactionBaselines({
        rows: sourceRows,
        previousRowsByTag,
        reactionCache: reactionCacheForObservation,
        observation: reactionObservation,
        existingBaselines: existingReactionBaselines,
      });
      const handledChangeRowTags = new Set<string>();
      const persistenceFailureKeys = new Set<string>();
      const resolvedWarIdentityByClanTag = new Map<
        string,
        {
          warId: string | number | null;
          warStartTime: Date | null;
          opponentTag: string | null;
        }
      >();

      const logPersistenceFailure = (
        row: FwaMatchChecklistTrackedRow,
        reason: string,
        checked: boolean,
      ): void => {
        const failureKey = `${normalizeChecklistClanTag(row.clanTag)}:${reason}`;
        if (persistenceFailureKeys.has(failureKey)) return;
        persistenceFailureKeys.add(failureKey);
        console.warn(
          `[fwa_checklist_bases_persistence] guildId=${tracked.guildId} messageId=${message.id} clanTag=${normalizeChecklistClanTag(row.clanTag)} checked=${checked} reason=${reason} rowWarId=${normalizeWarIdText(row.warId ?? null) ?? "missing"} rowWarStartTimeIso=${row.warStartTimeIso ?? "missing"} rowOpponentTag=${normalizeChecklistClanTag(row.opponentTag ?? "") || "missing"} currentWarId=${normalizeWarIdText(currentWarByClanTag.get(normalizeChecklistClanTag(row.clanTag))?.warId ?? null) ?? "missing"} currentWarStartTime=${currentWarByClanTag.get(normalizeChecklistClanTag(row.clanTag))?.startTime?.toISOString() ?? "missing"} currentWarOpponent=${normalizeChecklistClanTag(currentWarByClanTag.get(normalizeChecklistClanTag(row.clanTag))?.opponentTag ?? "") || "missing"} syncMessageId=${syncReferenceId ?? "missing"}`,
        );
      };

      const persistBasesCheckedStateForRow = async (
        row: FwaMatchChecklistTrackedRow,
        checked: boolean,
        completionActorUserId?: string | null,
      ): Promise<FwaMatchChecklistBasesCompletionTransition> => {
        const failedPersistence = (): FwaMatchChecklistBasesCompletionTransition => ({
          persisted: false,
          messageId: "",
          transition: "FAILED",
          committedByUserId: null,
        });
        const clanTag = normalizeChecklistClanTag(row.clanTag);
        const rowWarId = normalizeWarIdText(row.warId ?? null);
        const parsedRowWarStartTime = row.warStartTimeIso ? new Date(row.warStartTimeIso) : null;
        const rowWarStartTime =
          parsedRowWarStartTime instanceof Date && Number.isFinite(parsedRowWarStartTime.getTime())
            ? parsedRowWarStartTime
            : null;
        const rowOpponentTag = normalizeChecklistClanTag(row.opponentTag ?? "") || null;
        const rowHasSafeWarIdentity = Boolean(rowWarId && rowWarStartTime && rowOpponentTag);
        const currentWar = currentWarByClanTag.get(clanTag) ?? null;
        const currentWarId = normalizeWarIdText(currentWar?.warId ?? null);
        const currentWarStartTime =
          currentWar?.startTime instanceof Date && Number.isFinite(currentWar.startTime.getTime())
            ? currentWar.startTime
            : null;
        const currentWarOpponentTag = normalizeChecklistClanTag(currentWar?.opponentTag ?? "") || null;
        const currentWarHasSafeIdentity = Boolean(
          currentWarId && currentWarStartTime && currentWarOpponentTag,
        );
        const currentWarIsExplicitlyInactive = ["notinwar", "not_in_war", "not in war"].includes(
          String(currentWar?.state ?? "").trim().toLowerCase(),
        );
        const identityConflicts = Boolean(
          currentWar &&
            (Boolean(rowWarId) && rowWarId !== currentWarId ||
              Boolean(rowWarStartTime) &&
                (currentWarStartTime === null || rowWarStartTime?.getTime() !== currentWarStartTime.getTime()) ||
              Boolean(rowOpponentTag) && rowOpponentTag !== currentWarOpponentTag),
        );
        if (identityConflicts) {
          logPersistenceFailure(row, "current_war_identity_mismatch", checked);
          return failedPersistence();
        }

        if (currentWar && currentWarIsExplicitlyInactive) {
          logPersistenceFailure(row, "current_war_inactive", checked);
          return failedPersistence();
        }

        const activeBaseSwap = await this.findLatestActiveFwaBaseSwapTrackedMessageForClan({
          guildId: tracked.guildId,
          clanTag: row.clanTag,
          syncMessageId: syncReferenceId,
          currentWar: currentWar
            ? {
                warId: currentWar.warId,
                opponentTag: currentWar.opponentTag,
                prepStartTime: currentWar.prepStartTime,
                startTime: currentWar.startTime,
                endTime: currentWar.endTime,
              }
            : null,
        }).catch(() => null);
        if (checked && activeBaseSwap) {
          const issueSummary = buildFwaBaseSwapIssueSummary(
            activeBaseSwap.metadata,
            String(row.matchType ?? "").trim() || null,
          );
          if (issueSummary.hasIssues) {
            logPersistenceFailure(row, "base_swap_issues", checked);
            return failedPersistence();
          }
        }
        const resolvedWarIdentity =
          currentWarHasSafeIdentity && !currentWarIsExplicitlyInactive
            ? {
                warId: currentWar?.warId ?? null,
                warStartTime: currentWarStartTime,
                opponentTag: currentWar?.opponentTag ?? null,
              }
            : rowHasSafeWarIdentity
              ? {
                  warId: row.warId ?? null,
                  warStartTime: rowWarStartTime,
                  opponentTag: row.opponentTag ?? null,
                }
              : null;
        if (resolvedWarIdentity) {
          resolvedWarIdentityByClanTag.set(clanTag, resolvedWarIdentity);
        }
        if (!resolvedWarIdentity && !syncReferenceId) {
          logPersistenceFailure(row, "no_safe_war_or_sync_identity", checked);
          return failedPersistence();
        }
        // Bind the confirmation to the roster actually reviewed: a row rendered against a roster digest may
        // only confirm while the current roster still matches it (stale reactions cannot confirm an unseen delta).
        // The digest that counts is the one on the STORED message row (what the human actually saw), not the
        // freshly rebuilt row, which always matches current evidence.
        const renderedRosterDigest =
          metadata.rows.find((storedRow) => normalizeChecklistClanTag(storedRow.clanTag) === clanTag)
            ?.rosterDigest ?? null;
        let reviewedRosterTags: string[] | null = null;
        if (checked && renderedRosterDigest) {
          const warIdNumber = Number(resolvedWarIdentity?.warId ?? NaN);
          const evidence =
            resolvedWarIdentity &&
            Number.isInteger(warIdNumber) &&
            resolvedWarIdentity.warStartTime &&
            resolvedWarIdentity.opponentTag
              ? await loadFwaBasesCurrentRosterEvidence({
                  guildId: tracked.guildId,
                  clanTag: row.clanTag,
                  warId: warIdNumber,
                  startTime: resolvedWarIdentity.warStartTime,
                  opponentTag: normalizeChecklistClanTag(resolvedWarIdentity.opponentTag),
                }).catch(() => undefined)
              : null;
          if (!evidence || evidence.digest !== renderedRosterDigest) {
            logPersistenceFailure(
              row,
              evidence === undefined
                ? "roster_evidence_read_failed"
                : evidence === null
                  ? "roster_evidence_unavailable"
                  : "roster_changed_since_render",
              checked,
            );
            return failedPersistence();
          }
          reviewedRosterTags = evidence.members.map((member) => member.playerTag);
        }
        let persisted: FwaMatchChecklistBasesCompletionTransition;
        try {
          persisted = await this.setFwaMatchChecklistBasesCompletion({
            guildId: tracked.guildId,
            channelId: tracked.channelId,
            createdByUserId: metadata.createdByUserId,
            clanTag: row.clanTag,
            clanName: null,
            ...(resolvedWarIdentity
              ? {
                  warId: resolvedWarIdentity.warId,
                  warStartTime: resolvedWarIdentity.warStartTime,
                  opponentTag: resolvedWarIdentity.opponentTag,
                }
              : {
                  syncReferenceId,
                }),
            checked,
            completionActorUserId: completionActorUserId ?? null,
            reviewedRosterTags,
          });
        } catch (err) {
          logPersistenceFailure(row, "completion_write_error", checked);
          console.debug(
            `[fwa_checklist_bases_persistence] guildId=${tracked.guildId} messageId=${message.id} clanTag=${clanTag} reason=completion_write_error_detail error=${formatError(err)}`,
          );
          return failedPersistence();
        }
        if (!persisted.persisted) {
          logPersistenceFailure(row, "completion_write_returned_false", checked);
        }
        return persisted;
      };

      const completionStatusByTag = new Map<string, boolean>();
      const changedRowTag = change
        ? findChecklistRowTagForReaction(sourceRows, change.reaction)
        : null;
      if (change && changedRowTag) {
        const reactionChange = change;
        const matchedRow = sourceRows.find(
          (row) => normalizeChecklistClanTag(row.clanTag) === changedRowTag,
        );
        console.debug(
          `[fwa_checklist_reaction_matched] guildId=${tracked.guildId} messageId=${message.id} clanTag=${changedRowTag} matched=${Boolean(matchedRow)} reason=${matchedRow ? (matchedRow.basesStatus === "skipped" ? "skipped_row" : "matched_row") : "row_not_found"}`,
        );
        if (matchedRow && matchedRow.basesStatus !== "skipped") {
          handledChangeRowTags.add(changedRowTag);
          const matchedReaction = findFwaMatchChecklistReactionEntry(
            reactionCacheForObservation,
            matchedRow,
          );
          const matchedReactionCount = matchedReaction?.count ?? reactionChange.reaction.count ?? 0;
          const matchedReactionUserCount = matchedReaction
            ? getFwaMatchChecklistReactionUserCount(matchedReaction)
            : Math.max(0, Math.trunc(Number(matchedReactionCount ?? 0)));
          const matchedBaseline = findFwaMatchChecklistReactionBaseline(
            sourceTransitionBaselines,
            matchedRow,
          );
          if (reactionChange.kind === "add") {
            const persisted = await persistBasesCheckedStateForRow(
              matchedRow,
              true,
              reactionChange.reactorUserId ?? null,
            );
            if (persisted.persisted) {
              completionStatusByTag.set(changedRowTag, true);
              if (
                persisted.transition === "COMMITTED" &&
                persisted.committedByUserId === reactionChange.reactorUserId &&
                reactionChange.reactorUserId &&
                options?.client
              ) {
                const resolvedWarIdentity = resolvedWarIdentityByClanTag.get(changedRowTag) ?? null;
                const accountabilityWarIdentity = buildAccountabilityWarIdentity({
                  warId: resolvedWarIdentity?.warId ?? matchedRow.warId ?? null,
                  warStartTime:
                    resolvedWarIdentity?.warStartTime ??
                    (matchedRow.warStartTimeIso ? new Date(matchedRow.warStartTimeIso) : null),
                  opponentTag: resolvedWarIdentity?.opponentTag ?? matchedRow.opponentTag ?? null,
                });
                const committedActor = persisted.committedByUserId;
                if (
                  committedActor &&
                  accountabilityWarIdentity.warId !== null &&
                  accountabilityWarIdentity.warStartTime !== null &&
                  accountabilityWarIdentity.opponentTag !== null
                ) {
                  await fwaAccountabilityNotificationService
                    .notifyBasesChecked({
                      client: options.client,
                      guildId: tracked.guildId,
                      clanTag: matchedRow.clanTag,
                      actorUserId: committedActor,
                      ...accountabilityWarIdentity,
                      checklistChannelId: tracked.channelId,
                      checklistMessageId: tracked.messageId,
                    })
                    .catch((error) => {
                      console.error(
                        `[fwa-accountability] bases reaction notification failed guild=${tracked.guildId} clan=${matchedRow.clanTag} message=${message.id} error=${formatError(error)}`,
                      );
                    });
                }
              }
            }
            if (
              persisted.persisted &&
              reactionChange.reactorUserId
            ) {
              const resolvedWarIdentity = resolvedWarIdentityByClanTag.get(changedRowTag) ?? null;
              const warStartTime =
                resolvedWarIdentity?.warStartTime ??
                (matchedRow.warStartTimeIso
                  ? new Date(matchedRow.warStartTimeIso)
                  : await resolveChecklistWarStartTimeFromCurrentWar({
                      guildId: tracked.guildId,
                      clanTag: matchedRow.clanTag,
                      warId: matchedRow.warId ?? null,
                      opponentTag: matchedRow.opponentTag ?? null,
                    }));
              await repWorkActivityService.recordBasesChecklistChecked({
                guildId: tracked.guildId,
                discordUserId: reactionChange.reactorUserId,
                clanTag: matchedRow.clanTag,
                syncMessageId: normalizeTrackedMessageId(tracked.referenceId ?? null),
                sourceMessageId: message.id,
                sourceTrackedMessageId: tracked.id,
                warId: resolvedWarIdentity?.warId ?? matchedRow.warId ?? null,
                warStartTime,
                opponentTag: resolvedWarIdentity?.opponentTag ?? matchedRow.opponentTag ?? null,
                eventAt: new Date(),
                metadata: {
                  source: "fwa_match_checklist",
                  viewType: "Bases",
                  scopeKey: metadata.scopeKey ?? null,
                  rowContextKey: matchedRow.contextKey ?? null,
                  reactionEmojiId: reactionChange.reaction.emoji.id,
                  reactionEmojiName: reactionChange.reaction.emoji.name,
                  reactionCount: reactionChange.reaction.count ?? null,
                  checklistMessageId: tracked.messageId,
                  checklistReferenceId: tracked.referenceId ?? null,
                },
              });
            }
          } else if (
            isFwaMatchChecklistReactionObservationAuthoritative({
              reaction: matchedReaction,
              observation: reactionObservation,
            })
          ) {
            if (isFwaMatchChecklistReactionBaselinePending(matchedBaseline)) {
              console.warn(
                `[fwa_checklist_reaction_observation] guildId=${tracked.guildId} messageId=${message.id} clanTag=${changedRowTag} reason=pending_baseline_unresolved`,
              );
            } else {
              const checked =
                matchedBaseline && matchedBaseline.userCount !== null
                  ? matchedReactionUserCount > matchedBaseline.userCount
                  : Math.trunc(Number(matchedReactionCount ?? 0)) > 1;
              const persisted = await persistBasesCheckedStateForRow(matchedRow, checked);
              if (persisted.persisted) {
                completionStatusByTag.set(changedRowTag, checked);
              }
            }
          } else {
            console.warn(
              `[fwa_checklist_reaction_observation] guildId=${tracked.guildId} messageId=${message.id} clanTag=${changedRowTag} reason=source_observation_unavailable`,
            );
          }
        }
      }

      const checklistService = await import("./FwaMatchChecklistService");
      // Reaction refreshes operate on the persisted tracked-message snapshot.
      // Live-war acquisition belongs to initial publication and explicit
      // refreshes, never to this event hot path.
      const updatedRows = options?.updateRows
        ? await options.updateRows(metadata.rows.map((row) => ({ ...row })))
        : options?.rows ?? metadata.rows;
      if (!updatedRows) return false;
      let effectiveRows = updatedRows.map((row) => ({ ...row }));
      if (!options?.updateRows) {
        const priorBaseSwapLinks = new Map(
          metadata.rows.filter((row) => row.baseSwapJumpUrl).map((row) => [
            `${normalizeChecklistClanTag(row.clanTag)}:${String(row.warId ?? "")}:${String(row.warStartTimeIso ?? "")}:${normalizeChecklistClanTag(row.opponentTag ?? "")}`,
            row.baseSwapJumpUrl!,
          ]),
        );
        const rowsWithCurrentBaseSwapLinks: FwaMatchChecklistTrackedRow[] = [];
        for (const row of effectiveRows) {
          const key = `${normalizeChecklistClanTag(row.clanTag)}:${String(row.warId ?? "")}:${String(row.warStartTimeIso ?? "")}:${normalizeChecklistClanTag(row.opponentTag ?? "")}`;
          const priorLink = priorBaseSwapLinks.get(key);
          if (row.baseSwapJumpUrl || !priorLink) {
            rowsWithCurrentBaseSwapLinks.push(row);
            continue;
          }
          const priorMessageId = (() => {
            try {
              return new URL(priorLink).pathname.split("/").filter(Boolean).at(-1) ?? null;
            } catch {
              return null;
            }
          })();
          const warStartTime = row.warStartTimeIso ? new Date(row.warStartTimeIso) : null;
          const currentPrimary = await this.findLatestActiveFwaBaseSwapTrackedMessageForClan({
            guildId: tracked.guildId,
            clanTag: row.clanTag,
            syncMessageId: normalizeTrackedMessageId(tracked.referenceId ?? null),
            clanKind: "FWA",
            currentWar: {
              warId: row.warId ?? null,
              startTime: warStartTime,
              opponentTag: row.opponentTag ?? null,
              prepStartTime: null,
              endTime: null,
            },
          });
          rowsWithCurrentBaseSwapLinks.push(
            priorMessageId && currentPrimary?.messageId === priorMessageId
              ? { ...row, baseSwapJumpUrl: priorLink }
              : row,
          );
        }
        effectiveRows = rowsWithCurrentBaseSwapLinks;
      }
      reactionObservation = await observeFwaMatchChecklistReactionCacheForRows({
        guildId: tracked.guildId,
        messageId: message.id,
        viewType: "Bases",
        message,
        rows: effectiveRows,
        observation: reactionObservation,
      });
      const effectiveReactionCache = reactionObservation.cache;
      let finalReactionBaselines = collectFwaMatchChecklistReactionBaselines({
        rows: effectiveRows,
        previousRowsByTag,
        reactionCache: effectiveReactionCache,
        observation: reactionObservation,
        existingBaselines: metadata.basesReactionBaselines ?? [],
      });
      let completionStateChanged = false;
      for (const row of effectiveRows) {
        if (!shouldApplyFwaMatchChecklistBadgeReaction(row, "Bases")) continue;
        const reaction = findFwaMatchChecklistReactionEntry(effectiveReactionCache, row);
        console.debug(
          `[fwa_checklist_reaction_matched] guildId=${tracked.guildId} messageId=${message.id} clanTag=${row.clanTag} matched=${Boolean(reaction && (reaction.count ?? 0) > 1)} reason=${reaction ? (reaction.count ?? 0) > 1 ? "reaction_count_gt_1" : "reaction_count_le_1" : "no_reaction"}`,
        );
        const rowTag = normalizeChecklistClanTag(row.clanTag);
        if (handledChangeRowTags.has(rowTag)) {
          continue;
        }
        if (row.basesStatus === "skipped") {
          console.debug(
            `[fwa_checklist_reaction_matched] guildId=${tracked.guildId} messageId=${message.id} clanTag=${row.clanTag} matched=false reason=skipped_row`,
          );
          continue;
        }
        const baseline = findFwaMatchChecklistReactionBaseline(finalReactionBaselines, row);
        const baselineKey = baseline
          ? buildFwaMatchChecklistReactionBaselineKey({
              contextKey: baseline.contextKey,
              reactionKey: baseline.reactionKey,
            })
          : null;
        if (baselineKey && existingPendingReactionBaselineKeys.has(baselineKey)) {
          continue;
        }
        if (
          !isFwaMatchChecklistReactionObservationAuthoritative({
            reaction,
            observation: reactionObservation,
          })
        ) {
          continue;
        }
        if (!reaction) {
          continue;
        }
        const currentUserCount = getFwaMatchChecklistReactionUserCount(reaction);
        const shouldPersist = baseline
          ? baseline.userCount !== null && currentUserCount > baseline.userCount
          : (reaction.count ?? 0) > 1;
        if (shouldPersist) {
          const persisted = await persistBasesCheckedStateForRow(row, true);
          if (persisted.persisted) {
            completionStateChanged = true;
            completionStatusByTag.set(normalizeChecklistClanTag(row.clanTag), true);
          }
        }
      }
      if (completionStateChanged || completionStatusByTag.size > 0) {
        effectiveRows = effectiveRows.map((row) => {
          const checked = completionStatusByTag.get(normalizeChecklistClanTag(row.clanTag));
          return checked === undefined
            ? row
            : applyFwaMatchChecklistBasesCompletionToRow(row, checked);
        });
      }
      const blockedReactionKeys = new Set(
        finalReactionBaselines
          .filter(isFwaMatchChecklistReactionBaselinePending)
          .map((baseline) =>
            buildFwaMatchChecklistReactionBaselineKey({
              contextKey: baseline.contextKey,
              reactionKey: baseline.reactionKey,
            }),
          ),
      );
      const content = checklistService.buildFwaMatchBasesMessageContent({
        rows: effectiveRows,
      });
      const extendedExpiresAt = options?.automatic
        ? null
        : resolveExtendedChecklistExpiresAt(
            tracked.expiresAt ?? null,
            options?.expiresAt ?? null,
          );
      if (
        options?.automatic &&
        options.autoRefreshClaimToken &&
        !(await this.stillOwnsFwaChecklistRefreshClaim({
          trackedMessageId: tracked.id,
          claimToken: options.autoRefreshClaimToken,
        }))
      ) {
        console.warn(
          `[tracked-message] fwa checklist refresh lost ownership guild=${tracked.guildId} messageId=${message.id} view=Bases reason=claim_changed_before_edit`,
        );
        return false;
      }
      const desiredMetadata: FwaMatchChecklistTrackedMetadata = {
        ...metadata,
        kind: "bases_checklist",
        scopeKey: options?.scopeKey ?? metadata.scopeKey ?? null,
        referenceId: tracked.referenceId ?? null,
        checkedClanTags: [],
        basesReactionBaselines: finalReactionBaselines,
        expectedTrackedClanTags:
          options?.expectedTrackedClanTags ?? metadata.expectedTrackedClanTags,
        autoRefreshClaimToken: metadata.autoRefreshClaimToken,
        ...(options?.autoRefreshCompletedAtIso
          ? { autoRefreshCompletedAtIso: options.autoRefreshCompletedAtIso }
          : {}),
        rows: effectiveRows.map((row) => ({ ...row })),
        guildId: tracked.guildId,
        channelId: tracked.channelId,
        messageId: tracked.messageId,
        clanTag: tracked.clanTag ?? null,
      };
      const persistedMetadata = await this.reconcileFwaChecklistMetadataAfterConflict({
        tracked,
        baseMetadata: metadata,
        desiredMetadata,
        extendedExpiresAt,
        message,
        automaticClaimToken: options?.automatic ? options.autoRefreshClaimToken : null,
        revalidateBeforeConflict: options?.updateRows ? options.validateUpdate : null,
        revalidationScopeClanTag: options?.baseSwapScopeClanTag ?? null,
        recoveryExpectedContents: [content],
        renderContent: (reconciledMetadata) =>
          checklistService.buildFwaMatchBasesMessageContent({
            rows: reconciledMetadata.rows,
          }),
      });
      if (!persistedMetadata) {
        return false;
      }
      await this.ensureFwaBasesNewPlayersComponent(
        message,
        persistedMetadata.metadata.rows,
        checklistService,
      );
      await reconcileChecklistBadgeReactions({
        guildId: tracked.guildId,
        messageId: message.id,
        message,
        rows: persistedMetadata.metadata.rows,
        source: reconcileSource,
        viewType: "Bases",
        reactionObservation,
        blockedReactionKeys,
      });
      return true;
    }

    const effectiveRows = options?.rows ?? metadata.rows;
    let reactionObservation: FwaChecklistReactionObservation = {
      cache: message.reactions.cache,
      fetchAttempted: false,
      fetchSucceeded: false,
    };
    reactionObservation = await observeFwaMatchChecklistReactionCacheForRows({
      guildId: tracked.guildId,
      messageId: message.id,
      viewType: "Mail",
      message,
      rows: effectiveRows,
      observation: reactionObservation,
    });
    // Mail completion is durable event state. Reaction observation below is only
    // used by badge reconciliation; cache presence must not rewrite this set.
    const persistedCheckedTags = new Set(
      (metadata.checkedClanTags ?? [])
        .map((clanTag) => normalizeChecklistClanTag(clanTag))
        .filter((clanTag): clanTag is string => Boolean(clanTag)),
    );
    const reactedTags = new Set<string>(persistedCheckedTags);
    let manualMailConfirmation: {
      actorUserId: string;
      row: FwaMatchChecklistTrackedRow;
    } | null = null;
    const changedRowTag = change
      ? findChecklistRowTagForReaction(effectiveRows, change.reaction)
      : null;
    if (change && changedRowTag) {
      const reactionChange = change;
      const matchedRow = effectiveRows.find(
        (row) => normalizeChecklistClanTag(row.clanTag) === changedRowTag,
      );
      console.debug(
        `[fwa_checklist_reaction_matched] guildId=${tracked.guildId} messageId=${message.id} clanTag=${changedRowTag} matched=${Boolean(matchedRow)} reason=${matchedRow ? "matched_row" : "row_not_found"}`,
      );
      if (matchedRow && reactionChange.kind === "add" && reactionChange.reactorUserId) {
        if (!persistedCheckedTags.has(changedRowTag) && !options?.automatic) {
          manualMailConfirmation = {
            actorUserId: reactionChange.reactorUserId,
            row: matchedRow,
          };
        }
        const warStartTime =
          matchedRow.warStartTimeIso
            ? new Date(matchedRow.warStartTimeIso)
            : await resolveChecklistWarStartTimeFromCurrentWar({
                guildId: tracked.guildId,
                clanTag: matchedRow.clanTag,
                warId: matchedRow.warId ?? null,
                opponentTag: matchedRow.opponentTag ?? null,
              });
        await repWorkActivityService.recordMailChecked({
          guildId: tracked.guildId,
          discordUserId: reactionChange.reactorUserId,
          clanTag: matchedRow.clanTag,
          syncMessageId: normalizeTrackedMessageId(tracked.referenceId ?? null),
          sourceMessageId: message.id,
          sourceTrackedMessageId: tracked.id,
          warId: matchedRow.warId ?? null,
          warStartTime,
          opponentTag: matchedRow.opponentTag ?? null,
          eventAt: new Date(),
          metadata: {
            source: "fwa_match_checklist",
            viewType: "Mail",
            scopeKey: metadata.scopeKey ?? null,
            rowContextKey: matchedRow.contextKey ?? null,
            reactionEmojiId: reactionChange.reaction.emoji.id,
            reactionEmojiName: reactionChange.reaction.emoji.name,
            reactionCount: reactionChange.reaction.count ?? null,
            checklistMessageId: tracked.messageId,
            checklistReferenceId: tracked.referenceId ?? null,
          },
        });
      }
      if (matchedRow && reactionChange.kind === "add") {
        reactedTags.add(changedRowTag);
      } else if (matchedRow && reactionChange.kind === "remove") {
        reactionObservation = await observeFwaMatchChecklistReactionCacheForRows({
          guildId: tracked.guildId,
          messageId: message.id,
          viewType: "Mail",
          message,
          rows: [matchedRow],
          observation: reactionObservation,
          forceFetch: true,
        });
        const matchingReaction = findFwaMatchChecklistReactionEntry(
          reactionObservation.cache,
          matchedRow,
        );
        const observedCount = matchingReaction?.count;
        const observedMe = matchingReaction?.me;
        const hasValidObservedCount =
          typeof observedCount === "number" &&
          Number.isFinite(observedCount) &&
          Number.isInteger(observedCount) &&
          observedCount >= 0;
        const hasValidObservedMe = observedMe === true || observedMe === false;
        const hasAuthoritativeCount =
          reactionObservation.fetchSucceeded === true &&
          matchingReaction !== undefined &&
          hasValidObservedCount &&
          hasValidObservedMe &&
          (observedMe !== true ||
            (typeof observedCount === "number" && observedCount >= 1));
        const humanCount =
          reactionObservation.fetchSucceeded !== true
            ? null
            : matchingReaction === undefined
              ? 0
              : hasAuthoritativeCount
                ? getFwaMatchChecklistReactionUserCount(matchingReaction)
                : null;
        if (humanCount === 0) {
          reactedTags.delete(changedRowTag);
        } else if (humanCount === null) {
          console.warn(
            `[fwa_checklist_reaction_observation] guildId=${tracked.guildId} messageId=${message.id} clanTag=${changedRowTag} reason=source_observation_unavailable action=preserve_completion`,
          );
        }
      }
    }

    const content = buildFwaMatchChecklistMessageContent({
      rows: effectiveRows,
      checkedClanTags: reactedTags,
      syncNumber: options?.syncNumber ?? metadata.syncNumber ?? null,
    });
    const extendedExpiresAt = options?.automatic
      ? null
      : resolveExtendedChecklistExpiresAt(
          tracked.expiresAt ?? null,
          options?.expiresAt ?? null,
        );
    if (
      options?.automatic &&
      options.autoRefreshClaimToken &&
      !(await this.stillOwnsFwaChecklistRefreshClaim({
        trackedMessageId: tracked.id,
        claimToken: options.autoRefreshClaimToken,
      }))
    ) {
      console.warn(
        `[tracked-message] fwa checklist refresh lost ownership guild=${tracked.guildId} messageId=${message.id} view=Mail reason=claim_changed_before_edit`,
      );
      return false;
    }
    const desiredMetadata: FwaMatchChecklistTrackedMetadata = {
      ...metadata,
      createdByUserId: metadata.createdByUserId,
      createdAtIso: metadata.createdAtIso,
      scopeKey: options?.scopeKey ?? metadata.scopeKey ?? null,
      referenceId: tracked.referenceId ?? null,
      syncNumber: options?.syncNumber ?? metadata.syncNumber ?? null,
      checkedClanTags: [...reactedTags],
      expectedTrackedClanTags:
        options?.expectedTrackedClanTags ?? metadata.expectedTrackedClanTags,
      autoRefreshClaimToken: metadata.autoRefreshClaimToken,
      ...(options?.autoRefreshCompletedAtIso
        ? { autoRefreshCompletedAtIso: options.autoRefreshCompletedAtIso }
        : {}),
      rows: effectiveRows.map((row) => ({ ...row })),
      guildId: tracked.guildId,
      channelId: tracked.channelId,
      messageId: tracked.messageId,
      clanTag: tracked.clanTag ?? null,
    };
    const persistedMetadata = await this.reconcileFwaChecklistMetadataAfterConflict({
      tracked,
      baseMetadata: metadata,
      desiredMetadata,
      extendedExpiresAt,
      message,
      automaticClaimToken: options?.automatic ? options.autoRefreshClaimToken : null,
      recoveryExpectedContents: [content],
      renderContent: (reconciledMetadata) =>
        buildFwaMatchChecklistMessageContent({
          rows: reconciledMetadata.rows,
          checkedClanTags: reconciledMetadata.checkedClanTags ?? [],
          syncNumber: reconciledMetadata.syncNumber ?? null,
        }),
    });
    if (!persistedMetadata) {
      return false;
    }
    if (
      manualMailConfirmation &&
      options?.client &&
      persistedMetadata.appliedCheckedClanTags.includes(
        normalizeChecklistClanTag(manualMailConfirmation.row.clanTag),
      )
    ) {
      const row = manualMailConfirmation.row;
      const accountabilityWarIdentity = buildAccountabilityWarIdentity({
        warId: row.warId ?? null,
        warStartTime: row.warStartTimeIso ? new Date(row.warStartTimeIso) : null,
        opponentTag: row.opponentTag ?? null,
      });
      if (
        accountabilityWarIdentity.warId !== null &&
        accountabilityWarIdentity.warStartTime !== null &&
        accountabilityWarIdentity.opponentTag !== null
      ) {
        await fwaAccountabilityNotificationService
          .notifyMailConfirmed({
            client: options.client,
            guildId: tracked.guildId,
            clanTag: row.clanTag,
            actorUserId: manualMailConfirmation.actorUserId,
            ...accountabilityWarIdentity,
            checklistChannelId: tracked.channelId,
            checklistMessageId: tracked.messageId,
          })
          .catch((error) => {
            console.error(
              `[fwa-accountability] mail confirmation notification failed guild=${tracked.guildId} clan=${row.clanTag} message=${message.id} error=${formatError(error)}`,
            );
          });
      }
    }
    await reconcileChecklistBadgeReactions({
      guildId: tracked.guildId,
      messageId: message.id,
      message,
      rows: persistedMetadata.metadata.rows,
      source: reconcileSource,
      viewType: "Mail",
      reactionObservation,
    });
    return true;
  }
}

export const trackedMessageService = new TrackedMessageService();
