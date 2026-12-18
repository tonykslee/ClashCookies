/**
 * Purpose: sole writer of guild-configured ticket shortcuts, and the handler that runs one when it is
 * typed in a ticket. Scheduling a closure is delegated to the lifecycle service, which owns ticket state.
 */
import type { Ticket, TicketCommand } from "@prisma/client";
import { PermissionFlagsBits, type Guild, type GuildMember, type Message, type TextChannel } from "discord.js";
import type { PrefixAuditEvent, TicketShortcutHooks } from "../prefix/prefixTypes";
import { dozzleLog } from "../../helper/dozzleLogger";
import { prisma } from "../../prisma";
import { ticketLifecycleService, type TicketLifecycleService } from "./TicketLifecycleService";
import { isTicketOpeningEnabled } from "./ticketAvailability";
import { buildCancelCloseRow, buildDeleteNowConfirmRow } from "./ticketChannel";
import { describeTicketError } from "./ticketErrorLog";
import {
  DEFAULT_CLOSE_RESPONSE,
  TICKET_COMMAND_LIMITS,
  WELCOME_TEMPLATE_TRIGGER,
  isWelcomeTemplate,
  usesMailChannel,
  isReservedTrigger,
  normalizeTrigger,
  parseCloseDuration,
  parseInvocation,
  renderCommandResponse,
  validateCommandContent,
} from "./ticketCommandTemplate";
import { requireGuildRoles } from "./ticketDiscordChecks";
import { TicketConfigError, normalizeTicketKey } from "./ticketValidation";

/** The one shortcut spelling that accepts a duration override. */
export const DURATION_OVERRIDE_TRIGGER = "!ct";

export type TicketCommandDb = Pick<typeof prisma, "ticketCommand" | "ticket" | "ticketType">;

/** Fields left `undefined` are unchanged; `null` clears. */
export type TicketCommandPatch = {
  action?: "reply" | "delayed-close";
  closeAfterMinutes?: number;
  response?: string;
  clanName?: string | null;
  clanLink?: string | null;
  roleIds?: string[];
  typeKeys?: string[];
};

export type TicketImmediateDeleteAuthorizationRequest = {
  guild: Guild;
  ticketId: string;
  userId: string;
  channelId: string;
  revision: number;
  softCloseStamp: number;
  commandRevision: number;
  authorize?: TicketShortcutHooks["authorize"];
};

export class TicketCommandService {
  /** Purpose: initialize with injectable persistence, lifecycle owner and environment. */
  constructor(
    private readonly db: TicketCommandDb = prisma,
    private readonly lifecycle: TicketLifecycleService = ticketLifecycleService,
    private readonly env: NodeJS.ProcessEnv = process.env,
  ) {}

  /** Purpose: list a guild's shortcuts alphabetically. */
  async list(guildId: string): Promise<TicketCommand[]> {
    return this.db.ticketCommand.findMany({ where: { guildId }, orderBy: { trigger: "asc" } });
  }

  /** Purpose: look up one shortcut for editing. */
  async find(guildId: string, trigger: string): Promise<TicketCommand | null> {
    return this.db.ticketCommand.findUnique({
      where: { guildId_trigger: { guildId, trigger: normalizeTrigger(trigger) } },
    });
  }

