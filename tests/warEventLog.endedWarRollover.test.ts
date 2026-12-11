import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const prismaMock = vi.hoisted(() => ({
  $queryRaw: vi.fn(),
  currentWar: {
    findFirst: vi.fn(),
    findUnique: vi.fn(),
    updateMany: vi.fn(),
    update: vi.fn(),
  },
  maintenanceWindowRuntimeState: {
    findUnique: vi.fn(),
    upsert: vi.fn(),
  },
}));

vi.mock("../src/prisma", () => ({
  prisma: prismaMock,
}));

vi.mock("../src/services/PointsSyncService", () => ({
  PointsSyncService: vi.fn().mockImplementation(() => ({
    getCurrentSyncForClan: vi.fn(),
    markNeedsValidation: vi.fn().mockResolvedValue(undefined),
    clearNeedsValidation: vi.fn().mockResolvedValue(undefined),
    markConfirmedByClanMail: vi.fn().mockResolvedValue(undefined),
  })),
}));

import { deriveState } from "../src/services/war-events/core";
import { WarEventLogService } from "../src/services/WarEventLogService";

describe("deriveState (#2337)", () => {
  it("does not read an ended war as active (substring regression)", () => {
    expect(deriveState("notInWar")).toBe("notInWar");
    expect(deriveState("NOTINWAR")).toBe("notInWar");
    expect(deriveState(" notInWar ")).toBe("notInWar");
  });

  it("maps active CoC states exactly, case-insensitively", () => {
    expect(deriveState("preparation")).toBe("preparation");
    expect(deriveState("inWar")).toBe("inWar");
    expect(deriveState("INWAR")).toBe("inWar");
    expect(deriveState(" inWar ")).toBe("inWar");
  });

  it("treats ended, unknown and empty values as notInWar", () => {
    for (const raw of ["warEnded", "ended", "", "garbage", null, undefined]) {
      expect(deriveState(raw as string | null | undefined)).toBe("notInWar");
    }
  });
});

const guildId = "guild-1";
const clanTag = "#2RYGLU2UY";
const oldStart = new Date("2026-12-10T15:07:21.000Z");
const rowRevision = new Date("2026-12-11T16:03:01.500Z");

function makeSubscriptionRow() {
  return {
    guildId,
    clanTag,
    warId: 1001371,
    syncNumber: 601,
    syncNum: 601,
    updatedAt: rowRevision,
    channelId: "mail-channel-1",
    notify: true,
    pingRole: false,
    embedEnabled: true,
    notifyRole: null,
    inferredMatchType: false,
    fwaPoints: null,
    opponentFwaPoints: null,
    outcome: null,
    matchType: "MM",
    warStartFwaPoints: null,
    warEndFwaPoints: null,
    clanStars: null,
    opponentStars: null,
    pendingEventType: null,
    pendingEventTargetState: null,
    state: "notInWar",
    prepStartTime: new Date("2026-12-09T15:07:21.000Z"),
    startTime: oldStart,
    endTime: new Date("2026-12-11T15:59:06.000Z"),
    teamSize: 50,
    opponentTag: "#2JJPCLYYL",
    opponentName: "Old Opponent",
    clanName: "Rocky Road",
    clanRoleId: null,
    pointsConfirmedByClanMail: false,
    pointsNeedsValidation: false,
    pointsLastSuccessfulFetchAt: null,
    pointsSyncNum: null,
    pointsLastKnownSyncNumber: 601,
    pointsLastKnownPoints: null,
    pointsLastKnownMatchType: null,
    pointsLastKnownOutcome: null,
    pointsWarId: null,
    pointsOpponentTag: null,
    pointsWarStartTime: null,
  };
}

const liveNewWar = {
  state: "preparation",
  startTime: "20261212T174158.000Z",
  endTime: "20261213T174158.000Z",
  teamSize: 50,
  opponent: { tag: "#2YUPPC00P", name: "New Opponent" },
  clan: { name: "Rocky Road" },
};

