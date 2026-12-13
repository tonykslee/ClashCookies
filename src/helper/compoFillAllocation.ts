/**
 * Purpose: allocate guild-designated filler accounts to confirmed vacancies (#2164). Pure: it takes plain roster facts
 * and a loaded reference population, never reads the database, never moves anything and owns no score of its own.
 *
 * Priorities, in order: complete clans to 50 (fewest open slots first, so the most clans reach 50), then composition,
 * then as few transfers as possible. The strategy is bounded and deterministic, not exhaustive:
 * 1. a filler only joins a clan that keeps the largest possible number of clans able to reach 50;
 * 2. fillers are assigned one at a time, the best fit first and, among equal fits, the one with fewest alternatives;
 * 3. a bounded pass exchanges assigned and unused fillers while that raises the recomputed scores;
 * 4. a tracked clan's account moves only together with a backfill, and only when the pair is a clear net gain.
 *
 * Projections only choose what to try: an exchange, a pair or a retargeted pair is kept only when the recomputed
 * completion plans confirm it.
 *
 * A clan is never moved into unless its roster is proven current and can be scored. Uncertain weights may fill a proven
 * vacancy, labelled conditional, but never justify taking an account out of a clan.
 */
import {
  COMPO_COMPLETION_POLICY,
  createCompoRosterCompletionPlanner,
  type CompoCompletionInput,
  type CompoCompletionMembership,
  type CompoCompletionPriority,
  type CompoCompletionRecruit,
  type CompoCompletionResult,
  type CompoCompletionUnknownReason,
  type CompoRosterCompletionPlanner,
} from "./compoRosterCompletion";
import {
  COMPO_ROSTER_SIZE,
  type CompoReferencePopulation,
  type CompoRosterScorer,
} from "./compoRosterScoring";
import { ACTIVE_COMPO_WEIGHT_SCHEME, classifyCompoWeight, type CompoWeightScheme } from "./compoWeightScheme";

export const COMPO_FILL_POLICY = Object.freeze({
  policyVersion: "fill-v1-provisional",
  /** Smallest summed relative gain that justifies moving a tracked account and backfilling it. Not owner-approved. */
  minTransferGain: 0.01,
  maxExchangePasses: 2,
  /** Candidate pairs recomputed per transfer step before the step is given up. */
  maxTransferValidations: 5,
});

/** Longest the allocation should run before letting other work in. */
export const COMPO_FILL_SLICE_MS = 20;

/** Purpose: a pause that only yields to the event loop once a time slice is used, so frequent calls stay cheap. */
export function createCompoFillPause(sliceMs: number = COMPO_FILL_SLICE_MS): () => Promise<void> {
  let resumedAt = performance.now();
  return async () => {
    if (performance.now() - resumedAt < sliceMs) return;
    await new Promise<void>((resolve) => setImmediate(resolve));
    resumedAt = performance.now();
  };
}

/** A smaller gain is floating-point noise between equivalent rosters. */
const MIN_GAIN = 1e-9;

export type CompoFillWeightBasis = "evidence" | "fallback";

export type CompoFillClanInput = Readonly<{
  clanTag: string;
  clanName: string;
  shortName: string | null;
  completion: CompoCompletionInput;
  /** Hypothetical CWL returners. Reported beside the plan, never counted as members. */
  returnerPlayerTags?: readonly string[];
  /** Absent home members with unknown whereabouts; null when returners could not be looked up. */
  unverifiedAbsentees?: number | null;
  /** `ok` with no returners means none were detected; `failed` means unknown. Absent when not looked up. */
  returnerLookup?: CompoFillReturnerLookup;
}>;

export type CompoFillReturnerLookup = "ok" | "failed";

export type CompoFillerInput = Readonly<{
  playerTag: string;
  playerName: string;
  weight: number | null;
  weightBasis: CompoFillWeightBasis;
  clanState: "known" | "no_clan" | "unknown";
  clanTag: string | null;
  clanName: string | null;
}>;

export type CompoFillExclusionReason =
  | "missing_weight"
  | "unsupported_weight"
  | "duplicate_account"
  | "conflicting_records";

export type CompoFillUnavailableReason =
  | "membership_unknown"
  | "membership_inconsistent"
  | "source_roster_unconfirmed"
  | "weight_evidence_mismatch"
  | "source_not_comparable"
  | "fallback_weight_no_transfer"
  | "transfer_needs_backfill"
  | "transfer_not_beneficial";

