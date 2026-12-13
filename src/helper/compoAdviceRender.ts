/**
 * Purpose: the words of `/compo advice` (#2162). Pure: it formats an already computed result and decides nothing.
 * Facts, factual scores, projections, conditional weights and hypothetical returners are always labeled apart, and a
 * score is only ever described as relative similarity to reference rosters, never as a matchmaking chance.
 */
import type {
  CompoCompletionMembership,
  CompoCompletionPlan,
  CompoCompletionResult,
  CompoCompletionScenario,
} from "./compoRosterCompletion";
import { COMPO_ROSTER_SIZE, type CompoRosterScore } from "./compoRosterScoring";
import { classifyCompoWeight, deriveSchemeDisplayColumns, type CompoWeightScheme } from "./compoWeightScheme";
import { NATIVE_REFERENCE_PROVISIONAL_MAX_AGE_DAYS } from "./nativeHeatMapRefExpiry";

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
  /** False for any response others can read: players are then counted, never named. */
  includePlayerNames: boolean;
  fwaStatsUrl: string | null;
};

export type CompoAdviceField = { name: string; value: string };

const FIELD_LIMIT = 1024;
const NAMES_SHOWN = 6;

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

function similarity(result: { similarCount: number; referenceCount: number; score: number }): string {
  return `similar to ${result.similarCount} of ${result.referenceCount} reference rosters (relative score ${result.score.toFixed(3)})`;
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

function rosterField(view: CompoAdviceView): CompoAdviceField {
  const { roster } = view;
  const vacancies = Math.max(0, COMPO_ROSTER_SIZE - roster.memberCount);
  const caveats = [
    `unresolved ${roster.unknownWeightCount}`,
    `outside supported ranges ${roster.unclassifiedWeightCount}`,
    ...(roster.mode === "actual"
      ? [`fallback ${roster.fallbackWeightCount}`, `deferred ${roster.deferredWeightCount}`]
      : [`estimated ${roster.estimatedWeightCount}`]),
  ];
  return {
    name: "Roster facts",
    value: limited([
      roster.mode === "war"
        ? `War positions with data: ${roster.memberCount} / ${COMPO_ROSTER_SIZE}`
        : roster.membership === "confirmed"
          ? `Members: ${roster.memberCount} / ${COMPO_ROSTER_SIZE}${vacancies > 0 ? ` (${vacancies} vacancies)` : ""}`
          : `Members on record: ${roster.memberCount} (member list ${roster.membership})`,
      `${roster.mode === "war" ? "War positions" : "Roster"} weight total (known weights): ${roster.resolvedWeight.toLocaleString("en-US")}`,
      `Weight bands: ${roster.weightGroups.map((group) => `${group.label} ${group.count}`).join(" · ")}`,
      `Weights: ${caveats.join(" · ")}${roster.unknownWeightCount + roster.unclassifiedWeightCount > 0 && view.fwaStatsUrl ? ` · [FWA Stats](${view.fwaStatsUrl})` : ""}`,
      ...(roster.rushedCount === null ? [] : [`Rushed: ${roster.rushedCount}`]),
    ]),
  };
}

function scoreLines(score: Extract<CompoRosterScore, { status: "SCORED" }>): string[] {
  return [
    similarity(score).replace(/^s/, "S"),
    `Total ${compact(score.context.totalWeight)} (${signed(score.context.totalWeightDeltaFromMedian)} vs typical) · top-10 average ${compact(Math.round(score.context.topTenMeanWeight))} (${signed(score.context.topTenMeanDeltaFromMedian)})`,
  ];
}

function unscoredReason(view: CompoAdviceView, reason: string): string {
  const { roster } = view;
  switch (reason) {
    case "roster_incomplete":
      return roster.mode === "war"
        ? `Only ${roster.memberCount} of ${COMPO_ROSTER_SIZE} war positions have data. Missing positions are not treated as clan vacancies.`
        : `The roster has ${COMPO_ROSTER_SIZE - roster.memberCount} vacancies, so it has no score of its own yet.`;
    case "unknown_weight":
      return `${roster.unknownWeightCount + roster.fallbackWeightCount} weight(s) are not confirmed.`;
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

function recruitText(plan: CompoCompletionPlan): string {
  return plan.recruits.length === 0
    ? "no new recruits"
    : plan.recruits
        .map((recruit) => `${recruit.count}× ${bucketName(recruit.bucket)} weight (${range(recruit.minWeight, recruit.maxWeight)})`)
        .join(", ");
}

function recruitmentFields(scenario: CompoCompletionScenario, conditional: string): CompoAdviceField[] {
  const [best, ...alternatives] = scenario.plans;
  if (!best) {
    return [{ name: "Recruitment priorities", value: "No tested completion could be scored." }];
  }
  const needed = scenario.priorities.filter((priority) => priority.bestCount > 0);
  const elsewhere = scenario.priorities.filter((priority) => priority.bestCount === 0);
  return [
    {
      name: `Recruitment priorities (${scenario.recruitCount} to add)${conditional}`,
      value: limited([
        ...needed.map(
          (priority, index) =>
            `${index + 1}. **${bucketName(priority.bucket)} weight** ${range(priority.minWeight, priority.maxWeight)} — ${priority.bestCount} in the best plan (${priority.minCount}-${priority.maxCount} across tested ones)`,
        ),
        ...(elsewhere.length > 0
          ? [`Other acceptable mixes also use: ${elsewhere.map((priority) => `${bucketName(priority.bucket)} weight`).join(", ")}`]
          : []),
        "From tested combinations only; refresh after anyone joins.",
      ]),
    },
    {
      name: `Projected completion (hypothetical)${conditional}`,
      value: limited([
        `Add ${recruitText(best)}`,
        `Would total ${compact(best.totalWeight)} and be ${similarity(best)}`,
        ...alternatives.map(
          (plan) => `Or ${recruitText(plan)} — total ${compact(plan.totalWeight)}, similar to ${plan.similarCount}`,
        ),
      ]),
    },
  ];
}

function returnerField(view: CompoAdviceView, scenario: CompoCompletionScenario, unusable: readonly string[]): CompoAdviceField {
  const best = scenario.plans[0];
  return {
    name: `If CWL returners come back (hypothetical)${scenario.basis === "conditional" ? " · conditional" : ""}`,
    value: limited([
      ...(best
        ? [
            `Returning: ${names(best.returnerPlayerTags, view)}`,
            `Still to add: ${recruitText(best)}`,
            `Would total ${compact(best.totalWeight)} and be ${similarity(best)}`,
          ]
        : ["No tested completion with returners could be scored."]),
      ...(unusable.length > 0 ? [`Left out, no usable weight: ${names(unusable, view)}`] : []),
      "Based on home members seen in a CWL clan within the last 6 hours; they may not return.",
    ]),
  };
}

function actualFields(view: CompoAdviceView, completion: CompoCompletionResult): CompoAdviceField[] {
  const fields: CompoAdviceField[] = [];
  const fallbackTags = completion.facts.fallbackWeightPlayerTags;
  if (completion.current?.status === "SCORED") {
    fields.push({ name: "Current score (factual)", value: limited(scoreLines(completion.current)) });
  } else if (completion.current?.status === "UNKNOWN") {
    fields.push({ name: "Current score", value: `Not scored. ${unscoredReason(view, completion.current.reason)}` });
  }
  if (completion.status === "UNKNOWN") {
    fields.push({
      name: "Advice withheld",
      value: limited([
        unscoredReason(view, completion.reason),
        ...(completion.facts.unknownWeightPlayerTags.length > 0 && completion.reason === "unknown_weight"
          ? [`No usable weight: ${names(completion.facts.unknownWeightPlayerTags, view)}`]
          : []),
      ]),
    });
    return fields;
  }

  const conditional = completion.basis === "conditional" ? " · conditional" : "";
  if (fallbackTags.length > 0) {
    fields.push({
      name: "Conditional weights",
      value: limited([
        `Lower-confidence fallback weights are assumed for: ${names(fallbackTags, view)}`,
        "Anything marked conditional depends on them being right.",
      ]),
    });
  }

  const confirmedOnly = completion.scenarios.find((scenario) => scenario.kind === "confirmed_only");
  if (confirmedOnly) {
    fields.push(...recruitmentFields(confirmedOnly, conditional));
    const withReturners = completion.scenarios.find((scenario) => scenario.kind === "with_returners");
    if (withReturners) {
      fields.push(returnerField(view, withReturners, completion.facts.unusableReturnerPlayerTags));
    }
    return fields;
  }

  const baseline = completion.replacementBaseline;
  if (baseline?.status !== "SCORED") {
    fields.push({
      name: "Replacement options",
      value: baseline ? unscoredReason(view, baseline.reason) : "Not available.",
    });
    return fields;
  }
  fields.push({
    name: `Replacement options${conditional}`,
    value: limited([
      ...(completion.basis === "conditional" ? [`With those weights assumed, the roster would be ${similarity(baseline)}`] : []),
      ...(completion.replacements.length === 0
        ? ["No tested single swap raises the score."]
        : completion.replacements.map(
            (swap) =>
              `• Replace ${view.includePlayerNames ? `**${view.playerNames[swap.removePlayerTag] ?? swap.removePlayerTag}**` : "one member"} (${compact(swap.removeWeight)}${swap.removeWeightSource === "evidence" ? "" : ", assumed"}) with a ${bucketName(swap.addBucket)}-weight account (~${compact(swap.addWeight)}): total ${compact(baseline.context.totalWeight - swap.removeWeight + swap.addWeight)}, similar ${baseline.similarCount} → ${baseline.similarCount + swap.similarCountDelta}, score ${baseline.score.toFixed(3)} → ${swap.score.toFixed(3)}`,
          )),
      ...(completion.replacements.length > 0
        ? ["Each swap is tested on its own, not combined. Ranked by score; the similar count can move differently."]
        : []),
    ]),
  });
  return fields;
}

function warFields(view: CompoAdviceView, score: CompoRosterScore): CompoAdviceField[] {
  if (score.status === "UNKNOWN") {
    return [{ name: "War roster score", value: `Not scored. ${unscoredReason(view, score.reason)}` }];
  }
  const estimated = view.roster.estimatedWeightCount;
  return [
    {
      name: estimated > 0 ? "War roster score (conditional)" : "War roster score (factual)",
      value: limited([
        ...scoreLines(score),
        ...(estimated > 0 ? [`Includes ${estimated} estimated weight(s).`] : []),
        "Recruitment and replacement advice is in ACTUAL mode.",
      ]),
    },
  ];
}

/** Purpose: every field of one advice embed, in reading order. */
export function buildCompoAdviceFields(view: CompoAdviceView): CompoAdviceField[] {
  const fields = [rosterField(view)];
  if (view.reference.status === "UNAVAILABLE") {
    fields.push({ name: "Advice unavailable", value: referenceProblem(view.reference) });
    return fields;
  }
  if (view.completion) fields.push(...actualFields(view, view.completion));
  if (!view.warSnapshotConsistent) {
    fields.push({
      name: "War roster score",
      value: "Not scored. The war roster summary and its member rows disagree. Refresh the data first.",
    });
  }
  if (view.warScore) fields.push(...warFields(view, view.warScore));
  fields.push({
    name: "Reference",
    value: [
      `Age ${view.reference.ageDays} day(s), limit ${NATIVE_REFERENCE_PROVISIONAL_MAX_AGE_DAYS}`,
      `Coverage: ${view.reference.rosterCount} real rosters from other clans${view.reference.totalWeightRange ? `, totals ${range(view.reference.totalWeightRange.min, view.reference.totalWeightRange.max)}` : ""}`,
      "Provisional relative similarity. Not a matchmaking probability or a restriction.",
    ].join("\n"),
  });
  return fields;
}
