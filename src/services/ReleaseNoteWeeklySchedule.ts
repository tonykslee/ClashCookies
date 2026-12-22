export type ReleaseNoteWeeklySchedule = { day: number; hour: number; minute: number; timeZone: string };

export function resolveReleaseNoteWeeklySchedule(env: NodeJS.ProcessEnv): ReleaseNoteWeeklySchedule | null {
  if (env.DUSK_RELEASE_ANNOUNCEMENTS_ENABLED !== "true" || !env.DUSK_PLATFORM_OWNER_ID) return null;
  const day = Number(env.DUSK_RELEASE_NOTES_WEEKLY_DAY);
  const time = env.DUSK_RELEASE_NOTES_WEEKLY_TIME ?? "";
  const zone = env.DUSK_RELEASE_NOTES_TIMEZONE ?? "";
  const match = /^(\d{2}):(\d{2})$/.exec(time);
  if (!Number.isInteger(day) || day < 1 || day > 7 || !match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 23 || minute > 59) return null;
  try { new Intl.DateTimeFormat("en-US", { timeZone: zone }).format(new Date()); } catch { return null; }
  return { day, hour, minute, timeZone: zone };
}

function partsAt(date: Date, timeZone: string): Record<string, string> {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
    second: "2-digit", hourCycle: "h23", weekday: "short",
  }).formatToParts(date);
  return Object.fromEntries(parts.filter((part) => part.type !== "literal").map((part) => [part.type, part.value]));
}

const weekdayNumber: Record<string, number> = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };
function zonedLocalToUtc(year: number, month: number, day: number, hour: number, minute: number, zone: string): Date | null {
  const target = Date.UTC(year, month - 1, day, hour, minute, 0);
  let guess = target;
  for (let i = 0; i < 4; i += 1) {
    const parts = partsAt(new Date(guess), zone);
    const represented = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour), Number(parts.minute), Number(parts.second));
    guess += target - represented;
  }
  const actual = partsAt(new Date(guess), zone);
  if (Number(actual.year) !== year || Number(actual.month) !== month || Number(actual.day) !== day ||
      Number(actual.hour) !== hour || Number(actual.minute) !== minute) return null;
  return new Date(guess);
}

/** Stable key for the current week's configured occurrence. Before it arrives there is no due occurrence. */
export function latestReleaseNoteOccurrence(now: Date, schedule: ReleaseNoteWeeklySchedule): { instant: Date; key: string } | null {
  const local = partsAt(now, schedule.timeZone);
  const currentDay = weekdayNumber[local.weekday];
  const delta = (currentDay - schedule.day + 7) % 7;
  const localDate = new Date(Date.UTC(Number(local.year), Number(local.month) - 1, Number(local.day) - delta));
  let instant = zonedLocalToUtc(localDate.getUTCFullYear(), localDate.getUTCMonth() + 1, localDate.getUTCDate(), schedule.hour, schedule.minute, schedule.timeZone);
  if (!instant) return null;
  if (instant > now) return null;
  return { instant, key: `${schedule.timeZone}:${instant.toISOString()}` };
}
