import { beforeEach, describe, expect, it, vi } from "vitest";
import { GoogleSheetsService } from "../src/services/GoogleSheetsService";
import {
  CompoAdviceService,
  countRushedCompoMembers,
  type CompoAdviceReadResult,
  type CompoAdviceReadyResult,
} from "../src/services/CompoAdviceService";
import { loadCompoActualStateContext } from "../src/services/CompoActualStateService";
import { computeHeatMapRefContentHash } from "../src/helper/heatMapRefRebuild";
import { installLegacyHeatMapRefBucketTargetMock } from "./heatMapRefTestHelpers";
import { computeClanMembersSnapshotHash, toPersistedClanMembersSnapshotRow } from "../src/services/fwa-feeds/clanMembersSnapshot";

const prismaMock = vi.hoisted(() => ({
  $transaction: vi.fn((queries: Promise<unknown>[]) => Promise.all(queries)),
  trackedClan: {
    findMany: vi.fn(),
  },
  fwaClanMemberCurrent: {
    findMany: vi.fn(),
  },
  fwaPlayerCatalog: {
    findMany: vi.fn(),
  },
  playerCurrent: {
    findMany: vi.fn(),
  },
  externalPlayerWeightCurrent: {
    findMany: vi.fn(),
  },
  fwaClanCatalog: {
    findMany: vi.fn(),
  },
  fwaWarMemberCurrent: {
    findMany: vi.fn(),
  },
  fwaTrackedClanWarRosterCurrent: {
    findMany: vi.fn(),
  },
  fwaTrackedClanWarRosterMemberCurrent: {
    findMany: vi.fn(),
  },
  fwaClanMatchStatsCurrent: {
    findMany: vi.fn(),
  },
  $queryRaw: vi.fn(),
  heatMapRef: {
    findMany: vi.fn(),
  },
  heatMapRefBucketTarget: {
    findMany: vi.fn(),
  },
  weightInputDeferment: {
    findMany: vi.fn(),
  },
  fwaFeedSyncState: {
    findMany: vi.fn(),
  },
}));

vi.mock("../src/prisma", () => ({
  prisma: prismaMock,
}));

function makeTrackedClan(tag: string, name: string) {
  return {
    tag,
    name,
  };
}

function makeHeatMapRef(input?: Partial<{
  weightMinInclusive: number;
  weightMaxInclusive: number;
  th18Count: number;
  th17Count: number;
  th16Count: number;
  th15Count: number;
  th14Count: number;
  th13Count: number;
  th12Count: number;
  th11Count: number;
  th10OrLowerCount: number;
}>) {
  return {
    weightMinInclusive: input?.weightMinInclusive ?? 0,
    weightMaxInclusive: input?.weightMaxInclusive ?? 9_999_999,
    th18Count: input?.th18Count ?? 0,
    th17Count: input?.th17Count ?? 0,
    th16Count: input?.th16Count ?? 0,
    th15Count: input?.th15Count ?? 0,
    th14Count: input?.th14Count ?? 0,
    th13Count: input?.th13Count ?? 0,
    th12Count: input?.th12Count ?? 0,
    th11Count: input?.th11Count ?? 0,
    th10OrLowerCount: input?.th10OrLowerCount ?? 0,
    sourceVersion: "test",
    refreshedAt: new Date("2026-04-12T00:00:00.000Z"),
  };
}

function makeCurrentMember(input: {
  clanTag: string;
  playerTag: string;
  playerName?: string;
  townHall?: number | null;
  weight: number;
  sourceSyncedAt?: Date;
}) {
  return {
    clanTag: input.clanTag,
    playerTag: input.playerTag,
    playerName: input.playerName ?? `Player ${input.playerTag}`,
    townHall: input.townHall ?? 18,
    weight: input.weight,
    sourceSyncedAt:
      input.sourceSyncedAt ?? new Date("2026-04-12T00:00:00.000Z"),
  };
}

function makeCatalog(input: { playerTag: string; latestKnownWeight: number }) {
  return {
    playerTag: input.playerTag,
    latestKnownWeight: input.latestKnownWeight,
  };
}

