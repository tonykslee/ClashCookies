/**
 * Optional signed-in layer over Weight Lab: linked accounts and saved history from this site's own API.
 * With accounts off, or signed out, nothing about a village leaves the browser.
 */
import { accountsEnabled } from './account-config.mjs';
import { sortAccounts } from './measurement.mjs';

const CALCULATOR_VERSION = 'weights-2026-11-23';
const SECTIONS = ['buildings', 'traps', 'units', 'siege_machines', 'heroes', 'spells', 'pets', 'equipment'];
const FIELDS = ['data', 'lvl', 'cnt', 'timer', 'extra', 'village'];
const ACCOUNT_URL = 'https://duskhq.xyz/account';

const $ = (s) => document.querySelector(s);
const el = (tag, cls, ...kids) => { const n = document.createElement(tag); if (cls) n.className = cls; n.append(...kids); return n; };
const num = (v) => new Intl.NumberFormat('en-US').format(v);
const date = (v, options) => new Date(v).toLocaleDateString([], options ?? { dateStyle: 'medium' });
const day = (v) => date(v, { month: 'short', day: 'numeric' });

let accounts = [], selected = null, entries = [], signedIn = false, check = null;
let lab = { exportText: '', townHall: null, measured: null, measurementMode: null, goal: null };
/** snapshot is the saved entry currently on screen; it is shown, never saved again. */
let snapshot = null, exportKey = null, savedSignature = null, timer = null, view = 0, filling = false;

async function call(path, options) {
  const response = await fetch(path, { credentials: 'same-origin', headers: { Accept: 'application/json', ...options?.headers }, ...(options ? { method: options.method, body: options.body } : {}) });
  if (response.status === 401) { signedOut('Your sign-in ended. Sign in again to see your history.'); return null; }
  return { status: response.status, body: await response.json().catch(() => ({})) };
}

function note(text, bad = false) {
  const node = $('#account-note'); node.textContent = text; node.hidden = !text; node.classList.toggle('bad', bad);
}
function status(text, bad = false) {
  const node = $('#save-message'); node.textContent = text; node.classList.toggle('bad', bad);
}
const idleStatus = 'Adding your weight saves this to your history. Saved entries also improve the estimate, without your name or tag. You can ask us to leave yours out.';
const account = () => accounts.find((a) => a.playerTag === selected);
const label = (a) => a.playerName ?? a.playerTag;

const UNVERIFIED = {
  storage_reading: 'This was saved as one storage reading, so it was multiplied by 5 and not checked.',
  unsupported_town_hall: 'The check only covers Town Hall 15, 17 and 18 so far.',
  unknown_levels: 'This village has upgrades the check does not know yet.',
  too_far: 'It is more than 2,000 away from what this village export suggests.',
  export_too_old: 'This export is more than 30 days old. Paste a new one.',
  town_hall_changed: 'Your Town Hall has changed since this export. Paste a new one.',
  relinked: 'This account was unlinked or moved since you saved it. Paste a new export.',
};
/** The server's check of the newest saved export; the page never works it out itself. */
function renderCheck() {
  const node = $('#weight-check');
  node.hidden = !signedIn || !check;
  if (node.hidden) return;
  const verified = check.status === 'verified';
  node.classList.toggle('verified', verified);
  const about = el('button', 'info', 'i'), bubble = el('span', 'bubble', verified
    ? `It is within 2,000 of what your newest saved village export suggests. This is an estimate-based check, not a game reading. /accounts in Discord shows it to you until ${date(check.expiresAt)}.`
    : `${UNVERIFIED[check.reason] ?? 'It could not be checked.'} It is still saved to your history.`);
  about.type = 'button'; about.setAttribute('aria-label', 'About this check'); about.setAttribute('aria-expanded', 'false');
  bubble.id = 'weight-check-about'; about.setAttribute('aria-describedby', bubble.id);
  about.addEventListener('click', () => about.setAttribute('aria-expanded', String(about.getAttribute('aria-expanded') !== 'true')));
  node.replaceChildren(el('strong', '', `${verified ? 'Verified' : 'Unverified'} war weight: ${num(check.measuredWeight)}`), about, bubble);
}

