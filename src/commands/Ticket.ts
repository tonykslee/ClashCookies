/** Purpose: ticket configuration commands, plus the panel and claim interactions members use. */
import {
  ActionRowBuilder,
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
} from "discord.js";
import { Command } from "../Command";
import { dozzleLog } from "../helper/dozzleLogger";
import { formatError } from "../helper/formatError";
import { CommandPermissionService } from "../services/CommandPermissionService";
import { CoCService } from "../services/CoCService";
import { ticketConfigService, type TicketTypePatch, type TicketTypeWithPanel } from "../services/tickets/TicketConfigService";
import { ticketLifecycleService, type TicketOpenResult } from "../services/tickets/TicketLifecycleService";
import {
  TICKET_OPENING_UNAVAILABLE_TEXT,
  TICKET_PANEL_SELECT_PREFIX,
  ticketPanelService,
} from "../services/tickets/TicketPanelService";
import { isTicketOpeningEnabled } from "../services/tickets/ticketAvailability";
import {
  TICKET_CLAIM_BUTTON_PREFIX,
  TICKET_CLOSE_BUTTON_PREFIX,
  TICKET_CLOSE_CANCEL_PREFIX,
  TICKET_CLOSE_CONFIRM_PREFIX,
  buildCloseConfirmRow,
  buildTicketControls,
} from "../services/tickets/ticketChannel";
import {
  TICKET_LIMITS,
  TicketConfigError,
  isExpiringDiscordAttachmentUrl,
  normalizeTicketKey,
  parseRoleList,
} from "../services/tickets/ticketValidation";

const MODAL_PREFIX = "ticket:modal:";
const MESSAGE_MODAL_PREFIX = `${MODAL_PREFIX}message:`;
const PANEL_MODAL_PREFIX = `${MODAL_PREFIX}panel:`;
const CLEAR_VALUE = "none";
const LIST_CHARACTER_BUDGET = 1900;

const commandPermissionService = new CommandPermissionService();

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

/** Purpose: turn a failure into a private message without leaking internal detail. */
function describeFailure(error: unknown): string {
  if (error instanceof TicketConfigError) return error.message;
  dozzleLog.error(`[ticket-config] event=failed error=${formatError(error)}`);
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

/** Purpose: collect only the type fields the admin actually supplied. */
function readTypePatch(interaction: ChatInputCommandInteraction): TicketTypePatch {
  const staffRoles = interaction.options.getString("staff-roles", false);
  const mentionRoles = clearableOption(interaction, "mention-roles");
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
    openingImageUrl: clearableOption(interaction, "image-url"),
  };
  return Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined)) as TicketTypePatch;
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
function formatTypeLine(type: TicketTypeWithPanel): string {
  const state = type.enabled ? "enabled" : "disabled";
  const incomplete = type.openingBody ? "" : " · needs opening message";
  const staff = type.staffRoleIds.map((id) => `<@&${id}>`).join(" ");
  return `\`${type.key}\` **${type.label}** (${state}${incomplete}) · panel ${type.panel ? `\`${type.panel.key}\`` : "none"} · order ${type.sortOrder} · category <#${type.categoryId}> · staff ${staff}`;
}

