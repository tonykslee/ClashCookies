import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonInteraction,
  ButtonStyle,
  ChatInputCommandInteraction,
  PermissionFlagsBits,
  StringSelectMenuBuilder,
  StringSelectMenuInteraction,
  escapeMarkdown,
} from "discord.js";
import { formatError } from "../helper/formatError";
import { prisma } from "../prisma";
import { BaseContestError } from "../services/BaseContestService";
import {
  Ballot,
  BaseContestVotingService,
  ContestProgress,
} from "../services/BaseContestVotingService";
import { createDiscordBaseContestGateway } from "../services/BaseContestDiscordGateway";
import { formatScore } from "../services/BaseContestRanking";
import { CommandPermissionService } from "../services/CommandPermissionService";
import {
  BASE_CONTEST_PUBLISH_PREFIX,
  handleResultsPublishButton,
  ResultsComponentService,
} from "./BaseContestResults";

export const BASE_CONTEST_CUSTOM_ID_PREFIX = "base-contest:";
export const BASE_CONTEST_PAGE_SIZE = 10;
const MAX_TEST_GUILDS = 5;

type ContestComponent = ButtonInteraction | StringSelectMenuInteraction;

export type BaseContestComponentDeps = {
  service?: Pick<BaseContestVotingService, "getBallot" | "setVotes" | "getProgress">;
  canUse?: (interaction: ContestComponent) => Promise<boolean>;
  results?: ResultsComponentService;
};

/**
 * Purpose: operator-controlled rollout shared by commands and components. Only the exact listed test guilds are
 * enabled; a missing or partly malformed list disables everything. No wildcard, no administrator bypass.
 */
export function isBaseContestEnabled(guildId: string): boolean {
  const ids = (process.env.BASE_CONTEST_TEST_GUILD_ID ?? "").split(",").map((id) => id.trim());
  if (ids.length > MAX_TEST_GUILDS || ids.some((id) => !/^[1-9]\d{16,19}$/.test(id))) return false;
  return ids.includes(guildId);
}

/** Purpose: read the caller's roles for this interaction's guild; never trusts option input. */
export function memberRoleIds(interaction: { member: unknown }): string[] {
  const roles = (interaction.member as { roles?: unknown } | null)?.roles;
  if (Array.isArray(roles)) return roles.map(String);
  const cache = (roles as { cache?: { keys: () => Iterable<string> } } | undefined)?.cache;
  return cache ? [...cache.keys()] : [];
}

export function createVotingService(interaction: ContestComponent | ChatInputCommandInteraction): BaseContestVotingService {
  return new BaseContestVotingService({ prisma, gateway: createDiscordBaseContestGateway(interaction.client) });
}

const time = (date: Date): string => `<t:${Math.floor(date.getTime() / 1000)}:F>`;
/** List lines clip long titles so a full page of escaped titles stays inside Discord's message limit. */
const entryTitle = (entry: { sequence: number; townHall: number; title: string }, max = 48): string => {
  const chars = [...entry.title];
  const title = chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : entry.title;
  return `#${entry.sequence} TH${entry.townHall} ${escapeMarkdown(title)}`;
};

function pageOf<T>(items: T[], requested: number): { page: number; pages: number; items: T[] } {
  const pages = Math.max(1, Math.ceil(items.length / BASE_CONTEST_PAGE_SIZE));
  const page = Math.min(Math.max(0, Number.isInteger(requested) ? requested : 0), pages - 1);
  return { page, pages, items: items.slice(page * BASE_CONTEST_PAGE_SIZE, (page + 1) * BASE_CONTEST_PAGE_SIZE) };
}

function navigationRow(kind: "v" | "r", eventId: string, page: number, pages: number): ActionRowBuilder<ButtonBuilder> {
  const button = (action: string, label: string, target: number, disabled = false) =>
    new ButtonBuilder()
      .setCustomId(`${BASE_CONTEST_CUSTOM_ID_PREFIX}${kind}${action}:${eventId}:${target}`)
      .setLabel(label)
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(disabled);
  const paging = pages > 1
    ? [button("p", "Previous", page - 1, page === 0), button("n", "Next", page + 1, page >= pages - 1)]
    : [];
  return new ActionRowBuilder<ButtonBuilder>().addComponents(...paging, button("f", "Refresh", page));
}

