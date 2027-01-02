import {
  ActionRowBuilder,
  type APIEmbed,
  ApplicationCommandOptionType,
  AutocompleteInteraction,
  ButtonBuilder,
  ButtonInteraction,
  ButtonStyle,
  ChatInputCommandInteraction,
  Client,
  EmbedBuilder,
  StringSelectMenuBuilder,
  StringSelectMenuInteraction,
} from "discord.js";
import { Command } from "../Command";
import { Commands } from "../Commands";
import { GUILD_SERVER_COMMANDS } from "./GuildServerCommands";
import { formatError } from "../helper/formatError";
import { buildNonNotifyingPostToChannelPayload } from "../helper/nonNotifyingPostToChannel";
import { policyDecision, serverFeaturesOfCommand } from "../services/platformPolicy/activePolicy";
import { commandWaitsForSetup, guildDuskitsOpen, isCurrentAdditionalGuildCommandAllowed, isCurrentAdditionalGuildCommandListed } from "../services/AdditionalGuildCommandRegistration";
import {
  buildUsageLines,
  COMMAND_DOCS,
  type CommandDoc,
  getAdminDefaultTargetsForCommand,
  getFwaLeaderDefaultTargetsForCommand,
  getHelpCommandDoc,
  getHelpDocumentedCommandNames,
} from "../services/CommandDocumentation";

export {
  buildUsageLines,
  getAdminDefaultTargetsForCommand,
  getFwaLeaderDefaultTargetsForCommand,
  getHelpCommandDoc,
  getHelpDocumentedCommandNames,
};

const OVERVIEW_PAGE_SIZE = 4;
const HELP_TIMEOUT_MS = 10 * 60 * 1000;
const HELP_POST_BUTTON_PREFIX = "help-post-channel";

type HelpField = {
  name: string;
  value: string;
  inline: boolean;
};

type HelpEmbedPage = {
  description?: string;
  fields: HelpField[];
};

const DISCORD_EMBED_LIMITS = {
  title: 256,
  description: 4096,
  fieldName: 256,
  fieldValue: 1024,
  fieldsPerEmbed: 25,
  totalChars: 5800,
} as const;

const HELP_DETAIL_MAX_EMBEDS = 10;
const HELP_DETAIL_SOFT_PAGE_TARGET = 3500;
const HELP_DETAIL_HARD_PAGE_LIMIT = 4000;
const HELP_DETAIL_FOOTER_RESERVE = 240;

function truncateForDiscord(text: string, maxLength: number): string {
  const suffix = "…";
  if (maxLength <= 0) return "";
  if (text.length <= maxLength) return text;
  if (maxLength <= suffix.length) return text.slice(0, maxLength);
  return `${text.slice(0, maxLength - suffix.length)}${suffix}`;
}

function splitTextByLength(text: string, maxLength: number): string[] {
  if (text.length <= maxLength) return [text];

  const parts: string[] = [];
  for (let start = 0; start < text.length; start += maxLength) {
    parts.push(text.slice(start, start + maxLength));
  }
  return parts;
}

function chunkFormattedLines(lines: string[], maxLength: number): string[] {
  const chunks: string[] = [];
  let current = "";

  for (const line of lines) {
    const lineParts = splitTextByLength(line, maxLength);
    for (const part of lineParts) {
      if (!current) {
        current = part;
        continue;
      }

      if (current.length + 1 + part.length <= maxLength) {
        current = `${current}\n${part}`;
      } else {
        chunks.push(current);
        current = part;
      }
    }
  }

  if (current) chunks.push(current);
  return chunks;
}

function buildSectionFields(
  sectionName: string,
  lines: string[],
  formatter: (line: string) => string,
): HelpField[] {
  const formattedLines = lines.map(formatter);
  const chunks = chunkFormattedLines(
    formattedLines.length > 0 ? formattedLines : [""],
    DISCORD_EMBED_LIMITS.fieldValue,
  );

  return chunks.map((chunk, index) => ({
    name: truncateForDiscord(
      chunks.length > 1
        ? `${sectionName} (${index + 1}/${chunks.length})`
        : sectionName,
      DISCORD_EMBED_LIMITS.fieldName,
    ),
    value: truncateForDiscord(chunk || " ", DISCORD_EMBED_LIMITS.fieldValue),
    inline: false,
  }));
}

