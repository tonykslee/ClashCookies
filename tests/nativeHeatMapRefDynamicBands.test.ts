import { describe, expect, it } from "vitest";
import {
  generateNativeHeatMapRefCandidate,
  computeNativeReferenceCandidateContentFingerprint,
  validateNativeReferenceCandidateArtifact,
  normalizeNativeReferenceAverageCountsForTest,
  normalizeNativeReferenceAverageCountsLegacyForTest,
  NATIVE_REFERENCE_BUCKET_REGISTRY,
  NATIVE_REFERENCE_LEGACY_PROFILE_VERSION,
  NATIVE_REFERENCE_PROFILE_VERSION,
  type NativeReferenceCandidateArtifact,
  type NativeReferenceSourceRoster,
} from "../src/helper/nativeHeatMapRefCandidate";
import {
  DEFAULT_NATIVE_REFERENCE_BAND_LAYOUT_POLICY,
  NATIVE_REFERENCE_ESTIMATE_REASON_CODE,
  NATIVE_REFERENCE_MAX_BAND_COUNT,
  bandForIndex,
  bandIndexForTotalWeight,
  deriveAlignedBandLayout,
  normalizeAveragesToTotal,
  validateAlignedBandLayout,
} from "../src/helper/nativeHeatMapRefBands";
import { evaluateSparseBandEstimators } from "../src/helper/nativeHeatMapRefSparseEvaluation";
import {
  buildCanonicalRevalidationInput,
  buildNativeHeatMapReferencePreview,
  validatePublishableCandidate,
} from "../src/services/NativeHeatMapReferencePublicationService";
import { HEAT_MAP_REF_SEED_ROWS } from "../src/services/HeatMapRefSeedData";

const evaluationAt = "2026-11-21T00:00:00.000Z";
const eraPolicy = {
  policyId: "fixture-current-era",
  policyVersion: "explicit-window-v1",
  eraStartIso: "2026-11-01T00:00:00.000Z",
  eraEndIso: "2026-11-30T23:59:59.999Z",
};

/** A roster of `th19Count` weight-bucket TH19 accounts (181k) and TH18 accounts (171k): total = 8,550,000 + 10,000 * th19Count. */
function rosterWith(clanTag: string, th19Count: number): NativeReferenceSourceRoster {
  const members = Array.from({ length: 50 }, (_, index) => {
    const weight = index < th19Count ? 181_000 : 171_000;
    return {
      clanTag,
      playerTag: `${clanTag}-P${index + 1}`,
      position: index + 1,
      townHall: 18,
      rawWeight: weight,
      effectiveWeight: weight,
      effectiveWeightStatus: "RAW",
    };
  });
  const total = members.reduce((sum, member) => sum + member.effectiveWeight, 0);
  return {
    clanTag,
    rosterSize: 50,
    totalRawWeight: total,
    totalEffectiveWeight: total,
    observedAt: "2026-11-21T00:00:00.000Z",
    sourceUpdatedAt: "2026-11-20T23:00:00.000Z",
    sourceWarId: 100,
    sourceWarStartTime: "2026-11-20T00:00:00.000Z",
    sourceWarEndTime: "2026-11-21T00:00:00.000Z",
    sourceWarState: "warEnded",
    sourceCurrentWarUpdatedAt: "2026-11-20T23:30:00.000Z",
    sourceIdentityStatus: "VERIFIED",
    sourceMatchType: "FWA",
    sourceMemberCompletenessStatus: "VERIFIED",
    members,
  };
}

function cohort(prefix: string, th19Counts: readonly number[]): NativeReferenceSourceRoster[] {
  return th19Counts.map((count, index) => rosterWith(`#${prefix}${index}`, count));
}

function build(rosters: readonly NativeReferenceSourceRoster[], extra: Record<string, unknown> = {}) {
  return generateNativeHeatMapRefCandidate({ sourceRosters: rosters, eraPolicy, evaluationAt, ...extra });
}

