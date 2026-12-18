/** Purpose: ticket configuration and staff commands, plus the interactions used on tickets. */
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ApplicationCommandOptionType,
  AutocompleteInteraction,
  ButtonInteraction,
  ChannelType,
  ChatInputCommandInteraction,
  Client,
  ModalBuilder,
  ModalSubmitInteraction,
  StringSelectMenuInteraction,
  TextChannel,
  TextInputBuilder,
  TextInputStyle,
  escapeMarkdown,
} from "discord.js";
import type { TicketCommand, TicketEmbed } from "@prisma/client";
import { Command } from "../Command";
import { dozzleLog } from "../helper/dozzleLogger";
import { CommandPermissionService } from "../services/CommandPermissionService";
import { CoCService } from "../services/CoCService";
import { canMemberUsePrefixTarget, prefixCommandService } from "../services/prefix/PrefixCommandService";
import { ticketCommandService, type TicketCommandPatch } from "../services/tickets/TicketCommandService";
import { buildIntroEmbeds } from "../services/tickets/ticketChannel";
import { ticketEmbedService, type TicketEmbedPatch } from "../services/tickets/TicketEmbedService";
import { ticketConfigService, type TicketTypePatch, type TicketTypeWithPanel } from "../services/tickets/TicketConfigService";
import { ticketLifecycleService, type TicketOpenResult } from "../services/tickets/TicketLifecycleService";
import {
  TICKET_OPENING_UNAVAILABLE_TEXT,
  TICKET_PANEL_SELECT_PREFIX,
  ticketPanelService,
} from "../services/tickets/TicketPanelService";
import { ticketSearchService, type TicketSearchHit } from "../services/tickets/TicketSearchService";
import { isTicketOpeningEnabled } from "../services/tickets/ticketAvailability";
import {
  TICKET_CLAIM_BUTTON_PREFIX,
  TICKET_CLOSE_BUTTON_PREFIX,
  TICKET_DELETE_CANCEL_PREFIX,
  TICKET_DELETE_CONFIRM_PREFIX,
  TICKET_DELETE_NOW_CANCEL_PREFIX,
  TICKET_DELETE_NOW_CONFIRM_PREFIX,
  TICKET_DELETE_PREFIX,
  TICKET_REOPEN_PREFIX,
  TICKET_CLOSE_CANCEL_PREFIX,
  TICKET_CLOSE_CONFIRM_PREFIX,
  TICKET_TRANSCRIPT_OPEN_PREFIX,
  TICKET_UNSCHEDULE_PREFIX,
  buildCloseConfirmRow,
  buildDeleteConfirmRow,
  parseSoftCloseCustomId,
  buildTicketControls,
} from "../services/tickets/ticketChannel";
import { TICKET_COMMAND_LIMITS, normalizeTrigger } from "../services/tickets/ticketCommandTemplate";
import { describeTicketError } from "../services/tickets/ticketErrorLog";
import {
  TICKET_LIMITS,
  TicketConfigError,
  isExpiringDiscordAttachmentUrl,
  normalizeTicketKey,
  parseRoleList,
} from "../services/tickets/ticketValidation";
import { effectiveTranscriptRouting } from "../services/tickets/ticketTranscriptRouting";
import {
  formatPanelList,
  formatPanelView,
  formatSettingsView,
  formatTypeView,
} from "../services/tickets/ticketConfigView";

const MODAL_PREFIX = "ticket:modal:";
const MESSAGE_MODAL_PREFIX = `${MODAL_PREFIX}message:`;
const PANEL_MODAL_PREFIX = `${MODAL_PREFIX}panel:`;
const COMMAND_MODAL_PREFIX = `${MODAL_PREFIX}command:`;
const EMBED_MODAL_PREFIX = `${MODAL_PREFIX}embed:`;
const CLEAR_VALUE = "none";
const LIST_CHARACTER_BUDGET = 1900;

const commandPermissionService = new CommandPermissionService();

/** Purpose: read a panel form's action, destination and key from its id. */
export function parsePanelModalId(customId: string): { action: "create" | "edit"; channelId: string; key: string } {
  const [first = "", second = "", third = ""] = customId.slice(PANEL_MODAL_PREFIX.length).split(":");
  return first === "create" || first === "edit"
    ? { action: first, channelId: second, key: third }
    : { action: "create", channelId: first, key: second };
}

/** Purpose: recognize ticket configuration modals. */
export function isTicketModalCustomId(customId: string): boolean {
  return customId.startsWith(MODAL_PREFIX);
}

/** Purpose: recognize selections made on a published ticket panel. */
export function isTicketPanelSelectCustomId(customId: string): boolean {
  return customId.startsWith(TICKET_PANEL_SELECT_PREFIX);
}

/** Purpose: recognize the claim button on a ticket's opening message. */
export function isTicketClaimButtonCustomId(customId: string): boolean {
  return customId.startsWith(TICKET_CLAIM_BUTTON_PREFIX);
}

/** Purpose: recognize the Close button and its confirmation buttons. */
export function isTicketCloseCustomId(customId: string): boolean {
  return [TICKET_CLOSE_BUTTON_PREFIX, TICKET_CLOSE_CONFIRM_PREFIX, TICKET_CLOSE_CANCEL_PREFIX].some((prefix) =>
    customId.startsWith(prefix),
  );
}

/** Purpose: recognize the closed-state Reopen Ticket and Delete Ticket buttons and the delete confirmation. */
export function isTicketClosedControlCustomId(customId: string): boolean {
  return [TICKET_REOPEN_PREFIX, TICKET_DELETE_PREFIX, TICKET_DELETE_CONFIRM_PREFIX, TICKET_DELETE_CANCEL_PREFIX, TICKET_DELETE_NOW_CONFIRM_PREFIX, TICKET_DELETE_NOW_CANCEL_PREFIX].some(
    (prefix) => customId.startsWith(prefix),
  );
}

/** Purpose: recognize the button that cancels a scheduled closure. */
export function isTicketUnscheduleCustomId(customId: string): boolean {
  return customId.startsWith(TICKET_UNSCHEDULE_PREFIX);
}

/** Purpose: turn a failure into a private message without leaking internal detail. */
function describeFailure(error: unknown): string {
  if (error instanceof TicketConfigError) return error.message;
  dozzleLog.error(`[ticket-config] event=failed ${describeTicketError(error)}`);
  return "Something went wrong and the change may not have been saved. Check with `/ticket type list`, then try again.";
}

/** Purpose: send one private, non-pinging response in whatever state the interaction is in. */
async function respond(
  interaction: ChatInputCommandInteraction | ModalSubmitInteraction,
  content: string,
): Promise<void> {
  const payload = { content, allowedMentions: { parse: [] } };
  if (interaction.deferred || interaction.replied) {
    await interaction.editReply(payload);
    return;
  }
  await interaction.reply({ ...payload, ephemeral: true });
}

/** Purpose: read an optional string option where `none` clears the stored value. */
function clearableOption(interaction: ChatInputCommandInteraction, name: string): string | null | undefined {
  const value = interaction.options.getString(name, false);
  if (value === null) return undefined;
  return value.trim().toLowerCase() === CLEAR_VALUE ? null : value;
}

/** Purpose: read the per-type transcript channel: a channel mention or ID, or `none` to inherit. */
function readTranscriptChannel(interaction: ChatInputCommandInteraction): string | null | undefined {
  const raw = clearableOption(interaction, "transcript-channel");
  if (raw === undefined || raw === null) return raw;
  const id = /^(?:<#(\d{15,22})>|(\d{15,22}))$/.exec(raw.trim());
  if (!id) throw new TicketConfigError("Transcript channel must be a channel mention or ID, or `none`.");
  return id[1] ?? id[2];
}

/** Purpose: describe a type's effective transcript destination and who may read it. */
function formatTranscriptRouting(
  type: TicketTypeWithPanel,
  defaults: { transcriptChannelId: string; transcriptViewerRoleIds: string[] } | null,
): string {
  if (!defaults) return "transcripts not set up";
  const routing = effectiveTranscriptRouting(defaults, type);
  const roles = routing.viewerRoleIds.map((id) => `<@&${id}>`).join(" ");
  return `transcripts <#${routing.channelId}> (${routing.channelSource === "type" ? "type" : "default"}) · readers ${roles} (${routing.rolesSource === "type" ? "type" : "default"})`;
}

/** Purpose: collect only the type fields the admin actually supplied. */
function readTypePatch(interaction: ChatInputCommandInteraction): TicketTypePatch {
  const staffRoles = interaction.options.getString("staff-roles", false);
  const mentionRoles = clearableOption(interaction, "mention-roles");
  const transcriptRoles = clearableOption(interaction, "transcript-roles");
  const patch: TicketTypePatch = {
    label: interaction.options.getString("label", false) ?? undefined,
    description: clearableOption(interaction, "description"),
    emoji: clearableOption(interaction, "emoji"),
    sortOrder: interaction.options.getInteger("order", false) ?? undefined,
    panelKey: clearableOption(interaction, "panel"),
    categoryId: interaction.options.getChannel("category", false)?.id,
    nameTemplate: interaction.options.getString("name-template", false) ?? undefined,
    staffRoleIds:
      staffRoles === null ? undefined : parseRoleList(staffRoles, "Staff roles", TICKET_LIMITS.staffRoles),
    mentionRoleIds:
      mentionRoles === undefined
        ? undefined
        : mentionRoles === null
          ? []
          : parseRoleList(mentionRoles, "Mention roles", TICKET_LIMITS.mentionRoles),
    mentionOpener: interaction.options.getBoolean("mention-opener", false) ?? undefined,
    mentionHere: interaction.options.getBoolean("mention-here", false) ?? undefined,
    claimEnabled: interaction.options.getBoolean("claim", false) ?? undefined,
    recruitmentEnabled: interaction.options.getBoolean("recruitment", false) ?? undefined,
    openingImageUrl: clearableOption(interaction, "image-url"),
    transcriptChannelId: readTranscriptChannel(interaction),
    transcriptViewerRoleIds:
      transcriptRoles === undefined
        ? undefined
        : transcriptRoles === null
          ? null
          : parseRoleList(transcriptRoles, "Transcript roles", TICKET_LIMITS.staffRoles),
  };
  return Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined)) as TicketTypePatch;
}

