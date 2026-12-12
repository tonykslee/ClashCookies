import type { NativeReferenceBandLayoutPolicy } from "../helper/nativeHeatMapRefBands";
import { createHash } from "node:crypto";
import type { Prisma, PrismaClient } from "@prisma/client";
import { prisma } from "../prisma";
import {
  computeNativeReferenceCandidateContentFingerprint,
  generateNativeHeatMapRefCandidate,
  NATIVE_REFERENCE_ERA_POLICY_VERSION,
  NATIVE_REFERENCE_RETAINED_OBSERVATION_EVIDENCE_TRUST,
  NATIVE_REFERENCE_RETAINED_OBSERVATION_SOURCE_CATEGORY,
  NATIVE_REFERENCE_OBSERVATION_AGGREGATION_CONTRACT_VERSION,
  NATIVE_REFERENCE_OBSERVATION_SELECTION_POLICY_VERSION,
  NATIVE_REFERENCE_OBSERVATION_QUALITY_POLICY_VERSION,
  type NativeReferenceBandDefinition,
  type NativeReferenceCandidateArtifact,
  type NativeReferenceEraPolicy,
  type NativeReferenceObservationAggregationMetadata,
  type NativeReferenceObservationMode,
  type NativeReferenceSourceRoster,
} from "../helper/nativeHeatMapRefCandidate";
import { resolveFwaWeightRows } from "../helper/fwaWeightResolution";
import {
  classifyNativeReferenceWeightAge,
  nativeReferenceWeightRecencyFloor,
  usableClanSubmissionDate,
  type NativeReferenceWeightAgeClass,
} from "../helper/nativeReferenceWeightAge";
import {
  selectActiveNativeReferencePopulation,
  type NativeReferenceActivePopulation,
} from "../helper/nativeReferenceCoverage";
import {
  listOpenDeferredWeightRowsByClanAndPlayerTags,
  type OpenWeightInputDefermentMatchRow,
} from "./WeightInputDefermentService";
import {
  FWA_WAR_MEMBERS_EVIDENCE_SCHEMA_VERSION,
  FWA_WAR_MEMBERS_OBSERVATION_SCHEMA_VERSION,
  FWA_WAR_MEMBERS_UNKNOWN_SOURCE_AUTHORITY,
} from "./fwa-feeds/FwaWarMembersObservationService";
import { FWA_WAR_MEMBERS_SOURCE_CONTRACT_VERSION } from "./fwa-feeds/FwaWarMembersSourceEvidence";
import { normalizeFwaTag } from "./fwa-feeds/normalize";

export const NATIVE_OBSERVATION_AGGREGATION_CONTRACT_VERSION = NATIVE_REFERENCE_OBSERVATION_AGGREGATION_CONTRACT_VERSION;
export const NATIVE_OBSERVATION_SELECTION_POLICY_VERSION = NATIVE_REFERENCE_OBSERVATION_SELECTION_POLICY_VERSION;
export const NATIVE_OBSERVATION_QUALITY_POLICY_VERSION = NATIVE_REFERENCE_OBSERVATION_QUALITY_POLICY_VERSION;
/** Query-size bounds only: every observation in the window is processed regardless of these values. */
export const NATIVE_OBSERVATION_HEADER_PAGE_SIZE = 2_000;
export const NATIVE_OBSERVATION_DETAIL_BATCH_SIZE = 200;
/** A cutoff older than this is a replay: today's catalog cannot describe it. */
export const NATIVE_REFERENCE_REPLAY_CUTOFF_AGE_MS = 24 * 60 * 60 * 1000;

type ObservationDb = Pick<PrismaClient, "fwaWarMembersObservation" | "fwaClanCatalog">;

type ObservationHeader = {
  id: string;
  clanTag: string;
  firstObservedAt: Date;
  observedAt: Date;
  ingestedAt: Date;
  qualityEvidence?: Pick<RetainedEvidence, "firstObservedAt" | "observedAt" | "ingestedAt">[];
  /** Optional capture evidence; absent or partial coverage only means fewer confirmations. */
  matchupSightings?: SightingRun[];
};

type SightingRun = { clanTag: string; firstSeenAt: Date; lastSeenAt: Date };

/** A header accepted into the window, with the latest time the source was seen serving this roster. */
type WindowHeader = ObservationHeader & {
  lastConfirmedAt: Date;
  /** True when the roster was first seen before the window and only later evidence confirms it. */
  carriedIntoWindow: boolean;
};

type RetainedObservationQuery = Prisma.FwaWarMembersObservationGetPayload<{
  include: { members: true; qualityEvidence: true };
}>;

type RetainedMember = Pick<
  RetainedObservationQuery["members"][number],
  "observationId" | "playerTag" | "position" | "townHall" | "rawWeight"
>;

type RetainedEvidence = {
  id: string;
  evidenceSchemaVersion: string;
  sourceContractVersion: string;
  sourceWarNo: number;
  firstObservedAt: Date | string;
  observedAt: Date | string;
  ingestedAt: Date | string;
  sourceQualityFingerprint: string;
  structuralStatus: string;
  rosterCompletenessStatus: string;
  weightStatus: string;
  sourceAuthorityStatus: string;
  sourceQualityReasonCodes: unknown;
};

type RetainedObservation = {
  id: string;
  clanTag: string;
  sourceContractVersion: string;
  observationSchemaVersion: string;
  sourceWarNo: number;
  firstObservedAt: Date | string;
  observedAt: Date | string;
  ingestedAt: Date | string;
  rosterFingerprint: string;
  members: RetainedMember[];
  qualityEvidence: RetainedEvidence[];
};

