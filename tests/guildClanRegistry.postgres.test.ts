import { PermissionFlagsBits } from "discord.js";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { GuildClanCommand } from "../src/commands/GuildClan";
import { prisma } from "../src/prisma";
import { GUILD_CLAN_LIMIT, GuildClanService } from "../src/services/GuildClanService";
import { setJoinedGuildSource } from "../src/services/GuildCollectionAccess";
import { guildSetupService } from "../src/services/GuildSetupService";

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
// Collection and rewards run only for servers Dusk is in.
setJoinedGuildSource(() => [SERVER_A, SERVER_B, "1", "2", "300000000000000003"]);
/** `/clan` answers a public server only once it is turned on. */
const turnOn = async (...guildIds: string[]) => {
  for (const guildId of guildIds) await guildSetupService.turnOn(guildId);
  guildSetupService.forget();
};

describe.skipIf(!databaseUrl)("guild clan registry", () => {
  beforeAll(async () => {
    const [row] = await prisma.$queryRaw<Array<{ comment: string | null }>>`
      SELECT shobj_description(oid, 'pg_database') AS comment FROM pg_database WHERE datname = current_database()`;
    if (row?.comment !== "clashcookies:disposable-test-database") throw new Error("Refusing a non-disposable database");
  });
  beforeEach(async () => {
    await prisma.guildClan.deleteMany();
    await prisma.guildSetup.deleteMany();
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
    beforeEach(() => turnOn(SERVER_A, SERVER_B));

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
        "`#2QG2C08UP` is now FWA. Check its points with `/clan points`.",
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
    opponent: { tag: "#OPP", stars: 4, members: [{ tag: "#D1", mapPosition: 3, townhallLevel: 16 }] },
    clan: {
      stars: attacks * 3,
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
    expect(await prisma.guildClanWar.findMany({ select: { clanStars: true, opponentStars: true } }))
      .toEqual([{ clanStars: 6, opponentStars: 4 }]);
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

  it("reads regular wars for competitive clans only and survives a failing source", async () => {
    const { collectGuildClanEvidence } = await import("../src/services/GuildClanWarEvidenceService");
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

    const source = {
      getCurrentWar,
      getClan: vi.fn(async () => ({ memberList: [] })),
      getPlayerRaw: vi.fn(async () => null),
    };
    const { cwlStateService } = await import("../src/services/CwlStateService");
    const cwl = vi.spyOn(cwlStateService, "refreshTrackedCwlStateForClan").mockResolvedValue({} as never);
    // After the CWL days of the month, no CWL calls.
    expect(await collectGuildClanEvidence(source, new Date("2026-12-23T00:00:00Z"))).toEqual({ polled: 3, failed: 1 });
    expect(source.getClan.mock.calls.length).toBe(3);
    expect(cwl).not.toHaveBeenCalled();
    await collectGuildClanEvidence(source, new Date("2026-12-03T00:00:00Z"));
    expect(cwl.mock.calls.map(([input]) => input.clanTag)).toEqual(["#A", "#B", "#F"]);
    cwl.mockRestore();
    expect(getCurrentWar.mock.calls.map(([tag]) => tag)).toEqual(["#A", "#B", "#A", "#B"]);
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
    await prisma.raidMemberWeekendRecord.deleteMany();
    await prisma.cwlEventInstance.deleteMany();
    await prisma.todoPlayerSnapshot.deleteMany();
    await prisma.guildClanMemberWeek.deleteMany();
    await prisma.playerLink.deleteMany({ where: { playerTag: "#PY2QGLV" } });
  });

  it("uses recommended amounts until a server changes them, and rejects out-of-range amounts", async () => {
    const rewards = await import("../src/services/GuildWarRewardService");
    expect(await rewards.getGuildRewards(GUILD)).toEqual(rewards.GUILD_REWARD_DEFAULTS);
    expect(await rewards.setGuildRewards(GUILD, { sixPackBonus: 6 })).toEqual({ ...rewards.GUILD_REWARD_DEFAULTS, sixPackBonus: 6 });
    await expect(rewards.setGuildRewards(GUILD, { participation: 31 })).rejects.toThrow(RangeError);
    expect(await rewards.getGuildRewards(GUILD)).toEqual({ ...rewards.GUILD_REWARD_DEFAULTS, sixPackBonus: 6 });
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
        data: [1, 2].map((attackOrder) => ({ clanTag, warStartTime: start, playerTag: "#PY2QGLV", attackOrder, stars: 3, destruction: 100, firstSeenAt: new Date("2026-12-20T12:00:00Z") })),
      });
    }
    await prisma.playerLink.create({ data: { playerTag: "#PY2QGLV", discordUserId: USER } });
    const identity = await prisma.duskIdentity.create({ data: {} });
    await prisma.duskIdentityBinding.create({ data: { discordUserId: USER, identityId: identity.id } });
    await prisma.duskGuildEnrollment.create({
      data: { guildId: GUILD, identityId: identity.id, enrolledAt: new Date("2026-12-01T00:00:00Z") },
    });

    expect((await runDuskEarnings({ guildId: GUILD, now, env })).counts.CREDITED).toBe(1);
    expect((await runDuskEarnings({ guildId: GUILD, now, env })).counts.CREDITED).toBe(0);
    expect(
      await prisma.duskLedgerEntry.findMany({ where: { guildId: GUILD }, select: { amount: true, policyVersion: true } }),
    ).toEqual([{ amount: 12, policyVersion: expect.stringMatching(/^guild-v3-[0-9a-f]{32}$/) }]);
  });
  it("withholds the speed bonus when an attack was late or its time is unknown", async () => {
    const { loadGuildRewards } = await import("../src/services/GuildWarRewardService");
    const amounts = async () =>
      (await loadGuildRewards({ guildId: GUILD, from: new Date("2026-12-01T00:00:00Z"), to: now, requireVerifiedAccounts: false }))
        .map((reward) => reward.amount);
    const second = { where: { clanTag: "#W", attackOrder: 2 } };
    expect(await amounts()).toEqual([12]);
    await prisma.guildClanWarAttack.updateMany({ ...second, data: { firstSeenAt: new Date("2026-12-20T23:00:00Z") } });
    expect(await amounts()).toEqual([10]);
    await prisma.guildClanWarAttack.updateMany({ ...second, data: { firstSeenAt: null } });
    expect(await amounts()).toEqual([10]);
  });
  it("adds the hit-up bonus only once a server turns it on, once per higher base", async () => {
    const { loadGuildRewards, setGuildRewards, getGuildRewards, guildRewardRatePolicy } = await import("../src/services/GuildWarRewardService");
    const load = () => loadGuildRewards({ guildId: GUILD, from: new Date("2026-12-01T00:00:00Z"), to: now, requireVerifiedAccounts: false });
    await prisma.guildClanWarMember.create({ data: { clanTag: "#W", warStartTime: start, playerTag: "#PY2QGLV", townHall: 14 } });
    await prisma.guildClanWarAttack.updateMany({ where: { clanTag: "#W" }, data: { defenderTag: "#D1", defenderTownHall: 16 } });
    const before = (await load())[0]!;
    expect(before.amount).toBe(10);

    await setGuildRewards(GUILD, { hitUpBonus: 3 });
    // Two attacks on the same base count its two levels once.
    expect((await load())[0]!.amount).toBe(16);
    // A 2-star hit up earns no bonus.
    await prisma.guildClanWarAttack.updateMany({ where: { clanTag: "#W" }, data: { stars: 2 } });
    expect((await load())[0]?.amount).toBe(4);
    await prisma.guildClanWarAttack.updateMany({ where: { clanTag: "#W" }, data: { stars: 3 } });
    expect((await load())[0]!.ratePolicy.version).not.toBe(before.ratePolicy.version);
    await setGuildRewards(GUILD, { hitUpBonus: 30 });
    expect((await load())[0]!.amount).toBe(30);

    await setGuildRewards(GUILD, { hitUpBonus: 0 });
    expect(guildRewardRatePolicy(await getGuildRewards(GUILD)).version).toBe(before.ratePolicy.version);
    await prisma.guildClanWarMember.deleteMany({ where: { clanTag: "#W" } });
  });

  it("pays CWL, raids, donations, activity and Clan Games from the stored evidence, once each", async () => {
    const evidence = await import("../src/services/GuildClanActivityEvidenceService");
    const { persistRaidMemberWeekendRecords } = await import("../src/services/RaidMemberWeekendRecordService");
    const { loadGuildRewards } = await import("../src/services/GuildWarRewardService");
    await prisma.guildClan.create({
      data: { guildId: GUILD, clanTag: "#2QG2C08UP", type: "FWA", createdAt: new Date("2026-11-01T00:00:00Z") },
    });
    const clanTag = "#2QG2C08UP";

    // The existing CWL history.
    await prisma.cwlEventInstance.create({ data: { id: "cwl-test", season: "2026-12", anchorWarTag: "#WAR1", firstObservedAt: now, lastObservedAt: now } });
    await prisma.cwlRoundHistory.create({
      data: {
        eventInstanceId: "cwl-test", season: "2026-12", clanTag, roundDay: 1, roundState: "warEnded",
        startTime: new Date("2026-12-03T10:00:00Z"), endTime: new Date("2026-12-04T10:00:00Z"), sourceUpdatedAt: now,
        members: { create: [{ season: "2026-12", playerTag: "#PY2QGLV", playerName: "One", attacksUsed: 1, stars: 3 }] },
      },
    });

    // The existing raid records; a clan the server lists itself is stored for that server.
    const raid = {
      guildId: GUILD,
      sourceClanTag: clanTag,
      raidSeasonStartTime: new Date("2026-12-11T07:00:00Z"),
      raidSeasonEndTime: new Date("2026-12-14T07:00:00Z"),
      season: { members: [{ tag: "#PY2QGLV", attacks: 6, attackLimit: 5, bonusAttackLimit: 1 }] },
      final: true,
    };
    expect((await persistRaidMemberWeekendRecords(raid)).upsertedCount).toBe(0);
    expect(await persistRaidMemberWeekendRecords({ ...raid, serverListed: true })).toMatchObject({ upsertedCount: 1 });

    // Week of 7 December: a season reset lowers the counter between the third and fourth sighting.
    const counts = [100, 400, 500, 50, 90, 130, 200];
    for (const [day, donations] of counts.entries()) {
      await evidence.recordGuildClanMembers(clanTag, [{ tag: "#PY2QGLV", donations }], new Date(Date.UTC(2026, 11, 7 + day, 12)));
    }

    // The existing linked-player snapshot.
    await prisma.todoPlayerSnapshot.create({
      data: {
        playerTag: "#PY2QGLV", playerName: "One", clanTag, gamesPoints: 4000, lastUpdatedAt: now,
        gamesCycleKey: String(Date.UTC(2026, 10, 22, 8)),
      } as never,
    });

    const paid = await loadGuildRewards({
      guildId: GUILD,
      from: new Date("2026-11-01T00:00:00Z"),
      to: new Date("2026-12-19T00:00:00Z"),
      requireVerifiedAccounts: false,
    });
    expect(paid.map((reward) => [reward.sourceEventType, reward.amount]).sort()).toEqual([
      ["dusk-guild-activity", 2],
      ["dusk-guild-cwl", 4],
      ["dusk-guild-donations", 2],
      ["dusk-guild-games", 4],
      ["dusk-guild-raid", 4],
    ]);
    expect((await prisma.guildClanMemberWeek.findFirstOrThrow()).donations).toBe(600);
  });
});

