import { platformGuildAccess } from "../PlatformGuildAccess";
import { runtimeLifecycle } from "../RuntimeLifecycle";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import http, { IncomingMessage, ServerResponse } from "node:http";
import { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import type { Client } from "discord.js";
import type { Command } from "../../Command";
import { dozzleLog } from "../../helper/dozzleLogger";
import { isMirrorPollingMode } from "../PollingModeService";
import { TelemetryIngestService } from "../telemetry/ingest";
import { ApiError, ApiErrorCode } from "./apiError";
import {
  buildFwaWarArchiveList, buildFwaWarArchiveRoster, FWA_WAR_ARCHIVE_DETAIL_PATH,
  FWA_WAR_ARCHIVE_PATH, parseFwaWarArchiveListQuery, validArchiveGuildScope,
  type FwaWarArchiveReader,
} from "./fwaWarArchiveResource";
import { assertQueryParams } from "./pagination";
import { ApiAccessGate, type ApiPrincipal } from "../apiAccess/ApiAccessGate";
import { FWA_ARCHIVE_SCOPE } from "../apiAccess/apiScopes";
import {
  BLACKLIST_REGISTRY_PATH,
  buildBlacklistRegistryResponse,
  type BlacklistRegistryReader,
} from "./blacklistRegistryResource";
import { buildCommandsResponse, CommandsResponse } from "./commandsResource";
import {
  buildFwaLayoutsResponse,
  FwaLayoutsReader,
  parseFwaLayoutsQuery,
} from "./fwaLayoutsResource";
import {
  buildMemberContextResponse,
  readMembership,
  type MemberContextDependencies,
} from "./memberContextResource";
import { buildClanDirectoryResponse, parseClanDirectoryQuery } from "./clanResource";
import { buildPublicChangelogResponse, PUBLIC_CHANGELOG_PATH, readPublicChangelog, type PublicChangelogReader } from "./publicChangelogResource";
import { matchCwlRoute } from "./cwlRoutes";
import { matchFwaWeightHealthRoute, matchRosterRoute, type MemberRestrictedRoute } from "./rosterRoutes";
import {
  createMemberCursor,
  createMemberIdentityVerifier,
  MEMBER_CONTEXT_PATH,
  MEMBER_IDENTITY_HEADER,
  resolveMemberApiConfig,
  resolveDisclosureRoleIds,
  ROSTER_IDENTITY_SCOPE,
  FWA_WEIGHT_HEALTH_IDENTITY_SCOPE,
  type MemberApiConfig,
} from "./memberIdentity";

const MIN_KEY_LENGTH = 32;
const MAX_KEYS = 4;
const MAX_HEADER_BYTES = 8 * 1024;
const MAX_CONNECTIONS = 64;
const RATE_WINDOW_MS = 60_000;
const DEDICATED_CREDENTIAL = /^[A-Za-z0-9_-]{43}$/;

export type DuskApiConfig = {
  enabled: boolean;
  host: string;
  port: number;
  keys: string[];
  /** Set when the API is enabled but cannot start safely. */
  problem: "missing_key" | "weak_key" | "too_many_keys" | "invalid_port" | null;
};

export type DuskApiLimits = {
  maxUrlLength: number;
  maxConcurrent: number;
  requestsPerMinute: number;
  failedAuthPerMinute: number;
  handlerTimeoutMs: number;
};

export const DUSK_API_DEFAULT_LIMITS: DuskApiLimits = {
  maxUrlLength: 1024,
  maxConcurrent: 8,
  requestsPerMinute: 120,
  failedAuthPerMinute: 30,
  handlerTimeoutMs: 5_000,
};

export type DuskApiRequestLog = {
  requestId: string;
  route:
    | "commands" | "fwa_layouts" | "blacklist_clans" | "clans" | "members_me"
    | "clan_members" | "rosters" | "roster_detail"
    | "cwl_rotation" | "cwl_round" | "cwl_participants" | "fwa_weight_health"
    | "fwa_wars" | "fwa_war_roster" | "changelog" | "unmatched";
  status: number;
  code: ApiErrorCode | "ok";
  durationMs: number;
  unavailableSources?: ("discord" | "links" | "profiles")[];
};

export type DuskApiDependencies = {
  keys: string[];
  /** A dedicated bearer accepted only by the complete blacklist registry snapshot route. */
  blacklistRegistryKey?: string;
  blacklistRegistryReader?: BlacklistRegistryReader;
  /** One explicitly scoped server-to-server credential for the two private archive reads. */
  fwaWarArchive?: { key: string; guildIds: readonly string[]; reader?: FwaWarArchiveReader };
  /** Approved developer applications, accepted on the archive routes alongside the dedicated bearer. */
  applications?: ApiAccessGate;
  applicationArchiveReader?: FwaWarArchiveReader;
  /** The registered commands, supplied by the entry point so services never import command code. */
  commands: readonly Command[];
  limits?: Partial<DuskApiLimits>;
  layoutsReader?: FwaLayoutsReader;
  publicChangelogReader?: PublicChangelogReader;
  /** Member-restricted roster and CWL routes exist only when their own allowlist is configured. */
  memberContext?: {
    config: MemberApiConfig;
    readers: MemberContextDependencies;
    rosterRoleIds?: readonly string[];
    cwlRoleIds?: readonly string[];
    weightHealthRoleIds?: readonly string[];
  };
  now?: () => Date;
  recordRequest?: (entry: DuskApiRequestLog) => void;
};

/**
 * Purpose: read the API's own settings. It is off unless explicitly enabled, binds to loopback by
 * default, and shares no settings with the healthcheck listener.
 */
export function resolveDuskApiConfigFromEnv(env: NodeJS.ProcessEnv): DuskApiConfig {
  const enabled = ["1", "true", "yes", "on", "enabled"].includes(
    String(env.DUSK_API_ENABLED ?? "").trim().toLowerCase(),
  );
  const rawPort = String(env.DUSK_API_PORT ?? "").trim();
  const port = rawPort ? Number(rawPort) : 8081;
  const keys = String(env.DUSK_API_KEYS ?? "")
    .split(",")
    .map((key) => key.trim())
    .filter(Boolean);

  let problem: DuskApiConfig["problem"] = null;
  if (!Number.isInteger(port) || port <= 0 || port > 65535) problem = "invalid_port";
  else if (keys.length === 0) problem = "missing_key";
  else if (keys.length > MAX_KEYS) problem = "too_many_keys";
  else if (keys.some((key) => key.length < MIN_KEY_LENGTH || !/^[\x21-\x7e]+$/.test(key))) {
    problem = "weak_key";
  }

  return {
    enabled,
    host: String(env.DUSK_API_HOST ?? "").trim() || "127.0.0.1",
    port,
    keys,
    problem,
  };
}

/** Purpose: developer applications are off unless explicitly enabled. */
export function duskApiApplicationsEnabled(env: NodeJS.ProcessEnv): boolean {
  return ["1", "true", "yes", "on", "enabled"].includes(String(env.DUSK_API_APPLICATIONS_ENABLED ?? "").trim().toLowerCase());
}

/** Purpose: keep the browser credential independent from all existing general and member secrets. */
export function resolveBlacklistRegistryCredentialFromEnv(
  env: NodeJS.ProcessEnv,
  generalKeys: readonly string[],
): string | null | "invalid_config" {
  const key = env.DUSK_API_BLACKLIST_READ_KEY;
  if (key === undefined) return null;
  if (
    !DEDICATED_CREDENTIAL.test(key) || generalKeys.includes(key) ||
    key === env.DUSK_MEMBER_API_KEY || key === env.DUSK_MEMBER_API_SIGNING_SECRET
  ) return "invalid_config";
  return key;
}

/** Purpose: require both an independent archive bearer and explicitly approved guild scope. */
export function resolveFwaWarArchiveConfigFromEnv(
  env: NodeJS.ProcessEnv,
  generalKeys: readonly string[],
): { key: string; guildIds: string[] } | null | "invalid_config" {
  const key = env.DUSK_API_FWA_ARCHIVE_READ_KEY;
  const rawScope = env.DUSK_API_FWA_ARCHIVE_GUILD_IDS;
  if (key === undefined && rawScope === undefined) return null;
  const guildIds = (rawScope ?? "").split(",").map((part) => part.trim());
  if (
    !key || !DEDICATED_CREDENTIAL.test(key) || !validArchiveGuildScope(guildIds) ||
    generalKeys.includes(key) || key === env.DUSK_MEMBER_API_KEY ||
    key === env.DUSK_MEMBER_API_SIGNING_SECRET || key === env.DUSK_API_BLACKLIST_READ_KEY
  ) return "invalid_config";
  return { key, guildIds };
}

/** Purpose: compare credentials as fixed-length digests so timing does not reveal key content. */
function digest(value: string): Uint8Array {
  return new Uint8Array(createHash("sha256").update(value, "utf8").digest());
}

/** Purpose: bound events per fixed window with constant memory. */
function createWindowCounter(limit: number, now: () => Date) {
  let windowStart = 0;
  let used = 0;
  /** Purpose: consume one slot, or return the seconds to wait when the window is full. */
  return (): number | null => {
    const nowMs = now().getTime();
    if (nowMs - windowStart >= RATE_WINDOW_MS) {
      windowStart = nowMs;
      used = 0;
    }
    if (used >= limit) return Math.max(1, Math.ceil((windowStart + RATE_WINDOW_MS - nowMs) / 1000));
    used += 1;
    return null;
  };
}

/** Purpose: emit one privacy-safe record per request: no credential, query, address or payload. */
function recordRequestTelemetry(entry: DuskApiRequestLog): void {
  const unavailable = entry.unavailableSources?.join(",");
  const line = `[dusk-api] event=request request_id=${entry.requestId} route=${entry.route} status=${entry.status} code=${entry.code} duration_ms=${entry.durationMs}` +
    (unavailable ? ` unavailable_sources=${unavailable}` : "");
  if (entry.status >= 500 || unavailable) dozzleLog.warn(line);
  else dozzleLog.debug(line);
  TelemetryIngestService.getInstance().recordApiTiming({
    namespace: "dusk_api",
    operation: entry.route,
    source: "api",
    status: entry.status < 400 && !unavailable ? "success" : "failure",
    errorCode: entry.code === "ok" ? unavailable ?? null : entry.code,
    timeout: entry.code === "timeout",
    durationMs: entry.durationMs,
  });
}

/** What one application request is counted against; empty for every other caller. */
type ApplicationUsage = { applicationId?: string; credentialId?: string; guildIds?: string[] };

/** Purpose: write the stable error envelope shared by every failure path. */
function errorBody(code: ApiErrorCode, message: string, requestId: string): string {
  return `${JSON.stringify({ error: { code, message, requestId } })}\n`;
}

/** Purpose: build the authenticated, bounded, read-only request handler for `/api/v1/`. */
export function createDuskApiHandler(dependencies: DuskApiDependencies) {
  const limits = { ...DUSK_API_DEFAULT_LIMITS, ...dependencies.limits };
  const now = dependencies.now ?? (() => new Date());
  const record = dependencies.recordRequest ?? recordRequestTelemetry;
  const keyDigests = dependencies.keys.map(digest);
  const keyCounters = keyDigests.map(() => createWindowCounter(limits.requestsPerMinute, now));
  const failedAuthCounter = createWindowCounter(limits.failedAuthPerMinute, now);
  const memberContext = dependencies.memberContext;
  const blacklistRegistryKeyDigest = dependencies.blacklistRegistryKey
    ? digest(dependencies.blacklistRegistryKey)
    : null;
  const blacklistRegistryRateLimit = createWindowCounter(limits.requestsPerMinute, now);
  const blacklistRegistryFailedAuth = createWindowCounter(limits.failedAuthPerMinute, now);
  const memberAuthorization = memberContext && !dependencies.keys.includes(memberContext.config.key) ? {
    keyDigest: digest(memberContext.config.key),
    rateLimit: createWindowCounter(limits.requestsPerMinute, now),
    verifyIdentity: createMemberIdentityVerifier(memberContext.config),
  } : undefined;
  const archive = dependencies.fwaWarArchive;
  const archiveAuthorization = archive && validArchiveGuildScope(archive.guildIds) &&
    DEDICATED_CREDENTIAL.test(archive.key) && !dependencies.keys.includes(archive.key) &&
    archive.key !== dependencies.blacklistRegistryKey && archive.key !== memberContext?.config.key &&
    archive.key !== memberContext?.config.signingSecret
    ? { keyDigest: digest(archive.key), guildIds: [...archive.guildIds] }
    : null;
  const archiveRateLimit = createWindowCounter(limits.requestsPerMinute, now);
  const archiveFailedAuth = createWindowCounter(limits.failedAuthPerMinute, now);
  const dataSlots = { inFlight: 0, max: limits.maxConcurrent };
  // Unproven application credentials get their own slots, so a flood of them cannot crowd out data reads.
  const applicationAuthSlots = { inFlight: 0, max: 4 };

  // The registry is fixed for the life of the process, so the directory is built once.
  let commandsCache: Promise<CommandsResponse> | null = null;
  /** Purpose: reuse the built command directory, retrying only after a failed build. */
  const loadCommands = (): Promise<CommandsResponse> => {
    commandsCache ??= buildCommandsResponse(dependencies.commands).catch((error) => {
      commandsCache = null;
      throw error;
    });
    return commandsCache;
  };

  const routes = {
    "/api/v1/commands": {
      name: "commands" as const,
      /** Purpose: validate the request and return the deferred command directory read. */
      prepare(params: URLSearchParams): () => Promise<unknown> {
        if ([...params.keys()].length > 0) {
          throw new ApiError(400, "invalid_request", "This endpoint takes no query parameters.");
        }
        return loadCommands;
      },
    },
    "/api/v1/clans": {
      name: "clans" as const,
      /** Purpose: validate filters before any database work is scheduled. */
      prepare(params: URLSearchParams): () => Promise<unknown> {
        const at = now();
        const query = parseClanDirectoryQuery(params, at);
        return () => readOrUnavailable(
          "clans_read_failed",
          "Clan data is temporarily unavailable.",
          () => buildClanDirectoryResponse(query, at),
        );
      },
    },
    "/api/v1/fwa/layouts": {
      name: "fwa_layouts" as const,
      /** Purpose: validate filters before any database work is scheduled. */
      prepare(params: URLSearchParams): () => Promise<unknown> {
        const query = parseFwaLayoutsQuery(params);
        return async () => {
          try {
            return await buildFwaLayoutsResponse(query, dependencies.layoutsReader, now());
          } catch (error) {
            // Log the error class only: database messages can include connection details.
            const kind = (error as { code?: string })?.code ?? (error as Error)?.name ?? "unknown";
            dozzleLog.error(`[dusk-api] event=layouts_read_failed error=${kind}`);
            throw new ApiError(503, "data_unavailable", "Layout data is temporarily unavailable.");
          }
        };
      },
    },
  };

  /** Purpose: run a database read, reporting failure by error class only. */
  async function readOrUnavailable<T>(event: string, message: string, read: () => Promise<T>): Promise<T> {
    try {
      return await read();
    } catch (error) {
      if (error instanceof ApiError) throw error;
      // Database messages can include connection details.
      const kind = (error as { code?: string })?.code ?? (error as Error)?.name ?? "unknown";
      dozzleLog.error(`[dusk-api] event=${event} error=${kind}`);
      throw new ApiError(503, "data_unavailable", message);
    }
  }

  /** Purpose: serve a restricted route only after a fresh check of a role approved for that data. */
  async function readForApprovedMember(route: MemberRestrictedRoute, params: URLSearchParams, userId: string) {
    const { config, readers, rosterRoleIds = [], cwlRoleIds = [], weightHealthRoleIds = [] } = memberContext!;
    const cwl = route.disclosure === "cwl";
    const roleIds = route.disclosure === "cwl" ? cwlRoleIds
      : route.disclosure === "fwa_weight_health" ? weightHealthRoleIds : rosterRoleIds;
    const read = route.prepare(params, config.guildId);
    return runBounded(async () => {
      const membership = await readMembership(readers.client, {
        guildId: config.guildId, userId, roleIds, now,
      }).catch(() => null);
      if (!membership || membership.status === "unavailable") {
        throw new ApiError(503, "data_unavailable", "Membership could not be verified.");
      }
      if (membership.status !== "member" || membership.roles.length === 0) {
        throw new ApiError(403, "forbidden", `This member may not read ${cwl ? "CWL data" : route.disclosure === "fwa_weight_health" ? "FWA weight health" : "rosters"}.`);
      }
      return readOrUnavailable(
        cwl ? "cwl_read_failed" : route.disclosure === "fwa_weight_health" ? "weight_health_read_failed" : "roster_read_failed",
        `${cwl ? "CWL" : route.disclosure === "fwa_weight_health" ? "FWA weight health" : "Roster"} data is temporarily unavailable.`,
        () => read(now()),
      );
    });
  }

  /** Purpose: cap rejected authentications without sharing the valid caller's allowance. */
  function rejectAuthentication(): never {
    enforceRateLimit(failedAuthCounter());
    throw new ApiError(401, "unauthorized", "Valid credentials for this endpoint are required.", {
      "WWW-Authenticate": "Bearer",
    });
  }

  /** Purpose: apply the caller's fixed-window allowance. */
  function enforceRateLimit(retryAfter: number | null): void {
    if (retryAfter !== null) {
      throw new ApiError(429, "rate_limited", "Too many requests.", {
        "Retry-After": String(retryAfter),
      });
    }
  }

  /** Purpose: enforce that general and member credentials are accepted only for their own routes. */
  function authorize(request: IncomingMessage, isMemberRoute: boolean): void {
    const match = /^Bearer ([\x21-\x7e]+)$/i.exec(request.headers.authorization ?? "");
    const presented = match ? digest(match[1]) : null;
    if (isMemberRoute && memberAuthorization) {
      if (
        request.headersDistinct.authorization?.length !== 1 ||
        !presented || !timingSafeEqual(memberAuthorization.keyDigest, presented)
      ) rejectAuthentication();
      enforceRateLimit(memberAuthorization.rateLimit());
      return;
    }

    const keyIndex = presented
      ? keyDigests.findIndex((expected) => timingSafeEqual(expected, presented))
      : -1;
    if (keyIndex < 0) {
      // A separate bucket, so bad credentials cannot exhaust a valid caller's allowance.
      enforceRateLimit(failedAuthCounter());
      throw new ApiError(401, "unauthorized", "A valid service credential is required.", {
        "WWW-Authenticate": "Bearer",
      });
    }
    enforceRateLimit(keyCounters[keyIndex]());
  }

  /** Purpose: authorize this one browser-facing route without accepting any other API credential. */
  function authorizeBlacklistRegistry(request: IncomingMessage): void {
    const match = /^Bearer ([\x21-\x7e]+)$/i.exec(request.headers.authorization ?? "");
    const presented = match ? digest(match[1]) : null;
    if (
      request.headersDistinct.authorization?.length !== 1 ||
      !blacklistRegistryKeyDigest || !presented ||
      !timingSafeEqual(blacklistRegistryKeyDigest, presented)
    ) {
      enforceRateLimit(blacklistRegistryFailedAuth());
      throw new ApiError(401, "unauthorized", "A valid registry credential is required.", {
        "WWW-Authenticate": "Bearer",
      });
    }
    enforceRateLimit(blacklistRegistryRateLimit());
  }

  /** Purpose: run one read under the concurrency cap and response deadline. */
  async function runBounded<T>(work: () => Promise<T>, slots = dataSlots): Promise<T> {
    if (slots.inFlight >= slots.max) {
      throw new ApiError(503, "overloaded", "The API is busy. Retry shortly.", {
        "Retry-After": "1",
      });
    }
    slots.inFlight += 1;
    // The slot is held until the work settles, even after a timeout, so slow reads cannot pile up.
    const running = Promise.resolve().then(work).finally(() => {
      slots.inFlight -= 1;
    });
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        running,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(
            () => reject(new ApiError(504, "timeout", "The request took too long.")),
            limits.handlerTimeoutMs,
          );
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  const applications = dependencies.applications;

  /** Purpose: identify an approved application, then apply its own allowance. */
  async function authenticateApplication(
    gate: ApiAccessGate, token: string, usage: ApplicationUsage,
  ): Promise<ApiPrincipal> {
    const result = await runBounded(() => readOrUnavailable(
      "application_auth_failed", "Access could not be checked.", () => gate.authenticate(token),
    ), applicationAuthSlots);
    if (!result.ok) {
      usage.applicationId = result.applicationId;
      usage.credentialId = result.credentialId;
      enforceRateLimit(archiveFailedAuth());
      throw new ApiError(401, "unauthorized", "A valid FWA archive credential is required.", { "WWW-Authenticate": "Bearer" });
    }
    usage.applicationId = result.principal.applicationId;
    usage.credentialId = result.principal.credentialId;
    enforceRateLimit(await readOrUnavailable(
      "application_quota_failed", "Access could not be checked.", () => gate.consume(result.principal),
    ));
    return result.principal;
  }

  return async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const startedAt = Date.now();
    const requestId = randomUUID();
    let route: DuskApiRequestLog["route"] = "unmatched";
    let status = 200;
    let code: DuskApiRequestLog["code"] = "ok";
    const unavailableSources: NonNullable<DuskApiRequestLog["unavailableSources"]> = [];
    let body: string;
    const usage: ApplicationUsage = {};
    response.setHeader("Content-Type", "application/json; charset=utf-8");
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("X-Request-Id", requestId);

    try {
      const target = request.url ?? "";
      if (target.length > limits.maxUrlLength) {
        throw new ApiError(414, "uri_too_long", "The request URL is too long.");
      }
      const hasBody =
        request.headers["transfer-encoding"] !== undefined ||
        Number(request.headers["content-length"] ?? 0) > 0;
      if (hasBody) {
        response.setHeader("Connection", "close");
        throw new ApiError(413, "payload_too_large", "Request bodies are not accepted.");
      }
      const pathname = target.split("?")[0];
      const archiveDetail = FWA_WAR_ARCHIVE_DETAIL_PATH.exec(pathname);
      if (pathname === FWA_WAR_ARCHIVE_PATH || archiveDetail) {
        route = archiveDetail ? "fwa_war_roster" : "fwa_wars";
        const match = /^Bearer ([\x21-\x7e]+)$/i.exec(request.headers.authorization ?? "");
        const presented = match ? digest(match[1]) : null;
        const single = request.headersDistinct.authorization?.length === 1;
        const dedicated = Boolean(archiveAuthorization && presented && single &&
          timingSafeEqual(archiveAuthorization.keyDigest, presented));
        let principal: ApiPrincipal | null = null;
        if (!dedicated && applications && match && single && applications.looksLikeApplicationToken(match[1])) {
          principal = await authenticateApplication(applications, match[1], usage);
        } else if (!dedicated) {
          enforceRateLimit(archiveFailedAuth());
          throw new ApiError(401, "unauthorized", "A valid FWA archive credential is required.", {
            "WWW-Authenticate": "Bearer",
          });
        } else {
          enforceRateLimit(archiveRateLimit());
        }
        if (request.method !== "GET") {
          throw new ApiError(405, "method_not_allowed", "Only GET is supported.", { Allow: "GET" });
        }
        const params = new URLSearchParams(target.slice(pathname.length));
        let guildIds: string[];
        if (principal) {
          const approved = principal;
          guildIds = await runBounded(() => readOrUnavailable(
            "application_authorize_failed", "Access could not be checked.",
            () => applications!.authorize(approved, FWA_ARCHIVE_SCOPE),
          ));
          usage.guildIds = guildIds;
        } else {
          guildIds = archiveAuthorization!.guildIds.filter(id => platformGuildAccess.allows(id));
          if (!guildIds.length) throw new ApiError(403, "forbidden", "Guild access unavailable.");
        }
        const reader = principal ? dependencies.applicationArchiveReader ?? archive?.reader : archive?.reader;
        const input = { guildIds, asOf: now() };
        const read = (work: () => Promise<unknown>) => runBounded(() => readOrUnavailable(
          "fwa_archive_read_failed", "FWA archive data is temporarily unavailable.", work,
        ));
        if (archiveDetail) {
          assertQueryParams(params, []);
          body = `${JSON.stringify(await read(() => buildFwaWarArchiveRoster(input, archiveDetail[1], reader)))}\n`;
        } else {
          const query = parseFwaWarArchiveListQuery(params);
          body = `${JSON.stringify(await read(() => buildFwaWarArchiveList(input, query, reader)))}\n`;
        }
      } else if (pathname === BLACKLIST_REGISTRY_PATH) {
        route = "blacklist_clans";
        authorizeBlacklistRegistry(request);
        if (request.method !== "GET") {
          throw new ApiError(405, "method_not_allowed", "Only GET is supported.", { Allow: "GET" });
        }
        const url = new URL(`http://localhost${target}`);
        if ([...url.searchParams.keys()].length > 0) {
          throw new ApiError(400, "invalid_request", "This endpoint takes no query parameters.");
        }
        body = `${JSON.stringify(await runBounded(() => buildBlacklistRegistryResponse(
          now,
          dependencies.blacklistRegistryReader,
        )))}\n`;
      } else if (pathname === PUBLIC_CHANGELOG_PATH) {
        route = "changelog";
        if (request.method !== "GET") throw new ApiError(405, "method_not_allowed", "Only GET is supported.", { Allow: "GET" });
        const url = new URL(`http://localhost${target}`);
        if ([...url.searchParams.keys()].length > 0) throw new ApiError(400, "invalid_request", "This endpoint takes no query parameters.");
        const origin = request.headers.origin;
        if (origin === "https://duskhq.xyz") {
          response.setHeader("Access-Control-Allow-Origin", origin);
          response.setHeader("Vary", "Origin");
        }
        response.setHeader("Cache-Control", "public, max-age=300");
        body = `${JSON.stringify(await runBounded(() => buildPublicChangelogResponse(dependencies.publicChangelogReader ?? readPublicChangelog)))}\n`;
      } else {
        const isMemberRoute = pathname === MEMBER_CONTEXT_PATH;
        const restrictedRoute =
          (memberContext?.rosterRoleIds?.length ? matchRosterRoute(pathname) : null) ??
          (memberContext?.cwlRoleIds?.length ? matchCwlRoute(pathname) : null) ??
          (memberContext?.weightHealthRoleIds?.length ? matchFwaWeightHealthRoute(pathname) : null);
        if (isMemberRoute) route = "members_me";
        if (restrictedRoute) route = restrictedRoute.name;
        authorize(request, isMemberRoute || restrictedRoute !== null);
        if ((isMemberRoute || restrictedRoute) && memberContext && memberAuthorization) {
          if (request.method !== "GET") {
            throw new ApiError(405, "method_not_allowed", "Only GET is supported.", { Allow: "GET" });
          }
          const tokens = request.headersDistinct[MEMBER_IDENTITY_HEADER.toLowerCase()];
          const userId = memberAuthorization.verifyIdentity(
            tokens?.length === 1 ? tokens[0] : undefined,
            now(),
            restrictedRoute?.disclosure === "fwa_weight_health" ? FWA_WEIGHT_HEALTH_IDENTITY_SCOPE : restrictedRoute ? ROSTER_IDENTITY_SCOPE : undefined,
          );
          if (!userId) rejectAuthentication();
          if (!platformGuildAccess.allows(memberContext.config.guildId)) {
            throw new ApiError(403, "forbidden", "Guild access unavailable.");
          }
          if (restrictedRoute) {
            const params = new URLSearchParams(target.slice(pathname.length));
            body = `${JSON.stringify(await readForApprovedMember(restrictedRoute, params, userId))}\n`;
          } else {
            const cursor = createMemberCursor(memberContext.config, userId);
            const after = cursor.decode(target);
            const result = await runBounded(() => buildMemberContextResponse({
              guildId: memberContext.config.guildId,
              roleIds: memberContext.config.roleIds,
              userId,
              now,
              after,
              encodeCursor: cursor.encode,
            }, memberContext.readers));
            if (result.discord.status === "unavailable") unavailableSources.push("discord");
            if (result.links.status === "unavailable") unavailableSources.push("links");
            else if (result.links.profilesStatus === "unavailable") unavailableSources.push("profiles");
            body = `${JSON.stringify(result)}\n`;
          }
        } else {
          if (!target.startsWith("/")) {
            throw new ApiError(400, "invalid_request", "The request target must be a path.");
          }
          const url = new URL(`http://localhost${target}`);
          const matched = Object.prototype.hasOwnProperty.call(routes, url.pathname)
            ? routes[url.pathname as keyof typeof routes]
            : null;
          if (!matched) throw new ApiError(404, "not_found", "Unknown API route.");
          route = matched.name;
          if (request.method !== "GET") {
            throw new ApiError(405, "method_not_allowed", "Only GET is supported.", { Allow: "GET" });
          }
          body = `${JSON.stringify(await runBounded(matched.prepare(url.searchParams)))}\n`;
        }
      }
    } catch (error) {
      const failure =
        error instanceof ApiError
          ? error
          : new ApiError(500, "internal_error", "The request could not be completed.");
      if (!(error instanceof ApiError)) {
        dozzleLog.error(`[dusk-api] event=request_failed request_id=${requestId} route=${route}`);
      }
      status = failure.status;
      code = failure.code;
      for (const [name, value] of Object.entries(failure.headers)) response.setHeader(name, value);
      body = errorBody(failure.code, failure.message, requestId);
    }

    response.statusCode = status;
    response.end(body);
    try {
      record({
        requestId, route, status, code, durationMs: Date.now() - startedAt,
        ...(unavailableSources.length > 0 ? { unavailableSources } : {}),
      });
      if (applications && usage.applicationId) {
        applications.record({
          applicationId: usage.applicationId, credentialId: usage.credentialId, operation: route,
          scope: FWA_ARCHIVE_SCOPE, guildIds: usage.guildIds, status, durationMs: Date.now() - startedAt, requestId,
        });
      }
    } catch {
      // Telemetry must never affect a response.
    }
  };
}

/** Purpose: stop accepting connections and resolve once requests already in progress finish. */
export function closeDuskApiServer(server: http.Server): Promise<void> {
  return new Promise((resolve) => {
    // The callback's only error is "not listening", which is already the wanted state.
    server.close(() => resolve());
    server.closeIdleConnections();
  });
}

/** Purpose: answer requests Node rejects before routing with the same JSON error envelope. */
function handleClientError(error: NodeJS.ErrnoException, socket: Duplex): void {
  if (error.code === "ECONNRESET" || !socket.writable) {
    socket.destroy();
    return;
  }
  const [statusLine, code, message]: [string, ApiErrorCode, string] =
    error.code === "HPE_HEADER_OVERFLOW"
      ? ["431 Request Header Fields Too Large", "headers_too_large", "Request headers are too large."]
      : error.code === "ERR_HTTP_REQUEST_TIMEOUT"
        ? ["408 Request Timeout", "timeout", "The request took too long."]
        : ["400 Bad Request", "invalid_request", "Malformed HTTP request."];
  const requestId = randomUUID();
  const body = errorBody(code, message, requestId);
  socket.end(
    `HTTP/1.1 ${statusLine}\r\nContent-Type: application/json; charset=utf-8\r\nCache-Control: no-store\r\nX-Request-Id: ${requestId}\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
  );
}

/** Purpose: create the API's own HTTP server with socket-level size, time and connection bounds. */
export function createDuskApiServer(dependencies: DuskApiDependencies): http.Server {
  const handler = createDuskApiHandler(dependencies);
  const server = http.createServer({ maxHeaderSize: MAX_HEADER_BYTES }, (request, response) => {
    void handler(request, response).catch(() => response.destroy());
  });
  server.headersTimeout = 5_000;
  server.requestTimeout = 10_000;
  server.keepAliveTimeout = 5_000;
  server.maxConnections = MAX_CONNECTIONS;
  server.on("clientError", handleClientError);
  return server;
}

/**
 * Purpose: start the API listener when configured, in the active runtime only. A mirror does not
 * receive the layout tables, so it has no authoritative data to serve. A disabled, misconfigured or
 * unbindable API is skipped; it never stops the bot or touches the healthcheck listener.
 */
export function startDuskApiServer(
  env: NodeJS.ProcessEnv,
  commands: readonly Command[],
  client?: Client,
): http.Server | null {
  const config = resolveDuskApiConfigFromEnv(env);
  if (!config.enabled) return null;
  if (isMirrorPollingMode(env)) {
    dozzleLog.warn("[dusk-api] event=not_started reason=mirror_mode");
    return null;
  }
  if (config.problem) {
    dozzleLog.error(`[dusk-api] event=not_started reason=${config.problem}`);
    return null;
  }

  const memberConfig = resolveMemberApiConfig(env, config.keys);
  if (memberConfig === "invalid_config" || (memberConfig && !client)) {
    dozzleLog.warn("[dusk-api] event=member_context_disabled reason=invalid_config");
  }
  /** Purpose: read one disclosure allowlist, reporting a bad value without its content. */
  const roleIdsFor = (
    name: "DUSK_API_ROSTER_ROLE_IDS" | "DUSK_API_CWL_ROLE_IDS" | "DUSK_API_WEIGHT_HEALTH_ROLE_IDS",
    disabledEvent: "roster_access_disabled" | "cwl_access_disabled" | "weight_health_access_disabled",
    guildId: string,
  ): readonly string[] | undefined => {
    const roleIds = resolveDisclosureRoleIds(env, name, guildId);
    if (roleIds !== "invalid_config") return roleIds ?? undefined;
    dozzleLog.warn(`[dusk-api] event=${disabledEvent} reason=invalid_config`);
    return undefined;
  };
  const memberContext = memberConfig && memberConfig !== "invalid_config" && client
    ? {
        config: memberConfig,
        readers: { client },
        rosterRoleIds: roleIdsFor("DUSK_API_ROSTER_ROLE_IDS", "roster_access_disabled", memberConfig.guildId),
        cwlRoleIds: roleIdsFor("DUSK_API_CWL_ROLE_IDS", "cwl_access_disabled", memberConfig.guildId),
        weightHealthRoleIds: roleIdsFor("DUSK_API_WEIGHT_HEALTH_ROLE_IDS", "weight_health_access_disabled", memberConfig.guildId),
      }
    : undefined;
  const blacklistRegistryKey = resolveBlacklistRegistryCredentialFromEnv(env, config.keys);
  if (blacklistRegistryKey === "invalid_config") {
    dozzleLog.warn("[dusk-api] event=blacklist_registry_disabled reason=invalid_config");
  }
  const archiveConfig = resolveFwaWarArchiveConfigFromEnv(env, config.keys);
  if (archiveConfig === "invalid_config") {
    dozzleLog.warn("[dusk-api] event=fwa_archive_disabled reason=invalid_config");
  }
  const applications = duskApiApplicationsEnabled(env) ? new ApiAccessGate({
    notify: client ? async (userId, content) => (await client.users.fetch(userId)).send({ content, allowedMentions: { parse: [] } }) : undefined,
    platformOwnerId: () => env.DUSK_PLATFORM_OWNER_ID,
  }) : undefined;
  applications?.start();
  const server = createDuskApiServer({
    applications,
    keys: config.keys,
    fwaWarArchive: archiveConfig === "invalid_config" ? undefined : archiveConfig ?? undefined,
    publicChangelogReader: readPublicChangelog,
    commands,
    memberContext,
    blacklistRegistryKey: blacklistRegistryKey === "invalid_config" ? undefined : blacklistRegistryKey ?? undefined,
  });
  server.on("error", (error: NodeJS.ErrnoException) => {
    dozzleLog.error(`[dusk-api] event=listener_error code=${error.code ?? "unknown"}`);
  });
  runtimeLifecycle.onIntakeClose("dusk_api", () => closeDuskApiServer(server));
  server.listen(config.port, config.host, () => {
    const address = server.address() as AddressInfo;
    dozzleLog.info(
      `[dusk-api] event=listening host=${address.address} port=${address.port} key_count=${config.keys.length}`,
    );
  });
  return server;
}
