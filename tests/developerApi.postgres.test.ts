/**
 * The whole developer access story through real entry points: simulated Discord interactions on `/developer`,
 * the real HTTP server and a disposable PostgreSQL database. A local issuer signs the Google tokens.
 */
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { PrismaClient } from "@prisma/client";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type JWTVerifyGetKey, type KeyLike } from "jose";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { handleDeveloperReviewButton, runDeveloperHub } from "../src/commands/Developer";
import registerInteractionCreate from "../src/listeners/interactionCreate";
import { getPrismaClient } from "../src/prisma";
import { ApiAccessGate } from "../src/services/apiAccess/ApiAccessGate";
import { ApiApplicationService } from "../src/services/apiAccess/ApiApplicationService";
import { closeDuskApiServer, createDuskApiServer } from "../src/services/api/DuskApiServer";
import { PlatformGuildAccess, platformGuildAccess } from "../src/services/PlatformGuildAccess";
import { assertDisposableDatabaseUrl, resetDisposableDatabase } from "./helpers/disposableDatabase";
import { ARCHIVE_GUILD, ARCHIVE_NOW, SECOND_ARCHIVE_GUILD, archiveLookup, archiveParticipation, archiveWar } from "./fwaWarArchive.fixture";

const databaseUrl = process.env.DEVELOPER_API_PG_TEST_URL;
if (databaseUrl) {
  assertDisposableDatabaseUrl(databaseUrl, "developer_api_test");
  process.env.DATABASE_URL = databaseUrl;
}
const db = new PrismaClient(databaseUrl ? { datasources: { db: { url: databaseUrl } } } : undefined);

const OWNER = "900000000000000001";
const DEVELOPER = "900000000000000002";
const SERVER_ADMIN = "900000000000000003";
const MEMBER = "900000000000000004";
const CLIENT_ID = "123456789012-abcdefgh12345678.apps.googleusercontent.com";
const SUBJECT = "110000000000000000001";
const LEGACY_KEY = "L".repeat(43);
const GENERAL_KEY = "G".repeat(43);
const SECRET_MARKER = "PLANTEDSECRET";
const LIST = "/api/v1/fwa/wars";
const ROSTER = "/api/v1/fwa/wars/100/roster";

const servers: Server[] = [];
const service = () => new ApiApplicationService();
let clock = 0;
const now = () => new Date(Date.now() + clock);
let signingKey: KeyLike;
let otherKey: KeyLike;
let googleKeys: JWTVerifyGetKey;
const sent: Array<{ userId: string; payload: any }> = [];
const logged: string[] = [];

const client: any = {
  users: { fetch: async (userId: string) => ({ send: async (payload: any) => { sent.push({ userId, payload }); } }) },
  guilds: { cache: new Map([[ARCHIVE_GUILD, { name: "Test Server" }]]) },
};

