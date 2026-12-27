import { runtimeLifecycle } from "../RuntimeLifecycle";
import {
  warStartupReconciliationGate,
  type WarStartupReconciliationView,
} from "../WarStartupReconciliationGate";
import { type Client } from "discord.js";
import { prisma } from "../../prisma";
import { dozzleLog } from "../../helper/dozzleLogger";
import { formatError } from "../../helper/formatError";
import { CoCService } from "../CoCService";
import { runWithCoCQueueContext } from "../CoCQueueContext";
import {
  assessFwaMatchChecklistCompletion,
  areFwaMatchChecklistRowsEqual,
  parseSyncTimeMetadata,
  parseFwaMatchChecklistMetadata,
  TRACKED_MESSAGE_FEATURE_TYPE,
  TRACKED_MESSAGE_STATUS,
  trackedMessageService,
} from "../TrackedMessageService";
import type { FwaMatchChecklistAutoRefreshTarget } from "../TrackedMessageService";
import {
  buildFwaMatchChecklistRenderStateForGuild,
  resolveFwaChecklistSyncNumberByMessageId,
} from "../FwaMatchChecklistStateService";
import {
  isMirrorPollingMode,
  resolveRuntimeEnvironment,
} from "../PollingModeService";
import { fwaMatchChecklistAutoPostService } from "./matchChecklistAutoPostService";
import type { FwaMatchChecklistAutoPostContext } from "./matchChecklistAutoPostService";
import { SYNC_CYCLE_SCHEDULE_LOOKBACK_MS } from "../SyncCycleService";

export const DEFAULT_FWA_MATCH_CHECKLIST_AUTO_POST_INTERVAL_MS = 60 * 1000;
export const FWA_MATCH_CHECKLIST_AUTO_POST_SCHEDULER_JOB_KEY =
  "fwa_match_checklist_auto_post_scheduler";
export const FWA_MATCH_CHECKLIST_AUTO_POST_SCHEDULER_DISPLAY_NAME =
  "FWA match checklist auto-post scheduler";
export const FWA_MATCH_CHECKLIST_AUTO_REFRESH_INTERVAL_MS = 15 * 60 * 1000;
/** Covers the whole war of the sync (about 23h preparation plus 24h battle day). */
export const FWA_MATCH_CHECKLIST_AUTO_REFRESH_SAFETY_WINDOW_MS = 48 * 60 * 60 * 1000;
const EXPIRED_SYNC_ROOT_CATCHUP_WINDOW_MS = FWA_MATCH_CHECKLIST_AUTO_REFRESH_SAFETY_WINDOW_MS;

type ChecklistViewType = "Mail" | "Bases";
export type FwaMatchChecklistAutoPostSchedulerStartResult =
  | { started: true }
  | { started: false; reason: "already_started" | "mirror" | "staging" };

export type FwaMatchChecklistAutoPostSchedulerCounts = {
  evaluated: number;
  due: number;
  posted: number;
  skipped: number;
  failed: number;
};

function createZeroCounts(): FwaMatchChecklistAutoPostSchedulerCounts {
  return {
    evaluated: 0,
    due: 0,
    posted: 0,
    skipped: 0,
    failed: 0,
  };
}

function resolveChecklistDueAt(syncEpochSeconds: number, viewType: ChecklistViewType): Date {
  const offsetMs = viewType === "Bases" ? 2 * 60 * 1000 : 60 * 1000;
  return new Date(syncEpochSeconds * 1000 + offsetMs);
}

function resolveChecklistFallbackExpiresAt(syncEpochSeconds: number): Date {
  return new Date(syncEpochSeconds * 1000 + 48 * 60 * 60 * 1000);
}

function isValidFutureExpiry(expiresAt: Date | null | undefined, nowMs: number): boolean {
  return (
    expiresAt instanceof Date &&
    Number.isFinite(expiresAt.getTime()) &&
    expiresAt.getTime() > nowMs
  );
}

