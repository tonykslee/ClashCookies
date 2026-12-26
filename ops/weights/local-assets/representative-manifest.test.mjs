import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { buildPrivateRepresentativeManifest } from './representative-manifest.mjs';

const avif = Buffer.from([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x61, 0x76, 0x69, 0x73, 0, 0, 0, 0, 0x61, 0x76, 0x69, 0x73, 0, 0, 0, 0]);
const webp = Buffer.alloc(30);
webp.write('RIFF', 0); webp.writeUInt32LE(22, 4); webp.write('WEBP', 8); webp.write('VP8X', 12); webp.writeUInt32LE(10, 16); webp[20] = 0x02;
const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);

test('selects one exact Level 1 idle representative per supported name and reports gaps', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'weight-representatives-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const buildings = path.join(root, 'buildings');
  const troops = path.join(root, 'troops');
  await mkdir(path.join(buildings, 'Squad Barracks'), { recursive: true });
  await mkdir(path.join(buildings, 'Town Hall'), { recursive: true });
  await mkdir(path.join(troops, 'home', 'yeti'), { recursive: true });
  await writeFile(path.join(buildings, 'Squad Barracks', 'idle.avif'), avif);
  await writeFile(path.join(buildings, 'Town Hall', 'idle.png'), png);
  await writeFile(path.join(troops, 'home', 'yeti', 'idle.webp'), webp);
  await writeFile(path.join(buildings, 'Remaining Buildings Manifest.csv'), [
    'Name,Level,Look,Action,FileName,URL',
    'Squad Barracks,1,lv-1,idle,idle.avif,https://source.invalid/squad',
  ].join('\n'));
  await writeFile(path.join(buildings, 'Asset manifest.csv'), [
    'Name,Level,Look,Action,FileName,URL',
    'Town Hall,1,lv-1,idle,idle.png,https://source.invalid/town-hall',
  ].join('\n'));
  await writeFile(path.join(troops, 'troop-manifest.csv'), [
    'Group,ID,Name,Level,Look,Action,Variant,RelPath,URL',
    'home,yeti,Yeti,1,lv-1,idle,Angle 1,home\\yeti\\idle.webp,https://source.invalid/yeti',
    'home,yeti,Yeti,1,lv-1,attack,Angle 1,home\\yeti\\idle.webp,https://source.invalid/attack',
    'home,yeti,Yeti,2,lv-2,idle,Angle 1,home\\yeti\\idle.webp,https://source.invalid/later',
  ].join('\n'));
  const manifest = await buildPrivateRepresentativeManifest({ buildingRoot: buildings, troopRoot: troops });
  assert.equal(manifest.records.length, 3);
  assert.deepEqual(manifest.records.map(({ category, id }) => `${category}:${id}`), ['building:1000001', 'building:1000106', 'troops:4000053']);
  assert.equal(manifest.records.find(({ id }) => id === 1000001).still.relativePath, 'Town Hall/idle.png');
  assert.equal(manifest.records.find(({ id }) => id === 1000001).animation, null);
  assert.equal(manifest.records.find(({ id }) => id === 1000106).animation.relativePath, 'Squad Barracks/idle.avif');
  assert.equal(manifest.records.find(({ id }) => id === 4000053).animation.relativePath, 'home/yeti/idle.webp');
  assert.equal(manifest.missing.some(({ id }) => id === 1000106 || id === 4000053), false);
  assert.equal(JSON.stringify(manifest).includes('source.invalid'), false);
});
