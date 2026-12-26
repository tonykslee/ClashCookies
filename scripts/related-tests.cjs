// Conservative local and ordinary feature-PR unit-test selection.
const { execFileSync, spawnSync } = require("node:child_process");
const { existsSync, readFileSync, statSync } = require("node:fs");
const { isBuiltin } = require("node:module");
const { dirname, relative, resolve } = require("node:path");
const ts = require("typescript");
const { compilerOptions, literalImports } = require("./ci-test-selection.cjs");

const USAGE = `Usage: node scripts/related-tests.cjs [--run] [--conservative] [--ci --base <sha> --head <sha> --tree <sha>] [file...]

Lists the test files that import the changed files, directly or transitively. Without files, the changes are
those since the merge base with <ref> (default origin/dev), including uncommitted and untracked files.
Suites whose inputs imports cannot show are listed as not run; CI must verify them. Without files, Markdown
documentation changed along with source is listed as not checked instead of forcing a full run.
--run           also runs the selection with Vitest
--conservative  also selects those suites (can take many minutes)
--ci            use exact tested base/head/tree inputs, include unknown suites, and emit unit_test_scope

A targeted run does not replace CI.`;

// Loaded by Vitest for every test file, so a change to anything they import can affect any test.
const GLOBAL_ROOTS = ["vitest.config.ts", "tests/setup/isolateEnv.ts", "tests/setup/databaseGuard.ts"];
const CODE = /\.[cm]?[jt]sx?$/;
const SOURCE = /^(?:src|tests)\/.+\.tsx?$/;
/** Markdown at the repository root or under docs/. */
const DOCUMENTATION = /^(?:docs\/.+|[^/]+)\.md$/i;
/** A string that may name a source file a test reads instead of importing. */
const SOURCE_REFERENCE = /(?:^|[\\/])(?:src|tests)(?:[\\/]|$)|\.[cm]?tsx?$/;

function inspectFile(file, root, options) {
  const info = { deps: [], problem: null, readsFiles: false, dynamicFileRead: false, spawns: false, namesSource: false };
  if (!CODE.test(file)) return info;
  try {
    const { source, modules, dynamic } = literalImports(file, (path) => readFileSync(path, "utf8"));
    const names = new Set(modules);
    // A computed reference is a gap beside the literal edges, which are still followed.
    if (dynamic) info.problem = "dynamic module reference";
    const visit = (node) => {
      if (ts.isStringLiteralLike(node) || ts.isTemplateHead(node)) {
        info.namesSource ||= SOURCE_REFERENCE.test(node.text);
      }
      if (ts.isCallExpression(node)) {
        const name = ts.isIdentifier(node.expression) ? node.expression.text
          : ts.isPropertyAccessExpression(node.expression) ? node.expression.name.text
          : ts.isElementAccessExpression(node.expression) && node.expression.argumentExpression &&
            ts.isStringLiteralLike(node.expression.argumentExpression)
              ? node.expression.argumentExpression.text : "";
        if (["readFile", "readFileSync", "open", "openSync", "createReadStream"].includes(name)) {
          const path = node.arguments[0];
          if (!path || !(ts.isStringLiteralLike(path) || ts.isNoSubstitutionTemplateLiteral(path))) {
            info.dynamicFileRead = true;
          }
        }
      }
      // Vitest module mocks are graph edges too, but TypeScript does not report them as imports.
      if (ts.isCallExpression(node) && isVitestModuleCall(node.expression)) {
        const target = node.arguments[0];
        if (target && ts.isStringLiteralLike(target)) names.add(target.text);
        else info.problem = "dynamic module reference";
      }
      ts.forEachChild(node, visit);
    };
    visit(source);

    for (const name of names) {
      const builtin = name.replace(/^node:/, "");
      if (builtin === "fs" || builtin === "fs/promises") info.readsFiles = true;
      if (builtin === "child_process" || builtin === "worker_threads") info.spawns = true;
      if (name.startsWith("node:") || (!name.startsWith(".") && isBuiltin(name))) continue;
      const module = ts.resolveModuleName(name, file, options, ts.sys).resolvedModule;
      if (module?.isExternalLibraryImport) continue;
      let target = module?.resolvedFileName;
      if (!target && name.startsWith(".")) {
        // TypeScript does not resolve plain scripts or assets; the path itself is still exact.
        const literal = resolve(dirname(file), name);
        if (existsSync(literal) && statSync(literal).isFile()) target = literal;
      }
      if (target) info.deps.push(resolve(target));
      else info.problem = `unresolved import "${name}"`;
    }
  } catch (error) {
    // The graph itself is unknown, so no partial selection is safe.
    throw new Error(`${relative(root, file)}: ${error.message}`);
  }
  return info;
}

