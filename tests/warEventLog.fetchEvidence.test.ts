import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CoCQueueSkippedError } from "../src/services/CoCRequestQueueService";
import { WarEventLogService } from "../src/services/WarEventLogService";
import { warStartupReconciliationGate } from "../src/services/WarStartupReconciliationGate";

const prismaMock = vi.hoisted(() => ({
  $queryRaw: vi.fn(),
  currentWar: {
    findFirst: vi.fn(),
    findMany: vi.fn(),
    findUnique: vi.fn(),
    updateMany: vi.fn(),
    update: vi.fn(),
  },
  warAttacks: { findFirst: vi.fn(), findMany: vi.fn(), deleteMany: vi.fn() },
  clanWarHistory: { findFirst: vi.fn() },
  maintenanceWindowRuntimeState: { findUnique: vi.fn(), upsert: vi.fn() },
}));

vi.mock("../src/prisma", () => ({ prisma: prismaMock }));

const clanA = "#2QG2C08UP";
const clanB = "#2RYGLU2UY";
const warStart = new Date("2026-03-20T10:00:00.000Z");
const warEnd = new Date("2026-03-21T10:00:00.000Z");
const storedAt = new Date("2026-03-20T10:30:00.000Z");

/** An active war whose known end time has passed, so only live evidence may end it. */
function storedRow(guildId: string, clanTag: string) {
  return {
    guildId,
    clanTag,
    warId: 5001,
    syncNumber: 534,
    syncNum: 534,
    channelId: "notify-channel-1",
    notify: true,
    pingRole: true,
    embedEnabled: true,
    inferredMatchType: false,
    notifyRole: null,
    fwaPoints: 120,
    opponentFwaPoints: 120,
    outcome: null,
    matchType: "FWA",
    warStartFwaPoints: null,
    warEndFwaPoints: null,
    clanStars: 10,
    opponentStars: 8,
    teamSize: 50,
    pendingEventType: null,
    pendingEventTargetState: null,
    updatedAt: storedAt,
    state: "inWar",
    prepStartTime: new Date("2026-03-19T11:00:00.000Z"),
    startTime: warStart,
    endTime: warEnd,
    opponentTag: "#0PPX",
    opponentName: "Opponent",
    clanName: "Clan",
    clanRoleId: null,
    pointsConfirmedByClanMail: false,
    pointsNeedsValidation: false,
    pointsLastSuccessfulFetchAt: null,
    pointsSyncNum: 534,
    pointsLastKnownSyncNumber: 534,
    pointsLastKnownPoints: 120,
    pointsLastKnownMatchType: "FWA",
    pointsLastKnownOutcome: null,
    pointsWarId: "5001",
    pointsOpponentTag: "#0PPX",
    pointsWarStartTime: warStart,
  };
}

const notInWar = { state: "notInWar", clan: {}, opponent: {} };
const unavailable = () => Promise.reject(Object.assign(new Error("CoC API error 503"), { status: 503 }));
const deferred = () =>
  Promise.reject(
    new CoCQueueSkippedError({
      priority: "background",
      source: "war_event_poll_cycle",
      operation: "getCurrentWar",
      waitMs: 1,
      reason: "stale",
    }),
  );

