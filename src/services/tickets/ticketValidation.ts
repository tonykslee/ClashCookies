/** Purpose: pure input rules for ticket configuration, bounded by Discord limits. */

export const TICKET_LIMITS = {
  key: 32,
  label: 100,
  optionDescription: 100,
  title: 256,
  modalBody: 4000,
  embedBody: 4096,
  imageUrl: 512,
  channelName: 100,
  username: 32,
  number: 10,
  typesPerPanel: 25,
  staffRoles: 10,
  mentionRoles: 5,
  viewerRoles: 10,
  sortOrder: 1000,
  introEmbedsPerType: 5,
  /** Discord's cap on all text across the embeds of one message. */
  messageEmbedText: 6000,
  /** Worst-case width of the opening embed's footer, `Ticket #<number>`. */
  openingFooter: 8 + 10,
  startingNumber: 1_000_000_000,
} as const;

export const CHANNEL_NAME_PLACEHOLDERS = ["number", "type", "username"] as const;
export const OPENING_PLACEHOLDERS = ["user", "username", "number", "type"] as const;

/** Worst-case rendered width of each opening-content placeholder. */
const OPENING_PLACEHOLDER_WIDTHS: Record<(typeof OPENING_PLACEHOLDERS)[number], number> = {
  user: 23,
  username: TICKET_LIMITS.username,
  number: TICKET_LIMITS.number,
  type: TICKET_LIMITS.label,
};

const CHANNEL_PLACEHOLDER_WIDTHS: Record<(typeof CHANNEL_NAME_PLACEHOLDERS)[number], number> = {
  number: TICKET_LIMITS.number,
  type: TICKET_LIMITS.key,
  username: TICKET_LIMITS.username,
};

const PLACEHOLDER_PATTERN = /\{([A-Za-z][A-Za-z0-9_.]*)\}/g;

/** Purpose: carry a configuration failure whose message is safe to show the invoking admin. */
export class TicketConfigError extends Error {
  /** Purpose: tag the error so interaction handlers can render it directly. */
  constructor(message: string) {
    super(message);
    this.name = "TicketConfigError";
  }
}

/** Purpose: require trimmed text within a Discord length limit. */
export function requireText(value: string | null | undefined, field: string, max: number): string {
  const text = String(value ?? "").trim();
  if (!text) throw new TicketConfigError(`${field} is required.`);
  if (text.length > max) throw new TicketConfigError(`${field} must be ${max} characters or fewer.`);
  return text;
}

/** Purpose: normalize optional text, treating blank input as unset. */
export function optionalText(value: string | null | undefined, field: string, max: number): string | null {
  const text = String(value ?? "").trim();
  if (!text) return null;
  return requireText(text, field, max);
}

/** Purpose: normalize a stable admin-facing identifier for a type or panel. */
export function normalizeTicketKey(value: string, field = "Key"): string {
  const key = String(value ?? "").trim().toLowerCase();
  if (!new RegExp(`^[a-z0-9][a-z0-9-]{0,${TICKET_LIMITS.key - 1}}$`).test(key)) {
    throw new TicketConfigError(
      `${field} must be 1-${TICKET_LIMITS.key} lowercase letters, numbers or hyphens, starting with a letter or number.`,
    );
  }
  return key;
}

/** Purpose: list placeholder names used in a template. */
function findPlaceholders(template: string): string[] {
  return [...template.matchAll(PLACEHOLDER_PATTERN)].map((match) => match[1] ?? "");
}

/** Purpose: reject unknown placeholders so typos never reach members. */
function assertKnownPlaceholders(template: string, allowed: readonly string[], field: string): void {
  const unknown = [...new Set(findPlaceholders(template).filter((name) => !allowed.includes(name)))];
  if (unknown.length === 0) return;
  throw new TicketConfigError(
    `${field} uses unknown placeholder(s) ${unknown.map((name) => `{${name}}`).join(", ")}. Supported: ${allowed
      .map((name) => `{${name}}`)
      .join(", ")}.`,
  );
}

/** Purpose: compute the longest possible rendering of a template. */
function worstCaseLength(template: string, widths: Record<string, number>): number {
  return template.replace(PLACEHOLDER_PATTERN, (match, name: string) =>
    "x".repeat(widths[name] ?? match.length),
  ).length;
}