export type CompoFillMove = Readonly<{
  sequence: number;
  playerTag: string;
  playerName: string;
  weight: number;
  weightBasis: CompoFillWeightBasis;
  destinationClanTag: string;
  /** The tracked clan the account leaves; null when it comes from outside every tracked clan. */
  sourceClanTag: string | null;
  /** Set on both halves of a coordinated pair; the transfer is always executed before its backfill. */
  coordination: Readonly<{ role: "transfer" | "backfill"; partnerSequence: number }> | null;
}>;

export type CompoFillClanReason = CompoCompletionUnknownReason | "reference_unavailable" | "no_scorable_completion";

export type CompoFillClanResult = Readonly<{
  clanTag: string;
  clanName: string;
  shortName: string | null;
  membership: CompoCompletionMembership;
  memberCount: number;
  /** Null when the member list is not proven current. */
  vacancyCount: number | null;
  plannedMemberCount: number;
  remainingSlots: number | null;
  /** Set when no move into or out of this clan could be compared. */
  notComparableReason: CompoFillClanReason | null;
  /** `conditional`: at least one weight used is a lower-confidence fallback. */
  basis: CompoFillWeightBasis | "conditional";
  /** Whether a current member's weight, before any move, is only a fallback; every fill of this clan then relies on it. */
  rosterUsesFallback: boolean;
  /** Best projected score before and after the planned moves; null when not comparable. */
  beforeScore: number | null;
  afterScore: number | null;
  /** Recruits of the best completion recomputed after the planned moves, with the ranges acceptable ones covered. */
  stillNeeded: readonly CompoCompletionRecruit[];
  returnerPlayerTags: readonly string[];
  unverifiedAbsentees: number | null;
  returnerLookup: CompoFillReturnerLookup | null;
  /** How many returners were found, including any this plan uses as fillers. */
  detectedReturnerCount: number;
}>;

export type CompoFillAllocation = Readonly<{
  policyVersion: string;
  clans: readonly CompoFillClanResult[];
  /** Execution order. */
  moves: readonly CompoFillMove[];
  unused: readonly CompoFillerInput[];
  unavailable: readonly (CompoFillerInput & { reason: CompoFillUnavailableReason })[];
  excluded: readonly (CompoFillerInput & { reason: CompoFillExclusionReason })[];
}>;

type Member = { playerTag: string; weight: number; basis: CompoFillWeightBasis };

type Filler = CompoFillerInput & { key: string; weight: number; sourceKey: string | null };

type ClanState = {
  input: CompoFillClanInput;
  key: string;
  order: string;
  vacancyCount: number | null;
  /** Null while the clan cannot be scored. */
  members: Member[] | null;
  reason: CompoFillClanReason | null;
  rosterUsesFallback: boolean;
  scorer: CompoRosterScorer | null;
  referenceCount: number;
  /** Open-slot weights of the acceptable completions of the current members; empty for a full roster. */
  templates: readonly (readonly number[])[];
  score: number;
  beforeScore: number | null;
  stillNeeded: CompoCompletionRecruit[];
  /** Projected score by changed weight, valid until the members change. */
  cache: Map<string, number | null>;
};

type Assignment = { filler: Filler; destination: ClanState };

type Pause = () => Promise<void>;

/** What a recomputed plan contributes to a clan; a function of its members' weights only, so it can be reused. */
type Adopted = Pick<ClanState, "reason" | "templates" | "score" | "referenceCount" | "stillNeeded"> & { failed: boolean };

/** One request's planner, its pause and the plans already computed. */
type Planning = { planner: CompoRosterCompletionPlanner; pause: Pause; adopted: Map<string, Adopted> };

async function runPlan(
  planning: Planning,
  input: CompoCompletionInput,
): Promise<CompoCompletionResult> {
  const steps = planning.planner.planSteps(input, { omitReplacements: true });
  let step = steps.next();
  while (!step.done) {
    await planning.pause();
    step = steps.next();
  }
  return step.value;
}

