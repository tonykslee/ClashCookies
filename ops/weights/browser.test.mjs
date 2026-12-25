import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdirSync } from 'node:fs';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

test('V2 auto-parses locally, ranks grouped legal actions and renders bounded lookahead on desktop/mobile', async (t) => {
  const server = spawn('python3', ['ops/weights/preview.py'], { cwd: process.cwd(), stdio: 'ignore' });
  let browser;
  t.after(async () => { await browser?.close(); server.kill('SIGTERM'); });
  for (let attempt = 0; attempt < 40; attempt += 1) {
    try { if ((await fetch('http://127.0.0.1:8766/')).ok) break; } catch {}
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium', args: ['--no-sandbox'] });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  const requests = [];
  page.on('request', (request) => requests.push({ method: request.method(), url: request.url() }));
  await page.goto('http://127.0.0.1:8766/', { waitUntil: 'networkidle' });
  assert.equal(await page.locator('#recommendation-state').innerText(), 'Waiting');
  assert.equal(await page.locator('#village-json').count(), 1, 'one native export paste box');
  assert.equal(await page.locator('#apply-import').count(), 0, 'paste parsing has no separate import action');
  assert.equal(await page.locator('#research-consent, #submit-contribution, #delete-contribution, #reward-link').count(), 0, 'research UI is absent');
  assert.equal(await page.locator('#goal-strategy').isVisible(), false, 'strategy toggle is hidden without a goal');

  const timestamp = new Date().toISOString();
  const village = JSON.stringify({ timestamp, buildings: [
    { data: 1000001, lvl: 19 },
    { data: 1000012, lvl: 16, cnt: 2 },
    { data: 1000015, lvl: 6, cnt: 5 },
    { data: 1000107, lvl: 1, cnt: 2 },
    { data: 1000084, lvl: 4, timer: 1251351 },
    { data: 9999999, lvl: 100 },
  ] });
  await page.locator('#village-json').fill(village);
  assert.match(await page.locator('#import-state').innerText(), /parsed/);
  assert.match(await page.locator('#town-hall-label').innerText(), /Town Hall 19/);
  assert.match(await page.locator('#import-message').innerText(), /1 unknown building ignored/);
  assert.equal(await page.locator('#active-builds').isVisible(), true);
  assert.match(await page.locator('#active-list').innerText(), /Multi-Archer Tower[\s\S]*Lv 4 → 5/);
  const activeTop = await page.locator('#active-builds').evaluate((node) => node.getBoundingClientRect().top);
  const dashboardTop = await page.locator('.dashboard').evaluate((node) => node.getBoundingClientRect().top);
  assert.ok(activeTop < dashboardTop, 'active builds are above dashboard columns');
  await page.locator('#baseline').fill('177000');
  assert.equal(await page.locator('#recommendation-summary').isVisible(), true, 'weight change updates recommendations immediately');
  assert.match(await page.locator('#available-list').innerText(), /Builder's Hut · Lv 6 → 7/);
  assert.match(await page.locator('#available-list').innerText(), /×5 available · \+500 per copy · \+2,500 total static/);
  assert.match(await page.locator('#available-list').innerText(), /Covered static: [\d,]+ → [\d,]+ \(\+2,500\)/);
  assert.match(await page.locator('#available-list').innerText(), /Estimated visible gain: ~175–300/);
  assert.doesNotMatch(await page.locator('#available-list').innerText(), /Builder's Hut · Lv 7 → 8/, 'later level is not presented as immediately legal');
  assert.match(await page.locator('#plan-list').innerText(), /Builder's Hut · Lv 7 → 8/);
  assert.match(await page.locator('#plan-list').innerText(), /After step 1/);
  const columns = await page.evaluate(() => ({ left: document.querySelector('.inventory-panel').getBoundingClientRect().left, right: document.querySelector('.recommendations-panel').getBoundingClientRect().left }));
  assert.ok(columns.left < columns.right, 'desktop inventory is on the left and recommendations on the right');

  await page.locator('#goal').fill('180000');
  assert.equal(await page.locator('#goal-strategy').isVisible(), true);
  assert.match(await page.locator('#recommendation-summary').innerText(), /straddles the goal|reaches the goal|stays below the goal/);
  if (process.env.WEIGHT_LAB_CAPTURE_PREVIEWS === '1') {
    const previewDir = process.env.WEIGHT_LAB_PREVIEW_DIR || 'ops/weights/previews';
    mkdirSync(previewDir, { recursive: true });
    await page.screenshot({ path: `${previewDir}/desktop.png`, fullPage: true });
  }
  await page.getByRole('button', { name: 'Fastest to goal' }).click();
  assert.equal(await page.locator('#fastest-note').isVisible(), true);
  assert.match(await page.locator('#fastest-note').innerText(), /no upgrade durations or prerequisite schedule/);
  await page.setViewportSize({ width: 390, height: 844 });
  const layout = await page.evaluate(() => ({ viewport: document.documentElement.clientWidth, page: document.documentElement.scrollWidth, inventory: document.querySelector('.inventory-panel').getBoundingClientRect().top, recommendations: document.querySelector('.recommendations-panel').getBoundingClientRect().top }));
  assert.ok(layout.page <= layout.viewport, `mobile overflow: ${JSON.stringify(layout)}`);
  assert.ok(layout.inventory < layout.recommendations, 'mobile panels stack inventory before recommendations');
  if (process.env.WEIGHT_LAB_CAPTURE_PREVIEWS === '1') {
    const previewDir = process.env.WEIGHT_LAB_PREVIEW_DIR || 'ops/weights/previews';
    mkdirSync(previewDir, { recursive: true });
    await page.screenshot({ path: `${previewDir}/mobile.png`, fullPage: true });
  }
  await page.getByRole('button', { name: 'Biggest gains' }).click();
  await page.locator('#goal').fill('177000');
  assert.match(await page.locator('#recommendation-summary').innerText(), /Current measured weight meets the goal/);
  assert.match(await page.locator('#plan-list').innerText(), /Current measured weight already meets the goal/);
  await page.locator('#baseline').fill('177300');
  await page.locator('#goal').fill('178500');
  assert.match(await page.locator('#recommendation-summary').innerText(), /straddles the goal/);
  await page.locator('#goal').fill('200000');
  assert.match(await page.locator('#recommendation-summary').innerText(), /stays below the goal/);

  await page.locator('#village-json').fill('{');
  assert.equal(await page.locator('#recommendation-summary').isVisible(), false, 'malformed paste clears stale results');
  assert.match(await page.locator('#import-message').innerText(), /valid JSON/);
  assert.equal(await page.locator('#recommendation-state').innerText(), 'Waiting');
  assert.ok(requests.every(({ url }) => new URL(url).origin === 'http://127.0.0.1:8766'));
  assert.ok(requests.every(({ method }) => method === 'GET'), `unexpected mutation request: ${JSON.stringify(requests)}`);
  assert.equal(requests.some(({ url }) => url.includes('/research-intake/') || url.includes('/api/')), false, 'primary V2 flow does not load or call research assets or APIs');
});
