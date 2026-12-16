/**
 * Purpose: the planning rules behind `/compo advice`: health guidelines, the bucket comparison, deduplicated and
 * cumulative replacements and target-band planning. All rosters are invented.
 */
import { describe, expect, it } from "vitest";
import { buildCompoComparisonRows, findCompoReferenceBand } from "../src/helper/compoAdviceComparison";
import { compoHealthLabel, summarizeCompoLeaveOneOutShares } from "../src/helper/compoAdviceHealth";
import {
  compoTypicalBucketWeights,
  createCompoRosterCompletionPlanner,
  COMPO_COMPLETION_POLICY,
} from "../src/helper/compoRosterCompletion";
import {
  COMPO_TARGET_PLAN_LIMITS,
  planCompoTargetBandSteps,
  type CompoTargetBandPlan,
} from "../src/helper/compoTargetBandPlan";
import {
  ACTIVE_COMPO_WEIGHT_SCHEME,
  classifyCompoWeight,
  createCompoWeightScheme,
} from "../src/helper/compoWeightScheme";
import { referencePopulation, seededRandom, syntheticRoster, syntheticRosters } from "./helpers/compoCompletionFixture";

const population = referencePopulation(syntheticRosters(393, 7));
const planner = createCompoRosterCompletionPlanner(population);
const incoming = compoTypicalBucketWeights(
  population.rosters.map((roster) => [...roster.weights]),
  ACTIVE_COMPO_WEIGHT_SCHEME,
);

/** Three near-equal TH19-bucket accounts on top of an otherwise slightly heavy roster. */
const heavyTop = syntheticRoster(seededRandom(5)).map((weight, index) =>
  index < 3 ? 187_000 - index * 1_000 : Math.min(180_000, weight + 3_000),
);
const members = (weights: readonly number[]) => weights.map((weight, index) => ({ playerTag: `#P${index}`, weight }));
const pair = (swap: { removeWeight: number; addBucket: string }) =>
  `${classifyCompoWeight(ACTIVE_COMPO_WEIGHT_SCHEME, swap.removeWeight)}>${swap.addBucket}`;

function planned(weights: readonly number[]) {
  const result = planner.plan({ membership: "confirmed", members: members(weights) });
  if (result.status !== "PLANNED") throw new Error(result.reason);
  return result;
}

describe("health guidelines", () => {
  it.each([
    [0.3, "Strong"],
    [0.299, "Comfortable"],
    [0.17, "Comfortable"],
    [83 / 393, "Comfortable"],
    [0.08, "Caution"],
    [0.079, "Concern"],
    [0, "Concern"],
  ])("labels a similar share of %s", (share, label) => {
    expect(compoHealthLabel(share)).toBe(label);
  });

  it("reports the leave-one-out distribution the labels are read against", () => {
    const shares = summarizeCompoLeaveOneOutShares(population)!;
    expect(shares.rosterCount).toBe(393);
    expect(shares.p10).toBeLessThanOrEqual(shares.p25);
    expect(shares.p25).toBeLessThanOrEqual(shares.median);
    expect(shares.median).toBeLessThanOrEqual(shares.p75);
    expect(summarizeCompoLeaveOneOutShares(referencePopulation(syntheticRosters(3, 1)))).toBeNull();
  });
});

describe("replacement recommendations", () => {
  const result = planned(heavyTop);

  it("lists one single swap per outgoing and incoming bucket", () => {
    const pairs = result.replacements.map(pair);
    expect(new Set(pairs).size).toBe(pairs.length);
  });

  it("reports cumulative steps as the combined roster really scores, never as added-up gains", () => {
    expect(result.replacementSteps.length).toBeGreaterThan(0);
    expect(result.replacementSteps.length).toBeLessThanOrEqual(COMPO_COMPLETION_POLICY.maxReplacementSteps);
    const scorer = planner.scorerFor(null);
    let roster = members(heavyTop);
    let similar = (result.replacementBaseline as { similarCount: number }).similarCount;
    for (const [index, step] of result.replacementSteps.entries()) {
      roster = roster.map((entry) =>
        entry.playerTag === step.removePlayerTag ? { playerTag: `#NEW${index}`, weight: step.addWeight } : entry,
      );
      const combined = scorer.evaluate(roster);
      expect(combined).toMatchObject({ status: "SCORED", similarCount: step.similarCount });
      expect(step.similarCount - similar).toBeGreaterThanOrEqual(
        Math.ceil(393 * COMPO_COMPLETION_POLICY.minStepSimilarShareGain),
      );
      expect(step.totalWeight).toBe(roster.reduce((sum, entry) => sum + entry.weight, 0));
      similar = step.similarCount;
    }
  });

  it("recommends nothing for a roster that is already Strong", () => {
    const strong = planned(syntheticRoster(seededRandom(99)));
    expect((strong.replacementBaseline as { similarShare: number }).similarShare).toBeGreaterThanOrEqual(0.3);
    expect(strong.replacementSteps).toEqual([]);
  });
});