const bandFor = (artifact: NativeReferenceCandidateArtifact, total: number) =>
  artifact.diagnostics.find((d) => total >= d.band.weightMinInclusive && total <= d.band.weightMaxInclusive)!;

// 8.55M..8.60M => band (8.5M,8.6M] ; 8.61M..8.70M => (8.6M,8.7M] ; 8.71M..8.80M => (8.7M,8.8M]
const LOW = [0, 1, 2, 3, 4, 5];
const MID_SPARSE = [10, 12];
const HIGH = [16, 18, 20, 22, 24, 25];

describe("aligned band layout", () => {
  it("uses stable multiples of the width and matches legacy seed boundaries", () => {
    expect(bandForIndex(0, 100_000)).toEqual({ weightMinInclusive: 0, weightMaxInclusive: 100_000 });
    expect(bandForIndex(72, 100_000)).toEqual({ weightMinInclusive: 7_200_001, weightMaxInclusive: 7_300_000 });
    expect(bandIndexForTotalWeight(7_200_000, 100_000)).toBe(71);
    expect(bandIndexForTotalWeight(7_200_001, 100_000)).toBe(72);
    expect(bandIndexForTotalWeight(7_300_000, 100_000)).toBe(72);
    expect(bandIndexForTotalWeight(0, 100_000)).toBe(0);
    expect(bandIndexForTotalWeight(-1, 100_000)).toBeNull();
    const seedBoundaries = HEAT_MAP_REF_SEED_ROWS.filter((row) => row.weightMinInclusive > 0 && row.weightMaxInclusive < 99_000_000);
    for (const row of seedBoundaries.slice(0, 5)) {
      const band = bandForIndex(bandIndexForTotalWeight(row.weightMaxInclusive, 100_000)!, 100_000);
      expect(band).toEqual({ weightMinInclusive: row.weightMinInclusive, weightMaxInclusive: row.weightMaxInclusive });
    }
  });

  it("extends contiguously to the evidence without a fixed catch-all and is order independent", () => {
    const low = deriveAlignedBandLayout([8_555_000, 8_940_000, 8_700_001]);
    expect(low[0]).toEqual({ weightMinInclusive: 8_500_001, weightMaxInclusive: 8_600_000 });
    expect(low.at(-1)).toEqual({ weightMinInclusive: 8_900_001, weightMaxInclusive: 9_000_000 });
    expect(low).toHaveLength(5);
    expect(deriveAlignedBandLayout([8_940_000, 8_700_001, 8_555_000])).toEqual(low);
    // Growth beyond any seed range (future heavier schemes) just adds bands; existing boundaries do not move.
    const grown = deriveAlignedBandLayout([8_555_000, 15_940_000]);
    expect(grown.at(-1)).toEqual({ weightMinInclusive: 15_900_001, weightMaxInclusive: 16_000_000 });
    expect(grown.slice(0, low.length)[0]).toEqual(low[0]);
    expect(validateAlignedBandLayout(grown, { policyVersion: "fixed-width-aligned-v1", widthWeight: 100_000 })).toBeNull();
    expect(deriveAlignedBandLayout([]).length).toBe(1);
    expect(() => deriveAlignedBandLayout([0, 100_000 * (NATIVE_REFERENCE_MAX_BAND_COUNT + 5)])).toThrow();
  });

  it("rejects non-aligned, gapped or unknown-policy layouts", () => {
    const policy = { policyVersion: "fixed-width-aligned-v1", widthWeight: 100_000 };
    expect(validateAlignedBandLayout([{ weightMinInclusive: 8_500_000, weightMaxInclusive: 8_600_000 }], policy)).not.toBeNull();
    expect(validateAlignedBandLayout([bandForIndex(85, 100_000), bandForIndex(87, 100_000)], policy)).not.toBeNull();
    expect(validateAlignedBandLayout([bandForIndex(85, 100_000)], { policyVersion: "x", widthWeight: 100_000 })).not.toBeNull();
  });
});

