import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const prismaMock = vi.hoisted(() => ({
  cwlTrackedClan: {
    findFirst: vi.fn(),
    findMany: vi.fn(),
    createMany: vi.fn(),
    updateMany: vi.fn(),
    deleteMany: vi.fn(),
  },
  cwlPlayerClanSeason: {
    deleteMany: vi.fn(),
  },
  cwlEventClan: {
    findMany: vi.fn(),
  },
  cwlRotationPlan: {
    updateMany: vi.fn(),
  },
  $transaction: vi.fn(async (arg: any) => {
    if (typeof arg === "function") {
      return arg(txMock);
    }
    if (Array.isArray(arg)) {
      return Promise.all(arg);
    }
    return arg;
  }),
}));

const txMock = vi.hoisted(() => ({
  cwlTrackedClan: {
    findFirst: vi.fn(),
    findMany: vi.fn(),
    createMany: vi.fn(),
    deleteMany: vi.fn(),
    updateMany: vi.fn(),
  },
  cwlPlayerClanSeason: {
    deleteMany: vi.fn(),
  },
  cwlRotationPlan: {
    updateMany: vi.fn(),
  },
}));

vi.mock("../src/prisma", () => ({
  prisma: prismaMock,
}));

const queueContextMock = vi.hoisted(() => ({
  runWithCoCQueueContext: vi.fn(async (_context: unknown, run: () => Promise<unknown>) => run()),
}));

const memberRefreshMock = vi.hoisted(() => vi.fn().mockResolvedValue({
  clanCount: 0,
  rowCount: 0,
  changedRowCount: 0,
  failedClans: [],
}));

vi.mock("../src/services/CoCQueueContext", () => ({
  runWithCoCQueueContext: queueContextMock.runWithCoCQueueContext,
}));

vi.mock("../src/services/fwa-feeds/FwaClanMembersSyncService", () => ({
  FwaClanMembersSyncService: class {
    refreshCurrentClanMembersForClanTags = memberRefreshMock;
  },
}));

import {
  addCwlClanTagsForSeason,
  ensureAndHydrateCwlTrackedClanMetadataForSeason,
  hydrateMissingCwlClanNamesForSeason,
  removeTrackedClanTagFromRegistries,
  refreshCwlTrackedClanMetadataForSeason,
  rolloverCwlTrackedClanRegistryForSeason,
} from "../src/services/CwlRegistryService";
import { refreshCwlTrackedClanDetailedDisplayWithQueueContext } from "../src/services/TrackedClanListService";

