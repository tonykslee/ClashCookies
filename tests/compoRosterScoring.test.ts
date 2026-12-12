import { describe, expect, it } from "vitest";
import {
  compoLegacyBucketDistance,
  compoRankDistance,
  COMPO_SIMILAR_CORE_POLICY,
  COMPO_WHOLE_ROSTER_COMPARISON_POLICY,
  createCompoRosterScorer,
  rankCompoRosterSimulations,
  type CompoReferencePopulation,
  type CompoReferenceRoster,
  type CompoRosterScore,
  type CompoScoringMember,
} from "../src/helper/compoRosterScoring";
import {
  COMPO_WEIGHT_SCHEME_V1,
  computeCompoWeightSchemeFingerprint,
  createCompoWeightScheme,
  type CompoWeightScheme,
} from "../src/helper/compoWeightScheme";

/** A plausible heaviest-first roster: 10 top, 30 core and 10 bottom accounts. */
function weights(options: { top?: number; core?: number; bottom?: number } = {}): number[] {
  return [
    ...Array<number>(10).fill(options.top ?? 178_000),
    ...Array<number>(30).fill(options.core ?? 164_000),
    ...Array<number>(10).fill(options.bottom ?? 135_000),
  ];
}

function members(values: readonly number[], prefix = "P"): CompoScoringMember[] {
  return values.map((weight, index) => ({ playerTag: `#${prefix}${index}`, weight }));
}

function population(
  rosters: readonly CompoReferenceRoster[],
  scheme: CompoWeightScheme = COMPO_WEIGHT_SCHEME_V1,
): CompoReferencePopulation {
  return {
    provenance: {
      generationId: "gen-1",
      fenceToken: "2",
      contentFingerprint: "content",
      profileVersion: "native-reference-v3",
      generationPolicyVersion: "native-provisional-v1",
      evaluationAtIso: "2026-12-10T00:00:00.000Z",
      expired: false,
    },
    schemeFingerprint: computeCompoWeightSchemeFingerprint(scheme),
    rosters,
  };
}

/** Reference cores from 160k to 169k in 1k steps. */
const references = Array.from({ length: 10 }, (_, index) => ({
  clanTag: `#REF${index}`,
  weights: weights({ core: 160_000 + index * 1_000 }),
}));

function scored(result: CompoRosterScore) {
  if (result.status !== "SCORED") throw new Error(`expected a score, got ${result.reason}`);
  return result;
}

const reasonOf = (result: CompoRosterScore) => (result.status === "UNKNOWN" ? result.reason : null);

describe("similar-core score", () => {
  it("is deterministic whatever order members and references arrive in", () => {
    const roster = members(weights({ core: 163_000 }));
    const first = createCompoRosterScorer(population(references)).evaluate(roster);
    const second = createCompoRosterScorer(population([...references].reverse())).evaluate([...roster].reverse());
    expect(second).toEqual(first);
    expect(scored(first)).toMatchObject({
      policyId: "similar-core",
      policyVersion: "similar-core-v1-provisional",
      referenceCount: 10,
      reference: { generationId: "gen-1", fenceToken: "2" },
    });
  });

  it("counts references within the similar distance, inclusively", () => {
    const result = scored(createCompoRosterScorer(population(references)).evaluate(members(weights({ core: 155_200 }))));
    // The nearest reference core (160000) is exactly the 4800 limit away; the next is 5800.
    expect(result.similarCount).toBe(1);
    expect(result.similarShare).toBeCloseTo(0.1);
    expect(result.score).toBeGreaterThan(0);
    expect(result.score).toBeLessThan(1);
  });

  it("never compares a clan with itself", () => {
    const scorer = createCompoRosterScorer(population(references), { excludeClanTag: "ref3" });
    const result = scored(scorer.evaluate(members(weights({ core: 163_000 }))));
    expect(result.referenceCount).toBe(9);
    const without = population(references.filter((roster) => roster.clanTag !== "#REF3"));
    expect(createCompoRosterScorer(without).evaluate(members(weights({ core: 163_000 })))).toEqual(result);
  });

  it("uses only ranks 11-40, with total and top-end differences as context", () => {
    const scorer = createCompoRosterScorer(population(references));
    const base = scored(scorer.evaluate(members(weights())));
    const reshaped = scored(scorer.evaluate(members(weights({ top: 189_000, bottom: 20_000 }))));
    expect(reshaped.score).toBe(base.score);
    expect(reshaped.context.topTenMeanDeltaFromMedian).toBe(11_000);
    expect(reshaped.context.totalWeightDeltaFromMedian).toBe(
      reshaped.context.totalWeight - (base.context.totalWeight - base.context.totalWeightDeltaFromMedian),
    );

    const whole = createCompoRosterScorer(population(references), { policy: COMPO_WHOLE_ROSTER_COMPARISON_POLICY });
    expect(scored(whole.evaluate(members(weights({ bottom: 20_000 })))).score).toBeLessThan(
      scored(whole.evaluate(members(weights()))).score,
    );
  });

  it("falls steadily as core weights move away from the references", () => {
    const scorer = createCompoRosterScorer(population(references));
    const scores = [164_500, 170_000, 174_000, 178_000].map(
      (core) => scored(scorer.evaluate(members(weights({ core })))).score,
    );
    expect(scores).toEqual([...scores].sort((left, right) => right - left));
    expect(new Set(scores).size).toBe(4);
  });

  it("is continuous across a bucket boundary where the legacy bucket difference jumps", () => {
    const below = weights({ core: 160_000 });
    const above = weights({ core: 161_000 });
    const scorer = createCompoRosterScorer(population(references));
    const lower = scored(scorer.evaluate(members(below))).score;
    const upper = scored(scorer.evaluate(members(above))).score;
    // No more than the smooth kernel's steepest slope over 1000 weight: there is no step at the bucket edge.
    expect(Math.abs(upper - lower)).toBeLessThanOrEqual((Math.exp(-0.5) * 1_000) / 4_000);
    expect(compoRankDistance(below, above, 11, 40)).toBe(1_000);
    // 30 accounts leave TH16 (penalty 3) for TH17 (penalty 4).
    expect(compoLegacyBucketDistance(below, above)).toBe(30 * 3 + 30 * 4);
    expect(compoLegacyBucketDistance(above, weights({ core: 170_000 }))).toBe(0);
  });
});

