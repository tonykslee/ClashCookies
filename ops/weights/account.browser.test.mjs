import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';

const require = createRequire(import.meta.url);
const { chromium, devices } = require('playwright');

const ORIGIN = 'https://weightlab.test';
const MAIN = '#PYLQ0289', ALT = '#GRJCUV89';
const types = { mjs: 'text/javascript', css: 'text/css', html: 'text/html', svg: 'image/svg+xml', woff2: 'font/woff2', json: 'application/json' };
const village = (tag, timestamp) => JSON.stringify({ tag, timestamp, private: 'never-upload', buildings: [{ data: 1000001, lvl: 16 }, { data: 1000009, lvl: 16, cnt: 4 }] });
const villageAt = (tag, timestamp, townHall) => JSON.stringify({ tag, timestamp, buildings: [{ data: 1000001, lvl: townHall }] });

/** Stand-in for the server's check: only the first weight passes. */
const checkFor = (e) => ({ entryId: e.id, measuredWeight: e.measuredWeight, ...(e.measuredWeight === 121000 ? { status: 'verified', expiresAt: '2027-01-05T12:00:00.000Z' } : { status: 'unverified', reason: 'too_far' }) });

/** Serve the real page files and a stand-in for this site's API; record everything sent to it. */
async function open(browser, { enabled, signedIn = true, device = {} }) {
  const context = await browser.newContext(device);
  const page = await context.newPage();
  const api = [], errors = [], entries = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.route(`${ORIGIN}/**`, async (route) => {
    const request = route.request(), url = new URL(request.url());
    const json = (status, body) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    if (/^\/(lab|auth)\//.test(url.pathname)) {
      api.push({ method: request.method(), path: url.pathname, body: request.postData() });
      if (!signedIn) return json(401, { outcome: 'signed_out' });
      if (url.pathname === '/lab/api/me') return json(200, { user: { name: 'Rowan' }, accounts: [{ playerTag: MAIN, playerName: 'Mossfern', townHall: 16, lastSavedAt: entries.at(-1)?.savedAt ?? null }, { playerTag: ALT, playerName: 'Little Kettle', townHall: null, lastSavedAt: null }] });
      if (url.pathname === '/auth/logout') return route.fulfill({ status: 204 });
      const id = url.pathname.split('/')[4];
      if (id) return json(200, { entry: entries.find((e) => e.id === id) });
      if (request.method() === 'GET') {
        const own = url.searchParams.get('tag') === MAIN ? entries : [];
        return json(200, { entries: own, check: own.length ? checkFor(own.at(-1)) : null });
      }
      const sent = JSON.parse(request.postData());
      const day = String(entries.length + 1).padStart(2, '0');
      const exported = typeof sent.export === 'string' ? JSON.parse(sent.export) : sent.export;
      const townHall = exported.buildings.find((row) => row.data === 1000001)?.lvl ?? 16;
      const inferredStorage = townHall >= 9 && sent.measuredWeight <= ({ 9: 14000, 10: 18000, 11: 22000, 12: 24000, 13: 26000, 14: 28000 }[townHall] ?? 38000);
      const multiplier = townHall === 8 ? 4 : townHall >= 9 ? 5 : 1;
      const storage = sent.measurementMode === 'storage' || (sent.measurementMode === 'auto' && inferredStorage);
      const entry = { id: `entry-${day}`, playerTag: sent.playerTag, savedAt: `2026-12-${day}T12:00:00.000Z`, exportedAt: new Date(exported.timestamp * 1000).toISOString(), measuredWeight: storage ? sent.measuredWeight * multiplier : sent.measuredWeight, measurementMode: sent.measurementMode, goalWeight: sent.goalWeight, townHall, village: exported };
      entries.push(entry);
      return json(201, { outcome: 'saved', entry, check: checkFor(entry) });
    }
    if (url.pathname === '/account-config.mjs' && enabled) return route.fulfill({ contentType: types.mjs, body: 'export const accountsEnabled = true;' });
    const file = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
    try { await route.fulfill({ contentType: types[file.split('.').pop()], body: await readFile(new URL(file, import.meta.url)) }); }
    catch { await route.fulfill({ status: 404 }); }
  });
  await page.goto(ORIGIN, { waitUntil: 'networkidle' });
  return { context, page, api, errors, entries };
}

