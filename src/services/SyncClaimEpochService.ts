import { Prisma, type TrackedMessage } from "@prisma/client";
import { ActionRowBuilder, ButtonBuilder, ButtonStyle } from "discord.js";
import { prisma } from "../prisma";
import { isMirrorPollingMode } from "./PollingModeService";

export const BATTLE_DAY_DASHBOARD_FEATURE = "FWA_BATTLE_DAY_DASHBOARD" as const;
export const BATTLE_DAY_DASHBOARD_EVENT = "fwa_battle_day_dashboard:post";
const TITLE = "# Battle Day · FWA readiness and claims";
export const BATTLE_DAY_DASHBOARD_OPEN_CONTENT = `${TITLE}
React with your clan’s badge to claim the next sync. Remove your reaction to unclaim.
React with 💤 if you are unavailable for it.`;
export const BATTLE_DAY_DASHBOARD_ARCHIVED_CONTENT = `${TITLE}
Archived · claims are closed.`;

export const DASHBOARD_UNAVAILABLE_EMOJI = "\u{1F4A4}";
export const DASHBOARD_STATUS_BUTTON_CUSTOM_ID = "fwa-dashboard-status";

/** Purpose: route the dashboard status button. */
export function isDashboardStatusButtonCustomId(customId: string): boolean {
  return customId === DASHBOARD_STATUS_BUTTON_CUSTOM_ID;
}

/** Purpose: keep the status button on every Battle Day dashboard component set. */
export function withDashboardStatusButton<T>(components: readonly T[]) {
  return [
    ...components,
    new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(DASHBOARD_STATUS_BUTTON_CUSTOM_ID)
        .setLabel("View Availability & Claims")
        .setStyle(ButtonStyle.Secondary),
    ),
  ];
}

export type DashboardClanBadge = {
  clanTag: string;
  code?: string;
  label?: string;
  emojiId: string | null;
  emojiName: string | null;
  emojiInline: string;
};

export type DashboardClaimEpoch = {
  openingCycleId: string;
  openingSyncNumber: number;
  openedAtIso: string;
  clans: DashboardClanBadge[];
  /** Absent on dashboards opened before 💤 moved here; those still merge the sync post's reactions. */
  unavailableOnDashboard?: boolean;
};

