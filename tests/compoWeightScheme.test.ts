import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  ACTIVE_COMPO_WEIGHT_SCHEME,
  COMPO_WEIGHT_SCHEME_REGISTRY,
  COMPO_WEIGHT_SCHEME_V1,
  classifyCompoWeight,
  computeCompoWeightSchemeFingerprint,
  createCompoWeightScheme,
  deriveNativeBucketRegistry,
  deriveSchemeDisplayColumns,
  evaluateCompoGenerationEligibility,
  resolveCompoWeightSchemeByFingerprint,
  validateCompoWeightScheme,
} from "../src/helper/compoWeightScheme";
import {
  deriveNativeProvisionalCompositionProfile,
  getCompoLegacyReferenceBucketCount,
  isNativeReferenceProfile,
  NATIVE_PROVISIONAL_COMPOSITION_PROFILE,
  NATIVE_PROVISIONAL_POLICY_V1,
  resolveLegacyProfileTargets,
  type NativeProvisionalPolicy,
} from "../src/helper/compoCalculationProfile";
import { COMPO_WAR_WEIGHT_BANDS, getCompoWarWeightBucket, getCompoWarDisplayBucket } from "../src/helper/compoWarWeightBuckets";
import {
  EMPTY_COMPO_WAR_BUCKET_COUNTS,
  EMPTY_COMPO_WAR_DISPLAY_BUCKET_COUNTS,
} from "../src/helper/compoWarBucketCounts";
import {
  buildNativeCompoProjectionReferences,
  calculateNativeCompoComparison,
  getNativeCompoDisplayDeltas,
  readNativeCompoProjectionReferenceCount,
  resolveNativeCompositionInterpretation,
} from "../src/helper/nativeCompoComparison";
import {
  computeNativeReferenceBucketDefinitionFingerprint,
  NATIVE_REFERENCE_BUCKET_REGISTRY,
} from "../src/helper/nativeHeatMapRefCandidate";
import { projectCompoActualStateView } from "../src/helper/compoActualStateView";

/** Fingerprint persisted on production-era generations; the v1 scheme must keep reproducing it. */
const V1_BUCKET_DEFINITION_FINGERPRINT = "96fa5cf0875ae3dc4672a94bf3f1c60bcf8fbec0aa3b1f31d38e7255d4c7f4ba";

/** Synthetic future scheme: two new weight buckets added purely as data. */
const SCHEME_V2 = createCompoWeightScheme({
  schemeId: "fwa-defensive-weight",
  version: "v2-synthetic",
  bucketDefinitionVersion: "compo-war-buckets-v2-synthetic",
  optionalDisplayGroupIds: ["TH21", "TH20", "TH19"],
  bands: [
    { bucket: "TH21", minInclusive: 201000, maxInclusive: 210000 },
    { bucket: "TH20", minInclusive: 191000, maxInclusive: 200000 },
    ...COMPO_WEIGHT_SCHEME_V1.bands,
  ],
});

const POLICY_V2: NativeProvisionalPolicy = {
  profileId: "native-provisional-v2-synthetic",
  policyVersion: "native-provisional-v2-synthetic-calculation-1",
  buckets: {
    ...NATIVE_PROVISIONAL_POLICY_V1.buckets,
    TH21: { deviationPenalty: 8, representativeWeight: 205000 },
    TH20: { deviationPenalty: 7, representativeWeight: 195000 },
  },
};

function nativeGeneration(bucketIds: readonly string[], weightScheme: { schemeId: string; version: string }) {
  return {
    status: "CURRENT" as const,
    generationId: "synthetic-generation",
    profileVersion: "native-reference-v2",
    policyVersion: "native-provisional-v1",
    sampleThreshold: 5,
    weightScheme,
    bands: [{ weightMinInclusive: 0, weightMaxInclusive: 100_000_000 }],
    targets: bucketIds.map((bucketId, index) => ({
      bandOrdinal: 0,
      bucketId,
      status: "SUPPORTED" as const,
      // Even split; the remainder lands on the last bucket so every band sums to 50.
      targetCount: Math.floor(50 / bucketIds.length) + (index === bucketIds.length - 1 ? 50 % bucketIds.length : 0),
    })),
  };
}

