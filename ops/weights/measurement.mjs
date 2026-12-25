const MAX_VISIBLE_WEIGHT = 10_000_000;

// This table contains only per-TH maxima that are supported by reviewed repo evidence.
// Keep missing levels unknown: current StrengthWeight rows are not a visible-weight cap.
export const verifiedTownHallMaximums = Object.freeze({ 19: 190_000 });
// FWA Guide's battle-day storage method: TH8 ×4, TH9 and above ×5.
// It does not establish one-storage multipliers for TH1–7.
export const verifiedStorageMultipliers = Object.freeze({ 8: 4, ...Object.fromEntries(Array.from({ length: 11 }, (_, index) => [index + 9, 5])) });

/** Interpret one preserved input string without converting a previous derived value. */
export function resolveMeasuredWeight(rawInput, townHall, inputMode = 'auto') {
  const raw = typeof rawInput === 'string' ? rawInput.trim() : '';
  const maximumVisibleWeight = verifiedTownHallMaximums[townHall] ?? null;
  const base = { raw, enteredValue: null, visibleWeight: null, mode: null, inputMode, maximumVisibleWeight, multiplier: null };
  if (!raw) return { status: 'empty', ...base };
  if (!['auto', 'total', 'storage'].includes(inputMode) || !/^\d{1,8}$/.test(raw)) return { status: 'invalid', ...base };
  const enteredValue = Number(raw);
  if (!Number.isSafeInteger(enteredValue) || enteredValue < 1 || enteredValue > MAX_VISIBLE_WEIGHT) {
    return { status: 'invalid', ...base };
  }
  if (inputMode === 'total') return { status: 'valid', ...base, enteredValue, visibleWeight: enteredValue, mode: 'visible' };

  const multiplier = verifiedStorageMultipliers[townHall] ?? null;
  if (inputMode === 'storage') {
    if (multiplier === null) return { status: 'valid', ...base, enteredValue, visibleWeight: enteredValue, mode: 'unavailable' };
    return { status: 'valid', ...base, enteredValue, visibleWeight: enteredValue * multiplier, mode: 'storage', multiplier };
  }

  if (maximumVisibleWeight !== null && multiplier !== null && enteredValue <= maximumVisibleWeight / multiplier) {
    return { status: 'valid', ...base, enteredValue, visibleWeight: enteredValue * multiplier, mode: 'storage', multiplier };
  }
  return { status: 'valid', ...base, enteredValue, visibleWeight: enteredValue, mode: maximumVisibleWeight === null ? 'unverified' : 'visible' };
}
