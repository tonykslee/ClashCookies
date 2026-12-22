import { scoreFwaLineupSimilarity } from "../helper/fwaLineupSimilarity";
import { COMPO_ROSTER_SIZE } from "../helper/compoRosterScoring";
import { CompoOperationalReferenceService } from "./CompoOperationalReferenceService";
import { platformGuildAccess } from "./PlatformGuildAccess";
import { ChannelType, type Client } from "discord.js";
import { formatError } from "../helper/formatError";
import {
  isCompoActualStateProjectionComplete,
  projectCompoActualStateView,
} from "../helper/compoActualStateView";
import { dozzleLog } from "../helper/dozzleLogger";
import { prisma } from "../prisma";
import {
  clanGoalService,
  evaluateSyncZeroDeviationGoal,
  getClanGoalRoutingConfig,
  logClanGoalOutcome,
  resolveClanGoalDestination,
} from "./ClanGoalService";
import {
  botLogChannelService,
  type BotLogChannelService,
} from "./BotLogChannelService";
import {
  loadCompoActualStateContext,
  projectCompoActualStateReadiness,
  type CompoActualStateContext,
} from "./CompoActualStateService";
import { listFillerAccountTagsForGuild } from "./FillerAccountService";
import { normalizePlayerTag } from "./PlayerLinkService";
import { normalizeTag } from "./war-events/core";
import { serializeSyncCompositionCapture } from "../helper/syncCompositionCapture";
import {
  claimSyncEvent,
  isSyncEventReservationExpired,
  markSyncEventDelivered,
  releaseSyncEvent,
  syncEventKey,
  syncEventPayloadStatus,
} from "./SyncEventDeliveryService";

export const SYNC_ZERO_DEVIATION_EVENT_TYPE =
  "clan_goal:SYNC_ZERO_DEVIATION" as const;
export const SYNC_CLAN_READINESS_ALGORITHM_VERSION = "compo-actual:auto:v1";
export const SYNC_BOUNDARY_CAPTURE_GRACE_MS = 5 * 15_000;
export const SYNC_CAPTURE_CANDIDATE_WINDOW_MS = 2 * SYNC_BOUNDARY_CAPTURE_GRACE_MS;
export const SYNC_GOAL_RECONCILIATION_WINDOW_MS = 24 * 60 * 60 * 1000;
export const SYNC_GOAL_RECONCILIATION_LIMIT = 100;
export const SYNC_GOAL_CAPTURE_LIMIT = 100;

export type SyncClanGoalClock = () => Date;

type SyncScheduleCandidate = {
  id: string;
  guildId: string;
  syncTime: Date;
  status: string;
};

type SyncSnapshotCandidate = {
  id: string;
  guildId: string;
  syncTime: Date;
  clanTag: string;
  clanName: string | null;
  memberCount: number;
  unresolvedWeightCount: number;
  deviationScore: number | null;
  projectionComplete: boolean;
  sourceSyncedAt: Date | null;
};

type SyncEventCandidate = {
  guildId: string;
  syncTime: Date;
  clanTag: string;
  eventType: string;
  createdAt: Date;
  payload: unknown;
};

export type SyncClanGoalCycleSummary = {
  tracked: number;
  captured: number;
  complete: number;
  zero: number;
  incomplete: number;
  stale: number;
  candidates: number;
  qualified: number;
  delivered: number;
  skipped: number;
  failed: number;
  membershipRowsAttempted: number;
  membershipRowsCaptured: number;
  membershipCaptureFailures: number;
};

function zeroSummary(): SyncClanGoalCycleSummary {
  return {
    tracked: 0,
    captured: 0,
    complete: 0,
    zero: 0,
    incomplete: 0,
    stale: 0,
    candidates: 0,
    qualified: 0,
    delivered: 0,
    skipped: 0,
    failed: 0,
    membershipRowsAttempted: 0,
    membershipRowsCaptured: 0,
    membershipCaptureFailures: 0,
  };
}

