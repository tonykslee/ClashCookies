/** Strict wall-clock or explicit-offset parsing for a manually entered Discord timestamp. */
export type AnnouncementTime = { ok: true; epochSeconds: number } | {
  ok: false; reason: "format" | "zone" | "offset_and_zone" | "gap" | "ambiguous";
};

const DATE_TIME = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?(Z|[+-]\d{2}:\d{2})?$/;
const IANA_ZONE = /^(?:UTC|[A-Za-z_]+(?:\/[A-Za-z0-9_+.-]+)+)$/;

export function parseAnnouncementTime(input: string, zone: string | null): AnnouncementTime {
  const match = DATE_TIME.exec(input.trim());
  if (!match) return { ok: false, reason: "format" };
  const [, year, month, date, hour, minute, second, offset] = match;
  const components = [year, month, date, hour, minute, second ?? "00"].map(Number);
  const [y, mo, d, h, mi, s] = components;
  const wall = Date.UTC(y!, mo! - 1, d!, h!, mi!, s!);
  const calendar = new Date(wall);
  if (calendar.getUTCFullYear() !== y || calendar.getUTCMonth() !== mo! - 1 ||
      calendar.getUTCDate() !== d || calendar.getUTCHours() !== h ||
      calendar.getUTCMinutes() !== mi || calendar.getUTCSeconds() !== s) {
    return { ok: false, reason: "format" };
  }

  if (offset) {
    if (zone !== null) return { ok: false, reason: "offset_and_zone" };
    if (offset === "Z") return { ok: true, epochSeconds: wall / 1000 };
    const hours = Number(offset.slice(1, 3));
    const minutes = Number(offset.slice(4, 6));
    if (hours > 23 || minutes > 59) return { ok: false, reason: "format" };
    const signedMinutes = (offset[0] === "+" ? 1 : -1) * (hours * 60 + minutes);
    return { ok: true, epochSeconds: wall / 1000 - signedMinutes * 60 };
  }

  const timeZone = zone?.trim();
  if (!timeZone || !IANA_ZONE.test(timeZone)) return { ok: false, reason: "zone" };
  let formatter: Intl.DateTimeFormat;
  try {
    formatter = new Intl.DateTimeFormat("en-GB", {
      timeZone, calendar: "gregory", numberingSystem: "latn", hourCycle: "h23",
      year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
    });
  } catch {
    return { ok: false, reason: "zone" };
  }
  const localAsUtc = (instant: number) => {
    const parts = new Map(formatter.formatToParts(instant).map(({ type, value }) => [type, Number(value)]));
    return Date.UTC(parts.get("year")!, parts.get("month")! - 1, parts.get("day")!,
      parts.get("hour")!, parts.get("minute")!, parts.get("second")!);
  };
  // Sample offsets before and after a possible clock change, including non-hour transitions,
  // then round-trip each distinct candidate. Do not pick an earlier/later offset silently.
  const hourMs = 3_600_000;
  const offsets = new Set<number>();
  for (let delta = -36; delta <= 36; delta += 3) {
    const probe = wall + delta * hourMs;
    offsets.add(localAsUtc(probe) - probe);
  }
  const matches = [...offsets].map((value) => wall - value)
    .filter((candidate) => localAsUtc(candidate) === wall);
  if (matches.length === 0) return { ok: false, reason: "gap" };
  if (matches.length > 1) return { ok: false, reason: "ambiguous" };
  return { ok: true, epochSeconds: matches[0]! / 1000 };
}