/** Identify literal Vitest module APIs whose targets act as dependency edges. */
function isVitestModuleCall(expression) {
  const methods = new Set(["mock", "doMock", "importActual", "importMock"]);
  if (ts.isPropertyAccessExpression(expression) && ts.isIdentifier(expression.expression)) {
    return expression.expression.text === "vi" && methods.has(expression.name.text);
  }
  return ts.isElementAccessExpression(expression) && ts.isIdentifier(expression.expression) &&
    expression.expression.text === "vi" && expression.argumentExpression &&
    ts.isStringLiteralLike(expression.argumentExpression) && methods.has(expression.argumentExpression.text);
}

/** Parse setupFiles from the repository's Vitest config; dynamic declarations fail closed. */
function setupFiles(root, options) {
  const config = resolve(root, "vitest.config.ts");
  if (!existsSync(config)) return [];
  const source = ts.createSourceFile(config, readFileSync(config, "utf8"), ts.ScriptTarget.Latest, true);
  if (source.parseDiagnostics.length) throw new Error("vitest.config.ts is unparseable");
  const defaults = source.statements.filter(ts.isExportAssignment);
  if (defaults.length !== 1) throw new Error("Vitest default configuration could not be established");
  let expression = defaults[0].expression;
  if (ts.isCallExpression(expression)) expression = expression.arguments[0];
  if (!expression || !ts.isObjectLiteralExpression(expression)) {
    throw new Error("Vitest default configuration must be a literal object");
  }
  const properties = (object, label) => {
    const result = new Map();
    for (const property of object.properties) {
      if (ts.isSpreadAssignment(property)) throw new Error(`Vitest ${label} configuration contains a spread`);
      const name = property.name;
      if (!name || ts.isComputedPropertyName(name) || !(ts.isIdentifier(name) || ts.isStringLiteralLike(name))) {
        throw new Error(`Vitest ${label} configuration contains a computed property`);
      }
      if (result.has(name.text)) throw new Error(`Vitest ${label} configuration repeats ${name.text}`);
      result.set(name.text, property);
    }
    return result;
  };
  const rootProperties = properties(expression, "root");
  const testProperty = rootProperties.get("test");
  if (!testProperty) throw new Error("Vitest test configuration could not be established");
  if (!ts.isPropertyAssignment(testProperty) || !ts.isObjectLiteralExpression(testProperty.initializer)) {
    throw new Error("Vitest test configuration must be a literal object");
  }
  const testProperties = properties(testProperty.initializer, "test");
  const values = [];
  const setupProperty = testProperties.get("setupFiles");
  if (setupProperty) {
    if (!ts.isPropertyAssignment(setupProperty) || !ts.isArrayLiteralExpression(setupProperty.initializer)) {
      throw new Error("Vitest setupFiles must be a literal array");
    }
    for (const item of setupProperty.initializer.elements) {
      if (!ts.isStringLiteralLike(item)) throw new Error("Vitest setupFiles contains a computed path");
      const repositoryPath = resolve(root, item.text);
      const resolved = ts.resolveModuleName(item.text, config, options, ts.sys).resolvedModule;
      const target = existsSync(repositoryPath) ? repositoryPath : resolved?.resolvedFileName;
      if (!target || resolved?.isExternalLibraryImport) throw new Error(`Vitest setup file cannot be resolved: ${item.text}`);
      values.push(resolve(target));
    }
  }
  return [...new Set(values)];
}

