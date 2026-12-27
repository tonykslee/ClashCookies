import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const prismaMock = vi.hoisted(() => ({
  $transaction: vi.fn(),
  $executeRaw: vi.fn(),
  raidTrackedClan: {
    findMany: vi.fn(),
  },
  raidIntelDefenderProfile: {
    findMany: vi.fn(),
  },
  raidIntelDistrictLayoutMark: {
    findMany: vi.fn(),
  },
  raidDistrictHitHistory: {
    findMany: vi.fn(),
    upsert: vi.fn(),
    deleteMany: vi.fn(),
  },
  raidMemberWeekendRecord: {
    findMany: vi.fn(),
    upsert: vi.fn(),
  },
}));

const cocQueueMock = vi.hoisted(() => {
  const state = { active: false };
  const defaultImpl = async (_context: unknown, run: () => Promise<unknown>) => {
    state.active = true;
    try {
      return await run();
    } finally {
      state.active = false;
    }
  };
  return {
    state,
    defaultImpl,
    runWithCoCQueueContext: vi.fn(defaultImpl),
  };
});

vi.mock("../src/prisma", () => ({
  prisma: prismaMock,
}));

vi.mock("../src/services/CoCQueueContext", () => ({
  runWithCoCQueueContext: cocQueueMock.runWithCoCQueueContext,
}));

import {
  buildRaidIntelDescription,
  applyRaidIntelDefenderUpgrades,
  buildRaidDashboardOverviewDescription,
  buildRaidDashboardSelectChoices,
  buildRaidDashboardSingleClanDescription,
  loadRaidDashboardOverviewForSourceWithQueueContext,
  normalizeRaidClanJoinRequirements,
  loadRaidDashboardSeasonDetailWithQueueContext,
  loadRaidIntelSeasonDetailWithQueueContext,
  listRaidDashboardRows,
  listRaidDashboardRowsWithQueueContext,
  normalizeAttackSections,
  parseRaidSeasonTimeMs,
  RAID_DASHBOARD_HISTORY_LIMIT,
  resolveRaidDashboardOffensiveMedalsPerAttack,
  resolveRaidDashboardDefensiveMedals,
  selectLatestRaidDashboardSeason,
  selectRaidDashboardSeasonByStartTime,
} from "../src/services/RaidDashboardService";

