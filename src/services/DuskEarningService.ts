import { isDeepStrictEqual } from "node:util";
import { Prisma } from "@prisma/client";

import { formatError } from "../helper/formatError";
import { prisma } from "../prisma";
import { filterDuskEarningCandidates, findDuskEnrollment, hasEligibleDuskAccount } from "./DuskGuildEnrollmentService";
import { findBaseSwapCaptureDeployedAt, loadProactiveSwapEvidence } from "./DuskBaseSwapEvidence";
import { loadContributionQuestEvidence } from "./DuskContributionEvidence";
import {
  loadCompliantWarEvidence,
  loadRepActionEvidence,
  type CompliantWarEvidence,
} from "./DuskEarningEvidence";
import {
  DUSK_EARNING_POLICY,
  DUSK_EARNING_SETTLE_MS,
  DUSK_EARNING_WEEK_MS,
  duskEarningBucketPrefix,
  duskEarningDigest,
  duskEarningWeekStart,
  findEffectiveDuskEarningProgram,
  findEffectiveDuskProactiveSwapGate,
  isDuskEarningRuntime,
  type DuskEarningBucket,
  type DuskEarningProgram,
} from "./DuskEarningPolicy";
import {
  duskLedgerService,
  DuskEarningCapReachedError,
  DuskLedgerEventAlreadyClaimedError,
  DuskLedgerIdempotencyConflictError,
  DuskLedgerValidationError,
} from "./DuskLedgerService";
import { DUSK_REP_WORK_SOURCE_EVENT_TYPE } from "./DuskRewardReconciliationPreview";
import { assignDuskWeeklyQuests, loadDuskQuestAssignments } from "./DuskQuestAssignmentService";
import { DuskEarningControlClosedError, readDuskEarningControlLocked, readDuskEarningControlStatus } from "./DuskEarningRuntimeControl";
import { EMPTY_DUSK_QUEST_EVIDENCE, type DuskQuestEvidence } from "./DuskQuestService";
import { loadRaidQuestEvidence } from "./DuskRaidQuestEvidence";
import {
  DUSK_EARNING_RULE_IDS,
  duskEarningRuleAt,
  duskEarningRuleSetting,
  getDuskGuildEconomyAuthority,
  getDuskGuildEconomyAuthorityLocked,
  type DuskEarningRuleId,
  type DuskGuildEconomyAuthority,
  type DuskGuildEconomyConfig,
} from "./DuskGuildEconomySettings";
import { isTokenOwnershipProof } from "./PlayerLinkOwnershipService";
import { loadGuildRewards } from "./GuildWarRewardService";

export { isDuskEarningRuntime };

export const DUSK_WAR_SOURCE_EVENT_TYPE = "dusk-fwa-war";
export const DUSK_SWAP_SOURCE_EVENT_TYPE = "dusk-base-swap";
export const DUSK_QUEST_SOURCE_EVENT_TYPE = "dusk-weekly-quest";

export type DuskAccountPolicySnapshot = {
  source: DuskGuildEconomyAuthority["source"];
  revision: number | null;
  requireVerifiedAccounts: boolean | null;
};

function accountPolicySnapshot(authority: DuskGuildEconomyAuthority): DuskAccountPolicySnapshot {
  return {
    source: authority.source,
    revision: authority.source === "database" ? authority.config.revision : null,
    requireVerifiedAccounts: authority.source === "unavailable" ? null : authority.source === "database" && authority.config.accountEligibility.requireVerifiedAccounts,
  };
}

function matchesAccountPolicySnapshot(snapshot: DuskAccountPolicySnapshot, authority: DuskGuildEconomyAuthority): boolean {
  const current = accountPolicySnapshot(authority);
  return snapshot.source === current.source && snapshot.revision === current.revision && snapshot.requireVerifiedAccounts === current.requireVerifiedAccounts;
}

export type DuskEarningOutcome = "CREDITED" | "ALREADY_CREDITED" | "CAP_REACHED" | "REFUSED";

export type DuskEarningReward = {
  guildId: string;
  discordUserId: string;
  bucket: DuskEarningBucket;
  amount: number;
  /** When the rewarded activity happened; it owns the cap week. */
  at: Date;
  sourceEventType: string;
  sourceEventId: string;
  keySuffix: string;
  reason: string;
  /** Current linked account tags that established account based evidence. */
  playerTags?: string[];
  /** Start of the underlying activity interval, if the evidence is an interval. */
  activityStartAt?: Date;
  /** Account policy fingerprint captured before evidence collection. */
  accountPolicy?: DuskAccountPolicySnapshot;
  /** Rates other than the built-in policy, stored as this entry's provenance. */
  ratePolicy?: DuskRatePolicy;
};

