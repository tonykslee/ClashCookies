import { randomUUID } from "node:crypto";
import { EmbedBuilder, type APIEmbed, type Client } from "discord.js";
import { DISCORD_MESSAGE_LIMITS, discordEmbedTextLength, packDiscordEmbeds, type DiscordEmbedInput } from "./discordMessagePacker";
import { findOwnMessages } from "./discordOwnMessages";

const ROSTER_MARKER_PREFIX = "_ccr1";

export type RosterPageMarker = {
  rosterId: string;
  operationId: string;
  pageIndex: number;
};

export type RosterMessagePage = {
  content?: string;
  embeds: APIEmbed[];
  marker: RosterPageMarker;
};

export function createRosterMessageOperationId(): string {
  return randomUUID().replace(/-/g, "");
}

function markerRosterId(rosterId: string): string {
  return Buffer.from(rosterId, "utf8").toString("base64url");
}

function markerText(marker: RosterPageMarker): string {
  return `[[${ROSTER_MARKER_PREFIX}.${markerRosterId(marker.rosterId)}.${marker.operationId}.${String(marker.pageIndex).padStart(4, "0")}]]`;
}

function embedJson(embed: DiscordEmbedInput): APIEmbed {
  return embed instanceof EmbedBuilder ? embed.toJSON() : structuredClone(embed);
}

/** Purpose: pack roster embeds with room for the durable footer identity on every message. */
export function packRosterMessagePages(
  embeds: readonly DiscordEmbedInput[],
  rosterId: string,
  operationId: string,
): { ok: true; pages: RosterMessagePage[] } | { ok: false } {
  if (!/^[0-9a-f]{32}$/.test(operationId)) return { ok: false };
  const markerLength = markerText({ rosterId, operationId, pageIndex: 9999 }).length + 1;
  const packed = packDiscordEmbeds(embeds, undefined, { reservedMessageText: markerLength });
  if (!packed.ok) return { ok: false };

  const pages: RosterMessagePage[] = [];
  for (let pageIndex = 0; pageIndex < packed.messages.length; pageIndex += 1) {
    const page = packed.messages[pageIndex]!;
    const apiEmbeds = page.embeds.map(embedJson);
    const marker = { rosterId, operationId, pageIndex };
    const text = markerText(marker);
    const targetIndex = apiEmbeds.findIndex((embed) => {
      const priorFooterText = embed.footer?.text ?? "";
      return priorFooterText.length + 1 + text.length <= DISCORD_MESSAGE_LIMITS.footer &&
        discordEmbedTextLength(embed) + 1 + text.length <= DISCORD_MESSAGE_LIMITS.embedTextPerMessage;
    });
    if (targetIndex < 0) return { ok: false };
    const target = apiEmbeds[targetIndex]!;
    target.footer = {
      ...target.footer,
      text: `${target.footer?.text ? `${target.footer.text}\n` : ""}${text}`,
    };
    pages.push({ ...(page.content ? { content: page.content } : {}), embeds: apiEmbeds, marker });
  }
  return { ok: true, pages };
}

/** Purpose: parse only the exact compact marker line added to a roster embed footer. */
export function rosterPageMarkersFromMessage(message: any): RosterPageMarker[] {
  const markers: RosterPageMarker[] = [];
  for (const embed of message?.embeds ?? []) {
    const lastLine = String(embed?.footer?.text ?? "").split("\n").at(-1) ?? "";
    const match = lastLine.match(/^\[\[_ccr1\.([A-Za-z0-9_-]+)\.([0-9a-f]{32})\.(\d{4})\]\]$/);
    if (!match) continue;
    try {
      const rosterId = Buffer.from(match[1]!, "base64url").toString("utf8");
      if (!rosterId || markerRosterId(rosterId) !== match[1]) continue;
      markers.push({ rosterId, operationId: match[2]!, pageIndex: Number(match[3]) });
    } catch {
      continue;
    }
  }
  return markers;
}

/** Purpose: scan one channel for only bot-authored pages belonging to this roster operation. */
export function findRosterOperationPages(input: {
  client: Client;
  channel: any;
  since: Date;
  rosterId: string;
  operationId: string;
  keepPartial?: boolean;
}): Promise<any[] | "UNKNOWN" | "TOO_BUSY"> {
  return findOwnMessages(input.client, input.channel, input.since, (message) =>
    rosterPageMarkersFromMessage(message).some((marker) =>
      marker.rosterId === input.rosterId && marker.operationId === input.operationId,
    ),
  { keepPartial: input.keepPartial });
}

/** Purpose: validate one bot-owned roster operation as a gap-free ordered message set. */
export function orderRosterOperationPages(input: {
  messages: readonly any[];
  rosterId: string;
  operationId: string;
  primaryMessageId: string;
}): string[] | null {
  const byIndex = new Map<number, string>();
  for (const message of input.messages) {
    const markers = rosterPageMarkersFromMessage(message);
    if (markers.length !== 1) return null;
    const marker = markers[0]!;
    if (marker.rosterId !== input.rosterId || marker.operationId !== input.operationId || byIndex.has(marker.pageIndex)) return null;
    byIndex.set(marker.pageIndex, String(message.id));
  }
  const indexes = [...byIndex.keys()].sort((left, right) => left - right);
  if (byIndex.get(0) !== input.primaryMessageId || indexes.some((index, position) => index !== position)) return null;
  return indexes.slice(1).map((index) => byIndex.get(index)!);
}

/**
 * Purpose: the ordered continuation IDs of one marked roster post. Channel history is read only when the recorded
 * IDs cannot account for every page, and they still stand when that history is too long to search, so a roster in a
 * busy channel keeps refreshing. Returns null when history cannot be read or the messages found contradict each other.
 */
export async function resolveRosterContinuationIds(input: {
  client: Client;
  channel: any;
  since: Date;
  rosterId: string;
  operationId: string;
  primaryMessageId: string;
  recordedIds: readonly string[];
  continuationCount: number;
  fetch: (messageId: string) => Promise<any>;
}): Promise<string[] | null> {
  if (input.recordedIds.length >= input.continuationCount) {
    const intact = await Promise.all(input.recordedIds.map(async (id, index) => {
      const message = await input.fetch(id).catch(() => null);
      return rosterPageMarkersFromMessage(message).some((marker) =>
        marker.rosterId === input.rosterId && marker.operationId === input.operationId && marker.pageIndex === index + 1,
      );
    }));
    if (intact.every(Boolean)) return [...input.recordedIds];
  }
  const owned = await findRosterOperationPages(input);
  if (owned === "TOO_BUSY") return [...input.recordedIds];
  if (owned === "UNKNOWN") return null;
  return orderRosterOperationPages({ ...input, messages: owned });
}
