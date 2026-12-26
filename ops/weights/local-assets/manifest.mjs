import { createHash } from 'node:crypto';
import { readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { recommendationItems } from '../weight-data.mjs';

const itemByName = new Map(Object.values(recommendationItems).map((item) => [normalize(item.name), item]));
const actionOrder = ['idle', 'inactive', 'battleidle', 'active', 'battle', 'triggered', 'triggered-air'];
const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

function normalize(value) {
  return value.toLocaleLowerCase('en-US').replace(/[^a-z0-9]/g, '');
}

/** Parse CSV rows including quoted commas and escaped quotes. */
export function parseCsv(text) {
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  const source = text.replace(/^\uFEFF/, '');
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index];
    if (quoted && char === '"' && source[index + 1] === '"') {
      cell += '"';
      index += 1;
    } else if (char === '"') quoted = !quoted;
    else if (!quoted && char === ',') {
      row.push(cell);
      cell = '';
    } else if (!quoted && (char === '\n' || char === '\r')) {
      if (char === '\r' && source[index + 1] === '\n') index += 1;
      row.push(cell);
      cell = '';
      if (row.some((value) => value !== '')) rows.push(row);
      row = [];
    } else cell += char;
  }
  if (quoted) throw new Error('unterminated quoted CSV cell');
  row.push(cell);
  if (row.some((value) => value !== '')) rows.push(row);
  if (rows.length < 2) return [];
  const headers = rows[0].map((header) => header.trim());
  return rows.slice(1).map((values) => Object.fromEntries(headers.map((header, index) => [header, values[index]?.trim() ?? ''])));
}

