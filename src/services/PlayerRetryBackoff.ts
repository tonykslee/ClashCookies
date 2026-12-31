/** Delay before a failed or unknown tag is retried; doubles per consecutive miss up to the maximum. */
export const LINKED_PLAYER_RETRY_BASE_DELAY_MS = 30 * 60 * 1000;
export const LINKED_PLAYER_RETRY_MAX_DELAY_MS = 24 * 60 * 60 * 1000;

export type PlayerRetryState = {
  consecutiveFailures: number;
  nextEligibleAtMs: number;
};

/** Purpose: schedule the next attempt for one tag after another unsuccessful request. */
export function nextPlayerRetryState(
  previous: PlayerRetryState | undefined,
  nowMs: number,
): PlayerRetryState {
  const consecutiveFailures = (previous?.consecutiveFailures ?? 0) + 1;
  const delayMs = Math.min(
    LINKED_PLAYER_RETRY_MAX_DELAY_MS,
    LINKED_PLAYER_RETRY_BASE_DELAY_MS * 2 ** (consecutiveFailures - 1),
  );
  return { consecutiveFailures, nextEligibleAtMs: nowMs + delayMs };
}
