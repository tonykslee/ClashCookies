import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import axios from "axios";

const blacklistClanServiceMock = vi.hoisted(() => ({
  upsertBlacklistClanTags: vi.fn(),
}));

const blacklistMatchSampleServiceMock = vi.hoisted(() => ({
  rebuildBlacklistMatchSamples: vi.fn(),
}));

const blacklistHeatmapRefServiceMock = vi.hoisted(() => ({
  rebuildBlacklistHeatmapRef: vi.fn(),
}));

const fwaMatchChecklistStateServiceMock = vi.hoisted(() => ({
  buildFwaMatchChecklistRenderStateForGuild: vi.fn().mockResolvedValue({
    rows: [
      {
        clanTag: "#PYPY",
        compactCopyLine: "📬 | 🟢 | RR vs `Bravo` (`#B1`)",
        badgeEmojiId: "111",
        badgeEmojiName: "rr",
        badgeEmojiInline: "<:rr:111>",
        contextKey: "ctx-rr",
      },
    ],
    scopeKey: "fwa_match_checklist|guild=guild-1|clan=all|rows=ctx-rr",
    checkedClanTags: ["#PYPY"],
    referenceId: "sync-message-1",
    emptyMessage: null,
  }),
}));

const prismaMock = vi.hoisted(() => ({
  $queryRaw: vi.fn(),
  $executeRaw: vi.fn(),
  clanPointsSync: {
    findFirst: vi.fn(),
    findMany: vi.fn(),
    findUnique: vi.fn(),
    upsert: vi.fn(),
  },
  trackedClan: {
    findFirst: vi.fn(),
    findMany: vi.fn(),
    findUnique: vi.fn(),
  },
  trackedClanGuildConfig: { findUnique: vi.fn(), upsert: vi.fn() },
  currentWar: {
    findMany: vi.fn(),
    findFirst: vi.fn(),
    findUnique: vi.fn(),
    createMany: vi.fn(),
    updateMany: vi.fn(),
    upsert: vi.fn(),
  },
  warMailLifecycle: {
    findFirst: vi.fn(),
  },
  clanWarPlan: {
    findFirst: vi.fn(),
  },
  trackedMessage: {
    findMany: vi.fn(),
    findFirst: vi.fn(),
    upsert: vi.fn(),
  },
}));

vi.mock("../src/prisma", () => ({
  prisma: prismaMock,
  hasInitializedPrismaClient: () => false,
}));

afterEach(() => vi.unstubAllEnvs());

const rosterEvidenceMock = vi.hoisted(() => ({ load: vi.fn() }));
vi.mock("../src/services/fwa/FwaBasesRosterEvidence", async () => {
  const actual = await vi.importActual<typeof import("../src/services/fwa/FwaBasesRosterEvidence")>(
    "../src/services/fwa/FwaBasesRosterEvidence",
  );
  return {
    ...actual,
    loadFwaBasesCurrentRosterEvidence: async (...args: unknown[]) => (await rosterEvidenceMock.load(...args)) ?? null,
  };
});

vi.mock("../src/services/BlacklistClanService", () => ({
  blacklistClanService: blacklistClanServiceMock,
}));

vi.mock("../src/services/BlacklistMatchSampleService", () => ({
  blacklistMatchSampleService: blacklistMatchSampleServiceMock,
}));

vi.mock("../src/services/BlacklistHeatmapRefService", () => ({
  blacklistHeatmapRefService: blacklistHeatmapRefServiceMock,
}));

vi.mock("../src/services/FwaMatchChecklistStateService", () => ({
  buildFwaMatchChecklistRenderStateForGuild:
    fwaMatchChecklistStateServiceMock.buildFwaMatchChecklistRenderStateForGuild,
}));

import {
  Fwa,
  buildTrackedMatchOverviewForTest,
  buildWarMailEmbedForTagForTest,
  targetedWarMailIdentityResolver,
  clearPointsSnapshotCachesForTest,
  normalizeFwaMatchResponseModeForTest,
  resolveCurrentWarOutcomeForPersistenceForTest,
  resolveFwaMatchDisplayStateForTest,
  resolveSafeFwaPointsProjectionForTest,
  setPointsSnapshotCacheForTest,
} from "../src/commands/Fwa";
import { trackedMessageService } from "../src/services/TrackedMessageService";
import * as skipSyncService from "../src/services/SkipSyncService";

function mockBasesCompletionTransition(params: { checked?: boolean; completionActorUserId?: string | null }) {
  return {
    persisted: true,
    messageId: "completion-test",
    transition: params.checked ? "COMMITTED" : "CLEARED",
    committedByUserId: params.checked ? params.completionActorUserId ?? null : null,
  } as const;
}
import { fwaAccountabilityNotificationService } from "../src/services/FwaAccountabilityNotificationService";

function makeMatchInteraction(params: {
  subcommand?: "match" | "match-checklist" | "blacklist-import" | "rebuild";
  subcommandGroup?: "blacklist-samples" | "blacklist-profile" | null;
  visibility?: "private" | "public";
  type?: "Mail" | "Bases";
  clan?: string | null;
  checked?: boolean | null;
  copyPaste?: boolean;
  tag?: string | null;
  tags?: string | null;
  sourceLabel?: string | null;
  active?: boolean | null;
  isAdmin?: boolean;
}) {
  const deferReply = vi.fn().mockResolvedValue(undefined);
  const editReply = vi.fn().mockResolvedValue(undefined);
  const react = vi.fn().mockResolvedValue(undefined);
  const pin = vi.fn().mockResolvedValue(undefined);
  const fetchReply = vi.fn().mockResolvedValue({
    id: "message-1",
    react,
    pin,
  });
  const interaction = {
    id: "interaction-1",
    guildId: "guild-1",
    channelId: "channel-1",
    user: { id: "user-1" },
    deferReply,
    editReply,
    fetchReply,
    followUp: vi.fn().mockResolvedValue(undefined),
    memberPermissions: {
      has: vi.fn(() => Boolean(params.isAdmin)),
    },
    inGuild: vi.fn(() => true),
    options: {
      getSubcommandGroup: vi.fn(() => params.subcommandGroup ?? null),
      getSubcommand: vi.fn(() => params.subcommand ?? "match"),
      getString: vi.fn((name: string) => {
        if (name === "visibility") return params.visibility ?? "private";
        if (name === "type") return params.type ?? null;
        if (name === "clan") return params.clan ?? null;
        if (name === "tag") return params.tag ?? "ABC123";
        if (name === "tags") return params.tags ?? null;
        if (name === "source-label") return params.sourceLabel ?? null;
        if (name === "debug-mail-status") return null;
        return null;
      }),
      getBoolean: vi.fn((name: string) => {
        if (name === "checked") return params.checked ?? null;
        if (name === "copy_paste") return params.copyPaste ?? false;
        if (name === "active") return params.active ?? true;
        if (name === "debug-mail-status") return false;
        return null;
      }),
    },
  };
  return { interaction, deferReply, editReply };
}

function configureRoutineMailRenderFixture(params?: {
  currentSyncNumber?: number;
  sourceSyncNumber?: number;
  primaryWinnerBoxSync?: number;
  opponentWinnerBoxSync?: number;
  includeOpponentSnapshot?: boolean;
  currentWarOutcome?: "WIN" | "LOSE" | null;
  inferredMatchType?: boolean;
  currentWarIdentity?: {
    warId?: string;
    startTime?: Date;
    opponentTag?: string;
  };
}) {
  const warStartTime = new Date("2026-05-13T18:00:00.000Z");
  const currentSyncNumber = params?.currentSyncNumber ?? 103;
  const sourceSyncNumber = params?.sourceSyncNumber ?? 102;
  const identity = params?.currentWarIdentity ?? {};
  const currentWar = {
    guildId: "guild-1",
    clanTag: "#HOME",
    warId: identity.warId ?? "7001",
    startTime: identity.startTime ?? warStartTime,
    opponentTag: identity.opponentTag ?? "#OPP",
    state: "inWar",
    prepStartTime: new Date("2026-05-12T18:00:00.000Z"),
    endTime: new Date("2026-05-14T18:00:00.000Z"),
    opponentName: "Opponent",
    clanName: "Home",
    matchType: "FWA",
    inferredMatchType: params?.inferredMatchType ?? false,
    outcome: params?.currentWarOutcome ?? null,
    fwaPoints: 100,
    opponentFwaPoints: 98,
    clanStars: null,
    opponentStars: null,
    clanDestruction: null,
    opponentDestruction: null,
    updatedAt: new Date("2026-05-14T18:01:00.000Z"),
  };
  const syncRow = {
    guildId: "guild-1",
    clanTag: "#HOME",
    warId: currentWar.warId,
    warStartTime: currentWar.startTime,
    syncNum: currentSyncNumber,
    lastKnownSyncNumber: currentSyncNumber,
    lastKnownMatchType: "FWA",
    lastKnownOutcome: null,
    opponentTag: currentWar.opponentTag,
    clanPoints: null,
    opponentPoints: null,
    isFwa: true,
    needsValidation: false,
    confirmedByClanMail: false,
    lastSuccessfulPointsApiFetchAt: new Date("2026-05-14T18:01:00.000Z"),
    syncFetchedAt: new Date("2026-05-14T18:01:00.000Z"),
    updatedAt: new Date("2026-05-14T18:01:00.000Z"),
  };
  const sourceSyncRow = {
    ...syncRow,
    syncNum: sourceSyncNumber,
    lastKnownSyncNumber: sourceSyncNumber,
    needsValidation: true,
  };
  prismaMock.$queryRaw.mockResolvedValue([
    { tag: "#HOME", name: "Home", mailChannelId: "mail-1", clanRoleId: null },
  ]);
  prismaMock.currentWar.findUnique.mockResolvedValue(currentWar);
  prismaMock.currentWar.findFirst.mockResolvedValue(currentWar);
  prismaMock.clanPointsSync.findUnique.mockResolvedValue(syncRow);
  prismaMock.clanPointsSync.findFirst.mockResolvedValue(sourceSyncRow);
  prismaMock.trackedClan.findUnique.mockResolvedValue({ mailConfig: null });

  const snapshot = (tag: string, opponentTag: string, winnerBoxSync: number, balance: number) => ({
    version: 5,
    tag,
    url: `https://points.fwafarm.com/clan?tag=${tag.replace(/^#/, "")}`,
    snapshotSource: "direct",
    lookupState: "ok",
    balance,
    clanName: tag === "#HOME" ? "Home" : "Opponent",
    activeFwa: true,
    notFound: false,
    winnerBoxText: null,
    winnerBoxTags: [tag, opponentTag],
    winnerBoxSync,
    effectiveSync: winnerBoxSync,
    syncMode: "high",
    winnerBoxHasTag: true,
    headerPrimaryTag: tag,
    headerOpponentTag: opponentTag,
    headerPrimaryBalance: balance,
    headerOpponentBalance: tag === "#HOME" ? 98 : 100,
    warEndMs: null,
    lastWarCheckAtMs: null,
    fetchedAtMs: Date.now(),
    refreshedForWarEndMs: null,
  });
  const requestContext = {
    guildId: "guild-1",
    warId: currentWar.warId,
    warStartTime: currentWar.startTime,
    opponentTag: currentWar.opponentTag,
    currentSyncNumber,
    sourceSyncNumber,
  };
  setPointsSnapshotCacheForTest({
    tag: "#HOME",
    snapshot: snapshot(
      "#HOME",
      "#OPP",
      params?.primaryWinnerBoxSync ?? currentSyncNumber,
      100,
    ) as any,
    requestContext,
  });
  if (params?.includeOpponentSnapshot !== false) {
    setPointsSnapshotCacheForTest({
      tag: "#OPP",
      snapshot: snapshot(
        "#OPP",
        "#HOME",
        params?.opponentWinnerBoxSync ?? currentSyncNumber,
        98,
      ) as any,
      requestContext: {
        ...requestContext,
        opponentTag: "#HOME",
      },
    });
  }

  return {
    warStartTime,
    cocService: {
      getCurrentWar: vi.fn().mockResolvedValue({
        state: "inWar",
        startTime: "20260513T180000.000Z",
        preparationStartTime: "20260512T180000.000Z",
        endTime: "20260514T180000.000Z",
        clan: { tag: "#HOME", name: "Home", stars: 0, attacks: 0 },
        opponent: { tag: "#OPP", name: "Opponent", stars: 0, attacks: 0 },
      }),
    },
  };
}

