import { describe, expect, it, vi } from "vitest";
import {
  FWA_WAR_MEMBERS_EVIDENCE_SCHEMA_VERSION,
  FWA_WAR_MEMBERS_OBSERVATION_SCHEMA_VERSION,
  FWA_WAR_MEMBERS_UNKNOWN_SOURCE_AUTHORITY,
} from "../src/services/fwa-feeds/FwaWarMembersObservationService";
import { FWA_WAR_MEMBERS_SOURCE_CONTRACT_VERSION } from "../src/services/fwa-feeds/FwaWarMembersSourceEvidence";
import { validateNativeReferenceCandidateArtifact } from "../src/helper/nativeHeatMapRefCandidate";
import { classifyNativeReferenceWeightAge, usableClanSubmissionDate } from "../src/helper/nativeReferenceWeightAge";
import { NativeHeatMapRefObservationCandidateService } from "../src/services/NativeHeatMapRefObservationCandidateService";
import {
  compareNativeCohortAudits,
  NativeHeatMapRefCohortAuditService,
} from "../src/services/NativeHeatMapRefCohortAuditService";
import { validatePublishableCandidate } from "../src/services/NativeHeatMapReferencePublicationService";
import { fakeRetainedObservationDb } from "./helpers/fakeRetainedObservationDb";

const evaluationAt = new Date("2026-11-21T00:00:00.000Z");
const eraPolicy = {
  policyId: "fwa-native-current-era",
  policyVersion: "explicit-window-v1",
  eraStartIso: "2026-11-01T00:00:00.000Z",
  eraEndIso: "2026-11-22T00:00:00.000Z",
};

type Member = { observationId: string; playerTag: string; position: number; townHall: number; rawWeight: number };

/** Purpose: build one retained observation `minutesAgo` before the cutoff with clean quality evidence. */
function observation(
  clanTag: string,
  minutesAgo: number,
  options: { size?: number; conflict?: boolean; member?: (index: number) => Partial<Member> } = {},
) {
  const id = `${clanTag}-${String(minutesAgo).padStart(6, "0")}`;
  const at = new Date(evaluationAt.getTime() - minutesAgo * 60_000);
  return {
    id,
    clanTag,
    sourceContractVersion: FWA_WAR_MEMBERS_SOURCE_CONTRACT_VERSION,
    observationSchemaVersion: FWA_WAR_MEMBERS_OBSERVATION_SCHEMA_VERSION,
    sourceWarNo: 1,
    firstObservedAt: at,
    observedAt: at,
    ingestedAt: at,
    rosterFingerprint: `${id}-roster`,
    members: Array.from({ length: options.size ?? 50 }, (_, index) => ({
      observationId: id,
      playerTag: `#PLAYER${index + 1}`,
      position: index + 1,
      townHall: 18,
      rawWeight: 171_000,
      ...options.member?.(index),
    })),
    qualityEvidence: [{
      id: `${id}-evidence`,
      observationId: id,
      evidenceSchemaVersion: FWA_WAR_MEMBERS_EVIDENCE_SCHEMA_VERSION,
      sourceContractVersion: FWA_WAR_MEMBERS_SOURCE_CONTRACT_VERSION,
      sourceWarNo: 1,
      firstObservedAt: at,
      observedAt: at,
      ingestedAt: at,
      sourceQualityFingerprint: `${id}-quality`,
      structuralStatus: options.conflict ? "CONFLICTING" : "VERIFIED",
      rosterCompletenessStatus: "VERIFIED",
      weightStatus: "VERIFIED",
      sourceAuthorityStatus: FWA_WAR_MEMBERS_UNKNOWN_SOURCE_AUTHORITY,
      sourceQualityReasonCodes: ["source_authority_unknown_unverified"],
    }],
  };
}

function catalogRow(clanTag: string, weightSubmitDate: string | null = null, lastSeenAt = "2026-11-20T00:00:00.000Z") {
  return { clanTag, weightSubmitDate: weightSubmitDate ? new Date(weightSubmitDate) : null, lastSeenAt: new Date(lastSeenAt) };
}

/** Purpose: create a service whose run time equals the cutoff, so it is not treated as a replay. */
function setup(rows: unknown[], catalog: unknown[] = [], options: { headerPageSize?: number; detailBatchSize?: number } = {}) {
  const fake = fakeRetainedObservationDb(rows, catalog);
  const service = new NativeHeatMapRefObservationCandidateService(fake.db, vi.fn().mockResolvedValue(new Map()), {
    ...options,
    now: () => evaluationAt,
  });
  return { ...fake, service };
}

