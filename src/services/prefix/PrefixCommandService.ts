/**
 * Purpose: the single router for typed `!` commands. It runs configured ticket shortcuts first (they keep
 * their own rules), then the built-in layout, clan, welcome and help commands. It owns no state: layouts,
 * tracked clans, ticket templates, permissions and log routing stay with their existing services.
 */
import type { Ticket, TrackedClan } from "@prisma/client";
import { PermissionFlagsBits, type Guild, type GuildMember, type Message } from "discord.js";
import { dozzleLog } from "../../helper/dozzleLogger";
import { buildClanProfileUrl } from "../../helper/clanProfileLink";
import { prisma } from "../../prisma";
import { CommandPermissionService, type PermissionActor, type PrefixPermissionTarget } from "../CommandPermissionService";
import { emojiResolverService } from "../emoji/EmojiResolverService";
import { FwaLayoutService, fwaLayoutService, isValidFwaLayoutLink, wrapDiscordLink } from "../FwaLayoutService";
import { isActivePollingMode } from "../PollingModeService";
import { ticketCommandService, type TicketCommandService } from "../tickets/TicketCommandService";
import { isTicketOpeningEnabled } from "../tickets/ticketAvailability";
import { TICKET_COMMAND_LIMITS, WELCOME_TEMPLATE_TRIGGER, renderCommandResponse } from "../tickets/ticketCommandTemplate";
import { describeTicketError } from "../tickets/ticketErrorLog";
import { PrefixAuditService, prefixAuditService } from "./PrefixAuditService";
import { isReservedAbbreviation, isUsableAbbreviation, parsePrefixCommand, type ParsedPrefixCommand } from "./prefixParser";
import type { PrefixAuditEvent, PrefixFamily } from "./prefixTypes";

export type PrefixDb = Pick<typeof prisma, "trackedClan" | "ticket">;
type ClanRow = Pick<TrackedClan, "tag" | "name" | "shortName" | "mailChannelId">;
type Sendable = { send: (payload: any) => Promise<unknown> };

const DISCORD_MESSAGE_LIMIT = 2000;
const HELP_CHUNK = 1900;
const HELP_MAX_MESSAGES = 3;

export class PrefixCommandService {
  constructor(
    private readonly db: PrefixDb = prisma,
    private readonly tickets: TicketCommandService = ticketCommandService,
    private readonly permissions: Pick<CommandPermissionService, "canActorUseAnyTarget"> = new CommandPermissionService(),
    private readonly layouts: Pick<FwaLayoutService, "findCanonical"> = fwaLayoutService,
    private readonly auditService: Pick<PrefixAuditService, "record"> = prefixAuditService,
    private readonly env: NodeJS.ProcessEnv = process.env,
  ) {}

  /** Purpose: handle one typed message. Ordinary chat, bots and webhooks return before any lookup. */
  async handleMessage(message: Message): Promise<void> {
    if (!isActivePollingMode(this.env)) return;
    const guild = message.guild;
    if (!guild || message.author.bot || message.webhookId) return;
    const content = message.content;
    if (typeof content !== "string" || !content.trimStart().startsWith("!")) return;

    const audit = (event: PrefixAuditEvent) => this.auditService.record(guild, event);
    const recognized = await this.tickets.handleMessage(message, {
      audit,
      authorize: (member) => this.allows(guild, member, "prefix:ticket"),
    });
    if (recognized) return;

    const parsed = parsePrefixCommand(content);
    if (!parsed) return;
    const context = { message, guild, parsed, audit };
    if (parsed.kind === "layout") await this.layout(context, parsed);
    else if (parsed.kind === "help") await this.help(context);
    else if (parsed.kind === "clan") await this.clan(context, parsed);
    else await this.welcome(context, parsed);
  }

  // ---- layout ---------------------------------------------------------------------------------

  /** Purpose: `!th10`-`!th19`: the canonical RISINGDAWN link, read-only. */
  private async layout(context: Context, parsed: Extract<ParsedPrefixCommand, { kind: "layout" }>): Promise<void> {
    const member = await this.memberOf(context);
    if (!member || !(await this.allows(context.guild, member, "prefix:layout"))) {
      await this.record(context, "layout", "denied", "policy");
      return;
    }
    const canonical = await this.layouts.findCanonical({ townhall: parsed.townhall, type: "RISINGDAWN" });
    const link = canonical?.layoutRecord?.layoutLink?.trim() ?? "";
    if (!link || !isValidFwaLayoutLink(link)) {
      await this.reply(context, "layout", `No RISINGDAWN layout is set for TH${parsed.townhall} yet.`, "no_layout");
      return;
    }
    await this.reply(context, "layout", wrapDiscordLink(link), "ok", "success");
  }

