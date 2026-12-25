/**
 * Pure parsing of what the organiser typed or picked on the season panel. A blank number field means no limit.
 */
import {
  BLANK_PRESET,
  LEAGUE_KEY_LABELS,
  SEED_TARGETS,
  type RosterPreset,
  type SeasonSettings,
  type SeedTarget,
} from "./CwlSeasonPlan";
import { normalizeSyncTimeZone } from "./syncTimeZone";

/** A refusal whose message is safe and useful to show the organiser. */
export class CwlSeasonError extends Error {}

const MAX_INTEGER = 2_147_483_647;

const NUMBER_FIELDS = {
  maxMembers: "Max members",
  maxAccountsPerUser: "Max accounts per user",
  minTownhall: "Min town hall",
  maxTownhall: "Max town hall",
  minimumWeight: "Min signup weight",
  maximumWeight: "Max signup weight",
  noRoleSignupLimit: "Signups without the role",
} as const;

type NumberField = keyof typeof NUMBER_FIELDS;

/** Rule changes as entered: typed fields are text, picked fields already have their value. */
export type RulesInput = Partial<Record<NumberField, string>> &
  Partial<
    Pick<
      RosterPreset,
      "requiredSignupRoleId" | "rosterRoleId" | "allowMultiSignup" | "importMembers" | "sortBy" | "displayColumns"
    >
  > & {
    /** Blank uses the season's value; 0 hours means no delayed visitor opening. */
    visitorHours?: string;
    timezone?: string;
  };

/** Season settings as entered; only the given fields change. */
export type SettingsInput = Partial<
  Record<"publishDay" | "openTime" | "closeDay" | "closeTime" | "visitorHours" | "timezone", string>
> & {
  channelId?: string | null;
  thresholds?: Partial<Record<SeedTarget, string>>;
  /** Blank means new seeds for that target start with no signup minimum. */
  seedMinimums?: Partial<Record<SeedTarget, string>>;
};

/** Purpose: read one whole number; blank is null, and `185k` or `185,000` are accepted. */
export function parseWholeNumber(text: string, label: string, min = 1): number | null {
  const trimmed = text.replace(/[\s,_]/g, "").toLowerCase();
  if (!trimmed) return null;
  const match = trimmed.match(/^(\d+)(k?)$/);
  const value = match ? Number(match[1]) * (match[2] ? 1000 : 1) : NaN;
  if (!Number.isInteger(value) || value < min || value > MAX_INTEGER) {
    throw new CwlSeasonError(`${label} must be a whole number of ${min} or more, or left blank.`);
  }
  return value;
}

/** Purpose: turn entered rules into stored values, touching only the fields that were entered. */
export function parseRules(input: RulesInput): Partial<RosterPreset> {
  const { maxMembers, maxAccountsPerUser, minTownhall, maxTownhall, minimumWeight, maximumWeight, ...rest } = input;
  const { noRoleSignupLimit, visitorHours, timezone, ...picked } = rest;
  const rules: Partial<RosterPreset> = { ...picked };
  const numbers = { maxMembers, maxAccountsPerUser, minTownhall, maxTownhall, minimumWeight, maximumWeight };
  for (const [field, text] of Object.entries(numbers) as Array<[keyof typeof numbers, string | undefined]>) {
    if (text !== undefined) rules[field] = parseWholeNumber(text, NUMBER_FIELDS[field]);
  }
  if (noRoleSignupLimit !== undefined) {
    rules.noRoleSignupLimit =
      parseWholeNumber(noRoleSignupLimit, NUMBER_FIELDS.noRoleSignupLimit, 0) ?? BLANK_PRESET.noRoleSignupLimit;
  }
  if (visitorHours !== undefined) rules.visitorSignupLeadMinutes = parseVisitorLead(visitorHours);
  if (timezone !== undefined) rules.timezone = timezone.trim() ? parseTimezone(timezone) : null;
  return rules;
}

/** Purpose: that same text for a stored value, so a form saved unchanged keeps it exactly. */
export function formatVisitorLead(minutes: number): string {
  return minutes % 60 === 0 ? String(minutes / 60) : `${minutes}m`;
}

