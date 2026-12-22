import { isRaidClanAuthorized, raidEvidenceClanFilter } from "./RaidClanAuthorization";
import { prisma } from "../prisma";
import {
  getPlayerLinkTrustTier,
  getPlayerLinksForDiscordUserWithTrust,
} from "./PlayerLinkService";
import {
  analyzeRaidWeekendDistricts,
  buildRaidHistoryHitRows,
  buildRaidLootAverage,
  normalizeEvidenceTag,
  resolveWeekendEnd,
  type RaidHistoryHitRow,
  type RaidHitEvidence,
  type RaidLootAverage,
  type RaidMemberEvidence,
  type RaidReviewResult,
} from "./RaidReviewAnalysis";
import { normalizeRaidTrackedClanTag } from "./RaidTrackedClanService";

/** Persisted rows may carry the tag with or without `#`; query both and normalize afterwards. */
function tagQueryForms(tags: Iterable<string>): string[] {
  const forms = new Set<string>();
  for (const tag of tags) {
    const normalized = normalizeEvidenceTag(tag);
    if (!normalized) continue;
    forms.add(normalized);
    forms.add(`#${normalized}`);
  }
  return [...forms];
}

const HIT_SELECT = {
  sourceClanTag: true,
  raidSeasonStartTime: true,
  defenderTag: true,
  defenderName: true,
  districtName: true,
  attackOrder: true,
  attackerTag: true,
  attackerName: true,
  destructionPercent: true,
  stars: true,
  districtFinalAttackCount: true,
  districtFinalDestructionPercent: true,
  districtFinalStars: true,
  firstSeenAt: true,
  observedAt: true,
  evidenceFinal: true,
} as const;

const MEMBER_SELECT = {
  sourceClanTag: true,
  raidSeasonStartTime: true,
  raidSeasonEndTime: true,
  playerTag: true,
  playerName: true,
  attacksUsed: true,
  attackLimit: true,
  bonusAttackLimit: true,
  capitalResourcesLooted: true,
  observedAt: true,
  evidenceFinal: true,
} as const;

export type RaidWeekendReview = {
  clanTag: string;
  /** Weekends with persisted evidence for this guild and clan, newest first. */
  availableWeekends: Date[];
  weekendStart: Date | null;
  weekendCompleted: boolean;
  lastObservedAt: Date | null;
  /** True only when every stored hit for this weekend came from an ended-season payload. */
  finalEvidence: boolean;
  review: RaidReviewResult | null;
};

/** Purpose: guild-scoped staff review for one tracked clan and weekend, from persisted evidence only. */
export async function loadRaidWeekendReview(input: {
  guildId: string;
  clanTag: string;
  weekendStart?: Date | null;
  now?: Date;
}): Promise<RaidWeekendReview> {
  const guildId = String(input.guildId ?? "").trim();
  const clanTag = normalizeRaidTrackedClanTag(input.clanTag);
  const now = input.now ?? new Date();
  const empty: RaidWeekendReview = {
    clanTag: clanTag ?? "",
    availableWeekends: [],
    weekendStart: null,
    weekendCompleted: false,
    lastObservedAt: null,
    finalEvidence: false,
    review: null,
  };
  if (!guildId || !clanTag || !isRaidClanAuthorized(guildId, clanTag)) return empty;

  const clanForms = tagQueryForms([clanTag]);
  const seasonRows = await prisma.raidDistrictHitHistory.findMany({
    where: { guildId, sourceClanTag: { in: clanForms } },
    select: { raidSeasonStartTime: true },
    distinct: ["raidSeasonStartTime"],
    orderBy: { raidSeasonStartTime: "desc" },
    take: 12,
  });
  const availableWeekends = seasonRows.map((row) => row.raidSeasonStartTime);
  if (availableWeekends.length === 0) return empty;

  const weekendStart =
    (input.weekendStart
      ? availableWeekends.find((date) => date.getTime() === input.weekendStart!.getTime())
      : availableWeekends[0]) ?? null;
  if (!weekendStart) return { ...empty, clanTag, availableWeekends };

  const [hits, members] = await Promise.all([
    prisma.raidDistrictHitHistory.findMany({
      where: { guildId, sourceClanTag: { in: clanForms }, raidSeasonStartTime: weekendStart },
      select: HIT_SELECT,
    }) as Promise<RaidHitEvidence[]>,
    prisma.raidMemberWeekendRecord.findMany({
      where: { guildId, sourceClanTag: { in: clanForms }, raidSeasonStartTime: weekendStart },
      select: MEMBER_SELECT,
    }) as Promise<RaidMemberEvidence[]>,
  ]);

  const end = resolveWeekendEnd(weekendStart, members);
  const weekendCompleted = end.getTime() <= now.getTime();
  const lastObservedAt = hits.reduce<Date | null>(
    (latest, hit) => (!latest || hit.observedAt > latest ? hit.observedAt : latest),
    null,
  );
  return {
    clanTag,
    availableWeekends,
    weekendStart,
    weekendCompleted,
    lastObservedAt,
    finalEvidence: hits.length > 0 && hits.every((hit) => hit.evidenceFinal),
    review: analyzeRaidWeekendDistricts({ hits, members }),
  };
}

export type RaidMemberHistoryAccount = {
  playerTag: string;
  playerName: string | null;
};

export type RaidMemberHistory = {
  accounts: RaidMemberHistoryAccount[];
  hits: RaidHistoryHitRow[];
  loot: RaidLootAverage;
};

/**
 * Purpose: raid history for one Discord member and their linked accounts. Every query is scoped to
 * `guildId`, so a linked alt's raids in other guilds are never read or shown.
 */
export async function loadMemberRaidHistory(input: {
  guildId: string;
  discordUserId: string;
  now?: Date;
}): Promise<RaidMemberHistory> {
  const guildId = String(input.guildId ?? "").trim();
  const now = input.now ?? new Date();
  const emptyLoot = buildRaidLootAverage({ hits: [], members: [], now });
  if (!guildId) return { accounts: [], hits: [], loot: emptyLoot };

  const links = (await getPlayerLinksForDiscordUserWithTrust({ discordUserId: input.discordUserId })).filter(
    (link) => getPlayerLinkTrustTier(link) !== "revoked",
  );
  const accounts = links.map((link) => ({
    playerTag: normalizeEvidenceTag(link.playerTag),
    playerName: link.playerName,
  }));
  if (accounts.length === 0) return { accounts: [], hits: [], loot: emptyLoot };

  const forms = tagQueryForms(accounts.map((account) => account.playerTag));
  const [hits, members] = await Promise.all([
    prisma.raidDistrictHitHistory.findMany({
      where: { guildId, sourceClanTag: raidEvidenceClanFilter(guildId), attackerTag: { in: forms } },
      select: HIT_SELECT,
    }) as Promise<RaidHitEvidence[]>,
    prisma.raidMemberWeekendRecord.findMany({
      where: { guildId, sourceClanTag: raidEvidenceClanFilter(guildId), playerTag: { in: forms } },
      select: MEMBER_SELECT,
    }) as Promise<RaidMemberEvidence[]>,
  ]);

  return {
    accounts,
    hits: buildRaidHistoryHitRows(hits),
    loot: buildRaidLootAverage({ hits, members, now }),
  };
}
