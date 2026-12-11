import { describe, expect, it } from "vitest";
import {
  EMPTY_COMPO_WAR_BUCKET_COUNTS,
  type CompoWarBucketCounts,
} from "../src/helper/compoWarBucketCounts";
import type { CompoWarWeightBucket } from "../src/helper/compoWarWeightBuckets";
import { createCompoCalculationProfile } from "../src/helper/compoCalculationProfile";
import { buildCompoFillPlanForTest } from "../src/services/CompoFillPlanner";

function makeCounts(
  overrides: Partial<Record<CompoWarWeightBucket, number>> = {},
): CompoWarBucketCounts {
  return {
    ...EMPTY_COMPO_WAR_BUCKET_COUNTS,
    ...overrides,
  };
}

function makeClan(input: {
  clanTag: string;
  clanName: string;
  shortName?: string | null;
  memberCount: number;
  currentBucketCounts: Partial<Record<CompoWarWeightBucket, number>>;
  targetBucketCounts: Partial<Record<CompoWarWeightBucket, number>>;
}) {
  return {
    clanTag: input.clanTag,
    clanName: input.clanName,
    shortName: input.shortName ?? null,
    memberCount: input.memberCount,
    currentBucketCounts: makeCounts(input.currentBucketCounts),
    targetBucketCounts: makeCounts(input.targetBucketCounts),
    targetEvidence: "validated" as const,
    targetSupportsTh19: false,
  };
}

function makeFiller(input: {
  playerTag: string;
  playerName: string;
  resolvedWeight: number | null;
  currentClanTag?: string | null;
  currentClanName?: string | null;
  clanState?: "known" | "no_clan" | "unknown";
}) {
  return {
    playerTag: input.playerTag,
    playerName: input.playerName,
    resolvedWeight: input.resolvedWeight,
    currentClanTag: input.currentClanTag ?? null,
    currentClanName: input.currentClanName ?? null,
    clanState: input.clanState ?? "no_clan",
  };
}

function makeSyntheticFillProfile() {
  const factual = ["TH18", "TH17", "TH16", "TH15", "TH14", "TH13", "TH12", "TH11", "TH10", "TH9", "TH8_OR_LOWER"];
  return createCompoCalculationProfile({
    profileId: "test-only-fill-th19",
    policyVersion: "test-only-fill-1",
    buckets: [
      { id: "future", order: 0, sourceBucketIds: ["TH19"], displayLabel: "Future", deviationPenalty: 2, actionPriority: 0, representativeWeight: { kind: "fixed", value: 190000 } },
      { id: "legacy", order: 1, sourceBucketIds: factual, displayLabel: "Legacy", deviationPenalty: 1, actionPriority: 1, representativeWeight: { kind: "fixed", value: 150000 } },
    ],
    unsupportedFactualBucketIds: [],
    factualToCalculationBucket: Object.fromEntries([
      ["TH19", "future"],
      ...factual.map((bucket) => [bucket, "legacy"]),
    ]),
    targetMappings: [
      { calculationBucketId: "future", referenceBucketIds: ["TH18"] },
      { calculationBucketId: "legacy", referenceBucketIds: ["TH17"] },
    ],
    compatibility: {
      plannerBucketByCalculationBucket: { future: "TH19", legacy: "TH18" },
      displayBucketByCalculationBucket: { future: "TH19", legacy: "TH18" },
    },
    maximumEstimatedWeightBucketId: "future",
  });
}

