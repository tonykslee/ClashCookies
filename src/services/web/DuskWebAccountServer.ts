import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import http from "node:http";
import { dozzleLog } from "../../helper/dozzleLogger";
import { CoCService } from "../CoCService";
import { createPlayerLink, getPlayerLinksForDiscordUserWithTrust, isPlayerLinkVerifiedForAutorole, normalizePlayerTag } from "../PlayerLinkService";
import { PlayerLinkVerificationService } from "../PlayerLinkVerificationService";
import { isMirrorPollingMode } from "../PollingModeService";
import { runtimeLifecycle } from "../RuntimeLifecycle";

/**
 * Browser sign-in with Discord and self-service player linking for duskhq.xyz.
 * PlayerLinkService stays the only owner of link state; this server keeps no sessions or tokens.
 */

export type DuskWebAccountConfig = {
  origin: string;
  clientId: string;
  clientSecret: string;
  sessionSecret: string;
  host: string;
  port: number;
};

export type DuskWebAccountDependencies = {
  config: DuskWebAccountConfig;
  verifyPlayerToken: PlayerLinkVerificationService["verifyPlayerToken"];
  fetch?: DiscordFetch;
  now?: () => number;
};

/** The two Discord calls this server makes. */
export type DiscordFetch = (
  url: string,
  init: { method?: string; headers: Record<string, string>; body?: string; signal: AbortSignal },
) => Promise<{ ok: boolean; json(): Promise<unknown> }>;

type Session = { id: string; name: string; username: string };

const SESSION_COOKIE = "__Host-dusk_session";
const STATE_COOKIE = "__Host-dusk_oauth";
const SESSION_SECONDS = 7 * 24 * 60 * 60;
const STATE_SECONDS = 10 * 60;
const MAX_BODY_BYTES = 1024;
const LINK_ATTEMPTS = { limit: 10, windowMs: 10 * 60_000 };
const SIGN_INS = { limit: 60, windowMs: 60_000 };

/** Purpose: read the opt-in web account settings; anything missing or unsafe keeps the listener off. */
export function resolveDuskWebAccountConfig(env: NodeJS.ProcessEnv): DuskWebAccountConfig | null | "invalid_config" {
  const value = (name: string) => String(env[name] ?? "").trim();
  if (!["1", "true", "yes", "on", "enabled"].includes(value("DUSK_WEB_ENABLED").toLowerCase())) return null;
  const origin = value("DUSK_WEB_ORIGIN");
  const clientId = value("DISCORD_OAUTH_CLIENT_ID");
  const clientSecret = value("DISCORD_OAUTH_CLIENT_SECRET");
  const sessionSecret = value("DUSK_WEB_SESSION_SECRET");
  const port = value("DUSK_WEB_PORT") ? Number(value("DUSK_WEB_PORT")) : 8082;
  let validOrigin = false;
  try {
    const url = new URL(origin);
    validOrigin = url.protocol === "https:" && url.origin === origin;
  } catch {
    validOrigin = false;
  }
  if (!validOrigin || !clientId || !clientSecret || sessionSecret.length < 32 || !Number.isInteger(port) || port <= 0 || port > 65535) {
    return "invalid_config";
  }
  return { origin, clientId, clientSecret, sessionSecret, port, host: value("DUSK_WEB_HOST") || "127.0.0.1" };
}

