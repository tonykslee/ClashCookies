/**
 * Purpose: the words of `/compo advice` (#2162). Pure: it formats an already computed result and decides nothing.
 * The default view is for planning at a glance and names no player; exact weights, names, scores and tested
 * alternatives are in More Details. Factual, projected, conditional and hypothetical results are labeled apart, and
 * similarity is only ever relative to reference rosters, never a matchmaking chance.
 */
import { buildCompoComparisonRows, findCompoReferenceBand, isCompoReferenceBandSupported } from "./compoAdviceComparison";
import { COMPO_HEALTH_GUIDELINES, compoHealthLabel } from "./compoAdviceHealth";
import type {
  CompoCompletionMembership,
  CompoCompletionPlan,
  CompoCompletionReplacement,
  CompoCompletionResult,
  CompoCompletionScenario,
} from "./compoRosterCompletion";
import { COMPO_ROSTER_SIZE, type CompoReferenceBand, type CompoRosterScore } from "./compoRosterScoring";
import {
  ACTIVE_COMPO_WEIGHT_SCHEME,
  classifyCompoWeight,
  deriveSchemeDisplayColumns,
  type CompoWeightScheme,
} from "./compoWeightScheme";
import { NATIVE_REFERENCE_PROVISIONAL_MAX_AGE_DAYS } from "./nativeHeatMapRefExpiry";
import type { CompoTargetBandPlan } from "./compoTargetBandPlan";

export type CompoAdviceRoster = {
  mode: "actual" | "war";
  membership: CompoCompletionMembership;
  memberCount: number;
  /** Sum of the weights that are known, fallbacks and estimates included. */
  resolvedWeight: number;
  /** Per display group of the weight scheme; optional groups only when observed. */
  weightGroups: Array<{ label: string; count: number }>;
  /** No weight at all. */
  unknownWeightCount: number;
  /** A weight that no supported range contains. */
  unclassifiedWeightCount: number;
  fallbackWeightCount: number;
  deferredWeightCount: number;
  estimatedWeightCount: number;
  rushedCount: number | null;
};

export type CompoAdviceReference =
  | {
      status: "ELIGIBLE";
      ageDays: number;
      /** Other clans' rosters available to compare against. */
      rosterCount: number;
      totalWeightRange: { min: number; max: number } | null;
      /** Date of the evidence, not of publication. */
      dataDateIso: string;
      publishedAtIso: string | null;
      bands: readonly CompoReferenceBand[];
    }
  | { status: "UNAVAILABLE"; ageDays: number | null; reason: string };

export type CompoAdviceView = {
  mode: "actual" | "war";
  roster: CompoAdviceRoster;
  reference: CompoAdviceReference;
  completion: CompoCompletionResult | null;
  warScore: CompoRosterScore | null;
  warSnapshotConsistent: boolean;
  playerNames: Record<string, string>;
  memberWeights: ReadonlyArray<number | null>;
  target: {
    bandMax: number;
    band: CompoReferenceBand | null;
    plan: CompoTargetBandPlan | null;
  } | null;
  /** Anonymous plausible range for a few missing weights; no value is assigned to a player. */
  partialWeightRange: { min: number; max: number } | null;
  partialTotalRange: { min: number; max: number } | null;
  partialAdviceStable: boolean;
  /** False for any response others can read: players are then counted, never named. */
  includePlayerNames: boolean;
  fwaStatsUrl: string | null;
};

export type CompoAdviceField = { name: string; value: string };

const FIELD_LIMIT = 1024;
const NAMES_SHOWN = 6;
/** Discord's embed limit is 6000 characters; this leaves room for the title and footer. */
const EMBED_FIELDS_LIMIT = 5500;

export function summarizeCompoWeights(
  scheme: CompoWeightScheme,
  weights: readonly (number | null)[],
): Pick<CompoAdviceRoster, "weightGroups" | "unknownWeightCount" | "unclassifiedWeightCount"> {
  const buckets = weights.flatMap((weight) => (weight === null ? [] : [classifyCompoWeight(scheme, weight)]));
  return {
    weightGroups: deriveSchemeDisplayColumns(scheme)
      .map((column) => ({
        label: column.id,
        count: buckets.filter((bucket) => bucket !== null && column.sourceBuckets.includes(bucket)).length,
        optional: column.optional,
      }))
      .filter((group) => !group.optional || group.count > 0)
      .map(({ label, count }) => ({ label, count })),
    unknownWeightCount: weights.length - buckets.length,
    unclassifiedWeightCount: buckets.filter((bucket) => bucket === null).length,
  };
}

