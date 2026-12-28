const MAX_VISIBLE_WEIGHT = 10_000_000;

// This table contains only per-TH maxima that are supported by reviewed repo evidence.
// Keep missing levels unknown: current StrengthWeight rows are not a visible-weight cap.
export const verifiedTownHallMaximums = Object.freeze({ 19: 190_000 });
// FWA Guide's battle-day storage method: TH8 ×4, TH9 and above ×5.
// It does not establish one-storage multipliers for TH1–7.
export const verifiedStorageMultipliers = Object.freeze({ 8: 4, ...Object.fromEntries(Array.from({ length: 11 }, (_, index) => [index + 9, 5])) });

// Largest number Auto reads as one storage: a fifth of the top FWA band for TH9 to 14, and of TH19's maximum from TH15.
const LOW_STORAGE_LIMITS = Object.freeze({ 9: 14_000, 10: 18_000, 11: 22_000, 12: 24_000, 13: 26_000, 14: 28_000 });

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

  // Saved entries follow the same rule when read.
  // Keep in step with `totalWarWeight` in src/services/weightLabCheck.ts.
  if (townHall >= 9 && multiplier !== null && enteredValue <= (LOW_STORAGE_LIMITS[townHall] ?? verifiedTownHallMaximums[19] / multiplier)) {
    return { status: 'valid', ...base, enteredValue, visibleWeight: enteredValue * multiplier, mode: 'storage', multiplier };
  }
  return { status: 'valid', ...base, enteredValue, visibleWeight: enteredValue, mode: maximumVisibleWeight === null ? 'unverified' : 'visible' };
}

/**
 * Account cards: last saved day (the date the card shows), then war weight, then Town Hall, each highest first.
 * A missing value goes last; full ties keep the given order.
 */
export function sortAccounts(accounts) {
  const day = (at) => (at ? new Date(at).setHours(0, 0, 0, 0) : null);
  const down = (a, b) => (b ?? -Infinity) - (a ?? -Infinity) || 0;
  return [...accounts].sort((a, b) => down(day(a.lastSavedAt), day(b.lastSavedAt)) || down(a.warWeight, b.warWeight) || down(a.townHall, b.townHall));
}
