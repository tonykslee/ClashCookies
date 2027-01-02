import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Every place that reads the server clan list, and what it does about a held clan (`GuildClanHold`). A new read
 * fails here until it has an answer: per-clan work must skip a held clan.
 */
const DECIDED: Record<string, { reads: number; held: string }> = {
  "commands/GuildClan.ts": { reads: 3, held: "neutral private message; still listed and removable" },
  "commands/Roster.ts": { reads: 3, held: "no roster is linked to it; the picker still lists it and names still show" },
  "services/GuildClanHold.ts": { reads: 1, held: "decides holds" },
  "services/GuildClanService.ts": { reads: 3, held: "owns the list: listing, type change and the per-server limit include it" },
  "services/GuildClanWarEvidenceService.ts": { reads: 1, held: "skipped" },
  "services/GuildClanWarOverlay.ts": { reads: 1, held: "skipped" },
  "services/GuildSetupService.ts": { reads: 7, held: "counts toward limits; its saved choices are kept" },
  "services/GuildWarRewardService.ts": { reads: 1, held: "pays nothing" },
  "services/DuskMarketEligibilityService.ts": { reads: 1, held: "only says which rule set a member's accounts fall under" },
  "services/RaidFinalCaptureService.ts": { reads: 1, held: "skipped" },
  "services/duskRewards/sponsorshipEvidence.ts": { reads: 1, held: "not offered for sponsorship" },
  "services/RosterService.ts": { reads: 1, held: "name of an existing roster's clan only" },
  "services/fwa-feeds/LinkedClanHealthService.ts": { reads: 1, held: "skipped: no war log read and no lineup" },
  "services/platformPolicy/PlatformOverviewReader.ts": { reads: 1, held: "owner console: lists every linked clan with its check state, held ones included; reads only" },
  "services/platformPolicy/PlatformPolicyStore.ts": { reads: 2, held: "owner console: shows holds and checks a decision's clan" },
};

const READS = [
  /\bguildClan\.(?:find\w+|count|aggregate|groupBy)\(/g,
  /\bguildClan(?:s|Service)\.list\(/g,
  /\b(?:FROM|JOIN|UPDATE)\s+"GuildClan"/g,
];

const source = join(__dirname, "..", "src");
function sources(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return entry.name === "generated" ? [] : sources(path);
    return entry.name.endsWith(".ts") ? [path] : [];
  });
}

describe("readers of the server clan list", () => {
  it("each have a decision about held clans", () => {
    const found: Record<string, number> = {};
    for (const path of sources(source)) {
      const text = readFileSync(path, "utf8");
      const reads = READS.reduce((sum, pattern) => sum + (text.match(pattern)?.length ?? 0), 0);
      if (reads) found[relative(source, path).replace(/\\/g, "/")] = reads;
    }
    expect(found).toEqual(Object.fromEntries(Object.entries(DECIDED).map(([file, { reads }]) => [file, reads])));
  });
});
