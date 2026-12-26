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

/** Purpose: fold one member list into this week's donation totals and active days. */
export async function recordGuildClanMembers(clanTag: string, members: Member[], now: Date): Promise<void> {
  const weekStart = duskEarningWeekStart(now);
  const today = 1 << Math.floor((now.getTime() - weekStart.getTime()) / DAY_MS);
  const rows = new Map(
    (await prisma.guildClanMemberWeek.findMany({ where: { clanTag, weekStart } })).map((row) => [row.playerTag, row]),
  );
  for (const member of members) {
    if (!member.tag) continue;
    const count = member.donations ?? 0;
    const signature = [count, member.donationsReceived, member.trophies, member.builderBaseTrophies, member.expLevel].join("|");
    const row = rows.get(member.tag);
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
        activeDays: row.activeDays | today,
      },
    });
  }
}
