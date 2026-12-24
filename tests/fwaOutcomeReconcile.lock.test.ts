import { beforeEach, describe, expect, it, vi } from "vitest";

const prismaMock = vi.hoisted(() => ({
  trackedClan: { findUnique: vi.fn() },
  currentWar: { findFirst: vi.fn() },
  clanPointsSync: { findFirst: vi.fn() },
  warMailLifecycle: { findFirst: vi.fn() },
  trackedMessage: { findFirst: vi.fn() },
}));
vi.mock("../src/prisma", () => ({ prisma: prismaMock }));

import { PointsDirectFetchGateService } from "../src/services/PointsDirectFetchGateService";

const start = new Date("2026-03-09T07:00:00.000Z");
const previousStart = new Date("2026-03-07T07:00:00.000Z");

function currentWar(overrides: Record<string, unknown> = {}) {
  return {
    guildId: "guild-1",
    warId: 9002,
    state: "inWar",
    startTime: start,
    endTime: new Date("2026-03-10T07:00:00.000Z"),
    opponentTag: "#QQQ222",
    matchType: "FWA",
    inferredMatchType: false,
    outcome: "WIN",
    fwaPoints: 9,
    ...overrides,
  };
}

function syncRow(overrides: Record<string, unknown> = {}) {
  return {
    warId: "9002",
    warStartTime: start,
    opponentTag: "#QQQ222",
    confirmedByClanMail: true,
    needsValidation: false,
    lastKnownMatchType: "FWA",
    lastKnownOutcome: "WIN",
    outcome: "WIN",
    lastKnownSyncNumber: 102,
    lastKnownPoints: 9,
    clanPoints: 9,
    opponentPoints: 8,
    lastSuccessfulPointsApiFetchAt: start,
    ...overrides,
  };
}

/** Emulates the two sync-row lookups: the war-scoped one and the any-war fallback. */
async function fetchAllowed(input: {
  war: Record<string, unknown>;
  sameWarRow: Record<string, unknown> | null;
  latestRow?: Record<string, unknown> | null;
  mail?: "POSTED" | null;
}) {
  prismaMock.currentWar.findFirst.mockResolvedValue(input.war);
  prismaMock.clanPointsSync.findFirst.mockImplementation(async ({ where }: any) =>
    where.guildId ? input.sameWarRow : (input.latestRow ?? input.sameWarRow),
  );
  prismaMock.warMailLifecycle.findFirst.mockResolvedValue(
    input.mail === null ? null : { status: "POSTED" },
  );
  const settings = { get: vi.fn().mockResolvedValue(null), set: vi.fn() };
  const service = new PointsDirectFetchGateService(settings as never);
  return service.evaluateFetchAccess({
    clanTag: "#AAA111",
    caller: "poller",
    fetchReason: "post_war_reconciliation",
    nowMs: new Date("2026-03-09T12:00:00.000Z").getTime(),
  });
}

describe("points lock never freezes an unresolved match", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prismaMock.trackedClan.findUnique.mockResolvedValue({ tag: "#AAA111" });
    prismaMock.trackedMessage.findFirst.mockResolvedValue(null);
  });

  it("stays open when mail is posted but the match type is still unresolved", async () => {
    const decision = await fetchAllowed({
      war: currentWar({ matchType: null, inferredMatchType: true, outcome: null }),
      sameWarRow: syncRow({ lastKnownMatchType: null, lastKnownOutcome: null, outcome: null }),
    });
    expect(decision.allowed).toBe(true);
  });

  it("stays open when an FWA match has no outcome yet", async () => {
    const decision = await fetchAllowed({
      war: currentWar({ outcome: null }),
      sameWarRow: syncRow({ lastKnownOutcome: null, outcome: null }),
    });
    expect(decision.allowed).toBe(true);
  });

  it("stays open when the only validated sync row belongs to the previous war", async () => {
    const decision = await fetchAllowed({
      war: currentWar(),
      sameWarRow: null,
      latestRow: syncRow({ warId: "9001", warStartTime: previousStart, opponentTag: "#PPP111" }),
    });
    expect(decision.allowed).toBe(true);
  });

  it("stays locked once the posted war is resolved", async () => {
    const decision = await fetchAllowed({ war: currentWar(), sameWarRow: syncRow() });
    expect(decision.allowed).toBe(false);
  });

  it.each(["BL", "MM"])("stays locked for a resolved %s match without an outcome", async (matchType) => {
    const decision = await fetchAllowed({
      war: currentWar({ matchType, outcome: null }),
      sameWarRow: syncRow({ lastKnownMatchType: matchType, lastKnownOutcome: null, outcome: null }),
    });
    expect(decision.allowed).toBe(false);
  });
});