export type DuskRatePolicy = { version: string; policyKey: string; definition: object };

export type DuskEarningRun = {
  status: "COMPLETED" | "DISABLED" | "HELD" | "NOT_ACTIVE_PRODUCTION_RUNTIME";
  counts: Record<DuskEarningOutcome, number>;
};

export type DuskQuestProgress = {
  quest: { id: string; source: "war" | "raid" | "contribution"; title: string; target: number };
  completed: number;
  reward: number;
};

/**
 * Purpose: the amount and rate provenance for one activity under the guild's rules at that moment. Null when
 * the rule was off then. Unchanged rates keep the approved policy version.
 */
function guildRate(config: DuskGuildEconomyConfig | null, ruleId: DuskEarningRuleId, at: Date): { amount: number; ratePolicy?: DuskRatePolicy } | null {
  const rule = duskEarningRuleAt(config, ruleId, at);
  if (!rule.enabled) return null;
  if (rule.amount === DUSK_EARNING_POLICY.definition.rates[ruleId]) return { amount: rule.amount };
  const rates = { ...DUSK_EARNING_POLICY.definition.rates } as Record<string, number>;
  for (const id of DUSK_EARNING_RULE_IDS) rates[id] = duskEarningRuleAt(config, id, at).amount;
  const definition = { schemaVersion: 1, rates, weeklyCaps: DUSK_EARNING_POLICY.definition.weeklyCaps };
  return {
    amount: rule.amount,
    ratePolicy: { version: `earning-g-${duskEarningDigest(JSON.stringify(definition))}`, policyKey: "dusk-earning-guild", definition },
  };
}

const configOf = (authority: DuskGuildEconomyAuthority): DuskGuildEconomyConfig | null =>
  authority.source === "database" ? authority.config : null;

/** Purpose: store the approved rates once, and refuse to credit if the stored version says otherwise. */
export async function ensureDuskEarningPolicy(policy: DuskRatePolicy = DUSK_EARNING_POLICY): Promise<boolean> {
  const { version, policyKey, definition } = policy;
  // Not an upsert: overlapping first runs would both insert, and one would fail on the unique version.
  await prisma.duskRewardPolicyVersion.createMany({
    data: [{ version, policyKey, definition: definition as unknown as Prisma.InputJsonValue }],
    skipDuplicates: true,
  });
  const stored = await prisma.duskRewardPolicyVersion.findUniqueOrThrow({ where: { version } });
  return stored.policyKey === policyKey && isDeepStrictEqual(stored.definition, definition);
}

