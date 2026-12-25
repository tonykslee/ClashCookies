import { defenses } from './weight-data.mjs';
import researchCatalog from './research-intake/research-catalog.json' with { type: 'json' };

// Public ClashKingAssets building IDs, pinned to the 2026-11-21 catalog.
// Native exports use root `buildings`; each row uses numeric `data` and `lvl`.
export const exportSource = Object.freeze({
  guideUrl: 'https://github.com/mateobaricevic/coc-rush-helper#use',
  parserReferenceUrl: 'https://raw.githubusercontent.com/mateobaricevic/coc-rush-helper/main/dist/engine.js',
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
const buildingNames = Object.freeze({
  1000009: 'Archer Tower',
  1000067: 'Scattershot',
});
const buildingIdsByKey = Object.freeze(Object.fromEntries(Object.entries(ids).map(([id, key]) => [key, Number(id)])));

/** Build an allowlisted current-inventory summary from a fully validated local import. */
export function contributionDefenseRows(imported) {
  if (!imported || !imported.inventory || ![17, 18, 19].includes(imported.townHall)) throw new Error('A validated village import is required.');
  const rows = [];
  for (const [key, levels] of Object.entries(imported.inventory)) {
    const buildingId = key === 'archerTower21' ? 1000009 : key === 'scattershot7' ? 1000067 : buildingIdsByKey[key];
    if (!buildingId) continue;
    if (key === 'archerTower21' || key === 'scattershot7') {
      const level = key === 'archerTower21' ? 21 : 7;
      if (Number.isSafeInteger(levels) && levels > 0) rows.push({ buildingId, level, count: levels, upgrading: false });
      continue;
    }
    for (const [rawLevel, rawCount] of Object.entries(levels)) {
      const level = Number(rawLevel);
      const count = rawCount;
      if (!Number.isSafeInteger(level) || !Number.isSafeInteger(count) || count < 1) continue;
      const upgrading = imported.pendingUpgrades?.[key]?.[rawLevel] ?? 0;
      if (upgrading > count) throw new Error('Imported pending counts exceed their current defense count.');
      if (count - upgrading > 0) rows.push({ buildingId, level, count: count - upgrading, upgrading: false });
      if (upgrading > 0) rows.push({ buildingId, level, count: upgrading, upgrading: true });
    }
  }
  for (const item of imported.unmodeledDefenses ?? []) {
    const buildingId = item.key ? buildingIdsByKey[item.key] : null;
    if (!buildingId || !Number.isSafeInteger(item.level) || !Number.isSafeInteger(item.count) || item.count < 1) continue;
    rows.push({ buildingId, level: item.level, count: item.count, upgrading: Boolean(item.upgrading) });
  }
  return rows.sort((a, b) => a.buildingId - b.buildingId || a.level - b.level || Number(a.upgrading) - Number(b.upgrading));
}
const TOWN_HALL_ID = 1000001;
const CRAFTING_STATION_ID = 1000097;
const MAX_TEXT_BYTES = 1_000_000;
const MAX_BUILDINGS = 10_000;
const MAX_COUNT = 1000;
const MAX_PROFILE_ROWS = 250;
const PROFILE_SECTIONS = Object.freeze([
  ['walls', 'wall', 'buildings', (row) => row.data === 1000010],
  ['traps', 'trap', 'traps'],
  ['heroes', 'hero', 'heroes'],
  ['troops', 'troop', 'units'],
  ['siegeMachines', 'siegeMachine', 'siege_machines'],
  ['spells', 'spell', 'spells'],
  ['pets', 'pet', 'pets'],
  ['equipment', 'equipment', 'equipment'],
]);

/** Parse the native village export without retaining player identity or unrelated fields. */
export function parseVillageExport(input) {
  let raw;
  if (typeof input === 'string') {
    if (input.length > MAX_TEXT_BYTES || new TextEncoder().encode(input).byteLength > MAX_TEXT_BYTES) {
      throw new Error('Export is over the 1 MB limit. Use manual entry or choose a smaller village export.');
    }
    try { raw = JSON.parse(input.replace(/^\uFEFF/, '').trim()); }
    catch { throw new Error('That is not valid JSON. Paste the complete in-game village export.'); }
  } else raw = input;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Village export must be a JSON object.');
  if (!Array.isArray(raw.buildings)) throw new Error('Native village export must contain the root `buildings` array.');
  if (raw.buildings.length === 0 || raw.buildings.length > MAX_BUILDINGS) throw new Error('Native village export must contain a bounded, nonempty building list.');
  const exportCapturedAt = parseExportTimestamp(raw.timestamp);
  if (!exportCapturedAt) throw new Error('Native village export is missing or has an implausible timestamp. Use a complete in-game export.');

  const rows = [];
  for (const [index, row] of raw.buildings.entries()) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) throw new Error(`Building record ${index + 1} is not an object.`);
    // Builder Base and other explicitly non-home records never enter Home Village counts.
    if (row.village && !['home', 'homeVillage'].includes(row.village)) continue;
    const id = strictInteger(row.data, `Building record ${index + 1} ID`);
    rows.push({ row, id });
  }

  const townHalls = rows.filter(({ id }) => id === TOWN_HALL_ID);
  if (townHalls.length !== 1) throw new Error('Native export must contain exactly one Home Village Town Hall.');
  const townHallRow = townHalls[0].row;
  const townHall = strictInteger(townHallRow.lvl, 'Town Hall level');
  if (![17, 18, 19].includes(townHall)) throw new Error(`Town Hall ${townHall} is outside the supported TH17–19 catalog.`);
  const townHallCount = optionalCount(townHallRow.cnt, 'Town Hall count');
  if (townHallCount !== 1) throw new Error('Native export must contain one Town Hall.');
  const townHallTimer = optionalTimer(townHallRow.timer, 'Town Hall timer');
  const researchProfile = buildResearchProfile(raw, townHall);

  const inventory = Object.fromEntries(Object.keys(defenses).map((key) => [
    key,
    Object.fromEntries(Object.keys(defenses[key].staticWeight).map((level) => [level, 0])),
  ]));
  const occupancy = Object.fromEntries(Object.keys(defenses).map((key) => [key, 0]));
  inventory.archerTower21 = 0;
  inventory.scattershot7 = 0;
  const pendingUpgrades = Object.fromEntries(Object.keys(defenses).map((key) => [key, {}]));
  const pendingDetails = [];
  const unmodeledDefenses = [];
  const totals = Object.fromEntries(Object.keys(defenses).map((key) => [key, 0]));
  let readyArcher21 = 0;
  let readyScattershot7 = 0;
  let pendingArcher21 = 0;
  let pendingScattershot7 = 0;
  let recognized = 0;
  let unmodeledRecords = 0;

  for (const { row, id } of rows) {
    if (id === TOWN_HALL_ID) continue;
    if (id === CRAFTING_STATION_ID && row.types !== undefined) continue;
    const key = ids[id];
    const mergeName = buildingNames[id];
    if (!key && !mergeName) { unmodeledRecords += 1; continue; }

    const name = key ? defenses[key].name : mergeName;
    const count = optionalCount(row.cnt, `${name} count`);
    const timer = optionalTimer(row.timer, `${name} timer`);
    const upgrading = timer > 0;
    const level = key ? defenseLevel(row.lvl, `${name} level`, upgrading) : strictInteger(row.lvl, `${name} level`);
    if (count === 0) continue;
    const pendingLevel = upgrading ? level + 1 : null;

    if (mergeName) {
      if (id === 1000009 && level === 21) {
        if (upgrading) pendingArcher21 = safeAdd(pendingArcher21, count, 'Archer Tower merge inputs');
        else readyArcher21 = safeAdd(readyArcher21, count, 'Archer Tower merge inputs');
      } else if (id === 1000067 && level === 7) {
        if (upgrading) pendingScattershot7 = safeAdd(pendingScattershot7, count, 'Scattershot merge inputs');
        else readyScattershot7 = safeAdd(readyScattershot7, count, 'Scattershot merge inputs');
      } else {
        unmodeledDefenses.push({ name, level, count, upgrading, pendingLevel });
      }
      if (upgrading) pendingDetails.push({ name, currentLevel: level, pendingLevel, count });
      continue;
    }

    const spec = defenses[key];
    totals[key] = safeAdd(totals[key], count, `${name} copy count`);
    const cap = spec.villageLimitByTownHall[townHall];
    if (totals[key] > cap) throw new Error(`Export has ${totals[key]} ${name} copies, above the verified TH${townHall} limit of ${cap}. The import was not applied.`);
    if (Object.hasOwn(spec.requiredTownHall, level) && spec.requiredTownHall[level] > townHall) {
      throw new Error(`Export has ${name} level ${level}, which is unavailable at Town Hall ${townHall}. The import was not applied.`);
    }
    if (level === 0) {
      occupancy[key] = safeAdd(occupancy[key], count, `${name} unmodeled occupancy`);
      unmodeledDefenses.push({ name, key, level, count, upgrading, constructing: true, pendingLevel: 1 });
      pendingDetails.push({ name, key, currentLevel: 0, pendingLevel: 1, count, constructing: true });
      continue;
    }
    if (!Object.hasOwn(spec.staticWeight, level)) {
      occupancy[key] = safeAdd(occupancy[key], count, `${name} unmodeled occupancy`);
      unmodeledDefenses.push({ name, key, level, count, upgrading, pendingLevel });
      if (upgrading) pendingDetails.push({ name, currentLevel: level, pendingLevel, count });
      continue;
    }

    recognized += 1;
    inventory[key][level] = safeAdd(inventory[key][level], count, `${name} level ${level} count`);
    if (upgrading) {
      pendingUpgrades[key][level] = safeAdd(pendingUpgrades[key][level] ?? 0, count, `${name} pending upgrade count`);
      pendingDetails.push({ name, key, currentLevel: level, pendingLevel, count });
    }
  }

  const firecrackers = totals.firecrackerTower;
  const availableSlots = defenses.firecrackerTower.villageLimitByTownHall[townHall] - firecrackers;
  const possibleMerges = Math.max(0, Math.min(availableSlots, readyArcher21, readyScattershot7));
  inventory.archerTower21 = possibleMerges;
  inventory.scattershot7 = possibleMerges;
  if (townHallTimer > 0) pendingDetails.push({ name: 'Town Hall', currentLevel: townHall, pendingLevel: townHall + 1, count: 1 });

  const unmodeledText = unmodeledDefenses.map((item) => `${item.name} level ${item.level} × ${item.count}${item.upgrading ? ` (upgrading toward ${item.pendingLevel ?? 'an unknown level'})` : ''}`).join('; ');
  const pendingText = pendingDetails.length
    ? ` ${pendingDetails.length} grouped building record${pendingDetails.length === 1 ? '' : 's'} upgrading; each remains counted at its current level, and only idle copies can be selected for actions.`
    : '';
  const mergePendingText = pendingArcher21 || pendingScattershot7
    ? ` ${pendingArcher21} Archer Tower and ${pendingScattershot7} Scattershot merge inputs are upgrading and unavailable for merge scenarios.`
    : '';
  const unmodeledTextSummary = unmodeledText ? ` Unmodeled supported-category levels: ${unmodeledText}.` : '';
  return Object.freeze({
    townHall,
    exportCapturedAt: exportCapturedAt.toISOString(),
    timestampValid: true,
    townHallUpgrading: townHallTimer > 0,
    inventory,
    occupancy,
    pendingUpgrades,
    pendingDetails,
    unmodeledDefenses,
    recognized,
    unmodeledRecords,
    researchProfile,
    mergeInputs: { archerTower21: inventory.archerTower21, scattershot7: inventory.scattershot7 },
    coverageWarning: 'This is partial coverage: a defense import, not a complete village profile. Unmodeled levels reserve known building caps but have no static weight; verify the remaining inventory manually.',
    summary: `${recognized} supported defense record${recognized === 1 ? '' : 's'} read at current TH${townHall}; ${unmodeledRecords} unrelated building record${unmodeledRecords === 1 ? '' : 's'} left unmodeled. ${possibleMerges} complete Firecracker merge pair${possibleMerges === 1 ? '' : 's'} ready within the two-tower cap.${pendingText}${mergePendingText}${unmodeledTextSummary}${Object.values(occupancy).reduce((sum, count) => sum + count, 0) ? ` ${Object.values(occupancy).reduce((sum, count) => sum + count, 0)} unmodeled defense copies still occupy verified caps.` : ''}`,
  });
}

