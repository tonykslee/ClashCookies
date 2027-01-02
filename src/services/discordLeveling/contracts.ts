import { duskEarningWeekStart } from "../DuskEarningPolicy";

/** The guild-configured defaults are deliberately non-activating. */
export const DEFAULT_DISCORD_LEVEL_CONFIG = {
  levelingEnabled: false,
  presentsEnabled: false,
  leaderboardEnabled: false,
  rawAnalyticsEnabled: false,
  messageCooldownSeconds: 120,
  weeklyPresentIssuanceCap: 3,
  levelingActivatedAt: null,
  presentsActivatedAt: null,
  excludedChannelIds: [] as string[],
  excludedCategoryIds: [] as string[],
} as const;

export const DISCORD_LEVEL_COOLDOWN_CHOICES = [60, 120, 180, 300, 600] as const;

/**
 * No authenticated Dusk identity-erasure journal, startup replay gate, or leveling restore proof
 * exists yet. This is intentionally code-owned: a caller-supplied readiness value cannot enable
 * activity or present admission. Change only after the documented erasure and restore acceptance
 * has been implemented and independently verified.
 */
export const DUSK_DISCORD_LEVEL_PRIVACY_READY = false as const;

export const DISCORD_LEVEL_CURVE_VERSION = "discord-level-v1";
export const DISCORD_LEVEL_PRESENT_POLICY_VERSION = "discord-level-present-v1";
export const DISCORD_LEVEL_PRESENT_MAX_WEEKLY_CAP = 3;

/** Runtime equivalents of invariants that cannot be expressed in the migration allowlist. */
export function isValidDiscordLevelProgressXp(totalXp: bigint): boolean {
  return totalXp >= 0n;
}

export function isValidDiscordLevelMilestoneValues(input: Readonly<{
  level: number;
  crossingXp: bigint;
  presentCapSnapshot: number | null;
}>): boolean {
  return Number.isSafeInteger(input.level) && input.level > 0 && input.crossingXp > 0n &&
    (input.presentCapSnapshot === null || (
      Number.isSafeInteger(input.presentCapSnapshot) && input.presentCapSnapshot >= 0 &&
      input.presentCapSnapshot <= DISCORD_LEVEL_PRESENT_MAX_WEEKLY_CAP
    ));
}

export function isValidDuskLevelPresentValues(input: Readonly<{
  level: number;
  rewardAmount: number;
  policyVersion: string;
  issuedWeekStart: Date;
  state: string;
  openedAt: Date | null;
  ledgerEntryId: string | null;
}>): boolean {
  if (!Number.isSafeInteger(input.level) || input.level <= 0) return false;
  if (!Number.isSafeInteger(input.rewardAmount) || input.rewardAmount < 1 || input.rewardAmount > 10) return false;
  if (!input.policyVersion || !Number.isFinite(input.issuedWeekStart.getTime())) return false;
  if (input.state === "UNOPENED") return input.openedAt === null && input.ledgerEntryId === null;
  if (input.state === "OPENED") return input.openedAt instanceof Date && Number.isFinite(input.openedAt.getTime()) &&
    typeof input.ledgerEntryId === "string" && input.ledgerEntryId.length > 0;
  return false;
}

export type DiscordLevelGuildConfig = {
  levelingEnabled: boolean;
  presentsEnabled: boolean;
  leaderboardEnabled: boolean;
  rawAnalyticsEnabled: false;
  messageCooldownSeconds: number;
  weeklyPresentIssuanceCap: number;
  /** First durable activation boundaries; disabling clears them and re-enabling starts fresh. */
  levelingActivatedAt: string | null;
  presentsActivatedAt: string | null;
  excludedChannelIds: string[];
  excludedCategoryIds: string[];
};

/** Immutable effective policy snapshot captured by the L5 provider for one crossing transaction. */
export type EffectiveDiscordLevelPresentSettingsSnapshot = Readonly<Pick<
  DiscordLevelGuildConfig,
  "levelingEnabled" | "presentsEnabled" | "weeklyPresentIssuanceCap" | "levelingActivatedAt" | "presentsActivatedAt"
> & { guildId: string; revision: number }>;

/** Normalized event envelope. It contains no message content or Discord user ID. */
export type DiscordLevelMessageCandidate = {
  guildId: string;
  identityId: string;
  messageDigest: string;
  messageAt: Date;
  receivedAt: Date;
  channelAllowed: boolean;
  humanAuthored: boolean;
  nonCommand: boolean;
  repeatFilterPassed: boolean;
};

export type DiscordLevelMilestoneSnapshot = {
  guildId: string;
  identityId: string;
  level: number;
  crossingXp: bigint;
  reachedAt: Date;
  curveVersion: typeof DISCORD_LEVEL_CURVE_VERSION;
};

/** Result of L2's atomic receipt/cooldown/XP/milestone transaction. */
export type DiscordLevelActivityCommit = {
  duplicate: boolean;
  qualified: boolean;
  totalXp: bigint;
  level: number;
  progressXp: bigint;
  nextLevelXp: bigint;
  milestone: DiscordLevelMilestoneSnapshot | null;
};