function createPage(description?: string): HelpEmbedPage {
  return {
    description,
    fields: [],
  };
}

function pageCharCount(
  page: HelpEmbedPage,
  title: string,
  footerReserve: number,
): number {
  return (
    title.length +
    (page.description?.length ?? 0) +
    page.fields.reduce((sum, field) => sum + field.name.length + field.value.length, 0) +
    footerReserve
  );
}

export function getHelpEmbedCharacterCount(embed: APIEmbed): number {
  return (
    (embed.title?.length ?? 0) +
    (embed.description?.length ?? 0) +
    (embed.footer?.text?.length ?? 0) +
    (embed.fields?.reduce(
      (sum, field) => sum + field.name.length + field.value.length,
      0,
    ) ?? 0)
  );
}

function toEmbed(
  page: HelpEmbedPage,
  title: string,
  footer: string,
): EmbedBuilder {
  const embed = new EmbedBuilder().setTitle(
    truncateForDiscord(title, DISCORD_EMBED_LIMITS.title),
  );

  embed.setColor(0x57f287);

  if (page.description) {
    embed.setDescription(truncateForDiscord(page.description, DISCORD_EMBED_LIMITS.description));
  }

  for (const field of page.fields) {
    embed.addFields(field);
  }

  embed.setFooter({ text: footer });
  return embed;
}

function buildHelpDetailFooter(
  baseFooter: string,
  omittedPages: number,
  trimmedFields: number,
): string {
  const suffixParts: string[] = [];
  if (omittedPages > 0) {
    suffixParts.push(
      `Continued/truncated: ${omittedPages} additional page(s) omitted to stay within Discord's 10-embed limit.`,
    );
  }
  if (trimmedFields > 0) {
    suffixParts.push(
      `${trimmedFields} field(s) trimmed to fit Discord's 6000-char embed limit.`,
    );
  }

  return suffixParts.length > 0
    ? `${baseFooter} ${suffixParts.join(" ")}`
    : baseFooter;
}

function finalizeHelpDetailPage(
  page: HelpEmbedPage,
  title: string,
  baseFooter: string,
): EmbedBuilder {
  const workingPage: HelpEmbedPage = {
    description: page.description,
    fields: [...page.fields],
  };
  let omittedFields = 0;
  let footer = baseFooter;
  let embed = toEmbed(workingPage, title, footer);

  while (getHelpEmbedCharacterCount(embed.toJSON()) > HELP_DETAIL_HARD_PAGE_LIMIT) {
    if (workingPage.fields.length > 0) {
      workingPage.fields.pop();
      omittedFields += 1;
      footer = buildHelpDetailFooter(baseFooter, 0, omittedFields);
      embed = toEmbed(workingPage, title, footer);
      continue;
    }

    if (workingPage.description) {
      const fixedSize = getHelpEmbedCharacterCount({
        title: title.length > 0 ? title : undefined,
        description: undefined,
        footer: footer.length > 0 ? { text: footer } : undefined,
        fields: workingPage.fields.map((field) => ({
          name: field.name,
          value: field.value,
          inline: field.inline,
        })),
      });
      const remaining = Math.max(0, HELP_DETAIL_HARD_PAGE_LIMIT - fixedSize);
      const nextDescription = truncateForDiscord(
        workingPage.description,
        remaining,
      );
      if (nextDescription === workingPage.description) {
        break;
      }
      workingPage.description = nextDescription;
      footer = buildHelpDetailFooter(baseFooter, 0, omittedFields);
      embed = toEmbed(workingPage, title, footer);
      continue;
    }

    break;
  }

  return embed;
}

