import { prisma } from "../prisma";
import { heldClans, lastHeld } from "./GuildClanHold";
import { collectionGuildIds } from "./GuildCollectionAccess";
import { DUSK_EARNING_POLICY, duskEarningDigest, duskEarningWeekStart, DUSK_EARNING_WEEK_MS } from "./DuskEarningPolicy";
import { GUILD_REWARD_FIELDS, GuildRewardAmounts } from "./guildRewardFields";
import { isTokenOwnershipProof } from "./PlayerLinkOwnershipService";

export const GUILD_REWARD_DEFAULTS = Object.fromEntries(
  GUILD_REWARD_FIELDS.map((field) => [field.key, field.recommended]),
) as GuildRewardAmounts;
/** No single reward can exceed the weekly routine cap. */
export const GUILD_REWARD_MAX = DUSK_EARNING_POLICY.definition.weeklyCaps.routine;
/** Attacks first seen this soon after battle day starts count as fast (polled every 15 minutes). */
export const GUILD_WAR_SPEED_WINDOW_MS = 12 * 60 * 60 * 1000;
export const GUILD_DONATION_WEEK_TARGET = 500;
export const GUILD_ACTIVE_DAYS_TARGET = 5;
export const GUILD_CLAN_GAMES_TARGET = 4000;

