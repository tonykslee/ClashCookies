import { describe, expect, it, vi } from "vitest";
import {
  PointsEstimateResolverService,
  type PointsEstimateReadDb,
} from "../src/services/PointsEstimateResolverService";

const activeStart = new Date("2026-09-16T12:00:00.000Z");
const previousStart = (hours: number) => new Date(activeStart.getTime() - hours * 60 * 60 * 1000);

function point(overrides: Record<string, unknown> = {}) {
  return {
    clanTag: "#HOME",
    warId: "game-war-baseline",
    warStartTime: previousStart(24),
    syncNum: 101,
    opponentTag: "#OPP",
    clanPoints: 100,
    opponentPoints: 100,
    outcome: null,
    isFwa: true,
    syncFetchedAt: previousStart(23),
    lastSuccessfulPointsApiFetchAt: previousStart(23),
    needsValidation: true,
    lastKnownPoints: 100,
    lastKnownMatchType: "FWA",
    lastKnownOutcome: null,
    lastKnownSyncNumber: 101,
    ...overrides,
  };
}

function history(overrides: Record<string, unknown> = {}) {
  const result = {
    warId: 1,
    syncNumber: 101,
    matchType: "FWA",
    clanStars: 100,
    clanDestruction: 50,
    opponentStars: 100,
    opponentDestruction: 50,
    pointsAfterWar: null,
    expectedOutcome: null,
    actualOutcome: "WIN",
    warStartTime: previousStart(24),
    warEndTime: previousStart(20),
    clanTag: "#HOME",
    opponentTag: "#OPP",
    ...overrides,
  };
  if (!("clanStars" in overrides) && !("opponentStars" in overrides) &&
    !("clanDestruction" in overrides) && !("opponentDestruction" in overrides)) {
    if (result.actualOutcome === "WIN") {
      result.clanStars = 101;
      result.opponentStars = 100;
    } else if (result.actualOutcome === "LOSE") {
      result.clanStars = 100;
      result.opponentStars = 101;
    }
  }
  return result;
}

function makeDb(points: unknown[] = [], histories: unknown[] = [], lookups: unknown[] = []) {
  return {
    clanPointsSync: { findMany: vi.fn().mockResolvedValue(points) },
    clanWarHistory: { findMany: vi.fn().mockResolvedValue(histories) },
    warLookup: { findMany: vi.fn().mockResolvedValue(lookups) },
    syncCycle: { findFirst: vi.fn() },
  } as unknown as PointsEstimateReadDb & {
    clanPointsSync: { findMany: ReturnType<typeof vi.fn> };
    clanWarHistory: { findMany: ReturnType<typeof vi.fn> };
    warLookup: { findMany: ReturnType<typeof vi.fn> };
    syncCycle: { findFirst: ReturnType<typeof vi.fn> };
  };
}

function active(overrides: Record<string, unknown> = {}) {
  return {
    warId: "active-war",
    warStartTime: activeStart,
    opponentTag: "#OPP",
    syncNumber: 102,
    matchType: "FWA",
    ...overrides,
  };
}

