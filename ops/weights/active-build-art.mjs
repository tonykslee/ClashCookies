import { itemsById } from './weight-data.mjs';
import { weightedInventoryRows } from './inventory-weight-data.mjs';

// The owner confirmed this native export ID from the observed Active Builds row.
const ownerConfirmedActiveBuildItems = Object.freeze({
  1000106: Object.freeze({ id: 1000106, name: 'Squad Barracks', category: 'building' }),
});

export const activeBuildArtCatalog = Object.freeze([
  ...Object.values(itemsById).filter((item) => !['defense', 'trap', 'wall'].includes(item.category)),
  ...Object.values(weightedInventoryRows).flat(),
  ...Object.values(ownerConfirmedActiveBuildItems),
]);

export function representativeItem(id, category) {
  return activeBuildArtCatalog.find((item) => item.id === id && item.category === category) ?? null;
}

/** Resolve only verified Level 1 art for non-defense Active Builds. */
export function representativeArtForBuild(build, representativeAssets) {
  if (['defense', 'trap', 'wall'].includes(build.category)) return null;
  return representativeAssets.get(`${build.category}:${build.id}`) ?? null;
}
