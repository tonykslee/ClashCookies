import { describe, expect, it, vi } from "vitest";
import {
  FWA_WAR_MEMBERS_EVIDENCE_SCHEMA_VERSION,
  FWA_WAR_MEMBERS_OBSERVATION_SCHEMA_VERSION,
  FWA_WAR_MEMBERS_UNKNOWN_SOURCE_AUTHORITY,
} from "../src/services/fwa-feeds/FwaWarMembersObservationService";
import {
  computeNativeReferenceCandidateContentFingerprint,
  validateNativeReferenceCandidateArtifact,
} from "../src/helper/nativeHeatMapRefCandidate";
import { FWA_WAR_MEMBERS_SOURCE_CONTRACT_VERSION } from "../src/services/fwa-feeds/FwaWarMembersSourceEvidence";
import { NativeHeatMapRefObservationCandidateService } from "../src/services/NativeHeatMapRefObservationCandidateService";
import {
  buildCanonicalRevalidationInput,
  buildNativeHeatMapReferencePreview,
  validatePublishableCandidate,
} from "../src/services/NativeHeatMapReferencePublicationService";
import { fakeRetainedObservationDb } from "./helpers/fakeRetainedObservationDb";

const evaluationAt = new Date("2026-11-21T00:00:00.000Z");
const eraPolicy = {
  policyId: "fwa-native-current-era",
  policyVersion: "explicit-window-v1",
  eraStartIso: "2026-11-19T00:00:00.000Z",
  eraEndIso: "2026-11-22T00:00:00.000Z",
};

function makeMembers(clanTag: string, rawWeight = 181_000, observationId = `${clanTag}-observation`) {
  return Array.from({ length: 50 }, (_, index) => ({
    id: `${clanTag}-${index + 1}`,
    observationId,
    memberFingerprint: `${clanTag}-member-${index + 1}`,
    playerTag: `#PLAYER${index + 1}`,
    playerName: `Player ${index + 1}`,
    position: index + 1,
    townHall: 18,
    rawWeight,
  }));
}

function makeEvidence(clanTag: string, observedAt: string, fingerprint: string, overrides: Record<string, unknown> = {}) {
  return {
    id: `${clanTag}-evidence-${fingerprint}`,
    observationId: `${clanTag}-observation`,
    evidenceSchemaVersion: FWA_WAR_MEMBERS_EVIDENCE_SCHEMA_VERSION,
    sourceContractVersion: FWA_WAR_MEMBERS_SOURCE_CONTRACT_VERSION,
    sourceUrl: "https://example.invalid/WarMembers.json?warNo=1",
    sourceWarNo: 1,
    firstObservedAt: new Date(observedAt),
    observedAt: new Date(observedAt),
    ingestedAt: new Date(observedAt),
    rawRowCount: 50,
    acceptedRowCount: 50,
    discardedRowCount: 0,
    parserAcceptedRowCount: 50,
    parserRejectedRowCount: 0,
    evidenceEligibleRowCount: 50,
    evidenceIneligibleRowCount: 0,
    rawWeightPresentCount: 50,
    rawWeightMissingCount: 0,
    rawWeightInvalidCount: 0,
    canonicalSourceFingerprint: `${fingerprint}-raw`,
    sourceQualityFingerprint: fingerprint,
    structuralStatus: "VERIFIED",
    rosterCompletenessStatus: "VERIFIED",
    weightStatus: "VERIFIED",
    sourceAuthorityStatus: FWA_WAR_MEMBERS_UNKNOWN_SOURCE_AUTHORITY,
    sourceQualityReasonCodes: ["exact_war_binding_unavailable", "source_authority_unknown_unverified", "source_generation_unbound"],
    ...overrides,
  };
}

function makeObservation(clanTag: string, observedAt: string, rosterFingerprint = `${clanTag}-roster`, evidence = [makeEvidence(clanTag, observedAt, `${clanTag}-quality`)], overrides: Record<string, unknown> = {}) {
  const id = typeof overrides.id === "string" ? overrides.id : `${clanTag}-observation`;
  return {
    id,
    clanTag,
    sourceContractVersion: FWA_WAR_MEMBERS_SOURCE_CONTRACT_VERSION,
    observationSchemaVersion: FWA_WAR_MEMBERS_OBSERVATION_SCHEMA_VERSION,
    sourceUrl: "https://example.invalid/WarMembers.json?warNo=1",
    sourceWarNo: 1,
    firstObservedAt: new Date(observedAt),
    observedAt: new Date(observedAt),
    ingestedAt: new Date(observedAt),
    rawRowCount: 50,
    acceptedRowCount: 50,
    discardedRowCount: 0,
    parserAcceptedRowCount: 50,
    parserRejectedRowCount: 0,
    evidenceEligibleRowCount: 50,
    evidenceIneligibleRowCount: 0,
    rawWeightPresentCount: 50,
    rawWeightMissingCount: 0,
    rawWeightInvalidCount: 0,
    canonicalSourceFingerprint: `${clanTag}-source`,
    rosterFingerprint,
    structuralStatus: "COMPLETE",
    rosterCompletenessStatus: "COMPLETE",
    weightStatus: "DIRECT_PRESENT",
    sourceAuthorityStatus: FWA_WAR_MEMBERS_UNKNOWN_SOURCE_AUTHORITY,
    sourceQualityReasonCodes: [],
    members: makeMembers(clanTag, 181_000, typeof overrides.id === "string" ? overrides.id : `${clanTag}-observation`),
    qualityEvidence: evidence.map((row) => ({ ...row, observationId: id })),
    ...overrides,
  };
}

