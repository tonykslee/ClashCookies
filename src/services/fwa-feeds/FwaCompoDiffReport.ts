import { buildCompoComparisonRows, findCompoReferenceBand, isCompoReferenceBandSupported, type CompoComparisonRow } from "../../helper/compoAdviceComparison";
import { compoHealthLabel } from "../../helper/compoAdviceHealth";
import {
  COMPO_ROSTER_SIZE,
  COMPO_SCORING_MIN_REFERENCE_ROSTERS,
  compareCompleteCompoLineups,
  createCompoRosterScorer,
  type CompoReferencePopulation,
  type CompoScoringMember,
} from "../../helper/compoRosterScoring";
import { ACTIVE_COMPO_WEIGHT_SCHEME, classifyCompoWeight, deriveNativeBucketRegistry } from "../../helper/compoWeightScheme";
import { isNativeReferenceExpired } from "../../helper/nativeHeatMapRefExpiry";
import { validateRetainedObservationMembers } from "../NativeHeatMapRefObservationCandidateService";
import {
  buildEpisodes, classifyOpponent, pairEpisodes,
  type ExactWarRecord, type OpponentClass, type SightingRecord,
} from "./FwaMatchupEvidenceAnalysis";
import { normalizeFwaTag } from "./normalize";

type Observation = Parameters<typeof validateRetainedObservationMembers>[0];
type Class = "FWA" | "BL" | "MM" | "unknown";
const CLASSES: readonly Class[] = ["FWA", "BL", "MM", "unknown"];
const MIN_OBSERVED_EPISODES_FOR_DESCRIPTIVE_PREVIEW = COMPO_SCORING_MIN_REFERENCE_ROSTERS;

export type FwaCompoDiffEvidence = {
  clanTag: string;
  current: readonly CompoScoringMember[];
  swap: { removePlayerTag: string; add: CompoScoringMember };
  from: Date;
  through: Date;
  reference: CompoReferencePopulation;
  sharedTarget: { provenance: "synthetic_fixture"; weights: readonly number[] } | null;
  sightings: readonly SightingRecord[];
  observations: readonly Observation[];
  wars: readonly ExactWarRecord[];
  registryNow: ReadonlyMap<string, { active: boolean; firstSeenAt: Date }>;
};

type EvidenceCounts = {
  denominator: number;
  distinctClans: number;
  distinctOpponents: number;
  byClass: Record<Class, { count: number; share: number | null }>;
};

type CompositionDiff = {
  currentTotalWeight: number;
  proposedTotalWeight: number;
  target: "synthetic_shared" | "unavailable";
  rows: CompoComparisonRow[];
};

export type FwaCompoDiffReport =
  | { status: "unavailable"; reason: string; composition?: CompositionDiff }
  | {
      status: "insufficient" | "descriptive_only";
      band: { min: number; max: number };
      composition: CompositionDiff;
      current: EvidenceCounts;
      proposed: EvidenceCounts;
      sharedEpisodes: number;
      exclusions: { ambiguousEpisode: number; missingOrInvalidRoster: number; outsideBand: number };
    };

function targetCounts(target: FwaCompoDiffEvidence["sharedTarget"]): Record<string, number> | null {
  if (target?.provenance !== "synthetic_fixture" || target.weights.length !== COMPO_ROSTER_SIZE) return null;
  const scheme = ACTIVE_COMPO_WEIGHT_SCHEME;
  const counts = Object.fromEntries(deriveNativeBucketRegistry(scheme).map(({ id }) => [id, 0]));
  for (const weight of target.weights) {
    if (!Number.isSafeInteger(weight) || weight <= 0) return null;
    const range = classifyCompoWeight(scheme, weight);
    const id = scheme.bands.find((band) => band.bucket === range)?.nativeBucketId;
    if (!id) return null;
    counts[id] = counts[id]! + 1;
  }
  return counts;
}

function evidenceClass(value: OpponentClass): Class {
  switch (value) {
    case "FWA": return "FWA";
    case "BLACKLIST_REGISTERED_AT_CAPTURE":
    case "RECORDED_BL_WAR": return "BL";
    case "RECORDED_MISMATCH_WAR": return "MM";
    // A later registry entry is not evidence of status on the observation date.
    case "BLACKLIST_REGISTERED_LATER":
    case "FWA_AND_REGISTERED":
    case "UNCLASSIFIED": return "unknown";
  }
}

type Match = { evidence: Class; clan: string; opponent: string };
function summarize(matches: Map<string, Match[]>): EvidenceCounts {
  const totals: Record<Class, number> = { FWA: 0, BL: 0, MM: 0, unknown: 0 };
  const clans = new Set<string>();
  const opponents = new Set<string>();
  for (const sides of matches.values()) {
    const classes = new Set(sides.map((side) => side.evidence));
    // Reciprocal rows may contribute one event, not two; disagreement stays unknown.
    totals[classes.size === 1 ? sides[0]!.evidence : "unknown"] += 1;
    for (const side of sides) {
      clans.add(side.clan);
      opponents.add(side.opponent);
    }
  }
  return {
    denominator: matches.size,
    distinctClans: clans.size,
    distinctOpponents: opponents.size,
    byClass: Object.fromEntries(CLASSES.map((label) => [
      label, { count: totals[label], share: matches.size ? totals[label] / matches.size : null },
    ])) as EvidenceCounts["byClass"],
  };
}

