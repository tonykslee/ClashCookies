import { readFileSync } from "node:fs";
import http from "node:http";
import { join } from "node:path";
import { dozzleLog } from "../../helper/dozzleLogger";
import { FEATURES, type Feature, type FeatureId, type Stage } from "../platformPolicy/featureCatalog";
import { readPlatformOverview, type Overview } from "../platformPolicy/PlatformOverviewReader";
import { readPersonalUse, type PersonalUse } from "../platformPolicy/PersonalUseReader";
import { DISCORD_ID } from "../platformPolicy/policyDocument";
import {
  listClanHolds,
  listPolicyChanges,
  listPolicyGuilds,
  readPolicy,
  readPolicyRuntime,
  savePolicyChange,
  undoPolicyChange,
  type PolicyChange,
  type PolicyOutcome,
} from "../platformPolicy/PlatformPolicyStore";
import {
  createDiscordWebSession,
  createLimiter,
  readJsonBody,
  sendJson,
  type DiscordFetch,
  type DiscordWebSessionConfig,
} from "./DiscordWebSession";

/**
 * The owner console: sign-in for the platform owner only, a small JSON API over the platform feature policy,
 * and the static pages that use it.
 * It runs in its own process (src/OwnerConsole.ts) with its own database role, so nothing here may import the
 * bot, a Discord client, CoC services or pollers. Off unless enabled.
 */

export type OwnerConsoleConfig = DiscordWebSessionConfig & { ownerId: string; databaseUrl: string };

const DEFAULT_PORT = 8084;
const SESSION_SECONDS = 12 * 60 * 60;
const MAX_BODY_BYTES = 16 * 1024;
const WRITE_ATTEMPTS = { limit: 30, windowMs: 10 * 60_000 };
const MAX_INT = 2_147_483_647;
/** Opening the Servers, Clans or Personal screens again within this long reads nothing again. A saved policy change reads the overview anew. */
const OVERVIEW_CACHE_MS = 15_000;
/** Beside `services/` in both `src` and `dist`; the build copies it there (scripts/compile-typescript.js). */
const PAGE_DIRECTORY = join(__dirname, "..", "..", "owner-console");
const PAGE_CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self'; connect-src 'self'; " +
  "base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
/**
 * Every file a browser may fetch, by exact path. Anyone may read them, signed in or not, so none holds data or a
 * feature name. Nothing from a request is ever joined to a file system path.
 */
export const PAGE_FILES: Readonly<Record<string, { file: string; type: string }>> = {
  "/": { file: "index.html", type: "text/html; charset=utf-8" },
  "/app.js": { file: "app.js", type: "text/javascript; charset=utf-8" },
  "/words.js": { file: "words.js", type: "text/javascript; charset=utf-8" },
  "/console.css": { file: "console.css", type: "text/css; charset=utf-8" },
  "/favicon.svg": { file: "favicon.svg", type: "image/svg+xml" },
  "/mark.svg": { file: "mark.svg", type: "image/svg+xml" },
  "/fonts/anybody.woff2": { file: "fonts/anybody.woff2", type: "font/woff2" },
  "/fonts/instrument.woff2": { file: "fonts/instrument.woff2", type: "font/woff2" },
};
const SECURITY_HEADERS = {
  "Cache-Control": "no-store",
  "Content-Security-Policy": "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Referrer-Policy": "no-referrer",
  "Strict-Transport-Security": "max-age=31536000",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
};