const bare = (tag: string | null | undefined): string => String(tag ?? "").trim().toUpperCase().replace(/^#/, "");

const compareFillers = (left: Filler, right: Filler): number =>
  Number(left.weightBasis !== "evidence") - Number(right.weightBasis !== "evidence") ||
  right.weight - left.weight ||
  left.playerName.localeCompare(right.playerName) ||
  left.key.localeCompare(right.key);

/** Fillers of one weight and authority are interchangeable to the score, so only the first is evaluated. */
function representatives(fillers: readonly Filler[]): Filler[] {
  const seen = new Set<string>();
  return [...fillers].sort(compareFillers).filter((filler) => {
    const key = `${filler.weight}|${filler.weightBasis}|${filler.sourceKey ?? ""}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** The template without its weight closest to the incoming one. */
function withoutClosest(template: readonly number[], weight: number): number[] {
  let closest = 0;
  for (let index = 1; index < template.length; index += 1) {
    if (Math.abs(template[index]! - weight) < Math.abs(template[closest]! - weight)) closest = index;
  }
  return template.filter((_, index) => index !== closest);
}

/** Purpose: the best projected score after adding and/or removing one weight; null when it cannot be scored. */
function project(clan: ClanState, remove: number | null, add: number | null): number | null {
  const key = `${remove ?? ""}>${add ?? ""}`;
  const cached = clan.cache.get(key);
  if (cached !== undefined) return cached;

  const weights = clan.members!.map((member) => member.weight);
  if (remove !== null) weights.splice(weights.indexOf(remove), 1);
  if (add !== null) weights.push(add);
  const open = COMPO_ROSTER_SIZE - weights.length;
  let best: number | null = null;
  if (open >= 0) {
    const rests = open === 0
      ? [[]]
      : clan.templates.map((template) => (template.length > open ? withoutClosest(template, add!) : template));
    for (const rest of rests) {
      if (rest.length !== open) continue;
      const result = clan.scorer!.evaluate(
        [...weights, ...rest].map((weight, index) => ({ playerTag: `#S${index}`, weight })),
      );
      if (result.status === "SCORED" && (best === null || result.score > best)) best = result.score;
    }
  }
  clan.cache.set(key, best);
  return best;
}

/** Purpose: the shared proportional gain, offset by one effective roster so a near-zero baseline cannot dominate. */
function gainOf(clan: ClanState, projected: number | null): number | null {
  if (projected === null) return null;
  return ((projected - clan.score) * clan.referenceCount) / (clan.score * clan.referenceCount + 1);
}

/** Purpose: recompute one clan from its current members, so later choices see the re-sorted roster and new plan. */
async function replan(planning: Planning, clan: ClanState): Promise<void> {
  const members = clan.members!;
  const key = `${clan.key}|${members.map((member) => `${member.weight}${member.basis[0]}`).sort().join(",")}`;
  const known = planning.adopted.get(key);
  if (known) {
    const { failed, ...values } = known;
    Object.assign(clan, values, { cache: new Map() }, failed ? { members: null } : {});
    return;
  }
  const result = await runPlan(
    planning,
    {
      clanTag: clan.input.clanTag,
      membership: "confirmed",
      members: members.map((member) => ({
        playerTag: member.playerTag,
        weight: member.basis === "evidence" ? member.weight : null,
      })),
      fallbackWeights: Object.fromEntries(
        members.filter((member) => member.basis === "fallback").map((member) => [member.playerTag, member.weight]),
      ),
    },
  );
  adopt(clan, result);
  const { reason, templates, score, referenceCount, stillNeeded } = clan;
  planning.adopted.set(key, { reason, templates, score, referenceCount, stillNeeded, failed: !clan.members });
}

function adopt(clan: ClanState, result: CompoCompletionResult): void {
  clan.cache = new Map();
  const fail = (reason: CompoFillClanReason) => {
    clan.members = null;
    clan.reason = reason;
  };
  if (result.status === "UNKNOWN") return fail(result.reason);
  const scenario = result.scenarios.find((entry) => entry.kind === "confirmed_only");
  if (scenario) {
    const [best] = scenario.plans;
    if (!best) return fail("no_scorable_completion");
    clan.templates = scenario.plans.map((plan) => plan.recruitWeights);
    clan.score = best.score;
    clan.referenceCount = best.referenceCount;
    clan.stillNeeded = best.recruits.map((recruit) => {
      const range: CompoCompletionPriority | undefined = scenario.priorities.find(
        (priority) => priority.bucket === recruit.bucket,
      );
      return range ? { ...recruit, minWeight: range.minWeight, maxWeight: range.maxWeight } : recruit;
    });
    return;
  }
  if (result.replacementBaseline?.status !== "SCORED") return fail("no_scorable_completion");
  clan.templates = [];
  clan.score = result.replacementBaseline.score;
  clan.referenceCount = result.replacementBaseline.referenceCount;
  clan.stillNeeded = [];
}

function swapMember(clan: ClanState, removeTag: string | null, add: Filler | null): void {
  clan.members = [
    ...clan.members!.filter((member) => member.playerTag !== removeTag),
    ...(add ? [{ playerTag: add.playerTag, weight: add.weight, basis: add.weightBasis }] : []),
  ];
  clan.cache = new Map();
}