function mapRetainedObservation(row: RetainedObservationQuery): RetainedObservation {
  return {
    id: row.id,
    clanTag: row.clanTag,
    sourceContractVersion: row.sourceContractVersion,
    observationSchemaVersion: row.observationSchemaVersion,
    sourceWarNo: row.sourceWarNo,
    firstObservedAt: row.firstObservedAt,
    observedAt: row.observedAt,
    ingestedAt: row.ingestedAt,
    rosterFingerprint: row.rosterFingerprint,
    members: row.members.map((member) => ({
      observationId: member.observationId,
      playerTag: member.playerTag,
      position: member.position,
      townHall: member.townHall,
      rawWeight: member.rawWeight,
    })),
    qualityEvidence: row.qualityEvidence,
  };
}

type CandidateInput = {
  evaluationAt: Date | string;
  eraPolicy: NativeReferenceEraPolicy;
  sampleThreshold?: number;
  bandDefinitions?: readonly NativeReferenceBandDefinition[];
  bandLayoutPolicy?: NativeReferenceBandLayoutPolicy;
  defermentScope?: { guildId: string; clanTag: string };
  /** Evaluate an earlier cutoff without catalog submission dates; the result cannot be published. */
  replay?: boolean;
  /** Publish revalidation only: keep the catalog sync time recorded when the candidate was generated. */
  recordedCatalogSyncedAtIso?: string;
  /** Publish revalidation only: confirmation times recorded at generation, keyed by observation id. */
  recordedConfirmedAtIso?: ReadonlyMap<string, string>;
};

export type NativeReferenceClanSelectionSummary = {
  clanTag: string;
  status: "QUALIFYING" | "EXCLUDED";
  reasonCode: string | null;
  /** True when every observation of this clan in the window has no members. */
  onlyEmptyRosters: boolean;
  /** Why newer observations were skipped to reach the selected roster. */
  skippedNewer: "NONE" | "EMPTY_ROSTER" | "OTHER_SIZE";
  weightAgeClass: NativeReferenceWeightAgeClass | null;
};

export type NativeHeatMapRefObservationCandidateContext = {
  artifact: NativeReferenceCandidateArtifact;
  sourceRosters: readonly NativeReferenceSourceRoster[];
  readRowCount: number;
  eligibleSemanticLineageCount: number;
  malformedAvailableObservationCount: number;
  malformedClanTags: readonly string[];
  clanSelections: readonly NativeReferenceClanSelectionSummary[];
  activePopulation: NativeReferenceActivePopulation;
};

type Selection = {
  clanTag: string;
  observation: RetainedObservation;
  evidence: RetainedEvidence | null;
  status: "QUALIFYING" | "EXCLUDED";
  reasonCode: string | null;
  roster: NativeReferenceSourceRoster | null;
  onlyEmptyRosters: boolean;
  skippedNewer: NativeReferenceClanSelectionSummary["skippedNewer"];
  changedPlayerTags: ReadonlySet<string>;
  weightAgeClass: NativeReferenceWeightAgeClass | null;
  clanSubmittedAt: Date | null;
  lastConfirmedAt: Date;
  changeEvidenceObservationIds: readonly string[];
};

type LineageEntry = NativeReferenceObservationAggregationMetadata["lineage"][number];

type ObservationEvaluation = {
  observation: RetainedObservation;
  evidence: RetainedEvidence | null;
  members: RetainedMember[];
  reasonCode: string | null;
  evidenceAmbiguous: boolean;
};

/** Accumulates one clan's newest-first walk while its observations arrive in batches. */
type ClanWalk = {
  clanTag: string;
  headers: WindowHeader[];
  processed: number;
  decided: ObservationEvaluation | null;
  newest: ObservationEvaluation | null;
  skipped: LineageEntry[];
  tied: LineageEntry[];
  skippedNewer: NativeReferenceClanSelectionSummary["skippedNewer"];
  onlyEmptyRosters: boolean;
  changedPlayerTags: Set<string>;
  /** Older observations that first showed a different value; at most one per roster member. */
  changeEvidence: LineageEntry[];
};

function parseDate(value: Date | string): Date | null {
  const parsed = value instanceof Date ? value : new Date(value);
  return Number.isFinite(parsed.getTime()) ? parsed : null;
}

function iso(value: Date): string {
  return value.toISOString();
}

function compareDesc(left: Date, right: Date): number {
  return right.getTime() - left.getTime();
}

function evidenceAvailableAsOf(
  evidence: Pick<RetainedEvidence, "firstObservedAt" | "observedAt" | "ingestedAt">,
  evaluationAt: Date,
): boolean {
  const firstObservedAt = parseDate(evidence.firstObservedAt);
  const observedAt = parseDate(evidence.observedAt);
  const ingestedAt = parseDate(evidence.ingestedAt);
  return Boolean(
    firstObservedAt &&
    observedAt &&
    ingestedAt &&
    firstObservedAt <= observedAt &&
    observedAt <= ingestedAt &&
    observedAt <= evaluationAt &&
    ingestedAt <= evaluationAt,
  );
}

/**
 * Purpose: the latest time, as known at the cutoff, that the source was seen serving this exact roster.
 * Only times that never change are used first: the first sighting, quality revisions and capture-run starts.
 * A run's lastSeenAt advances in place, so it is read only when nothing else falls inside the window.
 * Confirmation never dates the roster's weights.
 */
function rosterConfirmedAtMs(input: {
  header: ObservationHeader;
  clanTag: string;
  observedAt: Date;
  eraStart: Date;
  evaluationAt: Date;
  recordedIso: string | undefined;
}): number {
  const cutoffMs = input.evaluationAt.getTime();
  const runs = (input.header.matchupSightings ?? []).flatMap((run) => {
    const first = parseDate(run.firstSeenAt)?.getTime();
    const last = parseDate(run.lastSeenAt)?.getTime();
    const sound = first !== undefined && last !== undefined && first <= last && first <= cutoffMs;
    return sound && normalizeFwaTag(run.clanTag) === input.clanTag ? [{ first, last }] : [];
  });
  const fixed = Math.max(
    input.observedAt.getTime(),
    ...(input.header.qualityEvidence ?? [])
      .filter((evidence) => evidenceAvailableAsOf(evidence, input.evaluationAt))
      .map((evidence) => parseDate(evidence.observedAt)!.getTime()),
    ...runs.map((run) => run.first),
  );
  if (fixed >= input.eraStart.getTime()) return fixed;
  // A recorded time is only honoured inside a stored run and at or before the cutoff.
  const recordedMs = input.recordedIso ? parseDate(input.recordedIso)?.getTime() : undefined;
  return Math.max(
    fixed,
    ...runs.filter((run) => run.last <= cutoffMs).map((run) => run.last),
    ...(recordedMs !== undefined && recordedMs <= cutoffMs && runs.some((run) => run.first <= recordedMs && recordedMs <= run.last)
      ? [recordedMs]
      : []),
  );
}

