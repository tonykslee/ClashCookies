import { describe, expect, it, vi } from "vitest";
import { createCompoRosterScorer } from "../src/helper/compoRosterScoring";
import { fwaWarMembersFixtureDefaults } from "./helpers/nativePopulationFixture";
import { NativeHeatMapRefObservationCandidateService } from "../src/services/NativeHeatMapRefObservationCandidateService";
import { NativeHeatMapRefPopulationService } from "../src/services/NativeHeatMapRefPopulationService";
import { buildNativeHeatMapReferencePreview } from "../src/services/NativeHeatMapReferencePublicationService";
import { fakeRetainedObservationDb } from "./helpers/fakeRetainedObservationDb";

const { evaluationAt, eraPolicy, observation } = fwaWarMembersFixtureDefaults;

/** Purpose: publish a generation in memory through the real candidate and preview pipeline. */
async function publish(rows: ReturnType<typeof observation>[]) {
  const fake = fakeRetainedObservationDb(rows);
  const candidate = await new NativeHeatMapRefObservationCandidateService(
    fake.db,
    vi.fn().mockResolvedValue(new Map()),
    { now: () => evaluationAt },
  ).generate({ evaluationAt, eraPolicy });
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
  const findHead = vi.fn(async () => ({ generationId: "gen-1" as string | null, fenceToken: 2n }));
  const db = {
    nativeHeatMapReferenceHead: { findUnique: findHead },
    nativeHeatMapReferenceGeneration: { findUnique: vi.fn(async () => generation) },
    fwaWarMembersObservation: fake.db.fwaWarMembersObservation,
  };
  return { rows, generation, findHead, service: new NativeHeatMapRefPopulationService(db as never) };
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

  it("is UNKNOWN when the stored generation fails integrity validation", async () => {
    const { service, generation } = await publish(cohort());
    generation.lineage[0]!.inputDigest = "altered";
    expect(await service.loadCurrent()).toEqual({ status: "UNKNOWN", reason: "native_generation_integrity_mismatch" });
  });

  it.each([
    ["a missing observation", (rows: ReturnType<typeof observation>[]) => { rows[0]!.id = "gone"; }],
    ["a changed roster fingerprint", (rows: ReturnType<typeof observation>[]) => { rows[0]!.rosterFingerprint = "other"; }],
    ["changed weight provenance", (rows: ReturnType<typeof observation>[]) => { rows[0]!.members[0]!.rawWeight = 0; }],
  ])("is UNKNOWN for %s", async (_label, alter) => {
    const rows = cohort();
    const fake = await publish(rows);
    alter(rows);
    // The fake indexes rows when created, so rebuild its lookup from the altered rows.
    const altered = fakeRetainedObservationDb(rows);
    const service = new NativeHeatMapRefPopulationService({
      nativeHeatMapReferenceHead: { findUnique: fake.findHead },
      nativeHeatMapReferenceGeneration: { findUnique: vi.fn(async () => fake.generation) },
      fwaWarMembersObservation: altered.db.fwaWarMembersObservation,
    } as never);
    expect(await service.loadCurrent()).toEqual({ status: "UNKNOWN", reason: "reference_lineage_evidence_mismatch" });
  });

  it("is UNKNOWN when the rebuilt rosters do not reproduce the recorded band samples", async () => {
    const rows = cohort();
    const { service } = await publish(rows);
    for (const member of rows[0]!.members) member.rawWeight = 175_000;
    expect(await service.loadCurrent()).toEqual({ status: "UNKNOWN", reason: "reference_population_mismatch" });
  });
});
