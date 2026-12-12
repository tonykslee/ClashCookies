/** Purpose: pure rules and rendering for configurable ticket shortcuts. Templates are text, never code. */
import { escapeMarkdown } from "discord.js";
import { TICKET_LIMITS, TicketConfigError, optionalText, requireText } from "./ticketValidation";

export const TICKET_COMMAND_LIMITS = {
  trigger: 32,
  response: 2000,
  clanName: 100,
  clanLink: 300,
  roles: 10,
  types: 25,
  perGuild: 100,
  defaultCloseMinutes: 3 * 60,
  maxCloseMinutes: 7 * 24 * 60,
} as const;

/**
 * The stored template behind `!welcome<ABBR>`. It is never run as a shortcut itself: the clan name, link
 * and mail channel are filled in from the tracked clan the abbreviation names. It deliberately is not
 * `!welcome`, so a ticket command already configured under that name keeps working unchanged.
 */
export const WELCOME_TEMPLATE_TRIGGER = "!welcome-template";

/** Purpose: whether a response uses `{mail_channel}` (or its spellings), which only the welcome template may. */
export function usesMailChannel(response: string): boolean {
  return [...String(response ?? "").matchAll(PLACEHOLDER_PATTERN)].some((match) => canonical(match[1]!) === "mail_channel");
}

/**
 * Purpose: whether a saved command is the dynamic welcome template. The discriminator is the
 * `{mail_channel}` placeholder, which no runnable command could ever save, so a runnable command that
 * already has the template's name is never mistaken for it (or the reverse).
 */
export function isWelcomeTemplate(command: { trigger: string; response: string }): boolean {
  return command.trigger === WELCOME_TEMPLATE_TRIGGER && usesMailChannel(command.response);
}

/** Purpose: whether a trigger is built in (`!help`, `!th10`-`!th19`) and so cannot be a custom shortcut. */
export function isReservedTrigger(trigger: string): boolean {
  return trigger === "!help" || /^!th1[0-9]$/.test(trigger);
}

export const DEFAULT_CLOSE_RESPONSE = "This ticket is scheduled to close {close_time}.";

const TRIGGER_PATTERN = new RegExp(`^![a-z0-9][a-z0-9_-]{0,${TICKET_COMMAND_LIMITS.trigger - 2}}$`);

/** Spellings carried over from existing Ticket Tool text, mapped to the supported names. */
const ALIASES: Record<string, string> = {
  "ticket.user": "user",
  "ticket.user.name": "username",
  "clan name": "clan_name",
  "clan link": "clan_link",
  "mail channel": "mail_channel",
  "rr mail channel": "mail_channel",
};

/** Worst-case rendered width of each placeholder. */
const WIDTHS: Record<string, number> = {
  user: 23,
  username: TICKET_LIMITS.username * 2,
  number: TICKET_LIMITS.number,
  type: TICKET_LIMITS.label,
  clan_name: TICKET_COMMAND_LIMITS.clanName * 2,
  clan_link: TICKET_COMMAND_LIMITS.clanLink,
  mail_channel: 23,
  close_time: 20,
};

const PLACEHOLDER_PATTERN = /\{([A-Za-z][A-Za-z0-9_. ]{0,30})\}/g;

/** Purpose: read a typed message as a trigger, or null when it cannot be one. */
export function parseTrigger(content: string): string | null {
  const text = content.trim().toLowerCase();
  return TRIGGER_PATTERN.test(text) ? text : null;
}

/**
 * Purpose: read a typed message as a trigger plus at most the raw arguments that follow it. Only the
 * trigger is validated here; a command decides whether it accepts arguments.
 */
export function parseInvocation(content: string): { trigger: string; args: string[] } | null {
  const [first = "", ...args] = content.trim().split(/\s+/);
  const trigger = parseTrigger(first);
  return trigger ? { trigger, args } : null;
}

/**
 * Purpose: read a delayed-close duration override (`5m`, `2h`): a positive whole number and `m` or `h`,
 * from 1 minute to the maximum delay. Returns minutes, or null when it is not valid.
 */
export function parseCloseDuration(value: string): number | null {
  const match = /^(\d{1,6})([mh])$/i.exec(value.trim());
  if (!match) return null;
  const minutes = Number(match[1]) * (match[2]!.toLowerCase() === "h" ? 60 : 1);
  return minutes >= 1 && minutes <= TICKET_COMMAND_LIMITS.maxCloseMinutes ? minutes : null;
}

