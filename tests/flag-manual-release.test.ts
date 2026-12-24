import { execFileSync } from "node:child_process";
import { describe, it } from "vitest";

// Runs the Python behavior tests inside the ordinary CI test step.
describe("migration release flag", () => {
  it("passes its Python behavior tests", () => {
    const python = process.platform === "win32" ? "python" : "python3";
    execFileSync(python, ["-m", "unittest", "tests.test_flag_manual_release"], { stdio: "pipe" });
  }, 60_000);
});
