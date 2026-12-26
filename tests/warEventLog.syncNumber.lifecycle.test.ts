import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ActiveWarSyncResolutionService,
  buildActiveWarSyncIdentity,
} from "../src/services/ActiveWarSyncResolutionService";
import {
  resolveExactSameWarPointsSyncNumberForTest,
  WarEventLogService,
} from "../src/services/WarEventLogService";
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
  warAttacks: {
    findFirst: vi.fn(),
    findMany: vi.fn(),
    deleteMany: vi.fn(),
  },
  clanWarHistory: {
    findFirst: vi.fn(),
  },
  maintenanceWindowRuntimeState: {
    findUnique: vi.fn(),
    upsert: vi.fn(),
  },
  fwaClanCatalog: {
    findFirst: vi.fn(),
    findMany: vi.fn(),
  },
  blacklistClan: {
    findMany: vi.fn(),
  },
  fwaClanWarLogCurrent: {
    findMany: vi.fn(),
  },
}));
const originalPollingMode = process.env.POLLING_MODE;

vi.mock("../src/prisma", () => ({
  prisma: prismaMock,
}));
// Allocation has its own PostgreSQL suite; here a sibling row or the queued query supplies the ID.
vi.mock("../src/services/war-events/warIdAllocator", () => ({
  reserveWarId: vi.fn(async () => {
    const sibling = await prismaMock.currentWar.findFirst();
    if (sibling?.warId) return sibling.warId;
    const rows = await prismaMock.$queryRaw();
    return Number(rows[0]?.warId) || null;
  }),
  resolveArchiveWarId: vi.fn(async () => 5001),
  nextWarId: vi.fn(async () => 5001),
}));

afterEach(() => {
  vi.restoreAllMocks();
  process.env.POLLING_MODE = originalPollingMode;
});

beforeEach(() => {
  vi.clearAllMocks();
  process.env.POLLING_MODE = "active";
  prismaMock.$queryRaw.mockResolvedValue([]);
  prismaMock.currentWar.findFirst.mockResolvedValue(null);
  prismaMock.currentWar.findMany.mockResolvedValue([]);
  prismaMock.currentWar.findUnique.mockResolvedValue(null);
  prismaMock.currentWar.update.mockResolvedValue({});
  prismaMock.currentWar.updateMany.mockResolvedValue({ count: 0 });
  prismaMock.warAttacks.findFirst.mockResolvedValue(null);
  prismaMock.warAttacks.findMany.mockResolvedValue([]);
  prismaMock.warAttacks.deleteMany.mockResolvedValue({ count: 0 });
  prismaMock.clanWarHistory.findFirst.mockResolvedValue(null);
  prismaMock.maintenanceWindowRuntimeState.findUnique.mockResolvedValue(null);
  prismaMock.maintenanceWindowRuntimeState.upsert.mockResolvedValue({});
  prismaMock.fwaClanCatalog.findFirst.mockResolvedValue(null);
  prismaMock.fwaClanCatalog.findMany.mockResolvedValue([]);
  prismaMock.blacklistClan.findMany.mockResolvedValue([]);
  prismaMock.fwaClanWarLogCurrent.findMany.mockResolvedValue([]);
});

const testGuildId = "guild-1";
const testClanTag = "#2QG2C08UP";
const prepStartTime = new Date("2026-03-20T09:00:00.000Z");
const sameWarStartTime = new Date("2026-03-20T09:00:00.000Z");
const newWarStartTime = new Date("2026-03-21T09:00:00.000Z");

type CurrentWarState = {
  guildId: string;
  clanTag: string;
  warId: number | null;
  syncNumber: number | null;
  syncNum: number | null;
  state: string | null;
  prepStartTime: Date | null;
  startTime: Date | null;
  endTime: Date | null;
  opponentTag: string | null;
  opponentName: string | null;
  clanName: string | null;
  matchType: string | null;
  inferredMatchType: boolean | null;
  fwaPoints: number | null;
  opponentFwaPoints: number | null;
  outcome: string | null;
  warStartFwaPoints: number | null;
  warEndFwaPoints: number | null;
  clanStars: number | null;
  opponentStars: number | null;
  pendingEventType: string | null;
  pendingEventTargetState: string | null;
  updatedAt: Date;
};

function createCurrentWarState(
  overrides?: Partial<CurrentWarState>,
): CurrentWarState {
  return {
    guildId: testGuildId,
    clanTag: testClanTag,
    warId: 5001,
    syncNumber: 534,
    syncNum: 534,
    state: "preparation",
    prepStartTime,
    startTime: sameWarStartTime,
    endTime: null,
    opponentTag: "#0PPX",
    opponentName: "Old Opponent",
    clanName: "Rocky Road",
    matchType: "BL",
    inferredMatchType: false,
    fwaPoints: 120,
    opponentFwaPoints: 90,
    outcome: "WIN",
    warStartFwaPoints: 120,
    warEndFwaPoints: 118,
    clanStars: 24,
    opponentStars: 21,
    pendingEventType: null,
    pendingEventTargetState: null,
    updatedAt: new Date("2026-03-20T09:30:00.000Z"),
    ...overrides,
  };
}

function cloneCurrentWarState(state: CurrentWarState): CurrentWarState {
  return {
    ...state,
    prepStartTime: state.prepStartTime ? new Date(state.prepStartTime) : null,
    startTime: state.startTime ? new Date(state.startTime) : null,
    endTime: state.endTime ? new Date(state.endTime) : null,
    updatedAt: new Date(state.updatedAt),
  };
}

