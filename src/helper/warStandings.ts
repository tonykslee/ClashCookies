/** Clan-wide stars of one war, ours and the opponent's. Only built when both are known. */
export type WarStandings = { ours: number; theirs: number };

/** Purpose: clan-wide standings, or nothing when either side is unknown; unknown is never shown as zero. */
export function toWarStandings(ours: unknown, theirs: unknown): WarStandings | null {
  const known = (value: unknown): number | null =>
    value === null || value === undefined || value === "" || !Number.isFinite(Number(value))
      ? null
      : Math.trunc(Number(value));
  const own = known(ours);
  const other = known(theirs);
  return own === null || other === null ? null : { ours: own, theirs: other };
}
