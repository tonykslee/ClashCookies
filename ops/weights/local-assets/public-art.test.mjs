import assert from 'node:assert/strict';
import test from 'node:test';
import { loadPublicAssetManifest, parsePublicAssetManifest, publicAssetsEnabled } from './public-art.mjs';

const digest = 'a'.repeat(64);
const payload = {
  schema: 'weight-lab-public-assets/v1',
  assets: [{
    key: 'cannon', level: 1,
    animation: { url: `/assets/weight-lab/${digest}.avif`, mediaType: 'image/avif', sha256: digest, bytes: 24, animated: true },
    still: null,
  }],
};

test('public assets activate only on the canonical HTTPS site or explicit loopback preview', () => {
  assert.equal(publicAssetsEnabled(new URL('https://weightlab.duskhq.xyz/')), true);
  assert.equal(publicAssetsEnabled(new URL('http://127.0.0.1:8766/?public-assets=1')), true);
  assert.equal(publicAssetsEnabled(new URL('http://127.0.0.1:8766/')), false);
  assert.equal(publicAssetsEnabled(new URL('https://weights.duskhq.xyz/')), false);
  assert.equal(publicAssetsEnabled(new URL('https://attacker.invalid/?public-assets=1')), false);
});

test('parses only exact supported catalog levels and same-origin hash-named assets', () => {
  const mapped = parsePublicAssetManifest(payload);
  assert.deepEqual(mapped.get('cannon:1'), {
    animationUrl: `/assets/weight-lab/${digest}.avif`, animationType: 'image/avif',
    stillUrl: null, stillType: null,
  });
  for (const patch of [
    { schema: 'bad' },
    { assets: [{ ...payload.assets[0], level: 999 }] },
    { assets: [payload.assets[0], payload.assets[0]] },
    { assets: [{ ...payload.assets[0], animation: { ...payload.assets[0].animation, url: 'https://elsewhere.invalid/a.avif' } }] },
    { assets: [{ ...payload.assets[0], animation: { ...payload.assets[0].animation, url: '/assets/weight-lab/../file.avif' } }] },
    { assets: [{ ...payload.assets[0], animation: { ...payload.assets[0].animation, url: `/assets/weight-lab/${digest}.webp` } }] },
  ]) assert.throws(() => parsePublicAssetManifest({ schema: 'weight-lab-public-assets/v1', ...patch }));
});

test('fetches the sanitized mapping without credentials and falls back empty when absent', async () => {
  let request;
  const enabled = await loadPublicAssetManifest(new URL('https://weightlab.duskhq.xyz/'), async (...args) => {
    request = args;
    return { ok: true, json: async () => payload };
  });
  assert.equal(enabled.has('cannon:1'), true);
  assert.equal(request[0], '/assets/weight-lab/manifest.json');
  assert.deepEqual(request[1], { credentials: 'omit', cache: 'no-store' });
  assert.equal((await loadPublicAssetManifest(new URL('https://weightlab.duskhq.xyz/'), async () => ({ ok: false }))).size, 0);
});

test('parses building pictures by exact building ID and level, and rejects anything else', () => {
  const still = { url: `/assets/weight-lab/${digest}.webp`, mediaType: 'image/webp', sha256: digest, bytes: 24, animated: false };
  const withBuildings = (buildings) => parsePublicAssetManifest({ ...payload, buildings });
  const mapped = withBuildings([{ id: 1000070, level: 7, still }]);
  assert.equal(mapped.buildings.get('1000070:7').stillUrl, still.url);
  assert.equal(parsePublicAssetManifest(payload).buildings.size, 0, 'older packages have none');
  for (const bad of [
    [{ id: 999, level: 1, still }],
    [{ id: 1000070, level: 0, still }],
    [{ id: 1000070, level: 1, still }, { id: 1000070, level: 1, still }],
    [{ id: 1000070, level: 1, still: { ...still, url: 'https://assets.clashk.ing/a.webp' } }],
    [{ id: 1000070, level: 1, still: null }],
  ]) assert.throws(() => withBuildings(bad));
});
