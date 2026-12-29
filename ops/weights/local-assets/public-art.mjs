import { recommendationItems } from '../weight-data.mjs';
import { representativeItem } from '../active-build-art.mjs';

const publicAssetRoute = /^\/assets\/weight-lab\/([a-f0-9]{64})\.(avif|png|webp)$/;
const typeByExtension = { avif: 'image/avif', png: 'image/png', webp: 'image/webp' };

/** Enable packaged art only on its canonical HTTPS hostname or an explicit loopback preview. */
export function publicAssetsEnabled(location) {
  const url = location instanceof URL ? location : new URL(location.href);
  if (url.hostname === 'weightlab.duskhq.xyz' && url.protocol === 'https:') return true;
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  return url.protocol === 'http:' && loopback && new URLSearchParams(url.search).get('public-assets') === '1';
}

/** Accept only measured drawing bounds that lie inside the image. Older packages have none. */
function parseFrame(frame) {
  if (frame === null || frame === undefined) return {};
  const inside = (start, size) => Number.isFinite(start) && Number.isFinite(size) && start >= 0 && size > 0 && start + size <= 1.002;
  const { width, height, bounds } = frame;
  if (!Number.isSafeInteger(width) || width < 1 || !Number.isSafeInteger(height) || height < 1 || !Array.isArray(bounds) || bounds.length !== 4
    || !inside(bounds[0], bounds[2]) || !inside(bounds[1], bounds[3])) throw new Error('invalid public art frame');
  return { frame: { width, height, bounds: [...bounds] } };
}

/** Parse only sanitized mappings to exact catalog levels and content-addressed same-origin paths. */
export function parsePublicAssetManifest(payload) {
  if (payload?.schema !== 'weight-lab-public-assets/v1' || !Array.isArray(payload.assets)) {
    throw new Error('invalid public Weight Lab asset manifest');
  }
  const map = new Map();
  for (const asset of payload.assets) {
    const item = recommendationItems[asset.key];
    if (typeof asset.key !== 'string' || !/^[A-Za-z][A-Za-z0-9]*$/.test(asset.key)
      || !Number.isSafeInteger(asset.level) || asset.level < 1 || !item || !['defense', 'trap', 'wall'].includes(item.category)
      || !Object.hasOwn(item.staticWeight, asset.level)) {
      throw new Error('invalid public exact item-level mapping');
    }
    const id = `${asset.key}:${asset.level}`;
    if (map.has(id)) throw new Error('duplicate public item-level mapping: ' + id);
    const validate = (descriptor, animated) => {
      if (descriptor === null || descriptor === undefined) return null;
      const match = typeof descriptor.url === 'string' && publicAssetRoute.exec(descriptor.url);
      if (!match || descriptor.sha256 !== match[1] || descriptor.mediaType !== typeByExtension[match[2]]
        || !Number.isSafeInteger(descriptor.bytes) || descriptor.bytes < 1 || descriptor.animated !== animated) {
        throw new Error('public art must use a verified hash-named asset route');
      }
      if (animated && descriptor.mediaType === 'image/png') throw new Error('PNG cannot be used as animation art');
      return descriptor;
    };
    const animation = validate(asset.animation, true);
    const still = validate(asset.still, false);
    if (!animation && !still) throw new Error('public item-level mapping has no art: ' + id);
    map.set(id, {
      animationUrl: animation?.url ?? null,
      animationType: animation?.mediaType ?? null,
      stillUrl: still?.url ?? null,
      stillType: still?.mediaType ?? null,
      ...parseFrame(asset.frame),
    });
  }
  const representatives = new Map();
  if (payload.representatives !== undefined && !Array.isArray(payload.representatives)) {
    throw new Error('invalid public representative mappings');
  }
  for (const asset of payload.representatives ?? []) {
    if (!Number.isSafeInteger(asset.id) || asset.level !== 1 || typeof asset.category !== 'string'
      || ['defense', 'trap', 'wall'].includes(asset.category)
      || !representativeItem(asset.id, asset.category)) {
      throw new Error('invalid public Level 1 representative mapping');
    }
    const id = `${asset.category}:${asset.id}`;
    if (representatives.has(id)) throw new Error(`duplicate public representative mapping: ${id}`);
    const validate = (descriptor, animated) => {
      if (descriptor === null || descriptor === undefined) return null;
      const match = typeof descriptor.url === 'string' && publicAssetRoute.exec(descriptor.url);
      if (!match || descriptor.sha256 !== match[1] || descriptor.mediaType !== typeByExtension[match[2]]
        || !Number.isSafeInteger(descriptor.bytes) || descriptor.bytes < 1 || descriptor.animated !== animated) {
        throw new Error('public art must use a verified hash-named asset route');
      }
      if (animated && descriptor.mediaType === 'image/png') throw new Error('PNG cannot be used as animation art');
      return descriptor;
    };
    const animation = validate(asset.animation, true);
    const still = validate(asset.still, false);
    if (!animation && !still) throw new Error('public representative mapping has no art: ' + id);
    representatives.set(id, {
      animationUrl: animation?.url ?? null,
      animationType: animation?.mediaType ?? null,
      stillUrl: still?.url ?? null,
      stillType: still?.mediaType ?? null,
      ...parseFrame(asset.frame),
    });
  }
  const buildings = new Map();
  if (payload.buildings !== undefined && !Array.isArray(payload.buildings)) {
    throw new Error('invalid public building pictures');
  }
  for (const asset of payload.buildings ?? []) {
    if (!Number.isSafeInteger(asset.level) || asset.level < 1 || !representativeItem(asset.id, 'building')) {
      throw new Error('invalid public building picture');
    }
    const id = `${asset.id}:${asset.level}`;
    if (buildings.has(id)) throw new Error(`duplicate public building picture: ${id}`);
    const still = asset.still;
    const match = typeof still?.url === 'string' && publicAssetRoute.exec(still.url);
    if (!match || still.sha256 !== match[1] || still.mediaType !== typeByExtension[match[2]]
      || !Number.isSafeInteger(still.bytes) || still.bytes < 1 || still.animated !== false) {
      throw new Error('public art must use a verified hash-named asset route');
    }
    buildings.set(id, { animationUrl: null, animationType: null, stillUrl: still.url, stillType: still.mediaType, ...parseFrame(asset.frame) });
  }
  map.representatives = representatives;
  map.buildings = buildings;
  return map;
}

/** Missing or invalid package manifests leave existing verified art and initials in place. */
export async function loadPublicAssetManifest(location, fetcher = globalThis.fetch) {
  if (!publicAssetsEnabled(location)) return new Map();
  try {
    const response = await fetcher('/assets/weight-lab/manifest.json', { credentials: 'omit', cache: 'no-store' });
    if (!response.ok) return new Map();
    return parsePublicAssetManifest(await response.json());
  } catch {
    return new Map();
  }
}