/** Purpose: collect only the embed fields the admin actually supplied. */
function readEmbedPatch(interaction: ChatInputCommandInteraction): TicketEmbedPatch {
  const patch: TicketEmbedPatch = {
    colorHex: clearableOption(interaction, "color"),
    title: clearableOption(interaction, "title"),
    description: clearableOption(interaction, "description"),
    imageUrl: clearableOption(interaction, "image-url"),
    thumbnailUrl: clearableOption(interaction, "thumbnail-url"),
  };
  return Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined)) as TicketEmbedPatch;
}

/** Purpose: summarize one intro embed for the admin list. */
function formatEmbedLine(embed: TicketEmbed, position: number): string {
  const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
  const parts = [
    embed.colorHex ? `color ${embed.colorHex}` : null,
    embed.title ? `title "${clip(embed.title.replace(/\s+/g, " "), 40)}"` : null,
    embed.description ? `text "${clip(embed.description.replace(/\s+/g, " "), 60)}"` : null,
    embed.imageUrl ? "image" : null,
    embed.thumbnailUrl ? "thumbnail" : null,
  ].filter(Boolean);
  return `${position}. ${parts.join(" · ")}`;
}

/** Purpose: remind admins that Discord upload links expire. */
function expiringImageWarning(...urls: Array<string | null | undefined>): string {
  return urls.some((url) => isExpiringDiscordAttachmentUrl(url ?? null))
    ? " Note: Discord upload links can expire; a permanently hosted image is safer."
    : "";
}

/** Purpose: build a prefilled text input row for a configuration modal. */
function textInputRow(input: {
  id: string;
  label: string;
  style: TextInputStyle;
  required: boolean;
  maxLength: number;
  value: string | null | undefined;
}): ActionRowBuilder<TextInputBuilder> {
  const field = new TextInputBuilder()
    .setCustomId(input.id)
    .setLabel(input.label)
    .setStyle(input.style)
    .setRequired(input.required)
    .setMaxLength(input.maxLength);
  if (input.value) field.setValue(input.value);
  return new ActionRowBuilder<TextInputBuilder>().addComponents(field);
}

/** Purpose: summarize one ticket type for the admin list. */
function formatTypeLine(
  type: TicketTypeWithPanel,
  introCount = 0,
  defaults: { transcriptChannelId: string; transcriptViewerRoleIds: string[] } | null = null,
): string {
  const state = type.enabled ? "enabled" : "disabled";
  const incomplete = type.openingBody || introCount > 0 ? "" : " · needs an intro";
  const staff = type.staffRoleIds.map((id) => `<@&${id}>`).join(" ");
  return `\`${type.key}\` **${type.label}** (${state}${incomplete}) · panel ${type.panel ? `\`${type.panel.key}\`` : "none"} · order ${type.sortOrder} · category <#${type.categoryId}> · staff ${staff}${type.recruitmentEnabled ? " · recruitment" : ""} · ${formatTranscriptRouting(type, defaults)}`;
}

/** Purpose: render the type list within Discord's message limit. */
function formatTypeList(
  types: TicketTypeWithPanel[],
  introCounts: Map<string, number> = new Map(),
  defaults: { transcriptChannelId: string; transcriptViewerRoleIds: string[] } | null = null,
): string {
  if (types.length === 0) return "No ticket types yet. Create one with `/ticket type create`.";
  const lines: string[] = [];
  let used = 0;
  for (const type of types) {
    const line = formatTypeLine(type, introCounts.get(type.id) ?? 0, defaults);
    if (used + line.length + 1 > LIST_CHARACTER_BUDGET) break;
    lines.push(line);
    used += line.length + 1;
  }
  const hidden = types.length - lines.length;
  if (hidden > 0) lines.push(`…and ${hidden} more.`);
  return lines.join("\n");
}

/** Purpose: collect only the shortcut fields the admin actually supplied. */
function readCommandPatch(interaction: ChatInputCommandInteraction): TicketCommandPatch {
  const roles = clearableOption(interaction, "roles");
  const types = clearableOption(interaction, "types");
  const patch: TicketCommandPatch = {
    action: (interaction.options.getString("action", false) as TicketCommandPatch["action"] | null) ?? undefined,
    closeAfterMinutes: interaction.options.getInteger("close-after-minutes", false) ?? undefined,
    roleIds:
      roles === undefined
        ? undefined
        : roles === null
          ? []
          : parseRoleList(roles, "Command roles", TICKET_COMMAND_LIMITS.roles),
    typeKeys:
      types === undefined
        ? undefined
        : types === null
          ? []
          : [...new Set(types.split(/[\s,]+/).filter(Boolean))].slice(0, TICKET_COMMAND_LIMITS.types),
    clanName: clearableOption(interaction, "clan-name"),
    clanLink: clearableOption(interaction, "clan-link"),
  };
  return Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined)) as TicketCommandPatch;
}

/** Purpose: join list lines within Discord's message limit. */
function withinMessageLimit(lines: string[], hiddenNote: (hidden: number) => string): string {
  const shown: string[] = [];
  let used = 0;
  for (const line of lines) {
    if (used + line.length + 1 > LIST_CHARACTER_BUDGET) break;
    shown.push(line);
    used += line.length + 1;
  }
  if (shown.length < lines.length) shown.push(hiddenNote(lines.length - shown.length));
  return shown.join("\n");
}

/** Purpose: render the shortcut list for admins. */
function formatCommandList(
  commands: TicketCommand[],
  types: TicketTypeWithPanel[],
  shadowed: ReadonlyMap<string, string> = new Map(),
): string {
  if (commands.length === 0) return "No ticket commands yet. Create one with `/ticket command set`.";
  const lines = commands.map((command) => {
    const action = command.closeAfterMinutes === null ? "reply" : `closes after ${command.closeAfterMinutes} min`;
    const roles = command.roleIds.map((id) => `<@&${id}>`).join(" ") || "ticket staff";
    const scope = command.typeIds
      .map((id) => `\`${types.find((type) => type.id === id)?.key ?? "removed"}\``)
      .join(" ");
    const clan = command.clanName ? ` · ${escapeMarkdown(command.clanName)}` : "";
    const note = shadowed.has(command.trigger) ? ` · ⚠️ ${shadowed.get(command.trigger)}` : "";
    return `\`${command.trigger}\` ${action} · ${roles} · ${scope || "all types"}${clan}${note}`;
  });
  return withinMessageLimit(lines, (hidden) => `…and ${hidden} more.`);
}

/** Purpose: render search results with a link to each saved transcript. */
function formatSearchResults(guildId: string, hits: TicketSearchHit[], more: boolean): string {
  if (hits.length === 0) return "No tickets matched.";
  const lines = hits.map((ticket) => {
    const opened = `<t:${Math.floor(ticket.createdAt.getTime() / 1000)}:d>`;
    const state = ticket.status === "SOFT_CLOSED" ? "closed (not deleted)" : ticket.status.toLowerCase();
    const names = `${escapeMarkdown(ticket.openerUsername)} / ${escapeMarkdown(ticket.openerDisplayName)}`;
    const players = ticket.players
      .slice(0, 3)
      .map((player) => `${escapeMarkdown(player.playerName ?? "")} \`${player.playerTag}\``.trim())
      .join(", ");
    const extra = ticket.players.length > 3 ? ` +${ticket.players.length - 3}` : "";
    const where =
      ticket.status === "CLOSED" && ticket.transcriptChannelId && ticket.transcriptMessageId
        ? ` · [transcript](https://discord.com/channels/${guildId}/${ticket.transcriptChannelId}/${ticket.transcriptMessageId})`
        : (ticket.status === "OPEN" || ticket.status === "SOFT_CLOSED") && ticket.channelId
          ? ` · <#${ticket.channelId}>`
          : "";
    return `**#${ticket.number}** ${escapeMarkdown(ticket.typeLabel)} · ${state} · ${opened} · <@${ticket.openerUserId}> (${names})${players ? ` · ${players}${extra}` : ""}${where}`;
  });
  let hidden = 0;
  const list = withinMessageLimit(lines, (count) => {
    hidden = count;
    return `…${count} more not shown. Narrow your search.`;
  });
  return more && hidden === 0 ? `${list}\nOnly the newest results are shown. Narrow your search.` : list;
}

