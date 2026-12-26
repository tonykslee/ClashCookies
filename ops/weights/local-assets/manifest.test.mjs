import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildPrivateManifest } from './manifest.mjs';

const avifSequence = Buffer.from([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x61, 0x76, 0x69, 0x73, 0, 0, 0, 0, 0x61, 0x76, 0x69, 0x73, 0, 0, 0, 0]);
const pngStill = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const webpSequence = Buffer.alloc(30);
webpSequence.write('RIFF', 0);
webpSequence.writeUInt32LE(22, 4);
webpSequence.write('WEBP', 8);
webpSequence.write('VP8X', 12);
webpSequence.writeUInt32LE(10, 16);
webpSequence[20] = 0x02;

async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'weight-private-assets-'));
  await mkdir(path.join(root, 'Cannon'));
  await mkdir(path.join(root, 'Bomb'));
  await mkdir(path.join(root, 'Wall'));
  await writeFile(path.join(root, 'Cannon', 'Cannon idle.avif'), avifSequence);
  await writeFile(path.join(root, 'Cannon', 'Cannon active.avif'), Buffer.concat([avifSequence, Buffer.from('active')]));
  await writeFile(path.join(root, 'Cannon', 'Cannon level 2.avif'), avifSequence);
  await writeFile(path.join(root, 'Bomb', 'Bomb triggered.webp'), webpSequence);
  await writeFile(path.join(root, 'Wall', 'Wall Level 1 angle 0.png'), pngStill);
  await writeFile(path.join(root, 'Asset manifest.csv'), [
    'Name,Level,Look,Action,FileName,URL',
    'Cannon,1,lv-1,active,Cannon active.avif,https://assets.invalid/cannon/active',
    'Cannon,1,lv-1,idle,Cannon idle.avif,https://assets.invalid/cannon/idle',
    'Bomb,1,lv-1,triggered,Bomb triggered.webp,https://assets.invalid/bomb/triggered',
    'Unknown Hut,1,lv-1,idle,ignored.avif,https://assets.invalid/ignored',
  ].join('\n'));
  await writeFile(path.join(root, 'Wall', 'Wall stills manifest.csv'), [
    'Level,Look,Action,Angle,FileName,URL',
    '1,lv-1,idle,0,Wall Level 1 angle 0.png,https://assets.invalid/wall/still',
    '1,lv-1,idle,1,Wall Level 1 angle 1.png,https://assets.invalid/wall/other-angle',
  ].join('\n'));
  return root;
}

test('builds a deterministic exact-level manifest with preferred idle animation and still fallback', async (t) => {
  const root = await fixture();
  t.after(() => rm(root, { recursive: true, force: true }));

  const first = await buildPrivateManifest({ assetRoot: root });
  const second = await buildPrivateManifest({ assetRoot: root });
  assert.deepEqual(first, second);
  assert.equal(first.schema, 'weight-lab-private-assets/v1');
  assert.equal(first.records.length, 3);
  assert.equal(first.coverage.defense.animated, 1);
  assert.equal(first.coverage.trap.animated, 1);
  assert.equal(first.coverage.wall.still, 1);
  const cannon = first.records.find(({ key }) => key === 'cannon');
  assert.equal(cannon.animation.relativePath, 'Cannon/Cannon idle.avif');
  assert.equal(cannon.animation.sourceUrl, 'https://assets.invalid/cannon/idle');
  assert.equal(cannon.animation.mediaType, 'image/avif');
  assert.equal(cannon.still, null);
  const bomb = first.records.find(({ key }) => key === 'bomb');
  assert.equal(bomb.animation.mediaType, 'image/webp');
  assert.equal(bomb.animation.animated, true);
  const wall = first.records.find(({ key }) => key === 'wall');
  assert.equal(wall.animation, null);
  assert.equal(wall.still.relativePath, 'Wall/Wall Level 1 angle 0.png');
});

test('includes supplemental-only exact levels and deduplicates repeated path and hash candidates', async (t) => {
  const root = await fixture();
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(path.join(root, 'Remaining Buildings Manifest.csv'), [
    'Name,Level,Look,Action,FileName,URL',
    'Cannon,1,lv-1,idle,Cannon idle.avif,https://assets.invalid/cannon/repeated-source',
    'Cannon,2,lv-2,idle,Cannon level 2.avif,https://assets.invalid/cannon/level-2',
  ].join('\n'));
  const manifest = await buildPrivateManifest({ assetRoot: root });
  assert.equal(manifest.records.filter(({ key }) => key === 'cannon').length, 2);
  assert.equal(manifest.coverage.defense.animated, 2);
  assert.equal(manifest.deduplicatedCandidates, 1);
  assert.equal(manifest.records.find(({ key, level }) => key === 'cannon' && level === 2).animation.relativePath, 'Cannon/Cannon level 2.avif');
  assert.equal(manifest.records.find(({ key, level }) => key === 'cannon' && level === 1).animation.sourceUrl, 'https://assets.invalid/cannon/idle');
});

test('rejects unsafe paths instead of guessing a level asset', async (t) => {
  const root = await fixture();
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(path.join(root, 'Asset manifest.csv'), [
    'Name,Level,Look,Action,FileName,URL',
    'Cannon,1,lv-1,idle,../outside.avif,https://assets.invalid/cannon/bad',
  ].join('\n'));
  await assert.rejects(buildPrivateManifest({ assetRoot: root }), /unsafe|outside|missing/i);
});

test('rejects missing and mislabeled mapped files', async (t) => {
  const root = await fixture();
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(path.join(root, 'Cannon', 'not-avif.avif'), pngStill);
  await writeFile(path.join(root, 'Asset manifest.csv'), [
    'Name,Level,Look,Action,FileName,URL',
    'Cannon,1,lv-1,idle,not-avif.avif,https://assets.invalid/cannon/wrong-type',
  ].join('\n'));
  await assert.rejects(buildPrivateManifest({ assetRoot: root }), /unsupported or mislabeled/);
  await writeFile(path.join(root, 'Asset manifest.csv'), [
    'Name,Level,Look,Action,FileName,URL',
    'Cannon,1,lv-1,idle,missing.avif,https://assets.invalid/cannon/missing',
  ].join('\n'));
  await assert.rejects(buildPrivateManifest({ assetRoot: root }));
});

test('refuses to derive private source manifests from inside the public repository', async () => {
  await assert.rejects(buildPrivateManifest({ assetRoot: process.cwd() }), /outside the public repository/);
});
