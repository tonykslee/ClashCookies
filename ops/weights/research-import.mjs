import researchCatalog from './research-intake/research-catalog.json' with { type: 'json' };
import { parseVillageExport as parseCoreVillageExport } from './import-core.mjs';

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
const defenseIds = Object.freeze({
  airDefense: 1000012, hiddenTesla: 1000019, xBow: 1000021, multiArcherTower: 1000084,
  multiGearTower: 1000079, ricochetCannon: 1000085, buildersHut: 1000015,
  spikyTower: 1000107, firecrackerTower: 1000108,
});
const buildingIdsByKey = Object.freeze(Object.fromEntries(Object.entries(defenseIds).map(([key, id]) => [key, id])));

/** Preserve the legacy TH17–19 research parser through the shared local defense parser. */
export function parseVillageExport(input) {
  return parseCoreVillageExport(input, { projectResearchProfile: buildResearchProfile, supportedTownHalls: [17, 18, 19] });
}

/** Build the existing versioned, allowlisted defense contribution summary. */
export function contributionDefenseRows(imported) {
  if (!imported || !imported.inventory || ![17, 18, 19].includes(imported.townHall)) throw new Error('A validated village import is required.');
  const rows = [];
  for (const [key, levels] of Object.entries(imported.inventory)) {
    const buildingId = key === 'archerTower21' ? 1000009 : key === 'scattershot7' ? 1000067 : defenseIds[key];
    if (!buildingId) continue;
    if (key === 'archerTower21' || key === 'scattershot7') {
      const level = key === 'archerTower21' ? 21 : 7;
      if (Number.isSafeInteger(levels) && levels > 0) rows.push({ buildingId, level, count: levels, upgrading: false });
      continue;
    }
    for (const [rawLevel, rawCount] of Object.entries(levels)) {
      const level = Number(rawLevel);
      if (!Number.isSafeInteger(level) || !Number.isSafeInteger(rawCount) || rawCount < 1) continue;
      const upgrading = imported.pendingUpgrades?.[key]?.[rawLevel] ?? 0;
      if (upgrading > rawCount) throw new Error('Imported pending counts exceed their current defense count.');
      if (rawCount - upgrading > 0) rows.push({ buildingId, level, count: rawCount - upgrading, upgrading: false });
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

/** Project pinned Home Village research rows only for the dormant legacy flow. */
function buildResearchProfile(raw, townHall) {
  const coverage = {};
  const rows = [];
  for (const [coverageName, category, field, filter] of PROFILE_SECTIONS) {
    const present = Object.hasOwn(raw, field);
    let unknownRows = 0;
    if (!present) { coverage[coverageName] = { present: false, unknownRows }; continue; }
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
      const key = `${id}:${level}:${timer > 0}`;
      const existing = totals.get(key) ?? { category, id, level, count: 0, upgrading: timer > 0 };
      existing.count += count;
      if (existing.count > 1000) throw new Error(`${field} grouped count exceeds the bounded import range.`);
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

/** Return the allowlisted research projection already attached by the legacy parser. */
export function contributionResearchProfile(imported) {
  if (!imported?.researchProfile?.coverage || !Array.isArray(imported.researchProfile.rows)) throw new Error('A validated village import is required.');
  return imported.researchProfile;
}

/** Validate a positive integer in the legacy research profile. */
function strictInteger(value, label) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) throw new Error(`${label} is missing or invalid; native export values must be JSON integers.`);
  return value;
}
/** Validate a nonnegative catalog profile level. */
function profileLevel(value, label) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new Error(`${label} is missing or invalid; native export values must be nonnegative JSON integers.`);
  return value;
}
/** Apply the legacy profile's bounded count default. */
function optionalCount(value, label) {
  if (value === undefined) return 1;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > 1000) throw new Error(`${label} is missing or invalid; native export values must be JSON integers.`);
  return value;
}
/** Validate the legacy profile's nonnegative timer marker. */
function optionalTimer(value, label) {
  if (value === undefined) return 0;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new Error(`${label} is missing or invalid; native export values must be nonnegative JSON integers.`);
  return value;
}
