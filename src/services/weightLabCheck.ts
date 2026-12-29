import type { Prisma } from "@prisma/client";
import { prisma } from "../prisma";
import { WEIGHT_CHECK_POINTS } from "./weightLabCheckPoints";

/**
 * "Verified" war weight: a member's measured weight that agrees with what their village export suggests. It is an
 * estimate-based check, not a game reading, and does not prove the export is genuine or who owns the account.
 * Nothing is stored; the answer is worked out from saved history, so a refit applies to every saved entry.
 */

/**
 * The fitted line: weight = the Town Hall's start + slope × upgrade points. Fitted 2026-12-27 on 29 exports with
 * measured weights from 14 accounts of one player. Predicting an account left out of the fit, the worst miss was
 * 1,266. Town Halls without a start failed that test (16, 19: misses above 4,000) or had a single account
 * (13, 14), so they are never verified. To refit, change only this object and its version.
 */
export const WEIGHT_CHECK_MODEL = {
  version: "2026-12-27",
  slope: 0.0918915,
  starts: { 15: 103882, 17: 109951, 18: 109750 } as Readonly<Record<number, number>>,
  tolerance: 2000,
  validDays: 30,
} as const;

const DAY_MS = 24 * 60 * 60_000;

export type WeightCheckReason = "storage_reading" | "unsupported_town_hall" | "unknown_levels" | "too_far" | "export_too_old" | "town_hall_changed" | "relinked";
export type WeightCheck = { entryId: string; measuredWeight: number } & (
  | { status: "verified"; expiresAt: string }
  | { status: "unverified"; reason: WeightCheckReason }
);

/**
 * The largest number read as one storage: a fifth of that Town Hall's top FWA band for TH9 to 14, and of the
 * highest known total (TH19, 190,000) from TH15, where real totals start above 100,000.
 */
const LOW_STORAGE_LIMITS: Readonly<Record<number, number>> = { 9: 14_000, 10: 18_000, 11: 22_000, 12: 24_000, 13: 26_000, 14: 28_000 };

export type WeightLabMeasurementMode = "auto" | "total" | "storage";
export type StoredWeightResolution = { total: number; storageReading: boolean; ambiguousLegacy: boolean };

/** Resolve raw saved input once from its recorded mode; null mode is a legacy row. */
export function resolveStoredWeight(
  measuredWeight: number, townHall: number, measurementMode: WeightLabMeasurementMode | null = null,
): StoredWeightResolution {
  const multiplier = townHall === 8 ? 4 : townHall >= 9 ? 5 : null;
  const inferredLimit = townHall >= 9 ? (LOW_STORAGE_LIMITS[townHall] ?? 38_000) : null;
  const inferredStorage = inferredLimit !== null && measuredWeight <= inferredLimit;
  if (measurementMode === "total") return { total: measuredWeight, storageReading: false, ambiguousLegacy: false };
  if (measurementMode === "storage") {
    return multiplier === null
      ? { total: measuredWeight, storageReading: false, ambiguousLegacy: false }
      : { total: measuredWeight * multiplier, storageReading: true, ambiguousLegacy: false };
  }
  if (inferredStorage && multiplier !== null) {
    return { total: measuredWeight * multiplier, storageReading: true, ambiguousLegacy: measurementMode === null };
  }
  return { total: measuredWeight, storageReading: false, ambiguousLegacy: false };
}

/** Total visible weight used by history, profiles, cards and checks. */
export function totalWarWeight(measuredWeight: number, townHall: number, measurementMode: WeightLabMeasurementMode | null = null): number {
  return resolveStoredWeight(measuredWeight, townHall, measurementMode).total;
}

/** Purpose: total upgrade points of the standing defenses, traps and walls; null when a level is not in the table. */
export function villageUpgradePoints(village: unknown): number | null {
  const { buildings, traps } = (village ?? {}) as Record<"buildings" | "traps", Array<{ data: number; lvl?: number; cnt?: number }> | undefined>;
  let total = 0;
  for (const row of [...(buildings ?? []), ...(traps ?? [])]) {
    const levels = WEIGHT_CHECK_POINTS[row.data];
    // Level 0 is still being built or merged and adds nothing yet.
    if (!levels || !row.lvl) continue;
    const points = levels[row.lvl];
    if (points === undefined) return null;
    total += points * (row.cnt ?? 1);
  }
  return total;
}

/** Purpose: the part of the check that depends only on the saved export and weight. */
export function compareWithVillage(village: unknown, townHall: number, measuredWeight: number): WeightCheckReason | null {
  const start = WEIGHT_CHECK_MODEL.starts[townHall];
  if (start === undefined) return "unsupported_town_hall";
  const points = villageUpgradePoints(village);
  if (points === null) return "unknown_levels";
  return Math.abs(measuredWeight - (start + WEIGHT_CHECK_MODEL.slope * points)) <= WEIGHT_CHECK_MODEL.tolerance ? null : "too_far";
}

/** Purpose: whether the tag has been unlinked or has changed hands since the entry was saved. */
async function relinkedSince(db: Prisma.TransactionClient, playerTag: string, since: Date): Promise<boolean> {
  const before = await db.playerLinkOwnershipEvent.findFirst({
    where: { playerTag, recordedAt: { lte: since } }, orderBy: { id: "desc" }, select: { ownerIdentityId: true },
  });
  const later = await db.playerLinkOwnershipEvent.findMany({
    where: { playerTag, recordedAt: { gt: since } }, select: { kind: true, ownerIdentityId: true },
  });
  const owners = new Set([before, ...later].map((event) => event?.ownerIdentityId).filter(Boolean));
  return later.some((event) => event.kind === "REMOVED") || owners.size > 1;
}

/**
 * Purpose: check the newest export a member saved for a tag; null when they saved none. The caller must already
 * have established that the member holds the tag.
 */
export async function readWeightCheck(
  discordUserId: string, playerTag: string, now = Date.now(), db: Prisma.TransactionClient = prisma,
): Promise<WeightCheck | null> {
  const row = await db.weightLabAnalysis.findFirst({
    where: { discordUserId, playerTag },
    orderBy: [{ exportCapturedAt: "desc" }, { createdAt: "desc" }],
    select: { id: true, measuredWeight: true, measurementMode: true, townHall: true, village: true, exportCapturedAt: true, createdAt: true },
  });
  if (!row) return null;
  const resolved = resolveStoredWeight(row.measuredWeight, row.townHall, row.measurementMode as WeightLabMeasurementMode | null);
  const base = { entryId: row.id, measuredWeight: resolved.total };
  const unverified = (reason: WeightCheckReason): WeightCheck => ({ ...base, status: "unverified", reason });

  // A converted number was never checked as typed, so it stays unverified.
  if (resolved.storageReading) return unverified("storage_reading");
  const reason = compareWithVillage(row.village, row.townHall, resolved.total);
  if (reason) return unverified(reason);
  const expiresAt = row.exportCapturedAt.getTime() + WEIGHT_CHECK_MODEL.validDays * DAY_MS;
  if (now > expiresAt) return unverified("export_too_old");
  const current = await db.playerCurrent.findUnique({ where: { playerTag }, select: { townHall: true } });
  if (current?.townHall && current.townHall !== row.townHall) return unverified("town_hall_changed");
  if (await relinkedSince(db, playerTag, row.createdAt)) return unverified("relinked");
  return { ...base, status: "verified", expiresAt: new Date(expiresAt).toISOString() };
}
