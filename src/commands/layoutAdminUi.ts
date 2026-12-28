import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  SectionBuilder,
  StringSelectMenuBuilder,
  TextDisplayBuilder,
  escapeMarkdown,
} from "discord.js";

/** Small Components V2 builders shared by the /layout-admin pages. */
export const text = (content: string) => new TextDisplayBuilder().setContent(content.slice(0, 3000));
export const clean = (value: string) => escapeMarkdown(value).replaceAll("@", "@\u200b");
export const row = (...components: any[]) => new ActionRowBuilder<any>().addComponents(...components);
export const button = (id: string, label: string, style: ButtonStyle = ButtonStyle.Secondary) =>
  new ButtonBuilder().setCustomId(id).setLabel(label).setStyle(style);
export const section = (content: string, accessory: ButtonBuilder) =>
  new SectionBuilder().addTextDisplayComponents(text(content)).setButtonAccessory(accessory);
export const date = (at: Date) => `<t:${Math.floor(at.getTime() / 1000)}:d>`;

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
