/**
 * FWA Audit Sheet integration patch, version 1.0.0.
 * Install only as additive code in the verified bound project. See README.md.
 */
var FWA_AUDIT_PATCH = Object.freeze({ version: '1.0.0', maxWars: 10, headerRowScan: 200 });

function onOpenFwaAuditPatch() {
  SpreadsheetApp.getUi().createMenu('FWA Audit Tools')
    .addItem('Set up mobile issue controls', 'fwaAuditSetupIssueControls')
    .addItem('Add issue to selected player (desktop)', 'fwaAuditShowIssueSidebar')
    .addItem('Refresh archived wars per clan', 'fwaAuditRefreshArchivedWars')
    .addToUi();
}

function fwaAuditShowIssueSidebar() {
  var html = HtmlService.createHtmlOutputFromFile('FwaAuditSidebar').setTitle('FWA audit issue');
  SpreadsheetApp.getUi().showSidebar(html);
}

/** Create a dedicated mobile-friendly checkbox input sheet; refuses to overwrite an existing tab. */
function fwaAuditSetupIssueControls() {
  var ss = SpreadsheetApp.getActive();
  if (ss.getSheetByName('FWA Issue Input')) throw new Error('FWA Issue Input already exists; review it manually instead of overwriting it.');
  var audits = ss.getSheets().filter(function(sh) { return !!fwaAuditHeaderRow_(sh); });
  if (!audits.length) throw new Error('No recognized FWA audit tabs found.');
  var control = ss.insertSheet('FWA Issue Input');
  control.getRange('A1:B6').setValues([
    ['FWA Audit Issue Adder v1', ''], ['Audit tab', audits[0].getName()], ['Player position', ''],
    ['Issue wording', ''], ['Add issue', false], ['Status', 'Select an audit tab and position.']
  ]);
  control.getRange('B2').setDataValidation(SpreadsheetApp.newDataValidation().requireValueInList(audits.map(function(sh) { return sh.getName(); }), true).setAllowInvalid(false).build());
  control.getRange('B5').insertCheckboxes();
  fwaAuditSetPositionValidation_(control, audits[0]);
  control.setFrozenRows(1);
  SpreadsheetApp.getActive().toast('FWA Issue Input created. Set audit tab, player position and wording, then check Add issue.', 'FWA audit', 7);
}

/** Installable onEdit entry point. Add a separate trigger; preserve any existing trigger/handler. */
function fwaAuditPatchOnEdit(e) {
  if (!e || !e.range || e.range.getSheet().getName() !== 'FWA Issue Input') return;
  var control = e.range.getSheet();
  if (e.range.getA1Notation() === 'B2') { var selected = SpreadsheetApp.getActive().getSheetByName(String(e.value || '')); if (selected && fwaAuditHeaderRow_(selected)) fwaAuditSetPositionValidation_(control, selected); else control.getRange('B3').clearDataValidations().clearContent(); return; }
  if (e.range.getA1Notation() !== 'B5' || String(e.value) !== 'TRUE') return;
  var lock = LockService.getDocumentLock();
  var status = 'Another issue update is running. Try again.';
  if (!lock.tryLock(10000)) {
    control.getRange('B5').setValue(false); control.getRange('B6').setValue(status); return;
  }
  try {
    var ss = SpreadsheetApp.getActive();
    var auditName = String(control.getRange('B2').getDisplayValue() || '').trim();
    var position = String(control.getRange('B3').getDisplayValue() || '').trim();
    var issue = String(control.getRange('B4').getDisplayValue() || '');
    var sheet = ss.getSheetByName(auditName);
    if (!sheet) throw new Error('Selected audit tab was not found.');
    var header = fwaAuditHeaderRow_(sheet);
    if (!header) throw new Error('Selected tab no longer has recognized FWA audit headers.');
    var last = sheet.getLastRow();
    var rows = last > header ? sheet.getRange(header + 1, 1, last - header, 3).getDisplayValues() : [];
    var matches = [];
    for (var i = 0; i < rows.length; i++) if (String(rows[i][0]).trim() === position && rows[i][1] && rows[i][2]) matches.push(header + 1 + i);
    var match = matches.length === 1 ? matches[0] : -1;
    if (match < 0) throw new Error('Player position is missing, stale, or ambiguous. Refresh the position list and retry.');
    var col = 0;
    for (var c = 5; c <= 12; c++) {
      var cell = sheet.getRange(match, c);
      if (!cell.getFormula() && !String(cell.getDisplayValue() || '').trim()) { col = c; break; }
    }
    if (!col) throw new Error('Player row has no empty Issue 1–8 cell.');
    var target = sheet.getRange(match, col);
    if (target.getMergedRanges().length) throw new Error('The first empty issue cell is merged. No cell was changed.');
    var result = fwaAuditWriteIssue_(ss, sheet, match, col, issue, String(rows[match - header - 1][1]).trim());
    status = 'Added “' + result.issue + '” to ' + result.playerName + ' (position ' + position + ').';
    control.getRange('B4').clearContent();
  } catch (err) { status = err && err.message ? err.message : 'Could not add issue.'; }
  finally {
    control.getRange('B5').setValue(false);
    control.getRange('B6').setValue(status);
    lock.releaseLock();
  }
}

