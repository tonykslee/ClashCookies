/**
 * Purpose: a bounded search for the recruits and replacements that move a roster into a chosen total-weight band
 * (#2162). Pure. Every candidate is a whole 50-account roster scored by the shared scorer; there is no penalty model.
 * The search is greedy, so "not reached" means no tested plan did, not that none exists.
 */
import { COMPO_ROSTER_SIZE, type CompoReferenceBand, type CompoRosterScore, type CompoRosterScorer } from "./compoRosterScoring";

export const COMPO_TARGET_PLAN_LIMITS = Object.freeze({
  maxReplacements: 8,
  maxRecruitSteps: 16,
  maxStartingPlans: 4,
});

export type CompoTargetMember = Readonly<{ playerTag: string; weight: number }>;

export type CompoTargetBandPlan = Readonly<
  | {
      status: "REACHED";
      /** Current members to swap out, each for one incoming account. */
      replacements: ReadonlyArray<Readonly<{ removePlayerTag: string; removeWeight: number; addWeight: number }>>;
      /** Accounts added to open slots. */
      recruitWeights: readonly number[];
      /** The resulting roster. */
      weights: readonly number[];
      totalWeight: number;
      similarCount: number;
      similarShare: number;
      referenceCount: number;
      score: number;
    }
  | { status: "UNREACHABLE"; closestTotalWeight: number }
>;

/** A slot of the simulated roster; `member` is null for an open slot being recruited. */
type Slot = { member: CompoTargetMember | null; weight: number };
type Scored = Extract<CompoRosterScore, { status: "SCORED" }>;

const total = (slots: readonly Slot[]): number => slots.reduce((sum, slot) => sum + slot.weight, 0);
const gap = (weight: number, band: CompoReferenceBand): number =>
  Math.max(0, band.weightMinInclusive - weight, weight - band.weightMaxInclusive);
const changed = (slot: Slot): boolean => slot.member !== null && slot.weight !== slot.member.weight;

function score(scorer: CompoRosterScorer, slots: readonly Slot[]): Scored | null {
  const result = scorer.evaluate(slots.map((slot, index) => ({ playerTag: `#T${index}`, weight: slot.weight })));
  return result.status === "SCORED" ? result : null;
}

/** Every roster one account away, skipping slots that are interchangeable. */
function neighbours(slots: readonly Slot[], incoming: readonly number[], swapsAllowed: boolean): Slot[][] {
  const replaced = slots.filter(changed).length;
  const seen = new Set<string>();
  const results: Slot[][] = [];
  slots.forEach((slot, index) => {
    if (slot.member !== null) {
      // A member is swapped out once, and only within the replacement limit.
      if (!swapsAllowed || (!changed(slot) && replaced >= COMPO_TARGET_PLAN_LIMITS.maxReplacements)) return;
    }
    const kind = `${slot.member === null ? "open" : changed(slot) ? "new" : "held"}:${slot.weight}`;
    if (seen.has(kind)) return;
    seen.add(kind);
    for (const weight of incoming) {
      if (weight === slot.weight) continue;
      results.push(slots.map((other, at) => (at === index ? { member: other.member, weight } : other)));
    }
  });
  return results;
}

function best(scorer: CompoRosterScorer, candidates: readonly Slot[][]): { slots: Slot[]; result: Scored } | null {
  let chosen: { slots: Slot[]; result: Scored; replaced: number } | null = null;
  for (const slots of candidates) {
    const result = score(scorer, slots);
    if (!result) continue;
    const replaced = slots.filter(changed).length;
    if (!chosen || result.score > chosen.result.score || (result.score === chosen.result.score && replaced < chosen.replaced)) {
      chosen = { slots, result, replaced };
    }
  }
  return chosen;
}

