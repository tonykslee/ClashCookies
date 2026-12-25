import { defenses, inputWeights } from './weight-data.mjs';

/** Sum validated level counts for a single defense. */
const sum = (values) => Object.values(values ?? {}).reduce((total, count) => total + count, 0);
/** Compare string tie-breaks by code point, independent of the browser locale. */
const compareText = (left, right) => (left === right ? 0 : left < right ? -1 : 1);

/** Return one grouped row for each currently executable positive-gain action. */
export function recommendUpgrades({ townHall, inventory, pendingUpgrades = {}, occupancy = {} }) {
  const actions = [];
  for (const [key, spec] of Object.entries(defenses)) {
    const cap = spec.villageLimitByTownHall[townHall];
    if (!Number.isSafeInteger(cap)) continue;
    const counts = inventory[key] ?? {};
    for (const rawLevel of Object.keys(spec.staticWeight)) {
      const fromLevel = Number(rawLevel);
      const toLevel = fromLevel + 1;
      if (!Object.hasOwn(spec.staticWeight, toLevel) || spec.requiredTownHall[toLevel] > townHall) continue;
      const availableCopies = Math.max(0, (counts[fromLevel] ?? 0) - (pendingUpgrades[key]?.[fromLevel] ?? 0));
      if (!availableCopies) continue;
      const perCopyDelta = spec.staticWeight[toLevel] - spec.staticWeight[fromLevel];
      if (perCopyDelta <= 0) continue;
      actions.push({ kind: 'upgrade', defense: key, name: spec.name, fromLevel, toLevel, availableCopies, perCopyDelta, staticDelta: availableCopies * perCopyDelta });
    }
    if (spec.actionPolicy === 'build-level-1' && townHall >= spec.unlockTownHall) {
      const existing = sum(counts) + (occupancy[key] ?? 0);
      const availableCopies = Math.max(0, cap - existing);
      if (availableCopies > 0) actions.push({ kind: 'build', defense: key, name: spec.name, fromLevel: 0, toLevel: 1, availableCopies, perCopyDelta: spec.staticWeight[1], staticDelta: availableCopies * spec.staticWeight[1] });
    }
  }
  const existingFirecrackers = sum(inventory.firecrackerTower ?? {}) + (occupancy.firecrackerTower ?? 0);
  const mergeCount = Math.min(
    inventory.archerTower21 ?? 0,
    inventory.scattershot7 ?? 0,
    Math.max(0, (defenses.firecrackerTower.villageLimitByTownHall[townHall] ?? 0) - existingFirecrackers),
  );
  if (mergeCount > 0) {
    const perCopyDelta = defenses.firecrackerTower.staticWeight[1] - inputWeights.archerTower21 - inputWeights.scattershot7;
    if (perCopyDelta > 0) actions.push({ kind: 'merge', defense: 'firecrackerTower', name: defenses.firecrackerTower.name, fromLevel: 0, toLevel: 1, availableCopies: mergeCount, perCopyDelta, staticDelta: mergeCount * perCopyDelta });
  }
  actions.sort((a, b) => b.staticDelta - a.staticDelta || b.perCopyDelta - a.perCopyDelta || compareText(a.name, b.name) || a.fromLevel - b.fromLevel || compareText(a.kind, b.kind));
  return { actions };
}

/** Greedily plan up to five grouped next steps, recalculating legal inventory each turn. */
export function planLookahead({ townHall, inventory, pendingUpgrades = {}, occupancy = {}, maxSteps = 5 }) {
  const state = structuredClone(inventory);
  const occupied = structuredClone(occupancy);
  const existingPending = structuredClone(pendingUpgrades);
  const plan = [];
  let totalStaticDelta = 0;
  for (let index = 0; index < Math.min(5, Math.max(0, maxSteps)); index += 1) {
    const next = recommendUpgrades({ townHall, inventory: state, pendingUpgrades: existingPending, occupancy: occupied }).actions[0];
    if (!next) break;
    plan.push({ ...next, step: index + 1, totalAfter: totalStaticDelta + next.staticDelta });
    totalStaticDelta += next.staticDelta;
    if (next.kind === 'upgrade') {
      state[next.defense][next.fromLevel] -= next.availableCopies;
      state[next.defense][next.toLevel] = (state[next.defense][next.toLevel] ?? 0) + next.availableCopies;
    } else if (next.kind === 'build') {
      state[next.defense][next.toLevel] = (state[next.defense][next.toLevel] ?? 0) + next.availableCopies;
    } else if (next.kind === 'merge') {
      state.archerTower21 -= next.availableCopies;
      state.scattershot7 -= next.availableCopies;
      state.firecrackerTower[next.toLevel] = (state.firecrackerTower[next.toLevel] ?? 0) + next.availableCopies;
    }
  }
  return { steps: plan, totalStaticDelta };
}

/** Estimate visible-weight sensitivity around the entered measured anchor. */
export function visibleWeightRange(measuredWeight, staticDelta) {
  if (!Number.isSafeInteger(measuredWeight) || measuredWeight < 1 || measuredWeight > 10_000_000) throw new Error('Enter a whole-number measured weight from 1 to 10,000,000.');
  const low = Math.round((measuredWeight + staticDelta * 0.07) / 1000) * 1000;
  const high = Math.round((measuredWeight + staticDelta * 0.12) / 1000) * 1000;
  return { low: Math.min(low, high), high: Math.max(low, high) };
}

/** Sum exact catalog rows represented by an imported inventory, including declared merge inputs. */
export function coveredStaticWeight({ townHall, inventory }) {
  let total = 0;
  for (const [key, spec] of Object.entries(defenses)) {
    if (!Number.isSafeInteger(spec.villageLimitByTownHall[townHall])) continue;
    for (const [level, count] of Object.entries(inventory[key] ?? {})) total += count * spec.staticWeight[level];
  }
  total += (inventory.archerTower21 ?? 0) * inputWeights.archerTower21;
  total += (inventory.scattershot7 ?? 0) * inputWeights.scattershot7;
  if (!Number.isSafeInteger(total)) throw new Error('Covered static StrengthWeight total is outside the supported range.');
  return total;
}
