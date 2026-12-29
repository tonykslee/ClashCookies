import { representativeArtForBuild } from './active-build-art.mjs';
import { artworkFor } from './asset-map.mjs';
import { loadPrivatePreviewManifest, selectPrivateArtSource } from './local-assets/private-art.mjs';
import { loadPublicAssetManifest } from './local-assets/public-art.mjs';

const calm = globalThis.matchMedia?.('(prefers-reduced-motion: reduce)');
const frames = new Map();
let exact = new Map();
let representatives = new Map();
let buildings = new Map();

/** Load the packaged and loopback-only art maps. Returns whether any artwork was found. */
export async function loadArt(location) {
  const [publicAssets, privateAssets] = await Promise.all([loadPublicAssetManifest(location), loadPrivatePreviewManifest(location)]);
  exact = new Map([...publicAssets, ...privateAssets]);
  representatives = publicAssets.representatives ?? new Map();
  buildings = publicAssets.buildings ?? new Map();
  return exact.size + representatives.size + buildings.size > 0;
}

/**
 * Turn the measured drawing bounds into sizes, so artwork is scaled by what is visible instead of by its padding.
 * fit 'box' keeps the drawing inside a square of --s. fit 'mass' gives it an area of --s squared, so two items
 * can be compared by how much of the page they cover.
 */
export function artGeometry({ width, height, bounds: [x, y, w, h] }, fit) {
  const ratio = (w * width) / (h * height);
  const [boxWidth, boxHeight] = fit === 'mass' ? [Math.sqrt(ratio), 1 / Math.sqrt(ratio)] : ratio > 1 ? [1, 1 / ratio] : [ratio, 1];
  return { boxWidth, boxHeight, image: { width: 100 / w, height: 100 / h, left: (-100 * x) / w, top: (-100 * y) / h } };
}

/** Show the animation only while it is on screen and wanted, otherwise the still. */
function paint(state) {
  const { image, art, fallbackUrl } = state;
  if (state.visible) state.seen = true;
  if (!state.seen) return;
  const still = state.stillFailed ? null : art.stillUrl;
  const source = selectPrivateArtSource({
    local: art, visible: state.visible && !document.hidden, animationFailed: state.animationFailed, stillFailed: state.stillFailed,
    fallbackUrl: still ?? fallbackUrl, reducedMotion: calm?.matches === true || (!state.live && Boolean(still)),
  });
  // Measured bounds belong to the packaged art, so any other image is simply fitted to the box.
  state.node.classList.toggle('art-whole', !art.frame || source === fallbackUrl);
  if (source) { if (image.getAttribute('src') !== source) image.src = source; } else image.removeAttribute('src');
  state.initials.hidden = Boolean(source) || (!state.visible && Boolean(art.animationUrl));
}
const observer = 'IntersectionObserver' in globalThis ? new IntersectionObserver((entries) => {
  for (const entry of entries) {
    const state = frames.get(entry.target);
    if (state) { state.visible = entry.isIntersecting; paint(state); }
  }
}, { rootMargin: '48px' }) : null;
const repaint = () => { for (const state of frames.values()) paint(state); };
calm?.addEventListener('change', repaint);
globalThis.document?.addEventListener('visibilitychange', repaint);

/** Stop animations inside a container before its content is replaced. */
export function releaseArt(root) {
  for (const [node, state] of frames) {
    if (!root.contains(node)) continue;
    observer?.unobserve(node);
    state.image.removeAttribute('src');
    frames.delete(node);
  }
}

function render(art, fallbackUrl, name, { fit = 'box', live = false } = {}) {
  const node = document.createElement('span');
  node.className = 'art';
  node.setAttribute('aria-hidden', 'true');
  const initials = document.createElement('span');
  initials.className = 'art-none';
  initials.textContent = name.split(/\s+/).map((part) => part[0]).join('').slice(0, 2);
  node.append(initials);
  if (!art && !fallbackUrl) return node;
  const image = document.createElement('img');
  image.alt = '';
  image.decoding = 'async';
  if (art?.frame) {
    const { boxWidth, boxHeight, image: place } = artGeometry(art.frame, fit);
    node.style.setProperty('--w', boxWidth.toFixed(3));
    node.style.setProperty('--h', boxHeight.toFixed(3));
    for (const [side, value] of Object.entries(place)) image.style[side] = `${value.toFixed(1)}%`;
  }
  node.append(image);
  const state = { node, image, initials, fallbackUrl, live, art: art ?? { animationUrl: null, stillUrl: null }, visible: !observer, seen: false, animationFailed: false, stillFailed: false };
  image.addEventListener('error', () => {
    const failed = image.getAttribute('src');
    if (failed && failed === state.art.animationUrl) state.animationFailed = true;
    else if (failed && failed === state.art.stillUrl) state.stillFailed = true;
    else if (failed) state.fallbackUrl = null;
    else return;
    paint(state);
  });
  initials.hidden = true;
  frames.set(node, state);
  if (observer) observer.observe(node); else paint(state);
  return node;
}

/** Artwork for one exact item level, or its initials when that level has none. */
export function artNode(key, level, name, options) {
  return render(exact.get(`${key}:${level}`), artworkFor(key, level)?.path ?? null, name, options);
}

/** The picture of one non-defense building at its level, or null when the package has none. */
export function buildingArtNode(id, level, name) {
  // The export can omit the Crafting Station's level; it has a single picture.
  const art = buildings.get(`${id}:${id === 1000097 ? level || 1 : level}`);
  return art ? render(art, null, name) : null;
}

/** Artwork for an active build. A building shows its level's picture; other items may use a Level 1 representative. */
export function buildArtNode(build) {
  const level = build.currentLevel === 0 ? build.pendingLevel : build.currentLevel;
  const picture = build.category === 'building' ? buildingArtNode(build.id, level, build.name) : null;
  if (picture) return picture;
  const representative = representativeArtForBuild(build, representatives);
  if (!representative) return artNode(build.key, level, build.name);
  const node = render(representative, null, build.name);
  node.classList.add('representative-art');
  node.title = `Representative Level 1 artwork; current level is ${level ?? 'unknown'}`;
  return node;
}
