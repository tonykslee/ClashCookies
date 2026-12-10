import { vi } from "vitest";

type FakeRow = { id: string };

/** Purpose: list every observed clan as active when a test does not care about the catalog. */
function catalogFor(rows: readonly unknown[]) {
  const tags = new Set((rows as readonly { clanTag: string }[]).map((row) => row.clanTag));
  return [...tags].map((clanTag) => ({ clanTag, weightSubmitDate: null, lastSeenAt: new Date("2026-11-20T00:00:00.000Z") }));
}

/** Purpose: emulate the paged header query, the batched detail query and the catalog read. */
export function fakeRetainedObservationDb(rows: readonly unknown[], catalog: readonly unknown[] = catalogFor(rows)) {
  const typed = rows as readonly FakeRow[];
  const byId = new Map(typed.map((row) => [row.id, row]));
  const sorted = [...typed].sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
  const findMany = vi.fn(async (args: { where: { id?: { in?: string[]; gt?: string } }; take?: number }) => {
    if (args.where.id?.in) return args.where.id.in.flatMap((id) => byId.get(id) ?? []);
    const after = args.where.id?.gt;
    const start = after === undefined ? 0 : sorted.findIndex((row) => row.id > after);
    return start < 0 ? [] : sorted.slice(start, start + (args.take ?? sorted.length));
  });
  const catalogFindMany = vi.fn(async (_args?: unknown) => [...catalog]);
  return {
    findMany,
    catalogFindMany,
    db: { fwaWarMembersObservation: { findMany }, fwaClanCatalog: { findMany: catalogFindMany } } as never,
  };
}