export function buildHelpDetailEmbeds(
  command: Pick<Command, "name" | "description" | "options">,
  docOverride?: CommandDoc,
): EmbedBuilder[] {
  const usageLines = buildUsageLines(command as Command);
  // `COMMAND_DOCS` describes the primary commands, not the variants other servers get.
  const doc = GUILD_SERVER_COMMANDS.get(command.name) === command ? undefined : docOverride ?? COMMAND_DOCS[command.name];
  const adminDefaults = getAdminDefaultTargetsForCommand(command.name);
  const fwaLeaderDefaults = getFwaLeaderDefaultTargetsForCommand(command.name);

  const detailLines = doc?.details ?? [
    "Use this command to run the described operation.",
    "If this command has subcommands, use one of the syntax lines below.",
  ];

  const exampleLines = doc?.examples?.length
    ? doc.examples
    : [usageLines[0] ?? `/${command.name}`];

  const accessTextLines: string[] = [];
  if (fwaLeaderDefaults.length > 0) {
    accessTextLines.push(
      `FWA Leader role + Administrator by default: ${fwaLeaderDefaults.map((t) => `\`${t}\``).join(", ")}`,
    );
  }
  if (adminDefaults.length > 0) {
    accessTextLines.push(
      `Admin-only by default: ${adminDefaults.map((t) => `\`${t}\``).join(", ")}`,
    );
  }
  const accessText =
    accessTextLines.length > 0
      ? accessTextLines.join("\n")
      : "Default access: everyone (unless restricted with `/permission`).";

  const allFields = [
    ...buildSectionFields("What It Does", detailLines, (line) => `- ${line}`),
    ...buildSectionFields("Syntax", usageLines, (line) => `\`${line}\``),
    ...buildSectionFields("Examples", exampleLines, (line) => `\`${line}\``),
    ...buildSectionFields("Access", [accessText, "Use `/permission add` to whitelist roles."], (line) => line),
  ];

  const baseTitle = `/${command.name}`;
  const pages: HelpEmbedPage[] = [];
  let current = createPage(
    truncateForDiscord(doc?.summary ?? command.description, DISCORD_EMBED_LIMITS.description),
  );

  for (const field of allFields) {
    const projectedCharCount = pageCharCount(
      current,
      baseTitle,
      HELP_DETAIL_FOOTER_RESERVE,
    );
    const fieldCharCount = field.name.length + field.value.length;
    const exceedsFieldCount = current.fields.length >= DISCORD_EMBED_LIMITS.fieldsPerEmbed;
    const exceedsPageChars =
      projectedCharCount + fieldCharCount > HELP_DETAIL_SOFT_PAGE_TARGET;

    if (current.fields.length > 0 && (exceedsFieldCount || exceedsPageChars)) {
      pages.push(current);
      current = createPage(undefined);
    }

    current.fields.push(field);
  }

  pages.push(current);

  const cappedPages = pages.slice(0, HELP_DETAIL_MAX_EMBEDS);
  const truncatedPages = pages.length - cappedPages.length;
  const totalPages = cappedPages.length;

  return cappedPages.map((page, index) => {
    const isLastCappedPage = index === cappedPages.length - 1;
    const footer =
      totalPages === 1
        ? "Select another command or click Back to overview."
        : `Help details page ${index + 1}/${totalPages}. Select another command or click Back to overview.`;
    const pageFooter =
      truncatedPages > 0 && isLastCappedPage
        ? buildHelpDetailFooter(footer, truncatedPages, 0)
        : footer;
    return finalizeHelpDetailPage(page, baseTitle, pageFooter);
  });
}

export type HelpRenderState = {
  page: number;
  selectedCommand: string;
  detailView: boolean;
  detailPage: number;
};

/** Purpose: list the commands a server can use. Outside `GUILD_ID` that is only what is registered there. */
async function getAllCommands(guildId: string | null): Promise<Command[]> {
  const primaryId = process.env.GUILD_ID ?? "";
  const elsewhere = Boolean(primaryId && guildId && guildId !== primaryId);
  const listed = await Promise.all(Commands.map(async (command) =>
    command.name !== "release-notes"
      && (!elsewhere || await isCurrentAdditionalGuildCommandListed(guildId!, command.name))
      && !serverFeaturesOfCommand(command.name).some((id) => policyDecision(id, { guildId }) === "refused")));
  const noAdmin = elsewhere && await commandWaitsForSetup(guildId, "dusk", "admin");
  return Commands
    .filter((_command, index) => listed[index])
    .map((command) => (elsewhere ? (GUILD_SERVER_COMMANDS.get(command.name) ?? command) : command))
    // Duskit rewards in `/clan` show only where Duskits are open.
    .map((command) => (elsewhere && command.name === "clan" && !guildDuskitsOpen(guildId!)
      ? { ...command, options: command.options?.filter((option) => option.name !== "rewards") }
      : command))
    .map((command) => (noAdmin && command.name === "dusk"
      ? { ...command, options: command.options?.filter((option) => option.name !== "admin") }
      : command))
    .sort((a, b) => a.name.localeCompare(b.name));
}