const fill = async (page, selector, value) => { await page.locator(selector).fill(value); await page.locator(selector).blur(); };
const noteStarts = (page, text) => page.waitForFunction((t) => document.querySelector('#account-note').textContent.startsWith(t), text);
const chooseMode = async (page, mode) => {
  if (!(await page.locator('#measure-help').evaluate((node) => node.open))) await page.locator('#measure-help summary').click();
  await page.locator(`[data-measurement-mode="${mode}"]`).click();
};

test('Weight Lab accounts: anonymous stays local; signed-in members save, switch, graph and reopen', async (t) => {
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium', args: ['--no-sandbox'] });
  t.after(() => browser.close());

  for (const [name, options] of [['accounts off', { enabled: false }], ['signed out', { enabled: true, signedIn: false }]]) {
    await t.test(`anonymous use uploads nothing (${name})`, async () => {
      const { context, page, api, errors } = await open(browser, options);
      await fill(page, '#village-json', village(MAIN, 1798000000));
      await fill(page, '#baseline', '120000');
      await page.waitForTimeout(3500);
      assert.equal(await page.locator('#results').isVisible(), true);
      assert.equal(await page.locator('#signin').isVisible(), options.enabled);
      assert.deepEqual(api.map((r) => `${r.method} ${r.path}`), options.enabled ? ['GET /lab/api/me'] : []);
      assert.match(await page.locator('#import-message').textContent(), /defense, trap and wall groups? read/);
      assert.deepEqual(errors, []);
      await context.close();
    });
  }

  for (const [name, device] of [['desktop', { viewport: { width: 1280, height: 860 } }], ['phone', devices['iPhone 13']]]) {
    await t.test(`signed in on ${name}`, async () => {
      const { context, page, api, errors, entries } = await open(browser, { enabled: true, device });
      const posts = () => api.filter((r) => r.method === 'POST' && r.path === '/lab/api/analyses');
      await noteStarts(page, 'No saved analysis for Mossfern');
      assert.equal(await page.locator('#accounts button').count(), 2);
      assert.match(await page.locator('#history-body').innerText(), /No history for Mossfern yet/);

      await fill(page, '#village-json', village(ALT, 1798000000));
      await fill(page, '#baseline', '120000');
      await page.waitForFunction(() => document.querySelector('#save-message').textContent.includes('Nothing was saved'));
      assert.equal(posts().length, 0, 'another account\'s export is never sent');

      await page.locator('#replace').click();
      await fill(page, '#village-json', village(MAIN, 1798000000));
      await page.waitForTimeout(100);
      await fill(page, '#baseline', '121000');
      await page.waitForFunction(() => document.querySelectorAll('.entries li').length === 1);
      assert.doesNotMatch(posts()[0].body, /never-upload/);
      await page.locator('#weight-check.verified').waitFor();
      assert.match(await page.locator('#weight-check').innerText(), /Verified war weight: 121,000/);
      assert.equal(await page.locator('#weight-check .bubble').isVisible(), false);
      await page.locator('#weight-check .info').click();
      assert.match(await page.locator('#weight-check .bubble').innerText(), /estimate-based check/);
      await page.keyboard.press('Escape');
      assert.equal(await page.locator('#weight-check .info').getAttribute('aria-expanded'), 'false');

      await page.locator('#replace').click();
      await fill(page, '#village-json', village(MAIN, 1798200000));
      await page.waitForFunction(() => document.querySelector('#baseline').value === '');
      await fill(page, '#baseline', '125000');
      await page.waitForFunction(() => document.querySelectorAll('.entries li').length === 2);
      assert.equal(entries.length, 2);
      assert.equal(await page.locator('.chart circle.dot').count(), 2);
      assert.match(await page.locator('#weight-check').innerText(), /Unverified war weight: 125,000/);
      assert.match(await page.locator('#weight-check .bubble').textContent(), /more than 2,000/);

      await page.locator('#accounts button').nth(1).click();
      await noteStarts(page, 'No saved analysis for Little Kettle');
      assert.equal(await page.locator('#baseline').inputValue(), '');
      assert.equal(await page.locator('.entries li').count(), 0);
      assert.equal(await page.locator('#weight-check').isVisible(), false);

      await page.locator('#accounts button').nth(0).click();
      await noteStarts(page, 'Saved ');
      assert.equal(await page.locator('#baseline').inputValue(), '125000');
      await page.locator('.entries button').nth(1).click();
      await page.waitForFunction(() => document.querySelector('#baseline').value === '121000');
      assert.equal(await page.locator('#results').isVisible(), true);
      await fill(page, '#goal', '140000');
      await page.waitForTimeout(3500);
      assert.equal(posts().length, 2, 'a reopened result is not saved again');
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);

      await page.locator('#signout').click();
      await page.locator('#signin').waitFor();
      assert.equal(await page.locator('#baseline').inputValue(), '');
      assert.equal(await page.locator('#history').isVisible(), false);
      assert.deepEqual(errors, []);
      await context.close();
    });
  }
});

