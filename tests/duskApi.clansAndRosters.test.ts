import { createHmac, randomBytes } from "node:crypto";
import { request } from "node:http";
import type http from "node:http";
import type { AddressInfo } from "node:net";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dozzleLog } from "../src/helper/dozzleLogger";
import { createDuskApiServer, type DuskApiRequestLog } from "../src/services/api/DuskApiServer";
import type { MemberContextDependencies } from "../src/services/api/memberContextResource";
import { resolveDisclosureRoleIds } from "../src/services/api/memberIdentity";

/** Every delegate method the API could reach, including writes that must never be called. */
const db = vi.hoisted(() => {
  const methods = [
    "findMany", "findFirst", "findUnique", "count", "groupBy",
    "create", "createMany", "update", "updateMany", "upsert", "delete", "deleteMany",
  ];
  const models = [
    "trackedClan", "fwaClanCatalog", "cwlTrackedClan", "cwlEventClan", "cwlPlayerClanSeason", "fwaClanMemberCurrent",
    "fwaFeedSyncState", "roster", "rosterGroup", "rosterSignup", "playerLink",
  ];
  const fns: Record<string, Record<string, any>> = {};
  for (const model of models) {
    fns[model] = {};
    for (const method of methods) fns[model][method] = vi.fn();
  }
  return fns;
});
vi.mock("../src/prisma", () => ({ prisma: db }));

const { fetchDuskRosterData } = require("../docs/api/examples/rising-dawn-member-context.cjs");
const { fetchDuskFwaWeightHealth } = require("../docs/api/examples/rising-dawn-member-context.cjs");
const { fetchDuskClans } = require("../docs/api/examples/rising-dawn-clans.cjs");
const openapi = JSON.parse(readFileSync(join(process.cwd(), "docs/api/openapi.json"), "utf8"));
const example = (name: string) =>
  JSON.parse(readFileSync(join(process.cwd(), "docs/api/examples", name), "utf8"));

const NOW = new Date("2026-12-12T18:00:00.000Z");
const FRESH = new Date("2026-12-12T17:00:00.000Z");
const STALE = new Date("2026-12-11T12:00:00.000Z");
const GUILD = "100000000000000002";
const OTHER_GUILD = "100000000000000077";
const USER = "100000000000000001";
const ROLE = "100000000000000003";
const PRIVATE = "999999999999999999";
const GENERAL_KEY = "synthetic-general-key-for-roster-tests";
const config = {
  key: randomBytes(32).toString("base64url"),
  signingSecret: randomBytes(32).toString("base64url"),
  guildId: GUILD,
  roleIds: [ROLE],
};

const CLAN_A = "#PQLG0289";
const CLAN_B = "#QGRJ0289";
const CLAN_C = "#CUPJ0289";
const CLAN_D = "#LQ0GJ2PP";
const PLAYER_A = "#PYLQ0289";
const PLAYER_B = "#QGRJ2222";

type Row = Record<string, any>;

/** Purpose: evaluate the subset of Prisma filters the API reads use, so bad filters fail tests. */
function matches(row: Row, where: Row = {}): boolean {
  return Object.entries(where).every(([field, condition]) => {
    if (field === "OR") return (condition as Row[]).some((branch) => matches(row, branch));
    if (field === "season_tag") return matches(row, condition);
    const value = row[field];
    if (condition === null || typeof condition !== "object" || condition instanceof Date) {
      return condition instanceof Date ? value?.getTime() === condition.getTime() : value === condition;
    }
    if ("in" in condition) return condition.in.includes(value);
    if ("not" in condition) return value !== condition.not;
    if ("gt" in condition) return value > condition.gt;
    if ("lt" in condition) return value < condition.lt;
    throw new Error(`unsupported filter on ${field}`);
  });
}

/** Purpose: apply where, orderBy, take and select to synthetic rows. */
function query(rows: Row[], args: Row = {}): Row[] {
  const order: Row[] = [args.orderBy ?? []].flat();
  const sorted = rows.filter((row) => matches(row, args.where)).sort((left, right) => {
    for (const entry of order) {
      const [field, direction] = Object.entries(entry)[0];
      if (left[field] < right[field]) return direction === "asc" ? -1 : 1;
      if (left[field] > right[field]) return direction === "asc" ? 1 : -1;
    }
    return 0;
  });
  return sorted.slice(0, args.take).map((row) =>
    args.select ? Object.fromEntries(Object.keys(args.select).map((key) => [key, row[key]])) : row,
  );
}

/** Purpose: group synthetic rows the way the two counting reads expect. */
function group(rows: Row[], args: Row) {
  const groups = new Map<string, Row>();
  for (const row of rows.filter((entry) => matches(entry, args.where))) {
    const key = JSON.stringify(args.by.map((field: string) => row[field]));
    const current = groups.get(key) ?? {
      ...Object.fromEntries(args.by.map((field: string) => [field, row[field]])),
      _count: Object.fromEntries(Object.keys(args._count).map((field) => [field, 0])),
    };
    for (const field of Object.keys(args._count)) current._count[field] += 1;
    groups.set(key, current);
  }
  return [...groups.values()];
}

let data: Record<string, Row[]>;

/** Purpose: build one stored roster including columns that must stay private. */
function roster(id: string, overrides: Row = {}): Row {
  return {
    id,
    guildId: GUILD,
    rosterType: "CWL",
    rosterCategory: "signup",
    title: `December CWL <@${PRIVATE}>`,
    clanTag: CLAN_A,
    startsAt: FRESH,
    endsAt: new Date("2026-12-31T00:00:00.000Z"),
    visitorSignupOpensAt: null,
    timezone: "UTC",
    requiredSignupRoleId: PRIVATE,
    minimumWeight: 987654,
    postedChannelId: PRIVATE,
    postedMessageId: PRIVATE,
    postedMessageUrl: `https://discord.com/channels/${GUILD}/${PRIVATE}`,
    createdByDiscordUserId: PRIVATE,
    postedAt: STALE,
    lifecycleState: "OPEN",
    createdAt: STALE,
    updatedAt: FRESH,
    ...overrides,
  };
}