function makeSafeFwaPointsResolver(params?: {
  syncNumber?: number;
  clanBalance?: number | null;
  opponentBalance?: number | null;
  projectionSafe?: boolean;
  coverage?: "complete_reconstruction" | "last_known_unresolved_history";
  clanProjectionSafe?: boolean;
  opponentProjectionSafe?: boolean;
  clanCoverage?: "complete_reconstruction" | "last_known_unresolved_history" | "no_usable_balance";
  opponentCoverage?: "complete_reconstruction" | "last_known_unresolved_history" | "no_usable_balance";
  clanIsEstimate?: boolean;
  opponentIsEstimate?: boolean;
  opponentSyncNumber?: number | null;
}) {
  const syncNumber = params?.syncNumber ?? 102;
  const makeBaseline = (balance: number | null, resultSync: number | null) =>
    balance === null
      ? null
      : {
          clanTag: "#HOME",
          sourceClanTag: "#HOME",
          warId: "game-war-102",
          syncNumber: resultSync,
          warStartTime: new Date("2026-05-13T18:00:00.000Z"),
          observedAt: new Date("2026-05-13T19:00:00.000Z"),
          kind: "observed" as const,
        };
  return {
    resolveMatchup: vi.fn().mockResolvedValue({
      clan: {
        balance: params?.clanBalance === undefined ? 101 : params.clanBalance,
        baseline: makeBaseline(
          params?.clanBalance === undefined ? 101 : params.clanBalance,
          syncNumber,
        ),
        provenance: makeBaseline(
          params?.clanBalance === undefined ? 101 : params.clanBalance,
          syncNumber,
        ),
        coverage: params?.clanCoverage ?? params?.coverage ?? "complete_reconstruction",
        projectionSafe: params?.clanProjectionSafe ?? params?.projectionSafe ?? true,
        syncNumber,
        isEstimate: params?.clanIsEstimate ?? true,
      },
      opponent: {
        balance:
          params?.opponentBalance === undefined ? 99 : params.opponentBalance,
        baseline: makeBaseline(
          params?.opponentBalance === undefined ? 99 : params.opponentBalance,
          params?.opponentSyncNumber ?? syncNumber,
        ),
        provenance: makeBaseline(
          params?.opponentBalance === undefined ? 99 : params.opponentBalance,
          params?.opponentSyncNumber ?? syncNumber,
        ),
        coverage:
          params?.opponentCoverage ??
          params?.coverage ??
          "complete_reconstruction",
        projectionSafe:
          params?.opponentProjectionSafe ?? params?.projectionSafe ?? true,
        syncNumber: params?.opponentSyncNumber ?? syncNumber,
        isEstimate: params?.opponentIsEstimate ?? true,
      },
    }),
  };
}

function configurePartialOverviewFixture(params: {
  clanBalance: number | null;
  opponentBalance: number | null;
  clanCoverage?: "complete_reconstruction" | "last_known_unresolved_history" | "no_usable_balance";
  opponentCoverage?: "complete_reconstruction" | "last_known_unresolved_history" | "no_usable_balance";
  clanProjectionSafe?: boolean;
  opponentProjectionSafe?: boolean;
  clanIsEstimate?: boolean;
  opponentIsEstimate?: boolean;
  opponentSyncNumber?: number | null;
  includeStoredPoints?: boolean;
  resolverFailure?: boolean;
}) {
  const warStartTime = new Date("2026-05-13T18:00:00.000Z");
  prismaMock.trackedClan.findMany.mockResolvedValue([
    { tag: "#HOME", name: "Home", shortName: "H", mailChannelId: null },
  ]);
  prismaMock.currentWar.findMany.mockResolvedValue([
    {
      clanTag: "#HOME",
      warId: "7001",
      startTime: warStartTime,
      opponentTag: "#OPP",
      state: "inWar",
      prepStartTime: new Date("2026-05-12T18:00:00.000Z"),
      endTime: null,
      opponentName: "Opponent",
      clanName: "Home",
      channelId: "channel-1",
      notify: false,
      pingRole: false,
      notifyRole: false,
      matchType: "FWA",
      inferredMatchType: false,
      outcome: null,
      fwaPoints: params.includeStoredPoints === false ? null : 100,
      opponentFwaPoints: params.includeStoredPoints === false ? null : 98,
    },
  ]);
  prismaMock.clanPointsSync.findMany.mockResolvedValue([
    {
      clanTag: "#HOME",
      warId: "7001",
      warStartTime,
      syncNum: 102,
      lastKnownSyncNumber: 102,
      lastKnownMatchType: "FWA",
      opponentTag: "#OPP",
      clanPoints: params.includeStoredPoints === false ? null : 100,
      opponentPoints: params.includeStoredPoints === false ? null : 98,
      isFwa: true,
      needsValidation: false,
      lastSuccessfulPointsApiFetchAt: new Date("2026-05-13T19:00:00.000Z"),
      syncFetchedAt: new Date("2026-05-13T19:00:00.000Z"),
    },
  ]);
  const resolver = makeSafeFwaPointsResolver({
    syncNumber: 102,
    clanBalance: params.clanBalance,
    opponentBalance: params.opponentBalance,
    clanCoverage: params.clanCoverage,
    opponentCoverage: params.opponentCoverage,
    clanProjectionSafe: params.clanProjectionSafe,
    opponentProjectionSafe: params.opponentProjectionSafe,
    clanIsEstimate: params.clanIsEstimate,
    opponentIsEstimate: params.opponentIsEstimate,
    opponentSyncNumber: params.opponentSyncNumber,
  });
  if (params.resolverFailure) {
    resolver.resolveMatchup.mockRejectedValue(new Error("resolver read failed"));
  }
  const cocService = {
    getCurrentWar: vi.fn().mockResolvedValue({
      state: "inWar",
      startTime: "20260513T180000.000Z",
      preparationStartTime: "20260512T180000.000Z",
      endTime: null,
      clan: { tag: "#HOME", name: "Home", stars: 0, attacks: 0 },
      opponent: { tag: "#OPP", name: "Opponent", stars: 0, attacks: 0 },
    }),
  };
  return { resolver, cocService, warStartTime };
}

function makeDisplayResult(params: {
  balance: number | null;
  coverage: "complete_reconstruction" | "last_known_unresolved_history" | "no_usable_balance";
  projectionSafe: boolean;
  syncNumber?: number | null;
  isEstimate?: boolean;
  baselineSyncNumber?: number | null;
}) {
  const baseline =
    params.balance === null
      ? null
      : {
          clanTag: "#HOME",
          sourceClanTag: "#HOME",
          warId: "game-war-102",
          syncNumber: params.baselineSyncNumber ?? params.syncNumber ?? 102,
          warStartTime: new Date("2026-05-13T18:00:00.000Z"),
          observedAt: new Date("2026-05-13T19:00:00.000Z"),
          kind: "observed" as const,
        };
  return {
    balance: params.balance,
    source: "history_reconstruction",
    provenance: baseline,
    baseline,
    isEstimate: params.isEstimate ?? true,
    isValidatedCurrentMatchupEvidence: false,
    coverage: params.coverage,
    projectionSafe: params.projectionSafe,
    syncNumber: params.syncNumber ?? 102,
    syncNumberSource: "caller_context",
    appliedWarIds: [],
    reason: "test",
  };
}

function formatDisplayForTest(state: any): string[] {
  const format = (name: string, participant: any) =>
    participant.balance === null
      ? `${name}: unavailable`
      : participant.label
        ? `${name}: ${participant.balance} (${participant.label})`
        : `${name}: ${participant.balance}`;
  return [
    format("Home", state.primaryDisplay),
    format("Opponent", state.opponentDisplay),
  ];
}

