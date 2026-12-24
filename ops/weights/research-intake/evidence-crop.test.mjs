import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const root = resolve(import.meta.dirname);
const files = new Map([
  ['/evidence-crop.html', ['evidence-crop.html', 'text/html; charset=utf-8']],
  ['/evidence-crop.css', ['evidence-crop.css', 'text/css; charset=utf-8']],
  ['/evidence-crop-ui.mjs', ['evidence-crop-ui.mjs', 'text/javascript; charset=utf-8']],
  ['/evidence-crop.mjs', ['evidence-crop.mjs', 'text/javascript; charset=utf-8']],
]);

test('local cropper redacts a synthetic image and never sends it anywhere', async (t) => {
  const server = createServer(async (request, response) => {
    const entry = files.get(new URL(request.url, 'http://local.test').pathname);
    if (!entry || request.method !== 'GET') { response.writeHead(404).end(); return; }
    const [filename, mime] = entry;
    response.writeHead(200, {
      'Content-Type': mime,
      'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src blob: data:; connect-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      'X-Content-Type-Options': 'nosniff',
    });
    response.end(await readFile(resolve(root, filename)));
  });
  await new Promise((resolveReady) => server.listen(0, '127.0.0.1', resolveReady));
  let browser;
  t.after(async () => { await browser?.close(); await new Promise((done) => server.close(done)); });
  browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium', args: ['--no-sandbox'] });
  const page = await browser.newPage({ viewport: { width: 900, height: 800 } });
  const origins = new Set();
  page.on('request', (request) => origins.add(new URL(request.url()).origin));
  await page.goto(`http://127.0.0.1:${server.address().port}/evidence-crop.html`, { waitUntil: 'networkidle' });
  const base64 = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 120; canvas.height = 80;
    const ctx = canvas.getContext('2d'); ctx.fillStyle = '#ff0000'; ctx.fillRect(0, 0, 120, 80);
    ctx.fillStyle = '#ffffff'; ctx.fillRect(30, 30, 15, 15);
    return canvas.toDataURL('image/png').split(',')[1];
  });
  await page.locator('#image-file').setInputFiles({ name: 'synthetic.png', mimeType: 'image/png', buffer: Buffer.from(base64, 'base64') });
  const box = await page.locator('#overlay').boundingBox();
  await page.mouse.move(box.x + 10, box.y + 10);
  await page.mouse.down(); await page.mouse.move(box.x + 110, box.y + 70); await page.mouse.up();
  await page.locator('#mask-mode').click();
  await page.mouse.move(box.x + 30, box.y + 30);
  await page.mouse.down(); await page.mouse.move(box.x + 45, box.y + 45); await page.mouse.up();
  await page.locator('#prepare').click();
  await page.locator('#prepared-image').waitFor({ state: 'visible' });
  const pixels = await page.locator('#prepared-image').evaluate(async (img) => {
    await img.decode();
    const canvas = document.createElement('canvas'); canvas.width = img.naturalWidth; canvas.height = img.naturalHeight;
    const ctx = canvas.getContext('2d'); ctx.drawImage(img, 0, 0);
    const pixel = (x, y) => [...ctx.getImageData(x, y, 1, 1).data];
    return { size: [img.naturalWidth, img.naturalHeight], masked: pixel(25, 25), clear: pixel(70, 20) };
  });
  assert.deepEqual(pixels.size, [100, 60]);
  assert.deepEqual(pixels.masked, [0, 0, 0, 255]);
  assert.deepEqual(pixels.clear, [255, 0, 0, 255]);
  assert.match(await page.locator('#status').innerText(), /Prepared a local/);
  await page.setViewportSize({ width: 390, height: 844 });
  const layout = await page.evaluate(() => ({ viewport: document.documentElement.clientWidth, page: document.documentElement.scrollWidth }));
  assert.ok(layout.page <= layout.viewport, `mobile crop page overflowed: ${JSON.stringify(layout)}`);
  assert.deepEqual([...origins], [`http://127.0.0.1:${server.address().port}`]);
});
