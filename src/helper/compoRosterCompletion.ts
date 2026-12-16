/**
 * Purpose: plan how an existing roster can reach 50 accounts, and which single swaps help a full one (#2162, direction
 * in #2113). Pure: it never reads the database, never changes anything and owns no score of its own.
 *
 * Every completion is seeded by one real reference roster: confirmed members are matched rank for rank into it and the
 * positions left over are the weights still needed. Each seed is then re-sorted and scored by `compoRosterScoring`.
 * The result is hypothetical and is never the score of the current roster.
 *
 * Recruit weights, ranges and priorities summarize the combinations that were tested. Weights inside a range are not
 * interchangeable and buckets cannot be mixed freely: an actual incoming account has to be scored by planning again.
 */
import {
  COMPO_ROSTER_SIZE,
  createCompoRosterScorer,
  rankCompoRosterSimulations,
  type CompoReferencePopulation,
  type CompoReferenceProvenance,
  type CompoRosterScore,
  type CompoRosterScorer,
  type CompoRosterScoringPolicy,
  type CompoRosterUnknownReason,
  type CompoScoringMember,
} from "./compoRosterScoring";
import { ACTIVE_COMPO_WEIGHT_SCHEME, classifyCompoWeight, type CompoWeightScheme } from "./compoWeightScheme";

export const COMPO_COMPLETION_POLICY = Object.freeze({
  policyVersion: "completion-v1-provisional",
  /** A completion is acceptable when it scores at least this share of the best one. Not owner-approved. */
  acceptableScoreRatio: 0.9,
  maxAlternatives: 3,
  maxReplacements: 3,
  /** Accounts a recommended replacement plan may change. */
  maxReplacementSteps: 3,
  /** Share of the reference a replacement must add to be recommended; smaller gains are only listed. Provisional. */
  minStepSimilarShareGain: 0.02,
  /** At this similar share a roster is left alone. Matches the `Strong` health guideline. */
  sufficientSimilarShare: 0.3,
});

/** Whether the member list is proven current; anything but `confirmed` cannot be planned around. */
export type CompoCompletionMembership = "confirmed" | "stale" | "partial" | "contradictory" | "unavailable";

export type CompoCompletionInput = Readonly<{
  clanTag?: string | null;
  membership: CompoCompletionMembership;
  members: readonly CompoScoringMember[];
  /** Hypothetical returners, for example CWL absentees. Planned as a separate scenario, never as members. */
  returners?: readonly CompoScoringMember[];
  /**
   * What-if weights by player tag, for a member whose weight is unknown or about to be upgraded. They only shape the
   * hypothetical plans; the current score never uses them.
   */
  assumedWeights?: Readonly<Record<string, number>>;
  /**
   * Lower-confidence weights by player tag, used only where the member's weight is unknown and nothing is assumed.
   * Whatever relies on one is labeled conditional.
   */
  fallbackWeights?: Readonly<Record<string, number>>;
}>;

/** `conditional`: at least one weight used is a fallback or an assumption. */
export type CompoCompletionBasis = "evidence" | "conditional";

export type CompoCompletionUnknownReason =
  | Extract<
      CompoRosterUnknownReason,
      | "invalid_scoring_policy"
      | "reference_scheme_incompatible"
      | "invalid_reference_population"
      | "insufficient_reference"
      | "invalid_player_identity"
      | "duplicate_player"
      | "roster_over_capacity"
      | "unknown_weight"
      | "unsupported_weight"
    >
  | "membership_unconfirmed"
  | "conflicting_weight_keys"
  | "reference_expired";

/** Accounts of one weight bucket in one tested completion, with the weights it simulated. */
export type CompoCompletionRecruit = Readonly<{
  bucket: string;
  count: number;
  minWeight: number;
  maxWeight: number;
}>;

