import { describe, expect, it } from "vitest";
import { buildCompoActualCompletionInput } from "../src/helper/compoActualCompletionInput";
import {
  createCompoRosterCompletionPlanner,
  type CompoCompletionInput,
  type CompoCompletionResult,
} from "../src/helper/compoRosterCompletion";
import { createCompoWeightScheme } from "../src/helper/compoWeightScheme";
import type { CompoActualStateClanContext } from "../src/services/CompoActualStateService";
import { referencePopulation, seededRandom, syntheticRoster, syntheticRosters } from "./helpers/compoCompletionFixture";

const references = syntheticRosters(120, 7);
const planner = createCompoRosterCompletionPlanner(referencePopulation(references));
const roster = syntheticRoster(seededRandom(99)).map((weight, index) => ({ playerTag: `#P${index}`, weight }));

function clan(members: CompoCompletionInput["members"], extra: Partial<CompoCompletionInput> = {}): CompoCompletionInput {
  return { clanTag: "#MINE", membership: "confirmed", members, ...extra };
}

function planned(result: CompoCompletionResult) {
  if (result.status !== "PLANNED") throw new Error(`expected a plan, got ${result.reason}`);
  return result;
}

const reasonOf = (result: CompoCompletionResult) => (result.status === "UNKNOWN" ? result.reason : null);

describe("incomplete roster", () => {
  const members = roster.slice(0, 42);
  const result = planned(planner.plan(clan(members)));
  const [scenario] = result.scenarios;

  it("fills exactly the vacancies and never removes a member", () => {
    expect(result.facts).toMatchObject({ memberCount: 42, vacancyCount: 8 });
    expect(result.scenarios.map((entry) => entry.kind)).toEqual(["confirmed_only"]);
    expect(result.replacements).toEqual([]);
    expect(scenario!.plans.length).toBeGreaterThan(0);
    for (const plan of scenario!.plans) {
      expect(plan.recruitWeights).toHaveLength(8);
      expect(plan.recruits.reduce((total, recruit) => total + recruit.count, 0)).toBe(8);
      const held = members.reduce((total, member) => total + member.weight, 0);
      expect(plan.totalWeight).toBe(held + plan.recruitWeights.reduce((total, weight) => total + weight, 0));
    }
  });

  it("keeps the current score factual and separate from the hypothetical one", () => {
    expect(result.current).toMatchObject({ status: "UNKNOWN", reason: "roster_incomplete" });
    expect(scenario!.plans[0]!.score).toBeGreaterThan(0);
  });

  it("offers acceptable alternatives with different bucket mixes, best first", () => {
    const [best, ...alternatives] = scenario!.plans;
    expect(alternatives.length).toBeLessThanOrEqual(3);
    for (const plan of alternatives) expect(plan.score).toBeGreaterThanOrEqual(best!.score * 0.9);
    const mixes = scenario!.plans.map((plan) => plan.recruits.map((r) => `${r.bucket}:${r.count}`).join());
    expect(new Set(mixes).size).toBe(mixes.length);
  });

  it("reports how firmly the acceptable completions agree, firmest first", () => {
    const required = scenario!.priorities.map((priority) => priority.requiredCount);
    expect(required).toEqual([...required].sort((left, right) => right - left));
    for (const priority of scenario!.priorities) {
      expect(priority.requiredCount).toBeLessThanOrEqual(priority.bestCount);
      expect(priority.bestCount).toBeLessThanOrEqual(priority.maxCount);
      expect(priority.minWeight).toBeLessThanOrEqual(priority.maxWeight);
    }
  });

  it("is deterministic whatever order members and references arrive in", () => {
    const reversed = createCompoRosterCompletionPlanner(referencePopulation([...references].reverse()));
    expect(planned(reversed.plan(clan([...members].reverse()))).scenarios).toEqual(result.scenarios);
  });

  it("recomputes as members return and upgrade", () => {
    const recovered = planned(planner.plan(clan(roster.slice(0, 46))));
    expect(recovered.scenarios[0]!.recruitCount).toBe(4);
    const upgraded = planned(planner.plan(clan(members, { assumedWeights: { "#P41": 178_000 } })));
    expect(upgraded.facts.assumedWeightPlayerTags).toEqual(["#P41"]);
    expect(upgraded.scenarios[0]!.plans[0]!.totalWeight).not.toBe(scenario!.plans[0]!.totalWeight);
  });

  it("never seeds from the clan's own reference roster", () => {
    const own = createCompoRosterCompletionPlanner(
      referencePopulation([...references.slice(0, 5), { clanTag: "#MINE", weights: roster.map((m) => m.weight) }]),
    );
    expect(planned(own.plan(clan(members))).scenarios[0]!.plans[0]!.referenceCount).toBe(5);
  });
});