/** Purpose: render one member's private ballot; it shows their own choices and never any totals. */
export function renderBallot(ballot: Ballot, requestedPage: number, notice?: string) {
  const { event } = ballot;
  const voted = new Set(ballot.votedEntryIds);
  const { page, pages, items } = pageOf(ballot.entries, requestedPage);
  const lines = [
    ...(notice ? [`> ${notice}`] : []),
    `**${escapeMarkdown(event.name)}** · voting closes ${time(event.votingClosesAt!)}`,
    `Votes used: **${voted.size}/${event.maxVotesPerMember}**${pages > 1 ? ` · page ${page + 1}/${pages}` : ""}`,
    "",
    ...(items.length
      ? items.map((entry) => `${voted.has(entry.id) ? "✅" : "▫️"} ${entryTitle(entry)}${entry.threadId ? ` · <#${entry.threadId}>` : ""}`)
      : ["There are no entries you can vote for."]),
    "",
    items.length ? "Tick the entries on this page you want to vote for; untick to remove a vote. Changes save at once." : "",
    `${ballot.ownEntryCount ? "Your own entries are not listed. " : ""}Votes are private and totals stay hidden until voting closes.`,
  ];
  const select = items.length
    ? new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
      new StringSelectMenuBuilder()
        .setCustomId(`${BASE_CONTEST_CUSTOM_ID_PREFIX}vs:${event.id}:${page}`)
        .setPlaceholder("Choose entries to vote for")
        .setMinValues(0)
        // Never below the number already ticked here, which Discord would reject.
        .setMaxValues(Math.min(items.length, Math.max(event.maxVotesPerMember, items.filter((e) => voted.has(e.id)).length)))
        .addOptions(items.map((entry) => ({
          label: `#${entry.sequence} TH${entry.townHall} ${entry.title}`.slice(0, 100),
          value: entry.id,
          default: voted.has(entry.id),
        }))),
    )
    : null;
  return {
    content: lines.join("\n"),
    components: [...(select ? [select] : []), navigationRow("v", event.id, page, pages)],
    allowedMentions: { parse: [] as never[] },
  };
}

/** Purpose: render the organizer view: participation while voting runs, ranked totals only once it has closed. */
export function renderProgress(progress: ContestProgress, requestedPage: number) {
  const { event, phase } = progress;
  const schedule = phase === "unconfigured"
    ? "Voting is not set up yet."
    : phase === "upcoming"
      ? `Voting opens ${time(event.votingOpensAt!)} and closes ${time(event.votingClosesAt!)}.`
      : phase === "open"
        ? `Voting is open until ${time(event.votingClosesAt!)}.`
        : `Voting closed ${time(event.votingClosesAt!)}.`;
  const lines = [
    `**${escapeMarkdown(event.name)}** · ${schedule}`,
    `Published entries: ${progress.publishedEntries} · voters: ${progress.voters} · votes cast: ${progress.votesCast}`,
  ];
  if (phase !== "unconfigured") {
    lines.push(`Limit ${event.maxVotesPerMember} per member · ${event.voterRoleId ? `voter role <@&${event.voterRoleId}>` : "all members may vote"}`);
  }
  if (progress.unresolved.length && !progress.results) {
    const shown = progress.unresolved.slice(0, BASE_CONTEST_PAGE_SIZE);
    lines.push(
      `⚠️ Voting is on hold: ${progress.unresolved.length} unresolved ${progress.unresolved.length === 1 ? "entry" : "entries"}.`,
      ...shown.map((entry) =>
        `#${entry.sequence} by <@${entry.ownerDiscordUserId}> - ${entry.status === "PENDING" ? "never posted; entrant submits it again" : "thread out of date; entrant repeats the edit"}`),
      ...(progress.unresolved.length > shown.length ? [`…and ${progress.unresolved.length - shown.length} more.`] : []),
      "Once submissions close, use `/base-contest resolve` to retry a thread update or withdraw an entry.",
    );
  }
  if (!progress.results) {
    lines.push("Per-entry totals are hidden until voting closes.");
    return { content: lines.join("\n"), components: [navigationRow("r", event.id, 0, 1)], allowedMentions: { parse: [] as never[] } };
  }
  const { page, pages, items } = pageOf(progress.results, requestedPage);

  if (progress.unresolved.length) lines.push(`⚠️ Unresolved entries: ${progress.unresolved.length}.`);
  const unaudited = progress.results.filter((entry) => entry.errors === null).length;
  if (unaudited) lines.push(`⚠️ ${unaudited} not audited: the order is provisional.`);
  lines.push(
    "",
    ...(items.length
      ? items.map((entry) =>
        `${entry.disqualified ? "DQ" : `${entry.rank}.`} ${entryTitle(entry, 28)} · <@${entry.ownerDiscordUserId}> · votes ${entry.votes} · errors ${entry.errors ?? "?"} · **${entry.disqualified ? "disqualified" : formatScore(entry.quarters)}**${entry.tied ? " (tie)" : entry.tieBroken ? " (tie broken)" : ""}`)
      : ["No published entries."]),
    "",
    `${pages > 1 ? `Page ${page + 1}/${pages}. ` : ""}${event.resultsPublishedAt ? "Final results are published." : "Bold is the adjusted score. Audit every entry, order ties with `/base-contest tiebreak`, then `publish`."}`,
  );
  return { content: lines.join("\n"), components: [navigationRow("r", event.id, page, pages)], allowedMentions: { parse: [] as never[] } };
}