function makePlayerCurrent(input: { playerTag: string; currentWeight: number }) {
  return {
    playerTag: input.playerTag,
    currentWeight: input.currentWeight,
  };
}

function makeWarParent(input: {
  clanTag: string;
  clanName: string;
  rosterSize?: number;
  totalEffectiveWeight?: number | null;
  sourceUpdatedAt?: Date | null;
  observedAt?: Date;
}) {
  return {
    clanTag: input.clanTag,
    clanName: input.clanName,
    opponentTag: null,
    opponentName: null,
    rosterSize: input.rosterSize ?? 50,
    totalRawWeight: input.totalEffectiveWeight ?? 8_100_000,
    totalEffectiveWeight:
      input.totalEffectiveWeight === undefined ? 8_100_000 : input.totalEffectiveWeight,
    hasUnresolvedWeights: false,
    observedAt: input.observedAt ?? new Date("2026-04-12T00:00:00.000Z"),
    sourceUpdatedAt:
      input.sourceUpdatedAt === undefined
        ? new Date("2026-04-12T00:00:00.000Z")
        : input.sourceUpdatedAt,
    createdAt: new Date("2026-04-12T00:00:00.000Z"),
    updatedAt: new Date("2026-04-12T00:00:00.000Z"),
  };
}

function makeWarMember(input: {
  clanTag: string;
  position: number;
  rawWeight: number;
  effectiveWeight: number;
}) {
  return {
    clanTag: input.clanTag,
    position: input.position,
    playerTag: `#P${String(input.position).padStart(6, "0")}`,
    playerName: `Player ${input.position}`,
    townHall: 18,
    rawWeight: input.rawWeight,
    effectiveWeight: input.effectiveWeight,
    effectiveWeightStatus: "RAW",
    opponentTag: null,
    opponentName: null,
    createdAt: new Date("2026-04-12T00:00:00.000Z"),
    updatedAt: new Date("2026-04-12T00:00:00.000Z"),
  };
}

/** No operator has enabled a reference, which is the default. */
const service = () =>
  new CompoAdviceService({
    load: async () => ({ status: "UNAVAILABLE", reason: "not_activated", ageDays: null }),
  });

function ready(result: CompoAdviceReadResult): CompoAdviceReadyResult {
  if (result.kind !== "ready") throw new Error(result.message);
  return result;
}

