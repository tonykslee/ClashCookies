import { beforeEach, describe, expect, it, vi } from "vitest";
import { playerCurrentService } from "../src/services/PlayerCurrentService";

const prismaMock = vi.hoisted(() => ({
  playerActivity: {
    findUnique: vi.fn(),
    upsert: vi.fn(),
  },
}));

const recordFetchEventMock = vi.hoisted(() => ({
  recordFetchEvent: vi.fn(),
}));

const activitySignalProcessPlayerMock = vi.hoisted(() => vi.fn());
const recordContributionObservationsMock = vi.hoisted(() => vi.fn());

const dozzleLogMock = vi.hoisted(() => ({
  trace: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
}));

vi.mock("../src/prisma", () => ({
  prisma: prismaMock,
}));

vi.mock("../src/helper/fetchTelemetry", () => ({
  recordFetchEvent: recordFetchEventMock.recordFetchEvent,
}));

vi.mock("../src/helper/dozzleLogger", () => ({
  dozzleLog: dozzleLogMock,
}));

vi.mock("../src/services/ActivitySignalService", () => ({
  ActivitySignalService: class ActivitySignalServiceMock {
    processPlayer = activitySignalProcessPlayerMock;
  },
}));

vi.mock("../src/services/DuskContributionEvidence", () => ({
  recordContributionObservations: recordContributionObservationsMock,
}));

import { ActivityService } from "../src/services/ActivityService";

function makeLivePlayer(overrides: Record<string, unknown> = {}) {
  return {
    tag: "#AAA111",
    name: "Live Alpha",
    clan: {
      tag: "#2QG2C08UP",
      name: "Clan One",
    },
    trophies: 6200,
    donations: 50,
    donationsReceived: 5,
    warStars: 100,
    builderBaseTrophies: 4300,
    clanCapitalContributions: 77,
    attackWins: 12,
    defenseWins: 8,
    versusBattleWins: 3,
    expLevel: 200,
    townHallLevel: 16,
    achievements: [],
    troops: [],
    heroes: [],
    spells: [],
    pets: [],
    heroEquipment: [],
    ...overrides,
  };
}

function makeExistingCurrent(overrides: Record<string, unknown> = {}) {
  return {
    playerTag: "#AAA111",
    playerName: "Cached Alpha",
    townHall: 15,
    currentClanTag: "#OLDCLAN",
    currentClanName: "Old Clan",
    trophies: 6000,
    builderTrophies: 4000,
    warStars: 80,
    expLevel: 190,
    role: "member",
    leagueName: "Legend League",
    currentWeight: 145000,
    currentWeightSource: "manual",
    currentWeightMeasuredAt: new Date("2026-06-10T00:00:00.000Z"),
    achievementsJson: null,
    lastSeenAt: new Date("2026-06-10T00:00:00.000Z"),
    lastFetchedAt: new Date("2026-06-10T00:00:00.000Z"),
    lastSource: "accounts-refresh",
    createdAt: new Date("2026-06-10T00:00:00.000Z"),
    updatedAt: new Date("2026-06-10T00:00:00.000Z"),
    source: "player_current",
    liveRefreshInvoked: false,
    ...overrides,
  };
}

