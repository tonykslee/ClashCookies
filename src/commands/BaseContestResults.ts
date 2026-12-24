import {
  ActionRowBuilder,
  ApplicationCommandOptionType,
  AttachmentBuilder,
  ButtonBuilder,
  ButtonInteraction,
  ButtonStyle,
  ChannelType,
  ChatInputCommandInteraction,
  Client,
  escapeMarkdown,
  PermissionFlagsBits,
} from "discord.js";
import { formatError } from "../helper/formatError";
import { prisma } from "../prisma";
import { BaseContestError } from "../services/BaseContestService";
import {
  BASE_CONTEST_DEFAULT_RESULT_PLACES,
  BASE_CONTEST_MAX_RESULT_PLACES,
  BaseContestResultsService,
  ContestExport,
  ResultsPreview,
} from "../services/BaseContestResultsService";
import { formatScore } from "../services/BaseContestRanking";
import { createDiscordBaseContestResultsGateway } from "../services/BaseContestDiscordGateway";
import { FWA_LAYOUT_TYPES, FwaLayoutService, fwaLayoutService, normalizeLayoutType } from "../services/FwaLayoutService";

export const BASE_CONTEST_PUBLISH_PREFIX = "base-contest:pub:";
const NO_MENTIONS = { parse: [] as never[] };

export type ResultsCommandService = Pick<
  BaseContestResultsService,
  "setTiebreak" | "preview" | "exportEntries" | "reconcile" | "featureHandoff"
>;
export type FeatureLayoutReader = Pick<FwaLayoutService, "findCanonical">;
export type ResultsComponentService = Pick<BaseContestResultsService, "publish">;

export function createResultsService(client: Client): BaseContestResultsService {
  return new BaseContestResultsService({ prisma, gateway: createDiscordBaseContestResultsGateway(client) });
}

/** Purpose: declare the organizer's finishing subcommands beside the handlers that serve them. */
export function RESULTS_SUBCOMMAND_OPTIONS<T extends object>(option: T) {
  return [
    {
      name: "tiebreak",
      description: "Order one tie after voting closes (administrators)",
      type: ApplicationCommandOptionType.Subcommand,
      options: [
        { name: "order", description: "Every entry number of one tie, best first (for example 4,2)", type: ApplicationCommandOptionType.String, required: true },
        option,
      ],
    },
    {
      name: "publish",
      description: "Preview, then publish final results (administrators)",
      type: ApplicationCommandOptionType.Subcommand,
      options: [
        { name: "channel", description: "Results channel (remembered)", type: ApplicationCommandOptionType.Channel, required: false, channel_types: [ChannelType.GuildText, ChannelType.GuildAnnouncement] },
        { name: "places", description: `Places to announce (default ${BASE_CONTEST_DEFAULT_RESULT_PLACES})`, type: ApplicationCommandOptionType.Integer, required: false, min_value: 1, max_value: BASE_CONTEST_MAX_RESULT_PLACES },
        option,
      ],
    },
    {
      name: "reconcile",
      description: "Settle an unconfirmed results post (administrators)",
      type: ApplicationCommandOptionType.Subcommand,
      options: [
        {
          name: "action", description: "Adopt the existing message, or discard the attempt", type: ApplicationCommandOptionType.String, required: true,
          choices: [{ name: "adopt", value: "adopt" }, { name: "discard", value: "discard" }],
        },
        { name: "message", description: "For adopt: link or id of the posted results", type: ApplicationCommandOptionType.String, required: false },
        { name: "confirm", description: "For discard: you checked the channel and there is no post", type: ApplicationCommandOptionType.Boolean, required: false },
        option,
      ],
    },
    {
      name: "export",
      description: "Download entry screenshots and details to keep (administrators)",
      type: ApplicationCommandOptionType.Subcommand,
      options: [
        { name: "page", description: "Export page (default 1)", type: ApplicationCommandOptionType.Integer, required: false, min_value: 1 },
        option,
      ],
    },
    {
      name: "feature",
      description: "Get the command that features a published entry (administrators)",
      type: ApplicationCommandOptionType.Subcommand,
      options: [
        { name: "entry", description: "Entry number", type: ApplicationCommandOptionType.Integer, required: true, min_value: 1 },
        {
          name: "type", description: "FWA layout slot to feature it in", type: ApplicationCommandOptionType.String, required: true,
          choices: FWA_LAYOUT_TYPES.map((type) => ({ name: type, value: type })),
        },
        option,
      ],
    },
  ];
}

