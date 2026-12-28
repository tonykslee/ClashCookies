/**
 * Purpose: the single router for typed `!` commands. It runs configured ticket shortcuts first (they keep
 * their own rules), then the built-in layout, clan, welcome and help commands. It owns no state: layouts,
 * tracked clans, ticket templates, permissions and log routing stay with their existing services.
 */
import type { Ticket, TicketCommand, TrackedClan } from "@prisma/client";
import { PermissionFlagsBits, type Guild, type GuildMember, type Message } from "discord.js";
import { dozzleLog } from "../../helper/dozzleLogger";
import { buildClanProfileUrl } from "../../helper/clanProfileLink";
import { prisma } from "../../prisma";
import { CommandPermissionService, type PermissionActor, type PrefixPermissionTarget } from "../CommandPermissionService";
import { emojiResolverService } from "../emoji/EmojiResolverService";
import { FwaLayoutService, fwaLayoutService, isValidFwaLayoutLink, wrapDiscordLink } from "../FwaLayoutService";
import { buildLayoutOpenUrl } from "../LayoutOpenLink";
import { isActivePollingMode } from "../PollingModeService";
import { DURATION_OVERRIDE_TRIGGER, ticketCommandService, type TicketCommandService } from "../tickets/TicketCommandService";
import { isTicketOpeningEnabled } from "../tickets/ticketAvailability";
import {
  TICKET_COMMAND_LIMITS,
  WELCOME_TEMPLATE_TRIGGER,
  isWelcomeTemplate,
  isReservedTrigger,
  renderCommandResponse,
} from "../tickets/ticketCommandTemplate";
import { describeTicketError } from "../tickets/ticketErrorLog";
import { ticketRecruitmentService, type TicketRecruitmentService } from "../tickets/TicketRecruitmentService";
import { PrefixAuditService, prefixAuditService } from "./PrefixAuditService";
import { isReservedAbbreviation, isUsableAbbreviation, parsePrefixCommand, type ParsedPrefixCommand } from "./prefixParser";
import type { PrefixAuditEvent, PrefixFamily } from "./prefixTypes";

export type PrefixDb = Pick<typeof prisma, "trackedClan" | "ticket">;
type ClanRow = Pick<TrackedClan, "id" | "tag" | "name" | "shortName" | "mailChannelId">;
type Sendable = { send: (payload: any) => Promise<unknown> };

/** Purpose: evaluate a live guild member against one prefix family using the shared permission policy. */
export async function canMemberUsePrefixTarget(
  guild: Guild,
  member: GuildMember,
  target: PrefixPermissionTarget,
  permissions: Pick<CommandPermissionService, "canActorUseAnyTarget">,
): Promise<boolean> {
  const actor: PermissionActor = {
    userId: member.id,
    guildId: guild.id,
    isAdministrator: member.permissions.has(PermissionFlagsBits.Administrator),
    roleIds: [...member.roles.cache.keys()],
  };
  // Exclusions win so removing a role restricts holders even if another role grants access.
  return permissions.canActorUseAnyTarget([target], actor, { exclusionsWin: true });
}

const DISCORD_MESSAGE_LIMIT = 2000;
const HELP_PAGE_SIZE = 1900;

export class PrefixCommandService {
  constructor(
    private readonly db: PrefixDb = prisma,
    private readonly tickets: TicketCommandService = ticketCommandService,
    private readonly permissions: Pick<CommandPermissionService, "canActorUseAnyTarget"> = new CommandPermissionService(),
    private readonly layouts: Pick<FwaLayoutService, "findCanonical"> = fwaLayoutService,
    private readonly auditService: Pick<PrefixAuditService, "record"> = prefixAuditService,
    private readonly env: NodeJS.ProcessEnv = process.env,
    private readonly recruitment: Pick<TicketRecruitmentService, "recordWelcome" | "syncApplicantChecklistSafely"> = ticketRecruitmentService,
  ) {}

