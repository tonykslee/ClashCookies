import { prisma } from "../prisma";
import { normalizeRaidTrackedClanTag } from "./RaidTrackedClanService";
import type { RaidDashboardAttackSection } from "./RaidDashboardService";

export type PersistRaidDistrictHitHistoryInput = {
  guildId: string | null | undefined;
  sourceClanTag: string;
  raidSeasonStartTime: Date | null;
  attackSections: RaidDashboardAttackSection[];
  observedAt?: Date;
  /**
   * True only when the payload is an authoritative ended-season payload. Never derive this from the
   * clock: a partial snapshot replayed after the weekend ended is not final.
   */
  final?: boolean;
};

function normalizeText(input: unknown): string | null {
  const normalized = String(input ?? "").replace(/\s+/g, " ").trim();
  return normalized.length > 0 ? normalized : null;
}

function normalizeNullableInt(input: unknown): number | null {
  if (input === null || input === undefined || input === "") return null;
  const value = Math.trunc(Number(input));
  return Number.isFinite(value) ? value : null;
}

export async function persistRaidDistrictHitHistoryFromAttackSections(
  input: PersistRaidDistrictHitHistoryInput,
): Promise<{ upsertedCount: number; skippedCount: number }> {
  const guildId = String(input.guildId ?? "").trim();
  const sourceClanTag = normalizeRaidTrackedClanTag(input.sourceClanTag);
  if (!guildId || !sourceClanTag || !(input.raidSeasonStartTime instanceof Date)) {
    return { upsertedCount: 0, skippedCount: 0 };
  }

  const observedAt = input.observedAt ?? new Date();
  const final = input.final === true;
  const sourceTagForms = [sourceClanTag, `#${sourceClanTag}`];
  const existingRows = await prisma.raidDistrictHitHistory.findMany({
    where: {
      guildId,
      sourceClanTag: { in: sourceTagForms },
      raidSeasonStartTime: input.raidSeasonStartTime,
    },
    select: {
      defenderTag: true,
      districtName: true,
      attackOrder: true,
      attackerTag: true,
      evidenceFinal: true,
      observedAt: true,
    },
  });
  // A finalized clan-season is never extended or overwritten by partial data.
  if (!final && existingRows.some((row) => row.evidenceFinal)) {
    return {
      upsertedCount: 0,
      skippedCount: input.attackSections.reduce(
        (sum, section) =>
          sum + section.districts.reduce((inner, district) => inner + (district.attacks?.length ?? 0), 0),
        0,
      ),
    };
  }
  const existingByKey = new Map(
    existingRows.map((row) => [
      [row.defenderTag.replace(/^#/, ""), row.districtName, row.attackOrder, row.attackerTag.replace(/^#/, "")].join("|"),
      row,
    ]),
  );
  let upsertedCount = 0;
  let skippedCount = 0;
  const operations: Array<Promise<unknown>> = [];

  for (const section of input.attackSections) {
    const defenderTag = normalizeRaidTrackedClanTag(section.defenderTag ?? "");
    if (!defenderTag) {
      skippedCount += section.districts.reduce(
        (sum, district) => sum + (district.attacks?.length ?? 0),
        0,
      );
      continue;
    }

    for (const district of section.districts) {
      const districtName = normalizeText(district.name);
      if (!districtName) {
        skippedCount += district.attacks?.length ?? 0;
        continue;
      }

      for (const [index, attack] of (district.attacks ?? []).entries()) {
        const attackerTag = normalizeRaidTrackedClanTag(attack.attackerTag ?? "");
        if (!attackerTag) {
          skippedCount += 1;
          continue;
        }
        const attackOrder = attack.order ?? index + 1;
        const row = {
          guildId,
          sourceClanTag,
          raidSeasonStartTime: input.raidSeasonStartTime,
          defenderTag,
          defenderName: normalizeText(section.defenderName),
          districtName,
          districtHallLevel: normalizeNullableInt(district.districtHallLevel),
          attackOrder,
          attackerTag,
          attackerName: normalizeText(attack.attackerName),
          destructionPercent: normalizeNullableInt(attack.destructionPercent),
          stars: normalizeNullableInt(attack.stars),
          districtFinalAttackCount: normalizeNullableInt(district.attackCount),
          districtFinalDestructionPercent: normalizeNullableInt(district.destructionPercent),
          districtFinalStars: normalizeNullableInt(district.stars),
          observedAt,
          evidenceFinal: final,
        };
        const existing = existingByKey.get([defenderTag, districtName, attackOrder, attackerTag].join("|"));
        // Older replays never overwrite newer evidence, and partial data never overwrites final rows.
        if (existing && (existing.observedAt.getTime() > observedAt.getTime() || (existing.evidenceFinal && !final))) {
          skippedCount += 1;
          continue;
        }
        operations.push(
          prisma.raidDistrictHitHistory.upsert({
            where: {
              guildId_sourceClanTag_raidSeasonStartTime_defenderTag_districtName_attackOrder_attackerTag: {
                guildId,
                sourceClanTag,
                raidSeasonStartTime: input.raidSeasonStartTime,
                defenderTag,
                districtName,
                attackOrder,
                attackerTag,
              },
            },
            create: row,
            update: row,
          }),
        );
        upsertedCount += 1;
      }
    }
  }

  if (operations.length > 0) {
    await Promise.all(operations);
  }
  if (final && upsertedCount > 0) {
    // The ended-season payload is the complete attack log, so earlier partial rows (including ones
    // under a shifted attack order) are superseded.
    await prisma.raidDistrictHitHistory.deleteMany({
      where: {
        guildId,
        sourceClanTag: { in: sourceTagForms },
        raidSeasonStartTime: input.raidSeasonStartTime,
        evidenceFinal: false,
      },
    });
  }

  return { upsertedCount, skippedCount };
}
