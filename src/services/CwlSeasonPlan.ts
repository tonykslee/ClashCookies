/**
 * Pure planning rules for the monthly CWL season panel: months, war leagues, presets, the planned rosters and
 * the account pool. No database, Discord or Clash API access.
 */
import { toEpochSeconds } from "../helper/zonedDateTime";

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
  /** Add the clan's current members when the roster is created; old signups are never copied. */
  importMembers: boolean;
  sortBy: string | null;
  displayColumns: string[] | null;
  /** Null uses the season's timezone. */
  timezone: string | null;
  /** Null uses the season's visitor opening; 0 means no delayed visitor opening. */
  visitorSignupLeadMinutes: number | null;
};

/** A roster's rules once the season's timezone and visitor opening are filled in. */
export type ResolvedRosterRules = RosterPreset & { timezone: string };

export type SeasonPresets = Record<string, RosterPreset>;

export type SeedThreshold = { weight: number; status: "required" | "provisional" | "experimental" };

export type SeasonSettings = {
  timezone: string;
  /** Signups open on this day and time of the month before the CWL month. */
  publishDay: number;
  openTime: string;
  /** Signups close on this day and time of the CWL month. */
  closeDay: number;
  closeTime: string;
  visitorSignupLeadMinutes: number | null;
  /** Where rosters are posted; null means the channel publishing is run in. */
  channelId: string | null;
  accountsPerSeed: number;
  seedThresholds: Record<SeedTarget, SeedThreshold>;
  /** Per-player signup minimum a new seed starts with, by seed target; null means none. */
  seedSignupMinimums: Record<SeedTarget, number | null>;
};

