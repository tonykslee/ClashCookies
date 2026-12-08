import { describe, expect, it, vi } from "vitest";
import { parseRecoverUnarchivedWarsArgs } from "../src/scripts/recoverUnarchivedWars";
import {
  createRecoveryHistory,
  parseRecoveryInput,
  UnarchivedWarRecoveryService,
} from "../src/services/UnarchivedWarRecoveryService";

const warStart = new Date("2026-01-02T10:00:00.000Z");
const warEnd = new Date("2026-01-03T10:00:00.000Z");

function rawWar(overrides: Record<string, unknown> = {}) {
  return {
    clanTag: "#AAA111",
    opponentTag: "#BBB222",
    warStartTime: warStart.toISOString(),
    syncNumber: 10,
    matchType: "FWA",
    expectedOutcome: "WIN",
    warLog: {
      endTime: "20260103T100004.000Z",
      teamSize: 2,
      result: "win",
      clan: { stars: 5, destructionPercentage: 91.5 },
      opponent: { tag: "#BBB222", stars: 3, destructionPercentage: 60 },
    },
    ...overrides,
  };
}

const input = (...wars: unknown[]) =>
  parseRecoveryInput({ guildId: "guild-1", wars: wars.length ? wars : [rawWar()] });

function stagedRow(playerTag: string, attackOrder: number, trueStars: number) {
  return {
    warId: 700,
    clanName: "Alpha",
    opponentClanTag: "#BBB222",
    opponentClanName: "Bravo",
    warEndTime: warEnd,
    warState: "warEnded",
    playerTag,
    attackOrder,
    trueStars,
  };
}

const stagedRows = () => [
  stagedRow("#P1", 0, 0),
  stagedRow("#P2", 0, 0),
  stagedRow("#P1", 1, 3),
  stagedRow("#P2", 2, 2),
];

function setup(
  options: {
    history?: unknown[];
    staged?: unknown[];
    current?: unknown;
    syncTime?: Date | null;
    otherInSync?: unknown;
    complete?: boolean;
    now?: Date;
  } = {},
) {
  const db = {
    clanWarHistory: {
      findMany: vi.fn().mockResolvedValue(options.history ?? []),
      findFirst: vi.fn().mockResolvedValue(options.otherInSync ?? null),
    },
    warAttacks: { findMany: vi.fn().mockResolvedValue(options.staged ?? stagedRows()) },
    currentWar: { findFirst: vi.fn().mockResolvedValue(options.current ?? null) },
    syncCycle: {
      findUnique: vi.fn().mockResolvedValue(
        options.syncTime === null
          ? null
          : { syncTime: options.syncTime ?? new Date("2026-01-01T11:00:00.000Z") },
      ),
    },
  };
  const history = {
    persistWarEndHistory: vi.fn().mockResolvedValue(900),
    isWarEndArchiveComplete: vi.fn().mockResolvedValue(options.complete ?? true),
  };
  const service = new UnarchivedWarRecoveryService(
    db as any,
    () => history,
    () => options.now ?? new Date("2026-01-10T00:00:00.000Z"),
  );
  return { service, history };
}

describe("unarchived war recovery input", () => {
  it.each([
    ["a missing match type", { matchType: undefined }],
    ["an FWA war without an expected outcome", { expectedOutcome: null }],
    ["a BL war with an expected outcome", { matchType: "BL" }],
    ["a local-time start", { warStartTime: "2026-01-02 10:00:00" }],
    ["a war log for another opponent", { opponentTag: "#CCC333" }],
  ])("rejects %s", (_label, overrides) => {
    expect(() => input(rawWar(overrides))).toThrow(/Invalid war/);
  });

  it("rejects duplicate wars", () => {
    expect(() => input(rawWar(), rawWar())).toThrow(/duplicate/);
  });

  it("keeps apply opt-in and rejects unknown arguments", () => {
    expect(parseRecoverUnarchivedWarsArgs([])).toEqual({ apply: false });
    expect(parseRecoverUnarchivedWarsArgs(["--apply"])).toEqual({ apply: true });
    expect(() => parseRecoverUnarchivedWarsArgs(["--aply"])).toThrow(/Unknown argument/);
  });
});

