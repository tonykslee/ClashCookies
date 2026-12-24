import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChatInputCommandInteraction,
  type ButtonInteraction,
} from "discord.js";
import type { Prisma } from "@prisma/client";
import { prisma } from "../prisma";
import { truncateDiscordContent } from "../helper/discordContent";
import { formatError } from "../helper/formatError";
import { normalizeClanTag } from "./PlayerLinkService";
import { CoCService } from "./CoCService";
import {
  buildFwaMatchChecklistContent,
  buildFwaMatchChecklistRowContextKey,
  parseFwaMatchChecklistMetadata,
  parseSyncTimeMetadata,
  shouldApplyFwaMatchChecklistBadgeReaction,
  trackedMessageService,
  resolveFwaMatchChecklistViewType,
  type FwaMatchChecklistTrackedRow,
} from "./TrackedMessageService";
import {
  buildFwaMatchChecklistNewPlayersCustomId,
  buildFwaMatchChecklistRefreshCustomId,
  isFwaMatchChecklistNewPlayersButtonCustomId,
  isFwaMatchChecklistRefreshButtonCustomId,
} from "./fwaCustomIds";
import { chunkFwaBasesIncomingLines } from "./fwa/FwaBasesCarryoverService";
import {
  buildFwaMatchChecklistRenderStateForGuild,
} from "./FwaMatchChecklistStateService";

const FWA_MATCH_CHECKLIST_CHECKED_EMOJI = "✅";
const FWA_MATCH_CHECKLIST_UNCHECKED_EMOJI = "☐";
const FWA_MATCH_CHECKLIST_MANUAL_REFRESH_TIMEOUT_MS = 30_000;

type FwaChecklistViewType = "Mail" | "Bases";
const FWA_SAVED_MATCH_CHECKLIST_REFRESH_DEADLINE_MS = 10_000;
/** A sync's war can still be running this long after the sync (about 23h preparation plus 24h battle). */
const FWA_SYNC_CHECKLIST_LIFETIME_MS = 48 * 60 * 60 * 1000;

type FwaChecklistMatchSaveIdentity = {
  guildId: string;
  clanTag: string;
  warId: string | number;
  warStartTime: Date;
  opponentTag: string;
  matchType: NonNullable<FwaMatchChecklistTrackedRow["matchType"]>;
  outcome: NonNullable<FwaMatchChecklistTrackedRow["outcome"]>;
  inferredMatchType: boolean;
};

function normalizeChecklistIdentityTag(tag: string | null | undefined): string {
  return String(tag ?? "").trim().toUpperCase().replace(/^#/, "");
}

function normalizeChecklistIdentityWarId(warId: string | number | null | undefined): string | null {
  const normalized = String(warId ?? "").trim();
  return normalized || null;
}

function checklistRowMatchesSavedWar(
  row: FwaMatchChecklistTrackedRow,
  identity: FwaChecklistMatchSaveIdentity,
): boolean {
  const rowStart = row.warStartTimeIso ? new Date(row.warStartTimeIso) : null;
  return (
    normalizeChecklistIdentityTag(row.clanTag) === normalizeChecklistIdentityTag(identity.clanTag) &&
    normalizeChecklistIdentityWarId(row.warId) === normalizeChecklistIdentityWarId(identity.warId) &&
    rowStart instanceof Date &&
    Number.isFinite(rowStart.getTime()) &&
    rowStart.getTime() === identity.warStartTime.getTime() &&
    normalizeChecklistIdentityTag(row.opponentTag) === normalizeChecklistIdentityTag(identity.opponentTag)
  );
}

function currentWarMatchesSavedChecklistIdentity(
  currentWar: any,
  identity: FwaChecklistMatchSaveIdentity,
): boolean {
  const state = String(currentWar?.state ?? "").trim().toLowerCase();
  return Boolean(
    currentWar &&
      ["preparation", "inwar"].includes(state) &&
      normalizeChecklistIdentityWarId(currentWar.warId) ===
        normalizeChecklistIdentityWarId(identity.warId) &&
      currentWar.startTime instanceof Date &&
      currentWar.startTime.getTime() === identity.warStartTime.getTime() &&
      normalizeChecklistIdentityTag(currentWar.opponentTag) ===
        normalizeChecklistIdentityTag(identity.opponentTag) &&
      String(currentWar.matchType ?? "UNKNOWN").toUpperCase() === identity.matchType &&
      String(currentWar.outcome ?? "UNKNOWN").toUpperCase() === identity.outcome &&
      Boolean(currentWar.inferredMatchType) === identity.inferredMatchType,
  );
}

function awaitSavedMatchChecklistRefreshStep<T>(
  operation: () => Promise<T>,
  deadlineAtMs: number,
): Promise<T> {
  const remainingMs = deadlineAtMs - Date.now();
  if (remainingMs <= 0) return Promise.reject(new Error("checklist refresh deadline"));
  let timeout: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    Promise.resolve().then(operation),
    new Promise<T>((_resolve, reject) => {
      timeout = setTimeout(() => reject(new Error("checklist refresh deadline")), remainingMs);
    }),
  ]).finally(() => {
    if (timeout) clearTimeout(timeout);
  });
}

function logSavedMatchChecklistRefresh(params: {
  guildId: string;
  clanTag: string;
  warId: string | number;
  syncReference: string;
  viewType: FwaChecklistViewType;
  messageId?: string;
  matchType?: string | null;
  outcome?: string | null;
  result: "updated" | "failed" | "skipped";
  reason?: string;
}): void {
  console.info(
    `[fwa-checklist-saved-match-refresh] guild=${params.guildId} clan=#${normalizeChecklistIdentityTag(params.clanTag)} war_id=${params.warId} sync_reference=${params.syncReference} view=${params.viewType} message_id=${params.messageId ?? "missing"} match_type=${params.matchType ?? "UNKNOWN"} outcome=${params.outcome ?? "UNKNOWN"} result=${params.result}${params.reason ? ` reason=${params.reason}` : ""}`,
  );
}