/** Purpose: reset the synthetic alliance used by each test. */
function seed(): void {
  data = {
    trackedClan: [
      { tag: CLAN_A, name: "Synthetic Dawn", shortName: "SD", clanBadge: "🌅", createdAt: STALE, leaderChannelId: PRIVATE },
      { tag: CLAN_B, name: "Synthetic Dusk", shortName: null, clanBadge: `<:badge:${PRIVATE}>`, createdAt: STALE, leadRoleId: PRIVATE },
    ],
    fwaClanCatalog: [
      { clanTag: CLAN_A, weightSubmitDate: new Date(NOW.getTime() - 7 * 86400000) },
      { clanTag: CLAN_B, weightSubmitDate: new Date(NOW.getTime() - 30 * 86400000) },
      { clanTag: CLAN_C, weightSubmitDate: new Date(NOW.getTime() - 42 * 86400000) },
    ],
    cwlTrackedClan: [
      { season: "2026-11", tag: CLAN_B, name: "November only", leagueLabel: "Master League I", createdAt: STALE },
      { season: "2026-12", tag: CLAN_A, name: "Synthetic Dawn", leagueLabel: "Champion League III", createdAt: STALE },
      { season: "2026-12", tag: CLAN_C, name: "Synthetic Night", leagueLabel: null, createdAt: FRESH },
    ],
    cwlEventClan: [
      {
        clanTag: CLAN_A, season: "2026-11", isCurrent: true,
        eventInstance: { id: "event-november", season: "2026-11", anchorWarTag: "#A", firstObservedAt: STALE, lastObservedAt: STALE },
      },
      {
        clanTag: CLAN_A, season: "2026-12", isCurrent: true,
        eventInstance: { id: "event-december", season: "2026-12", anchorWarTag: "#B", firstObservedAt: STALE, lastObservedAt: FRESH },
      },
    ],
    cwlPlayerClanSeason: [
      { eventInstanceId: "event-november", cwlClanTag: CLAN_A, playerTag: PLAYER_B },
      { eventInstanceId: "event-december", cwlClanTag: CLAN_A, playerTag: PLAYER_A },
      { eventInstanceId: "event-december", cwlClanTag: CLAN_B, playerTag: PLAYER_B },
    ],
    fwaClanMemberCurrent: [
      { clanTag: CLAN_A, playerTag: PLAYER_A, playerName: "Synthetic Archer", townHall: 17, weight: 987654, role: "leader", sourceSyncedAt: FRESH },
    ],
    fwaFeedSyncState: [
      { feedType: "CLAN_MEMBERS", scopeType: "CLAN_TAG", scopeKey: CLAN_A, lastSuccessAt: FRESH, lastRowCount: 1 },
    ],
    roster: [
      roster("roster-cwl"),
      roster("roster-fwa", { rosterType: "FWA", title: "Sync at 9pm Friday", clanTag: CLAN_B, createdAt: new Date("2026-12-11T13:00:00.000Z") }),
      roster("roster-draft", { postedAt: null }),
      roster("roster-archived", { lifecycleState: "ARCHIVED" }),
      roster("roster-elsewhere", { guildId: OTHER_GUILD }),
    ],
    rosterGroup: [
      { id: "g1", rosterId: "roster-cwl", key: "confirmed", name: "Confirmed", sortOrder: 0 },
      { id: "g2", rosterId: "roster-cwl", key: "substitute", name: "Substitute", sortOrder: 1 },
      { id: "g3", rosterId: "roster-fwa", key: "confirmed", name: "Confirmed", sortOrder: 0 },
      { id: "g4", rosterId: "roster-fwa", key: "war-at-9pm", name: "War at 9pm", sortOrder: 1 },
    ],
    rosterSignup: [
      { id: "s1", rosterId: "roster-cwl", groupId: "g1", playerTag: PLAYER_A, playerName: "Synthetic Archer", discordUserId: PRIVATE, signedUpAt: STALE },
      { id: "s2", rosterId: "roster-cwl", groupId: "g2", playerTag: PLAYER_B, playerName: "Synthetic Builder", discordUserId: PRIVATE, signedUpAt: FRESH },
      { id: "s3", rosterId: "roster-fwa", groupId: "g4", playerTag: PLAYER_B, playerName: null, discordUserId: PRIVATE, signedUpAt: FRESH },
    ],
    playerLink: [],
  };
}

const servers: http.Server[] = [];

beforeEach(() => {
  vi.resetAllMocks();
  seed();
  for (const [model, methods] of Object.entries(db)) {
    methods.findMany.mockImplementation(async (args: Row) => query(data[model], args));
    methods.findFirst.mockImplementation(async (args: Row) => query(data[model], args)[0] ?? null);
    methods.findUnique.mockImplementation(async (args: Row) => query(data[model], args)[0] ?? null);
    methods.groupBy.mockImplementation(async (args: Row) => group(data[model], args));
    methods.count.mockImplementation(async (args: Row) => query(data[model], { where: args.where }).length);
  }
  // The roster index asks Prisma for a signup count on each row.
  db.roster.findMany.mockImplementation(async (args: Row) =>
    query(data.roster.map((row) => ({
      ...row,
      _count: { signups: data.rosterSignup.filter((signup) => signup.rosterId === row.id).length },
    })), args));
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  })));
});