  /** Purpose: create a shortcut or change only the supplied fields of an existing one. */
  async save(guild: Guild, rawTrigger: string, patch: TicketCommandPatch): Promise<TicketCommand> {
    const trigger = normalizeTrigger(rawTrigger);
    const current = await this.find(guild.id, trigger);
    if (!current && isReservedTrigger(trigger)) {
      throw new TicketConfigError(`\`${trigger}\` is a built-in \`!\` command and cannot be a ticket command.`);
    }
    // `{mail_channel}` is what makes a command the welcome template; see isWelcomeTemplate.
    const isWelcome =
      trigger === WELCOME_TEMPLATE_TRIGGER && usesMailChannel(patch.response ?? current?.response ?? "");
    if (trigger === WELCOME_TEMPLATE_TRIGGER && current) {
      if (isWelcome && !isWelcomeTemplate(current)) {
        throw new TicketConfigError(
          `A runnable ticket command named \`${trigger}\` already exists. Remove or rename it before using this name for the welcome template.`,
        );
      }
      if (!isWelcome && isWelcomeTemplate(current)) {
        throw new TicketConfigError(
          `\`${trigger}\` is the welcome template and must keep \`{mail_channel}\`. Remove it first to use the name for a runnable command.`,
        );
      }
    }
    if (isWelcome) {
      if (patch.action === "delayed-close" || patch.closeAfterMinutes !== undefined) {
        throw new TicketConfigError("The welcome template cannot close tickets.");
      }
      if (patch.clanName || patch.clanLink || patch.roleIds?.length) {
        throw new TicketConfigError(
          "The welcome template takes its clan name, link and mail channel from the tracked clan, and its access from `/permission` (`!welcome commands`) and the ticket's staff roles. Leave `clan-name`, `clan-link` and `roles` out.",
        );
      }
    }
    if (!current && (await this.db.ticketCommand.count({ where: { guildId: guild.id } })) >= TICKET_COMMAND_LIMITS.perGuild) {
      throw new TicketConfigError(`A server supports at most ${TICKET_COMMAND_LIMITS.perGuild} ticket commands.`);
    }

    let closeAfterMinutes = current?.closeAfterMinutes ?? null;
    if (patch.action === "reply") {
      if (patch.closeAfterMinutes !== undefined) {
        throw new TicketConfigError("Only a delayed-close command has a closing delay.");
      }
      closeAfterMinutes = null;
    } else if (patch.action === "delayed-close") {
      closeAfterMinutes = patch.closeAfterMinutes ?? closeAfterMinutes ?? TICKET_COMMAND_LIMITS.defaultCloseMinutes;
    } else if (patch.closeAfterMinutes !== undefined) {
      closeAfterMinutes = patch.closeAfterMinutes;
    }
    if (
      closeAfterMinutes !== null &&
      (!Number.isInteger(closeAfterMinutes) ||
        closeAfterMinutes < 1 ||
        closeAfterMinutes > TICKET_COMMAND_LIMITS.maxCloseMinutes)
    ) {
      throw new TicketConfigError(`Closing delay must be from 1 to ${TICKET_COMMAND_LIMITS.maxCloseMinutes} minutes.`);
    }

    const response =
      patch.response ?? current?.response ?? (closeAfterMinutes !== null ? DEFAULT_CLOSE_RESPONSE : null);
    if (response === null) {
      throw new TicketConfigError(
        `Write the response first: run \`/ticket command set trigger:${trigger}\` with no other options.`,
      );
    }
    const content = validateCommandContent({
      response,
      clanName: patch.clanName !== undefined ? patch.clanName : (current?.clanName ?? null),
      clanLink: patch.clanLink !== undefined ? patch.clanLink : (current?.clanLink ?? null),
      closes: closeAfterMinutes !== null,
      welcomeTemplate: isWelcome,
    });

    if (patch.roleIds?.length) await requireGuildRoles(guild, patch.roleIds, "Command roles");
    const data = {
      ...content,
      closeAfterMinutes,
      roleIds: patch.roleIds ?? current?.roleIds ?? [],
      typeIds: patch.typeKeys ? await this.resolveTypeIds(guild.id, patch.typeKeys) : (current?.typeIds ?? []),
    };
    return this.db.ticketCommand.upsert({
      where: { guildId_trigger: { guildId: guild.id, trigger } },
      create: { guildId: guild.id, trigger, ...data },
      update: data,
    });
  }

  /** Purpose: delete a shortcut. Closures it already scheduled are unaffected. */
  async remove(guildId: string, rawTrigger: string): Promise<string> {
    const trigger = normalizeTrigger(rawTrigger);
    const removed = await this.db.ticketCommand.deleteMany({ where: { guildId, trigger } });
    if (removed.count === 0) throw new TicketConfigError(`No ticket command \`${trigger}\` exists in this server.`);
    return trigger;
  }