/** Purpose: search ticket history or manage a ticket's players; the services authorize each caller. */
async function runTicketStaffCommand(interaction: ChatInputCommandInteraction, sub: string): Promise<void> {
  const guild = interaction.guild!;
  if (sub === "search") {
    const { hits, more } = await ticketSearchService.search(
      guild,
      interaction.user.id,
      interaction.options.getString("query", true),
    );
    await respond(interaction, formatSearchResults(guild.id, hits, more));
    return;
  }
  const target = { number: interaction.options.getInteger("number", false), channelId: interaction.channelId };
  const tag = interaction.options.getString("tag", true);
  if (sub === "add") {
    const added = await ticketSearchService.addPlayer(
      guild,
      interaction.user.id,
      target,
      tag,
      interaction.options.getString("name", false),
    );
    const name = added.playerName ? `${escapeMarkdown(added.playerName)} ` : "";
    await respond(interaction, `Linked ${name}\`${added.playerTag}\` to ticket #${added.number}.`);
    return;
  }
  const removed = await ticketSearchService.removePlayer(guild, interaction.user.id, target, tag);
  await respond(interaction, `Removed \`${removed.playerTag}\` from ticket #${removed.number}.`);
}

/** Purpose: execute one configuration subcommand. */
async function runTicketCommand(interaction: ChatInputCommandInteraction): Promise<void> {
  const guild = interaction.guild;
  if (!interaction.inGuild() || !guild) {
    await respond(interaction, "`/ticket` can only be used in a server.");
    return;
  }
  const group = interaction.options.getSubcommandGroup(false);
  const sub = interaction.options.getSubcommand(true);
  const audit = (action: string, target: string) =>
    dozzleLog.info(
      `[ticket-config] event=changed action=${action} target=${target} guild=${guild.id} actor=${interaction.user.id}`,
    );

  // Modals must be the first response, so these paths do not defer.
  if (group === "command" && sub === "set" && Object.keys(readCommandPatch(interaction)).length === 0) {
    const trigger = normalizeTrigger(interaction.options.getString("trigger", true));
    const command = await ticketCommandService.find(guild.id, trigger);
    await interaction.showModal(
      new ModalBuilder()
        .setCustomId(`${COMMAND_MODAL_PREFIX}${trigger}`)
        .setTitle("Ticket command")
        .addComponents(
          textInputRow({
            id: "response",
            label: "Response: {user} {username} {clan_name}",
            style: TextInputStyle.Paragraph,
            required: true,
            maxLength: TICKET_COMMAND_LIMITS.response,
            value: command?.response,
          }),
          textInputRow({
            id: "clan-name",
            label: "Clan name for {clan_name} (optional)",
            style: TextInputStyle.Short,
            required: false,
            maxLength: TICKET_COMMAND_LIMITS.clanName,
            value: command?.clanName,
          }),
          textInputRow({
            id: "clan-link",
            label: "Clan link for {clan_link} (optional)",
            style: TextInputStyle.Short,
            required: false,
            maxLength: TICKET_COMMAND_LIMITS.clanLink,
            value: command?.clanLink,
          }),
        ),
    );
    return;
  }
  if (group === "type" && sub === "edit") {
    const key = interaction.options.getString("key", true);
    if (Object.keys(readTypePatch(interaction)).length === 0) {
      const type = await ticketConfigService.requireType(guild.id, key);
      await interaction.showModal(
        new ModalBuilder()
          .setCustomId(`${MESSAGE_MODAL_PREFIX}${type.id}:${type.updatedAt.getTime()}`)
          .setTitle("Ticket opening message")
          .addComponents(
            textInputRow({
              id: "title",
              label: "Title (optional)",
              style: TextInputStyle.Short,
              required: false,
              maxLength: TICKET_LIMITS.title,
              value: type.openingTitle,
            }),
            textInputRow({
              id: "body",
              label: "Message: {user} {username} {number} {type}",
              style: TextInputStyle.Paragraph,
              required: true,
              maxLength: TICKET_LIMITS.modalBody,
              value: type.openingBody,
            }),
          ),
      );
      return;
    }
  }
  if (group === "embed" && sub === "edit" && Object.keys(readEmbedPatch(interaction)).length === 0) {
    const { embeds } = await ticketEmbedService.list(guild.id, interaction.options.getString("key", true));
    const position = interaction.options.getInteger("position", true);
    const embed = embeds[position - 1];
    if (!embed) throw new TicketConfigError(`That ticket type has ${embeds.length} intro embed(s); there is none at ${position}.`);
    await interaction.showModal(
      new ModalBuilder()
        .setCustomId(`${EMBED_MODAL_PREFIX}${embed.id}:${embed.updatedAt.getTime()}`)
        .setTitle(`Intro embed ${position}`)
        .addComponents(
          textInputRow({
            id: "title",
            label: "Title (blank for none)",
            style: TextInputStyle.Short,
            required: false,
            maxLength: TICKET_LIMITS.title,
            value: embed.title,
          }),
          textInputRow({
            id: "description",
            label: "Text: {user} {username} {number} {type}",
            style: TextInputStyle.Paragraph,
            required: false,
            maxLength: TICKET_LIMITS.modalBody,
            value: embed.description,
          }),
          textInputRow({
            id: "color",
            label: "Sidebar color #RRGGBB (blank: use default)",
            style: TextInputStyle.Short,
            required: false,
            maxLength: 7,
            value: embed.colorHex,
          }),
          textInputRow({
            id: "image",
            label: "Large image https URL (blank for none)",
            style: TextInputStyle.Short,
            required: false,
            maxLength: TICKET_LIMITS.imageUrl,
            value: embed.imageUrl,
          }),
          textInputRow({
            id: "thumbnail",
            label: "Thumbnail https URL (blank for none)",
            style: TextInputStyle.Short,
            required: false,
            maxLength: TICKET_LIMITS.imageUrl,
            value: embed.thumbnailUrl,
          }),
        ),
    );
    return;
  }
  if (group === "panel" && (sub === "create" || sub === "edit")) {
    const key = normalizeTicketKey(interaction.options.getString("key", true), "Panel key");
    const panel = await ticketConfigService.findPanel(guild.id, key);
    if (sub === "edit" && !panel) {
      throw new TicketConfigError(`No ticket panel \`${key}\` exists in this server. Create it with \`/ticket panel create\`.`);
    }
    const channelId = interaction.options.getChannel("channel", sub === "create")?.id ?? panel?.channelId ?? "";
    await interaction.showModal(
      new ModalBuilder()
        .setCustomId(`${PANEL_MODAL_PREFIX}${sub}:${channelId}:${key}`)
        .setTitle(panel ? "Edit ticket panel" : "New ticket panel")
        .addComponents(
          textInputRow({
            id: "title",
            label: "Title",
            style: TextInputStyle.Short,
            required: true,
            maxLength: TICKET_LIMITS.title,
            value: panel?.title,
          }),
          textInputRow({
            id: "description",
            label: "Instructions",
            style: TextInputStyle.Paragraph,
            required: true,
            maxLength: TICKET_LIMITS.modalBody,
            value: panel?.description,
          }),
          textInputRow({
            id: "image",
            label: "Artwork image URL (optional, https)",
            style: TextInputStyle.Short,
            required: false,
            maxLength: TICKET_LIMITS.imageUrl,
            value: panel?.imageUrl,
          }),
        ),
    );
    return;
  }

  await interaction.deferReply({ ephemeral: true });

  if (group === "player" || (!group && sub === "search")) {
    await runTicketStaffCommand(interaction, sub);
    return;
  }

  if (!group && (sub === "add" || sub === "remove")) {
    const user = interaction.options.getUser("user", false);
    const role = interaction.options.getRole("role", false);
    if (Boolean(user) === Boolean(role)) {
      throw new TicketConfigError(`Choose either a user or a role to ${sub}, not both.`);
    }
    const result = await ticketLifecycleService.changeAccess({
      guild,
      userId: interaction.user.id,
      channelId: interaction.channelId,
      action: sub,
      target: user ? { kind: "user", id: user.id } : { kind: "role", id: role!.id },
    });
    const who = user ? `<@${user.id}>` : `<@&${role!.id}>`;
    const text =
      result.outcome === "unchanged"
        ? sub === "add"
          ? `${who} already has supplemental access to ticket #${result.number}.`
          : `${who} has no supplemental access to ticket #${result.number}, so nothing changed.`
        : sub === "add"
          ? `${who} can now view and write in ticket #${result.number}. This does not make them ticket staff.`
          : `Removed ${who}'s supplemental access to ticket #${result.number}.`;
    await respond(interaction, text);
    return;
  }

  if (!group && sub === "settings") {
    await respond(interaction, formatSettingsView(await ticketConfigService.getGuildConfig(guild.id)));
    return;
  }

  if (group === "type" && sub === "view") {
    const type = await ticketConfigService.requireTypeWithPanel(guild.id, interaction.options.getString("key", true));
    await respond(
      interaction,
      formatTypeView(type, {
        defaults: await ticketConfigService.getGuildConfig(guild.id),
        introEmbedCount: await ticketEmbedService.count(type.id),
      }),
    );
    return;
  }

  if (group === "panel" && (sub === "view" || sub === "list")) {
    const [types, config] = await Promise.all([
      ticketConfigService.listTypes(guild.id),
      ticketConfigService.getGuildConfig(guild.id),
    ]);
    if (sub === "list") {
      await respond(interaction, formatPanelList(guild.id, await ticketConfigService.listPanels(guild.id), types));
      return;
    }
    const panel = await ticketConfigService.requirePanel(guild.id, interaction.options.getString("key", true));
    await respond(
      interaction,
      formatPanelView(guild.id, panel, types, {
        menuEnabled: isTicketOpeningEnabled(),
        defaultEmbedColor: config?.defaultEmbedColor ?? null,
      }),
    );
    return;
  }

  if (group === "command") {
    if (sub === "list") {
      const [commands, types] = await Promise.all([
        ticketCommandService.list(guild.id),
        ticketConfigService.listTypes(guild.id),
      ]);
      const shadowed = await prefixCommandService.shadowedTicketCommands(commands);
      await respond(interaction, formatCommandList(commands, types, shadowed));
      return;
    }
    const trigger = interaction.options.getString("trigger", true);
    if (sub === "set") {
      const command = await ticketCommandService.save(guild, trigger, readCommandPatch(interaction));
      audit("command_set", command.trigger);
      await respond(interaction, `Saved ticket command \`${command.trigger}\`.`);
      return;
    }
    if (sub === "remove") {
      const removed = await ticketCommandService.remove(guild.id, trigger);
      audit("command_remove", removed);
      await respond(interaction, `Removed ticket command \`${removed}\`.`);
      return;
    }
  }

  if (!group && sub === "setup") {
    const channelId = interaction.options.getChannel("transcript-channel", true).id;
    const settings = await ticketConfigService.saveGuildSetup(guild, {
      transcriptChannelId: channelId,
      viewerRoleIds: parseRoleList(
        interaction.options.getString("staff-roles", true),
        "Transcript staff roles",
        TICKET_LIMITS.viewerRoles,
      ),
      startingNumber: interaction.options.getInteger("starting-number", false),
    });
    audit("setup", channelId);
    await respond(
      interaction,
      `Ticket setup saved. Transcripts will go to <#${settings.transcriptChannelId}>. Next ticket number: ${settings.nextNumber}.`,
    );
    return;
  }

  if (group === "type") {
    if (sub === "list") {
      const types = await ticketConfigService.listTypes(guild.id);
      const counts = await Promise.all(types.map(async (type) => [type.id, await ticketEmbedService.count(type.id)] as const));
      await respond(interaction, formatTypeList(types, new Map(counts), await ticketConfigService.getGuildConfig(guild.id)));
      return;
    }
    const key = interaction.options.getString("key", true);
    if (sub === "create") {
      const type = await ticketConfigService.createType(guild, {
        key,
        label: interaction.options.getString("label", true),
        categoryId: interaction.options.getChannel("category", true).id,
        staffRoleIds: parseRoleList(
          interaction.options.getString("staff-roles", true),
          "Staff roles",
          TICKET_LIMITS.staffRoles,
        ),
        panelKey: interaction.options.getString("panel", false),
      });
      audit("type_create", type.key);
      await respond(
        interaction,
        `Created ticket type \`${type.key}\` (disabled). Next, run \`/ticket type edit key:${type.key}\` with no other options to write its opening message, then \`/ticket type enable key:${type.key}\`.`,
      );
      return;
    }
    if (sub === "edit") {
      const patch = readTypePatch(interaction);
      const type = await ticketConfigService.updateType(guild, key, patch);
      audit("type_edit", type.key);
      const warning = isExpiringDiscordAttachmentUrl(patch.openingImageUrl ?? null)
        ? " Note: Discord upload links can expire; a permanently hosted image is safer."
        : "";
      const transcripts =
        patch.transcriptChannelId !== undefined || patch.transcriptViewerRoleIds !== undefined
          ? ` Now: ${formatTranscriptRouting(type as TicketTypeWithPanel, await ticketConfigService.getGuildConfig(guild.id))}. Tickets already being closed keep their current archive until that completes.`
          : "";
      await respond(
        interaction,
        `Updated ticket type \`${type.key}\`.${transcripts}${type.panelId ? " Republish its panel to show the change there." : ""}${warning}`,
      );
      return;
    }
    if (sub === "enable" || sub === "disable") {
      const type = await ticketConfigService.setTypeEnabled(guild, key, sub === "enable");
      audit(`type_${sub}`, type.key);
      await respond(
        interaction,
        `Ticket type \`${type.key}\` is now ${type.enabled ? "enabled" : "disabled"}.${type.panelId ? " Republish its panel to apply this." : ""}`,
      );
      return;
    }
  }

  if (group === "embed") {
    // The guild-wide default takes no type key, so it is handled before the key is required.
    if (sub === "default") {
      const raw = interaction.options.getString("color", true);
      const cleared = raw.trim().toLowerCase() === CLEAR_VALUE;
      const config = await ticketConfigService.setDefaultEmbedColor(guild.id, cleared ? null : raw);
      audit("embed_default_color", config.defaultEmbedColor ?? "none");
      await respond(
        interaction,
        config.defaultEmbedColor
          ? `Default ticket embed color is now ${config.defaultEmbedColor}. It applies to ticket embeds and panels without their own color; republish panels to update them. Existing ticket messages are not edited.`
          : "Default ticket embed color cleared. Embeds without their own color use Discord's default appearance. Existing ticket messages are not edited.",
      );
      return;
    }
    const key = interaction.options.getString("key", true);
    if (sub === "list") {
      const { type, embeds } = await ticketEmbedService.list(guild.id, key);
      await respond(
        interaction,
        embeds.length === 0
          ? `Ticket type \`${type.key}\` has no intro embeds. Add one with \`/ticket embed add\`.`
          : [`Intro embeds for \`${type.key}\`, posted in this order as the whole intro:`, ...embeds.map((embed, index) => formatEmbedLine(embed, index + 1))].join("\n").slice(0, LIST_CHARACTER_BUDGET),
      );
      return;
    }
    if (sub === "preview") {
      const { type, embeds } = await ticketEmbedService.list(guild.id, key);
      const config = await ticketConfigService.getGuildConfig(guild.id);
      if (embeds.length === 0 && !type.openingBody) {
        throw new TicketConfigError(`Ticket type \`${type.key}\` has no intro yet. Add one with \`/ticket embed add\`.`);
      }
      const rendered = buildIntroEmbeds(
        { number: 1, typeLabel: type.label, openerUserId: interaction.user.id, openerUsername: interaction.user.username },
        type,
        embeds,
        config?.defaultEmbedColor ?? null,
      );
      await interaction.editReply({
        content: `Preview of \`${type.key}\`: ${embeds.length > 0 ? `${embeds.length} configured embed(s)` : "the legacy opening message"}, sample ticket #1, default color ${config?.defaultEmbedColor ?? "Discord's default"}. Only you can see this; no ticket was created.`,
        embeds: rendered,
        allowedMentions: { parse: [] },
      });
      return;
    }
    if (sub === "add") {
      const patch = readEmbedPatch(interaction);
      const embed = await ticketEmbedService.add(guild.id, key, patch);
      audit("embed_add", `${normalizeTicketKey(key)}#${embed.position}`);
      await respond(
        interaction,
        `Added intro embed ${embed.position} to \`${normalizeTicketKey(key)}\`. While a type has intro embeds they are its whole intro and replace the legacy opening message (kept, and used again if all embeds are removed). Applies to tickets opened from now on.${expiringImageWarning(embed.imageUrl, embed.thumbnailUrl)}`,
      );
      return;
    }
    const position = interaction.options.getInteger("position", true);
    if (sub === "edit") {
      const embed = await ticketEmbedService.edit(guild.id, key, position, readEmbedPatch(interaction));
      audit("embed_edit", `${normalizeTicketKey(key)}#${embed.position}`);
      await respond(
        interaction,
        `Updated intro embed ${embed.position} of \`${normalizeTicketKey(key)}\`.${expiringImageWarning(embed.imageUrl, embed.thumbnailUrl)}`,
      );
      return;
    }
    if (sub === "remove") {
      const remaining = await ticketEmbedService.remove(guild.id, key, position);
      audit("embed_remove", `${normalizeTicketKey(key)}#${position}`);
      await respond(interaction, `Removed intro embed ${position}. \`${normalizeTicketKey(key)}\` now has ${remaining.length}.`);
      return;
    }
    if (sub === "move") {
      const to = interaction.options.getInteger("to", true);
      await ticketEmbedService.move(guild.id, key, position, to);
      audit("embed_move", `${normalizeTicketKey(key)}#${position}->${to}`);
      await respond(interaction, `Moved intro embed ${position} to position ${to}.`);
      return;
    }
  }

  if (group === "panel" && sub === "publish") {
    const key = interaction.options.getString("key", true);
    const result = await ticketPanelService.publish(guild, key);
    audit("panel_publish", normalizeTicketKey(key));
    const link = `https://discord.com/channels/${guild.id}/${result.channelId}/${result.messageId}`;
    const state = result.menuEnabled
      ? "Anyone who can see that channel can now open tickets."
      : "Its menu is disabled, because opening tickets is not available yet.";
    const warnings = result.warnings.map((warning) => `\n⚠️ ${warning}`).join("");
    await respond(interaction, `Panel ${result.outcome}: ${link}\n${state}${warnings}`.slice(0, 2000));
    return;
  }

  await respond(interaction, "Unknown `/ticket` subcommand.");
}

