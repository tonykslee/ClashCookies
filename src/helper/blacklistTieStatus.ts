/**
 * Purpose: what one server's stored blacklist member counts say. Pure, shared by the bot's reader and the owner
 * console.
 */

/** A server is flagged at this many members, or any leader or co-leader, in one blacklisted clan. */
export const FLAG_MEMBER_COUNT = 3;
/** An observation older than this no longer proves a server clear. */
export const OBSERVATION_FRESH_MS = 48 * 60 * 60 * 1000;

/** Purpose: whether one clan's stored counts meet the threshold. */
export const tieFlags = (tie: { memberCount: number; leaderMemberCount: number }) =>
  tie.memberCount >= FLAG_MEMBER_COUNT || tie.leaderMemberCount > 0;

/**
 * Purpose: a finding that meets the threshold stays flagged however old it is. `clear` needs a fresh observation of
 * every active clan for this server, so an empty blacklist is `unknown`: nothing was checked. `ties` and `coverage`
 * are one server's rows for the active clans.
 */
export function serverTieStatus(
  activeClans: number,
  ties: ReadonlyArray<{ memberCount: number; leaderMemberCount: number }>,
  coverage: ReadonlyArray<{ observedAt: Date }>,
  now: Date,
): { status: "flagged" | "clear" | "unknown"; checkedAt: Date | null } {
  const everyClanObserved = activeClans > 0 && coverage.length === activeClans;
  const checkedAt = everyClanObserved
    ? new Date(Math.min(...coverage.map((row) => row.observedAt.getTime())))
    : null;
  const fresh = checkedAt !== null && now.getTime() - checkedAt.getTime() <= OBSERVATION_FRESH_MS;
  return { status: ties.some(tieFlags) ? "flagged" : fresh ? "clear" : "unknown", checkedAt };
}
