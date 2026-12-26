import test from 'node:test';
import assert from 'node:assert/strict';
import { parseVillageExport, remainingSeconds } from './import.mjs';
import { contributionDefenseRows, contributionResearchProfile, parseVillageExport as parseResearchVillage } from './research-import.mjs';

function nativeSample(overrides = {}) {
  return {
    tag: '#SYNTHETIC_PRIVATE_TAG',
    timestamp: '2026-12-24T18:00:00Z',
    buildings: [
      { data: 1000001, lvl: 19 },
      { data: 1000012, lvl: 16, cnt: 2 },
      { data: 1000012, lvl: 16 },
      { data: 1000012, lvl: 17, village: 'builderBase' },
      { data: 1000019, lvl: 18, cnt: 2, timer: 0 },
      { data: 1000084, lvl: 4, timer: 1251351 },
      { data: 1000107, lvl: 1, cnt: 2 },
      { data: 1000108, lvl: 1 },
      { data: 1000009, lvl: 21 },
      { data: 1000067, lvl: 7, timer: 0 },
      { data: 1000097, types: [{ id: 1, modules: [{ data: 2, lvl: 3 }] }] },
      { data: 8675309, lvl: 42 },
    ],
    traps: [{ data: 1000033, lvl: 8 }],
    heroes: [{ data: 1000002, lvl: 100 }],
    troops: [{ data: 1000030, lvl: 12 }],
    ...overrides,
  };
}

test('reads native root buildings with default count/timer, grouped and individual rows, and ignores unrelated fields', () => {
  const result = parseVillageExport(JSON.stringify(nativeSample()));
  assert.equal(result.townHall, 19);
  assert.equal(result.inventory.airDefense[16], 3);
  assert.equal(result.inventory.airDefense[17], 0, 'builder village row is excluded');
  assert.equal(result.inventory.hiddenTesla[18], 2);
  assert.equal(result.inventory.spikyTower[1], 2);
  assert.equal(result.inventory.firecrackerTower[1], 1);
  assert.equal(result.inventory.archerTower21, 1);
  assert.equal(result.inventory.scattershot7, 1);
  assert.equal(result.unmodeledRecords, 3, 'unsupported buildings in buildings, traps, and heroes sections stay unknown');
  assert.equal(result.inventory.multiArcherTower[4], 1, 'pending copy is counted at its current level');
  assert.equal(result.pendingUpgrades.multiArcherTower[4], 1);
  assert.equal(result.pendingDetails[0].name, 'Multi-Archer Tower');
  assert.equal(result.pendingDetails[0].currentLevel, 4);
  assert.equal(result.pendingDetails[0].pendingLevel, 5);
  assert.equal(result.pendingDetails[0].timerValue, 1251351);
  assert.equal(result.exportCapturedAt, '2026-12-24T18:00:00.000Z');
  assert.equal(JSON.stringify(result).includes('SYNTHETIC_PRIVATE_TAG'), false);
});

test('keeps owner-confirmed Squad Barracks and Yeti names in active upgrades without changing their levels', () => {
  const result = parseVillageExport(JSON.stringify(nativeSample({
    buildings: [{ data: 1000001, lvl: 19 }, { data: 1000106, lvl: 1, timer: 120 }],
    units: [{ data: 4000053, lvl: 8, timer: 240 }],
  })));
  assert.deepEqual(result.activeBuilds.map(({ id, name, category, currentLevel, pendingLevel }) => ({ id, name, category, currentLevel, pendingLevel })), [
    { id: 1000106, name: 'Squad Barracks', category: 'building', currentLevel: 1, pendingLevel: 2 },
    { id: 4000053, name: 'Yeti', category: 'troops', currentLevel: 8, pendingLevel: 9 },
  ]);
});

test('keeps a non-defense building with no verified ID mapping explicitly unknown', () => {
  const result = parseVillageExport(JSON.stringify(nativeSample({
    buildings: [{ data: 1000001, lvl: 19 }, { data: 909090, lvl: 1, timer: 120 }],
  })));
  assert.equal(result.activeBuilds[0].name, 'Unknown building #909090');
  assert.equal(result.activeBuilds[0].category, 'unknown');
  assert.equal(result.activeBuilds[0].id, 909090);
});

