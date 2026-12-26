import test from 'node:test';
import assert from 'node:assert/strict';
import { activeBuildLevels } from './active-build-format.mjs';

test('active build initial render and timer tick share the safe detail format', () => {
  const text = activeBuildLevels({ currentLevel: 4, pendingLevel: 5, count: 3 });
  assert.equal(text, 'Level 4 to 5, 3 copies');
  assert.doesNotMatch(text, /[\uFFFD\u0000-\u001F\u007F]/);
  assert.equal(activeBuildLevels({ currentLevel: 1, pendingLevel: 2, count: 1 }), 'Level 1 to 2');
});

test('new and unknown-level builds never show an invented level', () => {
  assert.equal(activeBuildLevels({ currentLevel: 0, pendingLevel: 1, count: 1 }), 'New build');
  assert.equal(activeBuildLevels({ currentLevel: null, pendingLevel: null, count: 2 }), '2 copies');
  assert.equal(activeBuildLevels({ currentLevel: null, pendingLevel: null, count: 1 }), '');
});