/** Purpose: update only the existing active current-sync checklists after an exact current-war match decision is saved. */
export async function refreshCurrentFwaMatchChecklistsAfterSavedMatch(
  client: import("discord.js").Client,
  identity: FwaChecklistMatchSaveIdentity,
): Promise<{ updated: number; failed: number; skipped: number }> {
  const deadlineAtMs = Date.now() + FWA_SAVED_MATCH_CHECKLIST_REFRESH_DEADLINE_MS;
  const result = { updated: 0, failed: 0, skipped: 0 };
  const guildId = String(identity.guildId ?? "").trim();
  const clanTag = normalizeChecklistIdentityTag(identity.clanTag);
  const warId = normalizeChecklistIdentityWarId(identity.warId);
  const warStartTime = identity.warStartTime;
  const opponentTag = normalizeChecklistIdentityTag(identity.opponentTag);
  if (
    !guildId || !clanTag || !warId || !opponentTag ||
    !(warStartTime instanceof Date) || !Number.isFinite(warStartTime.getTime())
  ) return { ...result, skipped: 2 };

  let currentWar: any;
  try {
    currentWar = await awaitSavedMatchChecklistRefreshStep(() => prisma.currentWar.findUnique({
      where: { clanTag_guildId: { guildId, clanTag: `#${clanTag}` } },
      select: {
        warId: true, startTime: true, opponentTag: true, state: true,
        matchType: true, outcome: true, inferredMatchType: true,
      },
    }), deadlineAtMs);
  } catch {
    console.warn(
      `[fwa-checklist-saved-match-refresh] guild=${guildId} clan=#${clanTag} war_id=${warId} sync_reference=unknown view=both message_id=missing result=failed reason=current_war_lookup`,
    );
    return { ...result, failed: 2 };
  }
  if (
    !currentWarMatchesSavedChecklistIdentity(currentWar, {
      ...identity, guildId, clanTag, warId, warStartTime, opponentTag,
    })
  ) {
    console.info(
      `[fwa-checklist-saved-match-refresh] guild=${guildId} clan=#${clanTag} war_id=${warId} sync_reference=unknown view=both message_id=missing result=skipped reason=current_war_identity_changed`,
    );
    return { ...result, skipped: 2 };
  }

  let targets;
  try {
    targets = await awaitSavedMatchChecklistRefreshStep(
      () => trackedMessageService.findCurrentFwaMatchChecklistAutoRefreshTargets(Date.now(), { guildId }),
      deadlineAtMs,
    );
  } catch {
    console.warn(
      `[fwa-checklist-saved-match-refresh] guild=${guildId} clan=#${clanTag} war_id=${warId} sync_reference=unknown view=both message_id=missing result=failed reason=target_discovery`,
    );
    return { ...result, failed: 2 };
  }

  const nowMs = Date.now();
  for (const viewType of ["Mail", "Bases"] as const) {
    const expectedKind = viewType === "Mail" ? "mail_checklist" : "bases_checklist";
    const candidates = targets.filter((target) => {
      const metadata = parseFwaMatchChecklistMetadata(target.metadata);
      return (
        target.guildId === guildId &&
        target.status === "ACTIVE" &&
        target.expiresAt instanceof Date &&
        target.expiresAt.getTime() > nowMs &&
        normalizeChecklistIdentityWarId(target.referenceId) ===
          normalizeChecklistIdentityWarId(target.syncIdentity) &&
        normalizeChecklistIdentityWarId(target.syncIdentity) !== null &&
        metadata?.kind === expectedKind
      );
    });
    if (candidates.length !== 1) {
      result.skipped += 1;
      logSavedMatchChecklistRefresh({
        guildId, clanTag, warId, syncReference: "unknown", viewType,
        result: "skipped", reason: candidates.length === 0 ? "post_missing" : "ambiguous_posts",
      });
      continue;
    }

    const target = candidates[0];
    const syncReference = normalizeChecklistIdentityWarId(target.syncIdentity)!;
    const metadata = parseFwaMatchChecklistMetadata(target.metadata);
    let state;
    try {
      state = await awaitSavedMatchChecklistRefreshStep(() => buildFwaMatchChecklistRenderStateForGuild({
        cocService: new CoCService(),
        guildId,
        warLookupCache: new Map(),
        client,
        viewType,
        syncMessageId: syncReference,
        previousRows: viewType === "Mail" ? metadata?.rows ?? null : undefined,
        previousSyncIdentity: viewType === "Mail" ? syncReference : undefined,
      }), deadlineAtMs);
    } catch {
      result.failed += 1;
      logSavedMatchChecklistRefresh({
        guildId, clanTag, warId, syncReference, viewType, messageId: target.messageId,
        result: "failed", reason: "state_build",
      });
      continue;
    }
    const row = state.rows.find((candidate) =>
      normalizeChecklistIdentityTag(candidate.clanTag) === clanTag,
    );
    if (!row || !checklistRowMatchesSavedWar(row, { ...identity, guildId, clanTag, warId, warStartTime, opponentTag })) {
      result.skipped += 1;
      logSavedMatchChecklistRefresh({
        guildId, clanTag, warId, syncReference, viewType, messageId: target.messageId,
        matchType: row?.matchType, outcome: row?.outcome,
        result: "skipped", reason: "row_war_identity_mismatch",
      });
      continue;
    }
    if (
      String(row.matchType ?? "UNKNOWN").toUpperCase() !== identity.matchType ||
      String(row.outcome ?? "UNKNOWN").toUpperCase() !== identity.outcome ||
      Boolean(row.matchStateInferred) !== identity.inferredMatchType
    ) {
      result.skipped += 1;
      logSavedMatchChecklistRefresh({
        guildId, clanTag, warId, syncReference, viewType, messageId: target.messageId,
        matchType: row.matchType, outcome: row.outcome,
        result: "skipped", reason: "built_revision_obsolete",
      });
      continue;
    }
    if (
      normalizeChecklistIdentityWarId(state.referenceId ?? syncReference) !== syncReference
    ) {
      result.skipped += 1;
      logSavedMatchChecklistRefresh({
        guildId, clanTag, warId, syncReference, viewType, messageId: target.messageId,
        matchType: row.matchType, outcome: row.outcome,
        result: "skipped", reason: "render_sync_mismatch",
      });
      continue;
    }

    try {
      const currentWarBeforeEdit = await awaitSavedMatchChecklistRefreshStep(() =>
        prisma.currentWar.findUnique({
          where: { clanTag_guildId: { guildId, clanTag: `#${clanTag}` } },
          select: {
            warId: true, startTime: true, opponentTag: true, state: true,
            matchType: true, outcome: true, inferredMatchType: true,
          },
        }), deadlineAtMs);
      if (!currentWarMatchesSavedChecklistIdentity(currentWarBeforeEdit, {
        ...identity, guildId, clanTag, warId, warStartTime, opponentTag,
      })) {
        result.skipped += 1;
        logSavedMatchChecklistRefresh({
          guildId, clanTag, warId, syncReference, viewType, messageId: target.messageId,
          matchType: row.matchType, outcome: row.outcome,
          result: "skipped", reason: "current_war_changed_before_edit",
        });
        continue;
      }
      const currentSyncTargets = await awaitSavedMatchChecklistRefreshStep(
        () => trackedMessageService.findCurrentFwaMatchChecklistAutoRefreshTargets(
          Date.now(), { guildId, syncReference },
        ), deadlineAtMs,
      );
      if (!currentSyncTargets.some((candidate) => candidate.messageId === target.messageId)) {
        result.skipped += 1;
        logSavedMatchChecklistRefresh({
          guildId, clanTag, warId, syncReference, viewType, messageId: target.messageId,
          matchType: row.matchType, outcome: row.outcome,
          result: "skipped", reason: "sync_changed_before_edit",
        });
        continue;
      }
      const channel = await awaitSavedMatchChecklistRefreshStep(
        () => client.channels.fetch(target.channelId), deadlineAtMs,
      );
      const message = await awaitSavedMatchChecklistRefreshStep(
        () => Promise.resolve((channel as any)?.messages?.fetch?.(target.messageId)), deadlineAtMs,
      );
      if (!message || String(message.id) !== target.messageId) {
        result.failed += 1;
        logSavedMatchChecklistRefresh({
          guildId, clanTag, warId, syncReference, viewType, messageId: target.messageId,
          matchType: row.matchType, outcome: row.outcome,
          result: "failed", reason: "post_fetch",
        });
        continue;
      }
      const updated = await awaitSavedMatchChecklistRefreshStep(
        () => trackedMessageService.refreshFwaMatchChecklistMessage(message, null, {
          rows: state.rows,
          scopeKey: state.scopeKey,
          expiresAt: state.expiresAt,
          savedMatchRevision: {
            clanTag,
            warId,
            warStartTime,
            opponentTag,
            matchType: identity.matchType,
            outcome: identity.outcome,
            inferredMatchType: identity.inferredMatchType,
            syncReferenceId: syncReference,
          },
          deadlineAtMs,
        }), deadlineAtMs,
      );
      if (updated) result.updated += 1;
      else result.failed += 1;
      logSavedMatchChecklistRefresh({
        guildId, clanTag, warId, syncReference, viewType, messageId: target.messageId,
        matchType: row.matchType, outcome: row.outcome,
        result: updated ? "updated" : "failed",
        reason: updated ? undefined : "tracked_refresh_not_applied",
      });
    } catch {
      result.failed += 1;
      logSavedMatchChecklistRefresh({
        guildId, clanTag, warId, syncReference, viewType, messageId: target.messageId,
        matchType: row.matchType, outcome: row.outcome,
        result: "failed", reason: "edit_or_fetch",
      });
    }
  }
  return result;
}

