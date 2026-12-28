import {
  ActionRowBuilder,
  AttachmentBuilder,
  ButtonBuilder,
  ButtonStyle,
  SectionBuilder,
  StringSelectMenuBuilder,
  TextDisplayBuilder,
  escapeMarkdown,
  type Client,
} from "discord.js";
import type { LayoutFreshness } from "../services/LayoutFreshness";
import { createDiscordLayoutPostResolver } from "../services/LayoutPostPublicationService";

/** Small Components V2 builders shared by /layout and the /layout-admin pages. */
export const text = (content: string) => new TextDisplayBuilder().setContent(content.slice(0, 3000));
export const clean = (value: string) => escapeMarkdown(value).replaceAll("@", "@\u200b");
export const row = (...components: any[]) => new ActionRowBuilder<any>().addComponents(...components);
export const button = (id: string, label: string, style: ButtonStyle = ButtonStyle.Secondary) =>
  new ButtonBuilder().setCustomId(id).setLabel(label).setStyle(style);
export const section = (content: string, accessory: ButtonBuilder) =>
  new SectionBuilder().addTextDisplayComponents(text(content)).setButtonAccessory(accessory);
export const date = (at: Date) => `<t:${Math.floor(at.getTime() / 1000)}:d>`;
export const relative = (at: Date) => `<t:${Math.floor(at.getTime() / 1000)}:R>`;

export function statusWord({ state }: LayoutFreshness): [string, string] {
  if (state === "broken") return ["⛔", "Marked not working"];
  if (state === "unknown") return ["⚪", "No estimate yet"];
  if (state === "expired") return ["🔴", "May have expired"];
  return state === "aging" ? ["🟡", "Getting old"] : ["🟢", "Fresh"];
}

export const expiryLine = (freshness: LayoutFreshness) =>
  freshness.estimatedExpiresAt ? `Est. expiry ${date(freshness.estimatedExpiresAt)}` : "No expiry estimate";

type LabelledLayout = { townHall: number; variant: string | null };

/** "TH18", with the layout's name when its Town Hall has more than one. */
export function layoutLabel<T extends LabelledLayout>(collection: { layouts: readonly T[] }, entry: T): string {
  const same = collection.layouts.filter((layout) => layout.townHall === entry.townHall);
  if (same.length < 2) return `TH${entry.townHall}`;
  return `TH${entry.townHall} ${entry.variant ?? `#${same.indexOf(entry) + 1}`}`;
}

export function span(townHalls: number[]): string {
  if (!townHalls.length) return "";
  const low = Math.min(...townHalls);
  const high = Math.max(...townHalls);
  return low === high ? `TH${low}` : `TH${low} to TH${high}`;
}

/** Purpose: prefer the uploaded picture, then the external address, then the picture on the layout post. */
export async function resolveLayoutPicture(input: {
  client: Client;
  guildId: string;
  imageUrl: string | null;
  record: { discordGuildId: string | null; discordChannelId: string | null; discordMessageId: string | null } | null;
  image: { data: Buffer | Uint8Array; filename: string } | null;
  files: AttachmentBuilder[];
}): Promise<string | null> {
  const { image, record } = input;
  if (image) {
    input.files.push(new AttachmentBuilder(image.data as Buffer, { name: image.filename }));
    return `attachment://${image.filename}`;
  }
  if (/^https?:\/\//i.test(input.imageUrl ?? "")) return input.imageUrl;
  if (!record?.discordGuildId || !record.discordChannelId || !record.discordMessageId) return null;
  if (record.discordGuildId !== input.guildId) return null;
  try {
    const message = await createDiscordLayoutPostResolver(input.client).resolve({
      guildId: record.discordGuildId,
      channelId: record.discordChannelId,
      messageId: record.discordMessageId,
    });
    const url = message?.attachments?.first?.()?.url ?? message?.embeds?.[0]?.image?.url ?? "";
    return /^https?:\/\//i.test(url) ? url : null;
  } catch {
    return null;
  }
}

export type Option = { label: string; value: string; description?: string; default?: boolean; emoji?: { name: string } };

/** Purpose: keep a menu within Discord's 25 options, moving between pages with extra entries. */
export function menu(
  state: { menuPages: Record<string, number> },
  name: string,
  id: string,
  placeholder: string,
  options: Option[],
) {
  let shown = options;
  if (options.length > 25) {
    const size = 23;
    const pages = Math.ceil(options.length / size);
    const chosen = options.findIndex((option) => option.default);
    const page = Math.min(state.menuPages[name] ?? Math.max(0, Math.floor(chosen / size)), pages - 1);
    shown = options.slice(page * size, (page + 1) * size);
    if (page > 0) shown.unshift({ label: "Previous page", value: `__page:${page - 1}` });
    if (page < pages - 1) shown.push({ label: "More", value: `__page:${page + 1}` });
  }
  return row(
    new StringSelectMenuBuilder()
      .setCustomId(id)
      .setPlaceholder(placeholder)
      .addOptions(
        shown.map((option) => ({
          ...option,
          label: option.label.slice(0, 100),
          ...(option.description ? { description: option.description.slice(0, 100) } : {}),
        })),
      ),
  );
}
