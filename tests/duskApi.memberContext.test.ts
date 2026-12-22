import { platformGuildAccess } from "../src/services/PlatformGuildAccess";
import { createHmac, randomBytes } from "node:crypto";
import type http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import examples from "../docs/api/examples/member-context.json";
import openapi from "../docs/api/openapi.json";
import { dozzleLog } from "../src/helper/dozzleLogger";
import { createDuskApiServer, type DuskApiRequestLog } from "../src/services/api/DuskApiServer";
import type { MemberContextDependencies } from "../src/services/api/memberContextResource";
import { resolveMemberApiConfig, type MemberApiConfig } from "../src/services/api/memberIdentity";
import { TelemetryIngestService } from "../src/services/telemetry/ingest";
import { playerCurrentService } from "../src/services/PlayerCurrentService";
import { todoSnapshotService } from "../src/services/TodoSnapshotService";

const db = vi.hoisted(() => ({
  playerLink: { findMany: vi.fn() },
  playerCurrent: { findMany: vi.fn(), updateMany: vi.fn() },
  playerActivity: { findMany: vi.fn() },
  trackedClan: { findMany: vi.fn() },
  fwaClanMemberCurrent: { findMany: vi.fn() },
  fwaPlayerCatalog: { findMany: vi.fn() },
  externalPlayerWeightCurrent: { findMany: vi.fn() },
  weightInputDeferment: { findMany: vi.fn() },
}));
vi.mock("../src/prisma", () => ({ prisma: db }));

const { fetchOwnMemberContext, checkOwnDuskAccount } = require("../docs/api/examples/rising-dawn-member-context.cjs");
const { guildId, userId, roles } = examples.member.discord;
const otherUser = "100000000000000004";
const unapprovedRole = "100000000000000005";
const GENERAL_KEY = "synthetic-general-key-for-member-tests";
const PATH = "/api/v1/members/me";
const now = new Date("2026-12-12T18:00:00.000Z");
const iat = Math.floor(now.getTime() / 1000);
const fresh = new Date("2026-12-12T17:00:00.000Z");
const stale = new Date("2026-12-11T18:00:00.000Z");
const config = {
  key: randomBytes(32).toString("base64url"),
  signingSecret: randomBytes(32).toString("base64url"),
  guildId,
  roleIds: roles.map((role) => role.id),
};
const servers: http.Server[] = [];

/** Purpose: generate a synthetic canonical row, including internal columns that should stay private. */
function link(tag: string, overrides: Record<string, unknown> = {}) {
  return {
    playerTag: tag,
    playerName: null,
    discordUserId: userId,
    discordUsername: "private-handle",
    linkSource: "SELF_SERVICE",
    verificationStatus: "UNVERIFIED",
    verificationMethod: null,
    verifiedAt: null,
    verifiedByDiscordUserId: null,
    lastVerifiedAt: null,
    verificationFailureReason: "private-verification-audit",
    importBatchKey: "private-import-audit",
    createdAt: stale,
    updatedAt: fresh,
    ...overrides,
  };
}

const canonicalLinks = [
  link("#PYLQ0289", {
    verificationStatus: "VERIFIED",
    verificationMethod: "PLAYER_API_TOKEN",
    verifiedAt: stale,
    verifiedByDiscordUserId: userId,
    createdAt: new Date("2026-12-10T18:00:00.000Z"),
  }),
  link("#QGRJ0289"),
  link("#CUPJ0289", { discordUserId: otherUser, playerName: "Other player's name" }),
];

/** Purpose: create a short-lived signed test assertion with controlled claim changes. */
function assertion(
  overrides: Record<string, unknown> = {},
  secret = config.signingSecret,
  header = { alg: "HS256", typ: "JWT" },
) {
  const claims = {
    iss: "risingdawn-vercel",
    aud: "dusk-api",
    scope: "members:read:self",
    guild: guildId,
    sub: userId,
    iat,
    exp: iat + 30,
    jti: randomBytes(16).toString("base64url"),
    ...overrides,
  };
  const unsigned = [header, claims].map((part) => Buffer.from(JSON.stringify(part)).toString("base64url")).join(".");
  return `${unsigned}.${createHmac("sha256", secret).update(unsigned).digest("base64url")}`;
}

