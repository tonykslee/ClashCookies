/** #2567: 100/75/50/25% of raw votes for 0-3 errors; this many or more disqualifies. */
export const BASE_CONTEST_DISQUALIFYING_ERRORS = 4;

export type RankableEntry = {
  sequence: number;
  votes: number;
  /** Null while the entry's submitted revision has not been audited. */
  errors: number | null;
  tiebreakOrder: number | null;
};

export type RankedEntry<T extends RankableEntry> = T & {
  /** Adjusted score in quarter votes, so every multiplier stays a whole number. */
  quarters: number;
  disqualified: boolean;
  /** 0 for a disqualified entry, which has no place. */
  rank: number;
  /** Equal adjusted score and errors that no organizer has ordered yet. */
  tied: boolean;
  /** Such a tie that an organizer put in order. */
  tieBroken: boolean;
};

/** Purpose: an auditable score; an unaudited entry is shown unadjusted until a judge reviews it. */
export function adjustedQuarters(votes: number, errors: number | null): number {
  return votes * Math.max(0, BASE_CONTEST_DISQUALIFYING_ERRORS - (errors ?? 0));
}

export function formatScore(quarters: number): string {
  return String(quarters / BASE_CONTEST_DISQUALIFYING_ERRORS);
}

/**
 * Purpose: one deterministic ranking. Adjusted score ranks first, then fewer errors. What is still equal shares a
 * place (1, 1, 3) until the organizer orders all of it. Disqualified entries come last without a place.
 */
export function rankContestEntries<T extends RankableEntry>(entries: readonly T[]): Array<RankedEntry<T>> {
  const scored = entries.map((entry) => ({
    ...entry,
    quarters: adjustedQuarters(entry.votes, entry.errors),
    disqualified: (entry.errors ?? 0) >= BASE_CONTEST_DISQUALIFYING_ERRORS,
  }));
  const eligible = scored.filter((entry) => !entry.disqualified);
  return scored
    .map((entry) => {
      if (entry.disqualified) return { ...entry, rank: 0, tied: false, tieBroken: false };
      const errors = entry.errors ?? 0;
      const group = eligible.filter((other) => other.quarters === entry.quarters && (other.errors ?? 0) === errors);
      const ordered = group.length > 1
        && group.every((other) => other.tiebreakOrder !== null)
        && new Set(group.map((other) => other.tiebreakOrder)).size === group.length;
      const above = eligible.filter(
        (other) => other.quarters > entry.quarters || (other.quarters === entry.quarters && (other.errors ?? 0) < errors),
      ).length;
      return {
        ...entry,
        rank: 1 + above + (ordered ? group.filter((other) => other.tiebreakOrder! < entry.tiebreakOrder!).length : 0),
        tied: group.length > 1 && !ordered,
        tieBroken: ordered,
      };
    })
    .sort((a, b) => Number(a.disqualified) - Number(b.disqualified) || a.rank - b.rank || a.sequence - b.sequence);
}

/** Purpose: an audit counts only for the revision it was made against. */
export function auditedErrors(entry: { version: number; auditedVersion: number | null; auditedErrorCount: number | null }): number | null {
  return entry.auditedVersion === entry.version ? entry.auditedErrorCount : null;
}