/** Project only pinned, Home Village research categories without retaining the export. */
function buildResearchProfile(raw, townHall) {
  const coverage = {};
  const rows = [];
  for (const [coverageName, category, field, filter] of PROFILE_SECTIONS) {
    const present = Object.hasOwn(raw, field);
    let unknownRows = 0;
    if (!present) {
      coverage[coverageName] = { present: false, unknownRows };
      continue;
    }
    if (!Array.isArray(raw[field])) throw new Error(`${field} section must be a native export array.`);
    if (raw[field].length > MAX_PROFILE_ROWS) throw new Error(`${field} section exceeds the bounded native profile range.`);
    const totals = new Map();
    for (const row of raw[field]) {
      if (!row || typeof row !== 'object' || Array.isArray(row)) throw new Error(`${field} record is not an object.`);
      if (row.village && !['home', 'homeVillage'].includes(row.village)) continue;
      if (filter && !filter(row)) continue;
      const id = strictInteger(row.data, `${field} record ID`);
      const spec = researchCatalog.categories[category]?.[String(id)];
      if (!spec) { unknownRows += 1; continue; }
      const level = profileLevel(row.lvl, `${field} record level`);
      const count = optionalCount(row.cnt, `${field} record count`);
      const timer = optionalTimer(row.timer, `${field} record timer`);
      if (count === 0) continue;
      const availableLevels = spec.levels.filter(([, requiredTownHall]) => requiredTownHall <= townHall).map(([candidate]) => candidate);
      const maximumLevel = availableLevels.length ? Math.max(...availableLevels) : 0;
      if (level > maximumLevel || (timer > 0 && level >= maximumLevel)) throw new Error(`${field} record level or upgrade state is unavailable at this Town Hall in the pinned catalog.`);
      if (category !== 'wall' && category !== 'trap' && count !== 1) throw new Error(`${field} records must have one copy per exact catalog item.`);
      const copyLimit = spec.copyLimitByTownHall?.[String(townHall)] ?? 1;
      const key = `${id}:${level}:${timer > 0}`;
      const existing = totals.get(key) ?? { category, id, level, count: 0, upgrading: timer > 0 };
      existing.count += count;
      if (existing.count > MAX_COUNT) throw new Error(`${field} grouped count exceeds the bounded import range.`);
      totals.set(key, existing);
    }
    const byId = new Map();
    for (const item of totals.values()) {
      byId.set(item.id, (byId.get(item.id) ?? 0) + item.count);
      rows.push(item);
    }
    for (const [id, total] of byId) {
      const spec = researchCatalog.categories[category][String(id)];
      const copyLimit = spec.copyLimitByTownHall?.[String(townHall)] ?? 1;
      if (total > copyLimit) throw new Error(`${field} record exceeds the verified copy limit for this Town Hall.`);
    }
    coverage[coverageName] = { present: true, unknownRows };
  }
  rows.sort((a, b) => a.category.localeCompare(b.category) || a.id - b.id || a.level - b.level || Number(a.upgrading) - Number(b.upgrading));
  if (rows.length > MAX_PROFILE_ROWS) throw new Error('The supported village research profile exceeds the bounded record range.');
  return Object.freeze({ coverage: Object.freeze(coverage), rows: Object.freeze(rows.map((row) => Object.freeze(row))) });
}