/** Purpose: save a submitted configuration modal after rechecking the submitter's permission. */
export async function handleTicketModalSubmit(interaction: ModalSubmitInteraction): Promise<void> {
  const guild = interaction.guild;
  if (!interaction.inGuild() || !guild) {
    await respond(interaction, "Ticket configuration is only available in a server.");
    return;
  }
  try {
    await interaction.deferReply({ ephemeral: true });
    const isMessageModal = interaction.customId.startsWith(MESSAGE_MODAL_PREFIX);
    const isPanelModal = interaction.customId.startsWith(PANEL_MODAL_PREFIX);
    const isCommandModal = interaction.customId.startsWith(COMMAND_MODAL_PREFIX);
    const isEmbedModal = interaction.customId.startsWith(EMBED_MODAL_PREFIX);
    if (!isMessageModal && !isPanelModal && !isCommandModal && !isEmbedModal) {
      await respond(interaction, "This form is no longer supported. Run the command again.");
      return;
    }
    const target = isEmbedModal
      ? "ticket:embed:edit"
      : isMessageModal
        ? "ticket:type:edit"
        : isPanelModal
          ? "ticket:panel:create"
          : "ticket:command:set";
    // A panel form is bound to the action that opened it. Forms opened before actions were encoded
    // had no way to say, and were always create forms.
    const panelAction = isPanelModal ? parsePanelModalId(interaction.customId).action : null;
    const permissionTarget = panelAction === "edit" ? "ticket:panel:edit" : target;
    if (!(await commandPermissionService.canUseAnyTarget([permissionTarget, "ticket"], interaction))) {
      await respond(interaction, "You do not have permission to change ticket configuration.");
      return;
    }

    if (isEmbedModal) {
      const [embedId = "", version] = interaction.customId.slice(EMBED_MODAL_PREFIX.length).split(":");
      const { type, embed } = await ticketEmbedService.saveForm(
        guild.id,
        embedId,
        version === undefined ? null : Number(version),
        {
          title: interaction.fields.getTextInputValue("title"),
          description: interaction.fields.getTextInputValue("description"),
          colorHex: interaction.fields.getTextInputValue("color"),
          imageUrl: interaction.fields.getTextInputValue("image"),
          thumbnailUrl: interaction.fields.getTextInputValue("thumbnail"),
        },
      );
      dozzleLog.info(
        `[ticket-config] event=changed action=embed_form target=${type.key}#${embed.position} guild=${guild.id} actor=${interaction.user.id}`,
      );
      await respond(
        interaction,
        `Saved intro embed ${embed.position} for \`${type.key}\`.${expiringImageWarning(embed.imageUrl, embed.thumbnailUrl)} Preview it with \`/ticket embed preview key:${type.key}\`.`,
      );
      return;
    }

    if (isCommandModal) {
      const command = await ticketCommandService.save(guild, interaction.customId.slice(COMMAND_MODAL_PREFIX.length), {
        response: interaction.fields.getTextInputValue("response"),
        clanName: interaction.fields.getTextInputValue("clan-name") || null,
        clanLink: interaction.fields.getTextInputValue("clan-link") || null,
      });
      dozzleLog.info(
        `[ticket-config] event=changed action=command_set target=${command.trigger} guild=${guild.id} actor=${interaction.user.id}`,
      );
      await respond(interaction, `Saved ticket command \`${command.trigger}\`.`);
      return;
    }

    if (isMessageModal) {
      const [typeId = "", version] = interaction.customId.slice(MESSAGE_MODAL_PREFIX.length).split(":");
      const type = await ticketConfigService.setOpeningMessage(
        guild.id,
        typeId,
        {
          title: interaction.fields.getTextInputValue("title"),
          body: interaction.fields.getTextInputValue("body"),
        },
        version === undefined ? undefined : Number(version),
      );
      dozzleLog.info(
        `[ticket-config] event=changed action=type_message target=${type.key} guild=${guild.id} actor=${interaction.user.id}`,
      );
      await respond(interaction, `Saved the opening message for \`${type.key}\`.`);
      return;
    }

    const { action, channelId, key } = parsePanelModalId(interaction.customId);
    if (action === "edit" && !(await ticketConfigService.findPanel(guild.id, key))) {
      throw new TicketConfigError(`No ticket panel \`${key}\` exists in this server. Create it with \`/ticket panel create\`.`);
    }
    const panel = await ticketConfigService.savePanel(guild, {
      key,
      channelId,
      title: interaction.fields.getTextInputValue("title"),
      description: interaction.fields.getTextInputValue("description"),
      imageUrl: interaction.fields.getTextInputValue("image"),
    });
    dozzleLog.info(
      `[ticket-config] event=changed action=panel_save target=${panel.key} guild=${guild.id} actor=${interaction.user.id}`,
    );
    const warning = isExpiringDiscordAttachmentUrl(panel.imageUrl)
      ? " Note: Discord upload links can expire; a permanently hosted image is safer."
      : "";
    await respond(
      interaction,
      `Saved panel \`${panel.key}\` for <#${panel.channelId}>. Assign types to it, then run \`/ticket panel publish key:${panel.key}\`.${warning}`,
    );
  } catch (error) {
    await respond(interaction, describeFailure(error));
  }
}

