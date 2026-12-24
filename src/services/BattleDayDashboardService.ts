import { SYNC_CYCLE_SCHEDULE_LOOKBACK_MS } from "./SyncCycleService";
import { Prisma } from "@prisma/client";
import { DiscordAPIError, EmbedBuilder, PermissionFlagsBits, type Client } from "discord.js";
import { formatError } from "../helper/formatError";
import { prisma } from "../prisma";
import { BotLogChannelService } from "./BotLogChannelService";
import { isMirrorPollingMode } from "./PollingModeService";
import {
  BATTLE_DAY_DASHBOARD_ARCHIVED_CONTENT,
  BATTLE_DAY_DASHBOARD_EVENT,
  BATTLE_DAY_DASHBOARD_OPEN_CONTENT,
  BATTLE_DAY_DASHBOARD_FEATURE,
  DASHBOARD_STATUS_BUTTON_CUSTOM_ID,
  DASHBOARD_UNAVAILABLE_EMOJI,
  withDashboardStatusButton,
  lockDashboardGuild,
  normalizeBattleClanTag,
  readDashboardEpoch,
  type DashboardClaimEpoch,
} from "./SyncClaimEpochService";
import { buildSyncReadinessMessagePayload } from "./SyncTimeFwaClanListViewService";
import { getSyncBadgesWithTrackedClanFallback } from "./SyncTimePostPublisherService";

type BattleObservation = {
  clanTag: string;
  opponentTag: string;
  prepStartTime: Date;
  startTime: Date;
  endTime: Date;
};

export type BattleDayWarEvidence = {
  clanTag: string;
  warId: number | string | null;
  opponentTag: string | null;
  prepStartTime: Date | null;
  startTime: Date | null;
  state: string | null;
  matchType: string | null;
};

export type BattleDayCycleWarEvidence = {
  clanTag: string;
  warId: string | null;
  opponentTag: string;
  warStartTime: Date;
  syncNum: number;
  needsValidation: boolean;
};

/** Confirm the actual war and its independent cycle membership; FWA/BL/MM classification need not be final. */
export function provesBattleDay(input: {
  now: Date;
  cycle: { syncNumber: number; syncTime: Date };
  observed: readonly BattleObservation[];
  wars: readonly BattleDayWarEvidence[];
  points: readonly BattleDayCycleWarEvidence[];
}): boolean {
  const { cycle, observed, wars, points, now } = input;
  return observed.some((live) => {
    const tag = normalizeBattleClanTag(live.clanTag);
    const opponent = normalizeBattleClanTag(live.opponentTag);
    if (!tag || !opponent || !(cycle.syncTime <= live.prepStartTime &&
        live.prepStartTime.getTime() - cycle.syncTime.getTime() <= SYNC_CYCLE_SCHEDULE_LOOKBACK_MS &&
        live.prepStartTime < live.startTime && live.startTime <= now && now < live.endTime)) return false;
    const exactWars = wars.filter((war) => normalizeBattleClanTag(war.clanTag) === tag);
    if (exactWars.length !== 1) return false;
    const war = exactWars[0];
    if (!war.warId || war.state?.toLowerCase() !== "inwar" ||
        !["FWA", "BL", "MM"].includes(war.matchType ?? "") ||
        war.prepStartTime?.getTime() !== live.prepStartTime.getTime() ||
        war.startTime?.getTime() !== live.startTime.getTime() ||
        normalizeBattleClanTag(war.opponentTag ?? "") !== opponent) return false;
    const exactPoints = points.filter((row) => normalizeBattleClanTag(row.clanTag) === tag &&
      row.warStartTime.getTime() === live.startTime.getTime());
    if (exactPoints.length !== 1) return false;
    const row = exactPoints[0];
    return !row.needsValidation && row.syncNum === cycle.syncNumber &&
      String(row.warId) === String(war.warId) && normalizeBattleClanTag(row.opponentTag) === opponent;
  });
}

