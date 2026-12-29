// The owner console's pages in a real browser, against the compiled console and its real policy store over an
// in-memory database. Run after `npm run build`: node --test tests/ownerConsole.browser.test.mjs
// Needs Playwright with Chromium, and openssl for a throwaway certificate: the session cookie is Secure.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import https from 'node:https';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after, before, beforeEach } from 'node:test';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const OWNER = '111111111111111111';
const STRANGER = '222222222222222222';
const SERVER = '200000000000000001';
const TESTER = '300000000000000001';
const DESKTOP = { width: 1440, height: 1000 };
const PHONE = { width: 360, height: 800 };
const SHOTS = process.env.OWNER_CONSOLE_SHOTS;

/* ---- the database, in memory, under the real store ---- */

const db = { state: null, runtime: null, changes: [], servers: [], links: [] };
const copy = (value) => (value === null || value === undefined ? null : structuredClone(value));
const matches = (row, where = {}) => Object.entries(where).every(([key, want]) =>
  want && typeof want === 'object' ? (want.lt === undefined || row[key] < want.lt) && (want.gt === undefined || row[key] > want.gt) : row[key] === want);
const newestFirst = (rows) => [...rows].sort((a, b) => b.version - a.version);
const fakePrisma = {
  $transaction: (run) => run(fakePrisma),
  $executeRaw: async () => 1,
  $disconnect: async () => {},
  guildClan: {
    findUnique: async ({ where }) => {
      const { guildId, clanTag } = where.guildId_clanTag;
      return db.links.includes(`${guildId}:${clanTag}`) ? { guildId } : null;
    },
    findMany: async () => [],
  },
  blacklistClan: { findMany: async () => [] },
  platformPolicyState: {
    findUnique: async () => copy(db.state),
    upsert: async ({ create }) => (db.state = copy(create)),
  },
  platformPolicyRuntime: { findUnique: async () => copy(db.runtime) },
  platformPolicyGuild: { findMany: async () => copy(db.servers), findFirst: async () => null },
  platformPolicyChange: {
    findUnique: async ({ where }) => copy(db.changes.find((row) => matches(row, where))),
    findFirst: async ({ where }) => copy(db.changes.find((row) => matches(row, where))),
    findMany: async ({ where, take }) => copy(newestFirst(db.changes.filter((row) => matches(row, where))).slice(0, take)),
    create: async ({ data }) => db.changes.push(copy(data)),
  },
};
require('../dist/prisma.js').prisma = fakePrisma;
const { createOwnerConsoleHandler } = require('../dist/services/web/OwnerConsoleServer.js');
const { savePolicyChange } = require('../dist/services/platformPolicy/PlatformPolicyStore.js');
const { FEATURES } = require('../dist/services/platformPolicy/featureCatalog.js');

/** A change made somewhere else, through the same store. */
async function elsewhere(change, reason = 'Changed somewhere else') {
  const result = await savePolicyChange({
    actorId: OWNER, ownerId: OWNER, requestId: crypto.randomUUID(), expectedVersion: db.state?.version ?? 0, reason, change,
  });
  assert.equal(result.outcome, 'saved');
}
const stage = (feature, value) => ({ kind: 'set-stage', feature, stage: value });
const report = (appliedVersion, extra = {}) => {
  db.runtime = { id: 1, appliedVersion, appliedAt: new Date(), heartbeatAt: new Date(), refusal: null, ...extra };
};

/* ---- the console over local HTTPS ---- */

let server;
let origin;
let browser;
let scratch;
let account = OWNER;
let clockOffset = 0;

before(async () => {
  scratch = mkdtempSync(join(tmpdir(), 'owner-console-browser-'));
  const key = join(scratch, 'key.pem');
  const cert = join(scratch, 'cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '1', '-subj', '/CN=localhost'], { stdio: 'ignore' });
  server = https.createServer({ key: readFileSync(key), cert: readFileSync(cert) });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `https://localhost:${server.address().port}`;
  const discord = async (url) => ({
    ok: true,
    json: async () => (url.endsWith('/oauth2/token') ? { access_token: 'token' } : { id: account, username: 'sample', global_name: 'Sample Owner' }),
  });
  const config = { origin, clientId: 'client', clientSecret: 'secret', sessionSecret: 's'.repeat(32), host: '127.0.0.1', port: 0, ownerId: OWNER, databaseUrl: 'postgresql://unused' };
  // A new handler for each test, so the save limit of one does not carry into the next.
  server.newHandler = () => createOwnerConsoleHandler({ config, fetch: discord, now: () => Date.now() + clockOffset });
  server.handler = server.newHandler();
  server.on('request', (request, response) => void server.handler(request, response));
  browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH, args: ['--no-sandbox'] });
});