function normalizeCatchupClanTag(value: unknown): string {
  return String(value ?? "").trim().replace(/^#/, "").toUpperCase();
}

function logAutoRefresh(input: {
  event: string;
  guildId: string;
  syncIdentity: string;
  viewType: ChecklistViewType;
  messageId: string;
  result: string;
  reason: string;
  unresolvedCount: number;
  changed: boolean | null;
}): void {
  dozzleLog.info(
    `[fwa-checklist-auto-refresh] event=${input.event} guild=${input.guildId} sync_identity=${input.syncIdentity} view_type=${input.viewType.toLowerCase()} message_id=${input.messageId} result=${input.result} reason=${input.reason} unresolved_count=${input.unresolvedCount} changed=${input.changed === null ? "unknown" : input.changed ? "true" : "false"}`,
  );
}

/** Purpose: run the active-mode FWA checklist auto-post loop without owning checklist state. */
export class FwaMatchChecklistAutoPostSchedulerService {
  private timer: ReturnType<typeof setInterval> | null = null;
  private inFlight = false;

  constructor(
    private readonly client: Client,
    private readonly intervalMs: number = DEFAULT_FWA_MATCH_CHECKLIST_AUTO_POST_INTERVAL_MS,
  ) {}

  start(): FwaMatchChecklistAutoPostSchedulerStartResult {
    const pollingMode = isMirrorPollingMode(process.env) ? "mirror" : "active";
    const runtimeEnvironment = resolveRuntimeEnvironment(process.env);
    dozzleLog.info(
      `[fwa match checklist auto-post] scheduler_start_requested interval_ms=${this.intervalMs} has_timer=${Boolean(this.timer)} polling_mode=${pollingMode} runtime=${runtimeEnvironment}`,
    );

    if (isMirrorPollingMode(process.env)) {
      dozzleLog.info(
        "[polling-mode] event=poller_skipped job=fwa_match_checklist_auto_post_scheduler mode=mirror",
      );
      return { started: false, reason: "mirror" };
    }
    if (runtimeEnvironment === "staging") {
      dozzleLog.info(
        "[polling-mode] event=poller_skipped job=fwa_match_checklist_auto_post_scheduler mode=staging",
      );
      return { started: false, reason: "staging" };
    }
    if (this.timer) {
      dozzleLog.debug(
        `[fwa match checklist auto-post] scheduler_start_skipped reason=already_started interval_ms=${this.intervalMs}`,
      );
      return { started: false, reason: "already_started" };
    }

    void runtimeLifecycle.run(() => this.runCycle()).catch((err) => {
      dozzleLog.error(
        `[fwa match checklist auto-post] immediate_cycle_failed error=${formatError(err)}`,
      );
    });
    this.timer = runtimeLifecycle.setInterval(() => {
      void runtimeLifecycle.run(() => this.runCycle()).catch((err) => {
        dozzleLog.error(
          `[fwa match checklist auto-post] interval_cycle_failed error=${formatError(err)}`,
        );
      });
    }, this.intervalMs);

    dozzleLog.info(
      `[fwa match checklist auto-post] scheduler_started interval_ms=${this.intervalMs}`,
    );
    return { started: true };
  }

  stop(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = null;
  }

  async runCycle(nowMs: number = Date.now()): Promise<FwaMatchChecklistAutoPostSchedulerCounts> {
    return runWithCoCQueueContext(
      {
        priority: "background",
        source: FWA_MATCH_CHECKLIST_AUTO_POST_SCHEDULER_JOB_KEY,
        scheduledAtMs: nowMs,
        freshnessDeadlineMs: nowMs + FWA_MATCH_CHECKLIST_AUTO_REFRESH_INTERVAL_MS,
      },
      () => this.runCycleWithQueueContext(nowMs),
    );
  }

  private async runCycleWithQueueContext(
    nowMs: number,
  ): Promise<FwaMatchChecklistAutoPostSchedulerCounts> {
    if (this.inFlight) {
      dozzleLog.debug("[fwa match checklist auto-post] cycle_skipped reason=in_flight");
      return createZeroCounts();
    }
    if (isMirrorPollingMode(process.env) || resolveRuntimeEnvironment(process.env) === "staging") {
      dozzleLog.debug(
        `[fwa match checklist auto-post] cycle_skipped reason=${isMirrorPollingMode(process.env) ? "mirror" : "staging"}`,
      );
      return createZeroCounts();
    }

    this.inFlight = true;
    try {
      const startupFence = warStartupReconciliationGate.capture();
      const syncPosts = await prisma.trackedMessage.findMany({
        where: {
          featureType: TRACKED_MESSAGE_FEATURE_TYPE.SYNC_TIME_POST as any,
          status: TRACKED_MESSAGE_STATUS.ACTIVE,
          referenceId: null,
          expiresAt: {
            gt: new Date(nowMs),
          },
        },
        orderBy: [{ createdAt: "asc" }],
        select: {
          guildId: true,
          channelId: true,
          messageId: true,
          expiresAt: true,
          metadata: true,
          createdAt: true,
        },
      });
      const catchupSyncPosts = await this.findExpiredCurrentSyncRoots(nowMs).catch((err) => {
        dozzleLog.warn(
          `[fwa match checklist auto-post] event=catchup_selection_failed error=${formatError(err)}`,
        );
        return [];
      });

      let evaluated = 0;
      let due = 0;
      let posted = 0;
      let skipped = 0;
      let failed = 0;
      const refreshContext: FwaMatchChecklistAutoPostContext = {
        cocService: new CoCService(),
        warLookupCache: new Map(),
      };

      for (const { tracked, catchup } of [
        ...syncPosts.map((tracked) => ({ tracked, catchup: false })),
        ...catchupSyncPosts.map((tracked) => ({ tracked, catchup: true })),
      ]) {
        if (!catchup && !isValidFutureExpiry(tracked.expiresAt, nowMs)) {
          const expiresAtText =
            tracked.expiresAt instanceof Date && Number.isFinite(tracked.expiresAt.getTime())
              ? tracked.expiresAt.toISOString()
              : "missing";
          skipped += 1;
          dozzleLog.info(
            `[fwa match checklist auto-post] event=skipped_expired_or_outside_window guild=${tracked.guildId} sync_message=${tracked.messageId} expires_at=${expiresAtText} now=${new Date(nowMs).toISOString()}`,
          );
          continue;
        }
        const metadata = parseSyncTimeMetadata(tracked.metadata);
        if (!metadata) {
          skipped += 1;
          dozzleLog.warn(
            `[fwa match checklist auto-post] event=skipped_invalid_sync_metadata guild=${tracked.guildId} sync_message=${tracked.messageId}`,
          );
          continue;
        }
        evaluated += 1;
        if (!startupFence.isGuildWarReconciled(tracked.guildId)) {
          skipped += 1;
          dozzleLog.debug(
            `[fwa match checklist auto-post] event=skipped_war_not_reconciled guild=${tracked.guildId} sync_message=${tracked.messageId}`,
          );
          continue;
        }

        for (const viewType of ["Mail", "Bases"] as const) {
          const dueAt = resolveChecklistDueAt(metadata.syncEpochSeconds, viewType);
          if (nowMs < dueAt.getTime()) continue;
          const fallbackExpiresAt = resolveChecklistFallbackExpiresAt(metadata.syncEpochSeconds);

          due += 1;
          dozzleLog.info(
            `[fwa match checklist auto-post] event=checklist_scheduled_due guild=${tracked.guildId} sync_message=${tracked.messageId} kind=${viewType.toLowerCase()} ${catchup ? "catchup=expired_sync_root" : `due_at=${dueAt.toISOString()} sync_epoch_seconds=${metadata.syncEpochSeconds}`}`,
          );

          const result = await fwaMatchChecklistAutoPostService
            .postForSyncTrackedMessage({
              client: this.client,
              tracked: {
                guildId: tracked.guildId,
                channelId: tracked.channelId,
                messageId: tracked.messageId,
                expiresAt: catchup ? null : tracked.expiresAt ?? null,
                fallbackExpiresAt,
                checklistDueAt: dueAt,
              },
              createdByUserId: "system",
              viewType,
              nowMs,
              context: refreshContext,
            })
            .catch((err) => {
              failed += 1;
              dozzleLog.error(
                `[fwa match checklist auto-post] event=post_cycle_failed guild=${tracked.guildId} sync_message=${tracked.messageId} kind=${viewType.toLowerCase()} error=${formatError(err)}`,
              );
              return null;
            });
          if (!result) continue;
          posted += result.posted;
          skipped += result.skipped;
          failed += result.failed;
        }

        if (!catchup && nowMs >= resolveChecklistDueAt(metadata.syncEpochSeconds, "Bases").getTime()) {
          const countdownResult = await fwaMatchChecklistAutoPostService
            .postPreparationCountdownForSync({
              client: this.client,
              tracked: {
                guildId: tracked.guildId,
                channelId: tracked.channelId,
                messageId: tracked.messageId,
                expiresAt: tracked.expiresAt ?? null,
                fallbackExpiresAt: resolveChecklistFallbackExpiresAt(metadata.syncEpochSeconds),
              },
              nowMs,
              context: refreshContext,
            })
            .catch((err) => {
              failed += 1;
              dozzleLog.error(
                `[fwa prep countdown] event=cycle_failed guild=${tracked.guildId} sync_message=${tracked.messageId} error=${formatError(err)}`,
              );
              return null;
            });
          if (countdownResult) {
            posted += countdownResult.posted;
            skipped += countdownResult.skipped;
            failed += countdownResult.failed;
          }
        }
      }

      const refreshTargets = await trackedMessageService
        .findCurrentFwaMatchChecklistAutoRefreshTargets(nowMs)
        .catch((err) => {
          dozzleLog.error(
            `[fwa-checklist-auto-refresh] event=failed result=failed reason=target_discovery error=${formatError(err)}`,
          );
          return [] as FwaMatchChecklistAutoRefreshTarget[];
        });
      await this.refreshCurrentSyncChecklists({
        startupFence,
        refreshTargets,
        nowMs,
        context: refreshContext,
      });

      dozzleLog.debug(
        `[fwa match checklist auto-post] cycle_complete evaluated=${evaluated} due=${due} posted=${posted} skipped=${skipped} failed=${failed}`,
      );
      return { evaluated, due, posted, skipped, failed };
    } catch (err) {
      dozzleLog.error(
        `[fwa match checklist auto-post] cycle_failed error=${formatError(err)}`,
      );
      throw err;
    } finally {
      this.inFlight = false;
    }
  }

  /** Purpose: recover due posts from an expired root only while its exact cycle remains current. */
  private async findExpiredCurrentSyncRoots(nowMs: number): Promise<Array<{
    guildId: string;
    channelId: string;
    messageId: string;
    expiresAt: Date | null;
    metadata: unknown;
  }>> {
    const now = new Date(nowMs);
    const roots = await prisma.trackedMessage.findMany({
      where: {
        featureType: TRACKED_MESSAGE_FEATURE_TYPE.SYNC_TIME_POST as any,
        status: { in: [TRACKED_MESSAGE_STATUS.ACTIVE, TRACKED_MESSAGE_STATUS.EXPIRED] },
        referenceId: null,
        expiresAt: {
          gt: new Date(nowMs - EXPIRED_SYNC_ROOT_CATCHUP_WINDOW_MS),
          lte: now,
        },
        createdAt: { lte: now },
      },
      orderBy: [{ createdAt: "desc" }, { messageId: "desc" }],
      take: 1000,
      select: {
        guildId: true,
        channelId: true,
        messageId: true,
        expiresAt: true,
        metadata: true,
      },
    });
    const parsedRoots = roots.flatMap((root) => {
      const metadata = parseSyncTimeMetadata(root.metadata);
      if (
        !metadata ||
        !(root.expiresAt instanceof Date) ||
        !Number.isFinite(root.expiresAt.getTime()) ||
        root.expiresAt.getTime() > nowMs ||
        root.expiresAt.getTime() <= nowMs - EXPIRED_SYNC_ROOT_CATCHUP_WINDOW_MS ||
        nowMs < resolveChecklistDueAt(metadata.syncEpochSeconds, "Bases").getTime() ||
        nowMs >= metadata.syncEpochSeconds * 1000 + EXPIRED_SYNC_ROOT_CATCHUP_WINDOW_MS
      ) return [];
      return [{ ...root, metadata, syncEpochSeconds: metadata.syncEpochSeconds }];
    });
    if (parsedRoots.length === 0) return [];

    const guildIds = [...new Set(parsedRoots.map((root) => root.guildId))];
    const allRoots = await prisma.trackedMessage.findMany({
      where: {
        guildId: { in: guildIds },
        featureType: TRACKED_MESSAGE_FEATURE_TYPE.SYNC_TIME_POST as any,
        status: {
          in: [
            TRACKED_MESSAGE_STATUS.ACTIVE,
            TRACKED_MESSAGE_STATUS.EXPIRED,
            TRACKED_MESSAGE_STATUS.COMPLETED,
            TRACKED_MESSAGE_STATUS.REPLACED,
            TRACKED_MESSAGE_STATUS.DELETED,
          ],
        },
        referenceId: null,
        createdAt: { lte: now },
      },
      orderBy: [{ createdAt: "desc" }, { messageId: "desc" }],
      take: 2000,
      select: { guildId: true, messageId: true },
    });
    const latestRootByGuild = new Map<string, string>();
    for (const root of allRoots) {
      if (latestRootByGuild.has(root.guildId)) continue;
      latestRootByGuild.set(root.guildId, root.messageId);
    }

    const provenRoots = [] as typeof parsedRoots;
    for (const root of parsedRoots) {
      if (latestRootByGuild.get(root.guildId) !== root.messageId) continue;
      const syncNumber = await resolveFwaChecklistSyncNumberByMessageId(root.guildId, root.messageId);
      if (!syncNumber) {
        if (await this.hasUnnumberedCurrentPreparationEvidence(root, nowMs)) {
          provenRoots.push(root);
        }
        continue;
      }
      const participantTags = root.metadata.clans
        .map((clan) => normalizeCatchupClanTag(clan.clanTag))
        .filter(Boolean);
      const currentWars = await prisma.currentWar.findMany({
        where: {
          guildId: root.guildId,
          clanTag: { in: participantTags.map((tag) => `#${tag}`) },
          syncNumber,
          state: { in: ["preparation", "inWar"] },
          warId: { not: null },
          startTime: { not: null },
          opponentTag: { not: null },
        },
        select: { guildId: true, clanTag: true, syncNumber: true, state: true, warId: true, startTime: true, opponentTag: true },
        take: 1000,
      });
      const hasIdentifiedCurrentWar = currentWars.some((war) =>
        war.guildId === root.guildId &&
        participantTags.includes(normalizeCatchupClanTag(war.clanTag)) &&
        Number(war.syncNumber) === syncNumber &&
        (war.state === "preparation" || war.state === "inWar") &&
        war.warId !== null && war.warId !== undefined &&
        war.startTime instanceof Date && Number.isFinite(war.startTime.getTime()) &&
        Boolean(normalizeCatchupClanTag(war.opponentTag)),
      );
      if (hasIdentifiedCurrentWar) provenRoots.push(root);
    }
    return provenRoots;
  }

  /** Purpose: prove an unnumbered preparation belongs to its exact pending sync boundary without creating a cycle. */
  private async hasUnnumberedCurrentPreparationEvidence(
    root: {
      guildId: string;
      messageId: string;
      metadata: NonNullable<ReturnType<typeof parseSyncTimeMetadata>>;
    },
    nowMs: number,
  ): Promise<boolean> {
    const syncTimeMs = root.metadata.syncEpochSeconds * 1000;
    const metadataTimeMs = Date.parse(root.metadata.syncTimeIso);
    if (
      !Number.isFinite(metadataTimeMs) ||
      metadataTimeMs !== syncTimeMs ||
      nowMs < syncTimeMs
    ) return false;

    const exactSchedules = await prisma.scheduledSyncPost.findMany({
      where: { guildId: root.guildId, syncTime: new Date(syncTimeMs) },
      select: { id: true, syncTime: true, status: true, publishedMessageId: true },
      take: 2,
    });
    if (
      exactSchedules.length !== 1 ||
      exactSchedules[0]!.syncTime.getTime() !== syncTimeMs ||
      exactSchedules[0]!.status !== "PENDING" ||
      exactSchedules[0]!.publishedMessageId !== null
    ) return false;
    const schedule = exactSchedules[0]!;

    const cycleEvidence = await prisma.syncCycle.findMany({
      where: {
        guildId: root.guildId,
        OR: [{ syncTime: schedule.syncTime }, { scheduledSyncPostId: schedule.id }],
      },
      select: { id: true },
      take: 1,
    });
    if (cycleEvidence.length > 0) return false;

    const participantTags = root.metadata.clans
      .map((clan) => normalizeCatchupClanTag(clan.clanTag))
      .filter(Boolean);
    const currentWars = await prisma.currentWar.findMany({
      where: {
        guildId: root.guildId,
        clanTag: { in: participantTags.map((tag) => `#${tag}`) },
      },
      select: {
        clanTag: true,
        state: true,
        warId: true,
        syncNumber: true,
        syncNum: true,
        matchType: true,
        prepStartTime: true,
        startTime: true,
        opponentTag: true,
      },
      take: 1000,
    });
    if (currentWars.some((war) => war.state === "preparation" && !(war.prepStartTime instanceof Date))) {
      return false;
    }

    const preparationWindowEndMs = syncTimeMs + SYNC_CYCLE_SCHEDULE_LOOKBACK_MS;
    const matchingPreparations = currentWars.filter((war) =>
      participantTags.includes(normalizeCatchupClanTag(war.clanTag)) &&
      war.prepStartTime instanceof Date &&
      Number.isFinite(war.prepStartTime.getTime()) &&
      war.prepStartTime.getTime() >= syncTimeMs &&
      war.prepStartTime.getTime() <= Math.min(preparationWindowEndMs, nowMs),
    );
    if (
      matchingPreparations.length !== participantTags.length ||
      new Set(matchingPreparations.map((war) => normalizeCatchupClanTag(war.clanTag))).size !== participantTags.length ||
      matchingPreparations.some((war) =>
        war.state !== "preparation" ||
        war.syncNumber !== null ||
        war.syncNum !== null ||
        war.matchType !== null ||
        !Number.isSafeInteger(war.warId) ||
        Number(war.warId) <= 0 ||
        !(war.startTime instanceof Date) ||
        !Number.isFinite(war.startTime.getTime()) ||
        war.startTime.getTime() <= war.prepStartTime!.getTime() ||
        nowMs >= war.startTime.getTime() ||
        !normalizeCatchupClanTag(war.opponentTag)
      ) ||
      new Set(matchingPreparations.map((war) => Number(war.warId))).size !== matchingPreparations.length
    ) return false;

    const competingSchedules = await prisma.scheduledSyncPost.findMany({
      where: {
        guildId: root.guildId,
        syncTime: { gt: schedule.syncTime, lte: new Date(nowMs) },
      },
      select: { id: true, syncTime: true, status: true },
      take: 1,
    });
    return competingSchedules.length === 0;
  }

  /** Purpose: refresh only due, current-sync checklist posts and isolate each view's failures. */
  private async refreshCurrentSyncChecklists(params: {
    startupFence: WarStartupReconciliationView;
    refreshTargets: FwaMatchChecklistAutoRefreshTarget[];
    nowMs: number;
    context: FwaMatchChecklistAutoPostContext;
  }): Promise<void> {
    for (const target of params.refreshTargets) {
      const guildId = target.guildId;
      const syncIdentity = target.syncIdentity;
      const safetyCutoffAtMs =
        target.syncEpochSeconds * 1000 + FWA_MATCH_CHECKLIST_AUTO_REFRESH_SAFETY_WINDOW_MS;
      const targetMetadata = parseFwaMatchChecklistMetadata(target.metadata);
      if (
        !targetMetadata?.kind ||
        targetMetadata.kind === "prep_countdown" ||
        !isValidFutureExpiry(target.expiresAt, params.nowMs)
      ) continue;
      const viewType = targetMetadata.kind === "bases_checklist" ? "Bases" : "Mail";
      // Hold back only the rows whose war this process has not re-read yet. One unreadable clan
      // must not stop every other row in the guild from refreshing.
      const isHeld = (clanTag: string) => !params.startupFence.isWarReconciled(clanTag, guildId);
      if (targetMetadata.rows.every((row) => isHeld(row.clanTag))) {
        dozzleLog.debug(
          `[fwa-checklist-auto-refresh] event=skipped guild=${guildId} sync_identity=${syncIdentity} view_type=${viewType.toLowerCase()} message_id=${target.messageId} reason=war_not_reconciled`,
        );
        continue;
      }

        const claim = await trackedMessageService
          .claimFwaMatchChecklistAutoRefresh({
            messageId: target.messageId,
            nowMs: params.nowMs,
            safetyCutoffAtMs,
            intervalMs: FWA_MATCH_CHECKLIST_AUTO_REFRESH_INTERVAL_MS,
            syncEpochMs: target.syncEpochSeconds * 1000,
          })
          .catch((err) => {
            dozzleLog.error(
              `[fwa-checklist-auto-refresh] event=failed guild=${guildId} sync_identity=${syncIdentity} view_type=${viewType.toLowerCase()} message_id=${target.messageId} reason=claim error=${formatError(err)}`,
            );
            return null;
          });
        if (!claim || !claim.claimed || !claim.claimToken || !claim.metadata) {
          continue;
        }

        let state;
        try {
          state = await buildFwaMatchChecklistRenderStateForGuild({
            cocService: params.context.cocService as CoCService,
            guildId,
            client: this.client,
            warLookupCache: params.context.warLookupCache,
            viewType,
            syncMessageId: syncIdentity,
            previousRows: viewType === "Mail" ? claim.metadata.rows : undefined,
            previousSyncIdentity: viewType === "Mail" ? syncIdentity : undefined,
            nowMs: params.nowMs,
          });
        } catch (err) {
          logAutoRefresh({
            event: "failed",
            guildId,
            syncIdentity,
            viewType,
            messageId: target.messageId,
            result: "failed",
            reason: "state_build",
            unresolvedCount: 0,
            changed: null,
          });
          dozzleLog.error(
            `[fwa-checklist-auto-refresh] event=failed guild=${guildId} sync_identity=${syncIdentity} view_type=${viewType.toLowerCase()} message_id=${target.messageId} reason=state_build_error error=${formatError(err)}`,
          );
          continue;
        }

        const previousRows = new Map(claim.metadata.rows.map((row) => [row.clanTag, row]));
        let heldRows = 0;
        state = {
          ...state,
          rows: state.rows.flatMap((row) => {
            if (!isHeld(row.clanTag)) return [row];
            heldRows += 1;
            const previous = previousRows.get(row.clanTag);
            return previous ? [previous] : [];
          }),
        };

        const assessed = assessFwaMatchChecklistCompletion({
          rows: state.rows,
          expectedTrackedClanTags: state.expectedTrackedClanTags,
          viewType,
          syncEpochMs: target.syncEpochSeconds * 1000,
        });
        const completion = heldRows
          ? { ...assessed, complete: false, reason: "war_not_reconciled" }
          : assessed;
        const changed =
          !areFwaMatchChecklistRowsEqual(claim.metadata.rows, state.rows) ||
          (claim.metadata.scopeKey ?? null) !== state.scopeKey ||
          (state.syncNumber != null && (claim.metadata.syncNumber ?? null) !== state.syncNumber);
        if (!changed) {
          const finalized = await trackedMessageService
            .finalizeFwaMatchChecklistAutoRefresh({
              messageId: target.messageId,
              claimToken: claim.claimToken,
              expectedTrackedClanTags: state.expectedTrackedClanTags,
              completedAtIso: completion.complete ? new Date(params.nowMs).toISOString() : null,
            })
            .catch(() => false);
          logAutoRefresh({
            event: completion.complete ? "completed" : "unchanged",
            guildId,
            syncIdentity,
            viewType,
            messageId: target.messageId,
            result: finalized ? "success" : "concurrent",
            reason: completion.complete ? "view_rows_resolved" : completion.reason,
            unresolvedCount: completion.unresolvedCount,
            changed: false,
          });
          continue;
        }

        let message: any = null;
        try {
          const channel = await this.client.channels.fetch(target.channelId);
          message = await (channel as any)?.messages?.fetch?.(target.messageId);
          if (!message) throw new Error("Checklist message was not found.");
        } catch (err) {
          const code = (err as { code?: number } | null | undefined)?.code;
          const unknownMessage = code === 10008;
          if (unknownMessage) {
            await trackedMessageService.markMessageDeleted(target.messageId).catch(() => undefined);
          }
          logAutoRefresh({
            event: unknownMessage ? "skipped" : "failed",
            guildId,
            syncIdentity,
            viewType,
            messageId: target.messageId,
            result: unknownMessage ? "skipped" : "failed",
            reason: unknownMessage ? "unknown_message" : "message_fetch",
            unresolvedCount: completion.unresolvedCount,
            changed: true,
          });
          continue;
        }

        const refreshed = await trackedMessageService
          .refreshFwaMatchChecklistMessage(message, null, {
            rows: state.rows,
            scopeKey: state.scopeKey,
            expectedTrackedClanTags: state.expectedTrackedClanTags,
            syncNumber: state.syncNumber,
            automatic: true,
            autoRefreshClaimToken: claim.claimToken,
            autoRefreshCompletedAtIso: completion.complete
              ? new Date(params.nowMs).toISOString()
              : null,
          })
          .catch((err) => {
            dozzleLog.error(
              `[fwa-checklist-auto-refresh] event=failed guild=${guildId} sync_identity=${syncIdentity} view_type=${viewType.toLowerCase()} message_id=${target.messageId} reason=refresh error=${formatError(err)}`,
            );
            return false;
          });
        if (!refreshed) {
          logAutoRefresh({
            event: "failed",
            guildId,
            syncIdentity,
            viewType,
            messageId: target.messageId,
            result: "failed",
            reason: "refresh",
            unresolvedCount: completion.unresolvedCount,
            changed: true,
          });
          continue;
        }
        const finalized = await trackedMessageService
          .finalizeFwaMatchChecklistAutoRefresh({
            messageId: target.messageId,
            claimToken: claim.claimToken,
            expectedTrackedClanTags: state.expectedTrackedClanTags,
            completedAtIso: completion.complete ? new Date(params.nowMs).toISOString() : null,
          })
          .catch(() => false);
        logAutoRefresh({
          event: completion.complete ? "completed" : "refreshed",
          guildId,
          syncIdentity,
          viewType,
          messageId: target.messageId,
          result: finalized ? "success" : "concurrent",
          reason: completion.complete ? "view_rows_resolved" : "typed_state_changed",
          unresolvedCount: completion.unresolvedCount,
          changed: true,
        });
    }
  }
}
