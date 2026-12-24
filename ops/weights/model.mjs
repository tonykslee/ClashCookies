import { source, defenses, inputWeights } from './weight-data.mjs';

export { source, defenses };
const SUPPORTED_TOWN_HALLS = new Set([17, 18, 19]);
const MAX_VISIBLE_WEIGHT = 10_000_000;

/** Validate a bounded whole-number input before it enters the scenario ledger. */
function safeCount(value, label, maximum = Number.MAX_SAFE_INTEGER - 1) {
  if (!Number.isSafeInteger(value) || value < 0 || value > maximum) throw new Error(`${label} must be a whole number from 0 to ${maximum.toLocaleString()}.`);
  return value;
}
/** Add two model totals while rejecting unsafe integer overflow. */
function safeAdd(left, right, label) {
  const value = left + right;
  if (!Number.isSafeInteger(value)) throw new Error(`${label} is outside the supported numeric range.`);
  return value;
}
/** Sum a defense's declared level counts without exceeding safe integer precision. */
function total(map, label) {
  return Object.values(map).reduce((sum, count) => safeAdd(sum, count, label), 0);
}
/** Normalize supported starting levels and enforce the selected Town Hall's cap. */
function getLevelMap(inventory, key, townHall, reservedCount = 0) {
  const spec = defenses[key];
  const cap = spec.villageLimitByTownHall[townHall];
  safeCount(reservedCount, `${spec.name} unmodeled occupancy`, cap);
  const map = inventory[key] ?? {};
  if (!map || typeof map !== 'object' || Array.isArray(map)) throw new Error(`Starting ${spec.name} counts are invalid.`);
  const result = Object.fromEntries(Object.keys(spec.staticWeight).map((level) => [level, 0]));
  for (const [rawLevel, rawCount] of Object.entries(map)) {
    const level = Number(rawLevel);
    if (!Object.hasOwn(spec.staticWeight, level)) throw new Error(`${spec.name} level ${rawLevel} is unavailable in this version.`);
    if (spec.requiredTownHall[level] > townHall) throw new Error(`${spec.name} level ${level} is not available at Town Hall ${townHall}.`);
    result[level] = safeCount(rawCount, `${spec.name} level ${level} count`, cap - reservedCount);
  }
  const declared = total(result, `${spec.name} copy count`);
  if (declared + reservedCount > cap) throw new Error(`Declared starting ${spec.name} count exceeds the verified Town Hall ${townHall} limit of ${cap}.`);
  return result;
}

