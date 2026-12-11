import { describe, expect, it } from "vitest";
import {
  buildEpisodes,
  classifyOpponent,
  pairEpisodes,
  type ExactWarRecord,
  type SightingRecord,
} from "../src/services/fwa-feeds/FwaMatchupEvidenceAnalysis";
import {
  buildCoverageReport,
  formatCoverageReport,
} from "../src/services/fwa-feeds/FwaMatchupCoverageReport";
import { parseCoverageReportOptions } from "../src/scripts/reportFwaMatchupCoverage";

const t = (hours: number) => new Date(Date.UTC(2026, 11, 12) + hours * 3_600_000);
let seq = 0;

function sighting(over: Partial<SightingRecord> & { first: number; last?: number }): SightingRecord {
  const { first, last, ...rest } = over as any;
  return {
    id: `s${String(++seq).padStart(4, "0")}`,
    clanTag: "#CLAN1",
    opponentTag: "#PPP1",
    observationId: "obs1",
    previousFetchAt: null,
    firstSeenAt: t(first),
    lastSeenAt: t(last ?? first),
    fetchCount: 1,
    maxGapSeconds: 0,
    sealedAt: null,
    sealReason: null,
    clanInCatalog: true,
    clanCatalogWeightSubmitDate: t(first - 24 * 10),
    opponentInCatalog: true,
    opponentCatalogWeightSubmitDate: null,
    opponentRegistryStatus: "NONE",
    opponentRegistryFirstSeenAt: null,
    ...rest,
  };
}

describe("war episodes", () => {
  it("merges roster changes during one war so they do not inflate counts", () => {
    const rows = [
      sighting({ first: 0, last: 10, observationId: "a", sealReason: "ROSTER_CHANGED", sealedAt: t(12), maxGapSeconds: 18 * 3600 }),
      sighting({ first: 12, last: 30, observationId: "b", sealReason: "ROSTER_CHANGED", sealedAt: t(36) }),
      sighting({ first: 36, last: 40, observationId: "c" }),
    ];
    const episodes = buildEpisodes(rows);
    expect(episodes).toHaveLength(1);
    expect(episodes[0]).toMatchObject({ rosterVersions: 3, fetchCount: 3, open: true, join: "FIRST_FOR_CLAN" });
    expect(episodes[0].firstSeenAt).toEqual(t(0));
  });

  it("does not merge across an uncaptured fetch; it keeps a separate episode flagged as possibly the same war", () => {
    const rows = [
      sighting({ first: 0, last: 10, observationId: "a", sealReason: "UNCAPTURED_FETCH", sealedAt: t(40) }),
      sighting({ first: 40, last: 50, observationId: "b" }),
    ];
    const episodes = buildEpisodes(rows);
    expect(episodes).toHaveLength(2);
    expect(episodes[1].join).toBe("UNCERTAIN_SAME_OPPONENT");
  });

  it("does not merge a roster change that follows a long silence", () => {
    const rows = [
      sighting({ first: 0, last: 10, observationId: "a", sealReason: "ROSTER_CHANGED", sealedAt: t(300) }),
      sighting({ first: 300, last: 310, observationId: "b" }),
    ];
    expect(buildEpisodes(rows)).toHaveLength(2);
  });

  it("treats a fetch that saw no opponent between two identical matchups as proof of two episodes", () => {
    const rows = [
      sighting({ first: 0, last: 10, sealReason: "NO_OPPONENT", sealedAt: t(20) }),
      sighting({ first: 100, last: 110 }),
    ];
    const episodes = buildEpisodes(rows);
    expect(episodes).toHaveLength(2);
    expect(episodes[1].join).toBe("AFTER_OTHER_STATE");
  });

  it("flags interrupted and long-running episodes from recorded gaps", () => {
    const [interrupted] = buildEpisodes([sighting({ first: 0, last: 20, maxGapSeconds: 60 * 3600 })]);
    expect(interrupted.interrupted).toBe(true);
    const [long] = buildEpisodes([sighting({ first: 0, last: 120, maxGapSeconds: 20 * 3600 })]);
    expect(long.longRun).toBe(true);
    expect(long.interrupted).toBe(false);
  });
});