describe("deterministic normalization", () => {
  it("resolves exact ties by registry order and survives floating-point noise", () => {
    const ids = ["A", "B", "C", "D"];
    expect(normalizeAveragesToTotal({ averages: { A: 12.5, B: 12.5, C: 12.5, D: 12.5 }, bucketIds: ids, targetTotal: 50 }).counts)
      .toEqual({ A: 13, B: 13, C: 12, D: 12 });
    // Mathematically identical fractions that differ by float noise must still tie, not flip the order.
    const noisy = { A: 12.5 + 1e-13, B: 12.5 - 1e-13, C: 12.5, D: 12.5 };
    expect(normalizeAveragesToTotal({ averages: noisy, bucketIds: ids, targetTotal: 50 }).counts)
      .toEqual({ A: 13, B: 13, C: 12, D: 12 });
    // A whole value computed as 2.9999999999999996 is 3, not 2 plus a spurious remainder.
    const whole = normalizeAveragesToTotal({ averages: { A: 0.1 * 30, B: 47 }, bucketIds: ["A", "B"], targetTotal: 50 });
    expect(whole.counts).toEqual({ A: 3, B: 47 });
    const sums = [
      { A: 16.4, B: 16.3, C: 17.3 },
      { A: 0.5, B: 0.5, C: 49 },
      { A: 49.999999999, B: 0.000000001, C: 0 },
    ];
    for (const averages of sums) {
      const result = normalizeAveragesToTotal({ averages, bucketIds: ["A", "B", "C"], targetTotal: 50 });
      expect(Object.values(result.counts).reduce((sum, value) => sum + value, 0)).toBe(50);
    }
    expect(normalizeAveragesToTotal({ averages: { A: 10, B: 10 }, bucketIds: ["A", "B"], targetTotal: 50 }).invalidReason).not.toBeNull();
  });
});

