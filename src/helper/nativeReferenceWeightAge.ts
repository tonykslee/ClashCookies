/** Clan weight submissions older than this are stale unless retained observations show newer values. */
export const NATIVE_REFERENCE_WEIGHT_MAX_AGE_DAYS = 30;

const WEIGHT_MAX_AGE_MS = NATIVE_REFERENCE_WEIGHT_MAX_AGE_DAYS * 24 * 60 * 60 * 1000;

export const NATIVE_REFERENCE_WEIGHT_AGE_CLASSES = [
  "DATED",
  "RECENTLY_CHANGED",
  "AGE_UNKNOWN",
  "AGE_CONFLICTING",
  "STALE",
] as const;

export type NativeReferenceWeightAgeClass = (typeof NATIVE_REFERENCE_WEIGHT_AGE_CLASSES)[number];

/** Purpose: return the oldest instant at which weight evidence still counts as recent for a cutoff. */
export function nativeReferenceWeightRecencyFloor(evaluationAt: Date): Date {
  return new Date(evaluationAt.getTime() - WEIGHT_MAX_AGE_MS);
}

/** Purpose: accept a clan submission date only when it is valid evidence as of the cutoff. */
export function usableClanSubmissionDate(value: Date | string | null | undefined, evaluationAt: Date): Date | null {
  if (value === null || value === undefined) return null;
  const parsed = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(parsed.getTime()) || parsed.getTime() > evaluationAt.getTime()) return null;
  return parsed;
}

/**
 * Purpose: classify roster weight age from the clan submission date and observed value changes.
 * The roster observation date only orders the two events; it is never treated as proof of new weights.
 */
export function classifyNativeReferenceWeightAge(input: {
  clanSubmittedAt: Date | null;
  rosterFirstObservedAt: Date;
  evaluationAt: Date;
  weightChangeObserved: boolean;
}): NativeReferenceWeightAgeClass {
  const { clanSubmittedAt, rosterFirstObservedAt, evaluationAt, weightChangeObserved } = input;
  if (!clanSubmittedAt) return weightChangeObserved ? "RECENTLY_CHANGED" : "AGE_UNKNOWN";
  if (clanSubmittedAt.getTime() > rosterFirstObservedAt.getTime()) return "AGE_UNKNOWN";
  if (clanSubmittedAt.getTime() >= nativeReferenceWeightRecencyFloor(evaluationAt).getTime()) return "DATED";
  return weightChangeObserved ? "AGE_CONFLICTING" : "STALE";
}
