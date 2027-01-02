import { ChannelType, PermissionFlagsBits, type Client } from "discord.js";
import { dozzleLog } from "../helper/dozzleLogger";
import { formatError } from "../helper/formatError";
import { prisma } from "../prisma";
import { botLogChannelService, type BotLogChannelService } from "./BotLogChannelService";
import { isMirrorPollingMode } from "./PollingModeService";
import {
  claimSyncEvent,
  isSyncEventReservationExpired,
  markSyncEventDelivered,
  markSyncEventSending,
  releaseSyncEvent,
  syncEventKey,
  syncEventPayloadStatus,
  type SyncEventDeliveryIdentity,
} from "./SyncEventDeliveryService";
import {
  SyncRetrospectiveService,
  type SyncRetrospectiveResult,
  type SyncRetrospectiveWarIdentity,
} from "./SyncRetrospectiveService";
import { buildSyncRetrospectiveClanPostPayload } from "./SyncRetrospectiveClanPostViewService";
import { resolveTrackedClanGuildConfig } from "./TrackedClanGuildConfigService";
import { BaseSwapAccountabilityService } from "./fwa/baseSwapAccountabilityService";
import { WarPlanViolationHistoryService } from "./WarPlanViolationHistoryService";
import { normalizeTag } from "./war-events/core";

export const SYNC_RETROSPECTIVE_CLAN_POST_EVENT_TYPE = "sync_retrospective:clan_post";
export const SYNC_RETROSPECTIVE_CLAN_POST_CANDIDATE_LIMIT = 100;
export const SYNC_RETROSPECTIVE_CLAN_POST_LOOKBACK_MS = 7 * 24 * 60 * 60 * 1000;
/** How long an FWA post waits for its compliance evaluation before reporting it as unavailable. */
export const SYNC_RETROSPECTIVE_CLAN_POST_EVALUATION_WAIT_MS = 6 * 60 * 60 * 1000;

const SETTLED_EVALUATION_STATUSES = new Set(["COMPLETED", "INSUFFICIENT_DATA", "SKIPPED"]);

type Cycle = { guildId: string; syncNumber: number; syncTime: Date };
type Candidate = Cycle & {
  war: SyncRetrospectiveWarIdentity & { warEndTime: Date };
  identity: SyncEventDeliveryIdentity;
};
type Outcome = "delivered" | "waiting" | "unroutable" | "failed" | "skipped";

export type SyncRetrospectiveClanPostSummary = {
  candidates: number;
  delivered: number;
  waiting: number;
  unroutable: number;
  failed: number;
};

/** Purpose: post one retrospective per participating clan and sync to that clan's leader channel. */
export class SyncRetrospectiveClanPostService {
  private previousSummary = "";

  constructor(
    private readonly client: Client,
    private readonly botLogChannels: Pick<BotLogChannelService, "getRoutingConfigForType" | "getSyncRetrospectiveEnabledAt"> = botLogChannelService,
    private readonly retrospectiveService: Pick<SyncRetrospectiveService, "getParticipantWars" | "getBySyncNumber"> = new SyncRetrospectiveService(),
    private readonly db: any = prisma,
  ) {}

  async runCycle(now: Date = new Date()): Promise<SyncRetrospectiveClanPostSummary> {
    const summary = { candidates: 0, delivered: 0, waiting: 0, unroutable: 0, failed: 0 };
    if (isMirrorPollingMode(process.env)) return summary;
    if (!this.db.syncCycle?.findMany || !this.db.syncEvent?.findMany) return summary;

    const candidates = await this.loadCandidates(now);
    summary.candidates = candidates.length;
    const results = new Map<string, Promise<SyncRetrospectiveResult>>();

    for (const candidate of candidates) {
      try {
        const outcome = await this.deliver(candidate, now, results);
        if (outcome !== "skipped") summary[outcome] += 1;
      } catch (error) {
        summary.failed += 1;
        dozzleLog.error(
          `[retrospective-clan-post] event=failed guild_id=${candidate.guildId} sync_number=${candidate.syncNumber} clan=${candidate.war.clanTag} error=${formatError(error)}`,
        );
      }
    }

    const message = `[retrospective-clan-post] event=reconciliation_summary candidates=${summary.candidates} delivered=${summary.delivered} waiting=${summary.waiting} unroutable=${summary.unroutable} failed=${summary.failed}`;
    if (message !== this.previousSummary) dozzleLog.debug(message);
    this.previousSummary = message;
    return summary;
  }