const closeAbout = () => $('#weight-check .info')?.setAttribute('aria-expanded', 'false');
document.addEventListener('keydown', (event) => { if (event.key === 'Escape') closeAbout(); });
document.addEventListener('click', (event) => { if (!event.target.closest?.('#weight-check')) closeAbout(); });

/** Read only the tag and the fields the calculator uses, so nothing else is ever uploaded. */
function reduced(text) {
  let raw;
  try { raw = JSON.parse(text.replace(/^\uFEFF/, '').trim()); } catch { return null; }
  if (!raw || typeof raw !== 'object') return null;
  const out = { tag: typeof raw.tag === 'string' ? raw.tag.trim().toUpperCase() : null, timestamp: raw.timestamp };
  for (const section of SECTIONS) {
    if (!Array.isArray(raw[section])) continue;
    out[section] = raw[section].map((row) => Object.fromEntries(FIELDS.filter((f) => row?.[f] !== undefined).map((f) => [f, row[f]])));
  }
  return out;
}

function setField(node, value) { node.value = value; node.dispatchEvent(new Event('input', { bubbles: true })); }
const press = (mode) => { const b = $(`[data-measurement-mode="${mode}"]`); if (b.getAttribute('aria-pressed') !== 'true') b.click(); };

/** Put a saved entry, or a clean page, into the calculator. */
function show(entry) {
  clearTimeout(timer); savedSignature = null;
  snapshot = entry ? { id: entry.id, text: JSON.stringify(entry.village) } : null;
  exportKey = entry ? String(entry.village.timestamp) : null;
  const input = $('#village-json'); input.classList.remove('open');
  // The three fields change one at a time; do not read the half-filled state as something the member did.
  filling = true;
  press(entry ? 'total' : 'auto');
  setField($('#baseline'), entry ? String(entry.measuredWeight) : '');
  setField($('#goal'), entry?.goalWeight ? String(entry.goalWeight) : '');
  setField(input, snapshot?.text ?? '');
  filling = false;
  $('#save-row').hidden = Boolean(entry) || !account();
  status(idleStatus);
  if (entry) note(`Saved ${date(entry.savedAt)} from an export taken ${date(entry.exportedAt)}. This is your village as it was then, not as it is now. Paste a new export to update it.`);
  else if (account()) note(`No saved analysis for ${label(account())} yet. Paste this account's village export and war weight.`);
  renderHistory();
}

async function open(id) {
  const turn = ++view;
  const result = await call(`/lab/api/analyses/${encodeURIComponent(id)}`);
  if (!result || turn !== view) return;
  if (result.status !== 200) { note('That saved result is not available right now.', true); return; }
  show(result.body.entry);
  window.scrollTo({ top: 0 });
}

/** Switch account: its own history and last saved result, or a clean page. */
async function choose(tag, { keepInputs = false } = {}) {
  selected = tag; entries = []; check = null; renderCheck(); const turn = ++view;
  clearTimeout(timer);
  try { localStorage.setItem('weight-lab-account', tag); } catch {}
  renderAccounts();
  if (!keepInputs) show(null);
  const result = await call(`/lab/api/analyses?tag=${encodeURIComponent(tag)}`);
  if (!result || turn !== view) return;
  if (result.status !== 200) { entries = null; renderHistory(); note('History is unavailable right now. Weight Lab still works on this device.', true); return; }
  entries = result.body.entries;
  check = result.body.check; renderCheck();
  renderHistory();
  // Never replace something pasted while the history was loading.
  if (!keepInputs && entries.length && !$('#village-json').value.trim()) await open(entries.at(-1).id);
}

function renderAccounts() {
  $('#accounts').replaceChildren(...accounts.map((a) => {
    const meta = `${a.playerTag} · ${a.townHall ? `TH${a.townHall}` : 'TH unknown'}`;
    const b = el('button', '', el('b', '', label(a)), el('span', '', meta), el('span', '', a.lastSavedAt ? `Last saved ${day(a.lastSavedAt)}` : 'Nothing saved yet'));
    b.type = 'button'; b.setAttribute('aria-pressed', String(a.playerTag === selected));
    b.addEventListener('click', () => { if (a.playerTag !== selected) void choose(a.playerTag); });
    return b;
  }));
}