/** Purpose: turn a member-facing ticket failure into a safe private message. */
function describeMemberFailure(error: unknown): string {
  if (error instanceof TicketConfigError) return error.message;
  dozzleLog.error(`[ticket] event=interaction_failed ${describeTicketError(error)}`);
  return "Something went wrong with that ticket action. Try again shortly.";
}

/** Purpose: tell the member where their ticket is. */
function describeOpenResult(result: TicketOpenResult): string {
  const link = result.channelId ? `<#${result.channelId}>` : null;
  if (result.outcome === "opened") return `Your ticket is ready: ${link}`;
  if (result.outcome === "existing") return `You already have an open ticket of this type: ${link}`;
  if (result.outcome === "closed") {
    return `Your ticket #${result.number} of this type was closed but not deleted, so no new one can be opened. Ask ticket staff to reopen it.`;
  }
  return `Ticket #${result.number} is still being set up${link ? `: ${link}` : ""}. Select the type again in a few minutes to check on it.`;
}

/**
 * Purpose: put the panel's dropdown back to its placeholder so the same type can be chosen again.
 * Discord keeps showing a chosen option until the message itself is edited, so this re-sends the
 * message's current components (read fresh, so a concurrent republish is not overwritten with a
 * stale copy). It never touches content or embeds, never recreates the panel, and is best effort:
 * the member's private reply does not depend on it.
 */
async function resetPanelSelection(interaction: StringSelectMenuInteraction): Promise<void> {
  try {
    const current = await interaction.message.fetch();
    await current.edit({ components: current.components.map((row) => row.toJSON()) });
  } catch (error) {
    dozzleLog.warn(`[ticket] event=panel_select_reset_failed panel=${interaction.customId.slice(TICKET_PANEL_SELECT_PREFIX.length)} ${describeTicketError(error)}`);
  }
}