function reasonCodes(value: unknown): string[] {
  return Array.isArray(value)
    ? [...new Set(value.filter((entry): entry is string => typeof entry === "string"))].sort()
    : [];
}

function sourceQualityIsEligible(evidence: RetainedEvidence): string | null {
  if (evidence.evidenceSchemaVersion !== FWA_WAR_MEMBERS_EVIDENCE_SCHEMA_VERSION) return "quality_evidence_version";
  if (evidence.sourceContractVersion !== FWA_WAR_MEMBERS_SOURCE_CONTRACT_VERSION) return "source_contract_version";
  if (evidence.sourceWarNo !== 1) return "source_war_number";
  if (evidence.sourceAuthorityStatus !== FWA_WAR_MEMBERS_UNKNOWN_SOURCE_AUTHORITY) return "source_authority_conflict";
  if (evidence.structuralStatus === "CONFLICTING" || evidence.rosterCompletenessStatus === "CONFLICTING" || evidence.weightStatus === "CONFLICTING") return "quality_conflict";
  const reasons = new Set(reasonCodes(evidence.sourceQualityReasonCodes));
  const disqualifyingReasons = [
    "parser_rejected",
    "discarded_row",
    "evidence_ineligible",
    "accepted_rows_mismatch",
    "row_correspondence_inconsistent",
    "source_timestamp_invalid",
    "source_timestamp_inconsistent",
    "duplicate_player_identity",
    "duplicate_position",
    "invalid_position",
    "opponent_identity_conflict",
    "roster_size_mismatch",
    "position_coverage_incomplete",
    "invalid_weight",
    "total_weight_mismatch",
  ];
  return disqualifyingReasons.find((reason) => reasons.has(reason)) ?? null;
}

/** Purpose: check stored member structure before size, so a wrong size is only reported when nothing else is wrong. */
function validateMembers(observation: RetainedObservation): { members: RetainedMember[]; reasonCode: string | null } {
  const clanTag = normalizeFwaTag(observation.clanTag);
  if (!clanTag) return { members: [], reasonCode: "member_roster_mismatch" };
  const members = [...observation.members].sort((left, right) =>
    (left.position ?? Number.MAX_SAFE_INTEGER) - (right.position ?? Number.MAX_SAFE_INTEGER) ||
    left.playerTag.localeCompare(right.playerTag),
  );
  const positions = new Set<number>();
  const players = new Set<string>();
  for (const member of members) {
    const playerTag = normalizeFwaTag(member.playerTag);
    const position = member.position;
    if (member.observationId !== observation.id) return { members: [], reasonCode: "member_ownership_mismatch" };
    if (!playerTag || typeof position !== "number" || !Number.isInteger(position) || position < 1 || position > 50 || positions.has(position)) {
      return { members: [], reasonCode: "member_structure" };
    }
    if (players.has(playerTag)) return { members: [], reasonCode: "duplicate_player_identity" };
    if (member.rawWeight !== null && (!Number.isInteger(member.rawWeight) || member.rawWeight < 0)) return { members: [], reasonCode: "invalid_weight" };
    positions.add(position);
    players.add(playerTag);
  }
  if (members.length !== 50) return { members: [], reasonCode: "member_count_mismatch" };
  return {
    members: members.map((member) => ({ ...member, clanTag, playerTag: normalizeFwaTag(member.playerTag) })),
    reasonCode: null,
  };
}

/** Purpose: judge one observation against the as-of quality revision and structural rules. */
function evaluateObservation(observation: RetainedObservation, evaluationAt: Date): ObservationEvaluation {
  // The newest revision governs even if it predates the window: an identical recapture writes no new one.
  const evidenceCandidates = observation.qualityEvidence
    .filter((evidence) => evidenceAvailableAsOf(evidence, evaluationAt))
    .sort((left, right) => compareDesc(parseDate(left.observedAt)!, parseDate(right.observedAt)!) || left.id.localeCompare(right.id));
  const newestEvidence = evidenceCandidates[0] ?? null;
  const evidenceAmbiguous = newestEvidence
    ? evidenceCandidates.filter((evidence) => parseDate(evidence.observedAt)!.getTime() === parseDate(newestEvidence.observedAt)!.getTime()).length > 1
    : false;
  const evidence = evidenceAmbiguous ? null : newestEvidence;
  const memberValidation = validateMembers(observation);
  const qualityReason = evidence ? sourceQualityIsEligible(evidence) : "quality_evidence_unavailable";
  const versionReason = observation.observationSchemaVersion !== FWA_WAR_MEMBERS_OBSERVATION_SCHEMA_VERSION
    ? "observation_schema_version"
    : observation.sourceContractVersion !== FWA_WAR_MEMBERS_SOURCE_CONTRACT_VERSION
      ? "source_contract_version"
      : observation.sourceWarNo !== 1
        ? "source_war_number"
        : null;
  const structureReason = memberValidation.reasonCode === "member_count_mismatch" ? null : memberValidation.reasonCode;
  const reasonCode = evidenceAmbiguous
    ? "quality_evidence_ambiguous"
    : versionReason ?? structureReason ?? qualityReason ?? memberValidation.reasonCode;
  return { observation, evidence, members: memberValidation.members, reasonCode, evidenceAmbiguous };
}

