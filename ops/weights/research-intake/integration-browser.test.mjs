import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

test('real same-origin intake receipt gates browser autofill and deletion removes the active sample', async (t) => {
  const origin = process.env.WEIGHT_LAB_INTEGRATION_URL;
  assert.ok(origin, 'integration-test.sh must provide the disposable Caddy origin');
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium', args: ['--no-sandbox'] });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, ignoreHTTPSErrors: true });
  const origins = new Set();
  let requestPayload;
  let receipt;
  page.on('request', (request) => {
    origins.add(new URL(request.url()).origin);
    if (request.method() === 'POST' && request.url().endsWith('/api/research/v1/contributions')) requestPayload = JSON.parse(request.postData());
  });
  await page.goto(`${origin}/?local-import-preview=1&weight-research-preview=1`, { waitUntil: 'networkidle' });
  const now = new Date();
  const exportAt = new Date(now.getTime() - 5 * 60_000).toISOString();
  const captureLocal = await page.evaluate(() => {
    const date = new Date(Date.now() - 3 * 60_000);
    return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
  });
  const exported = JSON.stringify({ tag: '#DO_NOT_SEND', timestamp: exportAt, buildings: [
    { data: 1000001, lvl: 19 }, { data: 1000012, lvl: 17, cnt: 2 },
    { data: 1000019, lvl: 18, cnt: 2 }, { data: 1000009, lvl: 21 }, { data: 1000067, lvl: 7 },
  ] });
  await page.locator('#village-json').fill(exported);
  await page.locator('#apply-import').click();
  assert.equal(await page.locator('#baseline').inputValue(), '', 'import does not apply before receipt');
  await page.locator('#research-measurement-value').fill('177000');
  await page.locator('#research-capture-at').fill(captureLocal);
  await page.locator('#research-capture-method').selectOption('friendlyChallenge');
  await page.locator('#research-consent').check();
  const receiptResponse = page.waitForResponse((response) => response.url().endsWith('/api/research/v1/contributions') && response.status() === 201);
  await page.locator('#submit-contribution').click();
  receipt = await (await receiptResponse).json();
  await page.waitForFunction(() => document.querySelector('#contribution-status').textContent.includes('Receipt'));
  assert.equal(await page.locator('#baseline').inputValue(), '177000');
  assert.equal(await page.locator('[name="inv-airDefense-17"]').inputValue(), '2');
  assert.equal(await page.locator('#download-delete-receipt').isVisible(), true);
  assert.deepEqual(Object.keys(requestPayload).sort(), ['consent', 'consentVersion', 'defenses', 'exportCapturedAt', 'measurement', 'schemaVersion', 'source', 'townHall']);
  assert.equal(JSON.stringify(requestPayload).includes('DO_NOT_SEND'), false);
  assert.deepEqual([...origins], [origin]);
  assert.ok(receipt?.receiptId && receipt?.deleteToken);

  await page.locator('#research-evidence-file').setInputFiles(process.env.WEIGHT_LAB_TEST_IMAGE);
  await page.locator('#submit-evidence').click();
  await page.waitForFunction(() => document.querySelector('#evidence-status').textContent.includes('not verified evidence'));

  const deletion = await page.evaluate(async ({ receiptId, deleteToken }) => {
    const response = await fetch(`/api/research/v1/contributions/${receiptId}/delete`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deleteToken }),
    });
    return { status: response.status, body: await response.json() };
  }, receipt);
  assert.equal(deletion.status, 200);
  assert.equal(deletion.body.activeStoreDeleted, true);
});
