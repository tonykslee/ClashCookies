import {
  readTransferHoldState,
  releaseTransferHold,
  setTransferHold,
  TRANSFER_HOLD_STEPS,
  type TransferHoldStep,
} from "../services/TransferHold";
import { prisma } from "../prisma";
import { transferHubService } from "../services/TransferHubService";

const USAGE = [
  "dusk-transfer pair-check --guild <server id> --clans <#TAG,#TAG>",
  "dusk-transfer hold-status",
  "dusk-transfer hold --step <offers|acceptance|payout|all> --actor <name> --reason <text> --confirm",
  "dusk-transfer release --step <offers|acceptance|payout|all> --actor <name> --reason <text> --confirm",
].join("\n");

export type DuskTransferArgs =
  | { command: "hold-status" }
  | { command: "pair-check"; guildId: string; clanTags: string[] }
  | { command: "hold" | "release"; steps: TransferHoldStep[]; actor: string; reason: string };

/** Purpose: accept only the exact flags, so a mistyped command changes nothing. */
export function parseDuskTransferArgs(argv: readonly string[]): DuskTransferArgs {
  const [command = "", ...rest] = argv;
  if (command === "hold-status" && !rest.length) return { command };
  if (command === "pair-check") {
    const [guildFlag, guildId, clansFlag, clans, ...extra] = rest;
    const clanTags = String(clans ?? "").split(",").map((tag) => tag.trim()).filter(Boolean);
    if (guildFlag !== "--guild" || !guildId || clansFlag !== "--clans" || clanTags.length < 2 || extra.length) {
      throw new Error(USAGE);
    }
    return { command, guildId, clanTags };
  }
  if (command !== "hold" && command !== "release") throw new Error(USAGE);
  const values = new Map<string, string>();
  let confirmed = false;
  for (let index = 0; index < rest.length; index += 1) {
    const token = rest[index]!;
    if (token === "--confirm") {
      confirmed = true;
      continue;
    }
    const value = rest[index + 1];
    if (!["--step", "--actor", "--reason"].includes(token) || values.has(token) || !value || value.startsWith("--")) {
      throw new Error(USAGE);
    }
    values.set(token, value);
    index += 1;
  }
  const step = values.get("--step");
  const steps = step === "all" ? [...TRANSFER_HOLD_STEPS] : TRANSFER_HOLD_STEPS.filter((known) => known === step);
  const actor = values.get("--actor")?.trim();
  const reason = values.get("--reason")?.trim();
  if (!confirmed || !steps.length || !actor || !reason) throw new Error(USAGE);
  return { command, steps, actor, reason };
}

async function main(): Promise<void> {
  const args = parseDuskTransferArgs(process.argv.slice(2));
  if (args.command === "pair-check") {
    // Private operator output (player tags): do not post it to a public channel.
    console.log(JSON.stringify(await transferHubService.surveyQualifyingPairs(args.guildId, args.clanTags), null, 2));
    return;
  }
  if (args.command !== "hold-status") {
    const change = args.command === "hold" ? setTransferHold : releaseTransferHold;
    for (const step of args.steps) await change(step, args);
  }
  console.log(JSON.stringify({ held: await readTransferHoldState() }, null, 2));
}

if (process.argv[1]?.match(/duskTransfer\.(?:ts|js)$/)) {
  main()
    .catch((error: unknown) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    })
    .finally(async () => {
      await prisma.$disconnect();
    });
}
