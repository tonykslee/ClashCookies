import { platformGuildAccess } from "../PlatformGuildAccess";
/**
 * Purpose: sole owner of ticket state: numbering, opening, provisioning, claiming, closing, scheduled
 * closing and recovery. PostgreSQL records intent before each Discord create or upload, so an interrupted step is
 * resumed or reconciled rather than repeated. A channel is deleted only while its recorded transcript
 * is verifiably intact, restricted and complete.
 */
import { runtimeLifecycle } from "../RuntimeLifecycle";
import { randomUUID } from "node:crypto";
import type { Prisma, Ticket, TicketStatus, TicketType } from "@prisma/client";
import {
  ChannelType,
  OverwriteType,
  PermissionFlagsBits,
  type Client,
  type Guild,
  type Message,
  type Role,
  type TextChannel,
} from "discord.js";
import { dozzleLog } from "../../helper/dozzleLogger";
import { prisma } from "../../prisma";
import {
  captureTranscript,
  findArchiveMessage,
  lockTicketChannel,
  readArchiveDigest,
  readTicketHistory,
  requireClosingPermissions,
  requireMessageContentIntent,
  requireNoThreads,
} from "./ticketArchive";
import { isTicketOpeningEnabled } from "./ticketAvailability";
import { TICKET_EMBED_ORDER } from "./TicketEmbedService";
import {
  OPENER_CLOSED_PERMISSIONS,
  OPENER_OPEN_PERMISSIONS,
  buildCancelCloseRow,
  buildOpenTranscriptRow,
  buildOpeningComponents,
  buildOpeningPayload,
  buildSoftClosedRow,
  buildTicketOverwrites,
  findSoftClosedChannelProblems,
  findTicketChannelProblems,
  isOpeningMessage,
  renderTicketChannelName,
  SUPPLEMENTAL_PERMISSIONS,
  ticketChannelTopic,
} from "./ticketChannel";
import {
  requireRestrictedTranscriptChannel,
  requireTicketBotPermissions,
  requireTicketTypeTargets,
} from "./ticketDiscordChecks";
import { effectiveTranscriptRouting } from "./ticketTranscriptRouting";
import { EvidenceUploadPendingError, TicketRecruitmentService } from "./TicketRecruitmentService";
import { describeTicketError } from "./ticketErrorLog";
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
/** Closing retries longer than opening, so an outage does not strand a locked ticket. */
const CLOSE_MAX_ATTEMPTS = 20;
/** One extra capture per attempt if the history moved while the first was being saved. */
const CAPTURE_ROUNDS = 2;
const DISCORD_UNKNOWN_CHANNEL = 10003;
const DISCORD_UNKNOWN_MESSAGE = 10008;
const DISCORD_UNKNOWN_MEMBER = 10007;
const DISCORD_UNKNOWN_OVERWRITE = 10009;

const OPENING_DISABLED_TEXT = "Ticket opening is not available yet. No ticket was created.";
const STALE_PANEL_TEXT = "This ticket panel is out of date. Use the current panel. No ticket was created.";
const UNAVAILABLE_TYPE_TEXT = "That ticket type is not available. No ticket was created.";
const MISCONFIGURED_TEXT = "This ticket type is not set up correctly right now. Please ask a server admin to check it.";
const STALE_CLAIM_TEXT = "This button is no longer valid for this ticket.";
const NOT_OPEN_TEXT = "This ticket is not open.";
const CLOSING_ACCESS_TEXT = "This ticket is closed or closing, so its access can no longer be changed. Reopen it first if it is only closed.";
const STALE_CLOSED_CONTROL_TEXT = "This button is out of date for this ticket.";
const DELETING_TEXT = "This ticket is already being deleted.";
const PERMISSION_REFUSED_TEXT =
  "Discord refused the permission change. Check that the bot can Manage Permissions in the ticket and holds the permissions it grants.";
/** States in which a scheduled (`!ct`) deadline lives: open, or soft-closed and waiting for staff. */
const STILL_CLOSING_TEXT = "This ticket is still being closed. It can be reopened once it has finished closing; try again shortly.";
const BUSY_TEXT = "This ticket is being changed right now. Try again shortly.";
const SCHEDULABLE: TicketStatus[] = ["OPEN", "SOFT_CLOSED"];
const KEPT_TEXT = "The ticket has been kept.";
const NO_ARCHIVE = { transcriptMessageId: null, transcriptChannelId: null, transcriptViewerRoleIds: [], closeAt: null };

export type TicketLifecycleDb = Pick<
  typeof prisma,
  "ticket" | "ticketPanel" | "ticketType" | "ticketEmbed" | "ticketGuildConfig" | "ticketRecruitment" | "ticketRecruitmentAccount" | "ticketRecruitmentWelcome" | "$transaction"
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
  /** `pending` means the ticket is reserved but Discord has not confirmed every step yet; `closed` means a soft-closed ticket still holds the reservation and staff must reopen it. */
  outcome: "opened" | "existing" | "pending" | "closed";
  number: number;
  channelId: string | null;
};

export type TicketClaimResult = {
  outcome: "claimed" | "already_yours" | "taken";
  ticket: Ticket;
};

export type TicketCloseRequest = {
  guild: Guild;
  ticketId: string;
  userId: string;
  /** The channel the control was used in. */
  channelId: string;
};

export type TicketCloseResult = {
  /** `pending` means closing has started and will be finished by this or a later attempt. */
  outcome: "closed" | "pending";
  number: number;
};

export type TicketSoftCloseResult = {
  /** `pending` means the ticket is closed but Discord has not confirmed every access change yet; Dusk keeps retrying. */
  outcome: "closed" | "pending";
  number: number;
};

export type TicketClosedControlRequest = {
  guild: Guild;
  ticketId: string;
  userId: string;
  channelId: string;
  /** The soft-close stamp carried by the pressed button. */
  stamp: number;
  /** Optional prompt revision; the lease acquisition fences this exact revision before deleting. */
  revision?: number;
};

export type TicketReopenResult = {
  outcome: "reopened" | "already_open";
  number: number;
  /** False when the original controls could not be restored; the ticket is open regardless. */
  controlsRestored: boolean;
};

export type TicketScheduleResult = {
  closeAt: Date;
  /** True when a closure was already scheduled, so its deadline was kept. */
  alreadyScheduled: boolean;
};

export type TicketAccessTarget = { kind: "user" | "role"; id: string };

export type TicketAccessRequest = {
  guild: Guild;
  /** The staff member or administrator making the change. */
  userId: string;
  /** The ticket channel the command ran in; the only ticket that can be changed. */
  channelId: string;
  action: "add" | "remove";
  target: TicketAccessTarget;
};

export type TicketAccessResult = { outcome: "added" | "removed" | "unchanged"; number: number };

/** Bounds the overwrites one ticket can accumulate. */
export const SUPPLEMENTAL_LIMITS = { users: 25, roles: 10 };

type ProvisionResult = { state: "open" | "pending"; ticket: Ticket };

/** The fields of a ticket with no closure scheduled. */
const NO_SCHEDULE = {
  closeAt: null,
  closeRequestedByUserId: null,
  closeNoticeMessageId: null,
  closeBlockedNoticeAt: null,
  attemptCount: 0,
  lastErrorCode: null,
};

