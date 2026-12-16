const { execFileSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const { existsSync, readFileSync } = require("node:fs");
const { dirname, join, resolve } = require("node:path");

const anchor = "prisma/migrations/20261112120000_add_dusk_wallet_ledger_foundation/migration.sql";
const anchorRelative = anchor.slice("prisma/migrations/".length);
const manifestPath = "tests/fixtures/dusk-ledger-migration-coverage.json";

function git(root, args, options = {}) {
  return execFileSync("git", args, { cwd: root, ...options });
}

function indexedMigrations(root) {
  const indexed = git(root, ["ls-files", "--stage", "-z", "--", "prisma/migrations"], { encoding: "buffer" });
  const result = new Map();
  for (const record of indexed.toString("utf8").split("\0").filter(Boolean)) {
    const tab = record.indexOf("\t");
    if (tab < 0) throw new Error("git ls-files returned an invalid index record");
    const [mode, oid, stage] = record.slice(0, tab).split(" ");
    const path = record.slice(tab + 1);
    if (stage !== "0") throw new Error(`migration has unresolved index stages: ${path}`);
    if (!/^[0-9a-f]{40,64}$/.test(oid)) throw new Error(`migration has an invalid Git object id: ${path}`);
    if (mode !== "100644" && mode !== "100755") throw new Error(`migration has an unsupported Git mode: ${path}`);
    if (path.startsWith("prisma/migrations/") && path.endsWith("/migration.sql") && path.slice("prisma/migrations/".length) >= anchorRelative) {
      result.set(path, oid);
    }
  }

  const untracked = git(root, ["ls-files", "--others", "--exclude-standard", "-z", "--", "prisma/migrations"], { encoding: "utf8" })
    .split("\0").filter(Boolean).filter((path) => path.startsWith("prisma/migrations/") && path.slice("prisma/migrations/".length) >= anchorRelative);
  if (untracked.length) throw new Error(`untracked migration inputs must be staged and explicitly revalidated: ${untracked.join(", ")}`);
  return [...result.entries()].sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
}

function readIndexedBlob(root, oid) {
  return git(root, ["cat-file", "blob", oid], { encoding: "buffer" });
}

function inventory(root) {
  const indexed = indexedMigrations(root);
  if (!indexed.some(([path]) => path === anchor)) throw new Error(`coverage anchor is missing from Git index: ${anchor}`);
  return indexed.map(([path, oid]) => {
    const worktreePath = resolve(root, path);
    if (!existsSync(worktreePath)) throw new Error(`indexed migration is missing from the checkout: ${path}`);
    const normalizedOid = git(root, ["hash-object", `--path=${path}`, path], { encoding: "utf8" }).trim();
    if (normalizedOid !== oid) throw new Error(`working migration differs from its indexed Git blob after clean filters: ${path}`);
    const bytes = readIndexedBlob(root, oid);
    return { path, sha256: createHash("sha256").update(bytes).digest("hex") };
  });
}

function buildManifest(root) {
  return {
    format: "clashcookies.dusk-ledger-migration-coverage",
    version: 1,
    anchor,
    migrations: inventory(root),
  };
}

function verify(root, expected = JSON.parse(readFileSync(resolve(root, manifestPath), "utf8"))) {
  if (expected.format !== "clashcookies.dusk-ledger-migration-coverage" || expected.version !== 1 || expected.anchor !== anchor) {
    throw new Error("invalid Dusk ledger migration coverage manifest");
  }
  const actual = inventory(root);
  if (JSON.stringify(actual) !== JSON.stringify(expected.migrations)) {
    const actualPaths = new Set(actual.map((entry) => entry.path));
    const expectedPaths = new Set(expected.migrations.map((entry) => entry.path));
    const changed = actual.filter((entry, index) => JSON.stringify(entry) !== JSON.stringify(expected.migrations[index]));
    const added = actual.filter((entry) => !expectedPaths.has(entry.path)).map((entry) => entry.path);
    const removed = expected.migrations.filter((entry) => !actualPaths.has(entry.path)).map((entry) => entry.path);
    throw new Error([
      "Dusk ledger migration coverage is stale; revalidate the canonical ledger migration and every later migration before updating the inventory.",
      `changed or reordered: ${changed.map((entry) => entry.path).join(", ") || "none"}`,
      `added: ${added.join(", ") || "none"}`,
      `removed: ${removed.join(", ") || "none"}`,
    ].join("\n"));
  }
  return actual.length;
}

function exportCanonicalBlob(root, destination) {
  const indexed = indexedMigrations(root).find(([path]) => path === anchor);
  if (!indexed) throw new Error(`coverage anchor is missing from Git index: ${anchor}`);
  const bytes = readIndexedBlob(root, indexed[1]);
  require("node:fs").writeFileSync(destination, bytes);
  return createHash("sha256").update(bytes).digest("hex");
}

if (require.main === module) {
  try {
    const root = process.cwd();
    if (process.argv[2] === "--export-canonical" && process.argv[3]) {
      verify(root);
      const digest = exportCanonicalBlob(root, process.argv[3]);
      console.log(`Verified indexed canonical migration bytes exported: ${anchor} SHA-256 ${digest}`);
    } else if (process.argv.length === 2) {
      const count = verify(root);
      console.log(`Dusk ledger migration coverage verified: ${count} ordered Git blob SHA-256 digests (anchor and all later migrations).`);
    } else {
      throw new Error("usage: node scripts/check-dusk-ledger-migration-coverage.cjs [--export-canonical <path>]");
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}

module.exports = { anchor, buildManifest, exportCanonicalBlob, indexedMigrations, inventory, verify };
