import { formatError } from "../helper/formatError";
import { additionalCommandGuildIds } from "./AdditionalGuildCommandRegistration";
import { guildSetupService } from "./GuildSetupService";
import { platformGuildAccess } from "./PlatformGuildAccess";

/** The servers Dusk is in, including any in a Discord outage; null while that is not known. */
export type JoinedGuildSource = () => Iterable<string> | null;

let joinedGuilds: JoinedGuildSource = () => null;

export function setJoinedGuildSource(source: JoinedGuildSource): void {
  joinedGuilds = source;
}

/** Joined servers as a set; null while unknown. */
export function joinedGuildIds(): Set<string> | null {
  const joined = joinedGuilds();
  return joined && new Set(joined);
}

/** Whether a server's clans count against the shared public limit: neither `GUILD_ID` nor a pilot server. */
export function isPublicGuild(guildId: string): boolean {
  const primaryId = String(process.env.GUILD_ID ?? "").trim();
  return guildId !== primaryId && !additionalCommandGuildIds(process.env.DISCORD_TEST_COMMAND_GUILD_IDS, primaryId).has(guildId);
}

/**
 * Servers Dusk is in that the platform allows, turned on or not; null while unknown. For work a server switches on
 * outside setup, such as Duskit earning. Server-clan work asks `collectionGuildIds`.
 */
export function presentGuildIds(): string[] | null {
  const joined = joinedGuildIds();
  return joined && [...joined].filter((guildId) => platformGuildAccess.allows(guildId));
}

/**
 * Purpose: the one answer to "which servers may Dusk collect for right now": joined, allowed by the platform and
 * turned on (`GUILD_ID` always counts as turned on). Background work for a server's clan list asks here. Null means
 * unknown: skip server work, change nothing. While setup state is unreadable only `GUILD_ID` is answered.
 */
export async function collectionGuildIds(): Promise<string[] | null> {
  const allowed = presentGuildIds();
  if (!allowed) return null;
  const primaryId = String(process.env.GUILD_ID ?? "").trim();
  try {
    const turnedOn = await guildSetupService.turnedOnGuildIds();
    return allowed.filter((guildId) => guildId === primaryId || turnedOn.has(guildId));
  } catch (error) {
    console.warn(`[guild-setup] event=collection_state_unreadable error=${formatError(error)}`);
    const primary = allowed.filter((guildId) => guildId === primaryId);
    return primary.length ? primary : null;
  }
}
