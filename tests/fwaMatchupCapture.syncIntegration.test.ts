import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FwaTrackedClanWarRosterSyncService } from "../src/services/fwa-feeds/FwaTrackedClanWarRosterSyncService";
import { FwaWarMembersSyncService } from "../src/services/fwa-feeds/FwaWarMembersSyncService";
import { evaluateFwaWarMembersSourceEvidence } from "../src/services/fwa-feeds/FwaWarMembersSourceEvidence";

const txMock = vi.hoisted(() => ({
  $executeRaw: vi.fn(),
  fwaWarMemberCurrent: { deleteMany: vi.fn(), upsert: vi.fn() },
  fwaPlayerCatalog: { upsert: vi.fn() },
  playerLink: { findMany: vi.fn(), updateMany: vi.fn() },
  fwaWarMembersObservation: { upsert: vi.fn() },
  fwaWarMembersObservationEvidence: { upsert: vi.fn() },
  fwaWarMembersObservationMember: { createMany: vi.fn() },
  fwaMatchupSighting: { findFirst: vi.fn(), update: vi.fn(), create: vi.fn() },
  fwaClanCatalog: { findMany: vi.fn() },
  blacklistClan: { findMany: vi.fn() },
}));

const prismaMock = vi.hoisted(() => ({
  fwaFeedSyncState: { findUnique: vi.fn(), upsert: vi.fn() },
  trackedClan: { findUnique: vi.fn() },
  $transaction: vi.fn(async (callback: (tx: typeof txMock) => Promise<unknown>) => callback(txMock)),
}));

vi.mock("../src/prisma", () => ({ prisma: prismaMock }));

function rows50() {
  return Array.from({ length: 50 }, (_, index) => ({
    clanTag: "#AAA111",
    playerTag: `#P${index + 1}`,
    playerName: `Player ${index + 1}`,
    position: index + 1,
    townHall: 17,
    weight: 150000,
    opponentTag: "#PPP111",
    opponentName: "Opponent",
    attacks: 0,
    defender1Tag: null, defender1Name: null, defender1TownHall: null, defender1Position: null,
    stars1: null, destructionPercentage1: null,
    defender2Tag: null, defender2Name: null, defender2TownHall: null, defender2Position: null,
    stars2: null, destructionPercentage2: null,
  }));
}

function clientFor(rows: ReturnType<typeof rows50>) {
  const evidence = evaluateFwaWarMembersSourceEvidence({
    clanTag: "#AAA111",
    sourceUrl: "https://fwastats.com/Clan/AAA111/WarMembers.json?warNo=1",
    sourceWarNo: 1,
    rawPayloadIsArray: true,
    rawRows: rows.map((row) => ({
      tag: row.playerTag, name: row.playerName, position: row.position, townHall: row.townHall,
      weight: row.weight, opponentTag: row.opponentTag, opponentName: row.opponentName, attacks: row.attacks,
    })),
    acceptedRows: rows,
    observedAt: new Date("2026-12-12T00:00:00.000Z"),
    ingestedAt: new Date("2026-12-12T00:00:01.000Z"),
  });
  return { fetchWarMembersEvidence: vi.fn().mockResolvedValue({ ...evidence, rows }) } as any;
}

