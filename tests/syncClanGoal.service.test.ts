import { isCompoActualStateProjectionComplete } from "../src/helper/compoActualStateView";
import { CompoOperationalReferenceService } from "../src/services/CompoOperationalReferenceService";
import * as similarity from "../src/helper/fwaLineupSimilarity";
import { ACTIVE_COMPO_WEIGHT_SCHEME, computeCompoWeightSchemeFingerprint } from "../src/helper/compoWeightScheme";
import { getCompoWarWeightBucket } from "../src/helper/compoWarWeightBuckets";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  evaluateSyncZeroDeviationGoal,
} from "../src/services/ClanGoalService";

const loadContextMock = vi.hoisted(() => vi.fn());
const readinessProjectionMock = vi.hoisted(() => vi.fn());
const fillerTagsMock = vi.hoisted(() => vi.fn());
const projectionMock = vi.hoisted(() => vi.fn());
const dozzleLogMock = vi.hoisted(() => ({
  trace: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
}));
const prismaMock = vi.hoisted(() => ({
  scheduledSyncPost: { findMany: vi.fn() },
  syncClanMemberSnapshot: { createMany: vi.fn() },
  syncClanReadinessSnapshot: { findMany: vi.fn(), createMany: vi.fn() },
  syncEvent: {
    findMany: vi.fn(),
    findFirst: vi.fn(),
    create: vi.fn(),
    updateMany: vi.fn(),
    deleteMany: vi.fn(),
  },
  trackedClan: { findMany: vi.fn() },
}));

vi.mock("../src/prisma", () => ({ prisma: prismaMock }));
vi.mock("../src/services/CompoActualStateService", () => ({
  loadCompoActualStateContext: loadContextMock,
  projectCompoActualStateReadiness: readinessProjectionMock,
}));
vi.mock("../src/services/FillerAccountService", () => ({
  listFillerAccountTagsForGuild: fillerTagsMock,
}));
vi.mock("../src/helper/compoActualStateView", () => ({
  isCompoActualStateProjectionComplete: vi.fn().mockReturnValue(true),
  projectCompoActualStateView: projectionMock,
}));
vi.mock("../src/helper/dozzleLogger", () => ({
  dozzleLog: dozzleLogMock,
}));

import {
  SYNC_BOUNDARY_CAPTURE_GRACE_MS,
  buildSyncClanMemberSnapshotRows,
  SyncClanGoalService,
} from "../src/services/SyncClanGoalService";

const NOW = new Date("2026-08-15T12:00:00.000Z");
const SYNC_TIME = new Date(NOW.getTime() - 15_000);

function makeContext() {
  return {
    trackedClanTags: ["#CLAN"],
    renderableClanTags: ["#CLAN"],
    latestSourceSyncedAt: new Date(NOW.getTime() - 1_000),
    heatMapRefs: [{ id: 1 }],
    clans: [
      {
        clanTag: "#CLAN",
        clanName: "Clan",
        shortName: null,
        base: {
          resolvedTotalWeight: 1,
          unresolvedWeightCount: 0,
          deferredWeightCount: 0,
          memberCount: 50,
          bucketCounts: {
            TH18: 0,
            TH17: 0,
            TH16: 0,
            TH15: 0,
            TH14: 0,
            TH13_OR_LOWER: 0,
          },
        },
        members: [],
      },
    ],
  };
}

function makeSnapshot() {
  return {
    id: "snapshot-1",
    guildId: "guild-1",
    syncTime: SYNC_TIME,
    clanTag: "#CLAN",
    clanName: "Clan",
    memberCount: 50,
    unresolvedWeightCount: 0,
    deviationScore: 0,
    projectionComplete: true,
    sourceSyncedAt: new Date(NOW.getTime() - 1_000),
  };
}

function makeChannel() {
  return {
    id: "channel-1",
    isTextBased: () => true,
    send: vi.fn().mockResolvedValue({ id: "message-1" }),
  };
}

function makeService(
  client: any,
  botLogChannels: any,
  clock: () => Date = () => new Date(NOW),
) {
  return new SyncClanGoalService(client, botLogChannels, clock);
}

const testWeightBucket = getCompoWarWeightBucket(150000)!;

function makeScoringClan(clanTag: string, memberCount: number, unknownWeightCount = 0) {
  const knownCount = memberCount - unknownWeightCount;
  const tagAlphabet = "PYLQGRJCUV0289";
  const playerTag = (value: number) => {
    let encoded = "";
    for (let remaining = value; remaining > 0; remaining = Math.floor((remaining - 1) / tagAlphabet.length)) {
      encoded = tagAlphabet[(remaining - 1) % tagAlphabet.length] + encoded;
    }
    return `#P${encoded.padStart(4, "2")}`;
  };
  return {
    clanTag,
    clanName: clanTag,
    shortName: clanTag,
    base: {
      resolvedTotalWeight: knownCount * 150000,
      unresolvedWeightCount: unknownWeightCount,
      deferredWeightCount: 0,
      memberCount,
      rosterCoverage: "complete",
      bucketCounts: { [testWeightBucket]: knownCount },
    },
    members: Array.from({ length: memberCount }, (_, index) => ({
      playerTag: playerTag(index + 1),
      clanTag,
      playerName: `Player ${index + 1}`,
      townHall: 15,
      resolvedWeight: index < unknownWeightCount ? null : 150000,
      resolvedBucket: index < unknownWeightCount ? null : testWeightBucket,
      resolvedWeightSource: index < unknownWeightCount ? null : "member",
    })),
  };
}

