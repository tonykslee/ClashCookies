import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { accessSync, constants } from 'node:fs';

const require = createRequire(import.meta.url);
const playwrightModule = process.env.PLAYWRIGHT_MODULE_PATH || 'playwright-core';
const { chromium } = require(playwrightModule);
const LEGAL_ORIGIN = 'http://127.0.0.1:8765';
const WEIGHTS_ORIGIN = 'http://127.0.0.1:8766';
const CHANGELOG_API = 'https://api.duskhq.xyz/api/v1/changelog';

function browserPath() {
  const candidates = [process.env.CHROMIUM_PATH, '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/opt/google/chrome/chrome'];
  const executable = candidates.find((candidate) => {
    if (!candidate) return false;
    try { accessSync(candidate, constants.X_OK); return true; } catch { return false; }
  });
  assert.ok(executable, 'preinstalled Chromium or Chrome was not found; no browser download is attempted');
  return executable;
}

async function startPreview(script, origin) {
  const server = spawn('python3', [script], { cwd: process.cwd(), stdio: 'ignore' });
  try {
    for (let attempt = 0; attempt < 50; attempt += 1) {
      if (server.exitCode !== null) throw new Error(`${script} exited with ${server.exitCode}`);
      try {
        if ((await fetch(`${origin}/`)).ok) return server;
      } catch {}
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error(`${script} did not become ready at ${origin}`);
  } catch (error) {
    server.kill('SIGTERM');
    throw error;
  }
}

async function stopPreview(server) {
  if (!server || server.exitCode !== null) return;
  server.kill('SIGTERM');
  await new Promise((resolve) => server.once('exit', resolve));
}

async function isolateNetwork(page, ownOrigin) {
  const requests = [];
  await page.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    requests.push(url.origin);
    if (url.origin === ownOrigin) return route.continue();
    if (url.href === CHANGELOG_API) {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
        updates: [{ title: 'Local smoke update', body: 'Fixture served inside the browser test.', publishedAt: '2026-01-01T00:00:00Z', productionSha: 'abcdef1234567890' }],
      }) });
    }
    return route.abort();
  });
  return requests;
}

async function homeAndChangelog(browser) {
  const server = await startPreview('ops/legal-pages/preview.py', LEGAL_ORIGIN);
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    const requests = await isolateNetwork(page, LEGAL_ORIGIN);

    await page.goto(LEGAL_ORIGIN, { waitUntil: 'networkidle' });
    assert.match(await page.locator('#hero-title').innerText(), /Run your Clash alliance/);
    await page.locator('#latest-update').getByText('Local smoke update').waitFor();
    assert.equal(await page.locator('#commands-link').isHidden(), true);
    assert.equal(await page.locator('#account-link').isHidden(), true);
    await page.locator('#tab-1').click();
    assert.equal(await page.locator('#tab-1').getAttribute('aria-selected'), 'true');
    assert.equal(await page.locator('#panel-1').isVisible(), true);

    await page.setViewportSize({ width: 390, height: 844 });
    const mobileLayout = await page.evaluate(() => ({ viewport: document.documentElement.clientWidth, page: document.documentElement.scrollWidth }));
    assert.ok(mobileLayout.page <= mobileLayout.viewport, `homepage overflows on mobile: ${JSON.stringify(mobileLayout)}`);
    const homeButton = await page.locator('#tour-link').boundingBox();
    assert.ok(homeButton && homeButton.height >= 44 && homeButton.width >= 44, 'homepage primary link remains a usable mobile hit target');

    await page.goto(`${LEGAL_ORIGIN}/changelog`, { waitUntil: 'networkidle' });
    assert.equal(await page.locator('#log-title').innerText(), 'Changelog');
    await page.locator('#changelog').getByText('Local smoke update').waitFor();
    const changelogLayout = await page.evaluate(() => ({ viewport: document.documentElement.clientWidth, page: document.documentElement.scrollWidth }));
    assert.ok(changelogLayout.page <= changelogLayout.viewport, `changelog overflows on mobile: ${JSON.stringify(changelogLayout)}`);
    assert.deepEqual(errors, []);
    assert.ok(requests.every((origin) => origin === LEGAL_ORIGIN || origin === 'https://api.duskhq.xyz'), `unexpected external browser request: ${requests.join(', ')}`);
    await page.close();
  } finally {
    await stopPreview(server);
  }
  console.log('Browser smoke passed: homepage tabs, mock changelog, mobile layout and hit target.');
}