function getOverviewEmbed(
  commands: Command[],
  state: HelpRenderState,
): EmbedBuilder {
  const pageCount = Math.max(
    1,
    Math.ceil(commands.length / OVERVIEW_PAGE_SIZE),
  );
  const safePage = Math.max(0, Math.min(state.page, pageCount - 1));
  const start = safePage * OVERVIEW_PAGE_SIZE;
  const slice = commands.slice(start, start + OVERVIEW_PAGE_SIZE);

  const embed = new EmbedBuilder()
    .setTitle("Help Center")
    .setColor(0x5865f2)
    .setDescription(
      "Use **Previous/Next** to browse pages, then pick a command from the dropdown for details.",
    )
    .setFooter({ text: `Overview page ${safePage + 1}/${pageCount}` });

  for (const cmd of slice) {
    const usage = buildUsageLines(cmd)[0] ?? `/${cmd.name}`;
    const exampleLine = `\nExample: \`${usage}\``;
    const descriptionLimit = Math.max(
      0,
      DISCORD_EMBED_LIMITS.fieldValue - exampleLine.length,
    );
    const fieldValue = truncateForDiscord(
      `${truncateForDiscord(cmd.description, descriptionLimit)}${exampleLine}`,
      DISCORD_EMBED_LIMITS.fieldValue,
    );
    embed.addFields({
      name: `/${cmd.name}`,
      value: fieldValue,
      inline: false,
    });
  }

  return embed;
}

function getControls(
  commands: Command[],
  state: HelpRenderState,
  interactionId: string,
  allowPostToChannel: boolean,
  detailPageCount: number,
) {
  const pageCount = Math.max(
    1,
    Math.ceil(commands.length / OVERVIEW_PAGE_SIZE),
  );
  const prevId = `help-prev:${interactionId}`;
  const nextId = `help-next:${interactionId}`;
  const backId = `help-back:${interactionId}`;
  const closeId = `help-close:${interactionId}`;
  const postId = `${HELP_POST_BUTTON_PREFIX}:${interactionId}`;
  const selectId = `help-select:${interactionId}`;

  const buttonRow = new ActionRowBuilder<ButtonBuilder>();
  if (state.detailView) {
    if (detailPageCount > 1) {
      buttonRow.addComponents(
        new ButtonBuilder()
          .setCustomId(prevId)
          .setLabel("Previous")
          .setStyle(ButtonStyle.Secondary)
          .setDisabled(state.detailPage <= 0),
        new ButtonBuilder()
          .setCustomId(nextId)
          .setLabel("Next")
          .setStyle(ButtonStyle.Secondary)
          .setDisabled(state.detailPage >= detailPageCount - 1),
      );
    }
    buttonRow.addComponents(
      new ButtonBuilder()
        .setCustomId(backId)
        .setLabel("Back")
        .setStyle(ButtonStyle.Secondary),
      new ButtonBuilder()
        .setCustomId(closeId)
        .setLabel("Close")
        .setStyle(ButtonStyle.Danger),
    );
    if (allowPostToChannel) {
      buttonRow.addComponents(
        new ButtonBuilder()
          .setCustomId(postId)
          .setLabel("Post to Channel")
          .setStyle(ButtonStyle.Primary),
      );
    }
  } else {
    buttonRow.addComponents(
      new ButtonBuilder()
        .setCustomId(prevId)
        .setLabel("Previous")
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(state.page <= 0),
      new ButtonBuilder()
        .setCustomId(nextId)
        .setLabel("Next")
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(state.page >= pageCount - 1),
      new ButtonBuilder()
        .setCustomId(closeId)
        .setLabel("Close")
        .setStyle(ButtonStyle.Danger),
    );
    if (allowPostToChannel) {
      buttonRow.addComponents(
        new ButtonBuilder()
          .setCustomId(postId)
          .setLabel("Post to Channel")
          .setStyle(ButtonStyle.Primary),
      );
    }
  }

  const select = new StringSelectMenuBuilder()
    .setCustomId(selectId)
    .setPlaceholder("Drill down into a command")
    .addOptions(
      commands.slice(0, 25).map((cmd) => ({
        label: `/${cmd.name}`.slice(0, 100),
        description: cmd.description.slice(0, 100),
        value: cmd.name,
        default: cmd.name === state.selectedCommand,
      })),
    );

  const selectRow =
    new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(select);
  return [buttonRow, selectRow];
}

