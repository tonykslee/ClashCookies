import { simulateScenario, provisionalRange, defenses, source } from './model.mjs';
import { contributionDefenseRows, contributionResearchProfile, parseVillageExport } from './research-import.mjs';

const form = document.querySelector('#scenario-form');
const list = document.querySelector('#actions');
const results = document.querySelector('#results');
const message = document.querySelector('#message');
const townHallSelect = document.querySelector('#town-hall');
const inventoryGrid = document.querySelector('#inventory-grid');
const inventoryNote = document.querySelector('#inventory-note');
let nextActionId = 0;
let importedPendingUpgrades = {};
let importedOccupancy = {};
let importedSummary = '';
let importedStateActive = false;
let pendingContributionImport = null;
let privateDeletionReceipt = null;
let deletionReceiptExported = false;
let receiptConfirmed = false;
let pendingContributionRequest = null;
let activeResearchOperation = null;
let researchOperationGeneration = 0;

const localImportEnabled = (['localhost', '127.0.0.1', '[::1]'].includes(location.hostname) && new URLSearchParams(location.search).get('local-import-preview') === '1') || location.hostname === 'weights.duskhq.xyz';
const contributionPreviewEnabled = localImportEnabled && (location.hostname === 'weights.duskhq.xyz' || new URLSearchParams(location.search).get('weight-research-preview') === '1');
const importPanel = document.querySelector('#local-import-preview');
if (localImportEnabled) importPanel.hidden = false;
const contributionReviewPanel = document.querySelector('#contribution-review');
if (contributionPreviewEnabled) contributionReviewPanel.hidden = false;
function resetRewardLink() {
  const section = document.querySelector('#reward-link');
  if (!section) return;
  section.hidden = true;
  document.querySelector('#reward-receipt-id').value = '';
  document.querySelector('#reward-evidence-id').value = '';
  document.querySelector('#reward-command').value = '';
  document.querySelector('#copy-reward-command').disabled = true;
  document.querySelector('#reward-link-status').className = 'message';
  document.querySelector('#reward-link-status').textContent = 'Upload a prepared screenshot for staff review before requesting a reward link.';
  document.querySelector('#evidence-status').className = 'message';
  document.querySelector('#evidence-status').textContent = '';
}
const researchStateControlSelectors = [
  '#village-file', '#village-json', '#apply-import', '#clear-import',
  '#research-measurement-mode', '#research-measurement-value', '#research-capture-at',
  '#research-capture-method', '#research-consent', '#submit-contribution',
  '#research-evidence-file', '#submit-evidence', '#delete-contribution',
];
function beginResearchOperation(receipt = null) {
  if (activeResearchOperation) return null;
  const operation = {
    generation: ++researchOperationGeneration,
    receipt,
    importText: document.querySelector('#village-json')?.value ?? '',
  };
  activeResearchOperation = operation;
  researchStateControlSelectors.forEach((selector) => { document.querySelector(selector).disabled = true; });
  return operation;
}
function researchOperationIsCurrent(operation) {
  return activeResearchOperation?.generation === operation.generation && (!operation.receipt || privateDeletionReceipt === operation.receipt);
}
function refreshEvidenceButton() {
  const button = document.querySelector('#submit-evidence');
  const file = document.querySelector('#research-evidence-file').files?.[0];
  button.disabled = Boolean(activeResearchOperation) || !privateDeletionReceipt || !file || file.size < 1 || file.size > 5 * 1024 * 1024 || !['image/png', 'image/jpeg', 'image/webp'].includes(file.type);
}
function finishResearchOperation(operation) {
  if (activeResearchOperation?.generation !== operation.generation) return false;
  activeResearchOperation = null;
  researchStateControlSelectors.forEach((selector) => { document.querySelector(selector).disabled = false; });
  refreshEvidenceButton();
  document.querySelector('#delete-contribution').disabled = !privateDeletionReceipt;
  return true;
}
function downloadDeletionReceipt(receipt) {
  if (!receipt) return false;
  const blob = new Blob([JSON.stringify(receipt, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = 'weight-lab-private-deletion-receipt.json';
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 0);
  if (receipt === privateDeletionReceipt) deletionReceiptExported = true;
  return true;
}

/** Read the selected verified Town Hall. */
function selectedTownHall() { return Number(townHallSelect.value); }
/** Hide stale estimates after any scenario input changes. */
function clearStaleResults() {
  results.hidden = true;
  message.textContent = '';
  message.className = 'message';
}
/** Create a labeled count field for the declared defense inventory. */
function countField(label, name, max, pendingCount = 0) {
  const wrap = document.createElement('label');
  wrap.className = 'count-field';
  const text = document.createElement('span');
  text.textContent = label;
  const input = document.createElement('input');
  input.name = name;
  input.type = 'number';
  input.min = '0';
  input.max = String(max);
  input.step = '1';
  input.value = '0';
  input.inputMode = 'numeric';
  input.setAttribute('aria-label', label);
  input.dataset.pendingCount = String(pendingCount);
  const pending = document.createElement('small');
  pending.className = 'pending-hint';
  pending.hidden = pendingCount === 0;
  pending.textContent = pendingCount ? `${pendingCount} currently upgrading. Counted at this level; only other idle copies can be used.` : '';
  wrap.append(text, input, pending);
  return wrap;
}
/** Render only the sourced levels and relevant merge candidates for the Town Hall. */
function renderInventory() {
  const th = selectedTownHall();
  const sourceList = document.querySelector('#catalog-sources-list');
  sourceList.replaceChildren();
  inventoryGrid.replaceChildren();
  for (const [key, spec] of Object.entries(defenses)) {
    const cap = spec.villageLimitByTownHall[th];
    if (!cap) continue;
    const sourceRow = document.createElement('li');
    const itemLink = document.createElement('a');
    itemLink.href = spec.evidence.levelUrl.replace('th=19', `th=${th}`);
    itemLink.textContent = `${spec.name} level availability`;
    const countLink = document.createElement('a');
    countLink.href = spec.evidence.countUrls[th];
    countLink.textContent = `TH${th} copy count`;
    sourceRow.append(itemLink, document.createTextNode(' · '), countLink, document.createTextNode(` · ClashKing static ${source.providerBlob.slice(0, 12)} captured ${source.capturedOn} · checked ${spec.evidence.verifiedOn}`));
    sourceList.append(sourceRow);
    for (const level of Object.keys(spec.staticWeight).map(Number).filter((n) => spec.requiredTownHall[n] <= th)) {
      inventoryGrid.append(countField(`${spec.name} · level ${level}`, `inv-${key}-${level}`, Math.max(0, cap - (importedOccupancy[key] ?? 0)), importedPendingUpgrades[key]?.[level] ?? 0));
    }
  }
  if (th === 19) {
    inventoryGrid.append(countField('Archer Tower · level 21 (merge candidates only)', 'archerTower21', 2));
    inventoryGrid.append(countField('Scattershot · level 7 (merge candidates only)', 'scattershot7', 2));
    inventoryNote.textContent = 'Only the shown tracked levels are supported; earlier starting levels are unavailable. Firecracker merges consume one of each declared candidate. These counts do not validate your full village.';
  } else inventoryNote.textContent = 'Only the shown tracked levels are supported; earlier starting levels are unavailable. Counts are user-declared and are not a full village check.';
  renderActions();
}
/** List feasible action choices supported by the selected Town Hall's source rows. */
function actionOptions(th) {
  const options = [];
  if (th === 19) options.push(['build|spikyTower|1', 'Build · Spiky Tower 1']);
  if (th === 19) options.push(['merge|firecrackerTower', 'Merge · Firecracker Tower']);
  for (const [key, spec] of Object.entries(defenses)) {
    for (const level of Object.keys(spec.staticWeight).map(Number)) {
      if (spec.requiredTownHall[level] <= th && spec.requiredTownHall[level + 1] <= th && spec.staticWeight[level + 1] !== undefined) {
        options.push([`upgrade|${key}|${level}`, `Upgrade · ${spec.name} ${level} → ${level + 1}`]);
      }
    }
  }
  options.push(['none', 'No change · baseline only']);
  return options;
}
/** Add an accessible, removable action row with an evidence-derived copy maximum. */
function addAction(initialValue) {
  const id = nextActionId++;
  const row = document.createElement('div');
  row.className = 'action-row';
  row.dataset.actionId = String(id);
  const wrap = document.createElement('label');
  wrap.className = 'action-control';
  const caption = document.createElement('span');
  caption.textContent = 'Scenario action';
  const select = document.createElement('select');
  select.setAttribute('aria-label', `Scenario action ${id + 1}`);
  const options = actionOptions(selectedTownHall());
  options.forEach(([value, label]) => {
    const option = document.createElement('option');
    option.value = value;
    option.textContent = label;
    select.append(option);
  });
  if (initialValue && options.some(([value]) => value === initialValue)) select.value = initialValue;
  wrap.append(caption, select);
  const countWrap = document.createElement('label');
  countWrap.className = 'action-control count-control';
  const countLabel = document.createElement('span');
  countLabel.textContent = 'Copies';
  const count = document.createElement('input');
  count.type = 'number';
  count.min = '1';
  count.max = '5';
  count.step = '1';
  count.value = '1';
  count.inputMode = 'numeric';
  count.setAttribute('aria-label', `Copies for action ${id + 1}`);
  countWrap.append(countLabel, count);
  const remove = document.createElement('button');
  remove.type = 'button';
  remove.className = 'remove-action';
  remove.textContent = 'Remove';
  remove.setAttribute('aria-label', `Remove action ${id + 1}`);
  remove.addEventListener('click', () => { row.remove(); clearStaleResults(); });
  row.append(wrap, countWrap, remove);
  /** Keep the count control in sync with the selected action's copy cap. */
  const syncCount = () => {
    const [kind, defense] = select.value.split('|');
    countWrap.hidden = kind === 'none';
    count.max = String(kind === 'merge' ? 2 : defenses[defense]?.villageLimitByTownHall[selectedTownHall()] ?? 2);
  };
  syncCount();
  select.addEventListener('change', () => { syncCount(); clearStaleResults(); });
  count.addEventListener('input', () => clearStaleResults());
  list.append(row);
  return row;
}
/** Rebuild the action rows after a Town Hall change. */
function renderActions() {
  list.replaceChildren();
  nextActionId = 0;
  const options = actionOptions(selectedTownHall());
  if (options.length) addAction(options[0][0]);
}
/** Parse an exact integer from a form field, rejecting empty and unsafe values. */
function parseCount(raw, label, { min = 0, max = 5 } = {}) {
  if (raw === null || String(raw).trim() === '') throw new Error(`${label} is required.`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error(`${label} must be a whole number from ${min} to ${max.toLocaleString()}.`);
  return value;
}
/** Read the form into a validated baseline, goal, inventory, and ordered actions. */
function readScenario() {
  const data = new FormData(form);
  const th = selectedTownHall();
  const baseline = parseCount(data.get('baseline'), 'Measured defensive war weight', { min: 1, max: 10_000_000 });
  const goalRaw = data.get('goal');
  const goal = goalRaw === '' ? null : parseCount(goalRaw, 'Optional goal', { min: 1, max: 10_000_000 });
  const inventory = {};
  for (const [key, spec] of Object.entries(defenses)) {
    const cap = spec.villageLimitByTownHall[th];
    if (!cap) continue;
    const levels = {};
    for (const level of Object.keys(spec.staticWeight).map(Number).filter((n) => spec.requiredTownHall[n] <= th)) levels[level] = parseCount(data.get(`inv-${key}-${level}`), `${spec.name} level ${level} count`, { max: cap });
    inventory[key] = levels;
  }
  if (th === 19) {
    inventory.archerTower21 = parseCount(data.get('archerTower21'), 'Archer Tower level 21 merge candidates', { max: 2 });
    inventory.scattershot7 = parseCount(data.get('scattershot7'), 'Scattershot level 7 merge candidates', { max: 2 });
  }
  const ready = Object.fromEntries(Object.entries(inventory).map(([key, levels]) => [key,
    Object.fromEntries(Object.entries(levels).map(([level, count]) => [
      level,
      Math.max(0, count - (importedPendingUpgrades[key]?.[level] ?? 0)),
    ])),
  ]));
  ready.archerTower21 = inventory.archerTower21 ?? 0;
  ready.scattershot7 = inventory.scattershot7 ?? 0;
  const actions = [...list.querySelectorAll('.action-row')].map((row, index) => {
    const [kind, defense, levelText] = row.querySelector('select').value.split('|');
    if (kind === 'none') return { kind: 'noChange' };
    const spec = defenses[defense];
    const max = kind === 'merge' ? 2 : spec?.villageLimitByTownHall[th] ?? 2;
    const count = parseCount(row.querySelector('input').value, `Action ${index + 1} copies`, { min: 1, max });
    if (kind === 'merge') {
      if (ready.archerTower21 < count || ready.scattershot7 < count) throw new Error(`Action ${index + 1} needs ${count} complete ready merge pair${count === 1 ? '' : 's'}; pending merge inputs are unavailable.`);
      ready.archerTower21 -= count;
      ready.scattershot7 -= count;
      ready.firecrackerTower[1] += count;
      return { kind: 'mergeFirecracker', count };
    }
    if (kind === 'build') {
      ready[defense][1] += count;
      return { kind: 'build', defense, level: 1, count };
    }
    const fromLevel = Number(levelText);
    const available = ready[defense]?.[fromLevel] ?? 0;
    if (available < count) {
      const pending = importedPendingUpgrades[defense]?.[fromLevel] ?? 0;
      throw new Error(`Only ${available} ${spec.name} level ${fromLevel} copies are idle for this scenario; ${pending} are still upgrading${pending ? ` toward level ${fromLevel + 1}` : ''}.`);
    }
    ready[defense][fromLevel] -= count;
    ready[defense][fromLevel + 1] = (ready[defense][fromLevel + 1] ?? 0) + count;
    return { kind: 'upgrade', defense, fromLevel, toLevel: fromLevel + 1, count };
  });
  return { baseline, goal, scenario: { townHall: th, inventory, occupancy: importedOccupancy, actions } };
}
/** Display a validation error and keep the prior estimate hidden. */
function showError(error) {
  results.hidden = true;
  message.className = 'message error';
  message.textContent = error.message;
}

form.addEventListener('input', (event) => {
  if (event.target.id !== 'town-hall') clearStaleResults();
  if (localImportEnabled && importedStateActive) {
    const status = document.querySelector('#import-message');
    status.className = 'message success';
    status.textContent = `${importedSummary} Imported unmodeled occupancy and pending counts remain enforced while you edit fields.`;
  } else if (localImportEnabled) { document.querySelector('#import-message').textContent = ''; document.querySelector('#import-message').className = 'message'; }
});
form.addEventListener('change', (event) => {
  if (event.target.id !== 'town-hall') clearStaleResults();
  if (localImportEnabled && importedStateActive) {
    const status = document.querySelector('#import-message');
    status.className = 'message success';
    status.textContent = `${importedSummary} Imported unmodeled occupancy and pending counts remain enforced while you edit fields.`;
  } else if (localImportEnabled) { document.querySelector('#import-message').textContent = ''; document.querySelector('#import-message').className = 'message'; }
});
townHallSelect.addEventListener('change', () => {
  importedPendingUpgrades = {};
  importedOccupancy = {};
  importedSummary = '';
  importedStateActive = false;
  if (localImportEnabled) { const status = document.querySelector('#import-message'); status.textContent = ''; status.className = 'message'; }
  clearStaleResults();
  renderInventory();
});
form.addEventListener('submit', (event) => {
  event.preventDefault();
  message.textContent = '';
  message.className = 'message';
  try {
    const input = readScenario();
    const result = simulateScenario(input.scenario);
    const range = provisionalRange(input.baseline, result.staticDelta);
    document.querySelector('#static-delta').textContent = `${result.staticDelta >= 0 ? '+' : '−'}${Math.abs(result.staticDelta).toLocaleString()}`;
    document.querySelector('#estimate-range').textContent = `${range.low.toLocaleString()}–${range.high.toLocaleString()}`;
    const gap = document.querySelector('#goal-gap');
    if (input.goal === null) gap.hidden = true;
    else {
      gap.hidden = false;
      const nearest = range.high < input.goal ? input.goal - range.high : range.low > input.goal ? range.low - input.goal : 0;
      gap.textContent = nearest === 0 ? `Your goal (${input.goal.toLocaleString()}) falls inside this illustrative range.` : `${nearest.toLocaleString()} ${range.high < input.goal ? 'below' : 'above'} your goal (${input.goal.toLocaleString()}) at the nearest range edge.`;
    }
    const breakdown = document.querySelector('#breakdown-list');
    breakdown.replaceChildren(...result.breakdown.map((line) => {
      const item = document.createElement('li');
      const name = document.createElement('span');
      const delta = document.createElement('strong');
      name.textContent = line.label;
      delta.textContent = `${line.delta >= 0 ? '+' : '−'}${Math.abs(line.delta).toLocaleString()} static`;
      item.append(name, delta);
      return item;
    }));
    results.hidden = false;
    results.scrollIntoView({ behavior: 'smooth', block: 'start' });
  } catch (error) { showError(error); }
});
document.querySelector('#add-action').addEventListener('click', () => {
  const row = addAction();
  row.querySelector('select').focus();
  clearStaleResults();
});
if (localImportEnabled) {
  const jsonInput = document.querySelector('#village-json');
  const fileInput = document.querySelector('#village-file');
  const importMessage = document.querySelector('#import-message');
  const setImportStatus = (kind, text) => {
    importMessage.className = `message ${kind}`;
    importMessage.textContent = text;
  };
  /** Apply parsed import data only after a local preview or durable receipt allows it. */
  const applyImportedToScenario = (imported) => {
    importedPendingUpgrades = imported.pendingUpgrades;
    importedOccupancy = imported.occupancy;
    importedSummary = `${imported.summary} ${imported.coverageWarning}`;
    importedStateActive = true;
    townHallSelect.value = String(imported.townHall);
    renderInventory();
    for (const [key, levels] of Object.entries(imported.inventory)) {
      for (const [level, count] of Object.entries(levels)) {
        const field = form.elements.namedItem(`inv-${key}-${level}`);
        if (field) field.value = String(count);
      }
    }
    for (const key of ['archerTower21', 'scattershot7']) {
      const field = form.elements.namedItem(key);
      if (field) field.value = String(imported.inventory[key]);
    }
  };
  /** Construct exactly the versioned, allowlisted request shown to the visitor. */
  const contributionPayload = () => {
    if (!pendingContributionImport) throw new Error('Read a valid village export first.');
    const valueText = document.querySelector('#research-measurement-value').value;
    const mode = document.querySelector('#research-measurement-mode').value;
    const maximum = mode === 'warStorage' ? 2_000_000 : 10_000_000;
    const measuredValue = valueText === '' ? NaN : Number(valueText);
    if (!Number.isSafeInteger(measuredValue) || measuredValue < 1 || measuredValue > maximum) {
      throw new Error(`Enter a whole ${mode === 'warStorage' ? 'war storage' : 'visible weight'} value from 1 to ${maximum.toLocaleString()}.`);
    }
    const captureText = document.querySelector('#research-capture-at').value;
    const captured = captureText ? new Date(captureText) : new Date(NaN);
    if (!Number.isFinite(captured.getTime())) throw new Error('Enter the date and time you measured in game.');
    const defensesForResearch = contributionDefenseRows(pendingContributionImport);
    const researchProfile = contributionResearchProfile(pendingContributionImport);
    if (defensesForResearch.length < 1 || defensesForResearch.length > 200) throw new Error('The imported defense summary is outside the supported research range. Manual entry remains available.');
    const measurement = {
      mode,
      captureAt: captured.toISOString(),
      method: document.querySelector('#research-capture-method').value,
      [mode === 'warStorage' ? 'storageValue' : 'visibleWeight']: measuredValue,
    };
    return {
      schemaVersion: 3,
      consent: document.querySelector('#research-consent').checked,
      consentVersion: 'weight-research-v3',
      townHall: pendingContributionImport.townHall,
      exportCapturedAt: pendingContributionImport.exportCapturedAt,
      source: { schema: 'coc-native-v1', parser: 'weight-lab-native-import-v2', catalog: '71ed75d6d186171c79a9d9061dbd32fdc4635bea' },
      defenses: defensesForResearch,
      researchProfile,
      measurement,
    };
  };
  /** Refresh the sanitized data preview and consent button state. */
  const refreshContributionPreview = () => {
    if (!contributionPreviewEnabled) return;
    const preview = document.querySelector('#contribution-payload-preview');
    const button = document.querySelector('#submit-contribution');
    if (receiptConfirmed || activeResearchOperation || (privateDeletionReceipt && !deletionReceiptExported)) { button.disabled = true; return; }
    if (!pendingContributionImport) {
      preview.textContent = 'Read a valid village export to prepare an allowlisted summary.';
      button.disabled = true;
      return;
    }
    try {
      const value = contributionPayload();
      preview.textContent = JSON.stringify(value, null, 2);
      button.disabled = !value.consent || receiptConfirmed || Boolean(activeResearchOperation) || Boolean(privateDeletionReceipt && !deletionReceiptExported);
    } catch (error) {
      preview.textContent = error.message;
      button.disabled = true;
    }
  };
  jsonInput.addEventListener('input', () => { clearStaleResults(); importMessage.textContent = ''; importMessage.className = 'message'; });
  const applyVillage = (text) => {
    if (activeResearchOperation) return;
    clearStaleResults();
    if (!text.trim()) { setImportStatus('error', 'Paste or choose a village export first. Manual entry remains available.'); return; }
    try {
      const imported = parseVillageExport(text);
      if (contributionPreviewEnabled) {
        pendingContributionImport = imported;
        receiptConfirmed = false;
        document.querySelector('#research-consent').checked = false;
        document.querySelector('#download-delete-receipt').hidden = !privateDeletionReceipt;
        document.querySelector('#delete-contribution').hidden = !privateDeletionReceipt;
        document.querySelector('#research-evidence').hidden = true;
        resetRewardLink();
        document.querySelector('#research-evidence-file').value = '';
        document.querySelector('#submit-evidence').disabled = true;
        refreshContributionPreview();
        setImportStatus('success', `${imported.summary} Review the exact sanitized fields below. Imported values stay unapplied until the service returns a durable receipt.`);
        document.querySelector('#contribution-status').textContent = privateDeletionReceipt
          ? 'A previous contribution is still saved. Download its private deletion receipt or delete it before submitting a replacement.'
          : 'Enter a fresh measured weight, date, and valid capture context before consent.';
        return;
      }
      importedPendingUpgrades = imported.pendingUpgrades;
      importedOccupancy = imported.occupancy;
      importedSummary = `${imported.summary} ${imported.coverageWarning}`;
      applyImportedToScenario(imported);
      setImportStatus('success', `${importedSummary} Baseline unchanged. Review the counts, then calculate.`);
    } catch (error) {
      setImportStatus('error', `${error.message} Manual entry remains available; no import fields were changed.`);
    }
  };
  document.querySelector('#apply-import').addEventListener('click', () => applyVillage(jsonInput.value));
  fileInput.addEventListener('change', async () => {
    if (activeResearchOperation) return;
    const file = fileInput.files?.[0];
    if (!file) return;
    if (contributionPreviewEnabled) {
      pendingContributionImport = null;
      receiptConfirmed = false;
      document.querySelector('#download-delete-receipt').hidden = !privateDeletionReceipt;
      document.querySelector('#delete-contribution').hidden = !privateDeletionReceipt;
      resetRewardLink();
      refreshContributionPreview();
    }
    if (file.size > 1_000_000) { clearStaleResults(); setImportStatus('error', 'Export is over the 1 MB limit. Manual entry remains available.'); fileInput.value = ''; return; }
    try { jsonInput.value = await file.text(); applyVillage(jsonInput.value); }
    catch { clearStaleResults(); setImportStatus('error', 'Could not read that file. Manual entry remains available.'); }
    fileInput.value = '';
  });
  document.querySelector('#clear-import').addEventListener('click', () => {
    if (activeResearchOperation) return;
    jsonInput.value = '';
    fileInput.value = '';
    pendingContributionImport = null;
    receiptConfirmed = false;
    document.querySelector('#research-consent').checked = false;
    document.querySelector('#download-delete-receipt').hidden = !privateDeletionReceipt;
    document.querySelector('#delete-contribution').hidden = !privateDeletionReceipt;
    document.querySelector('#research-evidence').hidden = true;
    resetRewardLink();
    document.querySelector('#research-evidence-file').value = '';
    document.querySelector('#submit-evidence').disabled = true;
    document.querySelector('#contribution-status').textContent = privateDeletionReceipt
      ? 'The saved contribution remains active. Download its private deletion receipt or delete it before submitting a replacement.'
      : '';
    document.querySelector('#contribution-status').className = 'message';
    refreshContributionPreview();
    setImportStatus('', 'Import text cleared. Existing manual values were left as entered.');
  });
  if (contributionPreviewEnabled) {
    const reviewPanel = document.querySelector('#contribution-review');
    for (const id of ['research-measurement-mode', 'research-measurement-value', 'research-capture-at', 'research-capture-method', 'research-consent']) {
      const field = document.querySelector(`#${id}`);
      /** Clear a stale error before refreshing the exact request preview. */
      const refreshAfterEdit = () => {
        const status = document.querySelector('#contribution-status');
        status.textContent = '';
        status.className = 'message';
        refreshContributionPreview();
      };
      field.addEventListener('input', refreshAfterEdit);
      field.addEventListener('change', refreshAfterEdit);
    }
    document.querySelector('#submit-contribution').addEventListener('click', async (event) => {
      const button = event.currentTarget;
      if (activeResearchOperation) return;
      button.disabled = true;
      const status = document.querySelector('#contribution-status');
      status.className = 'message';
      let operation = null;
      try {
        const payload = contributionPayload();
        if (!payload.consent) throw new Error('Research consent is required. No imported values were applied.');
        if (privateDeletionReceipt && !deletionReceiptExported) {
          throw new Error('A previous contribution is still saved. Download its private deletion receipt or delete it before submitting a replacement.');
        }
        const previousReceipt = privateDeletionReceipt;
        const importSnapshot = pendingContributionImport;
        operation = beginResearchOperation(previousReceipt);
        if (!operation) return;
        status.textContent = 'Sending only the reviewed sanitized summary to this site…';
        const requestBody = JSON.stringify(payload);
        if (!pendingContributionRequest || pendingContributionRequest.body !== requestBody) {
          pendingContributionRequest = { body: requestBody, idempotencyKey: crypto.randomUUID() };
        }
        const response = await fetch('/api/research/v1/contributions', {
          method: 'POST',
          mode: 'same-origin',
          credentials: 'same-origin',
          cache: 'no-store',
          headers: { 'Content-Type': 'application/json', 'Idempotency-Key': pendingContributionRequest.idempotencyKey },
          body: requestBody,
        });
        const receipt = await response.json();
        if (!response.ok || typeof receipt.receiptId !== 'string' || !/^[A-Za-z0-9_-]{32}$/.test(receipt.receiptId) || typeof receipt.deleteToken !== 'string' || !/^[A-Za-z0-9_-]{32}$/.test(receipt.deleteToken)) {
          throw new Error(receipt.error || 'The service did not return a durable receipt. Imported values were not applied; manual entry remains available.');
        }
        if (!researchOperationIsCurrent(operation)) {
          downloadDeletionReceipt({ receiptId: receipt.receiptId, deleteToken: receipt.deleteToken, expiresAfterDays: 365 });
          status.className = 'message error';
          status.textContent = 'The contribution completed after this page state changed. A private deletion receipt was downloaded so the accepted sample remains deletable.';
          return;
        }
        const visibleWeight = payload.measurement.mode === 'warStorage' ? payload.measurement.storageValue * 5 : payload.measurement.visibleWeight;
        clearStaleResults();
        applyImportedToScenario(importSnapshot);
        document.querySelector('#baseline').value = String(visibleWeight);
        privateDeletionReceipt = { receiptId: receipt.receiptId, deleteToken: receipt.deleteToken, expiresAfterDays: 365 };
        deletionReceiptExported = false;
        pendingContributionRequest = null;
        receiptConfirmed = true;
        document.querySelector('#download-delete-receipt').hidden = false;
        const deleteButton = document.querySelector('#delete-contribution');
        deleteButton.hidden = false;
        deleteButton.disabled = false;
        document.querySelector('#research-evidence').hidden = false;
        resetRewardLink();
        const rewardLink = document.querySelector('#reward-link');
        rewardLink.hidden = false;
        document.querySelector('#reward-receipt-id').value = receipt.receiptId;
        document.querySelector('#reward-evidence-id').value = '';
        document.querySelector('#reward-command').value = '';
        document.querySelector('#copy-reward-command').disabled = true;
        status.className = 'message success';
        status.textContent = `Receipt ${receipt.receiptId} confirmed. Imported counts and measured weight are now applied in this tab. Download the private deletion receipt if you may want to remove the stored sample later.`;
        setImportStatus('success', `${importedSummary} Server receipt confirmed; baseline set to ${visibleWeight.toLocaleString()}.`);
      } catch (error) {
        if (!operation || researchOperationIsCurrent(operation)) {
          status.className = 'message error';
          status.textContent = `${error.message} Manual entry remains available.`;
        }
      } finally {
        if (operation) finishResearchOperation(operation);
        refreshContributionPreview();
      }
    });
    const evidenceFile = document.querySelector('#research-evidence-file');
    const evidenceButton = document.querySelector('#submit-evidence');
    evidenceFile.addEventListener('change', () => {
      if (activeResearchOperation) return;
      refreshEvidenceButton();
      const file = evidenceFile.files?.[0];
      document.querySelector('#evidence-status').textContent = evidenceButton.disabled && file ? 'Choose a PNG, JPEG, or WebP screenshot no larger than 5 MB.' : '';
    });
    evidenceButton.addEventListener('click', async () => {
      const file = evidenceFile.files?.[0];
      const receiptSnapshot = privateDeletionReceipt;
      if (!receiptSnapshot || !file || evidenceButton.disabled || activeResearchOperation) return;
      const operation = beginResearchOperation(receiptSnapshot);
      if (!operation) return;
      const status = document.querySelector('#evidence-status');
      status.className = 'message';
      status.textContent = 'Sending the prepared image to private staff review…';
      try {
        const body = new FormData();
        body.set('deleteToken', receiptSnapshot.deleteToken);
        body.set('image', file, 'redacted-screenshot.png');
        const response = await fetch(`/api/research/v1/contributions/${receiptSnapshot.receiptId}/evidence`, {
          method: 'POST', mode: 'same-origin', credentials: 'same-origin', cache: 'no-store', body,
        });
        const result = await response.json();
        if (!response.ok || result.status !== 'pending-review' || typeof result.evidenceId !== 'string') {
          throw new Error(result.error || 'Evidence was not accepted for review.');
        }
        if (!researchOperationIsCurrent(operation)) return;
        status.className = 'message success';
        status.textContent = 'Screenshot stored for private staff review. It is not verified evidence until staff accepts it.';
        document.querySelector('#reward-evidence-id').value = result.evidenceId;
        document.querySelector('#reward-command').value = `/weight-lab-link receipt-id:${receiptSnapshot.receiptId} evidence-id:${result.evidenceId} player-tag:<tag>`;
        document.querySelector('#reward-link-status').textContent = 'Screenshot is pending staff review. The Discord command can be submitted privately; the bot must still confirm acceptance and obtain your separate reward-link consent. Rewards remain off unless the bot reward gate is enabled.';
        document.querySelector('#copy-reward-command').disabled = false;
        evidenceFile.value = '';
      } catch (error) {
        if (researchOperationIsCurrent(operation)) {
          status.className = 'message error';
          status.textContent = `${error.message} Manual entry remains available.`;
        }
      } finally {
        finishResearchOperation(operation);
        refreshContributionPreview();
      }
    });
    document.querySelector('#copy-reward-command').addEventListener('click', async () => {
      const command = document.querySelector('#reward-command').value;
      const receiptId = document.querySelector('#reward-receipt-id').value;
      if (!command) return;
      try {
        await navigator.clipboard.writeText(command);
        if (document.querySelector('#reward-command').value === command && document.querySelector('#reward-receipt-id').value === receiptId) {
          document.querySelector('#reward-link-status').textContent = 'Private Discord instructions copied. Paste them into the bot command privately; this page has not received a player tag or identity.';
        }
      } catch {
        if (document.querySelector('#reward-command').value === command && document.querySelector('#reward-receipt-id').value === receiptId) {
          document.querySelector('#reward-link-status').textContent = 'Copy is unavailable here. Select the command and copy it into Discord privately; do not submit a player tag on this page.';
        }
      }
    });
    document.querySelector('#download-delete-receipt').addEventListener('click', () => {
      if (downloadDeletionReceipt(privateDeletionReceipt)) {
        document.querySelector('#contribution-status').textContent = 'Private deletion receipt downloaded. You can now submit a replacement contribution without losing deletion access to this one.';
        refreshContributionPreview();
      }
    });
    document.querySelector('#delete-contribution').addEventListener('click', async (event) => {
      const button = event.currentTarget;
      const receiptSnapshot = privateDeletionReceipt;
      if (!receiptSnapshot || button.disabled || activeResearchOperation) return;
      const operation = beginResearchOperation(receiptSnapshot);
      if (!operation) return;
      const status = document.querySelector('#contribution-status');
      status.className = 'message';
      status.textContent = 'Deleting the saved contribution and linked private evidence…';
      try {
        const response = await fetch(`/api/research/v1/contributions/${receiptSnapshot.receiptId}/delete`, {
          method: 'POST', mode: 'same-origin', credentials: 'same-origin', cache: 'no-store',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ deleteToken: receiptSnapshot.deleteToken }),
        });
        const result = await response.json();
        if (!response.ok || result.activeStoreDeleted !== true) {
          throw new Error(result.error || 'The saved contribution could not be deleted.');
        }
        if (!researchOperationIsCurrent(operation)) return;
        privateDeletionReceipt = null;
        deletionReceiptExported = false;
        receiptConfirmed = false;
        pendingContributionRequest = null;
        document.querySelector('#download-delete-receipt').hidden = true;
        document.querySelector('#research-evidence').hidden = true;
        document.querySelector('#research-evidence-file').value = '';
        document.querySelector('#submit-evidence').disabled = true;
        document.querySelector('#evidence-status').textContent = '';
        button.hidden = true;
        resetRewardLink();
        status.className = 'message success';
        status.textContent = 'Saved contribution and linked private evidence were deleted. Opaque reward-link IDs were cleared from this page.';
      } catch (error) {
        if (researchOperationIsCurrent(operation)) {
          status.className = 'message error';
          status.textContent = `${error.message} The deletion receipt is still available if you want to retry.`;
        }
      } finally {
        finishResearchOperation(operation);
        refreshContributionPreview();
      }
    });
    jsonInput.addEventListener('input', () => {
      if (activeResearchOperation) {
        jsonInput.value = activeResearchOperation.importText;
        return;
      }
      pendingContributionImport = null;
      receiptConfirmed = false;
      document.querySelector('#download-delete-receipt').hidden = !privateDeletionReceipt;
      document.querySelector('#delete-contribution').hidden = !privateDeletionReceipt;
      document.querySelector('#research-evidence').hidden = true;
      document.querySelector('#research-evidence-file').value = '';
      document.querySelector('#submit-evidence').disabled = true;
      resetRewardLink();
      reviewPanel.hidden = false;
      document.querySelector('#contribution-status').textContent = privateDeletionReceipt
        ? 'A previous contribution is still saved. Download its private deletion receipt or delete it before submitting a replacement.'
        : '';
      refreshContributionPreview();
    });
  }
}
form.addEventListener('reset', () => {
  queueMicrotask(() => {
    importedPendingUpgrades = {};
    importedOccupancy = {};
    importedSummary = '';
    importedStateActive = false;
    if (localImportEnabled) { const status = document.querySelector('#import-message'); status.textContent = ''; status.className = 'message'; }
    list.replaceChildren();
    nextActionId = 0;
    renderInventory();
    results.hidden = true;
    message.textContent = '';
    message.className = 'message';
  });
});
renderInventory();
