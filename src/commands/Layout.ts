import {
  ApplicationCommandOptionType,
  AutocompleteInteraction,
  ButtonBuilder,
  ButtonStyle,
  ChatInputCommandInteraction,
  Client,
  ContainerBuilder,
  MediaGalleryBuilder,
  MediaGalleryItemBuilder,
  MessageFlags,
  PermissionFlagsBits,
  SeparatorBuilder,
  AttachmentBuilder,
} from "discord.js";
import { Command } from "../Command";
import { CoCService } from "../services/CoCService";
import { formatError } from "../helper/formatError";
import { dozzleLog } from "../helper/dozzleLogger";
import { CommandPermissionService } from "../services/CommandPermissionService";
import {
  LayoutCollectionDetail,
  LayoutCollectionService,
  LayoutCollectionViewer,
  layoutCollectionService,
} from "../services/LayoutCollectionService";
import { estimateLayoutFreshness } from "../services/LayoutFreshness";
import { LayoutPostAttachmentSource } from "../services/LayoutPostPublicationService";
import {
  clean,
  expiryLine,
  layoutLabel,
  menu,
  relative,
  resolveLayoutPicture,
  section,
  span,
  statusWord,
  text,
} from "./layoutUi";

/** /layout: the private browser for layout collections. It only reads; /layout-admin makes the changes. */

const PREFIX = "layout-browse:";
/** Below the 15 minutes Discord lets a reply be edited. */
const PANEL_TIMEOUT_MS = 14 * 60 * 1000;
const DENIED = "You do not have permission to use /layout.";
const IMAGE_EXTENSIONS = new Set([".avif", ".gif", ".jpeg", ".jpg", ".png", ".webp"]);
const CATEGORY_LABELS = { FWA: "FWA", WAR: "War", CWL: "CWL", LEGENDS: "Legends", OTHER: "Other" } as const;

export type LayoutBrowserDeps = {
  collections?: Pick<LayoutCollectionService, "listDetailsForViewer" | "getLayoutPresentation">;
  permissions?: Pick<CommandPermissionService, "canUseAnyTarget">;
  now?: () => Date;
};

type State = {
  collectionId: string | null;
  townHall: number | null;
  /** The layout chosen among several of one Town Hall. */
  layoutId: string | null;
  menuPages: Record<string, number>;
  notice: string | null;
};

const livePanels = new Set<string>();

/** A control from a browser this process no longer serves, so no collector will answer it. */
export function isDeadLayoutBrowserControl(customId: string): boolean {
  if (!customId.startsWith(PREFIX)) return false;
  return !livePanels.has(customId.split(":").slice(0, 2).join(":"));
}

/** Who is looking, with the roles they hold now. */
function viewerFor(interaction: any): LayoutCollectionViewer {
  const roles = interaction.member?.roles;
  return {
    guildId: interaction.guildId,
    roleIds: Array.isArray(roles) ? roles : [...(roles?.cache?.keys() ?? [])],
    isAdmin: Boolean(interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)),
  };
}

/** Members only ever browse collections that hold a layout, administrators included. */
async function visible(
  service: Pick<LayoutCollectionService, "listDetailsForViewer">,
  viewer: LayoutCollectionViewer,
): Promise<LayoutCollectionDetail[]> {
  return (await service.listDetailsForViewer(viewer)).filter((collection) => collection.layouts.length > 0);
}

const summaryLine = (collection: LayoutCollectionDetail) =>
  `${CATEGORY_LABELS[collection.category]}, ${span(collection.townHalls)}`;

