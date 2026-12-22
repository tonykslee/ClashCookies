import { describe, expect, it } from "vitest";
import {
  analyzeRaidWeekendDistricts,
  buildRaidHistoryHitRows,
  buildRaidLootAverage,
  type RaidHitEvidence,
  type RaidMemberEvidence,
} from "../src/services/RaidReviewAnalysis";

const START = new Date("2026-12-11T07:00:00.000Z");
const END = new Date("2026-12-14T07:00:00.000Z");
const AFTER = new Date("2026-12-14T08:00:00.000Z");

function hit(overrides: Partial<RaidHitEvidence> & { attackOrder: number; attackerTag: string }): RaidHitEvidence {
  return {
    sourceClanTag: "CLAN1",
    raidSeasonStartTime: START,
    defenderTag: "DEF1",
    defenderName: "Defenders",
    districtName: "Wizard Valley",
    attackerName: overrides.attackerTag,
    destructionPercent: 50,
    stars: 1,
    districtFinalAttackCount: null,
    districtFinalDestructionPercent: null,
    districtFinalStars: null,
    observedAt: AFTER,
    evidenceFinal: true,
    ...overrides,
  };
}

/** Builds an ordered district from [attacker, destruction%] pairs, final stats consistent. */
function district(name: string, pairs: Array<[string, number]>, defender = "DEF1"): RaidHitEvidence[] {
  const last = pairs[pairs.length - 1]![1];
  return pairs.map(([attackerTag, pct], index) =>
    hit({
      districtName: name,
      defenderTag: defender,
      attackOrder: index + 1,
      attackerTag,
      destructionPercent: pct,
      stars: pct >= 100 ? 3 : pct >= 50 ? 1 : 0,
      districtFinalAttackCount: pairs.length,
      districtFinalDestructionPercent: last,
      districtFinalStars: last >= 100 ? 3 : 1,
    }),
  );
}

function member(overrides: Partial<RaidMemberEvidence> & { playerTag: string }): RaidMemberEvidence {
  return {
    sourceClanTag: "CLAN1",
    raidSeasonStartTime: START,
    raidSeasonEndTime: END,
    playerName: overrides.playerTag,
    attacksUsed: 6,
    attackLimit: 5,
    bonusAttackLimit: 1,
    capitalResourcesLooted: 1000,
    observedAt: AFTER,
    evidenceFinal: true,
    ...overrides,
  };
}

const analyze = (hits: RaidHitEvidence[], members: RaidMemberEvidence[] = []) =>
  analyzeRaidWeekendDistricts({ hits, members });

const partial = (rows: RaidHitEvidence[]) => rows.map((row) => ({ ...row, evidenceFinal: false }));

describe("raid review: attack allowance boundaries", () => {
  it("passes a normal district cleared on attack 3", () => {
    const r = analyze(district("Wizard Valley", [["A", 40], ["B", 80], ["C", 100]]));
    expect(r.overruns).toHaveLength(0);
  });

  it("flags a normal district cleared on attack 4", () => {
    const r = analyze(district("Wizard Valley", [["A", 30], ["B", 50], ["C", 70], ["D", 100]]));
    expect(r.overruns).toHaveLength(1);
    expect(r.overruns[0]).toMatchObject({ cleared: true });
    expect(r.overruns[0]!.finishedBy?.tag).toBe("D");
    expect(r.overruns[0]!.crossedBy?.tag).toBe("D");
  });

  it("flags a normal district still uncleared after 3 attacks but not after 2", () => {
    expect(analyze(district("Wizard Valley", [["A", 30], ["B", 60], ["C", 90]])).overruns).toHaveLength(1);
    expect(analyze(district("Wizard Valley", [["A", 30], ["B", 60]])).overruns).toHaveLength(0);
  });

  it("passes Capital Peak cleared on attack 4 and flags attack 5", () => {
    const ok = analyze(district("Capital Peak", [["A", 20], ["B", 40], ["C", 70], ["D", 100]]));
    expect(ok.overruns).toHaveLength(0);
    const bad = analyze(district("Capital Peak", [["A", 20], ["B", 40], ["C", 70], ["D", 90], ["E", 100]]));
    expect(bad.overruns).toHaveLength(1);
    expect(bad.overruns[0]!.state.allowance).toBe(4);
  });

  it("does not flag Capital Peak uncleared after only 3 attacks", () => {
    expect(analyze(district("Capital Peak", [["A", 20], ["B", 40], ["C", 70]])).overruns).toHaveLength(0);
  });
});

