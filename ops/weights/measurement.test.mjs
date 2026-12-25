import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveMeasuredWeight, verifiedTownHallMaximums } from './measurement.mjs';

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