/** Raid records store tags without `#`. */
const bare = (tag: string) => tag.replace(/^#/, "");

const select = Object.fromEntries(GUILD_REWARD_FIELDS.map((field) => [field.key, true])) as Record<
  keyof GuildRewardAmounts,
  true
>;

export async function getGuildRewards(guildId: string): Promise<GuildRewardAmounts> {
  const row = await prisma.guildWarReward.findUnique({ where: { guildId }, select });
  return row ?? { ...GUILD_REWARD_DEFAULTS };
}

/** Purpose: change only the amounts given; 0 turns that reward off. */
export async function setGuildRewards(
  guildId: string,
  patch: Partial<GuildRewardAmounts>,
): Promise<GuildRewardAmounts> {
  const next = { ...(await getGuildRewards(guildId)), ...patch };
  if (Object.values(next).some((amount) => !Number.isInteger(amount) || amount < 0 || amount > GUILD_REWARD_MAX)) {
    throw new RangeError(`reward amounts must be whole numbers from 0 to ${GUILD_REWARD_MAX}`);
  }
  await prisma.guildWarReward.upsert({ where: { guildId }, create: { guildId, ...next }, update: next });
  return next;
}

/** Purpose: the immutable rate provenance stored on ledger entries paid with these amounts. */
export function guildRewardRatePolicy(amounts: GuildRewardAmounts) {
  const definition = {
    schemaVersion: 3,
    speedWindowHours: GUILD_WAR_SPEED_WINDOW_MS / 3_600_000,
    donationTarget: GUILD_DONATION_WEEK_TARGET,
    activeDaysTarget: GUILD_ACTIVE_DAYS_TARGET,
    clanGamesTarget: GUILD_CLAN_GAMES_TARGET,
    // Fields that start off are left out while off, so servers that never set them keep the same rate version.
    ...Object.fromEntries(
      GUILD_REWARD_FIELDS.filter((field) => field.recommended > 0 || amounts[field.key] > 0).map((field) => [
        field.key,
        amounts[field.key],
      ]),
    ),
  };
  return {
    version: `guild-v3-${duskEarningDigest(JSON.stringify(definition))}`,
    policyKey: "dusk-guild-rewards",
    definition,
  };
}

/** One observed achievement by one account. */
type Achievement = {
  kind: "war" | "cwl" | "raid" | "donations" | "activity" | "games";
  /** One member is paid at most once per event. */
  event: string;
  playerTag: string;
  amount: number;
  startAt: Date;
  at: Date;
  reason: string;
};

type ClanListing = { clanTag: string; type: string; createdAt: Date };

/** Purpose: restrict evidence to activity that started after this server listed the clan. */
const listedSince = <K extends string>(clans: ClanListing[], startField: K) =>
  clans.map((clan) => ({ clanTag: clan.clanTag, [startField]: { gte: clan.createdAt } }));

async function warAchievements(clans: ClanListing[], amounts: GuildRewardAmounts, from: Date, to: Date): Promise<Achievement[]> {
  const competitive = clans.filter((clan) => clan.type === "COMPETITIVE");
  const wars = await prisma.guildClanWar.findMany({
    where: { warEndTime: { gt: from, lte: to }, OR: listedSince(competitive, "warStartTime") },
  });
  if (wars.length === 0) return [];
  const attacks = await prisma.guildClanWarAttack.findMany({
    where: { OR: wars.map((war) => ({ clanTag: war.clanTag, warStartTime: war.warStartTime })) },
    select: { clanTag: true, warStartTime: true, playerTag: true, stars: true, firstSeenAt: true, defenderTag: true, defenderTownHall: true },
  });
  const members = amounts.hitUpBonus > 0
    ? await prisma.guildClanWarMember.findMany({
        where: { OR: wars.map((war) => ({ clanTag: war.clanTag, warStartTime: war.warStartTime })) },
        select: { clanTag: true, warStartTime: true, playerTag: true, townHall: true },
      })
    : [];
  const townHalls = new Map(members.map((m) => [`${m.clanTag}|${m.warStartTime.getTime()}|${m.playerTag}`, m.townHall]));

  return wars.flatMap((war) => {
    const byPlayer = new Map<string, typeof attacks>();
    for (const attack of attacks) {
      if (attack.clanTag !== war.clanTag || attack.warStartTime.getTime() !== war.warStartTime.getTime()) continue;
      byPlayer.set(attack.playerTag, [...(byPlayer.get(attack.playerTag) ?? []), attack]);
    }
    const deadline = war.warStartTime.getTime() + GUILD_WAR_SPEED_WINDOW_MS;
    return [...byPlayer].map(([playerTag, made]): Achievement => {
      const usedAll = made.length >= war.attacksPerMember;
      const sixPack = made.filter((attack) => attack.stars === 3).length >= 2;
      // An unknown attack time never earns the speed bonus.
      const fast = usedAll && made.every((attack) => attack.firstSeenAt !== null && attack.firstSeenAt.getTime() <= deadline);
      // Town Hall levels above the attacker's own, once per base. An unknown Town Hall pays nothing.
      const ownTownHall = townHalls.get(`${war.clanTag}|${war.warStartTime.getTime()}|${playerTag}`);
      const levelsByBase = new Map(
        made
          .filter((attack) => attack.stars === 3 && ownTownHall && attack.defenderTownHall)
          .map((attack) => [attack.defenderTag, Math.max(0, attack.defenderTownHall! - ownTownHall!)]),
      );
      const base =
        (usedAll ? amounts.participation : 0) + (sixPack ? amounts.sixPackBonus : 0) + (fast ? amounts.speedBonus : 0);
      const hitUp = amounts.hitUpBonus * [...levelsByBase.values()].reduce((sum, levels) => sum + levels, 0);
      return {
        kind: "war",
        event: `${war.clanTag}|${war.warStartTime.toISOString()}`,
        playerTag,
        // A reward over the weekly cap is refused whole, so the bonus never pushes one past it.
        amount: base + Math.min(hitUp, Math.max(0, GUILD_REWARD_MAX - base)),
        startAt: war.warStartTime,
        at: war.warEndTime,
        reason: "Clan war attacks",
      };
    });
  });
}

/** Reads the existing CWL history. */
async function cwlAchievements(clans: ClanListing[], amounts: GuildRewardAmounts, from: Date, to: Date): Promise<Achievement[]> {
  const rounds = await prisma.cwlRoundHistory.findMany({
    where: { endTime: { gt: from, lte: to }, OR: listedSince(clans, "startTime") },
    include: { members: true },
  });
  return rounds.flatMap((round) =>
    round.members
      .filter((member) => member.attacksUsed > 0)
      .map((member) => ({
        kind: "cwl" as const,
        event: `${round.clanTag}|${round.startTime!.toISOString()}`,
        playerTag: member.playerTag,
        amount: amounts.cwlAttack + (member.stars >= 3 ? amounts.cwlThreeStar : 0),
        startAt: round.startTime!,
        at: round.endTime!,
        reason: "CWL war attack",
      })),
  );
}

/** Reads the existing raid weekend records; only final evidence counts. */
async function raidAchievements(
  clans: ClanListing[],
  amounts: GuildRewardAmounts,
  from: Date,
  to: Date,
  guildId: string,
): Promise<Achievement[]> {
  const rows = await prisma.raidMemberWeekendRecord.findMany({
    where: {
      guildId,
      evidenceFinal: true,
      raidSeasonEndTime: { gt: from, lte: to },
      OR: listedSince(clans, "raidSeasonStartTime").map((clan) => ({
        sourceClanTag: bare(clan.clanTag),
        raidSeasonStartTime: clan.raidSeasonStartTime,
      })),
    },
  });
  return rows
    .filter((row) => (row.attackLimit ?? 0) > 0 && (row.attacksUsed ?? 0) >= row.attackLimit! + (row.bonusAttackLimit ?? 0))
    .map((row) => ({
      kind: "raid" as const,
      event: row.raidSeasonStartTime.toISOString(),
      playerTag: `#${bare(row.playerTag)}`,
      amount: amounts.raidAllAttacks,
      startAt: row.raidSeasonStartTime,
      at: row.raidSeasonEndTime!,
      reason: "Raid weekend attacks",
    }));
}

async function weekAchievements(clans: ClanListing[], amounts: GuildRewardAmounts, from: Date, to: Date): Promise<Achievement[]> {
  const rows = await prisma.guildClanMemberWeek.findMany({
    where: {
      // A week counts once it has ended.
      weekStart: {
        gt: new Date(from.getTime() - DUSK_EARNING_WEEK_MS),
        lte: new Date(duskEarningWeekStart(to).getTime() - DUSK_EARNING_WEEK_MS),
      },
      OR: listedSince(clans, "weekStart"),
    },
  });
  // A member who moved between listed clans keeps what they did in both.
  const totals = new Map<string, { playerTag: string; weekStart: Date; donations: number; activeDays: number }>();
  for (const row of rows) {
    const key = `${row.weekStart.toISOString()}|${row.playerTag}`;
    const total = totals.get(key) ?? { playerTag: row.playerTag, weekStart: row.weekStart, donations: 0, activeDays: 0 };
    total.donations += row.donations;
    total.activeDays |= row.activeDays;
    totals.set(key, total);
  }
  return [...totals.values()].flatMap((total) => {
    const base = {
      event: total.weekStart.toISOString(),
      playerTag: total.playerTag,
      startAt: total.weekStart,
      at: new Date(total.weekStart.getTime() + DUSK_EARNING_WEEK_MS - 1),
    };
    const activeDays = total.activeDays.toString(2).split("1").length - 1;
    return [
      ...(total.donations >= GUILD_DONATION_WEEK_TARGET
        ? [{ ...base, kind: "donations" as const, amount: amounts.donationWeek, reason: "Weekly donations" }]
        : []),
      ...(activeDays >= GUILD_ACTIVE_DAYS_TARGET
        ? [{ ...base, kind: "activity" as const, amount: amounts.activeWeek, reason: "Weekly in-game activity" }]
        : []),
    ];
  });
}

/**
 * Reads the Clan Games points the linked-player snapshots already keep. They hold the latest games for a week after
 * the games end, well past the 24 hour settle.
 */
async function gamesAchievements(clans: ClanListing[], amounts: GuildRewardAmounts, from: Date, to: Date): Promise<Achievement[]> {
  // Clan Games run from the 22nd 08:00 to the 28th 08:00 UTC.
  const cycles = [0, -1].map((offset) => ({
    start: new Date(Date.UTC(to.getUTCFullYear(), to.getUTCMonth() + offset, 22, 8)),
    end: new Date(Date.UTC(to.getUTCFullYear(), to.getUTCMonth() + offset, 28, 8)),
  }));
  const cycle = cycles.find(({ end }) => end > from && end <= to);
  if (!cycle) return [];
  const listed = clans.filter((clan) => clan.createdAt <= cycle.start).map((clan) => clan.clanTag);
  const rows = await prisma.todoPlayerSnapshot.findMany({
    where: {
      gamesCycleKey: String(cycle.start.getTime()),
      gamesPoints: { gte: GUILD_CLAN_GAMES_TARGET },
      clanTag: { in: listed },
    },
    select: { playerTag: true },
  });
  return rows.map((row) => ({
    kind: "games",
    event: cycle.start.toISOString(),
    playerTag: row.playerTag,
    amount: amounts.clanGames,
    startAt: cycle.start,
    at: cycle.end,
    reason: "Clan Games points",
  }));
}

/**
 * Purpose: everything one server owes its members from observed evidence of the clans it lists. Regular wars pay only
 * for competitive clans; CWL, raids, donations, activity and Clan Games pay for every listed clan. Activity that
 * started before the server listed the clan never pays. Owes nothing while the server is not in `collectionGuildIds`,
 * or for a held clan (`GuildClanHold`).
 */
export async function loadGuildRewards(input: {
  guildId: string;
  from: Date;
  to: Date;
  requireVerifiedAccounts: boolean;
}) {
  const { guildId, from, to } = input;
  if (!(await collectionGuildIds())?.includes(guildId)) return [];
  const listed = await prisma.guildClan.findMany({
    where: { guildId },
    select: { clanTag: true, type: true, createdAt: true },
  });
  if (listed.length === 0) return [];
  const [isHeld, heldAt] = await Promise.all([heldClans(), lastHeld(guildId)]);
  // A released clan counts as listed from when it was last held, so work from the hold is never paid.
  const clans = listed
    .filter((clan) => !isHeld(guildId, clan.clanTag))
    .map((clan) => {
      const released = heldAt(clan.clanTag);
      return released && released > clan.createdAt ? { ...clan, createdAt: released } : clan;
    });
  if (clans.length === 0) return [];
  const amounts = await getGuildRewards(guildId);
  const achievements = (
    await Promise.all(
      [warAchievements, cwlAchievements, raidAchievements, weekAchievements, gamesAchievements].map((load) =>
        load(clans, amounts, from, to, guildId),
      ),
    )
  )
    .flat()
    .filter((achievement) => achievement.amount > 0);
  if (achievements.length === 0) return [];

  const links = await prisma.playerLink.findMany({
    where: {
      playerTag: { in: [...new Set(achievements.map((achievement) => achievement.playerTag))] },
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

  // The member's best account decides, so a second account never pays the same event twice.
  const best = new Map<string, Achievement & { discordUserId: string }>();
  for (const achievement of achievements) {
    const discordUserId = userByTag.get(achievement.playerTag);
    if (!discordUserId) continue;
    const key = `${achievement.kind}|${achievement.event}|${discordUserId}`;
    if (achievement.amount > (best.get(key)?.amount ?? 0)) best.set(key, { ...achievement, discordUserId });
  }

  const ratePolicy = guildRewardRatePolicy(amounts);
  return [...best.values()].flatMap((reward) => {
    const identityId = identityByUser.get(reward.discordUserId);
    if (!identityId) return [];
    const digest = duskEarningDigest(reward.kind, reward.event);
    return [
      {
        guildId,
        discordUserId: reward.discordUserId,
        bucket: "routine" as const,
        amount: reward.amount,
        at: reward.at,
        sourceEventType: `dusk-guild-${reward.kind}`,
        sourceEventId: `${digest}:${duskEarningDigest(guildId, identityId)}`,
        keySuffix: `guild:${digest}`,
        reason: reward.reason,
        playerTags: [reward.playerTag],
        activityStartAt: reward.startAt,
        ratePolicy,
      },
    ];
  });
}
