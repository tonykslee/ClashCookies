import { AttachmentBuilder, ButtonStyle, ContainerBuilder, FileBuilder, SeparatorBuilder, StringSelectMenuBuilder } from "discord.js";
import type { LayoutAdminActor, LayoutAdminService } from "../services/LayoutAdminService";
import { LAYOUT_EXPORT_HELPER_TOWN_HALLS } from "../services/LayoutExport";
import type { LayoutCollectionSummary } from "../services/LayoutCollectionService";
import { button, clean, row, text } from "./layoutAdminUi";

/** The export page of /layout-admin. */

export type ExportState = { picked: Set<string>; page: number; done: boolean };

export const newExportState = (): ExportState => ({ picked: new Set(), page: 0, done: false });

const PAGE_SIZE = 25;
/** Discord allows ten files on one message. */
const MAX_FILES = 10;

const exportable = (summaries: LayoutCollectionSummary[]) => summaries.filter((summary) => summary.layoutCount > 0);

/** Purpose: apply one press to the selection. A menu submit replaces only the page it showed. */
export function handleExportAction(
  state: ExportState,
  action: string,
  values: string[],
  summaries: LayoutCollectionSummary[],
): void {
  const options = exportable(summaries);
  state.done = false;
  if (action === "export-pick") {
    for (const option of options.slice(state.page * PAGE_SIZE, (state.page + 1) * PAGE_SIZE)) {
      state.picked.delete(option.id);
    }
    for (const id of values) state.picked.add(id);
  } else if (action === "export-all") {
    state.picked = new Set(options.map((option) => option.id));
  } else if (action === "export-prev") {
    state.page -= 1;
  } else if (action === "export-next") {
    state.page += 1;
  } else if (action === "export-make") {
    state.done = true;
  }
}

/** Purpose: show the selection and its counts, or the private files once asked for. */
export async function buildExportPage(input: {
  container: ContainerBuilder;
  files: AttachmentBuilder[];
  service: LayoutAdminService;
  actor: LayoutAdminActor;
  summaries: LayoutCollectionSummary[];
  state: ExportState;
  id: (action: string) => string;
}): Promise<void> {
  const { container, state, id } = input;
  const options = exportable(input.summaries);
  const result = await input.service.exportLinks(input.actor, [...state.picked]);
  const links = `${result.links} link${result.links === 1 ? "" : "s"}`;
  const from = `${result.collections.length} collection${result.collections.length === 1 ? "" : "s"}`;
  const tooMany = result.files.length > MAX_FILES;

  if (state.done && result.links && !tooMany) {
    container.addTextDisplayComponents(
      text(`## Export links\n🟢 ${links} from ${from}. Only you can see ${result.files.length === 1 ? "this file" : "these files"}.`),
    );
    for (const file of result.files) {
      input.files.push(new AttachmentBuilder(Buffer.from(file.json), { name: file.name }));
      container.addFileComponents(new FileBuilder().setURL(`attachment://${file.name}`));
    }
    if (result.outsideHelperRange) {
      const { min, max } = LAYOUT_EXPORT_HELPER_TOWN_HALLS;
      const one = result.outsideHelperRange === 1;
      container.addTextDisplayComponents(
        text(
          `-# ${result.outsideHelperRange} ${one ? "link is" : "links are"} in the file, but your helper only accepts TH${min} to TH${max} and will skip ${one ? "it" : "them"}.`,
        ),
      );
    }
    container.addActionRowComponents(row(button(id("export-again"), "Export again")));
    container.addSeparatorComponents(new SeparatorBuilder());
    return;
  }

  container.addTextDisplayComponents(
    text(
      "## Export links\nMakes one file of official Clash of Clans links for your refresh helper. Exporting does not restart any countdown.",
    ),
  );
  if (!options.length) {
    container.addTextDisplayComponents(text("There are no layouts to export yet."));
    container.addSeparatorComponents(new SeparatorBuilder());
    return;
  }
  state.page = Math.max(0, Math.min(state.page, Math.ceil(options.length / PAGE_SIZE) - 1));
  const shown = options.slice(state.page * PAGE_SIZE, (state.page + 1) * PAGE_SIZE);
  container.addActionRowComponents(
    row(
      new StringSelectMenuBuilder()
        .setCustomId(id("export-pick"))
        .setPlaceholder("Choose collections")
        .setMinValues(0)
        .setMaxValues(shown.length)
        .addOptions(
          shown.map((option) => ({
            label: option.name.slice(0, 100),
            value: option.id,
            description: `${option.layoutCount} layout${option.layoutCount === 1 ? "" : "s"}`,
            default: state.picked.has(option.id),
          })),
        ),
    ),
  );
  if (result.collections.length) {
    const list = result.collections.map((collection) => `${clean(collection.name)}: ${collection.layouts}`).join("\n");
    container.addTextDisplayComponents(
      text(
        `**${links}** from ${from}\n${list.slice(0, 1500)}\n-# Links that appear twice are only listed once. Over 100 links, Dusk splits the file because your helper takes 100 at a time.`,
      ),
    );
  }
  if (tooMany) {
    container.addTextDisplayComponents(text("⛔ That is more than 1,000 links. Choose fewer collections."));
  }
  const buttons = [
    button(id("export-make"), "Create file", ButtonStyle.Primary).setDisabled(!result.links || tooMany),
    button(id("export-all"), "Select all"),
  ];
  if (state.page > 0) buttons.push(button(id("export-prev"), "Previous collections"));
  if ((state.page + 1) * PAGE_SIZE < options.length) buttons.push(button(id("export-next"), "More collections"));
  container.addActionRowComponents(row(...buttons));
  container.addSeparatorComponents(new SeparatorBuilder());
}