  /** Purpose: list proven ended wars, finished after enablement, that have no settled delivery. */
  private async loadCandidates(now: Date): Promise<Candidate[]> {
    const rows: Cycle[] = await this.db.syncCycle.findMany({
      where: {
        syncTime: { lte: now, gte: new Date(now.getTime() - SYNC_RETROSPECTIVE_CLAN_POST_LOOKBACK_MS) },
      },
      orderBy: { syncTime: "desc" },
      take: SYNC_RETROSPECTIVE_CLAN_POST_CANDIDATE_LIMIT,
      select: { guildId: true, syncNumber: true, syncTime: true },
    });
    const enabledAtByGuild = new Map<string, Date | null>();
    for (const guildId of new Set(rows.map((row) => row.guildId))) {
      const routing = await this.botLogChannels.getRoutingConfigForType(guildId, "sync-retrospective-clan");
      enabledAtByGuild.set(guildId, routing.routingMode === "CLAN_LEAD"
        ? await this.botLogChannels.getSyncRetrospectiveEnabledAt(guildId, "sync-retrospective-clan")
        : null);
    }
    const cycles = rows.filter((row) => enabledAtByGuild.get(row.guildId));
    if (cycles.length === 0) return [];

    const participants = await this.retrospectiveService.getParticipantWars(cycles);
    const candidates: Candidate[] = cycles.flatMap((cycle, index) => {
      const enabledAt = enabledAtByGuild.get(cycle.guildId)!;
      return (participants[index] ?? []).flatMap(({ clanTag, war }) => {
        const warEndTime = war?.warEndTime;
        if (!war || !warEndTime || warEndTime < enabledAt || warEndTime > now) return [];
        return [{
          ...cycle,
          war: { ...war, warEndTime },
          identity: {
            guildId: cycle.guildId,
            syncTime: cycle.syncTime,
            clanTag,
            eventType: SYNC_RETROSPECTIVE_CLAN_POST_EVENT_TYPE,
          },
        }];
      });
    });
    if (candidates.length === 0) return [];

    const events = await this.db.syncEvent.findMany({
      where: {
        eventType: SYNC_RETROSPECTIVE_CLAN_POST_EVENT_TYPE,
        OR: candidates.map(({ identity }) => ({
          guildId: identity.guildId,
          syncTime: identity.syncTime,
          clanTag: identity.clanTag,
        })),
      },
      select: { guildId: true, syncTime: true, clanTag: true, eventType: true, createdAt: true, payload: true },
    });
    // Only an abandoned pre-send claim is retried; "sending" and "delivered" are final.
    const blocked = new Set<string>(events
      .filter((event: any) => syncEventPayloadStatus(event.payload) !== "claimed" ||
        !isSyncEventReservationExpired(event.createdAt, now))
      .map((event: any) => syncEventKey(event)));
    return candidates.filter((candidate) => !blocked.has(syncEventKey(candidate.identity)));
  }

