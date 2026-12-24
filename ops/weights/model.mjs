import { source, defenses, inputWeights } from './weight-data.mjs';

export { source, defenses };

/** Require an exact non-negative copy count. */
function safeCount(value, label) {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`${label} must be a whole number of 0 or more.`);
  return value;
}

/** Normalize the declared level counts for one supported defense. */
function getLevelMap(inventory, defense) {
  const map = inventory[defense] ?? {};
  if (!map || typeof map !== 'object' || Array.isArray(map)) throw new Error(`Starting ${defenses[defense].name} counts are invalid.`);
  const result = { 1: safeCount(map[1] ?? 0, `${defenses[defense].name} level 1 count`), 2: safeCount(map[2] ?? 0, `${defenses[defense].name} level 2 count`) };
  for (const level of Object.keys(map)) if (!['1', '2'].includes(level)) throw new Error(`${defenses[defense].name} level ${level} is unavailable in this version.`);
  return result;
}

/** Sum copies across the currently supported levels. */
function total(map) { return map[1] + map[2]; }

/** Apply ordered builds, upgrades, and merge consumption to declared inventory. */
export function simulateScenario({ townHall, inventory = {}, actions = [] }) {
  if (townHall !== 19) throw new Error('Only Town Hall 19 has the verified unlock and copy-limit evidence in this calculator.');
  if (!inventory || typeof inventory !== 'object' || Array.isArray(inventory)) throw new Error('Starting inventory is invalid.');
  for (const key of Object.keys(inventory)) {
    if (!Object.hasOwn(defenses, key) && !Object.hasOwn(inputWeights, key)) throw new Error(`${key} has no verified weight data and cannot be modeled.`);
  }
  if (!Array.isArray(actions) || actions.length === 0) throw new Error('Add at least one build, upgrade, or merge action.');

  const state = {
    spikyTower: getLevelMap(inventory, 'spikyTower'),
    firecrackerTower: getLevelMap(inventory, 'firecrackerTower'),
    archerTower21: safeCount(inventory.archerTower21 ?? 0, 'Archer Tower level 21 count'),
    scattershot7: safeCount(inventory.scattershot7 ?? 0, 'Scattershot level 7 count'),
  };
  for (const [key, spec] of Object.entries(defenses)) {
    if (total(state[key]) > spec.cap) throw new Error(`Declared starting ${spec.name} count exceeds the verified limit of ${spec.cap}.`);
  }
  const starting = structuredClone(state);
  const weightTotal = (value) => Object.entries(defenses).reduce((sum, [key, entry]) => sum + entry.staticWeight[1] * value[key][1] + entry.staticWeight[2] * value[key][2], 0)
    + inputWeights.archerTower21 * value.archerTower21 + inputWeights.scattershot7 * value.scattershot7;
  const before = weightTotal(starting);
  const breakdown = [];

  actions.forEach((action, index) => {
    const count = safeCount(action.count, `Action ${index + 1} count`);
    if (count < 1) throw new Error(`Action ${index + 1} needs at least one copy.`);
    if (action.kind === 'mergeFirecracker') {
      if (state.archerTower21 < count || state.scattershot7 < count) throw new Error('Each Firecracker Tower needs one declared level 21 Archer Tower and one level 7 Scattershot.');
      if (total(state.firecrackerTower) + count > defenses.firecrackerTower.villageLimit) throw new Error('The verified Firecracker Tower village limit is 2.');
      state.archerTower21 -= count;
      state.scattershot7 -= count;
      state.firecrackerTower[1] += count;
      breakdown.push({ label: `Merge ${count} Firecracker Tower${count === 1 ? '' : 's'}`, delta: count * (defenses.firecrackerTower.staticWeight[1] - inputWeights.archerTower21 - inputWeights.scattershot7) });
      return;
    }

    const spec = defenses[action.defense];
    if (!spec) throw new Error('That defense has no verified action support.');
    if (townHall < spec.unlockTownHall) throw new Error(`${spec.name} unlocks at Town Hall ${spec.unlockTownHall}.`);
    const current = state[action.defense];
    if (action.kind === 'build') {
      if (action.level !== 1) throw new Error('New supported defenses must start at level 1.');
      if (total(current) + count > spec.villageLimit) throw new Error(`The verified ${spec.name} village limit is ${spec.villageLimit}.`);
      current[1] += count;
      breakdown.push({ label: `Build ${count} ${spec.name} (level 1)`, delta: count * spec.staticWeight[1] });
      return;
    }
    if (action.kind !== 'upgrade') throw new Error('This action type is unavailable.');
    if (!Number.isInteger(action.fromLevel) || !Number.isInteger(action.toLevel) || action.toLevel !== action.fromLevel + 1 || !Object.hasOwn(spec.staticWeight, action.fromLevel) || !Object.hasOwn(spec.staticWeight, action.toLevel)) throw new Error('Only supported one-level upgrades are available; downgrades and skipped levels are not.');
    if (current[action.fromLevel] < count) throw new Error(`Only ${current[action.fromLevel]} declared ${spec.name} level ${action.fromLevel} copies are available.`);
    current[action.fromLevel] -= count;
    current[action.toLevel] += count;
    breakdown.push({ label: `Upgrade ${count} ${spec.name} (${action.fromLevel} → ${action.toLevel})`, delta: count * (spec.staticWeight[action.toLevel] - spec.staticWeight[action.fromLevel]) });
  });

  const staticDelta = weightTotal(state) - before;
  if (!Number.isSafeInteger(staticDelta)) throw new Error('The scenario total is outside the supported numeric range.');
  return { staticDelta, finalStaticWeight: weightTotal(state), inventory: state, breakdown };
}

/** Return an explicitly provisional visible-weight sensitivity range. */
export function provisionalRange(baseline, staticDelta) {
  if (!Number.isSafeInteger(baseline) || baseline < 1) throw new Error('Enter a measured current defensive war weight greater than 0.');
  const low = Math.round((baseline + staticDelta * 0.07) / 1_000) * 1_000;
  const high = Math.round((baseline + staticDelta * 0.12) / 1_000) * 1_000;
  return { low: Math.min(low, high), high: Math.max(low, high) };
}
