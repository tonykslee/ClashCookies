/**
 * Purpose: turn ticket messages into a self-contained, inert, Discord-styled HTML transcript. Only
 * text survives: attachments, images and links are dropped, every value is escaped, and the small
 * Markdown subset is rendered by this module alone (never by passing text through as HTML).
 */
import type { Ticket, TicketRecruitmentAccount } from "@prisma/client";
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

/** Private-use markers: stripped from all input first, so only this module can produce them. */
const MENTION_OPEN = "";
const MENTION_CLOSE = "";
const CODE_OPEN = "";
const CODE_CLOSE = "";
const MARKERS = /[]/g;

/** Purpose: replace Discord markup with names, and custom emoji (which are images) with their names. */
function readableText(text: string, message: Message): string {
  const mention = (name: string) => `${MENTION_OPEN}${name}${MENTION_CLOSE}`;
  return text
    .replace(MARKERS, "")
    .replace(/<a?:(\w+):\d+>/g, ":$1:")
    .replace(/<@!?(\d+)>/g, (_match, id: string) => mention(`@${message.mentions?.users?.get(id)?.username ?? id}`))
    .replace(/<@&(\d+)>/g, (_match, id: string) => mention(`@${message.mentions?.roles?.get(id)?.name ?? `role ${id}`}`))
    .replace(/<#(\d+)>/g, (_match, id: string) => mention(`#channel ${id}`));
}

/** Purpose: inline Markdown (code, bold, underline, italics, strikethrough, spoilers) on one run of text. */
function renderInline(text: string): string {
  const codes: string[] = [];
  const withoutCode = text.replace(/(`+)([^`]|[^`][\s\S]*?[^`])\1(?!`)/g, (_m, _ticks: string, body: string) => {
    codes.push(`<code>${escapeHtml(body.trim())}</code>`);
    return `${CODE_OPEN}${codes.length - 1}${CODE_CLOSE}`;
  });
  let html = escapeHtml(withoutCode);
  html = html
    .replace(/\*\*(?=\S)([\s\S]*?\S)\*\*/g, "<strong>$1</strong>")
    .replace(/__(?=\S)([\s\S]*?\S)__/g, "<u>$1</u>")
    .replace(/~~(?=\S)([\s\S]*?\S)~~/g, "<s>$1</s>")
    .replace(/\|\|(?=\S)([\s\S]*?\S)\|\|/g, '<span class="spoiler">$1</span>')
    .replace(/(?<![*\w])\*(?=[^\s*])([^*\n]*?[^\s*])\*(?!\*)/g, "<em>$1</em>")
    .replace(/(?<![_\w])_(?=[^\s_])([^_\n]*?[^\s_])_(?![_\w])/g, "<em>$1</em>");
  html = html.replace(new RegExp(`${MENTION_OPEN}([^${MENTION_CLOSE}]*)${MENTION_CLOSE}`, "g"), '<span class="mention">$1</span>');
  return html.replace(new RegExp(`${CODE_OPEN}(\\d+)${CODE_CLOSE}`, "g"), (_m, index: string) => codes[Number(index)] ?? "");
}

/** Purpose: block Markdown (headings, quotes, lists, paragraphs) outside code fences. */
function renderBlocks(text: string): string {
  const out: string[] = [];
  const lines = text.split("\n");
  let index = 0;
  while (index < lines.length) {
    const line = lines[index]!;
    if (/^>>> ?/.test(line)) {
      const rest = [line.replace(/^>>> ?/, ""), ...lines.slice(index + 1)].join("\n");
      out.push(`<blockquote>${renderInline(rest).replace(/\n/g, "<br>")}</blockquote>`);
      break;
    }
    const heading = /^(#{1,3}) +(\S.*)$/.exec(line);
    if (heading) {
      out.push(`<h${heading[1]!.length} class="md">${renderInline(heading[2]!)}</h${heading[1]!.length}>`);
      index += 1;
      continue;
    }
    const subtext = /^-# +(\S.*)$/.exec(line);
    if (subtext) {
      out.push(`<div class="subtext">${renderInline(subtext[1]!)}</div>`);
      index += 1;
      continue;
    }
    if (/^> ?/.test(line)) {
      const quoted: string[] = [];
      while (index < lines.length && /^> ?/.test(lines[index]!)) quoted.push(lines[index++]!.replace(/^> ?/, ""));
      out.push(`<blockquote>${quoted.map(renderInline).join("<br>")}</blockquote>`);
      continue;
    }
    const item = /^\s*(?:([-*])|(\d{1,9})\.) +(\S.*)$/.exec(line);
    if (item) {
      const ordered = item[2] !== undefined;
      const items: string[] = [];
      while (index < lines.length) {
        const next = /^\s*(?:([-*])|(\d{1,9})\.) +(\S.*)$/.exec(lines[index]!);
        if (!next || (next[2] !== undefined) !== ordered) break;
        items.push(`<li>${renderInline(next[3]!)}</li>`);
        index += 1;
      }
      const tag = ordered ? "ol" : "ul";
      const start = ordered && Number(item[2]) !== 1 ? ` start="${Number(item[2])}"` : "";
      out.push(`<${tag}${start}>${items.join("")}</${tag}>`);
      continue;
    }
    const paragraph: string[] = [];
    while (index < lines.length && !/^(?:>|#{1,3} |-# |\s*(?:[-*]|\d{1,9}\.) +\S)/.test(lines[index]!)) {
      paragraph.push(lines[index++]!);
    }
    if (paragraph.length === 0) paragraph.push(lines[index++]!);
    const joined = paragraph.join("\n");
    if (joined.trim()) out.push(`<p>${renderInline(joined).replace(/\n/g, "<br>")}</p>`);
  }
  return out.join("");
}

/** Purpose: render Discord-flavoured Markdown to a fixed, safe set of tags. Input must already be link-free. */
export function renderMarkdown(text: string): string {
  const out: string[] = [];
  let last = 0;
  for (const match of text.matchAll(/```(?:[\w+-]*\n)?([\s\S]*?)```/g)) {
    out.push(renderBlocks(text.slice(last, match.index)));
    out.push(`<pre><code>${escapeHtml(match[1]!.replace(/\n$/, ""))}</code></pre>`);
    last = match.index! + match[0].length;
  }
  out.push(renderBlocks(text.slice(last)));
  return out.join("");
}

/** Purpose: redact links, then render one piece of user-controlled text. */
function safeMarkdown(text: string, message: Message): string {
  return renderMarkdown(redactLinks(readableText(text, message)));
}

/** Purpose: plain, escaped, link-free text for names and labels. */
function plain(text: string): string {
  return escapeHtml(redactLinks(text.replace(MARKERS, "")));
}

/** Purpose: a stable, readable UTC time; the machine value stays in `datetime`. */
function formatTime(date: Date): string {
  const iso = date.toISOString();
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
}

function timeTag(date: Date | null | undefined): string {
  if (!date || Number.isNaN(date.getTime())) return "—";
  return `<time datetime="${date.toISOString()}">${formatTime(date)}</time>`;
}

/** Purpose: a deterministic avatar colour from an id, with no image. */
function avatarHue(id: string): number {
  let hash = 0;
  for (const char of id) hash = (hash * 31 + char.charCodeAt(0)) % 360;
  return hash;
}

/** Purpose: an embed's sidebar colour as a validated hex value, or the default grey. */
function embedColor(color: number | null | undefined): string {
  if (typeof color !== "number" || !Number.isInteger(color) || color < 0 || color > 0xffffff) return "#4f545c";
  return `#${color.toString(16).padStart(6, "0")}`;
}

/** Purpose: render one message's text, embed cards and a count of what was left out. */
export function renderTranscriptMessage(message: Message): string {
  const parts: string[] = [];
  const addMarkdown = (text: string | null | undefined) => {
    if (text) parts.push(`<div class="text">${safeMarkdown(text, message)}</div>`);
  };
  const addNote = (text: string) => parts.push(`<div class="note">${escapeHtml(text)}</div>`);
  addMarkdown(message.content);
  for (const snapshot of message.messageSnapshots?.values() ?? []) {
    addNote("[forwarded message]");
    addMarkdown(snapshot.content);
  }
  for (const embed of message.embeds ?? []) {
    const card: string[] = [];
    if (embed.author?.name) card.push(`<div class="embed-author">${plain(embed.author.name)}</div>`);
    if (embed.title) card.push(`<div class="embed-title">${plain(embed.title)}</div>`);
    if (embed.description) card.push(`<div class="embed-desc">${safeMarkdown(embed.description, message)}</div>`);
    const fields = (embed.fields ?? [])
      .map(
        (field) =>
          `<div class="field${field.inline ? " inline" : ""}"><div class="field-name">${plain(field.name)}</div><div class="field-value">${safeMarkdown(field.value, message)}</div></div>`,
      )
      .join("");
    if (fields) card.push(`<div class="fields">${fields}</div>`);
    if (embed.image || embed.thumbnail || embed.video) card.push('<div class="note">[embedded media not archived]</div>');
    if (embed.footer?.text) card.push(`<div class="embed-footer">${plain(embed.footer.text)}</div>`);
    if (card.length > 0) {
      parts.push(`<div class="embed" style="border-left-color:${embedColor(embed.color)}">${card.join("")}</div>`);
    }
  }
  const attachments = message.attachments?.size ?? 0;
  if (attachments > 0) addNote(`[${attachments} attachment(s) not archived]`);
  if (message.stickers?.size) addNote("[sticker not archived]");
  if (parts.length === 0) addNote("[no text]");

  const username = message.author?.username ?? "unknown";
  const id = message.author?.id ?? "unknown";
  const initial = escapeHtml([...username][0]?.toUpperCase() ?? "?");
  const bot = message.author?.bot ? '<span class="badge">APP</span>' : "";
  const sentAt = new Date(message.createdTimestamp);
  return `<article class="msg"><div class="avatar" style="background:hsl(${avatarHue(id)},45%,42%)">${initial}</div><div class="body"><header><span class="author">${plain(username)}</span>${bot}<span class="uid">${plain(id)}</span>${timeTag(sentAt)}</header>${parts.join("")}</div></article>\n`;
}

const REASON_LABELS: Record<string, string> = {
  incorrect_weight: "Incorrect or miscalculated weight",
  base_errors: "FWA base errors",
  home_village: "FWA base in home village / not an active war base",
  other: "Other",
};

export type VerificationAccount = Pick<
  TicketRecruitmentAccount,
  | "playerTag"
  | "playerName"
  | "claimedWeight"
  | "weightStatus"
  | "weightRevision"
  | "weightReasons"
  | "weightNote"
  | "weightDecidedByUserId"
  | "weightDecidedAt"
  | "baseStatus"
  | "baseRevision"
  | "baseReasons"
  | "baseNote"
  | "baseDecidedByUserId"
  | "baseDecidedAt"
>;

export type TranscriptTicket = Pick<
  Ticket,
  "number" | "typeLabel" | "openerUsername" | "openerUserId" | "closeRequestedByUserId"
> &
  Partial<Pick<Ticket, "createdAt" | "claimedAt" | "claimedByUserId">>;

export type TranscriptOptions = {
  /** Persisted recruitment records; omitted for tickets without recruitment. */
  verification?: VerificationAccount[];
  /** First and last archived message times, for the summary. */
  firstMessageAt?: Date | null;
  lastMessageAt?: Date | null;
};

const STATUS_LABEL: Record<string, string> = {
  NONE: "Not submitted",
  PENDING: "Pending review",
  COMMITTING: "Approving",
  APPROVED: "Approved",
  REJECTED: "Needs correction",
};

/** Purpose: one verification component. Attribution shows only for a recorded decision, never inferred. */
function renderComponent(
  label: string,
  status: string,
  revision: number,
  reasons: string[],
  note: string | null,
  decidedBy: string | null,
  decidedAt: Date | null,
): string {
  const decided = (status === "APPROVED" || status === "REJECTED") && decidedBy && decidedAt;
  // Stable id only: a live name lookup would make the same records render differently.
  const who = decided ? `user ${plain(decidedBy)}` : "—";
  const when = decided ? timeTag(decidedAt) : "—";
  const reasonText =
    status === "REJECTED" && reasons.length > 0
      ? reasons.map((reason) => escapeHtml(REASON_LABELS[reason] ?? reason.replace(/_/g, " "))).join("; ")
      : "—";
  const noteText = status === "REJECTED" && note ? `<div class="note">${plain(note)}</div>` : "";
  return `<td data-label="${escapeHtml(label)}"><span class="status s-${/^[A-Z]+$/.test(status) ? status.toLowerCase() : "other"}">${escapeHtml(STATUS_LABEL[status] ?? status)}</span> <span class="note">r${revision}</span><div class="note">Reviewer: ${who}</div><div class="note">Decided: ${when}</div><div class="note">${escapeHtml(label)} reasons: ${reasonText}</div>${noteText}</td>`;
}

/** Purpose: the structured summary of submitted accounts, from persisted verification records only. */
export function renderVerificationSummary(accounts: VerificationAccount[]): string {
  if (accounts.length === 0) return "";
  const rows = [...accounts]
    .sort((a, b) => (a.playerTag < b.playerTag ? -1 : a.playerTag > b.playerTag ? 1 : 0))
    .map((account) => {
      const weight = account.claimedWeight === null ? "—" : String(account.claimedWeight).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
      return `<tr><td data-label="Player"><strong>${plain(account.playerName ?? "Unknown")}</strong><div class="note">${plain(account.playerTag)}</div></td><td data-label="Submitted weight">${weight}</td>${renderComponent("Weight", account.weightStatus, account.weightRevision, account.weightReasons, account.weightNote, account.weightDecidedByUserId, account.weightDecidedAt)}${renderComponent("Base", account.baseStatus, account.baseRevision, account.baseReasons, account.baseNote, account.baseDecidedByUserId, account.baseDecidedAt)}</tr>`;
    })
    .join("");
  return `<section class="summary"><h2>Recruitment verification</h2><p class="note">Recorded decisions at archive time. Chat messages and earlier embeds are not used.</p><div class="table-wrap"><table><thead><tr><th>Player</th><th>Submitted weight</th><th>Weight status</th><th>Base status</th></tr></thead><tbody>${rows}</tbody></table></div></section>`;
}

/** Bump whenever the transcript layout or what it summarizes changes; it is part of the archive digest. */
export const TRANSCRIPT_FORMAT_VERSION = 2;

/**
 * Purpose: the deterministic, persisted facts the document shows besides the messages (ticket
 * summary and verification records, by stable ids, never looked-up names), plus the format version.
 * Hashed into the archive digest, so an archive in another format or with different recorded
 * decisions never matches, even with identical or empty history.
 */
export function transcriptIdentity(ticket: TranscriptTicket, verification: VerificationAccount[]): string {
  const iso = (date: Date | null | undefined) => (date ? date.toISOString() : null);
  return JSON.stringify({
    format: TRANSCRIPT_FORMAT_VERSION,
    ticket: [
      ticket.number,
      ticket.typeLabel,
      ticket.openerUsername,
      ticket.openerUserId,
      ticket.closeRequestedByUserId ?? null,
      iso(ticket.createdAt),
      ticket.claimedByUserId ?? null,
      iso(ticket.claimedAt),
    ],
    verification: [...verification]
      .sort((a, b) => (a.playerTag < b.playerTag ? -1 : a.playerTag > b.playerTag ? 1 : 0))
      .map((a) => [
        a.playerTag, a.playerName, a.claimedWeight,
        a.weightStatus, a.weightRevision, a.weightReasons, a.weightNote, a.weightDecidedByUserId, iso(a.weightDecidedAt),
        a.baseStatus, a.baseRevision, a.baseReasons, a.baseNote, a.baseDecidedByUserId, iso(a.baseDecidedAt),
      ]),
  });
}

const STYLE = `:root{color-scheme:dark}*{box-sizing:border-box}body{margin:0;background:#313338;color:#dbdee1;font:16px/1.375 "gg sans","Noto Sans","Helvetica Neue",Helvetica,Arial,sans-serif}main{max-width:62rem;margin:0 auto;padding:1rem}h1{font-size:1.4rem;margin:.2rem 0 1rem;color:#f2f3f5}h2{font-size:1.1rem;color:#f2f3f5;margin:.2rem 0}.summary,.ticket{background:#2b2d31;border-radius:8px;padding:1rem;margin-bottom:1rem}dl{display:grid;grid-template-columns:max-content 1fr;gap:.25rem 1rem;margin:0}dt{color:#949ba4}dd{margin:0;overflow-wrap:anywhere}.note,time,.uid{color:#949ba4;font-size:.8rem}.msg{display:flex;gap:1rem;padding:.35rem .5rem;border-radius:4px}.msg:hover{background:#2e3035}.avatar{flex:none;width:2.5rem;height:2.5rem;border-radius:50%;color:#fff;font-weight:600;display:flex;align-items:center;justify-content:center}.body{min-width:0;flex:1}header{display:flex;flex-wrap:wrap;align-items:baseline;gap:.5rem}.author{color:#f2f3f5;font-weight:500}.badge{background:#5865f2;color:#fff;border-radius:3px;font-size:.65rem;padding:0 .3rem}.text,.embed-desc,.field-value{overflow-wrap:anywhere}.text p,.embed-desc p,.field-value p{margin:0}h1.md,h2.md,h3.md{margin:.6rem 0 .2rem;color:#f2f3f5}h1.md{font-size:1.5rem}h2.md{font-size:1.25rem}h3.md{font-size:1.05rem}.subtext{font-size:.75rem;color:#949ba4}ul,ol{margin:.2rem 0;padding-left:1.6rem}blockquote{margin:.2rem 0;padding:0 .75rem;border-left:4px solid #4e5058}code{background:#1e1f22;border-radius:3px;padding:.1rem .3rem;font:.85em Consolas,Menlo,monospace}pre{background:#2b2d31;border:1px solid #1e1f22;border-radius:4px;padding:.5rem;overflow-x:auto;margin:.3rem 0}pre code{background:none;padding:0;white-space:pre}.mention{background:#3c4270;color:#c9cdfb;border-radius:3px;padding:0 .15rem}.spoiler{background:#1e1f22;border-radius:3px;padding:0 .15rem}.embed{max-width:32rem;background:#2b2d31;border-left:4px solid #4f545c;border-radius:4px;padding:.5rem .75rem;margin:.3rem 0}.embed-title{font-weight:600;color:#f2f3f5}.embed-author,.embed-footer{font-size:.8rem;color:#b5bac1}.fields{display:grid;grid-template-columns:repeat(3,1fr);gap:.5rem;margin-top:.4rem}.field{grid-column:1/-1}.field.inline{grid-column:auto}.field-name{font-weight:600;font-size:.85rem;color:#f2f3f5}.table-wrap{overflow-x:auto}table{border-collapse:collapse;width:100%}th,td{text-align:left;vertical-align:top;padding:.4rem .5rem;border-top:1px solid #3f4147}th{color:#949ba4;font-size:.8rem}.status{font-weight:600}.s-approved{color:#57f287}.s-rejected{color:#ed4245}.s-pending,.s-committing{color:#fee75c}@media (max-width:600px){main{padding:.5rem}table,tbody,tr,td{display:block;width:100%}thead{display:none}tr{border-top:1px solid #3f4147;padding:.4rem 0}td{border:0;padding:.2rem .25rem}td[data-label]::before{content:attr(data-label) ": ";color:#949ba4;font-size:.8rem}.msg{gap:.6rem;padding:.3rem 0}.avatar{width:2rem;height:2rem}.fields{grid-template-columns:1fr}.field.inline{grid-column:1/-1}dl{grid-template-columns:1fr}dt{margin-top:.3rem}.embed{max-width:100%}}`;

/** Purpose: wrap rendered messages, oldest first, in a document that can load nothing external. */
export function buildTranscriptDocument(
  ticket: TranscriptTicket,
  renderedMessages: string[],
  options: TranscriptOptions = {},
): string {
  const title = plain(`Ticket #${ticket.number} · ${ticket.typeLabel}`);
  const entry = (label: string, value: string) => `<dt>${label}</dt><dd>${value}</dd>`;
  const user = (id: string | null | undefined, name?: string | null) =>
    id ? (name ? `${plain(name)} (${plain(id)})` : plain(id)) : "unknown";
  const summary = [
    entry("Ticket", `#${ticket.number}`),
    entry("Type", plain(ticket.typeLabel)),
    entry("Opened by", user(ticket.openerUserId, ticket.openerUsername)),
    entry("Closed by", user(ticket.closeRequestedByUserId)),
    ticket.createdAt ? entry("Opened", timeTag(ticket.createdAt)) : "",
    ticket.claimedByUserId ? entry("Claimed by", `${user(ticket.claimedByUserId)}${ticket.claimedAt ? ` · ${timeTag(ticket.claimedAt)}` : ""}`) : "",
    options.firstMessageAt ? entry("First message", timeTag(options.firstMessageAt)) : "",
    options.lastMessageAt ? entry("Last message", timeTag(options.lastMessageAt)) : "",
  ].join("");
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>${title}</title>
<style>${STYLE}</style>
</head><body><main><h1>${title}</h1><section class="ticket"><h2>Ticket summary</h2><dl>${summary}</dl><p class="note">Attachments, images and links are not archived.</p></section>
${renderVerificationSummary(options.verification ?? [])}<section class="ticket">
${renderedMessages.join("")}</section></main></body></html>
`;
}