/** Purpose: normalize an admin-supplied trigger, adding the `!` if it was left off. */
export function normalizeTrigger(value: string): string {
  const text = String(value ?? "").trim().toLowerCase();
  const trigger = parseTrigger(text.startsWith("!") ? text : `!${text}`);
  if (!trigger) {
    throw new TicketConfigError(
      `A trigger is \`!\` followed by up to ${TICKET_COMMAND_LIMITS.trigger - 1} letters, numbers, hyphens or underscores, with no spaces.`,
    );
  }
  return trigger;
}

/** Purpose: name the supported placeholder a written one refers to. */
function canonical(name: string): string {
  return ALIASES[name.toLowerCase()] ?? name;
}

/** Purpose: require the clan values a template refers to, known placeholders and a sendable length. */
export function validateCommandContent(input: {
  response: string;
  clanName: string | null;
  clanLink: string | null;
  closes: boolean;
  /** The welcome template takes its clan values from the tracked clan, not from the command. */
  welcomeTemplate?: boolean;
}): { response: string; clanName: string | null; clanLink: string | null } {
  const response = requireText(input.response, "Response", TICKET_COMMAND_LIMITS.response);
  const clanName = optionalText(input.clanName, "Clan name", TICKET_COMMAND_LIMITS.clanName);
  const clanLink = validateClanLink(input.clanLink);
  const used = [...response.matchAll(PLACEHOLDER_PATTERN)].map((match) => canonical(match[1]!));
  const unknown = used.filter((name) => !Object.hasOwn(WIDTHS, name));
  if (unknown.length > 0) {
    throw new TicketConfigError(
      `Response uses unknown placeholder(s) ${[...new Set(unknown)].map((name) => `{${name}}`).join(", ")}. Supported: ${Object.keys(
        WIDTHS,
      )
        .map((name) => `{${name}}`)
        .join(", ")}.`,
    );
  }
  if (used.includes("close_time") && !input.closes) {
    throw new TicketConfigError("{close_time} only works in a delayed-close command.");
  }
  if (used.includes("mail_channel") && !input.welcomeTemplate) {
    throw new TicketConfigError(
      `{mail_channel} only works in the welcome template: \`/ticket command set trigger:${WELCOME_TEMPLATE_TRIGGER.slice(1)}\`.`,
    );
  }
  if (!input.welcomeTemplate) {
    if (used.includes("clan_name") && !clanName) throw new TicketConfigError("This response needs a clan name.");
    if (used.includes("clan_link") && !clanLink) throw new TicketConfigError("This response needs a clan link.");
  }
  const longest = response.replace(PLACEHOLDER_PATTERN, (_match, name: string) => "x".repeat(WIDTHS[canonical(name)]!));
  if (longest.length > TICKET_COMMAND_LIMITS.response) {
    throw new TicketConfigError(
      `Response can exceed Discord's ${TICKET_COMMAND_LIMITS.response}-character limit once placeholders are filled in. Shorten it.`,
    );
  }
  return { response, clanName, clanLink };
}

/** Purpose: accept only an absolute https link that cannot break out of a Markdown link. */
function validateClanLink(value: string | null): string | null {
  const text = optionalText(value, "Clan link", TICKET_COMMAND_LIMITS.clanLink);
  if (!text) return null;
  if (!/^https:\/\/[^\s()<>[\]]+$/i.test(text)) {
    throw new TicketConfigError("Clan link must be a complete https:// link without spaces or brackets.");
  }
  return text;
}

/** Purpose: fill a validated template for one ticket. */
export function renderCommandResponse(
  command: { response: string; clanName: string | null; clanLink: string | null },
  ticket: { openerUserId: string; openerUsername: string; number: number; typeLabel: string },
  closeAt: Date | null,
  mailChannelId: string | null = null,
): string {
  const values: Record<string, string> = {
    user: `<@${ticket.openerUserId}>`,
    username: escapeMarkdown(ticket.openerUsername),
    number: String(ticket.number),
    type: ticket.typeLabel,
    clan_name: escapeMarkdown(command.clanName ?? ""),
    clan_link: command.clanLink ?? "",
    mail_channel: mailChannelId ? `<#${mailChannelId}>` : "",
    close_time: closeAt ? `<t:${Math.floor(closeAt.getTime() / 1000)}:R>` : "",
  };
  // One pass, so a value containing braces is never expanded again.
  return command.response
    .replace(PLACEHOLDER_PATTERN, (match, name: string) => values[canonical(name)] ?? match)
    .slice(0, TICKET_COMMAND_LIMITS.response);
}