  /**
   * Purpose: handle one typed message. Ordinary chat, bots, webhooks and servers other than the configured
   * `GUILD_ID` return before any lookup (clan metadata and permission policies are stored globally, so the
   * configured server is the boundary they are valid in).
   *
   * Precedence: `!help`, `!th10`-`!th19` and `!welcome<CLAN>` for a tracked clan are built in and win over a
   * legacy (case-insensitive) ticket command of the same spelling. Every other message tries configured
   * ticket shortcuts first, then clan shortcuts, so existing shortcuts keep working.
   */
  async handleMessage(message: Message): Promise<void> {
    if (!isActivePollingMode(this.env)) return;
    const guild = message.guild;
    if (!guild || message.author.bot || message.webhookId) return;
    const content = message.content;
    if (typeof content !== "string" || !content.trimStart().startsWith("!")) return;

    const inBoundary = this.inConfiguredGuild(guild);
    const audit = (event: PrefixAuditEvent) => this.auditService.record(guild, event);
    const parsed = inBoundary ? parsePrefixCommand(content) : null;
    const context: Context | null = parsed ? { message, guild, parsed, audit } : null;

    if (context && parsed) {
      try {
        if (parsed.kind === "layout") return await this.layout(context, parsed);
        if (parsed.kind === "help") return await this.help(context, parsed);
        if (parsed.kind === "welcome") {
          const clans = await this.clansFor(parsed.abbreviation);
          if (clans.length > 0) return await this.welcome(context, parsed, clans);
        }
      } catch (error) {
        await this.record(context, parsed.kind, "failure", "error");
        throw error;
      }
    }

    const recognized = await this.tickets.handleMessage(message, {
      audit,
      // Policies are global settings: they only apply in the configured server.
      authorize: (member) => (inBoundary ? this.allows(guild, member, "prefix:ticket") : Promise.resolve(true)),
    });
    if (recognized || !context || !parsed || parsed.kind !== "clan") return;
    try {
      await this.clan(context, parsed);
    } catch (error) {
      await this.record(context, "clan", "failure", "error");
      throw error;
    }
  }

  /** Purpose: whether this server is the one the bot's global settings belong to. */
  private inConfiguredGuild(guild: Guild): boolean {
    const configured = String(this.env.GUILD_ID ?? "").trim();
    return configured.length > 0 && guild.id === configured;
  }

  // ---- layout ---------------------------------------------------------------------------------

  /** Purpose: `!th10`-`!th19`: the canonical RISINGDAWN link, read-only. */
  private async layout(context: Context, parsed: Extract<ParsedPrefixCommand, { kind: "layout" }>): Promise<void> {
    const member = await this.memberOf(context);
    if (!member) return this.record(context, "layout", "failure", "member_unavailable");
    if (!(await this.allows(context.guild, member, "prefix:layout"))) {
      return this.record(context, "layout", "denied", "policy");
    }
    const canonical = await this.layouts.findCanonical({ townhall: parsed.townhall, type: "RISINGDAWN" });
    const link = canonical?.layoutRecord?.layoutLink?.trim() ?? "";
    if (!link || !isValidFwaLayoutLink(link)) {
      return this.reply(context, "layout", `No RISINGDAWN layout is set for TH${parsed.townhall} yet.`, "no_layout");
    }
    const openUrl = buildLayoutOpenUrl({ id: canonical!.layoutRecord!.id, layoutLink: link }, this.env);
    // A plain-words label: Discord shows a masked link whose label is itself a URL as raw text.
    const content = openUrl === link
      ? wrapDiscordLink(link)
      : `[Open FWA-RisingDawn TH${parsed.townhall}](${wrapDiscordLink(openUrl)})`;
    await this.reply(context, "layout", content, "ok", "success");
  }

  // ---- clan -----------------------------------------------------------------------------------

  /** Purpose: why a clan shortcut cannot be used, or the clan to use. One rule for `!<clan>` and `!help`. */
  private clanShortcut(rows: ClanRow[], customTriggers: ReadonlySet<string>): ClanShortcut {
    if (rows.length === 0) return { status: "none" };
    if (rows.length > 1) return { status: "ambiguous" };
    const clan = rows[0]!;
    if (customTriggers.has(`!${clan.shortName!.trim().toLowerCase()}`)) return { status: "conflict" };
    const link = buildClanProfileUrl(clan.tag);
    return link ? { status: "ok", clan, link } : { status: "invalid_tag" };
  }