export type CompoCompletionPlan = Readonly<{
  /** Relative similar-core score of the hypothetical 50-account roster. */
  score: number;
  similarCount: number;
  similarShare: number;
  referenceCount: number;
  totalWeight: number;
  recruits: readonly CompoCompletionRecruit[];
  /** Heaviest first; one entry per account still to recruit. */
  recruitWeights: readonly number[];
  returnerPlayerTags: readonly string[];
}>;

/**
 * How much the tested acceptable completions agree on one bucket, listed highest priority first. An observation about
 * those combinations, not a guarantee about any other.
 */
export type CompoCompletionPriority = Readonly<{
  bucket: string;
  /** Fewest of this bucket in any tested acceptable completion. */
  minCount: number;
  /** How many the best completion uses. */
  bestCount: number;
  /** Most of this bucket in any tested acceptable completion. */
  maxCount: number;
  minWeight: number;
  maxWeight: number;
}>;

export type CompoCompletionScenario = Readonly<{
  kind: "confirmed_only" | "with_returners";
  basis: CompoCompletionBasis;
  recruitCount: number;
  /** Best first; the rest are acceptable alternatives with a different bucket mix. */
  plans: readonly CompoCompletionPlan[];
  priorities: readonly CompoCompletionPriority[];
}>;

/** The weight the plan used for one current member, and where it came from. */
export type CompoCompletionMemberWeight = Readonly<{
  playerTag: string;
  weight: number;
  source: "evidence" | "fallback" | "assumed";
}>;

/** One account of a recommended replacement plan, with the whole roster re-simulated after it. */
export type CompoCompletionReplacementStep = CompoCompletionReplacement &
  Readonly<{
    removeBucket: string;
    /** The roster with this step and every step before it applied together. */
    similarCount: number;
    similarShare: number;
    referenceCount: number;
    totalWeight: number;
  }>;

/** One swap for a full roster that raises its score. */
export type CompoCompletionReplacement = Readonly<{
  removePlayerTag: string;
  removeWeight: number;
  removeWeightSource: "evidence" | "fallback" | "assumed";
  addBucket: string;
  addWeight: number;
  score: number;
  similarCountDelta: number;
  proportionalGain: number;
}>;

export type CompoCompletionFacts = Readonly<{
  membership: CompoCompletionMembership;
  memberCount: number;
  /** Null when the member list is not proven current. */
  vacancyCount: number | null;
  unknownWeightPlayerTags: readonly string[];
  /** Tags whose plan weight is a what-if value rather than evidence. */
  assumedWeightPlayerTags: readonly string[];
  /** Tags whose plan weight is a lower-confidence fallback. */
  fallbackWeightPlayerTags: readonly string[];
  returnerPlayerTags: readonly string[];
  /** Returners left out of the scenario because their weight is unknown or unsupported. */
  unusableReturnerPlayerTags: readonly string[];
}>;

export type CompoCompletionResult = Readonly<
  {
    policyVersion: string;
    reference: CompoReferenceProvenance;
    facts: CompoCompletionFacts;
    /**
     * Factual score of the roster as it is now; UNKNOWN while it has vacancies or unknown weights. Null when membership
     * is unproven or the reference is expired.
     */
    current: CompoRosterScore | null;
  } & (
    | {
        status: "PLANNED";
        /** Whether the members' plan weights are all evidence. */
        basis: CompoCompletionBasis;
        /** Every member's plan weight, heaviest first, for a caller that simulates its own changes. */
        memberWeights: readonly CompoCompletionMemberWeight[];
        /**
         * Hypothetical score of a full roster with its plan weights, which `replacements` are measured against; null
         * while there are vacancies.
         */
        replacementBaseline: CompoRosterScore | null;
        /** Empty when the roster is full. */
        scenarios: readonly CompoCompletionScenario[];
        /** Only for a full roster: vacancies are always filled before anyone is replaced. */
        replacements: readonly CompoCompletionReplacement[];
        /** The swaps worth making together, in order; empty when none adds enough. Only for a full roster. */
        replacementSteps: readonly CompoCompletionReplacementStep[];
      }
    | { status: "UNKNOWN"; reason: CompoCompletionUnknownReason }
  )