  /** Purpose: re-read current `!ct` configuration and apply the same role/type/policy rules at confirmation. */
  async authorizeImmediateDelete(input: TicketImmediateDeleteAuthorizationRequest): Promise<Ticket> {
    if (!isTicketOpeningEnabled(this.env)) throw new TicketConfigError("Ticket closing is not available yet.");
    const ticket = await this.db.ticket.findFirst({ where: { id: input.ticketId, guildId: input.guild.id } });
    if (!ticket || ticket.channelId !== input.channelId) throw new TicketConfigError("This deletion confirmation is out of date.");
    if (ticket.status !== "OPEN" && ticket.status !== "SOFT_CLOSED") {
      throw new TicketConfigError("This deletion confirmation is out of date.");
    }
    if (ticket.updatedAt.getTime() !== input.revision) throw new TicketConfigError("This deletion confirmation is out of date.");
    if (ticket.status === "OPEN" ? input.softCloseStamp !== 0 : ticket.softClosedAt?.getTime() !== input.softCloseStamp) {
      throw new TicketConfigError("This deletion confirmation is out of date.");
    }

    const command = await this.find(input.guild.id, DURATION_OVERRIDE_TRIGGER);
    if (!command || command.closeAfterMinutes === null || isWelcomeTemplate(command)) {
      throw new TicketConfigError("The `!ct` shortcut was removed or changed. Nothing was deleted.");
    }
    if (command.updatedAt.getTime() !== input.commandRevision) {
      throw new TicketConfigError("The `!ct` shortcut changed after this confirmation was posted. Nothing was deleted.");
    }
    if (command.typeIds.length > 0 && !command.typeIds.includes(ticket.typeId)) {
      throw new TicketConfigError("The `!ct` shortcut is no longer allowed for this ticket type. Nothing was deleted.");
    }
    const refusal = await this.refusal(input.guild, input.userId, ticket, command, input.authorize);
    if (refusal) {
      throw new TicketConfigError(refusal === "policy"
        ? "You no longer have permission to use ticket shortcuts. Nothing was deleted."
        : "You no longer have permission to use `!ct` in this ticket. Nothing was deleted.");
    }
    return ticket;
  }

