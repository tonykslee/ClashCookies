import { parseVillageExport, remainingSeconds } from './import.mjs';
import { planFastestToGoal, planLookahead, planRows, recommendUpgrades, estimateVisibleWeight, VISIBLE_PER_STATIC } from './recommend.mjs';
import { resolveMeasuredWeight } from './measurement.mjs';
import { itemsById, recommendationItems } from './weight-data.mjs';
import { activeBuildLevels } from './active-build-format.mjs';
import { artNode, buildArtNode, buildingArtNode, loadArt, releaseArt } from './level-art.mjs';

const $ = (s) => document.querySelector(s);
const el = (tag, cls, ...kids) => { const n = document.createElement(tag); if (cls) n.className = cls; n.append(...kids); return n; };
const num = (v) => new Intl.NumberFormat('en-US').format(v);
const count = (n, one, many = `${one}s`) => `${num(n)} ${n === 1 ? one : many}`;
const input = $('#village-json');
let village = null, inputMode = 'auto', mode = 'weight', builders = null, showAll = false, schedules = null, run = 0;

/** Clear a container and stop its animations first. */
function fill(node, ...kids) { releaseArt(node); node.replaceChildren(...kids); }
function duration(seconds) {
  if (seconds === 0) return 'Instant';
  let left = Math.floor(seconds); const parts = [];
  for (const [u, s] of [['d', 86400], ['h', 3600], ['m', 60]]) { const n = Math.floor(left / s); left %= s; if (n) parts.push(`${n}${u}`); }
  return parts.slice(0, 2).join(' ') || `${left}s`;
}
/** Visible war-weight gain for a StrengthWeight change, from the shared estimator. */
const gain = (delta) => { const n = document.createDocumentFragment(); n.append(el('span', 'plus', '+'), num(estimateVisibleWeight(1, delta).gain)); return n; };
/** Spell a duration out for sentences: 14 days 12 hours. */
const spoken = (s) => (s < 60 ? duration(s) : duration(s).replace(/(\d+)([dhm])/g, (_, n, u) => count(+n, { d: 'day', h: 'hour', m: 'minute' }[u])));
const verb = (a) => (a.kind === 'build' ? `Build ${article(a.name)} ${a.name}` : a.kind === 'merge' ? `Merge ${article(a.name)} ${a.name}` : `${a.name} to level ${a.toLevel}`);
const levels = (a) => (a.kind === 'upgrade' ? `Level ${a.fromLevel} to ${a.toLevel}` : a.kind === 'merge' ? 'Merge to level 1' : 'New at level 1');
const article = (name) => (/^[AEIOU]/.test(name) ? 'an' : 'a');
const sentence = (a) => (a.kind === 'upgrade' ? `Upgrade your ${a.name} to level ${a.toLevel}` : `${a.kind === 'build' ? 'Build' : 'Merge'} ${article(a.name)} ${a.name}`);

/** Draw upgrades on the horizon. Artwork area is proportional to the weight one copy adds. */
function renderLineup(items, { idle = false } = {}) {
  const top = Math.max(...items.map((a) => a.perCopyDelta));
  fill($('#lineup'), ...items.map((a, i) => {
    const m = Math.max(0.36, Math.sqrt(a.perCopyDelta / top));
    const cap = el('div', 'cap');
    if (!idle) {
      const many = a.availableCopies > 1, time = a.when ?? `${duration(a.durationSeconds)}${many && a.durationSeconds ? ' each' : ''}`;
      cap.append(el('b', '', gain(a.perCopyDelta)), `${items.length > 1 ? `${i + 1}. ` : ''}${verb(a)}`);
      if (many) cap.append(el('span', '', gain(a.perCopyDelta * a.availableCopies), a.availableCopies === 2 ? ' for both' : ` for all ${num(a.availableCopies)}`));
      cap.append(el('span', '', time));
    }
    const li = el('li', i ? '' : 'sun-behind', artNode(a.defense, a.toLevel, a.name, { fit: 'mass', live: true }), cap);
    li.style.setProperty('--m', m.toFixed(3)); li.style.setProperty('--n', String(cap.querySelector('b')?.textContent.length ?? 1)); return li;
  }));
}
/** On phones the horizon sits just under the first item, wherever its artwork ends. */
function alignHorizon() {
  const first = $('#lineup li .art'); if (!first) return;
  const top = first.offsetTop + first.offsetHeight - 22;
  $('#lineup').style.setProperty('--top', `${top}px`);
  $('.sky-wrap').style.setProperty('--below', `${$('#lineup').offsetHeight - top}px`);
}
new ResizeObserver(alignHorizon).observe($('#lineup'));