after(async () => {
  await browser?.close();
  server?.closeAllConnections();
  server?.close();
  rmSync(scratch, { recursive: true, force: true });
});

beforeEach(() => {
  Object.assign(db, { state: null, runtime: null, changes: [], servers: [], links: [] });
  account = OWNER;
  clockOffset = 0;
  server.handler = server.newHandler();
});

/** A page that records every script error and policy violation. */
async function open(t, { viewport = DESKTOP, scale = 1 } = {}) {
  const context = await browser.newContext({ ignoreHTTPSErrors: true, viewport, deviceScaleFactor: scale, reducedMotion: 'reduce' });
  const page = await context.newPage();
  page.problems = [];
  page.on('pageerror', (error) => page.problems.push(error.message));
  // The browser logs every refused request; refusals are what several of these tests are about.
  page.on('console', (message) => {
    if (['error', 'warning'].includes(message.type()) && !message.text().startsWith('Failed to load resource')) page.problems.push(message.text());
  });
  page.on('request', (request) => {
    if (!request.url().startsWith(origin)) page.problems.push(`left the console: ${request.url()}`);
  });
  await page.addInitScript(() => addEventListener('securitypolicyviolation', (event) => console.error(`CSP ${event.violatedDirective} ${event.blockedURI}`)));
  // Discord itself is not reached: the sign-in redirect is turned into Discord sending the browser straight back.
  await page.route('**/auth/discord/login', async (route) => {
    const answer = await route.fetch({ maxRedirects: 0 });
    const state = new URL(answer.headers().location).searchParams.get('state');
    await route.fulfill({
      status: 200,
      headers: { 'content-type': 'text/html', 'set-cookie': answer.headers()['set-cookie'] },
      body: `<meta http-equiv="refresh" content="0;url=${origin}/auth/discord/callback?code=c&state=${state}">`,
    });
  });
  t.after(async () => {
    await context.close();
    assert.deepEqual(page.problems, []);
  });
  return page;
}

async function signIn(t, options) {
  const page = await open(t, options);
  await page.goto(origin);
  await page.getByRole('link', { name: 'Continue with Discord' }).click();
  await page.getByRole('heading', { name: 'Features' }).waitFor();
  return page;
}

const status = (page) => page.locator('.status');
const toast = (page, text) => page.locator('#live', { hasText: text }).waitFor();
const row = (page, name) => page.locator('.trow', { has: page.locator(`.tn b:text-is("${name}")`) });
const sheet = (page) => page.locator('dialog.sheet');
const pressed = (page) => page.locator('.tlist .seg button[aria-pressed=true]');

async function noSideScroll(page, where) {
  const sizes = await page.evaluate(() => [document.documentElement.scrollWidth, innerWidth,
    ...[...document.querySelectorAll('.rail, dialog, .pop')].map((node) => node.scrollWidth - node.clientWidth)]);
  assert.ok(sizes[0] <= sizes[1] && sizes.slice(2).every((extra) => extra <= 0), `${where} scrolls sideways: ${sizes}`);
}

/** Every visible control is at least 44 px in both directions. */
async function touchTargets(page, where, within = 'body') {
  const small = await page.locator(`${within} :is(button, a[href], input:not([type=checkbox]), label.check)`).evaluateAll((nodes) => nodes
    .filter((node) => node.checkVisibility() && !node.closest('[inert]') && !node.classList.contains('veil'))
    .map((node) => [node.textContent.trim() || node.getAttribute('aria-label'), Math.round(node.getBoundingClientRect().width), Math.round(node.getBoundingClientRect().height)])
    .filter(([, width, height]) => width < 44 || height < 44));
  assert.deepEqual(small, [], `${where} has small controls`);
}

async function choose(page, feature, label) {
  await row(page, feature).getByRole('button', { name: label, exact: true }).click();
  await sheet(page).waitFor();
}

/* ---- tests ---- */

test('a stranger sees the sign-in page and nothing else', async (t) => {
  const page = await open(t);
  await page.goto(origin);
  await page.getByRole('heading', { name: 'Owner access' }).waitFor();
  const text = await page.locator('body').innerText();
  assert.match(text, /Only the Discord account that owns Dusk can open this\./);
  for (const feature of Object.values(FEATURES)) assert.ok(!text.includes(feature.name), feature.name);
  assert.equal(await page.locator('.sky, .trow').count(), 0);

  account = STRANGER;
  await page.getByRole('link', { name: 'Continue with Discord' }).click();
  await page.getByRole('alert').waitFor();
  assert.equal(await page.getByRole('alert').innerText(), 'That did not sign you in. Only the account that owns Dusk can open this.');
});

