import { items, itemsById, recommendationItems } from './weight-data.mjs';
import { weightedInventoryRows } from './inventory-weight-data.mjs';
import { representativeItem } from './active-build-art.mjs';

// Native JSON building IDs and sections are treated as local input only.
export const exportSource = Object.freeze({
  guideUrl: 'https://github.com/mateobaricevic/coc-rush-helper#use',
  parserReferenceUrl: 'https://github.com/mateobaricevic/coc-rush-helper/blob/b4fc8a956ce5c2b3c264e7111c91aac1d27eb30/dist/engine.js',
  catalogUrl: 'https://github.com/ClashKingInc/ClashKingAssets/blob/6da8ce864afe2b4510d3342e1c7374e48d7f5a49/assets/static_data/buildings.json',
  catalogCommit: '6da8ce864afe2b4510d3342e1c7374e48d7f5a49',
});
const externalById = new Map(Object.values(weightedInventoryRows).flat().map((row) => [row.id, row]));
const TOWN_HALL_ID = 1000001;
const BOB_HUT_ID = 1000064;
const MAX_TEXT_BYTES = 1_000_000;
const MAX_BUILDINGS = 10_000;
const MAX_COUNT = 1000;
const MAX_PROFILE_ROWS = 2_000;
const ROOT_SECTIONS = Object.freeze(['buildings', 'traps', 'units', 'siege_machines', 'heroes', 'spells', 'pets', 'equipment']);

