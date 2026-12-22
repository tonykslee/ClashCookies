import { platformGuildAccess } from "./PlatformGuildAccess";
import {
  ChannelType,
  PermissionFlagsBits,
  type Client,
} from "discord.js";
import { formatError } from "../helper/formatError";
import { dozzleLog } from "../helper/dozzleLogger";
import { prisma } from "../prisma";
import {
  botLogChannelService,
  type BotLogChannelService,
} from "./BotLogChannelService";
import { isMirrorPollingMode } from "./PollingModeService";
import {
  buildSyncRetrospectiveComponents,
  buildSyncRetrospectiveEmbeds,
  hasSyncRetrospectiveData,
} from "./SyncRetrospectiveViewService";
import {
  SyncRetrospectiveService,
  type SyncRetrospectiveCompletionState,
} from "./SyncRetrospectiveService";
import {
  claimSyncEvent,
  markSyncEventDelivered,
  markSyncEventSuppressed,
  releaseSyncEvent,
  syncEventKey,
  syncEventPayloadStatus,
  type SyncEventDeliveryIdentity,
} from "./SyncEventDeliveryService";

export const SYNC_RETROSPECTIVE_AUTO_POST_EVENT_TYPE = "sync_retrospective:auto_post";
export const SYNC_RETROSPECTIVE_AUTO_POST_CANDIDATE_LIMIT = 100;
export const SYNC_RETROSPECTIVE_AUTO_POST_COMPLETION_MAX_AGE_MS = 24 * 60 * 60 * 1000;
export const SYNC_RETROSPECTIVE_AUTO_POST_SYNC_MAX_AGE_MS = 48 * 60 * 60 * 1000;

type SyncCycleCandidate = {
  guildId: string;
  syncNumber: number;
  syncTime: Date;
};

type SyncEventCandidate = SyncEventDeliveryIdentity & {
  createdAt: Date;
  payload: unknown;
};

type AutoPostDb = {
  syncCycle: {
    findMany: (args: any) => Promise<any[]>;
  };
  syncEvent: any;
};

type SkipReason = Exclude<SyncRetrospectiveCompletionState["reason"], "complete">
  | "terminal_delivery" | "routing_disabled" | "enabled_at_unavailable"
  | "destination_unconfigured" | "suppression_in_flight" | "delivery_in_flight"
  | "completion_not_yet_observed" | "completion_timestamp_inconsistent";

export type SyncRetrospectiveAutoPostSummary = {
  candidates: number;
  complete: number;
  suppressed: number;
  delivered: number;
  skipped: number;
  skippedByReason: Partial<Record<SkipReason, number>>;
  failed: number;
};

function zeroSummary(): SyncRetrospectiveAutoPostSummary {
  return {
    candidates: 0,
    complete: 0,
    suppressed: 0,
    delivered: 0,
    skipped: 0,
    skippedByReason: {},
    failed: 0,
  };
}

function isValidDate(value: unknown): value is Date {
  return value instanceof Date && Number.isFinite(value.getTime());
}

function normalizeCandidate(row: any): SyncCycleCandidate | null {
  const guildId = String(row?.guildId ?? "").trim();
  const syncNumber = Number(row?.syncNumber);
  if (!guildId || !Number.isSafeInteger(syncNumber) || syncNumber <= 0 || !isValidDate(row?.syncTime)) {
    return null;
  }
  return { guildId, syncNumber, syncTime: row.syncTime };
}

function isTerminalDelivery(payload: unknown): boolean {
  const status = syncEventPayloadStatus(payload);
  return status === "delivered" || status === "suppressed";
}

function isSupportedAutoPostChannel(
  channel: any,
  guildId: string,
  client: Client,
  guild: any,
): boolean {
  if (!channel || typeof channel.isTextBased !== "function" || !channel.isTextBased()) return false;
  if (String(channel.guildId ?? "").trim() !== guildId) return false;
  if (![ChannelType.GuildText, ChannelType.GuildAnnouncement, ChannelType.PublicThread, ChannelType.PrivateThread]
    .includes(channel.type)) {
    return false;
  }
  if (typeof channel.send !== "function" || typeof channel.permissionsFor !== "function") return false;
  const permissions = channel.permissionsFor(guild?.members?.me ?? client.user);
  const requiredPermission = channel.type === ChannelType.PublicThread || channel.type === ChannelType.PrivateThread
    ? PermissionFlagsBits.SendMessagesInThreads
    : PermissionFlagsBits.SendMessages;
  return Boolean(
    permissions &&
    typeof permissions.has === "function" &&
    permissions.has(requiredPermission),
  );
}

function identityFor(candidate: SyncCycleCandidate): SyncEventDeliveryIdentity {
  return {
    guildId: candidate.guildId,
    syncTime: candidate.syncTime,
    clanTag: "",
    eventType: SYNC_RETROSPECTIVE_AUTO_POST_EVENT_TYPE,
  };
}

