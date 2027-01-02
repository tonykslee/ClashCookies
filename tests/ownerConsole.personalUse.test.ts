import { describe, expect, it, vi } from "vitest";
import { readPersonalUse, type PersonalUseDb } from "../src/services/platformPolicy/PersonalUseReader";

/** What the reader makes of the database's totals. Which rows count is proved against PostgreSQL. */
const NOW = new Date("2027-03-10T12:00:00.000Z");
const at = new Date("2027-03-09T08:00:00.000Z");
const row = (command: string | null, place: string | null, people: number, uses: number, failed: number) =>
  ({ command, place, people, uses, failed, lastUsedAt: uses ? at : null });
const none = { people: 0, uses: 0, failed: 0, lastUsedAt: null };

function fakeDb(rows: unknown[] = [row(null, null, 0, 0, 0)], servers: unknown[] = [{ guildId: "1" }]) {
  const queries: Array<{ values: unknown[] }> = [];
  const db = {
    platformPolicyGuild: { findMany: vi.fn().mockResolvedValue(servers) },
    $queryRaw: vi.fn(async (query: { values: unknown[] }) => (queries.push(query), rows)),
  };
  return { db: db as unknown as PersonalUseDb, queries, fake: db };
}

describe("personal command use", () => {
  it("lists every personal command, with each place and the people counted once", async () => {
    const { db } = fakeDb([
      row("todo", "direct", 2, 7, 1),
      row("todo", "server", 2, 3, 0),
      row("todo", null, 3, 10, 1),
      row("potion", "server", 1, 1, 0),
      row("potion", null, 1, 1, 0),
      row(null, null, 3, 11, 1),
    ]);
    const { use } = await readPersonalUse(db, NOW);
    expect(use?.people).toBe(3);
    expect(use?.commands).toEqual([
      {
        command: "todo",
        total: { people: 3, uses: 10, failed: 1, lastUsedAt: at },
        direct: { people: 2, uses: 7, failed: 1, lastUsedAt: at },
        server: { people: 2, uses: 3, failed: 0, lastUsedAt: at },
      },
      {
        command: "potion",
        total: { people: 1, uses: 1, failed: 0, lastUsedAt: at },
        direct: none,
        server: { people: 1, uses: 1, failed: 0, lastUsedAt: at },
      },
      { command: "account", total: none, direct: none, server: none },
    ]);
  });

  it("reads the last 30 days, and nothing from before personal use began", async () => {
    const later = fakeDb();
    expect((await readPersonalUse(later.db, NOW)).since).toEqual(new Date("2027-02-08T12:00:00.000Z"));
    expect(later.queries[0].values).toContain("2027-02-08T12:00:00.000Z");

    const early = fakeDb();
    const first = new Date("2026-12-28T00:00:00.000Z");
    expect((await readPersonalUse(early.db, new Date("2027-01-02T00:00:00.000Z"))).since).toEqual(first);
    expect(early.queries[0].values).toContain(first.toISOString());
  });

  it("is unknown, not zero, when server use cannot be told apart or the use cannot be read", async () => {
    const noServers = fakeDb(undefined, []);
    expect((await readPersonalUse(noServers.db, NOW)).use).toBeNull();
    expect(noServers.fake.$queryRaw).not.toHaveBeenCalled();

    const unreadable = fakeDb();
    unreadable.fake.platformPolicyGuild.findMany.mockRejectedValue(new Error("permission denied"));
    expect((await readPersonalUse(unreadable.db, NOW)).use).toBeNull();

    const refused = fakeDb();
    refused.fake.$queryRaw.mockRejectedValue(new Error("permission denied"));
    expect((await readPersonalUse(refused.db, NOW)).use).toBeNull();
  });
});