  /** Purpose: `!rr`: the tracked clan's in-game profile link. */
  private async clan(context: Context, parsed: Extract<ParsedPrefixCommand, { kind: "clan" }>): Promise<void> {
    const rows = await this.clansFor(parsed.token);
    if (rows.length === 0) return; // not a configured shortcut: ordinary chat
    const member = await this.memberOf(context);
    if (!member) return this.record(context, "clan", "failure", "member_unavailable");
    if (!(await this.allows(context.guild, member, "prefix:clan"))) return this.record(context, "clan", "denied", "policy");
    const customs = new Set<string>();
    if (await this.tickets.find(context.guild.id, parsed.trigger)) customs.add(parsed.trigger);
    const resolved = this.clanShortcut(rows, customs);
    if (resolved.status !== "ok") {
      return this.reply(context, "clan", CLAN_PROBLEMS[resolved.status].replace("{trigger}", parsed.trigger), resolved.status);
    }
    await this.reply(context, "clan", wrapDiscordLink(resolved.link), "ok", "success");
  }

  // ---- welcome --------------------------------------------------------------------------------

  /** Purpose: why a welcome cannot be posted for this clan in this ticket, or everything needed to post it. One rule for `!welcome<CLAN>` and `!help`. */
  private async welcomeStatus(guild: Guild, ticket: Ticket, template: TicketCommand | null, rows: ClanRow[]): Promise<WelcomeStatus> {
    if (template && !isWelcomeTemplate(template)) {
      return { ok: false, reason: "template_conflict", message: `A runnable ticket command named \`${WELCOME_TEMPLATE_TRIGGER}\` exists. Rename or remove it, then save the welcome template.` };
    }
    if (template && template.typeIds.length > 0 && !template.typeIds.includes(ticket.typeId)) {
      return { ok: false, reason: "type_not_allowed", denied: true, message: "The welcome template is limited to other ticket types." };
    }
    if (rows.length > 1) return { ok: false, reason: "ambiguous", message: "More than one tracked clan uses this short name. Fix it with `/clan configure`." };
    if (!template) {
      return { ok: false, reason: "no_template", message: "No welcome message is configured. Create it with `/ticket command set trigger:welcome-template`." };
    }
    const clan = rows[0]!;
    const clanLink = buildClanProfileUrl(clan.tag);
    const clanName = clan.name?.trim() || clan.shortName?.trim() || "";
    if (!clanLink || !clanName) return { ok: false, reason: "invalid_clan", message: "That clan's saved name or tag is not valid." };
    const mailChannelId = await this.usableMailChannel(guild, clan.mailChannelId);
    if (!mailChannelId) {
      return { ok: false, reason: "no_mail_channel", message: `\`${clanName}\` has no usable mail channel in this server. Set one with \`/clan configure\`.` };
    }
    return {
      ok: true,
      template,
      clanName,
      clanLink,
      mailChannelId,
      clanId: clan.id,
      clanTag: clan.tag,
      abbreviation: clan.shortName?.trim() ?? "",
    };
  }

