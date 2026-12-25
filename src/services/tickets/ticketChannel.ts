/** Purpose: pure rendering of a ticket's private channel, access list and opening message. */
import { buildApplicantChecklist, buildRecruitmentRow } from "./ticketRecruitmentView";
import type { Ticket, TicketEmbed, TicketType } from "@prisma/client";
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  OverwriteType,
  PermissionFlagsBits,
  escapeMarkdown,
  type GuildMember,
  type Message,
  type Role,
  type TextChannel,
} from "discord.js";
import { TICKET_LIMITS, TicketConfigError, resolveEmbedColor } from "./ticketValidation";

export const TICKET_CLAIM_BUTTON_PREFIX = "ticket:claim:";
export const TICKET_CLOSE_BUTTON_PREFIX = "ticket:close:";
export const TICKET_CLOSE_CONFIRM_PREFIX = "ticket:close-confirm:";
export const TICKET_CLOSE_CANCEL_PREFIX = "ticket:close-cancel:";
export const TICKET_UNSCHEDULE_PREFIX = "ticket:unschedule:";
export const TICKET_TRANSCRIPT_OPEN_PREFIX = "ticket:transcript-open:";
/** Closed-state controls. Each carries the ticket id and the soft-close stamp, so a button from an earlier close cannot act on a later one. */
export const TICKET_REOPEN_PREFIX = "ticket:reopen:";
export const TICKET_DELETE_PREFIX = "ticket:delete:";
export const TICKET_DELETE_CONFIRM_PREFIX = "ticket:delete-confirm:";
export const TICKET_DELETE_CANCEL_PREFIX = "ticket:delete-cancel:";
export const TICKET_DELETE_NOW_CONFIRM_PREFIX = "ticket:delete-now-confirm:";
export const TICKET_DELETE_NOW_CANCEL_PREFIX = "ticket:delete-now-cancel:";

const PARTICIPANT_PERMISSIONS = [
  PermissionFlagsBits.ViewChannel,
  PermissionFlagsBits.SendMessages,
  PermissionFlagsBits.ReadMessageHistory,
  PermissionFlagsBits.AttachFiles,
  PermissionFlagsBits.EmbedLinks,
];

/**
 * What `/ticket add` grants. Deliberately the participant set plus reactions, and nothing that
 * manages the channel: claim, closure, recruitment review and transcripts follow the ticket's saved
 * staff roles, never channel overwrites.
 */
export const SUPPLEMENTAL_PERMISSIONS = {
  ViewChannel: true,
  ReadMessageHistory: true,
  SendMessages: true,
  AddReactions: true,
  EmbedLinks: true,
  AttachFiles: true,
} as const;

/** What a soft-closed ticket takes away from its opener (the same set the opener was granted at opening). */
export const OPENER_ACCESS_FLAGS = ["ViewChannel", "SendMessages", "ReadMessageHistory", "AttachFiles", "EmbedLinks"] as const;
export const OPENER_CLOSED_PERMISSIONS = Object.fromEntries(OPENER_ACCESS_FLAGS.map((flag) => [flag, false])) as Record<(typeof OPENER_ACCESS_FLAGS)[number], false>;
export const OPENER_OPEN_PERMISSIONS = Object.fromEntries(OPENER_ACCESS_FLAGS.map((flag) => [flag, true])) as Record<(typeof OPENER_ACCESS_FLAGS)[number], true>;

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
    {
      id: input.guildId,
      type: OverwriteType.Role,
      // Thread messages would not be in the transcript, so tickets do not allow threads.
      deny: [
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.CreatePublicThreads,
        PermissionFlagsBits.CreatePrivateThreads,
      ],
    },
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

/**
 * Purpose: list why a channel's actual state is unsafe to use for this ticket; empty means safe.
 * Only the opener, the saved staff roles, the bot and administrator roles may be granted access.
 */
