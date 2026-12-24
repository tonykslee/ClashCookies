/**
 * The `/roster season` panel. It only renders CwlSeasonService views and forwards choices to it.
 * Every control carries the draft id in its custom id, so a panel keeps working after a restart.
 */
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonInteraction,
  ButtonStyle,
  ChannelSelectMenuInteraction,
  ChatInputCommandInteraction,
  EmbedBuilder,
  escapeMarkdown,
  ModalBuilder,
  ModalSubmitInteraction,
  RoleSelectMenuInteraction,
  StringSelectMenuBuilder,
  StringSelectMenuInteraction,
  TextInputBuilder,
  TextInputStyle,
} from "discord.js";
import { formatError } from "../helper/formatError";
import { CoCService } from "../services/CoCService";
import { CommandPermissionService } from "../services/CommandPermissionService";
import {
  LEAGUE_KEY_LABELS,
  SEED_TARGETS,
  type SeasonClanType,
  type SeasonDecision,
  type SeasonLeagueKey,
  type SeedTarget,
} from "../services/CwlSeasonPlan";
import {
  CwlSeasonError,
  CwlSeasonService,
  type SeasonClanView,
  type SeasonDraftChange,
  type SeasonDraftView,
  type SeasonPreview,
} from "../services/CwlSeasonService";
import {
  buildForm,
  pickedRule,
  readForm,
  readScope,
  renderDisplayRules,
  renderPresetList,
  renderRules,
  renderSettings,
  type FormName,
} from "./RosterSeasonEditing";
import {
  EARLIER_PER_PAGE,
  publicationSummary,
  renderConfirmation,
  runPublication,
} from "./RosterSeasonPublishing";
import { buttonRow, customId, describeRules, pageButton, PREFIX, weight } from "./RosterSeasonControls";
const STATE_LABELS: Record<string, string> = { PUBLISHING: "partly published", PUBLISHED: "published" };
const CLANS_PER_PAGE = 25;
const ROSTERS_PER_PAGE = 8;
const permissionService = new CommandPermissionService();

type PanelInteraction =
  | ButtonInteraction
  | StringSelectMenuInteraction
  | RoleSelectMenuInteraction
  | ChannelSelectMenuInteraction
  | ModalSubmitInteraction;

export function isCwlSeasonCustomId(customId: string): boolean {
  return String(customId ?? "").startsWith(`${PREFIX}:`);
}

/** Purpose: build the season service with live clan facts from the Clash API. */
function seasonService(cocService: CoCService): CwlSeasonService {
  return new CwlSeasonService({
    loadClan: async (clanTag) => {
      const clan = await cocService.getClan(clanTag);
      return { name: clan?.name ?? null, leagueName: clan?.warLeague?.name ?? null };
    },
  });
}

/** Purpose: open the panel on the resumed or new draft; the command reply is already deferred. */
export async function runRosterSeasonCommand(
  interaction: ChatInputCommandInteraction,
  cocService: CoCService,
): Promise<void> {
  if (!interaction.inGuild() || !interaction.guildId) {
    await interaction.editReply("This command can only be used in a server.");
    return;
  }
  const view = await seasonService(cocService).open({
    guildId: interaction.guildId,
    userId: interaction.user.id,
  });
  await interaction.editReply(renderClanList(view, 0));
}