function normalizeTagForMock(input: unknown) {
  return String(input ?? "")
    .replace(/^#/, "")
    .toUpperCase();
}

function createCurrentWarStore(overrides?: Partial<CurrentWarState>) {
  const state = createCurrentWarState(overrides);
  const bumpUpdatedAt = () => {
    state.updatedAt = new Date(state.updatedAt.getTime() + 1000);
  };
  const applyUpdate = (data: Record<string, unknown>) => {
    if (Object.prototype.hasOwnProperty.call(data, "warId")) {
      state.warId =
        data.warId === null || data.warId === undefined
          ? null
          : Number(data.warId);
    }
    if (Object.prototype.hasOwnProperty.call(data, "syncNumber")) {
      state.syncNumber =
        data.syncNumber === null || data.syncNumber === undefined
          ? null
          : Number(data.syncNumber);
    }
    if (Object.prototype.hasOwnProperty.call(data, "syncNum")) {
      state.syncNum =
        data.syncNum === null || data.syncNum === undefined
          ? null
          : Number(data.syncNum);
    }
    if (Object.prototype.hasOwnProperty.call(data, "state")) {
      state.state = (data.state as string | null) ?? null;
    }
    if (Object.prototype.hasOwnProperty.call(data, "prepStartTime")) {
      state.prepStartTime =
        data.prepStartTime instanceof Date
          ? new Date(data.prepStartTime)
          : null;
    }
    if (Object.prototype.hasOwnProperty.call(data, "startTime")) {
      state.startTime =
        data.startTime instanceof Date ? new Date(data.startTime) : null;
    }
    if (Object.prototype.hasOwnProperty.call(data, "endTime")) {
      state.endTime =
        data.endTime instanceof Date ? new Date(data.endTime) : null;
    }
    if (Object.prototype.hasOwnProperty.call(data, "opponentTag")) {
      state.opponentTag =
        (data.opponentTag as string | null | undefined) ?? null;
    }
    if (Object.prototype.hasOwnProperty.call(data, "opponentName")) {
      state.opponentName =
        (data.opponentName as string | null | undefined) ?? null;
    }
    if (Object.prototype.hasOwnProperty.call(data, "clanName")) {
      state.clanName = (data.clanName as string | null | undefined) ?? null;
    }
    if (Object.prototype.hasOwnProperty.call(data, "matchType")) {
      state.matchType = (data.matchType as string | null | undefined) ?? null;
    }
    if (Object.prototype.hasOwnProperty.call(data, "inferredMatchType")) {
      state.inferredMatchType =
        (data.inferredMatchType as boolean | null | undefined) ?? null;
    }
    if (Object.prototype.hasOwnProperty.call(data, "fwaPoints")) {
      state.fwaPoints = (data.fwaPoints as number | null | undefined) ?? null;
    }
    if (Object.prototype.hasOwnProperty.call(data, "opponentFwaPoints")) {
      state.opponentFwaPoints =
        (data.opponentFwaPoints as number | null | undefined) ?? null;
    }
    if (Object.prototype.hasOwnProperty.call(data, "outcome")) {
      state.outcome = (data.outcome as string | null | undefined) ?? null;
    }
    if (Object.prototype.hasOwnProperty.call(data, "warStartFwaPoints")) {
      state.warStartFwaPoints =
        (data.warStartFwaPoints as number | null | undefined) ?? null;
    }
    if (Object.prototype.hasOwnProperty.call(data, "warEndFwaPoints")) {
      state.warEndFwaPoints =
        (data.warEndFwaPoints as number | null | undefined) ?? null;
    }
    if (Object.prototype.hasOwnProperty.call(data, "clanStars")) {
      state.clanStars = (data.clanStars as number | null | undefined) ?? null;
    }
    if (Object.prototype.hasOwnProperty.call(data, "opponentStars")) {
      state.opponentStars =
        (data.opponentStars as number | null | undefined) ?? null;
    }
    if (Object.prototype.hasOwnProperty.call(data, "pendingEventType")) {
      state.pendingEventType =
        (data.pendingEventType as string | null | undefined) ?? null;
    }
    if (Object.prototype.hasOwnProperty.call(data, "pendingEventTargetState")) {
      state.pendingEventTargetState =
        (data.pendingEventTargetState as string | null | undefined) ?? null;
    }
    if (Object.prototype.hasOwnProperty.call(data, "updatedAt")) {
      const nextUpdatedAt = (data.updatedAt as Date | null | undefined) ?? null;
      if (!(nextUpdatedAt instanceof Date) || !Number.isFinite(nextUpdatedAt.getTime())) {
        throw new Error("mock currentWar update requires a valid explicit updatedAt Date");
      }
      state.updatedAt = new Date(nextUpdatedAt);
    } else {
      bumpUpdatedAt();
    }
    return cloneCurrentWarState(state);
  };
  const matchesWhere = (where: any) => {
    if (where?.clanTag_guildId) {
      if (where.clanTag_guildId.guildId !== state.guildId) return false;
      if (where.clanTag_guildId.clanTag !== state.clanTag) return false;
    }
    if (where?.guildId && where.guildId !== state.guildId) return false;
    if (where?.clanTag !== undefined) {
      if (normalizeTagForMock(where.clanTag) !== normalizeTagForMock(state.clanTag)) {
        return false;
      }
    }
    if (where?.updatedAt instanceof Date) {
      if (where.updatedAt.getTime() !== state.updatedAt.getTime()) return false;
    }
    if (where?.warId !== undefined) {
      if (typeof where.warId === "object" && where.warId !== null) {
        if (where.warId.not === null && state.warId === null) return false;
        if (where.warId.not !== undefined && where.warId.not !== null) {
          if (state.warId === where.warId.not) return false;
        }
        if (where.warId.in && !where.warId.in.includes(state.warId)) return false;
      } else if (where.warId !== state.warId) {
        return false;
      }
    }
    if (where?.syncNumber !== undefined) {
      if (where.syncNumber === null) {
        if (state.syncNumber !== null) return false;
      } else if (typeof where.syncNumber === "object") {
        if (where.syncNumber.not === null && state.syncNumber === null) return false;
      } else if (where.syncNumber !== state.syncNumber) {
        return false;
      }
    }
    if (where?.state !== undefined) {
      if (typeof where.state === "object" && where.state !== null) {
        if (Array.isArray(where.state.in)) {
          if (!where.state.in.includes(state.state)) return false;
        } else if (where.state.not !== undefined) {
          if (state.state === where.state.not) return false;
        }
      } else if (where.state !== state.state) {
        return false;
      }
    }
    if (where?.matchType !== undefined) {
      if (where.matchType === null) {
        if (state.matchType !== null) return false;
      } else if (where.matchType !== state.matchType) {
        return false;
      }
    }
    if (where?.pendingEventType !== undefined) {
      if (where.pendingEventType === null) {
        if (state.pendingEventType !== null) return false;
      } else if (where.pendingEventType !== state.pendingEventType) {
        return false;
      }
    }
    if (where?.pendingEventTargetState !== undefined) {
      if (where.pendingEventTargetState === null) {
        if (state.pendingEventTargetState !== null) return false;
      } else if (where.pendingEventTargetState !== state.pendingEventTargetState) {
        return false;
      }
    }
    if (where?.startTime instanceof Date) {
      if (!state.startTime || where.startTime.getTime() !== state.startTime.getTime()) {
        return false;
      }
    }
    if (where?.opponentTag !== undefined) {
      const opponentFilter = where.opponentTag;
      const equals =
        typeof opponentFilter === "object" && opponentFilter !== null
          ? opponentFilter.equals
          : opponentFilter;
      const hasEquals =
        typeof opponentFilter !== "object" ||
        opponentFilter === null ||
        Object.prototype.hasOwnProperty.call(opponentFilter, "equals");
      const insensitive =
        typeof opponentFilter === "object" &&
        opponentFilter !== null &&
        opponentFilter.mode === "insensitive";
      const matchesExact = (expected: unknown) =>
        insensitive && typeof expected === "string" && typeof state.opponentTag === "string"
          ? expected.toUpperCase() === state.opponentTag.toUpperCase()
          : expected === state.opponentTag;
      if (hasEquals && !matchesExact(equals)) return false;
      if (
        typeof opponentFilter === "object" &&
        opponentFilter !== null &&
        Array.isArray(opponentFilter.in) &&
        !opponentFilter.in.some(matchesExact)
      ) {
        return false;
      }
      if (
        typeof opponentFilter === "object" &&
        opponentFilter !== null &&
        Object.prototype.hasOwnProperty.call(opponentFilter, "not") &&
        matchesExact(opponentFilter.not)
      ) {
        return false;
      }
    }
    return true;
  };
  return {
    state,
    snapshot: () => cloneCurrentWarState(state),
    findUnique: vi.fn(async (args?: { where?: any }) => {
      if (args?.where && !matchesWhere(args.where)) return null;
      return cloneCurrentWarState(state);
    }),
    findFirst: vi.fn(async (args?: { where?: any }) => {
      if (args?.where && !matchesWhere(args.where)) {
        return null;
      }
      return state.warId !== null ? cloneCurrentWarState(state) : null;
    }),
    updateMany: vi.fn(async (args?: { where?: any; data?: any }) => {
      if (args?.where && !matchesWhere(args.where)) {
        return { count: 0 };
      }
      applyUpdate(args?.data ?? {});
      return { count: 1 };
    }),
    update: vi.fn(async (args?: { data?: any }) => {
      return applyUpdate(args?.data ?? {});
    }),
  };
}

function makeWarSnapshot(input: {
  state: "preparation" | "inWar" | "notInWar";
  startTime: Date;
  opponentTag: string;
  opponentName?: string;
}) {
  return {
    state: input.state,
    startTime: `${input.startTime.toISOString().replace(/[-:]/g, "").slice(0, 15)}.000Z`,
    endTime: null,
    preparationStartTime: `${input.startTime.toISOString().replace(/[-:]/g, "").slice(0, 15)}.000Z`,
    clan: {
      name: "Rocky Road",
      stars: 0,
      attacks: 0,
      destructionPercentage: 0,
    },
    opponent: {
      tag: input.opponentTag,
      name: input.opponentName ?? "Opponent",
      stars: 0,
      attacks: 0,
      destructionPercentage: 0,
    },
    teamSize: 15,
    attacksPerMember: 2,
  } as any;
}

function makeSubscriptionRow(overrides?: Partial<Record<string, unknown>>) {
  return {
    guildId: testGuildId,
    clanTag: testClanTag,
    warId: 5001,
    syncNumber: 534,
    syncNum: 534,
    channelId: "notify-channel-1",
    notify: true,
    pingRole: true,
    embedEnabled: true,
    inferredMatchType: false,
    notifyRole: "notify-role-1",
    fwaPoints: 120,
    opponentFwaPoints: 120,
    outcome: null,
    matchType: "FWA",
    warStartFwaPoints: null,
    warEndFwaPoints: null,
    clanStars: null,
    opponentStars: null,
    pendingEventType: null,
    pendingEventTargetState: null,
    updatedAt: new Date("2026-03-20T09:30:00.000Z"),
    state: "preparation",
    prepStartTime,
    startTime: sameWarStartTime,
    endTime: null,
    opponentTag: "#0PPX",
    opponentName: "Old Opponent",
    clanName: "Rocky Road",
    clanRoleId: null,
    pointsConfirmedByClanMail: false,
    pointsNeedsValidation: true,
    pointsLastSuccessfulFetchAt: null,
    pointsSyncNum: 534,
    pointsLastKnownSyncNumber: 534,
    pointsLastKnownPoints: 120,
    pointsLastKnownMatchType: "FWA",
    pointsLastKnownOutcome: null,
    pointsWarId: "5001",
    pointsOpponentTag: "#0PPX",
    pointsWarStartTime: sameWarStartTime,
    ...overrides,
  };
}

function makeService(snapshot: any, currentWarStore = createCurrentWarStore()) {
  const service = new WarEventLogService(
    { channels: { fetch: vi.fn() } } as any,
    {
      getCurrentWar: vi.fn().mockResolvedValue(snapshot),
    } as any,
  );
  (service as any).pointsGate = {
    evaluatePollerFetch: vi.fn().mockReturnValue({
      allowed: false,
      fetchReason: "post_war_reconciliation",
    }),
  };
  (service as any).points = {
    fetchSnapshot: vi.fn(),
  };
  (service as any).pointsSync = {
    resetWarStartPointsJob: vi.fn().mockResolvedValue(undefined),
    maybeRunWarStartPointsCheck: vi.fn().mockResolvedValue(undefined),
    getPreviousSyncNum: vi.fn().mockResolvedValue(534),
  };
  (service as any).currentSyncs = {
    upsertPointsSync: vi.fn().mockResolvedValue(undefined),
    markNeedsValidation: vi.fn().mockResolvedValue(undefined),
  };
  prismaMock.currentWar.findUnique.mockImplementation(
    currentWarStore.findUnique,
  );
  prismaMock.currentWar.findFirst.mockImplementation(currentWarStore.findFirst);
  prismaMock.currentWar.updateMany.mockImplementation(
    currentWarStore.updateMany,
  );
  prismaMock.currentWar.update.mockImplementation(currentWarStore.update);
  (service as any).__currentWarStore = currentWarStore;
  (service as any).history = {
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
  (service as any).syncWarAttacksFromWarSnapshot = vi.fn().mockResolvedValue(0);
  (service as any).dispatchDetectedEvent = vi.fn().mockResolvedValue(true);
  (service as any).reconcileWarEndedPointsDiscrepancy = vi.fn().mockResolvedValue(undefined);
  (service as any).fwaPolice = {
    enforceWarViolations: vi.fn().mockResolvedValue(undefined),
  };
  return service;
}

function mutateCurrentWarStore(
  currentWarStore: ReturnType<typeof createCurrentWarStore>,
  overrides: Partial<CurrentWarState>,
) {
  Object.assign(currentWarStore.state, overrides);
}

function makeResolveActiveSyncNumber(pointsBaseline = 534) {
  const allocationService = new ActiveWarSyncResolutionService({
    findLatestSyncNum: vi.fn().mockResolvedValue(pointsBaseline),
  } as any);
  return vi.fn(async (input: any) =>
    allocationService.resolveOrAllocateActiveSyncNumber({
      guildId: input.guildId,
      clanTag: input.clanTag,
      identity: buildActiveWarSyncIdentity({
        warState: input.warState,
        warId: input.warId,
        warStartTime: input.warStartTime,
        opponentTag: input.opponentTag,
      }),
      currentWarSyncNumber: input.currentWarCanonicalSyncNumber,
      currentWarLegacySyncNumber: input.currentWarLegacySyncNumber,
      sameWarPointsSyncNumber: input.sameWarPointsSyncNumber,
      expectedCurrentWarRevisionAt: input.expectedCurrentWarRevisionAt,
      matchType: input.matchType,
      inferredMatchType: input.inferredMatchType,
      allowAllocation: true,
      pollCycle: input.pollCycle,
    }),
  );
}

type CurrentWarUpdateManyKind =
  | "preliminary_rollover"
  | "allocator"
  | "cleanup"
  | "finalization"
  | "other";

function classifyCurrentWarUpdateManyCall(args: { data?: any; where?: any }) {
  if (args?.data?.syncNumber === null) return "preliminary_rollover";
  if (
    args?.data?.fwaPoints !== undefined ||
    args?.data?.opponentFwaPoints !== undefined ||
    args?.data?.warStartFwaPoints !== undefined ||
    args?.data?.warEndFwaPoints !== undefined
  ) {
    return "finalization";
  }
  if (
    args?.data?.pendingEventType === null &&
    args?.data?.pendingEventTargetState === null
  ) {
    return "cleanup";
  }
  if (
    args?.where?.syncNumber === null &&
    args?.data?.syncNumber !== null &&
    args?.data?.syncNumber !== undefined
  ) {
    return "allocator";
  }
  return "other";
}

function getCurrentWarUpdateManyCallsByKind(kind: CurrentWarUpdateManyKind) {
  return prismaMock.currentWar.updateMany.mock.calls
    .map(([args]) => args as { data?: any; where?: any })
    .filter((args) => classifyCurrentWarUpdateManyCall(args) === kind);
}

function getCurrentWarUpdateManyCallsWithNullMatchState() {
  return prismaMock.currentWar.updateMany.mock.calls
    .map(([args]) => args as { data?: any; where?: any })
    .filter(
      (args) =>
        args?.data?.outcome === null || args?.data?.matchType === null,
    );
}

function expectNoPreliminarySyncClear() {
  expect(getCurrentWarUpdateManyCallsByKind("preliminary_rollover")).toHaveLength(0);
}

function expectNoFinalizationUpdateMany() {
  expect(getCurrentWarUpdateManyCallsByKind("finalization")).toHaveLength(0);
}

function configurePreviewDependencies(
  service: WarEventLogService,
  resolution: Record<string, unknown>,
) {
  (service as any).points.fetchSnapshot = vi.fn().mockResolvedValue({
    balance: 100,
  });
  (service as any).syncResolution = {
    getLatestPersistedSyncBaseline: vi.fn().mockResolvedValue(552),
    loadActiveWarCycleContext: vi.fn().mockResolvedValue({}),
    resolveActiveWarSyncFromCanonicalCycle: vi
      .fn()
      .mockResolvedValue(resolution),
  };
  return (service as any).syncResolution;
}

describe("exact same-war points identity validation", () => {
  const intendedWarId = "5002";
  const intendedWarStartTime = newWarStartTime;
  const intendedOpponentTag = "#0PPY";

  function resolvePointsSync(overrides?: Record<string, unknown>) {
    return resolveExactSameWarPointsSyncNumberForTest({
      guildId: "guild-1",
      clanTag: testClanTag,
      intendedWarId,
      intendedWarStartTime,
      intendedOpponentTag,
      pointsWarId: "5002",
      pointsWarStartTime: intendedWarStartTime,
      pointsOpponentTag: intendedOpponentTag,
      pointsSyncNumber: 535,
      pointsNeedsValidation: false,
      ...overrides,
    });
  }

  it("accepts an exact same-war points row", () => {
    expect(resolvePointsSync()).toBe(535);
  });

  it("rejects a dirty same-war points row as corroboration", () => {
    expect(resolvePointsSync({ pointsNeedsValidation: true })).toBeNull();
  });

  it("rejects a different start time", () => {
    expect(
      resolvePointsSync({
        pointsWarStartTime: new Date("2026-03-22T09:00:00.000Z"),
      }),
    ).toBeNull();
  });

  it("rejects a different opponent", () => {
    expect(resolvePointsSync({ pointsOpponentTag: "#0PPZ" })).toBeNull();
  });

  it("rejects conflicting war IDs", () => {
    expect(resolvePointsSync({ pointsWarId: "9999" })).toBeNull();
  });

  it("rejects missing points start", () => {
    expect(resolvePointsSync({ pointsWarStartTime: null })).toBeNull();
  });

  it("rejects missing points opponent", () => {
    expect(resolvePointsSync({ pointsOpponentTag: null })).toBeNull();
  });

  it("rejects invalid points sync values", () => {
    expect(resolvePointsSync({ pointsSyncNumber: 0 })).toBeNull();
    expect(resolvePointsSync({ pointsSyncNumber: -1 })).toBeNull();
    expect(resolvePointsSync({ pointsSyncNumber: Number.NaN })).toBeNull();
  });

  it("allows legacy rows without a war ID when the physical identity matches", () => {
    expect(
      resolvePointsSync({
        pointsWarId: null,
      }),
    ).toBe(535);
  });
});

describe("WarEventLogService sync-number lifecycle", () => {
  it("does not display points sync evidence when the current-war API is unavailable", async () => {
    const service = makeService(null);
    (service as any).coc.getCurrentWar = vi
      .fn()
      .mockRejectedValue(new Error("CoC unavailable"));
    const syncResolution = configurePreviewDependencies(service, {
      syncNumber: 553,
      status: "exact",
      scheduledSyncPostId: "post-current",
      syncTime: prepStartTime,
      reason: "exact_sync_cycle",
      provenance: "canonical_exact",
    });

    const payload = await (service as any).buildTestEventPayload(
      makeSubscriptionRow({
        pointsNeedsValidation: false,
        pointsSyncNum: 553,
      }),
      { eventType: "war_started", source: "current" },
    );

    expect(payload.syncNumber).toBeNull();
    expect(syncResolution.resolveActiveWarSyncFromCanonicalCycle).not.toHaveBeenCalled();
  });

  it("fails closed when the current-war physical identity is incomplete", async () => {
    const service = makeService({
      state: "inWar",
      startTime: null,
      preparationStartTime: null,
      opponent: null,
    });
    const syncResolution = configurePreviewDependencies(service, {
      syncNumber: 553,
      status: "exact",
      scheduledSyncPostId: "post-current",
      syncTime: prepStartTime,
      reason: "exact_sync_cycle",
      provenance: "canonical_exact",
    });

    const payload = await (service as any).buildTestEventPayload(
      makeSubscriptionRow({
        pointsNeedsValidation: false,
        pointsSyncNum: 553,
      }),
      { eventType: "war_started", source: "current" },
    );

    expect(payload.syncNumber).toBeNull();
    expect(syncResolution.resolveActiveWarSyncFromCanonicalCycle).not.toHaveBeenCalled();
  });

  it("uses a canonical active cycle when validated points match it", async () => {
    const service = makeService(
      makeWarSnapshot({
        state: "inWar",
        startTime: sameWarStartTime,
        opponentTag: "#0PPX",
      }),
    );
    const syncResolution = configurePreviewDependencies(service, {
      syncNumber: 553,
      status: "exact",
      scheduledSyncPostId: "post-current",
      syncTime: prepStartTime,
      reason: "exact_sync_cycle",
      provenance: "canonical_exact",
    });

    const payload = await (service as any).buildTestEventPayload(
      makeSubscriptionRow({
        pointsNeedsValidation: false,
        pointsSyncNum: 553,
      }),
      { eventType: "war_started", source: "current" },
    );

    expect(payload.syncNumber).toBe(553);
    expect(
      syncResolution.resolveActiveWarSyncFromCanonicalCycle,
    ).toHaveBeenCalledWith(
      expect.objectContaining({ sameWarPersistedSyncNumber: 553 }),
    );
  });

  it("ignores dirty points when canonical active-cycle resolution succeeds", async () => {
    const service = makeService(
      makeWarSnapshot({
        state: "inWar",
        startTime: sameWarStartTime,
        opponentTag: "#0PPX",
      }),
    );
    const syncResolution = configurePreviewDependencies(service, {
      syncNumber: 553,
      status: "exact",
      scheduledSyncPostId: "post-current",
      syncTime: prepStartTime,
      reason: "exact_sync_cycle",
      provenance: "canonical_exact",
    });

    const payload = await (service as any).buildTestEventPayload(
      makeSubscriptionRow({
        pointsNeedsValidation: true,
        pointsSyncNum: 552,
      }),
      { eventType: "war_started", source: "current" },
    );

    expect(payload.syncNumber).toBe(553);
    expect(
      syncResolution.resolveActiveWarSyncFromCanonicalCycle,
    ).toHaveBeenCalledWith(
      expect.objectContaining({ sameWarPersistedSyncNumber: null }),
    );
  });

  it("displays unknown when validated points conflict with canonical chronology", async () => {
    const service = makeService(
      makeWarSnapshot({
        state: "inWar",
        startTime: sameWarStartTime,
        opponentTag: "#0PPX",
      }),
    );
    const syncResolution = configurePreviewDependencies(service, {
      syncNumber: null,
      status: "conflict",
      scheduledSyncPostId: "post-current",
      syncTime: prepStartTime,
      reason: "points_sync_conflicts_with_active_cycle",
      provenance: "none",
    });

    const payload = await (service as any).buildTestEventPayload(
      makeSubscriptionRow({
        pointsNeedsValidation: false,
        pointsSyncNum: 552,
      }),
      { eventType: "war_started", source: "current" },
    );

    expect(payload.syncNumber).toBeNull();
    expect(syncResolution.resolveActiveWarSyncFromCanonicalCycle).toHaveBeenCalledWith(
      expect.objectContaining({ sameWarPersistedSyncNumber: 552 }),
    );
  });

  it("does not let validated points establish a current preview cycle by themselves", async () => {
    const service = makeService(
      makeWarSnapshot({
        state: "inWar",
        startTime: sameWarStartTime,
        opponentTag: "#0PPX",
      }),
    );
    const syncResolution = configurePreviewDependencies(service, {
      syncNumber: null,
      status: "unresolved",
      scheduledSyncPostId: null,
      syncTime: null,
      reason: "no_previous_canonical_cycle",
      provenance: "none",
    });

    const payload = await (service as any).buildTestEventPayload(
      makeSubscriptionRow({
        pointsNeedsValidation: false,
        pointsSyncNum: 553,
      }),
      { eventType: "war_started", source: "current" },
    );

    expect(payload.syncNumber).toBeNull();
    expect(syncResolution.resolveActiveWarSyncFromCanonicalCycle).toHaveBeenCalledWith(
      expect.objectContaining({ sameWarPersistedSyncNumber: 553 }),
    );
  });

  it("keeps source:last on its historical previous-sync fallback", async () => {
    const service = makeService(null);
    (service as any).coc.getClanWarLogResult = vi.fn().mockResolvedValue({
      status: "available",
      entries: [],
    });
    configurePreviewDependencies(service, {
      syncNumber: 553,
      status: "exact",
      scheduledSyncPostId: "post-current",
      syncTime: prepStartTime,
      reason: "exact_sync_cycle",
      provenance: "canonical_exact",
    });

    const payload = await (service as any).buildTestEventPayload(
      makeSubscriptionRow({
        pointsNeedsValidation: false,
        pointsSyncNum: 553,
      }),
      { eventType: "war_started", source: "last" },
    );

    expect(payload.syncNumber).toBe(552);
  });

  it("keeps a stored last-war fallback when the CoC war log is unavailable", async () => {
    const service = makeService(null);
    (service as any).coc.getClanWarLogResult = vi.fn().mockResolvedValue({
      status: "unavailable",
      statusCode: 503,
    });
    prismaMock.warAttacks.findFirst.mockResolvedValue({
      warId: 1000608,
      clanName: "Rocky Road",
      opponentClanTag: "#0PPX",
      opponentClanName: "Old Opponent",
      warStartTime: sameWarStartTime,
    });
    configurePreviewDependencies(service, {
      syncNumber: 553,
      status: "exact",
      scheduledSyncPostId: "post-current",
      syncTime: prepStartTime,
      reason: "exact_sync_cycle",
      provenance: "canonical_exact",
    });

    const result = await (service as any).buildTestEventPayload(
      makeSubscriptionRow({
        pointsNeedsValidation: false,
        pointsSyncNum: 553,
      }),
      { eventType: "war_started", source: "last" },
    );

    expect(result.status).toBe("ready");
    expect(result.syncNumber).toBe(552);
    expect(result.resolvedWarIdHint).toBe(1000608);
  });

  it("fails closed on the first-poll FWA war_started path and clears the pending marker", async () => {
    const clanTag = "#1AAAA";
    const opponentTag = "#2AAAA";
    const currentWarStore = createCurrentWarStore({
      clanTag,
      opponentTag: null,
      warId: 5001,
      syncNumber: 534,
      syncNum: 534,
      state: "notInWar",
      prepStartTime,
      startTime: prepStartTime,
      opponentName: "Old Opponent",
      matchType: "BL",
      inferredMatchType: false,
      fwaPoints: 88,
      opponentFwaPoints: 77,
      outcome: "WIN",
      warStartFwaPoints: 88,
      warEndFwaPoints: 92,
      clanStars: 26,
      opponentStars: 22,
    });
    prismaMock.$queryRaw.mockResolvedValueOnce([
      makeSubscriptionRow({
        clanTag,
        opponentTag: null,
        warId: 5001,
        syncNumber: 534,
        syncNum: 534,
        pointsSyncNum: 534,
        state: "unknown",
        startTime: prepStartTime,
        prepStartTime,
        opponentName: "Old Opponent",
        pointsWarStartTime: prepStartTime,
        updatedAt: currentWarStore.state.updatedAt,
      }),
    ]);
    prismaMock.currentWar.findFirst.mockResolvedValueOnce({
      warId: 5002,
      syncNumber: null,
      state: "preparation",
      startTime: newWarStartTime,
      opponentTag,
      updatedAt: currentWarStore.state.updatedAt,
    });
    prismaMock.currentWar.findUnique.mockImplementation(async () =>
      currentWarStore.snapshot(),
    );
    const service = makeService(
      makeWarSnapshot({
        state: "preparation",
        startTime: newWarStartTime,
        opponentTag,
      }),
      currentWarStore,
    );
    (service as any).resolveNotifyEventSyncNumber = vi.fn().mockResolvedValue(534);
    (service as any).pointsGate = {
      evaluatePollerFetch: vi.fn().mockReturnValue({
        allowed: true,
        fetchReason: "post_war_reconciliation",
      }),
    };
    (service as any).points.fetchSnapshot = vi.fn().mockImplementation(
      async (tag: string) => ({
        balance: 100,
        winnerBoxTags: tag === clanTag ? [opponentTag] : [],
        winnerBoxText: "Marked as an FWA match",
        activeFwa: true,
        notFound: false,
        fetchedAtMs: Date.now(),
        effectiveSync: null,
      }),
    );
    const resolveActiveSyncNumber = makeResolveActiveSyncNumber();
    const initialRevision = currentWarStore.state.updatedAt;

    await (service as any).processSubscription("guild-1", clanTag, {
      previousSync: 534,
      activeSync: 534,
      resolveActiveSyncNumber,
    });

    expect(prismaMock.currentWar.updateMany).toHaveBeenCalledTimes(3);
    const [rolloverCall, finalizationCall, cleanupCall] =
      prismaMock.currentWar.updateMany.mock.calls.map(([args]) => args as any);
    expect(getCurrentWarUpdateManyCallsWithNullMatchState()).toHaveLength(2);
    expect(rolloverCall.data).toMatchObject({
      outcome: null,
      matchType: null,
    });
    expect(resolveActiveSyncNumber).toHaveBeenCalledWith(
      expect.objectContaining({
        expectedCurrentWarRevisionAt: rolloverCall.data.updatedAt,
        currentWarCanonicalSyncNumber: null,
        currentWarLegacySyncNumber: null,
        sameWarPointsSyncNumber: null,
      }),
    );
    expect(rolloverCall.data.updatedAt.getTime()).toBeGreaterThan(
      initialRevision.getTime(),
    );
    expect(finalizationCall.data.updatedAt.getTime()).toBeGreaterThan(
      rolloverCall.data.updatedAt.getTime(),
    );
    expect(getCurrentWarUpdateManyCallsByKind("cleanup")).toHaveLength(1);
    expect(cleanupCall.data).toMatchObject({
      pendingEventType: null,
      pendingEventTargetState: null,
    });
    expect((service as any).resolveNotifyEventSyncNumber).not.toHaveBeenCalled();
    expect((service as any).dispatchDetectedEvent).toHaveBeenCalledTimes(1);
    expect(currentWarStore.state).toMatchObject({
      warId: 5002,
      syncNumber: null,
      state: "preparation",
      opponentTag,
      pendingEventType: null,
      pendingEventTargetState: null,
      matchType: "FWA",
    });
    expect(currentWarStore.state.matchType).toBe("FWA");
    expect(currentWarStore.state.fwaPoints).toBe(100);
    expect(currentWarStore.state.opponentFwaPoints).toBe(100);
    expect(currentWarStore.state.clanStars).toBe(0);
    expect(currentWarStore.state.opponentStars).toBe(0);
  });

  it("leaves the pending marker untouched when delivery becomes unavailable", async () => {
    const clanTag = "#1AAAA";
    const opponentTag = "#2AAAA";
    const currentWarStore = createCurrentWarStore({
      clanTag,
      opponentTag,
      warId: 5001,
      syncNumber: 534,
      syncNum: 534,
      state: "preparation",
      prepStartTime,
      startTime: prepStartTime,
      opponentName: "Old Opponent",
    });
    prismaMock.$queryRaw.mockResolvedValueOnce([
      makeSubscriptionRow({
        clanTag,
        opponentTag,
        warId: 5001,
        syncNumber: 534,
        syncNum: 534,
        pointsSyncNum: 534,
        state: "preparation",
        startTime: prepStartTime,
        prepStartTime,
        opponentName: "Old Opponent",
        pointsWarStartTime: prepStartTime,
        updatedAt: currentWarStore.state.updatedAt,
      }),
    ]);
    prismaMock.currentWar.findFirst.mockResolvedValueOnce({ warId: 5002 });
    prismaMock.currentWar.findUnique.mockImplementation(async () =>
      currentWarStore.snapshot(),
    );
    const service = makeService(
      makeWarSnapshot({
        state: "inWar",
        startTime: newWarStartTime,
        opponentTag,
      }),
      currentWarStore,
    );
    (service as any).dispatchDetectedEvent = vi.fn().mockResolvedValue({
      state: "unavailable",
      warId: "5002",
      reason: "existing_message_lookup_failed",
    });
    (service as any).pointsGate = {
      evaluatePollerFetch: vi.fn().mockReturnValue({
        allowed: true,
        fetchReason: "post_war_reconciliation",
      }),
    };
    (service as any).points.fetchSnapshot = vi.fn().mockImplementation(
      async (tag: string) => ({
        balance: 100,
        winnerBoxTags: tag === clanTag ? [opponentTag] : [],
        winnerBoxText: "Marked as an FWA match",
        activeFwa: true,
        notFound: false,
        fetchedAtMs: Date.now(),
        effectiveSync: null,
      }),
    );
    const resolveActiveSyncNumber = makeResolveActiveSyncNumber();

    await (service as any).processSubscription("guild-1", clanTag, {
      previousSync: 534,
      activeSync: 534,
      resolveActiveSyncNumber,
    });

    expect((service as any).dispatchDetectedEvent).toHaveBeenCalledTimes(1);
    expect(getCurrentWarUpdateManyCallsByKind("cleanup")).toHaveLength(0);
    expect(currentWarStore.state).toMatchObject({
      warId: 5002,
      syncNumber: null,
      state: "inWar",
      opponentTag,
      pendingEventType: "battle_day",
      pendingEventTargetState: "inWar",
    });
  });

  it("leaves a retryable pending marker when canonical assignment is unavailable", async () => {
    const clanTag = "#1AAAA";
    const oldOpponentTag = "#0PPX";
    const newOpponentTag = "#2AAAA";
    const currentWarStore = createCurrentWarStore({
      clanTag,
      warId: 5001,
      syncNumber: 534,
      syncNum: 534,
      state: "notInWar",
      prepStartTime,
      startTime: prepStartTime,
      opponentTag: oldOpponentTag,
      opponentName: "Old Opponent",
      clanName: "Rocky Road",
    });
    prismaMock.$queryRaw.mockResolvedValueOnce([
      makeSubscriptionRow({
        clanTag,
        opponentTag: oldOpponentTag,
        warId: 5001,
        syncNumber: 534,
        syncNum: 534,
        pointsSyncNum: 534,
        state: "unknown",
        startTime: sameWarStartTime,
        prepStartTime: sameWarStartTime,
        opponentName: "Old Opponent",
        pointsWarId: "5001",
        pointsWarStartTime: sameWarStartTime,
        pointsOpponentTag: oldOpponentTag,
        updatedAt: currentWarStore.state.updatedAt,
      }),
    ]);
    prismaMock.currentWar.findFirst.mockResolvedValueOnce({ warId: 5002 });
    prismaMock.currentWar.findUnique.mockImplementationOnce(async () =>
      currentWarStore.snapshot(),
    );
    const service = makeService(
      makeWarSnapshot({
        state: "preparation",
        startTime: newWarStartTime,
        opponentTag: newOpponentTag,
      }),
      currentWarStore,
    );
    (service as any).pointsGate = {
      evaluatePollerFetch: vi.fn().mockReturnValue({
        allowed: true,
        fetchReason: "post_war_reconciliation",
      }),
    };
    (service as any).points.fetchSnapshot = vi.fn().mockImplementation(
      async (tag: string) => ({
        balance: 100,
        winnerBoxTags: tag === clanTag ? [newOpponentTag] : [],
        winnerBoxText: "Marked as an FWA match",
        activeFwa: true,
        notFound: false,
        fetchedAtMs: Date.now(),
        effectiveSync: 535,
      }),
    );
    const resolveActiveSyncNumber = vi.fn().mockResolvedValue({
      syncNumber: null,
      proposedSyncNumber: null,
      usable: false,
      source: "unavailable",
      shouldPersist: false,
      persistence: "conflict",
      validation: null,
      latestPersistedSyncNumber: null,
      activeCycleSyncNumber: null,
      sameWarPointsSyncNumber: null,
      persistedSyncNumber: null,
      persistedRevisionAt: null,
    });

    await (service as any).processSubscription("guild-1", clanTag, {
      previousSync: 534,
      activeSync: null,
      resolveActiveSyncNumber,
    });

    expect(resolveActiveSyncNumber).toHaveBeenCalledWith(
      expect.objectContaining({
        expectedCurrentWarRevisionAt: expect.any(Date),
        currentWarCanonicalSyncNumber: null,
        currentWarLegacySyncNumber: null,
        sameWarPointsSyncNumber: null,
      }),
    );
    expect(prismaMock.currentWar.updateMany).toHaveBeenCalledTimes(1);
    expect(getCurrentWarUpdateManyCallsByKind("preliminary_rollover")).toHaveLength(
      1,
    );
    expect(getCurrentWarUpdateManyCallsByKind("finalization")).toHaveLength(0);
    expect(getCurrentWarUpdateManyCallsByKind("cleanup")).toHaveLength(0);
    expect((service as any).currentSyncs.upsertPointsSync).not.toHaveBeenCalled();
    expect((service as any).dispatchDetectedEvent).not.toHaveBeenCalled();
    expect(currentWarStore.state).toMatchObject({
      warId: 5002,
      syncNumber: null,
      syncNum: null,
      state: "preparation",
      opponentTag: newOpponentTag,
      pendingEventType: "war_started",
      pendingEventTargetState: "preparation",
      matchType: null,
      inferredMatchType: true,
      fwaPoints: null,
      opponentFwaPoints: null,
      outcome: null,
      warStartFwaPoints: null,
      warEndFwaPoints: null,
      clanStars: null,
      opponentStars: null,
    });
  });

  it("uses the canonical sync number for battle_day payloads and clears the pending marker", async () => {
    const clanTag = "#1AAAA";
    const opponentTag = "#2AAAA";
    const currentWarStore = createCurrentWarStore({
      clanTag,
      opponentTag,
      warId: 5001,
      syncNumber: 534,
      syncNum: 534,
      state: "preparation",
      prepStartTime,
      startTime: prepStartTime,
      opponentName: "Old Opponent",
    });
    prismaMock.$queryRaw.mockResolvedValueOnce([
      makeSubscriptionRow({
        clanTag,
        opponentTag,
        warId: 5001,
        syncNumber: 534,
        syncNum: 534,
        pointsSyncNum: 534,
        state: "preparation",
        startTime: prepStartTime,
        prepStartTime,
        opponentName: "Old Opponent",
        pointsWarStartTime: prepStartTime,
        updatedAt: currentWarStore.state.updatedAt,
      }),
    ]);
    prismaMock.currentWar.findFirst.mockResolvedValueOnce({ warId: 5002 });
    prismaMock.currentWar.findUnique.mockImplementation(async () =>
      currentWarStore.snapshot(),
    );
    const service = makeService(
      makeWarSnapshot({
        state: "inWar",
        startTime: newWarStartTime,
        opponentTag,
      }),
      currentWarStore,
    );
    (service as any).resolveNotifyEventSyncNumber = vi.fn().mockResolvedValue(534);
    (service as any).pointsGate = {
      evaluatePollerFetch: vi.fn().mockReturnValue({
        allowed: true,
        fetchReason: "post_war_reconciliation",
      }),
    };
    (service as any).points.fetchSnapshot = vi.fn().mockImplementation(
      async (tag: string) => ({
        balance: 100,
        winnerBoxTags: tag === clanTag ? [opponentTag] : [],
        winnerBoxText: "Marked as an FWA match",
        activeFwa: true,
        notFound: false,
        fetchedAtMs: Date.now(),
        effectiveSync: null,
      }),
    );
    const resolveActiveSyncNumber = makeResolveActiveSyncNumber();
    const initialRevision = currentWarStore.state.updatedAt;

    await (service as any).processSubscription("guild-1", clanTag, {
      previousSync: 534,
      activeSync: 534,
      resolveActiveSyncNumber,
    });

    expect(prismaMock.currentWar.updateMany).toHaveBeenCalledTimes(3);
    const [rolloverCall, finalizationCall, cleanupCall] =
      prismaMock.currentWar.updateMany.mock.calls.map(([args]) => args as any);
    expect(resolveActiveSyncNumber).toHaveBeenCalledWith(
      expect.objectContaining({
        expectedCurrentWarRevisionAt: rolloverCall.data.updatedAt,
        currentWarCanonicalSyncNumber: null,
        currentWarLegacySyncNumber: null,
        sameWarPointsSyncNumber: null,
      }),
    );
    expect(rolloverCall.data.updatedAt.getTime()).toBeGreaterThan(
      initialRevision.getTime(),
    );
    expect(finalizationCall.data.updatedAt.getTime()).toBeGreaterThan(
      rolloverCall.data.updatedAt.getTime(),
    );
    expect(cleanupCall.data).toMatchObject({
      pendingEventType: null,
      pendingEventTargetState: null,
    });
    expect((service as any).resolveNotifyEventSyncNumber).not.toHaveBeenCalled();
    expect((service as any).dispatchDetectedEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        payload: expect.objectContaining({
          eventType: "battle_day",
          syncNumber: null,
        }),
      }),
    );
    expect(currentWarStore.state).toMatchObject({
      warId: 5002,
      syncNumber: null,
      state: "inWar",
      opponentTag,
      pendingEventType: null,
      pendingEventTargetState: null,
    });
  });

  it("keeps the canonical sync number during a routine preparation refresh", async () => {
    const currentWarStore = createCurrentWarStore({
      state: "preparation",
      prepStartTime,
      startTime: sameWarStartTime,
      opponentTag: "#0PPX",
      matchType: "FWA",
      outcome: "WIN",
    });
    prismaMock.$queryRaw.mockResolvedValueOnce([
      makeSubscriptionRow({
        state: "preparation",
        matchType: "FWA",
        outcome: "WIN",
        pointsConfirmedByClanMail: true,
        pointsNeedsValidation: false,
        pointsLastKnownMatchType: "FWA",
        pointsLastKnownOutcome: "WIN",
        updatedAt: currentWarStore.state.updatedAt,
      }),
    ]);
    const service = makeService(
      makeWarSnapshot({
        state: "preparation",
        startTime: sameWarStartTime,
        opponentTag: "#0PPX",
      }),
      currentWarStore,
    );
    const resolveActiveSyncNumber = makeResolveActiveSyncNumber();

    await (service as any).processSubscription("guild-1", testClanTag, {
      previousSync: 534,
      activeSync: 534,
      resolveActiveSyncNumber,
    });

    expect(resolveActiveSyncNumber).toHaveBeenCalledWith(
      expect.objectContaining({
        currentWarCanonicalSyncNumber: 534,
        currentWarLegacySyncNumber: 534,
        sameWarPointsSyncNumber: 534,
      }),
    );
    expectNoPreliminarySyncClear();
    expect(getCurrentWarUpdateManyCallsWithNullMatchState()).toHaveLength(0);
    expect(currentWarStore.state.syncNumber).toBe(534);
  });

  it("keeps the canonical sync number during a routine inWar refresh", async () => {
    const currentWarStore = createCurrentWarStore({
      state: "inWar",
      prepStartTime,
      startTime: sameWarStartTime,
      opponentTag: "#0PPX",
      matchType: "FWA",
      outcome: "WIN",
    });
    prismaMock.$queryRaw.mockResolvedValueOnce([
      makeSubscriptionRow({
        state: "inWar",
        matchType: "FWA",
        outcome: "WIN",
        pointsConfirmedByClanMail: true,
        pointsNeedsValidation: false,
        pointsLastKnownMatchType: "FWA",
        pointsLastKnownOutcome: "WIN",
        updatedAt: currentWarStore.state.updatedAt,
      }),
    ]);
    const service = makeService(
      makeWarSnapshot({
        state: "inWar",
        startTime: sameWarStartTime,
        opponentTag: "#0PPX",
      }),
      currentWarStore,
    );
    const resolveActiveSyncNumber = makeResolveActiveSyncNumber();

    await (service as any).processSubscription("guild-1", testClanTag, {
      previousSync: 534,
      activeSync: 534,
      resolveActiveSyncNumber,
    });

    expect(resolveActiveSyncNumber).toHaveBeenCalledWith(
      expect.objectContaining({
        currentWarCanonicalSyncNumber: 534,
        currentWarLegacySyncNumber: 534,
        sameWarPointsSyncNumber: 534,
      }),
    );
    expectNoPreliminarySyncClear();
    expect(getCurrentWarUpdateManyCallsWithNullMatchState()).toHaveLength(0);
    expect(currentWarStore.state.syncNumber).toBe(534);
  });

  it("self-heals the incident row by persisting the war ID before recovering sync 534", async () => {
    const incidentStartTime = new Date("2026-07-16T20:03:41.000Z");
    const initialRevision = new Date("2026-07-16T03:16:54.876Z");
    const incidentOpponentTag = "#2RU0J9QQJ";
    const currentWarStore = createCurrentWarStore({
      warId: null,
      syncNumber: null,
      syncNum: null,
      state: "preparation",
      prepStartTime: incidentStartTime,
      startTime: incidentStartTime,
      endTime: null,
      opponentTag: incidentOpponentTag,
      opponentName: "Confirmed Opponent",
      clanName: "Rocky Road",
      matchType: "FWA",
      inferredMatchType: true,
      fwaPoints: 120,
      opponentFwaPoints: 120,
      outcome: null,
      warStartFwaPoints: null,
      warEndFwaPoints: null,
      clanStars: null,
      opponentStars: null,
      updatedAt: initialRevision,
    });
    prismaMock.$queryRaw
      .mockResolvedValueOnce([
        makeSubscriptionRow({
          warId: null,
          syncNumber: null,
          syncNum: null,
          state: "preparation",
          prepStartTime: incidentStartTime,
          startTime: incidentStartTime,
          endTime: null,
          opponentTag: incidentOpponentTag,
          opponentName: "Confirmed Opponent",
          clanName: "Rocky Road",
          matchType: "FWA",
          inferredMatchType: true,
          fwaPoints: 120,
          opponentFwaPoints: 120,
          outcome: null,
          warStartFwaPoints: null,
          warEndFwaPoints: null,
          clanStars: null,
          opponentStars: null,
          pointsConfirmedByClanMail: true,
          pointsNeedsValidation: false,
          pointsLastKnownMatchType: "FWA",
          pointsLastKnownOutcome: null,
          pointsLastKnownSyncNumber: 534,
          pointsSyncNum: 534,
          pointsWarId: null,
          pointsWarStartTime: incidentStartTime,
          pointsOpponentTag: incidentOpponentTag,
          updatedAt: initialRevision,
        }),
      ])
      .mockResolvedValueOnce([{ warId: 1000609n }]);

    const service = makeService(
      makeWarSnapshot({
        state: "preparation",
        startTime: incidentStartTime,
        opponentTag: incidentOpponentTag,
        opponentName: "Confirmed Opponent",
      }),
      currentWarStore,
    );
    const resolveActiveSyncNumber = makeResolveActiveSyncNumber(534);
    const initialUpdatedAt = currentWarStore.state.updatedAt.getTime();

    const processed = await (service as any).processSubscription(
      "guild-1",
      testClanTag,
      {
        previousSync: 533,
        activeSync: 533,
        resolveActiveSyncNumber,
      },
    );

    expect(processed).toBe(false);
    expect(resolveActiveSyncNumber).toHaveBeenCalledWith(
      expect.objectContaining({
        currentWarCanonicalSyncNumber: null,
        currentWarLegacySyncNumber: null,
        sameWarPointsSyncNumber: 534,
      }),
    );

    const updateCalls = prismaMock.currentWar.updateMany.mock.calls.map(
      ([args]) => args as { data?: any; where?: any },
    );
    const warIdWriteIndex = updateCalls.findIndex(
      (args) => Number(args.data?.warId) > 0 && args.data?.syncNumber === undefined,
    );
    const syncWriteIndex = updateCalls.findIndex(
      (args) => Number(args.data?.syncNumber) === 534,
    );

    expect(warIdWriteIndex).toBeGreaterThanOrEqual(0);
    expect(syncWriteIndex).toBeGreaterThan(warIdWriteIndex);
    expect(currentWarStore.state).toMatchObject({
      warId: 1000609,
      syncNumber: 534,
      state: "preparation",
      opponentTag: incidentOpponentTag,
    });
    expect(currentWarStore.state.updatedAt.getTime()).toBeGreaterThan(
      initialUpdatedAt,
    );
  });

  it("retains the canonical sync number for the same physical war", async () => {
    prismaMock.$queryRaw.mockResolvedValueOnce([makeSubscriptionRow()]);
    const service = makeService(
      makeWarSnapshot({
        state: "inWar",
        startTime: sameWarStartTime,
        opponentTag: "#0PPX",
      }),
    );
    const resolveActiveSyncNumber = vi.fn().mockResolvedValue({
      syncNumber: 534,
      proposedSyncNumber: 534,
      usable: true,
      source: "existing_current_war",
      shouldPersist: false,
      persistence: "not_needed",
      validation: "matched",
      latestPersistedSyncNumber: 534,
      activeCycleSyncNumber: 534,
      sameWarPointsSyncNumber: 534,
      persistedSyncNumber: 534,
      persistedRevisionAt: null,
    });

    await (service as any).processSubscription("guild-1", testClanTag, {
      previousSync: 533,
      activeSync: 534,
      resolveActiveSyncNumber,
    });

    expect(resolveActiveSyncNumber).toHaveBeenCalledWith(
      expect.objectContaining({
        currentWarCanonicalSyncNumber: 534,
        currentWarLegacySyncNumber: 534,
        sameWarPointsSyncNumber: null,
      }),
    );
    expectNoPreliminarySyncClear();
    expect(prismaMock.currentWar.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          syncNumber: 534,
        }),
      }),
    );
    expect((service as any).dispatchDetectedEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        payload: expect.objectContaining({
          syncNumber: 534,
        }),
      }),
    );
  });

  it("continues finalization and war attack refresh for a non-FWA legacy sync row", async () => {
    const currentWarStore = createCurrentWarStore({
      state: "inWar",
      warId: 5001,
      syncNumber: null,
      syncNum: 534,
      prepStartTime: sameWarStartTime,
      startTime: sameWarStartTime,
      opponentTag: "#0PPX",
      opponentName: "Old Opponent",
      clanName: "Rocky Road",
      matchType: "MM",
      inferredMatchType: false,
    });
    prismaMock.$queryRaw.mockResolvedValueOnce([
      makeSubscriptionRow({
        state: "inWar",
        matchType: "MM",
        syncNumber: null,
        syncNum: 534,
        prepStartTime: sameWarStartTime,
        startTime: sameWarStartTime,
        opponentTag: "#0PPX",
        opponentName: "Old Opponent",
        pointsWarStartTime: sameWarStartTime,
        updatedAt: currentWarStore.state.updatedAt,
      }),
    ]);
    const service = makeService(
      makeWarSnapshot({
        state: "inWar",
        startTime: sameWarStartTime,
        opponentTag: "#0PPX",
      }),
      currentWarStore,
    );
    const resolveActiveSyncNumber = makeResolveActiveSyncNumber();

    await expect(
      (service as any).processSubscription("guild-1", testClanTag, {
        previousSync: 533,
        activeSync: 534,
        resolveActiveSyncNumber,
      }),
    ).resolves.toBe(false);

    expect(resolveActiveSyncNumber).toHaveBeenCalledWith(
      expect.objectContaining({
        currentWarCanonicalSyncNumber: null,
        currentWarLegacySyncNumber: 534,
        matchType: "MM",
        inferredMatchType: false,
      }),
    );
    expect((service as any).syncWarAttacksFromWarSnapshot).toHaveBeenCalledTimes(
      1,
    );
    expect(currentWarStore.state.syncNumber).toBeNull();
    expect(currentWarStore.state.syncNum).toBe(534);
  });

  it("keeps a same-war sync intact if the resolver throws", async () => {
    const currentWarStore = createCurrentWarStore({
      state: "preparation",
      prepStartTime,
      startTime: sameWarStartTime,
      opponentTag: "#0PPX",
    });
    prismaMock.$queryRaw.mockResolvedValueOnce([
      makeSubscriptionRow({
        state: "preparation",
        pointsNeedsValidation: false,
        updatedAt: currentWarStore.state.updatedAt,
      }),
    ]);
    const service = makeService(
      makeWarSnapshot({
        state: "preparation",
        startTime: sameWarStartTime,
        opponentTag: "#0PPX",
      }),
      currentWarStore,
    );
    const resolveActiveSyncNumber = vi
      .fn()
      .mockRejectedValue(new Error("sync resolver boom"));

    await expect(
      (service as any).processSubscription("guild-1", testClanTag, {
        previousSync: 534,
        activeSync: 534,
        resolveActiveSyncNumber,
      }),
    ).rejects.toThrow("sync resolver boom");

    expect(resolveActiveSyncNumber).toHaveBeenCalledWith(
      expect.objectContaining({
        currentWarCanonicalSyncNumber: 534,
      }),
    );
    expectNoPreliminarySyncClear();
    expect(currentWarStore.state.syncNumber).toBe(534);
  });

  it("keeps a same-war sync intact when the final CAS misses", async () => {
    const currentWarStore = createCurrentWarStore({
      state: "preparation",
      prepStartTime,
      startTime: sameWarStartTime,
      opponentTag: "#0PPX",
    });
    prismaMock.$queryRaw.mockResolvedValueOnce([
      makeSubscriptionRow({
        state: "preparation",
        pointsNeedsValidation: false,
        updatedAt: currentWarStore.state.updatedAt,
      }),
    ]);
    prismaMock.currentWar.findUnique
      .mockImplementationOnce(async () => currentWarStore.snapshot())
      .mockImplementationOnce(async () => {
        const snapshot = currentWarStore.snapshot();
        mutateCurrentWarStore(currentWarStore, {
          opponentName: "Fresh Opponent",
          clanName: "Fresh Clan",
          updatedAt: new Date(currentWarStore.state.updatedAt.getTime() + 1000),
        });
        return snapshot;
      });
    const service = makeService(
      makeWarSnapshot({
        state: "preparation",
        startTime: sameWarStartTime,
        opponentTag: "#0PPX",
      }),
      currentWarStore,
    );
    const resolveActiveSyncNumber = makeResolveActiveSyncNumber();

    await (service as any).processSubscription("guild-1", testClanTag, {
      previousSync: 534,
      activeSync: 534,
      resolveActiveSyncNumber,
    });

    expectNoPreliminarySyncClear();
    expect(prismaMock.currentWar.updateMany).toHaveBeenCalledTimes(1);
    expect(
      prismaMock.currentWar.updateMany.mock.calls[0]?.[0]?.where?.updatedAt?.getTime(),
    ).not.toBe(currentWarStore.state.updatedAt.getTime());
    expect(currentWarStore.state.syncNumber).toBe(534);
    expect(currentWarStore.state.opponentName).toBe("Opponent");
    expect(currentWarStore.state.clanName).toBe("Rocky Road");
  });

  it("keeps the completed-war canonical sync during war-ended processing", async () => {
    const currentWarStore = createCurrentWarStore({
      state: "inWar",
      prepStartTime,
      startTime: sameWarStartTime,
      opponentTag: "#0PPX",
    });
    prismaMock.$queryRaw.mockResolvedValueOnce([
      makeSubscriptionRow({
        state: "inWar",
        updatedAt: currentWarStore.state.updatedAt,
      }),
    ]);
    const service = makeService(
      makeWarSnapshot({
        state: "notInWar",
        startTime: sameWarStartTime,
        opponentTag: "#0PPX",
      }),
      currentWarStore,
    );
    (service as any).resolveNotifyEventSyncNumber = vi.fn().mockResolvedValue(534);

    await (service as any).processSubscription("guild-1", testClanTag, {
      previousSync: 534,
      activeSync: 534,
    });

    expectNoPreliminarySyncClear();
    expect(currentWarStore.state.syncNumber).toBe(534);
  });

  it("rejects a stale same-war row before finalization reread", async () => {
    const currentWarStore = createCurrentWarStore({
      warId: 5001,
      syncNumber: 534,
      syncNum: 534,
      state: "inWar",
      prepStartTime: sameWarStartTime,
      startTime: sameWarStartTime,
      opponentTag: "#0PPX",
      opponentName: "Old Opponent",
      clanName: "Rocky Road",
    });
    prismaMock.$queryRaw.mockResolvedValueOnce([
      makeSubscriptionRow({
        warId: 5001,
        syncNumber: 534,
        syncNum: 534,
        state: "inWar",
        startTime: sameWarStartTime,
        prepStartTime: sameWarStartTime,
        opponentTag: "#0PPX",
        pointsWarStartTime: sameWarStartTime,
        updatedAt: currentWarStore.state.updatedAt,
      }),
    ]);
    prismaMock.currentWar.findUnique.mockImplementationOnce(async () => {
      mutateCurrentWarStore(currentWarStore, {
        warId: 5003,
        syncNumber: 999,
        syncNum: 999,
        state: "inWar",
        prepStartTime: new Date("2026-03-22T09:00:00.000Z"),
        startTime: new Date("2026-03-22T09:00:00.000Z"),
        endTime: null,
        opponentTag: "#0PPZ",
        opponentName: "Third Opponent",
        clanName: "Rocky Road",
        updatedAt: new Date(currentWarStore.state.updatedAt.getTime() + 1000),
      });
      return currentWarStore.snapshot();
    });
    const service = makeService(
      makeWarSnapshot({
        state: "inWar",
        startTime: sameWarStartTime,
        opponentTag: "#0PPX",
      }),
      currentWarStore,
    );
    const resolveActiveSyncNumber = vi.fn().mockResolvedValue({
      syncNumber: 534,
      proposedSyncNumber: 534,
      usable: true,
      source: "existing_current_war",
      shouldPersist: false,
      persistence: "not_needed",
      validation: "matched",
      latestPersistedSyncNumber: 534,
      activeCycleSyncNumber: 534,
      sameWarPointsSyncNumber: 534,
      persistedSyncNumber: 534,
      persistedRevisionAt: null,
    });

    await expect(
      (service as any).processSubscription("guild-1", testClanTag, {
        previousSync: 533,
        activeSync: 534,
        resolveActiveSyncNumber,
      }),
    ).resolves.toBe(false);

    expectNoPreliminarySyncClear();
    expectNoFinalizationUpdateMany();
    expect((service as any).currentSyncs.upsertPointsSync).not.toHaveBeenCalled();
    expect((service as any).syncWarAttacksFromWarSnapshot).not.toHaveBeenCalled();
    expect((service as any).fwaPolice.enforceWarViolations).not.toHaveBeenCalled();
    expect((service as any).dispatchDetectedEvent).not.toHaveBeenCalled();
    expect(currentWarStore.state).toMatchObject({
      warId: 5003,
      syncNumber: 999,
      state: "inWar",
      opponentTag: "#0PPZ",
    });
  });

  it("rejects a stale rollover snapshot and stops processing", async () => {
    const currentWarStore = createCurrentWarStore({
      warId: 5001,
      syncNumber: 534,
      syncNum: 534,
      state: "preparation",
      prepStartTime,
      startTime: prepStartTime,
      opponentTag: "#0PPX",
      opponentName: "Old Opponent",
      clanName: "Rocky Road",
    });
    prismaMock.$queryRaw.mockResolvedValueOnce([
      makeSubscriptionRow({
        warId: 5001,
        syncNumber: 534,
        syncNum: 534,
        state: "preparation",
        startTime: prepStartTime,
        prepStartTime,
        opponentTag: "#0PPX",
        pointsWarStartTime: prepStartTime,
        updatedAt: currentWarStore.state.updatedAt,
      }),
    ]);
    prismaMock.currentWar.findFirst.mockResolvedValueOnce({ warId: 5002 });
    prismaMock.currentWar.findUnique.mockImplementationOnce(async () => {
      const snapshot = currentWarStore.snapshot();
      mutateCurrentWarStore(currentWarStore, {
        warId: 5003,
        syncNumber: 999,
        syncNum: 999,
        state: "inWar",
        prepStartTime: new Date("2026-03-22T09:00:00.000Z"),
        startTime: new Date("2026-03-22T09:00:00.000Z"),
        endTime: null,
        opponentTag: "#0PPZ",
        opponentName: "New Opponent",
        clanName: "Rocky Road",
        updatedAt: new Date(currentWarStore.state.updatedAt.getTime() + 1000),
      });
      return snapshot;
    });
    const service = makeService(
      makeWarSnapshot({
        state: "inWar",
        startTime: newWarStartTime,
        opponentTag: "#0PPY",
      }),
      currentWarStore,
    );
    (service as any).pointsGate = {
      evaluatePollerFetch: vi.fn().mockReturnValue({
        allowed: false,
        fetchReason: "post_war_reconciliation",
      }),
    };
    const resolveActiveSyncNumber = makeResolveActiveSyncNumber();

    await expect(
      (service as any).processSubscription("guild-1", testClanTag, {
        previousSync: 534,
        activeSync: 534,
        resolveActiveSyncNumber,
      }),
    ).resolves.toBe(false);

    expect(resolveActiveSyncNumber).not.toHaveBeenCalled();
    expect((service as any).currentSyncs.upsertPointsSync).not.toHaveBeenCalled();
    expect((service as any).syncWarAttacksFromWarSnapshot).not.toHaveBeenCalled();
    expect((service as any).fwaPolice.enforceWarViolations).not.toHaveBeenCalled();
    expect((service as any).dispatchDetectedEvent).not.toHaveBeenCalled();
    expect(prismaMock.currentWar.updateMany).toHaveBeenCalledTimes(1);
  });

  it("rejects a stale snapshot that is already unrelated before the first rollover reread", async () => {
    const currentWarStore = createCurrentWarStore({
      warId: 5003,
      syncNumber: 999,
      syncNum: 999,
      state: "inWar",
      prepStartTime: new Date("2026-03-22T09:00:00.000Z"),
      startTime: new Date("2026-03-22T09:00:00.000Z"),
      opponentTag: "#0PPZ",
      opponentName: "Third Opponent",
      clanName: "Rocky Road",
    });
    prismaMock.$queryRaw.mockResolvedValueOnce([
      makeSubscriptionRow({
        warId: 5001,
        syncNumber: 534,
        syncNum: 534,
        state: "preparation",
        startTime: prepStartTime,
        prepStartTime,
        opponentTag: "#0PPX",
        pointsWarStartTime: prepStartTime,
        updatedAt: currentWarStore.state.updatedAt,
      }),
    ]);
    prismaMock.currentWar.findFirst.mockResolvedValueOnce({ warId: 5002 });
    const service = makeService(
      makeWarSnapshot({
        state: "inWar",
        startTime: newWarStartTime,
        opponentTag: "#0PPY",
      }),
      currentWarStore,
    );
    (service as any).pointsGate = {
      evaluatePollerFetch: vi.fn().mockReturnValue({
        allowed: false,
        fetchReason: "post_war_reconciliation",
      }),
    };
    const resolveActiveSyncNumber = makeResolveActiveSyncNumber();

    await expect(
      (service as any).processSubscription("guild-1", testClanTag, {
        previousSync: 534,
        activeSync: 534,
        resolveActiveSyncNumber,
      }),
    ).resolves.toBe(false);

    expect(prismaMock.currentWar.updateMany).not.toHaveBeenCalled();
    expect(resolveActiveSyncNumber).not.toHaveBeenCalled();
    expect((service as any).currentSyncs.upsertPointsSync).not.toHaveBeenCalled();
    expect((service as any).syncWarAttacksFromWarSnapshot).not.toHaveBeenCalled();
    expect((service as any).fwaPolice.enforceWarViolations).not.toHaveBeenCalled();
    expect((service as any).dispatchDetectedEvent).not.toHaveBeenCalled();
    expect(currentWarStore.state).toMatchObject({
      warId: 5003,
      syncNumber: 999,
      state: "inWar",
      opponentTag: "#0PPZ",
    });
  });

  it("rejects a stale rollover snapshot when the target identity is already present without sync", async () => {
    const currentWarStore = createCurrentWarStore({
      warId: 5001,
      syncNumber: 534,
      syncNum: 534,
      state: "preparation",
      prepStartTime,
      startTime: prepStartTime,
      opponentTag: "#0PPX",
      opponentName: "Old Opponent",
      clanName: "Rocky Road",
    });
    prismaMock.$queryRaw.mockResolvedValueOnce([
      makeSubscriptionRow({
        warId: 5001,
        syncNumber: 534,
        syncNum: 534,
        state: "preparation",
        startTime: prepStartTime,
        prepStartTime,
        opponentTag: "#0PPX",
        pointsWarStartTime: prepStartTime,
        updatedAt: currentWarStore.state.updatedAt,
      }),
    ]);
    prismaMock.currentWar.findFirst.mockResolvedValueOnce({ warId: 5002 });
    prismaMock.currentWar.findUnique.mockImplementationOnce(async () => {
      const snapshot = currentWarStore.snapshot();
      mutateCurrentWarStore(currentWarStore, {
        warId: 5002,
        syncNumber: null,
        syncNum: null,
        state: "inWar",
        prepStartTime: newWarStartTime,
        startTime: newWarStartTime,
        endTime: null,
        opponentTag: "#0PPY",
        opponentName: "New Opponent",
        clanName: "Rocky Road",
        updatedAt: new Date(currentWarStore.state.updatedAt.getTime() + 1000),
      });
      return snapshot;
    });
    const service = makeService(
      makeWarSnapshot({
        state: "inWar",
        startTime: newWarStartTime,
        opponentTag: "#0PPY",
      }),
      currentWarStore,
    );
    (service as any).pointsGate = {
      evaluatePollerFetch: vi.fn().mockReturnValue({
        allowed: true,
        fetchReason: "post_war_reconciliation",
      }),
    };
    (service as any).points.fetchSnapshot = vi
      .fn()
      .mockResolvedValueOnce({
        balance: 145,
        winnerBoxTags: ["#0PPY"],
        winnerBoxText: "Marked as an FWA match",
        activeFwa: true,
        notFound: false,
        fetchedAtMs: Date.now(),
        effectiveSync: 535,
      })
      .mockResolvedValueOnce({
        balance: 132,
        winnerBoxTags: [],
        winnerBoxText: "Marked as an FWA match",
        activeFwa: true,
        notFound: false,
        fetchedAtMs: Date.now(),
        effectiveSync: 535,
      });
    const resolveActiveSyncNumber = makeResolveActiveSyncNumber();

    await expect(
      (service as any).processSubscription("guild-1", testClanTag, {
      previousSync: 534,
      activeSync: null,
      resolveActiveSyncNumber,
    })).resolves.toBe(false);

    expect(resolveActiveSyncNumber).not.toHaveBeenCalled();
    expect(getCurrentWarUpdateManyCallsByKind("preliminary_rollover")).toHaveLength(
      1,
    );
    expect(getCurrentWarUpdateManyCallsByKind("finalization")).toHaveLength(0);
    expect((service as any).currentSyncs.upsertPointsSync).not.toHaveBeenCalled();
    expect((service as any).dispatchDetectedEvent).not.toHaveBeenCalled();
    expect(currentWarStore.state).toMatchObject({
      warId: 5002,
      syncNumber: null,
      state: "inWar",
      opponentTag: "#0PPY",
    });
  });

  it("rejects a rollover snapshot when a newer same-war revision already exists", async () => {
    const currentWarStore = createCurrentWarStore({
      warId: 5001,
      syncNumber: 534,
      syncNum: 534,
      state: "preparation",
      prepStartTime,
      startTime: prepStartTime,
      opponentTag: "#0PPX",
      opponentName: "Old Opponent",
      clanName: "Rocky Road",
    });
    prismaMock.$queryRaw.mockResolvedValueOnce([
      makeSubscriptionRow({
        warId: 5001,
        syncNumber: 534,
        syncNum: 534,
        state: "preparation",
        startTime: prepStartTime,
        prepStartTime,
        opponentTag: "#0PPX",
        pointsWarStartTime: prepStartTime,
        updatedAt: currentWarStore.state.updatedAt,
      }),
    ]);
    prismaMock.currentWar.findFirst.mockResolvedValueOnce({ warId: 5002 });
    prismaMock.currentWar.findUnique.mockImplementationOnce(async () => {
      const snapshot = currentWarStore.snapshot();
      mutateCurrentWarStore(currentWarStore, {
        warId: 5002,
        syncNumber: 535,
        syncNum: 535,
        state: "inWar",
        prepStartTime: newWarStartTime,
        startTime: newWarStartTime,
        endTime: null,
        opponentTag: "#0PPY",
        opponentName: "New Opponent",
        clanName: "Rocky Road",
        updatedAt: new Date(currentWarStore.state.updatedAt.getTime() + 1000),
      });
      return snapshot;
    });
    const service = makeService(
      makeWarSnapshot({
        state: "inWar",
        startTime: newWarStartTime,
        opponentTag: "#0PPY",
      }),
      currentWarStore,
    );
    (service as any).pointsGate = {
      evaluatePollerFetch: vi.fn().mockReturnValue({
        allowed: true,
        fetchReason: "post_war_reconciliation",
      }),
    };
    (service as any).points.fetchSnapshot = vi
      .fn()
      .mockResolvedValueOnce({
        balance: 145,
        winnerBoxTags: ["#0PPY"],
        winnerBoxText: "Marked as an FWA match",
        activeFwa: true,
        notFound: false,
        fetchedAtMs: Date.now(),
        effectiveSync: 535,
      })
      .mockResolvedValueOnce({
        balance: 132,
        winnerBoxTags: [],
        winnerBoxText: "Marked as an FWA match",
        activeFwa: true,
        notFound: false,
        fetchedAtMs: Date.now(),
        effectiveSync: 535,
      });
    const resolveActiveSyncNumber = makeResolveActiveSyncNumber();

    await expect(
      (service as any).processSubscription("guild-1", testClanTag, {
      previousSync: 534,
      activeSync: null,
      resolveActiveSyncNumber,
    })).resolves.toBe(false);

    expect(resolveActiveSyncNumber).not.toHaveBeenCalled();
    expect(getCurrentWarUpdateManyCallsByKind("preliminary_rollover")).toHaveLength(
      1,
    );
    expect(getCurrentWarUpdateManyCallsByKind("finalization")).toHaveLength(0);
    expect((service as any).currentSyncs.upsertPointsSync).not.toHaveBeenCalled();
    expect((service as any).dispatchDetectedEvent).not.toHaveBeenCalled();
    expect(currentWarStore.state).toMatchObject({
      warId: 5002,
      syncNumber: 535,
      state: "inWar",
      opponentTag: "#0PPY",
    });
  });

  it("rejects a stale active-rollover row before finalization reread", async () => {
    const currentWarStore = createCurrentWarStore({
      warId: 5002,
      syncNumber: 535,
      syncNum: 535,
      state: "inWar",
      prepStartTime: newWarStartTime,
      startTime: newWarStartTime,
      opponentTag: "#0PPY",
      opponentName: "New Opponent",
      clanName: "Rocky Road",
    });
    prismaMock.$queryRaw.mockResolvedValueOnce([
      makeSubscriptionRow({
        warId: 5001,
        syncNumber: 534,
        syncNum: 534,
        state: "preparation",
        startTime: prepStartTime,
        prepStartTime,
        opponentTag: "#0PPX",
        pointsWarStartTime: prepStartTime,
        updatedAt: currentWarStore.state.updatedAt,
      }),
    ]);
    prismaMock.currentWar.findFirst.mockResolvedValueOnce({ warId: 5002 });
    prismaMock.currentWar.findUnique.mockImplementationOnce(async () => {
      const snapshot = currentWarStore.snapshot();
      mutateCurrentWarStore(currentWarStore, {
        warId: 5003,
        syncNumber: 999,
        syncNum: 999,
        state: "inWar",
        prepStartTime: new Date("2026-03-22T09:00:00.000Z"),
        startTime: new Date("2026-03-22T09:00:00.000Z"),
        endTime: null,
        opponentTag: "#0PPZ",
        opponentName: "Third Opponent",
        clanName: "Rocky Road",
        updatedAt: new Date(currentWarStore.state.updatedAt.getTime() + 1000),
      });
      return snapshot;
    });
    const service = makeService(
      makeWarSnapshot({
        state: "inWar",
        startTime: newWarStartTime,
        opponentTag: "#0PPY",
      }),
      currentWarStore,
    );
    (service as any).pointsGate = {
      evaluatePollerFetch: vi.fn().mockReturnValue({
        allowed: false,
        fetchReason: "post_war_reconciliation",
      }),
    };
    const resolveActiveSyncNumber = makeResolveActiveSyncNumber();

    await expect(
      (service as any).processSubscription("guild-1", testClanTag, {
        previousSync: 534,
        activeSync: 534,
        resolveActiveSyncNumber,
      }),
    ).resolves.toBe(false);

    expectNoPreliminarySyncClear();
    expectNoFinalizationUpdateMany();
    expect((service as any).currentSyncs.upsertPointsSync).not.toHaveBeenCalled();
    expect((service as any).syncWarAttacksFromWarSnapshot).not.toHaveBeenCalled();
    expect((service as any).fwaPolice.enforceWarViolations).not.toHaveBeenCalled();
    expect((service as any).dispatchDetectedEvent).not.toHaveBeenCalled();
    expect(currentWarStore.state).toMatchObject({
      warId: 5003,
      syncNumber: 999,
      state: "inWar",
      opponentTag: "#0PPZ",
    });
  });

  it("returns zero from updateMany when the CAS where clause misses and leaves the row untouched", async () => {
    const currentWarStore = createCurrentWarStore({
      warId: 5001,
      syncNumber: 534,
      syncNum: 534,
      state: "preparation",
      prepStartTime,
      startTime: prepStartTime,
      opponentTag: "#0PPX",
      opponentName: "Old Opponent",
      clanName: "Rocky Road",
    });
    const beforeSnapshot = currentWarStore.snapshot();
    const beforeUpdatedAt = currentWarStore.state.updatedAt.getTime();

    const result = await prismaMock.currentWar.updateMany({
      where: {
        guildId: testGuildId,
        clanTag: testClanTag,
        warId: 9999,
        syncNumber: 777,
      },
      data: {
        syncNumber: 888,
        state: "inWar",
      },
    });

    expect(result).toEqual({ count: 0 });
    expect(currentWarStore.state).toMatchObject({
      warId: beforeSnapshot.warId,
      syncNumber: beforeSnapshot.syncNumber,
      syncNum: beforeSnapshot.syncNum,
      state: beforeSnapshot.state,
      opponentTag: beforeSnapshot.opponentTag,
    });
    expect(currentWarStore.state.updatedAt.getTime()).toBe(beforeUpdatedAt);
  });
});