/** Purpose: read the opt-in settings; anything missing, shared or unsafe keeps the console off. */
export function resolveOwnerConsoleConfig(
  env: NodeJS.ProcessEnv,
): OwnerConsoleConfig | "disabled" | "bot_token_present" | "invalid_config" {
  const value = (name: string) => String(env[name] ?? "").trim();
  if (!["1", "true", "yes", "on", "enabled"].includes(value("DUSK_OWNER_CONSOLE_ENABLED").toLowerCase())) return "disabled";
  // Its presence means this process was given the bot's environment.
  if (env.DISCORD_TOKEN !== undefined) return "bot_token_present";
  const origin = value("DUSK_OWNER_CONSOLE_ORIGIN");
  const clientId = value("DISCORD_OAUTH_CLIENT_ID");
  const clientSecret = value("DISCORD_OAUTH_CLIENT_SECRET");
  const sessionSecret = value("DUSK_OWNER_CONSOLE_SESSION_SECRET");
  const ownerId = value("DUSK_PLATFORM_OWNER_ID");
  const databaseUrl = value("DUSK_OWNER_CONSOLE_DATABASE_URL");
  const port = value("DUSK_OWNER_CONSOLE_PORT") ? Number(value("DUSK_OWNER_CONSOLE_PORT")) : DEFAULT_PORT;
  const parsed = (text: string) => {
    try {
      return new URL(text);
    } catch {
      return null;
    }
  };
  const site = parsed(origin);
  const valid =
    site?.protocol === "https:" && site.origin === origin &&
    clientId && clientSecret &&
    sessionSecret.length >= 32 && sessionSecret !== value("DUSK_WEB_SESSION_SECRET") &&
    DISCORD_ID.test(ownerId) &&
    ["postgresql:", "postgres:"].includes(parsed(databaseUrl)?.protocol ?? "") &&
    Number.isInteger(port) && port > 0 && port <= 65535;
  if (!valid) return "invalid_config";
  return { origin, clientId, clientSecret, sessionSecret, ownerId, databaseUrl, port, host: value("DUSK_OWNER_CONSOLE_HOST") || "127.0.0.1" };
}

/** Purpose: an integer a PostgreSQL column can hold, at least `min`. */
const isCount = (value: unknown, min: number): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= min && value <= MAX_INT;

/** Purpose: accept only a change whose every part has the right JSON type; the store judges the values. */
function readChange(input: unknown): PolicyChange | null {
  const { kind, feature, stage, guildId, userId, on, clanTag, value } = (input ?? {}) as Record<string, unknown>;
  if (kind === "set-stage" && typeof feature === "string" && typeof stage === "string") return { kind, feature, stage: stage as Stage };
  if (kind === "set-test-server" && typeof guildId === "string" && typeof on === "boolean") return { kind, guildId, on };
  if (kind === "set-tester" && typeof userId === "string" && typeof on === "boolean") return { kind, userId, on };
  if (kind === "set-auto-hold" && typeof on === "boolean") return { kind, on };
  if (kind === "set-clan-decision" && typeof guildId === "string" && typeof clanTag === "string" && typeof value === "string") {
    return { kind, guildId, clanTag, value: value as "allow" | "hold" | "auto" };
  }
  return null;
}

/** Purpose: one stable HTTP status for each thing the store can say. */
function statusOf(result: PolicyOutcome): number {
  switch (result.outcome) {
    case "saved": return 201;
    case "unchanged":
    case "duplicate": return 200;
    case "conflict":
    case "superseded": return 409;
    case "above_ceiling": return 422;
    case "not_owner": return 403;
    case "invalid":
      if (result.problem === "request_reused") return 409;
      return result.problem === "stored_policy_unreadable" ? 503 : 400;
  }
}

