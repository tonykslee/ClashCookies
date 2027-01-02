import { prisma } from "../../prisma";
import { getDuskGuildEconomyAuthority } from "../DuskGuildEconomySettings";
import { getDuskMarketGuildConfig, RISING_DAWN_PLUS_ONE_ROLE_ID } from "../DuskMarketService";

/**
 * Purpose: roles owned by a built-in Market item, including one members still hold a sponsored entry on after
 * the setting changed. A server shop item must never sell or remove one.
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
  const held = await prisma.duskRewardGrant.findMany({
    where: { guildId, sourceType: "sponsorship", state: { in: ["PENDING", "ACTIVE"] } },
    select: { roleId: true },
    distinct: ["roleId"],
  });
  const ids = [RISING_DAWN_PLUS_ONE_ROLE_ID, personal, sponsorship, ...held.map((grant) => grant.roleId)];
  return new Set(ids.filter((id): id is string => Boolean(id)));
}