type FwaManualRefreshPromiseSettlement<T> =
  | { status: "completed"; value: T }
  | { status: "rejected"; error: unknown };

type FwaManualRefreshPromiseObservation<T> =
  | FwaManualRefreshPromiseSettlement<T>
  | { status: "timeout" };

type FwaManualRefreshPrepareOutcome =
  | {
      status: "success";
      viewType: "Mail" | "Bases";
      checklistState: Awaited<
        ReturnType<typeof buildFwaMatchChecklistRenderStateForGuild>
      >;
    }
  | { status: "failure"; reason: "guild_missing" | "tracked_lookup_failed" | "state_build_failed" }
  | { status: "expired" };

type FwaManualRefreshDiagnosticContext = {
  applyOutcome?: string;
  trackedStatus?: string;
  trackedExpiresAt?: string | null;
  syncReference?: string | null;
  resolvedRows?: Array<{
    clanTag: string;
    matchType?: string | null;
    outcome?: string | null;
  }>;
};

const fwaMatchChecklistManualRefreshInFlight = new Map<string, symbol>();

/** Purpose: keep one manual refresh operation per guild/message pair and prevent stale work from releasing a newer token. */
function acquireFwaMatchChecklistManualRefreshGuard(
  key: string,
): symbol | null {
  if (fwaMatchChecklistManualRefreshInFlight.has(key)) return null;
  const token = Symbol(key);
  fwaMatchChecklistManualRefreshInFlight.set(key, token);
  return token;
}

/** Purpose: release only the manual refresh guard owned by this operation. */
function releaseFwaMatchChecklistManualRefreshGuard(
  key: string,
  token: symbol,
): void {
  if (fwaMatchChecklistManualRefreshInFlight.get(key) === token) {
    fwaMatchChecklistManualRefreshInFlight.delete(key);
  }
}

/** Purpose: bound a promise wait while still consuming late resolution or rejection safely. */
function observeFwaMatchChecklistManualRefreshPromise<T>(
  operation: Promise<T>,
  timeoutMs: number,
  onLateSettlement?: (settlement: FwaManualRefreshPromiseSettlement<T>) => void,
): Promise<FwaManualRefreshPromiseObservation<T>> {
  return new Promise((resolve) => {
    let observed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const settle = (settlement: FwaManualRefreshPromiseSettlement<T>): void => {
      if (observed) {
        onLateSettlement?.(settlement);
        return;
      }
      observed = true;
      if (timer) clearTimeout(timer);
      resolve(settlement);
    };
    operation.then(
      (value) => settle({ status: "completed", value }),
      (error: unknown) => settle({ status: "rejected", error }),
    );
    timer = setTimeout(() => {
      if (observed) return;
      observed = true;
      timer = undefined;
      resolve({ status: "timeout" });
    }, timeoutMs);
  });
}

/** Purpose: emit bounded manual-refresh lifecycle diagnostics without logging error bodies. */
function logFwaMatchChecklistManualRefresh(params: {
  event:
    | "started"
    | "duplicate"
    | "prepare_timeout"
    | "prepare_failed"
    | "apply_timeout"
    | "apply_completed"
    | "apply_failed"
    | "expired";
  guildId: string | null;
  messageId: string;
  viewType?: "Mail" | "Bases";
  phase: "prepare" | "apply" | "status" | "expired";
  durationMs?: number;
  outcome?: string;
  applyOutcome?: string;
  trackedStatus?: string;
  trackedExpiresAt?: string | null;
  syncReference?: string | null;
  resolvedRows?: Array<{
    clanTag: string;
    matchType?: string | null;
    outcome?: string | null;
  }>;
  reason?: string;
}): void {
  const resolvedRows = (params.resolvedRows ?? []).slice(0, 3);
  const fields = [
    `[fwa-checklist-manual-refresh] event=${params.event}`,
    `guild=${params.guildId ?? "unknown"}`,
    `message=${params.messageId}`,
    `clicked_message_id=${params.messageId}`,
    `view=${params.viewType ?? "unknown"}`,
    params.trackedStatus ? `tracked_status=${params.trackedStatus}` : null,
    params.trackedExpiresAt === undefined
      ? null
      : `tracked_expires_at=${params.trackedExpiresAt ?? "missing"}`,
    params.syncReference === undefined
      ? null
      : `sync_reference=${params.syncReference ?? "missing"}`,
    `resolved_row_count=${params.resolvedRows?.length ?? 0}`,
    ...resolvedRows.map((row, index) =>
      `resolved_row_${index + 1}=${normalizeTagBare(row.clanTag)}:${row.matchType ?? "UNKNOWN"}/${row.outcome ?? "UNKNOWN"}`,
    ),
    (params.resolvedRows?.length ?? 0) > resolvedRows.length
      ? `resolved_rows_omitted=${(params.resolvedRows?.length ?? 0) - resolvedRows.length}`
      : null,
    `phase=${params.phase}`,
    params.durationMs === undefined ? null : `duration_ms=${Math.max(0, Math.round(params.durationMs))}`,
    params.outcome ? `outcome=${params.outcome}` : null,
    params.applyOutcome ? `apply_outcome=${params.applyOutcome}` : null,
    params.reason ? `reason=${params.reason}` : null,
  ].filter((field): field is string => Boolean(field));
  console.debug(fields.join(" "));
}

