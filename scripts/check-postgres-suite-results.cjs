// Fails unless the Vitest JSON report shows that every PostgreSQL scenario actually ran.
const { execFileSync } = require("node:child_process");
const { readFileSync } = require("node:fs");

const BLACKLIST_SUITE = "tests/blacklistClan.postgres.test.ts";
/** The cases that only the blacklist row lock can satisfy. */
const ROW_LOCK_CASES = [
  "does not register after a correction commits first, even if the correction is still open when registration starts",
  "makes a concurrent correction wait until the registration commits",
];

function reportedFile(report, file) {
  const matches = report.testResults.filter((result) => result.name.replace(/\\/g, "/").endsWith(`/${file}`));
  if (matches.length !== 1) throw new Error(`${file}: expected one result, found ${matches.length}`);
  return matches[0];
}

/** Every listed file ran at least one case, and every case in the run passed. Returns lines to log. */
function checkSuites(report, files) {
  if (!files.length) throw new Error("no PostgreSQL suite files were found");
  if (report.testResults.length !== files.length) {
    throw new Error(`expected ${files.length} suite files, the report has ${report.testResults.length}`);
  }
  return files.map((file) => {
    const cases = reportedFile(report, file).assertionResults;
    if (!cases.length) throw new Error(`${file}: no case was reported`);
    const notPassed = cases.filter((item) => item.status !== "passed");
    if (notPassed.length) {
      throw new Error(`${file}: ${notPassed.map((item) => `${item.status} "${item.title}"`).join(", ")}`);
    }
    return `${file}: cases_executed=${cases.length}; skipped=0`;
  });
}

/** Exactly the row-lock cases failed, each on its blocking assertion, and the rest passed. */
function checkRowLockControl(report) {
  const cases = reportedFile(report, BLACKLIST_SUITE).assertionResults;
  for (const item of cases) {
    const expected = ROW_LOCK_CASES.includes(item.title) ? "failed" : "passed";
    if (item.status !== expected) throw new Error(`control: "${item.title}" is ${item.status}, expected ${expected}`);
  }
  for (const title of ROW_LOCK_CASES) {
    const item = cases.find((candidate) => candidate.title === title);
    if (!item) throw new Error(`control: missing case "${title}"`);
    if (!item.failureMessages.join("\n").includes("expected true to be false")) {
      throw new Error(`control: "${title}" failed for a reason other than not blocking`);
    }
  }
  return [`Row-lock negative control: ${ROW_LOCK_CASES.length} concurrency cases failed without the lock, as required`];
}

/** Tracked real-database test files, so a new one cannot be left out of the entry point unnoticed. */
function trackedSuites() {
  return execFileSync("git", ["ls-files", "-z", "tests/*.postgres.test.ts", "tests/*.postgres.integration.test.ts"], {
    encoding: "utf8",
  })
    .split("\0")
    .filter(Boolean);
}

if (require.main === module) {
  const [mode, path] = process.argv.slice(2);
  try {
    const report = JSON.parse(readFileSync(path, "utf8"));
    if (mode !== "suites" && mode !== "row-lock-control") throw new Error(`unknown mode: ${mode}`);
    const suites = process.argv.slice(4);
    const lines = mode === "suites" ? checkSuites(report, suites) : checkRowLockControl(report);
    console.log(lines.join("\n"));
  } catch (error) {
    console.error(`PostgreSQL scenario check failed: ${error.message}`);
    process.exit(1);
  }
}

module.exports = { checkSuites, checkRowLockControl, ROW_LOCK_CASES };
