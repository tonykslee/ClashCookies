import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const prismaMock = vi.hoisted(() => ({
  // Every server here has been turned on; turn-on itself is proven in guildSetup.postgres.test.ts.
  guildSetup: {
    findMany: vi.fn(async () =>
      ["100000000000000001", "200000000000000002", "300000000000000003"].map((guildId) => ({ guildId }))),
  },
  $executeRaw: vi.fn(),
  $transaction: vi.fn(async () => []),
  guildClan: { findMany: vi.fn() },
  raidTrackedClan: { findMany: vi.fn(async () => []) },
  guildClanMemberWeek: { findMany: vi.fn(async () => []), createMany: vi.fn() },
  blacklistClan: { findMany: vi.fn(async () => [] as Array<{ clanTag: string }>) },
  $queryRaw: vi.fn(async () => [] as Array<{ value: string }>),
}));
vi.mock("../src/prisma", () => ({ prisma: prismaMock }));

import { setJoinedGuildSource } from "../src/services/GuildCollectionAccess";
import { collectGuildClanEvidence } from "../src/services/GuildClanWarEvidenceService";
import { platformGuildAccess } from "../src/services/PlatformGuildAccess";
import { forgetBlacklistRead } from "../src/services/GuildClanHold";
import { usePlatformPolicy } from "../src/services/platformPolicy/activePolicy";
import { initialDocument, type PolicyDocument } from "../src/services/platformPolicy/policyDocument";
import { RaidFinalCaptureService } from "../src/services/RaidFinalCaptureService";
import { loadGuildRewards } from "../src/services/GuildWarRewardService";

const PRESENT = "100000000000000001";
const OTHER = "200000000000000002";
const GONE = "300000000000000003";
// Day 20 is outside the CWL window.
const NOW = new Date("2026-12-20T12:00:00Z");

const coc = () => ({
  getCurrentWar: vi.fn(async () => null),
  getClan: vi.fn(async () => ({ memberList: [] })),
});
const row = (guildId: string, clanTag: string, type = "COMPETITIVE") => ({ guildId, clanTag, type });
const listClans = (rows: ReturnType<typeof row>[]) =>
  prismaMock.guildClan.findMany.mockReset().mockImplementation(async (args?: { where?: { guildId?: { in: string[] } } }) =>
    rows.filter((item) => args?.where?.guildId?.in.includes(item.guildId) ?? true),
  );
const polledTags = (source: ReturnType<typeof coc>) => source.getClan.mock.calls.map((call: unknown[]) => call[0]);

beforeEach(() => {
  vi.restoreAllMocks();
  setJoinedGuildSource(() => [PRESENT, OTHER]);
});

describe("server clan collection follows server presence", () => {
  beforeEach(() => {
    listClans([row(PRESENT, "#SHARED"), row(GONE, "#SHARED"), row(GONE, "#GONE"), row(OTHER, "#OTHER", "CASUAL")]);
  });

  it("polls each clan of a present server once and nothing listed only by a departed server", async () => {
    const source = coc();
    expect(await collectGuildClanEvidence(source, NOW)).toMatchObject({ polled: 2, failed: 0 });
    expect(polledTags(source).sort()).toEqual(["#OTHER", "#SHARED"]);
  });

  it("does not read a war because a departed server listed the clan as competitive", async () => {
    listClans([row(PRESENT, "#A", "CASUAL"), row(GONE, "#A")]);
    const source = coc();
    await collectGuildClanEvidence(source, NOW);
    expect(source.getCurrentWar).not.toHaveBeenCalled();
    expect(polledTags(source)).toEqual(["#A"]);
  });

  it("stops for a server the platform denylist blocks", async () => {
    vi.spyOn(platformGuildAccess, "allows").mockImplementation((id) => id !== OTHER);
    const source = coc();
    await collectGuildClanEvidence(source, NOW);
    expect(polledTags(source)).toEqual(["#SHARED"]);
  });

  it("polls nothing while the joined servers are unknown, and resumes once they are known", async () => {
    const source = coc();
    setJoinedGuildSource(() => null);
    expect(await collectGuildClanEvidence(source, NOW)).toMatchObject({ polled: 0, failed: 0, skipped: "joined_servers_unknown" });
    expect(source.getClan).not.toHaveBeenCalled();

    setJoinedGuildSource(() => [GONE]);
    await collectGuildClanEvidence(source, NOW);
    expect(polledTags(source).sort()).toEqual(["#GONE", "#SHARED"]);
  });
});

describe("raid weekend capture follows server presence", () => {
  // The Monday after a raid weekend that closed at 07:00 UTC.
  const AFTER = Date.parse("2026-12-21T08:00:00Z");
  const settings = { get: vi.fn(async () => null), set: vi.fn(async () => undefined) };
  const env = { POLLING_MODE: "active", DEPLOY_ENV: "prod" } as NodeJS.ProcessEnv;
  const fetched = async () => {
    const getClanCapitalRaidSeasons = vi.fn(async (_tag: string, _limit: number) => []);
    await new RaidFinalCaptureService({ getClanCapitalRaidSeasons }, settings, env).runCycle(AFTER);
    return getClanCapitalRaidSeasons.mock.calls.map((call) => call[0]);
  };

  beforeEach(() => {
    listClans([row(PRESENT, "#2QG2C08UP"), row(GONE, "#2QG2C08UP"), row(GONE, "#2RVGJYLC0")]);
  });

  it("fetches a shared clan once and nothing listed only by a departed server", async () => {
    expect(await fetched()).toEqual(["2QG2C08UP"]);
  });

  it("fetches nothing while the joined servers are unknown", async () => {
    setJoinedGuildSource(() => null);
    expect(await fetched()).toEqual([]);
  });
});