/** Purpose: bound the best-effort Expired component edit after inactive status is confirmed. */
async function markFwaMatchChecklistRefreshExpired(
  interaction: ButtonInteraction,
  guildId: string | null,
  viewType?: "Mail" | "Bases",
  diagnosticContext?: FwaManualRefreshDiagnosticContext,
): Promise<void> {
  const startedAt = Date.now();
  const edit = observeFwaMatchChecklistManualRefreshPromise(
    Promise.resolve().then(() =>
      interaction.message.edit({
        components: buildFwaMatchChecklistComponents({ state: "expired" }),
      }),
    ),
    FWA_MATCH_CHECKLIST_MANUAL_REFRESH_TIMEOUT_MS,
  );
  await edit;
  logFwaMatchChecklistManualRefresh({
    event: "expired",
    guildId,
    messageId: interaction.message.id,
    viewType,
    phase: "expired",
    durationMs: Date.now() - startedAt,
    outcome: "inactive_confirmed",
    applyOutcome: "expired",
    ...diagnosticContext,
  });
}

/** Purpose: build one mobile-friendly compact copy row for the FWA mail checklist. */
export function buildFwaMatchChecklistRowsFromCopyView(params: {
  orderedTags: string[];
  copyText: string;
  badgeByTag: Map<string, string | null>;
  contextKeyByTag?: Map<string, string | null>;
}): FwaMatchChecklistTrackedRow[] {
  const lines = String(params.copyText ?? "")
    .split(/\r?\n/)
    .map((line) => String(line ?? "").trim())
    .filter(Boolean);
  const normalizedBadgeByTag = normalizeFwaMatchChecklistBadgeByTag(
    params.badgeByTag,
  );
  return params.orderedTags.flatMap((tag, index) => {
    const compactCopyLine = stripFwaMatchChecklistColumn(lines[index] ?? "");
    const normalizedTag = normalizeChecklistClanTag(tag);
    if (!compactCopyLine) return [];
    const badgeEmojiInline = normalizedBadgeByTag.get(normalizedTag)?.trim() ?? "";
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
      },
    ];
  });
}

/** Purpose: build a stable identity fragment for a checklist row when a live match/sync context exists. */
export function buildFwaMatchChecklistContextKeyByTag(
  views: Record<
    string,
    {
      liveRevisionFields?: {
        warId?: string | number | null;
        opponentTag?: string | null;
      } | null;
    }
  >,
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

/** Purpose: compute a checklist expiry timestamp with the current command default. */
export function buildFwaMatchChecklistExpiresAt(
  nowMs: number = Date.now(),
): Date {
  return new Date(nowMs + 30 * 60 * 1000);
}

/** Purpose: materialize checklist-tracked message input for persistence. */
export function buildFwaMatchChecklistTrackedMessageInput(params: {
  guildId: string;
  channelId: string;
  messageId: string;
  clanTag: string | null;
  createdByUserId: string;
  rows: FwaMatchChecklistTrackedRow[];
  scopeKey?: string | null;
  checkedClanTags?: Iterable<string>;
  referenceId?: string | null;
  expiresAt?: Date | null;
  expectedTrackedClanTags?: string[];
  syncNumber?: number | null;
  createdAtIso?: string;
}): Parameters<typeof trackedMessageService.createFwaMatchChecklistTrackedMessage>[0] {
  const createdAtIso = params.createdAtIso ?? new Date().toISOString();
  return {
    guildId: params.guildId,
    channelId: params.channelId,
    messageId: params.messageId,
    clanTag: params.clanTag,
    referenceId: params.referenceId ?? null,
    expiresAt: params.expiresAt ?? buildFwaMatchChecklistExpiresAt(),
    metadata: {
      kind: "mail_checklist",
      syncNumber: params.syncNumber ?? null,
      createdByUserId: params.createdByUserId,
      createdAtIso,
      scopeKey: params.scopeKey ?? null,
      checkedClanTags: params.checkedClanTags ? [...params.checkedClanTags] : [],
      expectedTrackedClanTags: params.expectedTrackedClanTags,
      rows: params.rows.map((row) => ({ ...row })),
    },
  };
}

/** Purpose: build the visible checklist post content. */
export function buildFwaMatchChecklistMessageContent(input: {
  rows: Iterable<FwaMatchChecklistTrackedRow>;
  checkedClanTags: Iterable<string>;
  syncNumber?: number | null;
}): string {
  const checklistContent = buildFwaMatchChecklistContent(input);
  return [
    "# Clan Mail Checklist",
    "",
    "React with your clan's badge to indicate that the in-game mails have been sent.",
    "",
    checklistContent,
  ].join("\n");
}

/** Purpose: build the read-only bases checklist content. */
export function buildFwaMatchBasesMessageContent(input: {
  rows: Iterable<FwaMatchChecklistTrackedRow>;
}): string {
  const lines: string[] = ["# Clan Bases Checklist", ""];
  for (const row of input.rows) {
    lines.push(row.baseSwapJumpUrl
      ? `${row.compactCopyLine} | [Base swap](${row.baseSwapJumpUrl})`
      : row.compactCopyLine);
  }
  return lines.join("\n").trimEnd();
}

/** Purpose: link a successfully published tracked FWA base-swap post in its exact active-sync Bases row. */
export async function refreshCurrentFwaBasesChecklistAfterBaseSwap(input: {
  client: import("discord.js").Client;
  guildId: string;
  clanTag: string;
  syncMessageId: string | null;
  warId: string | number | null;
  warStartTime: Date | null;
  opponentTag: string | null;
  baseSwapChannelId: string;
  baseSwapMessageId: string;
}): Promise<boolean> {
  const guildId = String(input.guildId ?? "").trim();
  const clanTag = normalizeChecklistIdentityTag(input.clanTag);
  const syncMessageId = String(input.syncMessageId ?? "").trim();
  if (!guildId || !clanTag || !syncMessageId || input.warId == null ||
      !(input.warStartTime instanceof Date) || !Number.isFinite(input.warStartTime.getTime()) ||
      !normalizeChecklistIdentityTag(input.opponentTag)) {
    console.info(`[fwa-checklist-base-swap-link] guild=${guildId || "unknown"} clan=#${clanTag || "unknown"} sync=${syncMessageId || "unknown"} result=skipped reason=identity_incomplete`);
    return false;
  }
  const expectedWarStartTime = input.warStartTime;
  const warStartTimeIso = expectedWarStartTime.toISOString();
  const matchesExpectedCurrentWar = (candidate: {
    warId: number | string | null;
    startTime: Date | null;
    opponentTag: string | null;
    state: string | null;
    matchType: string | null;
  } | null): boolean => Boolean(
    candidate && ["preparation", "inwar"].includes(String(candidate.state).toLowerCase()) &&
    String(candidate.warId) === String(input.warId) &&
    candidate.startTime instanceof Date && candidate.startTime.getTime() === expectedWarStartTime.getTime() &&
    normalizeChecklistIdentityTag(candidate.opponentTag) === normalizeChecklistIdentityTag(input.opponentTag) &&
    String(candidate.matchType ?? "").toUpperCase() === "FWA"
  );
  try {
    const targets = await trackedMessageService.findCurrentFwaMatchChecklistAutoRefreshTargets(Date.now(), { guildId });
    const matches = targets.filter((target) => {
      const metadata = parseFwaMatchChecklistMetadata(target.metadata);
      return target.guildId === guildId && target.status === "ACTIVE" && target.expiresAt.getTime() > Date.now() &&
        target.referenceId === syncMessageId && target.syncIdentity === syncMessageId && metadata?.kind === "bases_checklist";
    });
    if (matches.length !== 1) {
      console.info(`[fwa-checklist-base-swap-link] guild=${guildId} clan=#${clanTag} sync=${syncMessageId} result=skipped reason=${matches.length ? "ambiguous_checklists" : "checklist_missing"}`);
      return false;
    }
    const target = matches[0];
    const channel: any = await input.client.channels.fetch(target.channelId);
    const message: any = await channel?.messages?.fetch(target.messageId);
    if (!message?.edit || !message?.reactions?.cache) return false;
    const jumpUrl = `https://discord.com/channels/${guildId}/${input.baseSwapChannelId}/${input.baseSwapMessageId}`;
    const refreshed = await trackedMessageService.refreshFwaMatchChecklistMessage(message, null, {
      client: input.client,
      expectedReferenceId: syncMessageId,
      baseSwapScopeClanTag: clanTag,
      validateUpdate: async (tx: Prisma.TransactionClient) => {
        const latestCurrentWar = await tx.currentWar.findUnique({
          where: { clanTag_guildId: { guildId, clanTag: `#${clanTag}` } },
          select: { warId: true, startTime: true, opponentTag: true, state: true, matchType: true },
        });
        if (!matchesExpectedCurrentWar(latestCurrentWar)) return false;
        const latestBaseSwap = await trackedMessageService.findLatestActiveFwaBaseSwapTrackedMessageForClan({
          guildId,
          clanTag,
          database: tx,
          syncMessageId,
          clanKind: "FWA",
          currentWar: {
            warId: input.warId,
            opponentTag: input.opponentTag,
            prepStartTime: null,
            startTime: expectedWarStartTime,
            endTime: null,
          },
        });
        return latestBaseSwap?.messageId === input.baseSwapMessageId;
      },
      updateRows: (latestRows) => {
        const matchingRows = latestRows.filter((candidate) => normalizeChecklistIdentityTag(candidate.clanTag) === clanTag);
        if (matchingRows.length !== 1) return null;
        const row = matchingRows[0];
        if (String(row.warId) !== String(input.warId) || row.warStartTimeIso !== warStartTimeIso ||
            normalizeChecklistIdentityTag(row.opponentTag) !== normalizeChecklistIdentityTag(input.opponentTag)) return null;
        return latestRows.map((candidate) => normalizeChecklistIdentityTag(candidate.clanTag) === clanTag
          ? { ...candidate, baseSwapJumpUrl: jumpUrl }
          : candidate);
      },
    });
    if (!refreshed) {
      console.info(`[fwa-checklist-base-swap-link] guild=${guildId} clan=#${clanTag} sync=${syncMessageId} result=skipped reason=war_row_mismatch_or_refresh_rejected`);
    }
    return refreshed;
  } catch (err) {
    console.warn(`[fwa-checklist-base-swap-link] guild=${guildId} clan=#${clanTag} sync=${syncMessageId} result=failed error=${formatError(err)}`);
    return false;
  }
}

/** Purpose: build checklist components for the public post. */
export function buildFwaMatchChecklistComponents(params?: {
  state?: "refresh" | "refreshing" | "expired";
  viewType?: "Mail" | "Bases";
}): Array<
  ActionRowBuilder<ButtonBuilder>
> {
  const state = params?.state ?? "refresh";
  const refreshing = state === "refreshing";
  const expired = state === "expired";
  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(buildFwaMatchChecklistRefreshCustomId())
      .setLabel(refreshing ? "Refreshing..." : expired ? "Expired" : "Refresh")
      .setDisabled(refreshing || expired)
      .setStyle(ButtonStyle.Secondary),
  );
  if (params?.viewType === "Bases" || expired) {
    // Full, untruncated incoming-player list for rows whose inline text would be too long.
    row.addComponents(
      new ButtonBuilder()
        .setCustomId(buildFwaMatchChecklistNewPlayersCustomId())
        .setLabel("New players")
        .setDisabled(expired)
        .setStyle(ButtonStyle.Secondary),
    );
  }
  return [row];
}