function buildService(rereadRow: Record<string, unknown>) {
  prismaMock.$queryRaw.mockResolvedValue([makeSubscriptionRow()]);
  prismaMock.currentWar.findFirst.mockResolvedValue(null);
  prismaMock.currentWar.findUnique.mockResolvedValue(rereadRow);
  prismaMock.currentWar.updateMany.mockResolvedValue({ count: 1 });
  prismaMock.maintenanceWindowRuntimeState.findUnique.mockResolvedValue(null);

  const service = new WarEventLogService({ channels: { fetch: vi.fn() } } as any, {
    getCurrentWar: vi.fn().mockResolvedValue(liveNewWar),
  } as any);
  (service as any).hasWarEndRecorded = vi.fn().mockResolvedValue(true);
  (service as any).getCurrentWarSnapshot = vi.fn().mockResolvedValue({
    war: liveNewWar,
    observation: { kind: "success" },
    error: null,
  });
  (service as any).maybeRecoverEndedWarArchive = vi
    .fn()
    .mockResolvedValue("not_needed");
  (service as any).ensureCurrentWarId = vi.fn().mockResolvedValue(1001381);
  (service as any).syncWarAttacksFromWarSnapshot = vi.fn().mockResolvedValue(0);
  (service as any).dispatchDetectedEvent = vi.fn().mockResolvedValue(true);
  (service as any).reconcileWarEndedPointsDiscrepancy = vi
    .fn()
    .mockResolvedValue(undefined);
  (service as any).pointsGate = {
    evaluatePollerFetch: vi
      .fn()
      .mockReturnValue({ allowed: false, fetchReason: "post_war_reconciliation" }),
  };
  (service as any).pointsSync = {
    resetWarStartPointsJob: vi.fn().mockResolvedValue(undefined),
    maybeRunWarStartPointsCheck: vi.fn().mockResolvedValue(undefined),
    getPreviousSyncNum: vi.fn().mockResolvedValue(601),
  };
  (service as any).currentSyncs = {
    markNeedsValidation: vi.fn().mockResolvedValue(undefined),
    getCurrentSyncForClan: vi.fn().mockResolvedValue(null),
  };
  return service;
}

async function runPoll(service: WarEventLogService) {
  return (service as any)
    .processSubscription(guildId, clanTag, { previousSync: 601, activeSync: null })
    .catch(() => false);
}

function rolloverCalls() {
  return prismaMock.currentWar.updateMany.mock.calls.filter(
    ([arg]) => (arg as any)?.data?.pendingEventType === "war_started",
  );
}

describe("ended-war rollover with persisted notInWar row (#2337)", () => {
  let warnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "debug").mockImplementation(() => undefined);
    warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function rereadOf(overrides: Record<string, unknown> = {}) {
    const row = makeSubscriptionRow();
    return {
      warId: row.warId,
      syncNumber: row.syncNumber,
      state: row.state,
      startTime: row.startTime,
      opponentTag: row.opponentTag,
      pendingEventType: null,
      pendingEventTargetState: null,
      updatedAt: row.updatedAt,
      ...overrides,
    };
  }

  it("rolls the archived ended war over to the new live preparation war exactly once", async () => {
    const service = buildService(rereadOf());

    await runPoll(service);

    expect(warnSpy.mock.calls.flat().join("\n")).not.toContain(
      "stale_before_rollover",
    );
    const calls = rolloverCalls();
    expect(calls).toHaveLength(1);
    const arg = calls[0]![0] as any;
    // Conditional exact-war write keyed on the observed row identity + revision.
    expect(arg.where).toMatchObject({
      guildId,
      clanTag,
      updatedAt: rowRevision,
      warId: 1001371,
      state: "notInWar",
      startTime: oldStart,
      syncNumber: 601,
    });
    expect(arg.data).toMatchObject({
      state: "preparation",
      pendingEventTargetState: "preparation",
      warId: 1001381,
    });
  });

  it("rejects the rollover when the row was concurrently modified (revision changed)", async () => {
    const service = buildService(
      rereadOf({ updatedAt: new Date(rowRevision.getTime() + 1000) }),
    );

    await runPoll(service);

    expect(rolloverCalls()).toHaveLength(0);
    expect(warnSpy.mock.calls.flat().join("\n")).toContain(
      "stale_before_rollover",
    );
  });

  it("rejects the rollover when the re-read row is a different war identity", async () => {
    const service = buildService(
      rereadOf({
        startTime: new Date("2026-12-11T20:00:00.000Z"),
        opponentTag: "#SOMEONEELSE",
      }),
    );

    await runPoll(service);

    expect(rolloverCalls()).toHaveLength(0);
    expect(warnSpy.mock.calls.flat().join("\n")).toContain(
      "stale_before_rollover",
    );
  });

  it("rejects the rollover when the row state diverged from the cycle's start state", async () => {
    const service = buildService(rereadOf({ state: "inWar" }));

    await runPoll(service);

    expect(rolloverCalls()).toHaveLength(0);
  });
});
