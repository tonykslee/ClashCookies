import {
  DEFAULT_ANALYSIS_OPTIONS,
  buildEpisodes,
  classifyOpponent,
  pairEpisodes,
  type AnalysisOptions,
  type ExactWarRecord,
  type OpponentClass,
  type PairingCertainty,
  type SightingRecord,
} from "./FwaMatchupEvidenceAnalysis";
import { normalizeFwaTag } from "./normalize";

const DAY_MS = 86_400_000;

export type CoverageReportInput = {
  generatedAt: Date;
  windowDays: number;
  sightings: readonly SightingRecord[];
  wars: readonly ExactWarRecord[];
  /** Active or inactive registry entries now, by normalized tag. */
  registryNow: ReadonlyMap<string, { active: boolean; firstSeenAt: Date }>;
  /** Number of clans currently in the FWA catalog, the sweep population. */
  catalogClanCount: number;
  options?: AnalysisOptions;
};

export type Distribution = { n: number; p50: number | null; p90: number | null; max: number | null };

export type CoverageReport = {
  generatedAt: string;
  windowDays: number;
  windowStart: string;
  sightings: number;
  clansWithSightings: number;
  catalogClanCount: number;
  catalogCoverageShare: number | null;
  opponents: number;
  openRuns: number;
  sealedBy: Record<string, number>;
  rowsPerDay: Record<string, number>;
  fetchesPerRun: Distribution;
  /** Largest gap between captured fetches inside each run, in hours. */
  runMaxGapHours: Distribution;
  /**
   * Interval between a row's first sighting and the clan's previous successful fetch, in hours. This is an observation interval,
   * not proof of when the matchup began: a clan's first capture, or one after a restart or disabled period, may already have
   * been in that matchup at the previous fetch.
   */
  observationIntervalHours: Distribution;
  /** Episodes that began at a capture boundary (the clan's first captured run), whose true start may predate capture. */
  episodesAtCaptureBoundary: number;
  firstSightingsWithoutPreviousFetch: number;
  episodes: number;
  episodesWithRosterChanges: number;
  rosterChangeSightingsAbsorbed: number;
  /** In-window sightings that continue an episode which began before the window; not counted as new wars. */
  sightingsContinuingEarlierEpisodes: number;
  /** Episodes that follow an earlier episode against the same opponent that could not be proven a different war. */
  episodesPossiblyDuplicated: number;
  interruptedEpisodes: number;
  longRunEpisodes: number;
  pairing: Record<PairingCertainty, number>;
  opponentClasses: Record<OpponentClass, number>;
  /** Of unclassified or blacklist-at-capture opponents, how many were not in the FWA catalog. */
  nonCatalogOpponentEpisodes: number;
  /** Age of the clan's own catalog weight submission at first sighting, in days. This is submission age, not proof of account weight age. */
  clanWeightAgeDays: Distribution;
  clanWeightAgeUnknown: number;
  clanWeightOlderThan30Days: number;
  notes: string[];
};

function distribution(values: readonly number[]): Distribution {
  if (values.length === 0) return { n: 0, p50: null, p90: null, max: null };
  const sorted = [...values].sort((a, b) => a - b);
  const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
  return { n: sorted.length, p50: at(0.5), p90: at(0.9), max: sorted[sorted.length - 1] };
}

const round1 = (value: number) => Math.round(value * 10) / 10;

