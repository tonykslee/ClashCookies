/**
 * Purpose: turn ticket messages into a self-contained, inert HTML transcript. Only text survives:
 * attachments, images and links are dropped, and every value is escaped.
 */
import type { Ticket } from "@prisma/client";
import type { Message } from "discord.js";

export const LINK_REMOVED = "[link removed]";

/**
 * Any link is removed, not only ones that look like images: hosts such as screenshot services give
 * no hint in the URL. Covers schemes, `www.`, scheme-less `host/path` and bare image file names.
 */
const LINK_PATTERN =
  /(?:\b[a-z][a-z0-9+.-]{0,20}:\/\/|\bdata:|\bwww\.)\S+|\b(?:[a-z0-9-]{1,63}\.){1,10}[a-z]{2,24}(?::\d{1,5})?\/\S*|(?<!\S)\S*\.(?:png|jpe?g|jfif|gif|webp|bmp|tiff?|heic|heif|avif|svg)(?![a-z0-9])\S*/gi;

/** Purpose: strip every link and image reference from free text. */
export function redactLinks(text: string): string {
  return text.replace(LINK_PATTERN, LINK_REMOVED);
}

/** Purpose: make any string safe to place in HTML text. */
function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** Purpose: replace Discord markup with names, and custom emoji (which are images) with their names. */
function readableText(text: string, message: Message): string {
  return text
    .replace(/<a?:(\w+):\d+>/g, ":$1:")
    .replace(/<@!?(\d+)>/g, (_match, id: string) => `@${message.mentions?.users?.get(id)?.username ?? id}`)
    .replace(/<@&(\d+)>/g, (_match, id: string) => `@${message.mentions?.roles?.get(id)?.name ?? `role ${id}`}`)
    .replace(/<#(\d+)>/g, "#channel $1");
}

/** Purpose: redact, then escape, one piece of user-controlled text. */
function safeText(text: string, message: Message): string {
  return escapeHtml(redactLinks(readableText(text, message)));
}

/** Purpose: render one message's text, embed text and a count of what was left out. */
export function renderTranscriptMessage(message: Message): string {
  const parts: string[] = [];
  const add = (text: string | null | undefined, kind = "text") => {
    if (text) parts.push(`<div class="${kind}">${safeText(text, message)}</div>`);
  };
  add(message.content);
  for (const snapshot of message.messageSnapshots?.values() ?? []) {
    add("[forwarded message]", "note");
    add(snapshot.content);
  }
  for (const embed of message.embeds ?? []) {
    add(embed.author?.name, "note");
    add(embed.title, "title");
    add(embed.description);
    for (const field of embed.fields ?? []) add(`${field.name}\n${field.value}`);
    add(embed.footer?.text, "note");
    if (embed.image || embed.thumbnail || embed.video) add("[embedded media not archived]", "note");
  }
  const attachments = message.attachments?.size ?? 0;
  if (attachments > 0) add(`[${attachments} attachment(s) not archived]`, "note");
  if (message.stickers?.size) add("[sticker not archived]", "note");
  if (parts.length === 0) add("[no text]", "note");

  const author = `${message.author?.username ?? "unknown"} (${message.author?.id ?? "unknown"})`;
  const sentAt = new Date(message.createdTimestamp).toISOString();
  return `<article><header><b>${escapeHtml(redactLinks(author))}</b> <time>${sentAt}</time></header>${parts.join("")}</article>\n`;
}

/** Purpose: wrap rendered messages, oldest first, in a document that can load nothing external. */
export function buildTranscriptDocument(
  ticket: Pick<Ticket, "number" | "typeLabel" | "openerUsername" | "openerUserId" | "closeRequestedByUserId">,
  renderedMessages: string[],
): string {
  const title = escapeHtml(redactLinks(`Ticket #${ticket.number} · ${ticket.typeLabel}`));
  const people = escapeHtml(
    redactLinks(
      `Opened by ${ticket.openerUsername} (${ticket.openerUserId}). Closed by ${ticket.closeRequestedByUserId ?? "unknown"}.`,
    ),
  );
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>${title}</title>
<style>body{font-family:sans-serif;max-width:60em;margin:2em auto;padding:0 1em}article{border-top:1px solid #ccc;padding:.5em 0}.text,.title{white-space:pre-wrap;overflow-wrap:anywhere}.title{font-weight:bold}.note,time{color:#666;font-size:.9em}</style>
</head><body><h1>${title}</h1><p>${people}</p><p class="note">Attachments, images and links are not archived.</p>
${renderedMessages.join("")}</body></html>
`;
}
