import type { LayoutRecord } from "@prisma/client";

/** A link is expected to last this long after it was last submitted or confirmed. An estimate, never a guarantee. */
export const LAYOUT_ESTIMATED_LIFETIME_DAYS = 28;
/** Within this many days of the estimate a layout needs attention. */
export const LAYOUT_EXPIRING_SOON_DAYS = 7;

const DAY_MS = 24 * 60 * 60 * 1000;

export type LayoutFreshnessState = "broken" | "unknown" | "fresh" | "aging" | "expired";

export type LayoutFreshness = {
  state: LayoutFreshnessState;
  anchorAt: Date | null;
  estimatedExpiresAt: Date | null;
  expiringSoon: boolean;
};

/** Purpose: estimate expiration from the latest of submission and confirmation; opening or viewing never counts. */
export function estimateLayoutFreshness(
  layout: Pick<LayoutRecord, "submittedAt" | "lastConfirmedAt" | "brokenAt">,
  now: Date,
): LayoutFreshness {
  const times = [layout.submittedAt, layout.lastConfirmedAt].flatMap((at) => (at ? [at.getTime()] : []));
  const anchorAt = times.length ? new Date(Math.max(...times)) : null;
  const estimatedExpiresAt = anchorAt
    ? new Date(anchorAt.getTime() + LAYOUT_ESTIMATED_LIFETIME_DAYS * DAY_MS)
    : null;
  const remaining = estimatedExpiresAt ? estimatedExpiresAt.getTime() - now.getTime() : null;
  const expiringSoon = remaining !== null && remaining > 0 && remaining <= LAYOUT_EXPIRING_SOON_DAYS * DAY_MS;
  const state: LayoutFreshnessState = layout.brokenAt
    ? "broken"
    : remaining === null
      ? "unknown"
      : remaining <= 0
        ? "expired"
        : remaining <= (LAYOUT_ESTIMATED_LIFETIME_DAYS / 2) * DAY_MS
          ? "aging"
          : "fresh";
  return { state, anchorAt, estimatedExpiresAt, expiringSoon };
}
