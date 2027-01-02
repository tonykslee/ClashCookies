import {
  DUSK_DISCORD_LEVEL_PRIVACY_READY,
  type EffectiveDiscordLevelPresentSettingsSnapshot,
} from "../discordLeveling/contracts";
import type { Prisma } from "@prisma/client";
import { isDuskEarningRuntime } from "../DuskEarningPolicy";
import { readDurableDiscordLevelSettings } from "../discordLeveling/effectiveSettings";

export type LevelPresentAdmissionReason =
  | "PRIVACY_LIFECYCLE_UNVERIFIED"
  | "RUNTIME_CANNOT_WRITE"
  | "GUILD_NOT_ALLOWED"
  | "NO_EFFECTIVE_SETTINGS"
  | "FEATURE_DISABLED"
  | "INVALID_EFFECTIVE_SETTINGS";

export type LevelPresentAdmission =
  | { allowed: true; settings: EffectiveDiscordLevelPresentSettingsSnapshot }
  | { allowed: false; reason: LevelPresentAdmissionReason };

/**
 * L5 owns the authoritative effective-settings provider. Until that provider is integrated,
 * callers without the immutable crossing snapshot fail closed. This function deliberately has
 * no caller-supplied privacy or runtime booleans.
 */
export async function readEffectiveLevelPresentSettings(
  guildId: string,
  tx?: Prisma.TransactionClient,
): Promise<EffectiveDiscordLevelPresentSettingsSnapshot | null> {
  const effective = await readDurableDiscordLevelSettings(guildId, tx);
  if (!effective || !effective.guildAllowed || !effective.featureAllowed) return null;
  const config = effective.config;
  return {
    guildId,
    revision: effective.revision,
    levelingEnabled: config.levelingEnabled,
    presentsEnabled: config.presentsEnabled,
    weeklyPresentIssuanceCap: config.weeklyPresentIssuanceCap,
    levelingActivatedAt: config.levelingActivatedAt,
    presentsActivatedAt: config.presentsActivatedAt,
  };
}

/** Code-owned, fail-closed admission shared by issuance and the ledger write boundary. */
export async function admitLevelPresentIssuance(
  guildId: string,
  suppliedSettings?: EffectiveDiscordLevelPresentSettingsSnapshot,
  tx?: Prisma.TransactionClient,
  crossingAt?: Date,
): Promise<LevelPresentAdmission> {
  if (!DUSK_DISCORD_LEVEL_PRIVACY_READY) return { allowed: false, reason: "PRIVACY_LIFECYCLE_UNVERIFIED" };
  if (!isDuskEarningRuntime()) return { allowed: false, reason: "RUNTIME_CANNOT_WRITE" };
  const settings = await readEffectiveLevelPresentSettings(guildId, tx);
  if (!settings) return { allowed: false, reason: "NO_EFFECTIVE_SETTINGS" };
  if (suppliedSettings && JSON.stringify(suppliedSettings) !== JSON.stringify(settings)) {
    return { allowed: false, reason: "INVALID_EFFECTIVE_SETTINGS" };
  }
  if (crossingAt && (!Number.isFinite(crossingAt.getTime()) ||
    !settings.levelingActivatedAt || !settings.presentsActivatedAt ||
    crossingAt.getTime() < Date.parse(settings.levelingActivatedAt) ||
    crossingAt.getTime() < Date.parse(settings.presentsActivatedAt))) {
    return { allowed: false, reason: "FEATURE_DISABLED" };
  }
  if (
    settings.guildId !== guildId || !Number.isSafeInteger(settings.revision) || settings.revision < 0 ||
    !Number.isSafeInteger(settings.weeklyPresentIssuanceCap) ||
    settings.weeklyPresentIssuanceCap < 0 || settings.weeklyPresentIssuanceCap > 3 ||
    !Number.isSafeInteger(settings.revision) || settings.revision < 0
  ) return { allowed: false, reason: "INVALID_EFFECTIVE_SETTINGS" };
  if (!settings.levelingEnabled || !settings.presentsEnabled) return { allowed: false, reason: "FEATURE_DISABLED" };
  return { allowed: true, settings };
}