describe("WarEventLogService startup reconciliation", () => {
  afterEach(() => warStartupReconciliationGate.reset());

  async function pollOnce(getCurrentWar: () => Promise<unknown>) {
    const currentWarStore = createCurrentWarStore();
    // The subscription row mirrors the stored CurrentWar row so finalization is not rejected.
    prismaMock.$queryRaw.mockResolvedValueOnce([
      makeSubscriptionRow({ ...currentWarStore.state }),
    ]);
    storedWar = currentWarStore.state;
    const service = makeService(null, currentWarStore);
    prismaMock.currentWar.findUnique.mockImplementation(async () => currentWarStore.snapshot());
    (service as any).coc.getCurrentWar = vi.fn(getCurrentWar);
    (service as any).currentSyncs.getCurrentSyncForClan = vi.fn().mockResolvedValue(null);
    // Mirrors the poll's pre-fetch, which caches null when the live fetch fails.
    const snapshotContext = { currentWarSnapshotByClanTag: new Map<string, unknown>() };
    const prefetch = await (service as any).getCurrentWarSnapshot(testClanTag, snapshotContext);
    snapshotContext.currentWarSnapshotByClanTag.set(testClanTag, prefetch.war);

    await (service as any).processSubscription(
      testGuildId,
      testClanTag,
      { previousSync: 534, activeSync: 534 },
      { currentWarSnapshotCycleContext: snapshotContext },
    );
  }

  let storedWar: ReturnType<typeof createCurrentWarStore>["state"];
  const liveWar = () =>
    Promise.resolve(
      makeWarSnapshot({
        state: storedWar.state as any,
        startTime: storedWar.startTime!,
        opponentTag: storedWar.opponentTag!,
      }),
    );

  it("stays unreconciled while the live war fetch fails, then recovers on a later poll", async () => {
    warStartupReconciliationGate.arm();

    await pollOnce(() => Promise.reject(new Error("CoC unavailable")));
    expect(warStartupReconciliationGate.isWarReconciled(testClanTag, testGuildId)).toBe(false);

    await pollOnce(liveWar);
    expect(warStartupReconciliationGate.isWarReconciled(testClanTag, testGuildId)).toBe(true);
  });

  it("does not borrow another cycle's successful fetch for a cached failure", async () => {
    warStartupReconciliationGate.arm();
    const currentWarStore = createCurrentWarStore();
    storedWar = currentWarStore.state;
    prismaMock.$queryRaw.mockResolvedValueOnce([
      makeSubscriptionRow({ ...currentWarStore.state }),
    ]);
    const service = makeService(null, currentWarStore);
    prismaMock.currentWar.findUnique.mockImplementation(async () => currentWarStore.snapshot());
    (service as any).currentSyncs.getCurrentSyncForClan = vi.fn().mockResolvedValue(null);
    (service as any).coc.getCurrentWar = vi
      .fn()
      .mockRejectedValueOnce(new Error("api down"))
      .mockImplementation(liveWar);

    const failedCycle = { currentWarSnapshotByClanTag: new Map<string, unknown>() };
    const failed = await (service as any).getCurrentWarSnapshot(testClanTag, failedCycle);
    failedCycle.currentWarSnapshotByClanTag.set(testClanTag, failed.war);
    // A separate refresh of the same clan succeeds before the failed cycle is processed.
    await (service as any).getCurrentWarSnapshot(testClanTag, {
      currentWarSnapshotByClanTag: new Map<string, unknown>(),
    });

    await (service as any).processSubscription(
      testGuildId,
      testClanTag,
      { previousSync: 534, activeSync: 534 },
      { currentWarSnapshotCycleContext: failedCycle },
    );

    expect(warStartupReconciliationGate.isWarReconciled(testClanTag, testGuildId)).toBe(false);
  });
});