/** Purpose: list the in-window quality revisions, or the governing one when a confirmed roster has none. */
function lineageQualityEvidenceIds(row: RetainedObservation, eraStart: Date, evaluationAt: Date): string[] {
  const available = row.qualityEvidence.filter((evidence) => evidenceAvailableAsOf(evidence, evaluationAt));
  const inWindow = available.filter((evidence) => parseDate(evidence.firstObservedAt)! >= eraStart);
  const newestMs = Math.max(...available.map((evidence) => parseDate(evidence.observedAt)!.getTime()));
  return (inWindow.length > 0 ? inWindow : available.filter((evidence) => parseDate(evidence.observedAt)!.getTime() === newestMs))
    .map((evidence) => evidence.id)
    .sort((left, right) => left.localeCompare(right));
}

/** Purpose: describe one observation for lineage without copying member data. */
function lineageEntry(
  clanTag: string,
  row: RetainedObservation,
  selectionStatus: LineageEntry["selectionStatus"],
  header: WindowHeader,
  eraStart: Date,
  evaluationAt: Date,
): LineageEntry {
  return {
    lastConfirmedAtIso: iso(header.lastConfirmedAt),
    clanTag,
    observationId: row.id,
    rosterFingerprint: row.rosterFingerprint,
    firstObservedAtIso: iso(parseDate(row.firstObservedAt)!),
    observedAtIso: iso(parseDate(row.observedAt)!),
    ingestedAtIso: iso(parseDate(row.ingestedAt)!),
    selectionStatus,
    qualityEvidenceIds: lineageQualityEvidenceIds(row, eraStart, evaluationAt),
    weightProvenance: row.members.reduce((counts, member) => {
      if (member.rawWeight !== null && member.rawWeight > 0) counts.RAW += 1;
      else counts.UNRESOLVED += 1;
      return counts;
    }, emptyWeightProvenance()),
  };
}

/** Purpose: record players whose selected weight differs from an older, quality-eligible sighting. */
function collectWeightChanges(
  walk: ClanWalk,
  older: ObservationEvaluation,
  header: WindowHeader,
  eraStart: Date,
  evaluationAt: Date,
): void {
  const recencyFloor = nativeReferenceWeightRecencyFloor(evaluationAt);
  if (!walk.decided || walk.decided.reasonCode !== null) return;
  if (older.reasonCode !== null && older.reasonCode !== "member_count_mismatch") return;
  if (parseDate(older.observation.firstObservedAt)!.getTime() < recencyFloor.getTime()) return;
  // Only a roster first seen before the selected one shows a change; a later confirmation never makes weights new.
  if (parseDate(older.observation.firstObservedAt)! >= parseDate(walk.decided.observation.firstObservedAt)!) return;
  const selected = new Map(walk.decided.members.map((member) => [member.playerTag, member.rawWeight]));
  const before = walk.changedPlayerTags.size;
  for (const member of older.observation.members) {
    const playerTag = normalizeFwaTag(member.playerTag);
    const current = selected.get(playerTag);
    if (current && current > 0 && member.rawWeight && member.rawWeight > 0 && member.rawWeight !== current) {
      walk.changedPlayerTags.add(playerTag);
    }
  }
  if (walk.changedPlayerTags.size > before) {
    walk.changeEvidence.push(lineageEntry(walk.clanTag, older.observation, "WEIGHT_CHANGE_EVIDENCE", header, eraStart, evaluationAt));
  }
}

/**
 * Purpose: advance a clan's latest-confirmed-first walk by one observation. Only a clean roster of the
 * wrong size is stepped over; any other problem ends the walk and excludes the clan.
 */
function advanceClanWalk(walk: ClanWalk, row: RetainedObservation, eraStart: Date, evaluationAt: Date): void {
  const index = walk.processed;
  walk.processed += 1;
  if (row.members.length > 0) walk.onlyEmptyRosters = false;
  const evaluation = evaluateObservation(row, evaluationAt);
  if (index === 0) walk.newest = evaluation;
  const header = walk.headers[index]!;
  const time = header.lastConfirmedAt.getTime();
  const sharesTime = (other: WindowHeader | undefined) => other?.lastConfirmedAt.getTime() === time;

  if (walk.decided) {
    const decidedId = walk.decided.observation.id;
    if (walk.tied.length > 0 && walk.headers.find((entry) => entry.id === decidedId)!.lastConfirmedAt.getTime() === time) {
      walk.tied.push(lineageEntry(walk.clanTag, row, "AMBIGUOUS", header, eraStart, evaluationAt));
      return;
    }
    collectWeightChanges(walk, evaluation, header, eraStart, evaluationAt);
    return;
  }
  if (sharesTime(walk.headers[index + 1])) {
    walk.decided = evaluation;
    walk.tied.push(lineageEntry(walk.clanTag, row, "AMBIGUOUS", header, eraStart, evaluationAt));
    return;
  }
  if (evaluation.reasonCode === "member_count_mismatch") {
    if (walk.skipped.length === 0) walk.skippedNewer = row.members.length === 0 ? "EMPTY_ROSTER" : "OTHER_SIZE";
    walk.skipped.push(lineageEntry(walk.clanTag, row, "SKIPPED_SIZE", header, eraStart, evaluationAt));
    return;
  }
  walk.decided = evaluation;
}

