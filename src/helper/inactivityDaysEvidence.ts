/** The same strict cutoff and observation freshness used by /inactive days. */
const DAY_MS = 24 * 60 * 60 * 1000;
export function inactivityDaysCutoff(now: number, days: number): Date {
  return new Date(now - days * DAY_MS);
}

export function inactivityObservationSettings(): {staleHours: number; minCoverage: number} {
  const raw = Number(process.env.INACTIVE_STALE_HOURS ?? 6);
  const coverage = Number(process.env.INACTIVE_MIN_OBSERVATION_COVERAGE ?? 0.8);
  return {
    staleHours: Number.isFinite(raw) && raw > 0 ? raw : 6,
    minCoverage: Number.isFinite(coverage) && coverage > 0 && coverage <= 1 ? coverage : 0.8,
  };
}

export function inactivityFreshObservationCutoff(now: number, staleHours = inactivityObservationSettings().staleHours): Date {
  return new Date(now - staleHours * DAY_MS / 24);
}

export function provenInactiveDays(input: {
  now: number; days: number; lastSeenAt: Date | null; observedAt: Date | null;
}): number | null {
  const { now, days, lastSeenAt, observedAt } = input;
  if (!lastSeenAt || !observedAt ||
      !(observedAt.getTime() >= inactivityFreshObservationCutoff(now).getTime()) ||
      !(lastSeenAt.getTime() < inactivityDaysCutoff(now, days).getTime())) return null;
  return Math.floor((now - lastSeenAt.getTime()) / DAY_MS);
}
