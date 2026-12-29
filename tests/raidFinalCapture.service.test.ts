import { beforeEach, describe, expect, it, vi } from "vitest";

type Row = Record<string, any>;
const store = vi.hoisted(() => ({ hits: [] as Row[], members: [] as Row[], clans: [] as string[] }));

const prismaMock = vi.hoisted(() => {
  const same = (row: Row, where: Row) =>
    row.guildId === where.guildId &&
    where.sourceClanTag.in.includes(row.sourceClanTag) &&
    row.raidSeasonStartTime.getTime() === where.raidSeasonStartTime.getTime();
  const hitKey = (row: Row) =>
    [row.guildId, row.sourceClanTag, row.defenderTag, row.districtName, row.attackOrder, row.attackerTag].join("|");
  let nextId = 1;
  return {
    $transaction: vi.fn(),
    $executeRaw: vi.fn(),
    raidTrackedClan: {
      findMany: vi.fn(async () =>
        store.clans.map((clanTag) => ({
          clanTag,
          name: null,
          upgrades: null,
          joinType: null,
          createdAt: new Date(0),
          updatedAt: new Date(0),
        })),
      ),
    },
    raidDistrictHitHistory: {
      findMany: vi.fn(async (args: any) => store.hits.filter((row) => same(row, args.where))),
      update: vi.fn(),
      upsert: vi.fn(async (args: any) => {
        const existing = store.hits.find((row) => hitKey(row) === hitKey(args.create));
        if (existing) Object.assign(existing, args.update);
        else store.hits.push({ ...args.create, id: nextId++ });
      }),
      deleteMany: vi.fn(async (args: any) => {
        store.hits = store.hits.filter((row) => !same(row, args.where) || row.evidenceFinal);
      }),
    },
    // Every server these cases use has been turned on.
    guildSetup: {
      findMany: vi.fn(async () => ["guild-a", "guild-b", "guild-c", "banned"].map((guildId) => ({ guildId }))),
    },
    // No server lists its own clans in these cases.
    guildClan: { findMany: vi.fn(async () => []) },
    raidMemberWeekendRecord: {
      findMany: vi.fn(async (args: any) => store.members.filter((row) => same(row, args.where))),
      upsert: vi.fn(async (args: any) => {
        const existing = store.members.find(
          (row) => row.guildId === args.create.guildId && row.playerTag === args.create.playerTag &&
            row.sourceClanTag === args.create.sourceClanTag,
        );
        if (existing) Object.assign(existing, args.update);
        else store.members.push({ ...args.create });
      }),
    },
  };
});
vi.mock("../src/prisma", () => ({ prisma: prismaMock }));

import {
  latestCompletedRaidWeekend,
  RAID_FINAL_CAPTURE_MAX_ATTEMPTS,
  RAID_FINAL_CAPTURE_STATE_KEY,
  RaidFinalCaptureService,
} from "../src/services/RaidFinalCaptureService";
import { platformGuildAccess } from "../src/services/PlatformGuildAccess";
import { setJoinedGuildSource } from "../src/services/GuildCollectionAccess";

const HOUR = 60 * 60 * 1000;
const START = Date.parse("2026-12-18T07:00:00Z");
const END = Date.parse("2026-12-21T07:00:00Z");
const AFTER = END + HOUR;
const CLAN = "2QG2C08UP";
const OTHER_CLAN = "2RVGJYLC0";
const ENV = { POLLING_MODE: "active", DEPLOY_ENV: "prod" } as NodeJS.ProcessEnv;

const apiTime = (ms: number) => new Date(ms).toISOString().replace(/[-:]/g, "");

