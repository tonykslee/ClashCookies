import { platformGuildAccess } from "../src/services/PlatformGuildAccess";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { closeDuskApiServer, createDuskApiServer, resolveFwaWarArchiveConfigFromEnv } from "../src/services/api/DuskApiServer";
import type { FwaWarArchiveReader } from "../src/services/api/fwaWarArchiveResource";
import {
  ARCHIVE_GUILD, ARCHIVE_NOW, ARCHIVE_OTHER_CLAN, ARCHIVE_TEST_PLAYERS, FOREIGN_ARCHIVE_GUILD,
  SECOND_ARCHIVE_GUILD, archiveLookup, archiveParticipation, archiveWar,
} from "./fwaWarArchive.fixture";

const API = "/api/v1/fwa/wars";
const ARCHIVE_KEY = "A".repeat(43);
const GENERAL_KEY = "G".repeat(43);
const BLACKLIST_KEY = "B".repeat(43);
const servers: Server[] = [];

function fixtureReader() {
  const war = archiveWar();
  return {
    list: vi.fn(async (_input: Parameters<FwaWarArchiveReader["list"]>[0]): ReturnType<FwaWarArchiveReader["list"]> => [war]),
    readRoster: vi.fn(async (_input: Parameters<FwaWarArchiveReader["readRoster"]>[0]): ReturnType<FwaWarArchiveReader["readRoster"]> => ({
      war, lookup: archiveLookup(war), participation: archiveParticipation(), participationTruncated: false,
    })),
  };
}

