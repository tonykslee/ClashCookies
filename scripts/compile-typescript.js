const { spawnSync } = require("node:child_process");
const { rmSync } = require("node:fs");
const { resolve } = require("node:path");

// Applies to the compiler only, not the running bot. The project needs about 1 GB to type-check;
// builds run off the production host, and a memory-limited container still enforces its own cap.
const BUILD_HEAP_MB = 2048;

function normalizeNodeOptions(input) {
  const tokens = String(input ?? "")
    .split(/\s+/g)
    .map((token) => token.trim())
    .filter(Boolean)
    .filter((token) => !token.startsWith("--max-old-space-size="));
  tokens.push(`--max-old-space-size=${BUILD_HEAP_MB}`);
  return tokens.join(" ");
}

function main() {
  const env = {
    ...process.env,
    NODE_OPTIONS: normalizeNodeOptions(process.env.NODE_OPTIONS),
  };
  rmSync(resolve(process.cwd(), "dist"), { recursive: true, force: true });
  const tscPath = require.resolve("typescript/bin/tsc");
  const result = spawnSync(process.execPath, [tscPath], {
    stdio: "inherit",
    env,
  });
  if (result.error) {
    throw result.error;
  }
  if (result.signal) {
    process.kill(process.pid, result.signal);
    return;
  }
  process.exit(result.status ?? 1);
}

main();
