import { normalizeClashTagWithHash } from "../helper/clashTag";
import { prisma } from "../prisma";
import { duskEarningWeekStart } from "./DuskEarningPolicy";
import type { DuskQuestEvidence } from "./DuskQuestService";
import { resolveVerifiedOwner } from "./PlayerLinkOwnershipService";
import { authorizedRaidGuilds } from "./RaidClanAuthorization";

const MAX_RAID_ROWS = 20_000;
const DAY_MS = 24 * 60 * 60 * 1000;
/** Recent means one of the four weekends before the latest one, whose capture may still be retrying. */
const HISTORY_FROM_MS = 31 * DAY_MS;
const HISTORY_TO_MS = 7 * DAY_MS;

/** One member's finalized raid results for the week in which the raid weekend started. */
export type RaidQuestEvidence = {
  identityId: string;
  weekStart: Date;
  capitalGold: Array<DuskQuestEvidence["capitalGold"][number]>;
  soloDistricts: Array<DuskQuestEvidence["soloDistricts"][number]>;
};

type MemberWeekend = {
  sourceClanTag: string;
  playerTag: string;
  raidSeasonStartTime: Date;
  raidSeasonEndTime: Date | null;
  attacksUsed: number | null;
  capitalResourcesLooted: number | null;
};

/**
 * Purpose: final records that can only be this server's activity. A raid clan shared by several servers,
 * or a weekend of an account that another server also holds, counts for none of them.
 */
async function loadFinalMemberWeekends(input: {
  guildId: string;
  from: Date;
  to: Date;
  playerTags?: readonly string[];
  env?: NodeJS.ProcessEnv;
}): Promise<MemberWeekend[]> {
  const rows = await prisma.raidMemberWeekendRecord.findMany({
    where: {
      guildId: input.guildId,
      evidenceFinal: true,
      raidSeasonStartTime: { gte: input.from, lt: input.to },
      ...(input.playerTags ? { playerTag: { in: input.playerTags.map(bareTag) } } : {}),
    },
    orderBy: [{ raidSeasonStartTime: "asc" }, { id: "asc" }],
    take: MAX_RAID_ROWS + 1,
  });
  if (rows.length > MAX_RAID_ROWS) throw new Error("Dusk raid evidence exceeds its bounded row limit.");

  const own = rows.filter((row) => {
    const guilds = authorizedRaidGuilds(row.sourceClanTag, input.env);
    return guilds.length === 1 && guilds[0] === input.guildId;
  });
  if (own.length === 0) return own;
  // Also covers a clan reassigned between servers, whose earlier rows are kept.
  const elsewhere = await prisma.raidMemberWeekendRecord.findMany({
    where: {
      guildId: { not: input.guildId },
      playerTag: { in: [...new Set(own.map((row) => row.playerTag))] },
      raidSeasonStartTime: { gte: input.from, lt: input.to },
    },
    select: { sourceClanTag: true, playerTag: true, raidSeasonStartTime: true },
    take: MAX_RAID_ROWS + 1,
  });
  if (elsewhere.length > MAX_RAID_ROWS) throw new Error("Dusk raid evidence exceeds its bounded row limit.");
  const activity = (row: { sourceClanTag: string; playerTag: string; raidSeasonStartTime: Date }) =>
    `${row.sourceClanTag}|${row.playerTag}|${row.raidSeasonStartTime.getTime()}`;
  const duplicated = new Set(elsewhere.map(activity));
  return own.filter((row) => !duplicated.has(activity(row)));
}

function bareTag(tag: string): string {
  return normalizeClashTagWithHash(tag).slice(1);
}

/** Verified owner of the account for the whole weekend, or null. */
async function weekendOwner(row: MemberWeekend): Promise<string | null> {
  if (!row.raidSeasonEndTime) return null;
  const owner = await resolveVerifiedOwner({
    playerTag: normalizeClashTagWithHash(row.playerTag),
    from: row.raidSeasonStartTime,
    to: row.raidSeasonEndTime,
  });
  return owner.status === "KNOWN" ? owner.identityId : null;
}

