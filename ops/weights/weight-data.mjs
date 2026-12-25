// Selected nonpersonal rows only from the owner's authorized snapshot handoff.
export const source = Object.freeze({
  capturedOn: '2026-11-23',
  snapshotPath: 'clash-of-clans/weight-data/snapshots/2026-11-23-clashy-71ed75d6.json',
  snapshotBlob: '89b0a0e7d3bc425deccf298eadca533cf5f3dd30',
  provider: 'ClashKingInc/clashy.py',
  providerPath: 'coc/static/static_data.json',
  providerBlob: '71ed75d6d186171c79a9d9061dbd32fdc4635bea',
  providerFileUrl: 'https://github.com/ClashKingInc/clashy.py/blob/71ed75d6d186171c79a9d9061dbd32fdc4635bea/coc/static/static_data.json',
  officialUrl: 'https://supercell.com/en/games/clashofclans/blog/release-notes/the-clash-of-titans-update-is-rolling-out/',
  countReferenceUrls: Object.freeze({ 17: 'https://www.clashrecord.com/max-levels/th17', 18: 'https://www.clashrecord.com/max-levels/th18', 19: 'https://www.clashrecord.com/max-levels/th19' }),
  townHallUnlockUrl: 'https://github.com/ClashKingInc/clashy.py/blob/71ed75d6d186171c79a9d9061dbd32fdc4635bea/coc/static/static_data.json',
  timerParserCommit: 'b4fc8a956ce5c2b3c264e7111c91aac1d27eb30',
  timerParserUrl: 'https://github.com/mateobaricevic/coc-rush-helper/blob/b4fc8a956ce5c2b3c264e7111c91aac1d27eb30/dist/engine.js',
  verifiedOn: '2026-12-25',
  redistributionReviewRequired: true,
});

/** Produce immutable per-level numeric maps without filling omitted or null facts. */
function rowMap(rows, column) {
  return Object.freeze(Object.fromEntries(rows.map(([level, value]) => [level, value])));
}
/** Derive a copy cap only by summing pinned Town Hall unlock additions. */
function caps(additions) {
  let total = 0;
  const result = {};
  for (let townHall = 1; townHall <= 19; townHall += 1) {
    total += additions.filter(([unlockTH]) => unlockTH === townHall).reduce((sum, [, count]) => sum + count, 0);
    result[townHall] = total;
  }
  return Object.freeze(result);
}
/** Bind selected level rows and verified Town Hall copy additions to one item. */
const mergeRestrictedPlacements = new Set(['cannon', 'archerTower', 'wizardTower', 'scattershot', 'multiArcherTower', 'ricochetCannon', 'multiGearTower', 'superWizardTower']);
function item({ id, key, name, category, levels, copyUnlocks, actionPolicy = 'upgrade-existing', directBuildAllowed = actionPolicy !== 'merge-only' && !mergeRestrictedPlacements.has(key), buildMaxTownHall = 19, recommendations = true }) {
  const staticWeight = Object.freeze(Object.fromEntries(levels.filter(([, weight]) => weight !== null).map(([level, weight]) => [level, weight])));
  const requiredTownHall = rowMap(levels.map(([level, , th]) => [level, th]));
  const durationSeconds = rowMap(levels.map(([level, , , seconds]) => [level, seconds]));
  const capByTownHall = caps(copyUnlocks);
  const legacyEvidenceSlugs = { airDefense: 'air-defense', hiddenTesla: 'hidden-tesla', xBow: 'x-bow', multiArcherTower: 'multi-archer-tower', multiGearTower: 'multi-gear-tower', ricochetCannon: 'ricochet-cannon', buildersHut: 'builders-hut', spikyTower: 'spiky-tower', firecrackerTower: 'firecracker-tower' };
  const legacyEvidence = category === 'defense' && legacyEvidenceSlugs[key] ? Object.freeze({ static: 'Selected StrengthWeight rows from the captured processed static data. Values are not independently extracted from the Supercell CDN.', officialUrl: source.officialUrl, levelUrl: `https://clashmasters.app/items/buildings/${legacyEvidenceSlugs[key]}/?th=19`, countUrls: source.countReferenceUrls, snapshotVersion: source.providerBlob, verifiedOn: '2026-12-24' }) : null;
  return Object.freeze({
    id, key, name, category, levels: Object.freeze(levels.map((row) => Object.freeze(row))), staticWeight,
    requiredTownHall, durationSeconds, copyUnlocks: Object.freeze(copyUnlocks.map(([townHall, count]) => Object.freeze([townHall, count]))), villageLimitByTownHall: capByTownHall,
    unlockTownHall: copyUnlocks[0]?.[0] ?? null, actionPolicy, directBuildAllowed, buildMaxTownHall, recommendations,
    ...(legacyEvidence ? { evidence: legacyEvidence } : {}),
  });
}