/** Purpose: how long before close visitors may sign up: whole hours, or minutes as `90m`; stored in minutes. */
function parseVisitorLead(text: string): number | null {
  const minutes = text.trim().match(/^(\d+)\s*m$/i);
  if (minutes) return parseWholeNumber(minutes[1], "Visitor opening (minutes before close)", 0);
  const hours = parseWholeNumber(text, "Visitor opening (hours before close)", 0);
  return hours === null ? null : hours * 60;
}

function parseTimezone(text: string): string {
  const timezone = normalizeSyncTimeZone(text);
  if (!timezone) throw new CwlSeasonError("Unknown timezone. Use a name like America/New_York, UTC or EST.");
  return timezone;
}

/** Purpose: a day every month has. */
function parseDay(text: string, label: string): number {
  const day = Number(text.trim());
  if (!Number.isInteger(day) || day < 1 || day > 28) {
    throw new CwlSeasonError(`${label} must be a day between 1 and 28.`);
  }
  return day;
}

function parseTime(text: string, label: string): string {
  const match = text.trim().match(/^([01]?\d|2[0-3]):([0-5]\d)$/);
  if (!match) throw new CwlSeasonError(`${label} must be a time as HH:MM, for example 18:00.`);
  return `${match[1].padStart(2, "0")}:${match[2]}`;
}

/** Purpose: the season settings after the entered changes. */
export function applySettings(current: SeasonSettings, input: SettingsInput): SeasonSettings {
  const next = { ...current };
  if (input.publishDay !== undefined) next.publishDay = parseDay(input.publishDay, "Signups open day");
  if (input.openTime !== undefined) next.openTime = parseTime(input.openTime, "Signups open time");
  if (input.closeDay !== undefined) next.closeDay = parseDay(input.closeDay, "Signups close day");
  if (input.closeTime !== undefined) next.closeTime = parseTime(input.closeTime, "Signups close time");
  if (input.visitorHours !== undefined) next.visitorSignupLeadMinutes = parseVisitorLead(input.visitorHours) || null;
  if (input.timezone !== undefined) next.timezone = parseTimezone(input.timezone);
  if (input.channelId !== undefined) next.channelId = input.channelId;
  const thresholds = { ...current.seedThresholds };
  for (const target of SEED_TARGETS) {
    const text = input.thresholds?.[target];
    if (text === undefined) continue;
    const label = `${LEAGUE_KEY_LABELS[target]} threshold`;
    const weight = parseWholeNumber(text, label);
    if (weight === null) throw new CwlSeasonError(`${label} cannot be blank.`);
    thresholds[target] = { ...thresholds[target], weight };
  }
  next.seedThresholds = thresholds;
  const minimums = { ...current.seedSignupMinimums };
  for (const target of SEED_TARGETS) {
    const text = input.seedMinimums?.[target];
    if (text !== undefined) {
      minimums[target] = parseWholeNumber(text, `${LEAGUE_KEY_LABELS[target]} seed signup minimum`);
    }
  }
  next.seedSignupMinimums = minimums;
  return next;
}

const BOUNDS = [
  ["town hall", "minTownhall", "maxTownhall"],
  ["signup weight", "minimumWeight", "maximumWeight"],
] as const;

/** Purpose: each lower bound above its upper bound in the rules a roster would actually get. */
export function ruleConflicts(rules: RosterPreset): string[] {
  return BOUNDS.flatMap(([label, minField, maxField]) => {
    const min = rules[minField];
    const max = rules[maxField];
    if (min === null || max === null || min <= max) return [];
    const values = `${min.toLocaleString("en-US")} > ${max.toLocaleString("en-US")}`;
    return [`the minimum ${label} cannot be greater than the maximum (${values}).`];
  });
}

/** Purpose: refuse rules with contradicting bounds. */
export function assertRuleBounds(rules: RosterPreset, owner: string): void {
  const [conflict] = ruleConflicts(rules);
  if (conflict) throw new CwlSeasonError(`${owner}: ${conflict}`);
}
