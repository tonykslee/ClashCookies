import { beforeEach, describe, expect, it, vi } from "vitest";

const prismaMock = vi.hoisted(() => ({
  currentWar: { createMany: vi.fn(), findUnique: vi.fn(), upsert: vi.fn() },
}));

vi.mock("../src/prisma", () => ({ prisma: prismaMock }));

import {
  isCurrentWarRowBehindLiveWar,
  reconcileActiveWarIdentity,
  resolveActiveWarIdentityPatch,
} from "../src/services/ActiveWarIdentityReconciliationService";

const liveWar = {
  state: "inWar",
  startTime: "20260909T180000.000Z",
  preparationStartTime: "20260908T180000.000Z",
  endTime: "20260910T180000.000Z",
  warId: 5001,
  clan: { name: "Alpha" },
  opponent: { name: "Opponent", tag: "#OPP1" },
};

describe("reconcileActiveWarIdentity", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prismaMock.currentWar.createMany.mockResolvedValue({ count: 1 });
    prismaMock.currentWar.findUnique.mockResolvedValue(null);
  });

  const storedOldWar = {
    state: "inWar",
    startTime: new Date("2026-09-07T18:00:00.000Z"),
    warId: 5000,
    opponentTag: "#OLDOPP",
    matchType: "FWA",
    inferredMatchType: false,
    outcome: "LOSE",
    fwaPoints: 1200,
    opponentFwaPoints: 980,
    warStartFwaPoints: 1200,
    syncNumber: 41,
  };

  it("never writes a newer live war over an existing row", async () => {
    const result = await reconcileActiveWarIdentity({
      guildId: "guild-1",
      clanTag: "#ALPHA",
      liveWar,
      currentWar: storedOldWar,
    });

    expect(prismaMock.currentWar.createMany).not.toHaveBeenCalled();
    expect(prismaMock.currentWar.upsert).not.toHaveBeenCalled();
    expect(result.persisted).toBe(false);
    expect(result.identity?.sameWar).toBe(false);
    expect(result.currentWar).toMatchObject({
      state: "inWar",
      opponentTag: "OPP1",
      warId: null,
      matchType: null,
      inferredMatchType: true,
      outcome: null,
      fwaPoints: null,
      opponentFwaPoints: null,
      warStartFwaPoints: null,
      syncNumber: null,
    });
  });

  it("leaves same-war lifecycle changes to the poller while projecting them", async () => {
    const result = await reconcileActiveWarIdentity({
      guildId: "guild-1",
      clanTag: "#ALPHA",
      liveWar,
      currentWar: {
        state: "preparation",
        startTime: new Date("2026-09-09T18:00:00.000Z"),
        warId: 5001,
        opponentTag: "#OPP1",
        matchType: "FWA",
        inferredMatchType: true,
        outcome: "WIN",
        fwaPoints: 1200,
      },
    });

    expect(prismaMock.currentWar.createMany).not.toHaveBeenCalled();
    expect(prismaMock.currentWar.upsert).not.toHaveBeenCalled();
    expect(result.currentWar).toMatchObject({
      state: "inWar",
      warId: 5001,
      matchType: "FWA",
      outcome: "WIN",
      fwaPoints: 1200,
    });
  });

  it("creates a missing row without being able to overwrite a concurrent one", async () => {
    await reconcileActiveWarIdentity({
      guildId: "guild-1",
      clanTag: "#ALPHA",
      liveWar,
      currentWar: null,
    });

    const call = prismaMock.currentWar.createMany.mock.calls[0]?.[0];
    expect(call.skipDuplicates).toBe(true);
    expect(call.data[0]).toMatchObject({ state: "inWar", opponentTag: "OPP1" });
    expect(prismaMock.currentWar.upsert).not.toHaveBeenCalled();
  });

  it("projects the live war when a concurrent row holds a different war", async () => {
    prismaMock.currentWar.findUnique.mockResolvedValue(storedOldWar);

    const result = await reconcileActiveWarIdentity({
      guildId: "guild-1",
      clanTag: "#ALPHA",
      liveWar,
      currentWar: null,
    });

    expect(result.persisted).toBe(false);
    expect(result.currentWar).toMatchObject({ opponentTag: "OPP1", matchType: null });
  });

  it("does not return an in-memory CurrentWar projection when creation fails", async () => {
    prismaMock.currentWar.createMany.mockRejectedValue(new Error("database unavailable"));

    await expect(
      reconcileActiveWarIdentity({
        guildId: "guild-1",
        clanTag: "#ALPHA",
        liveWar,
        currentWar: null,
      }),
    ).rejects.toThrow("database unavailable");
  });
});