function isFiniteDate(value: Date | null | undefined): value is Date {
  return value instanceof Date && Number.isFinite(value.getTime());
}

type ReadinessProjectionMap = ReadonlyMap<string, ReturnType<typeof projectCompoActualStateView>>;

type ReadinessProjectionObservation = {
  projectionMap: ReadinessProjectionMap;
};

function observeReadinessProjection(input: {
  context: CompoActualStateContext;
  guildId: string;
  syncTime: Date;
}): ReadinessProjectionObservation {
  const observation: ReadinessProjectionObservation = { projectionMap: new Map() };
  void projectCompoActualStateReadiness(input.context).then(
    (projectionMap) => {
      observation.projectionMap = projectionMap;
    },
    (error) => {
      dozzleLog.warn(
        `[sync-clan-goals] event=display_readiness_projection outcome=unavailable reason=failure guild_id=${input.guildId} sync_identity=${input.syncTime.toISOString()} error=${formatError(error)}`,
      );
    },
  );
  return observation;
}

function isSupportedDestination(channel: any, guildId: string): boolean {
  if (!channel || typeof channel.isTextBased !== "function" || !channel.isTextBased()) {
    return false;
  }
  if (
    channel.type !== undefined &&
    channel.type !== ChannelType.GuildText &&
    channel.type !== ChannelType.GuildAnnouncement &&
    channel.type !== ChannelType.PublicThread &&
    channel.type !== ChannelType.PrivateThread
  ) {
    return false;
  }
  const channelGuildId = String(channel.guildId ?? "").trim();
  return !channelGuildId || channelGuildId === guildId;
}

/** Purpose: convert the canonical ACTUAL context into immutable sync facts using the shared projection. */
export function buildSyncClanReadinessSnapshotRows(input: {
  guildId: string;
  syncTime: Date;
  scheduledSyncPostId?: string | null;
  context: CompoActualStateContext;
  fillerTags?: readonly string[];
  fillerCaptureComplete?: boolean;
  readinessProjections: ReadonlyMap<string, ReturnType<typeof projectCompoActualStateView>>;
}): Array<{
  guildId: string;
  syncTime: Date;
  clanTag: string;
  clanName: string;
  memberCount: number;
  unresolvedWeightCount: number;
  deviationScore: number | null;
  projectionComplete: boolean;
  sourceSyncedAt: Date | null;
  algorithmVersion: string;
  scheduledSyncPostId: string | null;
  fillerCaptureComplete: boolean;
  fillerPlayerTags: string[];
  compositionCapture: string;
}> {
  const fillerCaptureComplete = input.fillerCaptureComplete === true;
  const normalizedFillerTags = [...new Set(
    (input.fillerTags ?? [])
      .map((tag) => normalizePlayerTag(tag))
      .filter(Boolean),
  )].sort((left, right) => left.localeCompare(right));

  return input.context.clans.map((clan) => {
    const projection = projectCompoActualStateView({
      view: "auto",
      base: clan.base,
      heatMapRefs: input.context.heatMapRefs,
    });
    const projectionComplete =
      isCompoActualStateProjectionComplete(projection) &&
      projection.selectedHeatMapRef !== null;
    const deviationScore = Number.isFinite(Number(projection.deviationScore))
      ? Number(projection.deviationScore)
      : null;
    const readinessProjection = input.readinessProjections.get(clan.clanTag);
    const retrospectiveDeviationScore =
      typeof readinessProjection?.deviationScore === "number" &&
      Number.isFinite(readinessProjection.deviationScore)
        ? readinessProjection.deviationScore
        : null;
    const memberTags = new Set(
      clan.members
        .map((member) => normalizePlayerTag(member.playerTag))
        .filter(Boolean),
    );
    return {
      guildId: input.guildId,
      syncTime: input.syncTime,
      clanTag: normalizeTag(clan.clanTag),
      clanName: clan.clanName,
      memberCount: projection.memberCount,
      unresolvedWeightCount: projection.unresolvedWeightCount,
      deviationScore,
      projectionComplete,
      sourceSyncedAt: isFiniteDate(clan.sourceSyncedAt)
        ? clan.sourceSyncedAt
        : isFiniteDate(input.context.latestSourceSyncedAt)
          ? input.context.latestSourceSyncedAt
          : null,
      algorithmVersion: SYNC_CLAN_READINESS_ALGORITHM_VERSION,
      scheduledSyncPostId: input.scheduledSyncPostId ?? null,
      fillerCaptureComplete,
      fillerPlayerTags: fillerCaptureComplete
        ? normalizedFillerTags.filter((tag) => memberTags.has(tag))
        : [],
      compositionCapture: serializeSyncCompositionCapture(
        clan, retrospectiveDeviationScore,
        null,
      ),
    };
  });
}

