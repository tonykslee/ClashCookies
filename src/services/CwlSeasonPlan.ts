/**
 * Pure planning rules for the monthly CWL season panel: months, war leagues, presets, the planned rosters and
 * the account pool. No database, Discord or Clash API access.
 */

export const SEASON_LEAGUE_KEYS = ["CH1", "CH2", "CH3", "M1", "M2", "M3"] as const;
export type SeasonLeagueKey = (typeof SEASON_LEAGUE_KEYS)[number];

export const SEASON_CLAN_TYPES = ["NORMAL", "LAZY"] as const;
export type SeasonClanType = (typeof SEASON_CLAN_TYPES)[number];

export const SEED_TARGETS = ["CH1", "CH2", "CH3"] as const;
export type SeedTarget = (typeof SEED_TARGETS)[number];

/** CARRY keeps the clan with a roster, SKIP keeps it in the registry without one, RETIRE leaves it out. */
export type SeasonDecision = "CARRY" | "RETIRE" | "SKIP";

/** A readable war league: one with presets, one below Master III, or none yet. UNKNOWN was not readable. */
export type SeasonLeague = SeasonLeagueKey | "BELOW" | "UNRANKED" | "UNKNOWN";

export type RosterPreset = {
  maxMembers: number | null;
  maxAccountsPerUser: number | null;
  minTownhall: number | null;
  maxTownhall: number | null;
  /** Per-player signup limits. Seed qualification thresholds are separate and never limit signups. */
  minimumWeight: number | null;
  maximumWeight: number | null;
  requiredSignupRoleId: string | null;
  noRoleSignupLimit: number;
  rosterRoleId: string | null;
  allowMultiSignup: boolean;
  sortBy: string | null;
  displayColumns: string[] | null;
  timezone: string;
  visitorSignupLeadMinutes: number | null;
};

export type SeasonPresets = Record<string, RosterPreset>;

export type SeedThreshold = { weight: number; status: "required" | "provisional" | "experimental" };

export type SeasonSettings = {
  timezone: string;
  publishDay: number;
  closeDay: number;
  closeTime: string;
  accountsPerSeed: number;
  seedThresholds: Record<SeedTarget, SeedThreshold>;
};

export const DEFAULT_SEASON_SETTINGS: SeasonSettings = {
  timezone: "UTC",
  publishDay: 23,
  closeDay: 1,
  closeTime: "08:00",
  accountsPerSeed: 15,
  seedThresholds: {
    CH1: { weight: 188_000, status: "experimental" },
    CH2: { weight: 185_000, status: "required" },
    CH3: { weight: 182_000, status: "provisional" },
  },
};

export const DEFAULT_SEED_TARGET: SeedTarget = "CH2";
export const EXPECTED_NEW_SEEDS: Record<SeasonClanType, number> = { NORMAL: 1, LAZY: 4 };

export const LEAGUE_KEY_LABELS: Record<SeasonLeagueKey, string> = {
  CH1: "Champions 1",
  CH2: "Champions 2",
  CH3: "Champions 3",
  M1: "Masters 1",
  M2: "Masters 2",
  M3: "Masters 3",
};

export type SeasonClan = {
  tag: string;
  name: string | null;
  leagueName: string | null;
  clanType: SeasonClanType;
  isNewSeed: boolean;
  seedTarget: SeedTarget | null;
  /** The organiser's explicit choice; null follows the proposal. */
  decision: SeasonDecision | null;
  overrides: Partial<RosterPreset> | null;
};

export type PlannedRoster = {
  clanTag: string;
  clanName: string | null;
  title: string;
  league: SeasonLeagueKey;
  clanType: SeasonClanType;
  isNewSeed: boolean;
  settings: RosterPreset;
  closesAt: Date;
};

export type SeedPoolLine = {
  target: SeedTarget;
  threshold: SeedThreshold;
  seeds: number;
  needed: number;
  /** Linked accounts on file at or above the threshold. */
  onFile: number;
  /** Accounts left for this target once higher targets took theirs; each account counts once. */
  available: number;
};

