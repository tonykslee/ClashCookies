/** Purpose: the Discord operations closing a ticket needs. Ticket state is written only by the lifecycle service. */
import { createHash } from "node:crypto";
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
import {
  buildTranscriptDocument,
  renderTranscriptMessage,
  transcriptIdentity,
  type VerificationAccount,
} from "./ticketTranscript";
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

/**
 * Purpose: without this intent Discord returns other people's messages with no text, so a ticket
 * could not be archived. Required to open one as well as to close it.
 */
export function requireMessageContentIntent(guild: Guild): void {
  if (guild.client.options.intents.has(GatewayIntentBits.MessageContent)) return;
  throw new TicketConfigError(
    "Tickets are not available because the bot cannot read message text. Ask a server admin to enable the Message Content intent.",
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
    // Without it private threads are hidden, so their absence could not be confirmed.
    PermissionFlagsBits.ManageThreads,
  ];
  if (!needed.every((flag) => permissions?.has(flag))) {
    throw new TicketConfigError(
      "The bot is missing View Channel, Read Message History, Manage Channels, Manage Permissions or Manage Threads in this ticket.",
    );
  }
}

/**
 * Purpose: refuse to close over threads, whose messages the transcript would not contain. Covers
 * active, archived public and all archived private threads; an incomplete answer counts as unknown.
 * Callers must already hold Manage Threads, checked by `requireClosingPermissions`.
 */
export async function requireNoThreads(channel: TextChannel): Promise<void> {
  const lists = await Promise.all([
    channel.threads.fetchActive(false),
    channel.threads.fetchArchived({ type: "public" }, false),
    channel.threads.fetchArchived({ type: "private", fetchAll: true }, false),
  ]).catch(() => {
    throw new TicketConfigError("Could not check this ticket for threads. The ticket has been kept.");
  });
  if (lists.some((list) => list.threads.size > 0)) {
    throw new TicketConfigError(
      "This ticket has threads, which cannot be archived, so it has been kept as it is. Please ask a server admin to review it.",
    );
  }
  if (lists.some((list) => "hasMore" in list && list.hasMore)) {
    throw new TicketConfigError("Could not check this ticket for threads. The ticket has been kept.");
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

/** Purpose: the part of the archive file name that identifies the ticket. */
function archivePrefix(ticket: Pick<Ticket, "id" | "number">): string {
  return `ticket-${ticket.number}-${ticket.id}-`;
}

/**
 * Purpose: read the whole channel history as transcript entries, with a digest that changes if any
 * archived text, ticket summary value or recorded verification decision is added, edited or removed. Fails rather than truncating when the ticket is too large.
 */
export async function readTicketHistory(
  channel: TextChannel,
  onPage: () => Promise<void>,
  identity: { ticket: Ticket; verification: VerificationAccount[] },
): Promise<{ rendered: string[]; digest: string; firstAt: Date | null; lastAt: Date | null }> {
  const rendered: string[] = [];
  let firstAt: number | null = null;
  let lastAt: number | null = null;
  const hash = createHash("sha256");
  // Capture and the pre-deletion check both come through here, so they cannot disagree.
  hash.update(`${transcriptIdentity(identity.ticket, identity.verification)}\n`);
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
      firstAt = firstAt === null ? message.createdTimestamp : Math.min(firstAt, message.createdTimestamp);
      lastAt = lastAt === null ? message.createdTimestamp : Math.max(lastAt, message.createdTimestamp);
      hash.update(`${message.id}\n${html}\n`);
    }
    if (bytes > TRANSCRIPT_MAX_BYTES) throw tooLarge();
    await onPage();
    if (batch.length < PAGE_SIZE) break;
    after = batch[batch.length - 1]!.id;
  }
  return {
    rendered,
    digest: hash.digest("hex").slice(0, 32),
    firstAt: firstAt === null ? null : new Date(firstAt),
    lastAt: lastAt === null ? null : new Date(lastAt),
  };
}

/** Purpose: explain that nothing was deleted because the ticket cannot be archived whole. */
function tooLarge(): TicketConfigError {
  return new TicketConfigError(
    "This ticket is too large to archive automatically. It has been kept; ask a server admin to review it.",
  );
}

/**
 * Purpose: build the upload. The file name carries the history digest, so the saved archive itself
 * records what it contains and can be compared with the channel before deletion.
 */
export async function captureTranscript(
  channel: TextChannel,
  ticket: Ticket,
  onPage: () => Promise<void>,
  verification: VerificationAccount[],
): Promise<{ name: string; data: Buffer }> {
  const { rendered, digest, firstAt, lastAt } = await readTicketHistory(channel, onPage, { ticket, verification });
  const name = `${archivePrefix(ticket)}${digest}.html`;
  const html = buildTranscriptDocument(ticket, rendered, { verification, firstMessageAt: firstAt, lastMessageAt: lastAt });
  const document = Buffer.from(html, "utf8");
  if (document.length <= UPLOAD_MAX_BYTES) return { name, data: document };
  const compressed = gzipSync(html);
  if (compressed.length > UPLOAD_MAX_BYTES) throw tooLarge();
  return { name: `${name}.gz`, data: compressed };
}

/**
 * Purpose: read the history digest from the bot's archive message for one ticket. Null means the
 * message does not hold this ticket's transcript.
 */
export function readArchiveDigest(message: Message, botUserId: string, ticket: Ticket): string | null {
  if (message.author?.id !== botUserId) return null;
  const prefix = archivePrefix(ticket);
  for (const file of message.attachments.values()) {
    if (!file.name?.startsWith(prefix)) continue;
    const match = /^([0-9a-f]{32})\.html(\.gz)?$/.exec(file.name.slice(prefix.length));
    if (match) return match[1]!;
  }
  return null;
}

/**
 * Purpose: search the log channel for the newest upload that was never recorded. Returns null only
 * when all history since the attempt was read, or the channel no longer exists; otherwise throws.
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
  let found: Message | null = null;
  for (let page = 0; page < SEARCH_MAX_PAGES; page += 1) {
    const batch = [...(await (channel as TextChannel).messages.fetch({ after, limit: PAGE_SIZE, cache: false })).values()];
    for (const message of batch) {
      if (!readArchiveDigest(message, botUserId, ticket)) continue;
      if (!found || BigInt(message.id) > BigInt(found.id)) found = message;
    }
    if (batch.length < PAGE_SIZE) return found;
    after = batch.reduce((newest, message) => (BigInt(message.id) > BigInt(newest) ? message.id : newest), after);
  }
  if (found) return found;
  throw unchecked;
}
