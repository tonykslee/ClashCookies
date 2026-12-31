import { beforeEach, describe, expect, it, vi } from "vitest";

const prismaMock = vi.hoisted(() => ({
  playerCurrent: {
    findMany: vi.fn(),
    updateMany: vi.fn(),
    createMany: vi.fn(),
    update: vi.fn(),
  },
  fwaPlayerCatalog: {
    findMany: vi.fn(),
  },
}));

vi.mock("../src/prisma", () => ({
  prisma: prismaMock,
}));

import {
  isAuthoritativeLivePlayerCurrentSource,
  playerCurrentService,
} from "../src/services/PlayerCurrentService";
import { todoSnapshotService } from "../src/services/TodoSnapshotService";
import { CoCQueueSkippedError } from "../src/services/CoCRequestQueueService";

function makeCurrentRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    playerTag: "#PQL0289",
    playerName: "Primary",
    townHall: 15,
    currentClanTag: "#PRIMARY",
    currentClanName: "Primary Clan",
    trophies: 6000,
    builderTrophies: 4000,
    warStars: 100,
    expLevel: 200,
    role: "leader",
    leagueName: "Legend League",
    currentWeight: 123,
    currentWeightSource: "primary",
    currentWeightMeasuredAt: new Date("2026-04-20T00:00:00.000Z"),
    achievementsJson: null,
    lastSeenAt: new Date("2026-04-20T00:00:00.000Z"),
    lastFetchedAt: new Date("2026-04-20T00:00:00.000Z"),
    lastSource: "player_current",
    createdAt: new Date("2026-04-20T00:00:00.000Z"),
    updatedAt: new Date("2026-04-20T00:00:00.000Z"),
    ...overrides,
  };
}

describe("isAuthoritativeLivePlayerCurrentSource", () => {
  it.each(["live_refresh", "accounts-refresh", "activity_observe"])(
    "accepts %s as a live observation",
    (source) => {
      expect(isAuthoritativeLivePlayerCurrentSource(source)).toBe(true);
    },
  );

  it.each(["fwa_player_catalog", "todo_snapshot", "missing", null, undefined])(
    "does not accept %s as a live observation",
    (source) => {
      expect(isAuthoritativeLivePlayerCurrentSource(source)).toBe(false);
    },
  );
});

function makeLivePlayer(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name: "Live Player",
    townHallLevel: 16,
    clan: {
      tag: "#2QG2C08UP",
      name: "Live Clan",
    },
    trophies: 6100,
    builderBaseTrophies: 4200,
    warStars: 101,
    expLevel: 201,
    role: "member",
    leagueTier: { id: 105000034, name: "Legend III" },
    league: { name: "Legend League" },
    achievements: [{ name: "Friend in Need", value: 1 }],
    ...overrides,
  };
}

/** Both guarded updates match nothing and the insert conflicts: the stored row is newer. */
function keepStoredRow(): void {
  prismaMock.playerCurrent.updateMany.mockResolvedValue({ count: 0 });
  prismaMock.playerCurrent.createMany.mockResolvedValue({ count: 0 });
}

