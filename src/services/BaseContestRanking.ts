export type RankableEntry = { sequence: number; votes: number; tiebreakOrder: number | null };

export type RankedEntry<T extends RankableEntry> = T & {
  rank: number;
  /** Equal votes that no organizer has ordered yet. */
  tied: boolean;
  /** Equal votes that an organizer put in order. */
  tieBroken: boolean;
};

/**
 * Purpose: one deterministic ranking. Raw votes rank first (1, 1, 3); a tie group takes consecutive places only when
 * the organizer ordered all of it. Unordered ties share a place and are listed by entry number.
 */
export function rankContestEntries<T extends RankableEntry>(entries: readonly T[]): Array<RankedEntry<T>> {
  return entries
    .map((entry) => {
      const group = entries.filter((other) => other.votes === entry.votes);
      const ordered = group.length > 1
        && group.every((other) => other.tiebreakOrder !== null)
        && new Set(group.map((other) => other.tiebreakOrder)).size === group.length;
      const above = entries.filter((other) => other.votes > entry.votes).length;
      return {
        ...entry,
        rank: 1 + above + (ordered ? group.filter((other) => other.tiebreakOrder! < entry.tiebreakOrder!).length : 0),
        tied: group.length > 1 && !ordered,
        tieBroken: ordered,
      };
    })
    .sort((a, b) => a.rank - b.rank || a.sequence - b.sequence);
}