test('resolves pinned Home Village building IDs in Active Builds without adding weight rows', () => {
  const result = parseVillageExport(JSON.stringify(nativeSample({
    buildings: [
      { data: 1000001, lvl: 19 },
      { data: 1000000, lvl: 1, timer: 120 },
      { data: 1000006, lvl: 1, timer: 180 },
      { data: 1000070, lvl: 11, timer: 240 },
      { data: 1000015, lvl: 6, timer: 300 },
    ],
  })));
  assert.deepEqual(result.activeBuilds.map(({ id, name, category, currentLevel, pendingLevel }) => ({ id, name, category, currentLevel, pendingLevel })), [
    { id: 1000000, name: 'Army Camp', category: 'building', currentLevel: 1, pendingLevel: 2 },
    { id: 1000006, name: 'Barracks', category: 'building', currentLevel: 1, pendingLevel: 2 },
    { id: 1000070, name: 'Blacksmith', category: 'building', currentLevel: 11, pendingLevel: 12 },
    { id: 1000015, name: "Builder's Hut", category: 'defense', currentLevel: 6, pendingLevel: 7 },
  ]);
  assert.equal(result.weightedInventory.some(({ id }) => [1000000, 1000006, 1000070].includes(id)), false);
});

test('creates an explicit allowlisted current-defense contribution summary with pending counts separated', () => {
  const imported = parseResearchVillage(JSON.stringify(nativeSample()));
  assert.deepEqual(contributionDefenseRows(imported), [
    { buildingId: 1000009, level: 21, count: 1, upgrading: false },
    { buildingId: 1000012, level: 16, count: 3, upgrading: false },
    { buildingId: 1000019, level: 18, count: 2, upgrading: false },
    { buildingId: 1000067, level: 7, count: 1, upgrading: false },
    { buildingId: 1000084, level: 4, count: 1, upgrading: true },
    { buildingId: 1000107, level: 1, count: 2, upgrading: false },
    { buildingId: 1000108, level: 1, count: 1, upgrading: false },
  ]);
  assert.equal(JSON.stringify(contributionDefenseRows(imported)).includes('SYNTHETIC_PRIVATE_TAG'), false);
});

test('projects only catalog-verified village profile categories and preserves missing sections as unknown', () => {
  const imported = parseResearchVillage(JSON.stringify(nativeSample({
    buildings: [
      { data: 1000001, lvl: 19 },
      { data: 1000010, lvl: 20, cnt: 150 },
      { data: 1000012, lvl: 17, cnt: 2 },
      { data: 1000097, types: [{ id: 1 }] },
      { data: 1000009, lvl: 21 },
    ],
    traps: [{ data: 12000000, lvl: 14, cnt: 2 }],
    heroes: [{ data: 28000000, lvl: 115 }],
    units: [{ data: 4000000, lvl: 14 }],
    siege_machines: [{ data: 4000051, lvl: 6 }],
    spells: [{ data: 26000000, lvl: 14 }],
    pets: [{ data: 73000000, lvl: 15 }],
    equipment: [{ data: 90000000, lvl: 18 }],
  })));
  const profile = contributionResearchProfile(imported);
  assert.deepEqual(profile.coverage.traps, { present: true, unknownRows: 0 });
  assert.deepEqual(profile.coverage.walls, { present: true, unknownRows: 0 });
  assert.deepEqual(profile.coverage.siegeMachines, { present: true, unknownRows: 0 });
  assert.deepEqual(profile.rows, [
    { category: 'equipment', id: 90000000, level: 18, count: 1, upgrading: false },
    { category: 'hero', id: 28000000, level: 115, count: 1, upgrading: false },
    { category: 'pet', id: 73000000, level: 15, count: 1, upgrading: false },
    { category: 'siegeMachine', id: 4000051, level: 6, count: 1, upgrading: false },
    { category: 'spell', id: 26000000, level: 14, count: 1, upgrading: false },
    { category: 'trap', id: 12000000, level: 14, count: 2, upgrading: false },
    { category: 'troop', id: 4000000, level: 14, count: 1, upgrading: false },
    { category: 'wall', id: 1000010, level: 20, count: 150, upgrading: false },
  ]);
  assert.equal(JSON.stringify(profile).includes('SYNTHETIC_PRIVATE_TAG'), false);
});

