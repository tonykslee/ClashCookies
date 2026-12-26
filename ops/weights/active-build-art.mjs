import { itemsById } from './weight-data.mjs';
import { weightedInventoryRows } from './inventory-weight-data.mjs';

// Verified Home Village building IDs from ClashKingInc/clashy.py coc/static/static_data.json,
// Git blob 71ed75d6d186171c79a9d9061dbd32fdc4635bea (village === "home").
// Keep this small identity allowlist separate from weight/scoring data.
const pinnedHomeBuildingItems = Object.freeze([
  [1000000, 'Army Camp'], [1000001, 'Town Hall'], [1000002, 'Elixir Collector'],
  [1000003, 'Elixir Storage'], [1000004, 'Gold Mine'], [1000005, 'Gold Storage'],
  [1000006, 'Barracks'], [1000007, 'Laboratory'], [1000014, 'Clan Castle'],
  [1000015, "Builder's Hut"], [1000020, 'Spell Factory'], [1000023, 'Dark Elixir Drill'],
  [1000024, 'Dark Elixir Storage'], [1000026, 'Dark Barracks'], [1000029, 'Dark Spell Factory'],
  [1000059, 'Workshop'], [1000064, "B.O.B's Hut"], [1000068, 'Pet House'],
  [1000070, 'Blacksmith'], [1000071, 'Hero Hall'], [1000093, 'Helper Hut'],
  [1000105, 'Guardian Shrine'], [1000106, 'Squad Barracks'],
].map(([id, name]) => Object.freeze({ id, name, category: 'building' })));

const existingDefensiveIds = new Set(Object.values(itemsById)
  .filter((item) => ['defense', 'trap', 'wall'].includes(item.category)).map(({ id }) => id));
const activeBuildItems = [
  ...Object.values(itemsById).filter((item) => !['defense', 'trap', 'wall'].includes(item.category)),
  ...Object.values(weightedInventoryRows).flat(),
  ...pinnedHomeBuildingItems.filter(({ id }) => !existingDefensiveIds.has(id)),
];
const seenActiveBuildItems = new Set();

export const activeBuildArtCatalog = Object.freeze([
  ...activeBuildItems.filter((item) => {
    const key = `${item.category}:${item.id}`;
    if (seenActiveBuildItems.has(key)) return false;
    seenActiveBuildItems.add(key);
    return true;
  }),
]);

export function representativeItem(id, category) {
  return activeBuildArtCatalog.find((item) => item.id === id && item.category === category) ?? null;
}

/** Resolve only verified Level 1 art for non-defense Active Builds. */
export function representativeArtForBuild(build, representativeAssets) {
  if (['defense', 'trap', 'wall'].includes(build.category)) return null;
  return representativeAssets.get(`${build.category}:${build.id}`) ?? null;
}
