import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  TRACKED_MESSAGE_FEATURE_TYPE,
  TRACKED_MESSAGE_STATUS,
  trackedMessageService,
} from "../src/services/TrackedMessageService";

import { CompoOperationalReferenceService } from "../src/services/CompoOperationalReferenceService";
import { NativeHeatMapRefPopulationService } from "../src/services/NativeHeatMapRefPopulationService";
import { ACTIVE_COMPO_WEIGHT_SCHEME, computeCompoWeightSchemeFingerprint } from "../src/helper/compoWeightScheme";

const prismaMock = vi.hoisted(() => ({
  $queryRaw: vi.fn(),
  trackedMessage: {
    findUnique: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
  },
  trackedClan: {
    findMany: vi.fn(),
  },
  fwaClanMemberCurrent: {
    findMany: vi.fn(),
  },
  heatMapRef: {
    findMany: vi.fn(),
  },
  heatMapRefBucketTarget: {
    findMany: vi.fn(),
  },
  fwaPlayerCatalog: {
    findMany: vi.fn(),
  },
  playerCurrent: {
    findMany: vi.fn(),
  },
  externalPlayerWeightCurrent: {
    findMany: vi.fn(),
  },
  weightInputDeferment: {
    findMany: vi.fn(),
  },
  fwaTrackedClanWarRosterMemberCurrent: {
    findMany: vi.fn(),
  },
  fwaFeedSyncState: {
    findMany: vi.fn(),
  },
}));

vi.mock("../src/prisma", () => ({
  prisma: prismaMock,
}));

import {
  buildSyncTimeFwaClanListMessagePayload,
  buildSyncReadinessMessagePayload,
  handleSyncTimeFwaClanListRefreshButton,
  SYNC_TIME_FWA_CLAN_LIST_REFRESH_BUTTON_CUSTOM_ID,
  updateTrackedMessageMetadataIfLockMatches,
  tryClaimRefreshLock,
} from "../src/services/SyncTimeFwaClanListViewService";
import { FwaClanMembersSyncService } from "../src/services/fwa-feeds/FwaClanMembersSyncService";
import { computeHeatMapRefContentHash } from "../src/helper/heatMapRefRebuild";
import { installLegacyHeatMapRefBucketTargetMock } from "./heatMapRefTestHelpers";
import {
  computeClanMembersSnapshotHash,
  toPersistedClanMembersSnapshotRow,
} from "../src/services/fwa-feeds/clanMembersSnapshot";

function makeBaseMetadata() {
  return {
    syncTimeIso: "2026-06-10T12:00:00.000Z",
    syncEpochSeconds: 1749556800,
    roleId: "123456789012345678",
    clans: [
      {
        code: "AC",
        clanTag: "#2QG2C08UP",
        clanName: "Alpha Clan",
        emojiId: "111",
        emojiName: "alpha",
        emojiInline: "<:alpha:111>",
      },
    ],
  };
}

function makeButtonInteraction(overrides?: Partial<Record<string, unknown>>) {
  return {
    customId: SYNC_TIME_FWA_CLAN_LIST_REFRESH_BUTTON_CUSTOM_ID,
    guildId: "guild-1",
    inGuild: () => true,
    message: {
      id: "sync-message-1",
      edit: vi.fn().mockResolvedValue(undefined),
    },
    user: { id: "user-1" },
    reply: vi.fn().mockResolvedValue(undefined),
    followUp: vi.fn().mockResolvedValue(undefined),
    deferUpdate: vi.fn().mockResolvedValue(undefined),
    replied: false,
    deferred: false,
    ...overrides,
  };
}

function mockReadinessState(
  rows?: Array<Record<string, unknown>>,
  heatMapRefs?: Array<Record<string, unknown>>,
) {
  const persistedRows = rows ?? [
    {
      clanTag: "#2QG2C08UP",
      playerTag: "#PYLQ0289",
      playerName: "Player One",
      townHall: 16,
      weight: 150000,
      sourceSyncedAt: new Date("2026-06-10T11:55:00.000Z"),
    },
  ];
  prismaMock.trackedClan.findMany.mockResolvedValueOnce([
    {
      tag: "#2QG2C08UP",
      name: "Alpha Clan",
      shortName: "AC",
    },
  ]);
  prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValueOnce(persistedRows);
  prismaMock.heatMapRef.findMany.mockResolvedValueOnce(heatMapRefs ?? []);
  prismaMock.$queryRaw.mockResolvedValueOnce([
    {
      value: JSON.stringify({
        version: 1,
        status: "validated",
        blockReasonCode: null,
        reason: null,
        validatedAtIso: "2026-06-10T00:00:00.000Z",
        updatedAtIso: "2026-06-10T00:00:00.000Z",
        contentHash: computeHeatMapRefContentHash((heatMapRefs ?? []) as never),
      }),
    },
  ]);
  prismaMock.fwaPlayerCatalog.findMany.mockResolvedValueOnce([]);
  prismaMock.playerCurrent.findMany.mockResolvedValueOnce([]);
  prismaMock.weightInputDeferment.findMany.mockResolvedValueOnce([]);
  prismaMock.fwaTrackedClanWarRosterMemberCurrent.findMany.mockResolvedValueOnce([]);
  prismaMock.fwaFeedSyncState.findMany.mockResolvedValueOnce([{
    scopeKey: "#2QG2C08UP",
    lastAttemptAt: new Date("2026-06-10T11:55:01.000Z"),
    lastSuccessAt: new Date("2026-06-10T11:55:00.000Z"),
    lastStatus: "SUCCESS",
    lastRowCount: persistedRows.length,
    lastChangedRowCount: persistedRows.length,
    lastContentHash: computeClanMembersSnapshotHash(
      persistedRows.map((row) => toPersistedClanMembersSnapshotRow({
        clanTag: String(row.clanTag),
        playerTag: String(row.playerTag),
        playerName: String(row.playerName ?? ""),
        townHall: typeof row.townHall === "number" ? row.townHall : null,
        weight: typeof row.weight === "number" ? row.weight : null,
      })),
    ),
  }]);
}