// Level tuple: [level, static StrengthWeight or null, required Town Hall or null, duration_seconds].
// Copy additions are [Town Hall, count] from that Town Hall's pinned `unlocks` rows.
const records = [
  item({ id: 1000008, key: 'cannon', name: 'Cannon', category: 'defense', copyUnlocks: [[1,1],[2,1],[5,1],[7,2],[10,1],[11,1]], levels: [[1,195,1,5],[2,225,2,30],[3,274,2,120],[4,323,3,1200],[5,389,4,1800],[6,454,5,3600],[7,548,6,7200],[8,632,7,10800],[9,710,8,12600],[10,783,8,14400],[11,874,9,16200],[12,969,10,18000],[13,1050,10,21600],[14,1130,11,28800],[15,1205,11,36000],[16,1236,12,39600],[17,1297,12,43200],[18,1361,13,57600],[19,1463,13,72000],[20,1569,14,86400],[21,1665,15,129600]] }),
  item({ id: 1000009, key: 'archerTower', name: 'Archer Tower', category: 'defense', copyUnlocks: [[2,1],[4,1],[5,1],[7,1],[8,1],[9,1],[10,1],[11,1],[17,1]], levels: [[1,205,2,15],[2,252,2,120],[3,299,3,1200],[4,364,4,3600],[5,418,5,5400],[6,470,5,7200],[7,543,6,10800],[8,607,7,14400],[9,688,8,18000],[10,758,8,21600],[11,830,9,25200],[12,883,10,28800],[13,935,10,36000],[14,1029,11,39600],[15,1111,11,43200],[16,1147,12,57600],[17,1206,12,72000],[18,1309,13,86400],[19,1411,13,108000],[20,1498,14,129600],[21,1577,15,172800]] }),
  item({ id: 1000011, key: 'wizardTower', name: 'Wizard Tower', category: 'defense', copyUnlocks: [[5,1],[6,1],[8,1],[9,1],[11,1],[18,1]], levels: [[1,1193,5,3600],[2,1229,5,5400],[3,1287,6,14400],[4,1377,7,28800],[5,1485,8,36000],[6,1680,8,43200],[7,1890,9,64800],[8,1944,10,72000],[9,2208,10,86400],[10,2688,11,108000],[11,3024,12,129600],[12,3360,13,151200],[13,3636,13,172800],[14,3900,14,216000],[15,4250,15,345600],[16,4519,16,388800],[17,4800,17,432000]] }),
  item({ id: 1000012, key: 'airDefense', name: 'Air Defense', category: 'defense', copyUnlocks: [[4,1],[6,1],[7,1],[9,1],[19,1]], levels: [[1,500,4,3600],[2,656,4,7200],[3,813,5,21600],[4,919,6,43200],[5,1075,7,64800],[6,1281,8,86400],[7,1538,9,172800],[8,1751,10,216000],[9,1963,11,259200],[10,2175,12,280800],[11,2388,13,302400],[12,2706,14,345600],[13,2919,15,432000],[14,3231,16,475200],[15,3550,17,604800],[16,3900,18,864000],[17,4250,19,1209600]] }),
  item({ id: 1000013, key: 'mortar', name: 'Mortar', category: 'defense', copyUnlocks: [[3,1],[6,1],[7,1],[8,1]], levels: [[1,630,3,1800],[2,715,4,3600],[3,796,5,7200],[4,872,6,10800],[5,984,7,21600],[6,1090,8,28800],[7,1268,9,43200],[8,1520,10,64800],[9,1804,11,72000],[10,2070,11,86400],[11,2363,12,108000],[12,2643,12,129600],[13,2873,13,172800],[14,3290,14,194400],[15,3664,15,259200],[16,3995,16,345600],[17,4300,17,367200],[18,4500,18,734400]] }),
  item({ id: 1000015, key: 'buildersHut', name: "Builder's Hut", category: 'defense', copyUnlocks: [[1,5]], levels: [[1,0,1,0],[2,4600,14,172800],[3,5795,14,216000],[4,6840,14,302400],[5,7480,15,345600],[6,8000,16,388800],[7,8500,17,604800],[8,9000,18,950400],[9,9500,19,1209600]] }),
  item({ id: 1000019, key: 'hiddenTesla', name: 'Hidden Tesla', category: 'defense', copyUnlocks: [[7,2],[8,1],[9,1],[12,1]], levels: [[1,490,7,7200],[2,558,7,10800],[3,645,7,14400],[4,723,8,21600],[5,823,8,43200],[6,943,8,86400],[7,1073,9,108000],[8,1203,10,129600],[9,1325,11,151200],[10,1445,12,172800],[11,1575,13,194400],[12,1700,13,216000],[13,1838,14,259200],[14,1963,15,345600],[15,2088,16,367200],[16,2200,17,604800],[17,2300,18,777600],[18,2400,19,1209600]] }),
  item({ id: 1000021, key: 'xBow', name: 'X-Bow', category: 'defense', copyUnlocks: [[9,2],[10,1],[11,1]], levels: [[1,3413,9,43200],[2,3819,9,86400],[3,4125,9,172800],[4,4725,10,216000],[5,5625,11,259200],[6,6450,12,280800],[7,7275,13,302400],[8,8100,13,324000],[9,8850,14,345600],[10,9450,15,388800],[11,10200,16,432000],[12,11000,17,604800],[13,11800,18,864000],[14,12600,19,1209600]] }),
  item({ id: 1000027, key: 'infernoTower', name: 'Inferno Tower', category: 'defense', copyUnlocks: [[10,2],[12,1]], levels: [[1,18900,10,43200],[2,20000,10,86400],[3,20813,10,172800],[4,23100,11,216000],[5,25500,11,259200],[6,27550,12,280800],[7,30150,13,302400],[8,32725,14,432000],[9,34650,15,475200],[10,37950,16,604800],[11,39500,17,626400],[12,40500,18,907200]] }),
  item({ id: 1000028, key: 'airSweeper', name: 'Air Sweeper', category: 'defense', copyUnlocks: [[6,1],[9,1]], levels: [[1,678,6,14400],[2,840,6,21600],[3,1003,7,28800],[4,1165,8,43200],[5,1328,9,86400],[6,1490,10,172800],[7,1653,11,259200]] }),
  item({ id: 1000031, key: 'eagleArtillery', name: 'Eagle Artillery', category: 'defense', copyUnlocks: [[11,1]], levels: [[1,58800,11,345600],[2,60075,11,432000],[3,61500,12,518400],[4,62700,13,561600],[5,63900,14,604800],[6,65450,15,691200],[7,67000,16,777600]], directBuildAllowed: true, buildMaxTownHall: 16 }),
  item({ id: 1000032, key: 'bombTower', name: 'Bomb Tower', category: 'defense', copyUnlocks: [[8,1],[10,1]], levels: [[1,1610,8,43200],[2,1911,8,64800],[3,2233,9,86400],[4,2818,10,129600],[5,3416,11,151200],[6,4071,11,172800],[7,4784,12,216000],[8,5497,13,237600],[9,6509,14,302400],[10,7199,15,324000],[11,7889,16,345600],[12,8600,17,604800],[13,9200,18,777600]] }),
  item({ id: 1000067, key: 'scattershot', name: 'Scattershot', category: 'defense', copyUnlocks: [[13,2]], levels: [[1,15050,13,432000],[2,17850,13,604800],[3,20650,14,648000],[4,21875,15,691200],[5,22575,16,734400],[6,23200,17,777600],[7,23850,18,907200]] }),
  item({ id: 1000072, key: 'spellTower', name: 'Spell Tower', category: 'defense', copyUnlocks: [[15,2]], levels: [[1,6250,15,604800],[2,9800,15,648000],[3,13950,15,691200],[4,15000,17,864000]] }),
  item({ id: 1000077, key: 'monolith', name: 'Monolith', category: 'defense', copyUnlocks: [[15,1]], levels: [[1,37615,15,604800],[2,39163,15,691200],[3,40750,16,777600],[4,43000,17,950400],[5,45500,18,1036800]] }),
  item({ id: 1000079, key: 'multiGearTower', name: 'Multi-Gear Tower', category: 'defense', copyUnlocks: [[17,1]], levels: [[1,15000,17,691200],[2,17000,17,777600],[3,18000,18,950400],[4,19000,19,1252800]] }),
  item({ id: 1000084, key: 'multiArcherTower', name: 'Multi-Archer Tower', category: 'defense', copyUnlocks: [[16,2],[17,1]], levels: [[1,9400,16,604800],[2,11000,16,691200],[3,13000,17,777600],[4,14500,18,950400],[5,16000,19,1252800]] }),
  item({ id: 1000085, key: 'ricochetCannon', name: 'Ricochet Cannon', category: 'defense', copyUnlocks: [[16,2],[17,1]], levels: [[1,9900,16,604800],[2,11715,16,691200],[3,14000,17,777600],[4,15000,18,864000],[5,16000,19,1209600]] }),
  item({ id: 1000086, key: 'revengeTower', name: 'Revenge Tower', category: 'defense', copyUnlocks: [[18,1]], levels: [[1,50000,18,864000],[2,52500,18,950400]] }),
  item({ id: 1000089, key: 'firespitter', name: 'Firespitter', category: 'defense', copyUnlocks: [[17,2]], levels: [[1,35000,17,734400],[2,38000,17,864000],[3,39500,18,950400]] }),
  item({ id: 1000102, key: 'superWizardTower', name: 'Super Wizard Tower', category: 'defense', copyUnlocks: [[18,2]], levels: [[1,12000,18,864000],[2,14000,18,950400]] }),
  item({ id: 1000107, key: 'spikyTower', name: 'Spiky Tower', category: 'defense', copyUnlocks: [[19,2]], levels: [[1,24000,19,1296000],[2,25000,19,1339200]], actionPolicy: 'build-level-1' }),
  item({ id: 1000108, key: 'firecrackerTower', name: 'Firecracker Tower', category: 'defense', copyUnlocks: [[19,2]], levels: [[1,30000,null,1252800],[2,31000,null,1296000]], actionPolicy: 'merge-only' }),
  item({ id: 1000010, key: 'wall', name: 'Wall', category: 'wall', copyUnlocks: [[2,25],[3,25],[4,25],[5,25],[6,25],[7,50],[8,50],[9,25],[10,25],[11,25],[14,25],[19,25]], levels: [[1,1,2,0],[2,2,2,0],[3,3,3,0],[4,4,4,0],[5,6,5,0],[6,8,6,0],[7,10,7,0],[8,12,8,0],[9,14,9,0],[10,16,9,0],[11,20,10,0],[12,28,11,0],[13,36,12,0],[14,44,13,0],[15,50,14,0],[16,54,15,0],[17,58,16,0],[18,62,17,0],[19,66,18,0],[20,70,19,0]] }),
  item({ id: 12000000, key: 'bomb', name: 'Bomb', category: 'trap', copyUnlocks: [[3,2],[5,2],[7,2],[13,1],[14,1]], levels: [[1,20,1,0],[2,24,3,60],[3,29,5,300],[4,35,7,1800],[5,42,8,3600],[6,54,9,7200],[7,72,10,10800],[8,92,11,14400],[9,125,13,21600],[10,140,14,43200],[11,155,15,64800],[12,170,16,86400],[13,185,17,172800],[14,200,18,432000]] }),
  item({ id: 12000001, key: 'springTrap', name: 'Spring Trap', category: 'trap', copyUnlocks: [[4,2],[6,2],[8,2],[12,2],[13,1],[19,1]], levels: [[1,400,1,0],[2,550,7,3600],[3,624,8,7200],[4,702,9,10800],[5,784,10,14400],[6,859,11,21600],[7,934,12,28800],[8,1009,13,43200],[9,1084,14,64800],[10,1159,15,86400],[11,1234,16,172800],[12,1309,17,216000],[13,1370,18,432000],[14,1445,19,691200]] }),
  item({ id: 12000002, key: 'giantBomb', name: 'Giant Bomb', category: 'trap', copyUnlocks: [[6,1],[7,1],[8,1],[9,1],[10,1],[12,1],[14,1],[17,1]], levels: [[1,263,1,0],[2,300,6,3600],[3,338,8,10800],[4,375,10,14400],[5,413,11,36000],[6,488,13,39600],[7,563,13,43200],[8,600,14,86400],[9,638,15,172800],[10,675,16,216000],[11,750,17,259200],[12,825,18,432000]] }),
  item({ id: 12000005, key: 'airBomb', name: 'Air Bomb', category: 'trap', copyUnlocks: [[5,2],[8,2],[10,1],[12,1],[14,1],[18,1]], levels: [[1,100,1,0],[2,120,5,1800],[3,144,7,3600],[4,173,9,14400],[5,208,11,28800],[6,232,12,43200],[7,252,13,50400],[8,280,13,57600],[9,325,14,86400],[10,350,15,129600],[11,375,16,172800],[12,400,17,216000],[13,425,18,432000],[14,450,19,734400]] }),
  item({ id: 12000006, key: 'seekingAirMine', name: 'Seeking Air Mine', category: 'trap', copyUnlocks: [[7,1],[8,1],[9,2],[10,1],[12,1],[13,1],[14,1],[17,1]], levels: [[1,225,1,0],[2,270,9,21600],[3,315,10,43200],[4,375,13,129600],[5,420,15,172800],[6,450,16,259200],[7,500,17,345600],[8,550,18,604800]] }),
  item({ id: 12000008, key: 'skeletonTrap', name: 'Skeleton Trap', category: 'trap', copyUnlocks: [[8,2],[10,1],[14,1]], levels: [[1,160,1,0],[2,240,8,18000],[3,320,9,28800],[4,400,10,43200],[5,480,18,475200],[6,560,19,777600]] }),
  item({ id: 12000016, key: 'tornadoTrap', name: 'Tornado Trap', category: 'trap', copyUnlocks: [[11,1]], levels: [[1,800,11,0],[2,900,11,86400],[3,1000,12,172800]] }),
  item({ id: 12000020, key: 'gigaBomb', name: 'Giga Bomb', category: 'trap', copyUnlocks: [[17,1]], levels: [[1,5000,17,0],[2,5500,17,345600],[3,6000,17,432000],[4,6500,18,648000]] }),
  item({ id: 1000001, key: 'townHall', name: 'Town Hall', category: 'building', recommendations: false, copyUnlocks: [[1,1]], levels: [[1,0,0,0],[2,0,1,10],[3,0,2,1800],[4,0,3,10800],[5,0,4,21600],[6,0,5,43200],[7,0,6,64800],[8,0,7,86400],[9,0,8,172800],[10,0,9,259200],[11,0,10,432000],[12,0,11,518400],[13,0,12,561600],[14,0,13,604800],[15,0,14,648000],[16,0,15,734400],[17,0,16,820800],[18,0,17,864000],[19,20000,18,1123200]] }),
  item({ id: 1000014, key: 'clanCastle', name: 'Clan Castle', category: 'building', recommendations: false, copyUnlocks: [[1,1]], levels: [[1,200,3,0],[2,400,4,7200],[3,600,6,43200],[4,800,8,86400],[5,2000,9,129600],[6,2400,10,172800],[7,4200,11,259200],[8,4800,12,345600],[9,5400,13,518400],[10,6000,14,604800],[11,6600,15,691200],[12,7200,16,777600],[13,7800,17,864000],[14,8400,18,1123200],[15,9000,19,1382400]] }),
  item({ id: 1000097, key: 'craftingStation', name: 'Crafting Station', category: 'building', recommendations: false, copyUnlocks: [[19,1]], levels: [[1,null,17,0]] }),
];

export const items = Object.freeze(Object.fromEntries(records.map((entry) => [entry.key, entry])));
const legacyResearchDefenseKeys = new Set(['airDefense', 'hiddenTesla', 'xBow', 'multiArcherTower', 'multiGearTower', 'ricochetCannon', 'buildersHut', 'spikyTower', 'firecrackerTower']);
export const defenses = Object.freeze(Object.fromEntries(records.filter((entry) => legacyResearchDefenseKeys.has(entry.key)).map((entry) => [entry.key, entry])));
export const recommendationItems = Object.freeze(Object.fromEntries(records.filter((entry) => entry.recommendations && ['defense', 'trap', 'wall'].includes(entry.category)).map((entry) => [entry.key, entry])));
export const itemsById = Object.freeze(Object.fromEntries(records.map((entry) => [entry.id, entry])));
export const inputWeights = Object.freeze({ archerTower21: items.archerTower.staticWeight[21], scattershot7: items.scattershot.staticWeight[7] });
