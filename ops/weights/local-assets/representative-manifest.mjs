import { createHash } from 'node:crypto';
import { readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseCsv } from './manifest.mjs';
import { activeBuildArtCatalog } from '../active-build-art.mjs';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const allowedTypes = new Map([['.avif', 'image/avif'], ['.webp', 'image/webp'], ['.png', 'image/png']]);
const neutralTroopActions = ['idle', 'idle1', 'idle2', 'parked', 'parked-2', 'walk', 'walk1'];
const keyByName = new Map();
for (const item of activeBuildArtCatalog) {
  const key = normalize(item.name);
  const list = keyByName.get(key) ?? [];
  if (!list.some((entry) => entry.id === item.id && entry.category === item.category)) list.push(item);
  keyByName.set(key, list);
}

function normalize(value) { return String(value).toLocaleLowerCase('en-US').replace(/[^a-z0-9]/g, ''); }
function outsideProject(root) {
  if (root === projectRoot || root.startsWith(projectRoot + path.sep)) throw new Error('representative sources must stay outside the public repository');
}
function safeRelative(relativePath) {
  if (typeof relativePath !== 'string' || !relativePath || path.isAbsolute(relativePath)
    || relativePath.split(/[\\/]/).some((part) => !part || part === '.' || part === '..')) throw new Error('unsafe representative source path');
  return relativePath.split(/[\\/]/).join(path.sep);
}
function inspectImage(bytes, filePath) {
  const mediaType = allowedTypes.get(path.extname(filePath).toLowerCase());
  if (mediaType === 'image/avif' && bytes.length >= 16 && bytes.toString('ascii', 4, 8) === 'ftyp') {
    const brand = bytes.toString('ascii', 8, 12);
    if (brand === 'avis') return { mediaType, animated: true };
    if (brand === 'avif' || brand === 'mif1') return { mediaType, animated: false };
  }
  if (mediaType === 'image/webp' && bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') {
    if (bytes.readUInt32LE(4) + 8 !== bytes.length) throw new Error(`invalid WebP RIFF length: ${filePath}`);
    const animated = bytes.length >= 21 && bytes.toString('ascii', 12, 16) === 'VP8X' && bytes.readUInt32LE(16) >= 10 && (bytes[20] & 0x02) !== 0;
    return { mediaType, animated };
  }
  if (mediaType === 'image/png' && bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return { mediaType, animated: false };
  throw new Error(`unsupported or mislabeled representative image: ${filePath}`);
}

/** Select one deterministic original Level 1 neutral representative for each supported non-defense Active Builds item. */
export async function buildPrivateRepresentativeManifest({ buildingRoot, troopRoot }) {
  const roots = { building: await realpath(buildingRoot), troops: await realpath(troopRoot) };
  Object.values(roots).forEach(outsideProject);
  const candidates = [];
  const supplementalBuildingRows = parseCsv(await readFile(path.join(roots.building, 'Remaining Buildings Manifest.csv'), 'utf8'));
  const buildingRows = [
    ...parseCsv(await readFile(path.join(roots.building, 'Asset manifest.csv'), 'utf8')),
    ...supplementalBuildingRows,
  ];
  for (const row of buildingRows) {
    const matches = keyByName.get(normalize(row.Name)) ?? [];
    const level = Number(row.Level);
    for (const item of matches.filter(({ category }) => category === 'building')) {
      if (level === 1 && String(row.Action || 'idle').toLowerCase() === 'idle') {
        candidates.push({ item, root: roots.building, relativePath: path.join(row.Name, row.FileName), actionPriority: 0 });
      }
    }
  }
  const unmappedBuildingNames = [...new Set(supplementalBuildingRows
    .filter((row) => Number(row.Level) === 1 && String(row.Action || 'idle').toLowerCase() === 'idle')
    .filter((row) => !(keyByName.get(normalize(row.Name)) ?? []).some(({ category }) => category === 'building'))
    .map((row) => row.Name))].sort((a, b) => a.localeCompare(b, 'en'));
  const troopRows = parseCsv(await readFile(path.join(roots.troops, 'troop-manifest.csv'), 'utf8'));
  for (const row of troopRows) {
    const actionPriority = neutralTroopActions.indexOf(String(row.Action).toLowerCase());
    if (Number(row.Level) !== 1 || actionPriority < 0) continue;
    const matches = keyByName.get(normalize(row.Name)) ?? [];
    for (const item of matches.filter(({ category }) => category !== 'building' && !['defense', 'trap', 'wall'].includes(category))) {
      candidates.push({ item, root: roots.troops, relativePath: row.RelPath, actionPriority });
    }
  }

  const selected = [];
  for (const candidate of candidates) {
    const relativePath = safeRelative(candidate.relativePath);
    const root = candidate.root;
    const absolute = path.resolve(root, relativePath);
    const relative = path.relative(root, absolute);
    if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) throw new Error('representative source escaped its private root');
    const source = await realpath(absolute);
    const resolvedRelative = path.relative(root, source);
    if (!resolvedRelative || resolvedRelative === '..' || resolvedRelative.startsWith('..' + path.sep) || path.isAbsolute(resolvedRelative)) throw new Error('representative source symlink escaped its private root');
    const extension = path.extname(source).toLowerCase();
    const mediaType = allowedTypes.get(extension);
    if (!mediaType) continue;
    const bytes = await readFile(source);
    const type = inspectImage(bytes, source);
    const descriptor = { relativePath: path.relative(root, source).split(path.sep).join('/'), sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length, mediaType: type.mediaType, animated: type.animated };
    selected.push({ item: candidate.item, root, descriptor });
  }
  selected.sort((a, b) => `${a.item.category}:${a.item.id}`.localeCompare(`${b.item.category}:${b.item.id}`, 'en')
    || a.actionPriority - b.actionPriority
    || Number(b.descriptor.animated) - Number(a.descriptor.animated)
    || a.descriptor.relativePath.localeCompare(b.descriptor.relativePath, 'en'));
  const records = new Map();
  for (const candidate of selected) {
    const id = `${candidate.item.category}:${candidate.item.id}`;
    if (records.has(id)) continue;
    records.set(id, { id: candidate.item.id, category: candidate.item.category, assetRoot: candidate.root,
      animation: candidate.descriptor.animated ? candidate.descriptor : null,
      still: candidate.descriptor.animated ? null : candidate.descriptor });
  }
  return {
    schema: 'weight-lab-private-representatives/v1',
    records: [...records.values()].sort((a, b) => a.category.localeCompare(b.category, 'en') || a.id - b.id),
    unmappedBuildingNames,
    missing: activeBuildArtCatalog.filter((item) => !['defense', 'trap', 'wall'].includes(item.category)
      && !records.has(`${item.category}:${item.id}`)).map(({ id, name, category }) => ({ id, name, category }))
      .filter((item, index, all) => all.findIndex((entry) => entry.id === item.id && entry.category === item.category) === index),
  };
}

async function main(argv) {
  const buildingIndex = argv.indexOf('--buildings');
  const troopsIndex = argv.indexOf('--troops');
  const outputIndex = argv.indexOf('--out');
  if (buildingIndex < 0 || troopsIndex < 0 || outputIndex < 0 || !argv[buildingIndex + 1] || !argv[troopsIndex + 1] || !argv[outputIndex + 1]) {
    throw new Error('usage: node representative-manifest.mjs --buildings <private-home-assets> --troops <private-troop-assets> --out <private-manifest.json>');
  }
  const output = path.resolve(argv[outputIndex + 1]);
  outsideProject(output);
  const manifest = await buildPrivateRepresentativeManifest({ buildingRoot: argv[buildingIndex + 1], troopRoot: argv[troopsIndex + 1] });
  await writeFile(output, JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx' });
  process.stdout.write(JSON.stringify({ mapped: manifest.records.length, missing: manifest.missing }) + '\n');
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main(process.argv.slice(2)).catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}