/** Trusted editor-only desktop sidebar callable; accepts no arbitrary sheet/range target. */
function fwaAuditAddIssue(issueText) {
  var lock = LockService.getDocumentLock();
  if (!lock.tryLock(10000)) throw new Error('Another issue update is running. Try again.');
  try {
    var sheet = SpreadsheetApp.getActive().getActiveSheet();
    var target = fwaAuditFindTarget_(sheet);
    return fwaAuditWriteIssue_(SpreadsheetApp.getActive(), sheet, target.row, target.issueColumn, issueText, target.playerName);
  } finally { lock.releaseLock(); }
}
function fwaAuditWriteIssue_(ss, sheet, row, issueColumn, issueText, playerName) {
  var text = String(issueText == null ? '' : issueText).trim();
  if (!text || text.length > 160 || /^[=+\-@]/.test(text)) throw new Error('Enter plain text (1–160 characters).');
  var cell = sheet.getRange(row, issueColumn);
  if (cell.getMergedRanges().length) throw new Error('Selected issue cell is merged.');
  if (cell.getFormula() || String(cell.getDisplayValue() || '').trim()) throw new Error('Selected issue cell is no longer empty.');
  var lists = ss.getSheetByName('Issue Lists');
  if (!lists) throw new Error('Issue Lists tab not found.');
  var values = lists.getRange(2, 1, Math.max(1, lists.getMaxRows() - 1), 1).getDisplayValues().map(function(r) { return String(r[0] || '').trim(); });
  var key = fwaAuditNorm_(text);
  var index = values.findIndex(function(v) { return v && fwaAuditNorm_(v) === key; });
  var canonical = index >= 0 ? values[index] : text;
  if (index < 0) {
    var writeRow = values.reduce(function(last, v, i) { return v ? i + 1 : last; }, 0);
    if (writeRow >= values.length) { lists.insertRowAfter(lists.getMaxRows()); }
    lists.getRange(writeRow + 2, 1).setValue(canonical);
  }
  cell.setValue(canonical);
  SpreadsheetApp.getActive().toast('Added “' + canonical + '” to ' + (playerName || sheet.getRange(row, 2).getDisplayValue()) + '.', 'FWA audit', 5);
  return { ok: true, issue: canonical, playerName: playerName || sheet.getRange(row, 2).getDisplayValue() };
}

