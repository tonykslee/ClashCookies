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
    partial: selected.length < normalizedTarget || known.length !== byTag.size,
  };
}

export const TOP_WAR_WEIGHT_OLD_AFTER_DAYS = 10;

/** Purpose: note unweighted members, and counted top weights that are old or undated; null when none are. */
export function formatTopWarWeightNote(
  members: Array<{ playerTag: string; weight: number | null; recordedAt?: Date | null }>,
  target: number,
  now: Date = new Date(),
): string | null {
  const byTag = new Map<string, (typeof members)[number]>();
  for (const member of members) {
    const tag = normalizePlayerTag(member.playerTag);
    if (tag && !byTag.has(tag)) byTag.set(tag, member);
  }
  const known = [...byTag.values()]
    .filter((member) => typeof member.weight === "number" && Number.isFinite(member.weight) && member.weight >= 0)
    .sort((left, right) => right.weight! - left.weight!);
  // Members tied with the last counted weight are all checked, so the note does not depend on tag order.
  const cutoff = known[Math.min(target, known.length) - 1]?.weight ?? 0;
  const top = known.filter((member) => member.weight! >= cutoff);
  const oldBefore = now.getTime() - TOP_WAR_WEIGHT_OLD_AFTER_DAYS * 24 * 60 * 60 * 1000;
  const old = top.filter((member) => member.recordedAt && member.recordedAt.getTime() < oldBefore).length;
  const undated = top.filter((member) => !member.recordedAt).length;
  const unweighted = byTag.size - known.length;
  const parts = [
    old > 0 ? `${old} top ${old === 1 ? "weight" : "weights"} over ${TOP_WAR_WEIGHT_OLD_AFTER_DAYS} days old` : null,
    undated > 0 ? `${undated} top ${undated === 1 ? "weight" : "weights"} with unknown date` : null,
    unweighted > 0 ? `${unweighted} unweighted ${unweighted === 1 ? "member" : "members"}` : null,
  ].filter((part): part is string => part !== null);
  return parts.length > 0 ? `⚠️ ${parts.join(" · ")}` : null;
}

/** Purpose: average the top weights of the registered league-group cohort, whether or not each member has played. */
export function summarizeTopCwlSpinWeights(input: {
  registeredPlayerTags: string[] | null;
  warSize: number | null;
  members: Array<{ playerTag: string; weight: number | null }>;
}): CwlSpinWeightSummary {
  if (!input.registeredPlayerTags?.length) return { available: false, reason: "registration_unavailable" };
  if (!Number.isInteger(input.warSize) || (input.warSize ?? 0) <= 0) {
    return { available: false, reason: "war_size_unavailable" };
  }
  const registeredTags = input.registeredPlayerTags.map((playerTag) => normalizePlayerTag(playerTag));
  if (registeredTags.some((playerTag) => !playerTag)) return { available: false, reason: "registration_unavailable" };
  const uniqueRegisteredTags = [...new Set(registeredTags as string[])];
  const weightByTag = new Map<string, number | null>();
  for (const member of input.members) {
    const playerTag = normalizePlayerTag(member.playerTag);
    if (!playerTag || weightByTag.has(playerTag)) continue;
    const weight = member.weight;
    weightByTag.set(playerTag, typeof weight === "number" && Number.isFinite(weight) && weight >= 0 ? weight : null);
  }
  return {
    available: true,
    summary: summarizeTopWarWeights(
      uniqueRegisteredTags.map((playerTag) => ({ playerTag, weight: weightByTag.get(playerTag) ?? null })),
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
    const caveats = [
      summary.knownCount < summary.target ? `${summary.knownCount}/${summary.target} target slots weighted` : null,
      summary.knownCount < summary.memberCount
        ? summary.memberCount > summary.target ? "unknowns may change ranking" : "some weights unknown"
        : summary.memberCount < summary.target
          ? `only ${summary.memberCount} ${summary.memberCount === 1 ? "member" : "members"} available`
          : null,
    ].filter((caveat): caveat is string => caveat !== null);
    const coverage = `${summary.knownCount}/${summary.memberCount} members weighted`;
    return `Top ${target} known avg weight: ${averageK}k (${[...caveats, coverage].join("; ")})`;
  }
  return `Top ${target} avg weight: ${averageK}k (${summary.selectedCount}/${summary.memberCount} members)`;
}