describe("buildCompoFillPlan", () => {
  it("treats fillers outside tracked clans as available and returns unused external fillers when no slot remains", () => {
    const result = buildCompoFillPlanForTest({
      trackedClans: [
        makeClan({
          clanTag: "#AAA111",
          clanName: "Alpha",
          memberCount: 49,
          currentBucketCounts: { TH15: 1, TH14: 48 },
          targetBucketCounts: { TH15: 2, TH14: 48 },
        }),
      ],
      fillers: [
        makeFiller({
          playerTag: "#P1",
          playerName: "External One",
          resolvedWeight: 145000,
        }),
        makeFiller({
          playerTag: "#P2",
          playerName: "External Two",
          resolvedWeight: 155000,
        }),
      ],
    });

    expect(result.destinationPlans).toHaveLength(1);
    expect(result.destinationPlans[0].plannedMoves).toHaveLength(1);
    expect(result.destinationPlans[0].plannedMoves[0]?.filler.currentClanTag).toBeNull();
    expect(result.destinationPlans[0].plannedMoves[0]?.matchedBucket).toBe("TH15");
    expect(result.unusedAvailableFillers).toHaveLength(1);
    expect(result.unusedAvailableFillers[0]?.playerTag).toBe("#P2");
    expect(result.unavailableFillers).toHaveLength(0);
    expect(result.excludedFillers).toHaveLength(0);
    expect(result.remainingUnfilledClanSlots).toHaveLength(0);
  });

  it("allows tracked fillers with surplus and updates source and destination counts in memory", () => {
    const result = buildCompoFillPlanForTest({
      trackedClans: [
        makeClan({
          clanTag: "#DST",
          clanName: "Destination",
          memberCount: 49,
          currentBucketCounts: { TH15: 1, TH14: 48 },
          targetBucketCounts: { TH15: 2, TH14: 48 },
        }),
        makeClan({
          clanTag: "#SRC",
          clanName: "Source",
          memberCount: 51,
          currentBucketCounts: { TH15: 2, TH14: 49 },
          targetBucketCounts: { TH15: 1, TH14: 49 },
        }),
      ],
      fillers: [
        makeFiller({
          playerTag: "#TRACKED",
          playerName: "Tracked Filler",
          resolvedWeight: 145000,
          currentClanTag: "#SRC",
          currentClanName: "Source",
        }),
      ],
    });

    const move = result.destinationPlans[0]?.plannedMoves[0];
    expect(move).toBeDefined();
    expect(move?.destinationClanTag).toBe("#DST");
    expect(move?.sourceClanTag).toBe("#SRC");
    expect(move?.sourceMemberCountBefore).toBe(51);
    expect(move?.sourceMemberCountAfter).toBe(50);
    expect(move?.sourceBucketCountsBefore?.TH15).toBe(2);
    expect(move?.sourceBucketCountsAfter?.TH15).toBe(1);
    expect(move?.destinationMemberCountBefore).toBe(49);
    expect(move?.destinationMemberCountAfter).toBe(50);
    expect(move?.destinationBucketCountsBefore?.TH15).toBe(1);
    expect(move?.destinationBucketCountsAfter?.TH15).toBe(2);
    expect(result.unavailableFillers).toHaveLength(0);
  });

  it("excludes missing-weight fillers and rejects tracked fillers without source surplus", () => {
    const result = buildCompoFillPlanForTest({
      trackedClans: [
        makeClan({
          clanTag: "#DST",
          clanName: "Destination",
          memberCount: 49,
          currentBucketCounts: { TH15: 1, TH14: 48 },
          targetBucketCounts: { TH15: 2, TH14: 48 },
        }),
        makeClan({
          clanTag: "#SRC",
          clanName: "Source",
          memberCount: 51,
          currentBucketCounts: { TH15: 1, TH14: 50 },
          targetBucketCounts: { TH15: 1, TH14: 49 },
        }),
      ],
      fillers: [
        makeFiller({
          playerTag: "#BLOCKED",
          playerName: "Blocked",
          resolvedWeight: 145000,
          currentClanTag: "#SRC",
          currentClanName: "Source",
        }),
        makeFiller({
          playerTag: "#MISSING",
          playerName: "Missing Weight",
          resolvedWeight: null,
        }),
        makeFiller({
          playerTag: "#OK",
          playerName: "Okay",
          resolvedWeight: 145000,
        }),
      ],
    });

    expect(result.destinationPlans[0]?.plannedMoves).toHaveLength(1);
    expect(result.destinationPlans[0]?.plannedMoves[0]?.filler.playerTag).toBe("#OK");
    expect(result.unavailableFillers).toHaveLength(1);
    expect(result.unavailableFillers[0]).toMatchObject({
      playerTag: "#BLOCKED",
      reasonCodes: ["source_bucket_deficit"],
    });
    expect(result.excludedFillers).toHaveLength(1);
    expect(result.excludedFillers[0]).toMatchObject({
      playerTag: "#MISSING",
      reasonCodes: ["missing_weight"],
    });
  });

  it("fills the largest member deficit first", () => {
    const result = buildCompoFillPlanForTest({
      trackedClans: [
        makeClan({
          clanTag: "#A",
          clanName: "Alpha",
          memberCount: 47,
          currentBucketCounts: { TH14: 47 },
          targetBucketCounts: { TH16: 1, TH14: 49 },
        }),
        makeClan({
          clanTag: "#B",
          clanName: "Bravo",
          memberCount: 49,
          currentBucketCounts: { TH14: 49 },
          targetBucketCounts: { TH15: 1, TH14: 49 },
        }),
      ],
      fillers: [
        makeFiller({
          playerTag: "#TH14",
          playerName: "TH14 Filler",
          resolvedWeight: 135000,
        }),
        makeFiller({
          playerTag: "#TH16",
          playerName: "TH16 Filler",
          resolvedWeight: 155000,
        }),
      ],
    });

    expect(result.destinationPlans.map((plan) => plan.clanTag)).toEqual(["#A", "#B"]);
    expect(result.destinationPlans[0]?.plannedMoves[0]?.destinationClanTag).toBe("#A");
    expect(result.destinationPlans[0]?.plannedMoves[0]?.matchedBucket).toBe("TH14");
  });

  it("prefers destination bucket deficits over generic open slots", () => {
    const result = buildCompoFillPlanForTest({
      trackedClans: [
        makeClan({
          clanTag: "#C",
          clanName: "Charlie",
          memberCount: 49,
          currentBucketCounts: { TH14: 49 },
          targetBucketCounts: { TH15: 1, TH14: 49 },
        }),
      ],
      fillers: [
        makeFiller({
          playerTag: "#MATCH",
          playerName: "Matching",
          resolvedWeight: 145000,
        }),
        makeFiller({
          playerTag: "#GENERIC",
          playerName: "Generic",
          resolvedWeight: 155000,
        }),
      ],
    });

    expect(result.destinationPlans[0]?.plannedMoves[0]?.filler.playerTag).toBe("#MATCH");
    expect(result.destinationPlans[0]?.plannedMoves[0]?.matchedBucket).toBe("TH15");
    expect(result.unusedAvailableFillers.map((filler) => filler.playerTag)).toEqual([
      "#GENERIC",
    ]);
    expect(result.remainingUnfilledClanSlots).toHaveLength(0);
  });

  it("never recommends the same filler twice and returns remaining open slots when there are not enough valid fillers", () => {
    const result = buildCompoFillPlanForTest({
      trackedClans: [
        makeClan({
          clanTag: "#A",
          clanName: "Alpha",
          memberCount: 48,
          currentBucketCounts: { TH14: 48 },
          targetBucketCounts: { TH15: 2, TH14: 48 },
        }),
        makeClan({
          clanTag: "#B",
          clanName: "Bravo",
          memberCount: 49,
          currentBucketCounts: { TH14: 49 },
          targetBucketCounts: { TH15: 1, TH14: 49 },
        }),
      ],
      fillers: [
        makeFiller({
          playerTag: "#ONE",
          playerName: "Only One",
          resolvedWeight: 145000,
        }),
      ],
    });

    const totalMoves = result.destinationPlans.reduce(
      (sum, plan) => sum + plan.plannedMoves.length,
      0,
    );
    expect(totalMoves).toBe(1);
    expect(result.destinationPlans[0]?.plannedMoves[0]?.filler.playerTag).toBe("#ONE");
    expect(result.remainingUnfilledClanSlots).toHaveLength(2);
    expect(result.remainingUnfilledClanSlots.map((slot) => slot.clanTag)).toEqual([
      "#A",
      "#B",
    ]);
  });

  it("accounts for the actual bucket on a nonmatching fallback while preserving null metadata", () => {
    const result = buildCompoFillPlanForTest({
      trackedClans: [
        makeClan({
          clanTag: "#DST",
          clanName: "Destination",
          memberCount: 49,
          currentBucketCounts: { TH14: 49 },
          targetBucketCounts: { TH15: 1, TH14: 49 },
        }),
      ],
      fillers: [
        makeFiller({
          playerTag: "#FALLBACK",
          playerName: "Fallback",
          resolvedWeight: 135000,
        }),
      ],
    });

    const move = result.destinationPlans[0]?.plannedMoves[0];
    expect(move?.matchedBucket).toBeNull();
    expect(move?.destinationMemberCountBefore).toBe(49);
    expect(move?.destinationMemberCountAfter).toBe(50);
    expect(move?.destinationBucketCountsBefore.TH14).toBe(49);
    expect(move?.destinationBucketCountsAfter.TH14).toBe(50);
    expect(move?.destinationBucketCountsAfter.TH15).toBe(0);
  });

  it("conserves tracked-source bucket and member deltas for fallback moves", () => {
    const result = buildCompoFillPlanForTest({
      trackedClans: [
        makeClan({
          clanTag: "#DST",
          clanName: "Destination",
          memberCount: 49,
          currentBucketCounts: { TH14: 49 },
          targetBucketCounts: { TH15: 1, TH14: 49 },
        }),
        makeClan({
          clanTag: "#SRC",
          clanName: "Source",
          memberCount: 51,
          currentBucketCounts: { TH15: 1, TH14: 50 },
          targetBucketCounts: { TH15: 1, TH14: 49 },
        }),
      ],
      fillers: [
        makeFiller({
          playerTag: "#TRACKED-FALLBACK",
          playerName: "Tracked Fallback",
          resolvedWeight: 135000,
          currentClanTag: "#SRC",
          currentClanName: "Source",
        }),
      ],
    });

    const move = result.destinationPlans[0]?.plannedMoves[0];
    expect(move?.matchedBucket).toBeNull();
    expect(move?.sourceMemberCountBefore).toBe(51);
    expect(move?.sourceMemberCountAfter).toBe(50);
    expect(move?.sourceBucketCountsBefore?.TH14).toBe(50);
    expect(move?.sourceBucketCountsAfter?.TH14).toBe(49);
    expect(move?.destinationBucketCountsAfter.TH14).toBe(50);
  });

  it("replays sequential matched and fallback snapshots without shared mutable state", () => {
    const result = buildCompoFillPlanForTest({
      trackedClans: [
        makeClan({
          clanTag: "#DST",
          clanName: "Destination",
          memberCount: 48,
          currentBucketCounts: { TH14: 48 },
          targetBucketCounts: { TH15: 1, TH14: 49 },
        }),
      ],
      fillers: [
        makeFiller({ playerTag: "#MATCH", playerName: "Match", resolvedWeight: 145000 }),
        makeFiller({ playerTag: "#FALLBACK", playerName: "Fallback", resolvedWeight: 155000 }),
      ],
    });

    const moves = result.destinationPlans[0]?.plannedMoves ?? [];
    expect(moves).toHaveLength(2);
    expect(moves[0]?.matchedBucket).toBe("TH15");
    expect(moves[1]?.matchedBucket).toBeNull();
    expect(moves[0]?.destinationBucketCountsAfter.TH15).toBe(1);
    expect(moves[1]?.destinationBucketCountsBefore.TH15).toBe(1);
    expect(moves[1]?.destinationBucketCountsAfter.TH16).toBe(1);
    expect(moves[0]?.destinationBucketCountsAfter).not.toBe(
      moves[1]?.destinationBucketCountsBefore,
    );
  });

  it("withholds TH19 and malformed weights from legacy targets", () => {
    const result = buildCompoFillPlanForTest({
      trackedClans: [
        makeClan({
          clanTag: "#LEGACY",
          clanName: "Legacy",
          memberCount: 49,
          currentBucketCounts: { TH18: 49 },
          targetBucketCounts: { TH18: 50 },
        }),
      ],
      fillers: [
        makeFiller({ playerTag: "#TH19", playerName: "TH19", resolvedWeight: 181000 }),
        makeFiller({ playerTag: "#FRACTION", playerName: "Fraction", resolvedWeight: 181000.5 }),
        makeFiller({ playerTag: "#GAP", playerName: "Gap", resolvedWeight: 180500 }),
        makeFiller({ playerTag: "#HIGH", playerName: "High", resolvedWeight: 190001 }),
      ],
    });

    expect(result.destinationPlans[0]?.plannedMoves).toHaveLength(0);
    expect(result.remainingUnfilledClanSlots[0]?.remainingSlots).toBe(1);
    expect(result.unusedAvailableFillers.map((filler) => filler.playerTag)).toEqual(["#TH19"]);
    expect(result.excludedFillers.map((filler) => filler.playerTag)).toEqual([
      "#FRACTION",
      "#GAP",
      "#HIGH",
    ]);
  });

  it("fails closed for unavailable targets and omitted tracked source context", () => {
    const result = buildCompoFillPlanForTest({
      trackedClanTags: ["#MISSING-SOURCE", "#UNKNOWN-TARGET"],
      trackedClans: [
        {
          ...makeClan({
            clanTag: "#UNKNOWN-TARGET",
            clanName: "Unknown Target",
            memberCount: 49,
            currentBucketCounts: { TH14: 49 },
            targetBucketCounts: null as any,
          }),
          targetBucketCounts: null,
          targetEvidence: "unavailable",
        },
      ],
      fillers: [
        makeFiller({
          playerTag: "#TRACKED",
          playerName: "Tracked",
          resolvedWeight: 135000,
          currentClanTag: "#MISSING-SOURCE",
          currentClanName: "Missing Source",
        }),
      ],
    });

    expect(result.destinationPlans).toHaveLength(0);
    expect(result.remainingUnfilledClanSlots).toMatchObject([
      { clanTag: "#UNKNOWN-TARGET", remainingSlots: 1, targetMemberCount: 50 },
    ]);
    expect(result.unavailableFillers[0]).toMatchObject({
      playerTag: "#TRACKED",
      reasonCodes: ["source_context_unavailable"],
    });
  });

  it("uses synthetic profile order and totals for supported TH19 filler planning", () => {
    const profile = makeSyntheticFillProfile();
    const result = buildCompoFillPlanForTest({
      profile,
      trackedClans: [{
        clanTag: "#SYNTHETIC",
        clanName: "Synthetic",
        memberCount: 0,
        currentBucketCounts: makeCounts({ TH19: 0 }),
        targetBucketCounts: makeCounts({ TH19: 25, TH18: 25 }),
        targetEvidence: "validated",
      }],
      fillers: [
        makeFiller({ playerTag: "#TH19A", playerName: "Future A", resolvedWeight: 181000 }),
        makeFiller({ playerTag: "#TH18A", playerName: "Legacy A", resolvedWeight: 171000 }),
      ],
    });
    expect(result.destinationPlans[0]).toMatchObject({ targetMemberCount: 50, remainingSlots: 48 });
    expect(result.destinationPlans[0]?.plannedMoves.map((move) => move.matchedBucket)).toEqual(["TH19", "TH18"]);
    expect(result.destinationPlans[0]?.plannedMoves[1]?.destinationMemberCountBefore).toBe(1);
    expect(result.destinationPlans[0]?.plannedMoves[1]?.destinationBucketCountsBefore.TH19).toBe(1);
    expect(result.destinationPlans[0]?.plannedMoves[1]?.destinationBucketCountsAfter.TH19).toBe(1);
  });

  it.each([
    { label: "negative", currentBucketCounts: { TH14: -1, TH13: 50 }, memberCount: 49 },
    { label: "fractional", currentBucketCounts: { TH14: 0.5, TH13: 49.5 }, memberCount: 50 },
    { label: "unsupported positive", currentBucketCounts: { TH19: 1, TH13: 49 }, memberCount: 50 },
    { label: "inconsistent member total", currentBucketCounts: { TH14: 1, TH13: 48 }, memberCount: 50 },
  ])("withholds destination moves for $label current evidence", (input) => {
    const result = buildCompoFillPlanForTest({
      trackedClans: [makeClan({
        clanTag: "#INVALID",
        clanName: "Invalid",
        memberCount: input.memberCount,
        currentBucketCounts: input.currentBucketCounts,
        targetBucketCounts: { TH14: 2, TH13: 48 },
      })],
      fillers: [makeFiller({ playerTag: "#FILL", playerName: "Fill", resolvedWeight: 135000 })],
    });
    expect(result.destinationPlans).toHaveLength(0);
    expect(result.remainingUnfilledClanSlots[0]).toMatchObject({ clanTag: "#INVALID" });
  });

  it("withholds tracked-source surplus when the source current evidence is invalid", () => {
    const result = buildCompoFillPlanForTest({
      trackedClans: [
        makeClan({
          clanTag: "#DEST",
          clanName: "Destination",
          memberCount: 49,
          currentBucketCounts: { TH14: 1, TH13: 48 },
          targetBucketCounts: { TH14: 2, TH13: 48 },
        }),
        makeClan({
          clanTag: "#SOURCE",
          clanName: "Source",
          memberCount: 50,
          currentBucketCounts: { TH14: -1, TH13: 51 },
          targetBucketCounts: { TH14: 0, TH13: 50 },
        }),
      ],
      fillers: [makeFiller({
        playerTag: "#TRACKED",
        playerName: "Tracked",
        resolvedWeight: 135000,
        currentClanTag: "#SOURCE",
        currentClanName: "Source",
        clanState: "known",
      })],
    });
    expect(result.destinationPlans[0]?.plannedMoves).toHaveLength(0);
    expect(result.unavailableFillers[0]?.reasonCodes).toContain("source_current_evidence_unavailable");
  });
});

