import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildPublicAssetPackage } from './public-package.mjs';

const image = Buffer.from([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x61, 0x76, 0x69, 0x73, 0, 0, 0, 0, 0x61, 0x76, 0x69, 0x73, 0, 0, 0, 0]);
const digest = createHash('sha256').update(image).digest('hex');

test('packs only referenced original content as hash-named bytes and a sanitized exact-level map', async (t) => {
  const scratch = await mkdtemp(path.join(os.tmpdir(), 'weight-public-package-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const sourceRoot = path.join(scratch, 'source');
  const outputDirectory = path.join(scratch, 'release');
  await mkdir(path.join(sourceRoot, 'Cannon'), { recursive: true });
  await writeFile(path.join(sourceRoot, 'Cannon', 'Cannon idle.avif'), image);
  const descriptor = { relativePath: 'Cannon/Cannon idle.avif', sourceUrl: 'https://source.invalid/private', sha256: digest, bytes: image.length, mediaType: 'image/avif', animated: true, action: 'idle' };
  const result = await buildPublicAssetPackage({
    privateManifest: { schema: 'weight-lab-private-assets/v1', assetRoot: sourceRoot, records: [
      { key: 'cannon', level: 1, animation: descriptor, still: null },
      { key: 'cannon', level: 2, animation: descriptor, still: null },
    ] },
    outputDirectory,
  });
  const publicManifestText = await readFile(path.join(outputDirectory, 'assets', 'weight-lab', 'manifest.json'), 'utf8');
  const publicManifest = JSON.parse(publicManifestText);
  const filename = `${digest}.avif`;
  assert.equal(publicManifest.schema, 'weight-lab-public-assets/v1');
  assert.equal(publicManifest.assets.length, 2);
  assert.equal(publicManifest.assets[0].animation.url, `/assets/weight-lab/${filename}`);
  assert.equal(result.uniqueFiles, 1);
  assert.equal(result.mappedLevels, 2);
  assert.equal(result.bytes, image.length + Buffer.byteLength(publicManifestText));
  assert.deepEqual(await readFile(path.join(outputDirectory, 'assets', 'weight-lab', filename)), image);
  assert.equal(publicManifestText.includes(sourceRoot), false);
  assert.equal(publicManifestText.includes('sourceUrl'), false);
  assert.equal(publicManifestText.includes('source.invalid'), false);
  assert.match(await readFile(path.join(outputDirectory, 'SHA256SUMS'), 'utf8'), new RegExp(digest));
});

test('rejects non-defense records and any source whose original hash no longer matches', async (t) => {
  const scratch = await mkdtemp(path.join(os.tmpdir(), 'weight-public-package-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const sourceRoot = path.join(scratch, 'source');
  await mkdir(path.join(sourceRoot, 'Cannon'), { recursive: true });
  await writeFile(path.join(sourceRoot, 'Cannon', 'Cannon idle.avif'), image);
  const descriptor = { relativePath: 'Cannon/Cannon idle.avif', sha256: digest, bytes: image.length, mediaType: 'image/avif', animated: true };
  await assert.rejects(buildPublicAssetPackage({
    privateManifest: { schema: 'weight-lab-private-assets/v1', assetRoot: sourceRoot, records: [{ key: 'barbarian', level: 1, animation: descriptor }] },
    outputDirectory: path.join(scratch, 'troops'),
  }), /not an approved defense, trap, or wall/);
  await assert.rejects(buildPublicAssetPackage({
    privateManifest: { schema: 'weight-lab-private-assets/v1', assetRoot: sourceRoot, records: [{ key: 'cannon', level: 1, animation: { ...descriptor, sha256: 'b'.repeat(64) } }] },
    outputDirectory: path.join(scratch, 'tampered'),
  }), /hash mismatch/);
});