describe("authoritative weight scheme (v1 parity)", () => {
  it("is the default and reproduces the verified ranges, gaps and ordering", () => {
    expect(ACTIVE_COMPO_WEIGHT_SCHEME).toBe(COMPO_WEIGHT_SCHEME_V1);
    expect(COMPO_WAR_WEIGHT_BANDS.map((band) => [band.bucket, band.minInclusive, band.maxInclusive])).toEqual([
      ["TH19", 181000, 190000], ["TH18", 171000, 180000], ["TH17", 161000, 170000], ["TH16", 151000, 160000],
      ["TH15", 141000, 150000], ["TH14", 131000, 140000], ["TH13", 121000, 130000], ["TH12", 111000, 120000],
      ["TH11", 91000, 110000], ["TH10", 71000, 90000], ["TH9", 56000, 70000], ["TH8_OR_LOWER", 0, 55000],
    ]);
    expect(getCompoWarWeightBucket(190000)).toBe("TH19");
    expect(getCompoWarWeightBucket(181000)).toBe("TH19");
    expect(getCompoWarWeightBucket(0)).toBe("TH8_OR_LOWER");
    expect(getCompoWarDisplayBucket(125000)).toBe("<=TH13");
    expect(getCompoWarDisplayBucket(135000)).toBe("TH14");
  });

  it("keeps unsupported weights UNKNOWN, including the verified range gaps", () => {
    for (const weight of [180500, 55500, 190001, 1_000_000, -1, 1.5, Number.NaN, null]) {
      expect(getCompoWarWeightBucket(weight as number | null)).toBeNull();
    }
    expect(classifyCompoWeight(SCHEME_V2, 190500)).toBeNull();
  });

  it("derives the native registry exactly as the previously hard-coded one", () => {
    expect(NATIVE_REFERENCE_BUCKET_REGISTRY).toEqual([
      { id: "TH19", sourceBuckets: ["TH19"] }, { id: "TH18", sourceBuckets: ["TH18"] },
      { id: "TH17", sourceBuckets: ["TH17"] }, { id: "TH16", sourceBuckets: ["TH16"] },
      { id: "TH15", sourceBuckets: ["TH15"] }, { id: "TH14", sourceBuckets: ["TH14"] },
      { id: "TH13", sourceBuckets: ["TH13"] }, { id: "TH12", sourceBuckets: ["TH12"] },
      { id: "TH11", sourceBuckets: ["TH11"] },
      { id: "TH10_OR_LOWER", sourceBuckets: ["TH10", "TH9", "TH8_OR_LOWER"] },
    ]);
  });

  it("keeps the persisted bucket-definition fingerprint byte-identical", () => {
    expect(computeCompoWeightSchemeFingerprint(COMPO_WEIGHT_SCHEME_V1)).toBe(V1_BUCKET_DEFINITION_FINGERPRINT);
    expect(computeNativeReferenceBucketDefinitionFingerprint()).toBe(V1_BUCKET_DEFINITION_FINGERPRINT);
  });

  it("derives a native calculation profile identical to the previous literal (plus the source marker)", () => {
    const golden = JSON.parse(readFileSync("tests/fixtures/nativeProvisionalProfileV1.golden.json", "utf8"));
    const { referenceSource, ...derived } = JSON.parse(JSON.stringify(NATIVE_PROVISIONAL_COMPOSITION_PROFILE));
    expect(referenceSource).toBe("native-generation");
    expect(derived).toEqual(golden);
    expect(Object.isFrozen(NATIVE_PROVISIONAL_COMPOSITION_PROFILE)).toBe(true);
  });

  it("derives display columns and zeroed counts from the scheme without optional TH19", () => {
    expect(deriveSchemeDisplayColumns(COMPO_WEIGHT_SCHEME_V1).map((column) => [column.id, column.optional])).toEqual([
      ["TH19", true], ["TH18", false], ["TH17", false], ["TH16", false], ["TH15", false], ["TH14", false], ["<=TH13", false],
    ]);
    expect(Object.keys(EMPTY_COMPO_WAR_BUCKET_COUNTS)).toEqual([
      "TH18", "TH17", "TH16", "TH15", "TH14", "TH13", "TH12", "TH11", "TH10", "TH9", "TH8_OR_LOWER",
    ]);
    expect(Object.keys(EMPTY_COMPO_WAR_DISPLAY_BUCKET_COUNTS)).toEqual(["TH18", "TH17", "TH16", "TH15", "TH14", "<=TH13"]);
  });

  it("rejects malformed schemes", () => {
    const base = { schemeId: "s", version: "x", bucketDefinitionVersion: "x" };
    expect(() => createCompoWeightScheme({ ...base, bands: [{ bucket: "A", minInclusive: 10, maxInclusive: 20 }] })).toThrow(/start at 0/);
    expect(() => createCompoWeightScheme({ ...base, bands: [
      { bucket: "A", minInclusive: 5, maxInclusive: 20 }, { bucket: "B", minInclusive: 0, maxInclusive: 10 },
    ] })).toThrow(/overlap/);
    expect(() => createCompoWeightScheme({ ...base, bands: [
      { bucket: "A", minInclusive: 11, maxInclusive: 20, nativeBucketId: "N", displayGroupId: "D" },
      { bucket: "B", minInclusive: 6, maxInclusive: 10, displayGroupId: "D" },
      { bucket: "C", minInclusive: 0, maxInclusive: 5, nativeBucketId: "N", displayGroupId: "D" },
    ] })).toThrow(/not contiguous/);
    expect(validateCompoWeightScheme({ ...COMPO_WEIGHT_SCHEME_V1, optionalDisplayGroupIds: ["TH99"] })).toMatch(/optional display group/);
  });
});