describe("buildCompoFillPlan: alliance-wide allocation (#2164 planner defects)", () => {
  const moves = (result: ReturnType<typeof buildCompoFillPlanForTest>) =>
    result.destinationPlans.flatMap((plan) => plan.plannedMoves);

  it("defect 1: a full clan's surplus can fill another clan when the vacancy it leaves is backfilled", () => {
    const result = buildCompoFillPlanForTest({
      trackedClans: [
        // Full, with 10 TH17s above target and 10 TH14s short.
        makeClan({ clanTag: "#FULL", clanName: "Full", memberCount: 50, currentBucketCounts: { TH17: 20, TH14: 30 }, targetBucketCounts: { TH17: 10, TH14: 40 } }),
        makeClan({ clanTag: "#SHORT", clanName: "Short", memberCount: 48, currentBucketCounts: { TH17: 10, TH14: 38 }, targetBucketCounts: { TH17: 12, TH14: 38 } }),
      ],
      fillers: [
        makeFiller({ playerTag: "#T1", playerName: "Surplus One", resolvedWeight: 165000, currentClanTag: "#FULL", currentClanName: "Full", clanState: "known" }),
        makeFiller({ playerTag: "#T2", playerName: "Surplus Two", resolvedWeight: 165000, currentClanTag: "#FULL", currentClanName: "Full", clanState: "known" }),
        makeFiller({ playerTag: "#U1", playerName: "Outside One", resolvedWeight: 135000 }),
        makeFiller({ playerTag: "#U2", playerName: "Outside Two", resolvedWeight: 135000 }),
      ],
    });
    const planned = moves(result);
    // Both TH17s reach the short clan; the full clan is backfilled with the two TH14s it lacks; nothing is left open.
    expect(planned.filter((m) => m.destinationClanTag === "#SHORT").map((m) => m.filler.playerTag).sort()).toEqual(["#T1", "#T2"]);
    expect(planned.filter((m) => m.destinationClanTag === "#FULL").map((m) => m.filler.playerTag).sort()).toEqual(["#U1", "#U2"]);
    expect(result.remainingUnfilledClanSlots).toEqual([]);
    expect(new Set(planned.map((m) => m.filler.playerTag)).size).toBe(planned.length);
  });

  it("defect 1: without any backfill, a surplus transfer that improves fit is planned and the new open slots are reported", () => {
    const result = buildCompoFillPlanForTest({
      trackedClans: [
        makeClan({ clanTag: "#FULL", clanName: "Full", memberCount: 50, currentBucketCounts: { TH17: 20, TH14: 30 }, targetBucketCounts: { TH17: 10, TH14: 40 } }),
        makeClan({ clanTag: "#SHORT", clanName: "Short", memberCount: 48, currentBucketCounts: { TH17: 10, TH14: 38 }, targetBucketCounts: { TH17: 12, TH14: 38 } }),
      ],
      fillers: [
        makeFiller({ playerTag: "#T1", playerName: "Surplus One", resolvedWeight: 165000, currentClanTag: "#FULL", currentClanName: "Full", clanState: "known" }),
        makeFiller({ playerTag: "#T2", playerName: "Surplus Two", resolvedWeight: 165000, currentClanTag: "#FULL", currentClanName: "Full", clanState: "known" }),
      ],
    });
    expect(moves(result).map((m) => m.destinationClanTag)).toEqual(["#SHORT", "#SHORT"]);
    const open = Object.fromEntries(result.remainingUnfilledClanSlots.map((slot) => [slot.clanTag, slot.remainingSlots]));
    // The vacancies moved, not vanished: the full clan now has two open slots and says so.
    expect(open).toEqual({ "#FULL": 2 });
    expect(result.remainingUnfilledClanSlots[0]).toMatchObject({ currentMemberCount: 48, targetMemberCount: 50 });
  });

  it("does not move a surplus filler when nothing improves", () => {
    const result = buildCompoFillPlanForTest({
      trackedClans: [
        makeClan({ clanTag: "#FULL", clanName: "Full", memberCount: 50, currentBucketCounts: { TH17: 20, TH14: 30 }, targetBucketCounts: { TH17: 10, TH14: 40 } }),
        // Needs a TH14, which the surplus TH17 would not supply.
        makeClan({ clanTag: "#SHORT", clanName: "Short", memberCount: 49, currentBucketCounts: { TH17: 10, TH14: 39 }, targetBucketCounts: { TH17: 10, TH14: 40 } }),
      ],
      fillers: [
        makeFiller({ playerTag: "#T1", playerName: "Surplus", resolvedWeight: 165000, currentClanTag: "#FULL", currentClanName: "Full", clanState: "known" }),
      ],
    });
    expect(moves(result)).toEqual([]);
    expect(result.unavailableFillers[0]).toMatchObject({ playerTag: "#T1", reasonCodes: ["source_member_count_below_target"] });
  });

  it("defect 2: low-end TH12 holders are not a TH13 shortfall because the profile combines them", () => {
    const result = buildCompoFillPlanForTest({
      trackedClans: [
        // Ten low-end slots held by TH12s against a combined <=TH13 target of 10; the only real need is one TH14.
        makeClan({ clanTag: "#LOW", clanName: "Low", memberCount: 49, currentBucketCounts: { TH14: 39, TH12: 10 }, targetBucketCounts: { TH14: 40, TH13: 10 } }),
      ],
      fillers: [
        makeFiller({ playerTag: "#LOWFILL", playerName: "Low Filler", resolvedWeight: 125000 }),
        makeFiller({ playerTag: "#TH14FILL", playerName: "TH14 Filler", resolvedWeight: 135000 }),
      ],
    });
    expect(moves(result).map((m) => m.filler.playerTag)).toEqual(["#TH14FILL"]);
    expect(moves(result)[0].matchedBucket).toBe("TH14");
  });

  it("defect 3: a scarce filler goes to the clan it fits, not to the clan with more open slots", () => {
    const result = buildCompoFillPlanForTest({
      trackedClans: [
        makeClan({ clanTag: "#THREE", clanName: "Three Open", memberCount: 47, currentBucketCounts: { TH15: 47 }, targetBucketCounts: { TH15: 50 } }),
        makeClan({ clanTag: "#ONE", clanName: "One Open", memberCount: 49, currentBucketCounts: { TH15: 49 }, targetBucketCounts: { TH17: 1, TH15: 49 } }),
      ],
      fillers: [makeFiller({ playerTag: "#TH17", playerName: "Only Filler", resolvedWeight: 165000 })],
    });
    expect(moves(result).map((m) => [m.filler.playerTag, m.destinationClanTag])).toEqual([["#TH17", "#ONE"]]);
    expect(result.remainingUnfilledClanSlots.find((slot) => slot.clanTag === "#THREE")?.remainingSlots).toBe(3);
  });

  it("fills vacancies across the alliance before improving fit, using each filler once", () => {
    const result = buildCompoFillPlanForTest({
      trackedClans: [
        makeClan({ clanTag: "#A", clanName: "A", memberCount: 48, currentBucketCounts: { TH15: 48 }, targetBucketCounts: { TH17: 2, TH15: 48 } }),
        makeClan({ clanTag: "#B", clanName: "B", memberCount: 48, currentBucketCounts: { TH15: 48 }, targetBucketCounts: { TH17: 1, TH15: 49 } }),
      ],
      fillers: [
        makeFiller({ playerTag: "#F17", playerName: "Seventeen", resolvedWeight: 165000 }),
        makeFiller({ playerTag: "#F15A", playerName: "Fifteen A", resolvedWeight: 145000 }),
        makeFiller({ playerTag: "#F15B", playerName: "Fifteen B", resolvedWeight: 145000 }),
        makeFiller({ playerTag: "#F15C", playerName: "Fifteen C", resolvedWeight: 145000 }),
      ],
    });
    const planned = moves(result);
    // Four vacancies, four fillers: all filled, no filler twice, and the TH17 goes where it is wanted.
    expect(planned).toHaveLength(4);
    expect(new Set(planned.map((m) => m.filler.playerTag)).size).toBe(4);
    expect(result.remainingUnfilledClanSlots).toEqual([]);
    expect(planned.find((m) => m.filler.playerTag === "#F17")?.matchedBucket).toBe("TH17");
  });

  it("links a transfer to the backfill that covers the slot it opens", () => {
    const result = buildCompoFillPlanForTest({
      trackedClans: [
        makeClan({ clanTag: "#FULL", clanName: "Full", memberCount: 50, currentBucketCounts: { TH17: 20, TH14: 30 }, targetBucketCounts: { TH17: 10, TH14: 40 } }),
        makeClan({ clanTag: "#SHORT", clanName: "Short", memberCount: 49, currentBucketCounts: { TH17: 11, TH14: 38 }, targetBucketCounts: { TH17: 12, TH14: 38 } }),
      ],
      fillers: [
        makeFiller({ playerTag: "#T1", playerName: "Surplus", resolvedWeight: 165000, currentClanTag: "#FULL", currentClanName: "Full", clanState: "known" }),
        makeFiller({ playerTag: "#U1", playerName: "Outside", resolvedWeight: 135000 }),
      ],
    });
    const planned = moves(result).sort((a, b) => a.sequence - b.sequence);
    expect(planned.map((m) => [m.filler.playerTag, m.destinationClanTag, m.coordination?.role])).toEqual([
      ["#T1", "#SHORT", "transfer"],
      ["#U1", "#FULL", "backfill"],
    ]);
    expect(planned[0].coordination?.partnerSequence).toBe(planned[1].sequence);
    expect(planned[1].coordination?.partnerSequence).toBe(planned[0].sequence);
  });
});

