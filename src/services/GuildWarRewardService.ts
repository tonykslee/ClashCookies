import { prisma } from "../prisma";
import { DUSK_EARNING_POLICY, duskEarningDigest } from "./DuskEarningPolicy";
import { isTokenOwnershipProof } from "./PlayerLinkOwnershipService";

/** Recommended amounts for a server that has not changed them. */
export const GUILD_WAR_REWARD_DEFAULTS = { participation: 4, sixPackBonus: 4 } as const;
/** No single war can pay more than the weekly routine cap. */
export const GUILD_WAR_REWARD_MAX = DUSK_EARNING_POLICY.definition.weeklyCaps.routine;
export const DUSK_GUILD_WAR_SOURCE_EVENT_TYPE = "dusk-guild-war";

export type GuildWarRewardAmounts = { participation: number; sixPackBonus: number };

export async function getGuildWarReward(guildId: string): Promise<GuildWarRewardAmounts> {
  const row = await prisma.guildWarReward.findUnique({
    where: { guildId },
    select: { participation: true, sixPackBonus: true },
  });
  return row ?? { ...GUILD_WAR_REWARD_DEFAULTS };
}

/** Purpose: change only the amounts given; 0 turns that part off. */
export async function setGuildWarReward(
  guildId: string,
  patch: Partial<GuildWarRewardAmounts>,
): Promise<GuildWarRewardAmounts> {
  const next = { ...(await getGuildWarReward(guildId)), ...patch };
  for (const amount of [next.participation, next.sixPackBonus]) {
    if (!Number.isInteger(amount) || amount < 0 || amount > GUILD_WAR_REWARD_MAX) {
      throw new RangeError(`war reward amounts must be whole numbers from 0 to ${GUILD_WAR_REWARD_MAX}`);
    }
  }
  await prisma.guildWarReward.upsert({ where: { guildId }, create: { guildId, ...next }, update: next });
  return next;
}

/** Purpose: the immutable rate provenance stored on ledger entries paid with these amounts. */
export function guildWarRatePolicy(amounts: GuildWarRewardAmounts) {
  return {
    version: `guild-war-v1-${amounts.participation}-${amounts.sixPackBonus}`,
    policyKey: "dusk-guild-war",
    definition: { schemaVersion: 1, participation: amounts.participation, sixPackBonus: amounts.sixPackBonus },
  };
}

/**
 * Purpose: war rewards owed in one server, one per member per war, for competitive clans it lists.
 * Only observed attacks count: using every attack pays participation, and two three-star attacks add the bonus.
 * Wars that started before the server listed the clan never pay.
 */
export async function loadGuildWarRewards(input: {
  guildId: string;
  from: Date;
  to: Date;
  requireVerifiedAccounts: boolean;
}) {
  const { guildId, from, to } = input;
  const clans = await prisma.guildClan.findMany({
    where: { guildId, type: "COMPETITIVE" },
    select: { clanTag: true, createdAt: true },
  });
  if (clans.length === 0) return [];
  const amounts = await getGuildWarReward(guildId);
  if (amounts.participation + amounts.sixPackBonus === 0) return [];
  const wars = await prisma.guildClanWar.findMany({
    where: {
      warEndTime: { gt: from, lte: to },
      OR: clans.map((clan) => ({ clanTag: clan.clanTag, warStartTime: { gte: clan.createdAt } })),
    },
  });
  if (wars.length === 0) return [];
  const attacks = await prisma.guildClanWarAttack.findMany({
    where: { OR: wars.map((war) => ({ clanTag: war.clanTag, warStartTime: war.warStartTime })) },
    select: { clanTag: true, warStartTime: true, playerTag: true, stars: true },
  });
  const links = await prisma.playerLink.findMany({
    where: {
      playerTag: { in: [...new Set(attacks.map((attack) => attack.playerTag))] },
      discordUserId: { not: null },
      verificationStatus: { not: "REVOKED" },
    },
  });
  const userByTag = new Map(
    links
      .filter((link) => !input.requireVerifiedAccounts || isTokenOwnershipProof(link))
      .map((link) => [link.playerTag, link.discordUserId!]),
  );
  const bindings = await prisma.duskIdentityBinding.findMany({
    where: { discordUserId: { in: [...new Set(userByTag.values())] } },
    select: { identityId: true, discordUserId: true },
  });
  const identityByUser = new Map(bindings.map((binding) => [binding.discordUserId, binding.identityId]));

  const warKey = (clanTag: string, start: Date) => `${clanTag}|${start.toISOString()}`;
  const starsByWarAndTag = new Map<string, number[]>();
  for (const attack of attacks) {
    const key = `${warKey(attack.clanTag, attack.warStartTime)}|${attack.playerTag}`;
    starsByWarAndTag.set(key, [...(starsByWarAndTag.get(key) ?? []), attack.stars]);
  }

  const ratePolicy = guildWarRatePolicy(amounts);
  return wars.flatMap((war) => {
    const digest = duskEarningDigest(war.clanTag, war.warStartTime.toISOString());
    // The member's best account decides, so a second account never pays the same war twice.
    const best = new Map<string, { amount: number; playerTag: string }>();
    for (const [playerTag, discordUserId] of userByTag) {
      const stars = starsByWarAndTag.get(`${warKey(war.clanTag, war.warStartTime)}|${playerTag}`) ?? [];
      const usedAll = stars.length >= war.attacksPerMember;
      const sixPack = stars.filter((value) => value === 3).length >= 2;
      const amount = (usedAll ? amounts.participation : 0) + (sixPack ? amounts.sixPackBonus : 0);
      if (amount > (best.get(discordUserId)?.amount ?? 0)) best.set(discordUserId, { amount, playerTag });
    }
    return [...best].flatMap(([discordUserId, reward]) => {
      const identityId = identityByUser.get(discordUserId);
      if (!identityId) return [];
      return [
        {
          guildId,
          discordUserId,
          bucket: "routine" as const,
          amount: reward.amount,
          at: war.warEndTime,
          sourceEventType: DUSK_GUILD_WAR_SOURCE_EVENT_TYPE,
          sourceEventId: `war-${digest}:${duskEarningDigest(guildId, identityId)}`,
          keySuffix: `guildwar:${digest}`,
          reason: "Clan war attacks",
          playerTags: [reward.playerTag],
          activityStartAt: war.warStartTime,
          ratePolicy,
        },
      ];
    });
  });
}