describe("RaidDashboardService", () => {
  beforeEach(() => {
    vi.stubEnv("GUILD_ID", "guild-1");
    vi.clearAllMocks();
    prismaMock.$transaction.mockImplementation(async (work) => work(prismaMock));
    prismaMock.$executeRaw.mockResolvedValue(0);
    cocQueueMock.state.active = false;
    cocQueueMock.runWithCoCQueueContext.mockImplementation(cocQueueMock.defaultImpl);
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-08T12:00:00.000Z"));
    prismaMock.raidIntelDistrictLayoutMark.findMany.mockResolvedValue([]);
    prismaMock.raidIntelDefenderProfile.findMany.mockResolvedValue([]);
    prismaMock.raidDistrictHitHistory.upsert.mockResolvedValue({});
    prismaMock.raidMemberWeekendRecord.upsert.mockResolvedValue({});
    prismaMock.raidDistrictHitHistory.findMany.mockResolvedValue([]);
    prismaMock.raidDistrictHitHistory.deleteMany.mockResolvedValue({ count: 0 });
    prismaMock.raidMemberWeekendRecord.findMany.mockResolvedValue([]);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("loads live attacks for active raid seasons and renders the overview shell", async () => {
    prismaMock.raidTrackedClan.findMany.mockResolvedValueOnce([
      {
        clanTag: "2QG2C08UP",
        name: "Alpha Raid",
        upgrades: 2210,
        joinType: "open",
        createdAt: new Date("2026-05-01T00:00:00.000Z"),
        updatedAt: new Date("2026-05-08T11:00:00.000Z"),
      },
      {
        clanTag: "2RVGJYLC0",
        name: "Bravo Raid",
        upgrades: null,
        joinType: "closed",
        createdAt: new Date("2026-05-02T00:00:00.000Z"),
        updatedAt: new Date("2026-05-08T11:30:00.000Z"),
      },
      {
        clanTag: "2XYZ12345",
        name: "Charlie Raid",
        upgrades: 400,
        joinType: "open",
        createdAt: new Date("2026-05-03T00:00:00.000Z"),
        updatedAt: new Date("2026-05-08T11:45:00.000Z"),
      },
    ]);

    const cocService = {
      getClanCapitalRaidSeasons: vi.fn(async (tag: string) => {
        if (tag === "#2QG2C08UP") {
          return [
            {
              startTime: "2026-05-08T00:00:00.000Z",
              endTime: "2026-05-11T00:00:00.000Z",
              members: [{ attacks: 6 }, { attacks: 5 }],
              attackLog: [
                {
                  defender: { name: "Defender One", tag: "#2QG2C08UR" },
                  attackCount: 1,
                  districtCount: 2,
                  districtsDestroyed: 1,
                  districts: [
                    {
                      name: "Capital Hall",
                      districtHallLevel: 5,
                      attackCount: 3,
                      destructionPercent: 100,
                      stars: 3,
                    },
                    {
                      name: "Wizard Valley",
                      districtHallLevel: 4,
                      attackCount: 0,
                      destructionPercent: 0,
                      stars: 0,
                    },
                  ],
                },
              ],
              defenseLog: [
                {
                  attacker: { name: "Enemy Clan", tag: "#2QG2C08UR" },
                  districtCount: 2,
                  districtsDestroyed: 1,
                  districts: [
                    {
                      name: "Capital Hall",
                      districtHallLevel: 5,
                      destructionPercent: 100,
                      stars: 3,
                    },
                    {
                      name: "Barbarian Camp",
                      districtHallLevel: 4,
                      destructionPercent: 50,
                      stars: 1,
                    },
                  ],
                },
              ],
              raidsCompleted: null,
            },
          ];
        }
        if (tag === "#2RVGJYLC0") {
          return [
            {
              startTime: "2026-05-08T00:00:00.000Z",
              endTime: "2026-05-11T00:00:00.000Z",
              members: [{ attacks: 6 }, { attacks: 5 }],
              attackLog: [
                {
                  defender: { name: "Defender One", tag: "#2QG2C08UQ" },
                  districtCount: 2,
                  districtsDestroyed: 2,
                  districts: [
                    {
                      name: "Capital Hall",
                      districtHallLevel: 5,
                      attackCount: 3,
                      destructionPercent: 100,
                      stars: 3,
                    },
                    {
                      name: "Wizard Valley",
                      districtHallLevel: 4,
                      attackCount: 2,
                      destructionPercent: 100,
                      stars: 3,
                    },
                  ],
                },
              ],
              defenseLog: [
                {
                  attacker: { name: "Enemy Clan", tag: "#2QG2C08UR" },
                  districtCount: 2,
                  districtsDestroyed: 1,
                  districts: [
                    {
                      name: "Capital Hall",
                      districtHallLevel: 5,
                      destructionPercent: 100,
                      stars: 3,
                    },
                    {
                      name: "Barbarian Camp",
                      districtHallLevel: 4,
                      destructionPercent: 50,
                      stars: 1,
                    },
                  ],
                },
              ],
              raidsCompleted: null,
            },
          ];
        }
        return [];
      }),
      getClan: vi.fn(async (tag: string) => {
        expect(tag).toBe("#2QG2C08UR");
        return {
          type: "open",
          requiredTownhallLevel: 16,
          requiredBuilderBaseTrophies: 2600,
          requiredTrophies: 5000,
        };
      }),
    };

    const rows = await listRaidDashboardRows({ cocService: cocService as any });
    expect(cocService.getClanCapitalRaidSeasons).toHaveBeenCalledTimes(3);
    expect(rows).toHaveLength(3);
    expect(rows[0]?.clanTag).toBe("2QG2C08UP");
    expect(rows[0]?.hasOngoingRaid).toBe(true);
    expect(rows[0]?.attacksCompleted).toBe(11);
    expect(rows[0]?.attacksMax).toBe(12);
    expect(rows[0]?.raidsCompleted).toBe(0);
    expect(rows[1]?.clanTag).toBe("2RVGJYLC0");
    expect(rows[1]?.hasOngoingRaid).toBe(false);
    expect(rows[1]?.raidsCompleted).toBe(1);
    expect(rows[2]?.clanTag).toBe("2XYZ12345");
    expect(rows[2]?.hasOngoingRaid).toBe(false);
    expect(rows[2]?.raidsCompleted).toBeNull();

    const overview = buildRaidDashboardOverviewDescription(rows);
    expect(overview).toContain("## Raid Clans");
    expect(overview).toContain("\u2694\ufe0f [Alpha Raid]");
    expect(overview).toContain("\ud83c\udf04 [Bravo Raid]");
    expect(overview).toContain(`#2QG2C08UP`);
    expect(overview).not.toContain("\ud83d\udd13 [Alpha Raid]");
    const alphaIndex = overview.indexOf("\u2694\ufe0f [Alpha Raid]");
    const bravoIndex = overview.indexOf("\ud83c\udf04 [Bravo Raid]");
    expect(alphaIndex).toBeGreaterThanOrEqual(0);
    expect(bravoIndex).toBeGreaterThan(alphaIndex);
    const enemyLine = overview.split("\n").find((line) => line.includes("[Enemy Clan]"));
    expect(enemyLine).toBeDefined();
    expect(enemyLine?.startsWith("- \ud83d\udee1\ufe0f [Enemy Clan]")).toBe(true);
    expect(enemyLine).toContain(`#2QG2C08UR`);
    expect(enemyLine).toContain("\u2014 1 districts remaining");
    expect(enemyLine?.startsWith("  -")).toBe(false);
    expect(overview).not.toContain("  -");
    expect(overview).not.toContain("Attacks:");
    expect(overview).not.toContain("attacks used");
    expect(overview).not.toContain("Raids completed:");
    expect(overview).not.toContain("Updated:");
    expect(overview).not.toContain("Upgrades:");

    const single = buildRaidDashboardSingleClanDescription(rows[0]!);
    expect(single).toContain("## Raid Clan");
    expect(single).toContain("Join type: Open");
    expect(single).toContain("Upgrades: 2210");
    expect(single).toContain("Attacks: 11");
  });

  it("renders raid intel overview and drilldown summaries with defender upgrades and grouped abbreviations", async () => {
    prismaMock.raidTrackedClan.findMany.mockResolvedValueOnce([
      {
        clanTag: "2QG2C08UP",
        name: "Alpha Raid",
        upgrades: 2210,
        joinType: "open",
        createdAt: new Date("2026-05-01T00:00:00.000Z"),
        updatedAt: new Date("2026-05-08T11:00:00.000Z"),
      },
      {
        clanTag: "2QG2C08UQ",
        name: "Defender Raid",
        upgrades: 1444,
        joinType: "closed",
        createdAt: new Date("2026-05-02T00:00:00.000Z"),
        updatedAt: new Date("2026-05-08T11:30:00.000Z"),
      },
    ]);
    prismaMock.raidIntelDistrictLayoutMark.findMany.mockResolvedValueOnce([
      {
        id: 1,
        guildId: "guild-1",
        sourceClanTag: "2QG2C08UP",
        raidSeasonStartTime: new Date("2026-05-08T00:00:00.000Z"),
        defenderTag: "2QG2C08UQ",
        districtName: "Goblin Mines",
        districtHallLevel: 5,
        layoutGrade: "DEFAULT",
        markedByDiscordUserId: "user-1",
        createdAt: new Date("2026-05-08T01:00:00.000Z"),
        updatedAt: new Date("2026-05-08T01:00:00.000Z"),
      },
      {
        id: 2,
        guildId: "guild-1",
        sourceClanTag: "2QG2C08UP",
        raidSeasonStartTime: new Date("2026-05-08T00:00:00.000Z"),
        defenderTag: "2QG2C08UQ",
        districtName: "Skeleton Park",
        districtHallLevel: 4,
        layoutGrade: "DEFAULT",
        markedByDiscordUserId: "user-1",
        createdAt: new Date("2026-05-08T01:01:00.000Z"),
        updatedAt: new Date("2026-05-08T01:01:00.000Z"),
      },
      {
        id: 3,
        guildId: "guild-1",
        sourceClanTag: "2QG2C08UP",
        raidSeasonStartTime: new Date("2026-05-08T00:00:00.000Z"),
        defenderTag: "2QG2C08UQ",
        districtName: "Golem Quarry",
        districtHallLevel: 3,
        layoutGrade: "DEFAULT",
        markedByDiscordUserId: "user-1",
        createdAt: new Date("2026-05-08T01:02:00.000Z"),
        updatedAt: new Date("2026-05-08T01:02:00.000Z"),
      },
    ]);

    const cocService = {
      getClanCapitalRaidSeasons: vi.fn(async (tag: string) => {
        if (tag === "#2QG2C08UP") {
          return [
            {
              startTime: "2026-05-08T00:00:00.000Z",
              endTime: "2026-05-11T00:00:00.000Z",
              members: [{ attacks: 6 }, { attacks: 5 }],
              attackLog: [
                {
                  defender: { name: "Defender Clan", tag: "#2DEFEND1" },
                  districtCount: 2,
                  districtsDestroyed: 0,
                  districts: [
                    {
                      name: "Capital Hall",
                      districtHallLevel: 5,
                      attackCount: 3,
                      destructionPercent: 100,
                      stars: 3,
                    },
                  ],
                },
              ],
              defenseLog: [
                {
                  attacker: { name: "Defender Clan", tag: "#2DEFEND1" },
                  attackCount: 46,
                  districtCount: 7,
                  districtsDestroyed: 4,
                  districts: [
                    {
                      name: "Capital Hall",
                      districtHallLevel: 5,
                      attackCount: 46,
                      destructionPercent: 100,
                      stars: 3,
                    },
                  ],
                },
              ],
              raidsCompleted: null,
            },
          ];
        }
        return [];
      }),
      getClan: vi.fn(),
    };

    const rows = await listRaidDashboardRows({
      cocService: cocService as any,
      guildId: "guild-1",
    });

    const sourceRow = rows.find((row) => row.clanTag === "2QG2C08UP");
    expect(sourceRow?.defaultLayoutCount).toBe(3);
    expect(sourceRow?.raidIntelDefenderUpgrades).toBe(1444);

    const overview = buildRaidDashboardOverviewDescription(rows);
    expect(overview).toContain("## Raid Clans");
    expect(overview).toContain("- 🏘️ 1444 | defaults: 3 | GM, SP, GQ");
    expect(overview).not.toContain("- ⚔️ 🏘️ 1444 | defaults: 3 | GM, SP, GQ");

    const drilldown = buildRaidDashboardSingleClanDescription(sourceRow as any, {
      activeSeason: { state: "ongoing" },
      attackSections: [],
      defenseSections: [],
      raidsCompleted: 0,
    } as any);
    expect(drilldown).toContain("GM, SP, GQ");
    expect(drilldown.indexOf("GM, SP, GQ")).toBeLessThan(drilldown.indexOf("## Attacking"));
    expect(drilldown).toContain("Upgrades: 2210");
  });

  it("uses the defender profile owner for untracked raid intel upgrades in the overview", async () => {
    prismaMock.raidTrackedClan.findMany.mockResolvedValueOnce([
      {
        clanTag: "2QG2C08UP",
        name: "Alpha Raid",
        upgrades: 2210,
        joinType: "open",
        createdAt: new Date("2026-05-01T00:00:00.000Z"),
        updatedAt: new Date("2026-05-08T11:00:00.000Z"),
      },
    ]);
    prismaMock.raidIntelDistrictLayoutMark.findMany.mockResolvedValueOnce([
      {
        id: 1,
        guildId: "guild-1",
        sourceClanTag: "2QG2C08UP",
        raidSeasonStartTime: new Date("2026-05-08T00:00:00.000Z"),
        defenderTag: "2QG2C08UQ",
        districtName: "Goblin Mines",
        districtHallLevel: 5,
        layoutGrade: "DEFAULT",
        markedByDiscordUserId: "user-1",
        createdAt: new Date("2026-05-08T01:00:00.000Z"),
        updatedAt: new Date("2026-05-08T01:00:00.000Z"),
      },
    ]);
    prismaMock.raidIntelDefenderProfile.findMany.mockResolvedValueOnce([
      {
        defenderTag: "2QG2C08UQ",
        upgrades: 1444,
      },
    ]);

    const cocService = {
      getClanCapitalRaidSeasons: vi.fn(async (tag: string) => {
        if (tag === "#2QG2C08UP") {
          return [
            {
              startTime: "2026-05-08T00:00:00.000Z",
              endTime: "2026-05-11T00:00:00.000Z",
              members: [{ attacks: 6 }, { attacks: 5 }],
              attackLog: [
                {
                  defender: { name: "Defender Clan", tag: "#2DEFEND1" },
                  districtCount: 1,
                  districtsDestroyed: 1,
                  districts: [
                    {
                      name: "Capital Hall",
                      districtHallLevel: 5,
                      attackCount: 3,
                      destructionPercent: 100,
                      stars: 3,
                    },
                  ],
                },
              ],
              defenseLog: [
                {
                  attacker: { name: "Defender Clan", tag: "#2DEFEND1" },
                  attackCount: 46,
                  districtCount: 7,
                  districtsDestroyed: 4,
                  districts: [
                    {
                      name: "Capital Hall",
                      districtHallLevel: 5,
                      attackCount: 46,
                      destructionPercent: 100,
                      stars: 3,
                    },
                  ],
                },
              ],
              raidsCompleted: null,
            },
          ];
        }
        return [];
      }),
      getClan: vi.fn(),
    };

    const rows = await listRaidDashboardRows({
      cocService: cocService as any,
      guildId: "guild-1",
    });

    const sourceRow = rows.find((row) => row.clanTag === "2QG2C08UP");
    expect(sourceRow?.raidIntelDefenderUpgrades).toBe(1444);
  });

  it("resolves no-mark overview upgrades from one selected-weekend attack defender in one bulk lookup", async () => {
    prismaMock.raidTrackedClan.findMany.mockResolvedValueOnce([
      {
        clanTag: "2QG2C08UP",
        name: "Profile Source",
        upgrades: 2210,
        joinType: "open",
        createdAt: new Date("2026-05-01T00:00:00.000Z"),
        updatedAt: new Date("2026-05-08T11:00:00.000Z"),
      },
      {
        clanTag: "2RVGJYLC0",
        name: "Tracked Source",
        upgrades: 2220,
        joinType: "open",
        createdAt: new Date("2026-05-02T00:00:00.000Z"),
        updatedAt: new Date("2026-05-08T11:30:00.000Z"),
      },
      {
        clanTag: "2QG2C08UQ",
        name: "Tracked Defender",
        upgrades: 3331,
        joinType: "closed",
        createdAt: new Date("2026-05-03T00:00:00.000Z"),
        updatedAt: new Date("2026-05-08T11:45:00.000Z"),
      },
      {
        clanTag: "2XYZ12345",
        name: "Ambiguous Source",
        upgrades: 2230,
        joinType: "open",
        createdAt: new Date("2026-05-04T00:00:00.000Z"),
        updatedAt: new Date("2026-05-08T11:50:00.000Z"),
      },
      {
        clanTag: "2XYZ12346",
        name: "Missing Source",
        upgrades: 2240,
        joinType: "open",
        createdAt: new Date("2026-05-05T00:00:00.000Z"),
        updatedAt: new Date("2026-05-08T11:55:00.000Z"),
      },
    ]);
    prismaMock.raidIntelDefenderProfile.findMany.mockResolvedValueOnce([
      {
        defenderTag: "2QG2C08UR",
        upgrades: 2393,
      },
    ]);

    const buildSeason = (defenderTags: string[]) => ({
      startTime: "2026-05-08T00:00:00.000Z",
      endTime: "2026-05-11T00:00:00.000Z",
      state: "ongoing",
      members: [{ attacks: 1 }],
      attackLog: defenderTags.map((defenderTag) => ({
        defender: { name: `${defenderTag} Defender`, tag: `#${defenderTag}` },
        attackCount: 1,
        districts: [],
      })),
      defenseLog: [],
      raidsCompleted: null,
    });

    const buildMissingDefenderSeason = () => ({
      startTime: "2026-05-08T00:00:00.000Z",
      endTime: "2026-05-11T00:00:00.000Z",
      state: "ongoing",
      members: [{ attacks: 1 }],
      attackLog: [
        {
          defender: { name: "Missing Defender" },
          attackCount: 1,
          districts: [],
        },
      ],
      defenseLog: [],
      raidsCompleted: null,
    });

    const cocService = {
      getClanCapitalRaidSeasons: vi.fn(async (tag: string) => {
        if (tag === "#2QG2C08UP") return [buildSeason(["2QG2C08UR", "2QG2C08UR"])];
        if (tag === "#2RVGJYLC0") return [buildSeason(["2QG2C08UQ"])];
        if (tag === "#2XYZ12345") return [buildSeason(["2QG2C08UR", "2QG2C08UQ"])];
        if (tag === "#2XYZ12346") return [buildMissingDefenderSeason()];
        return [];
      }),
      getClan: vi.fn(),
    };

    const rows = await listRaidDashboardRows({
      cocService: cocService as any,
      guildId: "guild-1",
    });

    expect(prismaMock.raidIntelDefenderProfile.findMany).toHaveBeenCalledTimes(1);
    expect(prismaMock.raidIntelDefenderProfile.findMany).toHaveBeenCalledWith({
      where: {
        guildId: "guild-1",
        defenderTag: { in: ["2QG2C08UR", "2QG2C08UQ"] },
      },
      select: {
        defenderTag: true,
        upgrades: true,
      },
    });

    const profileSource = rows.find((row) => row.clanTag === "2QG2C08UP");
    const trackedSource = rows.find((row) => row.clanTag === "2RVGJYLC0");
    const ambiguousSource = rows.find((row) => row.clanTag === "2XYZ12345");
    const missingSource = rows.find((row) => row.clanTag === "2XYZ12346");
    expect(profileSource?.raidIntelDefenderUpgrades).toBe(2393);
    expect(trackedSource?.raidIntelDefenderUpgrades).toBe(3331);
    expect(ambiguousSource?.raidIntelDefenderUpgrades).toBeNull();
    expect(missingSource?.raidIntelDefenderUpgrades).toBeNull();

    const overview = buildRaidDashboardOverviewDescription(rows);
    expect(overview).toContain("- 🏘️ 2393 | defaults: 0 | —");
    expect(overview).toContain("- 🏘️ 3331 | defaults: 0 | —");
  });

  it("renders zero defaults in the overview intel line when only non-default marks exist", () => {
    const overview = buildRaidDashboardOverviewDescription([
      {
        clanTag: "2RVGJYLC0",
        clanName: "Bravo Raid",
        upgrades: null,
        joinType: "closed",
        createdAt: new Date("2026-05-02T00:00:00.000Z"),
        updatedAt: new Date("2026-05-08T11:30:00.000Z"),
        attacksCompleted: null,
        attacksMax: null,
        hasOngoingRaid: false,
        raidsCompleted: 0,
        defaultLayoutCount: 0,
        raidIntelDefenderUpgrades: 1444,
        intelGradeScore: 0,
        maxDefenseAttacksUsed: null,
        raidIntelMarks: [
          { districtName: "Dragon Cliffs", layoutGrade: "CUSTOM_EASY" },
          { districtName: "Balloon Lagoon", layoutGrade: "CUSTOM_MEDIUM" },
          { districtName: "Wizard Valley", layoutGrade: "CUSTOM_HARD" },
        ],
      } as any,
    ]);

    expect(overview).toContain("- 🏘️ 1444 | defaults: 0 | —");
    expect(overview).not.toContain("GM, SP, GQ");
  });

  it("renders the overview intel line with resolved upgrades when no layout marks exist", () => {
    const overview = buildRaidDashboardOverviewDescription([
      {
        clanTag: "2RVGJYLC0",
        clanName: "Bravo Raid",
        upgrades: null,
        joinType: "closed",
        createdAt: new Date("2026-05-02T00:00:00.000Z"),
        updatedAt: new Date("2026-05-08T11:30:00.000Z"),
        attacksCompleted: null,
        attacksMax: null,
        hasOngoingRaid: false,
        raidsCompleted: 0,
        defaultLayoutCount: null,
        raidIntelDefenderUpgrades: 1444,
        intelGradeScore: 0,
        maxDefenseAttacksUsed: null,
        raidIntelMarks: [],
      } as any,
    ]);

    expect(overview).toContain("- 🏘️ 1444 | defaults: 0 | —");
  });

  it("renders the overview intel fallback when upgrades and layout marks are unavailable", () => {
    const overview = buildRaidDashboardOverviewDescription([
      {
        clanTag: "2RVGJYLC0",
        clanName: "Bravo Raid",
        upgrades: null,
        joinType: "closed",
        createdAt: new Date("2026-05-02T00:00:00.000Z"),
        updatedAt: new Date("2026-05-08T11:30:00.000Z"),
        attacksCompleted: null,
        attacksMax: null,
        hasOngoingRaid: false,
        raidsCompleted: 0,
        defaultLayoutCount: null,
        raidIntelDefenderUpgrades: null,
        intelGradeScore: 0,
        maxDefenseAttacksUsed: null,
        raidIntelMarks: [],
      } as any,
    ]);

    expect(overview).toContain("- 🏘️ — | defaults: 0 | —");
  });

  it("keeps the completed-raid overview intel suppression with no layout marks", () => {
    const overview = buildRaidDashboardOverviewDescription([
      {
        clanTag: "2RVGJYLC0",
        clanName: "Bravo Raid",
        upgrades: null,
        joinType: "closed",
        createdAt: new Date("2026-05-02T00:00:00.000Z"),
        updatedAt: new Date("2026-05-08T11:30:00.000Z"),
        attacksCompleted: null,
        attacksMax: null,
        hasOngoingRaid: false,
        raidsCompleted: 1,
        defaultLayoutCount: null,
        raidIntelDefenderUpgrades: 1444,
        intelGradeScore: 0,
        maxDefenseAttacksUsed: null,
        raidIntelMarks: [],
      } as any,
    ]);

    expect(overview).not.toContain("- 🏘️");
  });

  it("omits the defense shield metric when the active season defense counts are unknown", () => {
    const overview = buildRaidDashboardOverviewDescription([
      {
        clanTag: "2XYZ12345",
        clanName: "Charlie Raid",
        upgrades: 400,
        joinType: "open",
        createdAt: new Date("2026-05-03T00:00:00.000Z"),
        updatedAt: new Date("2026-05-08T11:45:00.000Z"),
        attacksCompleted: null,
        attacksMax: null,
        hasOngoingRaid: false,
        raidsCompleted: null,
        maxDefenseAttacksUsed: null,
      } as any,
    ]);

    expect(overview).toContain("Charlie Raid");
    const titleLine = overview.split("\n").find((line) => line.includes("Charlie Raid"));
    expect(titleLine).toBeDefined();
    expect(titleLine).not.toContain("🛡️");
  });

  it("renders the defense shield metric in the overview title when a max defense count is known", () => {
    const overview = buildRaidDashboardOverviewDescription([
      {
        clanTag: "2QG2C08UP",
        clanName: "Alpha Raid",
        upgrades: 2210,
        joinType: "open",
        createdAt: new Date("2026-05-01T00:00:00.000Z"),
        updatedAt: new Date("2026-05-08T11:00:00.000Z"),
        attacksCompleted: 11,
        attacksMax: 12,
        hasOngoingRaid: true,
        raidsCompleted: 0,
        maxDefenseAttacksUsed: 46,
      } as any,
    ]);

    const titleLine = overview.split("\n").find((line) => line.includes("[Alpha Raid]"));
    expect(titleLine).toContain("🛡️46");
    expect(titleLine).toContain("`#2QG2C08UP`");
  });

  it("renders offensive overview metrics from the active raid attack log and hides intel after the first clear", async () => {
    prismaMock.raidTrackedClan.findMany.mockResolvedValueOnce([
      {
        clanTag: "2QG2C08UP",
        name: "Alpha Raid",
        upgrades: 2210,
        joinType: "open",
        createdAt: new Date("2026-05-01T00:00:00.000Z"),
        updatedAt: new Date("2026-05-08T11:00:00.000Z"),
      },
    ]);

    const activeSeason = {
      startTime: "2026-05-08T00:00:00.000Z",
      endTime: "2026-05-11T00:00:00.000Z",
      members: [{ attacks: 6 }, { attacks: 5 }],
      attackLog: [
        {
          defender: { name: "Open One", tag: "#OPEN1" },
          attackCount: 24,
          districtCount: 1,
          districtsDestroyed: 1,
          districts: [
            {
              name: "Capital Hall",
              districtHallLevel: 5,
              attackCount: 24,
              destructionPercent: 100,
              stars: 3,
            },
          ],
        },
        {
          defender: { name: "Open Two", tag: "#OPEN2" },
          attacksUsed: 25,
          districtCount: 1,
          districtsDestroyed: 1,
          districts: [
            {
              name: "Capital Hall",
              districtHallLevel: 5,
              attackCount: 25,
              destructionPercent: 100,
              stars: 3,
            },
          ],
        },
        {
          defender: { name: "Current Raid", tag: "#CURRENT" },
          attackCount: 42,
          districtCount: 9,
          districtsDestroyed: 7,
          districts: [
            {
              name: "Capital Hall",
              districtHallLevel: 5,
              attackCount: 3,
              destructionPercent: 100,
              stars: 3,
            },
            {
              name: "Wizard Valley",
              districtHallLevel: 4,
              attackCount: 3,
              destructionPercent: 100,
              stars: 3,
            },
            {
              name: "Balloon Lagoon",
              districtHallLevel: 5,
              attackCount: 3,
              destructionPercent: 100,
              stars: 3,
            },
            {
              name: "Barbarian Camp",
              districtHallLevel: 5,
              attackCount: 3,
              destructionPercent: 100,
              stars: 3,
            },
            {
              name: "Golem Quarry",
              districtHallLevel: 5,
              attackCount: 3,
              destructionPercent: 100,
              stars: 3,
            },
            {
              name: "Dragon Cliffs",
              districtHallLevel: 5,
              attackCount: 3,
              destructionPercent: 100,
              stars: 3,
            },
            {
              name: "Skeleton Park",
              districtHallLevel: 4,
              attackCount: 3,
              destructionPercent: 100,
              stars: 3,
            },
            {
              name: "Builders Workshop",
              districtHallLevel: 5,
              attackCount: 3,
              destructionPercent: 50,
              stars: 1,
            },
            {
              name: "Capital Peak",
              districtHallLevel: 10,
              attackCount: 3,
              destructionPercent: 0,
              stars: 0,
            },
          ],
        },
      ],
      defenseLog: [],
      raidsCompleted: null,
    };

    const cocService = {
      getClanCapitalRaidSeasons: vi.fn(async () => [activeSeason]),
      getClan: vi.fn(),
    };

    const rows = await listRaidDashboardRows({
      cocService: cocService as any,
      guildId: "guild-1",
    });

    expect(rows[0]?.offensiveDistrictsDestroyed).toBe(7);
    expect(rows[0]?.offensiveAverageAttacksPerCompletedRaid).toBe(24.5);
    expect(rows[0]?.raidsCompleted).toBe(2);

    const overview = buildRaidDashboardOverviewDescription(rows);
    expect(overview).toContain("- 🗡 11 🏠 7/9 📈 24.5 att/raid");
    expect(rows[0]?.raidMedalEstimate?.offensiveMedalsForSixAttacks).toBe(2772);
    expect(overview).toContain("- 🏅 Est. Offense ~1620 | Defense —");
    expect(overview).not.toContain("Total ~");
  });

  it("renders the offensive overview line when intel is hidden after the first completed raid", () => {
    const overview = buildRaidDashboardOverviewDescription([
      {
        clanTag: "2RVGJYLC0",
        clanName: "Bravo Raid",
        upgrades: null,
        joinType: "closed",
        createdAt: new Date("2026-05-02T00:00:00.000Z"),
        updatedAt: new Date("2026-05-08T11:30:00.000Z"),
        attacksCompleted: 89,
        attacksMax: null,
        hasOngoingRaid: false,
        raidsCompleted: 1,
        defaultLayoutCount: 0,
        intelGradeScore: 0,
        maxDefenseAttacksUsed: null,
        offensiveDistrictsDestroyed: 3,
        offensiveAverageAttacksPerCompletedRaid: 24.5,
        raidIntelMarks: [
          { districtName: "Dragon Cliffs", layoutGrade: "CUSTOM_EASY" },
          { districtName: "Balloon Lagoon", layoutGrade: "CUSTOM_MEDIUM" },
          { districtName: "Wizard Valley", layoutGrade: "CUSTOM_HARD" },
        ],
      } as any,
    ]);

    expect(overview).toContain("- 🗡 89 🏠 3/9 📈 24.5 att/raid");
    expect(overview).not.toContain("GM, SP, GQ");
  });

  it("hides the offensive overview line before any attacks have started", () => {
    const overview = buildRaidDashboardOverviewDescription([
      {
        clanTag: "2RVGJYLC0",
        clanName: "Bravo Raid",
        upgrades: null,
        joinType: "closed",
        createdAt: new Date("2026-05-02T00:00:00.000Z"),
        updatedAt: new Date("2026-05-08T11:30:00.000Z"),
        attacksCompleted: 0,
        attacksMax: null,
        hasOngoingRaid: false,
        raidsCompleted: 1,
        defaultLayoutCount: 0,
        intelGradeScore: 0,
        maxDefenseAttacksUsed: null,
        offensiveDistrictsDestroyed: null,
        offensiveAverageAttacksPerCompletedRaid: null,
      } as any,
    ]);

    expect(overview).not.toContain("🗡");
    expect(overview).not.toContain("🏠");
    expect(overview).not.toContain("📈");
    expect(overview).not.toContain("att/raid");
  });

  it("hides the medal estimate when only defensive medals are known", () => {
    const overview = buildRaidDashboardOverviewDescription([
      {
        clanTag: "2RVGJYLC0",
        clanName: "Bravo Raid",
        upgrades: null,
        joinType: "closed",
        createdAt: new Date("2026-05-02T00:00:00.000Z"),
        updatedAt: new Date("2026-05-08T11:30:00.000Z"),
        attacksCompleted: 0,
        attacksMax: null,
        hasOngoingRaid: false,
        raidsCompleted: 1,
        defaultLayoutCount: 0,
        intelGradeScore: 0,
        maxDefenseAttacksUsed: null,
        offensiveDistrictsDestroyed: null,
        offensiveAverageAttacksPerCompletedRaid: null,
        raidMedalEstimate: {
          offensiveBaseValue: 0,
          offensiveMedalsPerAttack: null,
          offensiveMedalsForSixAttacks: null,
          defensiveMedals: 120,
          totalEstimatedMedals: null,
          confidence: "insufficient_offense",
          sourceNotes: [],
        },
      } as any,
    ]);

    expect(overview).not.toContain("🏅");
    expect(overview).not.toContain("Defense 120");
  });

  it("still renders offense progress once attacks have started even with partial metrics", () => {
    const overview = buildRaidDashboardOverviewDescription([
      {
        clanTag: "2QG2C08UP",
        clanName: "Alpha Raid",
        upgrades: 2210,
        joinType: "open",
        createdAt: new Date("2026-05-01T00:00:00.000Z"),
        updatedAt: new Date("2026-05-08T11:00:00.000Z"),
        attacksCompleted: 1,
        attacksMax: 12,
        hasOngoingRaid: true,
        raidsCompleted: 0,
        defaultLayoutCount: 0,
        intelGradeScore: 0,
        maxDefenseAttacksUsed: null,
        offensiveDistrictsDestroyed: null,
        offensiveAverageAttacksPerCompletedRaid: null,
      } as any,
    ]);

    expect(overview).toContain("1");
    expect(overview).toContain("—/9");
    expect(overview).toContain("— att/raid");
  });

  it("renders raid medal total only when defensive medals are known", () => {
    const overview = buildRaidDashboardOverviewDescription([
      {
        clanTag: "2QG2C08UP",
        clanName: "Alpha Raid",
        upgrades: 2210,
        joinType: "open",
        createdAt: new Date("2026-05-01T00:00:00.000Z"),
        updatedAt: new Date("2026-05-08T11:00:00.000Z"),
        attacksCompleted: 6,
        attacksMax: 12,
        hasOngoingRaid: true,
        raidsCompleted: 0,
        defaultLayoutCount: 0,
        intelGradeScore: 0,
        maxDefenseAttacksUsed: null,
        offensiveDistrictsDestroyed: 1,
        offensiveAverageAttacksPerCompletedRaid: null,
        raidMedalEstimate: {
          offensiveBaseValue: 1450,
          offensiveMedalsPerAttack: 242,
          offensiveMedalsForSixAttacks: 1452,
          defensiveMedals: 120,
          totalEstimatedMedals: 1572,
          confidence: "complete",
          sourceNotes: [],
        },
      } as any,
    ]);

    expect(overview).toContain("Est. Offense ~1452 | Defense 120 | Total ~1572");
  });

  it("preserves the offense, defense, and total medal display caps", () => {
    const row = {
      clanTag: "2QG2C08UP",
      clanName: "Alpha Raid",
      attacksCompleted: 6,
      offensiveDistrictsDestroyed: 1,
      raidMedalEstimate: {
        offensiveMedalsForSixAttacks: 8700,
        defensiveMedals: 999,
      },
    };

    const overview = buildRaidDashboardOverviewDescription([row] as any);
    const drilldown = buildRaidDashboardSingleClanDescription(row as any);

    expect(overview).toContain("Est. Offense ~1620 | Defense 350 | Total ~1970");
    expect(drilldown).toContain("Estimated medals: Offense 1620 | Defense 350 | Total 1970");
  });

  it("uses defensiveReward from the active raid season for defensive medal estimates", async () => {
    prismaMock.raidTrackedClan.findMany.mockResolvedValueOnce([
      {
        clanTag: "2QG2C08UP",
        name: "Alpha Raid",
        upgrades: 2210,
        joinType: "open",
        createdAt: new Date("2026-05-01T00:00:00.000Z"),
        updatedAt: new Date("2026-05-08T11:00:00.000Z"),
      },
    ]);

    const activeSeason = {
      startTime: "2026-05-08T00:00:00.000Z",
      endTime: "2026-05-11T00:00:00.000Z",
      members: [{ attacks: 6 }],
      attackLog: [
        {
          defender: { name: "Current Raid", tag: "#CURRENT" },
          attackCount: 6,
          districtCount: 9,
          districtsDestroyed: 1,
          districts: [
            {
              name: "Capital Peak",
              districtHallLevel: 10,
              attackCount: 6,
              destructionPercent: 100,
              stars: 3,
            },
          ],
        },
      ],
      defenseLog: [],
      offensiveReward: 0,
      defensiveReward: 123,
    };

    const cocService = {
      getClanCapitalRaidSeasons: vi.fn(async () => [activeSeason]),
      getClan: vi.fn(),
    };

    const rows = await listRaidDashboardRows({
      cocService: cocService as any,
      guildId: "guild-1",
    });
    const overview = buildRaidDashboardOverviewDescription(rows);

    expect(rows[0]?.raidMedalEstimate?.defensiveMedals).toBe(123);
    expect(rows[0]?.raidMedalEstimate?.offensiveMedalsForSixAttacks).toBe(1452);
    expect(overview).toContain("Est. Offense ~1452 | Defense 123 | Total ~1575");
  });

  it("uses finalized offensiveReward as a per-attack rate and projects six attacks", async () => {
    prismaMock.raidTrackedClan.findMany.mockResolvedValueOnce([
      {
        clanTag: "2QG2C08UP",
        name: "Alpha Raid",
        upgrades: 2210,
        joinType: "open",
        createdAt: new Date("2026-05-01T00:00:00.000Z"),
        updatedAt: new Date("2026-05-08T11:00:00.000Z"),
      },
    ]);

    const finalizedSeason = {
      state: "ended",
      startTime: "2026-05-08T00:00:00.000Z",
      endTime: "2026-05-11T00:00:00.000Z",
      members: [{ attacks: 6 }],
      attackLog: [
        {
          attackCount: 6,
          districts: [
            {
              name: "Capital Peak",
              districtHallLevel: 10,
              attackCount: 6,
              destructionPercent: 0,
              stars: 0,
            },
          ],
        },
      ],
      defenseLog: [],
      offensiveReward: 269,
      defensiveReward: 340,
    };
    const cocService = {
      getClanCapitalRaidSeasons: vi.fn(async () => [finalizedSeason]),
      getClan: vi.fn(),
    };

    const rows = await listRaidDashboardRows({
      cocService: cocService as any,
      guildId: "guild-1",
    });
    const overview = buildRaidDashboardOverviewDescription(rows);
    const drilldown = buildRaidDashboardSingleClanDescription(rows[0]!);

    expect(rows[0]?.raidMedalEstimate?.offensiveMedalsPerAttack).toBe(269);
    expect(rows[0]?.raidMedalEstimate?.offensiveMedalsForSixAttacks).toBe(1614);
    expect(rows[0]?.raidMedalEstimate?.defensiveMedals).toBe(340);
    expect(rows[0]?.raidMedalEstimate?.totalEstimatedMedals).toBe(1954);
    expect(rows[0]?.raidMedalEstimate?.source).toBe("finalized");
    expect(overview).toContain("- 🏅 Offense 1614 | Defense 340 | Total 1954");
    expect(drilldown).toContain("Medals: Offense 1614 | Defense 340 | Total 1954");
    expect(drilldown).not.toMatch(/raw|capped|→|~/);
  });

  it("converts finalized per-attack rewards to six attacks, matching and capping the active estimate", async () => {
    const trackedClan = {
      clanTag: "SYNTHETIC-CLAN",
      name: "Synthetic Raid",
      upgrades: null,
      joinType: "open",
      createdAt: new Date("2026-05-01T00:00:00.000Z"),
      updatedAt: new Date("2026-05-08T11:00:00.000Z"),
    };
    const raidLog = [
      {
        attackCount: 2,
        districtCount: 9,
        districtsDestroyed: 1,
        districts: [
          {
            name: "Synthetic District",
            districtHallLevel: 4,
            attackCount: 2,
            destructionPercent: 100,
            stars: 3,
          },
        ],
      },
    ];
    const activeSeason = {
      state: "ongoing",
      startTime: "2026-05-08T00:00:00.000Z",
      endTime: "2026-05-11T00:00:00.000Z",
      members: [{ attacks: 2 }],
      attackLog: raidLog,
      defenseLog: [],
      defensiveReward: 73,
    };
    const finalizedSeason = {
      ...activeSeason,
      state: "ended",
      offensiveReward: 203,
    };
    const cocService = {
      getClanCapitalRaidSeasons: vi.fn(async () => [activeSeason]),
      getClan: vi.fn(),
    };

    prismaMock.raidTrackedClan.findMany.mockResolvedValueOnce([trackedClan]);
    const activeRows = await listRaidDashboardRows({ cocService: cocService as any, guildId: "guild-1" });
    cocService.getClanCapitalRaidSeasons.mockResolvedValueOnce([finalizedSeason]);
    prismaMock.raidTrackedClan.findMany.mockResolvedValueOnce([trackedClan]);
    const finalizedRows = await listRaidDashboardRows({ cocService: cocService as any, guildId: "guild-1" });

    expect(activeRows[0]?.raidMedalEstimate?.offensiveMedalsPerAttack).toBe(203);
    expect(activeRows[0]?.raidMedalEstimate?.offensiveMedalsForSixAttacks).toBe(1218);
    expect(finalizedRows[0]?.raidMedalEstimate?.offensiveMedalsPerAttack).toBe(203);
    expect(finalizedRows[0]?.raidMedalEstimate?.offensiveMedalsForSixAttacks).toBe(1218);
    expect(finalizedRows[0]?.raidMedalEstimate?.defensiveMedals).toBe(73);
    expect(buildRaidDashboardOverviewDescription(finalizedRows)).toContain(
      "Offense 1218 | Defense 73 | Total 1291",
    );
    expect(buildRaidDashboardSingleClanDescription(finalizedRows[0]!)).toContain(
      "Medals: Offense 1218 | Defense 73 | Total 1291",
    );
    cocService.getClanCapitalRaidSeasons.mockResolvedValueOnce([
      { ...finalizedSeason, offensiveReward: 271 },
    ]);
    prismaMock.raidTrackedClan.findMany.mockResolvedValueOnce([trackedClan]);
    const cappedRows = await listRaidDashboardRows({ cocService: cocService as any, guildId: "guild-1" });
    expect(cappedRows[0]?.raidMedalEstimate?.offensiveMedalsPerAttack).toBe(270);
    expect(cappedRows[0]?.raidMedalEstimate?.offensiveMedalsForSixAttacks).toBe(1620);
    cocService.getClanCapitalRaidSeasons.mockResolvedValueOnce([
      { ...finalizedSeason, offensiveReward: 0 },
    ]);
    prismaMock.raidTrackedClan.findMany.mockResolvedValueOnce([trackedClan]);
    const zeroRows = await listRaidDashboardRows({ cocService: cocService as any, guildId: "guild-1" });
    expect(zeroRows[0]?.raidMedalEstimate?.offensiveMedalsPerAttack).toBe(0);
    expect(zeroRows[0]?.raidMedalEstimate?.offensiveMedalsForSixAttacks).toBe(0);
    expect(buildRaidDashboardOverviewDescription(zeroRows)).toContain(
      "Offense 0 | Defense 73 | Total 73",
    );
    cocService.getClanCapitalRaidSeasons.mockResolvedValueOnce([
      {
        ...finalizedSeason,
        offensiveReward: undefined,
        attackLog: [
          {
            attackCount: 2,
            districtCount: 9,
            districtsDestroyed: 1,
            districts: [{ name: "Synthetic District", destructionPercent: 100, stars: 3 }],
          },
        ],
      },
    ]);
    prismaMock.raidTrackedClan.findMany.mockResolvedValueOnce([trackedClan]);
    const partialRows = await listRaidDashboardRows({ cocService: cocService as any, guildId: "guild-1" });
    expect(partialRows[0]?.raidMedalEstimate).toMatchObject({
      offensiveMedalsForSixAttacks: null,
      defensiveMedals: 73,
      confidence: "insufficient_evidence",
    });
    expect(buildRaidDashboardOverviewDescription(partialRows)).toContain(
      "Est. Offense — (district data unavailable) | Defense 73",
    );
    cocService.getClanCapitalRaidSeasons.mockResolvedValueOnce([
      {
        ...finalizedSeason,
        members: [{ attacks: 0 }],
        attackLog: [],
        offensiveReward: 203,
      },
    ]);
    prismaMock.raidTrackedClan.findMany.mockResolvedValueOnce([trackedClan]);
    const noAttackRows = await listRaidDashboardRows({ cocService: cocService as any, guildId: "guild-1" });
    expect(noAttackRows[0]?.attacksCompleted).toBe(0);
    expect(noAttackRows[0]?.raidMedalEstimate).toBeNull();
  });

  it.each([
    ["missing district rows", { attackCount: 2 }],
    ["destroyed district without a hall level", {
      districtCount: 9,
      districtsDestroyed: 1,
      districts: [{ name: "Capital Peak", destructionPercent: 100, stars: 3 }],
    }],
    ["destroyed district at an unsupported hall level", {
      districtCount: 9,
      districtsDestroyed: 1,
      districts: [{
        name: "Capital Peak",
        districtHallLevel: 99,
        destructionPercent: 100,
        stars: 3,
      }],
    }],
    ["two destroyed districts with supported hall evidence for only one", {
      attackCount: 2,
      districtCount: 2,
      districtsDestroyed: 2,
      districts: [
        { name: "Barbarian Camp", districtHallLevel: 4, destructionPercent: 100, stars: 3 },
        { name: "Wizard Valley", destructionPercent: 100, stars: 3 },
      ],
    }],
    ["sparse destroyed-district details", {
      attackCount: 2,
      districtCount: 9,
      districtsDestroyed: 2,
      districts: [
        { name: "Barbarian Camp", districtHallLevel: 4, destructionPercent: 100, stars: 3 },
      ],
    }],
    ["nonzero progress without a completed district", {
      districtCount: 9,
      districtsDestroyed: 0,
      districts: [{ name: "Capital Peak", districtHallLevel: 10, destructionPercent: 25, stars: 1 }],
    }],
  ])("shows unavailable offense for %s instead of a false zero", async (_label, attackEntry) => {
    prismaMock.raidTrackedClan.findMany.mockResolvedValueOnce([
      {
        clanTag: "2QG2C08UP",
        name: "Alpha Raid",
        upgrades: 2210,
        joinType: "open",
        createdAt: new Date("2026-05-01T00:00:00.000Z"),
        updatedAt: new Date("2026-05-08T11:00:00.000Z"),
      },
    ]);

    const cocService = {
      getClanCapitalRaidSeasons: vi.fn(async () => [{
        startTime: "2026-05-08T00:00:00.000Z",
        endTime: "2026-05-11T00:00:00.000Z",
        members: [{ attacks: 2 }],
        attackLog: [attackEntry],
        defenseLog: [],
        defensiveReward: 45,
      }]),
      getClan: vi.fn(),
    };

    const rows = await listRaidDashboardRows({ cocService: cocService as any, guildId: "guild-1" });
    const overview = buildRaidDashboardOverviewDescription(rows);

    expect(rows[0]?.attacksCompleted).toBe(2);
    expect(rows[0]?.raidMedalEstimate).toMatchObject({
      offensiveMedalsForSixAttacks: null,
      defensiveMedals: 45,
      confidence: "insufficient_evidence",
    });
    expect(overview).toContain("Est. Offense — (district data unavailable) | Defense 45");
    expect(overview).not.toContain("Est. Offense ~0");
  });

  it("estimates completed destruction while the current opponent remains at zero", async () => {
    prismaMock.raidTrackedClan.findMany.mockResolvedValueOnce([
      {
        clanTag: "2QG2C08UP",
        name: "Synthetic Raid",
        upgrades: 2210,
        joinType: "open",
        createdAt: new Date("2026-05-01T00:00:00.000Z"),
        updatedAt: new Date("2026-05-08T11:00:00.000Z"),
      },
    ]);
    const cocService = {
      getClanCapitalRaidSeasons: vi.fn(async () => [{
        startTime: "2026-05-08T00:00:00.000Z",
        endTime: "2026-05-11T00:00:00.000Z",
        state: "ongoing",
        members: Array.from({ length: 4 }, () => ({ attacks: 5 })),
        attackLog: [
          {
            defender: { name: "Synthetic Completed Opponent", tag: "2SYNTHETIC2" },
            attackCount: 18,
            districtCount: 9,
            districtsDestroyed: 9,
            districts: Array.from({ length: 9 }, (_, index) => ({
              id: index + 1,
              name: `Synthetic District ${index + 1}`,
              districtHallLevel: 4,
              attackCount: 2,
              destructionPercentage: 100,
              stars: 0,
            })),
          },
          {
            defender: { name: "Synthetic Current Opponent", tag: "2SYNTHETIC3" },
            attackCount: 2,
            districtCount: 9,
            districtsDestroyed: 0,
            districts: Array.from({ length: 9 }, (_, index) => ({
              id: index + 1,
              name: `Synthetic Current District ${index + 1}`,
              districtHallLevel: 4,
              attackCount: 0,
              destructionPercentage: 0,
              stars: 0,
            })),
          },
        ],
        defenseLog: [],
        defensiveReward: 324,
      }]),
      getClan: vi.fn(),
    };

    const rows = await listRaidDashboardRows({ cocService: cocService as any, guildId: "guild-1" });
    const overview = buildRaidDashboardOverviewDescription(rows);
    const drilldown = buildRaidDashboardSingleClanDescription(rows[0]!);

    expect(rows[0]?.offensiveDistrictsDestroyed).toBe(0);
    expect(rows[0]?.raidMedalEstimate).toMatchObject({
      offensiveBaseValue: 3645,
      offensiveMedalsPerAttack: 183,
      offensiveMedalsForSixAttacks: 1098,
      defensiveMedals: 324,
      confidence: "complete",
    });
    expect(overview).toContain("Est. Offense ~1098 | Defense 324 | Total ~1422");
    expect(drilldown).toContain("Estimated medals: Offense 1098 | Defense 324 | Total 1422");
  });

  it("renders offense unavailable when members report more attacks than the zero-destruction log covers", async () => {
    prismaMock.raidTrackedClan.findMany.mockResolvedValueOnce([
      {
        clanTag: "2QG2C08UP",
        name: "Alpha Raid",
        upgrades: 2210,
        joinType: "open",
        createdAt: new Date("2026-05-01T00:00:00.000Z"),
        updatedAt: new Date("2026-05-08T11:00:00.000Z"),
      },
    ]);
    const cocService = {
      getClanCapitalRaidSeasons: vi.fn(async () => [{
        startTime: "2026-05-08T00:00:00.000Z",
        endTime: "2026-05-11T00:00:00.000Z",
        members: [{ attacks: 4 }],
        attackLog: [{ attackCount: 2, districtCount: 9, districtsDestroyed: 0 }],
        defenseLog: [],
        defensiveReward: 45,
      }]),
      getClan: vi.fn(),
    };

    const rows = await listRaidDashboardRows({ cocService: cocService as any, guildId: "guild-1" });
    const overview = buildRaidDashboardOverviewDescription(rows);

    expect(rows[0]?.attacksCompleted).toBe(4);
    expect(rows[0]?.raidMedalEstimate).toMatchObject({
      offensiveMedalsForSixAttacks: null,
      defensiveMedals: 45,
      confidence: "insufficient_evidence",
    });
    expect(overview).toContain("Est. Offense — (district data unavailable) | Defense 45");
    expect(overview).not.toContain("Est. Offense ~0");
  });

  it("does not infer zero from one opponent's explicit zero when another attacked opponent lacks district evidence", async () => {
    prismaMock.raidTrackedClan.findMany.mockResolvedValueOnce([
      {
        clanTag: "2QG2C08UP",
        name: "Alpha Raid",
        upgrades: 2210,
        joinType: "open",
        createdAt: new Date("2026-05-01T00:00:00.000Z"),
        updatedAt: new Date("2026-05-08T11:00:00.000Z"),
      },
    ]);
    const cocService = {
      getClanCapitalRaidSeasons: vi.fn(async () => [{
        startTime: "2026-05-08T00:00:00.000Z",
        endTime: "2026-05-11T00:00:00.000Z",
        members: [{ attacks: 4 }],
        attackLog: [
          { attackCount: 2, districtCount: 9, districtsDestroyed: 0 },
          { defender: { name: "Opponent Two", tag: "2OPPONENT2" }, attackCount: 2 },
        ],
        defenseLog: [],
        defensiveReward: 45,
      }]),
      getClan: vi.fn(),
    };

    const rows = await listRaidDashboardRows({ cocService: cocService as any, guildId: "guild-1" });
    const overview = buildRaidDashboardOverviewDescription(rows);

    expect(rows[0]?.raidMedalEstimate).toMatchObject({
      offensiveMedalsForSixAttacks: null,
      defensiveMedals: 45,
      confidence: "insufficient_evidence",
    });
    expect(overview).toContain("Est. Offense — (district data unavailable) | Defense 45");
    expect(overview).not.toContain("Est. Offense ~0");
  });

  it("keeps a confirmed zero estimate when attack data explicitly reports no destroyed districts", async () => {
    prismaMock.raidTrackedClan.findMany.mockResolvedValueOnce([
      {
        clanTag: "2QG2C08UP",
        name: "Alpha Raid",
        upgrades: 2210,
        joinType: "open",
        createdAt: new Date("2026-05-01T00:00:00.000Z"),
        updatedAt: new Date("2026-05-08T11:00:00.000Z"),
      },
    ]);
    const cocService = {
      getClanCapitalRaidSeasons: vi.fn(async () => [{
        startTime: "2026-05-08T00:00:00.000Z",
        endTime: "2026-05-11T00:00:00.000Z",
        members: [{ attacks: 2 }],
        attackLog: [{ attackCount: 2, districtCount: 9, districtsDestroyed: 0 }],
        defenseLog: [],
      }]),
      getClan: vi.fn(),
    };

    const rows = await listRaidDashboardRows({ cocService: cocService as any, guildId: "guild-1" });
    const overview = buildRaidDashboardOverviewDescription(rows);

    expect(rows[0]?.raidMedalEstimate).toMatchObject({
      offensiveMedalsForSixAttacks: 0,
      confidence: "partial",
    });
    expect(overview).toContain("Est. Offense ~0");
  });

  it("falls back to attack-log attacks when member totals are missing", async () => {
    prismaMock.raidTrackedClan.findMany.mockResolvedValueOnce([
      {
        clanTag: "2QG2C08UP",
        name: "Alpha Raid",
        upgrades: 2210,
        joinType: "open",
        createdAt: new Date("2026-05-01T00:00:00.000Z"),
        updatedAt: new Date("2026-05-08T11:00:00.000Z"),
      },
    ]);

    const activeSeason = {
      state: "ongoing",
      startTime: "2026-05-08T00:00:00.000Z",
      endTime: "2026-05-11T00:00:00.000Z",
      members: [],
      attackLog: [
        {
          attackCount: 6,
          districtCount: 9,
          districtsDestroyed: 1,
          districts: [
            {
              name: "Capital Peak",
              districtHallLevel: 10,
              attackCount: 6,
              destructionPercent: 100,
              stars: 3,
            },
          ],
        },
      ],
      defenseLog: [],
    };
    const cocService = {
      getClanCapitalRaidSeasons: vi.fn(async () => [activeSeason]),
      getClan: vi.fn(),
    };

    const rows = await listRaidDashboardRows({
      cocService: cocService as any,
      guildId: "guild-1",
    });
    const overview = buildRaidDashboardOverviewDescription(rows);
    const drilldown = buildRaidDashboardSingleClanDescription(rows[0]!);

    expect(rows[0]?.attacksCompleted).toBe(6);
    expect(rows[0]?.raidMedalEstimate?.offensiveMedalsForSixAttacks).toBe(1452);
    expect(overview).toContain("Est. Offense ~1452");
    expect(drilldown).toContain("Estimated medals: Offense 1452");
  });

  it("uses attack-log attacks when members explicitly report zero attacks", async () => {
    prismaMock.raidTrackedClan.findMany.mockResolvedValueOnce([
      {
        clanTag: "2QG2C08UP",
        name: "Alpha Raid",
        upgrades: 2210,
        joinType: "open",
        createdAt: new Date("2026-05-01T00:00:00.000Z"),
        updatedAt: new Date("2026-05-08T11:00:00.000Z"),
      },
    ]);

    const activeSeason = {
      state: "ongoing",
      startTime: "2026-05-08T00:00:00.000Z",
      endTime: "2026-05-11T00:00:00.000Z",
      members: [{ attacks: 0 }],
      attackLog: [
        {
          districts: [
            {
              name: "Capital Peak",
              districtHallLevel: 10,
              attackCount: 6,
              destructionPercent: 100,
              stars: 3,
            },
          ],
        },
      ],
      defenseLog: [],
    };
    const cocService = {
      getClanCapitalRaidSeasons: vi.fn(async () => [activeSeason]),
      getClan: vi.fn(),
    };

    const rows = await listRaidDashboardRows({
      cocService: cocService as any,
      guildId: "guild-1",
    });

    expect(rows[0]?.attacksCompleted).toBe(6);
    expect(rows[0]?.raidMedalEstimate?.offensiveMedalsForSixAttacks).toBe(1452);
  });

  it("estimates finalized offense while offensiveReward is unavailable", async () => {
    prismaMock.raidTrackedClan.findMany.mockResolvedValueOnce([
      {
        clanTag: "2QG2C08UP",
        name: "Alpha Raid",
        upgrades: 2210,
        joinType: "open",
        createdAt: new Date("2026-05-01T00:00:00.000Z"),
        updatedAt: new Date("2026-05-08T11:00:00.000Z"),
      },
    ]);

    const finalizedSeason = {
      state: "ended",
      startTime: "2026-05-08T00:00:00.000Z",
      endTime: "2026-05-11T00:00:00.000Z",
      members: [{ attacks: 6 }],
      attackLog: [
        {
          attackCount: 6,
          districts: [
            {
              name: "Capital Peak",
              districtHallLevel: 10,
              destructionPercent: 100,
              stars: 3,
            },
          ],
        },
      ],
      defenseLog: [],
      defensiveReward: 340,
    };
    const cocService = {
      getClanCapitalRaidSeasons: vi.fn(async () => [finalizedSeason]),
      getClan: vi.fn(),
    };

    const rows = await listRaidDashboardRows({
      cocService: cocService as any,
      guildId: "guild-1",
    });
    const overview = buildRaidDashboardOverviewDescription(rows);
    const drilldown = buildRaidDashboardSingleClanDescription(rows[0]!);

    expect(rows[0]?.raidMedalEstimate?.source).toBe("estimated");
    expect(rows[0]?.raidMedalEstimate?.offensiveMedalsForSixAttacks).toBe(1452);
    expect(overview).toContain("Est. Offense ~1452 | Defense 340 | Total ~1792");
    expect(drilldown).toContain("Estimated medals: Offense 1452 | Defense 340 | Total 1792");
  });

  it("keeps finalized zero authoritative and reports missing finalized offense as unavailable", async () => {
    expect(
      resolveRaidDashboardOffensiveMedalsPerAttack({ state: "ended", offensiveReward: 0 } as any),
    ).toBe(0);
    expect(
      resolveRaidDashboardOffensiveMedalsPerAttack({ state: "ongoing", offensiveReward: 0 } as any),
    ).toBeNull();
    expect(resolveRaidDashboardOffensiveMedalsPerAttack({ state: "ended" } as any)).toBeNull();
  });

  it("uses finalized season rewards even for historical seasons", () => {
    const defenseLog = [
      {
        districts: [
          {
            id: 70000001,
            districtHallLevel: 5,
            attackCount: 10,
            destructionPercent: 100,
            totalLooted: 1000,
          },
        ],
      },
    ];

    const finalizedReward = resolveRaidDashboardDefensiveMedals({
      state: "completed",
      startTime: "2025-01-03T00:00:00.000Z",
      endTime: "2025-01-06T00:00:00.000Z",
      defensiveReward: 123,
      defenseLog,
    } as any);
    const finalizedZeroReward = resolveRaidDashboardDefensiveMedals({
      state: "finished",
      startTime: "2025-01-10T00:00:00.000Z",
      endTime: "2025-01-13T00:00:00.000Z",
      defensiveReward: 0,
      defenseLog,
    } as any);
    const activeRewardEstimate = resolveRaidDashboardDefensiveMedals({
      state: "ongoing",
      startTime: "2026-05-08T00:00:00.000Z",
      endTime: "2026-05-11T00:00:00.000Z",
      defensiveReward: 0,
      defenseLog,
    } as any);

    expect(finalizedReward).toBe(123);
    expect(finalizedZeroReward).toBe(0);
    expect(activeRewardEstimate).toBe(55);
  });

  it("predicts active-weekend defense medals from defense log with ClashCliffs housing-space math", async () => {
    prismaMock.raidTrackedClan.findMany.mockResolvedValueOnce([
      {
        clanTag: "2QG2C08UP",
        name: "Alpha Raid",
        upgrades: 2210,
        joinType: "open",
        createdAt: new Date("2026-05-01T00:00:00.000Z"),
        updatedAt: new Date("2026-05-08T11:00:00.000Z"),
      },
    ]);

    const activeSeason = {
      state: "ongoing",
      startTime: "2026-05-08T00:00:00.000Z",
      endTime: "2026-05-11T00:00:00.000Z",
      members: [{ attacks: 1 }],
      attackLog: [
        {
          defender: { name: "Current Raid", tag: "#CURRENT" },
          attackCount: 1,
          districtCount: 9,
          districtsDestroyed: 1,
          districts: [
            {
              name: "Capital Peak",
              districtHallLevel: 10,
              attackCount: 1,
              destructionPercent: 100,
              stars: 3,
            },
          ],
        },
      ],
      defenseLog: [
        {
          attacker: { name: "Attacker", tag: "#ATTACKER" },
          attackCount: 15,
          districtCount: 3,
          districtsDestroyed: 2,
          districts: [
            {
              id: 70000001,
              name: "Capital Peak",
              districtHallLevel: 5,
              attackCount: 5,
              destructionPercent: 100,
              stars: 3,
              totalLooted: 1800,
            },
            {
              id: 70000002,
              name: "Barbarian Camp",
              districtHallLevel: 4,
              attackCount: 5,
              destructionPercent: 100,
              stars: 3,
              totalLooted: 1000,
            },
            {
              id: 70000005,
              name: "Wizard Valley",
              districtHallLevel: 3,
              attackCount: 5,
              destructionPercent: 0,
              stars: 0,
              totalLooted: 500,
            },
          ],
        },
      ],
      defensiveReward: 0,
    };

    const cocService = {
      getClanCapitalRaidSeasons: vi.fn(async () => [activeSeason]),
      getClan: vi.fn(),
    };

    const rows = await listRaidDashboardRows({
      cocService: cocService as any,
      guildId: "guild-1",
    });
    const overview = buildRaidDashboardOverviewDescription(rows);
    const drilldown = buildRaidDashboardSingleClanDescription(rows[0]!);

    expect(rows[0]?.raidMedalEstimate?.offensiveMedalsForSixAttacks).toBe(8700);
    expect(rows[0]?.raidMedalEstimate?.defensiveMedals).toBe(131);
    expect(overview).toContain("Est. Offense ~1620 | Defense 131 | Total ~1751");
    expect(overview).not.toContain("Defense 0");
    expect(drilldown).toContain("Estimated medals: Offense 1620 | Defense 131 | Total 1751");
  });

  it("treats an active defense log without usable attack data as unknown", async () => {
    prismaMock.raidTrackedClan.findMany.mockResolvedValueOnce([
      {
        clanTag: "2QG2C08UP",
        name: "Alpha Raid",
        upgrades: 2210,
        joinType: "open",
        createdAt: new Date("2026-05-01T00:00:00.000Z"),
        updatedAt: new Date("2026-05-08T11:00:00.000Z"),
      },
    ]);

    const activeSeason = {
      state: "ongoing",
      startTime: "2026-05-08T00:00:00.000Z",
      endTime: "2026-05-11T00:00:00.000Z",
      members: [{ attacks: 6 }],
      attackLog: [
        {
          defender: { name: "Current Raid", tag: "#CURRENT" },
          attackCount: 6,
          districtCount: 9,
          districtsDestroyed: 1,
          districts: [
            {
              name: "Capital Peak",
              districtHallLevel: 10,
              attackCount: 6,
              destructionPercent: 100,
              stars: 3,
            },
          ],
        },
      ],
      defenseLog: [
        {
          districts: [
            {
              id: 70000001,
              districtHallLevel: 5,
              destructionPercent: 100,
              totalLooted: 1000,
            },
          ],
        },
      ],
      defensiveReward: 0,
    };

    const cocService = {
      getClanCapitalRaidSeasons: vi.fn(async () => [activeSeason]),
      getClan: vi.fn(),
    };

    const rows = await listRaidDashboardRows({
      cocService: cocService as any,
      guildId: "guild-1",
    });
    const overview = buildRaidDashboardOverviewDescription(rows);
    const drilldown = buildRaidDashboardSingleClanDescription(rows[0]!);

    expect(rows[0]?.raidMedalEstimate?.defensiveMedals).toBeNull();
    expect(overview).toContain("Est. Offense ~1452 | Defense —");
    expect(overview).not.toContain("Defense 0");
    expect(drilldown).toContain("Estimated medals: Offense 1452 | Defense —");
    expect(drilldown).not.toContain("Total");
  });

  it("treats an empty active defense log as unknown for dashboard display", async () => {
    prismaMock.raidTrackedClan.findMany.mockResolvedValueOnce([
      {
        clanTag: "2QG2C08UP",
        name: "Alpha Raid",
        upgrades: 2210,
        joinType: "open",
        createdAt: new Date("2026-05-01T00:00:00.000Z"),
        updatedAt: new Date("2026-05-08T11:00:00.000Z"),
      },
    ]);

    const activeSeason = {
      state: "ongoing",
      startTime: "2026-05-08T00:00:00.000Z",
      endTime: "2026-05-11T00:00:00.000Z",
      members: [{ attacks: 6 }],
      attackLog: [
        {
          defender: { name: "Current Raid", tag: "#CURRENT" },
          attackCount: 6,
          districtCount: 9,
          districtsDestroyed: 1,
          districts: [
            {
              name: "Capital Peak",
              districtHallLevel: 10,
              attackCount: 6,
              destructionPercent: 100,
              stars: 3,
            },
          ],
        },
      ],
      defenseLog: [],
      defensiveReward: 0,
    };

    const cocService = {
      getClanCapitalRaidSeasons: vi.fn(async () => [activeSeason]),
      getClan: vi.fn(),
    };

    const rows = await listRaidDashboardRows({
      cocService: cocService as any,
      guildId: "guild-1",
    });
    const overview = buildRaidDashboardOverviewDescription(rows);
    const drilldown = buildRaidDashboardSingleClanDescription(rows[0]!);

    expect(rows[0]?.raidMedalEstimate?.defensiveMedals).toBeNull();
    expect(overview).toContain("Est. Offense ~1452 | Defense —");
    expect(overview).not.toContain("Defense 0");
    expect(overview).not.toContain("Total");
    expect(drilldown).toContain("Estimated medals: Offense 1452 | Defense —");
    expect(drilldown).not.toContain("Total");
  });

  it("uses the current-state medal estimate for an early raid", async () => {
    prismaMock.raidTrackedClan.findMany.mockResolvedValueOnce([
      {
        clanTag: "2QG2C08UP",
        name: "Alpha Raid",
        upgrades: 2210,
        joinType: "open",
        createdAt: new Date("2026-05-01T00:00:00.000Z"),
        updatedAt: new Date("2026-05-08T11:00:00.000Z"),
      },
    ]);

    const activeSeason = {
      startTime: "2026-05-08T00:00:00.000Z",
      endTime: "2026-05-11T00:00:00.000Z",
      members: [{ attacks: 2 }],
      attackLog: [
        {
          defender: { name: "Current Raid", tag: "#CURRENT" },
          attackCount: 2,
          districtCount: 9,
          districtsDestroyed: 2,
          districts: [
            {
              name: "Capital Peak",
              districtHallLevel: 10,
              attackCount: 1,
              destructionPercent: 100,
              stars: 3,
            },
            {
              name: "Barbarian Camp",
              districtHallLevel: 5,
              attackCount: 1,
              destructionPercent: 100,
              stars: 3,
            },
            {
              name: "Wizard Valley",
              districtHallLevel: 5,
              attackCount: 0,
              destructionPercent: 0,
              stars: 0,
            },
          ],
        },
      ],
      defenseLog: [],
    };

    const cocService = {
      getClanCapitalRaidSeasons: vi.fn(async () => [activeSeason]),
      getClan: vi.fn(),
    };

    const rows = await listRaidDashboardRows({
      cocService: cocService as any,
      guildId: "guild-1",
    });
    const overview = buildRaidDashboardOverviewDescription(rows);

    expect(rows[0]?.raidMedalEstimate?.offensiveMedalsForSixAttacks).toBe(5730);
    expect(overview).toContain("Est. Offense ~1620 | Defense —");
  });

  it("keeps partial raid estimates based only on already destroyed districts", async () => {
    prismaMock.raidTrackedClan.findMany.mockResolvedValueOnce([
      {
        clanTag: "2QG2C08UP",
        name: "Alpha Raid",
        upgrades: 2210,
        joinType: "open",
        createdAt: new Date("2026-05-01T00:00:00.000Z"),
        updatedAt: new Date("2026-05-08T11:00:00.000Z"),
      },
    ]);

    const destroyedDistrict = (name: string, districtHallLevel: number) => ({
      name,
      districtHallLevel,
      attackCount: 2,
      destructionPercent: 100,
      stars: 3,
    });
    const activeSeason = {
      startTime: "2026-05-08T00:00:00.000Z",
      endTime: "2026-05-11T00:00:00.000Z",
      members: [{ attacks: 6 }, { attacks: 6 }],
      attackLog: [
        {
          defender: { name: "Current Raid", tag: "#CURRENT" },
          attackCount: 12,
          districtCount: 9,
          districtsDestroyed: 6,
          districts: [
            destroyedDistrict("Capital Peak", 10),
            destroyedDistrict("Barbarian Camp", 5),
            destroyedDistrict("Wizard Valley", 5),
            destroyedDistrict("Balloon Lagoon", 5),
            destroyedDistrict("Dragon Cliffs", 5),
            destroyedDistrict("Golem Quarry", 5),
            {
              name: "Skeleton Park",
              districtHallLevel: 4,
              attackCount: 0,
              destructionPercent: 0,
              stars: 0,
            },
            {
              name: "Builders Workshop",
              districtHallLevel: 5,
              attackCount: 0,
              destructionPercent: 0,
              stars: 0,
            },
            {
              name: "Goblin Mines",
              districtHallLevel: 4,
              attackCount: 0,
              destructionPercent: 0,
              stars: 0,
            },
          ],
        },
      ],
      defenseLog: [],
    };

    const cocService = {
      getClanCapitalRaidSeasons: vi.fn(async () => [activeSeason]),
      getClan: vi.fn(),
    };

    const rows = await listRaidDashboardRows({
      cocService: cocService as any,
      guildId: "guild-1",
    });
    const overview = buildRaidDashboardOverviewDescription(rows);

    expect(rows[0]?.raidMedalEstimate?.offensiveMedalsForSixAttacks).toBe(1878);
    expect(overview).toContain("Est. Offense ~1620 | Defense —");
  });

  it("uses current-state estimates for completed raids", async () => {
    prismaMock.raidTrackedClan.findMany.mockResolvedValueOnce([
      {
        clanTag: "2QG2C08UP",
        name: "Alpha Raid",
        upgrades: 2210,
        joinType: "open",
        createdAt: new Date("2026-05-01T00:00:00.000Z"),
        updatedAt: new Date("2026-05-08T11:00:00.000Z"),
      },
    ]);

    const activeSeason = {
      startTime: "2026-05-08T00:00:00.000Z",
      endTime: "2026-05-11T00:00:00.000Z",
      members: [{ attacks: 6 }],
      attackLog: [
        {
          defender: { name: "Complete Raid", tag: "#DONE" },
          attackCount: 6,
          districtCount: 1,
          districtsDestroyed: 1,
          districts: [
            {
              name: "Capital Peak",
              districtHallLevel: 10,
              attackCount: 6,
              destructionPercent: 100,
              stars: 3,
            },
          ],
        },
      ],
      defenseLog: [],
    };

    const cocService = {
      getClanCapitalRaidSeasons: vi.fn(async () => [activeSeason]),
      getClan: vi.fn(),
    };

    const rows = await listRaidDashboardRows({
      cocService: cocService as any,
      guildId: "guild-1",
    });
    const overview = buildRaidDashboardOverviewDescription(rows);

    expect(rows[0]?.raidMedalEstimate?.offensiveMedalsForSixAttacks).toBe(1452);
    expect(overview).toContain("Est. Offense ~1452 | Defense —");
  });

  it("still renders the offensive overview line for a started raid with zero cleared districts", () => {
    const overview = buildRaidDashboardOverviewDescription([
      {
        clanTag: "2QG2C08UP",
        clanName: "Alpha Raid",
        upgrades: 2210,
        joinType: "open",
        createdAt: new Date("2026-05-01T00:00:00.000Z"),
        updatedAt: new Date("2026-05-08T11:00:00.000Z"),
        attacksCompleted: 0,
        attacksMax: 12,
        hasOngoingRaid: true,
        raidsCompleted: 0,
        defaultLayoutCount: 0,
        intelGradeScore: 0,
        maxDefenseAttacksUsed: null,
        offensiveDistrictsDestroyed: 0,
        offensiveAverageAttacksPerCompletedRaid: null,
      } as any,
    ]);

    expect(overview).toContain("0/9");
    expect(overview).toContain("— att/raid");
  });

  it("sorts overview rows by ongoing status, raids completed, and default layout count", async () => {
    prismaMock.raidTrackedClan.findMany.mockResolvedValueOnce([
      {
        clanTag: "2QG2C08UP",
        name: "Alpha Raid",
        upgrades: 2210,
        joinType: "open",
        createdAt: new Date("2026-05-01T00:00:00.000Z"),
        updatedAt: new Date("2026-05-08T11:00:00.000Z"),
      },
      {
        clanTag: "2RVGJYLC0",
        name: "Bravo Raid",
        upgrades: null,
        joinType: "closed",
        createdAt: new Date("2026-05-02T00:00:00.000Z"),
        updatedAt: new Date("2026-05-08T11:30:00.000Z"),
      },
      {
        clanTag: "2QG2C08UR",
        name: "Charlie Raid",
        upgrades: 400,
        joinType: "open",
        createdAt: new Date("2026-05-03T00:00:00.000Z"),
        updatedAt: new Date("2026-05-08T11:45:00.000Z"),
      },
    ]);
    prismaMock.raidIntelDistrictLayoutMark.findMany.mockResolvedValueOnce([
      {
        sourceClanTag: "2RVGJYLC0",
        raidSeasonStartTime: new Date("2026-05-08T00:00:00.000Z"),
        districtName: "Goblin Mines",
        layoutGrade: "DEFAULT",
      },
      {
        sourceClanTag: "2QG2C08UR",
        raidSeasonStartTime: new Date("2026-05-08T00:00:00.000Z"),
        districtName: "Skeleton Park",
        layoutGrade: "DEFAULT",
      },
      {
        sourceClanTag: "2QG2C08UR",
        raidSeasonStartTime: new Date("2026-05-08T00:00:00.000Z"),
        districtName: "Dragon Cliffs",
        layoutGrade: "DEFAULT",
      },
    ]);

    const completedSeason = {
      startTime: "2026-05-08T00:00:00.000Z",
      endTime: "2026-05-11T00:00:00.000Z",
      members: [{ attacks: 6 }],
      attackLog: [
        {
          defender: { name: "Defender One", tag: "#2QG2C08UR" },
          districtCount: 1,
          districtsDestroyed: 1,
          districts: [
            {
              name: "Capital Hall",
              districtHallLevel: 5,
              attackCount: 3,
              destructionPercent: 100,
              stars: 3,
            },
          ],
        },
      ],
      defenseLog: [
        {
          attacker: { name: "Thunder Squad", tag: "#THUNDER" },
          attackCount: 46,
          districtCount: 9,
          districtsDestroyed: 3,
          districts: [
            {
              name: "Capital Hall",
              districtHallLevel: 5,
              attackCount: 46,
              destructionPercent: 100,
              stars: 3,
            },
          ],
        },
      ],
      raidsCompleted: null,
    };

    const cocService = {
      getClanCapitalRaidSeasons: vi.fn(async () => [completedSeason]),
      getClan: vi.fn(),
    };

    const rows = await listRaidDashboardRows({
      cocService: cocService as any,
      guildId: "guild-1",
    });

    expect(rows.map((row) => row.clanTag)).toEqual(["2QG2C08UR", "2RVGJYLC0", "2QG2C08UP"]);
    expect(rows.map((row) => row.defaultLayoutCount)).toEqual([2, 1, null]);

    const overview = buildRaidDashboardOverviewDescription(rows);
    const charlieIndex = overview.indexOf("\ud83c\udf04 [Charlie Raid]");
    const bravoIndex = overview.indexOf("\ud83c\udf04 [Bravo Raid]");
    const alphaIndex = overview.indexOf("\ud83c\udf04 [Alpha Raid]");
    expect(charlieIndex).toBeGreaterThanOrEqual(0);
    expect(bravoIndex).toBeGreaterThan(charlieIndex);
    expect(alphaIndex).toBeGreaterThan(bravoIndex);

    const choices = buildRaidDashboardSelectChoices(rows, null);
    expect(choices).toHaveLength(3);
    expect(choices.map((choice) => choice.value)).toEqual(["2QG2C08UR", "2RVGJYLC0", "2QG2C08UP"]);
    expect(choices.every((choice) => choice.selected === false)).toBe(true);
  });

  it("renders no status emoji when a tracked clan has no ongoing or completed raid", () => {
    const overview = buildRaidDashboardOverviewDescription([
      {
        clanTag: "2XYZ12345",
        clanName: "Charlie Raid",
        upgrades: 400,
        joinType: "open",
        createdAt: new Date("2026-05-03T00:00:00.000Z"),
        updatedAt: new Date("2026-05-08T11:45:00.000Z"),
        attacksCompleted: null,
        attacksMax: null,
        hasOngoingRaid: false,
        raidsCompleted: null,
        maxDefenseAttacksUsed: null,
      } as any,
    ]);

    expect(overview).toContain("Charlie Raid");
    const titleLine = overview.split("\n").find((line) => line.includes("Charlie Raid"));
    expect(titleLine).toBe("Charlie Raid `2XYZ12345`");
  });

  it("parses compact Clash raid timestamps and selects the active season", async () => {
    prismaMock.raidTrackedClan.findMany.mockResolvedValueOnce([
      {
        clanTag: "2QG2C08UP",
        name: "Alpha Raid",
        upgrades: 2210,
        joinType: "open",
        createdAt: new Date("2026-05-01T00:00:00.000Z"),
        updatedAt: new Date("2026-05-08T11:00:00.000Z"),
      },
    ]);

    const cocService = {
      getClanCapitalRaidSeasons: vi.fn(async () => [
        {
          startTime: "20260508T070000.000Z",
          endTime: "20260511T070000.000Z",
          members: [{ attacks: 6 }, { attacks: 5 }],
          attackLog: [],
          defenseLog: [],
          raidsCompleted: null,
        },
      ]),
    };

    const rows = await listRaidDashboardRows({ cocService: cocService as any });
    expect(rows[0]?.attacksCompleted).toBe(11);
    expect(rows[0]?.attacksMax).toBe(12);
    expect(rows[0]?.raidsCompleted).toBeNull();
    expect(buildRaidDashboardOverviewDescription(rows)).not.toContain("Attacks:");
    expect(buildRaidDashboardOverviewDescription(rows)).not.toContain("Raids completed:");
  });

  it("parses compact raid timestamps without milliseconds and still selects the active season", async () => {
    prismaMock.raidTrackedClan.findMany.mockResolvedValueOnce([
      {
        clanTag: "20RLGVJPP",
        name: "Bravo Raid",
        upgrades: 3331,
        joinType: "open",
        createdAt: new Date("2026-05-01T00:00:00.000Z"),
        updatedAt: new Date("2026-05-08T11:00:00.000Z"),
      },
    ]);

    const cocService = {
      getClanCapitalRaidSeasons: vi.fn(async () => [
        {
          startTime: "20260508T070000Z",
          endTime: "20260511T070000Z",
          members: [{ attacks: 6 }, { attacks: 6 }, { attacks: 1 }],
          attackLog: [
            {
              defender: { name: "Defender One", tag: "#2QG2C08UR" },
              districtCount: 9,
              districtsDestroyed: 9,
              districts: [
                {
                  name: "Capital Hall",
                  districtHallLevel: 5,
                  attackCount: 3,
                  destructionPercent: 100,
                  stars: 3,
                },
              ],
            },
          ],
          defenseLog: [],
          raidsCompleted: null,
        },
      ]),
    };

    const rows = await listRaidDashboardRows({ cocService: cocService as any });
    expect(rows[0]?.attacksCompleted).toBe(13);
    expect(rows[0]?.attacksMax).toBe(18);
    expect(rows[0]?.raidsCompleted).toBe(1);
    expect(rows[0]?.hasOngoingRaid).toBe(false);
    expect(buildRaidDashboardOverviewDescription(rows)).not.toContain("Attacks:");
    expect(buildRaidDashboardOverviewDescription(rows)).not.toContain("Raids completed:");
  });

  it("treats started aggregate raid logs as not completed", async () => {
    prismaMock.raidTrackedClan.findMany.mockResolvedValueOnce([
      {
        clanTag: "2QG2C08UP",
        name: "Alpha Raid",
        upgrades: 2210,
        joinType: "open",
        createdAt: new Date("2026-05-01T00:00:00.000Z"),
        updatedAt: new Date("2026-05-08T11:00:00.000Z"),
      },
    ]);

    const cocService = {
      getClanCapitalRaidSeasons: vi.fn(async () => [
        {
          startTime: "2026-05-08T00:00:00.000Z",
          endTime: "2026-05-11T00:00:00.000Z",
          members: [{ attacks: 1 }],
          attackLog: [
            {
              defender: { name: "Defender One", tag: "#2QG2C08UR" },
              attackCount: 3,
              districtCount: 9,
              districtsDestroyed: 0,
              districts: [
                {
                  name: "Capital Hall",
                  districtHallLevel: 10,
                  attackCount: 3,
                  destructionPercent: 50,
                  stars: 1,
                },
              ],
            },
          ],
          defenseLog: [],
          raidsCompleted: null,
        },
      ]),
    };

    const rows = await listRaidDashboardRows({ cocService: cocService as any });
    expect(rows[0]?.raidsCompleted).toBe(0);
    expect(rows[0]?.hasOngoingRaid).toBe(true);
    expect(buildRaidDashboardOverviewDescription(rows)).not.toContain("Attacks:");
    expect(buildRaidDashboardOverviewDescription(rows)).not.toContain("Raids completed:");
  });

  it("treats aggregate attackCount zero and unusable logs as not ongoing", async () => {
    prismaMock.raidTrackedClan.findMany.mockResolvedValueOnce([
      {
        clanTag: "2QG2C08UP",
        name: "Alpha Raid",
        upgrades: 2210,
        joinType: "open",
        createdAt: new Date("2026-05-01T00:00:00.000Z"),
        updatedAt: new Date("2026-05-08T11:00:00.000Z"),
      },
    ]);

    const cocService = {
      getClanCapitalRaidSeasons: vi.fn(async () => [
        {
          startTime: "2026-05-08T00:00:00.000Z",
          endTime: "2026-05-11T00:00:00.000Z",
          members: [{ attacks: 1 }],
          attackLog: [
            {
              defender: { name: "Defender One", tag: "#2QG2C08UR" },
              attackCount: 0,
            },
            {
              defender: { name: "Defender Two", tag: "#DEF2" },
              attackCount: 0,
            },
          ],
          defenseLog: [],
          raidsCompleted: null,
        },
      ]),
    };

    const rows = await listRaidDashboardRows({ cocService: cocService as any });
    expect(rows[0]?.hasOngoingRaid).toBe(false);
    expect(rows[0]?.raidsCompleted).toBeNull();
  });

  it("treats incomplete per-district raid logs as not completed", async () => {
    prismaMock.raidTrackedClan.findMany.mockResolvedValueOnce([
      {
        clanTag: "2QG2C08UP",
        name: "Alpha Raid",
        upgrades: 2210,
        joinType: "open",
        createdAt: new Date("2026-05-01T00:00:00.000Z"),
        updatedAt: new Date("2026-05-08T11:00:00.000Z"),
      },
    ]);

    const cocService = {
      getClanCapitalRaidSeasons: vi.fn(async () => [
        {
          startTime: "2026-05-08T00:00:00.000Z",
          endTime: "2026-05-11T00:00:00.000Z",
          members: [{ attacks: 6 }],
          attackLog: [
            {
              defender: { name: "Defender One", tag: "#2QG2C08UR" },
              districts: [
                {
                  name: "Capital Hall",
                  districtHallLevel: 10,
                  attackCount: 3,
                  destructionPercent: 100,
                  stars: 3,
                },
                {
                  name: "Wizard Valley",
                  districtHallLevel: 5,
                  attacks: 2,
                  destructionPercent: 50,
                  stars: 1,
                },
              ],
            },
          ],
          defenseLog: [],
          raidsCompleted: null,
        },
      ]),
    };

    const rows = await listRaidDashboardRows({ cocService: cocService as any });
    expect(rows[0]?.raidsCompleted).toBe(0);
    expect(rows[0]?.hasOngoingRaid).toBe(true);
    expect(buildRaidDashboardOverviewDescription(rows)).not.toContain("Attacks:");
    expect(buildRaidDashboardOverviewDescription(rows)).not.toContain("Raids completed:");
  });

  it("treats fully destroyed per-district raid logs as completed", async () => {
    prismaMock.raidTrackedClan.findMany.mockResolvedValueOnce([
      {
        clanTag: "2QG2C08UP",
        name: "Alpha Raid",
        upgrades: 2210,
        joinType: "open",
        createdAt: new Date("2026-05-01T00:00:00.000Z"),
        updatedAt: new Date("2026-05-08T11:00:00.000Z"),
      },
    ]);

    const cocService = {
      getClanCapitalRaidSeasons: vi.fn(async () => [
        {
          startTime: "2026-05-08T00:00:00.000Z",
          endTime: "2026-05-11T00:00:00.000Z",
          members: [{ attacks: 6 }],
          attackLog: [
            {
              defender: { name: "Defender One", tag: "#2QG2C08UR" },
              districts: [
                {
                  name: "Capital Hall",
                  districtHallLevel: 10,
                  attackCount: 3,
                  destructionPercent: 100,
                  stars: 3,
                },
                {
                  name: "Barbarian Camp",
                  districtHallLevel: 5,
                  attackCount: 2,
                  destructionPercent: 100,
                  stars: 3,
                },
              ],
            },
          ],
          defenseLog: [],
          raidsCompleted: null,
        },
      ]),
    };

    const rows = await listRaidDashboardRows({ cocService: cocService as any });
    expect(rows[0]?.raidsCompleted).toBe(1);
    expect(rows[0]?.hasOngoingRaid).toBe(false);
    expect(buildRaidDashboardOverviewDescription(rows)).not.toContain("Attacks:");
    expect(buildRaidDashboardOverviewDescription(rows)).not.toContain("Raids completed:");
  });

  it("renders observed attack totals for active, completed, and unavailable raid logs", () => {
    const row = {
      clanTag: "2QG2C08UP",
      clanName: "Alpha Raid",
      upgrades: 2210,
      joinType: "open",
      createdAt: new Date("2026-05-01T00:00:00.000Z"),
      updatedAt: new Date("2026-05-08T11:00:00.000Z"),
      attacksCompleted: null,
      attacksMax: null,
      raidsCompleted: null,
    } as any;

    const render = (season: any) => {
      const [section] = normalizeAttackSections(season);
      expect(section).toBeDefined();
      return buildRaidDashboardSingleClanDescription(row, {
        activeSeason: season,
        attackSections: [section!],
        defenseSections: [],
        raidsCompleted: null,
      });
    };

    const aggregateDescription = render({
      attackLog: [
        {
          defender: { name: "Defender One", tag: "#2QG2C08UR" },
          attackCount: 5,
          districts: [
            { name: "Capital Hall", districtHallLevel: 5, attackCount: 3 },
            { name: "Wizard Valley", districtHallLevel: 4, attackCount: 1 },
          ],
        },
      ],
    });
    expect(aggregateDescription).toContain(
      "### [Defender One](<https://link.clashofclans.com/en/?action=OpenClanProfile&tag=2QG2C08UR>) `#2QG2C08UR` | 5🗡",
    );

    const fallbackDescription = render({
      attackLog: [
        {
          defender: { name: "Defender One", tag: "#2QG2C08UR" },
          districts: [
            { name: "Capital Hall", districtHallLevel: 5, attackCount: 3 },
            { name: "Wizard Valley", districtHallLevel: 4, attackCount: 2 },
          ],
        },
      ],
    });
    expect(fallbackDescription).toContain("`#2QG2C08UR` | 5🗡");
    expect(fallbackDescription).toContain("Capital Hall DH5 — 3 attacks");
    expect(fallbackDescription).toContain("Wizard Valley DH4 — 2 attacks");

    const inProgressDescription = render({
      attackLog: [
        {
          defender: { name: "In Progress", tag: "#2QG2C08UP" },
          attackCount: 4,
          complete: false,
          districts: [{ name: "Capital Hall", districtHallLevel: 5, attackCount: 4, stars: 2 }],
        },
      ],
    });
    expect(inProgressDescription).toContain("`#2QG2C08UP` | 4🗡");

    const historicalCompletedDescription = render({
      startTime: "2025-01-03T00:00:00.000Z",
      endTime: "2025-01-06T00:00:00.000Z",
      state: "completed",
      attackLog: [
        {
          defender: { name: "Historical Defender", tag: "#2QG2C08UQ" },
          attackCount: 7,
          complete: true,
          districts: [
            { name: "Capital Hall", districtHallLevel: 10, attackCount: 4, stars: 3 },
            { name: "Barbarian Camp", districtHallLevel: 5, attackCount: 3, stars: 3 },
          ],
        },
      ],
    });
    expect(historicalCompletedDescription).toContain("`#2QG2C08UQ` | 7🗡");

    const unavailableDescription = render({
      attackLog: [
        {
          defender: { name: "Unknown Count" },
          districts: [{ name: "Capital Hall", districtHallLevel: 5, stars: 1 }],
        },
      ],
    });
    expect(unavailableDescription).toContain("### Unknown Count | —🗡");
  });

  it("renders MAX for maxed raid district hall levels and falls back to DH labels otherwise", () => {
    const row = {
      clanTag: "2QG2C08UP",
      clanName: "Alpha Raid",
      upgrades: 2210,
      joinType: "open",
      createdAt: new Date("2026-05-01T00:00:00.000Z"),
      updatedAt: new Date("2026-05-08T11:00:00.000Z"),
      attacksCompleted: 13,
      attacksMax: 18,
      raidsCompleted: 1,
    } as any;

    const detail = {
      activeSeason: { state: "ongoing" },
      attackSections: [
        {
          defenderName: "Defender One",
          defenderTag: "#2QG2C08UR",
          districts: [
            {
              name: "Capital Hall",
              districtHallLevel: 10,
              attackCount: 3,
              destructionPercent: 100,
              stars: 3,
            },
            {
              name: "Barbarian Camp",
              districtHallLevel: 5,
              attackCount: 2,
              destructionPercent: 100,
              stars: 3,
            },
            {
              name: "Skeleton Park",
              districtHallLevel: 3,
              attackCount: 4,
              destructionPercent: 100,
              stars: 3,
            },
            {
              name: "Unknown District",
              districtHallLevel: 7,
              attackCount: 1,
              destructionPercent: 100,
              stars: 3,
            },
          ],
        },
      ],
      defenseSections: [],
      raidsCompleted: 1,
    } as any;

    const description = buildRaidDashboardSingleClanDescription(row, detail);
    expect(description).toContain("Capital Hall MAX — 3 attacks");
    expect(description).toContain("Barbarian Camp MAX — 2 attacks");
    expect(description).toContain("Skeleton Park DH3 — 4 attacks");
    expect(description).toContain("Unknown District DH7 — 1 attacks");
  });

  it("renders district attack hit details in the clan drilldown", () => {
    const row = {
      clanTag: "2QG2C08UP",
      clanName: "Alpha Raid",
      upgrades: 2210,
      joinType: "open",
      createdAt: new Date("2026-05-01T00:00:00.000Z"),
      updatedAt: new Date("2026-05-08T11:00:00.000Z"),
      attacksCompleted: 4,
      attacksMax: 18,
      raidsCompleted: 0,
    } as any;

    const detail = {
      activeSeason: { state: "ongoing" },
      attackSections: [
        {
          defenderName: "Defender One",
          defenderTag: "#2QG2C08UR",
          districts: [
            {
              name: "Capital Peak",
              districtHallLevel: 10,
              attackCount: 4,
              destructionPercent: 100,
              stars: 3,
              attacks: [
                {
                  attackerName: "Tilonius",
                  attackerTag: "#PYPYQG2C",
                  destructionPercent: 42,
                  stars: 0,
                  order: 1,
                },
                {
                  attackerName: "Jess",
                  attackerTag: "#QGRJ2222",
                  destructionPercent: 78,
                  stars: 2,
                  order: 2,
                },
                {
                  attackerName: "Sugi",
                  attackerTag: "#ATTACK3",
                  destructionPercent: 100,
                  stars: 3,
                  order: 3,
                },
              ],
            },
            {
              name: "Barbarian Camp",
              districtHallLevel: 5,
              attackCount: 1,
              destructionPercent: 25,
              stars: 0,
            },
          ],
        },
      ],
      defenseSections: [],
      raidsCompleted: 0,
    } as any;

    const description = buildRaidDashboardSingleClanDescription(row, detail);
    expect(description).toContain("Capital Peak MAX — 4 attacks");
    expect(description).toContain("  - Tilonius 42%");
    expect(description).toContain("  - Jess 78% ⭐⭐");
    expect(description).toContain("  - Sugi 100% ⭐⭐⭐");
    expect(description).toContain("Barbarian Camp MAX — 1 attack");
  });

  it("falls back to attacker tag when district attack name is missing", () => {
    const row = {
      clanTag: "2QG2C08UP",
      clanName: "Alpha Raid",
      upgrades: 2210,
      joinType: "open",
      createdAt: new Date("2026-05-01T00:00:00.000Z"),
      updatedAt: new Date("2026-05-08T11:00:00.000Z"),
      attacksCompleted: 1,
      attacksMax: 18,
      raidsCompleted: 0,
    } as any;

    const detail = {
      activeSeason: { state: "ongoing" },
      attackSections: [
        {
          defenderName: "Defender One",
          defenderTag: "#2QG2C08UR",
          districts: [
            {
              name: "Capital Peak",
              districtHallLevel: 10,
              attackCount: 1,
              destructionPercent: 100,
              stars: 3,
              attacks: [
                {
                  attackerTag: "#TAGONLY",
                  destructionPercent: 100,
                  stars: 3,
                },
              ],
            },
          ],
        },
      ],
      defenseSections: [],
      raidsCompleted: 0,
    } as any;

    const description = buildRaidDashboardSingleClanDescription(row, detail);
    expect(description).toContain("  - #TAGONLY 100% ⭐⭐⭐");
  });

  it("persists observed district hit history when loading live raid overview rows", async () => {
    prismaMock.raidTrackedClan.findMany.mockResolvedValueOnce([
      {
        clanTag: "2QG2C08UP",
        name: "Alpha Raid",
        upgrades: 2210,
        joinType: "open",
        createdAt: new Date("2026-05-01T00:00:00.000Z"),
        updatedAt: new Date("2026-05-08T11:00:00.000Z"),
      },
    ]);

    const activeSeason = {
      startTime: "2026-05-08T00:00:00.000Z",
      endTime: "2026-05-11T00:00:00.000Z",
      members: [{ attacks: 2 }],
      attackLog: [
        {
          defender: { name: "Defender One", tag: "#2QG2C08UR" },
          districts: [
            {
              name: "Capital Peak",
              districtHallLevel: 10,
              attackCount: 2,
              destructionPercent: 78,
              stars: 2,
              attackLog: [
                {
                  attacker: { name: "Tilonius", tag: "#PYPYQG2C" },
                  destructionPercent: 42,
                  stars: 1,
                  attackOrder: 1,
                },
                {
                  attacker: { name: "Jess", tag: "#QGRJ2222" },
                  destructionPercent: 78,
                  stars: 2,
                  attackOrder: 2,
                },
              ],
            },
          ],
        },
      ],
      defenseLog: [],
    };

    const cocService = {
      getClanCapitalRaidSeasons: vi.fn(async () => [activeSeason]),
      getClan: vi.fn(),
    };

    await listRaidDashboardRows({
      cocService: cocService as any,
      guildId: "guild-1",
    });

    expect(prismaMock.raidDistrictHitHistory.upsert).toHaveBeenCalledTimes(2);
    expect(prismaMock.raidDistrictHitHistory.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          guildId_sourceClanTag_raidSeasonStartTime_defenderTag_districtName_attackOrder_attackerTag: {
            guildId: "guild-1",
            sourceClanTag: "2QG2C08UP",
            raidSeasonStartTime: new Date("2026-05-08T00:00:00.000Z"),
            defenderTag: "2QG2C08UR",
            districtName: "Capital Peak",
            attackOrder: 1,
            attackerTag: "PYPYQG2C",
          },
        },
        create: expect.objectContaining({
          guildId: "guild-1",
          sourceClanTag: "2QG2C08UP",
          defenderTag: "2QG2C08UR",
          defenderName: "Defender One",
          districtName: "Capital Peak",
          districtHallLevel: 10,
          attackOrder: 1,
          attackerTag: "PYPYQG2C",
          attackerName: "Tilonius",
          destructionPercent: 42,
          stars: 1,
          districtFinalAttackCount: 2,
          districtFinalDestructionPercent: 78,
          districtFinalStars: 2,
          observedAt: new Date("2026-05-08T12:00:00.000Z"),
        }),
      }),
    );
  });

  it("uses stable upsert keys on repeated raid overview refreshes", async () => {
    prismaMock.raidTrackedClan.findMany.mockResolvedValue([
      {
        clanTag: "2QG2C08UP",
        name: "Alpha Raid",
        upgrades: 2210,
        joinType: "open",
        createdAt: new Date("2026-05-01T00:00:00.000Z"),
        updatedAt: new Date("2026-05-08T11:00:00.000Z"),
      },
    ]);
    const activeSeason = {
      startTime: "2026-05-08T00:00:00.000Z",
      endTime: "2026-05-11T00:00:00.000Z",
      members: [{ attacks: 1 }],
      attackLog: [
        {
          defender: { name: "Defender One", tag: "#2QG2C08UR" },
          districts: [
            {
              name: "Capital Peak",
              districtHallLevel: 10,
              attackCount: 1,
              destructionPercent: 42,
              stars: 1,
              attackLog: [
                {
                  attacker: { name: "Tilonius", tag: "#PYPYQG2C" },
                  destructionPercent: 42,
                  stars: 1,
                  attackOrder: 1,
                },
              ],
            },
          ],
        },
      ],
      defenseLog: [],
    };
    const cocService = {
      getClanCapitalRaidSeasons: vi.fn(async () => [activeSeason]),
      getClan: vi.fn(),
    };

    await listRaidDashboardRows({ cocService: cocService as any, guildId: "guild-1" });
    await listRaidDashboardRows({ cocService: cocService as any, guildId: "guild-1" });

    const firstWhere = prismaMock.raidDistrictHitHistory.upsert.mock.calls[0]?.[0]?.where;
    const secondWhere = prismaMock.raidDistrictHitHistory.upsert.mock.calls[1]?.[0]?.where;
    expect(firstWhere).toEqual(secondWhere);
  });

  it("skips hit history persistence when attack details are missing", async () => {
    prismaMock.raidTrackedClan.findMany.mockResolvedValueOnce([
      {
        clanTag: "2QG2C08UP",
        name: "Alpha Raid",
        upgrades: 2210,
        joinType: "open",
        createdAt: new Date("2026-05-01T00:00:00.000Z"),
        updatedAt: new Date("2026-05-08T11:00:00.000Z"),
      },
    ]);
    const cocService = {
      getClanCapitalRaidSeasons: vi.fn(async () => [
        {
          startTime: "2026-05-08T00:00:00.000Z",
          endTime: "2026-05-11T00:00:00.000Z",
          members: [{ attacks: 1 }],
          attackLog: [
            {
              defender: { name: "Defender One", tag: "#2QG2C08UR" },
              districts: [
                {
                  name: "Capital Peak",
                  districtHallLevel: 10,
                  attackCount: 1,
                  destructionPercent: 42,
                  stars: 1,
                },
              ],
            },
          ],
          defenseLog: [],
        },
      ]),
      getClan: vi.fn(),
    };

    await listRaidDashboardRows({ cocService: cocService as any, guildId: "guild-1" });

    expect(prismaMock.raidDistrictHitHistory.upsert).not.toHaveBeenCalled();
  });

  it("logs hit history persistence failures without failing raid overview rendering", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    prismaMock.raidDistrictHitHistory.upsert.mockRejectedValueOnce(new Error("db down"));
    prismaMock.raidTrackedClan.findMany.mockResolvedValueOnce([
      {
        clanTag: "2QG2C08UP",
        name: "Alpha Raid",
        upgrades: 2210,
        joinType: "open",
        createdAt: new Date("2026-05-01T00:00:00.000Z"),
        updatedAt: new Date("2026-05-08T11:00:00.000Z"),
      },
    ]);
    const cocService = {
      getClanCapitalRaidSeasons: vi.fn(async () => [
        {
          startTime: "2026-05-08T00:00:00.000Z",
          endTime: "2026-05-11T00:00:00.000Z",
          members: [{ attacks: 1 }],
          attackLog: [
            {
              defender: { name: "Defender One", tag: "#2QG2C08UR" },
              districts: [
                {
                  name: "Capital Peak",
                  districtHallLevel: 10,
                  attackCount: 1,
                  destructionPercent: 42,
                  stars: 1,
                  attackLog: [
                    {
                      attacker: { name: "Tilonius", tag: "#PYPYQG2C" },
                      destructionPercent: 42,
                      stars: 1,
                      attackOrder: 1,
                    },
                  ],
                },
              ],
            },
          ],
          defenseLog: [],
        },
      ]),
      getClan: vi.fn(),
    };

    const rows = await listRaidDashboardRows({ cocService: cocService as any, guildId: "guild-1" });

    expect(rows).toHaveLength(1);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("raid_hit_history_persist_failed"));
    warnSpy.mockRestore();
  });

  it("treats invalid raid timestamps as missing", async () => {
    expect(parseRaidSeasonTimeMs(null)).toBeNull();
    expect(parseRaidSeasonTimeMs("")).toBeNull();
    expect(parseRaidSeasonTimeMs("not-a-timestamp")).toBeNull();
    expect(parseRaidSeasonTimeMs("20260508T070000.000Z")).toBe(Date.parse("2026-05-08T07:00:00.000Z"));
  });

  it("selects the latest relevant dashboard weekend and ignores future seasons", () => {
    const activeAug14 = {
      startTime: "2026-08-14T00:00:00.000Z",
      endTime: "2026-08-17T00:00:00.000Z",
      state: "ongoing",
    };
    const completedAug7 = {
      startTime: "2026-08-07T00:00:00.000Z",
      endTime: "2026-08-10T00:00:00.000Z",
      state: "completed",
    };
    const completedAug14 = { ...activeAug14, state: "completed" };
    const futureAug21 = {
      startTime: "2026-08-21T00:00:00.000Z",
      endTime: "2026-08-24T00:00:00.000Z",
      state: "ongoing",
    };

    expect(
      selectLatestRaidDashboardSeason({
        seasons: [activeAug14, completedAug7] as any,
        nowMs: Date.parse("2026-08-15T12:00:00.000Z"),
      })?.startTime,
    ).toBe(activeAug14.startTime);
    expect(
      selectLatestRaidDashboardSeason({
        seasons: [completedAug14, completedAug7] as any,
        nowMs: Date.parse("2026-08-20T12:00:00.000Z"),
      })?.startTime,
    ).toBe(completedAug14.startTime);
    expect(
      selectLatestRaidDashboardSeason({
        seasons: [futureAug21, completedAug14] as any,
        nowMs: Date.parse("2026-08-20T12:00:00.000Z"),
      })?.startTime,
    ).toBe(completedAug14.startTime);
  });

  it("selects an exact dashboard weekend without falling back to another season", () => {
    const aug14 = {
      startTime: "2026-08-14T00:00:00.000Z",
      endTime: "2026-08-17T00:00:00.000Z",
    };
    const aug7 = {
      startTime: "2026-08-07T00:00:00.000Z",
      endTime: "2026-08-10T00:00:00.000Z",
    };
    const jul31 = {
      startTime: "2026-07-31T00:00:00.000Z",
      endTime: "2026-08-03T00:00:00.000Z",
    };

    expect(
      selectRaidDashboardSeasonByStartTime({
        seasons: [aug14, aug7, jul31] as any,
        selectedRaidSeasonStartTimeMs: Date.parse(aug7.startTime),
      })?.startTime,
    ).toBe(aug7.startTime);
    expect(
      selectRaidDashboardSeasonByStartTime({
        seasons: [aug14, jul31] as any,
        selectedRaidSeasonStartTimeMs: Date.parse(aug7.startTime),
      }),
    ).toBeNull();
  });

  it("returns no active season when raid timestamps are invalid", async () => {
    prismaMock.raidTrackedClan.findMany.mockResolvedValueOnce([
      {
        clanTag: "2QG2C08UP",
        name: "Alpha Raid",
        upgrades: 2210,
        joinType: "open",
        createdAt: new Date("2026-05-01T00:00:00.000Z"),
        updatedAt: new Date("2026-05-08T11:00:00.000Z"),
      },
    ]);

    const cocService = {
      getClanCapitalRaidSeasons: vi.fn(async () => [
        {
          startTime: "not-a-time",
          endTime: "also-not-a-time",
          state: "ongoing",
          members: [{ attacks: 6 }, { attacks: 5 }],
          attackLog: [],
          defenseLog: [],
          raidsCompleted: null,
        },
      ]),
    };

    const rows = await listRaidDashboardRows({ cocService: cocService as any });
    expect(rows[0]?.attacksCompleted).toBeNull();
    expect(rows[0]?.attacksMax).toBeNull();
    expect(rows[0]?.raidsCompleted).toBeNull();
  });

  it("loads raid rows through a queue context wrapper for dashboard refreshes", async () => {
    prismaMock.raidTrackedClan.findMany.mockResolvedValueOnce([
      {
        clanTag: "2QG2C08UP",
        name: "Alpha Raid",
        upgrades: 2210,
        joinType: "open",
        createdAt: new Date("2026-05-01T00:00:00.000Z"),
        updatedAt: new Date("2026-05-08T11:00:00.000Z"),
      },
    ]);

    const cocService = {
      getClanCapitalRaidSeasons: vi.fn(async () => []),
    };

    const rows = await listRaidDashboardRowsWithQueueContext({
      cocService: cocService as any,
      source: "raids:overview",
    });

    expect(cocQueueMock.runWithCoCQueueContext).toHaveBeenCalledWith(
      expect.objectContaining({
        priority: "interactive",
        source: "raids:overview",
      }),
      expect.any(Function),
    );
    expect(cocService.getClanCapitalRaidSeasons).toHaveBeenCalledTimes(1);
    expect(rows[0]?.attacksCompleted).toBeNull();
  });

  it("aligns every clan to one selected weekend and preserves skipped-weekend no-data", async () => {
    prismaMock.raidTrackedClan.findMany.mockResolvedValueOnce([
      {
        clanTag: "2QG2C08UP",
        name: "Clan A",
        upgrades: 2210,
        joinType: "open",
        createdAt: new Date("2026-05-01T00:00:00.000Z"),
        updatedAt: new Date("2026-08-15T11:00:00.000Z"),
      },
      {
        clanTag: "2RVGJYLC0",
        name: "Clan B",
        upgrades: 2210,
        joinType: "open",
        createdAt: new Date("2026-05-01T00:00:00.000Z"),
        updatedAt: new Date("2026-08-15T11:00:00.000Z"),
      },
    ]);

    const aug14 = {
      startTime: "2026-08-14T00:00:00.000Z",
      endTime: "2026-08-17T00:00:00.000Z",
      state: "completed",
      members: [{ attacks: 6 }],
      attackLog: [
        {
          defender: { name: "Latest Defender", tag: "#2QG2C08UQ" },
          attackCount: 5,
          districts: [],
        },
      ],
      defenseLog: [],
      defensiveReward: 10,
    };
    const aug7 = {
      startTime: "2026-08-07T00:00:00.000Z",
      endTime: "2026-08-10T00:00:00.000Z",
      state: "completed",
      members: [{ attacks: 5 }],
      attackLog: [
        {
          defender: { name: "Historical Defender", tag: "#2QG2C08UR" },
          attackCount: 5,
          districtCount: 1,
          districtsDestroyed: 1,
          districts: [
            {
              name: "Capital Peak",
              districtHallLevel: 5,
              attackCount: 5,
              destructionPercent: 100,
              stars: 3,
            },
          ],
        },
      ],
      defenseLog: [],
      defensiveReward: 123,
    };
    const jul31 = {
      startTime: "2026-07-31T00:00:00.000Z",
      endTime: "2026-08-03T00:00:00.000Z",
      state: "completed",
      members: [{ attacks: 2 }],
      attackLog: [],
      defenseLog: [],
      defensiveReward: 8,
    };
    const seasonsByTag = new Map([
      ["#2QG2C08UP", [aug14, aug7, jul31]],
      ["#2RVGJYLC0", [aug14, jul31]],
    ]);
    prismaMock.raidIntelDefenderProfile.findMany.mockResolvedValueOnce([
      {
        defenderTag: "2QG2C08UR",
        upgrades: 2393,
      },
    ]);
    const getSeasons = vi.fn(async (tag: string, limit: number) => {
      expect(limit).toBe(RAID_DASHBOARD_HISTORY_LIMIT);
      return seasonsByTag.get(tag) ?? [];
    });
    const cocService = {
      getClanCapitalRaidSeasons: getSeasons,
      getClan: vi.fn(),
    };

    const result = await loadRaidDashboardOverviewForSourceWithQueueContext({
      cocService: cocService as any,
      sourceMode: "raids",
      guildId: "guild-1",
      nowMs: Date.parse("2026-08-15T12:00:00.000Z"),
      selectedRaidSeasonStartTimeMs: Date.parse("2026-08-07T00:00:00.000Z"),
    });
    const clanA = result.rows.find((row) => row.clanTag === "2QG2C08UP");
    const clanB = result.rows.find((row) => row.clanTag === "2RVGJYLC0");

    expect(getSeasons).toHaveBeenCalledTimes(2);
    expect(result.selectedRaidSeasonStartTimeMs).toBe(Date.parse("2026-08-07T00:00:00.000Z"));
    expect(result.selectedRaidSeasonEndTimeMs).toBe(Date.parse("2026-08-10T00:00:00.000Z"));
    expect(result.latestRaidSeasonStartTimeMs).toBe(Date.parse("2026-08-14T00:00:00.000Z"));
    expect(clanA?.attacksCompleted).toBe(5);
    expect(clanA?.raidMedalEstimate?.defensiveMedals).toBe(123);
    expect(clanA?.raidIntelDefenderUpgrades).toBe(2393);
    expect(prismaMock.raidIntelDefenderProfile.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          guildId: "guild-1",
          defenderTag: { in: ["2QG2C08UR"] },
        },
      }),
    );
    expect(clanB?.attacksCompleted).toBeNull();
    expect(clanB?.raidMedalEstimate).toBeNull();
  });

  it("fails the overview clearly when every raid history request fails", async () => {
    const getSeasons = vi.fn().mockRejectedValue(new Error("upstream unavailable"));

    await expect(
      loadRaidDashboardOverviewForSourceWithQueueContext({
        cocService: { getClanCapitalRaidSeasons: getSeasons } as any,
        sourceMode: "custom",
        customClanTag: "2QG2C08UP",
        guildId: "guild-1",
      }),
    ).rejects.toMatchObject({
      name: "RaidDashboardDataUnavailableError",
      clanCount: 1,
      failedHistoryCount: 1,
    });
    expect(prismaMock.raidIntelDistrictLayoutMark.findMany).not.toHaveBeenCalled();
    expect(prismaMock.raidIntelDefenderProfile.findMany).not.toHaveBeenCalled();
  });

  it.each([
    { label: "401", error: { response: { status: 401 } }, code: "HTTP_401", category: "permission" },
    { label: "403", error: { response: { status: 403 } }, code: "HTTP_403", category: "permission" },
    { label: "429", error: { response: { status: 429 } }, code: "HTTP_429", category: "validation" },
    { label: "timeout", error: { code: "ETIMEDOUT" }, code: "ETIMEDOUT", category: "timeout" },
    {
      label: "invalid response",
      error: { code: "COC_INVALID_RESPONSE" },
      code: "COC_INVALID_RESPONSE",
      category: "validation",
    },
    { label: "unknown", error: new Error("upstream unavailable"), code: "INTERNAL_ERROR", category: "internal" },
  ])("keeps $label raid-history failures in the shared diagnostic taxonomy", async ({ error, code, category }) => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

    await expect(
      loadRaidDashboardOverviewForSourceWithQueueContext({
        cocService: {
          getClanCapitalRaidSeasons: vi.fn().mockRejectedValue(error),
        } as any,
        sourceMode: "custom",
        customClanTag: "2QG2C08UP",
        guildId: "guild-1",
      }),
    ).rejects.toMatchObject({ name: "RaidDashboardDataUnavailableError" });

    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining(`failure_codes=${code}`),
    );
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining(`failure_categories=${category}`),
    );
  });

  it("marks partial raid history failures unavailable without borrowing another clan's data", async () => {
    prismaMock.raidTrackedClan.findMany.mockResolvedValueOnce([
      {
        clanTag: "2QG2C08UP",
        name: "Available Source",
        upgrades: 2210,
        joinType: "open",
        createdAt: new Date("2026-05-01T00:00:00.000Z"),
        updatedAt: new Date("2026-05-08T11:00:00.000Z"),
      },
      {
        clanTag: "2RVGJYLC0",
        name: "Unavailable Source",
        upgrades: 2220,
        joinType: "open",
        createdAt: new Date("2026-05-02T00:00:00.000Z"),
        updatedAt: new Date("2026-05-08T11:00:00.000Z"),
      },
    ]);
    prismaMock.raidIntelDefenderProfile.findMany.mockResolvedValueOnce([
      { defenderTag: "2QG2C08UR", upgrades: 2393 },
    ]);
    const season = {
      startTime: "2026-05-08T00:00:00.000Z",
      endTime: "2026-05-11T00:00:00.000Z",
      state: "ongoing",
      attackLog: [
        { defender: { name: "Opponent", tag: "#2QG2C08UR" }, districts: [] },
      ],
      defenseLog: [],
    };
    const getSeasons = vi.fn(async (tag: string) => {
      if (tag === "#2QG2C08UP") return [season];
      throw new Error("history request failed");
    });

    const result = await loadRaidDashboardOverviewForSourceWithQueueContext({
      cocService: { getClanCapitalRaidSeasons: getSeasons } as any,
      sourceMode: "raids",
      guildId: "guild-1",
      nowMs: Date.parse("2026-05-08T12:00:00.000Z"),
    });
    const available = result.rows.find((row) => row.clanTag === "2QG2C08UP");
    const unavailable = result.rows.find((row) => row.clanTag === "2RVGJYLC0");
    const overview = buildRaidDashboardOverviewDescription(result.rows);

    expect(available?.raidIntelDefenderUpgrades).toBe(2393);
    expect(unavailable?.raidHistoryStatus).toBe("failed");
    expect(unavailable?.raidIntelDefenderUpgrades).toBeNull();
    expect(overview).toContain("🏘️ 2393 | defaults: 0 | —");
    expect(overview).toContain("⚠️ Raid data unavailable for the selected weekend.");
  });

  it("distinguishes genuine empty raid history from an upstream failure", async () => {
    const result = await loadRaidDashboardOverviewForSourceWithQueueContext({
      cocService: { getClanCapitalRaidSeasons: vi.fn().mockResolvedValue([]) } as any,
      sourceMode: "custom",
      customClanTag: "2QG2C08UP",
      guildId: "guild-1",
    });

    expect(result.rows[0]?.raidHistoryStatus).toBe("empty");
    expect(buildRaidDashboardOverviewDescription(result.rows)).toContain(
      "ℹ️ No Raid Weekend data available for the selected weekend.",
    );
  });

  it("keeps active selected-weekend hit-history persistence enabled", async () => {
    const activeSeason = {
      startTime: "2026-08-14T00:00:00.000Z",
      endTime: "2026-08-17T00:00:00.000Z",
      state: "ongoing",
      members: [{ attacks: 1 }],
      attackLog: [
        {
          defender: { name: "Active Defender", tag: "#2QG2C08UR" },
          districts: [
            {
              name: "Capital Peak",
              districtHallLevel: 5,
              attackCount: 1,
              destructionPercent: 42,
              stars: 1,
              attackLog: [
                {
                  attacker: { name: "Attacker", tag: "#PYPYQG2C" },
                  destructionPercent: 42,
                  stars: 1,
                  attackOrder: 1,
                },
              ],
            },
          ],
        },
      ],
      defenseLog: [],
    };
    const acquiredAt = new Date("2026-08-15T11:55:00.000Z");
    vi.setSystemTime(acquiredAt);
    const getSeasons = vi.fn(async (_tag: string, limit: number) => {
      expect(limit).toBe(RAID_DASHBOARD_HISTORY_LIMIT);
      return [activeSeason];
    });

    await loadRaidDashboardOverviewForSourceWithQueueContext({
      cocService: { getClanCapitalRaidSeasons: getSeasons } as any,
      sourceMode: "custom",
      customClanTag: "2QG2C08UP",
      guildId: "guild-1",
      nowMs: Date.parse("2026-08-15T12:00:00.000Z"),
      selectedRaidSeasonStartTimeMs: Date.parse("2026-08-14T00:00:00.000Z"),
    });

    expect(getSeasons).toHaveBeenCalledTimes(1);
    expect(prismaMock.raidDistrictHitHistory.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ create: expect.objectContaining({ observedAt: acquiredAt, firstSeenAt: acquiredAt }) }),
    );
  });

  it("captures final hit and loot evidence from an ended-season payload", async () => {
    const historicalSeason = {
      startTime: "2026-08-07T00:00:00.000Z",
      endTime: "2026-08-10T00:00:00.000Z",
      state: "completed",
      members: [{ tag: "#PYPYQ0R2", attacks: 1, capitalResourcesLooted: 1500 }],
      attackLog: [
        {
          defender: { name: "Historical Defender", tag: "#2QG2C08UR" },
          districts: [
            {
              name: "Capital Peak",
              districtHallLevel: 5,
              attackCount: 1,
              destructionPercent: 42,
              stars: 1,
              attackLog: [
                {
                  attacker: { name: "Attacker", tag: "#PYPYQG2C" },
                  destructionPercent: 42,
                  stars: 1,
                  attackOrder: 1,
                },
              ],
            },
          ],
        },
      ],
      defenseLog: [],
      defensiveReward: 0,
    };

    const acquiredAt = new Date("2026-08-15T10:30:00.000Z");
    vi.setSystemTime(acquiredAt);
    await loadRaidDashboardOverviewForSourceWithQueueContext({
      cocService: {
        getClanCapitalRaidSeasons: vi.fn(async () => [historicalSeason]),
      } as any,
      sourceMode: "custom",
      customClanTag: "2QG2C08UP",
      guildId: "guild-1",
      nowMs: Date.parse("2026-08-15T12:00:00.000Z"),
      selectedRaidSeasonStartTimeMs: Date.parse("2026-08-07T00:00:00.000Z"),
    });

    expect(prismaMock.raidDistrictHitHistory.upsert).toHaveBeenCalled();
    for (const call of prismaMock.raidDistrictHitHistory.upsert.mock.calls) {
      expect((call[0] as any).create.evidenceFinal).toBe(true);
      expect((call[0] as any).create).toMatchObject({ observedAt: acquiredAt, firstSeenAt: null });
    }
    expect(prismaMock.raidDistrictHitHistory.deleteMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ evidenceFinal: false }) }),
    );
    expect(prismaMock.raidMemberWeekendRecord.upsert).toHaveBeenCalled();
    for (const call of prismaMock.raidMemberWeekendRecord.upsert.mock.calls) {
      expect((call[0] as any).create.evidenceFinal).toBe(true);
    }
  });


  it("does not stamp a clock-ended but non-ended payload as final or persist its hits", async () => {
    const historicalSeason = {
      startTime: "2026-08-07T00:00:00.000Z",
      endTime: "2026-08-10T00:00:00.000Z",
      state: "ongoing",
      members: [{ tag: "#PYPYQ0R2", attacks: 1, capitalResourcesLooted: 1500 }],
      attackLog: [
        {
          defender: { name: "Historical Defender", tag: "#2QG2C08UR" },
          districts: [
            {
              name: "Capital Peak",
              districtHallLevel: 5,
              attackCount: 1,
              destructionPercent: 42,
              stars: 1,
              attackLog: [
                {
                  attacker: { name: "Attacker", tag: "#PYPYQG2C" },
                  destructionPercent: 42,
                  stars: 1,
                  attackOrder: 1,
                },
              ],
            },
          ],
        },
      ],
      defenseLog: [],
      defensiveReward: 0,
    };

    await loadRaidDashboardOverviewForSourceWithQueueContext({
      cocService: {
        getClanCapitalRaidSeasons: vi.fn(async () => [historicalSeason]),
      } as any,
      sourceMode: "custom",
      customClanTag: "2QG2C08UP",
      guildId: "guild-1",
      nowMs: Date.parse("2026-08-15T12:00:00.000Z"),
      selectedRaidSeasonStartTimeMs: Date.parse("2026-08-07T00:00:00.000Z"),
    });

    expect(prismaMock.raidDistrictHitHistory.upsert).not.toHaveBeenCalled();
    expect(prismaMock.raidDistrictHitHistory.deleteMany).not.toHaveBeenCalled();
    expect(prismaMock.raidMemberWeekendRecord.upsert).toHaveBeenCalled();
    for (const call of prismaMock.raidMemberWeekendRecord.upsert.mock.calls) {
      expect((call[0] as any).create.evidenceFinal).toBe(false);
    }
  });

  it("marks an active selected weekend with an unfinished final capital as ongoing", async () => {
    const activeSeason = {
      startTime: "2026-08-14T00:00:00.000Z",
      endTime: "2026-08-17T00:00:00.000Z",
      state: "ongoing",
      members: [{ attacks: 1 }],
      attackLog: [
        {
          defender: { name: "Active Defender", tag: "#2QG2C08UR" },
          districts: [
            {
              name: "Capital Peak",
              districtHallLevel: 5,
              attackCount: 1,
              destructionPercent: 42,
              stars: 1,
              attackLog: [
                {
                  attacker: { name: "Attacker", tag: "#PYPYQG2C" },
                  destructionPercent: 42,
                  stars: 1,
                  attackOrder: 1,
                },
              ],
            },
          ],
        },
      ],
      defenseLog: [],
    };

    const result = await loadRaidDashboardOverviewForSourceWithQueueContext({
      cocService: {
        getClanCapitalRaidSeasons: vi.fn(async () => [activeSeason]),
      } as any,
      sourceMode: "custom",
      customClanTag: "2QG2C08UP",
      nowMs: Date.parse("2026-08-15T12:00:00.000Z"),
      selectedRaidSeasonStartTimeMs: Date.parse("2026-08-14T00:00:00.000Z"),
    });

    expect(result.rows[0]?.hasOngoingRaid).toBe(true);
  });

  it("does not mark an unfinished final capital as ongoing in historical overview", async () => {
    const historicalSeason = {
      startTime: "2026-08-07T00:00:00.000Z",
      endTime: "2026-08-10T00:00:00.000Z",
      state: "completed",
      members: [{ attacks: 1 }],
      attackLog: [
        {
          defender: { name: "Historical Defender", tag: "#2QG2C08UR" },
          districts: [
            {
              name: "Capital Peak",
              districtHallLevel: 5,
              attackCount: 1,
              destructionPercent: 42,
              stars: 1,
              attackLog: [
                {
                  attacker: { name: "Attacker", tag: "#PYPYQG2C" },
                  destructionPercent: 42,
                  stars: 1,
                  attackOrder: 1,
                },
              ],
            },
          ],
        },
      ],
      defenseLog: [],
    };

    const result = await loadRaidDashboardOverviewForSourceWithQueueContext({
      cocService: {
        getClanCapitalRaidSeasons: vi.fn(async () => [historicalSeason]),
      } as any,
      sourceMode: "custom",
      customClanTag: "2QG2C08UP",
      nowMs: Date.parse("2026-08-15T12:00:00.000Z"),
      selectedRaidSeasonStartTimeMs: Date.parse("2026-08-07T00:00:00.000Z"),
    });
    const overview = buildRaidDashboardOverviewDescription(result.rows);

    expect(result.rows[0]?.hasOngoingRaid).toBe(false);
    expect(overview).not.toContain("⚔️");
  });

  it("loads historical detail from the exact requested weekend and preserves defender attack counts", async () => {
    const newerSeason = {
      startTime: "2026-08-14T00:00:00.000Z",
      endTime: "2026-08-17T00:00:00.000Z",
      state: "completed",
      members: [{ attacks: 9 }],
      attackLog: [
        {
          defender: { name: "Newer Defender", tag: "#NEW" },
          attackCount: 9,
          districts: [],
        },
      ],
      defenseLog: [],
    };
    const historicalSeason = {
      startTime: "2026-08-07T00:00:00.000Z",
      endTime: "2026-08-10T00:00:00.000Z",
      state: "completed",
      members: [{ attacks: 5 }],
      attackLog: [
        {
        defender: { name: "Historical Defender", tag: "#2QG2C08UR" },
          attackCount: 5,
          districts: [],
        },
      ],
      defenseLog: [],
    };
    const getSeasons = vi.fn(async (_tag: string, limit: number) => {
      expect(limit).toBe(RAID_DASHBOARD_HISTORY_LIMIT);
      return [newerSeason, historicalSeason];
    });

    const detail = await loadRaidDashboardSeasonDetailWithQueueContext({
      cocService: { getClanCapitalRaidSeasons: getSeasons } as any,
      clanTag: "2QG2C08UP",
      source: "raids:overview:detail",
      raidSeasonStartTimeMs: Date.parse("2026-08-07T00:00:00.000Z"),
    });
    const description = buildRaidDashboardSingleClanDescription(
      {
        clanTag: "2QG2C08UP",
        clanName: "Alpha Raid",
        attacksCompleted: 5,
        attacksMax: 6,
        raidsCompleted: 1,
      } as any,
      detail,
    );

    expect(getSeasons).toHaveBeenCalledTimes(1);
    expect(detail?.activeSeason?.startTime).toBe(historicalSeason.startTime);
    expect(detail?.attackSections[0]?.defenderTag).toBe("2QG2C08UR");
    expect(detail?.attackSections[0]?.attackCount).toBe(5);
    expect(description).toContain("### [Historical Defender]");
    expect(description).toContain("`#2QG2C08UR` | 5🗡");
    expect(description).not.toContain("Newer Defender");
  });

  it("computes raids completed and renders attack and defense detail sections for a selected clan", async () => {
    prismaMock.raidTrackedClan.findMany.mockResolvedValueOnce([
      {
        clanTag: "2QG2C08UP",
        name: "Alpha Raid",
        upgrades: 2210,
        joinType: "open",
        createdAt: new Date("2026-05-01T00:00:00.000Z"),
        updatedAt: new Date("2026-05-08T11:00:00.000Z"),
      },
    ]);

    const activeSeason = {
      startTime: "2026-05-08T00:00:00.000Z",
      endTime: "2026-05-11T00:00:00.000Z",
      members: [{ attacks: 6 }, { attacks: 5 }],
      attackLog: [
        {
          defender: { name: "Defender One", tag: "#2QG2C08UQ" },
          districtCount: 2,
          districtsDestroyed: 2,
          districts: [
            {
              name: "Capital Hall",
              districtHallLevel: 5,
              attackCount: 3,
              destructionPercent: 100,
              stars: 3,
            },
            {
              name: "Wizard Valley",
              districtHallLevel: 4,
              attackCount: 2,
              destructionPercent: 100,
              stars: 3,
            },
          ],
        },
      ],
      defenseLog: [
        {
          attacker: { name: "Enemy Clan", tag: "#2QG2C08UR" },
          attackCount: 30,
          districtCount: 2,
          districtsDestroyed: 1,
          districts: [
            {
              name: "Capital Hall",
              districtHallLevel: 5,
              destructionPercent: 100,
              stars: 3,
            },
            {
              name: "Barbarian Camp",
              districtHallLevel: 4,
              destructionPercent: 50,
              stars: 1,
            },
          ],
        },
      ],
      raidsCompleted: null,
    };

    const cocService = {
      getClanCapitalRaidSeasons: vi.fn(async (tag: string) => {
        expect(tag).toBe("#2QG2C08UP");
        return [activeSeason];
      }),
      getClan: vi.fn(async (tag: string) => {
        expect(tag).toBe("#2QG2C08UR");
        return {
          type: "open",
          requiredTownhallLevel: 16,
          requiredVersusTrophies: 2600,
          requiredTrophies: 5000,
        };
      }),
    };

    const rows = await listRaidDashboardRows({ cocService: cocService as any });
    expect(rows[0]?.raidsCompleted).toBe(1);
    expect(rows[0]?.openDefenseSections).toHaveLength(1);
    expect(rows[0]?.openDefenseSections?.[0]?.joinType).toBe("open");

    const detail = await loadRaidDashboardSeasonDetailWithQueueContext({
      cocService: cocService as any,
      clanTag: "2QG2C08UP",
      source: "raids:overview:detail",
    });

    expect(cocQueueMock.runWithCoCQueueContext).toHaveBeenCalledWith(
      expect.objectContaining({
        priority: "interactive",
        source: "raids:overview:detail",
      }),
      expect.any(Function),
    );
    expect(detail?.activeSeason).not.toBeNull();
    expect(detail?.attackSections).toHaveLength(1);
    expect(detail?.defenseSections).toHaveLength(1);
    expect(detail?.defenseSections[0]?.joinType).toBe("open");
    expect(detail?.defenseSections[0]?.joinRequirements).toEqual({
      requiredTownHall: 16,
      requiredTrophies: 5000,
      requiredBuilderBaseTrophies: 2600,
    });
    expect(detail?.defenseSections[0]?.districtsRemaining).toBe(1);
    expect(cocService.getClan).toHaveBeenCalledTimes(2);

    const description = buildRaidDashboardSingleClanDescription(rows[0]!, detail);
    expect(description).toContain("## Raid Clan");
    expect(description).toContain("Raids completed: 1");
    expect(description).toContain("## Attacking");
    expect(description).toContain("### [Defender One]");
    expect(description).toContain("Capital Hall DH5 — 3 attacks");
    expect(description).toContain("Wizard Valley DH4 — 2 attacks");
    expect(description).toContain("## Defending");
    expect(description).toContain("[Enemy Clan](<https://link.clashofclans.com/en/?action=OpenClanProfile&tag=2QG2C08UR>)");
    expect(description).toContain("`#2QG2C08UR`");
    expect(description).toContain("30 attacks used");
    expect(description).toContain("1 district remaining");
    expect(description).toContain("Requirements: TH16, Builder Base: 2600+ trophies, Ranked: 5000+ trophies");
    const overview = buildRaidDashboardOverviewDescription(rows);
    const enemyLine = overview.split("\n").find((line) => line.includes("[Enemy Clan]"));
    expect(enemyLine).toBeDefined();
    expect(enemyLine).toMatch(/\[Enemy Clan\]/);
    expect(enemyLine).toContain("`#2QG2C08UR`");
    expect(enemyLine).toContain("— 1 districts remaining");
    expect(enemyLine?.startsWith("- 🛡️ [Enemy Clan]")).toBe(true);
    expect(enemyLine?.startsWith("  -")).toBe(false);
  });

  it("omits completed open-attacker rows and hides missing counts in overview", () => {
    const rows = [
      {
        clanTag: "2QG2C08UP",
        clanName: "Alpha Raid",
        upgrades: 2210,
        joinType: "open",
        createdAt: new Date("2026-05-01T00:00:00.000Z"),
        updatedAt: new Date("2026-05-08T11:00:00.000Z"),
        attacksCompleted: null,
        attacksMax: null,
        raidsCompleted: null,
        maxDefenseAttacksUsed: null,
        openDefenseSections: [
          {
            attackerName: "Completed Clan",
            attackerTag: "#DONE",
            joinType: "open",
            joinRequirements: null,
            districtsRemaining: 0,
          },
          {
            attackerName: "Pending Clan",
            attackerTag: "#2PQQQ",
            joinType: "open",
            joinRequirements: null,
            districtsRemaining: null,
          },
        ],
      },
    ] as any;

    const overview = buildRaidDashboardOverviewDescription(rows);
    expect(overview).toContain("[Alpha Raid]");
    const pendingLine = overview.split("\n").find((line) => line.includes("[Pending Clan]"));
    expect(pendingLine).toBeDefined();
    expect(pendingLine).toContain("[Pending Clan]");
    expect(pendingLine).toContain("`#2PQQQ`");
    expect(pendingLine).not.toContain("districts remaining");
    expect(pendingLine?.startsWith("- 🛡️ [Pending Clan]")).toBe(true);
    expect(pendingLine?.startsWith("  -")).toBe(false);
    expect(overview).not.toContain("  -");
    expect(overview).not.toContain("Completed Clan");
    expect(overview).not.toContain("#DONE");
    expect(overview).not.toContain("0 districts remaining");
    expect(overview).not.toContain("districts remaining");
    expect(overview).not.toContain("Attacks:");
    expect(overview).not.toContain("attacks used");
    expect(overview).not.toContain("Raids completed:");
  });

  it("maps versus trophies to builder base requirements without mixing ranked trophies", async () => {
    const metadata = normalizeRaidClanJoinRequirements({
      requiredVersusTrophies: 2600,
    } as any);
    expect(metadata).toEqual({
      requiredTownHall: null,
      requiredTrophies: null,
      requiredBuilderBaseTrophies: 2600,
    });

    const section = {
      joinType: "open",
      joinRequirements: metadata,
      attackerName: "Enemy Clan",
      attackerTag: "#2C0",
      districtsRemaining: 1,
      districts: [],
    } as any;

    const text = buildRaidDashboardSingleClanDescription(
      {
        clanTag: "2QG2C08UP",
        clanName: "Alpha Raid",
        upgrades: 2210,
        joinType: "open",
        createdAt: new Date("2026-05-01T00:00:00.000Z"),
        updatedAt: new Date("2026-05-08T11:00:00.000Z"),
        attacksCompleted: 13,
        attacksMax: 18,
        raidsCompleted: 1,
      } as any,
      {
        activeSeason: { state: "ongoing" },
        attackSections: [],
        defenseSections: [section],
        raidsCompleted: 1,
      } as any,
    );

    expect(text).toContain("Requirements: Builder Base: 2600+ trophies");
    expect(text).not.toContain("Ranked: 2600+ trophies");
  });

  it("renders ranked trophy requirements separately from builder base requirements", async () => {
    const metadata = normalizeRaidClanJoinRequirements({
      requiredTrophies: 5000,
    } as any);
    expect(metadata).toEqual({
      requiredTownHall: null,
      requiredTrophies: 5000,
      requiredBuilderBaseTrophies: null,
    });

    const text = buildRaidDashboardSingleClanDescription(
      {
        clanTag: "2QG2C08UP",
        clanName: "Alpha Raid",
        upgrades: 2210,
        joinType: "open",
        createdAt: new Date("2026-05-01T00:00:00.000Z"),
        updatedAt: new Date("2026-05-08T11:00:00.000Z"),
        attacksCompleted: 13,
        attacksMax: 18,
        raidsCompleted: 1,
      } as any,
      {
        activeSeason: { state: "ongoing" },
        attackSections: [],
        defenseSections: [
          {
            attackerName: "Enemy Clan",
            attackerTag: "#2C1",
            joinType: "open",
            joinRequirements: metadata,
            districtsRemaining: 1,
            districts: [],
          },
        ],
        raidsCompleted: 1,
      } as any,
    );

    expect(text).toContain("Requirements: Ranked: 5000+ trophies");
    expect(text).not.toContain("Builder Base: 5000+ trophies");
  });

  it("renders no requirements text when open attacker metadata has no usable fields", async () => {
    const metadata = normalizeRaidClanJoinRequirements({} as any);
    expect(metadata).toEqual({
      requiredTownHall: null,
      requiredTrophies: null,
      requiredBuilderBaseTrophies: null,
    });

    const text = buildRaidDashboardSingleClanDescription(
      {
        clanTag: "2QG2C08UP",
        clanName: "Alpha Raid",
        upgrades: 2210,
        joinType: "open",
        createdAt: new Date("2026-05-01T00:00:00.000Z"),
        updatedAt: new Date("2026-05-08T11:00:00.000Z"),
        attacksCompleted: 13,
        attacksMax: 18,
        raidsCompleted: 1,
      } as any,
      {
        activeSeason: { state: "ongoing" },
        attackSections: [],
        defenseSections: [
          {
            attackerName: "Enemy Clan",
            attackerTag: "#2C2",
            joinType: "open",
            joinRequirements: metadata,
            districtsRemaining: 1,
            districts: [],
          },
        ],
        raidsCompleted: 1,
      } as any,
    );

    expect(text).toContain("Requirements: —");
  });

  it("omits open attacker metadata when the live clan lookup fails", async () => {
    prismaMock.raidTrackedClan.findMany.mockResolvedValueOnce([
      {
        clanTag: "2QG2C08UP",
        name: "Alpha Raid",
        upgrades: 2210,
        joinType: "open",
        createdAt: new Date("2026-05-01T00:00:00.000Z"),
        updatedAt: new Date("2026-05-08T11:00:00.000Z"),
      },
    ]);

    const activeSeason = {
      startTime: "2026-05-08T00:00:00.000Z",
      endTime: "2026-05-11T00:00:00.000Z",
      members: [{ attacks: 6 }, { attacks: 5 }],
      attackLog: [],
      defenseLog: [
        {
          attacker: { name: "Enemy Clan", tag: "#2QG2C08UR" },
          districtCount: 2,
          districtsDestroyed: 1,
          districts: [
            {
              name: "Capital Hall",
              districtHallLevel: 5,
              destructionPercent: 100,
              stars: 3,
            },
            {
              name: "Barbarian Camp",
              districtHallLevel: 4,
              destructionPercent: 50,
              stars: 1,
            },
          ],
        },
      ],
      raidsCompleted: null,
    };

    const cocService = {
      getClanCapitalRaidSeasons: vi.fn(async () => [activeSeason]),
      getClan: vi.fn(async () => {
        throw new Error("boom");
      }),
    };

    const rows = await listRaidDashboardRows({ cocService: cocService as any });
    expect(rows[0]?.openDefenseSections).toHaveLength(0);

    const detail = await loadRaidDashboardSeasonDetailWithQueueContext({
      cocService: cocService as any,
      clanTag: "2QG2C08UP",
      source: "raids:overview:detail",
    });

    expect(detail?.defenseSections[0]?.joinType).toBeNull();
    const description = buildRaidDashboardSingleClanDescription(rows[0]!, detail);
    expect(description).toContain("[Enemy Clan]");
    expect(description).toContain("attacks used: —");
    expect(description).toContain("1 district remaining");
    expect(description).not.toContain("Requirements:");
    expect(buildRaidDashboardOverviewDescription(rows)).not.toContain("Enemy Clan");
  });

  it("renders defense attack counts and binary join emojis in drilldown without changing overview shields", async () => {
    prismaMock.raidTrackedClan.findMany.mockResolvedValueOnce([
      {
        clanTag: "2QG2C08UP",
        name: "Alpha Raid",
        upgrades: 2210,
        joinType: "open",
        createdAt: new Date("2026-05-01T00:00:00.000Z"),
        updatedAt: new Date("2026-05-08T11:00:00.000Z"),
      },
    ]);

    const activeSeason = {
      startTime: "2026-05-08T00:00:00.000Z",
      endTime: "2026-05-11T00:00:00.000Z",
      members: [{ attacks: 6 }, { attacks: 5 }],
      attackLog: [],
      defenseLog: [
        {
          attacker: { name: "QAZAQ TITANS", tag: "#OPEN" },
          attackCount: 30,
          districtCount: 5,
          districtsDestroyed: 5,
          districts: [
            {
              name: "Capital Hall",
              districtHallLevel: 5,
              attackCount: 30,
              destructionPercent: 100,
              stars: 3,
            },
          ],
        },
        {
          attacker: { name: "Moon Wolves", tag: "#CLOSED" },
          attacks: 1,
          districtCount: 1,
          districtsDestroyed: 0,
          districts: [
            {
              name: "Wizard Valley",
              districtHallLevel: 4,
              attackCount: 1,
              destructionPercent: 100,
              stars: 3,
            },
          ],
        },
        {
          attacker: { name: "River Raiders", tag: "#INVITE" },
          attacksUsed: 2,
          districtCount: 4,
          districtsDestroyed: 2,
          districts: [
            {
              name: "Barbarian Camp",
              districtHallLevel: 5,
              attackCount: 1,
              destructionPercent: 100,
              stars: 3,
            },
            {
              name: "Goblin Mines",
              districtHallLevel: 4,
              attacks: 2,
              destructionPercent: 50,
              stars: 1,
            },
          ],
        },
        {
          attacker: { name: "District Sum", tag: "#SUM" },
          districtCount: 3,
          districtsDestroyed: 2,
          districts: [
            {
              name: "Capital Peak",
              districtHallLevel: 10,
              attackCount: 1,
              destructionPercent: 100,
              stars: 3,
            },
            {
              name: "Skeleton Park",
              districtHallLevel: 4,
              attacks: 2,
              destructionPercent: 50,
              stars: 1,
            },
          ],
        },
        {
          attacker: { name: "Zero Districts", tag: "#ZERO" },
          attackCount: 0,
          districtCount: 0,
          districtsDestroyed: 0,
          districts: [],
        },
        {
          attacker: { name: "Unknown Name", tag: "#TAG4" },
          districtCount: null,
          districtsDestroyed: null,
          districts: [
            {
              name: "Dragon Cliffs",
              districtHallLevel: 5,
              destructionPercent: null,
              stars: null,
            },
          ],
        },
      ],
      raidsCompleted: null,
    };

    const cocService = {
      getClanCapitalRaidSeasons: vi.fn(async () => [activeSeason]),
      getClan: vi.fn(async (tag: string) => {
        if (tag === "#OPEN") {
          return {
            type: "open",
            requiredTownhallLevel: 16,
            requiredBuilderBaseTrophies: 2600,
            requiredTrophies: 5000,
          };
        }
        if (tag === "#CLOSED") {
          return { type: "closed" };
        }
        if (tag === "#INVITE") {
          return { type: "inviteOnly" };
        }
        return { type: "mystery" };
      }),
    };

    const rows = await listRaidDashboardRows({ cocService: cocService as any, guildId: "guild-1" });
    const detail = {
      activeSeason: { state: "ongoing" } as any,
      attackSections: [],
      defenseSections: [
        {
          attackerName: "QAZAQ TITANS",
          attackerTag: "#OPEN",
          joinType: "open",
          joinRequirements: {
            requiredTownHall: 16,
            requiredTrophies: 5000,
            requiredBuilderBaseTrophies: 2600,
          },
          attacksUsed: 30,
          districtsRemaining: 0,
        },
        {
          attackerName: "Moon Wolves",
          attackerTag: "#CLOSED",
          joinType: null,
          joinRequirements: null,
          attacksUsed: 1,
          districtsRemaining: 1,
        },
        {
          attackerName: "River Raiders",
          attackerTag: "#INVITE",
          joinType: null,
          joinRequirements: null,
          attacksUsed: 2,
          districtsRemaining: 2,
        },
        {
          attackerName: "District Sum",
          attackerTag: "#SUM",
          joinType: null,
          joinRequirements: null,
          attacksUsed: 3,
          districtsRemaining: 1,
        },
        {
          attackerName: "Zero Districts",
          attackerTag: "#ZERO",
          joinType: null,
          joinRequirements: null,
          attacksUsed: 0,
          districtsRemaining: 0,
        },
        {
          attackerName: "Unknown Name",
          attackerTag: "#TAG4",
          joinType: null,
          joinRequirements: null,
          attacksUsed: null,
          districtsRemaining: null,
        },
      ],
      raidsCompleted: null,
    } as any;
    const description = buildRaidDashboardSingleClanDescription(rows[0]!, detail);

    expect(description).toContain("QAZAQ TITANS");
    expect(description).toContain("30 attacks used");
    expect(description).toContain("0 districts remaining");
    expect(description).toContain("Requirements: TH16, Builder Base: 2600+ trophies, Ranked: 5000+ trophies");
    expect(description).toContain("Moon Wolves");
    expect(description).toContain("1 attack used");
    expect(description).toContain("1 district remaining");
    expect(description).toContain("River Raiders");
    expect(description).toContain("2 attacks used");
    expect(description).toContain("2 districts remaining");
    expect(description).toContain("District Sum");
    expect(description).toContain("3 attacks used");
    expect(description).toContain("1 district remaining");
    expect(description).toContain("Zero Districts");
    expect(description).toContain("0 attacks used");
    expect(description).toContain("0 districts remaining");
    expect(description).toContain("Unknown Name");
    expect(description).toContain("attacks used: —");
    expect(description).toContain("districts remaining: —");
    const reqIndex = description.indexOf("Requirements: TH16, Builder Base: 2600+ trophies, Ranked: 5000+ trophies");
    const summaryIndex = description.indexOf("30 attacks used");
    expect(reqIndex).toBeGreaterThan(summaryIndex);

    const overview = buildRaidDashboardOverviewDescription(rows);
    expect(overview).not.toContain("QAZAQ TITANS");
    expect(overview).not.toContain("attacks used");
    expect(overview).not.toContain("Zero Districts");
    expect(overview).not.toContain("0 districts remaining");
  });

  it("derives defense districts remaining from aggregate fields when available", async () => {
    prismaMock.raidTrackedClan.findMany.mockResolvedValueOnce([
      {
        clanTag: "2QG2C08UP",
        name: "Alpha Raid",
        upgrades: 2210,
        joinType: "open",
        createdAt: new Date("2026-05-01T00:00:00.000Z"),
        updatedAt: new Date("2026-05-08T11:00:00.000Z"),
      },
    ]);

    const activeSeason = {
      startTime: "2026-05-08T00:00:00.000Z",
      endTime: "2026-05-11T00:00:00.000Z",
      members: [{ attacks: 6 }, { attacks: 5 }],
      attackLog: [],
      defenseLog: [
        {
          attacker: { name: "Enemy Clan", tag: "#2QG2C08UR" },
          districtCount: 7,
          districtsDestroyed: 4,
          districts: [
            {
              name: "Capital Hall",
              districtHallLevel: 5,
              destructionPercent: 100,
              stars: 3,
            },
            {
              name: "Wizard Valley",
              districtHallLevel: 4,
              destructionPercent: null,
              stars: null,
            },
          ],
        },
      ],
      raidsCompleted: null,
    };

    const cocService = {
      getClanCapitalRaidSeasons: vi.fn(async () => [activeSeason]),
      getClan: vi.fn(async () => ({ type: "open" })),
    };

    const rows = await listRaidDashboardRows({ cocService: cocService as any });
    const detail = await loadRaidDashboardSeasonDetailWithQueueContext({
      cocService: cocService as any,
      clanTag: "2QG2C08UP",
      source: "raids:overview:detail",
    });

    expect(detail?.defenseSections[0]?.districtsRemaining).toBe(3);
    const description = buildRaidDashboardSingleClanDescription(rows[0]!, detail);
    expect(description).toContain("3 districts remaining");
  });

  it("loads raid intel details through a queue context wrapper and renders defender districts", async () => {
    const activeSeason = {
      startTime: "2026-05-08T00:00:00.000Z",
      endTime: "2026-05-11T00:00:00.000Z",
      members: [{ attacks: 6 }, { attacks: 5 }],
      attackLog: [
        {
          defender: { name: "Defender One", tag: "#2QG2C08UQ" },
          districtCount: 2,
          districtsDestroyed: 2,
          districts: [
            {
              name: "Capital Hall",
              districtHallLevel: 5,
              attackCount: 3,
              destructionPercent: 100,
              stars: 3,
            },
            {
              name: "Wizard Valley",
              districtHallLevel: 4,
              attackCount: 2,
              destructionPercent: 100,
              stars: 3,
            },
          ],
        },
      ],
      defenseLog: [],
      raidsCompleted: null,
    };

    const cocService = {
      getClanCapitalRaidSeasons: vi.fn(async (tag: string) => {
        expect(cocQueueMock.state.active).toBe(true);
        expect(tag).toBe("#2QG2C08UP");
        return [activeSeason];
      }),
    };

    const detail = await loadRaidIntelSeasonDetailWithQueueContext({
      cocService: cocService as any,
      clanTag: "2QG2C08UP",
      source: "raids:intel",
    });

    expect(cocQueueMock.runWithCoCQueueContext).toHaveBeenCalledWith(
      expect.objectContaining({
        priority: "interactive",
        source: "raids:intel",
      }),
      expect.any(Function),
    );
    expect(detail.activeSeason).not.toBeNull();
    expect(detail.defenders).toHaveLength(1);
    expect(detail.defenders[0]?.districts).toHaveLength(2);

    const upgradedDetail = applyRaidIntelDefenderUpgrades(detail, new Map([["2QG2C08UQ", 1444]]));

    const description = buildRaidIntelDescription({
      trackedClan: {
        clanTag: "2QG2C08UP",
        clanName: "Alpha Raid",
        upgrades: 2210,
        joinType: "open",
        createdAt: new Date("2026-05-01T00:00:00.000Z"),
        updatedAt: new Date("2026-05-08T11:00:00.000Z"),
      } as any,
      detail: upgradedDetail,
    });

    expect(description).toContain("## Raid Intel");
    expect(description).toContain("Tracked clan: [Alpha Raid]");
    expect(description).toContain("`#2QG2C08UP`");
    expect(description.split("\n").find((line) => line.startsWith("Tracked clan:"))).toBe(
      "Tracked clan: [Alpha Raid](<https://link.clashofclans.com/en/?action=OpenClanProfile&tag=2QG2C08UP>) `#2QG2C08UP`",
    );
    expect(description).toContain("Raid weekend: Active");
    expect(description).toContain("### [Defender One](<https://link.clashofclans.com/en/?action=OpenClanProfile&tag=2QG2C08UQ>)");
    expect(description).toContain("`#2QG2C08UQ` |");
    expect(description).toContain("Capital Hall DH5 \u2014 Grade: Unmarked");
    expect(description).toContain("Wizard Valley DH4 \u2014 Grade: Unmarked");
  });

  it("renders a clean empty intel message when no active raid weekend data is available", async () => {
    const cocService = {
      getClanCapitalRaidSeasons: vi.fn(async () => []),
    };

    const detail = await loadRaidIntelSeasonDetailWithQueueContext({
      cocService: cocService as any,
      clanTag: "2QG2C08UP",
      source: "raids:intel",
    });

    expect(detail.activeSeason).toBeNull();
    const description = buildRaidIntelDescription({
      trackedClan: {
        clanTag: "2QG2C08UP",
        clanName: "Alpha Raid",
        upgrades: 2210,
        joinType: "open",
        createdAt: new Date("2026-05-01T00:00:00.000Z"),
        updatedAt: new Date("2026-05-08T11:00:00.000Z"),
      } as any,
      detail,
    });
    expect(description).toBe("No active raid weekend data available.");
  });

  it("renders a clean no-defender message when the active raid season has no attack log", async () => {
    const activeSeason = {
      startTime: "2026-05-08T00:00:00.000Z",
      endTime: "2026-05-11T00:00:00.000Z",
      members: [{ attacks: 6 }, { attacks: 5 }],
      attackLog: [],
      defenseLog: [],
      raidsCompleted: null,
    };

    const cocService = {
      getClanCapitalRaidSeasons: vi.fn(async () => [activeSeason]),
    };

    const detail = await loadRaidIntelSeasonDetailWithQueueContext({
      cocService: cocService as any,
      clanTag: "2QG2C08UP",
      source: "raids:intel",
    });

    const description = buildRaidIntelDescription({
      trackedClan: {
        clanTag: "2QG2C08UP",
        clanName: "Alpha Raid",
        upgrades: 2210,
        joinType: "open",
        createdAt: new Date("2026-05-01T00:00:00.000Z"),
        updatedAt: new Date("2026-05-08T11:00:00.000Z"),
      } as any,
      detail,
    });

    expect(description).toContain("Raid weekend: Active");
    expect(description).toContain("No defender intel available yet.");
    expect(description.split("\n").find((line) => line.startsWith("Tracked clan:"))).toBe(
      "Tracked clan: [Alpha Raid](<https://link.clashofclans.com/en/?action=OpenClanProfile&tag=2QG2C08UP>) `#2QG2C08UP`",
    );
  });

  it("renders a clean empty message when no active raid weekend data is available", async () => {
    const row = {
      clanTag: "2QG2C08UP",
      clanName: "Alpha Raid",
      upgrades: 2210,
      joinType: "open",
      createdAt: new Date("2026-05-01T00:00:00.000Z"),
      updatedAt: new Date("2026-05-08T11:00:00.000Z"),
      attacksCompleted: null,
      attacksMax: null,
      raidsCompleted: null,
    } as any;

    const description = buildRaidDashboardSingleClanDescription(row, {
      activeSeason: null,
      attackSections: [],
      defenseSections: [],
      raidsCompleted: null,
    });

    expect(description).toBe("No Raid Weekend data available for this clan for the selected weekend.");
    expect(description).not.toContain("No attack log available yet.");
    expect(description).not.toContain("No defense log available yet.");
  });

  it("renders a no-attack-log section when the active raid season has no attack sections", () => {
    const row = {
      clanTag: "2QG2C08UP",
      clanName: "Alpha Raid",
      upgrades: 2210,
      joinType: "open",
      createdAt: new Date("2026-05-01T00:00:00.000Z"),
      updatedAt: new Date("2026-05-08T11:00:00.000Z"),
      attacksCompleted: 11,
      attacksMax: 12,
      raidsCompleted: 1,
    } as any;

    const description = buildRaidDashboardSingleClanDescription(row, {
      activeSeason: { state: "ongoing" } as any,
      attackSections: [],
      defenseSections: [
        {
          attackerName: "Enemy Clan",
          attackerTag: "#ENEMY",
          joinType: "open",
          districtsRemaining: 3,
        },
      ],
      raidsCompleted: 1,
    });

    expect(description).toContain("## Attacking");
    expect(description).toContain("No attack log available yet.");
  });

  it("renders a no-defense-log section when the active raid season has no defense sections", () => {
    const row = {
      clanTag: "2QG2C08UP",
      clanName: "Alpha Raid",
      upgrades: 2210,
      joinType: "open",
      createdAt: new Date("2026-05-01T00:00:00.000Z"),
      updatedAt: new Date("2026-05-08T11:00:00.000Z"),
      attacksCompleted: 11,
      attacksMax: 12,
      raidsCompleted: 1,
    } as any;

    const description = buildRaidDashboardSingleClanDescription(row, {
      activeSeason: { state: "ongoing" } as any,
      attackSections: [
        {
          defenderName: "Defender One",
          defenderTag: "#2QG2C08UR",
          districts: [
            {
              name: "Capital Hall",
              districtHallLevel: 5,
              attackCount: 3,
              destructionPercent: 100,
              stars: 3,
            },
          ],
        },
      ],
      defenseSections: [],
      raidsCompleted: 1,
    });

    expect(description).toContain("## Defending");
    expect(description).toContain("No defense log available yet.");
  });

  it("truncates long raid detail descriptions gracefully", () => {
    const row = {
      clanTag: "2QG2C08UP",
      clanName: "Alpha Raid",
      upgrades: 2210,
      joinType: "open",
      createdAt: new Date("2026-05-01T00:00:00.000Z"),
      updatedAt: new Date("2026-05-08T11:00:00.000Z"),
      attacksCompleted: 11,
      attacksMax: 12,
      raidsCompleted: 3,
    } as any;

    const detail = {
      activeSeason: { state: "active" },
      attackSections: Array.from({ length: 20 }, (_, sectionIndex) => ({
        defenderName: `Defender ${sectionIndex + 1}`,
        defenderTag: `#DEF${sectionIndex + 1}`,
        districts: Array.from({ length: 12 }, (_, districtIndex) => ({
          name: `District ${districtIndex + 1}`,
          districtHallLevel: 5,
          attackCount: 3,
          destructionPercent: 100,
          stars: 3,
        })),
      })),
      defenseSections: Array.from({ length: 20 }, (_, sectionIndex) => ({
        attackerName: `Enemy ${sectionIndex + 1}`,
        attackerTag: `#ENEMY${sectionIndex + 1}`,
        joinType: "open",
        districtsRemaining: 0,
      })),
      raidsCompleted: 3,
    } as any;

    const description = buildRaidDashboardSingleClanDescription(row, detail);
    expect(description.length).toBeLessThanOrEqual(4096);
    expect(description).toContain("…and ");
    expect(description).toContain("not shown.");
  });

  it("falls back to dash counts when no active raid season is available", async () => {
    prismaMock.raidTrackedClan.findMany.mockResolvedValueOnce([
      {
        clanTag: "2QG2C08UP",
        name: "Alpha Raid",
        upgrades: 2210,
        joinType: "open",
        createdAt: new Date("2026-05-01T00:00:00.000Z"),
        updatedAt: new Date("2026-05-08T11:00:00.000Z"),
      },
    ]);

    const cocService = {
      getClanCapitalRaidSeasons: vi.fn(async () => []),
    };

    const rows = await listRaidDashboardRows({ cocService: cocService as any });
    expect(rows[0]?.attacksCompleted).toBeNull();
    expect(rows[0]?.attacksMax).toBeNull();
    expect(buildRaidDashboardOverviewDescription(rows)).not.toContain("Attacks:");
    expect(buildRaidDashboardOverviewDescription(rows)).not.toContain("Raids completed:");
  });

  it("keeps dropdown order aligned with the sorted overview when no clan is selected", () => {
    const validSuffixes = "PYLQGRJCUV0289";
    const rows = Array.from({ length: 27 }, (_, index) => ({
      clanTag: `2QG2C08U${validSuffixes[index % validSuffixes.length]}${
        validSuffixes[Math.floor(index / validSuffixes.length)] ?? ""
      }`,
      clanName: `Clan ${index + 1}`,
      upgrades: index + 100,
      joinType: index % 2 === 0 ? "open" : "closed",
      createdAt: new Date("2026-05-01T00:00:00.000Z"),
      updatedAt: new Date("2026-05-08T11:00:00.000Z"),
      attacksCompleted: null,
      attacksMax: null,
      hasOngoingRaid: false,
      raidsCompleted: null,
    })) as any;

    const choices = buildRaidDashboardSelectChoices(rows, null);
    expect(choices).toHaveLength(25);
    expect(choices.map((choice) => choice.value)).toEqual(rows.slice(0, 25).map((row) => row.clanTag));
    expect(choices.every((choice) => choice.selected === false)).toBe(true);
  });

  it("keeps the selected clan marked as default when it is already within the first 25", () => {
    const validSuffixes = "PYLQGRJCUV0289";
    const rows = Array.from({ length: 27 }, (_, index) => ({
      clanTag: `2QG2C08U${validSuffixes[index % validSuffixes.length]}${
        validSuffixes[Math.floor(index / validSuffixes.length)] ?? ""
      }`,
      clanName: `Clan ${index + 1}`,
      upgrades: index + 100,
      joinType: index % 2 === 0 ? "open" : "closed",
      createdAt: new Date("2026-05-01T00:00:00.000Z"),
      updatedAt: new Date("2026-05-08T11:00:00.000Z"),
      attacksCompleted: null,
      attacksMax: null,
      hasOngoingRaid: false,
      raidsCompleted: null,
    })) as any;

    const selectedClanTag = rows[9]?.clanTag ?? null;
    const choices = buildRaidDashboardSelectChoices(rows, selectedClanTag);
    expect(choices).toHaveLength(25);
    expect(choices.map((choice) => choice.value)).toEqual(rows.slice(0, 25).map((row) => row.clanTag));
    expect(choices[9]?.value).toBe(selectedClanTag);
    expect(choices[9]?.selected).toBe(true);
    expect(choices.filter((choice) => choice.value === selectedClanTag)).toHaveLength(1);
  });

  it("includes the selected clan when it would otherwise fall outside the first 25", () => {
    const validSuffixes = "PYLQGRJCUV0289";
    const rows = Array.from({ length: 27 }, (_, index) => ({
      clanTag: `2QG2C08U${validSuffixes[index % validSuffixes.length]}${
        validSuffixes[Math.floor(index / validSuffixes.length)] ?? ""
      }`,
      clanName: `Clan ${index + 1}`,
      upgrades: index + 100,
      joinType: index % 2 === 0 ? "open" : "closed",
      createdAt: new Date("2026-05-01T00:00:00.000Z"),
      updatedAt: new Date("2026-05-08T11:00:00.000Z"),
      attacksCompleted: null,
      attacksMax: null,
      hasOngoingRaid: false,
      raidsCompleted: null,
    })) as any;

    const selectedClanTag = rows[26]?.clanTag ?? null;
    const choices = buildRaidDashboardSelectChoices(rows, selectedClanTag);
    expect(choices).toHaveLength(25);
    expect(choices[0]?.value).toBe(selectedClanTag);
    expect(choices[0]?.selected).toBe(true);
    expect(choices.map((choice) => choice.value)).toEqual([
      selectedClanTag,
      ...rows.slice(0, 24).map((row) => row.clanTag),
    ]);
    expect(choices.filter((choice) => choice.value === selectedClanTag)).toHaveLength(1);
  });
});
