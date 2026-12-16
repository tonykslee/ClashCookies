import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { anchor, inventory, verify } = require("../scripts/check-dusk-ledger-migration-coverage.cjs") as {
  anchor: string;
  inventory: (root: string) => Array<{ path: string; sha256: string }>;
  verify: (root: string, expected: { format: string; version: number; anchor: string; migrations: Array<{ path: string; sha256: string }> }) => number;
};

const roots: string[] = [];

function fixture(): string {
  const root = mkdtempSync(join(tmpdir(), "dusk-ledger-migration-coverage-"));
  roots.push(root);
  const anchorPath = join(root, anchor);
  const laterPath = join(root, "prisma/migrations/20261115120000_later/migration.sql");
  mkdirSync(join(root, "prisma/migrations/20261112120000_add_dusk_wallet_ledger_foundation"), { recursive: true });
  mkdirSync(join(root, "prisma/migrations/20261115120000_later"), { recursive: true });
  writeFileSync(anchorPath, "canonical ledger migration\n");
  writeFileSync(laterPath, "later migration\n");
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("Dusk ledger migration coverage inventory", () => {
  it("accepts an explicitly reviewed ordered path and digest inventory", () => {
    const root = fixture();
    const expected = { format: "clashcookies.dusk-ledger-migration-coverage", version: 1, anchor, migrations: inventory(root) };
    expect(verify(root, expected)).toBe(2);
  });

  it("requires revalidation when the canonical ledger migration changes", () => {
    const root = fixture();
    const expected = { format: "clashcookies.dusk-ledger-migration-coverage", version: 1, anchor, migrations: inventory(root) };
    writeFileSync(join(root, anchor), "changed canonical ledger migration\n");
    expect(() => verify(root, expected)).toThrow(/coverage is stale/);
  });

  it("requires revalidation when a later migration changes", () => {
    const root = fixture();
    const expected = { format: "clashcookies.dusk-ledger-migration-coverage", version: 1, anchor, migrations: inventory(root) };
    writeFileSync(join(root, "prisma/migrations/20261115120000_later/migration.sql"), "changed later migration\n");
    expect(() => verify(root, expected)).toThrow(/coverage is stale/);
  });

  it("requires revalidation when a later migration is added", () => {
    const root = fixture();
    const expected = { format: "clashcookies.dusk-ledger-migration-coverage", version: 1, anchor, migrations: inventory(root) };
    const later = join(root, "prisma/migrations/20261116120000_added_later/migration.sql");
    mkdirSync(join(root, "prisma/migrations/20261116120000_added_later"), { recursive: true });
    writeFileSync(later, "new later migration\n");
    expect(() => verify(root, expected)).toThrow(/coverage is stale/);
  });
});
