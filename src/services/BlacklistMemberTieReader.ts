import { prisma } from "../prisma";
import { FLAG_MEMBER_COUNT, OBSERVATION_FRESH_MS, serverTieStatus } from "../helper/blacklistTieStatus";
import { blacklistClanService, type BlacklistClanService } from "./BlacklistClanService";

export { FLAG_MEMBER_COUNT, OBSERVATION_FRESH_MS };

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

/** Purpose: one server's ties to active blacklisted clans, from stored counts only (`serverTieStatus`). */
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
  const { status, checkedAt } = serverTieStatus(clanTags.length, ties, coverage, now);
  return { status, ties, checkedAt };
}