/** Offline preview only: no recommendations, writes, queries, or operational hooks. */
export function buildFwaCompoDiffReport(input: FwaCompoDiffEvidence): FwaCompoDiffReport {
  const unavailable = (reason: string): FwaCompoDiffReport => ({ status: "unavailable", reason });
  const clanTag = normalizeFwaTag(input.clanTag);
  const remove = normalizeFwaTag(input.swap.removePlayerTag);
  const added = normalizeFwaTag(input.swap.add.playerTag);
  const from = input.from.getTime();
  const through = input.through.getTime();
  if (!Number.isFinite(from) || !Number.isFinite(through) || from >= through) return unavailable("invalid evidence window");
  if (!clanTag || !remove || !added || input.current.filter((member) => normalizeFwaTag(member.playerTag) === remove).length !== 1
    || input.current.some((member) => normalizeFwaTag(member.playerTag) === added)) {
    return unavailable("the swap must replace exactly one existing account with a different account");
  }
  const refDate = new Date(input.reference.provenance.evaluationAtIso);
  const publishedAt = Date.parse(input.reference.provenance.publishedAtIso ?? "");
  if (input.reference.provenance.expired || isNativeReferenceExpired(refDate, input.through)
    || refDate.getTime() > through || !Number.isFinite(publishedAt) || publishedAt > through) {
    return unavailable("the supplied FWA reference is not eligible at the fixture cutoff");
  }
  const proposed = input.current.map((member) => normalizeFwaTag(member.playerTag) === remove ? input.swap.add : member);
  const scorer = createCompoRosterScorer(input.reference, { excludeClanTag: clanTag });
  const before = scorer.evaluate(input.current);
  const after = scorer.evaluate(proposed);
  if (before.status !== "SCORED" || after.status !== "SCORED") {
    return unavailable("FWA comparison needs two complete, supported lineups and an eligible reference cohort");
  }
  const label = compoHealthLabel(after.similarShare);
  if (label !== "Strong" && label !== "Comfortable") {
    return unavailable("the proposed lineup does not meet the existing provisional FWA compatibility guideline");
  }

  const beforeWeights = input.current.map((member) => member.weight!);
  const afterWeights = proposed.map((member) => member.weight!);
  const targets = targetCounts(input.sharedTarget);
  const composition: CompositionDiff = {
    currentTotalWeight: before.context.totalWeight,
    proposedTotalWeight: after.context.totalWeight,
    target: targets ? "synthetic_shared" : "unavailable",
    rows: buildCompoComparisonRows({
      scheme: ACTIVE_COMPO_WEIGHT_SCHEME,
      current: beforeWeights,
      projected: afterWeights,
      currentVerified: true,
      band: targets ? { targets } : null,
    }),
  };
  const bands = input.reference.bands ?? [];
  const band = findCompoReferenceBand(bands, before.context.totalWeight);
  if (!band || !isCompoReferenceBandSupported(band)
    || band !== findCompoReferenceBand(bands, after.context.totalWeight)) {
    return { status: "unavailable", reason: "observed outcomes require one common supported reference total-weight band", composition };
  }
  const current = new Map<string, Match[]>();
  const next = new Map<string, Match[]>();
  const exclusions = { ambiguousEpisode: 0, missingOrInvalidRoster: 0, outsideBand: 0 };
  const bounded = input.sightings.filter((row) => row.firstSeenAt.getTime() <= through);
  const byId = new Map(bounded.map((row) => [row.id, row]));
  const observations = new Map(input.observations.map((row) => [row.id, row]));
  if (byId.size !== bounded.length || observations.size !== input.observations.length) {
    return unavailable("duplicate retained evidence identifiers");
  }
  const paired = pairEpisodes(buildEpisodes(bounded), input.wars.filter((war) =>
    war.warStartTime.getTime() <= through && (war.warEndTime?.getTime() ?? Infinity) <= through,
  ));
  const episodesByFirst = new Map(paired.map((row) => [row.episode.firstSightingId, row]));
  for (const { episode, certainty, exactWar, reciprocalFirstSightingId } of paired) {
    const first = byId.get(episode.firstSightingId);
    if (!first?.clanInCatalog || episode.clanTag === clanTag || episode.firstSeenAt.getTime() < from) continue;
    const counterpart = reciprocalFirstSightingId ? episodesByFirst.get(reciprocalFirstSightingId) : null;
    if (certainty === "AMBIGUOUS" || episode.join === "UNCERTAIN_SAME_OPPONENT"
      || counterpart?.certainty === "AMBIGUOUS" || counterpart?.episode.join === "UNCERTAIN_SAME_OPPONENT") {
      exclusions.ambiguousEpisode += 1;
      continue;
    }
    const observation = observations.get(first.observationId);
    if (!observation || normalizeFwaTag(observation.clanTag) !== episode.clanTag) {
      exclusions.missingOrInvalidRoster += 1;
      continue;
    }
    const validated = validateRetainedObservationMembers(observation);
    // No current, estimated, or deferred weights are used to fill the retained war roster.
    const weights = validated.members.map((member) => member.rawWeight ?? 0);
    const beforeMatch = compareCompleteCompoLineups(beforeWeights, weights);
    const afterMatch = compareCompleteCompoLineups(afterWeights, weights);
    if (validated.reasonCode || !beforeMatch || !afterMatch) {
      exclusions.missingOrInvalidRoster += 1;
      continue;
    }
    const total = weights.reduce((sum, weight) => sum + weight, 0);
    if (total < band.weightMinInclusive || total > band.weightMaxInclusive) {
      exclusions.outsideBand += 1;
      continue;
    }
    const classification = evidenceClass(classifyOpponent({
      first, exactWar, registryNow: input.registryNow.get(episode.opponentTag) ?? null,
    }));
    const key = JSON.stringify(reciprocalFirstSightingId
      ? [episode.firstSightingId, reciprocalFirstSightingId].sort() : [episode.firstSightingId]);
    const match = { evidence: classification, clan: episode.clanTag, opponent: episode.opponentTag };
    for (const [similar, collection] of [[beforeMatch.similar, current], [afterMatch.similar, next]] as const) {
      if (similar) collection.set(key, [...(collection.get(key) ?? []), match]);
    }
  }
  const currentCounts = summarize(current);
  const nextCounts = summarize(next);
  // Preview display floor only, not a statistically adequate sample size.
  const thin = [currentCounts, nextCounts].some((row) =>
    row.denominator < MIN_OBSERVED_EPISODES_FOR_DESCRIPTIVE_PREVIEW || row.distinctClans < 2 || row.distinctOpponents < 2
    || row.byClass.unknown.count === row.denominator,
  );
  return {
    status: thin ? "insufficient" : "descriptive_only",
    band: { min: band.weightMinInclusive, max: band.weightMaxInclusive },
    composition,
    current: currentCounts, proposed: nextCounts,
    sharedEpisodes: [...current.keys()].filter((key) => next.has(key)).length,
    exclusions,
  };
}