async function serve(reader: FwaWarArchiveReader, config = true, requestsPerMinute = 120) {
  const server = createDuskApiServer({
    keys: [GENERAL_KEY], commands: [], now: () => ARCHIVE_NOW, recordRequest: () => {},
    blacklistRegistryKey: BLACKLIST_KEY, limits: { requestsPerMinute },
    fwaWarArchive: config ? { key: ARCHIVE_KEY, guildIds: [ARCHIVE_GUILD, SECOND_ARCHIVE_GUILD], reader } : undefined,
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return async (path: string, key: string | null = ARCHIVE_KEY, method = "GET") => {
    const response = await fetch(base + path, { method, headers: key ? { Authorization: `Bearer ${key}` } : {} });
    return { status: response.status, body: await response.json(), headers: response.headers };
  };
}
afterEach(async () => { await Promise.all(servers.splice(0).map(closeDuskApiServer)); });

describe("private FWA war archive HTTP API", () => {
  it("narrows archive reads to allowed guilds and refuses an empty scope", async () => {
    const reader = fixtureReader();
    const request = await serve(reader);
    const access = vi.spyOn(platformGuildAccess, "allows").mockImplementation(id => id === SECOND_ARCHIVE_GUILD);
    try {
      expect((await request(API)).status).toBe(200);
      expect(reader.list).toHaveBeenCalledWith(expect.objectContaining({ guildIds: [SECOND_ARCHIVE_GUILD] }));
      access.mockReturnValue(false);
      expect((await request(API + "/100/roster")).status).toBe(403);
      expect(reader.readRoster).not.toHaveBeenCalled();
    } finally { access.mockRestore(); }
  });

  it("requires separate credentials and approved source config; different credentials never reach readers", async () => {
    const reader = fixtureReader();
    const off = await serve(reader, false);
    const on = await serve(reader);
    expect((await off(API)).status).toBe(401);
    for (const key of [GENERAL_KEY, BLACKLIST_KEY, "M".repeat(43), null]) {
      expect((await on(API, key)).status).toBe(401);
      expect((await on(API + "/100/roster", key)).status).toBe(401);
    }
    expect((await on("/api/v1/commands", ARCHIVE_KEY)).status).toBe(401);
    expect((await on("/api/v1/fwa/blacklist-clans", ARCHIVE_KEY)).status).toBe(401);
    expect(reader.list).not.toHaveBeenCalled();
    expect(reader.readRoster).not.toHaveBeenCalled();
    expect((await on(API, ARCHIVE_KEY, "POST")).status).toBe(405);
  });

  it("fails closed for reused credentials, bad guild IDs, duplicate scope, or absent settings", () => {
    const valid = { DUSK_API_FWA_ARCHIVE_READ_KEY: ARCHIVE_KEY, DUSK_API_FWA_ARCHIVE_GUILD_IDS: ARCHIVE_GUILD };
    expect(resolveFwaWarArchiveConfigFromEnv({}, [GENERAL_KEY])).toBeNull();
    expect(resolveFwaWarArchiveConfigFromEnv(valid, [GENERAL_KEY])).toEqual({ key: ARCHIVE_KEY, guildIds: [ARCHIVE_GUILD] });
    for (const env of [
      { ...valid, DUSK_API_FWA_ARCHIVE_GUILD_IDS: undefined },
      { ...valid, DUSK_API_FWA_ARCHIVE_GUILD_IDS: "arbitrary" },
      { ...valid, DUSK_API_FWA_ARCHIVE_GUILD_IDS: ARCHIVE_GUILD + "," + ARCHIVE_GUILD },
      { ...valid, DUSK_API_BLACKLIST_READ_KEY: ARCHIVE_KEY },
      { ...valid, DUSK_MEMBER_API_KEY: ARCHIVE_KEY },
      { ...valid, DUSK_MEMBER_API_SIGNING_SECRET: ARCHIVE_KEY },
    ]) expect(resolveFwaWarArchiveConfigFromEnv(env, [GENERAL_KEY])).toBe("invalid_config");
    expect(resolveFwaWarArchiveConfigFromEnv(valid, [ARCHIVE_KEY])).toBe("invalid_config");
  });

  it("returns no-store scoped metadata; uses stable tie-breakers and continues beyond ten", async () => {
    const reader = fixtureReader();
    reader.list.mockImplementation(async ({ after, take }) =>
      Array.from({ length: 23 }, (_, i) => archiveWar(23 - i))
        .filter((war) => !after || war.warId < after.warId).slice(0, take),
    );
    const request = await serve(reader);
    const first = await request(API + "?limit=10");
    expect(first.status).toBe(200);
    expect(first.headers.get("cache-control")).toBe("no-store");
    expect(first.body.wars.map((war: { warId: string }) => war.warId)).toEqual(Array.from({ length: 10 }, (_, i) => String(23 - i)));
    expect(first.body.wars[0]).toMatchObject({ score: { clanStars: 0, clanDestruction: 0 }, result: "loss" });
    const next = await request(API + "?limit=10&cursor=" + first.body.nextCursor);
    const last = await request(API + "?limit=10&cursor=" + next.body.nextCursor);
    expect(next.body.wars.map((war: { warId: string }) => war.warId)).toEqual(Array.from({ length: 10 }, (_, i) => String(13 - i)));
    expect(last.body.wars.map((war: { warId: string }) => war.warId)).toEqual(["3", "2", "1"]);
    expect(last.body.nextCursor).toBeNull();
    expect(reader.list).toHaveBeenCalledWith(expect.objectContaining({ guildIds: [ARCHIVE_GUILD, SECOND_ARCHIVE_GUILD], asOf: ARCHIVE_NOW, take: 11 }));
    expect((await request(API + "?clanTag=" + encodeURIComponent(ARCHIVE_OTHER_CLAN) + "&cursor=" + first.body.nextCursor)).status).toBe(400);
  });

  it("normalizes the clan tag and disallows changing scope or asking for unbounded reads", async () => {
    const reader = fixtureReader();
    const request = await serve(reader);
    expect((await request(API + "?clanTag=2qg2c08up")).status).toBe(200);
    expect(reader.list).toHaveBeenCalledWith(expect.objectContaining({ clanTag: ARCHIVE_OTHER_CLAN }));
    for (const suffix of ["?clanTag=invalid", "?limit=51", "?guildId=1", "?clanTag=2QG2C08UP&clanTag=2QG2C08UP", "?cursor={bad}"]) {
      expect((await request(API + suffix)).status).toBe(400);
    }
    expect((await request(API + "/100/roster?guildId=1")).status).toBe(400);
    expect(reader.list).toHaveBeenCalledTimes(1);
    expect(reader.readRoster).not.toHaveBeenCalled();
  });

  it("projects only the proven historical audit fields and redacts embedded Discord identifiers", async () => {
    const reader = fixtureReader();
    const request = await serve(reader);
    const result = await request(API + "/100/roster");
    expect(result.status).toBe(200);
    expect(result.body.roster).toEqual({ status: "complete", size: 2, players: [
      { tag: ARCHIVE_TEST_PLAYERS[0], name: "Player One", mapPosition: 1, townHall: 18 },
      { tag: ARCHIVE_TEST_PLAYERS[1], name: "Player Two", mapPosition: null, townHall: null },
    ] });
    expect(Object.keys(result.body)).toEqual(["apiVersion", "war", "roster"]);
    expect(JSON.stringify(result.body)).not.toMatch(/private-raw|private-planned|discordUserId|100000000000000[123]/);
  });

  it("never unions guilds or returns names for incomplete, missing, ambiguous, or unowned archive evidence", async () => {
    const war = archiveWar();
    const lookup = archiveLookup(war);
    const own = archiveParticipation();
    const foreign = archiveParticipation(FOREIGN_ARCHIVE_GUILD);
    const scopedDifferent = archiveParticipation(SECOND_ARCHIVE_GUILD).map((row) => ({ ...row, playerName: "Conflicting" }));
    const reader = fixtureReader();
    const request = await serve(reader);
    const cases: Array<[Pick<NonNullable<Awaited<ReturnType<FwaWarArchiveReader["readRoster"]>>>, "lookup" | "participation">, string]> = [
      [{ lookup: null, participation: own }, "unavailable"],
      [{ lookup, participation: [own[0], foreign[1]] }, "incomplete"],
      [{ lookup, participation: [own[0], { ...own[1], guildId: SECOND_ARCHIVE_GUILD }] }, "incomplete"],
      [{ lookup: { ...lookup, endTime: ARCHIVE_NOW }, participation: own }, "ambiguous"],
      [{ lookup, participation: [...own, ...scopedDifferent] }, "ambiguous"],
      [{ lookup, participation: foreign }, "unavailable"],
    ];
    for (const [record, status] of cases) {
      reader.readRoster.mockResolvedValueOnce({ war, ...record, participationTruncated: false });
      const result = await request(API + "/100/roster");
      expect(result.body.roster).toEqual({ status, size: null, players: null });
    }
    reader.readRoster.mockResolvedValueOnce(null);
    expect((await request(API + "/101/roster")).status).toBe(404);
  });

  it("uses a separate quota and reports dependency errors without exposing details", async () => {
    const reader = fixtureReader();
    reader.list.mockRejectedValueOnce(new Error("private database host"));
    const request = await serve(reader, true, 1);
    const first = await request(API);
    expect(first.status).toBe(503);
    expect(JSON.stringify(first.body)).not.toContain("private database host");
    expect((await request(API)).status).toBe(429);
    expect((await request("/api/v1/commands", GENERAL_KEY)).status).toBe(200);
  });

  it("publishes documentation only with the route-specific OpenAPI security scheme", () => {
    const spec = JSON.parse(readFileSync("docs/api/openapi.json", "utf-8"));
    for (const path of [API, API + "/{warId}/roster"]) {
      expect(spec.paths[path].get.security).toEqual([{ fwaArchiveReadKey: [] }]);
      expect(spec.paths[path].get.responses[200].headers["Cache-Control"].schema.const).toBe("no-store");
    }
  });
});
