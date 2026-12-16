const { createHash } = require("node:crypto");
const { readdirSync, readFileSync, statSync } = require("node:fs");
const { join, posix, resolve } = require("node:path");

const anchor = "prisma/migrations/20261112120000_add_dusk_wallet_ledger_foundation/migration.sql";
const manifestPath = "tests/fixtures/dusk-ledger-migration-coverage.json";

function inventory(root) {
  const migrationsRoot = resolve(root, "prisma/migrations");
  const directories = readdirSync(migrationsRoot)
    .filter((name) => statSync(join(migrationsRoot, name)).isDirectory())
    .filter((name) => `${name}/migration.sql` >= anchor.slice("prisma/migrations/".length))
    .sort();
  return directories.map((name) => {
    const relativePath = `prisma/migrations/${name}/migration.sql`;
    const bytes = readFileSync(resolve(root, relativePath));
    return { path: posix.normalize(relativePath), sha256: createHash("sha256").update(bytes).digest("hex") };
  });
}

function verify(root, expected = JSON.parse(readFileSync(resolve(root, manifestPath), "utf8"))) {
  if (expected.format !== "clashcookies.dusk-ledger-migration-coverage" || expected.version !== 1 || expected.anchor !== anchor) {
    throw new Error("invalid Dusk ledger migration coverage manifest");
  }
  const actual = inventory(root);
  if (!actual.some((entry) => entry.path === anchor)) throw new Error(`coverage anchor is missing: ${anchor}`);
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

if (require.main === module) {
  try {
    const count = verify(process.cwd());
    console.log(`Dusk ledger migration coverage verified: ${count} ordered migration SQL digests (anchor and all later migrations).`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}

module.exports = { anchor, inventory, verify };
