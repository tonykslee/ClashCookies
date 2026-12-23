/**
 * Purpose: persist a native generation shaped like the ones published before aligned bands (`native-reference-v2` over
 * the seed layout, including its open-ended `<=7.2M` and `>8.4M` bands). Current publication cannot create one.
 */
import type { PrismaClient } from "@prisma/client";
import { NativeHeatMapRefObservationCandidateService } from "../../src/services/NativeHeatMapRefObservationCandidateService";
import {
  buildNativeHeatMapReferencePreview,
  persistedNativeGenerationContentFingerprintForTest,
} from "../../src/services/NativeHeatMapReferencePublicationService";
import { HEAT_MAP_REF_SEED_ROWS } from "../../src/services/HeatMapRefSeedData";
import { NATIVE_REFERENCE_LEGACY_PROFILE_VERSION } from "../../src/helper/nativeHeatMapRefCandidate";

const DAY = 24 * 60 * 60 * 1000;

/** Store that generation from the current retained evidence, make it the head and return its id. */
export async function seedHistoricalSeedLayoutHead(
  db: PrismaClient,
  candidates: Pick<NativeHeatMapRefObservationCandidateService, "generate">,
  evaluationAt: Date,
): Promise<string> {
  const candidate = await candidates.generate({
    evaluationAt,
    eraPolicy: {
      policyId: "fwa-native-current-era",
      policyVersion: "explicit-window-v1",
      eraStartIso: new Date(evaluationAt.getTime() - 30 * DAY).toISOString(),
      eraEndIso: evaluationAt.toISOString(),
    },
    bandDefinitions: HEAT_MAP_REF_SEED_ROWS.map(({ weightMinInclusive, weightMaxInclusive }) => ({ weightMinInclusive, weightMaxInclusive })),
  });
  const preview = buildNativeHeatMapReferencePreview(candidate, { requestKey: "historical" });
  const { bands, buckets, targets, lineage, ...header } = preview;
  const stored = {
    ...header,
    profileVersion: NATIVE_REFERENCE_LEGACY_PROFILE_VERSION,
    bands: bands.map((band, ordinal) => ({ ordinal, ...band })),
    buckets: buckets.map((bucket, ordinal) => ({ ordinal, bucketId: bucket.bucketId, sourceBucketIds: bucket.sourceBucketIds })),
    targets,
    lineage,
  };
  const { generationId } = await db.nativeHeatMapReferenceGeneration.create({
    data: {
      profileId: stored.profileId,
      profileVersion: stored.profileVersion,
      policyId: stored.policyId,
      policyVersion: stored.policyVersion,
      sampleThreshold: stored.sampleThreshold,
      minimumDirectWeightAnchors: stored.minimumDirectWeightAnchors,
      authorityStatus: stored.authorityStatus,
      sourceCategory: stored.sourceCategory,
      evidenceTrust: stored.evidenceTrust,
      coverageStatus: stored.coverageStatus,
      evaluationAt: stored.evaluationAt,
      eraPolicyId: stored.eraPolicyId,
      eraPolicyVersion: stored.eraPolicyVersion,
      eraStart: stored.eraStart,
      eraEnd: stored.eraEnd,
      status: "VERIFIED",
      bucketDefinitionFingerprint: stored.bucketDefinitionFingerprint,
      sourceLineageFingerprint: stored.sourceLineageFingerprint,
      contentFingerprint: persistedNativeGenerationContentFingerprintForTest(stored),
      requestKey: "historical",
      candidateFingerprint: stored.candidateFingerprint,
      verifiedAt: evaluationAt,
    },
  });
  await db.nativeHeatMapReferenceGenerationBand.createMany({ data: stored.bands.map((row) => ({ generationId, ...row })) });
  await db.nativeHeatMapReferenceGenerationBucket.createMany({ data: stored.buckets.map((row) => ({ generationId, ...row })) as never });
  await db.nativeHeatMapReferenceTarget.createMany({ data: stored.targets.map((row) => ({ generationId, ...row })) });
  await db.nativeHeatMapReferenceLineage.createMany({ data: stored.lineage.map((row) => ({ generationId, ...row })) as never });
  const key = { profileId: stored.profileId, policyVersion: stored.policyVersion };
  const head = { generationId, generationProfileId: stored.profileId, generationPolicyVersion: stored.policyVersion, fenceToken: 1n };
  await db.nativeHeatMapReferenceHead.upsert({
    where: { profileId_policyVersion: key },
    create: { ...key, ...head },
    update: head,
  });
  await db.nativeHeatMapReferencePublicationEvent.create({
    data: { ...key, generationId, eventType: "PUBLISHED", requestKey: "historical", previousFenceToken: 0n, newFenceToken: 1n },
  });
  return generationId;
}
