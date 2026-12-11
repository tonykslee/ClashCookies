import {
  type CompoWarBucketCounts,
} from "../helper/compoWarBucketCounts";
import {
  getCompoWarWeightBucket,
  type CompoWarWeightBucket,
} from "../helper/compoWarWeightBuckets";
import {
  getCompoCalculationBucket,
  getCompoProfileSourceBucketIds,
  LEGACY_COMPO_CALCULATION_PROFILE,
  type CompoCalculationProfile,
  validateCompoCalculationProfile,
  validateCompoProfileFactualCounts,
  validateCompoProfilePlannerCounts,
} from "../helper/compoCalculationProfile";

export type CompoFillTrackedClanState = {
  clanTag: string;
  clanName: string;
  shortName?: string | null;
  memberCount: number;
  currentBucketCounts: Partial<Record<CompoWarWeightBucket, number>>;
  /** Target counts are null when the selected reference is not validated for this clan. */
  targetBucketCounts: Partial<Record<CompoWarWeightBucket, number>> | null;
  targetEvidence: "validated" | "unavailable";
  targetEvidenceReason?:
    | "reference_unavailable"
    | "no_selected_reference"
    | "th19_integrity"
    | "actual_roster_incomplete"
    | "actual_roster_inconsistent";
  /** Deprecated v1 compatibility input; target support is profile-derived. */
  targetSupportsTh19?: boolean;
  /** When supplied, this is the authoritative per-account ACTUAL evidence for source removal. */
  memberEvidence?: readonly CompoFillMemberEvidence[];
};

export type CompoFillMemberEvidence = {
  playerTag: string;
  resolvedWeight: number | null;
  resolvedWeightBucket: CompoWarWeightBucket | null;
};

export type CompoFillCandidate = {
  playerTag: string;
  playerName: string;
  resolvedWeight: number | null;
  resolvedWeightBucket?: CompoWarWeightBucket | null;
  currentClanTag?: string | null;
  currentClanName?: string | null;
  clanState: "known" | "no_clan" | "unknown";
};

export type CompoFillReasonCode =
  | "missing_weight"
  | "missing_bucket"
  | "source_member_count_below_target"
  | "source_bucket_deficit"
  | "source_context_unavailable"
  | "source_target_evidence_unavailable"
  | "source_current_evidence_unavailable"
  | "source_bucket_evidence_mismatch"
  | "self_transfer"
  | "source_membership_unknown"
  | "source_membership_inconsistent";

type CompoFillSourceKind = "untracked" | "tracked_surplus";

export type CompoFillBaseFiller = {
  playerTag: string;
  playerName: string;
  resolvedWeight: number;
  resolvedWeightBucket: CompoWarWeightBucket;
  currentClanTag: string | null;
  currentClanName: string | null;
  clanState: "known" | "no_clan" | "unknown";
};

export type CompoFillAvailableFiller = CompoFillBaseFiller & {
  sourceClanTag: string | null;
  sourceClanName: string | null;
  sourceKind: CompoFillSourceKind;
};

export type CompoFillUnavailableFiller = CompoFillBaseFiller & {
  sourceClanTag: string | null;
  sourceClanName: string | null;
  reasonCodes: CompoFillReasonCode[];
};

export type CompoFillExcludedFiller = {
  playerTag: string;
  playerName: string;
  resolvedWeight: number | null;
  resolvedWeightBucket: CompoWarWeightBucket | null;
  currentClanTag: string | null;
  currentClanName: string | null;
  clanState: "known" | "no_clan" | "unknown";
  reasonCodes: CompoFillReasonCode[];
};

/** Links a transfer out of a tracked clan to the backfill that covers the slot it opens. */
export type CompoFillMoveCoordination = {
  role: "transfer" | "backfill";
  partnerSequence: number;
};

export type CompoFillPlannedMove = {
  sequence: number;
  /** Present only when this move is half of a coordinated transfer and backfill. */
  coordination?: CompoFillMoveCoordination | null;
  matchedBucket: CompoWarWeightBucket | null;
  filler: CompoFillAvailableFiller;
  destinationClanTag: string;
  destinationClanName: string;
  destinationShortName: string | null;
  destinationMemberCountBefore: number;
  destinationMemberCountAfter: number;
  destinationBucketCountsBefore: CompoWarBucketCounts;
  destinationBucketCountsAfter: CompoWarBucketCounts;
  sourceClanTag: string | null;
  sourceClanName: string | null;
  sourceMemberCountBefore: number | null;
  sourceMemberCountAfter: number | null;
  sourceBucketCountsBefore: CompoWarBucketCounts | null;
  sourceBucketCountsAfter: CompoWarBucketCounts | null;
};

export type CompoFillDestinationPlan = {
  clanTag: string;
  clanName: string;
  shortName: string | null;
  initialMemberCount: number;
  targetMemberCount: number;
  remainingSlots: number;
  initialBucketCounts: CompoWarBucketCounts;
  targetBucketCounts: CompoWarBucketCounts;
  plannedMoves: CompoFillPlannedMove[];
};