/** Purpose: the calendar month after a `YYYY-MM` season. */
export function nextSeason(season: string): string {
  const [year, month] = season.split("-").map(Number);
  return new Date(Date.UTC(year, month, 1)).toISOString().slice(0, 7);
}

/** Purpose: the UTC month of one instant as a `YYYY-MM` season. */
export function seasonOf(now: Date): string {
  return now.toISOString().slice(0, 7);
}

/** Purpose: when signups close for one season's CWL, from the configured UTC day and time of that month. */
export function seasonCloseAt(season: string, settings: Pick<SeasonSettings, "closeDay" | "closeTime">): Date {
  const [year, month] = season.split("-").map(Number);
  const [hour, minute] = settings.closeTime.split(":").map(Number);
  return new Date(Date.UTC(year, month - 1, settings.closeDay, hour, minute));
}

/** Purpose: the current month while its signups are still open, otherwise the next month. */
export function defaultTargetSeason(now: Date, settings: Pick<SeasonSettings, "closeDay" | "closeTime">): string {
  const current = seasonOf(now);
  return now.getTime() < seasonCloseAt(current, settings).getTime() ? current : nextSeason(current);
}

const ROMAN_DIVISIONS: Record<string, string> = { i: "1", ii: "2", iii: "3", "1": "1", "2": "2", "3": "3" };

/** Purpose: classify a live Clash war league name without guessing at anything unrecognised. */
export function classifyWarLeague(leagueName: string | null | undefined): SeasonLeague {
  const name = String(leagueName ?? "").replace(/\s+/g, " ").trim().toLowerCase();
  if (name === "unranked") return "UNRANKED";
  const match = name.match(/^(champion|master|crystal|gold|silver|bronze) league (i{1,3}|[123])$/);
  if (!match) return "UNKNOWN";
  const division = ROMAN_DIVISIONS[match[2]];
  if (match[1] === "champion") return `CH${division}` as SeasonLeagueKey;
  if (match[1] === "master") return `M${division}` as SeasonLeagueKey;
  return "BELOW";
}

/** Purpose: the league a saved roster was planned for, from the title convention `Masters 1 [A] | ...`. */
export function leagueKeyFromRosterTitle(title: string): SeasonLeagueKey | null {
  const match = String(title ?? "")
    .split("|", 1)[0]
    .replace(/\s+/g, " ")
    .trim()
    .match(/^(champion|master)s?(?: league)? (i{1,3}|[123])(?: ?\[[a-z]\])?$/i);
  if (!match) return null;
  const prefix = match[1].toLowerCase() === "champion" ? "CH" : "M";
  return `${prefix}${ROMAN_DIVISIONS[match[2].toLowerCase()]}` as SeasonLeagueKey;
}

/** Purpose: the preset slot for one league and clan type. */
export function presetKey(league: SeasonLeagueKey, clanType: SeasonClanType): string {
  return `${league}:${clanType}`;
}

export const BLANK_PRESET: RosterPreset = {
  maxMembers: null,
  maxAccountsPerUser: null,
  minTownhall: null,
  maxTownhall: null,
  minimumWeight: null,
  maximumWeight: null,
  requiredSignupRoleId: null,
  noRoleSignupLimit: 0,
  rosterRoleId: null,
  allowMultiSignup: true,
  sortBy: null,
  displayColumns: null,
  timezone: "UTC",
  visitorSignupLeadMinutes: null,
};

/** Purpose: the proposed decision: retire a readable league below Master III, otherwise carry. */
export function proposedDecision(clan: Pick<SeasonClan, "leagueName" | "isNewSeed">): SeasonDecision {
  return !clan.isNewSeed && classifyWarLeague(clan.leagueName) === "BELOW" ? "RETIRE" : "CARRY";
}

