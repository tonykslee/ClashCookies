import { describe, expect, it, vi } from "vitest";
import { DuskPresentService } from "../src/services/duskPresent/DuskPresentService";
import { DUSK_DISCORD_LEVEL_PRIVACY_READY, evaluateLevelPresentEligibility } from "../src/services/discordLeveling/contracts";

describe("DuskPresentService privacy admission", () => {
  it("does not persist or settle a present while L1 privacy readiness is false", async () => {
    const ledger = { recordDiscordLevelPresent: vi.fn() };
    const service = new DuskPresentService({ ledger: ledger as never });
    const milestone = {
      guildId: "guild-a",
      identityId: "11111111-1111-4111-8111-111111111111",
      level: 1,
      crossingXp: 10n,
      reachedAt: new Date("2027-01-05T12:00:00.000Z"),
      curveVersion: "discord-level-v1" as const,
    };

    const issued = await service.issuePresent({
      milestone,
      enrolledAt: new Date("2027-01-01T00:00:00.000Z"),
      presentsEnabled: true,
      earningHeld: false,
      privacyLifecycleVerified: true,
      weeklyCap: 3,
      issuedThisWeek: 0,
    });

    expect(DUSK_DISCORD_LEVEL_PRIVACY_READY).toBe(false);
    expect(issued).toMatchObject({ status: "blocked", reason: "PRIVACY_LIFECYCLE_UNVERIFIED" });
    expect(ledger.recordDiscordLevelPresent).not.toHaveBeenCalled();
  });

  it("preserves unopened inventory and does not call the ledger when opening is held", async () => {
    const ledger = { recordDiscordLevelPresent: vi.fn() };
    const service = new DuskPresentService({ ledger: ledger as never });

    const opened = await service.openPresent({
      presentId: "present-a",
      guildId: "guild-a",
      identityId: "11111111-1111-4111-8111-111111111111",
      earningHeld: true,
      ledgerSourceEventType: "discord-level-present",
      idempotencyKey: "discord-level-present:present-a",
    });

    expect(opened).toMatchObject({ status: "blocked", reason: "EARNING_HELD" });
    expect(ledger.recordDiscordLevelPresent).not.toHaveBeenCalled();
  });

  it("refuses disabled, pre-enrollment, and held crossings without issuing a gift", async () => {
    const ledger = { recordDiscordLevelPresent: vi.fn() };
    const service = new DuskPresentService({ ledger: ledger as never });
    const milestone = {
      guildId: "guild-a",
      identityId: "11111111-1111-4111-8111-111111111111",
      level: 1,
      crossingXp: 10n,
      reachedAt: new Date("2027-01-05T12:00:00.000Z"),
      curveVersion: "discord-level-v1" as const,
    };
    const base = {
      milestone,
      enrolledAt: new Date("2027-01-01T00:00:00.000Z"),
      presentsEnabled: true,
      earningHeld: false,
      privacyLifecycleVerified: true,
      weeklyCap: 3,
      issuedThisWeek: 0,
    };

    const results = await Promise.all([
      service.issuePresent({ ...base, presentsEnabled: false }),
      service.issuePresent({ ...base, enrolledAt: null }),
      service.issuePresent({ ...base, earningHeld: true }),
    ]);

    expect(results.map((result) => result.reason)).toEqual([
      "PRESENTS_DISABLED",
      "MEMBER_NOT_ENROLLED",
      "EARNING_HELD",
    ]);
    expect(ledger.recordDiscordLevelPresent).not.toHaveBeenCalled();
    expect(evaluateLevelPresentEligibility({
      presentsEnabled: true,
      crossingAt: milestone.reachedAt,
      enrolledAt: base.enrolledAt,
      weeklyCap: 3,
      issuedThisWeek: 3,
      earningHeld: false,
      privacyLifecycleVerified: true,
    })).toMatchObject({ eligible: false, reason: "WEEKLY_ISSUANCE_CAP" });
  });
});
