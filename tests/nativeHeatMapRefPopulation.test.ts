import { CompoOperationalReferenceService } from "../src/services/CompoOperationalReferenceService";
import { NATIVE_REFERENCE_PROFILE_ID } from "../src/helper/nativeHeatMapRefCandidate";
import { NATIVE_REFERENCE_POLICY_VERSION } from "../src/services/NativeHeatMapReferencePublicationService";
import { describe, expect, it, vi } from "vitest";
import { createCompoRosterScorer } from "../src/helper/compoRosterScoring";
import { fwaWarMembersFixtureDefaults } from "./helpers/nativePopulationFixture";
import { NativeHeatMapRefObservationCandidateService } from "../src/services/NativeHeatMapRefObservationCandidateService";
import { NativeHeatMapRefPopulationService } from "../src/services/NativeHeatMapRefPopulationService";
import {
  buildNativeHeatMapReferencePreview,
  persistedNativeGenerationContentFingerprintForTest,
} from "../src/services/NativeHeatMapReferencePublicationService";
import { fakeRetainedObservationDb } from "./helpers/fakeRetainedObservationDb";

const { evaluationAt, eraPolicy, observation, rosterFingerprint } = fwaWarMembersFixtureDefaults;

/** Purpose: publish a generation in memory through the real candidate and preview pipeline. */
async function publish(
  rows: ReturnType<typeof observation>[],
  deferred: { scopeClanTag: string; weights: Record<string, number> } | null = null,
) {
  const fake = fakeRetainedObservationDb(rows);
  const candidate = await new NativeHeatMapRefObservationCandidateService(
    fake.db,
    vi.fn().mockResolvedValue(new Map(deferred ? [[
      deferred.scopeClanTag,
      new Map(Object.entries(deferred.weights).map(([playerTag, deferredWeight]) => [
        playerTag,
        { deferredWeight, createdAt: rows[0]!.observedAt },
      ])),
    ]] : [])),
    { now: () => evaluationAt },
  ).generate({
    evaluationAt,
    eraPolicy,
    defermentScope: deferred ? { guildId: "guild", clanTag: deferred.scopeClanTag } : undefined,
  });
  const preview = buildNativeHeatMapReferencePreview(candidate);
  const { bands, buckets, targets, lineage, ...header } = preview;
  const generation = {
    ...header,
    generationId: "gen-1",
    status: "VERIFIED",
    requestKey: "request",
    bands: bands.map((band, ordinal) => ({ ordinal, ...band })),
    buckets: buckets.map((bucket, ordinal) => ({ ordinal, ...bucket })),
    targets: [...targets],
    lineage: lineage.map((row) => ({ ...row })),
  };
  const findHead = vi.fn(async () => ({
    generationId: "gen-1" as string | null,
    generationProfileId: NATIVE_REFERENCE_PROFILE_ID as string,
    generationPolicyVersion: NATIVE_REFERENCE_POLICY_VERSION as string,
    fenceToken: 2n,
  }));
  const db = {
    nativeHeatMapReferenceHead: { findUnique: findHead },
    nativeHeatMapReferenceGeneration: { findUnique: vi.fn(async () => generation) },
    fwaWarMembersObservation: fake.db.fwaWarMembersObservation,
  };
  /** Recompute the generation checksum, so only the loader's own checks can notice an alteration. */
  const reseal = () => {
    generation.contentFingerprint = persistedNativeGenerationContentFingerprintForTest(generation as never);
  };
  return { rows, generation, findHead, reseal, service: new NativeHeatMapRefPopulationService(db as never) };
}

/** Six clean clans, one with two missing weights, and one without enough direct anchors to qualify. */
function cohort() {
  return [
    ...Array.from({ length: 5 }, (_, index) => observation(`#CLAN${index}`, () => 165_000)),
    observation("#GAPS", (index) => (index === 3 || index === 4 ? 0 : 165_000)),
    observation("#THIN", (index) => (index === 49 ? 165_000 : 0)),
  ];
}