function makeReferencePopulation(rosterCount: number) {
  return {
    provenance: {
      generationId: "generation-390", fenceToken: "fence-390", contentFingerprint: "fixture-390",
      profileVersion: "fixture", generationPolicyVersion: "fixture",
      evaluationAtIso: "2026-08-15T10:00:00.000Z", publishedAtIso: "2026-08-15T10:00:00.000Z", expired: false,
    },
    schemeFingerprint: computeCompoWeightSchemeFingerprint(ACTIVE_COMPO_WEIGHT_SCHEME),
    rosters: Array.from({ length: rosterCount }, (_, index) => ({
      clanTag: `#REF${String(index).padStart(4, "0")}`,
      weights: Array(50).fill(150000),
    })),
  };
}

describe("SYNC_ZERO_DEVIATION", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    projectionMock.mockReturnValue({
      memberCount: 50,
      unresolvedWeightCount: 0,
      deviationScore: 0,
      selectedHeatMapRef: { id: 1 },
    });
    loadContextMock.mockResolvedValue(makeContext());
    readinessProjectionMock.mockResolvedValue(new Map([["#CLAN", {
      memberCount: 50,
      unresolvedWeightCount: 0,
      deviationScore: 7,
      selectedHeatMapRef: null,
    }]]));
    fillerTagsMock.mockResolvedValue([]);
    prismaMock.syncClanMemberSnapshot.createMany.mockResolvedValue({ count: 0 });
    prismaMock.scheduledSyncPost.findMany.mockResolvedValue([
      { id: "schedule-1", guildId: "guild-1", syncTime: SYNC_TIME, status: "PUBLISHED" },
    ]);
    prismaMock.syncClanReadinessSnapshot.createMany.mockResolvedValue({ count: 1 });
    prismaMock.syncClanReadinessSnapshot.findMany.mockResolvedValue([makeSnapshot()]);
    prismaMock.syncEvent.findMany.mockResolvedValue([]);
    prismaMock.syncEvent.findFirst.mockResolvedValue(null);
    prismaMock.syncEvent.create.mockResolvedValue({ createdAt: NOW });
    prismaMock.syncEvent.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.syncEvent.deleteMany.mockResolvedValue({ count: 1 });
    prismaMock.trackedClan.findMany.mockResolvedValue([
      { tag: "#CLAN", logChannelId: "123", leaderChannelId: null, chatChannelId: null },
    ]);
  });

  it("normalizes, deduplicates, sorts, and preserves ambiguous clan facts", () => {
    const context = makeContext();
    context.clans = [
      {
        ...context.clans[0],
        clanTag: "clanbbb",
        members: [
          { playerTag: "p222", clanTag: "clanbbb", playerName: "B", townHall: null, resolvedWeight: null, resolvedBucket: null, resolvedWeightSource: null },
          { playerTag: "#P999", clanTag: "clanbbb", playerName: "A", townHall: null, resolvedWeight: 1, resolvedBucket: null, resolvedWeightSource: "member" },
          { playerTag: "p222", clanTag: "clanbbb", playerName: "B duplicate", townHall: 18, resolvedWeight: null, resolvedBucket: null, resolvedWeightSource: "defer" },
        ],
      },
      {
        ...context.clans[0],
        clanTag: "#CLANAAA",
        members: [
          { playerTag: "#P999", clanTag: "#CLANAAA", playerName: "A", townHall: 18, resolvedWeight: null, resolvedBucket: null, resolvedWeightSource: null },
        ],
      },
    ];

    expect(buildSyncClanMemberSnapshotRows({
      guildId: "guild-1",
      syncTime: SYNC_TIME,
      context,
    })).toEqual([
      { guildId: "guild-1", syncTime: SYNC_TIME, clanTag: "#CLANAAA", playerTag: "#P999" },
      { guildId: "guild-1", syncTime: SYNC_TIME, clanTag: "#CLANBBB", playerTag: "#P222" },
      { guildId: "guild-1", syncTime: SYNC_TIME, clanTag: "#CLANBBB", playerTag: "#P999" },
    ]);
  });

  it("captures physical members including unresolved weights without adding filler fields", async () => {
    loadContextMock.mockResolvedValueOnce({
      ...makeContext(),
      clans: [{
        ...makeContext().clans[0],
        members: [
          { playerTag: "#P222", clanTag: "#CLAN", playerName: "Unresolved", townHall: 18, resolvedWeight: null, resolvedBucket: null, resolvedWeightSource: null },
        ],
      }],
    });
    prismaMock.syncClanMemberSnapshot.createMany.mockResolvedValueOnce({ count: 1 });
    prismaMock.syncClanReadinessSnapshot.findMany.mockResolvedValue([]);

    const service = makeService(
      { channels: { fetch: vi.fn() } } as any,
      { getRoutingConfigForType: vi.fn(), getChannelId: vi.fn() } as any,
    );

    const result = await service.runCycle(NOW);

    expect(result.membershipRowsAttempted).toBe(1);
    expect(result.membershipRowsCaptured).toBe(1);
    expect(prismaMock.syncClanMemberSnapshot.createMany).toHaveBeenCalledWith({
      data: [{
        guildId: "guild-1",
        syncTime: SYNC_TIME,
        clanTag: "#CLAN",
        playerTag: "#P222",
      }],
      skipDuplicates: true,
    });
  });

  it("does not let membership persistence failure suppress readiness capture", async () => {
    prismaMock.syncClanMemberSnapshot.createMany.mockRejectedValueOnce(new Error("membership db unavailable"));
    prismaMock.syncClanReadinessSnapshot.createMany.mockResolvedValueOnce({ count: 1 });
    prismaMock.syncClanReadinessSnapshot.findMany.mockResolvedValue([]);
    loadContextMock.mockResolvedValueOnce({
      ...makeContext(),
      clans: [{
        ...makeContext().clans[0],
        members: [{ playerTag: "#P222", clanTag: "#CLAN", playerName: "P2", townHall: 18, resolvedWeight: null, resolvedBucket: null, resolvedWeightSource: null }],
      }],
    });

    const service = makeService(
      { channels: { fetch: vi.fn() } } as any,
      { getRoutingConfigForType: vi.fn(), getChannelId: vi.fn() } as any,
    );

    const result = await service.runCycle(NOW);

    expect(result.membershipCaptureFailures).toBe(1);
    expect(prismaMock.syncClanReadinessSnapshot.createMany).toHaveBeenCalledTimes(1);
    expect(dozzleLogMock.error).toHaveBeenCalledWith(expect.stringContaining(
      "event=membership_capture outcome=failure",
    ));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("fails closed unless the immutable snapshot is a complete 50-player zero", () => {
    expect(evaluateSyncZeroDeviationGoal({
      memberCount: 49,
      projectionComplete: true,
      deviationScore: 0,
    }).qualified).toBe(false);
    expect(evaluateSyncZeroDeviationGoal({
      memberCount: 50,
      projectionComplete: false,
      deviationScore: 0,
    }).qualified).toBe(false);
    expect(evaluateSyncZeroDeviationGoal({
      memberCount: 50,
      projectionComplete: true,
      deviationScore: null,
    }).qualified).toBe(false);
    expect(evaluateSyncZeroDeviationGoal({
      memberCount: 50,
      projectionComplete: true,
      deviationScore: 0.1,
    }).qualified).toBe(false);
    expect(evaluateSyncZeroDeviationGoal({
      memberCount: 50,
      projectionComplete: true,
      deviationScore: 0,
    }).qualified).toBe(true);
  });

  it("captures a boundary once and posts through the routed non-pinging destination", async () => {
    const channel = makeChannel();
    const consoleInfo = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const service = makeService(
      { channels: { fetch: vi.fn().mockResolvedValue(channel) } } as any,
      {
        getRoutingConfigForType: vi.fn().mockResolvedValue({
          routingMode: "CLAN_LOG",
          channelId: null,
          legacy: false,
          configured: true,
        }),
        getChannelId: vi.fn(),
      } as any,
    );

    const first = await service.runCycle(NOW);

    expect(first.captured).toBe(1);
    expect(first.qualified).toBe(1);
    expect(first.delivered).toBe(1);
    expect(dozzleLogMock.info).toHaveBeenCalledWith(expect.stringContaining(
      "event=readiness_capture outcome=success tracked=1 captured=1",
    ));
    expect(dozzleLogMock.info).toHaveBeenCalledWith(expect.stringContaining(
      "event=reconciliation outcome=summary candidates=1 qualified=1 delivered=1",
    ));
    expect(consoleInfo).toHaveBeenCalledWith(expect.stringContaining(
      "[clan-goals] event=sync_goal_delivery outcome=success",
    ));
    expect(prismaMock.syncClanReadinessSnapshot.createMany).toHaveBeenCalledWith(
      expect.objectContaining({ skipDuplicates: true }),
    );
    expect(channel.send).toHaveBeenCalledWith(expect.objectContaining({
      allowedMentions: { parse: [] },
    }));
  });

  it.each(["slow", "unavailable", "rejected", "reserve", "eligible"])(
    "preserves core sync facts across guilds when the optional reference is %s",
    async (scenario) => {
      vi.useFakeTimers();
      vi.mocked(isCompoActualStateProjectionComplete).mockReturnValue(true);
      const now = scenario === "reserve"
        ? new Date(SYNC_TIME.getTime() + SYNC_BOUNDARY_CAPTURE_GRACE_MS - 10_000)
        : NOW;
      const load = vi.spyOn(CompoOperationalReferenceService.prototype, "load");
      const population = {} as any;
      const score = {
        similarCount: 0, referenceCount: 10, algorithmVersion: "test", estimated: true,
        missingWeightCount: 2, conditionalRange: { minSimilarCount: 0, maxSimilarCount: 3 },
        generationId: "generation-1", fenceToken: "fence-1", capturedAt: SYNC_TIME.toISOString(),
      } as any;
      const scorer = vi.spyOn(similarity, "scoreFwaLineupSimilarity").mockReturnValue(score);
      if (scenario === "slow") load.mockImplementation(() => new Promise(() => {}));
      else if (scenario === "rejected") load.mockRejectedValue(new Error("offline"));
      else if (scenario === "eligible") load.mockResolvedValue({ status: "ELIGIBLE", population, ageDays: 0 });
      else load.mockResolvedValue({ status: "UNAVAILABLE", reason: "disabled", ageDays: null });

      const clan = makeContext().clans[0];
      const scoringClan = makeScoringClan("#CLAN", 50);
      loadContextMock.mockResolvedValue({
        ...makeContext(),
        clans: [{ ...clan, ...scoringClan, base: { ...clan.base, ...scoringClan.base } }],
      });
      prismaMock.scheduledSyncPost.findMany.mockResolvedValueOnce(["one", "two"].map((guildId) => ({
        id: guildId, guildId, syncTime: SYNC_TIME, status: "PUBLISHED",
      })));
      prismaMock.syncClanReadinessSnapshot.findMany.mockResolvedValue([]);
      fillerTagsMock.mockResolvedValue([makeScoringClan("#CLAN", 50).members[0]!.playerTag]);
      const cycle = makeService({} as any, {} as any, () => now).runCycle(now);
      await vi.advanceTimersByTimeAsync(1_001);
      expect((await cycle).stale).toBe(0);
      expect(load).toHaveBeenCalledTimes(scenario === "reserve" ? 0 : 1);
      expect(prismaMock.syncClanMemberSnapshot.createMany.mock.calls[0][0].data).toHaveLength(100);
      const rows = prismaMock.syncClanReadinessSnapshot.createMany.mock.calls[0][0].data;
      expect(rows).toHaveLength(2);
      for (const row of rows) {
        expect(row).toMatchObject({
          projectionComplete: true, deviationScore: 0, memberCount: 50,
          fillerCaptureComplete: true, fillerPlayerTags: [makeScoringClan("#CLAN", 50).members[0]!.playerTag],
        });
        expect(JSON.parse(row.compositionCapture)).toMatchObject({
          retrospectiveReadiness: { deviationScore: 7 },
          fwaLineupSimilarity: scenario === "eligible" ? score : null,
        });
      }
      if (scenario === "eligible") expect(scorer).toHaveBeenCalledWith(expect.anything(), population, SYNC_TIME);
      else expect(scorer).not.toHaveBeenCalled();
    },
  );

  it("captures a 49-member estimate through the real scorer with reference provenance", async () => {
    const population = makeReferencePopulation(390);
    vi.spyOn(CompoOperationalReferenceService.prototype, "load").mockResolvedValue({
      status: "ELIGIBLE", population: population as any, ageDays: 0,
    });
    loadContextMock.mockResolvedValue({
      ...makeContext(),
      clans: [makeScoringClan("#CLAN", 49)],
    });
    readinessProjectionMock.mockResolvedValue(new Map([["#CLAN", {
      memberCount: 49, unresolvedWeightCount: 0, deviationScore: 7, selectedHeatMapRef: null,
    }]]));
    prismaMock.syncClanReadinessSnapshot.findMany.mockResolvedValue([]);

    await makeService({} as any, {} as any).runCycle(NOW);

    const rows = prismaMock.syncClanReadinessSnapshot.createMany.mock.calls[0]![0].data;
    const capture = JSON.parse(rows[0]!.compositionCapture).fwaLineupSimilarity;
    expect(capture).toMatchObject({
      algorithmVersion: "similar-core-v1-provisional",
      estimated: true,
      missingWeightCount: 1,
      referenceCount: 390,
      generationId: "generation-390",
      fenceToken: "fence-390",
      capturedAt: SYNC_TIME.toISOString(),
    });
    expect(capture.conditionalRange.minSimilarCount).toBeLessThanOrEqual(capture.similarCount);
    expect(capture.similarCount).toBeLessThanOrEqual(capture.conditionalRange.maxSimilarCount);
    expect(JSON.parse(rows[0]!.compositionCapture)).toMatchObject({
      memberCount: 49,
      retrospectiveReadiness: { deviationScore: 7 },
    });
  });

  it("keeps eight-clan enrichment bounded with 390 references and preserves all core snapshots", async () => {
    let simulatedElapsedMs = 0;
    vi.spyOn(performance, "now").mockImplementation(() => {
      simulatedElapsedMs += 200;
      return simulatedElapsedMs;
    });
    const population = makeReferencePopulation(390);
    const load = vi.spyOn(CompoOperationalReferenceService.prototype, "load").mockResolvedValue({
      status: "ELIGIBLE", population: population as any, ageDays: 0,
    });
    const clans = Array.from({ length: 8 }, (_, index) => makeScoringClan(`#CLAN${index}`, 49));
    loadContextMock.mockResolvedValue({ ...makeContext(), clans });
    readinessProjectionMock.mockResolvedValue(new Map(clans.map((clan) => [clan.clanTag, {
      memberCount: 49, unresolvedWeightCount: 0, deviationScore: 7, selectedHeatMapRef: null,
    }])));
    prismaMock.syncClanReadinessSnapshot.findMany.mockResolvedValue([]);

    await makeService({} as any, {} as any).runCycle(NOW);

    expect(load).toHaveBeenCalledOnce();
    const rows = prismaMock.syncClanReadinessSnapshot.createMany.mock.calls[0]![0].data;
    expect(rows).toHaveLength(8);
    const captured = rows.map((row: any) => JSON.parse(row.compositionCapture).fwaLineupSimilarity);
    expect(captured.filter((score: any) => score?.estimated)).toHaveLength(2);
    expect(captured.filter((score: any) => score === null)).toHaveLength(6);
    expect(rows.every((row: any) => {
      const capture = JSON.parse(row.compositionCapture);
      return capture.memberCount === 49 && capture.retrospectiveReadiness.deviationScore === 7;
    })).toBe(true);
  });

  it("captures the exact sorted filler intersection from the ACTUAL roster", async () => {
    loadContextMock.mockResolvedValueOnce({
      ...makeContext(),
      clans: [{
        ...makeContext().clans[0],
        members: [
          { playerTag: "#PJJJ", clanTag: "#CLAN", playerName: "C", townHall: 18, resolvedWeight: 1, resolvedBucket: null, resolvedWeightSource: null },
          { playerTag: "#PYYY", clanTag: "#CLAN", playerName: "A", townHall: 18, resolvedWeight: 1, resolvedBucket: null, resolvedWeightSource: null },
          { playerTag: "#PQQQ", clanTag: "#CLAN", playerName: "B", townHall: 18, resolvedWeight: 1, resolvedBucket: null, resolvedWeightSource: null },
        ],
      }],
    });
    fillerTagsMock.mockResolvedValueOnce(["#PJJJ", "#PQQQ", "#P888"]);

    const service = makeService(
      { channels: { fetch: vi.fn().mockResolvedValue(makeChannel()) } } as any,
      {
        getRoutingConfigForType: vi.fn().mockResolvedValue({
          routingMode: "CUSTOM",
          channelId: "123",
          legacy: false,
          configured: true,
        }),
        getChannelId: vi.fn(),
      } as any,
    );

    await service.runCycle(NOW);

    expect(fillerTagsMock).toHaveBeenCalledTimes(1);
    expect(prismaMock.syncClanReadinessSnapshot.createMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: [expect.objectContaining({
          fillerCaptureComplete: true,
          fillerPlayerTags: ["#PJJJ", "#PQQQ"],
        })],
      }),
    );
  });

  it("freezes the native-aware retrospective score while preserving reward qualification facts", async () => {
    readinessProjectionMock.mockResolvedValueOnce(new Map([["#CLAN", {
      memberCount: 50,
      unresolvedWeightCount: 0,
      deviationScore: 0,
      selectedHeatMapRef: { id: 1 },
    }]]));
    const service = makeService(
      { channels: { fetch: vi.fn() } } as any,
      { getRoutingConfigForType: vi.fn(), getChannelId: vi.fn() } as any,
    );

    await service.runCycle(NOW);

    const row = prismaMock.syncClanReadinessSnapshot.createMany.mock.calls[0][0].data[0];
    expect(row.deviationScore).toBe(0);
    expect(JSON.parse(row.compositionCapture).retrospectiveReadiness).toEqual({
      algorithmVersion: "compo-actual:readiness:v1",
      deviationScore: 0,
    });
    expect(readinessProjectionMock).toHaveBeenCalledWith(expect.any(Object));
  });

  it("captures an unavailable native-aware projection without falling through to reward facts", async () => {
    readinessProjectionMock.mockResolvedValueOnce(new Map([["#CLAN", {
      memberCount: 50,
      unresolvedWeightCount: 0,
      deviationScore: null,
      selectedHeatMapRef: { id: 1 },
    }]]));
    const service = makeService(
      { channels: { fetch: vi.fn() } } as any,
      { getRoutingConfigForType: vi.fn(), getChannelId: vi.fn() } as any,
    );

    await service.runCycle(NOW);

    const row = prismaMock.syncClanReadinessSnapshot.createMany.mock.calls[0][0].data[0];
    expect(row.deviationScore).toBe(0);
    expect(JSON.parse(row.compositionCapture).retrospectiveReadiness).toEqual({
      algorithmVersion: "compo-actual:readiness:v1",
      deviationScore: null,
    });
  });

  it("keeps reward snapshot capture when display readiness projection stalls", async () => {
    readinessProjectionMock.mockImplementationOnce(() => new Promise(() => {}));
    const nearGraceCutoff = new Date(
      SYNC_TIME.getTime() + SYNC_BOUNDARY_CAPTURE_GRACE_MS - 100,
    );
    const setTimeoutSpy = vi.spyOn(global, "setTimeout");
    const service = makeService(
      { channels: { fetch: vi.fn() } } as any,
      { getRoutingConfigForType: vi.fn(), getChannelId: vi.fn() } as any,
      () => new Date(nearGraceCutoff),
    );

    const result = await service.runCycle(NOW);

    expect(result.captured).toBe(1);
    expect(result.qualified).toBe(1);
    expect(prismaMock.syncClanReadinessSnapshot.createMany).toHaveBeenCalledTimes(1);
    expect(setTimeoutSpy).not.toHaveBeenCalled();
    const row = prismaMock.syncClanReadinessSnapshot.createMany.mock.calls[0][0].data[0];
    expect(row).toMatchObject({ deviationScore: 0, memberCount: 50, unresolvedWeightCount: 0 });
    expect(JSON.parse(row.compositionCapture).retrospectiveReadiness).toEqual({
      algorithmVersion: "compo-actual:readiness:v1",
      deviationScore: null,
    });
  });

  it("distinguishes exact zero fillers from an unavailable filler registry", async () => {
    fillerTagsMock.mockResolvedValueOnce(["#P888"]);
    const service = makeService(
      { channels: { fetch: vi.fn() } } as any,
      { getRoutingConfigForType: vi.fn(), getChannelId: vi.fn() } as any,
    );

    await service.runCycle(NOW);
    expect(prismaMock.syncClanReadinessSnapshot.createMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: [expect.objectContaining({
          fillerCaptureComplete: true,
          fillerPlayerTags: [],
        })],
      }),
    );

    prismaMock.syncClanReadinessSnapshot.createMany.mockClear();
    fillerTagsMock.mockRejectedValueOnce(new Error("registry unavailable"));
    await service.runCycle(NOW);

    expect(prismaMock.syncClanReadinessSnapshot.createMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: [expect.objectContaining({
          fillerCaptureComplete: false,
          fillerPlayerTags: [],
          memberCount: 50,
        })],
      }),
    );
    expect(dozzleLogMock.error).toHaveBeenCalledWith(expect.stringContaining(
      "event=filler_registry_capture outcome=failure guild_id=guild-1",
    ));
  });

  it("partitions filler tags by the actual roster of each clan", async () => {
    const baseContext = makeContext();
    loadContextMock.mockResolvedValueOnce({
      ...baseContext,
      clans: [
        {
          ...baseContext.clans[0],
          members: [{
            playerTag: "#PJJJ",
            clanTag: "#CLAN",
            playerName: "J",
            townHall: 18,
            resolvedWeight: 1,
            resolvedBucket: null,
            resolvedWeightSource: null,
          }],
        },
        {
          ...baseContext.clans[0],
          clanTag: "#SEC0ND",
          clanName: "Second",
          members: [{
            playerTag: "#PQQQ",
            clanTag: "#SEC0ND",
            playerName: "Q",
            townHall: 18,
            resolvedWeight: 1,
            resolvedBucket: null,
            resolvedWeightSource: null,
          }],
        },
      ],
    });
    fillerTagsMock.mockResolvedValueOnce(["#PQQQ", "#PJJJ"]);
    prismaMock.syncClanReadinessSnapshot.findMany.mockResolvedValue([
      makeSnapshot(),
      { ...makeSnapshot(), id: "snapshot-2", clanTag: "#SEC0ND", clanName: "Second" },
    ]);

    const service = makeService(
      { channels: { fetch: vi.fn() } } as any,
      { getRoutingConfigForType: vi.fn(), getChannelId: vi.fn() } as any,
    );

    await service.runCycle(NOW);

    expect(prismaMock.syncClanReadinessSnapshot.createMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.arrayContaining([
          expect.objectContaining({ clanTag: "#CLAN", fillerPlayerTags: ["#PJJJ"] }),
          expect.objectContaining({ clanTag: "#SEC0ND", fillerPlayerTags: ["#PQQQ"] }),
        ]),
      }),
    );
  });

  it("does not overwrite immutable filler facts when the registry later changes", async () => {
    loadContextMock.mockResolvedValueOnce({
      ...makeContext(),
      clans: [{
        ...makeContext().clans[0],
        members: [{
          playerTag: "#PJJJ",
          clanTag: "#CLAN",
          playerName: "J",
          townHall: 18,
          resolvedWeight: 1,
          resolvedBucket: null,
          resolvedWeightSource: null,
        }],
      }],
    });
    loadContextMock.mockResolvedValueOnce({
      ...makeContext(),
      clans: [{
        ...makeContext().clans[0],
        members: [{
          playerTag: "#PJJJ",
          clanTag: "#CLAN",
          playerName: "J",
          townHall: 18,
          resolvedWeight: 1,
          resolvedBucket: null,
          resolvedWeightSource: null,
        }],
      }],
    });
    const createdRows: any[] = [];
    prismaMock.syncClanReadinessSnapshot.createMany.mockImplementation(async ({ data }: any) => {
      for (const row of data) {
        if (!createdRows.some((existing) =>
          existing.guildId === row.guildId &&
          existing.syncTime.getTime() === row.syncTime.getTime() &&
          existing.clanTag === row.clanTag,
        )) {
          createdRows.push({ ...row, fillerPlayerTags: [...row.fillerPlayerTags] });
        }
      }
      return { count: data.length === 0 ? 0 : 1 };
    });
    fillerTagsMock.mockResolvedValueOnce(["#PJJJ"]);

    const service = makeService(
      { channels: { fetch: vi.fn() } } as any,
      { getRoutingConfigForType: vi.fn(), getChannelId: vi.fn() } as any,
    );
    await service.runCycle(NOW);

    fillerTagsMock.mockResolvedValueOnce(["#PQQQ"]);
    await service.runCycle(NOW);

    expect(createdRows[0]?.fillerPlayerTags).toEqual(["#PJJJ"]);
    expect(prismaMock.syncClanReadinessSnapshot.createMany).toHaveBeenCalledTimes(2);
  });

  it("captures a FAILED readiness publication while it remains inside the boundary grace window", async () => {
    prismaMock.scheduledSyncPost.findMany.mockResolvedValue([
      { id: "failed-schedule", guildId: "guild-1", syncTime: SYNC_TIME, status: "FAILED" },
    ]);
    const service = makeService(
      { channels: { fetch: vi.fn().mockResolvedValue(makeChannel()) } } as any,
      {
        getRoutingConfigForType: vi.fn().mockResolvedValue({
          routingMode: "CUSTOM",
          channelId: "123",
          legacy: false,
          configured: true,
        }),
        getChannelId: vi.fn(),
      } as any,
    );

    const result = await service.runCycle(NOW);

    expect(result.captured).toBe(1);
    expect(prismaMock.syncClanReadinessSnapshot.createMany).toHaveBeenCalledTimes(1);
  });

  it("does not fetch Discord again after a delivered SyncEvent", async () => {
    const channel = makeChannel();
    const fetch = vi.fn().mockResolvedValue(channel);
    const service = makeService(
      { channels: { fetch } } as any,
      {
        getRoutingConfigForType: vi.fn().mockResolvedValue({
          routingMode: "CUSTOM",
          channelId: "123",
          legacy: false,
          configured: true,
        }),
        getChannelId: vi.fn(),
      } as any,
    );

    await service.runCycle(NOW);
    dozzleLogMock.info.mockClear();
    dozzleLogMock.debug.mockClear();
    prismaMock.syncClanReadinessSnapshot.createMany.mockResolvedValue({ count: 0 });
    prismaMock.syncEvent.findMany.mockResolvedValue([{
      guildId: "guild-1",
      syncTime: SYNC_TIME,
      clanTag: "#CLAN",
      eventType: "clan_goal:SYNC_ZERO_DEVIATION",
      createdAt: NOW,
      payload: { status: "delivered" },
    }]);
    const second = await service.runCycle(NOW);

    expect(second.delivered).toBe(0);
    expect(dozzleLogMock.info).not.toHaveBeenCalled();
    expect(dozzleLogMock.debug).toHaveBeenCalledWith(expect.stringContaining(
      "event=reconciliation outcome=summary candidates=1 qualified=1 delivered=0",
    ));
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(channel.send).toHaveBeenCalledTimes(1);
  });

  it("keeps an idempotent capture pass out of info logs", async () => {
    prismaMock.syncClanReadinessSnapshot.createMany.mockResolvedValue({ count: 0 });
    prismaMock.syncClanReadinessSnapshot.findMany.mockResolvedValue([]);
    const service = makeService(
      { channels: { fetch: vi.fn() } } as any,
      { getRoutingConfigForType: vi.fn(), getChannelId: vi.fn() } as any,
    );

    const result = await service.runCycle(NOW);

    expect(result.captured).toBe(0);
    expect(dozzleLogMock.info).not.toHaveBeenCalledWith(expect.stringContaining(
      "event=readiness_capture outcome=success",
    ));
    expect(dozzleLogMock.debug).toHaveBeenCalledWith(expect.stringContaining(
      "event=readiness_capture outcome=success tracked=1 captured=0",
    ));
  });

  it.each([
    ["CLAN_LOG", "missing_clan_log_channel"],
    ["CLAN_LEAD", "missing_clan_lead_channel"],
    ["CLAN_CHAT", "missing_clan_chat_channel"],
    ["BOT_LOG", "missing_bot_log_channel"],
    ["CUSTOM", "missing_custom_channel"],
  ] as const)(
    "keeps %s destination skips quiet and retryable",
    async (routingMode, skipReason) => {
      let destinationRepaired = false;
      let delivered = false;
      const channel = makeChannel();
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
      const debug = vi.spyOn(console, "debug").mockImplementation(() => undefined);
      const service = makeService(
        { channels: { fetch: vi.fn().mockResolvedValue(channel) } } as any,
        {
          getRoutingConfigForType: vi.fn().mockImplementation(async () => ({
            routingMode,
            channelId: routingMode === "CUSTOM" && destinationRepaired ? "123" : null,
            legacy: false,
            configured: true,
          })),
          getChannelId: vi.fn().mockImplementation(async () => (
            destinationRepaired ? "123" : null
          )),
        } as any,
      );
      prismaMock.trackedClan.findMany.mockImplementation(async () => ([
        {
          tag: "#CLAN",
          logChannelId: destinationRepaired ? "123" : null,
          leaderChannelId: destinationRepaired ? "123" : null,
          chatChannelId: destinationRepaired ? "123" : null,
        },
      ]));
      prismaMock.syncEvent.findMany.mockImplementation(async () => (
        delivered
          ? [{
              guildId: "guild-1",
              syncTime: SYNC_TIME,
              clanTag: "#CLAN",
              eventType: "clan_goal:SYNC_ZERO_DEVIATION",
              createdAt: NOW,
              payload: { status: "delivered" },
            }]
          : []
      ));
      prismaMock.syncEvent.create.mockImplementation(async () => {
        delivered = true;
        return { createdAt: NOW };
      });

      const first = await service.runCycle(NOW);

      expect(first.delivered).toBe(0);
      expect(prismaMock.syncEvent.create).not.toHaveBeenCalled();
      expect(warn).not.toHaveBeenCalled();
      expect(error).not.toHaveBeenCalled();
      expect(debug).toHaveBeenCalledWith(expect.stringContaining(
        `reason=${skipReason}`,
      ));
      expect(channel.send).not.toHaveBeenCalled();

      destinationRepaired = true;
      const second = await service.runCycle(NOW);
      const third = await service.runCycle(NOW);

      expect(second.delivered).toBe(1);
      expect(third.delivered).toBe(0);
      expect(prismaMock.syncEvent.create).toHaveBeenCalledTimes(1);
      expect(channel.send).toHaveBeenCalledTimes(1);
    },
  );

  it("leaves disabled goals unclaimed and delivers the persisted snapshot after enabling routing", async () => {
    const channel = makeChannel();
    const disabled = makeService({ channels: { fetch: vi.fn() } } as any, {
      getRoutingConfigForType: vi.fn().mockResolvedValue({
        routingMode: "DISABLED",
        channelId: null,
        legacy: false,
        configured: false,
      }),
      getChannelId: vi.fn(),
    } as any);

    const first = await disabled.runCycle(NOW);

    const enabled = makeService({
      channels: { fetch: vi.fn().mockResolvedValue(channel) },
    } as any, {
      getRoutingConfigForType: vi.fn().mockResolvedValue({
        routingMode: "CUSTOM",
        channelId: "123",
        legacy: false,
        configured: true,
      }),
      getChannelId: vi.fn(),
    } as any);
    const second = await enabled.runCycle(NOW);

    expect(first.delivered).toBe(0);
    expect(prismaMock.syncEvent.create).toHaveBeenCalledTimes(1);
    expect(second.delivered).toBe(1);
    expect(channel.send).toHaveBeenCalledTimes(1);
  });

  it("releases a delivery claim after Discord failure so a later cycle can retry", async () => {
    const channel = makeChannel();
    channel.send
      .mockRejectedValueOnce(new Error("discord unavailable"))
      .mockResolvedValueOnce({ id: "message-2" });
    const service = makeService({
      channels: { fetch: vi.fn().mockResolvedValue(channel) },
    } as any, {
      getRoutingConfigForType: vi.fn().mockResolvedValue({
        routingMode: "CUSTOM",
        channelId: "123",
        legacy: false,
        configured: true,
      }),
      getChannelId: vi.fn(),
    } as any);

    const first = await service.runCycle(NOW);
    const second = await service.runCycle(NOW);

    expect(first.failed).toBe(1);
    expect(prismaMock.syncEvent.deleteMany).toHaveBeenCalledTimes(1);
    expect(second.delivered).toBe(1);
    expect(channel.send).toHaveBeenCalledTimes(2);
  });

  it("keeps actionable claim database failure context after shared extraction", async () => {
    const channel = makeChannel();
    prismaMock.syncEvent.findFirst.mockRejectedValueOnce(new Error("claim database unavailable"));
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const service = makeService({
      channels: { fetch: vi.fn().mockResolvedValue(channel) },
    } as any, {
      getRoutingConfigForType: vi.fn().mockResolvedValue({
        routingMode: "CUSTOM",
        channelId: "123",
        legacy: false,
        configured: true,
      }),
      getChannelId: vi.fn(),
    } as any);

    const result = await service.runCycle(NOW);

    expect(result.failed).toBe(1);
    expect(consoleError).toHaveBeenCalledWith(expect.stringContaining(
      "reason=reservation_unavailable:claim database unavailable",
    ));
  });

  it("uses the persisted zero-deviation snapshot for retry eligibility after ACTUAL changes", async () => {
    const channel = makeChannel();
    channel.send.mockRejectedValueOnce(new Error("temporary discord failure"))
      .mockResolvedValueOnce({ id: "message-2" });
    const service = makeService({
      channels: { fetch: vi.fn().mockResolvedValue(channel) },
    } as any, {
      getRoutingConfigForType: vi.fn().mockResolvedValue({
        routingMode: "CUSTOM",
        channelId: "123",
        legacy: false,
        configured: true,
      }),
      getChannelId: vi.fn(),
    } as any);

    await service.runCycle(NOW);
    projectionMock.mockReturnValue({
      memberCount: 50,
      unresolvedWeightCount: 0,
      deviationScore: 0.5,
      selectedHeatMapRef: { id: 1 },
    });
    const retry = await service.runCycle(NOW);

    expect(retry.delivered).toBe(1);
    expect(channel.send).toHaveBeenCalledTimes(2);
  });

  it("keeps two tracked clans independent at one sync boundary", async () => {
    loadContextMock.mockResolvedValueOnce({
      ...makeContext(),
      clans: [
        ...makeContext().clans,
        { ...makeContext().clans[0], clanTag: "#SECOND", clanName: "Second" },
      ],
    });
    prismaMock.syncClanReadinessSnapshot.findMany.mockResolvedValue([
      makeSnapshot(),
      { ...makeSnapshot(), id: "snapshot-2", clanTag: "#SECOND", clanName: "Second" },
    ]);
    prismaMock.trackedClan.findMany.mockResolvedValue([
      { tag: "#CLAN", logChannelId: "123", leaderChannelId: null, chatChannelId: "789" },
      { tag: "#SECOND", logChannelId: "456", leaderChannelId: null, chatChannelId: null },
    ]);
    const channelFetch = vi.fn().mockImplementation(async (id: string) => ({
      ...makeChannel(),
      id,
    }));
    const service = makeService({ channels: { fetch: channelFetch } } as any, {
      getRoutingConfigForType: vi.fn().mockResolvedValue({
        routingMode: "CLAN_LOG",
        channelId: null,
        legacy: false,
        configured: true,
      }),
      getChannelId: vi.fn(),
    } as any);

    const result = await service.runCycle(NOW);

    expect(result.delivered).toBe(2);
    expect(prismaMock.trackedClan.findMany).toHaveBeenCalledWith(expect.objectContaining({
      select: expect.objectContaining({
        tag: true,
        logChannelId: true,
        leaderChannelId: true,
        chatChannelId: true,
      }),
    }));
    expect(prismaMock.syncClanReadinessSnapshot.createMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.arrayContaining([
        expect.objectContaining({ clanTag: "#CLAN" }),
        expect.objectContaining({ clanTag: "#SEC0ND" }),
      ]) }),
    );
    expect(channelFetch).toHaveBeenCalledTimes(2);
  });

  it("keeps disabled routing unclaimed and skips stale boundaries", async () => {
    const service = makeService({ channels: { fetch: vi.fn() } } as any, {
      getRoutingConfigForType: vi.fn().mockResolvedValue({
        routingMode: "DISABLED",
        channelId: null,
        legacy: false,
        configured: false,
      }),
      getChannelId: vi.fn(),
    } as any);
    prismaMock.scheduledSyncPost.findMany.mockResolvedValue([
      {
        id: "old",
        guildId: "guild-1",
        syncTime: new Date(NOW.getTime() - SYNC_BOUNDARY_CAPTURE_GRACE_MS - 1),
        status: "FAILED",
      },
    ]);

    const result = await service.runCycle(NOW);

    expect(result.stale).toBe(1);
    expect(result.captured).toBe(0);
    expect(prismaMock.syncEvent.create).not.toHaveBeenCalled();
  });

  it("rechecks boundary freshness after ACTUAL context loading and persists nothing when delayed", async () => {
    let clockNow = new Date(NOW);
    loadContextMock.mockImplementationOnce(async () => {
      clockNow = new Date(SYNC_TIME.getTime() + SYNC_BOUNDARY_CAPTURE_GRACE_MS + 1);
      return makeContext();
    });
    prismaMock.syncClanReadinessSnapshot.findMany.mockResolvedValue([]);
    const service = makeService(
      { channels: { fetch: vi.fn() } } as any,
      { getRoutingConfigForType: vi.fn(), getChannelId: vi.fn() } as any,
      () => new Date(clockNow),
    );

    const result = await service.runCycle(NOW);

    expect(result.stale).toBe(1);
    expect(result.captured).toBe(0);
    expect(prismaMock.syncClanReadinessSnapshot.createMany).not.toHaveBeenCalled();
  });

  it("does not capture cancelled or replaced schedules even if a stale query result includes them", async () => {
    prismaMock.scheduledSyncPost.findMany.mockResolvedValue([
      { id: "cancelled", guildId: "guild-1", syncTime: SYNC_TIME, status: "CANCELLED" },
      { id: "replaced", guildId: "guild-1", syncTime: SYNC_TIME, status: "REPLACED" },
    ]);
    prismaMock.syncClanReadinessSnapshot.findMany.mockResolvedValue([]);
    const service = makeService(
      { channels: { fetch: vi.fn() } } as any,
      { getRoutingConfigForType: vi.fn(), getChannelId: vi.fn() } as any,
      () => new Date(NOW),
    );

    const result = await service.runCycle(NOW);

    expect(result.tracked).toBe(0);
    expect(result.captured).toBe(0);
    expect(loadContextMock).not.toHaveBeenCalled();
    expect(prismaMock.syncClanReadinessSnapshot.createMany).not.toHaveBeenCalled();
  });
});