/** Purpose: the policy as screens need it. With nothing saved, no stage is reported as in force. */
async function describePolicy() {
  const [saved, runtime, guilds] = await Promise.all([
    readPolicy(),
    readPolicyRuntime(),
    // Names and Discord results are extras: the policy stays readable if the role cannot read them yet.
    Promise.resolve().then(() => listPolicyGuilds()).catch(() => {
      dozzleLog.warn("[owner-console] event=servers_unreadable");
      return [];
    }),
  ]);
  // Also an extra: without the clan list or blacklist grants, holds read as unknown and never as clear.
  const holds = await Promise.resolve().then(() => listClanHolds(saved?.document ?? null)).catch(() => {
    dozzleLog.warn("[owner-console] event=holds_unreadable");
    return null;
  });
  return {
    saved: !!saved,
    version: saved?.version ?? 0,
    updatedAt: saved?.updatedAt ?? null,
    features: (Object.entries(FEATURES) as Array<[FeatureId, Feature]>).map(([id, feature]) => ({
      id,
      name: feature.name,
      commands: feature.commands,
      rule: feature.rule,
      ceiling: feature.ceiling,
      core: !!feature.core,
      initialStage: feature.initialStage,
      stage: saved?.document.stages[id] ?? null,
    })),
    servers: guilds.map(({ guildId, name, isPrimary, joined, status, version, attempts, errorCategory, updatedAt }) =>
      ({ id: guildId, name, isPrimary, joined, status, version, attempts, errorCategory, updatedAt })),
    testServers: saved?.document.testServers ?? [],
    testers: saved?.document.testers ?? [],
    holds: {
      autoHold: saved?.document.autoHold ?? null,
      blacklistKnown: holds?.blacklistKnown ?? false,
      truncated: holds?.truncated ?? false,
      clans: holds?.clans ?? null,
    },
    runtime: runtime
      ? {
          known: true,
          appliedVersion: runtime.appliedVersion,
          appliedAt: runtime.appliedAt,
          heartbeatAt: runtime.heartbeatAt,
          refusal: runtime.refusal,
        }
      : { known: false },
  };
}

