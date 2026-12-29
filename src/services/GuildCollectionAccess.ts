import { platformGuildAccess } from "./PlatformGuildAccess";

/** The servers Dusk is in, including any in a Discord outage; null while that is not known. */
export type JoinedGuildSource = () => Iterable<string> | null;

let joinedGuilds: JoinedGuildSource = () => null;

export function setJoinedGuildSource(source: JoinedGuildSource): void {
  joinedGuilds = source;
}

/**
 * Purpose: the one answer to "which servers may Dusk collect for right now" (joined and allowed by the platform).
 * Background work for a server's clan list asks here. Null means unknown: skip server work, change nothing.
 */
export function collectionGuildIds(): string[] | null {
  const joined = joinedGuilds();
  return joined && [...joined].filter((guildId) => platformGuildAccess.allows(guildId));
}