describe("raid review: solo versus shared overruns", () => {
  it("pins a solo overrun on the only attacker", () => {
    const r = analyze(district("Wizard Valley", [["A", 20], ["A", 40], ["A", 60], ["A", 100]]));
    expect(r.overruns[0]).toMatchObject({ kind: "solo" });
    expect(r.overruns[0]!.responsible?.tag).toBe("A");
  });

  it("does not attribute a shared overrun to one player", () => {
    const r = analyze(district("Wizard Valley", [["A", 20], ["B", 40], ["A", 60], ["C", 100]]));
    expect(r.overruns[0]).toMatchObject({ kind: "shared", responsible: null });
    expect(r.overruns[0]!.finishedBy?.tag).toBe("C");
    expect(r.overruns[0]!.state.attackers.map((a) => a.tag).sort()).toEqual(["A", "B", "C"]);
  });
});

describe("raid review: unfinished districts", () => {
  it("reports a district the opener left that nobody took over once the weekend ended", () => {
    const r = analyze(district("Golem Quarry", [["A", 45]]), [member({ playerTag: "A", attacksUsed: 6, attackLimit: 5, bonusAttackLimit: 1 })]);
    expect(r.unfinished).toHaveLength(1);
    expect(r.unfinished[0]).toMatchObject({ status: "left_unfinished" });
    expect(r.unfinished[0]!.opener).toMatchObject({ tag: "A", attacks: 1, lastDestructionPercent: 45 });
    expect(r.unfinished[0]!.openerAttackAllowance).toEqual({
      known: true,
      used: 6,
      limit: 6,
      asOf: "weekend_end",
      capturedAt: AFTER,
    });
  });

  it("keeps the outcome unknown for a partial last snapshot even after the weekend clock ended", () => {
    // observedAt is after END, but the payload was not an ended-season payload.
    const r = analyze(partial(district("Golem Quarry", [["A", 45]])));
    expect(r.unfinished[0]!.status).toBe("outcome_unknown");
    expect(r.unfinished[0]!.state.final).toBe(false);
    expect(r.unfinished[0]!.state.lastObservedAt).toEqual(AFTER);
  });

  it("does not call a partial takeover that is still uncleared final", () => {
    const r = analyze(partial(district("Golem Quarry", [["A", 45], ["B", 70]])));
    expect(r.unfinished[0]!.status).toBe("outcome_unknown");
  });

  it("still treats a clearing hit in a partial capture as a proven clear", () => {
    const r = analyze(partial(district("Golem Quarry", [["A", 45], ["B", 100]])));
    expect(r.unfinished[0]!.status).toBe("taken_over_cleared");
  });

  it("lets a later final clear supersede the partial snapshot, including a shifted attack order", () => {
    const early = partial(district("Golem Quarry", [["A", 45]]));
    const finalRows = district("Golem Quarry", [["B", 20], ["A", 45], ["C", 100]]).map((row) => ({
      ...row,
      observedAt: new Date(AFTER.getTime() + 60_000),
    }));
    const r = analyze([...early, ...finalRows]);
    expect(r.unknown).toHaveLength(0);
    expect(r.districtsAnalyzed).toBe(1);
    expect(r.unfinished[0]).toMatchObject({ status: "taken_over_cleared" });
    expect(r.unfinished[0]!.opener.tag).toBe("B");
    expect(r.unfinished[0]!.state.final).toBe(true);
  });

  it("does not let a stale partial replay captured later beat final evidence", () => {
    const finalRows = district("Golem Quarry", [["A", 45], ["B", 100]]);
    const replay = partial(district("Golem Quarry", [["A", 45]])).map((row) => ({
      ...row,
      observedAt: new Date(AFTER.getTime() + 86_400_000),
    }));
    const r = analyze([...finalRows, ...replay]);
    expect(r.unfinished[0]!.state.attacks).toHaveLength(2);
    expect(r.unfinished[0]!.state.final).toBe(true);
  });

  it("treats a takeover that clears the district as a handoff", () => {
    const r = analyze(district("Golem Quarry", [["A", 45], ["B", 100]]));
    expect(r.unfinished[0]).toMatchObject({ status: "taken_over_cleared" });
    expect(r.unfinished[0]!.takers.map((t) => t.tag)).toEqual(["B"]);
  });

  it("reports a takeover that still left the district uncleared", () => {
    const r = analyze(district("Golem Quarry", [["A", 45], ["B", 70]]));
    expect(r.unfinished[0]!.status).toBe("taken_over_not_cleared");
  });

  it("does not list a district the opener cleared themselves", () => {
    expect(analyze(district("Golem Quarry", [["A", 60], ["A", 100]])).unfinished).toHaveLength(0);
  });

  it("keeps opener attacks remaining unknown without a member record", () => {
    const r = analyze(district("Golem Quarry", [["A", 45]]));
    expect(r.unfinished[0]!.openerAttackAllowance).toEqual({ known: false });
  });

  it("labels opener attack totals as of capture when they are not final", () => {
    const capturedAt = new Date("2026-12-13T10:00:00.000Z");
    const r = analyze(district("Golem Quarry", [["A", 45]]), [
      member({ playerTag: "A", attacksUsed: 4, attackLimit: 5, bonusAttackLimit: 1, evidenceFinal: false, observedAt: capturedAt }),
    ]);
    expect(r.unfinished[0]!.openerAttackAllowance).toEqual({
      known: true,
      used: 4,
      limit: 6,
      asOf: "capture",
      capturedAt,
    });
  });
});