/** Purpose: turn a finished walk into one clan selection and its lineage. */
function finishClanWalk(walk: ClanWalk, eraStart: Date, evaluationAt: Date): { selection: Selection; lineage: LineageEntry[] } {
  const evaluation = walk.decided ?? walk.newest!;
  const { observation, evidence, members, reasonCode } = evaluation;
  const header = walk.headers.find((entry) => entry.id === observation.id)!;
  const lineage = walk.tied.length > 0
    ? [...walk.skipped, ...walk.tied, ...walk.changeEvidence]
    : [
        // With no 50-player roster the newest observation is reported and nothing counts as skipped.
        ...(walk.decided ? walk.skipped : []),
        lineageEntry(walk.clanTag, observation, "SELECTED", header, eraStart, evaluationAt),
        ...walk.changeEvidence,
      ];
  return {
    lineage,
    selection: {
      clanTag: walk.clanTag,
      observation,
      evidence,
      status: reasonCode ? "EXCLUDED" : "QUALIFYING",
      reasonCode,
      onlyEmptyRosters: walk.onlyEmptyRosters,
      skippedNewer: walk.decided ? walk.skippedNewer : "NONE",
      changedPlayerTags: walk.changedPlayerTags,
      weightAgeClass: null,
      clanSubmittedAt: null,
      lastConfirmedAt: header.lastConfirmedAt,
      changeEvidenceObservationIds: walk.changeEvidence.map((entry) => entry.observationId).sort(),
      roster: reasonCode
        ? null
        : buildSourceRoster(walk.clanTag, header.carriedIntoWindow ? header.lastConfirmedAt : parseDate(observation.observedAt)!, members),
    },
  };
}

/** Purpose: convert a qualifying observation into the shared native roster shape. */
function buildSourceRoster(clanTag: string, sourceSeenAt: Date, members: RetainedMember[]): NativeReferenceSourceRoster {
  return {
    clanTag,
    rosterSize: members.length,
    totalRawWeight: members.reduce((sum, member) => sum + (member.rawWeight && member.rawWeight > 0 ? member.rawWeight : 0), 0),
    totalEffectiveWeight: null,
    observedAt: sourceSeenAt,
    sourceUpdatedAt: sourceSeenAt,
    sourceWarId: null,
    sourceWarStartTime: null,
    sourceWarEndTime: null,
    sourceWarState: null,
    sourceCurrentWarUpdatedAt: null,
    sourceIdentityStatus: "UNAVAILABLE",
    sourceMatchType: null,
    sourceMemberCompletenessStatus: "VERIFIED",
    members: members.map((member) => ({
      clanTag,
      playerTag: member.playerTag,
      position: member.position,
      townHall: member.townHall,
      rawWeight: member.rawWeight,
      effectiveWeight: null,
      effectiveWeightStatus: "UNRESOLVED" as const,
    })),
  };
}

function stableMetadata(metadata: NativeReferenceObservationAggregationMetadata): NativeReferenceObservationAggregationMetadata {
  return {
    ...metadata,
    selectedObservations: [...metadata.selectedObservations].sort((left, right) => left.clanTag.localeCompare(right.clanTag)),
    lineage: [...metadata.lineage].sort((left, right) => left.clanTag.localeCompare(right.clanTag) || left.observedAtIso.localeCompare(right.observedAtIso) || left.observationId.localeCompare(right.observationId)),
  };
}

type WeightFreshnessCounts = {
  changedWeightCount: number;
  unchangedWeightCount: number;
  deferredWeightCount: number;
  estimatedWeightCount: number;
};

/** Purpose: describe individual weight evidence for a stale roster that is never resolved further. */
function emptyWeightFreshness(selection: Selection): WeightFreshnessCounts {
  return { changedWeightCount: selection.changedPlayerTags.size, unchangedWeightCount: 0, deferredWeightCount: 0, estimatedWeightCount: 0 };
}

function emptyWeightProvenance(): { RAW: number; DEFERRED: number; ESTIMATED: number; UNRESOLVED: number } {
  return { RAW: 0, DEFERRED: 0, ESTIMATED: 0, UNRESOLVED: 0 };
}

/** Purpose: read immutable WarMembers observations and quality revisions as-of an explicit policy cutoff. */
export class NativeHeatMapRefObservationCandidateService {
  private readonly db: ObservationDb;
  private readonly readDeferredWeights: typeof listOpenDeferredWeightRowsByClanAndPlayerTags;
  private readonly headerPageSize: number;
  private readonly detailBatchSize: number;
  private readonly now: () => Date;

  constructor(
    db: ObservationDb = prisma,
    readDeferredWeights: typeof listOpenDeferredWeightRowsByClanAndPlayerTags = listOpenDeferredWeightRowsByClanAndPlayerTags,
    options: { headerPageSize?: number; detailBatchSize?: number; now?: () => Date } = {},
  ) {
    this.db = db;
    this.readDeferredWeights = readDeferredWeights;
    this.headerPageSize = Math.max(1, Math.trunc(options.headerPageSize ?? NATIVE_OBSERVATION_HEADER_PAGE_SIZE));
    this.detailBatchSize = Math.max(1, Math.trunc(options.detailBatchSize ?? NATIVE_OBSERVATION_DETAIL_BATCH_SIZE));
    this.now = options.now ?? (() => new Date());
  }

  /** Purpose: page through identifiers and timestamps of every observation in the window. */
  private async readHeaders(input: { evaluationAt: Date; eraStart: Date }): Promise<ObservationHeader[]> {
    const headers: ObservationHeader[] = [];
    let afterId: string | null = null;
    for (;;) {
      const page: ObservationHeader[] = await this.db.fwaWarMembersObservation.findMany({
        where: {
          sourceWarNo: 1,
          ingestedAt: { lte: input.evaluationAt },
          OR: [
            { observedAt: { gte: input.eraStart } },
            { firstObservedAt: { gte: input.eraStart } },
            // An unchanged roster first seen earlier stays in scope when the source confirmed it again.
            { qualityEvidence: { some: { firstObservedAt: { gte: input.eraStart }, ingestedAt: { lte: input.evaluationAt } } } },
            { matchupSightings: { some: { firstSeenAt: { lte: input.evaluationAt }, lastSeenAt: { gte: input.eraStart } } } },
          ],
          ...(afterId === null ? {} : { id: { gt: afterId } }),
        },
        orderBy: { id: "asc" },
        take: this.headerPageSize,
        select: {
          id: true,
          clanTag: true,
          firstObservedAt: true,
          observedAt: true,
          ingestedAt: true,
          qualityEvidence: {
            where: { firstObservedAt: { gte: input.eraStart }, ingestedAt: { lte: input.evaluationAt } },
            select: { firstObservedAt: true, observedAt: true, ingestedAt: true },
          },
          matchupSightings: {
            where: { firstSeenAt: { lte: input.evaluationAt }, lastSeenAt: { gte: input.eraStart } },
            select: { clanTag: true, firstSeenAt: true, lastSeenAt: true },
          },
        },
      });
      headers.push(...page);
      if (page.length < this.headerPageSize) return headers;
      afterId = page[page.length - 1]!.id;
    }
  }

