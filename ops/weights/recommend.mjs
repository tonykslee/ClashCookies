import { inputWeights, items, recommendationItems } from './weight-data.mjs';

/** Sum validated level counts for one defense, trap, or wall. */
const sum = (values) => Object.values(values ?? {}).reduce((total, count) => total + count, 0);
/** Compare string tie-breaks by code point, independent of browser locale. */
const compareText = (left, right) => (left === right ? 0 : left < right ? -1 : 1);
/** Return levels with a real selected StrengthWeight in ascending order. */
const levelsOf = (spec) => Object.keys(spec.staticWeight).map(Number).sort((a, b) => a - b);
/** Return the exact seconds attached to a transition. */
const durationTo = (spec, level) => spec.durationSeconds[level];

/** Return one grouped row per currently legal positive-gain defense, trap, or wall action. */
export function recommendUpgrades({ townHall, inventory, pendingUpgrades = {}, occupancy = {} }) {
  const actions = [];
  for (const spec of Object.values(recommendationItems)) {
    if ((spec.villageLimitByTownHall[townHall] ?? 0) <= 0) continue;
    const counts = inventory[spec.key] ?? {};
    for (const fromLevel of levelsOf(spec)) {
      const toLevel = fromLevel + 1;
      if (!Object.hasOwn(spec.staticWeight, toLevel)) continue;
      const required = spec.requiredTownHall[toLevel];
      if (Number.isSafeInteger(required) && required > townHall) continue;
      const availableCopies = Math.max(0, (counts[fromLevel] ?? 0) - (pendingUpgrades[spec.key]?.[fromLevel] ?? 0));
      if (!availableCopies) continue;
      const perCopyDelta = spec.staticWeight[toLevel] - spec.staticWeight[fromLevel];
      if (perCopyDelta <= 0) continue;
      actions.push(actionFor(spec, 'upgrade', fromLevel, toLevel, availableCopies, perCopyDelta));
    }
    if (spec.directBuildAllowed && townHall <= spec.buildMaxTownHall && spec.key !== 'buildersHut' && (spec.staticWeight[1] ?? 0) > 0) {
      const cap = spec.villageLimitByTownHall[townHall] ?? 0;
      const used = sum(counts) + (occupancy[spec.key] ?? 0);
      const availableCopies = Math.max(0, cap - used);
      if (availableCopies > 0 && (spec.requiredTownHall[1] ?? 0) <= townHall) {
        actions.push(actionFor(spec, 'build', 0, 1, availableCopies, spec.staticWeight[1]));
      }
    }
  }
  const mergeCount = availableMergeCount({ townHall, inventory, pendingUpgrades, occupancy });
  if (mergeCount > 0) {
    const perCopyDelta = items.firecrackerTower.staticWeight[1] - inputWeights.archerTower21 - inputWeights.scattershot7;
    if (perCopyDelta > 0) actions.push(actionFor(items.firecrackerTower, 'merge', 0, 1, mergeCount, perCopyDelta));
  }
  actions.sort(compareActions);
  return { actions };
}