/** Drive one private `/developer` panel the way Discord would. */
async function openPanel(userId: string, options: { guildId?: string; admin?: boolean; reviewOf?: string } = {}) {
  let view: any;
  const private_: string[] = [];
  let collect: (component: any) => Promise<void> = async () => {};
  const guild = options.guildId ? {
    id: options.guildId, ownerId: "1",
    members: { fetch: async () => ({ permissions: { has: () => Boolean(options.admin) } }) },
  } : null;
  const interaction: any = {
    id: `i${Math.random().toString(36).slice(2)}`, user: { id: userId }, guild, guildId: options.guildId ?? null,
    customId: `developer-review:${options.reviewOf ?? ""}`,
    reply: async (payload: any) => { view = payload; },
    deferReply: async () => {},
    editReply: async (payload: any) => { view = JSON.parse(JSON.stringify(payload)); },
    fetchReply: async () => ({
      createMessageComponentCollector: () => ({
        stop: () => {},
        on: (event: string, handler: any) => { if (event === "collect") collect = handler; },
      }),
    }),
  };
  if (options.reviewOf) await handleDeveloperReviewButton(client, interaction);
  else await runDeveloperHub(client, interaction);

  const all = (node: any, found: any[] = []): any[] => {
    if (Array.isArray(node)) node.forEach((child) => all(child, found));
    else if (node && typeof node === "object") {
      found.push(node);
      Object.values(node).forEach((child) => all(child, found));
    }
    return found;
  };
  const customId = (action: string): string | undefined =>
    all(view).find((node) => typeof node.custom_id === "string" && node.custom_id.endsWith(`:${action}`))?.custom_id;

  /** Press a control, optionally choosing values or filling the form it opens. */
  async function press(action: string, input: { values?: string[]; form?: Record<string, string>; as?: string; id?: string } = {}) {
    const id = input.id ?? customId(action);
    if (!id) throw new Error(`No control "${action}" in: ${api.text()}`);
    let formId = "";
    const told = async (payload: any) => { private_.push(payload.content); };
    await collect({
      customId: id, user: { id: input.as ?? userId }, guild, values: input.values,
      reply: told, followUp: told, deferUpdate: async () => {},
      showModal: async (modal: any) => { formId = modal.toJSON().custom_id; },
      awaitModalSubmit: async () => input.form ? {
        customId: formId, user: { id: userId }, deferUpdate: async () => {}, followUp: told,
        fields: { getTextInputValue: (field: string) => input.form![field] },
      } : Promise.reject(new Error("closed")),
    });
  }
  const api = {
    press,
    customId,
    text: () => all(view).map((node) => node.content).filter((value) => typeof value === "string").join("\n"),
    options: (action: string): string[] =>
      (all(view).find((node) => node.custom_id?.endsWith(`:${action}`))?.options ?? []).map((option: any) => option.value),
    private: private_,
  };
  return api;
}

