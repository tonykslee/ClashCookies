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

/** Only a loss strategy is ever recorded as a target; null means this war had none. */
function resolveTarget(input: WarTargetTimingInput): Target | string | null {
  if (text(input.matchType) !== "FWA" || text(input.expectedOutcome) !== "LOSE") return null;
  if (input.loseStyle === "TRIPLE_TOP_30") return { stars: 90, label: "top-30 loss" };
  if (input.loseStyle === "TRADITIONAL") return { stars: 100, label: "traditional loss" };
  return "Unavailable: no loss style was recorded for this war.";
}

function formatElapsed(milliseconds: number): string {
  const minutes = Math.floor(milliseconds / 60_000);
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

/**
 * Elapsed battle-day time until the clan was first seen holding `stars`, counting only each base's
 * best hit. Null when the timestamped attacks cannot show it.
 */
function firstSeenElapsed(input: WarTargetTimingInput, payload: any, stars: number): number | null {
  if (!Array.isArray(payload?.attacks)) return null;

  const attacks: Array<{ base: string; stars: number; seenAt: number }> = [];
  for (const raw of payload.attacks) {
    const seenAt = Date.parse(String(raw?.attackSeenAt ?? ""));
    const attackStars = Number(raw?.stars);
    const base = String(raw?.defenderPosition ?? normalizeTag(raw?.defenderTag));
    if (!base || !Number.isFinite(seenAt) || seenAt < input.warStartTime.getTime()) return null;
    if (!Number.isInteger(attackStars) || attackStars < 0 || attackStars > 3) return null;
    attacks.push({ base, stars: attackStars, seenAt });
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
    if (reachedAt === null && total >= stars) reachedAt = attack.seenAt;
  }
  // A total that disagrees with the final score means attacks are missing from the record.
  if (total !== input.clanStars || reachedAt === null || reachedAt > input.warEndTime.getTime()) return null;
  return reachedAt - input.warStartTime.getTime();
}

/** Purpose: report a perfect final score as something that happened, never as a target the war had. */
function formatPerfectWarRows(input: WarTargetTimingInput, payload: any): string[] {
  const teamSize = Number(payload?.warMeta?.teamSize);
  if (!Number.isInteger(teamSize) || teamSize <= 0 || input.clanStars !== teamSize * 3) return [];
  const elapsed = firstSeenElapsed(input, payload, input.clanStars);
  return [elapsed === null
    ? "Perfect war \u00b7 time unavailable."
    : `Perfect war \u00b7 ${input.clanStars}\u2605 first seen ${formatElapsed(elapsed)} into battle day.`];
}

function formatLossTargetRows(input: WarTargetTimingInput, payload: any, target: Target): string[] {
  const header = `Target: ${target.stars}\u2605 (${target.label})`;
  if (input.clanStars === null) return [header, "Timing unavailable: no final score is recorded."];
  if (input.clanStars < target.stars) return [header, `Not reached (finished at ${input.clanStars}\u2605).`];
  const elapsed = firstSeenElapsed(input, payload, target.stars);
  return [header, elapsed === null
    ? "Timing unavailable: the attack record cannot show when it was reached."
    : `First seen at target ${formatElapsed(elapsed)} into battle day.`];
}

/**
 * Purpose: time from battle-day start to the observed perfect-war milestone and to the recorded
 * loss target.
 */
export function formatWarTargetTimingRows(input: WarTargetTimingInput): string[] {
  const archived = input.lookupPayload as any;
  const meta = archived?.warMeta;
  const sameWar = normalizeTag(meta?.clanTag) === normalizeTag(input.clanTag) &&
    Date.parse(String(meta?.startTime ?? "")) === input.warStartTime.getTime();
  const payload = sameWar ? archived : null;

  const perfect = formatPerfectWarRows(input, payload);
  const target = resolveTarget(input);
  if (target === null) return perfect.length > 0 ? perfect : ["No recorded star target for this war."];
  return [
    ...perfect,
    ...(typeof target === "string" ? [target] : formatLossTargetRows(input, payload, target)),
  ];
}
