import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "../src/prisma";
import { GuildClanService } from "../src/services/GuildClanService";
import { collectGuildClanEvidence } from "../src/services/GuildClanWarEvidenceService";
import { collectionGuildIds, setJoinedGuildSource } from "../src/services/GuildCollectionAccess";
import { GuildSetupService, PUBLIC_ACTIVE_CLAN_LIMIT } from "../src/services/GuildSetupService";

/**
 * Real PostgreSQL proof of per-server setup state, turn-on and the shared public clan limit.
 * Skipped unless GUILD_SETUP_PG_TEST_URL names a disposable loopback database with the Prisma schema
 * (see scripts/verify-postgres-suites.sh).
 */
const databaseUrl = process.env.GUILD_SETUP_PG_TEST_URL;
if (databaseUrl) process.env.DATABASE_URL = databaseUrl;

const HOME = "100000000000000001";
const PILOT = "200000000000000002";
const A = "300000000000000003";
const B = "400000000000000004";
const C = "500000000000000005";
/** Stands for other public servers that already fill part of the shared limit. */
const FILLER = "600000000000000006";
const ROLE = "700000000000000007";

const setup = new GuildSetupService();
const clans = new GuildClanService();

const ALPHABET = "0289PYLQGRJCUV";
const tag = (n: number) => `#2QG2${ALPHABET[Math.floor(n / 196) % 14]}${ALPHABET[Math.floor(n / 14) % 14]}${ALPHABET[n % 14]}`;
const add = (guildId: string, n: number, type: "COMPETITIVE" | "FWA" = "COMPETITIVE") =>
  clans.add({ guildId, clanTag: tag(n), type });

/** Put `count` distinct active clans on another public server. */
async function fill(count: number) {
  await prisma.guildSetup.create({ data: { guildId: FILLER, activatedAt: new Date() } });
  await prisma.guildClan.createMany({
    data: Array.from({ length: count }, (_, i) => ({ guildId: FILLER, clanTag: tag(1000 + i), preSetup: false })),
  });
}
const freeFiller = (count: number) =>
  prisma.guildClan.deleteMany({ where: { guildId: FILLER, clanTag: { in: Array.from({ length: count }, (_, i) => tag(1000 + i)) } } });

