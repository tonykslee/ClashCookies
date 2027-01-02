const MAX_STORED_LEVEL = 2_147_483_647;

/** Cumulative qualifying XP required to reach a level; arithmetic is exact BigInt. */
export function levelThreshold(level: number): bigint {
  if (!Number.isSafeInteger(level) || level < 0 || level > MAX_STORED_LEVEL) {
    throw new RangeError(`level must be an integer from 0 to ${MAX_STORED_LEVEL}`);
  }
  const value = BigInt(level);
  return (5n * value * value + 15n * value) / 2n;
}

/** Returns the greatest stored level whose exact cumulative XP threshold has been reached. */
export function levelFromXp(xp: bigint): number {
  if (xp < 0n) throw new RangeError("XP must be nonnegative");
  if (xp >= levelThreshold(MAX_STORED_LEVEL)) {
    throw new RangeError("XP exceeds the supported level storage bound");
  }

  let low = 0;
  let high = MAX_STORED_LEVEL;
  while (low + 1 < high) {
    const middle = Math.floor((low + high) / 2);
    if (levelThreshold(middle) <= xp) low = middle;
    else high = middle;
  }
  return low;
}