/** Purpose: create a signed delegation for one scope. */
function identity(scope = "rosters:read:member", overrides: Row = {}) {
  const iat = Math.floor(NOW.getTime() / 1000);
  const claims = {
    iss: "risingdawn-vercel", aud: "dusk-api", scope, guild: GUILD, sub: USER,
    iat, exp: iat + 30, jti: randomBytes(16).toString("base64url"), ...overrides,
  };
  const unsigned = [{ alg: "HS256", typ: "JWT" }, claims]
    .map((part) => Buffer.from(JSON.stringify(part)).toString("base64url")).join(".");
  return `${unsigned}.${createHmac("sha256", config.signingSecret).update(unsigned).digest("base64url")}`;
}

/** Purpose: listen on a port `fetch` accepts; the OS may assign one of the few it refuses. */
async function listenOnFetchablePort(server: http.Server): Promise<void> {
  for (;;) {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const blocked = await fetch(`http://127.0.0.1:${port}/`).then(
      () => false,
      (error) => error?.cause?.message === "bad port",
    );
    if (!blocked) return;
    await new Promise((resolve) => server.close(resolve));
  }
}

/** Purpose: run the real listener with a controlled Discord boundary. */
async function serve(options: { rosterRoleIds?: string[] | undefined; weightHealthRoleIds?: string[] | undefined } = { rosterRoleIds: [ROLE], weightHealthRoleIds: [ROLE] }) {
  const member: Row = {
    id: USER, pending: false,
    roles: { cache: new Map([[ROLE, { id: ROLE, name: "Member" }]]) },
  };
  const guild = { id: GUILD, available: true, members: { fetch: vi.fn() } };
  member.guild = guild;
  guild.members.fetch.mockResolvedValue(member);
  const client = {
    isReady: () => true,
    guilds: { cache: { get: (id: string) => (id === GUILD ? guild : undefined) } },
  } as unknown as MemberContextDependencies["client"];
  const logs: DuskApiRequestLog[] = [];
  const server = createDuskApiServer({
    keys: [GENERAL_KEY],
    commands: [],
    memberContext: { config, readers: { client }, rosterRoleIds: options.rosterRoleIds, weightHealthRoleIds: options.weightHealthRoleIds },
    now: () => NOW,
    recordRequest: (entry) => logs.push(entry),
  });
  servers.push(server);
  await listenOnFetchablePort(server);
  logs.length = 0; // Drop the port probe.
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  /** Purpose: call one route and decode the reply; `fetch` refuses some ports the OS may assign. */
  function call(path: string, headers: Record<string, string>, method = "GET") {
    return new Promise<{ status: number; headers: http.IncomingHttpHeaders; text: string; body: any }>(
      (resolve, reject) => {
        request(base + path, { headers, method, agent: false }, (response) => {
          let text = "";
          response.setEncoding("utf8");
          response.on("data", (chunk) => (text += chunk));
          response.on("end", () => resolve({
            status: response.statusCode ?? 0, headers: response.headers, text, body: JSON.parse(text),
          }));
        }).on("error", reject).end();
      },
    );
  }
  const open = (path: string, key = GENERAL_KEY) => call(path, { Authorization: `Bearer ${key}` });
  const signed = (path: string, token = identity()) =>
    call(path, { Authorization: `Bearer ${config.key}`, "Dusk-Identity": token });
  return { base, call, open, signed, logs, guild, member };
}

/** Purpose: add extra deterministic FWA directory rows used only by weight-health pagination cases. */
function seedWeightHealthClans(): void {
  data.trackedClan.push(
    { tag: CLAN_C, name: "Synthetic Night", createdAt: new Date("2026-12-11T13:00:00.000Z") },
    { tag: CLAN_D, name: "Synthetic Unknown", createdAt: new Date("2026-12-11T14:00:00.000Z") },
  );
}

/** Purpose: check a payload against the JSON Schema subset used by openapi.json. */
function schemaErrors(value: unknown, schema: any, path = "$"): string[] {
  if (schema.$ref) return schemaErrors(value, openapi.components.schemas[schema.$ref.split("/").pop()], path);
  if ("const" in schema) return value === schema.const ? [] : [`${path}: not ${schema.const}`];
  const actual = value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
  const matched = [schema.type].flat().some((type: string) =>
    type === "integer" ? Number.isInteger(value) : type === actual);
  if (!matched) return [`${path}: ${actual} is not ${schema.type}`];
  if (schema.enum && !schema.enum.includes(value)) return [`${path}: not in enum`];
  if (actual === "array") {
    return (value as unknown[]).flatMap((item, i) => schemaErrors(item, schema.items, `${path}[${i}]`));
  }
  if (actual !== "object") return [];
  const record = value as Row;
  return [
    ...(schema.required ?? []).filter((name: string) => !(name in record)).map((name: string) => `${path}.${name}: missing`),
    ...Object.entries(record).flatMap(([name, child]) => schema.properties?.[name]
      ? schemaErrors(child, schema.properties[name], `${path}.${name}`)
      : [`${path}.${name}: undocumented`]),
  ];
}

/** Purpose: assert a documented success payload. */
function expectSchema(reply: { status: number; body: unknown }, name: string): void {
  expect(reply.status).toBe(200);
  expect(schemaErrors(reply.body, openapi.components.schemas[name])).toEqual([]);
}

/** Purpose: prove no request wrote anything or touched player links. */
function expectReadOnly(): void {
  for (const methods of Object.values(db)) {
    for (const write of ["create", "createMany", "update", "updateMany", "upsert", "delete", "deleteMany"]) {
      expect(methods[write]).not.toHaveBeenCalled();
    }
  }
  for (const method of Object.values(db.playerLink)) expect(method).not.toHaveBeenCalled();
}

/** Purpose: prove stored private values never reach a response. */
function expectNoPrivateValues(text: string): void {
  expect(text).not.toMatch(new RegExp(`${PRIVATE}|987654|discord\\.com|channel|leader|weight`, "i"));
}