>;

export type CompoRosterCompletionPlanner = Readonly<{
  /** `omitReplacements`: for a caller that simulates its own swaps of a full roster (#2163). */
  plan(input: CompoCompletionInput, options?: Readonly<{ omitReplacements?: boolean }>): CompoCompletionResult;
  /** The same plan in bounded steps, for a caller that must yield while it is computed. */
  planSteps(
    input: CompoCompletionInput,
    options?: Readonly<{ omitReplacements?: boolean }>,
  ): Generator<void, CompoCompletionResult>;
  /** The planner's scorer for one excluded clan, so a caller's own simulations share its evidence and memo. */
  scorerFor(excludeClanTag: string | null | undefined): CompoRosterScorer;
}>;

type Member = Readonly<{ playerTag: string; weight: number }>;
type WeightSource = CompoCompletionReplacement["removeWeightSource"];
type Candidate = { recruitWeights: number[]; returners: Member[] };

const identity = (playerTag: unknown): string =>
  typeof playerTag === "string" ? playerTag.trim().toUpperCase().replace(/^#/, "") : "";
const heaviestFirst = (left: number, right: number): number => right - left;
const byWeight = (left: Member, right: Member): number =>
  right.weight - left.weight || identity(left.playerTag).localeCompare(identity(right.playerTag));

/**
 * Purpose: pair every value of the shorter heaviest-first list with a distinct value of the longer one, in order, at the
 * least total weight difference. Returns the chosen indexes of the longer list.
 */
function matchByRank(shorter: readonly number[], longer: readonly number[]): number[] {
  const width = longer.length - shorter.length;
  // cost[offset] is the best total so far when the latest value sits at index row + offset. Updated in place: a row
  // only reads offsets it has not overwritten yet, through the running minimum.
  const cost = new Array<number>(width + 1).fill(0);
  const from = new Int32Array(shorter.length * (width + 1));
  for (let row = 0; row < shorter.length; row += 1) {
    let best = 0;
    let bestCost = cost[0]!;
    for (let offset = 0; offset <= width; offset += 1) {
      const previous = cost[offset]!;
      if (previous < bestCost) {
        best = offset;
        bestCost = previous;
      }
      cost[offset] = bestCost + Math.abs(shorter[row]! - longer[row + offset]!);
      from[row * (width + 1) + offset] = best;
    }
  }
  let offset = 0;
  for (let index = 1; index <= width; index += 1) if (cost[index]! < cost[offset]!) offset = index;
  const indexes = new Array<number>(shorter.length);
  for (let row = shorter.length - 1; row >= 0; row -= 1) {
    indexes[row] = row + offset;
    offset = from[row * (width + 1) + offset]!;
  }
  return indexes;
}

function without(values: readonly number[], indexes: readonly number[]): number[] {
  const used = new Set(indexes);
  return values.filter((_, index) => !used.has(index));
}

/** Purpose: the weights and returners one reference roster suggests for the open slots. */
function seedCandidate(
  held: readonly number[],
  returners: readonly Member[],
  reference: readonly number[],
): Candidate {
  const open = without(reference, matchByRank(held, reference));
  const returnerWeights = returners.map((member) => member.weight);
  if (returners.length <= open.length) {
    return { recruitWeights: without(open, matchByRank(returnerWeights, open)), returners: [...returners] };
  }
  // More returners than open slots: keep the ones closest to what this roster needs, never exceeding capacity.
  return { recruitWeights: [], returners: matchByRank(open, returnerWeights).map((index) => returners[index]!) };
}

/** Purpose: the median real weight at each rank, the shape of a typical roster. */
function typicalRoster(references: readonly (readonly number[])[]): number[] {
  return Array.from({ length: COMPO_ROSTER_SIZE }, (_, rank) => {
    const weights = references.map((reference) => reference[rank]!).sort(heaviestFirst);
    // Both middle values, so an even population does not lean toward the lighter one.
    return (weights[Math.floor((weights.length - 1) / 2)]! + weights[Math.floor(weights.length / 2)]!) / 2;
  });
}

/**
 * Purpose: how far a whole roster is from the typical one. It separates completions the score cannot, which differ only
 * outside the compared ranks, by resemblance to real rosters rather than by being lighter or heavier.
 */
function atypicality(weights: readonly number[], typical: readonly number[]): number {
  return [...weights].sort(heaviestFirst).reduce((total, weight, rank) => total + Math.abs(weight - typical[rank]!), 0);
}

/** Purpose: last resort between equally typical rosters; the one without the lighter low end comes first. */
function compareLightestFirst(left: readonly number[], right: readonly number[]): number {
  for (let index = left.length - 1; index >= 0; index -= 1) {
    if (left[index] !== right[index]) return right[index]! - left[index]!;
  }
  return 0;
}

function groupRecruits(weights: readonly number[], scheme: CompoWeightScheme): CompoCompletionRecruit[] {
  return scheme.bands.flatMap((band) => {
    const inBand = weights.filter((weight) => classifyCompoWeight(scheme, weight) === band.bucket);
    return inBand.length === 0
      ? []
      : [{ bucket: band.bucket, count: inBand.length, minWeight: Math.min(...inBand), maxWeight: Math.max(...inBand) }];
  });
}

function prioritize(
  plans: readonly CompoCompletionPlan[],
  scheme: CompoWeightScheme,
): CompoCompletionPriority[] {
  return scheme.bands
    .flatMap((band, order) => {
      const entries = plans.map((plan) => plan.recruits.find((recruit) => recruit.bucket === band.bucket));
      const present = entries.filter((entry): entry is CompoCompletionRecruit => Boolean(entry));
      if (present.length === 0) return [];
      return [{
        order,
        priority: {
          bucket: band.bucket,
          minCount: Math.min(...entries.map((entry) => entry?.count ?? 0)),
          bestCount: entries[0]?.count ?? 0,
          maxCount: Math.max(...present.map((entry) => entry.count)),
          minWeight: Math.min(...present.map((entry) => entry.minWeight)),
          maxWeight: Math.max(...present.map((entry) => entry.maxWeight)),
        },
      }];
    })
    .sort(
      (left, right) =>
        right.priority.minCount - left.priority.minCount ||
        right.priority.bestCount - left.priority.bestCount ||
        left.order - right.order,
    )
    .map((entry) => entry.priority);
}

/** Reference rosters processed between the points where a caller may yield. */
const REFERENCES_PER_STEP = 10;

function* planScenario(input: {
  kind: CompoCompletionScenario["kind"];
  basis: CompoCompletionBasis;
  typical: readonly number[];
  scorer: CompoRosterScorer;
  scheme: CompoWeightScheme;
  held: readonly Member[];
  returners: readonly Member[];
  references: readonly (readonly number[])[];
}): Generator<void, CompoCompletionScenario> {
  const held = input.held.map((member) => member.weight);
  const seen = new Set<string>();
  const scored: { key: string; distance: number; plan: CompoCompletionPlan }[] = [];
  let processed = 0;
  for (const reference of input.references) {
    processed += 1;
    if (processed % REFERENCES_PER_STEP === 0) yield;
    const candidate = seedCandidate(held, input.returners, reference);
    const returnerPlayerTags = candidate.returners.map((member) => member.playerTag);
    const key = `${candidate.recruitWeights.join(",")}|${returnerPlayerTags.join(",")}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const result = input.scorer.evaluate([
      ...input.held,
      ...candidate.returners,
      ...candidate.recruitWeights.map((weight, index) => ({ playerTag: `#RECRUIT-${index}`, weight })),
    ]);
    if (result.status !== "SCORED") continue;
    scored.push({
      key,
      distance: atypicality(
        [...held, ...candidate.returners.map((member) => member.weight), ...candidate.recruitWeights],
        input.typical,
      ),
      plan: {
        score: result.score,
        similarCount: result.similarCount,
        similarShare: result.similarShare,
        referenceCount: result.referenceCount,
        totalWeight: result.context.totalWeight,
        recruits: groupRecruits(candidate.recruitWeights, input.scheme),
        recruitWeights: candidate.recruitWeights,
        returnerPlayerTags,
      },
    });
  }
  // Equal scores are common when only accounts outside the compared ranks differ: prefer the more typical roster.
  scored.sort(
    (left, right) =>
      right.plan.score - left.plan.score ||
      left.distance - right.distance ||
      compareLightestFirst(left.plan.recruitWeights, right.plan.recruitWeights) ||
      left.key.localeCompare(right.key),
  );
  const floor = (scored[0]?.plan.score ?? 0) * COMPO_COMPLETION_POLICY.acceptableScoreRatio;
  const acceptable = scored.map((entry) => entry.plan).filter((plan) => plan.score >= floor);
  const mixes = new Set<string>();
  const plans = acceptable.filter((plan) => {
    const mix = plan.recruits.map((recruit) => `${recruit.bucket}:${recruit.count}`).join(",");
    if (mixes.has(mix) || mixes.size > COMPO_COMPLETION_POLICY.maxAlternatives) return false;
    mixes.add(mix);
    return true;
  });
  return {
    kind: input.kind,
    basis: input.basis,
    recruitCount: plans[0]?.recruitWeights.length ?? 0,
    plans,
    priorities: prioritize(acceptable, input.scheme),
  };
}