/** Purpose: open a ticket from a panel selection, replying only to the member who chose it. */
export async function handleTicketPanelSelect(interaction: StringSelectMenuInteraction): Promise<void> {
  if (!isTicketOpeningEnabled()) {
    await interaction.reply({ content: `${TICKET_OPENING_UNAVAILABLE_TEXT} No ticket was created.`, ephemeral: true });
    await resetPanelSelection(interaction);
    return;
  }
  await interaction.deferReply({ ephemeral: true });
  let content: string;
  try {
    const guild = interaction.guild;
    if (!interaction.inGuild() || !guild) throw new TicketConfigError("Tickets can only be opened in a server.");
    const member = interaction.member as { displayName?: string } | null;
    content = describeOpenResult(
      await ticketLifecycleService.open({
        guild,
        panelId: interaction.customId.slice(TICKET_PANEL_SELECT_PREFIX.length),
        typeId: interaction.values[0] ?? "",
        messageId: interaction.message.id,
        channelId: interaction.channelId,
        opener: {
          id: interaction.user.id,
          username: interaction.user.username,
          displayName: member?.displayName ?? interaction.user.globalName ?? interaction.user.username,
          bot: interaction.user.bot,
        },
      }),
    );
  } catch (error) {
    content = describeMemberFailure(error);
  }
  try {
    await interaction.editReply({ content, allowedMentions: { parse: [] } });
  } finally {
    // After every outcome, so the member can choose the same type again without refreshing.
    await resetPanelSelection(interaction);
  }
}

/** Purpose: claim a ticket for staff, then show on the ticket who holds it. */
export async function handleTicketClaimButton(interaction: ButtonInteraction): Promise<void> {
  await interaction.deferReply({ ephemeral: true });
  let content: string;
  try {
    const guild = interaction.guild;
    if (!interaction.inGuild() || !guild) throw new TicketConfigError("Tickets can only be claimed in a server.");
    const ticketId = interaction.customId.slice(TICKET_CLAIM_BUTTON_PREFIX.length);
    const { outcome, ticket } = await ticketLifecycleService.claim({
      guild,
      ticketId,
      userId: interaction.user.id,
      messageId: interaction.message.id,
      channelId: interaction.channelId,
    });
    // The claim is already saved; these only reflect it, so a failure here is not a failed claim.
    const ignore = (error: unknown) =>
      dozzleLog.warn(`[ticket] event=claim_notice_failed ticket=${ticket.id} ${describeTicketError(error)}`);
    // Only the first row is the ticket's own controls; recruitment buttons beneath it are kept.
    const kept = (interaction.message.components ?? []).slice(1).map((row) => row.toJSON());
    await interaction.message.edit({ components: [buildTicketControls(ticket.id, "claimed"), ...kept] }).catch(ignore);
    if (outcome === "claimed") {
      await (interaction.channel as TextChannel | null)
        ?.send({ content: `<@${interaction.user.id}> claimed this ticket.`, allowedMentions: { parse: [] } })
        .catch(ignore);
      content = `You claimed ticket #${ticket.number}.`;
    } else if (outcome === "already_yours") {
      content = "You already claimed this ticket.";
    } else {
      content = `<@${ticket.claimedByUserId}> already claimed this ticket.`;
    }
  } catch (error) {
    content = describeMemberFailure(error);
  }
  await interaction.editReply({ content, allowedMentions: { parse: [] } });
}

/**
 * Purpose: handle Close: ask for confirmation, then close the ticket reversibly (hidden from its opener,
 * nothing deleted). Permission is checked on the first click and again on confirmation.
 */
export async function handleTicketCloseInteraction(interaction: ButtonInteraction): Promise<void> {
  const { customId } = interaction;
  if (customId.startsWith(TICKET_CLOSE_CANCEL_PREFIX)) {
    await interaction.update({ content: "The ticket was not closed.", components: [] });
    return;
  }
  const confirmed = customId.startsWith(TICKET_CLOSE_CONFIRM_PREFIX);
  const ticketId = customId.slice((confirmed ? TICKET_CLOSE_CONFIRM_PREFIX : TICKET_CLOSE_BUTTON_PREFIX).length);
  if (confirmed) await interaction.update({ content: "Closing this ticket…", components: [] });
  else await interaction.deferReply({ ephemeral: true });

  let content: string;
  let components: ReturnType<typeof buildCloseConfirmRow>[] = [];
  try {
    const guild = interaction.guild;
    if (!interaction.inGuild() || !guild) throw new TicketConfigError("Tickets can only be closed in a server.");
    const request = { guild, ticketId, userId: interaction.user.id, channelId: interaction.channelId };
    if (confirmed) {
      const result = await ticketLifecycleService.softClose(request);
      content =
        result.outcome === "closed"
          ? `Ticket #${result.number} is closed. Ticket staff can reopen or delete it.`
          : `Ticket #${result.number} is closed, but some access changes are not confirmed yet. Dusk keeps retrying; ticket staff can reopen or delete it.`;
    } else {
      const ticket = await ticketLifecycleService.authorizeSoftClose({ ...request, messageId: interaction.message.id });
      content = `Close ticket #${ticket.number}? The opener and anyone added to it lose access, but nothing is deleted. Ticket staff can reopen it or delete it later.`;
      components = [buildCloseConfirmRow(ticket.id)];
    }
  } catch (error) {
    content = describeMemberFailure(error);
  }
  // The channel stays, so the reply can always be edited; the opener may no longer see it.
  await interaction.editReply({ content, components, allowedMentions: { parse: [] } }).catch((error) => {
    if (!confirmed) throw error;
  });
}

/** Purpose: Reopen Ticket and Delete Ticket (with its confirmation) on the closed-state message. */
export async function handleTicketClosedControlInteraction(interaction: ButtonInteraction): Promise<void> {
  const { customId } = interaction;
  if (customId.startsWith(TICKET_DELETE_NOW_CANCEL_PREFIX)) {
    const [, requestedByUserId = ""] = customId.slice(TICKET_DELETE_NOW_CANCEL_PREFIX.length).split(":");
    if (interaction.user.id !== requestedByUserId) {
      await interaction.reply({
        content: "Only the person who requested this deletion can cancel it.",
        ephemeral: true,
        allowedMentions: { parse: [] },
      });
      return;
    }
    await interaction.update({ content: "The ticket was not deleted.", components: [] });
    return;
  }
  if (customId.startsWith(TICKET_DELETE_NOW_CONFIRM_PREFIX)) {
    await interaction.deferReply({ ephemeral: true });
    let content: string;
    try {
      const guild = interaction.guild;
      if (!interaction.inGuild() || !guild) throw new TicketConfigError("Tickets can only be managed in a server.");
      const [ticketId = "", revision, softCloseStamp, commandRevision] = customId.slice(TICKET_DELETE_NOW_CONFIRM_PREFIX.length).split(":");
      const authorization = {
        guild,
        ticketId,
        userId: interaction.user.id,
        channelId: interaction.channelId,
        revision: Number(revision) || 0,
        softCloseStamp: Number(softCloseStamp) || 0,
        commandRevision: Number(commandRevision) || 0,
        authorize: (member: any) => canMemberUsePrefixTarget(guild, member, "prefix:ticket", commandPermissionService),
      };
      await ticketCommandService.authorizeImmediateDelete(authorization);
      const result = await ticketLifecycleService.deleteNow({
        guild,
        ticketId,
        revision: authorization.revision,
        softCloseStamp: authorization.softCloseStamp,
        userId: interaction.user.id,
        channelId: interaction.channelId,
      });
      content = result.outcome === "closed"
        ? `Ticket #${result.number} is deleted.`
        : `Ticket #${result.number} is still being deleted. The channel is removed once its transcript is saved.`;
    } catch (error) {
      content = describeMemberFailure(error);
    }
    await interaction.editReply({ content, allowedMentions: { parse: [] } });
    return;
  }
  if (customId.startsWith(TICKET_DELETE_CANCEL_PREFIX)) {
    await interaction.update({ content: "The ticket was not deleted.", components: [] });
    return;
  }
  const prefix = [TICKET_REOPEN_PREFIX, TICKET_DELETE_CONFIRM_PREFIX, TICKET_DELETE_PREFIX].find((candidate) =>
    customId.startsWith(candidate),
  )!;
  const { ticketId, stamp } = parseSoftCloseCustomId(customId, prefix);
  const confirmedDelete = prefix === TICKET_DELETE_CONFIRM_PREFIX;
  if (confirmedDelete) await interaction.update({ content: "Deleting this ticket…", components: [] });
  else await interaction.deferReply({ ephemeral: true });

  let content: string;
  let components: ReturnType<typeof buildDeleteConfirmRow>[] = [];
  try {
    const guild = interaction.guild;
    if (!interaction.inGuild() || !guild) throw new TicketConfigError("Tickets can only be managed in a server.");
    const request = { guild, ticketId, stamp, userId: interaction.user.id, channelId: interaction.channelId };
    if (prefix === TICKET_REOPEN_PREFIX) {
      const result = await ticketLifecycleService.reopen(request);
      content =
        result.outcome === "already_open"
          ? `Ticket #${result.number} is already open.`
          : `Ticket #${result.number} is open again.${result.controlsRestored ? "" : " Its original buttons could not be restored; use the ticket commands if needed."}`;
    } else if (confirmedDelete) {
      const result = await ticketLifecycleService.deleteClosed(request);
      content =
        result.outcome === "closed"
          ? `Ticket #${result.number} is deleted.`
          : `Ticket #${result.number} is still being deleted. The channel is removed once its transcript is saved.`;
    } else {
      // Authorization is checked now, so a button press by anyone else never reaches the confirmation.
      const ticket = await ticketLifecycleService.authorizeClosedControl(request, "Only this ticket's staff can delete it.");
      content = `Delete ticket #${ticket.number}? A transcript is saved and this channel is then permanently deleted. Attachments, images and links are not kept.`;
      components = [buildDeleteConfirmRow(ticket.id, new Date(stamp))];
    }
  } catch (error) {
    content = describeMemberFailure(error);
  }
  await interaction.editReply({ content, components, allowedMentions: { parse: [] } }).catch((error) => {
    if (!confirmedDelete) throw error;
  });
}