/** Purpose: run the actual listener against the real service functions with controlled DB and Discord boundaries. */
async function serve(settings: MemberApiConfig | null = config, useTelemetry = false) {
  const fetchMember = vi.fn();
  const guild = { id: guildId, available: true, members: { fetch: fetchMember } };
  const member = {
    id: userId,
    guild,
    pending: false,
    roles: { cache: new Map([...roles, { id: unapprovedRole, name: "Hidden" }].map((role) => [role.id, role])) },
  };
  fetchMember.mockResolvedValue(member);
  const isReady = vi.fn(() => true);
  const getGuild = vi.fn((id) => id === guildId ? guild : undefined);
  const client = { isReady, guilds: { cache: { get: getGuild } } } as unknown as MemberContextDependencies["client"];
  const logs: DuskApiRequestLog[] = [];
  const server = createDuskApiServer({
    commands: [],
    keys: [GENERAL_KEY],
    memberContext: settings ? { config: settings, readers: { client } } : undefined,
    now: () => now,
    ...(useTelemetry ? {} : { recordRequest: (record) => logs.push(record) }),
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  /** Purpose: call the protected HTTP route without Vercel to validate individual wire cases. */
  function get(token: string | null = assertion(), key = config.key, path = PATH, headers = {}) {
    return fetch(baseUrl + path, {
      headers: { Authorization: `Bearer ${key}`, ...(token ? { "Dusk-Identity": token } : {}), ...headers },
    });
  }
  return { fetchMember, getGuild, get, baseUrl, logs, member, isReady };
}

beforeEach(() => {
  vi.resetAllMocks();
  for (const model of Object.values(db)) model.findMany.mockResolvedValue([]);
  db.playerLink.findMany.mockImplementation(async ({ where, take }) =>
    canonicalLinks.filter((row) => row.discordUserId === where.discordUserId).slice(0, take));
  db.playerCurrent.findMany.mockResolvedValue([
    {
      playerTag: "#PYLQ0289", playerName: "Synthetic Archer", townHall: 17,
      currentClanTag: "#PQLG0289", currentClanName: "Synthetic Dawn", lastSource: "live_refresh",
      lastFetchedAt: fresh, currentWeight: 160000, currentWeightMeasuredAt: fresh,
    },
    {
      playerTag: "#QGRJ0289", playerName: "Synthetic Builder", townHall: 14,
      currentClanTag: null, currentClanName: null, lastSource: "live_refresh",
      lastFetchedAt: stale, currentWeight: 140000, currentWeightMeasuredAt: stale,
    },
  ]);
  db.externalPlayerWeightCurrent.findMany.mockResolvedValue([
    { playerTag: "#PYLQ0289", weight: 172000, measuredAt: stale, source: "private-weight-provider" },
  ]);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  })));
});

