import { PermissionFlagsBits } from "discord.js";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { GuildClanCommand } from "../src/commands/GuildClan";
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
    await service.add({ guildId: SERVER_A, type: "COMPETITIVE", clanTag: "2qg2c08up", name: "Alpha" });
    await service.add({ guildId: SERVER_A, type: "COMPETITIVE", clanTag: "#2RVGJYLC0" });
    await service.add({ guildId: SERVER_B, type: "COMPETITIVE", clanTag: "#2QG2C08UP", name: "Beta's view" });

    expect(await service.list(SERVER_A)).toEqual([
      { clanTag: "#2QG2C08UP", name: "Alpha", type: "COMPETITIVE" },
      { clanTag: "#2RVGJYLC0", name: null, type: "COMPETITIVE" },
    ]);
    expect(await service.list(SERVER_B)).toEqual([{ clanTag: "#2QG2C08UP", name: "Beta's view", type: "COMPETITIVE" }]);

    expect(await service.remove({ guildId: SERVER_B, clanTag: "#2RVGJYLC0" })).toBe("not_found");
    expect(await service.remove({ guildId: SERVER_B, clanTag: "2QG2C08UP" })).toBe("removed");
    expect(await tags(SERVER_A)).toEqual(["#2QG2C08UP", "#2RVGJYLC0"]);
    expect(await tags(SERVER_B)).toEqual([]);
  });

  it("never writes to the FWA registry", async () => {
    await service.add({ guildId: SERVER_A, type: "COMPETITIVE", clanTag: "#2QG2C08UP" });
    expect(await prisma.trackedClan.count()).toBe(0);
  });

  it("treats a repeated add as one clan and keeps the first name", async () => {
    expect(await service.add({ guildId: SERVER_A, type: "COMPETITIVE", clanTag: "#2QG2C08UP", name: "Alpha" })).toBe("added");
    expect(await service.add({ guildId: SERVER_A, type: "COMPETITIVE", clanTag: "2qg2c08up", name: "Other" })).toBe("already_added");
    expect(await service.list(SERVER_A)).toEqual([{ clanTag: "#2QG2C08UP", name: "Alpha", type: "COMPETITIVE" }]);
  });

  it("holds the per-server limit under concurrent adds", async () => {
    const alphabet = "0289PYLQGRJCUV";
    const candidates = Array.from({ length: GUILD_CLAN_LIMIT + 3 }, (_, i) => `#2QG2C08${alphabet[i]}`);
    const results = await Promise.all(candidates.map((clanTag) => service.add({ guildId: SERVER_A, type: "COMPETITIVE", clanTag })));

    expect(results.filter((result) => result === "added")).toHaveLength(GUILD_CLAN_LIMIT);
    expect(results.filter((result) => result === "limit_reached")).toHaveLength(3);
    expect(await tags(SERVER_A)).toHaveLength(GUILD_CLAN_LIMIT);
    expect(await service.add({ guildId: SERVER_B, type: "COMPETITIVE", clanTag: candidates[0] })).toBe("added");
  });

  describe("/clan in another server", () => {
    const cocService = { getClan: vi.fn(async (tag: string) => ({ name: `Clan ${tag}` })) };

    async function run(guildId: string, subcommand: string, tag?: string, administrator = true, type = "COMPETITIVE") {
      const editReply = vi.fn(async (_input: { content: string }) => undefined);
      await GuildClanCommand.run(
        {} as never,
        {
          guildId,
          deferReply: vi.fn(async () => undefined),
          editReply,
          memberPermissions: { has: (flag: bigint) => administrator && flag === PermissionFlagsBits.Administrator },
          options: { getSubcommand: () => subcommand, getString: (name: string) => (name === "type" ? type : (tag ?? null)) },
        } as never,
        cocService as never,
      );
      return editReply.mock.calls[0]![0].content;
    }

    it("lets each server's administrator manage only that server's clans", async () => {
      expect(await run(SERVER_A, "add", "2qg2c08up")).toBe("Added Clan #2QG2C08UP `#2QG2C08UP` as competitive.");
      expect(await run(SERVER_B, "list")).toBe("No clans yet. Add one with `/clan add`.");
      expect(await run(SERVER_B, "remove", "#2QG2C08UP")).toBe("`#2QG2C08UP` is not on this server's list.");
      expect(await run(SERVER_A, "list")).toBe(`Clans (1/${GUILD_CLAN_LIMIT}):\n- Clan #2QG2C08UP \`#2QG2C08UP\` · competitive`);
      expect(await run(SERVER_A, "remove", "#2QG2C08UP")).toBe("Removed `#2QG2C08UP`.");
      expect(await prisma.trackedClan.count()).toBe(0);
    });

    it("changes a clan's type in one server only, without starting FWA tracking", async () => {
      await run(SERVER_A, "add", "#2QG2C08UP");
      await run(SERVER_B, "add", "#2QG2C08UP");
      expect(await run(SERVER_A, "add", "#2QG2C08UP", true, "FWA")).toBe(
        "`#2QG2C08UP` is now FWA. FWA tools are not available in this server yet.",
      );
      expect((await service.list(SERVER_A)).map((clan) => clan.type)).toEqual(["FWA"]);
      expect((await service.list(SERVER_B)).map((clan) => clan.type)).toEqual(["COMPETITIVE"]);
      expect(await prisma.trackedClan.count()).toBe(0);
    });

    it("refuses non-administrators and unknown clans without writing", async () => {
      for (const subcommand of ["add", "remove", "list"]) {
        expect(await run(SERVER_A, subcommand, "#2QG2C08UP", false)).toContain("Only a server administrator");
      }
      cocService.getClan.mockRejectedValueOnce(new Error("404"));
      expect(await run(SERVER_A, "add", "#2QG2C08UP")).toContain("Could not look up");
      expect(await prisma.guildClan.count()).toBe(0);
    });
  });

  it("refuses a malformed tag or server id without writing", async () => {
    for (const clanTag of ["", "#", "#ABC", "not a tag"]) {
      expect(await service.add({ guildId: SERVER_A, type: "COMPETITIVE", clanTag })).toBe("invalid_tag");
    }
    expect(await service.add({ guildId: "", type: "COMPETITIVE", clanTag: "#2QG2C08UP" })).toBe("invalid_guild");
    expect(await service.list("")).toEqual([]);
    expect(await prisma.guildClan.count()).toBe(0);
  });
});
