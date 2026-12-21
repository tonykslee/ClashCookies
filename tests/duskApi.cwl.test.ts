import { createHmac, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { request } from "node:http";
import type http from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDuskApiServer, type DuskApiRequestLog } from "../src/services/api/DuskApiServer";
import { cwlStateService } from "../src/services/CwlStateService";
import type { MemberContextDependencies } from "../src/services/api/memberContextResource";
import { resolveDisclosureRoleIds } from "../src/services/api/memberIdentity";

/**
 * The global client exposes only `$transaction`, so a CWL read outside the snapshot fails.
 * Every write method exists so the tests can prove none is called.
 */
const store = vi.hoisted(() => {
  const methods = [
    "findMany", "findFirst", "findUnique", "count", "groupBy",
    "create", "createMany", "update", "updateMany", "upsert", "delete", "deleteMany",
  ];
  const models = [
    "cwlTrackedClan", "cwlEventClan", "cwlRotationPlan", "cwlRotationPlanDay", "currentCwlRound",
    "cwlRoundMemberCurrent", "currentCwlPrepSnapshot", "cwlRoundHistory", "cwlRoundMemberHistory",
    "cwlSeasonRosterState", "cwlPlayerClanSeason", "playerLink", "playerCurrent", "rosterSignup",
    "fwaClanMemberCurrent",
  ];
  const tx: Record<string, Record<string, any>> = {};
  for (const model of models) {
    tx[model] = {};
    for (const method of methods) tx[model][method] = vi.fn();
  }
  return { tx, $transaction: vi.fn() };
});
/** Global delegates stay off for API reads; a test enables them for the command's own reader. */
const globalClient = vi.hoisted(() => ({ enabled: false }));
vi.mock("../src/prisma", () => ({
  prisma: new Proxy({ $transaction: store.$transaction } as Record<string, unknown>, {
    get: (target, name: string) => target[name] ?? (globalClient.enabled ? store.tx[name] : undefined),
  }),
}));

const { fetchDuskCwlData } = require("../docs/api/examples/rising-dawn-member-context.cjs");
const openapi = JSON.parse(readFileSync(join(process.cwd(), "docs/api/openapi.json"), "utf8"));
const example = (name: string) =>
  JSON.parse(readFileSync(join(process.cwd(), "docs/api/examples", name), "utf8"));

const NOW = new Date("2026-12-05T18:00:00.000Z");
const FRESH = new Date("2026-12-05T17:00:00.000Z");
const STALE = new Date("2026-12-04T12:00:00.000Z");
const START = new Date("2026-12-05T06:00:00.000Z");
const END = new Date("2026-12-06T06:00:00.000Z");
const GUILD = "100000000000000002";
const OTHER_GUILD = "100000000000000077";
const USER = "100000000000000001";
const ROLE = "100000000000000003";
const ROSTER_ONLY_ROLE = "100000000000000004";
const PRIVATE = "999999999999999999";
const GENERAL_KEY = "synthetic-general-key-for-cwl-tests";
const config = {
  key: randomBytes(32).toString("base64url"),
  signingSecret: randomBytes(32).toString("base64url"),
  guildId: GUILD,
  roleIds: [ROLE],
};

const CLAN = "#PQLG0289";
const NO_EVENT_CLAN = "#CUPJ0289";
const A = "#PYLQ0289";
const B = "#QGRJ2222";
const C = "#VVVV2222";
const BASE = "/api/v1/cwl/clans/PQLG0289";
const PATHS = [`${BASE}/rotation`, `${BASE}/round`, `${BASE}/participants`];

type Row = Record<string, any>;
let data: Record<string, Row[]>;

/** Purpose: evaluate the subset of Prisma filters the CWL reads use, so bad filters fail tests. */
function matches(row: Row, where: Row = {}): boolean {
  return Object.entries(where).every(([field, condition]) => {
    if (field === "season_tag" || field.startsWith("eventInstanceId_")) return matches(row, condition);
    const value = row[field];
    if (condition === null || typeof condition !== "object") return value === condition;
    return Object.entries(condition).every(([operator, operand]: [string, any]) => {
      if (operator === "in") return operand.includes(value);
      if (operator === "gt") return value > operand;
      if (operator === "gte") return value >= operand;
      if (operator === "lte") return value <= operand;
      throw new Error(`unsupported filter on ${field}`);
    });
  });
}

/** Purpose: apply where, orderBy, take and select (including ordered relations) to synthetic rows. */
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
  return sorted.slice(0, args.take).map((row) => args.select
    ? Object.fromEntries(Object.entries(args.select).map(([key, value]) => {
        if (typeof value !== "object") return [key, row[key]];
        // A list relation is queried; a single related record is passed through.
        return [key, Array.isArray(row[key]) ? query(row[key], value as Row) : row[key]];
      }))
    : row);
}