  /**
   * Purpose: run a shortcut typed in an open ticket. Anything else, including an unauthorized use, is
   * ignored without a reply. Returns whether the message named a configured shortcut for this ticket, so
   * the prefix router knows whether to try its built-in commands.
   */
  async handleMessage(message: Message, hooks: TicketShortcutHooks = {}): Promise<boolean> {
    if (!isTicketOpeningEnabled(this.env)) return false;
    const guild = message.guild;
    if (!guild || message.author.bot || message.webhookId) return false;
    const invocation = parseInvocation(message.content);
    if (!invocation) return false;
    const { trigger, args } = invocation;
    const ticket = await this.db.ticket.findUnique({ where: { channelId: message.channelId } });
    if (!ticket || ticket.guildId !== guild.id || (ticket.status !== "OPEN" && ticket.status !== "SOFT_CLOSED")) return false;
    const command = await this.db.ticketCommand.findUnique({
      where: { guildId_trigger: { guildId: guild.id, trigger } },
    });
    if (!command || isWelcomeTemplate(command)) return false;
    // Only `!ct` takes a duration; every other shortcut with trailing text is not a shortcut, as before.
    if (args.length > 0 && !(trigger === DURATION_OVERRIDE_TRIGGER && command.closeAfterMinutes !== null)) return false;
    // A soft-closed ticket takes only the delayed-close command (`!ct`); plain replies stay off until it is reopened.
    if (ticket.status === "SOFT_CLOSED" && command.closeAfterMinutes === null) return false;

    const channel = message.channel as TextChannel;
    // An audit problem must never repeat or undo what the command already did.
    const audit = async (outcome: PrefixAuditEvent["outcome"], reason: string) => {
      try {
        await hooks.audit?.({
          guildId: guild.id,
          channelId: message.channelId,
          actorId: message.author.id,
          family: "ticket",
          trigger,
          outcome,
          reason,
          ticketContext: true,
        });
      } catch {
        // contained
      }
    };
    if (command.typeIds.length > 0 && !command.typeIds.includes(ticket.typeId)) {
      await audit("denied", "type_not_allowed");
      return true;
    }
    try {
      const refusal = await this.refusal(guild, message.author.id, ticket, command, hooks.authorize);
      if (refusal) {
        dozzleLog.info(
          `[ticket] event=command_denied ticket=${ticket.id} trigger=${trigger} actor=${message.author.id}`,
        );
        await audit("denied", refusal);
        return true;
      }
      // Validated only after authorization, so unauthorized users get no reply at all.
      let delayMinutes: number | undefined;
      if (args.length > 0) {
        if (trigger === DURATION_OVERRIDE_TRIGGER && args.length === 1 && args[0]!.toLowerCase() === "now") {
          await channel.send({
            content: `Delete ticket #${ticket.number}? A transcript is saved and this channel is then permanently deleted. Attachments, images and links are not kept.`,
            components: [buildDeleteNowConfirmRow(
              ticket.id,
              ticket.updatedAt.getTime(),
              ticket.status === "SOFT_CLOSED" ? ticket.softClosedAt?.getTime() ?? 0 : 0,
              command.updatedAt.getTime(),
              message.author.id,
            )],
            allowedMentions: { parse: [] },
          });
          await audit("success", "immediate_delete_confirmation");
          return true;
        }
        const parsed = args.length === 1 ? parseCloseDuration(args[0]!) : null;
        if (parsed === null) {
          await audit("failure", "invalid_duration");
          await channel.send({
            content: `Usage: \`${trigger}\` or \`${trigger} <number>m|h\`, e.g. \`${trigger} 30m\` or \`${trigger} 2h\` (1 minute to 7 days). Nothing was scheduled.`,
            allowedMentions: { parse: [] },
          });
          return true;
        }
        delayMinutes = parsed;
      }
      await this.run(guild, channel, message.author.id, ticket, command, delayMinutes);
      await audit("success", "ok");
    } catch (error) {
      if (!(error instanceof TicketConfigError)) {
        await audit("failure", "error");
        throw error;
      }
      await audit("failure", "config_error");
      await channel.send({ content: error.message, allowedMentions: { parse: [] } });
    }
    return true;
  }

  /**
   * Purpose: tell which shortcuts a member could run in an open ticket, for `!help`. Mirrors the checks
   * `handleMessage` makes, without running anything.
   */
  async listAvailable(guild: Guild, userId: string, ticket: Ticket): Promise<TicketCommand[]> {
    return (await this.listForHelp(guild, userId, ticket)).filter((entry) => entry.allowed).map((entry) => entry.command);
  }

  /** Purpose: expose only ticket-applicable shortcut triggers and the same per-command role decision for safe help output. */
  async listForHelp(guild: Guild, userId: string, ticket: Ticket): Promise<Array<{ command: TicketCommand; allowed: boolean }>> {
    const commands = await this.db.ticketCommand.findMany({ where: { guildId: guild.id }, orderBy: { trigger: "asc" } });
    const eligible = commands.filter(
      (command) =>
        !isWelcomeTemplate(command) &&
        (ticket.status !== "SOFT_CLOSED" || command.closeAfterMinutes !== null) &&
        !isReservedTrigger(command.trigger) &&
        (command.typeIds.length === 0 || command.typeIds.includes(ticket.typeId)),
    );
    if (eligible.length === 0) return [];
    const member = await guild.members.fetch({ user: userId, force: true }).catch(() => null);
    if (!member) return [];
    return eligible.map((command) => ({ command, allowed: this.rolesAllow(member, ticket, command) }));
  }