function setup(getCurrentWar: (clanTag: string) => Promise<unknown>, targets = [["guild-1", clanA]]) {
  const rows = new Map(targets.map(([guildId, clanTag]) => [`${guildId}|${clanTag.slice(1)}`, storedRow(guildId, clanTag)]));
  prismaMock.$queryRaw.mockImplementation(async (query: { values: unknown[] }) => {
    const row = rows.get(`${query.values[0]}|${query.values[1]}`);
    return row ? [{ ...row }] : [];
  });
  prismaMock.currentWar.findUnique.mockImplementation(async (args: any) => {
    const key = args.where.clanTag_guildId;
    const row = rows.get(`${key.guildId}|${key.clanTag.slice(1)}`);
    return row ? { ...row } : null;
  });
  prismaMock.currentWar.updateMany.mockImplementation(async (args: any) => {
    const row = rows.get(`${args.where.guildId}|${args.where.clanTag.slice(1)}`);
    if (!row) return { count: 0 };
    Object.assign(row, args.data);
    return { count: 1 };
  });

  const coc = { getCurrentWar: vi.fn(getCurrentWar) };
  const service = new WarEventLogService({ channels: { fetch: vi.fn() } } as any, coc as any) as any;
  service.listPollTargets = vi.fn().mockResolvedValue(
    targets.map(([guildId, clanTag]) => ({ guildId, clanTag, channelId: "notify-channel-1" })),
  );
  service.findSubscriptionByGuildAndTag = vi.fn(async (guildId: string, clanTag: string) =>
    rows.get(`${guildId}|${clanTag.replace("#", "")}`),
  );
  service.ensureCurrentWarBaseline = vi.fn().mockResolvedValue(undefined);
  service.reconcileCanonicalWarEndGoals = vi.fn().mockResolvedValue(undefined);
  service.warPlanViolations = { reconcileDueEvaluations: vi.fn().mockResolvedValue(undefined) };
  service.syncResolution = {
    loadActiveWarCycleContext: vi.fn().mockResolvedValue(null),
    primeActiveWarCycleContext: vi.fn().mockResolvedValue(undefined),
    getLatestPersistedSyncBaseline: vi.fn().mockResolvedValue(534),
    resolveOrAllocateActiveSyncNumber: vi.fn(),
  };
  service.resolveNotifyEventSyncNumber = vi.fn().mockResolvedValue(534);
  service.pointsGate = { evaluatePollerFetch: vi.fn().mockResolvedValue({ allowed: false }) };
  service.pointsSync = {
    resetWarStartPointsJob: vi.fn().mockResolvedValue(undefined),
    maybeRunWarStartPointsCheck: vi.fn().mockResolvedValue(undefined),
  };
  service.currentSyncs = {
    upsertPointsSync: vi.fn().mockResolvedValue(undefined),
    markNeedsValidation: vi.fn().mockResolvedValue(undefined),
  };
  service.history = {
    resolveExactCanonicalWarEndedHistoryRow: vi.fn().mockResolvedValue(null),
    getWarEndResultSnapshot: vi.fn().mockResolvedValue({
      clanStars: null,
      opponentStars: null,
      clanDestruction: null,
      opponentDestruction: null,
      warEndTime: null,
      resultLabel: "UNKNOWN",
    }),
  };
  service.syncWarAttacksFromWarSnapshot = vi.fn().mockResolvedValue(0);
  service.evaluateAndDeliverLiveWarClanGoals = vi.fn().mockResolvedValue(undefined);
  service.dispatchDetectedEvent = vi.fn().mockResolvedValue(true);
  service.reconcileWarEndedPointsDiscrepancy = vi.fn().mockResolvedValue(undefined);
  service.fwaPolice = { enforceWarViolations: vi.fn().mockResolvedValue(undefined) };

  const pollCycle = async () => {
    const context = { currentWarSnapshotByClanTag: new Map<string, any>() } as any;
    await service.poll({ currentWarSnapshotCycleContext: context });
    return context;
  };
  const row = (clanTag: string = clanA, guildId = "guild-1") => rows.get(`${guildId}|${clanTag.slice(1)}`)!;
  const writesFor = (clanTag: string) =>
    prismaMock.currentWar.updateMany.mock.calls.filter(([args]) => args.where.clanTag === clanTag);
  return { service, coc, pollCycle, row, writesFor };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "info").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  prismaMock.warAttacks.findFirst.mockResolvedValue(null);
  prismaMock.warAttacks.findMany.mockResolvedValue([]);
  prismaMock.clanWarHistory.findFirst.mockResolvedValue(null);
  prismaMock.maintenanceWindowRuntimeState.findUnique.mockResolvedValue(null);
});

afterEach(() => {
  vi.restoreAllMocks();
  warStartupReconciliationGate.reset();
});

