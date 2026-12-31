import { beforeEach, describe, expect, it, vi } from "vitest";

const prismaMock = vi.hoisted(() => ({
  currentWar: { findFirst: vi.fn() },
  fwaTrackedClanWarRosterCurrent: { findFirst: vi.fn() },
  clanPointsSync: { findMany: vi.fn() },
  warAttacks: { findMany: vi.fn() },
}));

vi.mock("../src/prisma", () => ({ prisma: prismaMock }));

import { loadFwaBasesCurrentRosterEvidence } from "../src/services/fwa/FwaBasesRosterEvidence";

const startTime = new Date("2026-06-13T18:00:00.000Z");
const prepStartTime = new Date("2026-06-12T18:00:00.000Z");
const observedAt = new Date("2026-06-13T19:00:00.000Z");

function arrangeEvidence(overrides?: {
  currentWar?: Record<string, unknown> | null;
  roster?: Record<string, unknown> | null;
}) {
  prismaMock.currentWar.findFirst.mockResolvedValue(overrides?.currentWar === null ? null : {
    warId: 1001,
    startTime,
    prepStartTime,
    state: "inWar",
    teamSize: 2,
    opponentTag: "#QPP2",
    updatedAt: observedAt,
    ...overrides?.currentWar,
  });
  prismaMock.fwaTrackedClanWarRosterCurrent.findFirst.mockResolvedValue(overrides?.roster === null ? null : {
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
  prismaMock.warAttacks.findMany.mockResolvedValue([]);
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
    expect(prismaMock.warAttacks.findMany).not.toHaveBeenCalled();
  });

  it("uses the exact active CoC lineup after the tracked FWA snapshot is missing", async () => {
    arrangeEvidence({ roster: null });
    const teamSize = 50;
    const observedAt = new Date();
    const prepStartTime = new Date(observedAt.getTime() - 2 * 60 * 60 * 1000);
    const currentWar = {
      warId: 1001,
      startTime,
      prepStartTime,
      state: "inWar",
      teamSize,
      opponentTag: "QPP2",
      updatedAt: observedAt,
    };
    prismaMock.currentWar.findFirst.mockResolvedValue(currentWar);
    const cocMembers = Array.from({ length: teamSize }, (_, index) => ({
      warId: 1001,
      clanTag: "PYPY",
      opponentClanTag: "QPP2",
      warStartTime: startTime,
      warState: "inWar",
      playerTag: `P${(index + 1).toString(4).padStart(4, "0").replace(/0/g, "P").replace(/1/g, "Y").replace(/2/g, "2").replace(/3/g, "8")}`,
      playerName: `Player ${index + 1}`,
      playerPosition: index + 1,
      attackOrder: 0,
      updatedAt: observedAt,
    }));
    prismaMock.warAttacks.findMany.mockResolvedValue(cocMembers);

    const evidence = await loadFwaBasesCurrentRosterEvidence({
      guildId: "guild-1",
      clanTag: "#PYPY",
      warId: 1001,
      startTime,
      opponentTag: "#QPP2",
    });

    expect(prismaMock.warAttacks.findMany).toHaveBeenCalled();
    expect(evidence?.members).toHaveLength(50);
    expect(evidence?.members[0]).toEqual({ playerTag: "#PPPPY", playerName: "Player 1", position: 1 });
    expect(prismaMock.warAttacks.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ warId: 1001, attackOrder: 0, warStartTime: startTime }),
      }),
    );
  });

  it.each([
    ["incomplete", (rows: Array<Record<string, unknown>>) => rows.pop()],
    ["stale", (rows: Array<Record<string, unknown>>) => { rows[0].updatedAt = new Date(Date.now() - 60 * 60 * 1000); }],
    ["future-dated", (rows: Array<Record<string, unknown>>) => { rows[0].updatedAt = new Date(Date.now() + 60 * 1000); }],
    ["other war", (rows: Array<Record<string, unknown>>) => { rows[0].warId = 1002; }],
    ["other opponent", (rows: Array<Record<string, unknown>>) => { rows[0].opponentClanTag = "#LLLL"; }],
    ["attack only", (rows: Array<Record<string, unknown>>) => { rows[0].attackOrder = 1; }],
    ["duplicate member", (rows: Array<Record<string, unknown>>) => { rows[1].playerTag = rows[0].playerTag; }],
    ["invalid position", (rows: Array<Record<string, unknown>>) => { rows[0].playerPosition = null; }],
  ])("fails closed for a %s CoC lineup", async (_name, corrupt) => {
    arrangeEvidence({ roster: null });
    const teamSize = 50;
    const observedAt = new Date();
    prismaMock.currentWar.findFirst.mockResolvedValue({
      warId: 1001, startTime, prepStartTime: new Date(observedAt.getTime() - 2 * 60 * 60 * 1000),
      state: "inWar", teamSize, opponentTag: "QPP2", updatedAt: observedAt,
    });
    const rows: Array<Record<string, unknown>> = Array.from({ length: teamSize }, (_, index) => ({
      warId: 1001, clanTag: "PYPY", opponentClanTag: "QPP2", warStartTime: startTime,
      warState: "inWar", playerTag: `P${(index + 1).toString(4).padStart(4, "0").replace(/0/g, "P").replace(/1/g, "Y").replace(/2/g, "2").replace(/3/g, "8")}`,
      playerName: `Player ${index + 1}`, playerPosition: index + 1, attackOrder: 0, updatedAt: observedAt,
    }));
    corrupt(rows);
    prismaMock.warAttacks.findMany.mockResolvedValue(rows);

    const evidence = await loadFwaBasesCurrentRosterEvidence({ guildId: "guild-1", clanTag: "#PYPY", warId: 1001, startTime, opponentTag: "#QPP2" });
    expect(evidence).toBeNull();
  });

  it("fails closed when the requested guild has no exact active CurrentWar identity", async () => {
    arrangeEvidence({ roster: null, currentWar: null });
    const evidence = await loadFwaBasesCurrentRosterEvidence({
      guildId: "guild-without-war", clanTag: "#PYPY", warId: 1001, startTime, opponentTag: "#QPP2",
    });
    expect(evidence).toBeNull();
    expect(prismaMock.currentWar.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ guildId: "guild-without-war" }) }));
    expect(prismaMock.warAttacks.findMany).not.toHaveBeenCalled();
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