/** Purpose: the one write path for earnings; the ledger owns cap, idempotency and source claims. */
export async function creditDuskReward(
  reward: DuskEarningReward,
  env: NodeJS.ProcessEnv = process.env,
): Promise<DuskEarningOutcome> {
  const bucketPrefix = duskEarningBucketPrefix(reward.bucket, duskEarningWeekStart(reward.at));
  try {
    const result = await duskLedgerService.recordCappedEarning(
      {
        guildId: reward.guildId,
        discordUserId: reward.discordUserId,
        amount: reward.amount,
        sourceEventType: reward.sourceEventType,
        sourceEventId: reward.sourceEventId,
        idempotencyKey: `${bucketPrefix}${reward.keySuffix}`,
        reason: reward.reason,
        policyVersion: reward.ratePolicy?.version ?? DUSK_EARNING_POLICY.version,
      },
      { bucketPrefix, limit: DUSK_EARNING_POLICY.definition.weeklyCaps[reward.bucket] },
      async (tx) => {
        const control = await readDuskEarningControlLocked(tx, reward.guildId, env);
        if (!control.enabled) return false;
        // A scheduler may finish collecting evidence after resume; admission must still enforce the
        // event's own time so pending pre-hold and paused-period rewards cannot become backpay.
        if (control.controlled && control.effectiveStartsAt && reward.at.getTime() < Date.parse(control.effectiveStartsAt)) return false;
        const authority = await getDuskGuildEconomyAuthorityLocked(reward.guildId, tx, env);
        if (authority.source === "unavailable") return false;
        if (reward.accountPolicy && !matchesAccountPolicySnapshot(reward.accountPolicy, authority)) return false;
        const binding = await tx.duskIdentityBinding.findUnique({ where: { discordUserId: reward.discordUserId }, select: { identityId: true } });
        if (!binding) return false;
        const enrollment = await tx.duskGuildEnrollment.findUnique({ where: { guildId_identityId: { guildId: reward.guildId, identityId: binding.identityId } }, select: { enrolledAt: true } });
        if (!enrollment || reward.at < enrollment.enrolledAt || (reward.activityStartAt && reward.activityStartAt < enrollment.enrolledAt)) return false;
        if (reward.bucket !== "routine") return true;
        const strict = authority.source === "database" && authority.config.accountEligibility.requireVerifiedAccounts;
        // Hold the current link rows through ledger commit so a concurrent unlink/revoke cannot race admission.
        await tx.$queryRaw`SELECT "playerTag" FROM "PlayerLink" WHERE "discordUserId" = ${reward.discordUserId} FOR SHARE`;
        const links = await tx.playerLink.findMany({
          where: { discordUserId: reward.discordUserId, verificationStatus: { not: "REVOKED" } },
          select: { playerTag: true, verificationMethod: true, verificationStatus: true, verifiedAt: true, verifiedByDiscordUserId: true },
        });
        const eligible = links.filter((link) => !strict || isTokenOwnershipProof({ ...link, discordUserId: reward.discordUserId }));
        if (eligible.length === 0) return false;
        if (reward.playerTags?.length) {
          const available = new Set(eligible.map((link) => link.playerTag));
          if (reward.playerTags.some((tag) => !available.has(tag))) return false;
        }
        return true;
      },
    );
    return result.outcome === "applied" && !result.duplicate ? "CREDITED" : "ALREADY_CREDITED";
  } catch (error) {
    if (error instanceof DuskEarningCapReachedError) return "CAP_REACHED";
    if (error instanceof DuskEarningControlClosedError) return "REFUSED";
    if (error instanceof DuskLedgerEventAlreadyClaimedError || error instanceof DuskLedgerIdempotencyConflictError) {
      return "ALREADY_CREDITED";
    }
    // A member whose identity cannot receive value must not stop everyone after them.
    if (error instanceof DuskLedgerValidationError) return "REFUSED";
    throw error;
  }
}

async function bindingsFor(identityIds: readonly string[]): Promise<Map<string, string>> {
  const bindings = await prisma.duskIdentityBinding.findMany({
    where: { identityId: { in: [...new Set(identityIds)] } },
    select: { identityId: true, discordUserId: true },
  });
  return new Map(bindings.map((binding) => [binding.identityId, binding.discordUserId]));
}

function groupWarsByMemberWeek(wars: readonly CompliantWarEvidence[]) {
  const groups = new Map<string, { identityId: string; weekStart: Date; times: Date[]; activityStartAt: Date; playerTags: Set<string> }>();
  for (const war of wars) {
    const weekStart = duskEarningWeekStart(war.at);
    const key = `${war.identityId}|${weekStart.toISOString()}`;
    const group = groups.get(key) ?? { identityId: war.identityId, weekStart, times: [], activityStartAt: war.activityStartAt, playerTags: new Set<string>() };
    group.times.push(war.at);
    if (war.activityStartAt < group.activityStartAt) group.activityStartAt = war.activityStartAt;
    war.playerTags.forEach((tag) => group.playerTags.add(tag));
    groups.set(key, group);
  }
  return [...groups.values()];
}

/**
 * Purpose: one quest reward per member and week, for this week's and last week's stored assignments.
 * Raid quests are paid only from final records, whichever weekend day the evidence arrives. Net donations can
 * still fall until the week ends, so they are judged only after it.
 */
