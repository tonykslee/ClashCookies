/**
 * Purpose: a lineup similarity as stored and shown, apart from computing it, so a process that only reads captures
 * loads none of the scoring inputs. Pure.
 */
import { COMPO_SCORING_MIN_REFERENCE_ROSTERS, COMPO_SIMILAR_CORE_POLICY } from "./compoRosterScoring";

export type FwaLineupSimilarity = Readonly<{
  algorithmVersion: typeof COMPO_SIMILAR_CORE_POLICY.policyVersion;
  similarCount: number;
  referenceCount: number;
  estimated?: boolean;
  missingWeightCount?: number;
  conditionalRange?: Readonly<{ minSimilarCount: number; maxSimilarCount: number }>;
  generationId?: string;
  fenceToken?: string;
  capturedAt?: string;
}>;

/** Whole percentages for quick scans without making a small, nonzero count read as zero. */
export function formatFwaLineupSimilarity(value: FwaLineupSimilarity | null): string {
  if (value === null) return "n/a";
  const whole = Math.round(value.similarCount * 100 / value.referenceCount);
  const percent = value.similarCount > 0 && whole === 0
    ? "<1"
    : value.similarCount < value.referenceCount && whole === 100 ? ">99" : String(whole);
  const estimatePrefix = value.estimated ? "~" : "";
  const range = value.estimated && value.conditionalRange
    ? `; range ${value.conditionalRange.minSimilarCount}–${value.conditionalRange.maxSimilarCount} of ${value.referenceCount}`
    : "";
  return `${estimatePrefix}${percent}% (${value.similarCount} of ${value.referenceCount}${range})`;
}

/** Historical values come only from a versioned, validated sync-time capture. */
export function readCapturedFwaLineupSimilarity(value: unknown): FwaLineupSimilarity | null {
  if (typeof value !== "string") return null;
  try {
    const score = JSON.parse(value)?.fwaLineupSimilarity;
    if (
      score?.algorithmVersion !== COMPO_SIMILAR_CORE_POLICY.policyVersion ||
      !Number.isSafeInteger(score.similarCount) ||
      !Number.isSafeInteger(score.referenceCount) ||
      score.similarCount < 0 || score.referenceCount < COMPO_SCORING_MIN_REFERENCE_ROSTERS ||
      score.similarCount > score.referenceCount ||
      (score.estimated === true && (!Number.isSafeInteger(score.missingWeightCount) || score.missingWeightCount < 1 || score.missingWeightCount > 3 ||
        !score.conditionalRange || !Number.isSafeInteger(score.conditionalRange.minSimilarCount) ||
        !Number.isSafeInteger(score.conditionalRange.maxSimilarCount) || score.conditionalRange.minSimilarCount < 0 ||
        score.conditionalRange.maxSimilarCount > score.referenceCount || score.conditionalRange.minSimilarCount > score.conditionalRange.maxSimilarCount ||
        score.similarCount < score.conditionalRange.minSimilarCount || score.similarCount > score.conditionalRange.maxSimilarCount ||
        typeof score.generationId !== "string" || !score.generationId || typeof score.fenceToken !== "string" || !score.fenceToken ||
        typeof score.capturedAt !== "string" || !Number.isFinite(Date.parse(score.capturedAt)))) ||
      (score.estimated !== undefined && score.estimated !== true && score.estimated !== false) ||
      ((score.generationId !== undefined || score.fenceToken !== undefined || score.capturedAt !== undefined) &&
        (typeof score.generationId !== "string" || !score.generationId || typeof score.fenceToken !== "string" || !score.fenceToken ||
          typeof score.capturedAt !== "string" || !Number.isFinite(Date.parse(score.capturedAt))))
    ) return null;
    return score;
  } catch {
    return null;
  }
}
