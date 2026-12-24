import test from 'node:test';
import assert from 'node:assert/strict';
import { parseVillageExport } from './import.mjs';

function sample(overrides = {}) {
  return {
    playerTag: '#PRIVATE_TAG_IGNORED',
    name: 'Synthetic fixture',
    data: [
      { data: 1000001, lvl: 19, cnt: 1, timer: 0 },
      { data: 1000012, lvl: 16, cnt: 3, timer: 0 },
      { data: 1000012, lvl: 17, cnt: 1, timer: 0 },
      { data: 1000019, lvl: 18, cnt: 2, timer: 0 },
      { data: 1000107, lvl: 1, cnt: 2, timer: 0 },
      { data: 1000108, lvl: 1, cnt: 1, timer: 0 },
      { data: 1000009, lvl: 21, cnt: 1, timer: 0 },
      { data: 1000067, lvl: 7, cnt: 1, timer: 0 },
      { data: 8675309, lvl: 42, cnt: 1, timer: 0 },
    ],
    ...overrides,
  };
}

test('imports documented synthetic in-game export fields and ignores unrelated identity', () => {
  const result = parseVillageExport(JSON.stringify(sample()));
  assert.equal(result.townHall, 19);
  assert.equal(result.inventory.airDefense[16], 3);
  assert.equal(result.inventory.airDefense[17], 1);
  assert.equal(result.inventory.hiddenTesla[18], 2);
  assert.equal(result.inventory.spikyTower[1], 2);
  assert.equal(result.inventory.firecrackerTower[1], 1);
  assert.equal(result.inventory.archerTower21, 1);
  assert.equal(result.inventory.scattershot7, 1);
  assert.equal(result.unmodeledRecords, 1);
  assert.equal(JSON.stringify(result).includes('PRIVATE_TAG'), false);
});

test('aggregates repeated records and supports a synthetic TH17 export', () => {
  const result = parseVillageExport(sample({ data: [
    { data: 1000001, lvl: 17, cnt: 1, timer: 0 },
    { data: 1000012, lvl: 14, cnt: 2, timer: 0 },
    { data: 1000012, lvl: 14, cnt: 1, timer: 0 },
    { data: 1000019, lvl: 16, cnt: 5, timer: 0 },
  ] }));
  assert.equal(result.inventory.airDefense[14], 3);
  assert.equal(result.inventory.hiddenTesla[16], 5);
});

test('rejects missing schema, malformed input, and oversized input', () => {
  assert.throws(() => parseVillageExport('{'), /valid JSON/);
  assert.throws(() => parseVillageExport({ data: {} }), /documented `data` array/);
  assert.throws(() => parseVillageExport(' '.repeat(1_000_001)), /1 MB limit/);
  assert.throws(() => parseVillageExport({ data: new Array(10_001).fill({ data: 9 }) }), /too many records/);
});

test('rejects missing or unknown Town Hall and malformed relevant levels without partial result', () => {
  assert.throws(() => parseVillageExport({ data: [{ data: 1000012, lvl: 16, cnt: 1, timer: 0 }] }), /exactly one Town Hall/);
  assert.throws(() => parseVillageExport(sample({ data: [{ data: 1000001, lvl: 16, cnt: 1, timer: 0 }] })), /outside the supported/);
  assert.throws(() => parseVillageExport(sample({ data: [
    { data: 1000001, lvl: 19, cnt: 1, timer: 0 },
    { data: 1000012, lvl: 16, cnt: 1, timer: 0 },
    { data: 1000012, lvl: null, cnt: 1, timer: 0 },
  ] })), /level is missing or invalid/);
  assert.throws(() => parseVillageExport(sample({ data: [
    { data: 1000001, lvl: 17, cnt: 1, timer: 0 },
    { data: 1000012, lvl: 13, cnt: 1, timer: 0 },
  ] })), /not in this calculator’s verified/);
});

test('rejects impossible caps and active or unknown upgrade state', () => {
  assert.throws(() => parseVillageExport(sample({ data: [
    { data: 1000001, lvl: 19, cnt: 1, timer: 0 },
    { data: 1000012, lvl: 16, cnt: 6, timer: 0 },
  ] })), /above the verified TH19 limit/);
  assert.throws(() => parseVillageExport(sample({ data: [
    { data: 1000001, lvl: 19, cnt: 1, timer: 0 },
    { data: 1000012, lvl: 16, cnt: 1, timer: 240 },
  ] })), /is upgrading/);
  assert.throws(() => parseVillageExport(sample({ data: [
    { data: 1000001, lvl: 19, cnt: 1, timer: 0 },
    { data: 1000012, lvl: 16, cnt: 1 },
  ] })), /no timer field/);
  assert.throws(() => parseVillageExport(sample({ data: [
    { data: 1000001, lvl: 18, cnt: 1, timer: 600 },
    { data: 1000012, lvl: 16, cnt: 1, timer: 0 },
  ] })), /Town Hall is upgrading/);
});

test('limits merge candidates to the remaining Firecracker cap without counting input copies twice', () => {
  const result = parseVillageExport(sample({ data: [
    { data: 1000001, lvl: 19, cnt: 1, timer: 0 },
    { data: 1000108, lvl: 1, cnt: 2, timer: 0 },
    { data: 1000009, lvl: 21, cnt: 1, timer: 0 },
    { data: 1000067, lvl: 7, cnt: 2, timer: 0 },
  ] }));
  assert.equal(result.inventory.firecrackerTower[1], 2);
  assert.equal(result.inventory.archerTower21, 0);
  assert.equal(result.inventory.scattershot7, 0);
  assert.match(result.summary, /0 complete Firecracker merge pairs usable/);
});
