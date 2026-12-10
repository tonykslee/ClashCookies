export const PLAYER_CURRENT_SIGNUP_MAX_AGE_MS = 6 * 60 * 60 * 1000;

/** PlayerCurrent.lastSource values that mean the row came from a full live player API observation. */
export const AUTHORITATIVE_LIVE_PLAYER_CURRENT_SOURCES = [
  "live_refresh",
  "accounts-refresh",
  "activity_observe",
];

/** Purpose: identify PlayerCurrent sources that represent a full live player API observation. */
export function isAuthoritativeLivePlayerCurrentSource(source: unknown): boolean {
  const normalized = String(source ?? "").trim().toLowerCase();
  return AUTHORITATIVE_LIVE_PLAYER_CURRENT_SOURCES.includes(normalized);
}

export type PlayerCurrentSignupLike = {
  lastFetchedAt: Date | null | undefined;
} | null | undefined;

/** Purpose: keep signup/current-player freshness checks shared without creating service cycles. */
export function isPlayerCurrentStaleForSignup(
  record: PlayerCurrentSignupLike,
  now: Date,
  maxAcceptedAgeMs = PLAYER_CURRENT_SIGNUP_MAX_AGE_MS,
): boolean {
  if (!record?.lastFetchedAt) {
    return true;
  }
  return now.getTime() - record.lastFetchedAt.getTime() >= maxAcceptedAgeMs;
}
