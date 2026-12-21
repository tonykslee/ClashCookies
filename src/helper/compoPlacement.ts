/**
 * Purpose: where one incoming account of an exact numerical weight fits (#2163). Pure: it takes planner inputs and a
 * loaded reference population, never reads the database, never changes anything and owns no score of its own.
 *
 * An incomplete clan is judged by the best 50-account completion it can still reach with and without the account. A full
 * clan is judged by replacing each current member with the account. Both sides of every comparison use the same
 * population, policy, excluded clan and weight assumptions. Leadership signals are deliberately not an input.
 */
import {
  createCompoRosterCompletionPlanner,
  COMPO_COMPLETION_POLICY,
  type CompoCompletionInput,
  type CompoCompletionMemberWeight,
  type CompoCompletionMembership,
  type CompoCompletionResult,
  type CompoCompletionUnknownReason,
  type CompoRosterCompletionPlanner,
} from "./compoRosterCompletion";
import {
  COMPO_ROSTER_SIZE,
  createCompoRosterScorer,
  rankCompoRosterSimulations,
  type CompoReferencePopulation,
  type CompoRosterScore,
} from "./compoRosterScoring";
import { ACTIVE_COMPO_WEIGHT_SCHEME, classifyCompoWeight, type CompoWeightScheme } from "./compoWeightScheme";

const INCOMING_PLAYER_TAG = "#INCOMING";
/** A smaller gain is floating-point noise between equivalent rosters, not an improvement. */
const MIN_SWAP_GAIN = 1e-9;

export type CompoPlacementClanInput = Readonly<{
  clanTag: string;
  clanName: string;
  shortName: string | null;
  completion: CompoCompletionInput;
  /**
   * Absent home members whose CWL whereabouts are unknown. Null or omitted: returners could not be looked up at all,
   * which is never the same as having none.
   */
  unverifiedAbsentees?: number | null;
}>;

/** `conditional`: at least one weight used is a lower-confidence fallback. */
export type CompoPlacementBasis = "evidence" | "conditional";

export type CompoPlacementUnknownReason =
  | CompoCompletionUnknownReason
  /** Stable reference gate codes, for example `not_activated` or `reference_expired`. */
  | "reference_unavailable"
  | "unsupported_incoming_weight"
  | "no_scorable_completion"
  | "simulation_unavailable"
  | "not_evaluated";

export type CompoPlacementVacancy = Readonly<{
  /** Score of the best tested completion without and with the incoming account. */
  beforeScore: number;
  afterScore: number;
  /** `afterScore / beforeScore`; 1 means the account costs the clan nothing. */
  retainedShare: number;
}>;

/** What-if of CWL absentees coming back. Never proof that they will. */
export type CompoPlacementReturners = Readonly<{
  count: number;
  /** Open slots left if every returner takes one. */
  openSlotsAfterReturn: number;
  /** Fit of the account once they are back; null when no slot is left or their weights do not allow it. */
  fit: (CompoPlacementVacancy & Readonly<{ fits: boolean; basis: CompoPlacementBasis }>) | null;
}>;

/** One simulated single-account replacement of a full roster by the incoming account. */
export type CompoPlacementSwap = Readonly<{
  removePlayerTag: string;
  removeWeight: number;
  removeWeightSource: "evidence" | "fallback" | "assumed";
  score: number;
  similarCountDelta: number;
  proportionalGain: number;
  beneficial: boolean;
}>;

export type CompoPlacementTargetEvidence = Readonly<{
  actual: Readonly<Record<string, number>>;
  target: Readonly<Record<string, number | null>>;
}>;

export type CompoPlacementClan = Readonly<{
  clanTag: string;
  clanName: string;
  shortName: string | null;
  membership: CompoCompletionMembership;
  memberCount: number;
  /** Exact native band counts; estimated or unsupported references cannot qualify a shortlist. */
  targetEvidence?: CompoPlacementTargetEvidence;
  /** Null when the member list is not proven current. */
  vacancyCount: number | null;
  /** `vacancy`: room without removing anyone. `replacement`: the roster is full. Null when neither is proven. */
  availability: "vacancy" | "replacement" | null;
  basis: CompoPlacementBasis;
  /** See `CompoPlacementClanInput`; 0 for a full roster, which no returner can change. */
  unverifiedAbsentees: number | null;
}> &
  (
    | Readonly<{ verdict: "unknown"; reason: CompoPlacementUnknownReason }>
    | Readonly<{
        verdict: "fits" | "does_not_fit";
        /** Set for a vacancy. */
        vacancy: CompoPlacementVacancy | null;
        returners: CompoPlacementReturners | null;
        /** Set for a full roster: its score with its plan weights, then every swap best first. */
        baseline: Readonly<{ score: number; similarCount: number; referenceCount: number }> | null;
        swaps: readonly CompoPlacementSwap[];
      }>
  );