/** Only accounts that were ever token-proven can resolve to an owner, so others are not looked up. */
async function provenOnly(rows: MemberWeekend[]): Promise<MemberWeekend[]> {
  if (rows.length === 0) return [];
  const proven = new Set(
    (
      await prisma.playerLinkOwnershipEvent.findMany({
        where: { playerTag: { in: [...new Set(rows.map((row) => normalizeClashTagWithHash(row.playerTag)))] }, ownerProven: true },
        select: { playerTag: true },
        distinct: ["playerTag"],
      })
    ).map((event) => event.playerTag),
  );
  return rows.filter((row) => proven.has(normalizeClashTagWithHash(row.playerTag)));
}

/**
 * Purpose: members who raided, with verified ownership, in a settled weekend before `weekStart`. It reads
 * only weekends that can no longer change, so the answer does not depend on when in the week it is asked.
 */
export async function loadRaidEligibleIdentities(input: {
  guildId: string;
  weekStart: Date;
  identityIds: readonly string[];
  playerTags: readonly string[];
  env?: NodeJS.ProcessEnv;
}): Promise<Set<string>> {
  const wanted = new Set(input.identityIds);
  const eligible = new Set<string>();
  const rows = await provenOnly(
    await loadFinalMemberWeekends({
      guildId: input.guildId,
      from: new Date(input.weekStart.getTime() - HISTORY_FROM_MS),
      to: new Date(input.weekStart.getTime() - HISTORY_TO_MS),
      playerTags: input.playerTags,
      env: input.env,
    }),
  );
  for (const row of rows) {
    if (eligible.size === wanted.size) break;
    if (!((row.attacksUsed ?? 0) > 0)) continue;
    const identityId = await weekendOwner(row);
    if (identityId && wanted.has(identityId)) eligible.add(identityId);
  }
  return eligible;
}

/**
 * Purpose: finalized raid results for weekends starting in `[from, to)`. Every gap withholds: a partial
 * record, no weekend end, unproven ownership, or a district whose stored hits do not add up.
 */
export async function loadRaidQuestEvidence(input: {
  guildId: string;
  from: Date;
  to: Date;
  playerTags?: readonly string[];
  env?: NodeJS.ProcessEnv;
}): Promise<RaidQuestEvidence[]> {
  const rows = await provenOnly(await loadFinalMemberWeekends(input));
  if (rows.length === 0) return [];

  const hits = await prisma.raidDistrictHitHistory.findMany({
    where: {
      guildId: input.guildId,
      evidenceFinal: true,
      raidSeasonStartTime: { gte: input.from, lt: input.to },
    },
    take: MAX_RAID_ROWS + 1,
  });
  if (hits.length > MAX_RAID_ROWS) throw new Error("Dusk raid evidence exceeds its bounded row limit.");
  const districts = new Map<string, typeof hits>();
  for (const hit of hits) {
    const key = [hit.sourceClanTag, hit.raidSeasonStartTime.getTime(), hit.defenderTag, hit.districtName].join("|");
    const group = districts.get(key);
    if (group) group.push(hit);
    else districts.set(key, [hit]);
  }
  // One account, every recorded hit of the district, and the district destroyed.
  const solos = [...districts.values()].filter((group) =>
    group.every(
      (hit) =>
        hit.attackerTag === group[0].attackerTag &&
        hit.districtFinalAttackCount === group.length &&
        hit.districtFinalDestructionPercent === 100,
    ),
  );

  const byMemberWeek = new Map<string, RaidQuestEvidence>();
  for (const row of rows) {
    const identityId = await weekendOwner(row);
    if (!identityId) continue;
    const at = row.raidSeasonStartTime;
    const weekStart = duskEarningWeekStart(at);
    const key = `${identityId}|${weekStart.toISOString()}`;
    const evidence = byMemberWeek.get(key) ?? { identityId, weekStart, capitalGold: [], soloDistricts: [] };
    byMemberWeek.set(key, evidence);
    if (row.capitalResourcesLooted !== null) evidence.capitalGold.push({ at, looted: row.capitalResourcesLooted });
    for (const group of solos) {
      const [hit] = group;
      if (
        hit.sourceClanTag !== row.sourceClanTag ||
        hit.raidSeasonStartTime.getTime() !== at.getTime() ||
        hit.attackerTag !== row.playerTag
      ) {
        continue;
      }
      evidence.soloDistricts.push({ at, hits: group.length, capitalPeak: hit.districtName === "Capital Peak" });
    }
  }
  return [...byMemberWeek.values()];
}
