import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveMeasuredWeight, verifiedTownHallMaximums } from './measurement.mjs';

test('TH19 storage boundary converts exactly once and the next integer stays a total', () => {
  assert.equal(verifiedTownHallMaximums[19], 190_000);
  const boundary = resolveMeasuredWeight('38000', 19);
  assert.equal(boundary.status, 'valid');
  assert.equal(boundary.enteredValue, 38_000);
  assert.equal(boundary.visibleWeight, 190_000);
  assert.equal(boundary.mode, 'storage');

  const next = resolveMeasuredWeight('38001', 19);
  assert.equal(next.visibleWeight, 38_001);
  assert.equal(next.mode, 'visible');
});

test('unknown lower Town Hall threshold never borrows the TH19 conversion', () => {
  const result = resolveMeasuredWeight('87000', 10);
  assert.equal(result.status, 'valid');
  assert.equal(result.enteredValue, 87_000);
  assert.equal(result.visibleWeight, 87_000);
  assert.equal(result.mode, 'unverified');
  assert.equal(result.maximumVisibleWeight, null);
});

test('blank and invalid measurements do not become a projected total', () => {
  assert.equal(resolveMeasuredWeight('', 19).status, 'empty');
  for (const raw of ['0', '38000.5', 'abc', '10000001']) {
    const result = resolveMeasuredWeight(raw, 19);
    assert.equal(result.status, 'invalid', `${raw} must be rejected`);
    assert.equal(result.visibleWeight, null);
  }
});