describe("pairing certainty", () => {
  const war = (over: Partial<ExactWarRecord> = {}): ExactWarRecord => ({
    clanTag: "#CLAN1",
    opponentTag: "#PPP1",
    matchType: "FWA",
    warStartTime: t(24),
    warEndTime: t(48),
    ...over,
  });
  const episodesOf = (rows: SightingRecord[]) => buildEpisodes(rows);

  it("labels a reciprocal pair provisional and keeps one-sided evidence one-sided", () => {
    const rows = [
      sighting({ clanTag: "#CLAN1", opponentTag: "#PPP1", first: 0, last: 10 }),
      sighting({ clanTag: "#PPP1", opponentTag: "#CLAN1", first: 5, last: 12 }),
      sighting({ clanTag: "#CLAN3", opponentTag: "#PPP9", first: 0, last: 10 }),
    ];
    const byClan = Object.fromEntries(pairEpisodes(episodesOf(rows), []).map((entry) => [entry.episode.clanTag, entry.certainty]));
    expect(byClan).toEqual({ "#CLAN1": "PAIRED_PROVISIONAL", "#PPP1": "PAIRED_PROVISIONAL", "#CLAN3": "ONE_SIDED" });
  });

  it("is exact only with a single matching war in our history and no competing episode", () => {
    const rows = [sighting({ first: 0, last: 30 })];
    expect(pairEpisodes(episodesOf(rows), [war()])[0].certainty).toBe("EXACT");
    expect(pairEpisodes(episodesOf(rows), [war(), war({ warStartTime: t(30) })])[0].certainty).toBe("AMBIGUOUS");
    const competing = [
      sighting({ first: 0, last: 10, sealReason: "NO_OPPONENT", sealedAt: t(11) }),
      sighting({ first: 20, last: 30 }),
    ];
    expect(pairEpisodes(episodesOf(competing), [war()]).every((entry) => entry.certainty !== "EXACT")).toBe(true);
  });

  it("excludes interrupted, long and multi-candidate episodes from pairing tests", () => {
    const interrupted = pairEpisodes(episodesOf([sighting({ first: 0, last: 10, maxGapSeconds: 100 * 3600 })]), []);
    expect(interrupted[0]).toMatchObject({ certainty: "AMBIGUOUS", reason: "interrupted_collection" });
    const rows = [
      sighting({ clanTag: "#CLAN1", opponentTag: "#PPP1", first: 0, last: 5 }),
      sighting({ clanTag: "#PPP1", opponentTag: "#CLAN1", first: 2, last: 5, sealReason: "OPPONENT_CHANGED", sealedAt: t(6) }),
      sighting({ clanTag: "#PPP1", opponentTag: "#CLAN1", first: 6, last: 9, sealReason: "NO_OPPONENT", sealedAt: t(10) }),
    ];
    const first = pairEpisodes(episodesOf(rows), []).find((entry) => entry.episode.clanTag === "#CLAN1")!;
    expect(first.certainty).toBe("AMBIGUOUS");
  });
});

describe("opponent classification provenance", () => {
  const base = { opponentInCatalog: false, opponentRegistryStatus: "NONE", firstSeenAt: t(0) };
  it("keeps catalog, registry-at-capture, registered-later, recorded war type and unknown apart", () => {
    expect(classifyOpponent({ first: { ...base, opponentInCatalog: true }, registryNow: null, exactWar: null })).toBe("FWA");
    expect(classifyOpponent({ first: { ...base, opponentInCatalog: true, opponentRegistryStatus: "ACTIVE" }, registryNow: null, exactWar: null })).toBe("FWA_AND_REGISTERED");
    expect(classifyOpponent({ first: { ...base, opponentRegistryStatus: "ACTIVE" }, registryNow: null, exactWar: null })).toBe("BLACKLIST_REGISTERED_AT_CAPTURE");
    expect(classifyOpponent({ first: base, registryNow: { active: true, firstSeenAt: t(100) }, exactWar: null })).toBe("BLACKLIST_REGISTERED_LATER");
    expect(classifyOpponent({ first: base, registryNow: null, exactWar: { matchType: "BL" } })).toBe("RECORDED_BL_WAR");
    expect(classifyOpponent({ first: base, registryNow: null, exactWar: { matchType: "MM" } })).toBe("RECORDED_MISMATCH_WAR");
    expect(classifyOpponent({ first: base, registryNow: null, exactWar: null })).toBe("UNCLASSIFIED");
  });
});

describe("coverage report", () => {
  it("counts episodes rather than roster-change sightings, reports uncertainty and prints no tags", () => {
    const rows = [
      sighting({ first: 1, last: 10, observationId: "a", sealReason: "ROSTER_CHANGED", sealedAt: t(12), previousFetchAt: t(-17) }),
      sighting({ first: 12, last: 20, observationId: "b" }),
      sighting({ clanTag: "#CLAN2", opponentTag: "#PPP7", opponentInCatalog: false, first: 2, last: 3, clanCatalogWeightSubmitDate: null }),
    ];
    const report = buildCoverageReport({
      generatedAt: t(48),
      windowDays: 14,
      sightings: rows,
      wars: [],
      registryNow: new Map(),
      catalogClanCount: 4,
    });
    expect(report).toMatchObject({
      sightings: 3,
      episodes: 2,
      rosterChangeSightingsAbsorbed: 1,
      episodesWithRosterChanges: 1,
      clansWithSightings: 2,
      catalogCoverageShare: 50,
      nonCatalogOpponentEpisodes: 1,
      clanWeightAgeUnknown: 1,
    });
    expect(report.appearanceWindowHours.n).toBe(1);
    expect(report.firstSightingsWithoutPreviousFetch).toBe(2);
    const text = formatCoverageReport(report);
    expect(text).not.toMatch(/#CLAN|#PPP/);
    expect(text).toContain("episodes=2");
  });

  it("parses bounded options and rejects unknown ones", () => {
    expect(parseCoverageReportOptions(["--days", "30", "--json"])).toMatchObject({ days: 30, json: true });
    expect(() => parseCoverageReportOptions(["--days", "0"])).toThrow();
    expect(() => parseCoverageReportOptions(["--write"])).toThrow(/unknown option/);
  });
});
