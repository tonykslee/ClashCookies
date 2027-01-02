import { EmbedBuilder, type APIEmbed } from "discord.js";

export const DISCORD_MESSAGE_LIMITS = {
  content: 2000,
  title: 256,
  description: 4096,
  fieldName: 256,
  fieldValue: 1024,
  fieldsPerEmbed: 25,
  footer: 2048,
  author: 256,
  embedsPerMessage: 10,
  embedTextPerMessage: 6000,
} as const;

export type DiscordEmbedInput = EmbedBuilder | APIEmbed;
export type DiscordEmbedPackOptions = { reservedMessageText?: number };

export type DiscordEmbedPackResult =
  | { ok: true; messages: Array<{ content?: string; embeds: DiscordEmbedInput[] }> }
  | {
      ok: false;
      reason: "content_limit" | "embed_title_limit" | "embed_description_limit" |
        "embed_field_count_limit" | "embed_field_name_limit" | "embed_field_value_limit" |
        "embed_footer_limit" | "embed_author_limit" | "single_embed_aggregate_limit";
      embedIndex?: number;
      fieldIndex?: number;
      actual: number;
      limit: number;
    };

export type DiscordContinuationPayload = {
  content?: string;
  embeds: DiscordEmbedInput[];
  components?: any;
  allowedMentions?: { parse: [] };
  ephemeral?: boolean;
};

function embedJson(embed: DiscordEmbedInput): APIEmbed {
  return embed instanceof EmbedBuilder ? embed.toJSON() : embed;
}

/** Purpose: count the characters Discord charges against one message's aggregate embed budget. */
export function discordEmbedTextLength(input: DiscordEmbedInput): number {
  const embed = embedJson(input);
  return (embed.title?.length ?? 0) +
    (embed.description?.length ?? 0) +
    (embed.footer?.text.length ?? 0) +
    (embed.author?.name.length ?? 0) +
    (embed.fields ?? []).reduce((total, field) => total + field.name.length + field.value.length, 0);
}

/** Purpose: split complete rendered rows into valid embed descriptions without dropping a row. */
export function splitDiscordDescriptionLines(
  lines: readonly string[],
): { ok: true; descriptions: string[] } | { ok: false; lineIndex: number; actual: number; limit: number } {
  const descriptions: string[] = [];
  let current: string[] = [];
  let length = 0;
  for (let index = 0; index < lines.length; index += 1) {
    const line = String(lines[index] ?? "");
    if (line.length > DISCORD_MESSAGE_LIMITS.description) {
      return { ok: false, lineIndex: index, actual: line.length, limit: DISCORD_MESSAGE_LIMITS.description };
    }
    const nextLength = length + (current.length > 0 ? 1 : 0) + line.length;
    if (current.length > 0 && nextLength > DISCORD_MESSAGE_LIMITS.description) {
      descriptions.push(current.join("\n"));
      current = [line];
      length = line.length;
    } else {
      current.push(line);
      length = nextLength;
    }
  }
  if (current.length > 0) descriptions.push(current.join("\n"));
  return { ok: true, descriptions: descriptions.length > 0 ? descriptions : [""] };
}

function embedLimitFailure(embed: APIEmbed, embedIndex: number): DiscordEmbedPackResult | null {
  if ((embed.title?.length ?? 0) > DISCORD_MESSAGE_LIMITS.title) {
    return { ok: false, reason: "embed_title_limit", embedIndex, actual: embed.title!.length, limit: DISCORD_MESSAGE_LIMITS.title };
  }
  if ((embed.description?.length ?? 0) > DISCORD_MESSAGE_LIMITS.description) {
    return { ok: false, reason: "embed_description_limit", embedIndex, actual: embed.description!.length, limit: DISCORD_MESSAGE_LIMITS.description };
  }
  const fields = embed.fields ?? [];
  if (fields.length > DISCORD_MESSAGE_LIMITS.fieldsPerEmbed) {
    return { ok: false, reason: "embed_field_count_limit", embedIndex, actual: fields.length, limit: DISCORD_MESSAGE_LIMITS.fieldsPerEmbed };
  }
  for (let fieldIndex = 0; fieldIndex < fields.length; fieldIndex += 1) {
    const field = fields[fieldIndex]!;
    if (field.name.length > DISCORD_MESSAGE_LIMITS.fieldName) {
      return { ok: false, reason: "embed_field_name_limit", embedIndex, fieldIndex, actual: field.name.length, limit: DISCORD_MESSAGE_LIMITS.fieldName };
    }
    if (field.value.length > DISCORD_MESSAGE_LIMITS.fieldValue) {
      return { ok: false, reason: "embed_field_value_limit", embedIndex, fieldIndex, actual: field.value.length, limit: DISCORD_MESSAGE_LIMITS.fieldValue };
    }
  }
  if ((embed.footer?.text.length ?? 0) > DISCORD_MESSAGE_LIMITS.footer) {
    return { ok: false, reason: "embed_footer_limit", embedIndex, actual: embed.footer!.text.length, limit: DISCORD_MESSAGE_LIMITS.footer };
  }
  if ((embed.author?.name.length ?? 0) > DISCORD_MESSAGE_LIMITS.author) {
    return { ok: false, reason: "embed_author_limit", embedIndex, actual: embed.author!.name.length, limit: DISCORD_MESSAGE_LIMITS.author };
  }
  const aggregate = discordEmbedTextLength(embed);
  if (aggregate > DISCORD_MESSAGE_LIMITS.embedTextPerMessage) {
    return { ok: false, reason: "single_embed_aggregate_limit", embedIndex, actual: aggregate, limit: DISCORD_MESSAGE_LIMITS.embedTextPerMessage };
  }
  return null;
}