describe("ActivityService observeClanDetailed", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
    prismaMock.playerActivity.findUnique.mockResolvedValue(null);
    prismaMock.playerActivity.upsert.mockResolvedValue({} as never);
    recordFetchEventMock.recordFetchEvent.mockReset();
    activitySignalProcessPlayerMock.mockReset();
    dozzleLogMock.info.mockReset();
    activitySignalProcessPlayerMock.mockResolvedValue({
      state: { signalTimes: {} },
      lastSeenAtMs: null,
    });
  });

  it("uses one live clan observation for two guilds in the same polling cycle", async () => {
    const getClan = vi.fn().mockResolvedValue({ tag: "#2QG2C08UP", name: "Shared name", members: [] });
    const getPlayerRaw = vi.fn();
    vi.spyOn(playerCurrentService, "listPlayerCurrentByTags").mockResolvedValue(new Map());
    const activity = new ActivityService({ getClan, getPlayerRaw } as any);
    const telemetry = { activityObserveCycleId: `tb8-two-guild-${Date.now()}`, scheduledAtMs: 123 };

    const [guildA, guildB] = await Promise.all([
      activity.observeClanDetailed("guild-a", "#2QG2C08UP", telemetry),
      activity.observeClanDetailed("guild-b", "2QG2C08UP", telemetry),
    ]);

    expect(getClan).toHaveBeenCalledTimes(1);
    expect(guildA.memberTags).toEqual(guildB.memberTags);
    expect(guildA.clanName).toBe(guildB.clanName);
    expect(getPlayerRaw).not.toHaveBeenCalled();
  });

  it("hands each player's own counters to contribution capture without another API read", async () => {
    const getClan = vi.fn().mockResolvedValue({
      tag: "#2QG2C08UP",
      name: "Clan One",
      members: [{ tag: "#PYLQ0289" }, { tag: "#PYLQ0288" }],
    });
    const getPlayerRaw = vi
      .fn()
      .mockResolvedValueOnce(makeLivePlayer({ tag: "#PYLQ0289", donationsReceived: undefined }))
      .mockResolvedValueOnce(makeLivePlayer({ tag: "#PYLQ0288", clan: undefined }));
    vi.spyOn(playerCurrentService, "listPlayerCurrentByTags").mockResolvedValue(new Map());
    vi.spyOn(playerCurrentService, "upsertPlayerCurrentFromLivePlayer").mockResolvedValue({} as never);

    await new ActivityService({ getClan, getPlayerRaw } as any).observeClanDetailed("guild-1", "#2QG2C08UP");

    expect(getPlayerRaw).toHaveBeenCalledTimes(2);
    expect(recordContributionObservationsMock).toHaveBeenCalledWith({
      guildId: "guild-1",
      // A missing counter stays missing, and a player outside any clan has no clan counters.
      observations: [
        {
          playerTag: "#PYLQ0289",
          clanTag: "#2QG2C08UP",
          donations: 50,
          donationsReceived: undefined,
          capitalContributionsTotal: 77,
          observedAt: expect.any(Date),
        },
      ],
    });
  });

  it("updates PlayerActivity and PlayerCurrent from the same live player payload", async () => {
    const getClan = vi.fn().mockResolvedValue({
      tag: "#2QG2C08UP",
      name: "Clan One",
      members: [{ tag: "#PYLQ0289", name: "Alpha" }],
    });
    const getPlayerRaw = vi.fn().mockResolvedValue(
      makeLivePlayer({
        tag: "#PYLQ0289",
        clan: { tag: "#QGRJ2222", name: "Clan One" },
      }),
    );
    const cocService = { getClan, getPlayerRaw } as any;
    const activityService = new ActivityService(cocService);

    const listPlayerCurrentByTagsSpy = vi
      .spyOn(playerCurrentService, "listPlayerCurrentByTags")
      .mockResolvedValue(new Map([["#PYLQ0289", makeExistingCurrent({ playerTag: "#PYLQ0289" })]]));
    const upsertPlayerCurrentSpy = vi
      .spyOn(playerCurrentService, "upsertPlayerCurrentFromLivePlayer")
      .mockResolvedValue({
        ...makeExistingCurrent({ playerTag: "#PYLQ0289" }),
        playerName: "Live Alpha",
        currentClanTag: "#QGRJ2222",
        currentClanName: "Clan One",
        source: "activity_observe",
        liveRefreshInvoked: true,
      } as any);

    const result = await activityService.observeClanDetailed("guild-1", "#2QG2C08UP", {
      activityObserveCycleId: "activity_observe_cycle:123",
      scheduledAtMs: 123,
    });

    expect(result).toEqual({
      clanTag: "#2QG2C08UP",
      clanName: "Clan One",
      memberTags: ["#PYLQ0289"],
      members: [{ playerTag: "#PYLQ0289", playerName: "Alpha" }],
      observedPlayerCurrent: [
        {
          playerTag: "#PYLQ0289",
          clanTag: "#QGRJ2222",
          townHall: 16,
          observedAt: expect.any(Date),
        },
      ],
      playerFetches: {
        attempted: 1,
        succeeded: 1,
        failed: 0,
        deferred: 0,
        persistFailed: 0,
      },
    });
    expect(getClan).toHaveBeenCalledTimes(1);
    expect(getPlayerRaw).toHaveBeenCalledTimes(1);
    expect(getPlayerRaw).toHaveBeenCalledWith("#PYLQ0289", { suppressTelemetry: true });
    expect(listPlayerCurrentByTagsSpy).toHaveBeenCalledWith(["#PYLQ0289"]);
    expect(upsertPlayerCurrentSpy).toHaveBeenCalledTimes(1);
    expect(upsertPlayerCurrentSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        playerTag: "#PYLQ0289",
        livePlayer: expect.objectContaining({
          tag: "#PYLQ0289",
          name: "Live Alpha",
        }),
        existing: expect.objectContaining({
          currentWeight: 145000,
          currentWeightSource: "manual",
        }),
        source: "activity_observe",
      }),
    );
    expect(prismaMock.playerActivity.upsert).toHaveBeenCalledTimes(1);
    expect(recordFetchEventMock.recordFetchEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        namespace: "coc",
        operation: "getPlayerRaw",
        source: "api",
        incrementBy: 1,
        detail: expect.stringContaining("playerCurrentUpsertSuccessCount=1"),
      }),
    );
    expect(dozzleLogMock.info).toHaveBeenCalledWith(
      expect.stringContaining("[activity-observe] event=activity_observe_clan_fetch"),
    );
    expect(dozzleLogMock.info).toHaveBeenCalledWith(
      expect.stringContaining("activity_observe_cycle_id=activity_observe_cycle:123"),
    );
    expect(dozzleLogMock.info).toHaveBeenCalledWith(
      expect.stringContaining("clan_tag=#2QG2C08UP"),
    );
  });

  it("logs PlayerCurrent upsert failures and keeps observing the remaining clan members", async () => {
    const getClan = vi.fn().mockResolvedValue({
      tag: "#2QG2C08UP",
      name: "Clan One",
      members: [
        { tag: "#AAA111", name: "Alpha" },
        { tag: "#BBB222", name: "Bravo" },
      ],
    });
    const getPlayerRaw = vi.fn().mockImplementation(async (tag: string) => {
      if (tag === "#AAA111") return makeLivePlayer({ tag, name: "Live Alpha" });
      return makeLivePlayer({
        tag,
        name: "Live Bravo",
        clan: { tag: "#2QG2C08UP", name: "Clan One" },
      });
    });
    const cocService = { getClan, getPlayerRaw } as any;
    const activityService = new ActivityService(cocService);
    vi.spyOn(playerCurrentService, "listPlayerCurrentByTags").mockResolvedValue(
      new Map([
        ["#AAA111", makeExistingCurrent()],
        [
          "#BBB222",
          makeExistingCurrent({
            playerTag: "#BBB222",
            playerName: "Cached Bravo",
          }),
        ],
      ]),
    );
    const upsertPlayerCurrentSpy = vi
      .spyOn(playerCurrentService, "upsertPlayerCurrentFromLivePlayer")
      .mockRejectedValueOnce(new Error("player current failed"))
      .mockResolvedValueOnce({
        ...makeExistingCurrent({ playerTag: "#BBB222" }),
        playerName: "Live Bravo",
        currentClanTag: "#2QG2C08UP",
        currentClanName: "Clan One",
        source: "activity_observe",
        liveRefreshInvoked: true,
      } as any);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    const result = await activityService.observeClanDetailed("guild-1", "#2QG2C08UP");

    expect(result.memberTags).toEqual(["#AAA111", "#BBB222"]);
    expect(getPlayerRaw).toHaveBeenCalledTimes(2);
    expect(prismaMock.playerActivity.upsert).toHaveBeenCalledTimes(2);
    expect(upsertPlayerCurrentSpy).toHaveBeenCalledTimes(2);
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining(
        "[activity-observe] player_current_upsert_failed guild=guild-1 clan=#2QG2C08UP player=#AAA111",
      ),
    );
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("player current failed"),
    );
    expect(recordFetchEventMock.recordFetchEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        detail: expect.stringContaining("playerCurrentUpsertSuccessCount=1"),
      }),
    );
    expect(recordFetchEventMock.recordFetchEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        detail: expect.stringContaining("playerCurrentUpsertFailedCount=1"),
      }),
    );
    warnSpy.mockRestore();
  });

  it("falls back to an empty PlayerCurrent map when the preload fails", async () => {
    const getClan = vi.fn().mockResolvedValue({
      tag: "#2QG2C08UP",
      name: "Clan One",
      members: [{ tag: "#AAA111", name: "Alpha" }],
    });
    const getPlayerRaw = vi.fn().mockResolvedValue(makeLivePlayer());
    const cocService = { getClan, getPlayerRaw } as any;
    const activityService = new ActivityService(cocService);
    vi.spyOn(playerCurrentService, "listPlayerCurrentByTags").mockRejectedValue(
      new Error("player current preload failed"),
    );
    const upsertPlayerCurrentSpy = vi
      .spyOn(playerCurrentService, "upsertPlayerCurrentFromLivePlayer")
      .mockResolvedValue({
        ...makeExistingCurrent(),
        playerName: "Live Alpha",
        currentClanTag: "#2QG2C08UP",
        currentClanName: "Clan One",
        source: "activity_observe",
        liveRefreshInvoked: true,
      } as any);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    await activityService.observeClanDetailed("guild-1", "#2QG2C08UP");

    expect(getPlayerRaw).toHaveBeenCalledTimes(1);
    expect(upsertPlayerCurrentSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        existing: null,
        source: "activity_observe",
      }),
    );
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining(
        "[activity-observe] player_current_preload_failed guild=guild-1 clan=#2QG2C08UP player_count=1",
      ),
    );
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("player current preload failed"));
    warnSpy.mockRestore();
  });

  it("keeps the roster and later members when player fetches fail", async () => {
    const members = ["#PYLQ0289", "#QGRJ2222", "#LQ9P8R2", "#G99CVLG9Y"].map((tag) => ({
      tag,
      name: tag,
    }));
    const getClan = vi.fn().mockResolvedValue({ tag: "#2QG2C08UP", name: "Clan One", members });
    const getPlayerRaw = vi.fn(async (tag: string) => {
      if (tag === "#PYLQ0289") throw new Error("CoC API error 503");
      if (tag === "#QGRJ2222") return null;
      return makeLivePlayer({ tag });
    });
    vi.spyOn(playerCurrentService, "listPlayerCurrentByTags").mockResolvedValue(new Map());
    const upsertPlayerCurrentSpy = vi
      .spyOn(playerCurrentService, "upsertPlayerCurrentFromLivePlayer")
      .mockResolvedValue(null);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);

    const result = await new ActivityService({ getClan, getPlayerRaw } as any).observeClanDetailed(
      "guild-1",
      "#2QG2C08UP",
    );

    expect(getPlayerRaw).toHaveBeenCalledTimes(4);
    expect(result.memberTags).toEqual(members.map((member) => member.tag));
    expect(upsertPlayerCurrentSpy.mock.calls.map(([input]) => input.playerTag)).toEqual([
      "#LQ9P8R2",
      "#G99CVLG9Y",
    ]);
    expect(result.playerFetches).toEqual({
      attempted: 4,
      succeeded: 2,
      failed: 2,
      deferred: 0,
      persistFailed: 0,
    });
  });

  it("lets PlayerActivity failures abort the observe cycle", async () => {
    const getClan = vi.fn().mockResolvedValue({
      tag: "#2QG2C08UP",
      name: "Clan One",
      members: [{ tag: "#AAA111", name: "Alpha" }],
    });
    const getPlayerRaw = vi.fn().mockResolvedValue(makeLivePlayer());
    const cocService = { getClan, getPlayerRaw } as any;
    const activityService = new ActivityService(cocService);
    vi.spyOn(playerCurrentService, "listPlayerCurrentByTags").mockResolvedValue(
      new Map(),
    );
    const upsertPlayerCurrentSpy = vi.spyOn(
      playerCurrentService,
      "upsertPlayerCurrentFromLivePlayer",
    );
    activitySignalProcessPlayerMock.mockRejectedValueOnce(new Error("activity failed"));

    await expect(
      activityService.observeClanDetailed("guild-1", "#2QG2C08UP"),
    ).rejects.toThrow("activity failed");
    expect(getPlayerRaw).toHaveBeenCalledTimes(1);
    expect(upsertPlayerCurrentSpy).not.toHaveBeenCalled();
  });
});
