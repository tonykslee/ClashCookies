import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CUSTOM_ID_FEATURES, customIdFeature, customIdMatches, UNMANAGED_CUSTOM_IDS } from "../src/services/platformPolicy/customIdFeatures";
import { FEATURES } from "../src/services/platformPolicy/featureCatalog";

/** Literals in `setCustomId`, `customId:`, id constants and id templates, up to the first interpolation. */
const PATTERNS = [
  /(?:setCustomId\(\s*|custom_?[iI]d:\s*)[`"']([^`"'$]*)/g,
  /\b(?:const|let)\s+\w*(?:PREFIX|CUSTOM_ID|[Pp]refix|[Cc]ustomId\w*)\w*\s*=\s*[`"']([^`"'$]*)/g,
  /\breturn\s+`([a-z][a-z0-9_-]*:(?:[a-z0-9_-]+:)*)\$\{/g,
];
/** What a custom id can look like. */
const SHAPE = /^[a-z][a-z0-9]*(?:[-:][a-z0-9]*)*$/;
/** Matched by a pattern, but a stored key and never a control. */
const KEYS = [/_/, /\|/];

/** Text inputs inside a form, and option values: never the id of an interaction. */
const FIELDS = new Set([
  "amount", "base", "body", "category", "channel", "days", "image", "kind", "note", "ping", "reason", "reasons", "roles",
  "send", "tag", "title", "until", "value", "weight",
]);

function sources(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return entry.name === "owner-console" || entry.name === "generated" ? [] : sources(path);
    return entry.name.endsWith(".ts") ? [path] : [];
  });
}

function createdCustomIds(): Map<string, string> {
  const found = new Map<string, string>();
  for (const path of sources(join(__dirname, "..", "src"))) {
    const source = readFileSync(path, "utf8");
    if (!/setCustomId|customId|custom_id/.test(source)) continue;
    for (const pattern of PATTERNS) {
      for (const [, literal] of source.matchAll(pattern)) {
        if (SHAPE.test(literal) && !FIELDS.has(literal) && !KEYS.some((key) => key.test(literal))) found.set(literal, path);
      }
    }
  }
  return found;
}

const entries = [...CUSTOM_ID_FEATURES.map(([prefix]) => prefix), ...Object.keys(UNMANAGED_CUSTOM_IDS)];
/** A literal is covered when an entry would match an id that starts with it. */
const covered = (literal: string) =>
  entries.some((prefix) => customIdMatches(literal, prefix) || `${literal}:` === prefix);

describe("custom ids and features", () => {
  it("decides every custom id the source creates: mapped to a feature, or listed with why not", () => {
    const found = createdCustomIds();
    expect(found.size).toBeGreaterThan(80);
    const undecided = [...found].filter(([literal]) => !covered(literal)).map(([literal, path]) => `${literal} (${path})`);
    expect(undecided).toEqual([]);
  });

  it("maps only to catalog features, and lists nothing both ways", () => {
    for (const [prefix, feature] of CUSTOM_ID_FEATURES) {
      expect(FEATURES).toHaveProperty(feature);
      expect(UNMANAGED_CUSTOM_IDS).not.toHaveProperty(prefix);
    }
  });

  it.each([
    ["help-prev:1", "help"], ["ticket:close:abc", "ticket"], ["fwa-match-select:1", "farm-war"], ["warplan-edit:1", "farm-war"],
    ["compo-refresh:1", "compo"], ["base-contest:pub:1", "base-contest"], ["roster-hub:1", "roster"], ["cwl-season:1", "roster"],
    ["remindme:remove:select:1", "remindme"], ["tracked-clan-list:summary:1", "clan"], ["acct:page:1", "personal-account"],
    ["fwa-dashboard-status", null], ["reminders:save:1", null], ["sync-leaders:1", null],
  ])("%s belongs to %s", (customId, feature) => {
    expect(customIdFeature(customId)).toBe(feature);
  });
});
