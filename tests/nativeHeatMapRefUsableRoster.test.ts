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
import {
  buildNativeHeatMapReferencePreview,
  validatePublishableCandidate,
} from "../src/services/NativeHeatMapReferencePublicationService";
import { buildNativeReferenceAccuracyReport } from "../src/helper/nativeReferenceAccuracy";
import { fakeRetainedObservationDb } from "./helpers/fakeRetainedObservationDb";

const evaluationAt = new Date("2026-11-21T00:00:00.000Z");
const eraPolicy = {
  policyId: "fwa-native-current-era",
  policyVersion: "explicit-window-v1",
  eraStartIso: "2026-10-22T00:00:00.000Z",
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
function setup(rows: unknown[], catalog?: unknown[], options: { headerPageSize?: number; detailBatchSize?: number } = {}) {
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
    const tiny = await setup(rows, undefined, { headerPageSize: 1, detailBatchSize: 1 }).service.generate(input);
    const odd = await setup(rows, undefined, { headerPageSize: 2, detailBatchSize: 3 }).service.generate(input);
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
    const second = await setup(rows, rows.map((row) => catalogRow(row.clanTag))).service.generate(replay);
    expect(first).toEqual(second);
    expect(withDates.catalogFindMany.mock.calls).toEqual([[{ select: { clanTag: true, lastSeenAt: true } }]]);
    expect(first.observationAggregation?.authorityLimitations).toContain("replay_population_from_run_time_catalog");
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
    expect(fake.catalogFindMany).toHaveBeenCalledWith({ select: { clanTag: true, lastSeenAt: true } });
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
    expect(audit.ageUnknownExclusionImpact).toMatchObject({ ageUnknownClanCount: 2, qualifiedClanCountWithout: 0 });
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

describe("one active population", () => {
  const clans = (count: number) => Array.from({ length: count }, (_, index) => observation(`#CLAN${index}`, 10));
  const departed = catalogRow("#CLAN4", null, "2026-10-30T00:00:00.000Z");

  it("keeps a recently removed clan out of targets, band thresholds and TH19 summaries", async () => {
    const rows = clans(5);
    const catalog = [...[0, 1, 2, 3].map((index) => catalogRow(`#CLAN${index}`)), departed];
    const audit = await new NativeHeatMapRefCohortAuditService(setup(rows, catalog).service).generate({ evaluationAt, eraPolicy });
    const artifact = await setup(rows, catalog).service.generate({ evaluationAt, eraPolicy });

    // Four active clans cannot meet the five-clan threshold, even though five were observed.
    expect(artifact.diagnostics.every((band) => band.status === "UNKNOWN")).toBe(true);
    expect(artifact.observationAggregation?.selectedObservations.find((row) => row.clanTag === "#CLAN4")?.reasonCode).toBe(
      "clan_not_in_active_catalog",
    );
    expect(artifact.observationAggregation?.population.activeClanCount).toBe(4);
    expect(audit.th19.qualifiedClanCount).toBe(4);
    expect(audit.catalogCoverage).toMatchObject({ denominator: 4, qualifiedClanCount: 4, observedClansMissingFromCatalog: ["#CLAN4"] });
    expect(validatePublishableCandidate(artifact)).toBe("publication_requires_supported_band");
    expect(validateNativeReferenceCandidateArtifact(artifact)).toBe(true);
  });

  it("changes the fingerprint when active membership changes", async () => {
    const rows = clans(6);
    const all = rows.map((row) => catalogRow(row.clanTag));
    const before = await setup(rows, all).service.generate({ evaluationAt, eraPolicy });
    const after = await setup(rows, [...all.slice(0, 5), catalogRow("#CLAN5", null, "2026-10-30T00:00:00.000Z")]).service.generate({
      evaluationAt,
      eraPolicy,
    });
    expect(after.contentFingerprint).not.toBe(before.contentFingerprint);
  });

  it("revalidates after a later sync that changed nothing relevant, keeping the recorded sync time", async () => {
    const rows = clans(5);
    const synced = (at: string) => rows.map((row) => catalogRow(row.clanTag, null, at));
    const generated = await setup(rows, synced("2026-11-20T00:00:00.000Z")).service.generate({ evaluationAt, eraPolicy });
    const revalidated = await setup(rows, synced("2026-11-20T06:00:00.000Z")).service.generate({
      evaluationAt,
      eraPolicy,
      recordedCatalogSyncedAtIso: generated.observationAggregation!.population.catalogSyncedAtIso!,
    });
    expect(revalidated.contentFingerprint).toBe(generated.contentFingerprint);
  });
});

describe("30-day publication window", () => {
  const rows = Array.from({ length: 5 }, (_, index) => observation(`#CLAN${index}`, 10));

  it.each(["2026-10-21T00:00:00.000Z", "2026-10-23T00:00:00.000Z", "2026-11-01T00:00:00.000Z"])(
    "refuses to publish a window starting %s",
    async (eraStartIso) => {
      const artifact = await setup(rows).service.generate({ evaluationAt, eraPolicy: { ...eraPolicy, eraStartIso } });
      expect(validatePublishableCandidate(artifact)).toBe("publication_requires_thirty_day_window");
    },
  );
});

describe("weight-age evidence", () => {
  it("keeps the older observations that proved a change, and persists why weights were accepted", async () => {
    const rows = Array.from({ length: 5 }, (_, index) => [
      observation(`#CLAN${index}`, 10),
      observation(`#CLAN${index}`, 2_000, { member: (position) => (position === 0 ? { rawWeight: 165_000 } : {}) }),
      // Repeats the same difference, so it adds no new evidence.
      observation(`#CLAN${index}`, 3_000, { member: (position) => (position === 0 ? { rawWeight: 166_000 } : {}) }),
    ]).flat();
    const catalog = Array.from({ length: 5 }, (_, index) => catalogRow(`#CLAN${index}`, "2026-09-01T00:00:00.000Z"));
    const artifact = await setup(rows, catalog).service.generate({ evaluationAt, eraPolicy });

    expect(artifact.observationAggregation?.selectedObservations[0]?.weightAge).toMatchObject({
      class: "AGE_CONFLICTING",
      clanSubmittedAtIso: "2026-09-01T00:00:00.000Z",
      changeEvidenceObservationIds: ["#CLAN0-002000"],
    });
    expect(validateNativeReferenceCandidateArtifact(artifact)).toBe(true);
    expect(validatePublishableCandidate(artifact)).toBeNull();

    const preview = buildNativeHeatMapReferencePreview(artifact);
    expect(preview.lineage.filter((row) => row.role === "WEIGHT_CHANGE_EVIDENCE")).toHaveLength(5);
    expect(preview.lineage.find((row) => row.observationId === "#CLAN0-000010")?.weightProvenance.weightAge).toEqual({
      class: "AGE_CONFLICTING",
      clanSubmittedAtIso: "2026-09-01T00:00:00.000Z",
      catalogSyncedAtIso: "2026-11-20T00:00:00.000Z",
      rosterFirstObservedAtIso: "2026-11-20T23:50:00.000Z",
      rosterLastConfirmedAtIso: "2026-11-20T23:50:00.000Z",
      changeEvidenceObservationIds: ["#CLAN0-002000"],
    });
  });
});

describe("ambiguous clan with older changed weights", () => {
  it("still produces a valid fail-closed artifact", async () => {
    const tied = { ...observation("#A", 10), id: "#A-tied" };
    tied.members = tied.members.map((member) => ({ ...member, observationId: tied.id }));
    tied.qualityEvidence = tied.qualityEvidence.map((row) => ({ ...row, id: "#A-tied-evidence", observationId: tied.id }));
    const older = observation("#A", 2_000, { member: () => ({ rawWeight: 165_000 }) });
    const artifact = await setup([observation("#A", 10), tied, older]).service.generate(input);
    expect(artifact.observationAggregation?.coverageStatus).toBe("AMBIGUOUS");
    expect(validateNativeReferenceCandidateArtifact(artifact)).toBe(true);
  });
});

describe("unchanged roster first seen more than 30 days ago", () => {
  const fortyDays = 40 * 24 * 60;
  const firstSeen = new Date(evaluationAt.getTime() - fortyDays * 60_000).toISOString();
  const confirmedAt = new Date("2026-11-19T00:00:00.000Z");

  /** Purpose: an identical recapture writes nothing, except a new quality revision when source context differs. */
  function oldRoster(confirmed: boolean) {
    const row = observation("#OLD", fortyDays);
    if (confirmed) {
      row.qualityEvidence.push({
        ...row.qualityEvidence[0]!,
        id: `${row.id}-reconfirmed`,
        firstObservedAt: confirmedAt,
        observedAt: confirmedAt,
        ingestedAt: confirmedAt,
        sourceQualityFingerprint: `${row.id}-quality-2`,
      });
    }
    return row;
  }

  it("is out of scope when nothing inside the window confirms it", async () => {
    const context = await setup([oldRoster(false)]).service.generateWithContext(input);
    expect(context.artifact.observationAggregation?.selectedObservationCount).toBe(0);
    expect(context.artifact.observationAggregation?.coverageStatus).toBe("VERIFIED");
  });

  it("is usable when recently confirmed, keeping its original first-seen date", async () => {
    const artifact = await setup([oldRoster(true)]).service.generate(input);
    expect(artifact.observationAggregation?.selectedObservations[0]).toMatchObject({
      status: "QUALIFYING",
      firstObservedAtIso: firstSeen,
      lastConfirmedAtIso: confirmedAt.toISOString(),
      weightAge: { class: "AGE_UNKNOWN", clanSubmittedAtIso: null, changedWeightCount: 0 },
    });
    expect(artifact.diagnostics.some((band) => band.status === "SUPPORTED")).toBe(true);
    expect(validateNativeReferenceCandidateArtifact(artifact)).toBe(true);
  });

  it("stays stale when its clan submission is old, however recently it was confirmed", async () => {
    const artifact = await setup([oldRoster(true)], [catalogRow("#OLD", "2026-10-01T00:00:00.000Z")]).service.generate(input);
    expect(artifact.observationAggregation?.selectedObservations[0]).toMatchObject({
      reasonCode: "weights_stale",
      weightAge: { class: "STALE", clanSubmittedAtIso: "2026-10-01T00:00:00.000Z" },
    });
  });

  it("does not borrow the confirmation date for a submission made after the roster was first seen", async () => {
    const artifact = await setup([oldRoster(true)], [catalogRow("#OLD", "2026-11-15T00:00:00.000Z")]).service.generate(input);
    expect(artifact.observationAggregation?.selectedObservations[0]?.weightAge?.class).toBe("AGE_UNKNOWN");
  });

  it("is reached by stepping past newer empty rosters", async () => {
    const artifact = await setup([observation("#OLD", 10, { size: 0 }), oldRoster(true)]).service.generate(input);
    expect(artifact.observationAggregation?.selectedObservations[0]).toMatchObject({ status: "QUALIFYING", firstObservedAtIso: firstSeen });
  });
});

describe("reference accuracy checks", () => {
  const rows = Array.from({ length: 12 }, (_, clan) =>
    observation(`#CLAN${String(clan).padStart(2, "0")}`, 10, {
      member: (index) => (index < 10 + clan ? { rawWeight: 181_000 } : {}),
    }),
  );

  it("reproduces every target and reports stability and the estimation baseline deterministically", async () => {
    const generate = () => new NativeHeatMapRefCohortAuditService(setup(rows).service).generate({ evaluationAt, eraPolicy });
    const audit = await generate();
    const { accuracy } = audit;

    expect(accuracy.independentRecalculation).toMatchObject({ status: "MATCH", mismatchedBands: [] });
    expect(accuracy.independentRecalculation.comparedBandCount).toBeGreaterThan(0);
    expect(accuracy.halfSampleStability.bands.length).toBeGreaterThan(0);
    for (const band of accuracy.halfSampleStability.bands) {
      expect(band.thin).toBe(band.clanCount < 10);
      expect(band.maxMovedAccounts).toBeGreaterThanOrEqual(band.meanMovedAccounts);
    }
    expect(accuracy.estimationBaseline.completeRosterCount).toBe(12);
    expect(accuracy.estimationBaseline.scenarios.map((scenario) => scenario.hiddenWeightCount)).toEqual([5, 15, 30]);
    for (const scenario of accuracy.estimationBaseline.scenarios) {
      expect(scenario.trialCount).toBe(60);
      expect(scenario.correctBandRate).toBeGreaterThanOrEqual(0);
      expect(scenario.correctBandRate).toBeLessThanOrEqual(1);
    }
    expect((await generate()).contentFingerprint).toBe(audit.contentFingerprint);
  });

  it("flags a target that does not follow from the selected rosters", async () => {
    const context = await setup(rows).service.generateWithContext({ evaluationAt, eraPolicy });
    const tampered = {
      ...context.artifact,
      diagnostics: context.artifact.diagnostics.map((band) =>
        band.status !== "SUPPORTED"
          ? band
          : { ...band, normalizedTargets: band.normalizedTargets.map((target) => ({ ...target, targetCount: (target.targetCount ?? 0) + 1 })) },
      ),
    };
    expect(buildNativeReferenceAccuracyReport(tampered, context.sourceRosters).independentRecalculation.status).toBe("MISMATCH");
  });
});