export async function runLayoutBrowser(
  client: Client,
  interaction: ChatInputCommandInteraction,
  deps: LayoutBrowserDeps = {},
): Promise<void> {
  const service = deps.collections ?? layoutCollectionService;
  const permissions = deps.permissions ?? new CommandPermissionService();
  const now = deps.now ?? (() => new Date());
  const guildId = interaction.guildId;
  if (!guildId) {
    await interaction.reply({ content: "Use `/layout` in a server.", ephemeral: true });
    return;
  }
  await interaction.deferReply({ flags: MessageFlags.Ephemeral | MessageFlags.IsComponentsV2 });
  const allowed = (from: any) => permissions.canUseAnyTarget(["layout"], from);
  const say = (content: string) => ({
    flags: MessageFlags.IsComponentsV2 as const,
    components: [new ContainerBuilder().addTextDisplayComponents(text(content))],
    files: [],
    attachments: [],
    allowedMentions: { parse: [] as never[] },
  });
  if (!(await allowed(interaction))) {
    await interaction.editReply(say(DENIED));
    return;
  }

  const panel = `${PREFIX}${interaction.id}`;
  const state: State = { collectionId: null, townHall: null, layoutId: null, menuPages: {}, notice: null };
  let viewer = viewerFor(interaction);
  /** Bumped on every render, so a superseded control is refused. */
  let revision = 0;
  let busy = false;
  let active = true;

  const render = async () => {
    revision += 1;
    const id = (action: string) => `${panel}:${revision}:${action}`;
    // Read on every render, so a collection that is no longer visible is never shown.
    const collections = await visible(service, viewer);
    const container = new ContainerBuilder().setAccentColor(0xffb457);
    const files: AttachmentBuilder[] = [];
    const found = collections.find((collection) => collection.id === state.collectionId);
    const collection = found ?? collections[0];
    if (!collection) {
      await interaction.editReply(say("There are no layouts for you to see yet."));
      return;
    }
    if (state.collectionId && !found) state.notice = "That collection was not found.";
    state.collectionId = collection.id;

    let townHall = state.townHall ?? collection.townHalls[0];
    if (!collection.townHalls.includes(townHall)) {
      state.notice = `This collection has no TH${townHall} layout.`;
      townHall = collection.townHalls[0];
    }
    state.townHall = townHall;
    const same = collection.layouts.filter((layout) => layout.townHall === townHall);
    const entry = same.find((layout) => layout.layoutId === state.layoutId) ?? same[0];
    state.layoutId = entry.layoutId;

    if (state.notice) container.addTextDisplayComponents(text(`⛔ ${state.notice}`));
    const variant = same.length > 1 ? `, ${clean(entry.variant ?? `#${same.indexOf(entry) + 1}`)}` : "";
    container.addTextDisplayComponents(text(`## ${clean(collection.name)}\nTown Hall ${townHall}${variant}`));

    const record = entry.layoutId ? await service.getLayoutPresentation(entry.layoutId) : null;
    const picture = await resolveLayoutPicture({
      client,
      guildId,
      imageUrl: entry.imageUrl,
      record,
      image: record?.image ?? null,
      files,
    });
    if (picture) {
      container.addMediaGalleryComponents(
        new MediaGalleryBuilder().addItems(
          new MediaGalleryItemBuilder().setURL(picture).setDescription(`${collection.name} Town Hall ${townHall}`),
        ),
      );
    }
    const freshness = estimateLayoutFreshness(entry, now());
    const [emoji, word] = statusWord(freshness);
    const confirmed = entry.lastConfirmedAt
      ? `Confirmed ${relative(entry.lastConfirmedAt)}`
      : entry.submittedAt
        ? `Added ${relative(entry.submittedAt)}`
        : "Never confirmed";
    container.addSectionComponents(
      section(
        `${emoji} **${word}**\n-# ${confirmed}\n-# ${expiryLine(freshness)}`,
        new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel("Open Layout").setURL(entry.layoutLink),
      ),
    );
    if (record?.description) container.addTextDisplayComponents(text(clean(record.description).slice(0, 600)));
    container.addSeparatorComponents(new SeparatorBuilder());

    container.addActionRowComponents(
      menu(
        state,
        "collection",
        id("collection"),
        "Collection",
        collections.map((option) => ({
          label: option.name,
          value: option.id,
          description: summaryLine(option),
          default: option.id === collection.id,
        })),
      ),
    );
    container.addActionRowComponents(
      menu(
        state,
        "th",
        id("th"),
        "Town Hall",
        collection.townHalls.map((value) => ({
          label: `Town Hall ${value}`,
          value: String(value),
          default: value === townHall,
        })),
      ),
    );
    if (same.length > 1) {
      container.addActionRowComponents(
        menu(
          state,
          "variant",
          id("variant"),
          "Layout",
          same.map((option) => ({
            label: layoutLabel(collection, option),
            value: option.layoutId!,
            emoji: { name: statusWord(estimateLayoutFreshness(option, now()))[0] },
            default: option === entry,
          })),
        ),
      );
    }
    if (!active) return;
    await interaction.editReply({
      flags: MessageFlags.IsComponentsV2,
      components: [container],
      files,
      attachments: [],
      allowedMentions: { parse: [] },
    });
  };

  const unavailable = async (error: unknown) => {
    dozzleLog.warn(`[layout] event=browse_failed error=${formatError(error)}`);
    await interaction.editReply(say("Layouts are temporarily unavailable. Run `/layout` again."));
  };

  livePanels.add(panel);
  try {
    const asked = interaction.options.getString("type", true).trim();
    const collections = await visible(service, viewer);
    const chosen = collections.find(
      (collection) => collection.id === asked || collection.name.toLowerCase() === asked.toLowerCase(),
    );
    // A name that matches nothing stays as asked, so the panel says it was not found.
    state.collectionId = chosen?.id ?? asked;
    state.townHall = interaction.options.getInteger("th", false);
    await render();
  } catch (error) {
    livePanels.delete(panel);
    await unavailable(error);
    return;
  }

  const message = await interaction.fetchReply();
  const collector = message.createMessageComponentCollector({
    time: PANEL_TIMEOUT_MS,
    filter: (component: any) => component.customId.startsWith(`${panel}:`),
  });
  collector.on("collect", async (component: any) => {
    const tell = (content: string) => component.reply({ content, ephemeral: true });
    try {
      if (component.user.id !== interaction.user.id || component.guildId !== guildId) {
        await tell("This browser belongs to someone else. Run `/layout` for your own.");
        return;
      }
      const [, , issued, action] = String(component.customId).split(":");
      if (Number(issued) !== revision || busy) {
        await tell(busy ? "Still working on the last choice. Try again in a moment." : "That menu is out of date.");
        return;
      }
      busy = true;
      try {
        await component.deferUpdate();
        if (!(await allowed(component))) {
          await component.followUp({ content: DENIED, ephemeral: true });
          return;
        }
        viewer = viewerFor(component);
        state.notice = null;
        const value = String(component.values?.[0] ?? "");
        if (value.startsWith("__page:")) {
          state.menuPages[action] = Number(value.slice("__page:".length));
        } else if (action === "collection") {
          // The Town Hall is kept when the other collection has it.
          const next = (await visible(service, viewer)).find((collection) => collection.id === value);
          if (next && !next.townHalls.includes(state.townHall!)) state.townHall = null;
          state.collectionId = value;
          state.layoutId = null;
          state.menuPages = {};
        } else if (action === "th") {
          state.townHall = Number(value);
          state.layoutId = null;
        } else if (action === "variant") {
          state.layoutId = value;
        }
        await render();
      } finally {
        busy = false;
      }
    } catch (error) {
      await unavailable(error).catch(() => undefined);
    }
  });
  collector.on("end", () => {
    active = false;
    livePanels.delete(panel);
  });
}

