import { existsSync, readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { generateCommandLibrary } from "../scripts/generate-command-library";

const root = resolve(__dirname, "..");
const catalogPath = resolve(root, "ops/commands/catalog.json");
const catalog = JSON.parse(readFileSync(catalogPath, "utf8")) as {
  categories: Array<{ name: string; commands: Array<{
    name: string; command: string; subcommand: string | null; usage: string; examples: string[]; audienceLabel: string; capabilityNote?: string;
    details: string[]; audiences: string[]; options: Array<{ name: string; required: boolean; type: string }>;
  }> }>;
};

const slug = (value: string): string => value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

describe("static command library", () => {
  it("matches the registry and shared command documentation generator", async () => {
    expect(await generateCommandLibrary()).toBe(`${JSON.stringify(JSON.parse(readFileSync(catalogPath, "utf8")), null, 2)}\n`);
  });

  it("keeps sensitive operational and owner-only commands out of the public catalog", () => {
    const all = catalog.categories.flatMap((category) => category.commands);
    const hiddenRoots = ["ban", "bot", "bot-logs", "copy-channel", "dump", "dusk-admin", "example", "force", "kick-list", "permission", "release-notes", "reminders", "role-users", "sheet", "telemetry"];
    expect(all.some((command) => hiddenRoots.includes(command.command))).toBe(false);
    const serialized = JSON.stringify(catalog);
    for (const name of hiddenRoots) expect(serialized).not.toMatch(new RegExp(`/${name}(?:\\s|\\b)`, "i"));
    expect(serialized).not.toContain("linklist-01");
    expect(all.find((command) => command.command === "base-contest")?.capabilityNote).toContain("Pilot only");
    expect(all.find((command) => command.command === "dusk")?.capabilityNote).toContain("Administrator setup");
    const duskSetup = all.find((command) => command.command === "dusk" && command.subcommand === "setup");
    expect(duskSetup).toMatchObject({ name: "dusk setup", audienceLabel: "Administrator", usage: "/dusk setup" });
    expect(duskSetup?.examples).toEqual(["/dusk setup"]);
    expect(JSON.stringify(duskSetup)).not.toContain("setup:true");
    expect(all.find((command) => command.command === "duskit")?.audienceLabel).toBe("Member");
    expect(all.find((command) => command.command === "ticket")?.capabilityNote).toContain("Pilot only");
    expect(all.find((command) => command.command === "fwa")?.audienceLabel).toBe("FWA Leader");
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
    expect(serialized).not.toMatch(/\b\d{17,20}\b|#[A-Z0-9]{5,}/);
    expect(serialized).not.toMatch(/(?:discord(?:app)?\.com\/api\/webhooks\/\d+\/|mfa\.[A-Za-z0-9_-]{20,})/i);
    expect(serialized).not.toMatch(/data:image\//i);
    expect(readFileSync(resolve(root, "ops/commands/index.html"), "utf8")).toContain("https://duskhq.xyz/docs");
  });

  it("keeps the static route assets present and only displays explicitly curated fixture screenshots", () => {
    const directory = resolve(root, "ops/commands");
    for (const asset of ["index.html", "app.js", "styles.css", "catalog.json", "reviewed-screenshots.json", "favicon.svg"]) {
      expect(existsSync(resolve(directory, asset))).toBe(true);
    }
    expect(readdirSync(directory)).not.toContain("README.md");
    const registry = JSON.parse(readFileSync(resolve(directory, "reviewed-screenshots.json"), "utf8")) as {
      screenshots: Array<{ ref: string; image: string; alt: string; caption: string; capturedAtCommit: string; reviewed: boolean; privacyReviewed: boolean }>;
    };
    expect(registry.screenshots).toEqual([]);
    for (const screenshot of registry.screenshots) {
      expect(["linklist-01", "linklist-02", "linklist-03"]).toContain(screenshot.ref);
      expect(screenshot.image).toMatch(/^images\/[a-z0-9-]+\.(?:png|webp|jpg)$/);
      expect(existsSync(resolve(directory, screenshot.image))).toBe(true);
      expect(screenshot.alt.trim()).not.toBe("");
      expect(screenshot.caption.trim()).not.toBe("");
      expect(screenshot.capturedAtCommit).toMatch(/^[0-9a-f]{7,40}$/);
      expect(screenshot.reviewed).toBe(true);
      expect(screenshot.privacyReviewed).toBe(true);
    }
    const html = readFileSync(resolve(directory, "index.html"), "utf8");
    const app = readFileSync(resolve(directory, "app.js"), "utf8");
    expect(html).toContain('class="captures" aria-labelledby="captures-title" hidden');
    expect(html).not.toContain("/example ref:");
    expect(app).not.toContain("/example ref:");
  });
});
