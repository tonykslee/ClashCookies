import { prisma } from "../prisma";
import { isRaidClanAuthorized } from "./RaidClanAuthorization";
import { normalizeRaidTrackedClanTag } from "./RaidTrackedClanService";
import type { RaidDashboardAttackSection } from "./RaidDashboardService";

export type PersistRaidDistrictHitHistoryInput = {
  guildId: string | null | undefined;
  sourceClanTag: string;
  raidSeasonStartTime: Date | null;
  attackSections: RaidDashboardAttackSection[];
  observedAt?: Date;
  /** Opt in only for a genuinely acquired snapshot captured within the active weekend. */
  recordFirstSeen?: boolean;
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
  if (
    !guildId ||
    !sourceClanTag ||
    !isRaidClanAuthorized(guildId, sourceClanTag) ||
    !(input.raidSeasonStartTime instanceof Date)
  ) {
    return { upsertedCount: 0, skippedCount: 0 };
  }

  const start = input.raidSeasonStartTime;
  const scope = JSON.stringify(["raid-hit-evidence", guildId, sourceClanTag, start.getTime()]);
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${scope}, 0))`;
    const observedAt = input.observedAt ?? new Date();
    const final = input.final === true;
    const sourceTagForms = [sourceClanTag, `#${sourceClanTag}`];
    const existingRows = await tx.raidDistrictHitHistory.findMany({
      where: {
        guildId,
        sourceClanTag: { in: sourceTagForms },
        raidSeasonStartTime: start,
      },
      select: {
        id: true,
        destructionPercent: true,
        stars: true,
        firstSeenAt: true,
        defenderTag: true,
        districtName: true,
        attackOrder: true,
        attackerTag: true,
        evidenceFinal: true,
        observedAt: true,
      },
    });
    // A finalized clan-season is never extended or overwritten by partial data.
    if (existingRows.some((row) => row.evidenceFinal && (!final || row.observedAt > observedAt))) {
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
    const candidates = new Map<string, number>();
    const existingFingerprints = new Map<string, number>();
    const fingerprint = (defender: string, district: string, attacker: string, pct: number | null, stars: number | null) =>
      JSON.stringify([defender, district, attacker, pct, stars]);
    for (const section of input.attackSections) {
      for (const district of section.districts) {
        for (const attack of district.attacks ?? []) {
          const key = fingerprint(
            normalizeRaidTrackedClanTag(section.defenderTag ?? "") ?? "",
            normalizeText(district.name) ?? "",
            normalizeRaidTrackedClanTag(attack.attackerTag ?? "") ?? "",
            normalizeNullableInt(attack.destructionPercent),
            normalizeNullableInt(attack.stars),
          );
          candidates.set(key, (candidates.get(key) ?? 0) + 1);
        }
      }
    }
    for (const old of existingRows) {
      const key = fingerprint(old.defenderTag.replace(/^#/, ""), old.districtName, old.attackerTag.replace(/^#/, ""), old.destructionPercent, old.stars);
      existingFingerprints.set(key, (existingFingerprints.get(key) ?? 0) + 1);
    }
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
            raidSeasonStartTime: start,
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
          const signature = fingerprint(defenderTag, districtName, attackerTag, row.destructionPercent, row.stars);
          const unambiguous = row.destructionPercent !== null && row.stars !== null && candidates.get(signature) === 1;
          const sameHit = unambiguous && existing && existingFingerprints.get(signature) === 1 &&
            existing.destructionPercent === row.destructionPercent && existing.stars === row.stars;
          const priorFirstSeen = sameHit ? existing.firstSeenAt : null;
          const capturedFirstSeen = unambiguous && !final && input.recordFirstSeen === true && input.observedAt ? observedAt : null;
          const firstSeenAt = capturedFirstSeen && (!priorFirstSeen || capturedFirstSeen < priorFirstSeen)
            ? capturedFirstSeen
            : priorFirstSeen ?? null;
          // Final snapshots take precedence over any partial snapshot, even a newer partial replay.
          // Older input may improve a proven first-seen time without replacing newer hit metadata.
          if (existing && existing.evidenceFinal === final && existing.observedAt > observedAt) {
            if (sameHit && capturedFirstSeen && firstSeenAt !== priorFirstSeen) {
              operations.push(tx.raidDistrictHitHistory.update({ where: { id: existing.id }, data: { firstSeenAt } }));
            }
            skippedCount += 1;
            continue;
          }
          operations.push(
            tx.raidDistrictHitHistory.upsert({
              where: {
                guildId_sourceClanTag_raidSeasonStartTime_defenderTag_districtName_attackOrder_attackerTag: {
                  guildId,
                  sourceClanTag,
                  raidSeasonStartTime: start,
                  defenderTag,
                  districtName,
                  attackOrder,
                  attackerTag,
                },
              },
              create: { ...row, firstSeenAt },
              update: { ...row, firstSeenAt },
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
      await tx.raidDistrictHitHistory.deleteMany({
        where: {
          guildId,
          sourceClanTag: { in: sourceTagForms },
          raidSeasonStartTime: start,
          evidenceFinal: false,
        },
      });
    }

    return { upsertedCount, skippedCount };
  }, { isolationLevel: "ReadCommitted", timeout: 15_000 });
}
