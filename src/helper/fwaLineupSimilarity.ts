import type { CompoActualStateClanContext } from "../services/CompoActualStateService";
import { buildCompoActualCompletionInput } from "./compoActualCompletionInput";
import {
  COMPO_SIMILAR_CORE_POLICY,
  createCompoRosterScorer,
  type CompoReferencePopulation,
} from "./compoRosterScoring";
import { isNativeReferenceExpired } from "./nativeHeatMapRefExpiry";

export type FwaLineupSimilarity = Readonly<{
  algorithmVersion: typeof COMPO_SIMILAR_CORE_POLICY.policyVersion;
  similarCount: number;
  referenceCount: number;
}>;

/** Compare only current, confirmed 50-account ACTUAL evidence, never a projected completion. */
export function scoreFwaLineupSimilarity(
  clan: CompoActualStateClanContext,
  population: CompoReferencePopulation,
  asOf: Date,
): FwaLineupSimilarity | null {
  const input = buildCompoActualCompletionInput(clan);
  const evaluationAt = new Date(population.provenance.evaluationAtIso);
  const publishedAt = Date.parse(population.provenance.publishedAtIso ?? "");
  if (
    input.membership !== "confirmed" ||
    !Number.isFinite(publishedAt) || publishedAt > asOf.getTime() ||
    evaluationAt.getTime() > asOf.getTime() ||
    population.provenance.expired || isNativeReferenceExpired(evaluationAt, asOf)
  ) return null;
  const score = createCompoRosterScorer(population, { excludeClanTag: clan.clanTag }).evaluate(input.members);
  if (score.status !== "SCORED") return null;
  return {
    algorithmVersion: COMPO_SIMILAR_CORE_POLICY.policyVersion,
    similarCount: score.similarCount,
    referenceCount: score.referenceCount,
  };
}

/** Whole percentages for quick scans without making a small, nonzero count read as zero. */
export function formatFwaLineupSimilarity(value: FwaLineupSimilarity | null): string {
  if (value === null) return "n/a";
  const whole = Math.round(value.similarCount * 100 / value.referenceCount);
  const percent = value.similarCount > 0 && whole === 0
    ? "<1"
    : value.similarCount < value.referenceCount && whole === 100 ? ">99" : String(whole);
  return `${percent}% (${value.similarCount} of ${value.referenceCount})`;
}