describe("protected member context over HTTP", () => {
  it("denies valid signed access before a blocked guild lookup", async () => {
    const api = await serve();
    const access = vi.spyOn(platformGuildAccess, "allows").mockReturnValue(false);
    try {
      expect((await api.get()).status).toBe(403);
      expect(api.getGuild).not.toHaveBeenCalled();
    } finally { access.mockRestore(); }
  });

  it("serves the documented multi-account response through the copyable Vercel client", async () => {
    const api = await serve();
    vi.stubEnv("DUSK_API_URL", api.baseUrl + "/api/v1");
    vi.stubEnv("DUSK_MEMBER_API_KEY", config.key);
    vi.stubEnv("DUSK_MEMBER_API_SIGNING_SECRET", config.signingSecret);
    vi.stubEnv("DUSK_MEMBER_API_GUILD_ID", guildId);
    vi.spyOn(Date, "now").mockReturnValue(now.getTime());
    expect(await fetchOwnMemberContext({ id: userId })).toEqual(examples.member);
    const operation = openapi.paths[PATH].get;
    expect(operation.security).toEqual([{ memberServiceKey: [], memberIdentity: [] }]);
    for (const name of ["member", "guest", "unavailable"] as const) {
      expect(operation.responses["200"].content["application/json"].examples[name].value).toEqual(examples[name]);
    }
    expect(api.getGuild.mock.calls).toEqual([[guildId]]);
    expect(api.fetchMember.mock.calls).toEqual([[{ user: userId, force: true, cache: false }]]);
    expect(db.playerLink.findMany).toHaveBeenCalledTimes(1);
    expect(db.playerLink.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { discordUserId: userId }, take: 21,
    }));
    expect(db.playerCurrent.findMany).toHaveBeenCalledTimes(1);
    expect(db.playerCurrent.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { playerTag: { in: ["#PYLQ0289", "#QGRJ0289"] } },
    }));
    expect(db.playerActivity.findMany).toHaveBeenCalledTimes(1);
    // Two bulk reads for the whole page: open deferments, then retired values that expose defer residue.
    const playerTags = { in: ["#PYLQ0289", "#QGRJ0289"] };
    expect(db.weightInputDeferment.findMany).toHaveBeenCalledTimes(2);
    expect(db.weightInputDeferment.findMany).toHaveBeenNthCalledWith(1, expect.objectContaining({
      where: expect.objectContaining({ guildId, status: "open", playerTag: playerTags }),
    }));
    expect(db.weightInputDeferment.findMany).toHaveBeenNthCalledWith(2, expect.objectContaining({
      where: { guildId, status: { not: "open" }, playerTag: playerTags },
    }));
  });

  it("keeps a verified nonmember's self links and distinguishes an empty page", async () => {
    const api = await serve();
    api.fetchMember.mockRejectedValue({ code: 10007 });
    const reply = await api.get();
    expect(reply.status).toBe(200);
    expect(reply.headers.get("cache-control")).toBe("no-store");
    expect(reply.headers.has("access-control-allow-origin")).toBe(false);
    const context = await reply.json();
    expect(context.discord).toEqual(examples.guest.discord);
    expect(context.links).toEqual(examples.member.links);
    expect(context.links.accounts.map((account: { tag: string }) => account.tag)).not.toContain("#CUPJ0289");
    db.playerLink.findMany.mockResolvedValue([]);
    expect(await (await api.get()).json()).toEqual(examples.guest);
    expect(db.playerCurrent.findMany).toHaveBeenCalledTimes(1);
  });

  it("separates Discord outages, DB outages, and missing profile evidence without leaking diagnostics", async () => {
    const api = await serve(config, true);
    const telemetry = vi.spyOn(TelemetryIngestService.getInstance(), "recordApiTiming");
    const warn = vi.spyOn(dozzleLog, "warn").mockImplementation(() => undefined);
    const sensitiveError = new Error(`private payload ${userId} ${config.key} ${config.signingSecret}`);
    api.fetchMember.mockRejectedValue(sensitiveError);
    db.playerLink.findMany.mockRejectedValueOnce(sensitiveError);
    const outage = await api.get();
    expect(outage.headers.get("cache-control")).toBe("no-store");
    expect(await outage.json()).toEqual(examples.unavailable);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("unavailable_sources=discord,links"));
    expect(telemetry).toHaveBeenCalledWith(expect.objectContaining({
      namespace: "dusk_api", operation: "members_me", errorCode: "discord,links", status: "failure",
    }));
    for (const sensitive of [userId, guildId, config.key, config.signingSecret, "private payload"]) {
      expect(JSON.stringify(warn.mock.calls)).not.toContain(sensitive);
      expect(JSON.stringify(telemetry.mock.calls)).not.toContain(sensitive);
    }
    db.playerCurrent.findMany.mockRejectedValueOnce(sensitiveError);
    const partial = await (await api.get()).json();
    expect(partial.links).toMatchObject({
      status: "available", profilesStatus: "unavailable",
      accounts: [{ ownershipVerified: true, profile: null }, { ownershipVerified: false, profile: null }],
    });
    db.playerCurrent.findMany.mockResolvedValue([]);
    db.externalPlayerWeightCurrent.findMany.mockResolvedValue([]);
    const missing = await (await api.get()).json();
    expect(missing.links.accounts[0].profile).toMatchObject({
      townHall: null, effectiveWeight: null, clan: { status: "unknown" },
      weightFreshness: { status: "unknown", observedAt: null },
    });
  });

  it("observes role removal, membership screening and lost bot access without cached grants", async () => {
    const api = await serve();
    expect((await (await api.get()).json()).discord.roles).toEqual(roles);
    api.member.roles.cache.delete(roles[0].id);
    expect((await (await api.get()).json()).discord).toMatchObject({ status: "member", roles: [] });
    api.member.roles.cache.set(roles[0].id, roles[0]);
    api.member.pending = true;
    expect((await (await api.get()).json()).discord).toMatchObject({ status: "pending", roles: [] });
    api.fetchMember.mockRejectedValueOnce({ code: 50001 });
    expect((await (await api.get()).json()).discord).toMatchObject({ status: "unavailable", roles: [] });
    api.isReady.mockReturnValue(false);
    expect((await (await api.get()).json()).discord).toMatchObject({ status: "unavailable", roles: [] });
    expect(api.fetchMember).toHaveBeenCalledTimes(4);
  });

  it("excludes revoked links and preserves token ownership status when a different user verified", async () => {
    const api = await serve();
    db.playerLink.findMany.mockResolvedValueOnce([
      { ...canonicalLinks[0], verificationStatus: "REVOKED" },
    ]).mockResolvedValueOnce([
      { ...canonicalLinks[0], verifiedByDiscordUserId: otherUser },
    ]);
    const revoked = await (await api.get()).json();
    expect(revoked.links.accounts).toEqual([]);
    const differentVerifier = await (await api.get()).json();
    expect(differentVerifier.links.accounts[0]).toMatchObject({
      trustTier: "verified", ownershipVerified: false, verifiedAt: null,
      profile: { effectiveWeight: 172000, weightFreshness: { status: "stale", observedAt: stale.toISOString() } },
    });
  });

  it("returns the DB-resolved weight and freshness for a trusted unverified own link", async () => {
    const api = await serve();
    db.playerLink.findMany.mockResolvedValueOnce([
      link("#QGRJ0289", { linkSource: "ADMIN_CREATE" }),
    ]);
    const context = await (await api.get()).json();
    expect(context.links.accounts[0]).toMatchObject({
      trustTier: "trusted", verificationStatus: "UNVERIFIED", ownershipVerified: false, verifiedAt: null,
      profile: { effectiveWeight: 140000, weightFreshness: { status: "unknown", observedAt: null } },
    });
  });

  it("returns supported weight for a legacy link without treating it as verified ownership", async () => {
    const api = await serve();
    db.playerLink.findMany.mockResolvedValueOnce([
      link("#QGRJ0289", { linkSource: "LEGACY" }),
    ]);
    const context = await (await api.get()).json();
    expect(context.links.accounts[0]).toMatchObject({
      trustTier: "legacy", verificationStatus: "UNVERIFIED", ownershipVerified: false, verifiedAt: null,
      profile: { effectiveWeight: 140000, weightFreshness: { status: "unknown", observedAt: null } },
    });
  });

  it("keeps missing and unsupported zero weights unknown instead of inventing zero", async () => {
    const api = await serve();
    db.playerLink.findMany.mockResolvedValueOnce([link("#QGRJ0289", { linkSource: "ADMIN_CREATE" })]);
    db.playerCurrent.findMany.mockResolvedValueOnce([{
      playerTag: "#QGRJ0289", playerName: "Synthetic Builder", townHall: 14,
      currentClanTag: null, currentClanName: null, lastSource: "live_refresh",
      lastFetchedAt: fresh, currentWeight: 0, currentWeightMeasuredAt: fresh,
    }]);
    db.externalPlayerWeightCurrent.findMany.mockResolvedValue([]);
    const profile = (await (await api.get()).json()).links.accounts[0].profile;
    expect(profile).toMatchObject({ effectiveWeight: null, weightFreshness: { status: "unknown", observedAt: null } });
  });

  it("keeps selected values but leaves mixed PlayerCurrent and activity fallback dates unknown", async () => {
    const api = await serve();
    const playerTag = "#PYLQ0289";
    db.playerCurrent.findMany.mockResolvedValue([]);
    db.fwaPlayerCatalog.findMany.mockResolvedValueOnce([
      { playerTag, latestName: "Catalog", latestTownHall: null, latestKnownWeight: null, lastSeenAt: fresh, lastSyncedAt: fresh },
    ]);
    vi.spyOn(todoSnapshotService, "listSnapshotsByPlayerTags").mockResolvedValueOnce([
      { playerTag, playerName: "Snapshot", townHall: 16, clanTag: "#PQLG0289", clanName: "Older clan", updatedAt: stale },
    ] as never);
    db.playerCurrent.updateMany.mockImplementationOnce(async ({ data }) => {
      db.playerCurrent.findMany.mockResolvedValue([{ playerTag, ...data }]);
      return { count: 1 };
    });
    await playerCurrentService.resolveCurrentPlayersForTags({ playerTags: [playerTag] });
    expect(db.playerCurrent.updateMany.mock.calls[0][0].data).toMatchObject({
      lastFetchedAt: fresh, currentClanTag: "#PQLG0289", townHall: 16,
    });
    db.playerActivity.findMany.mockResolvedValue([
      { tag: "#QGRJ0289", clanTag: "#PQLG0222", clanName: "Activity clan", lastSeenAt: fresh },
    ]);
    const response = await (await api.get()).json();
    const unknown = { status: "unknown", observedAt: null };
    expect(response.links.accounts[0].profile).toMatchObject({
      townHall: 16, townHallFreshness: unknown,
      clan: { tag: "#PQLG0289", freshness: unknown },
    });
    expect(response.links.accounts[1].profile.clan).toMatchObject({ tag: "#PQLG0222", freshness: unknown });
  });

  it("attributes roster TH and clan evidence without re-dating retained roster weight", async () => {
    const api = await serve();
    db.playerCurrent.findMany.mockResolvedValue([]);
    db.externalPlayerWeightCurrent.findMany.mockResolvedValue([]);
    db.trackedClan.findMany.mockResolvedValue([{ tag: "#PQLG0289", name: "Tracked" }]);
    db.fwaClanMemberCurrent.findMany.mockResolvedValue([
      { playerTag: "#PYLQ0289", clanTag: "#PQLG0289", townHall: 17, weight: 172000, sourceSyncedAt: fresh },
    ]);
    const response = await (await api.get()).json();
    expect(response.links.accounts[0].profile).toMatchObject({
      townHall: 17, townHallFreshness: { status: "fresh", observedAt: fresh.toISOString() },
      clan: { tag: "#PQLG0289", freshness: { status: "fresh", observedAt: fresh.toISOString() } },
      effectiveWeight: 172000, weightFreshness: { status: "unknown", observedAt: null },
    });
  });

  it("pages deterministically across tied dates, deleted anchors and verification beyond page one", async () => {
    const api = await serve();
    const alphabet = "PYLQGRJCUV0289";
    const tags = Array.from({ length: 82 }, (_, index) =>
      `#PYLQ${alphabet[Math.floor(index / alphabet.length)]}${alphabet[index % alphabet.length]}`).sort();
    const rows = tags.map((tag, index) => link(tag, index === 20 ? {
      verificationStatus: "VERIFIED", verificationMethod: "PLAYER_API_TOKEN",
      verifiedAt: stale, verifiedByDiscordUserId: userId,
    } : {}));
    db.playerLink.findMany.mockImplementation(async ({ where, take }) => rows.filter((row) =>
      row.discordUserId === where.discordUserId &&
      (!where.OR || row.playerTag > where.OR[1].playerTag.gt)).slice(0, take));
    const context = await (await api.get()).json();
    expect(context.links.nextCursor).toEqual(expect.any(String));
    expect(context.links.accounts.map((account: { tag: string }) => account.tag)).toEqual(tags.slice(0, 20));
    expect(db.playerCurrent.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { playerTag: { in: tags.slice(0, 20) } },
    }));
    const path = `${PATH}?cursor=${context.links.nextCursor}`;
    rows.splice(19, 1);
    const next = await (await api.get(assertion(), config.key, path)).json();
    expect(next.links.accounts.map((account: { tag: string }) => account.tag)).toEqual(tags.slice(20, 40));
    expect(db.playerLink.findMany).toHaveBeenLastCalledWith(expect.objectContaining({
      where: { discordUserId: userId, OR: [
        { createdAt: { gt: stale } }, { createdAt: stale, playerTag: { gt: tags[19] } },
      ] }, take: 21,
    }));
    const reads = db.playerLink.findMany.mock.calls.length;
    expect((await api.get(assertion({ sub: otherUser }), config.key, path)).status).toBe(400);
    expect((await api.get(assertion(), config.key, path + "x")).status).toBe(400);
    expect((await api.get(assertion(), config.key, path + "&cursor=" + context.links.nextCursor)).status).toBe(400);
    const malformed = Buffer.from('["invalid timestamp",null]').toString("base64url");
    const malformedMac = createHmac("sha256", config.signingSecret)
      .update(JSON.stringify(["member-page-v1", guildId, userId, malformed]))
      .digest("base64url");
    expect((await api.get(assertion(), config.key, `${PATH}?cursor=${malformed}.${malformedMac}`)).status).toBe(400);
    expect((await api.get(null, config.key, path)).status).toBe(401);
    expect(db.playerLink.findMany).toHaveBeenCalledTimes(reads);
    expect(JSON.stringify(api.logs)).not.toContain(context.links.nextCursor);

    rows.splice(19, 0, link(tags[19]));
    vi.stubEnv("DUSK_API_URL", api.baseUrl + "/api/v1");
    vi.stubEnv("DUSK_MEMBER_API_KEY", config.key);
    vi.stubEnv("DUSK_MEMBER_API_SIGNING_SECRET", config.signingSecret);
    vi.stubEnv("DUSK_MEMBER_API_GUILD_ID", guildId);
    vi.spyOn(Date, "now").mockReturnValue(now.getTime());
    expect(await checkOwnDuskAccount({ id: userId }, tags[20])).toEqual({
      status: "verified", verifiedAt: stale.toISOString(),
    });
    expect(await checkOwnDuskAccount({ id: userId }, tags[81])).toEqual({ status: "unknown" });
    const readLinks = db.playerLink.findMany.getMockImplementation()!;
    db.playerLink.findMany.mockImplementation(async (query) => {
      if (query.where.OR) throw new Error("Link source unavailable");
      return readLinks(query);
    });
    expect(await checkOwnDuskAccount({ id: userId }, tags[81])).toEqual({ status: "unavailable" });
    db.playerLink.findMany.mockImplementation(readLinks);
    rows.splice(41);
    expect(await checkOwnDuskAccount({ id: userId }, tags[81])).toEqual({ status: "unverified" });
  });

  it("fails closed for every invalid proof and never reads Discord or DB", async () => {
    const api = await serve();
    const expired = assertion({ iat: iat - 30, exp: iat });
    const spoofedPayload = Buffer.from(JSON.stringify({ sub: otherUser })).toString("base64url");
    const [header, , signature] = assertion().split(".");
    const rejected = [
      api.get(null),
      api.get(assertion(), GENERAL_KEY),
      api.get(assertion(), "revoked-member-key"),
      api.get(assertion({}, "invalid-signing-secret")),
      api.get(expired),
      api.get(assertion({ exp: iat + 31 })),
      api.get(assertion({ iat: iat + 6 })),
      api.get(assertion({ iss: "different-consumer" })),
      api.get(assertion({ aud: "different-api" })),
      api.get(assertion({ scope: "members:write" })),
      api.get(assertion({ guild: otherUser })),
      api.get(assertion({ sub: Number(userId) })),
      api.get(assertion({ roles: [unapprovedRole] })),
      api.get(assertion({}, config.signingSecret, { alg: "none", typ: "JWT" })),
      api.get(`${header}.${spoofedPayload}.${signature}`),
      api.get(assertion(), config.key, PATH, { "Dusk-Identity": "not-a-token" }),
    ];
    for (const reply of await Promise.all(rejected)) {
      expect(reply.status).toBe(401);
      expect(reply.headers.get("cache-control")).toBe("no-store");
      expect(reply.headers.get("www-authenticate")).toBe("Bearer");
      expect(await reply.json()).toMatchObject({ error: { code: "unauthorized" } });
    }
    expect((await api.get(assertion(), config.key, `${PATH}?userId=${otherUser}`)).status).toBe(400);
    expect((await api.get(assertion(), config.key, `/api/v1/members/${otherUser}`)).status).toBe(401);
    expect((await api.get(assertion(), config.key, "/api/v1/commands")).status).toBe(401);
    expect((await api.get(null, GENERAL_KEY, "/api/v1/commands")).status).toBe(200);
    expect(api.fetchMember).not.toHaveBeenCalled();
    expect(db.playerLink.findMany).not.toHaveBeenCalled();
  });

  it("accepts the signed subject only and rejects replay and previous signing authority", async () => {
    const api = await serve();
    const proof = assertion();
    const [first, second] = await Promise.all([
      api.get(proof, config.key, PATH, { "X-Discord-Id": otherUser }),
      api.get(proof, config.key, PATH, { "X-Discord-Id": otherUser }),
    ]);
    expect([first.status, second.status].sort()).toEqual([200, 401]);
    expect(await (first.ok ? first : second).json()).toEqual(examples.member);
    expect(db.playerLink.findMany).toHaveBeenCalledTimes(1);
    const rotated = await serve({ ...config, signingSecret: randomBytes(32).toString("base64url") });
    expect((await rotated.get(assertion())).status).toBe(401);
    const disabled = await serve(null);
    expect((await disabled.get(assertion(), GENERAL_KEY)).status).toBe(404);
    expect((await disabled.get(assertion())).status).toBe(401);
  });

  it("keeps invalid settings from extending the existing content key's scope", () => {
    const env = {
      DUSK_MEMBER_API_KEY: config.key,
      DUSK_MEMBER_API_SIGNING_SECRET: config.signingSecret,
      DUSK_MEMBER_API_ROLE_IDS: roles[0].id,
      GUILD_ID: guildId,
    };
    expect(resolveMemberApiConfig({ GUILD_ID: guildId }, [GENERAL_KEY])).toBeNull();
    expect(resolveMemberApiConfig(env, [GENERAL_KEY])).toEqual(config);
    expect(resolveMemberApiConfig(env, [config.key])).toBe("invalid_config");
    expect(resolveMemberApiConfig({ ...env, DUSK_MEMBER_API_SIGNING_SECRET: config.key }, [])).toBe("invalid_config");
    expect(resolveMemberApiConfig({ ...env, DUSK_MEMBER_API_ROLE_IDS: guildId }, [])).toBe("invalid_config");
    expect(resolveMemberApiConfig({ ...env, GUILD_ID: undefined }, [])).toBe("invalid_config");
  });
});
