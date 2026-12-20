import { beforeEach, describe, expect, it, vi } from "vitest";

const prismaMock = vi.hoisted(() => ({
  playerCurrent: { findMany: vi.fn(), updateMany: vi.fn(), createMany: vi.fn() },
  fwaPlayerCatalog: { findMany: vi.fn() },
  fwaClanMemberCurrent: { findMany: vi.fn() },
  externalPlayerWeightCurrent: { findMany: vi.fn() },
  weightInputDeferment: { findMany: vi.fn() },
}));

vi.mock("../src/prisma", () => ({ prisma: prismaMock }));
vi.mock("../src/services/TodoSnapshotService", () => ({
  todoSnapshotService: { listSnapshotsByPlayerTags: vi.fn().mockResolvedValue([]) },
}));

import { resolveLinkListDisplayWeightsByPlayerTags } from "../src/services/LinkListWeightService";
import { playerCurrentService } from "../src/services/PlayerCurrentService";

const tag = "#PYLQ0289";
const catalogSyncedAt = new Date("2026-04-01T00:00:00.000Z");
let row: Record<string, unknown>;

/** Run the real refresh entry point against a catalog row synced at the given time. */
async function refresh(latestKnownWeight: number | null, lastSyncedAt: Date) {
  prismaMock.fwaPlayerCatalog.findMany.mockResolvedValue([
    { playerTag: tag, latestName: "Alpha", latestTownHall: 16, latestKnownWeight, lastSeenAt: lastSyncedAt, lastSyncedAt },
  ]);
  await playerCurrentService.resolveCurrentPlayersForTags({ playerTags: [tag] });
}

/**
 * Refresh the stored row while the catalog has a weight, then read it through `/link list` after
 * the catalog weight is gone and the 180000 defer has been cleared.
 */
async function hydrateThenResolveLinkList() {
  await refresh(170000, catalogSyncedAt);
  prismaMock.fwaPlayerCatalog.findMany.mockResolvedValue([]);
  prismaMock.weightInputDeferment.findMany.mockImplementation(async (args: { where: { status: unknown } }) =>
    args.where.status === "open" ? [] : [{ playerTag: tag, deferredWeight: 180000 }],
  );
  return (await resolveLinkListDisplayWeightsByPlayerTags({ guildId: "guild-1", playerTagsInOrder: [tag] })).get(tag);
}

describe("PlayerCurrent weight provenance across FWA hydration", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    row = { playerTag: tag, currentWeight: null, currentWeightSource: null, currentWeightMeasuredAt: null };
    prismaMock.playerCurrent.findMany.mockImplementation(async () => [{ ...row }]);
    prismaMock.playerCurrent.updateMany.mockImplementation(async (args: { data: Record<string, unknown> }) => {
      Object.assign(row, args.data);
      return { count: 1 };
    });
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([]);
    prismaMock.externalPlayerWeightCurrent.findMany.mockResolvedValue([]);
  });

  it("does not label a cleared legacy defer weight as FWA evidence", async () => {
    row.currentWeight = 180000;

    const resolved = await hydrateThenResolveLinkList();

    expect(row).toMatchObject({ currentWeight: 180000, currentWeightSource: null, currentWeightMeasuredAt: null });
    expect(resolved).toMatchObject({ weight: null, status: "unknown" });
  });

  it("keeps an unrelated last-known weight that has no recorded source", async () => {
    row.currentWeight = 150000;

    const resolved = await hydrateThenResolveLinkList();

    expect(resolved).toMatchObject({ weight: 150000, source: "PlayerCurrent", provenance: "unknown", status: "last_known" });
  });

  it("keeps a sourced last-known weight that equals a cleared defer", async () => {
    Object.assign(row, { currentWeight: 180000, currentWeightSource: "FWA", currentWeightMeasuredAt: catalogSyncedAt });

    const resolved = await hydrateThenResolveLinkList();

    expect(resolved).toMatchObject({ weight: 180000, source: "PlayerCurrent", provenance: "recorded", status: "last_known" });
  });

  it("still records FWA source and time when FWA supplies the missing weight", async () => {
    const resolved = await hydrateThenResolveLinkList();

    expect(row).toMatchObject({ currentWeight: 170000, currentWeightSource: "FWA", currentWeightMeasuredAt: catalogSyncedAt });
    expect(resolved).toMatchObject({ weight: 170000, source: "PlayerCurrent", status: "last_known" });
  });

  it("stores a new FWA weight with that supply's source and time, not leftover metadata", async () => {
    Object.assign(row, { currentWeightSource: "manual-import", currentWeightMeasuredAt: new Date("2025-01-01T00:00:00.000Z") });

    await refresh(170000, catalogSyncedAt);

    expect(row).toMatchObject({ currentWeight: 170000, currentWeightSource: "FWA", currentWeightMeasuredAt: catalogSyncedAt });
  });

  it("does not date a later FWA weight from an earlier refresh that had none", async () => {
    const emptySyncedAt = new Date("2026-03-01T00:00:00.000Z");

    await refresh(null, emptySyncedAt);
    expect(row).toMatchObject({ currentWeight: null, currentWeightSource: null, currentWeightMeasuredAt: null });
    await refresh(170000, catalogSyncedAt);

    expect(row).toMatchObject({ currentWeight: 170000, currentWeightSource: "FWA", currentWeightMeasuredAt: catalogSyncedAt });
  });

  it.each([
    { label: "unsourced", source: null, measuredAt: null },
    { label: "sourced but undated", source: "manual-import", measuredAt: null },
    { label: "sourced and dated", source: "FWA", measuredAt: new Date("2026-01-01T00:00:00.000Z") },
  ])("leaves a retained $label weight as it was when FWA has a different one", async ({ source, measuredAt }) => {
    Object.assign(row, { currentWeight: 150000, currentWeightSource: source, currentWeightMeasuredAt: measuredAt });

    await refresh(170000, catalogSyncedAt);

    expect(prismaMock.playerCurrent.updateMany).toHaveBeenCalled();
    expect(row).toMatchObject({ currentWeight: 150000, currentWeightSource: source, currentWeightMeasuredAt: measuredAt });
  });
});