describe("synthetic TH20/TH21 extension through definitions only", () => {
  it("classifies, orders and maps new buckets without consumer-specific logic", () => {
    expect(classifyCompoWeight(SCHEME_V2, 205000)).toBe("TH21");
    expect(classifyCompoWeight(SCHEME_V2, 195000)).toBe("TH20");
    expect(classifyCompoWeight(SCHEME_V2, 185000)).toBe("TH19");
    expect(deriveNativeBucketRegistry(SCHEME_V2).map((bucket) => bucket.id).slice(0, 3)).toEqual(["TH21", "TH20", "TH19"]);
    expect(deriveSchemeDisplayColumns(SCHEME_V2).map((column) => column.id).slice(0, 3)).toEqual(["TH21", "TH20", "TH19"]);
    expect(computeCompoWeightSchemeFingerprint(SCHEME_V2)).not.toBe(V1_BUCKET_DEFINITION_FINGERPRINT);
  });

  it("derives a valid profile whose ordering, penalties and mappings follow the scheme", () => {
    const profile = deriveNativeProvisionalCompositionProfile(SCHEME_V2, POLICY_V2);
    expect(isNativeReferenceProfile(profile)).toBe(true);
    expect(profile.buckets.map((bucket) => bucket.id).slice(0, 3)).toEqual(["TH21", "TH20", "TH19"]);
    expect(profile.factualToCalculationBucket.TH20).toBe("TH20");
    expect(profile.maximumEstimatedWeightBucketId).toBe("TH21");
    expect(profile.referenceDisplayColumns?.[0]?.id).toBe("TH21");
  });

  it("fails closed when a new bucket has no scoring policy", () => {
    expect(() => deriveNativeProvisionalCompositionProfile(SCHEME_V2, NATIVE_PROVISIONAL_POLICY_V1)).toThrow(/missing buckets: TH21, TH20/);
  });

  it("compares a synthetic generation end to end, including display deltas for the new columns", () => {
    const interpretation = resolveNativeCompositionInterpretation(
      nativeGeneration(deriveNativeBucketRegistry(SCHEME_V2).map((bucket) => bucket.id), { schemeId: SCHEME_V2.schemeId, version: SCHEME_V2.version }),
      { schemes: [...COMPO_WEIGHT_SCHEME_REGISTRY, SCHEME_V2], policies: { v1: NATIVE_PROVISIONAL_POLICY_V1, "v2-synthetic": POLICY_V2 } },
    );
    expect(interpretation?.scheme).toBe(SCHEME_V2);
    const native = nativeGeneration(interpretation!.profile.buckets.map((bucket) => bucket.id), { schemeId: SCHEME_V2.schemeId, version: SCHEME_V2.version });
    const comparison = calculateNativeCompoComparison({
      native,
      profile: interpretation!.profile,
      totalWeight: 9_000_000,
      sourceCounts: { TH21: 6, TH20: 3, TH19: 5, TH18: 5, TH17: 5, TH16: 5, TH15: 5, TH14: 5, TH13: 4, TH12: 4, TH11: 4, TH10: 4 },
    });
    expect(comparison.status).toBe("SUPPORTED");
    expect(comparison.deltaByBucket.TH21).toBe(2);
    expect(comparison.deltaByBucket.TH20).toBe(-1);
    const display = getNativeCompoDisplayDeltas(comparison, SCHEME_V2);
    expect(display.TH21).toBe(2);
    expect(display.TH20).toBe(-1);
    expect(Object.keys(display).slice(0, 3)).toEqual(["TH21", "TH20", "TH19"]);
  });

  it("keeps a new bucket UNKNOWN when its target is unsupported", () => {
    const profile = deriveNativeProvisionalCompositionProfile(SCHEME_V2, POLICY_V2);
    const native = nativeGeneration(profile.buckets.map((bucket) => bucket.id), { schemeId: SCHEME_V2.schemeId, version: SCHEME_V2.version });
    const comparison = calculateNativeCompoComparison({
      native: { ...native, targets: native.targets.map((target) => target.bucketId === "TH21" ? { ...target, status: "UNKNOWN" as const, targetCount: null } : target) },
      profile,
      totalWeight: 9_000_000,
      sourceCounts: { TH21: 50 },
    });
    expect(comparison.status).toBe("UNKNOWN");
    expect(comparison.deltaByBucket.TH21).toBeNull();
  });
});

