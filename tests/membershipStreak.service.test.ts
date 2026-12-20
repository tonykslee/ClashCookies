import { describe, expect, it, vi } from "vitest";
import {
  computeMembershipStreaksFromEvidence,
  MembershipStreakService,
} from "../src/services/MembershipStreakService";
import { HomeMembershipAnalyticsService } from "../src/services/HomeMembershipAnalyticsService";
import { cwlContinuityPairKey } from "../src/services/CwlContinuityEvidenceService";
import { NonFwaMembershipEvidenceService } from "../src/services/NonFwaMembershipEvidenceService";

const guildId = "guild-1";
const playerTag = "#P2222";
const otherPlayerTag = "#P8888";
const rockyRoad = "#RRRR";
const partyBlizzard = "#GJJJ";
const otherAllianceClan = "#CULP";
const validTagAlphabet = "PYLQGRJCUV0289";

function generatedTag(index: number, prefix = "P"): string {
  let value = Math.max(0, index);
  let suffix = "";
  do {
    suffix = validTagAlphabet[value % validTagAlphabet.length] + suffix;
    value = Math.floor(value / validTagAlphabet.length);
  } while (value > 0);
  return `#${prefix}${suffix.padStart(5, "P")}`;
}

function time(day: number): Date {
  return new Date(`2026-08-${String(day).padStart(2, "0")}T12:00:00.000Z`);
}

type Fixture = {
  cycles?: any[];
  snapshots?: any[];
  warAttacks?: any[];
  points?: any[];
  evaluations?: any[];
  histories?: any[];
  participation?: any[];
  trackedClans?: any[];
  lookups?: any[];
  currentWars?: any[];
};

function matchesWhere(row: any, where: any): boolean {
  if (!where) return true;
  for (const [field, condition] of Object.entries(where)) {
    if (field === "AND" || field === "OR") continue;
    const value = row?.[field];
    if (value === undefined) continue;
    if (condition && typeof condition === "object" && "in" in condition) {
      if (!(condition as { in: unknown[] }).in.some((candidate) =>
        candidate instanceof Date && value instanceof Date
          ? candidate.getTime() === value.getTime()
          : String(candidate) === String(value),
      )) return false;
      continue;
    }
    if (condition && typeof condition === "object" && "lte" in condition) {
      if (value instanceof Date && value.getTime() > (condition as { lte: Date }).lte.getTime()) return false;
      continue;
    }
    if (condition && typeof condition === "object" && "gte" in condition) {
      if (value instanceof Date && value.getTime() < (condition as { gte: Date }).gte.getTime()) return false;
      continue;
    }
    if (condition === null && value !== null) return false;
    if (String(value) !== String(condition)) return false;
  }
  return true;
}

function filteredRows(rows: any[], args: any): any[] {
  return rows.filter((row) => matchesWhere(row, args?.where));
}

function groupedBoundaryRows(rows: any[], args: any): any[] {
  const byTime = new Map<number, Date>();
  for (const row of rows) if (row?.syncTime instanceof Date) byTime.set(row.syncTime.getTime(), row.syncTime);
  return [...byTime.values()]
    .sort((a, b) => b.getTime() - a.getTime())
    .slice(0, args?.take ?? Number.MAX_SAFE_INTEGER)
    .map((syncTime) => ({ syncTime }));
}

function groupedParticipationRows(rows: any[], args: any): any[] {
  const by = Array.isArray(args?.by) && args.by.length > 0 ? args.by : ["warId", "clanTag"];
  const grouped = new Map<string, { values: any; count: number }>();
  for (const row of filteredRows(rows, args)) {
    const values = Object.fromEntries(by.map((field: string) => [field, row[field] ?? null]));
    const key = JSON.stringify(values);
    const current = grouped.get(key) ?? { values, count: 0 };
    current.count += 1;
    grouped.set(key, current);
  }
  return [...grouped.values()].map((row) => ({
    ...row.values,
    _count: { playerTag: row.count },
  }));
}

function makeDb(fixture: Fixture = {}) {
  const points = (fixture.points ?? []).map((row) => ({ needsValidation: false, ...row }));
  return {
    syncCycle: {
      findMany: vi.fn(async (args: any) => filteredRows(fixture.cycles ?? [], args)),
      groupBy: vi.fn(async (args: any) => groupedBoundaryRows(fixture.cycles ?? [], args)),
    },
    syncClanMemberSnapshot: {
      findMany: vi.fn(async (args: any) => filteredRows(fixture.snapshots ?? [], args)),
      groupBy: vi.fn(async (args: any) => groupedBoundaryRows(fixture.snapshots ?? [], args)),
    },
    currentWar: { findMany: vi.fn(async (args: any) => filteredRows(fixture.currentWars ?? [], args)) },
    warAttacks: { findMany: vi.fn(async (args: any) => filteredRows(fixture.warAttacks ?? [], args)) },
    clanPointsSync: { findMany: vi.fn(async (args: any) => filteredRows(points, args)) },
    warPlanComplianceEvaluation: { findMany: vi.fn(async () => fixture.evaluations ?? []) },
    clanWarHistory: { findMany: vi.fn(async () => fixture.histories ?? []) },
    clanWarParticipation: {
      findMany: vi.fn(async (args: any) => filteredRows(fixture.participation ?? [], args)),
      groupBy: vi.fn(async (args: any) => groupedParticipationRows(fixture.participation ?? [], args)),
    },
    trackedClan: {
      findMany: vi.fn(async () => fixture.trackedClans ?? [
        { tag: rockyRoad },
        { tag: partyBlizzard },
        { tag: otherAllianceClan },
      ]),
    },
    warLookup: { findMany: vi.fn(async (args: any) => filteredRows(fixture.lookups ?? [], args)) },
  };
}

function historical(
  syncNumber: number,
  day: number,
  clanTag: string,
  participants: string[] = [playerTag],
  warId = 100000 + syncNumber,
) {
  return {
    point: {
      guildId,
      syncNum: syncNumber,
      warId: String(warId),
      clanTag,
      warStartTime: time(day),
      opponentTag: "#0PP2",
    },
    history: {
      warId,
      syncNumber,
      matchType: "FWA",
      clanTag,
      warStartTime: time(day),
      opponentTag: "#0PP2",
    },
    participation: participants.map((tag) => ({ guildId, warId: String(warId), clanTag, playerTag: tag })),
  };
}

function nonFwaHistorical(
  syncNumber: number,
  day: number,
  clanTag: string,
  matchType: "BL" | "MM" = "BL",
  participants: string[] = [playerTag],
  warId = 300000 + syncNumber,
) {
  const history = {
    warId,
    syncNumber,
    matchType,
    clanTag,
    warStartTime: time(day),
    opponentTag: "#0PP2",
  };
  return {
    history,
    participation: participants.map((tag) => ({
      guildId,
      warId: String(warId),
      clanTag,
      opponentTag: "#0PP2",
      matchType,
      warStartTime: time(day),
      playerTag: tag,
    })),
  };
}