describe("returners", () => {
  const members = roster.slice(0, 40);
  const returners = roster.slice(40, 46);

  it("plans them as a separate scenario and leaves the confirmed-only one unchanged", () => {
    const result = planned(planner.plan(clan(members, { returners })));
    const without = planned(planner.plan(clan(members)));
    expect(result.scenarios[0]).toEqual(without.scenarios[0]);
    expect(result.scenarios[1]).toMatchObject({ kind: "with_returners", recruitCount: 4 });
    expect(result.scenarios[1]!.plans[0]!.returnerPlayerTags).toHaveLength(6);
    expect(result.facts.vacancyCount).toBe(10);
  });

  it("never exceeds capacity when more return than there is room for", () => {
    const many = Array.from({ length: 8 }, (_, index) => ({ playerTag: `#BACK${index}`, weight: 120_000 + index * 8_000 }));
    const result = planned(planner.plan(clan(roster.slice(0, 47), { returners: many })));
    const best = result.scenarios[1]!.plans[0]!;
    expect(best.returnerPlayerTags).toHaveLength(3);
    expect(best.recruitWeights).toEqual([]);
  });

  it("ignores current members and unknown weights", () => {
    const result = planned(planner.plan(clan(members, {
      returners: [members[0]!, { playerTag: "#GONE", weight: null }],
    })));
    expect(result.facts.returnerPlayerTags).toEqual(["#GONE"]);
    expect(result.facts.unusableReturnerPlayerTags).toEqual(["#GONE"]);
    expect(result.scenarios).toHaveLength(1);
  });
});

describe("full roster", () => {
  it("scores it factually and suggests only swaps that raise the score", () => {
    const outlier = roster.map((member, index) => (index >= 20 && index < 24 ? { ...member, weight: 60_000 } : member));
    const result = planned(planner.plan(clan(outlier)));
    expect(result.current).toMatchObject({ status: "SCORED" });
    expect(result.scenarios).toEqual([]);
    expect(result.replacements.length).toBeGreaterThan(0);
    expect(result.replacements.length).toBeLessThanOrEqual(3);
    expect(new Set(result.replacements.map((swap) => swap.removePlayerTag)).size).toBe(result.replacements.length);
    for (const swap of result.replacements) expect(swap.proportionalGain).toBeGreaterThan(0);
  });

  it("returns no change when no single swap helps", () => {
    const identical = createCompoRosterCompletionPlanner(
      referencePopulation(references.map((entry) => ({ clanTag: entry.clanTag, weights: roster.map((m) => m.weight) }))),
    );
    expect(planned(identical.plan(clan(roster))).replacements).toEqual([]);
  });
});

describe("fail closed", () => {
  const members = roster.slice(0, 42);

  it("keeps unknown weights unknown unless an assumption is explicit", () => {
    const unknown = members.map((member, index) => (index === 3 ? { ...member, weight: null } : member));
    const blocked = planner.plan(clan(unknown));
    expect(reasonOf(blocked)).toBe("unknown_weight");
    expect(blocked.facts).toMatchObject({ unknownWeightPlayerTags: ["#P3"], vacancyCount: 8 });
    const assumed = planned(planner.plan(clan(unknown, { assumedWeights: { "#p3": 170_000 } })));
    expect(assumed.facts.assumedWeightPlayerTags).toEqual(["#P3"]);
    expect(assumed.scenarios[0]!.recruitCount).toBe(8);
  });

  it.each(["stale", "partial", "contradictory", "unavailable"] as const)("does not plan a %s member list", (membership) => {
    const result = planner.plan(clan(members, { membership }));
    expect(reasonOf(result)).toBe("membership_unconfirmed");
    expect(result.current).toBeNull();
    expect(result.facts.vacancyCount).toBeNull();
  });

  it("rejects duplicates, over-capacity and unsupported weights", () => {
    expect(reasonOf(planner.plan(clan([...members, { ...members[0]!, playerTag: "p0" }])))).toBe("duplicate_player");
    expect(reasonOf(planner.plan(clan(members, { returners: [roster[45]!, roster[45]!] })))).toBe("duplicate_player");
    expect(reasonOf(planner.plan(clan([...roster, { playerTag: "#EXTRA", weight: 150_000 }])))).toBe("roster_over_capacity");
    expect(reasonOf(planner.plan(clan([{ playerTag: "#HUGE", weight: 250_000 }])))).toBe("unsupported_weight");
  });

  it("refuses unavailable, expired or incompatible references", () => {
    const planWith = (population: Parameters<typeof createCompoRosterCompletionPlanner>[0]) =>
      reasonOf(createCompoRosterCompletionPlanner(population).plan(clan(members)));
    expect(planWith(referencePopulation(references.slice(0, 4)))).toBe("insufficient_reference");
    expect(planWith(referencePopulation(references, { expired: true }))).toBe("reference_expired");
    expect(planWith({ ...referencePopulation(references), schemeFingerprint: "other" })).toBe("reference_scheme_incompatible");
    expect(planWith(referencePopulation([...references, references[0]!]))).toBe("invalid_reference_population");
  });
});

