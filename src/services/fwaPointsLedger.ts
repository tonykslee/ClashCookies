import {
  computeWarPointsDeltaForTest,
  normalizeTag,
  type MatchType,
} from "./war-events/core";
import { classifyOpponentInfo } from "./fwa-feeds/FwaClanMatchStatsCurrentSyncService";

const HOUR_MS = 60 * 60 * 1000;
/** A war day is exactly 24h; the tolerance absorbs source rounding. */
const WAR_DAY_MS = 24 * HOUR_MS;
const SAME_WAR_TOLERANCE_MS = HOUR_MS;

/** A balance read while its matchup was still being fought, so before that war's result. */
export type LedgerAnchor = {
  opponentTag: string;
  syncNumber: number;
  balance: number;
  observedAt: Date;
  /** Known for points-sync rows; a points page alone does not say. */
  warStartTime: Date | null;
  sourceClanTag: string;
};

export type LedgerWarLogRow = {
  opponentTag: string;
  endTime: Date;
  result: string | null;
  teamSize: number;
  clanStars: number | null;
  opponentStars: number | null;
  clanDestructionPercentage: number | null;
  opponentDestructionPercentage: number | null;
  opponentInfo: string | null;
};

/** This clan's own canonical history, which knows match types the war log cannot (MM). */
export type LedgerHistoryRow = {
  opponentTag: string | null;
  warStartTime: Date;
  matchType: MatchType | null;
};

export type LedgerResult =
  | { ok: true; balance: number; anchor: LedgerAnchor; appliedWars: number }
  | { ok: false; reason: string };

type War = LedgerWarLogRow & { startMs: number };

const fail = (reason: string): LedgerResult => ({ ok: false, reason });

function near(left: number, right: number): boolean {
  return Math.abs(left - right) <= SAME_WAR_TOLERANCE_MS;
}

/** Purpose: collapse repeated observations of one war; disagreeing copies are contradictory. */
function distinctWars(rows: LedgerWarLogRow[]): War[] | null {
  const wars: War[] = [];
  const sorted = [...rows].sort((left, right) => left.endTime.getTime() - right.endTime.getTime());
  for (const row of sorted) {
    const war = { ...row, startMs: row.endTime.getTime() - WAR_DAY_MS };
    const previous = wars[wars.length - 1];
    if (!previous || !near(previous.startMs, war.startMs)) {
      wars.push(war);
      continue;
    }
    if (
      normalizeTag(previous.opponentTag) !== normalizeTag(war.opponentTag) ||
      String(previous.result ?? "").toLowerCase() !== String(war.result ?? "").toLowerCase()
    ) {
      return null;
    }
  }
  return wars;
}

/** Purpose: accept a logged result only when the logged stars and destruction agree with it. */
function verifiedResult(war: LedgerWarLogRow): "WIN" | "LOSE" | "TIE" | null {
  const raw = String(war.result ?? "").trim().toUpperCase();
  if (raw !== "WIN" && raw !== "LOSE" && raw !== "TIE") return null;
  const { clanStars, opponentStars, clanDestructionPercentage, opponentDestructionPercentage } = war;
  if (clanStars === null || opponentStars === null) return raw;
  if (clanStars !== opponentStars) {
    return raw === (clanStars > opponentStars ? "WIN" : "LOSE") ? raw : null;
  }
  if (clanDestructionPercentage === null || opponentDestructionPercentage === null) return raw;
  const scored = clanDestructionPercentage === opponentDestructionPercentage
    ? "TIE"
    : clanDestructionPercentage > opponentDestructionPercentage ? "WIN" : "LOSE";
  return raw === scored ? raw : null;
}

/** Purpose: whether a blacklist war's award is certain without the points site. */
export function isDefiniteBlacklistAward(input: {
  outcome: "WIN" | "LOSE" | "TIE" | null;
  clanStars: number | null;
  clanDestruction: number | null;
  teamSize: number | null;
}): boolean {
  if (input.outcome === null) return false;
  if (input.outcome === "WIN") return true;
  if (input.clanDestruction !== null && input.clanDestruction >= 60) return true;
  return input.teamSize !== null && input.clanStars === input.teamSize * 3;
}

