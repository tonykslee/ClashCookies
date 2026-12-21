/**
 * Purpose: the words of `/compo place` (#2163). Pure: it formats an already computed placement result and decides
 * nothing. It names no player, facts and what-ifs are labelled apart, and a score is only relative similarity to real
 * reference rosters, never a matchmaking chance.
 */
import type {
  CompoPlacementClan,
  CompoPlacementReturners,
} from "./compoPlacement";
import { compoPlacementConfidence } from "./compoPlacement";
import { referenceProblem } from "./compoAdviceRender";
import { COMPO_ROSTER_SIZE } from "./compoRosterScoring";
import { NATIVE_REFERENCE_PROVISIONAL_MAX_AGE_DAYS } from "./nativeHeatMapRefExpiry";
import type { CompoPlacementResult } from "../services/CompoPlacementService";

export type CompoPlaceObservation = {
  label: string;
  membership: string;
  memberCount: number;
  /** Members whose weight is in exactly the incoming account's weight band, not its grouped display column. */
  sameBandCount: number;
  unknownWeightCount: number;
  unclassifiedWeightCount: number;
  fallbackWeightCount: number;
  observedAt: Date | null;
};

export type CompoPlaceField = { name: string; value: string };

/** A weight band is a weight range, not a town hall. */
const bandName = (bucket: string): string => `${bucket.replace(/_OR_LOWER$/, "-or-lower")}-weight`;
const compact = (weight: number): string => `${Number((weight / 1_000).toFixed(1))}k`;
const score = (value: number): string => value.toFixed(3);

function observationLine(observation: CompoPlaceObservation, bucket: string | null): string {
  const confirmed = observation.membership === "confirmed";
  return [
    confirmed
      ? `${observation.label} — ${observation.memberCount}/${COMPO_ROSTER_SIZE}`
      : `${observation.label} — member list ${observation.membership} · ${observation.memberCount} rows on record · current total UNKNOWN`,
    ...(bucket
      ? [`observed ${observation.sameBandCount} ${bandName(bucket)}${confirmed ? "" : " (not complete)"}`]
      : []),
    ...(observation.unknownWeightCount > 0 ? [`unresolved ${observation.unknownWeightCount}`] : []),
    ...(observation.unclassifiedWeightCount > 0 ? [`outside supported ranges ${observation.unclassifiedWeightCount}`] : []),
    ...(observation.fallbackWeightCount > 0 ? [`fallback ${observation.fallbackWeightCount}`] : []),
    `source ${observation.observedAt ? `<t:${Math.floor(observation.observedAt.getTime() / 1000)}:R>` : "unavailable"}`,
  ].join(" · ");
}

function returnerNote(clan: CompoPlacementClan): string[] {
  if (clan.verdict === "unknown") return [];
  const unverified =
    clan.unverifiedAbsentees === null
      ? ["CWL returners could not be checked"]
      : clan.unverifiedAbsentees > 0
        ? [`${clan.unverifiedAbsentees} absent home member(s) with unknown whereabouts`]
        : [];
  if (!clan.returners) return unverified;
  return [...knownReturnerNote(clan.returners), ...unverified];
}

function knownReturnerNote(returners: CompoPlacementReturners): string[] {
  const { count, openSlotsAfterReturn, fit } = returners;
  const who = `${count} CWL returner(s)`;
  if (openSlotsAfterReturn === 0) return [`no slot left if all ${who} come back`];
  if (!fit) return [`${openSlotsAfterReturn} slot(s) stay open after ${who}, fit then not comparable`];
  return [
    `if ${who} come back (hypothetical): ${openSlotsAfterReturn} open, ${fit.fits ? "still fits" : "weaker fit"} ${score(fit.beforeScore)} → ${score(fit.afterScore)}`,
  ];
}

function vacancyLine(clan: CompoPlacementClan, label: string): string {
  if (clan.verdict === "unknown" || !clan.vacancy) return label;
  return [
    `**${label}** — ${clan.vacancyCount} open`,
    `best projected score ${score(clan.vacancy.beforeScore)} → ${score(clan.vacancy.afterScore)} with this account`,
    ...(clan.basis === "conditional" ? ["conditional"] : []),
    ...returnerNote(clan),
  ].join(" · ");
}

function replacementLine(clan: CompoPlacementClan, label: string): string {
  if (clan.verdict === "unknown" || !clan.baseline) return label;
  const [best] = clan.swaps;
  if (!best?.beneficial) {
    return `**${label}** — full; no single swap improves it${clan.basis === "conditional" ? " · conditional" : ""}`;
  }
  const { baseline } = clan;
  return [
    `**${label}** — replace one ${compact(best.removeWeight)}${best.removeWeightSource === "evidence" ? "" : " (assumed)"} account`,
    `similar rosters ${baseline.similarCount} → ${baseline.similarCount + best.similarCountDelta} of ${baseline.referenceCount}`,
    `score ${score(baseline.score)} → ${score(best.score)}`,
    `${clan.swaps.filter((swap) => swap.beneficial).length} account(s) worth replacing`,
    ...(clan.basis === "conditional" ? ["conditional"] : []),
  ].join(" · ");
}

