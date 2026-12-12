/**
 * Purpose: staff lookup of ticket history and the sole writer of ticket-to-player associations. Only
 * saved metadata is searched; transcript contents are never read.
 */
import type { Prisma, Ticket, TicketPlayer } from "@prisma/client";
import { PermissionFlagsBits, type Guild, type GuildMember } from "discord.js";
import { dozzleLog } from "../../helper/dozzleLogger";
import { prisma } from "../../prisma";
import { normalizePlayerTag } from "../PlayerLinkService";
import { isTicketOpeningEnabled } from "./ticketAvailability";
import { readArchiveDigest } from "./ticketArchive";
import { redactLinks } from "./ticketTranscript";
import { effectiveTranscriptRouting } from "./ticketTranscriptRouting";
import { TicketConfigError } from "./ticketValidation";

const SEARCH_BATCH_SIZE = 100;
/** Bounds how much history one search reads while skipping tickets the member may not see. */
const SEARCH_MAX_BATCHES = 10;

export const TICKET_SEARCH_LIMITS = { results: 10, query: 100, playersPerTicket: 50, playerName: 50 } as const;

/** The only characters Clash of Clans uses in tags. */
const PLAYER_TAG_PATTERN = /^#[0289PYLQGRJCUV]{3,12}$/;
const DISABLED_TEXT = "Ticket search and player links are not available yet.";

export type TicketSearchDb = Pick<
  typeof prisma,
  "ticket" | "ticketPlayer" | "ticketGuildConfig" | "ticketType" | "playerCurrent" | "playerLink" | "fwaPlayerCatalog"
>;

export type TicketSearchHit = Ticket & { players: TicketPlayer[] };

/** Purpose: identify the ticket a player command is about: by number, or the channel it was run in. */
export type TicketTarget = { number: number | null; channelId: string };

/** Purpose: read a value as a player tag, or null when it cannot be one. */
function asPlayerTag(value: string): string | null {
  const tag = normalizePlayerTag(value);
  return PLAYER_TAG_PATTERN.test(tag) ? tag : null;
}

/** Purpose: build the alternatives one query can match. */
function searchClauses(query: string): Prisma.TicketWhereInput[] {
  const userId = /^(?:<@!?(\d{15,22})>|(\d{15,22}))$/.exec(query);
  if (userId) return [{ openerUserId: userId[1] ?? userId[2] }];
  const clauses: Prisma.TicketWhereInput[] = [];
  const number = /^#?(\d{1,9})$/.exec(query);
  if (number) clauses.push({ number: Number(number[1]) });
  const tag = /\s/.test(query) ? null : asPlayerTag(query);
  if (tag) clauses.push({ players: { some: { playerTag: tag } } });
  if (query.length >= 2 && !query.startsWith("#")) {
    // Prisma passes `%` and `_` through as wildcards, and both are ordinary characters in names.
    const literal = query.replace(/^@/, "").replace(/[\\%_]/g, "\\$&");
    const contains = { contains: literal, mode: "insensitive" as const };
    clauses.push(
      { openerUsername: contains },
      { openerDisplayName: contains },
      { players: { some: { playerName: contains } } },
    );
  }
  return clauses;
}

export class TicketSearchService {
  /** Purpose: initialize with injectable persistence and environment. */
  constructor(
    private readonly db: TicketSearchDb = prisma,
    private readonly env: NodeJS.ProcessEnv = process.env,
  ) {}

  /**
   * Purpose: search one guild's tickets, newest first. Limited to the roles that may read
   * transcripts, and administrators.
   */
  async search(
    guild: Guild,
    userId: string,
    rawQuery: string,
  ): Promise<{ hits: TicketSearchHit[]; more: boolean }> {
    if (!isTicketOpeningEnabled(this.env)) throw new TicketConfigError(DISABLED_TEXT);
    const member = await this.requireMember(guild, userId);
    // Access is per ticket, from the audience that ticket's archive was written for: the roles
    // recorded when its upload started (never today's routing), plus real access to that channel.
    // Tickets the member may not read are skipped while paging, so they are never listed or counted.
    const access = await this.accessFor(guild, member);
    if (!access.any) throw new TicketConfigError("Only transcript staff can search tickets.");
    const query = rawQuery.trim().slice(0, TICKET_SEARCH_LIMITS.query);
    const clauses = searchClauses(query);
    if (clauses.length === 0) {
      throw new TicketConfigError(
        "Search by ticket number, Discord username, display name or user ID, or an associated player name or tag.",
      );
    }
    const readable: TicketSearchHit[] = [];
    let before: number | undefined;
    for (let batch = 0; batch < SEARCH_MAX_BATCHES; batch += 1) {
      const rows = await this.db.ticket.findMany({
        where: { guildId: guild.id, OR: clauses, ...(before === undefined ? {} : { number: { lt: before } }) },
        include: { players: { orderBy: { createdAt: "asc" } } },
        orderBy: { number: "desc" },
        take: SEARCH_BATCH_SIZE,
      });
      for (const row of rows) {
        if (await access.canRead(row)) readable.push(row);
        if (readable.length > TICKET_SEARCH_LIMITS.results) break;
      }
      if (readable.length > TICKET_SEARCH_LIMITS.results || rows.length < SEARCH_BATCH_SIZE) break;
      before = rows[rows.length - 1]!.number;
    }
    return {
      hits: readable.slice(0, TICKET_SEARCH_LIMITS.results),
      more: readable.length > TICKET_SEARCH_LIMITS.results,
    };
  }

