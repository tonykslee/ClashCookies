/**
 * Purpose: the shared numerical roster score of composition tooling (#2162, direction in #2113). Pure: it takes plain
 * weights and a loaded reference population, never reads the database and never changes anything.
 *
 * A score is relative compatibility with real reference rosters. It is not a matchmaking probability: the similar-core
 * rule is the leading hypothesis of one public sample (docs/diagnostics/compo-tools-intent-assessment.md), so it is one
 * replaceable, versioned policy. The descriptive HeatMapRef bucket averages are not an input.
 */
import {
  ACTIVE_COMPO_WEIGHT_SCHEME,
  classifyCompoWeight,
  computeCompoWeightSchemeFingerprint,
  deriveNativeBucketRegistry,
  type CompoWeightScheme,
} from "./compoWeightScheme";
import { NATIVE_PROVISIONAL_POLICY_BY_SCHEME_VERSION } from "./nativeProvisionalPolicyRegistry";

export const COMPO_ROSTER_SIZE = 50;
/** Matches the sample count a HeatMapRef band needs before it is supported. */
export const COMPO_SCORING_MIN_REFERENCE_ROSTERS = 5;
const TOP_END_RANKS = 10;

export type CompoRosterScoringPolicy = Readonly<{
  policyId: string;
  policyVersion: string;
  /** Inclusive ranks compared, 1 = heaviest account. */
  fromRank: number;
  toRank: number;
  /** A reference is "similar" when its mean per-account difference is at most this. */
  similarDistance: number;
  /** Gaussian scale of the smooth score, so nearer references count for more. */
  closenessScale: number;
}>;

/** Leading provisional approach: ranks 11-40. Thresholds come from the Dec 10 exploratory sample and are not approved. */
export const COMPO_SIMILAR_CORE_POLICY: CompoRosterScoringPolicy = Object.freeze({
  policyId: "similar-core",
  policyVersion: "similar-core-v1-provisional",
  fromRank: 11,
  toRank: 40,
  similarDistance: 4_800,
  closenessScale: 4_000,
});

/** Comparison only, never a recommendation source: the same rule over the whole roster. */
export const COMPO_WHOLE_ROSTER_COMPARISON_POLICY: CompoRosterScoringPolicy = Object.freeze({
  ...COMPO_SIMILAR_CORE_POLICY,
  policyId: "whole-roster-comparison",
  policyVersion: "whole-roster-comparison-v1",
  fromRank: 1,
  toRank: COMPO_ROSTER_SIZE,
});

/** A real qualifying reference roster; `weights` are resolved and sorted heaviest first. */
export type CompoReferenceRoster = Readonly<{ clanTag: string; weights: readonly number[] }>;

export type CompoReferenceProvenance = Readonly<{
  generationId: string;
  fenceToken: string;
  contentFingerprint: string;
  profileVersion: string;
  generationPolicyVersion: string;
  evaluationAtIso: string;
  /** Past the provisional maximum age; consumers must not use it operationally. */
  expired: boolean;
  /** When the generation was published; `evaluationAtIso` is the date of its data. */
  publishedAtIso?: string;
}>;

/** One total-weight band of the generation: the composition its qualifying rosters averaged. */
export type CompoReferenceBand = Readonly<{
  weightMinInclusive: number;
  weightMaxInclusive: number;
  /** Targets interpolated from adjacent bands rather than the band's own rosters. */
  estimated: boolean;
  /** Accounts per native bucket id; null where the band has no supported target. */
  targets: Readonly<Record<string, number | null>>;
}>;

export type CompoReferencePopulation = Readonly<{
  provenance: CompoReferenceProvenance;
  /** Fingerprint of the weight scheme that produced the generation. */
  schemeFingerprint: string;
  rosters: readonly CompoReferenceRoster[];
  /** Band targets of the same generation, in weight order. Descriptive only; scoring never reads them. */
  bands?: readonly CompoReferenceBand[];
}>;

/** `weight` is the caller's resolved defensive weight; null means unknown and is never treated as zero. */
export type CompoScoringMember = Readonly<{ playerTag: string; weight: number | null }>;