async function buildClanState(input: CompoFillClanInput, planning: Planning | null): Promise<ClanState> {
  const { completion } = input;
  const confirmed = completion.membership === "confirmed";
  const clan: ClanState = {
    input,
    key: bare(input.clanTag),
    order: `${input.clanName}|${bare(input.clanTag)}`,
    vacancyCount: confirmed ? Math.max(0, COMPO_ROSTER_SIZE - completion.members.length) : null,
    members: null,
    reason: null,
    rosterUsesFallback: false,
    scorer: null,
    referenceCount: 0,
    templates: [],
    score: 0,
    beforeScore: null,
    stillNeeded: [],
    cache: new Map(),
  };
  if (!planning) {
    clan.reason = confirmed ? "reference_unavailable" : "membership_unconfirmed";
    return clan;
  }
  // The planner owns every rejection: stale or contradictory rosters, unknown or unsupported weights, duplicates.
  const probe = await runPlan(planning, completion);
  if (probe.status === "UNKNOWN") {
    clan.reason = probe.reason;
    return clan;
  }
  clan.members = probe.memberWeights.map((member) => ({
    playerTag: member.playerTag,
    weight: member.weight,
    basis: member.source === "evidence" ? "evidence" : "fallback",
  }));
  clan.rosterUsesFallback = !evidenceOnly(clan);
  clan.scorer = planning.planner.scorerFor(input.clanTag);
  adopt(clan, probe);
  if (clan.members) clan.beforeScore = clan.score;
  return clan;
}

/** Purpose: resolve where each designated account is from proven rosters first; unknown is never read as clanless. */
function resolveFillers(
  inputs: readonly CompoFillerInput[],
  clans: readonly CompoFillClanInput[],
  trackedClanTags: readonly string[],
  scheme: CompoWeightScheme,
): {
  usable: Filler[];
  unavailable: (CompoFillerInput & { reason: CompoFillUnavailableReason })[];
  excluded: (CompoFillerInput & { reason: CompoFillExclusionReason })[];
} {
  const rosters = new Map<string, { clan: CompoFillClanInput; weight: number | null }[]>();
  for (const clan of clans) {
    for (const member of clan.completion.members) {
      const tag = bare(member.playerTag);
      const entries = rosters.get(tag) ?? [];
      entries.push({ clan, weight: member.weight ?? clan.completion.fallbackWeights?.[member.playerTag] ?? null });
      rosters.set(tag, entries);
    }
  }
  const tracked = new Set([...trackedClanTags, ...clans.map((clan) => clan.clanTag)].map(bare));
  const confirmed = new Set(
    clans.filter((clan) => clan.completion.membership === "confirmed").map((clan) => bare(clan.clanTag)),
  );

  const usable: Filler[] = [];
  const unavailable: (CompoFillerInput & { reason: CompoFillUnavailableReason })[] = [];
  const excluded: (CompoFillerInput & { reason: CompoFillExclusionReason })[] = [];
  const records = new Map<string, CompoFillerInput[]>();
  for (const input of inputs) {
    const key = bare(input.playerTag);
    records.set(key, [...(records.get(key) ?? []), input]);
  }
  /** What must agree between two records of one account; the name is only a label. */
  const facts = (input: CompoFillerInput) =>
    JSON.stringify([input.weight, input.weightBasis, input.clanState, bare(input.clanTag)]);
  for (const [key, copies] of [...records].sort(([left], [right]) => left.localeCompare(right))) {
    const [input, ...rest] = [...copies].sort(
      (left, right) => facts(left).localeCompare(facts(right)) || left.playerName.localeCompare(right.playerName),
    ) as [CompoFillerInput, ...CompoFillerInput[]];
    if (!key) {
      excluded.push(...copies.map((copy) => ({ ...copy, reason: "duplicate_account" as const })));
      continue;
    }
    if (rest.some((copy) => facts(copy) !== facts(input))) {
      excluded.push({ ...input, reason: "conflicting_records" });
      continue;
    }
    excluded.push(...rest.map((copy) => ({ ...copy, reason: "duplicate_account" as const })));
    const { weight } = input;
    if (weight === null || !Number.isFinite(weight) || weight <= 0) {
      excluded.push({ ...input, reason: "missing_weight" });
      continue;
    }
    if (classifyCompoWeight(scheme, weight) === null) {
      excluded.push({ ...input, reason: "unsupported_weight" });
      continue;
    }
    const listed = rosters.get(key) ?? [];
    const stated = bare(input.clanTag);
    const reject = (reason: CompoFillUnavailableReason) => unavailable.push({ ...input, reason });
    if (input.clanState === "no_clan" && (stated || input.clanName?.trim())) {
      reject("membership_inconsistent");
    } else if (listed.length > 1) {
      reject("membership_inconsistent");
    } else if (listed.length === 1) {
      const [{ clan, weight: rosterWeight }] = listed as [{ clan: CompoFillClanInput; weight: number | null }];
      const sourceKey = bare(clan.clanTag);
      if (!confirmed.has(sourceKey)) reject("source_roster_unconfirmed");
      else if (input.clanState !== "known" || stated !== sourceKey) reject("membership_inconsistent");
      else if (rosterWeight !== weight) reject("weight_evidence_mismatch");
      else usable.push({ ...input, key, weight, sourceKey });
    } else if (input.clanState === "unknown") {
      reject("membership_unknown");
    } else if (input.clanState === "known" && !stated) {
      reject("membership_inconsistent");
    } else if (stated && tracked.has(stated)) {
      // A tracked clan whose roster does not list the account.
      reject(confirmed.has(stated) ? "membership_inconsistent" : "source_roster_unconfirmed");
    } else {
      usable.push({ ...input, key, weight, sourceKey: null });
    }
  }
  return { usable, unavailable, excluded };
}

