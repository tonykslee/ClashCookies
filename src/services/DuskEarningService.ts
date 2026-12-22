import { isDeepStrictEqual } from "node:util";
import { Prisma } from "@prisma/client";

import { formatError } from "../helper/formatError";
import { prisma } from "../prisma";
import { findBaseSwapCaptureDeployedAt, loadProactiveSwapEvidence } from "./DuskBaseSwapEvidence";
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
  findDuskEarningProgram,
  findDuskProactiveSwapGate,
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
import { selectDuskQuest, type DuskQuest } from "./DuskQuestService";
import { isActivePollingMode, resolveRuntimeEnvironment } from "./PollingModeService";

export const DUSK_WAR_SOURCE_EVENT_TYPE = "dusk-fwa-war";
export const DUSK_SWAP_SOURCE_EVENT_TYPE = "dusk-base-swap";
export const DUSK_QUEST_SOURCE_EVENT_TYPE = "dusk-weekly-quest";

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
};

export type DuskEarningRun = {
  status: "COMPLETED" | "DISABLED" | "NOT_ACTIVE_PRODUCTION_RUNTIME";
  counts: Record<DuskEarningOutcome, number>;
};

export type DuskQuestProgress = {
  quest: DuskQuest;
  completed: number;
  reward: number;
};

export function isDuskEarningRuntime(env: NodeJS.ProcessEnv = process.env): boolean {
  return isActivePollingMode(env) && resolveRuntimeEnvironment(env) === "prod";
}

/** Purpose: store the approved rates once, and refuse to credit if the stored version says otherwise. */
export async function ensureDuskEarningPolicy(): Promise<boolean> {
  const { version, policyKey, definition } = DUSK_EARNING_POLICY;
  // Not an upsert: overlapping first runs would both insert, and one would fail on the unique version.
  await prisma.duskRewardPolicyVersion.createMany({
    data: [{ version, policyKey, definition: definition as unknown as Prisma.InputJsonValue }],
    skipDuplicates: true,
  });
  const stored = await prisma.duskRewardPolicyVersion.findUniqueOrThrow({ where: { version } });
  return stored.policyKey === policyKey && isDeepStrictEqual(stored.definition, definition);
}