/** Purpose: render the type list within Discord's message limit. */
function formatTypeList(types: TicketTypeWithPanel[]): string {
  if (types.length === 0) return "No ticket types yet. Create one with `/ticket type create`.";
  const lines: string[] = [];
  let used = 0;
  for (const type of types) {
    const line = formatTypeLine(type);
    if (used + line.length + 1 > LIST_CHARACTER_BUDGET) break;
    lines.push(line);
    used += line.length + 1;
  }
  const hidden = types.length - lines.length;
  if (hidden > 0) lines.push(`…and ${hidden} more.`);
  return lines.join("\n");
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

  // Modals must be the first response, so these two paths do not defer.
  if (group === "type" && sub === "edit") {
    const key = interaction.options.getString("key", true);
    if (Object.keys(readTypePatch(interaction)).length === 0) {
      const type = await ticketConfigService.requireType(guild.id, key);
      await interaction.showModal(
        new ModalBuilder()
          .setCustomId(`${MESSAGE_MODAL_PREFIX}${type.id}`)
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
  if (group === "panel" && sub === "create") {
    const key = normalizeTicketKey(interaction.options.getString("key", true), "Panel key");
    const channelId = interaction.options.getChannel("channel", true).id;
    const panel = await ticketConfigService.findPanel(guild.id, key);
    await interaction.showModal(
      new ModalBuilder()
        .setCustomId(`${PANEL_MODAL_PREFIX}${channelId}:${key}`)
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
      await respond(interaction, formatTypeList(await ticketConfigService.listTypes(guild.id)));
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
      await respond(
        interaction,
        `Updated ticket type \`${type.key}\`.${type.panelId ? " Republish its panel to show the change there." : ""}${warning}`,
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

  if (group === "panel" && sub === "publish") {
    const key = interaction.options.getString("key", true);
    const result = await ticketPanelService.publish(guild, key);
    audit("panel_publish", normalizeTicketKey(key));
    const link = `https://discord.com/channels/${guild.id}/${result.channelId}/${result.messageId}`;
    const state = result.menuEnabled
      ? "Members can open tickets because this is a development environment."
      : "Its menu is disabled, because opening tickets is not available yet.";
    await respond(interaction, `Panel ${result.outcome}: ${link}\n${state}`);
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
    if (!isMessageModal && !isPanelModal) {
      await respond(interaction, "This form is no longer supported. Run the command again.");
      return;
    }
    const target = isMessageModal ? "ticket:type:edit" : "ticket:panel:create";
    if (!(await commandPermissionService.canUseAnyTarget([target, "ticket"], interaction))) {
      await respond(interaction, "You do not have permission to change ticket configuration.");
      return;
    }

    if (isMessageModal) {
      const type = await ticketConfigService.setOpeningMessage(
        guild.id,
        interaction.customId.slice(MESSAGE_MODAL_PREFIX.length),
        {
          title: interaction.fields.getTextInputValue("title"),
          body: interaction.fields.getTextInputValue("body"),
        },
      );
      dozzleLog.info(
        `[ticket-config] event=changed action=type_message target=${type.key} guild=${guild.id} actor=${interaction.user.id}`,
      );
      await respond(interaction, `Saved the opening message for \`${type.key}\`.`);
      return;
    }

    const [channelId = "", key = ""] = interaction.customId.slice(PANEL_MODAL_PREFIX.length).split(":");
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
  dozzleLog.error(`[ticket] event=interaction_failed error=${formatError(error)}`);
  return "Something went wrong with that ticket action. Try again shortly.";
}

/** Purpose: tell the member where their ticket is. */
function describeOpenResult(result: TicketOpenResult): string {
  const link = result.channelId ? `<#${result.channelId}>` : null;
  if (result.outcome === "opened") return `Your ticket is ready: ${link}`;
  if (result.outcome === "existing") return `You already have an open ticket of this type: ${link}`;
  return `Ticket #${result.number} is still being set up${link ? `: ${link}` : ""}. Select the type again in a few minutes to check on it.`;
}

/** Purpose: open a ticket from a panel selection, replying only to the member who chose it. */
export async function handleTicketPanelSelect(interaction: StringSelectMenuInteraction): Promise<void> {
  if (!isTicketOpeningEnabled()) {
    await interaction.reply({ content: `${TICKET_OPENING_UNAVAILABLE_TEXT} No ticket was created.`, ephemeral: true });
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
  await interaction.editReply({ content, allowedMentions: { parse: [] } });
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
      dozzleLog.warn(`[ticket] event=claim_notice_failed ticket=${ticket.id} error=${formatError(error)}`);
    await interaction.message.edit({ components: [buildTicketControls(ticket.id, "claimed")] }).catch(ignore);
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
 * Purpose: handle Close: ask for confirmation, then close. Permission is checked on the first click
 * and again on confirmation.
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
      const result = await ticketLifecycleService.close(request);
      content =
        result.outcome === "closed"
          ? `Ticket #${result.number} is closed.`
          : `Ticket #${result.number} is still closing. The channel is removed once its transcript is saved.`;
    } else {
      const ticket = await ticketLifecycleService.authorizeClose({ ...request, messageId: interaction.message.id });
      content = `Close ticket #${ticket.number}? A transcript is saved and this channel is then deleted. Attachments, images and links are not kept.`;
      components = [buildCloseConfirmRow(ticket.id)];
    }
  } catch (error) {
    content = describeMemberFailure(error);
  }
  // After a successful close the channel, and with it this reply, no longer exists.
  await interaction.editReply({ content, components, allowedMentions: { parse: [] } }).catch((error) => {
    if (!confirmed) throw error;
  });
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

export const Ticket: Command = {
  name: "ticket",
  description: "Configure ticket types and opening panels.",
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
        stringOption("staff-roles", "Roles allowed to read transcripts, as mentions", { required: true }),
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
            stringOption("emoji", "Menu emoji, or none"),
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
            stringOption("image-url", "Opening artwork https URL, or none"),
          ],
        },
        {
          name: "list",
          description: "List ticket types.",
          type: ApplicationCommandOptionType.Subcommand,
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
          name: "publish",
          description: "Post or refresh a panel.",
          type: ApplicationCommandOptionType.Subcommand,
          options: [stringOption("key", "Panel key", { required: true, autocomplete: true })],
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