const input = { evaluationAt, eraPolicy, sampleThreshold: 1 };

describe("complete-window processing", () => {
  it("processes more than 25,000 observations with one selection per clan and bounded queries", async () => {
    const rows = Array.from({ length: 52 }, (_, clan) =>
      Array.from({ length: 500 }, (_, index) =>
        observation(`#CLAN${String(clan).padStart(2, "0")}`, index + 1, { size: index === 499 ? 50 : 0 }),
      ),
    ).flat();
    const { service, findMany } = setup(rows);
    const artifact = await service.generate(input);

    expect(artifact.observationAggregation).toMatchObject({
      coverageStatus: "VERIFIED",
      observationCount: 26_000,
      selectedObservationCount: 52,
      excludedObservationCount: 0,
      skippedObservationCount: 52 * 499,
    });
    for (const [args] of findMany.mock.calls) {
      if (args.where.id?.in) expect(args.where.id.in.length).toBeLessThanOrEqual(200);
      else expect(args.take).toBeLessThanOrEqual(2_000);
    }
    expect(validateNativeReferenceCandidateArtifact(artifact)).toBe(true);
  }, 60_000);

  it("gives an identical candidate for any batch size", async () => {
    const rows = [
      observation("#A", 10, { size: 0 }),
      observation("#A", 20),
      observation("#A", 30, { member: () => ({ rawWeight: 165_000 }) }),
      observation("#B", 15),
      observation("#C", 25, { size: 45 }),
    ];
    const whole = await setup(rows).service.generate(input);
    const tiny = await setup(rows, [], { headerPageSize: 1, detailBatchSize: 1 }).service.generate(input);
    const odd = await setup(rows, [], { headerPageSize: 2, detailBatchSize: 3 }).service.generate(input);
    expect(tiny).toEqual(whole);
    expect(odd).toEqual(whole);
  });

  it("produces no candidate when the read fails partway", async () => {
    const fake = fakeRetainedObservationDb([observation("#A", 10), observation("#B", 20)]);
    const original = fake.findMany.getMockImplementation()!;
    let detailReads = 0;
    fake.findMany.mockImplementation(async (args) => {
      if (args.where.id?.in && (detailReads += 1) === 2) throw new Error("connection lost");
      return original(args);
    });
    const service = new NativeHeatMapRefObservationCandidateService(fake.db, undefined, { detailBatchSize: 1 });
    await expect(service.generate(input)).rejects.toThrow("connection lost");
  });
});

describe("newest usable roster selection", () => {
  const select = async (rows: unknown[]) => {
    const artifact = await setup(rows).service.generate(input);
    expect(validateNativeReferenceCandidateArtifact(artifact)).toBe(true);
    return artifact.observationAggregation!;
  };

  it.each([0, 45])("steps over a newer %i-player roster and records it as skipped", async (size) => {
    const result = await select([observation("#A", 10, { size }), observation("#A", 20)]);
    expect(result.selectedObservations[0]).toMatchObject({ observationId: "#A-000020", status: "QUALIFYING" });
    expect(result.lineage.map((row) => [row.observationId, row.selectionStatus])).toEqual([
      ["#A-000020", "SELECTED"],
      ["#A-000010", "SKIPPED_SIZE"],
    ]);
  });

  it("has no limit on how many wrong-size rosters it steps over", async () => {
    const result = await select([
      ...Array.from({ length: 8 }, (_, index) => observation("#A", index + 1, { size: 40 + index })),
      observation("#A", 20),
    ]);
    expect(result.selectedObservations[0]?.observationId).toBe("#A-000020");
    expect(result.skippedObservationCount).toBe(8);
  });

  it("excludes a clan with no 50-player roster in the window", async () => {
    const result = await select([observation("#A", 10, { size: 0 }), observation("#A", 20, { size: 45 })]);
    expect(result.selectedObservations[0]).toMatchObject({ observationId: "#A-000010", reasonCode: "member_count_mismatch" });
    expect(result.skippedObservationCount).toBe(0);
  });

  it.each([50, 45])("never steps over a conflicting newest roster of %i players", async (size) => {
    const result = await select([observation("#A", 10, { size, conflict: true }), observation("#A", 20)]);
    expect(result.selectedObservations[0]).toMatchObject({
      observationId: "#A-000010",
      status: "EXCLUDED",
      reasonCode: "quality_conflict",
    });
  });
});