describe("PlayerCurrentService", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
    prismaMock.playerCurrent.findMany.mockResolvedValue([]);
    prismaMock.playerCurrent.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.fwaPlayerCatalog.findMany.mockResolvedValue([]);
    vi.spyOn(todoSnapshotService, "listSnapshotsByPlayerTags").mockResolvedValue([] as never);
  });

  it("prefers PlayerCurrent over fallback sources and skips live fetch when town hall is already present", async () => {
    prismaMock.playerCurrent.findMany.mockResolvedValueOnce([
      makeCurrentRow({ playerTag: "#PQL0289", playerName: "Primary", townHall: 16 }),
    ]);
    prismaMock.fwaPlayerCatalog.findMany.mockResolvedValueOnce([
      { playerTag: "#PQL0289", latestName: "Fallback", latestTownHall: 14, latestKnownWeight: 111, firstSeenAt: new Date(), lastSeenAt: new Date(), lastSyncedAt: new Date() },
    ]);
    (todoSnapshotService.listSnapshotsByPlayerTags as any).mockResolvedValueOnce([
      { playerTag: "#PQL0289", playerName: "Snapshot", townHall: 12, clanTag: "#SNAP", clanName: "Snapshot Clan", updatedAt: new Date(), lastUpdatedAt: new Date() },
    ]);

    const cocService = { getPlayerRaw: vi.fn() } as any;
    const resolved = await playerCurrentService.resolveCurrentPlayersForTags({
      playerTags: ["#PQL0289"],
      cocService,
      requireFields: ["townHall"],
    });

    expect(resolved.get("#PQL0289")).toMatchObject({
      playerTag: "#PQL0289",
      playerName: "Primary",
      townHall: 16,
      currentClanTag: "#PRIMARY",
      currentClanName: "Primary Clan",
      source: "player_current",
    });
    expect(cocService.getPlayerRaw).not.toHaveBeenCalled();
  });

  it("falls back to FwaPlayerCatalog before TodoPlayerSnapshot for missing town hall", async () => {
    prismaMock.playerCurrent.findMany.mockResolvedValueOnce([]);
    prismaMock.fwaPlayerCatalog.findMany.mockResolvedValueOnce([
      { playerTag: "#QGRJ2222", latestName: "FWA Player", latestTownHall: 14, latestKnownWeight: 222, firstSeenAt: new Date(), lastSeenAt: new Date(), lastSyncedAt: new Date() },
    ]);
    (todoSnapshotService.listSnapshotsByPlayerTags as any).mockResolvedValueOnce([
      { playerTag: "#QGRJ2222", playerName: "Snapshot Player", townHall: 12, clanTag: "#SNAP", clanName: "Snapshot Clan", updatedAt: new Date(), lastUpdatedAt: new Date() },
    ]);

    const resolved = await playerCurrentService.resolveCurrentPlayersForTags({
      playerTags: ["#QGRJ2222"],
      requireFields: ["townHall"],
    });

    expect(resolved.get("#QGRJ2222")).toMatchObject({
      playerTag: "#QGRJ2222",
      playerName: "FWA Player",
      townHall: 14,
      currentWeight: 222,
      source: "fwa_player_catalog",
    });
  });

  it("falls back to TodoPlayerSnapshot before live fetch when persisted current-player data is still missing town hall", async () => {
    prismaMock.playerCurrent.findMany.mockResolvedValueOnce([]);
    prismaMock.fwaPlayerCatalog.findMany.mockResolvedValueOnce([]);
    (todoSnapshotService.listSnapshotsByPlayerTags as any).mockResolvedValueOnce([
      { playerTag: "#298CG8UJG", playerName: "Snapshot Player", townHall: 13, clanTag: "#2QG2C08UP", clanName: "Snapshot Clan", updatedAt: new Date(), lastUpdatedAt: new Date() },
    ]);
    const cocService = { getPlayerRaw: vi.fn() } as any;

    const resolved = await playerCurrentService.resolveCurrentPlayersForTags({
      playerTags: ["#298CG8UJG"],
      cocService,
      requireFields: ["townHall"],
    });

    expect(resolved.get("#298CG8UJG")).toMatchObject({
      playerTag: "#298CG8UJG",
      playerName: "Snapshot Player",
      townHall: 13,
      currentClanTag: "#2QG2C08UP",
      currentClanName: "Snapshot Clan",
      source: "todo_snapshot",
    });
    expect(cocService.getPlayerRaw).not.toHaveBeenCalled();
  });

  it("does not date snapshot-hydrated clan membership with an incomplete live source timestamp", async () => {
    prismaMock.playerCurrent.findMany.mockResolvedValue([
      makeCurrentRow({
        currentClanTag: null,
        currentClanName: null,
        lastSeenAt: null,
        lastFetchedAt: null,
        lastSource: "activity_observe",
      }),
    ]);
    (todoSnapshotService.listSnapshotsByPlayerTags as any).mockResolvedValueOnce([
      {
        playerTag: "#PQL0289",
        playerName: "Snapshot Player",
        townHall: 15,
        clanTag: "#2QG2C08UP",
        clanName: "Snapshot Clan",
        updatedAt: new Date("2026-04-19T00:00:00.000Z"),
        lastUpdatedAt: new Date("2026-04-20T00:00:00.000Z"),
      },
    ]);
    prismaMock.playerCurrent.updateMany.mockResolvedValue({ count: 0 });
    prismaMock.playerCurrent.createMany.mockResolvedValue({ count: 0 });

    const resolved = await playerCurrentService.resolveCurrentPlayersForTags({
      playerTags: ["#PQL0289"],
      requireFields: ["currentClanTag"],
    });

    const updateData = prismaMock.playerCurrent.updateMany.mock.calls[0][0].data;
    expect(updateData).toMatchObject({
      currentClanTag: "#2QG2C08UP",
      lastFetchedAt: null,
      lastSource: "activity_observe",
    });
    expect(resolved.get("#PQL0289")).toMatchObject({
      currentClanTag: null,
      lastFetchedAt: null,
      lastSource: "activity_observe",
    });
  });

  it("persists live town hall even when the live player has no clan tag", async () => {
    prismaMock.playerCurrent.findMany.mockResolvedValueOnce([]);
    prismaMock.fwaPlayerCatalog.findMany.mockResolvedValueOnce([]);
    (todoSnapshotService.listSnapshotsByPlayerTags as any).mockResolvedValueOnce([]);
    const cocService = {
      getPlayerRaw: vi.fn().mockResolvedValue(makeLivePlayer({ clan: null, trophies: 0 })),
    } as any;

    const resolved = await playerCurrentService.resolveCurrentPlayersForTags({
      playerTags: ["#G99CVLG9Y"],
      cocService,
      requireFields: ["townHall"],
    });

    expect(cocService.getPlayerRaw).toHaveBeenCalledWith("#G99CVLG9Y");
    expect(resolved.get("#G99CVLG9Y")).toMatchObject({
      playerTag: "#G99CVLG9Y",
      playerName: "Live Player",
      townHall: 16,
      currentClanTag: null,
      currentClanName: null,
      trophies: 0,
      builderTrophies: 4200,
      warStars: 101,
      expLevel: 201,
      role: null,
      leagueName: "Legend III",
      source: "live_refresh",
      liveRefreshInvoked: true,
    });
    expect(prismaMock.playerCurrent.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ playerTag: "#G99CVLG9Y" }),
        data: expect.objectContaining({
          townHall: 16,
          currentClanTag: null,
          currentClanName: null,
          trophies: 0,
          leagueName: "Legend III",
        }),
      }),
    );
  });

  it("persists external-clan and clanless results through the bounded live-tag refresh path", async () => {
    prismaMock.playerCurrent.findMany.mockResolvedValueOnce([
      makeCurrentRow({
        playerTag: "#PYLQ0289",
        currentClanTag: "#CLANA",
        currentClanName: "Tracked A",
      }),
      makeCurrentRow({
        playerTag: "#QGRJ2222",
        currentClanTag: "#CLANA",
        currentClanName: "Tracked A",
      }),
    ]);
    const cocService = {
      getPlayerRaw: vi.fn(async (tag: string) =>
        tag === "#PYLQ0289"
          ? makeLivePlayer({
              tag,
              clan: { tag: "#2QG2C08UP", name: "External X" },
            })
          : makeLivePlayer({ tag, clan: null }),
      ),
    } as any;

    const result = await playerCurrentService.refreshCurrentPlayersFromLiveTags({
      playerTags: ["#PYLQ0289", "#QGRJ2222"],
      cocService,
      source: "live_refresh",
      now: new Date("2026-08-11T12:00:00.000Z"),
    });

    expect(result).toEqual({
      playerCount: 2,
      successCount: 2,
      failedPlayerTags: [],
      deferredPlayerTags: [],
    });
    expect(prismaMock.playerCurrent.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ playerTag: "#PYLQ0289" }),
        data: expect.objectContaining({
          currentClanTag: "#2QG2C08UP",
          currentClanName: "External X",
          lastSource: "live_refresh",
        }),
      }),
    );
    expect(prismaMock.playerCurrent.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ playerTag: "#QGRJ2222" }),
        data: expect.objectContaining({
          currentClanTag: null,
          currentClanName: null,
          lastSource: "live_refresh",
        }),
      }),
    );
  });

  it("falls back to legacy league when leagueTier is missing", async () => {
    prismaMock.playerCurrent.findMany.mockResolvedValueOnce([]);
    prismaMock.fwaPlayerCatalog.findMany.mockResolvedValueOnce([]);
    (todoSnapshotService.listSnapshotsByPlayerTags as any).mockResolvedValueOnce([]);
    const cocService = {
      getPlayerRaw: vi.fn().mockResolvedValue(
        makeLivePlayer({
          leagueTier: null,
          league: { name: "Legend League" },
        }),
      ),
    } as any;

    const resolved = await playerCurrentService.resolveCurrentPlayersForTags({
      playerTags: ["#QGRJ2222"],
      cocService,
      requireFields: ["townHall"],
    });

    expect(resolved.get("#QGRJ2222")).toMatchObject({
      playerTag: "#QGRJ2222",
      leagueName: "Legend League",
      source: "live_refresh",
      liveRefreshInvoked: true,
    });
    expect(prismaMock.playerCurrent.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ playerTag: "#QGRJ2222" }),
        data: expect.objectContaining({
          leagueName: "Legend League",
        }),
      }),
    );
  });

  it("clears a previous league when a successful live response has no league evidence", async () => {
    prismaMock.playerCurrent.findMany.mockResolvedValueOnce([
      makeCurrentRow({ leagueName: "Legend League" }),
    ]);
    prismaMock.fwaPlayerCatalog.findMany.mockResolvedValueOnce([]);
    (todoSnapshotService.listSnapshotsByPlayerTags as any).mockResolvedValueOnce([]);
    const cocService = {
      getPlayerRaw: vi.fn().mockResolvedValue(
        makeLivePlayer({ leagueTier: null, league: null }),
      ),
    } as any;

    await playerCurrentService.refreshCurrentPlayersFromLiveTags({
      playerTags: ["#QGRJ2222"],
      cocService,
      source: "live_refresh",
      now: new Date("2026-08-11T12:00:00.000Z"),
    });

    expect(prismaMock.playerCurrent.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ playerTag: "#QGRJ2222" }),
        data: expect.objectContaining({ leagueName: null, lastSource: "live_refresh" }),
      }),
    );
  });

  it("reports a tag the API does not know apart from other failures", async () => {
    prismaMock.playerCurrent.findMany.mockResolvedValueOnce([]);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const cocService = {
      getPlayerRaw: vi.fn(async (tag: string) => {
        if (tag === "#PYLQ0289") return null;
        throw new Error("CoC API error 500");
      }),
    } as any;

    const result = await playerCurrentService.refreshCurrentPlayersFromLiveTags({
      playerTags: ["#PYLQ0289", "#QGRJ2222"],
      cocService,
    });

    expect(result.failedPlayerTags).toEqual(["#PYLQ0289", "#QGRJ2222"]);
    expect(result.notFoundPlayerTags).toEqual(["#PYLQ0289"]);
  });

  it("clears a previous league when live league fields contradict", async () => {
    prismaMock.playerCurrent.findMany.mockResolvedValueOnce([
      makeCurrentRow({ leagueName: "Legend League" }),
    ]);
    prismaMock.fwaPlayerCatalog.findMany.mockResolvedValueOnce([]);
    (todoSnapshotService.listSnapshotsByPlayerTags as any).mockResolvedValueOnce([]);
    const cocService = {
      getPlayerRaw: vi.fn().mockResolvedValue(
        makeLivePlayer({
          leagueTier: { id: 105000034, name: "Legend III" },
          league: { name: "Champion I" },
        }),
      ),
    } as any;

    await playerCurrentService.refreshCurrentPlayersFromLiveTags({
      playerTags: ["#QGRJ2222"],
      cocService,
      source: "live_refresh",
      now: new Date("2026-08-11T12:00:00.000Z"),
    });

    expect(prismaMock.playerCurrent.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ playerTag: "#QGRJ2222" }),
        data: expect.objectContaining({ leagueName: null, lastSource: "live_refresh" }),
      }),
    );
  });

  it("persists an override current weight when upserting from a live player profile", async () => {
    const livePlayer = makeLivePlayer({
      clan: {
        tag: "#PQL0289",
        name: "Alpha Clan",
      },
    });

    await playerCurrentService.upsertPlayerCurrentFromLivePlayer({
      playerTag: "#PYLQ0289",
      livePlayer,
      source: "accounts-refresh",
    });

    expect(prismaMock.playerCurrent.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ playerTag: "#PYLQ0289" }),
        data: expect.objectContaining({
          playerName: "Live Player",
          townHall: 16,
          currentClanTag: "#PQL0289",
          currentClanName: "Alpha Clan",
        }),
      }),
    );
  });

  it("refreshes stale signup-path player current data even when town hall is already populated", async () => {
    prismaMock.playerCurrent.findMany.mockResolvedValueOnce([
      makeCurrentRow({
        playerTag: "#PQL0289",
        playerName: "Cached Player",
        townHall: 14,
        lastFetchedAt: new Date(Date.now() - (7 * 60 * 60 * 1000)),
      }),
    ]);
    prismaMock.fwaPlayerCatalog.findMany.mockResolvedValueOnce([]);
    (todoSnapshotService.listSnapshotsByPlayerTags as any).mockResolvedValueOnce([]);
    const cocService = {
      getPlayerRaw: vi.fn().mockResolvedValue(makeLivePlayer({ townHallLevel: 15 })),
    } as any;

    const resolved = await playerCurrentService.resolveCurrentPlayersForTags({
      playerTags: ["#PQL0289"],
      cocService,
      requireFields: ["townHall"],
      refreshPolicy: "missing_or_stale",
      maxAcceptedAgeMs: 6 * 60 * 60 * 1000,
    });

    expect(cocService.getPlayerRaw).toHaveBeenCalledWith("#PQL0289");
    expect(resolved.get("#PQL0289")).toMatchObject({
      playerTag: "#PQL0289",
      playerName: "Live Player",
      townHall: 15,
      source: "live_refresh",
      liveRefreshInvoked: true,
    });
    expect(prismaMock.playerCurrent.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ playerTag: "#PQL0289" }),
        data: expect.objectContaining({
          townHall: 15,
          lastSource: "live_refresh",
        }),
      }),
    );
  });

  it("keeps fresh signup-path player current data cached when town hall is already populated", async () => {
    prismaMock.playerCurrent.findMany.mockResolvedValueOnce([
      makeCurrentRow({
        playerTag: "#QGRJ2222",
        playerName: "Cached Player",
        townHall: 14,
        lastFetchedAt: new Date(Date.now() - (2 * 60 * 60 * 1000)),
      }),
    ]);
    prismaMock.fwaPlayerCatalog.findMany.mockResolvedValueOnce([]);
    (todoSnapshotService.listSnapshotsByPlayerTags as any).mockResolvedValueOnce([]);
    const cocService = {
      getPlayerRaw: vi.fn().mockResolvedValue(makeLivePlayer({ townHallLevel: 15 })),
    } as any;

    const resolved = await playerCurrentService.resolveCurrentPlayersForTags({
      playerTags: ["#QGRJ2222"],
      cocService,
      requireFields: ["townHall"],
      refreshPolicy: "missing_or_stale",
      maxAcceptedAgeMs: 6 * 60 * 60 * 1000,
    });

    expect(cocService.getPlayerRaw).not.toHaveBeenCalled();
    expect(resolved.get("#QGRJ2222")).toMatchObject({
      playerTag: "#QGRJ2222",
      playerName: "Cached Player",
      townHall: 14,
      source: "player_current",
      liveRefreshInvoked: false,
    });
  });

  it("treats missing lastFetchedAt as stale for signup refresh", async () => {
    prismaMock.playerCurrent.findMany.mockResolvedValueOnce([
      makeCurrentRow({
        playerTag: "#298CG8UJG",
        playerName: "Cached Player",
        townHall: 14,
        lastFetchedAt: null,
      }),
    ]);
    prismaMock.fwaPlayerCatalog.findMany.mockResolvedValueOnce([]);
    (todoSnapshotService.listSnapshotsByPlayerTags as any).mockResolvedValueOnce([]);
    const cocService = {
      getPlayerRaw: vi.fn().mockResolvedValue(makeLivePlayer({ townHallLevel: 15 })),
    } as any;

    const resolved = await playerCurrentService.resolveCurrentPlayersForTags({
      playerTags: ["#298CG8UJG"],
      cocService,
      requireFields: ["townHall"],
      refreshPolicy: "missing_or_stale",
      maxAcceptedAgeMs: 6 * 60 * 60 * 1000,
    });

    expect(cocService.getPlayerRaw).toHaveBeenCalledWith("#298CG8UJG");
    expect(resolved.get("#298CG8UJG")).toMatchObject({
      playerTag: "#298CG8UJG",
      playerName: "Live Player",
      townHall: 15,
      source: "live_refresh",
      liveRefreshInvoked: true,
    });
  });

  it("clears the clan name and role when a live response confirms a departure", async () => {
    prismaMock.playerCurrent.findMany.mockResolvedValue([makeCurrentRow()]);

    await playerCurrentService.refreshCurrentPlayersFromLiveTags({
      playerTags: ["#PQL0289"],
      cocService: {
        getPlayerRaw: vi.fn().mockResolvedValue(
          // CoCService substitutes this placeholder tag for clanless players.
          makeLivePlayer({ clan: { tag: "UNKNOWN" }, role: undefined }),
        ),
      },
    });

    expect(prismaMock.playerCurrent.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          currentClanTag: null,
          currentClanName: null,
          role: null,
        }),
      }),
    );
  });

  it("does not carry a role into a different clan", async () => {
    prismaMock.playerCurrent.findMany.mockResolvedValue([makeCurrentRow()]);

    await playerCurrentService.refreshCurrentPlayersFromLiveTags({
      playerTags: ["#PQL0289"],
      cocService: {
        getPlayerRaw: vi.fn().mockResolvedValue(makeLivePlayer({ role: undefined })),
      },
    });

    expect(prismaMock.playerCurrent.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ currentClanTag: "#2QG2C08UP", role: null }),
      }),
    );
  });

  it.each(["live_refresh", "accounts-refresh", "activity_observe"])(
    "keeps a %s clanless observation over an older Todo snapshot and persists it",
    async (lastSource) => {
      prismaMock.playerCurrent.findMany.mockResolvedValue([
        makeCurrentRow({
          currentClanTag: null,
          currentClanName: null,
          role: "leader",
          lastSource,
        }),
      ]);
      prismaMock.fwaPlayerCatalog.findMany.mockResolvedValue([]);
      vi.spyOn(todoSnapshotService, "listSnapshotsByPlayerTags").mockResolvedValue([
        {
          playerTag: "#PQL0289",
          playerName: "Primary",
          townHall: 15,
          clanTag: "#2QG2C08UP",
          clanName: "Previous Clan",
          updatedAt: new Date("2026-04-19T00:00:00.000Z"),
        },
      ] as any);

      const resolved = await playerCurrentService.resolveCurrentPlayersForTags({
        playerTags: ["#PQL0289"],
      });

      expect(resolved.get("#PQL0289")).toMatchObject({
        currentClanTag: null,
        currentClanName: null,
        role: null,
      });
      expect(prismaMock.playerCurrent.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ currentClanTag: null, currentClanName: null }),
        }),
      );
    },
  );

  it("only replaces a stored live observation that is not newer", async () => {
    const observedAt = new Date("2026-08-11T12:00:00.000Z");

    await playerCurrentService.upsertPlayerCurrentFromLivePlayer({
      playerTag: "#PQL0289",
      livePlayer: makeLivePlayer(),
      existing: makeCurrentRow(),
      source: "activity_observe",
      now: observedAt,
    });

    expect(prismaMock.playerCurrent.updateMany.mock.calls[0][0].where).toEqual({
      playerTag: "#PQL0289",
      OR: [
        { lastSource: null },
        { lastSource: { notIn: ["live_refresh", "accounts-refresh", "activity_observe"] } },
        { lastFetchedAt: null },
        { lastFetchedAt: { lte: observedAt } },
      ],
    });
  });

  it("inserts a missing row without erroring on a concurrent insert", async () => {
    prismaMock.playerCurrent.updateMany.mockResolvedValue({ count: 0 });
    prismaMock.playerCurrent.createMany.mockResolvedValue({ count: 1 });

    await playerCurrentService.upsertPlayerCurrentFromLivePlayer({
      playerTag: "#PQL0289",
      livePlayer: makeLivePlayer(),
    });

    expect(prismaMock.playerCurrent.createMany).toHaveBeenCalledWith({
      data: [expect.objectContaining({ playerTag: "#PQL0289" })],
      skipDuplicates: true,
    });
    expect(prismaMock.playerCurrent.updateMany).toHaveBeenCalledTimes(1);
  });

  it("compares again after losing a first insert, so a newer observation still lands", async () => {
    prismaMock.playerCurrent.updateMany
      .mockResolvedValueOnce({ count: 0 })
      .mockResolvedValueOnce({ count: 1 });
    prismaMock.playerCurrent.createMany.mockResolvedValue({ count: 0 });

    const result = await playerCurrentService.upsertPlayerCurrentFromLivePlayer({
      playerTag: "#PQL0289",
      livePlayer: makeLivePlayer(),
    });

    expect(prismaMock.playerCurrent.updateMany).toHaveBeenCalledTimes(2);
    expect(result?.currentClanTag).toBe("#2QG2C08UP");
  });

  it("returns the newer stored row when an older observation is rejected", async () => {
    keepStoredRow();
    prismaMock.playerCurrent.findMany.mockResolvedValue([
      makeCurrentRow({ currentClanTag: null, currentClanName: null, lastSource: "accounts-refresh" }),
    ]);

    const result = await playerCurrentService.upsertPlayerCurrentFromLivePlayer({
      playerTag: "#PQL0289",
      livePlayer: makeLivePlayer(),
      source: "activity_observe",
      now: new Date("2026-01-01T00:00:00.000Z"),
    });

    expect(result?.currentClanTag).toBeNull();
    expect(prismaMock.playerCurrent.update).not.toHaveBeenCalled();
  });

  it("preserves stored weight value and provenance during profile refresh", async () => {
    const result = await playerCurrentService.upsertPlayerCurrentFromLivePlayer({
      playerTag: "#PQL0289",
      livePlayer: makeLivePlayer(),
      existing: makeCurrentRow(),
    });

    expect(result?.currentWeight).toBe(123);
    expect(result?.currentWeightSource).toBe("primary");
    expect(result?.currentWeightMeasuredAt).toEqual(new Date("2026-04-20T00:00:00.000Z"));
    expect(prismaMock.playerCurrent.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.not.objectContaining({
          currentWeight: expect.anything(),
          currentWeightSource: expect.anything(),
          currentWeightMeasuredAt: expect.anything(),
        }),
      }),
    );
  });

  it("reports queue-skipped refreshes as deferred", async () => {
    const result = await playerCurrentService.refreshCurrentPlayersFromLiveTags({
      playerTags: ["#PQL0289", "#QGRJ2222"],
      cocService: {
        getPlayerRaw: vi.fn(async (tag: string) => {
          if (tag === "#QGRJ2222") throw new Error("CoC API error 503");
          throw new CoCQueueSkippedError({
            priority: "background",
            source: "test",
            operation: "getPlayerRaw",
            waitMs: 1,
            reason: "next_scheduled_run_due",
          });
        }),
      },
    });

    expect(result.successCount).toBe(0);
    expect(result.failedPlayerTags).toEqual(["#PQL0289", "#QGRJ2222"]);
    expect(result.deferredPlayerTags).toEqual(["#PQL0289"]);
    expect(prismaMock.playerCurrent.updateMany).not.toHaveBeenCalled();
  });
});
