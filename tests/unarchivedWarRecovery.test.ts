import { describe, expect, it, vi } from "vitest";
import { buildParticipationRows } from "../src/services/war-events/participationRowBuilder";
import { parseRecoverUnarchivedWarsArgs } from "../src/scripts/recoverUnarchivedWars";
import {
  createRecoveryHistory,
  fingerprintRecoveryPlan,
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

const approved = (overrides: Record<string, unknown> = {}) => {
  const war = rawWar(overrides);
  return { ...war, planFingerprint: fingerprint(war) };
};

function stagedRow(playerTag: string, attackOrder: number, trueStars: number) {
  return {
    warId: 700,
    clanTag: "#AAA111",
    warStartTime: warStart,
    attacksUsed: attackOrder > 0 ? 1 : 0,
    defenderName: null,
    createdAt: warStart,
    updatedAt: warStart,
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

const fingerprint = (war = rawWar(), rows: unknown[] = stagedRows()) =>
  fingerprintRecoveryPlan("guild-1", input(war).wars[0], rows as any);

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
  clanName: "Alpha",
  opponentName: "Bravo",
  prepStartTime: null,
  ...overrides,
});

const lookupRow = (overrides: Record<string, unknown> = {}) => ({
  result: "win",
  endTime: warEnd,
  payload: {
    score: { clanStars: 5, opponentStars: 3, clanDestruction: 91.5, opponentDestruction: 60 },
    clan: { members: [{ tag: "#P1" }, { tag: "#P2" }] },
    attacks: stagedRows()
      .filter((row) => row.attackOrder > 0)
      .map((row) => ({
        attackerTag: row.playerTag,
        attackerName: row.playerName,
        defenderTag: row.defenderTag,
        defenderName: row.defenderName,
        defenderPosition: row.defenderPosition,
        stars: row.stars,
        trueStars: row.trueStars,
        destruction: row.destruction,
        order: row.attackOrder,
      })),
  },
  ...overrides,
});

const participants = (overrides: Record<string, unknown> = {}) =>
  buildParticipationRows({
    guildId: "guild-1",
    warId: "900",
    clanTag: "#AAA111",
    opponentTag: "#BBB222",
    warStartTime: warStart,
    warEndTime: warEnd,
    matchType: "FWA",
    participantRows: stagedRows().filter((row) => row.attackOrder === 0),
    attackRows: stagedRows().filter((row) => row.attackOrder > 0),
  }).map((row) => ({ ...row, ...overrides }));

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
  const skipped = { status: "SKIPPED", failureCode: "HISTORICAL_RECOVERY" };
  Object.assign(db, {
    warPlanComplianceEvaluation: { findUnique: vi.fn().mockResolvedValue(skipped) },
  });
  const history = {
    persistWarEndHistory: vi.fn(async (payload: any) => {
      await payload.recovery.assertWriteBoundary(db);
      // Mirror the real transaction: a failed pre-commit check leaves nothing behind.
      const before = { history: state.history, staged: state.staged };
      state.history = [committed];
      try {
        await payload.recovery.assertBeforeCommit(db, 900);
      } catch (error) {
        Object.assign(state, before);
        throw error;
      }
      state.staged = [];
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
    expect(result).toMatchObject({
      status: "ready",
      planFingerprint: fingerprint(),
      review: { guildId: "guild-1", matchType: "FWA", actualOutcome: "WIN", stagedRows: 4 },
    });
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
    ["without an approved fingerprint", undefined, "approved_plan_fingerprint_required"],
    ["with a stale fingerprint", "0".repeat(64), "plan_fingerprint_differs"],
  ])("does not apply %s", async (_label, planFingerprint, reason) => {
    const { service, history } = setup();
    const [result] = await service.run(input(rawWar({ planFingerprint })), { apply: true });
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

  it.each([
    ["clanDestruction", { clanDestruction: null }],
    ["actualOutcome", { actualOutcome: "TIE" }],
    ["names", { opponentName: "Other" }],
  ])("rolls back before commit when the written %s is wrong", async (field, change) => {
    const { service, committed, state } = setup();
    Object.assign(committed, change);
    const [result] = await service.run(input(approved()), { apply: true });
    expect(result.status).toBe("failed");
    expect(result.reasons).toEqual([`precommit_differs:${field}`, "no_history_row_written"]);
    expect(state.staged).toHaveLength(4);
  });

  it.each([
    ["participantRows", "clanWarParticipation", participants({ attacksMissed: 0 })],
    ["lookupAttacks", "warLookup", lookupRow({ payload: { ...lookupRow().payload, attacks: [] } })],
  ])("rolls back before commit on wrong %s", async (field, table, value) => {
    const { service, db } = setup();
    const target = db[table as "warLookup" | "clanWarParticipation"] as any;
    target[table === "warLookup" ? "findUnique" : "findMany"].mockResolvedValue(value);
    const [result] = await service.run(input(approved()), { apply: true });
    expect(result.reasons[0]).toContain(field);
    expect(result.reasons[1]).toBe("no_history_row_written");
  });

  it("reconciles a failure that happens after the commit", async () => {
    const { service, history, state, committed } = setup();
    history.persistWarEndHistory.mockImplementationOnce(async () => {
      state.history = [committed];
      throw new Error("connection lost");
    });
    const [result] = await service.run(input(approved()), { apply: true });
    expect(result.reasons).toEqual(["connection lost", "history_row_present_inspect"]);
  });

  it("keeps and reports a staged row that appeared during the archive", async () => {
    const { service, history, state } = setup();
    const commit = history.persistWarEndHistory.getMockImplementation()!;
    history.persistWarEndHistory.mockImplementationOnce(async (payload: any) => {
      const warId = await commit(payload);
      state.staged = [stagedRow("#LATE", 0, 0)];
      return warId;
    });
    const [result] = await service.run(input(approved()), { apply: true });
    expect(result).toMatchObject({ status: "recovered", reasons: ["staged_rows_remain_inspect"] });
    expect(state.staged).toHaveLength(1);
  });

  it.each(["attacksUsed", "defenderName", "clanName", "opponentClanName", "playerName"])(
    "changes the fingerprint when staged %s changes",
    (field) => {
      const rows = stagedRows().map((row) => ({ ...row, [field]: "changed" }));
      expect(fingerprint(rawWar(), rows)).not.toBe(fingerprint());
    },
  );

  it.each([
    ["sync number", { syncNumber: 11 }],
    ["match type", { matchType: "BL", expectedOutcome: null }],
    ["war log", { warLog: { ...rawWar().warLog, endTime: "20260103T100005.000Z" } }],
  ])("changes the fingerprint when the supplied %s changes", (_label, change) => {
    expect(fingerprint(rawWar(change))).not.toBe(fingerprint());
  });

  it("binds the guild but ignores row order and bookkeeping timestamps", () => {
    const rows = stagedRows()
      .reverse()
      .map((row) => ({ ...row, updatedAt: warEnd }));
    expect(fingerprint(rawWar(), rows)).toBe(fingerprint());
    expect(fingerprintRecoveryPlan("guild-2", input().wars[0], stagedRows() as any)).not.toBe(
      fingerprint(),
    );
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
    [
      "a fractional staged end",
      { staged: stagedRows().map((row) => ({ ...row, warEndTime: new Date("2026-01-03T10:00:00.500Z") })) },
      "staged_end_time_has_fraction",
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

describe("owner-accepted one-attack difference", () => {
  const log = rawWar().warLog;
  const shortWar = (acceptedMissingAttacks: unknown = 1, attacks = 3) =>
    rawWar({ acceptedMissingAttacks, warLog: { ...log, clan: { ...log.clan, attacks } } });
  // Two observed attacks that explain the official destruction: (100 + 83) / 2 = 91.5.
  const rows = (second = 83) =>
    stagedRows().map((row) =>
      row.attackOrder === 0
        ? row
        : { ...row, defenderTag: `#D${row.attackOrder}`, destruction: row.attackOrder === 1 ? 100 : second },
    );
  const lookup = () => {
    const base = lookupRow();
    base.payload.attacks = base.payload.attacks.map((attack) => ({
      ...attack,
      defenderTag: `#D${attack.order}`,
      destruction: attack.order === 1 ? 100 : 83,
    })) as any;
    return base;
  };
  const approvedShort = () => ({ ...shortWar(), planFingerprint: fingerprint(shortWar(), rows()) });

  it("stays blocked unless the war explicitly accepts it", async () => {
    const { service } = setup({ staged: rows() });
    const [result] = await service.run(input(shortWar(0)), { apply: false });
    expect(result.reasons).toEqual(["attack_history_differs_from_war_log"]);
  });

  it("archives only the observed attacks and keeps every roster member", async () => {
    const { service } = setup({ staged: rows(), lookup: lookup() });
    const [plan] = await service.run(input(shortWar()), { apply: false });
    expect(plan).toMatchObject({ status: "ready", review: { acceptedMissingAttacks: 1 } });
    const [result] = await service.run(input(approvedShort()), { apply: true });
    expect(result).toMatchObject({ status: "recovered", reasons: [] });
  });

  it("recognizes the archived war on a rerun", async () => {
    const { service } = setup({ history: [historyRow()], staged: [] });
    const [result] = await service.run(input(approvedShort()), { apply: true });
    expect(result.status).toBe("already_recovered");
  });

  it.each([
    ["two attacks are missing", shortWar(1, 4), rows(), "attack_history_differs_from_war_log"],
    ["nothing is missing", shortWar(1, 2), rows(), "attack_history_differs_from_war_log"],
    ["destruction is unexplained", shortWar(), rows(70), "destruction_differs_from_war_log"],
  ])("blocks when %s", async (_label, war, staged, reason) => {
    const { service } = setup({ staged });
    const [result] = await service.run(input(war), { apply: false });
    expect(result.reasons).toEqual([reason]);
  });

  it("is covered by the plan fingerprint", () => {
    expect(fingerprint(shortWar(1), rows())).not.toBe(fingerprint(shortWar(0), rows()));
  });

  it.each([2, -1, "1", true])("rejects an accepted count of %j", (value) => {
    expect(() => input(shortWar(value))).toThrow(/Invalid war/);
  });
});
