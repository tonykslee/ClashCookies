import { classifyOpponentInfo } from "./fwaOpponentInfo";

/**
 * Purpose: what one sync was, from stored war evidence only. Anything the evidence cannot prove is `unknown`. Pure.
 */
export type SyncOutcome = "mismatch" | "win" | "loss" | "blacklisted" | "upset" | "unknown";

/** A war lost on purpose is only "won anyway" above this many stars. */
const UPSET_STARS_OVER = 100;

const upper = (value: string | null | undefined) => String(value ?? "").trim().toUpperCase();

function fromResult(actual: string): SyncOutcome {
  if (actual === "WIN") return "win";
  return actual === "LOSE" ? "loss" : "unknown";
}

/** Purpose: one archived war (`ClanWarHistory`). The expected result is only ever the stored one. */
export function syncFromHistory(war: {
  matchType: string | null;
  expectedOutcome: string | null;
  actualOutcome: string | null;
  clanStars: number | null;
}): SyncOutcome {
  if (war.matchType === "MM") return "mismatch";
  if (war.matchType === "BL") return "blacklisted";
  if (war.matchType !== "FWA") return "unknown";
  const outcome = fromResult(upper(war.actualOutcome));
  return outcome === "win" && upper(war.expectedOutcome) === "LOSE" && (war.clanStars ?? 0) > UPSET_STARS_OVER
    ? "upset"
    : outcome;
}

/**
 * Purpose: one stored FWA war log row. It names FWA and blacklisted opponents only; it cannot show a mismatch and
 * holds no expected result.
 */
export function syncFromFeed(war: { opponentInfo: string | null; result: string | null }): SyncOutcome {
  const opponent = classifyOpponentInfo(war.opponentInfo);
  if (opponent === "BLACKLISTED") return "blacklisted";
  return opponent === "FWA" ? fromResult(upper(war.result)) : "unknown";
}
