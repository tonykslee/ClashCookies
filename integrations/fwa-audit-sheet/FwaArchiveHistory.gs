/** Offline consumer adapter for Dusk's private FWA archive API. No auth/transport is embedded here. */
var FWA_ARCHIVE_HISTORY = Object.freeze({ pageSize: 10, apiVersion: 'v1' });

function fwaArchiveStartState(recentFwaStats) {
  return { recentFwaStats: Array.isArray(recentFwaStats) ? recentFwaStats.slice() : [], archiveWars: [], nextCursor: null,
    loaded: false, visibleArchiveCount: 10, cursorTrail: [], selectedIdentity: null };
}

/** Initial load is the newest page across all authorized guild-scoped clans. */
function fwaArchiveLoadLatest(state, readOnlyTransport) {
  if (!state || state.loaded) throw new Error('archive state already initialized');
  var page = fwaArchiveRequestPage_(readOnlyTransport, null);
  var wars = fwaArchiveValidatePage_(page);
  return Object.assign({}, state, { archiveWars: wars, nextCursor: page.nextCursor, loaded: true, cursorTrail: [] });
}

/** Explicit Load older action: one opaque cursor, one page of ten; no total-history cap. */
function fwaArchiveLoadOlder(state, readOnlyTransport) {
  if (!state || !state.loaded) throw new Error('load latest archive page first');
  if (!state.nextCursor) return state;
  if (state.cursorTrail.indexOf(state.nextCursor) >= 0) throw new Error('archive cursor repeated; refusing a pagination loop');
  var cursor = state.nextCursor;
  var page = fwaArchiveRequestPage_(readOnlyTransport, cursor);
  var incoming = fwaArchiveValidatePage_(page);
  var merged = fwaArchiveMerge_(state.archiveWars, incoming);
  return Object.assign({}, state, { archiveWars: merged, nextCursor: page.nextCursor,
    visibleArchiveCount: state.visibleArchiveCount + (merged.length - state.archiveWars.length), cursorTrail: state.cursorTrail.concat([cursor]) });
}

function fwaArchiveRequestPage_(transport, cursor) {
  if (!transport || typeof transport.get !== 'function') throw new Error('authorized read-only transport port required');
  var path = '/api/v1/fwa/wars?limit=' + FWA_ARCHIVE_HISTORY.pageSize + (cursor ? '&cursor=' + encodeURIComponent(cursor) : '');
  var reply = transport.get(path);
  if (!reply || reply.status !== 200) throw new Error('archive page unavailable (HTTP ' + (reply && reply.status || 'unknown') + ')');
  var body = reply.body;
  if (!body || body.apiVersion !== 'v1' || !Array.isArray(body.wars) || body.wars.length > 10 ||
      !(body.nextCursor === null || (typeof body.nextCursor === 'string' && body.nextCursor.length > 0 && body.nextCursor.length <= 512))) {
    throw new Error('invalid archive page response');
  }
  return body;
}

function fwaArchiveValidatePage_(page) {
  var rows = page.wars.map(fwaArchiveValidateWar_);
  return fwaArchiveMerge_([], rows);
}
function fwaArchiveValidateWar_(war) {
  if (!war || !/^[1-9][0-9]{0,9}$/.test(String(war.warId)) || Number(war.warId) > 2147483647 || !war.clan || !fwaArchiveTag_(war.clan.tag) || !fwaArchiveName_(war.clan.name) || !war.opponent || !fwaArchiveTag_(war.opponent.tag) || !fwaArchiveName_(war.opponent.name) || war.clan.tag === war.opponent.tag) throw new Error('invalid archive war identity');
  if (!fwaArchiveDate_(war.battleStartedAt) || !fwaArchiveDate_(war.endedAt) || Date.parse(war.endedAt) <= Date.parse(war.battleStartedAt)) throw new Error('invalid archive chronology; cannot sort war history');
  if (!(war.result === null || war.result === 'win' || war.result === 'loss' || war.result === 'draw')) throw new Error('invalid archive result');
  var score = war.score;
  if (!score || !fwaArchiveScore_(score.clanStars, 150, true) || !fwaArchiveScore_(score.opponentStars, 150, true) || !fwaArchiveScore_(score.clanDestruction, 100, false) || !fwaArchiveScore_(score.opponentDestruction, 100, false)) throw new Error('invalid archive score');
  return { archiveWarId: String(war.warId), clanTag: war.clan.tag, clanName: war.clan.name, opponentTag: war.opponent.tag,
    opponentName: war.opponent.name, battleStartedAt: war.battleStartedAt, endedAt: war.endedAt, result: war.result, score: war.score,
    source: 'dusk-archive', identity: fwaArchiveIdentity_(war) };
}
function fwaArchiveMerge_(existing, incoming) {
  var byId = Object.create(null), rows = existing.slice();
  rows.forEach(function(row) { byId[row.archiveWarId] = row; });
  incoming.forEach(function(row) {
    var prior = byId[row.archiveWarId];
    if (prior) {
      if (prior.identity !== row.identity) throw new Error('conflicting archive identity for stable war ID');
      // Exact duplicate pages are idempotent; retain the first accepted representation.
      return;
    }
    byId[row.archiveWarId] = row; rows.push(row);
  });
  rows.sort(function(a, b) { return Date.parse(b.endedAt) - Date.parse(a.endedAt) || Number(b.archiveWarId) - Number(a.archiveWarId); });
  return rows;
}
function fwaArchiveChoices(state) {
  return { recentFwaStats: state.recentFwaStats.slice(), archiveWars: state.archiveWars.slice(0, state.visibleArchiveCount),
    hasOlder: !!state.nextCursor };
}
function fwaArchiveSelect(state, identity) {
  var found = state.recentFwaStats.find(function(row) { return fwaArchiveFwaStatsIdentity_(row) === identity; });
  if (found) { state.selectedIdentity = identity; return found; }
  found = state.archiveWars.find(function(row) { return row.identity === identity; });
  if (!found) throw new Error('stale selection; refresh and select a current war option');
  state.selectedIdentity = identity;
  return found;
}

