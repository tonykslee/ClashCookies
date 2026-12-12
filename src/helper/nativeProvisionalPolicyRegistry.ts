/**
 * Native provisional scoring policy per weight-scheme version. Policy is data kept apart from the
 * weight scheme: registering a scheme and its policy here is all a new scheme needs for consumers
 * to derive its profile. A scheme without an entry is readable but not scorable (UNKNOWN).
 */
/** Per-native-bucket calculation policy; scoring policy is data, separate from the weight scheme. */
export type NativeProvisionalBucketPolicy = Readonly<{
  deviationPenalty: number;
  representativeWeight: number;
  displayLabel?: string;
}>;

export type NativeProvisionalPolicy = Readonly<{
  profileId: string;
  policyVersion: string;
  buckets: Readonly<Record<string, NativeProvisionalBucketPolicy>>;
}>;

/** Provisional native scoring policy for the v1 weight scheme (unchanged from the verified baseline). */
export const NATIVE_PROVISIONAL_POLICY_V1: NativeProvisionalPolicy = Object.freeze({
  profileId: "native-provisional-v1",
  policyVersion: "native-provisional-v1-calculation-1",
  buckets: Object.freeze({
    TH19: { deviationPenalty: 6, representativeWeight: 185000 },
    TH18: { deviationPenalty: 5, representativeWeight: 175000 },
    TH17: { deviationPenalty: 4, representativeWeight: 165000 },
    TH16: { deviationPenalty: 3, representativeWeight: 155000 },
    TH15: { deviationPenalty: 2, representativeWeight: 145000 },
    TH14: { deviationPenalty: 1.5, representativeWeight: 135000 },
    TH13: { deviationPenalty: 1, representativeWeight: 125000 },
    TH12: { deviationPenalty: 0.8, representativeWeight: 115000 },
    TH11: { deviationPenalty: 0.6, representativeWeight: 100500 },
    TH10_OR_LOWER: { deviationPenalty: 0.5, representativeWeight: 57000, displayLabel: "TH10 or lower" },
  }),
});

/** Policy by `CompoWeightScheme.version`; entries are append-only like the scheme registry. */
export const NATIVE_PROVISIONAL_POLICY_BY_SCHEME_VERSION: Readonly<Record<string, NativeProvisionalPolicy>> = {
  v1: NATIVE_PROVISIONAL_POLICY_V1,
};