function claimedPayload(candidate: SyncCycleCandidate) {
  return {
    kind: "sync_retrospective_delivery",
    status: "claimed",
    syncNumber: candidate.syncNumber,
  };
}

function suppressedPayload(candidate: SyncCycleCandidate) {
  return {
    kind: "sync_retrospective_delivery",
    status: "suppressed",
    syncNumber: candidate.syncNumber,
    reason: "completed_before_enabled",
  };
}

function staleCompletionSuppressedPayload(candidate: SyncCycleCandidate) {
  return {
    kind: "sync_retrospective_delivery",
    status: "suppressed",
    syncNumber: candidate.syncNumber,
    reason: "completion_expired",
  };
}

/** Purpose: reconcile recent completed sync retrospectives into one durable public delivery per sync. */
export class SyncRetrospectiveAutoPostService {
  private previousEvidenceSkips = new Map<string, SkipReason>();
  private previousSummary = "";

  constructor(
    private readonly client: Client,
    private readonly botLogChannels: Pick<BotLogChannelService, "getRoutingConfigForType" | "getChannelId" | "getSyncRetrospectiveEnabledAt"> = botLogChannelService,
    private readonly retrospectiveService: Pick<SyncRetrospectiveService, "getCompletionStates" | "getBySyncNumber"> = new SyncRetrospectiveService(),
    private readonly db: AutoPostDb = prisma as unknown as AutoPostDb,
  ) {}