function search(weights: readonly number[], band: { min: number; max: number }, startingRecruits: number[][] = []) {
  const steps = planCompoTargetBandSteps({
    scorer: planner.scorerFor(null),
    band: { weightMinInclusive: band.min, weightMaxInclusive: band.max, estimated: false, targets: {} },
    incoming,
    members: members(weights),
    startingRecruits,
  });
  let step = steps.next();
  while (!step.done) step = steps.next();
  return step.value;
}

function reached(plan: CompoTargetBandPlan) {
  if (plan.status !== "REACHED") throw new Error("not reached");
  return plan;
}

describe("target band planning", () => {
  const total = heavyTop.reduce((sum, weight) => sum + weight, 0);

  it("moves a full roster into a lighter band with bounded replacements", () => {
    const band = { min: total - 250_000, max: total - 150_000 };
    const plan = reached(search(heavyTop, band));
    expect(plan.totalWeight).toBeGreaterThanOrEqual(band.min);
    expect(plan.totalWeight).toBeLessThanOrEqual(band.max);
    expect(plan.replacements.length).toBeGreaterThan(0);
    expect(plan.replacements.length).toBeLessThanOrEqual(COMPO_TARGET_PLAN_LIMITS.maxReplacements);
    expect(plan.weights).toHaveLength(50);
    expect(planner.scorerFor(null).evaluate(members(plan.weights))).toMatchObject({ similarCount: plan.similarCount });
  });

  it("uses recruits alone when the open slots can reach the band", () => {
    const held = heavyTop.slice(0, 44);
    const heavier = held.reduce((sum, weight) => sum + weight, 0) + 6 * 165_000;
    const plan = reached(search(held, { min: heavier - 50_000, max: heavier + 50_000 }, [Array(6).fill(116_000)]));
    expect(plan.replacements).toEqual([]);
    expect(plan.recruitWeights).toHaveLength(6);
  });

  it("says so when no tested plan reaches the band", () => {
    expect(search(heavyTop, { min: 1_000_000, max: 1_100_000 })).toMatchObject({ status: "UNREACHABLE" });
  });
});

describe("bucket comparison", () => {
  const band = population.bands![0]!;

  it("states no difference while a member belongs to no bucket", () => {
    const rows = buildCompoComparisonRows({
      scheme: ACTIVE_COMPO_WEIGHT_SCHEME,
      current: [...heavyTop.slice(0, 49), null],
      projected: null,
      currentVerified: true,
      band,
    });
    expect(rows.every((row) => row.delta === null)).toBe(true);
    expect(rows.reduce((sum, row) => sum + row.current, 0)).toBe(49);
    expect(rows.reduce((sum, row) => sum + (row.reference ?? 0), 0)).toBe(50);
  });

  it("states a difference only for a whole, verified roster or a completed projection", () => {
    const deltas = (current: number[], projected: number[] | null, currentVerified: boolean) =>
      buildCompoComparisonRows({ scheme: ACTIVE_COMPO_WEIGHT_SCHEME, current, projected, currentVerified, band }).map(
        (row) => row.delta,
      );
    expect(deltas(heavyTop.slice(0, 44), null, true).every((delta) => delta === null)).toBe(true);
    expect(deltas(heavyTop, null, false).every((delta) => delta === null)).toBe(true);
    expect(deltas(heavyTop, null, true).every((delta) => delta !== null)).toBe(true);
    expect(deltas(heavyTop.slice(0, 44), heavyTop, false).every((delta) => delta !== null)).toBe(true);
  });

  it("keeps an unsupported target unknown and follows a new scheme's buckets", () => {
    const future = createCompoWeightScheme({
      schemeId: "future",
      version: "future-v2",
      bucketDefinitionVersion: "future-v2",
      bands: [
        { bucket: "TH20", minInclusive: 191_000, maxInclusive: 200_000 },
        { bucket: "TH19", minInclusive: 181_000, maxInclusive: 190_000 },
        { bucket: "TH8_OR_LOWER", minInclusive: 0, maxInclusive: 180_000 },
      ],
      optionalDisplayGroupIds: ["TH20"],
    });
    const rows = buildCompoComparisonRows({
      scheme: future,
      current: [195_000, 185_000, ...Array<number>(48).fill(100_000)],
      projected: null,
      currentVerified: true,
      band: { ...band, targets: { TH19: 1, TH8_OR_LOWER: null } },
    });
    expect(rows).toEqual([
      { label: "TH20", current: 1, projected: null, reference: null, delta: null },
      { label: "TH19", current: 1, projected: null, reference: 1, delta: 0 },
      { label: "TH8_OR_LOWER", current: 48, projected: null, reference: null, delta: null },
    ]);
    expect(findCompoReferenceBand(population.bands!, null)).toBeNull();
    expect(findCompoReferenceBand(population.bands!, 1)).toBeNull();
  });
});