/** Purpose: the league whose preset and title one clan's roster uses, or null when it must not be guessed. */
export function plannedLeague(clan: SeasonClan): SeasonLeagueKey | null {
  if (clan.isNewSeed) return clan.seedTarget ?? DEFAULT_SEED_TARGET;
  const league = classifyWarLeague(clan.leagueName);
  if (league === "BELOW") return "M3";
  return league === "UNRANKED" || league === "UNKNOWN" ? null : league;
}

/** Roster ordering reads brackets A to E only; later rosters in a league go unlettered. */
const BRACKET_LETTERS = "ABCDE";

/** Purpose: build the deterministic roster plan, ordered by league, then normal before lazy, then name. */
export function planRosters(input: {
  season: string;
  settings: SeasonSettings;
  presets: SeasonPresets;
  clans: SeasonClan[];
}): PlannedRoster[] {
  const planned = input.clans.flatMap((clan) => {
    const decision = clan.decision ?? proposedDecision(clan);
    const league = plannedLeague(clan);
    return decision === "CARRY" && league ? [{ clan, league }] : [];
  });
  planned.sort(
    (a, b) =>
      SEASON_LEAGUE_KEYS.indexOf(a.league) - SEASON_LEAGUE_KEYS.indexOf(b.league) ||
      SEASON_CLAN_TYPES.indexOf(a.clan.clanType) - SEASON_CLAN_TYPES.indexOf(b.clan.clanType) ||
      (a.clan.name ?? a.clan.tag).localeCompare(b.clan.name ?? b.clan.tag) ||
      a.clan.tag.localeCompare(b.clan.tag),
  );
  const leagueSizes = new Map<SeasonLeagueKey, number>();
  for (const { league } of planned) leagueSizes.set(league, (leagueSizes.get(league) ?? 0) + 1);
  const used = new Map<SeasonLeagueKey, number>();
  const closesAt = seasonCloseAt(input.season, input.settings);
  return planned.map(({ clan, league }) => {
    const index = used.get(league) ?? 0;
    used.set(league, index + 1);
    const letter = (leagueSizes.get(league) ?? 0) > 1 ? BRACKET_LETTERS[index] : undefined;
    const bracket = letter ? ` [${letter}]` : "";
    return {
      clanTag: clan.tag,
      clanName: clan.name,
      title: `${LEAGUE_KEY_LABELS[league]}${bracket} | ${clan.name ?? clan.tag} | ${input.season}`,
      league,
      clanType: clan.clanType,
      isNewSeed: clan.isNewSeed,
      settings: {
        ...BLANK_PRESET,
        ...input.presets[presetKey(league, clan.clanType)],
        // A preset's signup limits describe established rosters; a new seed starts without them.
        ...(clan.isNewSeed ? { minimumWeight: null, maximumWeight: null } : {}),
        ...(clan.overrides ?? {}),
      },
      closesAt,
    };
  });
}

/**
 * Purpose: compare accounts on file with what the planned seeds need. Higher thresholds take their accounts
 * first; an account that meets a higher threshold meets every lower one, so no account is counted twice.
 */
export function evaluateSeedPool(input: {
  settings: SeasonSettings;
  seedTargets: SeedTarget[];
  /** One known weight per distinct account; unknown weights must be left out. */
  weights: number[];
}): SeedPoolLine[] {
  let taken = 0;
  return SEED_TARGETS.map((target) => ({
    target,
    threshold: input.settings.seedThresholds[target],
    seeds: input.seedTargets.filter((entry) => entry === target).length,
  }))
    .filter((line) => line.seeds > 0)
    .sort((a, b) => b.threshold.weight - a.threshold.weight)
    .map((line) => {
      const needed = line.seeds * input.settings.accountsPerSeed;
      const onFile = input.weights.filter((weight) => weight >= line.threshold.weight).length;
      const available = Math.max(0, onFile - taken);
      taken += Math.min(needed, available);
      return { ...line, needed, onFile, available };
    });
}
