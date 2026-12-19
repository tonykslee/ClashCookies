import { beforeEach, describe, expect, it, vi } from "vitest";

/** In-memory PlayerCurrent and deferment rows, with transactions that roll back on failure. */
const store = vi.hoisted(() => ({
  current: new Map<string, { playerTag: string; currentWeight: number | null }>(),
  deferments: [] as any[],
  failDefermentWrite: false,
  /** What a caller's guard wrote through the transaction (its own decision). */
  marker: null as string | null,
  beforeTransaction: null as null | (() => void),
}));

vi.mock("../src/prisma", () => {
  const defermentModel = (rows: any[]) => ({
    findUnique: vi.fn(async ({ where }: any) => {
      const key = where.scopeKey_playerTag;
      return rows.find((row) => row.scopeKey === key.scopeKey && row.playerTag === key.playerTag) ?? null;
    }),
    updateMany: vi.fn(async ({ where, data }: any) => {
      if (store.failDefermentWrite) throw new Error("db down");
      const found = rows.filter((row) => Object.entries(where).every(([k, v]) => row[k] === v));
      found.forEach((row) => Object.assign(row, data));
      return { count: found.length };
    }),
    create: vi.fn(async ({ data }: any) => {
      if (store.failDefermentWrite) throw new Error("db down");
      if (rows.some((row) => row.scopeKey === data.scopeKey && row.playerTag === data.playerTag)) {
        throw Object.assign(new Error("unique"), { code: "P2002" });
      }
      rows.push({ id: `d${rows.length + 1}`, createdAt: new Date(), ...data });
      return rows.at(-1);
    }),
  });
  const currentModel = {
    findUnique: vi.fn(async ({ where }: any) => store.current.get(where.playerTag) ?? null),
    createMany: vi.fn(async ({ data }: any) => {
      let count = 0;
      for (const row of data) {
        if (!store.current.has(row.playerTag)) {
          store.current.set(row.playerTag, { ...row });
          count += 1;
        }
      }
      return { count };
    }),
    updateMany: vi.fn(async ({ where, data }: any) => {
      const row = store.current.get(where.playerTag);
      if (!row || row.currentWeight !== where.currentWeight) return { count: 0 };
      Object.assign(row, data);
      return { count: 1 };
    }),
  };
  const client = () => ({
    $queryRaw: vi.fn(async () => []),
    clanNotifyConfig: { findMany: vi.fn(async () => []) },
    trackedClan: { findMany: vi.fn(async () => []) },
    currentWar: { findMany: vi.fn(async () => []) },
    playerCurrent: currentModel,
    weightInputDeferment: defermentModel(store.deferments),
    marker: { set: (value: string) => void (store.marker = value) },
  });
  const prisma: any = {
    ...client(),
    $transaction: vi.fn(async (work: any) => {
      store.beforeTransaction?.();
      const savedCurrent = new Map([...store.current].map(([k, v]) => [k, { ...v }]));
      const savedDeferments = store.deferments.map((row) => ({ ...row }));
      const savedMarker = store.marker;
      try {
        return await work(client());
      } catch (error) {
        store.current.clear();
        savedCurrent.forEach((v, k) => store.current.set(k, v));
        store.deferments.splice(0, store.deferments.length, ...savedDeferments);
        store.marker = savedMarker;
        throw error;
      }
    }),
  };
  return { prisma };
});

vi.mock("../src/services/PlayerCurrentService", () => ({
  playerCurrentService: {
    // Profile fields only, weight always null: it may only ever INSERT a missing row.
    buildProfileOnlyInsert: vi.fn(({ playerTag }: any) => ({ playerTag, playerName: "Alpha", currentWeight: null })),
    // The old refresh wrote a full row, weight included, from a stale read; it must not be used.
    upsertPlayerCurrentFromLivePlayer: vi.fn(async () => {
      throw new Error("must not refresh PlayerCurrent outside the transaction");
    }),
  },
}));

import {
  commitWeightEntryAtomically,
  readWeightEntryVersion,
} from "../src/services/WeightInputDefermentService";

const TAG = "#PYLQGRJC";
const coc = { getPlayerRaw: vi.fn(async () => ({ tag: TAG })) } as any;
const base = { guildId: "g", channelId: null, playerTag: TAG, deferredWeight: 135000, cocService: coc };
const version = (read: Awaited<ReturnType<typeof readWeightEntryVersion>>) => ({ expected: read });

beforeEach(() => {
  store.current.clear();
  store.deferments.splice(0);
  store.failDefermentWrite = false;
  store.marker = null;
  store.beforeTransaction = null;
  coc.getPlayerRaw.mockImplementation(async () => ({ tag: TAG }));
});

