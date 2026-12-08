import { describe, expect, it, vi } from "vitest";
import { parseRecoverUnarchivedWarsArgs } from "../src/scripts/recoverUnarchivedWars";
import {
  createRecoveryHistory,
  digestStagedEvidence,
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
      clan: { stars: 5, destructionPercentage: 91.5, attacks: 2 },
      opponent: { tag: "#BBB222", stars: 3, destructionPercentage: 60 },
    },
    ...overrides,
  };
}

/** Parse with a legal team size, then shrink to the two-player fixture roster. */
const input = (...wars: any[]) => {
  const raw = wars.length ? wars : [rawWar()];
  const parsed = parseRecoveryInput({
    guildId: "guild-1",
    wars: raw.map((war) =>
      war.warLog?.teamSize === 2 ? { ...war, warLog: { ...war.warLog, teamSize: 5 } } : war,
    ),
  });
  parsed.wars.forEach((war, index) => {
    if (raw[index].warLog?.teamSize === 2) war.warLog = { ...war.warLog, teamSize: 2 };
  });
  return parsed;
};

const approved = (overrides: Record<string, unknown> = {}) =>
  rawWar({ evidenceDigest: digest(), ...overrides });

function stagedRow(playerTag: string, attackOrder: number, trueStars: number) {
  return {
    warId: 700,
    playerName: playerTag,
    playerPosition: 1,
    attackNumber: attackOrder,
    defenderTag: null,
    defenderPosition: null,
    stars: trueStars,
    destruction: 0,
    attackSeenAt: warStart,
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

const digest = (rows: unknown[] = stagedRows()) => digestStagedEvidence(rows as any);

const historyRow = (overrides: Record<string, unknown> = {}) => ({
  warId: 900,
  opponentTag: "#BBB222",
  syncNumber: 10,
  matchType: "FWA",
  expectedOutcome: "WIN",
  actualOutcome: "WIN",
  clanStars: 5,
  opponentStars: 3,
  clanDestruction: 91.5,
  opponentDestruction: 60,
  warEndTime: warEnd,
  ...overrides,
});

const lookupRow = (overrides: Record<string, unknown> = {}) => ({
  result: "win",
  endTime: warEnd,
  payload: {
    score: { clanStars: 5, opponentStars: 3, clanDestruction: 91.5, opponentDestruction: 60 },
  },
  ...overrides,
});

const participants = (overrides: Record<string, unknown> = {}) =>
  [3, 2].map((trueStars) => ({
    attacksUsed: 1,
    trueStars,
    matchType: "FWA",
    warStartTime: warStart,
    warEndTime: warEnd,
    ...overrides,
  }));

const pointsRow = (overrides: Record<string, unknown> = {}) => ({
  guildId: "guild-1",
  opponentTag: "BBB222",
  syncNum: 10,
  confirmedByClanMail: true,
  lastKnownMatchType: "FWA",
  lastKnownOutcome: "WIN",
  ...overrides,
});

const mailRow = (overrides: Record<string, unknown> = {}) => ({
  guildId: "guild-1",
  opponentTag: "BBB222",
  warId: 700,
  ...overrides,
});

type Options = {
  history?: unknown[];
  staged?: unknown[];
  currentWars?: unknown[];
  points?: unknown[];
  mail?: unknown[];
  syncTime?: Date | null;
  otherInSync?: unknown;
  orphanLookups?: number;
  lookup?: unknown;
  participation?: unknown[];
  complete?: boolean;
  now?: Date;
};

/** In-memory stand-in whose archive mock runs the transaction-boundary check like the real one. */
function setup(options: Options = {}) {
  const state = {
    history: options.history ?? [],
    staged: options.staged ?? stagedRows(),
  };
  const db = {
    clanWarHistory: {
      findMany: vi.fn(async () => state.history),
      findFirst: vi.fn().mockResolvedValue(options.otherInSync ?? null),
    },
    warAttacks: { findMany: vi.fn(async () => state.staged) },
    currentWar: {
      findMany: vi.fn().mockResolvedValue(
        options.currentWars ?? [{ guildId: "guild-1", startTime: new Date("2026-01-09T00:00:00Z") }],
      ),
    },
    clanPointsSync: { findMany: vi.fn().mockResolvedValue(options.points ?? [pointsRow()]) },
    warMailLifecycle: { findMany: vi.fn().mockResolvedValue(options.mail ?? [mailRow()]) },
    warLookup: {
      count: vi.fn().mockResolvedValue(options.orphanLookups ?? 0),
      findUnique: vi.fn().mockResolvedValue(options.lookup ?? lookupRow()),
    },
    clanWarParticipation: {
      count: vi.fn().mockResolvedValue(0),
      findMany: vi.fn().mockResolvedValue(options.participation ?? participants()),
    },
    syncCycle: {
      findUnique: vi.fn().mockResolvedValue(
        options.syncTime === null
          ? null
          : { syncTime: options.syncTime ?? new Date("2026-01-01T11:00:00.000Z") },
      ),
    },
  };
  const committed = historyRow();
  const history = {
    persistWarEndHistory: vi.fn(async (payload: any) => {
      await payload.recovery.assertWriteBoundary(db);
      state.history = [committed];
      return 900;
    }),
    isWarEndArchiveComplete: vi.fn().mockResolvedValue(options.complete ?? true),
  };
  const service = new UnarchivedWarRecoveryService(
    db as any,
    () => history as any,
    () => options.now ?? new Date("2026-01-10T00:00:00.000Z"),
  );
  return { service, history, db, state, committed };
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

  const log = rawWar().warLog;
  it.each([
    ["no official attack count", { clan: { stars: 5, destructionPercentage: 91.5 } }],
    ["too many attacks", { clan: { ...log.clan, attacks: 11 } }],
    ["too many stars", { clan: { ...log.clan, stars: 16 } }],
    ["destruction above 100", { clan: { ...log.clan, destructionPercentage: 101 } }],
    ["an impossible team size", { teamSize: 51 }],
    ["a result that contradicts the stars", { result: "lose" }],
    [
      "a tie claimed when destruction decides",
      { result: "tie", opponent: { ...log.opponent, stars: 5 } },
    ],
  ])("rejects a war log with %s", (_label, change) => {
    expect(() => input(rawWar({ warLog: { ...log, teamSize: 5, ...change } }))).toThrow(
      /Invalid war/,
    );
  });

  it("accepts an equal-star war decided by destruction", () => {
    const warLog = { ...log, result: "win", opponent: { ...log.opponent, stars: 5 } };
    expect(() => input(rawWar({ warLog: { ...warLog, teamSize: 5 } }))).not.toThrow();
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
  it("does not write in plan mode and prints the evidence digest", async () => {
    const { service, history } = setup();
    const [result] = await service.run(input(), { apply: false });
    expect(result).toMatchObject({ status: "ready", evidenceDigest: digest() });
    expect(history.persistWarEndHistory).not.toHaveBeenCalled();
  });

  it("archives in recovery mode and verifies the stored results", async () => {
    const { service, history } = setup();
    const [result] = await service.run(input(approved()), { apply: true });
    expect(result).toMatchObject({ status: "recovered", reasons: [] });
    expect(history.persistWarEndHistory).toHaveBeenCalledWith(
      expect.objectContaining({
        preserveCurrentWar: true,
        prepStartTime: null,
        recovery: expect.objectContaining({ actualOutcome: "WIN" }),
      }),
    );
  });

  it.each([
    ["without an approved digest", undefined, "approved_evidence_digest_required"],
    ["with a stale approved digest", "0".repeat(64), "staged_evidence_differs_from_approved"],
  ])("does not apply %s", async (_label, evidenceDigest, reason) => {
    const { service, history } = setup();
    const [result] = await service.run(input(rawWar({ evidenceDigest })), { apply: true });
    expect(result.reasons).toEqual([reason]);
    expect(history.persistWarEndHistory).not.toHaveBeenCalled();
  });

  it.each([
    [
      "history created after preflight",
      (state: any) => (state.history = [historyRow({ actualOutcome: "LOSE" })]),
      "write_boundary:existing_history_differs",
    ],
    [
      "staged evidence changed after preflight",
      (state: any) =>
        (state.staged = state.staged.map((row: any) => ({ ...row, destruction: 1 }))),
      "write_boundary:staged_evidence_changed",
    ],
  ])("aborts at the write boundary on %s", async (_label, change, reason) => {
    const { service, history, state, db } = setup();
    history.persistWarEndHistory.mockImplementationOnce(async (payload: any) => {
      change(state);
      await payload.recovery.assertWriteBoundary(db);
      return 900;
    });
    const [result] = await service.run(input(approved()), { apply: true });
    expect(result.status).toBe("failed");
    expect(result.reasons[0]).toContain(reason);
  });

  it("is a no-op for a war whose stored results all match", async () => {
    const { service, history } = setup({ history: [historyRow()], staged: [] });
    const [result] = await service.run(input(approved()), { apply: true });
    expect(result.status).toBe("already_recovered");
    expect(history.persistWarEndHistory).not.toHaveBeenCalled();
  });

  it.each([
    ["syncNumber", { history: [historyRow({ syncNumber: 11 })] }],
    ["expectedOutcome", { history: [historyRow({ expectedOutcome: "LOSE" })] }],
    ["actualOutcome", { history: [historyRow({ actualOutcome: "TIE" })] }],
    ["clanStars", { history: [historyRow({ clanStars: 4 })] }],
    ["opponentStars", { history: [historyRow({ opponentStars: 2 })] }],
    ["clanDestruction", { history: [historyRow({ clanDestruction: null })] }],
    ["opponentDestruction", { history: [historyRow({ opponentDestruction: 61 })] }],
    ["warEndTime", { history: [historyRow({ warEndTime: null })] }],
    ["lookupResult", { lookup: lookupRow({ result: "lose" }) }],
    ["lookupScore", { lookup: lookupRow({ payload: {} }) }],
    ["participantAttacks", { participation: participants({ attacksUsed: 2 }) }],
    ["participantCount", { participation: participants().slice(1) }],
    ["participantIdentity", { participation: participants({ matchType: "BL" }) }],
    ["archiveCompleteness", { complete: false }],
  ])("does not accept an existing archive with a wrong %s", async (field, options) => {
    const { service, history } = setup({ history: [historyRow()], ...options });
    const [result] = await service.run(input(approved()), { apply: true });
    expect(result.status).toBe("blocked");
    expect(result.reasons).toEqual(expect.arrayContaining(["existing_history_differs", field]));
    expect(history.persistWarEndHistory).not.toHaveBeenCalled();
  });

  it("reports a committed war whose stored results differ", async () => {
    const { service, committed } = setup();
    committed.clanDestruction = 1;
    const [result] = await service.run(input(approved()), { apply: true });
    expect(result.status).toBe("failed");
    expect(result.reasons).toEqual([
      "committed_but_differs:clanDestruction",
      "history_row_present_inspect",
    ]);
  });

  const otherAttack = stagedRow("#P1", 1, 3);
  it.each([
    [
      "a SKIP row at the same start",
      { history: [historyRow({ opponentTag: "#SKIP", matchType: "SKIP" })] },
      "another_history_row_has_this_start_time",
    ],
    ["a missing attack", { staged: stagedRows().slice(0, 3) }, "attack_history_differs_from_war_log"],
    [
      "an attacker outside the roster",
      { staged: [...stagedRows().slice(0, 3), stagedRow("#P9", 2, 2)] },
      "attack_rows_inconsistent",
    ],
    ["no staged rows", { staged: [] }, "no_staged_rows"],
    ["a short roster", { staged: stagedRows().slice(1) }, "roster_incomplete"],
    ["different stars", { staged: [...stagedRows().slice(0, 3), otherAttack] }, "stars_differ_from_war_log"],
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
    [
      "CurrentWar on the same war",
      { currentWars: [{ guildId: "guild-1", startTime: warStart }] },
      "current_war_still_on_this_war",
    ],
    ["a clan this guild does not track", { currentWars: [] }, "guild_does_not_solely_track_clan"],
    [
      "a clan another guild also tracks",
      { currentWars: [{ guildId: "guild-1" }, { guildId: "guild-2" }] },
      "guild_does_not_solely_track_clan",
    ],
    [
      "another guild's record for the war",
      { points: [pointsRow(), pointsRow({ guildId: "guild-2" })] },
      "war_record_owned_by_another_guild",
    ],
    ["no guild record for the war", { points: [], mail: [] }, "no_guild_owned_war_record"],
    ["a record for another opponent", { mail: [mailRow({ opponentTag: "CCC333" })] }, "war_record_opponent_differs"],
    ["a mail record for another war id", { mail: [mailRow({ warId: 701 })] }, "war_mail_war_id_differs"],
    ["a different recorded sync", { points: [pointsRow({ syncNum: 9 })] }, "points_sync_number_differs"],
    [
      "a different confirmed match type",
      { points: [pointsRow({ lastKnownMatchType: "BL" })] },
      "confirmed_match_type_differs",
    ],
    [
      "a different confirmed expected outcome",
      { points: [pointsRow({ lastKnownOutcome: "LOSE" })] },
      "confirmed_expected_outcome_differs",
    ],
    ["archive rows without history", { orphanLookups: 1 }, "archive_rows_without_history"],
    ["a missing sync cycle", { syncTime: null }, "sync_cycle_missing"],
    [
      "a sync cycle that cannot own the war",
      { syncTime: new Date("2025-12-20T00:00:00Z") },
      "war_start_outside_sync_cycle",
    ],
    ["another war in the sync", { otherInSync: { warId: 1 } }, "other_history_in_same_sync"],
  ])("blocks on %s", async (_label, options, reason) => {
    const { service, history } = setup(options);
    const [result] = await service.run(input(approved()), { apply: true });
    expect(result.status).toBe("blocked");
    expect(result.reasons).toContain(reason);
    expect(history.persistWarEndHistory).not.toHaveBeenCalled();
  });

  it("stops writing after the first failure", async () => {
    const { service, history } = setup();
    history.persistWarEndHistory.mockRejectedValueOnce(new Error("boom"));
    const results = await service.run(input(approved(), approved({ clanTag: "#DDD444" })), {
      apply: true,
    });
    expect(results.map((result) => result.status)).toEqual(["failed", "not_attempted"]);
    expect(results[0].reasons).toEqual(["boom", "no_history_row_written"]);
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
    const create = vi.fn();
    const violations = (createRecoveryHistory(war, warEnd) as any).warPlanViolations;
    const transition = await violations.syncArchivedEvaluationState({
      tx: { warPlanComplianceEvaluation: { create } },
      guildId: "guild-1",
      warId: 900,
    });
    expect(transition).toBeNull();
    expect(create).toHaveBeenCalledTimes(calls);
    if (calls) {
      expect(create.mock.calls[0][0].data).toMatchObject({
        status: "SKIPPED",
        failureCode: "HISTORICAL_RECOVERY",
      });
    }
  });
});
