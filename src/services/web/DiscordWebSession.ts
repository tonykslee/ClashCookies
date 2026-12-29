import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import http from "node:http";
import { dozzleLog } from "../../helper/dozzleLogger";

/**
 * Discord sign-in and the stateless session cookie for one website origin. Each site runs its own instance
 * with its own host-only cookie names, so a session is never shared between sites and no token is kept.
 */

export type DiscordWebSessionConfig = {
  origin: string;
  clientId: string;
  clientSecret: string;
  sessionSecret: string;
  host: string;
  port: number;
};

/** The two Discord calls a sign-in makes. */
export type DiscordFetch = (
  url: string,
  init: { method?: string; headers: Record<string, string>; body?: string; signal: AbortSignal },
) => Promise<{ ok: boolean; json(): Promise<unknown> }>;

export type DiscordSession = { id: string; name: string; username: string };

const SESSION_SECONDS = 7 * 24 * 60 * 60;
const STATE_SECONDS = 10 * 60;
const SIGN_INS = { limit: 120, windowMs: 60_000 };

/** How often one member may try to link an account, on each surface that offers self-service linking. */
export const LINK_ATTEMPTS = { limit: 10, windowMs: 10 * 60_000 };

/** Purpose: allow a bounded number of attempts per key inside a fixed window. */
export function createLimiter(rule: { limit: number; windowMs: number }, now: () => number) {
  const windows = new Map<string, { endsAt: number; count: number }>();
  return (key: string): boolean => {
    const time = now();
    for (const [other, window] of windows) if (window.endsAt <= time) windows.delete(other);
    const window = windows.get(key) ?? { endsAt: time + rule.windowMs, count: 0 };
    windows.set(key, window);
    window.count += 1;
    return window.count <= rule.limit;
  };
}

/** Purpose: answer with uncacheable JSON, or an empty response. */
export function sendJson(response: http.ServerResponse, status: number, body?: object, headers: http.OutgoingHttpHeaders = {}) {
  response.writeHead(status, {
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    ...(body ? { "Content-Type": "application/json; charset=utf-8" } : {}),
    ...headers,
  });
  response.end(body ? JSON.stringify(body) : undefined);
}

/** Purpose: read one JSON object body without buffering more than the limit. */
export async function readJsonBody(request: http.IncomingMessage, maxBytes: number): Promise<Record<string, unknown> | "too_large" | null> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size <= maxBytes) chunks.push(new Uint8Array(chunk as Buffer));
  }
  if (size > maxBytes) return "too_large";
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString());
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

