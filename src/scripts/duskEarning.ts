import {
  changeDuskEarningControl,
  readDuskEarningControlStatus,
  type DuskEarningControlStatus,
} from "../services/DuskEarningRuntimeControl";
import { prisma } from "../prisma";

const USAGE = [
  "dusk-earning status --guild <server id>",
  "dusk-earning activate --guild <server id> --actor <name> --reason <text> --confirm",
  "dusk-earning hold --guild <server id> --actor <name> --reason <text> --confirm",
  "dusk-earning resume --guild <server id> --actor <name> --reason <text> --confirm",
].join("\n");

export type DuskEarningArgs =
  | { command: "status"; guildId: string }
  | { command: "activate" | "hold" | "resume"; guildId: string; actor: string; reason: string };

/** Purpose: accept only documented operator arguments, with confirmation and attribution for every state change. */
export function parseDuskEarningArgs(argv: readonly string[]): DuskEarningArgs {
  const [command = "", ...rest] = argv;
  if (command === "status") {
    if (rest.length !== 2 || rest[0] !== "--guild" || !rest[1] || rest[1].startsWith("--")) throw new Error(USAGE);
    return { command, guildId: rest[1] };
  }
  if (command !== "activate" && command !== "hold" && command !== "resume") throw new Error(USAGE);
  const values = new Map<string, string>();
  let confirmed = false;
  for (let index = 0; index < rest.length; index += 1) {
    const token = rest[index]!;
    if (token === "--confirm") {
      if (confirmed) throw new Error(USAGE);
      confirmed = true;
      continue;
    }
    const value = rest[index + 1];
    if (!["--guild", "--actor", "--reason"].includes(token) || values.has(token) || !value || value.startsWith("--")) {
      throw new Error(USAGE);
    }
    values.set(token, value);
    index += 1;
  }
  const guildId = values.get("--guild")?.trim();
  const actor = values.get("--actor")?.trim();
  const reason = values.get("--reason")?.trim();
  if (!confirmed || !guildId || !actor || !reason || values.size !== 3) throw new Error(USAGE);
  return { command, guildId, actor, reason };
}

/** Purpose: operator command entry point; runtime service enforces production, primary-guild and deployment allowlists. */
export async function runDuskEarningCommand(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  at = new Date(),
): Promise<DuskEarningControlStatus> {
  const args = parseDuskEarningArgs(argv);
  if (args.command === "status") return readDuskEarningControlStatus(args.guildId, env, at);
  return changeDuskEarningControl({
    action: args.command,
    guildId: args.guildId,
    actor: args.actor,
    reason: args.reason,
    env,
    at,
  });
}

async function main(): Promise<void> {
  const result = await runDuskEarningCommand(process.argv.slice(2));
  console.log(JSON.stringify(result, null, 2));
}

if (process.argv[1]?.match(/duskEarning\.(?:ts|js)$/)) {
  main()
    .catch((error: unknown) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    })
    .finally(async () => {
      await prisma.$disconnect();
    });
}
