import test from 'node:test';
import assert from 'node:assert/strict';
import { representativeArtForBuild, representativeItem } from './active-build-art.mjs';

test('maps only supported non-defense Active Builds to their ID-keyed representative art', () => {
  const representative = { animationUrl: '/assets/example.avif', stillUrl: null };
  const art = new Map([['building:1000106', representative], ['troops:4000053', representative]]);
  assert.equal(representativeItem(1000106, 'building').name, 'Squad Barracks');
  assert.equal(representativeItem(4000053, 'troops').name, 'Yeti');
  assert.equal(representativeArtForBuild({ id: 1000106, category: 'building' }, art), representative);
  assert.equal(representativeArtForBuild({ id: 4000053, category: 'troops' }, art), representative);
  assert.equal(representativeArtForBuild({ id: 1000008, category: 'defense' }, art), null);
  assert.equal(representativeArtForBuild({ id: 90000000, category: 'equipment' }, art), null);
});