function season(over: Row = {}): Row {
  return {
    state: "ended",
    startTime: apiTime(START),
    endTime: apiTime(END),
    totalAttacks: 2,
    members: [{ tag: "#PYPYQ0R2", name: "A", attacks: 2, attackLimit: 5, bonusAttackLimit: 1, capitalResourcesLooted: 21000 }],
    attackLog: [
      {
        defender: { tag: "#2RVGJYLC0", name: "Rival" },
        districts: [
          {
            name: "Capital Peak",
            attackCount: 2,
            destructionPercent: 100,
            stars: 3,
            attacks: [
              { attacker: { tag: "#PYPYQ0R2" }, destructionPercent: 100, stars: 3 },
              { attacker: { tag: "#PYPYQ0R2" }, destructionPercent: 60, stars: 2 },
            ],
          },
        ],
      },
    ],
    ...over,
  };
}

/** An ended payload whose district reports two attacks but lists only one. */
function truncated(): Row {
  const value = season();
  value.attackLog[0].districts[0].attacks.pop();
  return value;
}

let settingsRows: Map<string, string>;
const settings = {
  get: vi.fn(async (key: string) => settingsRows.get(key) ?? null),
  set: vi.fn(async (key: string, value: string) => void settingsRows.set(key, value)),
};
const coc = { getClanCapitalRaidSeasons: vi.fn() };

function service(guilds: string[] = ["guild-a"], env: NodeJS.ProcessEnv = ENV): RaidFinalCaptureService {
  const { GUILD_ID, RAID_CLAN_GUILDS } = process.env;
  setJoinedGuildSource(() => guilds);
  return new RaidFinalCaptureService(coc as any, settings, { ...env, GUILD_ID, RAID_CLAN_GUILDS });
}

const clanState = (clan = CLAN) => JSON.parse(settingsRows.get(RAID_FINAL_CAPTURE_STATE_KEY)!).clans[clan];

beforeEach(() => {
  vi.stubEnv("GUILD_ID", "guild-a");
  vi.stubEnv("RAID_CLAN_GUILDS", "");
  store.hits = [];
  store.members = [];
  store.clans = [CLAN];
  settingsRows = new Map();
  settings.set.mockClear();
  coc.getClanCapitalRaidSeasons.mockReset().mockResolvedValue([season()]);
  prismaMock.$transaction.mockImplementation(async (work: any) => work(prismaMock));
  vi.spyOn(platformGuildAccess, "allows").mockImplementation((guildId) => guildId !== "banned");
});

describe("latestCompletedRaidWeekend", () => {
  it("is the last Monday 07:00 UTC close", () => {
    expect(latestCompletedRaidWeekend(END)).toEqual({ startMs: START, endMs: END });
    expect(latestCompletedRaidWeekend(END + 4 * 24 * HOUR)).toEqual({ startMs: START, endMs: END });
    expect(latestCompletedRaidWeekend(END - 1).endMs).toBe(END - 7 * 24 * HOUR);
  });
});