/** Purpose: answer the "New players" button with every incoming player, chunked to Discord limits (never truncated). */
export async function handleFwaMatchChecklistNewPlayersButton(
  interaction: ButtonInteraction,
): Promise<void> {
  if (!isFwaMatchChecklistNewPlayersButtonCustomId(interaction.customId)) return;
  await interaction.deferReply({ ephemeral: true });
  const guildId = interaction.guildId ?? null;
  const tracked = guildId
    ? await trackedMessageService.getActiveByMessageId(interaction.message.id).catch(() => null)
    : null;
  if (!guildId || !tracked || tracked.status !== "ACTIVE" || tracked.guildId !== guildId) {
    await interaction.editReply({ content: "This checklist post is no longer active." });
    return;
  }
  // Scope to the exact Bases checklist message this button belongs to.
  if (resolveFwaMatchChecklistViewType(tracked.metadata) !== "Bases") {
    await interaction.editReply({ content: "This button only applies to the Bases checklist." });
    return;
  }
  const state = await buildFwaMatchChecklistRenderStateForGuild({
    cocService: new CoCService(),
    guildId,
    warLookupCache: new Map(),
    client: interaction.client,
    viewType: "Bases",
    syncMessageId: tracked.referenceId ?? null,
  }).catch(() => null);
  if (!state) {
    await interaction.editReply({ content: "Could not load the current roster review. Please try again." });
    return;
  }
  const sections = buildFwaBasesIncomingSections(state.rows);
  if (sections.length === 0) {
    await interaction.editReply({ content: "No new players need a base check right now." });
    return;
  }
  const chunks = chunkFwaBasesIncomingLines(sections);
  await interaction.editReply({ content: chunks[0] });
  for (const chunk of chunks.slice(1)) {
    await interaction.followUp({ ephemeral: true, content: chunk }).catch(() => undefined);
  }
}

/** Purpose: one section per clan row that has full incoming-player detail lines. */
export function buildFwaBasesIncomingSections(
  rows: ReadonlyArray<{ clanTag: string; compactCopyLine: string; detailLines?: string[] | null }>,
): Array<{ title: string; lines: string[] }> {
  return rows
    .filter((row) => row.detailLines && row.detailLines.length > 0)
    .map((row) => ({
      title: row.compactCopyLine.split(" | ")[0] ?? row.clanTag,
      lines: row.detailLines ?? [],
    }));
}