describe("clan directory", () => {
  it("lists FWA clans with persisted counts, keeping missing evidence unknown", async () => {
    const api = await serve();
    const reply = await api.open("/api/v1/clans?type=fwa");
    expectSchema(reply, "ClanDirectoryResponse");
    expect(reply.body.season).toBeNull();
    expect(reply.body.clans).toEqual([
      {
        tag: CLAN_A, name: "Synthetic Dawn", shortName: "SD", badge: "🌅", leagueLabel: null,
        currentMembers: { count: 1, freshness: { status: "fresh", observedAt: FRESH.toISOString() } },
        observedCwlParticipants: null,
      },
      {
        tag: CLAN_B, name: "Synthetic Dusk", shortName: null, badge: null, leagueLabel: null,
        currentMembers: { count: null, freshness: { status: "unknown", observedAt: null } },
        observedCwlParticipants: null,
      },
    ]);
    expectNoPrivateValues(reply.text);
    expectReadOnly();
  });

  it("reports zero only after a successful sync recorded no members, and stale evidence as stale", async () => {
    data.fwaFeedSyncState = [
      { feedType: "CLAN_MEMBERS", scopeType: "CLAN_TAG", scopeKey: CLAN_A, lastSuccessAt: STALE, lastRowCount: 1 },
      { feedType: "CLAN_MEMBERS", scopeType: "CLAN_TAG", scopeKey: CLAN_B, lastSuccessAt: FRESH, lastRowCount: 0 },
    ];
    const reply = await (await serve()).open("/api/v1/clans?type=fwa");
    expect(reply.body.clans.map((clan: Row) => [clan.currentMembers.count, clan.currentMembers.freshness.status]))
      .toEqual([[1, "stale"], [0, "fresh"]]);
  });

  it("uses only the current CWL season and that season's current event", async () => {
    const reply = await (await serve()).open("/api/v1/clans?type=cwl");
    expectSchema(reply, "ClanDirectoryResponse");
    expect(reply.body.season).toBe("2026-12");
    expect(reply.body.clans.map((clan: Row) => [clan.tag, clan.observedCwlParticipants.count]))
      .toEqual([[CLAN_A, 1], [CLAN_C, null]]);
    expect(reply.text).not.toContain("November");
  });

  it("returns an empty CWL directory after rollover until the new season is registered", async () => {
    data.cwlTrackedClan = data.cwlTrackedClan.filter((row) => row.season !== "2026-12");
    const reply = await (await serve()).open("/api/v1/clans?type=cwl");
    expect(reply.body).toMatchObject({ season: "2026-12", clans: [], nextCursor: null });
    expectReadOnly();
  });

  it("pages deterministically and binds a cursor to its list and season", async () => {
    const api = await serve();
    const first = await api.open("/api/v1/clans?type=fwa&limit=1");
    expect(first.body.clans.map((clan: Row) => clan.tag)).toEqual([CLAN_A]);
    const second = await api.open(`/api/v1/clans?type=fwa&limit=1&cursor=${first.body.nextCursor}`);
    expect(second.body.clans.map((clan: Row) => clan.tag)).toEqual([CLAN_B]);
    expect(second.body.nextCursor).toBeNull();
    expect((await api.open(`/api/v1/clans?type=cwl&cursor=${first.body.nextCursor}`)).status).toBe(400);
    const lastSeason = Buffer.from(JSON.stringify(["clans:cwl:2026-11", STALE.getTime(), CLAN_B])).toString("base64url");
    expect((await api.open(`/api/v1/clans?type=cwl&cursor=${lastSeason}`)).status).toBe(400);
  });

  it.each([
    "", "?type=raids", "?type=fwa&type=cwl", "?type=fwa&limit=0", "?type=fwa&limit=51",
    "?type=fwa&cursor=garbage", "?type=fwa&guild=1",
  ])("rejects %j before reading", async (search) => {
    const reply = await (await serve()).open(`/api/v1/clans${search}`);
    expect(reply.status).toBe(400);
    expect(db.trackedClan.findMany).not.toHaveBeenCalled();
  });

  it("reports a database failure without its message", async () => {
    const log = vi.spyOn(dozzleLog, "error").mockImplementation(() => undefined);
    db.trackedClan.findMany.mockRejectedValue(Object.assign(new Error("host=10.0.0.1"), { code: "P1001" }));
    const reply = await (await serve()).open("/api/v1/clans?type=fwa");
    expect(reply.status).toBe(503);
    expect(reply.body.error.code).toBe("data_unavailable");
    expect(reply.text).not.toContain("10.0.0.1");
    expect(log.mock.calls.flat().join(" ")).not.toContain("10.0.0.1");
  });

  it("requires the general key", async () => {
    const api = await serve();
    expect((await api.open("/api/v1/clans?type=fwa", config.key)).status).toBe(401);
    expect((await api.call("/api/v1/clans?type=fwa", {})).status).toBe(401);
  });
});

describe("public clan badges", () => {
  it.each(["🌅", "⚔️", "👍🏽", "👨‍👩‍👧", "🇺🇸", "1️⃣"])("publishes the single emoji %s", async (badge) => {
    data.trackedClan = [{ ...data.trackedClan[0], clanBadge: ` ${badge} ` }];
    const reply = await (await serve()).open("/api/v1/clans?type=fwa");
    expect(reply.body.clans[0].badge).toBe(badge);
  });

  it.each(["9pm", "RD", "Sync 21", "🌅 21h", "🌅🌅", "1", "#", `<:badge:${PRIVATE}>`, ":badge:", "🏴\u{E0067}\u{E007F}", ""])(
    "withholds %j",
    async (badge) => {
      data.trackedClan = [{ ...data.trackedClan[0], clanBadge: badge }];
      const reply = await (await serve()).open("/api/v1/clans?type=fwa");
      expect(reply.body.clans[0].badge).toBeNull();
    },
  );
});

