import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CompoPlacementService } from "../src/services/CompoPlacementService";
import { fixtureClan, fixtureContext, fixtureTag, ladderReference, LADDER, type FixtureMember } from "./helpers/compoPlacementFixture";

const prismaMock = vi.hoisted(() => ({
  playerLink: { findMany: vi.fn() },
  playerActivity: { findMany: vi.fn() },
  fillerAccount: { findMany: vi.fn() },
}));

vi.mock("../src/prisma", () => ({ prisma: prismaMock }));

import {
  CompoReplacementService,
  filterAndSortCompoReplacementCandidates,
  type CompoReplacementCandidate,
} from "../src/services/CompoReplacementService";

/** Ladder position whose account is 155k, the TH16 band of the incoming account used below. */
const SAME_BAND = 25;
const INCOMING = LADDER[SAME_BAND]!;
const WEAK = 100_000;

const load = vi.fn();
const listInactiveWarPlayers = vi.fn();
const getClanPlayerViolationCounts = vi.fn();

function service() {
  return new CompoReplacementService(
    { listInactiveWarPlayers } as any,
    { getClanPlayerViolationCounts } as any,
    new CompoPlacementService({ load }),
  );
}

/** A full clan equal to the reference ladder apart from the given positions. */
function fullClan(overrides: Record<number, Partial<FixtureMember>> = {}, clanTag = "#AAA111") {
  return fixtureClan(
    clanTag,
    "Alpha Clan",
    LADDER.map((weight, index) => ({ weight, playerTag: fixtureTag(index), playerName: `Player ${index}`, ...overrides[index] })),
  );
}

function resolve(context: any, extra: Record<string, unknown> = {}) {
  return service().resolveReplacementCandidates({ guildId: "guild-1", weight: INCOMING, context, ...extra });
}