describe("CwlRegistryService helpers", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    memberRefreshMock.mockResolvedValue({
      clanCount: 0,
      rowCount: 0,
      changedRowCount: 0,
      failedClans: [],
    });
    prismaMock.cwlTrackedClan.findFirst.mockReset();
    prismaMock.cwlTrackedClan.findMany.mockReset();
    prismaMock.cwlTrackedClan.createMany.mockReset();
    prismaMock.cwlTrackedClan.updateMany.mockReset();
    prismaMock.cwlTrackedClan.deleteMany.mockReset();
    prismaMock.cwlEventClan.findMany.mockReset();
    prismaMock.cwlPlayerClanSeason.deleteMany.mockReset();
    prismaMock.cwlRotationPlan.updateMany.mockReset();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-03-26T00:00:00.000Z"));
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    txMock.cwlTrackedClan.findFirst.mockImplementation((...args: any[]) => prismaMock.cwlTrackedClan.findFirst(...args));
    txMock.cwlTrackedClan.findMany.mockImplementation((...args: any[]) => prismaMock.cwlTrackedClan.findMany(...args));
    txMock.cwlTrackedClan.createMany.mockImplementation((...args: any[]) => prismaMock.cwlTrackedClan.createMany(...args));
    txMock.cwlTrackedClan.deleteMany.mockImplementation((...args: any[]) => prismaMock.cwlTrackedClan.deleteMany(...args));
    txMock.cwlTrackedClan.updateMany.mockImplementation((...args: any[]) => prismaMock.cwlTrackedClan.updateMany(...args));
    txMock.cwlPlayerClanSeason.deleteMany.mockImplementation((...args: any[]) => prismaMock.cwlPlayerClanSeason.deleteMany(...args));
    txMock.cwlRotationPlan.updateMany.mockImplementation((...args: any[]) => prismaMock.cwlRotationPlan.updateMany(...args));

    prismaMock.cwlTrackedClan.findMany.mockResolvedValue([]);
    prismaMock.cwlTrackedClan.findFirst.mockResolvedValue(null);
    prismaMock.cwlTrackedClan.createMany.mockResolvedValue({ count: 0 });
    prismaMock.cwlTrackedClan.updateMany.mockResolvedValue({ count: 0 });
    prismaMock.cwlTrackedClan.deleteMany.mockResolvedValue({ count: 0 });
    prismaMock.cwlPlayerClanSeason.deleteMany.mockResolvedValue({ count: 0 });
    prismaMock.cwlEventClan.findMany.mockImplementation(async (args: any) => {
      const clanTags = Array.isArray(args?.where?.clanTag?.in) ? args.where.clanTag.in : [];
      return clanTags.map((clanTag: string) => ({
        clanTag,
        eventInstance: {
          id: `event-${clanTag.replace(/[^A-Z0-9]/g, "").toLowerCase()}`,
          season: "2026-03",
          anchorWarTag: `#WAR${clanTag.slice(-2)}`,
          firstObservedAt: new Date("2026-03-01T00:00:00.000Z"),
          lastObservedAt: new Date("2026-03-01T00:00:00.000Z"),
        },
      }));
    });
    prismaMock.cwlRotationPlan.updateMany.mockResolvedValue({ count: 0 });
    txMock.cwlTrackedClan.findFirst.mockResolvedValue(null);
    txMock.cwlTrackedClan.deleteMany.mockResolvedValue({ count: 0 });
    txMock.cwlPlayerClanSeason.deleteMany.mockResolvedValue({ count: 0 });
    txMock.cwlRotationPlan.updateMany.mockResolvedValue({ count: 0 });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("rolls the latest populated CWL registry season forward into an empty target season and stays idempotent", async () => {
    const julyRows = [
      {
        tag: "#PYLQ0289",
        name: "CWL Alpha",
        leagueLabel: "Champion League I",
      },
      {
        tag: "#QGRJ2222",
        name: "CWL Beta",
        leagueLabel: "Master League I",
      },
    ];
    const firstTx = {
      cwlTrackedClan: {
        findFirst: vi.fn(async (args: any) => {
          if (args?.where?.season === "2026-07") return null;
          if (args?.where?.season?.lt === "2026-07") {
            return { id: "source-season-row", season: "2026-06" } as any;
          }
          return null;
        }),
        findMany: vi.fn(async (args: any) => {
          if (args?.where?.season === "2026-06") return julyRows;
          return [];
        }),
        createMany: vi.fn(async () => ({ count: 2 })),
      },
    } as any;
    prismaMock.$transaction.mockImplementationOnce(async (callback: any) => callback(firstTx));

    const result = await rolloverCwlTrackedClanRegistryForSeason({ season: "2026-07" });

    expect(firstTx.cwlTrackedClan.createMany).toHaveBeenCalledWith({
      data: [
        { season: "2026-07", tag: "#PYLQ0289", name: "CWL Alpha", leagueLabel: "Champion League I" },
        { season: "2026-07", tag: "#QGRJ2222", name: "CWL Beta", leagueLabel: "Master League I" },
      ],
      skipDuplicates: true,
    });

    expect(result).toMatchObject({
      targetSeason: "2026-07",
      sourceSeason: "2026-06",
      copiedCount: 2,
      skippedReason: null,
    });

    const secondTx = {
      cwlTrackedClan: {
        findFirst: vi.fn(async (args: any) => {
          if (args?.where?.season === "2026-07") return { id: "target-season-row" } as any;
          if (args?.where?.season?.lt === "2026-07") {
            return { id: "source-season-row", season: "2026-06" } as any;
          }
          return null;
        }),
        findMany: vi.fn(async () => julyRows),
        createMany: vi.fn(),
      },
    } as any;
    prismaMock.$transaction.mockImplementationOnce(async (callback: any) => callback(secondTx));

    const secondResult = await rolloverCwlTrackedClanRegistryForSeason({ season: "2026-07" });
    expect(secondResult).toMatchObject({
      targetSeason: "2026-07",
      sourceSeason: null,
      copiedCount: 0,
      skippedReason: "target_season_already_populated",
    });
    expect(firstTx.cwlTrackedClan.createMany).toHaveBeenCalledTimes(1);
    expect(secondTx.cwlTrackedClan.createMany).not.toHaveBeenCalled();

    const logLines = (console.info as unknown as { mock: { calls: unknown[][] } }).mock.calls.map((call) =>
      String(call[0] ?? ""),
    );
    expect(logLines.some((line) => line.includes("event=cwl_registry_rollover"))).toBe(true);
    expect(logLines.some((line) => line.includes("target_season=2026-07"))).toBe(true);
    expect(logLines.some((line) => line.includes("source_season=2026-06"))).toBe(true);
    expect(logLines.some((line) => line.includes("copied_count=2"))).toBe(true);
    expect(logLines.some((line) => line.includes("duration_ms="))).toBe(true);
  });

  it("does not merge a prior CWL registry into an already populated target season", async () => {
    const tx = {
      cwlTrackedClan: {
        findFirst: vi.fn(async (args: any) => {
          if (args?.where?.season === "2026-07") return { id: "target-season-row" } as any;
          if (args?.where?.season?.lt === "2026-07") return { id: "source-season-row", season: "2026-06" } as any;
          return null;
        }),
        findMany: vi.fn(),
        createMany: vi.fn(),
      },
    } as any;
    prismaMock.$transaction.mockImplementationOnce(async (callback: any) => callback(tx));

    const result = await rolloverCwlTrackedClanRegistryForSeason({ season: "2026-07" });

    expect(result).toMatchObject({
      targetSeason: "2026-07",
      sourceSeason: null,
      copiedCount: 0,
      skippedReason: "target_season_already_populated",
    });
    expect(tx.cwlTrackedClan.findMany).not.toHaveBeenCalled();
    expect(tx.cwlTrackedClan.createMany).not.toHaveBeenCalled();
  });

  it("creates new CWL rows with null names when clan lookups are unavailable", async () => {
    prismaMock.cwlTrackedClan.findMany.mockResolvedValueOnce([]);
    prismaMock.cwlRotationPlan.updateMany.mockResolvedValue({ count: 2 });

    const result = await addCwlClanTagsForSeason({
      rawTags: "[#PYLQ0289,#QGRJ2222]",
      season: "2026-03",
    });

    expect(prismaMock.cwlTrackedClan.createMany).toHaveBeenCalledWith({
      data: [
        { season: "2026-03", tag: "#PYLQ0289", name: null, leagueLabel: null },
        { season: "2026-03", tag: "#QGRJ2222", name: null, leagueLabel: null },
      ],
      skipDuplicates: true,
    });
    expect(txMock.cwlRotationPlan.updateMany).toHaveBeenCalledWith({
      where: {
        season: "2026-03",
        isActive: true,
        OR: [
          { clanTag: "#PYLQ0289", eventInstanceId: "event-pylq0289" },
          { clanTag: "#QGRJ2222", eventInstanceId: "event-qgrj2222" },
        ],
      },
      data: {
        isActive: false,
      },
    });
    expect(result).toEqual({
      season: "2026-03",
      added: ["#PYLQ0289", "#QGRJ2222"],
      alreadyExisting: [],
      invalid: [],
      duplicateInRequest: [],
    });
  });

  it("keeps result buckets correct for existing, invalid, and duplicate tags", async () => {
    prismaMock.cwlTrackedClan.findMany.mockResolvedValueOnce([{ tag: "#QGRJ2222" }]);
    prismaMock.cwlRotationPlan.updateMany.mockResolvedValue({ count: 1 });

    const result = await addCwlClanTagsForSeason({
      rawTags: "[#PYLQ0289,QGRJ2222,BADTAG,#PYLQ0289]",
      season: "2026-03",
    });

    expect(result.added).toEqual(["#PYLQ0289"]);
    expect(result.alreadyExisting).toEqual(["#QGRJ2222"]);
    expect(result.invalid).toEqual(["BADTAG"]);
    expect(result.duplicateInRequest).toEqual(["#PYLQ0289"]);
    expect(txMock.cwlRotationPlan.updateMany).toHaveBeenCalledWith({
      where: {
        season: "2026-03",
        isActive: true,
        OR: [{ clanTag: "#PYLQ0289", eventInstanceId: "event-pylq0289" }],
      },
      data: {
        isActive: false,
      },
    });
  });

  it("hydrates missing clan names only when lookups succeed and skips failures", async () => {
    prismaMock.cwlTrackedClan.findMany
      .mockResolvedValueOnce([{ tag: "#PYLQ0289" }, { tag: "#QGRJ2222" }])
      .mockResolvedValueOnce([{ tag: "#PYLQ0289" }, { tag: "#QGRJ2222" }]);
    const cocService = {
      getClan: vi.fn(async (tag: string) => {
        if (tag === "#PYLQ0289") {
          return { name: "CWL Alpha", warLeague: { name: "Champion League II" } };
        }
        throw new Error("boom");
      }),
    };

    await hydrateMissingCwlClanNamesForSeason({
      rawTags: "[#PYLQ0289,#QGRJ2222]",
      season: "2026-03",
      cocService: cocService as any,
    });

    expect(prismaMock.cwlTrackedClan.updateMany).toHaveBeenCalledTimes(1);
    expect(prismaMock.cwlTrackedClan.updateMany).toHaveBeenCalledWith({
      where: {
        season: "2026-03",
        tag: "#PYLQ0289",
        OR: [{ name: null }, { name: "" }, { leagueLabel: null }, { leagueLabel: "" }],
      },
      data: {
        name: "CWL Alpha",
        leagueLabel: "Champion League II",
      },
    });

    const infoLogs = (console.info as unknown as { mock: { calls: unknown[][] } }).mock.calls.map(
      (call) => String(call[0] ?? ""),
    );
    expect(infoLogs.some((line) => line.includes("stage=cwl_tags_name_hydration_started"))).toBe(
      true,
    );
    expect(
      infoLogs.some((line) => line.includes("stage=cwl_tags_name_lookup")),
    ).toBe(true);
    expect(
      infoLogs.some((line) => line.includes("stage=cwl_tags_name_hydration_completed")),
    ).toBe(true);
  });

  it("does not throw when clan-name hydration lookups fail or time out", async () => {
    prismaMock.cwlTrackedClan.findMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ tag: "#PYLQ0289" }]);
    const cocService = {
      getClan: vi.fn().mockImplementation(
        () => new Promise(() => {
          /* intentionally unresolved */
        }),
      ),
    };

    const promise = hydrateMissingCwlClanNamesForSeason({
      rawTags: "[#PYLQ0289]",
      season: "2026-03",
      cocService: cocService as any,
    });

    await vi.advanceTimersByTimeAsync(5_000);
    await promise;

    expect(cocService.getClan).toHaveBeenCalledWith("#PYLQ0289");
    expect(prismaMock.cwlTrackedClan.updateMany).not.toHaveBeenCalled();
  });

  it("ensures tracked CWL rows and hydrates clan name and league label in one pass", async () => {
    prismaMock.cwlTrackedClan.findMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ tag: "#PYLQ0289" }, { tag: "#QGRJ2222" }]);
    prismaMock.cwlTrackedClan.createMany.mockResolvedValue({ count: 2 });
    prismaMock.cwlRotationPlan.updateMany.mockResolvedValue({ count: 2 });
    prismaMock.cwlTrackedClan.updateMany.mockResolvedValue({ count: 1 });
    const cocService = {
      getClan: vi.fn(async (tag: string) => ({
        name: tag === "#PYLQ0289" ? "CWL Alpha" : "CWL Beta",
        warLeague: { name: tag === "#PYLQ0289" ? "Champion League II" : "Champion League I" },
      })),
    };

    const result = await ensureAndHydrateCwlTrackedClanMetadataForSeason({
      clanTags: ["#PYLQ0289", "#QGRJ2222"],
      season: "2026-03",
      cocService: cocService as any,
    });

    expect(prismaMock.cwlTrackedClan.createMany).toHaveBeenCalledWith({
      data: [
        { season: "2026-03", tag: "#PYLQ0289", name: null, leagueLabel: null },
        { season: "2026-03", tag: "#QGRJ2222", name: null, leagueLabel: null },
      ],
      skipDuplicates: true,
    });
    expect(cocService.getClan).toHaveBeenCalledWith("#PYLQ0289");
    expect(cocService.getClan).toHaveBeenCalledWith("#QGRJ2222");
    expect(prismaMock.cwlTrackedClan.updateMany).toHaveBeenCalledWith({
      where: {
        season: "2026-03",
        tag: "#PYLQ0289",
        OR: [{ name: null }, { name: "" }, { leagueLabel: null }, { leagueLabel: "" }],
      },
      data: {
        name: "CWL Alpha",
        leagueLabel: "Champion League II",
      },
    });
    expect(prismaMock.cwlTrackedClan.updateMany).toHaveBeenCalledWith({
      where: {
        season: "2026-03",
        tag: "#QGRJ2222",
        OR: [{ name: null }, { name: "" }, { leagueLabel: null }, { leagueLabel: "" }],
      },
      data: {
        name: "CWL Beta",
        leagueLabel: "Champion League I",
      },
    });
    expect(result).toEqual({
      season: "2026-03",
      requestedCount: 2,
      ensuredCount: 2,
      hydratedCount: 2,
      skippedCount: 0,
    });
    expect(txMock.cwlRotationPlan.updateMany).toHaveBeenCalledWith({
      where: {
        season: "2026-03",
        isActive: true,
        OR: [
          { clanTag: "#PYLQ0289", eventInstanceId: "event-pylq0289" },
          { clanTag: "#QGRJ2222", eventInstanceId: "event-qgrj2222" },
        ],
      },
      data: {
        isActive: false,
      },
    });
  });

  it("force refreshes CWL tracked clan metadata even when current values are already populated", async () => {
    prismaMock.cwlRotationPlan.updateMany.mockResolvedValue({ count: 0 });
    prismaMock.cwlTrackedClan.findMany.mockResolvedValueOnce([{ tag: "#PYLQ0289" }]);
    prismaMock.cwlTrackedClan.updateMany.mockResolvedValue({ count: 1 });
    const cocService = {
      getClan: vi.fn(async () => ({
        name: "CWL Alpha",
        warLeague: { name: "Champion League I" },
      })),
    };

    const result = await refreshCwlTrackedClanMetadataForSeason({
      clanTags: ["#PYLQ0289"],
      season: "2026-03",
      cocService: cocService as any,
    });

    expect(cocService.getClan).toHaveBeenCalledWith("#PYLQ0289");
    expect(prismaMock.cwlTrackedClan.createMany).not.toHaveBeenCalled();
    expect(prismaMock.cwlTrackedClan.updateMany).toHaveBeenCalledWith({
      where: {
        season: "2026-03",
        tag: "#PYLQ0289",
      },
      data: {
        name: "CWL Alpha",
        leagueLabel: "Champion League I",
      },
    });
    expect(result).toEqual({
      season: "2026-03",
      requestedCount: 1,
      ensuredCount: 0,
      hydratedCount: 1,
      skippedCount: 0,
    });
    expect(prismaMock.cwlRotationPlan.updateMany).not.toHaveBeenCalled();
    expect(prismaMock.cwlTrackedClan.createMany).not.toHaveBeenCalled();
  });

  it("copies prior-season leagues, refreshes and renders the new target-season league, and preserves it when a later lookup fails", async () => {
    const tag = "#PYLQ0289";
    const records = [
      {
        season: "2026-06",
        tag,
        name: "CWL Alpha",
        leagueLabel: "Champion League I",
        createdAt: new Date("2026-06-01T00:00:00.000Z"),
      },
    ];
    const findFirstRegistryRow = async (args: any) => {
      const season = args?.where?.season;
      if (typeof season === "string") {
        const row = records.find((record) => record.season === season);
        return row ? { id: `${row.season}:${row.tag}`, season: row.season } : null;
      }
      if (season?.lt) {
        const row = records
          .filter((record) => record.season < season.lt)
          .sort((left, right) => right.season.localeCompare(left.season))[0];
        return row ? { season: row.season } : null;
      }
      return null;
    };
    const findRegistryRows = async (args: any) => records.filter(
      (record) => record.season === args?.where?.season,
    );
    const createRegistryRows = async (args: any) => {
      for (const row of args.data) {
        if (!records.some((record) => record.season === row.season && record.tag === row.tag)) {
          records.push({ ...row, createdAt: new Date("2026-07-01T00:00:00.000Z") });
        }
      }
      return { count: args.data.length };
    };
    prismaMock.cwlTrackedClan.findFirst.mockImplementation(findFirstRegistryRow);
    prismaMock.cwlTrackedClan.findMany.mockImplementation(findRegistryRows);
    prismaMock.cwlTrackedClan.createMany.mockImplementation(createRegistryRows);
    prismaMock.cwlTrackedClan.updateMany.mockImplementation(async (args: any) => {
      const row = records.find(
        (record) => record.season === args.where.season && record.tag === args.where.tag,
      );
      if (!row) return { count: 0 };
      Object.assign(row, args.data);
      return { count: 1 };
    });
    txMock.cwlTrackedClan.findFirst.mockImplementation(findFirstRegistryRow);
    txMock.cwlTrackedClan.findMany.mockImplementation(findRegistryRows);
    txMock.cwlTrackedClan.createMany.mockImplementation(createRegistryRows);
    prismaMock.cwlEventClan.findMany.mockResolvedValue([]);

    const rollover = await rolloverCwlTrackedClanRegistryForSeason({ season: "2026-07" });
    expect(rollover).toMatchObject({ sourceSeason: "2026-06", copiedCount: 1 });
    expect(records.find((record) => record.season === "2026-07")?.leagueLabel).toBe("Champion League I");

    const cocService = {
      getClan: vi.fn().mockResolvedValue({
        name: "CWL Alpha",
        warLeague: { name: "Master League II" },
      }),
      getClanWarLeagueGroup: vi.fn().mockResolvedValue(null),
    };
    const refreshed = await refreshCwlTrackedClanDetailedDisplayWithQueueContext({
      season: "2026-07",
      cocService: cocService as any,
    });
    expect(refreshed.rows).toMatchObject([
      { season: "2026-07", tag, name: "CWL Alpha", leagueLabel: "Master League II" },
    ]);
    expect(records.find((record) => record.season === "2026-07")?.leagueLabel).toBe("Master League II");

    cocService.getClan.mockRejectedValueOnce(new Error("metadata unavailable"));
    const afterUnavailableRefresh = await refreshCwlTrackedClanDetailedDisplayWithQueueContext({
      season: "2026-07",
      cocService: cocService as any,
    });
    expect(afterUnavailableRefresh.rows).toMatchObject([
      { season: "2026-07", tag, name: "CWL Alpha", leagueLabel: "Master League II" },
    ]);
  });

  it("deactivates stale active CWL plans during refresh when missing tracked rows are recreated", async () => {
    prismaMock.cwlTrackedClan.findMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ tag: "#PYLQ0289" }]);
    prismaMock.cwlTrackedClan.createMany.mockResolvedValue({ count: 1 });
    prismaMock.cwlRotationPlan.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.cwlTrackedClan.updateMany.mockResolvedValue({ count: 1 });
    const cocService = {
      getClan: vi.fn(async () => ({
        name: "CWL Alpha",
        warLeague: { name: "Champion League I" },
      })),
    };

    const result = await refreshCwlTrackedClanMetadataForSeason({
      clanTags: ["#PYLQ0289"],
      season: "2026-03",
      cocService: cocService as any,
    });

    expect(txMock.cwlRotationPlan.updateMany).toHaveBeenCalledWith({
      where: {
        season: "2026-03",
        isActive: true,
        OR: [{ clanTag: "#PYLQ0289", eventInstanceId: "event-pylq0289" }],
      },
      data: {
        isActive: false,
      },
    });
    expect(result).toEqual({
      season: "2026-03",
      requestedCount: 1,
      ensuredCount: 1,
      hydratedCount: 1,
      skippedCount: 0,
    });
  });

  it("does not update rotation plans for empty or invalid CWL tag input", async () => {
    const emptyResult = await addCwlClanTagsForSeason({
      rawTags: "   ",
      season: "2026-03",
    });
    const invalidResult = await addCwlClanTagsForSeason({
      rawTags: "[BADTAG,***]",
      season: "2026-03",
    });

    expect(emptyResult).toEqual({
      season: "2026-03",
      added: [],
      alreadyExisting: [],
      invalid: [],
      duplicateInRequest: [],
    });
    expect(invalidResult).toEqual({
      season: "2026-03",
      added: [],
      alreadyExisting: [],
      invalid: ["BADTAG", "***"],
      duplicateInRequest: [],
    });
    expect(prismaMock.cwlRotationPlan.updateMany).not.toHaveBeenCalled();
    expect(prismaMock.cwlTrackedClan.createMany).not.toHaveBeenCalled();
  });

  it("deactivates current-season active CWL rotation plans when a tracked clan is removed", async () => {
    txMock.cwlTrackedClan.findFirst.mockResolvedValue({ id: "tracked-1" } as any);
    txMock.cwlTrackedClan.deleteMany.mockResolvedValue({ count: 1 });
    txMock.cwlPlayerClanSeason.deleteMany.mockResolvedValue({ count: 2 });
    txMock.cwlRotationPlan.updateMany.mockResolvedValue({ count: 3 });

    const result = await removeTrackedClanTagFromRegistries({
      tag: "#2QG2C08UP",
      type: "CWL",
      season: "2026-03",
    });

    expect(prismaMock.$transaction).toHaveBeenCalledTimes(1);
    expect(txMock.cwlTrackedClan.findFirst).toHaveBeenCalledWith({
      where: {
        season: "2026-03",
        tag: "#2QG2C08UP",
      },
      select: { id: true },
    });
    expect(txMock.cwlTrackedClan.deleteMany).toHaveBeenCalledWith({
      where: {
        season: "2026-03",
        tag: "#2QG2C08UP",
      },
    });
    expect(txMock.cwlPlayerClanSeason.deleteMany).toHaveBeenCalledWith({
      where: {
        season: "2026-03",
        cwlClanTag: "#2QG2C08UP",
      },
    });
    expect(txMock.cwlRotationPlan.updateMany).toHaveBeenCalledWith({
      where: {
        season: "2026-03",
        isActive: true,
        OR: [{ clanTag: "#2QG2C08UP", eventInstanceId: "event-2qg2c08up" }],
      },
      data: {
        isActive: false,
      },
    });
    expect(result).toEqual({
      outcome: "removed",
      tag: "#2QG2C08UP",
      removedFrom: "CWL",
      season: "2026-03",
      removedCount: 3,
    });
  });

  it("keeps inactive and other-season CWL rotation plans untouched when a tracked clan is removed", async () => {
    txMock.cwlTrackedClan.findFirst.mockResolvedValue({ id: "tracked-1" } as any);
    txMock.cwlTrackedClan.deleteMany.mockResolvedValue({ count: 1 });
    txMock.cwlPlayerClanSeason.deleteMany.mockResolvedValue({ count: 0 });
    txMock.cwlRotationPlan.updateMany.mockResolvedValue({ count: 1 });

    await removeTrackedClanTagFromRegistries({
      tag: "#2QG2C08UP",
      type: "CWL",
      season: "2026-03",
    });

    expect(txMock.cwlRotationPlan.updateMany).toHaveBeenCalledTimes(1);
    expect(txMock.cwlRotationPlan.updateMany).toHaveBeenCalledWith({
      where: {
        season: "2026-03",
        isActive: true,
        OR: [{ clanTag: "#2QG2C08UP", eventInstanceId: "event-2qg2c08up" }],
      },
      data: {
        isActive: false,
      },
    });
  });
});
