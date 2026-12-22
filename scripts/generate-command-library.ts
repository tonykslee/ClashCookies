import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { Commands } from "../src/Commands";
import { getHelpCommandDetails } from "../src/services/CommandDocumentation";
import { buildCommandsResponse } from "../src/services/api/commandsResource";

const outputPath = resolve(__dirname, "../ops/commands/catalog.json");
const INTERNAL_ROOTS = new Set(["dusk-admin", "dump", "copy-channel"]);

export async function generateCommandLibrary(): Promise<string> {
  const response = await buildCommandsResponse(Commands);
  const categories = response.categories.map((category) => ({
    ...category,
    commands: category.commands
      .filter((command) => !INTERNAL_ROOTS.has(command.command))
      .map((command) => ({
        ...command,
        details: getHelpCommandDetails(command.command),
        ...(command.command === "ticket"
          ? { status: "Ticket opening and panels require operator enablement; setup commands remain available" }
          : {}),
        audiences: command.defaultAudience === "administrator"
          ? ["admin"]
          : command.defaultAudience === "fwa_leader"
            ? ["leader", "admin"]
            : command.defaultAudience === "ticket_staff"
              ? ["rep", "admin"]
              : command.defaultAudience === "everyone"
                ? ["member", "leader", "rep", "admin"]
                : ["admin"],
      })),
  })).filter((category) => category.commands.length > 0);
  return `${JSON.stringify({
    generatedFrom: "src/Commands.ts + src/services/CommandDocumentation.ts + src/services/api/commandsResource.ts",
    sourceLocale: "en",
    excludedRoots: [...INTERNAL_ROOTS].sort(),
    categories,
  }, null, 2)}\n`;
}

async function main(): Promise<void> {
  const generated = await generateCommandLibrary();
  if (process.argv.includes("--check")) {
    const current = readFileSync(outputPath, "utf8");
    if (current !== generated) throw new Error("Command library snapshot is stale; regenerate it.");
    return;
  }
  writeFileSync(outputPath, generated);
}

if (require.main === module) void main();