test('keeps omitted and unrecognized profile rows unknown instead of synthesizing zeroes', () => {
  const imported = parseResearchVillage(JSON.stringify(nativeSample({
    buildings: [{ data: 1000001, lvl: 19 }, { data: 1000012, lvl: 17 }],
    traps: [{ data: 19999999, lvl: 14 }],
    heroes: undefined,
    units: undefined,
    spells: undefined,
    pets: undefined,
    equipment: undefined,
  })));
  const profile = contributionResearchProfile(imported);
  assert.deepEqual(profile.coverage.traps, { present: true, unknownRows: 1 });
  assert.deepEqual(profile.coverage.heroes, { present: false, unknownRows: 0 });
  assert.deepEqual(profile.coverage.troops, { present: false, unknownRows: 0 });
  assert.deepEqual(profile.rows, []);
});

test('rejects over-cap wall and trap rows in the contribution projection', () => {
  assert.throws(() => parseResearchVillage(JSON.stringify(nativeSample({
    buildings: [{ data: 1000001, lvl: 19 }, { data: 1000010, lvl: 20, cnt: 351 }],
    traps: [{ data: 12000000, lvl: 14, cnt: 9 }],
  }))), /above the verified TH19 limit/);
  assert.throws(() => parseResearchVillage(JSON.stringify(nativeSample({
    buildings: [{ data: 1000001, lvl: 19 }, { data: 1000012, lvl: 17 }],
    traps: [{ data: 12000000, lvl: 14, cnt: 9 }],
  }))), /above the verified TH19 limit/);
});

test('rejects a malformed present profile section instead of recording it as missing', () => {
  assert.throws(() => parseResearchVillage(JSON.stringify(nativeSample({ traps: { data: 12000000, lvl: 14 } }))), /traps section must be a bounded native export array/);
});

test('preserves lower out-of-catalog copy counts and active status as explicitly unmodeled', () => {
  const result = parseVillageExport(nativeSample({
    buildings: [
    { data: 1000001, lvl: 19 },
      { data: 1000012, lvl: 18, cnt: 2, timer: 1251351 },
      { data: 1000012, lvl: 14 },
    ],
  }));
  assert.equal(result.inventory.airDefense[14], 1);
  assert.deepEqual(result.unmodeledDefenses, [{ name: 'Air Defense', key: 'airDefense', category: 'defense', level: 18, count: 2, upgrading: true, pendingLevel: 19 }]);
  assert.equal(result.pendingUpgrades.airDefense[18] ?? 0, 0, 'an unmodeled level is not added to a modeled level');
});

test('imports one ready merge pair, excludes pending merge inputs, and reserves existing Firecracker cap', () => {
  const result = parseVillageExport(nativeSample({
    buildings: [
      { data: 1000001, lvl: 19 },
      { data: 1000108, lvl: 1 },
      { data: 1000009, lvl: 21, timer: 1200 },
      { data: 1000009, lvl: 21 },
      { data: 1000067, lvl: 7, cnt: 2 },
    ],
  }));
  assert.equal(result.inventory.firecrackerTower[1], 1);
  assert.equal(result.inventory.archerTower21, 1);
  assert.equal(result.inventory.scattershot7, 1);
  assert.match(result.summary, /1 legal Firecracker merge pair/);
  assert.ok(result.pendingDetails.some((item) => item.name === 'Archer Tower' && item.currentLevel === 21));
});

