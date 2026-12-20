import { normalizeTag } from "../services/war-events/core";

export type WarTargetTimingInput = {
  clanTag: string;
  matchType: string | null;
  expectedOutcome: string | null;
  /** Loss style recorded by this war's completed compliance evaluation; never current clan config. */
  loseStyle: string | null;
  clanStars: number | null;
  warStartTime: Date;
  warEndTime: Date;
  /** Archived WarLookup payload for this history row. */
  lookupPayload: unknown;
};

type Target = { stars: number; label: string };

function text(value: unknown): string {
  return String(value ?? "").trim().toUpperCase();
}

function resolveTarget(input: WarTargetTimingInput, teamSize: number | null): Target | string {
  const matchType = text(input.matchType);
  const expected = text(input.expectedOutcome);
  if (matchType === "BL" || (matchType === "FWA" && expected === "WIN")) {
    return teamSize === null
      ? "Unavailable: the war size was not recorded."
      : { stars: teamSize * 3, label: "perfect war" };
  }
  if (matchType !== "FWA") return "No recorded star target for this match type.";
  if (expected !== "LOSE") return "Unavailable: no expected outcome was recorded.";
  if (input.loseStyle === "TRIPLE_TOP_30") return { stars: 90, label: "top-30 loss" };
  if (input.loseStyle === "TRADITIONAL") return { stars: 100, label: "traditional loss" };
  return "Unavailable: no loss style was recorded for this war.";
}

function formatElapsed(milliseconds: number): string {
  const minutes = Math.floor(milliseconds / 60_000);
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

/**
 * Purpose: time from battle-day start until the clan was first seen at its recorded target,
 * counting only each base's best hit.
 */
export function formatWarTargetTimingRows(input: WarTargetTimingInput): string[] {
  const payload = input.lookupPayload as any;
  const meta = payload?.warMeta;
  const sameWar = normalizeTag(meta?.clanTag) === normalizeTag(input.clanTag) &&
    Date.parse(String(meta?.startTime ?? "")) === input.warStartTime.getTime();
  const rawTeamSize = sameWar ? Number(meta?.teamSize) : NaN;
  const target = resolveTarget(input, Number.isInteger(rawTeamSize) && rawTeamSize > 0 ? rawTeamSize : null);
  if (typeof target === "string") return [target];

  const header = `Target: ${target.stars}★ (${target.label})`;
  if (input.clanStars === null) return [header, "Timing unavailable: no final score is recorded."];
  if (input.clanStars < target.stars) return [header, `Not reached (finished at ${input.clanStars}★).`];

  const unavailable = [header, "Timing unavailable: the attack record cannot show when it was reached."];
  if (!sameWar || !Array.isArray(payload?.attacks)) return unavailable;

  const attacks: Array<{ base: string; stars: number; seenAt: number }> = [];
  for (const raw of payload.attacks) {
    const seenAt = Date.parse(String(raw?.attackSeenAt ?? ""));
    const stars = Number(raw?.stars);
    const base = String(raw?.defenderPosition ?? normalizeTag(raw?.defenderTag));
    if (!base || !Number.isFinite(seenAt) || seenAt < input.warStartTime.getTime()) return unavailable;
    if (!Number.isInteger(stars) || stars < 0 || stars > 3) return unavailable;
    attacks.push({ base, stars, seenAt });
  }
  attacks.sort((left, right) => left.seenAt - right.seenAt);

  const best = new Map<string, number>();
  let total = 0;
  let reachedAt: number | null = null;
  for (const attack of attacks) {
    const previous = best.get(attack.base) ?? 0;
    if (attack.stars <= previous) continue;
    best.set(attack.base, attack.stars);
    total += attack.stars - previous;
    if (reachedAt === null && total >= target.stars) reachedAt = attack.seenAt;
  }
  // A total that disagrees with the final score means attacks are missing from the record.
  if (total !== input.clanStars || reachedAt === null || reachedAt > input.warEndTime.getTime()) {
    return unavailable;
  }
  return [header, `First seen at target ${formatElapsed(reachedAt - input.warStartTime.getTime())} into battle day.`];
}
