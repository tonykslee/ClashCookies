import { prisma } from "../prisma";
import { duskEarningWeekStart } from "./DuskEarningPolicy";

const DAY_MS = 24 * 60 * 60 * 1000;
type Member = {
  tag?: string;
  donations?: number;
  donationsReceived?: number;
  trophies?: number;
  builderBaseTrophies?: number;
  expLevel?: number;
};

export type GuildClanSource = { getClan(tag: string): Promise<{ memberList?: Member[] }> };

const isCount = (value: unknown): value is number => Number.isInteger(value) && (value as number) >= 0;
const fieldText = (value: unknown) => (isCount(value) ? String(value) : "");

/**
 * Purpose: fold one member list into this week's donation totals and active days. A field the game left out is
 * unknown, never zero: its last stored value stays the one to compare with. Returns how many members could not be
 * used for lack of a tag or donation count; nothing is written for them.
 */
export async function recordGuildClanMembers(clanTag: string, members: Member[], now: Date): Promise<number> {
  let incomplete = 0;
  const weekStart = duskEarningWeekStart(now);
  const today = 1 << Math.floor((now.getTime() - weekStart.getTime()) / DAY_MS);
  const rows = new Map(
    (await prisma.guildClanMemberWeek.findMany({ where: { clanTag, weekStart } })).map((row) => [row.playerTag, row]),
  );
  for (const member of members) {
    const count = member?.donations;
    if (!member?.tag || !isCount(count)) {
      incomplete += 1;
      continue;
    }
    const row = rows.get(member.tag);
    const stored = row?.lastSignature.split("|") ?? [];
    const seen = [count, member.donationsReceived, member.trophies, member.builderBaseTrophies, member.expLevel].map(fieldText);
    const signature = seen.map((value, field) => value || stored[field] || "").join("|");
    const changed = seen.some((value, field) => value && stored[field] && value !== stored[field]);
    if (!row) {
      // The first sighting of a week is only a starting point.
      await prisma.guildClanMemberWeek.createMany({
        data: [{ clanTag, weekStart, playerTag: member.tag, donations: 0, lastDonationCount: count, lastSignature: signature, activeDays: 0 }],
        skipDuplicates: true,
      });
      continue;
    }
    if (row.lastSignature === signature) continue;
    await prisma.guildClanMemberWeek.update({
      where: { clanTag_weekStart_playerTag: { clanTag, weekStart, playerTag: member.tag } },
      data: {
        // The game's counter restarts each season, so a lower value is all new.
        donations: row.donations + (count >= row.lastDonationCount ? count - row.lastDonationCount : count),
        lastDonationCount: count,
        lastSignature: signature,
        // A field seen for the first time is a starting point, not activity.
        activeDays: changed ? row.activeDays | today : row.activeDays,
      },
    });
  }
  return incomplete;
}
