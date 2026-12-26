import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { prisma } from "../src/prisma";
import { GUILD_CLAN_LIMIT, GuildClanService } from "../src/services/GuildClanService";

/**
 * Real PostgreSQL proof that each server owns its own clan list.
 * Skipped unless GUILD_CLAN_PG_TEST_URL names a disposable loopback database with the Prisma schema
 * (see scripts/verify-postgres-suites.sh).
 */
const databaseUrl = process.env.GUILD_CLAN_PG_TEST_URL;
if (databaseUrl) process.env.DATABASE_URL = databaseUrl;

const SERVER_A = "100000000000000001";
const SERVER_B = "200000000000000002";

const service = new GuildClanService();
const tags = async (guildId: string) => (await service.list(guildId)).map((clan) => clan.clanTag);

describe.skipIf(!databaseUrl)("guild clan registry", () => {
  beforeAll(async () => {
    const [row] = await prisma.$queryRaw<Array<{ comment: string | null }>>`
      SELECT shobj_description(oid, 'pg_database') AS comment FROM pg_database WHERE datname = current_database()`;
    if (row?.comment !== "clashcookies:disposable-test-database") throw new Error("Refusing a non-disposable database");
  });
  beforeEach(async () => {
    await prisma.guildClan.deleteMany();
    await prisma.trackedClan.deleteMany();
  });
  afterAll(async () => {
    await prisma.$disconnect();
  });

  it("keeps each server's list private and lets two servers list the same clan", async () => {
    await service.add({ guildId: SERVER_A, clanTag: "2qg2c08up", name: "Alpha" });
    await service.add({ guildId: SERVER_A, clanTag: "#2RVGJYLC0" });
    await service.add({ guildId: SERVER_B, clanTag: "#2QG2C08UP", name: "Beta's view" });

    expect(await service.list(SERVER_A)).toEqual([
      { clanTag: "#2QG2C08UP", name: "Alpha" },
      { clanTag: "#2RVGJYLC0", name: null },
    ]);
    expect(await service.list(SERVER_B)).toEqual([{ clanTag: "#2QG2C08UP", name: "Beta's view" }]);

    expect(await service.remove({ guildId: SERVER_B, clanTag: "#2RVGJYLC0" })).toBe("not_found");
    expect(await service.remove({ guildId: SERVER_B, clanTag: "2QG2C08UP" })).toBe("removed");
    expect(await tags(SERVER_A)).toEqual(["#2QG2C08UP", "#2RVGJYLC0"]);
    expect(await tags(SERVER_B)).toEqual([]);
  });

  it("never writes to the FWA registry", async () => {
    await service.add({ guildId: SERVER_A, clanTag: "#2QG2C08UP" });
    expect(await prisma.trackedClan.count()).toBe(0);
  });

  it("treats a repeated add as one clan and keeps the first name", async () => {
    expect(await service.add({ guildId: SERVER_A, clanTag: "#2QG2C08UP", name: "Alpha" })).toBe("added");
    expect(await service.add({ guildId: SERVER_A, clanTag: "2qg2c08up", name: "Other" })).toBe("already_added");
    expect(await service.list(SERVER_A)).toEqual([{ clanTag: "#2QG2C08UP", name: "Alpha" }]);
  });

  it("holds the per-server limit under concurrent adds", async () => {
    const alphabet = "0289PYLQGRJCUV";
    const candidates = Array.from({ length: GUILD_CLAN_LIMIT + 3 }, (_, i) => `#2QG2C08${alphabet[i]}`);
    const results = await Promise.all(candidates.map((clanTag) => service.add({ guildId: SERVER_A, clanTag })));

    expect(results.filter((result) => result === "added")).toHaveLength(GUILD_CLAN_LIMIT);
    expect(results.filter((result) => result === "limit_reached")).toHaveLength(3);
    expect(await tags(SERVER_A)).toHaveLength(GUILD_CLAN_LIMIT);
    expect(await service.add({ guildId: SERVER_B, clanTag: candidates[0] })).toBe("added");
  });

  it("refuses a malformed tag or server id without writing", async () => {
    for (const clanTag of ["", "#", "#ABC", "not a tag"]) {
      expect(await service.add({ guildId: SERVER_A, clanTag })).toBe("invalid_tag");
    }
    expect(await service.add({ guildId: "", clanTag: "#2QG2C08UP" })).toBe("invalid_guild");
    expect(await service.list("")).toEqual([]);
    expect(await prisma.guildClan.count()).toBe(0);
  });
});
