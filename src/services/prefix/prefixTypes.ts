/** Purpose: shared shapes for `!` prefix command handling and its audit trail. */
import type { GuildMember } from "discord.js";

export type PrefixFamily = "layout" | "clan" | "welcome" | "help" | "ticket";

export type PrefixAuditOutcome = "success" | "denied" | "failure" | "partial";

/**
 * One recognized prefix command attempt. Deliberately carries no message body, rendered template, ticket
 * opener or link: only who ran which recognized trigger where, and how it ended.
 */
export type PrefixAuditEvent = {
  guildId: string;
  channelId: string;
  actorId: string;
  family: PrefixFamily;
  trigger: string;
  outcome: PrefixAuditOutcome;
  reason: string;
  /** Set when the command ran inside a native ticket: the log then omits the channel and trigger. */
  ticketContext?: boolean;
};

export type PrefixAuditSink = (event: PrefixAuditEvent) => Promise<void> | void;

/** Purpose: what the prefix router lets the ticket shortcut handler do on its behalf. */
export type TicketShortcutHooks = {
  audit?: PrefixAuditSink;
  /** Central `prefix:ticket` policy for the invoking member; absent means no extra restriction. */
  authorize?: (member: GuildMember) => Promise<boolean>;
};
