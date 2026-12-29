import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "../src/prisma";
import { createPlayerLink, deletePlayerLink, revokePlayerLinkVerification } from "../src/services/PlayerLinkService";
import { listVerifiedWeights } from "../src/services/WeightLabHistoryService";
import { WEIGHT_CHECK_MODEL, villageUpgradePoints } from "../src/services/weightLabCheck";
import { loadRefitPairs } from "../src/services/weightLabRefit";
import { loadProfileWeight } from "../src/services/AccountProfileDataService";
import { createWeightLabHandler } from "../src/services/web/WeightLabWebServer";
import type { DiscordFetch } from "../src/services/web/DiscordWebSession";
import { assertDisposableDatabaseUrl } from "./helpers/disposableDatabase";

/**
 * Private Weight Lab history over HTTP against real PostgreSQL. Skipped unless WEIGHT_LAB_HISTORY_PG_TEST_URL
 * is set; it empties the history, PlayerLink and PlayerCurrent tables of that disposable database.
 */
const databaseUrl = process.env.WEIGHT_LAB_HISTORY_PG_TEST_URL;
if (databaseUrl) {
  assertDisposableDatabaseUrl(databaseUrl, "weight_lab_history_test");
  process.env.DATABASE_URL = databaseUrl;
}

vi.mock("../src/helper/dozzleLogger", () => ({
  dozzleLog: { trace: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() },
}));

const ORIGIN = "https://weightlab.example";
const ALICE = "111111111111111111";
const BOB = "222222222222222222";
const MAIN = "#PYLQ0289";
const ALT = "#GRJCUV89";
const config = { origin: ORIGIN, clientId: "client-id", clientSecret: "client-secret", sessionSecret: "s".repeat(32), host: "127.0.0.1", port: 0 };

let server: http.Server;
let base: string;
let clock: number;
let discordUser: string;

const fakeDiscord = (async (url: string) =>
  url.endsWith("/oauth2/token")
    ? new Response(JSON.stringify({ access_token: "discord-token" }), { status: 200 })
    : new Response(JSON.stringify({ id: discordUser, username: "member", global_name: "Member" }), { status: 200 })) as unknown as DiscordFetch;

const village = (tag: string, extra: Record<string, unknown> = {}) => ({
  tag,
  timestamp: 1798300000,
  apiToken: "never-store-me",
  buildings: [
    { data: 1000001, lvl: 16, note: "drop-me" },
    { data: 1000012, lvl: 12, cnt: 3 },
    { data: 1000009, lvl: 20, timer: 500 },
    { data: 1000012, lvl: 9, village: "builderBase" },
  ],
  traps: [{ data: 12000000, lvl: 10, cnt: 5 }],
  decos: [{ data: 18000000 }],
  ...extra,
});