/** Purpose: build one stored member row including columns that must stay private. */
function member(roundDay: number, playerTag: string, attacksUsed: number, extra: Row = {}): Row {
  return {
    eventInstanceId: "event-december", season: "2026-12", clanTag: CLAN, roundDay, playerTag,
    playerName: `Synthetic ${playerTag.slice(1, 3)}`, mapPosition: playerTag === A ? 1 : 2, townHall: 17,
    attacksUsed, attacksAvailable: 1, stars: 0, destruction: 0, subbedIn: true, subbedOut: false,
    ...extra,
  };
}

/** Purpose: build one stored round header. */
function round(roundDay: number, roundState: string, extra: Row = {}): Row {
  return {
    eventInstanceId: "event-december", season: "2026-12", clanTag: CLAN, roundDay, clanName: "Synthetic Dawn",
    opponentTag: "#QGRJ0289", opponentName: "Synthetic Rival", roundState, leagueGroupState: "inWar",
    teamSize: 2, attacksPerMember: 1, preparationStartTime: STALE, startTime: START, endTime: END,
    sourceUpdatedAt: FRESH, ...extra,
  };
}

/** Purpose: build one stored plan day. */
function planDay(planId: string, roundDay: number, tags: string[]): Row {
  return {
    planId, roundDay, lineupSize: tags.length, metadata: { note: PRIVATE, weight: 987654 },
    members: tags.map((playerTag, assignmentOrder) => ({
      playerTag, playerName: `Planned ${playerTag.slice(1, 3)}`, assignmentOrder, manualOverride: true,
    })),
  };
}

/** Purpose: reset one synthetic event: days 1-2 ended, day 3 in battle, day 4 in preparation. */
function seed(): void {
  const plan = (id: string, version: number, isActive: boolean) => ({
    id, eventInstanceId: "event-december", clanTag: CLAN, season: "2026-12", version, isActive,
    rosterSize: 3, excludedPlayerTags: ["#LLLL2222"], warningSummary: `warning ${PRIVATE}`,
    metadata: { weight: 987654 }, createdAt: STALE, updatedAt: FRESH,
  });
  const eventRow = (clanTag: string, id: string, season: string) => ({
    clanTag, season, isCurrent: true,
    eventInstance: { id, season, anchorWarTag: "#A", firstObservedAt: STALE, lastObservedAt: FRESH },
  });
  data = {
    cwlTrackedClan: [
      { season: "2026-12", tag: CLAN, name: "Synthetic Dawn" },
      { season: "2026-12", tag: NO_EVENT_CLAN, name: "Synthetic Night" },
      { season: "2026-11", tag: "#QGRJ0289", name: "November only" },
    ],
    cwlEventClan: [eventRow(CLAN, "event-december", "2026-12"), eventRow(NO_EVENT_CLAN, "event-november", "2026-11")],
    cwlRotationPlan: [plan("plan-1", 1, false), plan("plan-2", 2, true)],
    cwlRotationPlanDay: [
      planDay("plan-1", 1, [C]),
      planDay("plan-2", 3, [A, C]),
      planDay("plan-2", 2, [A, B]),
      planDay("plan-2", 4, [B, C]),
    ],
    currentCwlRound: [round(3, "inWar")],
    cwlRoundMemberCurrent: [member(3, A, 0), member(3, B, 1)],
    cwlRoundHistory: [round(1, "warEnded", { sourceUpdatedAt: STALE }), round(2, "warEnded", { sourceUpdatedAt: STALE })],
    cwlRoundMemberHistory: [member(1, A, 1), member(1, B, 1), member(2, A, 1), member(2, C, 0)],
    currentCwlPrepSnapshot: [
      round(4, "preparation", {
        startTime: END,
        endTime: new Date("2026-12-07T06:00:00.000Z"),
        lineupJson: [B, C].map((playerTag) => ({ playerTag, playerName: "Prep", mapPosition: 1, townHall: 16 })),
      }),
    ],
    cwlSeasonRosterState: [
      { eventInstanceId: "event-december", clanTag: CLAN, season: "2026-12", reconciledAt: FRESH },
    ],
    cwlPlayerClanSeason: [
      [C, 1, 2], [A, 3, 3], [B, 2, 3],
    ].map(([playerTag, daysParticipated, lastRoundDay]) => ({
      eventInstanceId: "event-december", season: "2026-12", cwlClanTag: CLAN, playerTag,
      playerName: `Synthetic ${String(playerTag).slice(1, 3)}`, townHall: 17, daysParticipated, lastRoundDay,
    })),
    playerLink: [], playerCurrent: [], rosterSignup: [], fwaClanMemberCurrent: [],
  };
}