function renderIdle() {
  $('#headline').textContent = '';
  $('#subline').textContent = village ? 'Add your war weight above to see your ranking.' : '';
  renderLineup([['revengeTower', 2], ['monolith', 5], ['firespitter', 3], ['infernoTower', 12], ['spellTower', 4]].map(([key, level]) => ({ defense: key, toLevel: level, name: recommendationItems[key].name, perCopyDelta: recommendationItems[key].staticWeight[level], availableCopies: 1 })), { idle: true });
}

/** Weight from now to goal, with each step as a block ending at the estimate. */
function renderTrack(measured, goal, steps, note) {
  $('#track').hidden = false;
  const total = steps.reduce((s, a) => s + a.delta, 0);
  const estimate = estimateVisibleWeight(measured, total);
  const end = Math.max(goal ?? 0, estimate.after, measured + 1);
  const at = (w) => `${Math.min(100, Math.max(0, (100 * (w - measured)) / (end - measured)))}%`;
  $('#now-num').textContent = num(measured);
  $('#goal-num').textContent = goal === null ? '' : num(goal); $('#goal-cap').textContent = goal === null ? 'Add a goal to track it' : 'goal';
  $('#after').textContent = total ? `${note}: about ${num(estimate.after)}` : '';
  const blocks = []; let sum = 0;
  steps.forEach((a, i) => {
    const from = total ? estimate.gain * (sum / total) : 0; sum += a.delta;
    const to = total ? estimate.gain * (sum / total) : 0;
    const b = el('i'); b.style.left = at(measured + from); b.style.width = `${(100 * (to - from)) / (end - measured)}%`;
    if ((to - from) / (end - measured) > 0.045 && steps.length > 1 && a.label !== null) b.append(el('em', 'n', String(a.label ?? i + 1)));
    blocks.push(b);
  });
  if (goal !== null && goal > measured) { const f = el('span', 'flag'); f.style.left = at(goal); blocks.push(f); }
  $('#bar').replaceChildren(...blocks);
  const which = steps.length === 1 ? 'Step 1 alone' : `Steps 1 to ${steps.filter((a) => a.label !== null).length}${steps.some((a) => a.label === null) ? ', plus what is already building,' : ''}`; let text = '';
  if (goal !== null) text = measured >= goal ? 'You are already at your goal.' : estimate.after >= goal ? `${which} should reach your goal.` : `${which} would leave you short. You need ${num(goal - measured)} more; that adds about ${num(estimate.gain)}.`;
  $('#outcome').textContent = text;
  $('#bar').setAttribute('aria-label', `Now ${num(measured)}. After these steps about ${num(estimate.after)}.${goal === null ? '' : ` Goal ${num(goal)}.`}`);
}