/**
 * Purpose: completion first. Of the clans with open slots, those the next filler may join without lowering the number of
 * clans that can still reach 50; composition then chooses among them. When none can be completed, the closest ones.
 */
function completionCandidates(open: readonly ClanState[], fillerCount: number): ClanState[] {
  const slots = (clan: ClanState) => COMPO_ROSTER_SIZE - clan.members!.length;
  const ascending = [...open].sort((left, right) => slots(left) - slots(right));
  let completable = 0;
  for (let total = 0; completable < ascending.length; completable += 1) {
    total += slots(ascending[completable]!);
    if (total > fillerCount) break;
  }
  if (completable === 0) return open.filter((clan) => slots(clan) === slots(ascending[0]!));
  return open.filter((clan) => {
    const others = ascending.filter((other) => other !== clan).slice(0, completable - 1);
    return slots(clan) + others.reduce((sum, other) => sum + slots(other), 0) <= fillerCount;
  });
}

async function assignFillers(
  planning: Planning,
  destinations: readonly ClanState[],
  pool: Filler[],
  assignments: Assignment[],
): Promise<void> {
  for (;;) {
    const unfilled = destinations.filter((clan) => clan.members && clan.members.length < COMPO_ROSTER_SIZE);
    if (unfilled.length === 0 || pool.length === 0) return;
    const open = completionCandidates(unfilled, pool.length);
    await planning.pause();
    let chosen: { filler: Filler; clan: ClanState; gain: number; regret: number } | null = null;
    for (const filler of representatives(pool)) {
      await planning.pause();
      const options = open
        .map((clan) => ({ clan, gain: gainOf(clan, project(clan, null, filler.weight)) }))
        .filter((option): option is { clan: ClanState; gain: number } => option.gain !== null)
        // Stable: equal gains keep the completion order of the clans.
        .sort((left, right) => (Math.abs(left.gain - right.gain) <= MIN_GAIN ? 0 : right.gain - left.gain));
      const [best, second] = options;
      if (!best) continue;
      const regret = second ? best.gain - second.gain : Number.MAX_SAFE_INTEGER;
      // Representatives are already in preference order, so only a real difference replaces the current choice.
      if (
        !chosen ||
        best.gain > chosen.gain + MIN_GAIN ||
        (best.gain >= chosen.gain - MIN_GAIN && regret > chosen.regret + MIN_GAIN)
      ) {
        chosen = { filler, clan: best.clan, gain: best.gain, regret };
      }
    }
    if (!chosen) return;
    pool.splice(pool.indexOf(chosen.filler), 1);
    assignments.push({ filler: chosen.filler, destination: chosen.clan });
    swapMember(chosen.clan, null, chosen.filler);
    await replan(planning, chosen.clan);
  }
}

/** Relative gain of each clan's recomputed score over an earlier copy of it; -Infinity once one cannot be scored. */
function recomputedGain(before: readonly ClanState[], after: readonly ClanState[]): number {
  return before.reduce((total, earlier, index) => {
    const clan = after[index]!;
    return clan.members ? total + gainOf(earlier, clan.score)! : -Infinity;
  }, 0);
}

/** Purpose: change members, recompute the affected plans, and undo everything unless `accept` approves the result. */
async function attempt(
  planning: Planning,
  affected: readonly ClanState[],
  change: () => void,
  accept: (before: readonly ClanState[]) => boolean,
): Promise<boolean> {
  // Member lists, templates and caches are replaced rather than mutated, so a shallow copy restores a clan.
  const before = affected.map((clan) => ({ ...clan }));
  change();
  for (const clan of affected) await replan(planning, clan);
  if (affected.every((clan) => clan.members) && accept(before)) return true;
  affected.forEach((clan, index) => Object.assign(clan, before[index]));
  return false;
}

