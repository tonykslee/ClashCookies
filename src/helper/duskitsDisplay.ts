export const DUSKIT_EMOJI_NAME = "duskit128px";
export const DUSKIT_EMOJI_ID = "1570868348017709147";
export const DUSKIT_EMOJI_MARKUP = `<:${DUSKIT_EMOJI_NAME}:${DUSKIT_EMOJI_ID}>`;

/** Purpose: use the custom guild emoji only when it is available in the current cached guild. */
export function getDuskitsEmoji(guild: { emojis?: { cache?: { get: (id: string) => { name: string } | undefined } } } | null | undefined): string | null {
  const emoji = guild?.emojis?.cache?.get(DUSKIT_EMOJI_ID);
  return emoji?.name === DUSKIT_EMOJI_NAME ? DUSKIT_EMOJI_MARKUP : null;
}

/** Purpose: keep money readable as plain Duskit text when the custom emoji is unavailable. */
export function formatDuskits(amount: number | string, emoji: string | null): string {
  return `${amount} ${emoji ?? "Duskits"}`;
}
