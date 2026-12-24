import { defenses } from './weight-data.mjs';

// Public ClashKingAssets building IDs, pinned to the 2026-11-21 catalog.
// The in-game export fields used here are `data`, `lvl`, `cnt`, and `timer`.
export const exportSource = Object.freeze({
  guideUrl: 'https://github.com/mateobaricevic/coc-rush-helper#use',
  parserReferenceUrl: 'https://github.com/mateobaricevic/coc-rush-helper/blob/main/dist/engine.js',
  catalogUrl: 'https://github.com/ClashKingInc/ClashKingAssets/blob/6da8ce864afe2b4510d3342e1c7374e48d7f5a49/assets/static_data/buildings.json',
  catalogCommit: '6da8ce864afe2b4510d3342e1c7374e48d7f5a49',
});

const ids = Object.freeze({
  1000012: 'airDefense',
  1000019: 'hiddenTesla',
  1000021: 'xBow',
  1000084: 'multiArcherTower',
  1000079: 'multiGearTower',
  1000085: 'ricochetCannon',
  1000015: 'buildersHut',
  1000107: 'spikyTower',
  1000108: 'firecrackerTower',
});
const MAX_TEXT_LENGTH = 1_000_000;
const MAX_ENTRIES = 10_000;

/** Parse a supported in-game export into calculator fields without retaining raw input. */
export function parseVillageExport(input) {
  let raw;
  if (typeof input === 'string') {
    if (input.length > MAX_TEXT_LENGTH) throw new Error('Export is over the 1 MB limit. Use manual entry or choose a smaller village export.');
    try { raw = JSON.parse(input.replace(/^\uFEFF/, '').trim()); }
    catch { throw new Error('That is not valid JSON. Paste the complete in-game village export.'); }
  } else raw = input;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Village export must be a JSON object.');
  if (!Array.isArray(raw.data)) throw new Error('This export does not have the documented `data` array. Use the in-game village JSON export.');
  if (raw.data.length > MAX_ENTRIES) throw new Error('This export contains too many records to inspect safely.');

  const townHalls = raw.data.filter((row) => row && String(row.data) === '1000001');
  if (townHalls.length !== 1) throw new Error('Export must contain exactly one Town Hall record.');
  const thRow = townHalls[0];
  const townHall = strictInteger(thRow.lvl, 'Town Hall level');
  if (![17, 18, 19].includes(townHall)) throw new Error(`Town Hall ${townHall} is outside the supported TH17–19 catalog.`);
  if (strictCount(thRow.cnt ?? 1, 'Town Hall count') !== 1) throw new Error('Export must contain one Town Hall.');
  if (!Object.hasOwn(thRow, 'timer') || strictCount(thRow.timer, 'Town Hall timer') > 0) throw new Error('Town Hall is upgrading or its upgrade state is unknown. Import a fresh export after it finishes, or use manual entry.');

  const inventory = Object.fromEntries(Object.keys(defenses).map((key) => [key, Object.fromEntries(Object.keys(defenses[key].staticWeight).map((level) => [level, 0]))]));
  inventory.archerTower21 = 0;
  inventory.scattershot7 = 0;
  let exportedArcher21 = 0;
  let exportedScattershot7 = 0;
  const totals = Object.fromEntries(Object.keys(defenses).map((key) => [key, 0]));
  let recognized = 0;
  let unmodeledRecords = 0;

  for (const [index, row] of raw.data.entries()) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) throw new Error(`Export record ${index + 1} is not an object.`);
    const id = String(row.data ?? '');
    if (id === '1000001') continue;
    const key = ids[id];
    const mergeInput = id === '1000009' || id === '1000067';
    if (!key && !mergeInput) { unmodeledRecords += 1; continue; }

    const level = strictInteger(row.lvl, `${key ? defenses[key].name : id} level`);
    if (mergeInput && !((id === '1000009' && level === 21) || (id === '1000067' && level === 7))) {
      unmodeledRecords += 1;
      continue;
    }
    const count = strictCount(row.cnt ?? 1, `${key ? defenses[key].name : id} count`);
    if (count === 0) continue;
    if (!Object.hasOwn(row, 'timer')) throw new Error(`${key ? defenses[key].name : 'Merge input'} level ${level} has no timer field; active upgrade state is unknown.`);
    const timer = strictCount(row.timer, `${key ? defenses[key].name : 'Merge input'} timer`);
    if (timer > 0) throw new Error(`${key ? defenses[key].name : 'A merge input'} level ${level} is upgrading. Import a fresh export after it finishes, or use manual entry.`);

    if (mergeInput) {
      if (id === '1000009' && level === 21) exportedArcher21 = safeAdd(exportedArcher21, count, 'Archer Tower level 21 count');
      if (id === '1000067' && level === 7) exportedScattershot7 = safeAdd(exportedScattershot7, count, 'Scattershot level 7 count');
      continue;
    }
    const spec = defenses[key];
    if (!Object.hasOwn(spec.staticWeight, level) || spec.requiredTownHall[level] > townHall) {
      throw new Error(`${spec.name} level ${level} is not in this calculator’s verified TH${townHall} range. The import was not applied; use manual entry.`);
    }
    recognized += 1;
    totals[key] = safeAdd(totals[key], count, `${spec.name} copy count`);
    const cap = spec.villageLimitByTownHall[townHall];
    if (totals[key] > cap) throw new Error(`Export has ${totals[key]} ${spec.name} copies, above the verified TH${townHall} limit of ${cap}. The import was not applied.`);
    inventory[key][level] = safeAdd(inventory[key][level], count, `${spec.name} level ${level} count`);
  }

  const firecrackers = totals.firecrackerTower;
  const availableSlots = defenses.firecrackerTower.villageLimitByTownHall[townHall] - firecrackers;
  const possibleMerges = Math.max(0, Math.min(availableSlots, exportedArcher21, exportedScattershot7));
  inventory.archerTower21 = possibleMerges;
  inventory.scattershot7 = possibleMerges;
  return Object.freeze({
    townHall,
    inventory,
    recognized,
    unmodeledRecords,
    mergeInputs: { archerTower21: inventory.archerTower21, scattershot7: inventory.scattershot7 },
    summary: `${recognized} supported defense record${recognized === 1 ? '' : 's'} read at TH${townHall}; ${unmodeledRecords} record${unmodeledRecords === 1 ? '' : 's'} outside supported calculator levels left unmodeled. ${possibleMerges} complete Firecracker merge pair${possibleMerges === 1 ? '' : 's'} usable within the two-tower cap; surplus merge inputs are not modeled.`,
  });
}

function strictInteger(value, label) {
  if (value === '' || value === null || value === undefined || typeof value === 'boolean' || !Number.isSafeInteger(Number(value)) || Number(value) < 1) throw new Error(`${label} is missing or invalid. The import was not applied.`);
  return Number(value);
}
function strictCount(value, label) {
  if (value === '' || value === null || value === undefined || typeof value === 'boolean' || !Number.isSafeInteger(Number(value)) || Number(value) < 0 || Number(value) > 1000) throw new Error(`${label} is missing or invalid. The import was not applied.`);
  return Number(value);
}
function safeAdd(a, b, label) {
  const next = a + b;
  if (!Number.isSafeInteger(next)) throw new Error(`${label} exceeds safe integer range.`);
  return next;
}