/** Purpose: normalize ACTUAL physical clan membership into immutable sync-boundary facts. */
export function buildSyncClanMemberSnapshotRows(input: {
  guildId: string;
  syncTime: Date;
  context: CompoActualStateContext;
}): Array<{
  guildId: string;
  syncTime: Date;
  clanTag: string;
  playerTag: string;
}> {
  const rowsByIdentity = new Map<string, {
    guildId: string;
    syncTime: Date;
    clanTag: string;
    playerTag: string;
  }>();
  const syncIdentity = input.syncTime.toISOString();

  for (const clan of input.context.clans) {
    const clanTag = normalizeTag(clan.clanTag);
    if (!clanTag) continue;
    for (const member of clan.members) {
      const playerTag = normalizePlayerTag(member.playerTag);
      if (!playerTag) continue;
      const identity = `${input.guildId}\u0000${syncIdentity}\u0000${clanTag}\u0000${playerTag}`;
      rowsByIdentity.set(identity, {
        guildId: input.guildId,
        syncTime: input.syncTime,
        clanTag,
        playerTag,
      });
    }
  }

  return [...rowsByIdentity.values()].sort((left, right) =>
    left.clanTag.localeCompare(right.clanTag) || left.playerTag.localeCompare(right.playerTag),
  );
}

const SIMILARITY_BUDGET_MS = 1_000;
const CORE_WRITE_RESERVE_MS = 15_000;
type ReadinessRow = ReturnType<typeof buildSyncClanReadinessSnapshotRows>[number];

export class SyncClanGoalService {
  private referenceLoading = false;

  constructor(
    private readonly client: Client,
    private readonly botLogChannels: BotLogChannelService = botLogChannelService,
    private readonly clock: SyncClanGoalClock = () => new Date(),
  ) {}

  /** Enrich only already accepted rows. A timeout must never invalidate core capture. */
  private async enrichSimilarity(
    candidates: Map<ReadinessRow, CompoActualStateContext["clans"][number]>,
    earliestDeadline: number,
  ): Promise<void> {
    if (!candidates.size || this.referenceLoading) return;
    const now = this.clock();
    const cutoff = earliestDeadline - CORE_WRITE_RESERVE_MS;
    if (now.getTime() + SIMILARITY_BUDGET_MS > cutoff) return;

    const controller = new AbortController();
    const end = performance.now() + SIMILARITY_BUDGET_MS;
    const expired = () => performance.now() >= end || this.clock().getTime() >= cutoff;
    const timeout = setTimeout(() => controller.abort(), SIMILARITY_BUDGET_MS);
    try {
      const service = new CompoOperationalReferenceService({ now: () => now, signal: controller.signal });
      this.referenceLoading = true;
      // A pending database read cannot be cancelled. Do not overlap it with a later cycle.
      const loading = Promise.resolve().then(() => service.load()).finally(() => { this.referenceLoading = false; });
      const reference = await Promise.race([
        loading,
        new Promise<null>((resolve) => controller.signal.addEventListener("abort", () => resolve(null), { once: true })),
      ]);
      if (reference?.status !== "ELIGIBLE") return;
      for (const [row, clan] of candidates) {
        if (expired()) break;
        const score = scoreFwaLineupSimilarity(clan, reference.population, row.syncTime);
        if (score && !expired()) {
          row.compositionCapture = JSON.stringify({ ...JSON.parse(row.compositionCapture), fwaLineupSimilarity: score });
        }
      }
    } catch (error) {
      dozzleLog.error(`[sync-clan-goals] event=similarity_capture outcome=failure error=${formatError(error)}`);
    } finally {
      clearTimeout(timeout);
      controller.abort();
    }
  }