/** Greedily plan up to five grouped weight-first actions, recalculating legal state after each. */
export function planLookahead({ townHall, inventory, pendingUpgrades = {}, occupancy = {}, maxSteps = 5 }) {
  const state = structuredClone(inventory);
  const occupied = structuredClone(occupancy);
  const existingPending = structuredClone(pendingUpgrades);
  const plan = [];
  let totalStaticDelta = 0;
  const maxGroups = Math.max(0, maxSteps);
  for (let index = 0; index < 200 && plan.length < maxGroups; index += 1) {
    const next = recommendUpgrades({ townHall, inventory: state, pendingUpgrades: existingPending, occupancy: occupied }).actions[0];
    if (!next) break;
    const oneCopy = { ...next, availableCopies: 1, staticDelta: next.perCopyDelta };
    const previous = plan.at(-1);
    totalStaticDelta += oneCopy.staticDelta;
    if (previous && previous.kind === oneCopy.kind && previous.defense === oneCopy.defense && previous.fromLevel === oneCopy.fromLevel && previous.toLevel === oneCopy.toLevel) {
      previous.availableCopies += 1;
      previous.staticDelta += oneCopy.staticDelta;
      previous.totalAfter = totalStaticDelta;
    } else plan.push({ ...oneCopy, step: plan.length + 1, staticBefore: totalStaticDelta - oneCopy.staticDelta, totalAfter: totalStaticDelta });
    if (next.kind === 'upgrade') {
      state[next.defense][next.fromLevel] -= 1;
      state[next.defense][next.toLevel] = (state[next.defense][next.toLevel] ?? 0) + 1;
    } else if (next.kind === 'build') {
      state[next.defense] ??= {};
      state[next.defense][next.toLevel] = (state[next.defense][next.toLevel] ?? 0) + 1;
    } else if (next.kind === 'merge') {
      state.archerTower ??= {};
      state.scattershot ??= {};
      state.archerTower[21] = (state.archerTower[21] ?? 0) - 1;
      state.scattershot[7] = (state.scattershot[7] ?? 0) - 1;
      state.firecrackerTower ??= {};
      state.firecrackerTower[next.toLevel] = (state.firecrackerTower[next.toLevel] ?? 0) + 1;
    }
  }
  return { steps: plan, totalStaticDelta };
}

/**
 * List each planned upgrade once. Equal gains make the plan alternate between items, so its steps can repeat.
 * A row counts every copy ready today. Copies the plan must first bring to that level get their own later row.
 */
export function planRows({ steps, actions, maxRows = 5 }) {
  const keyOf = (action) => `${action.kind}:${action.defense}:${action.fromLevel}`;
  const ready = new Map(actions.map((action) => [keyOf(action), action.availableCopies]));
  const planned = new Map();
  const rows = new Map();
  for (const step of steps) {
    const key = keyOf(step), readyCopies = ready.get(key) ?? 0;
    const total = (planned.get(key) ?? 0) + step.availableCopies;
    planned.set(key, total);
    if (readyCopies) rows.set(`${key}:ready`, { ...step, availableCopies: readyCopies });
    if (total > readyCopies) rows.set(`${key}:later`, { ...step, availableCopies: total - readyCopies });
  }
  let totalAfter = 0;
  return [...rows.values()].slice(0, maxRows).map((row, index) => {
    const staticDelta = row.perCopyDelta * row.availableCopies;
    totalAfter += staticDelta;
    return { ...row, step: index + 1, staticDelta, staticBefore: totalAfter - staticDelta, totalAfter };
  });
}

