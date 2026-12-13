/**
 * Purpose: the persisted CWL absentees of one clan, offered to the completion planner as hypothetical returners
 * (#2162). Read-only and bounded to the clan's own home members.
 *
 * A returner is an active home member of the clan who is not on its current roster and whom a recent live player
 * observation places in a CWL clan of this season. Older or derived player state is not current evidence and is left
 * out. Even current evidence never proves they will come back.
 */
import { prisma } from "../prisma";
import { isAuthoritativeLivePlayerCurrentSource, isPlayerCurrentStaleForSignup } from "./PlayerCurrentFreshness";
import type { CompoScoringMember } from "../helper/compoRosterScoring";
import { resolveCurrentCwlSeasonKey } from "./CwlRegistryService";

export type CompoCwlReturners = {
  returners: CompoScoringMember[];
  /** Lower-confidence weights, only for returners without a catalog weight. */
  fallbackWeights: Record<string, number>;
  playerNames: Record<string, string>;
  /** Absent home members with no current live observation, so whether they are away in CWL is unknown. */
  unverifiedCount: number;
};

const NONE: CompoCwlReturners = { returners: [], fallbackWeights: {}, playerNames: {}, unverifiedCount: 0 };

const bare = (tag: string | null | undefined): string => String(tag ?? "").trim().toUpperCase().replace(/^#/, "");
const spellings = (tags: readonly string[]): string[] => tags.flatMap((tag) => [`#${bare(tag)}`, bare(tag)]);

/** Purpose: the returners of several clans from one bounded set of reads, keyed by the given clan tag. */
export async function loadCompoCwlReturnersByClan(input: {
  guildId: string | null | undefined;
  clans: ReadonlyArray<{ clanTag: string; memberTags: readonly string[] }>;
  now?: Date;
}): Promise<Map<string, CompoCwlReturners>> {
  const results = new Map<string, CompoCwlReturners>();
  if (!input.guildId || input.clans.length === 0) return results;
  const home = await prisma.clanHomeMembershipPeriod.findMany({
    where: {
      guildId: input.guildId,
      clanTag: { in: spellings(input.clans.map((clan) => clan.clanTag)) },
      endedAtSyncTime: null,
    },
    select: { clanTag: true, playerTag: true },
  });
  const absentByClan = input.clans.map((clan) => {
    const onRoster = new Set(clan.memberTags.map(bare));
    const members = home.filter((row) => bare(row.clanTag) === bare(clan.clanTag)).map((row) => bare(row.playerTag));
    return { clanTag: clan.clanTag, absent: [...new Set(members)].filter((tag) => tag && !onRoster.has(tag)).sort() };
  });
  const absent = [...new Set(absentByClan.flatMap((clan) => clan.absent))].sort();
  if (absent.length === 0) return results;

  const now = input.now ?? new Date();
  const season = resolveCurrentCwlSeasonKey(now.getTime());
  const [cwlClans, players] = await Promise.all([
    prisma.cwlTrackedClan.findMany({ where: { season }, select: { tag: true } }),
    prisma.playerCurrent.findMany({
      where: { playerTag: { in: spellings(absent) } },
      select: {
        playerTag: true,
        playerName: true,
        currentClanTag: true,
        currentWeight: true,
        lastSource: true,
        lastFetchedAt: true,
      },
    }),
  ]);
  const cwlTags = new Set(cwlClans.map((row) => bare(row.tag)));
  const observed = players.filter(
    (row) => isAuthoritativeLivePlayerCurrentSource(row.lastSource) && !isPlayerCurrentStaleForSignup(row, now),
  );
  const observedTags = new Set(observed.map((row) => bare(row.playerTag)));
  const current = observed.filter((row) => cwlTags.has(bare(row.currentClanTag)));
  const awayByClan = absentByClan.map((clan) => {
    const expected = new Set(clan.absent);
    return {
      clanTag: clan.clanTag,
      unverifiedCount: clan.absent.filter((tag) => !observedTags.has(tag)).length,
      // Being in the clan itself is not being away, even when it is also a CWL clan.
      away: current.filter(
        (row) => expected.has(bare(row.playerTag)) && bare(row.currentClanTag) !== bare(clan.clanTag),
      ),
    };
  });
  const awayTags = [...new Set(awayByClan.flatMap((clan) => clan.away.map((row) => row.playerTag)))];
  const catalog =
    awayTags.length === 0
      ? []
      : await prisma.fwaPlayerCatalog.findMany({
          where: { playerTag: { in: spellings(awayTags) } },
          select: { playerTag: true, latestKnownWeight: true },
        });
  const catalogWeight = new Map(
    catalog.filter((row) => (row.latestKnownWeight ?? 0) > 0).map((row) => [bare(row.playerTag), row.latestKnownWeight!]),
  );

  for (const clan of awayByClan) {
    if (clan.away.length === 0 && clan.unverifiedCount === 0) continue;
    const result: CompoCwlReturners = {
      returners: [],
      fallbackWeights: {},
      playerNames: {},
      unverifiedCount: clan.unverifiedCount,
    };
    for (const player of [...clan.away].sort((left, right) => bare(left.playerTag).localeCompare(bare(right.playerTag)))) {
      const playerTag = `#${bare(player.playerTag)}`;
      const weight = catalogWeight.get(bare(playerTag)) ?? null;
      result.returners.push({ playerTag, weight });
      if (weight === null && (player.currentWeight ?? 0) > 0) result.fallbackWeights[playerTag] = player.currentWeight!;
      result.playerNames[playerTag] = player.playerName?.trim() || playerTag;
    }
    results.set(clan.clanTag, result);
  }
  return results;
}

export async function loadCompoCwlReturners(input: {
  guildId: string | null | undefined;
  clanTag: string;
  memberTags: readonly string[];
  now?: Date;
}): Promise<CompoCwlReturners> {
  const results = await loadCompoCwlReturnersByClan({
    guildId: input.guildId,
    clans: [{ clanTag: input.clanTag, memberTags: input.memberTags }],
    now: input.now,
  });
  return results.get(input.clanTag) ?? NONE;
}
