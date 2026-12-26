import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { recommendationItems } from '../../weight-data.mjs';
import { officialLevelArt } from '../../asset-map.mjs';

const assetDirectory = fileURLToPath(new URL('.', import.meta.url));
const manifestPath = join(assetDirectory, 'manifest.json');
const researchCatalog = JSON.parse(readFileSync(new URL('../../research-intake/research-catalog.json', import.meta.url), 'utf8'));

/** Read original dimensions from a supported WebP RIFF image header without altering its bytes. */
function readWebpDimensions(bytes, filename) {
  if (bytes.toString('ascii', 0, 4) !== 'RIFF' || bytes.toString('ascii', 8, 12) !== 'WEBP') {
    throw new Error(`${filename}: not a WebP RIFF image`);
  }
  if (bytes.readUInt32LE(4) + 8 !== bytes.length) throw new Error(`${filename}: invalid RIFF length`);

  for (let offset = 12; offset + 8 <= bytes.length;) {
    const chunkType = bytes.toString('ascii', offset, offset + 4);
    const chunkLength = bytes.readUInt32LE(offset + 4);
    const dataOffset = offset + 8;
    const end = dataOffset + chunkLength;
    if (end > bytes.length) throw new Error(`${filename}: truncated ${chunkType} chunk`);
    if (chunkType === 'VP8X' && chunkLength >= 10) {
      return {
        width: 1 + bytes.readUIntLE(dataOffset + 4, 3),
        height: 1 + bytes.readUIntLE(dataOffset + 7, 3),
      };
    }
    if (chunkType === 'VP8 ' && chunkLength >= 10 && bytes.toString('hex', dataOffset + 3, dataOffset + 6) === '9d012a') {
      return {
        width: bytes.readUInt16LE(dataOffset + 6) & 0x3fff,
        height: bytes.readUInt16LE(dataOffset + 8) & 0x3fff,
      };
    }
    if (chunkType === 'VP8L' && chunkLength >= 5 && bytes[dataOffset] === 0x2f) {
      const dimensions = bytes.readUInt32LE(dataOffset + 1);
      return {
        width: (dimensions & 0x3fff) + 1,
        height: ((dimensions >>> 14) & 0x3fff) + 1,
      };
    }
    offset = end + (chunkLength & 1);
  }
  throw new Error(`${filename}: missing a supported WebP image header`);
}

/** Verify the bounded, local Fan Kit set and report exact mapped catalog rows. */
export function auditFanKitAssets() {
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const seenPairs = new Set();
  const seenIds = new Set();
  const dimensions = [];
  const byItem = {};
  let totalBytes = 0;

  if (!Array.isArray(manifest.assets)) throw new Error('Fan Kit manifest assets must be an array');
  for (const asset of manifest.assets) {
    const pair = `${asset.key}:${asset.level}`;
    if (seenPairs.has(pair)) throw new Error(`duplicate asset mapping: ${pair}`);
    if (seenIds.has(asset.official_asset_id)) throw new Error(`duplicate official asset ID: ${asset.official_asset_id}`);
    if (!asset.filename || basename(asset.filename) !== asset.filename) throw new Error(`unsafe asset filename for ${pair}`);
    if (!/^[a-f0-9]{64}$/.test(asset.sha256)) throw new Error(`${pair}: invalid SHA-256`);

    const item = recommendationItems[asset.key];
    const art = officialLevelArt[asset.key]?.[asset.level];
    if (!item || !Object.hasOwn(item.staticWeight, asset.level)) throw new Error(`${pair}: no catalog level exists`);
    if (!art || art.filename !== asset.filename || art.officialAssetId !== asset.official_asset_id || art.sha256 !== asset.sha256) {
      throw new Error(`${pair}: manifest and exact-level mapping disagree`);
    }

    const path = join(assetDirectory, asset.filename);
    const bytes = readFileSync(path);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    if (sha256 !== asset.sha256) throw new Error(`${asset.filename}: SHA-256 mismatch`);
    const size = statSync(path).size;
    const imageDimensions = readWebpDimensions(bytes, asset.filename);
    totalBytes += size;
    dimensions.push({ filename: asset.filename, ...imageDimensions, bytes: size });
    byItem[asset.key] ??= [];
    byItem[asset.key].push(asset.level);
    seenPairs.add(pair);
    seenIds.add(asset.official_asset_id);
  }

  const coverageByTownHall = {};
  for (let townHall = 1; townHall <= 19; townHall += 1) {
    const coverage = {};
    for (const item of Object.values(recommendationItems)) {
      coverage[item.category] ??= { mapped: 0, total: 0 };
      for (const [level, requiredTownHall] of Object.entries(item.requiredTownHall)) {
        const unlock = requiredTownHall ?? item.unlockTownHall;
        if (unlock === null || unlock > townHall) continue;
        coverage[item.category].total += 1;
        if (officialLevelArt[item.key]?.[level]) coverage[item.category].mapped += 1;
      }
    }
    const troops = Object.values(researchCatalog.categories.troop).flatMap(({ levels }) => levels);
    coverage.troop = {
      mapped: 0,
      total: troops.filter(([, requiredTownHall]) => requiredTownHall <= townHall).length,
    };
    coverageByTownHall[townHall] = Object.fromEntries(['defense', 'trap', 'wall', 'troop']
      .map((category) => [category, coverage[category] ?? { mapped: 0, total: 0 }]));
  }

  return {
    source: manifest.source,
    policy: manifest.policy,
    retrieved: manifest.retrieved,
    officialAssetCount: manifest.assets.length,
    verifiedAssetCount: seenPairs.size,
    totalBytes,
    byItem: Object.fromEntries(Object.entries(byItem).sort(([a], [b]) => a.localeCompare(b))
      .map(([key, levels]) => [key, levels.sort((a, b) => a - b)])),
    dimensions: dimensions.sort((a, b) => a.filename.localeCompare(b.filename)),
    coverageByTownHall,
    troopCatalog: {
      sourceCommit: researchCatalog.sourceCommit,
      catalogVersion: researchCatalog.version,
      distinctItems: Object.keys(researchCatalog.categories.troop).length,
      trackedLevelRows: Object.values(researchCatalog.categories.troop).reduce((sum, item) => sum + item.levels.length, 0),
    },
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.stdout.write(`${JSON.stringify(auditFanKitAssets(), null, 2)}\n`);
}
