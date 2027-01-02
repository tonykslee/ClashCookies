import {
  DUSK_DISCORD_LEVEL_PRIVACY_READY,
  admitLevelPresentIssuance,
  admitLevelProgressWrite,
  type LevelPresentEligibilityInput,
  type DiscordLevelGuildConfig,
} from "./contracts";
import { getDuskGuildEconomyAuthority } from "../DuskGuildEconomySettings";
import { platformGuildAccess } from "../PlatformGuildAccess";
import { isActivePollingMode, resolveRuntimeEnvironment } from "../PollingModeService";
import { policyDecision } from "../platformPolicy/activePolicy";

export type DiscordLevelRuntimeGate = {
  guildAllowed: boolean;
  featureEnabled: boolean;
  runtimeCanWrite: boolean;
  privacyLifecycleVerified: boolean;
  requiredFiltersAvailable: boolean;
};

export type EffectiveDiscordLevelSettings = {
  config: DiscordLevelGuildConfig;
  platformPolicyAllowed: boolean;
  gate: DiscordLevelRuntimeGate;
  progressWriteAllowed: boolean;
  progressReadAllowed: boolean;
  presentIssueAllowed: boolean;
  leaderboardAllowed: boolean;
  blocker: string | null;
};

/** The service-side present issuance boundary. Runtime and platform holds join the immutable privacy gate. */
export function admitEffectiveLevelPresentIssuance(input: LevelPresentEligibilityInput & {
  levelingEnabled: boolean;
  guildAllowed: boolean;
  platformPolicyAllowed: boolean;
  runtimeCanWrite: boolean;
}): ReturnType<typeof admitLevelPresentIssuance> {
  return admitLevelPresentIssuance({
    ...input,
    presentsEnabled: input.presentsEnabled && input.levelingEnabled && input.guildAllowed && input.platformPolicyAllowed && input.runtimeCanWrite,
    privacyLifecycleVerified: DUSK_DISCORD_LEVEL_PRIVACY_READY && input.privacyLifecycleVerified,
  });
}

/** Apply every owner gate to the current guild preference; no caller can promote privacy readiness. */
export function evaluateEffectiveDiscordLevelSettings(input: {
  config: DiscordLevelGuildConfig;
  guildAllowed: boolean;
  platformPolicyAllowed: boolean;
  runtimeCanWrite: boolean;
  requiredFiltersAvailable: boolean;
}): EffectiveDiscordLevelSettings {
  const gate: DiscordLevelRuntimeGate = {
    guildAllowed: input.guildAllowed,
    featureEnabled: input.config.levelingEnabled && input.platformPolicyAllowed,
    runtimeCanWrite: input.runtimeCanWrite,
    privacyLifecycleVerified: DUSK_DISCORD_LEVEL_PRIVACY_READY,
    requiredFiltersAvailable: input.requiredFiltersAvailable,
  };
  const admission = admitLevelProgressWrite(gate);
  const progressReadAllowed = admission.allowed;
  const presentIssueAllowed = progressReadAllowed && input.config.presentsEnabled;
  return {
    config: input.config,
    platformPolicyAllowed: input.platformPolicyAllowed,
    gate,
    progressWriteAllowed: progressReadAllowed,
    progressReadAllowed,
    presentIssueAllowed,
    leaderboardAllowed: progressReadAllowed && input.config.leaderboardEnabled,
    blocker: admission.allowed ? null : admission.reason,
  };
}

/** The configured preference is not effective unless the platform policy and active production runtime agree. */
export async function readEffectiveDiscordLevelSettings(
  guildId: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<EffectiveDiscordLevelSettings | null> {
  const authority = await getDuskGuildEconomyAuthority(guildId, undefined, env);
  if (authority.source !== "database") return null;
  const runtimeCanWrite = isActivePollingMode(env) && resolveRuntimeEnvironment(env) === "prod";
  return evaluateEffectiveDiscordLevelSettings({
    config: authority.config.discordLeveling,
    guildAllowed: platformGuildAccess.allows(guildId),
    platformPolicyAllowed: policyDecision("discord-leveling", { guildId }) === "allowed",
    runtimeCanWrite,
    // L2 has not yet supplied its reviewed gateway-filter readiness adapter. Default closed until then.
    requiredFiltersAvailable: false,
  });
}
