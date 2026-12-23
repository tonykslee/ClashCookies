import { prisma } from "../prisma";
import { formatError } from "../helper/formatError";
import { dozzleLog } from "../helper/dozzleLogger";
import { recordFetchEvent } from "../helper/fetchTelemetry";
import { CoCService } from "./CoCService";
import { ActivitySignalService } from "./ActivitySignalService";
import { recordContributionObservations, type ContributionObservation } from "./DuskContributionEvidence";
import { normalizeClanTag, normalizePlayerTag } from "./PlayerLinkService";
import { playerCurrentService } from "./PlayerCurrentService";
import { isCoCQueueSkippedError } from "./CoCRequestQueueService";
import { clanObservationCoordinator } from "./ClanObservationCoordinator";

type ObservedPlayerCurrent = {
  playerTag: string;
  clanTag: string | null;
  townHall: number | null;
  observedAt: Date;
};

type ActivityObserveTelemetry = {
  activityObserveCycleId?: string;
  scheduledAtMs?: number;
};

export class ActivityService {
  private readonly signalService = new ActivitySignalService();

  /** Purpose: initialize service dependencies. */
  constructor(private coc: CoCService) {}

  /**
   * Observe all members of a clan and update activity signals.
   */
  async observeClan(guildId: string, clanTag: string): Promise<string[]> {
    const result = await this.observeClanDetailed(guildId, clanTag);
    return result.memberTags;
  }

