import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/prisma", () => ({ prisma: {} }));

type SchemeModule = typeof import("../src/helper/compoWeightScheme");
type PolicyModule = typeof import("../src/helper/nativeProvisionalPolicyRegistry");

const V1_REF = { schemeId: "fwa-defensive-weight", version: "v1" };
const V2_REF = { schemeId: "fwa-defensive-weight", version: "v2-synthetic" };

/** Load consumers with a synthetic TH20/TH21 active scheme; the policy registry may omit its policy. */
async function load(options: { registerPolicy: boolean }) {
  vi.resetModules();
  const scheme = await vi.importActual<SchemeModule>("../src/helper/compoWeightScheme");
  const policy = await vi.importActual<PolicyModule>("../src/helper/nativeProvisionalPolicyRegistry");
  const v2 = scheme.createCompoWeightScheme({
    schemeId: "fwa-defensive-weight",
    version: "v2-synthetic",
    bucketDefinitionVersion: "compo-war-buckets-v2-synthetic",
    optionalDisplayGroupIds: ["TH21", "TH20", "TH19"],
    bands: [
      { bucket: "TH21", minInclusive: 201000, maxInclusive: 210000 },
      { bucket: "TH20", minInclusive: 191000, maxInclusive: 200000 },
      ...scheme.COMPO_WEIGHT_SCHEME_V1.bands,
    ],
  });
  vi.doMock("../src/helper/compoWeightScheme", () => ({
    ...scheme,
    ACTIVE_COMPO_WEIGHT_SCHEME: v2,
    COMPO_WEIGHT_SCHEME_REGISTRY: [scheme.COMPO_WEIGHT_SCHEME_V1, v2],
  }));
  vi.doMock("../src/helper/nativeProvisionalPolicyRegistry", () => ({
    ...policy,
    NATIVE_PROVISIONAL_POLICY_BY_SCHEME_VERSION: options.registerPolicy
      ? {
          ...policy.NATIVE_PROVISIONAL_POLICY_BY_SCHEME_VERSION,
          "v2-synthetic": {
            profileId: "native-provisional-v2-synthetic",
            policyVersion: "native-provisional-v2-synthetic-calculation-1",
            buckets: {
              ...policy.NATIVE_PROVISIONAL_POLICY_V1.buckets,
              TH21: { deviationPenalty: 8, representativeWeight: 205000 },
              TH20: { deviationPenalty: 7, representativeWeight: 195000 },
            },
          },
        }
      : policy.NATIVE_PROVISIONAL_POLICY_BY_SCHEME_VERSION,
  }));
  return v2;
}

function generation(weightScheme: { schemeId: string; version: string }, bucketIds: readonly string[], supported = true) {
  return {
    status: "CURRENT" as const,
    informationalOnly: true as const,
    reason: null,
    generationId: "gen-1",
    fenceToken: 1n,
    profileVersion: "native-reference-v2",
    policyVersion: "native-provisional-v1",
    sampleThreshold: 5,
    weightScheme: { ...weightScheme, bucketDefinitionVersion: "x", active: false },
    bands: [{ weightMinInclusive: 0, weightMaxInclusive: 100_000_000 }],
    targets: bucketIds.map((bucketId, index) => ({
      bandOrdinal: 0,
      bucketId,
      status: supported ? ("SUPPORTED" as const) : ("UNKNOWN" as const),
      targetCount: supported ? Math.floor(50 / bucketIds.length) + (index === bucketIds.length - 1 ? 50 % bucketIds.length : 0) : null,
      qualifyingClanCount: 5,
      sampleCount: 5,
      reasonCode: supported ? null : "insufficient_support",
    })),
  };
}

const V1_BUCKETS = ["TH19", "TH18", "TH17", "TH16", "TH15", "TH14", "TH13", "TH12", "TH11", "TH10_OR_LOWER"];
const V2_BUCKETS = ["TH21", "TH20", ...V1_BUCKETS];

beforeEach(() => {
  vi.resetModules();
});