/** Purpose: validate a channel-name template that stays unique and within Discord's limit. */
export function validateNameTemplate(value: string): string {
  const template = requireText(value, "Channel name template", TICKET_LIMITS.channelName);
  if (/[\r\n]/.test(template)) throw new TicketConfigError("Channel name template must be one line.");
  assertKnownPlaceholders(template, CHANNEL_NAME_PLACEHOLDERS, "Channel name template");
  if (!template.includes("{number}")) {
    throw new TicketConfigError("Channel name template must include {number} so ticket channels stay distinct.");
  }
  if (worstCaseLength(template, CHANNEL_PLACEHOLDER_WIDTHS) > TICKET_LIMITS.channelName) {
    throw new TicketConfigError(
      `Channel name template can exceed Discord's ${TICKET_LIMITS.channelName}-character channel name limit. Shorten it.`,
    );
  }
  return template;
}

/** Purpose: validate opening-message body text including placeholder expansion. */
export function validateOpeningBody(value: string): string {
  const body = requireText(value, "Opening message", TICKET_LIMITS.modalBody);
  assertKnownPlaceholders(body, OPENING_PLACEHOLDERS, "Opening message");
  if (worstCaseLength(body, OPENING_PLACEHOLDER_WIDTHS) > TICKET_LIMITS.embedBody) {
    throw new TicketConfigError(
      `Opening message can exceed ${TICKET_LIMITS.embedBody} characters once placeholders are filled in. Shorten it.`,
    );
  }
  return body;
}

/** Purpose: validate an optional opening-message title. */
export function validateOpeningTitle(value: string | null | undefined): string | null {
  const title = optionalText(value, "Opening title", TICKET_LIMITS.title);
  if (!title) return null;
  assertKnownPlaceholders(title, OPENING_PLACEHOLDERS, "Opening title");
  if (worstCaseLength(title, OPENING_PLACEHOLDER_WIDTHS) > TICKET_LIMITS.title) {
    throw new TicketConfigError(
      `Opening title can exceed ${TICKET_LIMITS.title} characters once placeholders are filled in. Shorten it.`,
    );
  }
  return title;
}

/** Purpose: accept only absolute https artwork URLs. */
export function validateImageUrl(value: string | null | undefined): string | null {
  const text = optionalText(value, "Image URL", TICKET_LIMITS.imageUrl);
  if (!text) return null;
  let parsed: URL | null = null;
  try {
    parsed = new URL(text);
  } catch {
    parsed = null;
  }
  if (!parsed || parsed.protocol !== "https:" || /\s/.test(text)) {
    throw new TicketConfigError("Image URL must be a complete https:// link.");
  }
  return text;
}

/** Purpose: identify Discord upload links, which carry an expiry and make fragile artwork. */
export function isExpiringDiscordAttachmentUrl(value: string | null): boolean {
  if (!value) return false;
  return /^https:\/\/(cdn\.discordapp\.com|media\.discordapp\.net)\/(ephemeral-)?attachments\//i.test(value);
}

