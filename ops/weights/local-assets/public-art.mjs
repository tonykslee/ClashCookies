import { recommendationItems } from '../weight-data.mjs';

const publicAssetRoute = /^\/assets\/weight-lab\/([a-f0-9]{64})\.(avif|png|webp)$/;
const typeByExtension = { avif: 'image/avif', png: 'image/png', webp: 'image/webp' };

/** Enable packaged art only on its canonical HTTPS hostname or an explicit loopback preview. */
export function publicAssetsEnabled(location) {
  const url = location instanceof URL ? location : new URL(location.href);
  if (url.hostname === 'weightlab.duskhq.xyz' && url.protocol === 'https:') return true;
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  return url.protocol === 'http:' && loopback && new URLSearchParams(url.search).get('public-assets') === '1';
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
    });
  }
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
