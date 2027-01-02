import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const schemaPath = fileURLToPath(new URL("../prisma/schema.prisma", import.meta.url));
const migrationPath = fileURLToPath(new URL(
  "../prisma/migrations/20270102050000_add_roster_continuation_message_ids/migration.sql",
  import.meta.url,
));

describe("roster continuation message migration", () => {
  it("adds an empty non-null message ID array so existing posts remain valid", () => {
    const schema = readFileSync(schemaPath, "utf8");
    const migration = readFileSync(migrationPath, "utf8");
    const roster = schema.match(/model Roster \{([\s\S]*?)\n\}/)?.[1] ?? "";

    expect(roster).toMatch(/postedContinuationMessageIds\s+String\[\]\s+@default\(\[\]\)/);
    expect(migration).toContain('ADD COLUMN "postedContinuationMessageIds" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];');
    expect(migration).not.toContain("DROP COLUMN");
  });
});
