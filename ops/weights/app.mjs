import { simulateScenario, provisionalRange } from './model.mjs';

const form = document.querySelector('#scenario-form');
const list = document.querySelector('#actions');
const results = document.querySelector('#results');
const message = document.querySelector('#message');
let nextActionId = 0;

/** Build an accessible labeled action selector from its option pairs. */
function makeSelect(label, options, value) {
  const wrap = document.createElement('label');
  wrap.className = 'action-control';
  const caption = document.createElement('span');
  caption.textContent = label;
  const select = document.createElement('select');
  options.forEach(([optionValue, text]) => {
    const option = document.createElement('option');
    option.value = optionValue;
    option.textContent = text;
    select.append(option);
  });
  select.value = value;
  wrap.append(caption, select);
  return { wrap, select };
}

/** Append one configurable scenario action and wire its removal and type changes. */
function addAction(initial = 'build-spikyTower') {
  const id = nextActionId++;
  const row = document.createElement('div');
  row.className = 'action-row';
  row.dataset.actionId = String(id);
  const kind = makeSelect('Action', [
    ['build-spikyTower', 'Build · Spiky Tower'],
    ['upgrade-spikyTower', 'Upgrade · Spiky Tower'],
    ['build-firecrackerTower', 'Build · Firecracker Tower'],
    ['upgrade-firecrackerTower', 'Upgrade · Firecracker Tower'],
    ['mergeFirecracker', 'Merge · Firecracker Tower'],
  ], initial);
  row.append(kind.wrap);
  if (initial !== 'mergeFirecracker') {
    const [action, defense] = initial.split('-');
    if (action === 'upgrade') {
      const level = makeSelect('From level', [['1', 'Level 1'], ['2', 'Level 2 · no upgrade available']], '1');
      level.select.lastElementChild.disabled = true;
      row.append(level.wrap);
      row.dataset.fromLevel = '1';
      level.select.addEventListener('change', () => { row.dataset.fromLevel = level.select.value; });
    } else {
      row.dataset.level = '1';
    }
    row.dataset.defense = defense;
  }
  const countWrap = document.createElement('label');
  countWrap.className = 'action-control count-control';
  const countLabel = document.createElement('span');
  countLabel.textContent = 'Copies';
  const count = document.createElement('input');
  count.type = 'number';
  count.min = '1';
  count.max = '2';
  count.step = '1';
  count.value = '1';
  count.inputMode = 'numeric';
  count.setAttribute('aria-label', `Copies for action ${id + 1}`);
  countWrap.append(countLabel, count);
  row.append(countWrap);
  const remove = document.createElement('button');
  remove.type = 'button';
  remove.className = 'remove-action';
  remove.textContent = 'Remove';
  remove.setAttribute('aria-label', `Remove action ${id + 1}`);
  remove.addEventListener('click', () => row.remove());
  row.append(remove);
  kind.select.addEventListener('change', () => {
    const selected = kind.select.value;
    const replacement = addAction(selected);
    row.replaceWith(replacement);
  });
  list.append(row);
  return row;
}

/** Parse a count without converting blank, fractional, or negative input to zero. */
function readCount(formData, name) {
  const raw = formData.get(name);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0) throw new Error('Defense counts must be whole numbers of 0 or more.');
  return value;
}

/** Read the form into a baseline, goal, inventory, and ordered action list. */
function readScenario() {
  const data = new FormData(form);
  const actions = [...list.querySelectorAll('.action-row')].map((row) => {
    const [kind, defense] = row.querySelector('select').value.split('-');
    const count = Number(row.querySelector('input').value);
    if (kind === 'mergeFirecracker') return { kind, count };
    if (kind === 'build') return { kind, defense, level: 1, count };
    const fromLevel = Number(row.dataset.fromLevel);
    return { kind, defense, fromLevel, toLevel: fromLevel + 1, count };
  });
  return {
    baseline: Number(data.get('baseline')),
    goal: data.get('goal') === '' ? null : Number(data.get('goal')),
    scenario: {
      townHall: 19,
      inventory: {
        spikyTower: { 1: readCount(data, 'spiky1'), 2: readCount(data, 'spiky2') },
        firecrackerTower: { 1: readCount(data, 'firecracker1'), 2: readCount(data, 'firecracker2') },
        archerTower21: readCount(data, 'archer21'),
        scattershot7: readCount(data, 'scattershot7'),
      },
      actions,
    },
  };
}

/** Show a fail-closed input message and hide stale results. */
function showError(error) {
  results.hidden = true;
  message.className = 'message error';
  message.textContent = error.message;
  message.focus?.();
}

form.addEventListener('submit', (event) => {
  event.preventDefault();
  message.textContent = '';
  message.className = 'message';
  try {
    const input = readScenario();
    const result = simulateScenario(input.scenario);
    const range = provisionalRange(input.baseline, result.staticDelta);
    if (input.goal !== null && (!Number.isSafeInteger(input.goal) || input.goal < 1)) throw new Error('The optional goal must be a whole number greater than 0.');
    document.querySelector('#static-delta').textContent = `${result.staticDelta >= 0 ? '+' : '−'}${Math.abs(result.staticDelta).toLocaleString()}`;
    document.querySelector('#estimate-range').textContent = `${range.low.toLocaleString()}–${range.high.toLocaleString()}`;
    const gap = document.querySelector('#goal-gap');
    if (input.goal === null) gap.hidden = true;
    else {
      gap.hidden = false;
      const nearest = range.high < input.goal ? input.goal - range.high : range.low > input.goal ? range.low - input.goal : 0;
      gap.textContent = nearest === 0 ? `Your goal (${input.goal.toLocaleString()}) falls inside this illustrative range.` : `${nearest.toLocaleString()} ${range.high < input.goal ? 'below' : 'above'} your goal (${input.goal.toLocaleString()}) at the nearest range edge.`;
    }
    const breakdown = document.querySelector('#breakdown-list');
    breakdown.replaceChildren(...result.breakdown.map((line) => {
      const item = document.createElement('li');
      const name = document.createElement('span');
      const delta = document.createElement('strong');
      name.textContent = line.label;
      delta.textContent = `${line.delta >= 0 ? '+' : '−'}${Math.abs(line.delta).toLocaleString()} static`;
      item.append(name, delta);
      return item;
    }));
    results.hidden = false;
    results.scrollIntoView({ behavior: 'smooth', block: 'start' });
  } catch (error) {
    showError(error);
  }
});

document.querySelector('#add-action').addEventListener('click', () => {
  const row = addAction();
  row.querySelector('select').focus();
});

form.addEventListener('reset', () => {
  queueMicrotask(() => {
    list.replaceChildren();
    nextActionId = 0;
    addAction();
    results.hidden = true;
    message.textContent = '';
    message.className = 'message';
  });
});

addAction();
