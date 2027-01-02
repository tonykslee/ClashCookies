import { describe, expect, it } from "vitest";
import { duskEarningWeekStart } from "../src/services/DuskEarningPolicy";
import {
  DEFAULT_DISCORD_LEVEL_CONFIG,
  DUSK_DISCORD_LEVEL_PRIVACY_READY,
  admitLevelPresentIssuance,
  admitLevelProgressWrite,
  evaluateLevelPresentEligibility,
  evaluateLevelProgressAdmission,
  isValidDiscordLevelMilestoneValues,
  isValidDiscordLevelProgressXp,
  isValidDuskLevelPresentValues,
} from "../src/services/discordLeveling/contracts";
import { levelFromXp, levelThreshold } from "../src/services/discordLeveling/levelCurve";

describe("Discord level curve", () => {
  it.each([
    [0n, 0],
    [9n, 0],
    [10n, 1],
    [24n, 1],
    [25n, 2],
    [44n, 2],
    [45n, 3],
    [25_750n, 100],
  ])("maps %s XP to level %i", (xp, expected) => {
    expect(levelFromXp(xp)).toBe(expected);
  });

  it("uses exact cumulative thresholds at level boundaries", () => {
    expect(levelThreshold(0)).toBe(0n);
    expect(levelThreshold(1)).toBe(10n);
    expect(levelThreshold(2)).toBe(25n);
    expect(levelThreshold(100)).toBe(25_750n);
  });

  it("rejects invalid XP and level values", () => {
    expect(() => levelFromXp(-1n)).toThrow(RangeError);
    expect(() => levelThreshold(-1)).toThrow(RangeError);
    expect(() => levelThreshold(1.5)).toThrow(RangeError);
  });

  it("keeps the search inside the supported storage bound for very large XP", () => {
    expect(levelFromXp(levelThreshold(2_147_483_647) - 1n)).toBe(2_147_483_646);
    expect(() => levelFromXp(levelThreshold(2_147_483_647))).toThrow(RangeError);
  });
});

describe("Discord level admission contract", () => {
  const ready = {
    guildAllowed: true,
    runtimeCanWrite: true,
    featureEnabled: true,
    privacyLifecycleVerified: true,
    requiredFiltersAvailable: true,
  };

  it("defaults every member-visible activity feature off and privacy-blocked", () => {
    expect(DEFAULT_DISCORD_LEVEL_CONFIG).toEqual({
      levelingEnabled: false,
      presentsEnabled: false,
      leaderboardEnabled: false,
      rawAnalyticsEnabled: false,
      messageCooldownSeconds: 120,
      weeklyPresentIssuanceCap: 3,
      levelingActivatedAt: null,
      presentsActivatedAt: null,
      excludedChannelIds: [],
      excludedCategoryIds: [],
    });
    expect(DUSK_DISCORD_LEVEL_PRIVACY_READY).toBe(false);
  });

  it("fails closed when privacy replay or required gateway filters are unavailable", () => {
    expect(evaluateLevelProgressAdmission({ ...ready, privacyLifecycleVerified: DUSK_DISCORD_LEVEL_PRIVACY_READY }))
      .toEqual({ allowed: false, reason: "PRIVACY_LIFECYCLE_UNVERIFIED" });
    expect(evaluateLevelProgressAdmission({ ...ready, requiredFiltersAvailable: false }))
      .toEqual({ allowed: false, reason: "REQUIRED_FILTERS_UNAVAILABLE" });
  });

  it("does not let a caller-supplied privacy proof override the code-owned blocker", () => {
    expect(admitLevelProgressWrite({ ...ready, privacyLifecycleVerified: true }))
      .toEqual({ allowed: false, reason: "PRIVACY_LIFECYCLE_UNVERIFIED" });
  });

  it("keeps pure policy evaluation positive while write admission remains code-owned", () => {
    expect(evaluateLevelProgressAdmission(ready)).toEqual({ allowed: true });
    expect(admitLevelProgressWrite(ready)).toEqual({ allowed: false, reason: "PRIVACY_LIFECYCLE_UNVERIFIED" });
  });

  it("fails closed on guild, feature, or non-writable runtime denial", () => {
    expect(evaluateLevelProgressAdmission({ ...ready, guildAllowed: false }))
      .toEqual({ allowed: false, reason: "GUILD_NOT_ALLOWED" });
    expect(evaluateLevelProgressAdmission({ ...ready, featureEnabled: false }))
      .toEqual({ allowed: false, reason: "FEATURE_DISABLED" });
    expect(evaluateLevelProgressAdmission({ ...ready, runtimeCanWrite: false }))
      .toEqual({ allowed: false, reason: "RUNTIME_CANNOT_WRITE" });
  });
});