  // ---- clan -----------------------------------------------------------------------------------

  /** Purpose: `!rr`: the tracked clan's in-game profile link. */
  private async clan(context: Context, parsed: Extract<ParsedPrefixCommand, { kind: "clan" }>): Promise<void> {
    const clans = await this.clansFor(parsed.token);
    if (clans.length === 0) return; // not a configured shortcut: ordinary chat
    const member = await this.memberOf(context);
    if (!member || !(await this.allows(context.guild, member, "prefix:clan"))) {
      await this.record(context, "clan", "denied", "policy");
      return;
    }
    if (clans.length > 1) {
      await this.reply(context, "clan", `More than one tracked clan uses the short name \`${parsed.token}\`, so it is not available. Fix it with \`/clan configure\`.`, "ambiguous");
      return;
    }
    const url = buildClanProfileUrl(clans[0]!.tag);
    if (!url) {
      await this.reply(context, "clan", "That clan's saved tag is not valid.", "invalid_tag");
      return;
    }
    if (await this.tickets.find(context.guild.id, parsed.trigger)) {
      await this.reply(context, "clan", `\`${parsed.trigger}\` is also a ticket command, so the clan shortcut is not available.`, "conflict");
      return;
    }
    await this.reply(context, "clan", wrapDiscordLink(url), "ok", "success");
  }

  // ---- welcome --------------------------------------------------------------------------------

  /** Purpose: `!welcomeRR`: post the guild's welcome template for one clan in an open ticket, then remove the typed command. */
  private async welcome(context: Context, parsed: Extract<ParsedPrefixCommand, { kind: "welcome" }>): Promise<void> {
    if (!isTicketOpeningEnabled(this.env)) return;
    const { message, guild } = context;
    const clans = await this.clansFor(parsed.abbreviation);
    if (clans.length === 0) return;
    const member = await guild.members.fetch({ user: message.author.id, force: true }).catch(() => null);
    if (!member) return;

    const ticket = await this.db.ticket.findUnique({ where: { channelId: message.channelId } });
    if (!ticket || ticket.guildId !== guild.id || ticket.status !== "OPEN") {
      await this.record(context, "welcome", "denied", "not_open_ticket");
      return;
    }
    const isAdministrator = member.permissions.has(PermissionFlagsBits.Administrator);
    if (!isAdministrator && !ticket.staffRoleIds.some((roleId) => member.roles.cache.has(roleId))) {
      await this.record(context, "welcome", "denied", "not_staff");
      return;
    }
    if (!(await this.allows(guild, member, "prefix:welcome"))) {
      await this.record(context, "welcome", "denied", "policy");
      return;
    }
    const template = await this.tickets.find(guild.id, WELCOME_TEMPLATE_TRIGGER);
    if (template && template.typeIds.length > 0 && !template.typeIds.includes(ticket.typeId)) {
      await this.record(context, "welcome", "denied", "type_not_allowed");
      return;
    }
    if (clans.length > 1) {
      await this.reply(context, "welcome", `More than one tracked clan uses the short name \`${parsed.abbreviation}\`, so no welcome was posted. Fix it with \`/clan configure\`.`, "ambiguous");
      return;
    }
    if (!template) {
      await this.reply(context, "welcome", "No welcome message is configured. Create it with `/ticket command set trigger:welcome`.", "no_template");
      return;
    }
    const clan = clans[0]!;
    const clanLink = buildClanProfileUrl(clan.tag);
    const clanName = clan.name?.trim() || clan.shortName?.trim() || "";
    if (!clanLink || !clanName) {
      await this.reply(context, "welcome", "That clan's saved name or tag is not valid.", "invalid_clan");
      return;
    }
    const mailChannelId = await this.usableMailChannel(guild, clan.mailChannelId);
    if (!mailChannelId) {
      await this.reply(context, "welcome", `\`${clanName}\` has no usable mail channel in this server. Set one with \`/clan configure\`.`, "no_mail_channel");
      return;
    }

    const response = await this.withEmoji(message, template.response, ticket, { clanName, clanLink, mailChannelId });
    const content = renderCommandResponse({ response, clanName, clanLink }, ticket, null, mailChannelId);
    try {
      // Only the opener can be pinged, whatever the template contains.
      await this.channelOf(context).send({ content, allowedMentions: { parse: [], users: [ticket.openerUserId] } });
    } catch (error) {
      dozzleLog.warn(`[prefix] event=welcome_send_failed channel=${message.channelId} ${describeTicketError(error)}`);
      await this.record(context, "welcome", "failure", "send_failed");
      return; // the typed command stays, so staff can see it was not answered
    }
    try {
      await message.delete();
    } catch (error) {
      dozzleLog.warn(`[prefix] event=welcome_delete_failed channel=${message.channelId} ${describeTicketError(error)}`);
      await this.record(context, "welcome", "partial", "delete_failed");
      return;
    }
    await this.record(context, "welcome", "success", "ok");
  }