describe("member-restricted roster reads", () => {
  it("serves the persisted game roster of a tracked clan only", async () => {
    const api = await serve();
    const reply = await api.signed("/api/v1/clans/pqlg0289/members");
    expectSchema(reply, "ClanMembersResponse");
    expect(reply.headers["cache-control"]).toBe("no-store");
    expect(reply.body.currentMembers).toEqual({
      status: "known",
      freshness: { status: "fresh", observedAt: FRESH.toISOString() },
      truncated: false,
      accounts: [{ tag: PLAYER_A, name: "Synthetic Archer", townHall: 17 }],
    });
    expectNoPrivateValues(reply.text);

    const unsynced = await api.signed("/api/v1/clans/CUPJ0289/members");
    expect(unsynced.body.currentMembers).toMatchObject({ status: "unknown", accounts: [] });
    expect((await api.signed("/api/v1/clans/YYYY0000/members")).status).toBe(404);
    expect((await api.signed("/api/v1/clans/PQLG0289/members?limit=1")).status).toBe(400);
    expect((await api.open("/api/v1/clans/%23PQLG0289/members")).status).toBe(404);
    expectReadOnly();
  });

  it("indexes only published, live rosters of the configured guild", async () => {
    const api = await serve();
    const reply = await api.signed("/api/v1/rosters");
    expectSchema(reply, "RosterDirectoryResponse");
    expect(reply.body.rosters.map((row: Row) => row.id)).toEqual(["roster-fwa", "roster-cwl"]);
    expect(db.roster.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: {
        guildId: GUILD,
        rosterType: { in: ["CWL", "FWA"] },
        lifecycleState: { in: ["OPEN", "ACTIVE", "CLOSED"] },
        postedAt: { not: null },
      },
      take: 26,
    }));
    expect(reply.body.rosters[0]).toEqual({
      id: "roster-fwa", type: "fwa", title: null, clanTag: CLAN_B, lifecycleState: "OPEN",
      signupCount: 1, signupWindow: null,
    });
    expect(reply.body.rosters[1]).toMatchObject({
      title: "December CWL",
      signupWindow: { open: true, visitorOpensAt: null, closesAt: "2026-12-31T00:00:00.000Z" },
    });
    expectNoPrivateValues(reply.text);
    expectReadOnly();
  });

  it("pages and filters the index", async () => {
    const api = await serve();
    const first = await api.signed("/api/v1/rosters?limit=1");
    expect(first.body.rosters.map((row: Row) => row.id)).toEqual(["roster-fwa"]);
    const second = await api.signed(`/api/v1/rosters?limit=1&cursor=${first.body.nextCursor}`);
    expect(second.body.rosters.map((row: Row) => row.id)).toEqual(["roster-cwl"]);
    expect(second.body.nextCursor).toBeNull();
    expect((await api.signed("/api/v1/rosters?type=cwl")).body.rosters.map((row: Row) => row.id))
      .toEqual(["roster-cwl"]);
    expect((await api.signed(`/api/v1/rosters?type=cwl&cursor=${first.body.nextCursor}`)).status).toBe(400);
    expect((await api.signed("/api/v1/rosters?limit=51")).status).toBe(400);
    expect((await api.signed("/api/v1/rosters?user=1")).status).toBe(400);
  });

  it("separates signups, game membership and observed CWL participation", async () => {
    const api = await serve();
    const reply = await api.signed("/api/v1/rosters/roster-cwl");
    expectSchema(reply, "RosterDetailResponse");
    expect(reply.body.roster.signupCount).toBe(2);
    expect(reply.body.groups).toEqual([
      { id: "g1", name: "Confirmed", signupCount: 1 },
      { id: "g2", name: "Substitute", signupCount: 1 },
    ]);
    expect(reply.body.cwl).toEqual({
      season: "2026-12", status: "observed", eventId: "event-december",
      observedParticipantCount: 1, observedAt: FRESH.toISOString(),
    });
    // PLAYER_B played in November's event and in another clan; neither counts here.
    expect(reply.body.signups).toEqual([
      { playerTag: PLAYER_A, playerName: "Synthetic Archer", groupId: "g1", currentClanMember: true, observedInCurrentCwlEvent: true },
      { playerTag: PLAYER_B, playerName: "Synthetic Builder", groupId: "g2", currentClanMember: false, observedInCurrentCwlEvent: false },
    ]);
    expectNoPrivateValues(reply.text);
    expectReadOnly();

    const first = await api.signed("/api/v1/rosters/roster-cwl?limit=1");
    const second = await api.signed(`/api/v1/rosters/roster-cwl?limit=1&cursor=${first.body.nextCursor}`);
    expect([first.body.signups[0].playerTag, second.body.signups[0].playerTag]).toEqual([PLAYER_A, PLAYER_B]);
    expect(second.body.nextCursor).toBeNull();
    expect((await api.signed(`/api/v1/rosters/roster-fwa?cursor=${first.body.nextCursor}`)).status).toBe(400);
  });

  it("publishes literal default names for built-in FWA groups, whatever is stored", async () => {
    data.rosterGroup = [
      { id: "g3", rosterId: "roster-fwa", key: "confirmed", name: "Sync Friday 21:00 UTC", sortOrder: 0 },
      { id: "g4", rosterId: "roster-fwa", key: "substitute", name: "9pm", sortOrder: 1 },
    ];
    const reply = await (await serve()).signed("/api/v1/rosters/roster-fwa");
    expect(reply.body.groups.map((row: Row) => row.name)).toEqual(["Confirmed", "Substitute"]);
    expect(reply.text).not.toMatch(/Friday|21:00|9pm/i);
  });

  it.each([[50, false], [51, true]])("lists at most 50 of %i groups and says when it is partial", async (size, truncated) => {
    data.rosterGroup = Array.from({ length: size }, (_, index) => ({
      id: `group-${index}`, rosterId: "roster-cwl", key: `key-${index}`, name: `Group ${index}`, sortOrder: index,
    }));
    data.rosterSignup = [
      { id: "s1", rosterId: "roster-cwl", groupId: `group-${size - 1}`, playerTag: PLAYER_A, playerName: null, signedUpAt: STALE },
    ];
    const reply = await (await serve()).signed("/api/v1/rosters/roster-cwl");
    expectSchema(reply, "RosterDetailResponse");
    expect(reply.body.groups).toHaveLength(50);
    expect(reply.body.groupsTruncated).toBe(truncated);
    expect(reply.body.roster.signupCount).toBe(1);
    expect(db.rosterGroup.findMany).toHaveBeenCalledWith(expect.objectContaining({ take: 51 }));
    expect(db.rosterSignup.groupBy.mock.calls[0][0].where.groupId.in).toHaveLength(50);
  });

  it("continues by roster ID and player tag without putting timestamps in cursors", async () => {
    // Signup time order is the reverse of tag order.
    data.rosterSignup = [
      { id: "s1", rosterId: "roster-fwa", groupId: "g3", playerTag: PLAYER_B, playerName: null, signedUpAt: STALE },
      { id: "s2", rosterId: "roster-fwa", groupId: "g3", playerTag: PLAYER_A, playerName: null, signedUpAt: FRESH },
    ];
    const api = await serve();
    const decode = (cursor: string) => JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));

    const index = await api.signed("/api/v1/rosters?type=fwa&limit=1");
    expect(index.body.nextCursor).toBeNull();
    const all = await api.signed("/api/v1/rosters?limit=1");
    expect(decode(all.body.nextCursor)).toEqual([`rosters:${GUILD}:all`, "roster-fwa"]);

    const first = await api.signed("/api/v1/rosters/roster-fwa?limit=1");
    expect(decode(first.body.nextCursor)).toEqual(["signups:roster-fwa", PLAYER_A]);
    const second = await api.signed(`/api/v1/rosters/roster-fwa?limit=1&cursor=${first.body.nextCursor}`);
    expect([first.body.signups[0].playerTag, second.body.signups[0].playerTag]).toEqual([PLAYER_A, PLAYER_B]);

    const timed = Buffer.from(JSON.stringify(["signups:roster-fwa", STALE.getTime(), "s1"])).toString("base64url");
    expect((await api.signed(`/api/v1/rosters/roster-fwa?cursor=${timed}`)).status).toBe(400);
  });

  it("publishes no FWA timing or member-authored FWA text", async () => {
    const reply = await (await serve()).signed("/api/v1/rosters/roster-fwa");
    expectSchema(reply, "RosterDetailResponse");
    expect(reply.body.groups.map((row: Row) => row.name)).toEqual(["Confirmed", null]);
    expect(reply.body.cwl).toBeNull();
    expect(reply.body.roster.signupWindow).toBeNull();
    expect(reply.body.signups[0]).toMatchObject({ playerName: null, currentClanMember: null, observedInCurrentCwlEvent: null });
    expect(reply.text).not.toMatch(/9pm|sync at|2026-12-31|startsAt|endsAt/i);
  });

  it("keeps CWL participation unknown without an observed current-season event", async () => {
    data.cwlEventClan = data.cwlEventClan.filter((row) => row.season !== "2026-12");
    const reply = await (await serve()).signed("/api/v1/rosters/roster-cwl");
    expect(reply.body.cwl).toEqual({
      season: "2026-12", status: "unknown", eventId: null, observedParticipantCount: null, observedAt: null,
    });
    expect(reply.body.signups.map((row: Row) => row.observedInCurrentCwlEvent)).toEqual([null, null]);
  });

  it.each(["roster-elsewhere", "roster-draft", "roster-archived", "missing"])(
    "hides %s behind the same 404",
    async (id) => {
      const reply = await (await serve()).signed(`/api/v1/rosters/${id}`);
      expect(reply.status).toBe(404);
      expect(db.rosterSignup.findMany).not.toHaveBeenCalled();
    },
  );

  const PROTECTED = ["/api/v1/clans/PQLG0289/members", "/api/v1/rosters", "/api/v1/rosters/roster-cwl"];

  /** Purpose: assert no protected table was read. */
  function expectNoDataRead(): void {
    for (const model of ["roster", "rosterSignup", "fwaClanMemberCurrent", "trackedClan"]) {
      expect(db[model].findMany).not.toHaveBeenCalled();
      expect(db[model].findFirst).not.toHaveBeenCalled();
      expect(db[model].findUnique).not.toHaveBeenCalled();
    }
  }

  it.each(PROTECTED)("refuses wrong credentials and scopes on %s", async (path) => {
    const api = await serve();
    expect((await api.open(path)).status).toBe(401);
    expect((await api.open(path, config.key)).status).toBe(401);
    expect((await api.signed(path, identity("members:read:self"))).status).toBe(401);
    expect((await api.signed(path, identity("rosters:read:member", { guild: OTHER_GUILD }))).status).toBe(401);
    const once = identity();
    expect((await api.signed(path, once)).status).toBe(200);
    vi.clearAllMocks();
    expect((await api.signed(path, once)).status).toBe(401);
    expectNoDataRead();
  });

  it("refuses a roster delegation on member context", async () => {
    expect((await (await serve()).signed("/api/v1/members/me")).status).toBe(401);
  });

  it.each(PROTECTED)("rechecks membership and role on every request to %s", async (path) => {
    const api = await serve();
    expect((await api.signed(path)).status).toBe(200);
    vi.clearAllMocks();

    api.member.roles.cache = new Map([["100000000000000005", { id: "100000000000000005", name: "Member" }]]);
    const removed = await api.signed(path);
    expect([removed.status, removed.body.error.code]).toEqual([403, "forbidden"]);

    api.member.roles.cache = new Map([[ROLE, { id: ROLE, name: "Member" }]]);
    api.member.pending = true;
    expect((await api.signed(path)).status).toBe(403);

    api.guild.members.fetch.mockRejectedValue(Object.assign(new Error("Unknown Member"), { code: 10007 }));
    expect((await api.signed(path)).status).toBe(403);

    api.guild.members.fetch.mockRejectedValue(new Error("discord outage"));
    expect((await api.signed(path)).status).toBe(503);
    expectNoDataRead();
  });

  it("keeps the routes absent until a roster role allowlist is configured", async () => {
    const api = await serve({ rosterRoleIds: undefined });
    for (const path of PROTECTED) {
      expect((await api.open(path)).status).toBe(404);
      expect((await api.signed(path)).status).toBe(401);
    }
    expect((await api.signed("/api/v1/members/me", identity("members:read:self"))).status).toBe(200);
  });

  it("only allows GET and logs fixed route names without identifiers", async () => {
    const api = await serve();
    const post = await api.call("/api/v1/rosters", { Authorization: `Bearer ${config.key}` }, "POST");
    expect(post.status).toBe(405);
    await api.signed("/api/v1/clans/PQLG0289/members");
    await api.signed("/api/v1/rosters/roster-cwl");
    expect(api.logs.map((entry) => entry.route)).toEqual(["rosters", "clan_members", "roster_detail"]);
    expect(JSON.stringify(api.logs)).not.toMatch(new RegExp(`PQLG0289|roster-cwl|${USER}|cursor`));
  });
});

