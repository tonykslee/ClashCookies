import type { CompoActualStateClanContext } from "../services/CompoActualStateService";
import { buildCompoActualCompletionInput } from "./compoActualCompletionInput";
import { estimatePartialRosterWeights } from "./compoPartialRosterEstimate";
import {
  COMPO_ROSTER_SIZE,
  COMPO_SIMILAR_CORE_POLICY,
  COMPO_SCORING_MIN_REFERENCE_ROSTERS,
  createCompoRosterScorer,
  type CompoReferencePopulation,
} from "./compoRosterScoring";
import { isNativeReferenceExpired } from "./nativeHeatMapRefExpiry";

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

function getFwaLineupSimilarityCandidate(clan: CompoActualStateClanContext) {
  const input = buildCompoActualCompletionInput(clan);
  if (input.membership !== "confirmed" || input.members.length < COMPO_ROSTER_SIZE - 3 || input.members.length > COMPO_ROSTER_SIZE) return null;
  const knownWeights = input.members.flatMap((member) => member.weight !== null && member.weight > 0 ? [member.weight] : []);
  const unknownCount = COMPO_ROSTER_SIZE - knownWeights.length;
  if (unknownCount < 0 || unknownCount > 3) return null;
  return { input, knownWeights, unknownCount };
}

/** True only for coherent confirmed membership with at most three combined vacancies and unknown weights. */
export function hasFwaLineupSimilarityCandidate(clan: CompoActualStateClanContext): boolean {
  return getFwaLineupSimilarityCandidate(clan) !== null;
}

/** Compare a confirmed actual roster; only up to three missing/untrusted weights receive anonymous estimates. */
export function scoreFwaLineupSimilarity(
  clan: CompoActualStateClanContext,
  population: CompoReferencePopulation,
  asOf: Date,
): FwaLineupSimilarity | null {
  const candidate = getFwaLineupSimilarityCandidate(clan);
  if (!candidate) return null;
  const { input, knownWeights, unknownCount } = candidate;
  const evaluationAt = new Date(population.provenance.evaluationAtIso);
  const publishedAt = Date.parse(population.provenance.publishedAtIso ?? "");
  if (
    input.membership !== "confirmed" ||
    !Number.isFinite(publishedAt) || publishedAt > asOf.getTime() ||
    evaluationAt.getTime() > asOf.getTime() ||
    population.provenance.expired || isNativeReferenceExpired(evaluationAt, asOf)
  ) return null;
  const scorer = createCompoRosterScorer(population, { excludeClanTag: clan.clanTag });
  let similarity: FwaLineupSimilarity;
  if (unknownCount === 0) {
    const score = scorer.evaluate(input.members);
    if (score.status !== "SCORED") return null;
    similarity = { algorithmVersion: COMPO_SIMILAR_CORE_POLICY.policyVersion, similarCount: score.similarCount, referenceCount: score.referenceCount };
  } else {
    if (unknownCount > 3 || input.members.some((member) => member.weight !== null && member.weight <= 0)) return null;
    const estimate = estimatePartialRosterWeights(knownWeights, unknownCount, population.rosters, clan.clanTag);
    if (!estimate) return null;
    const low = scorer.evaluateWeights([...knownWeights, ...estimate.low]);
    const middle = scorer.evaluateWeights([...knownWeights, ...estimate.middle]);
    const high = scorer.evaluateWeights([...knownWeights, ...estimate.high]);
    if (low.status !== "SCORED" || middle.status !== "SCORED" || high.status !== "SCORED") return null;
    similarity = {
      algorithmVersion: COMPO_SIMILAR_CORE_POLICY.policyVersion,
      similarCount: middle.similarCount,
      referenceCount: middle.referenceCount,
      estimated: true,
      missingWeightCount: unknownCount,
      conditionalRange: {
        minSimilarCount: Math.min(low.similarCount, middle.similarCount, high.similarCount),
        maxSimilarCount: Math.max(low.similarCount, middle.similarCount, high.similarCount),
      },
    };
  }
  return {
    ...similarity,
    generationId: population.provenance.generationId,
    fenceToken: population.provenance.fenceToken,
    capturedAt: asOf.toISOString(),
  };
}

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

export function fwaSimilarityPercent(value: FwaLineupSimilarity): number {
  return value.similarCount * 100 / value.referenceCount;
}