  /** Purpose: expand `:name:` application-emoji shortcodes, keeping the plain text if that is not possible or too long. */
  private async withEmoji(
    message: Message,
    response: string,
    ticket: Ticket,
    values: { clanName: string; clanLink: string; mailChannelId: string },
  ): Promise<string> {
    try {
      const expanded = await emojiResolverService.replaceShortcodes(message.client, response);
      const probe = renderCommandResponse({ response: expanded, clanName: values.clanName, clanLink: values.clanLink }, ticket, null, values.mailChannelId);
      return probe.length <= TICKET_COMMAND_LIMITS.response && expanded.length <= DISCORD_MESSAGE_LIMIT * 2 ? expanded : response;
    } catch {
      return response;
    }
  }

  /** Purpose: the clan's mail channel, only when it exists in this server. */
  private async usableMailChannel(guild: Guild, channelId: string | null): Promise<string | null> {
    if (!channelId || !/^\d+$/.test(channelId)) return null;
    const channel = guild.channels.cache?.get(channelId) ?? (await guild.channels.fetch(channelId).catch(() => null));
    return channel && channel.guildId === guild.id ? channel.id : null;
  }

  // ---- help -----------------------------------------------------------------------------------

  /** Purpose: `!help`: the commands this member can actually use here, filtered by policy and context. */
  private async help(context: Context): Promise<void> {
    const { message, guild } = context;
    const member = await this.memberOf(context);
    if (!member || !(await this.allows(guild, member, "prefix:help"))) {
      await this.record(context, "help", "denied", "policy");
      return;
    }
    const lines = ["**Dusk `!` commands**", "`!help` - list the commands you can use here."];

    if (await this.allows(guild, member, "prefix:layout")) {
      lines.push("`!th10` to `!th19` - the current RISINGDAWN FWA base link for that Town Hall.");
    }
    let customTriggers = new Set<string>();
    let ticket: Ticket | null = null;
    if (isTicketOpeningEnabled(this.env)) {
      ticket = await this.db.ticket.findUnique({ where: { channelId: message.channelId } });
      if (!ticket || ticket.guildId !== guild.id || ticket.status !== "OPEN") ticket = null;
    }
    const customList = await this.tickets.list(guild.id);
    customTriggers = new Set(customList.map((command) => command.trigger));
    if (await this.allows(guild, member, "prefix:clan")) {
      const { usable, unavailable } = await this.clanShortcuts(customTriggers);
      if (unavailable > 0) {
        lines.push(`${unavailable} clan short name(s) are unavailable because of a conflict. Check \`/clan configure\`.`);
      }
      if (usable.length > 0) {
        lines.push("**Clan links** - post the clan's in-game link:");
        for (const clan of usable) lines.push(`\`!${clan.shortName.toLowerCase()}\` - ${clan.name?.trim() || clan.shortName}`);
      }
    }
    if (ticket) {
      const isAdministrator = member.permissions.has(PermissionFlagsBits.Administrator);
      const staff = isAdministrator || ticket.staffRoleIds.some((roleId) => member.roles.cache.has(roleId));
      if (staff && (await this.allows(guild, member, "prefix:welcome")) && customList.some((c) => c.trigger === WELCOME_TEMPLATE_TRIGGER)) {
        const abbreviations = (await this.clanShortcuts(customTriggers)).usable.map((clan) => `!welcome${clan.shortName.toUpperCase()}`);
        if (abbreviations.length > 0) {
          lines.push("**Welcome** - post the welcome message for a clan, then remove your command:");
          lines.push(abbreviations.map((trigger) => `\`${trigger}\``).join(" "));
        }
      }
      if (await this.allows(guild, member, "prefix:ticket")) {
        const available = await this.tickets.listAvailable(guild, message.author.id, ticket);
        if (available.length > 0) {
          lines.push("**This ticket**:");
          for (const command of available) {
            const detail =
              command.closeAfterMinutes !== null
                ? `closes the ticket after ${command.closeAfterMinutes} min unless cancelled`
                : "posts a saved reply";
            lines.push(`\`${command.trigger}\` - ${detail}.`);
          }
        }
      }
    }
    const sent = await this.sendChunks(context, lines);
    await this.record(context, "help", sent ? "success" : "failure", sent ? "ok" : "send_failed");
  }

