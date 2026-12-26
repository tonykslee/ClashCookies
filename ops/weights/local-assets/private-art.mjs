import { recommendationItems } from '../weight-data.mjs';

const opaqueLocalRoute = /^\/local-assets\/file\/[a-f0-9]{64}$/;
const allowedMediaTypes = new Set(['image/avif', 'image/png', 'image/webp']);

/** Opt in only on a loopback local preview, never on the public page. */
export function localPreviewEnabled(location) {
  const host = location.hostname;
  const loopback = host === '127.0.0.1' || host === 'localhost' || host === '[::1]';
  return location.protocol === 'http:' && loopback && new URLSearchParams(location.search).get('private-assets') === '1';
}

/** Convert a server-scrubbed manifest to exact item-level local URLs. */
export function parsePrivatePreviewManifest(payload) {
  if (payload?.schema !== 'weight-lab-private-preview/v1' || !Array.isArray(payload.assets)) {
    throw new Error('invalid private preview manifest');
  }
  const map = new Map();
  for (const asset of payload.assets) {
    const item = recommendationItems[asset.key];
    if (typeof asset.key !== 'string' || !/^[A-Za-z][A-Za-z0-9]*$/.test(asset.key)
      || !Number.isSafeInteger(asset.level) || asset.level < 1 || !item || !Object.hasOwn(item.staticWeight, asset.level)) {
      throw new Error('invalid exact private item-level mapping');
    }
    const id = asset.key + ':' + asset.level;
    if (map.has(id)) throw new Error('duplicate private item-level mapping: ' + id);
    const validate = (descriptor) => {
      if (descriptor === null || descriptor === undefined) return null;
      if (typeof descriptor.url !== 'string' || !opaqueLocalRoute.test(descriptor.url)) {
        throw new Error('private art must use a local opaque route on the same origin');
      }
      if (!allowedMediaTypes.has(descriptor.mediaType)) throw new Error('unsupported private art media type');
      return descriptor;
    };
    const animation = validate(asset.animation);
    const still = validate(asset.still);
    if (!animation && !still) throw new Error('private item-level mapping has no art: ' + id);
    if (animation && !['image/avif', 'image/webp'].includes(animation.mediaType)) {
      throw new Error('animation must use an AVIF or WebP image sequence');
    }
    map.set(id, {
      animationUrl: animation ? animation.url : null,
      animationType: animation ? animation.mediaType : null,
      stillUrl: still ? still.url : null,
      stillType: still ? still.mediaType : null,
    });
  }
  return map;
}

/** Keep AVIF unloaded outside view and choose a still for reduced motion or a failed animation. */
export function selectPrivateArtSource({ local, visible, reducedMotion, animationFailed = false, stillFailed = false, fallbackUrl = null }) {
  if (!visible) return fallbackUrl;
  if ((reducedMotion || animationFailed || !local.animationUrl) && local.stillUrl && !stillFailed) return local.stillUrl;
  if (visible && !reducedMotion && !animationFailed && local.animationUrl) return local.animationUrl;
  return fallbackUrl;
}

/** Fetch the opt-in preview manifest; failure leaves verified public art and initials in place. */
export async function loadPrivatePreviewManifest(location, fetcher = globalThis.fetch) {
  if (!localPreviewEnabled(location)) return new Map();
  try {
    const response = await fetcher('/local-assets/manifest.json', { credentials: 'omit', cache: 'no-store' });
    if (!response.ok) return new Map();
    return parsePrivatePreviewManifest(await response.json());
  } catch {
    return new Map();
  }
}
