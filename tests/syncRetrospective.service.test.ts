import { describe, expect, it, vi } from "vitest";
import { SyncRetrospectiveService } from "../src/services/SyncRetrospectiveService";

const syncTime = new Date("2026-08-15T11:00:00.000Z");

function makeDb(overrides: Record<string, unknown[]> = {}) {
  const data = {
    cycles: [{ syncNumber: 42, syncTime }],
    histories: [],
    pointsSync: [],
    snapshots: [],
    participation: [],
    lookups: [],
    evaluations: [],
    violations: [],
    ...overrides,
  };
  const db = {
    syncCycle: {
      findUnique: vi.fn(async () => ({ syncTime })),
      findMany: vi.fn(async () => data.cycles),
    },
    clanPointsSync: { findMany: vi.fn(async () => data.pointsSync) },
    clanWarHistory: {
      findMany: vi.fn(async ({ where }: any) => {
        const candidates = (where?.OR ?? []).flatMap((candidate: any) => {
          if (candidate.warId?.in) {
            return data.histories.filter((row: any) => candidate.warId.in.includes(row.warId));
          }
          if (candidate.warId !== undefined) {
            return data.histories.filter((row: any) =>
              Number(row.warId) === Number(candidate.warId) &&
              Number(row.syncNumber) === Number(candidate.syncNumber),
            );
          }
          return data.histories.filter((row: any) =>
            (candidate.syncNumber === undefined || Number(row.syncNumber) === Number(candidate.syncNumber)) &&
            row.clanTag === candidate.clanTag &&
            row.opponentTag === candidate.opponentTag &&
            row.warStartTime?.getTime() === candidate.warStartTime?.getTime(),
          );
        });
        return candidates.filter((row: any) =>
          where?.syncNumber === undefined || Number(row.syncNumber) === Number(where.syncNumber),
        );
      }),
    },
    syncClanReadinessSnapshot: { findMany: vi.fn(async () => data.snapshots) },
    clanWarParticipation: { findMany: vi.fn(async () => data.participation) },
    warLookup: { findMany: vi.fn(async () => data.lookups) },
    warPlanComplianceEvaluation: { findMany: vi.fn(async () => data.evaluations) },
    warPlanViolation: { findMany: vi.fn(async () => data.violations) },
  };
  return db;
}

function history(overrides: Record<string, unknown> = {}) {
  return {
    warId: 101,
    syncNumber: 42,
    matchType: "FWA",
    clanStars: 100,
    expectedOutcome: "WIN",
    actualOutcome: "WIN",
    prepStartTime: new Date("2026-08-10T00:00:00.000Z"),
    warStartTime: new Date("2026-08-10T00:00:00.000Z"),
    opponentTag: "#2PQ111",
    clanName: "Alpha",
    clanTag: "#AAA111",
    ...overrides,
  };
}

function pointsBridge(row: Record<string, any>, warId: number | null = row.warId, syncNum = 42, guildId = "guild-1") {
  return {
    guildId,
    clanTag: row.clanTag,
    warId: warId === null ? null : String(warId),
    warStartTime: row.warStartTime,
    opponentTag: row.opponentTag,
    syncNum,
  };
}