/** Purpose: add clan badge reactions for a published checklist message. */
async function addFwaMatchChecklistReactions(
  message: { id: string; react: (emoji: string) => Promise<unknown> },
  rows: FwaMatchChecklistTrackedRow[],
  viewType: "Mail" | "Bases" = "Mail",
): Promise<void> {
  for (const row of rows) {
    if (!shouldApplyFwaMatchChecklistBadgeReaction(row, viewType)) continue;
    try {
      await message.react(row.badgeEmojiInline);
    } catch (err) {
      console.error(
        `[fwa match checklist] react failed message=${message.id} clan=${row.clanTag} emoji=${row.badgeEmojiInline} error=${formatError(err)}`,
      );
    }
  }
}

type FwaMatchChecklistPublicationInput = {
  guildId: string;
  channelId: string;
  message: {
    id: string;
    react: (emoji: string) => Promise<unknown>;
  };
  rows: FwaMatchChecklistTrackedRow[];
  clanTag: string | null;
  scopeKey: string | null;
  checkedClanTags: Iterable<string>;
  createdByUserId: string;
  referenceId?: string | null;
  expiresAt?: Date | null;
  expectedTrackedClanTags?: string[];
  syncNumber?: number | null;
  viewType?: "Mail" | "Bases";
};

export type FwaMatchChecklistPublishResult = {
  messageId: string | null;
  sent: boolean;
  finalized: boolean;
};

/** Purpose: finalize a public checklist publication after the message has been created. */
/**
 * Purpose: keep a sync's checklist alive for that sync's war. At posting time the only known war
 * end is often the previous war's, which would expire the post before its first auto-refresh.
 */
async function resolveSyncBoundChecklistExpiresAt(input: {
  referenceId?: string | null;
  expiresAt?: Date | null;
}): Promise<Date | null> {
  const expiresAt = input.expiresAt ?? null;
  if (!input.referenceId) return expiresAt;
  let root: { metadata: unknown } | null = null;
  try {
    root = await prisma.trackedMessage.findUnique({
      where: { messageId: input.referenceId },
      select: { metadata: true },
    });
  } catch (err) {
    console.warn(
      `[fwa match checklist] event=sync_expiry_floor_unavailable sync_message=${input.referenceId} error=${formatError(err)}`,
    );
  }
  const sync = root ? parseSyncTimeMetadata(root.metadata) : null;
  if (!sync) return expiresAt;
  const floorMs = sync.syncEpochSeconds * 1000 + FWA_SYNC_CHECKLIST_LIFETIME_MS;
  return new Date(Math.max(floorMs, expiresAt?.getTime() ?? 0));
}

export async function finalizeFwaMatchChecklistPublication(
  publication: FwaMatchChecklistPublicationInput,
): Promise<void> {
  const params = {
    ...publication,
    expiresAt: await resolveSyncBoundChecklistExpiresAt(publication),
  };
  if ((params.viewType ?? "Mail") === "Bases") {
    await trackedMessageService.createFwaMatchChecklistTrackedMessage({
      guildId: params.guildId,
      channelId: params.channelId,
      messageId: params.message.id,
      clanTag: params.clanTag,
      referenceId: params.referenceId ?? null,
      expiresAt: params.expiresAt ?? buildFwaMatchChecklistExpiresAt(),
      metadata: {
        kind: "bases_checklist",
        syncNumber: params.syncNumber ?? null,
        createdByUserId: params.createdByUserId,
        createdAtIso: new Date().toISOString(),
        scopeKey: params.scopeKey ?? null,
        checkedClanTags: [],
        expectedTrackedClanTags: params.expectedTrackedClanTags,
        rows: params.rows.map((row) => ({ ...row })),
        guildId: params.guildId,
        channelId: params.channelId,
        messageId: params.message.id,
        clanTag: params.clanTag,
      } as any,
    });
  } else {
    await trackedMessageService.createFwaMatchChecklistTrackedMessage(
      buildFwaMatchChecklistTrackedMessageInput({
        guildId: params.guildId,
        channelId: params.channelId,
        messageId: params.message.id,
        clanTag: params.clanTag,
        createdByUserId: params.createdByUserId,
        rows: params.rows,
        scopeKey: params.scopeKey,
        checkedClanTags: params.checkedClanTags,
        referenceId: params.referenceId ?? null,
        expiresAt: params.expiresAt ?? null,
        expectedTrackedClanTags: params.expectedTrackedClanTags,
        syncNumber: params.syncNumber ?? null,
      }),
    );
  }
  await addFwaMatchChecklistReactions(params.message, params.rows, params.viewType ?? "Mail");

  if ((params.viewType ?? "Mail") === "Bases") {
    const resolveMessageForCleanup = async ({
      channelId,
      messageId,
    }: {
      channelId: string;
      messageId: string;
    }) => {
      const messageAny = params.message as any;
      const channel = messageAny?.channel;
      if (channel && String(channel.id ?? "").trim() === String(channelId ?? "").trim()) {
        return channel.messages?.fetch?.(messageId).catch(() => null) ?? null;
      }
      const client = messageAny?.client;
      if (!client?.channels?.fetch) return null;
      const fetchedChannel = await client.channels.fetch(channelId).catch(() => null);
      return fetchedChannel?.messages?.fetch?.(messageId).catch(() => null) ?? null;
    };
    await trackedMessageService.replaceOlderFwaMatchChecklistMessages({
      guildId: params.guildId,
      channelId: params.channelId,
      messageId: params.message.id,
      resolveMessageForCleanup,
    });
  }
}

/** Purpose: publish or preview the clan mail checklist using the current tracked-message state. */
export async function postFwaMatchChecklistMessage(params: {
  interaction: ChatInputCommandInteraction;
  isPublic: boolean;
  viewType?: "Mail" | "Bases";
  rows: FwaMatchChecklistTrackedRow[];
  clanTag: string | null;
  scopeKey: string | null;
  checkedClanTags: Iterable<string>;
  referenceId?: string | null;
  expiresAt?: Date | null;
  expectedTrackedClanTags?: string[];
  syncNumber?: number | null;
}): Promise<void> {
  const viewType = params.viewType ?? "Mail";
  const content =
    viewType === "Bases"
      ? buildFwaMatchBasesMessageContent({ rows: params.rows })
      : buildFwaMatchChecklistMessageContent({
          rows: params.rows,
          checkedClanTags: params.checkedClanTags,
          syncNumber: params.syncNumber,
        });
  await params.interaction.editReply({
    content: truncateDiscordContent(content),
    embeds: [],
    components: params.isPublic
      ? buildFwaMatchChecklistComponents({ viewType })
      : [],
  });
  if (viewType === "Bases") {
    // Private (and public) previews must never hide incoming players behind a count that has no reachable detail.
    const sections = buildFwaBasesIncomingSections(params.rows);
    if (!params.isPublic && sections.length > 0) {
      for (const chunk of chunkFwaBasesIncomingLines(sections)) {
        await params.interaction.followUp({ ephemeral: true, content: chunk });
      }
    }
  }
  if (!params.isPublic) return;

  const postedMessage = await params.interaction.fetchReply();
  await finalizeFwaMatchChecklistPublication({
    guildId: params.interaction.guildId ?? "",
    channelId: params.interaction.channelId,
    message: postedMessage as any,
    clanTag: params.clanTag,
    scopeKey: params.scopeKey,
    checkedClanTags: params.checkedClanTags,
    rows: params.rows,
    createdByUserId: params.interaction.user.id,
    referenceId: params.referenceId ?? null,
    expiresAt: params.expiresAt ?? null,
    expectedTrackedClanTags: params.expectedTrackedClanTags,
    syncNumber: params.syncNumber,
    viewType,
  }).catch((err) => {
    console.error(
      `[fwa match checklist] publish failed message=${postedMessage.id} channel=${params.interaction.channelId} guild=${params.interaction.guildId ?? ""} error=${formatError(err)}`,
    );
  });
}