function compact(weight: number): string {
  if (Math.abs(weight) >= 1_000_000) return `${Number((weight / 1_000_000).toFixed(3))}m`;
  if (Math.abs(weight) >= 1_000) return `${Number((weight / 1_000).toFixed(1))}k`;
  return `${weight}`;
}

function signed(value: number): string {
  return `${value < 0 ? "-" : "+"}${compact(Math.abs(Math.round(value)))}`;
}

function range(min: number, max: number): string {
  return min === max ? compact(min) : `${compact(min)}-${compact(max)}`;
}

/** A weight bucket is a weight range, not a town hall, so it is always worded as a weight. */
function bucketName(bucket: string): string {
  return bucket.replace(/_OR_LOWER$/, "-or-lower");
}

function limited(lines: readonly string[]): string {
  const text = lines.join("\n");
  return text.length <= FIELD_LIMIT ? text : `${text.slice(0, FIELD_LIMIT - 1)}…`;
}

function names(tags: readonly string[], view: CompoAdviceView): string {
  if (!view.includePlayerNames) return `${tags.length} member(s)`;
  const shown = tags.slice(0, NAMES_SHOWN).map((tag) => view.playerNames[tag] ?? tag);
  return tags.length > NAMES_SHOWN ? `${shown.join(", ")} +${tags.length - NAMES_SHOWN} more` : shown.join(", ");
}

export function referenceProblem(reference: Extract<CompoAdviceReference, { status: "UNAVAILABLE" }>): string {
  switch (reference.reason) {
    case "not_activated":
      return "Composition advice has not been enabled by an operator.";
    case "native_head_unavailable":
      return "No reference is currently published.";
    case "reference_expired":
      return `The reference is ${reference.ageDays ?? "an unknown number of"} days old (limit ${NATIVE_REFERENCE_PROVISIONAL_MAX_AGE_DAYS}). Advice resumes once a newer one is published.`;
    case "reference_scheme_incompatible":
      return "The reference was built with different weight ranges than the ones in use.";
    case "insufficient_reference":
      return "The reference has too few rosters to compare against.";
    case "reference_load_failed":
      return "The reference could not be read. Try Refresh in a moment.";
    default:
      return `The current reference failed verification (\`${reference.reason}\`).`;
  }
}

function unscoredReason(view: CompoAdviceView, reason: string): string {
  const { roster } = view;
  switch (reason) {
    case "roster_incomplete":
      return roster.mode === "war"
        ? `Only ${roster.memberCount} of ${COMPO_ROSTER_SIZE} war positions have data. Missing positions are not treated as clan vacancies.`
        : `The roster has ${COMPO_ROSTER_SIZE - roster.memberCount} vacancies, so it has no score of its own yet.`;
    case "unknown_weight":
      if (roster.mode === "actual") {
        return roster.unknownWeightCount === 1
          ? "1 missing weight prevents scoring."
          : `${roster.unknownWeightCount} missing weights prevent scoring.`;
      }
      return `${roster.unknownWeightCount} weight(s) are not confirmed.`;
    case "unsupported_weight":
      return `${roster.unclassifiedWeightCount} weight(s) are outside every supported weight range.`;
    case "duplicate_player":
    case "invalid_player_identity":
      return "The persisted roster has duplicate or invalid player tags.";
    case "roster_over_capacity":
      return `The persisted roster has more than ${COMPO_ROSTER_SIZE} players.`;
    case "membership_unconfirmed":
      return `The member list is not proven current (${roster.membership}). Refresh the data first.`;
    case "conflicting_weight_keys":
      return "The same player has conflicting weights.";
    case "insufficient_reference":
      return "Too few other clans are in the reference to compare against.";
    default:
      return `The roster cannot be compared (\`${reason}\`).`;
  }
}

function millions(weight: number): string {
  return `${(weight / 1_000_000).toFixed(2)}M`;
}