function activeCandidate(syncNumber: number, day: number, clanTag = rockyRoad, warId = 200000 + syncNumber, teamSize: number | null = null) {
  return {
    guildId,
    clanTag: clanTag.replace(/^#/, ""),
    warId,
    startTime: time(day),
    opponentTag: "0PP2",
    teamSize,
    syncNumber,
    matchType: "FWA",
    inferredMatchType: false,
  };
}

function activeRoster(syncNumber: number, day: number, clanTag = rockyRoad, tag = playerTag, warId = 200000 + syncNumber) {
  return {
    warId,
    clanTag,
    opponentClanTag: "#0PP2",
    warStartTime: time(day),
    warEndTime: null,
    warState: "inWar",
    playerTag: tag,
  };
}

function activeCurrentWar(
  syncNumber: number,
  day: number,
  clanTag: string,
  matchType: "FWA" | "BL" | "MM",
  warId: number | null,
  teamSize = 50,
) {
  return {
    guildId,
    clanTag,
    warId,
    syncNumber,
    startTime: time(day),
    opponentTag: "#0PP2",
    teamSize,
    matchType,
    inferredMatchType: false,
    state: "preparation",
  };
}

function activeRosterForCurrentWar(
  current: ReturnType<typeof activeCurrentWar>,
  playerTags: string[],
) {
  return playerTags.map((tag) => ({
    warId: current.warId,
    clanTag: current.clanTag,
    opponentClanTag: current.opponentTag,
    warStartTime: current.startTime,
    warEndTime: null,
    warState: "preparation",
    attackOrder: 0,
    playerTag: tag,
  }));
}

function lookup(warId: number, clanTag: string, teamSize = 1) {
  return {
    warId: String(warId),
    clanTag,
    payload: { warMeta: { teamSizeSource: "war_event_snapshot", teamSize } },
  };
}

function complianceEvaluation(history: any) {
  return {
    guildId,
    warId: history.warId,
    warHistory: { ...history },
  };
}

function serviceFor(fixture: Fixture, candidates: any[] = [], conflict = false, cwlContinuityReader: any = null) {
  const db = makeDb(fixture);
  const activeReader = {
    findPersistedActiveSyncNumber: vi.fn(async () => ({
      syncNumber: candidates.length === 1 ? candidates[0].syncNumber : null,
      conflict,
      candidates,
    })),
  };
  return { service: new MembershipStreakService(db, activeReader, cwlContinuityReader), db, activeReader };
}

function historicalFixture(rows: ReturnType<typeof historical>[]) {
  return {
    cycles: rows.map((row) => ({ guildId, syncNumber: row.point.syncNum, syncTime: row.point.warStartTime })),
    points: rows.map((row) => row.point),
    histories: rows.map((row) => row.history),
    participation: rows.flatMap((row) => row.participation),
  };
}

function input(playerTags = [playerTag], maxBoundaries?: number) {
  return { guildId, playerTags, ...(maxBoundaries === undefined ? {} : { maxBoundaries }) };
}

function pureEvidence(
  boundaryTime: Date,
  status: "RESOLVED" | "AMBIGUOUS" | "ABSENT" | "UNKNOWN",
  clanTag: string | null = rockyRoad,
  cwlExempt = false,
) {
  const resolved = status === "RESOLVED";
  const positive = resolved || status === "AMBIGUOUS";
  return {
    playerTag,
    boundaryTime,
    fwa: {
      status,
      clanTag: resolved ? clanTag : null,
      clanTags: positive && clanTag ? [clanTag] : [],
      source: positive ? "FWA_WAR_PARTICIPATION" as const : null,
    },
    alliance: {
      positive,
      clanTags: positive && clanTag ? [clanTag] : [],
      ambiguous: status === "AMBIGUOUS",
      sources: positive ? ["FWA_EVIDENCE" as const] : [],
    },
    ...(cwlExempt ? { continuity: { cwlExempt: true as const, source: "CWL_EXCURSION" as const } } : {}),
  };
}

function canonicalIdentities(boundaries: Date[], startSync = 556) {
  return boundaries.map((boundaryTime, index) => ({ boundaryTime, syncNumber: startSync - index }));
}

const HOUR_MS = 60 * 60 * 1000;

/** Syncs are two days apart; preparation follows the sync and battle day follows preparation. */
function syncAt(index: number): Date {
  return new Date(Date.UTC(2026, 7, 1, 12) + index * 48 * HOUR_MS);
}

function afterMs(base: Date, ms: number): Date {
  return new Date(base.getTime() + ms);
}

function chronological<T extends { history: any; participation: any[]; point?: any }>(row: T, index: number): T {
  const prepStartTime = afterMs(syncAt(index), HOUR_MS);
  const warStartTime = afterMs(prepStartTime, 23 * HOUR_MS);
  return {
    ...row,
    history: { ...row.history, prepStartTime, warStartTime },
    participation: row.participation.map((entry) => ({ ...entry, warStartTime })),
    ...(row.point ? { point: { ...row.point, warStartTime } } : {}),
  };
}

/** Applies the history filters the way the database would, and rejects operators it does not model. */
function matchesHistoryWhere(row: any, where: any): boolean {
  return Object.entries<any>(where).every(([field, condition]) => {
    if (field === "OR") return condition.some((branch: any) => matchesHistoryWhere(row, branch));
    const value = row[field] ?? null;
    if (condition === null || typeof condition !== "object") return value === condition;
    return Object.entries<any>(condition).every(([operator, operand]) => {
      if (operator === "in") return operand.includes(value);
      if (operator === "gte") return value !== null && value >= operand;
      if (operator === "lte") return value !== null && value <= operand;
      throw new Error(`unsupported history filter: ${operator}`);
    });
  });
}

function queryAwareDb(fixture: Fixture) {
  const db = makeDb(fixture);
  db.clanWarHistory.findMany = vi.fn(async (args?: any) =>
    (fixture.histories ?? []).filter((row) => matchesHistoryWhere(row, args.where)));
  return db;
}

describe("MembershipStreakService", () => {
  it("attaches bounded CWL-neutral evidence without changing the FWA status", async () => {
    const boundaryTime = time(3);
    const cwlContinuityReader = {
      getEvidence: vi.fn(async () => ({
        exemptPairs: new Set([cwlContinuityPairKey(playerTag, boundaryTime)]),
        neutralBoundaryCount: 1,
        neutralPlayerCount: 1,
        candidatesRejected: 0,
        ambiguousCandidates: 0,
      })),
    };
    const built = serviceFor({ cycles: [{ guildId, syncNumber: 556, syncTime: boundaryTime }] }, [], false, cwlContinuityReader);

    const batch = await built.service.getMembershipStreakBatchForPlayers(input());

    expect(cwlContinuityReader.getEvidence).toHaveBeenCalledTimes(1);
    expect(batch.evidenceByPlayer[playerTag][0]).toMatchObject({ fwa: { status: "UNKNOWN" }, continuity: { cwlExempt: true, source: "CWL_EXCURSION" } });
    expect(batch.streaks[0]).toMatchObject({ latestFwaEvidenceStatus: "UNKNOWN", latestCwlContinuityExempt: true });
  });

  it("treats CWL-neutral UNKNOWN boundaries as continuity-neutral for S/A", () => {
    const boundaries = [6, 5, 4, 3, 2, 1].map(time);
    const result = computeMembershipStreaksFromEvidence(
      playerTag,
      boundaries,
      [
        pureEvidence(boundaries[0], "RESOLVED"),
        pureEvidence(boundaries[1], "UNKNOWN", null, true),
        pureEvidence(boundaries[2], "UNKNOWN", null, true),
        pureEvidence(boundaries[3], "UNKNOWN", null, true),
        pureEvidence(boundaries[4], "RESOLVED"),
        pureEvidence(boundaries[5], "RESOLVED"),
      ],
      false,
      canonicalIdentities(boundaries),
    );

    expect(result).toMatchObject({ clanStreakSyncs: 3, allianceStreakSyncs: 3, clanStreakIsLowerBound: false, allianceStreakIsLowerBound: false });
  });

  it("treats CWL-neutral ABSENT boundaries as continuity-neutral without changing FWA status", () => {
    const boundaries = [3, 2, 1].map(time);
    const result = computeMembershipStreaksFromEvidence(
      playerTag,
      boundaries,
      [pureEvidence(boundaries[0], "RESOLVED"), pureEvidence(boundaries[1], "ABSENT", null, true), pureEvidence(boundaries[2], "RESOLVED")],
      false,
      canonicalIdentities(boundaries),
    );

    expect(result).toMatchObject({ clanStreakSyncs: 2, allianceStreakSyncs: 2, latestFwaEvidenceStatus: "RESOLVED" });
  });

  it("skips multiple leading CWL-neutral boundaries to the prior FWA anchor", () => {
    const boundaries = [4, 3, 2, 1].map(time);
    const result = computeMembershipStreaksFromEvidence(
      playerTag,
      boundaries,
      [pureEvidence(boundaries[0], "UNKNOWN", null, true), pureEvidence(boundaries[1], "ABSENT", null, true), pureEvidence(boundaries[2], "RESOLVED"), pureEvidence(boundaries[3], "RESOLVED")],
      false,
      canonicalIdentities(boundaries),
    );

    expect(result).toMatchObject({ clanStreakSyncs: 2, allianceStreakSyncs: 2, clanStreakIsLowerBound: false, allianceStreakIsLowerBound: false });
  });

  it("does not neutralize ambiguous or resolved FWA evidence when flagged", () => {
    const boundaries = [3, 2].map(time);
    const result = computeMembershipStreaksFromEvidence(
      playerTag,
      boundaries,
      [pureEvidence(boundaries[0], "RESOLVED"), pureEvidence(boundaries[1], "AMBIGUOUS", rockyRoad, true)],
      false,
      canonicalIdentities(boundaries),
    );
    const resolvedFlagged = computeMembershipStreaksFromEvidence(
      playerTag,
      boundaries,
      [pureEvidence(boundaries[0], "RESOLVED"), pureEvidence(boundaries[1], "RESOLVED", rockyRoad, true)],
      false,
      canonicalIdentities(boundaries),
    );

    expect(result).toMatchObject({ clanStreakSyncs: 1, clanStreakIsLowerBound: true, allianceStreakSyncs: 1, allianceStreakIsLowerBound: true });
    expect(resolvedFlagged).toMatchObject({ clanStreakSyncs: 2, allianceStreakSyncs: 2, clanStreakIsLowerBound: false });
  });

  it("does not bridge a resolved observation in another clan or a canonical sync gap", () => {
    const boundaries = [3, 2, 1].map(time);
    const otherClan = computeMembershipStreaksFromEvidence(
      playerTag,
      boundaries,
      [pureEvidence(boundaries[0], "RESOLVED"), pureEvidence(boundaries[1], "RESOLVED", otherAllianceClan, true), pureEvidence(boundaries[2], "RESOLVED")],
      false,
      canonicalIdentities(boundaries),
    );
    const gap = computeMembershipStreaksFromEvidence(
      playerTag,
      boundaries,
      [pureEvidence(boundaries[0], "RESOLVED"), pureEvidence(boundaries[1], "UNKNOWN", null, true), pureEvidence(boundaries[2], "RESOLVED")],
      false,
      [{ boundaryTime: boundaries[0], syncNumber: 545 }, { boundaryTime: boundaries[1], syncNumber: null }, { boundaryTime: boundaries[2], syncNumber: 543 }],
    );

    expect(otherClan).toMatchObject({ clanStreakSyncs: 1, allianceStreakSyncs: 3 });
    expect(gap).toMatchObject({ clanStreakSyncs: 1, allianceStreakSyncs: 1, clanStreakIsLowerBound: true, allianceStreakIsLowerBound: true });
  });

  it("keeps ordinary UNKNOWN lower-bounded, ABSENT exact, and bounded history lower-bounded", () => {
    const boundaries = [3, 2, 1].map(time);
    const unknown = computeMembershipStreaksFromEvidence(playerTag, boundaries, [pureEvidence(boundaries[0], "RESOLVED"), pureEvidence(boundaries[1], "UNKNOWN"), pureEvidence(boundaries[2], "RESOLVED")], false, canonicalIdentities(boundaries));
    const absent = computeMembershipStreaksFromEvidence(playerTag, boundaries, [pureEvidence(boundaries[0], "RESOLVED"), pureEvidence(boundaries[1], "ABSENT"), pureEvidence(boundaries[2], "RESOLVED")], false, canonicalIdentities(boundaries));
    const bounded = computeMembershipStreaksFromEvidence(playerTag, boundaries, [pureEvidence(boundaries[0], "RESOLVED"), pureEvidence(boundaries[1], "RESOLVED"), pureEvidence(boundaries[2], "RESOLVED")], true, canonicalIdentities(boundaries));

    expect(unknown).toMatchObject({ clanStreakSyncs: 1, clanStreakIsLowerBound: true, allianceStreakSyncs: 1, allianceStreakIsLowerBound: true });
    expect(absent).toMatchObject({ clanStreakSyncs: 1, clanStreakIsLowerBound: false, allianceStreakSyncs: 1, allianceStreakIsLowerBound: false });
    expect(bounded).toMatchObject({ clanStreakSyncs: 3, clanStreakIsLowerBound: true, allianceStreakSyncs: 3, allianceStreakIsLowerBound: true });
  });

  it("marks truncated continuous S/A histories lower-bounded but keeps definitive breaks exact", () => {
    const boundaries = [4, 3, 2, 1].map(time);
    const continuous = computeMembershipStreaksFromEvidence(
      playerTag,
      boundaries,
      boundaries.map((boundaryTime) => pureEvidence(boundaryTime, "RESOLVED")),
      true,
      canonicalIdentities(boundaries),
    );
    const physicalBreak = computeMembershipStreaksFromEvidence(
      playerTag,
      boundaries,
      [
        pureEvidence(boundaries[0], "RESOLVED", rockyRoad),
        pureEvidence(boundaries[1], "RESOLVED", rockyRoad),
        pureEvidence(boundaries[2], "RESOLVED", otherAllianceClan),
        pureEvidence(boundaries[3], "RESOLVED", otherAllianceClan),
      ],
      true,
      canonicalIdentities(boundaries),
    );
    const allianceBreakEvidence = pureEvidence(boundaries[2], "RESOLVED", "#OUTSIDE");
    allianceBreakEvidence.alliance = {
      status: "ABSENT",
      positive: false,
      clanTags: [],
      ambiguous: false,
      sources: [],
    };
    const allianceBreak = computeMembershipStreaksFromEvidence(
      playerTag,
      boundaries,
      [
        pureEvidence(boundaries[0], "RESOLVED", rockyRoad),
        pureEvidence(boundaries[1], "RESOLVED", rockyRoad),
        allianceBreakEvidence,
        pureEvidence(boundaries[3], "RESOLVED", "#OUTSIDE"),
      ],
      true,
      canonicalIdentities(boundaries),
    );

    expect(continuous).toMatchObject({
      clanStreakSyncs: 4,
      clanStreakIsLowerBound: true,
      allianceStreakSyncs: 4,
      allianceStreakIsLowerBound: true,
    });
    expect(physicalBreak).toMatchObject({
      clanStreakSyncs: 2,
      clanStreakIsLowerBound: false,
    });
    expect(allianceBreak).toMatchObject({
      allianceStreakSyncs: 2,
      allianceStreakIsLowerBound: false,
    });
  });

  it("uses canonical historical participation when a stale snapshot omits the player", async () => {
    const row = historical(552, 1, rockyRoad);
    const built = serviceFor({
      ...historicalFixture([row]),
      snapshots: [{ guildId, syncTime: time(1), clanTag: partyBlizzard, playerTag: otherPlayerTag }],
    });

    const evidence = await built.service.getRecentFwaEvidenceForPlayers(input());

    expect(evidence[playerTag][0].fwa).toEqual({
      status: "RESOLVED",
      clanTag: rockyRoad,
      clanTags: [rockyRoad],
      source: "FWA_WAR_PARTICIPATION",
    });
  });

  it("uses persisted active WarAttacks roster membership before war end", async () => {
    const candidate = activeCandidate(553, 2);
    const built = serviceFor({
      cycles: [{ guildId, syncNumber: 553, syncTime: time(2) }],
      warAttacks: [activeRoster(553, 2)],
    }, [candidate]);

    const [result] = await built.service.getMembershipStreaksForPlayers(input());

    expect(result).toMatchObject({
      latestFwaEvidenceStatus: "RESOLVED",
      latestFwaClanTag: rockyRoad,
      clanStreakSyncs: 1,
      allianceStreakSyncs: 1,
    });
    expect(built.activeReader.findPersistedActiveSyncNumber).toHaveBeenCalledWith({ guildId });
  });

  it("accepts an active roster row with a scheduled war end time", async () => {
    const candidate = activeCandidate(553, 2);
    const built = serviceFor({
      cycles: [{ guildId, syncNumber: 553, syncTime: time(2) }],
      warAttacks: [{ ...activeRoster(553, 2), warEndTime: time(3), warState: "preparation" }],
    }, [candidate]);

    const evidence = await built.service.getRecentFwaEvidenceForPlayers(input());

    expect(evidence[playerTag][0].fwa).toMatchObject({ status: "RESOLVED", clanTag: rockyRoad });
  });

  it("treats a target absent from an active canonical roster as unknown", async () => {
    const candidate = activeCandidate(553, 2);
    const built = serviceFor({
      cycles: [{ guildId, syncNumber: 553, syncTime: time(2) }],
      warAttacks: [activeRoster(553, 2, rockyRoad, otherPlayerTag)],
    }, [candidate]);

    const evidence = await built.service.getRecentFwaEvidenceForPlayers(input());

    expect(evidence[playerTag][0].fwa).toMatchObject({ status: "UNKNOWN", clanTag: null });
    expect(built.db.warAttacks.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.not.objectContaining({ playerTag: expect.anything() }),
    }));
  });

  it("proves active-roster absence only when persisted team-size coverage is complete", async () => {
    const candidate = activeCandidate(553, 2, rockyRoad, 200553, 1);
    const secondCandidate = activeCandidate(553, 2, partyBlizzard, 200554, 1);
    const built = serviceFor({
      cycles: [{ guildId, syncNumber: 553, syncTime: time(2) }],
      points: [
        { guildId, syncNum: 553, warId: String(candidate.warId), clanTag: rockyRoad, warStartTime: time(2), opponentTag: "#0PP2" },
        { guildId, syncNum: 553, warId: String(secondCandidate.warId), clanTag: partyBlizzard, warStartTime: time(2), opponentTag: "#0PP2" },
      ],
      warAttacks: [
        activeRoster(553, 2, rockyRoad, otherPlayerTag, candidate.warId),
        activeRoster(553, 2, partyBlizzard, otherPlayerTag, secondCandidate.warId),
      ],
    }, [candidate, secondCandidate]);

    const evidence = await built.service.getRecentFwaEvidenceForPlayers(input());

    expect(evidence[playerTag][0].fwa).toMatchObject({ status: "ABSENT", source: "ACTIVE_FWA_WAR_ROSTER" });
    expect(built.db.warLookup.findMany).not.toHaveBeenCalled();
  });

  it("keeps active absence unknown when an expected participating clan is unresolved", async () => {
    const candidate = activeCandidate(553, 2, rockyRoad, 200553, 1);
    const built = serviceFor({
      cycles: [{ guildId, syncNumber: 553, syncTime: time(2) }],
      points: [
        { guildId, syncNum: 553, warId: String(candidate.warId), clanTag: rockyRoad, warStartTime: time(2), opponentTag: "#0PP2" },
        { guildId, syncNum: 553, warId: "200554", clanTag: partyBlizzard, warStartTime: time(2), opponentTag: "#0PP2" },
      ],
      warAttacks: [activeRoster(553, 2, rockyRoad, otherPlayerTag, candidate.warId)],
    }, [candidate]);

    const evidence = await built.service.getRecentFwaEvidenceForPlayers(input());

    expect(evidence[playerTag][0].fwa.status).toBe("UNKNOWN");
    expect(built.db.warLookup.findMany).not.toHaveBeenCalled();
  });

  it("uses corroborated CurrentWar sync identity for omitted FWA rosters and active BL continuity", async () => {
    const priorFwa = historical(596, 2, rockyRoad, [playerTag]);
    const priorBl = historical(596, 2, otherAllianceClan, [otherPlayerTag], 1005961);
    const fwaClans = [rockyRoad, "#2Q2Q", "#2Q2R", "#2Q2Y", "#2Q2L", "#2Q2G", "#2Q2J"];
    const fwaWars = fwaClans.map((clanTag, index) => activeCurrentWar(597, 3, clanTag, "FWA", 200597 + index));
    const blWar = activeCurrentWar(597, 3, otherAllianceClan, "BL", 300597);
    const currentWars = [...fwaWars, blWar];
    const warAttacks = currentWars.flatMap((current, index) => activeRosterForCurrentWar(
      current,
      index === 0
        ? [playerTag, ...Array.from({ length: 49 }, (_, playerIndex) => generatedTag(1000 + playerIndex, "Q"))]
        : index === currentWars.length - 1
          ? [otherPlayerTag, ...Array.from({ length: 49 }, (_, playerIndex) => generatedTag(2000 + playerIndex, "L"))]
          : Array.from({ length: 50 }, (_, playerIndex) => generatedTag(3000 + index * 50 + playerIndex, "G")),
    ));
    const currentPoints = fwaWars.slice(0, 2).map((current) => ({
      guildId,
      syncNum: 597,
      warId: String(current.warId),
      clanTag: current.clanTag,
      warStartTime: current.startTime,
      opponentTag: current.opponentTag,
      isFwa: true,
    }));
    const sharedCandidates = fwaWars.slice(0, 2).map((current) => ({
      guildId,
      clanTag: current.clanTag.replace(/^#/, ""),
      warId: current.warId,
      startTime: current.startTime,
      opponentTag: current.opponentTag.replace(/^#/, ""),
      teamSize: current.teamSize,
      syncNumber: current.syncNumber,
      matchType: current.matchType,
      inferredMatchType: current.inferredMatchType,
    }));
    const built = serviceFor({
      cycles: [
        { guildId, syncNumber: 597, syncTime: time(3) },
        { guildId, syncNumber: 596, syncTime: time(2) },
      ],
      points: [priorFwa.point, priorBl.point, ...currentPoints],
      histories: [priorFwa.history, priorBl.history],
      participation: [...priorFwa.participation, ...priorBl.participation],
      currentWars,
      warAttacks,
    }, sharedCandidates);

    const [fwaResult] = await built.service.getMembershipStreaksForPlayers(input([playerTag]));
    expect(fwaResult).toMatchObject({
      latestFwaEvidenceStatus: "RESOLVED",
      latestPhysicalEvidenceStatus: "RESOLVED",
      clanStreakSyncs: 2,
      allianceStreakSyncs: 2,
    });

    const [blResult] = await built.service.getMembershipStreaksForPlayers(input([otherPlayerTag]));
    expect(blResult).toMatchObject({
      latestFwaEvidenceStatus: "ABSENT",
      latestPhysicalEvidenceStatus: "RESOLVED",
      latestPhysicalClanTag: otherAllianceClan,
      clanStreakSyncs: 1,
      allianceStreakSyncs: 1,
    });
  });

  it("replays the retained #597 seven-FWA/one-BL fixture across all 554 sampled players", async () => {
    const sampledPlayers = Array.from({ length: 554 }, (_, index) => generatedTag(index, "P"));
    const fwaClans = ["#2Q2Q", "#2Q2R", "#2Q2Y", "#2Q2L", "#2Q2G", "#2Q2J", "#2Q2U"];
    const fwaWars = fwaClans.map((clanTag, index) => activeCurrentWar(597, 3, clanTag, "FWA", 400597 + index));
    const blWar = activeCurrentWar(597, 3, otherAllianceClan, "BL", 500597);
    const currentWars = [...fwaWars, blWar];
    const fwaRosterTags = fwaWars.map((current, index) => [
      ...sampledPlayers.slice(index * 45, index * 45 + 45),
      ...Array.from({ length: 5 }, (_, playerIndex) => generatedTag(10000 + index * 20 + playerIndex, "L")),
    ]);
    const blRosterTags = [
      ...sampledPlayers.slice(315, 358),
      ...Array.from({ length: 7 }, (_, playerIndex) => generatedTag(12000 + playerIndex, "G")),
    ];
    const warAttacks = [
      ...fwaWars.flatMap((current, index) => activeRosterForCurrentWar(current, fwaRosterTags[index])),
      ...activeRosterForCurrentWar(blWar, blRosterTags),
    ];
    const currentPoints = fwaWars.slice(0, 2).map((current) => ({
      guildId,
      syncNum: 597,
      warId: String(current.warId),
      clanTag: current.clanTag,
      warStartTime: current.startTime,
      opponentTag: current.opponentTag,
      isFwa: true,
    }));
    const sharedCandidates = fwaWars.slice(0, 2).map((current) => ({
      guildId,
      clanTag: current.clanTag.replace(/^#/, ""),
      warId: current.warId,
      startTime: current.startTime,
      opponentTag: current.opponentTag.replace(/^#/, ""),
      teamSize: current.teamSize,
      syncNumber: current.syncNumber,
      matchType: current.matchType,
      inferredMatchType: current.inferredMatchType,
    }));
    const built = serviceFor({
      cycles: [
        { guildId, syncNumber: 597, syncTime: time(3) },
        { guildId, syncNumber: 596, syncTime: time(2) },
      ],
      points: currentPoints,
      currentWars,
      warAttacks,
    }, sharedCandidates);

    const batch = await built.service.getMembershipStreaksForPlayers(input(sampledPlayers));

    expect(batch).toHaveLength(554);
    expect(batch.filter((result) => result.latestFwaEvidenceStatus === "RESOLVED")).toHaveLength(315);
    expect(batch.filter((result) => result.latestPhysicalEvidenceStatus === "RESOLVED")).toHaveLength(358);
    expect(batch.filter((result) => result.clanStreakSyncs === 1 && result.allianceStreakSyncs === 1)).toHaveLength(315);
    expect(batch.filter((result) => result.clanStreakSyncs === 0 && result.allianceStreakSyncs === 0)).toHaveLength(239);
    for (const result of batch) {
      const index = sampledPlayers.indexOf(result.playerTag);
      const isFwaMember = index < 315;
      const isBlMember = index >= 315 && index < 358;
      expect(result.latestFwaEvidenceStatus).toBe(isFwaMember ? "RESOLVED" : "ABSENT");
      expect(result.latestPhysicalEvidenceStatus).toBe(isFwaMember || isBlMember ? "RESOLVED" : "ABSENT");
      expect(result.clanStreakSyncs).toBe(isFwaMember ? 1 : 0);
      expect(result.allianceStreakSyncs).toBe(isFwaMember ? 1 : 0);
    }
  });

  it("keeps CurrentWar-backed FWA absence unknown when any expected active roster is incomplete", async () => {
    const fwaClans = [rockyRoad, "#2Q2Q", "#2Q2R", "#2Q2Y", "#2Q2L", "#2Q2G", "#2Q2J"];
    const fwaWars = fwaClans.map((clanTag, index) => activeCurrentWar(597, 3, clanTag, "FWA", 600597 + index));
    const warAttacks = fwaWars.flatMap((current, index) => activeRosterForCurrentWar(
      current,
      Array.from({ length: index === fwaWars.length - 1 ? 49 : 50 }, (_, playerIndex) =>
        generatedTag(14000 + index * 50 + playerIndex, "L")),
    ));
    const sharedCandidates = fwaWars.slice(0, 2).map((current) => ({
      guildId,
      clanTag: current.clanTag.replace(/^#/, ""),
      warId: current.warId,
      startTime: current.startTime,
      opponentTag: current.opponentTag.replace(/^#/, ""),
      teamSize: current.teamSize,
      syncNumber: current.syncNumber,
      matchType: current.matchType,
      inferredMatchType: current.inferredMatchType,
    }));
    const built = serviceFor({
      cycles: [{ guildId, syncNumber: 597, syncTime: time(3) }],
      points: fwaWars.slice(0, 2).map((current) => ({
        guildId,
        syncNum: 597,
        warId: String(current.warId),
        clanTag: current.clanTag,
        warStartTime: current.startTime,
        opponentTag: current.opponentTag,
        isFwa: true,
      })),
      currentWars: fwaWars,
      warAttacks,
    }, sharedCandidates);

    const [result] = await built.service.getMembershipStreaksForPlayers(input([playerTag]));
    expect(result.latestFwaEvidenceStatus).toBe("UNKNOWN");
    expect(result.latestPhysicalEvidenceStatus).toBe("UNKNOWN");
    expect(result.clanStreakSyncs).toBe(0);
    expect(result.allianceStreakSyncs).toBe(0);
  });

  it("keeps active FWA absence pending when the CurrentWar read fails", async () => {
    const older = historical(596, 2, rockyRoad);
    const sharedCandidates = [
      activeCandidate(597, 3, rockyRoad, 700597, 50),
      activeCandidate(597, 3, partyBlizzard, 700598, 50),
    ];
    const warAttacks = sharedCandidates.flatMap((candidate, index) =>
      Array.from({ length: 50 }, (_, playerIndex) => activeRoster(
        597,
        3,
        candidate.clanTag,
        generatedTag(15000 + index * 50 + playerIndex, "L"),
        candidate.warId,
      )),
    );
    const built = serviceFor({
      cycles: [
        { guildId, syncNumber: 597, syncTime: time(3) },
        { guildId, syncNumber: 596, syncTime: time(2) },
      ],
      points: [older.point],
      histories: [older.history],
      participation: older.participation,
      warAttacks,
    }, sharedCandidates);
    built.db.currentWar.findMany.mockRejectedValue(new Error("read failed"));

    const [result] = await built.service.getMembershipStreaksForPlayers(input());

    expect(result).toMatchObject({
      latestFwaEvidenceStatus: "UNKNOWN",
      latestEvidencePending: true,
      latestPendingClanValueAvailable: true,
      latestPendingAllianceValueAvailable: true,
      clanStreakSyncs: 1,
      allianceStreakSyncs: 1,
    });

    const analytics = new HomeMembershipAnalyticsService(
      { getActiveHomeMembershipsForPlayers: vi.fn(async () => [{
        id: "home-1",
        guildId,
        playerTag,
        clanTag: rockyRoad,
        startedAtSyncTime: time(2),
        qualifiedAtSyncTime: time(2),
        endedAtSyncTime: null,
        establishmentSource: "AUTO_3_SYNC",
        endReason: null,
      }]) },
      built.service,
    );
    const [analyticsResult] = await analytics.getAnalyticsForPlayers(input());
    expect(analyticsResult).toMatchObject({
      clanStreakSyncs: 1,
      allianceStreakSyncs: 1,
      clanTenureSyncs: 1,
      clanTenureIsLowerBound: true,
    });
  });

  it("renders active FWA coverage unavailable when failed reads have no prior evidence", async () => {
    const sharedCandidates = [
      activeCandidate(597, 3, rockyRoad, 701597, 50),
      activeCandidate(597, 3, partyBlizzard, 701598, 50),
    ];
    const built = serviceFor({
      cycles: [{ guildId, syncNumber: 597, syncTime: time(3) }],
      warAttacks: sharedCandidates.flatMap((candidate, index) =>
        Array.from({ length: 50 }, (_, playerIndex) => activeRoster(
          597,
          3,
          candidate.clanTag,
          generatedTag(16000 + index * 50 + playerIndex, "L"),
          candidate.warId,
        )),
      ),
    }, sharedCandidates);
    built.db.currentWar.findMany.mockRejectedValue(new Error("read failed"));

    const [result] = await built.service.getMembershipStreaksForPlayers(input());

    expect(result).toMatchObject({
      latestFwaEvidenceStatus: "UNKNOWN",
      latestEvidencePending: true,
      latestPendingClanValueAvailable: false,
      latestPendingAllianceValueAvailable: false,
      clanStreakSyncs: 0,
      allianceStreakSyncs: 0,
    });

    const analytics = new HomeMembershipAnalyticsService(
      { getActiveHomeMembershipsForPlayers: vi.fn(async () => [{
        id: "home-1",
        guildId,
        playerTag,
        clanTag: rockyRoad,
        startedAtSyncTime: time(3),
        qualifiedAtSyncTime: time(3),
        endedAtSyncTime: null,
        establishmentSource: "AUTO_3_SYNC",
        endReason: null,
      }]) },
      built.service,
    );
    const [analyticsResult] = await analytics.getAnalyticsForPlayers(input());
    expect(analyticsResult).toMatchObject({
      clanStreakSyncs: null,
      allianceStreakSyncs: null,
    });
  });

  it("keeps unresolved active sync identities from authorizing FWA absence", async () => {
    const sharedCandidates = [
      activeCandidate(597, 3, rockyRoad, 702597, 50),
      activeCandidate(597, 3, partyBlizzard, 702598, 50),
    ];
    const unresolved = { ...activeCurrentWar(597, 3, "#2Q2Q", "FWA", 702599), syncNumber: null };
    const currentWars = [
      ...sharedCandidates.map((candidate) => activeCurrentWar(597, 3, `#${candidate.clanTag}`, "FWA", candidate.warId)),
      unresolved,
    ];
    const built = serviceFor({
      cycles: [{ guildId, syncNumber: 597, syncTime: time(3) }],
      currentWars,
      warAttacks: currentWars.flatMap((current, index) => activeRosterForCurrentWar(
        current,
        Array.from({ length: 50 }, (_, playerIndex) => generatedTag(17000 + index * 50 + playerIndex, "L")),
      )),
    }, sharedCandidates);

    const [result] = await built.service.getMembershipStreaksForPlayers(input());

    expect(result).toMatchObject({ latestFwaEvidenceStatus: "UNKNOWN", latestEvidencePending: true });
  });

  it("fails closed when shared and CurrentWar active sync identities conflict", async () => {
    const sharedCandidates = [activeCandidate(597, 3, rockyRoad, 703597, 50)];
    const currentWars = [
      activeCurrentWar(597, 3, rockyRoad, "FWA", 703597),
      activeCurrentWar(596, 3, partyBlizzard, "FWA", 703596),
    ];
    const built = serviceFor({
      cycles: [
        { guildId, syncNumber: 597, syncTime: time(3) },
        { guildId, syncNumber: 596, syncTime: time(2) },
      ],
      currentWars,
      warAttacks: currentWars.flatMap((current) => activeRosterForCurrentWar(
        current,
        Array.from({ length: 50 }, (_, playerIndex) => generatedTag(18000 + playerIndex, "L")),
      )),
    }, sharedCandidates);

    const [result] = await built.service.getMembershipStreaksForPlayers(input());

    expect(result).toMatchObject({ latestFwaEvidenceStatus: "UNKNOWN", latestEvidencePending: true });
  });

  it("requires complete exact active BL/MM identity before bridging valid FWA evidence", async () => {
    const runScenario = async (blWar: any, blRoster: any[]) => {
      const fwaWar = activeCurrentWar(597, 3, rockyRoad, "FWA", 704597);
      const sharedCandidate = {
        guildId,
        clanTag: rockyRoad.replace(/^#/, ""),
        warId: fwaWar.warId,
        startTime: fwaWar.startTime,
        opponentTag: fwaWar.opponentTag.replace(/^#/, ""),
        teamSize: fwaWar.teamSize,
        syncNumber: fwaWar.syncNumber,
        matchType: fwaWar.matchType,
        inferredMatchType: fwaWar.inferredMatchType,
      };
      const fwaRoster = activeRosterForCurrentWar(fwaWar, [
        playerTag,
        ...Array.from({ length: 49 }, (_, playerIndex) => generatedTag(19000 + playerIndex, "L")),
      ]);
      const built = serviceFor({
        cycles: [{ guildId, syncNumber: 597, syncTime: time(3) }],
        currentWars: [fwaWar, blWar],
        warAttacks: [...fwaRoster, ...blRoster],
      }, [sharedCandidate]);
      const [result] = await built.service.getMembershipStreaksForPlayers(input());
      return result;
    };

    const partialBl = activeCurrentWar(597, 3, otherAllianceClan, "BL", 704598, 50);
    const partialBlRoster = activeRosterForCurrentWar(partialBl, [
      playerTag,
      ...Array.from({ length: 48 }, (_, playerIndex) => generatedTag(20000 + playerIndex, "G")),
    ]);
    const unknownSizeBl = activeCurrentWar(597, 3, otherAllianceClan, "BL", 704599, null);
    const unknownSizeBlRoster = activeRosterForCurrentWar(unknownSizeBl, [
      playerTag,
      ...Array.from({ length: 49 }, (_, playerIndex) => generatedTag(21000 + playerIndex, "G")),
    ]);
    const mismatchedBl = activeCurrentWar(597, 3, otherAllianceClan, "BL", 704600, 50);
    const mismatchedRoster = activeRosterForCurrentWar(mismatchedBl, [
      playerTag,
      ...Array.from({ length: 49 }, (_, playerIndex) => generatedTag(22000 + playerIndex, "G")),
    ]).map((row, index) => index === 0 ? { ...row, opponentClanTag: "#2Q2Q" } : row);
    const missingIdentityBl = { ...activeCurrentWar(597, 3, otherAllianceClan, "BL", 704601, 50), warId: null };
    const missingIdentityRoster = activeRosterForCurrentWar(missingIdentityBl, [
      playerTag,
      ...Array.from({ length: 49 }, (_, playerIndex) => generatedTag(23000 + playerIndex, "G")),
    ]);

    for (const [blWar, blRoster] of [
      [partialBl, partialBlRoster],
      [unknownSizeBl, unknownSizeBlRoster],
      [mismatchedBl, mismatchedRoster],
      [missingIdentityBl, missingIdentityRoster],
    ] as const) {
      const result = await runScenario(blWar, blRoster);
      expect(result).toMatchObject({
        latestFwaEvidenceStatus: "RESOLVED",
        latestPhysicalEvidenceStatus: "RESOLVED",
        latestPhysicalClanTag: rockyRoad,
        clanStreakSyncs: 1,
        allianceStreakSyncs: 1,
      });
    }
  });

  it("keeps prior S/A pending when complete FWA absence meets incomplete active BL coverage", async () => {
    const older = historical(596, 2, rockyRoad);
    const fwaWar = activeCurrentWar(597, 3, rockyRoad, "FWA", 705597);
    const blWar = activeCurrentWar(597, 3, otherAllianceClan, "BL", 705598, 50);
    const sharedCandidate = {
      guildId,
      clanTag: rockyRoad.replace(/^#/, ""),
      warId: fwaWar.warId,
      startTime: fwaWar.startTime,
      opponentTag: fwaWar.opponentTag.replace(/^#/, ""),
      teamSize: fwaWar.teamSize,
      syncNumber: fwaWar.syncNumber,
      matchType: fwaWar.matchType,
      inferredMatchType: fwaWar.inferredMatchType,
    };
    const built = serviceFor({
      cycles: [
        { guildId, syncNumber: 597, syncTime: time(3) },
        { guildId, syncNumber: 596, syncTime: time(2) },
      ],
      points: [older.point],
      histories: [older.history],
      participation: older.participation,
      currentWars: [fwaWar, blWar],
      warAttacks: [
        ...activeRosterForCurrentWar(fwaWar, Array.from({ length: 50 }, (_, index) => generatedTag(24000 + index, "L"))),
        ...activeRosterForCurrentWar(blWar, [
          playerTag,
          ...Array.from({ length: 48 }, (_, index) => generatedTag(25000 + index, "G")),
        ]),
      ],
    }, [sharedCandidate]);

    const [result] = await built.service.getMembershipStreaksForPlayers(input());

    expect(result).toMatchObject({
      latestFwaEvidenceStatus: "ABSENT",
      latestPhysicalEvidenceStatus: "UNKNOWN",
      latestAllianceEvidenceStatus: "UNKNOWN",
      latestEvidencePending: true,
      latestPendingClanValueAvailable: true,
      latestPendingAllianceValueAvailable: true,
      clanStreakSyncs: 1,
      allianceStreakSyncs: 1,
    });
  });

  it("renders active BL uncertainty unavailable without prior verified streaks", async () => {
    const fwaWar = activeCurrentWar(597, 3, rockyRoad, "FWA", 706597);
    const blWar = activeCurrentWar(597, 3, otherAllianceClan, "BL", 706598, 50);
    const sharedCandidate = {
      guildId,
      clanTag: rockyRoad.replace(/^#/, ""),
      warId: fwaWar.warId,
      startTime: fwaWar.startTime,
      opponentTag: fwaWar.opponentTag.replace(/^#/, ""),
      teamSize: fwaWar.teamSize,
      syncNumber: fwaWar.syncNumber,
      matchType: fwaWar.matchType,
      inferredMatchType: fwaWar.inferredMatchType,
    };
    const built = serviceFor({
      cycles: [{ guildId, syncNumber: 597, syncTime: time(3) }],
      currentWars: [fwaWar, blWar],
      warAttacks: [
        ...activeRosterForCurrentWar(fwaWar, Array.from({ length: 50 }, (_, index) => generatedTag(26000 + index, "L"))),
        ...activeRosterForCurrentWar(blWar, [
          playerTag,
          ...Array.from({ length: 48 }, (_, index) => generatedTag(27000 + index, "G")),
        ]),
      ],
    }, [sharedCandidate]);

    const [result] = await built.service.getMembershipStreaksForPlayers(input());

    expect(result).toMatchObject({
      latestFwaEvidenceStatus: "ABSENT",
      latestPhysicalEvidenceStatus: "UNKNOWN",
      latestAllianceEvidenceStatus: "UNKNOWN",
      latestEvidencePending: true,
      latestPendingClanValueAvailable: false,
      latestPendingAllianceValueAvailable: false,
      clanStreakSyncs: 0,
      allianceStreakSyncs: 0,
    });
  });

  it("keeps complete FWA and BL/MM absence exact at the same boundary", async () => {
    const fwaWar = activeCurrentWar(597, 3, rockyRoad, "FWA", 707597);
    const blWar = activeCurrentWar(597, 3, otherAllianceClan, "BL", 707598, 50);
    const sharedCandidate = {
      guildId,
      clanTag: rockyRoad.replace(/^#/, ""),
      warId: fwaWar.warId,
      startTime: fwaWar.startTime,
      opponentTag: fwaWar.opponentTag.replace(/^#/, ""),
      teamSize: fwaWar.teamSize,
      syncNumber: fwaWar.syncNumber,
      matchType: fwaWar.matchType,
      inferredMatchType: fwaWar.inferredMatchType,
    };
    const built = serviceFor({
      cycles: [{ guildId, syncNumber: 597, syncTime: time(3) }],
      currentWars: [fwaWar, blWar],
      warAttacks: [
        ...activeRosterForCurrentWar(fwaWar, Array.from({ length: 50 }, (_, index) => generatedTag(28000 + index, "L"))),
        ...activeRosterForCurrentWar(blWar, Array.from({ length: 50 }, (_, index) => generatedTag(29000 + index, "G"))),
      ],
    }, [sharedCandidate]);

    const [result] = await built.service.getMembershipStreaksForPlayers(input());

    expect(result).toMatchObject({
      latestFwaEvidenceStatus: "ABSENT",
      latestPhysicalEvidenceStatus: "ABSENT",
      latestAllianceEvidenceStatus: "ABSENT",
      latestEvidencePending: false,
      clanStreakSyncs: 0,
      allianceStreakSyncs: 0,
    });
  });

  it("does not grant FWA evidence from a CurrentWar row without exact war identity", async () => {
    for (const currentWar of [
      { ...activeCurrentWar(597, 3, rockyRoad, "FWA", null), warId: null },
      { ...activeCurrentWar(597, 3, rockyRoad, "FWA", 708597), opponentTag: null },
    ]) {
      const built = serviceFor({
        cycles: [{ guildId, syncNumber: 597, syncTime: time(3) }],
        currentWars: [currentWar],
        warAttacks: activeRosterForCurrentWar(currentWar, [
          playerTag,
          ...Array.from({ length: 49 }, (_, index) => generatedTag(30000 + index, "L")),
        ]),
      });

      const [result] = await built.service.getMembershipStreaksForPlayers(input());
      expect(result).toMatchObject({
        latestFwaEvidenceStatus: "UNKNOWN",
        latestEvidencePending: true,
        clanStreakSyncs: 0,
        allianceStreakSyncs: 0,
      });
    }
  });

  it("fails closed as unknown when the active CurrentWar team size is null", async () => {
    const candidate = activeCandidate(553, 2, rockyRoad, 200553, null);
    const built = serviceFor({
      cycles: [{ guildId, syncNumber: 553, syncTime: time(2) }],
      points: [{ guildId, syncNum: 553, warId: String(candidate.warId), clanTag: rockyRoad, warStartTime: time(2), opponentTag: "#0PP2" }],
      warAttacks: [activeRoster(553, 2, rockyRoad, otherPlayerTag, candidate.warId)],
    }, [candidate]);

    const evidence = await built.service.getRecentFwaEvidenceForPlayers(input());

    expect(evidence[playerTag][0].fwa.status).toBe("UNKNOWN");
    expect(built.db.warLookup.findMany).not.toHaveBeenCalled();
  });

  it("allows active positive membership before the full participating clan cohort resolves", async () => {
    const candidate = activeCandidate(553, 2, rockyRoad, 200553, 1);
    const built = serviceFor({
      cycles: [{ guildId, syncNumber: 553, syncTime: time(2) }],
      points: [
        { guildId, syncNum: 553, warId: String(candidate.warId), clanTag: rockyRoad, warStartTime: time(2), opponentTag: "#0PP2" },
        { guildId, syncNum: 553, warId: "200554", clanTag: partyBlizzard, warStartTime: time(2), opponentTag: "#0PP2" },
      ],
      warAttacks: [activeRoster(553, 2, rockyRoad, playerTag, candidate.warId)],
    }, [candidate]);

    const evidence = await built.service.getRecentFwaEvidenceForPlayers(input());

    expect(evidence[playerTag][0].fwa).toMatchObject({ status: "RESOLVED", clanTag: rockyRoad });
  });

  it("combines historical positive membership with an incomplete active cohort", async () => {
    const archived = historical(553, 2, rockyRoad, [playerTag], 200553);
    const active = activeCandidate(553, 2, partyBlizzard, 200554, 2);
    const built = serviceFor({
      cycles: [{ guildId, syncNumber: 553, syncTime: time(2) }],
      points: [
        archived.point,
        { guildId, syncNum: 553, warId: String(active.warId), clanTag: partyBlizzard, warStartTime: time(2), opponentTag: "#0PP2" },
      ],
      histories: [archived.history],
      participation: archived.participation,
      lookups: [lookup(archived.history.warId, rockyRoad)],
      warAttacks: [activeRoster(553, 2, partyBlizzard, otherPlayerTag, active.warId)],
    }, [active]);

    const evidence = await built.service.getRecentFwaEvidenceForPlayers(input());

    expect(evidence[playerTag][0].fwa).toMatchObject({ status: "RESOLVED", clanTag: rockyRoad });
  });

  it("proves mixed-lifecycle absence from complete historical and active rosters", async () => {
    const archived = historical(553, 2, rockyRoad, [otherPlayerTag], 200553);
    const active = activeCandidate(553, 2, partyBlizzard, 200554, 1);
    const built = serviceFor({
      cycles: [{ guildId, syncNumber: 553, syncTime: time(2) }],
      points: [
        archived.point,
        { guildId, syncNum: 553, warId: String(active.warId), clanTag: partyBlizzard, warStartTime: time(2), opponentTag: "#0PP2" },
      ],
      histories: [archived.history],
      participation: archived.participation,
      lookups: [lookup(archived.history.warId, rockyRoad)],
      warAttacks: [activeRoster(553, 2, partyBlizzard, otherPlayerTag, active.warId)],
    }, [active]);

    const evidence = await built.service.getRecentFwaEvidenceForPlayers(input());

    expect(evidence[playerTag][0].fwa).toMatchObject({ status: "ABSENT" });
  });

  it("marks cross-source positive membership ambiguous", async () => {
    const archived = historical(553, 2, rockyRoad, [playerTag], 200553);
    const active = activeCandidate(553, 2, partyBlizzard, 200554, 1);
    const built = serviceFor({
      cycles: [{ guildId, syncNumber: 553, syncTime: time(2) }],
      points: [
        archived.point,
        { guildId, syncNum: 553, warId: String(active.warId), clanTag: partyBlizzard, warStartTime: time(2), opponentTag: "#0PP2" },
      ],
      histories: [archived.history],
      participation: archived.participation,
      lookups: [lookup(archived.history.warId, rockyRoad)],
      warAttacks: [activeRoster(553, 2, partyBlizzard, playerTag, active.warId)],
    }, [active]);

    const evidence = await built.service.getRecentFwaEvidenceForPlayers(input());

    expect(evidence[playerTag][0].fwa).toMatchObject({
      status: "AMBIGUOUS",
      clanTags: [partyBlizzard, rockyRoad],
    });
  });

  it("keeps mixed-lifecycle absence unknown when active team size is unavailable", async () => {
    const archived = historical(553, 2, rockyRoad, [otherPlayerTag], 200553);
    const active = activeCandidate(553, 2, partyBlizzard, 200554, null);
    const built = serviceFor({
      cycles: [{ guildId, syncNumber: 553, syncTime: time(2) }],
      points: [
        archived.point,
        { guildId, syncNum: 553, warId: String(active.warId), clanTag: partyBlizzard, warStartTime: time(2), opponentTag: "#0PP2" },
      ],
      histories: [archived.history],
      participation: archived.participation,
      lookups: [lookup(archived.history.warId, rockyRoad)],
      warAttacks: [activeRoster(553, 2, partyBlizzard, otherPlayerTag, active.warId)],
    }, [active]);

    const evidence = await built.service.getRecentFwaEvidenceForPlayers(input());

    expect(evidence[playerTag][0].fwa.status).toBe("UNKNOWN");
  });

  it("allows compatible same-clan active and archived coverage once", async () => {
    const archived = historical(553, 2, rockyRoad, [playerTag], 200553);
    const active = activeCandidate(553, 2, rockyRoad, 200553, 1);
    const built = serviceFor({
      cycles: [{ guildId, syncNumber: 553, syncTime: time(2) }],
      points: [archived.point],
      histories: [archived.history],
      participation: archived.participation,
      lookups: [lookup(archived.history.warId, rockyRoad)],
      warAttacks: [activeRoster(553, 2, rockyRoad, playerTag, active.warId)],
    }, [active]);

    const evidence = await built.service.getRecentFwaEvidenceForPlayers(input());

    expect(evidence[playerTag][0].fwa).toMatchObject({ status: "RESOLVED", clanTag: rockyRoad });
  });

  it("fails closed for incompatible same-clan active and archived identities", async () => {
    const archived = historical(553, 2, rockyRoad, [otherPlayerTag], 200553);
    const active = activeCandidate(553, 2, rockyRoad, 200554, 1);
    const built = serviceFor({
      cycles: [{ guildId, syncNumber: 553, syncTime: time(2) }],
      points: [archived.point],
      histories: [archived.history],
      participation: archived.participation,
      lookups: [lookup(archived.history.warId, rockyRoad)],
      warAttacks: [activeRoster(553, 2, rockyRoad, otherPlayerTag, active.warId)],
    }, [active]);

    const evidence = await built.service.getRecentFwaEvidenceForPlayers(input());

    expect(evidence[playerTag][0].fwa.status).toBe("UNKNOWN");
  });

  it("fails closed when active canonical sync identity is ambiguous", async () => {
    const built = serviceFor({
      cycles: [{ guildId, syncNumber: 553, syncTime: time(2) }],
      warAttacks: [activeRoster(553, 2)],
    }, [activeCandidate(553, 2)], true);

    const evidence = await built.service.getRecentFwaEvidenceForPlayers(input());

    expect(evidence[playerTag][0].fwa.status).toBe("UNKNOWN");
    expect(built.db.warAttacks.findMany).not.toHaveBeenCalled();
  });

  it("does not let snapshot evidence skip a missing canonical Home boundary", async () => {
    const built = serviceFor({
      cycles: [
        { guildId, syncNumber: 554, syncTime: time(4) },
        { guildId, syncNumber: 552, syncTime: time(2) },
        { guildId, syncNumber: 551, syncTime: time(1) },
      ],
      snapshots: [4, 2, 1].map((day) => ({ guildId, syncTime: time(day), clanTag: rockyRoad, playerTag })),
    });

    const evidence = await built.service.getMembershipBoundaryEvidenceForPlayers(input());

    expect(evidence[playerTag]).toHaveLength(1);
    expect(evidence[playerTag][0].boundaryTime).toEqual(time(4));
  });

  it("keeps prior C/S/A values pending until the newest roster is observed", async () => {
    const older = historical(552, 1, rockyRoad);
    const built = serviceFor({
      cycles: [
        { guildId, syncNumber: 553, syncTime: time(2) },
        { guildId, syncNumber: 552, syncTime: time(1) },
      ],
      points: [older.point],
      histories: [older.history],
      participation: older.participation,
    });

    const [result] = await built.service.getMembershipStreaksForPlayers(input());

    expect(result).toMatchObject({
      latestFwaEvidenceStatus: "UNKNOWN",
      latestEvidencePending: true,
      clanStreakSyncs: 1,
      allianceStreakSyncs: 1,
    });
  });

  it("incorporates the newest active roster as soon as it is persisted", async () => {
    const older = historical(552, 1, rockyRoad);
    const candidate = activeCandidate(553, 2);
    const built = serviceFor({
      cycles: [
        { guildId, syncNumber: 553, syncTime: time(2) },
        { guildId, syncNumber: 552, syncTime: time(1) },
      ],
      points: [older.point],
      histories: [older.history],
      participation: older.participation,
      warAttacks: [activeRoster(553, 2), activeRoster(552, 1)],
    }, [candidate]);

    const [result] = await built.service.getMembershipStreaksForPlayers(input());

    expect(result).toMatchObject({ latestFwaClanTag: rockyRoad, clanStreakSyncs: 2, allianceStreakSyncs: 2 });
  });

  it("resets S on a tracked-clan move while preserving A", async () => {
    const rows = [historical(551, 1, rockyRoad), historical(552, 2, otherAllianceClan)];
    const built = serviceFor(historicalFixture(rows));

    const [result] = await built.service.getMembershipStreaksForPlayers(input());

    expect(result).toMatchObject({ latestFwaClanTag: otherAllianceClan, clanStreakSyncs: 1, allianceStreakSyncs: 2 });
  });

  it("does not bridge a missing canonical sync number", async () => {
    const built = serviceFor(historicalFixture([
      historical(545, 2, rockyRoad),
      historical(543, 1, rockyRoad),
    ]));

    const [result] = await built.service.getMembershipStreaksForPlayers(input());

    expect(result).toMatchObject({ clanStreakSyncs: 1, clanStreakIsLowerBound: true, allianceStreakSyncs: 1, allianceStreakIsLowerBound: true });
  });

  it("resolves stale raw ClanPointsSync war IDs through canonical history", async () => {
    const built = serviceFor({
      cycles: [
        { guildId, syncNumber: 552, syncTime: time(2) },
        { guildId, syncNumber: 551, syncTime: time(1) },
      ],
      points: [{ guildId, syncNum: 551, warId: 900001, clanTag: rockyRoad, warStartTime: time(1), opponentTag: "#0PP2" }],
      histories: [{ warId: 100123, syncNumber: 551, matchType: "FWA", clanTag: rockyRoad, warStartTime: time(1), opponentTag: "#0PP2" }],
      participation: [{ guildId, warId: "100123", clanTag: rockyRoad, playerTag }],
      lookups: [lookup(100123, rockyRoad)],
    });

    const evidence = await built.service.getRecentFwaEvidenceForPlayers(input());

    expect(evidence[playerTag][1].fwa).toMatchObject({ status: "RESOLVED", clanTag: rockyRoad });
  });

  it("does not let a stale extra point veto the current canonical tuple", async () => {
    const current = historical(551, 1, rockyRoad, [playerTag], 100123);
    const built = serviceFor({
      cycles: [{ guildId, syncNumber: 551, syncTime: time(1) }],
      points: [
        { ...current.point, warId: "900001", warStartTime: time(2), opponentTag: "#OLD1" },
        { ...current.point, warId: "900002" },
      ],
      histories: [current.history],
      participation: current.participation,
      lookups: [lookup(current.history.warId, rockyRoad)],
    });

    const evidence = await built.service.getRecentFwaEvidenceForPlayers(input());

    expect(evidence[playerTag][0].fwa).toMatchObject({ status: "RESOLVED", clanTag: rockyRoad });
  });

  it("canonicalizes an exact tuple even when the raw point says non-FWA", async () => {
    const row = historical(551, 1, rockyRoad, [playerTag], 100123);
    const built = serviceFor({
      ...historicalFixture([row]),
      points: [{ ...row.point, isFwa: false }],
    });

    const evidence = await built.service.getRecentFwaEvidenceForPlayers(input());

    expect(evidence[playerTag][0].fwa).toMatchObject({ status: "RESOLVED", clanTag: rockyRoad });
  });

  it("ignores unmatched non-FWA operational evidence beside valid FWA evidence", async () => {
    const row = historical(551, 1, rockyRoad, [playerTag], 100123);
    const built = serviceFor({
      ...historicalFixture([row]),
      points: [
        row.point,
        { ...row.point, warId: "900001", warStartTime: time(2), opponentTag: "#OLD1", isFwa: false },
      ],
    });

    const evidence = await built.service.getRecentFwaEvidenceForPlayers(input());

    expect(evidence[playerTag][0].fwa).toMatchObject({ status: "RESOLVED", clanTag: rockyRoad });
  });

  it("ignores dirty points while preserving safe canonical evidence", async () => {
    const row = historical(551, 1, rockyRoad, [playerTag], 100123);
    const built = serviceFor({
      ...historicalFixture([row]),
      points: [row.point, { ...row.point, warId: "900001", needsValidation: true }],
    });

    const evidence = await built.service.getRecentFwaEvidenceForPlayers(input());

    expect(evidence[playerTag][0].fwa).toMatchObject({ status: "RESOLVED", clanTag: rockyRoad });
  });

  it("does not establish historical ownership from dirty points alone", async () => {
    const row = historical(551, 1, rockyRoad, [playerTag], 100123);
    const built = serviceFor({
      ...historicalFixture([row]),
      points: [{ ...row.point, needsValidation: true }],
    });

    const evidence = await built.service.getRecentFwaEvidenceForPlayers(input());

    expect(evidence[playerTag][0].fwa.status).toBe("UNKNOWN");
    expect(built.db.clanWarHistory.findMany).toHaveBeenCalledTimes(1);
  });

  it("uses canonical compliance evidence when a raw point is unmatched", async () => {
    const row = historical(551, 1, rockyRoad, [playerTag], 100123);
    const built = serviceFor({
      cycles: [{ guildId, syncNumber: 551, syncTime: time(1) }],
      points: [{ ...row.point, warId: "900001", warStartTime: time(2), opponentTag: "#OLD1" }],
      histories: [row.history],
      evaluations: [complianceEvaluation(row.history)],
      participation: row.participation,
      lookups: [lookup(row.history.warId, rockyRoad)],
    });

    const evidence = await built.service.getRecentFwaEvidenceForPlayers(input());

    expect(evidence[playerTag][0].fwa).toMatchObject({ status: "RESOLVED", clanTag: rockyRoad });
  });

  it("fails closed when one exact tuple matches multiple canonical histories", async () => {
    const row = historical(551, 1, rockyRoad, [playerTag], 100123);
    const built = serviceFor({
      cycles: [{ guildId, syncNumber: 551, syncTime: time(1) }],
      points: [row.point],
      histories: [row.history, { ...row.history, warId: 100124 }],
      participation: row.participation,
      lookups: [lookup(row.history.warId, rockyRoad)],
    });

    const evidence = await built.service.getRecentFwaEvidenceForPlayers(input());

    expect(evidence[playerTag][0].fwa.status).toBe("UNKNOWN");
    expect(built.db.clanWarParticipation.findMany).not.toHaveBeenCalled();
  });

  it("resolves positive participation without trusted team-size coverage", async () => {
    const row = historical(551, 1, rockyRoad, [playerTag], 100123);
    const built = serviceFor({
      ...historicalFixture([row]),
      lookups: [{ warId: "100123", clanTag: rockyRoad, payload: { warMeta: { teamSize: 50 } } }],
    });

    const evidence = await built.service.getRecentFwaEvidenceForPlayers(input());

    expect(evidence[playerTag][0].fwa).toMatchObject({ status: "RESOLVED", source: "FWA_WAR_PARTICIPATION" });
  });

  it("proves historical negative membership from a nonempty canonical roster without WarLookup", async () => {
    const row = historical(551, 1, rockyRoad, [otherPlayerTag], 100123);
    const built = serviceFor({
      ...historicalFixture([row]),
      lookups: [{ warId: "100123", clanTag: rockyRoad, payload: { warMeta: { teamSize: 50 } } }],
    });

    const evidence = await built.service.getRecentFwaEvidenceForPlayers(input());

    expect(evidence[playerTag][0].fwa.status).toBe("ABSENT");
    expect(built.db.warLookup.findMany).not.toHaveBeenCalled();
  });

  it("treats a 45-player canonical historical participation roster as complete without WarLookup", async () => {
    const participants = Array.from({ length: 45 }, (_, index) => `#P${String(index).padStart(4, "0")}`);
    const row = historical(551, 1, rockyRoad, participants, 100123);
    const built = serviceFor(historicalFixture([row]), [], false);

    const evidence = await built.service.getRecentFwaEvidenceForPlayers(input([participants[0]]));

    expect(evidence[participants[0]][0].fwa).toMatchObject({ status: "RESOLVED", clanTag: rockyRoad });
    expect(built.db.warLookup.findMany).not.toHaveBeenCalled();
    expect(built.db.clanWarParticipation.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ playerTag: { in: [participants[0]] } }),
      select: { warId: true, clanTag: true, playerTag: true },
    }));
    expect(built.db.clanWarParticipation.groupBy).toHaveBeenCalledTimes(1);
    expect(built.db.clanWarParticipation.groupBy).toHaveBeenCalledWith(expect.objectContaining({
      by: ["warId", "clanTag"],
      where: { guildId, warId: { in: ["100123"] } },
      _count: { playerTag: true },
    }));
  });

  it("treats a 50-player canonical historical participation roster as complete without WarLookup", async () => {
    const participants = Array.from({ length: 50 }, (_, index) => `#P${String(index).padStart(4, "0")}`);
    const row = historical(551, 1, rockyRoad, participants, 100123);
    const built = serviceFor(historicalFixture([row]), [], false);

    const evidence = await built.service.getRecentFwaEvidenceForPlayers(input([participants[0]]));

    expect(evidence[participants[0]][0].fwa).toMatchObject({ status: "RESOLVED", clanTag: rockyRoad });
    expect(built.db.warLookup.findMany).not.toHaveBeenCalled();
  });

  it("ignores an unrelated raw-ID collision when tuple recovery is available", async () => {
    const built = serviceFor({
      cycles: [{ guildId, syncNumber: 551, syncTime: time(1) }],
      points: [{ guildId, syncNum: 551, warId: 900001, clanTag: rockyRoad, warStartTime: time(1), opponentTag: "#0PP2" }],
      histories: [
        { warId: 900001, syncNumber: 551, matchType: "FWA", clanTag: "#OTHER", warStartTime: time(1), opponentTag: "#0PP2" },
        { warId: 100123, syncNumber: 551, matchType: "FWA", clanTag: rockyRoad, warStartTime: time(1), opponentTag: "#0PP2" },
      ],
      participation: [{ guildId, warId: "100123", clanTag: rockyRoad, playerTag }],
      lookups: [lookup(100123, rockyRoad)],
    });

    const evidence = await built.service.getRecentFwaEvidenceForPlayers(input());

    expect(evidence[playerTag][0].fwa).toMatchObject({ status: "RESOLVED", clanTag: rockyRoad });
  });

  it("ignores persisted raw-ID disagreement when the canonical tuple resolves", async () => {
    const built = serviceFor({
      cycles: [
        { guildId, syncNumber: 552, syncTime: time(2) },
        { guildId, syncNumber: 551, syncTime: time(1) },
      ],
      points: [{ guildId, syncNum: 551, warId: 900001, clanTag: rockyRoad, warStartTime: time(1), opponentTag: "#0PP2" }],
      histories: [
        { warId: 900001, syncNumber: 552, matchType: "FWA", clanTag: rockyRoad, warStartTime: time(2), opponentTag: "#0PP2" },
        { warId: 100123, syncNumber: 551, matchType: "FWA", clanTag: rockyRoad, warStartTime: time(1), opponentTag: "#0PP2" },
      ],
      participation: [{ guildId, warId: "100123", clanTag: rockyRoad, playerTag }],
      lookups: [lookup(100123, rockyRoad)],
    });

    const evidence = await built.service.getRecentFwaEvidenceForPlayers(input());

    expect(evidence[playerTag][1].fwa).toMatchObject({ status: "RESOLVED", clanTag: rockyRoad });
  });

  it("fails closed when no guild-scoped canonical ownership can be established", async () => {
    const built = serviceFor({
      cycles: [{ guildId, syncNumber: 551, syncTime: time(1) }],
      histories: [{ warId: 100123, syncNumber: 551, matchType: "FWA", clanTag: rockyRoad, warStartTime: time(1), opponentTag: "#0PP2" }],
      participation: [{ guildId, warId: "100123", clanTag: rockyRoad, playerTag }],
    });

    const evidence = await built.service.getRecentFwaEvidenceForPlayers(input());

    expect(evidence[playerTag][0].fwa.status).toBe("UNKNOWN");
    expect(built.db.clanWarHistory.findMany).toHaveBeenCalledTimes(1);
  });

  it("preserves duplicate canonical boundary identity as unresolved", async () => {
    const built = serviceFor({
      cycles: [
        { guildId, syncNumber: 552, syncTime: time(1) },
        { guildId, syncNumber: 551, syncTime: time(1) },
      ],
    });

    const batch = await built.service.getMembershipStreakBatchForPlayers(input());

    expect(batch.boundaryIdentities[0].syncNumber).toBeNull();
    expect(batch.streaks[0]).toMatchObject({ latestFwaEvidenceStatus: "UNKNOWN", clanStreakSyncs: 0, allianceStreakSyncs: 0 });
  });

  it("normalizes, deduplicates, and orders requested player tags deterministically", async () => {
    const built = serviceFor({});

    const results = await built.service.getMembershipStreaksForPlayers(input(["p8888", "#P2222", "P8888", " #P2222"]));

    expect(results.map((row) => row.playerTag)).toEqual(["#P2222", "#P8888"]);
  });

  it("marks a bounded canonical history window as a lower bound", async () => {
    const rows = [historical(551, 1, rockyRoad), historical(552, 2, rockyRoad), historical(553, 3, rockyRoad)];
    const built = serviceFor(historicalFixture(rows));

    const [result] = await built.service.getMembershipStreaksForPlayers(input([playerTag], 2));

    expect(result).toMatchObject({ clanStreakSyncs: 2, clanStreakIsLowerBound: true, allianceStreakSyncs: 2, allianceStreakIsLowerBound: true });
  });

  it("does not skip an unknown historical middle boundary", async () => {
    const newest = historical(545, 3, rockyRoad);
    const oldest = historical(543, 1, rockyRoad);
    const built = serviceFor({
      cycles: [
        { guildId, syncNumber: 545, syncTime: time(3) },
        { guildId, syncNumber: 544, syncTime: time(2) },
        { guildId, syncNumber: 543, syncTime: time(1) },
      ],
      points: [newest.point, oldest.point],
      histories: [newest.history, oldest.history],
      participation: [...newest.participation, ...oldest.participation],
    });

    const [result] = await built.service.getMembershipStreaksForPlayers(input());

    expect(result).toMatchObject({ clanStreakSyncs: 1, clanStreakIsLowerBound: true, allianceStreakSyncs: 1, allianceStreakIsLowerBound: true });
  });

  it("keeps contradictory same-sync multi-clan roster evidence ambiguous", async () => {
    const first = historical(552, 1, rockyRoad);
    const second = historical(552, 1, partyBlizzard);
    const built = serviceFor(historicalFixture([first, second]));

    const evidence = await built.service.getRecentFwaEvidenceForPlayers(input());
    const [result] = await built.service.getMembershipStreaksForPlayers(input());

    expect(evidence[playerTag][0].fwa).toMatchObject({ status: "AMBIGUOUS", clanTag: null, clanTags: [partyBlizzard, rockyRoad] });
    expect(result).toMatchObject({ clanStreakSyncs: 0, allianceStreakSyncs: 0, allianceStreakIsLowerBound: true });
  });

  it("proves historical absence only when canonical participation coverage exists", async () => {
    const row = historical(552, 1, rockyRoad, [otherPlayerTag]);
    const built = serviceFor(historicalFixture([row]));

    const evidence = await built.service.getRecentFwaEvidenceForPlayers(input());

    expect(evidence[playerTag][0].fwa).toMatchObject({ status: "ABSENT", source: "FWA_WAR_PARTICIPATION" });
  });

  it("keeps historical absence unknown when canonical history has no participation roster", async () => {
    const row = historical(552, 1, rockyRoad, [otherPlayerTag]);
    const built = serviceFor({
      ...historicalFixture([row]),
      participation: [],
    });

    const evidence = await built.service.getRecentFwaEvidenceForPlayers(input());

    expect(evidence[playerTag][0].fwa.status).toBe("UNKNOWN");
    expect(built.db.clanWarParticipation.groupBy).toHaveBeenCalledTimes(1);
  });

  it("keeps historical absence unknown when a second canonical clan has no participation roster", async () => {
    const resolved = historical(552, 1, rockyRoad, [otherPlayerTag], 1005520);
    const missing = historical(552, 1, partyBlizzard, [otherPlayerTag], 1005521);
    const built = serviceFor({
      cycles: [{ guildId, syncNumber: 552, syncTime: time(1) }],
      points: [resolved.point, missing.point],
      histories: [resolved.history, missing.history],
      participation: resolved.participation,
    });

    const evidence = await built.service.getRecentFwaEvidenceForPlayers(input());

    expect(evidence[playerTag][0].fwa.status).toBe("UNKNOWN");
  });

  it("keeps historical absence unknown when an expected participating clan is unresolved", async () => {
    const resolved = historical(552, 1, rockyRoad, [otherPlayerTag]);
    const missing = historical(552, 1, partyBlizzard, [otherPlayerTag], 1005521);
    const built = serviceFor({
      ...historicalFixture([resolved]),
      points: [resolved.point, missing.point],
      histories: [resolved.history],
      participation: resolved.participation,
    });

    const evidence = await built.service.getRecentFwaEvidenceForPlayers(input());

    expect(evidence[playerTag][0].fwa.status).toBe("UNKNOWN");
  });

  it("resolves canonical positive participation despite unmatched extra FWA evidence", async () => {
    const row = historical(552, 1, rockyRoad, [playerTag]);
    const built = serviceFor({
      ...historicalFixture([row]),
      points: [
        row.point,
        { ...row.point, clanTag: partyBlizzard, warId: "900001", warStartTime: time(2), opponentTag: "#OLD1" },
      ],
    });

    const evidence = await built.service.getRecentFwaEvidenceForPlayers(input());

    expect(evidence[playerTag][0].fwa).toMatchObject({ status: "RESOLVED", clanTag: rockyRoad });
  });

  it("keeps absence unknown when an ambiguous owner accompanies complete coverage", async () => {
    const complete = historical(552, 1, rockyRoad, [otherPlayerTag], 1005520);
    const ambiguous = historical(552, 1, partyBlizzard, [otherPlayerTag], 1005521);
    const built = serviceFor({
      cycles: [{ guildId, syncNumber: 552, syncTime: time(1) }],
      points: [complete.point, ambiguous.point],
      histories: [complete.history, ambiguous.history, { ...ambiguous.history, warId: 1005522 }],
      participation: complete.participation,
      lookups: [lookup(complete.history.warId, rockyRoad)],
    });

    const evidence = await built.service.getRecentFwaEvidenceForPlayers(input());

    expect(evidence[playerTag][0].fwa.status).toBe("UNKNOWN");
  });

  it("allows negative proof with unmatched non-FWA operational evidence", async () => {
    const row = historical(552, 1, rockyRoad, [otherPlayerTag]);
    const built = serviceFor({
      ...historicalFixture([row]),
      points: [
        row.point,
        { ...row.point, isFwa: false, warId: "900001", warStartTime: time(2), opponentTag: "#OLD1" },
      ],
    });

    const evidence = await built.service.getRecentFwaEvidenceForPlayers(input());

    expect(evidence[playerTag][0].fwa).toMatchObject({ status: "ABSENT", source: "FWA_WAR_PARTICIPATION" });
  });

  it("allows negative proof when dirty FWA-looking evidence is present", async () => {
    const row = historical(552, 1, rockyRoad, [otherPlayerTag]);
    const built = serviceFor({
      ...historicalFixture([row]),
      points: [
        row.point,
        { ...row.point, needsValidation: true, warId: "900001", warStartTime: time(2), opponentTag: "#OLD1" },
      ],
    });

    const evidence = await built.service.getRecentFwaEvidenceForPlayers(input());

    expect(evidence[playerTag][0].fwa).toMatchObject({ status: "ABSENT", source: "FWA_WAR_PARTICIPATION" });
  });

  it("requires complete canonical coverage of every expected historical participating clan", async () => {
    const first = historical(552, 1, rockyRoad, [otherPlayerTag]);
    const second = historical(552, 1, partyBlizzard, [otherPlayerTag], 1005521);
    const built = serviceFor(historicalFixture([first, second]));

    const evidence = await built.service.getRecentFwaEvidenceForPlayers(input());

    expect(evidence[playerTag][0].fwa).toMatchObject({ status: "ABSENT", source: "FWA_WAR_PARTICIPATION" });
  });

  it("returns exact zero streaks for an authoritative latest absence", async () => {
    const row = historical(552, 1, rockyRoad, [otherPlayerTag]);
    const built = serviceFor(historicalFixture([row]));

    const [result] = await built.service.getMembershipStreaksForPlayers(input());

    expect(result).toMatchObject({
      latestFwaEvidenceStatus: "ABSENT",
      clanStreakSyncs: 0,
      clanStreakIsLowerBound: false,
      allianceStreakSyncs: 0,
      allianceStreakIsLowerBound: false,
    });
  });

  it("terminates S/A exactly at an authoritative absent middle boundary", async () => {
    const rows = [
      historical(553, 3, rockyRoad),
      historical(552, 2, rockyRoad, [otherPlayerTag]),
      historical(551, 1, rockyRoad),
    ];
    const built = serviceFor(historicalFixture(rows));

    const [result] = await built.service.getMembershipStreaksForPlayers(input());

    expect(result).toMatchObject({
      clanStreakSyncs: 1,
      clanStreakIsLowerBound: false,
      allianceStreakSyncs: 1,
      allianceStreakIsLowerBound: false,
    });
  });

  it("reproduces FWA absence plus BL Home roster as C2/S2/A2", async () => {
    const older = historical(586, 1, rockyRoad);
    const middleFwaElsewhere = historical(587, 2, partyBlizzard, [otherPlayerTag], 100587);
    const middleBlHome = nonFwaHistorical(587, 2, rockyRoad, "BL", [playerTag], 300587);
    const latest = historical(588, 3, rockyRoad);
    const dbFixture = {
      cycles: [older, middleFwaElsewhere, latest].map((row) => ({ guildId, syncNumber: row.history.syncNumber, syncTime: row.history.warStartTime })),
      points: [older.point, middleFwaElsewhere.point, latest.point],
      histories: [older.history, middleFwaElsewhere.history, middleBlHome.history, latest.history],
      participation: [...older.participation, ...middleFwaElsewhere.participation, ...middleBlHome.participation, ...latest.participation],
    };
    const built = serviceFor(dbFixture);

    const [result] = await built.service.getMembershipStreaksForPlayers(input());

    expect(result).toMatchObject({
      latestFwaEvidenceStatus: "RESOLVED",
      latestPhysicalEvidenceStatus: "RESOLVED",
      clanStreakSyncs: 2,
      allianceStreakSyncs: 2,
    });
    const evidence = await built.service.getRecentFwaEvidenceForPlayers(input());
    expect(evidence[playerTag][1].fwa.status).toBe("ABSENT");

    const analytics = new HomeMembershipAnalyticsService(
      { getActiveHomeMembershipsForPlayers: vi.fn(async () => [{
        id: "home-1",
        guildId,
        playerTag,
        clanTag: rockyRoad,
        startedAtSyncTime: time(1),
        qualifiedAtSyncTime: time(1),
        endedAtSyncTime: null,
        establishmentSource: "AUTO_3_SYNC",
        endReason: null,
      }]) },
      built.service,
    );
    const [analyticsResult] = await analytics.getAnalyticsForPlayers(input());
    expect(analyticsResult).toMatchObject({ clanTenureSyncs: 2, clanStreakSyncs: 2, allianceStreakSyncs: 2 });
  });

  it("preserves an FWA to MM to FWA sequence without relabeling MM or incrementing it", async () => {
    const older = historical(586, 1, rockyRoad);
    const middle = nonFwaHistorical(587, 2, rockyRoad, "MM");
    const latest = historical(588, 3, rockyRoad);
    const built = serviceFor({
      cycles: [older, middle, latest].map((row) => ({ guildId, syncNumber: row.history.syncNumber, syncTime: row.history.warStartTime })),
      points: [older.point, latest.point],
      histories: [older.history, middle.history, latest.history],
      participation: [...older.participation, ...middle.participation, ...latest.participation],
    });

    const [result] = await built.service.getMembershipStreaksForPlayers(input());

    expect(result).toMatchObject({ clanStreakSyncs: 2, allianceStreakSyncs: 2 });
    const evidence = await built.service.getRecentFwaEvidenceForPlayers(input());
    expect(evidence[playerTag][1].fwa.status).toBe("UNKNOWN");
  });

  it("preserves continuity across consecutive BL/MM boundaries while counting only FWA boundaries", async () => {
    const oldest = historical(585, 4, rockyRoad);
    const older = nonFwaHistorical(586, 5, rockyRoad, "MM");
    const middle = nonFwaHistorical(587, 6, rockyRoad, "BL");
    const latest = historical(588, 7, rockyRoad);
    const built = serviceFor({
      cycles: [oldest, older, middle, latest].map((row) => ({ guildId, syncNumber: row.history.syncNumber, syncTime: row.history.warStartTime })),
      points: [oldest.point, latest.point],
      histories: [oldest.history, older.history, middle.history, latest.history],
      participation: [...oldest.participation, ...older.participation, ...middle.participation, ...latest.participation],
    });

    const [result] = await built.service.getMembershipStreaksForPlayers(input());

    expect(result).toMatchObject({ clanStreakSyncs: 2, allianceStreakSyncs: 2 });
  });

  it("breaks S on a verified BL/MM physical-clan change while preserving A", async () => {
    const older = historical(586, 1, otherAllianceClan);
    const middle = historical(587, 2, otherAllianceClan);
    const latest = nonFwaHistorical(588, 3, rockyRoad, "BL");
    const built = serviceFor({
      cycles: [older, middle, latest].map((row) => ({ guildId, syncNumber: row.history.syncNumber, syncTime: row.history.warStartTime })),
      points: [older.point, middle.point],
      histories: [older.history, middle.history, latest.history],
      participation: [...older.participation, ...middle.participation, ...latest.participation],
    });

    const [result] = await built.service.getMembershipStreaksForPlayers(input());

    expect(result).toMatchObject({ clanStreakSyncs: 0, allianceStreakSyncs: 2 });
  });

  it("breaks A on a verified outside-alliance BL/MM departure", async () => {
    const older = historical(587, 2, rockyRoad);
    const latest = nonFwaHistorical(588, 3, "#2L2L", "BL");
    const built = serviceFor({
      cycles: [older, latest].map((row) => ({ guildId, syncNumber: row.history.syncNumber, syncTime: row.history.warStartTime })),
      points: [older.point],
      histories: [older.history, latest.history],
      participation: [...older.participation, ...latest.participation],
      trackedClans: [{ tag: rockyRoad }, { tag: partyBlizzard }, { tag: otherAllianceClan }],
    });

    const [result] = await built.service.getMembershipStreaksForPlayers(input());

    expect(result).toMatchObject({ clanStreakSyncs: 0, allianceStreakSyncs: 0, latestAllianceEvidenceStatus: "ABSENT" });
  });

  it("does not prove absence when the player is on a stored FWA roster without a canonical owner", async () => {
    const latest = historical(589, 5, rockyRoad);
    const otherClan = historical(588, 3, partyBlizzard, [otherPlayerTag]);
    // Same sync, complete guild roster, but no points row or compliance evaluation.
    const unowned = historical(588, 3, rockyRoad, [playerTag], 400588);
    const { service } = serviceFor({
      cycles: [
        { guildId, syncNumber: 589, syncTime: time(5) },
        { guildId, syncNumber: 588, syncTime: time(3) },
      ],
      points: [latest.point, otherClan.point],
      histories: [latest.history, otherClan.history, unowned.history],
      participation: [...latest.participation, ...otherClan.participation, ...unowned.participation],
    });

    const batch = await service.getMembershipStreakBatchForPlayers(input());

    expect(batch.evidenceByPlayer[playerTag]![1]!.fwa.status).toBe("UNKNOWN");
    expect(batch.streaks[0]).toMatchObject({
      clanStreakSyncs: 1,
      clanStreakIsLowerBound: true,
      allianceStreakSyncs: 1,
      allianceStreakIsLowerBound: true,
    });
  });

  it.each([
    ["only other players are on the unowned roster", otherPlayerTag, guildId],
    ["the unowned roster belongs to another guild", playerTag, "other-guild"],
  ])("keeps a departure exact when %s", async (_label, rosterTag, rosterGuildId) => {
    const latest = historical(589, 5, rockyRoad);
    const otherClan = historical(588, 3, partyBlizzard, [otherPlayerTag]);
    const unowned = historical(588, 3, rockyRoad, [rosterTag], 400588);
    const { service } = serviceFor({
      cycles: [
        { guildId, syncNumber: 589, syncTime: time(5) },
        { guildId, syncNumber: 588, syncTime: time(3) },
      ],
      points: [latest.point, otherClan.point],
      histories: [latest.history, otherClan.history, unowned.history],
      participation: [
        ...latest.participation,
        ...otherClan.participation,
        ...unowned.participation.map((row) => ({ ...row, guildId: rosterGuildId })),
      ],
    });

    const batch = await service.getMembershipStreakBatchForPlayers(input());

    expect(batch.evidenceByPlayer[playerTag]![1]!.fwa.status).toBe("ABSENT");
    expect(batch.streaks[0]).toMatchObject({
      clanStreakSyncs: 1,
      clanStreakIsLowerBound: false,
      allianceStreakSyncs: 1,
      allianceStreakIsLowerBound: false,
    });
  });

  it("ignores an orphaned BL history from another guild beside valid FWA evidence", async () => {
    const fwa = historical(588, 3, rockyRoad);
    const orphan = nonFwaHistorical(588, 3, rockyRoad, "BL", [playerTag], 400588);
    orphan.participation = orphan.participation.map((row) => ({ ...row, guildId: "other-guild" }));
    const built = serviceFor({
      cycles: [{ guildId, syncNumber: 588, syncTime: time(3) }],
      points: [fwa.point],
      histories: [fwa.history, orphan.history],
      participation: [...fwa.participation, ...orphan.participation],
    });

    const [result] = await built.service.getMembershipStreaksForPlayers(input());

    expect(result).toMatchObject({ latestFwaEvidenceStatus: "RESOLVED", latestPhysicalEvidenceStatus: "RESOLVED", clanStreakSyncs: 1, allianceStreakSyncs: 1 });
  });

  it("ignores unknown-type and rejected BL/MM histories without guild/player proof beside valid FWA", async () => {
    const fwa = historical(588, 3, rockyRoad);
    const rejected = nonFwaHistorical(588, 3, rockyRoad, "BL", [playerTag], 400588);
    rejected.participation = rejected.participation.map((row) => ({ ...row, guildId: "other-guild" }));
    const unknown = nonFwaHistorical(588, 3, rockyRoad, "BL", [playerTag], 500588);
    unknown.history = { ...unknown.history, matchType: "UNKNOWN" };
    unknown.participation = unknown.participation.map((row) => ({ ...row, guildId: "other-guild" }));
    const built = serviceFor({
      cycles: [{ guildId, syncNumber: 588, syncTime: time(3) }],
      points: [fwa.point],
      histories: [fwa.history, rejected.history, unknown.history],
      participation: [...fwa.participation, ...rejected.participation, ...unknown.participation],
    });

    const [result] = await built.service.getMembershipStreaksForPlayers(input());

    expect(result).toMatchObject({ latestFwaEvidenceStatus: "RESOLVED", latestPhysicalEvidenceStatus: "RESOLVED", clanStreakSyncs: 1, allianceStreakSyncs: 1 });
  });

  it("keeps FWA UNKNOWN when a complete BL/MM roster excludes the player", async () => {
    const bl = nonFwaHistorical(588, 3, rockyRoad, "BL", [otherPlayerTag]);
    const built = serviceFor({
      cycles: [{ guildId, syncNumber: 588, syncTime: time(3) }],
      histories: [bl.history],
      participation: bl.participation,
    });

    const [result] = await built.service.getMembershipStreaksForPlayers(input());

    expect(result).toMatchObject({
      latestFwaEvidenceStatus: "UNKNOWN",
      latestPhysicalEvidenceStatus: "UNKNOWN",
      latestAllianceEvidenceStatus: "UNKNOWN",
      latestEvidencePending: true,
      clanStreakSyncs: 0,
      allianceStreakSyncs: 0,
    });
  });

  it("preserves verified BL continuity even when the same boundary is CWL-neutral", async () => {
    const older = historical(587, 2, rockyRoad);
    const latest = nonFwaHistorical(588, 3, rockyRoad, "BL");
    const cwlContinuityReader = {
      getEvidence: vi.fn(async () => ({
        exemptPairs: new Set([cwlContinuityPairKey(playerTag, time(3))]),
        neutralBoundaryCount: 1,
        neutralPlayerCount: 1,
        candidatesRejected: 0,
        ambiguousCandidates: 0,
      })),
    };
    const built = serviceFor({
      cycles: [latest, older].map((row) => ({ guildId, syncNumber: row.history.syncNumber, syncTime: row.history.warStartTime })),
      points: [older.point],
      histories: [latest.history, older.history],
      participation: [...latest.participation, ...older.participation],
    }, [], false, cwlContinuityReader);

    const [result] = await built.service.getMembershipStreaksForPlayers(input());

    expect(result).toMatchObject({ clanStreakSyncs: 1, allianceStreakSyncs: 1, latestCwlContinuityExempt: false });
  });

  it("keeps same-player physical-clan conflicts unresolved", async () => {
    const home = nonFwaHistorical(588, 3, rockyRoad, "BL", [playerTag], 300588);
    const other = nonFwaHistorical(588, 3, otherAllianceClan, "MM", [playerTag], 400588);
    const cwlContinuityReader = {
      getEvidence: vi.fn(async () => ({
        exemptPairs: new Set([cwlContinuityPairKey(playerTag, time(3))]),
        neutralBoundaryCount: 1,
        neutralPlayerCount: 1,
        candidatesRejected: 0,
        ambiguousCandidates: 0,
      })),
    };
    const built = serviceFor({
      cycles: [{ guildId, syncNumber: 588, syncTime: time(3) }],
      histories: [home.history, other.history],
      participation: [...home.participation, ...other.participation],
    }, [], false, cwlContinuityReader);

    const [result] = await built.service.getMembershipStreaksForPlayers(input());

    expect(result).toMatchObject({
      latestPhysicalEvidenceStatus: "AMBIGUOUS",
      latestAllianceEvidenceStatus: "AMBIGUOUS",
      clanStreakSyncs: 0,
      allianceStreakSyncs: 0,
      latestCwlContinuityExempt: false,
    });
  });

  it("does not CWL-neutralize conflicting FWA and BL/MM clans", async () => {
    const fwa = historical(588, 3, rockyRoad, [playerTag], 100588);
    const bl = nonFwaHistorical(588, 3, otherAllianceClan, "BL", [playerTag], 300588);
    const cwlContinuityReader = {
      getEvidence: vi.fn(async () => ({
        exemptPairs: new Set([cwlContinuityPairKey(playerTag, time(3))]),
        neutralBoundaryCount: 1,
        neutralPlayerCount: 1,
        candidatesRejected: 0,
        ambiguousCandidates: 0,
      })),
    };
    const built = serviceFor({
      cycles: [{ guildId, syncNumber: 588, syncTime: time(3) }],
      points: [fwa.point],
      histories: [fwa.history, bl.history],
      participation: [...fwa.participation, ...bl.participation],
    }, [], false, cwlContinuityReader);

    const [result] = await built.service.getMembershipStreaksForPlayers(input());

    expect(result).toMatchObject({
      latestPhysicalEvidenceStatus: "AMBIGUOUS",
      latestAllianceEvidenceStatus: "AMBIGUOUS",
      clanStreakSyncs: 0,
      allianceStreakSyncs: 0,
      latestCwlContinuityExempt: false,
    });
  });

  it("lets a latest BL roster preserve prior S/A while the latest FWA axis remains UNKNOWN", async () => {
    const older = historical(587, 2, rockyRoad);
    const latest = nonFwaHistorical(588, 3, rockyRoad, "BL");
    const built = serviceFor({
      cycles: [latest, older].map((row) => ({ guildId, syncNumber: row.history.syncNumber, syncTime: row.history.warStartTime })),
      points: [older.point],
      histories: [latest.history, older.history],
      participation: [...latest.participation, ...older.participation],
    });

    const [result] = await built.service.getMembershipStreaksForPlayers(input());

    expect(result).toMatchObject({
      latestFwaEvidenceStatus: "UNKNOWN",
      latestPhysicalEvidenceStatus: "RESOLVED",
      latestPhysicalClanTag: rockyRoad,
      clanStreakSyncs: 1,
      allianceStreakSyncs: 1,
    });
  });

  it("keeps verified absence exact when complete FWA and BL/MM rosters omit the player", async () => {
    const fwa = historical(588, 3, rockyRoad, [otherPlayerTag]);
    const bl = nonFwaHistorical(588, 3, rockyRoad, "BL", [otherPlayerTag]);
    const built = serviceFor({
      cycles: [{ guildId, syncNumber: 588, syncTime: time(3) }],
      points: [fwa.point],
      histories: [fwa.history, bl.history],
      participation: [...fwa.participation, ...bl.participation],
    });

    const [result] = await built.service.getMembershipStreaksForPlayers(input());

    expect(result).toMatchObject({
      latestFwaEvidenceStatus: "ABSENT",
      latestPhysicalEvidenceStatus: "ABSENT",
      clanStreakSyncs: 0,
      allianceStreakSyncs: 0,
    });
  });

  it("does not manufacture S/A from leading BL/MM boundaries without FWA", async () => {
    const latest = nonFwaHistorical(588, 3, rockyRoad, "BL");
    const middle = nonFwaHistorical(587, 2, rockyRoad, "MM");
    const older = nonFwaHistorical(586, 1, otherAllianceClan, "BL");
    const built = serviceFor({
      cycles: [latest, middle, older].map((row) => ({ guildId, syncNumber: row.history.syncNumber, syncTime: row.history.warStartTime })),
      histories: [latest.history, middle.history, older.history],
      participation: [...latest.participation, ...middle.participation, ...older.participation],
    });

    const [result] = await built.service.getMembershipStreaksForPlayers(input());

    expect(result).toMatchObject({ clanStreakSyncs: 0, allianceStreakSyncs: 0 });
  });

  it("fails closed for duplicate same-boundary BL/MM proof", async () => {
    const first = nonFwaHistorical(588, 3, rockyRoad, "BL", [playerTag], 300588);
    const second = nonFwaHistorical(588, 3, rockyRoad, "MM", [playerTag], 400588);
    const built = serviceFor({
      cycles: [{ guildId, syncNumber: 588, syncTime: time(3) }],
      histories: [first.history, second.history],
      participation: [...first.participation, ...second.participation],
    });

    const [result] = await built.service.getMembershipStreaksForPlayers(input());

    expect(result).toMatchObject({
      latestPhysicalEvidenceStatus: "UNKNOWN",
      clanStreakSyncs: 0,
      allianceStreakSyncs: 0,
      latestEvidencePending: true,
    });
  });

  it("does not preserve an FWA positive through an explicit historical BL/MM conflict", async () => {
    const fwa = historical(588, 3, rockyRoad, [playerTag], 100588);
    const first = nonFwaHistorical(588, 3, rockyRoad, "BL", [playerTag], 300588);
    const second = nonFwaHistorical(588, 3, rockyRoad, "MM", [playerTag], 400588);
    const built = serviceFor({
      cycles: [{ guildId, syncNumber: 588, syncTime: time(3) }],
      points: [fwa.point],
      histories: [fwa.history, first.history, second.history],
      participation: [...fwa.participation, ...first.participation, ...second.participation],
    });

    const [result] = await built.service.getMembershipStreaksForPlayers(input());

    expect(result).toMatchObject({
      latestFwaEvidenceStatus: "RESOLVED",
      latestPhysicalEvidenceStatus: "UNKNOWN",
      latestAllianceEvidenceStatus: "UNKNOWN",
      latestEvidencePending: true,
      clanStreakSyncs: 0,
      allianceStreakSyncs: 0,
    });
  });

  it("rejects incomplete, unowned, unknown-type, and outside-alliance evidence conservatively", async () => {
    const incomplete = nonFwaHistorical(588, 3, rockyRoad, "BL", [otherPlayerTag], 300588);
    const unowned = nonFwaHistorical(587, 2, rockyRoad, "MM", [playerTag], 300587);
    unowned.participation = unowned.participation.map((row) => ({ ...row, guildId: "other-guild" }));
    const unknown = { ...nonFwaHistorical(586, 1, rockyRoad, "BL", [playerTag], 300586), history: { ...nonFwaHistorical(586, 1, rockyRoad, "BL", [playerTag], 300586).history, matchType: "UNKNOWN" } };
    const outside = nonFwaHistorical(585, 4, "#2L2L", "BL", [playerTag], 300585);
    const built = serviceFor({
      cycles: [588, 587, 586, 585].map((syncNumber, index) => ({ guildId, syncNumber, syncTime: time(6 - index) })),
      histories: [incomplete.history, unowned.history, unknown.history, outside.history],
      participation: [...incomplete.participation, ...unowned.participation, ...unknown.participation, ...outside.participation],
      trackedClans: [{ tag: rockyRoad }, { tag: partyBlizzard }, { tag: otherAllianceClan }],
    });

    const evidence = await built.service.getRecentFwaEvidenceForPlayers(input());
    expect(evidence[playerTag][0].physical?.status).toBe("UNKNOWN");
    expect(evidence[playerTag][1].physical?.status).toBe("UNKNOWN");
    expect(evidence[playerTag][2].physical?.status).toBe("UNKNOWN");
    expect(evidence[playerTag][3].physical?.status).toBe("RESOLVED");
    expect(evidence[playerTag][3].alliance.status).toBe("ABSENT");
  });

  it("preserves historical identity conflict protections", async () => {
    const point = historical(552, 1, rockyRoad, [], 900001);
    const canonical = historical(552, 1, rockyRoad, [playerTag], 100123);
    const built = serviceFor({
      cycles: [
        { guildId, syncNumber: 552, syncTime: time(1) },
        { guildId, syncNumber: 553, syncTime: time(2) },
      ],
      points: [point.point],
      histories: [{ ...point.history, syncNumber: 553 }, canonical.history],
      participation: canonical.participation,
    });

    const evidence = await built.service.getRecentFwaEvidenceForPlayers(input());

    expect(evidence[playerTag][0].fwa.status).toBe("UNKNOWN");
  });

  function fwaBridgeFixture(middleMatchType: "BL" | "MM") {
    const older = historical(586, 1, rockyRoad);
    const middleFwaElsewhere = historical(587, 2, partyBlizzard, [otherPlayerTag], 100587);
    const middleNonFwa = nonFwaHistorical(587, 2, rockyRoad, middleMatchType);
    const latest = historical(588, 3, rockyRoad);
    return {
      cycles: [older, middleFwaElsewhere, latest].map((row) => ({ guildId, syncNumber: row.history.syncNumber, syncTime: row.history.warStartTime })),
      points: [older.point, middleFwaElsewhere.point, latest.point],
      histories: [older.history, middleFwaElsewhere.history, middleNonFwa.history, latest.history] as any[],
      participation: [...older.participation, ...middleFwaElsewhere.participation, ...middleNonFwa.participation, ...latest.participation],
    };
  }

  function withFailingNonFwaReader(fixture: Fixture, candidates: any[] = []) {
    const built = serviceFor(fixture, candidates);
    const reader = { getEvidence: vi.fn(async () => { throw new Error("bl/mm read unavailable"); }) };
    return new MembershipStreakService(built.db, built.activeReader, null, reader);
  }

  async function homeAnalytics(service: MembershipStreakService) {
    const [result] = await new HomeMembershipAnalyticsService(
      { getActiveHomeMembershipsForPlayers: vi.fn(async () => [{
        id: "home-1",
        guildId,
        playerTag,
        clanTag: rockyRoad,
        startedAtSyncTime: time(1),
        qualifiedAtSyncTime: time(1),
        endedAtSyncTime: null,
        establishmentSource: "AUTO_3_SYNC",
        endReason: null,
      }]) },
      service,
    ).getAnalyticsForPlayers(input());
    return result;
  }

  it.each(["BL", "MM"] as const)("keeps S/A lower-bounded instead of resetting when the %s evidence read fails", async (matchType) => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const service = withFailingNonFwaReader(fwaBridgeFixture(matchType));

    const batch = await service.getMembershipStreakBatchForPlayers(input());

    expect(batch.evidenceByPlayer[playerTag][1]).toMatchObject({
      fwa: { status: "ABSENT" },
      physical: { status: "UNKNOWN" },
      alliance: { status: "UNKNOWN", positive: false },
    });
    expect(batch.streaks[0]).toMatchObject({
      clanStreakSyncs: 1,
      clanStreakIsLowerBound: true,
      allianceStreakSyncs: 1,
      allianceStreakIsLowerBound: true,
    });
    expect(await homeAnalytics(service)).toMatchObject({
      clanTenureSyncs: 2,
      clanTenureIsLowerBound: false,
      clanStreakSyncs: 1,
      clanStreakIsLowerBound: true,
      allianceStreakSyncs: 1,
      allianceStreakIsLowerBound: true,
    });
  });

  it("keeps verified FWA clan moves breaking S when the BL/MM evidence read fails", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const service = withFailingNonFwaReader(historicalFixture([
      historical(586, 1, otherAllianceClan),
      historical(587, 2, otherAllianceClan),
      historical(588, 3, rockyRoad),
    ]));

    const [result] = await service.getMembershipStreaksForPlayers(input());

    expect(result).toMatchObject({
      clanStreakSyncs: 1,
      clanStreakIsLowerBound: false,
      allianceStreakSyncs: 3,
      allianceStreakIsLowerBound: false,
    });
  });

  it("holds prior S/A as pending when the newest boundary has only FWA absence and the BL/MM read fails", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const service = withFailingNonFwaReader(historicalFixture([
      historical(587, 2, rockyRoad),
      historical(588, 3, rockyRoad, [otherPlayerTag]),
    ]));

    const [result] = await service.getMembershipStreaksForPlayers(input());

    expect(result).toMatchObject({
      latestFwaEvidenceStatus: "ABSENT",
      latestPhysicalEvidenceStatus: "UNKNOWN",
      latestAllianceEvidenceStatus: "UNKNOWN",
      latestEvidencePending: true,
      clanStreakSyncs: 1,
      allianceStreakSyncs: 1,
    });
  });

  it("keeps verified active BL participation when the ended BL/MM evidence read fails", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const older = historical(587, 2, rockyRoad);
    const blWar = activeCurrentWar(588, 3, rockyRoad, "BL", 300588, 1);
    const service = withFailingNonFwaReader({
      ...historicalFixture([older]),
      cycles: [{ guildId, syncNumber: 588, syncTime: time(3) }, { guildId, syncNumber: 587, syncTime: time(2) }],
      currentWars: [blWar],
      warAttacks: activeRosterForCurrentWar(blWar, [playerTag]),
    });

    const [result] = await service.getMembershipStreaksForPlayers(input());

    expect(result).toMatchObject({
      latestPhysicalEvidenceStatus: "RESOLVED",
      latestAllianceEvidenceStatus: "RESOLVED",
      clanStreakSyncs: 1,
      allianceStreakSyncs: 1,
    });
  });

  it.each([
    ["BL", new Date(time(2).getTime() + 60 * 60 * 1000)],
    ["MM", null],
  ] as const)("does not report exact absence when the player's %s war has no canonical sync assignment", async (matchType, prepStartTime) => {
    const fixture = fwaBridgeFixture(matchType);
    fixture.histories = fixture.histories.map((history) => history.matchType === matchType
      ? { ...history, syncNumber: null, prepStartTime }
      : history);
    const { service } = serviceFor(fixture);

    const [result] = await service.getMembershipStreaksForPlayers(input());

    expect(result).toMatchObject({
      clanStreakSyncs: 1,
      clanStreakIsLowerBound: true,
      allianceStreakSyncs: 1,
      allianceStreakIsLowerBound: true,
    });
    const evidence = await service.getRecentFwaEvidenceForPlayers(input());
    expect(evidence[playerTag][1].physical?.status).toBe("UNKNOWN");
    expect(evidence[playerTag][2].physical?.status).toBe("RESOLVED");
    expect(await homeAnalytics(service)).toMatchObject({ clanTenureSyncs: 2, clanTenureIsLowerBound: false });
  });

  it("keeps absence exact when an unassigned BL war has no participation by the player", async () => {
    const fixture = fwaBridgeFixture("BL");
    fixture.histories = fixture.histories.map((history) => history.matchType === "BL"
      ? { ...history, syncNumber: null, prepStartTime: new Date(time(2).getTime() + 60 * 60 * 1000) }
      : history);
    fixture.participation = fixture.participation.filter((row: any) => row.matchType !== "BL");
    const { service } = serviceFor(fixture);

    const [result] = await service.getMembershipStreaksForPlayers(input());

    expect(result).toMatchObject({
      clanStreakSyncs: 1,
      clanStreakIsLowerBound: false,
      allianceStreakSyncs: 1,
      allianceStreakIsLowerBound: false,
    });
  });

  it("preserves the same S/A when an active BL roster is archived", async () => {
    const older = historical(587, 2, rockyRoad);
    const fwaElsewhere = historical(588, 3, partyBlizzard, [otherPlayerTag], 100588);
    const blWar = activeCurrentWar(588, 3, rockyRoad, "BL", 300588, 1);
    const blArchived = nonFwaHistorical(588, 3, rockyRoad, "BL", [playerTag], 300588);
    const cycles = [{ guildId, syncNumber: 588, syncTime: time(3) }, { guildId, syncNumber: 587, syncTime: time(2) }];
    const shared = {
      cycles,
      points: [older.point, fwaElsewhere.point],
      participation: [...older.participation, ...fwaElsewhere.participation],
      histories: [older.history, fwaElsewhere.history],
    };
    const active = serviceFor({ ...shared, currentWars: [blWar], warAttacks: activeRosterForCurrentWar(blWar, [playerTag]) });
    const archived = serviceFor({
      ...shared,
      histories: [...shared.histories, blArchived.history],
      participation: [...shared.participation, ...blArchived.participation],
    });

    for (const { service } of [active, archived]) {
      const [result] = await service.getMembershipStreaksForPlayers(input());
      expect(result).toMatchObject({
        latestPhysicalEvidenceStatus: "RESOLVED",
        clanStreakSyncs: 1,
        clanStreakIsLowerBound: false,
        allianceStreakSyncs: 1,
        allianceStreakIsLowerBound: false,
      });
    }
  });

  const unassignedEdgeBoundaries = [{ syncNumber: 587, syncTime: syncAt(0) }, { syncNumber: 588, syncTime: syncAt(1) }];

  async function unassignedEvidence(histories: any[], participation: any[]) {
    const db = queryAwareDb({ histories, participation });
    const result = await new NonFwaMembershipEvidenceService(db).getEvidence({
      guildId,
      playerTags: [playerTag],
      boundaries: unassignedEdgeBoundaries,
    });
    const retrieved: any[] = await db.clanWarHistory.findMany.mock.results[0].value;
    const statuses = unassignedEdgeBoundaries.map((boundary) =>
      // No per-player entry means the reader holds no BL/MM observation at all.
      result.byBoundary.get(`${boundary.syncTime.getTime()}|${playerTag}`)?.physical.status ?? "ABSENT");
    return { retrieved, statuses };
  }

  function unassignedWar(prepStartTime: Date | null, warStartTime: Date) {
    const war = nonFwaHistorical(587, 1, rockyRoad, "BL", [playerTag], 900587);
    return {
      history: { ...war.history, syncNumber: null, prepStartTime, warStartTime },
      participation: war.participation.map((row) => ({ ...row, warStartTime })),
    };
  }

  const oldestSync = syncAt(0);
  const newestSync = syncAt(1);
  const prepWar = (prepStartTime: Date) => unassignedWar(prepStartTime, afterMs(prepStartTime, 23 * HOUR_MS));
  const noPrepWar = (warStartTime: Date) => unassignedWar(null, warStartTime);

  it.each([
    ["preparation at the oldest sync", prepWar(oldestSync), true, ["UNKNOWN", "ABSENT"]],
    ["preparation just before the oldest sync", prepWar(afterMs(oldestSync, -1)), false, ["ABSENT", "ABSENT"]],
    ["preparation 24h after the newest sync", prepWar(afterMs(newestSync, 24 * HOUR_MS)), true, ["ABSENT", "UNKNOWN"]],
    ["preparation just past 24h", prepWar(afterMs(newestSync, 24 * HOUR_MS + 1)), false, ["ABSENT", "ABSENT"]],
    ["war start at the oldest sync", noPrepWar(oldestSync), true, ["UNKNOWN", "ABSENT"]],
    ["war start just before the oldest sync", noPrepWar(afterMs(oldestSync, -1)), false, ["ABSENT", "ABSENT"]],
    ["war start 48h after the newest sync", noPrepWar(afterMs(newestSync, 48 * HOUR_MS)), true, ["ABSENT", "UNKNOWN"]],
    ["war start just past 48h", noPrepWar(afterMs(newestSync, 48 * HOUR_MS + 1)), false, ["ABSENT", "ABSENT"]],
  ])("bounds unassigned BL/MM history: %s", async (_label, war, isRetrieved, statuses) => {
    const evidence = await unassignedEvidence([war.history], war.participation);

    expect(evidence.retrieved).toHaveLength(isRetrieved ? 1 : 0);
    expect(evidence.statuses).toEqual(statuses);
  });

  it.each([
    ["another guild", { guildId: "other-guild" }],
    ["another player", { playerTag: otherPlayerTag }],
  ])("ignores an unassigned BL war fought by %s", async (_label, override) => {
    const war = prepWar(afterMs(oldestSync, HOUR_MS));

    const evidence = await unassignedEvidence([war.history], war.participation.map((row) => ({ ...row, ...override })));

    expect(evidence.retrieved).toHaveLength(1);
    expect(evidence.statuses).toEqual(["ABSENT", "ABSENT"]);
  });

  it("keeps assigned BL participation beside an unassigned war at the same boundary", async () => {
    const assigned = chronological(nonFwaHistorical(587, 1, rockyRoad, "BL"), 0);
    const unassigned = prepWar(afterMs(oldestSync, HOUR_MS));
    unassigned.history = { ...unassigned.history, clanTag: otherAllianceClan };
    unassigned.participation = unassigned.participation.map((row) => ({ ...row, clanTag: otherAllianceClan }));

    const evidence = await unassignedEvidence(
      [assigned.history, unassigned.history],
      [...assigned.participation, ...unassigned.participation],
    );

    expect(evidence.retrieved).toHaveLength(2);
    expect(evidence.statuses).toEqual(["RESOLVED", "ABSENT"]);
  });

  function chronologicalBridgeFixture() {
    const older = chronological(historical(586, 1, rockyRoad), 0);
    const middleFwaElsewhere = chronological(historical(587, 2, partyBlizzard, [otherPlayerTag], 100587), 1);
    const middleBl = chronological(nonFwaHistorical(587, 2, rockyRoad, "BL"), 1);
    const latest = chronological(historical(588, 3, rockyRoad), 2);
    return {
      middleBlHistory: middleBl.history as any,
      fixture: {
        cycles: [586, 587, 588].map((syncNumber, index) => ({ guildId, syncNumber, syncTime: syncAt(index) })),
        points: [older.point, middleFwaElsewhere.point, latest.point],
        histories: [older.history, middleFwaElsewhere.history, middleBl.history, latest.history],
        participation: [...older.participation, ...middleFwaElsewhere.participation, ...middleBl.participation, ...latest.participation],
      },
    };
  }

  const uncertainBridge = {
    clanTenureSyncs: 2,
    clanTenureIsLowerBound: false,
    clanStreakSyncs: 1,
    clanStreakIsLowerBound: true,
    allianceStreakSyncs: 1,
    allianceStreakIsLowerBound: true,
  };
  const recoveredBridge = {
    clanTenureSyncs: 2,
    clanTenureIsLowerBound: false,
    clanStreakSyncs: 2,
    clanStreakIsLowerBound: false,
    allianceStreakSyncs: 2,
    allianceStreakIsLowerBound: false,
  };

  it("recovers exact C/S/A once the failed BL/MM read succeeds again", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const db = queryAwareDb(chronologicalBridgeFixture().fixture);
    const realReader = new NonFwaMembershipEvidenceService(db);
    const reader = {
      getEvidence: vi.fn((request: Parameters<typeof realReader.getEvidence>[0]) => realReader.getEvidence(request))
        .mockRejectedValueOnce(new Error("bl/mm read unavailable")),
    };
    const service = new MembershipStreakService(db, null, null, reader);

    expect(await homeAnalytics(service)).toMatchObject(uncertainBridge);
    expect(await homeAnalytics(service)).toMatchObject(recoveredBridge);
  });

  it("recovers exact C/S/A once an unassigned BL war gets its sync number", async () => {
    const { fixture, middleBlHistory } = chronologicalBridgeFixture();
    middleBlHistory.syncNumber = null;
    const service = new MembershipStreakService(queryAwareDb(fixture), null, null);

    expect(await homeAnalytics(service)).toMatchObject(uncertainBridge);
    middleBlHistory.syncNumber = 587;
    expect(await homeAnalytics(service)).toMatchObject(recoveredBridge);
  });

  it("resolves a 50-player batch with bounded bulk reads", async () => {
    const alphabet = ["2", "8", "9"];
    const players = Array.from({ length: 50 }, (_, index) => {
      let remaining = index;
      let suffix = "";
      for (let position = 0; position < 4; position += 1) {
        suffix = alphabet[remaining % alphabet.length] + suffix;
        remaining = Math.floor(remaining / alphabet.length);
      }
      return `#P${suffix}`;
    });
    const candidate = activeCandidate(553, 2);
    const built = serviceFor({
      cycles: [{ guildId, syncNumber: 553, syncTime: time(2) }],
      warAttacks: players.map((tag) => activeRoster(553, 2, rockyRoad, tag)),
    }, [candidate]);

    const results = await built.service.getMembershipStreaksForPlayers(input(players));

    expect(results).toHaveLength(50);
    expect(built.db.syncCycle.groupBy).toHaveBeenCalledTimes(1);
    expect(built.db.syncCycle.findMany).toHaveBeenCalledTimes(1);
    expect(built.db.warAttacks.findMany).toHaveBeenCalledTimes(1);
    expect(built.db.clanWarParticipation.findMany).not.toHaveBeenCalled();
  });
});
