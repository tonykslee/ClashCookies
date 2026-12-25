import test from 'node:test';
import assert from 'node:assert/strict';
import { planLookahead, recommendUpgrades } from './recommend.mjs';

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

test('offers an independently available next upgrade and sorts deterministically by combined gain', () => {
  const args = {
    townHall: 19,
    inventory: inventory({ buildersHut: { 6: 5, 7: 1, 8: 0, 9: 0 } }),
    pendingUpgrades: {},
    occupancy: {},
  };
  const first = recommendUpgrades(args).actions;
  const second = recommendUpgrades(args).actions;
  assert.deepEqual(first, second);
  assert.equal(first.some((action) => action.defense === 'buildersHut' && action.fromLevel === 7), true);
  assert.ok(first.findIndex((action) => action.defense === 'buildersHut' && action.fromLevel === 6) < first.findIndex((action) => action.defense === 'buildersHut' && action.fromLevel === 7));
});

test('lookahead shows later legal levels only after earlier grouped copies finish', () => {
  const result = planLookahead({
    townHall: 19,
    inventory: inventory({ buildersHut: { 6: 5, 7: 0, 8: 0, 9: 0 }, spikyTower: { 1: 2, 2: 0 } }),
    occupancy: {},
  });
  assert.deepEqual(result.steps.slice(0, 3).map(({ name, fromLevel, toLevel, availableCopies, step }) => ({ name, fromLevel, toLevel, availableCopies, step })), [
    { name: "Builder's Hut", fromLevel: 6, toLevel: 7, availableCopies: 5, step: 1 },
    { name: "Builder's Hut", fromLevel: 7, toLevel: 8, availableCopies: 5, step: 2 },
    { name: "Builder's Hut", fromLevel: 8, toLevel: 9, availableCopies: 5, step: 3 },
  ]);
  assert.equal(result.steps.some(({ fromLevel }) => fromLevel === 7), true);
  assert.equal(recommendUpgrades({ townHall: 19, inventory: inventory({ buildersHut: { 6: 5, 7: 0, 8: 0, 9: 0 }, spikyTower: { 1: 2, 2: 0 } }) }).actions.some(({ defense, fromLevel }) => defense === 'buildersHut' && fromLevel === 7), false);
});

test('lookahead keeps imported active copies unavailable while grouping idle copies', () => {
  const result = planLookahead({
    townHall: 19,
    inventory: inventory({ buildersHut: { 6: 5, 7: 0, 8: 0, 9: 0 }, spikyTower: { 1: 0, 2: 2 } }),
    pendingUpgrades: { buildersHut: { 6: 2 } },
    occupancy: {},
  });
  assert.equal(result.steps[0].defense, 'buildersHut');
  assert.equal(result.steps[0].fromLevel, 6);
  assert.equal(result.steps[0].availableCopies, 3);
  assert.equal(result.steps[1].fromLevel, 7);
  assert.equal(result.steps[1].availableCopies, 3);
});
