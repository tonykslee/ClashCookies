import {
  evaluateDuskRepWorkRewards,
  type DuskRepWorkRewardEvaluation,
  type DuskRepWorkRewardEvent,
} from "./DuskRepWorkRewardEvaluator";
import {
  normalizeSimulationDiscordUserId,
  selectPayableRepActions,
  startOfSimulationUtcWeek,
  type HistoricalEarningsSimulationScope,
  type HistoricalRepWorkEventRow,
} from "./duskHistoricalEarningsSimulation";

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

/** Candidate policy supplied by the caller. Nothing here is an approved or live rate. */
export type DuskAffordabilityPolicy = {
  /** Duskits per eligible rep-work event. */
  rateDuskits: number;
  /** Per-Discord-member weekly cap across all linked accounts; null means uncapped. */
  weeklyCapDuskits: number | null;
  /** Balance a member must reach (the agreed personal price is 100). */
  targetDuskits: number;
};

/** One Discord member. Linked account tags are informational: earnings and caps are per member. */
export type DuskAffordabilityMember = {
  discordUserId: string;
  accountTags?: readonly string[];
};

/** Evidence the caller declares unavailable. Omit discordUserId to mark the whole week unavailable. */
export type DuskAffordabilityEvidenceGap = {
  weekStart: Date;
  discordUserId?: string;
};

export type DuskAffordabilityInput = {
  scope: HistoricalEarningsSimulationScope;
  events: readonly HistoricalRepWorkEventRow[];
  /** The explicit member cohort; it is the denominator for every share. */
  members: readonly DuskAffordabilityMember[];
  policy: DuskAffordabilityPolicy;
  unavailableEvidence?: readonly DuskAffordabilityEvidenceGap[];
};

export type DuskAffordabilityEvidenceStatus = "AVAILABLE" | "PARTIAL" | "UNAVAILABLE";

export type DuskAffordabilityMemberWeek = {
  weekStart: string;
  /** AVAILABLE: complete evidence (zero is a real zero). PARTIAL: unresolved rows exist. UNAVAILABLE: declared missing. */
  status: DuskAffordabilityEvidenceStatus;
  eligibleEvents: number;
  unresolvedEvents: number;
  /** Null only when status is UNAVAILABLE: missing evidence is not zero. */
  uncappedDuskits: number | null;
  cappedDuskits: number | null;
  capped: boolean;
  cumulativeCappedDuskits: number;
  /** Highest cumulative balance the unresolved or unavailable evidence could still allow. */
  cumulativeUpperBoundDuskits: number | null;
};

export type DuskAffordabilityMemberReport = {
  discordUserId: string;
  accountCount: number;
  weeks: DuskAffordabilityMemberWeek[];
  /** First week index (0-based) whose observed balance reached the target; null when not reached. */
  weekReachedTarget: number | null;
  /** First week index whose balance could reach the target if every unresolved row counted. */
  weekCouldReachTarget: number | null;
};

export type DuskAffordabilityWeek = {
  weekStart: string;
  members: number;
  available: number;
  partial: number;
  unavailable: number;
  /** AVAILABLE members with a real zero. Never includes PARTIAL or UNAVAILABLE members. */
  zeroEarningMembers: number;
  earningMembers: number;
  cappedMembers: number;
  uncappedDuskits: number;
  cappedDuskits: number;
  duskitsLostToCap: number;
  /** Distribution of capped weekly earnings over AVAILABLE members only; null when none. */
  availableMedianCappedDuskits: number | null;
  availableMaxCappedDuskits: number | null;
  /** Rows that cannot be attributed to a member or placed in a week; they widen every member's upper bound. */
  unattributedUnresolvedEvents: number;
  /** Members whose observed cumulative balance has reached the target by the end of this week. */
  reachedTarget: number;
  /** Lower bound: reachedTarget over the whole cohort. Null for an empty cohort. */
  shareReachedTarget: number | null;
  /** Upper bound if all unresolved or unavailable evidence were maximally favorable. */
  couldReachTarget: number;
  shareCouldReachTarget: number | null;
};