export function findTicketChannelProblems(input: {
  guildId: string;
  channel: TextChannel;
  ticket: Pick<Ticket, "id" | "openerUserId" | "staffRoleIds"> &
    Partial<Pick<Ticket, "supplementalUserIds" | "supplementalRoleIds">>;
  roles: ReadonlyMap<string, Role>;
  botMember: GuildMember;
}): string[] {
  const { guildId, channel, ticket, roles, botMember } = input;
  if (channel.guildId !== guildId) return ["it belongs to another server"];
  const problems: string[] = [];
  if (channel.topic !== ticketChannelTopic(ticket.id)) problems.push("its topic does not identify this ticket");

  const view = PermissionFlagsBits.ViewChannel;
  const overwrites = channel.permissionOverwrites.cache;
  if (!overwrites.get(guildId)?.deny.has(view)) problems.push("@everyone is not denied View Channel");
  const staffRoleIds = ticket.staffRoleIds.filter((roleId) => roles.has(roleId));
  if (staffRoleIds.length === 0) problems.push("none of the ticket's staff roles still exist");
  const participants = [ticket.openerUserId, ...staffRoleIds];
  for (const id of participants) {
    if (!overwrites.get(id)?.allow.has(view)) problems.push(`${id} is not granted View Channel`);
  }
  // Supplemental participants were added with `/ticket add`, so their access is expected.
  const expected = new Set([
    ...participants,
    ...(ticket.supplementalUserIds ?? []),
    ...(ticket.supplementalRoleIds ?? []),
    botMember.id,
  ]);
  for (const overwrite of overwrites.values()) {
    if (!overwrite.allow.has(view) || expected.has(overwrite.id)) continue;
    const role = overwrite.id !== guildId && overwrite.type === OverwriteType.Role ? roles.get(overwrite.id) : null;
    if (role?.permissions.has(PermissionFlagsBits.Administrator) || role?.tags?.botId === botMember.id) continue;
    problems.push(`${overwrite.id} has unexpected View Channel access`);
  }

  const botPermissions = channel.permissionsFor(botMember);
  const needed = [view, PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks, PermissionFlagsBits.ReadMessageHistory];
  if (!needed.every((flag) => botPermissions?.has(flag))) problems.push("the bot cannot read and post in it");
  return problems;
}

/**
 * Purpose: list why a soft-closed ticket's channel does not yet match its closed state; empty means
 * verified. The opener must be explicitly denied View Channel (a member overwrite beats any staff role
 * the opener holds), supplemental access must be gone, and only the saved staff roles, the bot and
 * administrator roles may still see it. Discord Administrator bypass cannot be removed.
 */
export function findSoftClosedChannelProblems(input: {
  guildId: string;
  channel: TextChannel;
  ticket: Pick<Ticket, "id" | "openerUserId" | "staffRoleIds"> &
    Partial<Pick<Ticket, "supplementalUserIds" | "supplementalRoleIds">>;
  roles: ReadonlyMap<string, Role>;
  botMemberId: string;
}): string[] {
  const { guildId, channel, ticket, roles, botMemberId } = input;
  if (channel.guildId !== guildId) return ["it belongs to another server"];
  const problems: string[] = [];
  if (channel.topic !== ticketChannelTopic(ticket.id)) problems.push("its topic does not identify this ticket");
  const view = PermissionFlagsBits.ViewChannel;
  const overwrites = channel.permissionOverwrites.cache;
  if (!overwrites.get(guildId)?.deny.has(view)) problems.push("@everyone is not denied View Channel");
  const opener = overwrites.get(ticket.openerUserId);
  if (!opener?.deny.has(view) || opener.allow.has(view)) problems.push("the opener is not denied View Channel");
  const staffRoleIds = ticket.staffRoleIds.filter((roleId) => roles.has(roleId));
  for (const id of staffRoleIds) {
    if (!overwrites.get(id)?.allow.has(view)) problems.push(`${id} is not granted View Channel`);
  }
  const expected = new Set([...staffRoleIds, botMemberId]);
  for (const overwrite of overwrites.values()) {
    if (!overwrite.allow.has(view) || expected.has(overwrite.id)) continue;
    const role = overwrite.id !== guildId && overwrite.type === OverwriteType.Role ? roles.get(overwrite.id) : null;
    if (role?.permissions.has(PermissionFlagsBits.Administrator) || role?.tags?.botId === botMemberId) continue;
    problems.push(`${overwrite.id} has unexpected View Channel access`);
  }
  return problems;
}

/** Purpose: the closed-state message's controls: staff reopen the ticket or delete it for good. */
export function buildSoftClosedRow(ticketId: string, softClosedAt: Date) {
  const stamp = softClosedAt.getTime();
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId(`${TICKET_REOPEN_PREFIX}${ticketId}:${stamp}`).setLabel("Reopen Ticket").setStyle(ButtonStyle.Success),
    new ButtonBuilder().setCustomId(`${TICKET_DELETE_PREFIX}${ticketId}:${stamp}`).setLabel("Delete Ticket").setStyle(ButtonStyle.Danger),
  );
}

/** Purpose: confirm the permanent deletion of a soft-closed ticket. */
export function buildDeleteConfirmRow(ticketId: string, softClosedAt: Date) {
  const stamp = softClosedAt.getTime();
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId(`${TICKET_DELETE_CONFIRM_PREFIX}${ticketId}:${stamp}`).setLabel("Delete ticket").setStyle(ButtonStyle.Danger),
    new ButtonBuilder().setCustomId(`${TICKET_DELETE_CANCEL_PREFIX}${ticketId}:${stamp}`).setLabel("Cancel").setStyle(ButtonStyle.Secondary),
  );
}