describe("matchup capture inside the WarMembers sync", () => {
  const originalFlag = process.env.FWA_MATCHUP_CAPTURE_ENABLED;
  const originalMode = process.env.POLLING_MODE;

  beforeEach(() => {
    vi.clearAllMocks();
    prismaMock.fwaFeedSyncState.findUnique.mockResolvedValue(null);
    prismaMock.trackedClan.findUnique.mockResolvedValue(null);
    txMock.fwaWarMemberCurrent.deleteMany.mockResolvedValue({ count: 0 });
    txMock.playerLink.findMany.mockResolvedValue([]);
    txMock.fwaWarMembersObservation.upsert.mockResolvedValue({ id: "obs-1" });
    txMock.fwaMatchupSighting.findFirst.mockResolvedValue(null);
    txMock.fwaMatchupSighting.create.mockResolvedValue({ id: "s1" });
    txMock.fwaClanCatalog.findMany.mockResolvedValue([]);
    txMock.blacklistClan.findMany.mockResolvedValue([]);
    vi.spyOn(FwaTrackedClanWarRosterSyncService.prototype, "syncClan").mockResolvedValue({} as any);
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (originalFlag === undefined) delete process.env.FWA_MATCHUP_CAPTURE_ENABLED;
    else process.env.FWA_MATCHUP_CAPTURE_ENABLED = originalFlag;
    if (originalMode === undefined) delete process.env.POLLING_MODE;
    else process.env.POLLING_MODE = originalMode;
  });

  it("writes nothing while the flag is off (the default)", async () => {
    delete process.env.FWA_MATCHUP_CAPTURE_ENABLED;
    const result = await new FwaWarMembersSyncService(clientFor(rows50())).syncClan("#AAA111", { force: true });
    expect(result.status).toBe("SUCCESS");
    expect(txMock.fwaMatchupSighting.findFirst).not.toHaveBeenCalled();
    expect(txMock.fwaMatchupSighting.create).not.toHaveBeenCalled();
  });

  it("records a sighting against the stored observation, using the previous successful fetch time", async () => {
    process.env.FWA_MATCHUP_CAPTURE_ENABLED = "true";
    delete process.env.POLLING_MODE;
    const previous = new Date("2026-12-11T06:00:00.000Z");
    prismaMock.fwaFeedSyncState.findUnique.mockResolvedValue({ lastSuccessAt: previous, lastContentHash: "x" });
    const now = new Date("2026-12-12T00:00:00.000Z");
    const result = await new FwaWarMembersSyncService(clientFor(rows50())).syncClan("#AAA111", { force: true, now });
    expect(result.status).toBe("SUCCESS");
    expect(txMock.fwaMatchupSighting.create).toHaveBeenCalledTimes(1);
    expect(txMock.fwaMatchupSighting.create.mock.calls[0][0].data).toMatchObject({
      clanTag: "#AAA111",
      opponentTag: "#PPP111",
      observationId: "obs-1",
      firstSeenAt: now,
      lastSeenAt: now,
      previousFetchAt: previous,
    });
  });

  it("still records a sighting when the roster is unchanged (repeat fetch of an identical roster)", async () => {
    process.env.FWA_MATCHUP_CAPTURE_ENABLED = "true";
    const rows = rows50();
    const first = await new FwaWarMembersSyncService(clientFor(rows)).syncClan("#AAA111", { force: true });
    prismaMock.fwaFeedSyncState.findUnique.mockResolvedValue({ lastContentHash: first.contentHash });
    txMock.fwaMatchupSighting.findFirst.mockClear();
    const second = await new FwaWarMembersSyncService(clientFor(rows)).syncClan("#AAA111", { force: true });
    expect(second.status).toBe("NOOP");
    expect(txMock.fwaMatchupSighting.findFirst).toHaveBeenCalledTimes(1);
  });

  it("a capture failure is logged and never fails or rolls back the roster sync", async () => {
    process.env.FWA_MATCHUP_CAPTURE_ENABLED = "true";
    txMock.fwaMatchupSighting.findFirst.mockRejectedValue(new Error("db unavailable"));
    const result = await new FwaWarMembersSyncService(clientFor(rows50())).syncClan("#AAA111", { force: true });
    expect(result.status).toBe("SUCCESS");
    expect(txMock.fwaWarMemberCurrent.upsert).toHaveBeenCalled();
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("event=matchup_sighting_failed"));
    expect(prismaMock.fwaFeedSyncState.upsert).toHaveBeenCalled();
  });

  it("writes nothing on a mirror runtime", async () => {
    process.env.FWA_MATCHUP_CAPTURE_ENABLED = "true";
    process.env.POLLING_MODE = "mirror";
    await new FwaWarMembersSyncService(clientFor(rows50())).syncClan("#AAA111", { force: true });
    expect(txMock.fwaMatchupSighting.findFirst).not.toHaveBeenCalled();
    expect(txMock.fwaMatchupSighting.create).not.toHaveBeenCalled();
  });

  it("does not capture for clients that supply no source evidence", async () => {
    process.env.FWA_MATCHUP_CAPTURE_ENABLED = "true";
    const rows = rows50();
    const client = { fetchWarMembers: vi.fn().mockResolvedValue(rows) } as any;
    await new FwaWarMembersSyncService(client).syncClan("#AAA111", { force: true });
    expect(txMock.fwaMatchupSighting.findFirst).not.toHaveBeenCalled();
  });
});
