// Small factual excerpt only. The complete historical snapshot is not copied here.
export const source = Object.freeze({
  capturedOn: '2026-11-23',
  snapshotPath: 'clash-of-clans/weight-data/snapshots/2026-11-23-clashy-71ed75d6.json',
  snapshotBlob: '89b0a0e7d3bc425deccf298eadca533cf5f3dd30',
  provider: 'ClashKingInc/clashy.py',
  providerPath: 'coc/static/static_data.json',
  providerBlob: '71ed75d6d186171c79a9d9061dbd32fdc4635bea',
  providerFileUrl: 'https://github.com/ClashKingInc/clashy.py/blob/main/coc/static/static_data.json',
  officialTh19Release: 'https://supercell.com/en/games/clashofclans/blog/release-notes/the-clash-of-titans-update-is-rolling-out/',
  redistributionReviewRequired: true,
});

export const defenses = Object.freeze({
  spikyTower: Object.freeze({
    name: 'Spiky Tower',
    unlockTownHall: 19,
    villageLimit: 2,
    staticWeight: Object.freeze({ 1: 24_000, 2: 25_000 }),
    officialEvidence: 'TH19 unlock, two-copy limit, two levels',
  }),
  firecrackerTower: Object.freeze({
    name: 'Firecracker Tower',
    unlockTownHall: 19,
    villageLimit: 2,
    staticWeight: Object.freeze({ 1: 30_000, 2: 31_000 }),
    officialEvidence: 'TH19 unlock, two-copy limit, two levels',
    mergeInputs: Object.freeze({ archerTower21: 1, scattershot7: 1 }),
  }),
});

export const inputWeights = Object.freeze({ archerTower21: 1_577, scattershot7: 23_850 });
