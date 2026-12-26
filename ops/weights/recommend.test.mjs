import test from 'node:test';
import assert from 'node:assert/strict';
import { estimateVisibleWeight, planFastestToGoal, planLookahead, planRows, recommendUpgrades } from './recommend.mjs';
import { recommendationItems } from './weight-data.mjs';

const inventory = (overrides = {}) => ({
  airDefense: { 14: 0, 15: 0, 16: 0, 17: 0 },
  hiddenTesla: { 15: 0, 16: 0, 17: 0, 18: 0 },
  xBow: { 11: 0, 12: 0, 13: 0, 14: 0 },
  multiArcherTower: { 2: 0, 3: 0, 4: 0, 5: 0 },
  multiGearTower: { 1: 0, 2: 0, 3: 0, 4: 0 },
  ricochetCannon: { 2: 0, 3: 0, 4: 0, 5: 0 },
  buildersHut: { 6: 0, 7: 0, 8: 0, 9: 0 },
  spikyTower: { 1: 0, 2: 0 },
  firecrackerTower: { 1: 0, 2: 0 },
  ...overrides,
});
const noUnusedPlacementSlots = (townHall = 19) => Object.fromEntries(Object.values(recommendationItems).map((spec) => [spec.key, spec.villageLimitByTownHall[townHall] ?? 0]));

test('groups identical available upgrades and never recommends an empty next level', () => {
  const result = recommendUpgrades({
    townHall: 19,
    inventory: inventory({ buildersHut: { 6: 5, 7: 0, 8: 0, 9: 0 }, spikyTower: { 1: 0, 2: 2 } }),
    pendingUpgrades: {},
    occupancy: {},
  });
  const first = result.actions.find((action) => action.defense === 'buildersHut');
  assert.deepEqual(
    { from: first.fromLevel, to: first.toLevel, copies: first.availableCopies, perCopy: first.perCopyDelta, total: first.staticDelta },
    { from: 6, to: 7, copies: 5, perCopy: 500, total: 2500 },
  );
  assert.equal(result.actions.some((action) => action.defense === 'buildersHut' && action.fromLevel === 7), false);
});

test('recommends a legal Spiky Tower level-one build but never a direct Firecracker placement', () => {
  const occupancy = noUnusedPlacementSlots();
  occupancy.spikyTower = 0;
  occupancy.firecrackerTower = 0;
  const actions = recommendUpgrades({ townHall: 19, inventory: inventory(), occupancy }).actions;
  assert.equal(actions.some((action) => action.kind === 'build' && action.defense === 'spikyTower' && action.toLevel === 1), true);
  assert.equal(actions.some((action) => action.defense === 'firecrackerTower'), false, 'Firecracker still requires a verified merge pair');
});

test('never invents direct level-one builds for merged structures or Eagle after TH16', () => {
  const occupancy = noUnusedPlacementSlots(19);
  for (const key of ['multiArcherTower', 'ricochetCannon', 'multiGearTower', 'superWizardTower', 'eagleArtillery']) occupancy[key] = 0;
  const th19 = recommendUpgrades({ townHall: 19, inventory: inventory(), occupancy }).actions;
  for (const key of ['multiArcherTower', 'ricochetCannon', 'multiGearTower', 'superWizardTower', 'eagleArtillery']) {
    assert.equal(th19.some((action) => action.kind === 'build' && action.defense === key), false, `${key} must not be built directly`);
  }
  occupancy.eagleArtillery = 0;
  const th16 = recommendUpgrades({ townHall: 16, inventory: inventory(), occupancy }).actions;
  assert.equal(th16.some((action) => action.kind === 'build' && action.defense === 'eagleArtillery'), true);
});

test('permits sourced ordinary defense and trap placements within selected TH caps', () => {
  const occupancy = noUnusedPlacementSlots(19);
  occupancy.airDefense = 0;
  occupancy.bomb = 0;
  const actions = recommendUpgrades({ townHall: 19, inventory: inventory(), occupancy }).actions;
  assert.ok(actions.some((action) => action.kind === 'build' && action.defense === 'airDefense' && action.toLevel === 1));
  assert.ok(actions.some((action) => action.kind === 'build' && action.defense === 'bomb' && action.toLevel === 1));
});