describe("member-restricted FWA weight health", () => {
  const PATH = "/api/v1/fwa/weight-health";
  it("returns shared classifications, unknown dates and page-scoped summaries", async () => {
    seedWeightHealthClans();
    const api = await serve();
    const reply = await api.signed(`${PATH}?limit=4`, identity("fwa-weight-health:read:member"));
    expectSchema(reply, "FwaWeightHealthResponse");
    expect(reply.body.clans.map((row: Row) => [row.healthState, row.submissionZone])).toEqual([
      ["recent", "current"], ["severely_outdated", "yellow"], ["severely_outdated", "red"], ["unknown", "unknown"],
    ]);
    expect(reply.body.summary).toMatchObject({ scope: "page", count: 4, healthStateCounts: { recent: 1, severely_outdated: 2, unknown: 1 } });
    expect(reply.body.clans[3].sourceObservedAt).toBeNull();
    expect(reply.body.asOf).toBe(NOW.toISOString());
    expect(db.fwaClanCatalog.findMany).toHaveBeenCalledTimes(1);
    expect(db.fwaClanCatalog.findMany.mock.calls[0][0].where.clanTag.in).toEqual([CLAN_A, CLAN_B, CLAN_C, CLAN_D]);
    expectReadOnly();
  });

  it("covers exact and fractional HTTP boundaries at 7, 28, 30 and 42 days plus a missing date", async () => {
    const ages: Array<number | null> = [6.999, 7, 7.001, 27.999, 28, 29.999, 30, 41.999, 42, null];
    const tags = [CLAN_A, CLAN_B, CLAN_C, CLAN_D, "#PYLQ0289", "#QGRJ2222", "#CUPJ2222", "#LQ0GJ22P", "#Y0CUV9LJ", "#2Y0PQLP9"];
    data.trackedClan = tags.map((tag, index) => ({ tag, name: `Boundary ${index}`, createdAt: new Date(NOW.getTime() + index) }));
    data.fwaClanCatalog = ages.flatMap((ageDays, index) => ageDays === null ? [] : [{
      clanTag: tags[index], weightSubmitDate: new Date(NOW.getTime() - ageDays * 24 * 60 * 60 * 1000),
    }]);

    const reply = await (await serve()).signed(`${PATH}?limit=50`, identity("fwa-weight-health:read:member"));
    expect(reply.status).toBe(200);
    expect(reply.body.clans.map((row: Row) => [row.healthState, row.submissionZone])).toEqual([
      ["recent", "current"], ["recent", "current"], ["outdated", "current"],
      ["outdated", "current"], ["outdated", "yellow"], ["outdated", "yellow"],
      ["severely_outdated", "yellow"], ["severely_outdated", "yellow"],
      ["severely_outdated", "red"], ["unknown", "unknown"],
    ]);
    expect(reply.body.clans[9]).toMatchObject({ weightSubmitDate: null, ageDays: null });
  });

  it("bounds tracked clan names in the HTTP response", async () => {
    data.trackedClan = [{ tag: CLAN_A, name: "A".repeat(101), createdAt: new Date(NOW) }];
    data.fwaClanCatalog = [];

    const reply = await (await serve()).signed(PATH, identity("fwa-weight-health:read:member"));

    expect(reply.status).toBe(200);
    expect(reply.body.clans[0].name).toBe("A".repeat(100));
  });

  it("uses the Vercel example's dedicated scope against the real HTTP listener", async () => {
    const api = await serve();
    vi.spyOn(Date, "now").mockReturnValue(NOW.getTime());
    vi.stubEnv("DUSK_API_URL", `${api.base}/api/v1`);
    vi.stubEnv("DUSK_MEMBER_API_KEY", config.key);
    vi.stubEnv("DUSK_MEMBER_API_SIGNING_SECRET", config.signingSecret);
    vi.stubEnv("DUSK_MEMBER_API_GUILD_ID", config.guildId);
    const result = await fetchDuskFwaWeightHealth({ id: USER }, { limit: 1 });
    expect(result).toMatchObject({ status: 200, data: { apiVersion: "v1", clans: [{ tag: CLAN_A }], summary: { scope: "page", count: 1 } } });
  });

  it("paginates deterministically, scopes cursors, and returns 404 for untracked tags", async () => {
    seedWeightHealthClans();
    const api = await serve();
    const first = await api.signed(`${PATH}?limit=2`, identity("fwa-weight-health:read:member"));
    expect(first.body.clans).toHaveLength(2);
    expect(first.body.summary.count).toBe(2);
    expect(first.body.nextCursor).toBeTruthy();
    const second = await api.signed(`${PATH}?limit=2&cursor=${first.body.nextCursor}`, identity("fwa-weight-health:read:member"));
    expect(second.body.clans.map((row: Row) => row.tag)).toEqual([CLAN_C, CLAN_D]);
    expect(second.body.nextCursor).toBeNull();
    expect((await api.signed(`${PATH}?tag=%23${CLAN_A.slice(1)}&limit=1`, identity("fwa-weight-health:read:member"))).body.clans).toHaveLength(1);
    const unknown = await api.signed(`${PATH}?tag=%23PQLG0288`, identity("fwa-weight-health:read:member"));
    expect(unknown.body).toMatchObject({ error: { code: "not_found" } });
    expect((await api.signed(`${PATH}?tag=%23${CLAN_A.slice(1)}&cursor=${first.body.nextCursor}`, identity("fwa-weight-health:read:member"))).status).toBe(400);
  });

  it.each([new Date(Number.NaN), new Date(NOW.getTime() + 1)])(
    "classifies invalid or future persisted dates as unknown (%s)", async (weightSubmitDate) => {
      data.fwaClanCatalog = [{ clanTag: CLAN_A, weightSubmitDate }];
      const reply = await (await serve()).signed(PATH, identity("fwa-weight-health:read:member"));
      expect(reply.body.clans[0]).toMatchObject({
        tag: CLAN_A, weightSubmitDate: null, ageDays: null, healthState: "unknown", submissionZone: "unknown",
      });
    },
  );

  it("requires its own scope, fresh approved role and default-off allowlist", async () => {
    const api = await serve();
    expect((await api.open(PATH, config.key)).status).toBe(401);
    expect((await api.signed(PATH, identity("rosters:read:member"))).status).toBe(401);
    expect((await api.signed(PATH, identity("fwa-weight-health:read:member"))).status).toBe(200);
    api.member.roles.cache = new Map();
    expect((await api.signed(PATH, identity("fwa-weight-health:read:member"))).status).toBe(403);
    const disabled = await serve({ weightHealthRoleIds: undefined });
    expect((await disabled.open(PATH)).status).toBe(404);
  });
});

