/** Purpose: the Discord operations closing a ticket needs. Ticket state is written only by the lifecycle service. */
import { gzipSync } from "node:zlib";
import type { Ticket } from "@prisma/client";
import {
  GatewayIntentBits,
  PermissionFlagsBits,
  SnowflakeUtil,
  type Guild,
  type Message,
  type TextChannel,
} from "discord.js";
import { buildTranscriptDocument, renderTranscriptMessage } from "./ticketTranscript";
import { TicketConfigError } from "./ticketValidation";

const PAGE_SIZE = 100;
/** Bounds memory and request count for one transcript. */
export const TRANSCRIPT_MAX_PAGES = 50;
const TRANSCRIPT_MAX_BYTES = 30 * 1024 * 1024;
/** Kept under Discord's smallest bot upload limit. */
export const UPLOAD_MAX_BYTES = 8 * 1024 * 1024;
const SEARCH_MAX_PAGES = 20;
const SEARCH_CLOCK_SKEW_MS = 60 * 1000;
const DISCORD_UNKNOWN_CHANNEL = 10003;

const SPEAK_PERMISSIONS = [
  PermissionFlagsBits.SendMessages,
  PermissionFlagsBits.SendMessagesInThreads,
  PermissionFlagsBits.CreatePublicThreads,
  PermissionFlagsBits.CreatePrivateThreads,
  PermissionFlagsBits.AddReactions,
];

/** Purpose: without this intent Discord returns other people's messages with no text. */
export function requireMessageContentIntent(guild: Guild): void {
  if (guild.client.options.intents.has(GatewayIntentBits.MessageContent)) return;
  throw new TicketConfigError(
    "Tickets cannot be closed yet because the bot cannot read message text. Ask a server admin to enable the Message Content intent.",
  );
}

/** Purpose: confirm the bot can still read, lock and remove the ticket channel. */
export async function requireClosingPermissions(guild: Guild, channel: TextChannel): Promise<void> {
  const permissions = channel.permissionsFor(await guild.members.fetchMe({ force: true }));
  const needed = [
    PermissionFlagsBits.ViewChannel,
    // Without it Discord returns an empty history, which would archive as an empty ticket.
    PermissionFlagsBits.ReadMessageHistory,
    PermissionFlagsBits.ManageChannels,
    PermissionFlagsBits.ManageRoles,
  ];
  if (!needed.every((flag) => permissions?.has(flag))) {
    throw new TicketConfigError(
      "The bot is missing View Channel, Read Message History, Manage Channels or Manage Permissions in this ticket.",
    );
  }
}

/** Purpose: refuse to close over threads, whose messages the transcript would not contain. */
export async function requireNoThreads(channel: TextChannel): Promise<void> {
  const [active, archived] = await Promise.all([
    channel.threads.fetchActive(false),
    channel.threads.fetchArchived({ type: "public" }, false),
  ]);
  if (active.threads.size > 0 || archived.threads.size > 0) {
    throw new TicketConfigError(
      "This ticket has threads, which cannot be archived. Ask staff to delete them, then close the ticket again.",
    );
  }
}

/** Purpose: stop everyone except the bot from posting, in one permissions update, keeping read access. */
export async function lockTicketChannel(guild: Guild, channel: TextChannel): Promise<void> {
  const botUserId = guild.client.user?.id;
  const me = await guild.members.fetchMe({ force: true });
  // Discord only lets the bot deny permissions it holds itself.
  const mask = SPEAK_PERMISSIONS.filter((flag) => me.permissions.has(flag)).reduce((all, flag) => all | flag, 0n);
  if (!(mask & PermissionFlagsBits.SendMessages)) {
    throw new TicketConfigError("The bot needs Send Messages server-wide to lock this ticket.");
  }
  const overwrites = [...channel.permissionOverwrites.cache.values()].map((overwrite) => {
    const exempt = overwrite.id === botUserId;
    return {
      id: overwrite.id,
      type: overwrite.type,
      allow: exempt ? overwrite.allow.bitfield : overwrite.allow.bitfield & ~mask,
      deny: exempt ? overwrite.deny.bitfield : overwrite.deny.bitfield | mask,
    };
  });
  if (!overwrites.some((overwrite) => overwrite.id === guild.id)) {
    overwrites.push({ id: guild.id, type: 0, allow: 0n, deny: mask | PermissionFlagsBits.ViewChannel });
  }
  await channel.permissionOverwrites.set(overwrites, "Closing ticket");
}

