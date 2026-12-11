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
import { redactLinks } from "./ticketTranscript";
import { effectiveTranscriptRouting } from "./ticketTranscriptRouting";
import { TicketConfigError } from "./ticketValidation";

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
    // Access is per ticket: a ticket is visible only when the member may read the archive of its
    // type. Filtering happens in the query, so other types' tickets are neither returned, counted
    // nor paged over.
    const readable = await this.readableTypeIds(guild.id, member);
    if (readable !== "all" && readable.length === 0) {
      throw new TicketConfigError("Only transcript staff can search tickets.");
    }
    const query = rawQuery.trim().slice(0, TICKET_SEARCH_LIMITS.query);
    const clauses = searchClauses(query);
    if (clauses.length === 0) {
      throw new TicketConfigError(
        "Search by ticket number, Discord username, display name or user ID, or an associated player name or tag.",
      );
    }
    const found = await this.db.ticket.findMany({
      where: { guildId: guild.id, OR: clauses, ...(readable === "all" ? {} : { typeId: { in: readable } }) },
      include: { players: { orderBy: { createdAt: "asc" } } },
      orderBy: { number: "desc" },
      take: TICKET_SEARCH_LIMITS.results + 1,
    });
    return {
      hits: found.slice(0, TICKET_SEARCH_LIMITS.results),
      more: found.length > TICKET_SEARCH_LIMITS.results,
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
    const readable = await this.readableTypeIds(guild.id, member);
    const allowed =
      (ticket ? readable === "all" || readable.includes(ticket.typeId) : readable === "all" || readable.length > 0) ||
      Boolean(ticket?.staffRoleIds.some((roleId) => member.roles.cache.has(roleId)));
    // Whether a ticket exists is only revealed to someone who may manage it (or administrators):
    // everyone else gets one answer for "not yours" and "not found".
    if (!allowed || (!ticket && readable !== "all")) {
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

  /** Purpose: read the member fresh, so removed roles stop counting immediately. */
  private async requireMember(guild: Guild, userId: string): Promise<GuildMember> {
    const member = await guild.members.fetch({ user: userId, force: true }).catch(() => null);
    if (!member) throw new TicketConfigError("Could not verify your roles. Try again.");
    return member;
  }

  /**
   * Purpose: the ticket types whose transcripts this member may read, from each type's effective
   * transcript roles (its own, else the guild default). Administrators read every type.
   */
  private async readableTypeIds(guildId: string, member: GuildMember): Promise<string[] | "all"> {
    if (member.permissions.has(PermissionFlagsBits.Administrator)) return "all";
    const config = await this.db.ticketGuildConfig.findUnique({ where: { guildId } });
    if (!config) return [];
    const types = await this.db.ticketType.findMany({ where: { guildId } });
    return types
      .filter((type) =>
        effectiveTranscriptRouting(config, type).viewerRoleIds.some((roleId) => member.roles.cache.has(roleId)),
      )
      .map((type) => type.id);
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