export type DuskAffordabilityReport = {
  report: "dusk-affordability-report";
  reportVersion: "2";
  readOnly: true;
  simulationOnly: true;
  evaluator: DuskRepWorkRewardEvaluation["evaluator"];
  scope: DuskRepWorkRewardEvaluation["scope"];
  policy: DuskAffordabilityPolicy & { status: "CANDIDATE_NOT_APPROVED" };
  cohort: {
    discordMembers: number;
    linkedAccounts: number;
    membersWithMultipleAccounts: number;
  };
  coverage: {
    sourceRows: number;
    eligibleEvents: number;
    /** Recorded rep work the earning rules do not pay: checklist reactions, repeats for one war, no war identity. */
    notPayableEvents: number;
    duplicateEvents: number;
    unresolvedEvents: number;
    eligibleEventsOutsideCohort: number;
    unattributedUnresolvedEvents: number;
    unavailableMemberWeeks: number;
    partialMemberWeeks: number;
  };
  weekly: DuskAffordabilityWeek[];
  members: DuskAffordabilityMemberReport[];
  notes: string[];
};

function validatePolicy(policy: DuskAffordabilityPolicy): void {
  if (!Number.isFinite(policy.rateDuskits) || policy.rateDuskits <= 0) {
    throw new Error("Candidate policy rateDuskits must be a positive finite number.");
  }
  if (policy.weeklyCapDuskits !== null && (!Number.isFinite(policy.weeklyCapDuskits) || policy.weeklyCapDuskits <= 0)) {
    throw new Error("Candidate policy weeklyCapDuskits must be null or a positive finite number.");
  }
  if (!Number.isFinite(policy.targetDuskits) || policy.targetDuskits <= 0) {
    throw new Error("Candidate policy targetDuskits must be a positive finite number.");
  }
}

function buildCohort(members: readonly DuskAffordabilityMember[]): Map<string, Set<string>> {
  const cohort = new Map<string, Set<string>>();
  for (const member of members) {
    const id = normalizeSimulationDiscordUserId(member.discordUserId);
    if (!id) throw new Error("Every cohort member requires a valid Discord user ID.");
    const accounts = cohort.get(id) ?? new Set<string>();
    for (const tag of member.accountTags ?? []) {
      const normalized = String(tag ?? "").trim().toUpperCase();
      if (normalized) accounts.add(normalized.startsWith("#") ? normalized : `#${normalized}`);
    }
    cohort.set(id, accounts);
  }
  return cohort;
}

function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((left, right) => left - right);
  const middle = sorted.length / 2;
  return sorted.length % 2 === 1 ? sorted[Math.floor(middle)] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function share(count: number, total: number): number | null {
  return total === 0 ? null : count / total;
}

/**
 * Purpose: project weekly Duskit earnings and affordability for a caller-supplied candidate policy
 * from evaluator-classified rep-work evidence that the earning rules would pay. Pure and read-only; it
 * never issues or records Duskits.
 */