describe.skipIf(!databaseUrl)("server clan war overlay for todo and reminders", () => {
  const CLAN = "#2QG2C08UP";
  const PLAYER = "#PY2QGLV";
  const start = new Date("2026-10-01T00:00:00Z");
  const now = new Date("2026-10-01T06:00:00Z");
  const snapshot = { playerTag: PLAYER, warActive: false, warSourceUpdatedAt: null };

  beforeAll(async () => {
    await prisma.guildClanWarAttack.deleteMany();
    await prisma.guildClanWarMember.deleteMany();
    await prisma.guildClanWar.deleteMany();
    await prisma.guildClan.deleteMany();
    await prisma.guildClan.create({ data: { guildId: SERVER_A, clanTag: CLAN, name: "Alpha" } });
    const key = { clanTag: CLAN, warStartTime: start };
    await prisma.guildClanWar.create({
      data: { ...key, warEndTime: new Date("2026-10-02T00:00:00Z"), state: "inWar", teamSize: 10, attacksPerMember: 2 },
    });
    await prisma.guildClanWarMember.create({ data: { ...key, playerTag: PLAYER, mapPosition: 3 } });
    await prisma.guildClanWarAttack.create({ data: { ...key, playerTag: PLAYER, attackOrder: 1, stars: 3, destruction: 100 } });
  });

  it("shows a war only to the server that lists the clan, and not after it ends", async () => {
    const { overlayGuildClanWars } = await import("../src/services/GuildClanWarOverlay");
    const [shown] = await overlayGuildClanWars([snapshot], { guildId: SERVER_A }, now);
    expect(shown).toMatchObject({
      warActive: true, warClanTag: CLAN, warClanName: "Alpha", warPosition: 3, warAttacksUsed: 1, warAttacksMax: 2,
    });
    expect(await overlayGuildClanWars([snapshot], { guildId: SERVER_B }, now)).toEqual([snapshot]);

    const [own] = await overlayGuildClanWars([snapshot], "allServers", now);
    expect(own).toMatchObject({ warActive: true, warClanName: CLAN });
    expect(await overlayGuildClanWars([snapshot], { guildId: SERVER_A }, new Date("2026-10-03T00:00:00Z"))).toEqual([snapshot]);
    const tracked = { ...snapshot, warActive: true };
    expect(await overlayGuildClanWars([tracked], { guildId: SERVER_A }, now)).toEqual([tracked]);
  });
});