test('Weight Lab stores explicit Total, Auto and One storage mode without multiplying reopened totals again', async (t) => {
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium', args: ['--no-sandbox'] });
  t.after(() => browser.close());
  const { context, page, api, entries } = await open(browser, { enabled: true });
  const posts = () => api.filter((r) => r.method === 'POST' && r.path === '/lab/api/analyses');

  await fill(page, '#village-json', villageAt(MAIN, 1798300000, 9));
  await page.locator('#results').waitFor({ state: 'visible' });
  await chooseMode(page, 'total');
  await fill(page, '#baseline', '14000');
  await page.waitForFunction(() => document.querySelectorAll('.entries li').length === 1);
  assert.equal(JSON.parse(posts()[0].body).measurementMode, 'total');
  assert.equal(JSON.parse(posts()[0].body).measuredWeight, 14000);
  assert.equal(entries[0].measuredWeight, 14000);
  assert.match(await page.locator('.entries li').first().innerText(), /14,000/);
  assert.match(await page.locator('.chart svg').getAttribute('aria-label'), /14,000/);

  await page.locator('#replace').click();
  await fill(page, '#village-json', villageAt(MAIN, 1798300100, 9));
  await fill(page, '#baseline', '14000');
  await page.waitForFunction(() => document.querySelectorAll('.entries li').length === 2);
  assert.equal(JSON.parse(posts()[1].body).measurementMode, 'auto');
  assert.equal(entries[1].measuredWeight, 70000);
  assert.match(await page.locator('.entries li').first().innerText(), /70,000/);
  assert.match(await page.locator('.chart svg').getAttribute('aria-label'), /70,000/);

  await page.locator('#replace').click();
  await fill(page, '#village-json', villageAt(MAIN, 1798300200, 8));
  await chooseMode(page, 'storage');
  await fill(page, '#baseline', '10000');
  await page.waitForFunction(() => document.querySelectorAll('.entries li').length === 3);
  assert.equal(JSON.parse(posts()[2].body).measurementMode, 'storage');
  assert.equal(entries[2].measuredWeight, 40000);
  assert.match(await page.locator('.entries li').first().innerText(), /40,000/);

  await page.locator('.entries button').nth(2).click();
  await page.waitForFunction(() => document.querySelector('#baseline').value === '14000');
  assert.equal(await page.locator('[data-measurement-mode="total"]').getAttribute('aria-pressed'), 'true');
  await page.locator('.entries button').nth(0).click();
  await page.waitForFunction(() => document.querySelector('#baseline').value === '40000');
  assert.equal(await page.locator('[data-measurement-mode="total"]').getAttribute('aria-pressed'), 'true');
  await page.waitForTimeout(700);
  assert.equal(posts().length, 3, 'reopened totals are display snapshots and do not save or scale again');

  await page.locator('#accounts button').nth(1).click();
  await noteStarts(page, 'No saved analysis for Little Kettle');
  await fill(page, '#village-json', villageAt(ALT, 1700000000, 9));
  await fill(page, '#baseline', '14000');
  await page.waitForFunction(() => document.querySelectorAll('.entries li').length === 1);
  assert.ok(Date.parse(entries[3].exportedAt) < Date.parse(entries[0].exportedAt), 'the most recently saved card can come from an older export');
  assert.match(await page.locator('#accounts button').first().innerText(), /Little Kettle/);
  assert.match(await page.locator('#accounts button').first().innerText(), /Last saved Dec 4/);
  await context.close();
});
