import assert from 'node:assert/strict';
import test from 'node:test';
import { localPreviewEnabled, parsePrivatePreviewManifest, selectPrivateArtSource } from './private-art.mjs';

const hash = 'a'.repeat(64);

test('parses only exact item-level local routes and never accepts a remote or disk path', () => {
  const map = parsePrivatePreviewManifest({
    schema: 'weight-lab-private-preview/v1',
    assets: [{
      key: 'cannon',
      level: 2,
      animation: { url: '/local-assets/file/' + hash, mediaType: 'image/avif' },
      still: { url: '/local-assets/file/' + 'b'.repeat(64), mediaType: 'image/png' },
    }],
  });
  assert.deepEqual(map.get('cannon:2'), {
    animationUrl: '/local-assets/file/' + hash,
    animationType: 'image/avif',
    stillUrl: '/local-assets/file/' + 'b'.repeat(64),
    stillType: 'image/png',
  });
  assert.equal(map.has('cannon:1'), false);
  assert.throws(() => parsePrivatePreviewManifest({
    schema: 'weight-lab-private-preview/v1',
    assets: [{ key: 'cannon', level: 999, animation: { url: '/local-assets/file/' + hash, mediaType: 'image/avif' } }],
  }), /exact private item-level/);
  assert.throws(() => parsePrivatePreviewManifest({
    schema: 'weight-lab-private-preview/v1',
    assets: [{ key: 'cannon', level: 2, animation: { url: 'https://assets.invalid/image.avif', mediaType: 'image/avif' } }],
  }), /local opaque route/);
});

test('private local asset loading requires an explicit loopback query opt-in', () => {
  assert.equal(localPreviewEnabled(new URL('http://127.0.0.1:8766/')), false);
  assert.equal(localPreviewEnabled(new URL('http://127.0.0.1:8766/?private-assets=1')), true);
  assert.equal(localPreviewEnabled(new URL('https://public.example/?private-assets=1')), false);
});

test('selects animation only while visible and still art for reduced motion or animation failure', () => {
  const local = {
    animationUrl: '/local-assets/file/' + hash,
    stillUrl: '/local-assets/file/' + 'b'.repeat(64),
  };
  assert.equal(selectPrivateArtSource({ local, visible: false, reducedMotion: false, fallbackUrl: '/assets/fallback.webp' }), '/assets/fallback.webp');
  assert.equal(selectPrivateArtSource({ local, visible: true, reducedMotion: false, fallbackUrl: '/assets/fallback.webp' }), local.animationUrl);
  assert.equal(selectPrivateArtSource({ local, visible: true, reducedMotion: true, fallbackUrl: '/assets/fallback.webp' }), local.stillUrl);
  assert.equal(selectPrivateArtSource({ local, visible: true, reducedMotion: false, animationFailed: true, fallbackUrl: '/assets/fallback.webp' }), local.stillUrl);
  assert.equal(selectPrivateArtSource({ local: { animationUrl: local.animationUrl, stillUrl: null }, visible: true, reducedMotion: true, fallbackUrl: null }), null);
});

test('shows a visible same-level still when no animation exists and falls back after source failures', () => {
  const stillOnly = { animationUrl: null, stillUrl: '/local-assets/file/' + 'c'.repeat(64) };
  assert.equal(selectPrivateArtSource({ local: stillOnly, visible: true, reducedMotion: false, fallbackUrl: '/assets/fallback.webp' }), stillOnly.stillUrl);
  assert.equal(selectPrivateArtSource({ local: stillOnly, visible: false, reducedMotion: false, fallbackUrl: '/assets/fallback.webp' }), '/assets/fallback.webp');

  const animated = {
    animationUrl: '/local-assets/file/' + 'a'.repeat(64),
    stillUrl: '/local-assets/file/' + 'b'.repeat(64),
  };
  assert.equal(selectPrivateArtSource({ local: animated, visible: true, reducedMotion: false, animationFailed: true, fallbackUrl: '/assets/fallback.webp' }), animated.stillUrl);
  assert.equal(selectPrivateArtSource({ local: animated, visible: true, reducedMotion: false, animationFailed: true, stillFailed: true, fallbackUrl: '/assets/fallback.webp' }), '/assets/fallback.webp');
  assert.equal(selectPrivateArtSource({ local: stillOnly, visible: true, reducedMotion: false, animationFailed: true, fallbackUrl: '/assets/fallback.webp' }), stillOnly.stillUrl);
  assert.equal(selectPrivateArtSource({ local: stillOnly, visible: true, reducedMotion: false, stillFailed: true, fallbackUrl: '/assets/fallback.webp' }), '/assets/fallback.webp');
  assert.equal(selectPrivateArtSource({ local: { animationUrl: null, stillUrl: null }, visible: true, reducedMotion: false, animationFailed: true, fallbackUrl: '/assets/fallback.webp' }), '/assets/fallback.webp');
});