test('does not recommend actions above a low Town Hall and preserves legal high-TH upgrades', () => {
  const low = recommendUpgrades({ townHall: 1, inventory: inventory({ cannon: { 1: 1, 2: 0 }, buildersHut: { 1: 5 } }) }).actions;
  assert.equal(low.length, 0);
  const high = recommendUpgrades({
    townHall: 18,
    inventory: inventory({ cannon: { 19: 1, 20: 0, 21: 0 }, airDefense: { 15: 1, 16: 0, 17: 0 } }),
    occupancy: noUnusedPlacementSlots(18),
  }).actions;
  assert.ok(high.some((action) => action.defense === 'cannon' && action.fromLevel === 19 && action.toLevel === 20));
  assert.equal(high.some((action) => action.defense === 'airDefense' && action.fromLevel === 16), false, 'TH19-only level is not offered at TH18');
});

test('ranks by per-copy gain before grouped copy count and sorts ties deterministically', () => {
  const occupancy = noUnusedPlacementSlots();
  occupancy.buildersHut = 0;
  occupancy.spikyTower = 0;
  const args = {
    townHall: 19,
    inventory: inventory({ buildersHut: { 6: 5, 7: 1, 8: 0, 9: 0 }, spikyTower: { 1: 2, 2: 0 } }),
    pendingUpgrades: {},
    occupancy,
  };
  const first = recommendUpgrades(args).actions;
  const second = recommendUpgrades(args).actions;
  assert.deepEqual(first, second);
  assert.equal(first[0].defense, 'spikyTower', 'the 1,000 gain per copy outranks five 500 gain hut copies');
  assert.equal(first[1].defense, 'buildersHut');
  assert.equal(first.some((action) => action.defense === 'buildersHut' && action.fromLevel === 7), true);
});

test('fastest goal schedule uses concurrent builders, dependencies, active timers and verified durations', () => {
  const occupancy = noUnusedPlacementSlots();
  occupancy.cannon = 5;
  occupancy.spikyTower = 1;
  const args = {
    townHall: 19,
    inventory: inventory({ cannon: { 19: 2, 20: 0, 21: 0 }, spikyTower: { 1: 1, 2: 0 } }),
    pendingUpgrades: {},
    occupancy,
    activeBuilds: [],
    requiredStaticDelta: 250,
  };
  const one = planFastestToGoal({ ...args, builderCount: 1 });
  const two = planFastestToGoal({ ...args, builderCount: 2 });
  assert.equal(one.status, 'best-found');
  assert.equal(two.status, 'best-found');
  assert.ok(two.elapsedSeconds < one.elapsedSeconds);
  assert.ok(two.steps.some((step) => step.fromLevel === 19 && step.toLevel === 20));
  assert.ok(two.steps.some((step) => step.fromLevel === 20 && step.toLevel === 21));
  const dependent = two.steps.find((step) => step.fromLevel === 20);
  const predecessor = two.steps.find((step) => step.fromLevel === 19 && step.tokenId === dependent.tokenId);
  assert.ok(dependent.startSeconds >= predecessor.finishSeconds);
  const builderResults = Array.from({ length: 5 }, (_, index) => planFastestToGoal({ ...args, builderCount: index + 1 }));
  assert.ok(builderResults.every((result) => result.status === 'best-found'));
  assert.ok(builderResults.every((result, index) => index === 0 || result.elapsedSeconds <= builderResults[index - 1].elapsedSeconds));
  const impossibleCount = planFastestToGoal({
    ...args, builderCount: 1, activeBuilds: [{ name: 'Unknown building', timerValue: 3600, count: 2, extra: false }],
    exportCapturedAt: '2026-12-24T18:00:00.000Z',
  });
  assert.equal(impossibleCount.status, 'unavailable', 'a hypothetical builder count below occupied active builders is unavailable');
  const activeConstruction = planFastestToGoal({
    townHall: 19, inventory: inventory(), occupancy: { spikyTower: 1 }, builderCount: 1, requiredStaticDelta: 24000,
    activeBuilds: [{ key: 'spikyTower', currentLevel: 0, pendingLevel: 1, timerValue: 3600, count: 1, extra: false }],
    exportCapturedAt: '2026-12-24T18:00:00.000Z', now: Date.parse('2026-12-24T18:00:00.000Z'),
  });
  assert.equal(activeConstruction.status, 'best-found');
  assert.equal(activeConstruction.elapsedSeconds, 3600);
  assert.equal(activeConstruction.totalStaticDelta, 24000, 'ongoing level-one construction is credited only after its known timer');
});