/** Purpose: publish a checklist directly to a channel for scheduled runs. */
export async function publishFwaMatchChecklistMessageToChannel(params: {
  viewType?: "Mail" | "Bases";
  channel: {
    send: (payload: {
      content: string;
      embeds: [];
      components: Array<ActionRowBuilder<ButtonBuilder>>;
    }) => Promise<unknown>;
  };
  guildId: string;
  channelId: string;
  rows: FwaMatchChecklistTrackedRow[];
  clanTag: string | null;
  scopeKey: string | null;
  checkedClanTags: Iterable<string>;
  createdByUserId: string;
  referenceId?: string | null;
  expiresAt?: Date | null;
  expectedTrackedClanTags?: string[];
  syncNumber?: number | null;
}): Promise<FwaMatchChecklistPublishResult> {
  const viewType = params.viewType ?? "Mail";
  const content =
    viewType === "Bases"
      ? buildFwaMatchBasesMessageContent({ rows: params.rows })
      : buildFwaMatchChecklistMessageContent({
          rows: params.rows,
          checkedClanTags: params.checkedClanTags,
          syncNumber: params.syncNumber,
        });
  const postedMessage = (await params.channel.send({
    content: truncateDiscordContent(content),
    embeds: [],
    components: buildFwaMatchChecklistComponents({ viewType }),
  }).catch((err): any => {
    console.error(
      `[fwa match checklist] send failed guild=${params.guildId} channel=${params.channelId} error=${formatError(err)}`,
    );
    return null;
  })) as { id: string } | null;
  if (!postedMessage) return { messageId: null, sent: false, finalized: false };
  const finalized = await finalizeFwaMatchChecklistPublication({
    guildId: params.guildId,
    channelId: params.channelId,
    message: postedMessage as any,
    clanTag: params.clanTag,
    scopeKey: params.scopeKey,
    checkedClanTags: params.checkedClanTags,
    rows: params.rows,
    createdByUserId: params.createdByUserId,
    referenceId: params.referenceId ?? null,
    expiresAt: params.expiresAt ?? null,
    expectedTrackedClanTags: params.expectedTrackedClanTags,
    syncNumber: params.syncNumber,
    viewType,
  })
    .then(() => true)
    .catch((err) => {
      console.error(
        `[fwa match checklist] finalize failed message=${postedMessage.id} channel=${params.channelId} guild=${params.guildId} error=${formatError(err)}`,
      );
      return false;
    });
  return {
    messageId: postedMessage.id,
    sent: true,
    finalized,
  };
}