const VALID_CLASH_TAG_CHARS = "PYLQGRJCUV0289";

function makeValidClashPlayerTag(index: number): string {
  const base = VALID_CLASH_TAG_CHARS.length;
  let value = index;
  let suffix = "";
  do {
    suffix = `${VALID_CLASH_TAG_CHARS[value % base] ?? "P"}${suffix}`;
    value = Math.floor(value / base);
  } while (value > 0);
  return `#${suffix.padStart(8, "P")}`;
}

function makeCompleteReadinessRows(weight: number): Array<Record<string, unknown>> {
  return Array.from({ length: 50 }, (_, index) => ({
    clanTag: "#2QG2C08UP",
    playerTag: makeValidClashPlayerTag(index + 1),
    playerName: `Player ${index + 1}`,
    townHall: 15,
    weight,
    sourceSyncedAt: new Date("2026-06-10T11:55:00.000Z"),
  }));
}

function makeReadinessHeatMapRef(
  th15Count: number,
  th14Count: number,
  th13Count = 0,
) {
  return [
    {
      weightMinInclusive: 0,
      weightMaxInclusive: 10_000_000,
      th18Count: 0,
      th17Count: 0,
      th16Count: 0,
      th15Count,
      th14Count,
      th13Count,
      th12Count: 0,
      th11Count: 0,
      th10OrLowerCount: 0,
      sourceVersion: "test",
      refreshedAt: new Date("2026-06-10T00:00:00.000Z"),
    },
  ];
}

function mockEligibleLineups(refs: { clanTag: string; weight: number }[], evaluationAtIso = "2026-06-09T00:00:00.000Z") {
  vi.spyOn(CompoOperationalReferenceService.prototype, "getActivation").mockResolvedValue("enabled");
  return vi.spyOn(NativeHeatMapRefPopulationService.prototype, "loadCurrent").mockResolvedValue({
    status: "AVAILABLE",
    population: {
      provenance: {
        generationId: "fixture", fenceToken: "1", contentFingerprint: "fixture", profileVersion: "fixture",
        generationPolicyVersion: "fixture", evaluationAtIso, publishedAtIso: evaluationAtIso, expired: false,
      },
      schemeFingerprint: computeCompoWeightSchemeFingerprint(ACTIVE_COMPO_WEIGHT_SCHEME),
      rosters: refs.map(({ clanTag, weight }) => ({ clanTag, weights: Array(50).fill(weight) })),
    },
  });
}

const comparisonTime = new Date("2026-06-10T12:00:00.000Z");
const candidateReferences = Array.from({ length: 6 }, (_, index) => ({
  clanTag: makeValidClashPlayerTag(100 + index),
  weight: 160000,
}));