function renderGantt(entry) {
  const box = $('#gantt'); const steps = entry?.result?.steps ?? [];
  if (entry?.result?.status !== 'best-found' || !steps.length) { fill(box); return; }
  const end = entry.result.elapsedSeconds;
  const lanes = Array.from({ length: entry.builderCount }, () => []);
  village.activeBuilds.filter((b) => !b.extra).flatMap((b) => Array.from({ length: b.count }, () => ({ busy: true, name: b.name, key: b.key, level: b.currentLevel || b.pendingLevel, start: 0, finish: remainingSeconds(b.timerValue, village.exportCapturedAt) })))
    .sort((a, b) => a.finish - b.finish).forEach((j, i) => lanes[i]?.push(j));
  for (const s of [...steps].sort((a, b) => a.startSeconds - b.startSeconds)) {
    const lane = lanes[s.builder - 1], last = lane.at(-1), same = `${s.defense}:${s.toLevel}`;
    if (last?.same === same) { last.finish = s.finishSeconds; last.n += 1; } else lane.push({ same, n: 1, name: s.name, key: s.defense, level: s.toLevel, kind: s.kind, start: s.startSeconds, finish: s.finishSeconds });
  }
  fill(box, ...lanes.map((jobs, i) => {
    const rail = el('div', 'rail');
    for (const j of jobs) {
      const width = (100 * (Math.min(j.finish, end) - j.start)) / end;
      const label = j.busy ? `${j.name}` : `${j.kind === 'upgrade' ? `${j.name} to ${j.level}` : `${j.kind === 'merge' ? 'Merge' : 'Build'} ${j.name}`}${j.n > 1 ? ` ×${j.n}` : ''}`;
      const time = j.busy ? `Already building, ${duration(j.finish)}` : duration(j.finish - j.start);
      const text = el('span', '', label, el('small', '', time));
      const job = el('div', `job${j.busy ? ' busy' : ''}${width < 11 ? ' tiny' : ''}`, artNode(j.key, j.level, j.name), text);
      job.title = `${label}. ${time}`; job.style.left = `${(100 * j.start) / end}%`; job.style.width = `max(1.6rem,calc(${width}% - 3px))`; rail.append(job);
    }
    return el('div', 'lane', el('span', '', `Builder ${i + 1}`, el('b', '', jobs.length ? `: ${jobs.map((j) => j.name).join(', then ')}` : ': free')), rail);
  }), el('div', 'axis', el('span', ''), el('div', '', el('span', '', 'Now'), el('span', '', duration(end / 2)), el('span', '', `Goal, ${duration(end)}`))));
}

const statusText = { unavailable: 'All busy', unreachable: 'Can\'t reach it', 'bounded-unresolved': 'None found' };
function renderCounts() {
  $('#builder-count').replaceChildren(...schedules.results.map((e) => {
    const b = el('button', '', el('strong', '', e.result ? (e.result.status === 'best-found' ? duration(e.result.elapsedSeconds) : statusText[e.result.status]) : 'Working…'), count(e.builderCount, 'builder'));
    b.type = 'button'; b.setAttribute('aria-pressed', String(e.builderCount === builders)); b.addEventListener('click', () => { builders = e.builderCount; render(); $(`#builder-count button:nth-child(${e.builderCount})`)?.focus(); }); return b;
  }));
}
/** Search one builder count per task so the page stays responsive. */
async function computeSchedules(data, measured, goal) {
  const id = ++run; const need = goal <= measured ? 0 : Math.ceil((goal - measured) / VISIBLE_PER_STATIC);
  const order = [...schedules.results].sort((a, b) => (b.builderCount === builders) - (a.builderCount === builders));
  for (const e of order) {
    await new Promise((r) => setTimeout(r, 20)); if (id !== run) return;
    e.result = need === 0 ? { status: 'best-found', elapsedSeconds: 0, totalStaticDelta: 0, steps: [] } : planFastestToGoal({ ...data, activeBuilds: village.activeBuilds, exportCapturedAt: village.exportCapturedAt, builderCount: e.builderCount, requiredStaticDelta: need, beamWidth: 32, maxExpansions: 1400, maxDepth: 90 });
    if (mode === 'fastest') { if (e.builderCount === builders) render(); else renderCounts(); }
  }
}

