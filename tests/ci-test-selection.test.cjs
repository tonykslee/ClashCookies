const assert = require("node:assert/strict");
const test = require("node:test");
const { databaseRequired } = require("../scripts/ci-test-selection.cjs");

test("selects PostgreSQL for direct, transitive and newly introduced persistence changes", () => {
  const root = "tests/blacklistClan.postgres.test.ts";
  const files = new Map([
    [root, 'import "./helpers/fakeRetainedObservationDb";'],
    ["tests/helpers/fakeRetainedObservationDb.ts", 'export * from "../../src/Commands";'],
    ["src/Commands.ts", "export {};"],
    ["src/Command.ts", "export {};"],
  ]);
  const read = (path) => files.get(require("node:path").relative(process.cwd(), path).replaceAll("\\", "/"));
  assert.equal(databaseRequired(["src/Commands.ts"], [root], read), true);
  assert.equal(databaseRequired(["tests/helpers/fakeRetainedObservationDb.ts"], [root], read), true);
  assert.equal(databaseRequired(["src/Command.ts"], [root], read), false);
  files.set("src/Command.ts", 'import { Prisma } from "@prisma/client";');
  assert.equal(databaseRequired(["src/Command.ts"], [root], read), true);
});