describe("CompoAdviceService", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    prismaMock.trackedClan.findMany.mockReset();
    prismaMock.fwaClanMemberCurrent.findMany.mockReset();
    prismaMock.fwaPlayerCatalog.findMany.mockReset();
    prismaMock.playerCurrent.findMany.mockReset();
    prismaMock.externalPlayerWeightCurrent.findMany.mockReset().mockResolvedValue([]);
    prismaMock.fwaClanCatalog.findMany.mockReset();
    prismaMock.fwaWarMemberCurrent.findMany.mockReset();
    prismaMock.fwaTrackedClanWarRosterCurrent.findMany.mockReset();
    prismaMock.fwaTrackedClanWarRosterMemberCurrent.findMany.mockReset();
    prismaMock.fwaClanMatchStatsCurrent.findMany.mockReset();
    prismaMock.heatMapRef.findMany.mockReset();
    prismaMock.heatMapRefBucketTarget.findMany.mockReset();
    prismaMock.weightInputDeferment.findMany.mockReset();
    prismaMock.fwaFeedSyncState.findMany.mockReset();
    prismaMock.$queryRaw.mockReset();
    installLegacyHeatMapRefBucketTargetMock(prismaMock);
    prismaMock.fwaPlayerCatalog.findMany.mockResolvedValue([]);
    prismaMock.playerCurrent.findMany.mockResolvedValue([]);
    prismaMock.fwaClanCatalog.findMany.mockResolvedValue([]);
    prismaMock.fwaWarMemberCurrent.findMany.mockResolvedValue([]);
    prismaMock.fwaClanMatchStatsCurrent.findMany.mockResolvedValue([]);
    prismaMock.fwaFeedSyncState.findMany.mockImplementation(async (args: any) => {
      const memberResult = prismaMock.fwaClanMemberCurrent.findMany.mock.results.at(-1);
      const rows = memberResult?.type === "return" ? await memberResult.value : [];
      const byClan = new Map<string, any[]>();
      for (const row of rows as any[]) {
        const list = byClan.get(row.clanTag) ?? [];
        list.push(row);
        byClan.set(row.clanTag, list);
      }
      return (args?.where?.scopeKey?.in ?? []).map((scopeKey: string) => ({
        scopeKey,
        lastAttemptAt: new Date(),
        lastSuccessAt: new Date(),
        lastStatus: "SUCCESS",
        lastRowCount: byClan.get(scopeKey)?.length ?? 0,
        lastChangedRowCount: byClan.get(scopeKey)?.length ?? 0,
        lastContentHash: computeClanMembersSnapshotHash(
          (byClan.get(scopeKey) ?? []).map((row) => toPersistedClanMembersSnapshotRow(row)),
        ),
      }));
    });
    prismaMock.$queryRaw.mockImplementation(async () => {
      const last = prismaMock.heatMapRef.findMany.mock.results.at(-1);
      const refs = last?.type === "return" ? await last.value : [];
      return [{ value: JSON.stringify({
        version: 1,
        status: "validated",
        blockReasonCode: null,
        reason: null,
        validatedAtIso: "2026-04-12T00:00:00.000Z",
        updatedAtIso: "2026-04-12T00:00:00.000Z",
        contentHash: computeHeatMapRefContentHash(refs as never),
      }) }];
    });
  });

  it("uses link-list fallback weights before deferred and war fallbacks in ACTUAL advice", async () => {
    prismaMock.trackedClan.findMany.mockResolvedValue([
      makeTrackedClan("#AAA111", "Alpha Clan-actual"),
    ]);
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([
      makeCurrentMember({
        clanTag: "#AAA111",
        playerTag: "#P000002",
        playerName: "Feed",
        townHall: 15,
        weight: 145000,
      }),
      makeCurrentMember({
        clanTag: "#AAA111",
        playerTag: "#P000008",
        playerName: "Catalog",
        townHall: 15,
        weight: 0,
      }),
      makeCurrentMember({
        clanTag: "#AAA111",
        playerTag: "#P000009",
        playerName: "PlayerCurrent",
        townHall: 15,
        weight: 0,
      }),
      makeCurrentMember({
        clanTag: "#AAA111",
        playerTag: "#P000020",
        playerName: "Deferred",
        townHall: 15,
        weight: 0,
      }),
      makeCurrentMember({
        clanTag: "#AAA111",
        playerTag: "#P000028",
        playerName: "War",
        townHall: 15,
        weight: 0,
      }),
      makeCurrentMember({
        clanTag: "#AAA111",
        playerTag: "#P000088",
        playerName: "Missing",
        townHall: 15,
        weight: 0,
      }),
    ]);
    prismaMock.fwaPlayerCatalog.findMany.mockResolvedValue([
      makeCatalog({ playerTag: "#P000008", latestKnownWeight: 166000 }),
      makeCatalog({ playerTag: "#P000009", latestKnownWeight: 0 }),
      makeCatalog({ playerTag: "#P000020", latestKnownWeight: 0 }),
      makeCatalog({ playerTag: "#P000028", latestKnownWeight: 0 }),
      makeCatalog({ playerTag: "#P000088", latestKnownWeight: 0 }),
    ]);
    prismaMock.playerCurrent.findMany.mockResolvedValue([
      makePlayerCurrent({ playerTag: "#P000009", currentWeight: 177000 }),
      makePlayerCurrent({ playerTag: "#P000020", currentWeight: 0 }),
      makePlayerCurrent({ playerTag: "#P000028", currentWeight: 0 }),
      makePlayerCurrent({ playerTag: "#P000088", currentWeight: 0 }),
    ]);
    prismaMock.weightInputDeferment.findMany.mockResolvedValue([
      {
        scopeKey: "guild:guild-1|clan:AAA111",
        playerTag: "#P000020",
        deferredWeight: 136000,
        createdAt: new Date("2026-04-12T00:00:00.000Z"),
      },
    ]);
    prismaMock.fwaTrackedClanWarRosterMemberCurrent.findMany.mockResolvedValue([
      {
        clanTag: "#AAA111",
        playerTag: "#P000028",
        effectiveWeight: 174000,
        updatedAt: new Date("2026-04-12T00:00:00.000Z"),
      },
    ]);
    prismaMock.heatMapRef.findMany.mockResolvedValue([
      makeHeatMapRef({
        weightMinInclusive: 0,
        weightMaxInclusive: 1_000_000,
        th18Count: 2,
        th17Count: 1,
        th15Count: 1,
        th14Count: 1,
      }),
    ]);

    const result = await service().readAdvice({
      guildId: "guild-1",
      targetTag: "#AAA111",
      mode: "actual",
    });

    expect(ready(result).roster).toMatchObject({
      memberCount: 6,
      resolvedWeight: 798000,
      deferredWeightCount: 1,
      fallbackWeightCount: 2,
      unknownWeightCount: 1,
    });
  });

  it("uses a labeled cached weight only for the member that has one", async () => {
    prismaMock.trackedClan.findMany.mockResolvedValue([makeTrackedClan("#AAA111", "Alpha Clan-actual")]);
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue(
      ["#P000002", "#P000008", "#P000009"].map((playerTag) =>
        makeCurrentMember({ clanTag: "#AAA111", playerTag, playerName: playerTag, townHall: 15, weight: 0 }),
      ),
    );
    prismaMock.externalPlayerWeightCurrent.findMany.mockResolvedValue([
      { playerTag: "#P000002", weight: 158000, source: "manual-import", measuredAt: new Date("2026-04-01T00:00:00.000Z") },
    ]);
    prismaMock.playerCurrent.findMany.mockResolvedValue([
      makePlayerCurrent({ playerTag: "#P000002", currentWeight: 177000 }),
      makePlayerCurrent({ playerTag: "#P000008", currentWeight: 149000 }),
    ]);
    prismaMock.weightInputDeferment.findMany.mockResolvedValue([]);
    prismaMock.fwaTrackedClanWarRosterMemberCurrent.findMany.mockResolvedValue([]);

    const context = await loadCompoActualStateContext("guild-1");

    expect(
      context.clans[0]?.members.map((member) => [member.playerTag, member.resolvedWeight, member.resolvedWeightSource]),
    ).toEqual([
      // The labeled external value outranks the generic cache.
      ["#P000002", 158000, "external"],
      // No external weight: the generic cache is used.
      ["#P000008", 149000, "current"],
      // Neither: stays unknown rather than borrowing another member's weight.
      ["#P000009", null, null],
    ]);
  });

  it("loads ACTUAL advice from DB-backed state, defaults to Auto-Detect Band, and computes rushed members without sheet reads", async () => {
    prismaMock.trackedClan.findMany.mockResolvedValue([
      makeTrackedClan("#AAA111", "Alpha Clan-actual"),
    ]);
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([
      makeCurrentMember({
        clanTag: "#AAA111",
        playerTag: "#P000008",
        playerName: "Rusher",
        townHall: 15,
        weight: 135000,
      }),
      makeCurrentMember({
        clanTag: "#AAA111",
        playerTag: "#P000002",
        playerName: "Stable",
        townHall: 13,
        weight: 135000,
      }),
    ]);
    prismaMock.fwaClanCatalog.findMany.mockResolvedValue([{ clanTag: "#AAA111" }]);
    prismaMock.fwaClanMatchStatsCurrent.findMany.mockResolvedValue([
      {
        clanTag: "#AAA111",
        matchRate: 0.72,
        evaluatedWarCount: 10,
      },
    ]);
    prismaMock.weightInputDeferment.findMany.mockResolvedValue([]);
    prismaMock.fwaTrackedClanWarRosterMemberCurrent.findMany.mockResolvedValue([]);
    prismaMock.heatMapRef.findMany.mockResolvedValue([
      makeHeatMapRef({
        weightMinInclusive: 200_000,
        weightMaxInclusive: 300_000,
        th14Count: 2,
      }),
    ]);
    const getCompoLinkedSheetSpy = vi.spyOn(
      GoogleSheetsService.prototype,
      "getCompoLinkedSheet",
    );
    const readCompoLinkedValuesSpy = vi.spyOn(
      GoogleSheetsService.prototype,
      "readCompoLinkedValues",
    );

    const result = await service().readAdvice({
      guildId: "guild-1",
      targetTag: "#AAA111",
      mode: "actual",
    });

    expect(getCompoLinkedSheetSpy).not.toHaveBeenCalled();
    expect(readCompoLinkedValuesSpy).not.toHaveBeenCalled();
    expect(ready(result).roster).toMatchObject({ memberCount: 2, rushedCount: 1 });
    expect(ready(result).trackedClanChoices).toEqual([{ tag: "#AAA111", name: "Alpha Clan-actual" }]);
    expect(ready(result).reference).toMatchObject({ status: "UNAVAILABLE", reason: "not_activated" });
    expect(ready(result).completion).toBeNull();
  });

  it("loads WAR advice from DB-backed tracked war state without sheet reads", async () => {
    prismaMock.trackedClan.findMany.mockResolvedValue([
      makeTrackedClan("#AAA111", "Alpha Clan-war"),
    ]);
    prismaMock.fwaTrackedClanWarRosterCurrent.findMany.mockResolvedValue([
      makeWarParent({
        clanTag: "#AAA111",
        clanName: "Alpha Clan-war",
        totalEffectiveWeight: 8_100_000,
      }),
    ]);
    prismaMock.fwaClanCatalog.findMany.mockResolvedValue([{ clanTag: "#AAA111" }]);
    prismaMock.fwaClanMatchStatsCurrent.findMany.mockResolvedValue([
      {
        clanTag: "#AAA111",
        matchRate: 0.72,
        evaluatedWarCount: 10,
      },
    ]);
    prismaMock.fwaTrackedClanWarRosterMemberCurrent.findMany.mockResolvedValue([
      ...Array.from({ length: 50 }, (_, index) =>
        makeWarMember({
          clanTag: "#AAA111",
          position: index + 1,
          rawWeight: 145000,
          effectiveWeight: 145000,
        }),
      ),
    ]);
    prismaMock.heatMapRef.findMany.mockResolvedValue([
      makeHeatMapRef({
        weightMinInclusive: 8_000_001,
        weightMaxInclusive: 8_100_000,
        th15Count: 50,
      }),
    ]);
    const getCompoLinkedSheetSpy = vi.spyOn(
      GoogleSheetsService.prototype,
      "getCompoLinkedSheet",
    );
    const readCompoLinkedValuesSpy = vi.spyOn(
      GoogleSheetsService.prototype,
      "readCompoLinkedValues",
    );

    const result = await service().readAdvice({
      targetTag: "#AAA111",
      mode: "war",
    });

    expect(getCompoLinkedSheetSpy).not.toHaveBeenCalled();
    expect(readCompoLinkedValuesSpy).not.toHaveBeenCalled();
    expect(ready(result).roster).toMatchObject({ memberCount: 50, resolvedWeight: 7_250_000, rushedCount: null });
    expect(ready(result).warScore).toBeNull();
    expect(ready(result).trackedClanChoices).toEqual([
      { tag: "#AAA111", name: "Alpha Clan-war" },
    ]);
  });

  it("counts rushed members from the resolved bucket, not the collapsed display label", () => {
    expect(
      countRushedCompoMembers([
        {
          clanTag: "#AAA111",
          playerTag: "#P1",
          playerName: "Rusher",
          townHall: 15,
          resolvedWeight: 135000,
          resolvedBucket: "TH14",
        },
        {
          clanTag: "#AAA111",
          playerTag: "#P2",
          playerName: "Stable",
          townHall: 13,
          resolvedWeight: 135000,
          resolvedBucket: "TH14",
        },
        {
          clanTag: "#AAA111",
          playerTag: "#P3",
          playerName: "Low",
          townHall: 9,
          resolvedWeight: 55000,
          resolvedBucket: "TH8_OR_LOWER",
        },
      ] as any),
    ).toBe(2);
  });
});
