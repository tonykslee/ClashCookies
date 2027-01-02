import { DuskLevelPresentState, Prisma, type DiscordLevelMilestone, type DuskLevelPresent } from "@prisma/client";
import { randomInt } from "node:crypto";
import { readDuskEarningControlLocked } from "../DuskEarningRuntimeControl";
import { duskEarningWeekStart } from "../DuskEarningPolicy";
import {
  DISCORD_LEVEL_PRESENT_MAX_WEEKLY_CAP,
  DISCORD_LEVEL_PRESENT_POLICY_VERSION,
  evaluateLevelPresentEligibility,
  isValidDiscordLevelMilestoneValues,
  isValidDuskLevelPresentValues,
  type DiscordLevelMilestoneSnapshot,
  type EffectiveDiscordLevelPresentSettingsSnapshot,
  type LevelPresentEligibility,
  type LevelPresentEligibilityReason,
} from "../discordLeveling/contracts";
import { admitLevelPresentIssuance, type LevelPresentAdmissionReason } from "./admission";

const MAX_WEEKLY_PRESENT_CAP = 3;

export type DiscordLevelPresentCrossingSnapshot = Readonly<{
  settings: EffectiveDiscordLevelPresentSettingsSnapshot;
  enrolledAt: Date | null;
  earningHeld: boolean;
  issuedThisWeek: number;
  weeklyCap: number;
}>;

export type DiscordLevelPresentCrossingResult = {
  outcome: DiscordLevelMilestone["presentOutcome"];
  milestone: DiscordLevelMilestone;
  present: DuskLevelPresent | null;
  snapshot: DiscordLevelPresentCrossingSnapshot | null;
  duplicate: boolean;
};

export type DiscordLevelPresentCrossingTransaction = Prisma.TransactionClient;

function isValidReward(amount: number): boolean {
  return Number.isSafeInteger(amount) && amount >= 1 && amount <= 10;
}

function outcomeForBlockedAdmission(reason: LevelPresentAdmissionReason | LevelPresentEligibilityReason): DiscordLevelMilestone["presentOutcome"] {
  if (reason === "EARNING_HELD") return "EARNING_HELD";
  if (reason === "MEMBER_NOT_ENROLLED") return "MEMBER_NOT_ENROLLED";
  if (reason === "WEEKLY_ISSUANCE_CAP") return "WEEKLY_ISSUANCE_CAP";
  // The frozen milestone enum has no privacy-blocked value; disabled is the only safe terminal value.
  return "PRESENTS_DISABLED";
}

function policySnapshotVersion(settings: EffectiveDiscordLevelPresentSettingsSnapshot): string {
  return `${DISCORD_LEVEL_PRESENT_POLICY_VERSION}:r${settings.revision}:l${Number(settings.levelingEnabled)}:p${Number(settings.presentsEnabled)}:c${settings.weeklyPresentIssuanceCap}`;
}

/**
 * L2 calls this inside its receipt/cooldown/XP transaction in place of creating the milestone
 * itself. The milestone, fixed reward and weekly bucket increment commit or roll back together.
 * L5 supplies its immutable effective-settings snapshot; no nested transaction is opened here.
 */
