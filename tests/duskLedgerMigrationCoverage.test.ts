import { afterEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const { anchor, buildManifest, inventory, verify } = require("../scripts/check-dusk-ledger-migration-coverage.cjs") as {
  anchor: string;
  buildManifest: (root: string) => { format: string; version: number; anchor: string; migrations: Array<{ path: string; sha256: string }> };
  inventory: (root: string) => Array<{ path: string; sha256: string }>;
  verify: (root: string, expected: { format: string; version: number; anchor: string; migrations: Array<{ path: string; sha256: string }> }) => number;
};

const roots: string[] = [];
const laterPath = "prisma/migrations/20261115120000_later/migration.sql";

function git(root: string, args: string[]): string {
  return execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
}

function commit(root: string, paths: string[], message: string): void {
  git(root, ["add", "--", ...paths]);
  git(root, ["commit", "--quiet", "-m", message]);
}

function fixture(): string {
  const root = mkdtempSync(join(tmpdir(), "dusk-ledger-migration-coverage-"));
  roots.push(root);
  git(root, ["init", "--quiet"]);
  git(root, ["config", "user.name", "Coverage Test"]);
  git(root, ["config", "user.email", "coverage-test@example.invalid"]);
  git(root, ["config", "core.autocrlf", "false"]);
  mkdirSync(join(root, dirname(anchor)), { recursive: true });
  mkdirSync(join(root, dirname(laterPath)), { recursive: true });
  writeFileSync(join(root, ".gitattributes"), "*.sql text\n");
  writeFileSync(join(root, anchor), "canonical ledger migration\n");
  writeFileSync(join(root, laterPath), "later migration\n");
  commit(root, [".gitattributes", anchor, laterPath], "baseline");
  return root;
}

function manifest(root: string) {
  return buildManifest(root);
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("Dusk ledger migration coverage inventory", () => {
  it("produces identical digests for LF and CRLF checkouts of the same Git tree", () => {
    const lfRoot = fixture();
    const crlfRoot = mkdtempSync(join(tmpdir(), "dusk-ledger-crlf-checkout-"));
    roots.push(crlfRoot);
    execFileSync("git", ["-c", "core.autocrlf=true", "clone", "--quiet", lfRoot, crlfRoot]);

    const lfInventory = inventory(lfRoot);
    const crlfInventory = inventory(crlfRoot);
    const crlfBytes = readFileSync(join(crlfRoot, anchor));
    expect(crlfBytes.includes(Buffer.from("\r\n"))).toBe(true);
    expect(git(lfRoot, ["rev-parse", "HEAD^{tree}"])).toBe(git(crlfRoot, ["rev-parse", "HEAD^{tree}"]));
    expect(crlfInventory).toEqual(lfInventory);
    expect(verify(crlfRoot, manifest(lfRoot))).toBe(2);
  });

  it("requires revalidation when a canonical SQL change is committed", () => {
    const root = fixture();
    const expected = manifest(root);
    writeFileSync(join(root, anchor), "changed canonical ledger migration\n");
    commit(root, [anchor], "change canonical migration");
    expect(() => verify(root, expected)).toThrow(/coverage is stale/);
  });

  it("requires revalidation when a later migration changes", () => {
    const root = fixture();
    const expected = manifest(root);
    writeFileSync(join(root, laterPath), "changed later migration\n");
    commit(root, [laterPath], "change later migration");
    expect(() => verify(root, expected)).toThrow(/coverage is stale/);
  });

  it("requires revalidation when a later migration is added", () => {
    const root = fixture();
    const expected = manifest(root);
    const addedPath = "prisma/migrations/20261116120000_added_later/migration.sql";
    mkdirSync(join(root, dirname(addedPath)), { recursive: true });
    writeFileSync(join(root, addedPath), "new later migration\n");
    commit(root, [addedPath], "add later migration");
    expect(() => verify(root, expected)).toThrow(/coverage is stale/);
  });

  it("requires revalidation when a later migration is removed", () => {
    const root = fixture();
    const expected = manifest(root);
    git(root, ["rm", "--quiet", "--", laterPath]);
    git(root, ["commit", "--quiet", "-m", "remove later migration"]);
    expect(() => verify(root, expected)).toThrow(/coverage is stale/);
  });
});