describe("war poll fetch evidence", () => {
  it("ends the war on a genuine notInWar observation", async () => {
    const { service, pollCycle, row } = setup(async () => notInWar);

    await pollCycle();

    expect(row().state).toBe("notInWar");
    expect(service.dispatchDetectedEvent).toHaveBeenCalled();
  });

  it.each([
    ["a failed fetch", unavailable],
    ["a queue deferral", deferred],
    ["a response with no war payload", async () => null],
  ])("leaves an active war untouched after %s", async (_label, getCurrentWar) => {
    warStartupReconciliationGate.arm();
    const { service, pollCycle, row, writesFor } = setup(getCurrentWar);
    const before = { ...row() };

    await pollCycle();

    expect(row()).toEqual(before);
    expect(writesFor(clanA)).toHaveLength(0);
    expect(service.dispatchDetectedEvent).not.toHaveBeenCalled();
    expect(service.syncWarAttacksFromWarSnapshot).not.toHaveBeenCalled();
    expect(service.currentSyncs.markNeedsValidation).not.toHaveBeenCalled();
    expect(service.ensureCurrentWarBaseline).not.toHaveBeenCalled();
    expect(warStartupReconciliationGate.isWarReconciled(clanA, "guild-1")).toBe(false);
  });

  it("records failures and queue deferrals distinctly on the cycle context", async () => {
    const { pollCycle } = setup((clanTag) => (clanTag === clanA ? unavailable() : deferred()), [
      ["guild-1", clanA],
      ["guild-1", clanB],
    ]);

    const context = await pollCycle();

    expect(context.unsuccessfulFetchByClanTag?.get(clanA)?.observation).toEqual({
      kind: "failure",
      statusCode: 503,
    });
    expect(context.unsuccessfulFetchByClanTag?.get(clanB)?.observation).toEqual({ kind: "deferred" });
  });

  it("shares one failed fetch across guilds and counts it once toward an outage", async () => {
    const { service, coc, pollCycle, row } = setup(unavailable, [
      ["guild-1", clanA],
      ["guild-2", clanA],
    ]);

    await pollCycle();

    expect(coc.getCurrentWar).toHaveBeenCalledTimes(1);
    expect(row(clanA, "guild-1").state).toBe("inWar");
    expect(row(clanA, "guild-2").state).toBe("inWar");
    expect(service.cocWarOutageByClanTag.get(clanA)).toMatchObject({ failureStreak: 1, suspected: false });
  });

  it("does not count a queue deferral toward an outage", async () => {
    const { service, pollCycle } = setup(deferred);

    await pollCycle();
    await pollCycle();

    expect(service.cocWarOutageByClanTag.get(clanA)).toMatchObject({ failureStreak: 0, suspected: false });
  });

  it("keeps processing healthy clans when another clan's fetch fails", async () => {
    warStartupReconciliationGate.arm();
    const { pollCycle, row } = setup(
      async (clanTag) => (clanTag === clanA ? unavailable() : notInWar),
      [
        ["guild-1", clanA],
        ["guild-1", clanB],
      ],
    );

    await pollCycle();

    expect(row(clanA).state).toBe("inWar");
    expect(row(clanB).state).toBe("notInWar");
    expect(warStartupReconciliationGate.isWarReconciled(clanA, "guild-1")).toBe(false);
    expect(warStartupReconciliationGate.isWarReconciled(clanB, "guild-1")).toBe(true);
  });

  it("recovers on the next successful observation", async () => {
    warStartupReconciliationGate.arm();
    const { coc, pollCycle, row } = setup(unavailable);

    await pollCycle();
    expect(row().state).toBe("inWar");

    coc.getCurrentWar.mockImplementation(async () => notInWar);
    await pollCycle();

    expect(row().state).toBe("notInWar");
    expect(warStartupReconciliationGate.isWarReconciled(clanA, "guild-1")).toBe(true);
  });

  it.each([
    ["war_fetch_failed", unavailable],
    ["war_fetch_deferred", deferred],
  ])("reports a targeted poll as unprocessed with %s", async (reason, getCurrentWar) => {
    const { service } = setup(getCurrentWar);

    await expect(service.pollClan({ guildId: "guild-1", clanTag: clanA })).resolves.toEqual({
      processed: false,
      warEnded: false,
      reason,
    });
  });

  it.each([
    ["the fetch fails", unavailable],
    ["there is no war payload", async () => null],
  ])("does not freeze a battle-day post when %s", async (_label, getCurrentWar) => {
    const { service } = setup(getCurrentWar);
    const message = { embeds: [], edit: vi.fn() };
    service.client.channels.fetch.mockResolvedValue({
      isTextBased: () => true,
      messages: { fetch: vi.fn().mockResolvedValue(message) },
    });
    service.findSubscriptionByGuildAndTag = vi.fn().mockResolvedValue(storedRow("guild-1", clanA));
    await service.refreshBattleDayPostByInteraction({
      customId: `notify-war-refresh:guild-1:${clanA.slice(1)}`,
      channelId: "notify-channel-1",
      message: { id: "message-1" },
      deferReply: vi.fn(),
      editReply: vi.fn(),
      reply: vi.fn(),
    });

    expect(message.edit).not.toHaveBeenCalled();
  });
});
