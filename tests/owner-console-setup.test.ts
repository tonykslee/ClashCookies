import { execFileSync } from "node:child_process";
import { describe, it } from "vitest";

// Runs the Python behavior tests inside the ordinary CI test step. The setup script runs on Linux only.
describe("owner console host setup", () => {
  it.skipIf(process.platform === "win32")("passes its Python behavior tests", () => {
    execFileSync("python3", ["-m", "unittest", "tests.test_owner_console_setup"], { stdio: "pipe" });
  }, 60_000);
});