async function readOptionalCsv(root, filename) {
  try {
    return parseCsv(await readFile(path.join(root, filename), 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

function safeRelativePath(root, relativePath) {
  if (!relativePath || path.isAbsolute(relativePath) || relativePath.split(/[\\/]/).some((part) => part === '..' || part === '.')) {
    throw new Error(`unsafe asset path: ${relativePath}`);
  }
  const resolved = path.resolve(root, relativePath);
  const relative = path.relative(root, resolved);
  if (!relative || relative.startsWith(`..${path.sep}`) || relative === '..' || path.isAbsolute(relative)) {
    throw new Error(`asset path escaped source root: ${relativePath}`);
  }
  return resolved;
}

function inspectImage(bytes, filePath) {
  const extension = path.extname(filePath).toLowerCase();
  if (extension === '.avif' && bytes.length >= 16 && bytes.toString('ascii', 4, 8) === 'ftyp') {
    const majorBrand = bytes.toString('ascii', 8, 12);
    if (majorBrand === 'avis') return { mediaType: 'image/avif', animated: true };
    if (majorBrand === 'avif' || majorBrand === 'mif1') return { mediaType: 'image/avif', animated: false };
  }
  if (extension === '.webp' && bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') {
    if (bytes.readUInt32LE(4) + 8 !== bytes.length) throw new Error('invalid WebP RIFF length: ' + filePath);
    const hasExtendedHeader = bytes.toString('ascii', 12, 16) === 'VP8X' && bytes.readUInt32LE(16) >= 10;
    return { mediaType: 'image/webp', animated: hasExtendedHeader && (bytes[20] & 0x02) !== 0 };
  }
  if (extension === '.png' && bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
    return { mediaType: 'image/png', animated: false };
  }
  throw new Error(`unsupported or mislabeled image file: ${filePath}`);
}

function candidateFromRow(root, row, item, fromWallStills = false) {
  const level = Number(row.Level);
  if (!Number.isInteger(level) || !Object.hasOwn(item.staticWeight, level)) return null;
  const name = fromWallStills ? 'Wall' : row.Name;
  const relativePath = fromWallStills ? path.join('Wall', row.FileName) : path.join(name, row.FileName);
  const absolutePath = safeRelativePath(root, relativePath);
  return { item, level, name, action: (row.Action || 'idle').toLowerCase(), angle: Number(row.Angle || 0), relativePath: relativePath.split(path.sep).join('/'), absolutePath, sourceUrl: row.URL };
}

async function enrichCandidate(candidate, root) {
  const resolvedPath = await realpath(candidate.absolutePath);
  const relative = path.relative(root, resolvedPath);
  if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
    throw new Error('asset symlink escaped source root: ' + candidate.relativePath);
  }
  const bytes = await readFile(resolvedPath);
  const details = inspectImage(bytes, resolvedPath);
  return {
    relativePath: candidate.relativePath,
    sourceUrl: candidate.sourceUrl,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    bytes: bytes.length,
    mediaType: details.mediaType,
    animated: details.animated,
    action: candidate.action,
  };
}

function compareCandidate(a, b) {
  const ai = actionOrder.indexOf(a.action);
  const bi = actionOrder.indexOf(b.action);
  return (ai < 0 ? actionOrder.length : ai) - (bi < 0 ? actionOrder.length : bi)
    || a.angle - b.angle
    || a.relativePath.localeCompare(b.relativePath, 'en');
}

/** Build a private manifest; it stores source paths and URLs and must stay outside the public tree. */
export async function buildPrivateManifest({ assetRoot }) {
  const root = await realpath(assetRoot);
  if (root === projectRoot || root.startsWith(projectRoot + path.sep)) {
    throw new Error('private source root must be outside the public repository tree');
  }
  const mainRows = parseCsv(await readFile(path.join(root, 'Asset manifest.csv'), 'utf8'));
  const remainingRows = await readOptionalCsv(root, 'Remaining Buildings Manifest.csv');
  const wallRows = parseCsv(await readFile(path.join(root, 'Wall', 'Wall stills manifest.csv'), 'utf8'));
  const animations = new Map();
  const stills = new Map();
  const candidates = [];

  for (const row of [...mainRows, ...remainingRows]) {
    const item = itemByName.get(normalize(row.Name));
    if (!item) continue;
    const candidate = candidateFromRow(root, row, item);
    if (candidate) candidates.push(candidate);
  }
  const wall = recommendationItems.wall;
  for (const row of wallRows) {
    const candidate = candidateFromRow(root, row, wall, true);
    if (candidate && candidate.angle === 0) candidates.push(candidate);
  }

  let deduplicatedCandidates = 0;
  const seenCandidates = new Set();
  for (const candidate of candidates.sort(compareCandidate)) {
    const key = `${candidate.item.key}:${candidate.level}`;
    const descriptor = await enrichCandidate(candidate, root);
    const candidateIdentity = `${key}:${descriptor.relativePath}:${descriptor.sha256}`;
    if (seenCandidates.has(candidateIdentity)) {
      deduplicatedCandidates += 1;
      continue;
    }
    seenCandidates.add(candidateIdentity);
    if (descriptor.animated) {
      const list = animations.get(key) ?? [];
      list.push({ candidate, descriptor });
      animations.set(key, list);
    } else {
      const list = stills.get(key) ?? [];
      list.push({ candidate, descriptor });
      stills.set(key, list);
    }
  }

  const keys = new Set([...animations.keys(), ...stills.keys()]);
  const records = [...keys].map((key) => {
    const [itemKey, rawLevel] = key.split(':');
    const select = (entries) => entries?.sort((a, b) => compareCandidate(a.candidate, b.candidate))[0]?.descriptor ?? null;
    return { key: itemKey, level: Number(rawLevel), animation: select(animations.get(key)), still: select(stills.get(key)) };
  }).sort((a, b) => a.key.localeCompare(b.key, 'en') || a.level - b.level);

  const coverage = {};
  for (const item of Object.values(recommendationItems)) {
    const itemRecords = records.filter((record) => record.key === item.key);
    coverage[item.category] ??= { mapped: 0, animated: 0, still: 0, total: 0 };
    coverage[item.category].mapped += itemRecords.length;
    coverage[item.category].animated += itemRecords.filter((record) => record.animation).length;
    coverage[item.category].still += itemRecords.filter((record) => record.still).length;
    coverage[item.category].total += Object.keys(item.staticWeight).length;
  }
  return { schema: 'weight-lab-private-assets/v1', assetRoot: root, records, coverage, deduplicatedCandidates };
}

async function main(argv) {
  const rootIndex = argv.indexOf('--root');
  const outputIndex = argv.indexOf('--out');
  if (rootIndex < 0 || outputIndex < 0 || !argv[rootIndex + 1] || !argv[outputIndex + 1]) {
    throw new Error('usage: node manifest.mjs --root <private-asset-folder> --out <private-output-json>');
  }
  const manifest = await buildPrivateManifest({ assetRoot: argv[rootIndex + 1] });
  const outputDirectory = await realpath(path.dirname(path.resolve(argv[outputIndex + 1])));
  const outputPath = path.join(outputDirectory, path.basename(argv[outputIndex + 1]));
  if (outputPath === projectRoot || outputPath.startsWith(projectRoot + path.sep)) {
    throw new Error('private manifest output must be outside the public repository tree');
  }
  await writeFile(outputPath, JSON.stringify(manifest, null, 2) + '\n', { flag: 'w' });
  process.stdout.write(JSON.stringify({ records: manifest.records.length, coverage: manifest.coverage, output: outputPath }) + '\n');
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main(process.argv.slice(2)).catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}
