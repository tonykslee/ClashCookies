import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const store = vi.hoisted(() => new Map<string, any>());

vi.mock("../src/prisma", () => {
  const playerLink = {
    findUnique: async ({ where }: any) => store.get(where.playerTag) ?? null,
    findMany: async ({ where }: any) => [...store.values()].filter((row) => row.discordUserId === where.discordUserId),
    create: async ({ data }: any) => {
      const row = { createdAt: new Date(), updatedAt: new Date(), ...data };
      store.set(data.playerTag, row);
      return row;
    },
    updateMany: async () => ({ count: 0 }),
  };
  return { prisma: { playerLink }, hasInitializedPrismaClient: () => false };
});

import {
  createDuskWebAccountHandler,
  resolveDuskWebAccountConfig,
  startDuskWebAccountServer,
  type DiscordFetch,
  type DuskWebAccountConfig,
} from "../src/services/web/DuskWebAccountServer";
import { CoCService } from "../src/services/CoCService";
import { cocRequestQueueService } from "../src/services/CoCRequestQueueService";
import { PlayerLinkVerificationService } from "../src/services/PlayerLinkVerificationService";
import { startFakeClashServer } from "./helpers/fakeClashServer";

const ORIGIN = "https://duskhq.example";
const USER_ID = "111111111111111111";
const AVATAR = "0123456789abcdef0123456789abcdef";
const OTHER_ID = "222222222222222222";
const config: DuskWebAccountConfig = {
  origin: ORIGIN,
  clientId: "client-id",
  clientSecret: "client-secret",
  sessionSecret: "s".repeat(32),
  host: "127.0.0.1",
  port: 0,
};
const env = {
  DUSK_WEB_ENABLED: "true",
  DUSK_WEB_ORIGIN: ORIGIN,
  DUSK_WEB_SESSION_SECRET: "s".repeat(32),
  DISCORD_OAUTH_CLIENT_ID: "client-id",
  DISCORD_OAUTH_CLIENT_SECRET: "client-secret",
};

let server: http.Server;
let base: string;
let clock: number;
let discordCalls: Array<{ url: string; body: string }>;
let verify: ReturnType<typeof vi.fn>;

const fakeDiscord = (async (url: string, init?: RequestInit) => {
  discordCalls.push({ url, body: String(init?.body ?? "") });
  if (url.endsWith("/oauth2/token")) return new Response(JSON.stringify({ access_token: "discord-token" }), { status: 200 });
  return new Response(JSON.stringify({ id: USER_ID, username: "tilo", global_name: "Tilo", avatar: AVATAR }), { status: 200 });
}) as unknown as DiscordFetch;

