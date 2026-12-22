/**
 * FWA Audit Sheet integration patch, version 1.1.0.
 * Install only as additive code in the verified bound project. See README.md.
 */
var FWA_AUDIT_PATCH = Object.freeze({ version: '1.1.0', maxWars: 10, headerRowScan: 200 });

function onOpenFwaAuditPatch() {
  SpreadsheetApp.getUi().createMenu('FWA Audit Tools')
    .addItem('Set up issue adder on this audit', 'fwaAuditInstallIssueControlForActiveAudit')
    .addItem('Add issue to list (desktop)', 'fwaAuditPromptIssueForActiveAudit')
    .addItem('Refresh archived wars per clan', 'fwaAuditRefreshArchivedWars')
    .addToUi();
}

/** Add the per-audit control in AA1:AC3 only when that exact region is proven unused. */
function fwaAuditInstallIssueControlForActiveAudit() {
  var sheet = SpreadsheetApp.getActive().getActiveSheet();
  if (!fwaAuditHeaderRow_(sheet)) throw new Error('Select a tab with the recognized FWA audit headers first.');
  var columns = sheet.getMaxColumns();
  if (columns < 26) throw new Error('This audit tab has fewer than 26 columns; check its layout before adding controls.');
  if (columns < 29 && columns > 26 && !fwaAuditRegionIsEmpty_(sheet.getRange(1, 27, 3, columns - 26))) throw new Error('Existing cells in AA:AB are in use. No columns or cells changed.');
  for (var col = 27; col <= columns && col <= 29; col++) if (sheet.isColumnHiddenByUser(col)) throw new Error('Existing control columns AA:AB are hidden. Unhide them manually and retry.');
  if (columns < 29) sheet.insertColumnsAfter(columns, 29 - columns);
  var region = sheet.getRange('AA1:AC3');
  if (!fwaAuditRegionIsEmpty_(region)) throw new Error('Safe control region AA1:AC3 is already in use or merged. No cells changed.');
  region.setValues([
    ['FWA issue list adder v1', '', ''], ['Issue wording', '', false], ['Status', 'Ready', '']
  ]);
  sheet.getRange('AB2').setNumberFormat('@');
  sheet.getRange('AC2').insertCheckboxes();
  sheet.getRange('AC2').setValue(false);
  SpreadsheetApp.getActive().toast('Issue adder installed in AA1:AC3. Enter wording in AB2 and check AC2.', 'FWA audit', 7);
}

function fwaAuditRegionIsEmpty_(region) {
  if (region.getMergedRanges().length) return false;
  var cells = region.getValues(), formulas = region.getFormulas(), validations = region.getDataValidations(), notes = region.getNotes();
  for (var r = 0; r < cells.length; r++) for (var c = 0; c < cells[r].length; c++) {
    if (cells[r][c] !== '' || formulas[r][c] || validations[r][c] || notes[r][c]) return false;
  }
  return true;
}

/** Bounded installable onEdit adapter. Existing handlers/triggers must remain intact. */
function fwaAuditPatchOnEdit(e) {
  if (!e || !e.range || e.range.getA1Notation() !== 'AC2') return;
  var sheet = e.range.getSheet();
  if (String(e.value) !== 'TRUE' || sheet.getRange('AA1').getDisplayValue() !== 'FWA issue list adder v1') return;
  if (!fwaAuditHeaderRow_(sheet)) { e.range.setValue(false); sheet.getRange('AB3').setValue('Audit headers changed; issue not added.'); return; }
  var lock = LockService.getDocumentLock();
  if (!lock.tryLock(10000)) {
    e.range.setValue(false);
    sheet.getRange('AB3').setValue('Busy; try again.');
    return;
  }
  try {
    // Installable edit events can be replayed or delivered late. Current checkbox state is authoritative.
    if (e.range.getValue() !== true) return;
    var input = sheet.getRange('AB2');
    if (input.getFormula()) throw new Error('Issue wording must be plain text; formulas are not accepted.');
    var text = String(input.getDisplayValue() || '');
    var result = fwaAuditAddIssueToList_(SpreadsheetApp.getActive(), text);
    sheet.getRange('AB2').clearContent();
    sheet.getRange('AB3').setValue(result.added ? 'Added “' + result.issue + '” to Issue Lists.' : 'Already on Issue Lists; no duplicate added.');
  } catch (err) {
    sheet.getRange('AB3').setValue(err && err.message ? err.message : 'Could not add issue.');
  } finally {
    e.range.setValue(false);
    lock.releaseLock();
  }
}

