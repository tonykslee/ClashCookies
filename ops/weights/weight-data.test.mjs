import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { items, recommendationItems, source } from './weight-data.mjs';
import { weightedInventoryRows } from './inventory-weight-data.mjs';
import { artworkCoverage, officialLevelArt } from './asset-map.mjs';

test('all supplied home defense, trap, wall, Town Hall and Clan Castle levels retain exact facts', () => {
  assert.equal(items.cannon.staticWeight[21], 1665);
  assert.equal(items.cannon.requiredTownHall[21], 15);
  assert.equal(items.cannon.durationSeconds[21], 129600);
  assert.equal(items.buildersHut.staticWeight[1], 0, 'explicit zero is kept');
  assert.equal(items.firecrackerTower.requiredTownHall[1], null, 'source null is not guessed');
  assert.equal(items.firecrackerTower.durationSeconds[1], 1252800);
  assert.equal(items.firecrackerTower.villageLimitByTownHall[18], 0);
  assert.equal(items.firecrackerTower.villageLimitByTownHall[19], 2);
  assert.equal(items.spikyTower.villageLimitByTownHall[19], 2);
  assert.equal(items.airDefense.villageLimitByTownHall[18], 4);
  assert.equal(items.airDefense.villageLimitByTownHall[19], 5);
  assert.equal(items.wall.villageLimitByTownHall[19], 350);
  assert.equal(items.bomb.villageLimitByTownHall[19], 8);
  assert.equal(items.townHall.staticWeight[19], 20000);
  assert.equal(items.clanCastle.staticWeight[15], 9000);
  assert.equal(Object.keys(recommendationItems).length, 32);
  assert.equal(source.snapshotBlob, '89b0a0e7d3bc425deccf298eadca533cf5f3dd30');
  assert.equal(source.providerBlob, '71ed75d6d186171c79a9d9061dbd32fdc4635bea');
});

test('catalog maps keep every supplied weight, Town Hall requirement, duration and copy cap aligned', () => {
  for (const spec of Object.values(items)) {
    for (const [level, weight, requiredTownHall, durationSeconds] of spec.levels) {
      assert.equal(Object.hasOwn(spec.staticWeight, level), weight !== null, `${spec.name} level ${level} weight nullability`);
      if (weight !== null) assert.equal(spec.staticWeight[level], weight, `${spec.name} level ${level} weight`);
      assert.equal(spec.requiredTownHall[level], requiredTownHall, `${spec.name} level ${level} Town Hall requirement`);
      assert.equal(spec.durationSeconds[level], durationSeconds, `${spec.name} level ${level} duration`);
    }
    let copies = 0;
    for (let townHall = 1; townHall <= 19; townHall += 1) {
      copies += spec.copyUnlocks.filter(([unlockAt]) => unlockAt === townHall).reduce((sum, [, count]) => sum + count, 0);
      assert.equal(spec.villageLimitByTownHall[townHall], copies, `${spec.name} TH${townHall} verified copy cap`);
    }
  }
});

test('non-defense inventory is limited to the supplied pinned IDs and selected levels', () => {
  assert.deepEqual(Object.fromEntries(Object.entries(weightedInventoryRows).map(([category, rows]) => [category, rows.length])), {
    troops: 53, spells: 18, heroes: 6, pets: 12, equipment: 42,
  });
  assert.equal(weightedInventoryRows.heroes.find((row) => row.id === 28000000).weights.at(-1)[1], 30000);
  assert.equal(weightedInventoryRows.equipment.find((row) => row.id === 90000010).weights.at(-1)[1], 4700);
  assert.equal(weightedInventoryRows.troops.some((row) => row.id === 4000000 && row.weights.some(([level, weight]) => level === 15 && weight === 12000)), false);
});

test('official Fan Kit manifest hashes exactly match the 13 exact item-level mappings', () => {
  const manifestPath = fileURLToPath(new URL('./assets/fankit/manifest.json', import.meta.url));
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  assert.equal(artworkCoverage.mappedLevels, 13);
  assert.equal(manifest.assets.length, 13);
  assert.equal(artworkCoverage.missingLevels, Object.values(recommendationItems).reduce((total, item) => total + Object.keys(item.staticWeight).length, 0) - 13);
  const seen = new Set();
  for (const asset of manifest.assets) {
    const key = `${asset.key}:${asset.level}`;
    assert.equal(seen.has(key), false, `duplicate artwork map ${key}`);
    seen.add(key);
    const mapping = officialLevelArt[asset.key]?.[asset.level];
    assert.ok(mapping, `missing exact artwork mapping ${key}`);
    assert.equal(mapping.path, `/assets/fankit/${asset.filename}`);
    assert.equal(mapping.officialAssetId, asset.official_asset_id);
    assert.equal(mapping.sha256, asset.sha256);
    const bytes = readFileSync(fileURLToPath(new URL(`./assets/fankit/${asset.filename}`, import.meta.url)));
    assert.equal(createHash('sha256').update(bytes).digest('hex'), asset.sha256, asset.filename);
    assert.equal(bytes.subarray(0, 4).toString('ascii'), 'RIFF', `${asset.filename} is not a WebP RIFF file`);
    assert.equal(bytes.subarray(8, 12).toString('ascii'), 'WEBP', `${asset.filename} has no WebP signature`);
  }
  assert.ok(artworkCoverage.missingLevels > 0);
  assert.equal(officialLevelArt.xBow[12], null, 'nearby X-Bow level is not substituted');
  assert.equal(officialLevelArt.xBow[13].officialAssetId, 150904);
  assert.equal(officialLevelArt.xBow[14].officialAssetId, 168208);
  for (const item of Object.values(recommendationItems)) {
    assert.deepEqual(Object.keys(officialLevelArt[item.key]).map(Number).sort((a, b) => a - b), Object.keys(item.staticWeight).map(Number).sort((a, b) => a - b));
    for (const [level, mapping] of Object.entries(officialLevelArt[item.key])) {
      if (mapping) assert.ok(Object.hasOwn(item.staticWeight, level), `${item.name} artwork level ${level} has no selected weight row`);
    }
  }
});

test('selected numeric catalog has exactly 2,489 known level weights across 165 nonzero-weight IDs', () => {
  const buildingRows = Object.values(items);
  const allRows = [...buildingRows, ...Object.values(weightedInventoryRows).flat()];
  const knownWeights = allRows.reduce((sum, row) => sum + (row.levels ? row.levels.filter(([, weight]) => weight !== null).length : row.weights.length), 0);
  const weightedIds = allRows.filter((row) => row.levels ? row.levels.some(([, weight]) => weight !== null) : row.weights.length > 0);
  assert.equal(knownWeights, 2489);
  assert.equal(weightedIds.length, 165);
  assert.equal(items.townHall.staticWeight[1], 0, 'explicit static zero stays known and separate from unsupported null');
  assert.equal(items.craftingStation.staticWeight[1], undefined, 'explicit source null remains unknown');
});