/** Purpose: one completed war's point change, or null when it cannot be known. */
function warDelta(war: War, matchType: MatchType, balance: number): number | null {
  if (matchType === "MM") return 0;
  const outcome = verifiedResult(war);
  if (outcome === null) return null;
  if (
    matchType === "BL" &&
    !isDefiniteBlacklistAward({
      outcome,
      clanStars: war.clanStars,
      clanDestruction: war.clanDestructionPercentage,
      teamSize: war.teamSize,
    })
  ) {
    return null;
  }
  return computeWarPointsDeltaForTest({
    matchType,
    before: balance,
    after: null,
    finalResult: {
      clanStars: war.clanStars,
      opponentStars: war.opponentStars,
      clanDestruction: war.clanDestructionPercentage,
      opponentDestruction: war.opponentDestructionPercentage,
      warEndTime: war.endTime,
      resultLabel: outcome,
    },
    teamSize: war.teamSize,
  });
}

/** Purpose: the war-log type, overridden by this clan's own history where it exists. */
function warMatchType(war: War, history: LedgerHistoryRow[]): MatchType {
  const own = history.find(
    (row) =>
      normalizeTag(row.opponentTag ?? "") === normalizeTag(war.opponentTag) &&
      near(row.warStartTime.getTime(), war.startMs),
  );
  if (own?.matchType) return own.matchType;
  const info = classifyOpponentInfo(war.opponentInfo);
  return info === "FWA" ? "FWA" : info === "BLACKLISTED" ? "BL" : null;
}

/** Purpose: whether a balance was read between a war's matchmaking and its end. */
function observedDuringWar(anchor: LedgerAnchor, startMs: number): boolean {
  const observed = anchor.observedAt.getTime();
  return observed >= startMs - WAR_DAY_MS && observed < startMs + WAR_DAY_MS;
}

/**
 * Purpose: carry the newest pre-war balance forward through every later completed war.
 * Each sync must be covered by exactly one logged war; anything else fails closed.
 */
export function reconstructFwaPoints(input: {
  anchors: LedgerAnchor[];
  warLog: LedgerWarLogRow[];
  history: LedgerHistoryRow[];
  activeWar: { warStartTime: Date; opponentTag: string; syncNumber: number };
}): LedgerResult {
  const activeStartMs = input.activeWar.warStartTime.getTime();
  const activeOpponent = normalizeTag(input.activeWar.opponentTag);
  const wars = distinctWars(
    input.warLog.filter((row) => row.endTime.getTime() <= activeStartMs),
  );
  if (wars === null) return fail("war_log_contradiction");

  const placed = input.anchors.flatMap((anchor) => {
    const opponentTag = normalizeTag(anchor.opponentTag);
    if (anchor.syncNumber === input.activeWar.syncNumber) {
      const current = opponentTag === activeOpponent &&
        (anchor.warStartTime === null || near(anchor.warStartTime.getTime(), activeStartMs)) &&
        observedDuringWar(anchor, activeStartMs);
      return current ? [{ anchor, warIndex: wars.length }] : [];
    }
    if (anchor.syncNumber > input.activeWar.syncNumber) return [];
    const warIndex = wars.findIndex(
      (war) =>
        normalizeTag(war.opponentTag) === opponentTag &&
        (anchor.warStartTime === null || near(anchor.warStartTime.getTime(), war.startMs)) &&
        observedDuringWar(anchor, war.startMs),
    );
    return warIndex < 0 ? [] : [{ anchor, warIndex }];
  });
  if (placed.length === 0) return fail("no_trustworthy_baseline");

  const newestSync = Math.max(...placed.map((entry) => entry.anchor.syncNumber));
  const newest = placed.filter((entry) => entry.anchor.syncNumber === newestSync);
  if (new Set(newest.map((entry) => entry.anchor.balance)).size > 1) {
    return fail("baseline_contradiction");
  }

  const { anchor, warIndex } = newest[0];
  const chain = wars.slice(warIndex);
  if (chain.length !== input.activeWar.syncNumber - anchor.syncNumber) {
    return fail("war_log_history_incomplete");
  }
  let balance = anchor.balance;
  for (const war of chain) {
    const matchType = warMatchType(war, input.history);
    if (matchType === null) return fail("war_match_type_unknown");
    const delta = warDelta(war, matchType, balance);
    if (delta === null) return fail("war_points_unconfirmed");
    balance += delta;
  }
  return { ok: true, balance, anchor, appliedWars: chain.length };
}
