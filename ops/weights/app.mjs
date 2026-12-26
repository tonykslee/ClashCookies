import { parseVillageExport, remainingSeconds } from './import.mjs';
import { coveredStaticWeight, planFastestToGoal, planLookahead, recommendUpgrades, visibleWeightRange } from './recommend.mjs';
import { resolveMeasuredWeight, verifiedStorageMultipliers } from './measurement.mjs';
import { itemsById } from './weight-data.mjs';
import { artworkFor } from './asset-map.mjs';
import { loadPrivatePreviewManifest, selectPrivateArtSource } from './local-assets/private-art.mjs';
import { loadPublicAssetManifest } from './local-assets/public-art.mjs';
import { activeBuildDetail } from './active-build-format.mjs';
import { representativeArtForBuild } from './active-build-art.mjs';

/** Look up one element in the static page. */
const $ = (selector) => document.querySelector(selector);
const villageInput = $('#village-json');
const importMessage = $('#import-message');
const importState = $('#import-state');
const inventoryList = $('#inventory-list');
const weightedList = $('#weighted-list');
const availableList = $('#available-list');
const planList = $('#plan-list');
let imported = null;
let selectedMode = 'weight';
let measurementInputMode = 'auto';
let scheduleCache = null;
let privateLevelAssets = new Map();
let publicRepresentativeAssets = new Map();
const privateArtFrames = new Map();
let activeBuildSignature = null;
const motionPreference = window.matchMedia?.('(prefers-reduced-motion: reduce)');
const privateArtObserver = 'IntersectionObserver' in window ? new IntersectionObserver((entries) => {
  for (const entry of entries) {
    const state = privateArtFrames.get(entry.target);
    if (!state) continue;
    state.visible = entry.isIntersecting;
    applyPrivateArt(state);
  }
}, { rootMargin: '48px' }) : null;

motionPreference?.addEventListener?.('change', () => {
  for (const state of privateArtFrames.values()) applyPrivateArt(state);
});
document.addEventListener('visibilitychange', () => {
  for (const state of privateArtFrames.values()) applyPrivateArt(state);
});

void Promise.all([
  loadPublicAssetManifest(new URL(window.location.href)),
  loadPrivatePreviewManifest(new URL(window.location.href)),
]).then(([publicAssets, privateAssets]) => {
  publicRepresentativeAssets = publicAssets.representatives ?? new Map();
  const assets = new Map([...publicAssets, ...privateAssets]);
  privateLevelAssets = assets;
  if (imported) {
    renderInventory();
    renderRecommendations();
  }
});