describe("dynamic candidate generation", () => {
  const evidence = [...cohort("L", LOW), ...cohort("M", MID_SPARSE), ...cohort("H", HIGH)];

  it("derives bands from evidence, marks a sparse interior band as an estimate and keeps direct fields direct", () => {
    const artifact = build(evidence);
    expect(validateNativeReferenceCandidateArtifact(artifact)).toBe(true);
    expect(artifact.bandLayout).toEqual({ policyVersion: "fixed-width-aligned-v1", widthWeight: 100_000 });
    expect(artifact.bandDefinitions).toEqual([
      { weightMinInclusive: 8_500_001, weightMaxInclusive: 8_600_000 },
      { weightMinInclusive: 8_600_001, weightMaxInclusive: 8_700_000 },
      { weightMinInclusive: 8_700_001, weightMaxInclusive: 8_800_000 },
    ]);
    const low = bandFor(artifact, 8_575_000);
    const mid = bandFor(artifact, 8_650_000);
    const high = bandFor(artifact, 8_750_000);
    expect([low.status, high.status]).toEqual(["SUPPORTED", "SUPPORTED"]);
    expect(low.estimate).toBeUndefined();
    // Direct evidence for the sparse band stays visible and unsupported.
    expect(mid.status).toBe("UNKNOWN");
    expect(mid.reasonCode).toBe("insufficient_source");
    expect(mid.qualifyingRosterCount).toBe(2);
    expect(mid.normalizedTargets.every((target) => target.status === "UNKNOWN" && target.targetCount === null)).toBe(true);
    expect(mid.estimate?.reasonCode).toBe(NATIVE_REFERENCE_ESTIMATE_REASON_CODE);
    expect(mid.estimate?.lowerQualifyingRosterCount).toBe(6);
    const total = Object.values(mid.estimate!.targetCounts).reduce((sum, value) => sum + value, 0);
    expect(total).toBe(50);
    // TH19 estimate is midway between the neighbours' direct means (2.5 and 20.8333).
    const lowTh19 = low.averageBucketCounts.TH19!;
    const highTh19 = high.averageBucketCounts.TH19!;
    expect(mid.estimate!.averageBucketCounts.TH19).toBeCloseTo((lowTh19 + highTh19) / 2, 9);
    expect(artifact.overallStatus).toBe("PARTIAL");
  });

  it("is deterministic and keeps shared boundaries when evidence grows", () => {
    const first = build(evidence);
    const second = build([...evidence].reverse());
    expect(second.contentFingerprint).toBe(first.contentFingerprint);
    const grown = build([...evidence, ...cohort("X", [30, 31, 32, 33, 34, 35])]);
    expect(grown.bandDefinitions.slice(0, first.bandDefinitions.length)).toEqual(first.bandDefinitions);
    expect(grown.bandDefinitions.length).toBeGreaterThan(first.bandDefinitions.length);
  });

  it("leaves empty, wide-gap, tail and extreme bands UNKNOWN without extrapolating", () => {
    // Two empty interior bands between supported ones, a sparse tail, and one extreme single roster.
    const sparseGap = build([...cohort("L", LOW), ...cohort("H", HIGH.map((count) => count + 10)), ...cohort("T", [40]), ...cohort("E", [50])]);
    expect(validateNativeReferenceCandidateArtifact(sparseGap)).toBe(true);
    const unknown = sparseGap.diagnostics.filter((d) => d.status === "UNKNOWN");
    expect(unknown.length).toBeGreaterThan(0);
    for (const diagnostic of sparseGap.diagnostics) {
      if (diagnostic.status === "SUPPORTED") continue;
      const neighbours = sparseGap.diagnostics;
      const index = neighbours.indexOf(diagnostic);
      const bothSupported = neighbours[index - 1]?.status === "SUPPORTED" && neighbours[index + 1]?.status === "SUPPORTED";
      expect(Boolean(diagnostic.estimate)).toBe(bothSupported && ["no_source", "insufficient_source"].includes(diagnostic.reasonCode));
    }
    const tail = bandFor(sparseGap, 8_950_000 + 0);
    expect(tail.status).toBe("UNKNOWN");
    expect(tail.estimate).toBeUndefined();
    // Gap wider than one band is not estimated.
    const gap = sparseGap.diagnostics.filter((d) => d.status === "UNKNOWN" && d.qualifyingRosterCount === 0 && d.reasonCode === "no_source");
    expect(gap.length).toBeGreaterThanOrEqual(1);
    expect(gap.every((d) => d.estimate === undefined)).toBe(true);
  });

  it("estimates an empty interior band between two supported bands and stays UNKNOWN with no evidence", () => {
    const artifact = build([...cohort("L", LOW), ...cohort("H", HIGH)]);
    const empty = bandFor(artifact, 8_650_000);
    expect(empty.reasonCode).toBe("no_source");
    expect(empty.estimate).toBeDefined();
    expect(empty.qualifyingRosterCount).toBe(0);
    const none = build([]);
    expect(none.overallStatus).toBe("UNKNOWN");
    expect(none.bandDefinitions).toHaveLength(1);
    expect(none.diagnostics.every((d) => d.estimate === undefined)).toBe(true);
    expect(validateNativeReferenceCandidateArtifact(none)).toBe(true);
  });

  it("does not estimate when the sparse band's own evidence is invalid", () => {
    const bad = rosterWith("#BAD", 10);
    bad.sourceMatchType = "CLAN_WAR_LEAGUE";
    const artifact = build([...cohort("L", LOW), ...cohort("H", HIGH), bad]);
    const mid = bandFor(artifact, 8_650_000);
    expect(mid.reasonCode).toBe("invalid_evidence");
    expect(mid.estimate).toBeUndefined();
  });

  it("recomputes and rejects tampered estimates, layout and estimate presence", () => {
    const artifact = build(evidence);
    const clone = () => JSON.parse(JSON.stringify(artifact)) as NativeReferenceCandidateArtifact & Record<string, any>;
    const refinger = (value: Record<string, any>) => {
      const { contentFingerprint: _ignored, ...rest } = value;
      return { ...rest, contentFingerprint: computeNativeReferenceCandidateContentFingerprint(rest as never) } as unknown;
    };
    expect(validateNativeReferenceCandidateArtifact(refinger(clone()))).toBe(true);

    const changedTarget = clone();
    changedTarget.diagnostics[1].estimate.targetCounts.TH19 += 1;
    changedTarget.diagnostics[1].estimate.targetCounts.TH18 -= 1;
    expect(validateNativeReferenceCandidateArtifact(refinger(changedTarget))).toBe(false);

    const removed = clone();
    delete removed.diagnostics[1].estimate;
    expect(validateNativeReferenceCandidateArtifact(refinger(removed))).toBe(false);

    const injected = clone();
    injected.diagnostics[0].estimate = { ...clone().diagnostics[1].estimate };
    expect(validateNativeReferenceCandidateArtifact(refinger(injected))).toBe(false);

    const misaligned = clone();
    misaligned.bandLayout.widthWeight = 90_000;
    expect(validateNativeReferenceCandidateArtifact(refinger(misaligned))).toBe(false);

    const noLayoutWithEstimate = clone();
    delete noLayoutWithEstimate.bandLayout;
    expect(validateNativeReferenceCandidateArtifact(refinger(noLayoutWithEstimate))).toBe(false);
  });

  it("keeps explicit legacy bands valid, estimate-free and layout-free", () => {
    const legacyBands = HEAT_MAP_REF_SEED_ROWS.map((row) => ({ weightMinInclusive: row.weightMinInclusive, weightMaxInclusive: row.weightMaxInclusive }));
    const legacy = build(evidence, { bandDefinitions: legacyBands, sampleThreshold: 5 });
    expect(legacy.bandLayout).toBeUndefined();
    expect(legacy.diagnostics.every((d) => d.estimate === undefined)).toBe(true);
    expect(validateNativeReferenceCandidateArtifact(legacy)).toBe(true);
    expect(legacy.bandDefinitions).toEqual([...legacyBands].sort((a, b) => a.weightMinInclusive - b.weightMinInclusive));
  });

  it("rejects an explicit layout that is not aligned", () => {
    expect(() => build(evidence, {
      bandDefinitions: [{ weightMinInclusive: 0, weightMaxInclusive: 9_000_000 }],
      bandLayoutPolicy: { policyVersion: "fixed-width-aligned-v1", widthWeight: 100_000 },
    })).toThrow(/aligned fixed-width/);
  });
});

