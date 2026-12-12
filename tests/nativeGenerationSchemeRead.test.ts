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

  it("keeps a historical v2 direct-only generation readable with its original bands, identity and targets", async () => {
    const historical = generationRow({ profileVersion: "native-reference-v2" }) as { bands: unknown[]; targets: unknown[] };
    const read = await serviceFor(historical).readCurrent();
    expect(read.status).toBe("CURRENT");
    expect(read.profileVersion).toBe("native-reference-v2");
    expect(read.bands).toHaveLength(historical.bands.length);
    expect(read.bands[0]).toMatchObject({ weightMinInclusive: 0, weightMaxInclusive: 7_200_000 });
    expect(read.targets.every((target) => target.reasonCode !== "estimated_adjacent_band_interpolation")).toBe(true);
  });

  it("reads a v3 generation with a labelled estimated band and keeps unlabelled SUPPORTED targets strict", async () => {
    const base = generationRow({ profileVersion: "native-reference-v3" }) as { targets: Array<Record<string, unknown>> };
    const estimatedTargets = base.targets.map((target, index) => index < 10
      ? { ...target, status: "SUPPORTED", targetCount: index === 0 ? 50 : 0, qualifyingClanCount: 2, sampleCount: 2, reasonCode: "estimated_adjacent_band_interpolation" }
      : target);
    const read = await serviceFor(generationRow({ profileVersion: "native-reference-v3", targets: estimatedTargets })).readCurrent();
    expect(read.status).toBe("CURRENT");
    expect(read.profileVersion).toBe("native-reference-v3");
    expect(read.targets.filter((target) => target.reasonCode === "estimated_adjacent_band_interpolation")).toHaveLength(10);
    // A SUPPORTED target with any other reason code is still an integrity failure.
    const forged = estimatedTargets.map((target, index) => index === 0 ? { ...target, reasonCode: "something_else" } : target);
    expect((await serviceFor(generationRow({ profileVersion: "native-reference-v3", targets: forged })).readCurrent()).status).toBe("UNKNOWN");
  });

  it("rolls a v3 head back to the previous v2 generation under the same head identity", async () => {
    const prior = generationRow({ generationId: "generation-prior", profileVersion: "native-reference-v2" });
    const head = generationRow({ generationId: "generation-head", profileVersion: "native-reference-v3" });
    const updates: Array<Record<string, unknown>> = [];
    const tx = {
      $executeRaw: async () => 1,
      nativeHeatMapReferenceHead: {
        findUnique: async () => ({ generationId: "generation-head", fenceToken: 4n }),
        update: async (args: { data: Record<string, unknown> }) => { updates.push(args.data); return {}; },
      },
      nativeHeatMapReferencePublicationEvent: {
        findFirst: async () => ({ previousGenerationId: "generation-prior" }),
        create: async () => ({ eventId: "event-1" }),
      },
      nativeHeatMapReferenceGeneration: { findUnique: async ({ where }: { where: { generationId: string } }) => where.generationId === "generation-prior" ? prior : head },
    };
    const service = new NativeHeatMapReferencePublicationService({ $transaction: async (fn: (t: unknown) => unknown) => fn(tx) } as never);
    const result = await service.rollback({ expectedGenerationId: "generation-head", expectedFenceToken: 4n });
    expect(result).toMatchObject({ rolledBack: true, generationId: "generation-prior" });
    expect(updates[0]).toMatchObject({ generationId: "generation-prior", generationPolicyVersion: head.policyVersion });
  });
});
