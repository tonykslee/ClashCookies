import { createHash } from 'node:crypto';
import { access, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { recommendationItems } from '../weight-data.mjs';
import { representativeItem } from '../active-build-art.mjs';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const extensions = new Map([['image/avif', '.avif'], ['image/png', '.png'], ['image/webp', '.webp']]);

function outsideProject(directory, label) {
  const relative = path.relative(projectRoot, directory);
  if (relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative))) {
    throw new Error(`${label} must be outside the public repository tree`);
  }
}

function safeSourcePath(root, relativePath) {
  if (typeof relativePath !== 'string' || !relativePath || path.isAbsolute(relativePath)
    || relativePath.split(/[\\/]/).some((part) => part === '' || part === '.' || part === '..')) {
    throw new Error('unsafe source asset path');
  }
  const absolutePath = path.resolve(root, relativePath);
  const relative = path.relative(root, absolutePath);
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error('source asset path escaped its private root');
  }
  return absolutePath;
}

async function publicDescriptor(privateDescriptor, kind, root, stage, files) {
  if (privateDescriptor === null || privateDescriptor === undefined) return null;
  const extension = extensions.get(privateDescriptor.mediaType);
  if (!extension || typeof privateDescriptor.animated !== 'boolean' || privateDescriptor.animated !== (kind === 'animation')
    || !/^[a-f0-9]{64}$/.test(privateDescriptor.sha256) || !Number.isSafeInteger(privateDescriptor.bytes) || privateDescriptor.bytes < 1) {
    throw new Error('invalid private asset integrity metadata');
  }
  const candidate = safeSourcePath(root, privateDescriptor.relativePath);
  const source = await realpath(candidate);
  const relative = path.relative(root, source);
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error('source asset symlink escaped its private root');
  }
  const bytes = await readFile(source);
  const digest = createHash('sha256').update(bytes).digest('hex');
  if (digest !== privateDescriptor.sha256 || bytes.length !== privateDescriptor.bytes) {
    throw new Error(`source asset hash mismatch: ${privateDescriptor.relativePath}`);
  }
  const filename = `${digest}${extension}`;
  const relativeUrl = `/assets/weight-lab/${filename}`;
  const packagePath = path.join(stage, 'assets', 'weight-lab', filename);
  const identity = `${digest}${extension}`;
  if (!files.has(identity)) {
    await writeFile(packagePath, bytes, { flag: 'wx' });
    files.set(identity, bytes.length);
  }
  return { url: relativeUrl, mediaType: privateDescriptor.mediaType, sha256: digest, bytes: bytes.length, animated: privateDescriptor.animated };
}

