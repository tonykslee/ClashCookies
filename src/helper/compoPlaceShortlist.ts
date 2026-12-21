import { escapeMarkdown } from "discord.js";
import { compoPlacementConfidence, type CompoPlacementClan } from "./compoPlacement";
import { describePlacementUnknownReason, type CompoPlaceField } from "./compoPlaceRender";
import { ACTIVE_COMPO_WEIGHT_SCHEME, classifyCompoWeight } from "./compoWeightScheme";
import type { CompoReplacementCandidate } from "../services/CompoReplacementService";

export type PlacementCandidateEvidence = {
  nonLeader: boolean;
  inactiveDays: number | null;
  noAttackWars: boolean;
  knownUnlinked: boolean;
  linkKnown: boolean;
};

/** Unknown role fails closed. 'admin' is the game/API name for clan elder. */
export function isStaffPlacementCandidateRole(role: unknown): boolean {
  return ["member", "elder", "admin", "eld", "mem"].includes(String(role ?? "").trim().toLowerCase());
}

const SHORTLIST_ROWS = 6;
const MAX_TIED_INLINE = 3;
const MIN_GAIN = 1e-9;
type Option = {
  stage: number;
  order: number;
  gain: number;
  lines: string[];
  ties?: number;
};

const clean = (input: string) => escapeMarkdown(
  [...input].map((character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127 ? " " : character).join("").slice(0, 60),
).replace(/@/g, "@\u200b");

export function nativePlacementBucket(bucket: string | null): string | null {
  return ACTIVE_COMPO_WEIGHT_SCHEME.bands.find((band) => band.bucket === bucket)?.nativeBucketId ?? null;
}

export function eligibleFillerBucket(clan: CompoPlacementClan, outgoingWeight: number, incomingBucket: string): string | null {
  const outgoingBucket = nativePlacementBucket(classifyCompoWeight(ACTIVE_COMPO_WEIGHT_SCHEME, outgoingWeight));
  if (incomingBucket === outgoingBucket) return "same-band filler";
  if (!outgoingBucket) return null;
  const target = clan.targetEvidence?.target[outgoingBucket];
  return target != null && (clan.targetEvidence?.actual[outgoingBucket] ?? 0) > target ? "overfull-band filler" : null;
}

function swapReason(clan: CompoPlacementClan, player: CompoReplacementCandidate, incomingBucket: string): { stage: number; label: string } | null {
  const evidence = player.shortlist;
  const effect = player.compositionEffect;
  if (!evidence?.nonLeader || !effect || effect.conditional || effect.gain < 0) return null;
  const filler = player.reasons.filler ? eligibleFillerBucket(clan, player.resolvedWeight, incomingBucket) : null;
  if (filler) return { stage: 1, label: filler };
  if (effect.gain <= MIN_GAIN) return null;
  if (evidence.noAttackWars || evidence.inactiveDays !== null) {
    return { stage: 2, label: evidence.noAttackWars ? "no attacks in 3 wars" : `${evidence.inactiveDays}d inactive` };
  }
  if (player.violationCount30d > 0) {
    return { stage: 3, label: `${player.violationCount30d} confirmed violation${player.violationCount30d === 1 ? "" : "s"}/30d` };
  }
  if (!evidence.linkKnown) return null;
  return evidence.knownUnlinked
    ? { stage: 5, label: "unlinked" }
    : { stage: 4, label: "improves fit" };
}

function scoreChange(before: number, after: number): string {
  if (after === before) return "fit unchanged";
  if (after > before) return "improves fit";
  return after >= before * 0.9 ? "slightly lower fit" : "lower fit";
}

/** Explain the first observed blocker without claiming that resolving it guarantees a fit. */
function openingNeedsReview(clan: CompoPlacementClan, target: number | null | undefined, projected: number | null): string {
  if (clan.membership !== "confirmed") return "Refresh Data to confirm the roster";
  if (clan.verdict === "unknown") {
    return describePlacementUnknownReason(clan) ?? "fit could not be checked; review details";
  }
  if (clan.basis === "conditional") return "verify the weights used for this estimate";
  if (clan.returners?.openSlotsAfterReturn === 0) return "CWL returners may take the remaining spots";
  if (clan.unverifiedAbsentees !== 0) return "confirm who is coming back from CWL";
  if (clan.returners?.fit?.basis === "conditional") return "verify the CWL returners' weights";
  if (clan.returners?.fit?.fits === false) return "fit drops if CWL returners come back";
  if (clan.returners && !clan.returners.fit) return "fit could not be checked with CWL returners";
  if (target == null) return "no reliable target for this band";
  if (projected === null) return "verify the current weight-band count";
  return "fit could not be checked; review details";
}

/** Present the strongest stage first and keep identities private; the full explorer owns overflow. */
export function buildActionableCompoPlaceFields(input: {
  clans: readonly CompoPlacementClan[];
  candidates: readonly CompoReplacementCandidate[];
  labels: ReadonlyMap<string, string>;
  incomingBucket: string | null;
  allowNames: boolean;
}): CompoPlaceField[] {
  const options: Option[] = [];
  const unconfirmed: string[] = [];
  const byClan = new Map<string, CompoReplacementCandidate[]>();
  for (const player of input.candidates) {
    const players = byClan.get(player.clanTag) ?? [];
    players.push(player);
    byClan.set(player.clanTag, players);
  }
  const bucket = nativePlacementBucket(input.incomingBucket);
  for (const [order, clan] of input.clans.entries()) {
    const label = clean(input.labels.get(clan.clanTag) ?? clan.clanName);
    if (clan.availability === "vacancy" && (clan.vacancyCount ?? 0) > 0) {
      const target = bucket ? clan.targetEvidence?.target[bucket] : null;
      const actual = bucket ? clan.targetEvidence?.actual[bucket] : null;
      const projected = actual == null ? null : actual + 1;
      // Bucket tolerance decides a genuine slot; the old score threshold remains for other consumers
      // and for CWL-returner confidence. Describe a lower score rather than discarding the opening.
      if (clan.membership === "confirmed" && clan.verdict !== "unknown" && clan.vacancy && bucket && target != null && projected != null &&
          projected <= target + 1 && compoPlacementConfidence(clan) === "supported") {
        options.push({ stage: 0, order, gain: clan.vacancy.retainedShare,
          lines: [`**${label}** · ${clan.vacancyCount} open · ${bucket} ${projected}/${target} · ${scoreChange(clan.vacancy.beforeScore, clan.vacancy.afterScore)}`] });
      } else {
        const reason = target != null && projected != null && projected > target + 1 ? `${bucket} would be ${projected}/${target}`
          : openingNeedsReview(clan, target, projected);
        unconfirmed.push(`**${label}** · ${clan.vacancyCount} open · ${reason}`);
      }
      continue;
    }
    if (!bucket || clan.availability !== "replacement" || clan.verdict === "unknown" ||
        clan.basis !== "evidence" || !clan.baseline) continue;
    const swaps = new Map(clan.swaps.map((swap) => [swap.removePlayerTag.replace(/^#/, ""), swap]));
    const candidates = (byClan.get(clan.clanTag) ?? []).flatMap((player) => {
      const reason = swapReason(clan, player, bucket);
      const swap = swaps.get(player.playerTag.replace(/^#/, ""));
      return reason && swap ? [{ player, reason, swap }] : [];
    }).sort((left, right) => left.reason.stage - right.reason.stage ||
      right.swap.proportionalGain - left.swap.proportionalGain ||
      left.player.playerTag.localeCompare(right.player.playerTag));
    const best = candidates[0];
    if (!best) continue;
    const ties = candidates.filter((entry) =>
      entry.reason.stage === best.reason.stage && Math.abs(entry.swap.proportionalGain - best.swap.proportionalGain) <= MIN_GAIN);
    const effect = scoreChange(clan.baseline.score, best.swap.score);
    const lines = input.allowNames
      ? ties.slice(0, MAX_TIED_INLINE).map(({ player, reason }) =>
        `**${label}** · ${clean(player.playerName)} \`${player.playerTag}\` · ${reason.label === effect ? effect : `${reason.label} · ${effect}`}`)
      : [`**${label}** · replacement available · ${effect}`];
    options.push({ stage: best.reason.stage, order, gain: best.swap.proportionalGain, lines, ties: input.allowNames ? ties.length : undefined });
  }
  options.sort((left, right) => left.stage - right.stage || right.gain - left.gain || left.order - right.order);
  const lines: string[] = [];
  let hiddenTiedPlayers = false;
  for (const option of options) {
    const shown = option.lines.slice(0, SHORTLIST_ROWS - lines.length);
    lines.push(...shown);
    const tieCount = option.ties ?? 0;
    if (tieCount > 1 && shown.length < tieCount) hiddenTiedPlayers = true;
  }
  if (hiddenTiedPlayers) lines.push("More tied players: Show replacements → All");
  const fields: CompoPlaceField[] = [];
  if (lines.length) fields.push({ name: "Best options", value: lines.join("\n") });
  if (unconfirmed.length) fields.push({ name: "Other openings", value: unconfirmed.slice(0, 3).join("\n") });
  return fields;
}
