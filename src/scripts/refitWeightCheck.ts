/**
 * Manual, read-only: proposes a new verified-weight line from saved Weight Lab history and prints aggregate results.
 * Review the output, then change `WEIGHT_CHECK_MODEL` in a pull request only when `accepted` is true.
 */
import { prisma } from "../prisma";
import { isWeightLabEnabled } from "../services/web/WeightLabWebServer";
import { loadRefitPairs, proposeRefit } from "../services/weightLabRefit";

async function main(): Promise<void> {
  if (!isWeightLabEnabled(process.env)) throw new Error("Weight Lab is off (DUSK_WEIGHT_LAB_ENABLED).");
  // Members who objected to their history being used, comma-separated Discord user IDs.
  const excluded = String(process.env.DUSK_WEIGHT_LAB_TRAINING_EXCLUDE ?? "").split(",").map((id) => id.trim()).filter(Boolean);
  process.stdout.write(`${JSON.stringify(proposeRefit(await loadRefitPairs(excluded)), null, 2)}\n`);
}

main()
  .catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