describe("roster disclosure configuration", () => {
  it.each([
    [undefined, null],
    ["  ", null],
    [`${ROLE}, ${ROLE}`, [ROLE]],
    [GUILD, "invalid_config"],
    ["Member", "invalid_config"],
    [`${ROLE},`, "invalid_config"],
  ])("reads %j", (value, expected) => {
    expect(resolveDisclosureRoleIds({ DUSK_API_ROSTER_ROLE_IDS: value }, "DUSK_API_ROSTER_ROLE_IDS", GUILD)).toEqual(expected);
  });
});

describe("FWA weight-health disclosure configuration", () => {
  it.each([
    [undefined, null],
    ["  ", null],
    [`${ROLE}, ${ROLE}`, [ROLE]],
    [GUILD, "invalid_config"],
    ["Member", "invalid_config"],
    [`${ROLE},`, "invalid_config"],
  ])("reads %j", (value, expected) => {
    expect(resolveDisclosureRoleIds({ DUSK_API_WEIGHT_HEALTH_ROLE_IDS: value }, "DUSK_API_WEIGHT_HEALTH_ROLE_IDS", GUILD)).toEqual(expected);
  });
});

describe("Vercel examples and synthetic responses", () => {
  it.each([
    ["clans-fwa.json", "ClanDirectoryResponse"],
    ["clans-cwl.json", "ClanDirectoryResponse"],
    ["clan-members.json", "ClanMembersResponse"],
    ["rosters.json", "RosterDirectoryResponse"],
    ["roster-detail.json", "RosterDetailResponse"],
    ["fwa-weight-health.json", "FwaWeightHealthResponse"],
  ])("%s matches the OpenAPI schema", (file, schema) => {
    expect(schemaErrors(example(file), openapi.components.schemas[schema])).toEqual([]);
  });

  it("run against the real listener", async () => {
    const api = await serve();
    vi.spyOn(Date, "now").mockReturnValue(NOW.getTime());
    vi.stubEnv("DUSK_API_URL", `${api.base}/api/v1`);
    vi.stubEnv("DUSK_API_KEY", GENERAL_KEY);
    vi.stubEnv("DUSK_MEMBER_API_KEY", config.key);
    vi.stubEnv("DUSK_MEMBER_API_SIGNING_SECRET", config.signingSecret);
    vi.stubEnv("DUSK_MEMBER_API_GUILD_ID", GUILD);

    const directory = await fetchDuskClans("fwa");
    expect(directory.clans.map((clan: Row) => clan.tag)).toEqual([CLAN_A, CLAN_B]);
    const detail = await fetchDuskRosterData({ id: USER }, "/rosters/roster-cwl", { limit: 1 });
    expect(detail.data.signups).toHaveLength(1);
    await expect(fetchDuskRosterData({ id: USER }, "/members/me")).rejects.toThrow("Unsupported");
  });
});