function serviceWithRows(rows: unknown[], readDeferredWeights = vi.fn().mockResolvedValue(new Map())) {
  const { db, findMany } = fakeRetainedObservationDb(rows);
  return {
    findMany,
    readDeferredWeights,
    service: new NativeHeatMapRefObservationCandidateService(db, readDeferredWeights),
  };
}

describe("NativeHeatMapRefObservationCandidateService", () => {
  it("maps the exact Prisma member shape and qualifies a valid TH19 roster", async () => {
    const observation = makeObservation("#PRISMA-SHAPE", "2026-11-19T01:00:00.000Z");
    observation.members[0]!.townHall = 19;
    const { service } = serviceWithRows([observation]);

    const context = await service.generateWithContext({ evaluationAt, eraPolicy, sampleThreshold: 1 });

    expect(context.sourceRosters).toHaveLength(1);
    expect(context.sourceRosters[0]?.clanTag).toBe("#PRISMA-SHAPE");
    expect(context.sourceRosters[0]?.members[0]?.clanTag).toBe("#PRISMA-SHAPE");
    expect(context.sourceRosters[0]?.members[0]?.townHall).toBe(19);
    expect(context.artifact.diagnostics.some((diagnostic) => diagnostic.th19ContainingRosterCount === 1)).toBe(true);
  });

  it("rejects a member whose observationId does not belong to the parent observation", async () => {
    const observation = makeObservation("#OWNERSHIP", "2026-11-19T01:00:00.000Z");
    observation.members[0]!.observationId = "#OTHER-observation";
    const { service } = serviceWithRows([observation]);

    const artifact = await service.generate({ evaluationAt, eraPolicy, sampleThreshold: 1 });

    expect(artifact.observationAggregation?.selectedObservations[0]?.reasonCode).toBe("member_ownership_mismatch");
    expect(artifact.diagnostics.every((diagnostic) => diagnostic.status === "UNKNOWN")).toBe(true);
  });

  it("distinguishes an incorrect member count from ownership mismatch", async () => {
    const observation = makeObservation("#COUNT", "2026-11-19T01:00:00.000Z");
    observation.members = observation.members.slice(0, 49);
    const { service } = serviceWithRows([observation]);

    const artifact = await service.generate({ evaluationAt, eraPolicy, sampleThreshold: 1 });

    expect(artifact.observationAggregation?.selectedObservations[0]?.reasonCode).toBe("member_count_mismatch");
  });

  it("selects the newest usable roster per clan without listing older rosters as lineage", async () => {
    const first = makeObservation("#CLAN", "2026-11-19T01:00:00.000Z");
    const secondEvidence = { ...makeEvidence("#CLAN", "2026-11-20T01:00:00.000Z", "#CLAN-quality-2"), id: "#CLAN-evidence-2", observationId: "#CLAN-observation-2" };
    const second = { ...makeObservation("#CLAN", "2026-11-20T01:00:00.000Z", "#CLAN-new-roster", [secondEvidence]), id: "#CLAN-observation-2" };
    second.members = second.members.map((member) => ({ ...member, observationId: second.id }));
    const { service } = serviceWithRows([first, second]);
    const artifact = await service.generate({ evaluationAt, eraPolicy, sampleThreshold: 1 });
    expect(artifact.observationAggregation).toMatchObject({
      coverageStatus: "VERIFIED",
      selectedObservationCount: 1,
      observationCount: 2,
      skippedObservationCount: 0,
      excludedObservationCount: 0,
    });
    expect(artifact.observationAggregation?.selectedObservations[0]?.observationId).toBe(second.id);
    expect(artifact.observationAggregation?.lineage.map((row) => row.selectionStatus)).toEqual(["SELECTED"]);
    expect(validateNativeReferenceCandidateArtifact(artifact)).toBe(true);
  });

  it("uses the quality revision as-of the cutoff and never falls back after a later contradiction", async () => {
    const observation = makeObservation("#QUALITY", "2026-11-19T01:00:00.000Z", "#QUALITY-roster", [
      makeEvidence("#QUALITY", "2026-11-19T02:00:00.000Z", "bad", { structuralStatus: "CONFLICTING", sourceQualityReasonCodes: ["parser_rejected"] }),
      makeEvidence("#QUALITY", "2026-11-20T02:00:00.000Z", "clean"),
    ]);
    const { service } = serviceWithRows([observation]);
    const beforeCorrection = await service.generate({ evaluationAt: "2026-11-19T12:00:00.000Z", eraPolicy, sampleThreshold: 1 });
    expect(beforeCorrection.observationAggregation?.selectedObservations[0]?.reasonCode).toBe("quality_conflict");
    expect(beforeCorrection.diagnostics.every((diagnostic) => diagnostic.status === "UNKNOWN")).toBe(true);

    const afterCorrection = await service.generate({ evaluationAt, eraPolicy, sampleThreshold: 1 });
    expect(afterCorrection.observationAggregation?.selectedObservations[0]?.status).toBe("QUALIFYING");
    expect(afterCorrection.observationAggregation?.selectedObservations[0]?.qualityFingerprint).toBe("clean");
  });

  it("validates equal-time quality ambiguity as fail-closed coverage", async () => {
    const first = makeEvidence("#QUALITY-TIE", "2026-11-19T02:00:00.000Z", "tie-a");
    const second = { ...makeEvidence("#QUALITY-TIE", "2026-11-19T02:00:00.000Z", "tie-b"), id: "#QUALITY-TIE-evidence-b" };
    const artifact = await serviceWithRows([makeObservation("#QUALITY-TIE", "2026-11-19T01:00:00.000Z", "tie-roster", [first, second])]).service.generate({ evaluationAt, eraPolicy, sampleThreshold: 1 });
    expect(artifact.observationAggregation?.coverageStatus).toBe("AMBIGUOUS");
    expect(artifact.observationAggregation?.selectedObservations[0]?.reasonCode).toBe("quality_evidence_ambiguous");
    expect(artifact.diagnostics.every((diagnostic) => diagnostic.status === "UNKNOWN")).toBe(true);
    expect(validateNativeReferenceCandidateArtifact(artifact)).toBe(true);
  });

  it("validates mixed semantic ambiguity across clans while keeping every band UNKNOWN", async () => {
    const ambiguousA = makeObservation("#AMBIGUOUS-A", "2026-11-19T01:00:00.000Z", "ambiguous-a");
    const ambiguousBEvidence = { ...makeEvidence("#AMBIGUOUS-A", "2026-11-19T01:00:00.000Z", "ambiguous-b-quality"), id: "#AMBIGUOUS-A-evidence-b", observationId: "#AMBIGUOUS-A-observation-b" };
    const ambiguousB = { ...makeObservation("#AMBIGUOUS-A", "2026-11-19T01:00:00.000Z", "ambiguous-b", [ambiguousBEvidence]), id: "#AMBIGUOUS-A-observation-b" };
    ambiguousB.members = ambiguousB.members.map((member) => ({ ...member, observationId: ambiguousB.id }));
    const unambiguous = makeObservation("#PYPY", "2026-11-19T02:00:00.000Z");
    const artifact = await serviceWithRows([ambiguousA, ambiguousB, unambiguous]).service.generate({ evaluationAt, eraPolicy, sampleThreshold: 1 });
    expect(artifact.observationAggregation?.coverageStatus).toBe("AMBIGUOUS");
    expect(artifact.observationAggregation?.selectedObservations.some((row) => row.clanTag === "#PYPY")).toBe(true);
    expect(artifact.diagnostics.every((diagnostic) => diagnostic.status === "UNKNOWN")).toBe(true);
    expect(validateNativeReferenceCandidateArtifact(artifact)).toBe(true);
  });

  it("retains parser-rejected-row quality evidence without multiplying the semantic sample", async () => {
    const observation = makeObservation("#PARSER", "2026-11-19T01:00:00.000Z", "#PARSER-roster", [
      makeEvidence("#PARSER", "2026-11-19T02:00:00.000Z", "extra-row", { parserRejectedRowCount: 1, discardedRowCount: 1, structuralStatus: "CONFLICTING", rosterCompletenessStatus: "CONFLICTING", weightStatus: "CONFLICTING", sourceQualityReasonCodes: ["discarded_row", "parser_rejected"] }),
      makeEvidence("#PARSER", "2026-11-20T02:00:00.000Z", "clean"),
    ]);
    const { service } = serviceWithRows([observation]);
    const artifact = await service.generate({ evaluationAt, eraPolicy, sampleThreshold: 1 });
    expect(artifact.observationAggregation?.selectedObservationCount).toBe(1);
    expect(artifact.observationAggregation?.qualityEvidenceRevisionCount).toBe(2);
    expect(artifact.observationAggregation?.selectedObservations[0]?.qualityFingerprint).toBe("clean");
  });

  it("excludes parent observations ingested after the retrospective cutoff", async () => {
    const late = makeObservation("#LATE", "2026-11-19T01:00:00.000Z", "#LATE-roster", undefined, {
      ingestedAt: new Date("2026-11-22T01:00:00.000Z"),
    });
    const { service } = serviceWithRows([late]);
    const artifact = await service.generate({ evaluationAt, eraPolicy, sampleThreshold: 1 });
    expect(artifact.observationAggregation?.selectedObservationCount).toBe(0);
    expect(artifact.diagnostics.every((diagnostic) => diagnostic.observedCandidateCount === 0)).toBe(true);
  });

  it("excludes quality evidence ingested after the cutoff and fails closed on contradictory timestamps", async () => {
    const lateEvidence = makeEvidence("#QUALITY-LATE", "2026-11-20T01:00:00.000Z", "late", {
      ingestedAt: new Date("2026-11-22T01:00:00.000Z"),
    });
    const contradictoryEvidence = makeEvidence("#QUALITY-BAD", "2026-11-20T02:00:00.000Z", "contradictory", {
      ingestedAt: new Date("2026-11-20T01:00:00.000Z"),
    });
    const lateArtifact = await serviceWithRows([makeObservation("#QUALITY-LATE", "2026-11-19T01:00:00.000Z", "late-roster", [lateEvidence])]).service.generate({ evaluationAt, eraPolicy, sampleThreshold: 1 });
    const contradictoryArtifact = await serviceWithRows([makeObservation("#QUALITY-BAD", "2026-11-19T01:00:00.000Z", "bad-roster", [contradictoryEvidence])]).service.generate({ evaluationAt, eraPolicy, sampleThreshold: 1 });
    expect(lateArtifact.observationAggregation?.selectedObservations[0]?.reasonCode).toBe("quality_evidence_unavailable");
    expect(contradictoryArtifact.observationAggregation?.selectedObservations[0]?.reasonCode).toBe("quality_evidence_unavailable");
  });

  it("aggregates multiple clans while retaining first-seen semantic identity and no latest-invalid fallback", async () => {
    const cleanA = makeObservation("#CLAN-A", "2026-11-19T01:00:00.000Z");
    const cleanB = makeObservation("#CLAN-B", "2026-11-19T02:00:00.000Z");
    const invalidLatest = makeObservation("#CLAN-A", "2026-11-20T01:00:00.000Z", "#CLAN-A-new", [
      makeEvidence("#CLAN-A", "2026-11-20T01:00:00.000Z", "invalid", { structuralStatus: "CONFLICTING", sourceQualityReasonCodes: ["parser_rejected"] }),
    ]);
    invalidLatest.id = "#CLAN-A-observation-2";
    invalidLatest.members = invalidLatest.members.map((member) => ({ ...member, observationId: invalidLatest.id }));
    const { service } = serviceWithRows([cleanA, cleanB, invalidLatest]);
    const artifact = await service.generate({ evaluationAt, eraPolicy, sampleThreshold: 1 });
    expect(artifact.observationAggregation?.selectedObservationCount).toBe(2);
    expect(artifact.observationAggregation?.selectedObservations.find((row) => row.clanTag === "#CLAN-A")?.status).toBe("EXCLUDED");
    expect(artifact.observationAggregation?.selectedObservations.find((row) => row.clanTag === "#CLAN-A")?.reasonCode).toBe("quality_conflict");
    expect(artifact.observationAggregation?.selectedObservations.find((row) => row.clanTag === "#CLAN-B")?.status).toBe("QUALIFYING");
  });

  it("passes the retrospective deferment window before scope precedence", async () => {
    const readDeferredWeights = vi.fn().mockResolvedValue(new Map([
      ["#DEFER", new Map([["#PLAYER1", { deferredWeight: 181_000, createdAt: new Date("2026-11-20T01:00:00.000Z") }]])],
    ]));
    const { service } = serviceWithRows([makeObservation("#DEFER", "2026-11-19T01:00:00.000Z")], readDeferredWeights);
    await service.generate({ evaluationAt, eraPolicy, sampleThreshold: 1, defermentScope: { guildId: "guild-1", clanTag: "#DEFER" } });
    expect(readDeferredWeights).toHaveBeenCalledWith(expect.objectContaining({
      createdAtWindow: { from: new Date(eraPolicy.eraStartIso), through: evaluationAt },
    }));
  });

  it("rejects tampered retained aggregation metadata even after checksum recomputation", async () => {
    const artifact = await serviceWithRows([makeObservation("#TAMPER", "2026-11-19T01:00:00.000Z")]).service.generate({ evaluationAt, eraPolicy, sampleThreshold: 1 });
    const { contentFingerprint: _fingerprint, ...payload } = artifact;
    const missingMetadata = { ...payload, observationAggregation: undefined };
    expect(validateNativeReferenceCandidateArtifact({ ...missingMetadata, contentFingerprint: computeNativeReferenceCandidateContentFingerprint(missingMetadata as never) })).toBe(false);
    const malformedMetadata = {
      ...artifact,
      observationAggregation: {
        ...artifact.observationAggregation!,
        selectedObservationCount: 99,
      },
    };
    const { contentFingerprint: _malformedFingerprint, ...malformedPayload } = malformedMetadata;
    expect(validateNativeReferenceCandidateArtifact({ ...malformedPayload, contentFingerprint: computeNativeReferenceCandidateContentFingerprint(malformedPayload as never) })).toBe(false);

    const tamperedEvidence = { ...makeEvidence("#TAMPER-AMBIGUOUS", "2026-11-19T01:00:00.000Z", "b-quality"), id: "#TAMPER-AMBIGUOUS-evidence-b", observationId: "#TAMPER-AMBIGUOUS-observation-2" };
    const ambiguous = await serviceWithRows([makeObservation("#TAMPER-AMBIGUOUS", "2026-11-19T01:00:00.000Z", "a"), { ...makeObservation("#TAMPER-AMBIGUOUS", "2026-11-19T01:00:00.000Z", "b", [tamperedEvidence]), id: "#TAMPER-AMBIGUOUS-observation-2" }]).service.generate({ evaluationAt, eraPolicy, sampleThreshold: 1 });
    const tamperedAmbiguity = {
      ...ambiguous,
      observationAggregation: {
        ...ambiguous.observationAggregation!,
        coverageStatus: "VERIFIED" as const,
      },
    };
    const { contentFingerprint: _tamperedAmbiguityFingerprint, ...tamperedAmbiguityPayload } = tamperedAmbiguity;
    expect(validateNativeReferenceCandidateArtifact({ ...tamperedAmbiguityPayload, contentFingerprint: computeNativeReferenceCandidateContentFingerprint(tamperedAmbiguityPayload as never) })).toBe(false);
  });

  it("keeps future-ingested quality revisions out of earlier lineage and fingerprints", async () => {
    const current = makeEvidence("#AS-OF", "2026-11-19T02:00:00.000Z", "current");
    const future = { ...makeEvidence("#AS-OF", "2026-11-20T02:00:00.000Z", "future"), ingestedAt: new Date("2026-11-22T01:00:00.000Z"), id: "#AS-OF-evidence-future" };
    const base = await serviceWithRows([makeObservation("#AS-OF", "2026-11-19T01:00:00.000Z", "as-of-roster", [current])]).service.generate({ evaluationAt: "2026-11-21T00:00:00.000Z", eraPolicy, sampleThreshold: 1 });
    const withFuture = await serviceWithRows([makeObservation("#AS-OF", "2026-11-19T01:00:00.000Z", "as-of-roster", [current, future])]).service.generate({ evaluationAt: "2026-11-21T00:00:00.000Z", eraPolicy, sampleThreshold: 1 });
    expect(withFuture).toEqual(base);
  });

  it("fails closed instead of falling back to an older roster behind an available malformed observation", async () => {
    const older = makeObservation("#MALFORMED", "2026-11-19T01:00:00.000Z", "older");
    const malformed = {
      ...makeObservation("#MALFORMED", "2026-11-20T01:00:00.000Z", "newer-malformed"),
      id: "#MALFORMED-observation-2",
      firstObservedAt: new Date("2026-11-20T02:00:00.000Z"),
      observedAt: new Date("2026-11-22T01:00:00.000Z"),
      ingestedAt: new Date("2026-11-20T03:00:00.000Z"),
    };
    const artifact = await serviceWithRows([older, malformed]).service.generate({ evaluationAt, eraPolicy, sampleThreshold: 1 });
    expect(artifact.observationAggregation?.coverageStatus).toBe("AMBIGUOUS");
    expect(artifact.observationAggregation?.selectedObservationCount).toBe(0);
    expect(artifact.observationAggregation?.authorityLimitations).toContain("malformed_observation_available_as_of_cutoff");
    expect(artifact.diagnostics.every((diagnostic) => diagnostic.status === "UNKNOWN")).toBe(true);
    expect(validateNativeReferenceCandidateArtifact(artifact)).toBe(true);
  });

  it("accepts zero weights as missing evidence and uses shared inference", async () => {
    const observation = makeObservation("#ZERO", "2026-11-19T01:00:00.000Z");
    observation.members[0]!.rawWeight = 0;
    observation.qualityEvidence[0]!.weightStatus = "UNAVAILABLE";
    observation.qualityEvidence[0]!.sourceQualityReasonCodes = ["exact_war_binding_unavailable", "source_generation_unbound"];
    const { service } = serviceWithRows([observation]);
    const artifact = await service.generate({ evaluationAt, eraPolicy, sampleThreshold: 1 });
    const supported = artifact.diagnostics.find((diagnostic) => diagnostic.status === "SUPPORTED");
    expect(supported?.resolvedWeightCounts).toEqual({ RAW: 49, DEFERRED: 0, ESTIMATED: 1, UNRESOLVED: 0 });
  });

  it("fails closed on equal-time semantic ambiguity", async () => {
    const equalA = makeObservation("#AMBIGUOUS", "2026-11-19T01:00:00.000Z", "a");
    const equalB = { ...makeObservation("#AMBIGUOUS", "2026-11-19T01:00:00.000Z", "b"), id: "#AMBIGUOUS-observation-b" };
    const ambiguous = await serviceWithRows([equalA, equalB]).service.generate({ evaluationAt, eraPolicy, sampleThreshold: 1 });
    expect(ambiguous.observationAggregation?.coverageStatus).toBe("AMBIGUOUS");
    expect(ambiguous.diagnostics.every((diagnostic) => diagnostic.observedCandidateCount === 0)).toBe(true);
  });

  it("is read-only and bounds every query instead of the window", async () => {
    const { service, findMany } = serviceWithRows([makeObservation("#READ", "2026-11-19T01:00:00.000Z")]);
    const artifact = await service.generate({ evaluationAt, eraPolicy });
    expect(findMany).toHaveBeenNthCalledWith(1, expect.objectContaining({
      take: expect.any(Number),
      where: expect.objectContaining({ sourceWarNo: 1 }),
    }));
    expect(findMany).toHaveBeenNthCalledWith(2, expect.objectContaining({
      where: { id: { in: ["#READ-observation"] } },
    }));
    expect(artifact.sourceCategory).toBe("retained_fwa_observations");
  });
});