function getResponsePayload(
  commands: Command[],
  state: HelpRenderState,
  interactionId: string,
  allowPostToChannel: boolean,
) {
  const selected =
    commands.find((cmd) => cmd.name === state.selectedCommand) ?? commands[0];
  const detailEmbeds = state.detailView ? buildHelpDetailEmbeds(selected) : [];
  const selectedDetailPage = Math.max(
    0,
    Math.min(state.detailPage, Math.max(0, detailEmbeds.length - 1)),
  );
  const embeds = state.detailView
    ? [detailEmbeds[selectedDetailPage] ?? detailEmbeds[0] ?? getOverviewEmbed(commands, state)]
    : [getOverviewEmbed(commands, state)];
  const components = getControls(
    commands,
    state,
    interactionId,
    allowPostToChannel,
    detailEmbeds.length,
  );
  return { embeds, components };
}

export function setHelpSelectedCommand(
  state: HelpRenderState,
  commands: Command[],
  commandName: string,
): void {
  const match = commands.find((cmd) => cmd.name === commandName);
  if (!match) return;
  state.selectedCommand = match.name;
  state.detailView = true;
  state.detailPage = 0;
  state.page = Math.floor(
    commands.findIndex((cmd) => cmd.name === match.name) / OVERVIEW_PAGE_SIZE,
  );
}

export function moveHelpDetailPage(
  state: HelpRenderState,
  delta: number,
  pageCount: number,
): void {
  if (pageCount <= 0) {
    state.detailPage = 0;
    return;
  }

  state.detailPage = Math.max(
    0,
    Math.min(state.detailPage + delta, pageCount - 1),
  );
}

/** Purpose: move the overview navigation index without changing the selected command detail page. */
export function moveHelpOverviewPage(
  state: HelpRenderState,
  delta: number,
  pageCount: number,
): void {
  if (pageCount <= 0) {
    state.page = 0;
    return;
  }

  state.page = Math.max(0, Math.min(state.page + delta, pageCount - 1));
}

