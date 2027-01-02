import { levelFromXp, levelThreshold } from "./levelCurve";
import type { DiscordLevelProgressViewModel, DiscordLevelViewContext } from "./views";
import type { EffectiveDiscordLevelSettings } from "./effectiveSettings";
import { parseDiscordLevelCustomId } from "./views";
import { DUSK_DISCORD_LEVEL_PRIVACY_READY } from "./contracts";

export type DiscordLevelProgressReadPort = {
  findIdentityId(discordUserId: string): Promise<string | null>;
  isEnrolled(guildId: string, identityId: string): Promise<boolean>;
  readProgress(guildId: string, identityId: string): Promise<bigint | null>;
  readLeaderboard(guildId: string, limit: number): Promise<Array<{ discordUserId: string | null; totalXp: bigint }>>;
};

export type DiscordLevelViewMemberName = (discordUserId: string) => string | null;

/** Assemble the caller-only `/level` model from guild-scoped reads; no identity or wallet is created. */
export async function loadDiscordLevelProgressView(input: {
  context: DiscordLevelViewContext;
  settings: EffectiveDiscordLevelSettings | null;
  reader: DiscordLevelProgressReadPort;
  displayName: DiscordLevelViewMemberName;
}): Promise<DiscordLevelProgressViewModel> {
  const unavailable = (reason: string): DiscordLevelProgressViewModel => ({ context: input.context, status: "unavailable", reason });
  const settings = input.settings;
  if (!settings) return unavailable("Guild leveling settings are unavailable. No progress was loaded.");
  if (!settings.progressReadAllowed) return unavailable("Level progress is unavailable while its privacy and runtime gates are closed.");

  const identityId = await input.reader.findIdentityId(input.context.ownerId);
  const totalXp = identityId ? await input.reader.readProgress(input.context.guildId, identityId) ?? 0n : 0n;
  let level: number;
  try {
    level = levelFromXp(totalXp);
  } catch {
    return unavailable("Level progress exceeded its supported bound and could not be verified.");
  }
  const currentThreshold = levelThreshold(level);
  const nextThreshold = levelThreshold(level + 1);
  const enrollment = identityId && await input.reader.isEnrolled(input.context.guildId, identityId) ? "enrolled" as const : "not-enrolled" as const;
  const leaderboard = settings.leaderboardAllowed
    ? {
      status: "available" as const,
      entries: (await input.reader.readLeaderboard(input.context.guildId, 10)).flatMap((row, index) => {
        const displayName = row.discordUserId ? input.displayName(row.discordUserId) : null;
        return displayName ? [{ rank: index + 1, displayName, level: levelFromXp(row.totalXp), totalXp: row.totalXp }] : [];
      }),
    }
    : { status: "disabled" as const };
  return {
    context: input.context,
    status: "available",
    level,
    totalXp,
    progressXp: totalXp - currentThreshold,
    nextLevelXp: nextThreshold - currentThreshold,
    enrollment,
    leaderboard,
  };
}

export type DiscordLevelPresentReloadedState = {
  guildId: string;
  ownerId: string;
  state: "unopened" | "pending" | "opened";
  earningHeld: boolean;
  levelingEnabled: boolean;
  presentsEnabled: boolean;
  privacyLifecycleVerified: boolean;
  guildAllowed: boolean;
  platformPolicyAllowed: boolean;
  runtimeCanWrite: boolean;
};

export type DiscordLevelControlAuthorization =
  | { allowed: true; action: "list"; context: DiscordLevelViewContext }
  | { allowed: true; action: "open"; context: DiscordLevelViewContext; presentId: string }
  | { allowed: false; reason: "malformed" | "wrong-guild" | "wrong-owner" | "unavailable" | "stale-present" | "opening-held" | "present-disabled" | "privacy-unverified" | "guild-blocked" | "policy-blocked" | "runtime-blocked" };

/** Verify the interaction binding, then reload owner state before a list/open action can proceed. */
export async function authorizeDiscordLevelControl(input: {
  customId: string;
  interactionGuildId: string | null;
  interactionUserId: string;
  reload: (guildId: string, ownerId: string, presentId?: string) => Promise<DiscordLevelPresentReloadedState | null>;
}): Promise<DiscordLevelControlAuthorization> {
  const parsed = parseDiscordLevelCustomId(input.customId);
  if (!parsed) return { allowed: false, reason: "malformed" };
  if (!input.interactionGuildId || input.interactionGuildId !== parsed.guildId) return { allowed: false, reason: "wrong-guild" };
  if (input.interactionUserId !== parsed.ownerId) return { allowed: false, reason: "wrong-owner" };
  // The immutable privacy gate precedes member, present, and wallet lookups.
  if (!DUSK_DISCORD_LEVEL_PRIVACY_READY) return { allowed: false, reason: "privacy-unverified" };
  const context = { guildId: parsed.guildId, ownerId: parsed.ownerId };
  const state = await input.reload(parsed.guildId, parsed.ownerId, parsed.resourceId).catch(() => null);
  if (!state) return { allowed: false, reason: "unavailable" };
  if (state.guildId !== parsed.guildId || state.ownerId !== parsed.ownerId) return { allowed: false, reason: "wrong-owner" };
  if (parsed.action === "open" && state.state !== "unopened") return { allowed: false, reason: "stale-present" };
  if (parsed.action === "open" && state.earningHeld) return { allowed: false, reason: "opening-held" };
  if (!state.guildAllowed) return { allowed: false, reason: "guild-blocked" };
  if (!state.levelingEnabled || !state.presentsEnabled) return { allowed: false, reason: "present-disabled" };
  if (!state.platformPolicyAllowed) return { allowed: false, reason: "policy-blocked" };
  if (!state.runtimeCanWrite) return { allowed: false, reason: "runtime-blocked" };
  if (!DUSK_DISCORD_LEVEL_PRIVACY_READY || !state.privacyLifecycleVerified) return { allowed: false, reason: "privacy-unverified" };
  if (parsed.action === "list") return { allowed: true, action: "list", context };
  return { allowed: true, action: "open", context, presentId: parsed.resourceId! };
}
