/** Offline consumer adapter for the private Dusk archive API. No auth/transport is embedded. */
var FWA_ARCHIVE_HISTORY = Object.freeze({ pageSize: 10, maxPagesPerAction: 3, apiVersion: 'v1' });
function fwaArchiveNormalizeClanTag(value) {
  var tag = String(value || '').trim().toUpperCase().replace(/^#?/, '#');
  if (!/^#[PYLQGRJCUV0289]{4,15}$/.test(tag)) throw new Error('select one valid own-clan tag');
  return tag;
}
function fwaArchiveStartState(recentFwaStats, clanTag) {
  var tag = fwaArchiveNormalizeClanTag(clanTag);
  var recent = (Array.isArray(recentFwaStats) ? recentFwaStats : []).filter(function(row) { try { return row && ['fwastats','coc','coc-current'].indexOf(row.source) >= 0 && fwaArchiveNormalizeClanTag(row.clanTag) === tag; } catch (e) { return false; } }).slice(0, 3);
  return { clanTag: tag, recentFwaStats: recent, archiveWars: [], nextCursor: null, loaded: false, cursorTrail: [], selectedIdentity: null, visibleChoiceLimit: 10, revision: 1 };
}
function fwaArchiveSwitchClan(state, nextTag, recentFwaStats) {
  var tag = fwaArchiveNormalizeClanTag(nextTag);
  if (state && state.clanTag === tag) return state;
  var fresh = fwaArchiveStartState(recentFwaStats, tag); fresh.revision = (state && state.revision || 0) + 1; return fresh;
}
function fwaArchiveLoadLatest(state, port) {
  if (!state || !state.clanTag || state.loaded) throw new Error('fresh selected-clan state required');
  return fwaArchiveReadPages_(state, port, true, state.visibleChoiceLimit || FWA_ARCHIVE_HISTORY.pageSize);
}
function fwaArchiveLoadOlder(state, port) {
  if (!state || !state.loaded) throw new Error('load latest archive page first');
  var next = Object.assign({}, state, { visibleChoiceLimit: (state.visibleChoiceLimit || 10) + FWA_ARCHIVE_HISTORY.pageSize });
  if (!state.nextCursor) return Object.assign(next, { lastPageDistinctCount: 0, pagesRead: 0 });
  return fwaArchiveReadPages_(next, port, false, next.visibleChoiceLimit);
}
function fwaArchiveReadPages_(state, port, latest, targetChoiceCount) {
  var cursor = latest ? null : state.nextCursor, trail = state.cursorTrail.slice(), rows = latest ? [] : state.archiveWars.slice();
  var startCount = rows.length, calls = 0, cursorSeen = Object.create(null);
  trail.forEach(function(c) { cursorSeen[c] = true; });
  while (calls < FWA_ARCHIVE_HISTORY.maxPagesPerAction && fwaArchiveChoiceCandidates_(Object.assign({}, state, { archiveWars: rows })).length < targetChoiceCount) {
    if (cursor && cursorSeen[cursor]) throw new Error('archive cursor repeated; refusing pagination loop');
    var page = fwaArchiveRequestPage_(port, state.clanTag, cursor); calls++;
    if (cursor) { trail.push(cursor); cursorSeen[cursor] = true; }
    var incoming = fwaArchiveValidatePage_(page, state.clanTag);
    rows = fwaArchiveMerge_(rows, incoming);
    cursor = page.nextCursor;
    if (!cursor) break;
  }
  return Object.assign({}, state, { archiveWars: rows, nextCursor: cursor, loaded: true, cursorTrail: trail,
    lastPageDistinctCount: rows.length - startCount, pagesRead: calls });
}
function fwaArchiveRequestPage_(port, clanTag, cursor) {
  if (!port || typeof port.get !== 'function') throw new Error('authorized read-only transport port required');
  var path = '/api/v1/fwa/wars?clanTag=' + encodeURIComponent(clanTag) + '&limit=' + FWA_ARCHIVE_HISTORY.pageSize + (cursor ? '&cursor=' + encodeURIComponent(cursor) : '');
  var reply = port.get(path);
  if (!reply || reply.status !== 200) throw new Error('archive page unavailable (HTTP ' + (reply && reply.status || 'unknown') + ')');
  var body = reply.body;
  if (!body || body.apiVersion !== 'v1' || !Array.isArray(body.wars) || body.wars.length > 10 || !(body.nextCursor === null || (typeof body.nextCursor === 'string' && body.nextCursor.length > 0 && body.nextCursor.length <= 512))) throw new Error('invalid archive page response');
  return body;
}
function fwaArchiveValidatePage_(page, selectedClan) {
  var rows = page.wars.map(function(w) { return fwaArchiveValidateWar_(w, selectedClan); });
  return fwaArchiveMerge_([], rows);
}
function fwaArchiveValidateWar_(w, selectedClan) {
  if (!w || !/^[1-9][0-9]{0,9}$/.test(String(w.warId)) || Number(w.warId) > 2147483647 || !w.clan || !fwaArchiveTag_(w.clan.tag) || w.clan.tag !== selectedClan || !fwaArchiveName_(w.clan.name) || !w.opponent || !fwaArchiveTag_(w.opponent.tag) || !fwaArchiveName_(w.opponent.name) || w.clan.tag === w.opponent.tag) throw new Error('invalid or foreign archive war identity');
  if (!fwaArchiveDate_(w.battleStartedAt) || !fwaArchiveDate_(w.endedAt) || Date.parse(w.endedAt) <= Date.parse(w.battleStartedAt)) throw new Error('invalid archive chronology; cannot sort');
  if (!(w.result === null || w.result === 'win' || w.result === 'loss' || w.result === 'draw')) throw new Error('invalid archive result');
  var s = w.score;
  if (!s || !fwaArchiveScore_(s.clanStars,150,true) || !fwaArchiveScore_(s.opponentStars,150,true) || !fwaArchiveScore_(s.clanDestruction,100,false) || !fwaArchiveScore_(s.opponentDestruction,100,false)) throw new Error('invalid archive score');
  return { archiveWarId:String(w.warId), clanTag:w.clan.tag, clanName:w.clan.name, opponentTag:w.opponent.tag, opponentName:w.opponent.name,
    battleStartedAt:w.battleStartedAt, endedAt:w.endedAt, result:w.result, score:w.score, source:'dusk-archive', identity:fwaArchiveIdentity_(w), matchupIdentity:fwaArchiveMatchupIdentity_(w), overlapStatus:'unverified' };
}
function fwaArchiveMerge_(existing, incoming) {
  var ids=Object.create(null), matchups=Object.create(null), rows=existing.slice();
  rows.forEach(function(r) { ids[r.archiveWarId]=r; matchups[r.matchupIdentity]=r; });
  incoming.forEach(function(r) {
    if (ids[r.archiveWarId]) { if(ids[r.archiveWarId].identity!==r.identity) throw new Error('conflicting archive identity for stable war ID'); return; }
    if (matchups[r.matchupIdentity]) { if(Date.parse(r.endedAt)>Date.parse(matchups[r.matchupIdentity].endedAt)) throw new Error('older/duplicate matchup would replace a newer canonical row'); return; }
    ids[r.archiveWarId]=r; matchups[r.matchupIdentity]=r; rows.push(r);
  });
  rows.sort(function(a,b){ return Date.parse(b.endedAt)-Date.parse(a.endedAt)||Number(b.archiveWarId)-Number(a.archiveWarId); }); return rows;
}
function fwaArchiveChoiceCandidates_(state) {
  var recent=state.recentFwaStats.slice(0,3), archive=[];
  state.archiveWars.forEach(function(w) {
    var exact=recent.some(function(r){ return r.clanTag===w.clanTag && r.opponentTag===w.opponentTag && r.battleStartedAt===w.battleStartedAt && r.endedAt===w.endedAt; });
    if (exact) return;
    var canProveDistinct=recent.every(function(r){ return fwaArchiveDate_(r.battleStartedAt) && fwaArchiveDate_(r.endedAt) && fwaArchiveTag_(r.opponentTag); });
    archive.push(Object.assign({},w,{overlapStatus:canProveDistinct?'verified-distinct':'unverified-alternative'}));
  });
  return recent.concat(archive);
}
function fwaArchiveChoices(state) {
  var candidates=fwaArchiveChoiceCandidates_(state), limit=state.visibleChoiceLimit||FWA_ARCHIVE_HISTORY.pageSize, choices=candidates.slice(0,limit);
  var recent=choices.filter(function(r){return r.source!=='dusk-archive';}), archive=choices.filter(function(r){return r.source==='dusk-archive';});
  var verified=recent.length+archive.filter(function(w){return w.overlapStatus==='verified-distinct';}).length;
  return { clanTag:state.clanTag, recentFwaStats:recent, archiveWars:archive, choices:choices,
    verifiedDistinctCount:verified, unverifiedAlternativeCount:archive.filter(function(w){return w.overlapStatus==='unverified-alternative';}).length,
    hasOlder:candidates.length>choices.length||!!state.nextCursor, lastPageDistinctCount:state.lastPageDistinctCount||0,
    pageIncomplete:!!state.nextCursor && (state.lastPageDistinctCount||0)<10 };
}
function fwaArchiveSelect(state, identity) {
  var found=fwaArchiveChoices(state).choices.find(function(r){return r.source!=='dusk-archive'&&fwaArchiveFwaStatsIdentity_(r)===identity;});
  if(found){state.selectedIdentity=identity;return found;}
  found=fwaArchiveChoices(state).choices.find(function(r){return r.source==='dusk-archive'&&r.identity===identity&&r.clanTag===state.clanTag;});
  if(!found) throw new Error('stale selection; refresh this clan and select a current option'); state.selectedIdentity=identity; return found;
}
function fwaArchiveReadRoster(state, selected, port) {
  if(!state||!selected||selected.source!=='dusk-archive'||selected.clanTag!==state.clanTag||state.selectedIdentity!==selected.identity) return fwaArchiveUnavailable_('invalid, stale, or foreign archive selection');
  var offered=fwaArchiveChoices(state).choices.some(function(r){return r.source==='dusk-archive'&&r.identity===selected.identity;});
  if(!offered) return fwaArchiveUnavailable_('archive selection is hidden or stale');
  var current=state.archiveWars.find(function(r){return r.identity===selected.identity&&r.archiveWarId===selected.archiveWarId&&r.clanTag===state.clanTag;});
  if(!current||current.opponentTag!==selected.opponentTag||current.battleStartedAt!==selected.battleStartedAt||current.endedAt!==selected.endedAt) return fwaArchiveUnavailable_('stale or forged archive selection');
  var reply; try { reply=port.get('/api/v1/fwa/wars/'+encodeURIComponent(current.archiveWarId)+'/roster'); } catch(err){ return fwaArchiveUnavailable_('archive roster request failed'); }
  if(!reply||reply.status!==200||!reply.body||reply.body.apiVersion!=='v1') return fwaArchiveUnavailable_('archive roster unavailable or unauthorized');
  var war=reply.body.war, roster=reply.body.roster;
  if(!war||String(war.warId)!==current.archiveWarId||!war.clan||war.clan.tag!==state.clanTag||!war.opponent||war.opponent.tag!==current.opponentTag||war.battleStartedAt!==current.battleStartedAt||war.endedAt!==current.endedAt) return fwaArchiveUnavailable_('archive roster identity/sequence mismatch');
  if(!roster||roster.status!=='complete') { var status=roster&&['unavailable','incomplete','ambiguous'].indexOf(roster.status)>=0?roster.status:'unavailable'; return {status:status,size:null,players:null,reason:'historical roster evidence is '+status}; }
  if(!Number.isInteger(roster.size)||roster.size<1||roster.size>50||!Array.isArray(roster.players)||roster.players.length!==roster.size) return fwaArchiveUnavailable_('roster size proof is inconsistent');
  var tags=Object.create(null), positions=Object.create(null);
  for(var i=0;i<roster.players.length;i++){var p=roster.players[i]; if(!p||!fwaArchiveTag_(p.tag)||tags[p.tag]||!fwaArchiveName_(p.name)||!(p.mapPosition===null||(Number.isInteger(p.mapPosition)&&p.mapPosition>0&&p.mapPosition<=roster.size))||!(p.townHall===null||(Number.isInteger(p.townHall)&&p.townHall>0&&p.townHall<=99))) return fwaArchiveUnavailable_('historical roster contents failed validation'); if(p.mapPosition!==null&&positions[p.mapPosition]) return fwaArchiveUnavailable_('duplicate historical positions are ambiguous'); tags[p.tag]=true; if(p.mapPosition!==null) positions[p.mapPosition]=true; }
  return {status:'complete',size:roster.size,players:roster.players.slice(),reason:''};
}
function fwaArchiveUnavailable_(reason){return {status:'unavailable',size:null,players:null,reason:reason};}
function fwaArchiveIdentity_(w){return String(w.warId)+'|'+w.clan.tag+'|'+w.opponent.tag+'|'+w.battleStartedAt+'|'+w.endedAt;}
function fwaArchiveMatchupIdentity_(w){return w.clan.tag+'|'+w.opponent.tag+'|'+w.battleStartedAt+'|'+w.endedAt;}
function fwaArchiveFwaStatsIdentity_(r){if(!r||!r.source)return ''; if(r.source==='fwastats')return 'fwastats:'+r.clanTag+':'+r.warNo+':'+r.opponentTag; if(r.source==='coc'||r.source==='coc-current')return 'coc:'+r.clanTag+':'+(r.currentWarId||r.warId||r.battleStartedAt||'unidentified'); return '';}
function fwaArchiveName_(v){return v===null||(typeof v==='string'&&v.length<=80);}
function fwaArchiveDate_(v){return typeof v==='string'&&!isNaN(Date.parse(v));}
function fwaArchiveTag_(v){return typeof v==='string'&&/^#[PYLQGRJCUV0289]{4,15}$/.test(v);}
function fwaArchiveScore_(n,max,int){return n===null||(typeof n==='number'&&isFinite(n)&&n>=0&&n<=max&&(!int||Math.floor(n)===n));}
