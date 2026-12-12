import { describe, expect, it } from "vitest";
import { Commands } from "../src/Commands";

type Node = {
  name?: unknown;
  description?: unknown;
  options?: Node[];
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
  for (const choice of node.choices ?? []) {
    const choiceName = String(choice.name ?? "");
    if (choiceName.length < 1 || choiceName.length > 100) out.push(`${path}: choice name length ${choiceName.length}`);
    if (typeof choice.value === "string" && (choice.value.length < 1 || choice.value.length > 100)) {
      out.push(`${path}: choice value length ${choice.value.length}`);
    }
  }
  for (const child of node.options ?? []) collectViolations(child, `${path}/${String(child.name)}`, out);
}

describe("slash command registration payload", () => {
  it("keeps every registered command, option and choice within Discord's length limits", () => {
    const violations: string[] = [];
    for (const command of Commands as unknown as Node[]) {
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
});