describe("WarEventLogService classification while the points site lags", () => {
  afterEach(() => warStartupReconciliationGate.reset());

  const opponentTag = "#2PPPP";
  const catalogRun = new Date("2026-03-20T00:00:00.000Z");

  function catalog(rows: Array<[string, Date]>) {
    prismaMock.fwaClanCatalog.findFirst.mockResolvedValue({ lastSeenAt: catalogRun });
    prismaMock.fwaClanCatalog.findMany.mockResolvedValue(
      rows.map(([clanTag, lastSeenAt]) => ({ clanTag, lastSeenAt })),
    );
  }
  const bothRegistered = () => catalog([[testClanTag, catalogRun], [opponentTag, catalogRun]]);

  async function poll(input: {
    stored?: Partial<CurrentWarState>;
    observedStart?: Date;
    observedOpponent?: string;
    fetchSnapshot?: (tag: string) => Promise<unknown>;
  }) {
    const currentWarStore = createCurrentWarStore({
      opponentTag,
      matchType: null,
      inferredMatchType: true,
      outcome: null,
      fwaPoints: null,
      opponentFwaPoints: null,
      // An unclassified war has no sync number yet.
      syncNumber: null,
      syncNum: null,
      ...input.stored,
    });
    prismaMock.$queryRaw.mockResolvedValueOnce([
      makeSubscriptionRow({
        ...currentWarStore.state,
        pointsSyncNum: null,
        pointsWarId: null,
        pointsOpponentTag: null,
        pointsWarStartTime: null,
      }),
    ]);
    const service = makeService(
      makeWarSnapshot({
        state: "preparation",
        startTime: input.observedStart ?? currentWarStore.state.startTime!,
        opponentTag: input.observedOpponent ?? currentWarStore.state.opponentTag!,
      }),
      currentWarStore,
    );
    prismaMock.currentWar.findUnique.mockImplementation(async () => currentWarStore.snapshot());
    (service as any).currentSyncs.getCurrentSyncForClan = vi.fn().mockResolvedValue(null);
    if (input.fetchSnapshot) {
      (service as any).pointsGate.evaluatePollerFetch = vi.fn().mockReturnValue({
        allowed: true,
        fetchReason: "post_war_reconciliation",
      });
      (service as any).points.fetchSnapshot = vi.fn(input.fetchSnapshot);
    }
    await (service as any).processSubscription(testGuildId, testClanTag, {
      previousSync: 534,
      activeSync: 534,
      resolveActiveSyncNumber: makeResolveActiveSyncNumber(),
    });
    return currentWarStore.state;
  }

  it("infers FWA from registry membership when the points fetch is locked", async () => {
    bothRegistered();
    await expect(poll({})).resolves.toMatchObject({ matchType: "FWA", inferredMatchType: true, outcome: null });
  });

  it("still classifies and completes the poll when the points site is unreachable", async () => {
    bothRegistered();
    warStartupReconciliationGate.arm();
    const state = await poll({ fetchSnapshot: () => Promise.reject(new Error("site down")) });
    expect(state).toMatchObject({ matchType: "FWA", inferredMatchType: true, outcome: null });
    expect(warStartupReconciliationGate.isWarReconciled(testClanTag, testGuildId)).toBe(true);
  });

  it("does not derive an outcome from a points page about another matchup", async () => {
    const state = await poll({
      fetchSnapshot: async (tag) => ({
        balance: tag === testClanTag ? 9 : 3,
        activeFwa: true,
        notFound: false,
        winnerBoxTags: ["#0LLL"],
        winnerBoxText: "Marked as an FWA match",
        fetchedAtMs: Date.now(),
        effectiveSync: 533,
      }),
    });
    expect(state).toMatchObject({ matchType: "FWA", inferredMatchType: true, outcome: null });
  });

  it("does not carry the previous war's outcome onto a new war", async () => {
    bothRegistered();
    const state = await poll({
      stored: { matchType: "FWA", inferredMatchType: false, outcome: "WIN", fwaPoints: 9, opponentFwaPoints: 3 },
      observedStart: newWarStartTime,
      observedOpponent: "#2YYYY",
      fetchSnapshot: () => Promise.reject(new Error("site down")),
    });
    expect(state).toMatchObject({ outcome: null, fwaPoints: null, opponentFwaPoints: null });
  });

  it.each([
    ["the opponent is not registered", () => catalog([[testClanTag, catalogRun]])],
    ["the opponent has dropped out of the registry", () =>
      catalog([[testClanTag, catalogRun], [opponentTag, new Date("2026-02-01T00:00:00.000Z")]])],
    ["our clan is not registered", () => catalog([[opponentTag, catalogRun]])],
  ])("leaves the war unclassified when %s", async (_name, arrange) => {
    arrange();
    await expect(poll({})).resolves.toMatchObject({ matchType: null });
  });

  it("prefers blacklist evidence over registry membership", async () => {
    bothRegistered();
    prismaMock.blacklistClan.findMany.mockResolvedValue([{ clanTag: opponentTag, active: true }]);
    await expect(poll({})).resolves.toMatchObject({ matchType: "BL", inferredMatchType: true });
  });
});