/** Purpose: allow a bounded number of attempts per key inside a fixed window. */
function createLimiter(rule: { limit: number; windowMs: number }, now: () => number) {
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

/** Purpose: build the request handler for the sign-in and account routes. */
export function createDuskWebAccountHandler(dependencies: DuskWebAccountDependencies) {
  const { config } = dependencies;
  const now = dependencies.now ?? Date.now;
  const discordFetch = dependencies.fetch ?? (globalThis as unknown as { fetch: DiscordFetch }).fetch;
  const linkAllowed = createLimiter(LINK_ATTEMPTS, now);
  const signInAllowed = createLimiter(SIGN_INS, now);
  const redirectUri = `${config.origin}/auth/discord/callback`;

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

  const send = (response: http.ServerResponse, status: number, body?: object, headers: http.OutgoingHttpHeaders = {}) => {
    response.writeHead(status, {
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      ...(body ? { "Content-Type": "application/json; charset=utf-8" } : {}),
      ...headers,
    });
    response.end(body ? JSON.stringify(body) : undefined);
  };
  const redirect = (response: http.ServerResponse, location: string, cookies: string[]) =>
    send(response, 302, undefined, { Location: location, "Set-Cookie": cookies });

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
    redirect(response, target.toString(), [cookie(STATE_COOKIE, seal(STATE_COOKIE, { state, verifier }, STATE_SECONDS), STATE_SECONDS)]);
  }

  /** Purpose: exchange the code once, read who signed in, and drop the Discord token. */
  async function finishSignIn(request: http.IncomingMessage, response: http.ServerResponse, query: URLSearchParams) {
    const clearState = cookie(STATE_COOKIE, "", 0);
    const fail = () => redirect(response, `${config.origin}/account?error=sign_in`, [clearState]);
    const pending = open<{ state: string; verifier: string }>(STATE_COOKIE, request);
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
      if (!user?.id || !user.username) return fail();
      const session = seal(SESSION_COOKIE, { id: user.id, username: user.username, name: user.global_name || user.username }, SESSION_SECONDS);
      redirect(response, `${config.origin}/account`, [clearState, cookie(SESSION_COOKIE, session, SESSION_SECONDS)]);
    } catch {
      dozzleLog.warn("[dusk-web] event=sign_in_failed");
      fail();
    }
  }

  async function readJson(request: http.IncomingMessage): Promise<Record<string, unknown> | "too_large" | null> {
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of request) {
      size += (chunk as Buffer).length;
      if (size <= MAX_BODY_BYTES) chunks.push(new Uint8Array(chunk as Buffer));
    }
    if (size > MAX_BODY_BYTES) return "too_large";
    try {
      const parsed = JSON.parse(Buffer.concat(chunks).toString());
      return parsed && typeof parsed === "object" ? parsed : null;
    } catch {
      return null;
    }
  }

  /** Purpose: link one tag for the signed-in member; only a game token can move a tag someone else holds. */
  async function linkTag(request: http.IncomingMessage, response: http.ServerResponse, session: Session) {
    if (!String(request.headers["content-type"] ?? "").startsWith("application/json")) return send(response, 415, { outcome: "invalid_request" });
    const body = await readJson(request);
    if (body === "too_large") return send(response, 413, { outcome: "invalid_request" });
    if (!body) return send(response, 400, { outcome: "invalid_request" });
    const playerTag = typeof body.playerTag === "string" ? normalizePlayerTag(body.playerTag) : "";
    if (!playerTag) return send(response, 400, { outcome: "invalid_tag" });
    if (!linkAllowed(session.id)) return send(response, 429, { outcome: "rate_limited" });

    const token = typeof body.token === "string" ? body.token.trim() : "";
    if (token) {
      const result = await dependencies.verifyPlayerToken({ playerTag, discordUserId: session.id, token, discordUsername: session.username });
      const status = { verified: 200, invalid_token: 400, invalid_tag: 400, invalid_user: 400, concurrent_change: 409, service_error: 503 }[result.outcome];
      return send(response, status, { outcome: result.outcome, playerTag });
    }
    const result = await createPlayerLink({ playerTag, targetDiscordUserId: session.id, selfService: true });
    if (result.outcome === "already_linked_to_other_user") return send(response, 409, { outcome: "taken", playerTag });
    if (result.outcome === "created" || result.outcome === "already_linked_to_you") return send(response, 200, { outcome: "linked", playerTag });
    send(response, 400, { outcome: result.outcome, playerTag });
  }

  return async function handle(request: http.IncomingMessage, response: http.ServerResponse): Promise<void> {
    try {
      const url = new URL(request.url ?? "/", config.origin);
      const route = `${request.method} ${url.pathname}`;
      if (route === "GET /auth/discord/login") return startSignIn(response);
      if (route === "GET /auth/discord/callback") return await finishSignIn(request, response, url.searchParams);

      // Every state change must come from the site itself, whatever cookies the browser attaches.
      if (request.method === "POST" && request.headers.origin !== config.origin) return send(response, 403, { outcome: "forbidden" });
      if (route === "POST /auth/logout") return send(response, 204, undefined, { "Set-Cookie": cookie(SESSION_COOKIE, "", 0) });

      if (route !== "GET /account/api/me" && route !== "POST /account/api/links") return send(response, 404, { outcome: "not_found" });
      const session = open<Session>(SESSION_COOKIE, request);
      if (!session) return send(response, 401, { outcome: "signed_out" });
      if (request.method === "POST") return await linkTag(request, response, session);

      const links = await getPlayerLinksForDiscordUserWithTrust({ discordUserId: session.id });
      send(response, 200, {
        user: { id: session.id, name: session.name },
        accounts: links.map((link) => ({ playerTag: link.playerTag, playerName: link.playerName, verified: isPlayerLinkVerifiedForAutorole(link) })),
      });
    } catch {
      dozzleLog.warn("[dusk-web] event=request_failed");
      if (response.headersSent) response.destroy();
      else send(response, 503, { outcome: "service_error" });
    }
  };
}

/** Purpose: start the listener when configured, in the active runtime only; never stops the bot. */
export function startDuskWebAccountServer(env: NodeJS.ProcessEnv, cocService?: CoCService): http.Server | null {
  const config = resolveDuskWebAccountConfig(env);
  if (!config) return null;
  if (isMirrorPollingMode(env)) {
    dozzleLog.warn("[dusk-web] event=not_started reason=mirror_mode");
    return null;
  }
  if (config === "invalid_config") {
    dozzleLog.error("[dusk-web] event=not_started reason=invalid_config");
    return null;
  }
  const verification = new PlayerLinkVerificationService(cocService);
  const handler = createDuskWebAccountHandler({ config, verifyPlayerToken: (input) => verification.verifyPlayerToken(input) });
  const server = http.createServer({ maxHeaderSize: 8192 }, (request, response) => void handler(request, response));
  server.headersTimeout = 5_000;
  server.requestTimeout = 15_000;
  server.maxConnections = 64;
  server.on("error", (error: NodeJS.ErrnoException) => dozzleLog.error(`[dusk-web] event=listener_error code=${error.code ?? "unknown"}`));
  runtimeLifecycle.onIntakeClose("dusk_web", () => new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeIdleConnections();
  }));
  server.listen(config.port, config.host, () => dozzleLog.info(`[dusk-web] event=listening host=${config.host} port=${config.port}`));
  return server;
}