const svg = (tag, attributes, text) => {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, value);
  if (text) node.textContent = text;
  return node;
};
/** A round gridline step that gives about four lines for the spread of weights. */
function gridStep(spread) {
  const rough = Math.max(spread, 2000) / 3, scale = 10 ** Math.floor(Math.log10(rough));
  return [1, 2, 5, 10].map((m) => m * scale).find((step) => step >= rough);
}

/** Measured weights over time. Estimates are never plotted. */
function chart(list) {
  const box = el('div', 'chart');
  const W = Math.max(280, $('#history-body').clientWidth || 800), H = 240, L = 46, R = 36, T = 28, B = 28;
  const root = svg('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': `Measured war weight: ${list.map((e) => `${date(e.savedAt)} ${num(e.measuredWeight)}`).join('; ')}` });
  const times = list.map((e) => Date.parse(e.savedAt)), weights = list.map((e) => e.measuredWeight);
  const step = gridStep(Math.max(...weights) - Math.min(...weights));
  const low = Math.max(0, Math.floor(Math.min(...weights) / step) * step - (Math.min(...weights) % step ? 0 : step));
  const high = (Math.floor(Math.max(...weights) / step) + 1) * step;
  const span = times.at(-1) - times[0];
  const x = (i) => (span ? L + ((times[i] - times[0]) / span) * (W - L - R) : (L + W - R) / 2);
  const y = (w) => T + (1 - (w - low) / (high - low)) * (H - T - B);
  for (let w = low; w <= high; w += step) root.append(svg('line', { x1: L, x2: W - R, y1: y(w), y2: y(w), class: 'grid' }), svg('text', { x: L - 8, y: y(w) + 4, 'text-anchor': 'end' }, `${w / 1000}k`));
  root.append(svg('polyline', { points: list.map((e, i) => `${x(i)},${y(e.measuredWeight)}`).join(' '), class: 'line' }));
  const tip = el('div', 'tip'); tip.hidden = true;
  const last = list.length - 1;
  let labelled = -Infinity;
  list.forEach((e, i) => {
    root.append(svg('circle', { cx: x(i), cy: y(e.measuredWeight), r: 5, class: 'dot' }));
    if (i === 0 || i === last || (x(i) - labelled > 80 && x(last) - x(i) > 80)) {
      if (i !== last || i === 0 || x(i) - x(0) > 60) root.append(svg('text', { x: x(i), y: H - 6, 'text-anchor': 'middle' }, day(e.savedAt)));
      labelled = x(i);
    }
    if (i === last) root.append(svg('text', { x: x(i), y: y(e.measuredWeight) - 14, 'text-anchor': 'middle', class: 'value' }, num(e.measuredWeight)));
    const hit = svg('circle', { cx: x(i), cy: y(e.measuredWeight), r: 18, class: 'hit' });
    hit.addEventListener('pointerenter', () => {
      tip.hidden = false; tip.textContent = `${num(e.measuredWeight)} · ${date(e.savedAt)}`;
      tip.style.left = `${Math.min(85, Math.max(15, (x(i) / W) * 100))}%`; tip.style.top = `${(y(e.measuredWeight) / H) * 100}%`;
    });
    hit.addEventListener('pointerleave', () => { tip.hidden = true; });
    hit.addEventListener('click', () => void open(e.id));
    root.append(hit);
  });
  box.append(root, tip);
  return box;
}