describe("historical generations keep their original interpretation", () => {
  const registryAfterChange = [...COMPO_WEIGHT_SCHEME_REGISTRY, SCHEME_V2];

  it("resolves a v1 generation to v1 even when v2 is active, and flags it as not current", () => {
    const interpretation = resolveCompoWeightSchemeByFingerprint(V1_BUCKET_DEFINITION_FINGERPRINT, registryAfterChange, SCHEME_V2);
    expect(interpretation).toMatchObject({ status: "KNOWN", active: false });
    expect(interpretation.status === "KNOWN" && interpretation.scheme).toBe(COMPO_WEIGHT_SCHEME_V1);
    const v2 = resolveCompoWeightSchemeByFingerprint(computeCompoWeightSchemeFingerprint(SCHEME_V2), registryAfterChange, SCHEME_V2);
    expect(v2).toMatchObject({ status: "KNOWN", active: true });
  });

  it("derives the v1 profile and columns for a v1 generation regardless of the active scheme", () => {
    const native = nativeGeneration(NATIVE_PROVISIONAL_COMPOSITION_PROFILE.buckets.map((bucket) => bucket.id), { schemeId: "fwa-defensive-weight", version: "v1" });
    const interpretation = resolveNativeCompositionInterpretation(native, { schemes: registryAfterChange });
    expect(interpretation?.scheme).toBe(COMPO_WEIGHT_SCHEME_V1);
    expect(interpretation?.profile).toBe(NATIVE_PROVISIONAL_COMPOSITION_PROFILE);
    expect(deriveSchemeDisplayColumns(interpretation!.scheme).map((column) => column.id)).not.toContain("TH20");
  });

  it("keeps unregistered, unscored or absent schemes UNKNOWN", () => {
    expect(resolveCompoWeightSchemeByFingerprint("0".repeat(64)).status).toBe("UNKNOWN");
    expect(resolveCompoWeightSchemeByFingerprint(null).status).toBe("UNKNOWN");
    const buckets = NATIVE_PROVISIONAL_COMPOSITION_PROFILE.buckets.map((bucket) => bucket.id);
    expect(resolveNativeCompositionInterpretation(nativeGeneration(buckets, { schemeId: "fwa-defensive-weight", version: "v9" }))).toBeNull();
    expect(resolveNativeCompositionInterpretation({ ...nativeGeneration(buckets, { schemeId: "x", version: "v1" }), weightScheme: undefined })).toBeNull();
    // Registered scheme without a scoring policy cannot be scored.
    expect(resolveNativeCompositionInterpretation(
      nativeGeneration(buckets, { schemeId: SCHEME_V2.schemeId, version: SCHEME_V2.version }),
      { schemes: registryAfterChange },
    )).toBeNull();
  });

  it("separates historical readability from operational eligibility", () => {
    const historical = evaluateCompoGenerationEligibility({ status: "KNOWN", scheme: COMPO_WEIGHT_SCHEME_V1, active: false });
    expect(historical).toEqual({ readable: true, operationallyEligible: false, reasons: ["weight_scheme_not_active", "operational_activation_not_approved"] });
    const current = evaluateCompoGenerationEligibility({ status: "KNOWN", scheme: COMPO_WEIGHT_SCHEME_V1, active: true });
    expect(current.readable).toBe(true);
    expect(current.operationallyEligible).toBe(false);
    expect(current.reasons).toEqual(["operational_activation_not_approved"]);
    expect(evaluateCompoGenerationEligibility({ status: "UNKNOWN", reason: "weight_scheme_unregistered" }).readable).toBe(false);
  });
});