/** Parse the native export and retain only selected item facts needed by the local dashboard. */
export function parseVillageExport(input, { projectResearchProfile = null, supportedTownHalls = null } = {}) {
  let raw;
  if (typeof input === 'string') {
    if (input.length > MAX_TEXT_BYTES || new TextEncoder().encode(input).byteLength > MAX_TEXT_BYTES) throw new Error('Export is over the 1 MB limit. Paste a smaller in-game village export.');
    try { raw = JSON.parse(input.replace(/^\uFEFF/, '').trim()); }
    catch { throw new Error('That is not valid JSON. Paste the complete in-game village export.'); }
  } else raw = input;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Village export must be a JSON object.');
  if (!Array.isArray(raw.buildings)) throw new Error('Native village export must contain the root `buildings` array.');
  if (!raw.buildings.length || raw.buildings.length > MAX_BUILDINGS) throw new Error('Native village export must contain a bounded, nonempty building list.');
  const exportCapturedAt = parseExportTimestamp(raw.timestamp);
  if (!exportCapturedAt) throw new Error('Native village export is missing or has an implausible timestamp. Use a complete in-game export.');

  const sections = [];
  for (const field of ROOT_SECTIONS) {
    if (field === 'buildings' && !Array.isArray(raw[field])) continue;
    if (!Object.hasOwn(raw, field)) continue;
    if (!Array.isArray(raw[field]) || raw[field].length > MAX_PROFILE_ROWS) throw new Error(`${field} section must be a bounded native export array.`);
    sections.push([field, raw[field]]);
  }
  const rows = [];
  for (const [field, list] of sections) {
    for (const [index, row] of list.entries()) {
      if (!row || typeof row !== 'object' || Array.isArray(row)) throw new Error(`${field} record ${index + 1} is not an object.`);
      if (row.village && !['home', 'homeVillage'].includes(row.village)) continue;
      rows.push({ field, row, id: strictInteger(row.data, `${field} record ${index + 1} ID`) });
    }
  }
  const townHalls = rows.filter(({ field, id }) => field === 'buildings' && id === TOWN_HALL_ID);
  if (townHalls.length !== 1) throw new Error('Native export must contain exactly one Home Village Town Hall.');
  const townHallRow = townHalls[0].row;
  const townHall = strictInteger(townHallRow.lvl, 'Town Hall level');
  if (townHall < 1 || townHall > 19 || (supportedTownHalls && !supportedTownHalls.includes(townHall))) throw new Error(`Town Hall ${townHall} is outside this export parser's supported range (1–19).`);
  if (optionalCount(townHallRow.cnt, 'Town Hall count') !== 1) throw new Error('Native export must contain one Town Hall.');

  const inventory = Object.fromEntries(Object.values(recommendationItems).map((spec) => [spec.key, Object.fromEntries(Object.keys(spec.staticWeight).map((level) => [level, 0]))]));
  const occupancy = Object.fromEntries(Object.values(recommendationItems).map((spec) => [spec.key, 0]));
  const pendingUpgrades = Object.fromEntries(Object.values(recommendationItems).map((spec) => [spec.key, {}]));
  const pendingDetails = [];
  const activeBuilds = [];
  const unmodeledDefenses = [];
  const unmodeledItems = new Map();
  const totals = Object.fromEntries(Object.values(recommendationItems).map((spec) => [spec.key, 0]));
  const weightedItems = new Map();
  const bobHutRows = [];
  let recognized = 0;
  let unmodeledRecords = 0;

  for (const { field, row, id } of rows) {
    const spec = itemsById[id];
    const external = externalById.get(id);
    const confirmedBuilding = representativeItem(id, 'building');
    const name = spec?.name ?? external?.name ?? confirmedBuilding?.name ?? `Unknown building #${id}`;
    const category = spec?.category ?? external?.category ?? confirmedBuilding?.category ?? 'unknown';
    const count = optionalCount(row.cnt, `${name} count`);
    const timer = optionalTimer(row.timer, `${name} timer`);
    const upgrading = timer > 0;
    const level = row.lvl === undefined && id === 1000097 ? null : defenseLevel(row.lvl, `${name} level`, upgrading);
    if (count === 0) continue;
    if (id === BOB_HUT_ID && field === 'buildings') bobHutRows.push({ level, timer, count });
    if (upgrading) {
      activeBuilds.push({ id, name, key: spec?.key ?? null, category, field, currentLevel: level, pendingLevel: level === null ? null : level + 1, count, timerValue: timer, extra: [true, 1, '1'].includes(row.extra) });
    }
    if (id === TOWN_HALL_ID) {
      if (upgrading) pendingDetails.push({ name, key: 'townHall', currentLevel: level, pendingLevel: level + 1, count, timerValue: timer });
      const thWeight = items.townHall.staticWeight[level];
      if (thWeight !== undefined) addWeightedItem(weightedItems, { id, name, category: 'building', level, count, weight: thWeight, upgrading, field });
      continue;
    }
    if (id === BOB_HUT_ID || (!spec && !external)) {
      if (!spec && !external) {
        unmodeledRecords += 1;
        const unmodeledKey = `${field}:${id}:${level ?? 'unknown'}`;
        const previous = unmodeledItems.get(unmodeledKey);
        if (previous) previous.count += count;
        else unmodeledItems.set(unmodeledKey, { id, name, category: 'unmodeled', level, count, field, weight: null });
      }
      continue;
    }
    if (spec) {
      if (!spec.recommendations) {
        const weight = spec.staticWeight[level];
        addWeightedItem(weightedItems, { id, name, category: spec.category, level, count, weight: weight ?? null, upgrading, field });
        continue;
      }
      const expectedField = spec.category === 'trap' ? 'traps' : 'buildings';
      if (field !== expectedField) { unmodeledRecords += 1; continue; }
      totals[spec.key] = safeAdd(totals[spec.key] ?? 0, count, `${name} copy count`);
      const cap = spec.villageLimitByTownHall[townHall];
      if (Number.isSafeInteger(cap) && totals[spec.key] > cap) throw new Error(`Export has ${totals[spec.key]} ${name} copies, above the verified TH${townHall} limit of ${cap}. The import was not applied.`);
      const required = spec.requiredTownHall[level];
      if (Number.isSafeInteger(required) && required > townHall) throw new Error(`Export has ${name} level ${level}, which is unavailable at Town Hall ${townHall}. The import was not applied.`);
      const weight = spec.staticWeight[level];
      if (weight === undefined) {
        occupancy[spec.key] = safeAdd(occupancy[spec.key], count, `${name} unmodeled occupancy`);
        unmodeledDefenses.push({ name, key: spec.key, category: spec.category, level, count, upgrading, ...(level === 0 ? { constructing: true } : {}), pendingLevel: upgrading ? level + 1 : null });
        continue;
      }
      recognized += 1;
      inventory[spec.key][level] = safeAdd(inventory[spec.key][level] ?? 0, count, `${name} level ${level} count`);
      if (upgrading) {
        pendingUpgrades[spec.key][level] = safeAdd(pendingUpgrades[spec.key][level] ?? 0, count, `${name} pending upgrade count`);
        pendingDetails.push({ name, key: spec.key, category: spec.category, currentLevel: level, pendingLevel: level + 1, count, timerValue: timer });
      }
      addWeightedItem(weightedItems, { id, name, category: spec.category, level, count, weight, upgrading, field });
      continue;
    }
    if (external) {
      const sourceFieldOkay = external.category === 'troops' ? ['units', 'siege_machines'].includes(field) : external.category === 'spells' ? field === 'spells' : field === external.category;
      if (!sourceFieldOkay) { unmodeledRecords += 1; continue; }
      const weights = Object.fromEntries(external.weights);
      addWeightedItem(weightedItems, { id, name, category: external.category, level, count, weight: weights[level] ?? null, upgrading, field });
      continue;
    }
  }

  const readyMergeInputs = {
    archerTower21: Math.max(0, (inventory.archerTower?.[21] ?? 0) - (pendingUpgrades.archerTower?.[21] ?? 0)),
    scattershot7: Math.max(0, (inventory.scattershot?.[7] ?? 0) - (pendingUpgrades.scattershot?.[7] ?? 0)),
  };
  const firecrackerCap = items.firecrackerTower.villageLimitByTownHall[townHall] ?? 0;
  const existingFirecrackers = totals.firecrackerTower ?? 0;
  const possibleMerges = Math.max(0, Math.min(readyMergeInputs.archerTower21, readyMergeInputs.scattershot7, firecrackerCap - existingFirecrackers));
  const mergeInputs = { archerTower21: possibleMerges, scattershot7: possibleMerges };
  inventory.archerTower21 = possibleMerges;
  inventory.scattershot7 = possibleMerges;
  const builderHuts = Object.values(inventory.buildersHut ?? {}).reduce((sum, count) => sum + count, 0);
  const bobBuilder = bobHutRows.some((row) => row.level >= 6 && row.count > 0) ? 1 : 0;
  const builderCount = builderHuts + bobBuilder;
  const unmodeledCopies = unmodeledDefenses.reduce((total, entry) => total + entry.count, 0);
  const summary = `${recognized} defense, trap, and wall level rows have selected static weights; ${weightedItems.size} grouped weighted inventory rows shown. ${activeBuilds.length} active build rows include non-defense buildings. ${possibleMerges} legal Firecracker merge pair${possibleMerges === 1 ? '' : 's'} are currently available.${unmodeledCopies ? ` ${unmodeledCopies} unsupported defense copies still reserve verified caps.` : ''}`;
  const result = {
    townHall, exportCapturedAt: exportCapturedAt.toISOString(), timestampValid: true,
    inventory, occupancy, pendingUpgrades, pendingDetails, activeBuilds, unmodeledDefenses,
    weightedInventory: Object.freeze([...weightedItems.values()].sort((a, b) => a.category.localeCompare(b.category) || a.name.localeCompare(b.name) || a.level - b.level)),
    unmodeledItems: Object.freeze([...unmodeledItems.values()]),
    recognized, unmodeledRecords, builderCount, builderCountBreakdown: Object.freeze({ builderHuts, bobBuilder }), mergeInputs,
    coverageWarning: 'Selected catalog rows cover listed defenses, traps, walls, Town Hall, Clan Castle, and the supplied troop, spell, hero, pet, and equipment rows. Other known native items or unsupported levels remain unweighted.',
    summary,
  };
  if (projectResearchProfile) result.researchProfile = projectResearchProfile(raw, townHall);
  return Object.freeze(result);
}

/** Compute the live remaining countdown from its export-time anchor without completing a build. */
export function remainingSeconds(timerValue, exportCapturedAt, now = Date.now()) {
  if (!Number.isSafeInteger(timerValue) || timerValue < 0) throw new Error('Timer must be a nonnegative integer number of seconds.');
  const captured = Date.parse(exportCapturedAt);
  if (!Number.isFinite(captured) || !Number.isFinite(now)) throw new Error('Timer anchor must be a valid export timestamp.');
  return Math.max(0, timerValue - Math.floor((now - captured) / 1000));
}
function addWeightedItem(itemsByKey, row) {
  const key = `${row.category}:${row.id}:${row.level}:${row.upgrading}`;
  const previous = itemsByKey.get(key);
  if (previous) previous.count += row.count;
  else itemsByKey.set(key, { ...row });
}
function parseExportTimestamp(value) {
  const minSeconds = 946684800;
  const maxSeconds = 4102444800;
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
function defenseLevel(value, label, constructing) {
  if (value === 0 && constructing) return 0;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) throw new Error(value === 0 ? `${label} level 0 requires a positive construction timer.` : `${label} is missing or invalid; native export values must be JSON integers.`);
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
