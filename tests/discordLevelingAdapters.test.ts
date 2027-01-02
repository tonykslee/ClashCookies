import { describe, expect, it, vi } from "vitest";
import { DEFAULT_DISCORD_LEVEL_CONFIG } from "../src/services/discordLeveling/contracts";
import { admitEffectiveLevelPresentIssuance, evaluateEffectiveDiscordLevelSettings } from "../src/services/discordLeveling/effectiveSettings";
import { authorizeDiscordLevelControl, loadDiscordLevelProgressView, type DiscordLevelPresentReloadedState } from "../src/services/discordLeveling/viewAdapters";
import { buildDiscordLevelCustomId } from "../src/services/discordLeveling/views";

const context = { guildId: "123456789012345678", ownerId: "234567890123456789" };

describe("Discord leveling owner adapters", () => {
  it("keeps progress blocked even when every caller supplied setting and runtime gate is positive", () => {
    const result = evaluateEffectiveDiscordLevelSettings({
      config: { ...DEFAULT_DISCORD_LEVEL_CONFIG, levelingEnabled: true },
      guildAllowed: true,
      platformPolicyAllowed: true,
      runtimeCanWrite: true,
      requiredFiltersAvailable: true,
    });
    expect(result.progressWriteAllowed).toBe(false);
    expect(result.progressReadAllowed).toBe(false);
    expect(result.blocker).toBe("PRIVACY_LIFECYCLE_UNVERIFIED");
  });

  it("keeps present issuance blocked at its write boundary despite a caller-supplied proof", () => {
    expect(admitEffectiveLevelPresentIssuance({
      levelingEnabled: true,
      presentsEnabled: true,
      crossingAt: new Date("2027-01-05T00:00:00.000Z"),
      enrolledAt: new Date("2027-01-01T00:00:00.000Z"),
      weeklyCap: 3,
      issuedThisWeek: 0,
      earningHeld: false,
      privacyLifecycleVerified: true,
      guildAllowed: true,
      platformPolicyAllowed: true,
      runtimeCanWrite: true,
    })).toMatchObject({ eligible: false, reason: "PRIVACY_LIFECYCLE_UNVERIFIED" });
  });

  it("does not query member progress while the effective privacy gate is closed", async () => {
    const reader = {
      findIdentityId: vi.fn(),
      isEnrolled: vi.fn(),
      readProgress: vi.fn(),
      readLeaderboard: vi.fn(),
    };
    const settings = evaluateEffectiveDiscordLevelSettings({
      config: { ...DEFAULT_DISCORD_LEVEL_CONFIG, levelingEnabled: true },
      guildAllowed: true,
      platformPolicyAllowed: true,
      runtimeCanWrite: true,
      requiredFiltersAvailable: true,
    });
    const view = await loadDiscordLevelProgressView({ context, settings, reader, displayName: () => null });
    expect(view).toMatchObject({ status: "unavailable", context });
    expect(reader.findIdentityId).not.toHaveBeenCalled();
    expect(reader.readProgress).not.toHaveBeenCalled();
    expect(reader.readLeaderboard).not.toHaveBeenCalled();
  });

  it("binds control actions to the live guild and owner, then reloads the present before opening", async () => {
    const customId = buildDiscordLevelCustomId("open", context, "present-opaque");
    const state: DiscordLevelPresentReloadedState = {
      ...context,
      state: "unopened",
      earningHeld: false,
      levelingEnabled: true,
      presentsEnabled: true,
      privacyLifecycleVerified: false,
      guildAllowed: true,
      platformPolicyAllowed: true,
      runtimeCanWrite: true,
    };
    const reload = vi.fn().mockResolvedValue(state);
    await expect(authorizeDiscordLevelControl({ customId, interactionGuildId: "345678901234567890", interactionUserId: context.ownerId, reload }))
      .resolves.toEqual({ allowed: false, reason: "wrong-guild" });
    expect(reload).not.toHaveBeenCalled();
    await expect(authorizeDiscordLevelControl({ customId, interactionGuildId: context.guildId, interactionUserId: "345678901234567890", reload }))
      .resolves.toEqual({ allowed: false, reason: "wrong-owner" });
    expect(reload).not.toHaveBeenCalled();
    await expect(authorizeDiscordLevelControl({ customId, interactionGuildId: context.guildId, interactionUserId: context.ownerId, reload }))
      .resolves.toEqual({ allowed: false, reason: "privacy-unverified" });
    expect(reload).toHaveBeenCalledTimes(1);
    expect(reload).toHaveBeenCalledWith(context.guildId, context.ownerId, "present-opaque");
  });

  it("rejects a stale or held present after reloading current state", async () => {
    const customId = buildDiscordLevelCustomId("open", context, "present-opaque");
    const authorize = (state: DiscordLevelPresentReloadedState) => authorizeDiscordLevelControl({
      customId,
      interactionGuildId: context.guildId,
      interactionUserId: context.ownerId,
      reload: async () => state,
    });
    await expect(authorize({ ...context, state: "opened", earningHeld: false, levelingEnabled: true, presentsEnabled: true, privacyLifecycleVerified: true, guildAllowed: true, platformPolicyAllowed: true, runtimeCanWrite: true }))
      .resolves.toEqual({ allowed: false, reason: "stale-present" });
    await expect(authorize({ ...context, state: "unopened", earningHeld: true, levelingEnabled: true, presentsEnabled: true, privacyLifecycleVerified: true, guildAllowed: true, platformPolicyAllowed: true, runtimeCanWrite: true }))
      .resolves.toEqual({ allowed: false, reason: "opening-held" });
  });
});
