import { normalizeFwaTag } from "./normalize";

/**
 * Purpose: read-only derivation of war episodes, pairing certainty and opponent classes from captured sightings (#2297).
 * Nothing here writes. Thresholds are applied at analysis time so they can change without losing evidence.
 */

const HOUR_MS = 3_600_000;

export type SightingRecord = {
  id: string;
  clanTag: string;
  opponentTag: string;
  observationId: string;
  previousFetchAt: Date | null;
  firstSeenAt: Date;
  lastSeenAt: Date;
  fetchCount: number;
  maxGapSeconds: number;
  sealedAt: Date | null;
  sealReason: string | null;
  clanInCatalog: boolean;
  clanCatalogWeightSubmitDate: Date | null;
  opponentInCatalog: boolean;
  opponentCatalogWeightSubmitDate: Date | null;
  opponentRegistryStatus: string;
  opponentRegistryFirstSeenAt: Date | null;
};

export type ExactWarRecord = {
  clanTag: string;
  opponentTag: string;
  matchType: string | null;
  warStartTime: Date;
  warEndTime: Date | null;
};

export type AnalysisOptions = {
  /** A gap between consecutive fetches above this makes an episode interrupted. Default 48 h (the sweep revisits a clan about every 18 h). */
  maxGapHours: number;
  /** A run longer than this is probably a stale feed or an unseen rematch. Default 96 h, as in the capture plan. */
  longRunHours: number;
  /** Two sides' first sightings further apart than this are not paired. Default 48 h. */
  pairWithinHours: number;
  /** An exact war must start no later than this after first sighting, and end no earlier than this before it. Defaults 48 h before start, 24 h after end. */
  warPrepWindowHours: number;
  warPostWindowHours: number;
};

export const DEFAULT_ANALYSIS_OPTIONS: AnalysisOptions = {
  maxGapHours: 48,
  longRunHours: 96,
  pairWithinHours: 48,
  warPrepWindowHours: 48,
  warPostWindowHours: 24,
};

export type EpisodeJoin = "FIRST_FOR_CLAN" | "AFTER_OTHER_STATE" | "UNCERTAIN_SAME_OPPONENT";

export type Episode = {
  clanTag: string;
  opponentTag: string;
  sightingIds: string[];
  firstSightingId: string;
  /** Roster versions seen during the episode; more than one means the roster changed during the same war. */
  rosterVersions: number;
  fetchCount: number;
  previousFetchAt: Date | null;
  firstSeenAt: Date;
  lastSeenAt: Date;
  maxGapSeconds: number;
  open: boolean;
  /** How this episode began. UNCERTAIN_SAME_OPPONENT follows an earlier episode of the same clan and opponent that continuity could not prove distinct, so it may be the same war. */
  join: EpisodeJoin;
  interrupted: boolean;
  longRun: boolean;
};