/** Purpose: cancel a scheduled closure for staff and say so in the ticket. */
export async function handleTicketUnscheduleButton(interaction: ButtonInteraction): Promise<void> {
  await interaction.deferReply({ ephemeral: true });
  let content: string;
  try {
    const guild = interaction.guild;
    if (!interaction.inGuild() || !guild) throw new TicketConfigError("Tickets can only be managed in a server.");
    const [ticketId = "", deadline] = interaction.customId.slice(TICKET_UNSCHEDULE_PREFIX.length).split(":");
    const cancelled = await ticketLifecycleService.cancelScheduledClose({
      guild,
      ticketId,
      closeAt: new Date(Number(deadline) || 0),
      userId: interaction.user.id,
      channelId: interaction.channelId,
    });
    content = cancelled ? "The scheduled closure was cancelled." : "That scheduled closure is no longer active.";
    const ignore = (error: unknown) =>
      dozzleLog.warn(`[ticket] event=cancel_notice_failed ${describeTicketError(error)}`);
    await interaction.message.edit({ components: [] }).catch(ignore);
    if (cancelled) {
      await (interaction.channel as TextChannel | null)
        ?.send({
          content: `<@${interaction.user.id}> cancelled the scheduled closure.`,
          allowedMentions: { parse: [] },
        })
        .catch(ignore);
    }
  } catch (error) {
    content = describeMemberFailure(error);
  }
  await interaction.editReply({ content, allowedMentions: { parse: [] } });
}

/** Purpose: whether a button is a ticket archive message's Download Transcript button. */
export function isTicketTranscriptOpenCustomId(customId: string): boolean {
  return customId.startsWith(TICKET_TRANSCRIPT_OPEN_PREFIX);
}

/**
 * Purpose: give an authorized member a fresh link to the current transcript file. Access is
 * re-checked and the attachment re-read from Discord on every press; the reply is private and no
 * link is stored. Discord's CDN does not render HTML in a browser, so this is a download link.
 */
export async function handleTicketTranscriptOpenButton(interaction: ButtonInteraction): Promise<void> {
  await interaction.deferReply({ ephemeral: true });
  try {
    const guild = interaction.guild;
    if (!interaction.inGuild() || !guild) throw new TicketConfigError("Transcripts can only be opened in a server.");
    const ticketId = interaction.customId.slice(TICKET_TRANSCRIPT_OPEN_PREFIX.length);
    const { number, url, name } = await ticketSearchService.resolveTranscriptLink(guild, interaction.user.id, ticketId);
    const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel("Download transcript").setURL(url),
    );
    const gz = name.endsWith(".gz") ? " This transcript is compressed (.gz): unzip it before opening." : "";
    await interaction.editReply({
      content: `Ticket #${number} transcript. Open the downloaded .html file in your browser; it is self-contained and loads nothing external.${gz} Do not share the link: until Discord expires it, anyone who has it can download the file.`,
      components: [row],
      allowedMentions: { parse: [] },
    });
  } catch (error) {
    await interaction.editReply({ content: describeMemberFailure(error), allowedMentions: { parse: [] } });
  }
}

/** Purpose: suggest existing type and panel keys to authorized admins only. */
async function autocompleteTicket(interaction: AutocompleteInteraction): Promise<void> {
  const guildId = interaction.guildId;
  const focused = interaction.options.getFocused(true);
  const group = interaction.options.getSubcommandGroup(false);
  const sub = interaction.options.getSubcommand(false);
  const allowed =
    Boolean(guildId) &&
    (await commandPermissionService.canUseAnyTarget(
      [`ticket:${group}:${sub}`, "ticket"],
      interaction as unknown as ChatInputCommandInteraction,
    ));
  if (!guildId || !allowed) {
    await interaction.respond([]);
    return;
  }
  if (group === "command") {
    const typed = String(focused.value ?? "").toLowerCase();
    await interaction.respond(
      (await ticketCommandService.list(guildId))
        .filter((command) => command.trigger.includes(typed))
        .slice(0, 25)
        .map((command) => ({ name: command.trigger, value: command.trigger })),
    );
    return;
  }
  const wantsPanel = focused.name === "panel" || group === "panel";
  const rows = wantsPanel
    ? (await ticketConfigService.listPanels(guildId)).map((panel) => ({ key: panel.key, label: panel.title }))
    : await ticketConfigService.listTypes(guildId);
  const query = String(focused.value ?? "").toLowerCase();
  await interaction.respond(
    rows
      .filter((row) => row.key.includes(query) || row.label.toLowerCase().includes(query))
      .slice(0, 25)
      .map((row) => ({ name: `${row.key} — ${row.label}`.slice(0, 100), value: row.key })),
  );
}

/** Purpose: declare a string option for the ticket command. */
function stringOption(name: string, description: string, extra: Record<string, unknown> = {}) {
  return { name, description, type: ApplicationCommandOptionType.String, ...extra };
}

const typeKeyOption = stringOption("key", "Ticket type key", { required: true, autocomplete: true });
const embedPositionOption = {
  name: "position",
  description: "Which intro embed, counting from 1",
  type: ApplicationCommandOptionType.Integer,
  required: true,
  min_value: 1,
  max_value: TICKET_LIMITS.introEmbedsPerType,
};
const embedContentOptions = [
  stringOption("color", "Sidebar color as hex, such as #5865F2, or none"),
  stringOption("title", "Embed title, or none", { max_length: TICKET_LIMITS.title }),
  stringOption("description", "Embed text, or none. Use the editor for line breaks", {
    max_length: TICKET_LIMITS.modalBody,
  }),
  stringOption("image-url", "Large image https URL, or none"),
  stringOption("thumbnail-url", "Small thumbnail https URL, or none"),
];
const triggerOption = stringOption("trigger", "What staff type, such as !welcome", {
  required: true,
  autocomplete: true,
});
const ticketNumberOption = {
  name: "number",
  description: "Ticket number; defaults to the ticket you are in",
  type: ApplicationCommandOptionType.Integer,
  min_value: 1,
};
const playerTagOption = stringOption("tag", "Player tag", { required: true, max_length: 15 });

