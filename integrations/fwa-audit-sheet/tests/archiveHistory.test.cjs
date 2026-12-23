const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync(__dirname + '/../FwaArchiveHistory.gs', 'utf8');
function load() { const box = {}; vm.createContext(box); vm.runInContext(source, box); return box; }
const war = (id, tag = '#P0LY', opponent = '#Q0LY', date = null) => ({ warId: String(id), clan: { tag, name: 'Clan' }, opponent: { tag: opponent, name: 'Rival' }, battleStartedAt: date || new Date(Date.UTC(2026,0,1,0,0,0)-Number(id)*86400000).toISOString(), endedAt: new Date(Date.parse(date || new Date(Date.UTC(2026,0,1,0,0,0)-Number(id)*86400000).toISOString()) + 3600000).toISOString(), result: 'win', score: { clanStars: 30, opponentStars: 25, clanDestruction: 90, opponentDestruction: 80 } });
const page = (wars, nextCursor = null) => ({ apiVersion: 'v1', wars, nextCursor });
function port(pages, rosterReplies = {}) { const calls = []; return { calls, get: path => { calls.push(path); if (path.includes('/roster')) return rosterReplies[path] || { status: 404, body: {} }; const u = new URL('https://local' + path), cursor = u.searchParams.get('cursor') || 'FIRST', key = (u.searchParams.get('clanTag') || '') + '|' + cursor; return pages[key] || pages[cursor] || { status: 200, body: page([], null) }; } }; }
const clanQuery = (path, clan) => new URL('https://local' + path).searchParams.get('clanTag') === clan;
const recentRow = (extras = {}) => ({ source:'fwastats', clanTag:'#P0LY', warNo:1, opponentTag:'#Q0LY', ...extras });

