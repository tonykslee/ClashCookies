const MAX_VISIBLE_WEIGHT = 10_000_000;

// This table contains only per-TH maxima that are supported by reviewed repo evidence.
// Keep missing levels unknown: current StrengthWeight rows are not a visible-weight cap.
export const verifiedTownHallMaximums = Object.freeze({ 19: 190_000 });

/** Interpret one preserved input string using only the imported TH's verified maximum. */
export function resolveMeasuredWeight(rawInput, townHall) {
  const raw = typeof rawInput === 'string' ? rawInput.trim() : '';
  if (!raw) return { status: 'empty', raw, enteredValue: null, visibleWeight: null, mode: null, maximumVisibleWeight: verifiedTownHallMaximums[townHall] ?? null };
  if (!/^\d{1,8}$/.test(raw)) return { status: 'invalid', raw, enteredValue: null, visibleWeight: null, mode: null, maximumVisibleWeight: verifiedTownHallMaximums[townHall] ?? null };
  const enteredValue = Number(raw);
  if (!Number.isSafeInteger(enteredValue) || enteredValue < 1 || enteredValue > MAX_VISIBLE_WEIGHT) {
    return { status: 'invalid', raw, enteredValue: null, visibleWeight: null, mode: null, maximumVisibleWeight: verifiedTownHallMaximums[townHall] ?? null };
  }
  const maximumVisibleWeight = verifiedTownHallMaximums[townHall] ?? null;
  if (maximumVisibleWeight !== null && enteredValue <= maximumVisibleWeight / 5) {
    return { status: 'valid', raw, enteredValue, visibleWeight: enteredValue * 5, mode: 'storage', maximumVisibleWeight };
  }
  return { status: 'valid', raw, enteredValue, visibleWeight: enteredValue, mode: maximumVisibleWeight === null ? 'unverified' : 'visible', maximumVisibleWeight };
}