  /** Purpose: the command's role restriction against the member's current roles. */
  private rolesAllow(member: GuildMember, ticket: Ticket, command: TicketCommand): boolean {
    if (member.permissions.has(PermissionFlagsBits.Administrator)) return true;
    const holds = (roleIds: string[]) => roleIds.some((roleId) => member.roles.cache.has(roleId));
    if (command.closeAfterMinutes !== null && !holds(ticket.staffRoleIds)) return false;
    return holds(command.roleIds.length > 0 ? command.roleIds : ticket.staffRoleIds);
  }

  /**
   * Purpose: why this member may not run the command, or null when they may. A command that closes
   * tickets additionally requires the ticket's staff, whatever roles it lists. The central `prefix:ticket`
   * policy can only narrow this: it never grants what the command's own roles do not.
   */
  private async refusal(
    guild: Guild,
    userId: string,
    ticket: Ticket,
    command: TicketCommand,
    authorize?: TicketShortcutHooks["authorize"],
  ): Promise<string | null> {
    const member = await guild.members.fetch({ user: userId, force: true }).catch(() => null);
    if (!member) return "member_unavailable";
    if (!this.rolesAllow(member, ticket, command)) return "not_allowed";
    if (authorize && !(await authorize(member))) return "policy";
    return null;
  }

  /** Purpose: post the response, scheduling closure first when the command closes. */
  private async run(
    guild: Guild,
    channel: TextChannel,
    userId: string,
    ticket: Ticket,
    command: TicketCommand,
    delayOverride?: number,
  ): Promise<void> {
    // Only the opener can be pinged, whatever the template contains.
    const allowedMentions = { parse: [], users: [ticket.openerUserId] };
    if (command.closeAfterMinutes === null) {
      await channel.send({ content: renderCommandResponse(command, ticket, null), allowedMentions });
      return;
    }
    const { closeAt, alreadyScheduled } = await this.lifecycle.scheduleClose({
      guild,
      ticketId: ticket.id,
      userId,
      channelId: channel.id,
      delayMinutes: delayOverride ?? command.closeAfterMinutes,
    });
    const components = [buildCancelCloseRow(ticket.id, closeAt)];
    const when = Math.floor(closeAt.getTime() / 1000);
    let notice: Message;
    try {
      notice = await channel.send(
        alreadyScheduled
          ? {
              content: `This ticket is already scheduled to close <t:${when}:R>. The time has not changed.`,
              components,
              allowedMentions: { parse: [] },
            }
          : { content: renderCommandResponse(command, ticket, closeAt), components, allowedMentions },
      );
    } catch (error) {
      // A closure nobody was told about, with no way to cancel it, is worse than none.
      dozzleLog.warn(`[ticket] event=close_notice_failed ticket=${ticket.id} ${describeTicketError(error)}`);
      const dropped = !alreadyScheduled && (await this.lifecycle.discardUnannouncedClose(ticket.id, closeAt));
      throw new TicketConfigError(
        dropped
          ? "The closing notice could not be posted, so nothing was scheduled."
          : "The closing notice could not be posted.",
      );
    }
    // Only now may the sweep act on the deadline. A crash before this drops the schedule instead.
    await this.lifecycle.confirmCloseNotice(ticket.id, closeAt, notice.id);
  }

  /** Purpose: turn type keys into stable type ids, rejecting unknown ones. */
  private async resolveTypeIds(guildId: string, keys: string[]): Promise<string[]> {
    const types = await this.db.ticketType.findMany({ where: { guildId } });
    return keys.map((key) => {
      const normalized = normalizeTicketKey(key, "Type key");
      const type = types.find((candidate) => candidate.key === normalized);
      if (!type) throw new TicketConfigError(`No ticket type \`${normalized}\` exists in this server.`);
      return type.id;
    });
  }
}

export const ticketCommandService = new TicketCommandService();
