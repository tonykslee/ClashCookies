import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

test('desktop and mobile calculator flow, stale-result clearing, and merge-only controls', async (t) => {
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
  await page.goto('http://127.0.0.1:8766/', { waitUntil: 'networkidle' });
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
