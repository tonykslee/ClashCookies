import { normalizePlayerTag } from "../services/PlayerLinkService";

export type TopWarWeightSummary = {
  target: number;
  memberCount: number;
  knownCount: number;
  selectedCount: number;
  average: number | null;
  partial: boolean;
};

export type CwlSpinWeightSummary =
  | { available: false; reason: "registration_unavailable" | "war_size_unavailable" }
  | { available: true; summary: TopWarWeightSummary };

/** Purpose: average the highest known recorded weights without treating missing values as zero. */
export function summarizeTopWarWeights(
  members: Array<{ playerTag: string; weight: number | null }>,
  target: number,
): TopWarWeightSummary {
  const normalizedTarget = Number.isInteger(target) && target > 0 ? target : 0;
  const byTag = new Map<string, number | null>();
  for (const member of members) {
    const tag = normalizePlayerTag(member.playerTag);
    if (!tag || byTag.has(tag)) continue;
    const value = member.weight;
    byTag.set(tag, typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null);
  }
  const known = [...byTag.entries()]
    .filter((entry): entry is [string, number] => entry[1] !== null)
    .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]));
  const selected = known.slice(0, normalizedTarget);
  const average = selected.length > 0
    ? selected.reduce((sum, [, weight]) => sum + weight, 0) / selected.length
    : null;
  return {
    target: normalizedTarget,
    memberCount: byTag.size,
    knownCount: known.length,
    selectedCount: selected.length,
    average,
    partial: known.length !== byTag.size,
  };
}

/** Purpose: restrict CWL weight averages to the observed league-group cohort members who actually played. */
export function summarizeTopCwlSpinWeights(input: {
  registrationAvailable: boolean;
  warSize: number | null;
  members: Array<{ playerTag: string; weight: number | null; daysParticipated: number }>;
}): CwlSpinWeightSummary {
  if (!input.registrationAvailable) return { available: false, reason: "registration_unavailable" };
  if (!Number.isInteger(input.warSize) || (input.warSize ?? 0) <= 0) {
    return { available: false, reason: "war_size_unavailable" };
  }
  return {
    available: true,
    summary: summarizeTopWarWeights(
      input.members
        .filter((member) => Number.isInteger(member.daysParticipated) && member.daysParticipated > 0)
        .map(({ playerTag, weight }) => ({ playerTag, weight })),
      input.warSize!,
    ),
  };
}

/** Purpose: render a compact, honest weight summary with unknown coverage shown explicitly. */
export function formatTopWarWeightSummary(summary: TopWarWeightSummary): string {
  const target = summary.target > 0 ? summary.target : "?";
  if (summary.average === null) {
    return `Top ${target} avg weight unavailable (${summary.knownCount}/${summary.memberCount} known)`;
  }
  const averageK = (Math.round(summary.average / 100) / 10).toFixed(1);
  if (summary.partial) {
    const caveat = summary.memberCount > summary.target ? "unknowns may change ranking" : "some weights unknown";
    return `Top ${target} known avg weight: ${averageK}k (${summary.knownCount}/${summary.memberCount} weighted; ${caveat})`;
  }
  return `Top ${target} avg weight: ${averageK}k (${summary.selectedCount}/${summary.memberCount} members)`;
}