  private async deliver(
    candidate: Candidate,
    now: Date,
    results: Map<string, Promise<SyncRetrospectiveResult>>,
  ): Promise<Outcome> {
    const { guildId, syncNumber, war, identity } = candidate;
    // Checked first so an unroutable clan never costs a retrospective read on every cycle.
    const channel = await this.resolveLeaderChannel(guildId, war.clanTag);
    if (!channel) return "unroutable";

    const resultKey = JSON.stringify([guildId, syncNumber]);
    let resultPromise = results.get(resultKey);
    if (!resultPromise) {
      resultPromise = this.retrospectiveService.getBySyncNumber({ guildId, syncNumber });
      results.set(resultKey, resultPromise);
    }
    const result = await resultPromise;
    const clan = result.clans.find((row) =>
      normalizeTag(row.identity.clanTag) === war.clanTag && row.identity.warId === war.warId);
    if (!clan || !clan.missedAttacks.coverageComplete) return "waiting";

    const evaluation = await this.db.warPlanComplianceEvaluation.findUnique({
      where: { guildId_warId: { guildId, warId: war.warId } },
      select: { status: true, loseStyle: true, matchType: true, expectedOutcome: true },
    });
    const isFwa = String(clan.identity.matchType ?? "").toUpperCase() === "FWA";
    if (isFwa && !SETTLED_EVALUATION_STATUSES.has(String(evaluation?.status ?? "")) &&
      now.getTime() - war.warEndTime.getTime() < SYNC_RETROSPECTIVE_CLAN_POST_EVALUATION_WAIT_MS) {
      return "waiting";
    }

    const matchType = String(clan.identity.matchType ?? "").toUpperCase();
    const baseSwapEvidence = ["BL", "FWA", "MM"].includes(matchType)
      ? await new BaseSwapAccountabilityService(this.db).getRetrospectiveEvidence({
          guildId,
          war: { warId: war.warId, clanTag: war.clanTag, warStartTime: war.warStartTime, opponentTag: war.opponentTag },
        }).catch(() => ({ response: { status: "UNAVAILABLE" as const, reason: "base-swap evidence lookup failed" }, repeatPingUserIds: null }))
      : null;
    if (baseSwapEvidence?.response.status === "WAITING") return "waiting";

    const linkedAccounts = await this.loadPlayerLinks(clan);
    const violationTags = [...new Set(clan.violations.details
      .map((violation) => normalizeTag(violation.playerTag))
      .filter(Boolean))];
    let violationCounts: ReadonlyMap<string, number> | null = null;
    if (violationTags.length > 0) {
      try {
        const countResult = await new WarPlanViolationHistoryService(this.db).getGuildPlayerViolationCounts({
          guildId,
          playerTags: violationTags,
          period: "30d",
          now,
        });
        if (countResult.hasCompletedEvaluations) violationCounts = countResult.violationCountByPlayerTag;
      } catch (error) {
        dozzleLog.warn(
          `[retrospective-clan-post] event=violation_count_unavailable guild_id=${guildId} war_id=${war.warId} error=${formatError(error)}`,
        );
      }
    }
    const retrospectivePayload = buildSyncRetrospectiveClanPostPayload(
      result, clan, linkedAccounts, baseSwapEvidence ?? undefined, violationCounts,
    );

    const basePayload = { kind: "sync_retrospective_clan_delivery", syncNumber, warId: war.warId };
    const claim = await claimSyncEvent({
      eventModel: this.db.syncEvent,
      identity,
      now,
      claimedPayload: { ...basePayload, status: "claimed" },
    });
    if (claim.state === "unavailable") return "failed";
    if (claim.state !== "claimed") return "skipped";
    const owned = { eventModel: this.db.syncEvent, identity, createdAt: claim.createdAt };
    if (!await markSyncEventSending({ ...owned, sendingPayload: { ...basePayload, channelId: channel.id } })) {
      return "failed";
    }

    let sent: any;
    try {
      sent = await channel.send({ ...retrospectivePayload, allowedMentions: { parse: [] } });
    } catch (error) {
      // Only a definite Discord rejection proves nothing was posted and is safe to retry.
      const status = Number((error as { status?: unknown })?.status);
      if (status >= 400 && status < 500) await releaseSyncEvent({ ...owned, fromStatus: "sending" });
      throw error;
    }
    const marked = await markSyncEventDelivered({
      ...owned,
      fromStatus: "sending",
      deliveredPayload: {
        ...basePayload,
        status: "delivered",
        channelId: channel.id,
        messageId: String(sent?.id ?? "") || null,
      },
    });
    dozzleLog.info(
      `[retrospective-clan-post] event=delivered guild_id=${guildId} sync_number=${syncNumber} clan=${war.clanTag} channel_id=${channel.id} recorded=${marked ? 1 : 0}`,
    );
    return "delivered";
  }


  /** Load current, non-revoked account links only for this clan's rendered accountability rows. */
  private async loadPlayerLinks(clan: SyncRetrospectiveResult["clans"][number]): Promise<Map<string, string | null>> {
    const tags = [...new Set([
      ...clan.missedAttacks.players.map((player) => normalizeTag(player.playerTag)),
      ...clan.violations.details.map((violation) => normalizeTag(violation.playerTag)),
    ].filter(Boolean))];
    if (tags.length === 0 || !this.db.playerLink?.findMany) return new Map();
    const rows = await this.db.playerLink.findMany({
      where: { playerTag: { in: tags }, verificationStatus: { not: "REVOKED" }, discordUserId: { not: null } },
      select: { playerTag: true, discordUserId: true },
    });
    return new Map(rows.map((row: any) => [normalizeTag(row.playerTag), String(row.discordUserId ?? "") || null]));
  }

  /** Purpose: resolve the clan's configured leader channel in this guild, with no fallback. */
  private async resolveLeaderChannel(guildId: string, clanTag: string): Promise<any | null> {
    const [tracked, scoped] = await Promise.all([
      this.db.trackedClan.findUnique({ where: { tag: clanTag } }),
      this.db.trackedClanGuildConfig.findUnique({ where: { guildId_clanTag: { guildId, clanTag } } }),
    ]);
    if (!tracked) return null;
    const channelId = resolveTrackedClanGuildConfig(guildId, clanTag, tracked, scoped).leaderChannelId;
    if (!channelId) return null;

    const guild: any = await this.client.guilds.fetch(guildId).catch(() => null);
    const channel: any = guild ? await guild.channels.fetch(channelId).catch(() => null) : null;
    if (!channel || String(channel.guildId ?? "") !== guildId) return null;
    const isThread = channel.type === ChannelType.PublicThread || channel.type === ChannelType.PrivateThread;
    if (!isThread && channel.type !== ChannelType.GuildText && channel.type !== ChannelType.GuildAnnouncement) {
      return null;
    }
    const permissions = channel.permissionsFor?.(guild.members?.me ?? this.client.user);
    const required = [
      PermissionFlagsBits.ViewChannel,
      isThread ? PermissionFlagsBits.SendMessagesInThreads : PermissionFlagsBits.SendMessages,
      PermissionFlagsBits.EmbedLinks,
    ];
    return required.every((permission) => permissions?.has(permission)) ? channel : null;
  }
}
