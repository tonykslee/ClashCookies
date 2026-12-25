import {
  getDuskMarketPurchaseControl,
  setDuskMarketPurchaseControl,
  type DuskMarketPurchaseMode,
} from "../services/DuskMarketPurchaseControl";
import { prisma } from "../prisma";

const USAGE = [
  "dusk-market-control status --guild <server id>",
  "dusk-market-control open --guild <server id> --actor <name> --reason <text> --confirm",
  "dusk-market-control hold --guild <server id> --actor <name> --reason <text> --confirm",
].join("\n");

export type DuskMarketControlArgs =
  | { command: "status"; guildId: string }
  | { command: "open" | "hold"; guildId: string; actor: string; reason: string };

/** Purpose: parse exact operator arguments; state changes require explicit confirmation and audit context. */
export function parseDuskMarketControlArgs(argv: readonly string[]): DuskMarketControlArgs {
  const [command, ...rest] = argv;
  if (command !== "status" && command !== "open" && command !== "hold") throw new Error(USAGE);
  const values = new Map<string, string>();
  let confirmed = false;
  for (let index = 0; index < rest.length; index += 1) {
    const flag = rest[index]!;
    if (flag === "--confirm") {
      if (confirmed) throw new Error(USAGE);
      confirmed = true;
      continue;
    }
    const value = rest[index + 1];
    if (!["--guild", "--actor", "--reason"].includes(flag) || values.has(flag) || !value || value.startsWith("--")) {
      throw new Error(USAGE);
    }
    values.set(flag, value);
    index += 1;
  }
  const guildId = values.get("--guild")?.trim();
  if (!guildId) throw new Error(USAGE);
  if (command === "status") {
    if (values.size !== 1 || confirmed) throw new Error(USAGE);
    return { command, guildId };
  }
  const actor = values.get("--actor")?.trim();
  const reason = values.get("--reason")?.trim();
  if (!confirmed || values.size !== 3 || !actor || !reason) throw new Error(USAGE);
  return { command, guildId, actor, reason };
}

/** Purpose: execute one owner-operated status or mode change and print only its guild-scoped state. */
export async function runDuskMarketControl(args: DuskMarketControlArgs): Promise<DuskMarketPurchaseMode | "closed" | "uncontrolled" | "unavailable"> {
  if (args.command !== "status") {
    await setDuskMarketPurchaseControl(args.guildId, args.command === "hold" ? "held" : "open", args);
  }
  return getDuskMarketPurchaseControl(args.guildId);
}

async function main(): Promise<void> {
  const result = await runDuskMarketControl(parseDuskMarketControlArgs(process.argv.slice(2)));
  console.log(JSON.stringify({ purchaseControl: result }, null, 2));
  if (result === "unavailable") process.exitCode = 1;
}

if (process.argv[1]?.match(/duskMarketControl\.(?:ts|js)$/)) {
  main()
    .catch((error: unknown) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    })
    .finally(async () => prisma.$disconnect());
}