/** Purpose: name the archive file so an unrecorded upload can be recognized later. */
function archiveBaseName(ticket: Pick<Ticket, "id" | "number">): string {
  return `ticket-${ticket.number}-${ticket.id}.html`;
}

/**
 * Purpose: read the whole channel history and return the upload. Fails rather than truncating when
 * the ticket is too large, so nothing is deleted unarchived.
 */
export async function captureTranscript(
  channel: TextChannel,
  ticket: Ticket,
  onPage: () => Promise<void>,
): Promise<{ name: string; data: Buffer }> {
  const tooLarge = () =>
    new TicketConfigError(
      "This ticket is too large to archive automatically. It has been kept; ask a server admin to handle it.",
    );
  const rendered: string[] = [];
  let bytes = 0;
  let after = channel.id;
  for (let page = 0; ; page += 1) {
    if (page >= TRANSCRIPT_MAX_PAGES) throw tooLarge();
    const batch = [...(await channel.messages.fetch({ after, limit: PAGE_SIZE, cache: false })).values()];
    batch.sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
    for (const message of batch) {
      const html = renderTranscriptMessage(message);
      bytes += Buffer.byteLength(html);
      rendered.push(html);
    }
    if (bytes > TRANSCRIPT_MAX_BYTES) throw tooLarge();
    await onPage();
    if (batch.length < PAGE_SIZE) break;
    after = batch[batch.length - 1]!.id;
  }
  const html = buildTranscriptDocument(ticket, rendered);
  const document = Buffer.from(html, "utf8");
  if (document.length <= UPLOAD_MAX_BYTES) return { name: archiveBaseName(ticket), data: document };
  const compressed = gzipSync(html);
  if (compressed.length > UPLOAD_MAX_BYTES) throw tooLarge();
  return { name: `${archiveBaseName(ticket)}.gz`, data: compressed };
}

/** Purpose: recognize the bot's archive message for one ticket. */
function isArchiveMessage(message: Message, botUserId: string, ticket: Ticket): boolean {
  const base = archiveBaseName(ticket);
  return (
    message.author?.id === botUserId &&
    [...message.attachments.values()].some((file) => file.name === base || file.name === `${base}.gz`)
  );
}

/**
 * Purpose: search the log channel for an upload that was never recorded. Returns null only when all
 * history since the attempt was read, or the channel no longer exists; otherwise throws.
 */
export async function findArchiveMessage(
  guild: Guild,
  channelId: string,
  ticket: Ticket,
  since: Date,
): Promise<Message | null> {
  const unchecked = new TicketConfigError(
    "Could not check the transcript channel for an earlier upload. The ticket has been kept.",
  );
  let channel;
  try {
    channel = await guild.channels.fetch(channelId, { force: true });
  } catch (error) {
    if ((error as { code?: unknown }).code === DISCORD_UNKNOWN_CHANNEL) return null;
    throw unchecked;
  }
  const botUserId = guild.client.user?.id;
  const me = await guild.members.fetchMe();
  if (!channel?.isTextBased() || !botUserId) throw unchecked;
  if (!(channel as TextChannel).permissionsFor(me)?.has(PermissionFlagsBits.ReadMessageHistory)) throw unchecked;

  let after = SnowflakeUtil.generate({ timestamp: since.getTime() - SEARCH_CLOCK_SKEW_MS }).toString();
  for (let page = 0; page < SEARCH_MAX_PAGES; page += 1) {
    const batch = [...(await (channel as TextChannel).messages.fetch({ after, limit: PAGE_SIZE, cache: false })).values()];
    const match = batch.find((message) => isArchiveMessage(message, botUserId, ticket));
    if (match) return match;
    if (batch.length < PAGE_SIZE) return null;
    after = batch.reduce((newest, message) => (BigInt(message.id) > BigInt(newest) ? message.id : newest), after);
  }
  throw unchecked;
}