/** Purpose: walk one starting roster into the band, choosing the best-scoring move that still gets there in time. */
function* search(input: {
  scorer: CompoRosterScorer;
  band: CompoReferenceBand;
  incoming: readonly number[];
  start: Slot[];
  swapsAllowed: boolean;
}): Generator<void, { reached: { slots: Slot[]; result: Scored } | null; closest: number }> {
  const steps = input.swapsAllowed ? COMPO_TARGET_PLAN_LIMITS.maxReplacements : COMPO_TARGET_PLAN_LIMITS.maxRecruitSteps;
  let slots = input.start;
  for (let step = 0; step < steps && gap(total(slots), input.band) > 0; step += 1) {
    yield;
    const remaining = gap(total(slots), input.band);
    const closer = neighbours(slots, input.incoming, input.swapsAllowed).filter(
      (candidate) => gap(total(candidate), input.band) < remaining,
    );
    if (closer.length === 0) break;
    const arriving = closer.filter((candidate) => gap(total(candidate), input.band) === 0);
    const largest = Math.max(...closer.map((candidate) => remaining - gap(total(candidate), input.band)));
    const needed = Math.min(largest, remaining / (steps - step));
    const next = best(
      input.scorer,
      arriving.length > 0 ? arriving : closer.filter((candidate) => remaining - gap(total(candidate), input.band) >= needed),
    );
    if (!next) break;
    slots = next.slots;
  }
  if (gap(total(slots), input.band) > 0) return { reached: null, closest: total(slots) };

  let current = { slots, result: score(input.scorer, slots) };
  if (!current.result) return { reached: null, closest: total(slots) };
  // Improve within the band without swapping out anyone the walk kept.
  for (let round = 0; round < 3; round += 1) {
    yield;
    const better = best(
      input.scorer,
      neighbours(current.slots, input.incoming, input.swapsAllowed).filter(
        (candidate) =>
          gap(total(candidate), input.band) === 0 &&
          candidate.filter(changed).length <= current.slots.filter(changed).length,
      ),
    );
    if (!better || better.result.score <= current.result!.score) break;
    current = better;
  }
  return { reached: { slots: current.slots, result: current.result! }, closest: total(current.slots) };
}

/**
 * Purpose: recruits alone first, so no member is replaced when filling the open slots can reach the band; replacements
 * only when it cannot.
 */
export function* planCompoTargetBandSteps(input: {
  scorer: CompoRosterScorer;
  band: CompoReferenceBand;
  /** Typical real weight of each bucket: the accounts a plan can bring in. */
  incoming: readonly number[];
  members: readonly CompoTargetMember[];
  /** Best completions of an incomplete roster, one weight per open slot; empty for a full roster. */
  startingRecruits: ReadonlyArray<readonly number[]>;
}): Generator<void, CompoTargetBandPlan> {
  const held = input.members.map((member) => ({ member, weight: member.weight }));
  const open = COMPO_ROSTER_SIZE - held.length;
  const starts: Slot[][] = (open === 0 ? [[]] : input.startingRecruits.slice(0, COMPO_TARGET_PLAN_LIMITS.maxStartingPlans))
    .filter((weights) => weights.length === open)
    .map((weights) => [...held, ...weights.map((weight) => ({ member: null, weight }))]);
  let closest: number | null = null;

  for (const swapsAllowed of open === 0 ? [true] : [false, true]) {
    let chosen: { slots: Slot[]; result: Scored } | null = null;
    for (const start of starts) {
      const outcome = yield* search({ ...input, start, swapsAllowed });
      if (closest === null || gap(outcome.closest, input.band) < gap(closest, input.band)) closest = outcome.closest;
      if (outcome.reached && (!chosen || outcome.reached.result.score > chosen.result.score)) chosen = outcome.reached;
    }
    if (!chosen) continue;
    const { slots, result } = chosen;
    return {
      status: "REACHED",
      replacements: slots.filter(changed).map((slot) => ({
        removePlayerTag: slot.member!.playerTag,
        removeWeight: slot.member!.weight,
        addWeight: slot.weight,
      })),
      recruitWeights: slots.filter((slot) => slot.member === null).map((slot) => slot.weight),
      weights: slots.map((slot) => slot.weight),
      totalWeight: result.context.totalWeight,
      similarCount: result.similarCount,
      similarShare: result.similarShare,
      referenceCount: result.referenceCount,
      score: result.score,
    };
  }
  return { status: "UNREACHABLE", closestTotalWeight: closest ?? total(held) };
}