/** Purpose: build the request handler for one console: pages, sign-in, sign-out and the policy API. */
export function createOwnerConsoleHandler(dependencies: { config: OwnerConsoleConfig; fetch?: DiscordFetch; now?: () => number }) {
  const { config } = dependencies;
  const now = dependencies.now ?? Date.now;
  const host = new URL(config.origin).host;
  const writeAllowed = createLimiter(WRITE_ATTEMPTS, now);
  const isOwner = (userId: string) => userId === config.ownerId;
  const sessions = createDiscordWebSession({
    config,
    cookiePrefix: "__Host-dusk_console",
    landingPath: "/",
    fetch: dependencies.fetch,
    now,
    sessionSeconds: SESSION_SECONDS,
    mayHaveSession: isOwner,
  });
  // Signed-out sessions, by their end time. Lost on restart; only a new session secret revokes for certain.
  const signedOut = new Set<number>();
  // Read once, so a build without its pages fails at start and not on a request.
  const pages = new Map(
    Object.entries(PAGE_FILES).map(([path, { file, type }]) => [path, { type, body: readFileSync(join(PAGE_DIRECTORY, file)) }]),
  );

  /** Purpose: the owner's live session, re-checked against the configured owner on every request. */
  function ownerSession(request: http.IncomingMessage) {
    const session = sessions.read(request);
    return session && isOwner(session.id) && !signedOut.has(session.exp) ? session : null;
  }

  /** Purpose: validate and apply one save or undo. Who is acting never comes from the body. */
  async function write(request: http.IncomingMessage, response: http.ServerResponse, undo: boolean, actorId: string) {
    if (String(request.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase() !== "application/json") {
      return sendJson(response, 415, { outcome: "invalid", problem: "content_type" });
    }
    if (!writeAllowed(actorId)) return sendJson(response, 429, { outcome: "rate_limited" });
    const body = await readJsonBody(request, MAX_BODY_BYTES);
    if (body === "too_large") return sendJson(response, 413, { outcome: "invalid", problem: "too_large" });
    const { requestId, expectedVersion, reason, version } = body ?? {};
    const change = undo ? null : readChange(body?.change);
    if (typeof requestId !== "string" || typeof reason !== "string" || !isCount(expectedVersion, 0)) {
      return sendJson(response, 400, { outcome: "invalid", problem: "body" });
    }
    const who = { actorId, ownerId: config.ownerId, requestId, expectedVersion, reason };
    let result: PolicyOutcome;
    if (undo) {
      if (!isCount(version, 1)) return sendJson(response, 400, { outcome: "invalid", problem: "body" });
      result = await undoPolicyChange({ ...who, version });
    } else {
      if (!change) return sendJson(response, 400, { outcome: "invalid", problem: "body" });
      result = await savePolicyChange({ ...who, change });
    }
    if (result.outcome === "saved") dozzleLog.info(`[owner-console] event=policy_saved version=${result.version}`);
    sendJson(response, statusOf(result), result);
  }

  let overview: { version: number; at: number; value: Promise<Overview> } | null = null;
  /** Purpose: the Servers and Clans screens' evidence, read again after a short while or a saved change. */
  async function readOverview(): Promise<Overview> {
    const saved = await readPolicy();
    const version = saved?.version ?? 0;
    if (!overview || overview.version !== version || now() - overview.at >= OVERVIEW_CACHE_MS) {
      const value = readPlatformOverview(saved?.document ?? null);
      overview = { version, at: now(), value };
      value.catch(() => (overview = null));
    }
    return overview.value;
  }

  let personal: { at: number; value: Promise<PersonalUse> } | null = null;
  /** Purpose: the Personal screen's totals, read again after a short while. */
  function personalUse(): Promise<PersonalUse> {
    if (!personal || now() - personal.at >= OVERVIEW_CACHE_MS) {
      personal = { at: now(), value: readPersonalUse() };
      // The reader reports what it cannot read as unknown; that answer is not worth keeping.
      void personal.value.then((read) => read.use || (personal = null));
    }
    return personal.value;
  }

  /** Purpose: one page of history, newest first. */
  async function history(response: http.ServerResponse, query: URLSearchParams) {
    const number = (name: string) => (query.has(name) ? Number(query.get(name)) : undefined);
    const before = number("before");
    const limit = number("limit") ?? 50;
    if ((before !== undefined && !isCount(before, 1)) || !isCount(limit, 1) || limit > 100) {
      return sendJson(response, 400, { outcome: "invalid", problem: "query" });
    }
    const changes = await listPolicyChanges({ before, limit });
    const last = changes[changes.length - 1];
    sendJson(response, 200, { changes, nextBefore: changes.length === limit && last.version > 1 ? last.version : null });
  }

  return async function handle(request: http.IncomingMessage, response: http.ServerResponse): Promise<void> {
    try {
      for (const [name, value] of Object.entries(SECURITY_HEADERS)) response.setHeader(name, value);
      if (String(request.headers.host ?? "").toLowerCase() !== host) return sendJson(response, 421, { outcome: "wrong_host" });
      const url = new URL(request.url ?? "/", config.origin);
      const route = `${request.method} ${url.pathname}`;
      const page = request.method === "GET" || request.method === "HEAD" ? pages.get(url.pathname) : undefined;
      if (page) {
        response.writeHead(200, {
          "Content-Security-Policy": PAGE_CSP,
          "Content-Type": page.type,
          "Content-Length": page.body.length,
        });
        return void response.end(request.method === "HEAD" ? undefined : page.body);
      }
      // Read before sign-out clears the cookie; the shared handler still refuses a cross-site POST.
      const leaving = route === "POST /auth/logout" && request.headers.origin === config.origin ? ownerSession(request) : null;
      if (leaving) {
        for (const exp of signedOut) if (exp <= now()) signedOut.delete(exp);
        signedOut.add(leaving.exp);
      }
      if (await sessions.handle(request, response, url)) return;

      // Checked before routing, so nobody else can tell a route that exists from one that does not.
      const session = ownerSession(request);
      if (!session) return sendJson(response, 401, { outcome: "signed_out" });
      if (route === "GET /api/session") {
        const user = { id: session.id, name: session.name, username: session.username };
        return sendJson(response, 200, { user, expiresAt: new Date(session.exp) });
      }
      if (route === "GET /api/policy") return sendJson(response, 200, await describePolicy());
      if (route === "GET /api/overview") return sendJson(response, 200, await readOverview());
      if (route === "GET /api/personal-use") return sendJson(response, 200, await personalUse());
      if (route === "GET /api/history") return await history(response, url.searchParams);
      if (route === "POST /api/policy/changes") return await write(request, response, false, session.id);
      if (route === "POST /api/policy/undo") return await write(request, response, true, session.id);
      sendJson(response, 404, { outcome: "not_found" });
    } catch {
      dozzleLog.warn("[owner-console] event=request_failed");
      if (response.headersSent) response.destroy();
      else sendJson(response, 503, { outcome: "service_error" });
    }
  };
}