/** Purpose: accept one unicode emoji or one custom emoji token. */
export function validateEmoji(value: string | null | undefined): string | null {
  const text = String(value ?? "").trim();
  if (!text) return null;
  if (/^<a?:\w{2,32}:\d{15,22}>$/.test(text)) return text;
  const unicodeEmoji =
    /^(?:\p{Regional_Indicator}{2}|[#*0-9]️?⃣|\p{Extended_Pictographic}(?:️|\p{Emoji_Modifier}|[\u{E0020}-\u{E007F}]|‍\p{Extended_Pictographic}️?\p{Emoji_Modifier}?)*)$/u;
  if (unicodeEmoji.test(text)) return text;
  throw new TicketConfigError("Emoji must be a Unicode emoji, a custom emoji such as <:name:123456789012345678> or <a:name:123456789012345678>, or the name of one of the bot's application emojis such as `a_cheer` or `:a_cheer:`.");
}

/** Purpose: parse a free-text list of role mentions or ids into unique role ids. */
export function parseRoleList(value: string, field: string, max: number): string[] {
  const tokens = String(value ?? "")
    .replace(/></g, "> <")
    .split(/[\s,]+/)
    .filter(Boolean);
  const ids = tokens.map((token) => {
    const match = /^(?:<@&(\d{15,22})>|(\d{15,22}))$/.exec(token);
    if (!match) {
      throw new TicketConfigError(`${field} must contain only role mentions, for example @Staff @Reps.`);
    }
    return (match[1] ?? match[2]) as string;
  });
  const unique = [...new Set(ids)];
  if (unique.length === 0) throw new TicketConfigError(`${field} needs at least one role.`);
  if (unique.length > max) throw new TicketConfigError(`${field} supports at most ${max} roles.`);
  return unique;
}

/** Purpose: bound the panel ordering value. */
export function validateSortOrder(value: number): number {
  if (!Number.isInteger(value) || value < 0 || value > TICKET_LIMITS.sortOrder) {
    throw new TicketConfigError(`Order must be a whole number from 0 to ${TICKET_LIMITS.sortOrder}.`);
  }
  return value;
}

/** Purpose: accept a sidebar color as `#RRGGBB` (the `#` is optional) and store it uppercase. */
export function validateEmbedColor(value: string | null | undefined): string | null {
  const text = String(value ?? "").trim();
  if (!text) return null;
  if (!/^#?[0-9a-f]{6}$/i.test(text)) {
    throw new TicketConfigError("Color must be a hex code such as #5865F2 (six digits), or `none` to clear it.");
  }
  return `#${text.replace("#", "").toUpperCase()}`;
}

/** Purpose: validate an optional intro-embed title with the opening placeholders. */
export function validateEmbedTitle(value: string | null | undefined): string | null {
  const title = optionalText(value, "Embed title", TICKET_LIMITS.title);
  if (!title) return null;
  assertKnownPlaceholders(title, OPENING_PLACEHOLDERS, "Embed title");
  if (worstCaseLength(title, OPENING_PLACEHOLDER_WIDTHS) > TICKET_LIMITS.title) {
    throw new TicketConfigError(
      `Embed title can exceed ${TICKET_LIMITS.title} characters once placeholders are filled in. Shorten it.`,
    );
  }
  return title;
}

/** Purpose: validate optional intro-embed text with the opening placeholders. */
export function validateEmbedDescription(value: string | null | undefined): string | null {
  const text = optionalText(value, "Embed description", TICKET_LIMITS.modalBody);
  if (!text) return null;
  assertKnownPlaceholders(text, OPENING_PLACEHOLDERS, "Embed description");
  if (worstCaseLength(text, OPENING_PLACEHOLDER_WIDTHS) > TICKET_LIMITS.embedBody) {
    throw new TicketConfigError(
      `Embed description can exceed ${TICKET_LIMITS.embedBody} characters once placeholders are filled in. Shorten it.`,
    );
  }
  return text;
}

/** Purpose: require a thumbnail or banner URL to be a complete https link. */
export function validateEmbedImageUrl(value: string | null | undefined, field: string): string | null {
  try {
    return validateImageUrl(value);
  } catch (error) {
    if (error instanceof TicketConfigError) throw new TicketConfigError(error.message.replace("Image URL", field));
    throw error;
  }
}

export type TicketEmbedContent = {
  title: string | null;
  description: string | null;
  imageUrl: string | null;
};

/** Purpose: require an intro embed to show something; a thumbnail alone is not enough. */
export function assertEmbedHasContent(embed: TicketEmbedContent): void {
  if (!embed.title && !embed.description && !embed.imageUrl) {
    throw new TicketConfigError("An embed needs a title, a description or an image.");
  }
}

/**
 * Purpose: keep the posted intro within Discord's 6000-character embed limit once placeholders are
 * filled in. With intro embeds, they are the whole intro; otherwise the legacy opening embed is.
 */
export function assertEmbedTextBudget(
  legacy: { openingTitle: string | null; openingBody: string | null },
  embeds: Array<Pick<TicketEmbedContent, "title" | "description">>,
): void {
  const width = (text: string | null) => (text ? worstCaseLength(text, OPENING_PLACEHOLDER_WIDTHS) : 0);
  const body =
    embeds.length > 0
      ? embeds.reduce((sum, embed) => sum + width(embed.title) + width(embed.description), 0)
      : (legacy.openingTitle ? width(legacy.openingTitle) : TICKET_LIMITS.label) + width(legacy.openingBody);
  const total = body + TICKET_LIMITS.openingFooter;
  if (total > TICKET_LIMITS.messageEmbedText) {
    throw new TicketConfigError(
      `The intro can reach ${total} characters once placeholders are filled in, but Discord allows ${TICKET_LIMITS.messageEmbedText}. Shorten the text.`,
    );
  }
}

/** Purpose: turn a stored `#RRGGBB` into Discord's color number, or undefined for Discord's default. */
export function colorNumber(hex: string | null | undefined): number | undefined {
  return hex && /^#[0-9A-F]{6}$/i.test(hex) ? parseInt(hex.slice(1), 16) : undefined;
}

/** Purpose: the one color rule for ticket embeds: the embed's own color, else the guild default, else none. */
export function resolveEmbedColor(own: string | null | undefined, guildDefault: string | null | undefined) {
  return colorNumber(own) ?? colorNumber(guildDefault);
}
