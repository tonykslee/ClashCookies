import type { ClanWar } from "../generated/coc-api";

/**
 * Purpose: say whether both lineups of a war list exactly as many different players as the war's reported size. The
 * game gives full lineups from preparation on, so anything else is a partial answer and must not replace stored
 * evidence. The opponent counts too, because attack targets are numbered from its lineup.
 */
export function hasCompleteWarLineups(war: ClanWar, normalizeTag: (tag: string) => string): boolean {
  const size = war.teamSize;
  if (!Number.isInteger(size) || !size || size < 0) return false;
  return [war.clan?.members, war.opponent?.members].every((members) => {
    if (!Array.isArray(members) || members.length !== size) return false;
    const tags = new Set(members.map((member) => normalizeTag(String(member?.tag ?? ""))));
    return tags.size === size && !tags.has("");
  });
}
