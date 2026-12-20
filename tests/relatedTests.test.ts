import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const { selectTests } = require("../scripts/related-tests.cjs");
const { databaseRequired } = require("../scripts/ci-test-selection.cjs");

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
function select(changed: string[], extra: Record<string, string> = {}, conservative = false, allowDocs = false) {
  const root = mkdtempSync(join(tmpdir(), "related-tests-"));
  roots.push(root);
  const files = { ...PROJECT, ...extra };
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), content);
  }
  const tests = Object.keys(files).filter((file) => file.endsWith(".test.ts"));
  return selectTests({ root, changed, tests, conservative, allowDocs });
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
    ["a source file read through an environment-variable path", 'import { readFileSync } from "fs"; readFileSync(process.env.CHANGED_SOURCE_PATH!);', "non-literal path"],
    ["a source file read through an environment-variable path with an element-access API", 'import * as fs from "node:fs"; fs["readFileSync"](process.env.CHANGED_SOURCE_PATH!);', "non-literal path"],
    ["a spawned process", 'import { execFileSync } from "node:child_process";', "spawns processes"],
  ])("reports a test with %s and runs it only conservatively", (_name, source, reason) => {
    const extra = { "tests/blind.test.ts": source };
    const fast = select(["src/service.ts"], extra);
    expect(fast.selected).toEqual(["tests/direct.test.ts", "tests/transitive.test.ts"]);
    expect(fast.unverifiable).toEqual([{ test: "tests/blind.test.ts", reason: expect.stringContaining(reason) }]);
    const conservative = select(["src/service.ts"], extra, true);
    expect(conservative.selected).toContain("tests/blind.test.ts");
    expect(conservative.selected).not.toContain("tests/unrelated.test.ts");
    expect(conservative.selected).toHaveLength(3);
  });

  it.each([
    ["a computed import", 'import "../src/service"; const load = (name: string) => import(name);'],
    ["a computed require", 'require("../src/service"); const load = (name: string) => require(name);'],
    ["a computed importActual", 'import "../src/service"; const load = (n: string) => vi.importActual(n);'],
  ])("runs a consumer in fast mode when its importing file also has %s", (_name, source) => {
    // Both the test itself and a module between it and the change.
    const result = select(["src/service.ts"], {
      "tests/mixed.test.ts": source,
      "src/loader.ts": source.replaceAll("../src/", "./"),
      "tests/through.test.ts": 'import "../src/loader";',
    });
    expect(result.full).toBe(false);
    expect(result.selected).toEqual(expect.arrayContaining(["tests/mixed.test.ts", "tests/through.test.ts"]));
  });

  const DOCS = { "docs/guide.md": "# Guide", "README.md": "# Readme", "tests/fixtures/data.md": "# Fixture" };

  it("lists documentation changed along with source instead of running everything", () => {
    const result = select(["src/service.ts", "docs/guide.md", "README.md"], DOCS, false, true);
    expect(result.full).toBe(false);
    expect(result.uncheckedDocs).toEqual(["docs/guide.md", "README.md"]);
    expect(result.selected).toEqual(["tests/direct.test.ts", "tests/transitive.test.ts"]);
  });

  it.each([
    ["documentation alone", ["docs/guide.md"], false, true],
    ["conservative mode", ["src/service.ts", "docs/guide.md"], true, true],
    ["named files", ["src/service.ts", "docs/guide.md"], false, false],
    ["a deleted document", ["src/service.ts", "docs/gone.md"], false, true],
    ["Markdown outside the documentation paths", ["src/service.ts", "tests/fixtures/data.md"], false, true],
    ["configuration beside documentation", ["src/service.ts", "docs/guide.md", "tsconfig.json"], false, true],
  ])("still runs everything for %s", (_name, changed, conservative, allowDocs) => {
    expect(select(changed, DOCS, conservative, allowDocs).full).toBe(true);
  });

  it("runs an importing test even when it also has a blind spot", () => {
    const result = select(["src/service.ts"], {
      "tests/both.test.ts": 'import "../src/service"; import "node:child_process";',
    });
    expect(result.selected).toContain("tests/both.test.ts");
    expect(result.unverifiable).toEqual([]);
  });

  it("fails on an unparseable file so that the command runs everything", () => {
    expect(() => select(["src/service.ts"], { "tests/broken.test.ts": "const = ;" }))
      .toThrow("unparseable TypeScript");
  });

  it("does not report a test that reads only its own temporary files", () => {
    const result = select(["src/service.ts"], {
      "tests/temp.test.ts": 'import { readFileSync } from "fs"; readFileSync("out.json");',
    });
    expect(result.unverifiable).toEqual([]);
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
    expect(result.selected).toEqual([...result.consumers].sort());
    expect(result.selected.length).toBeLessThan(result.total / 2);
    expect(result.unverifiable.length).toBeGreaterThan(0);
  }, 60_000);
});

describe("command failures", () => {
  it("runs everything, never a partial selection, when the git range is unknown", () => {
    const { execFileSync } = require("node:child_process");
    const output = execFileSync(process.execPath, ["scripts/related-tests.cjs", "--base", "no-such-ref"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    expect(output).toContain("FULL RUN");
    expect(output).toContain("selection failed");
  }, 60_000);
});

describe("CI selector behaviour after sharing its parsing", () => {
  const root = "tests/blacklistClan.postgres.test.ts";
  const read = (source: string) => () => source;

  it("keeps its verdicts for empty, persistence and unrelated changes", () => {
    expect(databaseRequired([], [root])).toBe(true);
    expect(databaseRequired([root], [])).toBe(true);
    expect(databaseRequired(["src/a.ts"], [root], read('import "@prisma/client";'))).toBe(true);
    expect(databaseRequired(["src/a.ts"], [root], read("export {};"))).toBe(false);
  });

  it.each([
    ["const = ;", "unparseable TypeScript"],
    ["const load = (name: string) => require(name);", "dynamic module reference"],
    ['import "./missing";', "unresolved module"],
  ])("still throws on %s", (source, message) => {
    expect(() => databaseRequired(["src/a.ts"], [root], read(source))).toThrow(message);
  });
});