/** Purpose: summarize capture coverage and evidence quality without exposing tags or any player data. */
export function buildCoverageReport(input: CoverageReportInput): CoverageReport {
  const options = input.options ?? DEFAULT_ANALYSIS_OPTIONS;
  const windowStart = new Date(input.generatedAt.getTime() - input.windowDays * DAY_MS);
  // Episodes and pairing are derived from every supplied sighting, including lead-in before the window, so a roster change
  // inside the window that continues an earlier war is not mistaken for a new war. Episode scope is explicit: an episode is
  // in the window when its first sighting is. Sighting-level collection figures use rows first seen in the window.
  const allEpisodes = buildEpisodes(input.sightings, options);
  const allPaired = pairEpisodes(allEpisodes, input.wars, options);
  const sightings = input.sightings.filter((row) => row.firstSeenAt >= windowStart);
  const paired = allPaired.filter((entry) => entry.episode.firstSeenAt >= windowStart);
  const episodes = paired.map((entry) => entry.episode);
  const sightingById = new Map(input.sightings.map((row) => [row.id, row]));
  const episodeSightingIds = new Set(episodes.flatMap((episode) => episode.sightingIds));

  const sealedBy: Record<string, number> = {};
  const rowsPerDay: Record<string, number> = {};
  for (const row of sightings) {
    const key = row.sealReason ?? "OPEN";
    sealedBy[key] = (sealedBy[key] ?? 0) + 1;
    const day = row.firstSeenAt.toISOString().slice(0, 10);
    rowsPerDay[day] = (rowsPerDay[day] ?? 0) + 1;
  }

  const pairing: Record<PairingCertainty, number> = {
    EXACT: 0,
    PAIRED_PROVISIONAL: 0,
    ONE_SIDED: 0,
    AMBIGUOUS: 0,
  };
  for (const entry of paired) pairing[entry.certainty] += 1;

  const opponentClasses: Record<OpponentClass, number> = {
    FWA: 0,
    FWA_AND_REGISTERED: 0,
    BLACKLIST_REGISTERED_AT_CAPTURE: 0,
    BLACKLIST_REGISTERED_LATER: 0,
    RECORDED_BL_WAR: 0,
    RECORDED_MISMATCH_WAR: 0,
    UNCLASSIFIED: 0,
  };
  let nonCatalogOpponentEpisodes = 0;
  for (const { episode, exactWar: boundWar } of paired) {
    const first = sightingById.get(episode.firstSightingId);
    if (!first) continue;
    if (!first.opponentInCatalog) nonCatalogOpponentEpisodes += 1;
    const klass = classifyOpponent({
      first,
      registryNow: input.registryNow.get(episode.opponentTag) ?? null,
      // Only a safely bound (EXACT) war may supply a recorded war type; ambiguous or competing bindings never do.
      exactWar: boundWar,
    });
    opponentClasses[klass] += 1;
  }

  const clanWeightAges: number[] = [];
  let ageUnknown = 0;
  for (const episode of episodes) {
    const first = sightingById.get(episode.firstSightingId);
    if (!first) continue;
    if (!first.clanInCatalog || !first.clanCatalogWeightSubmitDate) {
      ageUnknown += 1;
      continue;
    }
    clanWeightAges.push(
      Math.max(0, (first.firstSeenAt.getTime() - first.clanCatalogWeightSubmitDate.getTime()) / DAY_MS),
    );
  }

  const appearance = sightings
    .filter((row) => row.previousFetchAt)
    .map((row) => (row.firstSeenAt.getTime() - row.previousFetchAt!.getTime()) / 3_600_000);
  const clans = new Set(sightings.map((row) => normalizeFwaTag(row.clanTag)));

  return {
    generatedAt: input.generatedAt.toISOString(),
    windowDays: input.windowDays,
    windowStart: windowStart.toISOString(),
    sightings: sightings.length,
    clansWithSightings: clans.size,
    catalogClanCount: input.catalogClanCount,
    catalogCoverageShare: input.catalogClanCount > 0 ? round1((clans.size / input.catalogClanCount) * 100) : null,
    opponents: new Set(sightings.map((row) => normalizeFwaTag(row.opponentTag))).size,
    openRuns: sightings.filter((row) => row.sealedAt === null).length,
    sealedBy,
    rowsPerDay,
    fetchesPerRun: distribution(sightings.map((row) => row.fetchCount)),
    runMaxGapHours: distribution(sightings.map((row) => round1(row.maxGapSeconds / 3600))),
    observationIntervalHours: distribution(appearance.map(round1)),
    episodesAtCaptureBoundary: episodes.filter((episode) => episode.join === "FIRST_FOR_CLAN").length,
    firstSightingsWithoutPreviousFetch: sightings.filter((row) => !row.previousFetchAt).length,
    episodes: episodes.length,
    episodesWithRosterChanges: episodes.filter((episode) => episode.rosterVersions > 1).length,
    rosterChangeSightingsAbsorbed: episodes.reduce((sum, episode) => sum + episode.sightingIds.length - 1, 0),
    sightingsContinuingEarlierEpisodes: sightings.filter((row) => !episodeSightingIds.has(row.id)).length,
    episodesPossiblyDuplicated: episodes.filter((episode) => episode.join === "UNCERTAIN_SAME_OPPONENT").length,
    interruptedEpisodes: episodes.filter((episode) => episode.interrupted).length,
    longRunEpisodes: episodes.filter((episode) => episode.longRun).length,
    pairing,
    opponentClasses,
    nonCatalogOpponentEpisodes,
    clanWeightAgeDays: distribution(clanWeightAges.map(round1)),
    clanWeightAgeUnknown: ageUnknown,
    clanWeightOlderThan30Days: clanWeightAges.filter((age) => age > 30).length,
    notes: [
      "Counts are war episodes, not roster-change sightings; sightings that continue the same war with a roster change are merged only when continuity is proven. An episode is in the window when its first sighting is; roster changes that continue an earlier episode are reported separately.",
      "The observation interval is first seen minus the previous successful fetch. It is not proof of when a matchup began, especially for a clan's first capture or after a restart or disabled period.",
      "A recorded war type is used for classification only when the episode is bound to exactly one war with no competing episode; ambiguous bindings stay unclassified.",
      "episodesPossiblyDuplicated is an upper bound on double counting: same clan and opponent, but a gap or an uncaptured fetch prevents proving a new war.",
      "A rematch against the same opponent with identical rosters and no fetch showing anything else between is not detectable.",
      "Times are sync-clock fetch times, not war start or search eligibility. Weights are as displayed when seen, not proven war-time weights.",
      `Thresholds: interrupted > ${options.maxGapHours} h between fetches, long run > ${options.longRunHours} h, pairing window ${options.pairWithinHours} h.`,
    ],
  };
}