/** Aligned bands start one above a round number, which reads as the round number. */
export function compoBandLabel(band: Pick<CompoReferenceBand, "weightMinInclusive" | "weightMaxInclusive">): string {
  const min = band.weightMinInclusive > 0 ? band.weightMinInclusive - 1 : 0;
  return `${(min / 1_000_000).toFixed(2)}–${millions(band.weightMaxInclusive)}`;
}

function share(count: number, of: number): string {
  // One decimal, rounded down, so a share below a health threshold never reads as having reached it.
  return `${(of > 0 ? Math.floor((count * 1000) / of) / 10 : 0).toFixed(1)}%`;
}

function similarTo(result: { similarCount: number; referenceCount: number }): string {
  return `similar to **${result.similarCount}** of ${result.referenceCount} reference clans (${share(result.similarCount, result.referenceCount)})`;
}

function bucketOf(weight: number): string {
  return bucketName(classifyCompoWeight(ACTIVE_COMPO_WEIGHT_SCHEME, weight) ?? "?");
}

/** Accounts counted per weight bucket, heaviest first. */
function accounts(weights: readonly number[]): string {
  return ACTIVE_COMPO_WEIGHT_SCHEME.bands
    .flatMap((band) => {
      const count = weights.filter((weight) => classifyCompoWeight(ACTIVE_COMPO_WEIGHT_SCHEME, weight) === band.bucket).length;
      return count === 0 ? [] : [`${count}× ${bucketName(band.bucket)}`];
    })
    .join(" · ");
}

/** Equal bucket swaps of one plan read as one line. */
function groupedSwaps(swaps: ReadonlyArray<{ removeWeight: number; addWeight: number }>): string[] {
  const counts = new Map<string, number>();
  for (const swap of swaps) {
    const pair = `${bucketOf(swap.removeWeight)} → ${bucketOf(swap.addWeight)}`;
    counts.set(pair, (counts.get(pair) ?? 0) + 1);
  }
  return [...counts].map(([pair, count]) => `${count}× ${pair}`);
}

function scoredOrNull(score: CompoRosterScore | null | undefined) {
  return score?.status === "SCORED" ? score : null;
}

function confirmedScenario(completion: CompoCompletionResult | null): CompoCompletionScenario | null {
  if (completion?.status !== "PLANNED") return null;
  return completion.scenarios.find((scenario) => scenario.kind === "confirmed_only") ?? null;
}

function baselineOf(completion: CompoCompletionResult | null) {
  return completion?.status === "PLANNED" ? scoredOrNull(completion.replacementBaseline) : null;
}

function membershipLine(view: CompoAdviceView): string {
  const { roster } = view;
  const unweighted = roster.unknownWeightCount + roster.unclassifiedWeightCount;
  const total = `${unweighted > 0 ? "known weight" : "total"} ${millions(roster.resolvedWeight)}`;
  if (roster.mode === "war") return `War positions ${roster.memberCount}/${COMPO_ROSTER_SIZE} · ${total}`;
  if (roster.membership !== "confirmed") {
    return `Members on record ${roster.memberCount} (member list ${roster.membership}) · ${total}`;
  }
  const open = Math.max(0, COMPO_ROSTER_SIZE - roster.memberCount);
  return `Members ${roster.memberCount}/${COMPO_ROSTER_SIZE}${open > 0 ? ` (${open} open)` : ""} · ${total}`;
}

function healthLine(view: CompoAdviceView): string {
  if (view.reference.status === "UNAVAILABLE") return "**UNKNOWN** — no usable reference.";
  const labeled = (result: { similarCount: number; referenceCount: number; similarShare: number }, qualifier: string) =>
    `**${compoHealthLabel(result.similarShare)}**${qualifier} — ${similarTo(result)}`;
  if (view.mode === "war") {
    const score = view.warScore;
    if (!view.warSnapshotConsistent) return "**UNKNOWN** — the war roster summary and its member rows disagree.";
    if (score?.status === "SCORED") return labeled(score, view.roster.estimatedWeightCount > 0 ? " (conditional)" : "");
    return `**UNKNOWN** — ${score ? unscoredReason(view, score.reason) : "not available."}`;
  }
  const completion = view.completion;
  if (!completion) return "**UNKNOWN** — not available.";
  const current = scoredOrNull(completion.current);
  if (current) return labeled(current, "");
  if (completion.status === "UNKNOWN") return `**UNKNOWN** — ${unscoredReason(view, completion.reason)}`;
  const conditional = completion.basis === "conditional";
  const baseline = baselineOf(completion);
  if (baseline) return labeled(baseline, conditional ? " (conditional)" : "");
  const best = confirmedScenario(completion)?.plans[0];
  if (best) return labeled(best, ` once filled (projected${conditional ? ", conditional" : ""})`);
  return "**UNKNOWN** — no tested completion could be scored.";
}

