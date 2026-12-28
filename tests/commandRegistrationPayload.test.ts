import { describe, expect, it } from "vitest";
import { ApplicationCommandOptionType } from "discord.js";
import { Commands } from "../src/Commands";
import { injectVisibilityOptionsForTest } from "../src/listeners/ready";

type Node = {
  name?: unknown;
  description?: unknown;
  options?: Node[];
  required?: unknown;
  choices?: Array<{ name?: unknown; value?: unknown }>;
};

/** Purpose: collect every Discord registration-limit violation in one command tree. */
function collectViolations(node: Node, path: string, out: string[]): void {
  const name = String(node.name ?? "");
  const description = String(node.description ?? "");
  if (name.length < 1 || name.length > 32) out.push(`${path}: name length ${name.length} (1-32)`);
  if (description.length < 1 || description.length > 100) {
    out.push(`${path}: description length ${description.length} (1-100): "${description}"`);
  }
  if ((node.options?.length ?? 0) > 25) out.push(`${path}: ${node.options!.length} options (max 25)`);
  if ((node.choices?.length ?? 0) > 25) out.push(`${path}: ${node.choices!.length} choices (max 25)`);
  for (const choice of node.choices ?? []) {
    const choiceName = String(choice.name ?? "");
    if (choiceName.length < 1 || choiceName.length > 100) out.push(`${path}: choice name length ${choiceName.length}`);
    if (typeof choice.value === "string" && (choice.value.length < 1 || choice.value.length > 100)) {
      out.push(`${path}: choice value length ${choice.value.length}`);
    }
  }
  let sawOptional = false;
  for (const option of node.options ?? []) {
    if (option.required !== true) sawOptional = true;
    if (option.required === true && sawOptional) out.push(`${path}/${String(option.name)}: required option follows optional option`);
  }
  for (const child of node.options ?? []) collectViolations(child, `${path}/${String(child.name)}`, out);
}

describe("slash command registration payload", () => {
  it("keeps every registered command, option and choice within Discord's length limits", () => {
    const violations: string[] = [];
    // Startup registers this transformed payload, not the source command objects.
    const serializedStartupPayload = JSON.parse(JSON.stringify(
      Commands.map((command) => injectVisibilityOptionsForTest(command)),
    )) as Node[];
    for (const command of serializedStartupPayload) {
      collectViolations(command, `/${String(command.name)}`, violations);
    }
    expect(violations).toEqual([]);
  });

  it("keeps the clan-rep options within limits explicitly", () => {
    const clan = (Commands as unknown as Node[]).find((c) => c.name === "clan")!;
    const configure = clan.options!.find((o) => o.name === "configure")!;
    for (const optionName of ["clan-rep", "clear-clan-rep"]) {
      const option = configure.options!.find((o) => o.name === optionName)!;
      expect(option).toBeDefined();
      expect(String(option.description).length).toBeLessThanOrEqual(100);
    }
  });

  it("registers /dusk setup and /dusk admin as subcommands and keeps /duskit and /transfer-hub separate", () => {
    const names = new Set(Commands.map((command) => command.name));
    expect(names.has("duskit")).toBe(true);
    expect(names.has("transfer-hub")).toBe(true);
    expect(names.has("dusk")).toBe(true);
    const dusk = Commands.find((command) => command.name === "dusk")!;
    expect(dusk.options).toMatchObject([
      { name: "setup", type: ApplicationCommandOptionType.Subcommand },
      { name: "admin", type: ApplicationCommandOptionType.Subcommand },
    ]);
    expect(dusk.options?.map((option) => (option as { options?: unknown }).options)).toEqual([[], []]);
    expect(Commands.find((command) => command.name === "duskit")?.options).toEqual([]);
  });
});
