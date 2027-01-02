import { mkdtempSync, rmSync, statSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  store: {
    readPolicy: vi.fn(),
    readPolicyRuntime: vi.fn(),
    listPolicyChanges: vi.fn(),
    savePolicyChange: vi.fn(),
    undoPolicyChange: vi.fn(),
    listClanHolds: vi.fn(),
  },
}));
vi.mock("../src/services/platformPolicy/PlatformPolicyStore", () => db.store);
const overview = vi.hoisted(() => ({ readPlatformOverview: vi.fn() }));
vi.mock("../src/services/platformPolicy/PlatformOverviewReader", () => overview);
const personal = vi.hoisted(() => ({ readPersonalUse: vi.fn() }));
vi.mock("../src/services/platformPolicy/PersonalUseReader", () => personal);

import { FEATURES } from "../src/services/platformPolicy/featureCatalog";
import type { DiscordFetch } from "../src/services/web/DiscordWebSession";
import {
  PAGE_FILES,
  createOwnerConsoleHandler,
  resolveOwnerConsoleConfig,
  type OwnerConsoleConfig,
} from "../src/services/web/OwnerConsoleServer";

const { copyOwnerConsoleFiles } = require("../scripts/compile-typescript.js");

const ORIGIN = "https://console.example";
const HOST = "console.example";
const OWNER = "111111111111111111";
const OTHER = "222222222222222222";
const HOUR = 60 * 60_000;
const config: OwnerConsoleConfig = {
  origin: ORIGIN,
  clientId: "client-id",
  clientSecret: "client-secret",
  sessionSecret: "s".repeat(32),
  host: "127.0.0.1",
  port: 0,
  ownerId: OWNER,
  databaseUrl: "postgresql://console@127.0.0.1:1/console",
};
const env = {
  DUSK_OWNER_CONSOLE_ENABLED: "true",
  DUSK_OWNER_CONSOLE_ORIGIN: ORIGIN,
  DUSK_OWNER_CONSOLE_SESSION_SECRET: "s".repeat(32),
  DUSK_OWNER_CONSOLE_DATABASE_URL: config.databaseUrl,
  DISCORD_OAUTH_CLIENT_ID: "client-id",
  DISCORD_OAUTH_CLIENT_SECRET: "client-secret",
  DUSK_PLATFORM_OWNER_ID: OWNER,
};

let server: http.Server;
let port: number;
let clock: number;
let account: string;
let discordOk: boolean;

const fakeDiscord: DiscordFetch = async (url) => ({
  ok: discordOk,
  json: async () =>
    url.endsWith("/oauth2/token") ? { access_token: "discord-token" } : { id: account, username: "someone", global_name: "Some One" },
});

async function start(overrides: Partial<OwnerConsoleConfig> = {}) {
  const handler = createOwnerConsoleHandler({ config: { ...config, ...overrides }, fetch: fakeDiscord, now: () => clock });
  server = http.createServer((request, response) => void handler(request, response));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
}
const stop = () => new Promise<void>((resolve) => server.close(() => resolve()));

type Answer = { status: number; headers: http.IncomingHttpHeaders; text: string; body: any };
type Send = { method?: string; headers?: Record<string, string>; body?: string };

/** A real request; `fetch` would not let a test choose the Host header. */
function send(path: string, { method = "GET", headers = {}, body }: Send = {}): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const request = http.request({ host: "127.0.0.1", port, path, method, headers: { host: HOST, ...headers }, agent: false }, (response) => {
      let text = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => (text += chunk));
      response.on("end", () => {
        const json = String(response.headers["content-type"]).startsWith("application/json");
        resolve({ status: response.statusCode!, headers: response.headers, text, body: json && text ? JSON.parse(text) : null });
      });
    });
    request.on("error", reject);
    request.end(body);
  });
}

const cookies = (answer: Answer) => (answer.headers["set-cookie"] ?? []).map((cookie) => cookie.split(";")[0]);
const sessionOf = (answer: Answer) => cookies(answer).find((cookie) => cookie.startsWith("__Host-dusk_console_session=") && !cookie.endsWith("="));