/** Desktop convenience; adds only to Issue Lists and never targets an audit/player cell. */
function fwaAuditPromptIssueForActiveAudit() {
  var sheet = SpreadsheetApp.getActive().getActiveSheet();
  if (!fwaAuditHeaderRow_(sheet)) throw new Error('Select a tab with recognized FWA audit headers first.');
  var answer = SpreadsheetApp.getUi().prompt('Add issue to list', 'Issue wording to add to Issue Lists:', SpreadsheetApp.getUi().ButtonSet.OK_CANCEL);
  if (answer.getSelectedButton() !== SpreadsheetApp.getUi().Button.OK) return;
  var lock = LockService.getDocumentLock();
  if (!lock.tryLock(10000)) throw new Error('Another issue update is running. Try again.');
  try {
    var result = fwaAuditAddIssueToList_(SpreadsheetApp.getActive(), answer.getResponseText());
    SpreadsheetApp.getActive().toast(result.added ? 'Added “' + result.issue + '” to Issue Lists.' : 'That issue is already on Issue Lists.', 'FWA audit', 5);
  } finally { lock.releaseLock(); }
}

/** List-only mutation: normalize/dedupe under document lock; write one plain text value in column A. */
function fwaAuditAddIssueToList_(ss, issueText) {
  var text = String(issueText == null ? '' : issueText).trim();
  if (!text || text.length > 160 || /^[=+\-@]/.test(text)) throw new Error('Enter plain text (1–160 characters); formula prefixes are not allowed.');
  var lists = ss.getSheetByName('Issue Lists');
  if (!lists) throw new Error('Issue Lists tab not found.');
  var rows = lists.getMaxRows() - 1;
  if (rows < 1) throw new Error('Issue Lists has no available data rows.');
  var column = lists.getRange(2, 1, rows, 1);
  var rawValues = column.getValues().map(function(r) { return r[0]; });
  var values = column.getDisplayValues().map(function(r) { return String(r[0] || '').trim(); });
  var formulas = column.getFormulas().map(function(r) { return String(r[0] || ''); });
  var key = fwaAuditNorm_(text);
  var existing = values.find(function(v) { return v && fwaAuditNorm_(v) === key; });
  if (existing) return { added: false, issue: existing };
  var last = rawValues.reduce(function(index, value, i) { return (value !== '' && value !== null) || formulas[i] ? i : index; }, -1);
  var writeRow = last + 3;
  if (writeRow > lists.getMaxRows()) lists.insertRowAfter(lists.getMaxRows());
  lists.getRange(writeRow, 1).setValue(text);
  return { added: true, issue: text };
}

function fwaAuditHeaderRow_(sheet) {
  var last = Math.min(Math.max(sheet.getLastRow(), 1), FWA_AUDIT_PATCH.headerRowScan);
  var headers = sheet.getRange(1, 1, last, Math.max(26, sheet.getLastColumn())).getDisplayValues();
  for (var r = 0; r < headers.length; r++) {
    var row = headers[r].map(function(v) { return String(v).trim().toLowerCase(); });
    if (row[0] === 'pos' && row[1] === 'player name' && row[2] === 'player tag' && row.indexOf('issue 1') >= 0 && row.indexOf('issue 8') >= 0) return r + 1;
  }
  return 0;
}
function fwaAuditNorm_(s) { return String(s).trim().replace(/\s+/g, ' ').toLocaleLowerCase(); }

