/** The publish screens of `/roster season`: what will happen, the confirmation, progress and the report. */
import {
  ActionRowBuilder,
  ButtonInteraction,
  ButtonStyle,
  EmbedBuilder,
  escapeMarkdown,
  StringSelectMenuBuilder,
} from "discord.js";
import { formatError } from "../helper/formatError";
import { CwlSeasonError, type CwlSeasonService, type PublishResult, type SeasonPreview } from "../services/CwlSeasonService";
import { buttonRow, customId, pageButton } from "./RosterSeasonControls";

const FIELD_LIMIT = 1024;
/** Discord allows 25 options in one menu. */
export const EARLIER_PER_PAGE = 25;

/** Purpose: join lines up to a length limit, saying how many were left out. */
function fit(lines: string[], limit: number): string {
  let text = "";
  for (const [index, line] of lines.entries()) {
    if (text.length + line.length + 30 > limit) return `${text}…and ${lines.length - index} more`;
    text += `${line}\n`;
  }
  return text.trimEnd();
}

/** Purpose: whether confirming could still do something. */
function canPublish(preview: SeasonPreview): boolean {
  const { items, blocker, registryChanges, indexPending } = preview.publication;
  return (
    !blocker &&
    (preview.state !== "PUBLISHED" || indexPending || registryChanges > 0 || items.some((item) => item.status === "pending"))
  );
}

function counts(preview: SeasonPreview): string {
  const { items, channelId, blocker, notImported, registryChanges, indexPending } = preview.publication;
  const count = (status: string) => items.filter((item) => item.status === status).length;
  const handMade = items.filter((item) => item.status === "hand_made");
  return [
    `Create and post: **${count("pending")}**`,
    count("published") > 0 && `Already published: ${count("published")}`,
    handMade.length > 0 &&
      `Made by hand, not duplicated: ${handMade.map((item) => escapeMarkdown(item.roster.title)).join(", ")}`,
    registryChanges > 0 && `Clan list updates: ${registryChanges}`,
    indexPending && "Signup index: update",
    notImported.length > 0 &&
      `Members not imported (only possible during ${preview.season}): ${notImported.length} roster(s)`,
    `Post in: ${channelId ? `<#${channelId}>` : "the channel you confirm in"}`,
    blocker && `⚠️ ${blocker}`,
  ]
    .filter(Boolean)
    .join("\n")
    .slice(0, FIELD_LIMIT);
}

function closingLines(preview: SeasonPreview): string[] {
  return preview.publication.closing.map((roster) => `• ${escapeMarkdown(roster.title)}`);
}

/** Purpose: the preview's summary of what publishing will do, with the button that asks for confirmation. */
export function publicationSummary(preview: SeasonPreview) {
  const closing = closingLines(preview);
  return {
    fields: [
      { name: "Publishing", value: counts(preview) },
      ...(closing.length > 0
        ? [{ name: `Closes after publishing (${closing.length})`, value: fit(closing, FIELD_LIMIT) }]
        : []),
    ],
    button: pageButton(
      "Publish",
      customId("publish", preview.draftId),
      !canPublish(preview),
      ButtonStyle.Success,
    ),
  };
}

/** Purpose: the menu that picks which earlier rosters stay open, one page at a time. */
function keepOpenMenu(preview: SeasonPreview, page: number) {
  const shown = preview.publication.earlier.slice(page * EARLIER_PER_PAGE, (page + 1) * EARLIER_PER_PAGE);
  return new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
    new StringSelectMenuBuilder()
      .setCustomId(customId("keep", preview.draftId, page))
      .setPlaceholder("Keep earlier rosters open (default: close all)")
      .setMinValues(0)
      .setMaxValues(shown.length)
      .addOptions(
        shown.map((roster) => ({ label: roster.title.slice(0, 100), value: roster.id, default: roster.keep })),
      ),
  );
}