async function collectQuestRewards(input: {
  program: DuskEarningProgram;
  env: NodeJS.ProcessEnv;
  from: Date;
  now: Date;
  wars: readonly CompliantWarEvidence[];
  accountPolicy: DuskAccountPolicySnapshot;
  config: DuskGuildEconomyConfig | null;
}): Promise<DuskEarningReward[]> {
  const { guildId } = input.program;
  const enrollmentRows = await prisma.duskGuildEnrollment.findMany({ where: { guildId }, select: { identityId: true, enrolledAt: true } });
  const enrolledAtByIdentity = new Map(enrollmentRows.map((row) => [row.identityId, row.enrolledAt]));
  const raids = input.now > input.from ? await loadRaidQuestEvidence({ guildId, from: input.from, to: input.now, env: input.env, enrolledAtByIdentity }) : [];
  const members = new Map<string, { identityId: string; weekStart: Date; evidence: DuskQuestEvidence }>();
  const tagsByMemberWeek = new Map<string, Set<string>>();
  const activityStartByMemberWeek = new Map<string, Date>();
  const addAdmissionEvidence = (identityId: string, weekStart: Date, tags: readonly string[], activityStartAt: Date) => {
    const key = `${identityId}|${weekStart.toISOString()}`;
    const tagSet = tagsByMemberWeek.get(key) ?? new Set<string>();
    tags.forEach((tag) => tagSet.add(tag));
    tagsByMemberWeek.set(key, tagSet);
    const prior = activityStartByMemberWeek.get(key);
    if (!prior || activityStartAt < prior) activityStartByMemberWeek.set(key, activityStartAt);
  };
  const add = (identityId: string, weekStart: Date, evidence: Partial<DuskQuestEvidence>) => {
    const key = `${identityId}|${weekStart.toISOString()}`;
    const current = members.get(key)?.evidence ?? EMPTY_DUSK_QUEST_EVIDENCE;
    members.set(key, { identityId, weekStart, evidence: { ...current, ...evidence } });
  };
  const enrolledWars = input.wars.filter((war) => {
    const enrolledAt = enrolledAtByIdentity.get(war.identityId);
    return Boolean(enrolledAt && war.activityStartAt >= enrolledAt);
  });
  for (const group of groupWarsByMemberWeek(enrolledWars)) {
    add(group.identityId, group.weekStart, { compliantWarTimes: group.times });
    addAdmissionEvidence(group.identityId, group.weekStart, [...group.playerTags], group.activityStartAt);
  }
  for (const raid of raids) {
    add(raid.identityId, raid.weekStart, { capitalGold: raid.capitalGold, soloDistricts: raid.soloDistricts });
    addAdmissionEvidence(raid.identityId, raid.weekStart, raid.playerTags, raid.activityStartAt);
  }

  const contributions =
    input.now > input.from ? await loadContributionQuestEvidence({ guildId, from: input.from, to: input.now, enrolledAtByIdentity }) : [];
  for (const entry of contributions) {
    const weekOver = entry.weekStart.getTime() + DUSK_EARNING_WEEK_MS <= input.now.getTime();
    add(entry.identityId, entry.weekStart, {
      netDonations: weekOver && entry.netDonations ? [entry.netDonations] : [],
      capitalContributed: entry.capitalContributed,
    });
    addAdmissionEvidence(entry.identityId, entry.weekStart, entry.playerTags, entry.netDonations?.at ?? entry.capitalContributed[0]?.at ?? entry.weekStart);
  }

  const userByIdentity = await bindingsFor([...members.values()].map((member) => member.identityId));
  const rewards: DuskEarningReward[] = [];
  const weeks = new Map([...members.values()].map((member) => [member.weekStart.getTime(), member.weekStart]));
  for (const weekStart of weeks.values()) {
    const inWeek = [...members.values()].filter((member) => member.weekStart.getTime() === weekStart.getTime());
    const assignments = await loadDuskQuestAssignments({
      guildId,
      weekStart,
      identityIds: inWeek.map((member) => member.identityId),
      persist: true,
      env: input.env,
    });
    const week = weekStart.toISOString().slice(0, 10);
    for (const member of inWeek) {
      const discordUserId = userByIdentity.get(member.identityId);
      const assignment = assignments.get(member.identityId);
      if (!discordUserId || !assignment) continue;
      const { completedAt } = assignment.quest.evaluate(member.evidence, assignment.threshold);
      if (!completedAt) continue;
      const rate = guildRate(input.config, "weeklyQuest", completedAt);
      if (!rate) continue;
      rewards.push({
        guildId,
        discordUserId,
        bucket: "routine",
        ...rate,
        at: completedAt,
        sourceEventType: DUSK_QUEST_SOURCE_EVENT_TYPE,
        // No quest id: one paid quest per member per week, whichever quest it was.
        sourceEventId: `week-${week}:${duskEarningDigest(guildId, member.identityId)}`,
        keySuffix: "quest",
        reason: `Weekly quest completed: ${assignment.quest.title(assignment.threshold)}`,
        playerTags: [...(tagsByMemberWeek.get(`${member.identityId}|${weekStart.toISOString()}`) ?? [])],
        activityStartAt: activityStartByMemberWeek.get(`${member.identityId}|${weekStart.toISOString()}`),
        accountPolicy: input.accountPolicy,
      });
    }
  }
  return rewards;
}

