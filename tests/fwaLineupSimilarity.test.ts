import { describe, expect, it } from "vitest";
import { computeCompoWeightSchemeFingerprint, ACTIVE_COMPO_WEIGHT_SCHEME } from "../src/helper/compoWeightScheme";
import { scoreFwaLineupSimilarity } from "../src/helper/fwaLineupSimilarity";
import { getCompoWarWeightBucket } from "../src/helper/compoWarWeightBuckets";

const asOf = new Date("2026-06-10T12:00:00.000Z");
const bucket = getCompoWarWeightBucket(150000)!;
const population = {
  provenance: {
    generationId: "generation-1", fenceToken: "fence-1", contentFingerprint: "fixture", profileVersion: "fixture",
    generationPolicyVersion: "fixture", evaluationAtIso: "2026-06-09T00:00:00.000Z",
    publishedAtIso: "2026-06-09T00:00:00.000Z", expired: false,
  },
  schemeFingerprint: computeCompoWeightSchemeFingerprint(ACTIVE_COMPO_WEIGHT_SCHEME),
  rosters: Array.from({ length: 6 }, (_, index) => ({ clanTag: `#REF${index}`, weights: Array(50).fill(150000) })),
};

function clan(overrides: Record<string, unknown> = {}) {
  return {
    clanTag: "#OWN",
    clanName: "Own",
    shortName: "OWN",
    base: {
      memberCount: 50,
      unresolvedWeightCount: 0,
      rosterCoverage: "complete",
      bucketCounts: { [bucket]: 50 },
      resolvedTotalWeight: 7_500_000,
    },
    members: Array.from({ length: 50 }, (_, index) => ({
      playerTag: `#P${index + 1}`,
      clanTag: "#OWN",
      playerName: `Player ${index + 1}`,
      townHall: 15,
      resolvedWeight: 150000,
      resolvedBucket: bucket,
      resolvedWeightSource: index < 2 ? (index === 0 ? "current" : "war") : "member",
    })),
    ...overrides,
  } as any;
}

describe("FWA lineup similarity estimates", () => {
  it("counts current and war fallback weights as unknown and records capture provenance", () => {
    const result = scoreFwaLineupSimilarity(clan(), population as any, asOf);
    expect(result).toMatchObject({
      estimated: true,
      missingWeightCount: 2,
      generationId: "generation-1",
      fenceToken: "fence-1",
      capturedAt: asOf.toISOString(),
    });
    expect(result?.conditionalRange).toBeDefined();
  });

  it("keeps an unconfirmed roster unavailable", () => {
    expect(scoreFwaLineupSimilarity(clan({ base: { ...clan().base, rosterCoverage: "stale" } }), population as any, asOf)).toBeNull();
  });

  it("counts vacant positions and unknown weights together", () => {
    const partialMembers = (memberCount: number, unknownWeightCount: number) => Array.from({ length: memberCount }, (_, index) => ({
      playerTag: `#P${index + 1}`,
      clanTag: "#OWN",
      playerName: `Player ${index + 1}`,
      townHall: 15,
      resolvedWeight: index < unknownWeightCount ? null : 150000,
      resolvedBucket: index < unknownWeightCount ? null : bucket,
      resolvedWeightSource: index < unknownWeightCount ? null : "member",
    }));
    const partialClan = (memberCount: number, unknownWeightCount: number) => ({
      ...clan(),
      base: {
        ...clan().base,
        memberCount,
        bucketCounts: { [bucket]: memberCount - unknownWeightCount },
        resolvedTotalWeight: (memberCount - unknownWeightCount) * 150000,
        unresolvedWeightCount: unknownWeightCount,
      },
      members: partialMembers(memberCount, unknownWeightCount),
    });

    expect(scoreFwaLineupSimilarity(partialClan(49, 1), population as any, asOf)).toMatchObject({
      estimated: true, missingWeightCount: 2,
    });
    expect(scoreFwaLineupSimilarity(partialClan(48, 2), population as any, asOf)).toBeNull();
  });
});
