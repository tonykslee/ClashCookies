import { prisma } from "../prisma";
import { resolveCurrentCwlSeasonKey } from "./CwlRegistryService";

export type GuildClanAttackLine = { playerTag: string; playerName: string | null; used: number; allowed: number; total: number };

/** Purpose: this season's finished CWL rounds of one clan, per member. Unfinished rounds are never counted as missed. */
export async function getGuildClanCwlReport(
  clanTag: string,
  now = new Date(),
): Promise<{ season: string; rounds: number; members: GuildClanAttackLine[] } | null> {
  const season = resolveCurrentCwlSeasonKey(now.getTime());
  const rounds = await prisma.cwlRoundHistory.findMany({
    where: { season, clanTag, roundState: "warEnded" },
    include: { members: { where: { subbedIn: true } } },
    orderBy: { roundDay: "asc" },
  });
  if (!rounds.length) return null;
  const lines = new Map<string, GuildClanAttackLine>();
  for (const member of rounds.flatMap((round) => round.members)) {
    const line = lines.get(member.playerTag) ?? {
      playerTag: member.playerTag, playerName: member.playerName, used: 0, allowed: 0, total: 0,
    };
    line.used += member.attacksUsed;
    line.allowed += member.attacksAvailable;
    line.total += member.stars;
    lines.set(member.playerTag, line);
  }
  return { season, rounds: rounds.length, members: [...lines.values()] };
}

/** Purpose: the latest raid weekend this server has recorded for one of its clans. Records are kept per server. */
export async function getGuildClanRaidReport(
  guildId: string,
  clanTag: string,
): Promise<{ weekendStart: Date; final: boolean; members: GuildClanAttackLine[] } | null> {
  const latest = await prisma.raidMemberWeekendRecord.findFirst({
    where: { guildId, sourceClanTag: clanTag },
    orderBy: { raidSeasonStartTime: "desc" },
    select: { raidSeasonStartTime: true },
  });
  if (!latest) return null;
  const rows = await prisma.raidMemberWeekendRecord.findMany({
    where: { guildId, sourceClanTag: clanTag, raidSeasonStartTime: latest.raidSeasonStartTime },
  });
  return {
    weekendStart: latest.raidSeasonStartTime,
    final: rows.every((row) => row.evidenceFinal),
    // A row with unknown attacks is left out instead of being shown as zero.
    members: rows.flatMap((row) =>
      row.attacksUsed === null || row.attackLimit === null
        ? []
        : [
            {
              playerTag: row.playerTag,
              playerName: row.playerName,
              used: row.attacksUsed,
              allowed: row.attackLimit + (row.bonusAttackLimit ?? 0),
              total: row.capitalResourcesLooted ?? 0,
            },
          ],
    ),
  };
}

/** Purpose: render members with attacks left first, so a leader sees who to chase. */
export function formatGuildClanAttackLines(members: GuildClanAttackLine[], unit: string): string[] {
  return [...members]
    .sort((a, b) => b.allowed - b.used - (a.allowed - a.used) || b.total - a.total)
    .map((line) => `- ${line.playerName ?? "Unknown player"} \`${line.playerTag}\`: ${line.used}/${line.allowed} attacks · ${line.total} ${unit}`);
}