/** Purpose: collapse roster-change sightings into war episodes without merging across uncertainty. */
export function buildEpisodes(
  sightings: readonly SightingRecord[],
  options: AnalysisOptions = DEFAULT_ANALYSIS_OPTIONS,
): Episode[] {
  const byClan = new Map<string, SightingRecord[]>();
  for (const row of sightings) {
    const clan = normalizeFwaTag(row.clanTag);
    const list = byClan.get(clan) ?? [];
    list.push(row);
    byClan.set(clan, list);
  }
  const maxGapMs = options.maxGapHours * HOUR_MS;
  const episodes: Episode[] = [];
  for (const [clanTag, rows] of byClan) {
    rows.sort(
      (a, b) => a.firstSeenAt.getTime() - b.firstSeenAt.getTime() || a.id.localeCompare(b.id),
    );
    let current: { rows: SightingRecord[]; join: EpisodeJoin } | null = null;
    let previousRow: SightingRecord | null = null;
    const close = () => {
      if (!current) return;
      const first = current.rows[0];
      const last = current.rows[current.rows.length - 1];
      let maxGapSeconds = 0;
      current.rows.forEach((row, index) => {
        maxGapSeconds = Math.max(maxGapSeconds, row.maxGapSeconds);
        if (index > 0) {
          const between = (row.firstSeenAt.getTime() - current!.rows[index - 1].lastSeenAt.getTime()) / 1000;
          maxGapSeconds = Math.max(maxGapSeconds, Math.round(between));
        }
      });
      episodes.push({
        clanTag,
        opponentTag: normalizeFwaTag(first.opponentTag),
        sightingIds: current.rows.map((row) => row.id),
        firstSightingId: first.id,
        rosterVersions: new Set(current.rows.map((row) => row.observationId)).size,
        fetchCount: current.rows.reduce((sum, row) => sum + row.fetchCount, 0),
        previousFetchAt: first.previousFetchAt,
        firstSeenAt: first.firstSeenAt,
        lastSeenAt: last.lastSeenAt,
        maxGapSeconds,
        open: last.sealedAt === null,
        join: current.join,
        interrupted: maxGapSeconds * 1000 > maxGapMs,
        longRun: last.lastSeenAt.getTime() - first.firstSeenAt.getTime() > options.longRunHours * HOUR_MS,
      });
    };
    for (const row of rows) {
      const sameOpponent =
        previousRow !== null && normalizeFwaTag(previousRow.opponentTag) === normalizeFwaTag(row.opponentTag);
      const gapMs = previousRow ? row.firstSeenAt.getTime() - previousRow.lastSeenAt.getTime() : 0;
      // Only a roster change observed with no unseen fetch in between, and without a long silence, proves one continuing war.
      const certain =
        previousRow !== null &&
        sameOpponent &&
        previousRow.sealReason === "ROSTER_CHANGED" &&
        gapMs <= maxGapMs;
      if (current && certain) {
        current.rows.push(row);
      } else {
        close();
        current = {
          rows: [row],
          join: previousRow === null
            ? "FIRST_FOR_CLAN"
            : sameOpponent
              ? "UNCERTAIN_SAME_OPPONENT"
              : "AFTER_OTHER_STATE",
        };
        // A different opponent, or a fetch that saw no opponent between the two, is a proven new episode.
        if (current.join === "UNCERTAIN_SAME_OPPONENT" && previousRow && previousRow.sealReason === "NO_OPPONENT") {
          current.join = "AFTER_OTHER_STATE";
        }
      }
      previousRow = row;
    }
    close();
  }
  return episodes;
}

export type PairingCertainty = "EXACT" | "PAIRED_PROVISIONAL" | "ONE_SIDED" | "AMBIGUOUS";

export type PairedEpisode = {
  episode: Episode;
  certainty: PairingCertainty;
  reason: string;
};

function warWindow(war: ExactWarRecord, options: AnalysisOptions): [number, number] {
  const start = war.warStartTime.getTime() - options.warPrepWindowHours * HOUR_MS;
  const endBase = war.warEndTime ?? war.warStartTime;
  return [start, endBase.getTime() + options.warPostWindowHours * HOUR_MS];
}

