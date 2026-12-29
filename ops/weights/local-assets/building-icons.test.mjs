import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { addBuildingIcons } from './building-icons.mjs';
import { parsePublicAssetManifest } from './public-art.mjs';

const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const published = {
  'buildings/home-village/blacksmith/level_1.webp': Buffer.from('blacksmith one'),
  "buildings/home-village/bob's_hut/level_1.webp": Buffer.from('bob one'),
  'buildings/home-village/cannon/level_1.webp': Buffer.from('cannon already has art'),
  'buildings/builder-base/blacksmith/level_2.webp': Buffer.from('wrong village'),
};
const source = (files = published) => async (url) => {
  const name = decodeURIComponent(new URL(url).pathname.slice(1));
  if (name === 'manifest.json') {
    const assets = Object.entries(published).map(([file, bytes]) => ({ path: file, sha: hash(bytes), animated: false }));
    return new Response(JSON.stringify({ assets: { buildings: assets } }));
  }
  return files[name] ? new Response(files[name]) : new Response('', { status: 404 });
};

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'building-icons-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const art = Buffer.from('existing cannon');
  const directory = path.join(root, 'package', 'assets', 'weight-lab');
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, `${hash(art)}.webp`), art);
  const still = { url: `/assets/weight-lab/${hash(art)}.webp`, mediaType: 'image/webp', sha256: hash(art), bytes: art.length, animated: false };
  await writeFile(path.join(directory, 'manifest.json'), JSON.stringify({ schema: 'weight-lab-public-assets/v1', assets: [{ key: 'cannon', level: 1, animation: null, still }] }));
  return { packageDirectory: path.join(root, 'package'), outputDirectory: path.join(root, 'out') };
}

test('adds each published building level to a new package and keeps the existing art', async (t) => {
  const options = await fixture(t);
  const result = await addBuildingIcons({ ...options, fetcher: source() });
  const assets = path.join(options.outputDirectory, 'assets', 'weight-lab');
  const manifest = JSON.parse(await readFile(path.join(assets, 'manifest.json'), 'utf8'));
  assert.deepEqual(manifest.buildings.map((r) => `${r.id}:${r.level}`), ['1000064:1', '1000070:1']);
  assert.equal(parsePublicAssetManifest(manifest).get('cannon:1') !== undefined, true);
  assert.equal(result.icons, 2);
  assert.ok(result.withoutPicture.includes('Army Camp'));
  const sums = (await readFile(path.join(options.outputDirectory, 'SHA256SUMS'), 'utf8')).trim().split('\n');
  assert.equal(sums.length, 4);
  for (const line of sums) {
    const [want, file] = line.split('  ');
    assert.equal(hash(await readFile(path.join(options.outputDirectory, file))), want);
  }
});

test('leaves no output when a download does not match the published hash', async (t) => {
  const options = await fixture(t);
  const tampered = { ...published, 'buildings/home-village/blacksmith/level_1.webp': Buffer.from('other') };
  await assert.rejects(addBuildingIcons({ ...options, fetcher: source(tampered) }), /hash/);
  await assert.rejects(readFile(path.join(options.outputDirectory, 'SHA256SUMS')), { code: 'ENOENT' });
});