/** Why a test's inputs cannot be established from its imports, or null when they can. */
function blindSpot(closure, outsideSrc) {
  const problem = closure.find((info) => info.problem)?.problem;
  if (problem) return problem;
  const own = closure.filter(outsideSrc);
  if (own.some((info) => info.spawns)) return "spawns processes";
  if (own.some((info) => info.readsFiles) && own.some((info) => info.dynamicFileRead)) {
    return "reads files by a non-literal path";
  }
  if (own.some((info) => info.readsFiles) && own.some((info) => info.namesSource)) return "reads source files by path";
  return null;
}

/**
 * @param changed repository-relative or absolute paths
 * @param tests repository-relative paths of every test file
 * @param conservative also select the suites that imports cannot rule out
 * @param allowDocs in fast mode, report Markdown changed along with source instead of running everything
 * @returns `full` with its reasons, or the importing tests, the unverifiable ones and what is selected to run
 */
function selectTests({ changed, tests, root = process.cwd(), conservative = false, allowDocs = false }) {
  const total = tests.length;
  const full = (reasons) => ({
    full: true, reasons, total, consumers: [], unverifiable: [], uncheckedDocs: [], selected: tests,
  });
  const options = compilerOptions(root);
  if (!options) return full(["tsconfig.json could not be read"]);
  if (!changed.length) return full(["no changed files were found"]);

  const local = (file) => relative(root, file).replaceAll("\\", "/");
  const all = changed.map((file) => resolve(root, file));
  const docs = allowDocs && !conservative
    ? all.filter((file) => DOCUMENTATION.test(local(file)) && existsSync(file))
    : [];
  // Documentation alone is not a targeted change; it still runs everything.
  const uncheckedDocs = docs.length < all.length ? docs.map(local) : [];
  const paths = all.filter((file) => !uncheckedDocs.includes(local(file)));
  const uncovered = paths.flatMap((file) => {
    if (!SOURCE.test(local(file))) return [`${local(file)} is not TypeScript under src/ or tests/`];
    return existsSync(file) ? [] : [`${local(file)} was deleted, renamed or does not exist`];
  });
  if (uncovered.length) return full(uncovered);

  const cache = new Map();
  const info = (file) => {
    if (!cache.has(file)) cache.set(file, { file, ...inspectFile(file, root, options) });
    return cache.get(file);
  };
  const closureOf = (start) => {
    const seen = new Set([start]);
    for (const file of seen) for (const dep of info(file).deps) seen.add(dep);
    return seen;
  };

  const roots = [...GLOBAL_ROOTS.map((file) => resolve(root, file)).filter(existsSync), ...setupFiles(root, options)];
  const globalClosure = new Set(roots.flatMap((file) => [...closureOf(file)]));
  const globalProblem = [...globalClosure].map(info).find((entry) => entry.problem);
  if (globalProblem) return full([`global setup dependency graph is uncertain: ${globalProblem.problem}`]);
  const globals = globalClosure;
  const shared = paths.filter((file) => globals.has(file));
  if (shared.length) return full(shared.map((file) => `${local(file)} is loaded for every test file`));

  const consumers = [];
  const unverifiable = [];
  const reached = new Set();
  const outsideSrc = (entry) => !local(entry.file).startsWith("src/") || /\.test\.ts$/.test(entry.file);
  for (const test of tests) {
    const closure = closureOf(resolve(root, test));
    const hits = paths.filter((file) => closure.has(file));
    hits.forEach((file) => reached.add(file));
    if (hits.length) consumers.push(test);
    else {
      const reason = blindSpot([...closure].map(info), outsideSrc);
      if (reason) unverifiable.push({ test, reason });
    }
  }
  const orphans = paths.filter((file) => !reached.has(file));
  if (orphans.length) return full(orphans.map((file) => `no test imports ${local(file)}`));

  const selected = [...consumers, ...(conservative ? unverifiable.map((item) => item.test) : [])].sort();
  return { full: false, reasons: [], total, consumers, unverifiable, uncheckedDocs, selected };
}