describe.skipIf(!databaseUrl)("server clan health", () => {
  const CLAN = "#2QG2C08UP";
  const now = new Date("2026-10-15T12:00:00Z");
  const weeks = [new Date("2026-10-05T00:00:00Z"), new Date("2026-10-12T00:00:00Z")];

  beforeAll(async () => {
    await prisma.guildClanWarAttack.deleteMany();
    await prisma.guildClanWarMember.deleteMany();
    await prisma.guildClanWar.deleteMany();
    await prisma.guildClanMemberWeek.deleteMany();
    const row = (playerTag: string, weekStart: Date, activeDays: number, donations = 0) => ({
      clanTag: CLAN, weekStart, playerTag, donations, lastDonationCount: 0, lastSignature: "", activeDays,
    });
    await prisma.guildClanMemberWeek.createMany({
      data: [
        row("#A", weeks[0], 0b11, 40), row("#A", weeks[1], 0b1, 10),
        row("#IDLE", weeks[0], 0), row("#IDLE", weeks[1], 0),
        row("#NEW", weeks[1], 0),
        row("#LEFT", weeks[0], 0),
      ],
    });
    const war = async (warStartTime: Date, state: string) => {
      const key = { clanTag: CLAN, warStartTime };
      await prisma.guildClanWar.create({
        data: { ...key, warEndTime: new Date(warStartTime.getTime() + 1), state, teamSize: 5, attacksPerMember: 2 },
      });
      await prisma.guildClanWarMember.create({ data: { ...key, playerTag: "#A", playerName: "Ace" } });
      await prisma.guildClanWarAttack.create({ data: { ...key, playerTag: "#A", attackOrder: 1, stars: 3, destruction: 100 } });
    };
    await war(new Date("2026-10-06T00:00:00Z"), "warEnded");
    await war(new Date("2026-10-13T00:00:00Z"), "inWar");
  });

  it("counts only finished wars and current members, and does not call a newcomer inactive", async () => {
    const { getGuildClanHealth, formatGuildClanHealth } = await import("../src/services/GuildClanHealthService");
    const health = (await getGuildClanHealth(CLAN, 4, now))!;
    expect(health.warsRecorded).toBe(1);
    expect(health.members.map((m) => m.playerTag).sort()).toEqual(["#A", "#IDLE", "#NEW"]);
    expect(health.members.find((m) => m.playerTag === "#A")).toMatchObject({
      donations: 50, activeDays: 3, warAttacksUsed: 1, warAttacksAllowed: 2,
    });
    const text = formatGuildClanHealth(health, new Map()).join("\n");
    expect(text).toContain("**No activity seen (1)**\n- Unknown player `#IDLE`");
    expect(text).toContain("- Ace `#A`: 1");
    expect(await getGuildClanHealth("#2RVGJYLC0", 4, now)).toBeNull();
  });

  it("refuses a clan the server has not listed", async () => {
    await prisma.guildClan.deleteMany();
    await prisma.guildClan.create({ data: { guildId: SERVER_A, clanTag: CLAN } });
    await turnOn(SERVER_B);
    const editReply = vi.fn();
    const interaction = {
      guildId: SERVER_B,
      memberPermissions: { has: () => true },
      deferReply: vi.fn(),
      editReply,
      options: { getSubcommand: () => "health", getString: () => CLAN, getInteger: () => null },
    };
    await GuildClanCommand.run({} as never, interaction as never, {} as never);
    expect(editReply.mock.calls[0][0].content).toContain("is not on this server's list");
  });
});