/** Build the versioned profile payload; absent sections remain explicitly unknown. */
export function contributionResearchProfile(imported) {
  if (!imported?.researchProfile?.coverage || !Array.isArray(imported.researchProfile.rows)) throw new Error('A validated village import is required.');
  return imported.researchProfile;
}

function validTimestamp(value) {
  return parseExportTimestamp(value) !== null;
}
function parseExportTimestamp(value) {
  const minSeconds = 946684800; // 2000-01-01 UTC
  const maxSeconds = 4102444800; // 2100-01-01 UTC
  if (typeof value === 'number' && Number.isSafeInteger(value)) {
    const milliseconds = value >= minSeconds && value <= maxSeconds ? value * 1000 : value;
    const parsed = new Date(milliseconds);
    return Number.isFinite(parsed.getTime()) && parsed.getTime() >= minSeconds * 1000 && parsed.getTime() <= maxSeconds * 1000 ? parsed : null;
  }
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && parsed >= minSeconds * 1000 && parsed <= maxSeconds * 1000 ? new Date(parsed) : null;
}
function strictInteger(value, label) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) throw new Error(`${label} is missing or invalid; native export values must be JSON integers.`);
  return value;
}
function profileLevel(value, label) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new Error(`${label} is missing or invalid; native export values must be nonnegative JSON integers.`);
  return value;
}
function defenseLevel(value, label, constructing) {
  if (value === 0 && constructing) return 0;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new Error(value === 0 ? `${label} level 0 requires a positive construction timer.` : `${label} is missing or invalid; native export values must be JSON integers.`);
  }
  return value;
}
function optionalCount(value, label) {
  if (value === undefined) return 1;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > MAX_COUNT) throw new Error(`${label} is missing or invalid; native export values must be JSON integers.`);
  return value;
}
function optionalTimer(value, label) {
  if (value === undefined) return 0;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new Error(`${label} is missing or invalid; native export values must be nonnegative JSON integers.`);
  return value;
}
function safeAdd(left, right, label) {
  const value = left + right;
  if (!Number.isSafeInteger(value)) throw new Error(`${label} exceeds safe integer range.`);
  return value;
}