/** Apply ordered builds/upgrades/merge to relevant, user-declared inventory only. */
export function simulateScenario({ townHall, inventory = {}, occupancy = {}, actions = [] }) {
  if (!SUPPORTED_TOWN_HALLS.has(townHall)) throw new Error('Choose a supported Town Hall 17, 18, or 19.');
  if (!inventory || typeof inventory !== 'object' || Array.isArray(inventory)) throw new Error('Starting inventory is invalid.');
  if (!occupancy || typeof occupancy !== 'object' || Array.isArray(occupancy)) throw new Error('Imported unmodeled occupancy is invalid.');
  if (!Array.isArray(actions) || actions.length === 0 || actions.length > 20) throw new Error('Add 1 to 20 build, upgrade, or merge actions.');
  for (const key of Object.keys(inventory)) {
    if (!Object.hasOwn(defenses, key) && !Object.hasOwn(inputWeights, key)) throw new Error(`${key} has no verified weight data and cannot be modeled.`);
  }

  for (const key of Object.keys(occupancy)) if (!Object.hasOwn(defenses, key)) throw new Error(`${key} has no verified building cap.`);
  const reserved = Object.fromEntries(Object.keys(defenses).map((key) => [key, occupancy[key] ?? 0]));
  const state = Object.fromEntries(Object.keys(defenses).map((key) => [key, getLevelMap(inventory, key, townHall, reserved[key])]));
  // Merge inputs are only the declared candidate copies, not all village Archer Towers or Scattershots.
  state.archerTower21 = safeCount(inventory.archerTower21 ?? 0, 'Archer Tower level 21 candidate count', 2);
  state.scattershot7 = safeCount(inventory.scattershot7 ?? 0, 'Scattershot level 7 candidate count', 2);
  const starting = structuredClone(state);
  const weightTotal = (value) => {
    let sum = 0;
    for (const [key, spec] of Object.entries(defenses)) {
      for (const [level, copies] of Object.entries(value[key])) sum = safeAdd(sum, safeCount(copies, `${spec.name} level ${level} count`, spec.villageLimitByTownHall[townHall]) * spec.staticWeight[level], 'Static StrengthWeight total');
    }
    sum = safeAdd(sum, value.archerTower21 * inputWeights.archerTower21, 'Static StrengthWeight total');
    return safeAdd(sum, value.scattershot7 * inputWeights.scattershot7, 'Static StrengthWeight total');
  };
  const before = weightTotal(starting);
  const breakdown = [];

  for (const [index, action] of actions.entries()) {
    if (!action || typeof action !== 'object' || Array.isArray(action)) throw new Error(`Action ${index + 1} is invalid.`);
    if (action.kind === 'noChange') {
      breakdown.push({ label: 'No change (baseline only)', delta: 0 });
      continue;
    }
    const count = safeCount(action.count, `Action ${index + 1} count`, 5);
    if (count < 1) throw new Error(`Action ${index + 1} needs at least one copy.`);
    if (action.kind === 'mergeFirecracker') {
      if (townHall < 19) throw new Error('Firecracker Tower merges unlock at Town Hall 19.');
      if (state.archerTower21 < count || state.scattershot7 < count) throw new Error('Each Firecracker Tower needs one declared level 21 Archer Tower and one level 7 Scattershot candidate.');
      if (total(state.firecrackerTower, 'Firecracker Tower copy count') + reserved.firecrackerTower + count > defenses.firecrackerTower.villageLimitByTownHall[townHall]) throw new Error('The verified Firecracker Tower village limit is 2.');
      state.archerTower21 -= count;
      state.scattershot7 -= count;
      state.firecrackerTower[1] += count;
      breakdown.push({ label: `Merge ${count} Firecracker Tower${count === 1 ? '' : 's'}`, delta: count * (defenses.firecrackerTower.staticWeight[1] - inputWeights.archerTower21 - inputWeights.scattershot7) });
      continue;
    }

    const spec = defenses[action.defense];
    if (!spec) throw new Error('That defense has no verified action support.');
    const current = state[action.defense];
    if (action.kind === 'build') {
      if (spec.actionPolicy === 'merge-only') throw new Error(`${spec.name} is merge-only and cannot be built directly.`);
      if (spec.actionPolicy !== 'build-level-1') throw new Error(`Direct builds for ${spec.name} are unavailable; only verified existing copies can be upgraded.`);
      if (townHall < spec.unlockTownHall || action.level !== 1) throw new Error(`${spec.name} level 1 build unlocks at Town Hall ${spec.unlockTownHall}.`);
      if (total(current, `${spec.name} copy count`) + reserved[action.defense] + count > spec.villageLimitByTownHall[townHall]) throw new Error(`The verified ${spec.name} village limit is ${spec.villageLimitByTownHall[townHall]}.`);
      current[1] = safeAdd(current[1], count, `${spec.name} level 1 count`);
      breakdown.push({ label: `Build ${count} ${spec.name} (level 1)`, delta: count * spec.staticWeight[1] });
      continue;
    }
    if (action.kind !== 'upgrade') throw new Error('This action type is unavailable.');
    const { fromLevel, toLevel } = action;
    if (!Number.isInteger(fromLevel) || !Number.isInteger(toLevel) || toLevel !== fromLevel + 1 || !Object.hasOwn(spec.staticWeight, fromLevel) || !Object.hasOwn(spec.staticWeight, toLevel)) throw new Error('Only supported one-level upgrades are available; downgrades and skipped levels are not.');
    if (spec.requiredTownHall[fromLevel] > townHall || spec.requiredTownHall[toLevel] > townHall) throw new Error(`${spec.name} level ${toLevel} unlocks at Town Hall ${spec.requiredTownHall[toLevel]}.`);
    if (current[fromLevel] < count) throw new Error(`Only ${current[fromLevel]} declared ${spec.name} level ${fromLevel} copies are available.`);
    current[fromLevel] -= count;
    current[toLevel] = safeAdd(current[toLevel], count, `${spec.name} level ${toLevel} count`);
    breakdown.push({ label: `Upgrade ${count} ${spec.name} (${fromLevel} → ${toLevel})`, delta: count * (spec.staticWeight[toLevel] - spec.staticWeight[fromLevel]) });
  }

  const after = weightTotal(state);
  const staticDelta = after - before;
  if (!Number.isSafeInteger(staticDelta)) throw new Error('The scenario total is outside the supported numeric range.');
  return { staticDelta, finalStaticWeight: after, inventory: state, breakdown };
}

/** Illustrative sensitivity around a measured visible baseline, not a calibrated estimate. */
export function provisionalRange(baseline, staticDelta) {
  if (!Number.isSafeInteger(baseline) || baseline < 1 || baseline > MAX_VISIBLE_WEIGHT) throw new Error(`Enter a measured current defensive war weight from 1 to ${MAX_VISIBLE_WEIGHT.toLocaleString()}.`);
  if (!Number.isSafeInteger(staticDelta)) throw new Error('Scenario static change is outside the supported numeric range.');
  if (staticDelta === 0) return { low: baseline, high: baseline };
  const low = Math.round((baseline + staticDelta * 0.07) / 1_000) * 1_000;
  const high = Math.round((baseline + staticDelta * 0.12) / 1_000) * 1_000;
  if (!Number.isSafeInteger(low) || !Number.isSafeInteger(high) || low < 0 || high < 0) throw new Error('The visible-weight projection is outside the supported numeric range.');
  return { low: Math.min(low, high), high: Math.max(low, high) };
}
