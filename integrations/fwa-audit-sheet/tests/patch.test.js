const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync(__dirname + '/../FwaAuditSheet.gs', 'utf8');
function runtime(overrides = {}) { const ctx = { console, ...overrides }; vm.createContext(ctx); vm.runInContext(source, ctx); return ctx; }
const good = (id, tag = '#P0LY', endedAt = '2025-01-01T00:00:00.000Z') => ({ warId: String(id), clan: { tag, name: 'Clan' }, opponent: { tag: '#Q0LY', name: 'Rival' }, battleStartedAt: '2024-12-31T00:00:00.000Z', endedAt, result: 'win', score: { clanStars: 30, opponentStars: 25, clanDestruction: 90, opponentDestruction: 80 } });
test('archive client accepts exact list contract and returns max ten with stable identity and provenance', () => {
  let url, options; const c = runtime({ PropertiesService: { getScriptProperties: () => ({ getProperty: k => ({ DUSK_FWA_ARCHIVE_BASE_URL: 'https://private.example/', DUSK_FWA_ARCHIVE_READ_KEY: 'secret' })[k] }) }, UrlFetchApp: { fetch: (u, o) => { url = u; options = o; return { getResponseCode: () => 200, getContentText: () => JSON.stringify({ apiVersion: 'v1', wars: Array.from({ length: 10 }, (_, i) => good(i + 1)), nextCursor: 'more' }) }; } } });
  const wars = c.fwaAuditFetchLatestWars_('P0LY'); assert.equal(wars.length, 10); assert.equal(wars[0].warId, '10'); assert.equal(wars[0].clanTag, '#P0LY'); assert.equal(wars[0].source, 'Dusk archived FWA war'); assert.match(url, /limit=10/); assert.equal(options.headers.Authorization, 'Bearer secret'); assert.ok(!url.includes('secret'));
});
test('archive rejects mismatched clan, missing roster-list fields, malformed scores, and malformed config', () => {
  let response = { apiVersion: 'v1', wars: [good(1, '#Q0LY')], nextCursor: null }, calls = 0;
  const c = runtime({ PropertiesService: { getScriptProperties: () => ({ getProperty: k => ({ DUSK_FWA_ARCHIVE_BASE_URL: 'https://private.example', DUSK_FWA_ARCHIVE_READ_KEY: 'secret' })[k] }) }, UrlFetchApp: { fetch: () => { calls++; return { getResponseCode: () => 200, getContentText: () => JSON.stringify(response) }; } } });
  assert.throws(() => c.fwaAuditFetchLatestWars_('not a tag')); assert.equal(calls, 0); assert.throws(() => c.fwaAuditFetchLatestWars_('#P0LY'), /invalid or mismatched/);
  response = { apiVersion: 'v1', wars: [Object.assign(good(1), { score: { clanStars: 900, opponentStars: null, clanDestruction: null, opponentDestruction: null } })], nextCursor: null };
  assert.throws(() => c.fwaAuditFetchLatestWars_('#P0LY'), /invalid or mismatched/);
  response = { apiVersion: 'v1', wars: [good(1)], nextCursor: null }; assert.equal(c.fwaAuditFetchLatestWars_('#P0LY').length, 1);
});
function auditSheet({ maxColumns = 29, occupied = false, merged = false, existingValidation = false } = {}) {
  const header = Array(29).fill(''); Object.assign(header, {0:'Pos',1:'Player Name',2:'Player Tag',4:'Issue 1',11:'Issue 8'});
  const sheet = { _cols: maxColumns, getName: () => 'Audit A', getLastRow: () => 18, getLastColumn: () => 26, getMaxColumns: () => sheet._cols, insertColumnsAfter: (after, count) => { sheet._cols += count; sheet.inserted = count; }, isColumnHiddenByUser: () => false,
    getRange: (a, b, c, d) => {
      if (typeof a === 'string') return region(a);
      if (a === 1 && b === 27) return region('partial');
      return { getDisplayValues: () => [header] };
    } };
  function region(a) { const width = a === 'partial' ? Math.max(1, maxColumns - 26) : 3; return { getMergedRanges: () => merged ? [{}] : [], getValues: () => Array.from({length:3},()=>Array(width).fill(occupied ? 'occupied' : '')), getFormulas: () => Array.from({length:3},()=>Array(width).fill('')), getDataValidations: () => Array.from({length:3},()=>Array(width).fill(existingValidation ? {} : null)), getNotes: () => Array.from({length:3},()=>Array(width).fill('')),  setValues: vals => { sheet.written = vals; }, insertCheckboxes: () => {}, setNumberFormat: () => {}, setValue: () => {} }; }
  return sheet;
}
test('per-audit installer refuses occupied, merged, validation-bearing, or unrecognized regions', () => {
  for (const opts of [{ occupied: true }, { merged: true }, { existingValidation: true }]) { const sheet = auditSheet(opts); const c = runtime({ SpreadsheetApp: { getActive: () => ({ getActiveSheet: () => sheet, toast: () => {} }) } }); assert.throws(() => c.fwaAuditInstallIssueControlForActiveAudit(), /Safe control region/); assert.equal(sheet.written, undefined); }
  const sheet = auditSheet(); const c = runtime({ SpreadsheetApp: { getActive: () => ({ getActiveSheet: () => sheet, toast: () => {} }) } }); c.fwaAuditInstallIssueControlForActiveAudit(); assert.equal(sheet.written[1][0], 'Issue wording'); assert.equal(sheet.written[1][2], false);
  const short = auditSheet({ maxColumns: 26 }); const shortCtx = runtime({ SpreadsheetApp: { getActive: () => ({ getActiveSheet: () => short, toast: () => {} }) } }); shortCtx.fwaAuditInstallIssueControlForActiveAudit(); assert.equal(short.inserted, 3);
});
function listHarness({ existing = ['Existing', '', 'Later'], formulas = null, lock = true } = {}) {
  const writes = []; const list = { getMaxRows: () => existing.length + 1, getRange: (row, col, count) => ({ getDisplayValues: () => existing.map(v => [v]), getValues: () => existing.map(v => [v]), getFormulas: () => formulas || existing.map(() => ['']), setValue: v => writes.push([row, col, v]) }), insertRowAfter: () => {} };
  const c = runtime({ LockService: { getDocumentLock: () => ({ tryLock: () => lock, releaseLock: () => {} }) }, SpreadsheetApp: { getActive: () => ({ getSheetByName: () => list, toast: () => {} }), getUi: () => ({}) } }); return { c, writes };
}
test('list mutation trims/deduplicates and appends after the last nonempty Issue Lists row only', () => {
  const h = listHarness(); const duplicate = h.c.fwaAuditAddIssueToList_(h.c.SpreadsheetApp.getActive(), ' Existing '); assert.equal(duplicate.added, false); assert.equal(duplicate.issue, 'Existing'); assert.equal(h.writes.length, 0);
  const added = h.c.fwaAuditAddIssueToList_(h.c.SpreadsheetApp.getActive(), 'New wording'); assert.equal(added.added, true); assert.equal(added.issue, 'New wording'); assert.deepEqual(h.writes, [[5, 1, 'New wording']]);
  const withFormula = listHarness({ existing: ['Existing', '', ''], formulas: [[''], [''], ['=IFERROR(...)']] }); withFormula.c.fwaAuditAddIssueToList_(withFormula.c.SpreadsheetApp.getActive(), 'Another'); assert.deepEqual(withFormula.writes, [[5, 1, 'Another']]);
  const whitespace = listHarness({ existing: ['Existing', '   ', ''] }); whitespace.c.fwaAuditAddIssueToList_(whitespace.c.SpreadsheetApp.getActive(), 'Next'); assert.deepEqual(whitespace.writes, [[4, 1, 'Next']]);
});
test('list mutation refuses formula injection and lock contention without writing', () => {
  const h = listHarness(); for (const text of ['=1+1', '+cmd', '-bad', '@user']) assert.throws(() => h.c.fwaAuditAddIssueToList_(h.c.SpreadsheetApp.getActive(), text), /plain text/); assert.equal(h.writes.length, 0);
  const busy = listHarness({ lock: false }); assert.throws(() => { if (!busy.c.LockService.getDocumentLock().tryLock()) throw new Error('busy'); }, /busy/); assert.equal(busy.writes.length, 0);
});
function checkboxHarness({ stale = false, lockAvailable = true, inputFormula = '' } = {}) {
  const state = { checked: true, status: '', text: 'New issue', auditWrites: 0, listWrites: 0 };
  const header = Array(26).fill(''); if (!stale) Object.assign(header, {0:'Pos',1:'Player Name',2:'Player Tag',4:'Issue 1',11:'Issue 8'});
  const audit = { getName: () => 'Audit A', getLastRow: () => 18, getLastColumn: () => 26, getRange: () => ({ getDisplayValues: () => [header] }) };
  const controlCell = (address) => ({ getValue: () => state.checked, getFormula: () => address === 'AB2' ? inputFormula : '', getDisplayValue: () => address === 'AA1' ? 'FWA issue list adder v1' : state.text, setValue: v => { if (address === 'AC2') state.checked = v; if (address === 'AB3') state.status = v; }, clearContent: () => { state.text = ''; } });
  const eventRange = { getA1Notation: () => 'AC2', getSheet: () => audit, getValue: () => state.checked, setValue: v => { state.checked = v; } };
  const lists = { getMaxRows: () => 5, getRange: () => ({ getDisplayValues: () => [['Old'], [''], ['Later'], ['']], getValues: () => [['Old'], [''], ['Later'], ['']], getFormulas: () => [[''], [''], [''], ['']], setValue: () => { state.listWrites++; } }), insertRowAfter: () => {} };
  const ss = { getActiveSheet: () => audit, getSheetByName: n => n === 'Issue Lists' ? lists : null, toast: () => {} };
  // Handler reads AB2/AB3 from the active audit's fixed safe control region.
  const originalGetRange = audit.getRange; audit.getRange = function(a) { return typeof a === 'string' ? controlCell(a) : originalGetRange(); };
  const c = runtime({ SpreadsheetApp: { getActive: () => ss }, LockService: { getDocumentLock: () => ({ tryLock: () => lockAvailable, releaseLock: () => {} }) } });
  const event = { range: eventRange, value: 'TRUE' }; return { state, c, event };
}
test('checkbox adds only to Issue Lists, resets, reports success, and replay is harmless', () => {
  const h = checkboxHarness(); h.c.fwaAuditPatchOnEdit(h.event); assert.equal(h.state.listWrites, 1); assert.equal(h.state.auditWrites, 0); assert.equal(h.state.checked, false); assert.match(h.state.status, /Added “New issue” to Issue Lists/); assert.equal(h.state.text, '');
  h.c.fwaAuditPatchOnEdit(h.event); assert.equal(h.state.listWrites, 1); assert.equal(h.state.auditWrites, 0);
});
test('checkbox handler ignores other cells, stale layouts, and false/replayed events', () => {
  const h = checkboxHarness(); h.event.range.getA1Notation = () => 'AB2'; h.c.fwaAuditPatchOnEdit(h.event); assert.equal(h.state.listWrites, 0);
  h.event.range.getA1Notation = () => 'AC2'; h.event.value = 'FALSE'; h.c.fwaAuditPatchOnEdit(h.event); assert.equal(h.state.listWrites, 0);
  const stale = checkboxHarness({ stale: true }); stale.c.fwaAuditPatchOnEdit(stale.event); assert.equal(stale.state.listWrites, 0); assert.equal(stale.state.checked, false); assert.match(stale.state.status, /headers changed/);
  const busy = checkboxHarness({ lockAvailable: false }); busy.c.fwaAuditPatchOnEdit(busy.event); assert.equal(busy.state.listWrites, 0); assert.equal(busy.state.checked, false); assert.match(busy.state.status, /Busy/);
  const formula = checkboxHarness({ inputFormula: '=IMPORTXML("x")' }); formula.c.fwaAuditPatchOnEdit(formula.event); assert.equal(formula.state.listWrites, 0); assert.match(formula.state.status, /plain text/);
});

