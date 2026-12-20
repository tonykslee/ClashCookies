import { beforeEach, describe, expect, it, vi } from "vitest";

const prismaMock = vi.hoisted(() => ({
  currentWar: { findFirst: vi.fn() },
  fwaTrackedClanWarRosterCurrent: { findFirst: vi.fn() },
  clanPointsSync: { findMany: vi.fn() },
}));

vi.mock("../src/prisma", () => ({ prisma: prismaMock }));

import { loadFwaBasesCurrentRosterEvidence } from "../src/services/fwa/FwaBasesRosterEvidence";

const startTime = new Date("2026-06-13T18:00:00.000Z");
const prepStartTime = new Date("2026-06-12T18:00:00.000Z");
const observedAt = new Date("2026-06-13T19:00:00.000Z");

function arrangeEvidence(overrides?: {
  currentWar?: Record<string, unknown>;
  roster?: Record<string, unknown>;
}) {
  prismaMock.currentWar.findFirst.mockResolvedValue({
    warId: 1001,
    startTime,
    prepStartTime,
    state: "inWar",
    teamSize: 2,
    opponentTag: "#QPP2",
    updatedAt: observedAt,
    ...overrides?.currentWar,
  });
  prismaMock.fwaTrackedClanWarRosterCurrent.findFirst.mockResolvedValue({
    sourceWarId: 1001,
    sourceWarStartTime: startTime,
    sourceWarState: "inWar",
    sourceCurrentWarUpdatedAt: observedAt,
    opponentTag: "#QPP2",
    observedAt,
    rosterSize: 2,
    members: [
      { playerTag: "#PPPP", playerName: "Alpha", position: 1 },
      { playerTag: "#YYYY", playerName: "Bravo", position: 2 },
    ],
    ...overrides?.roster,
  });
  prismaMock.clanPointsSync.findMany.mockResolvedValue([]);
}

describe("FWA Bases current roster evidence", () => {
  beforeEach(() => vi.clearAllMocks());

  it("accepts a complete exact active-war roster", async () => {
    arrangeEvidence();
    const evidence = await loadFwaBasesCurrentRosterEvidence({
      guildId: "guild-1",
      clanTag: "#PYPY",
      warId: 1001,
      startTime,
      opponentTag: "#QPP2",
    });

    expect(prismaMock.currentWar.findFirst).toHaveBeenCalledTimes(1);
    expect(prismaMock.fwaTrackedClanWarRosterCurrent.findFirst).toHaveBeenCalledTimes(1);
    expect(evidence).not.toBeNull();
    expect(evidence?.members.map((member) => member.playerTag)).toEqual(["#PPPP", "#YYYY"]);
    expect(evidence?.digest).toBeTruthy();
  });

  it("fails closed when a global roster snapshot is stamped with a different war ID", async () => {
    arrangeEvidence({ roster: { sourceWarId: 2002 } });
    await expect(loadFwaBasesCurrentRosterEvidence({
      guildId: "guild-1",
      clanTag: "#PYPY",
      warId: 1001,
      startTime,
      opponentTag: "#QPP2",
    })).resolves.toBeNull();
  });

  it("fails closed when roster opponent evidence belongs to another war", async () => {
    arrangeEvidence({ roster: { opponentTag: "#QPP8" } });
    await expect(loadFwaBasesCurrentRosterEvidence({
      guildId: "guild-1",
      clanTag: "#PYPY",
      warId: 1001,
      startTime,
      opponentTag: "#QPP2",
    })).resolves.toBeNull();
  });
});
