import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdirSync } from 'node:fs';
import { recommendationItems } from './weight-data.mjs';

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
  assert.match(await page.locator('#import-message').innerText(), /Nothing is sent or saved/);
  assert.equal(await page.locator('#results').isVisible(), false);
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
  const text = (selector) => page.locator(selector).innerText();
  const paths = (selector) => page.locator(selector).evaluateAll((images) => images.filter((image) => image.getAttribute('src')).map((image) => new URL(image.src).pathname));
  const openGroup = async (name) => page.locator('#inventory-list details').filter({ has: page.locator('summary', { hasText: name }) }).evaluate((node) => { node.open = true; });
  const showInterpretation = async () => page.locator('#measure-help').evaluate((node) => { node.open = true; });
  const replaceVillage = async (json) => { await page.locator('#replace').click(); await page.locator('#village-json').fill(json); };
  const schedulesDone = () => page.waitForFunction(() => { const counts = [...document.querySelectorAll('#builder-count button')]; return counts.length > 0 && counts.every((node) => !node.textContent.includes('Working')); }, null, { timeout: 20_000 });
  const capture = async (name) => {
    if (process.env.WEIGHT_LAB_CAPTURE_PREVIEWS !== '1') return;
    const previewDir = process.env.WEIGHT_LAB_PREVIEW_DIR || 'ops/weights/previews';
    mkdirSync(previewDir, { recursive: true });
    await page.evaluate(async () => { for (let y = 0; y < document.documentElement.scrollHeight; y += 500) { window.scrollTo(0, y); await new Promise((resolve) => setTimeout(resolve, 120)); } window.scrollTo(0, 0); });
    await page.waitForLoadState('networkidle');
    await page.waitForTimeout(300);
    await page.screenshot({ path: `${previewDir}/${name}.png`, fullPage: true });
  };

  await page.locator('#village-json').fill(village);
  assert.match(await text('#town-hall-label'), /Town Hall 19/, `page errors: ${pageErrors.join('; ')}`);
  assert.match(await page.locator('#import-message').textContent(), /defense, trap and wall groups read, 1 building now/);
  assert.equal(await page.locator('#village-json').isVisible(), false, 'a parsed export folds into its summary');
  assert.equal(await page.locator('#active-builds').isVisible(), true);
  assert.match(await text('#active-list'), /Multi-Archer Tower[\s\S]*Level 4 to 5/);
  assert.match(await text('#active-list'), /left/);
  const activeDetailsInitial = await text('#active-list li');
  assert.match(activeDetailsInitial, /Level 4 to 5(?!, )/);
  assert.doesNotMatch(activeDetailsInitial, /[\uFFFD\u0000-\u0009\u000B-\u001F\u007F]/);
  await page.locator('#active-list li').first().evaluate((node) => { node.dataset.kept = 'yes'; });
  await page.waitForTimeout(1100);
  const activeDetailsTick = await text('#active-list li');
  assert.match(activeDetailsTick, /Level 4 to 5(?!, )/);
  assert.doesNotMatch(activeDetailsTick, /[\uFFFD\u0000-\u0009\u000B-\u001F\u007F]/);
  assert.equal(await page.locator('#active-list li').first().getAttribute('data-kept'), 'yes', 'the countdown never rebuilds the row or its artwork');
  for (const name of ['Traps', 'Walls', 'Troops', 'Heroes', 'Not recognized']) await openGroup(name);
  assert.match(await text('#inventory-list'), /Traps[\s\S]*Bomb/);
  assert.match(await text('#inventory-list'), /Walls[\s\S]*Wall/);
  assert.match(await text('#inventory-list'), /Troops[\s\S]*Barbarian/);
  assert.match(await text('#inventory-list'), /Heroes[\s\S]*Barbarian King/);
  assert.match(await text('#inventory-list'), /Unknown building #9999999/);
  assert.match(await page.locator('.notes').textContent(), /don't count toward defensive weight/);
  await page.locator('#inventory-list').scrollIntoViewIfNeeded();
  await page.waitForFunction(() => { const images = [...document.querySelectorAll('.art img[src]')]; return images.length >= 3 && images.every((image) => image.complete && image.naturalWidth > 0); });
  const inventoryArt = await paths('#inventory-list .art img');
  for (const name of ['spikyTower-1', 'scattershot-7', 'xBow-13']) assert.ok(inventoryArt.some((path) => path.endsWith(`/${name}.webp`)), `${name} uses exact official art`);
  const artDimensions = await page.locator('.art img[src]').evaluateAll((images) => images.map((image) => ({ path: new URL(image.src).pathname, width: image.getBoundingClientRect().width, height: image.getBoundingClientRect().height })));
  assert.ok(artDimensions.some((image) => image.path.endsWith('/xBow-13.webp') && image.width >= 40 && image.height >= 40), 'official current-level art is readable in the inventory');
  assert.ok(await page.locator('.art img').evaluateAll((images) => images.every((image) => image.alt === '' && image.closest('[aria-hidden="true"]'))), 'adjacent text labels images as decorative');

  await page.locator('#baseline').fill('38000');
  assert.equal(await page.locator('#baseline').inputValue(), '38000', 'the raw entered storage value stays in the field');
  assert.match(await text('#measurement-result'), /One storage.*5.*190,000.*total/i);
  await page.locator('#baseline').fill('38001');
  assert.match(await text('#measurement-result'), /Read as the total/i, 'the value above the storage boundary is not multiplied');
  await page.locator('#baseline').fill('177000');
  const best = (await page.locator('#available-list li strong').first().innerText()).trim();
  assert.ok((await text('#headline')).includes(best), 'the headline names the top-ranked upgrade');
  const order = await page.evaluate(() => { const top = (selector) => document.querySelector(selector).getBoundingClientRect().top; const list = getComputedStyle(document.querySelector('#available-list')); return { answer: top('#headline'), plan: top('#lineup'), active: top('#active-builds'), available: top('#available-list'), inventory: top('#inventory-list'), maxHeight: list.maxHeight, overflowY: list.overflowY }; });
  assert.ok(order.answer < order.plan && order.plan < order.available, 'the answer and cumulative plan appear before the immediate alternatives');
  assert.ok(order.active < order.inventory);
  assert.equal(order.maxHeight, 'none', 'the available-now list does not trap the plan below a nested scroll area');
  assert.notEqual(order.overflowY, 'auto');
  assert.equal(await page.locator('#lineup li').count(), 5);
  assert.match(await text('#after'), /After steps 1 to 5: about [\d,]+$/, 'the track shows one cumulative estimate');
  assert.match(await text('#track .accuracy'), /Ranked with exact game data.*estimates, give or take 25%/);
  assert.doesNotMatch(await text('body'), /\d–\d/, 'gains are single numbers, not ranges');
  const help = page.locator('.notes details').first();
  await help.locator('summary').focus();
  await page.keyboard.press('Enter');
  assert.equal(await help.evaluate((node) => node.open), true, 'the estimate explanation opens from the keyboard');
  assert.match(await help.innerText(), /StrengthWeight[\s\S]*7% to 12%[\s\S]*search is limited/i);
  await page.keyboard.press('Enter');
  assert.equal(await help.evaluate((node) => node.open), false, 'the explanation can be dismissed');
  if (await page.locator('#more').isVisible()) await page.locator('#more').click();
  const availableText = await text('#available-list');
  assert.match(availableText, /Spiky Tower\s+Level 1 to 2, 2 copies[\s\S]*?1,000 StrengthWeight/);
  assert.match(availableText, /Builder's Hut\s+Level 6 to 7, 5 copies[\s\S]*?500 StrengthWeight/);
  await page.locator('#available-list li', { hasText: 'Firecracker Tower' }).first().scrollIntoViewIfNeeded();
  await page.locator('#available-list li', { hasText: 'X-Bow' }).first().scrollIntoViewIfNeeded();
  await page.waitForFunction(() => document.querySelector('#available-list img[src$="/xBow-14.webp"]') && document.querySelector('.art img[src$="/firecrackerTower-1.webp"]'));
  assert.ok((await paths('.art img')).includes('/assets/fankit/firecrackerTower-1.webp'), 'merge recommendation uses exact Firecracker level-one image');
  assert.ok((await paths('#available-list .art img')).includes('/assets/fankit/xBow-14.webp'), 'level-13 X-Bow recommendation uses target level 14 art');
  assert.ok(availableText.indexOf('Spiky Tower') < availableText.indexOf("Builder's Hut"), 'per-copy delta ranks above group total');
  assert.equal((availableText.match(/Builder's Hut\s+Level 6 to 7/g) ?? []).length, 1, 'identical copies are one grouped row');
  assert.match(await text('#lineup'), /1\. [\s\S]*2\. /, 'the plan keeps its step order');
  assert.doesNotMatch(availableText, /Spiky Tower\s+Level 2 to 3/);
  const planNames = await page.locator('#lineup .cap').evaluateAll((nodes) => nodes.map((node) => node.innerText.match(/\d+\. (.+)/)[1]));
  assert.equal(new Set(planNames).size, planNames.length, 'the plan lists each upgrade once');
  const steps = await page.locator('#lineup li').evaluateAll((nodes) => nodes.map((node) => node.getBoundingClientRect().left));
  assert.deepEqual(steps, [...steps].sort((a, b) => a - b), 'steps stand left to right in rank order');
  for (const width of [1440, 1024, 700, 390]) {
    await page.setViewportSize({ width, height: 1000 });
    // The phone horizon is measured after a resize, so give the observer a moment to settle.
    const sunClear = await page.waitForFunction(() => { const node = document.querySelector('#lineup li'); const style = getComputedStyle(node, '::before'); const height = parseFloat(style.height); return height > 50 && node.clientHeight - parseFloat(style.bottom) - height >= 0; }, null, { timeout: 3000 }).catch(() => null);
    assert.ok(sunClear, `the sun stays below the text above it at ${width}px`);
    const boxes = await page.locator('#lineup .cap b').evaluateAll((nodes) => nodes.map((node) => { const range = document.createRange(); range.selectNodeContents(node); const { left, right, top, bottom } = range.getBoundingClientRect(); return { left, right, top, bottom }; }));
    for (const [index, box] of boxes.entries()) {
      assert.ok(box.left >= 0 && box.right <= width, `gain ${index + 1} stays on screen at ${width}px`);
      const next = boxes[index + 1];
      assert.ok(!next || next.left >= box.right || next.top >= box.bottom, `gains ${index + 1} and ${index + 2} never overlap at ${width}px`);
    }
  }
  await page.setViewportSize({ width: 1440, height: 1000 });

  await page.locator('#goal').fill('177010');
  assert.equal(await page.locator('#goal-strategy').isVisible(), true);
  await page.getByRole('button', { name: 'Fastest to goal' }).click();
  assert.equal(await page.locator('#builder-plans').isVisible(), true);
  await schedulesDone();
  assert.match(await text('#builder-count'), /1 builder[\s\S]*2 builders[\s\S]*5 builders/);
  const perBuilderResults = await page.locator('#builder-count button').allInnerTexts();
  assert.equal(perBuilderResults.length, 5);
  assert.match(perBuilderResults[0], /14d 11h[\s\S]*1 builder/, 'the only builder waits on the active multi-archer timer');
  assert.match(perBuilderResults[1], /Instant[\s\S]*2 builders/, 'a legal zero-duration build can finish on the free builder before the unrelated active timer');
  assert.doesNotMatch(availableText, /(?:Multi-Archer Tower|Ricochet Cannon|Multi-Gear Tower|Super Wizard Tower|Eagle Artillery)\s+New at level 1/);
  assert.match(await text('#headline'), /^Reach 177,010|No fast route found/);
  assert.match(await text('#subline'), /Fastest schedule found|Try a lower goal/);
  await page.locator('#builder-count button').nth(1).focus();
  await page.keyboard.press('Enter');
  assert.equal(await page.locator('#builder-count button').nth(1).getAttribute('aria-pressed'), 'true');
  assert.match(await page.evaluate(() => document.activeElement.textContent), /2 builders/, 'choosing a builder count keeps keyboard focus');
  await page.locator('#goal').fill('181500');
  await schedulesDone();
  await capture('desktop-fastest');
  await page.getByRole('button', { name: 'Biggest gains' }).click();
  await capture('desktop');
  await page.setViewportSize({ width: 390, height: 844 });
  const layout = await page.evaluate(() => ({ viewport: document.documentElement.clientWidth, page: document.documentElement.scrollWidth, inventory: document.querySelector('#inventory-list').getBoundingClientRect().top, recommendations: document.querySelector('#headline').getBoundingClientRect().top }));
  assert.ok(layout.page <= layout.viewport, `mobile overflow: ${JSON.stringify(layout)}`);
  assert.ok(layout.recommendations < layout.inventory);
  await capture('mobile');

  assert.match(await text('#outcome'), /should reach your goal/);
  await page.locator('#goal').fill('177000');
  assert.match(await text('#outcome'), /already at your goal/);
  await page.locator('#goal').fill('10000000');
  assert.match(await text('#outcome'), /would leave you short/);

  await replaceVillage('{');
  assert.equal(await page.locator('#results').isVisible(), false);
  assert.equal(await page.locator('#track').isVisible(), false);
  assert.match(await text('#import-message'), /valid JSON/);
  await page.locator('#baseline').fill('38000');
  const th10 = JSON.stringify({ timestamp: new Date().toISOString(), buildings: [
    { data: 1000001, lvl: 10 }, { data: 1000015, lvl: 1, cnt: 5 }, { data: 1000008, lvl: 10 },
  ] });
  await page.locator('#village-json').fill(th10);
  assert.match(await text('#town-hall-label'), /Town Hall 10, 5 builders/);
  assert.equal(await page.locator('#baseline').inputValue(), '38000', 'changing TH never rewrites the raw measurement');
  assert.match(await text('#measurement-result'), /Read as the total.*choose One storage/i);
  assert.match(await text('#now-num'), /38,000/);
  await page.locator('#baseline').fill('87000');
  assert.match(await text('#measurement-result'), /Read as the total/i);
  assert.match(await text('#now-num'), /87,000/);
  await page.locator('#goal').fill('200000');
  assert.equal(await page.locator('#goal').inputValue(), '200000', 'goals remain total visible weight and are never scaled');
  assert.match(await text('#goal-num'), /200,000/);
  await page.setViewportSize({ width: 1440, height: 1000 });
  assert.ok((await page.locator('#lineup li').count()) > 0);
  const slots = () => page.locator('.art-none').evaluateAll((nodes) => nodes.map((node) => ({ width: node.getBoundingClientRect().width, height: node.getBoundingClientRect().height })).filter(({ width, height }) => width > 0 && height > 0));
  const desktopFallbackSlots = await slots();
  assert.ok(desktopFallbackSlots.length > 0 && desktopFallbackSlots.every(({ width, height }) => Math.abs(width - height) < 0.1), 'unmapped level art uses square placeholders');
  await capture('storage-th10-desktop');
  await page.setViewportSize({ width: 390, height: 844 });
  const th10Mobile = await page.evaluate(() => ({ viewport: document.documentElement.clientWidth, page: document.documentElement.scrollWidth }));
  assert.ok(th10Mobile.page <= th10Mobile.viewport, `TH10 mobile overflow: ${JSON.stringify(th10Mobile)}`);
  const mobileFallbackSlots = await slots();
  assert.ok(mobileFallbackSlots.length > 0 && mobileFallbackSlots.every(({ width, height }) => Math.abs(width - height) < 0.1), `mobile fallback art remains square and undistorted: ${JSON.stringify(mobileFallbackSlots)}`);
  await capture('storage-th10-mobile');
  await page.locator('#baseline').fill('17400');
  await showInterpretation();
  await page.locator('[data-measurement-mode="storage"]').focus();
  await page.keyboard.press('Enter');
  assert.equal(await page.locator('#baseline').inputValue(), '17400', 'single-storage conversion preserves the raw TH10 entry');
  assert.match(await text('#measurement-result'), /× 5 = 87,000 total/);
  assert.match(await text('#goal-num'), /200,000/, 'the goal remains a total visible-weight value after conversion');
  await replaceVillage(village);
  assert.equal(await page.locator('#baseline').inputValue(), '17400', 'changing to TH19 never converts the stored raw input again');
  assert.match(await text('#measurement-result'), /× 5 = 87,000 total/);
  await page.locator('[data-measurement-mode="total"]').click();
  assert.match(await text('#measurement-result'), /Read as the total/);
  assert.match(await text('#now-num'), /17,400/);
  await page.locator('[data-measurement-mode="auto"]').click();
  await page.locator('#baseline').fill('38000');
  assert.match(await text('#measurement-result'), /One storage × 5 = 190,000 total/);
  await page.locator('#baseline').fill('38001');
  assert.match(await text('#measurement-result'), /Read as the total/);
  assert.match(await text('#now-num'), /38,001/);
  await page.setViewportSize({ width: 320, height: 640 });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), 'no sideways scrolling on the narrowest phones');

  // Several copies of equally valuable upgrades make the plan alternate between them.
  const left = { ricochetCannon: 4, spikyTower: 1, firecrackerTower: 1 };
  const maxed = Object.values(recommendationItems).filter((spec) => spec.villageLimitByTownHall[19]).map((spec) => ({ data: spec.id, cnt: spec.villageLimitByTownHall[19], lvl: left[spec.key] ?? Math.max(...Object.keys(spec.staticWeight).map(Number).filter((level) => (spec.requiredTownHall[level] ?? 0) <= 19)), trap: spec.category === 'trap' }));
  await replaceVillage(JSON.stringify({ timestamp: new Date().toISOString(), buildings: [{ data: 1000001, lvl: 19 }, ...maxed.filter(({ trap }) => !trap)], traps: maxed.filter(({ trap }) => trap) }));
  const rows = await page.locator('#lineup .cap').evaluateAll((nodes) => nodes.map((node) => node.innerText.replace(/\s+/g, ' ').trim()));
  assert.deepEqual(rows, [
    '+95 1. Ricochet Cannon to level 5 +285 for all 3 14d each',
    '+95 2. Firecracker Tower to level 2 +190 for both 15d each',
    '+95 3. Spiky Tower to level 2 +190 for both 15d 12h each',
  ], 'each upgrade is one row that leads with one copy');
  for (const width of [1440, 1024, 820]) {
    await page.setViewportSize({ width, height: 1000 });
    assert.ok(await page.locator('#lineup li').evaluateAll((nodes) => nodes.every((node) => node.querySelector('.cap').lastElementChild.getBoundingClientRect().bottom <= node.getBoundingClientRect().bottom)), `the copies line stays inside the plan at ${width}px`);
  }
  await page.setViewportSize({ width: 320, height: 640 });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), 'the copies line fits the narrowest phones');

  // While the artwork map loads, nothing stands in for the art. Without art, the initials then appear.
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, permissions: ['clipboard-read', 'clipboard-write'] });
  const phone = await context.newPage();
  phone.on('pageerror', (error) => pageErrors.push(error.message));
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  await phone.route('**/manifest.json', async (route) => { await held; await route.abort(); });
  await phone.goto('http://127.0.0.1:8766/?public-assets=1');
  await phone.waitForSelector('#lineup .art', { state: 'attached' });
  assert.equal(await phone.locator('#lineup .art-none').first().isVisible(), false, 'no letter boxes while artwork loads');
  release();
  await phone.locator('#lineup .art-none').first().waitFor({ state: 'visible' });

  // One tap pastes a copied export. An empty or refused clipboard says what to do.
  await phone.evaluate(() => navigator.clipboard.writeText(' '));
  await phone.locator('#paste').click();
  await phone.waitForFunction(() => /clipboard is empty/.test(document.querySelector('#import-message').textContent));
  await phone.evaluate((json) => navigator.clipboard.writeText(json), village);
  await phone.locator('#paste').click();
  await phone.waitForFunction(() => /Town Hall 19/.test(document.querySelector('#town-hall-label').textContent));
  assert.equal(await phone.locator('#paste').isVisible(), false);
  await phone.locator('#replace').click();
  assert.equal(await phone.locator('#paste').isVisible(), true, 'the button is there when replacing a village');
  await phone.evaluate(() => { navigator.clipboard.readText = () => Promise.reject(new Error('denied')); });
  await phone.locator('#paste').click();
  await phone.waitForFunction(() => /Paste into the box/.test(document.querySelector('#import-message').textContent));
  assert.equal(await phone.evaluate(() => document.activeElement.id), 'village-json');
  await context.close();

  assert.deepEqual(pageErrors, []);
  assert.ok(requests.every(({ url }) => new URL(url).origin === 'http://127.0.0.1:8766'));
  assert.ok(requests.every(({ method }) => method === 'GET'));
  assert.equal(requests.some(({ url }) => url.includes('/research-intake/') || url.includes('/api/')), false);
});