function compositionLines(composition: CompositionDiff): string[] {
  return [
    composition.target === "synthetic_shared"
      ? "Ref: one fixed synthetic blacklist target (fixture only; not validated)"
      : "Ref: shared blacklist target unavailable",
    `Total weight: ${composition.currentTotalWeight} → ${composition.proposedTotalWeight}`,
    "Composition: Weight bucket | Now | Proj | Ref | Diff (Proj − Ref)",
    ...composition.rows.map((bucket) => [
      bucket.label, bucket.current, bucket.projected ?? "n/a", bucket.reference ?? "n/a",
      bucket.delta === null ? "n/a" : bucket.delta > 0 ? `+${bucket.delta}` : bucket.delta,
    ].join(" | ")),
  ];
}

export function formatFwaCompoDiffReport(report: FwaCompoDiffReport): string {
  const header = "Blacklist composition diff — offline observations, not matchmaking odds";
  if (report.status === "unavailable") return [
    header, ...(report.composition ? compositionLines(report.composition) : []), `Unavailable: ${report.reason}`,
  ].join("\n");
  const row = (label: string, counts: EvidenceCounts) => [
    `${label}: ${counts.denominator} comparable episodes; ${counts.distinctClans} clans; ${counts.distinctOpponents} opponents`,
    CLASSES.map((kind) => {
      const entry = counts.byClass[kind];
      return `${kind} ${entry.count} (${entry.share === null ? "n/a" : (entry.share * 100).toFixed(1) + "%"})`;
    }).join(" | "),
  ];
  return [
    header,
    ...compositionLines(report.composition),
    "",
    "Observed outcomes (separate from the shared target)",
    report.status === "insufficient" ? "Insufficient evidence for comparison beyond these counts." : "Descriptive only; no swap recommendation.",
    `Common analysis total-weight band: ${report.band.min}–${report.band.max}`,
    ...row("Current lineup", report.current),
    ...row("Proposed lineup", report.proposed),
    `Shared episodes: ${report.sharedEpisodes}`,
    `Excluded side episodes: ${report.exclusions.ambiguousEpisode} ambiguous; ${report.exclusions.missingOrInvalidRoster} missing/invalid weights; ${report.exclusions.outsideBand} outside band.`,
    "BL/MM may be exact-bound recorded war labels, not proof of leader confirmation. Unknown stays in each denominator.",
    "Counts reflect captured episodes only; coverage, repeated clans and shared samples can bias the shares.",
  ].join("\n");
}
