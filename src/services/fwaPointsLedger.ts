import {
  computeWarPointsDeltaForTest,
  normalizeTag,
  type MatchType,
} from "./war-events/core";
import { classifyOpponentInfo } from "./fwa-feeds/FwaClanMatchStatsCurrentSyncService";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
/** A war day is exactly 24h; the tolerance absorbs small source differences. */
const WAR_DAY_MS = 24 * HOUR_MS;
const SAME_WAR_TOLERANCE_MS = HOUR_MS;
/**
 * FWAStats dates many war-log rows to the day only. The date is read as the truncated end date;
 * a page read this close before it is still not trusted as pre-war, in case it was rounded up.
 */
const DATED_ROW_SAFETY_MS = 12 * HOUR_MS;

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

/** A logged war with the bounds its end time allows. */
type War = LedgerWarLogRow & {
  dated: boolean;
  endMinMs: number;
  endMaxMs: number;
  /** A balance read before this is certainly from before the war's result. */
  preResultBeforeMs: number;
};

const fail = (reason: string): LedgerResult => ({ ok: false, reason });

function near(left: number, right: number): boolean {
  return Math.abs(left - right) <= SAME_WAR_TOLERANCE_MS;
}

/** Purpose: keep the precision of a logged end time instead of treating a bare date as exact. */
function toWar(row: LedgerWarLogRow): War {
  const endMs = row.endTime.getTime();
  const dated = endMs % DAY_MS === 0;
  return {
    ...row,
    dated,
    endMinMs: dated ? endMs : endMs - SAME_WAR_TOLERANCE_MS,
    endMaxMs: dated ? endMs + DAY_MS : endMs + SAME_WAR_TOLERANCE_MS,
    preResultBeforeMs: dated ? endMs - DATED_ROW_SAFETY_MS : endMs,
  };
}

/** Purpose: whether a war that started at `startMs` can be this logged row. */
function startedAt(war: War, startMs: number): boolean {
  const endMs = startMs + WAR_DAY_MS;
  return endMs >= war.endMinMs && endMs <= war.endMaxMs;
}

/** Purpose: collapse repeated observations of one war; disagreeing copies are contradictory. */
function distinctWars(rows: LedgerWarLogRow[]): War[] | null {
  const wars: War[] = [];
  const sorted = rows.map(toWar).sort((left, right) => left.endTime.getTime() - right.endTime.getTime());
  for (const war of sorted) {
    const previous = wars[wars.length - 1];
    // One clan's wars end at least 47h apart, so rows whose possible end times overlap are one war.
    const overlaps = previous && (previous.dated && war.dated
      ? previous.endMinMs === war.endMinMs
      : war.endMinMs <= previous.endMaxMs && previous.endMinMs <= war.endMaxMs);
    if (!overlaps) {
      wars.push(war);
      continue;
    }
    if (
      normalizeTag(previous.opponentTag) !== normalizeTag(war.opponentTag) ||
      String(previous.result ?? "").toLowerCase() !== String(war.result ?? "").toLowerCase()
    ) {
      return null;
    }
    // Keep the more precise copy.
    if (previous.dated && !war.dated) wars[wars.length - 1] = war;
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
  const own = history.filter(
    (row) =>
      normalizeTag(row.opponentTag ?? "") === normalizeTag(war.opponentTag) &&
      startedAt(war, row.warStartTime.getTime()),
  );
  const ownTypes = new Set(own.map((row) => row.matchType).filter(Boolean));
  if (ownTypes.size > 1) return null;
  if (ownTypes.size === 1) return [...ownTypes][0];
  const info = classifyOpponentInfo(war.opponentInfo);
  return info === "FWA" ? "FWA" : info === "BLACKLISTED" ? "BL" : null;
}

/** Purpose: whether a balance was read between a logged war's matchmaking and its end. */
function observedDuringWar(anchor: LedgerAnchor, war: War): boolean {
  const observed = anchor.observedAt.getTime();
  // An exact start known from the anchor is better evidence than the row's end time.
  if (anchor.warStartTime) {
    const startMs = anchor.warStartTime.getTime();
    return startedAt(war, startMs) &&
      observed >= startMs - WAR_DAY_MS && observed < startMs + WAR_DAY_MS;
  }
  return observed >= war.endMinMs - 2 * WAR_DAY_MS && observed < war.preResultBeforeMs;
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
      const observed = anchor.observedAt.getTime();
      const current = opponentTag === activeOpponent &&
        (anchor.warStartTime === null || near(anchor.warStartTime.getTime(), activeStartMs)) &&
        observed >= activeStartMs - WAR_DAY_MS && observed < activeStartMs + WAR_DAY_MS;
      return current ? [{ anchor, warIndex: wars.length }] : [];
    }
    if (anchor.syncNumber > input.activeWar.syncNumber) return [];
    const matches = wars.flatMap((war, index) =>
      normalizeTag(war.opponentTag) === opponentTag && observedDuringWar(anchor, war) ? [index] : []);
    // A rematch that fits twice cannot say which war this balance preceded.
    return matches.length === 1 ? [{ anchor, warIndex: matches[0] }] : [];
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
