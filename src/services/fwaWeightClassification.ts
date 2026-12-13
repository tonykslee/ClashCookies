export const WEIGHT_STALE_DAYS = 7;
export const WEIGHT_SEVERE_STALE_DAYS = 30;
export const FWA_WEIGHT_YELLOW_DAYS = 28;
export const FWA_WEIGHT_RED_DAYS = 42;

export type WeightHealthState = "recent" | "outdated" | "severely_outdated" | "unknown";
export type WeightSubmissionZone = "current" | "yellow" | "red" | "unknown";

/** Purpose: map numeric age values into the persisted weight-health buckets. */
export function getWeightHealthState(
  ageDays: number | null,
  staleThresholdDays = WEIGHT_STALE_DAYS,
  severeThresholdDays = WEIGHT_SEVERE_STALE_DAYS,
): WeightHealthState {
  if (ageDays === null || !Number.isFinite(ageDays)) return "unknown";
  if (ageDays >= severeThresholdDays) return "severely_outdated";
  if (ageDays > staleThresholdDays) return "outdated";
  return "recent";
}

/** Purpose: map a persisted submission age into the FWA timing zones. */
export function getWeightSubmissionZone(ageDays: number | null): WeightSubmissionZone {
  if (ageDays === null || !Number.isFinite(ageDays)) return "unknown";
  if (ageDays >= FWA_WEIGHT_RED_DAYS) return "red";
  if (ageDays >= FWA_WEIGHT_YELLOW_DAYS) return "yellow";
  return "current";
}