const lastDashboardWarningByGuild = new Map<string, number>();

function warnDashboardUnavailable(guildId: string, reason: string, now: Date): void {
  if (now.getTime() - (lastDashboardWarningByGuild.get(guildId) ?? 0) < 5 * 60_000) return;
  if (lastDashboardWarningByGuild.size >= 256) lastDashboardWarningByGuild.clear();
  lastDashboardWarningByGuild.set(guildId, now.getTime());
  console.warn(`[battle-day-dashboard] publication_deferred guild=${guildId} reason=${reason}`);
}

function asDashboardDelivery(value: Prisma.JsonValue | undefined): { status?: string; retryAfter?: string } | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as { status?: string; retryAfter?: string } : null;
}

function canRetryDashboardSend(value: Prisma.JsonValue | undefined, now: Date): boolean {
  const previous = asDashboardDelivery(value);
  return previous?.status === "REJECTED" && Boolean(previous.retryAfter && Date.parse(previous.retryAfter) <= now.getTime());
}

function dashboardKey(guildId: string, syncTime: Date) {
  return { guildId, syncTime, clanTag: "", eventType: BATTLE_DAY_DASHBOARD_EVENT };
}

/** Run from an existing live war poll, never from a schedule timer or stale CurrentWar alone. */
export async function reconcileBattleDayDashboard(input: {
  client: Client;
  guildId: string;
  clanTags: readonly string[];
  observed: readonly BattleObservation[];
  now?: Date;
}): Promise<boolean> {
  const { client, guildId, observed } = input;
  if (!guildId || !observed.length || isMirrorPollingMode()) return false;
  const now = input.now ?? new Date();
  const cycle = await prisma.syncCycle.findFirst({
    where: { guildId, syncTime: { lt: now } },
    orderBy: { syncTime: "desc" },
  });
  if (!cycle) {
    warnDashboardUnavailable(guildId, "canonical_cycle_unproven", now);
    return false;
  }
  const key = dashboardKey(guildId, cycle.syncTime);
  const existing = await prisma.syncEvent.findUnique({ where: { guildId_syncTime_clanTag_eventType: key }, select: { id: true, payload: true } });
  if (existing && !canRetryDashboardSend(existing.payload, now)) {
    const status = asDashboardDelivery(existing.payload)?.status;
    if (status === "SENDING") warnDashboardUnavailable(guildId, "previous_send_outcome_pending_or_unknown", now);
    return false;
  }
  const tags = [...new Set(input.clanTags.map(normalizeBattleClanTag).filter(Boolean))];
  const observedTags = [...new Set(observed.map((war) => normalizeBattleClanTag(war.clanTag)).filter((tag) => tags.includes(tag)))];
  if (!observedTags.length) return false;
  const databaseTags = observedTags.flatMap((tag) => [tag, `#${tag}`]);
  const [wars, points, skips] = await Promise.all([
    prisma.currentWar.findMany({
      where: { guildId, clanTag: { in: databaseTags } },
      select: { clanTag: true, warId: true, opponentTag: true, prepStartTime: true, startTime: true, state: true, matchType: true },
    }),
    prisma.clanPointsSync.findMany({
      where: { guildId, clanTag: { in: databaseTags }, warStartTime: { in: observed.map((war) => war.startTime) } },
      select: { clanTag: true, warId: true, opponentTag: true, warStartTime: true, syncNum: true, needsValidation: true },
    }),
    prisma.clanWarHistory.findMany({
      where: { clanTag: { in: databaseTags }, syncNumber: cycle.syncNumber, matchType: "SKIP" },
      select: { clanTag: true },
    }),
  ]);
  const skippedTags = new Set(skips.map((row) => normalizeBattleClanTag(row.clanTag)));
  if (!provesBattleDay({
    now, cycle, wars, points,
    observed: observed.filter((war) => !skippedTags.has(normalizeBattleClanTag(war.clanTag))),
  })) {
    warnDashboardUnavailable(guildId, "exact_battle_day_membership_unproven", now);
    return false;
  }

  // No legacy destination fallback: the new dashboard requires an explicit guild #sync route.
  const channelId = await new BotLogChannelService().getChannelIdForType(guildId, "sync");
  const guild = await client.guilds.fetch(guildId).catch(() => null);
  const channel = guild && channelId ? await guild.channels.fetch(channelId).catch(() => null) : null;
  const me = guild?.members?.me ?? (guild ? await guild.members.fetchMe().catch(() => null) : null);
  const destination = channel?.isTextBased() && "send" in channel && channel.guildId === guildId &&
    me && channel.permissionsFor(me)?.has([PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks])
    ? channel : null;
  if (!destination) warnDashboardUnavailable(guildId, channelId ? "sync_destination_unavailable" : "sync_destination_not_configured", now);
  const badges = guild && destination
    ? await getSyncBadgesWithTrackedClanFallback(guild.client.user?.id, guild, tags).catch((err) => {
        console.warn(`[battle-day-dashboard] badge_cohort_unavailable guild=${guildId} error=${formatError(err)}`);
        return [];
      })
    : [];
  const payload = destination && badges.length
    ? await buildSyncReadinessMessagePayload({
        guildId, now, clanTags: badges.map((badge) => badge.clanTag),
        baseMetadata: { readinessEnabled: true, createdAtIso: now.toISOString() },
        includeRefreshButton: true,
      }).catch((err) => {
        console.warn(`[battle-day-dashboard] render_unavailable guild=${guildId} error=${formatError(err)}`);
        return {
          content: "",
          embeds: [new EmbedBuilder().setTitle("FWA Readiness")
            .setDescription("Readiness unavailable. Similar FWA lineups: n/a (not match odds).")],
          components: [],
          metadata: { readinessEnabled: true as const, createdAtIso: now.toISOString() },
          trackedClanCount: badges.length,
        };
      })
    : null;
  const prepared = destination && payload && badges.length > 0;
  if (destination && badges.length === 0) warnDashboardUnavailable(guildId, "no_usable_clan_badges", now);

  const reservation = await prisma.$transaction(async (tx) => {
    await lockDashboardGuild(tx, guildId);
    const latest = await tx.syncCycle.findFirst({
      where: { guildId, syncTime: { lt: now } }, orderBy: { syncTime: "desc" }, select: { id: true },
    });
    if (latest?.id !== cycle.id) return null;
    const prior = await tx.syncEvent.findUnique({ where: { guildId_syncTime_clanTag_eventType: key }, select: { id: true, payload: true } });
    if (prior && !canRetryDashboardSend(prior.payload, now)) return null;
    const old = await tx.trackedMessage.findMany({
      where: { guildId, featureType: BATTLE_DAY_DASHBOARD_FEATURE, status: "ACTIVE" },
      select: { id: true, channelId: true, messageId: true, referenceId: true },
    });
    if ((!prepared && !old.length) || old.some((row) => row.referenceId === cycle.id)) return null;
    if (old.length) await tx.trackedMessage.updateMany({
      where: { guildId, featureType: BATTLE_DAY_DASHBOARD_FEATURE, status: "ACTIVE", id: { in: old.map((row) => row.id) } },
      data: { status: "REPLACED" },
    });
    // Freeze pre-upgrade announcement opt-ins without changing the active announcement or child status.
    await tx.$executeRaw`UPDATE "TrackedMessage"
      SET "metadata" = jsonb_set("metadata", '{dashboardClaimsOnly}', 'true'::jsonb), "updatedAt" = NOW()
      WHERE "guildId" = ${guildId} AND "status" = 'ACTIVE' AND "featureType" = 'SYNC_TIME_POST'
        AND "referenceId" IS NULL AND jsonb_typeof("metadata") = 'object'
        AND "metadata"->>'syncTimeIso' IS NOT NULL AND "metadata"->>'dashboardClaimsOnly' IS DISTINCT FROM 'true'`;
    const marker = prepared
      ? prior
        ? await tx.syncEvent.update({ where: { id: prior.id }, data: { payload: { status: "SENDING", channelId } } })
        : await tx.syncEvent.create({ data: { ...key, payload: { status: "SENDING", channelId } } })
      : null;
    return { old, marker };
  });
  if (!reservation) return false;

  if (guild) for (const row of reservation.old) {
    const oldChannel = await guild.channels.fetch(row.channelId).catch(() => null);
    if (!oldChannel?.isTextBased()) continue;
    const oldMessage = await oldChannel.messages.fetch(row.messageId).catch(() => null);
    await oldMessage?.edit({
      content: BATTLE_DAY_DASHBOARD_ARCHIVED_CONTENT,
      components: [],
      allowedMentions: { parse: [] },
    }).catch(() => undefined);
    if (oldMessage?.pinned) await oldMessage.unpin().catch(() => undefined);
  }
  if (!destination || !payload || !reservation.marker) return false;

  // A send with an unknown outcome stays SENDING and is never retried on restart.
  const message = await destination.send({
    content: BATTLE_DAY_DASHBOARD_OPEN_CONTENT,
    embeds: payload.embeds,
    components: withDashboardStatusButton(payload.components),
    allowedMentions: { parse: [] },
  }).catch(async (error: unknown) => {
    // Only explicit request refusals guarantee Discord did not create a message.
    if (error instanceof DiscordAPIError && [400, 403, 404].includes(error.status)) {
      await prisma.syncEvent.update({ where: { id: reservation.marker!.id }, data: {
        payload: { status: "REJECTED", retryAfter: new Date(now.getTime() + 5 * 60_000).toISOString() },
      } });
      warnDashboardUnavailable(guildId, "discord_rejected_send", now);
      return null;
    }
    throw error;
  });
  if (!message) return false;
  const epoch: DashboardClaimEpoch = {
    openingCycleId: cycle.id,
    openingSyncNumber: cycle.syncNumber,
    openedAtIso: now.toISOString(),
    unavailableOnDashboard: true,
    clans: badges.map((badge) => ({
      clanTag: badge.clanTag, code: badge.code, label: badge.label,
      emojiId: badge.id, emojiName: badge.name, emojiInline: badge.emojiInline,
    })),
  };

  const activated = await prisma.$transaction(async (tx) => {
    await lockDashboardGuild(tx, guildId);
    const latest = await tx.syncCycle.findFirst({
      where: { guildId, syncTime: { lt: new Date() } }, orderBy: { syncTime: "desc" }, select: { id: true },
    });
    if (latest?.id !== cycle.id) return false;
    await tx.trackedMessage.create({ data: {
      guildId, channelId: message.channelId, messageId: message.id, status: "ACTIVE",
      featureType: BATTLE_DAY_DASHBOARD_FEATURE, referenceId: cycle.id, metadata: { ...payload.metadata, ...epoch } as Prisma.InputJsonValue,
    } });
    await tx.syncEvent.update({ where: { id: reservation.marker!.id }, data: {
      payload: { status: "DELIVERED", channelId: message.channelId, messageId: message.id },
    } });
    return true;
  });
  if (!activated) {
    await message.edit({ content: BATTLE_DAY_DASHBOARD_ARCHIVED_CONTENT }).catch(() => undefined);
    return false;
  }

  for (const identifier of [...badges.map((badge) => badge.reactionIdentifier), DASHBOARD_UNAVAILABLE_EMOJI]) {
    await message.react(identifier).catch((error) => {
      console.warn(`[battle-day-dashboard] reaction_failed guild=${guildId} message=${message.id} error=${formatError(error)}`);
    });
  }
  await message.pin().catch((error) => {
    console.warn(`[battle-day-dashboard] pin_failed guild=${guildId} message=${message.id} error=${formatError(error)}`);
  });
  return true;
}