test('selected own clan is required; every request is scoped and mixed-clan pages fail atomically', () => {
  const c=load(); assert.throws(()=>c.fwaArchiveStartState([]),/valid own-clan/); assert.equal(c.fwaArchiveStartState([{source:'coc-current',clanTag:'#P0LY',currentWarId:'current-1'}],'#P0LY').recentFwaStats[0].source,'coc-current');
  const p=port({FIRST:{status:200,body:page([war(10),war(9,'#Q0LY','#P0LY')],'C1')}});
  const state=c.fwaArchiveStartState([recentRow(),recentRow({clanTag:'#Q0LY',warNo:2})],'p0ly');
  assert.equal(state.recentFwaStats.length,1); assert.throws(()=>c.fwaArchiveLoadLatest(state,p),/invalid or foreign/);
  assert.equal(state.archiveWars.length,0); assert.equal(state.loaded,false); assert.ok(clanQuery(p.calls[0],'#P0LY')); assert.match(p.calls[0],/limit=10/);
});
test('clan switch resets cursor and selection; stale old-clan roster selection is rejected before transport', () => {
  const c=load(), p=port({FIRST:{status:200,body:page([war(40)],'C1')},'#Q0LY|FIRST':{status:200,body:page([war(30,'#Q0LY','#P0LY')],null)}});
  const old=c.fwaArchiveLoadLatest(c.fwaArchiveStartState([],'#P0LY'),p), selected=old.archiveWars[0]; old.selectedIdentity=selected.identity;
  const next=c.fwaArchiveSwitchClan(old,'#Q0LY',[recentRow({clanTag:'#Q0LY'})]);
  assert.equal(next.nextCursor,null); assert.equal(next.archiveWars.length,0); assert.equal(next.selectedIdentity,null); assert.equal(next.loaded,false);
  const before=p.calls.length; assert.equal(c.fwaArchiveReadRoster(next,selected,p).status,'unavailable'); assert.equal(p.calls.length,before);
  c.fwaArchiveLoadLatest(next,p); assert.ok(clanQuery(p.calls[p.calls.length-1],'#Q0LY'));
});
test('initial combined selection is capped at ten, recent FWAStats stays first, exact overlaps are excluded and unproved alternatives labeled', () => {
  const c=load(), recent=[recentRow({battleStartedAt:'2026-01-01T00:00:00.000Z',endedAt:'2026-01-01T01:00:00.000Z'}),recentRow({warNo:2,opponentTag:'#R0LY'})];
  const wars=[war(20,'#P0LY','#Q0LY','2026-01-01T00:00:00.000Z'),...Array.from({length:12},(_,i)=>war(19-i,'#P0LY',i%2?'#R0LY':'#Q0LY',new Date(Date.parse('2025-12-01T00:00:00Z')-i*86400000).toISOString()))];
  const p=port({FIRST:{status:200,body:page(wars.slice(0,10),'C1')},C1:{status:200,body:page(wars.slice(10),null)}}); const state=c.fwaArchiveLoadLatest(c.fwaArchiveStartState(recent,'#P0LY'),p);
  const view=c.fwaArchiveChoices(state); assert.equal(view.choices.length,10); assert.equal(view.choices[0].source,'fwastats'); assert.equal(view.archiveWars[0].archiveWarId,'19');
  assert.ok(view.archiveWars.every(w=>w.overlapStatus==='unverified-alternative')); assert.equal(view.unverifiedAlternativeCount,8); assert.equal(view.verifiedDistinctCount,2);
  const exact=c.fwaArchiveChoices({...state,recentFwaStats:[recent[0]]}); assert.ok(!exact.archiveWars.some(w=>w.archiveWarId==='20')); assert.equal(exact.choices.length,10);
});
test('known dated recent rows prove distinct archive matchups; archive war IDs never become mutable war numbers', () => {
  const c=load(), recent=[recentRow({battleStartedAt:'2025-11-01T00:00:00.000Z',endedAt:'2025-11-01T01:00:00.000Z'})];
  const state=c.fwaArchiveLoadLatest(c.fwaArchiveStartState(recent,'#P0LY'),port({FIRST:{status:200,body:page([war(2)],null)}}));
  const choices=c.fwaArchiveChoices(state); assert.equal(choices.verifiedDistinctCount,2); assert.equal(choices.archiveWars[0].overlapStatus,'verified-distinct');
  assert.equal(state.archiveWars[0].warNo,undefined); assert.equal(state.recentFwaStats[0].warNo,1);
});
test('Load older reads next distinct page set; duplicate rows do not replace newer canonical matchups', () => {
  const c=load(), p=port({FIRST:{status:200,body:page(Array.from({length:10},(_,i)=>war(30-i,'#P0LY','#Q0LY',new Date(Date.UTC(2025,11,12)-(i)*86400000).toISOString())),'C1')},C1:{status:200,body:page([war(21,'#P0LY','#Q0LY',new Date(Date.UTC(2025,11,3)).toISOString()),...Array.from({length:9},(_,i)=>war(20-i))],'C2')},C2:{status:200,body:page(Array.from({length:9},(_,i)=>war(11-i)),'C3')}});
  let s=c.fwaArchiveLoadLatest(c.fwaArchiveStartState([],'#P0LY'),p); s=c.fwaArchiveLoadOlder(s,p);
  assert.equal(s.lastPageDistinctCount,17); assert.equal(s.archiveWars.length,27); assert.equal(c.fwaArchiveChoices(s).choices.length,20); assert.ok(p.calls.slice(0,2).every(x=>clanQuery(x,'#P0LY')));
  assert.ok(s.nextCursor); assert.equal(c.fwaArchiveChoices(s).pageIncomplete,false);
});
test('duplicate and empty cursor pages are bounded and reported rather than claimed as ten', () => {
  const c=load(), p=port({FIRST:{status:200,body:page(Array.from({length:10},(_,i)=>war(20-i)),'C1')},C1:{status:200,body:page([war(20)],'C2')},C2:{status:200,body:page([],'C3')},C3:{status:200,body:page([war(9)],'C4')}});
  let s=c.fwaArchiveLoadLatest(c.fwaArchiveStartState([],'#P0LY'),p); s=c.fwaArchiveLoadOlder(s,p);
  assert.equal(s.pagesRead,3); assert.equal(s.lastPageDistinctCount,1); assert.equal(s.archiveWars.length,11); assert.equal(s.nextCursor,'C4'); assert.equal(c.fwaArchiveChoices(s).pageIncomplete,true);
});
test('rejects unsortable, foreign, and conflicting archive identities without mutating prior state', () => {
  const c=load(), state=c.fwaArchiveStartState([],'#P0LY');
  for (const rows of [[{...war(1),endedAt:'bad'}],[war(1,'#Q0LY','#P0LY')],[war(7),war(7,'#Q0LY','#P0LY')]]) {
    const p=port({FIRST:{status:200,body:page(rows,'C1')}}); assert.throws(()=>c.fwaArchiveLoadLatest(state,p)); assert.equal(state.archiveWars.length,0); assert.equal(state.loaded,false);
  }
});
test('stale and forged roster options fail before transport; exact selected archive roster proves sequence and unique positions', () => {
  const c=load(), state=c.fwaArchiveLoadLatest(c.fwaArchiveStartState([],'#P0LY'),port({FIRST:{status:200,body:page([war(42)],null)}})), selected=state.archiveWars[0], route='/api/v1/fwa/wars/42/roster'; state.selectedIdentity=selected.identity;
  const roster={status:'complete',size:2,players:[{tag:'#P0LY',name:'One',mapPosition:1,townHall:18},{tag:'#R0LY',name:'Two',mapPosition:null,townHall:null}]};
  const replies={ [route]:{status:200,body:{apiVersion:'v1',war:war(42),roster}} }, p=port({},replies);
  const forged=[{...selected,archiveWarId:'43'},{...selected,clanTag:'#Q0LY'},{...selected,opponentTag:'#R0LY'},{...selected,endedAt:'2026-01-02T00:00:00.000Z'}];
  forged.forEach(f=>assert.equal(c.fwaArchiveReadRoster(state,f,p).status,'unavailable')); assert.equal(p.calls.length,0);
  assert.equal(c.fwaArchiveReadRoster(state,selected,p).status,'complete'); assert.equal(p.calls.length,1);
  const mismatch=port({}, {[route]:{status:200,body:{apiVersion:'v1',war:{...war(42),endedAt:'2026-01-03T00:00:00.000Z'},roster}}});
  assert.equal(c.fwaArchiveReadRoster(state,selected,mismatch).status,'unavailable');
  const duplicate={status:'complete',size:2,players:[roster.players[0],{...roster.players[1],mapPosition:1}]};
  const dup=port({}, {[route]:{status:200,body:{apiVersion:'v1',war:war(42),roster:duplicate}}}); assert.equal(c.fwaArchiveReadRoster(state,selected,dup).status,'unavailable');
});
test('roster unavailable, unauthorized, and explicit evidence statuses remain distinct', () => {
  const c=load(), state=c.fwaArchiveLoadLatest(c.fwaArchiveStartState([],'#P0LY'),port({FIRST:{status:200,body:page([war(42)],null)}})), selected=state.archiveWars[0], route='/api/v1/fwa/wars/42/roster'; state.selectedIdentity=selected.identity;
  for(const status of ['unavailable','incomplete','ambiguous']) { const p=port({}, {[route]:{status:200,body:{apiVersion:'v1',war:war(42),roster:{status,size:null,players:null}}}}); assert.equal(c.fwaArchiveReadRoster(state,selected,p).status,status); }
  for(const reply of [{status:401,body:{}},{status:404,body:{}}]) assert.equal(c.fwaArchiveReadRoster(state,selected,port({}, {[route]:reply})).status,'unavailable');
});
test('page failure leaves recent FWAStats state usable and concurrent older reads merge idempotently', () => {
  const c=load(), recent=[recentRow()], base=c.fwaArchiveStartState(recent,'#P0LY');
  assert.throws(()=>c.fwaArchiveLoadLatest(base,port({FIRST:{status:503,body:{}}})),/unavailable/); assert.equal(base.recentFwaStats.length,1); assert.equal(base.loaded,false);
  const p=port({FIRST:{status:200,body:page(Array.from({length:10},(_,i)=>war(20-i)),'C1')},C1:{status:200,body:page([war(10)],'C2')}}), loaded=c.fwaArchiveLoadLatest(base,p), left=c.fwaArchiveLoadOlder(loaded,p), right=c.fwaArchiveLoadOlder(loaded,p);
  assert.equal(c.fwaArchiveMerge_(left.archiveWars,right.archiveWars).length,11);
});
test('current Dusk API source and OpenAPI expose authorized guild scope and exact roster statuses', () => {
  const root=process.cwd(), spec=JSON.parse(fs.readFileSync(root+'/docs/api/openapi.json','utf8')), impl=fs.readFileSync(root+'/src/services/api/fwaWarArchiveResource.ts','utf8');
  const list=spec.paths['/api/v1/fwa/wars'].get, clanParam=list.parameters.find(p=>p.name==='clanTag'); assert.equal(clanParam.required,undefined); assert.equal(list.parameters.find(p=>p.name==='limit').schema.maximum,50);
  assert.match(impl,/const clan = input\.clanTag \? /); assert.match(impl,/buildFwaWarArchiveList/); assert.match(impl,/validArchiveGuildScope\(input\.guildIds\)/); assert.match(impl,/Never union guilds/);
  const variants=spec.components.schemas.FwaArchiveWarRoster.properties.roster.oneOf, statuses=variants.flatMap(v=>v.properties.status.const?[v.properties.status.const]:v.properties.status.enum).sort(); assert.deepEqual(statuses,['ambiguous','complete','incomplete','unavailable']);
});