/** Find a bounded best-found earliest schedule to a requested static-gain threshold. */
export function planFastestToGoal({ townHall, inventory, pendingUpgrades = {}, occupancy = {}, activeBuilds = [], exportCapturedAt, builderCount, requiredStaticDelta, now = Date.now(), beamWidth = 96, maxExpansions = 6000, maxDepth = 180 }) {
  if (!Number.isSafeInteger(builderCount) || builderCount < 1 || builderCount > 12) return { status: 'unavailable', reason: 'Builder count is outside the supported range.' };
  if (!Number.isSafeInteger(requiredStaticDelta) || requiredStaticDelta < 0) throw new Error('Required static gain must be a nonnegative integer.');
  const active = activeBuilds.filter((entry) => !entry.extra).map((entry) => ({ ...entry, remaining: remainingFor(entry, exportCapturedAt, now) }));
  const occupied = active.reduce((total, entry) => total + entry.count, 0);
  if (occupied > builderCount) return { status: 'unavailable', reason: `${occupied} builders are active, more than the selected ${builderCount}.` };
  const seed = seedSchedule({ townHall, inventory, pendingUpgrades, occupancy, active, builderCount });
  if (requiredStaticDelta === 0) return { status: 'best-found', elapsedSeconds: 0, totalStaticDelta: 0, steps: [], explored: 1 };

  let beam = [seed];
  let explored = 1;
  let pruned = false;
  let best = seed.gain >= requiredStaticDelta ? reachingResult(seed, requiredStaticDelta) : null;
  for (let depth = 0; depth < maxDepth && beam.length && explored < maxExpansions && best?.elapsedSeconds !== 0; depth += 1) {
    const nextStates = [];
    for (const state of beam) {
      const options = scheduleOptions(state, townHall, state.occupancy);
      if (options.length > 32) pruned = true;
      for (const option of options.slice(0, 32)) {
        const candidate = scheduleAction(state, option);
        explored += 1;
        if (candidate.gain >= requiredStaticDelta) {
          const result = reachingResult(candidate, requiredStaticDelta);
          if (!best || result.elapsedSeconds < best.elapsedSeconds || (result.elapsedSeconds === best.elapsedSeconds && result.steps.length < best.steps.length)) best = result;
          // A reaching state can still be improved by another action that completes before
          // the active-build event which currently makes the state reach the goal.
          if (result.elapsedSeconds > 0 && candidate.steps.at(-1)?.finishSeconds < result.elapsedSeconds) nextStates.push(candidate);
        } else nextStates.push(candidate);
        if (best?.elapsedSeconds === 0) break;
        if (explored >= maxExpansions) { pruned = true; break; }
      }
      if (best?.elapsedSeconds === 0) break;
      if (explored >= maxExpansions) break;
    }
    const unique = new Map();
    for (const candidate of nextStates) {
      const key = scheduleFingerprint(candidate);
      const previous = unique.get(key);
      if (!previous || candidate.elapsed < previous.elapsed) unique.set(key, candidate);
    }
    beam = [...unique.values()].sort((a, b) => scheduleScore(a, requiredStaticDelta, builderCount) - scheduleScore(b, requiredStaticDelta, builderCount) || b.gain - a.gain || a.elapsed - b.elapsed).slice(0, beamWidth);
    if (unique.size > beamWidth) pruned = true;
  }
  if (beam.length && explored < maxExpansions) pruned = true;
  if (best) return { ...best, explored, search: 'bounded beam; best found, not proven optimal' };
  return { status: pruned ? 'bounded-unresolved' : 'unreachable', reason: pruned ? 'The bounded search did not find a reaching schedule; this is not proof of impossibility.' : 'No sequence from verified legal actions reaches the requested gain.', explored };
}

/** Visible war weight per StrengthWeight: the middle of the provisional 7% to 12% sensitivity. */
export const VISIBLE_PER_STATIC = 0.095;
/** Estimate visible weight after a static gain. Any positive gain shows as at least 1. */
export function estimateVisibleWeight(measuredWeight, staticDelta) {
  if (!Number.isSafeInteger(measuredWeight) || measuredWeight < 1 || measuredWeight > 10_000_000) throw new Error('Enter a whole-number measured weight from 1 to 10,000,000.');
  if (!Number.isFinite(staticDelta) || staticDelta < 0) throw new Error('Static gain must be a nonnegative number.');
  const gain = staticDelta === 0 ? 0 : Math.max(1, Math.round(staticDelta * VISIBLE_PER_STATIC));
  return { gain, after: measuredWeight + gain };
}

/** Sum exact selected static rows represented by the current defense, trap, and wall inventory. */
export function coveredStaticWeight({ townHall, inventory }) {
  let total = 0;
  for (const spec of Object.values(recommendationItems)) {
    if ((spec.villageLimitByTownHall[townHall] ?? 0) <= 0) continue;
    for (const [level, count] of Object.entries(inventory[spec.key] ?? {})) total += count * spec.staticWeight[level];
  }
  if (!Number.isSafeInteger(total)) throw new Error('Covered static StrengthWeight total is outside the supported range.');
  return total;
}