/** Purpose: this week and the previous one, never earlier than the program's start. */
function earningWindowStart(program: DuskEarningProgram, now: Date): Date {
  const previousWeek = duskEarningWeekStart(now).getTime() - DUSK_EARNING_WEEK_MS;
  return new Date(Math.max(previousWeek, program.startsAt.getTime()));
}

/**
 * Purpose: proactive swaps, only behind their own gate. A gate that starts before capture was deployed,
 * or evidence that cannot be read, withholds this reward alone; other earnings carry on.
 */
async function loadGatedProactiveSwaps(input: {
  program: DuskEarningProgram;
  env: NodeJS.ProcessEnv;
  from: Date;
  to: Date;
}): Promise<CompliantWarEvidence[]> {
  const { guildId } = input.program;
  const gate = await findEffectiveDuskProactiveSwapGate(guildId, input.env);
  if (!gate) return [];
  const startsAt = new Date(Math.max(gate.startsAt.getTime(), input.program.startsAt.getTime()));
  const from = new Date(Math.max(input.from.getTime(), startsAt.getTime()));
  if (input.to <= from) return [];
  try {
    const deployedAt = await findBaseSwapCaptureDeployedAt();
    if (!deployedAt || gate.startsAt < deployedAt) {
      console.warn(
        `[dusk] proactive swap credit off guild=${guildId}: start ${gate.startsAt.toISOString()} is not at or after deployment ${deployedAt?.toISOString() ?? "(unknown)"}`,
      );
      return [];
    }
    return await loadProactiveSwapEvidence({ guildId, from, to: input.to, startsAt });
  } catch (error) {
    console.error(`[dusk] proactive swap evidence failed guild=${guildId}: ${formatError(error)}`);
    return [];
  }
}

/** Purpose: everything currently provable for one guild. Safe to repeat, overlap or resume. */
export async function collectDuskRewards(
  program: DuskEarningProgram,
  now: Date,
  env: NodeJS.ProcessEnv = process.env,
): Promise<DuskEarningReward[]> {
  const { guildId } = program;
  // All account-based candidates carry this policy fingerprint to ledger admission. A settings revision
  // change during evidence collection rejects the candidate; the next run collects against the new policy.
  const authority = await getDuskGuildEconomyAuthority(guildId, undefined, env);
  const accountPolicy = accountPolicySnapshot(authority);
  const config = configOf(authority);
  const from = earningWindowStart(program, now);
  const warsTo = new Date(now.getTime() - DUSK_EARNING_SETTLE_MS);
  const [wars, swaps, repActions] = await Promise.all([
    warsTo > from ? loadCompliantWarEvidence({ guildId, from, to: warsTo }) : [],
    loadGatedProactiveSwaps({ program, env, from, to: warsTo }),
    now > from ? loadRepActionEvidence({ guildId, from, to: now }) : [],
  ]);
  const userByIdentity = await bindingsFor([...wars, ...swaps].map((war) => war.identityId));
  const rewards: DuskEarningReward[] = [];

  for (const war of wars) {
    const discordUserId = userByIdentity.get(war.identityId);
    const rate = guildRate(config, "fwaWar", war.at);
    if (!discordUserId || !rate) continue;
    rewards.push({
      guildId,
      discordUserId,
      bucket: "routine",
      ...rate,
      at: war.at,
      sourceEventType: DUSK_WAR_SOURCE_EVENT_TYPE,
      sourceEventId: `sync-${war.syncNumber}:${duskEarningDigest(guildId, war.identityId)}`,
      keySuffix: `war:${war.syncNumber}`,
      reason: `Compliant FWA war (sync ${war.syncNumber})`,
      playerTags: war.playerTags,
      activityStartAt: war.activityStartAt,
      accountPolicy,
    });
  }

  for (const swap of swaps) {
    const discordUserId = userByIdentity.get(swap.identityId);
    const rate = guildRate(config, "proactiveSwap", swap.at);
    if (!discordUserId || !rate) continue;
    rewards.push({
      guildId,
      discordUserId,
      bucket: "routine",
      ...rate,
      at: swap.at,
      sourceEventType: DUSK_SWAP_SOURCE_EVENT_TYPE,
      // One swap reward per member per sync, whichever account or announcement proved it.
      sourceEventId: `sync-${swap.syncNumber}:${duskEarningDigest(guildId, swap.identityId)}`,
      keySuffix: `swap:${swap.syncNumber}`,
      reason: `Proactive base swap (sync ${swap.syncNumber})`,
      playerTags: swap.playerTags,
      activityStartAt: swap.activityStartAt,
      accountPolicy,
    });
  }

  if (warsTo > from) {
    const guildRewards = await loadGuildRewards({
      guildId,
      from,
      to: warsTo,
      requireVerifiedAccounts: accountPolicy.requireVerifiedAccounts === true,
    });
    rewards.push(...guildRewards.map((reward) => ({ ...reward, accountPolicy })));
  }

  // A quest that cannot be evaluated withholds the quest alone; other earnings carry on and it is retried.
  try {
    rewards.push(...(await collectQuestRewards({ program, env, from, now, wars, accountPolicy, config })));
  } catch (error) {
    console.error(`[dusk] weekly quest evaluation failed guild=${guildId}: ${formatError(error)}`);
  }

  for (const action of repActions) {
    const rate = guildRate(config, "repAction", action.at);
    if (!rate) continue;
    rewards.push({
      guildId,
      discordUserId: action.discordUserId,
      bucket: "repWork",
      ...rate,
      at: action.at,
      sourceEventType: DUSK_REP_WORK_SOURCE_EVENT_TYPE,
      sourceEventId: action.eventId,
      keySuffix: action.eventId,
      reason: action.action === "MAIL_SENT" ? "Verified clan mail sent" : "Verified base-swap announcement posted",
    });
  }

  // Chronological, so which rewards fit under a cap does not depend on their category.
  return rewards.sort((a, b) => a.at.getTime() - b.at.getTime() || a.sourceEventId.localeCompare(b.sourceEventId));
}