export function createDiscordWebSession(options: {
  config: DiscordWebSessionConfig;
  cookiePrefix: string;
  landingPath: string;
  fetch?: DiscordFetch;
  now?: () => number;
  /** How long a session lasts; seven days unless a site asks for less. */
  sessionSeconds?: number;
  /** Who may get a session; everyone unless a site narrows it. A refusal looks like any failed sign-in. */
  mayHaveSession?: (userId: string) => boolean;
}) {
  const { config, landingPath } = options;
  const sessionSeconds = options.sessionSeconds ?? SESSION_SECONDS;
  const now = options.now ?? Date.now;
  const discordFetch = options.fetch ?? (globalThis as unknown as { fetch: DiscordFetch }).fetch;
  const signInAllowed = createLimiter(SIGN_INS, now);
  const redirectUri = `${config.origin}/auth/discord/callback`;
  const sessionCookie = `${options.cookiePrefix}_session`;
  const stateCookie = `${options.cookiePrefix}_oauth`;

  /** Purpose: sign a short-lived value for one named cookie so it cannot be edited or swapped. */
  const mac = (purpose: string, body: string) => createHmac("sha256", config.sessionSecret).update(`${purpose}.${body}`).digest("base64url");
  const seal = (purpose: string, data: object, seconds: number) => {
    const body = Buffer.from(JSON.stringify({ ...data, exp: now() + seconds * 1000 })).toString("base64url");
    return `${body}.${mac(purpose, body)}`;
  };
  const open = <T>(purpose: string, request: http.IncomingMessage): T | null => {
    const raw = String(request.headers.cookie ?? "").split(";").map((part) => part.trim()).find((part) => part.startsWith(`${purpose}=`));
    const [body, signature] = (raw?.slice(purpose.length + 1) ?? "").split(".");
    if (!body || !signature) return null;
    const expected = Buffer.from(mac(purpose, body));
    const actual = Buffer.from(signature);
    if (expected.length !== actual.length || !timingSafeEqual(new Uint8Array(expected), new Uint8Array(actual))) return null;
    const data = JSON.parse(Buffer.from(body, "base64url").toString()) as T & { exp: number };
    return data.exp > now() ? data : null;
  };
  const cookie = (name: string, value: string, seconds: number) => `${name}=${value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${seconds}`;
  const redirect = (response: http.ServerResponse, location: string, cookies: string[]) =>
    sendJson(response, 302, undefined, { Location: location, "Set-Cookie": cookies });

  function startSignIn(response: http.ServerResponse) {
    const state = randomBytes(24).toString("base64url");
    const verifier = randomBytes(48).toString("base64url");
    const target = new URL("https://discord.com/oauth2/authorize");
    target.search = new URLSearchParams({
      response_type: "code",
      client_id: config.clientId,
      redirect_uri: redirectUri,
      scope: "identify",
      state,
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
    }).toString();
    redirect(response, target.toString(), [cookie(stateCookie, seal(stateCookie, { state, verifier }, STATE_SECONDS), STATE_SECONDS)]);
  }

  /** Purpose: exchange the code once, read who signed in, and drop the Discord token. */
  async function finishSignIn(request: http.IncomingMessage, response: http.ServerResponse, query: URLSearchParams) {
    const clearState = cookie(stateCookie, "", 0);
    const fail = () => redirect(response, `${config.origin}${landingPath}?error=sign_in`, [clearState]);
    const pending = open<{ state: string; verifier: string }>(stateCookie, request);
    const code = query.get("code");
    if (!pending || !code || query.get("state") !== pending.state || !signInAllowed("all")) return fail();
    try {
      const token = await discordFetch("https://discord.com/api/v10/oauth2/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          redirect_uri: redirectUri,
          client_id: config.clientId,
          client_secret: config.clientSecret,
          code_verifier: pending.verifier,
        }).toString(),
        signal: AbortSignal.timeout(5000),
      });
      const accessToken = token.ok ? ((await token.json()) as { access_token?: string }).access_token : undefined;
      if (!accessToken) return fail();
      const identity = await discordFetch("https://discord.com/api/v10/users/@me", {
        headers: { Authorization: `Bearer ${accessToken}` },
        signal: AbortSignal.timeout(5000),
      });
      const user = identity.ok ? ((await identity.json()) as { id?: string; username?: string; global_name?: string | null }) : null;
      if (!user?.id || !user.username || options.mayHaveSession?.(user.id) === false) return fail();
      const session = seal(sessionCookie, { id: user.id, username: user.username, name: user.global_name || user.username }, sessionSeconds);
      redirect(response, `${config.origin}${landingPath}`, [clearState, cookie(sessionCookie, session, sessionSeconds)]);
    } catch {
      dozzleLog.warn("[dusk-web] event=sign_in_failed");
      fail();
    }
  }

  return {
    /** Purpose: serve sign-in and sign-out, and refuse any cross-site POST. True when the request is answered. */
    async handle(request: http.IncomingMessage, response: http.ServerResponse, url: URL): Promise<boolean> {
      const route = `${request.method} ${url.pathname}`;
      if (route === "GET /auth/discord/login") startSignIn(response);
      else if (route === "GET /auth/discord/callback") await finishSignIn(request, response, url.searchParams);
      // Every state change must come from the site itself, whatever cookies the browser attaches.
      else if (request.method === "POST" && request.headers.origin !== config.origin) sendJson(response, 403, { outcome: "forbidden" });
      else if (route === "POST /auth/logout") sendJson(response, 204, undefined, { "Set-Cookie": cookie(sessionCookie, "", 0) });
      else return false;
      return true;
    },
    /** `exp` is when the session ends, in epoch milliseconds. */
    read: (request: http.IncomingMessage) => open<DiscordSession & { exp: number }>(sessionCookie, request),
  };
}
