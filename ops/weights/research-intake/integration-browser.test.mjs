import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

test('real same-origin intake survives a lost receipt response, reviews private evidence, and deletes both stores', async (t) => {
  const origin = process.env.WEIGHT_LAB_INTEGRATION_URL;
  assert.ok(origin, 'integration-test.sh must provide the disposable Caddy origin');
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium', args: ['--no-sandbox'] });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, ignoreHTTPSErrors: true });
  const origins = new Set();
  const idempotencyKeys = [];
  const postBodies = [];
  let requestPayload;
  let receipt;
  await page.addInitScript(() => {
    const realFetch = window.fetch.bind(window);
    let loseOneReceipt = true;
    window.__holdContributionResponse = false;
    window.__releaseContributionResponse = null;
    window.__holdEvidenceResponse = false;
    window.__releaseEvidenceResponse = null;
    window.__holdDeleteResponse = false;
    window.__releaseDeleteResponse = null;
    window.fetch = async (...args) => {
      const response = await realFetch(...args);
      const url = typeof args[0] === 'string' ? args[0] : args[0].url;
      if (loseOneReceipt && url.endsWith('/api/research/v1/contributions')) {
        loseOneReceipt = false;
        throw new TypeError('synthetic lost receipt response after durable server commit');
      }
      if (window.__holdContributionResponse && url.endsWith('/api/research/v1/contributions')) {
        await new Promise((resolve) => { window.__releaseContributionResponse = resolve; });
      }
      if (window.__holdEvidenceResponse && url.endsWith('/evidence')) {
        await new Promise((resolve) => { window.__releaseEvidenceResponse = resolve; });
      }
      if (window.__holdDeleteResponse && url.endsWith('/delete')) {
        await new Promise((resolve) => { window.__releaseDeleteResponse = resolve; });
      }
      return response;
    };
  });
  page.on('request', (request) => {
    origins.add(new URL(request.url()).origin);
    if (request.method() === 'POST') postBodies.push(request.postData() || '');
    if (request.method() === 'POST' && request.url().endsWith('/api/research/v1/contributions')) {
      requestPayload = JSON.parse(request.postData());
      idempotencyKeys.push(request.headers()['idempotency-key']);
    }
  });
  await page.goto(`${origin}/?local-import-preview=1&weight-research-preview=1`, { waitUntil: 'networkidle' });
  const privatePublicStatus = await page.evaluate(async () => {
    const response = await fetch('/_internal/dusk/weight-lab/evidence-claims/v1', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
    });
    return response.status;
  });
  assert.equal(privatePublicStatus, 405, 'public Caddy must not proxy the private admission route');
  const cropPage = await browser.newPage({ ignoreHTTPSErrors: true });
  await cropPage.goto(`${origin}/research-intake/evidence-crop.html`, { waitUntil: 'networkidle' });
  assert.match(await cropPage.title(), /Prepare private evidence/);
  const cropResources = await cropPage.evaluate(() => performance.getEntriesByType('resource').map((entry) => new URL(entry.name).pathname));
  assert.ok(cropResources.includes('/research-intake/evidence-crop.css'));
  assert.ok(cropResources.includes('/research-intake/evidence-crop-ui.mjs'));
  await cropPage.close();
  const pageResources = await page.evaluate(() => performance.getEntriesByType('resource').map((entry) => new URL(entry.name).pathname));
  assert.ok(pageResources.includes('/research-intake/research-catalog.json'));
  const now = new Date();
  const exportAt = new Date(now.getTime() - 5 * 60_000).toISOString();
  const captureLocal = await page.evaluate(() => {
    const date = new Date(Date.now() - 3 * 60_000);
    return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
  });
  const exported = JSON.stringify({ tag: '#DO_NOT_SEND', timestamp: exportAt, buildings: [
    { data: 1000001, lvl: 19 }, { data: 1000010, lvl: 20, cnt: 150 }, { data: 1000012, lvl: 17, cnt: 2 },
    { data: 1000019, lvl: 18, cnt: 2 }, { data: 1000009, lvl: 21 }, { data: 1000067, lvl: 7 },
  ], traps: [{ data: 12000000, lvl: 14, cnt: 2 }], heroes: [{ data: 28000000, lvl: 115 }],
  units: [{ data: 4000000, lvl: 14 }], siege_machines: [{ data: 4000051, lvl: 6 }],
  spells: [{ data: 26000000, lvl: 14 }], pets: [{ data: 73000000, lvl: 15 }], equipment: [{ data: 90000000, lvl: 18 }] });
  await page.locator('#village-json').fill(exported);
  await page.locator('#apply-import').click();
  assert.equal(await page.locator('#baseline').inputValue(), '', 'import does not apply before receipt');
  await page.locator('#research-measurement-value').fill('177000');
  await page.locator('#research-capture-at').fill(captureLocal);
  await page.locator('#research-capture-method').selectOption('friendlyChallenge');
  await page.locator('#research-consent').check();
  assert.equal(await page.locator('#submit-contribution').isEnabled(), true, await page.locator('#contribution-payload-preview').textContent());
  await page.locator('#submit-contribution').click();
  await page.waitForFunction(() => document.querySelector('#contribution-status').textContent.includes('Manual entry remains available'));
  assert.equal(await page.locator('#baseline').inputValue(), '', 'a lost response does not apply imported values');
  await page.evaluate(() => { window.__holdContributionResponse = true; });
  const receiptResponse = page.waitForResponse((response) => response.url().endsWith('/api/research/v1/contributions') && response.status() === 200);
  await page.locator('#submit-contribution').click();
  await page.waitForFunction(() => typeof window.__releaseContributionResponse === 'function');
  assert.equal(await page.locator('#clear-import').isDisabled(), true, 'a delayed contribution response must lock import/reset state transitions');
  assert.equal(await page.locator('#research-measurement-value').isDisabled(), true);
  await page.evaluate(() => { window.__holdContributionResponse = false; window.__releaseContributionResponse(); });
  receipt = await (await receiptResponse).json();
  await page.waitForFunction(() => document.querySelector('#contribution-status').textContent.includes('Receipt'));
  assert.equal(await page.locator('#baseline').inputValue(), '177000');
  assert.equal(await page.locator('[name="inv-airDefense-17"]').inputValue(), '2');
  assert.equal(await page.locator('#download-delete-receipt').isVisible(), true);
  assert.equal(await page.locator('#reward-link').isVisible(), true, 'reward handoff appears only after a durable receipt');
  assert.equal(await page.locator('#reward-receipt-id').inputValue(), receipt.receiptId);
  assert.equal(await page.locator('#reward-evidence-id').inputValue(), '', 'evidence is required before command instructions are available');
  assert.deepEqual(Object.keys(requestPayload).sort(), ['consent', 'consentVersion', 'defenses', 'exportCapturedAt', 'measurement', 'researchProfile', 'schemaVersion', 'source', 'townHall']);
  assert.equal(requestPayload.schemaVersion, 3);
  assert.equal(requestPayload.consentVersion, 'weight-research-v3');
  assert.deepEqual(idempotencyKeys, [idempotencyKeys[0], idempotencyKeys[0]], 'ambiguous network retries reuse the same idempotency token');
  assert.equal(requestPayload.researchProfile.rows.some((row) => row.category === 'trap'), true);
  assert.ok(requestPayload.researchProfile.rows.some((row) => row.category === 'wall'));
  assert.ok(requestPayload.researchProfile.rows.some((row) => row.category === 'hero'));
  assert.ok(requestPayload.researchProfile.rows.some((row) => row.category === 'troop'));
  assert.ok(requestPayload.researchProfile.rows.some((row) => row.category === 'siegeMachine'));
  assert.ok(requestPayload.researchProfile.rows.some((row) => row.category === 'spell'));
  assert.ok(requestPayload.researchProfile.rows.some((row) => row.category === 'pet'));
  assert.ok(requestPayload.researchProfile.rows.some((row) => row.category === 'equipment'));
  assert.equal(JSON.stringify(requestPayload).includes('DO_NOT_SEND'), false);
  assert.equal(JSON.stringify(postBodies).includes('DO_NOT_SEND'), false, 'raw village export never reaches the network');
  assert.equal(JSON.stringify(postBodies).includes('playerTag'), false, 'player identity is never sent to the website');
  assert.deepEqual([...origins], [origin]);
  assert.ok(receipt?.receiptId && receipt?.deleteToken);

  await page.locator('#research-evidence-file').setInputFiles(process.env.WEIGHT_LAB_TEST_IMAGE);
  await page.evaluate(() => { window.__holdEvidenceResponse = true; });
  const evidenceResponse = page.waitForResponse((response) => response.url().endsWith('/evidence') && response.status() === 201);
  await page.locator('#submit-evidence').click();
  await page.waitForFunction(() => typeof window.__releaseEvidenceResponse === 'function');
  assert.equal(await page.locator('#clear-import').isDisabled(), true, 'a delayed evidence response must lock import/reset state transitions');
  assert.equal(await page.locator('#delete-contribution').isDisabled(), true, 'deletion cannot race an evidence upload');
  assert.equal(await page.locator('#download-delete-receipt').isEnabled(), true, 'receipt export stays available during evidence upload');
  await page.evaluate(() => { window.__holdEvidenceResponse = false; window.__releaseEvidenceResponse(); });
  await evidenceResponse;
  await page.waitForFunction(() => document.querySelector('#evidence-status').textContent.includes('not verified evidence'));
  const { evidenceId, status: evidenceState } = await (await evidenceResponse).json();
  assert.equal(evidenceState, 'pending-review');
  assert.equal(await page.locator('#reward-evidence-id').inputValue(), evidenceId);
  assert.equal(await page.locator('#reward-command').inputValue(), `/weight-lab-link receipt-id:${receipt.receiptId} evidence-id:${evidenceId} player-tag:<tag>`);
  assert.equal(await page.locator('#copy-reward-command').isEnabled(), true);
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin });
  await page.locator('#copy-reward-command').click();
  await page.waitForFunction(() => document.querySelector('#reward-link-status').textContent.startsWith('Private Discord instructions copied.'));
  assert.equal(await page.locator('#reward-link-status').innerText(), 'Private Discord instructions copied. Paste them into the bot command privately; this page has not received a player tag or identity.');
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), `/weight-lab-link receipt-id:${receipt.receiptId} evidence-id:${evidenceId} player-tag:<tag>`);
  const backend = process.env.WEIGHT_LAB_BACKEND_CONTAINER;
  assert.ok(backend, 'integration-test.sh must provide the disposable intake container');
  execFileSync('docker', ['exec', backend, 'python', 'evidence.py', '--objects', '/var/lib/weight-research-private/objects', 'accept', '--visible-weight', '177000', '--', evidenceId, 'visible_weight_and_context'], { stdio: 'pipe' });
  const accepted = execFileSync('docker', ['exec', backend, 'python', '-c', "import sqlite3; print(sqlite3.connect('/var/lib/weight-research-private/evidence.sqlite3').execute('SELECT status FROM evidence').fetchone()[0])"], { encoding: 'utf8' }).trim();
  assert.equal(accepted, 'ACCEPTED', 'private staff CLI accepted the matching observed weight');

  const backendUrl = process.env.WEIGHT_LAB_BACKEND_URL;
  const admissionSecret = process.env.WEIGHT_EVIDENCE_ADMISSION_SECRET;
  assert.ok(backendUrl && admissionSecret, 'integration-test.sh must provide the private disposable backend and admission secret');
  const claimRequest = {
    receiptId: receipt.receiptId,
    evidenceId,
    idempotencyKey: `bot-${randomBytes(24).toString('base64url')}`,
  };
  const privateClaim = async ({ nonce = randomBytes(24).toString('base64url'), timestamp = String(Math.floor(Date.now() / 1000)) } = {}) => {
    const path = '/_internal/dusk/weight-lab/evidence-claims/v1';
    const body = JSON.stringify(claimRequest);
    const bodyHash = createHash('sha256').update(body).digest('hex');
    const canonical = ['v1', 'weight-reward-worker', 'POST', path, timestamp, nonce, bodyHash].join('\n');
    const signature = createHmac('sha256', admissionSecret).update(canonical).digest('hex');
    const response = await fetch(`${backendUrl}${path}`, {
      method: 'POST', headers: {
        'Content-Type': 'application/json', 'X-Dusk-Client': 'weight-reward-worker',
        'X-Dusk-Timestamp': timestamp, 'X-Dusk-Nonce': nonce, 'X-Dusk-Signature': signature,
      }, body,
    });
    return { status: response.status, body: await response.json() };
  };
  const signedNonce = randomBytes(24).toString('base64url');
  const signedTimestamp = String(Math.floor(Date.now() / 1000));
  const admitted = await privateClaim({ nonce: signedNonce, timestamp: signedTimestamp });
  assert.equal(admitted.status, 200);
  assert.equal(admitted.body.visibleWeight, 177000);
  assert.equal(admitted.body.evidenceId, evidenceId);
  assert.ok(admitted.body.claimId && admitted.body.claimAttestation);
  const replayedAdmission = await privateClaim({ nonce: signedNonce, timestamp: signedTimestamp });
  assert.equal(replayedAdmission.status, 409, 'a copied authenticated request cannot reuse its signed nonce');
  const retriedAdmission = await privateClaim();
  assert.deepEqual(retriedAdmission, admitted, 'lost response retry returns the same private admission claim');

  await page.evaluate(() => { window.__holdDeleteResponse = true; });
  const deletionResponse = page.waitForResponse((response) => response.url().endsWith(`/api/research/v1/contributions/${receipt.receiptId}/delete`) && response.status() === 200);
  await page.locator('#delete-contribution').click();
  await page.waitForFunction(() => typeof window.__releaseDeleteResponse === 'function');
  assert.equal(await page.locator('#clear-import').isDisabled(), true, 'a delayed delete response must lock receipt replacement');
  assert.equal(await page.locator('#submit-contribution').isDisabled(), true);
  assert.equal(await page.locator('#download-delete-receipt').isEnabled(), true, 'receipt export stays available during deletion');
  await page.evaluate(() => { window.__holdDeleteResponse = false; window.__releaseDeleteResponse(); });
  assert.equal((await deletionResponse).status(), 200);
  await page.waitForFunction(() => document.querySelector('#contribution-status').textContent.includes('were deleted'));
  assert.equal(await page.locator('#reward-link').isVisible(), false);
  assert.equal(await page.locator('#reward-receipt-id').inputValue(), '');
  assert.equal(await page.locator('#reward-evidence-id').inputValue(), '');
  assert.equal(await page.locator('#reward-command').inputValue(), '');
  const afterDelete = await privateClaim();
  assert.equal(afterDelete.status, 410, 'a deleted receipt cannot recover or mint an admission response');
  assert.equal(afterDelete.body.claimId, undefined);

  await page.locator('#clear-import').click();
  await page.locator('#village-json').fill(exported);
  await page.locator('#apply-import').click();
  await page.locator('#research-measurement-value').fill('177000');
  await page.locator('#research-consent').check();
  const nextReceiptResponse = page.waitForResponse((response) => response.url().endsWith('/api/research/v1/contributions') && response.status() === 201);
  await page.locator('#submit-contribution').click();
  const nextReceipt = await (await nextReceiptResponse).json();
  assert.notEqual(nextReceipt.receiptId, receipt.receiptId);
  assert.equal(await page.locator('#reward-link').isVisible(), true);
  assert.equal(await page.locator('#reward-receipt-id').inputValue(), nextReceipt.receiptId);
  assert.equal(await page.locator('#reward-evidence-id').inputValue(), '');
  assert.equal(await page.locator('#evidence-status').innerText(), '');
  assert.equal(await page.locator('#reward-link-status').innerText(), 'Upload a prepared screenshot for staff review before requesting a reward link.');
  await page.locator('#village-json').fill('');
  assert.equal(await page.locator('#reward-link').isVisible(), false, 'editing import text clears stale handoff details');
  assert.equal(await page.locator('#reward-receipt-id').inputValue(), '');
  assert.equal(await page.locator('#download-delete-receipt').isVisible(), true, 'editing import text preserves the old deletion receipt');
  assert.equal(await page.locator('#delete-contribution').isVisible(), true);
  await page.locator('#clear-import').click();
  assert.equal(await page.locator('#download-delete-receipt').isVisible(), true, 'reset preserves access to the confirmed receipt');
  assert.equal(await page.locator('#delete-contribution').isVisible(), true);
  assert.equal(await page.locator('#reward-receipt-id').inputValue(), '');
  await page.locator('#village-json').fill(exported);
  await page.locator('#apply-import').click();
  await page.locator('#research-measurement-value').fill('177000');
  await page.locator('#research-consent').check();
  assert.equal(await page.locator('#submit-contribution').isDisabled(), true, 'a new receipt cannot replace an unexported deletion token');
  const deletionReceiptDownload = page.waitForEvent('download');
  await page.locator('#download-delete-receipt').click();
  assert.equal((await deletionReceiptDownload).suggestedFilename(), 'weight-lab-private-deletion-receipt.json');
  assert.equal(await page.locator('#submit-contribution').isEnabled(), true, 'explicit receipt export allows a replacement contribution');
  const nextDeletionResponse = page.waitForResponse((response) => response.url().endsWith(`/api/research/v1/contributions/${nextReceipt.receiptId}/delete`) && response.status() === 200);
  await page.locator('#delete-contribution').click();
  await nextDeletionResponse;
  assert.equal(await page.locator('#reward-receipt-id').inputValue(), '');
  const finalReceiptResponse = page.waitForResponse((response) => response.url().endsWith('/api/research/v1/contributions') && response.status() === 201);
  await page.locator('#submit-contribution').click();
  const finalReceipt = await (await finalReceiptResponse).json();
  assert.notEqual(finalReceipt.receiptId, nextReceipt.receiptId);
  assert.equal(await page.locator('#reward-link-status').innerText(), 'Upload a prepared screenshot for staff review before requesting a reward link.');
  const finalDeletionResponse = page.waitForResponse((response) => response.url().endsWith(`/api/research/v1/contributions/${finalReceipt.receiptId}/delete`) && response.status() === 200);
  await page.locator('#delete-contribution').click();
  await finalDeletionResponse;
});