function gitPaths(args, root = process.cwd()) {
  return execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 }).split("\0").filter(Boolean);
}

/** The same files as `include` in vitest.config.ts, with untracked ones. */
function testFiles() {
  return gitPaths(["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", "src", "tests"])
    .filter((file) => file.endsWith(".test.ts") && existsSync(file));
}

function changedFiles(base) {
  const mergeBase = execFileSync("git", ["merge-base", base, "HEAD"], { encoding: "utf8" }).trim();
  return [...new Set([
    ...gitPaths(["diff", "--name-only", "--no-renames", "-z", mergeBase]),
    ...gitPaths(["ls-files", "-z", "--others", "--exclude-standard"]),
  ])];
}

/** Read one trimmed Git value for exact CI identity checks. */
function gitText(args, root = process.cwd()) {
  return execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
}

/** Resolve the exact CI range, refusing to target a different checkout or an untracked tree. */
function exactChangedFiles({ base, head, tree, root = process.cwd() }) {
  if (![base, head, tree].every((sha) => /^[0-9a-f]{40}$/i.test(sha ?? ""))) {
    throw new Error("exact CI base, head, and tree SHAs are required");
  }
  if (gitText(["rev-parse", "HEAD^{commit}"], root) !== head) throw new Error("tested head does not match the checked-out commit");
  if (gitText(["rev-parse", `${head}^{tree}`], root) !== tree) throw new Error("tested tree does not match the checked-out commit");
  const ancestry = spawnSync("git", ["merge-base", "--is-ancestor", base, head], { cwd: root, stdio: "ignore" });
  if (ancestry.status !== 0) throw new Error("tested base is not an ancestor of the checked-out head");
  const dirty = gitPaths(["diff", "--name-only", "-z", "HEAD"], root);
  if (dirty.length) throw new Error(`tracked working tree changes make the tested tree uncertain: ${dirty.join(", ")}`);
  const untracked = gitPaths(["ls-files", "-z", "--others", "--exclude-standard"], root);
  if (untracked.length) throw new Error(`untracked files make the tested tree uncertain: ${untracked.join(", ")}`);
  return gitPaths(["diff", "--name-only", "--no-renames", "--no-ext-diff", "-z", base, head], root);
}

/** Apply CI's literal exclusions without letting them erase affected coverage. */
function excludeTests(result, exclusions, tests) {
  if (!exclusions.length) return result;
  if (exclusions.some((pattern) => /[*?{}[\]]/.test(pattern))) {
    return { full: true, reasons: ["CI_VITEST_EXCLUDE contains a non-literal pattern"], total: tests.length,
      consumers: [], unverifiable: [], uncheckedDocs: [], selected: tests };
  }
  const excluded = new Set(exclusions);
  const selected = result.selected.filter((test) => !excluded.has(test));
  if (!result.full && selected.length === 0) {
    return { full: true, reasons: ["all affected tests are covered by another CI entry point"], total: tests.length,
      consumers: [], unverifiable: [], uncheckedDocs: [], selected: tests };
  }
  return result.full ? result : { ...result, selected };
}

