// Decide when the physical PostgreSQL suite is relevant to ordinary application changes.
const { execFileSync } = require("node:child_process");
const { readFileSync } = require("node:fs");
const { isBuiltin } = require("node:module");
const { relative, resolve } = require("node:path");
const ts = require("typescript");

/** The project's compiler options for module resolution, or null when they cannot be established. */
function compilerOptions(root) {
  const config = ts.readConfigFile(resolve(root, "tsconfig.json"), ts.sys.readFile);
  if (config.error) return null;
  const { options, errors } = ts.parseJsonConfigFileContent(config.config, ts.sys, root);
  return errors.length ? null : options;
}

/** The literal module references of one file, and whether it also has computed ones. */
function literalImports(file, readSource) {
  const source = ts.createSourceFile(file, readSource(file), ts.ScriptTarget.Latest, true);
  if (source.parseDiagnostics.length) throw new Error("unparseable TypeScript");
  const modules = ts.preProcessFile(source.text, true, true).importedFiles.map((item) => item.fileName);
  let dynamic = false;
  function checkDynamic(node) {
    if (ts.isCallExpression(node) &&
        (node.expression.kind === ts.SyntaxKind.ImportKeyword || node.expression.getText(source) === "require") &&
        (!node.arguments.length || !ts.isStringLiteralLike(node.arguments[0]))) {
      dynamic = true;
    }
    ts.forEachChild(node, checkDynamic);
  }
  checkDynamic(source);
  return { source, modules, dynamic };
}

/** The literal module references of one file. Throws when they cannot all be known statically. */
function staticImports(file, readSource) {
  const result = literalImports(file, readSource);
  if (result.dynamic) throw new Error("dynamic module reference");
  return result;
}

/**
 * These import every command, so walking them from a listener-level suite would select every source change. A change to
 * one of them is still seen; such a suite names the feature modules it exercises.
 */
const COMPOSITION_ROOTS = ["src/listeners/interactionCreate.ts", "src/Commands.ts"];

function databaseRequired(
  changed,
  roots,
  readSource = (file) => readFileSync(file, "utf8"),
  { persistenceHeuristic = true } = {},
) {
  const options = compilerOptions(".");
  if (!options || !roots.length || !changed.length) return true;

  const pending = roots.map((file) => resolve(file));
  const visited = new Set();
  const changedFiles = new Set(changed.map((file) => resolve(file)));
  const boundaries = new Set(COMPOSITION_ROOTS.map((file) => resolve(file)));
  const inspect = (file) => staticImports(file, readSource).modules;

  // New persistence paths may precede their dedicated DB regressions.
  for (const file of persistenceHeuristic ? changedFiles : []) {
    if (!/\.[cm]?tsx?$/.test(file)) continue;
    const imports = inspect(file);
    if (imports.some((name) => /(?:^|[/@])(?:prisma|postgres|database|db|pg)(?:[/.-]|$)/i.test(name))) return true;
  }
  while (pending.length) {
    const file = pending.pop();
    if (changedFiles.has(file)) return true;
    if (visited.has(file)) continue;
    visited.add(file);
    if (boundaries.has(file)) continue;
    for (const name of inspect(file)) {
      const module = ts.resolveModuleName(name, file, options, ts.sys).resolvedModule;
      if (module?.isExternalLibraryImport || name.startsWith("node:")) continue;
      if (!module && !name.startsWith(".") && isBuiltin(name)) continue;
      if (!module) throw new Error("unresolved module");
      const local = relative(process.cwd(), module.resolvedFileName);
      if (local.startsWith("..") || !/\.[cm]?tsx?$/.test(local)) throw new Error("unknown module input");
      pending.push(resolve(module.resolvedFileName));
    }
  }
  return false;
}

function gitPaths(args) {
  return execFileSync("git", args, { encoding: "utf8" }).split("\0").filter(Boolean);
}

/**
 * Whether a change can alter the outcome of a PostgreSQL scenario step: it touches a real-database suite, the
 * guard that runs before it, or anything either imports. Every other input of that step is a high-risk path,
 * which the path classifier already sends to the full profile.
 */
function postgresScenariosRequired(changed, roots, readSource) {
  return databaseRequired(changed, roots, readSource, { persistenceHeuristic: false });
}

const POSTGRES_SCENARIO_ROOTS = [
  "tests/*.postgres.test.ts",
  "tests/*.postgres.integration.test.ts",
  "tests/setup/databaseGuard.ts",
];

if (require.main === module) {
  try {
    const args = process.argv.slice(2);
    const scenarios = args[0] === "--postgres-scenarios";
    const [base, head] = scenarios ? args.slice(1) : args;
    if (![base, head].every((sha) => /^[0-9a-f]{40}$/.test(sha ?? ""))) throw new Error("invalid range");
    const changed = gitPaths(["diff", "--name-only", "--no-renames", "-z", base, head]);
    const roots = gitPaths(["ls-files", "-z", ...(scenarios
      ? POSTGRES_SCENARIO_ROOTS
      : ["tests/*.postgres.test.ts", "tests/cwlEventInstance.migration.test.ts"])]);
    console.log(scenarios ? postgresScenariosRequired(changed, roots) : databaseRequired(changed, roots));
  } catch {
    console.error("Unable to establish DB dependency coverage; running the physical PostgreSQL suite.");
    console.log(true);
  }
}

module.exports = {
  databaseRequired, postgresScenariosRequired, POSTGRES_SCENARIO_ROOTS, compilerOptions, staticImports, literalImports,
};