describe("native publication of dynamic bands", () => {
  const evidence = [...cohort("L", LOW), ...cohort("M", MID_SPARSE), ...cohort("H", HIGH)];

  it("persists estimates as labelled targets distinct from direct ones and normalized to 50", () => {
    const artifact = build(evidence, { sampleThreshold: 5, sourceCategory: "synthetic_fixture" });
    const preview = buildNativeHeatMapReferencePreview(artifact, { requestKey: "dynamic" });
    expect(preview.bands).toHaveLength(3);
    for (const bandOrdinal of [0, 1, 2]) {
      const targets = preview.targets.filter((target) => target.bandOrdinal === bandOrdinal);
      expect(targets).toHaveLength(NATIVE_REFERENCE_BUCKET_REGISTRY.length);
      expect(targets.every((target) => target.status === "SUPPORTED")).toBe(true);
      expect(targets.reduce((sum, target) => sum + (target.targetCount ?? 0), 0)).toBe(50);
    }
    const estimated = preview.targets.filter((target) => target.bandOrdinal === 1);
    expect(estimated.every((target) => target.reasonCode === NATIVE_REFERENCE_ESTIMATE_REASON_CODE)).toBe(true);
    expect(estimated.every((target) => target.sampleCount === 2 && target.qualifyingClanCount === 2)).toBe(true);
    const direct = preview.targets.filter((target) => target.bandOrdinal !== 1);
    expect(direct.every((target) => target.reasonCode === null && target.sampleCount >= 5)).toBe(true);
  });

  it("is not publishable from seed-fixed bands but accepts the canonical layout shape", () => {
    const legacyBands = HEAT_MAP_REF_SEED_ROWS.map((row) => ({ weightMinInclusive: row.weightMinInclusive, weightMaxInclusive: row.weightMaxInclusive }));
    const legacy = build(evidence, { bandDefinitions: legacyBands, sampleThreshold: 5 });
    expect(validatePublishableCandidate(legacy)).toBe("publication_requires_canonical_band_definitions");
    const dynamic = build(evidence, { sampleThreshold: 5 });
    expect(validatePublishableCandidate(dynamic)).not.toBe("publication_requires_canonical_band_definitions");
  });
});