/** Purpose: the typical real weight of each bucket, used as the incoming account of a simulated swap. */
export function compoTypicalBucketWeights(references: readonly (readonly number[])[], scheme: CompoWeightScheme): number[] {
  const all = references.flat().sort(heaviestFirst);
  return scheme.bands.flatMap((band) => {
    const inBand = all.filter((weight) => classifyCompoWeight(scheme, weight) === band.bucket);
    return inBand.length === 0 ? [] : [inBand[Math.floor(inBand.length / 2)]!];
  });
}

type ReplacementInput = {
  scorer: CompoRosterScorer;
  scheme: CompoWeightScheme;
  members: readonly Member[];
  incoming: readonly number[];
  typical: readonly number[];
  sourceOf: (playerTag: string) => WeightSource;
};

/** Every one-account change of a full roster, best first. */
function rankSwaps(input: ReplacementInput, members: readonly Member[], removable: readonly Member[]) {
  const roster = input.scorer.forRoster(members);
  // Members of equal weight are interchangeable to the score, so each weight is simulated once.
  const outgoing = [...new Map(removable.map((member) => [member.weight, member])).values()];
  const simulations = outgoing.flatMap((member) =>
    input.incoming
      .filter((weight) => weight !== member.weight)
      .map((weight) => ({
        // Ranking falls back to the key on equal gain, so the more typical resulting roster sorts first.
        // Doubled so a half-weight median still gives a whole number that sorts as text.
        key: `${String(
          2 *
            atypicality(
              members.map((other) => (other === member ? weight : other.weight)),
              input.typical,
            ),
        ).padStart(10, "0")}:${identity(member.playerTag)}:${String(1_000_000 - weight)}`,
        member,
        weight,
        simulation: roster.simulate({
          removePlayerTags: [member.playerTag],
          add: [{ playerTag: "#REPLACEMENT", weight }],
        }),
      })),
  );
  return rankCompoRosterSimulations(simulations).flatMap((entry) => {
    const { after, proportionalGain, similarCountDelta } = entry.simulation;
    if (after.status !== "SCORED" || proportionalGain === null || proportionalGain <= 0) return [];
    return [{
      after,
      swap: {
        removePlayerTag: entry.member.playerTag,
        removeWeight: entry.member.weight,
        removeWeightSource: input.sourceOf(entry.member.playerTag),
        addBucket: classifyCompoWeight(input.scheme, entry.weight)!,
        addWeight: entry.weight,
        score: after.score,
        similarCountDelta: similarCountDelta!,
        proportionalGain,
      } satisfies CompoCompletionReplacement,
    }];
  });
}