export async function autocompleteLayout(
  interaction: AutocompleteInteraction,
  deps: LayoutBrowserDeps = {},
): Promise<void> {
  const service = deps.collections ?? layoutCollectionService;
  const permissions = deps.permissions ?? new CommandPermissionService();
  if (!interaction.guildId || !(await permissions.canUseAnyTarget(["layout"], interaction as any))) {
    await interaction.respond([]);
    return;
  }
  const typed = String(interaction.options.getFocused() ?? "").toLowerCase();
  const collections = await visible(service, viewerFor(interaction));
  await interaction.respond(
    collections
      .filter((collection) => collection.name.toLowerCase().includes(typed))
      .slice(0, 25)
      .map((collection) => ({
        name: `${collection.name} (${summaryLine(collection)})`.slice(0, 100),
        value: collection.id,
      })),
  );
}

export function validateImageAttachment(attachment: {
  url?: string | null;
  name?: string | null;
  contentType?: string | null;
  size?: number | null;
}): LayoutPostAttachmentSource | null {
  const contentType = attachment.contentType?.trim().toLowerCase() ?? "";
  const filename = attachment.name?.trim() ?? "";
  const extension = filename.includes(".")
    ? `.${filename.split(".").pop()!.toLowerCase()}`
    : "";
  if (contentType && !contentType.startsWith("image/")) return null;
  if (!contentType && !IMAGE_EXTENSIONS.has(extension)) return null;
  if (!attachment.url?.trim()) return null;
  return {
    url: attachment.url,
    filename,
    contentType: contentType || null,
    size: attachment.size,
  };
}

export const Layout: Command = {
  name: "layout",
  description: "Browse layout collections and open a base",
  options: [
    {
      name: "type",
      description: "Layout collection",
      type: ApplicationCommandOptionType.String,
      required: true,
      autocomplete: true,
    },
    {
      name: "th",
      description: "Town Hall",
      type: ApplicationCommandOptionType.Integer,
      required: false,
      min_value: 1,
    },
  ],
  suppressVisibilityOption: true,
  run: async (client: Client, interaction: ChatInputCommandInteraction, _cocService: CoCService) =>
    runLayoutBrowser(client, interaction),
  autocomplete: async (interaction: AutocompleteInteraction) => autocompleteLayout(interaction),
};