describe("server reward payout follows server presence", () => {
  const load = (guildId: string) =>
    loadGuildRewards({ guildId, from: new Date("2026-12-01T00:00:00Z"), to: NOW, requireVerifiedAccounts: false });

  it.each([
    ["a departed server", () => [PRESENT]],
    ["unknown joined servers", () => null],
  ])("reads nothing and pays nothing for %s", async (_name, source) => {
    setJoinedGuildSource(source);
    prismaMock.guildClan.findMany.mockReset().mockResolvedValue([
      { clanTag: "#A", type: "COMPETITIVE", createdAt: new Date(0) },
    ]);
    expect(await load(GONE)).toEqual([]);
    expect(prismaMock.guildClan.findMany).not.toHaveBeenCalled();
  });
});

describe("held server clans", () => {
  const SHARED = "#2QG2C08UP";
  const ONLY = "#2RVGJYLC0";
  const save = (patch: Partial<PolicyDocument> = {}) =>
    usePlatformPolicy({
      current: () => ({ managed: true, version: 1, document: { ...initialDocument(), ...patch } }),
    } as never);
  const allow = (guildId: string, clanTag: string) => ({ [`${guildId}:${clanTag}`]: "allow" as const });
  const notedHeld = () => prismaMock.$executeRaw.mock.calls.map((call) => JSON.stringify(call)).join("");

  beforeEach(() => {
    prismaMock.$executeRaw.mockClear();
    prismaMock.$queryRaw.mockClear();
    prismaMock.blacklistClan.findMany.mockResolvedValue([{ clanTag: SHARED }, { clanTag: ONLY }]);
    forgetBlacklistRead();
    listClans([row(PRESENT, SHARED), row(OTHER, SHARED, "FWA"), row(OTHER, ONLY)]);
  });
  afterAll(() => usePlatformPolicy(null));

  it("collects every listed clan while no policy is saved", async () => {
    usePlatformPolicy(null);
    const source = coc();
    await collectGuildClanEvidence(source, NOW);
    expect(polledTags(source)).toEqual([SHARED, ONLY]);
    expect(prismaMock.blacklistClan.findMany).not.toHaveBeenCalled();
    // Noting holds reads the setting first.
    expect(prismaMock.$queryRaw).not.toHaveBeenCalled();
  });

  it("asks nothing about a clan held in every server that lists it, and notes when it was held", async () => {
    save();
    const source = coc();
    expect(await collectGuildClanEvidence(source, NOW)).toMatchObject({ polled: 0, failed: 0 });
    expect(source.getCurrentWar).not.toHaveBeenCalled();
    expect(source.getClan).not.toHaveBeenCalled();
    expect(notedHeld()).toContain(`${OTHER}:${ONLY}`);
  });

  it("keeps collecting for a server the owner allowed, but only what that server needs", async () => {
    // PRESENT lists SHARED as a war clan and is held; OTHER, allowed, lists it as a farm war clan.
    save({ clanDecisions: allow(OTHER, SHARED) });
    const source = coc();
    await collectGuildClanEvidence(source, NOW);
    expect(polledTags(source)).toEqual([SHARED]);
    expect(source.getCurrentWar).not.toHaveBeenCalled();
  });

  it("never holds a clan in the owner's own server", async () => {
    vi.stubEnv("GUILD_ID", PRESENT);
    save();
    const source = coc();
    await collectGuildClanEvidence(source, NOW);
    expect(polledTags(source)).toEqual([SHARED]);
    vi.unstubAllEnvs();
  });

  describe("raid weekend capture", () => {
    const AFTER = Date.parse("2026-12-21T08:00:00Z");
    const env = { POLLING_MODE: "active", DEPLOY_ENV: "prod" } as NodeJS.ProcessEnv;
    const capture = async (listedForRaids: string[] = []) => {
      prismaMock.raidTrackedClan.findMany.mockResolvedValue(
        listedForRaids.map((clanTag) => ({ clanTag, name: null, upgrades: null, joinType: null, createdAt: new Date(0) })) as never,
      );
      const getClanCapitalRaidSeasons = vi.fn(async (_tag: string, _limit: number) => []);
      const settings = { get: vi.fn(async () => null), set: vi.fn(async () => undefined) };
      await new RaidFinalCaptureService({ getClanCapitalRaidSeasons }, settings, env).runCycle(AFTER);
      return getClanCapitalRaidSeasons.mock.calls.map((call) => call[0]);
    };

    it("fetches nothing for a clan held wherever it is listed, registered or not", async () => {
      vi.stubEnv("GUILD_ID", GONE);
      vi.stubEnv("RAID_CLAN_GUILDS", `${ONLY.slice(1)}=${OTHER}`);
      save();
      expect(await capture([ONLY.slice(1)])).toEqual([]);
      save({ clanDecisions: allow(PRESENT, SHARED) });
      expect(await capture()).toEqual([SHARED.slice(1)]);
      vi.unstubAllEnvs();
    });
  });
});
