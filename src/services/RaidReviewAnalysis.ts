/**
 * Pure analysis of persisted raid evidence (no I/O). Two consumers:
 *  - staff district review (unfinished districts, 3/4-attack overruns)
 *  - member raid history (per-hit rows and average weekly Capital Gold)
 *
 * Evidence rules: order, attribution and loot are only asserted when the persisted rows prove them.
 * Anything else is reported as unknown, never guessed.
 */

export const RAID_NORMAL_DISTRICT_ATTACK_ALLOWANCE = 3;
export const RAID_CAPITAL_PEAK_ATTACK_ALLOWANCE = 4;
/** Raid weekends run Friday 07:00 UTC to Monday 07:00 UTC when no explicit end was persisted. */
export const RAID_WEEKEND_FALLBACK_DURATION_MS = 3 * 24 * 60 * 60 * 1000;
export const RAID_LOOT_AVERAGE_WEEKEND_WINDOW = 4;

export type RaidHitEvidence = {
  sourceClanTag: string;
  raidSeasonStartTime: Date;
  defenderTag: string;
  defenderName: string | null;
  districtName: string;
  attackOrder: number;
  attackerTag: string;
  attackerName: string | null;
  destructionPercent: number | null;
  stars: number | null;
  districtFinalAttackCount: number | null;
  districtFinalDestructionPercent: number | null;
  districtFinalStars: number | null;
  firstSeenAt?: Date | null;
  observedAt: Date;
  /** True only when captured from an ended-season payload. Never inferred from the clock. */
  evidenceFinal: boolean;
};

export type RaidMemberEvidence = {
  sourceClanTag: string;
  raidSeasonStartTime: Date;
  raidSeasonEndTime: Date | null;
  playerTag: string;
  playerName: string | null;
  attacksUsed: number | null;
  attackLimit: number | null;
  bonusAttackLimit: number | null;
  capitalResourcesLooted: number | null;
  observedAt: Date;
  /** True only when captured from an ended-season payload. Never inferred from the clock. */
  evidenceFinal: boolean;
};

