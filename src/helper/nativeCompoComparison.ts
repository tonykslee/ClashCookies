import {
  calculateProfileDeviationScore,
  deriveNativeProvisionalCompositionProfile,
  NATIVE_PROVISIONAL_COMPOSITION_PROFILE,
  NATIVE_PROVISIONAL_POLICY_V1,
  type NativeProvisionalPolicy,
  type CompoCalculationProfile,
  type CompoProjectionReference,
} from "./compoCalculationProfile";
import {
  ACTIVE_COMPO_WEIGHT_SCHEME,
  COMPO_WEIGHT_SCHEME_REGISTRY,
  deriveSchemeDisplayColumns,
  type CompoWeightScheme,
} from "./compoWeightScheme";

type NativeReferenceRead = {
  status: "CURRENT" | "UNKNOWN";
  weightScheme?: { schemeId: string; version: string };
  generationId: string | null;
  profileVersion: string;
  policyVersion: string;
  sampleThreshold: number | null;
  evaluationAt?: Date | null;
  createdAt?: Date | null;
  bands: readonly { weightMinInclusive: number; weightMaxInclusive: number }[];
  targets: readonly {
    bandOrdinal: number;
    bucketId: string;
    status: "SUPPORTED" | "UNKNOWN";
    targetCount: number | null;
  }[];
};

/**
 * Band reference for native generations. It carries only band bounds and the native
 * targets: legacy per-bucket count columns are deliberately absent (never zero-filled),
 * so a legacy reader can only ever see them as invalid.
 */
type NativeProjectionReference = CompoProjectionReference & {
  __nativeTargetCounts: Readonly<Record<string, number | null>>;
};

export type NativeCompoComparison = {
  status: "SUPPORTED" | "UNKNOWN";
  bandOrdinal: number | null;
  score: number | null;
  reason: string | null;
  deltaByBucket: Readonly<Record<string, number | null>>;
};

/** Adapt the published native head to the shared profile-aware projection engine. */
export function buildNativeCompoProjectionReferences(
  native: NativeReferenceRead,
  profile: CompoCalculationProfile = NATIVE_PROVISIONAL_COMPOSITION_PROFILE,
): CompoProjectionReference[] {
  return native.bands.map((band, bandOrdinal): NativeProjectionReference => {
    const targetCounts = Object.fromEntries(
      profile.buckets.map((bucket) => {
        const target = native.targets.find(
          (candidate) =>
            candidate.bandOrdinal === bandOrdinal && candidate.bucketId === bucket.id,
        );
        return [
          bucket.id,
          target?.status === "SUPPORTED" && target.targetCount !== null
            ? target.targetCount
            : null,
        ];
      }),
    );
    return {
      weightMinInclusive: band.weightMinInclusive,
      weightMaxInclusive: band.weightMaxInclusive,
      __nativeTargetCounts: targetCounts,
    };
  });
}

/** Read a native target from an adapted reference without falling back to legacy columns. */
export function readNativeCompoProjectionReferenceCount(
  reference: CompoProjectionReference,
  bucketId: string,
): number | null {
  const nativeReference = reference as Partial<NativeProjectionReference>;
  if (!nativeReference.__nativeTargetCounts) return null;
  return nativeReference.__nativeTargetCounts[bucketId] ?? null;
}

/** Scoring policy per weight-scheme version; a scheme without a policy cannot be scored (UNKNOWN). */
const NATIVE_PROVISIONAL_POLICY_BY_SCHEME_VERSION: Readonly<Record<string, NativeProvisionalPolicy>> = {
  v1: NATIVE_PROVISIONAL_POLICY_V1,
};

export type NativeCompositionInterpretation = {
  scheme: CompoWeightScheme;
  profile: CompoCalculationProfile;
};

/**
 * Resolve the scheme and calculation profile for a generation from the scheme that produced it
 * (never from whatever is active now). Missing, unregistered or unscorable schemes are null (UNKNOWN).
 */
export function resolveNativeCompositionInterpretation(
  native: NativeReferenceRead,
  options?: { schemes?: readonly CompoWeightScheme[]; policies?: Readonly<Record<string, NativeProvisionalPolicy>> },
): NativeCompositionInterpretation | null {
  if (!native.weightScheme) return null;
  const scheme = (options?.schemes ?? COMPO_WEIGHT_SCHEME_REGISTRY).find(
    (candidate) => candidate.schemeId === native.weightScheme?.schemeId && candidate.version === native.weightScheme?.version,
  );
  const policy = (options?.policies ?? NATIVE_PROVISIONAL_POLICY_BY_SCHEME_VERSION)[scheme?.version ?? ""];
  if (!scheme || !policy) return null;
  if (scheme === ACTIVE_COMPO_WEIGHT_SCHEME && policy === NATIVE_PROVISIONAL_POLICY_V1) {
    return { scheme, profile: NATIVE_PROVISIONAL_COMPOSITION_PROFILE };
  }
  try {
    return { scheme, profile: deriveNativeProvisionalCompositionProfile(scheme, policy) };
  } catch {
    return null;
  }
}

