import { readFileSync } from "node:fs";
import http from "node:http";
import { AddressInfo, connect } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Commands } from "../src/Commands";
import {
  getAdminDefaultTargetsForCommand,
  getFwaLeaderDefaultTargetsForCommand,
} from "../src/commands/Help";
import { buildCommandsResponse } from "../src/services/api/commandsResource";
import {
  createDuskApiServer,
  DuskApiDependencies,
  DuskApiRequestLog,
  resolveDuskApiConfigFromEnv,
  resolveBlacklistRegistryCredentialFromEnv,
  startDuskApiServer,
} from "../src/services/api/DuskApiServer";
import { FwaLayoutService } from "../src/services/FwaLayoutService";
import { TelemetryIngestService } from "../src/services/telemetry/ingest";

const KEY = "synthetic-test-key-0123456789abcdef";
const SECOND_KEY = "synthetic-test-key-fedcba9876543210";
const BLACKLIST_KEY = "B".repeat(43);
const NOW = new Date("2026-12-11T00:00:00.000Z");
const PRIVATE_ID = "123456789012345678";
const spec = JSON.parse(readFileSync(join(process.cwd(), "docs", "api", "openapi.json"), "utf8"));

/** Purpose: build a synthetic Clash layout link. */
function layoutLink(townhall: number, tail = "SYNTHETIC"): string {
  return `https://link.clashofclans.com/en?action=OpenLayout&id=TH${townhall}%3AWB%3A${tail}`;
}

/** Purpose: build one stored designation carrying every private column a real row has. */
function layoutRow(townhall: number, type: string, record: Record<string, unknown> | null = {}) {
  return {
    Townhall: townhall,
    Type: type,
    LayoutLink: layoutLink(townhall, "LEGACY"),
    ImageUrl: null,
    LastUpdated: NOW,
    layoutId: "private-layout-row-id",
    layoutRecord: record && {
      id: "private-layout-record-id",
      layoutLink: layoutLink(townhall),
      title: null,
      description: null,
      imageUrl: null,
      postedByDiscordUserId: PRIVATE_ID,
      discordGuildId: PRIVATE_ID,
      discordChannelId: PRIVATE_ID,
      discordMessageId: PRIVATE_ID,
      submittedAt: new Date("2026-12-01T00:00:00.000Z"),
      lastConfirmedAt: null,
      lastConfirmedByDiscordUserId: PRIVATE_ID,
      createdAt: NOW,
      updatedAt: NOW,
      ...record,
    },
  };
}

/** Purpose: run the real service query against synthetic rows that honor `where` and `take`. */
function reader(rows: { Townhall: number; Type: string }[]) {
  /** Purpose: apply the two filters the service is allowed to send. */
  const matching = (where: { Type?: string; Townhall?: number }) =>
    rows.filter(
      (row) =>
        (where.Type === undefined || row.Type === where.Type) &&
        (where.Townhall === undefined || row.Townhall === where.Townhall),
    );
  const db = {
    fwaLayouts: {
      findMany: vi.fn(async (args: any) => matching(args.where).slice(0, args.take)),
      count: vi.fn(async (args: any) => matching(args.where).length),
    },
  };
  const service = new FwaLayoutService({ db: db as never });
  return {
    db,
    listCanonicalPage: vi.fn((input: Parameters<FwaLayoutService["listCanonicalPage"]>[0]) =>
      service.listCanonicalPage(input),
    ),
  };
}

const servers: http.Server[] = [];
afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        }),
    ),
  );
});