export function buildDuskAffordabilityReport(input: DuskAffordabilityInput): DuskAffordabilityReport {
  validatePolicy(input.policy);
  const cohort = buildCohort(input.members);
  const evaluation = evaluateDuskRepWorkRewards({ scope: input.scope, events: input.events });
  const { rateDuskits, weeklyCapDuskits, targetDuskits } = input.policy;

  const weekStarts: string[] = [];
  for (let time = input.scope.from.getTime(); time < input.scope.to.getTime(); time += WEEK_MS) {
    weekStarts.push(new Date(time).toISOString());
  }
  const weekIndex = new Map(weekStarts.map((weekStart, index) => [weekStart, index]));

  const unavailableWeeks = new Set<number>();
  const unavailableMemberWeeks = new Set<string>();
  for (const gap of input.unavailableEvidence ?? []) {
    const index = weekIndex.get(startOfSimulationUtcWeek(gap.weekStart).toISOString());
    if (index === undefined) throw new Error("Unavailable evidence must fall inside the report scope.");
    if (gap.discordUserId === undefined) {
      unavailableWeeks.add(index);
      continue;
    }
    const id = normalizeSimulationDiscordUserId(gap.discordUserId);
    if (!id || !cohort.has(id)) throw new Error("Unavailable evidence must name a cohort member.");
    unavailableMemberWeeks.add(`${index}:${id}`);
  }

  const eligible = new Map<string, number>();
  const unresolved = new Map<string, number>();
  const unattributedByWeek = new Array<number>(weekStarts.length).fill(0);
  let unplaced = 0;
  let eligibleOutsideCohort = 0;
  let unattributedTotal = 0;
  const bump = (map: Map<string, number>, key: string) => map.set(key, (map.get(key) ?? 0) + 1);
  const payable = new Set(
    selectPayableRepActions(input.events.filter((event) => event.guildId === input.scope.guildId)).map(
      (action) => action.event.id,
    ),
  );
  let notPayable = 0;
  for (const event of evaluation.events) {
    if (event.classification === "INELIGIBLE") continue;
    if (event.classification === "ELIGIBLE" && !payable.has(event.sourceEventId ?? "")) {
      notPayable += 1;
      continue;
    }
    const index = event.eventAt ? weekIndex.get(startOfSimulationUtcWeek(event.eventAt).toISOString()) : undefined;
    const known = event.discordUserId !== null && cohort.has(event.discordUserId);
    if (event.classification === "ELIGIBLE") {
      if (index === undefined || !known) {
        eligibleOutsideCohort += 1;
        continue;
      }
      bump(eligible, `${index}:${event.discordUserId}`);
      continue;
    }
    unattributedTotal += attributeUnresolved(event, index, known, unresolved, unattributedByWeek, bump);
    if (index === undefined) unplaced += 1;
  }

  const members: DuskAffordabilityMemberReport[] = [];
  for (const [discordUserId, accounts] of cohort) {
    let cumulative = 0;
    let upper: number | null = 0;
    let weekReached: number | null = null;
    let weekCould: number | null = null;
    const weeks = weekStarts.map((weekStart, index): DuskAffordabilityMemberWeek => {
      const key = `${index}:${discordUserId}`;
      const eligibleEvents = eligible.get(key) ?? 0;
      const unresolvedEvents = (unresolved.get(key) ?? 0) + unattributedByWeek[index] + unplaced;
      const isUnavailable = unavailableWeeks.has(index) || unavailableMemberWeeks.has(key);
      const status: DuskAffordabilityEvidenceStatus = isUnavailable ? "UNAVAILABLE" : unresolvedEvents > 0 ? "PARTIAL" : "AVAILABLE";
      const uncapped = isUnavailable ? null : eligibleEvents * rateDuskits;
      const cappedValue = uncapped === null ? null : weeklyCapDuskits === null ? uncapped : Math.min(uncapped, weeklyCapDuskits);
      cumulative += cappedValue ?? 0;
      const ceiling = isUnavailable
        ? weeklyCapDuskits
        : weeklyCapDuskits === null
          ? (eligibleEvents + unresolvedEvents) * rateDuskits
          : Math.min((eligibleEvents + unresolvedEvents) * rateDuskits, weeklyCapDuskits);
      upper = upper === null || ceiling === null ? null : upper + Math.max(ceiling, cappedValue ?? 0);
      if (weekReached === null && cumulative >= targetDuskits) weekReached = index;
      if (weekCould === null && (upper === null || upper >= targetDuskits)) weekCould = index;
      return {
        weekStart,
        status,
        eligibleEvents,
        unresolvedEvents,
        uncappedDuskits: uncapped,
        cappedDuskits: cappedValue,
        capped: uncapped !== null && cappedValue !== null && uncapped > cappedValue,
        cumulativeCappedDuskits: cumulative,
        cumulativeUpperBoundDuskits: upper,
      };
    });
    members.push({ discordUserId, accountCount: accounts.size, weeks, weekReachedTarget: weekReached, weekCouldReachTarget: weekCould });
  }
  members.sort((left, right) => left.discordUserId.localeCompare(right.discordUserId));

  const weekly = weekStarts.map((weekStart, index): DuskAffordabilityWeek => {
    const rows = members.map((member) => member.weeks[index]);
    const available = rows.filter((row) => row.status === "AVAILABLE");
    const observed = rows.filter((row) => row.cappedDuskits !== null);
    const cappedValues = available.map((row) => row.cappedDuskits as number);
    const reached = members.filter((member) => member.weekReachedTarget !== null && member.weekReachedTarget <= index).length;
    const could = members.filter((member) => member.weekCouldReachTarget !== null && member.weekCouldReachTarget <= index).length;
    return {
      weekStart,
      members: rows.length,
      available: available.length,
      partial: rows.filter((row) => row.status === "PARTIAL").length,
      unavailable: rows.filter((row) => row.status === "UNAVAILABLE").length,
      zeroEarningMembers: available.filter((row) => row.eligibleEvents === 0).length,
      earningMembers: observed.filter((row) => (row.cappedDuskits ?? 0) > 0).length,
      cappedMembers: rows.filter((row) => row.capped).length,
      uncappedDuskits: observed.reduce((sum, row) => sum + (row.uncappedDuskits ?? 0), 0),
      cappedDuskits: observed.reduce((sum, row) => sum + (row.cappedDuskits ?? 0), 0),
      duskitsLostToCap: observed.reduce((sum, row) => sum + ((row.uncappedDuskits ?? 0) - (row.cappedDuskits ?? 0)), 0),
      availableMedianCappedDuskits: median(cappedValues),
      availableMaxCappedDuskits: cappedValues.length ? Math.max(...cappedValues) : null,
      unattributedUnresolvedEvents: unattributedByWeek[index],
      reachedTarget: reached,
      shareReachedTarget: share(reached, rows.length),
      couldReachTarget: could,
      shareCouldReachTarget: share(could, rows.length),
    };
  });

  const linkedAccounts = [...cohort.values()].reduce((sum, accounts) => sum + accounts.size, 0);
  const allWeeks = members.flatMap((member) => member.weeks);
  return {
    report: "dusk-affordability-report",
    reportVersion: "2",
    readOnly: true,
    simulationOnly: true,
    evaluator: evaluation.evaluator,
    scope: evaluation.scope,
    policy: { ...input.policy, status: "CANDIDATE_NOT_APPROVED" },
    cohort: {
      discordMembers: cohort.size,
      linkedAccounts,
      membersWithMultipleAccounts: [...cohort.values()].filter((accounts) => accounts.size > 1).length,
    },
    coverage: {
      sourceRows: evaluation.summary.sourceRows,
      eligibleEvents: evaluation.summary.eligibleEvents - notPayable,
      notPayableEvents: notPayable,
      duplicateEvents: evaluation.summary.duplicateEvents,
      unresolvedEvents: evaluation.summary.unknownEvents,
      eligibleEventsOutsideCohort: eligibleOutsideCohort,
      unattributedUnresolvedEvents: unattributedTotal,
      unavailableMemberWeeks: allWeeks.filter((row) => row.status === "UNAVAILABLE").length,
      partialMemberWeeks: allWeeks.filter((row) => row.status === "PARTIAL").length,
    },
    weekly,
    members,
    notes: [
      "Candidate policy only: no rate, cap or price here is approved, and no Duskits are issued or recorded.",
      "Only bot-sent clan mail and base-swap announcements count, the first of each per clan war, as live earning pays them.",
      "Members are counted once per Discord user; linked accounts share one weekly cap and one balance.",
      "A cap or balance for an UNAVAILABLE member-week is unknown, not zero; shares are given as a lower and an upper bound.",
      "Balances accumulate with no spending and cover rep-work evidence only; other earning sources are not modeled.",
    ],
  };
}