export function normalizeEvidenceTag(input: string | null | undefined): string {
  return String(input ?? "").trim().toUpperCase().replace(/^#/, "");
}

export function isCapitalPeakName(name: string): boolean {
  const normalized = name.toLowerCase().replace(/['’]/g, "").replace(/\s+/g, " ").trim();
  return normalized === "capital peak" || normalized === "capital hall";
}

export function getDistrictAttackAllowance(districtName: string): number {
  return isCapitalPeakName(districtName)
    ? RAID_CAPITAL_PEAK_ATTACK_ALLOWANCE
    : RAID_NORMAL_DISTRICT_ATTACK_ALLOWANCE;
}

/** A hit counts as a clear when it leaves the district at 100% or 3 stars. */
function isClearingHit(hit: { destructionPercent: number | null; stars: number | null }): boolean {
  return (hit.destructionPercent ?? 0) >= 100 || (hit.stars ?? 0) >= 3;
}

/** Final evidence beats partial evidence; within the same finality the later capture wins. */
function supersedes(
  candidate: { evidenceFinal: boolean; observedAt: Date },
  existing: { evidenceFinal: boolean; observedAt: Date },
): boolean {
  if (candidate.evidenceFinal !== existing.evidenceFinal) return candidate.evidenceFinal;
  return candidate.observedAt.getTime() >= existing.observedAt.getTime();
}

function dedupeHits(hits: RaidHitEvidence[]): RaidHitEvidence[] {
  const latest = new Map<string, RaidHitEvidence>();
  for (const hit of hits) {
    const key = [
      normalizeEvidenceTag(hit.sourceClanTag),
      hit.raidSeasonStartTime.getTime(),
      normalizeEvidenceTag(hit.defenderTag),
      hit.districtName,
      hit.attackOrder,
      normalizeEvidenceTag(hit.attackerTag),
    ].join("|");
    const existing = latest.get(key);
    if (!existing || supersedes(hit, existing)) {
      latest.set(key, hit);
    }
  }
  // An ended-season payload is the complete attack log for that clan and weekend, so any partial row
  // for the same clan and weekend (including one under a shifted attack order) is superseded.
  const finalSeasons = new Set<string>();
  for (const hit of latest.values()) {
    if (hit.evidenceFinal) finalSeasons.add(`${normalizeEvidenceTag(hit.sourceClanTag)}|${hit.raidSeasonStartTime.getTime()}`);
  }
  return [...latest.values()].filter(
    (hit) =>
      hit.evidenceFinal ||
      !finalSeasons.has(`${normalizeEvidenceTag(hit.sourceClanTag)}|${hit.raidSeasonStartTime.getTime()}`),
  );
}

export type RaidDistrictAttackView = {
  firstSeenAt?: Date | null;
  order: number;
  attackerTag: string;
  attackerName: string | null;
  destructionPercent: number | null;
  stars: number | null;
};

export type RaidDistrictAttacker = {
  tag: string;
  name: string | null;
  attacks: number;
  lastDestructionPercent: number | null;
};

export type RaidDistrictEvidenceIssue =
  | "order_unproven"
  | "attack_count_mismatch"
  | "destruction_not_monotonic"
  | "clear_without_clearing_hit";

export type RaidDistrictState = {
  clanTag: string;
  raidSeasonStartTime: Date;
  defenderTag: string;
  defenderName: string | null;
  districtName: string;
  allowance: number;
  attacks: RaidDistrictAttackView[];
  attackers: RaidDistrictAttacker[];
  /** True only when persisted order is contiguous, unambiguous and consistent with the district total. */
  orderProven: boolean;
  /** True only when every stored hit came from an ended-season payload. */
  final: boolean;
  /** Latest capture time of the stored hits. */
  lastObservedAt: Date;
  issues: RaidDistrictEvidenceIssue[];
  /** true/false when persisted evidence shows it; null when it cannot be determined. */
  cleared: boolean | null;
  /** 1-based attack position that cleared, null when not cleared or unknown. */
  clearedOnAttack: number | null;
};

function groupDistricts(hits: RaidHitEvidence[]): Map<string, RaidHitEvidence[]> {
  const groups = new Map<string, RaidHitEvidence[]>();
  for (const hit of dedupeHits(hits)) {
    const key = [
      normalizeEvidenceTag(hit.sourceClanTag),
      hit.raidSeasonStartTime.getTime(),
      normalizeEvidenceTag(hit.defenderTag),
      hit.districtName,
    ].join("|");
    const group = groups.get(key);
    if (group) group.push(hit);
    else groups.set(key, [hit]);
  }
  return groups;
}

/** Purpose: turn one district's persisted rows into an evidence-checked ordered state. */
export function buildRaidDistrictState(rows: RaidHitEvidence[]): RaidDistrictState {
  const sorted = [...rows].sort(
    (left, right) =>
      left.attackOrder - right.attackOrder || left.attackerTag.localeCompare(right.attackerTag),
  );
  const first = sorted[0]!;
  const issues: RaidDistrictEvidenceIssue[] = [];

  const orders = sorted.map((row) => row.attackOrder);
  const contiguous = orders.every((order, index) => order === index + 1);
  if (!contiguous) issues.push("order_unproven");

  const finalCount = sorted.reduce<number | null>(
    (best, row) => row.districtFinalAttackCount ?? best,
    null,
  );
  if (finalCount !== null && finalCount !== sorted.length) issues.push("attack_count_mismatch");

  let monotonic = true;
  let previous = -1;
  for (const row of sorted) {
    if (row.destructionPercent === null) {
      monotonic = false;
      break;
    }
    if (row.destructionPercent < previous) monotonic = false;
    previous = row.destructionPercent;
  }
  if (!monotonic) issues.push("destruction_not_monotonic");

  const orderProven = !issues.includes("order_unproven") && !issues.includes("attack_count_mismatch");

  const attacks: RaidDistrictAttackView[] = sorted.map((row) => ({
    order: row.attackOrder,
    ...(row.firstSeenAt ? { firstSeenAt: row.firstSeenAt } : {}),
    attackerTag: normalizeEvidenceTag(row.attackerTag),
    attackerName: row.attackerName,
    destructionPercent: row.destructionPercent,
    stars: row.stars,
  }));

  const attackerMap = new Map<string, RaidDistrictAttacker>();
  for (const attack of attacks) {
    const existing = attackerMap.get(attack.attackerTag);
    if (existing) {
      existing.attacks += 1;
      existing.lastDestructionPercent = attack.destructionPercent;
      existing.name = attack.attackerName ?? existing.name;
    } else {
      attackerMap.set(attack.attackerTag, {
        tag: attack.attackerTag,
        name: attack.attackerName,
        attacks: 1,
        lastDestructionPercent: attack.destructionPercent,
      });
    }
  }

  const clearIndex = attacks.findIndex((attack) => isClearingHit(attack));
  const finalClear =
    (first.districtFinalDestructionPercent ?? 0) >= 100 || (first.districtFinalStars ?? 0) >= 3;

  let cleared: boolean | null;
  let clearedOnAttack: number | null = null;
  if (clearIndex >= 0) {
    cleared = true;
    clearedOnAttack = orderProven ? clearIndex + 1 : null;
  } else if (finalClear) {
    // The district total says cleared but no persisted hit shows it: attribution is unknown.
    cleared = true;
    issues.push("clear_without_clearing_hit");
  } else if (
    finalCount !== null &&
    first.districtFinalDestructionPercent !== null &&
    first.districtFinalDestructionPercent < 100
  ) {
    cleared = false;
  } else {
    cleared = monotonic ? false : null;
  }

  return {
    clanTag: normalizeEvidenceTag(first.sourceClanTag),
    raidSeasonStartTime: first.raidSeasonStartTime,
    defenderTag: normalizeEvidenceTag(first.defenderTag),
    defenderName: first.defenderName,
    districtName: first.districtName,
    allowance: getDistrictAttackAllowance(first.districtName),
    attacks,
    attackers: [...attackerMap.values()],
    orderProven,
    final: sorted.every((row) => row.evidenceFinal),
    lastObservedAt: sorted.reduce(
      (latest, row) => (row.observedAt > latest ? row.observedAt : latest),
      first.observedAt,
    ),
    issues,
    cleared,
    clearedOnAttack,
  };
}

/**
 * Weekend totals only. They say how many attacks the member had used when the record was captured
 * (or at weekend end for final evidence), never what was available when the district changed hands.
 */
export type RaidOpenerAttackAllowance =
  | { known: true; used: number; limit: number; asOf: "capture" | "weekend_end"; capturedAt: Date }
  | { known: false };

export type RaidUnfinishedStatus =
  /** Final evidence: nobody attacked after the opener and the district was never cleared. */
  | "left_unfinished"
  /** Only a partial capture exists; the outcome is not proven even if the weekend clock has ended. */
  | "outcome_unknown"
  | "taken_over_cleared"
  | "taken_over_not_cleared";

export type RaidUnfinishedDistrict = {
  state: RaidDistrictState;
  opener: RaidDistrictAttacker;
  openerAttackAllowance: RaidOpenerAttackAllowance;
  takers: RaidDistrictAttacker[];
  status: RaidUnfinishedStatus;
};

export type RaidOverrunKind = "solo" | "shared";

export type RaidDistrictOverrun = {
  state: RaidDistrictState;
  kind: RaidOverrunKind;
  /** Hit that went beyond the allowance (attack number allowance+1), when proven. */
  crossedBy: RaidDistrictAttacker | null;
  /** Attacker whose hit cleared the district after the allowance, when proven. */
  finishedBy: RaidDistrictAttacker | null;
  cleared: boolean;
  /** Only set for solo overruns. */
  responsible: RaidDistrictAttacker | null;
};

export type RaidReviewResult = {
  districtsAnalyzed: number;
  unfinished: RaidUnfinishedDistrict[];
  overruns: RaidDistrictOverrun[];
  /** Districts whose persisted rows cannot support ordering/attribution. */
  unknown: RaidDistrictState[];
};

function toAttacker(state: RaidDistrictState, tag: string): RaidDistrictAttacker | null {
  return state.attackers.find((attacker) => attacker.tag === tag) ?? null;
}

function resolveOpenerAllowance(
  tag: string,
  members: RaidMemberEvidence[],
): RaidOpenerAttackAllowance {
  const record = members
    .filter((member) => normalizeEvidenceTag(member.playerTag) === tag)
    .sort((a, b) => Number(b.evidenceFinal) - Number(a.evidenceFinal) || b.observedAt.getTime() - a.observedAt.getTime())[0];
  if (!record || record.attacksUsed === null || record.attackLimit === null) return { known: false };
  return {
    known: true,
    used: record.attacksUsed,
    limit: record.attackLimit + (record.bonusAttackLimit ?? 0),
    asOf: record.evidenceFinal ? "weekend_end" : "capture",
    capturedAt: record.observedAt,
  };
}

/** Purpose: staff review of one clan's weekend. Pass only rows already scoped to that guild/clan/weekend. */
export function analyzeRaidWeekendDistricts(input: {
  hits: RaidHitEvidence[];
  members: RaidMemberEvidence[];
}): RaidReviewResult {
  const result: RaidReviewResult = {
    districtsAnalyzed: 0,
    unfinished: [],
    overruns: [],
    unknown: [],
  };

  for (const rows of groupDistricts(input.hits).values()) {
    const state = buildRaidDistrictState(rows);
    result.districtsAnalyzed += 1;

    if (!state.orderProven || state.issues.includes("destruction_not_monotonic")) {
      result.unknown.push(state);
      continue;
    }

    const attackCount = state.attacks.length;
    const overrunCleared = state.clearedOnAttack !== null && state.clearedOnAttack > state.allowance;
    const overrunUncleared = state.cleared === false && attackCount >= state.allowance;
    if (overrunCleared || overrunUncleared) {
      const crossing = state.attacks[state.allowance] ?? null;
      const finisher = overrunCleared ? state.attacks[state.clearedOnAttack! - 1]! : null;
      const solo = state.attackers.length === 1;
      result.overruns.push({
        state,
        kind: solo ? "solo" : "shared",
        crossedBy: crossing ? toAttacker(state, crossing.attackerTag) : null,
        finishedBy: finisher ? toAttacker(state, finisher.attackerTag) : null,
        cleared: overrunCleared,
        responsible: solo ? state.attackers[0]! : null,
      });
    }

    const openerTag = state.attacks[0]!.attackerTag;
    const opener = toAttacker(state, openerTag)!;
    const openerCleared = state.attacks.some(
      (attack) => attack.attackerTag === openerTag && isClearingHit(attack),
    );
    if (openerCleared) continue;
    const takers = state.attackers.filter((attacker) => attacker.tag !== openerTag);
    // Unfinished means the opener never finished it; a later attacker finishing it is still a handoff.
    // A clear is a proven fact even from a partial capture. "Not cleared" and "left unfinished" are
    // only proven by final evidence, so partial captures stay unknown.
    let status: RaidUnfinishedStatus;
    if (state.cleared === true && takers.length > 0) {
      status = "taken_over_cleared";
    } else if (!state.final) {
      status = "outcome_unknown";
    } else {
      status = takers.length === 0 ? "left_unfinished" : "taken_over_not_cleared";
    }
    result.unfinished.push({
      state,
      opener,
      openerAttackAllowance: resolveOpenerAllowance(openerTag, input.members),
      takers,
      status,
    });
  }

  const byName = (a: RaidDistrictState, b: RaidDistrictState) =>
    a.defenderTag.localeCompare(b.defenderTag) || a.districtName.localeCompare(b.districtName);
  result.unfinished.sort((a, b) => byName(a.state, b.state));
  result.overruns.sort((a, b) => byName(a.state, b.state));
  result.unknown.sort(byName);
  return result;
}

// ---------------------------------------------------------------------------------------------
// Member history
// ---------------------------------------------------------------------------------------------

export type RaidHistoryHitRow = {
  firstSeenAt?: Date | null;
  raidSeasonStartTime: Date;
  clanTag: string;
  playerTag: string;
  playerName: string | null;
  defenderName: string | null;
  districtName: string;
  attackOrder: number;
  stars: number | null;
  destructionPercent: number | null;
};

export type RaidWeekendLootStatus = "complete" | "partial" | "missing";

export type RaidWeekendLoot = {
  raidSeasonStartTime: Date;
  completed: boolean;
  /** Sum of known per-account loot; a lower bound unless status is complete. */
  totalLooted: number | null;
  status: RaidWeekendLootStatus;
  accountsWithLoot: number;
  accountsParticipating: number;
  /** True when every loot record came from an ended-season payload. */
  final: boolean;
};

export type RaidLootAverage = {
  /** null when no weekend had complete loot evidence. */
  average: number | null;
  /** Weekends actually used in the average. */
  denominator: number;
  /** Completed participated weekends considered (max 4). */
  windowSize: number;
  weekends: RaidWeekendLoot[];
  excluded: RaidWeekendLoot[];
};

export function resolveWeekendEnd(
  start: Date,
  members: Array<Pick<RaidMemberEvidence, "raidSeasonEndTime">>,
): Date {
  for (const member of members) {
    if (member.raidSeasonEndTime) return member.raidSeasonEndTime;
  }
  return new Date(start.getTime() + RAID_WEEKEND_FALLBACK_DURATION_MS);
}

export function buildRaidHistoryHitRows(hits: RaidHitEvidence[]): RaidHistoryHitRow[] {
  return dedupeHits(hits)
    .map((hit) => ({
      raidSeasonStartTime: hit.raidSeasonStartTime,
      clanTag: normalizeEvidenceTag(hit.sourceClanTag),
      playerTag: normalizeEvidenceTag(hit.attackerTag),
      playerName: hit.attackerName,
      defenderName: hit.defenderName,
      districtName: hit.districtName,
      attackOrder: hit.attackOrder,
      ...(hit.firstSeenAt ? { firstSeenAt: hit.firstSeenAt } : {}),
      stars: hit.stars,
      destructionPercent: hit.destructionPercent,
    }))
    .sort(
      (a, b) =>
        b.raidSeasonStartTime.getTime() - a.raidSeasonStartTime.getTime() ||
        a.clanTag.localeCompare(b.clanTag) ||
        a.playerTag.localeCompare(b.playerTag) ||
        a.districtName.localeCompare(b.districtName) ||
        a.attackOrder - b.attackOrder,
    );
}

/**
 * Purpose: average weekly Capital Gold. Accounts are combined inside each weekend first. Weekends the
 * member did not participate in are not counted as zero, repeat observations are deduped, and a
 * weekend is only averaged when every participating account has final loot evidence.
 */
export function buildRaidLootAverage(input: {
  hits: RaidHitEvidence[];
  members: RaidMemberEvidence[];
  now: Date;
  windowSize?: number;
}): RaidLootAverage {
  const windowSize = input.windowSize ?? RAID_LOOT_AVERAGE_WEEKEND_WINDOW;

  // Latest observation per (clan, weekend, player).
  const latestMembers = new Map<string, RaidMemberEvidence>();
  for (const member of input.members) {
    const key = [
      normalizeEvidenceTag(member.sourceClanTag),
      member.raidSeasonStartTime.getTime(),
      normalizeEvidenceTag(member.playerTag),
    ].join("|");
    const existing = latestMembers.get(key);
    if (!existing || supersedes(member, existing)) {
      latestMembers.set(key, member);
    }
  }

  type Pair = { member: RaidMemberEvidence | null; hitSeen: boolean };
  const weekends = new Map<number, Map<string, Pair>>();
  const pairOf = (start: Date, clanTag: string, playerTag: string): Pair => {
    let weekend = weekends.get(start.getTime());
    if (!weekend) {
      weekend = new Map();
      weekends.set(start.getTime(), weekend);
    }
    const key = `${normalizeEvidenceTag(clanTag)}|${normalizeEvidenceTag(playerTag)}`;
    let pair = weekend.get(key);
    if (!pair) {
      pair = { member: null, hitSeen: false };
      weekend.set(key, pair);
    }
    return pair;
  };

  for (const hit of dedupeHits(input.hits)) {
    pairOf(hit.raidSeasonStartTime, hit.sourceClanTag, hit.attackerTag).hitSeen = true;
  }
  for (const member of latestMembers.values()) {
    // A member row without attacks is a roster entry, not participation.
    if ((member.attacksUsed ?? 0) <= 0 && (member.capitalResourcesLooted ?? 0) <= 0) continue;
    pairOf(member.raidSeasonStartTime, member.sourceClanTag, member.playerTag).member = member;
  }
  // Attach loot rows to pairs created by hits even when attacksUsed was not persisted as positive.
  for (const member of latestMembers.values()) {
    const weekend = weekends.get(member.raidSeasonStartTime.getTime());
    const key = `${normalizeEvidenceTag(member.sourceClanTag)}|${normalizeEvidenceTag(member.playerTag)}`;
    const pair = weekend?.get(key);
    if (pair && !pair.member) pair.member = member;
  }

  const summaries: RaidWeekendLoot[] = [];
  for (const [startMs, pairs] of weekends) {
    const start = new Date(startMs);
    const records = [...pairs.values()].flatMap((pair) => (pair.member ? [pair.member] : []));
    const end = resolveWeekendEnd(start, records);
    const completed = end.getTime() <= input.now.getTime();
    const participating = pairs.size;
    const withLoot = [...pairs.values()].filter(
      (pair) => pair.member && pair.member.capitalResourcesLooted !== null,
    );
    const final = withLoot.every((pair) => pair.member!.evidenceFinal);
    const status: RaidWeekendLootStatus =
      withLoot.length === 0
        ? "missing"
        : withLoot.length < participating || !final
          ? "partial"
          : "complete";
    summaries.push({
      raidSeasonStartTime: start,
      completed,
      totalLooted:
        withLoot.length > 0
          ? withLoot.reduce((sum, pair) => sum + (pair.member!.capitalResourcesLooted ?? 0), 0)
          : null,
      status,
      accountsWithLoot: withLoot.length,
      accountsParticipating: participating,
      final,
    });
  }

  const window = summaries
    .filter((summary) => summary.completed)
    .sort((a, b) => b.raidSeasonStartTime.getTime() - a.raidSeasonStartTime.getTime())
    .slice(0, windowSize);
  const used = window.filter((summary) => summary.status === "complete");
  const excluded = window.filter((summary) => summary.status !== "complete");
  const total = used.reduce((sum, summary) => sum + (summary.totalLooted ?? 0), 0);

  return {
    average: used.length > 0 ? Math.round(total / used.length) : null,
    denominator: used.length,
    windowSize: window.length,
    weekends: window,
    excluded,
  };
}
