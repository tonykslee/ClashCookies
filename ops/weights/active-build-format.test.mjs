import test from 'node:test';
import assert from 'node:assert/strict';
import { activeBuildDetail } from './active-build-format.mjs';

test('active build initial render and timer tick share the safe detail format', () => {
  const build = { currentLevel: 4, pendingLevel: 5, count: 3 };
  const initial = activeBuildDetail(build, '2d 3h remaining');
  const tick = activeBuildDetail(build, '2d 3h remaining');
  assert.equal(initial, 'Lv 4 → 5 · ×3 · 2d 3h remaining');
  assert.equal(tick, initial);
  assert.doesNotMatch(`${initial}${tick}`, /[\uFFFD\u0000-\u001F\u007F]/);
});
