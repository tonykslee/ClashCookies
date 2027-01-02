// Keep this module import-free: discordLeveling/contracts uses it, and DuskEarningPolicy reaches back to contracts.

const DAY_MS = 24 * 60 * 60 * 1000;

/** Purpose: Monday 00:00 UTC of the week that owns an activity, its cap and its quest. */
export function duskEarningWeekStart(at: Date): Date {
  const day = Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate());
  return new Date(day - ((at.getUTCDay() + 6) % 7) * DAY_MS);
}