/** Purpose: pack complete valid embeds into ordered Discord messages without truncation. */
export function packDiscordEmbeds(
  inputEmbeds: readonly DiscordEmbedInput[],
  content?: string,
  options: DiscordEmbedPackOptions = {},
): DiscordEmbedPackResult {
  const cleanContent = String(content ?? "");
  if (cleanContent.length > DISCORD_MESSAGE_LIMITS.content) {
    return { ok: false, reason: "content_limit", actual: cleanContent.length, limit: DISCORD_MESSAGE_LIMITS.content };
  }

  const embeds = inputEmbeds.map(embedJson);
  const reservedMessageText = options.reservedMessageText ?? 0;
  if (!Number.isInteger(reservedMessageText) || reservedMessageText < 0 || reservedMessageText >= DISCORD_MESSAGE_LIMITS.embedTextPerMessage) {
    return {
      ok: false,
      reason: "single_embed_aggregate_limit",
      actual: reservedMessageText,
      limit: DISCORD_MESSAGE_LIMITS.embedTextPerMessage - 1,
    };
  }
  const messageTextLimit = DISCORD_MESSAGE_LIMITS.embedTextPerMessage - reservedMessageText;
  for (let index = 0; index < embeds.length; index += 1) {
    const failure = embedLimitFailure(embeds[index]!, index);
    if (failure) return failure;
    const embedTextLength = discordEmbedTextLength(embeds[index]!);
    if (embedTextLength > messageTextLimit) {
      return { ok: false, reason: "single_embed_aggregate_limit", embedIndex: index, actual: embedTextLength, limit: messageTextLimit };
    }
  }

  const messages: Array<{ content?: string; embeds: DiscordEmbedInput[] }> = [];
  let currentEmbeds: DiscordEmbedInput[] = [];
  let currentTextLength = 0;
  const flush = () => {
    if (currentEmbeds.length === 0 && (messages.length > 0 || !cleanContent)) return;
    messages.push({
      ...(messages.length === 0 && cleanContent ? { content: cleanContent } : {}),
      embeds: currentEmbeds,
    });
    currentEmbeds = [];
    currentTextLength = 0;
  };

  for (let index = 0; index < embeds.length; index += 1) {
    const embed = embeds[index]!;
    const embedTextLength = discordEmbedTextLength(embed);
    const exceedsMessage = currentEmbeds.length >= DISCORD_MESSAGE_LIMITS.embedsPerMessage ||
      currentTextLength + embedTextLength > messageTextLimit;
    if (exceedsMessage) flush();
    currentEmbeds.push(inputEmbeds[index]!);
    currentTextLength += embedTextLength;
  }

  if (currentEmbeds.length > 0 || (messages.length === 0 && cleanContent)) flush();
  if (messages.length === 0) messages.push({ embeds: [] });
  return { ok: true, messages };
}

/** Purpose: deliver packed continuation pages while keeping the first response and later visibility explicit. */
export async function deliverDiscordEmbedMessages(input: {
  packed: DiscordEmbedPackResult;
  ephemeral: boolean;
  components?: unknown;
  sendFirst: (payload: DiscordContinuationPayload) => Promise<unknown>;
  sendFollowup: (payload: DiscordContinuationPayload) => Promise<unknown>;
}): Promise<{ ok: true; sent: number } | { ok: false; failure: DiscordEmbedPackResult }> {
  if (!input.packed.ok) return { ok: false, failure: input.packed };
  for (let index = 0; index < input.packed.messages.length; index += 1) {
    const message = input.packed.messages[index]!;
    const payload: DiscordContinuationPayload = {
      ...(message.content ? { content: message.content } : {}),
      embeds: message.embeds,
      allowedMentions: { parse: [] },
      ephemeral: input.ephemeral,
      ...(index === 0 && input.components !== undefined ? { components: input.components } : {}),
    };
    if (index === 0) await input.sendFirst(payload);
    else await input.sendFollowup(payload);
  }
  return { ok: true, sent: input.packed.messages.length };
}