/** Purpose: confirm an immediate prefix deletion against the ticket revision seen by the invoker. */
export function buildDeleteNowConfirmRow(
  ticketId: string,
  revision: number,
  softCloseStamp: number,
  commandRevision: number,
  requestedByUserId: string,
) {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId(`${TICKET_DELETE_NOW_CONFIRM_PREFIX}${ticketId}:${revision}:${softCloseStamp}:${commandRevision}`).setLabel("Delete ticket").setStyle(ButtonStyle.Danger),
    new ButtonBuilder().setCustomId(`${TICKET_DELETE_NOW_CANCEL_PREFIX}${ticketId}:${requestedByUserId}`).setLabel("Cancel").setStyle(ButtonStyle.Secondary),
  );
}

/** Purpose: split a closed-state button id into its ticket and soft-close stamp. */
export function parseSoftCloseCustomId(customId: string, prefix: string): { ticketId: string; stamp: number } {
  const [ticketId = "", stamp] = customId.slice(prefix.length).split(":");
  return { ticketId, stamp: Number(stamp) || 0 };
}

/**
 * Purpose: build the opening message's controls. Close is always offered; Claim only where the type
 * uses it, and is disabled once someone holds the ticket.
 */
export function buildTicketControls(ticketId: string, claim: "available" | "claimed" | "none") {
  const row = new ActionRowBuilder<ButtonBuilder>();
  if (claim !== "none") {
    row.addComponents(
      new ButtonBuilder()
        .setCustomId(`${TICKET_CLAIM_BUTTON_PREFIX}${ticketId}`)
        .setLabel(claim === "claimed" ? "Claimed" : "Claim")
        .setStyle(ButtonStyle.Primary)
        .setDisabled(claim === "claimed"),
    );
  }
  return row.addComponents(
    new ButtonBuilder()
      .setCustomId(`${TICKET_CLOSE_BUTTON_PREFIX}${ticketId}`)
      .setLabel("Close")
      .setStyle(ButtonStyle.Danger),
  );
}

/** Purpose: ask the member to confirm before a ticket is closed. */
export function buildCloseConfirmRow(ticketId: string) {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(`${TICKET_CLOSE_CONFIRM_PREFIX}${ticketId}`)
      .setLabel("Close ticket")
      .setStyle(ButtonStyle.Danger),
    new ButtonBuilder()
      .setCustomId(`${TICKET_CLOSE_CANCEL_PREFIX}${ticketId}`)
      .setLabel("Cancel")
      .setStyle(ButtonStyle.Secondary),
  );
}

/** Purpose: let staff cancel a scheduled closure from the notice announcing it. */
export function buildCancelCloseRow(ticketId: string, closeAt: Date) {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      // The deadline identifies the schedule, so an old button cannot cancel a newer one.
      .setCustomId(`${TICKET_UNSCHEDULE_PREFIX}${ticketId}:${closeAt.getTime()}`)
      .setLabel("Cancel scheduled close")
      .setStyle(ButtonStyle.Secondary),
  );
}

/** Purpose: the archive message's button; it carries only the ticket id and re-checks access on every press. */
export function buildOpenTranscriptRow(ticketId: string) {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(`${TICKET_TRANSCRIPT_OPEN_PREFIX}${ticketId}`)
      .setLabel("Download Transcript")
      .setStyle(ButtonStyle.Primary),
  );
}

/** Purpose: footer that identifies the opening message within its ticket channel. */
function openingFooter(number: number): string {
  return `Ticket #${number}`;
}

type IntroTicket = Pick<Ticket, "number" | "typeLabel" | "openerUserId" | "openerUsername">;
type LegacyOpening = Pick<TicketType, "openingTitle" | "openingBody" | "openingImageUrl">;
export type IntroEmbedRow = Pick<TicketEmbed, "colorHex" | "title" | "description" | "imageUrl" | "thumbnailUrl">;

/**
 * Purpose: render a ticket's whole intro, shared by the opening message and the admin preview. The
 * configured embeds are the entire intro, in order; a type with none renders its legacy opening
 * embed. Colors resolve from the embed, then the guild default. The reserved recovery footer goes on
 * the last embed.
 */
