import { beforeEach, describe, expect, it, vi } from "vitest";

const prismaMock = vi.hoisted(() => ({
  playerLink: {
    findMany: vi.fn(),
  },
}));

const playerCurrentServiceMock = vi.hoisted(() => ({
  listPlayerCurrentByTags: vi.fn(),
  refreshCurrentPlayersFromLiveTags: vi.fn(),
}));

vi.mock("../src/prisma", () => ({
  prisma: prismaMock,
}));

vi.mock("../src/helper/dozzleLogger", () => ({
  dozzleLog: {
    info: vi.fn(),
  },
}));

vi.mock("../src/services/PlayerCurrentService", () => ({
  isAuthoritativeLivePlayerCurrentSource: (source: unknown) =>
    ["live_refresh", "accounts-refresh", "activity_observe"].includes(
      String(source ?? "").trim().toLowerCase(),
    ),
  playerCurrentService: playerCurrentServiceMock,
}));

vi.mock("../src/services/PlayerLinkService", () => ({
  normalizeClanTag: (input: string) => String(input ?? "").trim().toUpperCase(),
  normalizePlayerTag: (input: string) => String(input ?? "").trim().toUpperCase(),
}));

import {
  DEFAULT_LINKED_PLAYER_RECONCILE_BATCH_SIZE,
  LinkedPlayerCurrentReconcileService,
} from "../src/services/LinkedPlayerCurrentReconcileService";

const NOW = new Date("2026-08-11T12:00:00.000Z");

function makeCurrent(input: {
  playerTag: string;
  currentClanTag: string | null;
  lastSource?: string;
  lastFetchedAt?: Date | null;
}): any {
  return {
    playerTag: input.playerTag,
    playerName: "Cached Player",
    townHall: 16,
    currentClanTag: input.currentClanTag,
    currentClanName: input.currentClanTag ? "Cached Clan" : null,
    trophies: 6000,
    builderTrophies: 4000,
    warStars: 100,
    expLevel: 200,
    role: "member",
    leagueName: "Legend League",
    currentWeight: null,
    currentWeightSource: null,
    currentWeightMeasuredAt: null,
    achievementsJson: null,
    lastSeenAt: input.lastFetchedAt ?? new Date("2026-06-01T00:00:00.000Z"),
    lastFetchedAt: input.lastFetchedAt ?? new Date("2026-06-01T00:00:00.000Z"),
    lastSource: input.lastSource ?? "activity_observe",
    createdAt: new Date("2026-06-01T00:00:00.000Z"),
    updatedAt: new Date("2026-06-01T00:00:00.000Z"),
    source: "player_current",
    liveRefreshInvoked: false,
  };
}

function configureLinkedRows(rows: any[]): void {
  prismaMock.playerLink.findMany.mockResolvedValue(
    rows.map((row) => ({ playerTag: row.playerTag, discordUserId: "discord-1" })),
  );
  playerCurrentServiceMock.listPlayerCurrentByTags.mockResolvedValue(
    new Map(rows.map((row) => [row.playerTag, row.current === null ? null : row.current ?? row])),
  );
  playerCurrentServiceMock.refreshCurrentPlayersFromLiveTags.mockImplementation(
    async (input: { playerTags: string[] }) => ({
      playerCount: input.playerTags.length,
      successCount: input.playerTags.length,
      failedPlayerTags: [],
      deferredPlayerTags: [],
    }),
  );
}

function baseInput(overrides: Record<string, unknown> = {}): any {
  return {
    configuredTrackedClanTags: ["#CLANA"],
    successfullyObservedTrackedClanTags: ["#CLANA"],
    observedTrackedClans: [{ clanTag: "#CLANA", memberTags: [] }],
    failedTrackedClanTags: [],
    cocService: { getPlayerRaw: vi.fn() },
    now: NOW,
    ...overrides,
  };
}