/** Purpose: re-check permission, forward one panel control to the service and redraw the panel. */
export async function handleCwlSeasonInteraction(
  interaction: PanelInteraction,
  cocService: CoCService,
): Promise<void> {
  const [, action, draftId, ...args] = interaction.customId.split(":");
  const guildId = interaction.guildId;
  const opensModal = action === "seeds" || action === "form";
  // A modal must be the first response, so only that control answers without deferring.
  if (!opensModal) await interaction.deferUpdate();
  const tell = (content: string) =>
    opensModal
      ? (interaction as ButtonInteraction).reply({ content, ephemeral: true })
      : interaction.followUp({ content, ephemeral: true });

  try {
    if (!guildId || !(await permissionService.canUseAnyTarget(["roster:season"], interaction))) {
      await tell("You do not have permission to use /roster season.");
      return;
    }
    const service = seasonService(cocService);
    const scope = { guildId, draftId };
    if (opensModal) {
      const view = await service.view(scope);
      await (interaction as ButtonInteraction).showModal(
        action === "seeds" ? buildSeedModal(view) : buildForm(view, args[0] as FormName, args[1]),
      );
      return;
    }

    const confirmationScope = { ...scope, showsPool: () => false };
    const page = Number(args[0]) || 0;
    const clanTag = args[1];
    const value = (interaction as StringSelectMenuInteraction).values?.[0];
    const change = async (next: SeasonDraftChange) =>
      service.apply({ ...scope, userId: interaction.user.id, change: next });
    const fields = (interaction as ModalSubmitInteraction).fields;
    /** The rules screens name a preset or a clan in their first argument. */
    const rulesScope = args[0];
    const showRules = async (next: SeasonDraftChange, render = renderRules) => {
      await interaction.editReply(render((await change(next)).view, rulesScope));
    };
    const showClan = async (next: SeasonDraftChange) => {
      await interaction.editReply(renderClanList((await change(next)).view, page, clanTag));
    };

    switch (action) {
      case "prev":
      case "next":
      case "list":
        await interaction.editReply(renderClanList(await service.view(scope), page, clanTag));
        return;
      case "settings":
        await interaction.editReply(renderSettings(await service.view(scope)));
        return;
      case "channel":
      case "nochannel": {
        const channelId = action === "channel" ? (value ?? null) : null;
        const result = await change({ kind: "setSettings", values: { channelId } });
        await interaction.editReply(renderSettings(result.view));
        return;
      }
      case "presets":
        await interaction.editReply(renderPresetList(await service.view(scope)));
        return;
      case "preset":
        await interaction.editReply(renderRules(await service.view(scope), value));
        return;
      case "rules":
        await interaction.editReply(renderRules(await service.view(scope), rulesScope));
        return;
      case "display":
        await interaction.editReply(renderDisplayRules(await service.view(scope), rulesScope));
        return;
      case "toggle":
        await showRules({
          kind: "setRules",
          scope: readScope(rulesScope),
          rules: { [args[1]]: args[2] === "1" },
        });
        return;
      case "rule":
        await showRules(
          {
            kind: "setRules",
            scope: readScope(rulesScope),
            rules: pickedRule(args[1], (interaction as StringSelectMenuInteraction).values ?? []),
          },
          renderDisplayRules,
        );
        return;
      case "source": {
        const [league, clanType] = String(value).split(".");
        await showRules({
          kind: "setPresetSource",
          clanTag: rulesScope,
          source: league === "own" ? null : { league: league as SeasonLeagueKey, clanType: clanType as SeasonClanType },
        });
        return;
      }
      case "reset":
        await showRules({ kind: "clearOverrides", clanTag: rulesScope });
        return;
      case "formm": {
        const [form, target] = args as [FormName, string | undefined];
        const result = await change(readForm(form, target, (id) => fields.getTextInputValue(id)));
        await interaction.editReply(
          target ? renderRules(result.view, target) : renderSettings(result.view),
        );
        return;
      }
      case "pick":
        await interaction.editReply(renderClanList(await service.view(scope), page, value));
        return;
      case "decide":
        await showClan({ kind: "setDecision", clanTag, decision: args[2] as SeasonDecision });
        return;
      case "type":
        await showClan({ kind: "setClanType", clanTag, clanType: args[2] === "NORMAL" ? "NORMAL" : "LAZY" });
        return;
      case "target":
        await showClan({ kind: "setSeedTarget", clanTag, target: value as SeedTarget });
        return;
      case "seedsm": {
        const result = await change({
          kind: "setNewSeeds",
          normal: fields.getTextInputValue("normal"),
          lazy: fields.getTextInputValue("lazy"),
        });
        await interaction.editReply(renderClanList(result.view, 0));
        if (result.notices.length > 0) await tell(result.notices.join("\n").slice(0, 1900));
        return;
      }
      case "preview":
      case "pprev":
      case "pnext": {
        // The account pool is on the first page only; a page past the end falls back to an earlier one.
        const showsPool = (view: SeasonDraftView) => Math.min(page, previewPages(view) - 1) <= 0;
        await interaction.editReply(renderPreview(await service.preview({ ...scope, showsPool }), page));
        return;
      }
      case "publish":
        await interaction.editReply(renderConfirmation(await service.preview(confirmationScope), page));
        return;
      case "keep": {
        const { publication } = await service.preview(confirmationScope);
        const shown = publication.earlier.slice(page * EARLIER_PER_PAGE, (page + 1) * EARLIER_PER_PAGE);
        const kept = (interaction as StringSelectMenuInteraction).values;
        await change({ kind: "setKeptOpen", shown: shown.map((roster) => roster.id), kept });
        await interaction.editReply(renderConfirmation(await service.preview(confirmationScope), page));
        return;
      }
      case "confirm":
        await runPublication(interaction as ButtonInteraction, service, draftId, args[0]);
        return;
      case "month": {
        const view = await service.open({ guildId, userId: interaction.user.id, season: args[0] });
        await interaction.editReply(renderClanList(view, 0));
        return;
      }
    }
  } catch (error) {
    if (!(error instanceof CwlSeasonError)) {
      console.error(`[cwl-season] stage=panel_failed action=${action} error=${formatError(error)}`);
    }
    const message = error instanceof CwlSeasonError ? error.message : "Failed to update the season panel.";
    await tell(message).catch(() => undefined);
  }
}