test('Load older reveals the next ten combined choices and a second click reveals ten more', () => {
  const c=load(), p=port({FIRST:{status:200,body:page(Array.from({length:10},(_,i)=>war(50-i,'#P0LY','#Q0LY',new Date(Date.UTC(2026,0,1)-i*86400000).toISOString())),'C1')},C1:{status:200,body:page(Array.from({length:10},(_,i)=>war(40-i,'#P0LY','#Q0LY',new Date(Date.UTC(2025,11,22)-(i)*86400000).toISOString())),'C2')},C2:{status:200,body:page(Array.from({length:10},(_,i)=>war(30-i,'#P0LY','#Q0LY',new Date(Date.UTC(2025,11,12)-(i)*86400000).toISOString())),null)}});
  let s=c.fwaArchiveLoadLatest(c.fwaArchiveStartState([],'#P0LY'),p);
  assert.equal(c.fwaArchiveChoices(s).choices.length,10);
  s=c.fwaArchiveLoadOlder(s,p); assert.equal(c.fwaArchiveChoices(s).choices.length,20); assert.equal(c.fwaArchiveChoices(s).choices[19].archiveWarId,'31');
  s=c.fwaArchiveLoadOlder(s,p); assert.equal(c.fwaArchiveChoices(s).choices.length,30); assert.equal(c.fwaArchiveChoices(s).choices[29].archiveWarId,'21');
});
test('Load older reveals a buffered tail after repeated canonical rows and rejects hidden selection', () => {
  const c=load(), rows=[];
  for(let i=0;i<5;i++){ const d=new Date(Date.UTC(2026,0,1)-i*86400000).toISOString(); rows.push(war(70-i,'#P0LY','#Q0LY',d),war(60-i,'#P0LY','#Q0LY',d)); }
  const p=port({FIRST:{status:200,body:page(rows,'C1')},C1:{status:200,body:page(Array.from({length:6},(_,i)=>war(50-i,'#P0LY','#R0LY',new Date(Date.UTC(2025,11,27)-i*86400000).toISOString())),null)}});
  const s=c.fwaArchiveLoadLatest(c.fwaArchiveStartState([],'#P0LY'),p);
  assert.equal(s.archiveWars.length,11); assert.equal(s.nextCursor,null); assert.equal(c.fwaArchiveChoices(s).choices.length,10);
  const hidden=s.archiveWars.find(w=>!c.fwaArchiveChoices(s).choices.some(x=>x.identity===w.identity));
  assert.ok(hidden); assert.throws(()=>c.fwaArchiveSelect(s,hidden.identity),/stale selection/);
  const visible=c.fwaArchiveChoices(s).choices.map(x=>x.identity), more=c.fwaArchiveLoadOlder(s,port({}));
  assert.equal(c.fwaArchiveChoices(more).choices.length,11); assert.ok(visible.every(id=>c.fwaArchiveChoices(more).choices.some(x=>x.identity===id)));
});
test('Load older consumes duplicate/overlap buffer before cursor pages, then reveals only actual distinct choices', () => {
  const c=load(), recent=[recentRow({battleStartedAt:'2026-01-01T00:00:00.000Z',endedAt:'2026-01-01T01:00:00.000Z'})];
  const overlap=war(80,'#P0LY','#Q0LY','2026-01-01T00:00:00.000Z');
  const p=port({FIRST:{status:200,body:page([overlap,...Array.from({length:9},(_,i)=>war(79-i))],'C1')},C1:{status:200,body:page([overlap,...Array.from({length:9},(_,i)=>war(69-i))],'C2')},C2:{status:200,body:page([],'C3')},C3:{status:200,body:page([war(59)],null)}});
  let s=c.fwaArchiveLoadLatest(c.fwaArchiveStartState(recent,'#P0LY'),p); assert.equal(c.fwaArchiveChoices(s).choices.length,10);
  s=c.fwaArchiveLoadOlder(s,p); const view=c.fwaArchiveChoices(s);
  assert.equal(view.choices.length,20); assert.equal(view.verifiedDistinctCount,20); assert.equal(view.unverifiedAlternativeCount,0);
  assert.equal(view.hasOlder,false); assert.equal(s.nextCursor,null); assert.ok(p.calls.slice(0,4).every(path=>clanQuery(path,'#P0LY')));
});
