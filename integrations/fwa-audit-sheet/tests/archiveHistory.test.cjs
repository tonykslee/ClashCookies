const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync(__dirname + '/../FwaArchiveHistory.gs', 'utf8');
function load() { const box = {}; vm.createContext(box); vm.runInContext(source, box); return box; }
const war = (id, tag = '#P0LY', opponent = '#Q0LY', date = '2026-01-01T00:00:00.000Z') => ({ warId: String(id), clan: { tag, name: 'Clan' }, opponent: { tag: opponent, name: 'Rival' }, battleStartedAt: date, endedAt: new Date(Date.parse(date) + 3600000).toISOString(), result: 'win', score: { clanStars: 30, opponentStars: 25, clanDestruction: 90, opponentDestruction: 80 } });
const page = (wars, nextCursor = null) => ({ apiVersion: 'v1', wars, nextCursor });
function port(pages, rosterReplies = {}) { const calls = []; return { calls, get: path => { calls.push(path); if (path.includes('/roster')) return rosterReplies[path] || { status: 404, body: {} }; const cursor = new URL('https://local' + path).searchParams.get('cursor') || 'FIRST'; return pages[cursor] || { status: 200, body: page([], null) }; } }; }
test('loads ten all-clan archive records by default; keeps FWAStats rows separate and intact', () => {
  const c = load(), p = port({ FIRST: { status: 200, body: page(Array.from({ length: 10 }, (_, i) => i % 2 ? war(20 - i) : war(20 - i, '#Q0LY', '#P0LY')), 'C1') } });
  const recent = [{ source: 'fwastats', clanTag: '#P0LY', warNo: 1, opponentTag: '#Q0LY', members: ['recent'] }];
  const state = c.fwaArchiveStartState(recent); const result = c.fwaArchiveLoadLatest(state, p);
  const choices = c.fwaArchiveChoices(result); assert.equal(choices.archiveWars.length, 10); assert.equal(choices.hasOlder, true); assert.equal(result.recentFwaStats[0].members[0], 'recent');
  assert.match(p.calls[0], /^\/api\/v1\/fwa\/wars\?limit=10$/); assert.ok(!p.calls[0].includes('clanTag'));
});
test('Load older advances cursor ten at a time, dedupes repeated archive ID, retains older/latest order', () => {
  const c = load(), p = port({ FIRST: { status: 200, body: page(Array.from({ length: 10 }, (_, i) => war(30 - i)), 'C1') }, C1: { status: 200, body: page([war(21), ...Array.from({ length: 9 }, (_, i) => war(20 - i))], 'C2') } });
  let state = c.fwaArchiveLoadLatest(c.fwaArchiveStartState([]), p); state = c.fwaArchiveLoadOlder(state, p);
  assert.equal(state.archiveWars.length, 19); assert.equal(c.fwaArchiveChoices(state).archiveWars.length, 19); assert.equal(state.nextCursor, 'C2'); assert.equal(state.archiveWars[0].archiveWarId, '30'); assert.equal(state.archiveWars[18].archiveWarId, '12');
  assert.ok(p.calls[1].includes('cursor=C1'));
});
test('rejects unsortable and conflicting archive identities without replacing existing state', () => {
  const c = load(); const state = c.fwaArchiveStartState([]); const p = port({ FIRST: { status: 200, body: page([war(2), { ...war(1), endedAt: 'not-a-date' }], 'C1') } });
  assert.throws(() => c.fwaArchiveLoadLatest(state, p), /invalid archive chronology/); assert.equal(state.archiveWars.length, 0);
  const conflict = port({ FIRST: { status: 200, body: page([war(7), war(7, '#Q0LY', '#P0LY')], null) } }); assert.throws(() => c.fwaArchiveLoadLatest(state, conflict), /conflicting archive identity/);
  const badName = port({ FIRST:{status:200,body:page([{...war(8),clan:{tag:'#P0LY',name:7}}],null)} }); assert.throws(()=>c.fwaArchiveLoadLatest(state,badName),/invalid archive war identity/);
});
test('stale choice selection is rejected while current FWAStats selection remains valid', () => {
  const c = load(), p = port({ FIRST: { status: 200, body: page([war(4)], null) } }); let s = c.fwaArchiveLoadLatest(c.fwaArchiveStartState([{ source: 'fwastats', clanTag: '#P0LY', warNo: 1, opponentTag: '#Q0LY' }]), p);
  const fwa = c.fwaArchiveSelect(s, 'fwastats:#P0LY:1:#Q0LY'); assert.equal(fwa.source, 'fwastats'); assert.equal(fwa.warNo, 1);
  assert.throws(() => c.fwaArchiveSelect(s, 'dusk:#P0LY:999'), /stale selection/);
});
test('roster requires exact archive ID and full proven roster; unavailable, unauthorized and foreign responses fail closed', () => {
  const c = load(), selected = c.fwaArchiveValidateWar_(war(42)); const route = '/api/v1/fwa/wars/42/roster';
  const roster = { status: 'complete', size: 2, players: [{tag:'#P0LY',name:'One',mapPosition:1,townHall:18},{tag:'#Q0LY',name:'Two',mapPosition:null,townHall:null}] };
  const p = port({}, { [route]: { status: 200, body: { apiVersion:'v1', war:war(42), roster } } });
  assert.deepEqual(JSON.parse(JSON.stringify(c.fwaArchiveReadRoster(p, selected))), JSON.parse(JSON.stringify({status:'complete',size:2,players:roster.players,reason:''})));
  for (const reply of [{status:401,body:{}},{status:404,body:{}},{status:200,body:{apiVersion:'v1',war:war(43),roster}},{status:200,body:{apiVersion:'v1',war:{...war(42),opponent:null},roster}},{status:200,body:{apiVersion:'v1',war:war(42),roster:{status:'ambiguous',size:null,players:null}}},{status:200,body:{apiVersion:'v1',war:war(42),roster:{status:'complete',size:3,players:roster.players}}}]) {
    const q = port({}, { [route]: reply }); const expected = reply.body && reply.body.roster && reply.body.roster.status === 'ambiguous' ? 'ambiguous' : 'unavailable'; assert.equal(c.fwaArchiveReadRoster(q, selected).status, expected);
  }
});
test('archive IDs never become mutable FWAStats war numbers', () => {
  const c=load(), state=c.fwaArchiveLoadLatest(c.fwaArchiveStartState([{source:'fwastats',clanTag:'#P0LY',warNo:1,opponentTag:'#Q0LY'}]),port({FIRST:{status:200,body:page([war(1)],null)}}));
  const choice=state.archiveWars[0]; assert.equal(choice.archiveWarId,'1'); assert.equal(choice.warNo,undefined); assert.equal(state.recentFwaStats[0].warNo,1);
});
test('parallel duplicate Load older calls are idempotent and preserve the newer first page', () => {
  const c=load(), p=port({FIRST:{status:200,body:page(Array.from({length:10},(_,i)=>war(20-i)),'C1')},C1:{status:200,body:page([war(11),war(10)],'C2')}});
  const base=c.fwaArchiveLoadLatest(c.fwaArchiveStartState([]),p);
  const left=c.fwaArchiveLoadOlder(base,p), right=c.fwaArchiveLoadOlder(base,p);
  const merged=c.fwaArchiveMerge_(left.archiveWars,right.archiveWars);
  assert.equal(merged.length,11); assert.equal(merged[0].archiveWarId,'20'); assert.equal(merged[10].archiveWarId,'10');
});
test('current API source and OpenAPI expose all authorized guild history plus exact roster statuses', () => {
  const root = process.cwd();
  const spec = JSON.parse(fs.readFileSync(root + '/docs/api/openapi.json','utf8'));
  const impl = fs.readFileSync(root + '/src/services/api/fwaWarArchiveResource.ts','utf8');
  const list = spec.paths['/api/v1/fwa/wars'].get;
  const clanParam = list.parameters.find(p => p.name === 'clanTag');
  assert.equal(clanParam.required, undefined); assert.equal(list.parameters.find(p => p.name === 'limit').schema.maximum, 50);
  assert.match(impl, /const clan = input\.clanTag \? /); assert.match(impl, /buildFwaWarArchiveList/);
  assert.match(impl, /validArchiveGuildScope\(input\.guildIds\)/);
  assert.match(impl, /Never union guilds/);
  const variants=spec.components.schemas.FwaArchiveWarRoster.properties.roster.oneOf;
  const statuses=variants.flatMap(v=>v.properties.status.const?[v.properties.status.const]:v.properties.status.enum).sort();
  assert.deepEqual(statuses,['ambiguous','complete','incomplete','unavailable']);
});
