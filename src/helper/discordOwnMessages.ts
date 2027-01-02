/** Finding what the bot itself posted, so a message sent but never recorded is adopted instead of sent again. */
import { PermissionFlagsBits, type Client } from "discord.js";
import { formatError } from "./formatError";

const HISTORY_PAGE_SIZE = 100;
const HISTORY_MAX_PAGES = 10;
/** Allows for clock drift between the database and Discord message timestamps. */
const CLOCK_SKEW_MS = 5 * 60 * 1000;

/**
 * Purpose: the newest matching message the bot sent. Returns null only when history back to `since` was read and
 * holds none; "UNKNOWN" when that cannot be shown.
 */
export async function findOwnMessage(
  client: Client,
  channel: any,
  since: Date,
  matches: (message: any) => boolean,
): Promise<any | null | "UNKNOWN"> {
  const botUserId = client.user?.id;
  // Without Read Message History, Discord returns an empty list rather than an error.
  if (!botUserId || !channel.messages || !channel.permissionsFor?.(botUserId)?.has(PermissionFlagsBits.ReadMessageHistory)) {
    return "UNKNOWN";
  }

  const notBefore = since.getTime() - CLOCK_SKEW_MS;
  let before: string | undefined;
  try {
    for (let page = 0; page < HISTORY_MAX_PAGES; page += 1) {
      const messages: any[] = [
        ...(await channel.messages.fetch({ limit: HISTORY_PAGE_SIZE, before, cache: false })).values(),
      ];
      const found = messages.find((message) => message.author?.id === botUserId && matches(message));
      if (found) return found;
      if (messages.length < HISTORY_PAGE_SIZE) return null;
      const oldest = messages.reduce((a, b) => (a.createdTimestamp <= b.createdTimestamp ? a : b));
      if (oldest.createdTimestamp < notBefore) return null;
      before = oldest.id;
    }
  } catch (error) {
    console.error(`[discord] own_message_search_failed channelId=${channel.id} error=${formatError(error)}`);
  }
  return "UNKNOWN";
}

/**
 * Purpose: find all bot-owned messages matching a marker when a post may have continuations. "TOO_BUSY" means the
 * history is readable but longer than the scan limit; "UNKNOWN" means it could not be read. With `keepPartial`,
 * matches seen before the limit are returned instead of "TOO_BUSY", marked `truncated`. History is read newest first,
 * so every message newer than a returned one was searched.
 */
export async function findOwnMessages(
  client: Client,
  channel: any,
  since: Date,
  matches: (message: any) => boolean,
  options: { keepPartial?: boolean } = {},
): Promise<(any[] & { truncated?: boolean }) | "UNKNOWN" | "TOO_BUSY"> {
  const botUserId = client.user?.id;
  if (!botUserId || !channel.messages || !channel.permissionsFor?.(botUserId)?.has(PermissionFlagsBits.ReadMessageHistory)) {
    return "UNKNOWN";
  }

  const notBefore = since.getTime() - CLOCK_SKEW_MS;
  const found: any[] = [];
  let before: string | undefined;
  try {
    for (let page = 0; page < HISTORY_MAX_PAGES; page += 1) {
      const messages: any[] = [
        ...(await channel.messages.fetch({ limit: HISTORY_PAGE_SIZE, before, cache: false })).values(),
      ];
      found.push(...messages.filter((message) => message.author?.id === botUserId && matches(message)));
      if (messages.length < HISTORY_PAGE_SIZE) return found;
      const oldest = messages.reduce((a, b) => (a.createdTimestamp <= b.createdTimestamp ? a : b));
      if (oldest.createdTimestamp < notBefore) return found;
      before = oldest.id;
    }
    return options.keepPartial && found.length > 0 ? Object.assign(found, { truncated: true }) : "TOO_BUSY";
  } catch (error) {
    console.error(`[discord] own_message_search_failed channelId=${channel.id} error=${formatError(error)}`);
  }
  return "UNKNOWN";
}

/** Purpose: a channel the bot can post in and read back, or the reason it cannot. */
export async function resolvePostingChannel(
  client: Client,
  channelId: string,
): Promise<{ channel: any } | { problem: string }> {
  try {
    const channel = (await client.channels.fetch(channelId)) as any;
    const needed = [
      PermissionFlagsBits.ViewChannel,
      channel?.isThread?.() ? PermissionFlagsBits.SendMessagesInThreads : PermissionFlagsBits.SendMessages,
      PermissionFlagsBits.EmbedLinks,
      PermissionFlagsBits.ReadMessageHistory,
    ];
    const permissions = channel?.permissionsFor?.(client.user?.id);
    if (!channel?.isTextBased?.() || !needed.every((flag) => permissions?.has(flag))) {
      return {
        problem: `The bot cannot post in <#${channelId}>. It needs View Channel, Send Messages, Embed Links and Read Message History.`,
      };
    }
    return { channel };
  } catch {
    return { problem: `<#${channelId}> could not be opened.` };
  }
}