describe("unarchived war recovery run", () => {
  it("does not write in plan mode", async () => {
    const { service, history } = setup();
    const [result] = await service.run(input(), { apply: false });
    expect(result.status).toBe("ready");
    expect(history.persistWarEndHistory).not.toHaveBeenCalled();
  });

  it("archives through the normal path without touching CurrentWar", async () => {
    const { service, history } = setup();
    const [result] = await service.run(input(), { apply: true });
    expect(result.status).toBe("recovered");
    expect(history.persistWarEndHistory).toHaveBeenCalledWith(
      expect.objectContaining({
        preserveCurrentWar: true,
        syncNumber: 10,
        matchType: "FWA",
        outcome: "WIN",
        clanName: "Alpha",
        opponentName: "Bravo",
        prepStartTime: null,
        teamSize: 2,
      }),
    );
  });

  const existing = {
    warId: 900,
    opponentTag: "#BBB222",
    syncNumber: 10,
    matchType: "FWA",
    expectedOutcome: "WIN",
  };

  it("is a no-op for a war that is already archived", async () => {
    const { service, history } = setup({ history: [existing] });
    const [result] = await service.run(input(), { apply: true });
    expect(result.status).toBe("already_recovered");
    expect(history.persistWarEndHistory).not.toHaveBeenCalled();
  });

  it.each([
    [
      "a SKIP row at the same start",
      { history: [{ ...existing, opponentTag: "#SKIP", matchType: "SKIP" }] },
      "another_history_row_has_this_start_time",
    ],
    [
      "an existing row that disagrees",
      { history: [{ ...existing, expectedOutcome: "LOSE" }] },
      "existing_history_differs_from_input",
    ],
    [
      "an existing incomplete row",
      { history: [existing], complete: false },
      "existing_history_incomplete",
    ],
    ["no staged rows", { staged: [] }, "no_staged_rows"],
    ["a short roster", { staged: stagedRows().slice(1) }, "roster_incomplete"],
    [
      "different stars",
      { staged: [...stagedRows(), stagedRow("#P1", 3, 1)] },
      "stars_differ_from_war_log",
    ],
    [
      "a war that has not ended",
      { staged: stagedRows().map((row) => ({ ...row, warState: "inWar" })) },
      "war_not_ended",
    ],
    [
      "a distant end time",
      { staged: stagedRows().map((row) => ({ ...row, warEndTime: new Date("2026-01-03T09:00:00Z") })) },
      "end_time_differs_from_war_log",
    ],
    ["a recent end", { now: new Date("2026-01-04T00:00:00Z") }, "ended_under_25h_ago"],
    ["CurrentWar on the same war", { current: { clanTag: "#AAA111" } }, "current_war_still_on_this_war"],
    ["a missing sync cycle", { syncTime: null }, "sync_cycle_missing"],
    [
      "a sync cycle that cannot own the war",
      { syncTime: new Date("2025-12-20T00:00:00Z") },
      "war_start_outside_sync_cycle",
    ],
    ["another war in the sync", { otherInSync: { warId: 1 } }, "other_history_in_same_sync"],
  ])("blocks on %s", async (_label, options, reason) => {
    const { service, history } = setup(options);
    const [result] = await service.run(input(), { apply: true });
    expect(result.status).toBe("blocked");
    expect(result.reasons).toContain(reason);
    expect(history.persistWarEndHistory).not.toHaveBeenCalled();
  });

  it("stops writing after the first failure", async () => {
    const { service, history } = setup();
    history.persistWarEndHistory.mockRejectedValueOnce(new Error("boom"));
    const results = await service.run(input(rawWar(), rawWar({ clanTag: "#DDD444" })), {
      apply: true,
    });
    expect(results.map((result) => result.status)).toEqual(["failed", "not_attempted"]);
    expect(history.persistWarEndHistory).toHaveBeenCalledTimes(1);
  });
});

describe("recovery archive collaborators", () => {
  it("lets the archive read the verified war log at the staged end time", async () => {
    const [war] = input().wars;
    const snapshot = await createRecoveryHistory(war, warEnd).getWarEndResultSnapshot({
      clanTag: war.clanTag,
      opponentTag: war.opponentTag,
      fallbackClanStars: null,
      fallbackOpponentStars: null,
      warStartTime: war.warStartTime,
      verifiedWarEndTime: warEnd,
    });
    expect(snapshot).toMatchObject({
      clanStars: 5,
      opponentStars: 3,
      clanDestruction: 91.5,
      resultLabel: "WIN",
    });
  });

  it.each([
    ["FWA", "WIN", 1],
    ["BL", null, 0],
  ])("marks only %s wars as skipped for evaluation", async (matchType, expectedOutcome, calls) => {
    const [war] = input(rawWar({ matchType, expectedOutcome })).wars;
    const upsert = vi.fn();
    const violations = (createRecoveryHistory(war, warEnd) as any).warPlanViolations;
    const transition = await violations.syncArchivedEvaluationState({
      tx: { warPlanComplianceEvaluation: { upsert } },
      guildId: "guild-1",
      warId: 900,
    });
    expect(transition).toBeNull();
    expect(upsert).toHaveBeenCalledTimes(calls);
    if (calls) {
      expect(upsert.mock.calls[0][0].create).toMatchObject({
        status: "SKIPPED",
        failureCode: "HISTORICAL_RECOVERY",
      });
    }
  });
});