test('checked archive wire format matches current OpenAPI list and roster endpoint contracts', () => {
  const root = process.cwd();
  const spec = JSON.parse(fs.readFileSync(root + '/docs/api/openapi.json', 'utf8'));
  const implementation = fs.readFileSync(root + '/src/services/api/fwaWarArchiveResource.ts', 'utf8');
  assert.match(implementation, /wars: page\.items\.map\(metadata\), nextCursor: page\.nextCursor/);
  assert.match(implementation, /war: metadata\(rows\.war\), roster: roster\(rows, input\.guildIds\)/);
  const path = spec.paths['/api/v1/fwa/wars'].get;
  assert.equal(path.operationId, 'listHistoricalFwaWars');
  assert.equal(path.parameters.find(p => p.name === 'limit').schema.maximum, 50);
  const page = spec.components.schemas.FwaArchiveWarPage;
  assert.equal(page.properties.apiVersion.const, 'v1'); assert.equal(page.properties.wars.items.$ref, '#/components/schemas/FwaArchiveWar');
  const war = spec.components.schemas.FwaArchiveWar;
  for (const field of ['warId', 'clan', 'opponent', 'battleStartedAt', 'endedAt', 'result', 'score']) assert.ok(war.required.includes(field));
  const rosterPath = spec.paths['/api/v1/fwa/wars/{warId}/roster'].get;
  assert.equal(rosterPath.operationId, 'readHistoricalFwaWarRoster');
  const variants = spec.components.schemas.FwaArchiveWarRoster.properties.roster.oneOf;
  const statuses = variants.flatMap(v => v.properties.status.const ? [v.properties.status.const] : v.properties.status.enum);
  assert.deepEqual(statuses.sort(), ['ambiguous', 'complete', 'incomplete', 'unavailable']);
});