/** Purpose: accept `4,2`, `4 2` or `#4, #2`; anything else is refused rather than guessed. */
export function parseTiebreakOrder(input: string): number[] {
  const parts = input.split(/[,\s]+/).filter(Boolean);
  if (parts.length < 2 || parts.some((part) => !/^#?[1-9]\d{0,5}$/.test(part))) {
    throw new BaseContestError("INVALID_TIEBREAK", "List the tied entry numbers best first, for example `4,2`.");
  }
  return parts.map((part) => Number(part.replace("#", "")));
}

function messageLink(event: { guildId: string; resultsChannelId: string | null; resultsMessageId: string | null }): string {
  return `https://discord.com/channels/${event.guildId}/${event.resultsChannelId}/${event.resultsMessageId}`;
}

/** Purpose: render the private preview; only the `ready` and `pending` states offer the publish button. */
export function renderResultsPreview(preview: ResultsPreview) {
  const plain = (content: string) => ({ content, components: [], allowedMentions: NO_MENTIONS });
  if (preview.state === "published") return plain(`These results are already published: ${messageLink(preview.event)}`);
  if (preview.state === "blocked") {
    const list = (numbers: number[]) =>
      `${numbers.slice(0, 40).map((n) => `#${n}`).join(", ")}${numbers.length > 40 ? ` and ${numbers.length - 40} more` : ""}`;
    return plain([
      "Results cannot be published yet.",
      ...(preview.unaudited.length ? [`Not audited (\`/base-contest audit\`): ${list(preview.unaudited)}`] : []),
      ...(preview.unsynced.length ? [`Forum post missing or out of date (\`/base-contest resolve\`): ${list(preview.unsynced)}`] : []),
    ].join("\n"));
  }
  if (preview.state === "ties") {
    const lines = preview.ties.slice(0, 10).map((tie) => {
      const shown = tie.sequences.slice(0, 20);
      const more = tie.sequences.length > shown.length ? ` and ${tie.sequences.length - shown.length} more` : "";
      return `• adjusted ${formatScore(tie.quarters)}, errors ${tie.errors}: ${shown.map((n) => `#${n}`).join(", ")}${more}`;
    });
    return plain(["Order these ties first with `/base-contest tiebreak order:<best first>`:", ...lines].join("\n"));
  }
  const pending = preview.state === "pending";
  const notes = pending
    ? [
      `⚠️ An earlier publish to <#${preview.event.resultsChannelId}> was not confirmed. The button only looks for that message; it never sends again.`,
      "If it is not there, use `/base-contest reconcile action:discard`, then publish again.",
    ]
    : [`Preview only. Publishing posts the first box once in <#${preview.event.resultsChannelId}> and cannot be edited here. The second box stays private.`];
  for (const post of preview.late.slice(0, 3)) {
    notes.push(`⚠️ A discarded attempt was posted late: https://discord.com/channels/${preview.event.guildId}/${post.channelId}/${post.messageId} - delete it, or adopt it if it is still current.`);
  }
  return {
    content: notes.join("\n"),
    // The message itself is shown as an embed so it keeps its full length beside the notes.
    embeds: [{ description: preview.content }, { title: "Standings (private)", description: preview.standings }],
    components: [new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(`${BASE_CONTEST_PUBLISH_PREFIX}${preview.event.id}:${preview.digest}`)
        .setLabel(pending ? "Look for the post" : "Publish results")
        .setStyle(ButtonStyle.Danger),
    )],
    allowedMentions: NO_MENTIONS,
  };
}

