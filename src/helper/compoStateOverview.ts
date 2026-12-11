import { COMPO_MAX_MEMBER_COUNT } from "./compoActualStateView";

/**
 * Factual alliance overview for `/compo state`. It reads evidence the state services already
 * resolved (roster count, resolved weights, unknown weights, data time) and adds no score,
 * ranking model or target comparison. Rows with unproven roster evidence show "?" and never
 * count toward vacancy or member totals.
 */
export type CompoStateOverviewClan = {
  name: string;
  /** Observed roster size; null when the roster evidence does not establish one. */
  memberCount: number | null;
  /** Total of the resolved weights (a lower bound while unknownWeights > 0). */
  totalWeight: number | null;
  /** Members whose weight is unresolved after every fallback; null when not established. */
  unknownWeights: number | null;
  /** When the evidence behind this row was observed; omit when only an alliance-level time exists. */
  dataAsOf?: Date | null;
  /** Why the roster count is unavailable, when it is. */
  evidenceNote?: string | null;
};

function formatMillions(weight: number): string {
  return `${(weight / 1_000_000).toFixed(2)}M`;
}

function formatDiscordRelative(value: Date | null): string {
  return value ? `<t:${Math.floor(value.getTime() / 1000)}:R>` : "data time unknown";
}

function openSlots(clan: CompoStateOverviewClan): number | null {
  return clan.memberCount === null ? null : Math.max(0, COMPO_MAX_MEMBER_COUNT - clan.memberCount);
}

/** Most vacancies first, then most unknown weights, then name; unproven rosters sort last. */
function compareOverviewClans(left: CompoStateOverviewClan, right: CompoStateOverviewClan): number {
  const leftSlots = openSlots(left);
  const rightSlots = openSlots(right);
  if ((leftSlots === null) !== (rightSlots === null)) return leftSlots === null ? 1 : -1;
  if (leftSlots !== null && rightSlots !== null && leftSlots !== rightSlots) return rightSlots - leftSlots;
  const leftUnknown = left.unknownWeights ?? 0;
  const rightUnknown = right.unknownWeights ?? 0;
  if (leftUnknown !== rightUnknown) return rightUnknown - leftUnknown;
  return left.name.localeCompare(right.name);
}

function formatClanLine(clan: CompoStateOverviewClan): string {
  const slots = openSlots(clan);
  const roster =
    slots === null
      ? `?/${COMPO_MAX_MEMBER_COUNT} (${clan.evidenceNote?.trim() || "roster evidence unavailable"})`
      : `${clan.memberCount}/${COMPO_MAX_MEMBER_COUNT}${slots > 0 ? ` (${slots} open)` : ""}`;
  const unknown = clan.unknownWeights ?? 0;
  const weight =
    clan.totalWeight === null ? "weight ?" : `${formatMillions(clan.totalWeight)}${unknown > 0 ? "+" : ""}`;
  return [
    `• **${clan.name}** ${roster}`,
    weight,
    ...(clan.unknownWeights === null ? ["unknown weights ?"] : unknown > 0 ? [`${unknown} unknown weight${unknown === 1 ? "" : "s"}`] : []),
    ...(clan.dataAsOf === undefined ? [] : [formatDiscordRelative(clan.dataAsOf)]),
  ].join(" · ");
}

/** Purpose: build the compact, factual overview lines that lead the `/compo state` response. */
export function buildCompoStateOverviewLines(
  clans: readonly CompoStateOverviewClan[],
  options: { allianceDataAsOf?: Date | null } = {},
): string[] {
  if (clans.length === 0) return [];
  const proven = clans.filter((clan) => clan.memberCount !== null);
  const unproven = clans.filter((clan) => clan.memberCount === null);
  const members = proven.reduce((sum, clan) => sum + (clan.memberCount ?? 0), 0);
  const vacancies = proven.reduce((sum, clan) => sum + (openSlots(clan) ?? 0), 0);
  const clansWithVacancies = proven.filter((clan) => (openSlots(clan) ?? 0) > 0).length;
  const unknownWeights = clans.reduce((sum, clan) => sum + (clan.unknownWeights ?? 0), 0);
  const weights = clans.flatMap((clan) => (clan.totalWeight === null ? [] : [clan.totalWeight]));
  const times = clans.flatMap((clan) => (clan.dataAsOf ? [clan.dataAsOf.getTime()] : []));
  if (times.length === 0 && options.allianceDataAsOf) times.push(options.allianceDataAsOf.getTime());
  const timeLabel =
    times.length === 0
      ? "data time unknown"
      : `data ${formatDiscordRelative(new Date(Math.max(...times)))} (oldest ${formatDiscordRelative(new Date(Math.min(...times)))})`;
  const lines = [
    `**Overview** · ${clans.length} clan${clans.length === 1 ? "" : "s"} · ${members} members · ${vacancies} open slot${vacancies === 1 ? "" : "s"} in ${clansWithVacancies} clan${clansWithVacancies === 1 ? "" : "s"} · ${weights.length > 0 ? `${formatMillions(weights.reduce((a, b) => a + b, 0))}${unknownWeights > 0 ? "+" : ""} resolved weight` : "weight ?"} · ${unknownWeights} unknown weight${unknownWeights === 1 ? "" : "s"} · ${timeLabel}`,
  ];
  if (unproven.length > 0) {
    lines.push(
      `⚠ ${unproven.length} clan${unproven.length === 1 ? "" : "s"} without proven roster evidence ${unproven.length === 1 ? "is" : "are"} left out of member and vacancy totals: ${unproven.map((clan) => clan.name).join(", ")}`,
    );
  }
  lines.push(...[...clans].sort(compareOverviewClans).map(formatClanLine));
  return lines;
}