  /** Purpose: post lines as at most a few messages under Discord's limit, noting anything left out. */
  private async sendChunks(context: Context, lines: string[]): Promise<boolean> {
    const chunks: string[] = [];
    let current = "";
    let omitted = 0;
    for (const line of lines) {
      const text = line.slice(0, HELP_CHUNK);
      if (current.length + text.length + 1 > HELP_CHUNK) {
        chunks.push(current);
        current = "";
      }
      if (chunks.length >= HELP_MAX_MESSAGES) {
        omitted += 1;
        continue;
      }
      current += `${current ? "\n" : ""}${text}`;
    }
    if (current) chunks.push(current);
    if (omitted > 0) chunks[chunks.length - 1] += `\n…and ${omitted} more line(s). Use \`/help\` for the rest.`;
    try {
      for (const chunk of chunks) await this.channelOf(context).send({ content: chunk, allowedMentions: { parse: [] } });
      return true;
    } catch (error) {
      dozzleLog.warn(`[prefix] event=help_send_failed channel=${context.message.channelId} ${describeTicketError(error)}`);
      return false;
    }
  }

  // ---- shared -----------------------------------------------------------------------------------

  /** Purpose: tracked clans using this abbreviation, case-insensitively, for the caller's own case rule. */
  private async clansFor(abbreviation: string): Promise<ClanRow[]> {
    if (isReservedAbbreviation(abbreviation)) return [];
    const rows = await this.db.trackedClan.findMany({
      where: { shortName: { equals: abbreviation, mode: "insensitive" } },
      select: { tag: true, name: true, shortName: true, mailChannelId: true },
    });
    return rows.filter((row) => isUsableAbbreviation(row.shortName));
  }

  /** Purpose: shortcuts that can be typed, and how many are blocked by a duplicate short name or a ticket command. */
  private async clanShortcuts(customTriggers: Set<string>): Promise<{ usable: Array<ClanRow & { shortName: string }>; unavailable: number }> {
    const rows = await this.db.trackedClan.findMany({
      where: { shortName: { not: null } },
      select: { tag: true, name: true, shortName: true, mailChannelId: true },
      orderBy: { shortName: "asc" },
      take: 200,
    });
    const counts = new Map<string, number>();
    for (const row of rows) {
      const key = row.shortName?.trim().toLowerCase() ?? "";
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    const usable: Array<ClanRow & { shortName: string }> = [];
    let unavailable = 0;
    for (const row of rows) {
      if (!isUsableAbbreviation(row.shortName)) continue;
      const key = row.shortName.trim().toLowerCase();
      if ((counts.get(key) ?? 0) > 1 || customTriggers.has(`!${key}`)) unavailable += 1;
      else usable.push({ ...row, shortName: row.shortName.trim() });
    }
    return { usable, unavailable };
  }

  /** Purpose: the author as a member, from cache when present. */
  private async memberOf(context: Context): Promise<GuildMember | null> {
    const { message, guild } = context;
    return message.member ?? (await guild.members.fetch({ user: message.author.id }).catch(() => null));
  }

  /** Purpose: the central `/permission` policy for a family, evaluated for a message author. */
  private async allows(guild: Guild, member: GuildMember, target: PrefixPermissionTarget): Promise<boolean> {
    const actor: PermissionActor = {
      userId: member.id,
      guildId: guild.id,
      isAdministrator: member.permissions.has(PermissionFlagsBits.Administrator),
      roleIds: [...member.roles.cache.keys()],
    };
    return this.permissions.canActorUseAnyTarget([target], actor);
  }

  private channelOf(context: Context): Sendable {
    return context.message.channel as unknown as Sendable;
  }

  /** Purpose: send one plain reply (never pinging) and audit how it went. */
  private async reply(
    context: Context,
    family: PrefixFamily,
    content: string,
    reason: string,
    outcome: PrefixAuditEvent["outcome"] = "failure",
  ): Promise<void> {
    try {
      await this.channelOf(context).send({ content, allowedMentions: { parse: [] } });
    } catch (error) {
      dozzleLog.warn(`[prefix] event=reply_failed family=${family} channel=${context.message.channelId} ${describeTicketError(error)}`);
      await this.record(context, family, "failure", "send_failed");
      return;
    }
    await this.record(context, family, outcome, reason);
  }

  private async record(context: Context, family: PrefixFamily, outcome: PrefixAuditEvent["outcome"], reason: string): Promise<void> {
    await context.audit({
      guildId: context.guild.id,
      channelId: context.message.channelId,
      actorId: context.message.author.id,
      family,
      trigger: context.parsed.trigger,
      outcome,
      reason,
    });
  }
}

type Context = {
  message: Message;
  guild: Guild;
  parsed: ParsedPrefixCommand;
  audit: (event: PrefixAuditEvent) => Promise<void>;
};

export const prefixCommandService = new PrefixCommandService();
