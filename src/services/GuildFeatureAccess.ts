import type { GuildFeature } from "./GuildSetupService";

/**
 * What a server's setup switches and leader role allow, for command handlers. `GUILD_ID` has no setup, so nothing
 * is switched off there and it has no leader role. A server that never used setup has every feature on and no
 * leader role. An unreadable state reads as switched off, with no leader role.
 */
const isPrimary = (guildId: string) => guildId === String(process.env.GUILD_ID ?? "").trim();

const access = async (guildId: string) => (await import("./GuildSetupService")).guildSetupService.access(guildId);

/** With `clanTag`, the switch for that listed clan, which also covers the server's own switch. */
export async function isFeatureSwitchedOff(guildId: string, feature: GuildFeature, clanTag?: string): Promise<boolean> {
  if (isPrimary(guildId)) return false;
  const state = await access(guildId);
  return !(clanTag === undefined ? state.features : state.clanFeatures.get(clanTag))?.has(feature);
}

export async function holdsLeaderRole(guildId: string, roleIds: readonly string[]): Promise<boolean> {
  if (isPrimary(guildId)) return false;
  const { leaderRoleId } = await access(guildId);
  return leaderRoleId !== null && roleIds.includes(leaderRoleId);
}