/** A simulated change: removals and additions together form a replacement. */
export type CompoRosterChange = Readonly<{
  removePlayerTags?: readonly string[];
  add?: readonly CompoScoringMember[];
}>;

export type CompoRosterUnknownReason =
  | "invalid_scoring_policy"
  | "reference_scheme_incompatible"
  | "invalid_reference_population"
  | "insufficient_reference"
  | "invalid_change"
  | "invalid_player_identity"
  | "duplicate_player"
  | "roster_over_capacity"
  | "roster_incomplete"
  | "unknown_weight"
  | "unsupported_weight";

/** Differences a core score does not see; context for leadership, never a restriction. */
export type CompoRosterScoreContext = Readonly<{
  totalWeight: number;
  totalWeightDeltaFromMedian: number;
  topTenMeanWeight: number;
  topTenMeanDeltaFromMedian: number;
}>;

export type CompoRosterScore = Readonly<
  { policyId: string; policyVersion: string; reference: CompoReferenceProvenance; memberCount: number } & (
    | {
        status: "SCORED";
        /** 0 to 1, higher means closer to more reference rosters. Relative only; not a probability. */
        score: number;
        similarCount: number;
        similarShare: number;
        /** References compared, after self-exclusion. */
        referenceCount: number;
        context: CompoRosterScoreContext;
      }
    | { status: "UNKNOWN"; reason: CompoRosterUnknownReason }
  )
>;

export type CompoRosterSimulation = Readonly<{
  before: CompoRosterScore;
  after: CompoRosterScore;
  similarCountDelta: number | null;
  /** Relative gain in effective similar rosters, offset by one so a near-zero baseline cannot dominate. */
  proportionalGain: number | null;
}>;

export type CompoRosterScorer = Readonly<{
  evaluate(members: readonly CompoScoringMember[]): CompoRosterScore;
  /** Scores an anonymous complete weight hypothesis without assigning identities to its positions. */
  evaluateWeights(weights: readonly number[]): CompoRosterScore;
  /** Scores the current roster once, then each change against it. */
  forRoster(members: readonly CompoScoringMember[]): Readonly<{
    before: CompoRosterScore;
    simulate(change: CompoRosterChange): CompoRosterSimulation;
  }>;
}>;

function sortHeaviestFirst(weights: readonly number[]): number[] {
  return [...weights].sort((left, right) => right - left);
}

/** Purpose: mean weight difference, rank for rank, between two heaviest-first rosters over an inclusive rank range. */
export function compoRankDistance(
  left: readonly number[],
  right: readonly number[],
  fromRank: number,
  toRank: number,
): number {
  let total = 0;
  for (let index = fromRank - 1; index < toRank; index += 1) total += Math.abs(left[index]! - right[index]!);
  return total / (toRank - fromRank + 1);
}

/**
 * Comparison only: the legacy penalty-weighted bucket difference between two rosters, in weighted accounts. Null when
 * the scheme has no policy or a weight is unsupported.
 */
export function compoLegacyBucketDistance(
  left: readonly number[],
  right: readonly number[],
  scheme: CompoWeightScheme = ACTIVE_COMPO_WEIGHT_SCHEME,
): number | null {
  const policy = NATIVE_PROVISIONAL_POLICY_BY_SCHEME_VERSION[scheme.version];
  if (!policy) return null;
  const registry = deriveNativeBucketRegistry(scheme);
  const nativeByBucket = new Map(registry.flatMap((bucket) => bucket.sourceBuckets.map((source) => [source, bucket.id] as const)));
  const difference = new Map<string, number>();
  for (const [weights, sign] of [[left, 1], [right, -1]] as const) {
    for (const weight of weights) {
      const nativeId = nativeByBucket.get(classifyCompoWeight(scheme, weight) ?? "");
      if (!nativeId) return null;
      difference.set(nativeId, (difference.get(nativeId) ?? 0) + sign);
    }
  }
  let total = 0;
  for (const [nativeId, count] of difference) {
    const penalty = policy.buckets[nativeId]?.deviationPenalty;
    if (penalty === undefined) return null;
    total += penalty * Math.abs(count);
  }
  return total;
}

