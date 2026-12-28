import {
  ApplicationCommandOptionType,
  AttachmentBuilder,
  AutocompleteInteraction,
  ButtonBuilder,
  ButtonStyle,
  ChatInputCommandInteraction,
  Client,
  ContainerBuilder,
  FileUploadBuilder,
  LabelBuilder,
  MediaGalleryBuilder,
  MediaGalleryItemBuilder,
  MessageFlags,
  ModalBuilder,
  PermissionFlagsBits,
  RoleSelectMenuBuilder,
  SeparatorBuilder,
  StringSelectMenuBuilder,
  TextInputBuilder,
  TextInputStyle,
} from "discord.js";
import { LayoutCollectionCategory } from "@prisma/client";
import { Command } from "../Command";
import { CoCService } from "../services/CoCService";
import { formatError } from "../helper/formatError";
import { dozzleLog } from "../helper/dozzleLogger";
import {
  LAYOUT_COLLECTION_NAME_MAX_LENGTH,
  LAYOUT_VARIANT_MAX_LENGTH,
  LayoutAdminActor,
  LayoutAdminCollection,
  LayoutAdminError,
  LayoutAdminLayout,
  LayoutRefreshCandidate,
  LayoutAdminService,
  LayoutChoice,
  layoutAdminService,
  validateLayoutAlertDraft,
  LayoutImageUpload,
} from "../services/LayoutAdminService";
import {
  buildAlertForm,
  buildAlertPreview,
  buildAlertsPage,
  checkAlertAccess,
  layoutAlertText,
  readAlertForm,
  type PendingAlert,
} from "./layoutAdminAlerts";
import { buildExportPage, handleExportAction, newExportState, type ExportState } from "./layoutAdminExport";
import type { LayoutAlertSettings } from "../services/LayoutAlertPolicy";
import {
  button,
  clean,
  expiryLine,
  layoutLabel as label,
  menu,
  relative,
  resolveLayoutPicture,
  row,
  section,
  span,
  statusWord,
  text,
} from "./layoutUi";
import { LayoutCollectionSummary } from "../services/LayoutCollectionService";
import {
  createDiscordLayoutPostResolver,
  LayoutPostPublicationService,
  layoutPostPublicationService,
} from "../services/LayoutPostPublicationService";
import { parseClashLayoutLink } from "../services/ClashLayoutLinkService";
import { validateImageAttachment } from "./Layout";
import { CommandPermissionService } from "../services/CommandPermissionService";
import { BotLogChannelService, botLogChannelService } from "../services/BotLogChannelService";

const PREFIX = "layout-admin:";
/** Below the 15 minutes Discord lets a reply be edited. */
const PANEL_TIMEOUT_MS = 14 * 60 * 1000;
const FORM_TIMEOUT_MS = 10 * 60 * 1000;
const DENIED = "You do not have permission to use /layout-admin.";
const AMBER = 0xffb457;
const RED = 0xed4245;
const GREEN = 0x57f287;
const ATTENTION_ROWS = 4;
const TITLE_MAX = 100;
const NOTES_MAX = 1000;
const LINK_MAX = 512;

const CATEGORY_LABELS: Record<LayoutCollectionCategory, string> = {
  FWA: "FWA",
  WAR: "War",
  CWL: "CWL",
  LEGENDS: "Legends",
  OTHER: "Other",
};

export type LayoutAdminDeps = {
  service?: LayoutAdminService;
  publication?: Pick<LayoutPostPublicationService, "publish" | "prepareAttachment">;
  permissions?: Pick<CommandPermissionService, "canUseAnyTarget">;
  botLogChannels?: Pick<BotLogChannelService, "getChannelIdForType">;
};

type Page = "home" | "collections" | "collection" | "layout" | "choose" | "refresh-select" | "refresh-confirm" | "confirm-remove" | "confirm-delete" | "alerts" | "alert-preview" | "export";

type State = {
  page: Page;
  collectionId: string | null;
  layoutKey: string | null;
  /** Where each "View" button on the home page leads. */
  targets: { collectionId: string; key: string }[];
  draft: { townHall: number | null; add: Set<string>; remove: Set<string> };
  /** The choice filter changes the view only; pending additions and removals stay intact. */
  choiceFilter: "all" | "uncollected";
  /** The collections ticked for export. */
  export: ExportState;
  /** An alert filled in and waiting on Save. */
  alertDraft: PendingAlert | null;
  /** Reviewed collection refresh candidates and pending selected keys. */
  refresh: { reviewed: LayoutRefreshCandidate[]; selected: Set<string>; townHall: number | null } | null;
  /** Which page each long menu is showing. */
  menuPages: Record<string, number>;
  notice: { tone: "ok" | "error"; text: string } | null;
};

/** What the last render showed, so a form can open without another read. */
type Shown = {
  collection: LayoutAdminCollection | null;
  layout: LayoutAdminLayout | null;
  collectionDefault: LayoutAlertSettings | null;
};

const livePanels = new Set<string>();

/** A control from a panel this process no longer serves, so no collector will answer it. */
export function isDeadLayoutAdminControl(customId: string): boolean {
  if (!customId.startsWith(PREFIX)) return false;
  return !livePanels.has(customId.split(":").slice(0, 2).join(":"));
}

const describe = (summary: LayoutCollectionSummary) =>
  summary.layoutCount
    ? `${summary.layoutCount} layout${summary.layoutCount === 1 ? "" : "s"}, ${span(summary.townHalls)}`
    : "Empty, hidden from members";

type View = { container: ContainerBuilder; files: AttachmentBuilder[] };

type BuildContext = {
  service: LayoutAdminService;
  botLogChannels: Pick<BotLogChannelService, "getChannelIdForType">;
  client: Client;
  actor: LayoutAdminActor;
  state: State;
  shown: Shown;
  id: (action: string) => string;
};

