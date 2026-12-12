import { NATIVE_REFERENCE_ESTIMATE_REASON_CODE } from "./nativeHeatMapRefBands";
import {
  calculateProfileDeviationScore,
  NATIVE_PROVISIONAL_COMPOSITION_PROFILE,
  resolveNativeProvisionalCompositionProfile,
  type CompoCalculationProfile,
  type CompoProjectionReference,
} from "./compoCalculationProfile";
import {
  ACTIVE_COMPO_WEIGHT_SCHEME,
  COMPO_WEIGHT_SCHEME_REGISTRY,
  computeCompoWeightSchemeFingerprint,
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
    reasonCode?: string | null;
  }[];
};

/**
 * Band reference for native generations. It carries only band bounds and the native
 * targets: legacy per-bucket count columns are deliberately absent (never zero-filled),
 * so a legacy reader can only ever see them as invalid.
 */
type NativeProjectionReference = CompoProjectionReference & {
  __nativeTargetCounts: Readonly<Record<string, number | null>>;
  /** True when the band's targets are an adjacent-band estimate rather than direct evidence. */
  __nativeEstimated: boolean;
};

export const NATIVE_ESTIMATED_CLAN_MARK = "~";

/** Whether a projected reference band (including a re-selected projected band) is an estimate. */
export function isNativeProjectionReferenceEstimated(reference: CompoProjectionReference | null | undefined): boolean {
  return Boolean(reference && (reference as Partial<NativeProjectionReference>).__nativeEstimated);
}

export function markNativeEstimatedClanName(name: string): string {
  return `${name} ${NATIVE_ESTIMATED_CLAN_MARK}`;
}

/** One legend line for the state views; null when no displayed comparison is estimated. */
export function buildNativeEstimateLegend(estimatedClanNames: readonly string[]): string | null {
  if (estimatedClanNames.length === 0) return null;
  return `${NATIVE_ESTIMATED_CLAN_MARK} = target estimated from adjacent HeatMapRef bands, not direct evidence (${estimatedClanNames.length} clan${estimatedClanNames.length === 1 ? "" : "s"}): ${estimatedClanNames.join(", ")}`;
}

export type NativeCompoComparison = {
  status: "SUPPORTED" | "UNKNOWN";
  bandOrdinal: number | null;
  score: number | null;
  reason: string | null;
  deltaByBucket: Readonly<Record<string, number | null>>;
  /** DIRECT: the band's own rosters; ESTIMATED: adjacent-band interpolation; null when UNKNOWN. */
  referenceEvidence?: "DIRECT" | "ESTIMATED" | null;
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
      __nativeEstimated: native.targets.some(
        (target) => target.bandOrdinal === bandOrdinal && target.reasonCode === NATIVE_REFERENCE_ESTIMATE_REASON_CODE,
      ),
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
): NativeCompositionInterpretation | null {
  if (!native.weightScheme) return null;
  const scheme = COMPO_WEIGHT_SCHEME_REGISTRY.find(
    (candidate) => candidate.schemeId === native.weightScheme?.schemeId && candidate.version === native.weightScheme?.version,
  );
  if (!scheme) return null;
  const profile = resolveNativeProvisionalCompositionProfile(scheme);
  return profile ? { scheme, profile } : null;
}

/**
 * Interpretation usable for comparing current roster evidence. ACTUAL/WAR classify member weights
 * with the active scheme, so a generation from a different weight definition is withheld (UNKNOWN)
 * rather than compared with counts built under other boundaries. The generation stays readable.
 */
export function resolveNativeComparisonInterpretation(
  native: NativeReferenceRead,
): NativeCompositionInterpretation | null {
  const interpretation = resolveNativeCompositionInterpretation(native);
  if (!interpretation) return null;
  return computeCompoWeightSchemeFingerprint(interpretation.scheme) === computeCompoWeightSchemeFingerprint(ACTIVE_COMPO_WEIGHT_SCHEME)
    ? interpretation
    : null;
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
  const referenceEvidence = [...targets.values()].some((target) => target.reasonCode === NATIVE_REFERENCE_ESTIMATE_REASON_CODE)
    ? "ESTIMATED" as const
    : "DIRECT" as const;
  return { status: "SUPPORTED", bandOrdinal, score, reason: null, deltaByBucket, referenceEvidence };
}

export const NATIVE_COMPO_COMPARISON_BUCKETS = NATIVE_PROVISIONAL_COMPOSITION_PROFILE.buckets.map(
  (bucket) => bucket.id,
);
