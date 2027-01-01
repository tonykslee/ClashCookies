import { prisma } from "../prisma";
import type { ClanWar } from "../generated/coc-api";
import { isDuskEarningRuntime } from "./DuskEarningPolicy";
import type { CoCService } from "./CoCService";
import { cwlStateService } from "./CwlStateService";
import { heldClans, recordHeldClans } from "./GuildClanHold";
import { collectionGuildIds } from "./GuildCollectionAccess";
import { guildSetupService } from "./GuildSetupService";
import { GuildClanSource, recordGuildClanMembers } from "./GuildClanActivityEvidenceService";
import { runtimeLifecycle } from "./RuntimeLifecycle";
import { parseCocTime } from "./war-events/core";

export const GUILD_CLAN_WAR_INTERVAL_MS = 15 * 60 * 1000;
/** Upper bound on clans polled per pass, one Clash API call each. */
export const GUILD_CLAN_WAR_POLL_LIMIT = 100;
export const GUILD_CLAN_CWL_LAST_DAY = 12;

type CurrentWarSource = { getCurrentWar(tag: string): Promise<ClanWar | null> };

/**
 * Purpose: keep each pass within the limit while every listed clan still gets its turn. Successive 15-minute passes
 * take successive slices; the choice depends only on the time, so it survives restarts.
 */
export function guildClanPollSlice(clanTags: string[], now: Date, limit = GUILD_CLAN_WAR_POLL_LIMIT): string[] {
  if (clanTags.length <= limit) return clanTags;
  const pass = Math.floor(now.getTime() / GUILD_CLAN_WAR_INTERVAL_MS);
  const start = (pass * limit) % clanTags.length;
  return [...clanTags, ...clanTags].slice(start, start + limit);
}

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
  const data = {
    warEndTime,
    teamSize,
    attacksPerMember,
    opponentTag: war?.opponent?.tag ?? null,
    // Left as stored when the game omits them; null means never observed.
    clanStars: war?.clan?.stars,
    opponentStars: war?.opponent?.stars,
  };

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

/**
 * Purpose: admit waiting servers, then one bounded pass over the clans listed by servers in `collectionGuildIds`. Regular wars are read for competitive clans only; CWL and
 * members for every listed clan. CWL reuses the existing CWL history; raid weekends and Clan Games come from the
 * existing raid capture and linked-player snapshots. A failing source never stops the others.
 */
export async function collectGuildClanEvidence(
  coc: CurrentWarSource & GuildClanSource,
  now = new Date(),
  onPromoted?: (guildId: string) => Promise<unknown>,
): Promise<{ polled: number; failed: number }> {
  try {
    for (const guildId of await guildSetupService.promoteWaitlisted()) {
      console.info(`[guild-setup] event=waitlist_promoted guild=${guildId}`);
      // Commands and the welcome catch up without holding up collection.
      void onPromoted?.(guildId).catch((error) => {
        console.warn(`[guild-setup] event=waitlist_follow_up_failed guild=${guildId} error=${String(error)}`);
      });
    }
  } catch (error) {
    // Waiting servers stay waiting; turned-on servers are still collected.
    console.warn(`[guild-setup] event=waitlist_failed error=${String(error)}`);
  }
  const guildIds = await collectionGuildIds();
  if (!guildIds?.length) return { polled: 0, failed: 0 };
  const listed = await prisma.guildClan.findMany({
    where: { guildId: { in: guildIds } },
    select: { guildId: true, clanTag: true, type: true },
    orderBy: { clanTag: "asc" },
  });
  const isHeld = await heldClans();
  // A held server's listing asks for nothing; another server listing the same clan still does.
  const rows = listed.filter((row) => !isHeld(row.guildId, row.clanTag));
  try {
    await recordHeldClans(listed.filter((row) => isHeld(row.guildId, row.clanTag)), now);
  } catch (error) {
    console.warn(`[guild-clan] event=held_clans_not_noted error=${String(error)}`);
  }
  const competitive = new Set(rows.filter((row) => row.type === "COMPETITIVE").map((row) => row.clanTag));
  const clanTags = [...new Set(rows.map((row) => row.clanTag))];
  if (clanTags.length > GUILD_CLAN_WAR_POLL_LIMIT) {
    console.warn(`[guild-clan] event=poll_limit_reached limit=${GUILD_CLAN_WAR_POLL_LIMIT}`);
  }
  const counts = { polled: 0, failed: 0 };
  for (const clanTag of guildClanPollSlice(clanTags, now)) {
    counts.polled += 1;
    const attempt = async (source: string, work: () => Promise<unknown>) => {
      try {
        await work();
      } catch (error) {
        // A private war log or API failure leaves the evidence unknown rather than recording a guess.
        counts.failed += 1;
        console.warn(`[guild-clan] event=source_failed source=${source} clan=${clanTag} error=${String(error)}`);
      }
    };
    if (competitive.has(clanTag)) {
      await attempt("war", async () => recordGuildClanWar(clanTag, await coc.getCurrentWar(clanTag), now));
    }
    // CWL sign-up, preparation and battle days all fall inside the first days of a month (UTC).
    if (now.getUTCDate() <= GUILD_CLAN_CWL_LAST_DAY) {
      await attempt("cwl", () =>
        cwlStateService.refreshTrackedCwlStateForClan({ cocService: coc as unknown as CoCService, clanTag, nowMs: now.getTime() }),
      );
    }
    await attempt("members", async () => {
      await recordGuildClanMembers(clanTag, (await coc.getClan(clanTag)).memberList ?? [], now);
    });
  }
  return counts;
}

let running = false;

/** Purpose: poll every 15 minutes, only on the production-active runtime. */
export function startGuildClanWarScheduler(
  coc: CurrentWarSource & GuildClanSource,
  env: NodeJS.ProcessEnv = process.env,
  onPromoted?: (guildId: string) => Promise<unknown>,
): boolean {
  if (!isDuskEarningRuntime(env)) return false;
  const runOnce = async () => {
    if (running) return;
    running = true;
    try {
      const counts = await collectGuildClanEvidence(coc, new Date(), onPromoted);
      if (counts.polled) console.info(`[guild-clan] event=run polled=${counts.polled} failed=${counts.failed}`);
    } catch (error) {
      console.error(`[guild-clan] event=run_failed error=${String(error)}`);
    } finally {
      running = false;
    }
  };
  runtimeLifecycle.setInterval(() => void runOnce(), GUILD_CLAN_WAR_INTERVAL_MS);
  void runOnce();
  return true;
}