describe("unknown evidence", () => {
  const scorer = createCompoRosterScorer(population(references));
  const roster = members(weights());
  const withFirst = (weight: number | null) => [{ playerTag: "#P0", weight }, ...roster.slice(1)];

  it.each([
    ["roster_incomplete", roster.slice(1)],
    ["roster_over_capacity", [...roster, { playerTag: "#EXTRA", weight: 150_000 }]],
    ["duplicate_player", [roster[1]!, ...roster.slice(1)]],
    ["invalid_player_identity", [{ playerTag: " ", weight: 150_000 }, ...roster.slice(1)]],
    ["unknown_weight", withFirst(null)],
    ["unknown_weight", withFirst(0)],
    ["unsupported_weight", withFirst(195_000)],
    ["unsupported_weight", withFirst(55_500)],
    ["unsupported_weight", withFirst(150_000.5)],
  ])("reports %s instead of a score", (reason, input) => {
    const result = scorer.evaluate(input);
    expect(reasonOf(result)).toBe(reason);
    expect(result).not.toHaveProperty("score");
  });

  it("needs a minimum number of references after self-exclusion", () => {
    const five = createCompoRosterScorer(population(references.slice(0, 5)), { excludeClanTag: "#REF0" });
    expect(reasonOf(five.evaluate(roster))).toBe("insufficient_reference");
  });

  it("rejects a policy that does not describe a rank range", () => {
    const invalid = createCompoRosterScorer(population(references), {
      policy: { ...COMPO_SIMILAR_CORE_POLICY, toRank: 51 },
    });
    expect(reasonOf(invalid.evaluate(roster))).toBe("invalid_scoring_policy");
  });
});

describe("malformed reference population", () => {
  const roster = members(weights());
  const broken = (entry: unknown) => population([...references, entry as CompoReferenceRoster]);

  it.each([
    ["a short roster", { clanTag: "#BAD", weights: weights().slice(1) }],
    ["a long roster", { clanTag: "#BAD", weights: [...weights(), 150_000] }],
    ["a NaN weight", { clanTag: "#BAD", weights: [Number.NaN, ...weights().slice(1)] }],
    ["a zero weight", { clanTag: "#BAD", weights: [0, ...weights().slice(1)] }],
    ["an unsupported weight", { clanTag: "#BAD", weights: [195_000, ...weights().slice(1)] }],
    ["a missing weight list", { clanTag: "#BAD" }],
    ["a blank clan", { clanTag: " ", weights: weights() }],
    ["a repeated clan", { clanTag: "ref2", weights: weights() }],
  ])("is UNKNOWN as a whole for %s, never a smaller cohort", (_label, entry) => {
    const result = createCompoRosterScorer(broken(entry)).evaluate(roster);
    expect(reasonOf(result)).toBe("invalid_reference_population");
    expect(result).not.toHaveProperty("score");
  });

  it("is checked even when the bad entry is the excluded clan", () => {
    const scorer = createCompoRosterScorer(broken({ clanTag: "#BAD", weights: [] }), { excludeClanTag: "#BAD" });
    expect(reasonOf(scorer.evaluate(roster))).toBe("invalid_reference_population");
  });
});

