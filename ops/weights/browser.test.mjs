import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

test('gated village import preview and desktop/mobile calculator flow without network requests', async (t) => {
  const server = spawn('python3', ['ops/weights/preview.py'], { cwd: process.cwd(), stdio: 'ignore' });
  let browser;
  t.after(async () => {
    await browser?.close();
    server.kill('SIGTERM');
  });
  for (let attempt = 0; attempt < 40; attempt += 1) {
    try { if ((await fetch('http://127.0.0.1:8766/')).ok) break; } catch {}
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium', args: ['--no-sandbox'] });
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const requestedOrigins = new Set();
  page.on('request', (request) => requestedOrigins.add(new URL(request.url()).origin));
  const manualPage = await browser.newPage();
  await manualPage.goto('http://127.0.0.1:8766/', { waitUntil: 'networkidle' });
  assert.equal(await manualPage.locator('#local-import-preview').isVisible(), false, 'production-default UI remains gated');
  await manualPage.close();
  await page.goto('http://127.0.0.1:8766/?local-import-preview=1', { waitUntil: 'networkidle' });
  assert.equal(await page.locator('#local-import-preview').isVisible(), true);
  assert.equal(await page.locator('#town-hall').inputValue(), '19');
  assert.equal(await page.locator('#actions input').first().getAttribute('max'), '2');
  assert.equal(await page.locator('#catalog-sources-list li').count(), 9);
  assert.match(await page.locator('#catalog-sources-list').textContent(), /ClashKing static 71ed75d6d186 captured 2026-11-23/);
  await page.locator('#baseline').fill('177000');
  await page.locator('#actions input').first().fill('2');
  await page.locator('button[type="submit"]').click();
  assert.equal(await page.locator('#static-delta').innerText(), '+48,000');
  assert.equal(await page.locator('#results').isVisible(), true);
  const action = page.locator('#actions select').first();
  assert.equal(await action.locator('option').evaluateAll((items) => items.some((item) => item.textContent.includes('Build · Firecracker'))), false);
  assert.equal(await action.locator('option').evaluateAll((items) => items.some((item) => item.textContent.includes('Merge · Firecracker'))), true);
  assert.equal(await action.locator('option').evaluateAll((items) => items.some((item) => item.textContent.includes('Upgrade · Firecracker Tower 1 → 2'))), true);

  const upgrade = await action.locator('option').evaluateAll((items) => items.find((item) => item.textContent.includes('Upgrade · Air Defense 16 → 17'))?.value);
  await page.locator('[name="inv-airDefense-16"]').fill('1');
  await action.selectOption(upgrade);
  await page.locator('#actions input').first().fill('1');
  assert.equal(await page.locator('#results').isVisible(), false, 'editing clears a previously calculated result');
  await page.locator('button[type="submit"]').click();
  assert.equal(await page.locator('#results').isVisible(), true);
  assert.equal(await page.locator('#static-delta').innerText(), '+350');

  const exported = JSON.stringify({ tag: '#IGNORED', timestamp: '2026-12-24T18:00:00Z', buildings: [
    { data: 1000001, lvl: 19 },
    { data: 1000012, lvl: 16, cnt: 3 },
    { data: 1000019, lvl: 18, cnt: 2 },
    { data: 1000084, lvl: 4, timer: 1251351 },
    { data: 1000084, lvl: 4 },
    { data: 1000108, lvl: 1 },
    { data: 1000107, lvl: 0, cnt: 2, timer: 1200 },
    { data: 1000009, lvl: 21 },
    { data: 1000067, lvl: 7 },
    { data: 1000097, types: [{ id: 1 }] },
    { data: 1000040, lvl: 10, village: 'builderBase' },
    { data: 9999999, lvl: 100 },
  ], traps: [{ data: 1000033, lvl: 8 }], heroes: [{ data: 1000002, lvl: 100 }] });
  await page.locator('#baseline').fill('177000');
  await page.locator('#village-json').fill(exported);
  await page.locator('#apply-import').click();
  assert.equal(await page.locator('#town-hall').inputValue(), '19');
  assert.equal(await page.locator('[name="inv-airDefense-16"]').inputValue(), '3');
  assert.equal(await page.locator('[name="inv-hiddenTesla-18"]').inputValue(), '2');
  assert.equal(await page.locator('[name="inv-multiArcherTower-4"]').inputValue(), '2');
  assert.equal(await page.locator('[name="inv-multiArcherTower-4"]').getAttribute('data-pending-count'), '1');
  assert.match(await page.locator('.pending-hint').filter({ hasText: 'currently upgrading' }).first().innerText(), /counted at this level/i);
  assert.equal(await page.locator('[name="inv-firecrackerTower-1"]').inputValue(), '1');
  assert.equal(await page.locator('[name="archerTower21"]').inputValue(), '1');
  assert.equal(await page.locator('#baseline').inputValue(), '177000', 'baseline remains manual');
  assert.match(await page.locator('#import-message').innerText(), /1 unrelated building record left unmodeled/);
  assert.match(await page.locator('#import-message').innerText(), /partial coverage/);
  await page.locator('#actions select').first().selectOption('none');
  await page.locator('button[type="submit"]').click();
  assert.equal(await page.locator('#static-delta').innerText(), '+0');
  await page.locator('#actions select').first().selectOption('build|spikyTower|1');
  await page.locator('button[type="submit"]').click();
  assert.match(await page.locator('#message').innerText(), /verified Spiky Tower village limit is 2/);
  assert.equal(await page.locator('#results').isVisible(), false, 'constructing unmodeled copies reserve the build cap');
  await page.locator('#actions select').first().selectOption('none');
  await page.locator('button[type="submit"]').click();
  await page.locator('#actions select').first().selectOption('upgrade|multiArcherTower|4');
  await page.locator('#actions input').first().fill('1');
  await page.locator('button[type="submit"]').click();
  assert.equal(await page.locator('#results').isVisible(), true, 'idle copies remain usable during another copy’s upgrade');
  await page.locator('#actions input').first().fill('2');
  await page.locator('button[type="submit"]').click();
  assert.match(await page.locator('#message').innerText(), /Only 1 Multi-Archer Tower level 4 copies are idle/);
  assert.equal(await page.locator('#results').isVisible(), false);

  const beforeInvalid = await page.locator('[name="inv-airDefense-16"]').inputValue();
  await page.locator('#village-json').fill(JSON.stringify({ timestamp: '2026-12-24T18:00:00Z', buildings: [
    { data: 1000001, lvl: 19 },
    { data: 1000012, lvl: '16' },
  ] }));
  await page.locator('#apply-import').click();
  assert.equal(await page.locator('#results').isVisible(), false, 'rejected changes clear stale results');
  assert.match(await page.locator('#import-message').innerText(), /native export values must be JSON integers/);
  assert.equal(await page.locator('[name="inv-airDefense-16"]').inputValue(), beforeInvalid, 'invalid import leaves all manual fields untouched');
  await page.locator('#village-file').setInputFiles({ name: 'synthetic-village.json', mimeType: 'application/json', buffer: Buffer.from(exported) });
  assert.equal(await page.locator('[name="inv-airDefense-16"]').inputValue(), '3', 'file picker uses the same parser');

  await action.selectOption('none');
  await page.locator('button[type="submit"]').click();
  assert.equal(await page.locator('#static-delta').innerText(), '+0');
  assert.equal(await page.locator('#estimate-range').innerText(), '177,000–177,000');
  await page.locator('#baseline').fill('');
  await page.locator('button[type="submit"]').click();
  assert.match(await page.locator('#message').innerText(), /required/);
  assert.equal(await page.locator('#results').isVisible(), false);
  await page.locator('#town-hall').selectOption('17');
  assert.ok((await page.locator('#inventory-grid').innerText()).includes('Multi-Gear Tower'));
  assert.equal(await page.locator('#inventory-grid').locator('[name="inv-spikyTower-1"]').count(), 0);
  assert.match(await page.locator('#catalog-sources-list').textContent(), /TH17 copy count/);
  await page.locator('[name="inv-airDefense-14"]').fill('1');

  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator('#baseline').fill('177000');
  await page.locator('button[type="submit"]').click();
  assert.equal(await page.locator('#results').isVisible(), true);
  const dimensions = await page.evaluate(() => ({ viewport: document.documentElement.clientWidth, page: document.documentElement.scrollWidth }));
  assert.ok(dimensions.page <= dimensions.viewport, `mobile page overflowed: ${JSON.stringify(dimensions)}`);
  assert.deepEqual([...requestedOrigins], ['http://127.0.0.1:8766']);
});

test('research preview applies imported values only after a same-origin receipt and keeps manual use available', async (t) => {
  const server = spawn('python3', ['ops/weights/preview.py'], { cwd: process.cwd(), stdio: 'ignore' });
  let browser;
  t.after(async () => { await browser?.close(); server.kill('SIGTERM'); });
  for (let attempt = 0; attempt < 40; attempt += 1) {
    try { if ((await fetch('http://127.0.0.1:8766/')).ok) break; } catch {}
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium', args: ['--no-sandbox'] });
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const origins = new Set();
  const sentPayloads = [];
  page.on('request', (request) => {
    origins.add(new URL(request.url()).origin);
    if (request.method() === 'POST') sentPayloads.push(JSON.parse(request.postData()));
  });
  await page.goto('http://127.0.0.1:8766/?local-import-preview=1&weight-research-preview=1', { waitUntil: 'networkidle' });
  const exported = JSON.stringify({ tag: '#SYNTHETIC_PRIVATE_TAG', timestamp: '2026-12-24T18:00:00Z', buildings: [
    { data: 1000001, lvl: 19 }, { data: 1000012, lvl: 16, cnt: 3 },
    { data: 1000084, lvl: 4, timer: 1251351 }, { data: 1000009, lvl: 21 }, { data: 1000067, lvl: 7 },
    { data: 1000097, types: [{ id: 1 }] }, { data: 1000040, lvl: 10, village: 'builderBase' },
  ], traps: [{ data: 1000033, lvl: 8 }] });
  await page.locator('#village-json').fill(exported);
  await page.locator('#apply-import').click();
  assert.equal(await page.locator('#town-hall').inputValue(), '19');
  assert.equal(await page.locator('#baseline').inputValue(), '');
  assert.match(await page.locator('#import-message').innerText(), /stay unapplied until the service returns a durable receipt/);
  const recentLocalTime = await page.evaluate(() => {
    const date = new Date(Date.now() - 5 * 60 * 1000);
    return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
  });
  await page.locator('#research-measurement-value').fill('1');
  await page.locator('#research-capture-at').fill(recentLocalTime);
  await page.locator('#research-capture-method').selectOption('battleDayWar');
  await page.locator('#research-consent').check();
  assert.equal(await page.locator('#submit-contribution').isEnabled(), true);
  await page.locator('#submit-contribution').click();
  await page.waitForFunction(() => document.querySelector('#contribution-status').textContent.includes('Synthetic local preview failure'));
  assert.equal(await page.locator('#baseline').inputValue(), '', 'failed receipt leaves import-derived baseline unapplied');
  await page.locator('#baseline').fill('177000');
  await page.locator('button[type="submit"]').click();
  assert.equal(await page.locator('#results').isVisible(), true, 'manual entry still works after a contribution service error');
  await page.locator('#research-measurement-value').fill('177000');
  await page.locator('#submit-contribution').click();
  await page.waitForFunction(() => document.querySelector('#contribution-status').textContent.includes('Receipt'));
  assert.equal(await page.locator('#results').isVisible(), false, 'receipt-backed autofill clears an estimate calculated before the changed inputs');
  assert.equal(await page.locator('#baseline').inputValue(), '177000');
  assert.equal(await page.locator('[name="inv-airDefense-16"]').inputValue(), '3');
  assert.equal(await page.locator('[name="inv-multiArcherTower-4"]').inputValue(), '1');
  assert.equal(await page.locator('[name="inv-multiArcherTower-4"]').getAttribute('data-pending-count'), '1');
  assert.equal(await page.locator('#download-delete-receipt').isVisible(), true);
  const deletionReceiptDownload = page.waitForEvent('download');
  await page.locator('#download-delete-receipt').click();
  assert.equal((await deletionReceiptDownload).suggestedFilename(), 'weight-lab-private-deletion-receipt.json');
  assert.equal(sentPayloads.length, 2);
  for (const payload of sentPayloads) {
    assert.deepEqual(Object.keys(payload).sort(), ['consent', 'consentVersion', 'defenses', 'exportCapturedAt', 'measurement', 'schemaVersion', 'source', 'townHall']);
    assert.equal(payload.schemaVersion, 2);
    assert.equal(payload.consent, true);
    assert.equal(payload.source.parser, 'weight-lab-native-import-v1');
    assert.equal(JSON.stringify(payload).includes('SYNTHETIC_PRIVATE_TAG'), false);
    assert.equal(JSON.stringify(payload).includes('traps'), false);
  }
  await page.locator('#clear-import').click();
  await page.locator('#village-json').fill(exported);
  await page.locator('#apply-import').click();
  await page.locator('#research-measurement-mode').selectOption('warStorage');
  await page.locator('#research-measurement-value').fill('35400');
  await page.locator('#research-consent').check();
  await page.locator('#submit-contribution').click();
  await page.waitForFunction(() => document.querySelector('#contribution-status').textContent.includes('Receipt'));
  assert.equal(await page.locator('#baseline').inputValue(), '177000', 'war storage is converted to visible defensive weight only after a receipt');
  assert.equal(sentPayloads[2].measurement.storageValue, 35400);
  assert.equal('visibleWeight' in sentPayloads[2].measurement, false);
  assert.deepEqual([...origins], ['http://127.0.0.1:8766']);
});