  /**
   * Observe one clan and return the live roster payload needed by downstream membership-driven features.
   */
  async observeClanDetailed(
    inputGuildId: string,
    inputClanTag: string,
    telemetry?: ActivityObserveTelemetry | null,
  ): Promise<{
    clanTag: string;
    clanName: string;
    memberTags: string[];
    members: Array<{ playerTag: string; playerName: string }>;
    observedPlayerCurrent: ObservedPlayerCurrent[];
    playerFetches: {
      attempted: number;
      succeeded: number;
      failed: number;
      /** Skipped by the CoC queue before any request was sent. */
      deferred: number;
      persistFailed: number;
    };
  }> {
    const clanFetchStartedAtMs = Date.now();
    let clan: any;
    try {
      clan = telemetry?.activityObserveCycleId
        ? await clanObservationCoordinator.observe(
            telemetry.activityObserveCycleId,
            inputClanTag,
            () => this.coc.getClan(inputClanTag),
          )
        : await this.coc.getClan(inputClanTag);
    } catch (error) {
      if (telemetry) {
        dozzleLog.info(
          `[activity-observe] event=activity_observe_clan_fetch source=activity_observe_cycle activity_observe_cycle_id=${telemetry.activityObserveCycleId ?? "unknown"} scheduled_at_ms=${telemetry.scheduledAtMs ?? "unknown"} clan_tag=${normalizeClanTag(inputClanTag) || inputClanTag} status=failure duration_ms=${Date.now() - clanFetchStartedAtMs} error=${formatError(error)}`,
        );
      }
      throw error;
    }
    if (telemetry) {
      dozzleLog.info(
        `[activity-observe] event=activity_observe_clan_fetch source=activity_observe_cycle activity_observe_cycle_id=${telemetry.activityObserveCycleId ?? "unknown"} scheduled_at_ms=${telemetry.scheduledAtMs ?? "unknown"} clan_tag=${normalizeClanTag(String(clan.tag ?? inputClanTag)) || inputClanTag} clan_name=${String(clan.name ?? inputClanTag).replace(/\s+/g, " ").trim()} member_count=${Array.isArray(clan.members) ? clan.members.length : 0} status=success duration_ms=${Date.now() - clanFetchStartedAtMs}`,
      );
    }
    const now = new Date();
    let playerApiCalls = 0;
    let playersMissing = 0;
    let playerFetchFailedCount = 0;
    let playerFetchDeferredCount = 0;
    let playerCurrentUpsertSuccessCount = 0;
    let playerCurrentUpsertFailedCount = 0;
    const observedTags: string[] = [];
    const observedMembers: Array<{ playerTag: string; playerName: string }> = [];
    const observedPlayerCurrent: ObservedPlayerCurrent[] = [];
    const contributionObservations: ContributionObservation[] = [];

    for (const member of clan.members) {
      if (member?.tag) {
        observedTags.push(String(member.tag));
        observedMembers.push({
          playerTag: String(member.tag),
          playerName: String(member.name ?? member.tag),
        });
      }
    }

    let existingPlayerCurrentByTag: Map<string, any> = new Map();
    try {
      existingPlayerCurrentByTag = await playerCurrentService.listPlayerCurrentByTags(observedTags);
    } catch (error) {
      console.warn(
        `[activity-observe] player_current_preload_failed guild=${inputGuildId} clan=${clan.tag} player_count=${observedTags.length} error=${formatError(error)}`,
      );
      existingPlayerCurrentByTag = new Map();
    }

    for (const member of clan.members) {
      const playerTag = String(member?.tag ?? "").trim();
      if (!playerTag) {
        continue;
      }

      // One unavailable player must not discard the roster or the remaining members.
      let player: any;
      try {
        player = await this.coc.getPlayerRaw(playerTag, { suppressTelemetry: true });
      } catch (error) {
        if (isCoCQueueSkippedError(error)) {
          playerFetchDeferredCount += 1;
        } else {
          playerApiCalls += 1;
          playerFetchFailedCount += 1;
          console.warn(
            `[activity-observe] player_fetch_failed guild=${inputGuildId} clan=${clan.tag} player=${playerTag} error=${formatError(error)}`,
          );
        }
        continue;
      }
      playerApiCalls += 1;
      const observedAt = new Date();
      if (!player) {
        playersMissing += 1;
        continue;
      }

      await this.observePlayer({
        guildId: inputGuildId,
        tag: player.tag,
        name: player.name,
        clanTag: player.clan?.tag ?? clan.tag,
        clanName: player.clan?.name ?? clan.name ?? null,
        trophies: player.trophies,
        donations: player.donations,
        donationsReceived: player.donationsReceived ?? 0,
        warStars: player.warStars,
        builderTrophies: player.builderBaseTrophies ?? 0,
        capitalGold: player.clanCapitalContributions ?? 0,
        attackWins: player.attackWins ?? 0,
        defenseWins: player.defenseWins ?? 0,
        versusBattleWins: player.versusBattleWins ?? 0,
        expLevel: player.expLevel ?? 0,
        achievements: Array.isArray(player.achievements) ? player.achievements : [],
        troops: Array.isArray(player.troops) ? player.troops : [],
        heroes: Array.isArray(player.heroes) ? player.heroes : [],
        spells: Array.isArray(player.spells) ? player.spells : [],
        pets: Array.isArray(player.pets) ? player.pets : [],
        heroEquipment: Array.isArray(player.heroEquipment) ? player.heroEquipment : [],
        now,
      });

      // Only a player still reported in a clan has counters that belong to it.
      if (player.clan?.tag) {
        contributionObservations.push({
          playerTag: player.tag,
          clanTag: player.clan.tag,
          donations: player.donations,
          donationsReceived: player.donationsReceived,
          capitalContributionsTotal: player.clanCapitalContributions,
          observedAt,
        });
      }

      const observedPlayerTag = normalizePlayerTag(player.tag);
      const observedClanTag = normalizeClanTag(String(player.clan?.tag ?? "")) || null;
      const observedTownHall = normalizePositiveInt(
        player.townHallLevel ?? player.townHall ?? null,
      );
      if (observedPlayerTag) {
        observedPlayerCurrent.push({
          playerTag: observedPlayerTag,
          clanTag: observedClanTag,
          townHall: observedTownHall,
          observedAt,
        });
      }

      try {
        await playerCurrentService.upsertPlayerCurrentFromLivePlayer({
          playerTag,
          livePlayer: player,
          existing: existingPlayerCurrentByTag.get(playerTag) ?? null,
          source: "activity_observe",
          now: observedAt,
        });
        playerCurrentUpsertSuccessCount += 1;
      } catch (error) {
        playerCurrentUpsertFailedCount += 1;
        console.warn(
          `[activity-observe] player_current_upsert_failed guild=${inputGuildId} clan=${clan.tag} player=${playerTag} error=${formatError(error)}`,
        );
      }
    }

    await recordContributionObservations({ guildId: inputGuildId, observations: contributionObservations });

    if (playerApiCalls > 0) {
      recordFetchEvent({
        namespace: "coc",
        operation: "getPlayerRaw",
        source: "api",
        incrementBy: playerApiCalls,
        detail: `mode=observeClan clan=${clan.tag} calls=${playerApiCalls} missing=${playersMissing} failed=${playerFetchFailedCount} deferred=${playerFetchDeferredCount} playerCurrentUpsertSuccessCount=${playerCurrentUpsertSuccessCount} playerCurrentUpsertFailedCount=${playerCurrentUpsertFailedCount}`,
      });
    }

    return {
      clanTag: String(clan.tag ?? inputClanTag),
      clanName: String(clan.name ?? inputClanTag),
      memberTags: observedTags,
      members: observedMembers,
      observedPlayerCurrent,
      playerFetches: {
        attempted: playerApiCalls,
        succeeded: playerApiCalls - playersMissing - playerFetchFailedCount,
        failed: playersMissing + playerFetchFailedCount,
        deferred: playerFetchDeferredCount,
        persistFailed: playerCurrentUpsertFailedCount,
      },
    };
  }