/** Purpose: bounded repair of the one-at-a-time choice: exchange assigned or unused fillers while scores rise. */
async function exchangeFillers(planning: Planning, assignments: Assignment[], pool: Filler[]): Promise<void> {
  const gain = (clan: ClanState, out: Filler, incoming: Filler): number =>
    out.weight === incoming.weight ? 0 : (gainOf(clan, project(clan, out.weight, incoming.weight)) ?? -Infinity);
  const improves = (affected: ClanState[]) => (before: readonly ClanState[]) =>
    recomputedGain(before, affected) > MIN_GAIN;
  for (let pass = 0; pass < COMPO_FILL_POLICY.maxExchangePasses; pass += 1) {
    let improved = false;
    for (const assignment of assignments) {
      await planning.pause();
      const clan = assignment.destination;
      for (const spare of representatives(pool)) {
        const out = assignment.filler;
        await planning.pause();
        if (gain(clan, out, spare) <= MIN_GAIN) continue;
        if (!await attempt(planning, [clan], () => swapMember(clan, out.playerTag, spare), improves([clan]))) continue;
        pool.splice(pool.indexOf(spare), 1, out);
        assignment.filler = spare;
        improved = true;
      }
      for (const other of assignments) {
        const [mine, theirs] = [assignment.filler, other.filler];
        if (other.destination === clan || theirs.weight === mine.weight) continue;
        await planning.pause();
        if (gain(clan, mine, theirs) + gain(other.destination, theirs, mine) <= MIN_GAIN) continue;
        const affected = [clan, other.destination];
        const kept = await attempt(planning, affected, () => {
          swapMember(clan, mine.playerTag, theirs);
          swapMember(other.destination, theirs.playerTag, mine);
        }, improves(affected));
        if (!kept) continue;
        assignment.filler = theirs;
        other.filler = mine;
        improved = true;
      }
    }
    if (!improved) break;
  }
}

type Pair = { transfer: Filler; destination: ClanState; source: ClanState; backfill: Filler };

const evidenceOnly = (clan: ClanState): boolean =>
  clan.members?.every((member) => member.basis === "evidence") === true;

/**
 * Purpose: what a whole transfer step must still satisfy, measured on recomputed plans: every clan it touched keeps
 * its share of the score it had before any transfer, and the step is a clear net gain over the plan without it.
 */
function isSoundStep(
  touched: ReadonlyMap<ClanState, ClanState>,
  floors: ReadonlyMap<ClanState, number>,
): boolean {
  const clans = [...touched.keys()];
  return (
    clans.every((clan) => clan.members && clan.score >= floors.get(clan)!) &&
    recomputedGain([...touched.values()], clans) >= COMPO_FILL_POLICY.minTransferGain
  );
}

/**
 * Purpose: the newest transferred account and a planned filler may trade destinations when both clans then score higher
 * in sum and the step stays sound. The source and its backfill are untouched, so the pair stays valid.
 */
async function retargetTransfer(
  planning: Planning,
  pair: Pair,
  assignments: readonly Assignment[],
  touched: Map<ClanState, ClanState>,
  floors: ReadonlyMap<ClanState, number>,
): Promise<void> {
  for (const assignment of assignments) {
    const [mine, theirs] = [pair.destination, assignment.destination];
    const other = assignment.filler;
    if (theirs === mine || theirs === pair.source || other.weight === pair.transfer.weight) continue;
    if (other.weightBasis !== "evidence" || !evidenceOnly(mine) || !evidenceOnly(theirs)) continue;
    await planning.pause();
    const mineGain = gainOf(mine, project(mine, pair.transfer.weight, other.weight));
    const theirGain = gainOf(theirs, project(theirs, other.weight, pair.transfer.weight));
    if (mineGain === null || theirGain === null || mineGain + theirGain <= MIN_GAIN) continue;
    const added = !touched.has(theirs);
    if (added) touched.set(theirs, { ...theirs });
    const kept = await attempt(
      planning,
      [mine, theirs],
      () => {
        swapMember(mine, pair.transfer.playerTag, other);
        swapMember(theirs, other.playerTag, pair.transfer);
      },
      (before) => recomputedGain(before, [mine, theirs]) > MIN_GAIN && isSoundStep(touched, floors),
    );
    if (!kept) {
      if (added) touched.delete(theirs);
      continue;
    }
    pair.destination = theirs;
    assignment.destination = mine;
  }
}

/**
 * Purpose: replace a planned filler with a tracked account and backfill the slot it opens, only when the two clans are
 * together clearly better and neither the source nor the destination is left unacceptably weaker.
 */
