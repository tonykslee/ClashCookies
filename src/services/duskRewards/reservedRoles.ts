import { getDuskGuildEconomyAuthority } from "../DuskGuildEconomySettings";
import { getDuskMarketGuildConfig, RISING_DAWN_PLUS_ONE_ROLE_ID } from "../DuskMarketService";

/**
 * Purpose: roles owned by a built-in Market item. A server shop item must never sell or remove one.
 * Null when they cannot be read, which callers treat as "sell nothing".
 */
export async function listDuskReservedRoleIds(
  guildId: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<Set<string> | null> {
  const authority = await getDuskGuildEconomyAuthority(guildId, undefined, env);
  if (authority.source === "unavailable") return null;
  const personal = (await getDuskMarketGuildConfig(guildId, env)).roleId;
  const sponsorship = authority.source === "database" ? authority.config.market.sponsorship?.roleId : null;
  return new Set([RISING_DAWN_PLUS_ONE_ROLE_ID, personal, sponsorship].filter((id): id is string => Boolean(id)));
}