function topEndMean(weights: readonly number[]): number {
  let total = 0;
  for (let index = 0; index < TOP_END_RANKS; index += 1) total += weights[index]!;
  return total / TOP_END_RANKS;
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

function sum(weights: readonly number[]): number {
  return weights.reduce((total, weight) => total + weight, 0);
}

function identity(playerTag: unknown): string {
  return typeof playerTag === "string" ? playerTag.trim().toUpperCase().replace(/^#/, "") : "";
}

function isValidPolicy(policy: CompoRosterScoringPolicy): boolean {
  return (
    Number.isInteger(policy.fromRank) &&
    Number.isInteger(policy.toRank) &&
    policy.fromRank >= 1 &&
    policy.fromRank <= policy.toRank &&
    policy.toRank <= COMPO_ROSTER_SIZE &&
    Number.isFinite(policy.similarDistance) &&
    policy.similarDistance >= 0 &&
    Number.isFinite(policy.closenessScale) &&
    policy.closenessScale > 0
  );
}

/** Purpose: one full roster of supported weights per clan; anything else would skew or silently shrink the cohort. */
function isValidPopulation(rosters: CompoReferencePopulation["rosters"], scheme: CompoWeightScheme): boolean {
  if (!Array.isArray(rosters)) return false;
  const clanTags = new Set<string>();
  return rosters.every((roster) => {
    const clanTag = identity(roster?.clanTag);
    if (!clanTag || clanTags.has(clanTag)) return false;
    clanTags.add(clanTag);
    return (
      Array.isArray(roster.weights) &&
      roster.weights.length === COMPO_ROSTER_SIZE &&
      roster.weights.every((weight: number) => weight > 0 && classifyCompoWeight(scheme, weight) !== null)
    );
  });
}

/** Same rank-aligned distance for advice and descriptive historical comparisons. */
function meanRankWeightDifference(
  sorted: ArrayLike<number>, from: number,
  reference: ArrayLike<number>, offset: number, width: number,
): number {
  let total = 0;
  for (let column = 0; column < width; column += 1) {
    total += Math.abs(sorted[from + column]! - reference[offset + column]!);
  }
  return total / width;
}

/** Compare two complete supported lineups without treating a repeated catalog clan as a new reference clan. */
export function compareCompleteCompoLineups(
  left: readonly number[],
  right: readonly number[],
): { similar: boolean } | null {
  const valid = (weights: readonly number[]) => weights.length === COMPO_ROSTER_SIZE
    && weights.every((weight) => Number.isSafeInteger(weight) && weight > 0
      && classifyCompoWeight(ACTIVE_COMPO_WEIGHT_SCHEME, weight) !== null);
  if (!valid(left) || !valid(right)) return null;
  const policy = COMPO_SIMILAR_CORE_POLICY;
  const from = policy.fromRank - 1;
  const distance = meanRankWeightDifference(
    sortHeaviestFirst(left), from, sortHeaviestFirst(right), from, policy.toRank - from,
  );
  return { similar: distance <= policy.similarDistance };
}

/** Purpose: apply one change; null when it names an absent player or removes the same one twice. */
function applyChange(
  members: readonly CompoScoringMember[],
  change: CompoRosterChange,
): CompoScoringMember[] | null {
  const remaining = [...members];
  for (const playerTag of change.removePlayerTags ?? []) {
    const index = remaining.findIndex((member) => identity(member.playerTag) === identity(playerTag));
    if (index < 0) return null;
    remaining.splice(index, 1);
  }
  return [...remaining, ...(change.add ?? [])];
}

type PreparedCohort = Readonly<{
  incompatible: boolean;
  malformed: boolean;
  /** Every reference, heaviest first, in clan tag order. */
  references: ReadonlyArray<Readonly<{ clanTag: string; weights: readonly number[] }>>;
}>;

/**
 * Validated and sorted references per population object and scheme, so one request does not redo it for every scorer.
 * A population is never mutated, and the entry is collected with it.
 */
const preparedCohorts = new WeakMap<CompoReferencePopulation, WeakMap<CompoWeightScheme, PreparedCohort>>();

function prepareCohort(population: CompoReferencePopulation, scheme: CompoWeightScheme): PreparedCohort {
  let bySchemes = preparedCohorts.get(population);
  if (!bySchemes) preparedCohorts.set(population, (bySchemes = new WeakMap()));
  let prepared = bySchemes.get(scheme);
  if (!prepared) {
    const incompatible = population.schemeFingerprint !== computeCompoWeightSchemeFingerprint(scheme);
    const malformed = !incompatible && !isValidPopulation(population.rosters, scheme);
    const references = (incompatible || malformed ? [] : population.rosters)
      .map((roster) => ({ clanTag: identity(roster.clanTag), weights: sortHeaviestFirst(roster.weights) }))
      .sort((left, right) => left.clanTag.localeCompare(right.clanTag));
    bySchemes.set(scheme, (prepared = { incompatible, malformed, references }));
  }
  return prepared;
}

/** Bounds the memory of one scorer's memo; a request normally stays far below it. */
const MAX_MEMOIZED_ROSTERS = 20_000;

/**
 * Purpose: a scorer bound to one reference generation, one policy and one excluded clan, so a request scores every
 * roster and simulation against the same evidence. A score needs a full 50-account roster of known weights: ranking
 * the accounts of an incomplete roster would silently assume what the vacancies will be filled with.
 */
export function createCompoRosterScorer(
  population: CompoReferencePopulation,
  options: {
    policy?: CompoRosterScoringPolicy;
    scheme?: CompoWeightScheme;
    /** The clan being scored, so it is never compared with itself. */
    excludeClanTag?: string | null;
  } = {},
): CompoRosterScorer {
  const policy = options.policy ?? COMPO_SIMILAR_CORE_POLICY;
  const scheme = options.scheme ?? ACTIVE_COMPO_WEIGHT_SCHEME;
  const excluded = identity(options.excludeClanTag);
  const cohort = prepareCohort(population, scheme);
  const { incompatible, malformed } = cohort;
  const references = cohort.references.filter((roster) => roster.clanTag !== excluded);
  const blocked: CompoRosterUnknownReason | null = !isValidPolicy(policy)
    ? "invalid_scoring_policy"
    : incompatible
      ? "reference_scheme_incompatible"
      : malformed
        ? "invalid_reference_population"
        : references.length < COMPO_SCORING_MIN_REFERENCE_ROSTERS
          ? "insufficient_reference"
          : null;
  const medianTotal = blocked ? 0 : median(references.map((roster) => sum(roster.weights)));
  const medianTopEnd = blocked ? 0 : median(references.map((roster) => topEndMean(roster.weights)));
  const identityFields = {
    policyId: policy.policyId,
    policyVersion: policy.policyVersion,
    reference: population.provenance,
  };

  const unknown = (reason: CompoRosterUnknownReason, memberCount: number): CompoRosterScore => ({
    ...identityFields,
    status: "UNKNOWN",
    reason,
    memberCount,
  });

  const identities = new Map<string, string>();
  const identityOf = (playerTag: string): string => {
    let value = identities.get(playerTag);
    if (value === undefined) identities.set(playerTag, (value = identity(playerTag)));
    return value;
  };
  // The compared ranks of every reference, packed: rosters are scored against all of them many times per request.
  const width = blocked ? 0 : policy.toRank - policy.fromRank + 1;
  const core = new Float64Array(blocked ? 0 : references.length * width);
  if (!blocked) {
    references.forEach((reference, row) => {
      for (let column = 0; column < width; column += 1) {
        core[row * width + column] = reference.weights[policy.fromRank - 1 + column]!;
      }
    });
  }
  const memo = new Map<string, { closeness: number; similarCount: number }>();
  /** The score depends only on the compared ranks, so rosters sharing them are compared once. */
  const compare = (weights: readonly number[]): { closeness: number; similarCount: number } => {
    const from = policy.fromRank - 1;
    const key = weights.slice(from, policy.toRank).join(",");
    let result = memo.get(key);
    if (result) return result;
    let closeness = 0;
    let similarCount = 0;
    for (let row = 0, offset = 0; row < references.length; row += 1, offset += width) {
      const distance = meanRankWeightDifference(weights, from, core, offset, width);
      if (distance <= policy.similarDistance) similarCount += 1;
      closeness += Math.exp(-0.5 * (distance / policy.closenessScale) ** 2);
    }
    result = { closeness, similarCount };
    if (memo.size < MAX_MEMOIZED_ROSTERS) memo.set(key, result);
    return result;
  };

  const scoreValidWeights = (inputWeights: readonly number[]): CompoRosterScore => {
    const weights = sortHeaviestFirst(inputWeights);
    const { closeness, similarCount } = compare(weights);
    const totalWeight = sum(weights);
    const topTenMeanWeight = topEndMean(weights);
    return {
      ...identityFields,
      status: "SCORED",
      memberCount: weights.length,
      score: closeness / references.length,
      similarCount,
      similarShare: similarCount / references.length,
      referenceCount: references.length,
      context: {
        totalWeight,
        totalWeightDeltaFromMedian: totalWeight - medianTotal,
        topTenMeanWeight,
        topTenMeanDeltaFromMedian: topTenMeanWeight - medianTopEnd,
      },
    };
  };

  const evaluate = (members: readonly CompoScoringMember[]): CompoRosterScore => {
    const count = members.length;
    if (blocked) return unknown(blocked, count);
    const players = members.map((member) => identityOf(member.playerTag));
    if (players.some((player) => !player)) return unknown("invalid_player_identity", count);
    if (new Set(players).size !== count) return unknown("duplicate_player", count);
    if (count > COMPO_ROSTER_SIZE) return unknown("roster_over_capacity", count);
    if (count < COMPO_ROSTER_SIZE) return unknown("roster_incomplete", count);
    if (members.some((member) => member.weight === null || member.weight <= 0)) return unknown("unknown_weight", count);
    if (members.some((member) => classifyCompoWeight(scheme, member.weight) === null)) return unknown("unsupported_weight", count);

    return scoreValidWeights(members.map((member) => member.weight!));
  };

  const evaluateWeights = (inputWeights: readonly number[]): CompoRosterScore => {
    const count = inputWeights.length;
    if (blocked) return unknown(blocked, count);
    if (count > COMPO_ROSTER_SIZE) return unknown("roster_over_capacity", count);
    if (count < COMPO_ROSTER_SIZE) return unknown("roster_incomplete", count);
    if (inputWeights.some((weight) => !Number.isFinite(weight) || weight <= 0)) return unknown("unknown_weight", count);
    if (inputWeights.some((weight) => classifyCompoWeight(scheme, weight) === null)) return unknown("unsupported_weight", count);
    return scoreValidWeights(inputWeights);
  };

  return {
    evaluate,
    evaluateWeights,
    forRoster(members) {
      const current = [...members];
      const before = evaluate(current);
      return {
        before,
        simulate(change) {
          const changed = applyChange(current, change);
          const after = changed ? evaluate(changed) : unknown("invalid_change", current.length);
          const comparable = before.status === "SCORED" && after.status === "SCORED";
          return {
            before,
            after,
            similarCountDelta: comparable ? after.similarCount - before.similarCount : null,
            proportionalGain: comparable
              ? ((after.score - before.score) * after.referenceCount) / (before.score * before.referenceCount + 1)
              : null,
          };
        },
      };
    },
  };
}

/**
 * Purpose: deterministic best-first order of simulations from one policy and generation: scored results before unknown
 * ones, then proportional gain, then resulting score, then key. A result without a comparable baseline (for example a
 * change that completes a roster) follows those with a gain and is ordered by its resulting score.
 */
export function rankCompoRosterSimulations<T extends { key: string; simulation: CompoRosterSimulation }>(
  entries: readonly T[],
): T[] {
  const resultingScore = (entry: T) => (entry.simulation.after.status === "SCORED" ? entry.simulation.after.score : -1);
  const gain = (entry: T) => entry.simulation.proportionalGain ?? Number.NEGATIVE_INFINITY;
  return [...entries].sort((left, right) => {
    const scored = Number(resultingScore(right) >= 0) - Number(resultingScore(left) >= 0);
    if (scored !== 0) return scored;
    if (gain(left) !== gain(right)) return gain(right) - gain(left);
    if (resultingScore(left) !== resultingScore(right)) return resultingScore(right) - resultingScore(left);
    return left.key.localeCompare(right.key);
  });
}