describe("SyncTimeFwaClanListViewService", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prismaMock.$queryRaw.mockReset();
    prismaMock.$queryRaw.mockResolvedValue([
      {
        value: JSON.stringify({
          version: 1,
          status: "validated",
          blockReasonCode: null,
          reason: null,
          validatedAtIso: "2026-06-10T00:00:00.000Z",
          updatedAtIso: "2026-06-10T00:00:00.000Z",
          contentHash: computeHeatMapRefContentHash([]),
        }),
      },
    ]);
    prismaMock.trackedMessage.findUnique.mockReset();
    prismaMock.trackedMessage.update.mockReset();
    prismaMock.trackedMessage.updateMany.mockReset();
    prismaMock.trackedMessage.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.trackedClan.findMany.mockReset();
    prismaMock.fwaClanMemberCurrent.findMany.mockReset();
    prismaMock.heatMapRef.findMany.mockReset();
    prismaMock.heatMapRefBucketTarget.findMany.mockReset();
    installLegacyHeatMapRefBucketTargetMock(prismaMock);
    prismaMock.fwaPlayerCatalog.findMany.mockReset();
    prismaMock.playerCurrent.findMany.mockReset();
    prismaMock.externalPlayerWeightCurrent.findMany.mockReset().mockResolvedValue([]);
    prismaMock.weightInputDeferment.findMany.mockReset();
    prismaMock.fwaTrackedClanWarRosterMemberCurrent.findMany.mockReset();
    prismaMock.fwaFeedSyncState.findMany.mockReset();
    prismaMock.trackedClan.findMany.mockResolvedValue([]);
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([]);
    prismaMock.heatMapRef.findMany.mockResolvedValue([]);
    prismaMock.fwaPlayerCatalog.findMany.mockResolvedValue([]);
    prismaMock.playerCurrent.findMany.mockResolvedValue([]);
    prismaMock.weightInputDeferment.findMany.mockResolvedValue([]);
    prismaMock.fwaTrackedClanWarRosterMemberCurrent.findMany.mockResolvedValue([]);
    prismaMock.fwaFeedSyncState.findMany.mockResolvedValue([]);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("compares the scheduled ACTUAL lineup against the eligible leave-one-out cohort with the shared cutoff", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(comparisonTime);
    const references = candidateReferences.map((ref, index) => ({
      ...ref,
      weight: index === 0 ? 154800 : index === 1 ? 154801 : index === 2 ? 150000 : ref.weight,
    }));
    const load = mockEligibleLineups([...references, { clanTag: "#2QG2C08UP", weight: 150000 }]);
    mockReadinessState(makeCompleteReadinessRows(150000), makeReadinessHeatMapRef(50, 0));
    const payload = await buildSyncReadinessMessagePayload({
      guildId: "guild-1",
      baseMetadata: { readinessEnabled: true, createdAtIso: comparisonTime.toISOString() },
      now: comparisonTime,
    });
    const description = payload.embeds[0].toJSON().description;
    expect(description).toContain("50/50 | 33%");
    expect(description).not.toContain("Similar FWA lineups");
    expect(description).not.toContain("Dev");
    expect(load).toHaveBeenCalledOnce();
  });

  it.each([
    { similarCount: 17, expected: "✅", deviation: makeReadinessHeatMapRef(0, 50) },
    { similarCount: 16, expected: "⚠️", deviation: makeReadinessHeatMapRef(50, 0) },
    { similarCount: 8, expected: "⚠️", deviation: makeReadinessHeatMapRef(50, 0) },
    { similarCount: 7, expected: "🆘", deviation: makeReadinessHeatMapRef(50, 0) },
  ])("uses raw similar-share boundaries at $similarCount% regardless of legacy deviation", async ({ similarCount, expected, deviation }) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(comparisonTime);
    const refs = Array.from({ length: 100 }, (_, index) => ({
      clanTag: makeValidClashPlayerTag(index + 100),
      weight: index < similarCount ? 150000 : 160000,
    }));
    mockEligibleLineups(refs);
    mockReadinessState(makeCompleteReadinessRows(150000), deviation);

    const payload = await buildSyncTimeFwaClanListMessagePayload({
      guildId: "guild-1", baseMetadata: makeBaseMetadata(), now: comparisonTime,
    });

    expect(payload.embeds[0].toJSON().title).toBe("FWA Readiness (1)");
    expect(payload.embeds[0].toJSON().description).toContain(`${expected} | AC | [Alpha Clan]`);
    expect(payload.embeds[0].toJSON().description).toContain(`50/50 | ${similarCount}%`);
    expect(payload.embeds[0].toJSON().description).not.toContain("Similar FWA lineups");
    expect(payload.embeds[0].toJSON().description).not.toContain(" of 100");
  });

  it.each([
    { similarCount: 1, expected: "<1%", indicator: "🆘" },
    { similarCount: 999, expected: ">99%", indicator: "✅" },
  ])("keeps truthful rounded formatting for $expected", async ({ similarCount, expected, indicator }) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(comparisonTime);
    mockEligibleLineups(Array.from({ length: 1000 }, (_, index) => ({
      clanTag: makeValidClashPlayerTag(index + 100),
      weight: index < similarCount ? 150000 : 160000,
    })));
    mockReadinessState(makeCompleteReadinessRows(150000), makeReadinessHeatMapRef(50, 0));

    const payload = await buildSyncTimeFwaClanListMessagePayload({
      guildId: "guild-1", baseMetadata: makeBaseMetadata(), now: comparisonTime,
    });

    expect(payload.embeds[0].toJSON().description).toContain(`${indicator} | AC |`);
    expect(payload.embeds[0].toJSON().description).toContain(`50/50 | ${expected}`);
  });

  it.each([
    { name: "zero qualifying lineups", refs: candidateReferences, date: "2026-06-09T00:00:00Z", size: 50, expected: "0%", stale: false },
    { name: "an expired cohort", refs: candidateReferences, date: "2026-05-25T00:00:00Z", size: 50, expected: "n/a", stale: false },
    { name: "too few references after excluding the tested clan", refs: [...candidateReferences.slice(0, 4), { clanTag: "#2QG2C08UP", weight: 150000 }], date: "2026-06-09T00:00:00Z", size: 50, expected: "n/a", stale: false },
    ...[47, 48, 49].map((size) => ({ name: `a confirmed ${size}-member lineup`, refs: candidateReferences, date: "2026-06-09T00:00:00Z", size, expected: "0%", stale: false })),
    { name: "more than three combined vacancies", refs: candidateReferences, date: "2026-06-09T00:00:00Z", size: 46, expected: "n/a", stale: false },
    { name: "a stale ACTUAL observation", refs: candidateReferences, date: "2026-06-09T00:00:00Z", size: 50, expected: "n/a", stale: true },
  ])("uses $expected for $name", async ({ refs, date, size, expected, stale }) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const now = stale ? new Date("2026-06-11T12:00:00Z") : comparisonTime;
    vi.setSystemTime(now);
    mockEligibleLineups(refs, date);
    mockReadinessState(makeCompleteReadinessRows(150000).slice(0, size), makeReadinessHeatMapRef(50, 0));
    const payload = await buildSyncTimeFwaClanListMessagePayload({
      guildId: "guild-1", baseMetadata: makeBaseMetadata(), now,
    });
    expect(payload.embeds[0].toJSON().description).toContain(`${size}/50 | ${expected}`);
    if (size < 50) {
      expect(payload.embeds[0].toJSON().description).toContain("⚠️ | AC |");
      expect(payload.embeds[0].toJSON().description).not.toContain("~");
      expect(payload.embeds[0].toJSON().description).not.toContain("range");
    }
  });

  it.each([1, 2, 3])("estimates a full roster with %i unknown weights", async (unknownCount) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(comparisonTime);
    const rows = makeCompleteReadinessRows(150000).map((row, index) => index < unknownCount ? { ...row, weight: null } : row);
    mockEligibleLineups(candidateReferences);
    mockReadinessState(rows, makeReadinessHeatMapRef(50, 0));
    const payload = await buildSyncTimeFwaClanListMessagePayload({
      guildId: "guild-1", baseMetadata: makeBaseMetadata(), now: comparisonTime,
    });
    expect(payload.embeds[0].toJSON().description).toContain("⚠️ | AC |");
    expect(payload.embeds[0].toJSON().description).toContain("| 0%");
    expect(payload.embeds[0].toJSON().description).not.toContain("~");
  });

  it("builds the sync-time payload with the shared FWA readiness embed and refresh button", async () => {
    mockReadinessState();

    const payload = await buildSyncTimeFwaClanListMessagePayload({
      guildId: "guild-1",
      baseMetadata: makeBaseMetadata(),
      now: new Date("2026-06-10T12:00:00.000Z"),
    });

    expect(payload.content).toContain("# Sync time :gem:");
    expect(payload.embeds).toHaveLength(1);
    expect(payload.embeds[0].toJSON().title).toBe("FWA Readiness (1)");
    expect(String(payload.embeds[0].toJSON().description ?? "")).not.toContain("**FWA Readiness**");
    expect(String(payload.embeds[0].toJSON().description ?? "")).toContain("[Alpha Clan]");
    expect(payload.embeds[0].toJSON().description).not.toContain("Similar FWA lineups");
    expect(payload.embeds[0].toJSON().description).toContain("✅ Ready · ⚠️ Review · 🆘 Adjust");
    expect(payload.components).toHaveLength(1);
    expect(payload.components[0].toJSON().components[0].custom_id).toBe(
      SYNC_TIME_FWA_CLAN_LIST_REFRESH_BUTTON_CUSTOM_ID,
    );
    expect(payload.metadata).toMatchObject({
      fwaClanListEnabled: true,
      fwaClanListRefreshExpiresAtIso: "2026-06-10T12:00:00.000Z",
      fwaClanListLastRefreshedAtIso: "2026-06-10T12:00:00.000Z",
    });
  });

  it("marks a 50/50 clan with unresolved weights as not ready", async () => {
    const rows = Array.from({ length: 50 }, (_, index) => ({
      clanTag: "#2QG2C08UP",
      playerTag: "#PYLQ0289",
      playerName: `Player ${index + 1}`,
      townHall: 15,
      weight: index === 0 ? null : 150000,
      sourceSyncedAt: new Date("2026-06-10T11:55:00.000Z"),
    }));
    mockReadinessState(rows, makeReadinessHeatMapRef(50, 0));

    const payload = await buildSyncTimeFwaClanListMessagePayload({
      guildId: "guild-1",
      baseMetadata: makeBaseMetadata(),
      now: new Date("2026-06-10T12:00:00.000Z"),
    });

    expect(String(payload.embeds[0].toJSON().description ?? "")).toContain("⚠️ | AC |");
    expect(String(payload.embeds[0].toJSON().description ?? "")).not.toContain("✅ | AC |");
    expect(String(payload.embeds[0].toJSON().description ?? "")).toContain("| n/a");
  });

  it("warns when the lineup score is unavailable, regardless of deviation", async () => {
    mockReadinessState(
      makeCompleteReadinessRows(150000),
      makeReadinessHeatMapRef(48, 2),
    );

    const payload = await buildSyncTimeFwaClanListMessagePayload({
      guildId: "guild-1",
      baseMetadata: makeBaseMetadata(),
      now: new Date("2026-06-10T12:00:00.000Z"),
    });

    const description = String(payload.embeds[0].toJSON().description ?? "");
    expect(description).toContain("⚠️ | AC |");
    expect(description).toContain("| n/a");
    expect(description).not.toContain("Dev");
  });

  it("warns when the lineup comparison is unavailable even at zero deviation", async () => {
    mockReadinessState(
      makeCompleteReadinessRows(150000),
      makeReadinessHeatMapRef(50, 0),
    );

    const payload = await buildSyncReadinessMessagePayload({
      guildId: "guild-1",
      baseMetadata: {
        readinessEnabled: true,
        createdAtIso: "2026-06-10T12:00:00.000Z",
        lastRefreshedAtIso: "2026-06-10T12:00:00.000Z",
        lastSuccessfulRefreshAtIso: "2026-06-10T12:00:00.000Z",
      },
      now: new Date("2026-06-10T12:00:00.000Z"),
    });

    expect(String(payload.embeds[0].toJSON().description ?? "")).toContain("⚠️ | AC |");
    expect(String(payload.embeds[0].toJSON().description ?? "")).toContain("| n/a");
    expect(String(payload.embeds[0].toJSON().description ?? "")).not.toContain("Dev");
  });

  it("does not use a healthy legacy deviation when the lineup score is missing", async () => {
    mockReadinessState(
      makeCompleteReadinessRows(150000),
      makeReadinessHeatMapRef(44, 6),
    );

    const payload = await buildSyncTimeFwaClanListMessagePayload({
      guildId: "guild-1",
      baseMetadata: makeBaseMetadata(),
      now: new Date("2026-06-10T12:00:00.000Z"),
    });

    const description = String(payload.embeds[0].toJSON().description ?? "");
    expect(description).toContain("⚠️ | AC |");
    expect(description).toContain("| n/a");
    expect(description).not.toContain("Dev");
  });

  it("keeps a 49/50 roster at warning even when Dev is within 20", async () => {
    mockReadinessState(
      makeCompleteReadinessRows(150000).slice(0, 49),
      makeReadinessHeatMapRef(50, 0),
    );

    const payload = await buildSyncTimeFwaClanListMessagePayload({
      guildId: "guild-1",
      baseMetadata: makeBaseMetadata(),
      now: new Date("2026-06-10T12:00:00.000Z"),
    });

    const description = String(payload.embeds[0].toJSON().description ?? "");
    expect(description).toContain("⚠️ | AC |");
    expect(description).toContain("| n/a");
  });

  it("renders lineup n/a without an eligible reference", async () => {
    mockReadinessState(makeCompleteReadinessRows(150000), []);

    const payload = await buildSyncTimeFwaClanListMessagePayload({
      guildId: "guild-1",
      baseMetadata: makeBaseMetadata(),
      now: new Date("2026-06-10T12:00:00.000Z"),
    });

    const description = String(payload.embeds[0].toJSON().description ?? "");
    expect(description).toContain("| n/a");
    expect(description).toContain("⚠️ | AC |");
  });

  it("rejects a fresh competing refresh lock claim when another process already holds the row", async () => {
    prismaMock.trackedMessage.updateMany.mockResolvedValueOnce({ count: 1 });
    prismaMock.trackedMessage.updateMany.mockResolvedValueOnce({ count: 0 });
    const metadata = {
      readinessEnabled: true,
      createdAtIso: "2026-06-10T12:00:00.000Z",
      lastRefreshedAtIso: "2026-06-10T12:00:00.000Z",
      lastSuccessfulRefreshAtIso: "2026-06-10T12:00:00.000Z",
    };

    await expect(
      tryClaimRefreshLock({
        trackedMessageId: "sync-message-1",
        updatedAt: new Date("2026-06-10T12:00:00.000Z"),
        now: new Date("2026-06-10T12:01:00.000Z"),
        userId: "user-1",
        metadata: metadata as any,
      }),
    ).resolves.toMatchObject({ claimed: true, lockToken: expect.any(String) });
    await expect(
      tryClaimRefreshLock({
        trackedMessageId: "sync-message-1",
        updatedAt: new Date("2026-06-10T12:00:00.000Z"),
        now: new Date("2026-06-10T12:01:00.000Z"),
        userId: "user-2",
        metadata: metadata as any,
      }),
    ).resolves.toMatchObject({ claimed: false, lockToken: expect.any(String) });
    expect(prismaMock.trackedMessage.updateMany).toHaveBeenCalledTimes(2);
  });

  it("rejects an active refresh lock before the stale timeout without writing", async () => {
    const metadata = {
      readinessEnabled: true,
      createdAtIso: "2026-06-10T12:00:00.000Z",
      refreshInProgressAtIso: "2026-06-10T12:03:00.000Z",
      refreshInProgressByUserId: "user-1",
    };

    await expect(
      tryClaimRefreshLock({
        trackedMessageId: "sync-message-1",
        updatedAt: new Date("2026-06-10T12:04:00.000Z"),
        now: new Date("2026-06-10T12:05:00.000Z"),
        userId: "user-2",
        metadata: metadata as any,
      }),
    ).resolves.toMatchObject({ claimed: false, lockToken: expect.any(String) });
    expect(prismaMock.trackedMessage.updateMany).not.toHaveBeenCalled();
  });

  it("allows a stale refresh lock to be reclaimed after the timeout", async () => {
    prismaMock.trackedMessage.updateMany.mockResolvedValueOnce({ count: 1 });
    const metadata = {
      readinessEnabled: true,
      createdAtIso: "2026-06-10T12:00:00.000Z",
      refreshInProgressAtIso: "2026-06-10T12:00:00.000Z",
      refreshInProgressByUserId: "user-1",
    };

    await expect(
      tryClaimRefreshLock({
        trackedMessageId: "sync-message-1",
        updatedAt: new Date("2026-06-10T12:00:00.000Z"),
        now: new Date("2026-06-10T12:06:01.000Z"),
        userId: "user-2",
        metadata: metadata as any,
      }),
    ).resolves.toMatchObject({ claimed: true, lockToken: expect.any(String) });
    expect(prismaMock.trackedMessage.updateMany).toHaveBeenCalledTimes(1);
  });

  it("prevents a stale worker from clearing a newer worker's refresh metadata", async () => {
    prismaMock.trackedMessage.updateMany.mockResolvedValueOnce({ count: 1 });
    prismaMock.trackedMessage.updateMany.mockResolvedValueOnce({ count: 1 });
    prismaMock.trackedMessage.updateMany.mockResolvedValueOnce({ count: 0 });
    const baseMetadata = {
      readinessEnabled: true,
      createdAtIso: "2026-06-10T12:00:00.000Z",
      lastRefreshedAtIso: "2026-06-10T12:00:00.000Z",
      lastSuccessfulRefreshAtIso: "2026-06-10T12:00:00.000Z",
    };
    const staleMetadata = {
      ...baseMetadata,
      refreshInProgressAtIso: "2026-06-10T11:54:30.000Z",
      refreshInProgressByUserId: "worker-a",
    };
    const claimA = await tryClaimRefreshLock({
      trackedMessageId: "sync-message-1",
      updatedAt: new Date("2026-06-10T12:00:00.000Z"),
      now: new Date("2026-06-10T12:01:00.000Z"),
      userId: "worker-a",
      metadata: baseMetadata as any,
    });
    const claimB = await tryClaimRefreshLock({
      trackedMessageId: "sync-message-1",
      updatedAt: new Date("2026-06-10T12:00:00.000Z"),
      now: new Date("2026-06-10T12:06:02.000Z"),
      userId: "worker-b",
      metadata: staleMetadata as any,
    });
    expect(claimA.claimed).toBe(true);
    expect(claimB.claimed).toBe(true);
    expect(claimA.lockToken).not.toBe(claimB.lockToken);

    const releaseRows = await updateTrackedMessageMetadataIfLockMatches({
      trackedMessageId: "sync-message-1",
      lockToken: claimA.lockToken,
      metadata: {
        ...baseMetadata,
        lastRefreshedAtIso: "2026-06-10T12:06:10.000Z",
        lastSuccessfulRefreshAtIso: "2026-06-10T12:06:10.000Z",
      } as any,
    });

    expect(releaseRows).toBe(0);
    expect(prismaMock.trackedMessage.updateMany).toHaveBeenCalledTimes(3);
    const releaseCall = prismaMock.trackedMessage.updateMany.mock.calls[2]?.[0] as any;
    expect(releaseCall.where).toMatchObject({
      messageId: "sync-message-1",
      metadata: {
        path: ["refreshLockToken"],
        equals: claimA.lockToken,
      },
    });
  });

  it("refreshes the same sync-time message after reloading clan list state", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-10T11:30:00.000Z"));
    try {
      const fetchSpy = vi.spyOn(trackedMessageService, "fetchSyncTrackedMessageWithClaims");
      const syncAllSpy = vi
        .spyOn(FwaClanMembersSyncService.prototype, "syncAllTrackedClans")
        .mockResolvedValue({
          clanCount: 1,
          rowCount: 1,
          changedRowCount: 1,
          failedClans: [],
        });
      const refreshCurrentSpy = vi
        .spyOn(FwaClanMembersSyncService.prototype, "refreshCurrentClanMembersForClanTags")
        .mockResolvedValue({
          clanCount: 1,
          rowCount: 1,
          changedRowCount: 1,
          failedClans: [],
        });
      prismaMock.trackedMessage.findUnique.mockResolvedValueOnce({
        id: "tracked-1",
        guildId: "guild-1",
        channelId: "channel-1",
        messageId: "sync-message-1",
        updatedAt: new Date("2026-06-10T12:00:00.000Z"),
        featureType: TRACKED_MESSAGE_FEATURE_TYPE.SYNC_TIME_POST,
        status: TRACKED_MESSAGE_STATUS.ACTIVE,
        referenceId: null,
        clanTag: null,
        remindAt: null,
        expiresAt: new Date("2026-06-10T13:00:00.000Z"),
        metadata: {
          ...makeBaseMetadata(),
          fwaClanListEnabled: true,
          fwaClanListRefreshExpiresAtIso: "2026-06-10T12:00:00.000Z",
          fwaClanListLastRefreshedAtIso: "2026-06-10T12:00:00.000Z",
        },
        claims: [],
      });
      mockReadinessState();
      mockReadinessState();

      const interaction = makeButtonInteraction();
      interaction.message.edit
        .mockImplementationOnce(async () => undefined)
        .mockImplementationOnce(async () => {
          vi.setSystemTime(new Date("2026-06-10T11:30:05.000Z"));
          return undefined;
        });

      await handleSyncTimeFwaClanListRefreshButton(interaction as any);

      expect(syncAllSpy).toHaveBeenCalledWith({ force: true });
      expect(refreshCurrentSpy).toHaveBeenCalledWith(["#2QG2C08UP"]);
      expect(interaction.deferUpdate).toHaveBeenCalledTimes(1);
      expect(fetchSpy).toHaveBeenCalledWith("sync-message-1");
      expect(interaction.message.edit).toHaveBeenCalledTimes(2);
      const pendingEdit = interaction.message.edit.mock.calls[0]?.[0] as any;
      expect(pendingEdit.components[0].toJSON().components[0].label).toBe("Refreshing...");
      const payload = interaction.message.edit.mock.calls[1]?.[0] as any;
      expect(payload.content).toContain("# Sync time :gem:");
      expect(payload.embeds[0].toJSON().title).toBe("FWA Readiness (1)");
      expect(String(payload.embeds[0].toJSON().description ?? "")).not.toContain("**FWA Readiness**");
      expect(String(payload.embeds[0].toJSON().description ?? "")).toContain("Alpha Clan");
      expect(payload.components[0].toJSON().components[0].custom_id).toBe(
        SYNC_TIME_FWA_CLAN_LIST_REFRESH_BUTTON_CUSTOM_ID,
      );
      expect(payload.components[0].toJSON().components[0].label).toBe("Refresh");
      expect(prismaMock.trackedMessage.updateMany).toHaveBeenCalledTimes(2);
      const claimArg = prismaMock.trackedMessage.updateMany.mock.calls[0]?.[0] as any;
      expect(claimArg.where).toEqual({
        messageId: "sync-message-1",
        updatedAt: new Date("2026-06-10T12:00:00.000Z"),
      });
      expect(claimArg.data.metadata).toMatchObject({
        syncTimeIso: "2026-06-10T12:00:00.000Z",
        syncEpochSeconds: 1749556800,
        roleId: "123456789012345678",
        fwaClanListEnabled: true,
        fwaClanListRefreshExpiresAtIso: "2026-06-10T12:00:00.000Z",
        fwaClanListLastRefreshedAtIso: "2026-06-10T11:30:00.000Z",
        fwaClanListRefreshLockToken: expect.any(String),
        fwaClanListRefreshInProgressAtIso: "2026-06-10T11:30:00.000Z",
        fwaClanListRefreshInProgressByUserId: "user-1",
      });
      const releaseArg = prismaMock.trackedMessage.updateMany.mock.calls[1]?.[0] as any;
      expect(releaseArg.where).toMatchObject({
        messageId: "sync-message-1",
        metadata: {
          path: ["fwaClanListRefreshLockToken"],
          equals: claimArg.data.metadata.fwaClanListRefreshLockToken,
        },
      });
      expect(releaseArg.data.metadata).toMatchObject({
        syncTimeIso: "2026-06-10T12:00:00.000Z",
        syncEpochSeconds: 1749556800,
        roleId: "123456789012345678",
        fwaClanListEnabled: true,
        fwaClanListRefreshExpiresAtIso: "2026-06-10T12:00:00.000Z",
        fwaClanListLastRefreshedAtIso: "2026-06-10T11:30:05.000Z",
        fwaClanListLastSuccessfulRefreshAtIso: "2026-06-10T11:30:05.000Z",
      });
      expect(Array.isArray(claimArg.data.metadata.clans)).toBe(true);
      expect(claimArg.data.metadata.clans).toHaveLength(1);
      expect(interaction.reply).not.toHaveBeenCalled();
      expect(interaction.followUp).not.toHaveBeenCalled();
      syncAllSpy.mockRestore();
      refreshCurrentSpy.mockRestore();
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects refreshes at or after the sync time", async () => {
    prismaMock.trackedMessage.findUnique.mockResolvedValueOnce({
      id: "tracked-1",
      guildId: "guild-1",
      channelId: "channel-1",
      messageId: "sync-message-1",
      featureType: TRACKED_MESSAGE_FEATURE_TYPE.SYNC_TIME_POST,
      status: TRACKED_MESSAGE_STATUS.ACTIVE,
      referenceId: null,
      clanTag: null,
      remindAt: null,
      expiresAt: new Date("2026-06-10T13:00:00.000Z"),
      metadata: {
        ...makeBaseMetadata(),
        fwaClanListEnabled: true,
        fwaClanListRefreshExpiresAtIso: "2026-06-09T12:00:00.000Z",
        fwaClanListLastRefreshedAtIso: "2026-06-10T12:00:00.000Z",
      },
      claims: [],
    });

    const interaction = makeButtonInteraction();

    await handleSyncTimeFwaClanListRefreshButton(interaction as any);

    expect(interaction.reply).toHaveBeenCalledWith(
      expect.objectContaining({
        ephemeral: true,
        content: "The FWA clan-list refresh window has expired.",
      }),
    );
    expect(interaction.deferUpdate).not.toHaveBeenCalled();
    expect(interaction.message.edit).toHaveBeenCalledTimes(1);
    const closedPayload = interaction.message.edit.mock.calls[0]?.[0] as any;
    expect(closedPayload.components[0].toJSON().components[0].label).toBe("Refresh closed");
    expect(closedPayload.components[0].toJSON().components[0].disabled).toBe(true);
    expect(prismaMock.trackedMessage.update).not.toHaveBeenCalled();
  });

  it("renders identical readiness rows for sync-time and standalone readiness posts with the same source data", async () => {
    mockReadinessState();

    const syncTimePayload = await buildSyncTimeFwaClanListMessagePayload({
      guildId: "guild-1",
      baseMetadata: makeBaseMetadata(),
      now: new Date("2026-06-10T12:00:00.000Z"),
    });

    mockReadinessState();

    const readinessPayload = await buildSyncReadinessMessagePayload({
      guildId: "guild-1",
      baseMetadata: {
        readinessEnabled: true,
        createdAtIso: "2026-06-10T12:00:00.000Z",
      },
      now: new Date("2026-06-10T12:00:00.000Z"),
    });

    expect(syncTimePayload.embeds[0].toJSON().description).toBe(
      readinessPayload.embeds[0].toJSON().description,
    );
    expect(syncTimePayload.embeds[0].toJSON().title).toBe(
      readinessPayload.embeds[0].toJSON().title,
    );
  });

  it("limits Battle Day readiness to the authorized guild cohort, even if a source returns another clan", async () => {
    mockReadinessState();
    prismaMock.trackedClan.findMany.mockResolvedValueOnce([
      { tag: "#2QG2C08UP", name: "Alpha Clan", shortName: "AC" },
      { tag: "#PYPY", name: "Other Guild Clan", shortName: "OG" },
    ]);
    const payload = await buildSyncReadinessMessagePayload({
      guildId: "guild-1",
      clanTags: ["2QG2C08UP"],
      baseMetadata: { readinessEnabled: true, createdAtIso: "2026-06-10T12:00:00.000Z" },
      now: new Date("2026-06-10T12:01:00.000Z"),
    });
    expect(prismaMock.trackedClan.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { tag: { in: ["#2QG2C08UP", "2QG2C08UP"] } },
    }));
    const embed = payload.embeds[0].toJSON();
    expect(embed.description).toContain("Alpha Clan");
    expect(embed.description).not.toContain("Other Guild Clan");
    expect(embed.description).toContain("✅ Ready · ⚠️ Review · 🆘 Adjust");
    expect(embed.description).not.toContain("<t:");
  });

  it("does not refresh an archived Battle Day dashboard when an old button is clicked", async () => {
    prismaMock.trackedMessage.findUnique.mockResolvedValueOnce({
      id: "dashboard-1", guildId: "guild-1", channelId: "channel-1", messageId: "sync-message-1",
      featureType: "FWA_BATTLE_DAY_DASHBOARD", status: "REPLACED", referenceId: "cycle-8",
      metadata: { readinessEnabled: true, createdAtIso: "2026-06-10T12:00:00.000Z" },
    });
    const interaction = makeButtonInteraction();
    await handleSyncTimeFwaClanListRefreshButton(interaction as any);
    expect(interaction.reply).toHaveBeenCalledWith(expect.objectContaining({ ephemeral: true }));
    expect(interaction.message.edit).not.toHaveBeenCalled();
    expect(prismaMock.trackedMessage.updateMany).not.toHaveBeenCalled();
  });

  it("keeps the status button on a Battle Day dashboard through a manual refresh and a failure", async () => {
    const dashboard = {
      id: "dashboard-1", guildId: "guild-1", channelId: "channel-1", messageId: "sync-message-1",
      updatedAt: new Date("2026-06-10T12:00:00.000Z"),
      featureType: "FWA_BATTLE_DAY_DASHBOARD", status: "ACTIVE", referenceId: "cycle-8",
      metadata: {
        readinessEnabled: true, createdAtIso: "2026-06-10T12:00:00.000Z",
        openingCycleId: "cycle-8", openingSyncNumber: 8, openedAtIso: "2026-06-10T12:00:00.000Z",
        clans: [{ clanTag: "#2QG2C08UP", emojiInline: "<:rr:111>", emojiId: "111", emojiName: "rr" }],
      },
    };
    mockReadinessState();
    vi.spyOn(FwaClanMembersSyncService.prototype, "syncAllTrackedClans")
      .mockResolvedValue({ clanCount: 1, rowCount: 1, changedRowCount: 1, failedClans: [] });
    vi.spyOn(FwaClanMembersSyncService.prototype, "refreshCurrentClanMembersForClanTags")
      .mockResolvedValue({ clanCount: 1, rowCount: 1, changedRowCount: 1, failedClans: [] });
    prismaMock.trackedMessage.findUnique.mockResolvedValue(dashboard);
    prismaMock.trackedMessage.updateMany.mockResolvedValue({ count: 1 });
    const ids = (call: any) => call.components.flatMap((row: any) =>
      row.toJSON().components.map((part: any) => part.custom_id));

    const interaction = makeButtonInteraction();
    await handleSyncTimeFwaClanListRefreshButton(interaction as any);
    for (const [call] of interaction.message.edit.mock.calls) {
      expect(ids(call)).toContain("fwa-dashboard-status");
    }

    const failing = makeButtonInteraction();
    failing.message.edit.mockRejectedValueOnce(new Error("edit refused"));
    await handleSyncTimeFwaClanListRefreshButton(failing as any);
    expect(ids(failing.message.edit.mock.calls.at(-1)![0])).toContain("fwa-dashboard-status");
    prismaMock.trackedMessage.findUnique.mockReset();
  });

  it("keeps manual standalone readiness refreshable when no expiry is recorded", async () => {
    mockReadinessState();

    const payload = await buildSyncReadinessMessagePayload({
      guildId: "guild-1",
      baseMetadata: {
        readinessEnabled: true,
        createdAtIso: "2026-06-10T12:00:00.000Z",
      },
      now: new Date("2026-06-10T12:01:00.000Z"),
    });

    const button = payload.components[0]?.toJSON().components[0] as any;
    expect(button.label).toBe("Refresh");
    expect(button.disabled).toBe(false);
  });

  it("lets standalone readiness refresh clicks proceed when no expiry is recorded", async () => {
    mockReadinessState();
    const syncAllSpy = vi
      .spyOn(FwaClanMembersSyncService.prototype, "syncAllTrackedClans")
      .mockResolvedValue({
        clanCount: 1,
        rowCount: 1,
        changedRowCount: 1,
        failedClans: [],
      });
    const refreshCurrentSpy = vi
      .spyOn(FwaClanMembersSyncService.prototype, "refreshCurrentClanMembersForClanTags")
      .mockResolvedValue({
        clanCount: 1,
        rowCount: 1,
        changedRowCount: 1,
        failedClans: [],
      });
    prismaMock.trackedMessage.findUnique.mockResolvedValueOnce({
      id: "tracked-standalone-1",
      guildId: "guild-1",
      channelId: "channel-1",
      messageId: "sync-message-1",
      updatedAt: new Date("2026-06-10T12:00:00.000Z"),
      featureType: TRACKED_MESSAGE_FEATURE_TYPE.SYNC_TIME_POST,
      status: TRACKED_MESSAGE_STATUS.COMPLETED,
      referenceId: null,
      clanTag: null,
      remindAt: null,
      expiresAt: null,
      metadata: {
        readinessEnabled: true,
        createdAtIso: "2026-06-10T12:00:00.000Z",
      },
      claims: [],
    });

    const interaction = makeButtonInteraction();

    await handleSyncTimeFwaClanListRefreshButton(interaction as any);

    expect(interaction.deferUpdate).toHaveBeenCalledTimes(1);
    expect(interaction.reply).not.toHaveBeenCalledWith(
      expect.objectContaining({
        content: "The FWA clan-list refresh window has expired.",
      }),
    );
    expect(interaction.message.edit).toHaveBeenCalledTimes(2);
    const payload = interaction.message.edit.mock.calls[1]?.[0] as any;
    expect(payload.components[0].toJSON().components[0].label).toBe("Refresh");
    expect(payload.components[0].toJSON().components[0].disabled).toBe(false);
    expect(syncAllSpy).toHaveBeenCalledWith({ force: true });
    expect(refreshCurrentSpy).toHaveBeenCalledWith(["#2QG2C08UP"]);
    syncAllSpy.mockRestore();
    refreshCurrentSpy.mockRestore();
  });

  it("closes the standalone readiness refresh button once its expiry passes", async () => {
    mockReadinessState();

    const payload = await buildSyncReadinessMessagePayload({
      guildId: "guild-1",
      baseMetadata: {
        readinessEnabled: true,
        createdAtIso: "2026-06-10T12:00:00.000Z",
        refreshExpiresAtIso: "2026-06-10T12:00:00.000Z",
      },
      now: new Date("2026-06-10T12:01:00.000Z"),
    });

    const button = payload.components[0]?.toJSON().components[0] as any;
    expect(button.label).toBe("Refresh closed");
    expect(button.disabled).toBe(true);
  });
});