describe("PointsEstimateResolverService", () => {
  it("prefers a validated same-war balance", async () => {
    const db = makeDb([
      point({
        warId: "active-war",
        warStartTime: activeStart,
        syncNum: 102,
        opponentTag: "#OPP",
        clanPoints: 123,
        lastKnownPoints: 123,
        needsValidation: false,
      }),
    ]);

    const result = await new PointsEstimateResolverService(db).resolveForClan({
      guildId: "guild-1",
      clanTag: "#HOME",
      activeWar: active({ trackedClanTag: "#HOME" }),
    });

    expect(result).toMatchObject({
      balance: 123,
      source: "validated_same_war",
      isEstimate: false,
      isValidatedCurrentMatchupEvidence: true,
      reason: "validated_same_war_points_sync",
    });
  });

  it("does not confirm same-war evidence from a different sync", async () => {
    const db = makeDb([
      point({
        warId: "active-war",
        warStartTime: activeStart,
        syncNum: 101,
        lastKnownSyncNumber: 101,
        opponentTag: "#OPP",
        needsValidation: false,
      }),
    ]);

    const result = await new PointsEstimateResolverService(db).resolveForClan({
      guildId: "guild-1",
      clanTag: "#HOME",
      activeWar: active({ syncNumber: 102, trackedClanTag: "#HOME" }),
    });

    expect(result.isValidatedCurrentMatchupEvidence).toBe(false);
    expect(result.source).not.toBe("validated_same_war");
    expect(result.projectionSafe).toBe(false);
    expect(result.coverage).toBe("last_known_unresolved_history");
  });

  it("does not confirm a same-war opponent observation from a different sync", async () => {
    const db = makeDb([
      point({
        clanTag: "#HOME",
        opponentTag: "#OPP",
        warId: "active-war",
        warStartTime: activeStart,
        syncNum: 101,
        lastKnownSyncNumber: 101,
        opponentPoints: 177,
        needsValidation: false,
      }),
    ]);

    const result = await new PointsEstimateResolverService(db).resolveForClan({
      guildId: "guild-1",
      clanTag: "#OPP",
      activeWar: active({ syncNumber: 102, trackedClanTag: "#HOME" }),
    });

    expect(result.isValidatedCurrentMatchupEvidence).toBe(false);
    expect(result.source).not.toBe("validated_same_war_opponent_observation");
    expect(result.projectionSafe).toBe(false);
    expect(result.coverage).toBe("last_known_unresolved_history");
  });

  it("keeps an unvalidated same-war row unsafe", async () => {
    const db = makeDb([point({
      warId: "active-war",
      warStartTime: activeStart,
      syncNum: 102,
      lastKnownSyncNumber: 102,
      needsValidation: true,
    })]);

    const result = await new PointsEstimateResolverService(db).resolveForClan({
      guildId: "guild-1",
      clanTag: "#HOME",
      activeWar: active({ syncNumber: 102, trackedClanTag: "#HOME" }),
    });

    expect(result).toMatchObject({
      balance: 100,
      isValidatedCurrentMatchupEvidence: false,
      coverage: "last_known_unresolved_history",
      projectionSafe: false,
      reason: "same_war_points_unvalidated",
    });
  });

  it("rejects a future-dated points row even when its sync number is older", async () => {
    const db = makeDb([
      point({
        warId: "active-war",
        warStartTime: new Date(activeStart.getTime() + 60 * 60 * 1000),
        syncNum: 101,
        lastKnownSyncNumber: 101,
        needsValidation: false,
      }),
    ]);

    const result = await new PointsEstimateResolverService(db).resolveForClan({
      guildId: "guild-1",
      clanTag: "#HOME",
      activeWar: active({ syncNumber: 102 }),
    });

    expect(result).toMatchObject({
      balance: null,
      source: "unavailable",
      coverage: "no_usable_balance",
    });
  });

  it("excludes null-sync history before the baseline but stops on null-sync history after it", async () => {
    const db = makeDb(
      [point({
        warStartTime: previousStart(48),
        syncNum: 100,
        lastKnownSyncNumber: 100,
        syncFetchedAt: previousStart(47),
        lastSuccessfulPointsApiFetchAt: previousStart(47),
      })],
      [
        history({ warId: 0, syncNumber: null, warStartTime: previousStart(72), warEndTime: previousStart(70) }),
        history({ warId: 99, syncNumber: 100, matchType: "MM", actualOutcome: null, pointsAfterWar: 100, warStartTime: previousStart(48), warEndTime: previousStart(46) }),
        history({ warId: 1, syncNumber: null, warStartTime: previousStart(24), warEndTime: previousStart(20) }),
      ],
    );

    const result = await new PointsEstimateResolverService(db).resolveForClan({
      guildId: "guild-1",
      clanTag: "#HOME",
      activeWar: active(),
    });

    expect(result).toMatchObject({
      balance: 100,
      appliedWarIds: [],
      coverage: "last_known_unresolved_history",
      projectionSafe: false,
      reason: "history_sync_number_missing",
    });
  });

  it("does not let a last-known sync beyond the active sync become a baseline", async () => {
    const db = makeDb([point({ syncNum: 100, lastKnownSyncNumber: 103 })]);

    const result = await new PointsEstimateResolverService(db).resolveForClan({
      guildId: "guild-1",
      clanTag: "#HOME",
      activeWar: active({ syncNumber: 102 }),
    });

    expect(result).toMatchObject({
      balance: null,
      source: "unavailable",
      coverage: "no_usable_balance",
    });
  });

  it("reconstructs a useful estimate while the website is still on the previous matchup", async () => {
    const db = makeDb([point()], [history()]);
    const result = await new PointsEstimateResolverService(db).resolveForClan({
      guildId: "guild-1",
      clanTag: "#HOME",
      activeWar: active(),
    });

    expect(result).toMatchObject({
      balance: 99,
      source: "history_reconstruction",
      isEstimate: true,
      isValidatedCurrentMatchupEvidence: false,
      coverage: "complete_reconstruction",
      projectionSafe: true,
      syncNumber: 102,
      appliedWarIds: [1],
      reason: "completed_history_deltas_applied",
    });
    expect(result.provenance?.syncNumber).toBe(101);
  });

  it.each([
    ["FWA WIN", { matchType: "FWA", actualOutcome: "WIN" }, -1],
    ["FWA LOSE", { matchType: "FWA", actualOutcome: "LOSE" }, 1],
    ["MM", { matchType: "MM", actualOutcome: null }, 0],
    ["BL over 60 destruction", { matchType: "BL", actualOutcome: "LOSE", clanDestruction: 61, opponentDestruction: 70 }, 2],
    ["BL non-win at exactly 60 destruction", { matchType: "BL", actualOutcome: "LOSE", clanDestruction: 60, opponentDestruction: 70 }, 2],
    ["BL perfect 50", { matchType: "BL", actualOutcome: "LOSE", clanStars: 150, opponentStars: 150, opponentDestruction: 61 }, 3],
  ])("uses the existing %s point rule", async (_label, row, delta) => {
    const db = makeDb(
      [point()],
      [history(row)],
      row.matchType === "BL" && row.clanStars === 150
        ? [{ warId: "1", payload: { warMeta: { teamSize: 50 } } }]
        : [],
    );
    const result = await new PointsEstimateResolverService(db).resolveForClan({
      guildId: "guild-1",
      clanTag: "#HOME",
      activeWar: active(),
    });

    expect(result.balance).toBe(100 + delta);
  });

  it("computes a verified FWA LOSE without destruction evidence", async () => {
    const db = makeDb(
      [point()],
      [history({
        actualOutcome: "LOSE",
        clanStars: 100,
        opponentStars: 101,
        clanDestruction: null,
        opponentDestruction: null,
        pointsAfterWar: null,
      })],
    );

    const result = await new PointsEstimateResolverService(db).resolveForClan({
      guildId: "guild-1",
      clanTag: "#HOME",
      activeWar: active(),
    });

    expect(result).toMatchObject({ balance: 101, projectionSafe: true, coverage: "complete_reconstruction" });
  });

  it("computes a verified FWA WIN without destruction evidence", async () => {
    const db = makeDb(
      [point()],
      [history({
        actualOutcome: "WIN",
        clanStars: 101,
        opponentStars: 100,
        clanDestruction: null,
        opponentDestruction: null,
        pointsAfterWar: null,
      })],
    );

    const result = await new PointsEstimateResolverService(db).resolveForClan({
      guildId: "guild-1",
      clanTag: "#HOME",
      activeWar: active(),
    });

    expect(result).toMatchObject({ balance: 99, projectionSafe: true, coverage: "complete_reconstruction" });
  });

  it("does not trust a history checkpoint when BL inputs cannot verify its numeric endpoint", async () => {
    const db = makeDb(
      [point()],
      [history({ matchType: "BL", actualOutcome: "LOSE", clanDestruction: null, pointsAfterWar: 105 })],
    );

    const result = await new PointsEstimateResolverService(db).resolveForClan({
      guildId: "guild-1",
      clanTag: "#HOME",
      activeWar: active(),
    });

    expect(result).toMatchObject({
      balance: 100,
      appliedWarIds: [],
      coverage: "last_known_unresolved_history",
      projectionSafe: false,
      reason: "history_checkpoint_unverified",
    });
  });

  it("does not infer a BL award when missing team size could change a perfect-war result", async () => {
    const db = makeDb(
      [point()],
      [history({ matchType: "BL", actualOutcome: "LOSE", clanStars: 150, opponentStars: 151, clanDestruction: null, pointsAfterWar: 106 })],
    );

    const result = await new PointsEstimateResolverService(db).resolveForClan({
      guildId: "guild-1",
      clanTag: "#HOME",
      activeWar: active(),
    });

    expect(result.balance).toBe(100);
    expect(result.projectionSafe).toBe(false);
    expect(result.reason).toBe("history_checkpoint_unverified");
  });

  it("stops BL reconstruction when missing inputs have no safe persisted checkpoint", async () => {
    const db = makeDb(
      [point()],
      [history({ matchType: "BL", actualOutcome: "LOSE", clanDestruction: null, pointsAfterWar: null })],
    );

    const result = await new PointsEstimateResolverService(db).resolveForClan({
      guildId: "guild-1",
      clanTag: "#HOME",
      activeWar: active(),
    });

    expect(result).toMatchObject({
      balance: 100,
      source: "last_known_observed",
      coverage: "last_known_unresolved_history",
      projectionSafe: false,
      reason: "history_delta_input_incomplete",
    });
  });

  it("applies multiple completed wars once and does not double-apply persisted checkpoints", async () => {
    const db = makeDb(
      [point()],
      [
        history({ warId: 1, syncNumber: 101, actualOutcome: "WIN", pointsAfterWar: 99 }),
        history({ warId: 2, syncNumber: 102, actualOutcome: "LOSE", pointsAfterWar: 100, warStartTime: previousStart(12), warEndTime: previousStart(10) }),
      ],
    );
    const result = await new PointsEstimateResolverService(db).resolveForClan({
      guildId: "guild-1",
      clanTag: "#HOME",
      activeWar: active({ syncNumber: 103 }),
    });

    expect(result.balance).toBe(100);
    expect(result.appliedWarIds).toEqual([1, 2]);
  });

  it("stops at unknown results and preserves the last safe observed balance", async () => {
    const db = makeDb([point()], [history({ actualOutcome: null })]);
    const result = await new PointsEstimateResolverService(db).resolveForClan({
      guildId: "guild-1",
      clanTag: "#HOME",
      activeWar: active(),
    });

    expect(result).toMatchObject({
      balance: 100,
      source: "last_known_observed",
      isEstimate: true,
      appliedWarIds: [],
      coverage: "last_known_unresolved_history",
      projectionSafe: false,
      reason: "history_actual_result_unconfirmed",
    });
  });

  it("does not apply later deltas after an unresolved baseline", async () => {
    const baselineStart = previousStart(48);
    const db = makeDb(
      [point({ warStartTime: baselineStart, syncNum: 100, lastKnownSyncNumber: 100 })],
      [
        history({
          warId: 80101,
          syncNumber: 101,
          warStartTime: baselineStart,
          warEndTime: previousStart(24),
          actualOutcome: null,
          clanStars: null,
          opponentStars: null,
          clanDestruction: null,
          opponentDestruction: null,
          pointsAfterWar: null,
        }),
        history({
          warId: 80102,
          syncNumber: 102,
          warStartTime: previousStart(12),
          warEndTime: previousStart(10),
          actualOutcome: "LOSE",
          pointsAfterWar: null,
        }),
      ],
    );

    const result = await new PointsEstimateResolverService(db).resolveForClan({
      guildId: "guild-1",
      clanTag: "#HOME",
      activeWar: active({ syncNumber: 103 }),
    });

    expect(result).toMatchObject({
      balance: 100,
      appliedWarIds: [],
      coverage: "last_known_unresolved_history",
      projectionSafe: false,
      reason: "history_actual_result_unconfirmed",
    });
  });

  it("uses an attributed opponent observation without crossing clan identities", async () => {
    const db = makeDb([
      point({
        clanTag: "#HOME",
        opponentTag: "#OPP",
        warId: "active-war",
        warStartTime: activeStart,
        syncNum: 102,
        clanPoints: 200,
        opponentPoints: 177,
        needsValidation: false,
      }),
      point({
        clanTag: "#OTHER",
        opponentTag: "#OPP",
        warId: "active-war",
        warStartTime: activeStart,
        syncNum: 102,
        clanPoints: 999,
        opponentPoints: 188,
        needsValidation: false,
      }),
    ]);

    const result = await new PointsEstimateResolverService(db).resolveForClan({
      guildId: "guild-1",
      clanTag: "#OPP",
      activeWar: active({ trackedClanTag: "#HOME" }),
    });

    expect(result).toMatchObject({
      balance: 177,
      source: "validated_same_war_opponent_observation",
      isValidatedCurrentMatchupEvidence: true,
    });
    expect(result.provenance?.sourceClanTag).toBe("#HOME");
  });

  it("returns unavailable rather than crossing a sync gap or inventing an outcome", async () => {
    const db = makeDb(
      [point({
        warStartTime: previousStart(48),
        syncNum: 100,
        lastKnownSyncNumber: 100,
        syncFetchedAt: previousStart(47),
        lastSuccessfulPointsApiFetchAt: previousStart(47),
      })],
      [
        history({ warId: 99, syncNumber: 100, matchType: "MM", actualOutcome: null, pointsAfterWar: 100, warStartTime: previousStart(48), warEndTime: previousStart(46) }),
        history({ syncNumber: 103, actualOutcome: "WIN" }),
      ],
    );
    const result = await new PointsEstimateResolverService(db).resolveForClan({
      guildId: "guild-1",
      clanTag: "#HOME",
      activeWar: active({ syncNumber: 104 }),
    });

    expect(result).toMatchObject({
      balance: 100,
      source: "last_known_observed",
      reason: "history_sync_gap",
    });
    expect(result.projectionSafe).toBe(false);
  });

  it("is DB-first and read-only: it performs no writes, web calls, or sync allocation", async () => {
    const db = makeDb([point()], []);
    const result = await new PointsEstimateResolverService(db).resolveForClan({
      guildId: "guild-1",
      clanTag: "#HOME",
      activeWar: active(),
    });

    expect(result.isEstimate).toBe(true);
    expect(db.clanPointsSync.findMany).toHaveBeenCalledTimes(1);
    expect(db.clanWarHistory.findMany).toHaveBeenCalledTimes(1);
    expect(db.syncCycle.findFirst).not.toHaveBeenCalled();
    expect(db.warLookup.findMany).not.toHaveBeenCalled();
    expect(db.clanPointsSync.findMany.mock.calls[0][0].where).toMatchObject({
      guildId: "guild-1",
      OR: [
        { clanTag: "#H0ME" },
        { clanTag: "#0PP", opponentTag: "#H0ME" },
      ],
    });
    expect(db.clanWarHistory.findMany.mock.calls[0][0].where).toMatchObject({
      clanTag: "#H0ME",
      warEndTime: { not: null },
      warStartTime: { lt: activeStart },
    });
    expect(db.clanWarHistory.findMany.mock.calls[0][0].where.OR).toBeUndefined();
    expect((db as Record<string, unknown>).create).toBeUndefined();
    expect((db as Record<string, unknown>).update).toBeUndefined();
  });

  it("can read a sync candidate through the active-war resolver without persisting it", async () => {
    const db = makeDb([point()], []);
    const activeWarResolver = {
      resolveActiveWarSyncFromCanonicalCycle: vi.fn().mockResolvedValue({
        syncNumber: 102,
        source: "active_war_schedule_candidate",
      }),
    };
    const result = await new PointsEstimateResolverService(db, activeWarResolver as any).resolveForClan({
      guildId: "guild-1",
      clanTag: "#HOME",
      activeWar: active({ syncNumber: null, prepStartTime: activeStart, matchType: "FWA" }),
    });

    expect(result.syncNumber).toBe(102);
    expect(result.syncNumberSource).toBe("active_war_schedule_candidate");
    expect(activeWarResolver.resolveActiveWarSyncFromCanonicalCycle).toHaveBeenCalledWith(
      expect.objectContaining({ persistCanonical: false, shareDerivedCandidate: false }),
    );
  });

  it("applies a pre-war observed baseline's canonical result exactly once", async () => {
    const baselineStart = previousStart(48);
    const db = makeDb(
      [point({
        warId: "game-war-101",
        warStartTime: baselineStart,
        syncNum: 101,
        lastKnownSyncNumber: 101,
        opponentTag: "#OPP",
        syncFetchedAt: previousStart(36),
        lastSuccessfulPointsApiFetchAt: previousStart(36),
      })],
      [history({
        warId: 50101,
        syncNumber: 101,
        warStartTime: baselineStart,
        warEndTime: previousStart(24),
        pointsAfterWar: 99,
        actualOutcome: "WIN",
      })],
    );

    const result = await new PointsEstimateResolverService(db).resolveForClan({
      guildId: "guild-1",
      clanTag: "#HOME",
      activeWar: active({ syncNumber: 102 }),
    });

    expect(result).toMatchObject({
      balance: 99,
      coverage: "complete_reconstruction",
      projectionSafe: true,
      appliedWarIds: [50101],
    });
  });

  it("retains a post-war website refresh diagnostically when no pre-war anchor remains", async () => {
    const baselineStart = previousStart(48);
    const db = makeDb(
      [point({
        warId: "game-war-stale-fetch",
        warStartTime: baselineStart,
        syncNum: 101,
        lastKnownSyncNumber: 101,
        clanPoints: 99,
        lastKnownPoints: 99,
        syncFetchedAt: previousStart(20),
        lastSuccessfulPointsApiFetchAt: previousStart(20),
      })],
      [history({
        warId: 50201,
        syncNumber: 101,
        warStartTime: baselineStart,
        warEndTime: previousStart(24),
        pointsAfterWar: null,
        actualOutcome: "WIN",
      })],
    );

    const result = await new PointsEstimateResolverService(db).resolveForClan({
      guildId: "guild-1",
      clanTag: "#HOME",
      activeWar: active({ syncNumber: 102 }),
    });

    expect(result).toMatchObject({
      balance: 99,
      coverage: "last_known_unresolved_history",
      projectionSafe: false,
      appliedWarIds: [],
      reason: "baseline_prewar_provenance_unavailable",
    });
  });

  it("retains a delayed stale pre-war website balance diagnostically without an anchor", async () => {
    const baselineStart = previousStart(48);
    const db = makeDb(
      [point({
        warId: "game-war-stale-fetch-unchanged",
        warStartTime: baselineStart,
        syncNum: 101,
        lastKnownSyncNumber: 101,
        syncFetchedAt: previousStart(20),
        lastSuccessfulPointsApiFetchAt: previousStart(20),
      })],
      [history({
        warId: 50202,
        syncNumber: 101,
        warStartTime: baselineStart,
        warEndTime: previousStart(24),
        pointsAfterWar: null,
        actualOutcome: "WIN",
      })],
    );

    const result = await new PointsEstimateResolverService(db).resolveForClan({
      guildId: "guild-1",
      clanTag: "#HOME",
      activeWar: active({ syncNumber: 102 }),
    });

    expect(result).toMatchObject({
      balance: 100,
      coverage: "last_known_unresolved_history",
      projectionSafe: false,
      reason: "baseline_prewar_provenance_unavailable",
    });
  });

  it("keeps an ambiguous post-war fetch unsafe when the canonical result is unavailable", async () => {
    const baselineStart = previousStart(48);
    const db = makeDb(
      [point({
        warId: "game-war-ambiguous-fetch",
        warStartTime: baselineStart,
        syncNum: 101,
        lastKnownSyncNumber: 101,
        syncFetchedAt: previousStart(20),
        lastSuccessfulPointsApiFetchAt: previousStart(20),
      })],
      [history({
        warId: 50301,
        syncNumber: 101,
        warStartTime: baselineStart,
        warEndTime: previousStart(24),
        pointsAfterWar: null,
        actualOutcome: null,
        clanStars: null,
        opponentStars: null,
        clanDestruction: null,
        opponentDestruction: null,
      })],
    );

    const result = await new PointsEstimateResolverService(db).resolveForClan({
      guildId: "guild-1",
      clanTag: "#HOME",
      activeWar: active({ syncNumber: 102 }),
    });

    expect(result).toMatchObject({
      balance: 100,
      coverage: "last_known_unresolved_history",
      projectionSafe: false,
      reason: "history_actual_result_unconfirmed",
    });
  });

  it("fails closed when a persisted endpoint disagrees with the safely calculated result", async () => {
    const baselineStart = previousStart(48);
    const db = makeDb(
      [point({
        warId: "game-war-checkpoint-conflict",
        warStartTime: baselineStart,
        syncNum: 101,
        lastKnownSyncNumber: 101,
      })],
      [history({
        warId: 50401,
        syncNumber: 101,
        warStartTime: baselineStart,
        warEndTime: previousStart(24),
        pointsAfterWar: 98,
        actualOutcome: "WIN",
      })],
    );

    const result = await new PointsEstimateResolverService(db).resolveForClan({
      guildId: "guild-1",
      clanTag: "#HOME",
      activeWar: active({ syncNumber: 102 }),
    });

    expect(result).toMatchObject({
      balance: 100,
      coverage: "last_known_unresolved_history",
      projectionSafe: false,
      reason: "history_checkpoint_conflict",
    });
  });

  it("keeps a pre-war baseline diagnostic but refuses projection without a confirmed result", async () => {
    const baselineStart = previousStart(48);
    const db = makeDb(
      [point({
        warId: "game-war-101",
        warStartTime: baselineStart,
        syncNum: 101,
        lastKnownSyncNumber: 101,
        opponentTag: "#OPP",
        syncFetchedAt: previousStart(36),
        lastSuccessfulPointsApiFetchAt: previousStart(36),
      })],
      [history({
        warId: 50101,
        syncNumber: 101,
        warStartTime: baselineStart,
        warEndTime: previousStart(24),
        pointsAfterWar: null,
        actualOutcome: null,
      })],
    );

    const result = await new PointsEstimateResolverService(db).resolveForClan({
      guildId: "guild-1",
      clanTag: "#HOME",
      activeWar: active({ syncNumber: 102 }),
    });

    expect(result).toMatchObject({
      balance: 100,
      coverage: "last_known_unresolved_history",
      projectionSafe: false,
      reason: "history_actual_result_unconfirmed",
    });
  });

  it("does not double-decrement an apparent post-war balance without independent provenance", async () => {
    const baselineStart = previousStart(48);
    const db = makeDb(
      [point({
        warId: "game-war-101",
        warStartTime: baselineStart,
        syncNum: 101,
        lastKnownSyncNumber: 101,
        clanPoints: 99,
        lastKnownPoints: 99,
        opponentTag: "#OPP",
        syncFetchedAt: previousStart(12),
        lastSuccessfulPointsApiFetchAt: previousStart(12),
      })],
      [history({
        warId: 50101,
        syncNumber: 101,
        warStartTime: baselineStart,
        warEndTime: previousStart(24),
        pointsAfterWar: 99,
        actualOutcome: "WIN",
      })],
    );

    const result = await new PointsEstimateResolverService(db).resolveForClan({
      guildId: "guild-1",
      clanTag: "#HOME",
      activeWar: active({ syncNumber: 102 }),
    });

    expect(result).toMatchObject({
      balance: 99,
      coverage: "last_known_unresolved_history",
      projectionSafe: false,
      appliedWarIds: [],
      reason: "history_checkpoint_conflict",
    });
  });

  it("rejects an equal stale checkpoint instead of treating it as post-war proof", async () => {
    const baselineStart = previousStart(48);
    const db = makeDb(
      [point({
        warId: "game-war-stale-checkpoint",
        warStartTime: baselineStart,
        syncNum: 101,
        lastKnownSyncNumber: 101,
        clanPoints: 100,
        lastKnownPoints: 100,
        opponentTag: "#OPP",
        syncFetchedAt: previousStart(12),
        lastSuccessfulPointsApiFetchAt: previousStart(12),
      })],
      [history({
        warId: 50102,
        syncNumber: 101,
        warStartTime: baselineStart,
        warEndTime: previousStart(24),
        pointsAfterWar: 100,
        actualOutcome: "WIN",
      })],
    );

    const result = await new PointsEstimateResolverService(db).resolveForClan({
      guildId: "guild-1",
      clanTag: "#HOME",
      activeWar: active({ syncNumber: 102 }),
    });

    expect(result).toMatchObject({
      balance: 100,
      coverage: "last_known_unresolved_history",
      projectionSafe: false,
      reason: "history_checkpoint_conflict",
    });
  });

  it("does not invent an opponent projection without the opponent's baseline history", async () => {
    const db = makeDb([
      point({
        clanTag: "#HOME",
        opponentTag: "#OPP",
        warId: "old-war",
        warStartTime: previousStart(48),
        syncNum: 101,
        lastKnownSyncNumber: 101,
        opponentPoints: 177,
      }),
    ]);

    const result = await new PointsEstimateResolverService(db).resolveForClan({
      guildId: "guild-1",
      clanTag: "#OPP",
      activeWar: active({ syncNumber: 102, trackedClanTag: "#HOME" }),
    });

    expect(result).toMatchObject({
      balance: 177,
      coverage: "last_known_unresolved_history",
      projectionSafe: false,
      reason: "baseline_war_history_unavailable",
    });
  });

  it("retains an observed balance diagnostically when its baseline war history is absent", async () => {
    const db = makeDb([
      point({
        warId: "game-war-missing",
        warStartTime: previousStart(48),
        syncNum: 101,
        lastKnownSyncNumber: 101,
        opponentTag: "#OPP",
        syncFetchedAt: previousStart(36),
        lastSuccessfulPointsApiFetchAt: previousStart(36),
      })],
    );

    const result = await new PointsEstimateResolverService(db).resolveForClan({
      guildId: "guild-1",
      clanTag: "#HOME",
      activeWar: active({ syncNumber: 102 }),
    });

    expect(result).toMatchObject({
      balance: 100,
      coverage: "last_known_unresolved_history",
      projectionSafe: false,
      reason: "baseline_war_history_unavailable",
    });
  });

  it("uses the opponent's own canonical history when reconciling an opponent observation", async () => {
    const baselineStart = previousStart(48);
    const db = makeDb(
      [point({
        clanTag: "#HOME",
        opponentTag: "#OPP",
        warId: "game-war-101",
        warStartTime: baselineStart,
        syncNum: 101,
        lastKnownSyncNumber: 101,
        opponentPoints: 177,
        syncFetchedAt: previousStart(36),
        lastSuccessfulPointsApiFetchAt: previousStart(36),
      })],
      [history({
        warId: 50101,
        syncNumber: 101,
        warStartTime: baselineStart,
        warEndTime: previousStart(24),
        clanTag: "#OPP",
        opponentTag: "#HOME",
        pointsAfterWar: 176,
        actualOutcome: "WIN",
      })],
    );

    const result = await new PointsEstimateResolverService(db).resolveForClan({
      guildId: "guild-1",
      clanTag: "#OPP",
      activeWar: active({ syncNumber: 102, trackedClanTag: "#HOME" }),
    });

    expect(result).toMatchObject({ balance: 176, projectionSafe: true, appliedWarIds: [50101] });
  });

  it("does not apply a verified opponent result to a post-war observation without a pre-war anchor", async () => {
    const baselineStart = previousStart(48);
    const db = makeDb(
      [point({
        clanTag: "#HOME",
        opponentTag: "#OPP",
        warId: "game-war-opponent-delayed-refresh",
        warStartTime: baselineStart,
        syncNum: 101,
        lastKnownSyncNumber: 101,
        opponentPoints: 99,
        syncFetchedAt: previousStart(20),
        lastSuccessfulPointsApiFetchAt: previousStart(20),
      })],
      [history({
        warId: 51002,
        syncNumber: 101,
        warStartTime: baselineStart,
        warEndTime: previousStart(24),
        clanTag: "#OPP",
        opponentTag: "#HOME",
        pointsAfterWar: null,
        actualOutcome: "WIN",
      })],
    );

    const result = await new PointsEstimateResolverService(db).resolveForClan({
      guildId: "guild-1",
      clanTag: "#OPP",
      activeWar: active({ syncNumber: 102, trackedClanTag: "#HOME" }),
    });

    expect(result).toMatchObject({
      balance: 99,
      coverage: "last_known_unresolved_history",
      projectionSafe: false,
      reason: "baseline_prewar_provenance_unavailable",
    });
  });

  it("keeps a stale opponent observation diagnostic when no earlier balance anchor remains", async () => {
    const baselineStart = previousStart(48);
    const db = makeDb(
      [point({
        clanTag: "#HOME",
        opponentTag: "#OPP",
        warId: "game-war-opponent-stale-refresh",
        warStartTime: baselineStart,
        syncNum: 101,
        lastKnownSyncNumber: 101,
        opponentPoints: 100,
        syncFetchedAt: previousStart(20),
        lastSuccessfulPointsApiFetchAt: previousStart(20),
      })],
      [history({
        warId: 51003,
        syncNumber: 101,
        warStartTime: baselineStart,
        warEndTime: previousStart(24),
        clanTag: "#OPP",
        opponentTag: "#HOME",
        pointsAfterWar: null,
        actualOutcome: "WIN",
      })],
    );

    const result = await new PointsEstimateResolverService(db).resolveForClan({
      guildId: "guild-1",
      clanTag: "#OPP",
      activeWar: active({ syncNumber: 102, trackedClanTag: "#HOME" }),
    });

    expect(result).toMatchObject({
      balance: 100,
      coverage: "last_known_unresolved_history",
      projectionSafe: false,
      reason: "baseline_prewar_provenance_unavailable",
    });
  });

  it("rejects canonical history with a conflicting opponent identity", async () => {
    const baselineStart = previousStart(48);
    const db = makeDb(
      [point({
        warId: "game-war-conflict",
        warStartTime: baselineStart,
        syncNum: 101,
        lastKnownSyncNumber: 101,
        opponentTag: "#OPP",
        syncFetchedAt: previousStart(36),
        lastSuccessfulPointsApiFetchAt: previousStart(36),
      })],
      [history({
        warId: 51101,
        syncNumber: 101,
        warStartTime: baselineStart,
        warEndTime: previousStart(24),
        opponentTag: "#OTHER",
        pointsAfterWar: 99,
        actualOutcome: "WIN",
      })],
    );

    const result = await new PointsEstimateResolverService(db).resolveForClan({
      guildId: "guild-1",
      clanTag: "#HOME",
      activeWar: active({ syncNumber: 102 }),
    });

    expect(result).toMatchObject({
      balance: 100,
      coverage: "last_known_unresolved_history",
      projectionSafe: false,
      reason: "baseline_war_history_unavailable",
    });
  });

  it("uses canonical SyncCycle authority before stale same-war points evidence", async () => {
    const syncTime = new Date("2026-09-16T11:59:00.000Z");
    const db = makeDb([
      point({
        warId: "active-war",
        warStartTime: activeStart,
        syncNum: 101,
        lastKnownSyncNumber: 101,
        opponentTag: "#OPP",
        needsValidation: true,
      }),
    ]);
    db.syncCycle.findFirst.mockResolvedValue({ syncNumber: 102 });

    const result = await new PointsEstimateResolverService(db).resolveForClan({
      guildId: "guild-1",
      clanTag: "#HOME",
      activeWar: active({ syncNumber: null, syncTime }),
    });

    expect(result.syncNumber).toBe(102);
    expect(result.syncNumberSource).toBe("canonical_sync_cycle");
    expect(result.isValidatedCurrentMatchupEvidence).toBe(false);
    expect(db.syncCycle.findFirst.mock.invocationCallOrder[0])
      .toBeLessThan(db.clanWarHistory.findMany.mock.invocationCallOrder[0]);
  });

  it("does not choose the first of conflicting validated same-war sync rows", async () => {
    const db = makeDb([
      point({ warId: "active-war", warStartTime: activeStart, syncNum: 101, needsValidation: false }),
      point({ warId: "active-war", warStartTime: activeStart, syncNum: 102, needsValidation: false }),
    ]);

    const result = await new PointsEstimateResolverService(db).resolveForClan({
      guildId: "guild-1",
      clanTag: "#HOME",
      activeWar: active({ syncNumber: null }),
    });

    expect(result.syncNumber).toBeNull();
    expect(result.isValidatedCurrentMatchupEvidence).toBe(false);
    expect(result.reason).toBe("sync_evidence_conflict");
  });

  it("stops BL reconstruction when stars are missing even if destruction is known", async () => {
    const baselineStart = previousStart(48);
    const db = makeDb(
      [point({
        warId: "game-war-101",
        warStartTime: baselineStart,
        syncNum: 101,
        lastKnownSyncNumber: 101,
        opponentTag: "#OPP",
        syncFetchedAt: previousStart(36),
        lastSuccessfulPointsApiFetchAt: previousStart(36),
      })],
      [history({
        warId: 50101,
        syncNumber: 101,
        matchType: "BL",
        warStartTime: baselineStart,
        warEndTime: previousStart(24),
        actualOutcome: "LOSE",
        clanStars: null,
        clanDestruction: 61,
        pointsAfterWar: null,
      })],
    );

    const result = await new PointsEstimateResolverService(db).resolveForClan({
      guildId: "guild-1",
      clanTag: "#HOME",
      activeWar: active({ syncNumber: 102 }),
    });

    expect(result).toMatchObject({
      balance: 100,
      coverage: "last_known_unresolved_history",
      projectionSafe: false,
      reason: "history_delta_input_incomplete",
    });
    expect(db.warLookup.findMany).not.toHaveBeenCalled();
  });

  it("stops BL reconstruction when perfect-war stars have unknown team size and no checkpoint", async () => {
    const baselineStart = previousStart(48);
    const db = makeDb(
      [point({
        warId: "game-war-bl-perfect",
        warStartTime: baselineStart,
        syncNum: 101,
        lastKnownSyncNumber: 101,
        opponentTag: "#OPP",
        syncFetchedAt: previousStart(36),
        lastSuccessfulPointsApiFetchAt: previousStart(36),
      })],
      [history({
        warId: 60101,
        syncNumber: 101,
        matchType: "BL",
        warStartTime: baselineStart,
        warEndTime: previousStart(24),
        actualOutcome: "LOSE",
        clanStars: 150,
        clanDestruction: 61,
        opponentStars: 150,
        opponentDestruction: 70,
        pointsAfterWar: null,
      })],
    );

    const result = await new PointsEstimateResolverService(db).resolveForClan({
      guildId: "guild-1",
      clanTag: "#HOME",
      activeWar: active({ syncNumber: 102 }),
    });

    expect(result).toMatchObject({
      balance: 100,
      coverage: "last_known_unresolved_history",
      projectionSafe: false,
      reason: "history_delta_input_incomplete",
    });
    expect(db.warLookup.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { warId: { in: ["60101"] } },
    }));
  });

  it("does not turn an expected-outcome fallback into a point change", async () => {
    const baselineStart = previousStart(48);
    const db = makeDb(
      [point({
        warId: "game-war-expected",
        warStartTime: baselineStart,
        syncNum: 101,
        lastKnownSyncNumber: 101,
        opponentTag: "#OPP",
        syncFetchedAt: previousStart(36),
        lastSuccessfulPointsApiFetchAt: previousStart(36),
      })],
      [history({
        warId: 70101,
        syncNumber: 101,
        warStartTime: baselineStart,
        warEndTime: previousStart(24),
        clanStars: null,
        opponentStars: null,
        clanDestruction: null,
        opponentDestruction: null,
        actualOutcome: "WIN",
        expectedOutcome: "WIN",
        pointsAfterWar: null,
      })],
    );

    const result = await new PointsEstimateResolverService(db).resolveForClan({
      guildId: "guild-1",
      clanTag: "#HOME",
      activeWar: active({ syncNumber: 102 }),
    });

    expect(result).toMatchObject({
      balance: 100,
      coverage: "last_known_unresolved_history",
      projectionSafe: false,
      reason: "history_actual_result_unconfirmed",
    });
  });

  it("does not promote an expected-outcome fallback checkpoint to a safe baseline", async () => {
    const baselineStart = previousStart(48);
    const db = makeDb(
      [point({
        warId: "game-war-expected-checkpoint",
        warStartTime: baselineStart,
        syncNum: 101,
        lastKnownSyncNumber: 101,
      })],
      [history({
        warId: 70201,
        syncNumber: 101,
        warStartTime: baselineStart,
        warEndTime: previousStart(24),
        clanStars: null,
        opponentStars: null,
        clanDestruction: null,
        opponentDestruction: null,
        actualOutcome: "WIN",
        expectedOutcome: "WIN",
        pointsAfterWar: 99,
      })],
    );

    const result = await new PointsEstimateResolverService(db).resolveForClan({
      guildId: "guild-1",
      clanTag: "#HOME",
      activeWar: active({ syncNumber: 102 }),
    });

    expect(result).toMatchObject({
      balance: 100,
      coverage: "last_known_unresolved_history",
      projectionSafe: false,
      reason: "history_actual_result_unconfirmed",
    });
  });

  it("retains a history-only unverified checkpoint diagnostically but not as safe coverage", async () => {
    const baselineStart = previousStart(48);
    const db = makeDb([], [history({
      warId: 70301,
      syncNumber: 101,
      warStartTime: baselineStart,
      warEndTime: previousStart(24),
      clanStars: null,
      opponentStars: null,
      clanDestruction: null,
      opponentDestruction: null,
      actualOutcome: "WIN",
      expectedOutcome: "WIN",
      pointsAfterWar: 99,
    })]);

    const result = await new PointsEstimateResolverService(db).resolveForClan({
      guildId: "guild-1",
      clanTag: "#HOME",
      activeWar: active({ syncNumber: 102 }),
    });

    expect(result).toMatchObject({
      balance: 99,
      coverage: "last_known_unresolved_history",
      projectionSafe: false,
      reason: "history_actual_result_unconfirmed",
    });
  });

  it("does not treat a history-only checkpoint as a balance anchor even with a verified result", async () => {
    const db = makeDb([], [history({
      warId: 70302,
      syncNumber: 101,
      warStartTime: previousStart(48),
      warEndTime: previousStart(24),
      actualOutcome: "WIN",
      pointsAfterWar: 100,
    })]);

    const result = await new PointsEstimateResolverService(db).resolveForClan({
      guildId: "guild-1",
      clanTag: "#HOME",
      activeWar: active({ syncNumber: 102 }),
    });

    expect(result).toMatchObject({
      balance: 100,
      coverage: "last_known_unresolved_history",
      projectionSafe: false,
      reason: "history_checkpoint_unverified",
    });
  });

  it("applies the same checkpoint provenance rules to an opponent observation", async () => {
    const baselineStart = previousStart(48);
    const db = makeDb(
      [point({
        clanTag: "#HOME",
        opponentTag: "#OPP",
        warId: "game-war-opponent-stale-checkpoint",
        warStartTime: baselineStart,
        syncNum: 101,
        lastKnownSyncNumber: 101,
        opponentPoints: 100,
        syncFetchedAt: previousStart(12),
        lastSuccessfulPointsApiFetchAt: previousStart(12),
      })],
      [history({
        warId: 70303,
        syncNumber: 101,
        warStartTime: baselineStart,
        warEndTime: previousStart(24),
        clanTag: "#OPP",
        opponentTag: "#HOME",
        pointsAfterWar: 100,
        actualOutcome: "WIN",
      })],
    );

    const result = await new PointsEstimateResolverService(db).resolveForClan({
      guildId: "guild-1",
      clanTag: "#OPP",
      activeWar: active({ syncNumber: 102, trackedClanTag: "#HOME" }),
    });

    expect(result).toMatchObject({
      balance: 100,
      coverage: "last_known_unresolved_history",
      projectionSafe: false,
      reason: "history_checkpoint_conflict",
    });
  });

  it("does not bypass an unknown intervening outcome with its persisted checkpoint", async () => {
    const baselineStart = previousStart(48);
    const db = makeDb(
      [point({
        warStartTime: baselineStart,
        syncNum: 100,
        lastKnownSyncNumber: 100,
      })],
      [history({
        warId: 70401,
        syncNumber: 101,
        warStartTime: baselineStart,
        warEndTime: previousStart(24),
        actualOutcome: null,
        clanStars: null,
        opponentStars: null,
        clanDestruction: null,
        opponentDestruction: null,
        pointsAfterWar: 99,
      })],
    );

    const result = await new PointsEstimateResolverService(db).resolveForClan({
      guildId: "guild-1",
      clanTag: "#HOME",
      activeWar: active({ syncNumber: 102 }),
    });

    expect(result).toMatchObject({
      balance: 100,
      coverage: "last_known_unresolved_history",
      projectionSafe: false,
      reason: "history_actual_result_unconfirmed",
    });
  });

  it("keeps an opponent observation unsafe when its own historical result is unavailable", async () => {
    const baselineStart = previousStart(48);
    const db = makeDb(
      [point({
        clanTag: "#HOME",
        opponentTag: "#OPP",
        warId: "game-war-opponent-ambiguous",
        warStartTime: baselineStart,
        syncNum: 101,
        lastKnownSyncNumber: 101,
        opponentPoints: 177,
        syncFetchedAt: previousStart(20),
        lastSuccessfulPointsApiFetchAt: previousStart(20),
      })],
      [history({
        warId: 70501,
        syncNumber: 101,
        warStartTime: baselineStart,
        warEndTime: previousStart(24),
        clanTag: "#OPP",
        opponentTag: "#HOME",
        actualOutcome: null,
        clanStars: null,
        opponentStars: null,
        clanDestruction: null,
        opponentDestruction: null,
        pointsAfterWar: null,
      })],
    );

    const result = await new PointsEstimateResolverService(db).resolveForClan({
      guildId: "guild-1",
      clanTag: "#OPP",
      activeWar: active({ syncNumber: 102, trackedClanTag: "#HOME" }),
    });

    expect(result).toMatchObject({
      balance: 177,
      coverage: "last_known_unresolved_history",
      projectionSafe: false,
      reason: "history_actual_result_unconfirmed",
    });
  });

  it("bounds history at the selected baseline and loads lookup data only for relevant BL rows", async () => {
    const selectedStart = previousStart(48);
    const db = makeDb(
      [
        point({ warStartTime: previousStart(100), syncNum: 90, lastKnownSyncNumber: 90 }),
        point({ warStartTime: selectedStart, syncNum: 100, lastKnownSyncNumber: 100 }),
      ],
      [
        history({ warId: 1, syncNumber: 101, matchType: "FWA" }),
        history({ warId: 2, syncNumber: 101, matchType: "BL", actualOutcome: "LOSE", clanStars: 100, clanDestruction: 60, opponentDestruction: 70 }),
      ],
      [{ warId: "2", payload: { warMeta: { teamSize: 50 } } }],
    );

    await new PointsEstimateResolverService(db).resolveForClan({
      guildId: "guild-1",
      clanTag: "#HOME",
      activeWar: active({ syncNumber: 102 }),
    });

    const historyWhere = db.clanWarHistory.findMany.mock.calls[0][0].where;
    expect(historyWhere).toMatchObject({
      clanTag: "#H0ME",
      warStartTime: { gte: selectedStart, lt: activeStart },
    });
    expect(historyWhere.OR).toBeUndefined();
    expect(db.warLookup.findMany.mock.calls[0][0].where).toEqual({ warId: { in: ["2"] } });
  });
});

describe("PointsEstimateResolverService blacklist below 60%", () => {
  it("never assumes +1 for a non-win below 60% destruction", async () => {
    const db = makeDb(
      [point()],
      [history({ matchType: "BL", actualOutcome: "LOSE", clanDestruction: 59.99, opponentDestruction: 70, pointsAfterWar: null })],
    );
    const result = await new PointsEstimateResolverService(db).resolveForClan({
      guildId: "guild-1",
      clanTag: "#HOME",
      activeWar: active(),
    });
    expect(result).toMatchObject({ balance: 100, appliedWarIds: [], projectionSafe: false });
  });
});
