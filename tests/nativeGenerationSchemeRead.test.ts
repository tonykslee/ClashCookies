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

/** 50-account roster of `th19` TH19 (181k) and TH18 (171k) accounts: total 8,550,000 + 10,000 * th19. */
function eraRoster(clanTag: string, th19: number) {
  const members = Array.from({ length: 50 }, (_, index) => {
    const weight = index < th19 ? 181_000 : 171_000;
    return { clanTag, playerTag: `${clanTag}-P${index + 1}`, position: index + 1, townHall: 18, rawWeight: weight, effectiveWeight: weight, effectiveWeightStatus: "RAW" };
  });
  const total = members.reduce((sum, member) => sum + member.effectiveWeight, 0);
  return {
    clanTag, rosterSize: 50, totalRawWeight: total, totalEffectiveWeight: total,
    observedAt: "2026-11-23T01:00:00.000Z", sourceUpdatedAt: "2026-11-23T01:00:00.000Z", sourceWarId: 1,
    sourceWarStartTime: "2026-11-23T00:30:00.000Z", sourceWarEndTime: "2026-11-24T00:30:00.000Z", sourceWarState: "warEnded",
    sourceCurrentWarUpdatedAt: "2026-11-23T01:00:00.000Z", sourceIdentityStatus: "VERIFIED" as const, sourceMatchType: "FWA",
    sourceMemberCompletenessStatus: "VERIFIED" as const, members,
  };
}