function renderFastest(data, measured, goal, fallback) {
  const key = JSON.stringify([goal, measured, village.exportCapturedAt, village.inventory, village.activeBuilds]);
  if (builders === null || builders > village.builderCount) builders = village.builderCount;
  $('#builder-plans').hidden = village.builderCount < 1;
  if (schedules?.key !== key) { schedules = { key, results: Array.from({ length: village.builderCount }, (_, i) => ({ builderCount: i + 1, result: null })) }; computeSchedules(data, measured, goal); }
  renderCounts();
  const entry = schedules.results.find((e) => e.builderCount === builders), r = entry?.result;
  renderGantt(entry);
  if (r?.status === 'best-found' && r.steps.length) {
    const groups = new Map();
    for (const s of r.steps) { const k = `${s.defense}:${s.toLevel}:${s.kind}`; const g = groups.get(k); if (g) { g.availableCopies += 1; g.finish = Math.max(g.finish, s.finishSeconds); } else groups.set(k, { ...s, availableCopies: 1, finish: s.finishSeconds }); }
    const items = [...groups.values()].sort((a, b) => a.startSeconds - b.startSeconds || b.perCopyDelta - a.perCopyDelta).map((g) => ({ ...g, when: g.finish ? `done in ${duration(g.finish)}` : 'Instant' }));
    $('#headline').textContent = `Reach ${num(goal)} in about ${spoken(r.elapsedSeconds)}`;
    $('#subline').textContent = `Fastest schedule found for ${count(builders, 'builder')}. ${items.length > 5 ? `Showing the first 5 of ${items.length} steps.` : 'Upgrades already running count too.'}`;
    renderLineup(items.slice(0, 5));
    const own = r.steps.reduce((s, a) => s + a.staticDelta, 0), rest = r.totalStaticDelta - own;
    renderTrack(measured, goal, [...items.map((g, i) => ({ delta: g.perCopyDelta * g.availableCopies, label: i + 1 })), ...(rest > 0 ? [{ delta: rest, label: null }] : [])], 'When it finishes');
    return;
  }
  if (measured >= goal) { $('#headline').textContent = 'You are already at your goal'; $('#subline').textContent = 'Raise the goal to plan further.'; }
  else if (!r) { $('#headline').textContent = 'Finding the fastest route…'; $('#subline').textContent = `Checking schedules for ${count(builders, 'builder')}.`; }
  else {
    $('#headline').textContent = r.status === 'unavailable' ? `${count(builders, 'builder')} ${builders === 1 ? 'is' : 'are'} already busy` : r.status === 'unreachable' ? 'No upgrade path reaches this goal' : 'No fast route found for this goal';
    $('#subline').textContent = r.status === 'unavailable' ? 'Pick a higher builder count below to include the upgrades already running.' : 'Try a lower goal or another builder count. Your biggest gains are shown here.';
  }
  renderLineup(fallback); renderTrack(measured, goal, fallback.map((a) => ({ delta: a.staticDelta })), 'After these steps');
}

function renderAvailable(actions) {
  const top = actions[0]?.perCopyDelta ?? 1, shown = showAll ? actions : actions.slice(0, 8);
  fill($('#available-list'), ...shown.map((a) => {
    const g = el('div', 'gain', el('b', '', gain(a.perCopyDelta)), el('i'), el('small', '', `${num(a.perCopyDelta)} StrengthWeight`)), share = a.perCopyDelta / top;
    g.style.cssText = `--p:${(share * 100).toFixed(1)}%;--st:${(68 + Math.sqrt(share) * 50).toFixed(0)}%`;
    return el('li', '', el('div', 'pic', artNode(a.defense, a.toLevel, a.name)), el('div', '', el('strong', '', a.name), el('small', '', `${levels(a)}${a.availableCopies > 1 ? `, ${num(a.availableCopies)} copies` : ''}`)), g, el('div', 'time', duration(a.durationSeconds)));
  }));
  if (!actions.length) $('#available-list').append(el('li', '', 'Everything available at this Town Hall is already done.'));
  $('#more').hidden = actions.length <= 8; $('#more').textContent = showAll ? 'Show the top 8' : `Show all ${actions.length}`;
}

const activeTime = (b) => { const s = remainingSeconds(b.timerValue, village.exportCapturedAt); return [s, s > 0 ? `${duration(s)} left` : 'Done? Paste a new export']; };
function renderActive() {
  const list = village?.activeBuilds ?? []; $('#active-builds').hidden = !list.length;
  fill($('#active-list'), ...list.map((b) => {
    const body = el('div', '', el('strong', '', b.name), ` ${activeBuildLevels(b)}`, el('span', 'left', activeTime(b)[1]));
    const total = recommendationItems[b.key]?.durationSeconds?.[b.pendingLevel];
    if (total) { const p = el('progress'); p.max = total; p.setAttribute('aria-label', `${b.name} progress`); body.append(p); }
    return el('li', '', buildArtNode(b), body);
  }));
  if (list.length) $('#export-time').textContent = `Counting from your export, ${new Date(village.exportCapturedAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}.`;
  tick();
}
/** Update countdown text in place so artwork never reloads. */
function tick() {
  (village?.activeBuilds ?? []).forEach((b, i) => { const li = $('#active-list').children[i]; if (!li) return; const [s, t] = activeTime(b); const n = li.querySelector('.left'); if (n.textContent !== t) n.textContent = t; const p = li.querySelector('progress'); if (p) p.value = Math.max(0, p.max - s); });
}

