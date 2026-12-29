import { prisma } from "../prisma";
import { blacklistClanService, type BlacklistClanService } from "./BlacklistClanService";

/** A server is flagged at this many members, or any leader or co-leader, in one blacklisted clan. */
export const FLAG_MEMBER_COUNT = 3;
/** An observation older than this no longer proves a server clear. */
export const OBSERVATION_FRESH_MS = 48 * 60 * 60 * 1000;

export type BlacklistTie = {
  clanTag: string;
  memberCount: number;
  leaderMemberCount: number;
  accountCount: number;
  firstFoundAt: Date;
  lastConfirmedAt: Date;
};

export type ServerBlacklistTies = {
  status: "flagged" | "clear" | "unknown";
  ties: BlacklistTie[];
  /** When the least recently observed active clan was observed for this server; null if one never was. */
  checkedAt: Date | null;
};

export type BlacklistSource = Pick<BlacklistClanService, "listBlacklistClans">;

/**
 * Purpose: one server's ties to active blacklisted clans, from stored counts only. A finding that meets the
 * threshold stays flagged however old it is. `clear` needs a fresh observation of every active clan for this
 * server, so an empty blacklist is `unknown`: nothing was checked.
 */
export async function readServerTies(
  guildId: string,
  now: Date = new Date(),
  db: Pick<typeof prisma, "blacklistMemberTie" | "blacklistMemberTieCoverage"> = prisma,
  blacklist: BlacklistSource = blacklistClanService,
): Promise<ServerBlacklistTies> {
  const clanTags = (await blacklist.listBlacklistClans({ active: true })).map((clan) => clan.clanTag);
  const where = { guildId, clanTag: { in: clanTags } };
  const [rows, coverage] = await Promise.all([
    db.blacklistMemberTie.findMany({ where }),
    db.blacklistMemberTieCoverage.findMany({ where }),
  ]);
  const ties = rows
    .map(({ clanTag, memberCount, leaderMemberCount, accountCount, firstFoundAt, lastConfirmedAt }) =>
      ({ clanTag, memberCount, leaderMemberCount, accountCount, firstFoundAt, lastConfirmedAt }))
    .sort((left, right) => left.clanTag.localeCompare(right.clanTag));
  const everyClanObserved = clanTags.length > 0 && coverage.length === clanTags.length;
  const checkedAt = everyClanObserved
    ? new Date(Math.min(...coverage.map((row) => row.observedAt.getTime())))
    : null;
  const flagged = ties.some((tie) => tie.memberCount >= FLAG_MEMBER_COUNT || tie.leaderMemberCount > 0);
  const fresh = checkedAt !== null && now.getTime() - checkedAt.getTime() <= OBSERVATION_FRESH_MS;
  return { status: flagged ? "flagged" : fresh ? "clear" : "unknown", ties, checkedAt };
}
