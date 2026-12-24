import {
  FWA_BASES_CARRIED_FORWARD_LABEL,
  buildFwaBasesIncomingDetailLines,
  formatFwaBasesIncomingSuffix,
  resolveFwaBasesCheckDecision,
} from "./fwa/FwaBasesCarryoverService";
import { Client } from "discord.js";
import { prisma } from "../prisma";
import { CoCService } from "./CoCService";
import { normalizeClanTag } from "./PlayerLinkService";
import { sanitizeClanName, parseCocApiTime } from "./fwaChecklistParsers";
import {
  buildFwaMatchChecklistRowContextKey,
  buildFwaMatchChecklistScopeKey,
  findLatestFwaMatchChecklistCheckedClanTags,
  buildFwaBaseSwapIssueSummary,
  TRACKED_MESSAGE_FEATURE_TYPE,
  TRACKED_MESSAGE_STATUS,
  parseSyncTimeMetadata,
  type FwaMatchChecklistTrackedRow,
  trackedMessageService,
  buildFwaMatchCompactCopyLine,
  resolveTrackedMessageSyncIdentity,
  normalizeTrackedMessageId,
} from "./TrackedMessageService";
import { resolveFwaMatchStateEmoji } from "./FwaMatchStateEmojiService";
import { WarMailLifecycleService } from "./WarMailLifecycleService";
import { formatError } from "../helper/formatError";
import {
  compareActiveWarIdentities,
  deriveFwaProjectedOutcomeFromPreparedSync,
  resolveFwaOutcomeFromPreparedEvidence,
  resolveMatchTypeWithPreparedStoredSync,
  type PreparedStoredSyncMatchRow,
} from "./MatchTypeResolutionService";
import { reconcileActiveWarIdentity } from "./ActiveWarIdentityReconciliationService";
import {
  ActiveWarSyncResolutionService,
  buildActiveWarSyncIdentity,
} from "./ActiveWarSyncResolutionService";
import {
  PointsEstimateResolverService,
  resolveSafeFwaPointsProjection,
} from "./PointsEstimateResolverService";
import type { FwaPreparationEndCandidate } from "./fwa/preparationCountdown";

const pointsEstimateResolver = new PointsEstimateResolverService();
const activeWarSyncResolution = new ActiveWarSyncResolutionService();

type ChecklistActiveWarSyncResolver = Pick<
  ActiveWarSyncResolutionService,
  "resolveActiveWarSyncFromCanonicalCycle"
>;

type FwaMatchChecklistViewType = "Mail" | "Bases";
type FwaChecklistSyncIdentitySource =
  | "override"
  | "active_sync_post"
  | "expired_sync_post_fallback"
  | "none";

type ChecklistPersistedSyncRow = PreparedStoredSyncMatchRow & {
  clanTag: string;
  warId: string | null;
  warStartTime: Date;
  outcome: string | null;
  lastKnownOutcome: string | null;
  needsValidation: boolean;
};

type ChecklistEffectiveMatchState = {
  matchType: "FWA" | "BL" | "MM" | "SKIP" | "UNKNOWN";
  outcome: "WIN" | "LOSE" | "UNKNOWN" | null;
  inferred: boolean;
  outcomeInferred: boolean;
};

type ChecklistLiveWarIdentity = {
  state: "preparation" | "inWar" | "notInWar" | "unknown";
  warId: number | string | null;
  startTime: Date | null;
  opponentTag: string | null;
};

type CurrentWarLookupResult =
  | { status: "success"; war: any | null }
  | { status: "unavailable"; war: null };

function normalizeCurrentWarLookupResult(value: any): CurrentWarLookupResult {
  if (value && (value.status === "success" || value.status === "unavailable") && "war" in value) {
    if (value.status === "unavailable" || value.war == null) {
      return { status: "unavailable", war: null };
    }
    return { status: "success", war: value.war };
  }
  return value == null
    ? { status: "unavailable", war: null }
    : { status: "success", war: value };
}

type FwaMatchChecklistSingleView = {
  liveRevisionFields?: {
    warId?: string | number | null;
    opponentTag?: string | null;
  } | null;
};

export type FwaMatchChecklistRenderState = {
  viewType: FwaMatchChecklistViewType;
  rows: FwaMatchChecklistTrackedRow[];
  scopeKey: string;
  checkedClanTags: string[];
  referenceId: string | null;
  syncNumber: number | null;
  expiresAt: Date | null;
  emptyMessage: string | null;
  expectedTrackedClanTags?: string[];
  preparationEndCandidates?: FwaPreparationEndCandidate[];
};

/** Resolve a canonical cycle from an exact saved announcement root or legacy readiness message. */
export async function resolveFwaChecklistSyncNumberByMessageId(
  guildIdInput: string,
  messageIdInput: string | null,
): Promise<number | null> {
  const guildId = String(guildIdInput ?? "").trim();
  const messageId = String(messageIdInput ?? "").trim();
  if (!guildId || !messageId) return null;
  try {
    const [legacySchedules, tracked] = await Promise.all([
      prisma.scheduledSyncPost.findMany({
        where: { guildId, publishedMessageId: messageId },
        select: { id: true, syncTime: true },
        take: 2,
      }),
      prisma.trackedMessage.findUnique({
        where: { messageId },
        select: { guildId: true, featureType: true, referenceId: true, metadata: true },
      }),
    ]);
    if (legacySchedules.length > 1 || (tracked && tracked.guildId !== guildId)) return null;

    const legacySchedule = legacySchedules[0];
    const isAnnouncementRoot =
      tracked?.featureType === TRACKED_MESSAGE_FEATURE_TYPE.SYNC_TIME_POST &&
      tracked.referenceId === null;
    let schedule = legacySchedule;
    if (isAnnouncementRoot) {
      const metadata = parseSyncTimeMetadata(tracked.metadata);
      if (!metadata) return null;
      const syncTime = new Date(metadata.syncTimeIso);
      if (!Number.isFinite(syncTime.getTime()) ||
          syncTime.getTime() !== metadata.syncEpochSeconds * 1000) return null;

      // Both the announcement and internal schedule persist this exact boundary.
      // Never attach to the latest/closest cycle or the currently active dashboard.
      const exactSchedules = await prisma.scheduledSyncPost.findMany({
        where: { guildId, syncTime },
        select: { id: true, syncTime: true },
        take: 2,
      });
      if (exactSchedules.length !== 1) return null;
      const exactSchedule = exactSchedules[0];
      if (exactSchedule.syncTime.getTime() !== syncTime.getTime() ||
          (legacySchedule && legacySchedule.id !== exactSchedule.id)) return null;
      schedule = exactSchedule;
    }
    if (!String(schedule?.id ?? "").trim()) return null;
    const cycles = await prisma.syncCycle.findMany({
      where: { guildId, scheduledSyncPostId: schedule.id },
      select: { syncNumber: true, syncTime: true },
      take: 2,
    });
    if (cycles[0]?.syncTime.getTime() !== schedule.syncTime.getTime()) return null;
    if (cycles.length !== 1) return null;
    const syncNumber = cycles[0]?.syncNumber;
    return Number.isSafeInteger(syncNumber) && Number(syncNumber) > 0 ? Number(syncNumber) : null;
  } catch {
    return null;
  }
}

const MAILBOX_SENT_EMOJI = "📬";
const MAILBOX_NOT_SENT_EMOJI = "📭";

