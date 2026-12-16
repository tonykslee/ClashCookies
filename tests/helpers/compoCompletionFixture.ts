import type { CompoReferenceBand, CompoReferencePopulation, CompoReferenceRoster } from "../../src/helper/compoRosterScoring";
import { bandForIndex, bandIndexForTotalWeight, normalizeAveragesToTotal } from "../../src/helper/nativeHeatMapRefBands";
import {
  classifyCompoWeight,
  COMPO_WEIGHT_SCHEME_V1,
  computeCompoWeightSchemeFingerprint,
  deriveNativeBucketRegistry,
  type CompoWeightScheme,
} from "../../src/helper/compoWeightScheme";

/** Deterministic mulberry32 generator, so every synthetic result is reproducible. */
export function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

/** Weights at ranks 1/10/20/30/40/50 of the assessment's typical clan, kept inside the legacy TH18 ceiling. */
const SHAPE = [[0, 180_000], [9, 178_000], [19, 174_000], [29, 164_000], [39, 148_000], [49, 118_000]] as const;

function shapeAt(index: number): number {
  const upper = SHAPE.findIndex(([rank]) => rank >= index);
  if (upper <= 0) return SHAPE[0][1];
  const [fromRank, fromWeight] = SHAPE[upper - 1]!;
  const [toRank, toWeight] = SHAPE[upper]!;
  return fromWeight + ((toWeight - fromWeight) * (index - fromRank)) / (toRank - fromRank);
}

/** One synthetic 50-account roster, heaviest first: a clan-wide strength and depth offset plus account noise. */
export function syntheticRoster(random: () => number): number[] {
  const strength = (random() - 0.6) * 22_000;
  const depth = (random() - 0.5) * 36_000;
  return Array.from({ length: 50 }, (_, index) => {
    const weight = shapeAt(index) + strength + (depth * index) / 49 + (random() - 0.5) * 6_000;
    return Math.min(180_000, Math.max(57_000, Math.round(weight / 1_000) * 1_000));
  }).sort((left, right) => right - left);
}

export function syntheticRosters(count: number, seed: number): CompoReferenceRoster[] {
  const random = seededRandom(seed);
  return Array.from({ length: count }, (_, index) => ({
    clanTag: `#REF${String(index).padStart(4, "0")}`,
    weights: syntheticRoster(random),
  }));
}

/** 100k total-weight bands whose targets are the average native composition of the rosters inside them. */
export function referenceBands(rosters: readonly CompoReferenceRoster[], scheme = COMPO_WEIGHT_SCHEME_V1): CompoReferenceBand[] {
  const registry = deriveNativeBucketRegistry(scheme);
  const byBand = new Map<number, CompoReferenceRoster[]>();
  for (const roster of rosters) {
    const index = bandIndexForTotalWeight(roster.weights.reduce((sum, weight) => sum + weight, 0), 100_000)!;
    byBand.set(index, [...(byBand.get(index) ?? []), roster]);
  }
  return [...byBand]
    .sort(([left], [right]) => left - right)
    .map(([index, members]) => {
      const averages = Object.fromEntries(
        registry.map((bucket) => [
          bucket.id,
          members.flatMap((roster) => roster.weights).filter((weight) =>
            bucket.sourceBuckets.includes(classifyCompoWeight(scheme, weight)!),
          ).length / members.length,
        ]),
      );
      const { counts } = normalizeAveragesToTotal({ averages, bucketIds: registry.map((bucket) => bucket.id), targetTotal: 50 });
      return { ...bandForIndex(index, 100_000), estimated: false, targets: counts };
    });
}

export function referencePopulation(
  rosters: readonly CompoReferenceRoster[],
  options: { scheme?: CompoWeightScheme; expired?: boolean } = {},
): CompoReferencePopulation {
  return {
    provenance: {
      generationId: "gen-1",
      fenceToken: "2",
      contentFingerprint: "content",
      profileVersion: "native-reference-v3",
      generationPolicyVersion: "native-provisional-v1",
      evaluationAtIso: "2026-12-10T00:00:00.000Z",
      expired: options.expired ?? false,
    },
    schemeFingerprint: computeCompoWeightSchemeFingerprint(options.scheme ?? COMPO_WEIGHT_SCHEME_V1),
    rosters,
    bands: referenceBands(rosters, options.scheme),
  };
}