describe("held-out sparse estimator evaluation", () => {
  // A smooth synthetic population: TH19 share grows linearly with the band; each roster is a noisy draw around it.
  function population(bandCount: number, perBand: number) {
    let state = 7;
    const next = () => {
      state = (state * 1664525 + 1013904223) >>> 0;
      return state / 4294967296;
    };
    const rosters: { bandIndex: number; counts: Record<string, number> }[] = [];
    for (let band = 0; band < bandCount; band += 1) {
      for (let index = 0; index < perBand; index += 1) {
        const th19 = Math.max(0, Math.min(50, Math.round(5 + band * 4 + (next() - 0.5) * 6)));
        rosters.push({ bandIndex: band, counts: { TH19: th19, TH18: 50 - th19 } });
      }
    }
    return rosters;
  }

  it("is deterministic and scores direct, pooled and interpolated estimators on the same truth", () => {
    const rosters = population(6, 14);
    const first = evaluateSparseBandEstimators({ rosters, bucketIds: ["TH19", "TH18"], supportThreshold: 5, minimumHeldOutRosters: 10, repeats: 50, seed: 3 });
    const second = evaluateSparseBandEstimators({ rosters, bucketIds: ["TH19", "TH18"], supportThreshold: 5, minimumHeldOutRosters: 10, repeats: 50, seed: 3 });
    expect(second).toEqual(first);
    expect(first.evaluatedBandCount).toBe(4);
    const direct1 = first.scores.find((score) => score.estimator === "direct" && score.sampleSize === 1)!;
    const direct4 = first.scores.find((score) => score.estimator === "direct" && score.sampleSize === 4)!;
    const interpolated = first.scores.find((score) => score.estimator === "interpolated")!;
    const pooled = first.scores.find((score) => score.estimator === "pooled")!;
    expect(direct4.meanMisplaced).toBeLessThan(direct1.meanMisplaced);
    // On a linear trend one neighbour-based estimate beats a single own roster.
    expect(interpolated.meanMisplaced).toBeLessThan(direct1.meanMisplaced);
    expect(pooled.meanMisplaced).toBeLessThan(direct1.meanMisplaced);
    expect(interpolated.trials).toBe(4 * 4 * 50);
    expect(first.limitations.length).toBeGreaterThan(0);
  });

  it("reports nothing evaluable when no band has supported neighbours", () => {
    const report = evaluateSparseBandEstimators({
      rosters: population(2, 14),
      bucketIds: ["TH19", "TH18"],
      supportThreshold: 5,
      minimumHeldOutRosters: 10,
    });
    expect(report.evaluatedBandCount).toBe(0);
    expect(report.scores).toEqual([]);
  });
});