function normalizeTagBare(tag: string): string {
  return String(tag ?? "")
    .trim()
    .replace(/^#/, "")
    .toUpperCase();
}

function normalizeChecklistClanTag(tag: string): string {
  const normalized = normalizeClanTag(tag);
  return normalized || normalizeTagBare(tag);
}

function buildDiscordMessageLink(input: {
  guildId: string | null | undefined;
  channelId: string | null | undefined;
  messageId: string | null | undefined;
}): string | null {
  const guildId = String(input.guildId ?? "").trim();
  const channelId = String(input.channelId ?? "").trim();
  const messageId = String(input.messageId ?? "").trim();
  if (!guildId || !channelId || !messageId) return null;
  return `https://discord.com/channels/${guildId}/${channelId}/${messageId}`;
}

function parseTrackedClanBadge(
  badge: string | null | undefined,
): {
  badgeEmojiId: string | null;
  badgeEmojiName: string | null;
  badgeEmojiInline: string;
} {
  const trimmed = String(badge ?? "").trim();
  if (!trimmed) {
    return {
      badgeEmojiId: null,
      badgeEmojiName: null,
      badgeEmojiInline: "",
    };
  }
  const custom = /^<a?:([A-Za-z0-9_]{2,32}):(\d{1,22})>$/.exec(trimmed);
  if (custom) {
    return {
      badgeEmojiId: custom[2],
      badgeEmojiName: custom[1],
      badgeEmojiInline: `<${custom[0].startsWith("<a:") ? "a" : ""}:${custom[1]}:${custom[2]}>`,
    };
  }
  return {
    badgeEmojiId: null,
    badgeEmojiName: trimmed,
    badgeEmojiInline: trimmed,
  };
}

function buildFallbackChecklistExpiresAt(params?: {
  nowMs?: number;
  fallbackExpiresAt?: Date | null;
}): Date {
  if (
    params?.fallbackExpiresAt instanceof Date &&
    Number.isFinite(params.fallbackExpiresAt.getTime())
  ) {
    return params.fallbackExpiresAt;
  }
  return new Date((params?.nowMs ?? Date.now()) + 30 * 60 * 1000);
}

type ChecklistExpiryCandidate = {
  label: string;
  value: Date | null | undefined;
};

function buildChecklistWarTimingCandidates(input: {
  prepStartTime?: Date | null;
  startTime?: Date | null;
  endTime?: Date | null;
} | null | undefined): ChecklistExpiryCandidate[] {
  if (!input) {
    return [];
  }
  return [
    { label: "currentWar.endTime", value: input.endTime ?? null },
    {
      label: "currentWar.startTime+24h",
      value:
        input.startTime instanceof Date && Number.isFinite(input.startTime.getTime())
          ? new Date(input.startTime.getTime() + 24 * 60 * 60 * 1000)
          : null,
    },
    {
      label: "currentWar.prepStartTime+47h",
      value:
        input.prepStartTime instanceof Date && Number.isFinite(input.prepStartTime.getTime())
          ? new Date(input.prepStartTime.getTime() + 47 * 60 * 60 * 1000)
          : null,
    },
  ];
}

function resolveChecklistExpiresAt(params: {
  warTimingCandidates: ChecklistExpiryCandidate[];
  nowMs?: number;
  fallbackExpiresAt?: Date | null;
  logPrefix: string;
}): Date {
  const nowMs = params.nowMs ?? Date.now();
  const validFutureWarEndTimes: Date[] = [];
  for (const candidate of params.warTimingCandidates ?? []) {
    if (!(candidate.value instanceof Date) || !Number.isFinite(candidate.value.getTime())) {
      continue;
    }
    const candidateMs = candidate.value.getTime();
    if (candidateMs <= nowMs) {
      console.debug(
        `${params.logPrefix} expiry_candidate_ignored reason=past label=${candidate.label} candidateIso=${candidate.value.toISOString()} nowIso=${new Date(nowMs).toISOString()}`,
      );
      continue;
    }
    validFutureWarEndTimes.push(candidate.value);
  }
  if (validFutureWarEndTimes.length > 0) {
    const latestWarEndMs = validFutureWarEndTimes.reduce<number>((latest, current) => {
      return current.getTime() > latest ? current.getTime() : latest;
    }, validFutureWarEndTimes[0]!.getTime());
    return new Date(latestWarEndMs);
  }
  return buildFallbackChecklistExpiresAt({
    nowMs,
    fallbackExpiresAt: params.fallbackExpiresAt ?? null,
  });
}

function buildBasesScopeKey(params: {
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
    "fwa_match_bases",
    `guild=${guildId}`,
    `clan=${clanTag || "all"}`,
    `rows=${rowTokens.join("|") || "none"}`,
  ].join("|");
}

function normalizeMatchType(
  value: string | null | undefined,
): "FWA" | "BL" | "MM" | "SKIP" | "UNKNOWN" {
  const normalized = String(value ?? "")
    .trim()
    .toUpperCase();
  if (
    normalized === "FWA" ||
    normalized === "BL" ||
    normalized === "MM" ||
    normalized === "SKIP"
  ) {
    return normalized;
  }
  return "UNKNOWN";
}

function normalizeOutcome(
  value: string | null | undefined,
): "WIN" | "LOSE" | "UNKNOWN" | null {
  const normalized = String(value ?? "")
    .trim()
    .toUpperCase();
  if (normalized === "WIN" || normalized === "LOSE" || normalized === "UNKNOWN") {
    return normalized;
  }
  return null;
}

function normalizeWarState(
  value: string | null | undefined,
): "preparation" | "inWar" | "notInWar" | "unknown" {
  const normalized = String(value ?? "")
    .trim()
    .toLowerCase();
  if (normalized === "preparation" || normalized === "prep") {
    return "preparation";
  }
  if (normalized === "inwar" || normalized === "in_war") {
    return "inWar";
  }
  if (normalized === "notinwar" || normalized === "not_in_war" || normalized === "not in war") {
    return "notInWar";
  }
  return "unknown";
}

function resolveChecklistLiveWarIdentity(liveWar: {
  state?: string | null;
  warId?: number | string | null;
  startTime?: string | null;
  opponent?: { tag?: string | null } | null;
} | null): ChecklistLiveWarIdentity | null {
  if (!liveWar) return null;
  const startMs = parseCocApiTime(liveWar.startTime ?? null);
  return {
    state: normalizeWarState(liveWar.state ?? null),
    warId: liveWar.warId ?? null,
    startTime: startMs === null ? null : new Date(startMs),
    opponentTag: normalizeChecklistClanTag(liveWar.opponent?.tag ?? "") || null,
  };
}

function normalizeChecklistWarId(value: number | string | null | undefined): number | null {
  if (value === null || value === undefined || String(value).trim() === "") return null;
  const numeric = Number(value);
  return Number.isFinite(numeric) ? Math.trunc(numeric) : null;
}

/** Purpose: accept a persisted inferred FWA outcome only when current-war points corroborate it exactly. */
function resolveCorroboratedCurrentWarProjection(input: {
  clanTag?: string | null;
  currentWar: {
    warId?: number | string | null;
    startTime?: Date | null;
    opponentTag?: string | null;
    outcome?: string | null;
    fwaPoints?: number | null;
    opponentFwaPoints?: number | null;
  } | null;
  liveWar: {
    warId?: number | string | null;
    startTime?: Date | null;
    opponentTag?: string | null;
    state?: "preparation" | "inWar" | null;
  } | null;
}): { outcome: "WIN" | "LOSE" | null; reason: string } {
  const currentOutcome = normalizeOutcome(input.currentWar?.outcome ?? null);
  if (currentOutcome !== "WIN" && currentOutcome !== "LOSE") {
    return { outcome: null, reason: "current_outcome_not_win_lose" };
  }
  if (!input.currentWar || !input.liveWar || !input.clanTag) {
    return { outcome: null, reason: "live_identity_missing" };
  }
  if (input.liveWar.state !== "preparation" && input.liveWar.state !== "inWar") {
    return { outcome: null, reason: "live_identity_invalid" };
  }
  const currentStartMs =
    input.currentWar.startTime instanceof Date &&
    Number.isFinite(input.currentWar.startTime.getTime())
      ? input.currentWar.startTime.getTime()
      : null;
  const liveStartMs =
    input.liveWar.startTime instanceof Date &&
    Number.isFinite(input.liveWar.startTime.getTime())
      ? input.liveWar.startTime.getTime()
      : null;
  if (currentStartMs === null || liveStartMs === null) {
    return { outcome: null, reason: "live_identity_missing" };
  }
  if (currentStartMs !== liveStartMs) {
    return { outcome: null, reason: "identity_conflict" };
  }
  const identity = compareActiveWarIdentities({
    persisted: {
      warId: input.currentWar.warId ?? null,
      warStartTime: input.currentWar.startTime ?? null,
      opponentTag: input.currentWar.opponentTag ?? null,
    },
    active: {
      warId: input.liveWar.warId ?? null,
      warStartTime: input.liveWar.startTime ?? null,
      opponentTag: input.liveWar.opponentTag ?? null,
    },
  });
  if (!identity.sameWar) {
    return { outcome: null, reason: "identity_conflict" };
  }
  const projectedOutcome = deriveFwaProjectedOutcomeFromPreparedSync({
    clanTag: input.clanTag,
    opponentTag: input.liveWar.opponentTag ?? input.currentWar.opponentTag ?? "",
    clanPoints: input.currentWar.fwaPoints ?? null,
    opponentPoints: input.currentWar.opponentFwaPoints ?? null,
    syncNum: null,
  });
  if (projectedOutcome === null) {
    const clanPoints = input.currentWar.fwaPoints;
    const opponentPoints = input.currentWar.opponentFwaPoints;
    if (
      Number.isFinite(clanPoints) &&
      Number.isFinite(opponentPoints) &&
      clanPoints === opponentPoints
    ) {
      return { outcome: null, reason: "equal_points_without_sync_number" };
    }
    return { outcome: null, reason: "points_unavailable" };
  }
  if (projectedOutcome !== currentOutcome) {
    return { outcome: null, reason: "outcome_points_conflict" };
  }
  return { outcome: projectedOutcome, reason: "corroborated" };
}

async function resolveChecklistEffectiveMatchState(input: {
  guildId?: string | null;
  pointsEstimateResolver?: Pick<PointsEstimateResolverService, "resolveMatchup">;
  activeWarSyncResolution?: ChecklistActiveWarSyncResolver;
  clanTag?: string | null;
  currentWar: {
    state?: string | null;
    warId?: number | string | null;
    prepStartTime?: Date | null;
    startTime?: Date | null;
    opponentTag?: string | null;
    matchType?: string | null;
    inferredMatchType?: boolean | null;
    outcome?: string | null;
    fwaPoints?: number | null;
    opponentFwaPoints?: number | null;
  } | null;
  activeWar: {
    warId?: number | string | null;
    prepStartTime?: Date | null;
    startTime?: Date | null;
    opponentTag?: string | null;
    state?: "preparation" | "inWar" | null;
    matchType?: string | null;
    inferredMatchType?: boolean | null;
  } | null;
  projectionIdentityWar?: {
    warId?: number | string | null;
    startTime?: Date | null;
    opponentTag?: string | null;
  } | null;
  projectionWar?: {
    warId?: number | string | null;
    startTime?: Date | null;
    opponentTag?: string | null;
    state?: "preparation" | "inWar" | null;
  } | null;
  storedSyncRow?: ChecklistPersistedSyncRow | null;
}): Promise<ChecklistEffectiveMatchState> {
  const currentMatchType = normalizeMatchType(input.currentWar?.matchType ?? null);
  const currentWarState = normalizeWarState(input.currentWar?.state ?? null);
  const hasSafeActiveWarIdentity = Boolean(
    input.activeWar &&
      normalizeChecklistClanTag(input.activeWar.opponentTag ?? "") &&
      ((input.activeWar.warId !== null &&
        input.activeWar.warId !== undefined &&
        Number.isFinite(Number(input.activeWar.warId))) ||
        (input.activeWar.startTime instanceof Date &&
          Number.isFinite(input.activeWar.startTime.getTime()))),
  );
  const activeWar = hasSafeActiveWarIdentity ? input.activeWar : null;
  const effectiveWarState: "preparation" | "inWar" | "notInWar" =
    currentWarState === "notInWar"
      ? (input.activeWar?.state ?? "notInWar")
      : currentWarState === "inWar"
        ? "inWar"
        : "preparation";
  const resolution = resolveMatchTypeWithPreparedStoredSync({
    opponentTag: activeWar?.opponentTag ?? input.currentWar?.opponentTag ?? "",
    warState: effectiveWarState,
    currentWarId: input.currentWar?.warId ?? null,
    currentWarStartTime: input.currentWar?.startTime ?? null,
    currentWarOpponentTag: input.currentWar?.opponentTag ?? null,
    activeWarId: activeWar?.warId ?? null,
    activeWarStartTime: activeWar?.startTime ?? null,
    activeOpponentTag: activeWar?.opponentTag ?? null,
    existingMatchType: currentMatchType === "UNKNOWN" ? null : currentMatchType,
    existingInferredMatchType: input.currentWar?.inferredMatchType ?? null,
    storedSyncRow: input.storedSyncRow ?? null,
  });
  const effectiveResolution =
    resolution.confirmedCurrent ??
    resolution.storedSync ??
    resolution.unconfirmedCurrent;
  const matchType =
    effectiveResolution?.matchType ??
    (input.currentWar?.inferredMatchType === true && !hasSafeActiveWarIdentity
      ? "UNKNOWN"
      : currentMatchType);
  const mailConfirmedMatchType =
    input.storedSyncRow?.confirmedByClanMail === true &&
    (input.storedSyncRow.lastKnownMatchType === "FWA" ||
      input.storedSyncRow.lastKnownMatchType === "BL" ||
      input.storedSyncRow.lastKnownMatchType === "MM");
  const currentOutcomeIsWinLose =
    String(input.currentWar?.outcome ?? "").trim().toUpperCase() === "WIN" ||
    String(input.currentWar?.outcome ?? "").trim().toUpperCase() === "LOSE";
  const currentOutcomeConfirmed =
    effectiveResolution?.confirmed === true && currentOutcomeIsWinLose;
  const currentWarProjection =
    normalizeMatchType(input.currentWar?.matchType ?? null) === "FWA" &&
    !currentOutcomeConfirmed
      ? resolveCorroboratedCurrentWarProjection({
          clanTag: input.clanTag,
          currentWar: input.currentWar,
          liveWar: input.projectionWar ?? null,
        })
      : { outcome: null, reason: "confirmed_current_outcome" };
  if (
    matchType === "FWA" &&
    effectiveResolution?.confirmed !== true &&
    currentWarProjection.reason !== "corroborated"
  ) {
    console.debug(
      `[fwa_checklist_outcome_projection] clanTag=${normalizeChecklistClanTag(input.clanTag ?? "") || "unknown"} reason=${currentWarProjection.reason}`,
    );
  }
  const projectionActiveWar =
    activeWar &&
    input.projectionWar &&
    input.projectionIdentityWar &&
    compareActiveWarIdentities({
      persisted: {
        warId: input.projectionIdentityWar.warId ?? null,
        warStartTime: input.projectionIdentityWar.startTime ?? null,
        opponentTag: input.projectionIdentityWar.opponentTag ?? null,
      },
      active: {
        warId: input.projectionWar.warId ?? null,
        warStartTime: input.projectionWar.startTime ?? null,
        opponentTag: input.projectionWar.opponentTag ?? null,
      },
    }).sameWar
      ? {
          ...activeWar,
          warId: input.projectionWar.warId ?? null,
          startTime: input.projectionWar.startTime ?? null,
          opponentTag: input.projectionWar.opponentTag ?? null,
          state: input.projectionWar.state ?? activeWar.state ?? "preparation",
        }
      : null;
  const activeSyncNumber =
    matchType === "FWA" && !currentOutcomeConfirmed && projectionActiveWar
      ? await resolveChecklistActiveSyncNumber({
          guildId: input.guildId ?? "",
          activeWar: {
            ...projectionActiveWar,
            matchType,
            inferredMatchType:
              input.currentWar?.inferredMatchType ?? effectiveResolution?.inferred ?? null,
          },
          storedSyncRow: input.storedSyncRow ?? null,
          resolver: input.activeWarSyncResolution ?? activeWarSyncResolution,
        })
      : null;
  const safeProjection =
    matchType === "FWA" &&
    !currentOutcomeConfirmed &&
    projectionActiveWar?.startTime instanceof Date &&
    Number.isFinite(projectionActiveWar.startTime.getTime()) &&
    normalizeChecklistClanTag(projectionActiveWar.opponentTag ?? "") &&
    activeSyncNumber !== null &&
    Number.isFinite(Number(activeSyncNumber))
      ? await resolveSafeFwaPointsProjection({
          resolver: input.pointsEstimateResolver ?? pointsEstimateResolver,
          guildId: input.guildId ?? "",
          clanTag: input.clanTag ?? "",
          opponentTag: projectionActiveWar.opponentTag ?? "",
          activeWar: {
            trackedClanTag: input.clanTag ?? "",
            warId: projectionActiveWar.warId ?? null,
            warStartTime: projectionActiveWar.startTime,
            prepStartTime: null,
            opponentTag: projectionActiveWar.opponentTag ?? "",
            syncNumber: activeSyncNumber,
            matchType: "FWA",
            inferredMatchType: input.currentWar?.inferredMatchType ?? null,
            warState: projectionActiveWar.state ?? "preparation",
          },
        }).catch(() => null)
      : null;
  const safeProjectedOutcome = safeProjection
    ? deriveFwaProjectedOutcomeFromPreparedSync({
        clanTag: input.clanTag ?? "",
        opponentTag: projectionActiveWar?.opponentTag ?? activeWar?.opponentTag ?? "",
        clanPoints: safeProjection.clanBalance,
        opponentPoints: safeProjection.opponentBalance,
        syncNum: safeProjection.syncNumber,
      })
    : null;
  const outcomeInferred =
    !currentOutcomeConfirmed && safeProjectedOutcome !== null;
  return {
    matchType,
    outcome: resolveFwaOutcomeFromPreparedEvidence({
      matchType,
      currentOutcome: input.currentWar?.outcome ?? null,
      currentOutcomeConfirmed,
      projectedOutcome: safeProjectedOutcome ?? currentWarProjection.outcome,
      projectedOutcomeIsSafeCurrentSync: safeProjectedOutcome !== null,
      clanTag: input.clanTag ?? null,
      opponentTag: activeWar?.opponentTag ?? input.currentWar?.opponentTag ?? null,
      storedSyncRow: input.storedSyncRow ?? null,
    }),
    inferred:
      !mailConfirmedMatchType &&
      effectiveResolution?.inferred === true &&
      (input.currentWar?.inferredMatchType === true ||
        effectiveResolution.source === "stored_sync"),
    outcomeInferred,
  };
}

/** Purpose: resolve the authoritative active sync for one exact checklist war without allocating or writing. */
async function resolveChecklistActiveSyncNumber(input: {
  guildId: string;
  activeWar: {
    warId?: number | string | null;
    prepStartTime?: Date | null;
    startTime?: Date | null;
    opponentTag?: string | null;
    state?: "preparation" | "inWar" | null;
    matchType?: string | null;
    inferredMatchType?: boolean | null;
  };
  storedSyncRow?: ChecklistPersistedSyncRow | null;
  resolver: ChecklistActiveWarSyncResolver;
}): Promise<number | null> {
  const startTime = input.activeWar.startTime;
  const opponentTag = normalizeChecklistClanTag(input.activeWar.opponentTag ?? "");
  const preparationStartTime = input.activeWar.prepStartTime;
  if (
    !String(input.guildId ?? "").trim() ||
    !(startTime instanceof Date) ||
    !Number.isFinite(startTime.getTime()) ||
    !(preparationStartTime instanceof Date) ||
    !Number.isFinite(preparationStartTime.getTime()) ||
    !opponentTag
  ) {
    return null;
  }
  const identity = buildActiveWarSyncIdentity({
    warState: input.activeWar.state ?? "preparation",
    warId: input.activeWar.warId ?? null,
    warStartTime: startTime,
    opponentTag,
  });
  if (!identity.positivelyResolved) return null;
  try {
    const resolution = await input.resolver.resolveActiveWarSyncFromCanonicalCycle({
      guildId: input.guildId,
      identity,
      preparationStartTime,
      matchType: input.activeWar.matchType ?? null,
      inferredMatchType: input.activeWar.inferredMatchType ?? null,
      persistCanonical: false,
      shareDerivedCandidate: false,
      sameWarPersistedSyncNumber: normalizeChecklistSyncNumber(
        input.storedSyncRow?.syncNum ?? null,
      ),
    });
    if (resolution.status !== "exact" && resolution.status !== "derived") return null;
    return normalizeChecklistSyncNumber(resolution.syncNumber);
  } catch (error) {
    console.debug(
      `[fwa_checklist] active_sync_read_failed guildId=${input.guildId} clanTag=${opponentTag} error=${formatError(error)}`,
    );
    return null;
  }
}

function normalizeChecklistSyncNumber(value: unknown): number | null {
  const number = Number(value);
  return Number.isInteger(number) && number > 0 ? number : null;
}

function resolveChecklistPersistedSyncRow(input: {
  rows: ChecklistPersistedSyncRow[];
  clanTag: string;
  warId?: number | string | null;
  warStartTime?: Date | null;
  opponentTag?: string | null;
}): ChecklistPersistedSyncRow | null {
  const expectedClanTag = normalizeChecklistClanTag(input.clanTag);
  const expectedOpponentTag = normalizeChecklistClanTag(input.opponentTag ?? "");
  const expectedWarId =
    input.warId !== null && input.warId !== undefined && String(input.warId).trim()
      ? String(input.warId)
      : null;
  return (
    input.rows.find((row) => {
      if (row.needsValidation || normalizeChecklistClanTag(row.clanTag) !== expectedClanTag) {
        return false;
      }
      if (expectedOpponentTag && normalizeChecklistClanTag(row.opponentTag) !== expectedOpponentTag) {
        return false;
      }
      if (input.warStartTime instanceof Date) {
        if (!(row.warStartTime instanceof Date) || row.warStartTime.getTime() !== input.warStartTime.getTime()) {
          return false;
        }
      } else if (expectedWarId === null || String(row.warId ?? "") !== expectedWarId) {
        return false;
      }
      if (expectedWarId !== null && row.warId !== null && String(row.warId) !== expectedWarId) {
        return false;
      }
      return true;
    }) ?? null
  );
}

async function loadChecklistPersistedSyncRows(input: {
  guildId: string;
  currentWars: Array<{
    clanTag: string;
    state?: string | null;
    warId?: number | null;
    startTime?: Date | null;
    opponentTag?: string | null;
  }>;
}): Promise<ChecklistPersistedSyncRow[]> {
  const activeWars = input.currentWars.filter((war) => {
    const state = normalizeWarState(war.state ?? null);
    return (
      (state === "preparation" || state === "inWar" || state === "notInWar") &&
      Boolean(normalizeChecklistClanTag(war.opponentTag ?? "")) &&
      ((war.startTime instanceof Date && Number.isFinite(war.startTime.getTime())) ||
        (war.warId !== null && war.warId !== undefined && Number.isFinite(Number(war.warId))))
    );
  });
  if (activeWars.length === 0) return [];
  const starts = [
    ...new Set(
      activeWars
        .map((war) => war.startTime instanceof Date ? war.startTime.toISOString() : null)
        .filter((value): value is string => Boolean(value)),
    ),
  ].map((value) => new Date(value));
  const warIds = [
    ...new Set(
      activeWars
        .map((war) => war.warId !== null && war.warId !== undefined ? String(war.warId) : null)
        .filter((value): value is string => Boolean(value)),
    ),
  ];
  const identityFilters = [
    starts.length > 0 ? { warStartTime: { in: starts } } : null,
    warIds.length > 0 ? { warId: { in: warIds } } : null,
  ].filter((value): value is NonNullable<typeof value> => value !== null);
  if (identityFilters.length === 0) return [];
  const rows = await prisma.clanPointsSync.findMany({
    where: {
      guildId: input.guildId,
      needsValidation: false,
      clanTag: { in: [...new Set(activeWars.map((war) => `#${normalizeChecklistClanTag(war.clanTag)}`))] },
      OR: identityFilters,
    },
    select: {
      clanTag: true,
      warId: true,
      warStartTime: true,
      opponentTag: true,
      isFwa: true,
      lastKnownMatchType: true,
      confirmedByClanMail: true,
      syncNum: true,
      clanPoints: true,
      opponentPoints: true,
      outcome: true,
      lastKnownOutcome: true,
      needsValidation: true,
    },
  });
  return Array.isArray(rows) ? rows : [];
}

type MailChecklistWarRenderState = {
  fresh: boolean;
  opponentName: string;
  opponentTag: string | null;
  matchType: "FWA" | "BL" | "MM" | "SKIP" | "UNKNOWN";
  outcome: "WIN" | "LOSE" | "UNKNOWN" | null;
  warId: number | null;
  warStartTime: Date | null;
  timingCandidates: ChecklistExpiryCandidate[];
  liveRevisionFields: {
    warId: number | null;
    opponentTag: string | null;
  } | null;
};

type MailChecklistIdentityResolution =
  | { fresh: true }
  | {
      fresh: false;
      reason:
        | "missing_identity"
        | "current_not_in_war"
        | "live_not_in_war"
        | "current_state_unknown"
        | "live_state_unknown"
        | "start_mismatch"
        | "opponent_mismatch";
    };

function resolveMailChecklistWarIdentity(input: {
  currentWar: {
    state?: string | null;
    startTime?: Date | null;
    warId?: number | string | null;
    opponentTag?: string | null;
  } | null;
  liveWar: {
    state?: string | null;
    startTime?: string | null;
    warId?: number | string | null;
    opponent?: {
      tag?: string | null;
    } | null;
  } | null;
  allowStaleCurrentNotInWar?: boolean;
}): MailChecklistIdentityResolution {
  const currentWar = input.currentWar;
  const liveWar = input.liveWar;
  if (!currentWar || !liveWar) {
    return { fresh: false, reason: "missing_identity" };
  }

  const currentState = normalizeWarState(currentWar.state ?? null);
  if (currentState === "notInWar" && !input.allowStaleCurrentNotInWar) {
    return { fresh: false, reason: "current_not_in_war" };
  }
  if (currentState === "unknown") {
    return {
      fresh: false,
      reason: String(currentWar.state ?? "").trim() ? "current_state_unknown" : "missing_identity",
    };
  }
  if (
    currentState !== "preparation" &&
    currentState !== "inWar" &&
    !(currentState === "notInWar" && input.allowStaleCurrentNotInWar)
  ) {
    return { fresh: false, reason: "current_state_unknown" };
  }

  const liveWarState = normalizeWarState(liveWar.state ?? null);
  if (liveWarState === "notInWar") {
    return { fresh: false, reason: "live_not_in_war" };
  }
  if (liveWarState === "unknown") {
    return {
      fresh: false,
      reason: String(liveWar.state ?? "").trim() ? "live_state_unknown" : "missing_identity",
    };
  }
  if (liveWarState !== "preparation" && liveWarState !== "inWar") {
    return { fresh: false, reason: "live_state_unknown" };
  }

  const liveWarStartMs = parseCocApiTime(liveWar.startTime ?? null);
  const currentWarStartMs =
    currentWar.startTime instanceof Date && Number.isFinite(currentWar.startTime.getTime())
      ? currentWar.startTime.getTime()
      : null;
  const currentWarId = currentWar.warId === null || currentWar.warId === undefined
    ? null
    : String(currentWar.warId).trim();
  const liveWarId = liveWar.warId === null || liveWar.warId === undefined
    ? null
    : String(liveWar.warId).trim();
  if (liveWarStartMs !== null && currentWarStartMs !== null && currentWarStartMs !== liveWarStartMs) {
    return { fresh: false, reason: "start_mismatch" };
  }
  if (currentWarId && liveWarId && currentWarId !== liveWarId) {
    return { fresh: false, reason: "start_mismatch" };
  }
  if (
    !(
      liveWarStartMs !== null && currentWarStartMs !== null && currentWarStartMs === liveWarStartMs
    ) &&
    !(currentWarId && liveWarId && currentWarId === liveWarId)
  ) {
    return { fresh: false, reason: "missing_identity" };
  }

  const currentOpponentTag = normalizeChecklistClanTag(currentWar.opponentTag ?? "");
  const liveOpponentTag = normalizeChecklistClanTag(liveWar.opponent?.tag ?? "");
  if (!currentOpponentTag || !liveOpponentTag) {
    return { fresh: false, reason: "missing_identity" };
  }
  if (currentOpponentTag !== liveOpponentTag) {
    return { fresh: false, reason: "opponent_mismatch" };
  }

  return { fresh: true };
}

function resolveMailChecklistWarRenderState(input: {
  currentWar: {
    state?: string | null;
    prepStartTime?: Date | null;
    startTime?: Date | null;
    endTime?: Date | null;
    warId?: number | string | null;
    opponentTag?: string | null;
    matchType?: string | null;
    outcome?: string | null;
  } | null;
  liveWar: {
    state?: string | null;
    startTime?: string | null;
    warId?: number | string | null;
    opponent?: {
      tag?: string | null;
      name?: string | null;
    } | null;
  } | null;
  guildId: string;
  clanTag: string;
  allowStaleCurrentNotInWar?: boolean;
}): MailChecklistWarRenderState {
  const identity = resolveMailChecklistWarIdentity({
    currentWar: input.currentWar,
    liveWar: input.liveWar,
    allowStaleCurrentNotInWar: input.allowStaleCurrentNotInWar,
  });
  if (!identity.fresh) {
    console.debug(
      `[fwa_checklist_mail_identity_suppressed] guildId=${input.guildId} clanTag=${input.clanTag} reason=${identity.reason} currentState=${input.currentWar?.state ?? "missing"} liveState=${input.liveWar?.state ?? "missing"}`,
    );
    return {
      fresh: false,
      opponentName: "-",
      opponentTag: "-",
      matchType: "UNKNOWN",
      outcome: null,
      warId: null,
      warStartTime: null,
      timingCandidates: [],
      liveRevisionFields: null,
    };
  }

  const liveWarOpponentTag = normalizeChecklistClanTag(String(input.liveWar?.opponent?.tag ?? ""));
  const opponentName = sanitizeClanName(String(input.liveWar?.opponent?.name ?? "")) ?? "-";
  const warId =
    normalizeChecklistWarId(input.currentWar?.warId) ??
    normalizeChecklistWarId(input.liveWar?.warId);
  const warStartTime =
    input.currentWar?.startTime ??
    (parseCocApiTime(input.liveWar?.startTime ?? null) !== null
      ? new Date(parseCocApiTime(input.liveWar?.startTime ?? null) as number)
      : null);
  const matchType = normalizeMatchType(input.currentWar?.matchType ?? null);
  const outcome = normalizeOutcome(input.currentWar?.outcome ?? null);
  return {
    fresh: true,
    opponentName,
    opponentTag: liveWarOpponentTag || null,
    matchType,
    outcome: matchType === "FWA" ? outcome ?? "UNKNOWN" : outcome,
    warId,
    warStartTime,
    timingCandidates: buildChecklistWarTimingCandidates({
      prepStartTime: input.currentWar?.prepStartTime ?? null,
      startTime: input.currentWar?.startTime ?? null,
      endTime: input.currentWar?.endTime ?? null,
    }),
    liveRevisionFields: {
      warId,
      opponentTag: liveWarOpponentTag || null,
    },
  };
}

function logMailBaselineDecision(input: {
  guildId: string;
  clanTag: string;
  syncIdentity: string | null;
  reason:
    | "lookup_unavailable"
    | "previous_identity_matched"
    | "previous_identity_mismatch"
    | "previous_row_missing"
    | "verified_war_transition";
  decision?: string;
}): void {
  console.debug(
    `[fwa_checklist_mail_baseline] guild=${input.guildId} clan=${input.clanTag} view=mail sync_identity=${input.syncIdentity ?? "missing"} reason=${input.reason}${input.decision ? ` decision=${input.decision}` : ""}`,
  );
}

function getCurrentWarCached(
  cocService: CoCService,
  clanTag: string,
  cache?: Map<string, Promise<CurrentWarLookupResult> | CurrentWarLookupResult | any>,
): Promise<CurrentWarLookupResult> {
  const normalizedTag = normalizeChecklistClanTag(clanTag);
  if (typeof cocService?.getCurrentWar !== "function") {
    return Promise.resolve({ status: "unavailable", war: null });
  }
  const cached = cache?.get(normalizedTag);
  if (cache?.has(normalizedTag)) {
    return Promise.resolve(cached)
      .then(normalizeCurrentWarLookupResult)
      .catch(() => ({ status: "unavailable", war: null }));
  }
  const pending = Promise.resolve()
    .then(() => cocService.getCurrentWar(normalizedTag))
    .then(normalizeCurrentWarLookupResult)
    .catch((err) => {
      console.error(
        `[fwa match checklist state] getCurrentWar failed clan=${normalizedTag} error=${formatError(err)}`,
      );
      return { status: "unavailable" as const, war: null };
    });
  cache?.set(normalizedTag, pending);
  return pending;
}

function buildChecklistContextKeyByTag(
  views: Record<string, FwaMatchChecklistSingleView>,
): Map<string, string | null> {
  const contextKeyByTag = new Map<string, string | null>();
  for (const [tag, view] of Object.entries(views)) {
    contextKeyByTag.set(
      normalizeChecklistClanTag(tag),
      buildFwaMatchChecklistRowContextKey({
        clanTag: tag,
        warId: view.liveRevisionFields?.warId ?? null,
        opponentTag: view.liveRevisionFields?.opponentTag ?? null,
      }),
    );
  }
  return contextKeyByTag;
}

async function buildFwaMatchBasesRenderStateForGuild(params: {
  cocService: CoCService;
  guildId: string;
  client: Client;
  warLookupCache?: Map<string, Promise<any> | any>;
  syncMessageId?: string | null;
  fallbackExpiresAt?: Date | null;
  nowMs?: number;
  pointsEstimateResolver?: Pick<PointsEstimateResolverService, "resolveMatchup">;
  activeWarSyncResolution?: ChecklistActiveWarSyncResolver;
}): Promise<FwaMatchChecklistRenderState> {
  const now = new Date(params.nowMs ?? Date.now());
  const overrideSyncIdentity = normalizeTrackedMessageId(params.syncMessageId ?? null);
  const latestActiveSyncPost = overrideSyncIdentity
    ? null
    : await trackedMessageService
        .resolveLatestActiveSyncPost(params.guildId)
        .catch(() => null);
  let currentSyncIdentity =
    overrideSyncIdentity ?? resolveTrackedMessageSyncIdentity(latestActiveSyncPost);
  const syncNumber = await resolveFwaChecklistSyncNumberByMessageId(
    params.guildId,
    currentSyncIdentity,
  );
  let currentSyncIdentitySource: FwaChecklistSyncIdentitySource =
    overrideSyncIdentity
      ? "override"
      : currentSyncIdentity
        ? "active_sync_post"
        : "none";
  const trackedClans = await prisma.trackedClan.findMany({
    orderBy: { createdAt: "asc" },
    select: { tag: true, clanBadge: true, name: true, shortName: true },
  });
  if (trackedClans.length === 0) {
    return {
      viewType: "Bases",
      rows: [],
      scopeKey: buildBasesScopeKey({
        guildId: params.guildId,
        clanTag: null,
        rows: [],
      }),
      checkedClanTags: [],
      referenceId: currentSyncIdentity,
      syncNumber,
      expiresAt: buildFallbackChecklistExpiresAt({
        nowMs: params.nowMs ?? Date.now(),
        fallbackExpiresAt: params.fallbackExpiresAt ?? null,
      }),
      emptyMessage: "No tracked clans configured. Use `/clan configure` first.",
      expectedTrackedClanTags: [],
    };
  }

  const currentWars = await prisma.currentWar.findMany({
    where: { guildId: params.guildId },
    select: {
      clanTag: true,
      warId: true,
      prepStartTime: true,
      startTime: true,
      endTime: true,
      opponentTag: true,
      opponentName: true,
      clanName: true,
      matchType: true,
      inferredMatchType: true,
      outcome: true,
      fwaPoints: true,
      opponentFwaPoints: true,
      state: true,
    },
  });
  const currentWarByTag = new Map(
    currentWars.map((row) => [normalizeChecklistClanTag(row.clanTag), row]),
  );
  const liveWarByTag = new Map<string, any | null>();
  const reconciliationByTag = new Map<string, Awaited<ReturnType<typeof reconcileActiveWarIdentity>> | null>();
  for (const clan of trackedClans) {
    const clanTag = normalizeChecklistClanTag(clan.tag);
    const currentWar = currentWarByTag.get(clanTag) ?? null;
    const liveWarLookup = await getCurrentWarCached(
      params.cocService,
      clanTag,
      params.warLookupCache,
    );
    const liveWar = liveWarLookup.war;
    const liveWarIdentity = resolveChecklistLiveWarIdentity(liveWar);
    const liveWarIsActive =
      liveWarIdentity?.state === "preparation" || liveWarIdentity?.state === "inWar";
    const reconciliationLiveWar = liveWar
      ? { ...liveWar, clan: { name: liveWar.clan?.name ?? clan.name } }
      : liveWar;
    const reconciliation =
      params.guildId && liveWarIsActive
        ? await reconcileActiveWarIdentity({
            guildId: params.guildId,
            clanTag,
            liveWar: reconciliationLiveWar,
            currentWar,
          }).catch((err) => {
            console.error(
              `[fwa_checklist] current_war_identity_reconcile_failed guildId=${params.guildId} clanTag=${clanTag} error=${formatError(err)}`,
            );
            return null;
          })
        : null;
    liveWarByTag.set(clanTag, liveWar);
    reconciliationByTag.set(clanTag, reconciliation);
    if (reconciliation?.currentWar) {
      currentWarByTag.set(clanTag, reconciliation.currentWar as Exclude<typeof currentWar, null>);
    }
    console.debug(
      `[fwa_checklist_identity] view=Bases guildId=${params.guildId} clanTag=${clanTag} persistedState=${currentWar?.state ?? "missing"} persistedWarId=${currentWar?.warId ?? "missing"} persistedOpponent=${currentWar?.opponentTag ?? "missing"} liveState=${liveWar?.state ?? "missing"} liveWarId=${liveWar?.warId ?? "missing"} liveOpponent=${liveWar?.opponent?.tag ?? "missing"} sameWar=${reconciliation?.identity?.sameWar ?? "unavailable"} reconciled=${reconciliation?.persisted ? "persisted" : reconciliation?.identity ? "effective" : "unavailable"}`,
    );
  }
  const persistedSyncRows = await loadChecklistPersistedSyncRows({
    guildId: params.guildId,
    currentWars: Array.from(currentWarByTag.values()),
  }).catch((err) => {
    console.error(
      `[fwa_checklist] persisted_sync_read_failed guildId=${params.guildId} view=Bases error=${formatError(err)}`,
    );
    return [] as ChecklistPersistedSyncRow[];
  });
  const rows: FwaMatchChecklistTrackedRow[] = [];
  const checklistExpiresAtCandidates: ChecklistExpiryCandidate[] = [];
  const preparationEndCandidates: FwaPreparationEndCandidate[] = [];

  for (const clan of trackedClans) {
    const clanTag = normalizeChecklistClanTag(clan.tag);
    const currentWar = currentWarByTag.get(clanTag) ?? null;
    const activeCurrentWar = currentWar;
    const liveWar = liveWarByTag.get(clanTag) ?? null;
    const liveWarIdentity = resolveChecklistLiveWarIdentity(liveWar);
    const liveProjectionWar: {
      warId: number | string | null;
      startTime: Date | null;
      opponentTag: string | null;
      state: "preparation" | "inWar";
    } | null =
      liveWarIdentity?.state === "preparation" || liveWarIdentity?.state === "inWar"
        ? {
            warId: liveWarIdentity.warId,
            startTime: liveWarIdentity.startTime,
            opponentTag: liveWarIdentity.opponentTag,
            state: liveWarIdentity.state === "inWar" ? "inWar" : "preparation",
          }
        : null;
    const effectiveCurrentWarState = normalizeWarState(activeCurrentWar?.state ?? null);
    const clanLabel =
      sanitizeClanName(clan.shortName) ??
      sanitizeClanName(clan.name) ??
      `#${clanTag}`;
    const clanBadge = parseTrackedClanBadge(clan.clanBadge);
    if (effectiveCurrentWarState === "notInWar") {
      console.debug(
        `[fwa_checklist_bases_row] guildId=${params.guildId} clanTag=${clanTag} visibleReaction=false matchSource=skipped syncIdentitySource=${currentSyncIdentitySource} syncMessageId=${currentSyncIdentity ?? "missing"} baseSwapReason=skipped baseSwapSyncMessageId=missing completionReason=skipped finalStatus=skipped currentWarState=${effectiveCurrentWarState}`,
      );
      rows.push({
        clanTag,
        compactCopyLine: `${clanLabel} | \u{1F518} | Skipped this sync \u{1F634}`,
        badgeEmojiId: clanBadge.badgeEmojiId,
        badgeEmojiName: clanBadge.badgeEmojiName,
        badgeEmojiInline: clanBadge.badgeEmojiInline,
        basesStatus: "skipped",
        matchType: "UNKNOWN",
        warId: null,
        opponentTag: null,
        warStartTimeIso: null,
        contextKey: null,
        detailLines: null,
      });
      continue;
    }
    if (activeCurrentWar) {
      checklistExpiresAtCandidates.push(
        ...buildChecklistWarTimingCandidates({
          prepStartTime: activeCurrentWar.prepStartTime ?? null,
          startTime: activeCurrentWar.startTime ?? null,
          endTime: activeCurrentWar.endTime ?? null,
        }),
      );
    }
    let rowSyncIdentity = currentSyncIdentity;
    let rowSyncIdentitySource: FwaChecklistSyncIdentitySource = currentSyncIdentitySource;
    if (!rowSyncIdentity && activeCurrentWar?.startTime instanceof Date) {
      rowSyncIdentity = await trackedMessageService
        .resolveLatestRelevantSyncPostForClanWar({
          guildId: params.guildId,
          clanTag,
          battleDayStart: activeCurrentWar.startTime,
          prepStartTime: activeCurrentWar.prepStartTime ?? null,
          now,
        })
        .catch(() => null);
      rowSyncIdentitySource = rowSyncIdentity ? "expired_sync_post_fallback" : "none";
      if (!currentSyncIdentity && rowSyncIdentity) {
        currentSyncIdentity = rowSyncIdentity;
        currentSyncIdentitySource = rowSyncIdentitySource;
      }
    }
    const currentBaseSwap = activeCurrentWar
      ? await trackedMessageService
          .findLatestActiveFwaBaseSwapTrackedMessageForClan({
            guildId: params.guildId,
            clanTag,
            syncMessageId: rowSyncIdentity,
            currentWar: {
              warId: activeCurrentWar.warId ?? null,
              prepStartTime: activeCurrentWar.prepStartTime ?? null,
              startTime: activeCurrentWar.startTime ?? null,
              endTime: activeCurrentWar.endTime ?? null,
              opponentTag: activeCurrentWar.opponentTag ?? null,
            },
          })
          .catch(() => null)
      : null;
    const persistedSyncRow = resolveChecklistPersistedSyncRow({
      rows: persistedSyncRows,
      clanTag,
      warId: activeCurrentWar?.warId ?? null,
      warStartTime: activeCurrentWar?.startTime ?? null,
      opponentTag: activeCurrentWar?.opponentTag ?? null,
    });
    const effectiveMatchState = await resolveChecklistEffectiveMatchState({
      guildId: params.guildId,
      pointsEstimateResolver: params.pointsEstimateResolver,
      activeWarSyncResolution: params.activeWarSyncResolution,
      clanTag,
      currentWar: activeCurrentWar,
      projectionIdentityWar: activeCurrentWar,
      activeWar: activeCurrentWar
        ? {
            warId: activeCurrentWar.warId ?? null,
            prepStartTime: activeCurrentWar.prepStartTime ?? null,
            startTime: activeCurrentWar.startTime ?? null,
            opponentTag: activeCurrentWar.opponentTag ?? null,
            state: normalizeWarState(activeCurrentWar.state ?? null) === "inWar"
              ? "inWar"
              : "preparation",
            matchType: activeCurrentWar.matchType ?? null,
            inferredMatchType: activeCurrentWar.inferredMatchType ?? null,
          }
        : null,
      projectionWar: liveProjectionWar,
      storedSyncRow: persistedSyncRow,
    });
    const currentIdentityReconciled = reconciliationByTag.get(clanTag)?.identity?.sameWar === true;
    const warStartTimeIso = activeCurrentWar?.startTime instanceof Date &&
        Number.isFinite(activeCurrentWar.startTime.getTime())
      ? activeCurrentWar.startTime.toISOString()
      : null;
    if (
      currentSyncIdentity &&
      rowSyncIdentity === currentSyncIdentity &&
      currentIdentityReconciled &&
      (effectiveCurrentWarState === "preparation" || effectiveCurrentWarState === "inWar") &&
      liveWarIdentity &&
      (liveWarIdentity.state === "preparation" || liveWarIdentity.state === "inWar") &&
      effectiveMatchState.matchType === "FWA" &&
      activeCurrentWar?.startTime instanceof Date &&
      activeCurrentWar.warId !== null && activeCurrentWar.warId !== undefined && String(activeCurrentWar.warId).trim() !== "" &&
      typeof activeCurrentWar.opponentTag === "string" && activeCurrentWar.opponentTag.trim() !== "" &&
      warStartTimeIso
    ) {
      preparationEndCandidates.push({
        syncMessageId: currentSyncIdentity,
        clanTag,
        warId: activeCurrentWar.warId ?? null,
        opponentTag: activeCurrentWar.opponentTag ?? null,
        warStartTimeIso,
        preparationEndAtIso: warStartTimeIso,
      });
    }
    const issueSummary = currentBaseSwap
      ? buildFwaBaseSwapIssueSummary(
          currentBaseSwap.metadata,
          effectiveMatchState.matchType === "UNKNOWN" ? null : effectiveMatchState.matchType,
        )
      : {
          hasIssues: false,
          statusText: "❌ Bases not checked",
          detailLines: [],
        };
    const matchType = effectiveMatchState.matchType;
    const outcome = effectiveMatchState.outcome;
    const matchStateEmoji = resolveFwaMatchStateEmoji({
      matchType,
      outcome,
    });
    const issueLink = currentBaseSwap
      ? buildDiscordMessageLink({
          guildId: currentBaseSwap.guildId,
          channelId: currentBaseSwap.channelId,
          messageId: currentBaseSwap.messageId,
        })
      : null;
    const currentBaseSwapSyncIdentity = normalizeTrackedMessageId(
      currentBaseSwap?.metadata.syncMessageId ?? null,
    );
    const currentBaseSwapStatus = currentBaseSwap?.status ?? null;
    const currentBaseSwapCompleted =
      Boolean(currentBaseSwap) &&
      currentBaseSwapStatus === TRACKED_MESSAGE_STATUS.COMPLETED &&
      !issueSummary.hasIssues;
    const hasSafeCurrentWarIdentity = Boolean(
      activeCurrentWar &&
        (activeCurrentWar.warId !== null ||
          (activeCurrentWar.startTime instanceof Date &&
            Number.isFinite(activeCurrentWar.startTime.getTime()))),
    );
    const baseSwapSource = currentBaseSwap
      ? currentBaseSwapCompleted
        ? "base_swap_completed"
        : issueSummary.hasIssues
          ? "base_swap_active_issues"
          : "base_swap_active_resolved"
      : rowSyncIdentity
        ? "no_match"
        : "no_sync";
    const exactCompletion =
      currentBaseSwapCompleted || issueSummary.hasIssues
        ? null
        : rowSyncIdentity
          ? await trackedMessageService
              .findLatestFwaMatchChecklistBasesCompletionForClan({
                guildId: params.guildId,
                clanTag,
                warId: activeCurrentWar?.warId ?? null,
                warStartTime: activeCurrentWar?.startTime ?? null,
                opponentTag: activeCurrentWar?.opponentTag ?? null,
                syncMessageId: rowSyncIdentity,
              })
              .catch(() => null)
          : hasSafeCurrentWarIdentity
            ? await trackedMessageService
                .findLatestFwaMatchChecklistBasesCompletionForClan({
                  guildId: params.guildId,
                  clanTag,
                  warId: activeCurrentWar?.warId ?? null,
                  warStartTime: activeCurrentWar?.startTime ?? null,
                  opponentTag: activeCurrentWar?.opponentTag ?? null,
                })
                .catch(() => null)
            : null;
    const fallbackCompletion =
      currentBaseSwapCompleted ||
      exactCompletion ||
      issueSummary.hasIssues ||
      (!hasSafeCurrentWarIdentity && !rowSyncIdentity)
        ? null
        : await trackedMessageService
            .findLatestActiveFwaMatchChecklistBasesCompletionForClan({
              guildId: params.guildId,
              clanTag,
              warId: activeCurrentWar?.warId ?? null,
              warStartTime: activeCurrentWar?.startTime ?? null,
              opponentTag: activeCurrentWar?.opponentTag ?? null,
              syncMessageId: rowSyncIdentity,
            })
            .catch(() => null);
    const allGoodCompletion = currentBaseSwapCompleted ? currentBaseSwap : exactCompletion ?? fallbackCompletion;
    const completionSource = exactCompletion
      ? "exact"
      : fallbackCompletion
        ? "sync_fallback"
        : currentBaseSwapCompleted
          ? "base_swap_completed"
        : "none";
    // Precedence: base issues > (fresh confirmation, narrowed to the roster it reviewed) > derived carryover > full check.
    const rosterDecision =
      issueSummary.hasIssues || !activeCurrentWar || (currentBaseSwapCompleted && !exactCompletion && !fallbackCompletion)
        ? null
        : await resolveFwaBasesCheckDecision(
            {
              guildId: params.guildId,
              clanTag,
              warId: activeCurrentWar.warId ?? null,
              opponentTag: activeCurrentWar.opponentTag ?? null,
              prepStartTime: activeCurrentWar.prepStartTime ?? null,
              startTime: activeCurrentWar.startTime ?? null,
              matchType,
            },
            exactCompletion ?? fallbackCompletion ?? null,
          );
    const carriedForward = rosterDecision?.status === "carried_forward";
    const incomingDelta = rosterDecision?.status === "delta_required" ? rosterDecision.incoming : null;
    const rosterDigest =
      rosterDecision && "rosterDigest" in rosterDecision ? rosterDecision.rosterDigest ?? null : null;
    // A roster-bound completion without valid roster evidence is unverified, never fully covered.
    const rosterUnverified =
      Boolean((allGoodCompletion?.metadata as { reviewedRosterTags?: string[] | null } | undefined)?.reviewedRosterTags?.length) &&
      (rosterDecision?.status === "not_eligible" || rosterDecision?.status === "evidence_error");
    const effectiveAllGood = Boolean(allGoodCompletion) && !incomingDelta && !rosterUnverified;
    const visibleReaction = issueSummary.hasIssues || effectiveAllGood;
    const basesStatus = issueSummary.hasIssues
      ? "issues"
      : effectiveAllGood
        ? "all_good"
        : carriedForward
          ? "carried_forward"
          : "not_checked";
    const statusText = issueSummary.hasIssues
      ? `${issueSummary.statusText}${issueLink ? `: [base-swap post](${issueLink})` : ""}`
      : effectiveAllGood
        ? "\u2705 Bases checked and all good"
        : carriedForward
          ? FWA_BASES_CARRIED_FORWARD_LABEL
          : incomingDelta
            ? `\u274c Bases not checked \u00b7 ${formatFwaBasesIncomingSuffix(incomingDelta)}`
            : rosterUnverified
              ? "\u274c Bases not checked \u00b7 roster unverified"
              : "\u274c Bases not checked";
    console.debug(
      `[fwa_checklist_bases_row] guildId=${params.guildId} clanTag=${clanTag} visibleReaction=${visibleReaction} matchSource=${effectiveMatchState.inferred ? "inferred" : "confirmed"} matchType=${matchType} outcome=${outcome ?? "none"} persistedOutcome=${persistedSyncRow?.outcome ?? persistedSyncRow?.lastKnownOutcome ?? "none"} syncIdentitySource=${rowSyncIdentitySource} syncMessageId=${rowSyncIdentity ?? "missing"} baseSwapReason=${baseSwapSource} baseSwapSyncMessageId=${currentBaseSwapSyncIdentity ?? "missing"} completionReason=${completionSource} finalStatus=${basesStatus}`,
    );
    rows.push({
      clanTag,
      compactCopyLine: `${clanLabel} | ${matchStateEmoji} | ${statusText}${effectiveMatchState.inferred || effectiveMatchState.outcomeInferred ? " ⚠️" : ""}`,
      badgeEmojiId: clanBadge.badgeEmojiId,
      badgeEmojiName: clanBadge.badgeEmojiName,
      badgeEmojiInline: clanBadge.badgeEmojiInline,
      basesStatus,
      matchType,
      matchStateInferred: effectiveMatchState.inferred,
      ...(effectiveMatchState.outcomeInferred ? { outcomeInferred: true } : {}),
      outcome,
      warId: activeCurrentWar?.warId ?? null,
      opponentTag: activeCurrentWar?.opponentTag ?? null,
      warStartTimeIso: activeCurrentWar?.startTime ? activeCurrentWar.startTime.toISOString() : null,
      contextKey: activeCurrentWar
        ? buildFwaMatchChecklistRowContextKey({
            clanTag: clan.tag,
            warId: activeCurrentWar.warId ?? null,
            opponentTag: activeCurrentWar.opponentTag ?? null,
          })
        : null,
      detailLines: incomingDelta ? buildFwaBasesIncomingDetailLines(incomingDelta) : null,
      rosterDigest,
    });
  }

  const scopeKey = buildBasesScopeKey({
    guildId: params.guildId,
    clanTag: null,
    rows,
  });
  return {
    viewType: "Bases",
    rows,
    scopeKey,
    checkedClanTags: [],
    referenceId: currentSyncIdentity,
    syncNumber,
    expiresAt: resolveChecklistExpiresAt({
      warTimingCandidates: checklistExpiresAtCandidates,
      fallbackExpiresAt: params.fallbackExpiresAt ?? null,
      nowMs: params.nowMs ?? Date.now(),
      logPrefix: `[fwa checklist state] view=Bases guild=${params.guildId}`,
    }),
    emptyMessage: null,
    expectedTrackedClanTags: trackedClans.map((clan) => normalizeChecklistClanTag(clan.tag)),
    preparationEndCandidates,
  };
}

function normalizeBadgeByTag(
  badgeByTag: Map<string, string | null>,
): Map<string, string | null> {
  const normalized = new Map<string, string | null>();
  for (const [tag, badge] of badgeByTag.entries()) {
    normalized.set(normalizeChecklistClanTag(tag), badge ?? null);
  }
  return normalized;
}

function buildRowsFromCopyView(params: {
  orderedTags: string[];
  copyText: string;
  badgeByTag: Map<string, string | null>;
  contextKeyByTag?: Map<string, string | null>;
  rowMetadataByTag?: Map<string, {
    warId: number | string | null;
    opponentTag: string | null;
    warStartTimeIso: string | null;
    matchType: "FWA" | "BL" | "MM" | "SKIP" | "UNKNOWN";
  }>;
}): FwaMatchChecklistTrackedRow[] {
  const lines = String(params.copyText ?? "")
    .split(/\r?\n/)
    .map((line) => String(line ?? "").trim())
    .filter(Boolean);
  const normalizedBadgeByTag = normalizeBadgeByTag(params.badgeByTag);
  return params.orderedTags.flatMap((tag, index) => {
    const compactCopyLine = stripChecklistColumn(lines[index] ?? "");
    const normalizedTag = normalizeChecklistClanTag(tag);
    if (!compactCopyLine) return [];
    const badgeEmojiInline = normalizedBadgeByTag.get(normalizedTag)?.trim() ?? "";
    const rowMetadata = params.rowMetadataByTag?.get(normalizedTag);
    return [
      {
        clanTag: normalizedTag,
        compactCopyLine,
        badgeEmojiId: badgeEmojiInline
          ? extractEmojiId(badgeEmojiInline)
          : null,
        badgeEmojiName: badgeEmojiInline
          ? extractEmojiName(badgeEmojiInline)
          : null,
        badgeEmojiInline: badgeEmojiInline ?? "",
        contextKey: params.contextKeyByTag?.get(normalizedTag) ?? null,
        ...(rowMetadata ?? {}),
      },
    ];
  });
}

function extractEmojiId(emoji: string): string | null {
  const match = /^<a?:[A-Za-z0-9_]{2,32}:(\d{1,22})>$/.exec(emoji);
  return match ? match[1] ?? null : null;
}

function extractEmojiName(emoji: string): string | null {
  const match = /^<a?:([A-Za-z0-9_]{2,32}):\d{1,22}>$/.exec(emoji);
  return match ? match[1] ?? null : null;
}

function stripChecklistColumn(line: string): string {
  const normalized = String(line ?? "").trim();
  if (!normalized) return normalized;
  const firstSeparator = normalized.indexOf(" | ");
  if (firstSeparator < 0) return normalized;
  const secondSeparator = normalized.indexOf(" | ", firstSeparator + 3);
  if (secondSeparator < 0) return normalized;
  const thirdSeparator = normalized.indexOf(" | ", secondSeparator + 3);
  if (thirdSeparator < 0) return normalized;
  const checklistValue = normalized
    .slice(secondSeparator + 3, thirdSeparator)
    .trim();
  if (checklistValue !== "✅" && checklistValue !== "☐") {
    return normalized;
  }
  return `${normalized.slice(0, secondSeparator + 3)}${normalized.slice(thirdSeparator + 3)}`;
}

function preserveMailRowsAfterUnavailableLookup(params: {
  guildId: string;
  currentSyncIdentity: string | null;
  previousSyncIdentity?: string | null;
  previousRows?: FwaMatchChecklistTrackedRow[] | null;
  rows: FwaMatchChecklistTrackedRow[];
  currentWarByTag: Map<string, {
    state?: string | null;
    warId?: number | string | null;
    opponentTag?: string | null;
    startTime?: Date | null;
  }>;
  liveWarLookupByTag: Map<string, CurrentWarLookupResult>;
}): FwaMatchChecklistTrackedRow[] {
  const previousRowsByTag = new Map<string, FwaMatchChecklistTrackedRow>();
  for (const row of params.previousRows ?? []) {
    const clanTag = normalizeChecklistClanTag(row.clanTag);
    if (clanTag && !previousRowsByTag.has(clanTag)) {
      previousRowsByTag.set(clanTag, row);
    }
  }
  const currentSyncIdentity = normalizeTrackedMessageId(params.currentSyncIdentity);
  const previousSyncIdentity = normalizeTrackedMessageId(params.previousSyncIdentity ?? null);

  return params.rows.map((row) => {
    const clanTag = normalizeChecklistClanTag(row.clanTag);
    const lookup = params.liveWarLookupByTag.get(clanTag);
    if (lookup?.status !== "unavailable") {
      if (lookup?.war && normalizeWarState(lookup.war.state ?? null) === "notInWar") {
        logMailBaselineDecision({
          guildId: params.guildId,
          clanTag,
          syncIdentity: currentSyncIdentity,
          reason: "verified_war_transition",
        });
      }
      return row;
    }

    const previousRow = previousRowsByTag.get(clanTag);
    if (!previousRow) {
      logMailBaselineDecision({
        guildId: params.guildId,
        clanTag,
        syncIdentity: currentSyncIdentity,
        reason: "lookup_unavailable",
        decision: "previous_row_missing",
      });
      return row;
    }

    const currentWar = params.currentWarByTag.get(clanTag) ?? null;
    const currentState = normalizeWarState(currentWar?.state ?? null);
    const currentContextKey = currentWar
      ? buildFwaMatchChecklistRowContextKey({
          clanTag,
          warId: currentWar.warId ?? null,
          opponentTag: currentWar.opponentTag ?? null,
        })
      : null;
    const previousContextKey = String(previousRow.contextKey ?? "").trim() || null;
    const priorWarId = String(previousRow.warId ?? "").trim();
    const currentWarId = String(currentWar?.warId ?? "").trim();
    const priorOpponentTag = normalizeChecklistClanTag(previousRow.opponentTag ?? "");
    const currentOpponentTag = normalizeChecklistClanTag(currentWar?.opponentTag ?? "");
    const priorWarStartTimeIso = String(previousRow.warStartTimeIso ?? "").trim();
    const priorWarStartTimeMs = priorWarStartTimeIso ? Date.parse(priorWarStartTimeIso) : null;
    const currentWarStartTimeMs =
      currentWar?.startTime instanceof Date && !Number.isNaN(currentWar.startTime.getTime())
        ? currentWar.startTime.getTime()
        : null;
    const typedIdentityCompatible =
      (!priorWarId || (Boolean(currentWarId) && priorWarId === currentWarId)) &&
      (!priorOpponentTag || (Boolean(currentOpponentTag) && priorOpponentTag === currentOpponentTag));
    const typedStartTimeCompatible =
      !priorWarStartTimeIso ||
      (priorWarStartTimeMs !== null &&
        !Number.isNaN(priorWarStartTimeMs) &&
        currentWarStartTimeMs !== null &&
        priorWarStartTimeMs === currentWarStartTimeMs);
    const identityMatched =
      (currentState === "preparation" || currentState === "inWar") &&
      currentContextKey !== null &&
      previousContextKey !== null &&
      currentContextKey === previousContextKey &&
      currentSyncIdentity !== null &&
      previousSyncIdentity !== null &&
      currentSyncIdentity === previousSyncIdentity &&
      typedIdentityCompatible &&
      typedStartTimeCompatible;

    if (identityMatched) {
      logMailBaselineDecision({
        guildId: params.guildId,
        clanTag,
        syncIdentity: currentSyncIdentity,
        reason: "lookup_unavailable",
        decision: "previous_identity_matched",
      });
      logMailBaselineDecision({
        guildId: params.guildId,
        clanTag,
        syncIdentity: currentSyncIdentity,
        reason: "previous_identity_matched",
      });
      return { ...previousRow };
    }

    logMailBaselineDecision({
      guildId: params.guildId,
      clanTag,
      syncIdentity: currentSyncIdentity,
      reason: "lookup_unavailable",
      decision: `previous_identity_mismatch current_state=${currentState} current_context=${currentContextKey ?? "missing"} previous_context=${previousContextKey ?? "missing"} current_sync=${currentSyncIdentity ?? "missing"} previous_sync=${previousSyncIdentity ?? "missing"} typed_identity_compatible=${typedIdentityCompatible ? "true" : "false"} typed_start_time_compatible=${typedStartTimeCompatible ? "true" : "false"}`,
    });
    logMailBaselineDecision({
      guildId: params.guildId,
      clanTag,
      syncIdentity: currentSyncIdentity,
      reason: "previous_identity_mismatch",
    });
    return row;
  });
}

/** Purpose: build the checklist render state from the current live/current-war snapshot. */
export async function buildFwaMatchChecklistRenderStateForGuild(params: {
  cocService: CoCService;
  guildId: string;
  client: Client;
  warLookupCache?: Map<string, Promise<any> | any>;
  viewType?: FwaMatchChecklistViewType;
  syncMessageId?: string | null;
  fallbackExpiresAt?: Date | null;
  nowMs?: number;
  pointsEstimateResolver?: Pick<PointsEstimateResolverService, "resolveMatchup">;
  activeWarSyncResolution?: ChecklistActiveWarSyncResolver;
  previousRows?: FwaMatchChecklistTrackedRow[] | null;
  previousSyncIdentity?: string | null;
}): Promise<FwaMatchChecklistRenderState> {
  if ((params.viewType ?? "Mail") === "Bases") {
    return buildFwaMatchBasesRenderStateForGuild({
      cocService: params.cocService,
      guildId: params.guildId,
      client: params.client,
      warLookupCache: params.warLookupCache,
      syncMessageId: params.syncMessageId ?? null,
      fallbackExpiresAt: params.fallbackExpiresAt ?? null,
      nowMs: params.nowMs,
      pointsEstimateResolver: params.pointsEstimateResolver,
      activeWarSyncResolution: params.activeWarSyncResolution,
    });
  }
  const overrideSyncIdentity = normalizeTrackedMessageId(params.syncMessageId ?? null);
  const latestActiveSyncPost = overrideSyncIdentity
    ? null
    : await trackedMessageService
        .resolveLatestActiveSyncPost(params.guildId)
        .catch(() => null);
  const currentSyncIdentity =
    overrideSyncIdentity ?? resolveTrackedMessageSyncIdentity(latestActiveSyncPost);
  const syncNumber = await resolveFwaChecklistSyncNumberByMessageId(
    params.guildId,
    currentSyncIdentity,
  );
  const trackedClans = await prisma.trackedClan.findMany({
    orderBy: { createdAt: "asc" },
    select: { tag: true, clanBadge: true, name: true, shortName: true },
  });
  if (trackedClans.length === 0) {
    return {
      viewType: "Mail",
      rows: [],
      scopeKey: buildFwaMatchChecklistScopeKey({
        guildId: params.guildId,
        clanTag: null,
        rows: [],
      }),
      checkedClanTags: [],
      referenceId: currentSyncIdentity,
      syncNumber,
      expiresAt: buildFallbackChecklistExpiresAt({
        nowMs: params.nowMs ?? Date.now(),
        fallbackExpiresAt: params.fallbackExpiresAt ?? null,
      }),
      emptyMessage: "No tracked clans configured. Use `/clan configure` first.",
      expectedTrackedClanTags: [],
    };
  }

  const currentWars = await prisma.currentWar.findMany({
    where: { guildId: params.guildId },
    select: {
      clanTag: true,
      warId: true,
      prepStartTime: true,
      startTime: true,
      endTime: true,
      opponentTag: true,
      opponentName: true,
      clanName: true,
      matchType: true,
      inferredMatchType: true,
      outcome: true,
      fwaPoints: true,
      opponentFwaPoints: true,
      state: true,
    },
  });
  const currentWarByTag = new Map(
    currentWars.map((row) => [normalizeChecklistClanTag(row.clanTag), row]),
  );
  const liveWarByTag = new Map<string, any | null>();
  const liveWarLookupByTag = new Map<string, CurrentWarLookupResult>();
  const reconciliationByTag = new Map<string, Awaited<ReturnType<typeof reconcileActiveWarIdentity>> | null>();
  for (const clan of trackedClans) {
    const clanTag = normalizeChecklistClanTag(clan.tag);
    const currentWar = currentWarByTag.get(clanTag) ?? null;
    const liveWarLookup = await getCurrentWarCached(
      params.cocService,
      clanTag,
      params.warLookupCache,
    );
    const liveWar = liveWarLookup.war;
    const liveWarIdentity = resolveChecklistLiveWarIdentity(liveWar);
    const liveWarIsActive =
      liveWarIdentity?.state === "preparation" || liveWarIdentity?.state === "inWar";
    const reconciliationLiveWar = liveWar
      ? { ...liveWar, clan: { name: liveWar.clan?.name ?? clan.name } }
      : liveWar;
    const reconciliation =
      params.guildId && liveWarIsActive
        ? await reconcileActiveWarIdentity({
            guildId: params.guildId,
            clanTag,
            liveWar: reconciliationLiveWar,
            currentWar,
          }).catch((err) => {
            console.error(
              `[fwa_checklist] current_war_identity_reconcile_failed guildId=${params.guildId} clanTag=${clanTag} error=${formatError(err)}`,
            );
            return null;
          })
        : null;
    liveWarByTag.set(clanTag, liveWar);
    liveWarLookupByTag.set(clanTag, liveWarLookup);
    reconciliationByTag.set(clanTag, reconciliation);
    if (reconciliation?.currentWar) {
      currentWarByTag.set(clanTag, reconciliation.currentWar as Exclude<typeof currentWar, null>);
    }
    console.debug(
      `[fwa_checklist_identity] view=Mail guildId=${params.guildId} clanTag=${clanTag} persistedState=${currentWar?.state ?? "missing"} persistedWarId=${currentWar?.warId ?? "missing"} persistedOpponent=${currentWar?.opponentTag ?? "missing"} liveState=${liveWar?.state ?? "missing"} liveWarId=${liveWar?.warId ?? "missing"} liveOpponent=${liveWar?.opponent?.tag ?? "missing"} sameWar=${reconciliation?.identity?.sameWar ?? "unavailable"} reconciled=${reconciliation?.persisted ? "persisted" : reconciliation?.identity ? "effective" : "unavailable"}`,
    );
  }
  const persistedSyncRows = await loadChecklistPersistedSyncRows({
    guildId: params.guildId,
    currentWars: Array.from(currentWarByTag.values()),
  }).catch((err) => {
    console.error(
      `[fwa_checklist] persisted_sync_read_failed guildId=${params.guildId} view=Mail error=${formatError(err)}`,
    );
    return [] as ChecklistPersistedSyncRow[];
  });
  const warMailLifecycleService = new WarMailLifecycleService();
  const singleViews: Record<string, FwaMatchChecklistSingleView> = {};
  const copyLines: string[] = [];
  const inferredByTag = new Map<string, boolean>();
  const outcomeInferredTags = new Set<string>();
  const outcomeByTag = new Map<string, "WIN" | "LOSE" | "UNKNOWN" | null>();
  const rowMetadataByTag = new Map<string, {
    warId: number | string | null;
    opponentTag: string | null;
    warStartTimeIso: string | null;
    matchType: "FWA" | "BL" | "MM" | "SKIP" | "UNKNOWN";
  }>();
  const checklistExpiresAtCandidates: ChecklistExpiryCandidate[] = [];

  for (const clan of trackedClans) {
    const clanTag = normalizeChecklistClanTag(clan.tag);
    const currentWar = currentWarByTag.get(clanTag) ?? null;
    const liveWar = liveWarByTag.get(clanTag) ?? null;
    const liveWarIdentity = resolveChecklistLiveWarIdentity(liveWar);
    const effectiveCurrentWar = currentWar;
    const clanName = sanitizeClanName(clan.name) ?? `#${clanTag}`;
    const mailRenderState = resolveMailChecklistWarRenderState({
      currentWar: effectiveCurrentWar
        ? {
            state: effectiveCurrentWar.state ?? null,
            prepStartTime: effectiveCurrentWar.prepStartTime ?? null,
            startTime: effectiveCurrentWar.startTime ?? null,
            endTime: effectiveCurrentWar.endTime ?? null,
            warId: effectiveCurrentWar.warId ?? null,
            opponentTag: effectiveCurrentWar.opponentTag ?? null,
            matchType: effectiveCurrentWar.matchType ?? null,
            outcome: effectiveCurrentWar.outcome ?? null,
          }
        : null,
      liveWar: liveWar
        ? {
          state: liveWar.state ?? null,
          startTime: liveWar.startTime ?? null,
          warId: liveWar.warId ?? null,
          opponent: liveWar.opponent ?? null,
        }
        : null,
      guildId: params.guildId,
      clanTag,
    });
    const liveWarStartMs = parseCocApiTime(liveWar?.startTime ?? null);
    const liveWarStartTime =
      liveWarStartMs === null ? null : new Date(liveWarStartMs);
    const persistedSyncRow = mailRenderState.fresh
      ? resolveChecklistPersistedSyncRow({
          rows: persistedSyncRows,
          clanTag,
          warId: mailRenderState.warId,
          warStartTime: liveWarStartTime,
          opponentTag: mailRenderState.opponentTag,
        })
      : null;
    const effectiveMatchState = await resolveChecklistEffectiveMatchState({
      guildId: params.guildId,
      pointsEstimateResolver: params.pointsEstimateResolver,
      activeWarSyncResolution: params.activeWarSyncResolution,
      clanTag,
      currentWar: mailRenderState.fresh && effectiveCurrentWar
        ? {
            state: effectiveCurrentWar.state ?? null,
            warId: effectiveCurrentWar.warId ?? null,
            prepStartTime: effectiveCurrentWar.prepStartTime ?? null,
            startTime: effectiveCurrentWar.startTime ?? null,
            opponentTag: effectiveCurrentWar.opponentTag ?? null,
            matchType: effectiveCurrentWar.matchType ?? null,
            inferredMatchType: effectiveCurrentWar.inferredMatchType ?? null,
            outcome: effectiveCurrentWar.outcome ?? null,
            fwaPoints: effectiveCurrentWar.fwaPoints ?? null,
            opponentFwaPoints: effectiveCurrentWar.opponentFwaPoints ?? null,
          }
        : null,
      projectionIdentityWar: effectiveCurrentWar,
      activeWar: mailRenderState.fresh
        ? {
            warId: mailRenderState.warId,
            prepStartTime: effectiveCurrentWar?.prepStartTime ?? null,
            startTime: liveWarStartTime,
            opponentTag: mailRenderState.opponentTag,
            state:
              liveWarIdentity?.state === "inWar" ? "inWar" : "preparation",
            matchType: effectiveCurrentWar?.matchType ?? mailRenderState.matchType,
            inferredMatchType: effectiveCurrentWar?.inferredMatchType ?? null,
          }
        : null,
      projectionWar:
        liveWarIdentity?.state === "preparation" || liveWarIdentity?.state === "inWar"
          ? {
              warId: liveWarIdentity.warId,
              startTime: liveWarIdentity.startTime,
              opponentTag: liveWarIdentity.opponentTag,
              state: liveWarIdentity.state === "inWar" ? "inWar" : "preparation",
            }
          : null,
      storedSyncRow: persistedSyncRow,
    });
    checklistExpiresAtCandidates.push(...mailRenderState.timingCandidates);
    const mailStatus = mailRenderState.fresh
      ? await warMailLifecycleService.resolveStatusForCurrentWar({
          client: params.client,
          guildId: params.guildId,
          clanTag,
          warId: mailRenderState.warId,
          warStartTime: mailRenderState.warStartTime,
          opponentTag: mailRenderState.opponentTag,
          sentEmoji: MAILBOX_SENT_EMOJI,
          unsentEmoji: MAILBOX_NOT_SENT_EMOJI,
        })
      : {
          status: "not_posted" as const,
          mailStatusEmoji: MAILBOX_NOT_SENT_EMOJI,
          debug: null,
        };
    const compactCopyLine = buildFwaMatchCompactCopyLine({
      mailStatusEmoji: mailStatus.mailStatusEmoji,
      checklist: true,
      clanShortName: clan.shortName,
      clanName,
      opponentName: mailRenderState.opponentName,
      opponentTag: mailRenderState.opponentTag,
      matchType: effectiveMatchState.matchType,
      outcome: effectiveMatchState.outcome,
    });
    singleViews[clanTag] = {
      liveRevisionFields: mailRenderState.liveRevisionFields,
    };
    rowMetadataByTag.set(clanTag, {
      warId: mailRenderState.warId,
      opponentTag: mailRenderState.opponentTag,
      warStartTimeIso:
        mailRenderState.warStartTime instanceof Date &&
        Number.isFinite(mailRenderState.warStartTime.getTime())
          ? mailRenderState.warStartTime.toISOString()
          : null,
      matchType: effectiveMatchState.matchType,
    });
    inferredByTag.set(clanTag, effectiveMatchState.inferred);
    if (effectiveMatchState.outcomeInferred) outcomeInferredTags.add(clanTag);
    outcomeByTag.set(clanTag, effectiveMatchState.outcome);
    copyLines.push(
      `${compactCopyLine}${effectiveMatchState.inferred || effectiveMatchState.outcomeInferred ? " ⚠️" : ""}`,
    );
  }

  const rows = buildRowsFromCopyView({
    orderedTags: Object.keys(singleViews),
    copyText: copyLines.join("\n"),
    badgeByTag: new Map(
      trackedClans.map((row) => [normalizeChecklistClanTag(row.tag), row.clanBadge ?? null]),
    ),
    contextKeyByTag: buildChecklistContextKeyByTag(singleViews),
    rowMetadataByTag,
  }).map((row) => ({
    ...row,
    matchStateInferred: inferredByTag.get(normalizeChecklistClanTag(row.clanTag)) === true,
    ...(outcomeInferredTags.has(normalizeChecklistClanTag(row.clanTag))
      ? { outcomeInferred: true }
      : {}),
    outcome: outcomeByTag.get(normalizeChecklistClanTag(row.clanTag)) ?? null,
  }));
  const preservedRows = preserveMailRowsAfterUnavailableLookup({
    guildId: params.guildId,
    currentSyncIdentity,
    previousSyncIdentity: params.previousSyncIdentity ?? null,
    previousRows: params.previousRows ?? null,
    rows,
    currentWarByTag,
    liveWarLookupByTag,
  });
  const scopeKey = buildFwaMatchChecklistScopeKey({
    guildId: params.guildId,
    clanTag: null,
    rows: preservedRows,
  });
  const checkedClanTags = await findLatestFwaMatchChecklistCheckedClanTags({
    guildId: params.guildId,
    clanTag: null,
    scopeKey,
    syncMessageId: currentSyncIdentity,
  });
  return {
    viewType: "Mail",
    rows: preservedRows,
    scopeKey,
    checkedClanTags,
    referenceId: currentSyncIdentity,
    syncNumber,
    expiresAt: resolveChecklistExpiresAt({
      warTimingCandidates: checklistExpiresAtCandidates,
      fallbackExpiresAt: params.fallbackExpiresAt ?? null,
      nowMs: params.nowMs ?? Date.now(),
      logPrefix: `[fwa checklist state] view=Mail guild=${params.guildId}`,
    }),
    emptyMessage: null,
    expectedTrackedClanTags: trackedClans.map((clan) => normalizeChecklistClanTag(clan.tag)),
  };
}