beforeEach(async () => {
  store.clear();
  clock = 1_000_000;
  discordCalls = [];
  verify = vi.fn(async ({ playerTag }) => ({ outcome: "verified", playerTag, discordUserId: USER_ID }));
  const handler = createDuskWebAccountHandler({ config, fetch: fakeDiscord, verifyPlayerToken: verify, now: () => clock });
  server = http.createServer((request, response) => void handler(request, response));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterEach(() => new Promise<void>((resolve) => server.close(() => resolve())));

const cookiesFrom = (response: Response) => response.headers.getSetCookie().map((cookie) => cookie.split(";")[0]);

async function signIn(): Promise<string> {
  const start = await fetch(`${base}/auth/discord/login`, { redirect: "manual" });
  const state = new URL(start.headers.get("location")!).searchParams.get("state")!;
  const done = await fetch(`${base}/auth/discord/callback?code=abc&state=${state}`, {
    redirect: "manual",
    headers: { cookie: cookiesFrom(start).join("; ") },
  });
  return cookiesFrom(done).find((cookie) => cookie.startsWith("__Host-dusk_session="))!;
}

const link = (cookie: string, body: unknown, origin: string = ORIGIN) =>
  fetch(`${base}/account/api/links`, {
    method: "POST",
    headers: { cookie, origin, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
const me = async (cookie: string) => (await fetch(`${base}/account/api/me`, { headers: { cookie } })).json() as any;

describe("Dusk web account sign-in", () => {
  it("sends the visitor to Discord asking only for identity, with state and PKCE", async () => {
    const response = await fetch(`${base}/auth/discord/login`, { redirect: "manual" });
    expect(response.status).toBe(302);
    const target = new URL(response.headers.get("location")!);
    expect(target.origin + target.pathname).toBe("https://discord.com/oauth2/authorize");
    expect(target.searchParams.get("scope")).toBe("identify");
    expect(target.searchParams.get("redirect_uri")).toBe(`${ORIGIN}/auth/discord/callback`);
    expect(target.searchParams.get("code_challenge_method")).toBe("S256");
    expect(response.headers.getSetCookie()[0]).toMatch(/HttpOnly; Secure; SameSite=Lax/);
  });

  it("signs in without keeping the Discord token in the browser", async () => {
    const cookie = await signIn();
    expect(cookie).toBeTruthy();
    expect(Buffer.from(cookie.split("=")[1].split(".")[0], "base64url").toString()).not.toContain("discord-token");
    expect(discordCalls[0].body).toContain("code_verifier=");
    expect(Buffer.from(cookie.split("=")[1].split(".")[0], "base64url").toString()).not.toContain(AVATAR);
    expect(await me(cookie)).toEqual({ user: { id: USER_ID, name: "Tilo" }, accounts: [] });
  });

  it("keeps a session for seven days", async () => {
    const start = await fetch(`${base}/auth/discord/login`, { redirect: "manual" });
    const state = new URL(start.headers.get("location")!).searchParams.get("state")!;
    const done = await fetch(`${base}/auth/discord/callback?code=abc&state=${state}`, {
      redirect: "manual",
      headers: { cookie: cookiesFrom(start).join("; ") },
    });
    const set = done.headers.getSetCookie().find((cookie) => cookie.startsWith("__Host-dusk_session="))!;
    expect(set).toContain("Max-Age=604800");
    const headers = { cookie: set.split(";")[0] };
    clock += 7 * 24 * 60 * 60 * 1000 - 1;
    expect((await fetch(`${base}/account/api/me`, { headers })).status).toBe(200);
    clock += 1;
    expect((await fetch(`${base}/account/api/me`, { headers })).status).toBe(401);
  });

  it("rejects a callback whose state was not issued to this browser", async () => {
    const response = await fetch(`${base}/auth/discord/callback?code=abc&state=forged`, { redirect: "manual" });
    expect(response.headers.get("location")).toBe(`${ORIGIN}/account?error=sign_in`);
    expect(response.headers.getSetCookie().join()).not.toContain("__Host-dusk_session=ey");
    expect(discordCalls).toEqual([]);
  });

  it("rejects tampered and expired sessions", async () => {
    const cookie = await signIn();
    const tampered = `${cookie.slice(0, -2)}${cookie.endsWith("aa") ? "bb" : "aa"}`;
    expect((await fetch(`${base}/account/api/me`, { headers: { cookie: tampered } })).status).toBe(401);
    clock += 8 * 24 * 60 * 60 * 1000;
    expect((await fetch(`${base}/account/api/me`, { headers: { cookie } })).status).toBe(401);
  });

  it("lets 120 people sign in each minute and asks the next one to retry", async () => {
    for (let n = 0; n < 120; n += 1) expect(await signIn()).toBeTruthy();
    const start = await fetch(`${base}/auth/discord/login`, { redirect: "manual" });
    const state = new URL(start.headers.get("location")!).searchParams.get("state")!;
    const refused = await fetch(`${base}/auth/discord/callback?code=abc&state=${state}`, {
      redirect: "manual", headers: { cookie: cookiesFrom(start).join("; ") },
    });
    expect(refused.headers.get("location")).toBe(`${ORIGIN}/account?error=sign_in`);
    clock += 60_000;
    expect(await signIn()).toBeTruthy();
  });

  it("signs out by clearing the session", async () => {
    const response = await fetch(`${base}/auth/logout`, { method: "POST", headers: { origin: ORIGIN } });
    expect(response.status).toBe(204);
    expect(response.headers.getSetCookie()[0]).toMatch(/__Host-dusk_session=;.*Max-Age=0/);
  });
});

describe("Dusk web player linking", () => {
  it("links a tag to the signed-in member without a token and lists it", async () => {
    const cookie = await signIn();
    const response = await link(cookie, { playerTag: "pylqg" });
    expect(await response.json()).toEqual({ outcome: "linked", playerTag: "#PYLQG" });
    expect(store.get("#PYLQG").discordUserId).toBe(USER_ID);
    expect((await me(cookie)).accounts).toEqual([{ playerTag: "#PYLQG", playerName: null, verified: false }]);
    expect(verify).not.toHaveBeenCalled();
  });

  it("does not let a tag held by someone else be taken without a token", async () => {
    store.set("#PYLQG", { playerTag: "#PYLQG", discordUserId: OTHER_ID, createdAt: new Date(), updatedAt: new Date() });
    const response = await link(await signIn(), { playerTag: "#PYLQG" });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ outcome: "taken", playerTag: "#PYLQG" });
    expect(store.get("#PYLQG").discordUserId).toBe(OTHER_ID);
  });

  it("verifies with the in-game token when one is supplied, as the signed-in member only", async () => {
    const response = await link(await signIn(), { playerTag: "#PYLQG", token: "abcd1234", discordUserId: OTHER_ID });
    expect(await response.json()).toEqual({ outcome: "verified", playerTag: "#PYLQG" });
    expect(verify).toHaveBeenCalledWith({ playerTag: "#PYLQG", discordUserId: USER_ID, token: "abcd1234", discordUsername: "tilo" });
  });

  it("refuses signed-out, cross-site and malformed link requests", async () => {
    const cookie = await signIn();
    expect((await link("", { playerTag: "#PYLQG" })).status).toBe(401);
    expect((await link(cookie, { playerTag: "#PYLQG" }, "https://evil.example")).status).toBe(403);
    expect((await link(cookie, { playerTag: "nope!" })).status).toBe(400);
    expect((await link(cookie, { playerTag: "#PYLQG", pad: "x".repeat(2000) })).status).toBe(413);
    expect(store.size).toBe(0);
  });

  it("limits how often one member may try to link", async () => {
    const cookie = await signIn();
    for (let attempt = 0; attempt < 10; attempt += 1) await link(cookie, { playerTag: "#PYLQG" });
    expect((await link(cookie, { playerTag: "#PYLQG" })).status).toBe(429);
    clock += 10 * 60 * 1000;
    expect((await link(cookie, { playerTag: "#PYLQG" })).status).toBe(200);
  });
});

describe("Dusk web account startup", () => {
  it("stays off by default, on a mirror, or when configuration is incomplete", () => {
    expect(startDuskWebAccountServer({})).toBeNull();
    expect(startDuskWebAccountServer({ ...env, POLLING_MODE: "mirror" })).toBeNull();
    for (const broken of [
      { DUSK_WEB_ORIGIN: "http://duskhq.example" },
      { DUSK_WEB_ORIGIN: "https://duskhq.example/path" },
      { DUSK_WEB_SESSION_SECRET: "short" },
      { DISCORD_OAUTH_CLIENT_SECRET: "" },
      { DUSK_WEB_PORT: "abc" },
    ]) {
      expect(resolveDuskWebAccountConfig({ ...env, ...broken })).toBe("invalid_config");
    }
    expect(resolveDuskWebAccountConfig(env)).toMatchObject({ origin: ORIGIN, host: "127.0.0.1", port: 8082 });
  });
});

describe("Dusk web account verification through the real request queue", () => {
  it("reaches the Clash API as an interactive read with a deadline", async () => {
    const clash = await startFakeClashServer(() => ({ body: { tag: "#PY2QGLV", token: "synthetic", status: "invalid" } }));
    vi.stubEnv("COC_API_TOKEN", "synthetic-key");
    vi.stubEnv("COC_API_BASE_URL", clash.baseUrl);
    cocRequestQueueService.resetForTest();
    const enqueue = vi.spyOn(cocRequestQueueService, "enqueue");
    const verification = new PlayerLinkVerificationService(new CoCService());
    verify.mockImplementation((input: any) => verification.verifyPlayerToken(input));
    try {
      const response = await link(await signIn(), { playerTag: "#PY2QGLV", token: "synthetic" });

      // Without a queue context this was 503 `service_error`, and nothing was sent.
      expect([response.status, await response.json()]).toEqual([400, { outcome: "invalid_token", playerTag: "#PY2QGLV" }]);
      expect(clash.requests.map(({ method, path }) => `${method} ${path}`)).toEqual(["POST /v1/players/#PY2QGLV/verifytoken"]);
      expect(enqueue.mock.calls[0]![0]).toMatchObject({
        priority: "interactive", source: "dusk_web:verify_player_token", freshnessDeadlineMs: expect.any(Number),
      });
    } finally {
      enqueue.mockRestore();
      vi.unstubAllEnvs();
      await clash.close();
    }
  });
});
