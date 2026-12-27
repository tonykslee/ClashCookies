import { prisma } from "../prisma";
import type { ClanCapitalRaidSeason } from "./CoCService";
import { isRaidClanAuthorized } from "./RaidClanAuthorization";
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
  /** True only for an authoritative ended-season payload; never inferred from the clock. */
  final?: boolean;
  /** The server lists this clan itself (`GuildClan`); the rows are written for that server only. */
  serverListed?: boolean;
}): Promise<{ upsertedCount: number; skippedCount: number }> {
  const guildId = String(input.guildId ?? "").trim();
  const sourceClanTag = normalizeRaidTrackedClanTag(input.sourceClanTag);
  const start = toValidDate(input.raidSeasonStartTime);
  if (
    !guildId ||
    !sourceClanTag ||
    !(input.serverListed || isRaidClanAuthorized(guildId, sourceClanTag)) ||
    !start ||
    !Array.isArray(input.season.members)
  ) {
    return { upsertedCount: 0, skippedCount: 0 };
  }
  const members = input.season.members;
  const scope = JSON.stringify(["raid-member-evidence", guildId, sourceClanTag, start.getTime()]);
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${scope}, 0))`;
    const observedAt = input.observedAt ?? new Date();
    const end = toValidDate(input.raidSeasonEndTime ?? null);
    const final = input.final === true;
    const existingRows = await tx.raidMemberWeekendRecord.findMany({
      where: {
        guildId,
        sourceClanTag: { in: [sourceClanTag, `#${sourceClanTag}`] },
        raidSeasonStartTime: start,
      },
      select: { playerTag: true, evidenceFinal: true, observedAt: true },
    });
    if (existingRows.some((row) => row.evidenceFinal && (!final || row.observedAt > observedAt))) {
      return { upsertedCount: 0, skippedCount: members?.length ?? 0 };
    }
    const existingByPlayer = new Map(
      existingRows.map((row) => [row.playerTag.replace(/^#/, ""), row]),
    );
    const writes: Array<Promise<unknown>> = [];
    let skippedCount = 0;

    for (const member of members) {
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
        evidenceFinal: final,
      };
      const existing = existingByPlayer.get(playerTag);
      // Older replays never overwrite newer evidence, and partial data never overwrites final rows.
      if (existing && existing.evidenceFinal === final && existing.observedAt > observedAt) {
        skippedCount += 1;
        continue;
      }
      writes.push(
        tx.raidMemberWeekendRecord.upsert({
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
  }, { isolationLevel: "ReadCommitted", timeout: 15_000 });
}