/** Purpose: the one write path for earnings; the ledger owns cap, idempotency and source claims. */
export async function creditDuskReward(reward: DuskEarningReward): Promise<DuskEarningOutcome> {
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
        policyVersion: DUSK_EARNING_POLICY.version,
      },
      { bucketPrefix, limit: DUSK_EARNING_POLICY.definition.weeklyCaps[reward.bucket] },
    );
    return result.outcome === "applied" && !result.duplicate ? "CREDITED" : "ALREADY_CREDITED";
  } catch (error) {
    if (error instanceof DuskEarningCapReachedError) return "CAP_REACHED";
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
  const groups = new Map<string, { identityId: string; weekStart: Date; times: Date[] }>();
  for (const war of wars) {
    const weekStart = duskEarningWeekStart(war.at);
    const key = `${war.identityId}|${weekStart.toISOString()}`;
    const group = groups.get(key) ?? { identityId: war.identityId, weekStart, times: [] };
    group.times.push(war.at);
    groups.set(key, group);
  }
  return [...groups.values()];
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
  const gate = findDuskProactiveSwapGate(guildId, input.env);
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
  const { rates } = DUSK_EARNING_POLICY.definition;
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
    if (!discordUserId) continue;
    rewards.push({
      guildId,
      discordUserId,
      bucket: "routine",
      amount: rates.fwaWar,
      at: war.at,
      sourceEventType: DUSK_WAR_SOURCE_EVENT_TYPE,
      sourceEventId: `sync-${war.syncNumber}:${duskEarningDigest(guildId, war.identityId)}`,
      keySuffix: `war:${war.syncNumber}`,
      reason: `Compliant FWA war (sync ${war.syncNumber})`,
    });
  }

  for (const swap of swaps) {
    const discordUserId = userByIdentity.get(swap.identityId);
    if (!discordUserId) continue;
    rewards.push({
      guildId,
      discordUserId,
      bucket: "routine",
      amount: rates.proactiveSwap,
      at: swap.at,
      sourceEventType: DUSK_SWAP_SOURCE_EVENT_TYPE,
      // One swap reward per member per sync, whichever account or announcement proved it.
      sourceEventId: `sync-${swap.syncNumber}:${duskEarningDigest(guildId, swap.identityId)}`,
      keySuffix: `swap:${swap.syncNumber}`,
      reason: `Proactive base swap (sync ${swap.syncNumber})`,
    });
  }

  for (const group of groupWarsByMemberWeek(wars)) {
    const discordUserId = userByIdentity.get(group.identityId);
    const quest = selectDuskQuest({ guildId, identityId: group.identityId, weekStart: group.weekStart });
    if (!discordUserId || !quest) continue;
    const progress = quest.progress({ compliantWarTimes: group.times });
    if (progress.length < quest.target) continue;
    const week = group.weekStart.toISOString().slice(0, 10);
    rewards.push({
      guildId,
      discordUserId,
      bucket: "routine",
      amount: rates.weeklyQuest,
      at: progress[quest.target - 1],
      sourceEventType: DUSK_QUEST_SOURCE_EVENT_TYPE,
      // No quest id: one paid quest per member per week, whichever quest it was.
      sourceEventId: `week-${week}:${duskEarningDigest(guildId, group.identityId)}`,
      keySuffix: "quest",
      reason: `Weekly quest completed: ${quest.title}`,
    });
  }

  for (const action of repActions) {
    rewards.push({
      guildId,
      discordUserId: action.discordUserId,
      bucket: "repWork",
      amount: rates.repAction,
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
  const program = findDuskEarningProgram(input.guildId, env);
  if (!program) return { status: "DISABLED", counts };
  if (!isDuskEarningRuntime(env)) return { status: "NOT_ACTIVE_PRODUCTION_RUNTIME", counts };
  const rewards = await collectDuskRewards(program, input.now ?? new Date(), env);
  if (rewards.length === 0) return { status: "COMPLETED", counts };
  if (!(await ensureDuskEarningPolicy())) return { status: "DISABLED", counts };
  for (const reward of rewards) counts[await creditDuskReward(reward)] += 1;
  return { status: "COMPLETED", counts };
}

/** Purpose: read one member's quest for the current week. Writes nothing. */
export async function getDuskQuestProgress(input: {
  guildId: string;
  discordUserId: string;
  now?: Date;
  env?: NodeJS.ProcessEnv;
}): Promise<DuskQuestProgress | { quest: null; reason: "UNVERIFIED_ACCOUNT" } | null> {
  const program = findDuskEarningProgram(input.guildId, input.env ?? process.env);
  const now = input.now ?? new Date();
  if (!program || now < program.startsAt) return null;
  const links = await prisma.playerLink.findMany({
    where: { discordUserId: input.discordUserId, verificationMethod: "PLAYER_API_TOKEN", verificationStatus: "VERIFIED" },
    select: { playerTag: true },
  });
  const binding = await prisma.duskIdentityBinding.findUnique({ where: { discordUserId: input.discordUserId } });
  if (links.length === 0 || !binding) return { quest: null, reason: "UNVERIFIED_ACCOUNT" };
  const weekStart = duskEarningWeekStart(now);
  const quest = selectDuskQuest({ guildId: input.guildId, identityId: binding.identityId, weekStart });
  if (!quest) return null;
  const wars = await loadCompliantWarEvidence({
    guildId: input.guildId,
    from: new Date(Math.max(weekStart.getTime(), program.startsAt.getTime())),
    to: now,
    playerTags: links.map((link) => link.playerTag),
  });
  const times = wars.filter((war) => war.identityId === binding.identityId).map((war) => war.at);
  return {
    quest,
    completed: Math.min(quest.progress({ compliantWarTimes: times }).length, quest.target),
    reward: DUSK_EARNING_POLICY.definition.rates.weeklyQuest,
  };
}
