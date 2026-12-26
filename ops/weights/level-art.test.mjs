import test from 'node:test';
import assert from 'node:assert/strict';
import { artGeometry } from './level-art.mjs';
import { parsePublicAssetManifest } from './local-assets/public-art.mjs';

const frame = { width: 200, height: 400, bounds: [0.25, 0.5, 0.5, 0.5] };

test('mass fit gives every drawing the same visible area and box fit keeps it inside the square', () => {
  for (const shape of [frame, { width: 300, height: 100, bounds: [0, 0, 1, 1] }]) {
    const mass = artGeometry(shape, 'mass');
    assert.ok(Math.abs(mass.boxWidth * mass.boxHeight - 1) < 1e-9);
    const box = artGeometry(shape, 'box');
    assert.equal(Math.max(box.boxWidth, box.boxHeight), 1);
  }
});

test('image placement cancels the transparent padding around the drawing', () => {
  const { boxWidth, boxHeight, image } = artGeometry(frame, 'box');
  assert.deepEqual([boxWidth, boxHeight], [0.5, 1]);
  assert.deepEqual(image, { width: 200, height: 200, left: -50, top: -100 });
});

test('package bounds are optional and rejected when they fall outside the image', () => {
  const sha256 = 'a'.repeat(64);
  const still = { url: `/assets/weight-lab/${sha256}.webp`, mediaType: 'image/webp', sha256, bytes: 10, animated: false };
  const parse = (extra) => parsePublicAssetManifest({ schema: 'weight-lab-public-assets/v1', assets: [{ key: 'cannon', level: 1, animation: null, still, ...extra }] }).get('cannon:1');
  assert.equal(parse({}).frame, undefined, 'packages made before stills keep working');
  assert.deepEqual(parse({ frame }).frame, frame);
  for (const bad of [{ ...frame, bounds: [0.6, 0, 0.6, 1] }, { ...frame, bounds: [0, 0, 0, 1] }, { ...frame, width: 0 }, { ...frame, bounds: ['0', 0, 1, 1] }]) assert.throws(() => parse({ frame: bad }), /invalid public art frame/);
});
