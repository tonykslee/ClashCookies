import { describe, expect, it } from "vitest";
import { buildLayoutExport } from "../src/services/LayoutExport";

const link = (townHall: number, tag: string) =>
  `https://link.clashofclans.com/en?action=OpenLayout&id=TH${townHall}%3AWB%3A${tag}`;
const canonical = (townHall: number, tag: string) =>
  `https://link.clashofclans.com/en/?action=OpenLayout&id=TH${townHall}%3AWB%3A${tag}`;
const entry = (townHall: number, tag: string, variant: string | null = null) => ({
  townHall,
  variant,
  layoutLink: link(townHall, tag),
});
const NOW = new Date("2026-12-28T23:00:00Z");

describe("buildLayoutExport", () => {
  it("writes the helper's format once per official link, naming the first collection that holds it", () => {
    const result = buildLayoutExport(
      [
        { name: "war", layouts: [entry(18, "a", "Island"), entry(8, "old")] },
        { name: "cwl12-26", layouts: [{ ...entry(18, "a"), layoutLink: canonical(18, "a") }, entry(17, "b")] },
        { name: "broken", layouts: [{ townHall: 10, variant: null, layoutLink: "https://example.test" }] },
      ],
      NOW,
    );

    expect(result).toMatchObject({ links: 3, outsideHelperRange: 1 });
    expect(result.files.map((file) => file.name)).toEqual(["dusk-layouts-2026-12-28.json"]);
    expect(JSON.parse(result.files[0].json)).toEqual([
      { town_hall: 18, layout_url: canonical(18, "a"), label: "war TH18 Island" },
      { town_hall: 8, layout_url: canonical(8, "old"), label: "war TH8" },
      { town_hall: 17, layout_url: canonical(17, "b"), label: "cwl12-26 TH17" },
    ]);
  });

  it("splits past 100 links and keeps labels within 80 characters", () => {
    const layouts = Array.from({ length: 201 }, (_, i) => entry(18, `tag${i}`, "x".repeat(100)));
    const result = buildLayoutExport([{ name: "war", layouts }], NOW);

    expect(result.files.map((file) => [file.name, JSON.parse(file.json).length])).toEqual([
      ["dusk-layouts-2026-12-28-1of3.json", 100],
      ["dusk-layouts-2026-12-28-2of3.json", 100],
      ["dusk-layouts-2026-12-28-3of3.json", 1],
    ]);
    expect(JSON.parse(result.files[0].json)[0].label).toHaveLength(80);
  });
});