async function callback(): Promise<Answer> {
  const login = await send("/auth/discord/login");
  const state = new URL(String(login.headers.location)).searchParams.get("state")!;
  return send(`/auth/discord/callback?code=abc&state=${state}`, { headers: { cookie: cookies(login).join("; ") } });
}
async function signIn(): Promise<string> {
  return sessionOf(await callback())!;
}
const post = (path: string, cookie: string, payload: unknown, headers: Record<string, string> = {}) =>
  send(path, {
    method: "POST",
    headers: { cookie, origin: ORIGIN, "content-type": "application/json", ...headers },
    body: typeof payload === "string" ? payload : JSON.stringify(payload),
  });

beforeEach(async () => {
  vi.resetAllMocks();
  db.store.readPolicy.mockResolvedValue(null);
  db.store.readPolicyRuntime.mockResolvedValue(null);
  db.store.listClanHolds.mockResolvedValue({ blacklistKnown: true, truncated: false, clans: [] });
  db.store.listPolicyChanges.mockResolvedValue([]);
  clock = 1_000_000;
  account = OWNER;
  discordOk = true;
  await start();
});
afterEach(stop);

describe("owner console configuration", () => {
  it("is off unless enabled", () => {
    expect(resolveOwnerConsoleConfig({})).toBe("disabled");
    expect(resolveOwnerConsoleConfig({ ...env, DUSK_OWNER_CONSOLE_ENABLED: "false" })).toBe("disabled");
  });

  it("accepts a complete configuration", () => {
    expect(resolveOwnerConsoleConfig(env)).toEqual({ ...config, port: 8084 });
    expect(resolveOwnerConsoleConfig({ ...env, DUSK_OWNER_CONSOLE_PORT: "9000" })).toMatchObject({ port: 9000 });
  });

  it.each([
    ["plain http origin", { DUSK_OWNER_CONSOLE_ORIGIN: "http://console.example" }],
    ["origin with a path", { DUSK_OWNER_CONSOLE_ORIGIN: `${ORIGIN}/` }],
    ["short secret", { DUSK_OWNER_CONSOLE_SESSION_SECRET: "s".repeat(31) }],
    ["secret shared with the public sites", { DUSK_WEB_SESSION_SECRET: "s".repeat(32) }],
    ["no client id", { DISCORD_OAUTH_CLIENT_ID: "" }],
    ["no client secret", { DISCORD_OAUTH_CLIENT_SECRET: "" }],
    ["no owner", { DUSK_PLATFORM_OWNER_ID: "" }],
    ["owner that is not an id", { DUSK_PLATFORM_OWNER_ID: "me" }],
    ["no database of its own", { DUSK_OWNER_CONSOLE_DATABASE_URL: "", DATABASE_URL: "postgresql://bot@db/bot" }],
    ["not a PostgreSQL URL", { DUSK_OWNER_CONSOLE_DATABASE_URL: "mysql://console@db/x" }],
    ["bad port", { DUSK_OWNER_CONSOLE_PORT: "70000" }],
  ])("refuses %s", (_name, change) => {
    expect(resolveOwnerConsoleConfig({ ...env, ...change })).toBe("invalid_config");
  });

  it("refuses to run where the bot token is present", () => {
    expect(resolveOwnerConsoleConfig({ ...env, DISCORD_TOKEN: "" })).toBe("bot_token_present");
  });
});