/** The roster the table projects: the chosen band's plan, else the best completion of open slots. */
function projectedWeights(view: CompoAdviceView): number[] | null {
  if (view.target) return view.target.plan?.status === "REACHED" ? [...view.target.plan.weights] : null;
  const completion = view.completion;
  const best = confirmedScenario(completion)?.plans[0];
  if (completion?.status !== "PLANNED" || !best) return null;
  return [...completion.memberWeights.map((entry) => entry.weight), ...best.recruitWeights];
}

function comparisonField(view: CompoAdviceView): CompoAdviceField {
  const projected = projectedWeights(view);
  const bands = view.reference.status === "ELIGIBLE" ? view.reference.bands : [];
  // Scored or planned means one verified roster: confirmed, unique players and every weight usable.
  const verified =
    view.mode === "war"
      ? view.warSnapshotConsistent && view.warScore?.status === "SCORED"
      : view.completion?.status === "PLANNED" && view.completion.memberWeights.length === COMPO_ROSTER_SIZE;
  const conditional =
    view.mode === "war"
      ? view.roster.estimatedWeightCount > 0
      : view.completion?.status === "PLANNED" && view.completion.basis === "conditional";
  const projectedTotal = projected?.reduce((total, weight) => total + weight, 0) ?? null;
  // For partial advice, use a supported band near the range midpoint and label it conditional below.
  const partialBand = view.partialTotalRange
    ? findCompoReferenceBand(bands, (view.partialTotalRange.min + view.partialTotalRange.max) / 2) ??
      [...bands]
        .filter(isCompoReferenceBandSupported)
        .sort((left, right) =>
          Math.abs((left.weightMinInclusive + left.weightMaxInclusive) / 2 - (view.partialTotalRange!.min + view.partialTotalRange!.max) / 2) -
          Math.abs((right.weightMinInclusive + right.weightMaxInclusive) / 2 - (view.partialTotalRange!.min + view.partialTotalRange!.max) / 2),
        )[0] ?? null
    : null;
  const band = view.target
    ? view.target.band
    : view.partialTotalRange
      ? partialBand
      : findCompoReferenceBand(bands, projectedTotal ?? (verified ? view.roster.resolvedWeight : null));
  const rows = buildCompoComparisonRows({
    scheme: ACTIVE_COMPO_WEIGHT_SCHEME,
    current: view.memberWeights,
    projected,
    currentVerified: verified,
    band,
  });
  const cell = (value: number | null, width: number, sign = false) =>
    (value === null ? "?" : sign && value > 0 ? `+${value}` : `${value}`).padStart(width);
  const line = (label: string, now: string, proj: string, reference: string, diff: string) =>
    `${label.padEnd(6)}${now}${projected ? proj : ""}${reference}${diff}`.trimEnd();
  const unweighted = view.roster.unknownWeightCount + view.roster.unclassifiedWeightCount;
  const table = [
    line("Bucket", " Now", " Proj", band?.estimated ? " Ref*" : "  Ref", " Diff"),
    ...rows.map((row) =>
      line(row.label, cell(row.current, 4), cell(row.projected, 5), cell(row.reference, 5), cell(row.delta, 5, true)),
    ),
    ...(unweighted > 0 ? [line("?", cell(unweighted, 4), "", "", "")] : []),
  ];
  return {
    name: `${band ? `Composition vs ${compoBandLabel(band)} reference` : "Composition"}${conditional || view.partialTotalRange ? " · conditional" : ""}`,
    value: limited([
      ...(projectedTotal === null || view.partialTotalRange
        ? []
        : [`Now ${millions(view.roster.resolvedWeight)} → projected ${millions(projectedTotal)}`]),
      ...(view.partialTotalRange
        ? [`Plausible total ${millions(view.partialTotalRange.min)}–${millions(view.partialTotalRange.max)} · conditional`]
        : []),
      "```",
      ...table,
      "```",
      ...(band?.estimated ? ["* Reference row estimated from adjacent weight bands."] : []),
      ...(band && (!verified || view.partialTotalRange) && !projected ? ["No Diff: this roster is not complete and verified."] : []),
      ...(!band && !view.target && view.reference.status === "ELIGIBLE"
        ? [view.mode === "actual" && view.roster.unknownWeightCount > 0
            ? "No reference row: the known weight is a subtotal. Automatic best fit needs a complete total."
            : "No reference row: the total is unknown or outside the reference bands."]
        : []),
    ]),
  };
}

