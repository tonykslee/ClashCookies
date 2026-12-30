import type { CompoActualStateClanContext } from "../services/CompoActualStateService";
import { buildCompoActualCompletionInput } from "./compoActualCompletionInput";
import { estimatePartialRosterWeights } from "./compoPartialRosterEstimate";
import {
  COMPO_ROSTER_SIZE,
  COMPO_SIMILAR_CORE_POLICY,
  createCompoRosterScorer,
  type CompoReferencePopulation,
} from "./compoRosterScoring";
import { isNativeReferenceExpired } from "./nativeHeatMapRefExpiry";
import type { FwaLineupSimilarity } from "./fwaLineupSimilarityCapture";

export { formatFwaLineupSimilarity, readCapturedFwaLineupSimilarity } from "./fwaLineupSimilarityCapture";
export type { FwaLineupSimilarity };

type LineupMember = Readonly<{ playerTag: string; weight: number | null }>;

/** Up to three vacancies and unknown weights combined; anything more cannot be compared. */
function lineupCandidate(clanTag: string, members: readonly LineupMember[]) {
  if (members.length < COMPO_ROSTER_SIZE - 3 || members.length > COMPO_ROSTER_SIZE) return null;
  const knownWeights = members.flatMap((member) => member.weight !== null && member.weight > 0 ? [member.weight] : []);
  const unknownCount = COMPO_ROSTER_SIZE - knownWeights.length;
  if (unknownCount < 0 || unknownCount > 3) return null;
  return { clanTag, members, knownWeights, unknownCount };
}

function getFwaLineupSimilarityCandidate(clan: CompoActualStateClanContext) {
  const input = buildCompoActualCompletionInput(clan);
  return input.membership === "confirmed" ? lineupCandidate(clan.clanTag, input.members) : null;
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
  return candidate && scoreCandidate(candidate, population, asOf);
}

/** The same comparison for a war roster from the FWA feed: all 50 rows must be there, up to three without a weight. */
export function scoreFwaWarLineupSimilarity(
  clanTag: string,
  members: readonly LineupMember[],
  population: CompoReferencePopulation,
  asOf: Date,
): FwaLineupSimilarity | null {
  const candidate = members.length === COMPO_ROSTER_SIZE ? lineupCandidate(clanTag, members) : null;
  return candidate && scoreCandidate(candidate, population, asOf);
}

function scoreCandidate(
  { clanTag, members, knownWeights, unknownCount }: NonNullable<ReturnType<typeof lineupCandidate>>,
  population: CompoReferencePopulation,
  asOf: Date,
): FwaLineupSimilarity | null {
  const evaluationAt = new Date(population.provenance.evaluationAtIso);
  const publishedAt = Date.parse(population.provenance.publishedAtIso ?? "");
  if (
    !Number.isFinite(publishedAt) || publishedAt > asOf.getTime() ||
    evaluationAt.getTime() > asOf.getTime() ||
    population.provenance.expired || isNativeReferenceExpired(evaluationAt, asOf)
  ) return null;
  const scorer = createCompoRosterScorer(population, { excludeClanTag: clanTag });
  let similarity: FwaLineupSimilarity;
  if (unknownCount === 0) {
    const score = scorer.evaluate(members);
    if (score.status !== "SCORED") return null;
    similarity = { algorithmVersion: COMPO_SIMILAR_CORE_POLICY.policyVersion, similarCount: score.similarCount, referenceCount: score.referenceCount };
  } else {
    if (members.some((member) => member.weight !== null && member.weight <= 0)) return null;
    const estimate = estimatePartialRosterWeights(knownWeights, unknownCount, population.rosters, clanTag);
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

export function fwaSimilarityPercent(value: FwaLineupSimilarity): number {
  return value.similarCount * 100 / value.referenceCount;
}