export const Ticket: Command = {
  name: "ticket",
  description: "Configure tickets, and search ticket history.",
  suppressVisibilityOption: true,
  options: [
    {
      name: "setup",
      description: "Set the restricted transcript channel.",
      type: ApplicationCommandOptionType.Subcommand,
      options: [
        {
          name: "transcript-channel",
          description: "Private channel that only transcript staff can read",
          type: ApplicationCommandOptionType.Channel,
          channel_types: [ChannelType.GuildText],
          required: true,
        },
        stringOption("staff-roles", "Default roles allowed to read transcripts, as mentions", { required: true }),
        {
          name: "starting-number",
          description: "Number for the next ticket",
          type: ApplicationCommandOptionType.Integer,
          min_value: 1,
          max_value: TICKET_LIMITS.startingNumber,
        },
      ],
    },
    {
      name: "type",
      description: "Manage ticket types.",
      type: ApplicationCommandOptionType.SubcommandGroup,
      options: [
        {
          name: "create",
          description: "Create a ticket type (starts disabled).",
          type: ApplicationCommandOptionType.Subcommand,
          options: [
            stringOption("key", "Permanent short name, such as support", { required: true }),
            stringOption("label", "Name members see", { required: true, max_length: TICKET_LIMITS.label }),
            {
              name: "category",
              description: "Category for this type's ticket channels",
              type: ApplicationCommandOptionType.Channel,
              channel_types: [ChannelType.GuildCategory],
              required: true,
            },
            stringOption("staff-roles", "Roles that can access these tickets, as mentions", { required: true }),
            stringOption("panel", "Panel that offers this type", { autocomplete: true }),
          ],
        },
        {
          name: "edit",
          description: "Edit a type. With only a key, opens the opening-message editor.",
          type: ApplicationCommandOptionType.Subcommand,
          options: [
            typeKeyOption,
            stringOption("label", "Name members see", { max_length: TICKET_LIMITS.label }),
            stringOption("description", "Menu description, or none", {
              max_length: TICKET_LIMITS.optionDescription,
            }),
            stringOption("emoji", "Menu emoji: Unicode, custom, bot emoji name like a_cheer, or none"),
            {
              name: "order",
              description: "Menu position; lower numbers come first",
              type: ApplicationCommandOptionType.Integer,
              min_value: 0,
              max_value: TICKET_LIMITS.sortOrder,
            },
            stringOption("panel", "Panel that offers this type, or none", { autocomplete: true }),
            {
              name: "category",
              description: "Category for this type's ticket channels",
              type: ApplicationCommandOptionType.Channel,
              channel_types: [ChannelType.GuildCategory],
            },
            stringOption("name-template", "Channel name using {number} {type} {username}"),
            stringOption("staff-roles", "Roles that can access these tickets, as mentions"),
            stringOption("mention-roles", "Roles to ping on opening, or none"),
            {
              name: "mention-opener",
              description: "Ping the member who opened the ticket",
              type: ApplicationCommandOptionType.Boolean,
            },
            {
              name: "mention-here",
              description: "Ping @here on opening",
              type: ApplicationCommandOptionType.Boolean,
            },
            {
              name: "claim",
              description: "Offer a Claim button",
              type: ApplicationCommandOptionType.Boolean,
            },
            {
              name: "recruitment",
              description: "Offer FWA recruitment onboarding (accounts, weight, base screenshot)",
              type: ApplicationCommandOptionType.Boolean,
            },
            stringOption("image-url", "Opening artwork https URL, or none"),
            stringOption("transcript-channel", "Transcript channel for this type (mention or ID), or none to use the default"),
            stringOption("transcript-roles", "Roles that can read this type's transcripts, as mentions, or none for the default"),
          ],
        },
        {
          name: "list",
          description: "List ticket types.",
          type: ApplicationCommandOptionType.Subcommand,
        },
        {
          name: "view",
          description: "Privately show every saved setting of one type.",
          type: ApplicationCommandOptionType.Subcommand,
          options: [typeKeyOption],
        },
        {
          name: "enable",
          description: "Enable a ticket type.",
          type: ApplicationCommandOptionType.Subcommand,
          options: [typeKeyOption],
        },
        {
          name: "disable",
          description: "Disable a ticket type without deleting it.",
          type: ApplicationCommandOptionType.Subcommand,
          options: [typeKeyOption],
        },
      ],
    },
    {
      name: "embed",
      description: "Manage the ordered intro embeds a ticket type posts when a ticket opens.",
      type: ApplicationCommandOptionType.SubcommandGroup,
      options: [
        {
          name: "add",
          description: "Add an intro embed after the type's existing ones.",
          type: ApplicationCommandOptionType.Subcommand,
          options: [typeKeyOption, ...embedContentOptions],
        },
        {
          name: "edit",
          description: "Edit an intro embed. With only key and position, opens the text editor.",
          type: ApplicationCommandOptionType.Subcommand,
          options: [typeKeyOption, embedPositionOption, ...embedContentOptions],
        },
        {
          name: "remove",
          description: "Remove an intro embed; later ones move up.",
          type: ApplicationCommandOptionType.Subcommand,
          options: [typeKeyOption, embedPositionOption],
        },
        {
          name: "move",
          description: "Move an intro embed to another position.",
          type: ApplicationCommandOptionType.Subcommand,
          options: [
            typeKeyOption,
            embedPositionOption,
            {
              name: "to",
              description: "New position",
              type: ApplicationCommandOptionType.Integer,
              required: true,
              min_value: 1,
              max_value: TICKET_LIMITS.introEmbedsPerType,
            },
          ],
        },
        {
          name: "preview",
          description: "Privately preview a type's whole intro as it will be posted.",
          type: ApplicationCommandOptionType.Subcommand,
          options: [typeKeyOption],
        },
        {
          name: "default",
          description: "Set the guild-wide default embed color for tickets and panels.",
          type: ApplicationCommandOptionType.Subcommand,
          options: [stringOption("color", "Hex such as #5865F2, or none to clear", { required: true })],
        },
        {
          name: "list",
          description: "List a type's intro embeds in posting order.",
          type: ApplicationCommandOptionType.Subcommand,
          options: [typeKeyOption],
        },
      ],
    },
    {
      name: "panel",
      description: "Manage ticket opening panels.",
      type: ApplicationCommandOptionType.SubcommandGroup,
      options: [
        {
          name: "create",
          description: "Create or edit a panel's channel and content.",
          type: ApplicationCommandOptionType.Subcommand,
          options: [
            stringOption("key", "Short panel name, such as main", { required: true, autocomplete: true }),
            {
              name: "channel",
              description: "Channel where the panel is posted",
              type: ApplicationCommandOptionType.Channel,
              channel_types: [ChannelType.GuildText],
              required: true,
            },
          ],
        },
        {
          name: "edit",
          description: "Edit an existing panel's title, instructions and artwork in a form.",
          type: ApplicationCommandOptionType.Subcommand,
          options: [
            stringOption("key", "Panel key", { required: true, autocomplete: true }),
            {
              name: "channel",
              description: "Move the panel to this channel (default: keep its channel)",
              type: ApplicationCommandOptionType.Channel,
              channel_types: [ChannelType.GuildText],
            },
          ],
        },
        {
          name: "publish",
          description: "Post or refresh a panel.",
          type: ApplicationCommandOptionType.Subcommand,
          options: [stringOption("key", "Panel key", { required: true, autocomplete: true })],
        },
        {
          name: "view",
          description: "Privately show a panel's settings, types and message link.",
          type: ApplicationCommandOptionType.Subcommand,
          options: [stringOption("key", "Panel key", { required: true, autocomplete: true })],
        },
        {
          name: "list",
          description: "List every configured panel.",
          type: ApplicationCommandOptionType.Subcommand,
        },
      ],
    },
    {
      name: "command",
      description: "Manage the ! commands staff type in tickets.",
      type: ApplicationCommandOptionType.SubcommandGroup,
      options: [
        {
          name: "set",
          description: "Create or change a command. With only a trigger, opens the response editor.",
          type: ApplicationCommandOptionType.Subcommand,
          options: [
            triggerOption,
            stringOption("action", "Reply only, or reply and close the ticket later", {
              choices: [
                { name: "reply", value: "reply" },
                { name: "delayed-close", value: "delayed-close" },
              ],
            }),
            {
              name: "close-after-minutes",
              description: "Closing delay; 180 (3 hours) if not given",
              type: ApplicationCommandOptionType.Integer,
              min_value: 1,
              max_value: TICKET_COMMAND_LIMITS.maxCloseMinutes,
            },
            stringOption("roles", "Roles that may use it, as mentions, or none for ticket staff"),
            stringOption("types", "Ticket type keys it works in, or none for all"),
            stringOption("clan-name", "Value for {clan_name}, or none"),
            stringOption("clan-link", "Value for {clan_link}, or none"),
          ],
        },
        {
          name: "list",
          description: "List ticket commands.",
          type: ApplicationCommandOptionType.Subcommand,
        },
        {
          name: "remove",
          description: "Delete a ticket command.",
          type: ApplicationCommandOptionType.Subcommand,
          options: [triggerOption],
        },
      ],
    },
    {
      name: "settings",
      description: "Privately show guild-wide ticket settings.",
      type: ApplicationCommandOptionType.Subcommand,
    },
    {
      name: "add",
      description: "Give a member or role access to this ticket.",
      type: ApplicationCommandOptionType.Subcommand,
      options: [
        { name: "user", description: "Member to add", type: ApplicationCommandOptionType.User },
        { name: "role", description: "Role to add", type: ApplicationCommandOptionType.Role },
      ],
    },
    {
      name: "remove",
      description: "Remove access given with /ticket add from this ticket.",
      type: ApplicationCommandOptionType.Subcommand,
      options: [
        { name: "user", description: "Member to remove", type: ApplicationCommandOptionType.User },
        { name: "role", description: "Role to remove", type: ApplicationCommandOptionType.Role },
      ],
    },
    {
      name: "search",
      description: "Find tickets by number, Discord user or player.",
      type: ApplicationCommandOptionType.Subcommand,
      options: [stringOption("query", "Ticket number, user, user ID, player name or tag", { required: true })],
    },
    {
      name: "player",
      description: "Link players to a ticket so it can be searched.",
      type: ApplicationCommandOptionType.SubcommandGroup,
      options: [
        {
          name: "add",
          description: "Link a player to a ticket.",
          type: ApplicationCommandOptionType.Subcommand,
          options: [playerTagOption, ticketNumberOption, stringOption("name", "Player name, if Dusk does not know it")],
        },
        {
          name: "remove",
          description: "Unlink a player from a ticket.",
          type: ApplicationCommandOptionType.Subcommand,
          options: [playerTagOption, ticketNumberOption],
        },
      ],
    },
  ],
  run: async (_client: Client, interaction: ChatInputCommandInteraction, _cocService: CoCService) => {
    try {
      await runTicketCommand(interaction);
    } catch (error) {
      await respond(interaction, describeFailure(error));
    }
  },
  autocomplete: autocompleteTicket,
};