describe("owner console sign-in", () => {
  it("gives the owner a host-only session of twelve hours", async () => {
    const done = await callback();
    expect(done.status).toBe(302);
    expect(done.headers.location).toBe(`${ORIGIN}/`);
    const set = done.headers["set-cookie"]!.find((cookie) => cookie.startsWith("__Host-dusk_console_session="))!;
    expect(set).toContain("Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=43200");
    expect(set).not.toContain("Domain");
    const me = await send("/api/session", { headers: { cookie: sessionOf(done)! } });
    expect(me.body).toEqual({
      user: { id: OWNER, name: "Some One", username: "someone" },
      expiresAt: new Date(clock + 12 * HOUR).toISOString(),
    });
  });

  it("answers another account exactly as a failed sign-in", async () => {
    account = OTHER;
    const stranger = await callback();
    discordOk = false;
    const failed = await callback();
    expect(sessionOf(stranger)).toBeUndefined();
    const visible = ({ status, headers: { date: _date, ...headers }, text }: Answer) => ({ status, headers, text });
    expect(visible(stranger)).toEqual(visible(failed));
    expect(stranger.headers.location).toBe(`${ORIGIN}/?error=sign_in`);
  });

  it("refuses the cookie of a previous owner", async () => {
    const cookie = await signIn();
    await stop();
    await start({ ownerId: OTHER });
    expect((await send("/api/session", { headers: { cookie } })).status).toBe(401);
  });

  it("expires after twelve hours and refuses a forged or edited cookie", async () => {
    const cookie = await signIn();
    const [body, signature] = cookie.slice(cookie.indexOf("=") + 1).split(".");
    const edited = Buffer.from(JSON.stringify({ id: OWNER, exp: clock + 100 * HOUR })).toString("base64url");
    for (const forged of [`${edited}.${signature}`, `${body}.${"A".repeat(signature.length)}`, body]) {
      expect((await send("/api/session", { headers: { cookie: `__Host-dusk_console_session=${forged}` } })).status).toBe(401);
    }
    clock += 12 * HOUR - 1;
    expect((await send("/api/session", { headers: { cookie } })).status).toBe(200);
    clock += 1;
    expect((await send("/api/session", { headers: { cookie } })).status).toBe(401);
  });

  it("ends the session on sign-out, even for a copy of the cookie", async () => {
    const cookie = await signIn();
    const out = await post("/auth/logout", cookie, {});
    expect(out.status).toBe(204);
    expect(out.headers["set-cookie"]![0]).toContain("Max-Age=0");
    expect((await send("/api/session", { headers: { cookie } })).status).toBe(401);
    clock += 1;
    expect((await send("/api/session", { headers: { cookie: await signIn() } })).status).toBe(200);
  });

  it("refuses a cross-site sign-out or undo, leaving the session as it was", async () => {
    const cookie = await signIn();
    for (const path of ["/auth/logout", "/api/policy/undo"]) {
      const answer = await post(path, cookie, {}, { origin: "https://evil.example" });
      expect([answer.status, answer.body, answer.headers["set-cookie"]]).toEqual([403, { outcome: "forbidden" }, undefined]);
    }
    expect((await send("/api/session", { headers: { cookie } })).status).toBe(200);
    expect(db.store.undoPolicyChange).not.toHaveBeenCalled();
  });

  it("tells nobody else what exists", async () => {
    const paths = ["/api/session", "/api/policy", "/api/history", "/api/nothing", "/nothing.js", "/api/policy/changes"];
    for (const method of ["GET", "POST", "PUT"]) {
      const answers = await Promise.all(paths.map((path) => send(path, { method, headers: { origin: ORIGIN } })));
      expect(new Set(answers.map(({ status, text }) => `${status} ${text}`))).toEqual(new Set(['401 {"outcome":"signed_out"}']));
    }
    for (const call of Object.values(db.store)) expect(call).not.toHaveBeenCalled();
    const owner = await send("/api/nothing", { headers: { cookie: await signIn() } });
    expect([owner.status, owner.body]).toEqual([404, { outcome: "not_found" }]);
  });
});