function fwaAuditSetPositionValidation_(control, audit) {
  var header = fwaAuditHeaderRow_(audit), last = audit.getLastRow();
  if (!header || last <= header) throw new Error('The selected audit has no player positions.');
  var positions = audit.getRange(header + 1, 1, last - header, 1).getDisplayValues().map(function(r) { return String(r[0] || '').trim(); }).filter(Boolean);
  positions = positions.filter(function(v, i) { return positions.indexOf(v) === i; });
  if (!positions.length) throw new Error('The selected audit has no player positions.');
  control.getRange('B3').clearContent().setDataValidation(SpreadsheetApp.newDataValidation().requireValueInList(positions, true).setAllowInvalid(false).build());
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
function fwaAuditFindTarget_(sheet) {
  var header = fwaAuditHeaderRow_(sheet);
  if (!header) throw new Error('This tab does not have the recognized FWA audit table headers.');
  var selected = sheet.getActiveRange();
  if (!selected || selected.getNumRows() !== 1 || selected.getNumColumns() !== 1) throw new Error('Select one empty Issue 1–8 cell in a player row.');
  var rowNo = selected.getRow(), col = selected.getColumn();
  if (rowNo <= header || col < 5 || col > 12) throw new Error('Select an empty Issue 1–8 cell in a player row.');
  var vals = sheet.getRange(rowNo, 1, 1, Math.max(26, sheet.getLastColumn())).getDisplayValues()[0];
  if (!String(vals[1] || '').trim() || !String(vals[2] || '').trim()) throw new Error('Selected row is not a populated player row.');
  return { row: rowNo, issueColumn: col, playerName: String(vals[1]).trim() };
}
function fwaAuditNorm_(s) { return String(s).trim().replace(/\s+/g, ' ').toLocaleLowerCase(); }

/** Fetch up to ten newest archived wars for the configured exact clan tag. No sheet writes. */
function fwaAuditFetchLatestWars_(clanTag) {
  var props = PropertiesService.getScriptProperties();
  var base = String(props.getProperty('DUSK_FWA_ARCHIVE_BASE_URL') || '').replace(/\/+$/, '');
  var token = props.getProperty('DUSK_FWA_ARCHIVE_READ_KEY');
  var tag = String(clanTag || '').toUpperCase().replace(/^#?/, '#');
  if (!/^https:\/\//i.test(base) || !token || !/^#[PYLQGRJCUV0289]{4,15}$/.test(tag)) throw new Error('Dusk archive integration is not configured for a valid clan tag.');
  var cursor = null, all = [], pages = 0;
  do {
    var url = base + '/api/v1/fwa/wars?clanTag=' + encodeURIComponent(tag) + '&limit=10' + (cursor ? '&cursor=' + encodeURIComponent(cursor) : '');
    var response = UrlFetchApp.fetch(url, { method: 'get', headers: { Authorization: 'Bearer ' + token }, muteHttpExceptions: true });
    if (response.getResponseCode() !== 200) throw new Error('Dusk archive request failed (HTTP ' + response.getResponseCode() + ').');
    var page = JSON.parse(response.getContentText());
    if (!page || page.apiVersion !== 'v1' || !Array.isArray(page.wars)) throw new Error('Dusk archive response did not match the v1 contract.');
    page.wars.forEach(function(w) {
      if (!w || !/^[1-9][0-9]{0,9}$/.test(String(w.warId)) || !w.clan || w.clan.tag !== tag || !w.opponent || typeof w.endedAt !== 'string') throw new Error('Dusk archive returned invalid or mismatched war identity.');
      if (!all.some(function(old) { return old.warId === w.warId; })) all.push(w);
    });
    cursor = page.nextCursor || null; pages++;
    if (all.length >= 10) break;
    if (pages >= 3 && cursor) throw new Error('Archive paging did not produce ten wars within three pages; refusing an incomplete list.');
  } while (cursor);
  all.sort(function(a, b) { return String(b.endedAt).localeCompare(String(a.endedAt)) || Number(b.warId) - Number(a.warId); });
  return all.slice(0, 10).map(function(w) { return { warId: w.warId, clanTag: w.clan.tag, opponentTag: w.opponent.tag, opponentName: w.opponent.name, endedAt: w.endedAt, result: w.result, score: w.score, source: 'Dusk archived FWA war' }; });
}

/** Retrieve the per-clan cached ten for a consumer; caller must key selection by clanTag + warId. */
function fwaAuditGetLatestArchivedWars(clanTag) {
  var tag = String(clanTag || '').trim().toUpperCase().replace(/^#?/, '#');
  if (!/^#[PYLQGRJCUV0289]{4,15}$/.test(tag)) throw new Error('Invalid clan tag.');
  var raw = CacheService.getDocumentCache().get('fwa-audit-archive:' + tag);
  if (!raw) throw new Error('No recent archived wars cached for ' + tag + '; refresh after private API access is configured.');
  var wars = JSON.parse(raw);
  if (!Array.isArray(wars) || wars.length > 10 || wars.some(function(w) { return w.clanTag !== tag || !w.warId; })) throw new Error('Cached archive identity validation failed.');
  return wars;
}

/** Menu adapter: requires operator-provisioned clan tags; does not reuse numeric warNo caches. */
function fwaAuditRefreshArchivedWars() {
  var raw = PropertiesService.getScriptProperties().getProperty('FWA_AUDIT_CLAN_TAGS') || '';
  var tags = raw.split(',').map(function(v) { return String(v).trim().toUpperCase().replace(/^#?/, '#'); }).filter(Boolean);
  if (!tags.length || tags.length > 40 || tags.some(function(t) { return !/^#[PYLQGRJCUV0289]{4,15}$/.test(t); })) throw new Error('Configure FWA_AUDIT_CLAN_TAGS as a comma-separated list of up to 40 exact clan tags.');
  var cache = CacheService.getDocumentCache(), total = 0;
  tags.forEach(function(tag) { var wars = fwaAuditFetchLatestWars_(tag); cache.put('fwa-audit-archive:' + tag, JSON.stringify(wars), 600); total += wars.length; });
  SpreadsheetApp.getActive().toast('Loaded up to ten Dusk archived wars per clan (' + total + ' total). Use archive war IDs as identities.', 'FWA audit', 5);
}