/** Purpose: serve the real API on an ephemeral loopback port. */
async function serve(overrides: Partial<DuskApiDependencies> = {}) {
  const logs: DuskApiRequestLog[] = [];
  const server = createDuskApiServer({
    keys: [KEY],
    commands: Commands,
    layoutsReader: reader([]),
    now: () => NOW,
    recordRequest: (entry) => logs.push(entry),
    ...overrides,
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return { logs, port };
}

type Reply = { status: number; headers: http.IncomingHttpHeaders; body: any; text: string };

/** Purpose: perform one real HTTP request and parse its JSON reply. */
function call(
  port: number,
  path: string,
  options: { method?: string; key?: string | null; headers?: Record<string, string>; body?: string } = {},
): Promise<Reply> {
  const key = options.key === undefined ? KEY : options.key;
  return new Promise((resolve, reject) => {
    const request = http.request(
      {
        host: "127.0.0.1",
        port,
        path,
        method: options.method ?? "GET",
        agent: false,
        headers: {
          ...(key === null ? {} : { Authorization: `Bearer ${key}` }),
          ...(options.body ? { "Content-Length": String(Buffer.byteLength(options.body)) } : {}),
          ...options.headers,
        },
      },
      (response) => {
        let text = "";
        response.setEncoding("utf8");
        response.on("data", (chunk) => (text += chunk));
        response.on("end", () =>
          resolve({
            status: response.statusCode ?? 0,
            headers: response.headers,
            body: JSON.parse(text),
            text,
          }),
        );
      },
    );
    request.on("error", reject);
    request.end(options.body);
  });
}

/** Purpose: check a payload against the subset of JSON Schema used by openapi.json. */
function schemaErrors(value: unknown, schema: any, path = "$"): string[] {
  if (schema.$ref) {
    return schemaErrors(value, spec.components.schemas[schema.$ref.split("/").pop()], path);
  }
  if ("const" in schema) return value === schema.const ? [] : [`${path}: not ${schema.const}`];
  const actual = value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
  const allowed: string[] = [schema.type].flat();
  const matches = allowed.some((type) =>
    type === "integer" ? Number.isInteger(value) : type === actual,
  );
  if (!matches) return [`${path}: ${actual} is not ${allowed.join("|")}`];
  if (schema.enum && !schema.enum.includes(value)) return [`${path}: ${String(value)} not in enum`];
  if (actual === "array") {
    return (value as unknown[]).flatMap((item, i) => schemaErrors(item, schema.items, `${path}[${i}]`));
  }
  if (actual !== "object") return [];
  const record = value as Record<string, unknown>;
  return [
    ...(schema.required ?? [])
      .filter((name: string) => !(name in record))
      .map((name: string) => `${path}.${name}: missing`),
    ...Object.entries(record).flatMap(([name, child]) =>
      schema.properties?.[name]
        ? schemaErrors(child, schema.properties[name], `${path}.${name}`)
        : [`${path}.${name}: undocumented`],
    ),
  ];
}

/** Purpose: assert one reply is the documented error envelope with matching request ID. */
function expectError(reply: Reply, status: number, code: string): void {
  expect(reply.status).toBe(status);
  expect(schemaErrors(reply.body, spec.components.schemas.Error)).toEqual([]);
  expect(reply.body.error.code).toBe(code);
  expect(reply.body.error.requestId).toBe(reply.headers["x-request-id"]);
}

describe("Dusk API configuration and runtime gates", () => {
  it("is disabled unless explicitly enabled", () => {
    expect(resolveDuskApiConfigFromEnv({}).enabled).toBe(false);
    expect(resolveDuskApiConfigFromEnv({ DUSK_API_ENABLED: "maybe" }).enabled).toBe(false);
    expect(startDuskApiServer({ DUSK_API_KEYS: KEY }, Commands)).toBeNull();
  });

  it("binds to loopback on its own port and ignores healthcheck settings", () => {
    expect(
      resolveDuskApiConfigFromEnv({
        DUSK_API_ENABLED: "true",
        DUSK_API_KEYS: KEY,
        HEALTHCHECK_HOST: "0.0.0.0",
        HEALTHCHECK_PORT: "9999",
      }),
    ).toEqual({ enabled: true, host: "127.0.0.1", port: 8081, keys: [KEY], problem: null });
  });

  it.each([
    [{}, "missing_key"],
    [{ DUSK_API_KEYS: "short" }, "weak_key"],
    [{ DUSK_API_KEYS: `${KEY},short` }, "weak_key"],
    [{ DUSK_API_KEYS: [KEY, KEY, KEY, KEY, KEY].join(",") }, "too_many_keys"],
    [{ DUSK_API_KEYS: KEY, DUSK_API_PORT: "nope" }, "invalid_port"],
  ])("refuses to start when misconfigured: %o", (env, problem) => {
    const full = { DUSK_API_ENABLED: "true", ...env };
    expect(resolveDuskApiConfigFromEnv(full).problem).toBe(problem);
    expect(startDuskApiServer(full, Commands)).toBeNull();
  });

  it.each(["mirror", " Mirror "])("does not listen in a mirror runtime (%j)", (mode) => {
    expect(
      startDuskApiServer(
        { DUSK_API_ENABLED: "true", DUSK_API_KEYS: KEY, POLLING_MODE: mode },
        Commands,
      ),
    ).toBeNull();
  });

  it.each([undefined, "active"])("listens in the active runtime (POLLING_MODE=%s)", async (mode) => {
    // Reserve a free port, then release it for the API to bind.
    const probe = http.createServer();
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
    const port = (probe.address() as AddressInfo).port;
    await new Promise((resolve) => probe.close(resolve));

    const server = startDuskApiServer({
      DUSK_API_ENABLED: "true",
      DUSK_API_KEYS: KEY,
      DUSK_API_PORT: String(port),
      POLLING_MODE: mode,
    }, Commands);
    expect(server).not.toBeNull();
    servers.push(server!);
    await new Promise((resolve) => server!.once("listening", resolve));
    expect(server!.listening).toBe(true);
  });

  it("survives a port that is already taken", async () => {
    const { port } = await serve();
    const server = startDuskApiServer({
      DUSK_API_ENABLED: "true",
      DUSK_API_KEYS: KEY,
      DUSK_API_PORT: String(port),
    }, Commands);
    expect(server).not.toBeNull();
    await new Promise((resolve) => server!.once("error", resolve));
    expect(server!.listening).toBe(false);
  });
});

describe("Dusk API authentication", () => {
  it.each([
    ["no header", { key: null }],
    ["wrong key", { key: SECOND_KEY }],
    ["key prefix", { key: KEY.slice(0, -1) }],
    ["basic scheme", { key: null, headers: { Authorization: `Basic ${KEY}` } }],
  ])("rejects %s on known and unknown routes", async (_label, options) => {
    const layoutsReader = reader([]);
    const { port } = await serve({ layoutsReader });
    for (const path of ["/api/v1/commands", "/api/v1/fwa/layouts", "/nope"]) {
      const reply = await call(port, path, options);
      expectError(reply, 401, "unauthorized");
      expect(reply.headers["www-authenticate"]).toBe("Bearer");
    }
    expect(layoutsReader.listCanonicalPage).not.toHaveBeenCalled();
  });

  it("does not accept a key passed in the query string", async () => {
    const { port } = await serve();
    expectError(await call(port, `/api/v1/commands?key=${KEY}`, { key: null }), 401, "unauthorized");
  });

  it("accepts every configured key and stops accepting a removed one", async () => {
    const both = await serve({ keys: [KEY, SECOND_KEY] });
    expect((await call(both.port, "/api/v1/fwa/layouts", { key: SECOND_KEY })).status).toBe(200);
    const revoked = await serve({ keys: [KEY] });
    expect((await call(revoked.port, "/api/v1/fwa/layouts", { key: SECOND_KEY })).status).toBe(401);
  });

  it("isolates the blacklist browser credential to its exact route", async () => {
    const memberKey = "M".repeat(43);
    const memberSecret = "S".repeat(43);
    const { port } = await serve({
      blacklistRegistryKey: BLACKLIST_KEY,
      blacklistRegistryReader: { listSnapshotRows: async () => [] },
      memberContext: {
        config: { key: memberKey, signingSecret: memberSecret, guildId: PRIVATE_ID, roleIds: [] },
        readers: {} as never,
      },
    });
    const endpoint = "/api/v1/fwa/blacklist-clans";
    expectError(await call(port, endpoint, { key: null }), 401, "unauthorized");
    expectError(await call(port, endpoint, { key: KEY }), 401, "unauthorized");
    expectError(await call(port, endpoint, { key: memberKey }), 401, "unauthorized");
    expect((await call(port, endpoint, { key: BLACKLIST_KEY })).status).toBe(200);
    for (const path of ["/api/v1/commands", "/api/v1/fwa/layouts", "/api/v1/fwa/blacklist-clans/"]) {
      expectError(await call(port, path, { key: BLACKLIST_KEY }), 401, "unauthorized");
    }
  });

  it("requires a distinct well-formed browser credential", () => {
    expect(resolveBlacklistRegistryCredentialFromEnv({}, [KEY])).toBeNull();
    expect(resolveBlacklistRegistryCredentialFromEnv({ DUSK_API_BLACKLIST_READ_KEY: BLACKLIST_KEY }, [KEY])).toBe(BLACKLIST_KEY);
    expect(resolveBlacklistRegistryCredentialFromEnv({ DUSK_API_BLACKLIST_READ_KEY: KEY }, [KEY])).toBe("invalid_config");
    expect(resolveBlacklistRegistryCredentialFromEnv({ DUSK_API_BLACKLIST_READ_KEY: "*".repeat(43) }, [KEY])).toBe("invalid_config");
    expect(resolveBlacklistRegistryCredentialFromEnv({
      DUSK_API_BLACKLIST_READ_KEY: BLACKLIST_KEY,
      DUSK_MEMBER_API_KEY: BLACKLIST_KEY,
    }, [KEY])).toBe("invalid_config");
    expect(resolveBlacklistRegistryCredentialFromEnv({
      DUSK_API_BLACKLIST_READ_KEY: BLACKLIST_KEY,
      DUSK_MEMBER_API_SIGNING_SECRET: BLACKLIST_KEY,
    }, [KEY])).toBe("invalid_config");
  });

  it("revokes the browser token independently and keeps its request quota separate", async () => {
    const active = await serve({
      blacklistRegistryKey: BLACKLIST_KEY,
      blacklistRegistryReader: { listSnapshotRows: async () => [] },
      limits: { requestsPerMinute: 1 },
    });
    expect((await call(active.port, "/api/v1/fwa/blacklist-clans", { key: BLACKLIST_KEY })).status).toBe(200);
    expectError(await call(active.port, "/api/v1/fwa/blacklist-clans", { key: BLACKLIST_KEY }), 429, "rate_limited");
    expect((await call(active.port, "/api/v1/commands", { key: KEY })).status).toBe(200);
    const revoked = await serve({ blacklistRegistryReader: { listSnapshotRows: async () => [] } });
    expectError(await call(revoked.port, "/api/v1/fwa/blacklist-clans", { key: BLACKLIST_KEY }), 401, "unauthorized");
  });
});

describe("blacklist registry snapshot route", () => {
  const endpoint = "/api/v1/fwa/blacklist-clans";
  const row = (clanTag: string, sourceLabel = "manual-import", active = true) => ({
    clanTag,
    clanName: "private clan name",
    active,
    sourceLabel,
    createdAt: new Date("2026-05-20T12:00:00.000Z"),
    firstSeenAt: new Date("2026-05-19T18:00:00.000Z"),
    lastSeenAt: new Date("2026-12-17T18:00:00.000Z"),
  });

  it("returns one normalized, sorted complete snapshot with dates and coarse source only", async () => {
    const rows = [row("#pylq0289", "confirmed-war:4567"), row("#PYLQ0288", "manual-import", false), row("#PYLQ0282", "private-source:secret-id")];
    const reader = { listSnapshotRows: vi.fn(async () => rows) };
    const { port, logs } = await serve({ blacklistRegistryKey: BLACKLIST_KEY, blacklistRegistryReader: reader });
    const reply = await call(port, endpoint, { key: BLACKLIST_KEY });
    expect(reply.status).toBe(200);
    expect(reply.headers["cache-control"]).toBe("no-store");
    expect(reader.listSnapshotRows).toHaveBeenCalledTimes(1);
    expect(reader.listSnapshotRows).toHaveBeenCalledWith({ take: 5001 });
    expect(reply.body).toMatchObject({ apiVersion: "v1", complete: true, clans: [
      { tag: "#PYLQ0282", active: true, source: "other" },
      { tag: "#PYLQ0288", active: false, source: "manual_or_bulk" },
      { tag: "#PYLQ0289", active: true, source: "confirmed_war" },
    ] });
    expect(reply.body.snapshotObservedAt).toBe(NOW.toISOString());
    expect(reply.body.clans[2]).toMatchObject({
      registeredAt: "2026-05-20T12:00:00.000Z",
      firstObservedAt: "2026-05-19T18:00:00.000Z",
      lastObservedAt: "2026-12-17T18:00:00.000Z",
    });
    expect(reply.text).not.toContain("private clan name");
    expect(reply.text).not.toContain("private-source");
    expect(reply.text).not.toContain("secret-id");
    expect(reply.text).not.toContain("confirmed-war:4567");
    expect(JSON.stringify(logs)).not.toContain(BLACKLIST_KEY);
  });

  it("does not turn overflow, malformed rows, or a timed out read into an absent snapshot", async () => {
    const overflow = Array.from({ length: 5001 }, (_, index) => row(`#${String(index).padStart(7, "0")}`));
    const tooMany = await serve({ blacklistRegistryKey: BLACKLIST_KEY, blacklistRegistryReader: { listSnapshotRows: async () => overflow } });
    expectError(await call(tooMany.port, endpoint, { key: BLACKLIST_KEY }), 503, "data_unavailable");
    const malformed = await serve({ blacklistRegistryKey: BLACKLIST_KEY, blacklistRegistryReader: { listSnapshotRows: async () => [row("invalid-tag")] } });
    expectError(await call(malformed.port, endpoint, { key: BLACKLIST_KEY }), 503, "data_unavailable");
    const malformedDateRow = { ...row("#PYLQ0289"), createdAt: new Date(Number.NaN) };
    const malformedDate = await serve({ blacklistRegistryKey: BLACKLIST_KEY, blacklistRegistryReader: { listSnapshotRows: async () => [malformedDateRow] } });
    expectError(await call(malformedDate.port, endpoint, { key: BLACKLIST_KEY }), 503, "data_unavailable");
    const failedRead = await serve({ blacklistRegistryKey: BLACKLIST_KEY, blacklistRegistryReader: {
      listSnapshotRows: async () => { throw new Error("postgresql://private-user:secret@db.local/registry"); },
    } });
    const failed = await call(failedRead.port, endpoint, { key: BLACKLIST_KEY });
    expectError(failed, 500, "internal_error");
    expect(failed.text).not.toContain("private-user");
    const timeout = await serve({
      blacklistRegistryKey: BLACKLIST_KEY,
      blacklistRegistryReader: { listSnapshotRows: () => new Promise(() => undefined) },
      limits: { handlerTimeoutMs: 20 },
    });
    expectError(await call(timeout.port, endpoint, { key: BLACKLIST_KEY }), 504, "timeout");
  });

  it("uses a single read so concurrent registry changes cannot produce mixed pages", async () => {
    let current = [row("#PYLQ0288")];
    let release: (() => void) | undefined;
    const reader = {
      listSnapshotRows: vi.fn(async () => {
        const rowsFromOneRead = [...current];
        await new Promise<void>((resolve) => { release = resolve; });
        return rowsFromOneRead;
      }),
    };
    const { port } = await serve({ blacklistRegistryKey: BLACKLIST_KEY, blacklistRegistryReader: reader });
    const response = call(port, endpoint, { key: BLACKLIST_KEY });
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    current = [row("#PYLQ0282"), row("#PYLQ0288", "manual-import", false)];
    release!();
    const reply = await response;
    expect(reader.listSnapshotRows).toHaveBeenCalledTimes(1);
    expect(reply.body.complete).toBe(true);
    expect(reply.body.clans.map((clan: any) => clan.tag)).toEqual(["#PYLQ0288"]);
  });

  it("keeps the maximum allowed serialized snapshot below the byte ceiling", async () => {
    const alphabet = "0289PYLQGRJCUV";
    const rows = Array.from({ length: 5000 }, (_, index) => {
      let value = index;
      let tag = "";
      for (let digit = 0; digit < 4; digit += 1) {
        tag = alphabet[value % alphabet.length] + tag;
        value = Math.floor(value / alphabet.length);
      }
      return row(`#${tag}`);
    });
    const { port } = await serve({ blacklistRegistryKey: BLACKLIST_KEY, blacklistRegistryReader: { listSnapshotRows: async () => rows } });
    const reply = await call(port, endpoint, { key: BLACKLIST_KEY });
    expect(reply.status).toBe(200);
    expect(Buffer.byteLength(reply.text, "utf8")).toBeLessThanOrEqual(1_048_576);
    expect(reply.body.clans).toHaveLength(5000);
    expect(schemaErrors(reply.body, spec.components.schemas.BlacklistRegistryResponse)).toEqual([]);
  });

  it("rejects query parameters and methods without exposing a snapshot", async () => {
    const reader = { listSnapshotRows: vi.fn(async () => []) };
    const { port } = await serve({ blacklistRegistryKey: BLACKLIST_KEY, blacklistRegistryReader: reader });
    expectError(await call(port, `${endpoint}?limit=1`, { key: BLACKLIST_KEY }), 400, "invalid_request");
    expectError(await call(port, endpoint, { method: "POST", key: BLACKLIST_KEY }), 405, "method_not_allowed");
    expect(reader.listSnapshotRows).not.toHaveBeenCalled();
  });
});

describe("Dusk API request bounds", () => {
  it("returns stable errors for unknown routes, methods, bodies and long URLs", async () => {
    const { port } = await serve();
    expectError(await call(port, "/api/v2/commands"), 404, "not_found");
    expectError(await call(port, "/api/v1/commands/"), 404, "not_found");
    expectError(await call(port, "/constructor"), 404, "not_found");
    const post = await call(port, "/api/v1/commands", { method: "POST" });
    expectError(post, 405, "method_not_allowed");
    expect(post.headers.allow).toBe("GET");
    expectError(await call(port, "/api/v1/commands", { body: "{}" }), 413, "payload_too_large");
    expectError(await call(port, `/api/v1/commands?x=${"a".repeat(1100)}`), 414, "uri_too_long");
  });

  it("returns JSON errors for oversized headers and malformed HTTP", async () => {
    const { port } = await serve();
    expectError(
      await call(port, "/api/v1/commands", { headers: { "X-Padding": "a".repeat(9000) } }),
      431,
      "headers_too_large",
    );
    const raw = await new Promise<string>((resolve) => {
      let text = "";
      const socket = connect(port, "127.0.0.1", () => socket.write("NOT HTTP\r\n\r\n"));
      socket.on("data", (chunk) => (text += chunk));
      socket.on("close", () => resolve(text));
    });
    expect(raw).toMatch(/^HTTP\/1\.1 400 /);
    expect(JSON.parse(raw.split("\r\n\r\n")[1]).error.code).toBe("invalid_request");
  });

  it.each([
    "/api/v1/commands?category=fwa",
    "/api/v1/fwa/layouts?townhall=7",
    "/api/v1/fwa/layouts?townhall=18abc",
    "/api/v1/fwa/layouts?townhall=",
    "/api/v1/fwa/layouts?type=ice",
    "/api/v1/fwa/layouts?limit=0",
    "/api/v1/fwa/layouts?limit=101",
    "/api/v1/fwa/layouts?townhall=18&townhall=17",
    "/api/v1/fwa/layouts?guildId=1",
  ])("rejects %s before reading data", async (path) => {
    const layoutsReader = reader([]);
    const { port } = await serve({ layoutsReader });
    expectError(await call(port, path), 400, "invalid_request");
    expect(layoutsReader.listCanonicalPage).not.toHaveBeenCalled();
  });

  it("rate limits each key and resets after the window", async () => {
    let time = NOW.getTime();
    const { port } = await serve({
      keys: [KEY, SECOND_KEY],
      limits: { requestsPerMinute: 2 },
      now: () => new Date(time),
    });
    expect((await call(port, "/api/v1/fwa/layouts")).status).toBe(200);
    expect((await call(port, "/api/v1/fwa/layouts")).status).toBe(200);
    const limited = await call(port, "/api/v1/fwa/layouts");
    expectError(limited, 429, "rate_limited");
    expect(limited.headers["retry-after"]).toBe("60");
    expect((await call(port, "/api/v1/fwa/layouts", { key: SECOND_KEY })).status).toBe(200);
    time += 60_000;
    expect((await call(port, "/api/v1/fwa/layouts")).status).toBe(200);
  });

  it("limits failed authentication without locking out a valid key", async () => {
    const { port } = await serve({ limits: { failedAuthPerMinute: 1 } });
    expect((await call(port, "/api/v1/commands", { key: null })).status).toBe(401);
    expectError(await call(port, "/api/v1/commands", { key: null }), 429, "rate_limited");
    expect((await call(port, "/api/v1/fwa/layouts")).status).toBe(200);
  });

  it("times out a slow read and holds its concurrency slot until the read settles", async () => {
    let release: () => void = () => undefined;
    const slow = new Promise<{ rows: never[]; total: number }>(
      (resolve) => (release = () => resolve({ rows: [], total: 0 })),
    );
    const { port } = await serve({
      layoutsReader: { listCanonicalPage: vi.fn(() => slow) },
      limits: { maxConcurrent: 1, handlerTimeoutMs: 20 },
    });
    expectError(await call(port, "/api/v1/fwa/layouts"), 504, "timeout");
    const busy = await call(port, "/api/v1/fwa/layouts");
    expectError(busy, 503, "overloaded");
    expect(busy.headers["retry-after"]).toBe("1");
    release();
    await new Promise((resolve) => setImmediate(resolve));
    expect((await call(port, "/api/v1/fwa/layouts")).status).toBe(200);
  });

  it("reports a failed database read as unavailable without leaking its message", async () => {
    const { port, logs } = await serve({
      layoutsReader: {
        listCanonicalPage: async () => {
          throw new Error("postgresql://user:password@private-host/db unreachable");
        },
      },
    });
    const reply = await call(port, "/api/v1/fwa/layouts");
    expectError(reply, 503, "data_unavailable");
    expect(reply.text).not.toContain("private-host");
    expect(logs).toEqual([
      expect.objectContaining({ route: "fwa_layouts", status: 503, code: "data_unavailable" }),
    ]);
  });

  it("records requests only through the existing in-memory API rollups", async () => {
    const ingest = TelemetryIngestService.getInstance();
    const record = vi.spyOn(ingest, "recordApiTiming").mockImplementation(() => undefined);
    const flush = vi.spyOn(ingest, "flush");
    try {
      const { port } = await serve({ recordRequest: undefined });
      await call(port, "/api/v1/fwa/layouts?townhall=18");
      await call(port, "/api/v1/fwa/layouts", { key: null });
      await vi.waitFor(() => expect(record).toHaveBeenCalledTimes(2));
      expect(record.mock.calls[0][0]).toEqual({
        namespace: "dusk_api",
        operation: "fwa_layouts",
        source: "api",
        status: "success",
        errorCode: null,
        timeout: false,
        durationMs: expect.any(Number),
      });
      expect(record.mock.calls[1][0]).toMatchObject({
        operation: "unmatched",
        status: "failure",
        errorCode: "unauthorized",
      });
      // Persisting stays with the runtime's own flush loop; a request never writes.
      expect(flush).not.toHaveBeenCalled();
    } finally {
      record.mockRestore();
      flush.mockRestore();
    }
  });

  it("keeps request telemetry free of credentials and query values", async () => {
    const { port, logs } = await serve();
    await call(port, "/api/v1/fwa/layouts?townhall=18");
    expect(Object.keys(logs[0]).sort()).toEqual(["code", "durationMs", "requestId", "route", "status"]);
    expect(JSON.stringify(logs)).not.toContain(KEY);
  });
});

describe("GET /api/v1/fwa/layouts", () => {
  const rows = [
    layoutRow(17, "RISINGDAWN", {
      lastConfirmedAt: new Date("2026-12-05T00:00:00.000Z"),
      description: `Ask <@${PRIVATE_ID}> in <#${PRIVATE_ID}> https://discord.com/channels/1/2/3 or ${PRIVATE_ID}`,
      imageUrl: "https://i.imgur.com/example.png",
    }),
    layoutRow(18, "RISINGDAWN", {
      imageUrl: `https://cdn.discordapp.com/attachments/${PRIVATE_ID}/${PRIVATE_ID}/base.png`,
    }),
    layoutRow(18, "ICE", null),
    layoutRow(16, "ICE", { submittedAt: null }),
    layoutRow(15, "ICE", { submittedAt: new Date("2027-01-01T00:00:00.000Z"), layoutLink: "broken" }),
  ];

  it("returns the documented payload with canonical values and semantic freshness", async () => {
    const { port } = await serve({ layoutsReader: reader(rows) });
    const reply = await call(port, "/api/v1/fwa/layouts");

    expect(reply.status).toBe(200);
    expect(reply.headers["content-type"]).toContain("application/json");
    expect(reply.headers["cache-control"]).toBe("no-store");
    expect(reply.headers["access-control-allow-origin"]).toBeUndefined();
    expect(schemaErrors(reply.body, spec.components.schemas.FwaLayoutsResponse)).toEqual([]);

    const [confirmed, submitted, unassociated, undated, future] = reply.body.layouts;
    expect(confirmed).toMatchObject({
      title: "TH17 - R",
      link: layoutLink(17),
      imageUrl: "https://i.imgur.com/example.png",
      freshness: { status: "known", timestamp: "2026-12-05T00:00:00.000Z", basis: "confirmed" },
    });
    expect(submitted.freshness.basis).toBe("submitted");
    expect(submitted.imageUrl).toBeNull();
    const unknown = { status: "unknown", timestamp: null, basis: null };
    expect(unassociated).toMatchObject({ link: layoutLink(18, "LEGACY"), freshness: unknown });
    expect(undated.freshness).toEqual(unknown);
    expect(future).toMatchObject({ link: null, freshness: unknown });
  });

  it("never exposes Discord identifiers or internal row fields", async () => {
    const { port } = await serve({ layoutsReader: reader(rows) });
    const { text } = await call(port, "/api/v1/fwa/layouts");
    expect(text).not.toContain(PRIVATE_ID);
    expect(text).not.toContain("private-layout");
    expect(text).not.toContain("discord");
    expect(text).not.toContain("updatedAt");
  });

  it("applies type, Town Hall and limit filters in the database query", async () => {
    const layoutsReader = reader(rows);
    const { port } = await serve({ layoutsReader });

    const byTownhall = await call(port, "/api/v1/fwa/layouts?townhall=18");
    expect(byTownhall.body.layouts.map((l: any) => l.townhall)).toEqual([18, 18]);

    const both = await call(port, "/api/v1/fwa/layouts?type=ICE&townhall=18&limit=7");
    expect(both.body.meta).toMatchObject({ count: 1, total: 1, truncated: false });
    expect(layoutsReader.db.fwaLayouts.findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({ where: { Type: "ICE", Townhall: 18 }, take: 7 }),
    );

    const limited = await call(port, "/api/v1/fwa/layouts?limit=2");
    expect(limited.body.meta).toMatchObject({ count: 2, total: 5, truncated: true });

    const exact = await call(port, "/api/v1/fwa/layouts?limit=5");
    expect(exact.body.meta).toMatchObject({ count: 5, total: 5, truncated: false });
  });

  it("returns an empty list when nothing is designated", async () => {
    const { port } = await serve();
    const reply = await call(port, "/api/v1/fwa/layouts");
    expect(reply.body).toMatchObject({ layouts: [], meta: { count: 0, total: 0, truncated: false } });
  });
});

describe("GET /api/v1/commands", () => {
  it("returns public registered command paths in the documented shape while hiding owner-only controls", async () => {
    const { port } = await serve();
    const reply = await call(port, "/api/v1/commands");
    expect(reply.status).toBe(200);
    expect(schemaErrors(reply.body, spec.components.schemas.CommandsResponse)).toEqual([]);

    const commands = reply.body.categories.flatMap((category: any) => category.commands);
    expect(new Set(commands.map((c: any) => c.command))).toEqual(
      new Set(Commands.map((c) => c.name).filter((name) => name !== "release-notes")),
    );
    expect(commands.some((command: any) => command.command === "release-notes")).toBe(false);
    expect(new Set(commands.map((c: any) => c.name)).size).toBe(commands.length);
    expect(reply.body.meta.commandCount).toBe(commands.length);
  });

  it("stays within the website proxy's limits so nothing is silently dropped", async () => {
    const { categories } = await buildCommandsResponse(Commands);
    const commands = categories.flatMap((category) => category.commands);
    expect(commands.length).toBeLessThanOrEqual(500);
    for (const category of categories) expect(category.name.length).toBeLessThanOrEqual(40);
    for (const command of commands) {
      expect(command.name.length).toBeLessThanOrEqual(80);
      expect(command.options.length).toBeLessThanOrEqual(25);
    }
  });

  it("includes subcommands, parameters, usage and /help examples", async () => {
    const { categories } = await buildCommandsResponse(Commands);
    const potion = categories
      .find((category) => category.name === "Potion")
      ?.commands.find((command) => command.name === "potion calc");
    expect(potion).toMatchObject({ command: "potion", subcommand: "calc" });
    expect(potion?.usage.startsWith("/potion calc <type:text>")).toBe(true);
    expect(potion?.examples.length).toBeGreaterThan(0);
    expect(potion?.options.find((o) => o.name === "type")?.choices).toContain("Builder Potion");
  });

  it.each([
    ["help", "everyone", ""],
    ["repwork", "fwa_leader", "Leader"],
    ["ban add", "administrator", "Admin"],
    // Enforced inside the command, beyond what the listener checks.
    ["layout post", "administrator", "Admin"],
    ["dusk-admin adjust", "administrator", "Admin"],
    ["roster delayed-signup-role add", "administrator", "Admin"],
    ["roster delayed-signup-role list", "administrator", "Admin"],
    ["roster list", "everyone", ""],
    ["ticket search", "ticket_staff", "Ticket staff"],
  ])("classifies the documented default for /%s", async (name, defaultAudience, permission) => {
    const { categories } = await buildCommandsResponse(Commands);
    const command = categories.flatMap((c) => c.commands).find((c) => c.name === name);
    expect(command).toMatchObject({ defaultAudience, permission });
  });

  it("reports unknown, never everyone, when there is no documented default", async () => {
    const { categories } = await buildCommandsResponse([
      {
        name: "synthetic-untargeted",
        description: "Synthetic command without a permission target",
        run: async () => undefined,
      },
    ]);
    expect(categories[0].commands[0]).toMatchObject({
      defaultAudience: "unknown",
      permission: "Unverified",
    });
  });

  it("never reports everyone for a path /help documents as restricted", async () => {
    const { categories } = await buildCommandsResponse(Commands);
    const open = categories.flatMap((c) => c.commands).filter((c) => c.defaultAudience === "everyone");
    const contradicted = open.filter((command) =>
      [
        ...getAdminDefaultTargetsForCommand(command.command),
        ...getFwaLeaderDefaultTargetsForCommand(command.command),
      ].some((target) => `/${command.name} `.startsWith(`${target} `)),
    );
    expect(contradicted).toEqual([]);
  });

  it("publishes only allowlisted fields, not /help operational detail", async () => {
    const { port } = await serve();
    const { text } = await call(port, "/api/v1/commands");
    expect(text).not.toContain("mutation gate");
    expect(text).not.toContain('"details"');
    expect(text).not.toContain('"run"');
  });
});

describe("GET /api/v1/changelog", () => {
  it("serves only public release-note fields without an API key", async () => {
    const { port } = await serve({ publicChangelogReader: async () => [{
      id: "public-note-1", title: "Update", body: "Visible benefit", productionSha: "a".repeat(40), publishedAt: NOW,
    }] });
    const reply = await call(port, "/api/v1/changelog", { key: null, headers: { Origin: "https://duskhq.xyz" } });
    expect(reply.status).toBe(200);
    expect(reply.headers["access-control-allow-origin"]).toBe("https://duskhq.xyz");
    expect(reply.body).toEqual({ updates: [{ id: "public-note-1", title: "Update", body: "Visible benefit", productionSha: "a".repeat(40), publishedAt: NOW.toISOString() }] });
    expect(JSON.stringify(reply.body)).not.toContain("activationId");
    expect(JSON.stringify(reply.body)).not.toContain("verificationEvidence");
    expectError(await call(port, "/api/v1/changelog?draft=true", { key: null }), 400, "invalid_request");
    expectError(await call(port, "/api/v1/changelog", { key: null, method: "POST" }), 405, "method_not_allowed");
  });
});

describe("published examples", () => {
  it.each([
    ["commands.json", "CommandsResponse"],
    ["fwa-layouts.json", "FwaLayoutsResponse"],
  ])("%s matches the OpenAPI schema", (file, schema) => {
    const example = JSON.parse(
      readFileSync(join(process.cwd(), "docs", "api", "examples", file), "utf8"),
    );
    expect(schemaErrors(example, spec.components.schemas[schema])).toEqual([]);
  });

  it("documents the route-only credential and complete blacklist response", () => {
    const operation = spec.paths["/api/v1/fwa/blacklist-clans"].get;
    expect(operation.security).toEqual([{ blacklistRegistryKey: [] }]);
    expect(spec.components.securitySchemes.blacklistRegistryKey.scheme).toBe("bearer");
    expect(schemaErrors(
      operation.responses["200"].content["application/json"].example,
      spec.components.schemas.BlacklistRegistryResponse,
    )).toEqual([]);
  });
});
