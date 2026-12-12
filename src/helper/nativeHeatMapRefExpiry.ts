/** Purpose: age and expiry of a native reference. Expiry blocks operational use only; history stays readable. */

/** Provisional; not an owner-approved value. */
export const NATIVE_REFERENCE_PROVISIONAL_MAX_AGE_DAYS = 14;

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * UTC calendar days, so the value only changes at midnight and never reveals the time of the sync-driven rebuild.
 * Null when the production time is unknown.
 */
export function nativeReferenceAgeDays(producedAt: Date | null | undefined, now: Date): number | null {
  if (!producedAt || Number.isNaN(producedAt.getTime())) return null;
  return Math.max(0, Math.floor(now.getTime() / DAY_MS) - Math.floor(producedAt.getTime() / DAY_MS));
}

/** An unknown age fails closed. */
export function isNativeReferenceExpired(producedAt: Date | null | undefined, now: Date): boolean {
  const age = nativeReferenceAgeDays(producedAt, now);
  return age === null || age > NATIVE_REFERENCE_PROVISIONAL_MAX_AGE_DAYS;
}
