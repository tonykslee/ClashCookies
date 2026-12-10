/** Purpose: pure rendering of a ticket's private channel, access list and opening message. */
import type { Ticket, TicketType } from "@prisma/client";
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  OverwriteType,
  PermissionFlagsBits,
  escapeMarkdown,
  type Message,
} from "discord.js";
import { TICKET_LIMITS } from "./ticketValidation";

export const TICKET_CLAIM_BUTTON_PREFIX = "ticket:claim:";

const PARTICIPANT_PERMISSIONS = [
  PermissionFlagsBits.ViewChannel,
  PermissionFlagsBits.SendMessages,
  PermissionFlagsBits.ReadMessageHistory,
  PermissionFlagsBits.AttachFiles,
  PermissionFlagsBits.EmbedLinks,
];

/** Purpose: tag a channel with its ticket id so an unrecorded create can be found again. */
export function ticketChannelTopic(ticketId: string): string {
  return `Dusk ticket ref:${ticketId}`;
}

/** Purpose: render the configured channel name; Discord applies its own character rules on top. */
export function renderTicketChannelName(template: string, values: { number: number; type: string; username: string }) {
  return template
    .replace(/\{(number|type|username)\}/g, (_match, name: "number" | "type" | "username") => String(values[name]))
    .toLowerCase()
    .replace(/\s+/g, "-")
    .slice(0, TICKET_LIMITS.channelName);
}

/**
 * Purpose: list the only parties who may see a ticket channel. Supplied with the create request, so
 * the channel is private from the moment it exists and inherits nothing from its category.
 */
export function buildTicketOverwrites(input: {
  guildId: string;
  openerUserId: string;
  staffRoleIds: string[];
  botUserId: string;
  botMentionsEveryone: boolean;
}) {
  return [
    { id: input.guildId, type: OverwriteType.Role, deny: [PermissionFlagsBits.ViewChannel] },
    { id: input.openerUserId, type: OverwriteType.Member, allow: PARTICIPANT_PERMISSIONS },
    ...input.staffRoleIds.map((id) => ({ id, type: OverwriteType.Role, allow: PARTICIPANT_PERMISSIONS })),
    {
      id: input.botUserId,
      type: OverwriteType.Member,
      allow: [
        ...PARTICIPANT_PERMISSIONS,
        PermissionFlagsBits.ManageChannels,
        ...(input.botMentionsEveryone ? [PermissionFlagsBits.MentionEveryone] : []),
      ],
    },
  ];
}

/** Purpose: build the claim control, disabled once someone holds the ticket. */
export function buildClaimRow(ticketId: string, claimed: boolean) {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(`${TICKET_CLAIM_BUTTON_PREFIX}${ticketId}`)
      .setLabel(claimed ? "Claimed" : "Claim")
      .setStyle(ButtonStyle.Primary)
      .setDisabled(claimed),
  );
}

/** Purpose: footer that identifies the opening message within its ticket channel. */
function openingFooter(number: number): string {
  return `Ticket #${number}`;
}

/** Purpose: render the opening message, pinging only what the type explicitly configures. */
export function buildOpeningPayload(
  ticket: Pick<Ticket, "id" | "number" | "typeLabel" | "openerUserId" | "openerUsername">,
  type: Pick<
    TicketType,
    "openingTitle" | "openingBody" | "openingImageUrl" | "claimEnabled" | "mentionOpener" | "mentionHere"
  >,
  mentionRoleIds: string[],
) {
  const values: Record<string, string> = {
    user: `<@${ticket.openerUserId}>`,
    username: escapeMarkdown(ticket.openerUsername),
    number: String(ticket.number),
    type: ticket.typeLabel,
  };
  const fill = (template: string) =>
    template.replace(/\{(user|username|number|type)\}/g, (_match, name: string) => values[name] ?? "");
  const embed = new EmbedBuilder()
    .setTitle(type.openingTitle ? fill(type.openingTitle) : ticket.typeLabel)
    .setDescription(fill(type.openingBody ?? ""))
    .setFooter({ text: openingFooter(ticket.number) });
  if (type.openingImageUrl) embed.setImage(type.openingImageUrl);
  const mentions = [
    ...(type.mentionOpener ? [`<@${ticket.openerUserId}>`] : []),
    ...(type.mentionHere ? ["@here"] : []),
    ...mentionRoleIds.map((id) => `<@&${id}>`),
  ].join(" ");
  return {
    content: mentions || undefined,
    embeds: [embed],
    components: type.claimEnabled ? [buildClaimRow(ticket.id, false)] : [],
    allowedMentions: {
      parse: type.mentionHere ? (["everyone"] as const).slice() : [],
      users: type.mentionOpener ? [ticket.openerUserId] : [],
      roles: mentionRoleIds,
    },
  };
}

/** Purpose: recognize the bot's own opening message when reconciling an unrecorded send. */
export function isOpeningMessage(message: Message, botUserId: string, ticketNumber: number): boolean {
  return message.author?.id === botUserId && message.embeds?.[0]?.footer?.text === openingFooter(ticketNumber);
}