function renderHistory() {
  const chosen = account();
  $('#history').hidden = !signedIn || !chosen; $('#history-link').hidden = !signedIn || !chosen;
  if (!signedIn || !chosen) return;
  const body = $('#history-body');
  if (entries === null) { body.replaceChildren(el('div', 'blank', el('strong', '', 'History is unavailable right now'), 'Try again shortly. Nothing you saved has changed.')); return; }
  if (!entries.length) {
    body.replaceChildren(el('div', 'blank', el('strong', '', `No history for ${label(chosen)} yet`), "Paste this account's village export and enter the measured war weight. Your first point appears here."));
    return;
  }
  body.replaceChildren(el('p', 'lead', `${label(chosen)} ${chosen.playerTag}. Only weights you measured are plotted, never estimates.`));
  body.append(chart(entries));
  body.append(el('ol', 'entries', ...[...entries].reverse().map((e) => {
    const current = snapshot?.id === e.id;
    const b = el('button', '', current ? 'Open now' : 'Open'); b.type = 'button'; b.addEventListener('click', () => void open(e.id));
    const time = el('time', '', date(e.savedAt)); time.dateTime = e.savedAt;
    return el('li', current ? 'open' : '', time, el('span', 'kg', num(e.measuredWeight)), el('small', '', `TH${e.townHall} · ${e.goalWeight ? `goal ${num(e.goalWeight)}` : 'no goal'} · measured`), b);
  })));
}

const signature = () => JSON.stringify([selected, lab.exportText, lab.measured, lab.measurementMode, lab.goal]);

async function save() {
  clearTimeout(timer);
  if (!signedIn || !selected || snapshot || lab.townHall === null || lab.measured === null || signature() === savedSignature) return;
  const tag = selected, sent = signature(), body = reduced(lab.exportText);
  if (!body?.tag) { status('This export has no player tag, so it cannot be saved. Copy a fresh export from the game.', true); return; }
  if (body.tag !== tag) { status(`That export is for ${body.tag}, not ${label(account())} ${tag}. Nothing was saved. Switch accounts or paste this account's export.`, true); return; }
  savedSignature = sent; status('Saving…');
  let result;
  try {
    result = await call('/lab/api/analyses', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ playerTag: tag, export: body, measuredWeight: lab.measured, measurementMode: lab.measurementMode, goalWeight: lab.goal, calculatorVersion: CALCULATOR_VERSION }) });
  } catch { result = { status: 0, body: {} }; }
  if (!result) return;
  if (result.status !== 200 && result.status !== 201) {
    savedSignature = null;
    const messages = { not_linked: 'This account is no longer linked to you. Nothing was saved.', wrong_account: 'That export is for a different account. Nothing was saved.', history_full: 'This account has reached its history limit.', rate_limited: 'Too many saves. Wait a few minutes.' };
    if (selected === tag) status(messages[result.body.outcome] ?? 'Not saved. History is unavailable right now.', true);
    if (result.body.outcome === 'not_linked') void refresh();
    return;
  }
  const entry = result.body.entry;
  const chosen = accounts.find((a) => a.playerTag === tag);
  if (chosen && !(chosen.lastSavedAt > entry.savedAt)) chosen.lastSavedAt = entry.savedAt;
  if (chosen && result.body.check) chosen.warWeight = result.body.check.measuredWeight;
  accounts = sortAccounts(accounts);
  renderAccounts();
  if (selected !== tag) return;
  status(result.body.outcome === 'saved' ? `Saved to ${label(chosen)}'s history.` : `Updated the saved result from ${date(entry.savedAt)}.`);
  note('');
  check = result.body.check; renderCheck();
  if (entries) entries = [...entries.filter((e) => e.id !== entry.id), entry].sort((a, b) => a.savedAt.localeCompare(b.savedAt));
  renderHistory();
}