describe.skipIf(!databaseUrl)("server setup", () => {
  beforeAll(async () => {
    const [row] = await prisma.$queryRaw<Array<{ comment: string | null }>>`
      SELECT shobj_description(oid, 'pg_database') AS comment FROM pg_database WHERE datname = current_database()`;
    if (row?.comment !== "clashcookies:disposable-test-database") throw new Error("Refusing a non-disposable database");
  });
  beforeEach(async () => {
    vi.stubEnv("GUILD_ID", HOME);
    vi.stubEnv("DISCORD_TEST_COMMAND_GUILD_IDS", PILOT);
    setJoinedGuildSource(() => [HOME, PILOT, A, B, C, FILLER]);
    await prisma.guildClan.deleteMany();
    await prisma.guildSetup.deleteMany();
    setup.forget();
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await prisma.$disconnect();
  });

  it("collects for a server only once it is turned on, and always for the primary server", async () => {
    await add(A, 1);
    expect(await collectionGuildIds()).toEqual([HOME]);
    expect((await setup.read(A)).status).toBe("off");

    expect(await setup.turnOn(A)).toBe("on");
    expect(await setup.turnOn(A)).toBe("already_on");
    expect(await collectionGuildIds()).toEqual([HOME, A]);
    expect((await setup.read(A)).status).toBe("on");
    expect(await setup.turnOn(HOME)).toBe("already_on");
    expect(await setup.turnOn("nope")).toBe("invalid_guild");
  });

  it("turns a server on once under concurrent presses", async () => {
    await add(A, 1);
    const results = await Promise.all(Array.from({ length: 5 }, () => setup.turnOn(A)));
    expect(results.filter((result) => result === "on")).toHaveLength(1);
    expect(results.filter((result) => result === "already_on")).toHaveLength(4);
  });

  it("treats a server that had clans before setup existed as turned on, and keeps it so", async () => {
    // The migration marks existing rows through the column default.
    await prisma.guildClan.create({ data: { guildId: A, clanTag: tag(1), createdAt: new Date("2026-12-01T00:00:00Z") } });
    await prisma.guildClan.create({ data: { guildId: B, clanTag: tag(2) } });
    expect(await clans.remove({ guildId: B, clanTag: tag(2) })).toBe("removed");

    expect(await collectionGuildIds()).toEqual([HOME, A, B]);
    expect((await setup.read(A)).activatedAt).toEqual(new Date("2026-12-01T00:00:00Z"));
    await clans.remove({ guildId: A, clanTag: tag(1) });
    expect((await setup.read(A)).status).toBe("on");
  });

  it("saves choices and progress, with defaults from the clan types", async () => {
    await add(A, 1);
    expect(await setup.read(A)).toMatchObject({ step: null, customized: false, features: ["reports", "cwl", "raids", "ann"] });
    await add(A, 2, "FWA");
    await setup.saveStep(A, "features");
    expect((await setup.read(A)).features).toEqual(["reports", "cwl", "raids", "ann", "points"]);

    await setup.saveFeatures(A, ["reports", "raids"]);
    expect(await setup.saveClanFeatures(A, tag(2), ["reports", "points"])).toBe("saved");
    expect(await setup.saveClanFeatures(A, tag(9), ["reports"])).toBe("not_found");
    expect(await setup.read(A)).toMatchObject({
      step: "features",
      customized: true,
      features: ["reports", "raids"],
      clans: [
        { clanTag: tag(1), type: "COMPETITIVE", features: ["reports", "raids"] },
        // points is off for the server, so no clan has it.
        { clanTag: tag(2), type: "FWA", features: ["reports"] },
      ],
    });
    await setup.saveFeatures(A, null);
    expect((await setup.read(A)).clans.map((clan) => clan.features)).toEqual([
      ["reports", "cwl", "raids"],
      ["reports", "points"],
    ]);
  });

  it("offers the points check by default when the first FWA clan arrives after the features were chosen", async () => {
    await add(A, 1);
    await setup.saveFeatures(A, ["reports"]);
    await add(A, 2, "FWA");
    expect((await setup.read(A)).features).toEqual(["reports", "points"]);
  });

  it("stores the leader role, the welcome message and the introduction", async () => {
    await setup.saveLeaderRole(A, ROLE);
    // @everyone has the server's own id.
    await expect(setup.saveLeaderRole(A, A)).rejects.toThrow(RangeError);
    expect(await setup.recordWelcome(A, { channelId: "1", messageId: "2" })).toBe(true);
    expect(await setup.recordWelcome(A, { channelId: "3", messageId: "4" })).toBe(false);
    await setup.recordIntroPosted(A, new Date("2026-12-29T00:00:00Z"));
    expect(await setup.read(A)).toMatchObject({
      leaderRoleId: ROLE,
      welcome: { channelId: "1", messageId: "2" },
      introPostedAt: new Date("2026-12-29T00:00:00Z"),
      status: "off",
    });
    await setup.saveLeaderRole(A, null);
    expect((await setup.read(A)).leaderRoleId).toBeNull();
  });

  it("answers whether a server and a feature are on, and sees a change at once", async () => {
    await add(A, 1);
    await add(A, 2, "FWA");
    expect(await setup.isTurnedOn(A)).toBe(false);
    expect(await setup.isFeatureOn(A, "reports")).toBe(false);
    await setup.turnOn(A);
    expect(await setup.isTurnedOn(A)).toBe(true);
    expect(await setup.isFeatureOn(A, "reports")).toBe(true);
    expect(await setup.isFeatureOn(A, "points", tag(1))).toBe(false);
    expect(await setup.isFeatureOn(A, "points", tag(2))).toBe(true);
    await setup.saveClanFeatures(A, tag(2), []);
    expect(await setup.isFeatureOn(A, "points", tag(2))).toBe(false);
    await setup.saveFeatures(A, []);
    expect(await setup.isFeatureOn(A, "reports")).toBe(false);
    expect(await setup.isTurnedOn(HOME)).toBe(true);
    expect(await setup.isFeatureOn(HOME, "reports")).toBe(true);
  });

  it("waitlists a public server over the shared limit, not the primary or a pilot server", async () => {
    await fill(PUBLIC_ACTIVE_CLAN_LIMIT - 1);
    await add(A, 1);
    await add(A, 2);
    await add(PILOT, 3);
    await add(PILOT, 4);
    expect(await setup.turnOn(A)).toBe("waitlisted");
    expect(await setup.turnOn(A)).toBe("waitlisted");
    expect((await setup.read(A)).status).toBe("waitlisted");
    expect(await setup.turnOn(PILOT)).toBe("on");
    expect(await collectionGuildIds()).toEqual([HOME, PILOT, FILLER]);
  });

  it("counts a clan shared by two public servers once", async () => {
    await fill(PUBLIC_ACTIVE_CLAN_LIMIT - 1);
    await add(A, 1);
    await add(B, 1);
    expect(await setup.turnOn(A)).toBe("on");
    expect(await setup.turnOn(B)).toBe("on");
  });

  it("holds the limit when servers turn on together", async () => {
    await fill(PUBLIC_ACTIVE_CLAN_LIMIT - 1);
    await Promise.all([add(A, 1), add(B, 2), add(C, 3)]);
    const results = await Promise.all([A, B, C].map((guildId) => setup.turnOn(guildId)));
    expect(results.filter((result) => result === "on")).toHaveLength(1);
    expect(results.filter((result) => result === "waitlisted")).toHaveLength(2);
  });

  it("refuses another clan in a turned-on public server at the limit, but not elsewhere", async () => {
    await add(A, 1);
    await setup.turnOn(A);
    await fill(PUBLIC_ACTIVE_CLAN_LIMIT - 2);
    const results = await Promise.all([add(A, 2), add(A, 3), add(A, 4)]);
    expect(results.filter((result) => result === "added")).toHaveLength(1);
    expect(results.filter((result) => result === "capacity_full")).toHaveLength(2);
    // A clan already collected for a public server adds no load.
    expect(await add(A, 1000)).toBe("added");
    expect(await add(B, 5)).toBe("added");
    await setup.turnOn(PILOT);
    expect(await add(PILOT, 6)).toBe("added");
  });

  it("does not count clans of servers that removed Dusk", async () => {
    await fill(PUBLIC_ACTIVE_CLAN_LIMIT);
    setJoinedGuildSource(() => [HOME, A]);
    await add(A, 1);
    expect(await setup.turnOn(A)).toBe("on");
  });

  it("moves a rejoined server to the waiting list only when its clans no longer fit", async () => {
    await add(A, 1);
    await setup.turnOn(A);
    await add(B, 2);
    await setup.turnOn(B);
    expect(await setup.recheckCapacity(A)).toBe("on");

    // While A was away its place was taken.
    await fill(PUBLIC_ACTIVE_CLAN_LIMIT - 1);
    expect(await setup.recheckCapacity(A)).toBe("waitlisted");
    expect((await setup.read(A)).status).toBe("waitlisted");
    expect((await collectionGuildIds())!.filter((id) => id !== FILLER)).toEqual([HOME, B]);
    expect(await setup.recheckCapacity(A)).toBe("waitlisted");

    // Only an already turned-on public server is rechecked.
    await add(C, 3);
    expect(await setup.recheckCapacity(C)).toBe("off");
    await add(PILOT, 4);
    await setup.turnOn(PILOT);
    expect(await setup.recheckCapacity(PILOT)).toBe("on");
    expect(await setup.recheckCapacity(HOME)).toBe("on");
  });

  it("keeps a clan's stored off choice while that feature is not offered", async () => {
    await add(A, 1, "FWA");
    await setup.saveClanFeatures(A, tag(1), ["reports", "raids"]);
    // CWL and points are switched off for the whole server, so they are not offered for the clan.
    await setup.saveClanFeatures(A, tag(1), ["reports"], ["reports", "raids"]);
    expect((await setup.read(A)).clans[0]!.features).toEqual(["reports"]);
    await setup.saveClanFeatures(A, tag(1), ["reports", "raids"], ["reports", "raids"]);
    expect((await setup.read(A)).clans[0]!.features).toEqual(["reports", "raids"]);
  });

  it("promotes waiting servers oldest first in the collector pass", async () => {
    await fill(PUBLIC_ACTIVE_CLAN_LIMIT);
    await Promise.all([add(A, 1), add(A, 2), add(B, 3), add(C, 4)]);
    expect(await setup.turnOn(A)).toBe("waitlisted");
    expect(await setup.turnOn(B)).toBe("waitlisted");
    const coc = { getCurrentWar: vi.fn(async () => null), getClan: vi.fn(async () => ({ memberList: [] })), getPlayerRaw: vi.fn() };
    const pass = () => collectGuildClanEvidence(coc as never, new Date("2026-12-23T00:00:00Z"));

    // Room for one clan: the oldest needs two, so the younger one does not jump ahead.
    await freeFiller(1);
    await pass();
    expect((await setup.read(A)).status).toBe("waitlisted");
    expect((await setup.read(B)).status).toBe("waitlisted");
    // A newcomer that would fit waits behind them.
    expect(await setup.turnOn(C)).toBe("waitlisted");

    await freeFiller(3);
    await pass();
    expect((await setup.read(A)).status).toBe("on");
    expect((await setup.read(B)).status).toBe("on");
    expect((await setup.read(C)).status).toBe("waitlisted");
    expect(coc.getCurrentWar).toHaveBeenCalledWith(tag(3));

    await freeFiller(4);
    await pass();
    expect((await setup.read(C)).status).toBe("on");
  });

  it("promotes nothing and collects nothing while the joined servers are unknown", async () => {
    await fill(PUBLIC_ACTIVE_CLAN_LIMIT);
    await add(A, 1);
    await setup.turnOn(A);
    await freeFiller(1);
    setJoinedGuildSource(() => null);
    expect(await setup.promoteWaitlisted()).toEqual([]);
    expect(await collectionGuildIds()).toBeNull();
    expect((await setup.read(A)).status).toBe("waitlisted");
  });
});
