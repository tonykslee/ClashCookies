import { prisma } from "../prisma";
import type { ClanCapitalRaidSeason } from "./CoCService";
import { normalizeRaidTrackedClanTag } from "./RaidTrackedClanService";

function toNonNegativeInt(input: unknown): number | null {
  if (input === null || input === undefined || input === "") return null;
  const value = Math.trunc(Number(input));
  return Number.isFinite(value) && value >= 0 ? value : null;
}

function toValidDate(input: unknown): Date | null {
  if (input instanceof Date) return Number.isFinite(input.getTime()) ? input : null;
  return null;
}

/**
 * Purpose: persist per-member attacks and Capital Gold looted from a raid season payload that the
 * raid dashboard has already loaded. No extra CoC call. Idempotent per (guild, clan, weekend, player).
 */
export async function persistRaidMemberWeekendRecords(input: {
  guildId: string | null | undefined;
  sourceClanTag: string;
  raidSeasonStartTime: Date | null;
  raidSeasonEndTime?: Date | null;
  season: Pick<ClanCapitalRaidSeason, "members">;
  observedAt?: Date;
}): Promise<{ upsertedCount: number; skippedCount: number }> {
  const guildId = String(input.guildId ?? "").trim();
  const sourceClanTag = normalizeRaidTrackedClanTag(input.sourceClanTag);
  const start = toValidDate(input.raidSeasonStartTime);
  if (!guildId || !sourceClanTag || !start || !Array.isArray(input.season.members)) {
    return { upsertedCount: 0, skippedCount: 0 };
  }
  const observedAt = input.observedAt ?? new Date();
  const end = toValidDate(input.raidSeasonEndTime ?? null);
  const writes: Array<Promise<unknown>> = [];
  let skippedCount = 0;

  for (const member of input.season.members) {
    const playerTag = normalizeRaidTrackedClanTag(String(member?.tag ?? ""));
    if (!playerTag) {
      skippedCount += 1;
      continue;
    }
    const row = {
      guildId,
      sourceClanTag,
      raidSeasonStartTime: start,
      raidSeasonEndTime: end,
      playerTag,
      playerName: String(member?.name ?? "").replace(/\s+/g, " ").trim() || null,
      attacksUsed: toNonNegativeInt(member?.attacks),
      attackLimit: toNonNegativeInt(member?.attackLimit),
      bonusAttackLimit: toNonNegativeInt(member?.bonusAttackLimit),
      capitalResourcesLooted: toNonNegativeInt(member?.capitalResourcesLooted),
      observedAt,
    };
    writes.push(
      prisma.raidMemberWeekendRecord.upsert({
        where: {
          guildId_sourceClanTag_raidSeasonStartTime_playerTag: {
            guildId,
            sourceClanTag,
            raidSeasonStartTime: start,
            playerTag,
          },
        },
        create: row,
        update: row,
      }),
    );
  }
  if (writes.length > 0) await Promise.all(writes);
  return { upsertedCount: writes.length, skippedCount };
}