async function planTransfers(
  planning: Planning,
  clans: ReadonlyMap<string, ClanState>,
  assignments: Assignment[],
  pool: Filler[],
  tracked: Filler[],
): Promise<Pair[]> {
  const pairs: Pair[] = [];
  // Fixed before the first transfer, so successive steps cannot wear a clan down a little at a time.
  const floors = new Map(
    [...clans.values()].map((clan) => [clan, clan.score * COMPO_COMPLETION_POLICY.acceptableScoreRatio] as const),
  );
  for (;;) {
    await planning.pause();
    const candidates: (Pair & { gain: number; replaced: Assignment })[] = [];
    const movable = representatives(tracked.filter((filler) => filler.weightBasis === "evidence"));
    for (const transfer of movable) {
      const source = clans.get(transfer.sourceKey!)!;
      if (!evidenceOnly(source)) continue;
      // Planned fillers of one weight in one clan are interchangeable, so each is tried once.
      const tried = new Set<string>();
      for (const replaced of assignments) {
        const destination = replaced.destination;
        const key = `${destination.key}|${replaced.filler.weight}`;
        if (destination === source || tried.has(key) || !evidenceOnly(destination)) continue;
        tried.add(key);
        await planning.pause();
        const destinationScore = project(destination, replaced.filler.weight, transfer.weight);
        const destinationGain = gainOf(destination, destinationScore);
        if (destinationGain === null || destinationGain <= MIN_GAIN) continue;
        const backfills = representatives([replaced.filler, ...pool]).filter((filler) => filler.weightBasis === "evidence");
        for (const backfill of backfills) {
          await planning.pause();
          const sourceScore = project(source, transfer.weight, backfill.weight);
          if (sourceScore === null || sourceScore < floors.get(source)!) continue;
          const gain = destinationGain + gainOf(source, sourceScore)!;
          if (gain < COMPO_FILL_POLICY.minTransferGain) continue;
          candidates.push({ transfer, destination, source, backfill, gain, replaced });
        }
      }
    }
    // Stable: equal projected gains keep the order the candidates were found in.
    candidates.sort((left, right) => (Math.abs(left.gain - right.gain) <= MIN_GAIN ? 0 : right.gain - left.gain));

    let accepted = false;
    for (const { transfer, destination, source, backfill, replaced } of candidates.slice(
      0,
      COMPO_FILL_POLICY.maxTransferValidations,
    )) {
      await planning.pause();
      const touched = new Map([destination, source].map((clan) => [clan, { ...clan }] as const));
      const kept = await attempt(
        planning,
        [destination, source],
        () => {
          swapMember(destination, replaced.filler.playerTag, transfer);
          swapMember(source, transfer.playerTag, backfill);
        },
        () => isSoundStep(touched, floors),
      );
      if (!kept) continue;
      if (backfill !== replaced.filler) pool.splice(pool.indexOf(backfill), 1, replaced.filler);
      assignments.splice(assignments.indexOf(replaced), 1);
      tracked.splice(tracked.indexOf(transfer), 1);
      const pair = { transfer, destination, source, backfill };
      pairs.push(pair);
      await retargetTransfer(planning, pair, assignments, touched, floors);
      accepted = true;
      break;
    }
    if (!accepted) return pairs;
  }
}

