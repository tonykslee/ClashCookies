import test from 'node:test';
import assert from 'node:assert/strict';
import { simulateScenario, provisionalRange } from './model.mjs';
import { defenses } from './weight-data.mjs';

test('models two Spiky Towers and each level upgrade with exact static deltas', () => {
  const result = simulateScenario({ townHall: 19, inventory: {}, actions: [
    { kind: 'build', defense: 'spikyTower', level: 1, count: 2 },
    { kind: 'upgrade', defense: 'spikyTower', fromLevel: 1, toLevel: 2, count: 1 },
  ] });
  assert.equal(result.staticDelta, 49_000);
  assert.deepEqual(result.inventory.spikyTower, { 1: 1, 2: 1 });
  assert.deepEqual(result.breakdown.map((row) => row.delta), [48_000, 1_000]);
});

test('merges only max level inputs and reports the net static change', () => {
  const result = simulateScenario({
    townHall: 19,
    inventory: { archerTower21: 1, scattershot7: 1 },
    actions: [{ kind: 'mergeFirecracker', count: 1 }],
  });
  assert.equal(result.staticDelta, 4_573);
  assert.deepEqual(result.inventory.firecrackerTower, { 1: 1, 2: 0 });
  assert.equal(result.inventory.archerTower21, 0);
  assert.equal(result.inventory.scattershot7, 0);
});

test('upgrades a Firecracker only after a valid merge creates the starting copy', () => {
  const result = simulateScenario({ townHall: 19, inventory: { archerTower21: 1, scattershot7: 1 }, actions: [
    { kind: 'mergeFirecracker', count: 1 },
    { kind: 'upgrade', defense: 'firecrackerTower', fromLevel: 1, toLevel: 2, count: 1 },
  ] });
  assert.equal(result.staticDelta, 5_573);
  assert.deepEqual(result.inventory.firecrackerTower, { 1: 0, 2: 1 });
});

test('rejects excess builds, missing inputs, downgrades, TH lock and reused inventory', () => {
  const invalid = [
    { townHall: 19, inventory: {}, actions: [{ kind: 'build', defense: 'spikyTower', level: 1, count: 3 }] },
    { townHall: 19, inventory: { archerTower21: 1 }, actions: [{ kind: 'mergeFirecracker', count: 1 }] },
    { townHall: 18, inventory: {}, actions: [{ kind: 'build', defense: 'spikyTower', level: 1, count: 1 }] },
    { townHall: 19, inventory: { spikyTower: { 1: 1 } }, actions: [{ kind: 'upgrade', defense: 'spikyTower', fromLevel: 1, toLevel: 2, count: 2 }] },
    { townHall: 19, inventory: { spikyTower: { 2: 1 } }, actions: [{ kind: 'upgrade', defense: 'spikyTower', fromLevel: 2, toLevel: 1, count: 1 }] },
    { townHall: 19, inventory: { spikyTower: { 1: 2, 2: 1 } }, actions: [{ kind: 'upgrade', defense: 'spikyTower', fromLevel: 2, toLevel: 2, count: 1 }] },
    { townHall: 19, inventory: { archerTower21: 1, scattershot7: 1 }, actions: [
      { kind: 'mergeFirecracker', count: 1 },
      { kind: 'mergeFirecracker', count: 1 },
    ] },
  ];
  for (const scenario of invalid) assert.throws(() => simulateScenario(scenario));
});

test('never treats missing or unsupported weights as zero', () => {
  assert.throws(() => simulateScenario({ townHall: 19, inventory: { guardianShrine: 1 }, actions: [] }));
  assert.throws(() => simulateScenario({ townHall: 19, inventory: {}, actions: [{ kind: 'build', defense: 'guardianShrine', level: 1, count: 1 }] }));
});

test('uses declared inventory for a multi-step scenario and blocks copy reuse', () => {
  const result = simulateScenario({ townHall: 19, inventory: { spikyTower: { 1: 1 } }, actions: [
    { kind: 'upgrade', defense: 'spikyTower', fromLevel: 1, toLevel: 2, count: 1 },
  ] });
  assert.equal(result.staticDelta, 1_000);
  assert.deepEqual(result.inventory.spikyTower, { 1: 0, 2: 1 });
});

test('rejects over-cap starting inventory before an otherwise valid upgrade', () => {
  assert.throws(() => simulateScenario({ townHall: 19, inventory: { spikyTower: { 1: 2, 2: 1 } }, actions: [
    { kind: 'upgrade', defense: 'spikyTower', fromLevel: 1, toLevel: 2, count: 1 },
  ] }), /starting Spiky Tower count exceeds/);
});

test('Firecracker is merge-only and uses its existing copy limit across merges', () => {
  assert.throws(() => simulateScenario({ townHall: 19, inventory: {}, actions: [
    { kind: 'build', defense: 'firecrackerTower', level: 1, count: 1 },
  ] }), /merge-only/);
  assert.throws(() => simulateScenario({ townHall: 19, inventory: {
    firecrackerTower: { 1: 1 }, archerTower21: 2, scattershot7: 2,
  }, actions: [{ kind: 'mergeFirecracker', count: 2 }] }), /limit is 2/);
  assert.throws(() => simulateScenario({ townHall: 19, inventory: {
    firecrackerTower: { 1: 2 }, archerTower21: 1, scattershot7: 1,
  }, actions: [{ kind: 'mergeFirecracker', count: 1 }] }), /limit is 2/);
  assert.throws(() => simulateScenario({ townHall: 19, inventory: {}, actions: [
    { kind: 'build', defense: 'airDefense', level: 1, count: 1 },
  ] }), /Direct builds for Air Defense are unavailable/);
});