function main(argv) {
  const files = [];
  let run = false;
  let conservative = false;
  let ci = false;
  let base = "origin/dev";
  let head = "";
  let tree = "";
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--help") return console.log(USAGE), 0;
    if (argv[i] === "--run") run = true;
    else if (argv[i] === "--conservative") conservative = true;
    else if (argv[i] === "--ci") { ci = true; conservative = true; }
    else if (argv[i] === "--base" && i + 1 < argv.length) base = argv[++i];
    else if (argv[i] === "--head" && i + 1 < argv.length) head = argv[++i];
    else if (argv[i] === "--tree" && i + 1 < argv.length) tree = argv[++i];
    else if (argv[i].startsWith("-")) return console.error(USAGE), 2;
    else files.push(resolve(argv[i]));
  }
  process.chdir(resolve(__dirname, ".."));

  const started = Date.now();
  let result;
  let tests = [];
  try {
    tests = testFiles();
    if (ci && files.length) throw new Error("CI selection requires the exact commit range, not named paths");
    const changed = files.length ? files : ci ? exactChangedFiles({ base, head, tree }) : changedFiles(base);
    result = selectTests({
      changed,
      tests,
      conservative,
      allowDocs: !files.length,
    });
  } catch (error) {
    result = { full: true, reasons: [`selection failed: ${error.message}`], selected: tests };
  }
  if (ci) {
    run = true;
    result = excludeTests(result, (process.env.CI_VITEST_EXCLUDE ?? "").split(",").filter(Boolean), tests);
    const scope = result.full ? "full" : "affected";
    const output = process.env.GITHUB_OUTPUT;
    if (output) {
      try {
        const previous = existsSync(output) ? readFileSync(output, "utf8") : "";
        if (/^unit_test_scope=/m.test(previous)) throw new Error("unit_test_scope was already recorded");
        require("node:fs").appendFileSync(output, `unit_test_scope=${scope}\n`);
      } catch (error) {
        result = { full: true, reasons: [`GitHub output unavailable: ${error.message}`], selected: tests };
      }
    } else {
      result = { full: true, reasons: ["GitHub output path is unavailable"], selected: tests };
    }
    console.log(`CI unit-test scope: ${result.full ? "full" : "affected"}`);
  }
  const seconds = ((Date.now() - started) / 1000).toFixed(1);
  if (result.full) {
    console.log(`FULL RUN: ${result.total ? `all ${result.total}` : "every"} test files (analysis ${seconds} s)`);
    result.reasons.forEach((reason) => console.log(`  because ${reason}`));
  } else {
    console.log(`${conservative ? "Conservative" : "Fast"} selection: ${result.selected.length} of ` +
      `${result.total} test files (analysis ${seconds} s)`);
    console.log(`\nIncluded, import the changes (${result.consumers.length}):`);
    result.consumers.forEach((test) => console.log(`  ${test}`));
    console.log(`\n${conservative ? "Included" : "NOT RUN, CI must verify"}, ` +
      `imports cannot rule out (${result.unverifiable.length}):`);
    result.unverifiable.forEach(({ test, reason }) => console.log(`  ${test}  (${reason})`));
    if (result.uncheckedDocs.length) {
      console.log(`\nNOT CHECKED by targeted selection, CI must verify, documentation (${result.uncheckedDocs.length}):`);
      result.uncheckedDocs.forEach((file) => console.log(`  ${file}`));
    }
    console.log("\nA targeted run does not replace CI.");
  }
  if (!run) return 0;

  const vitest = resolve("node_modules/vitest/vitest.mjs");
  const runStarted = Date.now();
  const outcome = spawnSync(process.execPath, [vitest, "run", ...(result.full ? [] : result.selected)],
    { stdio: "inherit" });
  console.log(`Vitest took ${((Date.now() - runStarted) / 1000).toFixed(1)} s`);
  if (!result.full && !conservative && result.unverifiable.length) {
    console.log(`${result.unverifiable.length} suites listed above were NOT RUN; CI must verify them.`);
  }
  if (!result.full && result.uncheckedDocs.length) {
    console.log(`${result.uncheckedDocs.length} documentation files were NOT CHECKED; CI must verify them.`);
  }
  return outcome.status ?? 1;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));

module.exports = { selectTests, exactChangedFiles, setupFiles, isVitestModuleCall };