describe("leveling persistence invariants", () => {
  it("rejects negative progress, invalid milestone values, and caps outside 0..3", () => {
    expect(isValidDiscordLevelProgressXp(0n)).toBe(true);
    expect(isValidDiscordLevelProgressXp(-1n)).toBe(false);
    expect(isValidDiscordLevelMilestoneValues({ level: 1, crossingXp: 10n, presentCapSnapshot: 3 })).toBe(true);
    expect(isValidDiscordLevelMilestoneValues({ level: 0, crossingXp: 10n, presentCapSnapshot: 3 })).toBe(false);
    expect(isValidDiscordLevelMilestoneValues({ level: 1, crossingXp: 0n, presentCapSnapshot: 3 })).toBe(false);
    expect(isValidDiscordLevelMilestoneValues({ level: 1, crossingXp: 10n, presentCapSnapshot: 4 })).toBe(false);
  });

  it("requires fixed present rewards and consistent open state evidence", () => {
    const unopened = {
      level: 1,
      rewardAmount: 10,
      policyVersion: "discord-level-present-v1:r1",
      issuedWeekStart: new Date("2027-01-04T00:00:00.000Z"),
      state: "UNOPENED",
      openedAt: null,
      ledgerEntryId: null,
    };
    expect(isValidDuskLevelPresentValues(unopened)).toBe(true);
    expect(isValidDuskLevelPresentValues({ ...unopened, rewardAmount: 11 })).toBe(false);
    expect(isValidDuskLevelPresentValues({ ...unopened, openedAt: new Date() })).toBe(false);
    expect(isValidDuskLevelPresentValues({ ...unopened, state: "OPENED" })).toBe(false);
    expect(isValidDuskLevelPresentValues({ ...unopened, state: "OPENED", openedAt: new Date(), ledgerEntryId: "ledger-1" })).toBe(true);
  });
});

describe("weekly present issuance policy", () => {
  const crossingAt = new Date("2027-01-03T23:59:59.999Z");
  const weekStart = duskEarningWeekStart(crossingAt);
  const eligible = {
    presentsEnabled: true,
    crossingAt,
    enrolledAt: new Date("2027-01-01T00:00:00.000Z"),
    weeklyCap: 3,
    issuedThisWeek: 2,
    earningHeld: false,
    privacyLifecycleVerified: true,
  };

  it("reuses the established Monday 00:00 UTC week boundary", () => {
    expect(evaluateLevelPresentEligibility(eligible)).toEqual({ eligible: true, weekStart });
    expect(admitLevelPresentIssuance(eligible)).toEqual({
      eligible: false,
      reason: "PRIVACY_LIFECYCLE_UNVERIFIED",
      weekStart,
    });
    expect(weekStart.toISOString()).toBe("2026-12-28T00:00:00.000Z");
    expect(duskEarningWeekStart(new Date("2027-01-04T00:00:00.000Z")).toISOString())
      .toBe("2027-01-04T00:00:00.000Z");
  });

  it("reuses the established Monday 00:00 UTC week boundary while privacy is unverified", () => {
    expect(evaluateLevelPresentEligibility(eligible)).toEqual({ eligible: true, weekStart });
    expect(admitLevelPresentIssuance(eligible)).toEqual({
      eligible: false,
      reason: "PRIVACY_LIFECYCLE_UNVERIFIED",
      weekStart,
    });
  });

  it("counts issuance rather than opening and permanently refuses a capped crossing", () => {
    expect(evaluateLevelPresentEligibility({ ...eligible, issuedThisWeek: 3 }))
      .toEqual({ eligible: false, reason: "WEEKLY_ISSUANCE_CAP", weekStart });
  });

  it("keeps present admission blocked before the issuance cap can grant a present", () => {
    expect(admitLevelPresentIssuance({ ...eligible, issuedThisWeek: 0 }))
      .toEqual({ eligible: false, reason: "PRIVACY_LIFECYCLE_UNVERIFIED", weekStart });
  });

  it("requires enrollment by the crossing time and never backfills", () => {
    expect(evaluateLevelPresentEligibility({ ...eligible, enrolledAt: null }))
      .toEqual({ eligible: false, reason: "MEMBER_NOT_ENROLLED", weekStart });
    expect(evaluateLevelPresentEligibility({ ...eligible, enrolledAt: new Date(crossingAt.getTime() + 1) }))
      .toEqual({ eligible: false, reason: "MEMBER_NOT_ENROLLED", weekStart });
  });

  it("keeps issued inventory but refuses new issuance while held or disabled", () => {
    expect(evaluateLevelPresentEligibility({ ...eligible, presentsEnabled: false }))
      .toEqual({ eligible: false, reason: "PRESENTS_DISABLED", weekStart });
    expect(evaluateLevelPresentEligibility({ ...eligible, earningHeld: true }))
      .toEqual({ eligible: false, reason: "EARNING_HELD", weekStart });
  });

  it("fails closed while privacy lifecycle safety is unverified", () => {
    expect(evaluateLevelPresentEligibility({ ...eligible, privacyLifecycleVerified: false }))
      .toEqual({ eligible: false, reason: "PRIVACY_LIFECYCLE_UNVERIFIED", weekStart });
  });

  it("does not let a caller-supplied privacy proof authorize present issuance", () => {
    expect(admitLevelPresentIssuance({ ...eligible, privacyLifecycleVerified: true }))
      .toEqual({ eligible: false, reason: "PRIVACY_LIFECYCLE_UNVERIFIED", weekStart });
  });
});