/** L3 receives only durable crossings; currency remains owned by DuskLedgerService. */
export type DiscordLevelPresentIssueRequest = {
  milestone: DiscordLevelMilestoneSnapshot;
  enrolledAt: Date | null;
  presentsEnabled: boolean;
  earningHeld: boolean;
  privacyLifecycleVerified: boolean;
  weeklyCap: number;
  settingsRevision: number;
  levelingActivatedAt: string | null;
  presentsActivatedAt: string | null;
  issuedThisWeek: number;
};

export type DiscordLevelPresentOpenRequest = {
  presentId: string;
  guildId: string;
  identityId: string;
  earningHeld: boolean;
  ledgerSourceEventType: "discord-level-present";
  idempotencyKey: string;
};

export type LevelProgressBlockReason =
  | "GUILD_NOT_ALLOWED"
  | "FEATURE_DISABLED"
  | "RUNTIME_CANNOT_WRITE"
  | "PRIVACY_LIFECYCLE_UNVERIFIED"
  | "REQUIRED_FILTERS_UNAVAILABLE";

export type LevelProgressAdmission =
  | { allowed: true }
  | { allowed: false; reason: LevelProgressBlockReason };

export type LevelProgressAdmissionInput = {
  guildAllowed: boolean;
  runtimeCanWrite: boolean;
  featureEnabled: boolean;
  privacyLifecycleVerified: boolean;
  requiredFiltersAvailable: boolean;
};

/** Evaluates policy inputs without deciding whether the privacy lifecycle is production-ready. */
export function evaluateLevelProgressAdmission(input: LevelProgressAdmissionInput): LevelProgressAdmission {
  if (!input.guildAllowed) return { allowed: false, reason: "GUILD_NOT_ALLOWED" };
  if (!input.featureEnabled) return { allowed: false, reason: "FEATURE_DISABLED" };
  if (!input.runtimeCanWrite) return { allowed: false, reason: "RUNTIME_CANNOT_WRITE" };
  if (!input.requiredFiltersAvailable) return { allowed: false, reason: "REQUIRED_FILTERS_UNAVAILABLE" };
  if (!input.privacyLifecycleVerified) {
    return { allowed: false, reason: "PRIVACY_LIFECYCLE_UNVERIFIED" };
  }
  return { allowed: true };
}

/** Applies the immutable production privacy blocker at the activity write boundary. */
export function admitLevelProgressWrite(input: LevelProgressAdmissionInput): LevelProgressAdmission {
  return evaluateLevelProgressAdmission({
    ...input,
    privacyLifecycleVerified: DUSK_DISCORD_LEVEL_PRIVACY_READY && input.privacyLifecycleVerified,
  });
}

export type LevelPresentEligibilityReason =
  | "PRESENTS_DISABLED"
  | "MEMBER_NOT_ENROLLED"
  | "EARNING_HELD"
  | "PRIVACY_LIFECYCLE_UNVERIFIED"
  | "WEEKLY_ISSUANCE_CAP";

export type LevelPresentEligibility =
  | { eligible: true; weekStart: Date }
  | { eligible: false; reason: LevelPresentEligibilityReason; weekStart: Date };

export type LevelPresentEligibilityInput = {
  presentsEnabled: boolean;
  crossingAt: Date;
  enrolledAt: Date | null;
  weeklyCap: number;
  issuedThisWeek: number;
  earningHeld: boolean;
  privacyLifecycleVerified: boolean;
};

/** Evaluates present policy; issuance must also pass admitLevelPresentIssuance. */
export function evaluateLevelPresentEligibility(input: LevelPresentEligibilityInput): LevelPresentEligibility {
  if (!Number.isFinite(input.crossingAt.getTime())) throw new RangeError("crossingAt must be a valid date");
  if (!Number.isSafeInteger(input.weeklyCap) || input.weeklyCap < 0) {
    throw new RangeError("weeklyCap must be a nonnegative safe integer");
  }
  if (!Number.isSafeInteger(input.issuedThisWeek) || input.issuedThisWeek < 0) {
    throw new RangeError("issuedThisWeek must be a nonnegative safe integer");
  }

  const weekStart = duskEarningWeekStart(input.crossingAt);
  if (!input.presentsEnabled) return { eligible: false, reason: "PRESENTS_DISABLED", weekStart };
  if (!input.enrolledAt || !Number.isFinite(input.enrolledAt.getTime()) || input.enrolledAt > input.crossingAt) {
    return { eligible: false, reason: "MEMBER_NOT_ENROLLED", weekStart };
  }
  if (input.earningHeld) return { eligible: false, reason: "EARNING_HELD", weekStart };
  if (!input.privacyLifecycleVerified) {
    return { eligible: false, reason: "PRIVACY_LIFECYCLE_UNVERIFIED", weekStart };
  }
  if (input.issuedThisWeek >= input.weeklyCap) {
    return { eligible: false, reason: "WEEKLY_ISSUANCE_CAP", weekStart };
  }
  return { eligible: true, weekStart };
}

/** Applies the immutable production privacy blocker at the present issuance boundary. */
export function admitLevelPresentIssuance(input: LevelPresentEligibilityInput): LevelPresentEligibility {
  return evaluateLevelPresentEligibility({
    ...input,
    privacyLifecycleVerified: DUSK_DISCORD_LEVEL_PRIVACY_READY && input.privacyLifecycleVerified,
  });
}