test('data-driven upgrades work for verified TH17, TH18, and TH19 defenses', () => {
  const result = simulateScenario({ townHall: 18, inventory: { airDefense: { 14: 1 } }, actions: [
    { kind: 'upgrade', defense: 'airDefense', fromLevel: 14, toLevel: 15, count: 1 },
  ] });
  assert.equal(result.staticDelta, 319);
  assert.equal(result.inventory.airDefense[15], 1);
  assert.throws(() => simulateScenario({ townHall: 17, inventory: { airDefense: { 15: 1 } }, actions: [
    { kind: 'upgrade', defense: 'airDefense', fromLevel: 15, toLevel: 16, count: 1 },
  ] }), /Town Hall 18/);
});

test('rejects blank-like, unsafe, or excessive count arithmetic through the model boundary', () => {
  assert.throws(() => simulateScenario({ townHall: 19, inventory: {}, actions: [null] }), /Action 1 is invalid/);
  for (const count of [NaN, 1.5, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => simulateScenario({ townHall: 19, inventory: { spikyTower: { 1: count } }, actions: [
      { kind: 'upgrade', defense: 'spikyTower', fromLevel: 1, toLevel: 2, count: 1 },
    ] }));
  }
});

test('allows an unchanged visible baseline exactly and bounds it', () => {
  const unchanged = simulateScenario({ townHall: 19, inventory: {}, actions: [{ kind: 'noChange' }] });
  assert.equal(unchanged.staticDelta, 0);
  assert.deepEqual(provisionalRange(1_450_000, 0), { low: 1_450_000, high: 1_450_000 });
  assert.throws(() => provisionalRange(0, 0));
  assert.throws(() => provisionalRange(Number.MAX_SAFE_INTEGER, 0));
});

test('catalog covers the seven updated TH19 defenses with data-driven adjacent-TH caps', () => {
  const expected = ['airDefense', 'hiddenTesla', 'xBow', 'multiArcherTower', 'multiGearTower', 'ricochetCannon', 'buildersHut'];
  for (const key of expected) {
    assert.equal(defenses[key].actionPolicy, 'upgrade-existing');
    assert.equal(defenses[key].villageLimitByTownHall[19] > 0, true);
    assert.equal(Math.max(...Object.values(defenses[key].requiredTownHall)), 19);
  }
  assert.equal(defenses.airDefense.villageLimitByTownHall[18], 4);
  assert.equal(defenses.airDefense.villageLimitByTownHall[19], 5);
  assert.equal(defenses.multiGearTower.villageLimitByTownHall[17], 1);
  const result = simulateScenario({ townHall: 17, inventory: { multiGearTower: { 1: 1 } }, actions: [
    { kind: 'upgrade', defense: 'multiGearTower', fromLevel: 1, toLevel: 2, count: 1 },
  ] });
  assert.equal(result.staticDelta, 2_000);
  assert.throws(() => simulateScenario({ townHall: 18, inventory: { airDefense: { 14: 3, 15: 2 } }, actions: [
    { kind: 'upgrade', defense: 'airDefense', fromLevel: 14, toLevel: 15, count: 1 },
  ] }), /starting Air Defense count exceeds/);
});

test('reserved imported occupancy blocks extra builds and Firecracker merges without weighting unknown levels', () => {
  assert.throws(() => simulateScenario({
    townHall: 19,
    inventory: { spikyTower: { 1: 0, 2: 0 } },
    occupancy: { spikyTower: 2 },
    actions: [{ kind: 'build', defense: 'spikyTower', level: 1, count: 1 }],
  }), /verified Spiky Tower village limit/);
  assert.throws(() => simulateScenario({
    townHall: 19,
    inventory: { firecrackerTower: { 1: 0, 2: 0 }, archerTower21: 1, scattershot7: 1 },
    occupancy: { firecrackerTower: 2 },
    actions: [{ kind: 'mergeFirecracker', count: 1 }],
  }), /verified Firecracker Tower village limit/);
  const unchanged = simulateScenario({
    townHall: 19,
    inventory: { spikyTower: { 1: 0, 2: 0 } },
    occupancy: { spikyTower: 1 },
    actions: [{ kind: 'noChange' }],
  });
  assert.equal(unchanged.staticDelta, 0, 'unmodeled occupancy reserves cap without inventing static weight');
});

test('reports exact net changes for each supported TH19 defense upgrade', () => {
  const cases = [
    ['airDefense', 16, 17, 350],
    ['hiddenTesla', 17, 18, 100],
    ['xBow', 13, 14, 800],
    ['multiArcherTower', 4, 5, 1_500],
    ['multiGearTower', 3, 4, 1_000],
    ['ricochetCannon', 4, 5, 1_000],
    ['buildersHut', 8, 9, 500],
  ];
  for (const [defense, fromLevel, toLevel, expectedDelta] of cases) {
    const result = simulateScenario({ townHall: 19, inventory: { [defense]: { [fromLevel]: 1 } }, actions: [
      { kind: 'upgrade', defense, fromLevel, toLevel, count: 1 },
    ] });
    assert.equal(result.staticDelta, expectedDelta, `${defense} ${fromLevel}→${toLevel}`);
  }
});

test('applies ordered upgrades cumulatively through more than one level', () => {
  const result = simulateScenario({ townHall: 18, inventory: { airDefense: { 14: 1 } }, actions: [
    { kind: 'upgrade', defense: 'airDefense', fromLevel: 14, toLevel: 15, count: 1 },
    { kind: 'upgrade', defense: 'airDefense', fromLevel: 15, toLevel: 16, count: 1 },
  ] });
  assert.equal(result.staticDelta, 669);
  assert.equal(result.inventory.airDefense[16], 1);
});