/** Purpose: ask for the new seed tags, prefilled with the ones already entered. */
function buildSeedModal(view: SeasonDraftView): ModalBuilder {
  const input = (id: "normal" | "lazy", label: string) => {
    const tags = view.clans
      .filter((clan) => clan.isNewSeed && clan.clanType === id.toUpperCase())
      .map((clan) => clan.tag)
      .join("\n");
    const field = new TextInputBuilder()
      .setCustomId(id)
      .setLabel(label)
      .setStyle(TextInputStyle.Paragraph)
      .setRequired(false)
      .setMaxLength(400);
    if (tags) field.setValue(tags);
    return new ActionRowBuilder<TextInputBuilder>().addComponents(field);
  };
  return new ModalBuilder()
    .setCustomId(customId("seedsm", view.draftId))
    .setTitle(`New seeds for ${view.season}`)
    .addComponents(input("normal", "Normal CWL seed tag (1)"), input("lazy", "Lazy CWL seed tags (4)"));
}

function clanName(clan: { name: string | null; tag: string }): string {
  return clan.name ?? clan.tag;
}

function describeDecision(clan: SeasonClanView): string {
  if (clan.isNewSeed && clan.effectiveDecision === "CARRY") {
    return `New seed for ${LEAGUE_KEY_LABELS[clan.seedTarget ?? "CH2"]}`;
  }
  const label = { CARRY: "Keep", SKIP: "Skip (no roster)", RETIRE: "Retire" }[clan.effectiveDecision];
  return clan.decision === null && clan.proposed === "RETIRE" ? `${label} (proposed)` : label;
}

function clanLine(clan: SeasonClanView): string {
  const league = clan.leagueName ?? "⚠️ league unreadable";
  const type = clan.clanType === "NORMAL" ? "Normal" : "Lazy";
  const made = clan.started ? " · roster made" : "";
  return `• **${escapeMarkdown(clanName(clan))}** \`${clan.tag}\` · ${league} · ${type} · ${describeDecision(clan)}${made}`;
}

/** Purpose: the controls for the one clan picked from the menu. */
function clanControls(view: SeasonDraftView, page: number, clan: SeasonClanView) {
  const decide = (label: string, decision: SeasonDecision) =>
    pageButton(
      label,
      customId("decide", view.draftId, page, clan.tag, decision),
      false,
      clan.effectiveDecision === decision ? ButtonStyle.Success : ButtonStyle.Secondary,
    );
  const otherType = clan.clanType === "NORMAL" ? "LAZY" : "NORMAL";
  const rows: Array<ActionRowBuilder<ButtonBuilder> | ActionRowBuilder<StringSelectMenuBuilder>> = [
    buttonRow(
      decide("Keep", "CARRY"),
      decide("Skip", "SKIP"),
      ...(clan.isNewSeed ? [] : [decide("Retire", "RETIRE")]),
      pageButton(
        otherType === "NORMAL" ? "Make normal" : "Make lazy",
        customId("type", view.draftId, page, clan.tag, otherType),
      ),
      pageButton("Rules", customId("rules", view.draftId, clan.tag)),
    ),
  ];
  if (clan.isNewSeed) {
    rows.push(
      new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
        new StringSelectMenuBuilder()
          .setCustomId(customId("target", view.draftId, page, clan.tag))
          .setPlaceholder("Seed target")
          .addOptions(
            SEED_TARGETS.map((target) => ({
              label: `${LEAGUE_KEY_LABELS[target]} seed`,
              value: target,
              default: clan.seedTarget === target,
            })),
          ),
      ),
    );
  }
  return rows;
}