  /** Purpose: associate a player with a ticket, naming them from saved player data when not given. */
  async addPlayer(
    guild: Guild,
    userId: string,
    target: TicketTarget,
    rawTag: string,
    rawName: string | null,
  ): Promise<{ number: number; playerTag: string; playerName: string | null }> {
    const ticket = await this.requireManagedTicket(guild, userId, target);
    const playerTag = asPlayerTag(rawTag);
    if (!playerTag) throw new TicketConfigError("That is not a valid player tag.");
    const existing = await this.db.ticketPlayer.findMany({ where: { ticketId: ticket.id } });
    if (
      existing.length >= TICKET_SEARCH_LIMITS.playersPerTicket &&
      !existing.some((row) => row.playerTag === playerTag)
    ) {
      throw new TicketConfigError(`A ticket holds at most ${TICKET_SEARCH_LIMITS.playersPerTicket} players.`);
    }
    // Links, including pasted image links, are never stored.
    const given = redactLinks(rawName?.trim() ?? "").slice(0, TICKET_SEARCH_LIMITS.playerName);
    const playerName = given || (await this.lookUpName(playerTag));
    await this.db.ticketPlayer.upsert({
      where: { ticketId_playerTag: { ticketId: ticket.id, playerTag } },
      create: { ticketId: ticket.id, playerTag, playerName, addedByUserId: userId },
      // Adding again never erases a name that is already saved.
      update: playerName ? { playerName } : {},
    });
    dozzleLog.info(`[ticket] event=player_added ticket=${ticket.id} tag=${playerTag} actor=${userId}`);
    return { number: ticket.number, playerTag, playerName };
  }

  /** Purpose: remove a player association. */
  async removePlayer(
    guild: Guild,
    userId: string,
    target: TicketTarget,
    rawTag: string,
  ): Promise<{ number: number; playerTag: string }> {
    const ticket = await this.requireManagedTicket(guild, userId, target);
    const playerTag = normalizePlayerTag(rawTag);
    const removed = await this.db.ticketPlayer.deleteMany({ where: { ticketId: ticket.id, playerTag } });
    if (removed.count === 0) throw new TicketConfigError(`That player is not linked to ticket #${ticket.number}.`);
    dozzleLog.info(`[ticket] event=player_removed ticket=${ticket.id} tag=${playerTag} actor=${userId}`);
    return { number: ticket.number, playerTag };
  }

  /**
   * Purpose: find the ticket for a player command and require its staff, transcript staff or an
   * administrator. Anyone else gets the same answer whether or not the ticket exists.
   */
  private async requireManagedTicket(guild: Guild, userId: string, target: TicketTarget): Promise<Ticket> {
    if (!isTicketOpeningEnabled(this.env)) throw new TicketConfigError(DISABLED_TEXT);
    const member = await this.requireMember(guild, userId);
    const ticket = await this.db.ticket.findFirst({
      where:
        target.number !== null
          ? { guildId: guild.id, number: target.number }
          : { guildId: guild.id, channelId: target.channelId },
    });
    const access = await this.accessFor(guild, member);
    // Active tickets stay open to their own staff when they act inside the ticket's own channel. Once an archive exists, managing the ticket needs
    // the archive's audience and real access to its channel, like search.
    const staff = Boolean(ticket?.staffRoleIds.some((roleId) => member.roles.cache.has(roleId)));
    const allowed = ticket
      ? (await access.canRead(ticket)) || (staff && !ticket.transcriptChannelId && ticket.channelId !== null && ticket.channelId === target.channelId)
      : access.any;
    // Whether a ticket exists is only revealed to someone who may manage it (or administrators):
    // everyone else gets one answer for "not yours" and "not found".
    if (!allowed || (!ticket && !access.admin)) {
      throw new TicketConfigError(
        "Only ticket staff can manage a ticket's players. Check the ticket number, or run this in the ticket's channel.",
      );
    }
    if (!ticket) {
      throw new TicketConfigError(
        target.number !== null
          ? `There is no ticket #${target.number}.`
          : "Run this in a ticket channel, or give the ticket number.",
      );
    }
    return ticket;
  }

