import http from "node:http";
import { dozzleLog } from "../../helper/dozzleLogger";
import { isMirrorPollingMode } from "../PollingModeService";
import { runtimeLifecycle } from "../RuntimeLifecycle";
import { listWeightLabAccounts, listWeightLabHistory, openWeightLabAnalysis, saveWeightLabAnalysis } from "../WeightLabHistoryService";
import {
  createDiscordWebSession,
  createLimiter,
  readJsonBody,
  sendJson,
  type DiscordFetch,
  type DiscordWebSessionConfig,
} from "./DiscordWebSession";

/**
 * Same-origin sign-in and private history API for weightlab.duskhq.xyz. It has its own origin, cookie and
 * listener, off unless enabled, so nothing is shared across sites and no cross-origin access is granted.
 */

const MAX_BODY_BYTES = 256 * 1024;
const SAVE_ATTEMPTS = { limit: 30, windowMs: 10 * 60_000 };
const SAVE_STATUS = { saved: 201, duplicate: 200, invalid_request: 400, invalid_export: 400, wrong_account: 409, not_linked: 404, history_full: 409 };

/** Purpose: the one switch for signed-in Weight Lab, its history and verified weights. */
export function isWeightLabEnabled(env: NodeJS.ProcessEnv): boolean {
  return ["1", "true", "yes", "on", "enabled"].includes(String(env.DUSK_WEIGHT_LAB_ENABLED ?? "").trim().toLowerCase());
}

/** Purpose: read the opt-in settings; anything missing or unsafe keeps the listener off. */
export function resolveWeightLabWebConfig(env: NodeJS.ProcessEnv): DiscordWebSessionConfig | null | "invalid_config" {
  const value = (name: string) => String(env[name] ?? "").trim();
  if (!isWeightLabEnabled(env)) return null;
  const origin = value("DUSK_WEIGHT_LAB_ORIGIN");
  const clientId = value("DISCORD_OAUTH_CLIENT_ID");
  const clientSecret = value("DISCORD_OAUTH_CLIENT_SECRET");
  const sessionSecret = value("DUSK_WEB_SESSION_SECRET");
  const port = value("DUSK_WEIGHT_LAB_PORT") ? Number(value("DUSK_WEIGHT_LAB_PORT")) : 8083;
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

export function createWeightLabHandler(dependencies: { config: DiscordWebSessionConfig; fetch?: DiscordFetch; now?: () => number }) {
  const { config } = dependencies;
  const now = dependencies.now ?? Date.now;
  const saveAllowed = createLimiter(SAVE_ATTEMPTS, now);
  const sessions = createDiscordWebSession({ config, cookiePrefix: "__Host-dusk_lab", landingPath: "/", fetch: dependencies.fetch, now });

  return async function handle(request: http.IncomingMessage, response: http.ServerResponse): Promise<void> {
    try {
      const url = new URL(request.url ?? "/", config.origin);
      if (await sessions.handle(request, response, url)) return;

      const route = `${request.method} ${url.pathname}`;
      const entryId = /^GET \/lab\/api\/analyses\/([0-9a-f-]{36})$/.exec(route)?.[1];
      const known = entryId || ["GET /lab/api/me", "GET /lab/api/analyses", "POST /lab/api/analyses"].includes(route);
      if (!known) return sendJson(response, 404, { outcome: "not_found" });
      const session = sessions.read(request);
      if (!session) return sendJson(response, 401, { outcome: "signed_out" });

      if (route === "GET /lab/api/me") {
        return sendJson(response, 200, { user: { name: session.name }, accounts: await listWeightLabAccounts(session.id) });
      }
      if (entryId) {
        const entry = await openWeightLabAnalysis(session.id, entryId);
        return entry ? sendJson(response, 200, { entry }) : sendJson(response, 404, { outcome: "not_found" });
      }
      if (request.method === "GET") {
        const history = await listWeightLabHistory(session.id, url.searchParams.get("tag") ?? "", now());
        return history ? sendJson(response, 200, history) : sendJson(response, 404, { outcome: "not_linked" });
      }
      if (!String(request.headers["content-type"] ?? "").startsWith("application/json")) return sendJson(response, 415, { outcome: "invalid_request" });
      if (!saveAllowed(session.id)) return sendJson(response, 429, { outcome: "rate_limited" });
      const body = await readJsonBody(request, MAX_BODY_BYTES);
      if (body === "too_large") return sendJson(response, 413, { outcome: "invalid_request" });
      if (!body) return sendJson(response, 400, { outcome: "invalid_request" });
      const result = await saveWeightLabAnalysis(session.id, body, now());
      sendJson(response, SAVE_STATUS[result.outcome], result);
    } catch {
      dozzleLog.warn("[weight-lab-web] event=request_failed");
      if (response.headersSent) response.destroy();
      else sendJson(response, 503, { outcome: "service_error" });
    }
  };
}

/** Purpose: start the listener when configured, in the active runtime only; never stops the bot. */
export function startWeightLabWebServer(env: NodeJS.ProcessEnv): http.Server | null {
  const config = resolveWeightLabWebConfig(env);
  if (!config) return null;
  if (isMirrorPollingMode(env)) {
    dozzleLog.warn("[weight-lab-web] event=not_started reason=mirror_mode");
    return null;
  }
  if (config === "invalid_config") {
    dozzleLog.error("[weight-lab-web] event=not_started reason=invalid_config");
    return null;
  }
  const handler = createWeightLabHandler({ config });
  const server = http.createServer({ maxHeaderSize: 8192 }, (request, response) => void handler(request, response));
  server.headersTimeout = 5_000;
  server.requestTimeout = 15_000;
  server.maxConnections = 64;
  server.on("error", (error: NodeJS.ErrnoException) => dozzleLog.error(`[weight-lab-web] event=listener_error code=${error.code ?? "unknown"}`));
  runtimeLifecycle.onIntakeClose("weight_lab_web", () => new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeIdleConnections();
  }));
  server.listen(config.port, config.host, () => dozzleLog.info(`[weight-lab-web] event=listening host=${config.host} port=${config.port}`));
  return server;
}