describe("/fwa match response normalization", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("GUILD_ID", "guild-1");
    prismaMock.trackedClanGuildConfig.findUnique.mockResolvedValue(null);
    prismaMock.trackedClanGuildConfig.upsert.mockResolvedValue({} as never);
    clearPointsSnapshotCachesForTest();
    prismaMock.$queryRaw.mockResolvedValue([]);
    prismaMock.$executeRaw.mockResolvedValue(1);
    prismaMock.clanPointsSync.findFirst.mockResolvedValue(null);
    prismaMock.clanPointsSync.findMany.mockResolvedValue([]);
    prismaMock.clanPointsSync.findUnique.mockResolvedValue(null);
    prismaMock.clanPointsSync.upsert.mockResolvedValue({});
    prismaMock.trackedClan.findFirst.mockResolvedValue(null);
    prismaMock.trackedClan.findMany.mockResolvedValue([]);
    prismaMock.trackedClan.findUnique.mockResolvedValue(null);
    prismaMock.currentWar.findMany.mockResolvedValue([]);
    prismaMock.currentWar.findFirst.mockResolvedValue(null);
    prismaMock.currentWar.findUnique.mockResolvedValue(null);
    prismaMock.currentWar.upsert.mockResolvedValue({});
    prismaMock.currentWar.createMany.mockResolvedValue({ count: 0 });
    prismaMock.currentWar.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.warMailLifecycle.findFirst.mockResolvedValue(null);
    prismaMock.clanWarPlan.findFirst.mockResolvedValue(null);
    prismaMock.trackedMessage.findMany.mockResolvedValue([]);
    prismaMock.trackedMessage.findFirst.mockResolvedValue(null);
    blacklistClanServiceMock.upsertBlacklistClanTags.mockReset();
    blacklistMatchSampleServiceMock.rebuildBlacklistMatchSamples.mockReset();
    blacklistHeatmapRefServiceMock.rebuildBlacklistHeatmapRef.mockReset();
    blacklistClanServiceMock.upsertBlacklistClanTags.mockResolvedValue({
      sourceLabel: "manual-import",
      active: true,
      added: [],
      updated: [],
      invalid: [],
      duplicateInRequest: [],
      totalRequested: 0,
    });
    blacklistMatchSampleServiceMock.rebuildBlacklistMatchSamples.mockResolvedValue({
      status: "success",
      reason: null,
      activeBlacklistCount: 1,
      fwaClanCount: 1,
      candidateWarCount: 1,
      qualifyingSampleCount: 1,
      skippedCandidateCount: 0,
      addedCount: 1,
      updatedCount: 0,
      summaryLines: ["sample summary"],
    });
    blacklistHeatmapRefServiceMock.rebuildBlacklistHeatmapRef.mockResolvedValue({
      status: "success",
      reason: null,
      usableSampleCount: 4,
      bandCount: 2,
      addedCount: 2,
      updatedCount: 0,
      removedCount: 0,
      summaryLines: ["profile summary"],
    });
  });

  it("accepts only a complete same-sync persisted projection for display", async () => {
    const resolveMatchup = vi.fn().mockResolvedValue({
      clan: {
        balance: 99,
        coverage: "complete_reconstruction",
        projectionSafe: true,
        syncNumber: 102,
        isEstimate: true,
      },
      opponent: {
        balance: 101,
        coverage: "complete_reconstruction",
        projectionSafe: true,
        syncNumber: 102,
        isEstimate: true,
      },
    });

    await expect(
      resolveSafeFwaPointsProjectionForTest({
        guildId: "guild-1",
        clanTag: "#HOME",
        opponentTag: "#OPP",
        activeWar: {
          trackedClanTag: "#HOME",
          warId: "game-war-102",
          warStartTime: new Date("2026-05-13T18:00:00.000Z"),
          syncNumber: 102,
          matchType: "FWA",
          inferredMatchType: true,
          warState: "inWar",
        },
        resolver: { resolveMatchup } as any,
      }),
    ).resolves.toEqual({
      clanBalance: 99,
      opponentBalance: 101,
      syncNumber: 102,
      estimated: true,
    });
    expect(resolveMatchup).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["unsafe coverage", { coverage: "last_known_unresolved_history", projectionSafe: false }, null],
    ["different sync", { coverage: "complete_reconstruction", projectionSafe: true, syncNumber: 101 }, null],
  ])("rejects a projection with %s", async (_label, override, expected) => {
    const resolveMatchup = vi.fn().mockResolvedValue({
      clan: { balance: 99, coverage: "complete_reconstruction", projectionSafe: true, syncNumber: 102, isEstimate: true, ...override },
      opponent: { balance: 101, coverage: "complete_reconstruction", projectionSafe: true, syncNumber: 102, isEstimate: true },
    });

    await expect(
      resolveSafeFwaPointsProjectionForTest({
        guildId: "guild-1",
        clanTag: "#HOME",
        opponentTag: "#OPP",
        activeWar: {
          trackedClanTag: "#HOME",
          warId: "game-war-102",
          warStartTime: new Date("2026-05-13T18:00:00.000Z"),
          syncNumber: 102,
          matchType: "FWA",
          inferredMatchType: true,
          warState: "inWar",
        },
        resolver: { resolveMatchup } as any,
      }),
    ).resolves.toBe(expected);
  });

  it("does not resolve a projection when active sync identity is missing", async () => {
    const resolveMatchup = vi.fn();
    const result = await resolveSafeFwaPointsProjectionForTest({
      guildId: "guild-1",
      clanTag: "#HOME",
      opponentTag: "#OPP",
      activeWar: {
        trackedClanTag: "#HOME",
        warId: "game-war-102",
        warStartTime: new Date("2026-05-13T18:00:00.000Z"),
        syncNumber: null,
        matchType: "FWA",
        inferredMatchType: true,
        warState: "inWar",
      },
      resolver: { resolveMatchup } as any,
    });

    expect(result).toBeNull();
    expect(resolveMatchup).not.toHaveBeenCalled();
  });

  it.each([
    ["stale site without estimate", false, "WIN", "WIN"],
    ["validated site", false, "LOSE", "LOSE"],
    ["estimated display with no confirmed outcome", true, null, undefined],
    ["estimated display with confirmed outcome", true, "WIN", "WIN"],
  ])(
    "keeps CurrentWar outcome persistence separate for %s",
    (_label, estimatedProjection, liveExpectedOutcome, expected) => {
      expect(
        resolveCurrentWarOutcomeForPersistenceForTest({
          displayOnlyProjection: estimatedProjection,
          liveExpectedOutcome,
        }),
      ).toBe(expected);
    },
  );

  it("uses one display state for estimated balances, winner, and warning", () => {
    expect(
      resolveFwaMatchDisplayStateForTest({
        clanTag: "#HOME",
        opponentTag: "#OPP",
        syncNumber: 102,
        currentPrimaryBalance: null,
        currentOpponentBalance: null,
        safeProjection: {
          clanBalance: 101,
          opponentBalance: 99,
          estimated: true,
        },
        siteUpdatedForAlert: false,
      }),
    ).toEqual({
      primaryBalance: 101,
      opponentBalance: 99,
      primaryDisplay: {
        balance: 101,
        kind: "estimated",
        label: "Estimated",
        anchorSyncNumber: null,
      },
      opponentDisplay: {
        balance: 99,
        kind: "estimated",
        label: "Estimated",
        anchorSyncNumber: null,
      },
      estimated: true,
      displayOnlyFallback: true,
      warningLine:
        ":warning: Points projected from persisted evidence; not current points.fwafarm data.",
      projectedOutcome: "WIN",
    });
  });

  it("labels a validated stale-site fallback independently of resolver estimate provenance", () => {
    expect(
      resolveFwaMatchDisplayStateForTest({
        clanTag: "#HOME",
        opponentTag: "#OPP",
        syncNumber: 102,
        currentPrimaryBalance: null,
        currentOpponentBalance: null,
        safeProjection: {
          clanBalance: 101,
          opponentBalance: 99,
          estimated: false,
        },
        siteUpdatedForAlert: false,
      }),
    ).toEqual({
      primaryBalance: 101,
      opponentBalance: 99,
      primaryDisplay: {
        balance: 101,
        kind: "persisted",
        label: "Persisted",
        anchorSyncNumber: null,
      },
      opponentDisplay: {
        balance: 99,
        kind: "persisted",
        label: "Persisted",
        anchorSyncNumber: null,
      },
      estimated: false,
      displayOnlyFallback: true,
      warningLine:
        ":warning: Points from persisted fallback evidence; not current points.fwafarm data.",
      projectedOutcome: "WIN",
    });
  });

  it("does not project a winner when the estimate is unresolved", () => {
    expect(
      resolveFwaMatchDisplayStateForTest({
        clanTag: "#HOME",
        opponentTag: "#OPP",
        syncNumber: 102,
        currentPrimaryBalance: null,
        currentOpponentBalance: null,
        safeProjection: null,
        siteUpdatedForAlert: false,
      }),
    ).toEqual({
      primaryBalance: null,
      opponentBalance: null,
      primaryDisplay: {
        balance: null,
        kind: "unavailable",
        label: null,
        anchorSyncNumber: null,
      },
      opponentDisplay: {
        balance: null,
        kind: "unavailable",
        label: null,
        anchorSyncNumber: null,
      },
      estimated: false,
      displayOnlyFallback: false,
      warningLine: null,
      projectedOutcome: null,
    });
  });

  it.each([
    {
      name: "own complete and opponent missing",
      clan: makeDisplayResult({
        balance: 101,
        coverage: "complete_reconstruction",
        projectionSafe: true,
      }),
      opponent: makeDisplayResult({
        balance: null,
        coverage: "no_usable_balance",
        projectionSafe: false,
      }),
      expected: [
        "Home: 101 (Estimated)",
        "Opponent: unavailable",
      ],
    },
    {
      name: "own missing and opponent complete",
      clan: makeDisplayResult({
        balance: null,
        coverage: "no_usable_balance",
        projectionSafe: false,
      }),
      opponent: makeDisplayResult({
        balance: 99,
        coverage: "complete_reconstruction",
        projectionSafe: true,
      }),
      expected: [
        "Home: unavailable",
        "Opponent: 99 (Estimated)",
      ],
    },
    {
      name: "own complete and opponent last known",
      clan: makeDisplayResult({
        balance: 101,
        coverage: "complete_reconstruction",
        projectionSafe: true,
      }),
      opponent: makeDisplayResult({
        balance: 99,
        coverage: "last_known_unresolved_history",
        projectionSafe: false,
      }),
      expected: [
        "Home: 101 (Estimated)",
        "Opponent: 99 (Last known, history incomplete, anchor sync #102)",
      ],
    },
    {
      name: "both last known",
      clan: makeDisplayResult({
        balance: 101,
        coverage: "last_known_unresolved_history",
        projectionSafe: false,
      }),
      opponent: makeDisplayResult({
        balance: 99,
        coverage: "last_known_unresolved_history",
        projectionSafe: false,
      }),
      expected: [
        "Home: 101 (Last known, history incomplete, anchor sync #102)",
        "Opponent: 99 (Last known, history incomplete, anchor sync #102)",
      ],
    },
    {
      name: "one last known and one unavailable",
      clan: makeDisplayResult({
        balance: 101,
        coverage: "last_known_unresolved_history",
        projectionSafe: false,
      }),
      opponent: makeDisplayResult({
        balance: null,
        coverage: "no_usable_balance",
        projectionSafe: false,
      }),
      expected: [
        "Home: 101 (Last known, history incomplete, anchor sync #102)",
        "Opponent: unavailable",
      ],
    },
    {
      name: "neither side recorded",
      clan: makeDisplayResult({
        balance: null,
        coverage: "no_usable_balance",
        projectionSafe: false,
      }),
      opponent: makeDisplayResult({
        balance: null,
        coverage: "no_usable_balance",
        projectionSafe: false,
      }),
      expected: ["Home: unavailable", "Opponent: unavailable"],
    },
  ])("keeps independent FWA participant display state: $name", ({ clan, opponent, expected }) => {
    const state = resolveFwaMatchDisplayStateForTest({
      clanTag: "#HOME",
      opponentTag: "#OPP",
      syncNumber: 102,
      currentPrimaryBalance: null,
      currentOpponentBalance: null,
      matchupEvidence: {
        matchup: { clan, opponent },
        safeProjection: null,
      } as any,
      safeProjection: null,
      siteUpdatedForAlert: false,
    });

    expect(formatDisplayForTest(state)).toEqual(expected);
    expect(state.projectedOutcome).toBeNull();
  });

  it("displays a zero current balance as zero rather than missing", () => {
    const state = resolveFwaMatchDisplayStateForTest({
      clanTag: "#HOME",
      opponentTag: "#OPP",
      syncNumber: 102,
      currentPrimaryBalance: 0,
      currentOpponentBalance: 1,
      matchupEvidence: null,
      safeProjection: null,
      siteUpdatedForAlert: true,
    });

    expect(state.primaryDisplay).toEqual(
      expect.objectContaining({ balance: 0, kind: "current" }),
    );
    expect(state.opponentDisplay).toEqual(
      expect.objectContaining({ balance: 1, kind: "current" }),
    );
  });

  it("fails closed for conflicting resolver syncs while retaining both diagnostics", () => {
    const state = resolveFwaMatchDisplayStateForTest({
      clanTag: "#HOME",
      opponentTag: "#OPP",
      syncNumber: 102,
      currentPrimaryBalance: null,
      currentOpponentBalance: null,
      matchupEvidence: {
        matchup: {
          clan: makeDisplayResult({
            balance: 101,
            coverage: "complete_reconstruction",
            projectionSafe: true,
            syncNumber: 102,
          }),
          opponent: makeDisplayResult({
            balance: 99,
            coverage: "complete_reconstruction",
            projectionSafe: true,
            syncNumber: 101,
          }),
        },
        safeProjection: null,
      } as any,
      safeProjection: null,
      siteUpdatedForAlert: false,
    });

    expect(state.primaryBalance).toBe(101);
    expect(state.opponentBalance).toBe(99);
    expect(state.projectedOutcome).toBeNull();
  });

  it("handles a resolver read failure as two unavailable participants", () => {
    const state = resolveFwaMatchDisplayStateForTest({
      clanTag: "#HOME",
      opponentTag: "#OPP",
      syncNumber: 102,
      currentPrimaryBalance: null,
      currentOpponentBalance: null,
      matchupEvidence: null,
      safeProjection: null,
      siteUpdatedForAlert: false,
    });

    expect(state.primaryDisplay.kind).toBe("unavailable");
    expect(state.opponentDisplay.kind).toBe("unavailable");
    expect(state.projectedOutcome).toBeNull();
  });

  it("labels a reconstructed balance by its baseline anchor, not the active sync", () => {
    const state = resolveFwaMatchDisplayStateForTest({
      clanTag: "#HOME",
      opponentTag: "#OPP",
      syncNumber: 102,
      currentPrimaryBalance: null,
      currentOpponentBalance: null,
      matchupEvidence: {
        matchup: {
          clan: makeDisplayResult({
            balance: 100,
            coverage: "last_known_unresolved_history",
            projectionSafe: false,
            syncNumber: 102,
            baselineSyncNumber: 100,
          }),
          opponent: makeDisplayResult({
            balance: 98,
            coverage: "last_known_unresolved_history",
            projectionSafe: false,
            syncNumber: 102,
            baselineSyncNumber: 100,
          }),
        },
        safeProjection: null,
      } as any,
      safeProjection: null,
      siteUpdatedForAlert: false,
    });

    expect(state.primaryDisplay.label).toBe(
      "Last known, history incomplete, anchor sync #100",
    );
    expect(state.primaryDisplay.label).not.toContain("sync #102");
  });

  it("keeps unresolved active-sync values diagnostic", () => {
    const state = resolveFwaMatchDisplayStateForTest({
      clanTag: "#HOME",
      opponentTag: "#OPP",
      syncNumber: null,
      currentPrimaryBalance: null,
      currentOpponentBalance: null,
      matchupEvidence: {
        matchup: {
          clan: makeDisplayResult({
            balance: 100,
            coverage: "complete_reconstruction",
            projectionSafe: true,
            syncNumber: 102,
            baselineSyncNumber: 100,
          }),
          opponent: makeDisplayResult({
            balance: 98,
            coverage: "complete_reconstruction",
            projectionSafe: true,
            syncNumber: 102,
            baselineSyncNumber: 100,
          }),
        },
        safeProjection: null,
      } as any,
      safeProjection: null,
      siteUpdatedForAlert: false,
    });

    expect(state.primaryDisplay.balance).toBe(100);
    expect(state.primaryDisplay.kind).toBe("last_known");
    expect(state.primaryDisplay.label).toContain("active sync unresolved");
    expect(state.projectedOutcome).toBeNull();
  });

  it("keeps a safe validated fallback display-only at the real overview call site", async () => {
    const warStartTime = new Date("2026-05-13T18:00:00.000Z");
    const staleSyncRow = (clanTag: string, points: number, opponentPoints: number) => ({
      clanTag,
      warId: "7001",
      warStartTime,
      syncNum: 102,
      lastKnownSyncNumber: 102,
      lastKnownMatchType: "FWA",
      opponentTag: clanTag === "#HOME" ? "#OPP" : "#HOME",
      clanPoints: points,
      opponentPoints,
      isFwa: true,
      needsValidation: false,
      lastSuccessfulPointsApiFetchAt: new Date("2026-05-13T19:00:00.000Z"),
      syncFetchedAt: new Date("2026-05-13T19:00:00.000Z"),
    });
    prismaMock.trackedClan.findMany.mockResolvedValue([
      { tag: "#HOME", name: "Home", shortName: "H", mailChannelId: "mail-1" },
    ]);
    prismaMock.currentWar.findMany.mockResolvedValue([
      {
        clanTag: "#HOME",
        warId: "7001",
        startTime: warStartTime,
        opponentTag: "#OPP",
        state: "inWar",
        prepStartTime: new Date("2026-05-12T18:00:00.000Z"),
        endTime: null,
        opponentName: "Opponent",
        clanName: "Home",
        channelId: "channel-1",
        notify: false,
        pingRole: false,
        notifyRole: false,
        matchType: "FWA",
        inferredMatchType: false,
        outcome: null,
        fwaPoints: 100,
        opponentFwaPoints: 98,
      },
    ]);
    prismaMock.clanPointsSync.findMany.mockResolvedValue([
      staleSyncRow("#HOME", 100, 98),
    ]);
    prismaMock.currentWar.upsert.mockResolvedValue({
      warId: "7001",
      startTime: warStartTime,
      opponentTag: "#OPP",
      state: "inWar",
      matchType: "FWA",
      inferredMatchType: false,
      outcome: null,
      fwaPoints: 100,
      opponentFwaPoints: 98,
    });

    const resolver = {
      resolveMatchup: vi.fn().mockResolvedValue({
        clan: {
          balance: 101,
          coverage: "complete_reconstruction",
          projectionSafe: true,
          syncNumber: 102,
          isEstimate: false,
        },
        opponent: {
          balance: 99,
          coverage: "complete_reconstruction",
          projectionSafe: true,
          syncNumber: 102,
          isEstimate: false,
        },
      }),
    };
    const cocService = {
      getCurrentWar: vi.fn().mockResolvedValue({
        state: "inWar",
        startTime: "20260513T180000.000Z",
        preparationStartTime: "20260512T180000.000Z",
        endTime: null,
        clan: { tag: "#HOME", name: "Home", stars: 0, attacks: 0 },
        opponent: { tag: "#OPP", name: "Opponent", stars: 0, attacks: 0 },
      }),
    };
    const staleSnapshot = (tag: string, balance: number, opponentTag: string, opponentBalance: number) => ({
      version: 5,
      tag,
      url: `https://points.fwafarm.com/clan?tag=${tag.replace(/^#/, "")}`,
      snapshotSource: "direct",
      lookupState: "ok",
      balance,
      clanName: tag === "#HOME" ? "Home" : "Opponent",
      activeFwa: true,
      notFound: false,
      winnerBoxText: null,
      winnerBoxTags: [tag, opponentTag],
      winnerBoxSync: 101,
      effectiveSync: 101,
      syncMode: "high",
      winnerBoxHasTag: true,
      headerPrimaryTag: tag,
      headerOpponentTag: opponentTag,
      headerPrimaryBalance: balance,
      headerOpponentBalance: opponentBalance,
      warEndMs: null,
      lastWarCheckAtMs: null,
      fetchedAtMs: Date.now(),
      refreshedForWarEndMs: null,
    });

    const result = await buildTrackedMatchOverviewForTest(
      cocService as any,
      102,
      "guild-1",
      undefined,
      null,
      {
        includeActualSheet: false,
        pointsEstimateResolver: resolver as any,
        pointsSnapshotProvider: vi.fn(async (tag: string) =>
          tag === "HOME"
            ? staleSnapshot("#HOME", 100, "#OPP", 98)
            : staleSnapshot("#OPP", 98, "#HOME", 100),
        ),
      },
    );

    const view = result.singleViews.HOME;
    expect(view.embed.toJSON().fields).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: "Persisted Points",
          value: expect.stringContaining("101"),
        }),
      ]),
    );
    expect(view.embed.toJSON().description).toContain(
      "persisted fallback evidence",
    );
    expect(view.embed.toJSON().description).toContain("Expected outcome: **WIN**");
    expect(result.embed.toJSON().fields?.[0]?.value).toContain(
      "Persisted points: 101 - 99",
    );
    expect(result.embed.toJSON().fields?.[0]?.value).toContain(
      "Outcome: **WIN**",
    );
    expect(view.effectiveRevisionFields?.expectedOutcome).toBe("WIN");
    expect(view.mailAction?.enabled).toBe(true);
    const overviewUpsert = {
      create: prismaMock.currentWar.createMany.mock.calls.at(-1)?.[0].data[0],
      update: prismaMock.currentWar.updateMany.mock.calls.at(-1)?.[0].data,
    };
    expect(overviewUpsert).toEqual(
      expect.objectContaining({
        create: expect.objectContaining({
          fwaPoints: null,
          opponentFwaPoints: null,
          outcome: null,
        }),
        update: expect.objectContaining({
          matchType: "FWA",
          inferredMatchType: false,
          outcome: undefined,
          fwaPoints: undefined,
          opponentFwaPoints: undefined,
        }),
      }),
    );
    expect(resolver.resolveMatchup).toHaveBeenCalledTimes(1);
  });

  it.each([
    {
      name: "own complete and opponent missing",
      fixture: {
        clanBalance: 101,
        opponentBalance: null,
        opponentCoverage: "no_usable_balance" as const,
        opponentProjectionSafe: false,
      },
      expected: [
        "Home: 101 (Estimated)",
        "Opponent: 98 (Last known, stored CurrentWar)",
      ],
    },
    {
      name: "own missing and opponent complete",
      fixture: {
        clanBalance: null,
        clanCoverage: "no_usable_balance" as const,
        clanProjectionSafe: false,
        opponentBalance: 99,
      },
      expected: [
        "Home: 100 (Last known, stored CurrentWar)",
        "Opponent: 99 (Estimated)",
      ],
    },
    {
      name: "own complete and opponent last known",
      fixture: {
        clanBalance: 101,
        opponentBalance: 99,
        opponentCoverage: "last_known_unresolved_history" as const,
        opponentProjectionSafe: false,
      },
      expected: [
        "Home: 101 (Estimated)",
        "Opponent: 99 (Last known, history incomplete, anchor sync #102)",
      ],
    },
    {
      name: "both last known",
      fixture: {
        clanBalance: 101,
        opponentBalance: 99,
        clanCoverage: "last_known_unresolved_history" as const,
        opponentCoverage: "last_known_unresolved_history" as const,
        clanProjectionSafe: false,
        opponentProjectionSafe: false,
      },
      expected: [
        "Home: 101 (Last known, history incomplete, anchor sync #102)",
        "Opponent: 99 (Last known, history incomplete, anchor sync #102)",
      ],
    },
    {
      name: "one last known and one unavailable",
      fixture: {
        clanBalance: 101,
        clanCoverage: "last_known_unresolved_history" as const,
        clanProjectionSafe: false,
        opponentBalance: null,
        opponentCoverage: "no_usable_balance" as const,
        opponentProjectionSafe: false,
      },
      expected: [
        "Home: 101 (Last known, history incomplete, anchor sync #102)",
        "Opponent: 98 (Last known, stored CurrentWar)",
      ],
    },
    {
      name: "neither side recorded",
      fixture: {
        clanBalance: null,
        clanCoverage: "no_usable_balance" as const,
        clanProjectionSafe: false,
        opponentBalance: null,
        opponentCoverage: "no_usable_balance" as const,
        opponentProjectionSafe: false,
        includeStoredPoints: false,
      },
      expected: ["Home: unavailable", "Opponent: unavailable"],
    },
    {
      name: "conflicting resolver syncs",
      fixture: {
        clanBalance: 101,
        opponentBalance: 99,
        opponentSyncNumber: 101,
      },
      expected: [
        "Home: 101 (Estimated)",
        "Opponent: 99 (Last known, sync conflict (#101 vs active #102), anchor sync #101)",
      ],
    },
  ])("renders independent partial FWA balances at the real overview call site: $name", async ({ fixture, expected }) => {
    const { resolver, cocService } = configurePartialOverviewFixture(fixture);
    const result = await buildTrackedMatchOverviewForTest(
      cocService as any,
      102,
      "guild-1",
      undefined,
      null,
      {
        includeActualSheet: false,
        pointsEstimateResolver: resolver as any,
        pointsSnapshotProvider: vi.fn(async () => null as any),
      },
    );

    const view = result.singleViews.HOME;
    const description = view.embed.toJSON().description ?? "";
    const singlePointsValue =
      view.embed.toJSON().fields?.find((field) => field.name === "Points")
        ?.value ?? "";
    const overviewValue = result.embed.toJSON().fields?.[0]?.value ?? "";
    for (const line of expected) {
      expect(singlePointsValue).toContain(line);
      expect(overviewValue).toContain(line);
    }
    expect(description).toContain("Expected outcome: **UNKNOWN**");
    expect(view.mailAction?.enabled).toBe(false);
    expect(view.projectedFwaOutcome).toBeNull();
    expect(resolver.resolveMatchup).toHaveBeenCalledTimes(1);
    const savedStates = [
      ...prismaMock.currentWar.createMany.mock.calls.map(([call]) => call.data[0]),
      ...prismaMock.currentWar.updateMany.mock.calls.map(([call]) => call.data),
    ];
    for (const state of savedStates) {
      expect(state.fwaPoints).not.toBe(101);
      expect(state.opponentFwaPoints).not.toBe(99);
    }
  });

  /**
   * Reads still show the displayed war; `heldWar` is what the row holds when the
   * write arrives, applying the identity condition like the database would.
   */
  function useCurrentWarAtWriteTime(heldWar: { startTime: string; opponentTag: string }) {
    const row = { saves: 0 };
    prismaMock.currentWar.updateMany.mockImplementation(async ({ where }: any) => {
      const matches =
        where.startTime?.getTime() === new Date(heldWar.startTime).getTime() &&
        where.opponentTag.in.includes(heldWar.opponentTag);
      if (matches) row.saves += 1;
      return { count: matches ? 1 : 0 };
    });
    return row;
  }

  const writeTimeRows = [
    { name: "a different war", heldWar: { startTime: "2026-05-15T18:00:00.000Z", opponentTag: "#NEXTOPP" }, saves: 0 },
    { name: "the displayed war", heldWar: { startTime: "2026-05-13T18:00:00.000Z", opponentTag: "#OPP" }, saves: 1 },
  ];

  it.each(writeTimeRows)("saves overview match state only when CurrentWar holds $name", async ({ heldWar, saves }) => {
    const { resolver, cocService } = configurePartialOverviewFixture({
      clanBalance: 101,
      opponentBalance: 99,
    });
    const row = useCurrentWarAtWriteTime(heldWar);

    const result = await buildTrackedMatchOverviewForTest(
      cocService as any,
      102,
      "guild-1",
      undefined,
      null,
      {
        includeActualSheet: false,
        pointsEstimateResolver: resolver as any,
        pointsSnapshotProvider: vi.fn(async () => null as any),
      },
    );

    expect(prismaMock.currentWar.updateMany).toHaveBeenCalledTimes(1);
    expect(row.saves).toBe(saves);
    expect(prismaMock.currentWar.upsert).not.toHaveBeenCalled();
    expect(result.singleViews.HOME.warToken).toMatch(/^[0-9a-z]+-OPP$/);
  });

  it.each(writeTimeRows)("saves single-clan view match state only when CurrentWar holds $name", async ({ heldWar, saves }) => {
    const { cocService } = configureRoutineMailRenderFixture();
    const row = useCurrentWarAtWriteTime(heldWar);
    // Tracked, but absent from the overview, so the single-clan path renders it.
    prismaMock.trackedClan.findFirst.mockResolvedValue({ tag: "#HOME", name: "Home" });
    prismaMock.trackedClan.findMany.mockResolvedValue([]);
    prismaMock.currentWar.findMany.mockResolvedValue([]);
    // The single-clan path refetches points; keep it off the network.
    vi.spyOn(axios, "get").mockResolvedValue({
      status: 200,
      data: "<html><body><p>Point Balance: 100</p></body></html>",
    } as any);
    const run = makeMatchInteraction({ tag: "HOME" });

    await Fwa.run({} as any, run.interaction as any, cocService as any);

    expect(prismaMock.currentWar.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          startTime: new Date("2026-05-13T18:00:00.000Z"),
          opponentTag: { in: ["OPP", "#OPP"] },
        }),
      }),
    );
    expect(row.saves).toBe(saves);
    expect(prismaMock.currentWar.upsert).not.toHaveBeenCalled();
  });

  it("shows exact-war stored balances diagnostically after a resolver failure in both views", async () => {
    const { resolver, cocService } = configurePartialOverviewFixture({
      clanBalance: null,
      opponentBalance: null,
      clanCoverage: "no_usable_balance",
      opponentCoverage: "no_usable_balance",
      clanProjectionSafe: false,
      opponentProjectionSafe: false,
      resolverFailure: true,
    });

    const result = await buildTrackedMatchOverviewForTest(
      cocService as any,
      102,
      "guild-1",
      undefined,
      null,
      {
        includeActualSheet: false,
        pointsEstimateResolver: resolver as any,
        pointsSnapshotProvider: vi.fn(async () => null as any),
      },
    );

    const allianceValue = JSON.stringify(result.embed.toJSON().fields ?? []);
    const singleView = result.singleViews.HOME;
    const singleValue = JSON.stringify(singleView.embed.toJSON().fields ?? []);
    for (const value of [allianceValue, singleValue]) {
      expect(value).toContain(
        "Home: 100 (Last known, stored CurrentWar)",
      );
      expect(value).toContain(
        "Opponent: 98 (Last known, stored CurrentWar)",
      );
    }
    expect(singleView.projectedFwaOutcome).toBeNull();
    expect(singleView.mailAction?.enabled).toBe(false);
    expect(resolver.resolveMatchup).toHaveBeenCalledTimes(1);
    expect(prismaMock.clanPointsSync.upsert).not.toHaveBeenCalled();
    const savedStates = [
      ...prismaMock.currentWar.createMany.mock.calls.map(([call]) => call.data[0]),
      ...prismaMock.currentWar.updateMany.mock.calls.map(([call]) => call.data),
    ];
    for (const state of savedStates) {
      expect(state.fwaPoints).not.toBe(100);
      expect(state.opponentFwaPoints).not.toBe(98);
    }
  });

  it.each(["BL", "MM"] as const)(
    "does not render a safe FWA projection as %s points when the website snapshot is missing",
    async (revisionMatchType) => {
      const warStartTime = new Date("2026-05-13T18:00:00.000Z");
      prismaMock.trackedClan.findMany.mockResolvedValue([
        { tag: "#HOME", name: "Home", shortName: "H", mailChannelId: null },
      ]);
      prismaMock.currentWar.findMany.mockResolvedValue([
        {
          clanTag: "#HOME",
          warId: "7001",
          startTime: warStartTime,
          opponentTag: "#OPP",
          state: "inWar",
          prepStartTime: new Date("2026-05-12T18:00:00.000Z"),
          endTime: null,
          opponentName: "Opponent",
          clanName: "Home",
          channelId: "channel-1",
          notify: false,
          pingRole: false,
          notifyRole: false,
          matchType: "FWA",
          inferredMatchType: false,
          outcome: null,
          fwaPoints: 100,
          opponentFwaPoints: 98,
        },
      ]);
      prismaMock.clanPointsSync.findMany.mockResolvedValue([
        {
          clanTag: "#HOME",
          warId: "7001",
          warStartTime: warStartTime,
          syncNum: 102,
          lastKnownSyncNumber: 102,
          lastKnownMatchType: "FWA",
          opponentTag: "#OPP",
          clanPoints: 100,
          opponentPoints: 98,
          isFwa: true,
          needsValidation: false,
          lastSuccessfulPointsApiFetchAt: new Date("2026-05-13T19:00:00.000Z"),
          syncFetchedAt: new Date("2026-05-13T19:00:00.000Z"),
        },
      ]);

      const resolver = {
        resolveMatchup: vi.fn().mockResolvedValue({
          clan: {
            balance: 101,
            coverage: "complete_reconstruction",
            projectionSafe: true,
            syncNumber: 102,
            isEstimate: true,
          },
          opponent: {
            balance: 99,
            coverage: "complete_reconstruction",
            projectionSafe: true,
            syncNumber: 102,
            isEstimate: true,
          },
        }),
      };
      const cocService = {
        getCurrentWar: vi.fn().mockResolvedValue({
          state: "inWar",
          startTime: "20260513T180000.000Z",
          preparationStartTime: "20260512T180000.000Z",
          endTime: null,
          clan: { tag: "#HOME", name: "Home", stars: 0, attacks: 0 },
          opponent: { tag: "#OPP", name: "Opponent", stars: 0, attacks: 0 },
        }),
      };

      const result = await buildTrackedMatchOverviewForTest(
        cocService as any,
        102,
        "guild-1",
        undefined,
        null,
        {
          includeActualSheet: false,
          pointsEstimateResolver: resolver as any,
          revisionDraftByTag: {
            HOME: {
              warId: "7001",
              opponentTag: "#OPP",
              matchType: revisionMatchType,
              expectedOutcome: null,
            },
          },
          pointsSnapshotProvider: vi.fn(async () => null as any),
        },
      );

      const view = result.singleViews.HOME;
      expect(view.embed.toJSON().fields).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            name: "Points",
            value: "Unavailable",
          }),
        ]),
      );
      expect(view.embed.toJSON().fields).not.toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            name: expect.stringMatching(/Estimated|Persisted/),
          }),
        ]),
      );
      expect(resolver.resolveMatchup).toHaveBeenCalledTimes(1);
    },
  );

  it("uses a safe same-war projection for a blocked routine mail render", async () => {
    const warStartTime = new Date("2026-05-13T18:00:00.000Z");
    const currentWar = {
      guildId: "guild-1",
      clanTag: "#HOME",
      warId: "7001",
      startTime: warStartTime,
      opponentTag: "#OPP",
      state: "inWar",
      prepStartTime: new Date("2026-05-12T18:00:00.000Z"),
      endTime: new Date("2026-05-14T18:00:00.000Z"),
      opponentName: "Opponent",
      clanName: "Home",
      matchType: "FWA",
      inferredMatchType: false,
      outcome: null,
      fwaPoints: 100,
      opponentFwaPoints: 98,
      clanStars: null,
      opponentStars: null,
      clanDestruction: null,
      opponentDestruction: null,
      updatedAt: new Date("2026-05-14T18:01:00.000Z"),
    };
    const syncRow = {
      guildId: "guild-1",
      clanTag: "#HOME",
      warId: "7001",
      warStartTime,
      syncNum: 102,
      lastKnownSyncNumber: 102,
      lastKnownMatchType: "FWA",
      lastKnownOutcome: null,
      opponentTag: "#OPP",
      clanPoints: 100,
      opponentPoints: 98,
      isFwa: true,
      needsValidation: false,
      confirmedByClanMail: false,
      lastSuccessfulPointsApiFetchAt: new Date("2026-05-14T18:01:00.000Z"),
      syncFetchedAt: new Date("2026-05-14T18:01:00.000Z"),
      updatedAt: new Date("2026-05-14T18:01:00.000Z"),
    };
    prismaMock.$queryRaw.mockResolvedValue([
      { tag: "#HOME", name: "Home", mailChannelId: "mail-1", clanRoleId: null },
    ]);
    prismaMock.currentWar.findUnique.mockResolvedValue(currentWar);
    prismaMock.currentWar.findFirst.mockResolvedValue(currentWar);
    prismaMock.clanPointsSync.findUnique.mockResolvedValue(syncRow);
    prismaMock.clanPointsSync.findFirst.mockResolvedValue(syncRow);
    prismaMock.trackedClan.findUnique.mockResolvedValue({ mailConfig: null });

    const result = await buildWarMailEmbedForTagForTest(
      {
        getCurrentWar: vi.fn().mockResolvedValue({
          state: "inWar",
          startTime: "20260513T180000.000Z",
          preparationStartTime: "20260512T180000.000Z",
          endTime: "20260514T180000.000Z",
          clan: { tag: "#HOME", name: "Home", stars: 0, attacks: 0 },
          opponent: { tag: "#OPP", name: "Opponent", stars: 0, attacks: 0 },
        }),
      } as any,
      "guild-1",
      "#HOME",
      {
        routine: true,
        fetchReason: "mail_refresh",
        pointsEstimateResolver: makeSafeFwaPointsResolver({
          syncNumber: 102,
        }) as any,
      },
    );

    expect(result.embed.toJSON().fields).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: "Stored Points",
          value: "100 - 98 (current points unavailable)",
        }),
      ]),
    );
    expect(result.expectedOutcome).toBe("WIN");
    expect(result.renderResult.kind).toBe("resolved_fwa");
    expect(result.mailRevisionDecision.mailBlockedReason).toBeNull();
    expect(result.embed.toJSON().footer?.text).toBe("War ID: 7001 • Sync#102");
  });

  it("does not display stored points from a stale war identity during a blocked mail render", async () => {
    const staleWarStartTime = new Date("2026-05-12T18:00:00.000Z");
    const currentWar = {
      guildId: "guild-1",
      clanTag: "#HOME",
      warId: "6001",
      startTime: staleWarStartTime,
      opponentTag: "#OLDOPP",
      state: "inWar",
      prepStartTime: new Date("2026-05-11T18:00:00.000Z"),
      endTime: new Date("2026-05-13T18:00:00.000Z"),
      opponentName: "Old Opponent",
      clanName: "Home",
      matchType: "FWA",
      inferredMatchType: false,
      outcome: null,
      fwaPoints: 100,
      opponentFwaPoints: 98,
      clanStars: null,
      opponentStars: null,
      clanDestruction: null,
      opponentDestruction: null,
      updatedAt: new Date("2026-05-13T18:01:00.000Z"),
    };
    const syncRow = {
      guildId: "guild-1",
      clanTag: "#HOME",
      warId: "6001",
      warStartTime: staleWarStartTime,
      syncNum: 101,
      lastKnownSyncNumber: 101,
      lastKnownMatchType: "FWA",
      lastKnownOutcome: null,
      opponentTag: "#OLDOPP",
      clanPoints: 100,
      opponentPoints: 98,
      isFwa: true,
      needsValidation: false,
      confirmedByClanMail: false,
      lastSuccessfulPointsApiFetchAt: new Date("2026-05-13T18:01:00.000Z"),
      syncFetchedAt: new Date("2026-05-13T18:01:00.000Z"),
      updatedAt: new Date("2026-05-13T18:01:00.000Z"),
    };
    prismaMock.$queryRaw.mockResolvedValue([
      { tag: "#HOME", name: "Home", mailChannelId: "mail-1", clanRoleId: null },
    ]);
    prismaMock.currentWar.findUnique.mockResolvedValue(currentWar);
    prismaMock.currentWar.findFirst.mockResolvedValue(currentWar);
    prismaMock.clanPointsSync.findUnique.mockResolvedValue(syncRow);
    prismaMock.clanPointsSync.findFirst.mockResolvedValue(syncRow);
    prismaMock.trackedClan.findUnique.mockResolvedValue({ mailConfig: null });

    const result = await buildWarMailEmbedForTagForTest(
      {
        getCurrentWar: vi.fn().mockResolvedValue({
          state: "inWar",
          startTime: "20260513T180000.000Z",
          preparationStartTime: "20260512T180000.000Z",
          endTime: "20260514T180000.000Z",
          clan: { tag: "#HOME", name: "Home", stars: 0, attacks: 0 },
          opponent: { tag: "#OPP", name: "Opponent", stars: 0, attacks: 0 },
        }),
      } as any,
      "guild-1",
      "#HOME",
      { routine: true, fetchReason: "mail_refresh" },
    );

    expect(result.embed.toJSON().fields).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "Stored Points" }),
      ]),
    );
    expect(result.expectedOutcome).toBeNull();
    expect(result.renderResult.kind).not.toBe("resolved_fwa_expected_outcome");
    expect(result.embed.toJSON().footer?.text).toBe("War ID: unknown");
  });

  it("omits the mail footer sync when active-war sync identity is conflicting", async () => {
    const { cocService } = configureRoutineMailRenderFixture({ sourceSyncNumber: 104 });
    const result = await buildWarMailEmbedForTagForTest(
      cocService as any,
      "guild-1",
      "#HOME",
      { routine: true, fetchReason: "mail_refresh", activeCycleConflict: true },
    );

    expect(result.embed.toJSON().footer?.text).toBe("War ID: 7001");
  });

  it("shows unknown war-end stats in frozen mail when the log and scores are unavailable", async () => {
    const { cocService } = configureRoutineMailRenderFixture();
    cocService.getCurrentWar.mockResolvedValue({ state: "notInWar" });
    const getClanWarLogResult = vi.fn().mockResolvedValue({ status: "unavailable", statusCode: 403 });
    // Isolate the frozen renderer from the separate live identity and refresh gates.
    const identity = vi.spyOn(targetedWarMailIdentityResolver, "resolve")
      .mockImplementationOnce(async ({ currentWarRow }) => ({ currentWarRow, identity: null, reconciled: false }));
    const axiosGet = vi.spyOn(axios, "get").mockResolvedValue({ status: 400, data: "" } as any);
    const result = await buildWarMailEmbedForTagForTest(
      { ...cocService, getClanWarLogResult } as any,
      "guild-1",
      "#HOME",
      { routine: true, fetchReason: "mail_refresh" },
    );
    identity.mockRestore();
    axiosGet.mockRestore();
    expect(result.freezeRefresh).toBe(true);
    expect(getClanWarLogResult).toHaveBeenCalledOnce();
    const fields = result.embed.toJSON().fields;
    expect(fields?.find((field) => field.name === "Final Result")?.value).toBe("UNKNOWN");
    const stats = fields?.find((field) => field.name === "War Stats")?.value;
    expect(stats).toMatch(/\?.*:star:.*\?/);
    expect(stats).toMatch(/\?.*:boom:.*\?/);
  });

  it("shows stored points when only one routine website snapshot is available and currentness is false", async () => {
    const { cocService } = configureRoutineMailRenderFixture({
      includeOpponentSnapshot: false,
      sourceSyncNumber: 104,
    });
    const axiosGet = vi
      .spyOn(axios, "get")
      .mockResolvedValue({ status: 400, data: "" } as any);

    const result = await buildWarMailEmbedForTagForTest(
      cocService as any,
      "guild-1",
      "#HOME",
      {
        routine: true,
        fetchReason: "mail_refresh",
        pointsEstimateResolver: makeSafeFwaPointsResolver({
          syncNumber: 103,
        }) as any,
      },
    );

    expect(axiosGet).toHaveBeenCalledTimes(1);
    expect(result.embed.toJSON().fields).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: "Stored Points" })]),
    );
    expect(result.expectedOutcome).toBe("WIN");
    expect(result.mailRevisionDecision.mailBlockedReason).toBeNull();
    expect(prismaMock.clanPointsSync.upsert).not.toHaveBeenCalled();
    axiosGet.mockRestore();
  });

  it("shows stored points when both website snapshots are present but stale", async () => {
    const { cocService } = configureRoutineMailRenderFixture({
      sourceSyncNumber: 104,
    });

    const result = await buildWarMailEmbedForTagForTest(
      cocService as any,
      "guild-1",
      "#HOME",
      {
        routine: true,
        fetchReason: "mail_refresh",
        pointsEstimateResolver: makeSafeFwaPointsResolver({
          syncNumber: 103,
        }) as any,
      },
    );

    expect(result.embed.toJSON().fields).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: "Stored Points" })]),
    );
    expect(result.expectedOutcome).toBe("WIN");
    expect(result.mailRevisionDecision.mailBlockedReason).toBeNull();
    expect(prismaMock.clanPointsSync.upsert).not.toHaveBeenCalled();
  });

  it("does not show stored points when the routine website pair is current", async () => {
    const { cocService } = configureRoutineMailRenderFixture({
      primaryWinnerBoxSync: 103,
      opponentWinnerBoxSync: 103,
    });
    const resolver = makeSafeFwaPointsResolver({ syncNumber: 103 });

    const result = await buildWarMailEmbedForTagForTest(
      cocService as any,
      "guild-1",
      "#HOME",
      {
        routine: true,
        fetchReason: "mail_refresh",
        pointsEstimateResolver: resolver as any,
      },
    );

    expect(result.embed.toJSON().fields).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ name: "Stored Points" })]),
    );
    expect(result.expectedOutcome).toBe("WIN");
    expect(result.mailRevisionDecision.mailBlockedReason).toBeNull();
    expect(resolver.resolveMatchup).not.toHaveBeenCalled();
  });

  it.each([
    {
      name: "WIN from unequal projected points",
      clanBalance: 101,
      opponentBalance: 99,
      expectedOutcome: "WIN" as const,
      currentSyncNumber: 103,
    },
    {
      name: "LOSE from unequal projected points",
      clanBalance: 99,
      opponentBalance: 101,
      expectedOutcome: "LOSE" as const,
      currentSyncNumber: 103,
    },
    {
      name: "WIN from a low-sync equal-point tiebreak",
      clanBalance: 100,
      opponentBalance: 100,
      expectedOutcome: "WIN" as const,
      currentSyncNumber: 103,
    },
    {
      name: "LOSE from a high-sync equal-point tiebreak",
      clanBalance: 100,
      opponentBalance: 100,
      expectedOutcome: "LOSE" as const,
      currentSyncNumber: 104,
    },
  ])("allows a complete stale-site projection to resolve mail: $name", async (scenario) => {
    const { cocService } = configureRoutineMailRenderFixture({
      currentSyncNumber: scenario.currentSyncNumber,
      sourceSyncNumber: scenario.currentSyncNumber + 1,
    });
    const resolver = makeSafeFwaPointsResolver({
      syncNumber: scenario.currentSyncNumber,
      clanBalance: scenario.clanBalance,
      opponentBalance: scenario.opponentBalance,
    });

    const result = await buildWarMailEmbedForTagForTest(
      cocService as any,
      "guild-1",
      "#HOME",
      {
        routine: true,
        fetchReason: "mail_refresh",
        pointsEstimateResolver: resolver as any,
      },
    );

    expect(result.expectedOutcome).toBe(scenario.expectedOutcome);
    expect(result.renderResult).toEqual({
      kind: "resolved_fwa",
      matchType: "FWA",
      expectedOutcome: scenario.expectedOutcome,
    });
    expect(result.mailRevisionDecision.mailBlockedReason).toBeNull();
    expect(prismaMock.clanPointsSync.upsert).not.toHaveBeenCalled();
    expect(resolver.resolveMatchup).toHaveBeenCalledTimes(1);
  });

  it("keeps a confirmed current-war outcome ahead of a conflicting safe projection", async () => {
    const { cocService } = configureRoutineMailRenderFixture({
      sourceSyncNumber: 104,
      currentWarOutcome: "LOSE",
    });

    const result = await buildWarMailEmbedForTagForTest(
      cocService as any,
      "guild-1",
      "#HOME",
      {
        routine: true,
        fetchReason: "mail_refresh",
        pointsEstimateResolver: makeSafeFwaPointsResolver({
          syncNumber: 103,
          clanBalance: 101,
          opponentBalance: 99,
        }) as any,
      },
    );

    expect(result.expectedOutcome).toBe("LOSE");
    expect(result.mailRevisionDecision.mailBlockedReason).toBeNull();
  });

  it("keeps safe outcome projection behind the inferred-match-type gate", async () => {
    const { cocService } = configureRoutineMailRenderFixture({
      sourceSyncNumber: 104,
      inferredMatchType: true,
    });

    const result = await buildWarMailEmbedForTagForTest(
      cocService as any,
      "guild-1",
      "#HOME",
      {
        routine: true,
        fetchReason: "mail_refresh",
        pointsEstimateResolver: makeSafeFwaPointsResolver({
          syncNumber: 103,
        }) as any,
      },
    );

    expect(result.expectedOutcome).toBe("WIN");
    expect(result.mailRevisionDecision.mailBlockedReason).toContain(
      "Match type is inferred",
    );
  });

  it.each([
    {
      name: "unresolved history coverage",
      resolver: makeSafeFwaPointsResolver({
        syncNumber: 103,
        projectionSafe: false,
        coverage: "last_known_unresolved_history",
      }),
    },
    {
      name: "conflicting active sync",
      resolver: makeSafeFwaPointsResolver({ syncNumber: 102 }),
    },
    {
      name: "missing clan balance",
      resolver: makeSafeFwaPointsResolver({
        syncNumber: 103,
        clanBalance: null,
      }),
    },
  ])("does not authorize mail from $name", async ({ resolver }) => {
    const { cocService } = configureRoutineMailRenderFixture({
      sourceSyncNumber: 104,
    });

    const result = await buildWarMailEmbedForTagForTest(
      cocService as any,
      "guild-1",
      "#HOME",
      {
        routine: true,
        fetchReason: "mail_refresh",
        pointsEstimateResolver: resolver as any,
      },
    );

    expect(result.expectedOutcome).toBe("UNKNOWN");
    expect(result.mailRevisionDecision.mailBlockedReason).toContain(
      "outcome is unresolved",
    );
  });

  it("normalizes copy-paste into public visibility", () => {
    const normalized = normalizeFwaMatchResponseModeForTest({
      visibility: "private",
      copyPaste: true,
    });

    expect(normalized.normalizedCopyPaste).toBe(true);
    expect(normalized.normalizedVisibility).toBe("public");
    expect(normalized.isPublic).toBe(true);
  });

  it("forces public visibility when copy_paste:true is requested", async () => {
    const run = makeMatchInteraction({
      visibility: "private",
      copyPaste: true,
    });

    await Fwa.run({} as any, run.interaction as any, {} as any);

    expect(run.deferReply).toHaveBeenCalledWith({ ephemeral: false });
    expect(run.editReply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: "Clan #ABC123 is not in tracked clans.",
      }),
    );
  });

  it("keeps private non-copy-paste match replies ephemeral", async () => {
    const run = makeMatchInteraction({
      visibility: "private",
      copyPaste: false,
    });

    await Fwa.run({} as any, run.interaction as any, {} as any);

    expect(run.deferReply).toHaveBeenCalledWith({ ephemeral: true });
  });

  it("renders the checklist snapshot command without requiring copy-paste", async () => {
    const run = makeMatchInteraction({
      subcommand: "match-checklist",
      visibility: "private",
    });

    await Fwa.run({} as any, run.interaction as any, {} as any);

    expect(run.deferReply).toHaveBeenCalledWith({ ephemeral: true });
    expect(run.editReply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining("# Clan Mail Checklist"),
      }),
    );
    expect(run.editReply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining("📬 | 🟢 | ✅ | RR vs `Bravo` (`#B1`)"),
      }),
    );
    expect(run.editReply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining(
          "React with your clan's badge to indicate that the in-game mails have been sent.",
        ),
      }),
    );
  });

  it("defaults /fwa match-checklist to Mail when type is omitted", async () => {
    const run = makeMatchInteraction({
      subcommand: "match-checklist",
      visibility: "public",
    });

    await Fwa.run({} as any, run.interaction as any, {} as any);

    expect(fwaMatchChecklistStateServiceMock.buildFwaMatchChecklistRenderStateForGuild).toHaveBeenCalledWith(
      expect.objectContaining({
        viewType: "Mail",
      }),
    );
    const payload = run.editReply.mock.calls.at(-1)?.[0] as any;
    const refreshButton = payload?.components?.[0]?.toJSON?.().components?.[0];
    expect(refreshButton?.label).toBe("Refresh");
  });

  it("renders the bases checklist snapshot command as read-only text", async () => {
    fwaMatchChecklistStateServiceMock.buildFwaMatchChecklistRenderStateForGuild.mockResolvedValueOnce({
      viewType: "Bases",
      rows: [
        {
          clanTag: "#PYPY",
          compactCopyLine: "Alpha | ⚫ | ❌ Bases not checked",
          badgeEmojiId: null,
          badgeEmojiName: null,
          badgeEmojiInline: "",
        },
      ],
      scopeKey: "fwa_match_bases|guild=guild-1|clan=all|rows=alpha",
      checkedClanTags: [],
      referenceId: null,
      expiresAt: new Date("2026-05-13T22:00:00.000Z"),
      emptyMessage: null,
    } as any);

    const run = makeMatchInteraction({
      subcommand: "match-checklist",
      visibility: "private",
      type: "Bases",
    });

    await Fwa.run({} as any, run.interaction as any, {} as any);

    expect(run.deferReply).toHaveBeenCalledWith({ ephemeral: true });
    expect(fwaMatchChecklistStateServiceMock.buildFwaMatchChecklistRenderStateForGuild).toHaveBeenCalledWith(
      expect.objectContaining({
        viewType: "Bases",
      }),
    );
    expect(run.editReply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining("# Clan Bases Checklist"),
        components: [],
      }),
    );
    expect(run.editReply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining("❌ Bases not checked"),
      }),
    );
  });


  it("renders the public bases checklist with a Refresh button", async () => {
    fwaMatchChecklistStateServiceMock.buildFwaMatchChecklistRenderStateForGuild.mockResolvedValueOnce({
      viewType: "Bases",
      rows: [
        {
          clanTag: "#PYPY",
          compactCopyLine: "Alpha | ⚫ | ❌ Bases not checked",
          badgeEmojiId: null,
          badgeEmojiName: null,
          badgeEmojiInline: "",
        },
      ],
      scopeKey: "fwa_match_bases|guild=guild-1|clan=all|rows=alpha",
      checkedClanTags: [],
      referenceId: null,
      expiresAt: new Date("2026-05-13T22:00:00.000Z"),
      emptyMessage: null,
    } as any);

    const run = makeMatchInteraction({
      subcommand: "match-checklist",
      visibility: "public",
      type: "Bases",
    });

    await Fwa.run({} as any, run.interaction as any, {} as any);

    const payload = run.editReply.mock.calls[0]?.[0] as any;
    expect(payload.components?.[0]?.toJSON?.().components?.[0]?.label).toBe("Refresh");
    expect(run.interaction.fetchReply).toHaveBeenCalledTimes(1);
  });

  it("persists a bases checked completion for the current war", async () => {
    prismaMock.trackedClan.findMany.mockResolvedValue([
      { tag: "#PYPY", name: "Alpha", shortName: "A" },
    ]);
    prismaMock.currentWar.findFirst.mockImplementation(async ({ where }) => {
      const candidates = Array.isArray(where?.OR) ? where.OR : [];
      const found = candidates.some(
        (candidate: { clanTag?: string | null }) => candidate?.clanTag === "PYPY",
      );
      return found
        ? {
            warId: 1001,
            startTime: new Date("2026-05-13T18:00:00.000Z"),
            opponentTag: "#OPP1",
            state: "preparation",
          }
        : null;
    });
    const completionSpy = vi
      .spyOn(trackedMessageService, "setFwaMatchChecklistBasesCompletion")
      .mockImplementation(mockBasesCompletionTransition);
    const accountabilitySpy = vi
      .spyOn(fwaAccountabilityNotificationService, "notifyBasesChecked")
      .mockResolvedValue(true);
    const syncIdentitySpy = vi
      .spyOn(trackedMessageService, "resolveFwaBaseSwapSyncIdentityForClanWar")
      .mockResolvedValue({
        syncMessageId: "sync-expired",
        source: "expired_sync_post_fallback",
      });

    const run = makeMatchInteraction({
      subcommand: "match-checklist",
      visibility: "public",
      type: "Bases",
      clan: "A",
      checked: true,
    });

    await Fwa.run({} as any, run.interaction as any, {} as any);

    expect(run.deferReply).toHaveBeenCalledWith({ ephemeral: true });
    expect(completionSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        guildId: "guild-1",
        channelId: "channel-1",
        createdByUserId: "user-1",
        clanTag: "#PYPY",
        checked: true,
        warId: 1001,
        warStartTime: new Date("2026-05-13T18:00:00.000Z"),
        opponentTag: "#OPP1",
      }),
    );
    expect(accountabilitySpy).toHaveBeenCalledWith(
      expect.objectContaining({
        clanTag: "#PYPY",
        actorUserId: "user-1",
        warId: 1001,
        warStartTime: new Date("2026-05-13T18:00:00.000Z"),
        opponentTag: "#OPP1",
      }),
    );
    expect(syncIdentitySpy).toHaveBeenCalledWith(
      expect.objectContaining({
        guildId: "guild-1",
        clanTag: "#PYPY",
        battleDayStart: new Date("2026-05-13T18:00:00.000Z"),
      }),
    );
    expect(prismaMock.currentWar.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          guildId: "guild-1",
          OR: expect.arrayContaining([
            { clanTag: "PYPY" },
            { clanTag: "#PYPY" },
          ]),
        }),
      }),
    );
    expect(run.editReply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining("Bases checked and all good saved"),
      }),
    );
  });

  it("binds the explicit command confirmation to the validated current roster", async () => {
    prismaMock.trackedClan.findMany.mockResolvedValue([
      { tag: "#PYPY", name: "Alpha", shortName: "A" },
    ]);
    prismaMock.currentWar.findFirst.mockImplementation(async ({ where }) => {
      const candidates = Array.isArray(where?.OR) ? where.OR : [];
      const found = candidates.some(
        (candidate: { clanTag?: string | null }) => candidate?.clanTag === "PYPY",
      );
      return found
        ? {
            warId: 1001,
            startTime: new Date("2026-05-13T18:00:00.000Z"),
            opponentTag: "#OPP1",
            state: "preparation",
          }
        : null;
    });
    const completionSpy = vi
      .spyOn(trackedMessageService, "setFwaMatchChecklistBasesCompletion")
      .mockImplementation(mockBasesCompletionTransition);
    const accountabilitySpy = vi
      .spyOn(fwaAccountabilityNotificationService, "notifyBasesChecked")
      .mockResolvedValue(true);
    const syncIdentitySpy = vi
      .spyOn(trackedMessageService, "resolveFwaBaseSwapSyncIdentityForClanWar")
      .mockResolvedValue({
        syncMessageId: "sync-expired",
        source: "expired_sync_post_fallback",
      });

    rosterEvidenceMock.load.mockResolvedValue({
      digest: "d",
      syncNumber: 1,
      members: [
        { playerTag: "#PPPP", playerName: "A", position: 1 },
        { playerTag: "#YYYY", playerName: "B", position: 2 },
      ],
    });
    const run = makeMatchInteraction({
      subcommand: "match-checklist",
      visibility: "public",
      type: "Bases",
      clan: "A",
      checked: true,
    });

    await Fwa.run({} as any, run.interaction as any, {} as any);

    expect(run.deferReply).toHaveBeenCalledWith({ ephemeral: true });
    expect(rosterEvidenceMock.load).toHaveBeenCalledWith(
      expect.objectContaining({ guildId: "guild-1", clanTag: "#PYPY", warId: 1001, opponentTag: "OPP1" }),
    );
    expect(completionSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        checked: true,
        completionActorUserId: "user-1",
        reviewedRosterTags: ["#PPPP", "#YYYY"],
      }),
    );
    expect(accountabilitySpy).toHaveBeenCalledWith(
      expect.objectContaining({
        clanTag: "#PYPY",
        actorUserId: "user-1",
        warId: 1001,
        warStartTime: new Date("2026-05-13T18:00:00.000Z"),
        opponentTag: "#OPP1",
      }),
    );
    expect(syncIdentitySpy).toHaveBeenCalledWith(
      expect.objectContaining({
        guildId: "guild-1",
        clanTag: "#PYPY",
        battleDayStart: new Date("2026-05-13T18:00:00.000Z"),
      }),
    );
    expect(prismaMock.currentWar.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          guildId: "guild-1",
          OR: expect.arrayContaining([
            { clanTag: "PYPY" },
            { clanTag: "#PYPY" },
          ]),
        }),
      }),
    );
    expect(run.editReply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining("Bases checked and all good saved"),
      }),
    );
  });

  it("clears a bases checked completion for the current war", async () => {
    prismaMock.trackedClan.findMany.mockResolvedValue([
      { tag: "#PYPY", name: "Alpha", shortName: "A" },
    ]);
    prismaMock.currentWar.findFirst.mockResolvedValue({
      warId: 1001,
      startTime: new Date("2026-05-13T18:00:00.000Z"),
      opponentTag: "#OPP1",
      state: "battle",
    });
    const completionSpy = vi
      .spyOn(trackedMessageService, "setFwaMatchChecklistBasesCompletion")
      .mockImplementation(mockBasesCompletionTransition);

    const run = makeMatchInteraction({
      subcommand: "match-checklist",
      visibility: "private",
      type: "Bases",
      clan: "A",
      checked: false,
    });

    await Fwa.run({} as any, run.interaction as any, {} as any);

    expect(run.deferReply).toHaveBeenCalledWith({ ephemeral: true });
    expect(completionSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        clanTag: "#PYPY",
        checked: false,
      }),
    );
    expect(run.editReply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining("Cleared all-good bases state"),
      }),
    );
  });

  it("does not notify a command retry when another actor already committed Bases", async () => {
    prismaMock.trackedClan.findMany.mockResolvedValue([
      { tag: "#PYPY", name: "Alpha", shortName: "A" },
    ]);
    prismaMock.currentWar.findFirst.mockResolvedValue({
      warId: 1001,
      startTime: new Date("2026-05-13T18:00:00.000Z"),
      opponentTag: "#0PPY",
      state: "battle",
    });
    vi.spyOn(trackedMessageService, "resolveFwaBaseSwapSyncIdentityForClanWar").mockResolvedValue({
      syncMessageId: "sync-current",
      source: "active_sync_post",
    });
    const setCompletion = vi
      .spyOn(trackedMessageService, "setFwaMatchChecklistBasesCompletion")
      .mockResolvedValue({
        persisted: true,
        messageId: "completion-1",
        transition: "ALREADY_COMPLETED",
        committedByUserId: "original-actor",
      });
    const accountabilitySpy = vi
      .spyOn(fwaAccountabilityNotificationService, "notifyBasesChecked")
      .mockResolvedValue(true);

    const run = makeMatchInteraction({
      subcommand: "match-checklist",
      visibility: "public",
      type: "Bases",
      clan: "A",
      checked: true,
    });
    await Fwa.run({} as any, run.interaction as any, {} as any);

    expect(setCompletion).toHaveBeenCalledWith(
      expect.objectContaining({ completionActorUserId: "user-1", checked: true }),
    );
    expect(accountabilitySpy).not.toHaveBeenCalled();
  });

  it("persists a sync-only command acknowledgment without notifying incomplete identity", async () => {
    prismaMock.trackedClan.findMany.mockResolvedValue([
      { tag: "#PYPY", name: "Alpha", shortName: "A" },
    ]);
    prismaMock.currentWar.findFirst.mockResolvedValue({
      warId: 1001,
      startTime: null,
      opponentTag: null,
      state: "battle",
    });
    vi.spyOn(trackedMessageService, "resolveFwaBaseSwapSyncIdentityForClanWar").mockResolvedValue({
      syncMessageId: "sync-only",
      source: "active_sync_post",
    });
    const setCompletion = vi
      .spyOn(trackedMessageService, "setFwaMatchChecklistBasesCompletion")
      .mockResolvedValue({
        persisted: true,
        messageId: "completion-sync-only",
        transition: "COMMITTED",
        committedByUserId: "user-1",
      });
    const accountabilitySpy = vi
      .spyOn(fwaAccountabilityNotificationService, "notifyBasesChecked")
      .mockResolvedValue(true);

    const run = makeMatchInteraction({
      subcommand: "match-checklist",
      visibility: "public",
      type: "Bases",
      clan: "A",
      checked: true,
    });
    await Fwa.run({} as any, run.interaction as any, {} as any);

    expect(setCompletion).toHaveBeenCalledWith(
      expect.objectContaining({ syncMessageId: "sync-only", checked: true }),
    );
    expect(accountabilitySpy).not.toHaveBeenCalled();
  });

  it("rejects clan and checked when provided for mail mode", async () => {
    const completionSpy = vi.spyOn(
      trackedMessageService,
      "setFwaMatchChecklistBasesCompletion",
    );
    const run = makeMatchInteraction({
      subcommand: "match-checklist",
      visibility: "private",
      type: "Mail",
      clan: "Alpha",
      checked: true,
    });

    await Fwa.run({} as any, run.interaction as any, {} as any);

    expect(run.editReply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: "`clan` and `checked` only apply to `type:Bases`.",
      }),
    );
    expect(completionSpy).not.toHaveBeenCalled();
  });

  it("imports blacklist clans through the new admin command path", async () => {
    blacklistClanServiceMock.upsertBlacklistClanTags.mockResolvedValueOnce({
      sourceLabel: "manual-import",
      active: false,
      added: ["#PYLQ0289", "#PYLQ0288", "#PYLQ0280"],
      updated: [],
      invalid: [],
      duplicateInRequest: ["#PYLQ0289"],
      totalRequested: 4,
    });
    const run = makeMatchInteraction({
      subcommand: "blacklist-import",
      tags: "#PYLQ0289, PYLQ0288 PYLQ0280 #PYLQ0289",
      sourceLabel: "manual-import",
      active: false,
      isAdmin: true,
    });

    await Fwa.run({} as any, run.interaction as any, {} as any);

    expect(run.deferReply).toHaveBeenCalledWith({ ephemeral: true });
    expect(blacklistClanServiceMock.upsertBlacklistClanTags).toHaveBeenCalledWith(
      expect.objectContaining({
        rawTags: "#PYLQ0289, PYLQ0288 PYLQ0280 #PYLQ0289",
        sourceLabel: "manual-import",
        active: false,
      }),
    );
    expect(run.editReply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining("Blacklist registry updated from `manual-import` (inactive)."),
      }),
    );
    expect(run.editReply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining("Added: **3**"),
      }),
    );
  });

  it("rejects blacklist import for non-admin users", async () => {
    const run = makeMatchInteraction({
      subcommand: "blacklist-import",
      tags: "#AAA111",
    });

    await Fwa.run({} as any, run.interaction as any, {} as any);

    expect(blacklistClanServiceMock.upsertBlacklistClanTags).not.toHaveBeenCalled();
    expect(run.editReply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: "Only administrators can use this command.",
      }),
    );
  });

  it("rebuilds blacklist matchup samples through the new admin command path", async () => {
    const run = makeMatchInteraction({
      subcommandGroup: "blacklist-samples",
      subcommand: "rebuild",
      isAdmin: true,
    });

    await Fwa.run({} as any, run.interaction as any, {} as any);

    expect(run.deferReply).toHaveBeenCalledWith({ ephemeral: true });
    expect(blacklistMatchSampleServiceMock.rebuildBlacklistMatchSamples).toHaveBeenCalled();
    expect(run.editReply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining("Blacklist matchup samples rebuilt."),
        components: expect.any(Array),
      }),
    );
    expect(run.editReply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining("sample summary"),
      }),
    );
  });

  it("rebuilds the blacklist heatmapref profile through the new admin command path", async () => {
    const run = makeMatchInteraction({
      subcommandGroup: "blacklist-profile",
      subcommand: "rebuild",
      isAdmin: true,
    });

    await Fwa.run({} as any, run.interaction as any, {} as any);

    expect(run.deferReply).toHaveBeenCalledWith({ ephemeral: true });
    expect(blacklistHeatmapRefServiceMock.rebuildBlacklistHeatmapRef).toHaveBeenCalled();
    expect(run.editReply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining("Blacklist heatmapref profile rebuilt."),
      }),
    );
    expect(run.editReply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining("profile summary"),
      }),
    );
  });

  it("rejects blacklist sample rebuild for non-admin users", async () => {
    const run = makeMatchInteraction({
      subcommandGroup: "blacklist-samples",
      subcommand: "rebuild",
    });

    await Fwa.run({} as any, run.interaction as any, {} as any);

    expect(blacklistMatchSampleServiceMock.rebuildBlacklistMatchSamples).not.toHaveBeenCalled();
    expect(run.editReply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: "Only administrators can use this command.",
      }),
    );
  });

  it("rejects blacklist heatmapref profile rebuild for non-admin users", async () => {
    const run = makeMatchInteraction({
      subcommandGroup: "blacklist-profile",
      subcommand: "rebuild",
    });

    await Fwa.run({} as any, run.interaction as any, {} as any);

    expect(blacklistHeatmapRefServiceMock.rebuildBlacklistHeatmapRef).not.toHaveBeenCalled();
    expect(run.editReply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: "Only administrators can use this command.",
      }),
    );
  });
});