/** Purpose: the best distinct single swaps: one per outgoing and incoming weight bucket. */
function planReplacements(input: ReplacementInput): CompoCompletionReplacement[] {
  const removed = new Set<string>();
  const pairs = new Set<string>();
  const replacements: CompoCompletionReplacement[] = [];
  for (const { swap } of rankSwaps(input, input.members, input.members)) {
    const pair = `${classifyCompoWeight(input.scheme, swap.removeWeight)}>${swap.addBucket}`;
    if (removed.has(swap.removePlayerTag) || pairs.has(pair)) continue;
    removed.add(swap.removePlayerTag);
    pairs.add(pair);
    replacements.push(swap);
    if (replacements.length === COMPO_COMPLETION_POLICY.maxReplacements) break;
  }
  return replacements;
}

/**
 * Purpose: swaps worth making together. Each step is chosen on the roster the earlier steps already changed, so every
 * figure belongs to the combined roster and no independent gains are ever added up.
 */
function planReplacementSteps(input: ReplacementInput): CompoCompletionReplacementStep[] {
  const steps: CompoCompletionReplacementStep[] = [];
  let members = [...input.members];
  let current = input.scorer.evaluate(members);
  while (steps.length < COMPO_COMPLETION_POLICY.maxReplacementSteps && current.status === "SCORED") {
    if (current.similarShare >= COMPO_COMPLETION_POLICY.sufficientSimilarShare) break;
    const needed = Math.max(1, Math.ceil(current.referenceCount * COMPO_COMPLETION_POLICY.minStepSimilarShareGain));
    // An account a step has just added is never swapped out again.
    const removable = members.filter((member) => input.members.includes(member));
    const best = rankSwaps(input, members, removable).find(({ swap }) => swap.similarCountDelta >= needed);
    if (!best) break;
    members = members.map((member) =>
      member.playerTag === best.swap.removePlayerTag
        ? { playerTag: `#SWAP-${steps.length}`, weight: best.swap.addWeight }
        : member,
    );
    current = best.after;
    steps.push({
      ...best.swap,
      removeBucket: classifyCompoWeight(input.scheme, best.swap.removeWeight)!,
      similarCount: best.after.similarCount,
      similarShare: best.after.similarShare,
      referenceCount: best.after.referenceCount,
      totalWeight: best.after.context.totalWeight,
    });
  }
  return steps;
}