describe("LinkedPlayerCurrentReconcileService", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prismaMock.playerLink.findMany.mockResolvedValue([]);
    playerCurrentServiceMock.listPlayerCurrentByTags.mockResolvedValue(new Map());
    playerCurrentServiceMock.refreshCurrentPlayersFromLiveTags.mockResolvedValue({
      playerCount: 0,
      successCount: 0,
      failedPlayerTags: [],
      deferredPlayerTags: [],
    });
  });

  it("refreshes a linked departure from tracked FWA into a non-FWA clan", async () => {
    const playerTag = "#PLAYERA";
    configureLinkedRows([
      { playerTag, current: makeCurrent({ playerTag, currentClanTag: "#CLANA" }) },
    ]);

    const result = await new LinkedPlayerCurrentReconcileService().reconcile(baseInput());

    expect(result).toMatchObject({
      linkedPlayersConsidered: 1,
      departureCandidates: 1,
      refreshAttempted: 1,
      refreshSucceeded: 1,
    });
    expect(playerCurrentServiceMock.refreshCurrentPlayersFromLiveTags).toHaveBeenCalledWith(
      expect.objectContaining({
        playerTags: [playerTag],
        source: "live_refresh",
      }),
    );
  });

  it("refreshes a tracked departure that is now clanless", async () => {
    const playerTag = "#PLAYERB";
    configureLinkedRows([
      { playerTag, current: makeCurrent({ playerTag, currentClanTag: "#CLANA" }) },
    ]);

    const result = await new LinkedPlayerCurrentReconcileService().reconcile(baseInput());

    expect(result.departureCandidates).toBe(1);
    expect(playerCurrentServiceMock.refreshCurrentPlayersFromLiveTags).toHaveBeenCalledWith(
      expect.objectContaining({ playerTags: [playerTag], source: "live_refresh" }),
    );
  });

  it("refreshes stale movement between non-FWA clans", async () => {
    const playerTag = "#PLAYERC";
    configureLinkedRows([
      { playerTag, current: makeCurrent({ playerTag, currentClanTag: "#CLANX" }) },
    ]);

    const result = await new LinkedPlayerCurrentReconcileService().reconcile(
      baseInput({
        configuredTrackedClanTags: ["#CLANA"],
        successfullyObservedTrackedClanTags: ["#CLANA"],
      }),
    );

    expect(result.staleOutsideOrClanlessCandidates).toBe(1);
    expect(playerCurrentServiceMock.refreshCurrentPlayersFromLiveTags).toHaveBeenCalledWith(
      expect.objectContaining({ playerTags: [playerTag] }),
    );
  });

  it("refreshes stale confirmed-clanless rows that now have a non-FWA clan", async () => {
    const playerTag = "#PLAYERD";
    configureLinkedRows([
      {
        playerTag,
        current: makeCurrent({
          playerTag,
          currentClanTag: null,
          lastSource: "live_refresh",
        }),
      },
    ]);

    const result = await new LinkedPlayerCurrentReconcileService().reconcile(baseInput());

    expect(result.staleOutsideOrClanlessCandidates).toBe(1);
    expect(playerCurrentServiceMock.refreshCurrentPlayersFromLiveTags).toHaveBeenCalledWith(
      expect.objectContaining({ playerTags: [playerTag] }),
    );
  });

  it("refreshes missing PlayerCurrent rows and skips recently refreshed outside rows", async () => {
    const missingTag = "#PLAYERE";
    const freshTag = "#PLAYERF";
    configureLinkedRows([
      { playerTag: missingTag, current: null },
      {
        playerTag: freshTag,
        current: makeCurrent({
          playerTag: freshTag,
          currentClanTag: "#CLANX",
          lastFetchedAt: new Date("2026-08-11T11:30:00.000Z"),
        }),
      },
    ]);

    const result = await new LinkedPlayerCurrentReconcileService().reconcile(baseInput());

    expect(result.refreshAttempted).toBe(1);
    expect(playerCurrentServiceMock.refreshCurrentPlayersFromLiveTags).toHaveBeenCalledWith(
      expect.objectContaining({ playerTags: [missingTag] }),
    );
  });

  it("refreshes stale existing unknown-membership rows", async () => {
    const unknownTag = "#PLAYERUNKNOWN";
    configureLinkedRows([
      {
        playerTag: unknownTag,
        current: makeCurrent({
          playerTag: unknownTag,
          currentClanTag: null,
          lastSource: "fwa_player_catalog",
          lastFetchedAt: new Date("2026-08-11T10:00:00.000Z"),
        }),
      },
    ]);

    const result = await new LinkedPlayerCurrentReconcileService().reconcile(baseInput());

    expect(result.unknownMembershipCandidates).toBe(1);
    expect(result.staleOutsideOrClanlessCandidates).toBe(0);
    expect(playerCurrentServiceMock.refreshCurrentPlayersFromLiveTags).toHaveBeenCalledWith(
      expect.objectContaining({ playerTags: [unknownTag] }),
    );
  });

  it("does not refresh a recently fetched unknown-membership row", async () => {
    const unknownTag = "#PLAYERUNKNOWNFRESH";
    configureLinkedRows([
      {
        playerTag: unknownTag,
        current: makeCurrent({
          playerTag: unknownTag,
          currentClanTag: null,
          lastSource: "todo_snapshot",
          lastFetchedAt: new Date("2026-08-11T11:30:00.000Z"),
        }),
      },
    ]);

    const result = await new LinkedPlayerCurrentReconcileService().reconcile(baseInput());

    expect(result.unknownMembershipCandidates).toBe(0);
    expect(result.refreshAttempted).toBe(0);
    expect(playerCurrentServiceMock.refreshCurrentPlayersFromLiveTags).not.toHaveBeenCalled();
  });

  it("does not re-fetch linked players already observed in a tracked roster", async () => {
    const playerTag = "#PLAYERG";
    configureLinkedRows([
      { playerTag, current: makeCurrent({ playerTag, currentClanTag: "#CLANA" }) },
    ]);

    const result = await new LinkedPlayerCurrentReconcileService().reconcile(
      baseInput({ observedTrackedClans: [{ clanTag: "#CLANA", memberTags: [playerTag] }] }),
    );

    expect(result.alreadyObservedTrackedPlayersSkipped).toBe(1);
    expect(result.refreshAttempted).toBe(0);
    expect(playerCurrentServiceMock.refreshCurrentPlayersFromLiveTags).not.toHaveBeenCalled();
  });

  it("does not infer departure from a tracked clan whose observation failed", async () => {
    const playerTag = "#PLAYERH";
    configureLinkedRows([
      { playerTag, current: makeCurrent({ playerTag, currentClanTag: "#CLANA" }) },
    ]);

    const result = await new LinkedPlayerCurrentReconcileService().reconcile(
      baseInput({
        successfullyObservedTrackedClanTags: [],
        observedTrackedClans: [],
        failedTrackedClanTags: ["#CLANA"],
      }),
    );

    expect(result.departureCandidates).toBe(0);
    expect(result.refreshAttempted).toBe(0);
    expect(result.failedTrackedClanTags).toEqual(["#CLANA"]);
  });

  it("prioritizes departures before routine stale maintenance and reports the batch deferral", async () => {
    const departureTags = ["#PLAYERI", "#PLAYERJ"];
    const routineTag = "#PLAYERK";
    configureLinkedRows([
      ...departureTags.map((playerTag) => ({
        playerTag,
        current: makeCurrent({ playerTag, currentClanTag: "#CLANA" }),
      })),
      {
        playerTag: routineTag,
        current: makeCurrent({ playerTag: routineTag, currentClanTag: "#CLANX" }),
      },
    ]);

    const result = await new LinkedPlayerCurrentReconcileService().reconcile(
      baseInput({ batchSize: 2 }),
    );

    expect(result.departureCandidates).toBe(2);
    expect(result.staleOutsideOrClanlessCandidates).toBe(1);
    expect(result.deferredByBatchBound).toBe(1);
    expect(playerCurrentServiceMock.refreshCurrentPlayersFromLiveTags).toHaveBeenCalledWith(
      expect.objectContaining({ playerTags: departureTags }),
    );
  });

  function configureFailingTags(failing: Set<string>): void {
    playerCurrentServiceMock.refreshCurrentPlayersFromLiveTags.mockImplementation(
      async (input: { playerTags: string[] }) => {
        const failedPlayerTags = input.playerTags.filter((tag) => failing.has(tag));
        return {
          playerCount: input.playerTags.length,
          successCount: input.playerTags.length - failedPlayerTags.length,
          failedPlayerTags,
          deferredPlayerTags: [],
        };
      },
    );
  }

  const requestedTags = (call: number): string[] =>
    playerCurrentServiceMock.refreshCurrentPlayersFromLiveTags.mock.calls[call][0].playerTags;
  const minutesLater = (minutes: number) => new Date(NOW.getTime() + minutes * 60 * 1000);

  it("does not let permanently failing tags monopolize the batch", async () => {
    // Failing tags have no PlayerCurrent row, so they outrank the routine rows by priority.
    const failingTags = Array.from({ length: 20 }, (_, i) => `#DEAD${String(i).padStart(2, "0")}`);
    const routineTags = Array.from({ length: 10 }, (_, i) => `#LIVE${String(i).padStart(2, "0")}`);
    const routineRows = routineTags.map((playerTag) => ({
      playerTag,
      current: makeCurrent({ playerTag, currentClanTag: "#CLANX" }),
    }));
    configureLinkedRows([
      ...failingTags.map((playerTag) => ({ playerTag, current: null })),
      ...routineRows,
    ]);
    playerCurrentServiceMock.refreshCurrentPlayersFromLiveTags.mockImplementation(
      async (input: { playerTags: string[] }) => {
        // A successful refresh makes the row fresh; a failed one leaves no trace.
        for (const row of routineRows) {
          if (input.playerTags.includes(row.playerTag)) {
            row.current.lastFetchedAt = minutesLater(24 * 60);
          }
        }
        const failedPlayerTags = input.playerTags.filter((tag) => failingTags.includes(tag));
        return {
          playerCount: input.playerTags.length,
          successCount: input.playerTags.length - failedPlayerTags.length,
          failedPlayerTags,
          deferredPlayerTags: [],
        };
      },
    );
    const service = new LinkedPlayerCurrentReconcileService();

    for (let cycle = 0; cycle < 4; cycle += 1) {
      await service.reconcile(baseInput({ batchSize: 10, now: minutesLater(cycle * 30) }));
    }

    const requested = [0, 1, 2, 3].flatMap(requestedTags);
    expect(routineTags.every((tag) => requested.includes(tag))).toBe(true);
    for (let call = 0; call < 4; call += 1) {
      expect(requestedTags(call).length).toBeLessThanOrEqual(10);
    }
    // 20 retries are due by the third cycle, yet never-failed tags still get the other slots.
    expect(requestedTags(2).filter((tag) => tag.startsWith("#LIVE"))).toHaveLength(6);
  });

  it("backs off a failing tag and retries it once the delay elapses", async () => {
    const playerTag = "#DEAD00";
    configureLinkedRows([{ playerTag, current: null }]);
    configureFailingTags(new Set([playerTag]));
    const service = new LinkedPlayerCurrentReconcileService();
    const run = (minutes: number) => service.reconcile(baseInput({ now: minutesLater(minutes) }));

    expect((await run(0)).refreshFailed).toBe(1);
    expect(await run(29)).toMatchObject({ refreshAttempted: 0, deferredByRetryBackoff: 1 });
    expect((await run(30)).refreshAttempted).toBe(1);
    // The second consecutive failure doubles the delay.
    expect((await run(89)).refreshAttempted).toBe(0);
    expect((await run(90)).refreshAttempted).toBe(1);
  });

  it("backs off a tag the API reports as not found without counting it as failed", async () => {
    const playerTag = "#DEAD00";
    configureLinkedRows([{ playerTag, current: null }]);
    playerCurrentServiceMock.refreshCurrentPlayersFromLiveTags.mockResolvedValue({
      playerCount: 1,
      successCount: 0,
      failedPlayerTags: [playerTag],
      deferredPlayerTags: [],
      notFoundPlayerTags: [playerTag],
    });
    const service = new LinkedPlayerCurrentReconcileService();

    expect(await service.reconcile(baseInput())).toMatchObject({
      refreshAttempted: 1,
      refreshFailed: 0,
      refreshNotFound: 1,
    });
    expect(await service.reconcile(baseInput())).toMatchObject({
      refreshAttempted: 0,
      deferredByRetryBackoff: 1,
    });
  });

  it("does not back off tags the queue deferred", async () => {
    const playerTag = "#DEAD00";
    configureLinkedRows([{ playerTag, current: null }]);
    playerCurrentServiceMock.refreshCurrentPlayersFromLiveTags.mockResolvedValue({
      playerCount: 1,
      successCount: 0,
      failedPlayerTags: [playerTag],
      deferredPlayerTags: [playerTag],
    });
    const service = new LinkedPlayerCurrentReconcileService();

    expect(await service.reconcile(baseInput())).toMatchObject({
      refreshFailed: 0,
      refreshDeferred: 1,
    });
    expect((await service.reconcile(baseInput())).refreshAttempted).toBe(1);
  });

  it("uses the default bounded maintenance batch", async () => {
    expect(DEFAULT_LINKED_PLAYER_RECONCILE_BATCH_SIZE).toBe(100);
  });
});