export function describePlacementUnknownReason(clan: CompoPlacementClan): string | null {
  if (clan.verdict !== "unknown") return null;
  switch (clan.reason) {
    case "membership_unconfirmed":
      return `member list not proven current (${clan.membership})`;
    case "unknown_weight":
      return "a member has no confirmed weight";
    case "unsupported_weight":
      return "a member weight is outside every supported range";
    case "duplicate_player":
    case "invalid_player_identity":
      return "duplicate or invalid player tags";
    case "roster_over_capacity":
      return `more than ${COMPO_ROSTER_SIZE} members on record`;
    case "insufficient_reference":
      return "too few other clans in the reference";
    case "no_scorable_completion":
      return "no comparable completion could be built";
    case "simulation_unavailable":
      return clan.availability === "vacancy" ? "could not simulate adding this player" : "not every swap could be simulated";
    case "reference_expired":
      return "the composition reference is expired";
    case "invalid_scoring_policy":
    case "invalid_reference_population":
    case "reference_scheme_incompatible":
    case "reference_unavailable":
      return "the composition reference is unavailable";
    case "conflicting_weight_keys":
      return "conflicting weight records need checking";
    case "unsupported_incoming_weight":
      return "the incoming weight is outside supported ranges";
    default:
      return null;
  }
}

/** Purpose: the one sentence that says whether any clan suits the account, or why that cannot be said. */
export function buildCompoPlaceVerdict(result: CompoPlacementResult): string {
  if (result.incomingBucket === null) {
    return "**Not enough evidence:** no supported weight range contains this weight.";
  }
  if (result.outcome === "eligible") return "";
  if (result.outcome === "no_suitable_clan") {
    return "**No suitable clan:** every evaluated clan would be weaker with this account.";
  }
  return result.clans.length === 0
    ? "**Not enough evidence:** no tracked clans are available to evaluate."
    : "**Not enough evidence** to say whether a clan suits this account. Factual observations are still shown.";
}

/** Purpose: every field of the placement embed, in reading order. */
export function buildCompoPlaceFields(input: {
  result: CompoPlacementResult;
  observations: CompoPlaceObservation[];
  labels: ReadonlyMap<string, string>;
}): CompoPlaceField[] {
  const { result } = input;
  const label = (clan: CompoPlacementClan) => input.labels.get(clan.clanTag) ?? clan.clanName;
  const fields: CompoPlaceField[] = [];
  const add = (name: string, lines: string[]) => {
    if (lines.length > 0) fields.push({ name, value: lines.join("\n") });
  };
  add(
    "Factual observations",
    input.observations.length > 0
      ? input.observations.map((observation) => observationLine(observation, result.incomingBucket))
      : ["UNKNOWN — no tracked clans configured"],
  );

  if (result.reference?.status === "UNAVAILABLE") {
    add("Recommendations unavailable", [
      result.reference.reason === "not_activated"
        ? "Composition recommendations have not been enabled by an operator."
        : referenceProblem(result.reference),
    ]);
    return fields;
  }

  const vacancies = result.clans.filter((clan) => clan.availability === "vacancy");
  const full = result.clans.filter((clan) => clan.availability === "replacement");
  add(
    "Open slots — nobody has to leave",
    vacancies.filter((clan) => clan.verdict === "fits" && compoPlacementConfidence(clan) === "supported").map(
      (clan, index) => `${index + 1}. ${vacancyLine(clan, label(clan))}`,
    ),
  );
  add(
    "Open slots — conditional",
    vacancies.filter((clan) => clan.verdict === "fits" && compoPlacementConfidence(clan) === "conditional").map((clan) =>
      vacancyLine(clan, label(clan)),
    ),
  );
  add(
    "Open slots — weaker fit",
    vacancies.filter((clan) => clan.verdict === "does_not_fit").map((clan) => vacancyLine(clan, label(clan))),
  );
  add(
    "Replacements — full clans",
    full.filter((clan) => clan.verdict !== "unknown").map((clan) => replacementLine(clan, label(clan))),
  );
  add(
    "Not evaluated",
    result.clans.flatMap((clan) =>
      clan.verdict === "unknown"
        ? [`${label(clan)}${clan.vacancyCount ? ` — ${clan.vacancyCount} open` : ""} — ${describePlacementUnknownReason(clan) ?? `cannot be compared (\`${clan.reason}\`)`}`]
        : [],
    ),
  );
  if (result.reference?.status === "ELIGIBLE") {
    add("Reference", [
      `Age ${result.reference.ageDays} day(s), limit ${NATIVE_REFERENCE_PROVISIONAL_MAX_AGE_DAYS} · ${result.reference.rosterCount} real rosters, never the evaluated clan's own`,
      "Scores are provisional relative similarity, not a matchmaking probability or a restriction.",
    ]);
  }
  return fields;
}
