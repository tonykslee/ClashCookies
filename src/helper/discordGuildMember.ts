import { RESTJSONErrorCodes, type Guild, type GuildMember } from "discord.js";

/** Purpose: distinguish a missing member from a failed Discord read and optionally bypass the member cache. */
export async function fetchGuildMember(
  guild: Guild,
  userId: string,
  fresh = false,
): Promise<GuildMember | "absent" | "error"> {
  try {
    return fresh
      ? await guild.members.fetch({ user: userId, force: true, cache: false })
      : await guild.members.fetch(userId);
  } catch (error) {
    const code = (error as { code?: number } | null)?.code;
    const missing = code === RESTJSONErrorCodes.UnknownMember ||
      (!fresh && code === RESTJSONErrorCodes.UnknownUser);
    return missing ? "absent" : "error";
  }
}