/** Purpose: label each episode's pairing certainty using exact war history where available, else reciprocal sightings. */
export function pairEpisodes(
  episodes: readonly Episode[],
  wars: readonly ExactWarRecord[],
  options: AnalysisOptions = DEFAULT_ANALYSIS_OPTIONS,
): PairedEpisode[] {
  const pairWithinMs = options.pairWithinHours * HOUR_MS;
  const episodesByClan = new Map<string, Episode[]>();
  for (const episode of episodes) {
    const list = episodesByClan.get(episode.clanTag) ?? [];
    list.push(episode);
    episodesByClan.set(episode.clanTag, list);
  }
  return episodes.map((episode): PairedEpisode => {
    if (episode.interrupted || episode.longRun) {
      return {
        episode,
        certainty: "AMBIGUOUS",
        reason: episode.interrupted ? "interrupted_collection" : "long_run_stale_feed_or_unseen_rematch",
      };
    }
    // Exact: exactly one war of ours against this opponent contains the episode, and no other episode competes for it.
    const candidateWars = wars.filter((war) => {
      if (normalizeFwaTag(war.clanTag) !== episode.clanTag) return false;
      if (normalizeFwaTag(war.opponentTag) !== episode.opponentTag) return false;
      const [from, to] = warWindow(war, options);
      return episode.firstSeenAt.getTime() >= from && episode.lastSeenAt.getTime() <= to;
    });
    if (candidateWars.length === 1) {
      const [from, to] = warWindow(candidateWars[0], options);
      const competing = (episodesByClan.get(episode.clanTag) ?? []).filter(
        (other) =>
          other !== episode &&
          other.opponentTag === episode.opponentTag &&
          other.firstSeenAt.getTime() >= from &&
          other.lastSeenAt.getTime() <= to,
      );
      if (competing.length === 0) {
        return { episode, certainty: "EXACT", reason: "single_war_history_match" };
      }
    }
    if (candidateWars.length > 1) {
      return { episode, certainty: "AMBIGUOUS", reason: "several_war_history_candidates" };
    }
    const reciprocal = (episodesByClan.get(episode.opponentTag) ?? []).filter(
      (other) =>
        other.opponentTag === episode.clanTag &&
        !other.interrupted &&
        !other.longRun &&
        Math.abs(other.firstSeenAt.getTime() - episode.firstSeenAt.getTime()) <= pairWithinMs,
    );
    if (reciprocal.length === 0) {
      return { episode, certainty: "ONE_SIDED", reason: "opponent_roster_not_captured" };
    }
    if (reciprocal.length > 1) {
      return { episode, certainty: "AMBIGUOUS", reason: "several_reciprocal_candidates" };
    }
    // One candidate each way, or the pairing is not provisional.
    const back = (episodesByClan.get(episode.opponentTag) ?? []).find((other) => other === reciprocal[0]);
    const backCandidates = (episodesByClan.get(episode.clanTag) ?? []).filter(
      (other) =>
        other.opponentTag === episode.opponentTag &&
        !other.interrupted &&
        !other.longRun &&
        back !== undefined &&
        Math.abs(other.firstSeenAt.getTime() - back.firstSeenAt.getTime()) <= pairWithinMs,
    );
    return backCandidates.length === 1
      ? { episode, certainty: "PAIRED_PROVISIONAL", reason: "reciprocal_within_window" }
      : { episode, certainty: "AMBIGUOUS", reason: "several_reciprocal_candidates" };
  });
}

export type OpponentClass =
  | "FWA"
  | "FWA_AND_REGISTERED"
  | "BLACKLIST_REGISTERED_AT_CAPTURE"
  | "BLACKLIST_REGISTERED_LATER"
  | "RECORDED_BL_WAR"
  | "RECORDED_MISMATCH_WAR"
  | "UNCLASSIFIED";

/**
 * Purpose: classify an episode's opponent from facts captured at first sighting, then later registry or recorded war type.
 * Recorded war types are not proof of leader confirmation (history does not keep provenance), so they get their own labels.
 */
export function classifyOpponent(input: {
  first: Pick<SightingRecord, "opponentInCatalog" | "opponentRegistryStatus" | "firstSeenAt">;
  /** Current registry entry for the opponent, if any, with when it was first registered. */
  registryNow: { active: boolean; firstSeenAt: Date } | null;
  exactWar: Pick<ExactWarRecord, "matchType"> | null;
}): OpponentClass {
  const registeredAtCapture = input.first.opponentRegistryStatus === "ACTIVE";
  if (input.first.opponentInCatalog) return registeredAtCapture ? "FWA_AND_REGISTERED" : "FWA";
  if (registeredAtCapture) return "BLACKLIST_REGISTERED_AT_CAPTURE";
  if (input.registryNow?.active) return "BLACKLIST_REGISTERED_LATER";
  if (input.exactWar?.matchType === "BL") return "RECORDED_BL_WAR";
  if (input.exactWar?.matchType === "MM") return "RECORDED_MISMATCH_WAR";
  return "UNCLASSIFIED";
}

/** Purpose: matching exact war for an episode, only when pairing proved it. */
export function exactWarFor(
  episode: Episode,
  wars: readonly ExactWarRecord[],
  options: AnalysisOptions = DEFAULT_ANALYSIS_OPTIONS,
): ExactWarRecord | null {
  const matches = wars.filter((war) => {
    if (normalizeFwaTag(war.clanTag) !== episode.clanTag) return false;
    if (normalizeFwaTag(war.opponentTag) !== episode.opponentTag) return false;
    const [from, to] = warWindow(war, options);
    return episode.firstSeenAt.getTime() >= from && episode.lastSeenAt.getTime() <= to;
  });
  return matches.length === 1 ? matches[0] : null;
}