function recruitmentField(scenario: CompoCompletionScenario, conditional: string): CompoAdviceField {
  const best = scenario.plans[0];
  return {
    name: `Recruit ${scenario.recruitCount}${conditional}`,
    value: best
      ? limited([
          `**${accounts(best.recruitWeights)}**`,
          `Projected total ${millions(best.totalWeight)}, ${similarTo(best)}`,
          "Weight buckets, not town halls. Refresh after anyone joins.",
        ])
      : "No tested completion could be scored.",
  };
}

function replacementField(view: CompoAdviceView, completion: Extract<CompoCompletionResult, { status: "PLANNED" }>): CompoAdviceField {
  const name = `Replacements${completion.basis === "conditional" ? " · conditional" : ""}`;
  const baseline = baselineOf(completion);
  if (!baseline) {
    const score = completion.replacementBaseline;
    return { name, value: score?.status === "UNKNOWN" ? unscoredReason(view, score.reason) : "Not available." };
  }
  const steps = completion.replacementSteps;
  if (steps.length === 0) {
    return {
      name,
      value:
        compoHealthLabel(baseline.similarShare) === "Strong"
          ? "Already Strong. No replacement needed."
          : "No single replacement tested adds enough similarity to be worth making.",
    };
  }
  return {
    name,
    value: limited([
      // Each line is the whole set of swaps so far, so equal ones read as 1×, then 2×.
      ...steps.map((step, index) => {
        const swaps = steps.slice(0, index + 1).map((entry) => ({ removeWeight: entry.removeWeight, addWeight: entry.addWeight }));
        return `• **${groupedSwaps(swaps).join(" + ")}**: ${step.similarCount} similar (${share(step.similarCount, step.referenceCount)}), total ${millions(step.totalWeight)}`;
      }),
      ...(steps.length > 1 ? ["Each line is the complete set of swaps, not an extra one."] : []),
      "Weight buckets. Simulated with specific accounts; others in a bucket can differ.",
    ]),
  };
}

function targetField(view: CompoAdviceView, completion: CompoCompletionResult | null): CompoAdviceField {
  const target = view.target!;
  if (!target.band) {
    return {
      name: "Target band",
      value: "The current reference no longer supports that band. Choose another or Automatic.",
    };
  }
  const conditional = completion?.status === "PLANNED" && completion.basis === "conditional" ? " · conditional" : "";
  const name = `Target ${compoBandLabel(target.band)}${conditional}`;
  const plan = target.plan;
  if (!plan || completion?.status !== "PLANNED") {
    return { name, value: "Cannot be planned until the roster can be scored." };
  }
  if (plan.status === "UNREACHABLE") {
    return {
      name,
      value: `No tested plan reaches this band. The closest total tried was ${millions(plan.closestTotalWeight)}.`,
    };
  }
  const best = confirmedScenario(completion)?.plans[0];
  const from = best?.totalWeight ?? completion.memberWeights.reduce((total, entry) => total + entry.weight, 0);
  const needed =
    from < target.band.weightMinInclusive
      ? `+${compact(target.band.weightMinInclusive - from)} or more`
      : from > target.band.weightMaxInclusive
        ? `-${compact(from - target.band.weightMaxInclusive)} or more`
        : "none, already inside this band";
  return {
    name,
    value: limited([
      `Weight change needed: ${needed}`,
      ...(plan.recruitWeights.length > 0 ? [`Recruit: **${accounts(plan.recruitWeights)}**`] : []),
      ...(plan.replacements.length > 0
        ? [`Replace (all together): **${groupedSwaps(plan.replacements).join(" · ")}**`]
        : []),
      `Result: ${millions(plan.totalWeight)}, ${similarTo(plan)} — ${compoHealthLabel(plan.similarShare)}`,
    ]),
  };
}