/** Create an external website package containing only mapped, hash-verified original image bytes. */
export async function buildPublicAssetPackage({ privateManifest, representativeRecords = [], outputDirectory }) {
  if (privateManifest?.schema !== 'weight-lab-private-assets/v1' || !Array.isArray(privateManifest.records)) {
    throw new Error('unsupported private asset manifest');
  }
  const sourceRoot = await realpath(privateManifest.assetRoot);
  outsideProject(sourceRoot, 'private source root');
  const target = path.resolve(outputDirectory);
  outsideProject(target, 'public package output');
  try {
    await access(target);
    throw new Error('public package output already exists; choose a fresh release directory');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const parent = path.dirname(target);
  await mkdir(parent, { recursive: true });
  const stage = await mkdtemp(path.join(parent, '.weight-public-stage-'));
  try {
    const assetDirectory = path.join(stage, 'assets', 'weight-lab');
    await mkdir(assetDirectory, { recursive: true });
    const files = new Map();
    const pairs = new Set();
    const assets = [];
    const representatives = [];
    const coverage = { defense: 0, trap: 0, wall: 0 };
    for (const record of privateManifest.records) {
      const item = recommendationItems[record.key];
      if (!item || !['defense', 'trap', 'wall'].includes(item.category)) {
        throw new Error(`item ${record.key} is not an approved defense, trap, or wall`);
      }
      if (!Number.isSafeInteger(record.level) || record.level < 1 || !Object.hasOwn(item.staticWeight, record.level)) {
        throw new Error(`unsupported exact level for ${record.key}`);
      }
      const id = `${record.key}:${record.level}`;
      if (pairs.has(id)) throw new Error(`duplicate exact item-level record ${id}`);
      pairs.add(id);
      const animation = await publicDescriptor(record.animation, 'animation', sourceRoot, stage, files);
      const still = await publicDescriptor(record.still, 'still', sourceRoot, stage, files);
      if (!animation && !still) throw new Error(`item-level record has no selected art: ${id}`);
      assets.push({ key: record.key, level: record.level, animation, still });
      coverage[item.category] += 1;
    }
    const representativePairs = new Set();
    for (const record of representativeRecords) {
      const isNonDefense = record.category !== 'defense' && record.category !== 'trap' && record.category !== 'wall';
      if (!Number.isSafeInteger(record.id) || !isNonDefense
        || !representativeItem(record.id, record.category)) {
        throw new Error(`item ${record.id} is not an approved non-defense catalog item`);
      }
      const id = `${record.category}:${record.id}`;
      if (representativePairs.has(id)) throw new Error(`duplicate representative item ${id}`);
      representativePairs.add(id);
      const root = await realpath(record.assetRoot);
      outsideProject(root, 'private representative source root');
      const animation = await publicDescriptor(record.animation, 'animation', root, stage, files);
      const still = await publicDescriptor(record.still, 'still', root, stage, files);
      if (!animation && !still) throw new Error(`representative item has no selected art: ${id}`);
      representatives.push({ id: record.id, category: record.category, level: 1, animation, still });
    }
    assets.sort((a, b) => a.key.localeCompare(b.key, 'en') || a.level - b.level);
    representatives.sort((a, b) => a.category.localeCompare(b.category, 'en') || a.id - b.id);
    const manifestBytes = Buffer.from(JSON.stringify({ schema: 'weight-lab-public-assets/v1', assets, representatives }, null, 2) + '\n');
    await writeFile(path.join(assetDirectory, 'manifest.json'), manifestBytes, { flag: 'wx' });
    const checksums = [];
    let totalBytes = manifestBytes.length;
    checksums.push(`${createHash('sha256').update(manifestBytes).digest('hex')}  assets/weight-lab/manifest.json`);
    for (const [filename, size] of [...files].sort(([a], [b]) => a.localeCompare(b, 'en'))) {
      const bytes = await readFile(path.join(assetDirectory, filename));
      if (bytes.length !== size) throw new Error(`packaged asset size mismatch: ${filename}`);
      totalBytes += bytes.length;
      checksums.push(`${createHash('sha256').update(bytes).digest('hex')}  assets/weight-lab/${filename}`);
    }
    await writeFile(path.join(stage, 'SHA256SUMS'), checksums.join('\n') + '\n', { flag: 'wx' });
    await rename(stage, target);
    return { mappedLevels: assets.length, representatives: representatives.length, uniqueFiles: files.size, bytes: totalBytes, coverage };
  } catch (error) {
    await rm(stage, { recursive: true, force: true });
    throw error;
  }
}

async function main(argv) {
  const manifestIndex = argv.indexOf('--manifest');
  const outputIndex = argv.indexOf('--out');
  if (manifestIndex < 0 || outputIndex < 0 || !argv[manifestIndex + 1] || !argv[outputIndex + 1]) {
    throw new Error('usage: node public-package.mjs --manifest <private-manifest.json> --out <new-external-release-directory>');
  }
  const privateManifest = JSON.parse(await readFile(argv[manifestIndex + 1], 'utf8'));
  const representativeIndex = argv.indexOf('--representatives');
  const representativeManifest = representativeIndex >= 0 ? JSON.parse(await readFile(argv[representativeIndex + 1], 'utf8')) : null;
  if (representativeManifest && representativeManifest.schema !== 'weight-lab-private-representatives/v1') {
    throw new Error('unsupported private representative manifest');
  }
  const result = await buildPublicAssetPackage({ privateManifest, representativeRecords: representativeManifest?.records ?? [], outputDirectory: argv[outputIndex + 1] });
  process.stdout.write(JSON.stringify(result) + '\n');
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main(process.argv.slice(2)).catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}