  /** Purpose: `!welcomeRR`: post the guild's welcome template for one clan in an open ticket, then remove the typed command. */
  private async welcome(context: Context, parsed: Extract<ParsedPrefixCommand, { kind: "welcome" }>, rows: ClanRow[]): Promise<void> {
    if (!isTicketOpeningEnabled(this.env)) return;
    const { message, guild } = context;
    const member = await guild.members.fetch({ user: message.author.id, force: true }).catch(() => null);
    if (!member) return this.record(context, "welcome", "failure", "member_unavailable");

    const ticket = await this.ticketOf(context);
    if (!ticket || ticket.status !== "OPEN") return this.record(context, "welcome", "denied", "not_open_ticket");
    const isAdministrator = member.permissions.has(PermissionFlagsBits.Administrator);
    if (!isAdministrator && !ticket.staffRoleIds.some((roleId) => member.roles.cache.has(roleId))) {
      return this.record(context, "welcome", "denied", "not_staff");
    }
    if (!(await this.allows(guild, member, "prefix:welcome"))) return this.record(context, "welcome", "denied", "policy");

    const status = await this.welcomeStatus(guild, ticket, await this.tickets.find(guild.id, WELCOME_TEMPLATE_TRIGGER), rows);
    if (!status.ok) {
      if (status.denied) return this.record(context, "welcome", "denied", status.reason);
      return this.reply(context, "welcome", status.message, status.reason);
    }

    const response = await this.withEmoji(message, status.template.response, ticket, status);
    const content = renderCommandResponse(
      { response, clanName: status.clanName, clanLink: status.clanLink },
      ticket,
      null,
      status.mailChannelId,
    );
    try {
      // Only the opener can be pinged, whatever the template contains.
      const sentMessage = await this.channelOf(context).send({ content, allowedMentions: { parse: [], users: [ticket.openerUserId] } });
      const sent = sentMessage as {
        id?: string;
        createdAt?: Date;
        createdTimestamp?: number;
      } | null | undefined;
      if (sent?.id && status.clanId > 0 && status.abbreviation) {
        const sentAt = sent.createdAt instanceof Date
          ? sent.createdAt
          : typeof sent.createdTimestamp === "number"
            ? new Date(sent.createdTimestamp)
            : null;
        if (sentAt) {
          try {
            await this.recruitment.recordWelcome({
              ticketId: ticket.id,
              guildId: guild.id,
              channelId: message.channelId,
              clanId: status.clanId,
              clanTag: status.clanTag,
              abbreviation: status.abbreviation,
              messageId: sent.id,
              actorId: message.author.id,
              sentAt,
            });
          } catch (error) {
            dozzleLog.warn(`[prefix] event=welcome_record_failed ticket=${ticket.id} message=${sent.id} ${describeTicketError(error)}`);
          }
        }
        await this.recruitment.syncApplicantChecklistSafely(guild, ticket.id);
      }
    } catch (error) {
      dozzleLog.warn(`[prefix] event=welcome_send_failed channel=${message.channelId} ${describeTicketError(error)}`);
      return this.record(context, "welcome", "failure", "send_failed"); // the typed command stays
    }
    try {
      await message.delete();
    } catch (error) {
      dozzleLog.warn(`[prefix] event=welcome_delete_failed channel=${message.channelId} ${describeTicketError(error)}`);
      return this.record(context, "welcome", "partial", "delete_failed");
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

  /** Purpose: `!help [page]`: list built-ins and safe current-ticket triggers, with execution-equivalent access labels. */
  private async help(context: Context, parsed: Extract<ParsedPrefixCommand, { kind: "help" }>): Promise<void> {
    const { message, guild } = context;
    const member = await this.memberOf(context);
    if (!member) return this.record(context, "help", "failure", "member_unavailable");
    if (!(await this.allows(guild, member, "prefix:help"))) return this.record(context, "help", "denied", "policy");

    const lines = ["**Dusk `!` commands**", "`!help [page]` - list commands and move through longer lists."];
    const layoutAllowed = await this.allows(guild, member, "prefix:layout");
    lines.push("**Layouts**", `\`!th10\` to \`!th19\` - current RISINGDAWN FWA base link for that Town Hall. · ${layoutAllowed ? "Available" : "No permission"}`);

    let ticket: Ticket | null = null;
    if (isTicketOpeningEnabled(this.env)) {
      ticket = await this.ticketOf(context);
      // A soft-closed ticket still answers its delayed-close shortcut, so `!help` lists that one.
      if (ticket?.status !== "OPEN" && ticket?.status !== "SOFT_CLOSED") ticket = null;
    }
    // Read trigger names for collision parity, but render configured triggers only inside a ticket.
    const customList = await this.tickets.list(guild.id);
    const customTriggers = new Set(customList.map((command) => command.trigger));
    const groups = await this.clanGroups();

    const clanAllowed = await this.allows(guild, member, "prefix:clan");
    const links: string[] = [];
    for (const group of groups) {
      const resolved = group.problem ? { status: group.problem } : this.clanShortcut(group.rows, customTriggers);
      const trigger = `\`!${group.token}\``;
      if (resolved.status === "ok") {
        const clan = (resolved as Extract<ClanShortcut, { status: "ok" }>).clan;
        links.push(`${trigger} - ${clan.name?.trim() || clan.shortName} · ${clanAllowed ? "Available" : "No permission"}`);
      } else if (resolved.status === "conflict") {
        links.push(`${trigger} - ${clanAllowed ? "Unavailable configuration" : "No permission"}`);
      } else links.push(`${trigger} - ${clanAllowed ? `Unavailable configuration: ${CLAN_REASONS[resolved.status as keyof typeof CLAN_REASONS]}` : "No permission"}`);
    }
    if (links.length) lines.push("**Clan links** - post the tracked clan's in-game link:", ...links);

    if (ticket) {
      const isAdministrator = member.permissions.has(PermissionFlagsBits.Administrator);
      const staff = isAdministrator || ticket.staffRoleIds.some((roleId) => member.roles.cache.has(roleId));
      const welcomeAllowed = await this.allows(guild, member, "prefix:welcome");
      const template = customList.find((command) => command.trigger === WELCOME_TEMPLATE_TRIGGER) ?? null;
      const welcomes: string[] = [];
      for (const group of groups) {
        if (group.problem) continue;
        const status = await this.welcomeStatus(guild, ticket, template, group.rows);
        const trigger = `\`!welcome${group.token.toUpperCase()}\``;
        const access = !welcomeAllowed || !staff ? "No permission" : ticket.status !== "OPEN" ? "Ticket only (open ticket required)" : status.ok ? "Available" : status.denied ? "No permission" : "Unavailable configuration";
        welcomes.push(`${trigger} - post the configured welcome message · ${access}`);
      }
      if (welcomes.length) lines.push("**Welcome shortcuts** - ticket command; opener mention only:", ...welcomes);
      const ticketAllowed = await this.allows(guild, member, "prefix:ticket");
      const entries = await this.tickets.listForHelp(guild, message.author.id, ticket);
      if (entries.length) {
        lines.push("**This ticket** - configured shortcuts; saved reply text and settings are private:");
        for (const { command, allowed } of entries) {
          const detail = command.closeAfterMinutes !== null
            ? `closes after ${command.closeAfterMinutes} min unless cancelled${command.trigger === DURATION_OVERRIDE_TRIGGER ? "; optional duration such as !ct 30m or !ct 2h; !ct now asks to confirm immediate deletion" : ""}`
            : "posts a saved reply";
          lines.push(`\`${command.trigger}\` - ${detail} · ${ticketAllowed && allowed ? "Available" : "No permission"}`);
        }
      }
    } else {
      lines.push("**Ticket only**", "`!ct` - schedule ticket close · Ticket only.", "`!ct now` - ask to confirm immediate ticket deletion · Ticket only.", "`!welcome<CLAN>` - post a configured ticket welcome · Ticket only.");
    }
    const pages = this.helpPages(lines);
    const page = Math.min(parsed.page, pages.length);
    const pageText = `${pages[page - 1]}\n\nPage ${page}/${pages.length}${page < pages.length ? " · next: `!help " + (page + 1) + "`" : " · end of list"}`;
    const sent = await this.sendHelpPage(context, pageText);
    await this.record(context, "help", sent ? "success" : "failure", sent ? "ok" : "send_failed");
  }

  /** Purpose: paginate the complete list without omitting commands or emitting multiple messages per request. */
  private helpPages(lines: string[]): string[] {
    const pages: string[] = [];
    let current = "";
    for (const line of lines) {
      const text = line.length > HELP_PAGE_SIZE ? `${line.slice(0, HELP_PAGE_SIZE - 1)}…` : line;
      if (current && current.length + text.length + 1 > HELP_PAGE_SIZE) {
        pages.push(current);
        current = "";
      }
      current += `${current ? "\n" : ""}${text}`;
    }
    if (current) pages.push(current);
    return pages.length ? pages : ["**Dusk `!` commands**"];
  }

  private async sendHelpPage(context: Context, content: string): Promise<boolean> {
    try {
      await this.channelOf(context).send({ content, allowedMentions: { parse: [] } });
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
      select: { id: true, tag: true, name: true, shortName: true, mailChannelId: true },
    });
    return rows.filter((row) => isUsableAbbreviation(row.shortName));
  }

  /** Purpose: every tracked clan short name, grouped case-insensitively, for `!help`. Bounded. */
  private async clanGroups(): Promise<ClanGroup[]> {
    const rows: ClanRow[] = [];
    const batchSize = 200;
    for (let skip = 0; ; skip += batchSize) {
      const batch = await this.db.trackedClan.findMany({
        where: { shortName: { not: null } },
        select: { id: true, tag: true, name: true, shortName: true, mailChannelId: true },
        orderBy: [{ shortName: "asc" }, { tag: "asc" }],
        take: batchSize,
        skip,
      });
      rows.push(...batch);
      if (batch.length < batchSize) break;
    }
    const groups = new Map<string, ClanGroup>();
    for (const row of rows) {
      const token = row.shortName?.trim().toLowerCase() ?? "";
      if (!token) continue;
      const group = groups.get(token) ?? { token, rows: [], problem: isUsableAbbreviation(row.shortName) ? undefined : "unusable" };
      group.rows.push(row);
      groups.set(token, group);
    }
    return [...groups.values()];
  }

  /** Purpose: the ticket in this channel (any status) in this server, looked up once per message. */
  private ticketOf(context: Context): Promise<Ticket | null> {
    context.ticketLookup ??= this.db.ticket
      .findUnique({ where: { channelId: context.message.channelId } })
      .then((ticket) => (ticket && ticket.guildId === context.guild.id ? ticket : null));
    return context.ticketLookup;
  }

  /**
   * Purpose: tell admins which saved ticket commands a built-in now wins over, so `/ticket command list`
   * never leaves a silent collision. The saved command itself is untouched.
   */
  async shadowedTicketCommands(commands: TicketCommand[]): Promise<Map<string, string>> {
    const shadowed = new Map<string, string>();
    const groups = await this.clanGroups().catch(() => [] as ClanGroup[]);
    const tokens = new Set(groups.filter((group) => !group.problem).map((group) => group.token));
    for (const command of commands) {
      const trigger = command.trigger;
      if (isWelcomeTemplate(command)) {
        shadowed.set(trigger, "welcome template, not a typed command");
      } else if (isReservedTrigger(trigger)) {
        shadowed.set(trigger, "built-in command wins: rename it");
      } else if (/^!welcome[a-z0-9]+$/.test(trigger) && tokens.has(trigger.slice("!welcome".length))) {
        shadowed.set(trigger, `typing it as \`!welcome${trigger.slice("!welcome".length).toUpperCase()}\` runs the built-in welcome instead`);
      } else if (tokens.has(trigger.slice(1))) {
        shadowed.set(trigger, "also a clan shortcut: this ticket command wins, the clan shortcut is unavailable");
      }
    }
    return shadowed;
  }

  /** Purpose: the author as a member, from cache when present. */
  private async memberOf(context: Context): Promise<GuildMember | null> {
    const { message, guild } = context;
    return message.member ?? (await guild.members.fetch({ user: message.author.id }).catch(() => null));
  }

  /** Purpose: the central `/permission` policy for a family, evaluated for a message author. */
  private async allows(guild: Guild, member: GuildMember, target: PrefixPermissionTarget): Promise<boolean> {
    return canMemberUsePrefixTarget(guild, member, target, this.permissions);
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

  /** Purpose: audit one recognized attempt. Never throws, so an audit problem cannot repeat or undo the command. */
  private async record(context: Context, family: PrefixFamily, outcome: PrefixAuditEvent["outcome"], reason: string): Promise<void> {
    try {
      // Fail closed: if the context cannot be determined, the destination is assumed to be public.
      const ticketContext = await this.ticketOf(context).then(
        (ticket) => Boolean(ticket),
        () => true,
      );
      await context.audit({
        guildId: context.guild.id,
        channelId: context.message.channelId,
        actorId: context.message.author.id,
        family,
        trigger: context.parsed.trigger,
        outcome,
        reason,
        ticketContext,
      });
    } catch {
      // contained
    }
  }
}

type ClanGroup = { token: string; rows: ClanRow[]; problem?: "unusable" };

type ClanShortcut =
  | { status: "ok"; clan: ClanRow; link: string }
  | { status: "none" | "ambiguous" | "conflict" | "invalid_tag" };

type WelcomeStatus =
  | {
      ok: true;
      template: TicketCommand;
      clanName: string;
      clanLink: string;
      mailChannelId: string;
      clanId: number;
      clanTag: string;
      abbreviation: string;
    }
  | { ok: false; reason: string; message: string; denied?: boolean };

/** Purpose: what an authorized invoker is told when a clan shortcut cannot run. */
const CLAN_PROBLEMS = {
  none: "That clan shortcut is not set up.",
  ambiguous: "More than one tracked clan uses the short name `{trigger}`, so it is not available. Fix it with `/clan configure`.",
  conflict: "`{trigger}` is also a ticket command, so the clan shortcut is not available.",
  invalid_tag: "That clan's saved tag is not valid.",
} as const;

/** Purpose: the same problems as one line each, for `!help`. */
const CLAN_REASONS = {
  none: "not set up",
  ambiguous: "shared by more than one tracked clan",
  conflict: "also a ticket command",
  invalid_tag: "the clan's saved tag is not valid",
  unusable: "the short name is reserved or not 1-15 letters/numbers",
} as const;

type Context = {
  message: Message;
  guild: Guild;
  parsed: ParsedPrefixCommand;
  audit: (event: PrefixAuditEvent) => Promise<void>;
  ticketLookup?: Promise<Ticket | null>;
};

export const prefixCommandService = new PrefixCommandService();
