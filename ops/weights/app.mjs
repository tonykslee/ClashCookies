import { parseVillageExport } from './import.mjs';
import { coveredStaticWeight, planLookahead, recommendUpgrades, visibleWeightRange } from './recommend.mjs';
import { defenses } from './weight-data.mjs';

/** Look up one element in the static page. */
const $ = (selector) => document.querySelector(selector);
const villageInput = $('#village-json');
const importMessage = $('#import-message');
const importState = $('#import-state');
const inventoryList = $('#inventory-list');
const availableList = $('#available-list');
const planList = $('#plan-list');
let imported = null;
let selectedMode = 'weight';

/** Format a whole number for compact dashboard labels. */
function numberText(value) { return new Intl.NumberFormat('en-US').format(value); }
/** Format a signed model delta. */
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
/** Present the provisional visible-weight range around the measured anchor. */
function estimateText(measured, delta) {
  const { low, high } = visibleWeightRange(measured, delta);
  return `${numberText(measured)} → ${numberText(low)}–${numberText(high)}`;
}
/** Show nominal visible sensitivity as a change range before display rounding. */
function visibleGainText(staticDelta) {
  const lower = Math.round(staticDelta * 0.07);
  const upper = Math.round(staticDelta * 0.12);
  return `~${numberText(lower)}–${numberText(upper)}`;
}
/** Hide projections until both current inputs are valid. */
function clearResults() {
  $('#recommendation-summary').hidden = true;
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
/** Render sourced, unmodeled, and active defense records from the local import. */
function renderInventory() {
  inventoryList.replaceChildren();
  if (!imported) {
    inventoryList.append(empty('Paste a valid village export to see defenses.'));
    $('#town-hall-label').textContent = '—';
    $('#coverage-note').textContent = '';
    $('#active-builds').hidden = true;
    return;
  }
  $('#town-hall-label').textContent = `Town Hall ${imported.townHall}`;
  let shown = 0;
  for (const [key, spec] of Object.entries(defenses)) {
    const levels = imported.inventory[key] ?? {};
    const entries = Object.entries(levels).filter(([, count]) => count > 0).map(([level, count]) => `Lv ${level} × ${count}`);
    if (!entries.length) continue;
    shown += 1;
    inventoryList.append(inventoryRow(spec.name, entries.join(' · ')));
  }
  for (const [key, count] of [['Archer Tower 21 merge input', imported.inventory.archerTower21], ['Scattershot 7 merge input', imported.inventory.scattershot7]]) {
    if (count > 0) { shown += 1; inventoryList.append(inventoryRow(key, `${count} available pair${count === 1 ? '' : 's'}`)); }
  }
  for (const item of imported.unmodeledDefenses ?? []) {
    shown += 1;
    inventoryList.append(inventoryRow(item.name, `Lv ${item.level} × ${item.count} · unmodeled`));
  }
  if (!shown) inventoryList.append(empty('No defense rows in this export have catalog coverage.'));
  $('#coverage-note').textContent = `${imported.coverageWarning} Unrelated buildings are ignored.`;

  const pending = imported.pendingDetails ?? [];
  const activePanel = $('#active-builds');
  activePanel.hidden = pending.length === 0;
  if (pending.length) {
    $('#export-time').textContent = `Export captured ${new Date(imported.exportCapturedAt).toLocaleString()}`;
    const list = $('#active-list');
    list.replaceChildren();
    for (const build of pending) {
      const target = build.constructing ? 'constructing Lv 1' : `Lv ${build.currentLevel} → ${build.pendingLevel}`;
      list.append(inventoryRow(build.name, `${target} · ×${build.count} · active in export`));
    }
  }
}
/** Build a neutral, game-art-free defense row. */
function inventoryRow(name, details) {
  const row = document.createElement('div');
  row.className = 'inventory-row';
  const icon = document.createElement('span');
  icon.className = 'defense-mark';
  icon.setAttribute('aria-hidden', 'true');
  icon.textContent = name.split(/\s+/).map((part) => part[0]).join('').slice(0, 2);
  const label = document.createElement('span');
  label.className = 'inventory-name';
  label.textContent = name;
  const value = document.createElement('span');
  value.className = 'inventory-levels';
  value.textContent = details;
  row.append(icon, label, value);
  return row;
}
/** Render one grouped immediate action or one dependent lookahead step. */
function actionCard(action, { step = null, cumulativeDelta = action.staticDelta, staticBefore, measured } = {}) {
  const card = document.createElement('article');
  card.className = 'action-card';
  const top = document.createElement('div');
  top.className = 'action-top';
  const title = document.createElement('h4');
  title.textContent = `${action.name}${action.kind === 'merge' ? ' merge' : ''} · Lv ${action.fromLevel} → ${action.toLevel}`;
  const badge = document.createElement('span');
  badge.className = `action-badge ${step ? 'planned' : 'now'}`;
  badge.textContent = step ? `After step ${step - 1}` : 'Available now';
  if (step === 1) badge.textContent = 'Available now';
  top.append(title, badge);
  const count = document.createElement('p');
  count.className = 'action-count';
  count.textContent = `×${action.availableCopies} available · ${signed(action.perCopyDelta)} per copy · ${signed(action.staticDelta)} total static`;
  const staticRange = document.createElement('p');
  staticRange.className = 'action-static';
  staticRange.textContent = `Covered static: ${numberText(staticBefore)} → ${numberText(staticBefore + cumulativeDelta)} (${signed(cumulativeDelta)})`;
  const estimate = document.createElement('p');
  estimate.className = 'action-estimate';
  estimate.textContent = `Estimated visible gain: ${visibleGainText(cumulativeDelta)} · projected weight: ${estimateText(measured, cumulativeDelta)}`;
  const dependency = document.createElement('p');
  dependency.className = 'action-dependency';
  dependency.textContent = step && step > 1 ? `After the previous planned group completes. Static plan total: ${signed(cumulativeDelta)}.` : 'One grouped action for currently idle identical copies.';
  card.append(top, count, staticRange, estimate, dependency);
  return card;
}
/** Recompute legal action groups and five-step greedy lookahead locally. */
function renderRecommendations() {
  if (!imported) { clearResults(); return; }
  try {
    const measured = parseWeight($('#baseline'), true);
    const goal = parseWeight($('#goal'), false);
    const data = { townHall: imported.townHall, inventory: imported.inventory, pendingUpgrades: imported.pendingUpgrades, occupancy: imported.occupancy };
    const available = recommendUpgrades(data).actions;
    let plan = planLookahead(data).steps;
    if (goal !== null && selectedMode === 'weight') {
      if (measured >= goal) plan = [];
      else {
        const reachingStep = plan.findIndex((step) => visibleWeightRange(measured, step.totalAfter).high >= goal);
        if (reachingStep >= 0) plan = plan.slice(0, reachingStep + 1);
      }
    }
    const staticBefore = coveredStaticWeight(data);
    availableList.replaceChildren();
    if (!available.length) availableList.append(empty('No currently legal positive-gain actions exist in the verified catalog.'));
    else for (const action of available) availableList.append(actionCard(action, { measured, staticBefore }));
    planList.replaceChildren();
    if (!plan.length) planList.append(empty(goal !== null && measured >= goal ? 'Current measured weight already meets the goal.' : 'No sourced legal actions are available to plan.'));
    else for (const item of plan) planList.append(actionCard(item, { step: item.step, cumulativeDelta: item.totalAfter, staticBefore, measured }));
    const goalWrap = $('#goal-strategy');
    goalWrap.hidden = goal === null;
    $('#fastest-note').hidden = goal === null || selectedMode !== 'fastest';
    $('#recommendation-summary').hidden = false;
    $('#recommendation-state').textContent = available.length ? `${available.length} grouped actions` : 'No legal actions';
    const total = plan.reduce((sum, action) => sum + action.staticDelta, 0);
    const summary = $('#recommendation-summary');
    summary.replaceChildren();
    if (goal !== null) {
      const status = document.createElement('strong');
      const { low, high } = visibleWeightRange(measured, total);
      const outcome = measured >= goal ? 'Current measured weight meets the goal.' : low >= goal ? 'Provisional range reaches the goal.' : high >= goal ? 'Provisional range straddles the goal.' : 'Shown five-step plan stays below the goal; other levels remain unmodeled.';
      status.textContent = selectedMode === 'fastest' ? 'Greedy reference plan' : `Biggest gains · ${outcome}`;
      const note = document.createElement('span');
      note.textContent = `Goal ${numberText(goal)} · planned visible range after up to ${plan.length} steps: ${estimateText(measured, total)}.`;
      summary.append(status, note);
    } else {
      const status = document.createElement('strong');
      status.textContent = `Up to ${plan.length} ranked grouped steps · ${signed(total)} total static StrengthWeight`;
      const note = document.createElement('span');
      note.textContent = `Projected visible range after the shown plan: ${estimateText(measured, total)}.`;
      summary.append(status, note);
    }
  } catch (error) {
    $('#recommendation-summary').hidden = true;
    $('#recommendation-state').textContent = error.message;
    availableList.replaceChildren(empty(error.message));
    planList.replaceChildren(empty('Enter valid weight values to calculate projections.'));
  }
}
/** Parse the current text immediately and discard stale import state on errors. */
function parseCurrentPaste() {
  $('#recommendation-summary').hidden = true;
  const raw = villageInput.value;
  if (!raw.trim()) {
    imported = null;
    importState.textContent = 'Waiting for export';
    importState.className = 'state-chip';
    importMessage.className = 'message';
    importMessage.textContent = 'Parsed here as you paste. Nothing is submitted or saved.';
    renderInventory();
    clearResults();
    return;
  }
  try {
    const parsed = parseVillageExport(raw);
    imported = parsed;
    importState.textContent = `Town Hall ${parsed.townHall} · parsed`;
    importState.className = 'state-chip good';
    importMessage.className = 'message success';
    importMessage.textContent = `${parsed.recognized} sourced defense rows · ${parsed.pendingDetails.length} active builds · ${parsed.unmodeledRecords} unknown ${parsed.unmodeledRecords === 1 ? 'building' : 'buildings'} ignored · local only.`;
    renderInventory();
    renderRecommendations();
  } catch (error) {
    imported = null;
    importState.textContent = 'Check export';
    importState.className = 'state-chip bad';
    importMessage.className = 'message error';
    importMessage.textContent = error.message;
    renderInventory();
    clearResults();
  }
}

villageInput.addEventListener('input', parseCurrentPaste);
$('#baseline').addEventListener('input', renderRecommendations);
$('#goal').addEventListener('input', renderRecommendations);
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