describe("RaidFinalCaptureService", () => {
  it("captures final evidence that no dashboard load ever stored, skipping the weekend in progress", async () => {
    coc.getClanCapitalRaidSeasons.mockResolvedValue([
      season({ state: "ongoing", startTime: apiTime(START + 7 * 24 * HOUR), endTime: apiTime(END + 7 * 24 * HOUR) }),
      season(),
    ]);
    await service().runCycle(END + 6 * 24 * HOUR);

    expect(store.members).toHaveLength(1);
    expect(store.members[0]).toMatchObject({ guildId: "guild-a", evidenceFinal: true, capitalResourcesLooted: 21000 });
    expect(store.members[0].raidSeasonStartTime.getTime()).toBe(START);
    expect(store.hits).toHaveLength(2);
    expect(store.hits.every((row) => row.evidenceFinal)).toBe(true);
    expect(coc.getClanCapitalRaidSeasons).toHaveBeenCalledWith(CLAN, 2);
  });

  const stored = () => [...new Set(store.members.map((row) => `${row.guildId}|${row.sourceClanTag}`))].sort();
  const fetched = () => coc.getClanCapitalRaidSeasons.mock.calls.map((call) => call[0]);

  it("gives an unlisted clan's evidence to the configured server only", async () => {
    await service(["guild-a", "guild-b"]).runCycle(AFTER);
    expect(stored()).toEqual([`guild-a|${CLAN}`]);
    expect(store.hits.every((row) => row.guildId === "guild-a")).toBe(true);
  });

  it("keeps two servers' clans apart", async () => {
    store.clans = [CLAN, OTHER_CLAN];
    vi.stubEnv("RAID_CLAN_GUILDS", `guild-b=#${OTHER_CLAN}`);
    await service(["guild-a", "guild-b"]).runCycle(AFTER);

    expect(fetched()).toEqual([CLAN, OTHER_CLAN]);
    expect(stored()).toEqual([`guild-a|${CLAN}`, `guild-b|${OTHER_CLAN}`]);
    expect(store.hits.map((row) => `${row.guildId}|${row.sourceClanTag}`)).not.toContain(`guild-a|${OTHER_CLAN}`);
  });

  it("fetches a shared clan once and writes only the listed, allowed servers", async () => {
    vi.stubEnv("RAID_CLAN_GUILDS", `guild-a=#${CLAN};guild-b=${CLAN};banned=${CLAN}`);
    await service(["guild-a", "guild-b", "guild-c", "banned"]).runCycle(AFTER);

    expect(fetched()).toEqual([CLAN]);
    expect(stored()).toEqual([`guild-a|${CLAN}`, `guild-b|${CLAN}`]);
  });

  it("captures a clan a server lists itself, for that server only", async () => {
    prismaMock.guildClan.findMany.mockResolvedValueOnce([{ guildId: "guild-b", clanTag: `#${OTHER_CLAN}` }]);
    await service(["guild-a", "guild-b"]).runCycle(AFTER);

    expect(fetched()).toEqual([CLAN, OTHER_CLAN]);
    expect(stored()).toEqual([`guild-a|${CLAN}`, `guild-b|${OTHER_CLAN}`]);
  });

  it("spends no fetch or attempt on a clan no reachable server may see", async () => {
    vi.stubEnv("RAID_CLAN_GUILDS", `guild-z=${CLAN}`);
    await service(["guild-a", "guild-b"]).runCycle(AFTER);
    expect(fetched()).toEqual([]);
    expect(settingsRows.size).toBe(0);
  });

  it("after a restart, retries only the server whose write failed", async () => {
    vi.stubEnv("RAID_CLAN_GUILDS", `guild-a=${CLAN};guild-b=${CLAN}`);
    const write = prismaMock.$transaction.getMockImplementation()!;
    prismaMock.$transaction
      .mockImplementationOnce(write)
      .mockImplementationOnce(write)
      .mockRejectedValueOnce(new Error("db down"));
    await service(["guild-a", "guild-b"]).runCycle(AFTER);
    expect(clanState().guildIds).toEqual(["guild-a"]);
    const firstWrite = store.members[0].observedAt;

    await service(["guild-a", "guild-b"]).runCycle(AFTER + HOUR);
    expect(fetched()).toEqual([CLAN, CLAN]);
    expect(stored()).toEqual([`guild-a|${CLAN}`, `guild-b|${CLAN}`]);
    expect(store.members.find((row) => row.guildId === "guild-a")!.observedAt).toBe(firstWrite);
    expect(clanState().guildIds).toEqual(["guild-a", "guild-b"]);
  });

  it("does not refetch or duplicate after a restart or an overlapping run", async () => {
    const first = service();
    await Promise.all([first.runCycle(AFTER), first.runCycle(AFTER)]);
    await service().runCycle(AFTER + 30 * HOUR);

    expect(coc.getClanCapitalRaidSeasons).toHaveBeenCalledTimes(1);
    expect(store.members).toHaveLength(1);
    expect(store.hits).toHaveLength(2);

    // Even with the state lost, a second capture only rewrites the same rows.
    settingsRows.clear();
    await service().runCycle(AFTER + 31 * HOUR);
    expect(store.members).toHaveLength(1);
    expect(store.hits).toHaveLength(2);
  });

  it("keeps a truncated attack log partial and finalizes it on a later retry", async () => {
    coc.getClanCapitalRaidSeasons.mockResolvedValueOnce([truncated()]);
    await service().runCycle(AFTER);
    expect(store.hits.map((row) => row.evidenceFinal)).toEqual([false]);
    expect(clanState()).toMatchObject({ attempts: 1, guildIds: [] });

    await service().runCycle(AFTER + 60_000);
    expect(coc.getClanCapitalRaidSeasons).toHaveBeenCalledTimes(1);

    await service().runCycle(AFTER + HOUR);
    expect(store.hits).toHaveLength(2);
    expect(store.hits.every((row) => row.evidenceFinal)).toBe(true);
    expect(clanState()).toMatchObject({ attempts: 2, guildIds: ["guild-a"] });
  });

  it.each([
    ["no member list", { members: undefined }],
    ["a member without loot", { members: [{ tag: "#PYPYQ0R2", attacks: 2 }] }],
    ["fewer member attacks than the season total", { totalAttacks: 3 }],
  ])("never marks member evidence final with %s", async (_label, over) => {
    coc.getClanCapitalRaidSeasons.mockResolvedValue([season(over)]);
    await service().runCycle(AFTER);
    expect(store.members.some((row) => row.evidenceFinal)).toBe(false);
    expect(clanState().guildIds).toEqual([]);
  });

  it.each([
    ["not yet ended", [season({ state: "ongoing" })]],
    ["missing", []],
  ])("retries a season that is %s on a bounded schedule that survives restarts", async (_label, seasons) => {
    coc.getClanCapitalRaidSeasons.mockResolvedValue(seasons);
    for (let now = AFTER; now < END + 4 * 24 * HOUR; now += 15 * 60_000) await service().runCycle(now);

    expect(coc.getClanCapitalRaidSeasons).toHaveBeenCalledTimes(RAID_FINAL_CAPTURE_MAX_ATTEMPTS);
    expect(store.members).toEqual([]);
    expect(store.hits).toEqual([]);
  });

  it("retries a failed fetch and a failed write", async () => {
    coc.getClanCapitalRaidSeasons.mockRejectedValueOnce(new Error("503"));
    expect(await service().runCycle(AFTER)).toMatchObject({ failed: 1, captured: 0 });

    prismaMock.$transaction.mockRejectedValueOnce(new Error("db down"));
    expect(await service().runCycle(AFTER + HOUR)).toMatchObject({ incomplete: 1 });
    expect(clanState().guildIds).toEqual([]);

    expect(await service().runCycle(AFTER + 3 * HOUR)).toMatchObject({ captured: 1 });
    expect(store.members).toHaveLength(1);
  });

  it("starts a fresh schedule for the next weekend", async () => {
    await service().runCycle(AFTER);
    const week = 7 * 24 * HOUR;
    coc.getClanCapitalRaidSeasons.mockResolvedValue([
      season({ startTime: apiTime(START + week), endTime: apiTime(END + week) }),
    ]);
    expect(await service().runCycle(AFTER + week)).toMatchObject({ fetched: 1, captured: 1 });
  });

  it.each([
    ["mirror", { POLLING_MODE: "mirror", DEPLOY_ENV: "prod" }],
    ["staging", { POLLING_MODE: "active", DEPLOY_ENV: "staging" }],
  ])("does nothing on a %s runtime", async (_label, env) => {
    const capture = service(["guild-a"], env as NodeJS.ProcessEnv);
    expect(capture.start()).toBe(false);
    await capture.runCycle(AFTER);
    expect(coc.getClanCapitalRaidSeasons).not.toHaveBeenCalled();
    expect(settings.set).not.toHaveBeenCalledWith(RAID_FINAL_CAPTURE_STATE_KEY, expect.anything());
  });

  it("uses no attempts while guild access is still unknown", async () => {
    vi.mocked(platformGuildAccess.allows).mockReturnValue(false);
    await service().runCycle(AFTER);
    expect(coc.getClanCapitalRaidSeasons).not.toHaveBeenCalled();
    expect(settingsRows.size).toBe(0);
  });
});
