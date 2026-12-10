import { vi } from "vitest";

type FakeRow = { id: string };

/** Purpose: emulate the paged header query, the batched detail query and the catalog read. */
export function fakeRetainedObservationDb(rows: readonly unknown[], catalog: readonly unknown[] = []) {
  const typed = rows as readonly FakeRow[];
  const byId = new Map(typed.map((row) => [row.id, row]));
  const sorted = [...typed].sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
  const findMany = vi.fn(async (args: { where: { id?: { in?: string[]; gt?: string } }; take?: number }) => {
    if (args.where.id?.in) return args.where.id.in.flatMap((id) => byId.get(id) ?? []);
    const after = args.where.id?.gt;
    const start = after === undefined ? 0 : sorted.findIndex((row) => row.id > after);
    return start < 0 ? [] : sorted.slice(start, start + (args.take ?? sorted.length));
  });
  const catalogFindMany = vi.fn(async () => [...catalog]);
  return {
    findMany,
    catalogFindMany,
    db: { fwaWarMembersObservation: { findMany }, fwaClanCatalog: { findMany: catalogFindMany } } as never,
  };
}
