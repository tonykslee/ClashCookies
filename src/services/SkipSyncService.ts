import type { Prisma } from "@prisma/client";
import { prisma } from "../prisma";
import { parseCocApiTime } from "../utils/cocTime";
import { isHeldByAnotherWar, nextWarId } from "./war-events/warIdAllocator";

// A SKIP is a clan's nonparticipation in one canonical sync. Its only record is a
// ClanWarHistory row for that clan at the sync time; CurrentWar is never changed (#2279).

const SKIP_OPPONENT_TAG = "#SKIP";

export type SkipSyncTarget = { syncNumber: number; syncTime: Date };

export type SkipSyncDeclineReason =
  | "no_started_sync"
  | "later_sync_cancelled"
  | "sync_number_unavailable"
  | "sync_changed"
  | "clan_not_owned_by_guild"
  | "live_war_unverified"
  | "clan_in_war"
  | "sync_has_war"
  | "conflicting_skip_record";

export type SkipSyncTargetResolution =
  | { ok: true; target: SkipSyncTarget }
  | { ok: false; reason: SkipSyncDeclineReason };

export type SkipSyncResult =
  | {
      status: "recorded" | "already_recorded" | "removed" | "already_removed";
      target: SkipSyncTarget;
    }
  | { status: "declined"; reason: SkipSyncDeclineReason };

export type SkipSyncLiveWar = {
  state?: string | null;
  preparationStartTime?: string | null;
  startTime?: string | null;
} | null;

type SkipSyncReadDb = Pick<
  Prisma.TransactionClient,
  "scheduledSyncPost" | "syncCycle" | "clanWarHistory" | "currentWar" | "trackedClan"
>;

export type SkipSyncDb = SkipSyncReadDb & {
  $transaction: <T>(run: (tx: Prisma.TransactionClient) => Promise<T>) => Promise<T>;
};

