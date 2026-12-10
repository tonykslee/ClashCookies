/**
 * Purpose: sole owner of ticket state: numbering, opening, provisioning, claiming and recovery.
 * PostgreSQL records intent before each Discord create, so an interrupted ticket is resumed or
 * reconciled rather than created twice.
 */
import { randomUUID } from "node:crypto";
import type { Prisma, Ticket, TicketType } from "@prisma/client";
import {
  ChannelType,
  PermissionFlagsBits,
  type Client,
  type Guild,
  type Message,
  type Role,
  type TextChannel,
} from "discord.js";
import { dozzleLog } from "../../helper/dozzleLogger";
import { formatError } from "../../helper/formatError";
import { prisma } from "../../prisma";
import { isTicketOpeningEnabled } from "./ticketAvailability";
import {
  buildOpeningPayload,
  buildTicketOverwrites,
  findTicketChannelProblems,
  isOpeningMessage,
  renderTicketChannelName,
  ticketChannelTopic,
} from "./ticketChannel";
import {
  requireRestrictedTranscriptChannel,
  requireTicketBotPermissions,
  requireTicketTypeTargets,
} from "./ticketDiscordChecks";
import { TicketConfigError } from "./ticketValidation";

const WORK_CLAIM_TTL_MS = 2 * 60 * 1000;
/** How long an unconfirmed create may still take effect before its absence is trusted. */
const CREATE_SETTLE_MS = 5 * 60 * 1000;
const RECOVERY_INTERVAL_MS = 5 * 60 * 1000;
const RECOVERY_BATCH_SIZE = 10;
/** Background retries stop here; the opener asking again still retries. */
const RECOVERY_MAX_ATTEMPTS = 5;
const HISTORY_PAGE_SIZE = 100;
const HISTORY_MAX_PAGES = 20;
const NUMBER_ATTEMPTS = 5;
const DISCORD_UNKNOWN_CHANNEL = 10003;
const DISCORD_UNKNOWN_MEMBER = 10007;

const OPENING_DISABLED_TEXT = "Ticket opening is not available yet. No ticket was created.";
const STALE_PANEL_TEXT = "This ticket panel is out of date. Use the current panel. No ticket was created.";
const UNAVAILABLE_TYPE_TEXT = "That ticket type is not available. No ticket was created.";
const MISCONFIGURED_TEXT = "This ticket type is not set up correctly right now. Please ask a server admin to check it.";
const STALE_CLAIM_TEXT = "This button is no longer valid for this ticket.";

export type TicketLifecycleDb = Pick<
  typeof prisma,
  "ticket" | "ticketPanel" | "ticketType" | "ticketGuildConfig" | "$transaction"
>;

export type TicketOpenRequest = {
  guild: Guild;
  panelId: string;
  typeId: string;
  /** The message and channel the selection was made on. */
  messageId: string;
  channelId: string;
  opener: { id: string; username: string; displayName: string; bot: boolean };
};

export type TicketOpenResult = {
  /** `pending` means the ticket is reserved but Discord has not confirmed every step yet. */
  outcome: "opened" | "existing" | "pending";
  number: number;
  channelId: string | null;
};

export type TicketClaimResult = {
  outcome: "claimed" | "already_yours" | "taken";
  ticket: Ticket;
};

type ProvisionResult = { state: "open" | "pending"; ticket: Ticket };

/** Purpose: keep a claimed worker's writes conditional on still holding the claim. */
type Hold = (data: Prisma.TicketUncheckedUpdateManyInput) => Promise<void>;

/** Purpose: signal that another worker took over, so this one must stop writing. */
class SupersededError extends Error {}

/** Purpose: read a Discord REST error code from an unknown failure. */
function discordErrorCode(error: unknown): number | null {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "number" ? code : null;
}

/** Purpose: tell a definite refusal, where nothing was created, from an unknown outcome. */
function wasRefused(error: unknown): boolean {
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === "number" && status >= 400 && status < 500 && status !== 429;
}

