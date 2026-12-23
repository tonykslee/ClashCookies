import type { ClanCapitalRaidSeason } from "./CoCService";
import type { RaidDashboardAttackSection } from "./RaidDashboardService";

export function isRaidSeasonFinalized(season: ClanCapitalRaidSeason | null | undefined): boolean {
  const state = String(season?.state ?? "").trim().toLowerCase();
  return state === "ended" || state === "finished" || state === "complete" || state === "completed";
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

/**
 * Purpose: which parts of a season payload may be stored as final evidence. An ended payload that is
 * missing members or attacks stays partial, so gaps are never later read as "did nothing".
 */
export function resolveRaidEvidenceFinality(
  season: ClanCapitalRaidSeason | null | undefined,
  attackSections: RaidDashboardAttackSection[],
): { members: boolean; hits: boolean } {
  if (!season || !isRaidSeasonFinalized(season)) return { members: false, hits: false };
  const total = isCount(season.totalAttacks) ? season.totalAttacks : null;

  const members = Array.isArray(season.members) ? season.members : [];
  const membersFinal =
    members.length > 0 &&
    members.every(
      (member) => Boolean(member?.tag) && isCount(member?.attacks) && isCount(member?.capitalResourcesLooted),
    ) &&
    (total === null || members.reduce((sum, member) => sum + (member.attacks as number), 0) === total);

  const districts = attackSections.flatMap((section) => section.districts);
  const hitsFinal =
    Array.isArray(season.attackLog) &&
    season.attackLog.length === attackSections.length &&
    attackSections.every((section) => Boolean(section.defenderTag)) &&
    districts.every(
      (district) =>
        district.attackCount !== null &&
        district.attacks.length === district.attackCount &&
        district.attacks.every(
          (attack) => Boolean(attack.attackerTag) && attack.stars !== null && attack.destructionPercent !== null,
        ),
    ) &&
    (total === null || districts.reduce((sum, district) => sum + district.attacks.length, 0) === total);

  return { members: membersFinal, hits: hitsFinal };
}