/** Format an integer for compact dashboard labels. */
function numberText(value) { return new Intl.NumberFormat('en-US').format(value); }
/** Format a signed static delta. */
function signed(value) { return `${value > 0 ? '+' : ''}${numberText(value)}`; }
/** Validate measured and goal inputs without browser number steppers. */
function parseWeight(field, required) {
  const raw = field.value.trim();
  if (!raw && !required) return null;
  if (!/^\d{1,8}$/.test(raw)) throw new Error(required ? 'Enter your measured weight as a whole number.' : 'Enter a whole-number goal or clear the field.');
  const value = Number(raw);
  if (value < 1 || value > 10_000_000) throw new Error('Weight must be from 1 to 10,000,000.');
  return value;
}
/** Convert a static delta to its visible sensitivity and preserve positive gains. */
function visibleGainText(staticDelta) {
  const { gainLow, gainHigh } = visibleWeightRange(1, staticDelta);
  return `~+${numberText(gainLow)}–${numberText(gainHigh)}`;
}
/** Show projected visible weight without rounding small positive gains to zero. */
function estimateText(measured, staticDelta) {
  const { low, high } = visibleWeightRange(measured, staticDelta);
  return `${numberText(measured)} → ${numberText(low)}–${numberText(high)}`;
}
/** Format verified elapsed seconds as a readable duration. */
function durationText(seconds) {
  if (seconds === 0) return 'Instant · builder slot required';
  let remaining = Math.max(0, Math.floor(seconds));
  const parts = [];
  for (const [label, size] of [['d', 86400], ['h', 3600], ['m', 60]]) {
    const count = Math.floor(remaining / size);
    remaining %= size;
    if (count) parts.push(`${count}${label}`);
  }
  if (remaining && !parts.length) parts.push(`${remaining}s`);
  return parts.slice(0, 2).join(' ') || '0s';
}
/** Return a readable, local countdown string for an export-anchored timer. */
function activeTimerText(build) {
  const seconds = remainingSeconds(build.timerValue, imported.exportCapturedAt);
  return seconds > 0 ? `${durationText(seconds)} remaining` : '0 · refresh export to confirm';
}
/** Explain whether the preserved raw measurement was treated as a storage value or total. */
function renderMeasurementResult(result, townHall) {
  const output = $('#measurement-result');
  if (result.status === 'empty') {
    output.textContent = 'Enter the visible total or one war-storage amount. Storage auto-detection uses a verified Town Hall limit when available.';
  } else if (result.status === 'invalid') {
    output.textContent = 'Enter a whole number from 1 to 10,000,000.';
  } else if (result.mode === 'storage') {
    output.textContent = result.inputMode === 'auto'
      ? `Entered ${numberText(result.enteredValue)} · Auto detected one storage × ${result.multiplier} = ${numberText(result.visibleWeight)} total visible weight (TH${townHall} max ${numberText(result.maximumVisibleWeight)}).`
      : `TH${townHall} · entered ${numberText(result.enteredValue)} · one storage × ${result.multiplier} = ${numberText(result.visibleWeight)} total visible weight.`;
  } else if (result.mode === 'unavailable') {
    output.textContent = `TH${townHall ?? 'unknown'} single-storage conversion is unavailable · using ${numberText(result.enteredValue)} as total visible weight. For underlevel storages, add actual storage contents and Town Hall contents.`;
  } else if (result.inputMode === 'total') {
    output.textContent = `Total mode · ${numberText(result.enteredValue)} stays total visible weight.`;
  } else if (result.mode === 'visible') {
    output.textContent = `Entered ${numberText(result.enteredValue)} · treated as total visible weight (TH${townHall} storage cutoff ${numberText(result.maximumVisibleWeight / 5)}).`;
  } else if (result.inputMode === 'storage') {
    output.textContent = `TH${townHall ?? 'unknown'} single-storage conversion is unavailable · using ${numberText(result.enteredValue)} as total visible weight.`;
  } else if (Number.isSafeInteger(townHall)) {
    const storageHint = verifiedStorageMultipliers[townHall] ? 'Choose Single storage to use the documented TH factor.' : 'Single-storage conversion is unavailable for this Town Hall.';
    output.textContent = `TH${townHall} Auto cutoff is unverified · ${numberText(result.enteredValue)} stays total visible weight. ${storageHint}`;
  } else {
    output.textContent = `No imported Town Hall · ${numberText(result.enteredValue)} is treated as total visible weight; storage auto-detection is unavailable.`;
  }
}
/** Build the key used by grouped village inventory sections. */
function categoryLabel(category) {
  return ({ defense: 'Defenses', trap: 'Traps', wall: 'Walls', building: 'Buildings', troops: 'Troops', spells: 'Spells', heroes: 'Heroes', pets: 'Pets', equipment: 'Equipment' })[category] ?? 'Unmodeled';
}
/** Render visible category sections with static totals and exact zero/unknown distinction. */
function renderInventory() {
  disposePrivateArtFramesWithin(inventoryList, weightedList);
  inventoryList.replaceChildren();
  weightedList.replaceChildren();
  if (!imported) {
    inventoryList.append(empty('Paste a valid village export to see inventory.'));
    $('#town-hall-label').textContent = '—';
    $('#town-hall-label').removeAttribute('title');
    $('#town-hall-label').removeAttribute('aria-label');
    $('#coverage-note').textContent = '';
    $('#active-builds').hidden = true;
    renderActiveBuilds();
    return;
  }
  $('#town-hall-label').textContent = `Town Hall ${imported.townHall} · ${imported.builderCount} builders`;
  const builderSources = `${imported.builderCountBreakdown.builderHuts} Builder Huts${imported.builderCountBreakdown.bobBuilder ? ' + unlocked B.O.B. builder' : ''}`;
  $('#town-hall-label').title = `Builder count derived from ${builderSources}. An active upgrade does not remove a builder already unlocked.`;
  $('#town-hall-label').setAttribute('aria-label', `Town Hall ${imported.townHall}, ${imported.builderCount} builders. Counted from ${builderSources}.`);
  const grouped = new Map();
  for (const row of imported.weightedInventory) {
    const rows = grouped.get(row.category) ?? [];
    rows.push(row);
    grouped.set(row.category, rows);
  }
  const primaryCategories = ['defense', 'trap', 'wall'];
  const otherCategories = ['building', 'troops', 'spells', 'heroes', 'pets', 'equipment'];
  for (const category of primaryCategories) {
    const section = inventorySection(category, grouped.get(category) ?? [], true);
    if (section) inventoryList.append(section);
  }
  for (const entry of imported.unmodeledDefenses ?? []) {
    inventoryList.append(inventoryRow(entry.name, `Lv ${entry.level} × ${entry.count} · weight unknown`, entry.category ?? 'defense', entry.key, entry.level));
  }
  for (const category of otherCategories) {
    const section = inventorySection(category, grouped.get(category) ?? [], false);
    if (section) weightedList.append(section);
  }
  if (imported.unmodeledItems?.length) {
    const section = inventorySection('unmodeled', imported.unmodeledItems, false);
    if (section) weightedList.append(section);
  }
  $('#coverage-note').textContent = 'Other category StrengthWeight is shown as inventory only; it is not used in the defensive visible-weight estimate.';
  renderActiveBuilds();
}
/** Create one compact category section with a subtotal and exact item rows. */
function inventorySection(category, rows, open) {
  if (!rows.length) return null;
  const section = document.createElement('details');
  section.className = `inventory-group category-${category}`;
  section.open = open;
  const knownTotal = rows.reduce((sum, row) => sum + (Number.isSafeInteger(row.weight) ? row.count * row.weight : 0), 0);
  const unknownCount = rows.filter((row) => row.weight === null).length;
  const summary = document.createElement('summary');
  summary.innerHTML = `<span>${categoryLabel(category)}</span><span>${rows.length} types · ${numberText(knownTotal)} static${unknownCount ? ` · ${unknownCount} unknown` : ''}</span>`;
  section.append(summary);
  const list = document.createElement('div');
  list.className = 'inventory-category-list';
  for (const row of rows) {
    const levelText = row.level === null ? 'level unknown' : `Lv ${row.level}`;
    const weightText = row.weight === null ? 'weight unknown' : `StrengthWeight ${numberText(row.weight)} × ${row.count} = ${numberText(row.weight * row.count)}`;
    list.append(inventoryRow(row.name, `${levelText} × ${row.count} · ${weightText}`, category, itemsById[row.id]?.key, row.level));
  }
  section.append(list);
  return section;
}
/** Create an inventory line with a neutral category-colored mark. */
function inventoryRow(name, details, category = 'defense', key = null, level = null, representative = null) {
  const row = document.createElement('div');
  row.className = `inventory-row category-${category}`;
  const icon = artworkNode(key, level, name, representative);
  const label = document.createElement('span');
  label.className = 'inventory-name';
  label.textContent = name;
  const value = document.createElement('span');
  value.className = 'inventory-levels';
  value.textContent = details;
  row.append(icon, label, value);
  return row;
}
/** Use exact verified or private preview art for this item-level; otherwise show neutral initials. */
function artworkNode(key, level, name, representative = null) {
  const art = artworkFor(key, level);
  const local = representative ?? privateLevelAssets.get(String(key) + ':' + level);
  if (local) {
    const frame = document.createElement('span');
    frame.className = 'level-art-frame';
    frame.setAttribute('aria-hidden', 'true');
    if (representative) {
      frame.classList.add('representative-art');
      frame.title = `Representative Level 1 artwork; current level is ${level ?? 'unknown'}`;
    }
    const fallback = document.createElement('span');
    fallback.className = 'defense-mark level-art-placeholder';
    fallback.textContent = name.split(/\s+/).map((part) => part[0]).join('').slice(0, 2);
    const image = document.createElement('img');
    image.className = 'level-art';
    image.alt = '';
    image.decoding = 'async';
    if (art) image.src = art.path;
    else image.hidden = true;
    image.addEventListener('load', () => { fallback.hidden = true; });
    image.addEventListener('error', () => {
      fallback.hidden = false;
      const state = privateArtFrames.get(frame);
      if (state && image.getAttribute('src') === state.local.animationUrl) {
        state.animationFailed = true;
        applyPrivateArt(state);
      } else if (state && image.getAttribute('src') === state.local.stillUrl) {
        state.stillFailed = true;
        applyPrivateArt(state);
      }
    });
    frame.append(fallback, image);
    const state = { frame, image, fallback, local, fallbackUrl: art?.path ?? null, visible: false, animationFailed: false, stillFailed: false };
    privateArtFrames.set(frame, state);
    if (privateArtObserver) privateArtObserver.observe(frame);
    return frame;
  }
  if (art) {
    const image = document.createElement('img');
    image.className = 'level-art';
    image.src = art.path;
    image.alt = '';
    image.decoding = 'async';
    image.setAttribute('aria-hidden', 'true');
    return image;
  }
  const icon = document.createElement('span');
  icon.className = 'defense-mark level-art-placeholder';
  icon.setAttribute('aria-hidden', 'true');
  icon.textContent = name.split(/\s+/).map((part) => part[0]).join('').slice(0, 2);
  return icon;
}

