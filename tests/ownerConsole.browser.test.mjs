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

const db = { state: null, runtime: null, changes: [], servers: [], links: [], tables: {}, broken: [], use: [] };
/** The tables the Servers and Clans screens read. */
const emptyTables = () => ({
  guildClan: [], blacklistClan: [], guildSetup: [], trackedClan: [], blacklistMemberTie: [], blacklistMemberTieCoverage: [],
  clanWarHistory: [], fwaClanWarLogCurrent: [], syncClanReadinessSnapshot: [], linkedClanHealth: [],
});
const copy = (value) => (value === null || value === undefined ? null : structuredClone(value));
const matches = (row, where = {}) => Object.entries(where).every(([key, want]) =>
  want && typeof want === 'object' ? (want.lt === undefined || row[key] < want.lt) && (want.gt === undefined || row[key] > want.gt) : row[key] === want);
const where = (row, filter = {}) => Object.entries(filter).every(([key, want]) => {
  if (key === 'OR') return want.some((part) => where(row, part));
  if (key === 'NOT') return !where(row, want);
  if (want && typeof want === 'object' && !(want instanceof Date)) {
    return (!want.in || want.in.includes(row[key])) && (!('not' in want) || row[key] !== want.not) &&
      (!want.gte || row[key] >= want.gte) && (!want.lte || row[key] <= want.lte);
  }
  return row[key] === want;
});
const table = (name) => async ({ where: filter, orderBy, take } = {}) => {
  if (db.broken.includes(name)) throw new Error('permission denied');
  const rows = (db.tables[name] ?? []).filter((row) => where(row, filter));
  const [field, direction] = Object.entries([orderBy ?? []].flat()[0] ?? {})[0] ?? [];
  if (direction === 'desc') rows.sort((a, b) => b[field] - a[field]);
  return copy(rows.slice(0, take ?? rows.length));
};
const newestFirst = (rows) => [...rows].sort((a, b) => b.version - a.version);
const fakePrisma = {
  $transaction: (run) => run(fakePrisma),
  $executeRaw: async () => 1,
  // The Personal screen's totals. Which rows are counted is proved against PostgreSQL.
  $queryRaw: async () => copy(db.use),
  $disconnect: async () => {},
  ...Object.fromEntries(Object.keys(emptyTables()).map((name) => [name, { findMany: table(name) }])),
  guildClan: {
    findUnique: async ({ where: { guildId_clanTag: { guildId, clanTag } } }) =>
      (db.links.includes(`${guildId}:${clanTag}`) || db.tables.guildClan.some((row) => row.guildId === guildId && row.clanTag === clanTag)
        ? { guildId } : null),
    findMany: table('guildClan'),
  },
  platformPolicyState: {
    findUnique: async () => copy(db.state),
    upsert: async ({ create }) => (db.state = copy(create)),
  },
  platformPolicyRuntime: { findUnique: async () => copy(db.runtime) },
  platformPolicyGuild: {
    findMany: async () => copy(db.servers),
    findFirst: async () => copy(db.servers.find((row) => row.isPrimary)),
  },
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
  Object.assign(db, { state: null, runtime: null, changes: [], servers: [], links: [], tables: emptyTables(), broken: [], use: [] });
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

/* ---- servers and clans ---- */

const { COMPO_SIMILAR_CORE_POLICY } = require('../dist/helper/compoRosterScoring.js');
const hoursAgo = (hours) => new Date(Date.now() - hours * 3_600_000);
const TAGS = { bad: '#2QG2C08UP', allowed: '#2QG2C08UQ', war: '#2QG2C08UR', fine: '#2QG2C08UG', ours: '#2QG2C08UL' };
const [MAPLE, HARBOR, QUIET] = [SERVER, '200000000000000002', '200000000000000003'];

/** One small synthetic alliance: a home clan, two servers with clans and one with none. */
function alliance() {
  db.servers = [
    recorded(HOME_ID, 'Rising Dawn', { isPrimary: true }), recorded(MAPLE, 'Maple Syndicate'), recorded(HARBOR, 'Iron Harbor'),
    recorded(QUIET, 'Quiet Storm'),
  ];
  const linked = (guildId, clanTag, name, type = 'FWA') => ({ guildId, clanTag, name, type, preSetup: false });
  const wars = (clanTag, codes) => codes.map(([matchType, expectedOutcome, actualOutcome, clanStars], index) => ({
    clanTag, matchType, expectedOutcome, actualOutcome, clanStars, warStartTime: hoursAgo(48 * (codes.length - index)), warEndTime: hoursAgo(1),
  }));
  Object.assign(db.tables, {
    guildClan: [
      linked(MAPLE, TAGS.bad, 'Grim Tidings'), linked(MAPLE, TAGS.allowed, 'Second Light'), linked(MAPLE, TAGS.war, 'Barley Field', 'COMPETITIVE'),
      linked(HARBOR, TAGS.fine, 'Harbor Lights'),
    ],
    blacklistClan: [
      { clanTag: TAGS.bad, clanName: 'Grim Tidings', active: true }, { clanTag: TAGS.allowed, clanName: 'Second Light', active: true },
    ],
    guildSetup: [{ guildId: MAPLE, activatedAt: hoursAgo(500), waitlistedAt: null }, { guildId: HARBOR, activatedAt: null, waitlistedAt: hoursAgo(3) }],
    trackedClan: [{ tag: TAGS.ours, name: 'Morning Watch' }],
    blacklistMemberTie: [{ guildId: HARBOR, clanTag: TAGS.bad, memberCount: 4, leaderMemberCount: 1 }],
    blacklistMemberTieCoverage: [TAGS.bad, TAGS.allowed].map((clanTag) => ({ guildId: MAPLE, clanTag, observedAt: hoursAgo(2) })),
    clanWarHistory: wars(TAGS.ours, [
      ['FWA', 'WIN', 'WIN', 118], ['FWA', 'LOSE', 'LOSE', 96], ['MM', null, 'WIN', 120], ['BL', null, 'WIN', 133], ['FWA', 'LOSE', 'WIN', 124],
    ]),
    fwaClanWarLogCurrent: [
      { clanTag: TAGS.fine, endTime: hoursAgo(30), opponentInfo: 'fwa', result: 'win' },
      { clanTag: TAGS.fine, endTime: hoursAgo(6), opponentInfo: 'unknown', result: 'win' },
    ],
    syncClanReadinessSnapshot: [{ clanTag: TAGS.ours, syncTime: hoursAgo(20), compositionCapture: JSON.stringify({ fwaLineupSimilarity: {
      algorithmVersion: COMPO_SIMILAR_CORE_POLICY.policyVersion, similarCount: 74, referenceCount: 200,
    } }) }],
    linkedClanHealth: [{ clanTag: TAGS.allowed, rosterSyncedAt: hoursAgo(20), lineupCapture: JSON.stringify({ fwaLineupSimilarity: {
      algorithmVersion: COMPO_SIMILAR_CORE_POLICY.policyVersion, similarCount: 20, referenceCount: 200,
    } }) }],
  });
}
const allow = { kind: 'set-clan-decision', guildId: MAPLE, clanTag: TAGS.allowed, value: 'allow' };
const tab = (page, name) => page.locator('.nav button:visible, .tabs button:visible', { hasText: name });
const clanRow = (page, name) => page.locator('button.krow', { has: page.locator(`.kname b:text-is("${name}")`) });
const serverRow = (page, name) => page.locator('button.srow', { has: page.locator(`.sname b:text-is("${name}")`) });
const panel = (page) => page.locator('.rail.detail');
const marks = (scope) => scope.locator('.emo').first().evaluate((node) => [...node.children].map((child) => child.textContent));
const openClans = async (page) => {
  await tab(page, 'Clans').click();
  await clanRow(page, 'Grim Tidings').waitFor();
};

test('the Clans screen lists every clan, those needing a decision first, with their syncs and lineups', async (t) => {
  alliance();
  await elsewhere(allow);
  report(1);
  const page = await signIn(t);
  await openClans(page);
  assert.deepEqual(await page.locator('button.krow .kname b').allInnerTexts(),
    ['Grim Tidings', 'Harbor Lights', 'Barley Field', 'Second Light', 'Morning Watch']);
  assert.match(await clanRow(page, 'Grim Tidings').innerText(), /Maple Syndicate\s+On hold/);
  assert.match(await clanRow(page, 'Second Light').innerText(), /Allowed by you/);
  assert.match(await clanRow(page, 'Harbor Lights').innerText(), /Not on the blacklist\s+n\/a/);
  assert.match(await clanRow(page, 'Barley Field').innerText(), /War clan/);
  assert.equal(await clanRow(page, 'Barley Field').locator('.emo').count(), 0);

  const ours = clanRow(page, 'Morning Watch');
  assert.match(await ours.innerText(), /Rising Dawn[\s\S]*37%/);
  assert.doesNotMatch(await ours.innerText(), /74 of 200/);
  assert.deepEqual(await marks(ours), ['🟢', '🔴', '⚪', '⚫', '🏴‍☠️']);
  assert.equal(await ours.getByRole('img').getAttribute('aria-label'),
    'Last 5 syncs, oldest first: FWA win, FWA loss, Mismatch, Faced a blacklisted clan, Won a lose war with over 100 stars');
  assert.deepEqual(await marks(clanRow(page, 'Harbor Lights')), ['🟢', '🔘']);
  assert.match(await page.locator('.legend').innerText(), /FWA win[\s\S]*Won a lose war with over 100 stars[\s\S]*No result or unknown/);
  assert.doesNotMatch(await page.locator('.main').innerText(), /competitive|deviation|\u2014/i);

  const names = () => page.locator('button.krow .kname b').allInnerTexts();
  await page.getByRole('button', { name: 'Needs a look 1' }).click();
  assert.deepEqual(await names(), ['Grim Tidings']);
  await page.getByRole('button', { name: /Won a lose war 1/ }).click();
  assert.deepEqual(await names(), ['Morning Watch']);
  await page.getByRole('button', { name: 'All 5' }).click();
  const find = page.getByRole('searchbox', { name: 'Find a clan or server' });
  await find.pressSequentially('maple');
  assert.deepEqual(await names(), ['Grim Tidings', 'Barley Field', 'Second Light']);
  await find.fill('nothing like it');
  assert.equal(await page.locator('.main .empty').innerText(), 'No clan matches.');
});

test('a decision goes through the sheet, shows as saved, and says whether Dusk applied it', async (t) => {
  alliance();
  await elsewhere(allow);
  report(1);
  const page = await signIn(t);
  await openClans(page);
  await clanRow(page, 'Grim Tidings').click();
  assert.match(await panel(page).innerText(), /On hold\s+Dusk does nothing for this clan in this server\./);
  assert.equal(await panel(page).getByRole('button', { name: 'Back to automatic' }).count(), 0);
  await panel(page).getByRole('button', { name: 'Allow', exact: true }).click();
  assert.match(await sheet(page).innerText(), /Allow Grim Tidings in Maple Syndicate\?/);
  const save = sheet(page).getByRole('button', { name: 'Allow', exact: true });
  assert.equal(await save.isDisabled(), true, 'a reason is required');
  await sheet(page).getByRole('button', { name: 'Checked it' }).click();
  await save.click();
  await toast(page, 'Saved as version 2.');
  await panel(page).getByText('Your decision: allow.').waitFor();
  assert.match(await panel(page).innerText(), /Allowed by you[\s\S]*Waiting for Dusk/);
  assert.match(await clanRow(page, 'Grim Tidings').innerText(), /Allowed by you\s+Waiting for Dusk/);
  assert.equal(db.state.document.clanDecisions[`${MAPLE}:${TAGS.bad}`], 'allow');

  report(2);
  await panel(page).getByText('Saved. Dusk applied it.').waitFor({ timeout: 8_000 });
  await panel(page).getByRole('button', { name: 'Hold', exact: true }).click();
  await sheet(page).getByRole('button', { name: 'Problem reported' }).click();
  await sheet(page).getByRole('button', { name: 'Hold clan' }).click();
  await toast(page, 'Saved as version 3.');
  await panel(page).getByText('Your decision: hold.').waitFor();
  await panel(page).getByRole('button', { name: 'Back to automatic' }).click();
  await sheet(page).getByRole('button', { name: 'Finished checking' }).click();
  await sheet(page).getByRole('button', { name: 'Back to automatic' }).click();
  await toast(page, 'Saved as version 4.');
  assert.equal(db.state.document.clanDecisions[`${MAPLE}:${TAGS.bad}`], undefined);

  // The home server is never held, so there is nothing to press.
  await clanRow(page, 'Morning Watch').click();
  assert.match(await panel(page).innerText(), /Rising Dawn is never held\./);
  assert.equal(await panel(page).getByRole('button', { name: /^(Allow|Hold|Back to automatic)$/ }).count(), 0);
  assert.match(await panel(page).innerText(), /37% \(74 of 200\)\s+From the last sync/);
  await clanRow(page, 'Second Light').click();
  assert.match(await panel(page).innerText(), /10% \(20 of 200\)\s+From the war lineup, /);

  await page.getByRole('switch', { name: 'Hold blacklisted clans' }).click();
  assert.match(await sheet(page).innerText(), /Stop holding blacklisted clans\?/);
  await sheet(page).getByRole('button', { name: 'Testing it' }).click();
  await sheet(page).getByRole('button', { name: 'Stop holding' }).click();
  await toast(page, 'Saved as version 5.');
  assert.equal(db.state.document.autoHold, false);
  await clanRow(page, 'Grim Tidings').locator('.kchk', { hasText: 'On the blacklist' }).waitFor();
  assert.equal(await page.getByRole('switch', { name: 'Hold blacklisted clans' }).getAttribute('aria-checked'), 'false');
});

test('with no saved policy the Clans screen says nothing is held yet', async (t) => {
  alliance();
  const page = await signIn(t);
  await openClans(page);
  assert.match(await page.locator('.gate').innerText(), /Nothing is held yet: no policy is saved\./);
  assert.match(await clanRow(page, 'Grim Tidings').innerText(), /On the blacklist/);
  assert.doesNotMatch(await page.locator('.main').innerText(), /On hold/);
  await clanRow(page, 'Grim Tidings').click();
  assert.match(await panel(page).innerText(), /Nothing is held yet: no policy is saved\./);
  await page.getByRole('switch', { name: 'Hold blacklisted clans' }).click();
  assert.match(await sheet(page).innerText(), /not in force yet[\s\S]*Blacklisted server clans: held\./);
});

test('what cannot be checked or read is shown as unknown, never as clear', async (t) => {
  alliance();
  db.tables.blacklistClan = [];
  db.broken = ['clanWarHistory', 'syncClanReadinessSnapshot'];
  const page = await signIn(t);
  await openClans(page);
  const text = await page.locator('.main').innerText();
  assert.match(text, /no clan counts as clear/);
  assert.doesNotMatch(text, /Not on the blacklist\b/);
  assert.match(await clanRow(page, 'Morning Watch').innerText(), /Unknown[\s\S]*Unknown/);
  assert.equal(await page.locator('.emo').count(), 0);
  await page.getByRole('button', { name: 'Needs a look 0' }).click();
  assert.equal(await page.locator('.main .empty').innerText(), 'Unknown: there is no blacklist to check against.');
});

test('a failed read of the details says so and can be tried again', async (t) => {
  alliance();
  const page = await signIn(t);
  await page.route('**/api/overview', (route) => route.fulfill({ status: 503, json: { outcome: 'service_error' } }), { times: 1 });
  await tab(page, 'Clans').click();
  await page.getByText('The details did not load.').waitFor();
  assert.equal(await page.locator('button.krow').count(), 0);
  await page.getByRole('button', { name: 'Try again' }).click();
  await clanRow(page, 'Grim Tidings').waitFor();
});

test('the Servers screen shows setup, clans and member counts, and makes a test server', async (t) => {
  alliance();
  await elsewhere(allow);
  db.servers[1] = recorded(MAPLE, 'Maple Syndicate', { version: 1, status: 'failed' });
  report(1);
  let reads = 0;
  const page = await signIn(t);
  page.on('request', (request) => request.url().endsWith('/api/overview') && (reads += 1));
  assert.equal(reads, 0, 'read only when a screen that shows it opens');
  await tab(page, 'Servers').click();
  await serverRow(page, 'Iron Harbor').waitFor();
  assert.equal((await page.locator('button.srow .sname b').allInnerTexts())[0], 'Iron Harbor', 'flagged first');
  assert.match(await serverRow(page, 'Rising Dawn').innerText(), /Home server\s+1 clan\s+Not checked yet/);
  assert.match(await serverRow(page, 'Iron Harbor').innerText(), /Waiting for room\s+1 clan\s+4 members \(1 leader or co-leader\) in a blacklisted clan/);
  assert.match(await serverRow(page, 'Maple Syndicate').innerText(), /Discord failed\s+Turned on\s+3 clans\s+None flagged/);
  assert.match(await serverRow(page, 'Quiet Storm').innerText(), /Not turned on\s+0 clans\s+Not checked yet/);
  await page.getByRole('searchbox', { name: 'Find a server' }).fill('quiet');
  assert.equal(await page.locator('button.srow').count(), 1);
  await page.getByRole('searchbox', { name: 'Find a server' }).fill('');

  await serverRow(page, 'Iron Harbor').click();
  assert.match(await panel(page).innerText(), /Members’ accounts\s+Flagged\s+Grim Tidings\s+4 members \(1 leader or co-leader\)\. This clan is blacklisted\./);
  assert.doesNotMatch(await panel(page).innerText(), /permission|installed|block this server/i);
  await panel(page).getByRole('switch', { name: 'Iron Harbor is a test server' }).click();
  await sheet(page).getByRole('button', { name: 'Testing it' }).click();
  await sheet(page).getByRole('button', { name: 'Make test server' }).click();
  await toast(page, 'Saved as version 2.');
  assert.deepEqual(db.state.document.testServers, [HARBOR]);
  await panel(page).getByRole('switch', { name: 'Iron Harbor is a test server', checked: true }).waitFor();
  assert.match(await panel(page).innerText(), /Iron Harbor made a test server[\s\S]*Waiting for Dusk/);

  // A clan in the server opens it on the Clans screen, and closing returns to that clan's row.
  await panel(page).locator('.open', { hasText: 'Harbor Lights' }).click();
  await panel(page).getByRole('heading', { name: 'Harbor Lights' }).waitFor();
  assert.equal(await tab(page, 'Clans').getAttribute('aria-current'), 'page');
  await page.keyboard.press('Escape');
  assert.equal(await clanRow(page, 'Harbor Lights').evaluate((node) => node === document.activeElement), true);

  await tab(page, 'Servers').click();
  await serverRow(page, 'Rising Dawn').click();
  assert.match(await panel(page).innerText(), /Home server\.[\s\S]*Always a test server[\s\S]*Morning Watch/);
  assert.equal(await panel(page).getByRole('switch').count(), 0);
});

test('the Servers and Clans screens work by keyboard', async (t) => {
  alliance();
  await elsewhere(allow);
  const page = await signIn(t);
  await openClans(page);
  const target = clanRow(page, 'Grim Tidings');
  for (let presses = 0; presses < 40 && !(await target.evaluate((node) => node === document.activeElement)); presses += 1) await page.keyboard.press('Tab');
  assert.equal(await target.evaluate((node) => node === document.activeElement), true, 'reachable with Tab');
  await page.keyboard.press('Enter');
  assert.equal(await panel(page).locator('h2').evaluate((node) => node === document.activeElement), true);
  await panel(page).getByRole('button', { name: 'Allow', exact: true }).press('Enter');
  await sheet(page).locator('#reason').fill('By keyboard');
  await sheet(page).locator('#reason').press('Enter');
  await toast(page, 'Saved as version 2.');
  await panel(page).getByText('Your decision: allow.').waitFor();
  assert.equal(await page.evaluate(() => !!document.activeElement.closest('.rail.detail')), true, 'focus stays in the panel');
  await page.keyboard.press('Escape');
  assert.equal(await panel(page).count(), 0);
});

for (const [label, viewport] of [['desktop 1440x1000', DESKTOP], ['phone 360x800', PHONE]]) {
  test(`${label}: Servers and Clans fit without sideways scrolling`, async (t) => {
    alliance();
    db.tables.guildClan[0].name = 'AVeryLongClanNameWithoutSpaces'.repeat(2);
    await elsewhere(allow);
    const phone = viewport === PHONE;
    const check = async (page, where, within) => {
      await noSideScroll(page, where);
      if (phone) await touchTargets(page, where, within);
    };
    const page = await signIn(t, { viewport });
    for (const [screen, rows] of [['Servers', 'button.srow'], ['Clans', 'button.krow']]) {
      await tab(page, screen).click();
      await page.locator(rows).first().waitFor();
      await check(page, screen);
      for (let index = 0; index < 2; index += 1) {
        await page.locator(rows).nth(index).click();
        await check(page, `${screen} panel`, '.rail.detail');
        if (phone) await page.getByRole('button', { name: `All ${screen.toLowerCase()}` }).click();
        else await page.keyboard.press('Escape');
      }
    }
  });
}

/* ---- personal command use ---- */

const totals = (command, place, people, uses, failed, at) => ({ command, place, people, uses, failed, lastUsedAt: at });
/** What the database's grouping answers: each command by place, each command, and everyone. */
const someUse = () => [
  totals('todo', 'direct', 4, 19, 1, hoursAgo(1)), totals('todo', 'server', 2, 6, 0, hoursAgo(50)),
  totals('todo', null, 5, 25, 1, hoursAgo(1)),
  totals('potion', 'server', 1, 3, 1, hoursAgo(26)), totals('potion', null, 1, 3, 1, hoursAgo(26)),
  totals(null, null, 5, 28, 2, hoursAgo(1)),
];
const noUse = () => [totals(null, null, 0, 0, 0, null)];

for (const [label, viewport] of [['desktop 1440x1000', DESKTOP], ['phone 360x800', PHONE]]) {
  test(`${label}: the Personal screen says who used what, says when nobody did, and never shows unread as zero`, async (t) => {
    db.servers = [recorded(HOME_ID, 'Rising Dawn', { isPrimary: true })];
    db.use = someUse();
    const page = await signIn(t, { viewport, scale: SHOTS ? 2 : 1 });
    const view = page.locator('.main');
    const shot = async (name) => {
      if (!SHOTS) return;
      mkdirSync(SHOTS, { recursive: true });
      await page.mouse.move(0, 0);
      await page.screenshot({ path: join(SHOTS, `${name}-${viewport === PHONE ? 'phone' : 'desktop'}.png`) });
    };
    await tab(page, 'Personal').click();
    await view.getByText(/^Yes\. 5 people used them /).waitFor();
    const rows = await view.locator('ul.use li').allInnerTexts();
    assert.match(rows[0], /\/todo\s+5 people, 25 uses, 1 failed, last used today/);
    assert.match(rows[0], /Direct message: 4 people, 19 uses, 1 failed[\s\S]*Server without Dusk: 2 people, 6 uses, 0 failed/);
    assert.match(rows[1], /\/potion[\s\S]*Direct message: not used\s+Server without Dusk: 1 person, 3 uses, 1 failed/);
    assert.match(rows[2], /\/account\s+Not used yet/);
    await view.getByText(/counted as successes/).waitFor();
    await noSideScroll(page, 'personal');
    if (viewport === PHONE) await touchTargets(page, 'personal', 'body');
    await shot('personal-used');

    // The next read is a new console's, so nothing is answered from the last one's cache.
    const again = async () => {
      server.handler = server.newHandler();
      await page.reload();
      await page.locator('.status').waitFor();
      await tab(page, 'Personal').click();
    };
    db.use = noUse();
    await again();
    await view.getByText(/^No\. Nobody has used them /).waitFor();
    assert.equal(await view.locator('ul.use li', { hasText: 'Not used yet' }).count(), 3);
    await shot('personal-none');

    // With no server recorded, server use cannot be left out.
    db.servers = [];
    await again();
    await view.getByText('Unknown. Personal use could not be read.').waitFor();
    assert.equal(await view.locator('ul.use').count(), 0);
    assert.deepEqual(page.problems, []);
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

  alliance();
  await elsewhere(allow, 'Checked it');
  report(7);
  db.servers = db.servers.map((server) => ({ ...server, version: 7 }));
  for (const [suffix, options] of [['desktop', { scale: 2 }], ['phone', { viewport: { width: 390, height: 844 }, scale: 2 }]]) {
    const view = await signIn(t, options);
    for (const screen of ['Servers', 'Clans']) {
      await tab(view, screen).click();
      await view.locator(screen === 'Servers' ? 'button.srow' : 'button.krow').first().waitFor();
      await view.mouse.move(0, 0);
      await shot(view, `${screen.toLowerCase()}-${suffix}`);
    }
    await clanRow(view, 'Grim Tidings').click();
    await view.mouse.move(0, 0);
    await shot(view, suffix === 'desktop' ? 'clan-panel' : 'clan-panel-phone');
    if (suffix === 'phone') await view.getByRole('button', { name: 'All clans' }).click();
    await tab(view, 'Servers').click();
    await serverRow(view, 'Iron Harbor').click();
    await view.mouse.move(0, 0);
    await shot(view, `server-panel-${suffix}`);
  }
});