export type CompoFillRemainingSlot = {
  clanTag: string;
  clanName: string;
  shortName: string | null;
  remainingSlots: number;
  currentMemberCount: number;
  targetMemberCount: number;
};

export type CompoFillPlanResult = {
  destinationPlans: CompoFillDestinationPlan[];
  unavailableFillers: CompoFillUnavailableFiller[];
  excludedFillers: CompoFillExcludedFiller[];
  unusedAvailableFillers: CompoFillAvailableFiller[];
  remainingUnfilledClanSlots: CompoFillRemainingSlot[];
};

type MutableClanState = {
  clanTag: string;
  clanName: string;
  shortName: string | null;
  memberCount: number;
  currentBucketCounts: CompoWarBucketCounts;
  targetBucketCounts: CompoWarBucketCounts;
  targetEvidence: "validated" | "unavailable";
  currentEvidence: "validated" | "unavailable";
  memberEvidenceByTag: Map<string, CompoFillMemberEvidence> | null;
  targetMemberCount: number;
  /** Counts by calculation bucket. The profile combines several factual buckets into one, so fit is judged here, not per factual bucket. */
  calcCurrent: Record<string, number>;
  calcTarget: Record<string, number>;
};

type NormalizedCandidate = {
  playerTag: string;
  playerName: string;
  resolvedWeight: number;
  resolvedWeightBucket: CompoWarWeightBucket;
  currentClanTag: string | null;
  currentClanName: string | null;
  clanState: "known" | "no_clan" | "unknown";
};

function normalizeInteger(value: number | null | undefined): number {
  if (value === null || value === undefined || !Number.isFinite(value)) {
    return 0;
  }
  return Math.max(0, Math.trunc(value));
}

function trimToNull(value: string | null | undefined): string | null {
  const normalized = String(value ?? "").trim();
  return normalized.length > 0 ? normalized : null;
}

function cloneBucketCounts(
  counts: Partial<Record<CompoWarWeightBucket, number>> | null | undefined,
): CompoWarBucketCounts {
  const result: CompoWarBucketCounts = {
    TH18: normalizeInteger(counts?.TH18),
    TH17: normalizeInteger(counts?.TH17),
    TH16: normalizeInteger(counts?.TH16),
    TH15: normalizeInteger(counts?.TH15),
    TH14: normalizeInteger(counts?.TH14),
    TH13: normalizeInteger(counts?.TH13),
    TH12: normalizeInteger(counts?.TH12),
    TH11: normalizeInteger(counts?.TH11),
    TH10: normalizeInteger(counts?.TH10),
    TH9: normalizeInteger(counts?.TH9),
    TH8_OR_LOWER: normalizeInteger(counts?.TH8_OR_LOWER),
  };
  const th19 = normalizeInteger(counts?.TH19);
  if (th19 > 0) result.TH19 = th19;
  return result;
}

function compareBucketsByPriority(
  left: CompoWarWeightBucket,
  right: CompoWarWeightBucket,
  bucketOrder: readonly CompoWarWeightBucket[],
): number {
  return bucketOrder.indexOf(left) - bucketOrder.indexOf(right);
}

function compareStrings(left: string, right: string): number {
  return left.localeCompare(right);
}

function getLargestBucketDeficit(
  current: CompoWarBucketCounts,
  target: CompoWarBucketCounts,
  bucketOrder: readonly CompoWarWeightBucket[],
): { bucket: CompoWarWeightBucket; deficit: number } | null {
  let best: { bucket: CompoWarWeightBucket; deficit: number } | null = null;
  for (const bucket of bucketOrder) {
    const deficit = (target[bucket] ?? 0) - (current[bucket] ?? 0);
    if (deficit <= 0) {
      continue;
    }
    if (!best) {
      best = { bucket, deficit };
      continue;
    }
    if (deficit > best.deficit) {
      best = { bucket, deficit };
      continue;
    }
    if (deficit === best.deficit && compareBucketsByPriority(bucket, best.bucket, bucketOrder) < 0) {
      best = { bucket, deficit };
    }
  }
  return best;
}

function getMemberDeficit(input: {
  memberCount: number;
  targetMemberCount: number;
}): number {
  return Math.max(0, input.targetMemberCount - input.memberCount);
}

function normalizePositiveWeight(value: number | null | undefined): number | null {
  if (
    value === null ||
    value === undefined ||
    !Number.isFinite(value) ||
    !Number.isInteger(value)
  ) {
    return null;
  }
  return value >= 0 ? value : null;
}

