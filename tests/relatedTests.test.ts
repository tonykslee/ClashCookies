import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const { selectTests } = require("../scripts/related-tests.cjs");

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const PROJECT = {
  "tsconfig.json": JSON.stringify({ compilerOptions: { moduleResolution: "node" }, include: ["src"] }),
  "src/service.ts": "export const value = 1;",
  "src/command.ts": 'import { value } from "./service"; export const run = value;',
  "src/other.ts": "export const other = 1;",
  "tests/direct.test.ts": 'import "../src/service";',
  "tests/transitive.test.ts": 'import "../src/command";',
  "tests/unrelated.test.ts": 'import "../src/other";',
};

/** Selects against a throwaway project, so module resolution runs for real on this platform. */
function select(changed: string[], extra: Record<string, string> = {}) {
  const root = mkdtempSync(join(tmpdir(), "related-tests-"));
  roots.push(root);
  const files = { ...PROJECT, ...extra };
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), content);
  }
  const tests = Object.keys(files).filter((file) => file.endsWith(".test.ts"));
  return selectTests({ root, changed, tests });
}

describe("related test selection", () => {
  it("selects direct and transitive consumers and leaves unrelated tests out", () => {
    const result = select(["src/service.ts"]);
    expect(result.full).toBe(false);
    expect(result.selected).toEqual(["tests/direct.test.ts", "tests/transitive.test.ts"]);
    expect(result.total).toBe(3);
  });

  it("follows re-exports, require, dynamic import and importActual", () => {
    const result = select(["src/service.ts"], {
      "tests/helpers/reexport.ts": 'export * from "../../src/service";',
      "tests/reexport.test.ts": 'import "./helpers/reexport";',
      "tests/require.test.ts": 'require("../src/service");',
      "tests/dynamic.test.ts": 'const load = () => import("../src/service");',
      "tests/actual.test.ts": 'vi.importActual("../src/service");',
    });
    expect(result.consumers).toEqual(expect.arrayContaining([
      "tests/reexport.test.ts", "tests/require.test.ts", "tests/dynamic.test.ts", "tests/actual.test.ts",
    ]));
  });

  it.each([
    ["an unresolved import", 'import "../src/missing";', "unresolved import"],
    ["a computed import", "const load = (name: string) => import(name);", "dynamic module reference"],
    ["a computed importActual", "const load = (name: string) => vi.importActual(name);", "dynamic module reference"],
    ["a source file read by path", 'import { readFileSync } from "fs"; readFileSync("src/service.ts");', "reads source files"],
    ["a spawned process", 'import { execFileSync } from "node:child_process";', "spawns processes"],
  ])("keeps a test with %s in the selection", (_name, source, reason) => {
    const result = select(["src/service.ts"], { "tests/blind.test.ts": source });
    expect(result.selected).toContain("tests/blind.test.ts");
    expect(result.selected).not.toContain("tests/unrelated.test.ts");
    expect(result.unverifiable).toEqual([{ test: "tests/blind.test.ts", reason: expect.stringContaining(reason) }]);
  });

  it("does not keep a test that reads only its own temporary files", () => {
    const result = select(["src/service.ts"], {
      "tests/temp.test.ts": 'import { readFileSync } from "fs"; readFileSync("out.json");',
    });
    expect(result.selected).not.toContain("tests/temp.test.ts");
  });

  it.each([
    ["no changes", [], "no changed files"],
    ["a non-TypeScript file", ["docs/commands.md"], "is not TypeScript"],
    ["a configuration file", ["package.json"], "is not TypeScript"],
    ["a deleted or misspelled file", ["src/gone.ts"], "does not exist"],
    ["a source file no test imports", ["src/orphan.ts"], "no test imports src/orphan.ts"],
    ["a file every test loads", ["tests/helpers/guard.ts"], "loaded for every test file"],
  ])("runs everything for %s", (_name, changed, reason) => {
    const result = select(changed, {
      "src/orphan.ts": "export {};",
      "tests/setup/databaseGuard.ts": 'import "../helpers/guard";',
      "tests/helpers/guard.ts": "export {};",
    });
    expect(result.full).toBe(true);
    expect(result.reasons.join()).toContain(reason);
    expect(result.selected).toHaveLength(3);
  });

  it("runs everything when one of several changes is uncertain", () => {
    expect(select(["src/service.ts", "docs/commands.md"]).full).toBe(true);
  });

  it("selects both account consumers that direct-importer selection missed (TB6)", () => {
    const { execFileSync } = require("node:child_process");
    const tests = execFileSync("git", ["ls-files", "tests/*.test.ts", "src/*.test.ts"], { encoding: "utf8" })
      .split(/\r?\n/)
      .filter(Boolean);
    const result = selectTests({
      tests,
      changed: [
        "src/commands/Accounts.ts",
        "src/services/AccountDisplayService.ts",
        "src/services/AccountRowsService.ts",
      ],
    });
    expect(result.full).toBe(false);
    expect(result.consumers).toEqual(expect.arrayContaining([
      "tests/fillers.command.test.ts", "tests/duskApi.memberContext.test.ts",
    ]));
    expect(result.selected.length).toBeLessThan(result.total / 2);
  }, 60_000);
});
