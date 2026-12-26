import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdirSync } from 'node:fs';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

test('V2 locally parses selected inventory, legal grouped actions, schedules, and responsive layout', async (t) => {
  const server = spawn('python3', ['ops/weights/preview.py'], { cwd: process.cwd(), stdio: 'ignore' });
  let browser;
  t.after(async () => { await browser?.close(); server.kill('SIGTERM'); });
  for (let attempt = 0; attempt < 40; attempt += 1) {
    try { if ((await fetch('http://127.0.0.1:8766/')).ok) break; } catch {}
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium', args: ['--no-sandbox'] });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  const pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  const requests = [];
  page.on('request', (request) => requests.push({ method: request.method(), url: request.url() }));
  await page.goto('http://127.0.0.1:8766/', { waitUntil: 'networkidle' });
  assert.equal(await page.locator('#village-json').count(), 1);
  assert.equal(await page.locator('#goal-strategy').isVisible(), false);
  assert.equal(await page.locator('#apply-import, #research-consent, #submit-contribution, #reward-link').count(), 0);
  assert.equal(await page.locator('#baseline').getAttribute('type'), 'text');
  assert.equal(await page.locator('#baseline').getAttribute('inputmode'), 'numeric');
  assert.equal(await page.locator('#measurement-result').getAttribute('role'), 'status');
  assert.deepEqual(await page.locator('[data-measurement-mode]').evaluateAll((nodes) => nodes.map((node) => [node.dataset.measurementMode, node.getAttribute('aria-pressed')])), [['auto', 'true'], ['total', 'false'], ['storage', 'false']]);

  const village = JSON.stringify({ timestamp: new Date().toISOString(), buildings: [
    { data: 1000001, lvl: 19 },
    { data: 1000015, lvl: 6, cnt: 5 },
    { data: 1000107, lvl: 1, cnt: 2 },
    { data: 1000021, lvl: 13 },
    { data: 1000009, lvl: 21 },
    { data: 1000067, lvl: 7 },
    { data: 1000010, lvl: 20, cnt: 3 },
    { data: 1000084, lvl: 4, timer: 1251351 },
    { data: 9999999, lvl: 100 },
  ], traps: [{ data: 12000000, lvl: 14, cnt: 3 }], units: [{ data: 4000000, lvl: 14 }], spells: [{ data: 26000000, lvl: 14 }], heroes: [{ data: 28000000, lvl: 115 }], pets: [{ data: 73000000, lvl: 15 }], equipment: [{ data: 90000000, lvl: 18 }] });
  await page.locator('#village-json').fill(village);
  assert.match(await page.locator('#import-state').innerText(), /parsed/, `page errors: ${pageErrors.join('; ')}`);
  assert.match(await page.locator('#town-hall-label').innerText(), /Town Hall 19/);
  assert.match(await page.locator('#import-message').innerText(), /local only/);
  assert.equal(await page.locator('#active-builds').isVisible(), true);
  assert.match(await page.locator('#active-list').innerText(), /Multi-Archer Tower[\s\S]*Lv 4 → 5/);
  assert.match(await page.locator('#active-list').innerText(), /remaining/);
  const activeDetailsInitial = await page.locator('#active-list .inventory-levels').first().innerText();
  assert.match(activeDetailsInitial, /Lv 4 \u2192 5 \u00b7 \u00d73 \u00b7/);
  assert.doesNotMatch(activeDetailsInitial, /[\uFFFD\u0000-\u001F\u007F]/);
  await page.waitForTimeout(1100);
  const activeDetailsTick = await page.locator('#active-list .inventory-levels').first().innerText();
  assert.match(activeDetailsTick, /Lv 4 \u2192 5 \u00b7 \u00d73 \u00b7/);
  assert.doesNotMatch(activeDetailsTick, /[\uFFFD\u0000-\u001F\u007F]/);
  assert.match(await page.locator('#inventory-list').innerText(), /Traps[\s\S]*Bomb/);
  assert.match(await page.locator('#inventory-list').innerText(), /Walls[\s\S]*Wall/);
  await page.locator('#weighted-list details').filter({ hasText: 'Troops' }).locator('summary').click();
  assert.match(await page.locator('#weighted-list').innerText(), /Troops[\s\S]*Barbarian/);
  await page.locator('#weighted-list details').filter({ hasText: 'Heroes' }).locator('summary').click();
  assert.match(await page.locator('#weighted-list').innerText(), /Heroes[\s\S]*Barbarian King/);
  await page.locator('#weighted-list details').filter({ hasText: 'Unmodeled' }).locator('summary').click();
  assert.match(await page.locator('#weighted-list').innerText(), /Unknown building #9999999/);
  assert.match(await page.locator('#coverage-note').innerText(), /not used in the defensive visible-weight estimate/);
  await page.waitForFunction(() => [...document.querySelectorAll('img.level-art')].length >= 3 && [...document.querySelectorAll('img.level-art')].every((image) => image.complete && image.naturalWidth > 0));
  const exactArt = await page.locator('img.level-art').evaluateAll((images) => images.map((image) => ({ src: new URL(image.src).pathname, alt: image.alt })));
  assert.ok(exactArt.some((image) => image.src.endsWith('/spikyTower-1.webp')));
  assert.ok(exactArt.some((image) => image.src.endsWith('/scattershot-7.webp')));
  assert.ok(exactArt.some((image) => image.src.endsWith('/xBow-13.webp')));
  const artDimensions = await page.locator('img.level-art').evaluateAll((images) => images.map((image) => ({ path: new URL(image.src).pathname, width: image.getBoundingClientRect().width, height: image.getBoundingClientRect().height })));
  assert.ok(artDimensions.some((image) => image.path.endsWith('/xBow-13.webp') && image.width >= 40 && image.height >= 40), 'official current-level art is readable in the inventory');
  assert.ok(exactArt.every((image) => image.alt === ''), 'adjacent text labels images as decorative');
  const activeTop = await page.locator('#active-builds').evaluate((node) => node.getBoundingClientRect().top);
  const dashboardTop = await page.locator('.dashboard').evaluate((node) => node.getBoundingClientRect().top);
  assert.ok(activeTop < dashboardTop);

  await page.locator('#baseline').fill('38000');
  assert.equal(await page.locator('#baseline').inputValue(), '38000', 'the raw entered storage value stays in the field');
  assert.match(await page.locator('#measurement-result').innerText(), /38,000.*5.*190,000.*total/i);
  await page.locator('#baseline').fill('38001');
  assert.match(await page.locator('#measurement-result').innerText(), /38,001.*total visible/i, 'the value above the storage boundary is not multiplied');
  await page.locator('#baseline').fill('177000');
  assert.equal(await page.locator('#recommendation-summary').isVisible(), true);
  const planOrder = await page.evaluate(() => ({ plan: document.querySelector('#plan-section').getBoundingClientRect().top, available: document.querySelector('#available-list').getBoundingClientRect().top, maxHeight: getComputedStyle(document.querySelector('#available-list')).maxHeight, overflowY: getComputedStyle(document.querySelector('#available-list')).overflowY }));
  assert.ok(planOrder.plan < planOrder.available, 'cumulative plan appears before the immediate alternatives');
  assert.equal(planOrder.maxHeight, 'none', 'the available-now list does not trap the plan below a nested scroll area');
  assert.notEqual(planOrder.overflowY, 'auto');
  assert.ok(await page.locator('#plan-list .plan-step').count() > 0);
  assert.match(await page.locator('#plan-list').innerText(), /cumulative.*static/i);
  const planHelp = page.locator('#plan-help');
  await planHelp.locator('summary').focus();
  await page.keyboard.press('Enter');
  assert.equal(await planHelp.evaluate((node) => node.open), true, 'plan explanation opens from the keyboard');
  assert.match(await planHelp.innerText(), /simulated in order/i);
  await page.keyboard.press('Enter');
  assert.equal(await planHelp.evaluate((node) => node.open), false, 'the compact help bubble can be dismissed');
  const availableText = await page.locator('#available-list').innerText();
  assert.match(availableText, /Spiky Tower · Lv 1 → 2/);
  assert.match(availableText, /\+1,000 per copy[\s\S]*×2 · \+2,000 total static/);
  assert.match(availableText, /Builder's Hut · Lv 6 → 7/);
  assert.ok((await page.locator('img.level-art').evaluateAll((images) => images.map((image) => new URL(image.src).pathname))).includes('/assets/fankit/firecrackerTower-1.webp'), 'merge recommendation uses exact Firecracker level-one image');
  assert.ok((await page.locator('#available-list img.level-art').evaluateAll((images) => images.map((image) => new URL(image.src).pathname))).includes('/assets/fankit/xBow-14.webp'), 'level-13 X-Bow recommendation uses target level 14 art');
  assert.match(availableText, /\+500 per copy[\s\S]*×5 · \+2,500 total static/);
  assert.ok(availableText.indexOf('Spiky Tower') < availableText.indexOf("Builder's Hut"), 'per-copy delta ranks above group total');
  assert.equal((availableText.match(/Builder's Hut · Lv 6 → 7/g) ?? []).length, 1, 'identical copies are one grouped row');
  assert.match(await page.locator('#plan-list').innerText(), /After step 1|After step 2/);
  assert.doesNotMatch(await page.locator('#available-list').innerText(), /Spiky Tower · Lv 2 → 3/);
  const columns = await page.evaluate(() => ({ left: document.querySelector('.inventory-panel').getBoundingClientRect().left, right: document.querySelector('.recommendations-panel').getBoundingClientRect().left }));
  assert.ok(columns.left < columns.right);

  await page.locator('#goal').fill('177010');
  assert.equal(await page.locator('#goal-strategy').isVisible(), true);
  await page.getByRole('button', { name: 'Fastest found' }).click();
  assert.equal(await page.locator('#builder-plans').isVisible(), true);
  const builderResults = await page.locator('#builder-results').innerText();
  assert.match(builderResults, /1 builder[\s\S]*2 builders[\s\S]*5 builders/);
  assert.match(builderResults, /14d 11h/, 'existing export timer anchors schedule estimates');
  const perBuilderResults = await page.locator('.builder-result').allInnerTexts();
  assert.match(perBuilderResults[0], /1 builder[\s\S]*14d 11h/, 'the only builder waits on the active multi-archer timer');
  assert.match(perBuilderResults[1], /2 builders[\s\S]*Instant/, 'a legal zero-duration build can finish on the free builder before the unrelated active timer');
  assert.doesNotMatch(await page.locator('#available-list').innerText(), /Build (?:Multi-Archer Tower|Ricochet Cannon|Multi-Gear Tower|Super Wizard Tower|Eagle Artillery)/);
  assert.match(await page.locator('#recommendation-summary').innerText(), /Fastest-found schedule · optimality not proven|No best-found schedule within this search bound/);
  if (process.env.WEIGHT_LAB_CAPTURE_PREVIEWS === '1') {
    const previewDir = process.env.WEIGHT_LAB_PREVIEW_DIR || 'ops/weights/previews';
    mkdirSync(previewDir, { recursive: true });
    await page.screenshot({ path: `${previewDir}/desktop.png`, fullPage: true });
  }
  await page.setViewportSize({ width: 390, height: 844 });
  const layout = await page.evaluate(() => ({ viewport: document.documentElement.clientWidth, page: document.documentElement.scrollWidth, inventory: document.querySelector('.inventory-panel').getBoundingClientRect().top, recommendations: document.querySelector('.recommendations-panel').getBoundingClientRect().top }));
  assert.ok(layout.page <= layout.viewport, `mobile overflow: ${JSON.stringify(layout)}`);
  assert.ok(layout.inventory < layout.recommendations);
  if (process.env.WEIGHT_LAB_CAPTURE_PREVIEWS === '1') {
    const previewDir = process.env.WEIGHT_LAB_PREVIEW_DIR || 'ops/weights/previews';
    mkdirSync(previewDir, { recursive: true });
    await page.screenshot({ path: `${previewDir}/mobile.png`, fullPage: true });
  }

  await page.getByRole('button', { name: 'Biggest gains' }).click();
  await page.locator('#goal').fill('181500');
  assert.match(await page.locator('#recommendation-summary').innerText(), /straddles the goal/);
  await page.locator('#goal').fill('177000');
  assert.match(await page.locator('#recommendation-summary').innerText(), /Current measured weight meets the goal/);
  await page.locator('#goal').fill('10000000');
  assert.match(await page.locator('#recommendation-summary').innerText(), /stays below goal/);

  await page.locator('#village-json').fill('{');
  assert.equal(await page.locator('#recommendation-summary').isVisible(), false);
  assert.match(await page.locator('#import-message').innerText(), /valid JSON/);
  await page.locator('#baseline').fill('38000');
  const th10 = JSON.stringify({ timestamp: new Date().toISOString(), buildings: [
    { data: 1000001, lvl: 10 }, { data: 1000015, lvl: 1, cnt: 5 }, { data: 1000008, lvl: 10 },
  ] });
  await page.locator('#village-json').fill(th10);
  assert.match(await page.locator('#town-hall-label').innerText(), /Town Hall 10 · 5 builders/);
  assert.match(await page.locator('#town-hall-label').getAttribute('aria-label'), /5 builders.*5 Builder Huts/i);
  assert.equal(await page.locator('#baseline').inputValue(), '38000', 'changing TH never rewrites the raw measurement');
  assert.match(await page.locator('#measurement-result').innerText(), /TH10.*unverified.*38,000.*total visible/i);
  await page.locator('#baseline').fill('87000');
  assert.match(await page.locator('#measurement-result').innerText(), /TH10.*unverified.*87,000.*total visible/i);
  await page.locator('#goal').fill('200000');
  assert.equal(await page.locator('#goal').inputValue(), '200000', 'goals remain total visible weight and are never scaled');
  assert.match(await page.locator('#recommendation-summary').innerText(), /Goal 200,000/);
  await page.setViewportSize({ width: 1440, height: 1000 });
  assert.ok((await page.locator('#plan-list .plan-step').count()) > 0);
  const desktopFallbackSlots = await page.locator('.level-art-placeholder').evaluateAll((nodes) => nodes.map((node) => ({ width: node.getBoundingClientRect().width, height: node.getBoundingClientRect().height })));
  assert.ok(desktopFallbackSlots.length > 0 && desktopFallbackSlots.every(({ width, height }) => width === height), 'unmapped level art uses square placeholders');
  if (process.env.WEIGHT_LAB_CAPTURE_PREVIEWS === '1') {
    const previewDir = process.env.WEIGHT_LAB_PREVIEW_DIR || 'ops/weights/previews';
    await page.screenshot({ path: `${previewDir}/storage-th10-desktop.png`, fullPage: true });
  }
  await page.setViewportSize({ width: 390, height: 844 });
  const th10Mobile = await page.evaluate(() => ({ viewport: document.documentElement.clientWidth, page: document.documentElement.scrollWidth }));
  assert.ok(th10Mobile.page <= th10Mobile.viewport, `TH10 mobile overflow: ${JSON.stringify(th10Mobile)}`);
  const mobileFallbackSlots = await page.locator('.level-art-placeholder').evaluateAll((nodes) => nodes.map((node) => ({ width: node.getBoundingClientRect().width, height: node.getBoundingClientRect().height })).filter(({ width, height }) => width > 0 && height > 0));
  assert.ok(mobileFallbackSlots.length > 0 && mobileFallbackSlots.every(({ width, height }) => Math.abs(width - height) < 0.1), `mobile fallback art remains square and undistorted: ${JSON.stringify(mobileFallbackSlots)}`);
  if (process.env.WEIGHT_LAB_CAPTURE_PREVIEWS === '1') {
    const previewDir = process.env.WEIGHT_LAB_PREVIEW_DIR || 'ops/weights/previews';
    await page.screenshot({ path: `${previewDir}/storage-th10-mobile.png`, fullPage: true });
  }
  await page.locator('#baseline').fill('17400');
  await page.locator('[data-measurement-mode="storage"]').focus();
  await page.keyboard.press('Enter');
  assert.equal(await page.locator('#baseline').inputValue(), '17400', 'single-storage conversion preserves the raw TH10 entry');
  assert.match(await page.locator('#measurement-result').innerText(), /TH10.*× 5 = 87,000 total visible weight/);
  assert.match(await page.locator('#recommendation-summary').innerText(), /Goal 200,000/, 'the goal remains a total visible-weight value after conversion');
  await page.locator('#village-json').fill(village);
  assert.equal(await page.locator('#baseline').inputValue(), '17400', 'changing to TH19 never converts the stored raw input again');
  assert.match(await page.locator('#measurement-result').innerText(), /× 5 = 87,000 total visible weight/);
  await page.locator('[data-measurement-mode="total"]').click();
  assert.match(await page.locator('#measurement-result').innerText(), /Total mode.*17,400 stays total visible weight/);
  await page.locator('[data-measurement-mode="auto"]').click();
  await page.locator('#baseline').fill('38000');
  assert.match(await page.locator('#measurement-result').innerText(), /Auto detected one storage × 5 = 190,000 total visible weight/);
  await page.locator('#baseline').fill('38001');
  assert.match(await page.locator('#measurement-result').innerText(), /38,001.*total visible weight/);
  assert.ok(requests.every(({ url }) => new URL(url).origin === 'http://127.0.0.1:8766'));
  assert.ok(requests.every(({ method }) => method === 'GET'));
  assert.equal(requests.some(({ url }) => url.includes('/research-intake/') || url.includes('/api/')), false);
});
