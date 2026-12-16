// Decide when the physical PostgreSQL suite is relevant to ordinary application changes.
const { execFileSync } = require("node:child_process");
const { readFileSync } = require("node:fs");
const { isBuiltin } = require("node:module");
const { relative, resolve } = require("node:path");
const ts = require("typescript");

function databaseRequired(changed, roots, readSource = (file) => readFileSync(file, "utf8")) {
  const config = ts.readConfigFile("tsconfig.json", ts.sys.readFile);
  if (config.error || !roots.length || !changed.length) return true;
  const { options, errors } = ts.parseJsonConfigFileContent(config.config, ts.sys, ".");
  if (errors.length) return true;

  const pending = roots.map((file) => resolve(file));
  const visited = new Set();
  const changedFiles = new Set(changed.map((file) => resolve(file)));
  const inspect = (file) => {
    const source = ts.createSourceFile(file, readSource(file), ts.ScriptTarget.Latest, true);
    if (source.parseDiagnostics.length) throw new Error("unparseable TypeScript");
    const modules = ts.preProcessFile(source.text, true, true).importedFiles.map((item) => item.fileName);
    function checkDynamic(node) {
      if (ts.isCallExpression(node) &&
          (node.expression.kind === ts.SyntaxKind.ImportKeyword || node.expression.getText(source) === "require") &&
          (!node.arguments.length || !ts.isStringLiteralLike(node.arguments[0]))) {
        throw new Error("dynamic module reference");
      }
      ts.forEachChild(node, checkDynamic);
    }
    checkDynamic(source);
    return modules;
  };

  // New persistence paths may precede their dedicated DB regressions.
  for (const file of changedFiles) {
    if (!/\.[cm]?tsx?$/.test(file)) continue;
    const imports = inspect(file);
    if (imports.some((name) => /(?:^|[/@])(?:prisma|postgres|database|db|pg)(?:[/.-]|$)/i.test(name))) return true;
  }
  while (pending.length) {
    const file = pending.pop();
    if (changedFiles.has(file)) return true;
    if (visited.has(file)) continue;
    visited.add(file);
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

if (require.main === module) {
  try {
    const [base, head] = process.argv.slice(2);
    if (![base, head].every((sha) => /^[0-9a-f]{40}$/.test(sha ?? ""))) throw new Error("invalid range");
    const changed = gitPaths(["diff", "--name-only", "--no-renames", "-z", base, head]);
    const roots = gitPaths(["ls-files", "-z", "tests/*.postgres.test.ts", "tests/cwlEventInstance.migration.test.ts"]);
    console.log(databaseRequired(changed, roots));
  } catch {
    console.error("Unable to establish DB dependency coverage; running the physical PostgreSQL suite.");
    console.log(true);
  }
}

module.exports = { databaseRequired };