/** Purpose: detect a unique-constraint violation without depending on error class identity. */
function isUniqueViolation(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === "P2002";
}

/** Purpose: whether this type's pings only work if the bot may mention everyone. */
function needsMentionEveryone(type: TicketType, roles: ReadonlyMap<string, Role>): boolean {
  return type.mentionHere || type.mentionRoleIds.some((roleId) => roles.get(roleId)?.mentionable === false);
}

export class TicketLifecycleService {
  private recoveryTimer: NodeJS.Timeout | null = null;
  private recovering = false;

  /** Purpose: initialize with injectable persistence, environment and clock. */
  constructor(
    private readonly db: TicketLifecycleDb = prisma,
    private readonly env: NodeJS.ProcessEnv = process.env,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /**
   * Purpose: open a ticket for one panel selection, or point the member at the one they already have.
   * Every call re-verifies the panel, type and permissions against current state.
   */
  async open(request: TicketOpenRequest): Promise<TicketOpenResult> {
    const { guild, opener } = request;
    if (!isTicketOpeningEnabled(this.env)) throw new TicketConfigError(OPENING_DISABLED_TEXT);
    if (opener.bot) throw new TicketConfigError("Bots cannot open tickets.");

    const panel = await this.db.ticketPanel.findFirst({ where: { id: request.panelId, guildId: guild.id } });
    if (!panel || panel.messageId !== request.messageId || panel.messageChannelId !== request.channelId) {
      throw new TicketConfigError(STALE_PANEL_TEXT);
    }
    const type = await this.db.ticketType.findFirst({
      where: { id: request.typeId, guildId: guild.id, panelId: panel.id },
    });
    if (!type || !type.enabled || !type.openingBody) throw new TicketConfigError(UNAVAILABLE_TYPE_TEXT);

    const openKey = `${guild.id}:${type.id}:${opener.id}`;
    const existing = await this.db.ticket.findUnique({ where: { openKey } });
    if (existing) {
      const resumed = await this.resumeExisting(guild, existing);
      if (resumed) return resumed;
    }

    await this.requireReadyToOpen(guild, type);
    const { ticket, created } = await this.reserve(guild.id, type, openKey, opener);
    if (!created) {
      const resumed = await this.resumeExisting(guild, ticket);
      if (resumed) return resumed;
      throw new TicketConfigError("Your previous ticket channel was removed. Select the ticket type again.");
    }
    dozzleLog.info(
      `[ticket] event=reserved ticket=${ticket.id} number=${ticket.number} guild=${guild.id} type=${type.key} opener=${opener.id}`,
    );
    const result = await this.provision(guild, ticket);
    return {
      outcome: result.state === "open" ? "opened" : "pending",
      number: result.ticket.number,
      channelId: result.ticket.channelId,
    };
  }

  /** Purpose: give an open ticket to the first authorized staff member who asks. */
  async claim(input: {
    guild: Guild;
    ticketId: string;
    userId: string;
    messageId: string;
    channelId: string;
  }): Promise<TicketClaimResult> {
    const { guild, userId } = input;
    if (!isTicketOpeningEnabled(this.env)) throw new TicketConfigError("Ticket claiming is not available yet.");
    const ticket = await this.db.ticket.findFirst({ where: { id: input.ticketId, guildId: guild.id } });
    if (!ticket || ticket.channelId !== input.channelId || ticket.openingMessageId !== input.messageId) {
      throw new TicketConfigError(STALE_CLAIM_TEXT);
    }
    if (ticket.status !== "OPEN") throw new TicketConfigError("This ticket is not open.");

    // Fetched fresh so a recently removed staff role no longer counts.
    const member = await guild.members.fetch({ user: userId, force: true }).catch(() => null);
    if (!member) throw new TicketConfigError("Could not verify your roles. Try again.");
    const authorized =
      member.permissions.has(PermissionFlagsBits.Administrator) ||
      ticket.staffRoleIds.some((roleId) => member.roles.cache.has(roleId));
    if (!authorized) throw new TicketConfigError("Only this ticket's staff can claim it.");

    const claimedAt = this.now();
    const won = await this.db.ticket.updateMany({
      where: { id: ticket.id, status: "OPEN", claimedByUserId: null },
      data: { claimedByUserId: userId, claimedAt },
    });
    if (won.count > 0) {
      dozzleLog.info(`[ticket] event=claimed ticket=${ticket.id} guild=${guild.id} actor=${userId}`);
      return { outcome: "claimed", ticket: { ...ticket, claimedByUserId: userId, claimedAt } };
    }
    const current = await this.db.ticket.findFirst({ where: { id: ticket.id, guildId: guild.id } });
    if (!current?.claimedByUserId) throw new TicketConfigError("This ticket is not open.");
    return { outcome: current.claimedByUserId === userId ? "already_yours" : "taken", ticket: current };
  }

  /** Purpose: resume a bounded batch of interrupted tickets, for startup and the periodic sweep. */
  async recoverPending(client: Client): Promise<void> {
    if (!isTicketOpeningEnabled(this.env) || this.recovering) return;
    this.recovering = true;
    try {
      const stale = new Date(this.now().getTime() - WORK_CLAIM_TTL_MS);
      const pending = await this.db.ticket.findMany({
        where: {
          status: "PROVISIONING",
          attemptCount: { lt: RECOVERY_MAX_ATTEMPTS },
          OR: [{ workClaimToken: null }, { workClaimedAt: { lt: stale } }],
        },
        orderBy: { updatedAt: "asc" },
        take: RECOVERY_BATCH_SIZE,
      });
      for (const ticket of pending) {
        const guild = client.guilds.cache.get(ticket.guildId);
        if (!guild) continue;
        try {
          const result = await this.provision(guild, ticket);
          dozzleLog.info(`[ticket] event=recovery ticket=${ticket.id} state=${result.state}`);
        } catch (error) {
          dozzleLog.warn(`[ticket] event=recovery_failed ticket=${ticket.id} error=${formatError(error)}`);
        }
      }
    } finally {
      this.recovering = false;
    }
  }

  /** Purpose: run recovery once now and then on a slow interval. */
  startRecovery(client: Client): void {
    if (this.recoveryTimer) return;
    const run = () =>
      this.recoverPending(client).catch((error) =>
        dozzleLog.error(`[ticket] event=recovery_cycle_failed error=${formatError(error)}`),
      );
    this.recoveryTimer = setInterval(run, RECOVERY_INTERVAL_MS);
    void run();
  }

  /**
   * Purpose: answer a repeat request. Returns null when the ticket's channel was deleted, after
   * releasing the member to open a new one.
   */
  private async resumeExisting(guild: Guild, ticket: Ticket): Promise<TicketOpenResult | null> {
    if (ticket.channelId && (await this.isChannelDeleted(guild, ticket.channelId))) {
      await this.releaseDeleted(ticket);
      return null;
    }
    if (ticket.status !== "PROVISIONING") {
      return { outcome: "existing", number: ticket.number, channelId: ticket.channelId };
    }
    const result = await this.provision(guild, ticket);
    return {
      outcome: result.state === "open" ? "existing" : "pending",
      number: result.ticket.number,
      channelId: result.ticket.channelId,
    };
  }

  /** Purpose: verify current setup and bot permissions, without showing members the admin detail. */
  private async requireReadyToOpen(
    guild: Guild,
    type: TicketType,
    consequence = "No ticket was created.",
  ): Promise<void> {
    try {
      const config = await this.db.ticketGuildConfig.findUnique({ where: { guildId: guild.id } });
      if (!config) throw new TicketConfigError("Ticket setup is missing.");
      await requireRestrictedTranscriptChannel(guild, config.transcriptChannelId, config.transcriptViewerRoleIds);
      await requireTicketBotPermissions(guild, {
        mentionsEveryone: needsMentionEveryone(type, await guild.roles.fetch()),
      });
      await requireTicketTypeTargets(guild, type);
    } catch (error) {
      if (!(error instanceof TicketConfigError)) throw error;
      dozzleLog.warn(`[ticket] event=open_blocked guild=${guild.id} type=${type.key} reason=${error.message}`);
      throw new TicketConfigError(`${MISCONFIGURED_TEXT} ${consequence}`);
    }
  }

  /**
   * Purpose: allocate the next number and create the ticket row in one transaction. The unique open
   * key makes concurrent requests from one member converge on a single ticket.
   */
  private async reserve(
    guildId: string,
    type: TicketType,
    openKey: string,
    opener: TicketOpenRequest["opener"],
  ): Promise<{ ticket: Ticket; created: boolean }> {
    for (let attempt = 0; attempt < NUMBER_ATTEMPTS; attempt += 1) {
      try {
        const ticket = await this.db.$transaction(async (tx) => {
          const config = await tx.ticketGuildConfig.update({
            where: { guildId },
            data: { nextNumber: { increment: 1 } },
          });
          return tx.ticket.create({
            data: {
              guildId,
              number: config.nextNumber - 1,
              typeId: type.id,
              typeLabel: type.label,
              staffRoleIds: type.staffRoleIds,
              openerUserId: opener.id,
              openerUsername: opener.username,
              openerDisplayName: opener.displayName,
              openKey,
            },
          });
        });
        return { ticket, created: true };
      } catch (error) {
        if (!isUniqueViolation(error)) throw error;
        const existing = await this.db.ticket.findUnique({ where: { openKey } });
        if (existing) return { ticket: existing, created: false };
        // The number is already used (setup changed the counter mid-flight), so move past it.
        const latest = await this.db.ticket.findFirst({ where: { guildId }, orderBy: { number: "desc" } });
        if (latest) {
          await this.db.ticketGuildConfig.updateMany({
            where: { guildId, nextNumber: { lt: latest.number + 1 } },
            data: { nextNumber: latest.number + 1 },
          });
        }
      }
    }
    throw new TicketConfigError("Could not reserve a ticket number. Try again.");
  }

  /** Purpose: finish creating one ticket's channel and opening message under an exclusive work claim. */
  private async provision(guild: Guild, ticket: Ticket): Promise<ProvisionResult> {
    const token = randomUUID();
    const startedAt = this.now();
    const claimed = await this.db.ticket.updateMany({
      where: {
        id: ticket.id,
        status: "PROVISIONING",
        OR: [
          { workClaimToken: null },
          { workClaimedAt: { lt: new Date(startedAt.getTime() - WORK_CLAIM_TTL_MS) } },
        ],
      },
      data: { workClaimToken: token, workClaimedAt: startedAt },
    });
    if (claimed.count === 0) {
      const current = await this.requireTicket(ticket.id);
      return { state: current.status === "OPEN" ? "open" : "pending", ticket: current };
    }

    const hold: Hold = async (data) => {
      const held = await this.db.ticket.updateMany({
        where: { id: ticket.id, status: "PROVISIONING", workClaimToken: token },
        data: { workClaimedAt: this.now(), ...data },
      });
      if (held.count === 0) throw new SupersededError();
    };

    try {
      const current = await this.requireTicket(ticket.id);
      const type = await this.db.ticketType.findFirst({ where: { id: current.typeId, guildId: guild.id } });
      if (!type) throw new TicketConfigError(MISCONFIGURED_TEXT);
      if (!current.channelId) await this.ensureChannel(guild, current, type, hold);
      const reserved = await this.requireTicket(ticket.id);
      if (reserved.channelId) {
        // New, recovered and previously recorded channels are all checked against Discord's current state.
        const channel = await this.requireChannel(guild, reserved);
        await this.requireSafeChannel(guild, reserved, channel);
        await this.ensureOpeningMessage(guild, reserved, type, channel, hold);
      }
      const after = await this.requireTicket(ticket.id);
      return { state: after.status === "OPEN" ? "open" : "pending", ticket: after };
    } catch (error) {
      if (error instanceof SupersededError) {
        return { state: "pending", ticket: await this.requireTicket(ticket.id) };
      }
      await this.db.ticket.updateMany({
        where: { id: ticket.id, status: "PROVISIONING", workClaimToken: token },
        data: { attemptCount: { increment: 1 }, lastErrorCode: String(discordErrorCode(error) ?? "check_failed") },
      });
      dozzleLog.warn(
        `[ticket] event=provision_failed ticket=${ticket.id} guild=${guild.id} error=${formatError(error)}`,
      );
      if (error instanceof TicketConfigError) throw error;
      throw new TicketConfigError("Your ticket could not be set up right now. Select the ticket type again shortly.");
    } finally {
      await this.db.ticket.updateMany({
        where: { id: ticket.id, workClaimToken: token },
        data: { workClaimToken: null, workClaimedAt: null },
      });
    }
  }

  /**
   * Purpose: record the ticket's channel, adopting or creating it. Records nothing while an earlier
   * unconfirmed create may still appear, so a second channel is never requested blindly.
   */
  private async ensureChannel(guild: Guild, ticket: Ticket, type: TicketType, hold: Hold): Promise<void> {
    if (ticket.channelRequestedAt) {
      const found = await this.findChannelsByTopic(guild, ticket.id);
      if (found.length > 1) {
        dozzleLog.warn(
          `[ticket] event=channel_ambiguous ticket=${ticket.id} channels=${found.map((channel) => channel.id).join(",")}`,
        );
        throw new TicketConfigError(
          `Ticket #${ticket.number} is on hold because more than one channel was created for it. Please ask a server admin to delete the extra channel.`,
        );
      }
      if (found[0]) {
        await hold({ channelId: found[0].id, channelRequestedAt: null });
        dozzleLog.info(`[ticket] event=channel_recovered ticket=${ticket.id} channel=${found[0].id}`);
        return;
      }
      if (this.now().getTime() - ticket.channelRequestedAt.getTime() < CREATE_SETTLE_MS) return;
    }

    // Setup may have changed since the ticket was reserved, so check it all again before creating.
    if (!type.enabled || !type.openingBody) {
      throw new TicketConfigError(
        `Ticket #${ticket.number} is on hold because its ticket type is currently disabled. No channel was created.`,
      );
    }

    try {
      await guild.members.fetch({ user: ticket.openerUserId, force: true });
    } catch (error) {
      if (discordErrorCode(error) !== DISCORD_UNKNOWN_MEMBER) throw error;
      await this.fail(ticket.id, "opener_left", hold);
      throw new TicketConfigError("The ticket opener is no longer in this server.");
    }

    // Access comes from the roles saved on the ticket, never from the type's current roles.
    const roles = await guild.roles.fetch();
    const staffRoleIds = ticket.staffRoleIds.filter((roleId) => roles.has(roleId));
    if (staffRoleIds.length === 0) {
      await this.fail(ticket.id, "staff_roles_missing", hold);
      throw new TicketConfigError(`${MISCONFIGURED_TEXT} No ticket was created.`);
    }
    const mentionRoleIds = type.mentionRoleIds.filter((roleId) => roles.has(roleId));
    const mentionsEveryone = needsMentionEveryone(type, roles);
    await this.requireReadyToOpen(
      guild,
      { ...type, staffRoleIds, mentionRoleIds },
      "Your ticket is on hold and no channel was created.",
    );
    const botUserId = guild.client.user?.id;
    if (!botUserId) throw new TicketConfigError(MISCONFIGURED_TEXT);

    await hold({ channelRequestedAt: this.now() });
    let channel: TextChannel;
    try {
      channel = await guild.channels.create({
        name: renderTicketChannelName(type.nameTemplate, {
          number: ticket.number,
          type: type.key,
          username: ticket.openerUsername,
        }),
        type: ChannelType.GuildText,
        parent: type.categoryId,
        topic: ticketChannelTopic(ticket.id),
        permissionOverwrites: buildTicketOverwrites({
          guildId: guild.id,
          openerUserId: ticket.openerUserId,
          staffRoleIds,
          botUserId,
          botMentionsEveryone: mentionsEveryone,
        }),
        reason: `Ticket #${ticket.number}`,
      });
    } catch (error) {
      if (!wasRefused(error)) {
        dozzleLog.warn(`[ticket] event=channel_unconfirmed ticket=${ticket.id} error=${formatError(error)}`);
        return;
      }
      dozzleLog.warn(
        `[ticket] event=channel_refused ticket=${ticket.id} code=${discordErrorCode(error) ?? "unknown"}`,
      );
      await this.fail(ticket.id, `discord_${discordErrorCode(error) ?? "refused"}`, hold);
      throw new TicketConfigError(
        "Discord refused to create the ticket channel. Please ask a server admin to check the ticket category. No ticket was created.",
      );
    }
    await hold({ channelId: channel.id, channelRequestedAt: null });
  }

  /** Purpose: refuse to use a channel that is not provably this ticket's private channel. */
  private async requireSafeChannel(guild: Guild, ticket: Ticket, channel: TextChannel): Promise<void> {
    const problems = findTicketChannelProblems({
      guildId: guild.id,
      channel,
      ticket,
      roles: await guild.roles.fetch(),
      botMember: await guild.members.fetchMe({ force: true }),
    });
    if (problems.length === 0) return;
    dozzleLog.warn(
      `[ticket] event=channel_unsafe ticket=${ticket.id} channel=${channel.id} problems=${problems.join("; ")}`,
    );
    throw new TicketConfigError(
      `Ticket #${ticket.number} is on hold because <#${channel.id}> failed its privacy check. Please ask a server admin to limit it to you, the ticket staff and the bot, or to delete it so you can open a new ticket.`,
    );
  }

  /** Purpose: post the opening message once and mark the ticket open. */
  private async ensureOpeningMessage(
    guild: Guild,
    ticket: Ticket,
    type: TicketType,
    channel: TextChannel,
    hold: Hold,
  ): Promise<void> {
    const opened = (messageId: string) =>
      hold({ openingMessageId: messageId, openingRequestedAt: null, status: "OPEN", lastErrorCode: null });
    if (ticket.openingRequestedAt) {
      const found = await this.findOpeningMessage(guild, channel, ticket.number);
      if (found) {
        await opened(found.id);
        return;
      }
      if (this.now().getTime() - ticket.openingRequestedAt.getTime() < CREATE_SETTLE_MS) return;
    }

    const roles = await guild.roles.fetch();
    const payload = buildOpeningPayload(
      ticket,
      type,
      type.mentionRoleIds.filter((roleId) => roles.has(roleId)),
    );
    await hold({ openingRequestedAt: this.now() });
    let message: Message;
    try {
      message = await channel.send(payload);
    } catch (error) {
      if (!wasRefused(error)) {
        dozzleLog.warn(`[ticket] event=opening_unconfirmed ticket=${ticket.id} error=${formatError(error)}`);
        return;
      }
      await hold({ openingRequestedAt: null });
      throw new TicketConfigError(
        `Your ticket channel is <#${channel.id}>, but its welcome message was refused. Please ask a server admin to check this ticket type.`,
      );
    }
    await opened(message.id);
  }

  /** Purpose: load a recorded ticket channel, releasing the ticket if it was deleted. */
  private async requireChannel(guild: Guild, ticket: Ticket): Promise<TextChannel> {
    try {
      const channel = await guild.channels.fetch(ticket.channelId!, { force: true });
      if (channel?.type === ChannelType.GuildText) return channel;
    } catch (error) {
      if (discordErrorCode(error) !== DISCORD_UNKNOWN_CHANNEL) throw error;
      await this.releaseDeleted(ticket);
      throw new TicketConfigError("Your ticket channel was removed. Select the ticket type again to open a new one.");
    }
    throw new TicketConfigError("Could not check your ticket channel. Try again shortly.");
  }

  /** Purpose: report deletion only when Discord says the channel does not exist. */
  private async isChannelDeleted(guild: Guild, channelId: string): Promise<boolean> {
    try {
      await guild.channels.fetch(channelId, { force: true });
      return false;
    } catch (error) {
      return discordErrorCode(error) === DISCORD_UNKNOWN_CHANNEL;
    }
  }

  /** Purpose: look through the server's full channel list for this ticket's topic tag. */
  private async findChannelsByTopic(guild: Guild, ticketId: string): Promise<TextChannel[]> {
    const topic = ticketChannelTopic(ticketId);
    const channels = await guild.channels.fetch();
    return [...channels.values()].filter(
      (channel): channel is TextChannel => channel?.type === ChannelType.GuildText && channel.topic === topic,
    );
  }

  /**
   * Purpose: search a ticket channel's history for an unrecorded opening message. Returns null only
   * when the whole history was read.
   */
  private async findOpeningMessage(guild: Guild, channel: TextChannel, number: number): Promise<Message | null> {
    const botUserId = guild.client.user?.id;
    const me = guild.members.me;
    // Without Read Message History, Discord returns an empty list that would look like proof of absence.
    if (!botUserId || !me || !channel.permissionsFor(me)?.has(PermissionFlagsBits.ReadMessageHistory)) {
      throw new TicketConfigError(MISCONFIGURED_TEXT);
    }
    let after = channel.id;
    for (let page = 0; page < HISTORY_MAX_PAGES; page += 1) {
      const messages = [...(await channel.messages.fetch({ after, limit: HISTORY_PAGE_SIZE, cache: false })).values()];
      const match = messages.find((message) => isOpeningMessage(message, botUserId, number));
      if (match) return match;
      if (messages.length < HISTORY_PAGE_SIZE) return null;
      after = messages.reduce((newest, message) => (BigInt(message.id) > BigInt(newest) ? message.id : newest), after);
    }
    throw new TicketConfigError(MISCONFIGURED_TEXT);
  }

  /** Purpose: end a ticket that cannot be provisioned and let the member try again. */
  private async fail(ticketId: string, code: string, hold: Hold): Promise<void> {
    await hold({ status: "FAILED", openKey: null, channelRequestedAt: null, lastErrorCode: code });
    dozzleLog.warn(`[ticket] event=failed ticket=${ticketId} reason=${code}`);
  }

  /** Purpose: retire a ticket whose channel no longer exists. It has no transcript, so it is not CLOSED. */
  private async releaseDeleted(ticket: Ticket): Promise<void> {
    const released = await this.db.ticket.updateMany({
      where: { id: ticket.id, openKey: { not: null } },
      data: { status: "FAILED", openKey: null, lastErrorCode: "channel_deleted" },
    });
    if (released.count > 0) dozzleLog.warn(`[ticket] event=failed ticket=${ticket.id} reason=channel_deleted`);
  }

  /** Purpose: reload a ticket that must exist. */
  private async requireTicket(ticketId: string): Promise<Ticket> {
    const ticket = await this.db.ticket.findUnique({ where: { id: ticketId } });
    if (!ticket) throw new Error(`Ticket ${ticketId} not found`);
    return ticket;
  }
}

export const ticketLifecycleService = new TicketLifecycleService();