/** Purpose: package one export page as private files with a manifest; no vote data is included. */
export function renderExport(result: ContestExport) {
  const manifest = {
    contest: result.event.name,
    takenAt: result.takenAt.toISOString(),
    submissionsLocked: result.submissionsLocked,
    page: result.page,
    pages: result.pages,
    publishedSequences: result.publishedSequences,
    notExported: result.notExported,
    outOfSync: result.outOfSync,
    entries: result.entries,
  };
  const problems = result.entries.filter((entry) => entry.screenshot !== "ok");
  const list = (numbers: string[]) =>
    `${numbers.slice(0, 20).join(", ")}${numbers.length > 20 ? ` and ${numbers.length - 20} more (see the manifest)` : ""}`;
  const content = [
    `Export page ${result.page}/${result.pages} · ${result.totalEntries} published ${result.totalEntries === 1 ? "entry" : "entries"}.`,
    "Download and keep these files; this private reply does not last.",
    ...(result.submissionsLocked ? [] : ["⚠️ Submissions are still open, so this is not a final copy. Export again after they lock."]),
    ...(result.notExported.length ? [`⚠️ Not included: ${list(result.notExported.map((e) => `#${e.sequence} (${e.reason})`))}.`] : []),
    ...(result.outOfSync.length ? [`⚠️ Forum post out of date: ${list(result.outOfSync.map((n) => `#${n}`))}.`] : []),
    ...(problems.length ? [`⚠️ ${problems.map((e) => `#${e.sequence} screenshot ${e.screenshot}`).join(", ")}.`] : []),
    ...(result.page < result.pages ? [`Next: \`/base-contest export page:${result.page + 1}\`.`] : []),
  ].join("\n");
  return {
    content,
    files: [
      ...result.files.map((file) => new AttachmentBuilder(file.data, { name: file.name })),
      new AttachmentBuilder(Buffer.from(JSON.stringify(manifest, null, 2)), { name: `manifest-${result.page}.json` }),
    ],
    allowedMentions: NO_MENTIONS,
  };
}

/** Purpose: show the exact `/fwa layout` command and what it would replace; the organizer decides and runs it. */
export function renderFeatureHandoff(
  handoff: Awaited<ReturnType<BaseContestResultsService["featureHandoff"]>>,
  type: (typeof FWA_LAYOUT_TYPES)[number],
  current: Awaited<ReturnType<FeatureLayoutReader["findCanonical"]>>,
) {
  const { event, entry } = handoff;
  // A backtick would leave the block, and a colon could be read as another option when pasted.
  const title = entry.title.replace(/`/g, "").replace(/:/g, " -").replace(/\s+/g, " ").trim();
  const slot = `TH${entry.townHall} ${type}`;
  return {
    content: [
      `Entry #${entry.sequence} of **${escapeMarkdown(event.name)}** by <@${entry.ownerDiscordUserId}>${entry.threadId ? ` · <#${entry.threadId}>` : ""}`,
      "Nothing was changed. To feature it, check with the entrant, then run this where `/fwa layout` is available:",
      "```",
      `/fwa layout link:${entry.layoutLink} type:${type}${title ? ` title:${title}` : ""}`,
      "```",
      current?.layoutRecord
        ? `⚠️ This replaces the current ${slot} layout${current.layoutRecord.title ? ` (${escapeMarkdown(current.layoutRecord.title)})` : ""}. The layout list is shared by every server.`
        : `${slot} is empty. The layout list is shared by every server.`,
      "The screenshot is not copied: add a permanent image with `img-url` if you want one.",
    ].join("\n"),
    allowedMentions: NO_MENTIONS,
  };
}

/** Purpose: serve tiebreak, publish preview, export and feature; the caller has already gated and deferred privately. */
export async function runResultsSubcommand(
  sub: "tiebreak" | "publish" | "reconcile" | "export" | "feature",
  interaction: ChatInputCommandInteraction,
  service: ResultsCommandService,
  layouts: FeatureLayoutReader = fwaLayoutService,
): Promise<void> {
  const guildId = interaction.guildId!;
  const contestName = interaction.options.getString("contest", false);
  if (sub === "tiebreak") {
    const { places } = await service.setTiebreak({
      guildId,
      contestName,
      sequences: parseTiebreakOrder(interaction.options.getString("order", true)),
    });
    await interaction.editReply({
      content: `Order saved: ${places.map((p) => `${p.rank}. #${p.sequence}`).join(", ")}.`,
      allowedMentions: NO_MENTIONS,
    });
    return;
  }
  if (sub === "publish") {
    const preview = await service.preview({
      guildId,
      contestName,
      channelId: interaction.options.getChannel("channel", false)?.id ?? null,
      places: interaction.options.getInteger("places", false),
    });
    await interaction.editReply(renderResultsPreview(preview));
    return;
  }
  if (sub === "reconcile") {
    const result = await service.reconcile({
      guildId,
      contestName,
      action: interaction.options.getString("action", true) === "adopt" ? "adopt" : "discard",
      message: interaction.options.getString("message", false),
      confirm: interaction.options.getBoolean("confirm", false) ?? false,
      actorUserId: interaction.user.id,
    });
    const content = result.outcome === "needs-confirmation"
      ? [
        result.search === "incomplete"
          ? "⚠️ The channel could not be searched completely, so the post may exist."
          : "No matching post was found. A delayed post can still appear.",
        `Nothing changed. Check <#${result.event.resultsChannelId}> yourself. To discard the attempt, run \`/base-contest reconcile action:discard confirm:True\`.`,
      ].join("\n")
      : result.outcome === "discarded"
        ? "Discarded the unconfirmed attempt; it is kept in the history. Run `/base-contest publish` to preview and publish again."
        : `${result.outcome === "published" ? "Recorded as published" : "Already published"}: ${messageLink(result.event)}`;
    await interaction.editReply({ content, allowedMentions: NO_MENTIONS });
    return;
  }
  if (sub === "feature") {
    const handoff = await service.featureHandoff({
      guildId,
      contestName,
      sequence: interaction.options.getInteger("entry", true),
    });
    const type = normalizeLayoutType(interaction.options.getString("type", true));
    const current = await layouts.findCanonical({ townhall: handoff.entry.townHall, type });
    await interaction.editReply(renderFeatureHandoff(handoff, type, current));
    return;
  }
  await interaction.editReply(renderExport(
    await service.exportEntries({ guildId, contestName, page: interaction.options.getInteger("page", false) ?? 1 }),
  ));
}

/** Purpose: publish only what the organizer previewed; the caller has already checked the rollout gate. */
export async function handleResultsPublishButton(
  interaction: ButtonInteraction,
  service?: ResultsComponentService,
): Promise<void> {
  const match = /^base-contest:pub:([A-Za-z0-9_-]{1,40}):([0-9a-f]{20})$/.exec(interaction.customId);
  const guildId = interaction.guildId;
  const refuse = (content: string) => interaction.reply({ content, ephemeral: true });
  if (!match || !guildId) {
    await refuse("That control is no longer valid.");
    return;
  }
  if (!interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)) {
    await refuse("Only administrators can publish contest results.");
    return;
  }
  await interaction.deferUpdate();
  const finish = (content: string) =>
    interaction.editReply({ content, embeds: [], components: [], allowedMentions: NO_MENTIONS });
  try {
    const { event, outcome } = await (service ?? createResultsService(interaction.client)).publish({
      guildId,
      eventId: match[1],
      digest: match[2],
      actorUserId: interaction.user.id,
    });
    await finish(`${outcome === "published" ? "Published" : "Already published"}: ${messageLink(event)}`);
  } catch (error) {
    if (error instanceof BaseContestError) {
      await finish(error.message);
      return;
    }
    console.error(`[base-contest] event=publish_failed guild_id=${guildId} error=${formatError(error)}`);
    await finish("That did not work. Run `/base-contest publish` again to check the state.");
  }
}