describe("weight age", () => {
  const rosterFirstObservedAt = new Date("2026-11-20T00:00:00.000Z");
  const classify = (clanSubmittedAt: string | null, weightChangeObserved: boolean) =>
    classifyNativeReferenceWeightAge({
      clanSubmittedAt: clanSubmittedAt ? new Date(clanSubmittedAt) : null,
      rosterFirstObservedAt,
      evaluationAt,
      weightChangeObserved,
    });

  it.each([
    ["recent clan date", "2026-11-10T00:00:00.000Z", false, "DATED"],
    ["no clan date, values changed", null, true, "RECENTLY_CHANGED"],
    ["no clan date, no change", null, false, "AGE_UNKNOWN"],
    ["clan date after the roster", "2026-11-20T12:00:00.000Z", false, "AGE_UNKNOWN"],
    ["old clan date, values changed", "2026-09-01T00:00:00.000Z", true, "AGE_CONFLICTING"],
    ["old clan date, no change", "2026-09-01T00:00:00.000Z", false, "STALE"],
  ])("classifies %s", (_label, date, changed, expected) => {
    expect(classify(date, changed)).toBe(expected);
  });

  it("treats a clan date later than the cutoff as unavailable", () => {
    expect(usableClanSubmissionDate("2026-11-22T00:00:00.000Z", evaluationAt)).toBeNull();
  });

  it("excludes only stale rosters and keeps age-unknown ones", async () => {
    const { service } = setup(
      [observation("#STALE", 10), observation("#UNDATED", 10)],
      [catalogRow("#STALE", "2026-09-01T00:00:00.000Z"), catalogRow("#UNDATED")],
    );
    const context = await service.generateWithContext(input);
    expect(context.sourceRosters.map((roster) => roster.clanTag)).toEqual(["#UNDATED"]);
    expect(context.clanSelections).toEqual([
      expect.objectContaining({ clanTag: "#STALE", reasonCode: "weights_stale", weightAgeClass: "STALE" }),
      expect.objectContaining({ clanTag: "#UNDATED", status: "QUALIFYING", weightAgeClass: "AGE_UNKNOWN" }),
    ]);
    expect(validateNativeReferenceCandidateArtifact(context.artifact)).toBe(true);
  });

  it("does not treat a newly observed roster with one swapped member as newly submitted weights", async () => {
    const swapped = observation("#A", 10, { member: (index) => (index === 0 ? { playerTag: "#NEWPLAYER" } : {}) });
    const artifact = await setup([swapped, observation("#A", 2_000)]).service.generate(input);
    expect(artifact.observationAggregation?.selectedObservations[0]).toMatchObject({
      observationId: "#A-000010",
      weightAge: { class: "AGE_UNKNOWN", changedWeightCount: 0, unchangedWeightCount: 50 },
    });
  });

  it("counts an individual weight that changed between two sightings", async () => {
    const changed = observation("#A", 10, { member: (index) => (index === 0 ? { rawWeight: 175_000 } : {}) });
    const artifact = await setup([changed, observation("#A", 2_000)]).service.generate(input);
    expect(artifact.observationAggregation?.selectedObservations[0]?.weightAge).toMatchObject({
      class: "RECENTLY_CHANGED",
      changedWeightCount: 1,
      unchangedWeightCount: 49,
    });
  });
});

describe("replay and publication", () => {
  const rows = Array.from({ length: 5 }, (_, index) => observation(`#CLAN${index}`, 10));
  const publicationInput = { evaluationAt, eraPolicy };

  it("is publishable and deterministic outside replay", async () => {
    const catalog = rows.map((row) => catalogRow(row.clanTag, "2026-11-10T00:00:00.000Z"));
    const first = await setup(rows, catalog).service.generate(publicationInput);
    const again = await setup(rows, catalog, { detailBatchSize: 2 }).service.generate(publicationInput);
    expect(first.observationAggregation?.mode).toBe("PUBLICATION");
    expect(validatePublishableCandidate(first)).toBeNull();
    expect(again.contentFingerprint).toBe(first.contentFingerprint);
  });

  it("ignores catalog submission dates in replay and refuses to publish it", async () => {
    const stale = rows.map((row) => catalogRow(row.clanTag, "2026-09-01T00:00:00.000Z"));
    const replay = { ...publicationInput, replay: true };
    const withDates = setup(rows, stale);
    const first = await withDates.service.generate(replay);
    const second = await setup(rows).service.generate(replay);
    expect(first).toEqual(second);
    expect(withDates.catalogFindMany).not.toHaveBeenCalled();
    expect(first.observationAggregation?.mode).toBe("REPLAY");
    expect(validateNativeReferenceCandidateArtifact(first)).toBe(true);
    expect(validatePublishableCandidate(first)).toBe("publication_requires_non_replay_candidate");
  });

  it("treats a cutoff more than a day old as a replay", async () => {
    const fake = fakeRetainedObservationDb(rows);
    const service = new NativeHeatMapRefObservationCandidateService(fake.db, undefined, {
      now: () => new Date("2026-11-23T00:00:00.000Z"),
    });
    const artifact = await service.generate(publicationInput);
    expect(artifact.observationAggregation?.mode).toBe("REPLAY");
    expect(fake.catalogFindMany).not.toHaveBeenCalled();
  });
});