export function buildIntroEmbeds(
  ticket: IntroTicket,
  legacy: LegacyOpening,
  introEmbeds: IntroEmbedRow[],
  defaultColor: string | null | undefined,
): EmbedBuilder[] {
  const values: Record<string, string> = {
    user: `<@${ticket.openerUserId}>`,
    username: escapeMarkdown(ticket.openerUsername),
    number: String(ticket.number),
    type: ticket.typeLabel,
  };
  const fill = (template: string) =>
    template.replace(/\{(user|username|number|type)\}/g, (_match, name: string) => values[name] ?? "");
  const rows: IntroEmbedRow[] =
    introEmbeds.length > 0
      ? introEmbeds
      : [
          {
            colorHex: null,
            title: legacy.openingTitle || ticket.typeLabel,
            description: legacy.openingBody ?? "",
            imageUrl: legacy.openingImageUrl,
            thumbnailUrl: null,
          },
        ];
  const embeds = rows.map((row) => {
    const embed = new EmbedBuilder();
    if (row.title) embed.setTitle(fill(row.title));
    if (row.description) embed.setDescription(fill(row.description));
    if (row.imageUrl) embed.setImage(row.imageUrl);
    if (row.thumbnailUrl) embed.setThumbnail(row.thumbnailUrl);
    const color = resolveEmbedColor(row.colorHex, defaultColor);
    if (color !== undefined) embed.setColor(color);
    return embed;
  });
  embeds[embeds.length - 1]?.setFooter({ text: openingFooter(ticket.number) });
  return embeds;
}

/** Purpose: the opening message's own controls, as they were opened or as restored on reopen (claimed state kept). */
export function buildOpeningComponents(
  ticketId: string,
  type: Pick<TicketType, "claimEnabled"> & Partial<Pick<TicketType, "recruitmentEnabled">>,
  claimed: boolean,
) {
  return [
    buildTicketControls(ticketId, type.claimEnabled ? (claimed ? "claimed" : "available") : "none"),
    ...(type.recruitmentEnabled ? [buildRecruitmentRow(ticketId)] : []),
  ];
}

/** Purpose: render the opening message, pinging only what the type explicitly configures. */
export function buildOpeningPayload(
  ticket: Pick<Ticket, "id" | "number" | "typeLabel" | "openerUserId" | "openerUsername">,
  type: Pick<TicketType, "claimEnabled" | "mentionOpener" | "mentionHere"> & Partial<Pick<TicketType, "recruitmentEnabled">> & LegacyOpening,
  mentionRoleIds: string[],
  introEmbeds: IntroEmbedRow[] = [],
  defaultColor: string | null = null,
) {
  const mentions = [
    ...(type.mentionOpener ? [`<@${ticket.openerUserId}>`] : []),
    ...(type.mentionHere ? ["@here"] : []),
    ...mentionRoleIds.map((id) => `<@&${id}>`),
  ].join(" ");
  const embeds = buildIntroEmbeds(ticket, type, introEmbeds, defaultColor);
  if (type.recruitmentEnabled && embeds.length > 0) {
    const checklist = buildApplicantChecklist({
      ticket: { number: ticket.number },
      recruitment: { readyAt: null, preferredType: null, familyFriendlyRequired: null },
      accounts: [],
      welcomes: [],
    });
    const withChecklist = [...embeds, checklist];
    if (!openingEmbedsFitDiscord(withChecklist)) {
      throw new TicketConfigError(
        "This recruitment ticket's custom intro leaves too little room for its checklist. An administrator must shorten the intro embeds before applicants can open this type.",
      );
    }
    embeds.push(checklist);
  }
  return {
    content: mentions || undefined,
    embeds,
    components: buildOpeningComponents(ticket.id, type, false),
    allowedMentions: {
      parse: type.mentionHere ? (["everyone"] as const).slice() : [],
      users: type.mentionOpener ? [ticket.openerUserId] : [],
      roles: mentionRoleIds,
    },
  };
}

/** Purpose: keep the complete opening embed set within Discord's per-embed and message text limits. */
export function openingEmbedsFitDiscord(embeds: EmbedBuilder[]): boolean {
  if (embeds.length > 10) return false;
  let total = 0;
  for (const embed of embeds) {
    const data = embed.toJSON();
    const fields = data.fields ?? [];
    const author = data.author?.name ?? "";
    const footer = data.footer?.text ?? "";
    const textLength = (data.title?.length ?? 0) + (data.description?.length ?? 0) + author.length + footer.length +
      fields.reduce((length, field) => length + field.name.length + field.value.length, 0);
    if (
      (data.title?.length ?? 0) > 256 || (data.description?.length ?? 0) > 4096 || fields.length > 25 ||
      fields.some((field) => field.name.length > 256 || field.value.length > 1024) || author.length > 256 || footer.length > 2048
    ) return false;
    total += textLength;
  }
  return total <= TICKET_LIMITS.messageEmbedText;
}

/** Purpose: recognize the bot's own opening message when reconciling an unrecorded send. */
export function isOpeningMessage(message: Message, botUserId: string, ticketNumber: number): boolean {
  return message.author?.id === botUserId && (message.embeds ?? []).some((embed) => embed.footer?.text === openingFooter(ticketNumber));
}