/** Exact archived own-clan roster lookup. Never maps stable archive IDs to FWAStats warNo. */
function fwaArchiveReadRoster(transport, selected) {
  if (!selected || selected.source !== 'dusk-archive' || !selected.archiveWarId || !fwaArchiveTag_(selected.clanTag)) return { status: 'unavailable', size: null, players: null, reason: 'invalid archive selection' };
  var reply;
  try { reply = transport.get('/api/v1/fwa/wars/' + encodeURIComponent(selected.archiveWarId) + '/roster'); }
  catch (err) { return { status: 'unavailable', size: null, players: null, reason: 'archive roster request failed' }; }
  if (!reply || reply.status !== 200 || !reply.body || reply.body.apiVersion !== 'v1') return { status: 'unavailable', size: null, players: null, reason: 'archive roster unavailable or unauthorized' };
  var body = reply.body, war = body.war, roster = body.roster;
  if (!war || String(war.warId) !== selected.archiveWarId || !war.clan || war.clan.tag !== selected.clanTag || !war.opponent || war.opponent.tag !== selected.opponentTag ||
      war.battleStartedAt !== selected.battleStartedAt || war.endedAt !== selected.endedAt) return { status: 'unavailable', size: null, players: null, reason: 'archive roster identity mismatch' };
  if (!roster || roster.status !== 'complete') {
    var status = roster && ['unavailable', 'incomplete', 'ambiguous'].indexOf(roster.status) >= 0 ? roster.status : 'unavailable';
    return { status: status, size: null, players: null, reason: 'historical roster evidence is ' + status };
  }
  if (!Number.isInteger(roster.size) || roster.size < 1 || roster.size > 50 || !Array.isArray(roster.players) || roster.players.length !== roster.size) return { status: 'unavailable', size: null, players: null, reason: 'complete roster size proof is inconsistent' };
  var seen = Object.create(null);
  for (var i = 0; i < roster.players.length; i++) {
    var p = roster.players[i];
    if (!p || !fwaArchiveTag_(p.tag) || seen[p.tag] || !(p.name === null || typeof p.name === 'string' && p.name.length <= 80) || !(p.mapPosition === null || (Number.isInteger(p.mapPosition) && p.mapPosition > 0 && p.mapPosition <= roster.size)) || !(p.townHall === null || (Number.isInteger(p.townHall) && p.townHall > 0 && p.townHall <= 99))) return { status: 'unavailable', size: null, players: null, reason: 'historical roster contents failed validation' };
    seen[p.tag] = true;
  }
  return { status: 'complete', size: roster.size, players: roster.players.slice(), reason: '' };
}
function fwaArchiveIdentity_(war) { return String(war.warId) + '|' + war.clan.tag + '|' + war.opponent.tag + '|' + war.battleStartedAt; }
function fwaArchiveFwaStatsIdentity_(row) { return row && row.source === 'fwastats' ? 'fwastats:' + row.clanTag + ':' + row.warNo + ':' + row.opponentTag : ''; }
function fwaArchiveName_(value) { return value === null || (typeof value === 'string' && value.length <= 80); }
function fwaArchiveDate_(value) { return typeof value === 'string' && !isNaN(Date.parse(value)); }
function fwaArchiveTag_(tag) { return typeof tag === 'string' && /^#[PYLQGRJCUV0289]{4,15}$/.test(tag); }
function fwaArchiveScore_(n, max, integer) { return n === null || (typeof n === 'number' && isFinite(n) && n >= 0 && n <= max && (!integer || Math.floor(n) === n)); }
