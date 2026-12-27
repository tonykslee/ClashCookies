/**
 * Purpose: rosters in the configured server (`GUILD_ID`) keep using the bot-wide CWL registry, FWA member
 * data and manual weights. Rosters in any other server must never write that shared data.
 */
export function isHomeRosterGuild(guildId: string | null | undefined): boolean {
  const homeId = String(process.env.GUILD_ID ?? "").trim();
  return !homeId || guildId === homeId;
}