/** Fetch and validate up to ten newest Dusk archive metadata records for one exact clan tag. */
function fwaAuditFetchLatestWars_(clanTag) {
  var props = PropertiesService.getScriptProperties();
  var base = String(props.getProperty('DUSK_FWA_ARCHIVE_BASE_URL') || '').replace(/\/+$/, '');
  var token = props.getProperty('DUSK_FWA_ARCHIVE_READ_KEY');
  var tag = String(clanTag || '').toUpperCase().replace(/^#?/, '#');
  if (!/^https:\/\//i.test(base) || !token || !fwaAuditValidTag_(tag)) throw new Error('Dusk archive integration is not configured for a valid clan tag.');
  var cursor = null, all = [], pages = 0;
  do {
    var url = base + '/api/v1/fwa/wars?clanTag=' + encodeURIComponent(tag) + '&limit=10' + (cursor ? '&cursor=' + encodeURIComponent(cursor) : '');
    var response = UrlFetchApp.fetch(url, { method: 'get', headers: { Authorization: 'Bearer ' + token }, muteHttpExceptions: true });
    if (response.getResponseCode() !== 200) throw new Error('Dusk archive request failed (HTTP ' + response.getResponseCode() + ').');
    var page = JSON.parse(response.getContentText());
    if (!page || page.apiVersion !== 'v1' || !Array.isArray(page.wars) || page.wars.length > 10 || !(page.nextCursor === null || (typeof page.nextCursor === 'string' && page.nextCursor.length <= 512))) throw new Error('Dusk archive response did not match the v1 page contract.');
    page.wars.forEach(function(w) {
      if (!fwaAuditValidWar_(w, tag)) throw new Error('Dusk archive returned invalid or mismatched war identity/data.');
      if (!all.some(function(old) { return old.warId === w.warId; })) all.push(w);
    });
    cursor = page.nextCursor || null; pages++;
    if (all.length >= 10) break;
    if (pages >= 3 && cursor) throw new Error('Archive paging did not produce ten wars within three pages; refusing an incomplete list.');
  } while (cursor);
  all.sort(function(a, b) { return String(b.endedAt).localeCompare(String(a.endedAt)) || Number(b.warId) - Number(a.warId); });
  return all.slice(0, 10).map(function(w) { return { warId: w.warId, clanTag: w.clan.tag, opponentTag: w.opponent.tag, opponentName: w.opponent.name, endedAt: w.endedAt, result: w.result, score: w.score, source: 'Dusk archived FWA war' }; });
}
function fwaAuditValidTag_(tag) { return /^#[PYLQGRJCUV0289]{4,15}$/.test(String(tag)); }
function fwaAuditValidDate_(value) { return typeof value === 'string' && /^\d{4}-\d\d-\d\dT/.test(value) && !isNaN(Date.parse(value)) && new Date(value).toISOString() === value; }
function fwaAuditValidWar_(w, tag) {
  if (!w || !/^[1-9][0-9]{0,9}$/.test(String(w.warId)) || Number(w.warId) > 2147483647 || !w.clan || w.clan.tag !== tag || !(w.clan.name === null || (typeof w.clan.name === 'string' && w.clan.name.length <= 80)) || !w.opponent || !fwaAuditValidTag_(w.opponent.tag) || !(w.opponent.name === null || (typeof w.opponent.name === 'string' && w.opponent.name.length <= 80))) return false;
  if (!fwaAuditValidDate_(w.battleStartedAt) || !fwaAuditValidDate_(w.endedAt) || Date.parse(w.endedAt) <= Date.parse(w.battleStartedAt)) return false;
  if (!(w.result === null || w.result === 'win' || w.result === 'loss' || w.result === 'draw')) return false;
  var score = w.score;
  if (!score) return false;
  return fwaAuditValidScore_(score.clanStars, 150, true) && fwaAuditValidScore_(score.opponentStars, 150, true) &&
    fwaAuditValidScore_(score.clanDestruction, 100, false) && fwaAuditValidScore_(score.opponentDestruction, 100, false);
}
function fwaAuditValidScore_(n, max, integer) { return n === null || (typeof n === 'number' && isFinite(n) && n >= 0 && n <= max && (!integer || Math.floor(n) === n)); }

/** Per-clan cache consumer. Use exact clanTag + warId as identity; no roster fields are inferred. */
function fwaAuditGetLatestArchivedWars(clanTag) {
  var tag = String(clanTag || '').trim().toUpperCase().replace(/^#?/, '#');
  if (!fwaAuditValidTag_(tag)) throw new Error('Invalid clan tag.');
  var raw = CacheService.getDocumentCache().get('fwa-audit-archive:' + tag);
  if (!raw) throw new Error('No recent archived wars cached for ' + tag + '; refresh after private API access is configured.');
  var wars = JSON.parse(raw);
  if (!Array.isArray(wars) || wars.length > 10 || wars.some(function(w) { return w.clanTag !== tag || !w.warId; })) throw new Error('Cached archive identity validation failed.');
  return wars;
}

/** Refresh up to ten newest records per configured clan; no write to audit cells or legacy war cache. */
function fwaAuditRefreshArchivedWars() {
  var raw = PropertiesService.getScriptProperties().getProperty('FWA_AUDIT_CLAN_TAGS') || '';
  var tags = raw.split(',').map(function(v) { return String(v).trim().toUpperCase().replace(/^#?/, '#'); }).filter(Boolean);
  if (!tags.length || tags.length > 40 || tags.some(function(t) { return !fwaAuditValidTag_(t); })) throw new Error('Configure FWA_AUDIT_CLAN_TAGS as a comma-separated list of up to 40 exact clan tags.');
  var cache = CacheService.getDocumentCache(), total = 0;
  tags.forEach(function(tag) { var wars = fwaAuditFetchLatestWars_(tag); cache.put('fwa-audit-archive:' + tag, JSON.stringify(wars), 600); total += wars.length; });
  SpreadsheetApp.getActive().toast('Loaded up to ten Dusk archived wars per clan (' + total + ' total). Use exact clan tag and archive war ID.', 'FWA audit', 5);
}
