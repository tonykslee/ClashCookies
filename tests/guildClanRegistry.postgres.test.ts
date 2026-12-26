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

describe.skipIf(!databaseUrl)("GuildClan war evidence", () => {
  const war = (state: string, attacks: number) => ({
    state: state as any,
    startTime: "20261220T100000.000Z",
    endTime: "20261221T100000.000Z",
    teamSize: 5,
    attacksPerMember: 2,
    opponent: { tag: "#OPP", members: [{ tag: "#D1", mapPosition: 3, townhallLevel: 16 }] },
    clan: {
      members: [
        {
          tag: "#P1",
          name: "One",
          mapPosition: 1,
          townhallLevel: 15,
          attacks: [1, 2].slice(0, attacks).map((order) => ({ order, defenderTag: "#D1", stars: 3, destructionPercentage: 100 })),
        },
        { tag: "#P2", name: "Two", mapPosition: 2, townhallLevel: 14 },
      ],
    },
  });

  beforeEach(async () => {
    await prisma.guildClan.deleteMany();
    await prisma.guildClanWar.deleteMany();
    await prisma.guildClanWarMember.deleteMany();
    await prisma.guildClanWarAttack.deleteMany();
  });

  it("keeps the first sighting of each attack and never reopens an ended war", async () => {
    const { recordGuildClanWar } = await import("../src/services/GuildClanWarEvidenceService");
    const first = new Date("2026-12-20T12:00:00Z");
    expect(await recordGuildClanWar("#C", war("preparation", 0))).toBe(false);
    await recordGuildClanWar("#C", war("inWar", 1), first);
    await recordGuildClanWar("#C", war("inWar", 1), new Date("2026-12-20T13:00:00Z"));
    await recordGuildClanWar("#C", war("warEnded", 2));
    await recordGuildClanWar("#C", war("inWar", 2), new Date("2026-12-21T12:00:00Z"));

    expect((await prisma.guildClanWar.findMany()).map((row) => row.state)).toEqual(["warEnded"]);
    expect(await prisma.guildClanWarMember.count()).toBe(2);
    expect(
      await prisma.guildClanWarAttack.findMany({
        orderBy: { attackOrder: "asc" },
        select: { playerTag: true, stars: true, defenderPosition: true, defenderTownHall: true, firstSeenAt: true },
      }),
    ).toEqual([
      { playerTag: "#P1", stars: 3, defenderPosition: 3, defenderTownHall: 16, firstSeenAt: first },
      { playerTag: "#P1", stars: 3, defenderPosition: 3, defenderTownHall: 16, firstSeenAt: null },
    ]);
  });

  it("polls each competitive clan once, skips FWA clans and survives a failing clan", async () => {
    const { collectGuildClanWars } = await import("../src/services/GuildClanWarEvidenceService");
    await prisma.guildClan.createMany({
      data: [
        { guildId: "1", clanTag: "#A" },
        { guildId: "2", clanTag: "#A" },
        { guildId: "1", clanTag: "#B" },
        { guildId: "1", clanTag: "#F", type: "FWA" },
      ],
    });
    const getCurrentWar = vi.fn(async (tag: string) => {
      if (tag === "#A") throw new Error("CoC API error 403");
      return war("inWar", 1);
    });

    expect(await collectGuildClanWars({ getCurrentWar })).toEqual({ polled: 2, recorded: 1, failed: 1 });
    expect(getCurrentWar.mock.calls.map(([tag]) => tag)).toEqual(["#A", "#B"]);
    expect((await prisma.guildClanWar.findMany()).map((row) => row.clanTag)).toEqual(["#B"]);
  });
});