/** Purpose: the single confirmation; its button carries what was shown, so a later change is refused. */
export function renderConfirmation(preview: SeasonPreview, requestedPage = 0) {
  const { earlier } = preview.publication;
  const pages = Math.max(1, Math.ceil(earlier.length / EARLIER_PER_PAGE));
  const page = Math.min(Math.max(requestedPage, 0), pages - 1);
  const closing = closingLines(preview);
  const kept = earlier.filter((roster) => roster.keep).map((roster) => `• ${escapeMarkdown(roster.title)}`);
  const embed = new EmbedBuilder()
    .setTitle(`Publish CWL ${preview.season}?`)
    .setDescription(
      [
        counts(preview),
        closing.length > 0
          ? `\nCloses once every roster is posted:\n${fit(closing, 2000)}`
          : "\nNo earlier rosters will be closed.",
        kept.length > 0 && `\nStays open:\n${fit(kept, 800)}`,
        "\nSignups are not copied and nothing is deleted.",
      ]
        .filter(Boolean)
        .join("\n"),
    );
  const buttons = buttonRow(
    pageButton(
      "Confirm publish",
      customId("confirm", preview.draftId, preview.publication.fingerprint),
      !canPublish(preview),
      ButtonStyle.Success,
    ),
    pageButton("Back", customId("preview", preview.draftId, 0)),
    ...(pages > 1
      ? [
          pageButton("Previous", customId("publish", preview.draftId, page - 1), page === 0),
          pageButton("Next", customId("publish", preview.draftId, page + 1), page >= pages - 1),
        ]
      : []),
  );
  return {
    embeds: [embed],
    components: earlier.length > 0 ? [keepOpenMenu(preview, page), buttons] : [buttons],
    allowedMentions: { parse: [] },
  };
}

function renderResult(draftId: string, result: PublishResult) {
  const lines = result.clans.map((clan) => {
    const mark = { published: "✅", already: "☑️", hand_made: "⚠️", failed: "❌" }[clan.outcome];
    return `${mark} ${escapeMarkdown(clan.title)}${clan.detail ? `: ${clan.detail}` : ""}`;
  });
  const closed = result.closed.map((title) => `• ${escapeMarkdown(title)}`);
  const embed = new EmbedBuilder()
    .setTitle(`CWL ${result.season} · ${result.complete ? "published" : "not finished"}`)
    .setDescription(fit(lines, 4000) || "No rosters are planned.")
    .addFields({
      name: result.complete ? "Closed earlier rosters" : "Next",
      value: result.complete
        ? fit(closed, FIELD_LIMIT) || "None."
        : [
            result.indexProblem,
            "Earlier rosters stay open. Fix what is listed, open the preview and publish again; only what is missing is made.",
          ]
            .filter(Boolean)
            .join("\n"),
    });
  return {
    content: "",
    embeds: [embed],
    components: [buttonRow(pageButton("Preview", customId("preview", draftId, 0)))],
    allowedMentions: { parse: [] },
  };
}

/**
 * Purpose: publish with progress on the panel. Publishing does not depend on the panel: once Discord stops
 * accepting edits to it, the report is sent by direct message.
 */
export async function runPublication(
  interaction: ButtonInteraction,
  service: CwlSeasonService,
  draftId: string,
  fingerprint: string,
): Promise<void> {
  const show = async (payload: Parameters<ButtonInteraction["editReply"]>[0]) => {
    try {
      await interaction.editReply(payload);
      return true;
    } catch (error) {
      console.warn(`[cwl-season] stage=panel_edit_failed error=${formatError(error)}`);
      return false;
    }
  };
  const report = async (payload: ReturnType<typeof renderResult> | { content: string }) => {
    if (await show(payload)) return;
    await interaction.user
      .send({ ...payload, components: [] })
      .catch((error) => console.warn(`[cwl-season] stage=report_dm_failed error=${formatError(error)}`));
  };

  await show({ content: "Publishing…", embeds: [], components: [] });
  const members = interaction.guild?.members?.cache;
  let result: PublishResult;
  try {
    result = await service.publish({
      guildId: interaction.guildId!,
      draftId,
      userId: interaction.user.id,
      channelId: interaction.channelId,
      fingerprint,
      client: interaction.client,
      discordDisplayNamesByUserId: new Map([...(members ?? [])].map(([id, member]) => [id, member.displayName])),
      onProgress: async ({ finished, total, title, failed }) => {
        await show({ content: `Publishing… ${finished}/${total} · ${failed ? "❌" : "✅"} ${escapeMarkdown(title)}` });
      },
    });
  } catch (error) {
    if (!(error instanceof CwlSeasonError)) console.error(`[cwl-season] stage=publish_failed error=${formatError(error)}`);
    await report({
      content:
        error instanceof CwlSeasonError
          ? error.message
          : "Publishing stopped. Run `/roster season` and publish again; only what is missing is made.",
    });
    return;
  }
  await report(renderResult(draftId, result));
}