/** Purpose: one page of the clan list, with controls for the selected clan. */
function renderClanList(view: SeasonDraftView, requestedPage: number, selectedTag?: string) {
  const pages = Math.max(1, Math.ceil(view.clans.length / CLANS_PER_PAGE));
  const selectedIndex = view.clans.findIndex((clan) => clan.tag === selectedTag);
  const selected = view.clans[selectedIndex];
  const wanted = selected ? Math.floor(selectedIndex / CLANS_PER_PAGE) : requestedPage;
  const page = Math.min(Math.max(wanted, 0), pages - 1);
  const clans = view.clans.slice(page * CLANS_PER_PAGE, (page + 1) * CLANS_PER_PAGE);
  const otherSeason = view.selectableSeasons.find((season) => season !== view.season);

  const embed = new EmbedBuilder()
    .setTitle(`CWL season ${view.season} · ${STATE_LABELS[view.state] ?? "draft"}`)
    .setDescription(
      (clans.map(clanLine).join("\n") || "No CWL clans are listed yet. Add the new seeds below.").slice(0, 4096),
    )
    .setFooter({ text: `Page ${page + 1}/${pages} · ${view.rosters.length} roster(s) planned` });
  if (view.warnings.length > 0) {
    embed.addFields({ name: "Check", value: view.warnings.join("\n").slice(0, 1024) });
  }

  const components: Array<ActionRowBuilder<ButtonBuilder> | ActionRowBuilder<StringSelectMenuBuilder>> = [];
  if (clans.length > 0) {
    components.push(
      new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
        new StringSelectMenuBuilder()
          .setCustomId(customId("pick", view.draftId, page))
          .setPlaceholder("Change a clan")
          .addOptions(
            clans.map((clan) => ({
              label: clanName(clan).slice(0, 100),
              description: clan.tag,
              value: clan.tag,
              default: clan.tag === selectedTag,
            })),
          ),
      ),
    );
  }
  // A published roster is changed with /roster edit, not here.
  if (selected && !selected.started) components.push(...clanControls(view, page, selected));
  components.push(
    buttonRow(
      pageButton("Previous", customId("prev", view.draftId, page - 1), page === 0),
      pageButton("Next", customId("next", view.draftId, page + 1), page >= pages - 1),
      pageButton("New seeds", customId("seeds", view.draftId), false, ButtonStyle.Primary),
      pageButton("Preview", customId("preview", view.draftId, 0), false, ButtonStyle.Primary),
      ...(otherSeason ? [pageButton(`Draft ${otherSeason}`, customId("month", view.draftId, otherSeason))] : []),
    ),
    buttonRow(
      pageButton("Season settings", customId("settings", view.draftId)),
      pageButton("Rules presets", customId("presets", view.draftId)),
    ),
  );
  return { embeds: [embed], components, allowedMentions: { parse: [] } };
}

function timestamp(at: Date): string {
  return `<t:${Math.floor(at.getTime() / 1000)}:f>`;
}

/** Purpose: how many preview pages the planned rosters fill. */
function previewPages(view: SeasonDraftView): number {
  return Math.max(1, Math.ceil(view.rosters.length / ROSTERS_PER_PAGE));
}

/** Purpose: one page of planned rosters, with the account pool and warnings on the first. */
function renderPreview(preview: SeasonPreview, requestedPage: number) {
  const pages = previewPages(preview);
  const page = Math.min(Math.max(requestedPage, 0), pages - 1);
  const rosters = preview.rosters.slice(page * ROSTERS_PER_PAGE, (page + 1) * ROSTERS_PER_PAGE);
  const lines = rosters.map(
    (roster) =>
      `**${escapeMarkdown(roster.title)}**${roster.isNewSeed ? " · new seed" : ""} · ${roster.clanType.toLowerCase()}\n${describeRules(roster.settings)}`,
  );
  const closes = preview.rosters[0]
    ? `\n\nSignups open ${timestamp(preview.rosters[0].opensAt)} and close ${timestamp(preview.rosters[0].closesAt)}.`
    : "";

  const embed = new EmbedBuilder()
    .setTitle(`CWL season ${preview.season} · preview`)
    .setFooter({ text: `Page ${page + 1}/${pages} · ${preview.rosters.length} roster(s)` });
  const publication = publicationSummary(preview);
  if (page === 0) {
    embed.addFields(publication.fields);
    if (preview.pool.length > 0) {
      embed.addFields({
        name: "Seed qualification (accounts on file, not signups)",
        value: preview.pool
          .map(
            (line) =>
              `${LEAGUE_KEY_LABELS[line.target]} (${weight(line.threshold.weight)}+, ${line.threshold.status}): ` +
              `${line.available} available for ${line.needed} needed · ${line.onFile} on file`,
          )
          .join("\n")
          .slice(0, 1024),
      });
    }
    if (preview.warnings.length > 0) {
      embed.addFields({ name: "Check", value: preview.warnings.join("\n").slice(0, 1024) });
    }
  }
  // Discord rejects an embed whose text exceeds 6,000 characters in total, so the roster list takes what is left.
  const data = embed.data;
  const used =
    (data.title?.length ?? 0) +
    (data.footer?.text.length ?? 0) +
    (data.fields ?? []).reduce((sum, field) => sum + field.name.length + field.value.length, 0);
  const room = Math.max(1, Math.min(2500, 6000 - used - closes.length));
  embed.setDescription(`${(lines.join("\n\n") || "No rosters are planned.").slice(0, room)}${closes}`);
  return {
    embeds: [embed],
    components: [
      buttonRow(
        pageButton("Previous", customId("pprev", preview.draftId, page - 1), page === 0),
        pageButton("Next", customId("pnext", preview.draftId, page + 1), page >= pages - 1),
        pageButton("Back to clans", customId("list", preview.draftId, 0)),
        publication.button,
      ),
    ],
    allowedMentions: { parse: [] },
  };
}