describe("native targets never fall back to legacy columns or zeros", () => {
  const native = nativeGeneration(NATIVE_PROVISIONAL_COMPOSITION_PROFILE.buckets.map((bucket) => bucket.id), { schemeId: "fwa-defensive-weight", version: "v1" });

  it("adapts bands without fabricating legacy count columns", () => {
    const [reference] = buildNativeCompoProjectionReferences(native);
    expect(reference).not.toHaveProperty("th18Count");
    expect(reference).not.toHaveProperty("contributingClanCount");
    expect(getCompoLegacyReferenceBucketCount(reference!, "TH18")).toBeNull();
    expect(resolveLegacyProfileTargets(reference!).status).toBe("invalid");
    expect(readNativeCompoProjectionReferenceCount(reference!, "TH19")).toBe(5);
    expect(readNativeCompoProjectionReferenceCount(reference!, "NOT_A_BUCKET")).toBeNull();
  });

  it("keeps a native profile UNKNOWN when no native reader is supplied", () => {
    const references = buildNativeCompoProjectionReferences(native);
    const projection = projectCompoActualStateView({
      view: "raw",
      base: {
        clanName: "x", memberCount: 50, missingTo50Count: 0, unresolvedWeightCount: 0, deferredWeightCount: 0,
        resolvedTotalWeight: 8_000_000, bucketCounts: { TH18: 50 } as never, nMissing: 0,
        // intentionally no profileReferenceCountReader
      } as never,
      heatMapRefs: references,
      profile: NATIVE_PROVISIONAL_COMPOSITION_PROFILE,
    });
    expect(projection.targetStatus).not.toBe("supported");
  });
});
