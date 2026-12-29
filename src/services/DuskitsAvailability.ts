import { findEffectiveDuskEarningProgram } from "./DuskEarningPolicy";
import { getDuskGuildEconomyAuthority, type DuskGuildEconomyConfig } from "./DuskGuildEconomySettings";
import { getDuskMarketGuildConfig } from "./DuskMarketService";
import { readEffectiveTransferScope } from "./TransferHubService";

/** Whether durable settings turn any part of Duskits on. */
export function duskitsConfigured(config: DuskGuildEconomyConfig): boolean {
  return config.earning.enabled || config.proactiveSwap.enabled ||
    config.transfer.mode !== "off" || config.market.mode !== "closed";
}

/**
 * The one answer to "does `/duskit` work in this server?", shared by the command and its registration.
 * `null` means the settings could not be read.
 */
export async function readDuskitsEnabled(guildId: string): Promise<boolean | null> {
  const authority = await getDuskGuildEconomyAuthority(guildId);
  if (authority.source === "unavailable") return null;
  if (authority.source === "database") return duskitsConfigured(authority.config);
  return Boolean(
    await findEffectiveDuskEarningProgram(guildId) ||
    (await getDuskMarketGuildConfig(guildId)).itemEnabled ||
    (await readEffectiveTransferScope(guildId)),
  );
}
