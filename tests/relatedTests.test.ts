import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const { selectTests, exactChangedFiles } = require("../scripts/related-tests.cjs");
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

  it("selects a changed test file directly", () => {
    const result = select(["tests/direct.test.ts"]);
    expect(result.full).toBe(false);
    expect(result.selected).toEqual(["tests/direct.test.ts"]);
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

  it("follows literal vi.mock and vi.doMock module declarations", () => {
    const result = select(["src/service.ts"], {
      "tests/mock.test.ts": 'vi.mock("../src/service");',
      "tests/doMock.test.ts": 'vi.doMock("../src/service");',
      "tests/importMock.test.ts": 'vi.importMock("../src/service");',
    });
    expect(result.consumers).toEqual(expect.arrayContaining([
      "tests/mock.test.ts", "tests/doMock.test.ts", "tests/importMock.test.ts",
    ]));
    expect(result.selected).toContain("tests/importMock.test.ts");
  });

  it("marks computed Vitest mock targets unverifiable and includes them conservatively", () => {
    const result = select(["src/service.ts"], {
      "tests/computedMock.test.ts": 'vi.mock(moduleName);',
    }, true);
    expect(result.unverifiable).toContainEqual({ test: "tests/computedMock.test.ts", reason: "dynamic module reference" });
    expect(result.selected).toContain("tests/computedMock.test.ts");
  });

  it("follows tsconfig path aliases", () => {
    const result = select(["src/service.ts"], {
      "tsconfig.json": JSON.stringify({
        compilerOptions: { moduleResolution: "node", baseUrl: ".", paths: { "@app/*": ["src/*"] } },
        include: ["src"],
      }),
      "tests/alias.test.ts": 'import "@app/service";',
    });
    expect(result.consumers).toContain("tests/alias.test.ts");
  });

  it("runs everything when a dependency loaded by any Vitest setup file changes", () => {
    const result = select(["src/setupEnv.ts"], {
      "vitest.config.ts": `export default { test: { setupFiles: ["tests/setup/isolateEnv.ts", "tests/setup/databaseGuard.ts"] } };`,
      "src/setupEnv.ts": "export const configured = true;",
      "tests/setup/isolateEnv.ts": 'import "../../src/setupEnv";',
      "tests/setup/databaseGuard.ts": "export {};",
    });
    expect(result.full).toBe(true);
    expect(result.reasons.join()).toContain("loaded for every test file");
  });

  it("fails closed when Vitest setup file declarations are computed", () => {
    expect(() => select(["src/service.ts"], {
      "vitest.config.ts": `const sharedSetup = ["tests/setup/isolateEnv.ts"]; export default { test: { setupFiles: sharedSetup } };`,
      "tests/setup/isolateEnv.ts": "export {};",
    })).toThrow("Vitest setupFiles must be a literal array");
  });

  it.each([
    ["a spread", `export default { ...shared, test: { setupFiles: [] } };`],
    ["a computed root property", `export default { [key]: true, test: { setupFiles: [] } };`],
    ["duplicate test properties", `export default { test: { setupFiles: [] }, test: { setupFiles: [] } };`],
    ["a computed test property", `export default { test: { [key]: true, setupFiles: [] } };`],
    ["duplicate setup declarations", `export default { test: { setupFiles: [], setupFiles: [] } };`],
  ])("fails closed for %s in Vitest config", (_name, config) => {
    expect(() => select(["src/service.ts"], { "vitest.config.ts": config })).toThrow();
  });

  it("fails closed for uncertain imports in the global setup closure", () => {
    const result = select(["src/service.ts"], {
      "vitest.config.ts": `export default { test: { setupFiles: ["tests/setup/isolateEnv.ts"] } };`,
      "tests/setup/isolateEnv.ts": 'const load = (name: string) => import(name);',
    });
    expect(result.full).toBe(true);
    expect(result.reasons.join()).toContain("global setup dependency graph is uncertain");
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

  it("selects the known stale ticket soft-close mock when its service changes", () => {
    const { execFileSync } = require("node:child_process");
    const tests = execFileSync("git", ["ls-files", "-z", "--cached", "--", "src", "tests"], { encoding: "utf8" })
      .split("\0").filter((file: string) => file.endsWith(".test.ts"));
    const result = selectTests({ tests, changed: ["src/services/tickets/TicketLifecycleService.ts"] });
    expect(result.full).toBe(false);
    expect(result.consumers).toContain("tests/ticketSoftClose.service.test.ts");
    expect(result.selected.length).toBeLessThan(result.total);
  }, 60_000);
});

describe("command failures", () => {
  const summary = (output: string, count: number) => {
    const plain = output.split(String.fromCharCode(27))
      .map((part, index) => index === 0 ? part : part.replace(/^\[[0-9;]*m/, ""))
      .join("");
    expect(plain).toMatch(new RegExp(`Test Files\\s+${count}\\s+passed`));
  };
  it("runs everything, never a partial selection, when the git range is unknown", () => {
    const { execFileSync } = require("node:child_process");
    const output = execFileSync(process.execPath, ["scripts/related-tests.cjs", "--base", "no-such-ref"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    expect(output).toContain("FULL RUN");
    expect(output).toContain("selection failed");
  }, 60_000);

  function ciRepo(vitestConfig = `import { defineConfig } from "vitest/config"; export default defineConfig({ test: { include: ["tests/**/*.test.ts"] } });`) {
    const root = mkdtempSync(join(tmpdir(), "related-tests-ci-"));
    roots.push(root);
    const files: Record<string, string> = {
      ".gitignore": "node_modules\n",
      "tsconfig.json": JSON.stringify({ compilerOptions: { moduleResolution: "node" } }),
      "vitest.config.ts": vitestConfig,
      "src/service.ts": "export const value = 1;",
      "src/other.ts": "export const value = 2;",
      "tests/setup/isolateEnv.ts": "export {};",
      "tests/service.test.ts": 'import { expect, it } from "vitest"; import { value } from "../src/service"; it("runs the changed consumer", () => expect(value).toBeGreaterThan(0));',
      "tests/other.test.ts": 'import { expect, it } from "vitest"; import { value } from "../src/other"; it("runs the unchanged consumer", () => expect(value).toBe(2));',
      "scripts/related-tests.cjs": require("node:fs").readFileSync(join(process.cwd(), "scripts/related-tests.cjs"), "utf8"),
      "scripts/ci-test-selection.cjs": require("node:fs").readFileSync(join(process.cwd(), "scripts/ci-test-selection.cjs"), "utf8"),
    };
    for (const [file, content] of Object.entries(files)) {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      writeFileSync(join(root, file), content);
    }
    symlinkSync(join(process.cwd(), "node_modules"), join(root, "node_modules"), "dir");
    const git = (args: string[]) => require("node:child_process").execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
    git(["init", "-q"]);
    git(["config", "user.name", "Selection Test"]);
    git(["config", "user.email", "selection@example.invalid"]);
    git(["add", ".gitignore", "tsconfig.json", "vitest.config.ts", "src", "tests", "scripts"]);
    git(["commit", "-qm", "base"]);
    const base = git(["rev-parse", "HEAD"]);
    writeFileSync(join(root, "src/service.ts"), "export const value = 3;");
    git(["add", "src/service.ts"]);
    git(["commit", "-qm", "change service"]);
    const head = git(["rev-parse", "HEAD"]);
    const tree = git(["rev-parse", "HEAD^{tree}"]);
    return { root, base, head, tree };
  }

  it.each(["unstaged", "staged"])("rejects a dirty %s exact CI checkout", (mode) => {
    const { root, base, head, tree } = ciRepo();
    writeFileSync(join(root, "src/service.ts"), "export const value = 4;");
    if (mode === "staged") require("node:child_process").execFileSync("git", ["add", "src/service.ts"], { cwd: root });
    expect(() => exactChangedFiles({ base, head, tree, root })).toThrow("tracked working tree changes");
  });

  it("runs the exact changed test consumers through the CI entry point", () => {
    const { root, base, head, tree } = ciRepo();
    const outputDirectory = mkdtempSync(join(tmpdir(), "related-tests-output-"));
    roots.push(outputDirectory);
    const outputFile = join(outputDirectory, "github-output.txt");
    const { execFileSync } = require("node:child_process");
    const output = execFileSync(process.execPath, ["scripts/related-tests.cjs", "--ci", "--run", "--base", base,
      "--head", head, "--tree", tree], { cwd: root, encoding: "utf8", env: { ...process.env, FORCE_COLOR: "1", GITHUB_OUTPUT: outputFile } });
    expect(require("node:fs").readFileSync(outputFile, "utf8"), output).toContain("unit_test_scope=affected");
    expect(output).toContain("tests/service.test.ts");
    expect(output).not.toContain("tests/other.test.ts");
    summary(output, 1);
  }, 60_000);

  it("runs the full Vitest suite through the CI entry point when its tree identity is wrong", () => {
    const { root, base, head } = ciRepo();
    const outputDirectory = mkdtempSync(join(tmpdir(), "related-tests-output-"));
    roots.push(outputDirectory);
    const outputFile = join(outputDirectory, "github-output.txt");
    const { execFileSync } = require("node:child_process");
    const output = execFileSync(process.execPath, ["scripts/related-tests.cjs", "--ci", "--run", "--base", base,
      "--head", head, "--tree", "0".repeat(40)], { cwd: root, encoding: "utf8", env: { ...process.env, FORCE_COLOR: "1", GITHUB_OUTPUT: outputFile } });
    expect(require("node:fs").readFileSync(outputFile, "utf8")).toContain("unit_test_scope=full");
    expect(output).toContain("tested tree does not match");
    expect(output).toContain("tests/service.test.ts");
    expect(output).toContain("tests/other.test.ts");
    summary(output, 2);
  }, 60_000);

  it("runs the full Vitest suite when the CI output contract is unavailable", () => {
    const { root, base, head, tree } = ciRepo();
    const { execFileSync } = require("node:child_process");
    const output = execFileSync(process.execPath, ["scripts/related-tests.cjs", "--ci", "--base", base,
      "--head", head, "--tree", tree], { cwd: root, encoding: "utf8", env: { ...process.env, FORCE_COLOR: "1", GITHUB_OUTPUT: "" } });
    expect(output).toContain("GitHub output path is unavailable");
    expect(output).toContain("tests/service.test.ts");
    expect(output).toContain("tests/other.test.ts");
    summary(output, 2);
  }, 60_000);

  it("runs the full Vitest suite when the setup dependency graph is structural uncertainty", () => {
    const config = `import { defineConfig } from "vitest/config"; const sharedSetup = ["tests/setup/isolateEnv.ts"]; export default defineConfig({ test: { include: ["tests/**/*.test.ts"], setupFiles: sharedSetup } });`;
    const { root, base, head, tree } = ciRepo(config);
    const outputDirectory = mkdtempSync(join(tmpdir(), "related-tests-output-"));
    roots.push(outputDirectory);
    const outputFile = join(outputDirectory, "github-output.txt");
    const { execFileSync } = require("node:child_process");
    const output = execFileSync(process.execPath, ["scripts/related-tests.cjs", "--ci", "--base", base,
      "--head", head, "--tree", tree], { cwd: root, encoding: "utf8", env: { ...process.env, FORCE_COLOR: "1", GITHUB_OUTPUT: outputFile } });
    expect(require("node:fs").readFileSync(outputFile, "utf8")).toContain("unit_test_scope=full");
    expect(output).toContain("selection failed: Vitest setupFiles must be a literal array");
    summary(output, 2);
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