describe("owner console requests", () => {
  const change = { requestId: "r1", expectedVersion: 0, reason: "incident", change: { kind: "set-stage", feature: "todo", stage: "off" } };

  it("sends the security headers on every response and grants no cross-origin access", async () => {
    const cookie = await signIn();
    const answers = [
      await send("/api/session"),
      await send("/api/session", { headers: { cookie } }),
      await send("/auth/discord/login"),
      await send("/api/session", { headers: { host: "other.example" } }),
      await send("/api/policy", { method: "OPTIONS", headers: { origin: "https://evil.example" } }),
    ];
    for (const { headers } of answers) {
      expect(headers["content-security-policy"]).toBe("default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
      expect(headers["x-frame-options"]).toBe("DENY");
      expect(headers["strict-transport-security"]).toBe("max-age=31536000");
      expect(headers["cache-control"]).toBe("no-store");
      expect(headers["x-content-type-options"]).toBe("nosniff");
      expect(headers["referrer-policy"]).toBe("no-referrer");
      expect(headers["access-control-allow-origin"]).toBeUndefined();
    }
  });

  it("refuses another Host, even signed in", async () => {
    const cookie = await signIn();
    for (const host of ["other.example", `${HOST}:8443`, `127.0.0.1:${port}`]) {
      const answer = await send("/api/session", { headers: { cookie, host } });
      expect([answer.status, answer.body]).toEqual([421, { outcome: "wrong_host" }]);
    }
  });

  it("refuses a cross-site, non-JSON, oversized or unreadable save before the store", async () => {
    const cookie = await signIn();
    for (const origin of ["https://evil.example", "", "null"]) {
      expect((await post("/api/policy/changes", cookie, change, { origin })).status).toBe(403);
    }
    for (const type of ["text/plain", "application/jsonp", "application/x-www-form-urlencoded"]) {
      expect((await post("/api/policy/changes", cookie, change, { "content-type": type })).status).toBe(415);
    }
    expect((await post("/api/policy/changes", cookie, { ...change, reason: "x".repeat(20_000) })).status).toBe(413);
    expect((await post("/api/policy/changes", cookie, "{")).status).toBe(400);
    expect(db.store.savePolicyChange).not.toHaveBeenCalled();
  });

  it.each([
    ["a numeric server id", { ...change, change: { kind: "set-test-server", guildId: 200000000000000000, on: true } }],
    ["a listed tester id", { ...change, change: { kind: "set-tester", userId: [OTHER], on: true } }],
    ["a stage that is not text", { ...change, change: { kind: "set-stage", feature: ["todo"], stage: "off" } }],
    ["an unknown kind", { ...change, change: { kind: "drop" } }],
    ["a switch that is not a boolean", { ...change, change: { kind: "set-auto-hold", on: "no" } }],
    ["a clan decision without a clan", { ...change, change: { kind: "set-clan-decision", guildId: OTHER, value: "hold" } }],
    ["no change", { ...change, change: undefined }],
    ["no expected version", { ...change, expectedVersion: undefined }],
    ["a huge expected version", { ...change, expectedVersion: 2 ** 31 }],
    ["a numeric request id", { ...change, requestId: 7 }],
    ["no reason", { ...change, reason: undefined }],
  ])("rejects %s", async (_name, payload) => {
    const answer = await post("/api/policy/changes", await signIn(), payload);
    expect([answer.status, answer.body.outcome]).toEqual([400, "invalid"]);
    expect(db.store.savePolicyChange).not.toHaveBeenCalled();
  });

  it("takes who is acting from the session and configuration, never from the body", async () => {
    db.store.savePolicyChange.mockResolvedValue({ outcome: "saved", version: 1 });
    const answer = await post("/api/policy/changes", await signIn(), {
      ...change,
      actorId: OTHER,
      ownerId: OTHER,
      now: "2000-01-01",
      change: { ...change.change, actorId: OTHER },
    });
    expect([answer.status, answer.body]).toEqual([201, { outcome: "saved", version: 1 }]);
    expect(db.store.savePolicyChange.mock.calls[0][0]).toEqual({ ...change, actorId: OWNER, ownerId: OWNER });
  });

  it.each([
    [{ outcome: "unchanged", version: 3 }, 200],
    [{ outcome: "conflict", version: 3 }, 409],
    [{ outcome: "superseded", version: 3 }, 409],
    [{ outcome: "above_ceiling", ceiling: "primary" }, 422],
    [{ outcome: "invalid", problem: "unknown_feature" }, 400],
    [{ outcome: "invalid", problem: "request_reused" }, 409],
    [{ outcome: "invalid", problem: "stored_policy_unreadable" }, 503],
    [{ outcome: "not_owner" }, 403],
  ])("answers %o with %i", async (outcome, status) => {
    db.store.savePolicyChange.mockResolvedValue(outcome);
    const answer = await post("/api/policy/changes", await signIn(), change);
    expect([answer.status, answer.body]).toEqual([status, outcome]);
  });

  const row = {
    version: 2,
    requestId: "r1",
    actorId: OWNER,
    kind: "set-tester",
    target: OTHER,
    before: false,
    after: true,
    reason: "incident",
    undoesVersion: null,
    createdAt: new Date("2026-01-02T03:04:05.000Z"),
  };

  it("returns the original row for a repeated request", async () => {
    db.store.savePolicyChange.mockResolvedValue({ outcome: "duplicate", original: row });
    const answer = await post("/api/policy/changes", await signIn(), change);
    expect([answer.status, answer.body]).toEqual([
      200,
      { outcome: "duplicate", original: { ...row, createdAt: "2026-01-02T03:04:05.000Z" } },
    ]);
  });

  it("undoes a version", async () => {
    db.store.undoPolicyChange.mockResolvedValue({ outcome: "saved", version: 4 });
    const cookie = await signIn();
    const payload = { requestId: "u1", expectedVersion: 3, reason: "back", version: 2 };
    expect((await post("/api/policy/undo", cookie, payload)).status).toBe(201);
    expect(db.store.undoPolicyChange.mock.calls[0][0]).toEqual({ ...payload, actorId: OWNER, ownerId: OWNER });
    for (const version of [0, "2", 1.5, 2 ** 31]) {
      expect((await post("/api/policy/undo", cookie, { ...payload, version })).status).toBe(400);
    }
    expect(db.store.undoPolicyChange).toHaveBeenCalledTimes(1);
  });

  it("passes hold changes to the store as typed, and nothing else from the body", async () => {
    db.store.savePolicyChange.mockResolvedValue({ outcome: "saved", version: 1 });
    const cookie = await signIn();
    const changes = [
      { kind: "set-auto-hold", on: false },
      { kind: "set-clan-decision", guildId: OTHER, clanTag: "#2QG2C08UP", value: "allow" },
    ];
    for (const sent of changes) {
      await post("/api/policy/changes", cookie, { ...change, change: { ...sent, extra: 1 } });
      expect(db.store.savePolicyChange.mock.calls.at(-1)![0].change).toEqual(sent);
    }
  });

  it("reports holds beside the policy, and as unknown when they cannot be read", async () => {
    const cookie = await signIn();
    const holds = async () => (await send("/api/policy", { headers: { cookie } })).body.holds;
    const clans = [{ guildId: OTHER, clanTag: "#2QG2C08UP", name: null, type: "FWA", decision: "auto", blacklisted: true, held: false }];
    db.store.listClanHolds.mockResolvedValue({ blacklistKnown: true, truncated: false, clans });
    expect(await holds()).toEqual({ autoHold: null, blacklistKnown: true, truncated: false, clans });
    db.store.listClanHolds.mockRejectedValue(new Error("permission denied"));
    expect(await holds()).toEqual({ autoHold: null, blacklistKnown: false, truncated: false, clans: null });
  });

  it("limits how often the owner can save", async () => {
    db.store.savePolicyChange.mockResolvedValue({ outcome: "unchanged", version: 0 });
    const cookie = await signIn();
    for (let attempt = 0; attempt < 30; attempt += 1) expect((await post("/api/policy/changes", cookie, change)).status).toBe(200);
    expect((await post("/api/policy/changes", cookie, change)).status).toBe(429);
    clock += 10 * 60_000;
    expect((await post("/api/policy/changes", cookie, change)).status).toBe(200);
  });

  it("says nothing is saved, and that the runtime is unknown, rather than showing initial values as in force", async () => {
    const answer = await send("/api/policy", { headers: { cookie: await signIn() } });
    expect(answer.body).toMatchObject({ saved: false, version: 0, updatedAt: null, testServers: [], testers: [], runtime: { known: false } });
    expect(answer.body.features.find((feature: any) => feature.id === "todo")).toEqual({
      id: "todo",
      name: "To-do",
      commands: ["todo"],
      rule: "all",
      ceiling: "on",
      core: false,
      initialStage: "on",
      stage: null,
    });
  });

  it("shows the saved policy and what the runtime applied", async () => {
    const at = new Date("2026-01-02T03:04:05.000Z");
    db.store.readPolicy.mockResolvedValue({ version: 2, updatedAt: at, document: { stages: { todo: "off" }, testServers: [OTHER], testers: [] } });
    db.store.readPolicyRuntime.mockResolvedValue({ id: 1, appliedVersion: 1, appliedAt: null, heartbeatAt: at, refusal: null });
    const answer = await send("/api/policy", { headers: { cookie: await signIn() } });
    expect(answer.body).toMatchObject({
      saved: true,
      version: 2,
      updatedAt: at.toISOString(),
      testServers: [OTHER],
      runtime: { known: true, appliedVersion: 1, appliedAt: null, heartbeatAt: at.toISOString(), refusal: null },
    });
    expect(answer.body.features.find((feature: any) => feature.id === "todo").stage).toBe("off");
  });

  it("pages history newest first", async () => {
    db.store.listPolicyChanges.mockResolvedValue([row]);
    const cookie = await signIn();
    const page = await send("/api/history?limit=1&before=3", { headers: { cookie } });
    expect(page.body).toEqual({ changes: [{ ...row, createdAt: "2026-01-02T03:04:05.000Z" }], nextBefore: 2 });
    expect(db.store.listPolicyChanges).toHaveBeenCalledWith({ before: 3, limit: 1 });
    expect((await send("/api/history", { headers: { cookie } })).body.nextBefore).toBeNull();
    expect(db.store.listPolicyChanges).toHaveBeenLastCalledWith({ before: undefined, limit: 50 });
    for (const query of ["before=abc", "before=0", "limit=101", "before=9999999999"]) {
      expect((await send(`/api/history?${query}`, { headers: { cookie } })).status).toBe(400);
    }
  });

  it("never returns or logs internal error text", async () => {
    const secret = "password authentication failed for postgresql://console:hunter2@db";
    db.store.readPolicy.mockRejectedValue(new Error(secret));
    db.store.savePolicyChange.mockRejectedValue(new Error(secret));
    const logged = [vi.spyOn(console, "log"), vi.spyOn(console, "warn"), vi.spyOn(console, "error")];
    const cookie = await signIn();
    for (const answer of [await send("/api/policy", { headers: { cookie } }), await post("/api/policy/changes", cookie, change)]) {
      expect([answer.status, answer.body]).toEqual([503, { outcome: "service_error" }]);
    }
    expect(JSON.stringify(logged.map((spy) => spy.mock.calls))).not.toContain("hunter2");
  });
});

describe("owner console pages", () => {
  const pages: Array<[string, string]> = [
    ["/", "text/html; charset=utf-8"],
    ["/app.js", "text/javascript; charset=utf-8"],
    ["/words.js", "text/javascript; charset=utf-8"],
    ["/console.css", "text/css; charset=utf-8"],
    ["/favicon.svg", "image/svg+xml"],
    ["/mark.svg", "image/svg+xml"],
    ["/fonts/anybody.woff2", "font/woff2"],
    ["/fonts/instrument.woff2", "font/woff2"],
  ];
  const PAGE_CSP =
    "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self'; connect-src 'self'; " +
    "base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

  it.each(pages)("serves %s signed out, with the page policy and no API data", async (path, type) => {
    const answer = await send(path);
    expect(answer.status).toBe(200);
    expect(answer.headers["content-type"]).toBe(type);
    expect(answer.headers["content-security-policy"]).toBe(PAGE_CSP);
    expect(answer.headers["x-content-type-options"]).toBe("nosniff");
    expect(answer.headers["x-frame-options"]).toBe("DENY");
    expect(answer.headers["cache-control"]).toBe("no-store");
    expect(Number(answer.headers["content-length"])).toBeGreaterThan(0);
    for (const call of Object.values(db.store)) expect(call).not.toHaveBeenCalled();
  });

  it("answers HEAD like GET, without a body", async () => {
    for (const [path] of pages) {
      const [get, head] = [await send(path), await send(path, { method: "HEAD" })];
      expect([head.status, head.text]).toEqual([200, ""]);
      expect(head.headers["content-length"]).toBe(get.headers["content-length"]);
    }
  });

  it("lands on the page after a failed sign-in", async () => {
    const answer = await send("/?error=sign_in");
    expect([answer.status, answer.headers["content-type"]]).toEqual([200, "text/html; charset=utf-8"]);
  });

  it("serves only the listed files; no part of a path reaches the file system", async () => {
    const paths = [
      "/index.html", "/APP.JS", "/app.js/", "/fonts", "/fonts/", "/fonts/LICENSE-anybody-OFL.txt",
      "/../package.json", "/%2e%2e/package.json", "/fonts/..%2f..%2fpackage.json", "/..%2fOwnerConsole.ts",
      "/fonts/%00", "/__proto__", "/constructor",
    ];
    for (const path of paths) {
      const answer = await send(path);
      expect([path, answer.status, answer.text]).toEqual([path, 401, '{"outcome":"signed_out"}']);
    }
    // Dot segments are resolved by URL parsing before the lookup, so they can only name a listed file.
    expect((await send("/fonts/../app.js")).text).toBe((await send("/app.js")).text);
  });

  it("refuses the pages for another Host, and any other method", async () => {
    expect((await send("/", { headers: { host: "other.example" } })).status).toBe(421);
    expect((await send("/", { method: "POST", headers: { origin: "https://evil.example" } })).status).toBe(403);
    expect((await send("/app.js", { method: "PUT" })).status).toBe(401);
  });

  it("puts no feature name, inline script or inline style in what a stranger can read", async () => {
    const texts = await Promise.all(["/", "/app.js", "/words.js", "/console.css"].map(async (path) => (await send(path)).text));
    const all = texts.join("\n");
    for (const feature of Object.values(FEATURES)) expect(all).not.toContain(feature.name);
    expect(texts[0]).not.toMatch(/<script(?![^>]*\ssrc=)|\sstyle=|<style|\son[a-z]+=|https?:\/\/(?!www\.w3\.org)/i);
    expect(all).not.toMatch(/\u2014|competitive|innerHTML|insertAdjacentHTML|eval\(/i);
  });

  it("finds its files where the build puts them", () => {
    const dist = mkdtempSync(join(tmpdir(), "owner-console-dist-"));
    try {
      copyOwnerConsoleFiles(process.cwd(), dist);
      for (const { file } of Object.values(PAGE_FILES)) expect(statSync(join(dist, "owner-console", file)).size).toBeGreaterThan(0);
      // The same relative step leads there from the compiled handler and from the source one.
      expect(relative(join(dist, "services", "web"), join(dist, "owner-console"))).toBe(join("..", "..", "owner-console"));
    } finally {
      rmSync(dist, { recursive: true, force: true });
    }
  });
});

describe("owner console overview", () => {
  const value = { blacklistKnown: true, similarKnown: true, homeKnown: true, truncated: false, servers: [], clans: [] };
  beforeEach(() => overview.readPlatformOverview.mockResolvedValue(value));

  it("is for the signed-in owner only", async () => {
    expect((await send("/api/overview")).status).toBe(401);
    expect(overview.readPlatformOverview).not.toHaveBeenCalled();
    const cookie = await signIn();
    expect(await send("/api/overview", { headers: { cookie } })).toMatchObject({ status: 200, body: value });
    expect((await post("/api/overview", cookie, {})).status).toBe(404);
  });

  it("reads again only after a while or a saved change, with the saved policy", async () => {
    const cookie = await signIn();
    const get = () => send("/api/overview", { headers: { cookie } });
    await get();
    await get();
    expect(overview.readPlatformOverview.mock.calls).toEqual([[null]]);
    db.store.readPolicy.mockResolvedValue({ version: 1, document: { autoHold: false }, updatedAt: new Date() });
    await get();
    expect(overview.readPlatformOverview).toHaveBeenLastCalledWith({ autoHold: false });
    clock += 15_000;
    await get();
    expect(overview.readPlatformOverview).toHaveBeenCalledTimes(3);
  });

  it("answers service_error and reads afresh after a failed read", async () => {
    const cookie = await signIn();
    overview.readPlatformOverview.mockRejectedValueOnce(new Error("private"));
    const failed = await send("/api/overview", { headers: { cookie } });
    expect([failed.status, failed.body]).toEqual([503, { outcome: "service_error" }]);
    expect((await send("/api/overview", { headers: { cookie } })).status).toBe(200);
  });
});

describe("owner console personal command use", () => {
  const value = { since: "2027-01-01T00:00:00.000Z", use: { people: 0, commands: [] } };
  beforeEach(() => personal.readPersonalUse.mockResolvedValue(value));
  const get = (cookie: string) => send("/api/personal-use", { headers: { cookie } });

  it("is for the signed-in owner only, and read again only after a while", async () => {
    expect((await send("/api/personal-use")).status).toBe(401);
    expect(personal.readPersonalUse).not.toHaveBeenCalled();
    const cookie = await signIn();
    expect(await get(cookie)).toMatchObject({ status: 200, body: value });
    await get(cookie);
    expect(personal.readPersonalUse).toHaveBeenCalledTimes(1);
    clock += 15_000;
    await get(cookie);
    expect(personal.readPersonalUse).toHaveBeenCalledTimes(2);
    expect((await post("/api/personal-use", cookie, {})).status).toBe(404);
  });
});