export function isBaseContestCustomId(customId: string): boolean {
  return customId.startsWith(BASE_CONTEST_CUSTOM_ID_PREFIX);
}

async function followUpPrivate(interaction: ContestComponent, content: string): Promise<void> {
  await interaction.followUp({ content, ephemeral: true, allowedMentions: { parse: [] } });
}

/** Purpose: handle ballot and results controls, rechecking the gate, guild and permission on every click. */
export async function handleBaseContestComponent(
  interaction: ContestComponent,
  deps: BaseContestComponentDeps = {},
): Promise<void> {
  // The publish button has its own id shape but the same rollout gate.
  if (interaction.customId.startsWith(BASE_CONTEST_PUBLISH_PREFIX) && interaction.guildId && isBaseContestEnabled(interaction.guildId)) {
    await handleResultsPublishButton(interaction as ButtonInteraction, deps.results);
    return;
  }
  const match = /^base-contest:(v[spnf]|r[pnf]):([A-Za-z0-9_-]{1,40}):(-?\d{1,4})$/.exec(interaction.customId);
  const guildId = interaction.guildId;
  if (!match || !guildId || !isBaseContestEnabled(guildId)) {
    await interaction.reply({ content: "Base contests are not enabled here.", ephemeral: true });
    return;
  }
  const [, action, eventId, pageText] = match;
  const page = Number(pageText);
  await interaction.deferUpdate();
  try {
    const service = deps.service ?? createVotingService(interaction);
    if (action.startsWith("r")) {
      if (!interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)) {
        await followUpPrivate(interaction, "Only administrators can view contest results.");
        return;
      }
      await interaction.editReply(renderProgress(await service.getProgress({ guildId, eventId }), page));
      return;
    }

    const canUse = deps.canUse
      ?? ((i: ContestComponent) => new CommandPermissionService().canUseAnyTarget(["base-contest"], i));
    if (!(await canUse(interaction))) {
      await followUpPrivate(interaction, "You do not have permission to use /base-contest.");
      return;
    }
    const voter = { guildId, eventId, voterUserId: interaction.user.id, memberRoleIds: memberRoleIds(interaction) };
    let notice: string | undefined;
    try {
      if (action === "vs") {
        const select = interaction as StringSelectMenuInteraction;
        // The offered options come from the bot's own message, so a click only ever changes what it showed.
        const offeredEntryIds = select.component.options.map((option) => option.value);
        const saved = await service.setVotes({ ...voter, offeredEntryIds, selectedEntryIds: select.values });
        notice = saved.added || saved.removed ? "Your votes are saved." : "No change.";
      }
    } catch (error) {
      if (!(error instanceof BaseContestError)) throw error;
      notice = `Nothing changed. ${error.message}`;
    }
    try {
      await interaction.editReply(renderBallot(await service.getBallot(voter), page, notice));
    } catch (error) {
      if (!(error instanceof BaseContestError)) throw error;
      // The window or eligibility no longer allows a ballot: retire the controls.
      await interaction.editReply({ content: notice ?? error.message, components: [], allowedMentions: { parse: [] } });
    }
  } catch (error) {
    if (error instanceof BaseContestError) {
      await followUpPrivate(interaction, error.message);
      return;
    }
    console.error(`[base-contest] event=component_failed action=${action} guild_id=${guildId} error=${formatError(error)}`);
    await followUpPrivate(interaction, "That did not work. Please refresh and check your votes.");
  }
}
