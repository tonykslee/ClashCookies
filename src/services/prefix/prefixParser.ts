/**
 * Purpose: pure, case-sensitive parsing of the built-in `!` commands. Custom ticket shortcuts keep their
 * own case-insensitive parser; these never lowercase their input, so `!TH10` and `!welcomerr` are simply
 * not recognized.
 */

export const LAYOUT_TOWNHALLS = [10, 11, 12, 13, 14, 15, 16, 17, 18, 19] as const;

/** Longest clan abbreviation a shortcut can use. */
export const MAX_ABBREVIATION_LENGTH = 15;

export type ParsedPrefixCommand =
  | { kind: "layout"; townhall: number; trigger: string }
  | { kind: "help"; page: number; trigger: string }
  | { kind: "welcome"; abbreviation: string; trigger: string }
  | { kind: "clan"; token: string; trigger: string };

const LAYOUT_PATTERN = /^!th(1[0-9])$/;
const WELCOME_PATTERN = new RegExp(`^!welcome([A-Z0-9]{1,${MAX_ABBREVIATION_LENGTH}})$`);
const CLAN_PATTERN = new RegExp(`^![a-z0-9]{1,${MAX_ABBREVIATION_LENGTH}}$`);

/** Purpose: read a whole message as a built-in `!` command, or null when it is not one. */
export function parsePrefixCommand(content: string): ParsedPrefixCommand | null {
  const text = String(content ?? "").trim();
  if (text.length < 2 || text.length > 40 || !text.startsWith("!")) return null;
  const help = /^!help(?: ([1-9][0-9]{0,3}))?$/.exec(text);
  if (help) return { kind: "help", page: help[1] ? Number(help[1]) : 1, trigger: text };
  const layout = LAYOUT_PATTERN.exec(text);
  if (layout) return { kind: "layout", townhall: Number(layout[1]), trigger: text };
  const welcome = WELCOME_PATTERN.exec(text);
  if (welcome) return { kind: "welcome", abbreviation: welcome[1]!, trigger: text };
  // `!help`, `!th..` and `!welcome...` are reserved, so a clan can never answer to them.
  if (CLAN_PATTERN.test(text) && !isReservedAbbreviation(text.slice(1))) {
    return { kind: "clan", token: text.slice(1), trigger: text };
  }
  return null;
}

/** Purpose: whether a configured clan short name can be typed as a shortcut at all. */
export function isUsableAbbreviation(shortName: string | null | undefined): shortName is string {
  const text = String(shortName ?? "").trim();
  return /^[A-Za-z0-9]+$/.test(text) && text.length <= MAX_ABBREVIATION_LENGTH && !isReservedAbbreviation(text);
}

/** Purpose: abbreviations that would shadow a built-in command. */
export function isReservedAbbreviation(shortName: string): boolean {
  const lower = shortName.toLowerCase();
  return lower === "help" || /^th[0-9]{1,2}$/.test(lower) || lower.startsWith("welcome");
}