describe.skipIf(!databaseUrl)("server clan CWL and raid reports", () => {
  const CLAN = "#2QG2C08UP";
  const now = new Date("2026-10-05T12:00:00Z");

  beforeAll(async () => {
    await prisma.cwlEventInstance.deleteMany();
    await prisma.raidMemberWeekendRecord.deleteMany();
    const event = await prisma.cwlEventInstance.create({
      data: { season: "2026-10", anchorWarTag: "#REPORT", firstObservedAt: now, lastObservedAt: now },
    });
    for (const [roundDay, roundState] of [[1, "warEnded"], [2, "inWar"]] as const) {
      const key = { eventInstanceId: event.id, season: "2026-10", clanTag: CLAN, roundDay };
      await prisma.cwlRoundHistory.create({ data: { ...key, roundState, sourceUpdatedAt: now } });
      await prisma.cwlRoundMemberHistory.create({
        data: { ...key, playerTag: "#A", playerName: "Ace", attacksUsed: 0, attacksAvailable: 1 },
      });
    }
    const raid = { sourceClanTag: CLAN, playerTag: "#A", playerName: "Ace", attackLimit: 5, bonusAttackLimit: 1, observedAt: now };
    await prisma.raidMemberWeekendRecord.createMany({
      data: [
        { ...raid, guildId: SERVER_A, raidSeasonStartTime: new Date("2026-09-25T07:00:00Z"), attacksUsed: 6 },
        { ...raid, guildId: SERVER_A, raidSeasonStartTime: new Date("2026-10-02T07:00:00Z"), attacksUsed: 4, capitalResourcesLooted: 900 },
        { ...raid, guildId: SERVER_B, raidSeasonStartTime: new Date("2026-10-09T07:00:00Z"), attacksUsed: 1 },
      ],
    });
  });

  it("counts finished rounds only and keeps each server's raid records apart", async () => {
    const { getGuildClanCwlReport, getGuildClanRaidReport } = await import("../src/services/GuildClanReportService");
    expect(await getGuildClanCwlReport(CLAN, now)).toMatchObject({
      rounds: 1, members: [{ playerTag: "#A", used: 0, allowed: 1 }],
    });
    expect(await getGuildClanRaidReport(SERVER_A, CLAN)).toMatchObject({
      weekendStart: new Date("2026-10-02T07:00:00Z"), final: false, members: [{ used: 4, allowed: 6, total: 900 }],
    });
    expect(await getGuildClanRaidReport("300000000000000003", CLAN)).toBeNull();
  });
});