function toHashTag(value: string): string {
  return `#${String(value ?? "").trim().toUpperCase().replace(/^#/, "")}`;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** Purpose: read the clan's stored mail settings, which may predate the versioned wrapper. */
function readMailSettings(stored: unknown): Record<string, unknown> {
  const root = asRecord(stored) ?? {};
  return typeof root.version === "number" ? (asRecord(root.data) ?? root) : root;
}

/** Purpose: bind a button to one exact sync boundary and its number. */
export function encodeSkipSyncToken(target: SkipSyncTarget): string {
  return `${Math.floor(target.syncTime.getTime() / 1000).toString(36)}-${target.syncNumber}`;
}

/** Purpose: explain a declined SKIP action to the leader. */
export function describeSkipSyncDecline(reason: SkipSyncDeclineReason): string {
  const messages: Record<SkipSyncDeclineReason, string> = {
    no_started_sync: "No scheduled sync has started yet.",
    later_sync_cancelled:
      "A later sync was cancelled or replaced, so the skipped sync is unclear.",
    sync_number_unavailable:
      "The latest sync has no confirmed sync number yet. Try again once another clan's FWA war for it is detected.",
    sync_changed: "A newer sync has started. Run /fwa match again.",
    clan_not_owned_by_guild: "This server does not solely track that clan.",
    live_war_unverified: "The clan's live war could not be checked. Try again shortly.",
    clan_in_war: "The clan is in a war.",
    sync_has_war: "The clan already has a war for this sync.",
    conflicting_skip_record:
      "A SKIP record for this sync does not match its recorded time and needs a reviewed correction.",
  };
  return messages[reason];
}

/**
 * Purpose: select the latest started scheduled sync and require its canonical number.
 * An older numbered sync is never used in its place.
 */
export async function resolveSkipSyncTarget(
  guildId: string,
  now: Date = new Date(),
  db: SkipSyncReadDb = prisma,
): Promise<SkipSyncTargetResolution> {
  const schedule = await db.scheduledSyncPost.findFirst({
    where: {
      guildId,
      status: { notIn: ["CANCELLED", "REPLACED"] },
      syncTime: { lte: now },
    },
    orderBy: { syncTime: "desc" },
    select: { syncTime: true },
  });
  if (!schedule) return { ok: false, reason: "no_started_sync" };
  // Same rule as active-war resolution: a later terminal schedule makes the boundary unclear.
  const laterTerminal = await db.scheduledSyncPost.findFirst({
    where: {
      guildId,
      status: { in: ["CANCELLED", "REPLACED"] },
      syncTime: { gt: schedule.syncTime, lte: now },
    },
    select: { syncTime: true },
  });
  if (laterTerminal) return { ok: false, reason: "later_sync_cancelled" };
  const cycle = await db.syncCycle.findUnique({
    where: { guildId_syncTime: { guildId, syncTime: schedule.syncTime } },
    select: { syncNumber: true },
  });
  if (!cycle) return { ok: false, reason: "sync_number_unavailable" };
  return {
    ok: true,
    target: { syncNumber: cycle.syncNumber, syncTime: schedule.syncTime },
  };
}

/** Purpose: derive which clans are recorded as skipping the latest started sync. */
export async function findSkippedClans(
  guildId: string,
  clanTags: string[],
  now: Date = new Date(),
  db: SkipSyncReadDb = prisma,
): Promise<{ syncToken: string; clanTags: Set<string> } | null> {
  if (clanTags.length === 0) return null;
  const resolution = await resolveSkipSyncTarget(guildId, now, db);
  if (!resolution.ok) return null;
  const rows = await db.clanWarHistory.findMany({
    where: {
      clanTag: { in: clanTags.map(toHashTag) },
      matchType: "SKIP",
      syncNumber: resolution.target.syncNumber,
      warStartTime: resolution.target.syncTime,
      opponentTag: SKIP_OPPONENT_TAG,
    },
    select: { clanTag: true },
  });
  return {
    syncToken: encodeSkipSyncToken(resolution.target),
    clanTags: new Set(rows.map((row) => toHashTag(row.clanTag).slice(1))),
  };
}

/** Purpose: require a verified live lookup showing no war that belongs to this sync. */
function checkLiveWar(
  liveWar: SkipSyncLiveWar,
  target: SkipSyncTarget,
): SkipSyncDeclineReason | null {
  const state = String(liveWar?.state ?? "");
  if (state === "preparation" || state === "inWar") return "clan_in_war";
  if (state === "notInWar") return null;
  if (state !== "warEnded") return "live_war_unverified";
  const startedMs =
    parseCocApiTime(liveWar?.preparationStartTime) ?? parseCocApiTime(liveWar?.startTime);
  if (startedMs === null) return "live_war_unverified";
  return startedMs >= target.syncTime.getTime() ? "sync_has_war" : null;
}

/** Purpose: require the guild to be the clan's only owner, since history rows have no guild. */
async function guildSolelyTracksClan(
  tx: SkipSyncReadDb,
  guildId: string,
  clanTag: string,
): Promise<boolean> {
  const rows = await tx.currentWar.findMany({
    where: { clanTag },
    select: { guildId: true },
  });
  return rows.length > 0 && rows.every((row) => row.guildId === guildId);
}

/** Purpose: serialize SKIP writes for one clan, then re-check the bound sync under that lock. */
async function withLockedSkipTarget(
  db: SkipSyncDb,
  input: { guildId: string; clanTag: string; syncToken: string; now?: Date },
  run: (tx: Prisma.TransactionClient, target: SkipSyncTarget) => Promise<SkipSyncResult>,
): Promise<SkipSyncResult> {
  return db.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`skip-sync:${input.clanTag}`}, 0))`;
    const resolution = await resolveSkipSyncTarget(input.guildId, input.now, tx);
    if (!resolution.ok) return { status: "declined", reason: resolution.reason };
    if (encodeSkipSyncToken(resolution.target) !== input.syncToken) {
      return { status: "declined", reason: "sync_changed" };
    }
    if (!(await guildSolelyTracksClan(tx, input.guildId, input.clanTag))) {
      return { status: "declined", reason: "clan_not_owned_by_guild" };
    }
    return run(tx, resolution.target);
  });
}

/** Purpose: record one clan's skipped sync without touching any war record. */
export async function recordSkipSync(
  input: {
    guildId: string;
    clanTag: string;
    clanName: string;
    syncToken: string;
    liveWar: SkipSyncLiveWar;
    now?: Date;
  },
  db: SkipSyncDb = prisma,
): Promise<SkipSyncResult> {
  const clanTag = toHashTag(input.clanTag);
  return withLockedSkipTarget(db, { ...input, clanTag }, async (tx, target) => {
    const declined = (reason: SkipSyncDeclineReason): SkipSyncResult => ({
      status: "declined",
      reason,
    });
    const liveReason = checkLiveWar(input.liveWar, target);
    if (liveReason) return declined(liveReason);

    // A war belongs to this sync when its preparation (or, if unknown, start) is not before it.
    const currentWar = await tx.currentWar.findUnique({
      where: { clanTag_guildId: { guildId: input.guildId, clanTag } },
      select: { prepStartTime: true, startTime: true },
    });
    const currentStart = currentWar?.prepStartTime ?? currentWar?.startTime ?? null;
    if (currentStart && currentStart.getTime() >= target.syncTime.getTime()) {
      return declined("sync_has_war");
    }
    const history = await tx.clanWarHistory.findMany({
      where: {
        clanTag,
        OR: [
          { syncNumber: target.syncNumber },
          { prepStartTime: { gte: target.syncTime } },
          { prepStartTime: null, warStartTime: { gte: target.syncTime } },
        ],
      },
      select: {
        matchType: true,
        syncNumber: true,
        warStartTime: true,
        opponentTag: true,
      },
    });
    if (history.some((row) => row.matchType !== "SKIP")) return declined("sync_has_war");
    if (history.length > 0) {
      const exact = history.every(
        (row) =>
          row.syncNumber === target.syncNumber &&
          row.warStartTime.getTime() === target.syncTime.getTime() &&
          row.opponentTag === SKIP_OPPONENT_TAG,
      );
      return exact
        ? { status: "already_recorded", target }
        : declined("conflicting_skip_record");
    }

    const tracked = await tx.trackedClan.findUnique({
      where: { tag: clanTag },
      select: { mailConfig: true },
    });
    if (!tracked) return declined("clan_not_owned_by_guild");
    const settings = readMailSettings(tracked.mailConfig);
    const syncUnix = Math.floor(target.syncTime.getTime() / 1000);
    // Re-recording the same sync after Undo keeps its warId; no other reference is reused.
    const saved = asRecord(settings.skipSyncHistory);
    const savedWarId =
      saved?.warStartUnix === syncUnix && Number.isInteger(saved.warId)
        ? (saved.warId as number)
        : null;
    const reusableWarId =
      savedWarId !== null &&
      !(await isHeldByAnotherWar(tx, savedWarId, {
        clanTag,
        warStartTime: target.syncTime,
      }))
        ? savedWarId
        : null;
    const created = await tx.clanWarHistory.create({
      data: {
        warId: reusableWarId ?? (await nextWarId(tx)),
        syncNumber: target.syncNumber,
        matchType: "SKIP",
        warStartTime: target.syncTime,
        clanName: input.clanName,
        clanTag,
        opponentName: "SKIP",
        opponentTag: SKIP_OPPONENT_TAG,
      },
      select: { warId: true },
    });
    await tx.trackedClan.update({
      where: { tag: clanTag },
      data: {
        mailConfig: {
          version: 1,
          data: {
            ...settings,
            skipSyncHistory: {
              warId: created.warId,
              warStartUnix: syncUnix,
              opponentTag: "SKIP",
            },
          },
        } as Prisma.InputJsonValue,
      },
    });
    return { status: "recorded", target };
  });
}

/** Purpose: remove only the SKIP row of the bound clan and sync. */
export async function undoSkipSync(
  input: { guildId: string; clanTag: string; syncToken: string; now?: Date },
  db: SkipSyncDb = prisma,
): Promise<SkipSyncResult> {
  const clanTag = toHashTag(input.clanTag);
  return withLockedSkipTarget(db, { ...input, clanTag }, async (tx, target) => {
    const removed = await tx.clanWarHistory.deleteMany({
      where: {
        clanTag,
        matchType: "SKIP",
        syncNumber: target.syncNumber,
        warStartTime: target.syncTime,
        opponentTag: SKIP_OPPONENT_TAG,
      },
    });
    return { status: removed.count > 0 ? "removed" : "already_removed", target };
  });
}
