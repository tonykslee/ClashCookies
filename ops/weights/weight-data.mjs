// Selected factual rows only; the source account snapshot is not redistributed.
export const source = Object.freeze({
  capturedOn: '2026-11-23',
  snapshotPath: 'clash-of-clans/weight-data/snapshots/2026-11-23-clashy-71ed75d6.json',
  snapshotBlob: '89b0a0e7d3bc425deccf298eadca533cf5f3dd30',
  provider: 'ClashKingInc/clashy.py',
  providerPath: 'coc/static/static_data.json',
  providerBlob: '71ed75d6d186171c79a9d9061dbd32fdc4635bea',
  providerFileUrl: 'https://github.com/ClashKingInc/clashy.py/blob/main/coc/static/static_data.json',
  officialUrl: 'https://supercell.com/en/games/clashofclans/blog/release-notes/the-clash-of-titans-update-is-rolling-out/',
  countReferenceUrls: Object.freeze({
    17: 'https://www.clashrecord.com/max-levels/th17',
    18: 'https://www.clashrecord.com/max-levels/th18',
    19: 'https://www.clashrecord.com/max-levels/th19',
  }),
  verifiedOn: '2026-12-24',
  redistributionReviewRequired: true,
});

const staticEvidence = 'Selected StrengthWeight rows from the captured processed static data. Values are not independently extracted from the Supercell CDN.';
/** Bind selected weight rows to their Town Hall and action evidence. */
function defense(name, itemSlug, weights, requiredTH, villageLimitByTownHall, policy = 'upgrade-existing') {
  return Object.freeze({
    name,
    staticWeight: Object.freeze(weights),
    requiredTownHall: Object.freeze(requiredTH),
    villageLimitByTownHall: Object.freeze(villageLimitByTownHall),
    unlockTownHall: Math.min(...Object.values(requiredTH)),
    actionPolicy: policy,
    evidence: Object.freeze({
      static: staticEvidence,
      officialUrl: source.officialUrl,
      levelUrl: `https://clashmasters.app/items/buildings/${itemSlug}/?th=19`,
      countUrls: source.countReferenceUrls,
      snapshotVersion: source.providerBlob,
      verifiedOn: source.verifiedOn,
    }),
  });
}

export const defenses = Object.freeze({
  airDefense: defense('Air Defense', 'air-defense', { 14: 3231, 15: 3550, 16: 3900, 17: 4250 }, { 14: 16, 15: 17, 16: 18, 17: 19 }, { 17: 4, 18: 4, 19: 5 }),
  hiddenTesla: defense('Hidden Tesla', 'hidden-tesla', { 15: 2088, 16: 2200, 17: 2300, 18: 2400 }, { 15: 16, 16: 17, 17: 18, 18: 19 }, { 17: 5, 18: 5, 19: 5 }),
  xBow: defense('X-Bow', 'x-bow', { 11: 10200, 12: 11000, 13: 11800, 14: 12600 }, { 11: 16, 12: 17, 13: 18, 14: 19 }, { 17: 4, 18: 4, 19: 4 }),
  multiArcherTower: defense('Multi-Archer Tower', 'multi-archer-tower', { 2: 11000, 3: 13000, 4: 14500, 5: 16000 }, { 2: 16, 3: 17, 4: 18, 5: 19 }, { 17: 3, 18: 3, 19: 3 }),
  multiGearTower: defense('Multi-Gear Tower', 'multi-gear-tower', { 1: 15000, 2: 17000, 3: 18000, 4: 19000 }, { 1: 17, 2: 17, 3: 18, 4: 19 }, { 17: 1, 18: 1, 19: 1 }),
  ricochetCannon: defense('Ricochet Cannon', 'ricochet-cannon', { 2: 11715, 3: 14000, 4: 15000, 5: 16000 }, { 2: 16, 3: 17, 4: 18, 5: 19 }, { 17: 3, 18: 3, 19: 3 }),
  buildersHut: defense("Builder's Hut", 'builders-hut', { 6: 8000, 7: 8500, 8: 9000, 9: 9500 }, { 6: 16, 7: 17, 8: 18, 9: 19 }, { 17: 5, 18: 5, 19: 5 }),
  spikyTower: defense('Spiky Tower', 'spiky-tower', { 1: 24000, 2: 25000 }, { 1: 19, 2: 19 }, { 17: 0, 18: 0, 19: 2 }, 'build-level-1'),
  firecrackerTower: defense('Firecracker Tower', 'firecracker-tower', { 1: 30000, 2: 31000 }, { 1: 19, 2: 19 }, { 17: 0, 18: 0, 19: 2 }, 'merge-only'),
});

// Only declared candidate merge pieces are represented; this does not validate the full village.
export const inputWeights = Object.freeze({ archerTower21: 1577, scattershot7: 23850 });
