import { prisma } from "../prisma";
import type { ClanWar } from "../generated/coc-api";
import { isDuskEarningRuntime } from "./DuskEarningPolicy";
import { runtimeLifecycle } from "./RuntimeLifecycle";
import { parseCocTime } from "./war-events/core";

export const GUILD_CLAN_WAR_INTERVAL_MS = 15 * 60 * 1000;
/** Upper bound on clans polled per pass, one Clash API call each. */
export const GUILD_CLAN_WAR_POLL_LIMIT = 100;

type CurrentWarSource = { getCurrentWar(tag: string): Promise<ClanWar | null> };

/**
 * Purpose: store one observed war of a server clan. Idempotent: the lineup and each attack are written once, and an
 * ended war never goes back to in progress. Preparation and unreadable wars write nothing.
 */
export async function recordGuildClanWar(clanTag: string, war: ClanWar | null, now = new Date()): Promise<boolean> {
  const state = String(war?.state ?? "");
  if (state !== "inWar" && state !== "warEnded") return false;
  const warStartTime = parseCocTime(war?.startTime);
  const warEndTime = parseCocTime(war?.endTime);
  const teamSize = war?.teamSize;
  const attacksPerMember = war?.attacksPerMember;
  if (!warStartTime || !warEndTime || !teamSize || !attacksPerMember) return false;

  const key = { clanTag, warStartTime };
  const defenders = new Map((war?.opponent?.members ?? []).map((member) => [member.tag, member]));
  const members = (war?.clan?.members ?? []).flatMap((member) =>
    member.tag ? [{ ...member, tag: member.tag }] : [],
  );
  const data = { warEndTime, teamSize, attacksPerMember, opponentTag: war?.opponent?.tag ?? null };

  await prisma.$transaction(async (tx) => {
    const existing = await tx.guildClanWar.findUnique({
      where: { clanTag_warStartTime: key },
      select: { state: true },
    });
    await tx.guildClanWar.upsert({
      where: { clanTag_warStartTime: key },
      create: { ...key, ...data, state },
      update: { ...data, state: existing?.state === "warEnded" ? "warEnded" : state },
    });
    await tx.guildClanWarMember.createMany({
      data: members.map((member) => ({
        ...key,
        playerTag: member.tag,
        playerName: member.name ?? null,
        mapPosition: member.mapPosition ?? null,
        townHall: member.townhallLevel ?? null,
      })),
      skipDuplicates: true,
    });
    await tx.guildClanWarAttack.createMany({
      data: members.flatMap((member) =>
        (member.attacks ?? []).flatMap((attack) => {
          if (attack.order == null || attack.stars == null || attack.destructionPercentage == null) return [];
          const defender = defenders.get(attack.defenderTag);
          return [
            {
              ...key,
              playerTag: member.tag,
              attackOrder: attack.order,
              defenderTag: attack.defenderTag ?? null,
              defenderPosition: defender?.mapPosition ?? null,
              defenderTownHall: defender?.townhallLevel ?? null,
              stars: attack.stars,
              destruction: attack.destructionPercentage,
              firstSeenAt: state === "inWar" ? now : null,
            },
          ];
        }),
      ),
      skipDuplicates: true,
    });
  });
  return true;
}

/** Purpose: one bounded pass over competitive server clans; a failing clan never stops the others. */
export async function collectGuildClanWars(coc: CurrentWarSource): Promise<{ polled: number; recorded: number; failed: number }> {
  const clans = await prisma.guildClan.findMany({
    where: { type: "COMPETITIVE" },
    distinct: ["clanTag"],
    select: { clanTag: true },
    orderBy: { clanTag: "asc" },
    take: GUILD_CLAN_WAR_POLL_LIMIT + 1,
  });
  if (clans.length > GUILD_CLAN_WAR_POLL_LIMIT) {
    console.warn(`[guild-clan-war] event=poll_limit_reached limit=${GUILD_CLAN_WAR_POLL_LIMIT}`);
  }
  const counts = { polled: 0, recorded: 0, failed: 0 };
  for (const { clanTag } of clans.slice(0, GUILD_CLAN_WAR_POLL_LIMIT)) {
    counts.polled += 1;
    try {
      if (await recordGuildClanWar(clanTag, await coc.getCurrentWar(clanTag))) counts.recorded += 1;
    } catch (error) {
      // A private war log or API failure leaves the war unknown rather than recording a guess.
      counts.failed += 1;
      console.warn(`[guild-clan-war] event=clan_failed clan=${clanTag} error=${String(error)}`);
    }
  }
  return counts;
}

let running = false;

/** Purpose: poll every 15 minutes, only on the production-active runtime. */
export function startGuildClanWarScheduler(coc: CurrentWarSource, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!isDuskEarningRuntime(env)) return false;
  const runOnce = async () => {
    if (running) return;
    running = true;
    try {
      const counts = await collectGuildClanWars(coc);
      if (counts.polled) {
        console.info(`[guild-clan-war] event=run polled=${counts.polled} recorded=${counts.recorded} failed=${counts.failed}`);
      }
    } catch (error) {
      console.error(`[guild-clan-war] event=run_failed error=${String(error)}`);
    } finally {
      running = false;
    }
  };
  runtimeLifecycle.setInterval(() => void runOnce(), GUILD_CLAN_WAR_INTERVAL_MS);
  void runOnce();
  return true;
}