describe("isCurrentWarRowBehindLiveWar", () => {
  const row = {
    startTime: new Date("2026-09-09T18:00:00.000Z"),
    opponentTag: "#OPP1",
  };

  it.each([
    ["same war", row, liveWar, false],
    ["no row", null, liveWar, false],
    ["no live war", row, null, false],
    ["live war ended", row, { ...liveWar, state: "warEnded" }, false],
    ["older stored war", { ...row, startTime: new Date("2026-09-07T18:00:00.000Z") }, liveWar, true],
    ["different opponent", { ...row, opponentTag: "#OLDOPP" }, liveWar, true],
    ["row without identity", { startTime: null, opponentTag: null }, liveWar, true],
  ])("%s", (_name, stored, live, expected) => {
    expect(isCurrentWarRowBehindLiveWar(stored, live)).toBe(expected);
  });
});

describe("resolveActiveWarIdentityPatch end-time authority", () => {
  it("prefers a valid live end time over an older persisted same-war end time", () => {
    const result = resolveActiveWarIdentityPatch({
      guildId: "guild-1",
      clanTag: "#ALPHA",
      liveWar,
      currentWar: {
        warId: 5001,
        startTime: new Date("2026-09-09T18:00:00.000Z"),
        opponentTag: "#OPP1",
        endTime: new Date("2026-09-09T23:00:00.000Z"),
      },
    });

    expect(result?.sameWar).toBe(true);
    expect(result?.patch.endTime).toEqual(new Date("2026-09-10T18:00:00.000Z"));
  });

  it("preserves a valid persisted end time when live end time is missing for the same war", () => {
    const result = resolveActiveWarIdentityPatch({
      guildId: "guild-1",
      clanTag: "#ALPHA",
      liveWar: { ...liveWar, endTime: null },
      currentWar: {
        warId: 5001,
        startTime: new Date("2026-09-09T18:00:00.000Z"),
        opponentTag: "#OPP1",
        endTime: new Date("2026-09-10T18:00:00.000Z"),
      },
    });

    expect(result?.sameWar).toBe(true);
    expect(result?.patch.endTime).toEqual(new Date("2026-09-10T18:00:00.000Z"));
  });

  it.each([
    {
      name: "different opponent",
      currentWar: {
        warId: 5001,
        startTime: new Date("2026-09-09T18:00:00.000Z"),
        opponentTag: "#OLDOPP",
        endTime: new Date("2026-09-10T18:00:00.000Z"),
      },
    },
    {
      name: "different war start time",
      currentWar: {
        warId: 5001,
        startTime: new Date("2026-09-08T18:00:00.000Z"),
        opponentTag: "#OPP1",
        endTime: new Date("2026-09-10T18:00:00.000Z"),
      },
    },
  ])("clears a persisted end time for a new war: $name", ({ currentWar }) => {
    const result = resolveActiveWarIdentityPatch({
      guildId: "guild-1",
      clanTag: "#ALPHA",
      liveWar: { ...liveWar, endTime: null },
      currentWar,
    });

    expect(result?.sameWar).toBe(false);
    expect(result?.patch.endTime).toBeNull();
  });
});
