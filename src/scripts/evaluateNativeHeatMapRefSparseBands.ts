/**
 * Purpose: read-only held-out comparison of sparse-band estimators over the retained-observation cohort.
 * It writes no data and issues no upstream requests; it prints one JSON report with the evidence it was given.
 *
 * Usage: ts-node src/scripts/evaluateNativeHeatMapRefSparseBands.ts --evaluation-at <ISO> [--minimum-held-out <n>] [--repeats <n>]
 */
import {
  NATIVE_REFERENCE_BUCKET_REGISTRY,
  NATIVE_REFERENCE_DEFAULT_SAMPLE_THRESHOLD,
  NATIVE_REFERENCE_ERA_POLICY_VERSION,
  evaluateNativeReferenceCohort,
} from "../helper/nativeHeatMapRefCandidate";
import {
  DEFAULT_NATIVE_REFERENCE_BAND_LAYOUT_POLICY,
  bandIndexForTotalWeight,
} from "../helper/nativeHeatMapRefBands";
import { evaluateSparseBandEstimators } from "../helper/nativeHeatMapRefSparseEvaluation";

const WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

function option(argv: readonly string[], name: string): string | null {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] ?? null : null;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  try {
    const evaluationAt = option(argv, "--evaluation-at");
    if (!evaluationAt || new Date(evaluationAt).toISOString() !== evaluationAt) throw new Error("invalid --evaluation-at");
    const minimumHeldOutRosters = Number(option(argv, "--minimum-held-out") ?? 10);
    const repeats = Number(option(argv, "--repeats") ?? 200);
    if (!Number.isInteger(minimumHeldOutRosters) || minimumHeldOutRosters < 2 || !Number.isInteger(repeats) || repeats < 1) throw new Error("invalid numeric option");
    const eraStartIso = new Date(new Date(evaluationAt).getTime() - WINDOW_MS).toISOString();
    const eraPolicy = { policyId: "fwa-native-current-era", policyVersion: NATIVE_REFERENCE_ERA_POLICY_VERSION, eraStartIso, eraEndIso: evaluationAt };
    const { NativeHeatMapRefObservationCandidateService } = await import("../services/NativeHeatMapRefObservationCandidateService");
    const started = process.hrtime.bigint();
    const context = await new NativeHeatMapRefObservationCandidateService().generateWithContext({ evaluationAt, eraPolicy, replay: true });
    const generationMs = Number(process.hrtime.bigint() - started) / 1e6;
    const cohort = evaluateNativeReferenceCohort({
      sourceRosters: context.sourceRosters,
      bandDefinitions: context.artifact.bandDefinitions,
      eraPolicy,
      evaluationAt,
    });
    const width = context.artifact.bandLayout?.widthWeight ?? DEFAULT_NATIVE_REFERENCE_BAND_LAYOUT_POLICY.widthWeight;
    const rosters = cohort.qualified.flatMap((roster) => {
      const bandIndex = bandIndexForTotalWeight(roster.totalEffectiveWeight, width);
      return bandIndex === null ? [] : [{ bandIndex, counts: roster.bucketCounts }];
    });
    const evaluationStarted = process.hrtime.bigint();
    const report = evaluateSparseBandEstimators({
      rosters,
      bucketIds: NATIVE_REFERENCE_BUCKET_REGISTRY.map((bucket) => bucket.id),
      supportThreshold: NATIVE_REFERENCE_DEFAULT_SAMPLE_THRESHOLD,
      minimumHeldOutRosters,
      repeats,
    });
    console.log(JSON.stringify({
      evidence: "retained_observations_replay_unverified_source_binding",
      evaluationAt,
      qualifiedRosterCount: rosters.length,
      candidateGenerationMs: Math.round(generationMs),
      evaluationMs: Math.round(Number(process.hrtime.bigint() - evaluationStarted) / 1e6),
      peakRssMiB: Math.round(process.memoryUsage().rss / 1048576),
      report,
    }, null, 2));
  } catch {
    console.error("Sparse-band evaluation failed: invalid arguments or unavailable local retained observations.");
    process.exitCode = 1;
  } finally {
    try {
      const { getPrismaClient } = await import("../prisma");
      await getPrismaClient().$disconnect();
    } catch {
      // Cleanup failure must not replace the sanitized result.
    }
  }
}

void main();