const names = { defense: 'Defenses', trap: 'Traps', wall: 'Walls', building: 'Buildings', troops: 'Troops', spells: 'Spells', heroes: 'Heroes', pets: 'Pets', equipment: 'Equipment', unmodeled: 'Not recognized' };
function renderVillage() {
  const groups = new Map(); const add = (c, r) => groups.set(c, [...(groups.get(c) ?? []), r]);
  for (const r of village.weightedInventory) add(r.category, r);
  for (const r of village.unmodeledDefenses) add(r.category ?? 'defense', { ...r, weight: null, id: null });
  for (const r of village.unmodeledItems) add('unmodeled', r);
  fill($('#inventory-list'), ...Object.keys(names).filter((c) => groups.has(c)).map((c) => {
    const rows = groups.get(c), tiled = ['defense', 'trap', 'wall'].includes(c);
    const total = rows.reduce((s, r) => s + (r.weight ?? 0) * r.count, 0);
    const d = el('details', '', el('summary', '', names[c], el('span', '', tiled ? `${num(total)} StrengthWeight` : count(rows.length, 'type')))); d.open = c === 'defense';
    d.append(el('ul', tiled ? 'tiles' : 'plain', ...rows.map((r) => {
      const lv = r.level === null ? 'Level unknown' : `Level ${r.level}`, n = r.count > 1 ? ` ×${num(r.count)}` : '';
      if (!tiled) {
        const picture = buildingArtNode(r.id, r.level, r.name);
        return el('li', '', el('span', picture ? 'named' : '', ...(picture ? [picture] : []), r.name), el('span', '', lv + n));
      }
      const li = el('li', '', artNode(r.key ?? itemsById[r.id]?.key, r.level, r.name), el('div', '', el('b', '', r.name), el('span', '', lv + n), ...(r.upgrading ? [el('em', '', 'Upgrading')] : [])));
      li.title = r.weight === null ? 'Weight unknown' : `${num(r.weight)} StrengthWeight each`; return li;
    }))); return d;
  }));
}

function measurementText(m) {
  const th = village?.townHall;
  if (m.status === 'empty') return 'The total, or what one storage shows.';
  if (m.status === 'invalid') return 'Enter a whole number from 1 to 10,000,000.';
  if (m.mode === 'storage') return `One storage × ${m.multiplier} = ${num(m.visibleWeight)} total`;
  if (m.mode === 'unavailable') return `No storage rule for ${th ? `Town Hall ${th}` : 'this village yet'}. Using ${num(m.visibleWeight)} as the total.`;
  if (m.inputMode === 'auto' && m.mode === 'unverified') return `Read as the total. ${th ? 'If this is one storage, choose One storage.' : 'Paste your village to detect storages.'}`;
  return 'Read as the total.';
}

function render() {
  const m = resolveMeasuredWeight($('#baseline').value, village?.townHall ?? null, inputMode);
  const out = $('#measurement-result'); out.textContent = measurementText(m); out.classList.toggle('bad', m.status === 'invalid');
  const raw = $('#goal').value.trim(), goodGoal = /^\d{1,8}$/.test(raw) && +raw >= 1 && +raw <= 10_000_000, goal = goodGoal ? Number(raw) : null;
  $('#goal-message').textContent = raw && !goodGoal ? 'Enter a whole number, or clear it.' : m.status === 'valid' && goal !== null ? (goal > m.visibleWeight ? `${num(goal - m.visibleWeight)} to go` : 'Already reached') : 'Total war weight you want to reach.';
  $('#goal-message').classList.toggle('bad', Boolean(raw) && !goodGoal);
  const ready = village && m.status === 'valid';
  // The signed-in layer follows the calculator through this one event; anonymous use ignores it.
  document.dispatchEvent(new CustomEvent('lab:state', { detail: { exportText: input.value, townHall: village?.townHall ?? null, measured: m.status === 'valid' ? m.enteredValue : null, measurementMode: m.status === 'valid' ? m.inputMode : null, goal } }));
  document.body.classList.toggle('is-empty', !village);
  $('#results').hidden = !village; $('#track').hidden = true; $('#builder-plans').hidden = true; $('#goal-strategy').hidden = !ready || goal === null;
  document.querySelector('.avail').hidden = !ready;
  if (!ready) { run += 1; schedules = null; renderIdle(); return; }
  const measured = m.visibleWeight;
  const data = { townHall: village.townHall, inventory: village.inventory, pendingUpgrades: village.pendingUpgrades, occupancy: village.occupancy };
  const actions = recommendUpgrades(data).actions; const plan = planRows({ steps: planLookahead({ ...data, maxSteps: 200 }).steps, actions });
  renderAvailable(actions);
  if (!actions.length) { $('#headline').textContent = 'Nothing left to upgrade'; $('#subline').textContent = 'Every defense, trap and wall is at its limit for this Town Hall.'; fill($('#lineup')); renderTrack(measured, goal, [], ''); return; }
  if (goal !== null && mode === 'fastest') { renderFastest(data, measured, goal, plan); return; }
  let reach = plan.length;
  if (goal !== null) { const i = measured >= goal ? -1 : plan.findIndex((s) => estimateVisibleWeight(measured, s.totalAfter).after >= goal); reach = measured >= goal ? 0 : i >= 0 ? i + 1 : plan.length; }
  const first = plan[0];
  $('#headline').textContent = sentence(first);
  $('#subline').textContent = `It adds about ${num(estimateVisibleWeight(1, first.perCopyDelta).gain)} war weight, more than anything else you can start today. ${first.durationSeconds ? `It takes ${spoken(first.durationSeconds)}.` : 'It finishes instantly.'}`;
  renderLineup(plan);
  renderTrack(measured, goal, plan.slice(0, reach).map((a) => ({ delta: a.staticDelta })), reach > 1 ? `After steps 1 to ${reach}` : 'After step 1');
}

