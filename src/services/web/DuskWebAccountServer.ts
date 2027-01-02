import http from "node:http";
import { dozzleLog } from "../../helper/dozzleLogger";
import { runWithCoCQueueContext } from "../CoCQueueContext";
import { CoCService } from "../CoCService";
import { createPlayerLink, getPlayerLinksForDiscordUserWithTrust, isPlayerLinkVerifiedForAutorole, normalizePlayerTag } from "../PlayerLinkService";
import { PlayerLinkVerificationService } from "../PlayerLinkVerificationService";
import { isMirrorPollingMode } from "../PollingModeService";
import { runtimeLifecycle } from "../RuntimeLifecycle";
import {
  createDiscordWebSession,
  createLimiter,
  LINK_ATTEMPTS,
  readJsonBody,
  sendJson,
  type DiscordFetch,
  type DiscordSession,
  type DiscordWebSessionConfig,
} from "./DiscordWebSession";

/**
 * Browser sign-in with Discord and self-service player linking for duskhq.xyz.
 * PlayerLinkService stays the only owner of link state; this server keeps no sessions or tokens.
 */

export type DuskWebAccountConfig = DiscordWebSessionConfig;
export type { DiscordFetch };

export type DuskWebAccountDependencies = {
  config: DuskWebAccountConfig;
  verifyPlayerToken: PlayerLinkVerificationService["verifyPlayerToken"];
  fetch?: DiscordFetch;
  now?: () => number;
};

const MAX_BODY_BYTES = 1024;
/** How long a check may wait for its turn; after this the page says to try again. */
const VERIFY_WAIT_MS = 15_000;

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

/** Purpose: build the request handler for the sign-in and account routes. */
export function createDuskWebAccountHandler(dependencies: DuskWebAccountDependencies) {
  const { config } = dependencies;
  const linkAllowed = createLimiter(LINK_ATTEMPTS, dependencies.now ?? Date.now);
  const sessions = createDiscordWebSession({ config, cookiePrefix: "__Host-dusk", landingPath: "/account", fetch: dependencies.fetch, now: dependencies.now });

  /** Purpose: link one tag for the signed-in member; only a game token can move a tag someone else holds. */
  async function linkTag(request: http.IncomingMessage, response: http.ServerResponse, session: DiscordSession) {
    if (!String(request.headers["content-type"] ?? "").startsWith("application/json")) return sendJson(response, 415, { outcome: "invalid_request" });
    const body = await readJsonBody(request, MAX_BODY_BYTES);
    if (body === "too_large") return sendJson(response, 413, { outcome: "invalid_request" });
    if (!body) return sendJson(response, 400, { outcome: "invalid_request" });
    const playerTag = typeof body.playerTag === "string" ? normalizePlayerTag(body.playerTag) : "";
    if (!playerTag) return sendJson(response, 400, { outcome: "invalid_tag" });
    if (!linkAllowed(session.id)) return sendJson(response, 429, { outcome: "rate_limited" });

    const token = typeof body.token === "string" ? body.token.trim() : "";
    if (token) {
      // A web request has no command around it, so it takes its own place in the shared Clash request queue.
      const result = await runWithCoCQueueContext(
        { priority: "interactive", source: "dusk_web:verify_player_token", freshnessDeadlineMs: Date.now() + VERIFY_WAIT_MS },
        () => dependencies.verifyPlayerToken({ playerTag, discordUserId: session.id, token, discordUsername: session.username }),
      );
      const status = { verified: 200, invalid_token: 400, invalid_tag: 400, invalid_user: 400, concurrent_change: 409, service_error: 503 }[result.outcome];
      return sendJson(response, status, { outcome: result.outcome, playerTag });
    }
    const result = await createPlayerLink({ playerTag, targetDiscordUserId: session.id, selfService: true });
    if (result.outcome === "already_linked_to_other_user") return sendJson(response, 409, { outcome: "taken", playerTag });
    if (result.outcome === "created" || result.outcome === "already_linked_to_you") return sendJson(response, 200, { outcome: "linked", playerTag });
    sendJson(response, 400, { outcome: result.outcome, playerTag });
  }

  return async function handle(request: http.IncomingMessage, response: http.ServerResponse): Promise<void> {
    try {
      const url = new URL(request.url ?? "/", config.origin);
      if (await sessions.handle(request, response, url)) return;
      const route = `${request.method} ${url.pathname}`;

      if (route !== "GET /account/api/me" && route !== "POST /account/api/links") return sendJson(response, 404, { outcome: "not_found" });
      const session = sessions.read(request);
      if (!session) return sendJson(response, 401, { outcome: "signed_out" });
      if (request.method === "POST") return await linkTag(request, response, session);

      const links = await getPlayerLinksForDiscordUserWithTrust({ discordUserId: session.id });
      sendJson(response, 200, {
        user: { id: session.id, name: session.name },
        accounts: links.map((link) => ({ playerTag: link.playerTag, playerName: link.playerName, verified: isPlayerLinkVerifiedForAutorole(link) })),
      });
    } catch {
      dozzleLog.warn("[dusk-web] event=request_failed");
      if (response.headersSent) response.destroy();
      else sendJson(response, 503, { outcome: "service_error" });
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