  /** Purpose: load members and quality revisions for one bounded batch, failing if any row is missing. */
  private async readDetails(ids: readonly string[]): Promise<Map<string, RetainedObservation>> {
    const rows = await this.db.fwaWarMembersObservation.findMany({
      where: { id: { in: [...ids] } },
      include: { members: true, qualityEvidence: true },
    });
    const byId = new Map(rows.map((row) => [row.id, mapRetainedObservation(row)]));
    if (ids.some((id) => !byId.has(id))) throw new Error("retained observation read was incomplete");
    return byId;
  }

  /** Purpose: walk every clan latest-confirmed-first while holding at most one detail batch in memory. */
  private async walkClans(walks: ClanWalk[], eraStart: Date, evaluationAt: Date): Promise<void> {
    const queue = walks.flatMap((walk) => walk.headers.map((header) => ({ walk, id: header.id })));
    for (let start = 0; start < queue.length; start += this.detailBatchSize) {
      const batch = queue.slice(start, start + this.detailBatchSize);
      const details = await this.readDetails(batch.map((entry) => entry.id));
      for (const entry of batch) advanceClanWalk(entry.walk, details.get(entry.id)!, eraStart, evaluationAt);
    }
  }

  /** Purpose: read the active population once; submission dates are only selected outside replay. */
  private async readCatalog(mode: NativeReferenceObservationMode): Promise<{
    population: NativeReferenceActivePopulation;
    submissionDates: ReadonlyMap<string, Date | null>;
  }> {
    const rows: { clanTag: string; lastSeenAt: Date; weightSubmitDate?: Date | null }[] =
      await this.db.fwaClanCatalog.findMany({
        select: { clanTag: true, lastSeenAt: true, ...(mode === "PUBLICATION" ? { weightSubmitDate: true } : {}) },
      });
    const catalog = rows.map((row) => ({ ...row, clanTag: normalizeFwaTag(row.clanTag) }));
    return {
      population: selectActiveNativeReferencePopulation(catalog),
      submissionDates: new Map(
        mode === "PUBLICATION" ? catalog.map((row) => [row.clanTag, row.weightSubmitDate ?? null]) : [],
      ),
    };
  }

  /** Purpose: keep clans that left the catalog out of targets and band sample counts. */
  private excludeInactiveClans(selections: Selection[], population: NativeReferenceActivePopulation): void {
    for (const selection of selections) {
      if (selection.status !== "QUALIFYING" || population.clanTags.has(selection.clanTag)) continue;
      selection.status = "EXCLUDED";
      selection.reasonCode = "clan_not_in_active_catalog";
      selection.roster = null;
    }
  }

  /** Purpose: apply the weight-age rule to qualifying selections. */
  private applyWeightAge(selections: Selection[], catalogDates: ReadonlyMap<string, Date | null>, evaluationAt: Date): void {
    for (const selection of selections) {
      if (selection.status !== "QUALIFYING") continue;
      const clanSubmittedAt = usableClanSubmissionDate(catalogDates.get(selection.clanTag), evaluationAt);
      selection.clanSubmittedAt = clanSubmittedAt;
      selection.weightAgeClass = classifyNativeReferenceWeightAge({
        clanSubmittedAt,
        rosterFirstObservedAt: parseDate(selection.observation.firstObservedAt)!,
        evaluationAt,
        weightChangeObserved: selection.changedPlayerTags.size > 0,
      });
      if (selection.weightAgeClass === "STALE") {
        selection.status = "EXCLUDED";
        selection.reasonCode = "weights_stale";
        selection.roster = null;
      }
    }
  }

  private async resolveDeferredWeights(
    selection: Selection[],
    input: CandidateInput,
    evaluationAt: Date,
    eraStart: Date,
    eraEnd: Date,
  ): Promise<Map<string, Map<string, OpenWeightInputDefermentMatchRow>>> {
    const scope = input.defermentScope;
    if (!scope?.guildId.trim() || !scope.clanTag.trim()) return new Map();
    const matching = selection.find((entry) => normalizeFwaTag(entry.clanTag) === normalizeFwaTag(scope.clanTag));
    if (!matching || !matching.roster) return new Map();
    return this.readDeferredWeights({
      guildId: scope.guildId,
      clanPlayerTags: [{ clanTag: matching.roster.clanTag, playerTags: matching.roster.members.map((member) => member.playerTag) }],
      createdAtWindow: { from: eraStart, through: evaluationAt },
    }).then((result) => {
      const clanRows = result.get(matching.roster!.clanTag) ?? result.get(normalizeFwaTag(matching.roster!.clanTag)) ?? new Map();
      const eligible = new Map<string, OpenWeightInputDefermentMatchRow>();
      for (const [playerTag, row] of clanRows) {
        const createdAt = row.createdAt instanceof Date ? row.createdAt : new Date(row.createdAt);
        if (Number.isFinite(createdAt.getTime()) && createdAt >= eraStart && createdAt <= eraEnd && createdAt <= evaluationAt) {
          eligible.set(normalizeFwaTag(playerTag), row);
        }
      }
      return new Map([[matching.roster!.clanTag, eligible]]);
    });
  }

  async generate(input: CandidateInput): Promise<NativeReferenceCandidateArtifact> {
    return (await this.generateWithContext(input)).artifact;
  }

