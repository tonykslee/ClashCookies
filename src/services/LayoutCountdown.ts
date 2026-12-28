import type { LayoutRecord } from "@prisma/client";
import { LAYOUT_ALERT_STALE_AFTER_DAYS } from "./LayoutAlertConfigService";
import { deriveLayoutFreshnessTimestamp } from "./LayoutService";

const DAY_MS = 24 * 60 * 60 * 1000;

export type LayoutCountdownSource = Pick<LayoutRecord, "submittedAt" | "lastConfirmedAt"> & {
  lastOpenedAt?: Date | null;
};

export type LayoutCountdown = {
  anchor: Date;
  /** An estimate: opening a tracked link does not prove the game renewed the layout. */
  expiresAt: Date;
  basis: "opened" | "confirmed" | "submitted";
};

/**
 * Purpose: the one rule for a layout's estimated expiration. A tracked-link open restarts the countdown
 * only when it is later than the person-confirmed or submitted time, which `deriveLayoutFreshnessTimestamp`
 * still owns unchanged.
 */
export function deriveLayoutCountdown(layout: LayoutCountdownSource): LayoutCountdown | null {
  const verified = deriveLayoutFreshnessTimestamp(layout);
  const opened = layout.lastOpenedAt ?? null;
  const useOpened = opened !== null && (!verified || opened.getTime() > verified.getTime());
  const anchor = useOpened ? opened : verified;
  if (!anchor || !Number.isFinite(anchor.getTime())) return null;
  return {
    anchor,
    expiresAt: new Date(anchor.getTime() + LAYOUT_ALERT_STALE_AFTER_DAYS * DAY_MS),
    basis: useOpened ? "opened" : layout.lastConfirmedAt ? "confirmed" : "submitted",
  };
}