describe("reference population behind the current generation", () => {
  it("stops after an in-flight head read when capture times out", async () => {
    const { service, findHead } = await publish(cohort());
    const controller = new AbortController();
    const pending = service.loadCurrent({ now: evaluationAt, signal: controller.signal });
    expect(findHead).toHaveBeenCalledTimes(1);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  });

  it("rebuilds exactly the qualifying rosters, with the shared weight resolution", async () => {
    const { service } = await publish(cohort());
    const result = await service.loadCurrent({ now: evaluationAt });
    if (result.status !== "AVAILABLE") throw new Error(result.reason);
    expect(result.population.rosters.map((roster) => roster.clanTag).sort()).toEqual(
      ["#CLAN0", "#CLAN1", "#CLAN2", "#CLAN3", "#CLAN4", "#GAPS"],
    );
    expect(result.population.rosters.every((roster) => roster.weights.every((weight) => weight === 165_000))).toBe(true);
    expect(result.population.provenance).toMatchObject({ generationId: "gen-1", fenceToken: "2", expired: false });

    const roster = Array.from({ length: 50 }, (_, index) => ({ playerTag: `#M${index}`, weight: 165_000 }));
    expect(createCompoRosterScorer(result.population).evaluate(roster)).toMatchObject({
      status: "SCORED",
      referenceCount: 6,
      similarCount: 6,
      score: 1,
    });
  });

  it("carries the same generation's band targets for the comparison table", async () => {
    const { service, generation } = await publish(cohort());
    const result = await service.loadCurrent({ now: evaluationAt });
    if (result.status !== "AVAILABLE") throw new Error(result.reason);
    const bands = result.population.bands!;
    expect(bands).toHaveLength(generation.bands.length);
    const supported = bands.find((band) => band.targets.TH17 !== null)!;
    expect(supported.targets.TH17).toBe(50);
    expect(supported.estimated).toBe(false);
    expect(8_250_000).toBeGreaterThanOrEqual(supported.weightMinInclusive);
    expect(8_250_000).toBeLessThanOrEqual(supported.weightMaxInclusive);
  });

  it("catches retained evidence altered under an unchanged head, for readiness and requests alike", async () => {
    const published = await publish(cohort());
    const reference = new CompoOperationalReferenceService({
      settings: { get: async () => "enabled", set: async () => undefined },
      populations: published.service,
      now: () => evaluationAt,
    });
    expect((await reference.load()).status).toBe("ELIGIBLE");
    expect(published.findHead).toHaveBeenCalledTimes(1);

    // The fake serves these member objects by reference, so this is a stored weight changing after a good load.
    published.rows[0]!.members[0]!.rawWeight = 140_000;

    for (const result of [await reference.load(), await reference.evaluate()]) {
      expect(result).toMatchObject({ status: "UNAVAILABLE", reason: "reference_lineage_evidence_mismatch" });
    }
  });

  it("marks an old generation expired without hiding it", async () => {
    const { service } = await publish(cohort());
    const result = await service.loadCurrent({ now: new Date("2027-01-01T00:00:00.000Z") });
    expect(result).toMatchObject({ status: "AVAILABLE", population: { provenance: { expired: true } } });
  });

  it("is UNKNOWN without a published head", async () => {
    const { service, findHead } = await publish(cohort());
    findHead.mockResolvedValue({ generationId: null, fenceToken: 3n });
    expect(await service.loadCurrent()).toEqual({ status: "UNKNOWN", reason: "native_head_unavailable" });
  });

  it.each([
    ["profile", { generationProfileId: "another-profile" }],
    ["policy", { generationPolicyVersion: "another-policy" }],
  ])("is UNKNOWN when the head names another %s", async (_label, mismatch) => {
    const { service, findHead } = await publish(cohort());
    findHead.mockResolvedValue({ ...(await findHead()), ...mismatch });
    expect(await service.loadCurrent()).toEqual({ status: "UNKNOWN", reason: "native_head_profile_policy_mismatch" });
  });

  it("is UNKNOWN when the stored generation fails integrity validation", async () => {
    const { service, generation } = await publish(cohort());
    generation.lineage[0]!.inputDigest = "altered";
    expect(await service.loadCurrent()).toEqual({ status: "UNKNOWN", reason: "native_generation_integrity_mismatch" });
  });

  type Rows = ReturnType<typeof cohort>;
  /** The loader over altered retained rows; the fake indexes rows when created, so it is rebuilt. */
  function reload(published: Awaited<ReturnType<typeof publish>>, rows: Rows) {
    return new NativeHeatMapRefPopulationService({
      nativeHeatMapReferenceHead: { findUnique: published.findHead },
      nativeHeatMapReferenceGeneration: { findUnique: vi.fn(async () => published.generation) },
      fwaWarMembersObservation: fakeRetainedObservationDb(rows).db.fwaWarMembersObservation,
    } as never).loadCurrent({ now: evaluationAt });
  }
  const lineageOf = (published: Awaited<ReturnType<typeof publish>>, row: Rows[number]) =>
    published.generation.lineage.find((entry) => entry.observationId === row.id)!;
  /** Make altered rows look self-consistent: new observation and lineage fingerprints, new checksum. */
  function resealRow(published: Awaited<ReturnType<typeof publish>>, row: Rows[number]) {
    row.rosterFingerprint = rosterFingerprint(row.clanTag, row.members);
    lineageOf(published, row).observationContentFingerprint = row.rosterFingerprint;
    published.reseal();
  }

  it.each<[string, (rows: Rows) => void]>([
    ["a missing observation", (rows) => { rows[0]!.id = "gone"; }],
    ["a changed stored fingerprint", (rows) => { rows[0]!.rosterFingerprint = "other"; }],
    ["a same-band weight change", (rows) => { rows[0]!.members[0]!.rawWeight = 166_000; }],
    ["swapped positions", (rows) => { rows[0]!.members[0]!.position = 2; rows[0]!.members[1]!.position = 1; }],
    ["a changed player", (rows) => { rows[0]!.members[0]!.playerTag = "#SOMEONE"; }],
    ["a changed town hall", (rows) => { rows[0]!.members[0]!.townHall = 16; }],
  ])("is UNKNOWN for %s under an unchanged stored fingerprint", async (_label, alter) => {
    const rows = cohort();
    const published = await publish(rows);
    alter(rows);
    expect(await reload(published, rows)).toEqual({ status: "UNKNOWN", reason: "reference_lineage_evidence_mismatch" });
  });

  it.each<[string, (rows: Rows) => void]>([
    ["a repeated player", (rows) => { rows[0]!.members[1]!.playerTag = rows[0]!.members[0]!.playerTag; }],
    ["a repeated position", (rows) => { rows[0]!.members[1]!.position = 1; }],
    ["a position outside the roster", (rows) => { rows[0]!.members[0]!.position = 51; }],
    ["a foreign member row", (rows) => { rows[0]!.members[0]!.observationId = "other"; }],
    ["49 members", (rows) => { rows[0]!.members.pop(); }],
  ])("is UNKNOWN for %s even with a matching fingerprint", async (_label, alter) => {
    const rows = cohort();
    const published = await publish(rows);
    alter(rows);
    resealRow(published, rows[0]!);
    expect(await reload(published, rows)).toEqual({ status: "UNKNOWN", reason: "reference_roster_invalid" });
  });

  it("is UNKNOWN when two references are the same clan or the same observation", async () => {
    const rows = cohort();
    const sameClan = await publish(rows);
    rows[1]!.clanTag = rows[0]!.clanTag.toLowerCase();
    resealRow(sameClan, rows[1]!);
    expect(await reload(sameClan, rows)).toEqual({ status: "UNKNOWN", reason: "reference_identity_duplicate" });

    const sameObservation = await publish(cohort());
    const [first, second] = sameObservation.generation.lineage;
    second!.observationId = first!.observationId;
    sameObservation.reseal();
    expect(await sameObservation.service.loadCurrent()).toEqual({ status: "UNKNOWN", reason: "reference_identity_duplicate" });
  });

  it("is UNKNOWN when recorded weight provenance differs from the resolved evidence", async () => {
    const published = await publish(cohort());
    published.generation.lineage[0]!.weightProvenance = { RAW: 49, DEFERRED: 0, ESTIMATED: 1, UNRESOLVED: 0 };
    published.reseal();
    expect(await published.service.loadCurrent()).toEqual({ status: "UNKNOWN", reason: "reference_lineage_evidence_mismatch" });
  });

  it("is UNKNOWN when the rebuilt rosters do not reproduce the recorded band samples", async () => {
    const published = await publish(cohort());
    for (const target of published.generation.targets) {
      if (target.sampleCount === 0) continue;
      target.sampleCount += 1;
      target.qualifyingClanCount += 1;
    }
    published.reseal();
    expect(await published.service.loadCurrent()).toEqual({ status: "UNKNOWN", reason: "reference_population_mismatch" });
  });
});

describe("deferment-scoped generations", () => {
  const scoped = (weights: Record<string, number>) => publish(cohort(), { scopeClanTag: "#GAPS", weights });

  it("is UNKNOWN when deferred weights were used, without reading current deferments", async () => {
    const { service } = await scoped({ "#PLAYER4": 165_000 });
    expect(await service.loadCurrent()).toEqual({ status: "UNKNOWN", reason: "reference_deferment_not_reconstructable" });
  });

  it("is rebuilt when the scope applied no deferred weight", async () => {
    const { service } = await scoped({});
    expect(await service.loadCurrent({ now: evaluationAt })).toMatchObject({ status: "AVAILABLE" });
  });
});