export function normalizeBattleClanTag(tag: string): string {
  return String(tag ?? "").trim().replace(/^#/, "").toUpperCase();
}

export async function lockDashboardGuild(tx: Prisma.TransactionClient, guildId: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`battle-day-dashboard:${guildId}`}, 0))`;
}

export function readDashboardEpoch(row: Pick<TrackedMessage, "metadata" | "referenceId">): DashboardClaimEpoch | null {
  const meta = row.metadata as DashboardClaimEpoch | null;
  if (!meta ||
      !meta.openingCycleId || meta.openingCycleId !== row.referenceId ||
      !Number.isSafeInteger(meta.openingSyncNumber) || meta.openingSyncNumber <= 0 ||
      !Number.isFinite(Date.parse(meta.openedAtIso)) ||
      !Array.isArray(meta.clans) || meta.clans.length === 0 ||
      meta.clans.some((clan) => !clan || !normalizeBattleClanTag(clan.clanTag) || !clan.emojiInline)) return null;
  return meta;
}

export async function changeDashboardClaim(input: {
  guildId: string;
  channelId: string;
  messageId: string;
  userId: string;
  emoji: { id: string | null; name: string | null };
  action: "ADD" | "REMOVE";
  observedAt?: Date;
}): Promise<boolean> {
  if (!input.guildId || isMirrorPollingMode()) return false;
  const observedAt = input.observedAt ?? new Date();
  if (!Number.isFinite(observedAt.getTime())) return false;
  return prisma.$transaction(async (tx) => {
    await lockDashboardGuild(tx, input.guildId);
    const tracked = await tx.trackedMessage.findUnique({ where: { messageId: input.messageId } });
    if (!tracked || tracked.guildId !== input.guildId || tracked.channelId !== input.channelId ||
        tracked.featureType !== BATTLE_DAY_DASHBOARD_FEATURE || tracked.status !== "ACTIVE") return false;
    const epoch = readDashboardEpoch(tracked);
    if (!epoch || Date.parse(epoch.openedAtIso) > observedAt.getTime()) return false;
    const matched = epoch.clans.filter((clan) => clan.emojiId
      ? clan.emojiId === input.emoji.id
      : !input.emoji.id && (clan.emojiName ?? clan.emojiInline) === input.emoji.name);
    if (matched.length !== 1) return false;
    const clanTag = normalizeBattleClanTag(matched[0].clanTag);
    const key = { trackedMessageId: tracked.id, userId: input.userId, clanTag };
    if (input.action === "ADD") {
      const inserted = await tx.trackedMessageClaim.createMany({ data: [key], skipDuplicates: true });
      if (inserted.count !== 1) return false;
    } else {
      const removed = await tx.trackedMessageClaim.deleteMany({ where: key });
      if (removed.count !== 1) return false;
    }
    await tx.syncReactionHistory.create({ data: {
      guildId: tracked.guildId,
      syncTime: null,
      syncRootTrackedId: tracked.id,
      syncRootMessageId: tracked.messageId,
      trackedMessageId: tracked.id,
      messageId: tracked.messageId,
      discordUserId: input.userId,
      clanTag,
      action: input.action,
      observationPhase: "CLAIM_EPOCH",
      observedAt,
    } });
    return true;
  });
}

export async function readActiveDashboardClaimStatus(guildId: string, messageId?: string | null) {
  if (!guildId) return null;
  const rows = await prisma.trackedMessage.findMany({
    where: { guildId, ...(messageId ? { messageId } : {}),
      featureType: BATTLE_DAY_DASHBOARD_FEATURE, status: "ACTIVE" },
    include: { claims: { select: { clanTag: true, userId: true } } },
    take: 2,
  });
  if (!rows || rows.length !== 1 || rows[0].guildId !== guildId ||
      rows[0].featureType !== BATTLE_DAY_DASHBOARD_FEATURE || rows[0].status !== "ACTIVE") return null;
  const epoch = readDashboardEpoch(rows[0]);
  return epoch ? { ...rows[0], epoch } : null;
}

/** Purpose: tell whether a sync has passed since this dashboard opened, without exposing its time. */
export async function hasSyncPassedSinceDashboardOpened(
  guildId: string,
  epoch: DashboardClaimEpoch,
  now: Date = new Date(),
): Promise<boolean> {
  const [latestCycle, elapsedSchedule] = await Promise.all([
    prisma.syncCycle.findFirst({
      where: { guildId, syncTime: { lte: now } }, orderBy: { syncTime: "desc" }, select: { id: true },
    }),
    prisma.scheduledSyncPost.findFirst({
      where: {
        guildId, syncTime: { gt: new Date(epoch.openedAtIso), lte: now },
        status: { notIn: ["REPLACED", "CANCELLED"] },
      },
      select: { id: true },
    }),
  ]);
  return Boolean(elapsedSchedule) || Boolean(latestCycle && latestCycle.id !== epoch.openingCycleId);
}

/** Purpose: the legacy 💤 reaction is seeded only while a guild has no active dashboard. */
export async function hasActiveDashboard(guildId: string): Promise<boolean> {
  const row = await prisma.trackedMessage.findFirst({
    where: { guildId, featureType: BATTLE_DAY_DASHBOARD_FEATURE, status: "ACTIVE" },
    select: { id: true },
  });
  return Boolean(row);
}

/** Dashboard claims replace legacy announcement reminder opt-ins only; never count as spins. */
export async function readDashboardReminderOptIns(input: {
  guildId: string;
  rootMessageId: string;
  scheduledSyncTime: Date;
  now: Date;
  maxLateMs?: number;
}): Promise<Array<{ clanTag: string; userId: string }> | null> {
  const { guildId, scheduledSyncTime, now } = input;
  const lateMs = input.maxLateMs ?? 60 * 60_000;
  if (scheduledSyncTime.getTime() + lateMs <= now.getTime()) return null;
  return prisma.$transaction(async (tx) => {
    const rows = await tx.trackedMessage.findMany({
      where: { guildId, featureType: BATTLE_DAY_DASHBOARD_FEATURE, status: "ACTIVE" },
      include: { claims: { where: { createdAt: { lte: scheduledSyncTime } }, select: { clanTag: true, userId: true } } },
      take: 2,
    });
    if (rows.length !== 1) return null;
    const epoch = readDashboardEpoch(rows[0]);
    if (!epoch || Date.parse(epoch.openedAtIso) >= scheduledSyncTime.getTime()) return null;
    const openingCycle = await tx.syncCycle.findFirst({
      where: { guildId, syncTime: { lte: now } },
      orderBy: { syncTime: "desc" },
      select: { id: true, syncNumber: true, syncTime: true },
    });
    if (openingCycle?.id !== epoch.openingCycleId || openingCycle.syncNumber !== epoch.openingSyncNumber) return null;
    // Do not look for an arbitrary future schedule: an elapsed surviving boundary
    // means this epoch has already had its next sync, even if its next dashboard failed.
    const following = await tx.scheduledSyncPost.findFirst({
      where: {
        guildId, syncTime: { gt: openingCycle.syncTime },
        status: { notIn: ["REPLACED", "CANCELLED"] },
      },
      orderBy: { syncTime: "asc" },
      select: { syncTime: true },
    });
    if (following?.syncTime.getTime() !== scheduledSyncTime.getTime()) return null;
    const activeRoot = await tx.trackedMessage.findFirst({
      where: { guildId, featureType: "SYNC_TIME_POST", status: "ACTIVE", referenceId: null },
      orderBy: [{ createdAt: "desc" }, { messageId: "desc" }],
      select: { messageId: true },
    });
    if (activeRoot?.messageId !== input.rootMessageId) return null;
    const participants = new Set(epoch.clans.map((clan) => normalizeBattleClanTag(clan.clanTag)));
    return rows[0].claims.filter((claim) => participants.has(normalizeBattleClanTag(claim.clanTag)));
  }, { isolationLevel: "RepeatableRead" });
}