export async function issueDiscordLevelPresentAtCrossing(
  tx: DiscordLevelPresentCrossingTransaction,
  input: Readonly<{
    milestone: DiscordLevelMilestoneSnapshot;
    settings: EffectiveDiscordLevelPresentSettingsSnapshot;
    persistMilestone?: (persistence: {
      presentOutcome: DiscordLevelMilestone["presentOutcome"];
      presentWeekStart: Date;
      presentCapSnapshot: number;
      presentPolicyVersion: string | null;
    }) => Promise<string>;
  }>,
): Promise<DiscordLevelPresentCrossingResult> {
  const snapshot = input.milestone;
  const settings: EffectiveDiscordLevelPresentSettingsSnapshot = Object.freeze({ ...input.settings });
  if (settings.guildId !== snapshot.guildId) throw new Error("Present settings guild does not match crossing guild.");
  if (!isValidDiscordLevelMilestoneValues({ level: snapshot.level, crossingXp: snapshot.crossingXp, presentCapSnapshot: settings.weeklyPresentIssuanceCap }) ||
      !Number.isSafeInteger(settings.revision) || settings.revision < 0 ||
      !Number.isFinite(snapshot.reachedAt.getTime()) || !snapshot.identityId || !snapshot.curveVersion ||
      !Number.isSafeInteger(settings.weeklyPresentIssuanceCap) ||
      settings.weeklyPresentIssuanceCap < 0 || settings.weeklyPresentIssuanceCap > DISCORD_LEVEL_PRESENT_MAX_WEEKLY_CAP) {
    throw new Error("Discord level crossing contains invalid persisted policy values.");
  }
  const weekStart = duskEarningWeekStart(snapshot.reachedAt);
  const lockKey = `dusk-level-present:${snapshot.guildId}:${snapshot.identityId}`;
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${lockKey}))`;

  const existing = await tx.discordLevelMilestone.findUnique({
    where: { guildId_identityId_level: { guildId: snapshot.guildId, identityId: snapshot.identityId, level: snapshot.level } },
  });
  if (existing) {
    if (!isValidDiscordLevelMilestoneValues({
      level: existing.level,
      crossingXp: existing.crossingXp,
      presentCapSnapshot: existing.presentCapSnapshot,
    })) throw new Error("Stored Discord level milestone violates its persistence invariants.");
    if (existing.crossingXp !== snapshot.crossingXp || existing.reachedAt.getTime() !== snapshot.reachedAt.getTime() || existing.curveVersion !== snapshot.curveVersion) {
      throw new Error("Discord level milestone replay does not match its durable crossing.");
    }
    const present = await tx.duskLevelPresent.findUnique({ where: { milestoneId: existing.id } });
    if (present && !isValidDuskLevelPresentValues(present)) {
      throw new Error("Stored Dusk present violates its persistence invariants.");
    }
    if ((existing.presentOutcome === "PRESENT_ISSUED") !== Boolean(present)) {
      throw new Error("Discord level milestone and fixed present inventory disagree.");
    }
    return {
      outcome: existing.presentOutcome,
      milestone: existing,
      present,
      snapshot: null,
      duplicate: true,
    };
  }

  const admission = await admitLevelPresentIssuance(snapshot.guildId, settings, tx, snapshot.reachedAt);
  const earningControl = await readDuskEarningControlLocked(tx, snapshot.guildId, process.env, snapshot.reachedAt);
  const earningHeld = earningControl.controlled && !earningControl.enabled;
  const enrollment = await tx.duskGuildEnrollment.findUnique({
    where: { guildId_identityId: { guildId: snapshot.guildId, identityId: snapshot.identityId } },
    select: { enrolledAt: true },
  });
  const enrolledAt = enrollment?.enrolledAt ?? null;
  const cap = settings.weeklyPresentIssuanceCap;
  const bucket = await tx.duskLevelPresentWeek.findUnique({
    where: { guildId_identityId_weekStart: { guildId: snapshot.guildId, identityId: snapshot.identityId, weekStart } },
    select: { issuedCount: true },
  });
  const issuedThisWeek = bucket?.issuedCount ?? 0;
  if (!Number.isSafeInteger(issuedThisWeek) || issuedThisWeek < 0) {
    throw new Error("Weekly present bucket violates its persistence invariants.");
  }
  const inventoryCount = await tx.duskLevelPresent.count({
    where: { guildId: snapshot.guildId, identityId: snapshot.identityId, issuedWeekStart: weekStart },
  });
  if (inventoryCount !== issuedThisWeek) throw new Error("Weekly present bucket does not match durable issued inventory.");
  const crossingSnapshot: DiscordLevelPresentCrossingSnapshot = Object.freeze({
    settings,
    enrolledAt: enrolledAt ? new Date(enrolledAt.getTime()) : null,
    earningHeld,
    issuedThisWeek,
    weeklyCap: cap,
  });
  const eligibilityInput = {
    presentsEnabled: settings.presentsEnabled,
    crossingAt: snapshot.reachedAt,
    enrolledAt,
    weeklyCap: cap,
    issuedThisWeek,
    earningHeld,
    // The code-owned admission wrapper above is the only privacy authority at this write boundary.
    privacyLifecycleVerified: true,
  };
  const eligibility: LevelPresentEligibility = evaluateLevelPresentEligibility(eligibilityInput);

  let outcome: DiscordLevelMilestone["presentOutcome"];
  let present: DuskLevelPresent | null = null;
  if (!admission.allowed) outcome = outcomeForBlockedAdmission(admission.reason);
  else if (!Number.isSafeInteger(cap) || cap < 0 || cap > MAX_WEEKLY_PRESENT_CAP) outcome = "PRESENTS_DISABLED";
  else if (!eligibility.eligible) outcome = outcomeForBlockedAdmission(eligibility.reason);
  else outcome = "PRESENT_ISSUED";

  const milestoneData = {
    ...snapshot,
    presentWeekStart: weekStart,
    presentCapSnapshot: cap,
    presentOutcome: outcome,
    presentPolicyVersion: policySnapshotVersion(settings),
  };
  const milestoneId = input.persistMilestone
    ? await input.persistMilestone({
      presentOutcome: outcome,
      presentWeekStart: weekStart,
      presentCapSnapshot: cap,
      presentPolicyVersion: policySnapshotVersion(settings),
    })
    : (await tx.discordLevelMilestone.create({ data: milestoneData })).id;
  const milestone = await tx.discordLevelMilestone.findUnique({ where: { id: milestoneId } });
  if (!milestone) throw new Error("Present crossing milestone was not persisted in the transaction.");
  if (!isValidDiscordLevelMilestoneValues({
    level: milestone.level,
    crossingXp: milestone.crossingXp,
    presentCapSnapshot: milestone.presentCapSnapshot,
  })) throw new Error("Persisted Discord level milestone violates its invariants.");

  if (outcome === "PRESENT_ISSUED") {
    const rewardAmount = randomInt(1, 11);
    if (!isValidReward(rewardAmount)) throw new Error("Cryptographic present reward was outside the approved range.");
    await tx.duskLevelPresentWeek.upsert({
      where: { guildId_identityId_weekStart: { guildId: snapshot.guildId, identityId: snapshot.identityId, weekStart } },
      create: { guildId: snapshot.guildId, identityId: snapshot.identityId, weekStart, issuedCount: 1 },
      update: { issuedCount: { increment: 1 } },
    });
    present = await tx.duskLevelPresent.create({
      data: {
        guildId: snapshot.guildId,
        identityId: snapshot.identityId,
        level: snapshot.level,
        milestoneId: milestone.id,
        rewardAmount,
        policyVersion: policySnapshotVersion(settings),
        issuedWeekStart: weekStart,
        state: DuskLevelPresentState.UNOPENED,
      },
    });
    if (!isValidDuskLevelPresentValues(present)) {
      throw new Error("Created Dusk present violates its persistence invariants.");
    }
  }
  return { outcome, milestone, present, snapshot: crossingSnapshot, duplicate: false };
}
