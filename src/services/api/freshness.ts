import { PLAYER_CURRENT_SIGNUP_MAX_AGE_MS } from "../PlayerCurrentFreshness";

/** Purpose: classify the selected observation without inventing evidence from unrelated row updates. */
export function observationFreshness(observedAt: Date | null | undefined, now: Date) {
  const timestamp = observedAt?.getTime() ?? NaN;
  if (!observedAt || !Number.isFinite(timestamp) || timestamp > now.getTime()) {
    return { status: "unknown" as const, observedAt: null };
  }
  return {
    status: now.getTime() - timestamp >= PLAYER_CURRENT_SIGNUP_MAX_AGE_MS ? "stale" as const : "fresh" as const,
    observedAt: observedAt.toISOString(),
  };
}