async function weightLab(browser) {
  const server = await startPreview('ops/weights/preview.py', WEIGHTS_ORIGIN);
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    const requests = await isolateNetwork(page, WEIGHTS_ORIGIN);
    await page.goto(WEIGHTS_ORIGIN, { waitUntil: 'networkidle' });
    const village = {
      timestamp: '2026-01-01T00:00:00.000Z',
      buildings: [
        { data: 1000001, lvl: 19 }, { data: 1000015, lvl: 6, cnt: 5 },
        { data: 1000107, lvl: 1, cnt: 2 }, { data: 1000021, lvl: 13 },
        { data: 1000009, lvl: 21 }, { data: 1000067, lvl: 7 },
        { data: 1000010, lvl: 20, cnt: 3 }, { data: 1000084, lvl: 4, timer: 1251351 },
      ],
      traps: [{ data: 12000000, lvl: 14, cnt: 3 }],
    };
    await page.locator('#village-json').fill(JSON.stringify(village));
    await page.waitForFunction(() => /Town Hall/.test(document.querySelector('#town-hall-label').textContent));
    assert.match(await page.locator('#town-hall-label').innerText(), /Town Hall 19/);
    await page.locator('#baseline').fill('38000');
    assert.match(await page.locator('#measurement-result').innerText(), /One storage.*5.*190,000.*total/i);
    await page.locator('#baseline').fill('177000');
    assert.ok((await page.locator('#available-list li').count()) > 0, 'import produces available upgrade estimates');

    await page.locator('#inventory-list details').evaluateAll((nodes) => nodes.forEach((node) => { node.open = true; }));
    await page.locator('#inventory-list').scrollIntoViewIfNeeded();
    await page.waitForFunction(() => {
      const images = [...document.querySelectorAll('#inventory-list .art img[src]')];
      return images.length >= 3 && images.every((image) => image.complete && image.naturalWidth > 0);
    });
    const artPaths = await page.locator('#inventory-list .art img[src]').evaluateAll((images) => images.map((image) => new URL(image.src).pathname));
    for (const filename of ['spikyTower-1.webp', 'scattershot-7.webp', 'xBow-13.webp']) {
      assert.ok(artPaths.some((path) => path.endsWith(`/assets/fankit/${filename}`)), `expected local art ${filename}`);
    }

    await page.locator('#measure-help').evaluate((node) => { node.open = true; });
    const desktopControls = await page.locator('[data-measurement-mode]').evaluateAll((nodes) => nodes.map((node) => {
      const { width, height } = node.getBoundingClientRect();
      return { width, height };
    }));
    assert.ok(desktopControls.every(({ width, height }) => width >= 44 && height >= 44), 'desktop measurement controls remain usable');
    await page.setViewportSize({ width: 390, height: 844 });
    const mobileLayout = await page.evaluate(() => ({ viewport: document.documentElement.clientWidth, page: document.documentElement.scrollWidth }));
    assert.ok(mobileLayout.page <= mobileLayout.viewport, `Weight Lab overflows on mobile: ${JSON.stringify(mobileLayout)}`);
    const mobileControls = await page.locator('[data-measurement-mode]').evaluateAll((nodes) => nodes.map((node) => {
      const { width, height } = node.getBoundingClientRect();
      return { width, height };
    }));
    assert.ok(mobileControls.every(({ width, height }) => width >= 44 && height >= 44), 'mobile measurement controls remain usable');
    assert.deepEqual(errors, []);
    assert.ok(requests.every((origin) => origin === WEIGHTS_ORIGIN), `Weight Lab made an external request: ${requests.join(', ')}`);
    await page.close();
  } finally {
    await stopPreview(server);
  }
  console.log('Browser smoke passed: Weight Lab import, estimate, local art, mobile layout and hit targets.');
}

async function main() {
  const [profile] = process.argv.slice(2);
  const sites = profile.split(',');
  assert.ok(sites.length > 0 && sites.every((site) => ['legal-pages', 'weights'].includes(site)), `unknown browser smoke profile: ${profile}`);
  const browser = await chromium.launch({ headless: true, executablePath: browserPath(), args: ['--no-sandbox'] });
  try {
    if (sites.includes('legal-pages')) await homeAndChangelog(browser);
    if (sites.includes('weights')) await weightLab(browser);
  } finally {
    await browser.close();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