test('with nothing saved it says so, and the first save needs an explicit yes', async (t) => {
  const page = await signIn(t);
  assert.match(await status(page).innerText(), /Policy not in force\s+Nothing saved yet/);
  assert.match(await page.locator('.banner').innerText(), /not in force yet\. Nothing here limits Dusk/);
  assert.equal(await pressed(page).count(), 0, 'nothing is shown as chosen');
  assert.match(await row(page, 'Base contest').innerText(), /Starts at Off/);
  assert.match(await row(page, 'Tickets').innerText(), /Rising Dawn only for now/);
  assert.equal(await row(page, 'Tickets').getByRole('button', { name: 'Every server' }).isDisabled(), true);
  assert.doesNotMatch(await page.locator('body').innerText(), /Test servers only for now/, 'rosters are for every server');

  await row(page, 'Base contest').getByRole('button', { name: 'Off', exact: true }).click();
  await toast(page, 'Your first save has to change something.');
  assert.equal(await sheet(page).count(), 0);

  await choose(page, 'Base contest', 'Test servers');
  assert.match(await sheet(page).innerText(), /puts it in force for every feature[\s\S]*Off: Base contest, Personal potion calculator\.[\s\S]*Everything else: on\./);
  assert.match(await sheet(page).innerText(), /Dusk hasn't reported yet/);
  const save = sheet(page).getByRole('button', { name: 'Start testing', exact: true });
  await sheet(page).getByRole('button', { name: 'Testing it' }).click();
  assert.equal(await save.isDisabled(), true, 'a reason alone is not enough for the first save');
  await sheet(page).getByRole('checkbox').check();
  await save.click();
  await toast(page, 'Saved as version 1.');
  assert.equal(await status(page).locator('span').first().evaluate((node) => node.firstChild.textContent), "Dusk hasn't reported yet");
  assert.equal(await row(page, 'Base contest').getByRole('button', { name: 'Test servers' }).getAttribute('aria-pressed'), 'true');
  assert.equal(db.changes[0].reason, 'Testing it');
});

test('saved is called applied only on a fresh report that reached the version', async (t) => {
  await elsewhere(stage('todo', 'off'));
  await elsewhere(stage('duskit', 'off'));
  report(1);
  const page = await signIn(t);
  assert.match(await status(page).innerText(), /Waiting for Dusk\s+Version 2 is saved/);
  assert.match(await row(page, 'Duskits').innerText(), /Waiting for Dusk/);
  assert.match(await page.locator('.rail.idle .trip').innerText(), /Duskits turned off[\s\S]*Saved\. Waiting for Dusk\./);

  report(2);
  // Waiting is read every five seconds.
  await page.locator('.status', { hasText: 'Version 2 applied' }).waitFor({ timeout: 8_000 });
  assert.match(await page.locator('.rail.idle .trip').innerText(), /Saved\. Dusk applied it\./);
  assert.doesNotMatch(await page.locator('body').innerText(), /Discord's command|command list/i);
});

test('an old report means offline, and a refusal is put in plain words', async (t) => {
  await elsewhere(stage('duskit', 'off'));
  report(1, { heartbeatAt: new Date(Date.now() - 91_000) });
  const page = await signIn(t);
  assert.match(await status(page).innerText(), /Dusk is offline\s+Saved\. Applies when it's back\./);
  assert.doesNotMatch(await page.locator('.rail.idle .trip').innerText(), /applied/i);
  await choose(page, 'Transfer hub', 'Off');
  assert.match(await sheet(page).innerText(), /Dusk is offline\. This is saved now and applies when it is back\./);
  await page.keyboard.press('Escape');

  report(1, { refusal: 'version 1: ticket is above its code limit; help cannot be turned off' });
  await page.reload();
  await page.getByRole('heading', { name: 'Features' }).waitFor();
  assert.match(await status(page).innerText(), /Dusk reports a problem/);
  assert.match(await page.locator('.banner').innerText(), /In version 1: Dusk limits Tickets to testing\. Dusk keeps Help and setup on\./);

  // A version Dusk refused is not "waiting".
  await elsewhere(stage('ticket', 'off'));
  report(1, { refusal: 'version 2: the document is malformed' });
  await page.reload();
  await page.getByRole('heading', { name: 'Features' }).waitFor();
  assert.match(await page.locator('.banner').innerText(), /Dusk could not read version 2, so it has not applied it\./);
  assert.match(await page.locator('.rail.idle .trip').innerText(), /Not applied[\s\S]*Dusk has not applied it/);
  assert.match(await row(page, 'Tickets').innerText(), /Not applied by Dusk/);
  await status(page).click();
  assert.match(await page.locator('.pop').innerText(), /Dusk applied\s+Version 1[\s\S]*Signed in as Sample Owner/);
});

test('works by keyboard: the sheet holds focus, Escape closes it and focus goes back', async (t) => {
  await elsewhere(stage('todo', 'off'));
  const page = await signIn(t);
  const button = row(page, 'Duskits').getByRole('button', { name: 'Off', exact: true });
  for (let presses = 0; presses < 60 && !(await button.evaluate((node) => node === document.activeElement)); presses += 1) await page.keyboard.press('Tab');
  assert.equal(await button.evaluate((node) => node === document.activeElement), true, 'reachable with Tab');
  assert.notEqual(await button.evaluate((node) => getComputedStyle(node).outlineStyle), 'none', 'focus is visible');
  await page.keyboard.press('Enter');
  await sheet(page).waitFor();
  for (const key of ['Tab', 'Tab', 'Tab', 'Tab', 'Tab', 'Tab', 'Tab', 'Tab', 'Shift+Tab', 'Shift+Tab', 'Shift+Tab', 'Shift+Tab', 'Shift+Tab', 'Shift+Tab', 'Shift+Tab']) {
    await page.keyboard.press(key);
    assert.equal(await page.evaluate(() => !!document.activeElement.closest('dialog')), true, `focus left the sheet on ${key}`);
  }
  await page.keyboard.press('Escape');
  await sheet(page).waitFor({ state: 'detached' });
  assert.equal(await button.evaluate((node) => node === document.activeElement), true, 'focus returned');

  await row(page, 'Duskits').locator('.tn').press('Enter');
  assert.equal(await page.locator('.rail.detail h2').evaluate((node) => node === document.activeElement), true);
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('.rail.detail').count(), 0);
  assert.equal(await row(page, 'Duskits').locator('.tn').evaluate((node) => node === document.activeElement), true);
});

test('a feature panel turns a feature off everywhere and back on', async (t) => {
  await elsewhere(stage('base-contest', 'test'));
  report(1);
  const page = await signIn(t);
  await row(page, 'Base contest').locator('.tn').click();
  assert.match(await page.locator('.rail.detail').innerText(), /Set for Rising Dawn and your test servers\./);
  assert.doesNotMatch(await page.locator('.rail.detail').innerText(), /the moment Dusk joins/);
  await page.locator('.gates button', { hasText: 'Announcements' }).click();
  await page.getByRole('button', { name: 'Turn off everywhere' }).click();
  await sheet(page).locator('#reason').fill('Posting errors');
  await sheet(page).locator('#reason').press('Enter');
  await toast(page, 'Saved as version 2.');
  assert.match(await page.locator('.rail.detail').innerText(), /Off everywhere\.[\s\S]*Turn back on/);
  assert.match(await page.locator('.gates button', { hasText: 'Announcements' }).innerText(), /Off/);
  await page.getByRole('button', { name: 'Turn back on' }).click();
  await sheet(page).getByRole('button', { name: 'Problem fixed' }).click();
  // Still under the pointer: the chosen reason must stay readable.
  assert.equal(await sheet(page).getByRole('button', { name: 'Problem fixed' }).evaluate((node) => getComputedStyle(node).backgroundColor), 'rgb(36, 31, 34)');
  await sheet(page).getByRole('button', { name: 'Turn back on' }).click();
  await toast(page, 'Saved as version 3.');
  assert.equal(db.state.document.stages.announce, 'on');

  await page.locator('.gates button', { hasText: 'Help and setup' }).click();
  assert.match(await page.locator('.rail.detail').innerText(), /Always on\. It cannot be turned off\./);
  assert.equal(await page.getByRole('button', { name: 'Turn off everywhere' }).count(), 0);
});

test('a conflict shows the newer policy, keeps the reason and asks again', async (t) => {
  await elsewhere(stage('todo', 'off'));
  const page = await signIn(t);
  await choose(page, 'Duskits', 'Off');
  await sheet(page).locator('#reason').fill('Too many reports');
  await elsewhere(stage('transfer-hub', 'on'));
  await sheet(page).getByRole('button', { name: 'Turn off everywhere' }).click();
  await sheet(page).getByRole('alert').getByText('Something else changed first').waitFor();
  assert.equal(await sheet(page).locator('#reason').inputValue(), 'Too many reports');
  assert.equal(await row(page, 'Transfer hub').getByRole('button', { name: 'Every server' }).getAttribute('aria-pressed'), 'true');
  assert.equal(db.state.version, 2);
  await sheet(page).getByRole('button', { name: 'Turn off everywhere' }).click();
  await toast(page, 'Saved as version 3.');
});

test('when the answer is lost, the retry uses the same request and cannot save twice', async (t) => {
  await elsewhere(stage('todo', 'off'));
  const page = await signIn(t);
  const sent = [];
  let lose = 2;
  await page.route('**/api/policy/changes', async (route) => {
    sent.push(route.request().postDataJSON());
    if (lose === 0) return route.fallback();
    lose -= 1;
    if (lose === 1) {
      await route.fetch(); // saved, but the answer never arrives
      return route.abort();
    }
    return route.fulfill({ status: 502, contentType: 'text/html', body: 'bad gateway' });
  });
  await choose(page, 'Duskits', 'Off');
  await sheet(page).locator('#reason').fill('Lost answer');
  await sheet(page).getByRole('button', { name: 'Turn off everywhere' }).click();
  await sheet(page).getByRole('alert').getByText("We don't know if that was saved.").waitFor();
  assert.equal(await sheet(page).locator('#reason').isDisabled(), true, 'the retry must be the same request');
  await sheet(page).getByRole('button', { name: 'Try again' }).click();
  await sheet(page).getByRole('alert').getByText("We don't know").waitFor();
  await sheet(page).getByRole('button', { name: 'Try again' }).click();
  await toast(page, 'It was already saved, as version 2.');
  assert.equal(new Set(sent.map((body) => body.requestId)).size, 1);
  assert.equal(db.changes.length, 2);
});

test('an ended session, the save limit and a refusal above the ceiling are each said plainly', async (t) => {
  await elsewhere(stage('todo', 'off'));
  const page = await signIn(t);
  await choose(page, 'Duskits', 'Off');
  await sheet(page).locator('#reason').fill('Session test');
  await page.route('**/api/policy/changes', (route) => route.fulfill({ status: 429, json: { outcome: 'rate_limited' } }), { times: 1 });
  await sheet(page).getByRole('button', { name: 'Turn off everywhere' }).click();
  await sheet(page).getByRole('alert').getByText('Too many saves. Wait 10 minutes').waitFor();

  clockOffset = 13 * 60 * 60_000;
  await sheet(page).getByRole('button', { name: 'Turn off everywhere' }).click();
  await sheet(page).getByRole('alert').getByText('Your session ended, so this try was not saved.').waitFor();
  assert.equal(await sheet(page).locator('#reason').inputValue(), 'Session test');
  assert.equal(await sheet(page).getByRole('link', { name: /Sign in again/ }).getAttribute('target'), '_blank');
  await page.keyboard.press('Escape');
  clockOffset = 0;

  await choose(page, 'Duskits', 'Off');
  await sheet(page).locator('#reason').fill('Ceiling test');
  await page.route('**/api/policy/changes', (route) => route.fulfill({ status: 422, json: { outcome: 'above_ceiling', ceiling: 'primary' } }), { times: 1 });
  await sheet(page).getByRole('button', { name: 'Turn off everywhere' }).click();
  await sheet(page).getByRole('alert').getByText("Dusk's code limits this to Rising Dawn for now. Nothing changed.").waitFor();
  assert.equal(await sheet(page).getByRole('button', { name: 'Turn off everywhere' }).count(), 0);
  assert.equal(db.changes.length, 1);
});

test('a session that ends between saves returns to sign-in, and sign-out works', async (t) => {
  await elsewhere(stage('todo', 'off'));
  const page = await signIn(t);
  await status(page).click();
  await page.getByRole('button', { name: 'Sign out' }).click();
  await page.getByRole('alert').getByText('You are signed out.').waitFor();

  await page.getByRole('link', { name: 'Continue with Discord' }).click();
  await page.getByRole('heading', { name: 'Features' }).waitFor();
  clockOffset = 13 * 60 * 60_000;
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await page.getByRole('alert').getByText('Your session ended. Sign in again.').waitFor();
});

test('polls every 30 seconds, every 5 while a save waits, and not while hidden', async (t) => {
  await elsewhere(stage('todo', 'off'));
  report(1);
  const page = await open(t);
  await page.clock.install({ time: Date.now() });
  await page.goto(origin);
  await page.getByRole('link', { name: 'Continue with Discord' }).click();
  await page.clock.runFor(1_000);
  await page.getByRole('heading', { name: 'Features' }).waitFor();
  let reads = 0;
  page.on('request', (request) => request.url().endsWith('/api/policy') && (reads += 1));
  const after = async (ms) => {
    const start = reads;
    await page.clock.fastForward(ms);
    await page.waitForTimeout(400);
    return reads - start;
  };
  assert.equal(await after(20_000), 0);
  assert.equal(await after(11_000), 1);

  await elsewhere(stage('duskit', 'off'));
  report(1);
  assert.equal(await after(31_000), 1); // learns of the waiting save
  report(1);
  assert.equal(await after(5_500), 1);

  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  assert.equal(await after(120_000), 0);
});

test('test servers and testers are added by pasted ID and removed', async (t) => {
  await elsewhere(stage('todo', 'off'));
  const page = await signIn(t);
  await page.getByRole('button', { name: 'Choose test servers and testers' }).click();
  const box = page.getByRole('textbox', { name: 'Paste a server ID' });
  await box.fill('not-an-id');
  await box.press('Enter');
  await page.getByRole('alert').getByText('Paste a Discord ID').waitFor();
  await box.fill(SERVER);
  await box.press('Enter');
  assert.match(await sheet(page).innerText(), new RegExp(`Make server ${SERVER} a test server\\?[\\s\\S]*Duskits, Transfer hub`));
  await sheet(page).getByRole('button', { name: 'Asked for a pilot' }).click();
  await sheet(page).getByRole('button', { name: 'Make test server' }).click();
  await toast(page, 'Saved as version 2.');
  assert.deepEqual(db.state.document.testServers, [SERVER]);
  assert.equal(await page.getByRole('button', { name: `Test server ${SERVER}` }).count(), 1);

  await page.getByRole('textbox', { name: 'Paste an account ID' }).fill(TESTER);
  await page.getByRole('button', { name: 'Add tester' }).click();
  await sheet(page).getByRole('button', { name: 'Testing it' }).click();
  await sheet(page).getByRole('button', { name: 'Make tester' }).click();
  await toast(page, 'Saved as version 3.');
  await page.getByRole('button', { name: `Remove ${TESTER}` }).click();
  await sheet(page).getByRole('button', { name: 'Test finished' }).click();
  await sheet(page).getByRole('button', { name: 'Remove tester' }).click();
  await toast(page, 'Saved as version 4.');
  assert.deepEqual(db.state.document.testers, []);
});

/** A row as the bot records it. */
const recorded = (guildId, name, extra = {}) => ({
  guildId, name, isPrimary: false, joined: true, version: 0, status: 'updated', attempts: 0, errorCategory: null, updatedAt: new Date(), ...extra,
});
const HOME_ID = '200000000000000009';

test('recorded servers give names, a pick by name, and what Discord did with each change', async (t) => {
  await elsewhere(stage('todo', 'off'));
  db.servers = [recorded(HOME_ID, 'Home Hall', { isPrimary: true }), recorded(SERVER, 'Night Shift'), recorded('200000000000000002', 'Gone', { joined: false })];
  report(2);
  const page = await signIn(t);
  assert.match(await page.locator('.keep').innerText(), /Home Hall/);
  assert.match(await row(page, 'Tickets').innerText(), /Home Hall only for now/);
  await page.getByRole('button', { name: 'Choose test servers and testers' }).click();
  const box = page.getByRole('combobox', { name: 'Paste a server ID' });
  assert.deepEqual(await page.locator('datalist option').evaluateAll((all) => all.map((o) => [o.value, o.textContent])), [[SERVER, 'Night Shift']]);
  await box.fill('night shift');
  await box.press('Enter');
  assert.match(await sheet(page).innerText(), new RegExp(`Make Night Shift a test server\\?[\\s\\S]*Server ID ${SERVER}`));
  await sheet(page).getByRole('button', { name: 'Testing it' }).click();
  db.servers = [
    recorded(HOME_ID, 'Home Hall', { isPrimary: true, version: 2 }),
    recorded(SERVER, 'Night Shift', { version: 2, status: 'waiting', attempts: 1, errorCategory: 'rate_limited' }),
    recorded('200000000000000002', 'Late', { version: 2, status: 'failed', attempts: 5 }),
    recorded('200000000000000003', 'Untouched'),
  ];
  await sheet(page).getByRole('button', { name: 'Make test server' }).click();
  await toast(page, 'Saved as version 2.');
  await page.getByRole('button', { name: `Test server Night Shift, ${SERVER}` }).waitFor();
  await page.locator('.nav button', { hasText: 'Changes' }).click();
  const newest = page.locator('.crow').first();
  assert.match(await newest.innerText(), /Night Shift made a test server[\s\S]*Discord updated in 1 server, waiting in 1 server, failed in 1 server\./);
  // Nothing is recorded against the earlier version, so nothing is claimed for it.
  assert.doesNotMatch(await page.locator('.crow').last().innerText(), /Discord/);
  await newest.locator('.what button').click();
  assert.match(await page.locator('.more').innerText(), new RegExp(`Server ID\\s+${SERVER}`));
});

test('changes show reason, before and after, undo, and older pages', async (t) => {
  for (let index = 0; index < 60; index += 1) await elsewhere(stage('todo', index % 2 ? 'on' : 'off'), `Round ${index + 1}`);
  report(60);
  const page = await signIn(t);
  await page.getByRole('navigation', { name: 'Sections' }).first().getByRole('button', { name: 'Changes' }).click();
  assert.equal(await page.locator('.crow').count(), 50);
  await page.getByRole('button', { name: 'Show older changes' }).click();
  await page.locator('.crow').nth(59).waitFor();
  assert.equal(await page.getByRole('button', { name: 'Show older changes' }).count(), 0);

  await page.locator('.crow').nth(1).locator('.what button').click();
  assert.match(await page.locator('.more').innerText(), /Before\s+Every server[\s\S]*After\s+Off[\s\S]*Policy version\s+59[\s\S]*later change replaced this/);
  await page.locator('.crow').first().locator('.what button').click();
  await page.getByRole('button', { name: 'Undo change' }).click();
  assert.match(await sheet(page).innerText(), /To-do turned back on\.[\s\S]*It goes back to: Off\./);
  await sheet(page).getByRole('button', { name: 'Made by mistake' }).click();
  await sheet(page).getByRole('button', { name: 'Undo change' }).click();
  await toast(page, 'Saved as version 61.');
  await page.locator('.crow', { hasText: 'Undone: To-do turned off' }).waitFor();
  assert.equal(await page.locator('.crow').count(), 61, 'loaded pages stay');

  // Someone changes the same thing while the undo sheet is open.
  await page.locator('.crow').first().locator('.what button').click();
  await page.getByRole('button', { name: 'Undo change' }).click();
  await elsewhere(stage('todo', 'on'));
  await sheet(page).getByRole('button', { name: 'Made by mistake' }).click();
  await sheet(page).getByRole('button', { name: 'Undo change' }).click();
  await sheet(page).getByRole('alert').getByText('Something else changed first').waitFor();
  await sheet(page).getByRole('button', { name: 'Undo change' }).click();
  await sheet(page).getByRole('alert').getByText('Version 62 changed this later, so it cannot be undone.').waitFor();
});

test('hold changes read as sentences on Changes, and can be undone there', async (t) => {
  db.servers = [recorded(SERVER, 'Night Shift')];
  db.links = [`${SERVER}:#2QG2C08UP`];
  await elsewhere({ kind: 'set-auto-hold', on: false });
  await elsewhere({ kind: 'set-clan-decision', guildId: SERVER, clanTag: '#2QG2C08UP', value: 'hold' });
  report(2);
  const page = await signIn(t);
  await page.locator('.nav button', { hasText: 'Changes' }).click();
  const newest = page.locator('.crow').first();
  assert.match(await newest.innerText(), /#2QG2C08UP held in Night Shift/);
  assert.match(await page.locator('.crow').last().innerText(), /Automatic clan holds turned off/);
  await newest.locator('.what button').click();
  assert.match(await page.locator('.more').innerText(), /Before\s+Automatic[\s\S]*After\s+Held/);
  await page.getByRole('button', { name: 'Undo change' }).click();
  assert.match(await sheet(page).innerText(), /It goes back to: Automatic\./);
  await sheet(page).getByRole('button', { name: 'Made by mistake' }).click();
  await sheet(page).getByRole('button', { name: 'Undo change' }).click();
  await toast(page, 'Saved as version 3.');
  await page.locator('.crow', { hasText: 'Undone: #2QG2C08UP in Night Shift set back to automatic' }).waitFor();
});

test('a failed read says so instead of showing the last state as current', async (t) => {
  await elsewhere(stage('todo', 'off'));
  report(1);
  const page = await signIn(t);
  await page.route('**/api/policy', (route) => route.abort());
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await page.locator('.status', { hasText: "Can't reach the console" }).waitFor();
  await page.unroute('**/api/policy');
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await page.locator('.status', { hasText: 'Version 1 applied' }).waitFor();
});

for (const [label, viewport] of [['desktop 1440x1000', DESKTOP], ['phone 360x800', PHONE]]) {
  test(`${label}: every screen fits without sideways scrolling`, async (t) => {
    await elsewhere(stage('duskit', 'off'), 'A long reason without spaces'.replaceAll(' ', '') + 'x'.repeat(220));
    await elsewhere({ kind: 'set-test-server', guildId: SERVER, on: true });
    await elsewhere({ kind: 'set-tester', userId: TESTER, on: true });
    report(3);
    const phone = viewport === PHONE;
    const check = async (page, where, within) => {
      await noSideScroll(page, where);
      if (phone) await touchTargets(page, where, within);
    };
    const signedOut = await open(t, { viewport });
    await signedOut.goto(origin);
    await signedOut.getByRole('heading', { name: 'Owner access' }).waitFor();
    await check(signedOut, 'sign-in');

    const page = await signIn(t, { viewport });
    await check(page, 'features');
    await status(page).click();
    await check(page, 'status', '.pop');
    await page.keyboard.press('Escape');
    await row(page, 'Duskits').locator('.tn').click();
    await check(page, 'feature panel', '.rail.detail');
    if (phone) await page.getByRole('button', { name: 'All features' }).click();
    else await page.keyboard.press('Escape');
    await page.getByRole('button', { name: 'Choose test servers and testers' }).click();
    await check(page, 'testers panel', '.rail.detail');
    await page.keyboard.press('Escape');
    await choose(page, 'Base contest', 'Test servers');
    await check(page, 'sheet', 'dialog');
    await page.keyboard.press('Escape');
    await page.locator(phone ? '.tabs button' : '.nav button', { hasText: 'Changes' }).click();
    await page.locator('.crow .what button').last().click();
    await check(page, 'changes');
  });
}

test('screenshots with sample data', { skip: !SHOTS }, async (t) => {
  mkdirSync(SHOTS, { recursive: true });
  const ago = (minutes) => new Date(Date.now() - minutes * 60_000);
  await elsewhere({ kind: 'set-test-server', guildId: SERVER, on: true }, 'Asked for a pilot');
  await elsewhere({ kind: 'set-test-server', guildId: '200000000000000002', on: true }, 'Known alliance');
  await elsewhere({ kind: 'set-tester', userId: TESTER, on: true }, 'Testing it');
  await elsewhere(stage('transfer-hub', 'off'), 'Problem reported');
  await elsewhere(stage('transfer-hub', 'test'), 'Problem fixed');
  await elsewhere(stage('base-contest', 'test'), 'Testing it');
  const on = (guildId, name, extra) => recorded(guildId, name, { version: 6, ...extra });
  db.servers = [
    on(HOME_ID, 'Rising Dawn', { isPrimary: true }), on(SERVER, 'Night Shift'), on('200000000000000002', 'Iron Harbor'),
    on('200000000000000004', 'Cinder Keep', { status: 'waiting', attempts: 2 }), on('200000000000000005', 'Old Mill'),
  ];
  [1600, 1500, 140, 95, 40, 3].forEach((minutes, index) => (db.changes[index].createdAt = ago(minutes)));
  report(6);
  const shot = (page, name) => page.screenshot({ path: join(SHOTS, `${name}.png`) });

  const out = await open(t, { scale: 2 });
  await out.goto(origin);
  await out.getByRole('heading', { name: 'Owner access' }).waitFor();
  await shot(out, 'sign-in');

  const page = await signIn(t, { scale: 2 });
  await page.mouse.move(0, 0);
  await shot(page, 'features-desktop');
  await row(page, 'Base contest').locator('.tn').click();
  await page.mouse.move(0, 0);
  await shot(page, 'feature-panel');
  await page.locator('.rail.detail').getByRole('button', { name: 'Every server' }).click();
  await sheet(page).getByRole('button', { name: 'Ready to release' }).click();
  await shot(page, 'confirm-sheet');
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Choose test servers and testers' }).click();
  await page.mouse.move(0, 0);
  await shot(page, 'test-servers');
  await page.keyboard.press('Escape');
  await page.locator('.nav button', { hasText: 'Changes' }).click();
  await page.locator('.crow .what button').first().click();
  await page.mouse.move(0, 0);
  await shot(page, 'changes');

  const phone = await signIn(t, { viewport: { width: 390, height: 844 }, scale: 2 });
  await shot(phone, 'features-phone');
});