describe("atomic weight entry", () => {
  it("writes the deferment without recording it as a PlayerCurrent weight", async () => {
    const result = await commitWeightEntryAtomically({ ...base, ...version(await readWeightEntryVersion(base)) });
    expect(result).toMatchObject({ outcome: "committed", result: { outcome: "created" } });
    expect(store.current.get(TAG)?.currentWeight ?? null).toBeNull();
    expect(store.deferments).toHaveLength(1);
    expect(store.deferments[0]).toMatchObject({ deferredWeight: 135000, status: "open" });
  });

  it("changes nothing when the deferment write fails after the fallback weight was set", async () => {
    const expected = await readWeightEntryVersion(base);
    store.failDefermentWrite = true;
    const result = await commitWeightEntryAtomically({ ...base, expected });
    expect(result.outcome).toBe("write_failed");
    expect(store.current.get(TAG)?.currentWeight ?? null).toBeNull();
    expect(store.deferments).toHaveLength(0);
  });

  it("updates an existing entry only if it is still the one that was read", async () => {
    store.current.set(TAG, { playerTag: TAG, currentWeight: 100000 });
    store.deferments.push({ id: "d1", scopeKey: "guild:g", playerTag: TAG, deferredWeight: 100000, status: "open" });
    const expected = await readWeightEntryVersion(base);
    expect(expected).toMatchObject({ deferment: { deferredWeight: 100000, status: "open" }, currentWeight: 100000 });

    const first = await commitWeightEntryAtomically({ ...base, expected });
    expect(first).toMatchObject({ outcome: "committed", result: { outcome: "updated" } });
    // A second commit against the same, now stale, version is refused and changes nothing.
    const second = await commitWeightEntryAtomically({ ...base, deferredWeight: 90000, expected });
    expect(second.outcome).toBe("entry_changed");
    expect(store.deferments[0].deferredWeight).toBe(135000);
    expect(store.current.get(TAG)?.currentWeight).toBe(100000);
  });

  it("refuses to overwrite a newer entry made after the version was read, and rolls everything back", async () => {
    const expected = await readWeightEntryVersion(base);
    store.beforeTransaction = () => {
      store.deferments.push({ id: "d9", scopeKey: "guild:g", playerTag: TAG, deferredWeight: 160000, status: "open" });
    };
    const result = await commitWeightEntryAtomically({ ...base, expected });
    expect(result.outcome).toBe("entry_changed");
    expect(store.deferments).toHaveLength(1);
    expect(store.deferments[0].deferredWeight).toBe(160000);
    expect(store.current.get(TAG)?.currentWeight ?? null).toBeNull();
  });

  it("refuses a stale confirmation after the cached weight changes without rewriting it", async () => {
    store.current.set(TAG, { playerTag: TAG, currentWeight: 100000 });
    const expected = await readWeightEntryVersion(base);
    store.beforeTransaction = () => {
      store.current.get(TAG)!.currentWeight = 110000;
    };
    const result = await commitWeightEntryAtomically({ ...base, expected });
    expect(result.outcome).toBe("entry_changed");
    expect(store.current.get(TAG)?.currentWeight).toBe(110000);
    expect(store.deferments).toHaveLength(0);
  });

  it("never rewrites a weight another writer set while the live profile was being fetched", async () => {
    store.current.set(TAG, { playerTag: TAG, currentWeight: 100000 });
    const expected = await readWeightEntryVersion(base);
    // A concurrent refresh or entry lands during the network step, before the transaction.
    coc.getPlayerRaw.mockImplementation(async () => {
      store.current.get(TAG)!.currentWeight = 118000;
      return { tag: TAG };
    });
    const result = await commitWeightEntryAtomically({ ...base, expected });
    expect(result.outcome).toBe("entry_changed");
    expect(store.current.get(TAG)?.currentWeight).toBe(118000);
    expect(store.deferments).toHaveLength(0);
    const { playerCurrentService } = await import("../src/services/PlayerCurrentService");
    expect(playerCurrentService.upsertPlayerCurrentFromLivePlayer).not.toHaveBeenCalled();
  });

  it("creates a missing row inside the transaction, so a rolled-back commit leaves none", async () => {
    store.failDefermentWrite = true;
    const expected = await readWeightEntryVersion(base);
    expect((await commitWeightEntryAtomically({ ...base, expected })).outcome).toBe("write_failed");
    expect(store.current.has(TAG)).toBe(false);
  });

  it("runs the caller's guard first; a declined guard writes nothing", async () => {
    const expected = await readWeightEntryVersion(base);
    const guard = vi.fn(async () => "stale");
    const result = await commitWeightEntryAtomically({ ...base, expected, guard });
    expect(result).toMatchObject({ outcome: "declined", reason: "stale" });
    expect(store.deferments).toHaveLength(0);
    expect(store.current.get(TAG)?.currentWeight ?? null).toBeNull();
  });

  it("keeps the guard's own decision and the weight together: a failed write undoes both", async () => {
    const expected = await readWeightEntryVersion(base);
    store.failDefermentWrite = true;
    const guard = vi.fn(async (tx: any) => {
      tx.marker.set("approved");
      return null;
    });
    const result = await commitWeightEntryAtomically({ ...base, expected, guard });
    expect(guard).toHaveBeenCalled();
    expect(result.outcome).toBe("write_failed");
    expect(store.marker).toBeNull();
    expect(store.deferments).toHaveLength(0);

    store.failDefermentWrite = false;
    const retry = await commitWeightEntryAtomically({ ...base, expected, guard });
    expect(retry.outcome).toBe("committed");
    expect(store.marker).toBe("approved");
  });

  it.each([
    ["not found", async () => null, "player_profile_not_found"],
    ["a failed lookup", async () => { throw new Error("coc down"); }, "player_profile_lookup_failed"],
  ])("writes nothing for %s", async (_name, lookup, outcome) => {
    coc.getPlayerRaw.mockImplementation(lookup as any);
    const result = await commitWeightEntryAtomically({ ...base, expected: await readWeightEntryVersion(base) });
    expect(result.outcome).toBe(outcome);
    expect(store.deferments).toHaveLength(0);
    expect(store.current.get(TAG)?.currentWeight ?? null).toBeNull();
  });

  it("refuses when the scope changed since the version was read", async () => {
    const expected = { ...(await readWeightEntryVersion(base)), scopeKey: "guild:other" };
    expect((await commitWeightEntryAtomically({ ...base, expected })).outcome).toBe("entry_changed");
  });
});