/** Routes one UNKNOWN row to its member-week or to the unattributed pool; returns 1 when unattributed. */
function attributeUnresolved(
  event: DuskRepWorkRewardEvent,
  index: number | undefined,
  known: boolean,
  unresolved: Map<string, number>,
  unattributedByWeek: number[],
  bump: (map: Map<string, number>, key: string) => unknown,
): number {
  if (index !== undefined && known) {
    bump(unresolved, `${index}:${event.discordUserId}`);
    return 0;
  }
  if (index !== undefined) unattributedByWeek[index] += 1;
  return 1;
}

/** Purpose: render a compact plain-text view of the report for an operator. */
export function formatDuskAffordabilityReport(report: DuskAffordabilityReport): string {
  const pct = (value: number | null) => (value === null ? "n/a" : `${(value * 100).toFixed(1)}%`);
  const policy = report.policy;
  const lines = [
    `Duskit affordability report (simulation only, candidate policy not approved)`,
    `Guild ${report.scope.guildId}, ${report.scope.from} to ${report.scope.to}`,
    `Policy: ${policy.rateDuskits}/event, weekly cap ${policy.weeklyCapDuskits ?? "none"}, target ${policy.targetDuskits}`,
    `Cohort: ${report.cohort.discordMembers} Discord members (${report.cohort.linkedAccounts} linked accounts, ${report.cohort.membersWithMultipleAccounts} with several)`,
    `Evidence: ${report.coverage.eligibleEvents} eligible, ${report.coverage.notPayableEvents} not payable, ${report.coverage.duplicateEvents} duplicate, ${report.coverage.unresolvedEvents} unresolved, ${report.coverage.eligibleEventsOutsideCohort} eligible outside cohort`,
    `Member-weeks: ${report.coverage.unavailableMemberWeeks} unavailable, ${report.coverage.partialMemberWeeks} partial`,
    "",
    "week | avail/partial/unavail | zero | earning | capped | lost to cap | reached target (low-high)",
  ];
  for (const week of report.weekly) {
    lines.push(
      `${week.weekStart.slice(0, 10)} | ${week.available}/${week.partial}/${week.unavailable} | ${week.zeroEarningMembers} | ${week.earningMembers} | ${week.cappedMembers} | ${week.duskitsLostToCap} | ${pct(week.shareReachedTarget)}-${pct(week.shareCouldReachTarget)}`,
    );
  }
  lines.push("", ...report.notes.map((note) => `- ${note}`));
  return lines.join("\n");
}