/** Purpose: render the report as aggregate-only text for an operator. */
export function formatCoverageReport(report: CoverageReport): string {
  const dist = (label: string, d: Distribution, unit: string) =>
    `${label}: n=${d.n} p50=${d.p50 ?? "-"}${unit} p90=${d.p90 ?? "-"}${unit} max=${d.max ?? "-"}${unit}`;
  const lines = [
    `FWA matchup evidence coverage (read-only), generated ${report.generatedAt}`,
    `Window: last ${report.windowDays} days from ${report.windowStart}`,
    "",
    "== Collection",
    `sightings=${report.sightings} clans=${report.clansWithSightings}/${report.catalogClanCount} (${report.catalogCoverageShare ?? "-"}% of catalog) opponents=${report.opponents} open_runs=${report.openRuns}`,
    `runs ended by: ${Object.entries(report.sealedBy).sort().map(([k, v]) => `${k}=${v}`).join(" ") || "none"}`,
    dist("fetches per run", report.fetchesPerRun, ""),
    dist("largest gap inside a run", report.runMaxGapHours, "h"),
    dist("observation interval (first seen - previous fetch; not matchup start)", report.observationIntervalHours, "h"),
    `first sightings with no previous fetch known: ${report.firstSightingsWithoutPreviousFetch}`,
    `new rows per day: ${Object.entries(report.rowsPerDay).sort().map(([k, v]) => `${k}=${v}`).join(" ") || "none"}`,
    "",
    "== War episodes (deduplicated)",
    `episodes=${report.episodes} with_roster_changes=${report.episodesWithRosterChanges} absorbed_sightings=${report.rosterChangeSightingsAbsorbed} continuing_earlier_episodes=${report.sightingsContinuingEarlierEpisodes} at_capture_boundary=${report.episodesAtCaptureBoundary}`,
    `possibly_duplicated=${report.episodesPossiblyDuplicated} interrupted=${report.interruptedEpisodes} long_run=${report.longRunEpisodes}`,
    "",
    "== Pairing certainty (episodes)",
    Object.entries(report.pairing).map(([k, v]) => `${k}=${v}`).join(" "),
    "",
    "== Opponent class at first sighting (episodes; later registrations labelled separately)",
    Object.entries(report.opponentClasses).map(([k, v]) => `${k}=${v}`).join(" "),
    `non_catalog_opponents=${report.nonCatalogOpponentEpisodes}`,
    "",
    "== Own clan weight freshness at first sighting (catalog submission age)",
    dist("age", report.clanWeightAgeDays, "d"),
    `unknown=${report.clanWeightAgeUnknown} older_than_30d=${report.clanWeightOlderThan30Days}`,
    "",
    "== Notes",
    ...report.notes.map((note) => `- ${note}`),
  ];
  return lines.join("\n");
}