test('fastest goal uses the first completion event that reaches the threshold, not unrelated builder timers', () => {
  const occupancy = noUnusedPlacementSlots(19);
  occupancy.wall = 1;
  const inventoryWithActive = inventory({ wall: { 1: 1, 2: 0 }, multiArcherTower: { 4: 1, 5: 0 } });
  const activeBuilds = [{ key: 'multiArcherTower', currentLevel: 4, pendingLevel: 5, timerValue: 1_253_151, count: 1, extra: false }];
  const exportCapturedAt = '2026-12-24T18:00:00.000Z';
  const now = Date.parse(exportCapturedAt);
  const pendingUpgrades = { multiArcherTower: { 4: 1 } };
  const oneBuilder = planFastestToGoal({ townHall: 19, inventory: inventoryWithActive, pendingUpgrades, occupancy, activeBuilds, exportCapturedAt, now, builderCount: 1, requiredStaticDelta: 1 });
  const twoBuilders = planFastestToGoal({ townHall: 19, inventory: inventoryWithActive, pendingUpgrades, occupancy, activeBuilds, exportCapturedAt, now, builderCount: 2, requiredStaticDelta: 1 });
  assert.equal(oneBuilder.elapsedSeconds, 1_253_151, 'the wall waits for the sole occupied builder');
  assert.equal(twoBuilders.elapsedSeconds, 0, 'a free lane can complete the zero-time wall immediately');
  assert.equal(twoBuilders.steps[0].defense, 'wall');
});

test('active-only goal uses the earliest sufficient subset and does not double-count pending gains', () => {
  const inventoryWithActive = inventory({ multiArcherTower: { 4: 1, 5: 0 }, spikyTower: { 1: 1, 2: 0 } });
  const activeBuilds = [
    { key: 'multiArcherTower', currentLevel: 4, pendingLevel: 5, timerValue: 500, count: 1, extra: false },
    { key: 'spikyTower', currentLevel: 1, pendingLevel: 2, timerValue: 900, count: 1, extra: false },
    { name: 'Unknown unrelated build', timerValue: 50_000, count: 1, extra: false },
  ];
  const result = planFastestToGoal({
    townHall: 19, inventory: inventoryWithActive, pendingUpgrades: { multiArcherTower: { 4: 1 }, spikyTower: { 1: 1 } }, occupancy: noUnusedPlacementSlots(19), activeBuilds,
    exportCapturedAt: '2026-12-24T18:00:00.000Z', now: Date.parse('2026-12-24T18:00:00.000Z'),
    builderCount: 3, requiredStaticDelta: 100,
  });
  assert.equal(result.status, 'best-found');
  assert.equal(result.elapsedSeconds, 500, 'the first active completion already exceeds the threshold');
  assert.equal(result.totalStaticDelta, 1_500, 'only the active gain completed at the threshold is included');
  assert.deepEqual(result.steps, []);
});

test('goal result includes all simultaneous completions at the threshold time', () => {
  const inventoryWithActive = inventory({ multiArcherTower: { 4: 2, 5: 0 } });
  const result = planFastestToGoal({
    townHall: 19, inventory: inventoryWithActive, pendingUpgrades: { multiArcherTower: { 4: 2 } },
    occupancy: noUnusedPlacementSlots(19), activeBuilds: [{ key: 'multiArcherTower', currentLevel: 4, pendingLevel: 5, timerValue: 900, count: 2, extra: false }],
    exportCapturedAt: '2026-12-24T18:00:00.000Z', now: Date.parse('2026-12-24T18:00:00.000Z'),
    builderCount: 2, requiredStaticDelta: 100,
  });
  assert.equal(result.elapsedSeconds, 900);
  assert.equal(result.totalStaticDelta, 3_000, 'both gains completing together are included');
});

