const { spawnSync } = require("node:child_process");
const { cpSync, rmSync } = require("node:fs");
const { resolve } = require("node:path");

// Type-checking needs more than 1 GB, so every build, including the Docker
// integration build and the shipped runtime artifact, defaults to the ceiling.
// This applies to the compiler only; runtime and container memory limits are separate.
const MIN_HEAP_MB = 1024;
const MAX_HEAP_MB = 2048;
const DEFAULT_HEAP_MB = MAX_HEAP_MB;

function resolveHeapMb(requested) {
  if (requested === undefined || requested === "") {
    return DEFAULT_HEAP_MB;
  }
  const heap = Number(requested);
  if (!/^\d+$/.test(requested) || heap < MIN_HEAP_MB || heap > MAX_HEAP_MB) {
    throw new Error(
      `CI_TSC_MAX_OLD_SPACE_MB must be a whole number from ${MIN_HEAP_MB} to ${MAX_HEAP_MB}, got "${requested}"`,
    );
  }
  return heap;
}

function normalizeNodeOptions(input, heapMb) {
  const tokens = String(input ?? "")
    .split(/\s+/g)
    .map((token) => token.trim())
    .filter(Boolean)
    .filter((token) => !token.startsWith("--max-old-space-size="));
  tokens.push(`--max-old-space-size=${heapMb}`);
  return tokens.join(" ");
}

// The compiler emits only code. The owner console serves these files from `dist/owner-console`, and the
// runtime artifact ships `dist`, not `src`.
function copyOwnerConsoleFiles(root = process.cwd(), dist = resolve(root, "dist")) {
  cpSync(resolve(root, "src", "owner-console"), resolve(dist, "owner-console"), { recursive: true });
}

function main() {
  const env = {
    ...process.env,
    NODE_OPTIONS: normalizeNodeOptions(
      process.env.NODE_OPTIONS,
      resolveHeapMb(process.env.CI_TSC_MAX_OLD_SPACE_MB),
    ),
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
  if (result.status === 0) copyOwnerConsoleFiles();
  process.exit(result.status ?? 1);
}

if (require.main === module) {
  main();
}

module.exports = { copyOwnerConsoleFiles, normalizeNodeOptions, resolveHeapMb };