test('rejects missing native schema, Town Hall, malformed relevant entries, and impossible duplicate Town Halls', () => {
  assert.throws(() => parseVillageExport('{'), /valid JSON/);
  assert.throws(() => parseVillageExport({ data: [{ data: 1000001, lvl: 19 }] }), /root `buildings` array/);
  assert.throws(() => parseVillageExport({ timestamp: 123, buildings: [] }), /building list/);
  assert.throws(() => parseVillageExport(nativeSample({ timestamp: undefined })), /timestamp/);
  assert.throws(() => parseVillageExport(nativeSample({ buildings: [
    { data: 1000001, lvl: 19 }, { data: 1000001, lvl: 19 },
  ] })), /exactly one Home Village Town Hall/);
  assert.throws(() => parseVillageExport(nativeSample({ buildings: [
    { data: 1000001, lvl: 19 }, { data: 1000012, lvl: 16, cnt: 1.5 },
  ] })), /count is missing or invalid/);
  assert.throws(() => parseVillageExport(nativeSample({ buildings: [
    { data: 1000001, lvl: 19 }, { data: 1000012, lvl: 16, timer: -1 },
  ] })), /timer is missing or invalid/);
});

test('requires strict JSON integers and rejects coercible values for relevant fields', () => {
  for (const value of ['16', [16], { level: 16 }, true]) {
    assert.throws(() => parseVillageExport(nativeSample({ buildings: [
      { data: 1000001, lvl: 19 }, { data: 1000012, lvl: value },
    ] })), /level is missing or invalid/);
  }
  assert.throws(() => parseVillageExport(nativeSample({ buildings: [
    { data: '1000001', lvl: 19 }, { data: 1000012, lvl: 16 },
  ] })), /ID is missing or invalid/);
});

test('rejects malformed input, oversized input, and over-cap known inventory atomically', () => {
  assert.throws(() => parseVillageExport(' '.repeat(1_000_001)), /1 MB limit/);
  assert.throws(() => parseVillageExport(nativeSample({ buildings: [
    { data: 1000001, lvl: 19 }, { data: 1000012, lvl: 16, cnt: 6 },
  ] })), /above the verified TH19 limit/);
  assert.throws(() => parseVillageExport(nativeSample({ buildings: [
    { data: 1000001, lvl: 20 },
  ] })), /outside this export parser/);
});

test('accepts valid lower Town Halls without fabricating unavailable catalog rows', () => {
  const result = parseVillageExport(nativeSample({ buildings: [
    { data: 1000001, lvl: 12 },
    { data: 1000012, lvl: 8 },
  ] }));
  assert.equal(result.townHall, 12);
  assert.equal(result.recognized, 1);
  assert.equal(result.inventory.airDefense[8], 1);
});

test('reserves caps across modeled and unmodeled known defense levels', () => {
  assert.throws(() => parseVillageExport(nativeSample({ buildings: [
    { data: 1000001, lvl: 19 },
    { data: 1000012, lvl: 13, cnt: 2 },
    { data: 1000012, lvl: 14, cnt: 4 },
  ] })), /above the verified TH19 limit/);
  const result = parseVillageExport(nativeSample({ buildings: [
    { data: 1000001, lvl: 19 },
    { data: 1000108, lvl: 3, cnt: 2 },
    { data: 1000009, lvl: 21 },
    { data: 1000067, lvl: 7 },
  ] }));
  assert.equal(result.occupancy.firecrackerTower, 2);
  assert.equal(result.mergeInputs.archerTower21, 0);
  assert.equal(result.mergeInputs.scattershot7, 0);
});

test('accepts level zero only while constructing and reserves its copy against cap', () => {
  const result = parseVillageExport(nativeSample({ buildings: [
    { data: 1000001, lvl: 19 },
    { data: 1000107, lvl: 0, cnt: 2, timer: 1200 },
  ] }));
  assert.equal(result.occupancy.spikyTower, 2);
  assert.ok(result.unmodeledDefenses.some((item) => item.name === 'Spiky Tower' && item.level === 0));
  assert.match(result.summary, /2 unsupported defense copies still reserve verified caps/);
  assert.throws(() => parseVillageExport(nativeSample({ buildings: [
    { data: 1000001, lvl: 19 }, { data: 1000107, lvl: 0 },
  ] })), /level 0 requires a positive construction timer/);
});

