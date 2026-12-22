const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync(__dirname + '/../FwaAuditSheet.gs', 'utf8');
function runtime(overrides = {}) { const ctx = { console, ...overrides }; vm.createContext(ctx); vm.runInContext(source, ctx); return ctx; }
const good = (id, tag = '#P0LY', endedAt = '2025-01-01T00:00:00.000Z') => ({ warId: String(id), clan: { tag, name: 'Clan' }, opponent: { tag: '#Q0LY', name: 'Rival' }, endedAt, result: 'win', score: { clanStars: 30, opponentStars: 25, clanDestruction: 90, opponentDestruction: 80 } });
test('fetches and labels at most ten exact-clan archive identities; credentials stay in headers', () => {
  const calls = []; const c = runtime({ PropertiesService: { getScriptProperties: () => ({ getProperty: k => ({ DUSK_FWA_ARCHIVE_BASE_URL: 'https://private.example/', DUSK_FWA_ARCHIVE_READ_KEY: 'secret' })[k] }) }, UrlFetchApp: { fetch: (url, opt) => { calls.push({ url, opt }); return { getResponseCode: () => 200, getContentText: () => JSON.stringify({ apiVersion: 'v1', wars: Array.from({ length: 10 }, (_, i) => good(i + 1)), nextCursor: 'more' }) }; } } });
  const wars = c.fwaAuditFetchLatestWars_('P0LY'); assert.equal(wars.length, 10); assert.equal(wars[0].warId, '10'); assert.equal(wars[0].source, 'Dusk archived FWA war'); assert.equal(calls.length, 1); assert.match(calls[0].url, /limit=10/); assert.equal(calls[0].opt.headers.Authorization, 'Bearer secret'); assert.ok(!calls[0].url.includes('secret'));
});
test('rejects mismatched clan data and malformed config before sending request', () => {
  let calls = 0; const c = runtime({ PropertiesService: { getScriptProperties: () => ({ getProperty: k => ({ DUSK_FWA_ARCHIVE_BASE_URL: 'https://private.example', DUSK_FWA_ARCHIVE_READ_KEY: 'secret' })[k] }) }, UrlFetchApp: { fetch: () => { calls++; return { getResponseCode: () => 200, getContentText: () => JSON.stringify({ apiVersion: 'v1', wars: [good(7, '#Q0LY')], nextCursor: null }) }; } } });
  assert.throws(() => c.fwaAuditFetchLatestWars_('not a tag')); assert.equal(calls, 0); assert.throws(() => c.fwaAuditFetchLatestWars_('#P0LY'), /mismatched war identity/); assert.equal(calls, 1);
});
function issueHarness({ listValues = [['Existing'], [''], ['Later']], occupied = '', formula = '', merged = false } = {}) {
  let added = null, selected = null; const row = Array(26).fill(''); row[1] = 'Alice'; row[2] = '#P0LY';
  const header = Array(26).fill(''); Object.assign(header, {0:'Pos',1:'Player Name',2:'Player Tag',4:'Issue 1',11:'Issue 8'});
  const lists = { getMaxRows: () => 4, insertRowAfter: () => {}, getRange: (rowNo) => ({ getDisplayValues: () => listValues, setValue: v => { added = [rowNo, v]; } }) };
  const sheet = { getLastRow: () => 20, getLastColumn: () => 26, getRange: (r, col) => r === 1 ? ({ getDisplayValues: () => [header] }) : r === 19 && col === 1 ? ({ getDisplayValues: () => [row] }) : ({ getMergedRanges: () => merged ? [{}] : [], getFormula: () => formula, getDisplayValue: () => occupied, setValue: v => { selected = v; } }), getActiveRange: () => ({ getRow: () => 19, getColumn: () => 5, getNumRows: () => 1, getNumColumns: () => 1 }) };
  const c = runtime({ LockService: { getDocumentLock: () => ({ tryLock: () => true, releaseLock: () => {} }) }, SpreadsheetApp: { getActive: () => ({ getActiveSheet: () => sheet, getSheetByName: () => lists, toast: () => {} }) } }); return { c, get: () => ({ added, selected }) };
}
test('issue dedupe normalizes case/whitespace and appends after later rows without overwrite', () => {
  const h = issueHarness(); assert.equal(h.c.fwaAuditAddIssue(' Existing ').issue, 'Existing'); assert.equal(h.get().added, null); assert.equal(h.get().selected, 'Existing');
  const n = issueHarness(); n.c.fwaAuditAddIssue('New wording'); assert.deepEqual(n.get().added, [5, 'New wording']); assert.equal(n.get().selected, 'New wording');
});
test('formula, occupied and merged issue cells are rejected without mutation', () => {
  for (const args of [{ formula: '=1+1' }, { occupied: 'Already set' }, { merged: true }]) { const h = issueHarness(args); assert.throws(() => h.c.fwaAuditAddIssue('New'), /no longer empty|merged/); assert.equal(h.get().added, null); assert.equal(h.get().selected, null); }
  const h = issueHarness(); assert.throws(() => h.c.fwaAuditAddIssue('=IMPORTXML("x")'), /plain text/); assert.equal(h.get().added, null);
});
test('document lock contention refuses update before any write', () => {
  let writes = 0; const c = runtime({ LockService: { getDocumentLock: () => ({ tryLock: () => false, releaseLock: () => {} }) }, SpreadsheetApp: { getActive: () => { writes++; } } });
  assert.throws(() => c.fwaAuditAddIssue('Issue'), /Another issue update/); assert.equal(writes, 0);
});
function checkboxHarness({ stale = false, occupied = '', formula = '', merged = false } = {}) {
  const state = { checked: true, status: '', issueText: 'New issue', targetWrites: 0, listWrites: 0 };
  const header = Array(26).fill(''); if (!stale) Object.assign(header, {0:'Pos',1:'Player Name',2:'Player Tag',4:'Issue 1',11:'Issue 8'});
  const player = ['1', 'Alice', '#P0LY'];
  const cell = (address) => ({ getDisplayValue: () => ({B2:'Audit',B3:'1',B4:state.issueText}[address] || ''), clearContent: () => { state.issueText = ''; }, setValue: v => { if (address === 'B5') state.checked = v; if (address === 'B6') state.status = v; }, getFormula: () => formula, getMergedRanges: () => merged ? [{}] : [], setValueOnTarget: v => { state.targetWrites++; } });
  const control = { getName: () => 'FWA Issue Input', getRange: a => cell(a) };
  const audit = { getLastRow: () => 19, getLastColumn: () => 26, getRange: (r, c, n) => r === 1 ? ({ getDisplayValues: () => [...Array(17).fill(Array(26).fill('')), header] }) : r === 19 && c === 1 ? ({ getDisplayValues: () => [player] }) : ({ getFormula: () => formula, getDisplayValue: () => occupied, getMergedRanges: () => merged ? [{}] : [], setValue: () => { state.targetWrites++; } }) };
  const list = { getMaxRows: () => 5, getRange: () => ({ getDisplayValues: () => [['Existing'], [''], ['Later'], ['']] , setValue: () => { state.listWrites++; } }), insertRowAfter: () => {} };
  const ss = { getSheetByName: n => n === 'Audit' ? audit : n === 'Issue Lists' ? list : null, getActive: () => ss, toast: () => {} };
  const lock = { tryLock: () => true, releaseLock: () => {} };
  const c = runtime({ SpreadsheetApp: ss, LockService: { getDocumentLock: () => lock } });
  c.fwaAuditPatchOnEdit({ range: { getSheet: () => control, getA1Notation: () => 'B5' }, value: 'TRUE' }); return state;
}
test('checkbox route writes first empty issue cell by current position and resets with status', () => {
  const s = checkboxHarness(); assert.equal(s.targetWrites, 1); assert.equal(s.listWrites, 1); assert.equal(s.checked, false); assert.match(s.status, /Added “New issue” to Alice/); assert.equal(s.issueText, '');
});
test('checkbox route rejects stale layout and occupied/formula/merged target without overwrites', () => {
  for (const args of [{ stale: true }, { occupied: 'Existing value' }, { formula: '=A1' }, { merged: true }]) { const s = checkboxHarness(args); assert.equal(s.checked, false); assert.equal(/Added/.test(s.status), false); assert.equal(s.targetWrites, 0); assert.equal(s.listWrites, 0); }
});