/** Follow the calculator: decide whether what is on screen is a snapshot, a new result to save, or neither. */
document.addEventListener('lab:state', (event) => {
  lab = event.detail;
  if (!signedIn) return;
  const message = $('#import-message');
  if (message.textContent.startsWith('Read on this device.')) message.textContent = 'Read on this device, and saved to your history once you add the weight.';
  if (filling) return;
  if (snapshot) {
    if (lab.exportText === snapshot.text) return;
    if (!lab.exportText.trim()) return;
  }
  const key = lab.townHall === null ? null : String(reduced(lab.exportText)?.timestamp);
  if (key === null) return;
  if (snapshot || (exportKey !== null && key !== exportKey)) {
    // A different export needs its own measurement; never carry the old weight across.
    const hadWeight = exportKey !== null && key !== exportKey;
    snapshot = null; exportKey = key; savedSignature = null; $('#save-row').hidden = !account(); note(''); status(idleStatus); renderHistory();
    if (hadWeight && $('#baseline').value) { press('auto'); setField($('#baseline'), ''); status('New export. Enter the war weight measured for it.'); $('#baseline').focus(); return; }
  }
  exportKey = key;
  clearTimeout(timer);
  if (lab.measured === null || signature() === savedSignature) return;
  const typing = document.activeElement === $('#baseline') || document.activeElement === $('#goal');
  // While someone is typing, wait for them to leave the field, or to pause on a complete number.
  if (!typing) timer = setTimeout(save, 600);
  else if ($('#baseline').value.trim().length >= 5) timer = setTimeout(save, 3000);
});
for (const id of ['#baseline', '#goal']) $(id).addEventListener('change', (event) => {
  if (!event.isTrusted) return;
  if (snapshot) status('This is a saved result, so changes here are not saved. Paste a new export to save a new one.');
  else void save();
});

function signedOut(message = '') {
  const wasSignedIn = signedIn;
  signedIn = false; accounts = []; entries = []; selected = null; check = null; view += 1; clearTimeout(timer);
  renderCheck();
  $('#signin').hidden = false; $('#account').hidden = true; $('#save-row').hidden = true;
  renderHistory();
  // Saved villages leave the screen with the session.
  if (wasSignedIn && snapshot) show(null);
  snapshot = null; exportKey = null;
  $('#account').hidden = !message; $('#account-signed-in').hidden = true; note(message);
}

async function refresh() {
  const result = await call('/lab/api/me');
  if (!result) return false;
  if (result.status !== 200) return false;
  signedIn = true; accounts = sortAccounts(result.body.accounts);
  $('#signin').hidden = true; $('#account').hidden = false; $('#account-signed-in').hidden = false; $('#account-name').textContent = result.body.user.name;
  renderAccounts();
  return true;
}

async function start() {
  $('#link-account').href = ACCOUNT_URL;
  const response = await fetch('/lab/api/me', { headers: { Accept: 'application/json' } });
  if (response.status === 401) {
    $('#signin').hidden = false;
    if (new URLSearchParams(location.search).has('error')) { $('#account').hidden = false; $('#account-signed-in').hidden = true; note("Sign-in didn't finish. Try again.", true); }
    return;
  }
  if (!response.ok) return;
  const data = await response.json();
  signedIn = true; accounts = sortAccounts(data.accounts);
  $('#account').hidden = false; $('#account-signed-in').hidden = false; $('#account-name').textContent = data.user.name;
  if (!accounts.length) { note('No linked accounts yet. Link one to save your history.'); return; }
  let remembered = null;
  try { remembered = localStorage.getItem('weight-lab-account'); } catch {}
  const first = accounts.find((a) => a.playerTag === remembered) ?? accounts[0];
  // Anything already pasted stays on screen; it is saved only if it belongs to the selected account.
  await choose(first.playerTag, { keepInputs: Boolean($('#village-json').value.trim()) });
  $('#save-row').hidden = Boolean(snapshot);
}

if (accountsEnabled) {
  $('#signout').addEventListener('click', async () => {
    const response = await fetch('/auth/logout', { method: 'POST', credentials: 'same-origin' }).catch(() => null);
    if (!response?.ok) { note('Sign-out did not finish. Try again.', true); return; }
    signedOut(); setField($('#village-json'), ''); setField($('#baseline'), ''); setField($('#goal'), '');
  });
  // Returning from the account page picks up newly linked or removed accounts.
  window.addEventListener('focus', async () => {
    if (!signedIn || !(await refresh())) return;
    if (accounts.length && !account()) void choose(accounts[0].playerTag);
    else if (!accounts.length) { selected = null; check = null; renderCheck(); renderHistory(); }
  });
  start().catch(() => {});
}
