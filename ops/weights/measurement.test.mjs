import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveMeasuredWeight, sortAccounts, verifiedTownHallMaximums } from './measurement.mjs';

test('TH19 storage boundary converts exactly once and the next integer stays a total', () => {
  assert.equal(verifiedTownHallMaximums[19], 190_000);
  const boundary = resolveMeasuredWeight('38000', 19, 'auto');
  assert.equal(boundary.status, 'valid');
  assert.equal(boundary.enteredValue, 38_000);
  assert.equal(boundary.visibleWeight, 190_000);
  assert.equal(boundary.mode, 'storage');

  const next = resolveMeasuredWeight('38001', 19, 'auto');
  assert.equal(next.visibleWeight, 38_001);
  assert.equal(next.mode, 'visible');
});

test('unknown lower Town Hall cutoff stays direct in Auto but verified Single storage works', () => {
  const result = resolveMeasuredWeight('87000', 10);
  assert.equal(result.status, 'valid');
  assert.equal(result.enteredValue, 87_000);
  assert.equal(result.visibleWeight, 87_000);
  assert.equal(result.mode, 'unverified');
  assert.equal(result.maximumVisibleWeight, null);

  const storage = resolveMeasuredWeight('17400', 10, 'storage');
  assert.equal(storage.visibleWeight, 87_000);
  assert.equal(storage.mode, 'storage');
  assert.equal(storage.multiplier, 5);
  assert.equal(storage.raw, '17400', 'conversion never rewrites the user input');
});

test('Total stays direct; TH8 storage uses four while TH1–7 storage falls back to total', () => {
  const total = resolveMeasuredWeight('17400', 10, 'total');
  assert.equal(total.visibleWeight, 17_400);
  assert.equal(total.mode, 'visible');

  const th8 = resolveMeasuredWeight('10000', 8, 'storage');
  assert.equal(th8.visibleWeight, 40_000);
  assert.equal(th8.multiplier, 4);

  const th7 = resolveMeasuredWeight('17400', 7, 'storage');
  assert.equal(th7.visibleWeight, 17_400);
  assert.equal(th7.mode, 'unavailable');
});

test('blank and invalid measurements do not become a projected total', () => {
  assert.equal(resolveMeasuredWeight('', 19).status, 'empty');
  for (const raw of ['0', '38000.5', 'abc', '10000001']) {
    const result = resolveMeasuredWeight(raw, 19);
    assert.equal(result.status, 'invalid', `${raw} must be rejected`);
    assert.equal(result.visibleWeight, null);
  }
});

test('Auto reads one storage from Town Hall 9, and never multiplies a total', () => {
  for (const townHall of [15, 16, 17, 18, 19]) assert.equal(resolveMeasuredWeight('33800', townHall).visibleWeight, 169_000);
  assert.equal(resolveMeasuredWeight('14000', 9).visibleWeight, 70_000);
  assert.equal(resolveMeasuredWeight('33800', 11).visibleWeight, 33_800, 'a light total is not multiplied');
  assert.equal(resolveMeasuredWeight('169000', 17).visibleWeight, 169_000);
  assert.equal(resolveMeasuredWeight('38001', 17).visibleWeight, 38_001);
  assert.equal(resolveMeasuredWeight('33800', 8).visibleWeight, 33_800, 'lower Town Halls overlap and stay as entered');
  assert.equal(resolveMeasuredWeight('33800', 17, 'total').visibleWeight, 33_800);
});

test('account cards sort by saved day, then war weight, then Town Hall, with missing values last', () => {
  const card = (name, lastSavedAt, warWeight, townHall) => ({ name, lastSavedAt, warWeight, townHall });
  const given = [
    card('never', null, null, null), card('neverTh18', null, null, 18),
    card('older', '2026-12-01T12:00:00Z', 190_000, 19),
    card('lowTh', '2026-12-20T12:00:00Z', 150_000, 15), card('tieA', '2026-12-20T12:01:00Z', 150_000, 16),
    card('noWeight', '2026-12-20T13:00:00Z', null, 19), card('heavy', '2026-12-20T11:00:00Z', 169_000, 14),
    card('tieB', '2026-12-20T12:00:00Z', 150_000, 16),
  ];
  assert.deepEqual(sortAccounts(given).map((a) => a.name), ['heavy', 'tieA', 'tieB', 'lowTh', 'noWeight', 'older', 'neverTh18', 'never']);
  assert.equal(given[0].name, 'never', 'the given list is not reordered in place');
});
