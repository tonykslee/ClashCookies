import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createCompoRosterScorer } from "../src/helper/compoRosterScoring";
import { NATIVE_REFERENCE_LEGACY_PROFILE_VERSION } from "../src/helper/nativeHeatMapRefCandidate";
import { NATIVE_REFERENCE_ESTIMATE_REASON_CODE } from "../src/helper/nativeHeatMapRefBands";
import { prisma } from "../src/prisma";
import { captureFwaWarMembersObservation } from "../src/services/fwa-feeds/FwaWarMembersObservationService";
import {
  evaluateFwaWarMembersSourceEvidence,
  parseFwaWarMembersRow,
} from "../src/services/fwa-feeds/FwaWarMembersSourceEvidence";
import { NativeHeatMapRefObservationCandidateService } from "../src/services/NativeHeatMapRefObservationCandidateService";
import { NativeHeatMapRefPopulationService } from "../src/services/NativeHeatMapRefPopulationService";
import {
  buildNativeHeatMapReferencePreview,
  NativeHeatMapReferencePublicationService,
  persistedNativeGenerationContentFingerprintForTest,
} from "../src/services/NativeHeatMapReferencePublicationService";
import { assertDisposableDatabaseUrl, resetDisposableDatabase } from "./helpers/disposableDatabase";

/**
 * Round trip of the reference population through real PostgreSQL: capture, publication and load. Skipped unless
 * HEATMAPREF_POPULATION_PG_TEST_URL is set. Set it up as for nativeHeatMapRefRegeneration.postgres.test.ts, with its
 * own database (for example heatmapref_regen_test_population), because both files empty their tables.
 */
const databaseUrl = process.env.HEATMAPREF_POPULATION_PG_TEST_URL;
if (databaseUrl) {
  // Checked before the shared Prisma client can be pointed at it.
  assertDisposableDatabaseUrl(databaseUrl);
  process.env.DATABASE_URL = databaseUrl;
}

const DAY = 24 * 60 * 60 * 1000;
const RESET_TABLES = [
  "NativeHeatMapReferenceHead", "NativeHeatMapReferencePublicationEvent", "NativeHeatMapReferenceGeneration",
  "FwaWarMembersObservation", "FwaClanCatalog",
];
const reset = () => resetDisposableDatabase(prisma, databaseUrl!, RESET_TABLES);

/** Purpose: retain one clan's 50-player payload through the real parser, evidence evaluation and capture. */
async function capture(clan: number, weight: number, at: Date) {
  const clanTag = `#2PP${"YLQGRJCUV0289"[clan]}`;
  const rawRows = Array.from({ length: 50 }, (_, index) => ({
    clanTag,
    tag: `#2QQ${clan}P${index}`,
    name: `member ${index}`,
    position: index + 1,
    townHall: 17,
    // Two missing weights per clan, so resolution by rank is part of the round trip.
    weight: index === 20 || index === 21 ? 0 : weight,
    opponentTag: "#2OPPONENT",
  }));
  const rows = rawRows.flatMap((raw) => parseFwaWarMembersRow(raw, clanTag).row ?? []);
  const evidence = evaluateFwaWarMembersSourceEvidence({
    sourceUrl: "https://example.test",
    sourceWarNo: 1,
    clanTag,
    observedAt: at,
    ingestedAt: at,
    rawPayloadIsArray: true,
    rawRows,
    acceptedRows: rows,
  });
  await prisma.$transaction((tx) => captureFwaWarMembersObservation(tx, { clanTag, rows, evidence }));
  await prisma.fwaClanCatalog.create({ data: { clanTag, name: clanTag, lastSeenAt: at, lastSyncedAt: at } });
}

async function publish(weights: readonly number[]) {
  const evaluationAt = new Date();
  const at = new Date(evaluationAt.getTime() - 60 * 60 * 1000);
  for (const [clan, weight] of weights.entries()) await capture(clan, weight, at);
  const candidate = await new NativeHeatMapRefObservationCandidateService(prisma).generate({
    evaluationAt,
    eraPolicy: {
      policyId: "fwa-native-current-era",
      policyVersion: "explicit-window-v1",
      eraStartIso: new Date(evaluationAt.getTime() - 30 * DAY).toISOString(),
      eraEndIso: evaluationAt.toISOString(),
    },
  });
  await expect(new NativeHeatMapReferencePublicationService(prisma).publish({
    candidate,
    preview: buildNativeHeatMapReferencePreview(candidate, { requestKey: "population" }),
    requestKey: "population",
    actorDiscordUserId: null,
    expectedGenerationId: null,
    expectedFenceToken: 0n,
  })).resolves.toMatchObject({ published: true });
}

const load = () => new NativeHeatMapRefPopulationService(prisma).loadCurrent();
const readGeneration = () =>
  prisma.nativeHeatMapReferenceGeneration.findFirstOrThrow({
    include: { bands: true, buckets: true, targets: true, lineage: true },
  });

// Totals of 8.25M, 8.35M and 8.45M: the middle band has too few clans and is estimated from its neighbours.
const SPARSE_COHORT = [...Array<number>(5).fill(165_000), 167_000, 167_000, ...Array<number>(5).fill(169_000)];

describe.skipIf(!databaseUrl)("reference population against real PostgreSQL", () => {
  beforeEach(reset);
  afterAll(async () => { await reset(); await prisma.$disconnect(); });

  it("round-trips a genuine publication with direct and estimated bands", async () => {
    await publish(SPARSE_COHORT);
    const generation = await readGeneration();
    expect(generation.targets.some((target) => target.reasonCode === NATIVE_REFERENCE_ESTIMATE_REASON_CODE)).toBe(true);
    const result = await load();
    if (result.status !== "AVAILABLE") throw new Error(result.reason);
    expect(result.population.rosters).toHaveLength(SPARSE_COHORT.length);
    const members = Array.from({ length: 50 }, (_, index) => ({ playerTag: `#M${index}`, weight: 167_000 }));
    expect(createCompoRosterScorer(result.population).evaluate(members)).toMatchObject({
      status: "SCORED",
      referenceCount: SPARSE_COHORT.length,
    });
  });

  it("is UNKNOWN after a same-band change to a retained member", async () => {
    await publish(SPARSE_COHORT);
    const member = await prisma.fwaWarMembersObservationMember.findFirstOrThrow({ where: { rawWeight: 165_000 } });
    await prisma.fwaWarMembersObservationMember.update({ where: { id: member.id }, data: { rawWeight: 166_000 } });
    expect(await load()).toEqual({ status: "UNKNOWN", reason: "reference_lineage_evidence_mismatch" });
  });

  it("loads a historical direct-only v2 generation", async () => {
    await publish(Array<number>(6).fill(165_000));
    const generation = await readGeneration();
    const historical = { ...generation, profileVersion: NATIVE_REFERENCE_LEGACY_PROFILE_VERSION };
    await prisma.nativeHeatMapReferenceGeneration.update({
      where: { generationId: generation.generationId },
      data: {
        profileVersion: historical.profileVersion,
        contentFingerprint: persistedNativeGenerationContentFingerprintForTest(historical),
      },
    });
    const result = await load();
    expect(result).toMatchObject({
      status: "AVAILABLE",
      population: { provenance: { profileVersion: NATIVE_REFERENCE_LEGACY_PROFILE_VERSION } },
    });
  });
});
