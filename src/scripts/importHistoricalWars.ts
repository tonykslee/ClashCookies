import { readFileSync } from "node:fs";
import { join } from "node:path";
import { prisma } from "../prisma";
import { HistoricalWarImportService, parseImportInput } from "../services/HistoricalWarImportService";
import { isMirrorPollingMode } from "../services/PollingModeService";

// Usage: node dist/scripts/importHistoricalWars.js --pages <directory> [--apply] < input.json
// Plan mode (the default) only reads. The input and saved pages are private operator data and
// are never committed. Input:
//   { "guildId": "...", "wars": [ { "chocolateClashWarId": 1, "pageFile": "1.html",
//     "clanTag": "#...", "opponentTag": "#...", "syncNumber": 1, "matchType": "FWA",
//     "expectedOutcome": "WIN", "acceptedMissingAttacks": 0, "planFingerprint": null,
//     "acceptBattleDaySnapshot": false,
//     "warLog": { "endTime": "20260101T120000.000Z", "teamSize": 50, "result": "win",
//       "clan": { "stars": 0, "destructionPercentage": 0, "attacks": 0 },
//       "opponent": { "tag": "#...", "stars": 0, "destructionPercentage": 0 } } } ] }
// Apply needs each war's planFingerprint copied from the reviewed plan output.
// Each war commits separately. After a "failed" result or a lost connection, rerun plan mode:
// it reports already_imported, ready, or the reason that war is blocked.

/** Purpose: keep apply opt-in, require the page directory and reject unknown arguments. */
export function parseImportHistoricalWarsArgs(argv: string[]): { apply: boolean; pages: string } {
  let apply = false;
  let pages = "";
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === "--apply") apply = true;
    else if (argv[index] === "--pages") pages = argv[++index] ?? "";
    else throw new Error(`Unknown argument: ${argv[index]}`);
  }
  if (!pages) throw new Error("--pages <directory> is required.");
  return { apply, pages };
}

async function main(): Promise<void> {
  const { apply, pages } = parseImportHistoricalWarsArgs(process.argv.slice(2));
  if (apply && isMirrorPollingMode(process.env)) {
    throw new Error("Apply is refused on a mirror runtime.");
  }
  const input = parseImportInput(JSON.parse(readFileSync(0, "utf8")), (file) =>
    readFileSync(join(pages, file), "utf8"),
  );
  const results = await new HistoricalWarImportService(prisma).run(input, { apply });
  const totals: Record<string, number> = {};
  for (const result of results) {
    totals[result.status] = (totals[result.status] ?? 0) + 1;
    console.log(JSON.stringify({ event: "historical_war_import", ...result }));
  }
  console.log(
    JSON.stringify({
      event: "historical_war_import_summary",
      mode: apply ? "apply" : "plan",
      totals,
    }),
  );
  if (results.some((result) => result.status === "failed")) process.exitCode = 1;
}

if (require.main === module) {
  main()
    .catch((error) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    })
    .finally(async () => {
      await prisma.$disconnect();
    });
}