/**
 * #2296 roster freshness. Observations are deduplicated by (clanTag, rosterFingerprint), so selection orders them by
 * the latest time the source was seen serving each one: first sighting, quality revision or matchup-capture run.
 */
describe("identical-roster freshness", () => {
  const window = { ...eraPolicy, eraStartIso: "2026-10-22T00:00:00.000Z", eraEndIso: evaluationAt.toISOString() };
  const longAgo = "2026-10-01T00:00:00.000Z";
  const run = (firstSeenAt: string, lastSeenAt = firstSeenAt, clanTag = "#CLANA") => ({
    clanTag,
    firstSeenAt: new Date(firstSeenAt),
    lastSeenAt: new Date(lastSeenAt),
  });
  const roster = (id: string, firstSeenAt: string, overrides: Record<string, unknown> = {}, evidence?: ReturnType<typeof makeEvidence>[]) =>
    makeObservation("#CLANA", firstSeenAt, `roster-${id}`, evidence ?? [makeEvidence("#CLANA", firstSeenAt, `${id}-quality`)], {
      id,
      ...overrides,
    });
  const generate = (rows: unknown[], options: Record<string, unknown> = {}, submittedAt: string | null = null) => {
    const catalog = [{ clanTag: "#CLANA", lastSeenAt: evaluationAt, weightSubmitDate: submittedAt ? new Date(submittedAt) : null }];
    const service = new NativeHeatMapRefObservationCandidateService(
      fakeRetainedObservationDb(rows, catalog).db,
      vi.fn().mockResolvedValue(new Map()),
      { now: () => evaluationAt },
    );
    return service.generate({ evaluationAt, eraPolicy: window, sampleThreshold: 1, ...options });
  };
  const selected = async (rows: unknown[], options?: Record<string, unknown>, submittedAt?: string) => {
    const artifact = await generate(rows, options, submittedAt);
    expect(validateNativeReferenceCandidateArtifact(artifact)).toBe(true);
    return artifact.observationAggregation!.selectedObservations;
  };

  it("expires an unchanged roster that nothing inside the window confirms", async () => {
    expect(await selected([roster("a", longAgo)])).toEqual([]);
    expect(await selected([roster("a", longAgo, { matchupSightings: [run(longAgo, "2026-10-21T00:00:00.000Z")] })])).toEqual([]);
  });

  it("keeps an unchanged roster confirmed by a new quality revision", async () => {
    const confirmed = roster("a", longAgo, {}, [
      makeEvidence("#CLANA", longAgo, "old-opponent"),
      makeEvidence("#CLANA", "2026-11-20T00:00:00.000Z", "new-opponent"),
    ]);
    expect((await selected([confirmed]))[0]).toMatchObject({
      status: "QUALIFYING",
      firstObservedAtIso: longAgo,
      lastConfirmedAtIso: "2026-11-20T00:00:00.000Z",
    });
  });

  it("selects A after A, B, A when a new quality revision confirms the return", async () => {
    const a = roster("a", "2026-11-01T00:00:00.000Z", {}, [
      makeEvidence("#CLANA", "2026-11-01T00:00:00.000Z", "a-first"),
      makeEvidence("#CLANA", "2026-11-20T00:00:00.000Z", "a-again"),
    ]);
    const b = roster("b", "2026-11-10T00:00:00.000Z");
    expect((await selected([a, b]))[0]).toMatchObject({ observationId: "a", lastConfirmedAtIso: "2026-11-20T00:00:00.000Z" });
  });

  it("selects A after A, B, A when only matchup capture saw the return", async () => {
    const a = roster("a", "2026-11-01T00:00:00.000Z", {
      matchupSightings: [run("2026-11-01T00:00:00.000Z", "2026-11-09T00:00:00.000Z"), run("2026-11-18T00:00:00.000Z")],
    });
    const b = roster("b", "2026-11-10T00:00:00.000Z", { matchupSightings: [run("2026-11-10T00:00:00.000Z", "2026-11-17T00:00:00.000Z")] });
    expect((await selected([a, b]))[0]).toMatchObject({ observationId: "a", lastConfirmedAtIso: "2026-11-18T00:00:00.000Z" });
    // Without capture there is no record of the return, so B remains the latest confirmed roster.
    expect((await selected([{ ...a, matchupSightings: undefined }, b]))[0]).toMatchObject({ observationId: "b" });
  });

  it("keeps a roster that one unbroken capture run still confirms, without treating its weights as new", async () => {
    const a = roster("a", longAgo, { matchupSightings: [run(longAgo, "2026-11-20T00:00:00.000Z")] });
    const artifact = await generate([a]);
    expect(artifact.observationAggregation!.selectedObservations[0]).toMatchObject({
      status: "QUALIFYING",
      firstObservedAtIso: longAgo,
      lastConfirmedAtIso: "2026-11-20T00:00:00.000Z",
      weightAge: { class: "AGE_UNKNOWN", changedWeightCount: 0 },
    });
    expect(validateNativeReferenceCandidateArtifact(artifact)).toBe(true);
    expect(artifact.observationAggregation!.lineage[0]!.qualityEvidenceIds).toEqual(["#CLANA-evidence-a-quality"]);
    expect((await selected([a], {}, "2026-09-01T00:00:00.000Z"))[0]).toMatchObject({
      status: "EXCLUDED",
      reasonCode: "weights_stale",
    });
  });

  it("does not let a reverted roster's earlier weights count as changed", async () => {
    const a = roster("a", longAgo, { matchupSightings: [run("2026-11-18T00:00:00.000Z")] });
    const b = roster("b", "2026-11-10T00:00:00.000Z");
    b.members = makeMembers("#CLANA", 171_000, "b");
    expect((await selected([a, b], {}, "2026-09-01T00:00:00.000Z"))[0]).toMatchObject({
      observationId: "a",
      reasonCode: "weights_stale",
      weightAge: { changeEvidenceObservationIds: [] },
    });
  });

  it("keeps a confirmed roster excluded when its newest quality revision conflicts", async () => {
    const a = roster("a", longAgo, { matchupSightings: [run("2026-11-18T00:00:00.000Z")] }, [
      makeEvidence("#CLANA", longAgo, "clean"),
      makeEvidence("#CLANA", "2026-10-02T00:00:00.000Z", "conflict", { structuralStatus: "CONFLICTING" }),
    ]);
    expect((await selected([a]))[0]).toMatchObject({ status: "EXCLUDED", reasonCode: "quality_conflict" });
  });

  it("fails closed when two rosters are confirmed at the same instant", async () => {
    const artifact = await generate([
      roster("a", "2026-11-01T00:00:00.000Z", { matchupSightings: [run("2026-11-18T00:00:00.000Z")] }),
      roster("b", "2026-11-10T00:00:00.000Z", { matchupSightings: [run("2026-11-18T00:00:00.000Z")] }),
    ]);
    expect(artifact.observationAggregation!.coverageStatus).toBe("AMBIGUOUS");
    expect(artifact.diagnostics.every((diagnostic) => diagnostic.status === "UNKNOWN")).toBe(true);
    expect(validateNativeReferenceCandidateArtifact(artifact)).toBe(true);
  });

  it.each([
    ["starts after the cutoff", run("2026-11-22T00:00:00.000Z")],
    ["straddles the cutoff with no confirmation inside the window", run(longAgo, "2026-11-22T00:00:00.000Z")],
    ["ends before it starts", run("2026-11-20T00:00:00.000Z", "2026-11-19T00:00:00.000Z")],
    ["belongs to another clan", run("2026-11-18T00:00:00.000Z", "2026-11-18T00:00:00.000Z", "#OTHER")],
  ])("ignores a capture run that %s", async (_label, sighting) => {
    expect(await selected([roster("a", longAgo, { matchupSightings: [sighting] })])).toEqual([]);
  });

  it("is unchanged at the same cutoff after an in-window run advances", async () => {
    const at = (lastSeenAt: string) => [roster("a", longAgo, { matchupSightings: [run("2026-11-18T00:00:00.000Z", lastSeenAt)] })];
    const before = await generate(at("2026-11-20T00:00:00.000Z"));
    expect((await generate(at("2026-11-25T00:00:00.000Z"))).contentFingerprint).toBe(before.contentFingerprint);
  });

  it("cannot reconstruct a confirmation once the only confirming run advances past the cutoff", async () => {
    const at = (lastSeenAt: string) => [roster("a", longAgo, { matchupSightings: [run(longAgo, lastSeenAt)] })];
    const generated = await generate(at("2026-11-20T00:00:00.000Z"), { sampleThreshold: undefined });
    const revalidation = buildCanonicalRevalidationInput(generated);

    const unchanged = await generate(at("2026-11-20T00:00:00.000Z"), revalidation);
    expect(unchanged.contentFingerprint).toBe(generated.contentFingerprint);

    const advanced = await generate(at("2026-11-21T00:30:00.000Z"), revalidation);
    expect(advanced.observationAggregation!.selectedObservations).toEqual([]);
    expect(advanced.contentFingerprint).not.toBe(generated.contentFingerprint);
  });

  it.each(["2026-11-20T00:00:00.000Z", "2026-11-19T00:00:00.000Z"])(
    "never adopts a candidate-supplied confirmation of %s, although a stored run covers it",
    async (claimed) => {
      const rows = (lastSeenAt: string) => [roster("a", longAgo, { matchupSightings: [run(longAgo, lastSeenAt)] })];
      const genuine = await generate(rows("2026-11-20T00:00:00.000Z"), { sampleThreshold: undefined });
      const aggregation = genuine.observationAggregation!;
      const { contentFingerprint: _fingerprint, ...payload } = {
        ...genuine,
        observationAggregation: {
          ...aggregation,
          selectedObservations: aggregation.selectedObservations.map((row) => ({ ...row, lastConfirmedAtIso: claimed })),
          lineage: aggregation.lineage.map((row) => ({ ...row, lastConfirmedAtIso: claimed })),
        },
      };
      const fabricated = { ...payload, contentFingerprint: computeNativeReferenceCandidateContentFingerprint(payload) };
      // Internally consistent, so only regeneration from retained rows can expose it.
      expect(validateNativeReferenceCandidateArtifact(fabricated)).toBe(true);

      const rebuilt = await generate(rows("2026-11-21T00:30:00.000Z"), buildCanonicalRevalidationInput(fabricated));
      expect(rebuilt.observationAggregation!.selectedObservations).toEqual([]);
      expect(rebuilt.contentFingerprint).not.toBe(fabricated.contentFingerprint);
    },
  );

  it("publishes lineage for a roster confirmed only by capture", async () => {
    const rows = Array.from({ length: 5 }, (_, index) => {
      const clanTag = `#CLAN${index}`;
      return makeObservation(clanTag, longAgo, undefined, undefined, {
        matchupSightings: [run("2026-11-18T00:00:00.000Z", "2026-11-18T00:00:00.000Z", clanTag)],
      });
    });
    const service = new NativeHeatMapRefObservationCandidateService(fakeRetainedObservationDb(rows).db, vi.fn(), {
      now: () => evaluationAt,
    });
    const artifact = await service.generate({ evaluationAt, eraPolicy: window });
    expect(validatePublishableCandidate(artifact)).toBeNull();
    expect(buildNativeHeatMapReferencePreview(artifact).lineage[0]!.weightProvenance.weightAge).toMatchObject({
      rosterFirstObservedAtIso: longAgo,
      rosterLastConfirmedAtIso: "2026-11-18T00:00:00.000Z",
    });
  });
});