async function serve(gate: ApiAccessGate | undefined) {
  const server = createDuskApiServer({
    keys: [GENERAL_KEY], commands: [], now: () => ARCHIVE_NOW, recordRequest: () => {}, applications: gate,
    fwaWarArchive: { key: LEGACY_KEY, guildIds: [ARCHIVE_GUILD] },
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return async (path: string, token: string) => {
    const response = await fetch(base + path, { headers: { Authorization: `Bearer ${token}` } });
    return { status: response.status, body: await response.json() as any, headers: response.headers };
  };
}

const newGate = () => new ApiAccessGate({
  db, now, googleKeys, platformOwnerId: () => OWNER,
  notify: async (userId, content) => { sent.push({ userId, payload: { content } }); },
});

function googleToken(claims: { aud?: string; sub?: string; iss?: string; exp?: number; key?: KeyLike } = {}) {
  const issuedAt = Math.floor(now().getTime() / 1000);
  return new SignJWT({ email: `${SECRET_MARKER}@example.com` })
    .setProtectedHeader({ alg: "RS256", kid: "test" })
    .setIssuer(claims.iss ?? "https://accounts.google.com")
    .setAudience(claims.aud ?? CLIENT_ID)
    .setSubject(claims.sub ?? SUBJECT)
    .setIssuedAt(issuedAt)
    .setExpirationTime(claims.exp ?? issuedAt + 3600)
    .sign(claims.key ?? signingKey);
}

/** Register through the hub and approve through the owner's Review button. */
async function approvedApplication(type: "BACKEND" | "APPS_SCRIPT", name = "Audit sheet") {
  const developer = await openPanel(DEVELOPER);
  await developer.press("register", { form: { name, contact: `dev ${SECRET_MARKER}`, purpose: "Audit past FWA wars" } });
  await developer.press("type", { values: [type] });
  await developer.press("draft-scopes", { values: ["fwa-archive:read:guild", "commands:read"] });
  await developer.press("servers", { form: { ids: ARCHIVE_GUILD } });
  await developer.press("submit");
  if (type === "APPS_SCRIPT") await developer.press("identity", { form: { client: CLIENT_ID, subject: SUBJECT } });
  const application = await db.apiApplication.findFirstOrThrow({ where: { name } });
  const reviewer = await openPanel(OWNER, { reviewOf: application.id });
  await reviewer.press("scopes", { values: ["fwa-archive:read:guild"] });
  await reviewer.press("ask-approve");
  await reviewer.press("confirm");
  return { application, developer, reviewer };
}

async function allowServer(applicationId: string, guildId = ARCHIVE_GUILD) {
  const admin = await openPanel(SERVER_ADMIN, { guildId, admin: true });
  await admin.press("view", { values: ["server"] });
  await admin.press("app", { values: [applicationId] });
  await admin.press("ask-server-allow");
  await admin.press("confirm");
  return admin;
}

async function createKey(developer: Awaited<ReturnType<typeof openPanel>>, applicationId: string, action = "ask-key") {
  await developer.press("app", { values: [applicationId] });
  await developer.press(action);
  await developer.press("confirm");
  return /dusk_sk_[0-9a-f]{16}_[A-Za-z0-9_-]{43}/.exec(developer.private.at(-1) ?? "")![0];
}

describe.skipIf(!databaseUrl)("developer API access on disposable PostgreSQL", () => {
  beforeAll(async () => {
    const pair = await generateKeyPair("RS256");
    signingKey = pair.privateKey;
    otherKey = (await generateKeyPair("RS256")).privateKey;
    googleKeys = createLocalJWKSet({ keys: [{ ...(await exportJWK(pair.publicKey)), kid: "test", alg: "RS256" }] });
  });

  beforeEach(async () => {
    // Panels act only where the server still has `/developer`; the archive server stands in as the primary one.
    vi.stubEnv("GUILD_ID", ARCHIVE_GUILD);
    await resetDisposableDatabase(db, databaseUrl!, [
      "ApiApplication", "ApiAccessRequest", "ApiScopeGrant", "ApiGuildGrant", "ApiCredential", "ApiAuditEvent", "ApiUsageRollup",
      "ClanWarHistory", "WarPlanComplianceEvaluation", "ClanWarParticipation", "WarLookup",
    ], "developer_api_test");
    const war = archiveWar(100);
    await db.clanWarHistory.create({ data: { ...war, matchType: "FWA" } });
    await db.warPlanComplianceEvaluation.create({ data: { guildId: ARCHIVE_GUILD, warId: 100 } });
    await db.clanWarParticipation.createMany({ data: archiveParticipation(ARCHIVE_GUILD).map((row) => ({
      ...row, warId: "100", clanTag: war.clanTag, opponentTag: war.opponentTag, warStartTime: war.warStartTime,
      warEndTime: war.warEndTime, attacksUsed: 0, attacksMissed: 2, starsEarned: 0, trueStars: 0, missedBoth: true, matchType: "FWA" as const,
    })) });
    const lookup = archiveLookup(war);
    await db.warLookup.create({ data: {
      warId: "100", clanTag: lookup.clanTag, opponentTag: lookup.opponentTag, startTime: lookup.startTime,
      endTime: lookup.endTime, payload: lookup.payload as object,
    } });
    clock = 0;
    sent.length = 0;
    logged.length = 0;
    vi.stubEnv("DUSK_PLATFORM_OWNER_ID", OWNER);
    vi.stubEnv("DUSK_API_APPLICATIONS_ENABLED", "true");
    for (const method of ["log", "info", "warn", "error", "debug"] as const) {
      vi.spyOn(console, method).mockImplementation((...args) => { logged.push(args.map(String).join(" ")); });
    }
  });

  afterEach(async () => {
    await Promise.all(servers.splice(0).map(closeDuskApiServer));
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  afterAll(async () => {
    await db.$disconnect();
    await getPrismaClient().$disconnect();
  });

  it("registers, approves a subset, allows a server, serves the archive, records usage and revokes", async () => {
    const { application, developer } = await approvedApplication("BACKEND");
    expect(sent[0]).toMatchObject({ userId: OWNER });
    expect(sent[0].payload.components[0].toJSON().components[0].custom_id).toBe(`developer-review:${application.id}`);
    expect(await db.apiScopeGrant.findMany()).toMatchObject([{ scope: "fwa-archive:read:guild" }]);

    const key = await createKey(developer, application.id);
    const gate = newGate();
    const request = await serve(gate);
    // Approved, but no server has consented yet.
    expect((await request(LIST, key)).status).toBe(403);
    await allowServer(application.id);

    const list = await request(LIST, key);
    expect(list.status).toBe(200);
    expect(list.body.wars).toHaveLength(1);
    const roster = await request(ROSTER, key);
    expect(roster.body.roster.players).toHaveLength(2);
    expect((await request("/api/v1/commands", key)).status).toBe(401);

    await gate.tick();
    const rows = await db.apiUsageRollup.findMany({ where: { guildId: "" } });
    expect(rows.map((row) => [row.operation, row.status, row.count]).sort()).toEqual([
      ["fwa_war_roster", 200, 1], ["fwa_wars", 200, 1], ["fwa_wars", 403, 1],
    ]);
    expect(await db.apiUsageRollup.count({ where: { guildId: ARCHIVE_GUILD } })).toBe(2);

    const reviewer = await openPanel(OWNER, { reviewOf: application.id });
    expect(reviewer.text()).toContain("**Usage, 7 days:** 3 requests, 1 refused or failed");
    await reviewer.press("ask-revoke");
    await reviewer.press("confirm");
    expect((await request(LIST, key)).status).toBe(401);
    expect((await request(ROSTER, key)).status).toBe(401);

    await gate.tick();
    const stored = JSON.stringify([
      await db.apiCredential.findMany(), await db.apiAuditEvent.findMany(),
      (await db.apiUsageRollup.findMany()).map((row) => ({ ...row, totalDurationMs: Number(row.totalDurationMs) })),
    ]);
    const secret = key.slice(-43);
    for (const value of [stored, logged.join("\n")]) {
      expect(value).not.toContain(secret);
      expect(value).not.toContain(SECRET_MARKER);
    }
    // The dedicated legacy bearer behaves as before.
    expect((await request(LIST, LEGACY_KEY)).status).toBe(200);
  });

  it("accepts only the registered Google identity, verified in full", async () => {
    const { application } = await approvedApplication("APPS_SCRIPT");
    await allowServer(application.id);
    const request = await serve(newGate());
    const good = await googleToken();
    expect((await request(LIST, good)).status).toBe(200);
    expect((await request(ROSTER, good)).status).toBe(200);

    const past = Math.floor(Date.now() / 1000) - 7200;
    for (const [label, token] of [
      ["issuer", await googleToken({ iss: "https://evil.example" })],
      ["audience", await googleToken({ aud: "999999999999-zzzzzzzz99999999.apps.googleusercontent.com" })],
      ["account", await googleToken({ sub: "110000000000000000002" })],
      ["signature", await googleToken({ key: otherKey })],
      ["expiry", await googleToken({ exp: past })],
      ["altered", `${good.slice(0, -4)}AAAA`],
    ]) {
      expect((await request(LIST, token)).status, label).toBe(401);
    }

    // A second application cannot claim the same identity.
    const other = await openPanel(MEMBER);
    await other.press("register", { form: { name: "Copy", contact: "c", purpose: "p" } });
    await other.press("type", { values: ["APPS_SCRIPT"] });
    await other.press("draft-scopes", { values: ["commands:read"] });
    await other.press("submit");
    await other.press("identity", { form: { client: CLIENT_ID, subject: SUBJECT } });
    expect(other.private.at(-1)).toContain("already registered");

    // Changing the identity of an approved application pauses it until the reviewer looks.
    const developer = await openPanel(DEVELOPER);
    await developer.press("app", { values: [application.id] });
    await developer.press("identity", { form: { client: CLIENT_ID, subject: "110000000000000000003" } });
    expect((await db.apiApplication.findUniqueOrThrow({ where: { id: application.id } })).status).toBe("SUSPENDED");
    expect((await request(LIST, await googleToken({ sub: "110000000000000000003" }))).status).toBe(401);
    expect((await request(LIST, good)).status).toBe(401);
    expect(logged.join("\n")).not.toContain(good);
    expect(logged.join("\n")).not.toContain(SECRET_MARKER);
  });

  it("refuses unapproved scopes, unauthorized servers and a suspended application", async () => {
    const { application, developer, reviewer } = await approvedApplication("BACKEND");
    const key = await createKey(developer, application.id);
    const request = await serve(newGate());
    const admin = await allowServer(application.id);
    expect((await request(LIST, key)).status).toBe(200);

    // The platform block list still applies.
    const blocked = vi.spyOn(platformGuildAccess as PlatformGuildAccess, "allows").mockReturnValue(false);
    expect((await request(LIST, key)).status).toBe(403);
    blocked.mockRestore();

    // A server the application did not ask for cannot be added.
    await expect(service().setGuildAccess(SERVER_ADMIN, SECOND_ARCHIVE_GUILD, application.id, true)).rejects.toThrow("did not ask");

    await admin.press("app", { values: [application.id] });
    await admin.press("ask-server-stop");
    await admin.press("confirm");
    expect((await request(LIST, key)).status).toBe(403);
    await allowServer(application.id);

    await reviewer.press("app", { values: [application.id] });
    await reviewer.press("ask-suspend");
    await reviewer.press("confirm");
    expect((await request(LIST, key)).status).toBe(401);
    await reviewer.press("ask-resume");
    await reviewer.press("confirm");
    expect((await request(LIST, key)).status).toBe(200);

    await db.apiScopeGrant.updateMany({ data: { removedAt: new Date() } });
    expect((await request(LIST, key)).status).toBe(403);
  });

  it("lets only the right person decide, once, on the revision they read", async () => {
    const developer = await openPanel(DEVELOPER);
    await developer.press("register", { form: { name: "Planner", contact: "c", purpose: "p" } });
    await developer.press("type", { values: ["BACKEND"] });
    await developer.press("draft-scopes", { values: ["commands:read"] });
    await developer.press("submit");
    const application = await db.apiApplication.findFirstOrThrow();
    const open = await db.apiAccessRequest.findFirstOrThrow();
    const approve = { kind: "approve" as const, scopes: ["commands:read"] };

    expect(developer.options("view")).toEqual([]);
    await expect(service().decide(DEVELOPER, open.id, 1, approve)).rejects.toThrow("platform owner");
    await expect(service().decide(SERVER_ADMIN, open.id, 1, approve)).rejects.toThrow("platform owner");
    await expect(service().listForReview(DEVELOPER, "all")).rejects.toThrow("platform owner");
    const stranger = await openPanel(MEMBER, { reviewOf: application.id });
    expect(stranger.customId("ask-approve")).toBeUndefined();

    const reviewer = await openPanel(OWNER, { reviewOf: application.id });
    const oldControl = reviewer.customId("ask-approve")!;
    // Someone else pressing a copied control is refused.
    await reviewer.press("ask-approve", { as: MEMBER });
    expect(reviewer.private.at(-1)).toContain("belongs to someone else");

    // The developer's request changes while the reviewer is reading it.
    await reviewer.press("question", { form: { text: "Which servers?" } });
    await developer.press("app", { values: [application.id] });
    await developer.press("answer", { form: { text: "None" } });
    await expect(service().decide(OWNER, open.id, 1, approve)).rejects.toThrow("changed while you were reading");
    await reviewer.press("ask-approve", { id: oldControl });
    expect(reviewer.private.at(-1)).toContain("out of date");

    await expect(service().decide(OWNER, open.id, 2, { kind: "approve", scopes: ["clans:read"] })).rejects.toThrow("requested scopes");
    const results = await Promise.allSettled([service().decide(OWNER, open.id, 2, approve), service().decide(OWNER, open.id, 2, approve)]);
    expect(results.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(await db.apiAuditEvent.count({ where: { action: "request.approve" } })).toBe(1);
  });

  it("keeps the owner's private-message controls alive through the real listener", async () => {
    const { application } = await approvedApplication("BACKEND");
    const reviewer = await openPanel(OWNER, { reviewOf: application.id });
    let handle: (interaction: any) => Promise<void> = async () => {};
    registerInteractionCreate({ on: (event: string, handler: any) => { if (event === "interactionCreate") handle = handler; } } as any, {} as any);
    const reply = vi.fn();
    const no = () => false;
    await handle({
      customId: reviewer.customId("ask-suspend"), guildId: null, user: { id: OWNER }, reply,
      isAutocomplete: no, isChatInputCommand: no, isButton: no, isStringSelectMenu: no, isModalSubmit: no, isUserSelectMenu: no,
    });
    expect(reply).not.toHaveBeenCalled();
  });

  it("refuses consent without the server view, a swapped identity on resume, and an unapproved identity claim", async () => {
    // Anyone can type another script's pair into a pending request; it claims nothing until approved.
    const squatter = await openPanel(MEMBER);
    await squatter.press("register", { form: { name: "[Review now](https://evil.example)", contact: "c", purpose: "p" } });
    await squatter.press("type", { values: ["APPS_SCRIPT"] });
    await squatter.press("draft-scopes", { values: ["commands:read"] });
    await squatter.press("submit");
    await squatter.press("identity", { form: { client: CLIENT_ID, subject: SUBJECT } });
    const { application, developer, reviewer } = await approvedApplication("APPS_SCRIPT");
    expect((await db.apiApplication.findUniqueOrThrow({ where: { id: application.id } })).status).toBe("APPROVED");

    // A developer who is not an Administrator sends the consent controls from their own view.
    await developer.press("app", { values: [application.id] });
    const forged = developer.customId("app")!.replace(/:app$/, ":ask-server-allow");
    await developer.press("ask-server-allow", { id: forged });
    await developer.press("confirm");
    expect(developer.private.at(-1)).toContain("Administrator");
    expect(await db.apiGuildGrant.count()).toBe(0);

    const admin = await allowServer(application.id);
    await service().setGoogleIdentity(DEVELOPER, application.id, CLIENT_ID, "110000000000000000004");
    await reviewer.press("app", { values: [application.id] });
    await reviewer.press("ask-resume");
    await service().setGoogleIdentity(DEVELOPER, application.id, CLIENT_ID, "110000000000000000005");
    await reviewer.press("confirm");
    expect(reviewer.private.at(-1)).toContain("identity changed");
    expect((await db.apiApplication.findUniqueOrThrow({ where: { id: application.id } })).status).toBe("SUSPENDED");

    // Consent can still be withdrawn while suspended.
    await admin.press("app", { values: [application.id] });
    await admin.press("ask-server-stop");
    await admin.press("confirm");
    expect(await db.apiGuildGrant.count({ where: { removedAt: null } })).toBe(0);
  });

  it("ignores a server panel once that server no longer has /developer", async () => {
    const { application } = await approvedApplication("BACKEND");
    const admin = await openPanel(SERVER_ADMIN, { guildId: ARCHIVE_GUILD, admin: true });
    await admin.press("view", { values: ["server"] });
    await admin.press("app", { values: [application.id] });
    await admin.press("ask-server-allow");
    vi.stubEnv("GUILD_ID", "999999999999999999");
    vi.stubEnv("DUSK_PUBLIC_GUILD_COMMANDS", "");
    await admin.press("confirm");
    expect(await db.apiGuildGrant.count()).toBe(0);
  });

  it("limits keys, expiry, rotation and request rate", async () => {
    const { application, developer } = await approvedApplication("BACKEND");
    await allowServer(application.id);
    const gate = newGate();
    const request = await serve(gate);
    const first = await createKey(developer, application.id);
    const second = await createKey(developer, application.id);
    expect((await request(LIST, first)).status).toBe(200);
    expect((await request(LIST, second)).status).toBe(200);
    await expect(service().createServiceKey(DEVELOPER, application.id)).rejects.toThrow("Two keys");
    await expect(service().createServiceKey(MEMBER, application.id)).rejects.toThrow("not found");

    clock = 25 * 3_600_000;
    expect((await request(LIST, first)).status).toBe(401);
    expect((await request(LIST, second)).status).toBe(200);
    expect((await request(LIST, `${second.slice(0, -2)}xx`)).status).toBe(401);
    clock = 181 * 86_400_000;
    expect((await request(LIST, second)).status).toBe(401);
    clock = 0;

    const third = await createKey(developer, application.id, "ask-key-now");
    expect((await request(LIST, second)).status).toBe(401);
    const credential = await db.apiCredential.findFirstOrThrow({ where: { publicId: third.split("_")[2] } });
    await developer.press("app", { values: [application.id] });
    await developer.press("revoke-credential", { values: [credential.id] });
    await developer.press("confirm");
    expect((await request(LIST, third)).status).toBe(401);

    const fourth = await createKey(developer, application.id);
    await db.apiApplication.update({ where: { id: application.id }, data: { perMinute: 2 } });
    clock = 120_000;
    expect((await request(LIST, fourth)).status).toBe(200);
    expect((await request(LIST, fourth)).status).toBe(200);
    const throttled = await request(LIST, fourth);
    expect(throttled.status).toBe(429);
    expect(Number(throttled.headers.get("retry-after"))).toBeGreaterThan(0);
    await db.apiApplication.update({ where: { id: application.id }, data: { perMinute: 60, perDay: 3 } });
    clock = 240_000;
    await gate.tick();
    // A restarted process reads today's count back from the stored totals.
    const restarted = await serve(newGate());
    expect((await restarted(LIST, fourth)).status).toBe(429);
  });

  it("stays closed until enabled and enforces developer limits", async () => {
    const gate = newGate();
    const off = await serve(undefined);
    const { application, developer } = await approvedApplication("BACKEND");
    const key = await createKey(developer, application.id);
    await allowServer(application.id);
    expect((await off(LIST, key)).status).toBe(401);
    expect((await (await serve(gate))(LIST, key)).status).toBe(200);
    vi.stubEnv("DUSK_API_APPLICATIONS_ENABLED", "");
    let replied = "";
    await runDeveloperHub(client, { user: { id: DEVELOPER }, reply: async (payload: any) => { replied = payload.content; } } as any);
    expect(replied).toContain("not open yet");

    const input = { name: "n", contact: "c", purpose: "p", type: "BACKEND", scopes: ["commands:read"], guildIds: [] };
    await service().register(DEVELOPER, input);
    await service().register(DEVELOPER, input);
    await expect(service().register(DEVELOPER, input)).rejects.toThrow("at most 3 applications");
    await expect(service().register(MEMBER, { ...input, scopes: ["members:read:self"] })).rejects.toThrow("available scope");
    await expect(service().register(MEMBER, { ...input, scopes: ["fwa-archive:read:guild"] })).rejects.toThrow("at least one server");
  });

  it("folds old usage into days, drops expired totals and old contact details, and alerts once", async () => {
    const { application } = await approvedApplication("BACKEND");
    const old = new Date(Date.now() - 40 * 86_400_000);
    old.setUTCHours(1, 0, 0, 0);
    const ancient = new Date(Date.now() - 420 * 86_400_000);
    const row = { applicationId: application.id, operation: "fwa_wars", scope: "s", guildId: "", status: 200, count: 2, totalDurationMs: 10n, maxDurationMs: 6 };
    await db.apiUsageRollup.createMany({ data: [
      { ...row, granularity: "HOUR", bucketStart: old },
      { ...row, granularity: "HOUR", bucketStart: new Date(old.getTime() + 3_600_000) },
      { ...row, granularity: "DAY", bucketStart: ancient },
    ] });
    await db.apiApplication.create({ data: {
      ownerDiscordId: MEMBER, name: "old", purpose: "p", contact: "private", type: "BACKEND", status: "REJECTED",
    } });
    await db.$executeRaw`UPDATE "ApiApplication" SET "updatedAt" = NOW() - INTERVAL '100 days' WHERE "name" = 'old'`;

    const gate = newGate();
    sent.length = 0;
    for (let index = 0; index < 20; index += 1) {
      gate.record({ applicationId: application.id, operation: "fwa_wars", scope: "s", status: 403, durationMs: 1, requestId: "r" });
    }
    await gate.tick();
    gate.record({ applicationId: application.id, operation: "fwa_wars", scope: "s", status: 403, durationMs: 1, requestId: "r" });
    await gate.tick();

    expect(sent.filter((message) => message.userId === OWNER && message.payload.content.includes("refused requests"))).toHaveLength(1);
    const folded = await db.apiUsageRollup.findMany({ where: { granularity: "DAY" } });
    expect(folded).toHaveLength(1);
    expect(folded[0]).toMatchObject({ count: 4, maxDurationMs: 6 });
    expect(await db.apiUsageRollup.count({ where: { bucketStart: { lt: old } , granularity: "HOUR" } })).toBe(0);
    expect((await db.apiApplication.findFirstOrThrow({ where: { name: "old" } })).contact).toBeNull();
  });
});
