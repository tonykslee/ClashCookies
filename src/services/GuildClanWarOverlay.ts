import { prisma } from "../prisma";
import { formatError } from "../helper/formatError";
import { clansHeldEverywhere, heldClans } from "./GuildClanHold";

/**
 * Purpose: show a linked player's observed server-clan war where no tracked FWA war is already on their snapshot.
 * Read-time only: stored todo snapshots are never changed. With `guildId`, only that server's listed clans are used
 * (and its clan names shown); "allServers" is for a member's own reminders, which belong to no one server. A held
 * clan is left out: for that server, or from reminders once every server listing it holds it.
 */
export async function overlayGuildClanWars<
  T extends { playerTag: string; warActive: boolean; warSourceUpdatedAt?: Date | null },
>(snapshots: T[], scope: { guildId: string } | "allServers", now = new Date()): Promise<Array<T & { guildClanWar?: true }>> {
  const tags = snapshots.filter((row) => !row.warActive).map((row) => row.playerTag);
  if (!tags.length) return snapshots;
  try {
    let listed: Array<{ clanTag: string; name: string | null }> | null = null;
    if (scope !== "allServers") {
      const rows = await prisma.guildClan.findMany({ where: { guildId: scope.guildId }, select: { clanTag: true, name: true } });
      const isHeld = await heldClans();
      listed = rows.filter((clan) => !isHeld(scope.guildId, clan.clanTag));
      if (!listed.length) return snapshots;
    }
    const members = await prisma.guildClanWarMember.findMany({
      where: { playerTag: { in: tags }, ...(listed ? { clanTag: { in: listed.map((clan) => clan.clanTag) } } : {}) },
      orderBy: { warStartTime: "desc" },
    });
    if (!members.length) return snapshots;
    // `inWar` past its end time means the end was never observed, so it is not shown as active.
    const observed = await prisma.guildClanWar.findMany({
      where: {
        state: "inWar",
        warEndTime: { gt: now },
        OR: members.map(({ clanTag, warStartTime }) => ({ clanTag, warStartTime })),
      },
    });
    const heldByAll = listed ? new Set<string>() : await clansHeldEverywhere([...new Set(observed.map((war) => war.clanTag))]);
    const wars = observed.filter((war) => !heldByAll.has(war.clanTag));
    if (!wars.length) return snapshots;
    const attacks = await prisma.guildClanWarAttack.findMany({
      where: {
        playerTag: { in: tags },
        OR: wars.map(({ clanTag, warStartTime }) => ({ clanTag, warStartTime })),
      },
      select: { clanTag: true, warStartTime: true, playerTag: true },
    });
    const names = new Map((listed ?? []).map((clan) => [clan.clanTag, clan.name]));
    const keyOf = (row: { clanTag: string; warStartTime: Date }) => `${row.clanTag}:${row.warStartTime.getTime()}`;
    const warByKey = new Map(wars.map((war) => [keyOf(war), war]));

    return snapshots.map((snapshot) => {
      if (snapshot.warActive) return snapshot;
      const member = members.find((row) => row.playerTag === snapshot.playerTag && warByKey.has(keyOf(row)));
      if (!member) return snapshot;
      const war = warByKey.get(keyOf(member))!;
      return {
        ...snapshot,
        guildClanWar: true as const,
        warActive: true,
        warPhase: "battle day",
        warClanTag: war.clanTag,
        warClanName: names.get(war.clanTag) ?? war.clanTag,
        warPosition: member.mapPosition,
        warEndsAt: war.warEndTime,
        warSourceUpdatedAt: war.updatedAt,
        warClanStars: war.clanStars,
        warOpponentStars: war.opponentStars,
        warAttacksMax: war.attacksPerMember,
        warAttacksUsed: attacks.filter((row) => row.playerTag === snapshot.playerTag && keyOf(row) === keyOf(war)).length,
      };
    });
  } catch (error) {
    // The overlay is additive; without it the snapshot is shown as stored.
    console.warn(`[guild-clan] event=war_overlay_failed error=${formatError(error)}`);
    return snapshots;
  }
}