function normalizeIdentity(value: string | null | undefined): string {
  return String(value ?? "").trim().replace(/^#+/, "").toUpperCase();
}

function safeCount(value: number | null | undefined): number {
  return value !== null && value !== undefined && Number.isFinite(value) && value >= 0
    ? Math.trunc(value)
    : 0;
}

function validateCurrentClanEvidence(
  profile: CompoCalculationProfile,
  clan: CompoFillTrackedClanState,
): { status: "supported" | "unavailable"; reason: string | null } {
  if (!Number.isSafeInteger(clan.memberCount) || clan.memberCount < 0) {
    return { status: "unavailable", reason: "invalid current member count" };
  }
  const validation = validateCompoProfileFactualCounts(profile, clan.currentBucketCounts);
  if (validation.status !== "supported") return validation;
  const classifiedTotal = getCompoProfileSourceBucketIds(profile).reduce(
    (sum, sourceBucketId) => sum + (clan.currentBucketCounts[sourceBucketId as CompoWarWeightBucket] ?? 0),
    0,
  );
  if (classifiedTotal !== clan.memberCount) {
    return { status: "unavailable", reason: "current member count disagrees with classified buckets" };
  }
  return { status: "supported", reason: null };
}

function setBucketCount(
  counts: CompoWarBucketCounts,
  bucket: CompoWarWeightBucket,
  value: number,
): void {
  counts[bucket] = safeCount(value);
}

function buildSourceStateMap(clans: readonly MutableClanState[]): Map<string, MutableClanState> {
  return new Map(clans.map((clan) => [normalizeIdentity(clan.clanTag), clan] as const));
}

function isCandidateAvailableNow(
  candidate: NormalizedCandidate,
  sourceStateByTag: Map<string, MutableClanState>,
  knownTrackedClanTags?: ReadonlySet<string>,
  destinationClanTag?: string,
  profile: CompoCalculationProfile = LEGACY_COMPO_CALCULATION_PROFILE,
): {
  available: boolean;
  needsBackfill?: boolean;
  sourceClanTag: string | null;
  sourceClanName: string | null;
  sourceKind: CompoFillSourceKind;
  reasonCodes: CompoFillReasonCode[];
} {
  const sourceClanTag = candidate.currentClanTag;

  if (candidate.clanState === "unknown") {
    return {
      available: false,
      sourceClanTag,
      sourceClanName: candidate.currentClanName,
      sourceKind: "untracked",
      reasonCodes: ["source_membership_unknown"],
    };
  }

  if (candidate.clanState === "known" && !sourceClanTag) {
    return {
      available: false,
      sourceClanTag,
      sourceClanName: candidate.currentClanName,
      sourceKind: "untracked",
      reasonCodes: ["source_membership_inconsistent"],
    };
  }

  const sourceClan = sourceClanTag
    ? sourceStateByTag.get(normalizeIdentity(sourceClanTag)) ?? null
    : null;

  if (!sourceClan) {
    if (sourceClanTag && knownTrackedClanTags?.has(normalizeIdentity(sourceClanTag))) {
      return {
        available: false,
        sourceClanTag,
        sourceClanName: candidate.currentClanName,
        sourceKind: "tracked_surplus",
        reasonCodes: ["source_context_unavailable"],
      };
    }
    return {
      available: true,
      sourceClanTag,
      sourceClanName: candidate.currentClanName,
      sourceKind: "untracked",
      reasonCodes: [],
    };
  }

  const reasonCodes: CompoFillReasonCode[] = [];
  if (destinationClanTag && normalizeIdentity(sourceClan.clanTag) === normalizeIdentity(destinationClanTag)) {
    reasonCodes.push("self_transfer");
  }
  if (sourceClan.targetEvidence !== "validated") {
    reasonCodes.push("source_target_evidence_unavailable");
  }
  if (sourceClan.currentEvidence !== "validated") {
    reasonCodes.push("source_current_evidence_unavailable");
  }
  if (!getCompoCalculationBucket(profile, candidate.resolvedWeightBucket)) {
    if (!reasonCodes.includes("source_target_evidence_unavailable")) {
      reasonCodes.push("source_target_evidence_unavailable");
    }
  }
  if (sourceClan.memberEvidenceByTag) {
    const evidence = sourceClan.memberEvidenceByTag.get(normalizeIdentity(candidate.playerTag));
    if (
      !evidence ||
      evidence.resolvedWeight !== candidate.resolvedWeight ||
      evidence.resolvedWeightBucket !== candidate.resolvedWeightBucket
    ) {
      reasonCodes.push("source_bucket_evidence_mismatch");
    }
  }
  const memberCountAfter = sourceClan.memberCount - 1;
  const targetMemberCount = sourceClan.targetMemberCount;
  if (memberCountAfter < targetMemberCount) {
    reasonCodes.push("source_member_count_below_target");
  }

  const calcBucket = getCompoCalculationBucket(profile, candidate.resolvedWeightBucket);
  // Surplus is judged on the calculation bucket: a TH12 in a clan whose low-end target is the combined <=TH13 bucket is not short of TH13.
  if (calcBucket === null || (sourceClan.calcCurrent[calcBucket] ?? 0) - 1 < (sourceClan.calcTarget[calcBucket] ?? 0)) {
    reasonCodes.push("source_bucket_deficit");
  }

  return {
    available: reasonCodes.length === 0,
    /** True when the only obstacle is that the source would drop below its target size, which a backfill resolves. */
    needsBackfill: reasonCodes.length === 1 && reasonCodes[0] === "source_member_count_below_target",
    sourceClanTag: sourceClan.clanTag,
    sourceClanName: sourceClan.clanName,
    sourceKind: "tracked_surplus",
    reasonCodes,
  };
}

function buildAvailableFiller(
  candidate: NormalizedCandidate,
  availability: ReturnType<typeof isCandidateAvailableNow>,
): CompoFillAvailableFiller {
  return {
    playerTag: candidate.playerTag,
    playerName: candidate.playerName,
    resolvedWeight: candidate.resolvedWeight,
    resolvedWeightBucket: candidate.resolvedWeightBucket,
    currentClanTag: candidate.currentClanTag,
    currentClanName: candidate.currentClanName,
    clanState: candidate.clanState,
    sourceClanTag: availability.sourceClanTag,
    sourceClanName: availability.sourceClanName,
    sourceKind: availability.sourceKind,
  };
}

function buildBaseFiller(
  candidate: NormalizedCandidate,
): CompoFillBaseFiller {
  return {
    playerTag: candidate.playerTag,
    playerName: candidate.playerName,
    resolvedWeight: candidate.resolvedWeight,
    resolvedWeightBucket: candidate.resolvedWeightBucket,
    currentClanTag: candidate.currentClanTag,
    currentClanName: candidate.currentClanName,
    clanState: candidate.clanState,
  };
}

function buildMoveForSelection(input: {
  sequence: number;
  destination: MutableClanState;
  sourceClanTag: string | null;
  sourceClanName: string | null;
  sourceMemberCountBefore: number | null;
  sourceBucketCountsBefore: CompoWarBucketCounts | null;
  candidate: NormalizedCandidate;
  matchedBucket: CompoWarWeightBucket | null;
}): CompoFillPlannedMove {
  const fillerAvailability = buildAvailableFiller(
    input.candidate,
    {
      available: true,
      sourceClanTag: input.sourceClanTag,
      sourceClanName: input.sourceClanName,
      sourceKind: input.sourceClanTag ? "tracked_surplus" : "untracked",
      reasonCodes: [],
    },
  );

  return {
    sequence: input.sequence,
    matchedBucket: input.matchedBucket,
    filler: fillerAvailability,
    destinationClanTag: input.destination.clanTag,
    destinationClanName: input.destination.clanName,
    destinationShortName: input.destination.shortName,
    destinationMemberCountBefore: input.destination.memberCount,
    destinationMemberCountAfter: input.destination.memberCount + 1,
    destinationBucketCountsBefore: cloneBucketCounts(input.destination.currentBucketCounts),
    destinationBucketCountsAfter: cloneBucketCounts(input.destination.currentBucketCounts),
    sourceClanTag: input.sourceClanTag,
    sourceClanName: input.sourceClanName,
    sourceMemberCountBefore: input.sourceMemberCountBefore,
    sourceMemberCountAfter:
      input.sourceMemberCountBefore === null ? null : input.sourceMemberCountBefore - 1,
    sourceBucketCountsBefore: input.sourceBucketCountsBefore
      ? cloneBucketCounts(input.sourceBucketCountsBefore)
      : null,
    sourceBucketCountsAfter: input.sourceBucketCountsBefore
      ? cloneBucketCounts(input.sourceBucketCountsBefore)
      : null,
  };
}

type PlannerSearchMove = {
  candidate: NormalizedCandidate;
  destination: MutableClanState;
  availability: ReturnType<typeof isCandidateAvailableNow>;
};

type PlannerSearchAction = {
  moves: PlannerSearchMove[];
  /** Change in open slots, in unmatched bucket demand and in transfers, all lower-is-better. */
  openSlotDelta: number;
  fitDelta: number;
  transfers: number;
  /** Unmet demand in the bucket the first filler supplies; among equal actions the scarcest need is served first. */
  matchedDemand: number;
  tieKey: string;
};

function bucketDemand(clan: MutableClanState): number {
  let demand = 0;
  for (const bucketId of Object.keys(clan.calcTarget)) {
    demand += Math.max(0, (clan.calcTarget[bucketId] ?? 0) - (clan.calcCurrent[bucketId] ?? 0));
  }
  return demand;
}

function openSlots(clan: MutableClanState): number {
  return getMemberDeficit({ memberCount: clan.memberCount, targetMemberCount: clan.targetMemberCount });
}

function adjustClan(clan: MutableClanState, calcBucket: string, delta: 1 | -1): void {
  clan.memberCount += delta;
  clan.calcCurrent[calcBucket] = (clan.calcCurrent[calcBucket] ?? 0) + delta;
}

/** Purpose: measure what a set of moves does to open slots and bucket demand by applying and reverting them. */
function evaluateMoves(
  moves: readonly PlannerSearchMove[],
  profile: CompoCalculationProfile,
  sourceStateByTag: Map<string, MutableClanState>,
): { openSlotDelta: number; fitDelta: number; transfers: number } {
  const touched = new Set<MutableClanState>();
  const applied: { clan: MutableClanState; bucket: string; delta: 1 | -1 }[] = [];
  for (const move of moves) {
    touched.add(move.destination);
    const source = move.availability.sourceClanTag
      ? sourceStateByTag.get(normalizeIdentity(move.availability.sourceClanTag)) ?? null
      : null;
    if (source) touched.add(source);
  }
  const before = [...touched].map((clan) => [clan, openSlots(clan), bucketDemand(clan)] as const);
  for (const move of moves) {
    const bucket = getCompoCalculationBucket(profile, move.candidate.resolvedWeightBucket) as string;
    const source = move.availability.sourceClanTag
      ? sourceStateByTag.get(normalizeIdentity(move.availability.sourceClanTag)) ?? null
      : null;
    if (source) {
      adjustClan(source, bucket, -1);
      applied.push({ clan: source, bucket, delta: -1 });
    }
    adjustClan(move.destination, bucket, 1);
    applied.push({ clan: move.destination, bucket, delta: 1 });
  }
  let openSlotDelta = 0;
  let fitDelta = 0;
  for (const [clan, slotsBefore, demandBefore] of before) {
    openSlotDelta += openSlots(clan) - slotsBefore;
    fitDelta += bucketDemand(clan) - demandBefore;
  }
  for (const entry of applied.reverse()) adjustClan(entry.clan, entry.bucket, entry.delta === 1 ? -1 : 1);
  return {
    openSlotDelta,
    fitDelta,
    transfers: moves.filter((move) => move.availability.sourceKind === "tracked_surplus").length,
  };
}

function compareActions(left: PlannerSearchAction, right: PlannerSearchAction): number {
  return (
    left.openSlotDelta - right.openSlotDelta ||
    left.fitDelta - right.fitDelta ||
    left.transfers - right.transfers ||
    left.moves.length - right.moves.length ||
    right.matchedDemand - left.matchedDemand ||
    compareStrings(left.tieKey, right.tieKey)
  );
}

/** Purpose: plan compo fillers using only plain tracked-clan and filler data. */
export function buildCompoFillPlan(input: {
  trackedClans: readonly CompoFillTrackedClanState[];
  fillers: readonly CompoFillCandidate[];
  trackedClanTags?: readonly string[];
  profile?: CompoCalculationProfile;
}): CompoFillPlanResult {
  const profile = input.profile ?? LEGACY_COMPO_CALCULATION_PROFILE;
  const profileError = validateCompoCalculationProfile(profile);
  if (profileError) throw new Error(`Invalid composition calculation profile: ${profileError}`);
  const trackedStates: MutableClanState[] = input.trackedClans.map((clan) => {
    const currentCountsValidation = validateCurrentClanEvidence(profile, clan);
    const currentBucketCounts = cloneBucketCounts(clan.currentBucketCounts);
    const targetCountsValidation = clan.targetEvidence === "validated"
      ? validateCompoProfilePlannerCounts(profile, clan.targetBucketCounts)
      : { status: "unavailable" as const, reason: "target evidence is unavailable" };
    const targetEvidence = targetCountsValidation.status === "supported" ? "validated" : "unavailable";
    const targetBucketCounts = cloneBucketCounts(clan.targetBucketCounts);
    const memberEvidenceByTag = clan.memberEvidence
      ? new Map(
          clan.memberEvidence
            .map((member) => [normalizeIdentity(member.playerTag), member] as const)
            .filter(([tag]) => Boolean(tag)),
        )
      : null;
    const calcCurrent: Record<string, number> = {};
    const calcTarget: Record<string, number> = {};
    for (const bucket of profile.buckets) {
      calcCurrent[bucket.id] = bucket.sourceBucketIds.reduce(
        (sum, sourceId) => sum + (currentBucketCounts[sourceId as CompoWarWeightBucket] ?? 0),
        0,
      );
      const plannerId = profile.compatibility.plannerBucketByCalculationBucket[bucket.id] as CompoWarWeightBucket;
      calcTarget[bucket.id] = targetEvidence === "validated" ? (targetBucketCounts[plannerId] ?? 0) : 0;
    }
    return {
      clanTag: String(clan.clanTag ?? "").trim(),
      clanName: String(clan.clanName ?? "").trim(),
      shortName: trimToNull(clan.shortName),
      memberCount: normalizeInteger(clan.memberCount),
      currentBucketCounts,
      currentEvidence: currentCountsValidation.status === "supported" ? "validated" : "unavailable",
      targetBucketCounts,
      targetEvidence,
      memberEvidenceByTag,
      calcCurrent,
      calcTarget,
      targetMemberCount:
        targetEvidence === "validated"
          ? Object.values(calcTarget).reduce((sum, count) => sum + count, 0)
          : 0,
    };
  });
  const knownTrackedClanTags = new Set(
    (input.trackedClanTags ?? trackedStates.map((clan) => clan.clanTag)).map(normalizeIdentity),
  );

  const largestCalcDeficit = (clan: MutableClanState) => {
    let best: { bucket: string; deficit: number } | null = null;
    for (const bucket of profile.buckets) {
      const deficit = (clan.calcTarget[bucket.id] ?? 0) - (clan.calcCurrent[bucket.id] ?? 0);
      if (deficit > 0 && (!best || deficit > best.deficit)) best = { bucket: bucket.id, deficit };
    }
    return best;
  };
  const planEligible = (clan: MutableClanState) =>
    clan.targetEvidence === "validated" && clan.currentEvidence === "validated";

  const originals = new Map(
    trackedStates.map((clan) => [
      normalizeIdentity(clan.clanTag),
      {
        memberCount: clan.memberCount,
        currentBucketCounts: cloneBucketCounts(clan.currentBucketCounts),
        targetBucketCounts: cloneBucketCounts(clan.targetBucketCounts),
        largestDeficit: largestCalcDeficit(clan),
      },
    ]),
  );

  const destinationPlanOrder: CompoFillDestinationPlan[] = [];
  const planByTag = new Map<string, CompoFillDestinationPlan>();
  const ensurePlan = (clan: MutableClanState): CompoFillDestinationPlan => {
    const key = normalizeIdentity(clan.clanTag);
    const existing = planByTag.get(key);
    if (existing) return existing;
    const original = originals.get(key)!;
    const plan: CompoFillDestinationPlan = {
      clanTag: clan.clanTag,
      clanName: clan.clanName,
      shortName: clan.shortName,
      initialMemberCount: original.memberCount,
      targetMemberCount: clan.targetMemberCount,
      remainingSlots: getMemberDeficit({ memberCount: original.memberCount, targetMemberCount: clan.targetMemberCount }),
      initialBucketCounts: cloneBucketCounts(original.currentBucketCounts),
      targetBucketCounts: cloneBucketCounts(original.targetBucketCounts),
      plannedMoves: [],
    };
    planByTag.set(key, plan);
    destinationPlanOrder.push(plan);
    return plan;
  };

  const initialPlans = trackedStates
    .filter((clan) => planEligible(clan) && openSlots(clan) > 0)
    .map((clan) => ensurePlan(clan));
  destinationPlanOrder.splice(0, destinationPlanOrder.length);
  planByTag.clear();
  initialPlans.sort((left, right) => {
    if (left.remainingSlots !== right.remainingSlots) return right.remainingSlots - left.remainingSlots;
    const leftBucket = originals.get(normalizeIdentity(left.clanTag))?.largestDeficit ?? null;
    const rightBucket = originals.get(normalizeIdentity(right.clanTag))?.largestDeficit ?? null;
    const leftBucketDeficit = leftBucket?.deficit ?? 0;
    const rightBucketDeficit = rightBucket?.deficit ?? 0;
    if (leftBucketDeficit !== rightBucketDeficit) return rightBucketDeficit - leftBucketDeficit;
    const leftBucketName = leftBucket?.bucket ?? "";
    const rightBucketName = rightBucket?.bucket ?? "";
    if (leftBucketName !== rightBucketName) return compareStrings(leftBucketName, rightBucketName);
    if (left.clanName !== right.clanName) return compareStrings(left.clanName, right.clanName);
    return compareStrings(left.clanTag, right.clanTag);
  });
  for (const plan of initialPlans) {
    destinationPlanOrder.push(plan);
    planByTag.set(normalizeIdentity(plan.clanTag), plan);
  }
  const planRank = new Map(destinationPlanOrder.map((plan, index) => [normalizeIdentity(plan.clanTag), index] as const));

  const normalizedCandidates: NormalizedCandidate[] = [];
  const excludedFillers: CompoFillExcludedFiller[] = [];
  for (const candidate of input.fillers) {
    const resolvedWeight = normalizePositiveWeight(candidate.resolvedWeight);
    const playerTag = String(candidate.playerTag ?? "").trim();
    const playerName = String(candidate.playerName ?? "").trim() || playerTag;
    const currentClanTag = trimToNull(candidate.currentClanTag);
    const currentClanName = trimToNull(candidate.currentClanName);
    const clanState = candidate.clanState;

    if (resolvedWeight === null) {
      excludedFillers.push({
        playerTag,
        playerName,
        resolvedWeight: null,
        resolvedWeightBucket: null,
        currentClanTag,
        currentClanName,
        clanState,
        reasonCodes: ["missing_weight"],
      });
      continue;
    }

    const resolvedWeightBucket = getCompoWarWeightBucket(resolvedWeight);
    if (!resolvedWeightBucket) {
      excludedFillers.push({
        playerTag,
        playerName,
        resolvedWeight,
        resolvedWeightBucket: null,
        currentClanTag,
        currentClanName,
        clanState,
        reasonCodes: ["missing_bucket"],
      });
      continue;
    }

    normalizedCandidates.push({
      playerTag,
      playerName,
      resolvedWeight,
      resolvedWeightBucket,
      currentClanTag,
      currentClanName,
      clanState,
    });
  }

  const sourceStateByTag = buildSourceStateMap(trackedStates);
  const usedPlayerTags = new Set<string>();
  let sequence = 1;

  const moveKey = (move: PlannerSearchMove): string =>
    [
      String(planRank.get(normalizeIdentity(move.destination.clanTag)) ?? 9999).padStart(4, "0"),
      move.availability.sourceKind === "untracked" ? "0" : "1",
      String(1_000_000_000 - move.candidate.resolvedWeight).padStart(10, "0"),
      move.availability.sourceClanName ?? move.candidate.currentClanName ?? "",
      move.candidate.playerName,
      move.candidate.playerTag,
    ].join("|");

  // Alliance-wide search. Each round takes the single best action: fill one open slot with one filler, or move
  // a tracked clan's surplus filler and backfill the slot it opens. Actions rank by open slots first, then by bucket demand
  // still unmet, then by transfers, so an unnecessary transfer never beats a plain fill. A transfer that fills nothing
  // is only taken when it strictly improves fit.
  for (;;) {
    const open = trackedStates.filter((clan) => planEligible(clan) && openSlots(clan) > 0);
    if (open.length === 0) break;
    const assessed = normalizedCandidates
      .filter((candidate) => !usedPlayerTags.has(normalizeIdentity(candidate.playerTag)))
      .map((candidate) => ({
        candidate,
        availability: isCandidateAvailableNow(candidate, sourceStateByTag, knownTrackedClanTags, undefined, profile),
      }))
      .filter((entry) => getCompoCalculationBucket(profile, entry.candidate.resolvedWeightBucket));
    // Fillers with the same factual bucket and source are interchangeable for evaluation, so only the first in
    // preference order (higher weight, then name) is evaluated; the rest follow in later rounds.
    const representatives = (entries: typeof assessed) => {
      const seen = new Set<string>();
      return [...entries]
        .sort((left, right) => compareStrings(
          [left.availability.sourceKind === "untracked" ? "0" : "1", String(1_000_000_000 - left.candidate.resolvedWeight).padStart(10, "0"), left.candidate.playerName, left.candidate.playerTag].join("|"),
          [right.availability.sourceKind === "untracked" ? "0" : "1", String(1_000_000_000 - right.candidate.resolvedWeight).padStart(10, "0"), right.candidate.playerName, right.candidate.playerTag].join("|"),
        ))
        .filter((entry) => {
          const key = `${entry.candidate.resolvedWeightBucket}|${normalizeIdentity(entry.availability.sourceClanTag)}`;
          if (seen.has(key)) return false;
          seen.add(key);
          return true;
        });
    };
    const standalone = representatives(assessed.filter((entry) => entry.availability.available));
    const transferable = representatives(assessed.filter((entry) => entry.availability.needsBackfill));
    const actions: PlannerSearchAction[] = [];
    const consider = (moves: PlannerSearchMove[]) => {
      const measured = evaluateMoves(moves, profile, sourceStateByTag);
      if (measured.openSlotDelta > 0 || (measured.openSlotDelta === 0 && measured.fitDelta >= 0)) return;
      const first = moves[0];
      const firstBucket = getCompoCalculationBucket(profile, first.candidate.resolvedWeightBucket) as string;
      const matchedDemand = Math.max(
        0,
        (first.destination.calcTarget[firstBucket] ?? 0) - (first.destination.calcCurrent[firstBucket] ?? 0),
      );
      actions.push({ moves, ...measured, matchedDemand, tieKey: moves.map(moveKey).join("/") });
    };
    const sourceOf = (entry: { availability: ReturnType<typeof isCandidateAvailableNow> }) =>
      entry.availability.sourceClanTag ? normalizeIdentity(entry.availability.sourceClanTag) : null;

    for (const entry of standalone) {
      for (const destination of open) {
        if (sourceOf(entry) === normalizeIdentity(destination.clanTag)) continue;
        consider([{ candidate: entry.candidate, destination, availability: entry.availability }]);
      }
    }
    for (const entry of transferable) {
      const sourceTag = sourceOf(entry);
      const source = sourceTag ? sourceStateByTag.get(sourceTag) ?? null : null;
      if (!source) continue;
      const transferBucket = getCompoCalculationBucket(profile, entry.candidate.resolvedWeightBucket) as string;
      for (const destination of open) {
        if (normalizeIdentity(destination.clanTag) === sourceTag) continue;
        // A transfer is only worth its disruption when it meets a real need at the destination.
        if ((destination.calcTarget[transferBucket] ?? 0) <= (destination.calcCurrent[transferBucket] ?? 0)) continue;
        const transfer: PlannerSearchMove = { candidate: entry.candidate, destination, availability: entry.availability };
        // Alone: moves an open slot from the destination to the source, so it must improve fit to be worth doing.
        consider([transfer]);
        for (const backfill of standalone) {
          if (sourceOf(backfill) === sourceTag) continue;
          consider([
            transfer,
            {
              candidate: backfill.candidate,
              destination: source,
              availability: backfill.availability,
            },
          ]);
        }
      }
    }
    if (actions.length === 0) break;
    actions.sort(compareActions);
    const best = actions[0];

    const firstSequence = sequence;
    for (const [index, selected] of best.moves.entries()) {
      const destinationState = selected.destination;
      const sourceTag = selected.availability.sourceClanTag;
      const sourceState = sourceTag ? sourceStateByTag.get(normalizeIdentity(sourceTag)) ?? null : null;
      const calcBucket = getCompoCalculationBucket(profile, selected.candidate.resolvedWeightBucket) as string;
      const matched =
        (destinationState.calcTarget[calcBucket] ?? 0) > (destinationState.calcCurrent[calcBucket] ?? 0)
          ? selected.candidate.resolvedWeightBucket
          : null;
      const move = buildMoveForSelection({
        sequence,
        destination: destinationState,
        sourceClanTag: selected.availability.sourceClanTag,
        sourceClanName: selected.availability.sourceClanName,
        sourceMemberCountBefore: sourceState ? sourceState.memberCount : null,
        sourceBucketCountsBefore: sourceState ? cloneBucketCounts(sourceState.currentBucketCounts) : null,
        candidate: selected.candidate,
        matchedBucket: matched,
      });
      move.filler.sourceKind = selected.availability.sourceKind;
      if (best.moves.length === 2) {
        move.coordination = {
          role: index === 0 ? "transfer" : "backfill",
          partnerSequence: index === 0 ? firstSequence + 1 : firstSequence,
        };
      }
      ensurePlan(destinationState).plannedMoves.push(move);
      usedPlayerTags.add(normalizeIdentity(selected.candidate.playerTag));

      destinationState.memberCount = safeCount(destinationState.memberCount + 1);
      destinationState.calcCurrent[calcBucket] = (destinationState.calcCurrent[calcBucket] ?? 0) + 1;
      setBucketCount(
        destinationState.currentBucketCounts,
        selected.candidate.resolvedWeightBucket,
        safeCount(destinationState.currentBucketCounts[selected.candidate.resolvedWeightBucket]) + 1,
      );
      if (sourceState) {
        ensurePlan(sourceState);
        sourceState.memberCount = Math.max(0, safeCount(sourceState.memberCount) - 1);
        sourceState.calcCurrent[calcBucket] = Math.max(0, (sourceState.calcCurrent[calcBucket] ?? 0) - 1);
        setBucketCount(
          sourceState.currentBucketCounts,
          selected.candidate.resolvedWeightBucket,
          Math.max(0, safeCount(sourceState.currentBucketCounts[selected.candidate.resolvedWeightBucket]) - 1),
        );
        move.sourceMemberCountAfter = sourceState.memberCount;
        move.sourceBucketCountsAfter = cloneBucketCounts(sourceState.currentBucketCounts);
      }
      move.destinationMemberCountAfter = destinationState.memberCount;
      move.destinationBucketCountsAfter = cloneBucketCounts(destinationState.currentBucketCounts);
      sequence += 1;
    }
    // A backfill is applied after its transfer, so the source's later counts are only final once both are applied.
    for (const plan of destinationPlanOrder) {
      const state = sourceStateByTag.get(normalizeIdentity(plan.clanTag));
      if (state) plan.remainingSlots = openSlots(state);
    }
  }

  const unusedAvailableFillers: CompoFillAvailableFiller[] = [];
  const unavailableFillers: CompoFillUnavailableFiller[] = [];

  for (const candidate of normalizedCandidates) {
    if (usedPlayerTags.has(normalizeIdentity(candidate.playerTag))) {
      continue;
    }

    const availability = isCandidateAvailableNow(
      candidate,
      sourceStateByTag,
      knownTrackedClanTags,
      undefined,
      profile,
    );
    if (availability.available) {
      unusedAvailableFillers.push(buildAvailableFiller(candidate, availability));
      continue;
    }

    unavailableFillers.push({
      ...buildBaseFiller(candidate),
      sourceClanTag: availability.sourceClanTag,
      sourceClanName: availability.sourceClanName,
      reasonCodes: availability.reasonCodes,
    });
  }

  const remainingUnfilledClanSlots: CompoFillRemainingSlot[] = [
    ...destinationPlanOrder
      .filter((plan) => plan.remainingSlots > 0)
      .map((plan) => ({
        clanTag: plan.clanTag,
        clanName: plan.clanName,
        shortName: plan.shortName,
        remainingSlots: plan.remainingSlots,
        currentMemberCount: sourceStateByTag.get(normalizeIdentity(plan.clanTag))?.memberCount ?? plan.initialMemberCount,
        targetMemberCount: plan.targetMemberCount,
      })),
    ...trackedStates
      .filter((clan) => clan.targetEvidence !== "validated" || clan.currentEvidence !== "validated")
      .map((clan) => ({
        clanTag: clan.clanTag,
        clanName: clan.clanName,
        shortName: clan.shortName,
        remainingSlots: Math.max(0, 50 - safeCount(clan.memberCount)),
        currentMemberCount: safeCount(clan.memberCount),
        // This is the factual clan capacity, not a fabricated composition target.
        targetMemberCount: 50,
      })),
  ];

  return {
    destinationPlans: destinationPlanOrder,
    unavailableFillers,
    excludedFillers,
    unusedAvailableFillers,
    remainingUnfilledClanSlots,
  };
}

export const buildCompoFillPlanForTest = buildCompoFillPlan;
export const getLargestBucketDeficitForTest = getLargestBucketDeficit;