const servers: http.Server[] = [];

beforeEach(() => {
  vi.resetAllMocks();
  globalClient.enabled = false;
  seed();
  store.$transaction.mockImplementation(async (work: (tx: unknown) => unknown) => work(store.tx));
  for (const [model, methods] of Object.entries(store.tx)) {
    methods.findMany.mockImplementation(async (args: Row) => query(data[model], args));
    methods.findFirst.mockImplementation(async (args: Row) => query(data[model], args)[0] ?? null);
    methods.findUnique.mockImplementation(async (args: Row) => query(data[model], args)[0] ?? null);
    methods.count.mockImplementation(async (args: Row) => query(data[model], { where: args.where }).length);
  }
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
async function serve(options: { cwlRoleIds?: string[]; rosterRoleIds?: string[]; now?: Date } = { cwlRoleIds: [ROLE] }) {
  const roles = (...ids: string[]) => new Map(ids.map((id) => [id, { id, name: "Member" }]));
  const guildMember: Row = { id: USER, pending: false, roles: { cache: roles(ROLE) } };
  const guild = { id: GUILD, available: true, members: { fetch: vi.fn() } };
  guildMember.guild = guild;
  guild.members.fetch.mockResolvedValue(guildMember);
  const client = {
    isReady: () => true,
    guilds: { cache: { get: (id: string) => (id === GUILD ? guild : undefined) } },
  } as unknown as MemberContextDependencies["client"];
  const logs: DuskApiRequestLog[] = [];
  const server = createDuskApiServer({
    keys: [GENERAL_KEY],
    commands: [],
    memberContext: {
      config, readers: { client }, cwlRoleIds: options.cwlRoleIds, rosterRoleIds: options.rosterRoleIds,
    },
    now: () => options.now ?? NOW,
    recordRequest: (entry) => logs.push(entry),
  });
  servers.push(server);
  await listenOnFetchablePort(server);
  logs.length = 0; // Drop the port probe.
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  /** Purpose: call one route and decode the reply. */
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
  const signed = (path: string, token = identity()) => call(path, {
    Authorization: `Bearer ${config.key}`,
    "Dusk-Identity": token,
  });
  /** Purpose: change the roles Discord reports on the next request. */
  const setRoles = (...ids: string[]) => { guildMember.roles.cache = roles(...ids); };
  return { base, call, open, signed, logs, guild, setRoles };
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

/** Purpose: assert a documented success payload that carries no private stored value. */
function expectSchema(reply: { status: number; body: unknown; text?: string }, name: string): void {
  expect(reply.status).toBe(200);
  expect(schemaErrors(reply.body, openapi.components.schemas[name])).toEqual([]);
  expect(reply.text ?? "").not.toMatch(new RegExp(`${PRIVATE}|987654|weight|warning|excluded|LLLL2222|discord`, "i"));
}

/** Purpose: prove no request wrote anything or touched private or unrelated tables. */
function expectReadOnly(): void {
  for (const methods of Object.values(store.tx)) {
    for (const write of ["create", "createMany", "update", "updateMany", "upsert", "delete", "deleteMany"]) {
      expect(methods[write]).not.toHaveBeenCalled();
    }
  }
  for (const model of ["playerLink", "playerCurrent", "rosterSignup", "fwaClanMemberCurrent"]) {
    for (const method of Object.values(store.tx[model])) expect(method).not.toHaveBeenCalled();
  }
}

/** Purpose: list the reads one request made, as `model.method` in call order. */
function reads(): string[] {
  return Object.entries(store.tx)
    .flatMap(([model, methods]) => Object.entries(methods).flatMap(([method, fn]) =>
      fn.mock.invocationCallOrder.map((order: number) => ({ order, name: `${model}.${method}` }))))
    .sort((left, right) => left.order - right.order)
    .map((entry) => entry.name);
}

const tags = (rows: Row[]) => rows.map((row) => row.tag);

describe("CWL disclosure boundary", () => {
  it("stays absent until CWL roles are approved, even with roster access configured", async () => {
    for (const options of [{}, { rosterRoleIds: [ROLE] }]) {
      const api = await serve(options);
      for (const path of PATHS) {
        expect((await api.open(path)).status).toBe(404);
        expect((await api.signed(path)).status).toBe(401);
      }
    }
    expect(store.$transaction).not.toHaveBeenCalled();
  });

  it.each(PATHS)("refuses wrong credentials, scopes, guilds and replays on %s", async (path) => {
    const api = await serve();
    expect((await api.open(path)).status).toBe(401);
    expect((await api.open(path, config.key)).status).toBe(401);
    expect((await api.signed(path, identity("members:read:self"))).status).toBe(401);
    expect((await api.signed(path, identity("rosters:read:member", { guild: OTHER_GUILD }))).status).toBe(401);
    expect(store.$transaction).not.toHaveBeenCalled();
    const once = identity();
    expect((await api.signed(path, once)).status).toBe(200);
    expect((await api.signed(path, once)).status).toBe(401);
  });

  it.each(PATHS)("rechecks the CWL role on every request to %s", async (path) => {
    const api = await serve({ cwlRoleIds: [ROLE], rosterRoleIds: [ROSTER_ONLY_ROLE] });
    expect((await api.signed(path)).status).toBe(200);
    store.$transaction.mockClear();

    api.setRoles(ROSTER_ONLY_ROLE);
    const rosterOnly = await api.signed(path);
    expect([rosterOnly.status, rosterOnly.body.error.code]).toEqual([403, "forbidden"]);

    api.guild.members.fetch.mockRejectedValue(Object.assign(new Error("Unknown Member"), { code: 10007 }));
    expect((await api.signed(path)).status).toBe(403);
    api.guild.members.fetch.mockRejectedValue(new Error("discord outage"));
    expect((await api.signed(path)).status).toBe(503);
    expect(store.$transaction).not.toHaveBeenCalled();
  });

  it("only allows GET, never caches and logs fixed route names without identifiers", async () => {
    const api = await serve();
    expect((await api.call(PATHS[0], { Authorization: `Bearer ${config.key}` }, "POST")).status).toBe(405);
    api.logs.length = 0;
    for (const path of PATHS) {
      expect((await api.signed(path)).headers["cache-control"]).toBe("no-store");
    }
    expect(api.logs.map((entry) => entry.route)).toEqual(["cwl_rotation", "cwl_round", "cwl_participants"]);
    expect(JSON.stringify(api.logs)).not.toMatch(new RegExp(`PQLG0289|${USER}|event-december`));
  });

  it("reports a database failure as unavailable without its message", async () => {
    store.$transaction.mockRejectedValue(Object.assign(new Error(`postgres://u:${PRIVATE}@host`), { code: "P1001" }));
    const reply = await (await serve()).signed(PATHS[1]);
    expect([reply.status, reply.body.error.code]).toEqual([503, "data_unavailable"]);
    expect(reply.text).not.toContain(PRIVATE);
  });

  it.each([
    [undefined, null],
    [`${ROLE}`, [ROLE]],
    [GUILD, "invalid_config"],
    ["everyone", "invalid_config"],
  ])("reads the CWL allowlist %j on its own", (value, expected) => {
    const env = { DUSK_API_CWL_ROLE_IDS: value, DUSK_API_ROSTER_ROLE_IDS: ROSTER_ONLY_ROLE };
    expect(resolveDisclosureRoleIds(env, "DUSK_API_CWL_ROLE_IDS", GUILD)).toEqual(expected);
  });
});

describe("clan and event scope", () => {
  it.each(["QGRJ0289", "LQGR0289"])("answers 404 for %s, which is not registered this season", async (tag) => {
    const api = await serve();
    for (const resource of ["rotation", "round", "participants"]) {
      expect((await api.signed(`/api/v1/cwl/clans/${tag}/${resource}`)).status).toBe(404);
    }
    expect(store.tx.cwlEventClan.findMany).not.toHaveBeenCalled();
  });

  it("reports no event instead of another season's event", async () => {
    const api = await serve();
    const base = "/api/v1/cwl/clans/CUPJ0289";
    const rotation = await api.signed(`${base}/rotation?day=1`);
    const current = await api.signed(`${base}/round`);
    const participants = await api.signed(`${base}/participants`);
    expectSchema(rotation, "CwlRotationResponse");
    expectSchema(current, "CwlRoundResponse");
    expectSchema(participants, "CwlParticipantsResponse");
    expect([rotation.body.status, current.body.status, participants.body.status])
      .toEqual(["no_event", "no_event", "no_event"]);
    expect([rotation.body.eventInstanceId, participants.body.participantCount]).toEqual([null, null]);
    expect(store.tx.currentCwlRound.findUnique).not.toHaveBeenCalled();
    expect(store.tx.cwlRotationPlan.findFirst).not.toHaveBeenCalled();
  });

  it("reads each request from one repeatable-read snapshot", async () => {
    const api = await serve();
    for (const path of PATHS) await api.signed(path);
    expect(store.$transaction.mock.calls.map((call) => call[1])).toEqual(
      Array(3).fill({ isolationLevel: "RepeatableRead" }),
    );
    expectReadOnly();
  });

  it("ignores evidence stored for another event after a rollover", async () => {
    data.cwlEventClan[0].eventInstance.id = "event-next";
    const api = await serve();
    const rotation = await api.signed(`${BASE}/rotation?day=3`);
    const current = await api.signed(`${BASE}/round`);
    const participants = await api.signed(`${BASE}/participants`);
    expect([rotation.body.status, rotation.body.observed.status]).toEqual(["no_plan", "unknown"]);
    expect([current.body.status, current.body.round]).toEqual(["unknown", null]);
    expect([participants.body.status, participants.body.participants]).toEqual(["unknown", []]);
  });
});

describe("rotation", () => {
  it("serves the active plan version with starters and substitutes, without observations", async () => {
    const reply = await (await serve()).signed(`${BASE}/rotation`);
    expectSchema(reply, "CwlRotationResponse");
    expect(reply.body.plan).toEqual({ version: 2, createdAt: STALE.toISOString() });
    expect(reply.body.days.map((day: Row) => day.roundDay)).toEqual([2, 3, 4]);
    expect(reply.body.days[0].planned).toEqual([
      { tag: A, name: "Planned PY", assignment: "starting" },
      { tag: B, name: "Planned QG", assignment: "starting" },
      { tag: C, name: "Planned VV", assignment: "substitute" },
    ]);
    expect(reply.body.observed).toBeNull();
    expect(reads()).toEqual([
      "cwlTrackedClan.findUnique", "cwlEventClan.findMany", "cwlRotationPlan.findFirst",
      "cwlRotationPlanDay.findMany",
    ]);
    expectReadOnly();
  });

  it("reports a replaced plan version on the next request", async () => {
    const api = await serve();
    data.cwlRotationPlan[1].isActive = false;
    data.cwlRotationPlan.push({ ...data.cwlRotationPlan[1], id: "plan-3", version: 3, isActive: true });
    data.cwlRotationPlanDay.push(planDay("plan-3", 3, [B]));
    const reply = await api.signed(`${BASE}/rotation`);
    expect(reply.body.plan.version).toBe(3);
    expect(reply.body.days).toHaveLength(1);
  });

  it("keeps planned and observed lineups separate for a completed day", async () => {
    const reply = await (await serve()).signed(`${BASE}/rotation?day=2`);
    expectSchema(reply, "CwlRotationResponse");
    expect(reply.body.days.map((day: Row) => day.roundDay)).toEqual([2]);
    expect(tags(reply.body.days[0].planned.filter((row: Row) => row.assignment === "starting"))).toEqual([A, B]);
    expect(reply.body.observed).toMatchObject({ roundDay: 2, status: "observed", source: "completed_round" });
    expect(tags(reply.body.observed.round.lineup)).toEqual([A, C]);
    expect(reply.body.observed.round).toMatchObject({
      phase: "ended", attacksUsed: 1, attacksAvailable: 2, attacksRemaining: null,
      freshness: { status: "stale" },
    });
  });

  it("uses the current round for the battle day and the snapshot for the overlapping preparation", async () => {
    const api = await serve();
    const battle = await api.signed(`${BASE}/rotation?day=3`);
    expect(battle.body.observed).toMatchObject({ source: "current_round", round: { phase: "battle_day" } });
    const prep = await api.signed(`${BASE}/rotation?day=4`);
    expectSchema(prep, "CwlRotationResponse");
    expect(prep.body.observed).toMatchObject({
      source: "preparation_snapshot",
      round: { phase: "preparation", attacksUsed: null, attacksAvailable: null, attacksRemaining: null },
    });
    expect(prep.body.observed.round.lineup.map((row: Row) => row.attacksRemaining)).toEqual([null, null]);
  });

  it("leaves an unobserved day unknown and keeps observations when there is no plan", async () => {
    const api = await serve();
    const future = await api.signed(`${BASE}/rotation?day=7`);
    expect(future.body.observed).toEqual({ roundDay: 7, status: "unknown", source: null, round: null });
    expect(future.body.days).toEqual([]);

    data.cwlRotationPlan = [];
    const unplanned = await api.signed(`${BASE}/rotation?day=3`);
    expectSchema(unplanned, "CwlRotationResponse");
    expect([unplanned.body.status, unplanned.body.plan, unplanned.body.days]).toEqual(["no_plan", null, []]);
    expect(unplanned.body.observed.status).toBe("observed");
  });

  it("treats a round header without stored members as unobserved", async () => {
    data.cwlRoundMemberHistory = [];
    const reply = await (await serve()).signed(`${BASE}/rotation?day=2`);
    expect(reply.body.observed.status).toBe("unknown");
  });

  it.each(["day=0", "day=8", "day=2x", "day=1&day=2", "season=2026-11"])("rejects ?%s before reading", async (query) => {
    const reply = await (await serve()).signed(`${BASE}/rotation?${query}`);
    expect(reply.status).toBe(400);
    expect(store.$transaction).not.toHaveBeenCalled();
  });
});

describe("current round and remaining attacks", () => {
  /** Purpose: read the round endpoint after the test has arranged stored evidence. */
  async function readRound(now?: Date) {
    const api = await serve({ cwlRoleIds: [ROLE], now });
    const reply = await api.signed(`${BASE}/round`, identity("rosters:read:member", now
      ? { iat: Math.floor(now.getTime() / 1000), exp: Math.floor(now.getTime() / 1000) + 30 }
      : {}));
    expectSchema(reply, "CwlRoundResponse");
    return reply.body;
  }

  it("counts observed battle-day attacks, including a real zero, and lists the next preparation", async () => {
    const body = await readRound();
    expect(body.status).toBe("battle_day");
    expect(body.round).toMatchObject({
      roundDay: 3, teamSize: 2, lineupComplete: true, endsAt: END.toISOString(),
      attacksUsed: 1, attacksAvailable: 2, attacksRemaining: 1, freshness: { status: "fresh" },
    });
    expect(body.round.lineup.map((row: Row) => [row.tag, row.attacksUsed, row.attacksRemaining]))
      .toEqual([[A, 0, 1], [B, 1, 0]]);
    expect(body.nextPreparation).toMatchObject({ roundDay: 4, phase: "preparation", attacksRemaining: null });
    expect(reads()).toEqual([
      "cwlTrackedClan.findUnique", "cwlEventClan.findMany", "currentCwlRound.findUnique",
      "cwlRoundMemberCurrent.findMany", "currentCwlPrepSnapshot.findUnique",
    ]);
    expectReadOnly();
  });

  it("publishes no attack counts from a preparation placeholder", async () => {
    data.currentCwlRound = [round(3, "preparation", { startTime: END })];
    data.cwlRoundMemberCurrent = [member(3, A, 0, { attacksAvailable: 0 }), member(3, B, 0, { attacksAvailable: 0 })];
    const body = await readRound();
    expect(body.status).toBe("preparation");
    expect(body.round).toMatchObject({ attacksUsed: null, attacksAvailable: null, attacksRemaining: null });
    expect(body.round.lineup[0]).toMatchObject({ attacksUsed: null, attacksAvailable: null, attacksRemaining: null });
  });

  it("drops contradictory counts and publishes no totals", async () => {
    data.cwlRoundMemberCurrent = [member(3, A, 2), member(3, B, 1)];
    const body = await readRound();
    expect(body.round.lineup.map((row: Row) => row.attacksRemaining)).toEqual([null, 0]);
    expect([body.round.attacksUsed, body.round.attacksRemaining]).toEqual([null, null]);
  });

  it("keeps an observed current-season round unknown for attacks when no member evidence exists", async () => {
    data.cwlRoundMemberCurrent = [];
    const body = await readRound();
    expect(body).toMatchObject({ season: "2026-12", eventInstanceId: "event-december", status: "battle_day" });
    expect(body.round).toMatchObject({
      roundDay: 3, lineupComplete: false, attacksUsed: null, attacksAvailable: null, attacksRemaining: null,
      lineup: [],
    });
  });

  it("publishes no totals for a partial lineup and excludes members of another round", async () => {
    data.cwlRoundMemberCurrent = [member(3, A, 0), member(2, B, 1)];
    const body = await readRound();
    expect(body.round.lineupComplete).toBe(false);
    expect(tags(body.round.lineup)).toEqual([A]);
    expect(body.round.attacksRemaining).toBeNull();
  });

  it("reports no remaining attacks once the observed battle day is over", async () => {
    const body = await readRound(new Date("2026-12-06T07:00:00.000Z"));
    expect(body.round.freshness.status).toBe("stale");
    expect(body.round).toMatchObject({ phase: "battle_day", attacksUsed: 1, attacksRemaining: null });
    expect(body.round.lineup.map((row: Row) => row.attacksRemaining)).toEqual([null, null]);
  });

  it("labels an old observation from this battle day stale", async () => {
    const observed = new Date("2026-12-05T07:00:00.000Z");
    data.currentCwlRound = [round(3, "inWar", { sourceUpdatedAt: observed })];
    const body = await readRound();
    expect(body.round.freshness).toEqual({ status: "stale", observedAt: observed.toISOString() });
    expect(body.round.lineupFreshness).toEqual(body.round.freshness);
    expect(body.round.attacksRemaining).toBe(1);
  });

  it.each([
    ["a missing end time", { endTime: null }],
    ["a missing start time", { startTime: null }],
    ["an end before its start", { endTime: new Date("2026-12-05T05:00:00.000Z") }],
    ["an empty interval", { endTime: START }],
    ["a start still ahead", { startTime: new Date("2026-12-05T19:00:00.000Z") }],
    ["an observation made before the battle day", { sourceUpdatedAt: STALE }],
    ["an observation from the future", { sourceUpdatedAt: new Date("2026-12-05T19:00:00.000Z") }],
    ["an invalid observation time", { sourceUpdatedAt: new Date(NaN) }],
  ])("keeps last-known usage but no remaining attacks with %s", async (_name, stored) => {
    data.currentCwlRound = [round(3, "inWar", stored)];
    const body = await readRound();
    expect(body.round).toMatchObject({ attacksUsed: 1, attacksAvailable: 2, attacksRemaining: null });
    expect(body.round.lineup.map((row: Row) => row.attacksRemaining)).toEqual([null, null]);
  });

  it("drops an allowance that disagrees with the stored round", async () => {
    data.cwlRoundMemberCurrent = [member(3, A, 0, { attacksAvailable: 2 }), member(3, B, 1)];
    const body = await readRound();
    expect(body.round.lineup[0]).toMatchObject({ attacksUsed: null, attacksAvailable: null, attacksRemaining: null });
    expect([body.round.attacksUsed, body.round.attacksAvailable, body.round.attacksRemaining])
      .toEqual([null, null, null]);
  });

  it.each([0, -1, null])("publishes no totals for a team size of %s", async (teamSize) => {
    data.currentCwlRound = [round(3, "inWar", { teamSize })];
    data.cwlRoundMemberCurrent = [];
    const body = await readRound();
    expect(body.round).toMatchObject({
      teamSize: null, lineupComplete: null, attacksUsed: null, attacksAvailable: null, attacksRemaining: null,
    });
  });

  it("rejects a current round stored for another season", async () => {
    data.currentCwlRound = [round(3, "inWar", { season: "2026-11" })];
    const body = await readRound();
    expect([body.status, body.round]).toEqual(["unknown", null]);
  });

  it("reports the stored final day as ended and any other gap as unknown", async () => {
    data.currentCwlRound = [];
    data.currentCwlPrepSnapshot = [];
    expect(await readRound()).toMatchObject({ status: "unknown", round: null });

    data.cwlRoundHistory.push(round(7, "warEnded"));
    data.cwlRoundMemberHistory.push(member(7, A, 1), member(7, B, 0));
    const body = await readRound();
    expect(body.status).toBe("ended");
    expect(body.round).toMatchObject({ roundDay: 7, attacksUsed: 1, attacksAvailable: 2, attacksRemaining: null });
    expect(body.nextPreparation).toBeNull();
  });
});

describe("completed round evidence", () => {
  const UNDATED = { status: "unknown", observedAt: null };

  /** Purpose: read one selected day through the rotation endpoint. */
  async function readDay(day: number) {
    const reply = await (await serve()).signed(`${BASE}/rotation?day=${day}`);
    expectSchema(reply, "CwlRotationResponse");
    return reply.body.observed;
  }

  /** Purpose: store a finished event whose only header is day 7. */
  function finishEvent(members: Row[]) {
    data.currentCwlRound = [];
    data.currentCwlPrepSnapshot = [];
    data.cwlRoundHistory = [round(7, "warEnded")];
    data.cwlRoundMemberHistory = members;
  }

  it("dates a completed header without dating its stored members", async () => {
    data.cwlRoundHistory[1].sourceUpdatedAt = FRESH;
    const observed = await readDay(2);
    expect(observed.round.freshness).toEqual({ status: "fresh", observedAt: FRESH.toISOString() });
    expect(observed.round.lineupFreshness).toEqual(UNDATED);
    expect(observed.round.attacksUsed).toBe(1);
  });

  it("leaves out another season's members on a selected day", async () => {
    data.cwlRoundMemberHistory = [member(2, A, 1), member(2, C, 0, { season: "2026-11" })];
    const observed = await readDay(2);
    expect(tags(observed.round.lineup)).toEqual([A]);
    expect(observed.round).toMatchObject({ lineupComplete: false, attacksUsed: null });
  });

  it("reports a day with only another season's members as unobserved", async () => {
    data.cwlRoundMemberHistory = [member(2, A, 1, { season: "2026-11" })];
    expect(await readDay(2)).toMatchObject({ status: "unknown", round: null });
  });

  it("leaves out another season's members on the final day", async () => {
    finishEvent([member(7, A, 1), member(7, B, 0, { season: "2026-11" })]);
    const reply = await (await serve()).signed(`${BASE}/round`);
    expectSchema(reply, "CwlRoundResponse");
    expect(tags(reply.body.round.lineup)).toEqual([A]);
    expect(reply.body.round).toMatchObject({ lineupComplete: false, attacksUsed: null, lineupFreshness: UNDATED });
  });

  it("claims nothing for a final header committed before its members", async () => {
    finishEvent([]);
    const reply = await (await serve()).signed(`${BASE}/round`);
    expect(reply.body.round).toMatchObject({
      lineup: [], lineupComplete: false, attacksUsed: null, lineupFreshness: UNDATED,
    });
  });

  it("keeps the command's lineup reader unfiltered by member season", async () => {
    data.cwlRoundMemberHistory = [member(2, A, 1), member(2, C, 0, { season: "2026-11" })];
    globalClient.enabled = true;
    const lineup = await cwlStateService.getActualLineupForDay({
      clanTag: CLAN, season: "2026-12", roundDay: 2, eventInstanceId: "event-december",
    });
    expect(lineup?.members.map((row) => row.playerTag)).toEqual([A, C]);
  });
});

describe("observed participants", () => {
  it("pages the observed season roster, including players who never signed up", async () => {
    const api = await serve();
    const first = await api.signed(`${BASE}/participants?limit=2`);
    expectSchema(first, "CwlParticipantsResponse");
    expect(first.body).toMatchObject({
      status: "observed", participantCount: 3, freshness: { status: "fresh", observedAt: FRESH.toISOString() },
    });
    const second = await api.signed(`${BASE}/participants?limit=2&cursor=${first.body.nextCursor}`);
    expect(tags([...first.body.participants, ...second.body.participants])).toEqual([A, B, C]);
    expect(second.body.nextCursor).toBeNull();
    expect(second.body.participants[0]).toEqual({
      tag: C, name: "Synthetic VV", townHall: 17, observedLineupDays: 1, lastObservedRoundDay: 2,
    });
    expect(store.tx.cwlPlayerClanSeason.findMany).toHaveBeenLastCalledWith(expect.objectContaining({ take: 3 }));
    expectReadOnly();
  });

  it("rejects a cursor after a rollover, from another clan, or with an excessive page", async () => {
    const api = await serve();
    const { nextCursor } = (await api.signed(`${BASE}/participants?limit=1`)).body;
    expect((await api.signed(`/api/v1/cwl/clans/CUPJ0289/participants?cursor=${nextCursor}`)).status).toBe(400);
    data.cwlEventClan[0].eventInstance.id = "event-next";
    expect((await api.signed(`${BASE}/participants?cursor=${nextCursor}`)).status).toBe(400);
    for (const query of ["limit=0", "limit=101", "cursor=nonsense"]) {
      expect((await api.signed(`${BASE}/participants?${query}`)).status).toBe(400);
    }
  });

  it("stays unknown until a season roster has been reconciled", async () => {
    data.cwlSeasonRosterState = [];
    const reply = await (await serve()).signed(`${BASE}/participants`);
    expectSchema(reply, "CwlParticipantsResponse");
    expect(reply.body).toMatchObject({
      status: "unknown", participantCount: null, participants: [], freshness: { status: "unknown" },
    });
  });
});

describe("Vercel example and synthetic responses", () => {
  it.each([
    ["cwl-rotation.json", "CwlRotationResponse"],
    ["cwl-round.json", "CwlRoundResponse"],
    ["cwl-participants.json", "CwlParticipantsResponse"],
  ])("%s matches the OpenAPI schema", (file, schema) => {
    expect(schemaErrors(example(file), openapi.components.schemas[schema])).toEqual([]);
  });

  it("runs against the real listener", async () => {
    const api = await serve();
    vi.spyOn(Date, "now").mockReturnValue(NOW.getTime());
    vi.stubEnv("DUSK_API_URL", `${api.base}/api/v1`);
    vi.stubEnv("DUSK_MEMBER_API_KEY", config.key);
    vi.stubEnv("DUSK_MEMBER_API_SIGNING_SECRET", config.signingSecret);
    vi.stubEnv("DUSK_MEMBER_API_GUILD_ID", GUILD);

    const rotation = await fetchDuskCwlData({ id: USER }, "PQLG0289", "rotation", { day: 3 });
    expect(rotation.data.observed.status).toBe("observed");
    const participants = await fetchDuskCwlData({ id: USER }, "PQLG0289", "participants", { limit: 1 });
    expect(participants.data.participants).toHaveLength(1);
    await expect(fetchDuskCwlData({ id: USER }, "PQLG0289", "plan")).rejects.toThrow("Unsupported");
  });
});