describe("scheme/policy resolution is centralized", () => {
  it("does not fail module initialization when the active scheme has no registered policy", async () => {
    const v2 = await load({ registerPolicy: false });
    const profile = await import("../src/helper/compoCalculationProfile");
    const comparison = await import("../src/helper/nativeCompoComparison");
    expect(profile.resolveNativeProvisionalCompositionProfile(v2)).toBeNull();
    expect(comparison.resolveNativeComparisonInterpretation(generation(V2_REF, V2_BUCKETS) as never)).toBeNull();
    // The v1 baseline profile and historical readability are unaffected.
    expect(profile.NATIVE_PROVISIONAL_COMPOSITION_PROFILE.buckets[0]?.id).toBe("TH19");
    expect(comparison.resolveNativeCompositionInterpretation(generation(V1_REF, V1_BUCKETS) as never)?.scheme.version).toBe("v1");
  });

  it("activating a registered scheme and policy needs no consumer change", async () => {
    const v2 = await load({ registerPolicy: true });
    const profile = await import("../src/helper/compoCalculationProfile");
    const comparison = await import("../src/helper/nativeCompoComparison");
    const resolved = profile.resolveNativeProvisionalCompositionProfile(v2);
    expect(resolved?.buckets.map((bucket) => bucket.id).slice(0, 2)).toEqual(["TH21", "TH20"]);
    expect(comparison.resolveNativeComparisonInterpretation(generation(V2_REF, V2_BUCKETS) as never)?.profile).toBe(resolved);
  });
});

describe("WAR consumer wiring", () => {
  it("compares only generations built under the active scheme and renders scheme columns", async () => {
    await load({ registerPolicy: true });
    const war = await import("../src/services/CompoWarStateService");
    const clan = { clanTag: "#A", totalEffectiveWeight: 9_000_000, bucketCounts: { TH21: 6, TH20: 3, TH19: 5, TH18: 5, TH17: 5, TH16: 5, TH15: 5, TH14: 5, TH13: 4, TH12: 4, TH11: 4, TH10: 4 } };

    const v2 = war.readNativeComparison({ native: generation(V2_REF, V2_BUCKETS) as never, clans: [clan] as never });
    expect(v2?.byClanTag.get("#A")?.status).toBe("SUPPORTED");
    const row = war.appendNativeWarColumns(["Clan", "9", "0", "50", "x"], v2!.byClanTag.get("#A"), true, v2!.scheme);
    expect(row.slice(0, 4)).toEqual(["Clan", "9", "0", "50"]);
    expect(row.slice(4, 6)).toEqual(["2", "-1"]); // TH21, TH20 deltas

    // Historical v1 generation: readable elsewhere, but withheld from comparison with active-scheme counts.
    expect(war.readNativeComparison({ native: generation(V1_REF, V1_BUCKETS) as never, clans: [clan] as never })).toBeNull();
  });

  it("keeps unsupported targets UNKNOWN in the new columns", async () => {
    await load({ registerPolicy: true });
    const war = await import("../src/services/CompoWarStateService");
    const clan = { clanTag: "#A", totalEffectiveWeight: 9_000_000, bucketCounts: { TH21: 6 } };
    const state = war.readNativeComparison({ native: generation(V2_REF, V2_BUCKETS, false) as never, clans: [clan] as never });
    const comparison = state?.byClanTag.get("#A");
    expect(comparison?.status).toBe("UNKNOWN");
    const row = war.appendNativeWarColumns(["Clan", "9", "0", "50"], comparison, true, state!.scheme);
    expect(row.slice(4)).toEqual(Array(9).fill("?"));
  });
});

describe("heatmapref display keeps historical generations readable", () => {
  it("shows a v1 generation with its own columns while a TH20/TH21 scheme is active", async () => {
    await load({ registerPolicy: true });
    const display = await import("../src/services/HeatMapRefDisplayService");
    const v1 = display.buildNativeReferenceDisplayForTest(generation(V1_REF, V1_BUCKETS) as never);
    expect(v1.rows[0]).toEqual(["Band", "TH19", "TH18", "TH17", "TH16", "TH15", "TH14", "TH13", "TH12", "TH11", "TH10 or lower", "Clans"]);
    const v2 = display.buildNativeReferenceDisplayForTest(generation(V2_REF, V2_BUCKETS) as never);
    expect(v2.rows[0]?.slice(0, 3)).toEqual(["Band", "TH21", "TH20"]);
  });

  it("renders a readable generation of a scheme with no scoring policy using scheme columns, and UNKNOWN for unregistered schemes", async () => {
    await load({ registerPolicy: false });
    const display = await import("../src/services/HeatMapRefDisplayService");
    expect(display.buildNativeReferenceDisplayForTest(generation(V2_REF, V2_BUCKETS) as never).rows[0]?.slice(0, 3)).toEqual(["Band", "TH21", "TH20"]);
    expect(display.buildNativeReferenceDisplayForTest(generation({ ...V1_REF, version: "v9" }, V1_BUCKETS) as never).rows).toEqual([]);
  });
});
