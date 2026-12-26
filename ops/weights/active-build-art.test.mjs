import test from 'node:test';
import assert from 'node:assert/strict';
import { activeBuildArtCatalog, representativeArtForBuild, representativeItem } from './active-build-art.mjs';

test('includes pinned Home Village building identities independently of scoring weights', () => {
  const verified = [
    [1000000, 'Army Camp'], [1000001, 'Town Hall'], [1000002, 'Elixir Collector'],
    [1000003, 'Elixir Storage'], [1000004, 'Gold Mine'], [1000005, 'Gold Storage'],
    [1000006, 'Barracks'], [1000007, 'Laboratory'], [1000014, 'Clan Castle'],
    [1000015, "Builder's Hut"], [1000020, 'Spell Factory'], [1000023, 'Dark Elixir Drill'],
    [1000024, 'Dark Elixir Storage'], [1000026, 'Dark Barracks'], [1000029, 'Dark Spell Factory'],
    [1000059, 'Workshop'], [1000064, "B.O.B's Hut"], [1000068, 'Pet House'],
    [1000070, 'Blacksmith'], [1000071, 'Hero Hall'], [1000093, 'Helper Hut'],
    [1000105, 'Guardian Shrine'], [1000106, 'Squad Barracks'],
  ];
  for (const [id, name] of verified) {
    if (id === 1000015) {
      assert.equal(representativeItem(id, 'building'), null, 'existing scored Builder Hut remains on its defense art path');
      continue;
    }
    const item = representativeItem(id, 'building');
    assert.equal(item?.name, name, `${id} resolves to ${name}`);
  }
  assert.equal(activeBuildArtCatalog.some((item) => item.id === 1000000 && item.category === 'building'), true);
  assert.equal(activeBuildArtCatalog.some((item) => item.id === 1000000 && item.staticWeight), false);
});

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