/** Purpose: refresh a public checklist message in place without touching reactions. */
export async function handleFwaMatchChecklistRefreshButton(
  interaction: ButtonInteraction,
): Promise<void> {
  if (!isFwaMatchChecklistRefreshButtonCustomId(interaction.customId)) return;
  await interaction.deferUpdate();
  const guildId = interaction.guildId ?? null;
  const messageId = interaction.message.id;
  const guardKey = `${guildId ?? "unknown"}:${messageId}`;
  const guardToken = acquireFwaMatchChecklistManualRefreshGuard(guardKey);
  if (!guardToken) {
    logFwaMatchChecklistManualRefresh({
      event: "duplicate",
      guildId,
      messageId,
      phase: "prepare",
      outcome: "blocked",
      reason: "already_in_flight",
    });
    await interaction
      .followUp({
        ephemeral: true,
        content: "This checklist is already refreshing. Please wait for it to finish.",
      })
      .catch(() => undefined);
    return;
  }

  const startedAt = Date.now();
  const diagnosticContext: FwaManualRefreshDiagnosticContext = {};
  let diagnosticViewType: "Mail" | "Bases" | undefined;
  logFwaMatchChecklistManualRefresh({
    event: "started",
    guildId,
    messageId,
    phase: "prepare",
    outcome: "started",
  });

  const releaseGuard = (): void => {
    releaseFwaMatchChecklistManualRefreshGuard(guardKey, guardToken);
  };
  const followUp = async (content: string): Promise<void> => {
    await interaction.followUp({ ephemeral: true, content }).catch(() => undefined);
  };

  const prepareOperation = (async (): Promise<FwaManualRefreshPrepareOutcome> => {
    if (!guildId) return { status: "failure", reason: "guild_missing" };

    let trackedBeforeRefresh: Awaited<
      ReturnType<typeof trackedMessageService.getActiveByMessageId>
    >;
    try {
      trackedBeforeRefresh = await trackedMessageService.getActiveByMessageId(messageId);
    } catch {
      return { status: "failure", reason: "tracked_lookup_failed" };
    }
    diagnosticContext.trackedStatus = String(trackedBeforeRefresh?.status ?? "MISSING");
    diagnosticContext.trackedExpiresAt =
      trackedBeforeRefresh?.expiresAt instanceof Date &&
      Number.isFinite(trackedBeforeRefresh.expiresAt.getTime())
        ? trackedBeforeRefresh.expiresAt.toISOString()
        : null;
    diagnosticContext.syncReference = trackedBeforeRefresh?.referenceId ?? null;
    if (trackedBeforeRefresh?.status !== "ACTIVE") return { status: "expired" };

    const trackedViewType = resolveFwaMatchChecklistViewType(
      trackedBeforeRefresh.metadata,
    );
    diagnosticViewType = trackedViewType === "Bases" ? "Bases" : "Mail";
    const previousChecklistMetadata = parseFwaMatchChecklistMetadata(
      trackedBeforeRefresh.metadata,
    );
    try {
      const checklistState = await buildFwaMatchChecklistRenderStateForGuild({
        cocService: new CoCService(),
        guildId,
        warLookupCache: new Map(),
        client: interaction.client,
        viewType: diagnosticViewType,
        syncMessageId: trackedBeforeRefresh.referenceId ?? null,
        previousRows:
          trackedViewType === "Mail" ? previousChecklistMetadata?.rows ?? null : null,
        previousSyncIdentity:
          trackedViewType === "Mail" ? trackedBeforeRefresh.referenceId ?? null : null,
      });
      return {
        status: "success",
        viewType: diagnosticViewType,
        checklistState,
      };
    } catch {
      return { status: "failure", reason: "state_build_failed" };
    }
  })();
  const prepare = await observeFwaMatchChecklistManualRefreshPromise(
    prepareOperation,
    FWA_MATCH_CHECKLIST_MANUAL_REFRESH_TIMEOUT_MS,
  );
  if (prepare.status === "timeout") {
    logFwaMatchChecklistManualRefresh({
      event: "prepare_timeout",
      guildId,
      messageId,
      viewType: diagnosticViewType,
      ...diagnosticContext,
      phase: "prepare",
      durationMs: Date.now() - startedAt,
      outcome: "timeout",
      applyOutcome: "not_attempted",
      reason: "pre_write_deadline",
    });
    releaseGuard();
    await followUp("Checklist refresh preparation timed out. Please try again.");
    return;
  }
  if (prepare.status === "rejected") {
    logFwaMatchChecklistManualRefresh({
      event: "prepare_failed",
      guildId,
      messageId,
      viewType: diagnosticViewType,
      ...diagnosticContext,
      phase: "prepare",
      durationMs: Date.now() - startedAt,
      outcome: "failed",
      applyOutcome: "not_attempted",
      reason: "unexpected_prepare_rejection",
    });
    releaseGuard();
    await followUp("This checklist could not be prepared for refresh. Please try again.");
    return;
  }
  if (prepare.value.status === "expired") {
    await markFwaMatchChecklistRefreshExpired(
      interaction,
      guildId,
      diagnosticViewType,
      diagnosticContext,
    );
    releaseGuard();
    await followUp("This checklist post can no longer be refreshed.");
    return;
  }
  if (prepare.value.status === "failure") {
    logFwaMatchChecklistManualRefresh({
      event: "prepare_failed",
      guildId,
      messageId,
      viewType: diagnosticViewType,
      ...diagnosticContext,
      phase: "prepare",
      durationMs: Date.now() - startedAt,
      outcome: "failed",
      applyOutcome: "not_attempted",
      reason: prepare.value.reason,
    });
    releaseGuard();
    await followUp("This checklist post could not be refreshed. Please try again.");
    return;
  }

  const { checklistState, viewType } = prepare.value;
  diagnosticContext.resolvedRows = (Array.isArray(checklistState.rows) ? checklistState.rows : [])
    .map((row) => ({ clanTag: row.clanTag, matchType: row.matchType, outcome: row.outcome }));
  const applyStartedAt = Date.now();
  const applyOperation = Promise.resolve().then(() =>
    trackedMessageService.refreshFwaMatchChecklistMessage(
      interaction.message as any,
      null,
      {
        rows: checklistState.rows,
        scopeKey: checklistState.scopeKey,
        expiresAt: checklistState.expiresAt,
        syncNumber: checklistState.syncNumber,
      },
    ),
  );
  const apply = await observeFwaMatchChecklistManualRefreshPromise(
    applyOperation,
    FWA_MATCH_CHECKLIST_MANUAL_REFRESH_TIMEOUT_MS,
    (settlement) => {
      logFwaMatchChecklistManualRefresh({
        event: settlement.status === "completed" && settlement.value
          ? "apply_completed"
          : "apply_failed",
        guildId,
        messageId,
        viewType,
        ...diagnosticContext,
        phase: "apply",
        applyOutcome: settlement.status === "completed" && settlement.value ? "updated" : "failed",
        durationMs: Date.now() - applyStartedAt,
        outcome:
          settlement.status === "completed" && settlement.value ? "updated" : "failed",
        reason: "late_settlement",
      });
      releaseGuard();
    },
  );
  if (apply.status === "timeout") {
    logFwaMatchChecklistManualRefresh({
      event: "apply_timeout",
      guildId,
      messageId,
      viewType,
      ...diagnosticContext,
      phase: "apply",
      applyOutcome: "timeout",
      durationMs: Date.now() - applyStartedAt,
      outcome: "timeout",
      reason: "write_deadline",
    });
    await followUp("Checklist refresh is still processing. Please wait before trying again.");
    return;
  }
  if (
    apply.status === "rejected" ||
    (apply.status === "completed" && !apply.value)
  ) {
    logFwaMatchChecklistManualRefresh({
      event: "apply_failed",
      guildId,
      messageId,
      viewType,
      ...diagnosticContext,
      phase: "apply",
      applyOutcome: "failed",
      durationMs: Date.now() - applyStartedAt,
      outcome: "failed",
      reason: apply.status === "rejected" ? "write_rejected" : "write_not_applied",
    });
    const trackedAfterRefresh = await observeFwaMatchChecklistManualRefreshPromise(
      Promise.resolve().then(() =>
        trackedMessageService.getActiveByMessageId(messageId),
      ),
      FWA_MATCH_CHECKLIST_MANUAL_REFRESH_TIMEOUT_MS,
    );
    if (
      trackedAfterRefresh.status === "completed" &&
      trackedAfterRefresh.value?.status !== "ACTIVE"
    ) {
      await markFwaMatchChecklistRefreshExpired(
        interaction,
        guildId,
        viewType,
        { ...diagnosticContext, applyOutcome: "expired" },
      );
      releaseGuard();
      await followUp("This checklist post can no longer be refreshed.");
      return;
    }
    releaseGuard();
    await followUp("This checklist post could not be refreshed. Please try again.");
    return;
  }

  logFwaMatchChecklistManualRefresh({
    event: "apply_completed",
    guildId,
    messageId,
    viewType,
    ...diagnosticContext,
    phase: "apply",
    applyOutcome: "updated",
    durationMs: Date.now() - applyStartedAt,
    outcome: "updated",
  });
  releaseGuard();
}

/** Purpose: expose checklist reaction logic for regression tests. */
export const addFwaMatchChecklistReactionsForTest = addFwaMatchChecklistReactions;

function extractEmojiId(emoji: string): string | null {
  const match = /^<a?:[A-Za-z0-9_]{2,32}:(\d{1,22})>$/.exec(emoji);
  return match ? match[1] ?? null : null;
}

function extractEmojiName(emoji: string): string | null {
  const match = /^<a?:([A-Za-z0-9_]{2,32}):\d{1,22}>$/.exec(emoji);
  return match ? match[1] ?? null : null;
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

function normalizeFwaMatchChecklistBadgeByTag(
  badgeByTag: Map<string, string | null>,
): Map<string, string | null> {
  const normalizedBadgeByTag = new Map<string, string | null>();
  for (const [tag, badgeEmojiInline] of badgeByTag.entries()) {
    const normalizedTag = normalizeChecklistClanTag(tag);
    if (!normalizedTag) continue;
    normalizedBadgeByTag.set(normalizedTag, badgeEmojiInline);
  }
  return normalizedBadgeByTag;
}
