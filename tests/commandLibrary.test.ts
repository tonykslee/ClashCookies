import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { generateCommandLibrary } from "../scripts/generate-command-library";

const root = resolve(__dirname, "..");
const catalogPath = resolve(root, "ops/commands/catalog.json");
const catalog = JSON.parse(readFileSync(catalogPath, "utf8")) as {
  excludedRoots: string[];
  categories: Array<{ name: string; commands: Array<{
    name: string; command: string; usage: string; examples: string[]; status: string;
    details: string[]; audiences: string[]; options: Array<{ name: string; required: boolean; type: string }>;
  }> }>;
};

const slug = (value: string): string => value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

describe("static command library", () => {
  it("matches the registry and shared command documentation generator", async () => {
    expect(await generateCommandLibrary()).toBe(`${JSON.stringify(JSON.parse(readFileSync(catalogPath, "utf8")), null, 2)}\n`);
  });

  it("keeps only documented public command roots and the current example fixtures", () => {
    const all = catalog.categories.flatMap((category) => category.commands);
    expect(catalog.excludedRoots).toEqual(["copy-channel", "dump", "dusk-admin"]);
    expect(all.some((command) => command.command === "dusk-admin" || command.command === "dump" || command.command === "copy-channel")).toBe(false);
    expect(all.filter((command) => command.command === "example").flatMap((command) => command.examples)).toEqual([
      "/example ref:linklist-01", "/example ref:linklist-02", "/example ref:linklist-03",
    ]);
    expect(all.filter((command) => command.command === "example").every((command) => command.audiences.join() === "admin")).toBe(true);
    expect(all.filter((command) => command.command === "ticket").every((command) => command.status.includes("operator enablement"))).toBe(true);
  });

  it("has unique stable anchors and complete command/option metadata", () => {
    const all = catalog.categories.flatMap((category) => category.commands.map((command) => ({ category, command })));
    const anchors = all.map(({ category, command }) => `${slug(command.name)}-${slug(category.name)}`);
    expect(new Set(anchors).size).toBe(anchors.length);
    expect(all.length).toBeGreaterThan(0);
    for (const { command } of all) {
      expect(command.name).toMatch(/^[-a-z0-9 ]+$/);
      expect(command.usage).toContain(`/${command.name}`);
      expect(Array.isArray(command.details)).toBe(true);
      expect(command.audiences.length).toBeGreaterThan(0);
      for (const option of command.options) {
        expect(option.name).toMatch(/^[a-z0-9_-]+$/);
        expect(typeof option.required).toBe("boolean");
        expect(option.type).not.toBe("");
      }
    }
  });

  it("does not bundle API output, screenshots, or likely private identifiers/secrets", () => {
    const serialized = readFileSync(catalogPath, "utf8");
    expect(serialized).not.toMatch(/(?:discord\.com\/channels\/\d{17,20}|<@!?\d{17,20}>)/i);
    expect(serialized).not.toMatch(/(?:discord(?:app)?\.com\/api\/webhooks\/\d+\/|mfa\.[A-Za-z0-9_-]{20,})/i);
    expect(serialized).not.toMatch(/data:image\//i);
    expect(readFileSync(resolve(root, "ops/commands/index.html"), "utf8")).toContain("https://duskhq.xyz/docs");
  });

  it("keeps the static route assets present and only displays explicitly curated fixture screenshots", () => {
    const directory = resolve(root, "ops/commands");
    for (const asset of ["index.html", "app.js", "styles.css", "catalog.json", "reviewed-screenshots.json", "favicon.svg"]) {
      expect(existsSync(resolve(directory, asset))).toBe(true);
    }
    const registry = JSON.parse(readFileSync(resolve(directory, "reviewed-screenshots.json"), "utf8")) as {
      screenshots: Array<{ ref: string; image: string; alt: string; caption: string; capturedAtCommit: string }>;
    };
    expect(registry.screenshots).toEqual([]);
    for (const screenshot of registry.screenshots) {
      expect(["linklist-01", "linklist-02", "linklist-03"]).toContain(screenshot.ref);
      expect(screenshot.image).toMatch(/^images\/[a-z0-9-]+\.(?:png|webp|jpg)$/);
      expect(existsSync(resolve(directory, screenshot.image))).toBe(true);
      expect(screenshot.alt.trim()).not.toBe("");
      expect(screenshot.caption.trim()).not.toBe("");
      expect(screenshot.capturedAtCommit).toMatch(/^[0-9a-f]{7,40}$/);
    }
  });
});
