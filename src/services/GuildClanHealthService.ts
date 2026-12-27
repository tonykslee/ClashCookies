import { prisma } from "../prisma";
import { duskEarningWeekStart } from "./DuskEarningPolicy";

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
export const GUILD_CLAN_HEALTH_DEFAULT_WEEKS = 4;
export const GUILD_CLAN_HEALTH_MAX_WEEKS = 8;

export type GuildClanHealthMember = {
  playerTag: string;
  playerName: string | null;
  donations: number;
  activeDays: number;
  weeksObserved: number;
  warAttacksUsed: number;
  warAttacksAllowed: number;
};

export type GuildClanHealth = {
  trackedSince: Date;
  warsRecorded: number;
  members: GuildClanHealthMember[];
};

const activeDayCount = (mask: number) => mask.toString(2).split("1").length - 1;

/**
 * Purpose: summarize one server clan's own observed evidence for the members seen in its latest week. Wars whose end
 * was never observed are left out, so a missing attack is never guessed. Null means nothing has been observed yet.
 */
export async function getGuildClanHealth(
  clanTag: string,
  weeks = GUILD_CLAN_HEALTH_DEFAULT_WEEKS,
  now = new Date(),
): Promise<GuildClanHealth | null> {
  const from = new Date(duskEarningWeekStart(now).getTime() - (weeks - 1) * WEEK_MS);
  const rows = await prisma.guildClanMemberWeek.findMany({
    where: { clanTag, weekStart: { gte: from } },
    orderBy: { weekStart: "asc" },
  });
  if (!rows.length) return null;
  const latestWeek = rows[rows.length - 1].weekStart.getTime();
  const current = rows.filter((row) => row.weekStart.getTime() === latestWeek).map((row) => row.playerTag);

  const wars = await prisma.guildClanWar.findMany({
    where: { clanTag, state: "warEnded", warStartTime: { gte: from } },
    select: { warStartTime: true, attacksPerMember: true },
  });
  const warStarts = wars.map((war) => war.warStartTime);
  const [lineups, attacks] = await Promise.all([
    prisma.guildClanWarMember.findMany({ where: { clanTag, warStartTime: { in: warStarts } } }),
    prisma.guildClanWarAttack.findMany({
      where: { clanTag, warStartTime: { in: warStarts } },
      select: { playerTag: true },
    }),
  ]);
  const allowed = new Map(wars.map((war) => [war.warStartTime.getTime(), war.attacksPerMember]));

  return {
    trackedSince: rows[0].weekStart,
    warsRecorded: wars.length,
    members: current.map((playerTag) => {
      const own = rows.filter((row) => row.playerTag === playerTag);
      const inWars = lineups.filter((row) => row.playerTag === playerTag);
      return {
        playerTag,
        playerName: inWars[inWars.length - 1]?.playerName ?? null,
        donations: own.reduce((sum, row) => sum + row.donations, 0),
        activeDays: own.reduce((sum, row) => sum + activeDayCount(row.activeDays), 0),
        weeksObserved: own.length,
        warAttacksUsed: attacks.filter((row) => row.playerTag === playerTag).length,
        warAttacksAllowed: inWars.reduce((sum, row) => sum + (allowed.get(row.warStartTime.getTime()) ?? 0), 0),
      };
    }),
  };
}

const LIST_LIMIT = 10;

/** Purpose: render the health report; `names` supplies player names for members who were in no recorded war. */
export function formatGuildClanHealth(health: GuildClanHealth, names: ReadonlyMap<string, string>): string[] {
  const label = (member: GuildClanHealthMember) =>
    `${names.get(member.playerTag) ?? member.playerName ?? "Unknown player"} \`${member.playerTag}\``;
  const list = (title: string, lines: string[]) =>
    lines.length
      ? [
          "",
          `**${title} (${lines.length})**`,
          ...lines.slice(0, LIST_LIMIT),
          ...(lines.length > LIST_LIMIT ? [`and ${lines.length - LIST_LIMIT} more`] : []),
        ]
      : [];
  const total = (pick: (member: GuildClanHealthMember) => number) => health.members.reduce((sum, m) => sum + pick(m), 0);
  const used = total((m) => m.warAttacksUsed);
  const allowed = total((m) => m.warAttacksAllowed);
  // Judged only after two observed weeks, so a member who just joined is not called inactive.
  const inactive = health.members.filter((m) => m.weeksObserved >= 2 && m.activeDays === 0);
  const missed = health.members
    .filter((m) => m.warAttacksAllowed > m.warAttacksUsed)
    .sort((a, b) => b.warAttacksAllowed - b.warAttacksUsed - (a.warAttacksAllowed - a.warAttacksUsed));

  return [
    `Tracked since ${health.trackedSince.toISOString().slice(0, 10)} · ${health.members.length} members · ${total((m) => m.donations)} donations`,
    health.warsRecorded
      ? `Regular wars recorded: ${health.warsRecorded} · attacks used ${used}/${allowed}`
      : "No finished regular wars recorded yet.",
    ...list("No activity seen", inactive.map((m) => `- ${label(m)}`)),
    ...list("Missed war attacks", missed.map((m) => `- ${label(m)}: ${m.warAttacksAllowed - m.warAttacksUsed}`)),
  ];
}