describe("canonical layout revalidation", () => {
  const evidence = [...cohort("L", LOW), ...cohort("M", MID_SPARSE), ...cohort("H", HIGH)];

  it("never feeds candidate-supplied bands back into regeneration", () => {
    const full = build(evidence, { sampleThreshold: 5 });
    const input = buildCanonicalRevalidationInput(full) as Record<string, unknown>;
    expect(input.bandDefinitions).toBeUndefined();
    expect(input.bandLayoutPolicy).toEqual(DEFAULT_NATIVE_REFERENCE_BAND_LAYOUT_POLICY);
  });

  it("gives cropped and expanded aligned layouts valid fingerprints that differ from the canonical derivation", () => {
    const canonical = build(evidence, { sampleThreshold: 5 });
    const policy = DEFAULT_NATIVE_REFERENCE_BAND_LAYOUT_POLICY;
    const cropped = build(evidence, { sampleThreshold: 5, bandDefinitions: canonical.bandDefinitions.slice(0, 2), bandLayoutPolicy: policy });
    const expanded = build(evidence, {
      sampleThreshold: 5,
      bandDefinitions: [...canonical.bandDefinitions, bandForIndex(88, 100_000)],
      bandLayoutPolicy: policy,
    });
    for (const variant of [cropped, expanded]) {
      // Internally consistent and publishable-shaped, so only regeneration from evidence can expose them.
      expect(validateNativeReferenceCandidateArtifact(variant)).toBe(true);
      expect(variant.contentFingerprint).not.toBe(canonical.contentFingerprint);
    }
    expect(cropped.bandDefinitions).toHaveLength(2);
    expect(expanded.bandDefinitions).toHaveLength(4);
    // Regenerating canonically from the same evidence reproduces the canonical fingerprint exactly.
    const regenerated = generateNativeHeatMapRefCandidate({
      sourceRosters: evidence,
      eraPolicy,
      evaluationAt,
      sampleThreshold: 5,
      bandLayoutPolicy: policy,
    });
    expect(regenerated.contentFingerprint).toBe(canonical.contentFingerprint);
  });
});