describe("server clan poll rotation", () => {
  it("stays within the limit and reaches every clan in turn", async () => {
    const { guildClanPollSlice, GUILD_CLAN_WAR_INTERVAL_MS } = await import("../src/services/GuildClanWarEvidenceService");
    const tags = ["#A", "#B", "#C", "#D", "#E"];
    expect(guildClanPollSlice(tags, new Date(0), 5)).toEqual(tags);
    const passes = [0, 1, 2].map((pass) => guildClanPollSlice(tags, new Date(pass * GUILD_CLAN_WAR_INTERVAL_MS), 2));
    expect(passes.every((slice) => slice.length === 2)).toBe(true);
    expect(new Set(passes.flat())).toEqual(new Set(tags));
  });
});

describe.skipIf(!databaseUrl)("held server clans", () => {
  const CLAN = "#2QG2C08UP";
  const GUILD = "300000000000000003";
  const OTHER = "200000000000000002";
  const PLAYER = "#PY2QGLV";
  const listed = new Date("2026-12-01T00:00:00Z");
  const from = new Date("2026-12-01T00:00:00Z");
  const to = new Date("2026-12-28T00:00:00Z");
  const save = async (patch: object = {}) => {
    const { usePlatformPolicy } = await import("../src/services/platformPolicy/activePolicy");
    const { initialDocument } = await import("../src/services/platformPolicy/policyDocument");
    usePlatformPolicy({
      current: () => ({ managed: true, version: 1, document: { ...initialDocument(), ...patch } }),
    } as never);
  };
  const war = async (day: number) => {
    const key = { clanTag: CLAN, warStartTime: new Date(Date.UTC(2026, 11, day, 10)) };
    await prisma.guildClanWar.create({
      data: { ...key, warEndTime: new Date(Date.UTC(2026, 11, day + 1, 10)), state: "warEnded", teamSize: 5, attacksPerMember: 1 },
    });
    await prisma.guildClanWarAttack.create({ data: { ...key, playerTag: PLAYER, attackOrder: 1, stars: 3, destruction: 100 } });
  };
  const paidDays = async () => {
    const { loadGuildRewards } = await import("../src/services/GuildWarRewardService");
    return (await loadGuildRewards({ guildId: GUILD, from, to, requireVerifiedAccounts: false }))
      .map((reward) => reward.activityStartAt!.getUTCDate())
      .sort((a, b) => a - b);
  };

  beforeAll(async () => {
    await prisma.guildClanWarAttack.deleteMany();
    await prisma.guildClanWarMember.deleteMany();
    await prisma.guildClanWar.deleteMany();
    await prisma.guildClan.deleteMany();
    await prisma.blacklistClan.deleteMany();
    await prisma.botSetting.deleteMany({ where: { key: "guild-clan.last-held.v1" } });
    await prisma.playerLink.deleteMany({ where: { playerTag: PLAYER } });
    await prisma.playerLink.create({ data: { playerTag: PLAYER, discordUserId: "400000000000000004" } });
    await prisma.duskIdentityBinding.deleteMany({ where: { discordUserId: "400000000000000004" } });
    const identity = await prisma.duskIdentity.create({ data: {} });
    await prisma.duskIdentityBinding.create({ data: { discordUserId: "400000000000000004", identityId: identity.id } });
    for (const guildId of [GUILD, OTHER]) {
      await prisma.guildClan.create({ data: { guildId, clanTag: CLAN, name: "Alpha", createdAt: listed } });
    }
    await turnOn(GUILD, OTHER);
    await prisma.blacklistClan.create({
      data: { clanTag: CLAN, sourceLabel: "synthetic", firstSeenAt: listed, lastSeenAt: listed },
    });
    await war(5);
  });
  afterAll(async () => {
    const { usePlatformPolicy } = await import("../src/services/platformPolicy/activePolicy");
    usePlatformPolicy(null);
  });

  it("pays nothing while held, and after release only for work that started afterwards", async () => {
    const { recordHeldClans, forgetBlacklistRead } = await import("../src/services/GuildClanHold");
    forgetBlacklistRead();
    expect(await paidDays()).toEqual([5]);
    await save();
    expect(await paidDays()).toEqual([]);
    // What the collection pass notes while the hold is in force.
    await recordHeldClans([{ guildId: GUILD, clanTag: CLAN }], new Date("2026-12-12T00:00:00Z"));
    await war(10);
    await war(15);
    await save({ clanDecisions: { [`${GUILD}:${CLAN}`]: "allow" } });
    expect(await paidDays()).toEqual([15]);
    // Releasing by taking the clan off the blacklist is the same.
    await save();
    await prisma.blacklistClan.updateMany({ data: { active: false } });
    forgetBlacklistRead();
    expect(await paidDays()).toEqual([15]);
    await prisma.blacklistClan.updateMany({ data: { active: true } });
    forgetBlacklistRead();
  });

  it("hides the clan's war from the holding server only, and from personal reminders once held everywhere", async () => {
    const { overlayGuildClanWars } = await import("../src/services/GuildClanWarOverlay");
    const key = { clanTag: CLAN, warStartTime: new Date("2026-12-27T10:00:00Z") };
    await prisma.guildClanWar.create({
      data: { ...key, warEndTime: new Date("2026-12-28T10:00:00Z"), state: "inWar", teamSize: 5, attacksPerMember: 2 },
    });
    await prisma.guildClanWarMember.create({ data: { ...key, playerTag: PLAYER, mapPosition: 1 } });
    const snapshot = { playerTag: PLAYER, warActive: false, warSourceUpdatedAt: null };
    const now = new Date("2026-12-27T12:00:00Z");
    const shown = async (scope: { guildId: string } | "allServers") =>
      (await overlayGuildClanWars([snapshot], scope, now))[0]!.warActive;

    await save({ clanDecisions: { [`${OTHER}:${CLAN}`]: "allow" } });
    expect([await shown({ guildId: GUILD }), await shown({ guildId: OTHER }), await shown("allServers")])
      .toEqual([false, true, true]);
    await save();
    expect([await shown({ guildId: OTHER }), await shown("allServers")]).toEqual([false, false]);
  });

  it("tells an administrator neutrally, still links the clan and lets it be removed", async () => {
    await save();
    const run = async (subcommand: string) => {
      const editReply = vi.fn(async (_input: { content: string }) => undefined);
      await GuildClanCommand.run(
        {} as any,
        {
          guildId: GUILD,
          memberPermissions: { has: () => true },
          member: null,
          deferReply: vi.fn(),
          editReply,
          options: {
            getSubcommand: () => subcommand,
            getString: (name: string) => (name === "tag" ? CLAN : name === "type" ? "FWA" : null),
            getInteger: () => null,
          },
        } as any,
        { getClan: vi.fn(async () => ({ name: "Alpha" })) } as any,
      );
      return String(editReply.mock.calls.at(-1)?.[0]?.content);
    };
    const held = "Dusk isn't running for this clan right now.";

    expect(await run("remove")).toContain("Removed");
    const added = await run("add");
    expect(added).toContain("Added Alpha");
    expect(added).toContain(held);
    expect(added).not.toContain("/clan points");
    expect(await run("list")).toContain(held);
    for (const subcommand of ["health", "cwl", "raids", "points"]) expect(await run(subcommand)).toBe(held);
    expect((await run("list")).toLowerCase()).not.toContain("blacklist");
  });
});
