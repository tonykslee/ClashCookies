/**
 * Purpose: rosters in the configured server (`GUILD_ID`) keep using the bot-wide CWL registry, FWA member
 * data and manual weights. Rosters in any other server must never write that shared data.
 */
export function isHomeRosterGuild(guildId: string | null | undefined): boolean {
  const homeId = String(process.env.GUILD_ID ?? "").trim();
  return !homeId || guildId === homeId;
}

/** Narrows a roster query that is not already tied to a server to the configured server's rosters. */
export function homeRosterFilter(): { guildId?: string } {
  const homeId = String(process.env.GUILD_ID ?? "").trim();
  return homeId ? { guildId: homeId } : {};
}

/** Of the given Discord users, the ones the asking server may be told about. */
export type VisibleRosterHolders = (discordUserIds: string[]) => Promise<ReadonlySet<string>>;

/**
 * Purpose: account links are shared by every server, so another server sees only the holders it may know
 * about. Without `holders` it sees none.
 */
export async function visibleRosterLinks<T extends { discordUserId: string | null }>(
  guildId: string,
  links: T[],
  holders: VisibleRosterHolders | undefined,
): Promise<T[]> {
  if (isHomeRosterGuild(guildId)) return links;
  if (!holders || links.length <= 0) return [];
  const visible = await holders([...new Set(links.map((link) => link.discordUserId ?? "").filter(Boolean))]);
  return links.filter((link) => visible.has(link.discordUserId ?? ""));
}
