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
};

const NONE: CompoCwlReturners = { returners: [], fallbackWeights: {}, playerNames: {} };

const bare = (tag: string | null | undefined): string => String(tag ?? "").trim().toUpperCase().replace(/^#/, "");
const spellings = (tags: readonly string[]): string[] => tags.flatMap((tag) => [`#${bare(tag)}`, bare(tag)]);

export async function loadCompoCwlReturners(input: {
  guildId: string | null | undefined;
  clanTag: string;
  memberTags: readonly string[];
  now?: Date;
}): Promise<CompoCwlReturners> {
  if (!input.guildId) return NONE;
  const home = await prisma.clanHomeMembershipPeriod.findMany({
    where: { guildId: input.guildId, clanTag: { in: spellings([input.clanTag]) }, endedAtSyncTime: null },
    select: { playerTag: true },
  });
  const onRoster = new Set(input.memberTags.map(bare));
  const absent = [...new Set(home.map((row) => bare(row.playerTag)))].filter((tag) => tag && !onRoster.has(tag)).sort();
  if (absent.length === 0) return NONE;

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
  cwlTags.delete(bare(input.clanTag));
  const away = players.filter(
    (row) =>
      cwlTags.has(bare(row.currentClanTag)) &&
      isAuthoritativeLivePlayerCurrentSource(row.lastSource) &&
      !isPlayerCurrentStaleForSignup(row, now),
  );
  if (away.length === 0) return NONE;

  const catalog = await prisma.fwaPlayerCatalog.findMany({
    where: { playerTag: { in: spellings(away.map((row) => row.playerTag)) } },
    select: { playerTag: true, latestKnownWeight: true },
  });
  const catalogWeight = new Map(
    catalog.filter((row) => (row.latestKnownWeight ?? 0) > 0).map((row) => [bare(row.playerTag), row.latestKnownWeight!]),
  );

  const result: CompoCwlReturners = { returners: [], fallbackWeights: {}, playerNames: {} };
  for (const player of [...away].sort((left, right) => bare(left.playerTag).localeCompare(bare(right.playerTag)))) {
    const playerTag = `#${bare(player.playerTag)}`;
    const weight = catalogWeight.get(bare(playerTag)) ?? null;
    result.returners.push({ playerTag, weight });
    if (weight === null && (player.currentWeight ?? 0) > 0) result.fallbackWeights[playerTag] = player.currentWeight!;
    result.playerNames[playerTag] = player.playerName?.trim() || playerTag;
  }
  return result;
}
