import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { OPT_IN_SUITES } from "./helpers/unitDatabaseGuard";

const { checkSuites, checkRowLockControl, ROW_LOCK_CASES } = require("../scripts/check-postgres-suite-results.cjs");

const FILE = "tests/blacklistClan.postgres.test.ts";
const testCase = (title: string, status = "passed", failureMessages: string[] = []) => ({ title, status, failureMessages });
const report = (...assertionResults: ReturnType<typeof testCase>[]) => ({
  testResults: [{ name: `C:\\repo\\${FILE.replace(/\//g, "\\")}`, assertionResults }],
});
const notBlocked = ["AssertionError: expected true to be false // Object.is equality"];
const controlCases = (messages = notBlocked) => ROW_LOCK_CASES.map((title: string) => testCase(title, "failed", messages));

describe("PostgreSQL scenario result check", () => {
  it("accepts a run in which every case passed", () => {
    expect(checkSuites(report(testCase("a"), testCase("b")), [FILE])).toEqual([`${FILE}: cases_executed=2; skipped=0`]);
  });

  it.each(["skipped", "pending", "todo", "failed"])("rejects a %s case", (status) => {
    expect(() => checkSuites(report(testCase("a"), testCase("b", status)), [FILE])).toThrow(`${status} "b"`);
  });

  it("rejects a missing file, an empty file and an empty file list", () => {
    expect(() => checkSuites(report(testCase("a")), [FILE, "tests/other.postgres.test.ts"])).toThrow("expected 2 suite files");
    expect(() => checkSuites(report(testCase("a")), ["tests/other.postgres.test.ts"])).toThrow("found 0");
    expect(() => checkSuites(report(), [FILE])).toThrow("no case was reported");
    expect(() => checkSuites({ testResults: [] }, [])).toThrow("no PostgreSQL suite files");
  });

  it("accepts the control only when exactly the row-lock cases fail to block", () => {
    expect(() => checkRowLockControl(report(testCase("other"), ...controlCases()))).not.toThrow();
    expect(() => checkRowLockControl(report(...controlCases().slice(1)))).toThrow("missing case");
    expect(() => checkRowLockControl(report(...controlCases(["Error: connection refused"])))).toThrow("other than not blocking");
    expect(() => checkRowLockControl(report(testCase("other", "failed"), ...controlCases()))).toThrow("expected passed");
    expect(() => checkRowLockControl(report(...ROW_LOCK_CASES.map((title: string) => testCase(title))))).toThrow("expected failed");
  });

  it("runs every guarded suite with its own opt-in variable, from one CI step", () => {
    const script = readFileSync("scripts/verify-postgres-suites.sh", "utf8");
    for (const [file, variable] of Object.entries(OPT_IN_SUITES)) {
      if (file === "tests/playerLinkOwnership.postgres.test.ts") {
        expect(script).toContain("bash scripts/verify-player-link-ownership.sh");
        expect(script).toContain("PLAYER_LINK_OWNERSHIP_DATABASE_URL=\"$server/player_link_ownership_test\"");
      } else {
        expect(script).toContain(`"${file}|${variable}|`);
      }
    }

    const workflow = readFileSync(".github/workflows/ci.yml", "utf8");
    expect(workflow.split("bash scripts/verify-postgres-suites.sh")).toHaveLength(2);
    expect(workflow).not.toMatch(/postgres[\w.]*\.test\.ts|verify-dusk-ledger/);
  });
});