export const Help: Command = {
  name: "help",
  description: "Browse commands, examples, and usage details",
  options: [
    {
      name: "command",
      description: "Jump directly to one command",
      type: ApplicationCommandOptionType.String,
      required: false,
      autocomplete: true,
    },
    {
      name: "visibility",
      description: "Response visibility",
      type: ApplicationCommandOptionType.String,
      required: false,
      choices: [
        { name: "private", value: "private" },
        { name: "public", value: "public" },
      ],
    },
  ],
  run: async (_client: Client, interaction: ChatInputCommandInteraction) => {
    const commands = await getAllCommands(interaction.guildId);
    const requestedCommand = interaction.options
      .getString("command", false)
      ?.trim()
      .toLowerCase();
    const visibility =
      interaction.options.getString("visibility", false) ?? "private";
    const isPublic = visibility === "public";
    const allowPostToChannel = !isPublic;

    const state: HelpRenderState = {
      page: 0,
      selectedCommand: commands[0]?.name ?? "help",
      detailView: false,
      detailPage: 0,
    };

    if (requestedCommand) {
      const match = commands.find((cmd) => cmd.name === requestedCommand);
      if (!match) {
        await interaction.reply({
          ephemeral: true,
          content: `Unknown command \`${requestedCommand}\`. Try \`/help\` and select from the list.`,
        });
        return;
      }
      setHelpSelectedCommand(state, commands, match.name);
    }

    await interaction.reply({
      ephemeral: !isPublic,
      ...getResponsePayload(
        commands,
        state,
        interaction.id,
        allowPostToChannel,
      ),
    });

    const message = await interaction.fetchReply();
    const collector = message.createMessageComponentCollector({
      time: HELP_TIMEOUT_MS,
    });

    collector.on(
      "collect",
      async (component: ButtonInteraction | StringSelectMenuInteraction) => {
        try {
          if (!isCurrentAdditionalGuildCommandAllowed(interaction.guildId, "help")) return;
          if (component.user.id !== interaction.user.id) {
            await component.reply({
              ephemeral: true,
              content: "Only the user who opened this help menu can use it.",
            });
            return;
          }

          if (component.isButton()) {
            const selectedCommand =
              commands.find((cmd) => cmd.name === state.selectedCommand) ??
              commands[0];
            const selectedCommandPageCount = buildHelpDetailEmbeds(
              selectedCommand ?? commands[0],
            ).length;

            if (component.customId === `help-prev:${interaction.id}`) {
              if (state.detailView) {
                moveHelpDetailPage(state, -1, selectedCommandPageCount);
              } else {
                moveHelpOverviewPage(state, -1, Math.ceil(commands.length / OVERVIEW_PAGE_SIZE));
              }
            } else if (
              component.customId === `help-next:${interaction.id}`
            ) {
              if (state.detailView) {
                moveHelpDetailPage(state, 1, selectedCommandPageCount);
              } else {
                moveHelpOverviewPage(state, 1, Math.ceil(commands.length / OVERVIEW_PAGE_SIZE));
              }
            } else if (component.customId === `help-back:${interaction.id}`) {
              state.detailView = false;
            } else if (component.customId === `help-close:${interaction.id}`) {
              await component.update({
                content: "Help closed.",
                embeds: [],
                components: [],
              });
              collector.stop("closed");
              return;
            } else if (
              component.customId ===
              `${HELP_POST_BUTTON_PREFIX}:${interaction.id}`
            ) {
              const payload = getResponsePayload(
                commands,
                state,
                interaction.id,
                allowPostToChannel,
              );
              const postChannel = interaction.channel as
                | {
                    send?: (
                      input: ReturnType<
                        typeof buildNonNotifyingPostToChannelPayload
                      >,
                    ) => Promise<unknown>;
                  }
                | null;
              if (!postChannel || typeof postChannel.send !== "function") {
                await component.reply({
                  ephemeral: true,
                  content: "Could not post help in this channel.",
                });
                return;
              }
              await postChannel.send(
                buildNonNotifyingPostToChannelPayload({
                  embeds: payload.embeds,
                }),
              );
              await component.reply({
                ephemeral: true,
                content: "Posted to channel.",
              });
              return;
            }
          } else if (component.isStringSelectMenu()) {
            const picked = component.values[0];
            const found = commands.find((cmd) => cmd.name === picked);
            if (found) {
              setHelpSelectedCommand(state, commands, found.name);
            }
          }

          await component.update(
            getResponsePayload(
              commands,
              state,
              interaction.id,
              allowPostToChannel,
            ),
          );
        } catch (err) {
          console.error(`help component handler failed: ${formatError(err)}`);
          try {
            if (!component.replied && !component.deferred) {
              await component.reply({
                ephemeral: true,
                content: "Failed to update help menu.",
              });
            }
          } catch {
            // no-op
          }
        }
      },
    );

    collector.on("end", async (_collected, reason) => {
      if (reason === "closed") return;

      try {
        await interaction.editReply({ components: [] });
      } catch {
        // no-op
      }
    });
  },
  autocomplete: async (interaction: AutocompleteInteraction) => {
    const focused = interaction.options.getFocused(true);
    if (focused.name !== "command") {
      await interaction.respond([]);
      return;
    }

    const query = String(focused.value ?? "")
      .trim()
      .toLowerCase();
    const names = (await getAllCommands(interaction.guildId)).map((cmd) => cmd.name);
    const starts = names.filter((name) => name.startsWith(query));
    const contains = names.filter(
      (name) => !name.startsWith(query) && name.includes(query),
    );

    await interaction.respond(
      [...starts, ...contains].slice(0, 25).map((name) => ({
        name,
        value: name,
      })),
    );
  },
};
