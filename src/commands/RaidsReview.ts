import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonInteraction,
  ButtonStyle,
  ChatInputCommandInteraction,
} from "discord.js";
import { prisma } from "../prisma";
import { safeReply } from "../helper/safeReply";
import { CommandPermissionService } from "../services/CommandPermissionService";
import { normalizeRaidTrackedClanTag } from "../services/RaidTrackedClanService";
import { loadMemberRaidHistory, loadRaidWeekendReview } from "../services/RaidReviewService";
import { buildRaidMemberHistoryEmbed, buildRaidWeekendReviewEmbed } from "../services/RaidReviewView";

const permissionService = new CommandPermissionService();

const REVIEW_PREFIX = "raids-review";
const HISTORY_PREFIX = "raids-hist";
const DISCORD_ID = /^\d{5,25}$/;

type GuildButtonOrCommand = ChatInputCommandInteraction | ButtonInteraction;

async function canReview(interaction: GuildButtonOrCommand): Promise<boolean> {
  return permissionService.canUseAnyTarget(["raids:review"], interaction);
}

async function canViewOtherHistory(interaction: GuildButtonOrCommand): Promise<boolean> {
  return permissionService.canUseAnyTarget(["raids:history:other-user"], interaction);
}

async function loadClanNames(): Promise<Map<string, string>> {
  const rows = await prisma.raidTrackedClan.findMany({ select: { clanTag: true, name: true } });
  const names = new Map<string, string>();
  for (const row of rows) {
    const tag = normalizeRaidTrackedClanTag(row.clanTag);
    if (tag && row.name?.trim()) names.set(tag, row.name.trim());
  }
  return names;
}

function clanLabel(tag: string, names: Map<string, string>): string {
  const name = names.get(tag);
  return name ? `${name} (#${tag})` : `#${tag}`;
}

function reviewButtons(input: {
  viewerId: string;
  clanTag: string;
  weekendStart: Date | null;
  available: Date[];
}): ActionRowBuilder<ButtonBuilder>[] {
  if (!input.weekendStart || input.available.length <= 1) return [];
  const index = input.available.findIndex((date) => date.getTime() === input.weekendStart!.getTime());
  const idFor = (action: "older" | "newer") =>
    `${REVIEW_PREFIX}:${action}:${input.viewerId}:${input.clanTag}:${input.weekendStart!.getTime()}`;
  return [
    new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder().setCustomId(idFor("older")).setLabel("Older").setStyle(ButtonStyle.Secondary).setDisabled(index < 0 || index >= input.available.length - 1),
      new ButtonBuilder().setCustomId(idFor("newer")).setLabel("Newer").setStyle(ButtonStyle.Secondary).setDisabled(index <= 0),
    ),
  ];
}

async function buildReviewPayload(input: {
  guildId: string;
  viewerId: string;
  clanTag: string;
  weekendStart: Date | null;
}) {
  const [review, names] = await Promise.all([
    loadRaidWeekendReview({ guildId: input.guildId, clanTag: input.clanTag, weekendStart: input.weekendStart }),
    loadClanNames(),
  ]);
  return {
    embeds: [buildRaidWeekendReviewEmbed({ review, clanLabel: clanLabel(input.clanTag, names) })],
    components: reviewButtons({
      viewerId: input.viewerId,
      clanTag: input.clanTag,
      weekendStart: review.weekendStart,
      available: review.availableWeekends,
    }),
  };
}

export async function handleRaidsReviewSubcommand(interaction: ChatInputCommandInteraction): Promise<void> {
  await interaction.deferReply({ ephemeral: true });
  if (!interaction.guildId) {
    await safeReply(interaction, { ephemeral: true, content: "This command can only be used in a server." });
    return;
  }
  if (!(await canReview(interaction))) {
    await safeReply(interaction, { ephemeral: true, content: "You do not have permission to use `/raids review`." });
    return;
  }
  const clanTag = normalizeRaidTrackedClanTag(interaction.options.getString("clan", true));
  const tracked = clanTag
    ? await prisma.raidTrackedClan.findFirst({ where: { clanTag: { in: [clanTag, `#${clanTag}`] } }, select: { clanTag: true } })
    : null;
  if (!clanTag || !tracked) {
    await safeReply(interaction, { ephemeral: true, content: "Choose a tracked RAID clan with `/raids review clan:<tag>`." });
    return;
  }
  const payload = await buildReviewPayload({
    guildId: interaction.guildId,
    viewerId: interaction.user.id,
    clanTag,
    weekendStart: null,
  });
  await interaction.editReply(payload);
}