export type CompoPlacementOutcome = "eligible" | "no_suitable_clan" | "insufficient_evidence";

/**
 * The only shape meant to reach an applicant (#2204): no scores, member data, target counts or weights of anyone.
 */
export type CompoApplicantPlacement = Readonly<{
  outcome: CompoPlacementOutcome;
  options: ReadonlyArray<
    Readonly<{
      clanTag: string;
      clanName: string;
      availability: "vacancy" | "replacement";
      fit: "supported" | "conditional";
    }>
  >;
}>;

const bare = (tag: string): string => tag.trim().toUpperCase().replace(/^#/, "");

function factsOf(clan: CompoPlacementClanInput): Omit<CompoPlacementClan & { verdict: "unknown" }, "verdict" | "reason"> {
  const { membership, members } = clan.completion;
  const confirmed = membership === "confirmed";
  const vacancyCount = confirmed ? Math.max(0, COMPO_ROSTER_SIZE - members.length) : null;
  return {
    clanTag: clan.clanTag,
    clanName: clan.clanName,
    shortName: clan.shortName,
    membership,
    memberCount: members.length,
    vacancyCount,
    availability: vacancyCount === null ? null : vacancyCount > 0 ? "vacancy" : "replacement",
    basis: "evidence",
    unverifiedAbsentees: vacancyCount === 0 ? 0 : (clan.unverifiedAbsentees ?? null),
  };
}

/** Purpose: keep the facts of a clan whose fit cannot be established. */
export function unknownCompoPlacementClan(
  clan: CompoPlacementClanInput,
  reason: CompoPlacementUnknownReason,
): CompoPlacementClan {
  return { ...factsOf(clan), verdict: "unknown", reason };
}

function bestScore(
  result: CompoCompletionResult,
  kind: "confirmed_only" | "with_returners",
): { score: number; totalWeight: number; basis: CompoPlacementBasis } | null {
  if (result.status !== "PLANNED") return null;
  const scenario = result.scenarios.find((entry) => entry.kind === kind);
  if (scenario) return scenario.plans[0] ? { score: scenario.plans[0].score, totalWeight: scenario.plans[0].totalWeight, basis: scenario.basis } : null;
  // No scenarios: the roster with the incoming account is complete, so it has a score of its own.
  return result.replacementBaseline?.status === "SCORED"
    ? { score: result.replacementBaseline.score, totalWeight: result.replacementBaseline.context.totalWeight, basis: result.basis }
    : null;
}

function compareVacancy(before: number, after: number): CompoPlacementVacancy & { fits: boolean } {
  return {
    beforeScore: before,
    afterScore: after,
    retainedShare: before > 0 ? after / before : after > 0 ? Number.POSITIVE_INFINITY : 1,
    // The planner's own acceptability rule; placement adds no threshold of its own.
    fits: after >= before * COMPO_COMPLETION_POLICY.acceptableScoreRatio,
  };
}

function trustedBandCounts(
  population: CompoReferencePopulation,
  scheme: CompoWeightScheme,
  members: readonly { weight: number | null }[],
  baselineTotal: number,
): CompoPlacementTargetEvidence | undefined {
  const band = population.bands?.find((entry) =>
    baselineTotal >= entry.weightMinInclusive && baselineTotal <= entry.weightMaxInclusive,
  );
  if (!band || band.estimated) return undefined;
  const actual = Object.fromEntries(scheme.bands.map((band) => [band.nativeBucketId, 0]));
  for (const member of members) {
    const bucket = scheme.bands.find((band) => band.bucket === classifyCompoWeight(scheme, member.weight))?.nativeBucketId;
    if (!bucket) return undefined;
    actual[bucket] = (actual[bucket] ?? 0) + 1;
  }
  return { actual, target: band.targets };
}

function evaluateVacancy(
  population: CompoReferencePopulation,
  scheme: CompoWeightScheme,
  planner: CompoRosterCompletionPlanner,
  clan: CompoPlacementClanInput,
  before: CompoCompletionResult,
  incomingWeight: number,
): CompoPlacementClan {
  // The 50th member makes a full roster, whose swaps this caller never reads.
  const after = planner.plan(
    {
      ...clan.completion,
      members: [...clan.completion.members, { playerTag: INCOMING_PLAYER_TAG, weight: incomingWeight }],
    },
    { omitReplacements: true },
  );
  const beforeBest = bestScore(before, "confirmed_only");
  const afterBest = bestScore(after, "confirmed_only");
  if (!beforeBest || !afterBest) {
    return unknownCompoPlacementClan(clan, after.status === "UNKNOWN" ? after.reason : "no_scorable_completion");
  }
  const { fits, ...vacancy } = compareVacancy(beforeBest.score, afterBest.score);
  const facts = factsOf(clan);

  const returnerCount = before.facts.returnerPlayerTags.length;
  let returners: CompoPlacementReturners | null = null;
  if (returnerCount > 0) {
    const openSlotsAfterReturn = Math.max(0, COMPO_ROSTER_SIZE - facts.memberCount - returnerCount);
    const comparable = openSlotsAfterReturn > 0 && before.facts.unusableReturnerPlayerTags.length === 0;
    const beforeBack = comparable ? bestScore(before, "with_returners") : null;
    const afterBack = comparable ? bestScore(after, "with_returners") : null;
    returners = {
      count: returnerCount,
      openSlotsAfterReturn,
      fit: beforeBack && afterBack
        ? { ...compareVacancy(beforeBack.score, afterBack.score), basis: beforeBack.basis }
        : null,
    };
  }

  return {
    ...facts,
    basis: beforeBest.basis,
    targetEvidence: trustedBandCounts(population, scheme, clan.completion.members, beforeBest.totalWeight),
    verdict: fits ? "fits" : "does_not_fit",
    vacancy,
    returners,
    baseline: null,
    swaps: [],
  };
}

function evaluateReplacement(
  population: CompoReferencePopulation,
  scheme: CompoWeightScheme,
  clan: CompoPlacementClanInput,
  baseline: CompoRosterScore | null,
  basis: CompoPlacementBasis,
  members: readonly CompoCompletionMemberWeight[],
  incomingWeight: number,
): CompoPlacementClan {
  if (baseline?.status !== "SCORED") return unknownCompoPlacementClan(clan, "no_scorable_completion");
  const roster = createCompoRosterScorer(population, { scheme, excludeClanTag: clan.clanTag }).forRoster(members);
  // Members of equal weight are interchangeable to the score, so each weight is simulated once.
  const byWeight = new Map(
    [...new Set(members.map((member) => member.weight))].map((weight) => [
      weight,
      roster.simulate({
        removePlayerTags: [members.find((member) => member.weight === weight)!.playerTag],
        add: [{ playerTag: INCOMING_PLAYER_TAG, weight: incomingWeight }],
      }),
    ]),
  );
  const swaps = rankCompoRosterSimulations(
    members.map((member) => ({ key: bare(member.playerTag), member, simulation: byWeight.get(member.weight)! })),
  ).flatMap(({ member, simulation }): CompoPlacementSwap[] => {
    const { after, proportionalGain, similarCountDelta } = simulation;
    if (after.status !== "SCORED" || proportionalGain === null) return [];
    return [{
      removePlayerTag: member.playerTag,
      removeWeight: member.weight,
      removeWeightSource: member.source,
      score: after.score,
      similarCountDelta: similarCountDelta!,
      proportionalGain,
      beneficial: proportionalGain > MIN_SWAP_GAIN,
    }];
  });

  const fits = swaps.some((swap) => swap.beneficial);
  // "No swap helps" is only known when every swap could actually be simulated.
  if (!fits && swaps.length < members.length) return unknownCompoPlacementClan(clan, "simulation_unavailable");

  return {
    ...factsOf(clan),
    basis,
    targetEvidence: trustedBandCounts(population, scheme, members, baseline.context.totalWeight),
    verdict: fits ? "fits" : "does_not_fit",
    vacancy: null,
    returners: null,
    baseline: {
      score: baseline.score,
      similarCount: baseline.similarCount,
      referenceCount: baseline.referenceCount,
    },
    swaps,
  };
}

/** Purpose: an evaluator bound to one loaded population and one incoming weight, reused for every clan of a request. */
export function createCompoPlacementEvaluator(
  population: CompoReferencePopulation,
  incomingWeight: number,
  scheme: CompoWeightScheme = ACTIVE_COMPO_WEIGHT_SCHEME,
): (clan: CompoPlacementClanInput) => CompoPlacementClan {
  const planner = createCompoRosterCompletionPlanner(population, { scheme });
  return (clan) => {
    if (classifyCompoWeight(scheme, incomingWeight) === null) {
      return unknownCompoPlacementClan(clan, "unsupported_incoming_weight");
    }
    const before = planner.plan(clan.completion, { omitReplacements: true });
    if (before.status === "UNKNOWN") return unknownCompoPlacementClan(clan, before.reason);
    return clan.completion.members.length < COMPO_ROSTER_SIZE
      ? evaluateVacancy(population, scheme, planner, clan, before, incomingWeight)
      : evaluateReplacement(
          population,
          scheme,
          clan,
          before.replacementBaseline,
          before.basis,
          before.memberWeights,
          incomingWeight,
        );
  };
}

export type CompoPlacementConfidence = "supported" | "conditional";

/**
 * Purpose: how far a fit can be relied on, shared by staff and applicant output. `supported` needs evidence weights and,
 * for an open slot, proof that no CWL return takes it or makes the account a weaker fit.
 */
export function compoPlacementConfidence(clan: CompoPlacementClan): CompoPlacementConfidence {
  if (clan.verdict === "unknown" || clan.basis === "conditional") return "conditional";
  if (clan.availability !== "vacancy") return "supported";
  if (clan.unverifiedAbsentees !== 0) return "conditional";
  if (!clan.returners) return "supported";
  const { openSlotsAfterReturn, fit } = clan.returners;
  return openSlotsAfterReturn > 0 && fit?.fits === true && fit.basis === "evidence" ? "supported" : "conditional";
}

const basisRank = (clan: CompoPlacementClan): number => (clan.basis === "evidence" ? 0 : 1);
const bestGain = (clan: CompoPlacementClan): number =>
  clan.verdict !== "unknown" && clan.swaps[0] ? clan.swaps[0].proportionalGain : Number.NEGATIVE_INFINITY;
/** Two decimals, so floating-point noise between equally good clans does not hide the one that needs more players. */
const retained = (clan: CompoPlacementClan): number =>
  clan.verdict !== "unknown" && clan.vacancy ? Math.round(Math.min(clan.vacancy.retainedShare, 1) * 100) : -1;

function group(clan: CompoPlacementClan): number {
  const verdict = clan.verdict === "fits" ? 0 : clan.verdict === "does_not_fit" ? 1 : 2;
  const slot = clan.availability !== "vacancy" ? 2 : compoPlacementConfidence(clan) === "supported" ? 0 : 1;
  return verdict * 3 + slot;
}

/** Purpose: deterministic best-first order: suitable vacancies, then suitable replacements, then the rest. */
export function rankCompoPlacementClans(clans: readonly CompoPlacementClan[]): CompoPlacementClan[] {
  return [...clans].sort(
    (left, right) =>
      group(left) - group(right) ||
      basisRank(left) - basisRank(right) ||
      retained(right) - retained(left) ||
      (bestGain(left) === bestGain(right) ? 0 : bestGain(right) - bestGain(left)) ||
      (right.vacancyCount ?? 0) - (left.vacancyCount ?? 0) ||
      left.clanName.localeCompare(right.clanName) ||
      left.clanTag.localeCompare(right.clanTag),
  );
}

/**
 * Purpose: whether a weaker fit rules the clan out. Fallback weights cannot, nor can an open slot whose CWL picture is
 * incomplete or where returners, all or some of them, might make the account fit.
 */
function isDefinitiveCompoRejection(clan: CompoPlacementClan): boolean {
  if (clan.verdict !== "does_not_fit" || clan.basis === "conditional") return false;
  if (clan.availability !== "vacancy") return true;
  if (clan.unverifiedAbsentees !== 0) return false;
  if (!clan.returners) return true;
  const { openSlotsAfterReturn, fit } = clan.returners;
  return openSlotsAfterReturn > 0 && fit?.fits === false && fit.basis === "evidence";
}

/** Purpose: claim that no clan suits the account only when every candidate is definitively ruled out. */
export function summarizeCompoPlacementOutcome(clans: readonly CompoPlacementClan[]): CompoPlacementOutcome {
  if (clans.some((clan) => clan.verdict === "fits")) return "eligible";
  return clans.every(isDefinitiveCompoRejection) ? "no_suitable_clan" : "insufficient_evidence";
}

export function toApplicantCompoPlacement(input: {
  outcome: CompoPlacementOutcome;
  clans: readonly CompoPlacementClan[];
}): CompoApplicantPlacement {
  return {
    outcome: input.outcome,
    options: input.clans.flatMap((clan) =>
      clan.verdict !== "fits" || clan.availability === null
        ? []
        : [{
            clanTag: clan.clanTag,
            clanName: clan.clanName,
            availability: clan.availability,
            fit: compoPlacementConfidence(clan),
          }],
    ),
  };
}