describe("SyncRetrospectiveService", () => {
  it("batches exact guild and sync cohorts and sees late canonical history on the next read", async () => {
    const ended = new Date("2026-08-16T00:00:00Z");
    const direct = history({ warId: 2001, syncNumber: 42, warEndTime: ended });
    const fallback = history({ warId: 2002, syncNumber: 43, clanTag: "#BBB222", warEndTime: ended });
    const late = history({ warId: 2003, syncNumber: 42, clanTag: "#CCC333", warEndTime: ended });
    const histories = [direct, fallback];
    const db = makeDb({
      histories,
      pointsSync: [
        pointsBridge(direct),
        pointsBridge(fallback, null, 43),
        pointsBridge(late, 2003, 42, "guild-2"),
        pointsBridge(direct, 2001, 42, "another-guild"),
      ],
    });
    const cycles = [
      { guildId: "guild-1", syncNumber: 42, syncTime },
      { guildId: "guild-1", syncNumber: 43, syncTime },
      { guildId: "guild-2", syncNumber: 42, syncTime },
    ];
    const service = new SyncRetrospectiveService(db);

    expect((await service.getCompletionStates(cycles)).map((completion) => completion.reason))
      .toEqual(["complete", "complete", "incomplete_history"]);
    expect(db.syncCycle.findUnique).not.toHaveBeenCalled();
    expect(db.clanPointsSync.findMany).toHaveBeenCalledTimes(1);
    expect(db.clanPointsSync.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { OR: cycles.map(({ guildId, syncNumber }) => ({ guildId, syncNum: syncNumber })) },
    }));
    expect(db.clanWarHistory.findMany).toHaveBeenCalledTimes(1);

    histories.push(late);
    expect((await service.getCompletionStates(cycles)).map((completion) => completion.reason))
      .toEqual(["complete", "complete", "complete"]);
    expect(db.clanPointsSync.findMany).toHaveBeenCalledTimes(2);
    expect(db.clanWarHistory.findMany).toHaveBeenCalledTimes(2);
  });

  it("proves completion from every distinct ClanPointsSync participant", async () => {
    const first = history({ warId: 1001, clanTag: "#AAA111", warEndTime: new Date("2026-08-16T00:00:00.000Z") });
    const second = history({ warId: 1002, clanTag: "#BBB222", warEndTime: new Date("2026-08-16T01:00:00.000Z") });
    const db = makeDb({ histories: [first, second], pointsSync: [pointsBridge(first), pointsBridge(second)] });

    await expect(new SyncRetrospectiveService(db).getCompletionState({ guildId: "guild-1", syncNumber: 42 }))
      .resolves.toEqual({
        complete: true,
        participantClanCount: 2,
        endedParticipantClanCount: 2,
        completedAt: new Date("2026-08-16T01:00:00.000Z"),
        reason: "complete",
      });
  });

  it("stays incomplete while one participating clan lacks history", async () => {
    const first = history({ warId: 1011, clanTag: "#AAA111", warEndTime: new Date("2026-08-16T00:00:00.000Z") });
    const second = history({ warId: 1012, clanTag: "#BBB222" });
    const db = makeDb({ histories: [first], pointsSync: [pointsBridge(first), pointsBridge(second)] });

    await expect(new SyncRetrospectiveService(db).getCompletionState({ guildId: "guild-1", syncNumber: 42 }))
      .resolves.toMatchObject({ complete: false, participantClanCount: 2, endedParticipantClanCount: 1, reason: "incomplete_history" });
  });

  it("fails closed for zero participants and orphan direct war IDs", async () => {
    await expect(new SyncRetrospectiveService(makeDb()).getCompletionState({ guildId: "guild-1", syncNumber: 42 }))
      .resolves.toMatchObject({ complete: false, participantClanCount: 0, reason: "no_participants" });

    const orphan = history({ warId: 1021, clanTag: "#AAA111" });
    const db = makeDb({ pointsSync: [pointsBridge(orphan)], histories: [] });
    await expect(new SyncRetrospectiveService(db).getCompletionState({ guildId: "guild-1", syncNumber: 42 }))
      .resolves.toMatchObject({ complete: false, participantClanCount: 1, endedParticipantClanCount: 0, reason: "incomplete_history" });
  });

  it("requires the exact sync number and exact fallback identity", async () => {
    const wrongSync = history({ warId: 1031, syncNumber: 41, clanTag: "#AAA111" });
    const point = history({ warId: 1031, clanTag: "#AAA111" });
    const db = makeDb({ pointsSync: [pointsBridge(point)], histories: [wrongSync] });
    await expect(new SyncRetrospectiveService(db).getCompletionState({ guildId: "guild-1", syncNumber: 42 }))
      .resolves.toMatchObject({ complete: false, reason: "incomplete_history" });

    const fallback = history({ warId: 1032, clanTag: "#AAA111", warEndTime: new Date("2026-08-16T02:00:00.000Z") });
    const fallbackPoint = pointsBridge(fallback, null);
    await expect(new SyncRetrospectiveService(makeDb({ pointsSync: [fallbackPoint], histories: [fallback] }))
      .getCompletionState({ guildId: "guild-1", syncNumber: 42 }))
      .resolves.toMatchObject({ complete: true, endedParticipantClanCount: 1 });

    const fuzzy = history({ warId: 1033, clanTag: "#AAA111", opponentTag: "#OTHER", warEndTime: new Date("2026-08-16T02:00:00.000Z") });
    await expect(new SyncRetrospectiveService(makeDb({ pointsSync: [pointsBridge(fallback, null)], histories: [fuzzy] }))
      .getCompletionState({ guildId: "guild-1", syncNumber: 42 }))
      .resolves.toMatchObject({ complete: false, reason: "incomplete_history" });
  });

  it("ignores non-participating snapshots and extra histories", async () => {
    const participant = history({ warId: 1041, clanTag: "#AAA111", warEndTime: new Date("2026-08-16T03:00:00.000Z") });
    const extra = history({ warId: 1042, clanTag: "#BBB222", warEndTime: new Date("2026-08-16T04:00:00.000Z") });
    const db = makeDb({
      pointsSync: [pointsBridge(participant)],
      histories: [participant, extra],
      snapshots: [{ guildId: "guild-1", syncTime, clanTag: "#NOTPART", clanName: "Snapshot" }],
    });
    await expect(new SyncRetrospectiveService(db).getCompletionState({ guildId: "guild-1", syncNumber: 42 }))
      .resolves.toMatchObject({ complete: true, participantClanCount: 1, endedParticipantClanCount: 1 });
  });

  it("uses the latest participating canonical war end and fails closed when it is unavailable", async () => {
    const first = history({ warId: 1051, clanTag: "#AAA111", warEndTime: new Date("2026-08-16T05:00:00.000Z") });
    const second = history({ warId: 1052, clanTag: "#BBB222", warEndTime: new Date("2026-08-16T06:00:00.000Z") });
    await expect(new SyncRetrospectiveService(makeDb({ histories: [first, second], pointsSync: [pointsBridge(first), pointsBridge(second)] }))
      .getCompletionState({ guildId: "guild-1", syncNumber: 42 }))
      .resolves.toMatchObject({ completedAt: new Date("2026-08-16T06:00:00.000Z") });

    const noEnd = history({ warId: 1053, clanTag: "#AAA111", warEndTime: null });
    await expect(new SyncRetrospectiveService(makeDb({ histories: [noEnd], pointsSync: [pointsBridge(noEnd)] }))
      .getCompletionState({ guildId: "guild-1", syncNumber: 42 }))
      .resolves.toMatchObject({ complete: false, endedParticipantClanCount: 0, reason: "completion_time_unavailable" });
  });

  it("skips an orphan points bridge and selects the older cycle with actual history", async () => {
    const olderHistory = history({ syncNumber: 545, warId: 5451 });
    const orphanPoint = history({ syncNumber: 546, warId: 5461 });
    const db = makeDb({
      cycles: [
        { syncNumber: 546, syncTime: new Date("2026-08-16T11:00:00.000Z") },
        { syncNumber: 545, syncTime },
      ],
      pointsSync: [pointsBridge(orphanPoint, orphanPoint.warId, 546), pointsBridge(olderHistory, olderHistory.warId, 545)],
      histories: [olderHistory],
    });

    await expect(new SyncRetrospectiveService(db).getLatestAvailableSyncNumber({ guildId: "guild-1" }))
      .resolves.toBe(545);
    expect(db.syncCycle.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { guildId: "guild-1" },
      orderBy: { syncNumber: "desc" },
      take: 100,
    }));
  });

  it("requires a matching history row for direct points evidence", async () => {
    const validHistory = history({ syncNumber: 545, warId: 5452 });
    const db = makeDb({
      cycles: [{ syncNumber: 545, syncTime }],
      pointsSync: [pointsBridge(validHistory, validHistory.warId, 546)],
      histories: [validHistory],
    });

    await expect(new SyncRetrospectiveService(db).getLatestAvailableSyncNumber({ guildId: "guild-1" }))
      .resolves.toBeNull();
  });

  it("uses an exact identity when points has no war ID", async () => {
    const bridgedHistory = history({ syncNumber: 545, warId: 5453, matchType: "BL" });
    const db = makeDb({
      cycles: [{ syncNumber: 545, syncTime }],
      pointsSync: [pointsBridge(bridgedHistory, null, 545)],
      histories: [bridgedHistory],
    });

    await expect(new SyncRetrospectiveService(db).getLatestAvailableSyncNumber({ guildId: "guild-1" }))
      .resolves.toBe(545);
  });

  it("accepts a guild evaluation relation even when its status is pending", async () => {
    const evaluatedHistory = history({ syncNumber: 545, warId: 5454 });
    const db = makeDb({
      cycles: [{ syncNumber: 545, syncTime }],
      histories: [evaluatedHistory],
      evaluations: [{ warId: evaluatedHistory.warId, status: "PENDING", warHistory: { syncNumber: 545 } }],
    });

    await expect(new SyncRetrospectiveService(db).getLatestAvailableSyncNumber({ guildId: "guild-1" }))
      .resolves.toBe(545);
  });

  it("falls back past newer empty and orphan cycles", async () => {
    const validHistory = history({ syncNumber: 545, warId: 5455 });
    const db = makeDb({
      cycles: [
        { syncNumber: 547, syncTime: new Date("2026-08-18T11:00:00.000Z") },
        { syncNumber: 546, syncTime: new Date("2026-08-17T11:00:00.000Z") },
        { syncNumber: 545, syncTime },
      ],
      pointsSync: [pointsBridge(validHistory, validHistory.warId, 545)],
      histories: [validHistory],
    });

    await expect(new SyncRetrospectiveService(db).getLatestAvailableSyncNumber({ guildId: "guild-1" }))
      .resolves.toBe(545);
  });

  it("does not select an empty cycle as the latest retrospective", async () => {
    const db = makeDb({
      cycles: [{ syncNumber: 43, syncTime: new Date("2026-08-16T11:00:00.000Z") }],
    });
    await expect(new SyncRetrospectiveService(db).getLatestAvailableSyncNumber({ guildId: "guild-1" }))
      .resolves.toBeNull();
  });

  it("selects a snapshot-only cycle when no guild-owned war evidence exists", async () => {
    const snapshotOnlyTime = new Date("2026-08-17T11:00:00.000Z");
    const db = makeDb({
      cycles: [{ syncNumber: 44, syncTime: snapshotOnlyTime }],
      snapshots: [{ guildId: "guild-1", syncTime: snapshotOnlyTime }],
    });
    await expect(new SyncRetrospectiveService(db).getLatestAvailableSyncNumber({ guildId: "guild-1" }))
      .resolves.toBe(44);
  });

  it("returns null when no cycle has retrospective evidence", async () => {
    const db = makeDb({ cycles: [] });
    await expect(new SyncRetrospectiveService(db).getLatestAvailableSyncNumber({ guildId: "guild-1" }))
      .resolves.toBeNull();
  });

  it("uses bounded bulk reads without querying once per cycle", async () => {
    const validHistory = history({ syncNumber: 545, warId: 5456 });
    const db = makeDb({
      cycles: [
        { syncNumber: 546, syncTime: new Date("2026-08-16T11:00:00.000Z") },
        { syncNumber: 545, syncTime },
      ],
      pointsSync: [pointsBridge(validHistory, validHistory.warId, 545)],
      histories: [validHistory],
    });

    await expect(new SyncRetrospectiveService(db).getLatestAvailableSyncNumber({ guildId: "guild-1" }))
      .resolves.toBe(545);
    expect(db.syncCycle.findMany).toHaveBeenCalledTimes(1);
    expect(db.clanPointsSync.findMany).toHaveBeenCalledTimes(1);
    expect(db.clanWarHistory.findMany).toHaveBeenCalledTimes(1);
    expect(db.warPlanComplianceEvaluation.findMany).toHaveBeenCalledTimes(1);
    expect(db.syncClanReadinessSnapshot.findMany).toHaveBeenCalledTimes(1);
  });

  it("builds typed summaries from mapped persisted evidence and preserves exact zero", async () => {
    const db = makeDb({
      histories: [
        history(),
        history({
          warId: 102,
          clanTag: "#BBB222",
          clanName: "Bravo",
          matchType: "BL",
          clanStars: null,
          expectedOutcome: null,
          actualOutcome: null,
        }),
      ],
      snapshots: [
        {
          guildId: "guild-1", syncTime, clanTag: "#AAA111", clanName: "Alpha", memberCount: 50,
          deviationScore: 0, projectionComplete: true, fillerCaptureComplete: true, fillerPlayerTags: [],
          compositionCapture: JSON.stringify({ fwaLineupSimilarity: {
            algorithmVersion: "similar-core-v1-provisional", similarCount: 2, referenceCount: 10,
            estimated: true, missingWeightCount: 2, conditionalRange: { minSimilarCount: 1, maxSimilarCount: 4 },
            generationId: "generation-1", fenceToken: "fence-1", capturedAt: syncTime.toISOString(),
          }, retrospectiveReadiness: { algorithmVersion: "compo-actual:readiness:v1", deviationScore: 8 } }),
        },
        {
          guildId: "guild-1", syncTime, clanTag: "#BBB222", clanName: "Bravo", memberCount: 49,
          deviationScore: 2, projectionComplete: false, fillerCaptureComplete: false, fillerPlayerTags: [],
        },
        {
          guildId: "guild-1", syncTime, clanTag: "#CCC333", clanName: "Charlie", memberCount: 50,
          deviationScore: 4, projectionComplete: true, fillerCaptureComplete: true, fillerPlayerTags: ["#F1", "#F2"],
          compositionCapture: JSON.stringify({ fwaLineupSimilarity: { algorithmVersion: "similar-core-v1-provisional", similarCount: 25, referenceCount: 50 } }),
        },
      ],
      participation: [
        { warId: "101", clanTag: "#AAA111", playerTag: "#P1", playerName: "One", attacksUsed: 2, attacksMissed: 0, starsEarned: 3 },
        { warId: "101", clanTag: "#AAA111", playerTag: "#P2", playerName: "Two", attacksUsed: 1, attacksMissed: 1, starsEarned: 2 },
        { warId: "102", clanTag: "#BBB222", playerTag: "#P3", playerName: "Three", attacksUsed: 2, attacksMissed: 0, starsEarned: 3 },
      ],
      lookups: [
        { warId: "101", payload: { warMeta: { teamSize: 2, teamSizeSource: "war_event_snapshot" } } },
        { warId: "102", payload: { warMeta: { teamSize: 2, teamSizeSource: "war_event_snapshot" } } },
      ],
      evaluations: [
        { id: "eval-101", guildId: "guild-1", warId: 101, status: "COMPLETED", matchType: "FWA", expectedOutcome: "WIN" },
        { id: "eval-102", guildId: "guild-1", warId: 102, status: "COMPLETED", matchType: "BL", expectedOutcome: null },
      ],
      violations: [
        {
          evaluationId: "eval-101", violationType: "MISSED_BOTH", playerTag: "#P2",
          playerNameSnapshot: "Two", reasonLabel: "missed both", expectedBehavior: "Attack", actualBehavior: "None",
        },
      ],
    });

    const result = await new SyncRetrospectiveService(db).getBySyncNumber({ guildId: "guild-1", syncNumber: 42 });

    expect(result.identity).toEqual({ guildId: "guild-1", syncNumber: 42, syncTime, cycleMapped: true });
    expect(result.warSummary).toEqual({ clanWarCount: 2, totalStarsKnown: 100, starsCoverage: { known: 1, total: 2 } });
    expect(result.missedAttacks).toEqual({ missedAttacksKnownTotal: 1, coverage: { completeClans: 2, warClans: 2 } });
    expect(result.fwaViolations).toEqual({ violationKnownTotal: 1, coverage: { completedFwaEvaluations: 1, fwaWars: 1 } });
    expect(result.readiness).toEqual({ averageDeviation: 6, averageSimilarityPercent: 35, similarityCaptured: 2, averageSimilarityEstimated: true, deviationCoverage: { valid: 2, totalSnapshots: 3 } });
    expect(result.fillers).toEqual({ fillerKnownTotal: 2, fillerCoverage: { complete: 2, totalSnapshots: 3 } });

    const alpha = result.clans.find((clan) => clan.identity.clanTag === "#AAA111")!;
    const bravo = result.clans.find((clan) => clan.identity.clanTag === "#BBB222")!;
    const charlie = result.clans.find((clan) => clan.identity.clanTag === "#CCC333")!;
    expect(alpha.missedAttacks.coverageComplete).toBe(true);
    expect(alpha.readiness).toMatchObject({ deviationScore: 8, projectionComplete: true });
    expect(alpha.missedAttacks.players).toHaveLength(2);
    expect(alpha.violations).toMatchObject({ total: 1, evaluationComplete: true, applicable: true });
    expect(alpha.fillers).toEqual({ fillerCount: 0, fillerPlayerTags: [], fillerCaptureComplete: true });
    expect(bravo).toMatchObject({
      missedAttacks: { total: 0, coverageComplete: true },
      violations: { total: null, evaluationComplete: false, applicable: false },
      readiness: { deviationScore: null, projectionComplete: false },
      fillers: { fillerCount: null, fillerCaptureComplete: false },
    });
    expect(charlie.identity.warId).toBeNull();
    expect(charlie.fillers.fillerPlayerTags).toEqual(["#F1", "#F2"]);

    expect(db.clanWarParticipation.findMany).toHaveBeenCalledTimes(1);
    expect(db.warLookup.findMany).not.toHaveBeenCalled();
    expect(db.warPlanComplianceEvaluation.findMany).toHaveBeenCalledTimes(1);
    expect(db.warPlanViolation.findMany).toHaveBeenCalledTimes(1);
  });

  it("marks participation incomplete for missing, duplicate, or malformed roster evidence", async () => {
    const db = makeDb({
      histories: [history()],
      pointsSync: [{
        clanTag: "#AAA111", warId: "101", warStartTime: history().prepStartTime,
        opponentTag: "#2PQ111", syncNum: 42,
      }],
      participation: [
        { warId: "101", clanTag: "#AAA111", playerTag: "#P1", attacksUsed: 2, attacksMissed: -1, starsEarned: 3 },
      ],
    });
    const result = await new SyncRetrospectiveService(db).getBySyncNumber({ guildId: "guild-1", syncNumber: 42 });
    expect(result.missedAttacks).toEqual({ missedAttacksKnownTotal: null, coverage: { completeClans: 0, warClans: 1 } });
    expect(result.clans[0].missedAttacks).toEqual({ total: null, coverageComplete: false, players: [] });
  });

  it("accepts 45- and 50-player canonical participation rosters without WarLookup", async () => {
    const first = history({ warId: 1045, clanTag: "#AAA145" });
    const second = history({ warId: 1050, clanTag: "#AAA150" });
    const rows = (warId: number, clanTag: string, count: number) => Array.from({ length: count }, (_, index) => ({
      warId: String(warId),
      clanTag,
      playerTag: `#P${String(index).padStart(4, "0")}`,
      attacksUsed: 0,
      attacksMissed: 0,
      starsEarned: 0,
    }));
    const db = makeDb({
      histories: [first, second],
      pointsSync: [pointsBridge(first), pointsBridge(second)],
      participation: [...rows(first.warId, first.clanTag, 45), ...rows(second.warId, second.clanTag, 50)],
    });

    const result = await new SyncRetrospectiveService(db).getBySyncNumber({ guildId: "guild-1", syncNumber: 42 });

    expect(result.clans.find((clan) => clan.identity.clanTag === first.clanTag)?.missedAttacks).toMatchObject({ total: 0, coverageComplete: true });
    expect(result.clans.find((clan) => clan.identity.clanTag === second.clanTag)?.missedAttacks).toMatchObject({ total: 0, coverageComplete: true });
    expect(db.warLookup.findMany).not.toHaveBeenCalled();
  });

  it("does not turn an incomplete FWA evaluation or invalid readiness into zero", async () => {
    const db = makeDb({
      histories: [history()],
      evaluations: [{ id: "eval-101", guildId: "guild-1", warId: 101, status: "PENDING", matchType: "FWA", expectedOutcome: "WIN" }],
      snapshots: [{
        guildId: "guild-1", syncTime, clanTag: "#AAA111", clanName: "Alpha", memberCount: "unknown",
        deviationScore: Number.NaN, projectionComplete: true, fillerCaptureComplete: false, fillerPlayerTags: [],
      }],
    });
    const result = await new SyncRetrospectiveService(db).getBySyncNumber({ guildId: "guild-1", syncNumber: 42 });
    expect(result.fwaViolations.violationKnownTotal).toBeNull();
    expect(result.fwaViolations.coverage).toEqual({ completedFwaEvaluations: 0, fwaWars: 1 });
    expect(result.readiness).toEqual({ averageDeviation: null, averageSimilarityPercent: null, similarityCaptured: 0, averageSimilarityEstimated: false, deviationCoverage: { valid: 0, totalSnapshots: 1 } });
    expect(result.clans[0].readiness.memberCount).toBeNull();
  });

  it("isolates same-sync histories by guild-owned persisted evidence", async () => {
    const guildOneHistory = history({ warId: 201, clanTag: "#2QG2C08UP", clanStars: 101 });
    const guildTwoHistory = history({ warId: 202, clanTag: "#2QG2C08UQ", clanStars: 202 });
    const db = makeDb({ histories: [guildOneHistory, guildTwoHistory], pointsSync: [pointsBridge(guildOneHistory)] });
    const result = await new SyncRetrospectiveService(db).getBySyncNumber({ guildId: "guild-1", syncNumber: 42 });

    expect(result.warSummary).toEqual({ clanWarCount: 1, totalStarsKnown: 101, starsCoverage: { known: 1, total: 1 } });
    expect(result.missedAttacks.coverage.warClans).toBe(1);
    expect(result.fwaViolations.coverage.fwaWars).toBe(1);
    expect(result.clans.map((clan) => clan.identity.clanTag)).toEqual(["#2QG2C08UP"]);
  });

  it("admits an FWA history through a guild evaluation even without ClanPointsSync", async () => {
    const fwaHistory = history({ warId: 301, clanTag: "#2QG2C08UR" });
    const db = makeDb({
      histories: [fwaHistory],
      evaluations: [{ id: "eval-301", guildId: "guild-1", warId: 301, status: "PENDING", matchType: "FWA", expectedOutcome: "WIN" }],
    });
    const result = await new SyncRetrospectiveService(db).getBySyncNumber({ guildId: "guild-1", syncNumber: 42 });

    expect(result.warSummary.clanWarCount).toBe(1);
    expect(result.fwaViolations.coverage).toEqual({ completedFwaEvaluations: 0, fwaWars: 1 });
    expect(result.clans[0].identity.clanTag).toBe("#2QG2C08UR");
  });

  it("admits BL/MM only through exact guild-scoped points identity", async () => {
    const blHistory = history({ warId: 401, clanTag: "#2QG2C08US", matchType: "BL", clanStars: 99 });
    const mmHistory = history({ warId: 402, clanTag: "#2QG2C08UT", matchType: "MM", clanStars: 88 });
    const db = makeDb({ histories: [blHistory, mmHistory], pointsSync: [pointsBridge(blHistory)] });
    const result = await new SyncRetrospectiveService(db).getBySyncNumber({ guildId: "guild-1", syncNumber: 42 });

    expect(result.clans.map((clan) => clan.identity.clanTag)).toEqual(["#2QG2C08US"]);
    expect(result.clans[0].violations).toMatchObject({ applicable: false, evaluationComplete: false, total: null });
  });

  it("uses the exact points identity when ClanPointsSync has no war ID", async () => {
    const bridgedHistory = history({ warId: 451, clanTag: "#2QG2C08UU", matchType: "BL" });
    const unrelatedHistory = history({ warId: 452, clanTag: "#2QG2C08UV", matchType: "BL" });
    const db = makeDb({
      histories: [bridgedHistory, unrelatedHistory],
      pointsSync: [pointsBridge(bridgedHistory, null)],
    });
    const result = await new SyncRetrospectiveService(db).getBySyncNumber({ guildId: "guild-1", syncNumber: 42 });
    expect(result.clans.map((clan) => clan.identity.clanTag)).toEqual(["#2QG2C08UU"]);
  });

  it("keeps war-only and snapshot-only clans while excluding histories with no guild evidence", async () => {
    const warOnly = history({ warId: 501, clanTag: "#2QG2C08UW" });
    const unknown = history({ warId: 502, clanTag: "#2QG2C08UX" });
    const db = makeDb({
      histories: [warOnly, unknown],
      pointsSync: [pointsBridge(warOnly)],
      snapshots: [{
        guildId: "guild-1", syncTime, clanTag: "#2QG2C08UY", clanName: "Snapshot", memberCount: 50,
        deviationScore: 0, projectionComplete: true, fillerCaptureComplete: true, fillerPlayerTags: [],
      }],
    });
    const result = await new SyncRetrospectiveService(db).getBySyncNumber({ guildId: "guild-1", syncNumber: 42 });

    expect(result.warSummary.clanWarCount).toBe(1);
    expect(result.clans.map((clan) => clan.identity.clanTag)).toEqual(["#2QG2C08UW", "#2QG2C08UY"]);
  });

  it("uses bounded bulk reads and never performs an unscoped history scan", async () => {
    const owned = history({ warId: 701, clanTag: "#2QG2C08UZ" });
    const db = makeDb({ histories: [owned], pointsSync: [pointsBridge(owned)] });
    await new SyncRetrospectiveService(db).getBySyncNumber({ guildId: "guild-1", syncNumber: 42 });

    expect(db.clanPointsSync.findMany).toHaveBeenCalledTimes(1);
    expect(db.clanWarHistory.findMany).toHaveBeenCalledTimes(1);
    expect(db.clanWarHistory.findMany.mock.calls[0][0].where).toEqual({
      syncNumber: 42,
      OR: [{ clanTag: owned.clanTag, warStartTime: owned.warStartTime, opponentTag: owned.opponentTag }],
    });
    expect(db.clanWarParticipation.findMany).toHaveBeenCalledTimes(1);
    expect(db.warLookup.findMany).not.toHaveBeenCalled();
    expect(db.warPlanComplianceEvaluation.findMany).toHaveBeenCalledTimes(1);
    expect(db.warPlanViolation.findMany).not.toHaveBeenCalled();
  });

  it("returns no history for a global same-sync row without guild-owned evidence", async () => {
    const db = makeDb({ histories: [history({ warId: 801, clanTag: "#2QG2C08UA" })] });
    const result = await new SyncRetrospectiveService(db).getBySyncNumber({ guildId: "guild-1", syncNumber: 42 });
    expect(result.warSummary.clanWarCount).toBe(0);
    expect(result.clans).toEqual([]);
    expect(db.clanWarHistory.findMany).not.toHaveBeenCalled();
  });

  it("keeps stale completed compliance unknown when persisted facts disagree with history", async () => {
    const fwaHistory = history({ warId: 901, clanTag: "#2QG2C08UB", expectedOutcome: "WIN", matchType: "FWA" });
    const db = makeDb({
      histories: [fwaHistory],
      evaluations: [{ id: "eval-901", guildId: "guild-1", warId: 901, status: "COMPLETED", matchType: "FWA", expectedOutcome: "LOSE" }],
      violations: [{ evaluationId: "eval-901", violationType: "PLAN", playerTag: "#P1" }],
    });
    const result = await new SyncRetrospectiveService(db).getBySyncNumber({ guildId: "guild-1", syncNumber: 42 });
    expect(result.fwaViolations).toEqual({
      violationKnownTotal: null,
      coverage: { completedFwaEvaluations: 0, fwaWars: 1 },
    });
    expect(result.clans[0].violations).toMatchObject({ total: null, evaluationComplete: false, applicable: true });
  });
});