test('validates timestamp shape and warns that native exports are not fully modeled', () => {
  for (const timestamp of ['yesterday', 'not a timestamp', 12, 999999999999999]) {
    assert.throws(() => parseVillageExport(nativeSample({ timestamp })), /timestamp/);
  }
  const unixSeconds = parseVillageExport(nativeSample({ timestamp: 1798135200 }));
  assert.equal(unixSeconds.timestampValid, true);
  assert.equal(unixSeconds.exportCapturedAt, new Date(1798135200 * 1000).toISOString());
  const unixMilliseconds = parseVillageExport(nativeSample({ timestamp: 1798135200000 }));
  assert.equal(unixMilliseconds.exportCapturedAt, new Date(1798135200000).toISOString());
  const result = parseVillageExport(nativeSample());
  assert.match(result.coverageWarning, /Other known native items or unsupported levels remain unweighted/);
});

test('live timers count down from export capture and zero requests a fresh export', () => {
  const anchor = '2026-12-24T18:00:00.000Z';
  const start = Date.parse(anchor);
  assert.equal(remainingSeconds(1251351, anchor, start + 1000), 1251350);
  assert.equal(remainingSeconds(1251351, anchor, start + 1251351000), 0);
  assert.equal(remainingSeconds(1251351, anchor, start + 1251360000), 0, 'countdown never implies completion');
});

test('imports selected defense, trap, wall, Town Hall, Clan Castle and home weighted inventory distinctly', () => {
  const result = parseVillageExport(nativeSample({ buildings: [
    { data: 1000001, lvl: 19 },
    { data: 1000014, lvl: 15 },
    { data: 1000010, lvl: 20, cnt: 2 },
    { data: 1000015, lvl: 1, cnt: 2 },
    { data: 1000064, lvl: 6 },
    { data: 1000008, lvl: 20, timer: 600 },
    { data: 1000003, lvl: 18, timer: 900 },
  ], traps: [
    { data: 12000000, lvl: 14, cnt: 3 },
    { data: 12000001, lvl: 14, village: 'builderBase' },
  ], units: [
    { data: 4000000, lvl: 14 },
    { data: 4000000, lvl: 15 },
    { data: 4000000, lvl: 1, village: 'builderBase' },
  ], spells: [{ data: 26000000, lvl: 14 }], heroes: [{ data: 28000000, lvl: 115 }], pets: [{ data: 73000000, lvl: 15 }], equipment: [{ data: 90000000, lvl: 18 }],
  }));
  const row = (category, id, level) => result.weightedInventory.find((entry) => entry.category === category && entry.id === id && entry.level === level);
  assert.equal(row('wall', 1000010, 20).weight, 70);
  assert.equal(row('trap', 12000000, 14).count, 3);
  assert.equal(row('building', 1000001, 19).weight, 20000);
  assert.equal(row('building', 1000014, 15).weight, 9000);
  assert.equal(row('troops', 4000000, 14).weight, 12000);
  assert.equal(row('troops', 4000000, 15).weight, null, 'unsupported known level is unknown, not zero');
  assert.equal(row('spells', 26000000, 14).weight, 2400);
  assert.equal(row('heroes', 28000000, 115).weight, 30000);
  assert.equal(row('pets', 73000000, 15).weight, 21500);
  assert.equal(row('equipment', 90000000, 18).weight, 2600);
  assert.equal(result.builderCount, 3, 'two owned Builder Huts plus a complete B.O.B. Hut');
  assert.equal(result.activeBuilds.length, 2, 'unknown non-defense builds still occupy builder slots');
  assert.equal(result.activeBuilds.find((entry) => entry.id === 1000003).name, 'Elixir Storage');
});

test('active B.O.B. upgrades after level six keep the unlocked sixth builder counted', () => {
  const result = parseVillageExport(nativeSample({ buildings: [
    { data: 1000001, lvl: 19 },
    { data: 1000015, lvl: 1, cnt: 5 },
    { data: 1000064, lvl: 6, timer: 3600 },
  ] }));
  assert.equal(result.builderCount, 6);
  assert.equal(result.activeBuilds[0].id, 1000064);
  const notUnlocked = parseVillageExport(nativeSample({ buildings: [
    { data: 1000001, lvl: 10 },
    { data: 1000015, lvl: 1, cnt: 5 },
    { data: 1000064, lvl: 5, timer: 3600 },
  ] }));
  assert.equal(notUnlocked.builderCount, 5, 'the extra builder starts only after B.O.B. Hut level 6 is reached');
});