describe("historical algorithm identity", () => {
  const WEIGHTS = { TH19: 181_000, TH18: 175_000, TH17: 165_000, TH16: 155_000 } as const;

  /** Six clans whose bucket totals are 232/28/35/5: exact fraction ties that float noise resolves differently. */
  function tieCohort() {
    const a = [39, 39, 39, 39, 38, 38];
    const b = [5, 5, 5, 5, 4, 4];
    const d = [1, 1, 1, 1, 1, 0];
    return a.map((th19, index) => {
      const th18 = b[index]!;
      const th16 = d[index]!;
      const th17 = 50 - th19 - th18 - th16;
      const clanTag = `#TIE${index}`;
      const weights = [
        ...Array(th19).fill(WEIGHTS.TH19),
        ...Array(th18).fill(WEIGHTS.TH18),
        ...Array(th17).fill(WEIGHTS.TH17),
        ...Array(th16).fill(WEIGHTS.TH16),
      ] as number[];
      const roster = rosterWith(clanTag, 0);
      const members = weights.map((weight, position) => ({
        ...roster.members[position]!,
        rawWeight: weight,
        effectiveWeight: weight,
      }));
      const total = weights.reduce((sum, weight) => sum + weight, 0);
      return { ...roster, members, totalRawWeight: total, totalEffectiveWeight: total };
    });
  }

  const wideBand = [{ weightMinInclusive: 0, weightMaxInclusive: 20_000_000 }];

  it("resolves the known rounding tie by registry order only under the current algorithm", () => {
    const registryIds = NATIVE_REFERENCE_BUCKET_REGISTRY.map((bucket) => bucket.id);
    const averages = Object.fromEntries(registryIds.map((id, index) => [id, ([232, 28, 35, 5][index] ?? 0) / 6]));
    const legacy = normalizeNativeReferenceAverageCountsLegacyForTest({ averages, registry: NATIVE_REFERENCE_BUCKET_REGISTRY, targetTotal: 50 }).counts;
    const current = normalizeNativeReferenceAverageCountsForTest({ averages, registry: NATIVE_REFERENCE_BUCKET_REGISTRY, targetTotal: 50 }).counts;
    expect([legacy.TH19, legacy.TH18]).toEqual([38, 5]);
    expect([current.TH19, current.TH18]).toEqual([39, 4]);
    expect(Object.values(legacy).reduce((sum, value) => sum + value, 0)).toBe(50);
    expect(Object.values(current).reduce((sum, value) => sum + value, 0)).toBe(50);
  });

  it("labels new artifacts v3, and validates historical v2 artifacts only under their original rounding and shape", () => {
    expect(NATIVE_REFERENCE_PROFILE_VERSION).toBe("native-reference-v3");
    expect(NATIVE_REFERENCE_LEGACY_PROFILE_VERSION).toBe("native-reference-v2");
    const current = build(tieCohort(), { bandDefinitions: wideBand, sampleThreshold: 5 });
    expect(current.profileVersion).toBe("native-reference-v3");
    expect(validateNativeReferenceCandidateArtifact(current)).toBe(true);
    const targetOf = (artifact: NativeReferenceCandidateArtifact, bucketId: string) =>
      artifact.diagnostics[0]!.normalizedTargets.find((target) => target.bucketId === bucketId)!.targetCount;
    expect([targetOf(current, "TH19"), targetOf(current, "TH18")]).toEqual([39, 4]);

    const withTargets = (artifact: NativeReferenceCandidateArtifact, profileVersion: string, counts: Record<string, number>) => {
      const rest = JSON.parse(JSON.stringify(artifact)) as Record<string, any>;
      delete rest.contentFingerprint;
      rest.profileVersion = profileVersion;
      for (const target of rest.diagnostics[0].normalizedTargets) target.targetCount = counts[target.bucketId] ?? target.targetCount;
      return { ...rest, contentFingerprint: computeNativeReferenceCandidateContentFingerprint(rest as never) } as unknown;
    };
    // A v2 artifact written by the original algorithm keeps validating.
    expect(validateNativeReferenceCandidateArtifact(withTargets(current, "native-reference-v2", { TH19: 38, TH18: 5 }))).toBe(true);
    // The rounding algorithms are not interchangeable across identities.
    expect(validateNativeReferenceCandidateArtifact(withTargets(current, "native-reference-v3", { TH19: 38, TH18: 5 }))).toBe(false);
    expect(validateNativeReferenceCandidateArtifact(withTargets(current, "native-reference-v2", { TH19: 39, TH18: 4 }))).toBe(false);
    // Unknown identities and a v2 artifact carrying the dynamic layout are rejected.
    expect(validateNativeReferenceCandidateArtifact(withTargets(current, "native-reference-v1", { TH19: 39, TH18: 4 }))).toBe(false);
    const dynamic = build(evidenceForLayout(), { sampleThreshold: 5 });
    const asV2 = JSON.parse(JSON.stringify(dynamic)) as Record<string, any>;
    delete asV2.contentFingerprint;
    asV2.profileVersion = "native-reference-v2";
    expect(validateNativeReferenceCandidateArtifact({ ...asV2, contentFingerprint: computeNativeReferenceCandidateContentFingerprint(asV2 as never) })).toBe(false);
  });

  it("is not publishable under the historical identity", () => {
    const dynamic = build(evidenceForLayout(), { sampleThreshold: 5 });
    expect(validatePublishableCandidate({ ...dynamic, profileVersion: "native-reference-v2" })).toBe("publication_requires_canonical_profile");
  });
});

function evidenceForLayout() {
  return [...cohort("L", LOW), ...cohort("M", MID_SPARSE), ...cohort("H", HIGH)];
}