  /** Purpose: capture due sync boundaries and reconcile recent immutable snapshots in one bounded poll phase. */
  async runCycle(now?: Date): Promise<SyncClanGoalCycleSummary> {
    const summary = zeroSummary();
    const captureNow = now ? new Date(now) : this.clock();
    const scheduleModel = (prisma as any).scheduledSyncPost;
    const snapshotModel = (prisma as any).syncClanReadinessSnapshot;
    const eventModel = (prisma as any).syncEvent;
    const memberSnapshotModel = (prisma as any).syncClanMemberSnapshot;
    if (
      !scheduleModel?.findMany ||
      !snapshotModel?.findMany ||
      !snapshotModel?.createMany ||
      !eventModel?.findMany
    ) {
      return summary;
    }

    const captureCandidates = (await scheduleModel.findMany({
      where: {
        syncTime: {
          lte: captureNow,
          gte: new Date(captureNow.getTime() - SYNC_CAPTURE_CANDIDATE_WINDOW_MS),
        },
        status: { notIn: ["CANCELLED", "REPLACED"] },
      },
      orderBy: { syncTime: "asc" },
      take: SYNC_GOAL_CAPTURE_LIMIT,
      select: { id: true, guildId: true, syncTime: true, status: true },
    })) as SyncScheduleCandidate[];

    const contexts = new Map<string, Promise<CompoActualStateContext>>();
    const readinessProjections = new Map<string, ReadinessProjectionObservation>();
    const fillerTagsByBoundary = new Map<string, Promise<string[]>>();
    const rowsByBoundary = new Map<string, {
      syncTime: Date;
      context: CompoActualStateContext;
      readinessRows: ReturnType<typeof buildSyncClanReadinessSnapshotRows> | null;
      membershipRows: ReturnType<typeof buildSyncClanMemberSnapshotRows>;
    }>();
    const activeCaptureCandidates = captureCandidates.filter((schedule) =>
      schedule.status !== "CANCELLED" && schedule.status !== "REPLACED",
    );
    for (const schedule of activeCaptureCandidates) {
      const ageMs = captureNow.getTime() - schedule.syncTime.getTime();
      if (ageMs > SYNC_BOUNDARY_CAPTURE_GRACE_MS) {
        summary.stale += 1;
        continue;
      }
      const contextKey = `${schedule.guildId}|${schedule.syncTime.toISOString()}`;
      let contextPromise = contexts.get(contextKey);
      if (!contextPromise) {
        contextPromise = loadCompoActualStateContext(schedule.guildId);
        contexts.set(contextKey, contextPromise);
      }
      try {
        const context = await contextPromise;
        let readinessObservation = readinessProjections.get(contextKey);
        if (!readinessObservation) {
          readinessObservation = observeReadinessProjection({
            context,
            guildId: schedule.guildId,
            syncTime: schedule.syncTime,
          });
          readinessProjections.set(contextKey, readinessObservation);
        }
        const freshnessNow = this.clock();
        if (freshnessNow.getTime() - schedule.syncTime.getTime() > SYNC_BOUNDARY_CAPTURE_GRACE_MS) {
          summary.stale += 1;
          continue;
        }
        const boundary = rowsByBoundary.get(contextKey) ?? {
          syncTime: schedule.syncTime,
          context,
          readinessRows: null,
          membershipRows: buildSyncClanMemberSnapshotRows({
            guildId: schedule.guildId,
            syncTime: schedule.syncTime,
            context,
          }),
        };
        rowsByBoundary.set(contextKey, boundary);
        let fillerTagsPromise = fillerTagsByBoundary.get(contextKey);
        if (!fillerTagsPromise) {
          fillerTagsPromise = listFillerAccountTagsForGuild({ guildId: schedule.guildId });
          fillerTagsByBoundary.set(contextKey, fillerTagsPromise);
        }
        let fillerTags: string[] = [];
        let fillerCaptureComplete = false;
        try {
          fillerTags = await fillerTagsPromise;
          fillerCaptureComplete = true;
        } catch (error) {
          dozzleLog.error(
            `[sync-clan-goals] event=filler_registry_capture outcome=failure guild_id=${schedule.guildId} sync_identity=${schedule.syncTime.toISOString()} error=${formatError(error)}`,
          );
        }
        const postFillerFreshnessNow = this.clock();
        if (postFillerFreshnessNow.getTime() - schedule.syncTime.getTime() > SYNC_BOUNDARY_CAPTURE_GRACE_MS) {
          summary.stale += 1;
          continue;
        }
        const rows = buildSyncClanReadinessSnapshotRows({
          guildId: schedule.guildId,
          syncTime: schedule.syncTime,
          scheduledSyncPostId: schedule.id,
          context,
          readinessProjections: readinessObservation.projectionMap,
          fillerTags,
          fillerCaptureComplete,
        });
        summary.tracked += rows.length;
        for (const row of rows) {
          const evaluation = evaluateSyncZeroDeviationGoal(row);
          if (evaluation.qualified) summary.zero += 1;
          else summary.incomplete += 1;
          if (row.projectionComplete) summary.complete += 1;
        }
        boundary.readinessRows = rows;
      } catch (error) {
        dozzleLog.error(
          `[sync-clan-goals] event=readiness_capture outcome=failure guild_id=${schedule.guildId} sync_identity=${schedule.syncTime.toISOString()} error=${formatError(error)}`,
        );
      }
    }

    const rowsToCreate: ReturnType<typeof buildSyncClanReadinessSnapshotRows> = [];
    const membershipRowsToCreate: ReturnType<typeof buildSyncClanMemberSnapshotRows> = [];
    const candidates = new Map<ReadinessRow, CompoActualStateContext["clans"][number]>();
    let earliestDeadline = Infinity;
    for (const boundary of rowsByBoundary.values()) {
      const freshnessNow = this.clock();
      if (freshnessNow.getTime() - boundary.syncTime.getTime() > SYNC_BOUNDARY_CAPTURE_GRACE_MS) {
        summary.stale += 1;
        continue;
      }
      earliestDeadline = Math.min(earliestDeadline, boundary.syncTime.getTime() + SYNC_BOUNDARY_CAPTURE_GRACE_MS);
      boundary.readinessRows?.forEach((row, index) => {
        rowsToCreate.push(row);
        const clan = boundary.context.clans[index];
        if (clan.base.rosterCoverage === "complete" && clan.members.length === COMPO_ROSTER_SIZE) {
          candidates.set(row, clan);
        }
      });
      membershipRowsToCreate.push(...boundary.membershipRows);
    }

    await this.enrichSimilarity(candidates, earliestDeadline);

    if (membershipRowsToCreate.length > 0) {
      summary.membershipRowsAttempted = membershipRowsToCreate.length;
      if (memberSnapshotModel?.createMany) {
        try {
          const result = await memberSnapshotModel.createMany({
            data: membershipRowsToCreate,
            skipDuplicates: true,
          });
          summary.membershipRowsCaptured = Number(result?.count ?? 0);
          const captureLog = summary.membershipRowsCaptured > 0 ? dozzleLog.info : dozzleLog.debug;
          captureLog(
            `[sync-clan-goals] event=membership_capture outcome=success attempted=${summary.membershipRowsAttempted} captured=${summary.membershipRowsCaptured} stale=${summary.stale}`,
          );
        } catch (error) {
          summary.membershipCaptureFailures += 1;
          dozzleLog.error(
            `[sync-clan-goals] event=membership_capture outcome=failure attempted=${summary.membershipRowsAttempted} guild_sync_boundaries=${rowsByBoundary.size} error=${formatError(error)}`,
          );
        }
      } else {
        dozzleLog.debug(
          `[sync-clan-goals] event=membership_capture outcome=skip reason=model_unavailable attempted=${summary.membershipRowsAttempted}`,
        );
      }
    }

    if (rowsToCreate.length > 0) {
      try {
        const result = await snapshotModel.createMany({
          data: rowsToCreate,
          skipDuplicates: true,
        });
        summary.captured = Number(result?.count ?? 0);
        const captureLog = summary.captured > 0 ? dozzleLog.info : dozzleLog.debug;
        captureLog(
          `[sync-clan-goals] event=readiness_capture outcome=success tracked=${summary.tracked} captured=${summary.captured} complete=${summary.complete} zero=${summary.zero} incomplete=${summary.incomplete} stale=${summary.stale}`,
        );
      } catch (error) {
        dozzleLog.error(
          `[sync-clan-goals] event=readiness_capture outcome=failure rows=${rowsToCreate.length} error=${formatError(error)}`,
        );
      }
    } else if (captureCandidates.length > 0 || summary.stale > 0) {
      dozzleLog.debug(
        `[sync-clan-goals] event=readiness_capture outcome=skip tracked=${summary.tracked} captured=0 complete=${summary.complete} zero=${summary.zero} incomplete=${summary.incomplete} stale=${summary.stale}`,
      );
    }

    const snapshots = (await snapshotModel.findMany({
      where: {
        syncTime: {
          gte: new Date(captureNow.getTime() - SYNC_GOAL_RECONCILIATION_WINDOW_MS),
          lte: captureNow,
        },
      },
      orderBy: { syncTime: "desc" },
      take: SYNC_GOAL_RECONCILIATION_LIMIT,
      select: {
        id: true,
        guildId: true,
        syncTime: true,
        clanTag: true,
        clanName: true,
        memberCount: true,
        unresolvedWeightCount: true,
        deviationScore: true,
        projectionComplete: true,
        sourceSyncedAt: true,
      },
    })) as SyncSnapshotCandidate[];
    summary.candidates = snapshots.length;
    if (snapshots.length === 0) {
      return summary;
    }

    const syncTimes = [...new Map(
      snapshots.map((snapshot) => [snapshot.syncTime.toISOString(), snapshot.syncTime]),
    ).values()];
    const events = (await eventModel.findMany({
      where: {
        eventType: SYNC_ZERO_DEVIATION_EVENT_TYPE,
        syncTime: { in: syncTimes },
      },
      select: {
        guildId: true,
        syncTime: true,
        clanTag: true,
        eventType: true,
        createdAt: true,
        payload: true,
      },
    })) as SyncEventCandidate[];
    const eventByKey = new Map(events.map((event) => [syncEventKey({ ...event, eventType: SYNC_ZERO_DEVIATION_EVENT_TYPE }), event]));
    const qualified = snapshots.filter((snapshot) =>
      evaluateSyncZeroDeviationGoal(snapshot).qualified,
    );
    summary.qualified = qualified.length;
    const undispatched = qualified.filter((snapshot) => {
      const event = eventByKey.get(syncEventKey({
        ...snapshot,
        eventType: SYNC_ZERO_DEVIATION_EVENT_TYPE,
      }));
      const status = syncEventPayloadStatus(event?.payload);
      return status !== "delivered" && status !== "suppressed" && !(event && !isSyncEventReservationExpired(event.createdAt, captureNow));
    });
    summary.skipped += qualified.length - undispatched.length;
    if (undispatched.length === 0) {
      dozzleLog.debug(
        `[sync-clan-goals] event=reconciliation outcome=summary candidates=${summary.candidates} qualified=${summary.qualified} delivered=0 skipped=${summary.skipped} failed=0`,
      );
      return summary;
    }

    const clanTags = [...new Set(undispatched.map((snapshot) => normalizeTag(snapshot.clanTag)))];
    const trackedClans = (await (prisma as any).trackedClan.findMany({
      where: { tag: { in: clanTags } },
      select: { tag: true, logChannelId: true, leaderChannelId: true, chatChannelId: true },
    })) as Array<{
      tag: string;
      logChannelId: string | null;
      leaderChannelId: string | null;
      chatChannelId: string | null;
    }>;
    const trackedByTag = new Map(trackedClans.map((clan) => [normalizeTag(clan.tag), clan]));
    const routingByGuild = new Map<string, Promise<any>>();
    const botChannelByGuild = new Map<string, Promise<string | null>>();

    for (const snapshot of undispatched) {
      if (!platformGuildAccess.allows(snapshot.guildId)) continue;
      const tracked = trackedByTag.get(normalizeTag(snapshot.clanTag));
      const routingPromise = routingByGuild.get(snapshot.guildId) ??
        getClanGoalRoutingConfig(snapshot.guildId, this.botLogChannels);
      routingByGuild.set(snapshot.guildId, routingPromise);
      try {
        const routingConfig = await routingPromise;
        let botLogChannelId: string | null = null;
        if (routingConfig.routingMode === "BOT_LOG") {
          const botChannelPromise = botChannelByGuild.get(snapshot.guildId) ??
            this.botLogChannels.getChannelId(snapshot.guildId);
          botChannelByGuild.set(snapshot.guildId, botChannelPromise);
          botLogChannelId = await botChannelPromise;
        }
        const destination = resolveClanGoalDestination({
          routingConfig,
          clanLogChannelId: tracked?.logChannelId,
          clanLeaderChannelId: tracked?.leaderChannelId,
          clanChatChannelId: tracked?.chatChannelId,
          botLogChannelId,
        });
        if (destination.channelId === null) {
          summary.skipped += 1;
          logClanGoalOutcome({
            outcome: "skip",
            event: "sync_goal_delivery",
            goalId: "SYNC_ZERO_DEVIATION",
            identity: {
              guildId: snapshot.guildId,
              clanTag: snapshot.clanTag,
              syncIdentity: snapshot.syncTime.toISOString(),
            },
            reason: destination.skipReason,
          });
          continue;
        }
        const channel = await this.client.channels.fetch(destination.channelId).catch(() => null);
        if (!isSupportedDestination(channel, snapshot.guildId)) {
          summary.failed += 1;
          logClanGoalOutcome({
            outcome: "failure",
            event: "sync_goal_delivery",
            goalId: "SYNC_ZERO_DEVIATION",
            identity: {
              guildId: snapshot.guildId,
              clanTag: snapshot.clanTag,
              syncIdentity: snapshot.syncTime.toISOString(),
            },
            reason: "destination_unavailable",
          });
          continue;
        }

        const claim = await this.claimEvent({
          eventModel,
          snapshot,
          now: captureNow,
        });
        if (claim.state !== "claimed" || !claim.createdAt) {
          summary.skipped += 1;
          logClanGoalOutcome({
            outcome: claim.state === "unavailable" ? "failure" : "skip",
            event: "sync_goal_delivery",
            goalId: "SYNC_ZERO_DEVIATION",
            identity: {
              guildId: snapshot.guildId,
              clanTag: snapshot.clanTag,
              syncIdentity: snapshot.syncTime.toISOString(),
            },
            reason: claim.reason,
          });
          if (claim.state === "unavailable") summary.failed += 1;
          continue;
        }

        const identity = {
          guildId: snapshot.guildId,
          clanTag: snapshot.clanTag,
          syncIdentity: snapshot.syncTime.toISOString(),
        } as const;
        const rendered = clanGoalService.renderMessage({
          ...identity,
          goalId: "SYNC_ZERO_DEVIATION",
          clanName: snapshot.clanName,
        });
        try {
          const sent = await (channel as any).send({
            content: rendered.content,
            allowedMentions: rendered.allowedMentions,
          });
          const marked = await this.markEventDelivered({
            eventModel,
            snapshot,
            createdAt: claim.createdAt,
            channelId: destination.channelId,
            messageId: String(sent?.id ?? "").trim() || null,
          });
          if (!marked) {
            await this.releaseEvent({ eventModel, snapshot, createdAt: claim.createdAt });
            summary.failed += 1;
            logClanGoalOutcome({
              outcome: "failure",
              event: "sync_goal_delivery",
              goalId: "SYNC_ZERO_DEVIATION",
              identity,
              reason: "delivery_claim_update_failed",
            });
            continue;
          }
          summary.delivered += 1;
          logClanGoalOutcome({
            outcome: "success",
            event: "sync_goal_delivery",
            goalId: "SYNC_ZERO_DEVIATION",
            identity,
            reason: "posted",
          });
        } catch (error) {
          await this.releaseEvent({ eventModel, snapshot, createdAt: claim.createdAt });
          summary.failed += 1;
          logClanGoalOutcome({
            outcome: "failure",
            event: "sync_goal_delivery",
            goalId: "SYNC_ZERO_DEVIATION",
            identity,
            reason: "send_failed_retryable",
            error,
          });
        }
      } catch (error) {
        summary.failed += 1;
        dozzleLog.error(
          `[sync-clan-goals] event=reconciliation outcome=failure guild_id=${snapshot.guildId} clan_tag=${snapshot.clanTag} sync_identity=${snapshot.syncTime.toISOString()} error=${formatError(error)}`,
        );
      }
    }

    const reconciliationLog = summary.delivered > 0 ? dozzleLog.info : dozzleLog.debug;
    reconciliationLog(
      `[sync-clan-goals] event=reconciliation outcome=summary candidates=${summary.candidates} qualified=${summary.qualified} delivered=${summary.delivered} skipped=${summary.skipped} failed=${summary.failed}`,
    );
    return summary;
  }