export const DEFAULT_SEASON_SETTINGS: SeasonSettings = {
  timezone: "UTC",
  publishDay: 23,
  openTime: "08:00",
  closeDay: 1,
  closeTime: "08:00",
  visitorSignupLeadMinutes: null,
  channelId: null,
  accountsPerSeed: 15,
  seedThresholds: {
    CH1: { weight: 188_000, status: "experimental" },
    CH2: { weight: 185_000, status: "required" },
    CH3: { weight: 182_000, status: "provisional" },
  },
  seedSignupMinimums: { CH1: null, CH2: null, CH3: null },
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

/** One month's changes for one clan; `presetKey` borrows another preset's rules. */
export type ClanOverrides = Partial<RosterPreset> & { presetKey?: string };

/** Roles a clan keeps of its own; they win over the preset and carry to later seasons. */
export type ClanRoles = Partial<Pick<RosterPreset, "requiredSignupRoleId" | "rosterRoleId">>;

export type SeasonClan = {
  tag: string;
  name: string | null;
  leagueName: string | null;
  clanType: SeasonClanType;
  isNewSeed: boolean;
  seedTarget: SeedTarget | null;
  /** The organiser's explicit choice; null follows the proposal. */
  decision: SeasonDecision | null;
  clanRoles: ClanRoles | null;
  overrides: ClanOverrides | null;
};

export type PlannedRoster = {
  clanTag: string;
  clanName: string | null;
  title: string;
  league: SeasonLeagueKey;
  clanType: SeasonClanType;
  isNewSeed: boolean;
  settings: ResolvedRosterRules;
  opensAt: Date;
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

type CloseSettings = Pick<SeasonSettings, "closeDay" | "closeTime" | "timezone">;

/** Purpose: one day and time of a month in the season's timezone. */
function seasonInstant(year: number, month: number, day: number, time: string, timeZone: string): Date {
  const [hour, minute] = time.split(":").map(Number);
  return new Date(toEpochSeconds(year, month, day, hour, minute, timeZone) * 1000);
}

/** Purpose: when signups close for one season's CWL. */
export function seasonCloseAt(season: string, settings: CloseSettings): Date {
  const [year, month] = season.split("-").map(Number);
  return seasonInstant(year, month, settings.closeDay, settings.closeTime, settings.timezone);
}

/** Purpose: when signups open for one season's CWL, in the month before it. */
export function seasonOpenAt(
  season: string,
  settings: Pick<SeasonSettings, "publishDay" | "openTime" | "timezone">,
): Date {
  const [year, month] = season.split("-").map(Number);
  const before = new Date(Date.UTC(year, month - 2, 1));
  return seasonInstant(
    before.getUTCFullYear(),
    before.getUTCMonth() + 1,
    settings.publishDay,
    settings.openTime,
    settings.timezone,
  );
}

/** Purpose: the current month while its signups are still open, otherwise the next month. */
export function defaultTargetSeason(now: Date, settings: CloseSettings): string {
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

/** Purpose: the name of one preset slot, such as `Masters 1 lazy`. */
export function presetLabel(key: string): string {
  const [league, clanType] = key.split(":");
  return `${LEAGUE_KEY_LABELS[league as SeasonLeagueKey]} ${clanType.toLowerCase()}`;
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
  importMembers: false,
  sortBy: null,
  displayColumns: null,
  timezone: null,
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

/** Purpose: fill in what a preset leaves to the season. */
export function resolveRules(rules: RosterPreset, settings: SeasonSettings): ResolvedRosterRules {
  const lead = rules.visitorSignupLeadMinutes ?? settings.visitorSignupLeadMinutes;
  return { ...rules, timezone: rules.timezone ?? settings.timezone, visitorSignupLeadMinutes: lead || null };
}

/** Roster ordering reads brackets A to E only; later rosters in a league go unlettered. */
const BRACKET_LETTERS = "ABCDE";

/**
 * Purpose: the rules one clan's preset gives it, before this month's override. A preset's signup weights describe
 * established rosters, so a new seed gets the season's minimum for its target instead.
 */
export function presetRules(presets: SeasonPresets, settings: SeasonSettings, clan: SeasonClan): RosterPreset {
  const league = plannedLeague(clan);
  const key = clan.overrides?.presetKey ?? (league ? presetKey(league, clan.clanType) : null);
  const rules = { ...BLANK_PRESET, ...(key ? presets[key] : undefined) };
  if (!clan.isNewSeed) return rules;
  const minimumWeight = settings.seedSignupMinimums[clan.seedTarget ?? DEFAULT_SEED_TARGET];
  return { ...rules, minimumWeight, maximumWeight: null };
}

/** Purpose: the rules one clan's roster gets. */
export function clanRules(presets: SeasonPresets, settings: SeasonSettings, clan: SeasonClan): RosterPreset {
  const { presetKey: _source, ...overrides } = clan.overrides ?? {};
  return { ...presetRules(presets, settings, clan), ...clan.clanRoles, ...overrides };
}

/** Purpose: build the deterministic roster plan, ordered by league, then normal before lazy, then name. */
export function planRosters(input: {
  season: string;
  settings: SeasonSettings;
  presets: SeasonPresets;
  clans: SeasonClan[];
  /** Rosters that already exist for the month: they keep their title, and their bracket letter stays taken. */
  existing?: Array<{ clanTag: string | null; title: string }>;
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
  const titles = new Map<string, string>();
  const taken = new Map<SeasonLeagueKey, string[]>();
  for (const { clanTag, title } of input.existing ?? []) {
    if (clanTag && !titles.has(clanTag)) titles.set(clanTag, title);
    const league = leagueKeyFromRosterTitle(title);
    if (!league) continue;
    const letter = title.split("|", 1)[0].match(/\[([a-e])\]/i)?.[1].toUpperCase() ?? "A";
    taken.set(league, [...(taken.get(league) ?? []), letter]);
  }
  const leagueSizes = new Map<SeasonLeagueKey, number>();
  for (const [league, letters] of taken) leagueSizes.set(league, letters.length);
  for (const { clan, league } of planned) {
    if (!titles.has(clan.tag)) leagueSizes.set(league, (leagueSizes.get(league) ?? 0) + 1);
  }
  const free = new Map(
    SEASON_LEAGUE_KEYS.map((key) => [key, [...BRACKET_LETTERS].filter((letter) => !taken.get(key)?.includes(letter))]),
  );
  const opensAt = seasonOpenAt(input.season, input.settings);
  const closesAt = seasonCloseAt(input.season, input.settings);
  return planned.map(({ clan, league }) => {
    const existingTitle = titles.get(clan.tag);
    const letter = existingTitle || (leagueSizes.get(league) ?? 0) <= 1 ? undefined : free.get(league)!.shift();
    const bracket = letter ? ` [${letter}]` : "";
    return {
      clanTag: clan.tag,
      clanName: clan.name,
      title: existingTitle ?? `${LEAGUE_KEY_LABELS[league]}${bracket} | ${clan.name ?? clan.tag} | ${input.season}`,
      league,
      clanType: clan.clanType,
      isNewSeed: clan.isNewSeed,
      settings: resolveRules(clanRules(input.presets, input.settings, clan), input.settings),
      opensAt,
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

export type SeedSignups = {
  clanTag: string;
  /** The weight an account needs for this seed. */
  weight: number;
  signups: Array<{ playerTag: string; weight: number | null }>;
};

export type SeedReadiness = { qualifying: number; unknown: number };

/**
 * Purpose: the accounts that qualify each seed, up to the number it needs, counting every account once across all
 * of them. As many places as possible are filled: a counted account moves to another seed it qualifies for when
 * that makes room. Seeds closest to complete are filled first. An unknown weight never qualifies.
 */
export function evaluateSeedReadiness(input: {
  accountsPerSeed: number;
  seeds: SeedSignups[];
}): Map<string, SeedReadiness> {
  const choices = new Map<string, string[]>();
  const counted = new Map<string, string[]>(input.seeds.map((seed) => [seed.clanTag, []]));
  for (const seed of input.seeds) {
    for (const { playerTag, weight } of seed.signups) {
      if (weight === null || weight < seed.weight) continue;
      choices.set(playerTag, [...(choices.get(playerTag) ?? []), seed.clanTag]);
    }
  }
  const place = (playerTag: string, visited: Set<string>): boolean => {
    const open = choices
      .get(playerTag)!
      .filter((clanTag) => !visited.has(clanTag))
      .sort((a, b) => counted.get(b)!.length - counted.get(a)!.length);
    const free = open.find((clanTag) => counted.get(clanTag)!.length < input.accountsPerSeed);
    if (free) {
      counted.get(free)!.push(playerTag);
      return true;
    }
    for (const clanTag of open) {
      visited.add(clanTag);
      const held = counted.get(clanTag)!;
      for (const [index, other] of held.entries()) {
        if (!place(other, visited)) continue;
        held[index] = playerTag;
        return true;
      }
    }
    return false;
  };
  const ordered = [...choices].sort(([a, x], [b, y]) => x.length - y.length || a.localeCompare(b));
  for (const [playerTag] of ordered) place(playerTag, new Set());
  return new Map(
    input.seeds.map((seed) => [
      seed.clanTag,
      {
        qualifying: counted.get(seed.clanTag)!.length,
        unknown: seed.signups.filter((entry) => entry.weight === null).length,
      },
    ]),
  );
}