/** Select one still/animation source for an exact local level and release offscreen motion. */
function applyPrivateArt(state) {
  const reduced = motionPreference?.matches === true;
  const source = selectPrivateArtSource({
    local: state.local,
    visible: state.visible && !document.hidden,
    reducedMotion: reduced,
    animationFailed: state.animationFailed,
    stillFailed: state.stillFailed,
    fallbackUrl: state.fallbackUrl,
  });
  if (source) {
    state.image.hidden = false;
    if (state.image.getAttribute('src') !== source) {
      state.fallback.hidden = true;
      state.image.src = source;
    }
  } else {
    state.image.removeAttribute('src');
    state.image.hidden = true;
    state.fallback.hidden = false;
  }
}
/** Stop animations and release observer state before replacing rendered art nodes. */
function disposePrivateArtFramesWithin(...containers) {
  for (const [frame, state] of privateArtFrames) {
    if (!containers.some((container) => container?.contains(frame))) continue;
    privateArtObserver?.unobserve(frame);
    state.image.removeAttribute('src');
    state.image.hidden = true;
    state.fallback.hidden = false;
    privateArtFrames.delete(frame);
  }
}
/** Render every active home build, including non-defense builder occupancy. */
function renderActiveBuilds() {
  const panel = $('#active-builds');
  const active = imported?.activeBuilds ?? [];
  panel.hidden = active.length === 0;
  const list = $('#active-list');
  const signature = JSON.stringify({
    exportCapturedAt: imported?.exportCapturedAt,
    active: active.map(({ id, name, category, key, count, currentLevel, pendingLevel }) => {
      const artLevel = currentLevel === 0 ? pendingLevel : currentLevel;
      const privateArt = privateLevelAssets.get(`${key}:${artLevel}`);
      const representative = representativeArtForBuild({ id, category }, publicRepresentativeAssets);
      return [name, category, key, count, currentLevel, pendingLevel, privateArt?.animationUrl ?? null, privateArt?.stillUrl ?? null, representative?.animationUrl ?? null, representative?.stillUrl ?? null];
    }),
  });
  if (signature === activeBuildSignature) {
    for (const [index, build] of active.entries()) {
      const detail = activeBuildDetail(build, activeTimerText(build));
      list.children[index]?.querySelector('.inventory-levels')?.replaceChildren(document.createTextNode(detail));
    }
    return;
  }
  activeBuildSignature = signature;
  disposePrivateArtFramesWithin(list);
  list.replaceChildren();
  if (!active.length) return;
  $('#export-time').textContent = `Export ${new Date(imported.exportCapturedAt).toLocaleString()}`;
  for (const build of active) {
    const detail = activeBuildDetail(build, activeTimerText(build));
    const displayLevel = build.currentLevel === 0 ? build.pendingLevel : build.currentLevel;
    const representative = representativeArtForBuild(build, publicRepresentativeAssets);
    list.append(inventoryRow(build.name, detail, build.category, build.key, displayLevel, representative));
  }
}
/** Hide estimates until an export and a valid measured weight are available. */
function clearResults() {
  $('#recommendation-summary').hidden = true;
  $('#builder-plans').hidden = true;
  disposePrivateArtFramesWithin(availableList, planList, $('#builder-results'), $('#schedule-sequence'));
  availableList.replaceChildren(empty('Recommendations appear after a valid export and measured weight.'));
  planList.replaceChildren(empty('No plan yet.'));
  $('#recommendation-state').textContent = imported ? 'Add weight' : 'Waiting';
}
/** Create a plain-text empty-state row. */
function empty(text) {
  const node = document.createElement('p');
  node.className = 'empty-state';
  node.textContent = text;
  return node;
}
/** Format grouped action labels without repeating caveats on every card. */
function actionCard(action, { step = null, cumulativeDelta = action.staticDelta, staticBefore = 0, measured }) {
  const card = document.createElement('article');
  card.className = `action-card category-${action.category}`;
  const top = document.createElement('div');
  top.className = 'action-top';
  const title = document.createElement('h4');
  const actionLabel = action.kind === 'build' ? `Build ${action.name}` : action.kind === 'merge' ? `Merge ${action.name}` : action.name;
  title.className = 'action-title';
  const icon = artworkNode(action.defense, action.toLevel, action.name);
  icon.classList.add('action-art');
  const titleText = document.createElement('span');
  titleText.textContent = `${actionLabel} · Lv ${action.fromLevel} → ${action.toLevel}`;
  title.append(icon, titleText);
  const badge = document.createElement('span');
  badge.className = `action-badge ${step ? 'planned' : 'now'}`;
  badge.textContent = step ? (step === 1 ? 'Available now' : `After step ${step - 1}`) : 'Available now';
  top.append(title, badge);
  const gain = document.createElement('div');
  gain.className = 'action-gain';
  const perCopy = document.createElement('strong');
  perCopy.textContent = signed(action.perCopyDelta);
  const perCopyLabel = document.createElement('small');
  perCopyLabel.textContent = ' per copy';
  perCopy.append(perCopyLabel);
  const total = document.createElement('span');
  total.textContent = `×${action.availableCopies} · ${signed(action.staticDelta)} total static`;
  gain.append(perCopy, total);
  const projection = document.createElement('p');
  projection.className = 'action-projection';
  projection.textContent = `Static ${numberText(staticBefore)} → ${numberText(staticBefore + action.staticDelta)} · ${visibleGainText(action.staticDelta)} visible this step · ${durationText(action.durationSeconds)}`;
  const cumulative = document.createElement('p');
  cumulative.className = 'action-cumulative';
  cumulative.textContent = step && cumulativeDelta !== action.staticDelta
    ? `${visibleGainText(cumulativeDelta)} cumulative through step ${step} · projected ${estimateText(measured, cumulativeDelta)}`
    : `Projected ${estimateText(measured, cumulativeDelta)}`;
  card.append(top, gain, projection, cumulative);
  return card;
}
/** Render a compact simulated step with explicit cumulative change. */
function planStepRow(item, measured) {
  const row = document.createElement('article');
  row.className = 'plan-step';
  const number = document.createElement('span');
  number.className = 'plan-step-number';
  number.textContent = String(item.step);
  const icon = artworkNode(item.defense, item.toLevel, item.name);
  icon.classList.add('plan-art');
  const content = document.createElement('div');
  content.className = 'plan-step-content';
  const title = document.createElement('strong');
  const actionName = item.kind === 'build' ? `Build ${item.name}` : item.kind === 'merge' ? `Merge ${item.name}` : item.name;
  title.textContent = `${actionName} · Lv ${item.fromLevel} → ${item.toLevel}`;
  const prerequisite = document.createElement('span');
  prerequisite.className = 'plan-step-prerequisite';
  prerequisite.textContent = item.step === 1 ? 'Available now' : `After step ${item.step - 1}`;
  const detail = document.createElement('span');
  detail.className = 'plan-step-detail';
  detail.textContent = `×${item.availableCopies} · ${signed(item.perCopyDelta)} per copy · ${signed(item.staticDelta)} this step · ${signed(item.totalAfter)} cumulative static`;
  const projection = document.createElement('span');
  projection.className = 'plan-step-projection';
  projection.textContent = `Projected total ${estimateText(measured, item.totalAfter)}`;
  content.append(title, prerequisite, detail, projection);
  row.append(number, icon, content);
  return row;
}
/** Render one builder-count result without claiming an unproven optimum. */
function builderResultLine(entry, measured, goal) {
  const line = document.createElement('div');
  line.className = 'builder-result';
  const label = document.createElement('strong');
  label.textContent = `${entry.builderCount} ${entry.builderCount === 1 ? 'builder' : 'builders'}`;
  const value = document.createElement('span');
  if (entry.result.status === 'unavailable') value.textContent = 'Unavailable · active builders exceed this count';
  else if (entry.result.status === 'unreachable') value.textContent = 'Unreachable with verified actions';
  else if (entry.result.status === 'bounded-unresolved') value.textContent = 'No reaching plan found within search bound';
  else if (measured >= goal) value.textContent = 'Already at goal';
  else {
    const weight = visibleWeightRange(measured, entry.result.totalStaticDelta);
    const outcome = weight.low >= goal ? 'range reaches goal' : weight.high >= goal ? 'range straddles goal' : 'best found below goal';
    value.textContent = `${durationText(entry.result.elapsedSeconds)} · ~+${numberText(weight.gainLow)}–${numberText(weight.gainHigh)} · ${numberText(weight.low)}–${numberText(weight.high)} projected · ${outcome}`;
  }
  line.append(label, value);
  return line;
}
/** Group adjacent identical scheduled actions for display, retaining their timing endpoints. */
function groupedSchedule(steps) {
  const sorted = [...steps].sort((a, b) => a.startSeconds - b.startSeconds || a.finishSeconds - b.finishSeconds || a.builder - b.builder);
  const groups = [];
  for (const step of sorted) {
    const last = groups.at(-1);
    if (last && last.key === `${step.kind}:${step.defense}:${step.fromLevel}:${step.toLevel}`) {
      last.count += 1;
      last.finish = Math.max(last.finish, step.finishSeconds);
      last.start = Math.min(last.start, step.startSeconds);
    } else groups.push({ key: `${step.kind}:${step.defense}:${step.fromLevel}:${step.toLevel}`, name: step.name, kind: step.kind, fromLevel: step.fromLevel, toLevel: step.toLevel, count: 1, start: step.startSeconds, finish: step.finishSeconds });
  }
  return groups;
}
/** Render best-found steps for the selected builder count. */
function renderScheduleSequence(entry) {
  const list = $('#schedule-sequence');
  disposePrivateArtFramesWithin(list);
  list.replaceChildren();
  if (!entry || entry.result.status !== 'best-found' || !entry.result.steps.length) {
    list.append(empty('No scheduled action sequence is available for this builder count.'));
    return;
  }
  for (const group of groupedSchedule(entry.result.steps)) {
    const row = document.createElement('div');
    row.className = 'schedule-step';
    const name = document.createElement('strong');
    name.textContent = `${group.name} · Lv ${group.fromLevel} → ${group.toLevel} · ×${group.count}`;
    const time = document.createElement('span');
    time.textContent = `${durationText(group.start)} start · ${durationText(group.finish)} finish`;
    row.append(name, time);
    list.append(row);
  }
}
/** Compute bounded schedules only while the fastest-found goal mode is selected. */
function renderBuilderPlans(data, measured, goal) {
  const panel = $('#builder-plans');
  panel.hidden = goal === null || selectedMode !== 'fastest';
  if (panel.hidden) return;
  const goalGap = Math.max(0, goal - measured);
  const requiredStaticDelta = goalGap === 0 ? 0 : Math.ceil(goalGap / 0.095);
  const key = `${goal}:${measured}:${imported.builderCount}:${JSON.stringify(imported.activeBuilds)}:${JSON.stringify(imported.inventory)}:${JSON.stringify(imported.pendingUpgrades)}`;
  if (!scheduleCache || scheduleCache.key !== key) {
    const results = [];
    for (let builderCount = 1; builderCount <= imported.builderCount; builderCount += 1) {
      const result = goalGap === 0 ? { status: 'best-found', elapsedSeconds: 0, totalStaticDelta: 0, steps: [] } : planFastestToGoal({
        ...data, activeBuilds: imported.activeBuilds, exportCapturedAt: imported.exportCapturedAt, builderCount, requiredStaticDelta,
        beamWidth: 32, maxExpansions: 1400, maxDepth: 90,
      });
      results.push({ builderCount, result });
    }
    scheduleCache = { key, results };
  }
  const select = $('#builder-count');
  const previous = Number(select.value);
  select.replaceChildren();
  if (!scheduleCache.results.length) {
    const option = document.createElement('option');
    option.value = '';
    option.textContent = 'No builders found';
    select.append(option);
    $('#builder-results').replaceChildren(empty('No builder is available in the imported village.'));
    renderScheduleSequence(null);
    return;
  }
  for (const entry of scheduleCache.results) {
    const option = document.createElement('option');
    option.value = String(entry.builderCount);
    option.textContent = `${entry.builderCount} ${entry.builderCount === 1 ? 'builder' : 'builders'}`;
    select.append(option);
  }
  select.value = String(scheduleCache.results.some((entry) => entry.builderCount === previous) ? previous : imported.builderCount);
  const results = $('#builder-results');
  results.replaceChildren(...scheduleCache.results.map((entry) => builderResultLine(entry, measured, goal)));
  renderScheduleSequence(scheduleCache.results.find((entry) => entry.builderCount === Number(select.value)));
}
/** Recompute immediate legal actions, five-step lookahead, goal status and schedules. */
function renderRecommendations() {
  const measurement = resolveMeasuredWeight($('#baseline').value, imported?.townHall ?? null, measurementInputMode);
  renderMeasurementResult(measurement, imported?.townHall ?? null);
  if (!imported) { clearResults(); return; }
  if (measurement.status !== 'valid') {
    clearResults();
    $('#recommendation-state').textContent = measurement.status === 'empty' ? 'Add weight' : 'Check weight';
    return;
  }
  try {
    const measured = measurement.visibleWeight;
    const goal = parseWeight($('#goal'), false);
    const data = { townHall: imported.townHall, inventory: imported.inventory, pendingUpgrades: imported.pendingUpgrades, occupancy: imported.occupancy };
    const available = recommendUpgrades(data).actions;
    let plan = planLookahead(data).steps;
    const staticBefore = coveredStaticWeight(data);
    if (goal !== null && selectedMode === 'weight') {
      if (measured >= goal) plan = [];
      else {
        const reachingStep = plan.findIndex((step) => visibleWeightRange(measured, step.totalAfter).high >= goal);
        if (reachingStep >= 0) plan = plan.slice(0, reachingStep + 1);
      }
    }
    disposePrivateArtFramesWithin(planList, availableList);
    planList.replaceChildren();
    if (!plan.length) planList.append(empty(goal !== null && measured >= goal ? 'Current measured weight already meets the goal.' : 'No sourced legal actions are available to plan.'));
    else for (const item of plan) planList.append(planStepRow(item, measured));
    availableList.replaceChildren();
    if (!available.length) availableList.append(empty('No currently legal positive-gain actions exist in the verified defense, trap, and wall catalog.'));
    else for (const action of available) availableList.append(actionCard(action, { measured, staticBefore }));
    $('#goal-strategy').hidden = goal === null;
    $('#recommendation-summary').hidden = false;
    $('#recommendation-state').textContent = `${available.length} grouped actions`;
    const total = plan.reduce((sum, action) => sum + action.staticDelta, 0);
    const summary = $('#recommendation-summary');
    summary.replaceChildren();
    const status = document.createElement('strong');
    const note = document.createElement('span');
    if (goal !== null) {
      const range = visibleWeightRange(measured, total);
      const outcome = measured >= goal ? 'Current measured weight meets the goal.' : range.low >= goal ? 'Estimate range reaches the goal.' : range.high >= goal ? 'Estimate range straddles the goal.' : 'Shown plan stays below goal; more than five steps may be needed.';
      status.textContent = selectedMode === 'fastest' ? 'Fastest-found schedule · optimality not proven' : `Biggest gains · ${outcome}`;
      note.textContent = `Goal ${numberText(goal)} · up to ${plan.length} grouped steps · ${visibleGainText(total)} cumulative estimate.`;
    } else {
      status.textContent = `Up to ${plan.length} grouped steps · ${signed(total)} total static StrengthWeight`;
      note.textContent = `${visibleGainText(total)} provisional visible gain through the shown steps.`;
    }
    summary.append(status, note);
    renderBuilderPlans(data, measured, goal);
    if (goal !== null && selectedMode === 'fastest') {
      const selected = scheduleCache?.results.find((entry) => entry.builderCount === Number($('#builder-count').value));
      const total = selected?.result.status === 'best-found' ? selected.result.totalStaticDelta : 0;
      status.textContent = selected?.result.status === 'best-found' ? 'Fastest-found schedule · optimality not proven' : selected?.result.status === 'unavailable' ? 'Schedule unavailable for this builder count' : 'No best-found schedule within this search bound';
      note.textContent = selected?.result.status === 'best-found'
        ? `Goal ${numberText(goal)} · ${durationText(selected.result.elapsedSeconds)} estimate · ${visibleGainText(total)} cumulative static gain estimate.`
        : `Goal ${numberText(goal)} · ${selected?.result.status === 'unreachable' ? 'No sequence using verified actions reaches it.' : 'No reaching schedule found within the bounded search.'}`;
    }
  } catch (error) {
    $('#recommendation-summary').hidden = true;
    $('#builder-plans').hidden = true;
    $('#recommendation-state').textContent = error.message;
    disposePrivateArtFramesWithin(availableList, planList, $('#builder-results'), $('#schedule-sequence'));
    availableList.replaceChildren(empty(error.message));
    planList.replaceChildren(empty('Enter valid weight values to calculate projections.'));
  }
}
/** Parse the current paste immediately and clear stale state on errors. */
function parseCurrentPaste() {
  $('#recommendation-summary').hidden = true;
  scheduleCache = null;
  const raw = villageInput.value;
  if (!raw.trim()) {
    imported = null;
    importState.textContent = 'Waiting for export';
    importState.className = 'state-chip';
    importMessage.className = 'message';
    importMessage.textContent = 'Parsed here as you paste. Nothing is submitted or saved.';
    renderInventory();
    renderRecommendations();
    return;
  }
  try {
    imported = parseVillageExport(raw);
    importState.textContent = `Town Hall ${imported.townHall} · parsed`;
    importState.className = 'state-chip good';
    importMessage.className = 'message success';
    importMessage.textContent = `${imported.recognized} defensive rows weighted · ${imported.weightedInventory.length} inventory rows · ${imported.activeBuilds.length} active builds · local only.`;
    renderInventory();
    renderRecommendations();
  } catch (error) {
    imported = null;
    importState.textContent = 'Check export';
    importState.className = 'state-chip bad';
    importMessage.className = 'message error';
    importMessage.textContent = error.message;
    renderInventory();
    renderRecommendations();
  }
}

villageInput.addEventListener('input', parseCurrentPaste);
$('#baseline').addEventListener('input', renderRecommendations);
for (const button of document.querySelectorAll('[data-measurement-mode]')) {
  button.addEventListener('click', () => {
    measurementInputMode = button.dataset.measurementMode;
    for (const choice of document.querySelectorAll('[data-measurement-mode]')) {
      choice.classList.toggle('selected', choice === button);
      choice.setAttribute('aria-pressed', String(choice === button));
    }
    renderRecommendations();
  });
}
$('#goal').addEventListener('input', renderRecommendations);
$('#builder-count').addEventListener('change', renderRecommendations);
for (const button of document.querySelectorAll('.strategy-button')) {
  button.addEventListener('click', () => {
    selectedMode = button.dataset.mode;
    for (const candidate of document.querySelectorAll('.strategy-button')) {
      candidate.classList.toggle('selected', candidate === button);
      candidate.setAttribute('aria-pressed', String(candidate === button));
    }
    renderRecommendations();
  });
}
setInterval(() => { if (imported) renderActiveBuilds(); }, 1000);
