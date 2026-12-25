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

const MIN_GAIN = 1e-9;
type Option = {
  stage: number;
  order: number;
  gain: number;
  lines: string[];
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

function canRecommendVacancy(clan: CompoPlacementClan, bucket: string | null): boolean {
  if (!bucket || clan.availability !== "vacancy" || (clan.vacancyCount ?? 0) < 1 ||
      clan.membership !== "confirmed" || clan.verdict === "unknown" || !clan.vacancy || clan.basis !== "evidence") return false;
  const target = clan.targetEvidence?.target[bucket];
  const actual = clan.targetEvidence?.actual[bucket];
  const projected = actual == null ? null : actual + 1;
  return target != null && projected != null && projected <= target + 1;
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
      if (canRecommendVacancy(clan, bucket) && clan.verdict !== "unknown" && clan.vacancy &&
          bucket && projected != null && target != null) {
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
      ? ties.map(({ player, reason }) =>
        `**${label}** · ${clean(player.playerName)} \`${player.playerTag}\` · ${reason.label === effect ? effect : `${reason.label} · ${effect}`}`)
      : [`**${label}** · replacement available · ${effect}`];
    options.push({ stage: best.reason.stage, order, gain: best.swap.proportionalGain, lines });
  }
  options.sort((left, right) => left.stage - right.stage || right.gain - left.gain || left.order - right.order);
  const lines: string[] = [];
  for (const option of options) {
    lines.push(...option.lines);
  }
  const fields: CompoPlaceField[] = [];
  if (lines.length) fields.push({ name: "Best options", value: lines.join("\n") });
  if (unconfirmed.length) fields.push({ name: "Other openings", value: unconfirmed.join("\n") });
  return fields;
}

export type CompoPlacePreferenceView = "recommended" | "composition" | "blacklist" | "inactivity";

export type CompoPlaceBlacklistProfile = Readonly<{
  clanTag: string;
  blacklistType: "A" | "B" | "C" | null;
  acceptingRecruits: boolean | null;
}>;

/** Compact, evidence-backed page contents for the four placement carousel modes. */
export function buildCompoPlacePreferenceFields(input: {
  view: CompoPlacePreferenceView;
  clans: readonly CompoPlacementClan[];
  candidates: readonly CompoReplacementCandidate[];
  labels: ReadonlyMap<string, string>;
  incomingBucket: string | null;
  allowNames: boolean;
  blacklistProfiles?: readonly CompoPlaceBlacklistProfile[] | null;
  blacklistTypeText?: Readonly<Record<"A" | "B" | "C", string>>;
}): CompoPlaceField[] {
  const bucket = nativePlacementBucket(input.incomingBucket);
  const label = (clan: CompoPlacementClan) => clean(input.labels.get(clan.clanTag) ?? clan.shortName ?? clan.clanName);
  const signed = (n: number) => n > 0 ? `+${n}` : String(n);
  if (input.view === "blacklist") {
    const fitStatus = (clan: CompoPlacementClan) => clan.verdict === "unknown"
      ? "composition unknown"
      : `composition ${clan.verdict === "fits" ? "fits" : "does not fit"}${clan.basis === "conditional" ? " (conditional)" : ""}`;
    const vacancyStatus = (clan: CompoPlacementClan) => clan.vacancyCount === null
      ? "vacancies unknown"
      : `${clan.vacancyCount} ${clan.vacancyCount === 1 ? "vacancy" : "vacancies"}`;
    if (input.blacklistProfiles == null) {
      const placementFacts = input.clans.map((clan) =>
        `**${label(clan)}** · ${fitStatus(clan)} · ${vacancyStatus(clan)}`);
      return [
        {
          name: "Profile data unavailable",
          value: "Guild-specific type and recruiting status could not be loaded; both are unknown.",
        },
        {
          name: "Placement facts",
          value: placementFacts.length ? placementFacts.join("\n") : "No clans are in this placement context.",
        },
        {
          name: "About this view",
          value: "This view reports profile and placement facts only. It does not change placement ranking or guarantee a match.",
        },
      ];
    }
    const profiles = new Map(input.blacklistProfiles.map((profile) => [profile.clanTag, profile]));
    const recruitingStatus = (value: boolean | null | undefined) => value === true
      ? "accepting recruits"
      : value === false
        ? "not accepting recruits"
        : "recruiting not configured";
    const describe = (clan: CompoPlacementClan) => {
      const profile = profiles.get(clan.clanTag);
      return `**${label(clan)}** · ${fitStatus(clan)} · ${vacancyStatus(clan)} · ${recruitingStatus(profile?.acceptingRecruits)}`;
    };
    const fields: CompoPlaceField[] = (["A", "B", "C"] as const).map((type) => {
      const clans = input.clans.filter((clan) => profiles.get(clan.clanTag)?.blacklistType === type);
      return {
        name: `Type ${type}${input.blacklistTypeText ? ` — ${input.blacklistTypeText[type]}` : ""}`,
        value: clans.length ? clans.map(describe).join("\n") : "No clans configured for this type.",
      };
    });
    const unconfigured = input.clans.filter((clan) => !profiles.get(clan.clanTag)?.blacklistType);
    fields.push({
      name: "Type not configured",
      value: unconfigured.length ? unconfigured.map(describe).join("\n") : "All listed clans have a configured type.",
    });
    fields.push({
      name: "About this view",
      value: "Groups show this guild's configured clan types and current recruiting status. Composition and vacancies are factual placement evidence; types do not change placement ranking or guarantee a match.",
    });
    return fields;
  }
  if (input.view === "recommended") {
    const vacancyClans = input.clans.filter((clan) => clan.availability === "vacancy" && (clan.vacancyCount ?? 0) > 0);
    const vacancyRows = vacancyClans.map((clan) => {
      const actual = bucket ? clan.targetEvidence?.actual[bucket] : undefined;
      const target = bucket ? clan.targetEvidence?.target[bucket] : undefined;
      const delta = actual !== undefined && target != null ? ` · compo ${signed(actual - target)}` : " · compo ?";
      return `**${label(clan)}** · ${clan.vacancyCount} open${delta}`;
    });
    const recommendedVacancies = input.clans.filter((clan) => canRecommendVacancy(clan, bucket)).map((clan) => {
      const actual = clan.targetEvidence!.actual[bucket!]!;
      const target = clan.targetEvidence!.target[bucket!]!;
      return `**${label(clan)}** · ${clan.vacancyCount} open · ${input.incomingBucket} compo ${signed(actual - target)}`;
    });
    const recommendedTags = new Set(input.clans.filter((clan) => canRecommendVacancy(clan, bucket)).map((clan) => clan.clanTag));
    const otherVacancyRows = vacancyRows.filter((_, index) => !recommendedTags.has(vacancyClans[index]!.clanTag));
    const actionable = buildActionableCompoPlaceFields({
      ...input,
      clans: input.clans.filter((clan) => clan.availability !== "vacancy"),
    });
    const ranked = actionable.filter((field) => field.name === "Best options").flatMap((field) => field.value.split("\n"));
    const otherOpenings = actionable.filter((field) => field.name === "Other openings").flatMap((field) => field.value.split("\n"));
    const unknowns = input.clans.filter((clan) => clan.verdict === "unknown")
      .map((clan) => `**${label(clan)}** · ${describePlacementUnknownReason(clan) ?? "fit unavailable"}`);
    return [{
      name: `Recommended · Vacancies ${vacancyRows.length}`,
      value: [
        "**Recommended openings**",
        ...(recommendedVacancies.length ? recommendedVacancies : ["None with confirmed roster and target fit."]),
        "",
        "**Recommended replacements**",
        ...(ranked.length ? ranked : ["No confirmed recommendation"]),
        "",
        `**Vacancies · ${vacancyRows.length} total**`,
        ...(vacancyRows.length
          ? otherVacancyRows.length ? otherVacancyRows : [`All ${vacancyRows.length} verified openings are listed above as recommendations.`]
          : ["No verified open slots."]),
        ...(otherOpenings.length ? ["", "**Needs review**", ...otherOpenings] : []),
        ...(unknowns.length ? ["", "**Unavailable**", ...unknowns] : []),
      ].join("\n"),
    }];
  }
  if (input.view === "composition") {
    const clans = input.clans.filter((clan) => clan.verdict !== "unknown" && bucket && clan.targetEvidence?.target[bucket] != null)
      .map((clan) => ({ clan, delta: clan.targetEvidence!.actual[bucket!] - clan.targetEvidence!.target[bucket!]! }))
      .sort((a, b) => a.delta - b.delta || label(a.clan).localeCompare(label(b.clan)));
    const byTag = new Map(input.candidates.map((player) => [`${player.clanTag}:${player.playerTag.replace(/^#/, "")}`, player]));
    const rows = clans.flatMap(({ clan, delta }) => {
      const deltaText = `compo ${signed(delta)}`;
      if (clan.availability !== "replacement" || clan.verdict === "unknown" || !clan.baseline) return [`**${label(clan)}** · ${deltaText} · ${clan.vacancyCount ?? 0} open`];
      const ranked = clan.swaps.filter((swap) => swap.beneficial).flatMap((swap) => {
        const player = byTag.get(`${clan.clanTag}:${swap.removePlayerTag.replace(/^#/, "")}`);
        const reason = player && bucket ? swapReason(clan, player, bucket) : null;
        return player && reason ? [{ player, reason }] : [];
      }).sort((a, b) => a.reason.stage - b.reason.stage ||
        (b.player.compositionEffect?.gain ?? 0) - (a.player.compositionEffect?.gain ?? 0) ||
        a.player.playerTag.localeCompare(b.player.playerTag));
      const best = ranked[0];
      const ties = best ? ranked.filter(({ reason, player }) => reason.stage === best.reason.stage &&
        Math.abs((player.compositionEffect?.gain ?? 0) - (best.player.compositionEffect?.gain ?? 0)) <= MIN_GAIN) : [];
      if (!best) return [`**${label(clan)}** · ${deltaText} · no safe replacement evidence`];
      return input.allowNames
        ? ties.map(({ player }, index) => `${index === 0 ? `**${label(clan)}**` : "↳"} · ${deltaText} · replace ${clean(player.playerName)} \`${clean(player.playerTag)}\``)
        : [`**${label(clan)}** · ${deltaText} · replacement available`];
    });
    const unknowns = input.clans.filter((clan) => clan.verdict === "unknown")
      .map((clan) => `**${label(clan)}** · target unavailable · ${describePlacementUnknownReason(clan) ?? "fit unavailable"}`);
    const body = [...rows, ...unknowns];
    if (clans.length + input.clans.filter((clan) => clan.verdict === "unknown").length > body.length) body.push("More detail: Show replacements");
    return [{ name: "Composition · most under target first", value: body.length ? body.join("\n") : "Composition target data unavailable." }];
  }
  const byTag = new Map(input.candidates.map((player) => [`${player.clanTag}:${player.playerTag.replace(/^#/, "")}`, player]));
  const options: Array<{ clan: CompoPlacementClan; player: CompoReplacementCandidate; priority: number; reason: string; gain: number }> = [];
  const openings = input.clans.flatMap((clan) => {
    const actual = bucket ? clan.targetEvidence?.actual[bucket] : undefined;
    const target = bucket ? clan.targetEvidence?.target[bucket] : undefined;
    if (clan.availability !== "vacancy" || !clan.vacancyCount || actual === undefined || target == null || actual >= target) return [];
    return [{ clan, delta: actual - target }];
  }).sort((a, b) => a.delta - b.delta || label(a.clan).localeCompare(label(b.clan)))
    .map(({ clan, delta }) => `**${label(clan)}** · ${clan.vacancyCount} open · ${input.incomingBucket} target ${signed(delta)}`);
  for (const clan of input.clans) {
    if (clan.availability !== "replacement" || clan.verdict === "unknown") continue;
    for (const swap of clan.swaps) {
      const player = byTag.get(`${clan.clanTag}:${swap.removePlayerTag.replace(/^#/, "")}`);
      if (!player?.shortlist?.nonLeader || !player.compositionEffect || player.compositionEffect.conditional || player.compositionEffect.gain <= MIN_GAIN) continue;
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
  options.sort((a, b) => a.priority - b.priority || b.gain - a.gain || a.clan.clanTag.localeCompare(b.clan.clanTag) || a.player.playerTag.localeCompare(b.player.playerTag));
  const grouped = new Map<string, typeof options>();
  for (const option of options) {
    const group = grouped.get(option.clan.clanTag) ?? [];
    group.push(option);
    grouped.set(option.clan.clanTag, group);
  }
  const replacementRows = [...grouped.values()].flatMap((group) => {
    const best = group[0]!;
    const tied = group.filter((option) => option.priority === best.priority && Math.abs(option.gain - best.gain) <= MIN_GAIN);
    const delta = bucket && best.clan.targetEvidence?.actual[bucket] !== undefined && best.clan.targetEvidence?.target[bucket] != null
      ? ` · ${bucket} target ${signed(best.clan.targetEvidence.actual[bucket]! - best.clan.targetEvidence.target[bucket]!)}`
      : "";
    const names = input.allowNames
      ? tied.map(({ player }) => `${clean(player.playerName)} \`${clean(player.playerTag)}\``)
      : [];
    const chunks = input.allowNames ? Array.from({ length: Math.ceil(names.length / 3) }, (_, index) => names.slice(index * 3, index * 3 + 3).join(", ")) : [""];
    return chunks.map((nameList, index) => ({
      priority: best.priority + 1, gain: best.gain, clan: best.clan.clanTag,
      row: `${index === 0 ? `**${label(best.clan)}** · ${best.reason}${delta} · fit improves` : "↳"}${nameList ? ` · ${nameList}` : ""}`,
    }));
  }).sort((a, b) => a.priority - b.priority || b.gain - a.gain || a.clan.localeCompare(b.clan)).map((item) => item.row);
  const rows = [...openings, ...replacementRows];
  return [{ name: "Inactivity + composition", value: rows.join("\n") || "No verified open-clan deficit or genuinely beneficial inactivity replacement." }];
}