/** The compact state-table columns shared by ACTUAL and WAR displays (always-shown groups), derived from the scheme. */
export const NATIVE_COMPO_DISPLAY_BUCKETS: readonly string[] = deriveSchemeDisplayColumns(ACTIVE_COMPO_WEIGHT_SCHEME)
  .filter((column) => !column.optional)
  .map((column) => column.id);

/**
 * Collapse native deltas into the scheme's compact display groups. A group is UNKNOWN when
 * any native bucket it owns is unknown; unknown targets are never treated as zero.
 */
export function getNativeCompoDisplayDeltas(
  comparison: NativeCompoComparison,
  scheme: CompoWeightScheme = ACTIVE_COMPO_WEIGHT_SCHEME,
): Readonly<Record<string, number | null>> {
  return Object.fromEntries(
    deriveSchemeDisplayColumns(scheme).map((column) => {
      const deltas = column.nativeBucketIds.map((bucketId) => comparison.deltaByBucket[bucketId]);
      return [
        column.id,
        deltas.every((value): value is number => typeof value === "number")
          ? deltas.reduce((sum, value) => sum + value, 0)
          : null,
      ];
    }),
  );
}

/** Build the profile-owned comparison used only for informational state rendering. */
export function calculateNativeCompoComparison(input: {
  native: NativeReferenceRead;
  /** Profile derived from the generation's own scheme; defaults to the active native profile. */
  profile?: CompoCalculationProfile;
  totalWeight: number;
  sourceCounts: Readonly<Record<string, number | null | undefined>>;
}): NativeCompoComparison {
  const profile = input.profile ?? NATIVE_PROVISIONAL_COMPOSITION_PROFILE;
  const unknown = (reason: string, bandOrdinal: number | null = null): NativeCompoComparison => ({
    status: "UNKNOWN",
    bandOrdinal,
    score: null,
    reason,
    deltaByBucket: Object.fromEntries(
      profile.buckets.map((bucket) => [bucket.id, null]),
    ),
  });

  if (input.native.status !== "CURRENT") return unknown("native generation unavailable");
  const bandOrdinal = input.native.bands.findIndex(
    (band) => input.totalWeight >= band.weightMinInclusive && input.totalWeight <= band.weightMaxInclusive,
  );
  if (bandOrdinal < 0) return unknown("band unavailable");

  const targets = new Map(
    input.native.targets
      .filter((target) => target.bandOrdinal === bandOrdinal)
      .map((target) => [target.bucketId, target]),
  );
  const observedCounts: Record<string, number> = {};
  const targetCounts: Record<string, number> = {};
  const deltaByBucket: Record<string, number | null> = {};
  for (const bucket of profile.buckets) {
    observedCounts[bucket.id] = bucket.sourceBucketIds.reduce(
      (sum, sourceId) => sum + (input.sourceCounts[sourceId] ?? 0),
      0,
    );
    const mapping = profile.targetMappings.find(
      (candidate) => candidate.calculationBucketId === bucket.id,
    );
    const mapped = mapping?.referenceBucketIds.map((id) => targets.get(id));
    if (!mapped?.length || mapped.some((target) => target?.status !== "SUPPORTED" || target.targetCount === null)) {
      return unknown("target unavailable", bandOrdinal);
    }
    targetCounts[bucket.id] = mapped.reduce((sum, target) => sum + (target?.targetCount ?? 0), 0);
    deltaByBucket[bucket.id] = observedCounts[bucket.id] - targetCounts[bucket.id];
  }
  const score = calculateProfileDeviationScore({
    profile,
    observedCounts,
    targetCounts,
  });
  if (score === null) return unknown("profile calculation unavailable", bandOrdinal);
  return { status: "SUPPORTED", bandOrdinal, score, reason: null, deltaByBucket };
}

export const NATIVE_COMPO_COMPARISON_BUCKETS = NATIVE_PROVISIONAL_COMPOSITION_PROFILE.buckets.map(
  (bucket) => bucket.id,
);
