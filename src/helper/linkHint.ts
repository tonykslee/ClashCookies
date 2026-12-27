/** Purpose: name the linking command this server actually offers; other servers have no `/link create`. */
export function linkHint(guildId: string | null | undefined, env: NodeJS.ProcessEnv = process.env): string {
  const primaryId = env.GUILD_ID?.trim();
  const otherServer = Boolean(primaryId && guildId && /^\d+$/.test(guildId) && guildId !== primaryId);
  return otherServer ? "`/link verify`" : "`/link create player-tag:<tag>`";
}