test('active-only result remains a candidate while two faster concurrent upgrades are explored', () => {
  const inventoryWithActive = inventory({ multiArcherTower: { 4: 1, 5: 0 }, xBow: { 13: 2, 14: 0 } });
  const result = planFastestToGoal({
    townHall: 19, inventory: inventoryWithActive, pendingUpgrades: { multiArcherTower: { 4: 1 } },
    occupancy: noUnusedPlacementSlots(19), activeBuilds: [{ key: 'multiArcherTower', currentLevel: 4, pendingLevel: 5, timerValue: 1_728_000, count: 1, extra: false }],
    exportCapturedAt: '2026-12-24T18:00:00.000Z', now: Date.parse('2026-12-24T18:00:00.000Z'),
    builderCount: 3, requiredStaticDelta: 1_500,
  });
  assert.equal(result.status, 'best-found');
  assert.equal(result.elapsedSeconds, 1_209_600, 'two X-Bow upgrades clear the goal at 14 days, before the active 20-day completion');
  assert.equal(result.totalStaticDelta, 1_600, 'both 800-point X-Bow gains count; the unrelated 20-day active gain does not');
  assert.deepEqual(result.steps.map(({ defense, fromLevel, toLevel }) => ({ defense, fromLevel, toLevel })), [
    { defense: 'xBow', fromLevel: 13, toLevel: 14 },
    { defense: 'xBow', fromLevel: 13, toLevel: 14 },
  ]);
});

test('a planned Firecracker merge consumes inputs and does not reopen their placements', () => {
  const occupancy = noUnusedPlacementSlots(19);
  occupancy.archerTower = 0;
  occupancy.scattershot = 0;
  occupancy.firecrackerTower = 0;
  const result = planLookahead({
    townHall: 19,
    inventory: inventory({ archerTower: { 21: 1 }, scattershot: { 7: 1 } }),
    occupancy,
    maxSteps: 5,
  });
  assert.equal(result.steps[0].kind, 'merge');
  assert.equal(result.steps[0].defense, 'firecrackerTower');
  assert.equal(result.steps.some((step) => step.kind === 'build' && ['archerTower', 'scattershot'].includes(step.defense)), false);
});

test('lookahead re-ranks after one copy and groups only identical consecutive next actions', () => {
  const result = planLookahead({
    townHall: 19,
    inventory: inventory({ infernoTower: { 2: 2, 3: 0, 4: 0, 5: 0 } }),
    occupancy: noUnusedPlacementSlots(),
  });
  assert.deepEqual(result.steps.slice(0, 2).map(({ name, fromLevel, toLevel, availableCopies, step }) => ({ name, fromLevel, toLevel, availableCopies, step })), [
    { name: 'Inferno Tower', fromLevel: 2, toLevel: 3, availableCopies: 1, step: 1 },
    { name: 'Inferno Tower', fromLevel: 3, toLevel: 4, availableCopies: 1, step: 2 },
  ]);
  assert.equal(recommendUpgrades({ townHall: 19, inventory: inventory({ infernoTower: { 2: 2, 3: 0, 4: 0, 5: 0 } }) }).actions.some(({ defense, fromLevel }) => defense === 'infernoTower' && fromLevel === 3), false);
});

test('five grouped lookahead steps show all identical huts then their newly eligible next level', () => {
  const occupancy = noUnusedPlacementSlots(19);
  occupancy.buildersHut = 0;
  const result = planLookahead({
    townHall: 19,
    inventory: inventory({ buildersHut: { 1: 5, 2: 0, 3: 0, 4: 0, 5: 0, 6: 0, 7: 0, 8: 0, 9: 0 } }),
    occupancy,
  });
  assert.deepEqual(result.steps.slice(0, 2).map(({ defense, fromLevel, toLevel, availableCopies, step }) => ({ defense, fromLevel, toLevel, availableCopies, step })), [
    { defense: 'buildersHut', fromLevel: 1, toLevel: 2, availableCopies: 5, step: 1 },
    { defense: 'buildersHut', fromLevel: 2, toLevel: 3, availableCopies: 5, step: 2 },
  ]);
});

test('zero-duration upgrades still wait for an available builder lane', () => {
  const result = planFastestToGoal({
    townHall: 19,
    inventory: inventory({ wall: { 1: 1, 2: 0, 3: 0 } }),
    occupancy: noUnusedPlacementSlots(19),
    builderCount: 1,
    requiredStaticDelta: 1,
    activeBuilds: [{ name: 'Cannon', timerValue: 600, count: 1, extra: false }],
    exportCapturedAt: '2026-12-24T18:00:00.000Z', now: Date.parse('2026-12-24T18:00:00.000Z'),
  });
  assert.equal(result.status, 'best-found');
  assert.equal(result.elapsedSeconds, 600);
  assert.equal(result.steps[0].startSeconds, 600);
  assert.equal(result.steps[0].builder, 1);
});