describe.skipIf(!databaseUrl)("guild war rewards", () => {
  const GUILD = "300000000000000003";
  const USER = "400000000000000004";
  const start = new Date("2026-12-20T10:00:00Z");
  const end = new Date("2026-12-21T10:00:00Z");
  const env = {
    DUSK_EARNING_GUILDS: `${GUILD}=2026-12-01T00:00:00Z`,
    POLLING_MODE: "active",
    DEPLOY_ENV: "prod",
  } as NodeJS.ProcessEnv;
  const now = new Date("2026-12-23T00:00:00Z");

  beforeAll(async () => {
    await prisma.guildClan.deleteMany();
    await prisma.guildClanWar.deleteMany();
    await prisma.guildClanWarMember.deleteMany();
    await prisma.guildClanWarAttack.deleteMany();
    await prisma.guildWarReward.deleteMany();
    await prisma.playerLink.deleteMany({ where: { playerTag: "#PY2" } });
  });

  it("uses recommended amounts until a server changes them, and rejects out-of-range amounts", async () => {
    const rewards = await import("../src/services/GuildWarRewardService");
    expect(await rewards.getGuildWarReward(GUILD)).toEqual({ participation: 4, sixPackBonus: 4, speedBonus: 2 });
    expect(await rewards.setGuildWarReward(GUILD, { sixPackBonus: 6 })).toEqual({ participation: 4, sixPackBonus: 6, speedBonus: 2 });
    await expect(rewards.setGuildWarReward(GUILD, { participation: 31 })).rejects.toThrow(RangeError);
    expect(await rewards.getGuildWarReward(GUILD)).toEqual({ participation: 4, sixPackBonus: 6, speedBonus: 2 });
  });

  it("credits an enrolled member once for a war, only for clans listed before it started", async () => {
    const { runDuskEarnings } = await import("../src/services/DuskEarningService");
    await prisma.guildClan.createMany({
      data: [
        { guildId: GUILD, clanTag: "#W", createdAt: new Date("2026-12-10T00:00:00Z") },
        { guildId: GUILD, clanTag: "#LATE", createdAt: new Date("2026-12-22T00:00:00Z") },
      ],
    });
    for (const clanTag of ["#W", "#LATE"]) {
      await prisma.guildClanWar.create({
        data: { clanTag, warStartTime: start, warEndTime: end, state: "warEnded", teamSize: 5, attacksPerMember: 2 },
      });
      await prisma.guildClanWarAttack.createMany({
        data: [1, 2].map((attackOrder) => ({ clanTag, warStartTime: start, playerTag: "#PY2", attackOrder, stars: 3, destruction: 100, firstSeenAt: new Date("2026-12-20T12:00:00Z") })),
      });
    }
    await prisma.playerLink.create({ data: { playerTag: "#PY2", discordUserId: USER } });
    const identity = await prisma.duskIdentity.create({ data: {} });
    await prisma.duskIdentityBinding.create({ data: { discordUserId: USER, identityId: identity.id } });
    await prisma.duskGuildEnrollment.create({
      data: { guildId: GUILD, identityId: identity.id, enrolledAt: new Date("2026-12-01T00:00:00Z") },
    });

    expect((await runDuskEarnings({ guildId: GUILD, now, env })).counts.CREDITED).toBe(1);
    expect((await runDuskEarnings({ guildId: GUILD, now, env })).counts.CREDITED).toBe(0);
    expect(
      await prisma.duskLedgerEntry.findMany({ where: { guildId: GUILD }, select: { amount: true, policyVersion: true } }),
    ).toEqual([{ amount: 12, policyVersion: "guild-war-v2-4-6-2" }]);
  });
  it("withholds the speed bonus when an attack was late or its time is unknown", async () => {
    const { loadGuildWarRewards } = await import("../src/services/GuildWarRewardService");
    const amounts = async () =>
      (await loadGuildWarRewards({ guildId: GUILD, from: new Date("2026-12-01T00:00:00Z"), to: now, requireVerifiedAccounts: false }))
        .map((reward) => reward.amount);
    const second = { where: { clanTag: "#W", attackOrder: 2 } };
    expect(await amounts()).toEqual([12]);
    await prisma.guildClanWarAttack.updateMany({ ...second, data: { firstSeenAt: new Date("2026-12-20T23:00:00Z") } });
    expect(await amounts()).toEqual([10]);
    await prisma.guildClanWarAttack.updateMany({ ...second, data: { firstSeenAt: null } });
    expect(await amounts()).toEqual([10]);
  });
});