function recommendationFields(view: CompoAdviceView): CompoAdviceField[] {
  if (view.reference.status === "UNAVAILABLE") {
    return [{ name: "Advice unavailable", value: referenceProblem(view.reference) }];
  }
  if (view.mode === "war") {
    return [{ name: "Planning", value: "Recruitment and replacement advice is in ACTUAL mode." }];
  }
  if (view.partialWeightRange && !view.partialAdviceStable) {
    return [{ name: "Action withheld", value: "The recommended action changes across plausible missing-weight values. The known roster and conditional reference comparison are still shown above; refresh after the weights are confirmed." }];
  }
  const completion = view.completion;
  if (view.target) return [targetField(view, completion)];
  if (!completion) return [];
  if (completion.status === "UNKNOWN") {
    const value = completion.reason === "unknown_weight"
      ? "Open More Details to see whose weight is missing. Update the missing data, then use Refresh Data."
      : unscoredReason(view, completion.reason);
    return [{ name: "Advice withheld", value }];
  }
  const scenario = confirmedScenario(completion);
  if (scenario) return [recruitmentField(scenario, completion.basis === "conditional" ? " · conditional" : "")];
  return [replacementField(view, completion)];
}

function warningLines(view: CompoAdviceView): string[] {
  const { roster, completion } = view;
  const lines: string[] = [];
  if (roster.unknownWeightCount > 0) {
    lines.push(`${roster.unknownWeightCount} weight(s) are unknown and counted in no bucket.`);
  }
  if (roster.unclassifiedWeightCount > 0) {
    lines.push(`${roster.unclassifiedWeightCount} weight(s) are outside every supported range.`);
  }
  if (roster.unknownWeightCount + roster.unclassifiedWeightCount > 0 && view.fwaStatsUrl) {
    lines.push(`Check them on [FWA Stats](${view.fwaStatsUrl}).`);
  }
  const fallbacks = completion?.facts.fallbackWeightPlayerTags.length ?? roster.fallbackWeightCount;
  if (fallbacks > 0) lines.push(`${fallbacks} lower-confidence fallback weight(s); advice using them is conditional.`);
  if (view.partialWeightRange) {
    const assumedCount = completion?.facts.assumedWeightPlayerTags.length ?? roster.unknownWeightCount;
    const totalRange = view.partialTotalRange
      ? ` Plausible whole-roster total: ${millions(view.partialTotalRange.min)}–${millions(view.partialTotalRange.max)}.`
      : "";
    lines.push(`${assumedCount} missing weight(s) use an anonymous ${compact(view.partialWeightRange.min)}–${compact(view.partialWeightRange.max)} range matched to nearby reference rosters; advice is conditional and must not be read as a player-level weight.${totalRange}`);
  }
  if (roster.estimatedWeightCount > 0) lines.push(`${roster.estimatedWeightCount} war weight(s) are estimated.`);
  if (view.mode === "war" && roster.memberCount < COMPO_ROSTER_SIZE) {
    lines.push("Missing war positions are not treated as clan vacancies.");
  }
  if (completion?.status === "PLANNED") {
    const withReturners = completion.scenarios.find((entry) => entry.kind === "with_returners");
    if (withReturners) {
      const best = withReturners.plans[0];
      lines.push(
        `CWL: ${completion.facts.returnerPlayerTags.length} home member(s) seen in a CWL clan may not return.${
          best ? ` If they do, add ${accounts(best.recruitWeights) || "no one"} instead (${best.similarCount} similar).` : ""
        }`,
      );
    }
  }
  return lines;
}

/** Purpose: every field of the default advice embed, in reading order. */
export function buildCompoAdviceFields(view: CompoAdviceView): CompoAdviceField[] {
  const warnings = warningLines(view);
  return [
    { name: "Composition health", value: limited([membershipLine(view), healthLine(view)]) },
    comparisonField(view),
    ...recommendationFields(view),
    ...(warnings.length > 0 ? [{ name: "Check before acting", value: limited(warnings) }] : []),
  ];
}

const shortDate = (iso: string): string =>
  new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });

/** Plain text, since an embed footer renders no timestamps. */
export function buildCompoAdviceFooter(reference: CompoAdviceReference): string | null {
  if (reference.status !== "ELIGIBLE") return null;
  const totals = reference.totalWeightRange;
  return [
    `Reference data: ${shortDate(reference.dataDateIso)} · ${reference.ageDays} day(s) old · valid for ${NATIVE_REFERENCE_PROVISIONAL_MAX_AGE_DAYS} days`,
    `${reference.rosterCount} clans${totals ? ` · ${(totals.min / 1_000_000).toFixed(3)}–${(totals.max / 1_000_000).toFixed(3)}M` : ""} · not a matchmaking probability`,
  ].join("\n");
}

function scoreLine(label: string, score: Extract<CompoRosterScore, { status: "SCORED" }>): string {
  return `${label}: relative score ${score.score.toFixed(3)} · total ${compact(score.context.totalWeight)} (${signed(score.context.totalWeightDeltaFromMedian)} vs typical) · top-10 average ${compact(Math.round(score.context.topTenMeanWeight))} (${signed(score.context.topTenMeanDeltaFromMedian)})`;
}

function playerName(view: CompoAdviceView, tag: string): string {
  return view.includePlayerNames ? `**${view.playerNames[tag] ?? tag}**` : "one member";
}

function exactSwap(view: CompoAdviceView, swap: CompoCompletionReplacement): string {
  return `${playerName(view, swap.removePlayerTag)} (${compact(swap.removeWeight)}${swap.removeWeightSource === "evidence" ? "" : ", assumed"}) → ~${compact(swap.addWeight)}`;
}

function exactRecruits(plan: CompoCompletionPlan): string {
  return plan.recruits.length === 0
    ? "no new recruits"
    : plan.recruits
        .map((recruit) => `${recruit.count}× ${bucketName(recruit.bucket)} (${range(recruit.minWeight, recruit.maxWeight)})`)
        .join(", ");
}

function scoreDetails(view: CompoAdviceView): string[] {
  const completion = view.completion;
  const lines: string[] = [];
  const current = scoredOrNull(view.mode === "war" ? view.warScore : completion?.current);
  if (current) lines.push(scoreLine("Current roster", current));
  const baseline = baselineOf(completion);
  if (baseline && !current) lines.push(scoreLine("With assumed weights", baseline));
  const best = confirmedScenario(completion)?.plans[0];
  if (best) lines.push(`Best completion: relative score ${best.score.toFixed(3)}`);
  if (view.target?.plan?.status === "REACHED") {
    lines.push(`Target plan: relative score ${view.target.plan.score.toFixed(3)}`);
  }
  return lines;
}

function planDetails(view: CompoAdviceView): CompoAdviceField[] {
  const completion = view.completion;
  if (completion?.status !== "PLANNED") return [];
  const fields: CompoAdviceField[] = [];
  if (view.target?.plan?.status === "REACHED") {
    const plan = view.target.plan;
    fields.push({
      name: "Target plan, exact",
      value: limited([
        ...(plan.recruitWeights.length > 0 ? [`Recruit: ${plan.recruitWeights.map(compact).join(", ")}`] : []),
        ...plan.replacements.map(
          (swap) => `${playerName(view, swap.removePlayerTag)} (${compact(swap.removeWeight)}) → ~${compact(swap.addWeight)}`,
        ),
      ]),
    });
  }
  if (completion.replacementSteps.length > 0) {
    fields.push({
      name: "Recommended swaps, exact",
      value: limited(
        completion.replacementSteps.map(
          (step, index) =>
            `${index + 1}. ${exactSwap(view, step)} — ${step.similarCount} similar, score ${step.score.toFixed(3)}`,
        ),
      ),
    });
  }
  const baseline = baselineOf(completion);
  if (baseline && completion.replacements.length > 0) {
    fields.push({
      name: "Other tested single swaps (each alone)",
      value: limited(
        completion.replacements.map(
          (swap) =>
            `• ${exactSwap(view, swap)} — ${baseline.similarCount + swap.similarCountDelta} similar, score ${swap.score.toFixed(3)}`,
        ),
      ),
    });
  }
  const scenario = confirmedScenario(completion);
  if (scenario?.plans.length) {
    fields.push({
      name: "Tested completions",
      value: limited(
        scenario.plans.map(
          (plan) =>
            `• ${exactRecruits(plan)} — ${compact(plan.totalWeight)}, ${plan.similarCount} similar, score ${plan.score.toFixed(3)}`,
        ),
      ),
    });
  }
  const withReturners = completion.scenarios.find((entry) => entry.kind === "with_returners");
  if (withReturners) {
    const best = withReturners.plans[0];
    fields.push({
      name: "If CWL returners come back (hypothetical)",
      value: limited([
        ...(best
          ? [
              `Returning: ${names(best.returnerPlayerTags, view)}`,
              `Still to add: ${exactRecruits(best)} — ${compact(best.totalWeight)}, ${best.similarCount} similar`,
            ]
          : ["No tested completion with returners could be scored."]),
        ...(completion.facts.unusableReturnerPlayerTags.length > 0
          ? [`Left out, no usable weight: ${names(completion.facts.unusableReturnerPlayerTags, view)}`]
          : []),
        "Based on home members seen in a CWL clan within the last 6 hours.",
      ]),
    });
  }
  // Anything resting on assumed weights says so on its own heading, as the default view does.
  return completion.basis === "conditional"
    ? fields.map((field) => ({ ...field, name: `${field.name} · conditional` }))
    : fields;
}