/** Realistic dynamic generation: direct band, sparse interior band (2 rosters) estimated from two direct neighbours. */
function dynamicGenerationRow(overrides: Record<string, unknown> = {}, mutate?: (row: { targets: Array<Record<string, any>>; bands: Array<Record<string, any>> }) => void) {
  const rosters = [
    ...[0, 1, 2, 3, 4, 5].map((n, index) => eraRoster(`#LOW${index}`, n)),
    ...[10, 12].map((n, index) => eraRoster(`#MID${index}`, n)),
    ...[16, 18, 20, 22, 24, 25].map((n, index) => eraRoster(`#HIGH${index}`, n)),
  ];
  const candidate = generateNativeHeatMapRefCandidate({
    sourceRosters: rosters, eraPolicy, evaluationAt: eraPolicy.eraEndIso, sampleThreshold: 5,
    sourceCategory: "synthetic_fixture", evidenceTrust: "synthetic_untrusted",
  });
  const preview = buildNativeHeatMapReferencePreview(candidate, { requestKey: "dynamic-read" });
  const row = {
    ...preview,
    generationId: "generation-1",
    status: "VERIFIED",
    createdAt: new Date("2026-11-24T03:00:00.000Z"),
    bands: preview.bands.map((band, ordinal) => ({ ordinal, ...band })) as Array<Record<string, any>>,
    buckets: preview.buckets.map((bucket, ordinal) => ({ ordinal, ...bucket })),
    targets: preview.targets.map((target) => ({ ...target })) as Array<Record<string, any>>,
  };
  mutate?.(row);
  const merged: Record<string, unknown> = { ...row, ...overrides };
  merged.contentFingerprint = persistedNativeGenerationContentFingerprintForTest(merged as never);
  return merged;
}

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
    // Seed-fixed bands only ever existed under the historical v2 identity; v3 is canonical-layout only.
    profileVersion: "native-reference-v2",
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
    const row = generationRow() as { evaluationAt: string | Date };
    // Read on the day it was produced: expiry is covered separately.
    const read = await serviceFor(row).readCurrent({ now: new Date(row.evaluationAt) });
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

  describe("version-aware persisted target validation (readCurrent and rollback)", () => {
    const rollbackTo = async (prior: Record<string, unknown>) => {
      const head = dynamicGenerationRow({ generationId: "generation-head" });
      const updates: Array<Record<string, unknown>> = [];
      const tx = {
        $executeRaw: async () => 1,
        nativeHeatMapReferenceHead: {
          findUnique: async () => ({ generationId: "generation-head", fenceToken: 4n }),
          update: async (args: { data: Record<string, unknown> }) => { updates.push(args.data); return {}; },
        },
        nativeHeatMapReferencePublicationEvent: { findFirst: async () => ({ previousGenerationId: "generation-prior" }), create: async () => ({ eventId: "event-1" }) },
        nativeHeatMapReferenceGeneration: { findUnique: async ({ where }: { where: { generationId: string } }) => where.generationId === "generation-prior" ? { ...prior, generationId: "generation-prior" } : head },
      };
      const service = new NativeHeatMapReferencePublicationService({ $transaction: async (fn: (t: unknown) => unknown) => fn(tx) } as never);
      return service.rollback({ expectedGenerationId: "generation-head", expectedFenceToken: 4n });
    };

    it("accepts a realistic v3 interior estimated band in both readCurrent and rollback", async () => {
      const row = dynamicGenerationRow();
      const read = await serviceFor(row).readCurrent();
      expect(read.status).toBe("CURRENT");
      const estimated = read.targets.filter((target) => target.bandOrdinal === 1);
      expect(estimated).toHaveLength(10);
      expect(estimated.every((target) => target.reasonCode === "estimated_adjacent_band_interpolation" && target.sampleCount === 2)).toBe(true);
      expect(read.targets.filter((target) => target.bandOrdinal !== 1).every((target) => target.reasonCode === null)).toBe(true);
      expect(await rollbackTo(row)).toMatchObject({ rolledBack: true, generationId: "generation-prior" });
    });

    const invalidCases: Array<[string, Record<string, unknown>, ((row: { targets: Array<Record<string, any>>; bands: Array<Record<string, any>> }) => void) | undefined]> = [
      ["v2 identity carrying an estimate label", { profileVersion: "native-reference-v2" }, undefined],
      ["unknown algorithm version", { profileVersion: "native-reference-v9" }, undefined],
      ["estimated band with direct-level support", {}, (row) => row.targets.filter((t) => t.bandOrdinal === 1).forEach((t) => { t.qualifyingClanCount = 5; t.sampleCount = 5; })],
      ["partially labelled estimated band", {}, (row) => { row.targets.find((t) => t.bandOrdinal === 1)!.reasonCode = null; }],
      ["estimated band with mixed support counts", {}, (row) => { row.targets.find((t) => t.bandOrdinal === 1)!.sampleCount = 3; }],
      ["estimated band whose neighbour is not directly supported", {}, (row) => row.targets.filter((t) => t.bandOrdinal === 2).forEach((t) => { t.qualifyingClanCount = 2; t.sampleCount = 2; })],
      ["estimated edge band without both neighbours", {}, (row) => row.targets.filter((t) => t.bandOrdinal === 0).forEach((t) => { t.reasonCode = "estimated_adjacent_band_interpolation"; t.qualifyingClanCount = 2; t.sampleCount = 2; })],
      ["implausible estimate values", {}, (row) => {
        const band = row.targets.filter((t) => t.bandOrdinal === 1);
        const th19 = band.find((t) => t.bucketId === "TH19")!;
        const th18 = band.find((t) => t.bucketId === "TH18")!;
        // Move every TH18 account into TH19: still sums to 50, but nowhere near the neighbours' interpolation.
        th19.targetCount += th18.targetCount;
        th18.targetCount = 0;
      }],
    ];
    it.each(invalidCases)("keeps %s UNKNOWN and refuses it as a rollback target", async (_name, overrides, mutate) => {
      const row = dynamicGenerationRow(overrides, mutate);
      const read = await serviceFor(row).readCurrent();
      expect(read.status).toBe("UNKNOWN");
      expect(read.reason).toBe("native_generation_integrity_mismatch");
      expect(await rollbackTo(row)).toMatchObject({ rolledBack: true, generationId: null });
    });

    it("keeps a v2 generation direct-only and still valid when it has no labels", async () => {
      const valid = generationRow({ profileVersion: "native-reference-v2" });
      expect((await serviceFor(valid).readCurrent()).status).toBe("CURRENT");
      expect(await rollbackTo(valid)).toMatchObject({ rolledBack: true, generationId: "generation-prior" });
    });
  });
});