  /**
   * Update activity signals for a single player.
   */
  private async observePlayer(input: {
    guildId: string;
    tag: string;
    name: string;
    clanTag: string;
    clanName: string | null;
    trophies: number;
    donations: number;
    donationsReceived: number;
    warStars: number;
    builderTrophies: number;
    capitalGold: number;
    attackWins: number;
    defenseWins: number;
    versusBattleWins: number;
    expLevel: number;
    achievements: unknown[];
    troops: unknown[];
    heroes: unknown[];
    spells: unknown[];
    pets: unknown[];
    heroEquipment: unknown[];
    now: Date;
  }) {
    const existing = await prisma.playerActivity.findUnique({
      where: {
        guildId_tag: {
          guildId: input.guildId,
          tag: input.tag,
        },
      },
    });

    const updates: any = {
      name: input.name,
      clanTag: input.clanTag,
      clanName: input.clanName,
    };

    const processed = await this.signalService.processPlayer({
      tag: input.tag,
      name: input.name,
      clanTag: input.clanTag,
      donations: input.donations,
      donationsReceived: input.donationsReceived,
      capitalGold: input.capitalGold,
      trophies: input.trophies,
      builderTrophies: input.builderTrophies,
      warStars: input.warStars,
      attackWins: input.attackWins,
      defenseWins: input.defenseWins,
      versusBattleWins: input.versusBattleWins,
      expLevel: input.expLevel,
      achievements: input.achievements,
      troops: input.troops,
      heroes: input.heroes,
      spells: input.spells,
      pets: input.pets,
      heroEquipment: input.heroEquipment,
      nowMs: input.now.getTime(),
    });

    const signalTimes = processed.state.signalTimes;
    if (signalTimes.donations) {
      updates.lastDonationAt = new Date(signalTimes.donations);
    }
    if (signalTimes.capitalGold) {
      updates.lastCapitalAt = new Date(signalTimes.capitalGold);
    }
    if (signalTimes.trophies) {
      updates.lastTrophyAt = new Date(signalTimes.trophies);
    }
    if (signalTimes.warStars) {
      updates.lastWarAt = new Date(signalTimes.warStars);
    }
    if (signalTimes.builderTrophies) {
      updates.lastBuilderAt = new Date(signalTimes.builderTrophies);
    }

    updates.lastTrophies = input.trophies;
    updates.lastWarStars = input.warStars;
    updates.lastBuilderTrophies = input.builderTrophies;

    const timestamps = [
      updates.lastDonationAt ?? existing?.lastDonationAt,
      updates.lastCapitalAt ?? existing?.lastCapitalAt,
      updates.lastTrophyAt ?? existing?.lastTrophyAt,
      updates.lastWarAt ?? existing?.lastWarAt,
      updates.lastBuilderAt ?? existing?.lastBuilderAt,
      processed.lastSeenAtMs ? new Date(processed.lastSeenAtMs) : null,
    ].filter(Boolean) as Date[];

    if (timestamps.length > 0) {
      updates.lastSeenAt = new Date(Math.max(...timestamps.map((d) => d.getTime())));
    } else if (!existing) {
      updates.lastSeenAt = input.now;
    }

    await prisma.playerActivity.upsert({
      where: {
        guildId_tag: {
          guildId: input.guildId,
          tag: input.tag,
        },
      },
      update: updates,
      create: {
        guildId: input.guildId,
        tag: input.tag,
        ...updates,
      },
    });
  }
}

function normalizePositiveInt(input: unknown): number | null {
  const value = Number(input);
  if (!Number.isFinite(value)) return null;
  const normalized = Math.trunc(value);
  return normalized > 0 ? normalized : null;
}