/** Purpose: the More Details embed: what the default view leaves out, for the requester only. */
export function buildCompoAdviceDetailFields(view: CompoAdviceView): CompoAdviceField[] {
  const { roster, completion, reference } = view;
  // Planner facts list weights missing from primary sources, including usable fallbacks.
  const fallbackTags = completion?.facts.fallbackWeightPlayerTags ?? [];
  const assumedTags = completion?.facts.assumedWeightPlayerTags ?? [];
  const unusable = completion?.facts.unknownWeightPlayerTags.filter((tag) => !fallbackTags.includes(tag) && !assumedTags.includes(tag)) ?? [];
  const scores = scoreDetails(view);
  const warnings = warningLines(view);
  // The evidence the answer rests on is repeated here and is never what gets cut for length.
  const evidence: CompoAdviceField[] = [
    { name: "Composition health", value: limited([membershipLine(view), healthLine(view)]) },
    ...(reference.status === "UNAVAILABLE" ? [{ name: "Advice unavailable", value: referenceProblem(reference) }] : []),
    ...(warnings.length > 0 ? [{ name: "Check before acting", value: limited(warnings) }] : []),
  ];
  const supporting: CompoAdviceField[] = [
    {
      name: "Roster evidence",
      value: limited([
        `Unknown ${roster.unknownWeightCount} · outside supported ranges ${roster.unclassifiedWeightCount} · ${
          roster.mode === "actual"
            ? `fallback ${roster.fallbackWeightCount} · deferred ${roster.deferredWeightCount}`
            : `estimated ${roster.estimatedWeightCount}`
        }`,
        ...(unusable.length > 0 ? [`No usable weight: ${names(unusable, view)}`] : []),
        ...(fallbackTags.length > 0 ? [`Fallback weight assumed for: ${names(fallbackTags, view)}`] : []),
        ...(assumedTags.length > 0 ? [`Anonymous reference-composition estimate used for ${assumedTags.length} unknown weight(s); no estimate is assigned to a named player.`] : []),
        ...(roster.rushedCount === null ? [] : [`Rushed: ${roster.rushedCount}`]),
        ...(view.fwaStatsUrl ? [`[FWA Stats](${view.fwaStatsUrl})`] : []),
      ]),
    },
    ...(reference.status === "ELIGIBLE"
      ? [{
          name: "Reference and health guide",
          value: limited([
            `Data date ${shortDate(reference.dataDateIso)}${reference.publishedAtIso ? ` · published ${shortDate(reference.publishedAtIso)}` : ""}`,
            `Health by similar share: ${COMPO_HEALTH_GUIDELINES.map((guide) => (guide.minShare > 0 ? `${guide.label} ≥${Math.round(guide.minShare * 100)}%` : `${guide.label} below that`)).join(" · ")}`,
            "Exploratory and relative to other reference clans; not a mismatch probability or a rule.",
          ]),
        }]
      : []),
  ];
  const size = (field: CompoAdviceField) => field.name.length + field.value.length;
  let length = [...evidence, ...supporting].reduce((total, field) => total + size(field), 0);
  const optional = [
    ...(scores.length > 0 ? [{ name: "Scores", value: limited(scores) }] : []),
    ...planDetails(view),
  ].filter((field) => (length += size(field)) <= EMBED_FIELDS_LIMIT);
  return [...evidence, ...optional, ...supporting];
}
