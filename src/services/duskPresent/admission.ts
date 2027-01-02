import {
  DUSK_DISCORD_LEVEL_PRIVACY_READY,
  type EffectiveDiscordLevelPresentSettingsSnapshot,
} from "../discordLeveling/contracts";
import type { Prisma } from "@prisma/client";
import { platformGuildAccess } from "../PlatformGuildAccess";
import { isDuskEarningRuntime } from "../DuskEarningPolicy";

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
  _guildId: string,
  _tx?: Prisma.TransactionClient,
): Promise<EffectiveDiscordLevelPresentSettingsSnapshot | null> {
  return null;
}

/** Code-owned, fail-closed admission shared by issuance and the ledger write boundary. */
export async function admitLevelPresentIssuance(
  guildId: string,
  suppliedSettings?: EffectiveDiscordLevelPresentSettingsSnapshot,
  tx?: Prisma.TransactionClient,
): Promise<LevelPresentAdmission> {
  if (!DUSK_DISCORD_LEVEL_PRIVACY_READY) return { allowed: false, reason: "PRIVACY_LIFECYCLE_UNVERIFIED" };
  if (!isDuskEarningRuntime()) return { allowed: false, reason: "RUNTIME_CANNOT_WRITE" };
  if (!platformGuildAccess.allows(guildId)) return { allowed: false, reason: "GUILD_NOT_ALLOWED" };

  const settings = suppliedSettings ?? await readEffectiveLevelPresentSettings(guildId, tx);
  if (!settings) return { allowed: false, reason: "NO_EFFECTIVE_SETTINGS" };
  if (
    settings.guildId !== guildId || !Number.isSafeInteger(settings.revision) || settings.revision < 0 ||
    !Number.isSafeInteger(settings.weeklyPresentIssuanceCap) ||
    settings.weeklyPresentIssuanceCap < 0 || settings.weeklyPresentIssuanceCap > 3
  ) return { allowed: false, reason: "INVALID_EFFECTIVE_SETTINGS" };
  if (!settings.levelingEnabled || !settings.presentsEnabled) return { allowed: false, reason: "FEATURE_DISABLED" };
  return { allowed: true, settings };
}