const DASHBOARD_REFRESH_INTERVAL_MS = 5 * 60_000;

/** Refresh the one active message from current persisted readiness, not from a sync timer. */
export async function refreshBattleDayDashboard(input: {
  client: Client;
  guildId: string;
  now?: Date;
}): Promise<boolean> {
  const { client, guildId } = input;
  if (!guildId || isMirrorPollingMode()) return false;
  const now = input.now ?? new Date();
  const rows = await prisma.trackedMessage.findMany({
    where: { guildId, featureType: BATTLE_DAY_DASHBOARD_FEATURE, status: "ACTIVE" },
    take: 2,
  });
  if (rows.length !== 1) return false;
  const current = rows[0];
  const epoch = readDashboardEpoch(current);
  if (!epoch || now.getTime() - current.updatedAt.getTime() < DASHBOARD_REFRESH_INTERVAL_MS) return false;
  const metadata = { ...epoch, readinessEnabled: true as const, createdAtIso: epoch.openedAtIso };
  const claimed = await prisma.trackedMessage.updateMany({
    where: { id: current.id, guildId, status: "ACTIVE", updatedAt: current.updatedAt },
    data: { updatedAt: now },
  });
  if (claimed.count !== 1) return false;

  const guild = await client.guilds.fetch(guildId).catch(() => null);
  if (!guild) return false;
  const channel = await guild.channels.fetch(current.channelId).catch(() => null);
  if (!channel?.isTextBased() || channel.guildId !== guildId) return false;
  const message = await channel.messages.fetch(current.messageId).catch(() => null);
  if (!message) return false;
  // Dashboards published before 💤 moved here gain the reaction on their next refresh.
  if (!message.reactions.cache.get(DASHBOARD_UNAVAILABLE_EMOJI)?.me) {
    await message.react(DASHBOARD_UNAVAILABLE_EMOJI).catch((error) => {
      console.warn(`[battle-day-dashboard] reaction_failed guild=${guildId} message=${message.id} error=${formatError(error)}`);
    });
  }
  const payload = await buildSyncReadinessMessagePayload({
    guildId, now, baseMetadata: metadata,
    clanTags: epoch.clans.map((row) => row.clanTag),
  });
  // The sender's returned embed types may include provider-added fields; compare the rendered fields we own.
  const hasStatusButton = message.components.some((row) =>
    "components" in row && row.components.some((part) =>
      "customId" in part && part.customId === DASHBOARD_STATUS_BUTTON_CUSTOM_ID));
  const same = hasStatusButton && payload.embeds.length === message.embeds.length &&
    payload.embeds.every((embed, index) => {
      const rendered = embed.toJSON();
      return rendered.title === message.embeds[index].title &&
        rendered.description === message.embeds[index].description &&
        rendered.color === message.embeds[index].color;
    });
  if (same) return false;
  const reread = () => prisma.trackedMessage.findUnique({ where: { id: current.id } });
  const fresh = await reread();
  if (fresh?.status !== "ACTIVE" || fresh.updatedAt.getTime() !== now.getTime()) return false;
  const originalEmbeds = [...message.embeds];
  await message.edit({
    content: BATTLE_DAY_DASHBOARD_OPEN_CONTENT,
    embeds: payload.embeds,
    components: withDashboardStatusButton(payload.components),
    allowedMentions: { parse: [] },
  });
  if ((await reread())?.status !== "ACTIVE") {
    // Recover the last displayed snapshot if this edit raced the archive edit.
    await message.edit({
      content: BATTLE_DAY_DASHBOARD_ARCHIVED_CONTENT,
      embeds: originalEmbeds,
      components: [],
      allowedMentions: { parse: [] },
    }).catch(() => undefined);
    return false;
  }
  return true;
}