export async function handleRaidsReviewButton(interaction: ButtonInteraction): Promise<void> {
  const [, action, viewerId, rawClan, rawWeekend] = interaction.customId.split(":");
  if (interaction.user.id !== viewerId) {
    await interaction.reply({ ephemeral: true, content: "Only the person who opened this review can use these buttons." });
    return;
  }
  if (!interaction.guildId || !(await canReview(interaction))) {
    await interaction.reply({ ephemeral: true, content: "You do not have permission to use `/raids review`." });
    return;
  }
  const clanTag = normalizeRaidTrackedClanTag(rawClan ?? "");
  const current = Number(rawWeekend);
  if (!clanTag || !Number.isFinite(current)) {
    await interaction.reply({ ephemeral: true, content: "This review is no longer valid. Run `/raids review` again." });
    return;
  }
  const base = await loadRaidWeekendReview({ guildId: interaction.guildId, clanTag, weekendStart: new Date(current) });
  const index = base.availableWeekends.findIndex((date) => date.getTime() === current);
  const target = base.availableWeekends[action === "older" ? index + 1 : index - 1] ?? base.weekendStart;
  await interaction.update(
    await buildReviewPayload({ guildId: interaction.guildId, viewerId, clanTag, weekendStart: target }),
  );
}

function historyButtons(input: {
  viewerId: string;
  targetUserId: string;
  page: number;
  pageCount: number;
}): ActionRowBuilder<ButtonBuilder>[] {
  if (input.pageCount <= 1) return [];
  const idFor = (action: "prev" | "next", page: number) =>
    `${HISTORY_PREFIX}:${action}:${input.viewerId}:${input.targetUserId}:${page}`;
  return [
    new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder().setCustomId(idFor("prev", input.page - 1)).setLabel("Previous").setStyle(ButtonStyle.Secondary).setDisabled(input.page <= 0),
      new ButtonBuilder().setCustomId(idFor("next", input.page + 1)).setLabel("Next").setStyle(ButtonStyle.Secondary).setDisabled(input.page >= input.pageCount - 1),
    ),
  ];
}

async function buildHistoryPayload(input: {
  guildId: string;
  viewerId: string;
  targetUserId: string;
  memberLabel: string;
  page: number;
}) {
  const [history, names] = await Promise.all([
    loadMemberRaidHistory({ guildId: input.guildId, discordUserId: input.targetUserId }),
    loadClanNames(),
  ]);
  const built = buildRaidMemberHistoryEmbed({ history, memberLabel: input.memberLabel, page: input.page, clanNames: names });
  return {
    embeds: [built.embed],
    components: historyButtons({
      viewerId: input.viewerId,
      targetUserId: input.targetUserId,
      page: built.page,
      pageCount: built.pageCount,
    }),
  };
}

export async function handleRaidsHistorySubcommand(interaction: ChatInputCommandInteraction): Promise<void> {
  await interaction.deferReply({ ephemeral: true });
  if (!interaction.guildId) {
    await safeReply(interaction, { ephemeral: true, content: "This command can only be used in a server." });
    return;
  }
  const target = interaction.options.getUser("user", false) ?? interaction.user;
  if (target.id !== interaction.user.id && !(await canViewOtherHistory(interaction))) {
    await safeReply(interaction, {
      ephemeral: true,
      content: "You can only view your own raid history unless you have staff access to `/raids history`.",
    });
    return;
  }
  await interaction.editReply(
    await buildHistoryPayload({
      guildId: interaction.guildId,
      viewerId: interaction.user.id,
      targetUserId: target.id,
      memberLabel: target.username,
      page: 0,
    }),
  );
}

export async function handleRaidsHistoryButton(interaction: ButtonInteraction): Promise<void> {
  const [, , viewerId, targetUserId, rawPage] = interaction.customId.split(":");
  if (interaction.user.id !== viewerId) {
    await interaction.reply({ ephemeral: true, content: "Only the person who opened this history can use these buttons." });
    return;
  }
  if (!interaction.guildId || !targetUserId || !DISCORD_ID.test(targetUserId)) {
    await interaction.reply({ ephemeral: true, content: "This history is no longer valid. Run `/raids history` again." });
    return;
  }
  if (targetUserId !== interaction.user.id && !(await canViewOtherHistory(interaction))) {
    await interaction.reply({ ephemeral: true, content: "You no longer have staff access to this raid history." });
    return;
  }
  const member = await interaction.guild?.members.fetch(targetUserId).catch(() => null);
  await interaction.update(
    await buildHistoryPayload({
      guildId: interaction.guildId,
      viewerId,
      targetUserId,
      memberLabel: member?.user.username ?? targetUserId,
      page: Number(rawPage) || 0,
    }),
  );
}

export function isRaidsReviewButtonCustomId(customId: string): boolean {
  const parts = customId.split(":");
  return parts[0] === REVIEW_PREFIX && parts.length === 5 && (parts[1] === "older" || parts[1] === "newer");
}

export function isRaidsHistoryButtonCustomId(customId: string): boolean {
  const parts = customId.split(":");
  return parts[0] === HISTORY_PREFIX && parts.length === 5 && (parts[1] === "prev" || parts[1] === "next");
}