describe("/fwa match SKIP status", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("GUILD_ID", "guild-1");
    clearPointsSnapshotCachesForTest();
    prismaMock.$queryRaw.mockResolvedValue([]);
    prismaMock.clanPointsSync.findFirst.mockResolvedValue(null);
    prismaMock.clanPointsSync.findMany.mockResolvedValue([]);
    prismaMock.trackedClan.findMany.mockResolvedValue([
      { tag: "#HOME", name: "Home", shortName: "H", mailChannelId: null },
    ]);
    prismaMock.trackedClan.findUnique.mockResolvedValue(null);
    prismaMock.currentWar.findFirst.mockResolvedValue(null);
    prismaMock.currentWar.findUnique.mockResolvedValue(null);
    prismaMock.warMailLifecycle.findFirst.mockResolvedValue(null);
    prismaMock.trackedMessage.findMany.mockResolvedValue([]);
    prismaMock.trackedMessage.findFirst.mockResolvedValue(null);
  });

  async function renderNotInWar(
    skippedTags: string[],
    storedMatchType: string,
    pointsPage = "<main>Point Balance: 100</main>",
  ) {
    // The pre-war card reads the points page directly; keep it off the network.
    clearPointsSnapshotCachesForTest();
    vi.spyOn(axios, "get").mockResolvedValue({ status: 200, data: pointsPage } as any);
    prismaMock.currentWar.findMany.mockResolvedValue([
      { clanTag: "#HOME", state: "notInWar", matchType: storedMatchType, inferredMatchType: false },
    ]);
    const skipSpy = vi.spyOn(skipSyncService, "findSkippedClans").mockResolvedValue({
      syncToken: "abc-598",
      clanTags: new Set(skippedTags),
    });
    const result = await buildTrackedMatchOverviewForTest(
      {
        getCurrentWar: vi.fn().mockResolvedValue({ state: "notInWar" }),
        getClan: vi.fn().mockResolvedValue({ members: Array.from({ length: 48 }, () => ({})) }),
      } as any,
      102,
      "guild-1",
      undefined,
      null,
      { includeActualSheet: false, pointsSnapshotProvider: vi.fn(async () => null as any) },
    );
    expect(skipSpy).toHaveBeenCalledWith("guild-1", ["#HOME"]);
    return result.singleViews.HOME;
  }

  it("renders a notInWar clan as pre-war, not as battle day", async () => {
    const view = await renderNotInWar([], "FWA");
    const description = view.embed.toJSON().description;

    expect(description).toContain("War State: **no war**");
    expect(description).toContain("Members: **48/50**");
    expect(description).toContain("Clan points: **100**");
    expect(description).not.toContain("No active war opponent");
  });

  it("makes no points-sync claim when there is nothing to compare", async () => {
    const view = await renderNotInWar([], "FWA", "<main></main>");
    const description = view.embed.toJSON().description;

    expect(description).toContain("Clan points: **unknown**");
    expect(description).not.toContain("sync with points site");
  });

  it("takes SKIP and its Undo binding from the sync's history record", async () => {
    const view = await renderNotInWar(["HOME"], "FWA");

    expect(view.matchTypeCurrent).toBe("SKIP");
    expect(view.skipSyncAction).toBeNull();
    expect(view.undoSkipSyncAction).toEqual({ tag: "HOME", syncToken: "abc-598" });
  });

  it("ignores a SKIP left on CurrentWar when the sync has no record", async () => {
    const view = await renderNotInWar([], "SKIP");

    expect(view.matchTypeCurrent).toBeNull();
    expect(view.skipSyncAction).toEqual({ tag: "HOME" });
    expect(view.undoSkipSyncAction).toBeNull();
  });
});
