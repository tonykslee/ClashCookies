import { Prisma } from "@prisma/client";
import type { Client } from "discord.js";
import { formatError } from "../helper/formatError";
import { prisma } from "../prisma";
import { BotLogChannelService } from "./BotLogChannelService";
import { isMirrorPollingMode } from "./PollingModeService";
import {
  BATTLE_DAY_DASHBOARD_ARCHIVED_CONTENT,
  BATTLE_DAY_DASHBOARD_EVENT,
  BATTLE_DAY_DASHBOARD_OPEN_CONTENT,
  BATTLE_DAY_DASHBOARD_FEATURE,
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
  startTime: Date;
  endTime: Date;
};

export type BattleDayWarEvidence = {
  clanTag: string;
  warId: number | string | null;
  opponentTag: string | null;
  startTime: Date | null;
  state: string | null;
  matchType: string | null;
  inferredMatchType: boolean;
};

export type BattleDayCycleWarEvidence = {
  clanTag: string;
  warId: string | null;
  opponentTag: string;
  warStartTime: Date;
  syncNum: number;
  isFwa: boolean;
  needsValidation: boolean;
};

/** Only a presently observed, exact, positively corroborated FWA war can open its guild cycle. */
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
    if (!tag || !opponent || !(cycle.syncTime < live.startTime &&
        live.startTime <= now && now < live.endTime)) return false;
    const exactWars = wars.filter((war) => normalizeBattleClanTag(war.clanTag) === tag);
    if (exactWars.length !== 1) return false;
    const war = exactWars[0];
    if (!war.warId || war.state?.toLowerCase() !== "inwar" ||
        war.inferredMatchType || war.matchType !== "FWA" ||
        war.startTime?.getTime() !== live.startTime.getTime() ||
        normalizeBattleClanTag(war.opponentTag ?? "") !== opponent) return false;
    const exactPoints = points.filter((row) => normalizeBattleClanTag(row.clanTag) === tag &&
      row.warStartTime.getTime() === live.startTime.getTime());
    if (exactPoints.length !== 1) return false;
    const row = exactPoints[0];
    return row.isFwa && !row.needsValidation && row.syncNum === cycle.syncNumber &&
      String(row.warId) === String(war.warId) && normalizeBattleClanTag(row.opponentTag) === opponent;
  });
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
  if (!cycle) return false;
  const key = dashboardKey(guildId, cycle.syncTime);
  if (await prisma.syncEvent.findUnique({ where: { guildId_syncTime_clanTag_eventType: key }, select: { id: true } })) return false;
  const tags = [...new Set(input.clanTags.map(normalizeBattleClanTag).filter(Boolean))];
  const observedTags = [...new Set(observed.map((war) => normalizeBattleClanTag(war.clanTag)).filter((tag) => tags.includes(tag)))];
  if (!observedTags.length) return false;
  const databaseTags = observedTags.flatMap((tag) => [tag, `#${tag}`]);
  const [wars, points, skips] = await Promise.all([
    prisma.currentWar.findMany({
      where: { guildId, clanTag: { in: databaseTags } },
      select: { clanTag: true, warId: true, opponentTag: true, startTime: true, state: true, matchType: true, inferredMatchType: true },
    }),
    prisma.clanPointsSync.findMany({
      where: { guildId, clanTag: { in: databaseTags }, warStartTime: { in: observed.map((war) => war.startTime) } },
      select: { clanTag: true, warId: true, opponentTag: true, warStartTime: true, syncNum: true, isFwa: true, needsValidation: true },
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
  })) return false;

  // No legacy destination fallback: the new dashboard requires an explicit guild #sync route.
  const channelId = await new BotLogChannelService().getChannelIdForType(guildId, "sync");
  const guild = channelId ? await client.guilds.fetch(guildId).catch(() => null) : null;
  const channel = guild && channelId ? await guild.channels.fetch(channelId).catch(() => null) : null;
  const destination = channel?.isTextBased() && "send" in channel && channel.guildId === guildId ? channel : null;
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
        return null;
      })
    : null;
  const prepared = destination && payload && badges.length > 0;

  const reservation = await prisma.$transaction(async (tx) => {
    await lockDashboardGuild(tx, guildId);
    const latest = await tx.syncCycle.findFirst({
      where: { guildId, syncTime: { lt: now } }, orderBy: { syncTime: "desc" }, select: { id: true },
    });
    if (latest?.id !== cycle.id) return null;
    if (await tx.syncEvent.findUnique({ where: { guildId_syncTime_clanTag_eventType: key }, select: { id: true } })) return null;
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
      ? await tx.syncEvent.create({ data: { ...key, payload: { status: "SENDING", channelId } } })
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
    components: payload.components,
    allowedMentions: { parse: [] },
  });
  const epoch: DashboardClaimEpoch = {
    openingCycleId: cycle.id,
    openingSyncNumber: cycle.syncNumber,
    openedAtIso: now.toISOString(),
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

  for (const badge of badges) await message.react(badge.reactionIdentifier).catch((error) => {
    console.warn(`[battle-day-dashboard] reaction_failed guild=${guildId} message=${message.id} error=${formatError(error)}`);
  });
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
  const payload = await buildSyncReadinessMessagePayload({
    guildId, now, baseMetadata: metadata,
    clanTags: epoch.clans.map((row) => row.clanTag),
  });
  // The sender's returned embed types may include provider-added fields; compare the rendered fields we own.
  const same = payload.embeds.length === message.embeds.length &&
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
  await message.edit({ embeds: payload.embeds, allowedMentions: { parse: [] } });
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