/** Purpose: one deterministic allocation of designated fillers against one reference generation. */
export async function allocateCompoFill(input: {
  /** Null when no eligible operational reference exists: facts are reported and nothing is planned. */
  population: CompoReferencePopulation | null;
  clans: readonly CompoFillClanInput[];
  fillers: readonly CompoFillerInput[];
  trackedClanTags?: readonly string[];
  scheme?: CompoWeightScheme;
  /**
   * Called between small steps so a large request does not hold the event loop. It is called very often, so a caller
   * should yield only once enough time has passed (see `createCompoFillPause`).
   */
  pause?: () => Promise<void>;
}): Promise<CompoFillAllocation> {
  const scheme = input.scheme ?? ACTIVE_COMPO_WEIGHT_SCHEME;
  const pause = input.pause ?? (async () => {});
  const planner = input.population ? createCompoRosterCompletionPlanner(input.population, { scheme }) : null;
  const planning: Planning | null = planner ? { planner, pause, adopted: new Map() } : null;
  const states: ClanState[] = [];
  for (const clan of input.clans) {
    await pause();
    states.push(await buildClanState(clan, planning));
  }
  const byKey = new Map(states.map((clan) => [clan.key, clan]));

  const { usable, unavailable, excluded } = resolveFillers(
    input.fillers,
    input.clans,
    input.trackedClanTags ?? [],
    scheme,
  );
  const pool = usable.filter((filler) => !filler.sourceKey);
  const tracked = usable.filter((filler) => filler.sourceKey);
  const assignments: Assignment[] = [];
  let pairs: Pair[] = [];
  if (planning) {
    const destinations = states
      .filter((clan) => clan.members && clan.vacancyCount! > 0)
      .sort((left, right) => left.vacancyCount! - right.vacancyCount! || left.order.localeCompare(right.order));
    await assignFillers(planning, destinations, pool, assignments);
    await exchangeFillers(planning, assignments, pool);
    pairs = await planTransfers(planning, byKey, assignments, pool, tracked);
  }

  const completionOrder = [...states].sort(
    (left, right) => (left.vacancyCount ?? 0) - (right.vacancyCount ?? 0) || left.order.localeCompare(right.order),
  );
  const moves: CompoFillMove[] = [];
  const move = (
    filler: Filler,
    destination: ClanState,
    source: ClanState | null,
    coordination: CompoFillMove["coordination"],
  ) => {
    moves.push({
      sequence: moves.length + 1,
      playerTag: filler.playerTag,
      playerName: filler.playerName,
      weight: filler.weight,
      weightBasis: filler.weightBasis,
      destinationClanTag: destination.input.clanTag,
      sourceClanTag: source?.input.clanTag ?? null,
      coordination,
    });
  };
  for (const clan of completionOrder) {
    for (const assignment of assignments.filter((entry) => entry.destination === clan).sort((left, right) => compareFillers(left.filler, right.filler))) {
      move(assignment.filler, clan, null, null);
    }
  }
  for (const pair of pairs) {
    const first = moves.length + 1;
    move(pair.transfer, pair.destination, pair.source, { role: "transfer", partnerSequence: first + 1 });
    move(pair.backfill, pair.source, null, { role: "backfill", partnerSequence: first });
  }

  // A transfer only ever serves a vacancy, so with none there is nothing to compare or backfill.
  const hasVacancy = states.some((clan) => (clan.vacancyCount ?? 0) > 0);
  const hasBackfill = assignments.length > 0 || pool.some((spare) => spare.weightBasis === "evidence");
  const reasonFor = (filler: Filler): CompoFillUnavailableReason => {
    if (!hasVacancy) return "transfer_not_beneficial";
    const source = byKey.get(filler.sourceKey!);
    if (!source?.members) return "source_not_comparable";
    if (filler.weightBasis !== "evidence" || !evidenceOnly(source)) return "fallback_weight_no_transfer";
    return hasBackfill ? "transfer_not_beneficial" : "transfer_needs_backfill";
  };
  for (const filler of tracked) unavailable.push({ ...filler, reason: reasonFor(filler) });

  return {
    policyVersion: COMPO_FILL_POLICY.policyVersion,
    clans: completionOrder.map((clan): CompoFillClanResult => {
      const planned = clan.input.completion.members.length + moves.filter((entry) => entry.destinationClanTag === clan.input.clanTag).length
        - moves.filter((entry) => entry.sourceClanTag === clan.input.clanTag).length;
      const assigned = new Set(moves.map((entry) => bare(entry.playerTag)));
      return {
        clanTag: clan.input.clanTag,
        clanName: clan.input.clanName,
        shortName: clan.input.shortName,
        membership: clan.input.completion.membership,
        memberCount: clan.input.completion.members.length,
        vacancyCount: clan.vacancyCount,
        plannedMemberCount: planned,
        remainingSlots: clan.vacancyCount === null ? null : Math.max(0, COMPO_ROSTER_SIZE - planned),
        notComparableReason: clan.reason,
        basis: clan.members?.some((member) => member.basis === "fallback") ? "conditional" : "evidence",
        beforeScore: clan.members ? clan.beforeScore : null,
        afterScore: clan.members ? clan.score : null,
        rosterUsesFallback: clan.rosterUsesFallback,
        stillNeeded: clan.members ? clan.stillNeeded : [],
        // An account planned elsewhere is not also expected back.
        returnerPlayerTags: (clan.input.returnerPlayerTags ?? []).filter((tag) => !assigned.has(bare(tag))),
        unverifiedAbsentees: clan.input.unverifiedAbsentees ?? null,
        returnerLookup: clan.input.returnerLookup ?? null,
        detectedReturnerCount: clan.input.returnerPlayerTags?.length ?? 0,
      };
    }),
    moves,
    unused: [...pool].sort(compareFillers),
    unavailable: unavailable.sort((left, right) => bare(left.playerTag).localeCompare(bare(right.playerTag))),
    excluded,
  };
}
