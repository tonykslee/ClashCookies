import { escapeMarkdown } from "discord.js";
import type { CompoPlacementClan } from "./compoPlacement";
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
  if (evidence.noAttackWars || evidence.inactiveDays !== null || (evidence.linkKnown && evidence.knownUnlinked)) {
    return {
      stage: 2,
      label: evidence.noAttackWars
        ? "no attacks in 3 wars"
        : evidence.inactiveDays !== null
          ? `${evidence.inactiveDays}d inactive`
          : "unlinked",
    };
  }
  if (effect.gain <= MIN_GAIN) return null;
  if (player.violationCount30d > 0) {
    return { stage: 3, label: `${player.violationCount30d} confirmed violation${player.violationCount30d === 1 ? "" : "s"}/30d` };
  }
  if (!evidence.linkKnown) return null;
  return { stage: 4, label: "improves fit" };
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
      // Bucket tolerance uses the actual roster; other consumers can still model hypothetical changes.
      if (clan.membership === "confirmed" && clan.verdict !== "unknown" && clan.vacancy && bucket && target != null && projected != null &&
          projected <= target + 1 && clan.basis === "evidence") {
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

export type CompoPlacePreferenceView = "recommended" | "composition" | "blacklist" | "inactivity";

/** Compact, evidence-backed page contents for the four placement carousel modes. */
export function buildCompoPlacePreferenceFields(input: {
  view: CompoPlacePreferenceView;
  clans: readonly CompoPlacementClan[];
  candidates: readonly CompoReplacementCandidate[];
  labels: ReadonlyMap<string, string>;
  incomingBucket: string | null;
  allowNames: boolean;
}): CompoPlaceField[] {
  const bucket = nativePlacementBucket(input.incomingBucket);
  const label = (clan: CompoPlacementClan) => clean(input.labels.get(clan.clanTag) ?? clan.shortName ?? clan.clanName);
  const signed = (n: number) => n > 0 ? `+${n}` : String(n);
  if (input.view === "blacklist") {
    return [{ name: "Blacklist preference unavailable", value: "This placement evaluation has no validated fixed blacklist target; blacklist preference is unavailable." }];
  }
  if (input.view === "recommended") {
    const vacancyRows = input.clans.filter((clan) => clan.availability === "vacancy" && (clan.vacancyCount ?? 0) > 0)
      .map((clan) => {
        const actual = bucket ? clan.targetEvidence?.actual[bucket] : undefined;
        const target = bucket ? clan.targetEvidence?.target[bucket] : undefined;
        const delta = actual !== undefined && target != null ? ` · compo ${signed(actual - target)}` : " · compo ?";
        return `**${label(clan)}** · ${clan.vacancyCount} open${delta}`;
      });
    const actionable = buildActionableCompoPlaceFields(input);
    const ranked = actionable.filter((field) => field.name === "Best options").flatMap((field) => field.value.split("\n"));
    const otherOpenings = actionable.filter((field) => field.name === "Other openings").flatMap((field) => field.value.split("\n"));
    const unknowns = input.clans.filter((clan) => clan.verdict === "unknown")
      .map((clan) => `**${label(clan)}** · ${describePlacementUnknownReason(clan) ?? "fit unavailable"}`);
    return [{
      name: `Recommended · Vacancies ${vacancyRows.length}`,
      value: [
        "**Recommended**",
        ...(ranked.length ? ranked.slice(0, 5) : ["No confirmed recommendation"]),
        "",
        "**Vacancies**",
        ...(vacancyRows.length ? vacancyRows.slice(0, 5) : ["No verified open slots."]),
        ...(otherOpenings.length ? ["", "**Needs review**", ...otherOpenings.slice(0, 3)] : []),
        ...(unknowns.length ? ["", "**Unavailable**", ...unknowns.slice(0, 3)] : []),
        ...(unknowns.length > 3 || otherOpenings.length > 3 || ranked.length > 5 || vacancyRows.length > 5 ? ["More detail: Show replacements"] : []),
      ].join("\n"),
    }];
  }
  if (input.view === "composition") {
    const clans = input.clans.filter((clan) => clan.verdict !== "unknown" && bucket && clan.targetEvidence?.target[bucket] != null)
      .map((clan) => ({ clan, delta: clan.targetEvidence!.actual[bucket!] - clan.targetEvidence!.target[bucket!]! }))
      .sort((a, b) => a.delta - b.delta || label(a.clan).localeCompare(label(b.clan)));
    const byTag = new Map(input.candidates.map((player) => [`${player.clanTag}:${player.playerTag.replace(/^#/, "")}`, player]));
    const rows = clans.slice(0, 8).map(({ clan, delta }) => {
      const deltaText = `compo ${signed(delta)}`;
      if (clan.availability !== "replacement" || clan.verdict === "unknown" || !clan.baseline) return `**${label(clan)}** · ${deltaText} · ${clan.vacancyCount ?? 0} open`;
      const best = clan.swaps.filter((swap) => swap.beneficial).flatMap((swap) => {
        const player = byTag.get(`${clan.clanTag}:${swap.removePlayerTag.replace(/^#/, "")}`);
        const reason = player && bucket ? swapReason(clan, player, bucket) : null;
        return player && reason ? [{ player, reason }] : [];
      }).sort((a, b) => a.reason.stage - b.reason.stage ||
        (b.player.compositionEffect?.gain ?? 0) - (a.player.compositionEffect?.gain ?? 0) ||
        a.player.playerTag.localeCompare(b.player.playerTag))[0]?.player;
      const replacement = best ? input.allowNames ? ` · replace ${clean(best.playerName)} \`${clean(best.playerTag)}\`` : " · replacement available" : " · no safe replacement evidence";
      return `**${label(clan)}** · ${deltaText}${replacement}`;
    });
    const unknowns = input.clans.filter((clan) => clan.verdict === "unknown")
      .slice(0, 3)
      .map((clan) => `**${label(clan)}** · target unavailable · ${describePlacementUnknownReason(clan) ?? "fit unavailable"}`);
    const body = [...rows, ...unknowns];
    if (clans.length + input.clans.filter((clan) => clan.verdict === "unknown").length > body.length) body.push("More detail: Show replacements");
    return [{ name: "Composition · most under target first", value: body.length ? body.join("\n") : "Composition target data unavailable." }];
  }
  const byTag = new Map(input.candidates.map((player) => [`${player.clanTag}:${player.playerTag.replace(/^#/, "")}`, player]));
  const options: Array<{ clan: CompoPlacementClan; player: CompoReplacementCandidate; priority: number; reason: string; gain: number }> = [];
  for (const clan of input.clans) {
    if (clan.availability !== "replacement" || clan.verdict === "unknown") continue;
    for (const swap of clan.swaps) {
      const player = byTag.get(`${clan.clanTag}:${swap.removePlayerTag.replace(/^#/, "")}`);
      if (!player?.shortlist?.nonLeader || !player.compositionEffect || player.compositionEffect.conditional || player.compositionEffect.gain < 0) continue;
      const filler = player.reasons.filler && bucket ? eligibleFillerBucket(clan, player.resolvedWeight, bucket) : null;
      const inactive = player.shortlist.noAttackWars || player.shortlist.inactiveDays !== null;
      const unlinked = player.shortlist.linkKnown && player.shortlist.knownUnlinked;
      const violation = player.violationCount30d > 0;
      if (!filler && !inactive && !unlinked && !violation) continue;
      const priority = filler ? 0 : inactive || unlinked ? 1 : violation ? 2 : 3;
      const reason = filler ?? (inactive ? player.shortlist.noAttackWars ? "3 wars, no attacks" : `${player.shortlist.inactiveDays}d inactive` : unlinked ? "unlinked" : `${player.violationCount30d} violations/30d`);
      options.push({ clan, player, priority, reason, gain: player.compositionEffect.gain });
    }
  }
  options.sort((a, b) => a.priority - b.priority || b.gain - a.gain || a.player.playerTag.localeCompare(b.player.playerTag));
  const rows = options.slice(0, 8).map(({ clan, player, reason, gain }) =>
    `**${label(clan)}** · ${input.allowNames ? `${clean(player.playerName)} \`${clean(player.playerTag)}\` · ` : ""}${reason} · compo impact ${gain > 0 ? "+" : ""}${gain.toFixed(3)}`);
  return [{ name: "Inactivity + composition", value: rows.join("\n") || "No confirmed inactive, unlinked, filler, or violation replacement candidates." }];
}