const cookiePair = (header: string) => header.split(";")[0]!;
async function signIn(userId: string): Promise<string> {
  discordUser = userId;
  const login = await fetch(`${base}/auth/discord/login`, { redirect: "manual" });
  const state = new URL(login.headers.get("location")!).searchParams.get("state")!;
  const callback = await fetch(`${base}/auth/discord/callback?code=c&state=${state}`, {
    redirect: "manual",
    headers: { Cookie: cookiePair(login.headers.getSetCookie()[0]!) },
  });
  return cookiePair(callback.headers.getSetCookie().find((value) => value.startsWith("__Host-dusk_lab_session="))!);
}
const get = async (path: string, cookie: string) => {
  const response = await fetch(`${base}${path}`, { headers: { Cookie: cookie } });
  return { status: response.status, body: (await response.json()) as any };
};
const save = async (cookie: string, body: Record<string, unknown>, headers: Record<string, string> = {}) => {
  const response = await fetch(`${base}/lab/api/analyses`, {
    method: "POST",
    headers: { Cookie: cookie, Origin: ORIGIN, "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: (await response.json()) as any };
};
const submission = (tag: string, extra: Record<string, unknown> = {}) => ({
  playerTag: tag,
  export: village(tag),
  measuredWeight: 150000,
  measurementMode: "auto",
  goalWeight: null,
  calculatorVersion: "2026-11-23.1",
  ...extra,
});
const history = (cookie: string, tag: string) => get(`/lab/api/analyses?tag=${encodeURIComponent(tag)}`, cookie);
const link = (playerTag: string, targetDiscordUserId: string) => createPlayerLink({ playerTag, targetDiscordUserId, selfService: true });

describe.skipIf(!databaseUrl)("Weight Lab private history", () => {
  beforeEach(async () => {
    await prisma.weightLabAnalysis.deleteMany();
    await prisma.playerLinkOwnershipEvent.deleteMany();
    await prisma.playerCurrent.deleteMany();
    await prisma.playerLink.deleteMany();
    clock = Date.parse("2026-12-27T00:00:00Z");
    const handler = createWeightLabHandler({ config, fetch: fakeDiscord, now: () => clock });
    server = http.createServer((request, response) => void handler(request, response));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    await link(MAIN, ALICE);
    await link(ALT, ALICE);
  });
  afterEach(() => new Promise<void>((resolve) => server.close(() => resolve())));
  afterAll(() => prisma.$disconnect());

  it("lists only the signed-in member's linked accounts, with Town Hall when known", async () => {
    await prisma.playerCurrent.create({ data: { playerTag: MAIN, playerName: "Mossfern", townHall: 16 } });
    await link("#2LQGRJCU", BOB);
    const me = await get("/lab/api/me", await signIn(ALICE));
    expect(me.status).toBe(200);
    expect(me.body.accounts).toEqual([
      { playerTag: MAIN, playerName: "Mossfern", townHall: 16, lastSavedAt: null, warWeight: null },
      { playerTag: ALT, playerName: null, townHall: null, lastSavedAt: null, warWeight: null },
    ]);
  });

  it("saves and reopens only the village fields the calculator needs", async () => {
    const cookie = await signIn(ALICE);
    const saved = await save(cookie, submission(MAIN, { goalWeight: 160000 }));
    expect(saved).toMatchObject({ status: 201, body: { outcome: "saved" } });
    const opened = await get(`/lab/api/analyses/${saved.body.entry.id}`, cookie);
    expect(opened.body.entry).toMatchObject({ playerTag: MAIN, measuredWeight: 150000, goalWeight: 160000, townHall: 16, calculatorVersion: "2026-11-23.1" });
    expect(opened.body.entry.village).toEqual({
      timestamp: 1798300000,
      buildings: [{ data: 1000001, lvl: 16 }, { data: 1000012, lvl: 12, cnt: 3 }, { data: 1000009, lvl: 20, timer: 500 }],
      traps: [{ data: 12000000, lvl: 10, cnt: 5 }],
    });
    const stored = await prisma.weightLabAnalysis.findMany();
    expect(JSON.stringify(stored)).not.toMatch(/never-store-me|drop-me|builderBase|18000000/);
  });

  it("keeps each account's history apart", async () => {
    const cookie = await signIn(ALICE);
    await save(cookie, submission(MAIN));
    await save(cookie, submission(ALT, { measuredWeight: 90000 }));
    expect((await history(cookie, MAIN)).body.entries.map((e: any) => e.measuredWeight)).toEqual([150000]);
    expect((await history(cookie, ALT)).body.entries.map((e: any) => e.measuredWeight)).toEqual([90000]);
  });

  it("shows a saved storage reading as the unverified total everywhere", async () => {
    const cookie = await signIn(ALICE);
    const saved = await save(cookie, submission(MAIN, { measuredWeight: 33800 }));
    expect(saved.body.entry.measuredWeight).toBe(169000);
    const listed = await history(cookie, MAIN);
    expect(listed.body.entries.map((e: any) => e.measuredWeight)).toEqual([169000]);
    expect(listed.body.check).toMatchObject({ status: "unverified", reason: "storage_reading", measuredWeight: 169000 });
    expect((await get("/lab/api/me", cookie)).body.accounts[0].warWeight).toBe(169000);
  });

  it("persists explicit Total, Auto and One storage semantics through every Weight Lab read", async () => {
    const cookie = await signIn(ALICE);
    const th9 = (tag: string) => village(tag, { buildings: [{ data: 1000001, lvl: 9 }] });
    const explicitTotal = await save(cookie, submission(MAIN, { export: th9(MAIN), measuredWeight: 14000, measurementMode: "total" }));
    const automatic = await save(cookie, submission(ALT, { export: th9(ALT), measuredWeight: 14000, measurementMode: "auto" }));
    expect(explicitTotal.body.entry.measuredWeight).toBe(14000);
    expect(automatic.body.entry.measuredWeight).toBe(70000);
    expect((await history(cookie, MAIN)).body.entries[0].measuredWeight).toBe(14000);
    expect((await history(cookie, ALT)).body.entries[0].measuredWeight).toBe(70000);
    const accounts = (await get("/lab/api/me", cookie)).body.accounts;
    expect(new Map(accounts.map((account: any) => [account.playerTag, account.warWeight]))).toEqual(new Map([[MAIN, 14000], [ALT, 70000]]));
    const enabled = process.env.DUSK_WEIGHT_LAB_ENABLED;
    process.env.DUSK_WEIGHT_LAB_ENABLED = "true";
    try {
      expect((await loadProfileWeight({ discordUserId: ALICE, tag: MAIN, linkedName: "Mossfern", recordGuildIds: [] })).weight).toMatchObject({ kind: "recorded", value: 14000, source: "Saved in Weight Lab" });
    } finally {
      if (enabled === undefined) delete process.env.DUSK_WEIGHT_LAB_ENABLED;
      else process.env.DUSK_WEIGHT_LAB_ENABLED = enabled;
    }

    const th8 = village(MAIN, { timestamp: 1798300100, buildings: [{ data: 1000001, lvl: 8 }] });
    const oneStorage = await save(cookie, submission(MAIN, { export: th8, measuredWeight: 10000, measurementMode: "storage" }));
    expect(oneStorage.body.entry.measuredWeight).toBe(40000);
    expect((await history(cookie, MAIN)).body.entries.map((entry: any) => entry.measuredWeight)).toEqual([14000, 40000]);
    const raw = await prisma.weightLabAnalysis.findUniqueOrThrow({ where: { id: oneStorage.body.entry.id } });
    expect(raw).toMatchObject({ measuredWeight: 10000, measurementMode: "storage", townHall: 8 });
  });

  it("keeps legacy low totals raw for users and excludes their ambiguous refit pair", async () => {
    const cookie = await signIn(ALICE);
    const th9 = village(MAIN, { buildings: [{ data: 1000001, lvl: 9 }] });
    const legacy = await prisma.weightLabAnalysis.create({ data: {
      discordUserId: ALICE, playerTag: MAIN, contentHash: "legacy-low-total", measuredWeight: 14000,
      measurementMode: null, townHall: 9, exportCapturedAt: new Date(th9.timestamp * 1000),
      village: th9, calculatorVersion: "legacy", goalWeight: null,
    } });
    expect((await history(cookie, MAIN)).body.entries[0].measuredWeight).toBe(70000);
    expect((await history(cookie, MAIN)).body.check).toMatchObject({ status: "unverified", reason: "storage_reading" });
    expect(await loadRefitPairs()).toEqual([]);
    expect(await prisma.weightLabAnalysis.findUniqueOrThrow({ where: { id: legacy.id } })).toMatchObject({ measuredWeight: 14000, measurementMode: null });
  });

  it("refuses an export from a different account and stores nothing", async () => {
    const cookie = await signIn(ALICE);
    expect(await save(cookie, submission(MAIN, { export: village(ALT) }))).toMatchObject({ status: 409, body: { outcome: "wrong_account" } });
    expect(await save(cookie, submission(MAIN, { export: village(MAIN, { tag: undefined }) }))).toMatchObject({ status: 400, body: { outcome: "invalid_export" } });
    expect(await prisma.weightLabAnalysis.count()).toBe(0);
  });

  it("does not let a member read or write another member's account", async () => {
    const alice = await signIn(ALICE);
    const saved = await save(alice, submission(MAIN));
    const bob = await signIn(BOB);
    expect((await history(bob, MAIN)).status).toBe(404);
    expect((await get(`/lab/api/analyses/${saved.body.entry.id}`, bob)).status).toBe(404);
    expect(await save(bob, submission(MAIN, { measuredWeight: 1 }))).toMatchObject({ status: 404, body: { outcome: "not_linked" } });
    expect(await prisma.weightLabAnalysis.count()).toBe(1);
  });

  it("hides history after a relink and never shows it to the new owner", async () => {
    const alice = await signIn(ALICE);
    const saved = await save(alice, submission(MAIN));
    await deletePlayerLink({ playerTag: MAIN, requestingDiscordUserId: ALICE, allowAdminDelete: false });
    expect((await history(alice, MAIN)).status).toBe(404);
    await link(MAIN, BOB);
    const bob = await signIn(BOB);
    expect((await history(bob, MAIN)).body.entries).toEqual([]);
    expect((await get(`/lab/api/analyses/${saved.body.entry.id}`, bob)).status).toBe(404);
    expect((await get(`/lab/api/analyses/${saved.body.entry.id}`, alice)).status).toBe(404);
    expect((await save(alice, submission(MAIN, { measuredWeight: 151000 }))).status).toBe(404);
  });

  it("waits for an in-flight relink instead of saving for the previous owner", async () => {
    const cookie = await signIn(ALICE);
    let release!: () => void;
    let started!: () => void;
    const locked = new Promise<void>((resolve) => (started = resolve));
    const gate = new Promise<void>((resolve) => (release = resolve));
    const relink = prisma.$transaction(async (tx) => {
      await tx.playerLink.update({ where: { playerTag: MAIN }, data: { discordUserId: BOB } });
      started();
      await gate;
    });
    await locked;
    const pending = save(cookie, submission(MAIN));
    await new Promise((resolve) => setTimeout(resolve, 150));
    release();
    await relink;
    expect((await pending).status).toBe(404);
    expect(await prisma.weightLabAnalysis.count()).toBe(0);
  });

  it("keeps an ordinary link usable when its token verification is revoked", async () => {
    const cookie = await signIn(ALICE);
    await revokePlayerLinkVerification({ playerTag: MAIN });
    expect((await save(cookie, submission(MAIN))).status).toBe(201);
  });

  it("stores one entry per export, correcting it instead of adding a second point", async () => {
    const cookie = await signIn(ALICE);
    const results = await Promise.all([save(cookie, submission(MAIN)), save(cookie, submission(MAIN))]);
    expect(results.map((r) => r.body.outcome).sort()).toEqual(["duplicate", "saved"]);
    const again = await save(cookie, submission(MAIN, { goalWeight: 170000 }));
    expect(again.body).toMatchObject({ outcome: "duplicate", entry: { goalWeight: 170000 } });
    const corrected = await save(cookie, submission(MAIN, { measuredWeight: 151000 }));
    expect(corrected.body).toMatchObject({ outcome: "duplicate", entry: { id: again.body.entry.id, measuredWeight: 151000 } });
    const newer = await save(cookie, submission(MAIN, { export: village(MAIN, { timestamp: 1798390000 }) }));
    expect(newer.body.outcome).toBe("saved");
    expect(await prisma.weightLabAnalysis.count()).toBe(2);
    expect((await get("/lab/api/me", cookie)).body.accounts[0].lastSavedAt).toEqual(expect.any(String));
  });

  it("rejects forged, expired, signed-out and cross-site requests", async () => {
    const cookie = await signIn(ALICE);
    expect((await get("/lab/api/me", `${cookie}x`)).status).toBe(401);
    expect((await get("/lab/api/me", cookie.replace("dusk_lab_session", "dusk_session"))).status).toBe(401);
    expect((await save(cookie, submission(MAIN), { Origin: "https://duskhq.xyz" })).status).toBe(403);
    expect((await save(cookie, submission(MAIN), { "Content-Type": "text/plain" })).status).toBe(415);
    const out = await fetch(`${base}/auth/logout`, { method: "POST", headers: { Cookie: cookie, Origin: ORIGIN } });
    expect(out.headers.getSetCookie()[0]).toMatch(/^__Host-dusk_lab_session=;.*Max-Age=0/);
    clock += 8 * 24 * 60 * 60 * 1000;
    expect((await get("/lab/api/me", cookie)).status).toBe(401);
    expect((await save(cookie, submission(MAIN))).status).toBe(401);
    expect(await prisma.weightLabAnalysis.count()).toBe(0);
  });

  it.each([
    ["a zero weight", { measuredWeight: 0 }],
    ["a text weight", { measuredWeight: "150000" }],
    ["an oversized goal", { goalWeight: 10_000_001 }],
    ["a missing calculator version", { calculatorVersion: "" }],
    ["no buildings", { export: village(MAIN, { buildings: [] }) }],
    ["a non-integer level", { export: village(MAIN, { buildings: [{ data: 1000001, lvl: "16" }] }) }],
    ["a future timestamp", { export: village(MAIN, { timestamp: 4000000000 }) }],
  ])("rejects %s", async (_name, override) => {
    const cookie = await signIn(ALICE);
    expect((await save(cookie, submission(MAIN, override))).status).toBe(400);
    expect(await prisma.weightLabAnalysis.count()).toBe(0);
  });

  const checked = (timestamp = Date.parse("2026-12-26T00:00:00Z") / 1000) =>
    village(MAIN, { timestamp, buildings: [{ data: 1000001, lvl: 15 }, { data: 1000009, lvl: 20, cnt: 8 }], traps: [] });
  const fitting = Math.round(WEIGHT_CHECK_MODEL.starts[15]! + WEIGHT_CHECK_MODEL.slope * villageUpgradePoints(checked())!);
  const saveChecked = (cookie: string, extra: Record<string, unknown> = {}) =>
    save(cookie, submission(MAIN, { export: checked(), measuredWeight: fitting, ...extra }));

  it("verifies a weight that agrees with the village, and only that member's /accounts view learns it", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: clock });
    try {
      const alice = await signIn(ALICE);
      expect((await saveChecked(alice)).body.check).toMatchObject({ status: "verified", measuredWeight: fitting, expiresAt: "2027-01-25T00:00:00.000Z" });
      expect((await history(alice, MAIN)).body.check).toMatchObject({ status: "verified" });
      expect(await listVerifiedWeights(ALICE, [MAIN, ALT])).toEqual(new Map([[MAIN, fitting]]));
      expect(await listVerifiedWeights(BOB, [MAIN])).toEqual(new Map());

      expect((await saveChecked(alice, { measuredWeight: fitting + 5000 })).body.check).toMatchObject({ status: "unverified", reason: "too_far" });
      expect(await listVerifiedWeights(ALICE, [MAIN])).toEqual(new Map());
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps an unsupported Town Hall saved but unverified", async () => {
    const saved = await save(await signIn(ALICE), submission(MAIN));
    expect(saved.body).toMatchObject({ outcome: "saved", check: { status: "unverified", reason: "unsupported_town_hall" } });
  });

  it("stops counting after 30 days or a Town Hall change", async () => {
    const alice = await signIn(ALICE);
    await saveChecked(alice);
    await prisma.playerCurrent.create({ data: { playerTag: MAIN, townHall: 16 } });
    expect((await history(alice, MAIN)).body.check).toMatchObject({ status: "unverified", reason: "town_hall_changed" });
    await prisma.playerCurrent.deleteMany();
    clock = Date.parse("2027-01-26T00:00:00Z");
    expect((await history(await signIn(ALICE), MAIN)).body.check).toMatchObject({ status: "unverified", reason: "export_too_old" });
  });

  it("stops counting once the tag has been unlinked or has changed hands, even if it comes back", async () => {
    const alice = await signIn(ALICE);
    await saveChecked(alice);
    // The disposable schema has no ownership triggers, so write the event they would have recorded.
    await prisma.playerLinkOwnershipEvent.create({ data: { playerTag: MAIN, kind: "REMOVED", ownerProven: false, recordedAt: new Date(Date.now() + 60_000) } });
    expect((await history(alice, MAIN)).body.check).toMatchObject({ status: "unverified", reason: "relinked" });
  });

  it("gives a refit anonymous pairs from held tags only, without excluded members or deleted history", async () => {
    await deletePlayerLink({ playerTag: ALT, requestingDiscordUserId: ALICE });
    await link(ALT, BOB);
    await save(await signIn(ALICE), submission(MAIN));
    await save(await signIn(BOB), submission(ALT));

    const both = await loadRefitPairs();
    expect(both).toHaveLength(2);
    expect(Object.keys(both[0]!).sort()).toEqual(["account", "points", "townHall", "weight"]);
    expect(await loadRefitPairs([BOB])).toHaveLength(1);
    await deletePlayerLink({ playerTag: MAIN, requestingDiscordUserId: ALICE });
    expect(await loadRefitPairs()).toHaveLength(1);
    await prisma.weightLabAnalysis.deleteMany({ where: { discordUserId: BOB } });
    expect(await loadRefitPairs()).toEqual([]);
  });
});