/** Purpose: weights keyed by canonical tag; two spellings of one tag with different values are a conflict. */
function normalizeWeightKeys(weights: Readonly<Record<string, number>> | undefined): {
  weights: Map<string, number>;
  conflicting: boolean;
} {
  const normalized = new Map<string, number>();
  let conflicting = false;
  for (const [tag, weight] of Object.entries(weights ?? {})) {
    const key = identity(tag);
    if (normalized.has(key) && !Object.is(normalized.get(key), weight)) conflicting = true;
    normalized.set(key, weight);
  }
  return { weights: normalized, conflicting };
}

/**
 * Purpose: a planner bound to one loaded reference population, so every clan, scenario and recomputation of a request
 * uses the same evidence. Plans are derived from the input alone, so recovery is followed by planning again.
 */
export function createCompoRosterCompletionPlanner(
  population: CompoReferencePopulation,
  options: { policy?: CompoRosterScoringPolicy; scheme?: CompoWeightScheme } = {},
): CompoRosterCompletionPlanner {
  const scheme = options.scheme ?? ACTIVE_COMPO_WEIGHT_SCHEME;
  // Per excluded clan and for this planner only: the same evidence is not prepared again for every plan.
  const scorers = new Map<string, CompoRosterScorer>();
  const cohorts = new Map<string, { references: number[][]; typical: number[] }>();
  const scorerFor = (excludeClanTag: string | null | undefined): CompoRosterScorer => {
    const excluded = identity(excludeClanTag);
    let scorer = scorers.get(excluded);
    if (!scorer) {
      scorer = createCompoRosterScorer(population, { ...options, scheme, excludeClanTag: excluded });
      scorers.set(excluded, scorer);
    }
    return scorer;
  };
  const cohortFor = (excluded: string) => {
    let cohort = cohorts.get(excluded);
    if (!cohort) {
      const references = population.rosters
        .filter((roster) => identity(roster.clanTag) !== excluded)
        .map((roster) => ({ clanTag: identity(roster.clanTag), weights: [...roster.weights].sort(heaviestFirst) }))
        .sort((left, right) => left.clanTag.localeCompare(right.clanTag))
        .map((roster) => roster.weights);
      cohort = { references, typical: typicalRoster(references) };
      cohorts.set(excluded, cohort);
    }
    return cohort;
  };

  function* planSteps(
    input: CompoCompletionInput,
    planOptions: Readonly<{ omitReplacements?: boolean }> = {},
  ): Generator<void, CompoCompletionResult> {
    const excluded = identity(input.clanTag);
    const scorer = scorerFor(excluded);
    const supported = (weight: number | null | undefined): weight is number =>
      typeof weight === "number" && weight > 0 && classifyCompoWeight(scheme, weight) !== null;

    const members = [...input.members];
    const memberTags = members.map((member) => identity(member.playerTag));
    const memberSet = new Set(memberTags);
    const assumptions = normalizeWeightKeys(input.assumedWeights);
    const fallbacks = normalizeWeightKeys(input.fallbackWeights);
    const assumed = assumptions.weights;
    const known = (weight: number | null | undefined): boolean => typeof weight === "number" && weight > 0;
    const sourceOf = (member: CompoScoringMember): WeightSource => {
      const tag = identity(member.playerTag);
      if (assumed.has(tag)) return "assumed";
      return !known(member.weight) && fallbacks.weights.has(tag) ? "fallback" : "evidence";
    };
    const planWeight = (member: CompoScoringMember): number | null => {
      const source = sourceOf(member);
      if (source === "evidence") return member.weight;
      return (source === "assumed" ? assumed : fallbacks.weights).get(identity(member.playerTag))!;
    };
    const basisOf = (entries: readonly CompoScoringMember[]): CompoCompletionBasis =>
      entries.every((member) => sourceOf(member) === "evidence") ? "evidence" : "conditional";
    const returners = (input.returners ?? []).filter((member) => !memberSet.has(identity(member.playerTag)));
    const returnerTags = returners.map((member) => identity(member.playerTag));
    const usableReturners = returners
      .flatMap((member) => {
        const weight = planWeight(member);
        return supported(weight) ? [{ playerTag: member.playerTag, weight }] : [];
      })
      .sort(byWeight);
    const usableReturnerTags = new Set(usableReturners.map((member) => identity(member.playerTag)));

    const confirmed = input.membership === "confirmed";
    const facts: CompoCompletionFacts = {
      membership: input.membership,
      memberCount: members.length,
      vacancyCount: confirmed ? Math.max(0, COMPO_ROSTER_SIZE - members.length) : null,
      unknownWeightPlayerTags: members
        .filter((member) => member.weight === null || member.weight <= 0)
        .map((member) => member.playerTag),
      assumedWeightPlayerTags: [...members, ...returners]
        .filter((member) => sourceOf(member) === "assumed")
        .map((member) => member.playerTag),
      fallbackWeightPlayerTags: [...members, ...returners]
        .filter((member) => sourceOf(member) === "fallback")
        .map((member) => member.playerTag),
      returnerPlayerTags: returners.map((member) => member.playerTag),
      unusableReturnerPlayerTags: returners
        .filter((member) => !usableReturnerTags.has(identity(member.playerTag)))
        .map((member) => member.playerTag),
    };
    const base = {
      policyVersion: COMPO_COMPLETION_POLICY.policyVersion,
      reference: population.provenance,
      facts,
      current: confirmed && !population.provenance.expired ? scorer.evaluate(members) : null,
    };
    const unknown = (reason: CompoCompletionUnknownReason): CompoCompletionResult => ({
      ...base,
      status: "UNKNOWN",
      reason,
    });

    // An empty roster reports only problems of the reference itself.
    const probe = scorer.evaluate([]);
    if (probe.status === "UNKNOWN" && probe.reason !== "roster_incomplete") {
      return unknown(probe.reason as CompoCompletionUnknownReason);
    }
    if (population.provenance.expired) return unknown("reference_expired");
    if (!confirmed) return unknown("membership_unconfirmed");
    if ([...memberTags, ...returnerTags].some((tag) => !tag)) return unknown("invalid_player_identity");
    if (memberSet.size !== members.length || new Set(returnerTags).size !== returners.length) {
      return unknown("duplicate_player");
    }
    if (members.length > COMPO_ROSTER_SIZE) return unknown("roster_over_capacity");
    if (assumptions.conflicting || fallbacks.conflicting) return unknown("conflicting_weight_keys");
    if (members.some((member) => !known(planWeight(member)))) return unknown("unknown_weight");
    if (members.some((member) => !supported(planWeight(member)))) return unknown("unsupported_weight");

    const held = members
      .map((member) => ({ playerTag: member.playerTag, weight: planWeight(member)! }))
      .sort(byWeight);
    const { references, typical } = cohortFor(excluded);

    const basis = basisOf(members);
    const sources = new Map(members.map((member) => [member.playerTag, sourceOf(member)]));
    const memberWeights = held.map((member) => ({ ...member, source: sources.get(member.playerTag)! }));
    if (held.length === COMPO_ROSTER_SIZE) {
      const swapInput: ReplacementInput = {
        scorer,
        scheme,
        members: held,
        incoming: compoTypicalBucketWeights(references, scheme),
        typical,
        sourceOf: (playerTag) => sources.get(playerTag)!,
      };
      return {
        ...base,
        status: "PLANNED",
        basis,
        memberWeights,
        replacementBaseline: scorer.evaluate(held),
        scenarios: [],
        replacements: planOptions.omitReplacements ? [] : planReplacements(swapInput),
        replacementSteps: planOptions.omitReplacements ? [] : planReplacementSteps(swapInput),
      };
    }
    const shared = { scorer, scheme, held, references, typical };
    return {
      ...base,
      status: "PLANNED",
      basis,
      memberWeights,
      replacementBaseline: null,
      scenarios: [
        yield* planScenario({ ...shared, kind: "confirmed_only", basis, returners: [] }),
        ...(usableReturners.length > 0
          ? [yield* planScenario({
              ...shared,
              kind: "with_returners",
              basis: basisOf([
                ...members,
                ...returners.filter((member) => usableReturnerTags.has(identity(member.playerTag))),
              ]),
              returners: usableReturners,
            })]
          : []),
      ],
      replacements: [],
      replacementSteps: [],
    };
  }

  return {
    plan(input, planOptions) {
      const steps = planSteps(input, planOptions);
      let step = steps.next();
      while (!step.done) step = steps.next();
      return step.value;
    },
    planSteps,
    scorerFor,
  };
}