export async function runDuskEarnings(input: {
  guildId: string;
  now?: Date;
  env?: NodeJS.ProcessEnv;
}): Promise<DuskEarningRun> {
  const env = input.env ?? process.env;
  const counts: Record<DuskEarningOutcome, number> = { CREDITED: 0, ALREADY_CREDITED: 0, CAP_REACHED: 0, REFUSED: 0 };
  const program = await findEffectiveDuskEarningProgram(input.guildId, env);
  if (!program) return { status: "DISABLED", counts };
  if (!isDuskEarningRuntime(env)) return { status: "NOT_ACTIVE_PRODUCTION_RUNTIME", counts };
  const now = input.now ?? new Date();
  const control = await readDuskEarningControlStatus(input.guildId, env, now);
  if (control.controlled && !control.enabled) return { status: "HELD", counts };
  const effectiveProgram = control.effectiveStartsAt
    ? { ...program, startsAt: new Date(Math.max(program.startsAt.getTime(), Date.parse(control.effectiveStartsAt))) }
    : program;
  if (now >= program.startsAt) {
    await assignDuskWeeklyQuests({ guildId: effectiveProgram.guildId, weekStart: duskEarningWeekStart(now), env }).catch(
      (error) => console.error(`[dusk] weekly quest assignment failed guild=${effectiveProgram.guildId}: ${formatError(error)}`),
    );
  }
  const collected = await collectDuskRewards(effectiveProgram, now, env);
  const rewards = await filterDuskEarningCandidates(input.guildId, collected);
  if (rewards.length === 0) return { status: "COMPLETED", counts };
  if (!(await ensureDuskEarningPolicy())) return { status: "DISABLED", counts };
  const ratePolicies = new Map(rewards.flatMap((reward) => (reward.ratePolicy ? [[reward.ratePolicy.version, reward.ratePolicy]] : [])));
  const usableRates = new Set<string>();
  for (const policy of ratePolicies.values()) if (await ensureDuskEarningPolicy(policy)) usableRates.add(policy.version);
  for (const reward of rewards) {
    if (reward.ratePolicy && !usableRates.has(reward.ratePolicy.version)) continue;
    counts[await creditDuskReward(reward, env)] += 1;
  }
  return { status: "COMPLETED", counts };
}

