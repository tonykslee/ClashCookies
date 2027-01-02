import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { Commands } from "../src/Commands";
import { getHelpCommandDetails } from "../src/services/CommandDocumentation";
import { buildCommandsResponse } from "../src/services/api/commandsResource";

const outputPath = resolve(__dirname, "../ops/commands/catalog.json");
const PUBLIC_ROOTS = new Set([
  "account", "accounts", "announce", "autorole", "base-contest", "cc", "clan", "clan-health", "compo",
  "cwl", "defer", "dusk", "duskit", "emoji", "fillers", "find-clan", "fwa", "help", "inactive",
  "lastseen", "layout", "layout-admin", "level", "link", "notify", "potion", "raids", "recruitment", "remaining", "remindme",
  "repwork", "roster", "say", "shop", "sync", "ticket", "todo", "transfer-hub", "unlinked", "war", "warplan", "weight-lab-link",
]);
const HIDDEN_ROOTS = new Set([
  "ban", "bot", "bot-logs", "copy-channel", "dump", "dusk-admin", "example", "force", "kick-list",
  "developer", "permission", "reminders", "role-users", "sheet", "telemetry", "transfer-control",
]);
const HIDDEN_COMMAND_REFERENCE = /(?:^|[^a-z0-9_-])\/(?:ban|bot|bot-logs|copy-channel|developer|dump|dusk-admin|example|force|kick-list|permission|release-notes|reminders|role-users|sheet|telemetry|transfer-control)\b/i;
const SENSITIVE_EXAMPLE = /(?:discord(?:app)?\.com\/api\/webhooks\/\d+\/|mfa\.[A-Za-z0-9_-]{20,})/i;
const CAPABILITY_NOTES: Record<string, string> = {
  account: "Private by default · disabled unless DUSK_ACCOUNT_PROFILE_ENABLED is enabled; works as a personal app; public lookup contains game data only.",
  "base-contest": "Pilot only · enabled only for explicitly configured test servers; Administrator access does not bypass this gate.",
  dusk: "Administrator setup · earning, market purchases, and clan transfers depend on separate runtime gates and server setup.",
  duskit: "Member economy portal · enrolls on deliberate use in an enabled guild; earning and purchases keep their own gates.",
  level: "Private, guild-local progress · disabled by default; privacy and required message-filter gates still block activity until verified.",
  "transfer-hub": "Voluntary member workflow · requires economy enrollment and the separate Transfer Hub activation gate.",
  fwa: "FWA workflow · requires applicable tracked-clan configuration and FWA Leader or Administrator access by default.",
  ticket: "Pilot only · native ticket opening requires operator enablement; setup commands remain available while opening is off.",
  autorole: "Server configuration · requires Administrator or FWA Leader access and the bot's Discord role permissions.",
  clan: "Server configuration · tracked-clan settings and destinations vary by guild; Administrator or FWA Leader by default.",
  "layout-admin": "Staff configuration · Administrator by default; shared FWA layouts change only from the home server.",
  notify: "Staff workflow · event notices require tracked-clan and destination-channel setup.",
  roster: "Staff workflow · roster operations require a configured roster and the command's role access.",
  shop: "Server shop · buying requires Duskits enrollment; managing items and orders requires Administrator.",
  sync: "FWA workflow · tracked-clan settings and FWA Leader access are required by default.",
  warplan: "Staff configuration · changes clan war-plan settings and is Administrator-only by default.",
  "weight-lab-link": "Optional Weight Lab reward linkage · private Discord confirmation and verified player ownership required; reward processing is separately gated.",
};

function assertRootPolicy(registeredRoots: Set<string>): void {
  const classified = new Set([...PUBLIC_ROOTS, ...HIDDEN_ROOTS]);
  const unclassified = [...registeredRoots].filter((root) => !classified.has(root));
  const stale = [...classified].filter((root) => !registeredRoots.has(root));
  if (unclassified.length || stale.length) {
    throw new Error(`Review command root policy. Unclassified: ${unclassified.sort().join(", ") || "none"}. Stale: ${stale.sort().join(", ") || "none"}.`);
  }
}

function publicText(value: string): string {
  return value.replace(/#[A-Z0-9]{5,}/g, "<clan-tag>").replace(/\b\d{17,20}\b/g, "<discord-id>");
}

function publicCopy(lines: string[]): string[] {
  return lines
    .filter((line) => !HIDDEN_COMMAND_REFERENCE.test(line) && !SENSITIVE_EXAMPLE.test(line))
    .map(publicText);
}

export async function generateCommandLibrary(): Promise<string> {
  const response = await buildCommandsResponse(Commands);
  const registeredRoots = new Set(response.categories.flatMap((category) => category.commands.map((command) => command.command)));
  assertRootPolicy(registeredRoots);
  const categories = response.categories.map((category) => ({
    ...category,
    commands: category.commands
      .filter((command) => PUBLIC_ROOTS.has(command.command))
      .map((command) => ({
        ...command,
        description: publicText(command.description),
        usage: publicText(command.usage),
        details: publicCopy(getHelpCommandDetails(command.command)),
        examples: publicCopy(command.examples),
        options: command.options.map((option) => ({
          ...option,
          description: publicText(option.description),
          ...(option.choices ? { choices: option.choices.map(publicText) } : {}),
        })),
        audienceLabel: command.defaultAudience === "fwa_leader"
          ? "FWA Leader"
          : command.defaultAudience === "ticket_staff"
            ? "Ticket staff"
            : command.defaultAudience === "administrator"
              ? "Administrator"
              : command.defaultAudience === "unknown"
                ? "Unverified access"
                : "Member",
        ...(CAPABILITY_NOTES[command.command] ? { capabilityNote: CAPABILITY_NOTES[command.command] } : {}),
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
