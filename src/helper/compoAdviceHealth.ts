/**
 * Purpose: a plain-language reading of the similar share (#2162). Pure.
 *
 * The labels are exploratory guidelines relative to the reference population, not mismatch probabilities and not
 * restrictions. The cut points follow the public Dec 10 sample, where the 10th percentile, 25th percentile and median
 * clan were similar to about 8%, 17% and 30% of the others (docs/diagnostics/compo-tools-intent-assessment.md). The same
 * leave-one-out distribution of the live population is reported by `native-reference advice-status`.
 */
import {
  createCompoRosterScorer,
  type CompoReferencePopulation,
} from "./compoRosterScoring";
import { ACTIVE_COMPO_WEIGHT_SCHEME, type CompoWeightScheme } from "./compoWeightScheme";

export type CompoHealthLabel = "Strong" | "Comfortable" | "Caution" | "Concern";

export const COMPO_HEALTH_GUIDELINES: ReadonlyArray<Readonly<{ label: CompoHealthLabel; minShare: number }>> =
  Object.freeze([
    { label: "Strong", minShare: 0.3 },
    { label: "Comfortable", minShare: 0.17 },
    { label: "Caution", minShare: 0.08 },
    { label: "Concern", minShare: 0 },
  ]);

export function compoHealthLabel(similarShare: number): CompoHealthLabel {
  return COMPO_HEALTH_GUIDELINES.find((guideline) => similarShare >= guideline.minShare)!.label;
}

export type CompoLeaveOneOutShares = Readonly<{
  /** Reference rosters that could be scored against the others. */
  rosterCount: number;
  p10: number;
  p25: number;
  median: number;
  p75: number;
}>;

/** Purpose: how similar each reference roster is to all the others, the yardstick the health labels are read against. */
export function summarizeCompoLeaveOneOutShares(
  population: CompoReferencePopulation,
  scheme: CompoWeightScheme = ACTIVE_COMPO_WEIGHT_SCHEME,
): CompoLeaveOneOutShares | null {
  const shares = population.rosters
    .flatMap((roster) => {
      const result = createCompoRosterScorer(population, { scheme, excludeClanTag: roster.clanTag }).evaluate(
        roster.weights.map((weight, index) => ({ playerTag: `#${index}`, weight })),
      );
      return result.status === "SCORED" ? [result.similarShare] : [];
    })
    .sort((left, right) => left - right);
  if (shares.length === 0) return null;
  // Nearest-rank percentile: always a share some reference roster really has.
  const at = (fraction: number) => shares[Math.max(0, Math.ceil(fraction * shares.length) - 1)]!;
  return { rosterCount: shares.length, p10: at(0.1), p25: at(0.25), median: at(0.5), p75: at(0.75) };
}
