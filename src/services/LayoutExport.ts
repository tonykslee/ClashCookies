import { parseClashLayoutLink } from "./ClashLayoutLinkService";

/** The import file of the ClashLayoutRefresher helper: official links only. */
export const LAYOUT_EXPORT_MAX_LINKS_PER_FILE = 100;
export const LAYOUT_EXPORT_LABEL_MAX = 80;
/** The Town Halls the helper imports; others stay in the file and it skips them. */
export const LAYOUT_EXPORT_HELPER_TOWN_HALLS = { min: 9, max: 19 } as const;

export type LayoutExportCollection = {
  name: string;
  layouts: readonly { townHall: number; variant: string | null; layoutLink: string }[];
};

export type LayoutExportResult = {
  files: { name: string; json: string }[];
  links: number;
  outsideHelperRange: number;
};

/** The one form of a layout's official link, so the same layout is listed once. */
function officialUrl(layoutId: string): string {
  return `https://link.clashofclans.com/en/?action=OpenLayout&id=${encodeURIComponent(layoutId)}`;
}

/** Purpose: turn chosen collections into import files without duplicates. It reads nothing and writes nothing. */
export function buildLayoutExport(collections: readonly LayoutExportCollection[], now: Date): LayoutExportResult {
  const rows = new Map<string, { town_hall: number; layout_url: string; label: string }>();
  for (const collection of collections) {
    for (const layout of collection.layouts) {
      let parsed: ReturnType<typeof parseClashLayoutLink>;
      try {
        parsed = parseClashLayoutLink(layout.layoutLink);
      } catch {
        continue;
      }
      const url = officialUrl(parsed.layoutId);
      if (rows.has(url)) continue;
      const label = [collection.name, `TH${parsed.townHall}`, layout.variant ?? ""].join(" ").trim();
      rows.set(url, {
        town_hall: parsed.townHall,
        layout_url: url,
        label: label.slice(0, LAYOUT_EXPORT_LABEL_MAX),
      });
    }
  }
  const all = [...rows.values()];
  const count = Math.ceil(all.length / LAYOUT_EXPORT_MAX_LINKS_PER_FILE);
  const day = now.toISOString().slice(0, 10);
  const { min, max } = LAYOUT_EXPORT_HELPER_TOWN_HALLS;
  return {
    files: Array.from({ length: count }, (_, index) => ({
      name: `dusk-layouts-${day}${count > 1 ? `-${index + 1}of${count}` : ""}.json`,
      json: JSON.stringify(
        all.slice(index * LAYOUT_EXPORT_MAX_LINKS_PER_FILE, (index + 1) * LAYOUT_EXPORT_MAX_LINKS_PER_FILE),
        null,
        2,
      ),
    })),
    links: all.length,
    outsideHelperRange: all.filter((row) => row.town_hall < min || row.town_hall > max).length,
  };
}