describe("future weight scheme", () => {
  it("recruits and groups by buckets the scheme adds", () => {
    const scheme = createCompoWeightScheme({
      schemeId: "synthetic",
      version: "v1",
      bucketDefinitionVersion: "synthetic-th20",
      bands: [
        { bucket: "TH20", minInclusive: 191_000, maxInclusive: 200_000 },
        { bucket: "TH19", minInclusive: 181_000, maxInclusive: 190_000 },
        { bucket: "REST", minInclusive: 0, maxInclusive: 180_000 },
      ],
    });
    const shifted = syntheticRosters(30, 3).map((entry) => ({
      clanTag: entry.clanTag,
      weights: entry.weights.map((weight) => weight + 20_000),
    }));
    const members = shifted[0]!.weights.slice(10).map((weight, index) => ({ playerTag: `#F${index}`, weight }));
    const result = planned(
      createCompoRosterCompletionPlanner(referencePopulation(shifted.slice(1), { scheme }), { scheme }).plan(clan(members)),
    );
    expect(result.scenarios[0]!.plans[0]!.recruits[0]!.bucket).toBe("TH20");
  });
});

describe("ACTUAL evidence adapter", () => {
  const context = (
    overrides: Partial<CompoActualStateClanContext["base"]> = {},
    source: "member" | "war" = "member",
  ): CompoActualStateClanContext => ({
    clanTag: "#MINE",
    clanName: "Mine",
    shortName: null,
    base: {
      resolvedTotalWeight: 340_000,
      unresolvedWeightCount: source === "war" ? 1 : 0,
      memberCount: 2,
      rosterCoverage: "complete",
      bucketCounts: {
        TH19: 0, TH18: 1, TH17: 1, TH16: 0, TH15: 0, TH14: 0, TH13: 0, TH12: 0, TH11: 0, TH10: 0, TH9: 0, TH8_OR_LOWER: 0,
      },
      ...overrides,
    },
    members: [
      { clanTag: "#MINE", playerTag: "#A", playerName: "a", townHall: 18, resolvedWeight: 175_000, resolvedBucket: "TH18", resolvedWeightSource: "member" },
      { clanTag: "#MINE", playerTag: "#B", playerName: "b", townHall: 17, resolvedWeight: 165_000, resolvedBucket: "TH17", resolvedWeightSource: source },
    ],
  });

  it("passes proven rosters through as confirmed", () => {
    const { input, fallbackWeights } = buildCompoActualCompletionInput(context());
    expect(input).toMatchObject({ clanTag: "#MINE", membership: "confirmed" });
    expect(input.members.map((member) => member.weight)).toEqual([175_000, 165_000]);
    expect(fallbackWeights).toEqual({});
  });

  it("keeps fallback weights unknown and offers them only as assumptions", () => {
    const { input, fallbackWeights } = buildCompoActualCompletionInput(context({}, "war"));
    expect(input.members[1]!.weight).toBeNull();
    expect(fallbackWeights).toEqual({ "#B": 165_000 });
  });

  it("keeps stale coverage and count mismatches unconfirmed", () => {
    expect(buildCompoActualCompletionInput(context({ rosterCoverage: "stale" })).input.membership).toBe("stale");
    expect(buildCompoActualCompletionInput(context({ memberCount: 3 })).input.membership).toBe("contradictory");
  });
});
