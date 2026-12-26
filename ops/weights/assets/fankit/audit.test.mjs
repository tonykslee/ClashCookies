import assert from 'node:assert/strict';
import test from 'node:test';
import { auditFanKitAssets } from './audit.mjs';

test('audits the exact official Fan Kit files and Town Hall coverage without network access', () => {
  const report = auditFanKitAssets();

  assert.equal(report.source, 'https://fankit.supercell.com/d/vkEdmkUCngKw/game-assets?asset-type97=Defences');
  assert.equal(report.officialAssetCount, 13);
  assert.equal(report.verifiedAssetCount, 13);
  assert.equal(report.totalBytes, 230424);
  assert.deepEqual(report.byItem, {
    firecrackerTower: [1, 2],
    scattershot: [1, 2, 3, 4, 5, 6, 7],
    spikyTower: [1, 2],
    xBow: [13, 14],
  });
  assert.deepEqual(report.coverageByTownHall[19], {
    defense: { mapped: 13, total: 215 },
    trap: { mapped: 0, total: 75 },
    wall: { mapped: 0, total: 20 },
    troop: { mapped: 0, total: 1019 },
  });
  assert.deepEqual(report.troopCatalog, {
    sourceCommit: 'd3eb8d9fb4522c0d63f8d213bf2c5e3063699ab9',
    catalogVersion: '71ed75d6d186171c79a9d9061dbd32fdc4635bea',
    distinctItems: 100,
    trackedLevelRows: 1019,
  });
  assert.equal(report.coverageByTownHall[10].troop.total, 287);
});

test('records each source asset’s native dimensions and reports differing sizes without normalization', () => {
  const report = auditFanKitAssets();

  assert.equal(report.dimensions.length, 13);
  assert.ok(report.dimensions.some(({ width, height }) => width !== height));
  assert.ok(report.dimensions.every(({ width, height }) => width > 0 && height > 0));
});