describe("CompoReplacementService", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-05-20T12:00:00.000Z"));
    vi.resetAllMocks();
    load.mockResolvedValue(ladderReference());
    listInactiveWarPlayers.mockResolvedValue({ results: [] });
    prismaMock.playerActivity.findMany.mockResolvedValue([]);
    prismaMock.fillerAccount.findMany.mockResolvedValue([]);
    // Everyone is linked unless a test says otherwise.
    prismaMock.playerLink.findMany.mockImplementation(async (args: any) =>
      args.where.playerTag.in.map((playerTag: string) => ({ playerTag, discordUserId: "111111111111111111" })),
    );
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("stacks leadership signals on accounts of the incoming weight band without inventing a composition gain", async () => {
    prismaMock.fillerAccount.findMany.mockResolvedValue([{ playerTag: fixtureTag(25) }, { playerTag: fixtureTag(0) }]);
    prismaMock.playerActivity.findMany.mockResolvedValue([
      { tag: fixtureTag(25), lastSeenAt: new Date("2026-05-01T12:00:00.000Z") },
      { tag: fixtureTag(26), lastSeenAt: new Date("2026-05-19T12:00:00.000Z") },
    ]);
    listInactiveWarPlayers.mockResolvedValue({ results: [{ playerTag: fixtureTag(27), missedWars: 2 }] });

    const result = await resolve(fixtureContext([fullClan({ 25: { townHall: 17 } })]));

    // #P0 is a filler outside the 151k-160k band and replacing it does not raise the score.
    expect(result.candidates.map((candidate) => candidate.playerTag).sort()).toEqual([fixtureTag(25), fixtureTag(27)].sort());
    const filler = result.candidates.find((candidate) => candidate.playerTag === fixtureTag(25))!;
    expect(filler.reasons).toEqual({ filler: true, inactive: true, unlinked: false, improves: false });
    expect(filler).toMatchObject({ lastSeenDays: 19, rushed: true, resolvedBucket: "TH16" });
    expect(result.candidates.find((candidate) => candidate.playerTag === fixtureTag(27))).toMatchObject({
      missedWars: 2,
      inactiveLabel: "2WAR",
      rushed: false,
    });
    expect(result.evaluation).toMatchObject({ status: "evaluated_with_candidates", eligibleClanTags: ["#AAA111"] });
  });

  it("offers an ordinary account only when replacing it raises the score, whatever its band", async () => {
    const result = await resolve(fixtureContext([fullClan({ 25: { weight: WEAK } })]));

    const weak = result.candidates.find((candidate) => candidate.playerTag === fixtureTag(25))!;
    expect(weak.reasons).toEqual({ filler: false, inactive: false, unlinked: false, improves: true });
    expect(weak.resolvedBucket).toBe("<=TH13");
    expect(weak.compositionEffect!.gain).toBeGreaterThan(0);
    expect(result.candidates.every((candidate) => candidate.reasons.improves)).toBe(true);
    expect(result.summaryByClan[0]).toMatchObject({ improvesCount: result.candidates.length });
  });

  it("never proposes a replacement for a clan with open slots", async () => {
    prismaMock.fillerAccount.findMany.mockResolvedValue([{ playerTag: fixtureTag(25) }]);
    const result = await resolve(fixtureContext([fixtureClan("#BBB222", "Bravo", LADDER.slice(1))]));

    expect(result.candidates).toEqual([]);
    expect(result.evaluation).toMatchObject({
      status: "evaluated_no_candidates",
      vacancyClanTags: ["#BBB222"],
      eligibleClanTags: [],
      unavailableClanTags: [],
    });
    expect(prismaMock.playerLink.findMany).not.toHaveBeenCalled();
  });

  it("is unavailable without an eligible reference, and loads it again on the next request", async () => {
    const context = fixtureContext([fullClan({ 25: { weight: WEAK } })]);
    expect((await resolve(context)).candidates.length).toBeGreaterThan(0);

    load.mockResolvedValue({ status: "UNAVAILABLE", reason: "not_activated", ageDays: null });
    const second = await resolve(context);
    expect(second.candidates).toEqual([]);
    expect(second.evaluation).toMatchObject({ status: "unavailable", reasonCode: "reference_unavailable" });
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("reports mixed evidence without dropping the clan that cannot be judged", async () => {
    const stale = fixtureClan("#CCC333", "Charlie", [...LADDER], { coverage: "stale" });
    const result = await resolve(fixtureContext([fullClan({ 25: { weight: WEAK } }), stale]));

    expect(result.evaluation).toMatchObject({
      status: "partial",
      eligibleClanTags: ["#AAA111"],
      unavailableClanTags: ["#CCC333"],
    });
    expect(result.summaryByClan.find((summary) => summary.clanTag === "#CCC333"))
      .toMatchObject({ evaluationStatus: "unavailable", uniqueCandidateCount: 0 });
  });

  it("accepts an incoming weight of any band of the scheme, TH19 included", async () => {
    const result = await service().resolveReplacementCandidates({
      guildId: "guild-1",
      weight: 186_000,
      context: fixtureContext([fullClan()]),
    });
    expect(result.bucket).toBe("TH19");
    expect(result.evaluation.status).not.toBe("unavailable");
  });

  it("adds 30-day violation counts only when asked, and violations alone never make a candidate", async () => {
    getClanPlayerViolationCounts.mockResolvedValue({ violationCountByPlayerTag: new Map([[fixtureTag(27), 3], [fixtureTag(0), 5]]) });
    prismaMock.fillerAccount.findMany.mockResolvedValue([{ playerTag: fixtureTag(25) }, { playerTag: fixtureTag(27) }]);
    const context = fixtureContext([fullClan()]);

    const plain = await resolve(context);
    expect(getClanPlayerViolationCounts).not.toHaveBeenCalled();
    expect(plain.candidates.map((candidate) => candidate.violationCount30d)).toEqual([0, 0]);

    const counted = await resolve(context, { includeViolationCounts: true });
    expect(getClanPlayerViolationCounts).toHaveBeenCalledWith({
      guildId: "guild-1",
      clanTag: "#AAA111",
      playerTags: [fixtureTag(25), fixtureTag(27)],
      period: "30d",
    });
    expect(counted.candidates.map((candidate) => [candidate.playerTag, candidate.violationCount30d])).toEqual([
      [fixtureTag(25), 0],
      [fixtureTag(27), 3],
    ]);
  });
});

function makeFilterCandidate(input: {
  playerTag: string;
  playerName: string;
  clanTag?: string;
  filler?: boolean;
  inactive?: boolean;
  unlinked?: boolean;
  improves?: boolean;
  violationCount30d?: number;
  gain?: number;
}): CompoReplacementCandidate {
  const reasons = {
    filler: input.filler ?? false,
    inactive: input.inactive ?? false,
    unlinked: input.unlinked ?? false,
    improves: input.improves ?? false,
  };
  return {
    clanTag: input.clanTag ?? "#PYLQ",
    clanName: input.clanTag === "#GRJC" ? "Rising Dawn" : "Rocky Road",
    playerTag: input.playerTag,
    playerName: input.playerName,
    resolvedWeight: 145000,
    resolvedBucket: "TH15",
    discordUserId: reasons.unlinked ? null : "111111111111111111",
    discordMention: reasons.unlinked ? null : "<@111111111111111111>",
    inactiveLabel: reasons.inactive ? "4d" : null,
    lastSeenDays: reasons.inactive ? 4 : null,
    missedWars: null,
    rushed: false,
    compositionEffect: reasons.improves
      ? { gain: input.gain ?? 0.1, similarCountDelta: 1, conditional: false }
      : null,
    violationCount30d: input.violationCount30d ?? 0,
    reasons,
  };
}

describe("filterAndSortCompoReplacementCandidates", () => {
  const candidates = [
    makeFilterCandidate({ playerTag: "#P000001", playerName: "Filler", filler: true }),
    makeFilterCandidate({ playerTag: "#P000002", playerName: "Inactive", inactive: true }),
    makeFilterCandidate({ playerTag: "#P000003", playerName: "Violator", violationCount30d: 3 }),
    makeFilterCandidate({ playerTag: "#P000004", playerName: "Healthy Improver", improves: true }),
    makeFilterCandidate({ playerTag: "#P000005", playerName: "Unlinked", unlinked: true }),
  ];
  const extendedCandidates = [
    ...candidates,
    makeFilterCandidate({
      playerTag: "#P000006",
      playerName: "RR Improver Violator",
      clanTag: "#PYLQ",
      improves: true,
      violationCount30d: 2,
    }),
    makeFilterCandidate({
      playerTag: "#P000007",
      playerName: "RD Improver Violator",
      clanTag: "#GRJC",
      improves: true,
      violationCount30d: 5,
    }),
  ];

  it("supports priority, all, clan, type, OR, threshold, and combined filters", () => {
    const priority = filterAndSortCompoReplacementCandidates({
      candidates,
      filter: { view: "priority" },
    });
    expect(priority.candidates.map((candidate) => candidate.playerName)).toEqual([
      "Filler",
      "Violator",
      "Inactive",
    ]);
    expect(priority.totalCandidateCount).toBe(5);
    expect(priority.filteredCount).toBe(3);

    expect(filterAndSortCompoReplacementCandidates({
      candidates,
      filter: { view: "all" },
    }).filteredCount).toBe(5);
    expect(filterAndSortCompoReplacementCandidates({
      candidates,
      filter: { view: "priority", clanTag: "#PYLQ" },
    }).candidates.every((candidate) => candidate.clanTag === "#PYLQ")).toBe(true);
    expect(filterAndSortCompoReplacementCandidates({
      candidates: extendedCandidates,
      filter: { view: "priority", types: ["improves"] },
    }).candidates.map((candidate) => candidate.playerName)).toEqual([
      "RD Improver Violator",
      "RR Improver Violator",
      "Healthy Improver",
    ]);
    expect(filterAndSortCompoReplacementCandidates({
      candidates,
      filter: { view: "all", types: ["filler", "inactive"] },
    }).candidates.map((candidate) => candidate.playerName)).toEqual(["Filler", "Inactive"]);

    for (const [threshold, expected] of [[1, 3], [2, 3], [3, 2], [5, 1]] as const) {
      expect(filterAndSortCompoReplacementCandidates({
        candidates: extendedCandidates,
        filter: { view: "all", types: ["violations"], minimumViolations: threshold },
      }).filteredCount).toBe(expected);
    }

    const combined = filterAndSortCompoReplacementCandidates({
      candidates: extendedCandidates,
      filter: {
        view: "priority",
        clanTag: "#PYLQ",
        types: ["improves"],
        minimumViolations: 2,
      },
    });
    expect(combined.candidates.map((candidate) => candidate.playerName)).toEqual([
      "RR Improver Violator",
    ]);
  });

  it("ranks deterministically by filler, violations, inactivity, unlinked, then improvement-only", () => {
    const result = filterAndSortCompoReplacementCandidates({
      candidates: [
        makeFilterCandidate({ playerTag: "#P000012", playerName: "Zulu", improves: true }),
        makeFilterCandidate({ playerTag: "#P000011", playerName: "Alpha", unlinked: true }),
        makeFilterCandidate({ playerTag: "#P000010", playerName: "Bravo", inactive: true }),
        makeFilterCandidate({ playerTag: "#P000009", playerName: "Charlie", violationCount30d: 2 }),
        makeFilterCandidate({ playerTag: "#P000008", playerName: "Delta", filler: true }),
      ],
      filter: { view: "all" },
    });
    expect(result.candidates.map((candidate) => candidate.playerName)).toEqual([
      "Delta",
      "Charlie",
      "Bravo",
      "Alpha",
      "Zulu",
    ]);
  });

  it("orders composition-only candidates by their gain, never ahead of a leadership signal", () => {
    const result = filterAndSortCompoReplacementCandidates({
      candidates: [
        makeFilterCandidate({ playerTag: "#P000001", playerName: "Alpha", improves: true, gain: 0.1 }),
        makeFilterCandidate({ playerTag: "#P000002", playerName: "Zulu", improves: true, gain: 0.4 }),
        makeFilterCandidate({ playerTag: "#P000003", playerName: "Idle", inactive: true }),
      ],
      filter: { view: "all" },
    });
    expect(result.candidates.map((candidate) => candidate.playerName)).toEqual(["Idle", "Zulu", "Alpha"]);
  });
});