/** Purpose: draw the current page from the database; every page carries the same page menu. */
async function buildPanel(context: BuildContext): Promise<View> {
  const { service, actor, state, shown, id } = context;
  const container = new ContainerBuilder();
  const files: AttachmentBuilder[] = [];
  shown.collection = null;
  shown.layout = null;
  shown.collectionDefault = null;

  const summaries = await service.listCollections(actor);
  if (state.collectionId) shown.collection = await service.getCollection(actor, state.collectionId);
  if (state.page === "alerts" && !shown.collection) {
    const first = summaries.find((summary) => summary.layoutCount > 0) ?? summaries[0];
    if (first) {
      state.collectionId = first.id;
      shown.collection = await service.getCollection(actor, first.id);
    }
  }
  if (!shown.collection && !["home", "collections", "export"].includes(state.page)) state.page = "collections";
  if (state.page === "alert-preview" && !state.alertDraft) state.page = "alerts";
  if (state.page === "layout" || state.page === "confirm-remove") {
    shown.layout = state.layoutKey
      ? await service.getLayout(actor, shown.collection!.id, state.layoutKey)
      : null;
    if (!shown.layout) state.page = "collection";
  }
  if (state.page === "choose" && (shown.collection!.shared || !shown.collection!.canEdit)) state.page = "collection";
  const { collection, layout } = shown;

  container.setAccentColor(
    state.notice?.tone === "error" || state.page.startsWith("confirm")
      ? RED
      : state.notice?.tone === "ok"
        ? GREEN
        : AMBER,
  );
  if (state.notice) {
    container.addTextDisplayComponents(text(`${state.notice.tone === "ok" ? "🟢" : "⛔"} ${state.notice.text}`));
  }
  const say = (content: string) => container.addTextDisplayComponents(text(content));
  const collectionMenu = (placeholder: string, list: LayoutCollectionSummary[]) =>
    menu(
      state,
      "collection",
      id("collection"),
      placeholder,
      list.map((summary) => ({
        label: summary.name,
        value: summary.id,
        description: `${CATEGORY_LABELS[summary.category]}, ${describe(summary)}`,
        default: summary.id === collection?.id,
      })),
    );
  const pageMenu = () => {
    const current = ["home", "layout", "alerts", "export"].includes(state.page) ? state.page : "collections";
    container.addActionRowComponents(
      menu(
        state,
        "page",
        id("page"),
        "Go to",
        [
          { label: "Needs attention", value: "home", description: "Not working, expiring and unconfirmed layouts" },
          { label: "Collections", value: "collections", description: "Create, rename and fill collections" },
          { label: "Layouts", value: "layout", description: "Links, images, notes and expiration" },
          { label: "Alerts", value: "alerts", description: "Who is told when a link gets old" },
          { label: "Export", value: "export", description: "Link file for your refresh helper" },
        ].map((option) => ({ ...option, default: option.value === current })),
      ),
    );
  };

  if (state.page === "home") {
    const attention = await service.listNeedingAttention(actor);
    say(`## Layout admin\n${attention.collections} collections, ${attention.layouts} layouts\n### Needs attention`);
    state.targets = attention.items
      .slice(0, ATTENTION_ROWS)
      .map((item) => ({ collectionId: item.collection.id, key: item.entry.key }));
    for (const [index, item] of attention.items.slice(0, ATTENTION_ROWS).entries()) {
      const [emoji, word] = statusWord(item.entry.freshness);
      const found = await service.getLayout(actor, item.collection.id, item.entry.key);
      const confirmed = item.entry.lastConfirmedAt
        ? `Confirmed ${relative(item.entry.lastConfirmedAt)}`
        : "Never confirmed";
      container.addSectionComponents(
        section(
          `${emoji} **${clean(item.collection.name)} ${clean(label(item.collection, item.entry))}**, ${word.toLowerCase()}\n-# ${confirmed}\n-# ${expiryLine(item.entry.freshness)}\n-# ${found && (found.alert.source === "own" || found.alert.source === "default") ? "Alert on" : "No alert"}`,
          button(id(`open-${index}`), "View"),
        ),
      );
    }
    const rest = attention.items.slice(ATTENTION_ROWS);
    if (rest.length) {
      const names = rest.slice(0, 6).map((item) => `${clean(item.collection.name)} ${clean(label(item.collection, item.entry))}`);
      say(`-# ${rest.length} more: ${names.join(", ")}${rest.length > names.length ? " and others" : ""}`);
    }
    if (!attention.items.length) say("Nothing needs attention.");
    container.addSeparatorComponents(new SeparatorBuilder());
  } else if (state.page === "alerts") {
    const alerts = (await service.getCollectionAlerts(actor, collection!.id))!;
    shown.collectionDefault = alerts.default;
    await buildAlertsPage({
      container,
      alerts,
      botLogChannels: context.botLogChannels,
      guildId: actor.guildId,
      state,
      label: (entry) => label(alerts.collection, entry),
      id,
    });
    container.addActionRowComponents(collectionMenu("Another collection", summaries));
  } else if (state.page === "export") {
    await buildExportPage({ container, files, service, actor, summaries, state: state.export, id });
  } else if (state.page === "alert-preview") {
    await buildAlertPreview({
      container,
      service,
      botLogChannels: context.botLogChannels,
      actor,
      collection: collection!,
      pending: state.alertDraft!,
      label: (entry) => label(collection!, entry),
      now: new Date(),
      id,
    });
  } else if (state.page === "collections") {
    container.addSectionComponents(section("## Collections", button(id("new"), "New collection")));
    const groups = Object.entries(CATEGORY_LABELS).flatMap(([category, name]) => {
      const own = summaries.filter((summary) => summary.category === category);
      return own.length
        ? [`**${name}**\n${own.map((s) => `${clean(s.name)}\n-# ${describe(s)}`).join("\n")}`]
        : [];
    });
    say(groups.join("\n\n") || "No collections yet.");
    container.addSeparatorComponents(new SeparatorBuilder());
    if (summaries.length) container.addActionRowComponents(collectionMenu("Open a collection", summaries));
  } else if (state.page === "collection") {
    const own = !collection!.shared;
    const audience = collection!.visibleRoleIds.length
      ? collection!.visibleRoleIds.map((role) => `<@&${role}>`).join(", ")
      : "everyone";
    const heading = `## ${clean(collection!.name)}\n${CATEGORY_LABELS[collection!.category]}, visible to ${audience}`;
    if (own) container.addSectionComponents(section(heading, button(id("edit-collection"), "Edit")));
    else say(heading);
    const actions: ButtonBuilder[] = [];
    if (collection!.layouts.length) {
      const byTownHall = collection!.townHalls.map((townHall) => {
        const same = collection!.layouts.filter((entry) => entry.townHall === townHall);
        return same.length > 1
          ? `TH${townHall} (${same.map((entry, i) => clean(entry.variant ?? `#${i + 1}`)).join(", ")})`
          : `TH${townHall}`;
      });
      const count = `**${collection!.layouts.length} layout${collection!.layouts.length === 1 ? "" : "s"}**\n${byTownHall.join(", ")}`;
      if (own) container.addSectionComponents(section(count, button(id("choose"), "Choose layouts")));
      else say(count);
      actions.push(button(id("add"), "Add layout"));
    } else {
      say(
        own
          ? "**No layouts yet**\nMembers will not see this collection until it has one. Add a new link, or tick layouts you already have."
          : "**No layouts yet**",
      );
      actions.push(button(id("add"), "Add layout", ButtonStyle.Primary));
      if (own) actions.push(button(id("choose"), "Choose layouts"));
    }
    if (own) actions.push(button(id("delete"), "Delete collection", ButtonStyle.Danger));
    if (collection!.canEdit) {
      actions.push(button(id("refresh-start"), "Mark refreshed", ButtonStyle.Success));
      container.addActionRowComponents(row(...actions));
    }
    else say("-# View only. This collection is shared by every FWA server and managed from the home server.");
    container.addSeparatorComponents(new SeparatorBuilder());
    container.addActionRowComponents(collectionMenu("Open a collection", summaries));
  } else if (state.page === "confirm-delete") {
    say(`## Delete ${clean(collection!.name)}?`);
    say(
      collection!.layouts.length
        ? `Members lose this collection right away. Its ${collection!.layouts.length} layouts, images and history stay saved.`
        : "It has no layouts.",
    );
    container.addActionRowComponents(
      row(button(id("delete-yes"), "Delete collection", ButtonStyle.Danger), button(id("back"), "Keep it")),
    );
  } else if (state.page === "confirm-remove") {
    const { entry } = layout!;
    say(`## Remove ${clean(label(collection!, entry))} from ${clean(collection!.name)}?`);
    const uses =
      collection!.fwaType === "RISINGDAWN"
        ? `\`!th${entry.townHall}\` and the FWA base-swap messages use this layout. They will have no TH${entry.townHall} link until you add another.\n`
        : "";
    say(`${uses}The link, image, notes and history stay saved, so you can add it back later.`);
    container.addActionRowComponents(
      row(button(id("remove-yes"), "Remove from collection", ButtonStyle.Danger), button(id("back"), "Keep it")),
    );
  } else if (state.page === "refresh-select" || state.page === "refresh-confirm") {
    const refresh = state.refresh;
    if (!refresh || !collection!.canEdit) {
      state.refresh = null;
      state.page = "collection";
    } else if (state.page === "refresh-select") {
      const townHalls = [...new Set(refresh.reviewed.map((candidate) => candidate.townHall))].sort((a, b) => b - a);
      if (!townHalls.includes(refresh.townHall ?? -1)) refresh.townHall = townHalls[0] ?? null;
      say(`## Mark refreshed: ${clean(collection!.name)}\nAll eligible layouts start selected. Keep only layouts you manually refreshed in game; simply opening a link here does not count. Your choices stay selected while you change Town Hall or page.`);
      if (!refresh.reviewed.length) {
        say("No eligible layouts are in this collection.");
      } else {
        const inTownHall = refresh.reviewed.filter((candidate) => candidate.townHall === refresh.townHall);
        const pages = Math.ceil(inTownHall.length / 25);
        const page = (state.menuPages.refresh ?? 0) % pages;
        const listed = inTownHall.slice(page * 25, (page + 1) * 25);
        state.menuPages.refresh = page;
        container.addActionRowComponents(row(
          new StringSelectMenuBuilder()
            .setCustomId(id("refresh-pick"))
            .setPlaceholder(`Select refreshed TH${refresh.townHall} layouts`)
            .setMinValues(0)
            .setMaxValues(listed.length)
            .addOptions(listed.map((candidate) => ({
              label: `TH${candidate.townHall} ${candidate.name}`.slice(0, 100),
              value: candidate.key,
              default: refresh.selected.has(candidate.key),
              description: candidate.layoutLink.slice(-90),
            }))),
        ));
        container.addActionRowComponents(menu(state, "refresh-th", id("refresh-th"), "Town Hall", townHalls.map((townHall) => ({
          label: `TH${townHall}`, value: String(townHall), default: townHall === refresh.townHall,
        }))));
        if (pages > 1) container.addActionRowComponents(row(button(id("refresh-more"), `More layouts (${page + 1}/${pages})`)));
      }
      say(`**${refresh.selected.size} of ${refresh.reviewed.length} selected**`);
      container.addActionRowComponents(row(
        button(id("refresh-all"), "Select all").setDisabled(!refresh.reviewed.length),
        button(id("refresh-none"), "Clear selection").setDisabled(!refresh.reviewed.length),
        button(id("refresh-review"), `Review ${refresh.selected.size} selected`, ButtonStyle.Primary).setDisabled(!refresh.selected.size),
        button(id("refresh-cancel"), "Cancel"),
      ));
    } else {
      const selected = refresh.reviewed.filter((candidate) => refresh.selected.has(candidate.key));
      say(`## Confirm refresh: ${clean(collection!.name)}`);
      say(`Mark **${selected.length}** selected layout${selected.length === 1 ? "" : "s"} refreshed in **${clean(collection!.name)}**? This records your manual in-game refresh, restarts their freshness countdowns and clears any broken status. Opening a link here does not count.`);
      say(selected.slice(0, 12).map((candidate) => `• TH${candidate.townHall} ${clean(candidate.name)}`).join("\n") + (selected.length > 12 ? `\n…and ${selected.length - 12} more.` : ""));
      container.addActionRowComponents(row(
        button(id("refresh-confirm"), `Confirm ${selected.length} refreshed`, ButtonStyle.Success),
        button(id("refresh-cancel"), "Cancel"),
      ));
    }
  } else if (state.page === "choose") {
    await buildChoose(context, container);
  } else {
    await buildLayout(context, container, files);
    container.addSeparatorComponents(new SeparatorBuilder());
    container.addActionRowComponents(
      collectionMenu("Collection", summaries.filter((summary) => summary.layoutCount > 0)),
    );
    container.addActionRowComponents(
      menu(
        state,
        "layout",
        id("layout"),
        "Layout",
        collection!.layouts.map((entry) => {
          const [emoji, word] = statusWord(entry.freshness);
          return {
            label: label(collection!, entry),
            value: entry.key,
            description: `${word}, ${entry.freshness.estimatedExpiresAt ? `est. expiry ${entry.freshness.estimatedExpiresAt.toISOString().slice(0, 10)}` : "no estimate"}`,
            emoji: { name: emoji },
            default: entry.key === layout!.entry.key,
          };
        }),
      ),
    );
  }
  if (["home", "collections", "collection", "layout", "alerts", "export"].includes(state.page)) {
    pageMenu();
  }
  return { container, files };
}

/** Purpose: tick which layouts belong to a collection, one Town Hall at a time, as a draft until saved. */
async function buildChoose(context: BuildContext, container: ContainerBuilder): Promise<void> {
  const { service, actor, state, shown, id } = context;
  const collection = shown.collection!;
  const choices = await service.listChoices(actor, collection.id);
  const visibleChoices =
    state.choiceFilter === "uncollected"
      ? choices.filter((choice) => !choice.member && !choice.from)
      : choices;
  const townHalls = [...new Set(visibleChoices.map((choice) => choice.townHall))].sort((a, b) => b - a);
  if (!townHalls.includes(state.draft.townHall ?? -1)) state.draft.townHall = townHalls[0] ?? null;
  const ticked = (choice: LayoutChoice) =>
    state.draft.add.has(choice.layoutId) || (choice.member && !state.draft.remove.has(choice.layoutId));
  const full = (choice: LayoutChoice) =>
    `TH${choice.townHall} ${choice.name}${choice.from ? ` (${choice.from})` : ""}`;

  container.addTextDisplayComponents(
    text(
      `## Layouts in ${clean(collection.name)}\nTick the ones that belong here. A layout can be in several collections.`,
    ),
  );
  const changes = [
    ...choices.filter((c) => state.draft.add.has(c.layoutId)).map((c) => `Add ${clean(full(c))}`),
    ...choices.filter((c) => state.draft.remove.has(c.layoutId)).map((c) => `Remove ${clean(full(c))}. It stays saved.`),
  ];
  container.addActionRowComponents(
    menu(
      state,
      "tick-filter",
      id("tick-filter"),
      "Layout filter",
      [
        { label: "All layouts", value: "all", description: "Layouts in this or other collections, and uncollected", default: state.choiceFilter === "all" },
        { label: "Uncollected only", value: "uncollected", description: "No collection membership, including shared FWA layouts", default: state.choiceFilter === "uncollected" },
      ],
    ),
  );
  if (!townHalls.length) {
    container.addTextDisplayComponents(
      text(
        state.choiceFilter === "uncollected"
          ? "No uncollected layouts. Switch to All layouts to review existing collection members."
          : "This server has no layouts yet. Go back and choose Add layout.",
      ),
    );
  } else {
    const pageSize = 25;
    const inTownHall = visibleChoices.filter((choice) => choice.townHall === state.draft.townHall);
    const pages = Math.ceil(inTownHall.length / pageSize);
    const page = (state.menuPages.tick ?? 0) % pages;
    const listed = inTownHall.slice(page * pageSize, (page + 1) * pageSize);
    state.menuPages.tick = page;
    container.addActionRowComponents(
      row(
        new StringSelectMenuBuilder()
          .setCustomId(id("tick"))
          .setPlaceholder(`Choose TH${state.draft.townHall} layouts`)
          .setMinValues(0)
          .setMaxValues(listed.length)
          .addOptions(
            listed.map((choice) => ({
              label: full(choice).slice(0, 100),
              value: choice.layoutId,
              description: choice.member
                ? `In ${collection.name} now`
                : choice.from
                  ? "From another collection"
                  : "Not in a collection",
              default: ticked(choice),
            })),
          ),
      ),
    );
    container.addActionRowComponents(
      menu(
        state,
        "tick-th",
        id("tick-th"),
        "Town Hall",
        townHalls.map((townHall) => ({
          label: `Showing Town Hall ${townHall}`,
          value: String(townHall),
          default: townHall === state.draft.townHall,
        })),
      ),
    );
    if (pages > 1) {
      container.addActionRowComponents(row(button(id("tick-more"), `More (page ${page + 1} of ${pages})`)));
    }
  }
  if (changes.length) {
    const listed = changes.slice(0, 10);
    if (changes.length > listed.length) listed.push(`and ${changes.length - listed.length} more`);
    container.addTextDisplayComponents(text(`**Not saved yet**\n${listed.join("\n")}`));
  }
  container.addActionRowComponents(
    row(
      button(
        id("tick-save"),
        changes.length ? `Save ${changes.length} change${changes.length === 1 ? "" : "s"}` : "Save",
        ButtonStyle.Success,
      ).setDisabled(!changes.length),
      button(id("back"), changes.length ? "Discard" : "Back"),
    ),
  );
}

/** Purpose: everything about one layout on one screen. */
async function buildLayout(context: BuildContext, container: ContainerBuilder, files: AttachmentBuilder[]): Promise<void> {
  const { state, shown, id } = context;
  const collection = shown.collection!;
  const { entry, record, canEdit, alert } = shown.layout!;
  state.layoutKey = entry.key;
  container.addTextDisplayComponents(text(`## ${clean(collection.name)}, ${clean(label(collection, entry))}`));

  const picture = await resolveLayoutPicture({
    client: context.client,
    guildId: context.actor.guildId,
    imageUrl: entry.imageUrl,
    record,
    image: context.shown.layout!.hasStoredImage && entry.layoutId ? await context.service.getImage(entry.layoutId) : null,
    files,
  });
  if (picture) {
    container.addMediaGalleryComponents(
      new MediaGalleryBuilder().addItems(
        new MediaGalleryItemBuilder()
          .setURL(picture)
          .setDescription(`${collection.name} Town Hall ${entry.townHall}`),
      ),
    );
  } else {
    container.addTextDisplayComponents(text("-# No picture yet. Choose Edit to upload one."));
  }

  const [emoji, word] = statusWord(entry.freshness);
  const confirmed = entry.lastConfirmedAt
    ? `Confirmed ${relative(entry.lastConfirmedAt)}`
    : entry.submittedAt
      ? `Link added ${relative(entry.submittedAt)}, not confirmed since`
      : "Never confirmed";
  const status = `${emoji} **${word}**\n-# ${expiryLine(entry.freshness)}\n-# ${confirmed}${entry.freshness.state === "broken" ? "\n-# A new link or Mark refreshed clears this." : ""}`;
  if (canEdit) container.addSectionComponents(section(status, button(id("fresh"), "Mark refreshed")));
  else container.addTextDisplayComponents(text(status));

  const parsed = parseClashLayoutLink(entry.layoutLink);
  const kind = parsed.layoutKind === "WB" ? "War base" : parsed.layoutKind === "HV" ? "Home village" : parsed.layoutKind;
  const addedBy = record?.postedByDiscordUserId ? `, added by <@${record.postedByDiscordUserId}>` : "";
  const details = `**Link and details**\n${kind}, link ending \`${parsed.layoutId.slice(-6).replaceAll("`", "")}\`${addedBy}${record?.description ? `\n${clean(record.description).slice(0, 600)}` : ""}`;
  if (canEdit) container.addSectionComponents(section(details, button(id("edit"), "Edit")));
  else container.addTextDisplayComponents(text(details));

  const alertBlock = await layoutAlertText({
    botLogChannels: context.botLogChannels,
    alert,
    entry,
    guildId: context.actor.guildId,
    now: new Date(),
  });
  if (canEdit) {
    const verb = alert.source === "none" ? "Add alert" : "Edit alert";
    container.addSectionComponents(section(alertBlock, button(id("alert"), verb)));
  } else {
    container.addTextDisplayComponents(text(alertBlock));
  }
  const actions = [new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel("Open Layout").setURL(entry.layoutLink)];
  if (collection.canEdit) actions.push(button(id("add"), "Add another", ButtonStyle.Primary));
  if (canEdit) {
    actions.push(button(id("broken"), "Mark not working"), button(id("remove"), "Remove", ButtonStyle.Danger));
  } else if (collection.canEdit) {
    actions.push(button(id("remove"), "Remove", ButtonStyle.Danger));
  }
  container.addActionRowComponents(row(...actions));
  if (!canEdit) {
    container.addTextDisplayComponents(
      text("-# This layout is shared with FWA and can only be changed from the home server."),
    );
  }
}

const textField = (
  name: string,
  title: string,
  options: { value?: string; max: number; required?: boolean; paragraph?: boolean; description?: string; placeholder?: string },
) => {
  const input = new TextInputBuilder()
    .setCustomId(name)
    .setStyle(options.paragraph ? TextInputStyle.Paragraph : TextInputStyle.Short)
    .setRequired(Boolean(options.required))
    .setMaxLength(options.max);
  if (options.value) input.setValue(options.value.slice(0, options.max));
  if (options.placeholder) input.setPlaceholder(options.placeholder);
  const field = new LabelBuilder().setLabel(title).setTextInputComponent(input);
  if (options.description) field.setDescription(options.description);
  return field;
};

const imageField = (title: string, description: string) =>
  new LabelBuilder()
    .setLabel(title)
    .setDescription(description)
    .setFileUploadComponent(new FileUploadBuilder().setCustomId("image").setRequired(false).setMinValues(0).setMaxValues(1));

/** Purpose: the native form for one action, prefilled from what the panel shows. */
function buildForm(customId: string, action: string, shown: Shown): ModalBuilder {
  const modal = new ModalBuilder().setCustomId(customId);
  const { collection, layout } = shown;
  if (action === "new" || action === "edit-collection") {
    const current = action === "new" ? null : collection!;
    const roles = new RoleSelectMenuBuilder()
      .setCustomId("roles")
      .setPlaceholder("Everyone")
      .setRequired(false)
      .setMinValues(0)
      .setMaxValues(10);
    if (current?.visibleRoleIds.length) roles.setDefaultRoles(current.visibleRoleIds.slice(0, 10));
    return modal.setTitle(current ? "Edit collection" : "New collection").addLabelComponents(
      textField("name", "Name", {
        value: current?.name,
        max: LAYOUT_COLLECTION_NAME_MAX_LENGTH,
        required: true,
        placeholder: "cwl01-27",
      }),
      new LabelBuilder()
        .setLabel("Category")
        .setStringSelectMenuComponent(
          new StringSelectMenuBuilder().setCustomId("category").addOptions(
            Object.entries(CATEGORY_LABELS).map(([value, name]) => ({
              label: name,
              value,
              default: value === (current?.category ?? "CWL"),
            })),
          ),
        ),
      new LabelBuilder()
        .setLabel("Who can see it")
        .setDescription("Leave empty for everyone in this server.")
        .setRoleSelectMenuComponent(roles),
    );
  }
  const name = (value?: string) =>
    textField("variant", "Layout name", {
      value,
      max: LAYOUT_VARIANT_MAX_LENGTH,
      description: "Shown when a Town Hall has more than one.",
      placeholder: "Island",
    });
  if (action === "add") {
    return modal.setTitle(`Add layout to ${collection!.name}`.slice(0, 45)).addLabelComponents(
      textField("link", "Layout link", {
        max: LINK_MAX,
        required: true,
        description: "In the game: share the layout, then copy the link.",
      }),
      ...(collection!.shared ? [] : [name()]),
      textField("notes", "Notes", { max: NOTES_MAX, paragraph: true }),
      imageField("Base image", "PNG, JPG or WebP, up to 8 MB."),
    );
  }
  const { entry, record } = layout!;
  return modal.setTitle(`Edit ${collection!.name} TH${entry.townHall}`.slice(0, 45)).addLabelComponents(
    textField("link", "Layout link", {
      value: entry.layoutLink,
      max: LINK_MAX,
      required: true,
      description: `Must stay TH${entry.townHall}. A new link restarts the countdown.`,
    }),
    ...(collection!.shared ? [] : [name(entry.variant ?? undefined)]),
    textField("title", "Post title", {
      value: record?.title ?? undefined,
      max: TITLE_MAX,
      description: "Title on the layout post, if there is one.",
    }),
    textField("notes", "Notes", { value: record?.description ?? undefined, max: NOTES_MAX, paragraph: true }),
    imageField("New image", "Leave empty to keep the current one."),
  );
}

const newState = (): State => ({
  page: "home",
  collectionId: null,
  layoutKey: null,
  targets: [],
  draft: { townHall: null, add: new Set(), remove: new Set() },
  choiceFilter: "all",
  menuPages: {},
  alertDraft: null,
  refresh: null,
  export: newExportState(),
  notice: null,
});

export async function runLayoutAdmin(
  client: Client,
  interaction: ChatInputCommandInteraction,
  deps: LayoutAdminDeps = {},
): Promise<void> {
  const service = deps.service ?? layoutAdminService;
  const publication = deps.publication ?? layoutPostPublicationService;
  const permissions = deps.permissions ?? new CommandPermissionService();
  const botLogChannels = deps.botLogChannels ?? botLogChannelService;
  const guildId = interaction.guildId;
  if (!guildId) {
    await interaction.reply({ content: "Use `/layout-admin` in a server.", ephemeral: true });
    return;
  }
  await interaction.deferReply({ flags: MessageFlags.Ephemeral | MessageFlags.IsComponentsV2 });
  const allowed = (from: any) => permissions.canUseAnyTarget(["layout-admin"], from);
  const actorFor = (from: any): LayoutAdminActor => ({
    guildId,
    userId: from.user.id,
    isDiscordAdmin: Boolean(from.memberPermissions?.has(PermissionFlagsBits.Administrator)),
  });
  const notice = (content: string) => ({
    flags: MessageFlags.IsComponentsV2 as const,
    components: [new ContainerBuilder().addTextDisplayComponents(text(content))],
    allowedMentions: { parse: [] as never[] },
  });
  if (!(await allowed(interaction))) {
    await interaction.editReply(notice(DENIED));
    return;
  }

  const panel = `${PREFIX}${interaction.id}`;
  const state = newState();
  const shown: Shown = { collection: null, layout: null, collectionDefault: null };
  let actor = actorFor(interaction);
  /** Bumped on every render, so a superseded control is refused. */
  let revision = 0;
  let busy = false;
  let active = true;
  const expiresAt = Date.now() + PANEL_TIMEOUT_MS;

  const render = async () => {
    revision += 1;
    const id = (action: string) => `${panel}:${revision}:${action}`;
    let view: View;
    try {
      view = await buildPanel({ service, botLogChannels, client, actor, state, shown, id });
    } catch (error) {
      dozzleLog.warn(`[layout-admin] event=render_failed page=${state.page} error=${formatError(error)}`);
      Object.assign(state, newState(), { page: "collections" });
      view = {
        container: new ContainerBuilder()
          .addTextDisplayComponents(text("That information is temporarily unavailable."))
          .addActionRowComponents(row(button(id("back"), "Try again"))),
        files: [],
      };
    }
    if (!active) return;
    await interaction.editReply({
      flags: MessageFlags.IsComponentsV2,
      components: [view.container],
      files: view.files,
      attachments: [],
      allowedMentions: { parse: [] },
    });
  };

  /** Run one change and report it in the panel; a refused change writes nothing. */
  const apply = async (change: () => Promise<string | null>) => {
    try {
      const done = await change();
      state.notice = done ? { tone: "ok", text: done } : null;
    } catch (error) {
      if (!(error instanceof LayoutAdminError)) {
        dozzleLog.warn(`[layout-admin] event=change_failed page=${state.page} error=${formatError(error)}`);
      }
      state.notice = {
        tone: "error",
        text: error instanceof LayoutAdminError ? error.message : "That did not work. Check the panel and try again.",
      };
    }
  };

  const readImage = async (submitted: any): Promise<LayoutImageUpload | null> => {
    const file = submitted.fields.getUploadedFiles("image", false)?.first() ?? null;
    if (!file) return null;
    const source = validateImageAttachment(file);
    if (!source) throw new LayoutAdminError("The picture must be a PNG, JPG or WebP file.");
    try {
      const prepared = await publication.prepareAttachment(source);
      return { data: prepared.data, filename: prepared.filename };
    } catch {
      throw new LayoutAdminError("The picture could not be downloaded, or is larger than 8 MB.");
    }
  };

  /** Bring the public layout post up to date; the saved change stands even when this fails. */
  const refreshPost = async (record: Awaited<ReturnType<LayoutAdminService["editLayout"]>>["record"], image: any) => {
    const { discordGuildId, discordChannelId, discordMessageId } = record;
    if (discordGuildId !== guildId || !discordChannelId || !discordMessageId) return true;
    try {
      await publication.publish({
        layout: record,
        guildId,
        channel: {
          id: discordChannelId,
          send: async () => {
            throw new Error("A layout edit never posts a new message.");
          },
        },
        messageResolver: createDiscordLayoutPostResolver(client),
        ...(image ? { attachment: image } : {}),
      });
      return true;
    } catch (error) {
      dozzleLog.warn(`[layout-admin] event=post_refresh_failed layout_id=${record.id} error=${formatError(error)}`);
      return false;
    }
  };

  const submitForm = async (action: string, submitted: any) => {
    const field = (name: string): string => String(submitted.fields.getTextInputValue(name) ?? "");
    if (action.startsWith("alert")) {
      const collectionId = shown.collection!.id;
      const key =
        action === "alert-default" ? null : action === "alert-change" ? state.alertDraft!.key : shown.layout!.entry.key;
      const choice = readAlertForm(submitted);
      await apply(async () => {
        if (choice.kind === "own") {
          validateLayoutAlertDraft(actor, choice.alert);
          await checkAlertAccess({ interaction: submitted, botLogChannels, alert: choice.alert });
        }
        state.alertDraft = { collectionId, key, choice };
        state.page = "alert-preview";
        state.menuPages = {};
        return null;
      });
      return;
    }
    if (action === "new" || action === "edit-collection") {
      const input = {
        name: field("name"),
        category: submitted.fields.getStringSelectValues("category")[0] as LayoutCollectionCategory,
        roleIds: [...(submitted.fields.getSelectedRoles("roles", false)?.keys() ?? [])] as string[],
      };
      await apply(async () => {
        if (action === "new") {
          state.collectionId = await service.createCollection(actor, input);
          state.page = "collection";
          return "Collection created.";
        }
        await service.updateCollection(actor, shown.collection!.id, input);
        return "Saved.";
      });
      return;
    }
    const collection = shown.collection!;
    const variant = collection.shared ? undefined : field("variant");
    if (action === "add") {
      await apply(async () => {
        const { layoutId } = await service.addLayout(actor, collection.id, {
          link: field("link"),
          variant: variant ?? "",
          notes: field("notes"),
          image: await readImage(submitted),
        });
        Object.assign(state, { page: "layout", layoutKey: layoutId });
        return "Layout added.";
      });
      return;
    }
    const { entry, record } = shown.layout!;
    // A field left as it was prefilled is not written back, so a longer stored value is not cut short.
    const changed = (name: string, before: string | null | undefined, max: number) =>
      field(name) === (before ?? "").slice(0, max) ? undefined : field(name);
    await apply(async () => {
      const upload = submitted.fields.getUploadedFiles("image", false)?.first() ?? null;
      const image = await readImage(submitted);
      const result = await service.editLayout(actor, collection.id, entry.key, {
        link: changed("link", entry.layoutLink, LINK_MAX),
        variant,
        title: changed("title", record?.title, TITLE_MAX),
        notes: changed("notes", record?.description, NOTES_MAX),
        image,
      });
      state.layoutKey = result.record.id;
      const postChanged =
        image || result.record.layoutLink !== result.previous.layoutLink || result.record.title !== result.previous.title;
      if (postChanged && !(await refreshPost(result.record, upload ? validateImageAttachment(upload) : null))) {
        return "Changes saved. The layout post could not be updated.";
      }
      return "Changes saved.";
    });
  };

  /** A form must be the first response; the permission is checked again when it comes back. */
  /** The alert form for the shown layout, the collection default, or the draft being changed. */
  const alertForm = (customId: string, action: string) => {
    const draft = action === "alert-change" ? state.alertDraft : null;
    const collection = shown.collection!;
    const key = draft ? draft.key : action === "alert-default" ? null : shown.layout!.entry.key;
    const entry = collection.layouts.find((layout) => layout.key === key);
    const applies = shown.layout?.alert;
    const settings = applies && "settings" in applies ? applies.settings : null;
    return buildAlertForm({
      customId,
      title: entry ? `Alert for ${label(collection, entry)}` : `Default for ${collection.name}`,
      forDefault: key === null,
      mode: draft?.choice.kind ?? (key === null ? "own" : applies?.source === "off" ? "off" : applies?.source === "default" ? "default" : "own"),
      draft: draft
        ? draft.choice.kind === "own" ? draft.choice.alert : null
        : key === null ? shown.collectionDefault : settings,
    });
  };

  const askForm = async (component: any, action: string) => {
    const openedRevision = revision;
    const customId = `${panel}:${openedRevision}:form-${action}`;
    await component.showModal(
      action.startsWith("alert") ? alertForm(customId, action) : buildForm(customId, action, shown),
    );
    const submitted = await component
      .awaitModalSubmit({
        time: Math.max(1, Math.min(FORM_TIMEOUT_MS, expiresAt - Date.now())),
        filter: (modal: any) => modal.customId === customId && modal.user.id === interaction.user.id,
      })
      .catch(() => null);
    if (!submitted) return;
    await submitted.deferUpdate();
    const refuse = (content: string) =>
      submitted.followUp({ content, ephemeral: true, allowedMentions: { parse: [] } });
    if (submitted.guildId !== guildId || !(await allowed(submitted))) return void (await refuse(DENIED));
    if (!active || busy || revision !== openedRevision) {
      return void (await refuse("The panel changed while this form was open. Nothing was saved; open the form again."));
    }
    busy = true;
    try {
      actor = actorFor(submitted);
      state.notice = null;
      await submitForm(action, submitted);
      await render();
    } finally {
      busy = false;
    }
  };

  const handle = async (component: any, action: string, value: string | undefined, values: string[]) => {
    const collectionId = shown.collection?.id ?? "";
    const key = shown.layout?.entry.key ?? "";
    const go = (page: Page) => {
      state.page = page;
      state.menuPages = {};
    };
    const clearDraft = () => {
      state.draft = { townHall: null, add: new Set(), remove: new Set() };
      state.choiceFilter = "all";
    };
    if (value?.startsWith("__page:")) {
      state.menuPages[action] = Number(value.slice("__page:".length));
    } else if (action === "page") {
      if (value === "layout") {
        let collection = shown.collection?.layouts.length ? shown.collection : null;
        if (!collection) {
          const first = (await service.listCollections(actor)).find((summary) => summary.layoutCount > 0);
          collection = first ? await service.getCollection(actor, first.id) : null;
        }
        if (!collection) {
          state.notice = { tone: "error", text: "There are no layouts yet. Open a collection and add one." };
          go("collections");
        } else {
          state.collectionId = collection.id;
          state.layoutKey = collection.layouts[0].key;
          go("layout");
        }
      } else {
        go(value === "home" || value === "alerts" || value === "export" ? value : "collections");
        state.export = newExportState();
        if (value !== "alerts") state.collectionId = null;
      }
    } else if (action.startsWith("open-")) {
      const target = state.targets[Number(action.slice("open-".length))];
      if (!target) return;
      state.collectionId = target.collectionId;
      state.layoutKey = target.key;
      go("layout");
    } else if (action === "collection" && value) {
      state.collectionId = value;
      state.refresh = null;
      if (state.page === "layout") {
        const next = await service.getCollection(actor, value);
        state.layoutKey = next?.layouts[0]?.key ?? null;
        go(state.layoutKey ? "layout" : "collection");
      } else {
        go(state.page === "alerts" ? "alerts" : "collection");
      }
    } else if (action.startsWith("export-")) {
      handleExportAction(state.export, action, values, await service.listCollections(actor));
    } else if (action === "alert-discard") {
      go(state.alertDraft?.key ? "layout" : "alerts");
      state.layoutKey = state.alertDraft?.key ?? state.layoutKey;
      state.alertDraft = null;
    } else if (action === "alert-save") {
      const pending = state.alertDraft;
      if (!pending) return;
      await apply(async () => {
        const { collectionId, key, choice } = pending;
        if (choice.kind === "own") {
          await checkAlertAccess({ interaction: component, botLogChannels, alert: choice.alert });
        }
        if (key === null) {
          await service.saveCollectionAlert(actor, collectionId, choice.kind === "own" ? choice.alert : null);
          go("alerts");
        } else {
          await service.saveLayoutAlert(actor, collectionId, key, choice);
          state.layoutKey = key;
          go("layout");
        }
        state.alertDraft = null;
        return key === null ? "Default saved." : "Alert saved.";
      });
    } else if (action === "layout" && value) {
      state.layoutKey = value;
    } else if (action === "fresh") {
      await apply(async () => {
        await service.markRefreshed(actor, collectionId, key);
        return "Marked refreshed. The countdown restarted.";
      });
    } else if (action === "refresh-start") {
      await apply(async () => {
        const reviewed = await service.listCollectionRefreshCandidates(actor, collectionId);
        state.refresh = {
          reviewed,
          selected: new Set(reviewed.map((candidate) => candidate.key)),
          townHall: reviewed[0]?.townHall ?? null,
        };
        state.menuPages.refresh = 0;
        go("refresh-select");
        return null;
      });
    } else if (action === "refresh-pick") {
      const refresh = state.refresh;
      if (!refresh) return;
      const inTownHall = refresh.reviewed.filter((candidate) => candidate.townHall === refresh.townHall);
      const page = state.menuPages.refresh ?? 0;
      const listed = inTownHall.slice(page * 25, (page + 1) * 25);
      for (const candidate of listed) {
        if (values.includes(candidate.key)) refresh.selected.add(candidate.key);
        else refresh.selected.delete(candidate.key);
      }
    } else if (action === "refresh-th" && value) {
      if (state.refresh) state.refresh.townHall = Number(value);
      state.menuPages.refresh = 0;
    } else if (action === "refresh-more") {
      const refresh = state.refresh;
      if (refresh) {
        const count = refresh.reviewed.filter((candidate) => candidate.townHall === refresh.townHall).length;
        const pages = Math.ceil(count / 25);
        state.menuPages.refresh = pages ? ((state.menuPages.refresh ?? 0) + 1) % pages : 0;
      }
    } else if (action === "refresh-all") {
      if (state.refresh) state.refresh.selected = new Set(state.refresh.reviewed.map((candidate) => candidate.key));
    } else if (action === "refresh-none") {
      if (state.refresh) state.refresh.selected.clear();
    } else if (action === "refresh-review") {
      if (state.refresh?.selected.size) go("refresh-confirm");
    } else if (action === "refresh-cancel") {
      state.refresh = null;
      state.menuPages.refresh = 0;
      go("collection");
      state.notice = { tone: "ok", text: "Refresh cancelled. Nothing was marked refreshed." };
    } else if (action === "refresh-confirm") {
      const refresh = state.refresh;
      if (!refresh) return;
      await apply(async () => {
        const count = await service.markCollectionRefreshed(actor, collectionId, refresh.reviewed, [...refresh.selected]);
        state.refresh = null;
        go("collection");
        return `Marked refreshed for ${count} layout${count === 1 ? "" : "s"} in ${clean(shown.collection!.name)}.`;
      });
    } else if (action === "broken") {
      await apply(async () => {
        await service.markNotWorking(actor, collectionId, key);
        return "Marked not working.";
      });
    } else if (action === "remove") {
      go("confirm-remove");
    } else if (action === "remove-yes") {
      await apply(async () => {
        await service.removeLayout(actor, collectionId, key);
        go("collection");
        return "Removed. The layout is still saved.";
      });
    } else if (action === "delete") {
      go("confirm-delete");
    } else if (action === "delete-yes") {
      await apply(async () => {
        const name = shown.collection!.name;
        await service.deleteCollection(actor, collectionId);
        state.collectionId = null;
        go("collections");
        return `${clean(name)} deleted. Its layouts are still saved.`;
      });
    } else if (action === "back") {
      if (state.page === "confirm-remove") go("layout");
      else if (state.page !== "collections" && state.collectionId) go("collection");
      clearDraft();
    } else if (action === "choose") {
      clearDraft();
      go("choose");
    } else if (action === "tick-th" && value) {
      state.draft.townHall = Number(value);
      state.menuPages.tick = 0;
    } else if (action === "tick-more") {
      state.menuPages.tick = (state.menuPages.tick ?? 0) + 1;
    } else if (action === "tick-filter" && value) {
      state.choiceFilter = value === "uncollected" ? "uncollected" : "all";
      state.menuPages.tick = 0;
    } else if (action === "tick") {
      const choices = await service.listChoices(actor, collectionId);
      const visibleChoices =
        state.choiceFilter === "uncollected"
          ? choices.filter((choice) => !choice.member && !choice.from)
          : choices;
      const inTownHall = visibleChoices.filter((choice) => choice.townHall === state.draft.townHall);
      const page = state.menuPages.tick ?? 0;
      for (const choice of inTownHall.slice(page * 25, (page + 1) * 25)) {
        state.draft.add.delete(choice.layoutId);
        state.draft.remove.delete(choice.layoutId);
        const chosen = values.includes(choice.layoutId);
        if (chosen && !choice.member) state.draft.add.add(choice.layoutId);
        if (!chosen && choice.member) state.draft.remove.add(choice.layoutId);
      }
    } else if (action === "tick-save") {
      await apply(async () => {
        const result = await service.applyChoices(actor, collectionId, {
          add: [...state.draft.add],
          remove: [...state.draft.remove],
        });
        clearDraft();
        go("collection");
        return `Saved. ${result.added} added, ${result.removed} removed.`;
      });
    }
  };

  const openFrom = async () => {
    const wanted = interaction.options.getString("collection", false)?.trim();
    const townHall = interaction.options.getInteger("th", false);
    if (!wanted) return;
    const collection = await service.getCollection(actor, wanted);
    if (!collection) {
      state.notice = { tone: "error", text: "That collection was not found." };
      state.page = "collections";
      return;
    }
    Object.assign(state, { page: "collection", collectionId: collection.id });
    if (townHall === null || townHall === undefined) return;
    const entry = collection.layouts.find((layout) => layout.townHall === townHall);
    if (entry) Object.assign(state, { page: "layout", layoutKey: entry.key });
    else state.notice = { tone: "error", text: `This collection has no TH${townHall} layout.` };
  };

  livePanels.add(panel);
  try {
    await openFrom();
  } catch (error) {
    dozzleLog.warn(`[layout-admin] event=open_failed error=${formatError(error)}`);
    state.notice = { tone: "error", text: "That collection could not be opened." };
  }
  await render();
  const message = await interaction.fetchReply();
  const collector = message.createMessageComponentCollector({
    time: PANEL_TIMEOUT_MS,
    filter: (component: any) => component.customId.startsWith(`${panel}:`),
  });

  collector.on("collect", async (component: any) => {
    const tell = (content: string) => component.reply({ content, ephemeral: true });
    try {
      if (component.user.id !== interaction.user.id || component.guildId !== guildId) {
        await tell("This panel belongs to another administrator.");
        return;
      }
      const [, , issued, action] = String(component.customId).split(":");
      if (Number(issued) !== revision || busy) {
        await tell(busy ? "Still working on the last action. Try again in a moment." : "That control is out of date.");
        return;
      }
      // A form can be dismissed without any event, so opening one never holds the panel busy.
      if (action === "alert-pick" && !component.values?.[0]?.startsWith("__page:")) {
        // The menu opens the form for the chosen layout, so that layout is read first.
        shown.layout = await service.getLayout(actorFor(component), shown.collection!.id, component.values[0]);
        if (shown.layout) {
          await askForm(component, "alert");
          return;
        }
      }
      if (["new", "edit-collection", "add", "edit", "alert", "alert-default", "alert-change"].includes(action)) {
        await askForm(component, action);
        return;
      }
      busy = true;
      try {
        await component.deferUpdate();
        if (!(await allowed(component))) {
          await component.followUp({ content: DENIED, ephemeral: true });
          return;
        }
        actor = actorFor(component);
        state.notice = null;
        await handle(component, action, component.values?.[0], component.values ?? []);
        await render();
      } finally {
        busy = false;
      }
    } catch (error) {
      dozzleLog.warn(`[layout-admin] event=interaction_failed error=${formatError(error)}`);
    }
  });
  collector.on("end", () => {
    active = false;
    livePanels.delete(panel);
  });
}

export async function autocompleteLayoutAdmin(
  interaction: AutocompleteInteraction,
  deps: LayoutAdminDeps = {},
): Promise<void> {
  const service = deps.service ?? layoutAdminService;
  const permissions = deps.permissions ?? new CommandPermissionService();
  const guildId = interaction.guildId;
  if (!guildId || !(await permissions.canUseAnyTarget(["layout-admin"], interaction as any))) {
    await interaction.respond([]);
    return;
  }
  const typed = String(interaction.options.getFocused() ?? "").toLowerCase();
  const collections = await service.listCollections({ guildId, userId: interaction.user.id, isDiscordAdmin: false });
  await interaction.respond(
    collections
      .filter((collection) => collection.name.toLowerCase().includes(typed))
      .slice(0, 25)
      .map((collection) => ({ name: collection.name, value: collection.id })),
  );
}

export const LayoutAdmin: Command = {
  name: "layout-admin",
  description: "Manage layout collections and layouts",
  options: [
    {
      name: "collection",
      description: "Open one collection",
      type: ApplicationCommandOptionType.String,
      required: false,
      autocomplete: true,
    },
    {
      name: "th",
      description: "Town Hall to open in that collection",
      type: ApplicationCommandOptionType.Integer,
      required: false,
      min_value: 1,
    },
  ],
  suppressVisibilityOption: true,
  run: async (client: Client, interaction: ChatInputCommandInteraction, _cocService: CoCService) =>
    runLayoutAdmin(client, interaction),
  autocomplete: async (interaction: AutocompleteInteraction) => autocompleteLayoutAdmin(interaction),
};