  /** Purpose: expose the already-selected, internally resolved rosters to a read-only cohort audit without changing the artifact contract. */
  async generateWithContext(input: CandidateInput): Promise<NativeHeatMapRefObservationCandidateContext> {
    const evaluationAt = parseDate(input.evaluationAt);
    const eraStart = parseDate(input.eraPolicy.eraStartIso);
    const eraEnd = parseDate(input.eraPolicy.eraEndIso);
    if (!evaluationAt || !eraStart || !eraEnd || input.eraPolicy.policyVersion !== NATIVE_REFERENCE_ERA_POLICY_VERSION) {
      throw new Error("invalid retained-observation evaluation policy");
    }

    const mode: NativeReferenceObservationMode =
      input.replay || this.now().getTime() - evaluationAt.getTime() > NATIVE_REFERENCE_REPLAY_CUTOFF_AGE_MS
        ? "REPLAY"
        : "PUBLICATION";
    const headers = await this.readHeaders({ evaluationAt, eraStart });
    const byClan = new Map<string, WindowHeader[]>();
    const malformedAvailableClans = new Set<string>();
    let malformedAvailableObservationCount = 0;
    let eligibleObservationCount = 0;
    for (const header of headers) {
      const clanTag = normalizeFwaTag(header.clanTag);
      if (!clanTag) continue;
      const firstObservedAt = parseDate(header.firstObservedAt);
      const observedAt = parseDate(header.observedAt);
      const ingestedAt = parseDate(header.ingestedAt);
      const availableAsOf = !ingestedAt || ingestedAt <= evaluationAt;
      const confirmedAtMs = observedAt
        ? rosterConfirmedAtMs({
            header,
            clanTag,
            observedAt,
            eraStart,
            evaluationAt,
            recordedIso: input.recordedConfirmedAtIso?.get(header.id),
          })
        : 0;
      const firstSeenBeforeWindow = Boolean(
        firstObservedAt && observedAt && ingestedAt &&
        firstObservedAt <= observedAt && observedAt <= ingestedAt && observedAt < eraStart,
      );
      // Without a confirmation inside the window, an older roster is simply out of scope.
      if (firstSeenBeforeWindow && confirmedAtMs < eraStart.getTime()) continue;
      const malformed = !firstSeenBeforeWindow && (
        !firstObservedAt ||
        !observedAt ||
        !ingestedAt ||
        firstObservedAt > observedAt ||
        observedAt > ingestedAt ||
        firstObservedAt < eraStart ||
        observedAt > evaluationAt
      );
      if (availableAsOf && malformed) {
        malformedAvailableObservationCount += 1;
        malformedAvailableClans.add(clanTag);
        continue;
      }
      if (!firstObservedAt || !observedAt || !ingestedAt || ingestedAt > evaluationAt) continue;
      const entries = byClan.get(clanTag) ?? [];
      entries.push({
        id: header.id,
        clanTag,
        firstObservedAt,
        observedAt,
        ingestedAt,
        lastConfirmedAt: new Date(confirmedAtMs),
        carriedIntoWindow: firstSeenBeforeWindow,
      });
      byClan.set(clanTag, entries);
    }
    for (const clanTag of malformedAvailableClans) byClan.delete(clanTag);

    const walks: ClanWalk[] = [...byClan.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([clanTag, rows]) => {
        eligibleObservationCount += rows.length;
        return {
          clanTag,
          headers: rows.sort((left, right) => compareDesc(left.lastConfirmedAt, right.lastConfirmedAt) || left.id.localeCompare(right.id)),
          processed: 0,
          decided: null,
          newest: null,
          skipped: [],
          tied: [],
          skippedNewer: "NONE" as const,
          onlyEmptyRosters: true,
          changedPlayerTags: new Set<string>(),
          changeEvidence: [],
        };
      });
    await this.walkClans(walks, eraStart, evaluationAt);

    const selections: Selection[] = [];
    const lineage: LineageEntry[] = [];
    let ambiguous = malformedAvailableClans.size > 0;
    for (const walk of walks) {
      const finished = finishClanWalk(walk, eraStart, evaluationAt);
      if (walk.tied.length > 0 || (walk.decided ?? walk.newest)!.evidenceAmbiguous) ambiguous = true;
      selections.push(finished.selection);
      lineage.push(...finished.lineage);
    }
    const { population, submissionDates } = await this.readCatalog(mode);
    this.excludeInactiveClans(selections, population);
    this.applyWeightAge(selections, submissionDates, evaluationAt);
    // A recorded time is only honoured if the catalog could have shown it, so it cannot be invented forward.
    const recordedSyncedAt = input.recordedCatalogSyncedAtIso;
    const catalogSyncedAtIso =
      recordedSyncedAt && population.syncedAtIso && recordedSyncedAt <= population.syncedAtIso
        ? recordedSyncedAt
        : population.syncedAtIso;

    const deferred = await this.resolveDeferredWeights(selections, input, evaluationAt, eraStart, eraEnd);
    const sourceRosters: NativeReferenceSourceRoster[] = [];
    const weightFreshnessByObservation = new Map<string, WeightFreshnessCounts>();
    const weightProvenanceByObservation = new Map<string, { RAW: number; DEFERRED: number; ESTIMATED: number; UNRESOLVED: number }>();
    for (const selection of selections) {
      if (selection.status !== "QUALIFYING" || !selection.roster) continue;
      const deferredByPlayer = deferred.get(selection.roster.clanTag) ?? new Map<string, OpenWeightInputDefermentMatchRow>();
      const members = selection.roster.members.map((member) => {
        const row = deferredByPlayer.get(normalizeFwaTag(member.playerTag));
        return {
          ...member,
          deferredWeight: row?.deferredWeight ?? null,
          deferredCreatedAt: row?.createdAt ?? null,
        };
      });
      const resolved = resolveFwaWeightRows(members);
      const totalEffectiveWeight = resolved.every((member) => member.effectiveWeight !== null)
        ? resolved.reduce((sum, member) => sum + (member.effectiveWeight ?? 0), 0)
        : null;
      weightFreshnessByObservation.set(selection.observation.id, resolved.reduce((counts, member) => {
        if (member.effectiveWeightStatus === "DEFERRED") counts.deferredWeightCount += 1;
        else if (member.effectiveWeightStatus !== "RAW") counts.estimatedWeightCount += 1;
        else if (selection.changedPlayerTags.has(normalizeFwaTag(member.playerTag))) counts.changedWeightCount += 1;
        else counts.unchangedWeightCount += 1;
        return counts;
      }, { changedWeightCount: 0, unchangedWeightCount: 0, deferredWeightCount: 0, estimatedWeightCount: 0 }));
      weightProvenanceByObservation.set(selection.observation.id, resolved.reduce((counts, member) => {
        counts[member.effectiveWeightStatus] += 1;
        return counts;
      }, emptyWeightProvenance()));
      sourceRosters.push({ ...selection.roster, totalEffectiveWeight, members: resolved });
    }

    const lineageWithProvenance = lineage.map((entry) => ({
      ...entry,
      weightProvenance: weightProvenanceByObservation.get(entry.observationId) ?? entry.weightProvenance,
    }));

    const metadata: NativeReferenceObservationAggregationMetadata = stableMetadata({
      contractVersion: NATIVE_OBSERVATION_AGGREGATION_CONTRACT_VERSION,
      mode,
      selectionPolicyVersion: NATIVE_OBSERVATION_SELECTION_POLICY_VERSION,
      qualityPolicyVersion: NATIVE_OBSERVATION_QUALITY_POLICY_VERSION,
      coverageStatus: ambiguous ? "AMBIGUOUS" : "VERIFIED",
      observationCount: eligibleObservationCount,
      population: {
        catalogSyncedAtIso,
        activeClanCount: population.clanTags.size,
        activeClanFingerprint: createHash("sha256").update(JSON.stringify([...population.clanTags].sort())).digest("hex"),
      },
      selectedObservationCount: selections.length,
      excludedObservationCount: selections.filter((selection) => selection.status === "EXCLUDED").length,
      skippedObservationCount: lineage.filter((entry) => entry.selectionStatus === "SKIPPED_SIZE").length,
      qualityEvidenceRevisionCount: lineage.reduce((sum, entry) => sum + entry.qualityEvidenceIds.length, 0),
      selectedObservations: selections.map((selection) => ({
        clanTag: selection.clanTag,
        observationId: selection.observation.id,
        rosterFingerprint: selection.observation.rosterFingerprint,
        firstObservedAtIso: iso(parseDate(selection.observation.firstObservedAt)!),
        observedAtIso: iso(parseDate(selection.observation.observedAt)!),
        ingestedAtIso: iso(parseDate(selection.observation.ingestedAt)!),
        lastConfirmedAtIso: iso(selection.lastConfirmedAt),
        qualityEvidenceId: selection.evidence?.id ?? null,
        qualityFingerprint: selection.evidence?.sourceQualityFingerprint ?? null,
        qualityFirstObservedAtIso: selection.evidence ? iso(parseDate(selection.evidence.firstObservedAt)!) : null,
        qualityObservedAtIso: selection.evidence ? iso(parseDate(selection.evidence.observedAt)!) : null,
        qualityIngestedAtIso: selection.evidence ? iso(parseDate(selection.evidence.ingestedAt)!) : null,
        status: selection.status,
        reasonCode: selection.reasonCode,
        weightAge: selection.weightAgeClass
          ? {
              class: selection.weightAgeClass,
              clanSubmittedAtIso: selection.clanSubmittedAt ? iso(selection.clanSubmittedAt) : null,
              changeEvidenceObservationIds: selection.changeEvidenceObservationIds,
              ...(weightFreshnessByObservation.get(selection.observation.id) ?? emptyWeightFreshness(selection)),
            }
          : null,
      })),
      lineage: lineageWithProvenance,
      defermentScope: input.defermentScope ?? null,
      authorityLimitations: [
        "exact_war_binding_unavailable",
        "source_generation_unbound",
        "quality_evidence_is_diagnostic_only",
        "authority_remains_unknown_unverified",
        ...(mode === "REPLAY" ? ["replay_population_from_run_time_catalog"] : []),
        ...(malformedAvailableClans.size > 0 ? ["malformed_observation_available_as_of_cutoff"] : []),
      ],
    });

    const base = generateNativeHeatMapRefCandidate({
      sourceRosters: ambiguous ? [] : sourceRosters,
      bandDefinitions: input.bandDefinitions,
      bandLayoutPolicy: input.bandLayoutPolicy,
      eraPolicy: input.eraPolicy,
      evaluationAt,
      sampleThreshold: input.sampleThreshold,
      sourceCategory: NATIVE_REFERENCE_RETAINED_OBSERVATION_SOURCE_CATEGORY,
      evidenceTrust: NATIVE_REFERENCE_RETAINED_OBSERVATION_EVIDENCE_TRUST,
    });
    const { contentFingerprint: _contentFingerprint, ...withoutFingerprint } = base;
    const withMetadata = { ...withoutFingerprint, observationAggregation: metadata };
    const artifact = {
      ...withMetadata,
      contentFingerprint: computeNativeReferenceCandidateContentFingerprint(withMetadata),
    };
    return {
      artifact,
      sourceRosters,
      readRowCount: headers.length,
      eligibleSemanticLineageCount: eligibleObservationCount,
      malformedAvailableObservationCount,
      malformedClanTags: [...malformedAvailableClans].sort(),
      clanSelections: selections.map((selection) => ({
        clanTag: selection.clanTag,
        status: selection.status,
        reasonCode: selection.reasonCode,
        onlyEmptyRosters: selection.onlyEmptyRosters,
        skippedNewer: selection.skippedNewer,
        weightAgeClass: selection.weightAgeClass,
      })),
      activePopulation: population,
    };
  }
}
