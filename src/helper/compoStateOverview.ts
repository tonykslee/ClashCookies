import { COMPO_MAX_MEMBER_COUNT } from "./compoActualStateView";

/**
 * Factual overviews for `/compo state`. They report evidence the state services already resolved
 * and add no score, ranking model or target comparison. Every tracked clan is accounted for; a
 * figure the evidence does not establish is shown as "?" and never as zero.
 */

function formatMillions(weight: number): string {
  return `${(weight / 1_000_000).toFixed(2)}M`;
}

function formatRelative(value: Date | null | undefined): string | null {
  return value ? `<t:${Math.floor(value.getTime() / 1000)}:R>` : null;
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

function describeTimes(label: string, times: readonly Date[]): string {
  if (times.length === 0) return `${label} time unknown`;
  const newest = new Date(Math.max(...times.map((time) => time.getTime())));
  const oldest = new Date(Math.min(...times.map((time) => time.getTime())));
  return `${label} ${formatRelative(newest)} (oldest ${formatRelative(oldest)})`;
}

/* ───────────────────────────── ACTUAL ───────────────────────────── */

export type CompoActualOverviewClan = {
  name: string;
  /** Roster count; present only when the roster evidence is proven complete. */
  provenMemberCount: number | null;
  /** Why the roster is not proven (coverage label), when it is not. */
  coverageNote: string | null;
  /** Rows currently persisted for the clan, whether or not the roster is proven. */
  persistedRowCount: number;
  /** Sum of resolved, classified weights over the persisted rows. */
  knownWeight: number;
  /** Rows with no weight from any source. */
  unresolvedWeights: number;
  /** Rows resolved only from a lower-confidence fallback (war roster or PlayerCurrent). */
  fallbackWeights: number;
  /** Rows whose weight exists but fits no bucket and is excluded from the known weight. */
  unclassifiedWeights: number;
  /** When the roster membership was observed (not the age of any individual weight). */
  rosterObservedAt: Date | null;
};

function openSlots(clan: CompoActualOverviewClan): number | null {
  return clan.provenMemberCount === null ? null : Math.max(0, COMPO_MAX_MEMBER_COUNT - clan.provenMemberCount);
}

function compareActualClans(left: CompoActualOverviewClan, right: CompoActualOverviewClan): number {
  const leftSlots = openSlots(left);
  const rightSlots = openSlots(right);
  if ((leftSlots === null) !== (rightSlots === null)) return leftSlots === null ? 1 : -1;
  if (leftSlots !== null && rightSlots !== null && leftSlots !== rightSlots) return rightSlots - leftSlots;
  if (left.unresolvedWeights !== right.unresolvedWeights) return right.unresolvedWeights - left.unresolvedWeights;
  return left.name.localeCompare(right.name);
}

function formatActualClanLine(clan: CompoActualOverviewClan): string {
  const slots = openSlots(clan);
  if (slots === null) {
    // Unproven roster: rows may be stale or partial, so only what is persisted is described.
    return [
      `• **${clan.name}** ?/${COMPO_MAX_MEMBER_COUNT} (roster ${clan.coverageNote || "evidence unavailable"}; ${plural(clan.persistedRowCount, "persisted row")})`,
      `partial known weight ${formatMillions(clan.knownWeight)}`,
      "weight gaps ?",
      formatRelative(clan.rosterObservedAt) ? `roster observed ${formatRelative(clan.rosterObservedAt)}` : "roster observation time unknown",
    ].join(" · ");
  }
  const gaps = [
    ...(clan.unresolvedWeights > 0 ? [plural(clan.unresolvedWeights, "unresolved weight")] : []),
    ...(clan.fallbackWeights > 0 ? [`${plural(clan.fallbackWeights, "fallback weight")} (lower confidence)`] : []),
    ...(clan.unclassifiedWeights > 0 ? [`${clan.unclassifiedWeights} unclassified`] : []),
  ];
  const incomplete = clan.unresolvedWeights > 0 || clan.unclassifiedWeights > 0;
  return [
    `• **${clan.name}** ${clan.provenMemberCount}/${COMPO_MAX_MEMBER_COUNT}${slots > 0 ? ` (${slots} open)` : ""}`,
    `${formatMillions(clan.knownWeight)} known${incomplete ? " (incomplete)" : ""}`,
    ...gaps,
    formatRelative(clan.rosterObservedAt) ? `roster observed ${formatRelative(clan.rosterObservedAt)}` : "roster observation time unknown",
  ].join(" · ");
}

/** Purpose: factual ACTUAL overview; roster, weight and freshness claims follow the evidence each row proves. */
export function buildActualStateOverviewLines(clans: readonly CompoActualOverviewClan[]): string[] {
  if (clans.length === 0) return [];
  const proven = clans.filter((clan) => clan.provenMemberCount !== null);
  const unproven = clans.filter((clan) => clan.provenMemberCount === null);
  const roster =
    proven.length === 0
      ? "members ? · open slots ? (no clan has proven roster evidence)"
      : `${plural(proven.reduce((sum, clan) => sum + (clan.provenMemberCount ?? 0), 0), "member")} · ${plural(
          proven.reduce((sum, clan) => sum + (openSlots(clan) ?? 0), 0),
          "open slot",
        )} in ${plural(proven.filter((clan) => (openSlots(clan) ?? 0) > 0).length, "clan")}${
          unproven.length > 0 ? ` (proven rosters only: ${proven.length} of ${clans.length} clans)` : ""
        }`;
  const weights =
    proven.length === 0
      ? "weights ? · unresolved weights ?"
      : `${formatMillions(proven.reduce((sum, clan) => sum + clan.knownWeight, 0))} known weight · ${plural(
          proven.reduce((sum, clan) => sum + clan.unresolvedWeights, 0),
          "unresolved weight",
        )}${(() => {
          const fallback = proven.reduce((sum, clan) => sum + clan.fallbackWeights, 0);
          return fallback > 0 ? ` · ${plural(fallback, "fallback weight")}` : "";
        })()}${(() => {
          const unclassified = proven.reduce((sum, clan) => sum + clan.unclassifiedWeights, 0);
          return unclassified > 0 ? ` · ${unclassified} unclassified` : "";
        })()}`;
  const lines = [
    `**Overview** · ${plural(clans.length, "tracked clan")} · ${roster} · ${weights} · ${describeTimes("roster observed", clans.flatMap((clan) => (clan.rosterObservedAt ? [clan.rosterObservedAt] : [])))}`,
  ];
  if (unproven.length > 0) {
    lines.push(
      `⚠ ${plural(unproven.length, "clan")} without proven roster evidence ${unproven.length === 1 ? "is" : "are"} excluded from member, vacancy and weight totals (persisted rows only): ${unproven.map((clan) => clan.name).join(", ")}`,
    );
  }
  lines.push("Weights come from member, catalog, deferred, then fallback sources; their individual age is not tracked, only when the roster was observed.");
  lines.push(...[...clans].sort(compareActualClans).map(formatActualClanLine));
  return lines;
}

/* ────────────────────────────── WAR ─────────────────────────────── */

export type CompoWarOverviewClan = {
  name: string;
  /** False when no war roster snapshot exists for the tracked clan. */
  hasSnapshot: boolean;
  /** Players in the war roster snapshot (a war size, not a clan roster). */
  warRosterPlayers: number | null;
  persistedMemberRows: number;
  /** Members using their own reported weight. */
  rawWeights: number;
  /** Members whose weight was filled from a lower block (an estimate). */
  estimatedWeights: number;
  /** Members with no usable weight. */
  unresolvedWeights: number;
  totalEffectiveWeight: number | null;
  snapshotAt: Date | null;
  /** Why the clan is absent from the detailed table (reference or snapshot eligibility), if it is. */
  tableExclusion: string | null;
};

function formatWarClanLine(clan: CompoWarOverviewClan): string {
  if (!clan.hasSnapshot) {
    return `• **${clan.name}** no war roster snapshot · not in the table · weights and roster unknown`;
  }
  const detail = [
    `war roster ${plural(clan.warRosterPlayers ?? 0, "player")}${clan.persistedMemberRows !== clan.warRosterPlayers ? ` (${clan.persistedMemberRows} rows persisted)` : ""}`,
    clan.totalEffectiveWeight === null
      ? "effective weight ?"
      : `${formatMillions(clan.totalEffectiveWeight)} effective${clan.unresolvedWeights > 0 ? " (incomplete)" : ""}`,
    ...(clan.estimatedWeights > 0 ? [`${clan.estimatedWeights} estimated (filled from lower block)`] : []),
    ...(clan.unresolvedWeights > 0 ? [plural(clan.unresolvedWeights, "unresolved weight")] : []),
    formatRelative(clan.snapshotAt) ? `snapshot ${formatRelative(clan.snapshotAt)}` : "snapshot time unknown",
    ...(clan.tableExclusion ? [`not in table: ${clan.tableExclusion}`] : []),
  ];
  return `• **${clan.name}** ${detail.join(" · ")}`;
}

function compareWarClans(left: CompoWarOverviewClan, right: CompoWarOverviewClan): number {
  const rank = (clan: CompoWarOverviewClan) => (!clan.hasSnapshot ? 0 : clan.tableExclusion ? 1 : 2);
  if (rank(left) !== rank(right)) return rank(left) - rank(right);
  return left.name.localeCompare(right.name);
}

/** Purpose: factual WAR overview; war roster positions are never presented as physical clan vacancies. */
export function buildWarStateOverviewLines(clans: readonly CompoWarOverviewClan[]): string[] {
  if (clans.length === 0) return [];
  const withSnapshot = clans.filter((clan) => clan.hasSnapshot);
  const inTable = withSnapshot.filter((clan) => !clan.tableExclusion);
  const lines = [
    `**Overview (WAR roster snapshots)** · ${withSnapshot.length} of ${plural(clans.length, "tracked clan")} ${clans.length === 1 ? "has" : "have"} a snapshot · ${inTable.length} shown in the table · ${describeTimes("snapshots", withSnapshot.flatMap((clan) => (clan.snapshotAt ? [clan.snapshotAt] : [])))}`,
    "War roster players are war positions, not physical clan members or open slots.",
  ];
  const missing = clans.filter((clan) => !clan.hasSnapshot);
  if (missing.length > 0) {
    lines.push(
      `⚠ ${plural(missing.length, "clan")} without a war roster snapshot: ${missing.map((clan) => clan.name).join(", ")}`,
    );
  }
  lines.push(...[...clans].sort(compareWarClans).map(formatWarClanLine));
  return lines;
}