/** Purpose: one member's quest for the current week; only active production stores a first pick. */
export async function getDuskQuestProgress(input: {
  guildId: string;
  discordUserId: string;
  now?: Date;
  env?: NodeJS.ProcessEnv;
}): Promise<DuskQuestProgress | { quest: null; reason: "UNVERIFIED_ACCOUNT" | "NOT_ENROLLED" } | null> {
  const program = await findEffectiveDuskEarningProgram(input.guildId, input.env ?? process.env);
  const now = input.now ?? new Date();
  if (!program || now < program.startsAt) return null;
  const env = input.env ?? process.env;
  const control = await readDuskEarningControlStatus(input.guildId, env, now);
  if (control.controlled && !control.enabled) return null;
  const effectiveProgram = control.effectiveStartsAt
    ? { ...program, startsAt: new Date(Math.max(program.startsAt.getTime(), Date.parse(control.effectiveStartsAt))) }
    : program;
  const enrollment = await findDuskEnrollment(input.guildId, input.discordUserId);
  if (!enrollment || enrollment.enrolledAt.getTime() > now.getTime()) return { quest: null, reason: "NOT_ENROLLED" };
  if (!(await hasEligibleDuskAccount(input.guildId, input.discordUserId))) return { quest: null, reason: "UNVERIFIED_ACCOUNT" };
  const links = await prisma.playerLink.findMany({
    where: { discordUserId: input.discordUserId, verificationStatus: { not: "REVOKED" } },
    select: { playerTag: true, verificationMethod: true, verificationStatus: true, verifiedByDiscordUserId: true, verifiedAt: true, discordUserId: true },
  });
  const authority = await getDuskGuildEconomyAuthority(input.guildId, undefined, env);
  if (authority.source === "unavailable") return { quest: null, reason: "UNVERIFIED_ACCOUNT" };
  if (!duskEarningRuleSetting(configOf(authority), "weeklyQuest").enabled) return null;
  const strict = authority.source === "database" && authority.config.accountEligibility.requireVerifiedAccounts;
  const eligibleLinks = links.filter((link) => !strict || isTokenOwnershipProof(link));
  const binding = await prisma.duskIdentityBinding.findUnique({ where: { discordUserId: input.discordUserId } });
  if (eligibleLinks.length === 0 || !binding) return { quest: null, reason: "UNVERIFIED_ACCOUNT" };
  const weekStart = duskEarningWeekStart(now);
  const assignment = (
    await loadDuskQuestAssignments({
      guildId: input.guildId,
      weekStart,
      identityIds: [binding.identityId],
      persist: isDuskEarningRuntime(env),
      env,
    })
  ).get(binding.identityId);
  if (!assignment) return null;
  const { quest, threshold } = assignment;
  const from = new Date(Math.max(weekStart.getTime(), effectiveProgram.startsAt.getTime(), enrollment.enrolledAt.getTime()));
  const playerTags = eligibleLinks.map((link) => link.playerTag);
  // Received troops count from every linked account, so contributions are read for all of them.
  const linkedPlayerTags = (
    await prisma.playerLink.findMany({ where: { discordUserId: input.discordUserId, verificationStatus: { not: "REVOKED" } }, select: { playerTag: true } })
  ).map((link) => link.playerTag);
  const wars = await loadCompliantWarEvidence({ guildId: input.guildId, from, to: now, playerTags });
  const enrolledAtByIdentity = new Map([[binding.identityId, enrollment.enrolledAt]]);
  const raid = (await loadRaidQuestEvidence({ guildId: input.guildId, from, to: now, playerTags, env, enrolledAtByIdentity })).find(
    (candidate) => candidate.identityId === binding.identityId,
  );
  const contributions = await loadContributionQuestEvidence({
    guildId: input.guildId,
    from,
    to: now,
    playerTags: linkedPlayerTags,
    enrolledAtByIdentity,
  });
  const contribution = contributions.find((candidate) => candidate.identityId === binding.identityId);
  const { completed, target } = quest.evaluate(
    {
      compliantWarTimes: wars.filter((war) => war.identityId === binding.identityId && war.activityStartAt >= enrollment.enrolledAt).map((war) => war.at),
      capitalGold: raid?.capitalGold ?? [],
      soloDistricts: raid?.soloDistricts ?? [],
      netDonations: contribution?.netDonations ? [contribution.netDonations] : [],
      capitalContributed: contribution?.capitalContributed ?? [],
    },
    threshold,
  );
  return {
    quest: { id: quest.id, source: quest.source, title: quest.title(threshold), target },
    completed,
    reward: duskEarningRuleSetting(configOf(authority), "weeklyQuest").amount,
  };
}