function readExport() {
  const msg = $('#import-message'), raw = input.value; schedules = null; showAll = false; builders = null;
  msg.classList.remove('bad');
  if (!raw.trim()) { village = null; msg.textContent = 'Read on this device. Nothing is sent or saved.'; }
  else try {
    village = parseVillageExport(raw); input.classList.remove('open');
    msg.textContent = `${count(village.recognized, 'defense, trap and wall group')} read, ${village.activeBuilds.length} building now.`;
    $('#town-hall-label').textContent = `Town Hall ${village.townHall}, ${count(village.builderCount, 'builder')}`;
  } catch (error) { village = null; msg.textContent = error.message; msg.classList.add('bad'); }
  $('#village-summary').hidden = !village; $('#replace').textContent = 'Replace';
  if (village) { renderVillage(); } renderActive(); render();
}

input.addEventListener('input', readExport);
/** One tap to read a copied export. Browsers may still ask the person to confirm the paste. */
async function pasteExport() {
  const say = (text) => { const msg = $('#import-message'); msg.textContent = text; msg.classList.add('bad'); };
  let text;
  try { text = await navigator.clipboard.readText(); }
  catch { input.focus(); say('The clipboard could not be read. Paste into the box instead.'); return; }
  if (!text.trim()) { say('Your clipboard is empty. Copy the export from the game first.'); return; }
  input.value = text; readExport();
  if (village) ($('#baseline').value ? $('#replace') : $('#baseline')).focus();
}
$('#paste').hidden = !navigator.clipboard?.readText;
$('#paste').addEventListener('click', pasteExport);
$('#replace').addEventListener('click', () => { const open = input.classList.toggle('open'); $('#replace').textContent = open ? 'Cancel' : 'Replace'; if (open) { input.focus(); input.select(); } });
$('#baseline').addEventListener('input', render); $('#goal').addEventListener('input', render);
$('#more').addEventListener('click', () => { showAll = !showAll; render(); });
const press = (attr, value) => document.querySelectorAll(`[data-${attr}]`).forEach((b) => b.setAttribute('aria-pressed', String(b.getAttribute(`data-${attr}`) === value)));
document.querySelectorAll('[data-measurement-mode]').forEach((b) => b.addEventListener('click', () => { inputMode = b.dataset.measurementMode; press('measurement-mode', inputMode); render(); }));
document.querySelectorAll('[data-mode]').forEach((b) => b.addEventListener('click', () => { mode = b.dataset.mode; press('mode', mode); render(); }));
setInterval(() => { if (village) tick(); }, 1000);

readExport();
void loadArt(new URL(window.location.href)).then((found) => {
  document.body.classList.remove('art-pending');
  if (!found) return;
  if (village) { renderVillage(); renderActive(); }
  render();
});