describe("weight schemes", () => {
  const future = createCompoWeightScheme({
    schemeId: "fwa-defensive-weight",
    version: "synthetic-th20",
    bucketDefinitionVersion: "synthetic-th20",
    bands: [{ bucket: "TH20", minInclusive: 191_000, maxInclusive: 200_000 }, ...COMPO_WEIGHT_SCHEME_V1.bands],
  });
  const heavy = members(weights({ top: 196_000 }));

  it("will not score against a generation produced under a different scheme", () => {
    const scorer = createCompoRosterScorer(population(references), { scheme: future });
    expect(reasonOf(scorer.evaluate(heavy))).toBe("reference_scheme_incompatible");
    expect(reasonOf(createCompoRosterScorer(population(references, future)).evaluate(members(weights())))).toBe(
      "reference_scheme_incompatible",
    );
  });

  it("classifies from the supplied scheme, so a new range needs no scoring change", () => {
    const scorer = createCompoRosterScorer(population(references, future), { scheme: future });
    expect(scored(scorer.evaluate(heavy)).referenceCount).toBe(10);
  });

  it("withholds the legacy comparison for a scheme without a scoring policy", () => {
    expect(compoLegacyBucketDistance(weights(), weights(), future)).toBeNull();
    expect(compoLegacyBucketDistance(weights({ top: 196_000 }), weights())).toBeNull();
  });
});

describe("simulated changes", () => {
  const scorer = createCompoRosterScorer(population(references));

  it("re-sorts after a replacement, so a new account can push another into the core", () => {
    const session = scorer.forRoster(members(weights({ core: 170_000 })));
    // Replacing a top account with a light one pulls a 170k account up into the top ten.
    const change = { removePlayerTags: ["#P0"], add: [{ playerTag: "#NEW", weight: 100_000 }] };
    const simulation = session.simulate(change);
    const expected = [...weights({ core: 170_000 }).slice(1), 100_000];
    expect(simulation.after).toEqual(scorer.evaluate(members(expected, "Q")));
    expect(simulation.before).toEqual(session.before);
  });

  it("scores an addition that completes a roster without inventing a baseline", () => {
    const session = scorer.forRoster(members(weights().slice(1)));
    const simulation = session.simulate({ add: [{ playerTag: "#NEW", weight: 178_000 }] });
    expect(reasonOf(simulation.before)).toBe("roster_incomplete");
    expect(simulation.after.status).toBe("SCORED");
    expect(simulation.similarCountDelta).toBeNull();
    expect(simulation.proportionalGain).toBeNull();
  });

  it.each([
    [{ removePlayerTags: ["#ABSENT"] }, "invalid_change"],
    [{ removePlayerTags: ["#P0", "#P0"] }, "invalid_change"],
    [{ add: [{ playerTag: "#NEW", weight: 150_000 }] }, "roster_over_capacity"],
    [{ removePlayerTags: ["#P0"], add: [{ playerTag: "#P1", weight: 150_000 }] }, "duplicate_player"],
    [{ removePlayerTags: ["#P0"], add: [{ playerTag: "#NEW", weight: null }] }, "unknown_weight"],
  ])("reports %o as %s", (change, reason) => {
    expect(reasonOf(scorer.forRoster(members(weights())).simulate(change).after)).toBe(reason);
  });

  it("ranks by proportional gain, then resulting score, with unknown results last", () => {
    const heavyCore = scorer.forRoster(members(weights({ core: 176_000 })));
    const nearCore = scorer.forRoster(members(weights({ core: 169_000 })));
    const replace = (session: typeof heavyCore, count: number, weight: number) =>
      session.simulate({
        removePlayerTags: Array.from({ length: count }, (_, index) => `#P${10 + index}`),
        add: Array.from({ length: count }, (_, index) => ({ playerTag: `#NEW${index}`, weight })),
      });
    const entries = [
      { key: "unknown", simulation: heavyCore.simulate({ removePlayerTags: ["#ABSENT"] }) },
      { key: "none", simulation: heavyCore.simulate({}) },
      { key: "completes", simulation: scorer.forRoster(members(weights().slice(1))).simulate({ add: [{ playerTag: "#NEW", weight: 178_000 }] }) },
      { key: "far-clan", simulation: replace(heavyCore, 10, 164_000) },
      { key: "near-clan", simulation: replace(nearCore, 10, 164_000) },
    ];
    const order = rankCompoRosterSimulations(entries).map((entry) => entry.key);
    // The far clan gains proportionally more even though the near clan ends with the higher score.
    expect(order).toEqual(["far-clan", "near-clan", "none", "completes", "unknown"]);
    expect(rankCompoRosterSimulations([...entries].reverse()).map((entry) => entry.key)).toEqual(order);
  });
});