describe("raid review: incomplete evidence stays unknown", () => {
  it("does not judge a district with a gap in the attack order", () => {
    const rows = district("Wizard Valley", [["A", 30], ["B", 60], ["C", 100]]);
    rows[1]!.attackOrder = 3;
    rows[2]!.attackOrder = 4;
    const r = analyze(rows);
    expect(r.overruns).toHaveLength(0);
    expect(r.unfinished).toHaveLength(0);
    expect(r.unknown).toHaveLength(1);
    expect(r.unknown[0]!.issues).toContain("order_unproven");
  });

  it("does not judge when stored hits disagree with the district attack count", () => {
    const rows = district("Wizard Valley", [["A", 30], ["B", 60]]);
    rows.forEach((row) => (row.districtFinalAttackCount = 4));
    expect(analyze(rows).unknown[0]!.issues).toContain("attack_count_mismatch");
  });

  it("does not judge when hit percentages are missing or go backwards", () => {
    const rows = district("Wizard Valley", [["A", 60], ["B", 30]]);
    expect(analyze(rows).unknown).toHaveLength(1);
    const missing = district("Wizard Valley", [["A", 60]]);
    missing[0]!.destructionPercent = null;
    expect(analyze(missing).unknown).toHaveLength(1);
  });

  it("collapses repeated imports of the same hit", () => {
    const rows = district("Wizard Valley", [["A", 30], ["B", 100]]);
    const repeat = rows.map((row) => ({ ...row, sourceClanTag: "#CLAN1", observedAt: new Date(AFTER.getTime() + 1000) }));
    const r = analyze([...rows, ...repeat]);
    expect(r.unknown).toHaveLength(0);
    expect(r.districtsAnalyzed).toBe(1);
    expect(r.unfinished[0]!.state.attacks).toHaveLength(2);
  });

  it("reports a cleared district without a clearing hit as not attributable", () => {
    const rows = district("Wizard Valley", [["A", 30], ["B", 60]]);
    rows.forEach((row) => {
      row.districtFinalDestructionPercent = 100;
      row.districtFinalStars = 3;
    });
    const r = analyze(rows);
    expect(r.overruns).toHaveLength(0);
    expect(r.unfinished[0]!.status).toBe("taken_over_cleared");
    expect(r.unfinished[0]!.state.clearedOnAttack).toBeNull();
  });
});

describe("raid history hit rows", () => {
  it("dedupes repeat imports and orders newest weekend first", () => {
    const older = hit({ attackOrder: 1, attackerTag: "A", raidSeasonStartTime: new Date("2026-12-04T07:00:00.000Z") });
    const newer = hit({ attackOrder: 1, attackerTag: "A" });
    const rows = buildRaidHistoryHitRows([older, newer, { ...newer, sourceClanTag: "#CLAN1" }]);
    expect(rows).toHaveLength(2);
    expect(rows[0]!.raidSeasonStartTime).toEqual(START);
  });
});

const NOW = new Date("2026-12-21T12:00:00.000Z");
const week = (n: number) => new Date(START.getTime() - n * 7 * 24 * 60 * 60 * 1000);
const weekEnd = (n: number) => new Date(week(n).getTime() + 3 * 24 * 60 * 60 * 1000);

function lootRow(n: number, playerTag: string, loot: number | null, clan = "CLAN1"): RaidMemberEvidence {
  return member({
    playerTag,
    sourceClanTag: clan,
    raidSeasonStartTime: week(n),
    raidSeasonEndTime: weekEnd(n),
    capitalResourcesLooted: loot,
    observedAt: new Date(weekEnd(n).getTime() + 3600_000),
    evidenceFinal: true,
  });
}

