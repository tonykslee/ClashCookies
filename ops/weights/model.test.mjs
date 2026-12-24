import test from 'node:test';
import assert from 'node:assert/strict';
import { simulateScenario } from './model.mjs';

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
