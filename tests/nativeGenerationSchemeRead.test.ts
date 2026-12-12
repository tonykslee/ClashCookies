import { describe, expect, it } from "vitest";
import {
  buildNativeHeatMapReferencePreview,
  NativeHeatMapReferencePublicationService,
  persistedNativeGenerationContentFingerprintForTest,
} from "../src/services/NativeHeatMapReferencePublicationService";
import { generateNativeHeatMapRefCandidate, NATIVE_REFERENCE_BUCKET_REGISTRY } from "../src/helper/nativeHeatMapRefCandidate";
import { HEAT_MAP_REF_SEED_ROWS } from "../src/services/HeatMapRefSeedData";

const eraPolicy = {
  policyId: "fwa-native-current-era",
  policyVersion: "explicit-window-v1",
  eraStartIso: "2026-11-23T00:00:00.000Z",
  eraEndIso: "2026-11-24T02:45:00.000Z",
} as const;

function generationRow(overrides: Record<string, unknown> = {}) {
  const candidate = generateNativeHeatMapRefCandidate({
    sourceRosters: [],
    eraPolicy,
    evaluationAt: eraPolicy.eraEndIso,
    bandDefinitions: HEAT_MAP_REF_SEED_ROWS.map((row) => ({ weightMinInclusive: row.weightMinInclusive, weightMaxInclusive: row.weightMaxInclusive })),
    sampleThreshold: 5,
    bucketRegistry: NATIVE_REFERENCE_BUCKET_REGISTRY,
    sourceCategory: "synthetic_fixture",
    evidenceTrust: "synthetic_untrusted",
  });
  const preview = buildNativeHeatMapReferencePreview(candidate, { requestKey: "scheme-read" });
  const row: Record<string, unknown> = {
    ...preview,
    generationId: "generation-1",
    status: "VERIFIED",
    createdAt: new Date("2026-11-24T03:00:00.000Z"),
    bands: preview.bands.map((band, ordinal) => ({ ordinal, ...band })),
    buckets: preview.buckets.map((bucket, ordinal) => ({ ordinal, ...bucket })),
    ...overrides,
  };
  row.contentFingerprint = persistedNativeGenerationContentFingerprintForTest(row as never);
  return row;
}

function serviceFor(generation: Record<string, unknown>) {
  const tx = {
    nativeHeatMapReferenceHead: {
      findUnique: async () => ({
        generationId: "generation-1",
        generationProfileId: generation.profileId,
        generationPolicyVersion: generation.policyVersion,
        fenceToken: 1n,
      }),
    },
    nativeHeatMapReferenceGeneration: { findUnique: async () => generation },
  };
  return new NativeHeatMapReferencePublicationService({ $transaction: async (fn: (t: unknown) => unknown) => fn(tx) } as never);
}

describe("native generation reads interpret the stored weight scheme", () => {
  it("reads an existing generation with its original scheme and reports it ineligible operationally", async () => {
    const read = await serviceFor(generationRow()).readCurrent();
    expect(read.status).toBe("CURRENT");
    expect(read.weightScheme).toMatchObject({ schemeId: "fwa-defensive-weight", version: "v1", active: true });
    expect(read.eligibility).toEqual({ readable: true, operationallyEligible: false, reasons: ["operational_activation_not_approved"] });
  });

  it("keeps a generation with an unregistered weight definition UNKNOWN instead of guessing", async () => {
    const read = await serviceFor(generationRow({ bucketDefinitionFingerprint: "f".repeat(64) })).readCurrent();
    expect(read.status).toBe("UNKNOWN");
    expect(read.reason).toBe("native_generation_weight_scheme_unknown");
    expect(read.targets).toEqual([]);
    expect(read.eligibility?.readable).toBe(false);
  });

  it("keeps a generation whose stored buckets disagree with its scheme UNKNOWN", async () => {
    const base = generationRow() as { buckets: Array<{ bucketId: string; sourceBucketIds: string[] }> };
    const tampered = generationRow({ buckets: base.buckets.map((bucket, index) => (index === 0 ? { ...bucket, sourceBucketIds: ["TH20"] } : bucket)) });
    const read = await serviceFor(tampered).readCurrent();
    expect(read.status).toBe("UNKNOWN");
    expect(read.reason).toBe("native_generation_bucket_definition_mismatch");
  });
});