test('active rows occupying multiple builders reserve one lane per copy', () => {
  const result = planFastestToGoal({
    townHall: 19, inventory: inventory({ wall: { 1: 1, 2: 0 } }), occupancy: noUnusedPlacementSlots(19),
    builderCount: 2, requiredStaticDelta: 1,
    activeBuilds: [{ name: 'Cannon', timerValue: 600, count: 2, extra: false }],
    exportCapturedAt: '2026-12-24T18:00:00.000Z', now: Date.parse('2026-12-24T18:00:00.000Z'),
  });
  assert.equal(result.status, 'best-found');
  assert.equal(result.elapsedSeconds, 600);
  assert.equal(result.steps[0].startSeconds, 600);
});

test('lookahead keeps imported active copies unavailable while grouping idle copies', () => {
  const result = planLookahead({
    townHall: 19,
    inventory: inventory({ infernoTower: { 2: 3, 3: 0, 4: 0, 5: 0 } }),
    pendingUpgrades: { infernoTower: { 2: 2 } },
    occupancy: noUnusedPlacementSlots(),
  });
  assert.equal(result.steps[0].defense, 'infernoTower');
  assert.equal(result.steps[0].fromLevel, 2);
  assert.equal(result.steps[0].availableCopies, 1);
  assert.equal(result.steps[1].fromLevel, 3);
  assert.equal(result.steps[1].availableCopies, 1);
});

/** Rows the page shows for one village. */
function rowsFor(village) {
  return planRows({ steps: planLookahead({ ...village, maxSteps: 200 }).steps, actions: recommendUpgrades(village).actions });
}

test('equal gains that alternate in the plan are listed once with every ready copy', () => {
  const village = { townHall: 19, inventory: inventory({ ricochetCannon: { 4: 3 }, spikyTower: { 1: 2 }, firecrackerTower: { 1: 1 } }), occupancy: noUnusedPlacementSlots(19) };
  const upgrade = ({ defense, toLevel }) => `${defense}:${toLevel}`;
  const steps = planLookahead(village).steps.map(upgrade);
  assert.ok(new Set(steps).size < steps.length, 'the plan itself still alternates between equal gains');
  const rows = rowsFor(village);
  assert.equal(new Set(rows.map(upgrade)).size, rows.length, 'no upgrade is listed twice');
  assert.deepEqual(rows.slice(0, 3).map((row) => [upgrade(row), row.availableCopies, row.staticDelta]), [
    ['ricochetCannon:5', 3, 3000], ['spikyTower:2', 2, 2000], ['firecrackerTower:2', 1, 1000],
  ]);
  assert.deepEqual(rows.slice(0, 3).map(({ step, staticBefore, totalAfter }) => [step, staticBefore, totalAfter]), [[1, 0, 3000], [2, 3000, 5000], [3, 5000, 6000]]);
});

test('copies that must reach a level first stay in a later row than that level', () => {
  const rows = rowsFor({ townHall: 19, inventory: inventory({ buildersHut: { 1: 5 } }), occupancy: { ...noUnusedPlacementSlots(19), buildersHut: 0 } });
  assert.deepEqual(rows.slice(0, 2).map(({ fromLevel, toLevel, availableCopies }) => [fromLevel, toLevel, availableCopies]), [[1, 2, 5], [2, 3, 5]]);
  const mixed = rowsFor({ townHall: 19, inventory: inventory({ ricochetCannon: { 3: 1, 4: 2 } }), occupancy: noUnusedPlacementSlots(19) })
    .filter(({ defense }) => defense === 'ricochetCannon').map(({ toLevel, availableCopies }) => [toLevel, availableCopies]);
  const next = mixed.findIndex(([level]) => level === 4);
  assert.deepEqual(mixed[0], [5, 2], 'only the two level 4 copies are ready today');
  assert.ok(next > 0 && mixed.slice(next).some(([level, copies]) => level === 5 && copies === 1), 'the third copy follows its own level 4 upgrade');
});

test('visible weight is one estimate at the middle rate and never hides a positive gain', () => {
  assert.deepEqual(estimateVisibleWeight(177000, 1000), { gain: 95, after: 177095 });
  assert.deepEqual(estimateVisibleWeight(177000, 0), { gain: 0, after: 177000 });
  assert.equal(estimateVisibleWeight(177000, 1).gain, 1);
  assert.throws(() => estimateVisibleWeight(0, 1000), /whole-number measured weight/);
});
