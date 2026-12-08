import { readFileSync } from "node:fs";
import { prisma } from "../prisma";
import { isMirrorPollingMode } from "../services/PollingModeService";
import {
  parseRecoveryInput,
  UnarchivedWarRecoveryService,
  type RecoveryDb,
} from "../services/UnarchivedWarRecoveryService";

// Usage: node dist/scripts/recoverUnarchivedWars.js [--apply] < input.json
// Plan mode (the default) only reads. The input is private operator data and is never committed.
// Apply needs each war's planFingerprint copied from the reviewed plan output, which also prints
// the metadata it covers. Keep that output private.
// Each war commits separately. After a "failed" result or a lost connection, rerun plan mode:
// it reports already_recovered, ready, or the exact disagreement for that war.

/** Purpose: keep apply opt-in and reject unknown arguments. */
export function parseRecoverUnarchivedWarsArgs(argv: string[]): { apply: boolean } {
  const unknown = argv.filter((token) => token !== "--apply");
  if (unknown.length > 0) throw new Error(`Unknown argument: ${unknown[0]}`);
  return { apply: argv.includes("--apply") };
}

async function main(): Promise<void> {
  const { apply } = parseRecoverUnarchivedWarsArgs(process.argv.slice(2));
  if (apply && isMirrorPollingMode(process.env)) {
    throw new Error("Apply is refused on a mirror runtime.");
  }
  const input = parseRecoveryInput(JSON.parse(readFileSync(0, "utf8")));
  const results = await new UnarchivedWarRecoveryService(prisma as unknown as RecoveryDb).run(
    input,
    { apply },
  );
  const totals: Record<string, number> = {};
  for (const result of results) {
    totals[result.status] = (totals[result.status] ?? 0) + 1;
    console.log(JSON.stringify({ event: "unarchived_war_recovery", ...result }));
  }
  console.log(
    JSON.stringify({
      event: "unarchived_war_recovery_summary",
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