/** Create a one-copy action row with verified time and category fields. */
function actionFor(spec, kind, fromLevel, toLevel, availableCopies, perCopyDelta) {
  return { kind, defense: spec.key, name: spec.name, category: spec.category, fromLevel, toLevel, availableCopies, perCopyDelta, staticDelta: availableCopies * perCopyDelta, durationSeconds: durationTo(spec, toLevel) };
}
/** Sort one-copy gains first so a large group cannot outrank a larger individual upgrade. */
function compareActions(a, b) {
  return b.perCopyDelta - a.perCopyDelta || b.staticDelta - a.staticDelta || compareText(a.name, b.name) || a.fromLevel - b.fromLevel || compareText(a.kind, b.kind);
}
/** Calculate merge copies from verified level 21/7 source pieces and target capacity. */
function availableMergeCount({ townHall, inventory, pendingUpgrades = {}, occupancy = {} }) {
  const cap = items.firecrackerTower.villageLimitByTownHall[townHall] ?? 0;
  const current = sum(inventory.firecrackerTower) + (occupancy.firecrackerTower ?? 0);
  const archers = (inventory.archerTower?.[21] ?? 0) - (pendingUpgrades.archerTower?.[21] ?? 0);
  const scattershots = (inventory.scattershot?.[7] ?? 0) - (pendingUpgrades.scattershot?.[7] ?? 0);
  return Math.max(0, Math.min(archers, scattershots, cap - current));
}
/** Build one token per imported item copy, adding post-timer levels for active upgrades. */
function seedSchedule({ townHall, inventory, pendingUpgrades, occupancy, active, builderCount }) {
  let nextId = 0;
  const tokens = [];
  let initialGain = 0;
  const gainEvents = [];
  const scheduleOccupancy = structuredClone(occupancy);
  const activeByItemLevel = new Map();
  for (const entry of active) {
    if (entry.key && recommendationItems[entry.key] && entry.currentLevel === 0 && Number.isSafeInteger(entry.pendingLevel)) {
      const spec = recommendationItems[entry.key];
      for (let copy = 0; copy < entry.count; copy += 1) {
        tokens.push({ id: nextId++, key: entry.key, level: entry.pendingLevel, readyAt: entry.remaining });
        const gain = spec.staticWeight[entry.pendingLevel] ?? 0;
        if (gain > 0) { initialGain += gain; gainEvents.push({ at: entry.remaining, gain }); }
      }
      scheduleOccupancy[entry.key] = Math.max(0, (scheduleOccupancy[entry.key] ?? 0) - entry.count);
      continue;
    }
    if (!entry.key || !recommendationItems[entry.key] || !Number.isSafeInteger(entry.currentLevel) || !Number.isSafeInteger(entry.pendingLevel)) continue;
    const key = `${entry.key}:${entry.currentLevel}`;
    const list = activeByItemLevel.get(key) ?? [];
    list.push(entry);
    activeByItemLevel.set(key, list);
  }
  for (const spec of Object.values(recommendationItems)) {
    for (const [rawLevel, rawCount] of Object.entries(inventory[spec.key] ?? {})) {
      const level = Number(rawLevel);
      if (!rawCount) continue;
      let remainingPending = pendingUpgrades[spec.key]?.[rawLevel] ?? 0;
      const pendingRows = activeByItemLevel.get(`${spec.key}:${level}`) ?? [];
      for (const entry of pendingRows) {
        for (let copy = 0; copy < entry.count && remainingPending > 0; copy += 1, remainingPending -= 1) {
          const elapsed = entry.remaining;
          tokens.push({ id: nextId++, key: spec.key, level: entry.pendingLevel, readyAt: elapsed });
          if (spec.staticWeight[entry.pendingLevel] !== undefined && spec.staticWeight[level] !== undefined) {
            const gain = spec.staticWeight[entry.pendingLevel] - spec.staticWeight[level];
            if (gain > 0) { initialGain += gain; gainEvents.push({ at: elapsed, gain }); }
          }
        }
      }
      for (let copy = 0; copy < rawCount - (pendingUpgrades[spec.key]?.[rawLevel] ?? 0); copy += 1) tokens.push({ id: nextId++, key: spec.key, level, readyAt: 0 });
    }
  }
  const builderFree = active.flatMap((entry) => Array.from({ length: entry.count }, () => entry.remaining)).sort((a, b) => a - b);
  while (builderFree.length < builderCount) builderFree.push(0);
  return { tokens, builderFree, gain: initialGain, gainEvents, elapsed: Math.max(...builderFree, 0), steps: [], nextId, occupancy: scheduleOccupancy, initialInventory: structuredClone(inventory), townHall };
}
/** Create one representative candidate for every distinct legal transition from a state. */
function scheduleOptions(state, townHall, originalOccupancy) {
  const grouped = new Map();
  const add = (option) => {
    const key = `${option.kind}:${option.key}:${option.fromLevel}:${option.toLevel}:${option.otherId ?? ''}`;
    const previous = grouped.get(key);
    if (!previous || option.readyAt < previous.readyAt) grouped.set(key, option);
  };
  const totals = Object.fromEntries(Object.values(recommendationItems).map((spec) => [spec.key, (originalOccupancy[spec.key] ?? 0) + state.tokens.filter((token) => token.key === spec.key).length]));
  for (const token of state.tokens) {
    const spec = recommendationItems[token.key];
    const toLevel = token.level + 1;
    if (Object.hasOwn(spec.staticWeight, toLevel)) {
      const required = spec.requiredTownHall[toLevel];
      const delta = spec.staticWeight[toLevel] - spec.staticWeight[token.level];
      if ((!Number.isSafeInteger(required) || required <= townHall) && delta > 0) add({ kind: 'upgrade', key: token.key, tokenId: token.id, fromLevel: token.level, toLevel, readyAt: token.readyAt, perCopyDelta: delta, durationSeconds: durationTo(spec, toLevel) });
    }
    if (token.key === 'archerTower' && token.level === 21) {
      for (const other of state.tokens) if (other.key === 'scattershot' && other.level === 7) {
        const firecrackerSpec = items.firecrackerTower;
        const mergeDelta = firecrackerSpec.staticWeight[1] - inputWeights.archerTower21 - inputWeights.scattershot7;
        if (mergeDelta > 0 && totals.firecrackerTower < (firecrackerSpec.villageLimitByTownHall[townHall] ?? 0)) add({ kind: 'merge', key: 'firecrackerTower', tokenId: token.id, otherId: other.id, fromLevel: 0, toLevel: 1, readyAt: Math.max(token.readyAt, other.readyAt), perCopyDelta: mergeDelta, durationSeconds: durationTo(firecrackerSpec, 1) });
      }
    }
  }
  for (const spec of Object.values(recommendationItems)) {
    if (!spec.directBuildAllowed || townHall > spec.buildMaxTownHall || spec.key === 'buildersHut' || (spec.staticWeight[1] ?? 0) <= 0) continue;
    if (totals[spec.key] >= (spec.villageLimitByTownHall[townHall] ?? 0) || (spec.requiredTownHall[1] ?? 0) > townHall) continue;
    add({ kind: 'build', key: spec.key, fromLevel: 0, toLevel: 1, readyAt: 0, perCopyDelta: spec.staticWeight[1], durationSeconds: durationTo(spec, 1) });
  }
  return [...grouped.values()].sort((a, b) => actionPriority(a) - actionPriority(b) || b.perCopyDelta - a.perCopyDelta || compareText(a.key, b.key) || a.fromLevel - b.fromLevel);
}
/** Prioritize zero-time actions and then best gain per verified builder second. */
function actionPriority(action) { return action.durationSeconds === 0 ? 0 : action.durationSeconds / action.perCopyDelta; }
/** Assign one action to the earliest legal builder and move only its own copy. */
function scheduleAction(state, option) {
  const candidate = { ...state, tokens: state.tokens.map((token) => ({ ...token })), builderFree: [...state.builderFree], gainEvents: [...state.gainEvents], steps: [...state.steps] };
  let token = candidate.tokens.find((entry) => entry.id === option.tokenId);
  let other = option.otherId === undefined ? null : candidate.tokens.find((entry) => entry.id === option.otherId);
  const readyAt = Math.max(option.readyAt, token?.readyAt ?? 0, other?.readyAt ?? 0);
  let lane;
  let startSeconds = readyAt;
  lane = candidate.builderFree.reduce((best, freeAt, index) => Math.max(freeAt, readyAt) < Math.max(candidate.builderFree[best], readyAt) ? index : best, 0);
  startSeconds = Math.max(candidate.builderFree[lane], readyAt);
  const finishSeconds = startSeconds + option.durationSeconds;
  candidate.builderFree[lane] = finishSeconds;
  const spec = recommendationItems[option.key];
  const step = { kind: option.kind, defense: option.key, name: spec.name, category: spec.category, fromLevel: option.fromLevel, toLevel: option.toLevel, perCopyDelta: option.perCopyDelta, staticDelta: option.perCopyDelta, durationSeconds: option.durationSeconds, startSeconds, finishSeconds, builder: lane + 1, tokenId: option.tokenId };
  candidate.steps.push(step);
  candidate.gain += option.perCopyDelta;
  candidate.gainEvents.push({ at: finishSeconds, gain: option.perCopyDelta });
  candidate.elapsed = Math.max(...candidate.builderFree, finishSeconds, 0);
  if (option.kind === 'merge') {
    candidate.tokens = candidate.tokens.filter((entry) => entry.id !== option.tokenId && entry.id !== option.otherId);
    candidate.tokens.push({ id: candidate.nextId++, key: option.key, level: option.toLevel, readyAt: finishSeconds });
  } else if (option.kind === 'build') candidate.tokens.push({ id: candidate.nextId++, key: option.key, level: option.toLevel, readyAt: finishSeconds });
  else if (token) { token.level = option.toLevel; token.readyAt = finishSeconds; }
  return candidate;
}
/** Avoid duplicate beam states that differ only by indistinguishable copy order. */
function scheduleFingerprint(state) {
  const tokens = state.tokens.map(({ key, level, readyAt }) => `${key}:${level}:${readyAt}`).sort().join('|');
  const events = state.gainEvents.map(({ at, gain }) => `${at}:${gain}`).sort().join(',');
  return `${tokens}#${[...state.builderFree].sort((a, b) => a - b).join(',')}#${events}`;
}
/** Rank beam states by elapsed time plus a deliberately optimistic residual bound. */
function scheduleScore(state, required, builders) {
  const remaining = Math.max(0, required - state.gain);
  const efficiency = Math.max(...Object.values(recommendationItems).flatMap((spec) => levelsOf(spec).map((level) => {
    const next = level + 1;
    if (!spec.staticWeight[next]) return 0;
    const delta = spec.staticWeight[next] - spec.staticWeight[level];
    const seconds = durationTo(spec, next);
    return delta > 0 && seconds > 0 ? delta / seconds : 0;
  })), 0);
  const earliestLane = Math.min(...state.builderFree);
  return earliestLane + (efficiency ? remaining / (efficiency * Math.max(1, builders)) : remaining * 1_000_000);
}
/** Return the earliest known completion time at which cumulative projected gain reaches the goal. */
function thresholdTime(events, required) {
  let gained = 0;
  for (const event of [...events].sort((a, b) => a.at - b.at || b.gain - a.gain)) {
    gained += event.gain;
    if (gained >= required) return event.at;
  }
  return Infinity;
}
/** Convert a reached candidate to the first event that actually clears the requested threshold. */
function reachingResult(state, required) {
  const elapsedSeconds = thresholdTime(state.gainEvents, required);
  const totalStaticDelta = state.gainEvents.reduce((total, event) => total + (event.at <= elapsedSeconds ? event.gain : 0), 0);
  const steps = state.steps.filter((step) => step.finishSeconds <= elapsedSeconds);
  return { status: 'best-found', elapsedSeconds, totalStaticDelta, steps, explored: 1 };
}
/** Rebase seconds remaining at import time to the current scheduling instant. */
function remainingFor(build, exportCapturedAt, now) {
  if (!Number.isSafeInteger(build.timerValue) || build.timerValue < 0) return 0;
  const captured = Date.parse(exportCapturedAt);
  return Number.isFinite(captured) ? Math.max(0, build.timerValue - Math.floor((now - captured) / 1000)) : build.timerValue;
}