describe("catalog coverage report", () => {
  it("measures the whole active catalog with mutually exclusive categories", async () => {
    const rows = [
      observation("#GOOD", 10, { size: 0 }),
      observation("#GOOD", 20),
      observation("#EMPTY", 10, { size: 0 }),
      observation("#SMALL", 10, { size: 45 }),
      observation("#CONFLICT", 10, { conflict: true }),
      observation("#STALE", 10),
      observation("#FEW", 10, { member: (index) => (index === 0 ? {} : { rawWeight: 0 }) }),
      observation("#UNLISTED", 10),
    ];
    const catalog = [
      ...["#GOOD", "#EMPTY", "#SMALL", "#CONFLICT", "#FEW", "#NEVER"].map((tag) => catalogRow(tag)),
      catalogRow("#STALE", "2026-09-01T00:00:00.000Z"),
      catalogRow("#DEPARTED", null, "2026-10-01T00:00:00.000Z"),
    ];
    const audit = await new NativeHeatMapRefCohortAuditService(setup(rows, catalog).service).generate(input);

    expect(audit.catalogCoverage).toMatchObject({
      denominator: 7,
      catalogSyncedAtIso: "2026-11-20T00:00:00.000Z",
      qualifiedClanCount: 1,
      qualifiedUsingOlderRoster: { EMPTY_ROSTER: 1, OTHER_SIZE: 0 },
      observedClansMissingFromCatalog: ["#UNLISTED"],
      categories: {
        NOT_OBSERVED: 1,
        AMBIGUOUS_OR_MALFORMED: 0,
        QUALITY_STRUCTURE_OR_VERSION: 1,
        ONLY_EMPTY_ROSTERS: 1,
        NO_FULL_ROSTER: 1,
        WEIGHTS_STALE: 1,
        TOO_FEW_KNOWN_WEIGHTS: 1,
        NO_BUCKET_OR_BAND: 0,
        QUALIFIED_THIN_BAND: 0,
        CONTRIBUTES_TO_SUPPORTED_BAND: 1,
      },
    });
    const total = Object.values(audit.catalogCoverage.categories).reduce((sum, count) => sum + count, 0);
    expect(total).toBe(audit.catalogCoverage.denominator);
    expect(audit.ageUnknownExclusionImpact).toMatchObject({ ageUnknownClanCount: 3, qualifiedClanCountWithout: 0 });
  });

  it("reports actual TH19 accounts separately from TH19 weight-bucket accounts", async () => {
    const mixed = observation("#A", 10, {
      member: (index) =>
        index === 0 ? { townHall: 19, rawWeight: 175_000 } : index < 3 ? { townHall: 18, rawWeight: 181_000 } : {},
    });
    const audit = await new NativeHeatMapRefCohortAuditService(setup([mixed]).service).generate(input);
    expect(audit.th19).toEqual({
      qualifiedClanCount: 1,
      meanActualTh19CountPerQualifiedClan: 1,
      meanTh19WeightBucketCountPerQualifiedClan: 2,
      catalogRepresentativeness: { status: "UNAVAILABLE", reasonCode: "catalog_actual_th19_count_not_stored" },
    });
  });

  it("warns when composition moves more than the allowed accounts between replay cutoffs", async () => {
    const audit = (weight: number) =>
      new NativeHeatMapRefCohortAuditService(
        setup([observation("#A", 10, { member: (index) => (index < 4 ? { rawWeight: weight } : {}) })], [catalogRow("#A")]).service,
      ).generate({ ...input, replay: true });
    const before = await audit(171_000);
    const after = await audit(181_000);
    const comparison = compareNativeCohortAudits(before, after, 3);
    expect(comparison.bands.map((band) => band.movedAccounts)).toEqual([4]);
    expect(comparison.warnings).toHaveLength(1);
    expect(comparison.coverageChangePoints).toBe(0);
    expect(compareNativeCohortAudits(before, after, 4).warnings).toEqual([]);
  });
});