describe("buildCompoFillPlan: invariants over generated alliances", () => {
  // Small deterministic generator so failures are reproducible.
  function rng(seed: number) {
    let state = seed >>> 0;
    return () => {
      state = (state * 1664525 + 1013904223) >>> 0;
      return state / 2 ** 32;
    };
  }
  const SOURCE_WEIGHTS = [165000, 155000, 145000, 135000, 125000, 115000];
  const BUCKETS: Record<number, CompoWarWeightBucket> = { 165000: "TH17", 155000: "TH16", 145000: "TH15", 135000: "TH14", 125000: "TH13", 115000: "TH12" };

  it("never reuses a filler, overfills a clan, or leaves a plan inconsistent, and finishes quickly", () => {
    for (let seed = 1; seed <= 25; seed += 1) {
      const next = rng(seed);
      const clanCount = 8 + Math.floor(next() * 8);
      const trackedClans = Array.from({ length: clanCount }, (_, index) => {
        const members = 44 + Math.floor(next() * 7);
        const current: Partial<Record<CompoWarWeightBucket, number>> = {};
        for (let i = 0; i < members; i += 1) {
          const bucket = BUCKETS[SOURCE_WEIGHTS[Math.floor(next() * SOURCE_WEIGHTS.length)]];
          current[bucket] = (current[bucket] ?? 0) + 1;
        }
        const target: Partial<Record<CompoWarWeightBucket, number>> = {};
        for (let i = 0; i < 50; i += 1) {
          const bucket = BUCKETS[SOURCE_WEIGHTS[Math.floor(next() * 5)]];
          const key = bucket === "TH13" || bucket === "TH12" ? "TH13" : bucket;
          target[key] = (target[key] ?? 0) + 1;
        }
        return makeClan({ clanTag: `#C${index}`, clanName: `Clan ${index}`, memberCount: members, currentBucketCounts: current, targetBucketCounts: target });
      });
      const fillers = Array.from({ length: 60 + Math.floor(next() * 120) }, (_, index) => {
        const inClan = next() < 0.35;
        const clan = trackedClans[Math.floor(next() * trackedClans.length)];
        return makeFiller({
          playerTag: `#F${index}`,
          playerName: `Filler ${index}`,
          resolvedWeight: SOURCE_WEIGHTS[Math.floor(next() * SOURCE_WEIGHTS.length)],
          currentClanTag: inClan ? clan.clanTag : null,
          currentClanName: inClan ? clan.clanName : null,
          clanState: inClan ? "known" : "no_clan",
        });
      });
      const started = Date.now();
      const result = buildCompoFillPlanForTest({ trackedClans, fillers });
      expect(Date.now() - started).toBeLessThan(5000);

      const planned = result.destinationPlans.flatMap((plan) => plan.plannedMoves);
      const tags = planned.map((move) => move.filler.playerTag);
      expect(new Set(tags).size).toBe(tags.length);
      for (const plan of result.destinationPlans) {
        const net = (tag: string) =>
          planned.filter((m) => m.destinationClanTag === tag).length - planned.filter((m) => m.sourceClanTag === tag).length;
        const startCount = trackedClans.find((clan) => clan.clanTag === plan.clanTag)!.memberCount;
        expect(startCount + net(plan.clanTag)).toBeLessThanOrEqual(plan.targetMemberCount);
        expect(plan.remainingSlots).toBe(Math.max(0, plan.targetMemberCount - (startCount + net(plan.clanTag))));
      }
      for (const move of planned.filter((m) => m.coordination)) {
        const partner = planned.find((m) => m.sequence === move.coordination!.partnerSequence);
        expect(partner?.coordination?.partnerSequence).toBe(move.sequence);
      }
      const used = new Set(tags);
      expect(result.unusedAvailableFillers.some((f) => used.has(f.playerTag))).toBe(false);
    }
  });
});