  async runCycle(now: Date = new Date()): Promise<SyncRetrospectiveAutoPostSummary> {
    const summary = zeroSummary();
    const evidenceSkips = new Map<string, SkipReason>();
    const recordSkip = (reason: SkipReason, count = 1) => {
      summary.skipped += count;
      summary.skippedByReason[reason] = (summary.skippedByReason[reason] ?? 0) + count;
    };
    const recordEvidenceSkip = (candidate: SyncCycleCandidate, reason: SkipReason) => {
      recordSkip(reason);
      const key = syncEventKey(identityFor(candidate));
      if (this.previousEvidenceSkips.get(key) !== reason) {
        dozzleLog.debug(
          `[retrospective-auto-post] event=skip guild_id=${candidate.guildId} sync_number=${candidate.syncNumber} reason=${reason}`,
        );
      }
      evidenceSkips.set(key, reason);
    };
    const finish = () => {
      this.previousEvidenceSkips = evidenceSkips;
      const reasons = Object.entries(summary.skippedByReason).sort()
        .map(([reason, count]) => `skip_${reason}=${count}`);
      const message = `[retrospective-auto-post] event=reconciliation_summary candidates=${summary.candidates} complete=${summary.complete} suppressed=${summary.suppressed} delivered=${summary.delivered} skipped=${summary.skipped} failed=${summary.failed}${reasons.length ? " " + reasons.join(" ") : ""}`;
      if (message !== this.previousSummary || summary.failed || summary.delivered || summary.suppressed) {
        const log = summary.delivered > 0 ? dozzleLog.info : dozzleLog.debug;
        log(message);
      }
      this.previousSummary = message;
      return summary;
    };
    if (isMirrorPollingMode(process.env)) {
      dozzleLog.debug("[retrospective-auto-post] event=reconciliation outcome=skip reason=mirror");
      return summary;
    }
    if (!this.db.syncCycle?.findMany || !this.db.syncEvent?.findMany) return summary;

    const rawCandidates = await this.db.syncCycle.findMany({
      where: {
        syncTime: {
          gte: new Date(now.getTime() - SYNC_RETROSPECTIVE_AUTO_POST_SYNC_MAX_AGE_MS),
          lte: now,
        },
      },
      orderBy: { syncTime: "desc" },
      take: SYNC_RETROSPECTIVE_AUTO_POST_CANDIDATE_LIMIT,
      select: { guildId: true, syncNumber: true, syncTime: true },
    });
    const candidates = rawCandidates
      .map(normalizeCandidate)
      .filter((candidate): candidate is SyncCycleCandidate => candidate !== null);
    summary.candidates = candidates.length;
    if (candidates.length === 0) return finish();

    const events = (await this.db.syncEvent.findMany({
      where: {
        eventType: SYNC_RETROSPECTIVE_AUTO_POST_EVENT_TYPE,
        OR: candidates.map((candidate) => ({
          guildId: candidate.guildId,
          syncTime: candidate.syncTime,
          clanTag: "",
        })),
      },
      select: { guildId: true, syncTime: true, clanTag: true, eventType: true, createdAt: true, payload: true },
    })) as SyncEventCandidate[];
    const eventsByKey = new Map(events.map((event) => [syncEventKey(event), event]));
    const pendingCandidates = candidates.filter((candidate) => {
      const existing = eventsByKey.get(syncEventKey(identityFor(candidate)));
      if (!existing || !isTerminalDelivery(existing.payload)) return true;
      recordSkip("terminal_delivery");
      return false;
    });
    if (pendingCandidates.length === 0) return finish();

    const candidatesByGuild = new Map<string, SyncCycleCandidate[]>();
    for (const candidate of pendingCandidates) {
      const guildCandidates = candidatesByGuild.get(candidate.guildId) ?? [];
      guildCandidates.push(candidate);
      candidatesByGuild.set(candidate.guildId, guildCandidates);
    }

    const enabledCandidates: Array<{
      candidate: SyncCycleCandidate;
      enabledAt: Date;
      channelId: string;
    }> = [];
    for (const [guildId, guildCandidates] of candidatesByGuild) {
      if (!platformGuildAccess.allows(guildId)) continue;
      try {
        const routing = await this.botLogChannels.getRoutingConfigForType(
          guildId,
          "sync-retrospective",
        );
        if (!routing.configured || routing.routingMode === "DISABLED") {
          recordSkip("routing_disabled", guildCandidates.length);
          continue;
        }
        const enabledAt = await this.botLogChannels.getSyncRetrospectiveEnabledAt(guildId);
        if (!enabledAt) {
          for (const candidate of guildCandidates) recordEvidenceSkip(candidate, "enabled_at_unavailable");
          continue;
        }
        const channelId = routing.routingMode === "CUSTOM"
          ? routing.channelId
          : await this.botLogChannels.getChannelId(guildId);
        if (!channelId) {
          recordSkip("destination_unconfigured", guildCandidates.length);
          continue;
        }
        for (const candidate of guildCandidates) {
          enabledCandidates.push({ candidate, enabledAt, channelId });
        }
      } catch (error) {
        dozzleLog.error(
          `[retrospective-auto-post] event=routing_lookup_failed guild_id=${guildId} candidate_count=${guildCandidates.length} error=${formatError(error)}`,
        );
        summary.failed += 1;
      }
    }
    if (enabledCandidates.length === 0) return finish();

    let completions: SyncRetrospectiveCompletionState[];
    try {
      completions = await this.retrospectiveService.getCompletionStates(enabledCandidates.map(({ candidate }) => candidate));
    } catch (error) {
      summary.failed += enabledCandidates.length;
      dozzleLog.error(
        `[retrospective-auto-post] event=completion_evidence_lookup_failed candidate_count=${enabledCandidates.length} error=${formatError(error)}`,
      );
      return finish();
    }
    for (const [index, item] of enabledCandidates.entries()) {
      const { candidate, enabledAt, channelId } = item;
      const identity = identityFor(candidate);

      try {
        const completion = completions[index];
        if (!completion.complete || !completion.completedAt) {
          recordEvidenceSkip(candidate, completion.reason === "complete" ? "completion_time_unavailable" : completion.reason);
          continue;
        }
        summary.complete += 1;

        if (!isValidDate(completion.completedAt)) {
          recordEvidenceSkip(candidate, "completion_time_unavailable");
          continue;
        }
        const completedAtMs = completion.completedAt.getTime();
        const syncTimeMs = candidate.syncTime.getTime();
        if (completedAtMs > now.getTime()) {
          recordEvidenceSkip(candidate, "completion_not_yet_observed");
          continue;
        }
        if (completedAtMs < syncTimeMs) {
          recordEvidenceSkip(candidate, "completion_timestamp_inconsistent");
          continue;
        }
        if (completedAtMs < now.getTime() - SYNC_RETROSPECTIVE_AUTO_POST_COMPLETION_MAX_AGE_MS) {
          const suppression = await markSyncEventSuppressed({
            eventModel: this.db.syncEvent,
            identity,
            now,
            suppressedPayload: staleCompletionSuppressedPayload(candidate),
          });
          if (suppression.state === "suppressed") {
            summary.suppressed += 1;
            dozzleLog.debug(
              `[retrospective-auto-post] event=suppressed guild_id=${candidate.guildId} sync_number=${candidate.syncNumber} reason=completion_expired reclaim=${suppression.reason === "reclaimed" ? 1 : 0}`,
            );
          } else if (suppression.state === "unavailable") {
            summary.failed += 1;
            dozzleLog.error(
              `[retrospective-auto-post] event=suppression_failed guild_id=${candidate.guildId} sync_number=${candidate.syncNumber} error=${suppression.reason}`,
            );
          } else {
            recordSkip(suppression.state === "terminal" ? "terminal_delivery" : "suppression_in_flight");
          }
          continue;
        }

        if (completion.completedAt.getTime() < enabledAt.getTime()) {
          const suppression = await markSyncEventSuppressed({
            eventModel: this.db.syncEvent,
            identity,
            now,
            suppressedPayload: suppressedPayload(candidate),
          });
          if (suppression.state === "suppressed") {
            summary.suppressed += 1;
            dozzleLog.debug(
              `[retrospective-auto-post] event=suppressed guild_id=${candidate.guildId} sync_number=${candidate.syncNumber} reason=completed_before_enabled reclaim=${suppression.reason === "reclaimed" ? 1 : 0}`,
            );
          } else if (suppression.state === "unavailable") {
            summary.failed += 1;
            dozzleLog.error(
              `[retrospective-auto-post] event=suppression_failed guild_id=${candidate.guildId} sync_number=${candidate.syncNumber} error=${suppression.reason}`,
            );
          } else {
            recordSkip(suppression.state === "terminal" ? "terminal_delivery" : "suppression_in_flight");
          }
          continue;
        }

        const claim = await claimSyncEvent({
          eventModel: this.db.syncEvent,
          identity,
          now,
          claimedPayload: claimedPayload(candidate),
        });
        if (claim.state === "unavailable") {
          summary.failed += 1;
          dozzleLog.error(
            `[retrospective-auto-post] event=claim_failed guild_id=${candidate.guildId} sync_number=${candidate.syncNumber} error=${claim.reason}`,
          );
          continue;
        }
        if (claim.state !== "claimed") {
          recordSkip(claim.reason === "already_delivered" || claim.reason === "already_suppressed"
            ? "terminal_delivery" : "delivery_in_flight");
          continue;
        }

        try {
          const guild = await this.client.guilds.fetch(candidate.guildId).catch(() => null);
          const channel = guild
            ? await guild.channels.fetch(channelId).catch(() => null)
            : null;
          if (!guild || !isSupportedAutoPostChannel(channel, candidate.guildId, this.client, guild)) {
            await releaseSyncEvent({ eventModel: this.db.syncEvent, identity, createdAt: claim.createdAt });
            summary.failed += 1;
            dozzleLog.warn(
              `[retrospective-auto-post] event=destination_unavailable guild_id=${candidate.guildId} sync_number=${candidate.syncNumber} channel_id=${channelId}`,
            );
            continue;
          }

          const result = await this.retrospectiveService.getBySyncNumber({
            guildId: candidate.guildId,
            syncNumber: candidate.syncNumber,
          });
          if (!hasSyncRetrospectiveData(result)) {
            await releaseSyncEvent({ eventModel: this.db.syncEvent, identity, createdAt: claim.createdAt });
            summary.failed += 1;
            dozzleLog.error(
              `[retrospective-auto-post] event=render_failed guild_id=${candidate.guildId} sync_number=${candidate.syncNumber} reason=no_retrospective_data`,
            );
            continue;
          }

          const sent = await (channel as any).send({
            embeds: buildSyncRetrospectiveEmbeds(result),
            components: buildSyncRetrospectiveComponents(result),
            allowedMentions: { parse: [] },
          });
          const marked = await markSyncEventDelivered({
            eventModel: this.db.syncEvent,
            identity,
            createdAt: claim.createdAt,
            deliveredPayload: {
              kind: "sync_retrospective_delivery",
              status: "delivered",
              syncNumber: candidate.syncNumber,
              channelId,
              messageId: String(sent?.id ?? "").trim() || null,
            },
          });
          if (!marked) {
            await releaseSyncEvent({ eventModel: this.db.syncEvent, identity, createdAt: claim.createdAt });
            summary.failed += 1;
            dozzleLog.error(
              `[retrospective-auto-post] event=delivery_state_update_failed guild_id=${candidate.guildId} sync_number=${candidate.syncNumber}`,
            );
            continue;
          }
          summary.delivered += 1;
          dozzleLog.info(
            `[retrospective-auto-post] event=delivered guild_id=${candidate.guildId} sync_number=${candidate.syncNumber} sync_time=${candidate.syncTime.toISOString()} participant_count=${completion.participantClanCount} channel_id=${channelId} message_id=${String(sent?.id ?? "")}`,
          );
        } catch (error) {
          await releaseSyncEvent({ eventModel: this.db.syncEvent, identity, createdAt: claim.createdAt });
          summary.failed += 1;
          dozzleLog.error(
            `[retrospective-auto-post] event=send_failed guild_id=${candidate.guildId} sync_number=${candidate.syncNumber} error=${formatError(error)}`,
          );
        }
      } catch (error) {
        summary.failed += 1;
        dozzleLog.error(
          `[retrospective-auto-post] event=reconciliation_failed guild_id=${candidate.guildId} sync_number=${candidate.syncNumber} error=${formatError(error)}`,
        );
      }
    }

    return finish();
  }
}