  private async claimEvent(input: {
    eventModel: any;
    snapshot: SyncSnapshotCandidate;
    now: Date;
  }): Promise<{ state: "claimed" | "unavailable" | "in_flight"; createdAt?: Date; reason: string }> {
    const identity = {
      guildId: input.snapshot.guildId,
      syncTime: input.snapshot.syncTime,
      clanTag: normalizeTag(input.snapshot.clanTag),
      eventType: SYNC_ZERO_DEVIATION_EVENT_TYPE,
    };
    return claimSyncEvent({
      eventModel: input.eventModel,
      identity,
      now: input.now,
      claimedPayload: {
        kind: "clan_goal_delivery",
        status: "claimed",
        goalId: "SYNC_ZERO_DEVIATION",
        syncIdentity: input.snapshot.syncTime.toISOString(),
      },
    });
  }

  private async markEventDelivered(input: {
    eventModel: any;
    snapshot: SyncSnapshotCandidate;
    createdAt: Date;
    channelId: string;
    messageId: string | null;
  }): Promise<boolean> {
    return markSyncEventDelivered({
      eventModel: input.eventModel,
      identity: {
        guildId: input.snapshot.guildId,
        syncTime: input.snapshot.syncTime,
        clanTag: input.snapshot.clanTag,
        eventType: SYNC_ZERO_DEVIATION_EVENT_TYPE,
      },
      createdAt: input.createdAt,
      deliveredPayload: {
        kind: "clan_goal_delivery",
        status: "delivered",
        goalId: "SYNC_ZERO_DEVIATION",
        channelId: input.channelId,
        messageId: input.messageId,
        syncIdentity: input.snapshot.syncTime.toISOString(),
      },
    });
  }

  private async releaseEvent(input: {
    eventModel: any;
    snapshot: SyncSnapshotCandidate;
    createdAt: Date;
  }): Promise<void> {
    await releaseSyncEvent({
      eventModel: input.eventModel,
      identity: {
        guildId: input.snapshot.guildId,
        syncTime: input.snapshot.syncTime,
        clanTag: input.snapshot.clanTag,
        eventType: SYNC_ZERO_DEVIATION_EVENT_TYPE,
      },
      createdAt: input.createdAt,
    });
  }
}