describe("raid loot average", () => {
  it("combines alts across clans within a weekend before averaging", () => {
    const members = [
      lootRow(0, "MAIN", 10000, "CLAN1"),
      lootRow(0, "ALT", 4000, "CLAN2"),
      lootRow(1, "MAIN", 8000, "CLAN1"),
    ];
    const result = buildRaidLootAverage({ hits: [], members, now: NOW });
    expect(result.denominator).toBe(2);
    // (10000 + 4000 + 8000) / 2 weekends, not / 3 accounts
    expect(result.average).toBe(11000);
  });

  it("does not count skipped weekends as zero", () => {
    const members = [lootRow(0, "MAIN", 6000), lootRow(2, "MAIN", 10000)];
    const result = buildRaidLootAverage({ hits: [], members, now: NOW });
    expect(result.denominator).toBe(2);
    expect(result.average).toBe(8000);
  });

  it("ignores roster rows with no attacks and no loot", () => {
    const idle = member({ playerTag: "MAIN", raidSeasonStartTime: week(1), raidSeasonEndTime: weekEnd(1), attacksUsed: 0, capitalResourcesLooted: 0 });
    const result = buildRaidLootAverage({ hits: [], members: [lootRow(0, "MAIN", 5000), idle], now: NOW });
    expect(result.denominator).toBe(1);
  });

  it("counts a participating weekend with a genuine zero loot as zero", () => {
    const zero = member({ playerTag: "MAIN", raidSeasonStartTime: week(1), raidSeasonEndTime: weekEnd(1), attacksUsed: 2, capitalResourcesLooted: 0, observedAt: new Date(weekEnd(1).getTime() + 1000) });
    const result = buildRaidLootAverage({ hits: [], members: [lootRow(0, "MAIN", 6000), zero], now: NOW });
    expect(result.denominator).toBe(2);
    expect(result.average).toBe(3000);
  });

  it("separates missing loot evidence from zero and excludes it from the denominator", () => {
    const hits = [hit({ attackOrder: 1, attackerTag: "MAIN", raidSeasonStartTime: week(1) })];
    const result = buildRaidLootAverage({ hits, members: [lootRow(0, "MAIN", 6000)], now: NOW });
    expect(result.windowSize).toBe(2);
    expect(result.denominator).toBe(1);
    expect(result.average).toBe(6000);
    expect(result.excluded.map((w) => w.status)).toEqual(["missing"]);
    expect(result.excluded[0]!.totalLooted).toBeNull();
  });

  it("excludes a weekend where only some participating accounts have loot", () => {
    const hits = [hit({ attackOrder: 1, attackerTag: "ALT", raidSeasonStartTime: week(0), sourceClanTag: "CLAN2" })];
    const result = buildRaidLootAverage({ hits, members: [lootRow(0, "MAIN", 6000)], now: NOW });
    expect(result.weekends[0]!.status).toBe("partial");
    expect(result.average).toBeNull();
  });

  it("excludes loot that was not captured from an ended-season payload, even if captured after the clock end", () => {
    const early = member({ playerTag: "MAIN", raidSeasonStartTime: week(0), raidSeasonEndTime: weekEnd(0), evidenceFinal: false, observedAt: new Date(weekEnd(0).getTime() + 3600_000) });
    const result = buildRaidLootAverage({ hits: [], members: [early], now: NOW });
    expect(result.weekends[0]!.status).toBe("partial");
    expect(result.average).toBeNull();
  });

  it("uses only the last 4 completed participated weekends and skips unfinished ones", () => {
    const members = [0, 1, 2, 3, 4].map((n) => lootRow(n, "MAIN", 1000 * (n + 1)));
    const current = lootRow(-1, "MAIN", 99999);
    current.observedAt = new Date("2026-12-19T12:00:00.000Z");
    const result = buildRaidLootAverage({
      hits: [],
      members: [...members, current],
      now: new Date("2026-12-19T12:00:00.000Z"),
    });
    expect(result.windowSize).toBe(4);
    expect(result.denominator).toBe(4);
    expect(result.average).toBe(2500);
  });

  it("prefers final loot over a later partial replay", () => {
    const final = lootRow(0, "MAIN", 5000);
    const replay = { ...final, evidenceFinal: false, capitalResourcesLooted: 1200, observedAt: new Date(final.observedAt.getTime() + 86_400_000) };
    const result = buildRaidLootAverage({ hits: [], members: [replay, final], now: NOW });
    expect(result.average).toBe(5000);
    expect(result.weekends[0]!.final).toBe(true);
  });

  it("does not double count repeat imports of one member", () => {
    const first = lootRow(0, "MAIN", 5000);
    const repeat = { ...first, sourceClanTag: "#CLAN1", observedAt: new Date(first.observedAt.getTime() + 1000) };
    const result = buildRaidLootAverage({ hits: [], members: [first, repeat], now: NOW });
    expect(result.average).toBe(5000);
  });

  it("reports an empty window with no participation", () => {
    const result = buildRaidLootAverage({ hits: [], members: [], now: NOW });
    expect(result).toMatchObject({ average: null, denominator: 0, windowSize: 0 });
  });
});