/** Purpose: keep a claimed worker's writes conditional on still holding the claim. */
/** Purpose: renew the work lease and optionally write; `where` adds a condition that, if no longer true, counts as losing the ticket. */
type Hold = (data: Prisma.TicketUncheckedUpdateManyInput, where?: Prisma.TicketWhereInput) => Promise<void>;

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
    private readonly recruitment: Pick<
      TicketRecruitmentService,
      | "cleanupEvidence"
      | "settle"
      | "unsettledTerminal"
      | "panelsNeedingSync"
      | "syncReviewPanelSafely"
      | "checklistsNeedingSync"
      | "syncApplicantChecklistSafely"
    > = new TicketRecruitmentService(
      db,
      env,
    ),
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
    if (!type || !type.enabled || !(await this.hasIntro(type))) throw new TicketConfigError(UNAVAILABLE_TYPE_TEXT);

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

  /**
   * Purpose: confirm this member may close this ticket, checking identity and roles against current
   * state. `messageId` is supplied for the button on the opening message.
   */
  async authorizeClose(input: TicketCloseRequest & { messageId?: string }): Promise<Ticket> {
    const { guild, userId } = input;
    if (!isTicketOpeningEnabled(this.env)) throw new TicketConfigError("Ticket closing is not available yet.");
    requireMessageContentIntent(guild);
    const ticket = await this.db.ticket.findFirst({ where: { id: input.ticketId, guildId: guild.id } });
    if (
      !ticket ||
      ticket.channelId !== input.channelId ||
      (input.messageId !== undefined && ticket.openingMessageId !== input.messageId)
    ) {
      throw new TicketConfigError(STALE_CLAIM_TEXT);
    }
    if (ticket.status !== "OPEN" && ticket.status !== "CLOSING") throw new TicketConfigError(NOT_OPEN_TEXT);

    const member = await guild.members.fetch({ user: userId, force: true }).catch(() => null);
    if (!member) throw new TicketConfigError("Could not verify your roles. Try again.");
    const authorized =
      userId === ticket.openerUserId ||
      member.permissions.has(PermissionFlagsBits.Administrator) ||
      ticket.staffRoleIds.some((roleId) => member.roles.cache.has(roleId));
    if (!authorized) throw new TicketConfigError("Only the person who opened this ticket or its staff can close it.");
    return ticket;
  }

  /**
   * Purpose: confirm this member may close (soft-close) this ticket: its opener, saved staff or an
   * administrator, checked against current roles. An already soft-closed ticket is accepted so a
   * repeated press is answered rather than refused.
   */
  async authorizeSoftClose(input: TicketCloseRequest & { messageId?: string }): Promise<Ticket> {
    const { guild, userId } = input;
    if (!isTicketOpeningEnabled(this.env)) throw new TicketConfigError("Ticket closing is not available yet.");
    const ticket = await this.db.ticket.findFirst({ where: { id: input.ticketId, guildId: guild.id } });
    if (
      !ticket ||
      ticket.channelId !== input.channelId ||
      (input.messageId !== undefined && ticket.openingMessageId !== input.messageId)
    ) {
      throw new TicketConfigError(STALE_CLAIM_TEXT);
    }
    if (ticket.status === "CLOSING") throw new TicketConfigError(DELETING_TEXT);
    if (ticket.status !== "OPEN" && ticket.status !== "SOFT_CLOSED") throw new TicketConfigError(NOT_OPEN_TEXT);
    const member = await guild.members.fetch({ user: userId, force: true }).catch(() => null);
    if (!member) throw new TicketConfigError("Could not verify your roles. Try again.");
    const authorized =
      userId === ticket.openerUserId ||
      member.permissions.has(PermissionFlagsBits.Administrator) ||
      ticket.staffRoleIds.some((roleId) => member.roles.cache.has(roleId));
    if (!authorized) throw new TicketConfigError("Only the person who opened this ticket or its staff can close it.");
    return ticket;
  }

  /**
   * Purpose: the Close button. Records the soft-closed state first (so nothing can be changed in the
   * ticket from then on), then removes the opener's and supplemental access in Discord and verifies it.
   * Nothing is archived or deleted, and a scheduled `!ct` deadline is kept.
   */
  async softClose(input: TicketCloseRequest): Promise<TicketSoftCloseResult> {
    const { guild, userId } = input;
    const ticket = await this.authorizeSoftClose(input);
    if (ticket.status === "OPEN") {
      // Checked before the state changes, so a ticket the bot cannot manage stays usable.
      await this.requireSoftClosable(guild, ticket);
      const started = await this.db.ticket.updateMany({
        where: { id: ticket.id, status: "OPEN" },
        data: {
          status: "SOFT_CLOSED",
          softClosedAt: this.now(),
          softClosedByUserId: userId,
          softAccessVerifiedAt: null,
          softCloseNoticeMessageId: null,
          reopenRequestedAt: null,
          reopenRequestedByUserId: null,
          // A closed ticket must never have its opening controls re-enabled by a late restore, and an
          // open-state repair lease is fenced out (its next write fails) by clearing the claim.
          controlsRestorePendingAt: null,
          workClaimToken: null,
          workClaimedAt: null,
        },
      });
      if (started.count > 0) {
        dozzleLog.info(`[ticket] event=soft_close_requested ticket=${ticket.id} guild=${guild.id} actor=${userId}`);
      }
    }
    return this.reconcileSoftClosed(guild, ticket.id);
  }

  /**
   * Purpose: bring a soft-closed ticket's channel to its closed state and present it. Idempotent, so
   * the Close button, a repeated press and the recovery sweep all converge. Every Discord permission
   * change runs under the ticket's exclusive work lease (see `acquire`), so it can never interleave
   * with a reopen, a deletion or another close sync. Success is reported only once the access was
   * re-read from Discord and matches.
   */
  private async reconcileSoftClosed(
    guild: Guild,
    ticketOrId: Ticket | string,
    repairOnLoss = true,
  ): Promise<TicketSoftCloseResult> {
    const ticketId = typeof ticketOrId === "string" ? ticketOrId : ticketOrId.id;
    const first = await this.requireTicket(ticketId);
    if (first.status !== "SOFT_CLOSED") {
      throw new TicketConfigError(first.status === "OPEN" ? "This ticket was reopened." : DELETING_TEXT);
    }
    const lease = await this.acquire(ticketId, "SOFT_CLOSED");
    // Another close sync, a reopen or a deletion is in flight: it owns the channel, so only report.
    if (!lease) return { outcome: "pending", number: first.number };
    try {
      const ticket = await this.requireTicket(ticketId);
      if (ticket.status !== "SOFT_CLOSED") throw new SupersededError();
      await this.syncClosedState(guild, ticket, lease.hold);
    } catch (error) {
      if (error instanceof SupersededError) {
        // The ticket changed state while a permission change may have been in flight: reconcile the
        // channel against the state it is in now, durably and under a lease.
        if (repairOnLoss) await this.repairAccess(guild, ticketId);
      } else if (error instanceof TicketConfigError && /channel was removed|no longer tagged/.test(error.message)) {
        // A removed channel releases the ticket; say so.
        throw error;
      } else {
        // Anything else is retried by the sweep.
        dozzleLog.warn(`[ticket] event=soft_close_sync_failed ticket=${ticketId} ${describeTicketError(error)}`);
        await this.db.ticket.updateMany({
          where: { id: ticketId, status: "SOFT_CLOSED", workClaimToken: lease.token },
          data: { lastErrorCode: String(discordErrorCode(error) ?? "soft_close_sync") },
        });
        return { outcome: "pending", number: first.number };
      }
    } finally {
      await lease.release();
    }
    const current = await this.requireTicket(ticketId);
    return { outcome: current.status === "SOFT_CLOSED" && current.softAccessVerifiedAt ? "closed" : "pending", number: current.number };
  }

  /**
   * Purpose: under the lease, make the soft-closed channel match its closed state: roll back an
   * interrupted reopen, hide the opener when that is not yet verified, and show the closed-state message.
   */
  private async syncClosedState(guild: Guild, ticket: Ticket, hold: Hold): Promise<void> {
    let current = ticket;
    if (current.reopenRequestedAt) {
      // An interrupted reopen was never reported as done: the opener may be visible again, so the closed state is re-applied.
      await hold({ reopenRequestedAt: null, reopenRequestedByUserId: null, softAccessVerifiedAt: null });
      current = { ...current, reopenRequestedAt: null, reopenRequestedByUserId: null, softAccessVerifiedAt: null };
    }
    if (!current.softAccessVerifiedAt) await this.applyClosedAccess(guild, current, hold);
    current = await this.requireTicket(ticket.id);
    if (current.status !== "SOFT_CLOSED") throw new SupersededError();
    await hold({});
    await this.presentClosedState(guild, current);
  }

  /**
   * Purpose: after a worker lost its lease with a permission change possibly still in flight, bring the
   * channel back in line with the ticket's current state, in both directions. The need is first recorded
   * durably (so a failure here is retried by the recovery sweep), then the repair runs under a lease:
   * - SOFT_CLOSED: the closed-state verification is withdrawn and the reopen-intent marker is raised,
   *   which refuses reopen and deletion and makes the sweep re-hide the opener; any verification that
   *   was already underway cannot be recorded over the marker.
   * - OPEN: the restore marker is bumped, so the sweep re-asserts the opener's access and the controls.
   */
  private async repairAccess(guild: Guild, ticketId: string): Promise<void> {
    try {
      const ticket = await this.requireTicket(ticketId);
      if (ticket.status === "SOFT_CLOSED") {
        await this.db.ticket.updateMany({
          where: { id: ticketId, status: "SOFT_CLOSED" },
          data: { softAccessVerifiedAt: null, reopenRequestedAt: ticket.reopenRequestedAt ?? this.now() },
        });
        await this.reconcileSoftClosed(guild, ticketId, false);
      } else if (ticket.status === "OPEN") {
        await this.db.ticket.updateMany({
          where: { id: ticketId, status: "OPEN" },
          data: { controlsRestorePendingAt: this.nextMarker(ticket.controlsRestorePendingAt) },
        });
        await this.restoreOpeningControls(guild, ticketId, undefined, false);
      }
    } catch (error) {
      // The durable marker above is what the recovery sweep retries from.
      dozzleLog.warn(`[ticket] event=access_repair_failed ticket=${ticketId} ${describeTicketError(error)}`);
    }
  }

  /** Purpose: a marker time that always differs from the previous one, so a clear conditional on the old value cannot erase a newer need. */
  private nextMarker(previous: Date | null): Date {
    const now = this.now();
    return previous && previous.getTime() >= now.getTime() ? new Date(previous.getTime() + 1) : now;
  }

  /** Purpose: refuse to soft-close a ticket whose channel the bot cannot verifiably change. */
  private async requireSoftClosable(guild: Guild, ticket: Ticket): Promise<void> {
    const channel = await this.requireChannel(guild, ticket);
    this.requireTicketIdentity(guild, ticket, channel);
    const permissions = channel.permissionsFor(await guild.members.fetchMe({ force: true }));
    const needed = [
      PermissionFlagsBits.ViewChannel,
      PermissionFlagsBits.SendMessages,
      PermissionFlagsBits.ManageChannels,
      PermissionFlagsBits.ManageRoles,
    ];
    if (!needed.every((flag) => permissions?.has(flag))) {
      throw new TicketConfigError(
        "The bot is missing View Channel, Send Messages, Manage Channels or Manage Permissions in this ticket, so it cannot be closed. It is still open.",
      );
    }
  }

  /**
   * Purpose: deny the opener, withdraw supplemental access, then re-read the channel and verify. The
   * opener's member overwrite wins over any staff role they hold; only Discord's Administrator bypass
   * remains. Records the verification, and clears the supplemental lists, only when it holds.
   */
  private async applyClosedAccess(guild: Guild, ticket: Ticket, hold: Hold): Promise<void> {
    const channel = await this.requireChannel(guild, ticket);
    this.requireTicketIdentity(guild, ticket, channel);
    const reason = `Ticket #${ticket.number} closed`;
    const refuse = (error: unknown): never => {
      if (wasRefused(error)) throw new TicketConfigError(PERMISSION_REFUSED_TEXT);
      throw error;
    };
    // The lease is renewed before every Discord mutation and re-checked after the opener's, so a
    // worker that lost it (a reopen or deletion took over) stops instead of changing the channel.
    await hold({});
    try {
      await channel.permissionOverwrites.edit(ticket.openerUserId, OPENER_CLOSED_PERMISSIONS, {
        type: OverwriteType.Member,
        reason,
      });
    } catch (error) {
      refuse(error);
    }
    await hold({});
    for (const id of [...(ticket.supplementalUserIds ?? []), ...(ticket.supplementalRoleIds ?? [])]) {
      await hold({});
      try {
        await channel.permissionOverwrites.delete(id, reason);
      } catch (error) {
        if (discordErrorCode(error) !== DISCORD_UNKNOWN_OVERWRITE) refuse(error);
      }
    }
    const fresh = await this.requireChannel(guild, ticket);
    const botMemberId = (await guild.members.fetchMe({ force: true })).id;
    const problems = findSoftClosedChannelProblems({
      guildId: guild.id,
      channel: fresh,
      ticket: { ...ticket, supplementalUserIds: [], supplementalRoleIds: [] },
      roles: await guild.roles.fetch(),
      botMemberId,
    });
    if (problems.length > 0) {
      dozzleLog.warn(`[ticket] event=soft_close_unverified ticket=${ticket.id} problems=${problems.join("; ")}`);
      throw new TicketConfigError(
        `Ticket #${ticket.number} could not be fully hidden from its opener: ${problems[0]}. Dusk will retry; a server admin can check the channel's permissions.`,
      );
    }
    await hold(
      {
        softAccessVerifiedAt: this.now(),
        supplementalUserIds: [],
        supplementalRoleIds: [],
        lastErrorCode: null,
      },
      // A repair need raised while this ran (a late permission edit) must not be verified over.
      { reopenRequestedAt: null },
    );
    dozzleLog.info(`[ticket] event=soft_closed ticket=${ticket.id} guild=${guild.id}`);
  }

  /**
   * Purpose: show the closed state: disable the opening message's controls and post the closed-state
   * message once. Presentation only, so a failure here is retried but never undoes the verified access.
   */
  private async presentClosedState(guild: Guild, ticket: Ticket): Promise<void> {
    const channel = await this.requireChannel(guild, ticket);
    if (ticket.openingMessageId) {
      await channel.messages
        .fetch({ message: ticket.openingMessageId, force: true })
        .then((message) =>
          message.edit({
            components: message.components.map((row) => {
              const json = row.toJSON() as { components: Array<{ disabled?: boolean }> };
              json.components.forEach((component) => (component.disabled = true));
              return json;
            }) as never,
          }),
        )
        .catch((error: unknown) =>
          dozzleLog.warn(`[ticket] event=controls_disable_failed ticket=${ticket.id} ${describeTicketError(error)}`),
        );
    }
    if (ticket.softCloseNoticeMessageId || !ticket.softClosedAt) return;
    const scheduled =
      ticket.closeAt && ticket.closeNoticeMessageId
        ? `\nIt is also scheduled to be archived and deleted <t:${Math.floor(ticket.closeAt.getTime() / 1000)}:R> unless that is cancelled.`
        : "";
    const message = await channel.send({
      content:
        `Ticket #${ticket.number} was closed by <@${ticket.softClosedByUserId}>. The opener can no longer see this channel, and nothing was deleted.${scheduled}\n` +
        "Ticket staff can **Reopen Ticket**, or **Delete Ticket** to save the transcript and delete the channel.",
      components: [buildSoftClosedRow(ticket.id, ticket.softClosedAt)],
      allowedMentions: { parse: [] },
    });
    const saved = await this.db.ticket.updateMany({
      where: { id: ticket.id, status: "SOFT_CLOSED", softCloseNoticeMessageId: null },
      data: { softCloseNoticeMessageId: message.id },
    });
    // A concurrent run saved its message first: keep one.
    if (saved.count === 0) await message.delete().catch(() => undefined);
  }

  /** Purpose: authorize a closed-state control: ticket staff or an administrator, on this ticket's own channel and soft-close. */
  private async requireClosedControl(input: TicketClosedControlRequest, refusal: string): Promise<Ticket> {
    const { guild, userId } = input;
    if (!isTicketOpeningEnabled(this.env)) throw new TicketConfigError("Ticket closing is not available yet.");
    const ticket = await this.db.ticket.findFirst({ where: { id: input.ticketId, guildId: guild.id } });
    if (!ticket || ticket.channelId !== input.channelId) throw new TicketConfigError(STALE_CLOSED_CONTROL_TEXT);
    const member = await guild.members.fetch({ user: userId, force: true }).catch(() => null);
    if (!member) throw new TicketConfigError("Could not verify your roles. Try again.");
    const authorized =
      member.permissions.has(PermissionFlagsBits.Administrator) ||
      ticket.staffRoleIds.some((roleId) => member.roles.cache.has(roleId));
    if (!authorized) throw new TicketConfigError(refusal);
    return ticket;
  }

  /** Purpose: authorize a closed-state control and require the ticket to still be soft-closed under this stamp, without changing anything. */
  async authorizeClosedControl(input: TicketClosedControlRequest, refusal: string): Promise<Ticket> {
    const ticket = await this.requireClosedControl(input, refusal);
    if (ticket.status === "OPEN") throw new TicketConfigError("This ticket was reopened.");
    if (ticket.status !== "SOFT_CLOSED") throw new TicketConfigError(DELETING_TEXT);
    if (ticket.softClosedAt?.getTime() !== input.stamp) throw new TicketConfigError(STALE_CLOSED_CONTROL_TEXT);
    return ticket;
  }

  /**
   * Purpose: Reopen Ticket: restore the opener's access, verify it, then return the ticket to OPEN.
   * It runs under the ticket's exclusive work lease and only once the closed-state access has been
   * verified, so a delayed or interrupted close can never hide the opener after a successful reopen.
   */
  async reopen(input: TicketClosedControlRequest): Promise<TicketReopenResult> {
    const { guild, userId } = input;
    const ticket = await this.requireClosedControl(input, "Only this ticket's staff can reopen it.");
    if (ticket.status === "OPEN") return { outcome: "already_open", number: ticket.number, controlsRestored: !ticket.controlsRestorePendingAt };
    if (ticket.status !== "SOFT_CLOSED") throw new TicketConfigError(DELETING_TEXT);
    if (ticket.softClosedAt?.getTime() !== input.stamp) throw new TicketConfigError(STALE_CLOSED_CONTROL_TEXT);
    if (!ticket.softAccessVerifiedAt) throw new TicketConfigError(STILL_CLOSING_TEXT);

    const lease = await this.acquire(ticket.id, "SOFT_CLOSED", {
      softClosedAt: ticket.softClosedAt,
      softAccessVerifiedAt: { not: null },
    });
    if (!lease) {
      const current = await this.requireTicket(ticket.id);
      if (current.status === "OPEN") return { outcome: "already_open", number: current.number, controlsRestored: !current.controlsRestorePendingAt };
      if (current.status !== "SOFT_CLOSED") throw new TicketConfigError(DELETING_TEXT);
      if (!current.softAccessVerifiedAt) throw new TicketConfigError(STILL_CLOSING_TEXT);
      throw new TicketConfigError(BUSY_TEXT);
    }

    try {
      // The intent is saved first, so an interruption is rolled back by recovery instead of left half-done.
      await lease.hold({ reopenRequestedAt: this.now(), reopenRequestedByUserId: userId });
      const channel = await this.requireChannel(guild, ticket);
      this.requireTicketIdentity(guild, ticket, channel);
      try {
        await channel.permissionOverwrites.edit(ticket.openerUserId, OPENER_OPEN_PERMISSIONS, {
          type: OverwriteType.Member,
          reason: `Ticket #${ticket.number} reopened by ${userId}`,
        });
      } catch (error) {
        if (wasRefused(error)) throw new TicketConfigError(PERMISSION_REFUSED_TEXT);
        throw error;
      }
      // Re-check the lease after the call returns: if recovery took over while it was in flight, the
      // restored access must be reconciled against the ticket's current state (see repairAccess).
      await lease.hold({});
      // The ticket is only reopened if the channel is provably private to the opener, staff and the bot again.
      await this.requireSafeChannel(guild, await this.requireTicket(ticket.id), await this.requireChannel(guild, ticket));
      // The state change is conditional on still holding the lease, and releases it.
      const reopened = await this.db.ticket.updateMany({
        where: { id: ticket.id, status: "SOFT_CLOSED", softClosedAt: ticket.softClosedAt, workClaimToken: lease.token },
        data: {
          status: "OPEN",
          softClosedAt: null,
          softClosedByUserId: null,
          softAccessVerifiedAt: null,
          reopenRequestedAt: null,
          reopenRequestedByUserId: null,
          // The closed-state message id stays until its controls are retired, with the pending marker.
          controlsRestorePendingAt: this.now(),
          workClaimToken: null,
          workClaimedAt: null,
          lastErrorCode: null,
        },
      });
      if (reopened.count === 0) throw new SupersededError();
    } catch (error) {
      if (error instanceof SupersededError) {
        await this.repairAccess(guild, ticket.id);
        const current = await this.requireTicket(ticket.id);
        if (current.status === "OPEN") return { outcome: "already_open", number: current.number, controlsRestored: !current.controlsRestorePendingAt };
        throw new TicketConfigError(current.status === "SOFT_CLOSED" ? BUSY_TEXT : DELETING_TEXT);
      }
      await this.rollbackReopen(guild, ticket, lease.hold);
      if (error instanceof TicketConfigError) throw error;
      dozzleLog.warn(`[ticket] event=reopen_failed ticket=${ticket.id} ${describeTicketError(error)}`);
      throw new TicketConfigError("The ticket could not be reopened. It is still closed; try again shortly.");
    } finally {
      await lease.release();
    }
    dozzleLog.info(`[ticket] event=reopened ticket=${ticket.id} guild=${guild.id} actor=${userId}`);
    const controlsRestored = await this.restoreOpeningControls(guild, ticket.id, userId);
    return { outcome: "reopened", number: ticket.number, controlsRestored };
  }

  /**
   * Purpose: undo a failed reopen under the same lease: clear the intent and hide the opener again.
   * If that cannot finish, the ticket stays unverified and the recovery sweep completes it.
   */
  private async rollbackReopen(guild: Guild, ticket: Ticket, hold: Hold): Promise<void> {
    try {
      await hold({ reopenRequestedAt: null, reopenRequestedByUserId: null, softAccessVerifiedAt: null });
      await this.applyClosedAccess(guild, { ...ticket, reopenRequestedAt: null, softAccessVerifiedAt: null }, hold);
    } catch (error) {
      dozzleLog.warn(`[ticket] event=reopen_rollback_failed ticket=${ticket.id} ${describeTicketError(error)}`);
    }
  }

  /**
   * Purpose: after a reopen (or an access repair of an open ticket), under the ticket's work lease:
   * re-assert and verify the opener's access, retire the closed-state controls and restore the
   * opening controls. The durable `controlsRestorePendingAt` marker is cleared only once everything
   * succeeded and no newer need was raised meanwhile, so a failure is retried by the recovery sweep.
   * Returns whether the ticket is fully restored.
   */
  private async restoreOpeningControls(
    guild: Guild,
    ticketId: string,
    reopenedBy?: string,
    repairOnLoss = true,
  ): Promise<boolean> {
    const first = await this.requireTicket(ticketId);
    if (first.status !== "OPEN" || !first.controlsRestorePendingAt) return first.status === "OPEN";
    const lease = await this.acquire(ticketId, "OPEN");
    if (!lease) return false; // another worker is restoring it; the marker keeps it pending
    let restored = true;
    const fail = (event: string) => (error: unknown) => {
      restored = false;
      dozzleLog.warn(`[ticket] event=${event} ticket=${ticketId} ${describeTicketError(error)}`);
    };
    try {
      const ticket = await this.requireTicket(ticketId);
      if (ticket.status !== "OPEN") throw new SupersededError();
      const marker = ticket.controlsRestorePendingAt;
      if (!marker) return true;
      const channel = await this.requireChannel(guild, ticket);
      this.requireTicketIdentity(guild, ticket, channel);
      // The opener's access is re-asserted from the current state; the lease is re-checked after the
      // call so a ticket closed meanwhile is reconciled instead of left visible.
      await lease.hold({});
      try {
        await channel.permissionOverwrites.edit(ticket.openerUserId, OPENER_OPEN_PERMISSIONS, {
          type: OverwriteType.Member,
          reason: `Ticket #${ticket.number} reopened`,
        });
      } catch (error) {
        if (wasRefused(error)) throw new TicketConfigError(PERMISSION_REFUSED_TEXT);
        throw error;
      }
      await lease.hold({});
      await this.requireSafeChannel(guild, await this.requireTicket(ticketId), await this.requireChannel(guild, ticket));
      const type = await this.db.ticketType.findFirst({ where: { id: ticket.typeId, guildId: guild.id } });
      if (ticket.softCloseNoticeMessageId) {
        await channel.messages
          .fetch({ message: ticket.softCloseNoticeMessageId, force: true })
          .then((message) =>
            message.edit({
              components: [],
              content: `${message.content}\n(Reopened${reopenedBy ? ` by <@${reopenedBy}>` : ""}.)`,
              allowedMentions: { parse: [] },
            }),
          )
          // A closed-state message that no longer exists has nothing left to retire.
          .catch((error: unknown) => {
            if (discordErrorCode(error) !== DISCORD_UNKNOWN_MESSAGE) fail("closed_controls_disable_failed")(error);
          });
      }
      if (ticket.openingMessageId && type) {
        await channel.messages
          .fetch({ message: ticket.openingMessageId, force: true })
          .then((message) => message.edit({ components: buildOpeningComponents(ticket.id, type, Boolean(ticket.claimedByUserId)) }))
          .catch(fail("controls_restore_failed"));
      }
      if (restored) {
        await lease.hold({}, { status: "OPEN", controlsRestorePendingAt: marker });
        if (reopenedBy) {
          await channel
            .send({
              content: `<@${reopenedBy}> reopened this ticket. <@${ticket.openerUserId}> can see it again.`,
              allowedMentions: { parse: [], users: [ticket.openerUserId] },
            })
            .catch((error: unknown) => dozzleLog.warn(`[ticket] event=reopen_notice_failed ticket=${ticketId} ${describeTicketError(error)}`));
        }
        // Cleared only if no newer need was raised since it was read, and only while the lease is held.
        await lease.hold({ controlsRestorePendingAt: null, softCloseNoticeMessageId: null }, { controlsRestorePendingAt: marker });
      }
    } catch (error) {
      if (error instanceof SupersededError) {
        // Closed again or deleted while restoring: the opening controls must not stay enabled on a
        // closed ticket, and a late access edit is reconciled against the current state.
        if (repairOnLoss) await this.repairAccess(guild, ticketId);
        const current = await this.requireTicket(ticketId).catch(() => null);
        if (current?.status === "SOFT_CLOSED") await this.presentClosedState(guild, current).catch(() => undefined);
        return false;
      }
      fail("controls_restore_failed")(error);
    } finally {
      await lease.release();
    }
    return restored;
  }

  /**
   * Purpose: start terminal closure from OPEN after preflight, fenced by the scheduled deadline or
   * the exact revision a staff member confirmed.
   */
  private async beginDeletionFromOpen(
    ticket: Ticket,
    extraWhere: Prisma.TicketWhereInput,
    data: Prisma.TicketUncheckedUpdateManyInput,
  ): Promise<boolean> {
    const started = await this.db.ticket.updateMany({
      where: { id: ticket.id, status: "OPEN", ...extraWhere },
      data: { status: "CLOSING", workClaimToken: null, workClaimedAt: null, ...data },
    });
    return started.count > 0;
  }

  /**
   * Purpose: the single guarded transition from SOFT_CLOSED to terminal CLOSING, shared by the Delete
   * Ticket button and a scheduled `!ct` deadline. It takes the ticket's work lease, so it cannot race
   * an active reopen or close sync; an interrupted reopen is first rolled back to the verified closed
   * state. When it cannot start, nothing changes, so a deadline stays scheduled and is retried.
   */
  private async beginDeletionFromSoftClosed(
    guild: Guild,
    ticket: Ticket,
    extraWhere: Prisma.TicketWhereInput,
    data: Prisma.TicketUncheckedUpdateManyInput,
    expectedRevision?: number,
  ): Promise<"started" | "busy" | "changed"> {
    const leaseGuard = expectedRevision === undefined
      ? extraWhere
      : { AND: [extraWhere, { updatedAt: new Date(expectedRevision) }] };
    const lease = await this.acquire(ticket.id, "SOFT_CLOSED", leaseGuard);
    if (!lease) {
      const current = await this.requireTicket(ticket.id);
      const revisionMatches = expectedRevision === undefined || current.updatedAt.getTime() === expectedRevision;
      return current.status === "SOFT_CLOSED" && this.matchesExtra(current, extraWhere) && revisionMatches ? "busy" : "changed";
    }
    try {
      const current = await this.requireTicket(ticket.id);
      if (current.status !== "SOFT_CLOSED") return "changed";
      if (current.reopenRequestedAt || !current.softAccessVerifiedAt) {
        // Terminal deletion needs verified closed access, however the verification was lost (an
        // unfinished close, an interrupted reopen, or a recovery that cleared the intent but failed to
        // re-hide the opener). Re-apply it now; if that cannot be verified the ticket stays closed and
        // the deletion or deadline is retried.
        await lease.hold({ reopenRequestedAt: null, reopenRequestedByUserId: null, softAccessVerifiedAt: null });
        await this.applyClosedAccess(guild, { ...current, reopenRequestedAt: null, softAccessVerifiedAt: null }, lease.hold);
      }
      const started = await this.db.ticket.updateMany({
        where: { id: ticket.id, status: "SOFT_CLOSED", workClaimToken: lease.token, softAccessVerifiedAt: { not: null }, reopenRequestedAt: null, ...extraWhere },
        data: {
          status: "CLOSING",
          reopenRequestedAt: null,
          reopenRequestedByUserId: null,
          workClaimToken: null,
          workClaimedAt: null,
          ...data,
        },
      });
      return started.count > 0 ? "started" : "changed";
    } catch (error) {
      if (error instanceof SupersededError) return "changed";
      throw error;
    } finally {
      await lease.release();
    }
  }

  /** Purpose: whether a ticket still satisfies the simple equality conditions of a guard (used to tell busy from changed). */
  private matchesExtra(ticket: Ticket, where: Prisma.TicketWhereInput): boolean {
    return Object.entries(where).every(([key, expected]) => {
      const actual = (ticket as Record<string, unknown>)[key];
      return expected instanceof Date ? actual instanceof Date && actual.getTime() === expected.getTime() : actual === expected;
    });
  }

  /**
   * Purpose: Delete Ticket: run the existing terminal closure on a soft-closed ticket, for staff and
   * administrators only. Everything after the state change is the unchanged archive-before-delete path.
   */
  async deleteClosed(input: TicketClosedControlRequest): Promise<TicketCloseResult> {
    const { guild, userId } = input;
    const ticket = await this.requireClosedControl(input, "Only this ticket's staff can delete it.");
    if (ticket.softClosedAt?.getTime() !== input.stamp) throw new TicketConfigError(STALE_CLOSED_CONTROL_TEXT);
    if (ticket.status === "OPEN") throw new TicketConfigError("This ticket was reopened.");
    if (ticket.status === "CLOSED" || ticket.status === "FAILED") throw new TicketConfigError(DELETING_TEXT);
    if (ticket.status === "SOFT_CLOSED") {
      requireMessageContentIntent(guild);
      // Checked before the state changes, so a ticket that cannot be archived stays closed and reopenable.
      await this.requireClosable(guild, ticket);
      const began = await this.beginDeletionFromSoftClosed(
        guild,
        ticket,
        { softClosedAt: ticket.softClosedAt },
        // Deleting replaces any scheduled deadline, as the former Close did.
        {
          closeRequestedByUserId: userId,
          closeAt: null,
          closeNoticeMessageId: null,
          closeBlockedNoticeAt: null,
          attemptCount: 0,
          lastErrorCode: null,
        },
        input.revision,
      );
      if (began === "started") {
        dozzleLog.info(`[ticket] event=delete_requested ticket=${ticket.id} guild=${guild.id} actor=${userId}`);
      } else {
        const current = await this.requireTicket(ticket.id);
        if (current.status === "OPEN") throw new TicketConfigError("This ticket was reopened.");
        if (current.status === "SOFT_CLOSED") throw new TicketConfigError(BUSY_TEXT);
      }
    }
    return this.finishClosure(guild, ticket.id);
  }

  /** Purpose: confirm `!ct now` without soft-closing an OPEN ticket before archive preflight. */
  async deleteNow(input: TicketCloseRequest & { revision: number; softCloseStamp: number }): Promise<TicketCloseResult> {
    const ticket = await this.requireClosedControl(
      { ...input, stamp: input.softCloseStamp },
      "Only this ticket's staff can delete it.",
    );
    if (ticket.updatedAt.getTime() !== input.revision) throw new TicketConfigError(STALE_CLOSED_CONTROL_TEXT);
    if (ticket.status === "OPEN") {
      if (input.softCloseStamp !== 0) throw new TicketConfigError(STALE_CLOSED_CONTROL_TEXT);
      requireMessageContentIntent(input.guild);
      await this.requireClosable(input.guild, ticket);
      const started = await this.beginDeletionFromOpen(ticket, { updatedAt: new Date(input.revision) }, {
        closeRequestedByUserId: input.userId,
        closeAt: null,
        closeNoticeMessageId: null,
        closeBlockedNoticeAt: null,
        attemptCount: 0,
        lastErrorCode: null,
      });
      if (!started) throw new TicketConfigError(STALE_CLOSED_CONTROL_TEXT);
      dozzleLog.info(`[ticket] event=delete_requested ticket=${ticket.id} guild=${input.guild.id} actor=${input.userId}`);
      return this.finishClosure(input.guild, ticket.id);
    }
    if (ticket.status !== "SOFT_CLOSED" || ticket.softClosedAt?.getTime() !== input.softCloseStamp) {
      throw new TicketConfigError(STALE_CLOSED_CONTROL_TEXT);
    }
    return this.deleteClosed({ ...input, stamp: input.softCloseStamp, revision: input.revision });
  }

  /**
   * Purpose: grant or withdraw participant-level access to the ticket channel the command ran in.
   * Only the ticket's staff and administrators may do this, only while the ticket is open, and never
   * for the opener, the saved staff roles, the bot or @everyone. Supplemental access is recorded on
   * the ticket so it survives restarts and is recognized by the channel privacy check; it grants no
   * claim, closure, review or transcript rights, which follow the saved staff roles alone.
   */
  async changeAccess(input: TicketAccessRequest): Promise<TicketAccessResult> {
    const { guild, userId, target, action } = input;
    const ticket = await this.requireStaffTicketByChannel(guild, userId, input.channelId);
    await this.requireAccessTarget(guild, ticket, target, action);
    const channel = await this.requireChannel(guild, ticket);
    this.requireTicketIdentity(guild, ticket, channel);

    const field = target.kind === "user" ? "supplementalUserIds" : "supplementalRoleIds";
    const limit = target.kind === "user" ? SUPPLEMENTAL_LIMITS.users : SUPPLEMENTAL_LIMITS.roles;
    const overwriteType = target.kind === "user" ? OverwriteType.Member : OverwriteType.Role;
    const reason = `Ticket #${ticket.number} access ${action} by ${userId}`;
    const refusedText =
      "Discord refused the permission change. Check that the bot can Manage Permissions in the ticket and holds the permissions it grants.";
    const log = (event: string) =>
      dozzleLog.info(`[ticket] event=${event} ticket=${ticket.id} guild=${guild.id} actor=${userId} ${target.kind}=${target.id}`);

    if (action === "add") {
      const recorded = await this.updateSupplemental(ticket.id, field, (ids) => {
        if (ids.includes(target.id)) return ids;
        if (ids.length >= limit) {
          throw new TicketConfigError(`A ticket supports at most ${limit} supplemental ${target.kind}s.`);
        }
        return [...ids, target.id];
      });
      const existing = channel.permissionOverwrites.cache.get(target.id);
      const applied = Object.keys(SUPPLEMENTAL_PERMISSIONS).every((name) =>
        existing?.allow.has(PermissionFlagsBits[name as keyof typeof SUPPLEMENTAL_PERMISSIONS]),
      );
      // Re-applied when missing, so a repeat after a Discord failure repairs the channel.
      if (!applied) {
        try {
          await channel.permissionOverwrites.edit(target.id, SUPPLEMENTAL_PERMISSIONS, { type: overwriteType, reason });
        } catch (error) {
          if (wasRefused(error)) throw new TicketConfigError(refusedText);
          throw error;
        }
        // A closure that began meanwhile has already locked the channel; undo rather than leave a speaker.
        const current = await this.requireTicket(ticket.id);
        if (current.status !== "OPEN") {
          await channel.permissionOverwrites.delete(target.id, "Ticket is closing").catch(() => undefined);
          throw new TicketConfigError(CLOSING_ACCESS_TEXT);
        }
      }
      log("access_added");
      return { outcome: recorded.changed || !applied ? "added" : "unchanged", number: ticket.number };
    }

    // Withdrawn from Discord first: a failure leaves the record in place, so a repeat finishes the job.
    const recordedIds = (ticket[field] ?? []) as string[];
    if (!recordedIds.includes(target.id)) return { outcome: "unchanged", number: ticket.number };
    try {
      await channel.permissionOverwrites.delete(target.id, reason);
    } catch (error) {
      if (discordErrorCode(error) !== DISCORD_UNKNOWN_OVERWRITE) {
        if (wasRefused(error)) throw new TicketConfigError(refusedText);
        throw error;
      }
    }
    await this.updateSupplemental(ticket.id, field, (ids) => ids.filter((id) => id !== target.id));
    log("access_removed");
    return { outcome: "removed", number: ticket.number };
  }

  /** Purpose: find the open ticket for a channel and require its staff or an administrator. */
  private async requireStaffTicketByChannel(guild: Guild, userId: string, channelId: string): Promise<Ticket> {
    if (!isTicketOpeningEnabled(this.env)) throw new TicketConfigError("Ticket access changes are not available yet.");
    const ticket = await this.db.ticket.findFirst({ where: { guildId: guild.id, channelId } });
    const member = await guild.members.fetch({ user: userId, force: true }).catch(() => null);
    if (!member) throw new TicketConfigError("Could not verify your roles. Try again.");
    const authorized =
      member.permissions.has(PermissionFlagsBits.Administrator) ||
      Boolean(ticket?.staffRoleIds.some((roleId) => member.roles.cache.has(roleId)));
    if (!ticket || !authorized) {
      throw new TicketConfigError("Only this ticket's staff or an administrator can change who has access, in the ticket's own channel.");
    }
    if (ticket.status !== "OPEN") throw new TicketConfigError(CLOSING_ACCESS_TEXT);
    return ticket;
  }

  /** Purpose: refuse targets that are protected or unsafe to grant. */
  private async requireAccessTarget(
    guild: Guild,
    ticket: Ticket,
    target: TicketAccessTarget,
    action: "add" | "remove",
  ): Promise<void> {
    const botUserId = guild.client.user?.id;
    if (target.kind === "role") {
      if (target.id === guild.id) throw new TicketConfigError("@everyone cannot be added to or removed from a ticket.");
      if (ticket.staffRoleIds.includes(target.id)) {
        throw new TicketConfigError("That role is already ticket staff, and its access is protected.");
      }
      if (action === "remove") return;
      const role = (await guild.roles.fetch()).get(target.id);
      if (!role) throw new TicketConfigError("That role was not found in this server.");
      if (role.managed) throw new TicketConfigError("Bot and integration roles cannot be added to a ticket.");
      return;
    }
    if (target.id === ticket.openerUserId) {
      throw new TicketConfigError("The ticket opener always has access, and it is protected.");
    }
    if (target.id === botUserId) throw new TicketConfigError("The bot's access to the ticket is protected.");
    if (action === "remove") return;
    const member = await guild.members.fetch({ user: target.id, force: true }).catch(() => null);
    if (!member) throw new TicketConfigError("That user is not a member of this server.");
    if ((member as { user?: { bot?: boolean } }).user?.bot) throw new TicketConfigError("Bots cannot be added to a ticket.");
  }

  /**
   * Purpose: change one supplemental list while the ticket is open, retrying if another change lands
   * first, so concurrent adds are not lost and nothing changes once closing has begun.
   */
  private async updateSupplemental(
    ticketId: string,
    field: "supplementalUserIds" | "supplementalRoleIds",
    change: (ids: string[]) => string[],
  ): Promise<{ changed: boolean }> {
    for (let attempt = 0; attempt < NUMBER_ATTEMPTS; attempt += 1) {
      const ticket = await this.requireTicket(ticketId);
      if (ticket.status !== "OPEN") throw new TicketConfigError(CLOSING_ACCESS_TEXT);
      const before = ((ticket[field] ?? []) as string[]).slice();
      const after = change(before);
      if (after.length === before.length && after.every((id, index) => id === before[index])) return { changed: false };
      const saved = await this.db.ticket.updateMany({
        where: { id: ticketId, status: "OPEN", updatedAt: ticket.updatedAt },
        data: { [field]: after },
      });
      if (saved.count > 0) return { changed: true };
    }
    throw new TicketConfigError("The ticket changed while updating access. Try again.");
  }

  /** Purpose: start closing a ticket, or continue a closure already under way. */
  async close(input: TicketCloseRequest): Promise<TicketCloseResult> {
    const { guild, userId } = input;
    const ticket = await this.authorizeClose(input);
    if (ticket.status === "OPEN") {
      // Checked before the state changes, so a ticket that cannot be archived stays usable.
      await this.requireClosable(guild, ticket);
      const started = await this.db.ticket.updateMany({
        where: { id: ticket.id, status: "OPEN" },
        // Closing now replaces any scheduled deadline.
        data: {
          status: "CLOSING",
          closeRequestedByUserId: userId,
          closeAt: null,
          closeNoticeMessageId: null,
          closeBlockedNoticeAt: null,
          attemptCount: 0,
          lastErrorCode: null,
          // Fences out an open-state repair lease so the closing claim starts clean.
          workClaimToken: null,
          workClaimedAt: null,
        },
      });
      if (started.count > 0) {
        dozzleLog.info(`[ticket] event=close_requested ticket=${ticket.id} guild=${guild.id} actor=${userId}`);
      }
    }
    return this.finishClosure(guild, ticket.id);
  }

  /**
   * Purpose: schedule an open ticket to close later, for its staff. A ticket already scheduled keeps
   * its original deadline. Nothing closes until the caller has posted a notice and recorded it with
   * `confirmCloseNotice`.
   */
  async scheduleClose(input: TicketCloseRequest & { delayMinutes: number }): Promise<TicketScheduleResult> {
    const { guild, userId } = input;
    const ticket = await this.requireStaffTicket(input, "Only this ticket's staff can schedule it to close.", SCHEDULABLE);
    requireMessageContentIntent(guild);
    await this.requireClosable(guild, ticket);
    const closeAt = new Date(this.now().getTime() + input.delayMinutes * 60 * 1000);
    const scheduled = await this.db.ticket.updateMany({
      where: { id: ticket.id, status: { in: SCHEDULABLE }, closeAt: null },
      data: {
        closeAt,
        closeRequestedByUserId: userId,
        closeNoticeMessageId: null,
        closeBlockedNoticeAt: null,
        attemptCount: 0,
        lastErrorCode: null,
      },
    });
    if (scheduled.count > 0) {
      dozzleLog.info(
        `[ticket] event=close_scheduled ticket=${ticket.id} guild=${guild.id} actor=${userId} at=${closeAt.toISOString()}`,
      );
      return { closeAt, alreadyScheduled: false };
    }
    const current = await this.requireTicket(ticket.id);
    if (!SCHEDULABLE.includes(current.status)) throw new TicketConfigError(NOT_OPEN_TEXT);
    // Cancelled between the two reads.
    if (!current.closeAt) throw new TicketConfigError("The schedule just changed. Run the command again.");
    // Asking again also revives a closure that background retries had given up on.
    await this.db.ticket.updateMany({
      where: { id: ticket.id, status: { in: SCHEDULABLE }, closeAt: current.closeAt },
      data: { attemptCount: 0 },
    });
    return { closeAt: current.closeAt, alreadyScheduled: true };
  }

  /** Purpose: record that the ticket was told about the schedule ending at `closeAt`. */
  async confirmCloseNotice(ticketId: string, closeAt: Date, messageId: string): Promise<void> {
    await this.db.ticket.updateMany({
      where: { id: ticketId, status: { in: SCHEDULABLE }, closeAt, closeNoticeMessageId: null },
      data: { closeNoticeMessageId: messageId },
    });
  }

  /**
   * Purpose: drop the schedule ending at `closeAt` if nothing has announced it. Returns false when it
   * was announced, cancelled or replaced in the meantime.
   */
  async discardUnannouncedClose(ticketId: string, closeAt: Date): Promise<boolean> {
    const discarded = await this.db.ticket.updateMany({
      where: { id: ticketId, status: { in: SCHEDULABLE }, closeAt, closeNoticeMessageId: null },
      data: NO_SCHEDULE,
    });
    return discarded.count > 0;
  }

  /**
   * Purpose: cancel the scheduled closure ending at `closeAt`, if it has not started. Returns false
   * when that schedule no longer exists; one that replaced it is left alone.
   */
  async cancelScheduledClose(input: TicketCloseRequest & { closeAt: Date }): Promise<boolean> {
    const ticket = await this.requireStaffTicket(input, "Only this ticket's staff can cancel its closure.", SCHEDULABLE);
    const cancelled = await this.db.ticket.updateMany({
      where: { id: ticket.id, status: { in: SCHEDULABLE }, closeAt: input.closeAt },
      data: NO_SCHEDULE,
    });
    if (cancelled.count === 0) return false;
    dozzleLog.info(`[ticket] event=close_cancelled ticket=${ticket.id} guild=${input.guild.id} actor=${input.userId}`);
    return true;
  }

  /** Purpose: resume a bounded batch of interrupted or due tickets, for startup and the periodic sweep. */
  async recoverPending(client: Client): Promise<void> {
    if (!isTicketOpeningEnabled(this.env) || this.recovering) return;
    this.recovering = true;
    try {
      const stale = new Date(this.now().getTime() - WORK_CLAIM_TTL_MS);
      const pending = await this.db.ticket.findMany({
        where: {
          ...platformGuildAccess.guildFilter(),
          status: "PROVISIONING",
          attemptCount: { lt: RECOVERY_MAX_ATTEMPTS },
          OR: [{ workClaimToken: null }, { workClaimedAt: { lt: stale } }],
        },
        orderBy: { updatedAt: "asc" },
        take: RECOVERY_BATCH_SIZE,
      });
      const closing = await this.db.ticket.findMany({
        where: {
          ...platformGuildAccess.guildFilter(),
          status: "CLOSING",
          attemptCount: { lt: CLOSE_MAX_ATTEMPTS },
          OR: [{ workClaimToken: null }, { workClaimedAt: { lt: stale } }],
        },
        orderBy: { updatedAt: "asc" },
        take: RECOVERY_BATCH_SIZE,
      });
      const due = await this.db.ticket.findMany({
        where: { ...platformGuildAccess.guildFilter(), status: { in: SCHEDULABLE }, closeAt: { lte: this.now() }, attemptCount: { lt: CLOSE_MAX_ATTEMPTS } },
        // Least recently tried first, so one that keeps failing does not hold back the rest.
        orderBy: { updatedAt: "asc" },
        take: RECOVERY_BATCH_SIZE,
      });
      // Soft-closed tickets whose closed-state access or notice is unfinished, or whose reopen was interrupted.
      const softPending = await this.db.ticket.findMany({
        where: {
          ...platformGuildAccess.guildFilter(),
          status: "SOFT_CLOSED",
          OR: [
            { softAccessVerifiedAt: null },
            { softCloseNoticeMessageId: null },
            // A live reopen holds the work lease, so this only reaches interrupted ones.
            { reopenRequestedAt: { not: null } },
          ],
        },
        orderBy: { updatedAt: "asc" },
        take: RECOVERY_BATCH_SIZE,
      });
      // Reopened tickets whose normal controls were not restored yet.
      const controlsPending = await this.db.ticket.findMany({
        where: { ...platformGuildAccess.guildFilter(), status: "OPEN", controlsRestorePendingAt: { not: null } },
        orderBy: { updatedAt: "asc" },
        take: RECOVERY_BATCH_SIZE,
      });
      const handled = new Set<string>();
      for (const ticket of [...pending, ...closing, ...due, ...softPending, ...controlsPending]) {
        if (handled.has(ticket.id) || !platformGuildAccess.allows(ticket.guildId)) continue;
        handled.add(ticket.id);
        const guild = client.guilds.cache.get(ticket.guildId);
        if (!guild) continue;
        const scheduledDue = ticket.closeAt !== null && ticket.closeAt <= this.now() && SCHEDULABLE.includes(ticket.status);
        try {
          const state =
            ticket.status === "CLOSING"
              ? (await this.finishClosure(guild, ticket.id)).outcome
              : scheduledDue
                ? (await this.closeDue(guild, ticket)).outcome
                : ticket.status === "SOFT_CLOSED"
                  ? (await this.reconcileSoftClosed(guild, ticket)).outcome
                  : ticket.status === "OPEN"
                    ? (await this.restoreOpeningControls(guild, ticket.id)) ? "controls_restored" : "controls_pending"
                    : (await this.provision(guild, ticket)).state;
          dozzleLog.info(`[ticket] event=recovery ticket=${ticket.id} state=${state}`);
        } catch (error) {
          dozzleLog.warn(`[ticket] event=recovery_failed ticket=${ticket.id} ${describeTicketError(error)}`);
          // Only a scheduled or deleting closure is announced as blocked, never a soft-close sync.
          if (scheduledDue || ticket.status === "CLOSING") await this.reportBlockedClose(guild, ticket, error);
        }
      }
      // Terminal tickets whose screenshot references were not cleared when they ended.
      for (const ticketId of await this.recruitment.unsettledTerminal(RECOVERY_BATCH_SIZE)) {
        await this.recruitment.settle(ticketId).catch((error: unknown) =>
          dozzleLog.warn(`[ticket] event=settle_retry_failed ticket=${ticketId} ${describeTicketError(error)}`),
        );
      }
      // Review panels whose post or last edit did not finish before a restart.
      for (const panel of await this.recruitment.panelsNeedingSync(RECOVERY_BATCH_SIZE)) {
        const guild = client.guilds.cache.get(panel.guildId);
        if (guild && platformGuildAccess.allows(panel.guildId)) await this.recruitment.syncReviewPanelSafely(guild, panel.ticketId);
      }
      // Applicant progress edits are persisted separately from the staff review panel.
      for (const checklist of await this.recruitment.checklistsNeedingSync(RECOVERY_BATCH_SIZE)) {
        const guild = client.guilds.cache.get(checklist.guildId);
        if (guild && platformGuildAccess.allows(checklist.guildId)) {
          await this.recruitment.syncApplicantChecklistSafely(guild, checklist.ticketId);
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
      runtimeLifecycle.run(() => this.recoverPending(client)).catch((error) =>
        dozzleLog.error(`[ticket] event=recovery_cycle_failed ${describeTicketError(error)}`),
      );
    this.recoveryTimer = runtimeLifecycle.setInterval(run, RECOVERY_INTERVAL_MS);
    void run();
  }

  /**
   * Purpose: start a closure whose deadline has passed, under the same checks as the Close button.
   * A cancellation or replacement that lands first wins, because every write requires the same deadline.
   * A schedule nothing announced, for example after a crash, is dropped instead.
   */
  private async closeDue(guild: Guild, ticket: Ticket): Promise<TicketCloseResult> {
    const closeAt = ticket.closeAt!;
    if (!ticket.closeNoticeMessageId) {
      if (await this.discardUnannouncedClose(ticket.id, closeAt)) {
        dozzleLog.warn(`[ticket] event=close_unannounced_dropped ticket=${ticket.id} guild=${guild.id}`);
        await this.postToTicket(guild, ticket, {
          content:
            "A scheduled close was dropped because its notice was never confirmed. This ticket stays open; run the close command again if it should close.",
        }).catch((error) =>
          dozzleLog.warn(`[ticket] event=dropped_notice_failed ticket=${ticket.id} ${describeTicketError(error)}`),
        );
      }
      return this.closeResult(ticket.id);
    }
    try {
      requireMessageContentIntent(guild);
      await this.requireClosable(guild, ticket);
      if (ticket.status === "SOFT_CLOSED") {
        // The same guarded transition as the Delete Ticket button: it takes the work lease, so it
        // cannot race an active reopen. When it cannot start, the deadline stays and is retried.
        const began = await this.beginDeletionFromSoftClosed(
          guild,
          ticket,
          { closeAt },
          // The notice id stays, marking this closure as a scheduled one.
          { closeAt: null, attemptCount: 0, lastErrorCode: null },
        );
        if (began !== "started") return this.closeResult(ticket.id);
        dozzleLog.info(`[ticket] event=close_due ticket=${ticket.id} guild=${guild.id}`);
        return this.finishClosure(guild, ticket.id);
      }
    } catch (error) {
      await this.db.ticket.updateMany({
        where: { id: ticket.id, status: { in: SCHEDULABLE }, closeAt },
        data: {
          attemptCount: { increment: 1 },
          lastErrorCode: String(discordErrorCode(error) ?? "close_blocked"),
        },
      });
      throw error;
    }
    const started = await this.beginDeletionFromOpen(ticket, { closeAt }, {
      // The notice id stays, marking this closure as a scheduled one.
      closeAt: null,
      attemptCount: 0,
      lastErrorCode: null,
    });
    if (!started) return this.closeResult(ticket.id);
    dozzleLog.info(`[ticket] event=close_due ticket=${ticket.id} guild=${guild.id}`);
    return this.finishClosure(guild, ticket.id);
  }

  /**
   * Purpose: tell the ticket, once, that its scheduled close is blocked. Manual closes are not
   * reported here because whoever pressed Close already saw the reason.
   */
  private async reportBlockedClose(guild: Guild, attempted: Ticket, cause: unknown): Promise<void> {
    try {
      const ticket = await this.requireTicket(attempted.id);
      if (!ticket.closeNoticeMessageId || ticket.closeBlockedNoticeAt) return;
      if (!SCHEDULABLE.includes(ticket.status) && ticket.status !== "CLOSING") return;
      // A schedule that replaced the attempted one has not been tried yet.
      if (ticket.status !== "CLOSING" && ticket.closeAt?.getTime() !== attempted.closeAt?.getTime()) return;
      // Claimed before sending, so overlapping workers post one notice between them.
      const claimedAt = this.now();
      const claimed = await this.db.ticket.updateMany({
        where: {
          id: ticket.id,
          status: ticket.status,
          closeBlockedNoticeAt: null,
          ...(ticket.status !== "CLOSING" ? { closeAt: ticket.closeAt } : {}),
        },
        data: { closeBlockedNoticeAt: claimedAt },
      });
      if (claimed.count === 0) return;
      const reason =
        cause instanceof TicketConfigError ? cause.message : "Please check the ticket and the bot's permissions.";
      try {
        await this.postToTicket(guild, ticket, {
          content: `Dusk could not close this ticket as scheduled. ${reason}\nOnce that is fixed, press **Close** if it has not closed on its own.`,
          components: ticket.status !== "CLOSING" && ticket.closeAt ? [buildCancelCloseRow(ticket.id, ticket.closeAt)] : [],
        });
      } catch (error) {
        await this.db.ticket.updateMany({
          where: { id: ticket.id, closeBlockedNoticeAt: claimedAt },
          data: { closeBlockedNoticeAt: null },
        });
        throw error;
      }
    } catch (error) {
      dozzleLog.warn(`[ticket] event=blocked_notice_failed ticket=${attempted.id} ${describeTicketError(error)}`);
    }
  }

  /** Purpose: post a notice that pings nobody in a ticket's channel. */
  private async postToTicket(
    guild: Guild,
    ticket: Ticket,
    payload: { content: string; components?: ReturnType<typeof buildCancelCloseRow>[] },
  ): Promise<void> {
    const channel = await this.requireChannel(guild, ticket);
    await channel.send({ ...payload, allowedMentions: { parse: [] } });
  }

  /** Purpose: load an open ticket on behalf of its staff or an administrator, checking current roles. */
  private async requireStaffTicket(
    input: TicketCloseRequest,
    refusal: string,
    statuses: TicketStatus[] = ["OPEN"],
  ): Promise<Ticket> {
    const { guild, userId } = input;
    if (!isTicketOpeningEnabled(this.env)) throw new TicketConfigError("Ticket closing is not available yet.");
    const ticket = await this.db.ticket.findFirst({ where: { id: input.ticketId, guildId: guild.id } });
    if (!ticket || ticket.channelId !== input.channelId) throw new TicketConfigError(STALE_CLAIM_TEXT);
    if (!statuses.includes(ticket.status)) throw new TicketConfigError(NOT_OPEN_TEXT);
    const member = await guild.members.fetch({ user: userId, force: true }).catch(() => null);
    if (!member) throw new TicketConfigError("Could not verify your roles. Try again.");
    const authorized =
      member.permissions.has(PermissionFlagsBits.Administrator) ||
      ticket.staffRoleIds.some((roleId) => member.roles.cache.has(roleId));
    if (!authorized) throw new TicketConfigError(refusal);
    return ticket;
  }

  /** Purpose: confirm a ticket could be archived and deleted as things stand. */
  private async requireClosable(guild: Guild, ticket: Ticket): Promise<void> {
    await this.requireArchiveDestination(guild, ticket);
    const channel = await this.requireChannel(guild, ticket);
    this.requireTicketIdentity(guild, ticket, channel);
    await requireClosingPermissions(guild, channel);
    await requireNoThreads(channel);
  }

  /**
   * Purpose: answer a repeat request. Returns null when the ticket's channel was deleted, after
   * releasing the member to open a new one.
   */
  private async resumeExisting(guild: Guild, ticket: Ticket): Promise<TicketOpenResult | null> {
    // A closing ticket is finished by closure, which knows whether its transcript was saved.
    if (ticket.status !== "CLOSING" && ticket.channelId && (await this.isChannelDeleted(guild, ticket.channelId))) {
      await this.releaseDeleted(ticket);
      return null;
    }
    // A soft-closed ticket keeps the member's reservation: no duplicate is made, and the channel is not revealed.
    if (ticket.status === "SOFT_CLOSED") return { outcome: "closed", number: ticket.number, channelId: null };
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
      requireMessageContentIntent(guild);
      const config = await this.db.ticketGuildConfig.findUnique({ where: { guildId: guild.id } });
      if (!config) throw new TicketConfigError("Ticket setup is missing.");
      const routing = effectiveTranscriptRouting(config, type);
      await requireRestrictedTranscriptChannel(guild, routing.channelId, routing.viewerRoleIds);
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

  /** Purpose: take the exclusive work claim on a ticket in one state, or null if another worker has it. */
  private async acquire(
    ticketId: string,
    status: "PROVISIONING" | "CLOSING" | "SOFT_CLOSED" | "OPEN",
    extra: Prisma.TicketWhereInput = {},
  ): Promise<{ token: string; hold: Hold; release: () => Promise<void> } | null> {
    const token = randomUUID();
    const startedAt = this.now();
    const claimed = await this.db.ticket.updateMany({
      where: {
        id: ticketId,
        status,
        AND: [
          extra,
          {
            OR: [
              { workClaimToken: null },
              { workClaimedAt: { lt: new Date(startedAt.getTime() - WORK_CLAIM_TTL_MS) } },
            ],
          },
        ],
      },
      data: { workClaimToken: token, workClaimedAt: startedAt },
    });
    if (claimed.count === 0) return null;
    return {
      token,
      hold: async (data, where = {}) => {
        const held = await this.db.ticket.updateMany({
          where: { id: ticketId, status, workClaimToken: token, ...where },
          data: { workClaimedAt: this.now(), ...data },
        });
        if (held.count === 0) throw new SupersededError();
      },
      release: async () => {
        await this.db.ticket.updateMany({
          where: { id: ticketId, workClaimToken: token },
          data: { workClaimToken: null, workClaimedAt: null },
        });
      },
    };
  }

  /** Purpose: finish creating one ticket's channel and opening message under an exclusive work claim. */
  private async provision(guild: Guild, ticket: Ticket): Promise<ProvisionResult> {
    const work = await this.acquire(ticket.id, "PROVISIONING");
    if (!work) {
      const current = await this.requireTicket(ticket.id);
      return { state: current.status === "OPEN" ? "open" : "pending", ticket: current };
    }
    const { token, hold } = work;

    try {
      // A ticket that could not be archived must not be opened, including by recovery.
      requireMessageContentIntent(guild);
      const current = await this.requireTicket(ticket.id);
      const type = await this.db.ticketType.findFirst({ where: { id: current.typeId, guildId: guild.id } });
      if (!type) throw new TicketConfigError(MISCONFIGURED_TEXT);
      const requestedName = !current.channelId ? await this.ensureChannel(guild, current, type, hold) : null;
      const reserved = await this.requireTicket(ticket.id);
      if (reserved.channelId) {
        // New, recovered and previously recorded channels are all checked against Discord's current state.
        const channel = await this.requireChannel(guild, reserved);
        await this.requireSafeChannel(guild, reserved, channel);
        if (requestedName) this.correctChannelName(channel, reserved, requestedName);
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
        `[ticket] event=provision_failed ticket=${ticket.id} guild=${guild.id} ${describeTicketError(error)}`,
      );
      if (error instanceof TicketConfigError) throw error;
      throw new TicketConfigError("Your ticket could not be set up right now. Select the ticket type again shortly.");
    } finally {
      await work.release();
    }
  }

  /** Purpose: save the transcript, then remove the channel, under an exclusive work claim. */
  private async finishClosure(guild: Guild, ticketId: string): Promise<TicketCloseResult> {
    const work = await this.acquire(ticketId, "CLOSING");
    if (!work) return this.closeResult(ticketId);
    try {
      requireMessageContentIntent(guild);
      const ticket = await this.requireTicket(ticketId);
      let channel: TextChannel | null = null;
      try {
        const fetched = await guild.channels.fetch(ticket.channelId!, { force: true });
        channel = fetched as TextChannel | null;
      } catch (error) {
        if (discordErrorCode(error) !== DISCORD_UNKNOWN_CHANNEL) throw error;
        await this.finishWithoutChannel(guild, ticket, work.hold);
        return await this.closeResult(ticketId);
      }
      if (!channel) throw new TicketConfigError(`Could not check the ticket channel. ${KEPT_TEXT}`);
      this.requireTicketIdentity(guild, ticket, channel);
      await requireClosingPermissions(guild, channel);

      for (let round = 0; round < CAPTURE_ROUNDS; round += 1) {
        // Temporary screenshot copies are deleted before the transcript is captured and the channel
        // removed. A failure keeps the ticket closing and retried; the channel is never deleted over it.
        await this.recruitment.cleanupEvidence(guild, ticket, channel);
        await this.ensureArchive(guild, await this.requireTicket(ticketId), channel, work.hold);
        const archived = await this.requireTicket(ticketId);
        if (!archived.transcriptMessageId) return await this.closeResult(ticketId);
        if (await this.deleteIfArchived(guild, archived, work.hold)) return await this.closeResult(ticketId);
        await work.hold(NO_ARCHIVE);
        dozzleLog.warn(`[ticket] event=transcript_outdated ticket=${ticketId}`);
      }
      throw new TicketConfigError(
        `Messages in this ticket are still changing, so it could not be deleted. ${KEPT_TEXT} It will be retried.`,
      );
    } catch (error) {
      if (error instanceof SupersededError) return this.closeResult(ticketId);
      const code = discordErrorCode(error);
      await this.db.ticket.updateMany({
        where: { id: ticketId, status: "CLOSING", workClaimToken: work.token },
        // Waiting for an in-flight upload is not a failed attempt, so it never exhausts the retries.
        data: error instanceof EvidenceUploadPendingError
          ? { lastErrorCode: "upload_in_flight" }
          : { attemptCount: { increment: 1 }, lastErrorCode: String(code ?? "close_failed") },
      });
      // Only the code is logged: Discord errors can echo the request, which holds ticket content.
      const reason = error instanceof TicketConfigError ? error.message : `code=${code ?? "unknown"}`;
      dozzleLog.warn(`[ticket] event=close_failed ticket=${ticketId} guild=${guild.id} reason=${reason}`);
      if (error instanceof TicketConfigError) throw error;
      throw new TicketConfigError(`Closing did not finish. ${KEPT_TEXT} It will be retried.`);
    } finally {
      await work.release();
    }
  }

  /**
   * Purpose: the only path that deletes a ticket channel. Immediately beforehand it re-reads from
   * Discord the channel, the recorded archive, the threads and the whole history. Returns false when
   * the archive is missing or no longer matches the history, so it must be captured again; throws
   * when the channel must be kept as it is.
   */
  private async deleteIfArchived(guild: Guild, ticket: Ticket, hold: Hold): Promise<boolean> {
    const channel = (await guild.channels.fetch(ticket.channelId!, { force: true })) as TextChannel | null;
    if (!channel) throw new TicketConfigError(`Could not check the ticket channel. ${KEPT_TEXT}`);
    this.requireTicketIdentity(guild, ticket, channel);
    await requireClosingPermissions(guild, channel);
    await lockTicketChannel(guild, channel);
    const digest = await this.readRecordedArchive(guild, ticket);
    if (!digest) return false;
    await requireNoThreads(channel);
    // Read last, to leave as little time as possible for anything to be posted unnoticed.
    const history = await readTicketHistory(channel, () => hold({}), {
      ticket,
      verification: await this.loadVerification(ticket.id),
    });
    if (history.digest !== digest) return false;

    // Renewing the claim here stops a superseded worker before the irreversible step.
    await hold({});
    try {
      await channel.delete(`Ticket #${ticket.number} closed`);
    } catch (error) {
      if (discordErrorCode(error) !== DISCORD_UNKNOWN_CHANNEL) {
        dozzleLog.warn(
          `[ticket] event=channel_delete_failed ticket=${ticket.id} code=${discordErrorCode(error) ?? "unknown"}`,
        );
        throw new TicketConfigError("The transcript is saved, but the channel could not be deleted. It will be retried.");
      }
    }
    await this.markClosed(ticket, hold);
    return true;
  }

  /** Purpose: describe where a closure stands now. */
  private async closeResult(ticketId: string): Promise<TicketCloseResult> {
    const ticket = await this.requireTicket(ticketId);
    return { outcome: ticket.status === "CLOSED" ? "closed" : "pending", number: ticket.number };
  }

  /**
   * Purpose: record exactly one transcript upload. An unconfirmed upload is looked for in the log
   * channel and not repeated until it has had time to arrive.
   */
  private async ensureArchive(guild: Guild, ticket: Ticket, channel: TextChannel, hold: Hold): Promise<void> {
    if (ticket.transcriptMessageId) return;
    // While CLOSING, `closeAt` is when the latest upload to `transcriptChannelId` was started.
    if (ticket.transcriptChannelId && ticket.closeAt) {
      const found = await findArchiveMessage(guild, ticket.transcriptChannelId, ticket, ticket.closeAt);
      if (found) {
        await hold({ transcriptMessageId: found.id });
        dozzleLog.info(`[ticket] event=transcript_recovered ticket=${ticket.id}`);
        return;
      }
      if (this.now().getTime() - ticket.closeAt.getTime() < CREATE_SETTLE_MS) return;
    }

    await this.requireArchiveDestination(guild, ticket);
    await requireNoThreads(channel);
    await lockTicketChannel(guild, channel);
    // Persisted decisions only (no live name lookups); recruitment writes need an OPEN ticket, so they are stable while closing.
    const file = await captureTranscript(channel, ticket, () => hold({}), await this.loadVerification(ticket.id));
    // Checked again immediately before uploading, since reading a long ticket takes a while.
    const { channel: destination, viewerRoleIds } = await this.requireArchiveDestination(guild, ticket);
    // The audience is fixed with the destination, so later routing changes never widen who may read it.
    await hold({ transcriptChannelId: destination.id, transcriptViewerRoleIds: viewerRoleIds, closeAt: this.now() });
    let message: Message;
    try {
      message = await destination.send({
        content: `Ticket #${ticket.number} transcript · opened by <@${ticket.openerUserId}> · closed by <@${ticket.closeRequestedByUserId}>`,
        files: [{ attachment: file.data, name: file.name }],
        components: [buildOpenTranscriptRow(ticket.id)],
        allowedMentions: { parse: [] },
      });
    } catch (error) {
      if (!wasRefused(error)) {
        dozzleLog.warn(`[ticket] event=transcript_unconfirmed ticket=${ticket.id}`);
        return;
      }
      await hold({ transcriptChannelId: null, transcriptViewerRoleIds: [], closeAt: null });
      dozzleLog.warn(
        `[ticket] event=transcript_refused ticket=${ticket.id} code=${discordErrorCode(error) ?? "unknown"}`,
      );
      throw new TicketConfigError(`Discord refused the transcript upload. ${KEPT_TEXT}`);
    }
    await hold({ transcriptMessageId: message.id });
  }

  /** Purpose: the persisted verification records the transcript and its digest are built from. */
  private loadVerification(ticketId: string) {
    return this.db.ticketRecruitmentAccount.findMany({ where: { ticketId }, orderBy: { playerTag: "asc" } });
  }

  /**
   * Purpose: require the ticket type's effective transcript channel (its own override, else the
   * guild default) to exist and still be restricted to that type's transcript staff. An unusable
   * override fails the close; it never falls back to the default channel.
   */
  private async requireArchiveDestination(
    guild: Guild,
    ticket: Ticket,
  ): Promise<{ channel: TextChannel; viewerRoleIds: string[] }> {
    const config = await this.db.ticketGuildConfig.findUnique({ where: { guildId: guild.id } });
    const type = await this.db.ticketType.findUnique({ where: { id: ticket.typeId } });
    try {
      if (!config || !type) throw new TicketConfigError("Ticket setup is missing.");
      const routing = effectiveTranscriptRouting(config, type);
      const channel = await requireRestrictedTranscriptChannel(guild, routing.channelId, routing.viewerRoleIds);
      return { channel, viewerRoleIds: routing.viewerRoleIds };
    } catch (error) {
      if (!(error instanceof TicketConfigError)) throw error;
      dozzleLog.warn(`[ticket] event=archive_unsafe guild=${guild.id} type=${ticket.typeId} reason=${error.message}`);
      throw new TicketConfigError(
        `The transcript channel for this ticket type is not set up safely, so the ticket cannot be closed. Please ask a server admin to check \`/ticket setup\` and the type's transcript settings. ${KEPT_TEXT}`,
      );
    }
  }

  /** Purpose: never archive or delete a channel that is not tagged as this ticket's. */
  private requireTicketIdentity(guild: Guild, ticket: Ticket, channel: TextChannel): void {
    if (channel.guildId === guild.id && channel.topic === ticketChannelTopic(ticket.id)) return;
    throw new TicketConfigError(
      `This channel is no longer tagged as ticket #${ticket.number}, so it will not be archived or deleted. Please ask a server admin to restore its topic to \`${ticketChannelTopic(ticket.id)}\`.`,
    );
  }

  /**
   * Purpose: fetch the recorded transcript and return its history digest, or null when it no longer
   * exists. Throws when it cannot be trusted or checked: the destination is not the configured one,
   * is no longer restricted, or cannot be read.
   */
  private async readRecordedArchive(guild: Guild, ticket: Ticket): Promise<string | null> {
    try {
      await guild.channels.fetch(ticket.transcriptChannelId!, { force: true });
    } catch (error) {
      if (discordErrorCode(error) === DISCORD_UNKNOWN_CHANNEL) return null;
      throw error;
    }
    const { channel: destination } = await this.requireArchiveDestination(guild, ticket);
    if (destination.id !== ticket.transcriptChannelId) {
      throw new TicketConfigError(
        `The transcript channel setting changed after this ticket's transcript was saved. Please ask a server admin to set it back to <#${ticket.transcriptChannelId}>. ${KEPT_TEXT}`,
      );
    }
    let message: Message;
    try {
      message = await destination.messages.fetch({ message: ticket.transcriptMessageId!, force: true });
    } catch (error) {
      if (discordErrorCode(error) === DISCORD_UNKNOWN_MESSAGE) return null;
      throw error;
    }
    return readArchiveDigest(message, guild.client.user?.id ?? "", ticket);
  }

  /** Purpose: settle a closing ticket whose channel is already gone. */
  private async finishWithoutChannel(guild: Guild, ticket: Ticket, hold: Hold): Promise<void> {
    if (!ticket.transcriptMessageId && ticket.transcriptChannelId && ticket.closeAt) {
      const found = await findArchiveMessage(guild, ticket.transcriptChannelId, ticket, ticket.closeAt);
      if (found) await hold({ transcriptMessageId: found.id });
      else if (this.now().getTime() - ticket.closeAt.getTime() < CREATE_SETTLE_MS) return;
    }
    const current = await this.requireTicket(ticket.id);
    if (!current.transcriptMessageId) await this.fail(ticket.id, "channel_deleted_before_archive", hold);
    else if (await this.readRecordedArchive(guild, current)) await this.markClosed(current, hold);
    else await this.fail(ticket.id, "archive_missing", hold);
  }

  /** Purpose: close an archived ticket and let the member open another of this type. */
  private async markClosed(ticket: Ticket, hold: Hold): Promise<void> {
    await hold({
      status: "CLOSED",
      openKey: null,
      closedAt: this.now(),
      closedByUserId: ticket.closeRequestedByUserId,
      lastErrorCode: null,
    });
    await this.forgetEvidence(ticket.id);
    dozzleLog.info(`[ticket] event=closed ticket=${ticket.id} guild=${ticket.guildId}`);
  }

  /**
   * Purpose: record the ticket's channel, adopting or creating it. Records nothing while an earlier
   * unconfirmed create may still appear, so a second channel is never requested blindly.
   */
  private async ensureChannel(guild: Guild, ticket: Ticket, type: TicketType, hold: Hold): Promise<string | null> {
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
        return null;
      }
      if (this.now().getTime() - ticket.channelRequestedAt.getTime() < CREATE_SETTLE_MS) return null;
    }

    // Setup may have changed since the ticket was reserved, so check it all again before creating.
    if (!type.enabled || !(await this.hasIntro(type))) {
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

    const requestedName = renderTicketChannelName(type.nameTemplate, {
      number: ticket.number,
      type: type.key,
      username: ticket.openerUsername,
    });
    await hold({ channelRequestedAt: this.now() });
    let channel: TextChannel;
    try {
      channel = await guild.channels.create({
        name: requestedName,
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
        dozzleLog.warn(`[ticket] event=channel_unconfirmed ticket=${ticket.id} ${describeTicketError(error)}`);
        return null;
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
    return requestedName;
  }

  /** Purpose: try one cosmetic correction for a safely verified channel created by this provisioning pass. */
  private correctChannelName(channel: TextChannel, ticket: Ticket, requestedName: string): void {
    if (channel.name === requestedName) return;
    const logRenameFailure = (error: unknown) => {
      dozzleLog.warn(
        `[ticket] event=channel_rename_failed ticket=${ticket.id} channel=${channel.id} ${describeTicketError(error)}`,
      );
    };
    try {
      void channel
        .setName(requestedName, `Ticket #${ticket.number}: apply configured channel name`)
        .then((renamed) => {
          if (renamed.name !== requestedName) {
            dozzleLog.warn(
              `[ticket] event=channel_rename_unverified ticket=${ticket.id} channel=${channel.id}`,
            );
            return;
          }
          dozzleLog.info(`[ticket] event=channel_renamed ticket=${ticket.id} channel=${channel.id}`);
        })
        .catch(logRenameFailure);
    } catch (error) {
      logRenameFailure(error);
    }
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

  /** Purpose: whether a type has anything to post as its intro: configured embeds or a legacy opening message. */
  private async hasIntro(type: TicketType): Promise<boolean> {
    return Boolean(type.openingBody) || (await this.db.ticketEmbed.count({ where: { typeId: type.id } })) > 0;
  }

  /** Purpose: post the opening message once and mark the ticket open. */
  private async ensureOpeningMessage(
    guild: Guild,
    ticket: Ticket,
    type: TicketType,
    channel: TextChannel,
    hold: Hold,
  ): Promise<void> {
    const opened = async (message: Message) => {
      await hold({ openingMessageId: message.id, openingRequestedAt: null, status: "OPEN", lastErrorCode: null });
      this.pinOpeningMessage(guild, ticket, channel, message);
    };
    if (ticket.openingRequestedAt) {
      const found = await this.findOpeningMessage(guild, channel, ticket.number);
      if (found) {
        await opened(found);
        return;
      }
      if (this.now().getTime() - ticket.openingRequestedAt.getTime() < CREATE_SETTLE_MS) return;
    }

    const roles = await guild.roles.fetch();
    const introEmbeds = await this.db.ticketEmbed.findMany({
      where: { typeId: type.id },
      orderBy: [...TICKET_EMBED_ORDER],
    });
    const config = await this.db.ticketGuildConfig.findUnique({ where: { guildId: guild.id } });
    const payload = buildOpeningPayload(
      ticket,
      type,
      type.mentionRoleIds.filter((roleId) => roles.has(roleId)),
      introEmbeds,
      config?.defaultEmbedColor ?? null,
    );
    await hold({ openingRequestedAt: this.now() });
    let message: Message;
    try {
      message = await channel.send(payload);
    } catch (error) {
      if (!wasRefused(error)) {
        dozzleLog.warn(`[ticket] event=opening_unconfirmed ticket=${ticket.id} ${describeTicketError(error)}`);
        return;
      }
      await hold({ openingRequestedAt: null });
      throw new TicketConfigError(
        `Your ticket channel is <#${channel.id}>, but its welcome message was refused. Please ask a server admin to check this ticket type.`,
      );
    }
    await opened(message);
  }

  /** Purpose: request one best-effort pin after the opening message id and OPEN state are recorded. */
  private pinOpeningMessage(guild: Guild, ticket: Ticket, channel: TextChannel, message: Message): void {
    if (message.pinned) return;
    const botMember = guild.members.me;
    const effectivePermissions = botMember ? channel.permissionsFor(botMember) : null;
    if (
      !effectivePermissions ||
      (!effectivePermissions.has(PermissionFlagsBits.PinMessages) &&
        !effectivePermissions.has(PermissionFlagsBits.ManageMessages))
    ) {
      dozzleLog.warn(`[ticket] event=opening_pin_skipped ticket=${ticket.id} channel=${channel.id} reason=permission_missing`);
      return;
    }
    try {
      void message
        .pin()
        .then(() => dozzleLog.info(`[ticket] event=opening_pinned ticket=${ticket.id} channel=${channel.id} message=${message.id}`))
        .catch((error: unknown) =>
          dozzleLog.warn(
            `[ticket] event=opening_pin_failed ticket=${ticket.id} channel=${channel.id} message=${message.id} ${describeTicketError(error)}`,
          ),
        );
    } catch (error) {
      dozzleLog.warn(
        `[ticket] event=opening_pin_failed ticket=${ticket.id} channel=${channel.id} message=${message.id} ${describeTicketError(error)}`,
      );
    }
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
    await this.forgetEvidence(ticketId);
    dozzleLog.warn(`[ticket] event=failed ticket=${ticketId} reason=${code}`);
  }

  /** Purpose: drop screenshot references once a ticket can no longer hold their copies; best effort. */
  private async forgetEvidence(ticketId: string): Promise<void> {
    await this.recruitment.settle(ticketId).catch((error: unknown) => {
      dozzleLog.warn(`[ticket] event=evidence_reference_clear_failed ticket=${ticketId} ${describeTicketError(error)}`);
    });
  }

  /** Purpose: retire a ticket whose channel no longer exists. It has no transcript, so it is not CLOSED. */
  private async releaseDeleted(ticket: Ticket): Promise<void> {
    const released = await this.db.ticket.updateMany({
      where: { id: ticket.id, status: ticket.status, openKey: { not: null } },
      data: { status: "FAILED", openKey: null, lastErrorCode: "channel_deleted" },
    });
    if (released.count > 0) dozzleLog.warn(`[ticket] event=failed ticket=${ticket.id} reason=channel_deleted`);
    await this.forgetEvidence(ticket.id);
  }

  /** Purpose: reload a ticket that must exist. */
  private async requireTicket(ticketId: string): Promise<Ticket> {
    const ticket = await this.db.ticket.findUnique({ where: { id: ticketId } });
    if (!ticket) throw new Error(`Ticket ${ticketId} not found`);
    return ticket;
  }
}

export const ticketLifecycleService = new TicketLifecycleService();