  /**
   * Purpose: for the Download Transcript button. Re-checks, on every press, that the member may read this
   * ticket's archive, then re-reads the archive message from Discord and returns its current
   * attachment URL (Discord CDN links are signed and expire, so none is ever stored). Anyone not
   * allowed gets the same answer as for a missing archive.
   */
  async resolveTranscriptLink(guild: Guild, userId: string, ticketId: string): Promise<{ number: number; url: string; name: string }> {
    const denied = new TicketConfigError("That transcript is not available to you, or no longer exists.");
    if (!isTicketOpeningEnabled(this.env)) throw new TicketConfigError(DISABLED_TEXT);
    const member = await this.requireMember(guild, userId);
    const ticket = await this.db.ticket.findFirst({ where: { id: ticketId, guildId: guild.id } });
    if (!ticket || ticket.status !== "CLOSED" || !ticket.transcriptChannelId || !ticket.transcriptMessageId) throw denied;
    const access = await this.accessFor(guild, member);
    if (!(await access.canRead(ticket))) throw denied;
    const channel = await guild.channels.fetch(ticket.transcriptChannelId, { force: true }).catch(() => null);
    const botUserId = guild.client.user?.id;
    if (!channel?.isTextBased() || !botUserId) throw denied;
    const message = await channel.messages.fetch({ message: ticket.transcriptMessageId, force: true }).catch(() => null);
    if (!message || !readArchiveDigest(message, botUserId, ticket)) throw denied;
    const prefix = `ticket-${ticket.number}-${ticket.id}-`;
    const file = [...message.attachments.values()].find((entry) => entry.name?.startsWith(prefix));
    if (!file?.url) throw denied;
    return { number: ticket.number, url: file.url, name: file.name! };
  }

  /** Purpose: read the member fresh, so removed roles stop counting immediately. */
  private async requireMember(guild: Guild, userId: string): Promise<GuildMember> {
    const member = await guild.members.fetch({ user: userId, force: true }).catch(() => null);
    if (!member) throw new TicketConfigError("Could not verify your roles. Try again.");
    return member;
  }

  /**
   * Purpose: decide, per ticket, whether this member may read its archive. An archived ticket (an
   * upload was started) is judged against the roles recorded then, or the guild default for tickets
   * archived before roles were recorded, and the member must really be able to view that channel.
   * A ticket without an archive yet is judged against its type's effective roles, so staff keep
   * handling active tickets. Administrators may read everything.
   */
  private async accessFor(guild: Guild, member: GuildMember) {
    const admin = member.permissions.has(PermissionFlagsBits.Administrator);
    const config = await this.db.ticketGuildConfig.findUnique({ where: { guildId: guild.id } });
    const types = config ? await this.db.ticketType.findMany({ where: { guildId: guild.id } }) : [];
    const memberRoleIds = [...member.roles.cache.keys()];
    const holds = (roleIds: string[]) => roleIds.some((roleId) => member.roles.cache.has(roleId));
    const effective = (typeId: string) => {
      const type = types.find((entry) => entry.id === typeId);
      return config && type ? effectiveTranscriptRouting(config, type).viewerRoleIds : [];
    };
    const channelAccess = new Map<string, boolean>();
    const canViewChannel = async (channelId: string): Promise<boolean> => {
      const known = channelAccess.get(channelId);
      if (known !== undefined) return known;
      // Fetched fresh (never from the cache): both permissions are required, as for reading a transcript.
      const channel = await guild.channels.fetch(channelId, { force: true }).catch(() => null);
      const granted = channel?.permissionsFor(member);
      const allowed = Boolean(
        granted?.has(PermissionFlagsBits.ViewChannel) && granted.has(PermissionFlagsBits.ReadMessageHistory),
      );
      channelAccess.set(channelId, allowed);
      return allowed;
    };
    return {
      admin,
      // Current roles, or a role recorded on an archive: an audience that is no longer configured
      // anywhere can still find the archives it was written for.
      any:
        admin ||
        (Boolean(config) && (holds(config!.transcriptViewerRoleIds) || types.some((type) => holds(effective(type.id))))) ||
        (memberRoleIds.length > 0 &&
          Boolean(await this.db.ticket.findFirst({ where: { guildId: guild.id, transcriptViewerRoleIds: { hasSome: memberRoleIds } } }))),
      canRead: async (ticket: Ticket): Promise<boolean> => {
        if (admin) return true;
        if (ticket.transcriptChannelId) {
          // An archive with no recorded audience predates recording: its readers are unknown, so only
          // administrators may use it rather than assuming today's roles.
          const recorded = ticket.transcriptViewerRoleIds ?? [];
          return recorded.length > 0 && holds(recorded) && (await canViewChannel(ticket.transcriptChannelId));
        }
        return Boolean(config) && holds(effective(ticket.typeId));
      },
    };
  }

  /** Purpose: find a player's name in data Dusk already holds, without calling the game API. */
  private async lookUpName(playerTag: string): Promise<string | null> {
    const current = await this.db.playerCurrent.findUnique({ where: { playerTag } });
    if (current?.playerName) return current.playerName;
    const link = await this.db.playerLink.findUnique({ where: { playerTag } });
    if (link?.playerName) return link.playerName;
    return (await this.db.fwaPlayerCatalog.findUnique({ where: { playerTag } }))?.latestName ?? null;
  }
}

export const ticketSearchService = new TicketSearchService();
