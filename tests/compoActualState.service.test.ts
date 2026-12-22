import { beforeEach, describe, expect, it, vi } from "vitest";
import { GoogleSheetsService } from "../src/services/GoogleSheetsService";
import { FwaClanMembersSyncService } from "../src/services/fwa-feeds/FwaClanMembersSyncService";
import { CompoPlaceService } from "../src/services/CompoPlaceService";
import { CompoReplacementService } from "../src/services/CompoReplacementService";
import { CompoFillService } from "../src/services/CompoFillService";
import { InactiveWarService } from "../src/services/InactiveWarService";
import { CompoOperationalReferenceService } from "../src/services/CompoOperationalReferenceService";
import { ladderReference } from "./helpers/compoPlacementFixture";
import { installLegacyHeatMapRefBucketTargetMock } from "./heatMapRefTestHelpers";

const prismaMock = vi.hoisted(() => ({
  trackedClan: {
    findMany: vi.fn(),
  },
  fwaClanCatalog: {
    findFirst: vi.fn(),
  },
  fwaClanMemberCurrent: {
    deleteMany: vi.fn(),
    findMany: vi.fn(),
    upsert: vi.fn(),
  },
  fwaPlayerCatalog: {
    findMany: vi.fn(),
    upsert: vi.fn(),
  },
  playerCurrent: {
    findMany: vi.fn(),
  },
  fwaTrackedClanWarRosterMemberCurrent: {
    findMany: vi.fn(),
  },
  heatMapRef: {
    findMany: vi.fn(),
  },
  heatMapRefBucketTarget: {
    findMany: vi.fn(),
  },
  fwaFeedSyncState: {
    findUnique: vi.fn(),
    findMany: vi.fn(),
    upsert: vi.fn(),
  },
  playerLink: {
    findMany: vi.fn(),
    updateMany: vi.fn(),
  },
  playerActivity: {
    findMany: vi.fn(),
  },
  fillerAccount: {
    findMany: vi.fn(),
  },
  externalPlayerWeightCurrent: {
    findMany: vi.fn(),
  },
  $transaction: vi.fn(),
  $executeRaw: vi.fn(),
  weightInputDeferment: {
    findMany: vi.fn(),
  },
  $queryRaw: vi.fn(),
  nativeHeatMapReferenceHead: undefined as unknown,
}));

vi.mock("../src/prisma", () => ({
  prisma: prismaMock,
}));

import {
  CompoActualStateService,
  buildActualStateRowForTest,
  loadCompoActualStateContext,
  readExternalClanCurrentComposition,
  readTrackedClanCurrentComposition,
} from "../src/services/CompoActualStateService";
import { COMPO_ACTUAL_STATE_HEALTHY_DEVIATION_THRESHOLD } from "../src/helper/compoActualStateView";
import { projectCompoActualStateView } from "../src/helper/compoActualStateView";
import { buildDeferScopeKey } from "../src/services/WeightInputDefermentService";
import { normalizeClashTagInput } from "../src/helper/clashTag";
import { computeHeatMapRefContentHash } from "../src/helper/heatMapRefRebuild";
import { HEAT_MAP_REF_SEED_ROWS } from "../src/services/HeatMapRefSeedData";
import {
  computeClanMembersSnapshotHash,
  toPersistedClanMembersSnapshotRow,
} from "../src/services/fwa-feeds/clanMembersSnapshot";
import { NativeHeatMapReferencePublicationService } from "../src/services/NativeHeatMapReferencePublicationService";

function makeTrackedClan(tag: string, name: string) {
  return {
    tag,
    name,
  };
}

function makeHeatMapRef(input?: Partial<{
  weightMinInclusive: number;
  weightMaxInclusive: number;
  th18Count: number;
  th17Count: number;
  th16Count: number;
  th15Count: number;
  th14Count: number;
  th13Count: number;
  th12Count: number;
  th11Count: number;
  th10OrLowerCount: number;
}>) {
  return {
    weightMinInclusive: input?.weightMinInclusive ?? 0,
    weightMaxInclusive: input?.weightMaxInclusive ?? 9_999_999,
    th18Count: input?.th18Count ?? 0,
    th17Count: input?.th17Count ?? 0,
    th16Count: input?.th16Count ?? 0,
    th15Count: input?.th15Count ?? 0,
    th14Count: input?.th14Count ?? 0,
    th13Count: input?.th13Count ?? 0,
    th12Count: input?.th12Count ?? 0,
    th11Count: input?.th11Count ?? 0,
    th10OrLowerCount: input?.th10OrLowerCount ?? 0,
    sourceVersion: "test",
    refreshedAt: new Date("2026-04-11T01:00:00.000Z"),
  };
}

function makeContinuousHeatMapRefs(): ReturnType<typeof makeHeatMapRef>[] {
  return Array.from({ length: 14 }, (_, index) =>
    makeHeatMapRef({
      weightMinInclusive: index * 100_000,
      weightMaxInclusive: index * 100_000 + 99_999,
      th18Count: index === 1 ? 1 : 0,
    }),
  );
}

function makeMember(input: {
  clanTag: string;
  playerTag: string;
  weight: number;
  sourceSyncedAt?: Date;
}) {
  return {
    clanTag: input.clanTag,
    playerTag: input.playerTag,
    weight: input.weight,
    sourceSyncedAt:
      input.sourceSyncedAt ?? new Date("2026-04-11T01:30:00.000Z"),
  };
}

function hashCurrentRows(rows: Array<Record<string, unknown>>): string {
  return computeClanMembersSnapshotHash(
    rows.map((row) => toPersistedClanMembersSnapshotRow({
      clanTag: String(row.clanTag),
      playerTag: String(row.playerTag),
      ...row,
    })),
  );
}

function makeCatalog(input: { playerTag: string; latestKnownWeight: number | null }) {
  return {
    playerTag: input.playerTag,
    latestKnownWeight: input.latestKnownWeight,
  };
}

function makePlayerCurrent(input: { playerTag: string; currentWeight: number | null }) {
  return {
    playerTag: input.playerTag,
    currentWeight: input.currentWeight,
  };
}

function makeValidPlayerTag(index: number) {
  const alphabet = "PYLQGRJCUV0289";
  let value = index;
  let encoded = "";
  do {
    encoded = alphabet[value % alphabet.length] + encoded;
    value = Math.floor(value / alphabet.length);
  } while (value > 0);
  return `#PPPP${encoded}`;
}

function makeWarFallback(input: {
  clanTag: string;
  playerTag: string;
  effectiveWeight: number;
  updatedAt?: Date;
}) {
  return {
    clanTag: input.clanTag,
    playerTag: input.playerTag,
    effectiveWeight: input.effectiveWeight,
    updatedAt: input.updatedAt ?? new Date("2026-04-11T01:35:00.000Z"),
  };
}

function makeOpenDeferment(input: {
  scopeKey: string;
  playerTag: string;
  deferredWeight: number;
  createdAt?: Date;
}) {
  return {
    scopeKey: input.scopeKey,
    playerTag: input.playerTag,
    deferredWeight: input.deferredWeight,
    createdAt: input.createdAt ?? new Date("2026-04-11T01:40:00.000Z"),
  };
}

const withoutOverview = (lines: string[]) => lines.filter((line, index) => index === 0 || !/^(\*\*Overview\*\*|⚠ \d+ clans? without proven roster|Weights come from|• \*\*)/.test(line));

describe("CompoActualStateService", () => {
  it("generates valid unique Clash tags for the test index range", () => {
    const tags = Array.from({ length: 50 }, (_, index) => makeValidPlayerTag(index));
    const normalizedTags = tags.map((tag) => normalizeClashTagInput(tag));

    expect(new Set(tags).size).toBe(50);
    expect(new Set(normalizedTags).size).toBe(50);
    for (const tag of tags) {
      expect(tag).toMatch(/^#[PYLQGRJCUV0289]{4,15}$/);
      expect(normalizeClashTagInput(tag)).toBe(tag);
    }
  });

  beforeEach(() => {
    vi.restoreAllMocks();
    prismaMock.trackedClan.findMany.mockReset();
    prismaMock.fwaClanCatalog.findFirst.mockReset();
    prismaMock.fwaClanMemberCurrent.findMany.mockReset();
    prismaMock.fwaClanMemberCurrent.deleteMany.mockReset();
    prismaMock.fwaClanMemberCurrent.upsert.mockReset();
    prismaMock.fwaPlayerCatalog.findMany.mockReset();
    prismaMock.fwaPlayerCatalog.upsert.mockReset();
    prismaMock.playerCurrent.findMany.mockReset();
    prismaMock.fwaTrackedClanWarRosterMemberCurrent.findMany.mockReset();
    prismaMock.heatMapRef.findMany.mockReset();
    prismaMock.heatMapRefBucketTarget.findMany.mockReset();
    prismaMock.fwaFeedSyncState.findMany.mockReset();
    prismaMock.fwaFeedSyncState.findUnique.mockReset();
    prismaMock.fwaFeedSyncState.upsert.mockReset();
    prismaMock.playerLink.findMany.mockReset();
    prismaMock.playerLink.updateMany.mockReset();
    prismaMock.playerActivity.findMany.mockReset();
    prismaMock.fillerAccount.findMany.mockReset();
    prismaMock.externalPlayerWeightCurrent.findMany.mockReset();
    prismaMock.$transaction.mockReset();
    prismaMock.$executeRaw.mockReset();
    prismaMock.weightInputDeferment.findMany.mockReset();
    installLegacyHeatMapRefBucketTargetMock(prismaMock);
    prismaMock.$queryRaw.mockReset();
    prismaMock.nativeHeatMapReferenceHead = undefined;
    prismaMock.fwaPlayerCatalog.findMany.mockResolvedValue([]);
    prismaMock.playerCurrent.findMany.mockResolvedValue([]);
    prismaMock.weightInputDeferment.findMany.mockResolvedValue([]);
    prismaMock.fwaFeedSyncState.findMany.mockResolvedValue([]);
    prismaMock.fwaFeedSyncState.findUnique.mockResolvedValue(null);
    prismaMock.playerLink.findMany.mockResolvedValue([]);
    prismaMock.playerActivity.findMany.mockResolvedValue([]);
    prismaMock.fillerAccount.findMany.mockResolvedValue([]);
    prismaMock.externalPlayerWeightCurrent.findMany.mockResolvedValue([]);
    prismaMock.$transaction.mockImplementation(async (callback: (tx: typeof prismaMock) => Promise<unknown>) => callback(prismaMock));
    prismaMock.$executeRaw.mockResolvedValue(0);
    prismaMock.$queryRaw.mockImplementation(async () => {
      const last = prismaMock.heatMapRef.findMany.mock.results.at(-1);
      const refs = last?.type === "return" ? await last.value : [];
      return [{ value: JSON.stringify({
        version: 1,
        status: "validated",
        blockReasonCode: null,
        reason: null,
        validatedAtIso: "2026-04-12T00:00:00.000Z",
        updatedAtIso: "2026-04-12T00:00:00.000Z",
        contentHash: computeHeatMapRefContentHash(refs as never),
      }) }];
    });
  });

  it("round-trips FWA then CoC persistence into authoritative ACTUAL placement, replacement, and fill context", async () => {
    const persistedRows: any[] = [];
    const syncState: any = {
      scopeKey: "#AAA111",
      lastAttemptAt: null,
      lastSuccessAt: null,
      lastStatus: "IDLE",
      lastRowCount: null,
      lastChangedRowCount: null,
      lastContentHash: null,
      nextEligibleAt: null,
    };
    const now = new Date(Date.now() - 5_000);
    const ref = makeHeatMapRef({ th15Count: 1 });
    prismaMock.trackedClan.findMany.mockResolvedValue([{
      tag: "#AAA111",
      name: "Alpha Clan",
      shortName: "AC",
      clanBadge: null,
    }]);
    prismaMock.heatMapRef.findMany.mockResolvedValue([ref]);
    prismaMock.fwaClanMemberCurrent.findMany.mockImplementation(async () => [...persistedRows]);
    prismaMock.fwaFeedSyncState.findMany.mockImplementation(async () => [syncState]);
    prismaMock.fwaFeedSyncState.findUnique.mockImplementation(async () => syncState);
    const applyStateUpsert = (args: any) => {
      Object.assign(syncState, args.update ?? args.create ?? {});
      return undefined;
    };
    prismaMock.fwaFeedSyncState.upsert.mockImplementation(applyStateUpsert);
    prismaMock.fwaClanMemberCurrent.deleteMany.mockImplementation(async (args: any) => {
      const before = persistedRows.length;
      const notIn = args.where.playerTag?.notIn as string[] | undefined;
      if (notIn) {
        for (let index = persistedRows.length - 1; index >= 0; index -= 1) {
          if (!notIn.includes(persistedRows[index]?.playerTag)) persistedRows.splice(index, 1);
        }
      } else {
        persistedRows.splice(0, persistedRows.length);
      }
      return { count: before - persistedRows.length };
    });
    prismaMock.fwaClanMemberCurrent.upsert.mockImplementation(async (args: any) => {
      const playerTag = args.where.clanTag_playerTag.playerTag;
      const existing = persistedRows.find((row) => row.playerTag === playerTag);
      if (existing) Object.assign(existing, args.update);
      else persistedRows.push({ ...args.create });
      return {};
    });
    prismaMock.fwaPlayerCatalog.upsert.mockResolvedValue({});
    prismaMock.playerLink.findMany.mockResolvedValue([]);
    prismaMock.playerActivity.findMany.mockResolvedValue([]);
    prismaMock.fwaTrackedClanWarRosterMemberCurrent.findMany.mockResolvedValue([]);
    vi.spyOn(InactiveWarService.prototype, "listInactiveWarPlayers").mockResolvedValue({ results: [] } as any);

    const fwaRows = [{
      clanTag: "#AAA111",
      playerTag: "#PYLQ0289",
      playerName: "FWA Name",
      role: "member",
      level: 10,
      donated: 1,
      received: 2,
      rank: 1,
      trophies: 1000,
      league: "Gold",
      townHall: 14,
      weight: 145000,
      inWar: true,
    }];
    const fwaService = new FwaClanMembersSyncService({
      fetchClanMembers: vi.fn().mockResolvedValue(fwaRows),
    } as any);
    const fwaResult = await fwaService.syncTrackedClan("#AAA111", { force: true, now });
    expect(fwaResult.status).toBe("SUCCESS");

    const cocResult = await fwaService.refreshCurrentClanMembersForClanTags(["#AAA111"], {
      now: new Date(Date.now() - 3_000),
      cocService: {
        getClan: vi.fn().mockResolvedValue({
          tag: "#AAA111",
          memberListPresent: true,
          declaredMemberCountPresent: false,
          declaredMemberCountValid: true,
          declaredMemberCount: null,
          members: [{
            tag: "#PYLQ0289",
            name: "CoC Name",
            role: "member",
            expLevel: 10,
            donations: 3,
            donationsReceived: 4,
            clanRank: 1,
            trophies: 1100,
            league: { name: "Gold" },
            townHallLevel: 15,
          }],
        }),
      } as any,
    });
    expect(cocResult.failedClans).toEqual([]);
    expect(syncState).toMatchObject({ lastStatus: "SUCCESS", lastSuccessAt: expect.any(Date) });
    expect(persistedRows[0]).toMatchObject({
      playerName: "CoC Name",
      weight: 145000,
      inWar: true,
    });
    expect(syncState.lastContentHash).toBe(hashCurrentRows(persistedRows));

    const context = await loadCompoActualStateContext("guild-1");
    expect(context.clans[0]?.base).toMatchObject({
      rosterCoverage: "complete",
      memberCount: 1,
      memberCountEvidence: "observed",
    });
    expect(context.clans[0]?.members[0]).toMatchObject({
      playerName: "CoC Name",
      resolvedWeight: 145000,
      resolvedWeightSource: "member",
    });

    vi.spyOn(CompoOperationalReferenceService.prototype, "load").mockResolvedValue(ladderReference());
    const placement = await new CompoPlaceService().readPlace(145000, "TH15", "guild-1");
    expect(placement.vacancyCount).toBe(1);
    expect(placement.eligibleClanTags).toEqual(["#AAA111"]);
    const [shortlist, ...details] = placement.embeds.map((embed) => embed.toJSON());
    expect(shortlist?.fields).toEqual([
      expect.objectContaining({
        name: "Recommended · Vacancies 1",
        value: expect.stringContaining("49 open · TH15 compo -9"),
      }),
    ]);
    expect(JSON.stringify([shortlist, ...details])).not.toMatch(/CWL|returners/i);
    expect(details.flatMap((page) => page.fields ?? [])).toContainEqual(
      expect.objectContaining({ name: "Composition · most under target first", value: expect.stringContaining("compo -9") }),
    );

    const replacement = await new CompoReplacementService().resolveReplacementCandidates({
      guildId: "guild-1",
      weight: 145000,
      bucket: "TH15",
      context,
    });
    // An incomplete clan is offered through its open slots, never through replacing a member.
    expect(replacement.evaluation.vacancyClanTags).toEqual(["#AAA111"]);
    expect(replacement.evaluation.eligibleClanTags).toEqual([]);
    expect(replacement.evaluation.status).not.toBe("unavailable");
    expect(replacement.candidates).toEqual([]);

    const fill = await new CompoFillService().readFill("guild-1");
    expect(fill.trackedClanTags).toEqual(["#AAA111"]);
    expect(fill.content).not.toContain("Reference validation is unavailable");
  });

  it.each([
    {
      name: "missing",
      state: [],
      expectedCoverage: "unavailable",
    },
    {
      name: "partial row count",
      state: [{ lastRowCount: null, lastStatus: "SUCCESS" }],
      expectedCoverage: "partial",
    },
    {
      name: "contradictory row count",
      state: [{ lastRowCount: 99, lastStatus: "SUCCESS" }],
      expectedCoverage: "contradictory",
    },
    {
      name: "stale success",
      state: [{ lastRowCount: 1, lastStatus: "SUCCESS", lastSuccessAt: new Date("2026-01-01T00:00:00.000Z") }],
      expectedCoverage: "stale",
    },
  ])("fails closed for $name CLAN_MEMBERS evidence", async ({ state, expectedCoverage }) => {
    prismaMock.trackedClan.findMany.mockResolvedValue([
      makeTrackedClan("#AAA111", "Alpha Clan-actual"),
    ]);
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([
      makeMember({ clanTag: "#AAA111", playerTag: "#P000002", weight: 145000 }),
    ]);
    prismaMock.fwaTrackedClanWarRosterMemberCurrent.findMany.mockResolvedValue([]);
    prismaMock.heatMapRef.findMany.mockResolvedValue([makeHeatMapRef({
      weightMinInclusive: 0,
      weightMaxInclusive: 1_000_000,
    })]);
    const now = new Date();
    prismaMock.fwaFeedSyncState.findMany.mockResolvedValue(state.map((row) => ({
      scopeKey: "#AAA111",
      lastAttemptAt: (row as { lastSuccessAt?: Date }).lastSuccessAt ?? now,
      lastSuccessAt: (row as { lastSuccessAt?: Date }).lastSuccessAt ?? now,
      lastStatus: row.lastStatus,
      lastRowCount: row.lastRowCount,
      lastChangedRowCount: 1,
      lastContentHash:
        row.lastRowCount === 1
          ? hashCurrentRows([makeMember({ clanTag: "#AAA111", playerTag: "#P000002", weight: 145000 })])
          : null,
    })));

    const context = await loadCompoActualStateContext("guild-1");
    expect(context.clans[0]?.base.rosterCoverage).toBe(expectedCoverage);
    expect(context.clans[0]?.base.memberCountEvidence).toBe("unknown");

    // The state overview must not turn that unproven roster into members or vacancies.
    const actualState = await new CompoActualStateService().readState("guild-1", { view: "raw" });
    const overview = actualState.contentLines.join("\n");
    expect(overview).toContain("members ? · open slots ? (no clan has proven roster evidence)");
    expect(overview).toContain("weights ? · unresolved weights ?");
    expect(overview).toContain("1 clan without proven roster evidence is excluded from member, vacancy and weight totals");
    expect(overview).toContain(`?/50 (roster ${expectedCoverage};`);
    expect(overview).toContain("partial known weight");
    expect(overview).not.toMatch(/\d+ open\)|\b0 (members|open slots)/);
  });

  it("reports a resolved war fallback as a fallback, not an unknown weight, on a proven roster", async () => {
    const members = [
      makeMember({ clanTag: "#AAA111", playerTag: "#P000002", weight: 145000 }),
      makeMember({ clanTag: "#AAA111", playerTag: "#P000008", weight: 0 }), // war fallback
      makeMember({ clanTag: "#AAA111", playerTag: "#P000009", weight: 0 }), // PlayerCurrent fallback
      makeMember({ clanTag: "#AAA111", playerTag: "#P000020", weight: 0 }), // no weight anywhere
    ];
    prismaMock.trackedClan.findMany.mockResolvedValue([makeTrackedClan("#AAA111", "Alpha Clan-actual")]);
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue(members);
    prismaMock.fwaTrackedClanWarRosterMemberCurrent.findMany.mockResolvedValue([
      makeWarFallback({ clanTag: "#AAA111", playerTag: "#P000008", effectiveWeight: 166000 }),
    ]);
    prismaMock.playerCurrent.findMany.mockResolvedValue([
      makePlayerCurrent({ playerTag: "#P000009", currentWeight: 177000 }),
    ]);
    prismaMock.heatMapRef.findMany.mockResolvedValue([makeHeatMapRef({ weightMinInclusive: 0, weightMaxInclusive: 2_000_000 })]);
    const now = new Date();
    prismaMock.fwaFeedSyncState.findMany.mockResolvedValue([{
      scopeKey: "#AAA111",
      lastAttemptAt: now,
      lastSuccessAt: new Date(now.getTime() - 60_000),
      lastStatus: "NOOP",
      lastRowCount: 4,
      lastChangedRowCount: 0,
      lastContentHash: hashCurrentRows(members),
    }]);

    const result = await new CompoActualStateService().readState("guild-1", { view: "raw" });
    const overview = result.contentLines.join("\n");

    expect(overview).toContain("4/50 (46 open)");
    expect(overview).toContain("1 unresolved weight");
    expect(overview).toContain("2 fallback weights (lower confidence)");
    expect(overview).toContain("known (incomplete)");
    // The detailed table's own Missing counter (unresolved + war fallback) is unchanged.
    expect(result.stateRows?.[1]?.[2]).toBe("2");
  });

  it("accepts a fresh current-row-count NOOP as authoritative roster coverage", async () => {
    prismaMock.trackedClan.findMany.mockResolvedValue([
      makeTrackedClan("#AAA111", "Alpha Clan-actual"),
    ]);
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([
      makeMember({ clanTag: "#AAA111", playerTag: "#P000002", weight: 145000 }),
    ]);
    prismaMock.fwaTrackedClanWarRosterMemberCurrent.findMany.mockResolvedValue([]);
    prismaMock.heatMapRef.findMany.mockResolvedValue([makeHeatMapRef({
      weightMinInclusive: 0,
      weightMaxInclusive: 1_000_000,
    })]);
    const now = new Date();
    prismaMock.fwaFeedSyncState.findMany.mockResolvedValue([{
      scopeKey: "#AAA111",
      lastAttemptAt: now,
      lastSuccessAt: new Date(now.getTime() - 60_000),
      lastStatus: "NOOP",
      lastRowCount: 1,
      lastChangedRowCount: 0,
      lastContentHash: hashCurrentRows([
        makeMember({ clanTag: "#AAA111", playerTag: "#P000002", weight: 145000 }),
      ]),
    }]);

    const context = await loadCompoActualStateContext("guild-1");
    expect(context.clans[0]?.base.rosterCoverage).toBe("complete");
    expect(context.clans[0]?.base.memberCountEvidence).toBe("observed");
    expect(context.clans[0]?.base.rosterEvidenceReason).toBe("sync_noop_current");
  });

  it("rejects future, non-authoritative, and same-cardinality snapshot evidence", async () => {
    const member = makeMember({ clanTag: "#AAA111", playerTag: "#P000002", weight: 145000 });
    prismaMock.trackedClan.findMany.mockResolvedValue([makeTrackedClan("#AAA111", "Alpha Clan")]);
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([member]);
    prismaMock.fwaTrackedClanWarRosterMemberCurrent.findMany.mockResolvedValue([]);
    prismaMock.heatMapRef.findMany.mockResolvedValue([makeHeatMapRef({ weightMinInclusive: 0, weightMaxInclusive: 1_000_000 })]);

    const hash = hashCurrentRows([member]);
    const futureTimestamp = new Date(Date.now() + 60_000);
    prismaMock.fwaFeedSyncState.findMany.mockResolvedValueOnce([{
      scopeKey: "#AAA111",
      lastAttemptAt: futureTimestamp,
      lastSuccessAt: futureTimestamp,
      lastStatus: "SUCCESS",
      lastRowCount: 1,
      lastChangedRowCount: 1,
      lastContentHash: hash,
    }]);
    const future = await loadCompoActualStateContext("guild-1");
    expect(future.clans[0]?.base.rosterCoverage).toBe("contradictory");

    prismaMock.fwaFeedSyncState.findMany.mockResolvedValueOnce([{
      scopeKey: "#AAA111",
      lastAttemptAt: new Date("2026-05-20T11:00:00.000Z"),
      lastSuccessAt: new Date("2026-05-20T10:00:00.000Z"),
      lastStatus: "SKIPPED",
      lastRowCount: 1,
      lastChangedRowCount: 0,
      lastContentHash: hash,
    }]);
    const skipped = await loadCompoActualStateContext("guild-1");
    expect(skipped.clans[0]?.base.rosterCoverage).toBe("unavailable");

    prismaMock.fwaFeedSyncState.findMany.mockResolvedValueOnce([{
      scopeKey: "#AAA111",
      lastAttemptAt: new Date("2026-05-20T11:00:00.000Z"),
      lastSuccessAt: new Date("2026-05-20T10:00:00.000Z"),
      lastStatus: "NOOP",
      lastRowCount: 1,
      lastChangedRowCount: 0,
      lastContentHash: "different-same-cardinality-snapshot",
    }]);
    const changed = await loadCompoActualStateContext("guild-1");
    expect(changed.clans[0]?.base.rosterCoverage).toBe("contradictory");
  });

  it("renders observed TH19 in ACTUAL state without target deltas", async () => {
    prismaMock.trackedClan.findMany.mockResolvedValue([
      makeTrackedClan("#AAA111", "Alpha Clan-actual"),
    ]);
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([
      makeMember({ clanTag: "#AAA111", playerTag: "#P000002", weight: 181000 }),
    ]);
    prismaMock.fwaTrackedClanWarRosterMemberCurrent.findMany.mockResolvedValue([]);
    prismaMock.heatMapRef.findMany.mockResolvedValue([
      makeHeatMapRef({ weightMinInclusive: 0, weightMaxInclusive: 1_000_000 }),
    ]);

    const result = await new CompoActualStateService().readState("guild-1", {
      view: "raw",
    });

    expect(result.stateRows?.[0]).toEqual([
      "Clan",
      "Resolved Total",
      "Missing",
      "DF",
      "Players",
      "TH19",
      "TH18",
      "TH17",
      "TH16",
      "TH15",
      "TH14",
      "<=TH13",
    ]);
    expect(result.stateRows?.[1]).toEqual([
      "Alpha Clan",
      "181,000",
      "0",
      "0",
      "1",
      "1",
      "0",
      "0",
      "0",
      "0",
      "0",
      "0",
    ]);
  });

  it("classifies a TH19 Town Hall by its resolved war-weight bucket", async () => {
    prismaMock.trackedClan.findMany.mockResolvedValue([
      makeTrackedClan("#AAA111", "Alpha Clan-actual"),
    ]);
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([
      makeMember({ clanTag: "#AAA111", playerTag: "#P000002", weight: 180000 }),
    ]);
    prismaMock.fwaTrackedClanWarRosterMemberCurrent.findMany.mockResolvedValue([]);
    prismaMock.heatMapRef.findMany.mockResolvedValue([
      makeHeatMapRef({ weightMinInclusive: 0, weightMaxInclusive: 1_000_000 }),
    ]);

    const result = await new CompoActualStateService().readState("guild-1", { view: "raw" });
    expect(result.stateRows?.[1]).toEqual([
      "Alpha Clan",
      "180,000",
      "0",
      "0",
      "1",
      "1",
      "0",
      "0",
      "0",
      "0",
      "0",
    ]);
  });

  it("preserves factual TH18 composition while withholding retained refs after an integrity block", async () => {
    prismaMock.trackedClan.findMany.mockResolvedValue([
      makeTrackedClan("#AAA111", "Alpha Clan-actual"),
    ]);
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([
      makeMember({ clanTag: "#AAA111", playerTag: "#P000002", weight: 175000 }),
    ]);
    prismaMock.fwaTrackedClanWarRosterMemberCurrent.findMany.mockResolvedValue([]);
    prismaMock.heatMapRef.findMany.mockResolvedValue([
      makeHeatMapRef({ weightMinInclusive: 0, weightMaxInclusive: 1_000_000, th18Count: 1 }),
    ]);
    prismaMock.$queryRaw.mockResolvedValue([
      {
        value: JSON.stringify({
          version: 1,
          status: "blocked",
          blockReasonCode: "th19_integrity",
          reason: "TH19 evidence",
          validatedAtIso: "2026-04-12T00:00:00.000Z",
          updatedAtIso: "2026-04-12T01:00:00.000Z",
          contentHash: null,
        }),
      },
    ]);

    const context = await loadCompoActualStateContext("guild-1");
    const result = await new CompoActualStateService().readState("guild-1", {
      view: "auto",
    });

    expect(context.referenceAvailability.status).toBe("retained_unverified");
    expect(context.clans[0]?.base.bucketCounts.TH18).toBe(1);
    expect(context.heatMapRefParents).toHaveLength(1);
    expect(context.heatMapRefs).toEqual([]);
    expect(result.stateRows?.[1]?.slice(-6)).toEqual(["?", "?", "?", "?", "?", "?"]);
    const content = result.contentLines.join(" ");
    expect(content).toContain("HeatMapRef parent bands are present");
    expect(content).toContain("retained historical data");
    expect(content).not.toContain("Missing HeatMapRef band for displayed ACTUAL totals");
    expect(result.imageNotice).toBe("TH comparisons unavailable - HeatMapRef validation blocked");
  });

  it("keeps Auto-Detect UNKNOWN for populated references when provenance is absent", async () => {
    prismaMock.trackedClan.findMany.mockResolvedValue([
      makeTrackedClan("#AAA111", "Alpha Clan-actual"),
    ]);
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([
      makeMember({ clanTag: "#AAA111", playerTag: "#P000002", weight: 175000 }),
    ]);
    prismaMock.fwaTrackedClanWarRosterMemberCurrent.findMany.mockResolvedValue([]);
    const parents = makeContinuousHeatMapRefs();
    prismaMock.heatMapRef.findMany.mockResolvedValue(parents);
    prismaMock.$queryRaw.mockResolvedValue([]);

    const context = await loadCompoActualStateContext("guild-1");
    const result = await new CompoActualStateService().readState("guild-1", {
      view: "auto",
    });

    expect(context.heatMapRefParents).toHaveLength(14);
    expect(context.heatMapRefs).toEqual([]);
    expect(context.referenceAvailability.status).toBe("unknown");
    expect(result.stateRows?.[1]?.slice(-6)).toEqual(["?", "?", "?", "?", "?", "?"]);
    expect(result.stateRows?.[1]?.[1]).toBe("175,000");
    const rawResult = await new CompoActualStateService().readState("guild-1", {
      view: "raw",
    });
    expect(rawResult.stateRows?.[1]?.[5]).toBe("1");
    const content = result.contentLines.join(" ");
    expect(content).toContain("HeatMapRef parent bands are present");
    expect(content).toContain("provenance is unavailable");
    expect(content).not.toContain("Missing HeatMapRef band for displayed ACTUAL totals");
    expect(result.imageNotice).toBe("TH comparisons unavailable - HeatMapRef not validated");
  });

  it("uses only the independently verified legacy baseline for informational historical comparisons", async () => {
    prismaMock.trackedClan.findMany.mockResolvedValue([
      makeTrackedClan("#AAA111", "Alpha Clan-actual"),
    ]);
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([
      makeMember({ clanTag: "#AAA111", playerTag: "#P000002", weight: 175000 }),
    ]);
    prismaMock.fwaTrackedClanWarRosterMemberCurrent.findMany.mockResolvedValue([]);
    prismaMock.heatMapRef.findMany.mockResolvedValue([...HEAT_MAP_REF_SEED_ROWS]);
    prismaMock.$queryRaw.mockResolvedValue([]);

    const context = await loadCompoActualStateContext("guild-1");
    const result = await new CompoActualStateService().readState("guild-1", {
      view: "auto",
    });

    expect(context.referenceAvailability.status).toBe("unknown");
    expect(context.historicalReferenceAvailability?.status).toBe("verified");
    expect(context.historicalReferenceAvailability?.sourceVersion).toBe("bootstrap-2026-08-21");
    expect(context.heatMapRefs).toEqual([]);
    expect(context.historicalHeatMapRefs).toHaveLength(14);
    expect(result.stateRows?.[1]?.slice(-6).every((value) => value !== "?")).toBe(true);
    const content = result.contentLines.join(" ");
    expect(content).toContain("verified historical legacy-v1 HeatMapRef baseline (informational only)");
    expect(content).toContain("comparisons are informational only");
    expect(content).toContain("Current-reference warning:");
    expect(result.imageNotice).toBe(
      "Historical legacy-v1 comparison is informational only; current reference validation unavailable",
    );
    const operationalComposition = await readTrackedClanCurrentComposition({
      guildId: "guild-1",
      trackedClan: makeTrackedClan("#AAA111", "Alpha Clan-actual"),
    });
    expect(operationalComposition?.selectedHeatMapRefAvailable).toBe(false);
  });

  it("does not show an unavailable-reference notice for validated supported references", async () => {
    prismaMock.trackedClan.findMany.mockResolvedValue([
      makeTrackedClan("#AAA111", "Alpha Clan-actual"),
    ]);
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([
      makeMember({ clanTag: "#AAA111", playerTag: "#P000002", weight: 175000 }),
    ]);
    prismaMock.fwaTrackedClanWarRosterMemberCurrent.findMany.mockResolvedValue([]);
    prismaMock.heatMapRef.findMany.mockResolvedValue([
      makeHeatMapRef({ weightMinInclusive: 0, weightMaxInclusive: 1_000_000 }),
    ]);

    const result = await new CompoActualStateService().readState("guild-1", {
      view: "auto",
    });

    expect(result.imageNotice).toBeNull();
    expect(result.contentLines.join(" ")).not.toContain("TH comparisons unavailable");
  });

  it("retains the missing-band message for a weight outside parent coverage", async () => {
    prismaMock.trackedClan.findMany.mockResolvedValue([
      makeTrackedClan("#AAA111", "Alpha Clan-actual"),
    ]);
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([
      makeMember({ clanTag: "#AAA111", playerTag: "#P000002", weight: 175000 }),
    ]);
    prismaMock.fwaTrackedClanWarRosterMemberCurrent.findMany.mockResolvedValue([]);
    prismaMock.heatMapRef.findMany.mockResolvedValue([
      makeHeatMapRef({ weightMinInclusive: 0, weightMaxInclusive: 100_000 }),
    ]);

    const result = await new CompoActualStateService().readState("guild-1", {
      view: "auto",
    });

    expect(result.contentLines.join(" ")).toContain(
      "Missing HeatMapRef band for displayed ACTUAL totals: Alpha Clan (175,000)",
    );
    expect(result.imageNotice).toBeNull();
  });

  it("explains clan-specific TH19 unavailability when references are validated", async () => {
    prismaMock.trackedClan.findMany.mockResolvedValue([
      makeTrackedClan("#AAA111", "Alpha Clan-actual"),
    ]);
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue(
      Array.from({ length: 50 }, (_, index) =>
        makeMember({
          clanTag: "#AAA111",
          playerTag: makeValidPlayerTag(index),
          weight: index === 0 ? 181000 : 175000,
        }),
      ),
    );
    prismaMock.fwaTrackedClanWarRosterMemberCurrent.findMany.mockResolvedValue([]);
    prismaMock.heatMapRef.findMany.mockResolvedValue([
      makeHeatMapRef({
        weightMinInclusive: 0,
        weightMaxInclusive: 10_000_000,
        th18Count: 49,
      }),
    ]);

    const result = await new CompoActualStateService().readState("guild-1", {
      view: "auto",
    });

    expect(result.stateRows?.[1]?.slice(-6)).toEqual(["?", "?", "?", "?", "?", "?"]);
    const rawResult = await new CompoActualStateService().readState("guild-1", {
      view: "raw",
    });
    expect(rawResult.stateRows?.[0]).toContain("TH19");
    expect(rawResult.stateRows?.[1]?.[5]).toBe("1");
    expect(result.contentLines.join(" ")).toContain(
      "TH19 comparison unavailable for: Alpha Clan (legacy HeatMapRef targets do not support observed TH19)",
    );
    expect(result.contentLines.join(" ")).not.toContain(
      "Missing HeatMapRef band for displayed ACTUAL totals",
    );
    expect(result.imageNotice).toBe(
      "TH comparisons unavailable - observed TH19 unsupported by legacy HeatMapRef",
    );
  });

  it("uses feed, catalog, player-current, deferred, and war fallbacks in order for ACTUAL state totals", async () => {
    prismaMock.trackedClan.findMany.mockResolvedValue([
      makeTrackedClan("#AAA111", "Alpha Clan-actual"),
    ]);
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([
      makeMember({ clanTag: "#AAA111", playerTag: "#P000002", weight: 145000 }),
      makeMember({ clanTag: "#AAA111", playerTag: "#P000008", weight: 0 }),
      makeMember({ clanTag: "#AAA111", playerTag: "#P000009", weight: 0 }),
      makeMember({ clanTag: "#AAA111", playerTag: "#P000020", weight: 0 }),
      makeMember({ clanTag: "#AAA111", playerTag: "#P000028", weight: 0 }),
      makeMember({ clanTag: "#AAA111", playerTag: "#P000088", weight: 0 }),
    ]);
    prismaMock.fwaPlayerCatalog.findMany.mockResolvedValue([
      makeCatalog({ playerTag: "#P000008", latestKnownWeight: 166000 }),
      makeCatalog({ playerTag: "#P000009", latestKnownWeight: 0 }),
      makeCatalog({ playerTag: "#P000020", latestKnownWeight: 0 }),
      makeCatalog({ playerTag: "#P000028", latestKnownWeight: 0 }),
      makeCatalog({ playerTag: "#P000088", latestKnownWeight: 0 }),
    ]);
    prismaMock.playerCurrent.findMany.mockResolvedValue([
      makePlayerCurrent({ playerTag: "#P000009", currentWeight: 177000 }),
      makePlayerCurrent({ playerTag: "#P000020", currentWeight: 0 }),
      makePlayerCurrent({ playerTag: "#P000028", currentWeight: 0 }),
      makePlayerCurrent({ playerTag: "#P000088", currentWeight: 0 }),
    ]);
    prismaMock.weightInputDeferment.findMany.mockResolvedValue([
      makeOpenDeferment({
        scopeKey: "guild:guild-1|clan:AAA111",
        playerTag: "#P000020",
        deferredWeight: 136000,
      }),
    ]);
    prismaMock.fwaTrackedClanWarRosterMemberCurrent.findMany.mockResolvedValue([
      makeWarFallback({
        clanTag: "#AAA111",
        playerTag: "#P000028",
        effectiveWeight: 174000,
      }),
    ]);
    prismaMock.heatMapRef.findMany.mockResolvedValue([
      makeHeatMapRef({
        weightMinInclusive: 0,
        weightMaxInclusive: 1_000_000,
        th18Count: 2,
        th17Count: 1,
        th15Count: 1,
        th14Count: 1,
      }),
    ]);

    const result = await new CompoActualStateService().readState("guild-1", {
      view: "raw",
    });

    expect(result.stateRows?.[0]).toEqual([
      "Clan",
      "Resolved Total",
      "Missing",
      "DF",
      "Players",
      "TH18",
      "TH17",
      "TH16",
      "TH15",
      "TH14",
      "<=TH13",
    ]);
    expect(result.stateRows?.[1]).toEqual([
      "Alpha Clan",
      "798,000",
      "2",
      "1",
      "6",
      "2",
      "1",
      "0",
      "1",
      "1",
      "0",
    ]);
    expect(withoutOverview(result.contentLines)).toHaveLength(2);
    expect(withoutOverview(result.contentLines)[0]).toContain("ACTUAL · View: **Raw Data** · refreshed");
    expect(withoutOverview(result.contentLines)[1]).toContain(
      "Columns: Total=resolved weight; Missing=unresolved/fallback",
    );
    expect(withoutOverview(result.contentLines)[1]).toContain("DF=deferred-weight count");
    expect(withoutOverview(result.contentLines)[1]).toContain("TH=resolved composition counts");
    // The factual overview follows the header and never replaces the detailed table rows.
    expect(result.contentLines[1]).toContain("**Overview** · 1 tracked clan");
    expect(result.contentLines[1]).toContain("roster observed");
    expect(result.contentLines.some((line) => line.startsWith("• **") && line.includes("roster observed"))).toBe(true);
    expect(result.stateRows?.length).toBe(2);
  });

  it("selects ACTUAL sources by explicit precedence and only counts war fallback rows as missing", async () => {
    prismaMock.trackedClan.findMany.mockResolvedValue([
      makeTrackedClan("#AAA111", "Alpha Clan-actual"),
    ]);
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([
      makeMember({ clanTag: "#AAA111", playerTag: "#P000002", weight: 145000 }),
      makeMember({ clanTag: "#AAA111", playerTag: "#P000008", weight: 0 }),
      makeMember({ clanTag: "#AAA111", playerTag: "#P000009", weight: 0 }),
      makeMember({ clanTag: "#AAA111", playerTag: "#P000020", weight: 0 }),
      makeMember({ clanTag: "#AAA111", playerTag: "#P000028", weight: 0 }),
      makeMember({ clanTag: "#AAA111", playerTag: "#P000088", weight: 0 }),
    ]);
    prismaMock.fwaPlayerCatalog.findMany.mockResolvedValue([
      makeCatalog({ playerTag: "#P000008", latestKnownWeight: 166000 }),
    ]);
    prismaMock.playerCurrent.findMany.mockResolvedValue([
      makePlayerCurrent({ playerTag: "#P000008", currentWeight: 177000 }),
    ]);
    prismaMock.weightInputDeferment.findMany.mockResolvedValue([
      makeOpenDeferment({
        scopeKey: "guild:guild-1|clan:AAA111",
        playerTag: "#P000009",
        deferredWeight: 146000,
      }),
    ]);
    prismaMock.fwaTrackedClanWarRosterMemberCurrent.findMany.mockResolvedValue([
      makeWarFallback({
        clanTag: "#AAA111",
        playerTag: "#P000020",
        effectiveWeight: 174000,
      }),
      makeWarFallback({
        clanTag: "#BBB222",
        playerTag: "#P000028",
        effectiveWeight: 175000,
      }),
    ]);
    prismaMock.heatMapRef.findMany.mockResolvedValue([
      makeHeatMapRef({
        weightMinInclusive: 0,
        weightMaxInclusive: 1_000_000,
        th18Count: 2,
        th17Count: 1,
        th16Count: 1,
        th15Count: 1,
      }),
    ]);

    const context = await loadCompoActualStateContext("guild-1");
    const clan = context.clans[0];

    expect(clan?.base.resolvedTotalWeight).toBe(806000);
    expect(clan?.base.unresolvedWeightCount).toBe(3);
    expect(clan?.members.find((member) => member.playerTag === "#P000002")?.resolvedWeightSource).toBe("member");
    expect(clan?.members.find((member) => member.playerTag === "#P000008")?.resolvedWeightSource).toBe("catalog");
    expect(clan?.members.find((member) => member.playerTag === "#P000009")?.resolvedWeightSource).toBe("defer");
    expect(clan?.members.find((member) => member.playerTag === "#P000020")?.resolvedWeightSource).toBe("war");
    expect(clan?.members.find((member) => member.playerTag === "#P000028")?.resolvedWeightSource).toBe("war");
    expect(clan?.members.find((member) => member.playerTag === "#P000088")?.resolvedWeightSource).toBeNull();
  });

  it("prefers the higher of FWA and deferred weights and keeps FWA on ties before current and war fallbacks", async () => {
    const clanTag = makeValidPlayerTag(0);
    const playerTagA = makeValidPlayerTag(1);
    const playerTagB = makeValidPlayerTag(2);
    const playerTagC = makeValidPlayerTag(3);
    const playerTagD = makeValidPlayerTag(4);
    const playerTagE = makeValidPlayerTag(5);
    prismaMock.trackedClan.findMany.mockResolvedValue([
      makeTrackedClan(clanTag, "Alpha Clan-actual"),
    ]);
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([
      makeMember({ clanTag, playerTag: playerTagA, weight: 145000 }),
      makeMember({ clanTag, playerTag: playerTagB, weight: 150000 }),
      makeMember({ clanTag, playerTag: playerTagC, weight: 150000 }),
      makeMember({ clanTag, playerTag: playerTagD, weight: 0 }),
      makeMember({ clanTag, playerTag: playerTagE, weight: 0 }),
    ]);
    prismaMock.fwaPlayerCatalog.findMany.mockResolvedValue([
      makeCatalog({ playerTag: playerTagC, latestKnownWeight: 150000 }),
    ]);
    prismaMock.playerCurrent.findMany.mockResolvedValue([
      makePlayerCurrent({ playerTag: playerTagD, currentWeight: 160000 }),
    ]);
    prismaMock.weightInputDeferment.findMany.mockResolvedValue([
      makeOpenDeferment({
        scopeKey: `guild:guild-1|clan:${clanTag.replace(/^#/, "")}`,
        playerTag: playerTagA,
        deferredWeight: 150000,
      }),
      makeOpenDeferment({
        scopeKey: `guild:guild-1|clan:${clanTag.replace(/^#/, "")}`,
        playerTag: playerTagB,
        deferredWeight: 145000,
      }),
      makeOpenDeferment({
        scopeKey: `guild:guild-1|clan:${clanTag.replace(/^#/, "")}`,
        playerTag: playerTagC,
        deferredWeight: 145000,
      }),
    ]);
    prismaMock.fwaTrackedClanWarRosterMemberCurrent.findMany.mockResolvedValue([
      makeWarFallback({
        clanTag,
        playerTag: playerTagE,
        effectiveWeight: 170000,
      }),
    ]);
    prismaMock.heatMapRef.findMany.mockResolvedValue([
      makeHeatMapRef({
        weightMinInclusive: 0,
        weightMaxInclusive: 1_000_000,
        th18Count: 1,
      }),
    ]);

    const context = await loadCompoActualStateContext("guild-1");
    const clan = context.clans[0];

    expect(clan?.members.find((member) => member.playerTag === playerTagA)?.resolvedWeight).toBe(150000);
    expect(clan?.members.find((member) => member.playerTag === playerTagA)?.resolvedWeightSource).toBe("defer");
    expect(clan?.members.find((member) => member.playerTag === playerTagB)?.resolvedWeight).toBe(150000);
    expect(clan?.members.find((member) => member.playerTag === playerTagB)?.resolvedWeightSource).toBe("member");
    expect(clan?.members.find((member) => member.playerTag === playerTagC)?.resolvedWeight).toBe(150000);
    expect(clan?.members.find((member) => member.playerTag === playerTagC)?.resolvedWeightSource).toBe("member");
    expect(clan?.members.find((member) => member.playerTag === playerTagD)?.resolvedWeight).toBe(160000);
    expect(clan?.members.find((member) => member.playerTag === playerTagD)?.resolvedWeightSource).toBe("current");
    expect(clan?.members.find((member) => member.playerTag === playerTagE)?.resolvedWeight).toBe(170000);
    expect(clan?.members.find((member) => member.playerTag === playerTagE)?.resolvedWeightSource).toBe("war");
  });

  it("counts DF only when the open deferment is the resolved source and lets PlayerCurrent win when no defer exists", async () => {
    prismaMock.trackedClan.findMany.mockResolvedValue([
      makeTrackedClan("#AAA111", "Alpha Clan-actual"),
    ]);
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([
      makeMember({ clanTag: "#AAA111", playerTag: "#P000002", weight: 145000 }),
      makeMember({ clanTag: "#AAA111", playerTag: "#P000008", weight: 0 }),
      makeMember({ clanTag: "#AAA111", playerTag: "#P000009", weight: 0 }),
      makeMember({ clanTag: "#AAA111", playerTag: "#P000020", weight: 0 }),
    ]);
    prismaMock.fwaPlayerCatalog.findMany.mockResolvedValue([
      makeCatalog({ playerTag: "#P000002", latestKnownWeight: 0 }),
      makeCatalog({ playerTag: "#P000008", latestKnownWeight: 0 }),
      makeCatalog({ playerTag: "#P000009", latestKnownWeight: 0 }),
      makeCatalog({ playerTag: "#P000020", latestKnownWeight: 0 }),
    ]);
    prismaMock.playerCurrent.findMany.mockResolvedValue([
      makePlayerCurrent({ playerTag: "#P000002", currentWeight: 145000 }),
      makePlayerCurrent({ playerTag: "#P000008", currentWeight: 145000 }),
      makePlayerCurrent({ playerTag: "#P000009", currentWeight: 145000 }),
      makePlayerCurrent({ playerTag: "#P000020", currentWeight: 155000 }),
    ]);
    prismaMock.weightInputDeferment.findMany.mockResolvedValue([
      makeOpenDeferment({
        scopeKey: "guild:guild-1|clan:AAA111",
        playerTag: "#P000002",
        deferredWeight: 140000,
      }),
      makeOpenDeferment({
        scopeKey: "guild:guild-1|clan:AAA111",
        playerTag: "#P000009",
        deferredWeight: 145000,
      }),
    ]);
    prismaMock.fwaTrackedClanWarRosterMemberCurrent.findMany.mockResolvedValue([]);
    prismaMock.heatMapRef.findMany.mockResolvedValue([
      makeHeatMapRef({
        weightMinInclusive: 0,
        weightMaxInclusive: 1_000_000,
        th18Count: 1,
        th17Count: 1,
      }),
    ]);

    const result = await new CompoActualStateService().readState("guild-1", {
      view: "raw",
    });

    expect(result.stateRows?.[1]?.[3]).toBe("1");
    const clan = await loadCompoActualStateContext("guild-1");
    expect(clan.clans[0]?.members.find((member) => member.playerTag === "#P000002")?.resolvedWeightSource).toBe("member");
    expect(clan.clans[0]?.members.find((member) => member.playerTag === "#P000008")?.resolvedWeightSource).toBe("current");
    expect(clan.clans[0]?.members.find((member) => member.playerTag === "#P000009")?.resolvedWeightSource).toBe("defer");
    expect(clan.clans[0]?.members.find((member) => member.playerTag === "#P000020")?.resolvedWeightSource).toBe("current");
  });

  it("renders ACTUAL state from persisted current-member data without sheet reads and still counts unresolved missing weights", async () => {
    prismaMock.trackedClan.findMany.mockResolvedValue([
      makeTrackedClan("#AAA111", "Alpha Clan-actual"),
      makeTrackedClan("#BBB222", "Bravo Clan-actual"),
    ]);
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([
      makeMember({ clanTag: "#AAA111", playerTag: "#P000002", weight: 145000 }),
      makeMember({ clanTag: "#AAA111", playerTag: "#P000008", weight: 0 }),
      makeMember({ clanTag: "#AAA111", playerTag: "#P000009", weight: 0 }),
      makeMember({ clanTag: "#AAA111", playerTag: "#P000020", weight: 0 }),
    ]);
    prismaMock.weightInputDeferment.findMany.mockResolvedValue([
      makeOpenDeferment({
        scopeKey: "guild:guild-1|clan:AAA111",
        playerTag: "#P000008",
        deferredWeight: 166000,
      }),
    ]);
    prismaMock.fwaTrackedClanWarRosterMemberCurrent.findMany.mockResolvedValue([
      makeWarFallback({
        clanTag: "#AAA111",
        playerTag: "#P000009",
        effectiveWeight: 155000,
      }),
    ]);
    prismaMock.heatMapRef.findMany.mockResolvedValue([
      makeHeatMapRef({
        weightMinInclusive: 0,
        weightMaxInclusive: 0,
      }),
      makeHeatMapRef({
        weightMinInclusive: 400001,
        weightMaxInclusive: 500000,
        th17Count: 1,
        th16Count: 1,
        th15Count: 2,
      }),
    ]);
    const getCompoLinkedSheetSpy = vi.spyOn(
      GoogleSheetsService.prototype,
      "getCompoLinkedSheet",
    );
    const readCompoLinkedValuesSpy = vi.spyOn(
      GoogleSheetsService.prototype,
      "readCompoLinkedValues",
    );

    const result = await new CompoActualStateService().readState("guild-1", {
      view: "raw",
    });

    expect(getCompoLinkedSheetSpy).not.toHaveBeenCalled();
    expect(readCompoLinkedValuesSpy).not.toHaveBeenCalled();
    expect(result.trackedClanTags).toEqual(["#AAA111", "#BBB222"]);
    expect(result.renderableClanTags).toEqual(["#AAA111", "#BBB222"]);
    expect(withoutOverview(result.contentLines)[0]).toContain("ACTUAL · View: **Raw Data** · refreshed");
    expect(result.stateRows?.[0]).toEqual([
      "Clan",
      "Resolved Total",
      "Missing",
      "DF",
      "Players",
      "TH18",
      "TH17",
      "TH16",
      "TH15",
      "TH14",
      "<=TH13",
    ]);
    expect(result.stateRows?.[1]).toEqual([
      "Alpha Clan",
      "466,000",
      "2",
      "1",
      "4",
      "0",
      "1",
      "1",
      "1",
      "0",
      "0",
    ]);
    expect(result.stateRows?.[2]).toEqual([
      "Bravo Clan",
      "0",
      "0",
      "0",
      "0",
      "0",
      "0",
      "0",
      "0",
      "0",
      "0",
    ]);
    expect(withoutOverview(result.contentLines)).toHaveLength(3);
    expect(withoutOverview(result.contentLines)[1]).toContain("DF=deferred-weight count");
    expect(withoutOverview(result.contentLines)[1]).toContain("TH=resolved composition counts");
    expect(withoutOverview(result.contentLines)[2]).toContain("Reference warning:");
    expect(withoutOverview(result.contentLines)[2]).toContain("target comparisons remain UNKNOWN");
  });

  it("shows planning totals separately in ACTUAL auto view while keeping displayed deltas on resolved counts", async () => {
    prismaMock.trackedClan.findMany.mockResolvedValue([
      makeTrackedClan("#AAA111", "Alpha Clan"),
    ]);
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([
      makeMember({ clanTag: "#AAA111", playerTag: "#P000002", weight: 145000 }),
      makeMember({ clanTag: "#AAA111", playerTag: "#P000008", weight: 0 }),
      makeMember({ clanTag: "#AAA111", playerTag: "#P000009", weight: 0 }),
      makeMember({ clanTag: "#AAA111", playerTag: "#P000020", weight: 0 }),
      makeMember({ clanTag: "#AAA111", playerTag: "#P000028", weight: 0 }),
      makeMember({ clanTag: "#AAA111", playerTag: "#P000088", weight: 0 }),
    ]);
    prismaMock.fwaPlayerCatalog.findMany.mockResolvedValue([
      makeCatalog({ playerTag: "#P000008", latestKnownWeight: 166000 }),
      makeCatalog({ playerTag: "#P000009", latestKnownWeight: 0 }),
      makeCatalog({ playerTag: "#P000020", latestKnownWeight: 0 }),
      makeCatalog({ playerTag: "#P000028", latestKnownWeight: 0 }),
      makeCatalog({ playerTag: "#P000088", latestKnownWeight: 0 }),
    ]);
    prismaMock.playerCurrent.findMany.mockResolvedValue([
      makePlayerCurrent({ playerTag: "#P000009", currentWeight: 177000 }),
      makePlayerCurrent({ playerTag: "#P000020", currentWeight: 0 }),
      makePlayerCurrent({ playerTag: "#P000028", currentWeight: 0 }),
      makePlayerCurrent({ playerTag: "#P000088", currentWeight: 0 }),
    ]);
    prismaMock.weightInputDeferment.findMany.mockResolvedValue([
      makeOpenDeferment({
        scopeKey: "guild:guild-1|clan:AAA111",
        playerTag: "#P000020",
        deferredWeight: 136000,
      }),
    ]);
    prismaMock.fwaTrackedClanWarRosterMemberCurrent.findMany.mockResolvedValue([
      makeWarFallback({
        clanTag: "#AAA111",
        playerTag: "#P000028",
        effectiveWeight: 174000,
      }),
    ]);
    prismaMock.heatMapRef.findMany.mockResolvedValue([
      makeHeatMapRef({
        weightMinInclusive: 0,
        weightMaxInclusive: 1_000_000,
        th18Count: 2,
        th17Count: 1,
        th15Count: 1,
        th14Count: 1,
      }),
    ]);

    const result = await new CompoActualStateService().readState("guild-1", {
      view: "auto",
    });

    expect(result.stateRows?.[0]).toEqual([
      "Clan",
      "Resolved Total",
      "Planning Total",
      "Missing",
      "DF",
      "Players",
      "TH18",
      "TH17",
      "TH16",
      "TH15",
      "TH14",
      "<=TH13",
    ]);
    expect(result.stateRows?.[1]?.[0]).toBe("Alpha Clan");
    expect(result.stateRows?.[1]?.[1]).toBe("798,000");
    expect(result.stateRows?.[1]?.[2]).toEqual(expect.any(String));
    expect(result.stateRows?.[1]?.[3]).toBe("46");
    expect(result.stateRows?.[1]?.[4]).toBe("1");
    expect(result.stateRows?.[1]?.[5]).toBe("6");
    expect(result.stateRows?.[1]?.[6]).toEqual(expect.any(String));
    expect(result.stateRows?.[1]?.[7]).toEqual(expect.any(String));
    expect(result.stateRows?.[1]?.[8]).toEqual(expect.any(String));
    expect(result.stateRows?.[1]?.[9]).toEqual(expect.any(String));
    expect(result.stateRows?.[1]?.[10]).toEqual(expect.any(String));
    expect(result.stateRows?.[1]?.[11]).toEqual(expect.any(String));
    expect(withoutOverview(result.contentLines)).toHaveLength(2);
    expect(withoutOverview(result.contentLines)[0]).toContain("ACTUAL · View: **Auto-Detect Band** · refreshed");
    expect(withoutOverview(result.contentLines)[1]).toContain("Plan=projected 50-player total");
    expect(withoutOverview(result.contentLines)[1]).toContain("DF=deferred-weight count");
    expect(withoutOverview(result.contentLines)[1]).toContain("TH=roster delta vs current validated HeatMapRef");
  });

  it("keeps auto-detect projected band selection but shows resolved-count deltas against the selected band", async () => {
    prismaMock.trackedClan.findMany.mockResolvedValue([
      makeTrackedClan("#AAA111", "Alpha Clan"),
    ]);
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue(
      Array.from({ length: 47 }, (_, index) =>
        makeMember({
          clanTag: "#AAA111",
          playerTag: makeValidPlayerTag(index),
          weight: 135000,
        }),
      ),
    );
    prismaMock.fwaPlayerCatalog.findMany.mockResolvedValue([]);
    prismaMock.playerCurrent.findMany.mockResolvedValue([]);
    prismaMock.weightInputDeferment.findMany.mockResolvedValue([]);
    prismaMock.fwaTrackedClanWarRosterMemberCurrent.findMany.mockResolvedValue([]);
    prismaMock.heatMapRef.findMany.mockResolvedValue([
      makeHeatMapRef({
        weightMinInclusive: 0,
        weightMaxInclusive: 10_000_000,
        th18Count: 3,
        th14Count: 47,
      }),
    ]);

    const result = await new CompoActualStateService().readState("guild-1", {
      view: "auto",
    });

    expect(result.stateRows?.[1]).toEqual([
      "Alpha Clan",
      "6,345,000",
      "6,870,000",
      "3",
      "0",
      "47",
      "-3",
      "0",
      "0",
      "0",
      "0",
      "0",
    ]);
    expect(withoutOverview(result.contentLines)[1]).toContain("DF=deferred-weight count");
    expect(withoutOverview(result.contentLines)[1]).toContain("TH=roster delta vs current validated HeatMapRef");
  });

  it("uses total resolved ACTUAL weight for HeatMapRef matching and collapses TH13-and-below by resolved weight bucket", async () => {
    prismaMock.trackedClan.findMany.mockResolvedValue([
      makeTrackedClan("#AAA111", "Alpha Clan"),
    ]);
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([
      makeMember({ clanTag: "#AAA111", playerTag: "#P000002", weight: 119000 }),
      makeMember({ clanTag: "#AAA111", playerTag: "#P000008", weight: 80000 }),
      makeMember({ clanTag: "#AAA111", playerTag: "#P000009", weight: 65000 }),
      makeMember({ clanTag: "#AAA111", playerTag: "#P000020", weight: 175000 }),
    ]);
    prismaMock.weightInputDeferment.findMany.mockResolvedValue([]);
    prismaMock.fwaTrackedClanWarRosterMemberCurrent.findMany.mockResolvedValue([]);
    prismaMock.heatMapRef.findMany.mockResolvedValue([
      makeHeatMapRef({
        weightMinInclusive: 0,
        weightMaxInclusive: 300000,
        th18Count: 0,
        th11Count: 0,
        th10OrLowerCount: 0,
      }),
      makeHeatMapRef({
        weightMinInclusive: 300001,
        weightMaxInclusive: 500000,
        th18Count: 1,
        th13Count: 2,
        th12Count: 2,
        th11Count: 2,
        th10OrLowerCount: 0,
      }),
    ]);

    const result = await new CompoActualStateService().readState("guild-1", {
      view: "raw",
    });

    expect(result.stateRows?.[0]).toEqual([
      "Clan",
      "Resolved Total",
      "Missing",
      "DF",
      "Players",
      "TH18",
      "TH17",
      "TH16",
      "TH15",
      "TH14",
      "<=TH13",
    ]);
    expect(result.stateRows?.[1]).toEqual([
      "Alpha Clan",
      "439,000",
      "0",
      "0",
      "4",
      "1",
      "0",
      "0",
      "0",
      "0",
      "3",
    ]);
    expect(result.contentLines).not.toContain(
      "Missing HeatMapRef band for displayed ACTUAL totals:",
    );
  });

  it("refreshes ACTUAL member weights and live member counts for all tracked clans before rereading persisted ACTUAL state", async () => {
    prismaMock.trackedClan.findMany.mockResolvedValue([
      makeTrackedClan("#AAA111", "Alpha Clan"),
    ]);
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([
      makeMember({ clanTag: "#AAA111", playerTag: "#P000002", weight: 145000 }),
    ]);
    prismaMock.weightInputDeferment.findMany.mockResolvedValue([]);
    prismaMock.fwaTrackedClanWarRosterMemberCurrent.findMany.mockResolvedValue([]);
    prismaMock.heatMapRef.findMany.mockResolvedValue([
      makeHeatMapRef({
        th15Count: 1,
      }),
    ]);
    const syncAllTrackedClansSpy = vi
      .spyOn(FwaClanMembersSyncService.prototype, "syncAllTrackedClans")
      .mockResolvedValue({
        clanCount: 1,
        rowCount: 1,
        changedRowCount: 1,
        failedClans: ["#AAA111"],
      });
    const refreshCurrentClanMembersSpy = vi
      .spyOn(
        FwaClanMembersSyncService.prototype,
        "refreshCurrentClanMembersForClanTags",
      )
      .mockResolvedValue({
        clanCount: 1,
        rowCount: 1,
        changedRowCount: 1,
        failedClans: [],
      });

    const result = await new CompoActualStateService().refreshState("guild-1");

    expect(syncAllTrackedClansSpy).toHaveBeenCalledWith({
      force: true,
    });
    expect(refreshCurrentClanMembersSpy).toHaveBeenCalledWith(["#AAA111"]);
    expect(result.contentLines.at(-1)).toContain("ACTUAL data may be stale");
  });

  it("logs a narrow Rocky Road ACTUAL diagnostics line when the selected HeatMapRef band is missing", async () => {
    prismaMock.trackedClan.findMany.mockResolvedValue([
      makeTrackedClan("#2RYGLU2UY", "Rocky Road"),
    ]);
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([
      makeMember({
        clanTag: "#2RYGLU2UY",
        playerTag: "#P000001",
        weight: 100,
      }),
    ]);
    prismaMock.weightInputDeferment.findMany.mockResolvedValue([]);
    prismaMock.fwaTrackedClanWarRosterMemberCurrent.findMany.mockResolvedValue([]);
    prismaMock.heatMapRef.findMany.mockResolvedValue([
      makeHeatMapRef({
        weightMinInclusive: 200,
        weightMaxInclusive: 300,
      }),
    ]);
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);

    await new CompoActualStateService().readState("guild-1");

    expect(logSpy).toHaveBeenCalledTimes(1);
    expect(String(logSpy.mock.calls[0]?.[0] ?? "")).toContain(
      "[compo-actual-debug]",
    );
    expect(String(logSpy.mock.calls[0]?.[0] ?? "")).toContain("surface=state");
    expect(String(logSpy.mock.calls[0]?.[0] ?? "")).toContain(
      "clanTag=#2RYGLU2UY",
    );
    expect(String(logSpy.mock.calls[0]?.[0] ?? "")).toContain(
      "selectedHeatMapRefBandKey=null",
    );
    expect(String(logSpy.mock.calls[0]?.[0] ?? "")).toContain(
      "coverageReason=out_of_range_low",
    );
    expect(String(logSpy.mock.calls[0]?.[0] ?? "")).toContain(
      "deltaByBucketNull=true",
    );
  });

  it("keeps Akatsuki fallback provenance separate from unresolved slots in Auto-Detect projection", async () => {
    const clanTag = "#2RVV0L0VP";
    prismaMock.trackedClan.findMany.mockResolvedValue([
      makeTrackedClan(clanTag, "Akatsuki-actual"),
    ]);
    const playerTags = Array.from({ length: 49 }, (_, index) => makeValidPlayerTag(index));
    const members = [
      ...Array.from({ length: 41 }, (_, index) => makeMember({
        clanTag,
        playerTag: playerTags[index]!,
        weight: 150000,
      })),
      makeMember({ clanTag, playerTag: playerTags[41]!, weight: 0 }),
      ...Array.from({ length: 6 }, (_, index) => makeMember({
        clanTag,
        playerTag: playerTags[42 + index]!,
        weight: 0,
      })),
      makeMember({ clanTag, playerTag: playerTags[48]!, weight: 0 }),
    ];
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue(members);
    prismaMock.weightInputDeferment.findMany.mockResolvedValue([
      makeOpenDeferment({
        scopeKey: buildDeferScopeKey("guild-1", clanTag),
        playerTag: playerTags[41]!,
        deferredWeight: 136000,
      }),
    ]);
    prismaMock.fwaTrackedClanWarRosterMemberCurrent.findMany.mockResolvedValue(
      Array.from({ length: 6 }, (_, index) => makeWarFallback({
        clanTag,
        playerTag: playerTags[42 + index]!,
        effectiveWeight: index === 5 ? 173000 : 172000,
      })),
    );
    prismaMock.heatMapRef.findMany.mockResolvedValue([]);

    const context = await loadCompoActualStateContext("guild-1");
    const clan = context.clans[0]!;

    expect(clan.base.resolvedTotalWeight).toBe(7_319_000);
    expect(clan.base.memberCount).toBe(49);
    expect(clan.base.unresolvedWeightCount).toBe(7);
    expect(clan.base.unresolvedWeightSlotCount).toBe(1);
    expect(clan.base.deferredWeightCount).toBe(1);
    expect(clan.members.filter((member) => member.resolvedWeightSource === "war")).toHaveLength(6);
    expect(clan.members.filter((member) => member.resolvedWeightSource === null)).toHaveLength(1);
    expect(clan.members.filter((member) => member.resolvedWeightSource === "defer")).toHaveLength(1);

    const projection = projectCompoActualStateView({
      view: "auto",
      base: clan.base,
      heatMapRefs: [],
    });
    expect(projection.missingWeights).toBe(8);
    expect(projection.nMissing).toBe(2);
    expect(projection.totalWeight).toBe(7_319_000);
  });

  it("uses the published native profile for ACTUAL planning when legacy validation is blocked", async () => {
    const clanTag = "#2RVV0L0VP";
    prismaMock.nativeHeatMapReferenceHead = {};
    prismaMock.trackedClan.findMany.mockResolvedValue([
      makeTrackedClan(clanTag, "Akatsuki-actual"),
    ]);
    const playerTags = Array.from({ length: 49 }, (_, index) => makeValidPlayerTag(index));
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([
      ...Array.from({ length: 41 }, (_, index) => makeMember({
        clanTag,
        playerTag: playerTags[index]!,
        weight: 150000,
      })),
      makeMember({ clanTag, playerTag: playerTags[41]!, weight: 0 }),
      ...Array.from({ length: 6 }, (_, index) => makeMember({
        clanTag,
        playerTag: playerTags[42 + index]!,
        weight: 0,
      })),
      makeMember({ clanTag, playerTag: playerTags[48]!, weight: 0 }),
    ]);
    prismaMock.weightInputDeferment.findMany.mockResolvedValue([
      makeOpenDeferment({
        scopeKey: buildDeferScopeKey("guild-1", clanTag),
        playerTag: playerTags[41]!,
        deferredWeight: 136000,
      }),
    ]);
    prismaMock.fwaTrackedClanWarRosterMemberCurrent.findMany.mockResolvedValue(
      Array.from({ length: 6 }, (_, index) => makeWarFallback({
        clanTag,
        playerTag: playerTags[42 + index]!,
        effectiveWeight: index === 5 ? 173000 : 172000,
      })),
    );
    prismaMock.heatMapRef.findMany.mockResolvedValue([]);
    vi.spyOn(NativeHeatMapReferencePublicationService.prototype, "readCurrent").mockResolvedValue({
      status: "CURRENT",
      informationalOnly: true,
      reason: null,
      generationId: "cmwuba01p0001104anu6a4d6u",
      fenceToken: 1n,
      profileVersion: "native-reference-v2",
      weightScheme: { schemeId: "fwa-defensive-weight", version: "v1", bucketDefinitionVersion: "compo-war-buckets-v1", active: true },
      policyVersion: "native-provisional-v1",
      sampleThreshold: 5,
      evaluationAt: new Date("2026-11-23T00:00:00.000Z"),
      createdAt: new Date("2026-11-23T00:00:00.000Z"),
      bands: [{ weightMinInclusive: 7_400_001, weightMaxInclusive: 7_500_000 }],
      targets: [
        ["TH19", 0], ["TH18", 6], ["TH17", 0], ["TH16", 0], ["TH15", 41],
        ["TH14", 1], ["TH13", 0], ["TH12", 0], ["TH11", 0], ["TH10_OR_LOWER", 2],
      ].map(([bucketId, targetCount]) => ({
        bandOrdinal: 0,
        bucketId: String(bucketId),
        status: "SUPPORTED" as const,
        targetCount: Number(targetCount),
        qualifyingClanCount: 5,
        sampleCount: 5,
        reasonCode: null,
      })),
    });

    const result = await new CompoActualStateService().readState("guild-1", { view: "auto" });
    expect(result.stateRows?.[0]).toEqual([
      "Clan", "Resolved Total", "Planning Total", "Missing", "DF", "Players",
      "TH19", "TH18", "TH17", "TH16", "TH15", "TH14", "<=TH13",
    ]);
    expect(result.stateRows?.[1]).toEqual([
      "Akatsuki", "7,319,000", "7,433,000", "8", "1", "49", "0", "0", "0", "0", "0", "0", "-2",
    ]);
    expect(result.contentLines.join("\n")).toContain("provisional native targets");
    expect(result.contentLines.join("\n")).not.toContain("Reference warning:");
  });

  it("marks a projected-band estimated native comparison in the ACTUAL rows, legend and summary", async () => {
    const clanTag = "#2RVV0L0VP";
    prismaMock.nativeHeatMapReferenceHead = {};
    prismaMock.trackedClan.findMany.mockResolvedValue([makeTrackedClan(clanTag, "Akatsuki-actual")]);
    const playerTags = Array.from({ length: 49 }, (_, index) => makeValidPlayerTag(index));
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([
      ...Array.from({ length: 41 }, (_, index) => makeMember({ clanTag, playerTag: playerTags[index]!, weight: 150000 })),
      makeMember({ clanTag, playerTag: playerTags[41]!, weight: 0 }),
      ...Array.from({ length: 6 }, (_, index) => makeMember({ clanTag, playerTag: playerTags[42 + index]!, weight: 0 })),
      makeMember({ clanTag, playerTag: playerTags[48]!, weight: 0 }),
    ]);
    prismaMock.weightInputDeferment.findMany.mockResolvedValue([
      makeOpenDeferment({ scopeKey: buildDeferScopeKey("guild-1", clanTag), playerTag: playerTags[41]!, deferredWeight: 136000 }),
    ]);
    prismaMock.fwaTrackedClanWarRosterMemberCurrent.findMany.mockResolvedValue(
      Array.from({ length: 6 }, (_, index) => makeWarFallback({ clanTag, playerTag: playerTags[42 + index]!, effectiveWeight: index === 5 ? 173000 : 172000 })),
    );
    prismaMock.heatMapRef.findMany.mockResolvedValue([]);
    const bucketTargets = (bandOrdinal: number, estimated: boolean) => [
      ["TH19", 0], ["TH18", 6], ["TH17", 0], ["TH16", 0], ["TH15", 41],
      ["TH14", 1], ["TH13", 0], ["TH12", 0], ["TH11", 0], ["TH10_OR_LOWER", 2],
    ].map(([bucketId, targetCount]) => ({
      bandOrdinal,
      bucketId: String(bucketId),
      status: "SUPPORTED" as const,
      targetCount: Number(targetCount),
      qualifyingClanCount: estimated ? 2 : 5,
      sampleCount: estimated ? 2 : 5,
      reasonCode: estimated ? "estimated_adjacent_band_interpolation" : null,
    }));
    const readCurrent = (estimatedBand: 0 | 1 | null) => ({
      status: "CURRENT" as const,
      informationalOnly: true as const,
      reason: null,
      generationId: "cmwuba01p0001104anu6a4d6u",
      fenceToken: 1n,
      profileVersion: "native-reference-v3",
      weightScheme: { schemeId: "fwa-defensive-weight", version: "v1", bucketDefinitionVersion: "compo-war-buckets-v1", active: true },
      policyVersion: "native-provisional-v1",
      sampleThreshold: 5,
      evaluationAt: new Date("2026-11-23T00:00:00.000Z"),
      createdAt: new Date("2026-11-23T00:00:00.000Z"),
      // Resolved total 7,319,000 sits in band 0; the planned 7,433,000 total projects into band 1.
      bands: [
        { weightMinInclusive: 7_300_001, weightMaxInclusive: 7_400_000 },
        { weightMinInclusive: 7_400_001, weightMaxInclusive: 7_500_000 },
      ],
      targets: [...bucketTargets(0, estimatedBand === 0), ...bucketTargets(1, estimatedBand === 1)],
    });
    const spy = vi.spyOn(NativeHeatMapReferencePublicationService.prototype, "readCurrent");

    spy.mockResolvedValue(readCurrent(1));
    const estimated = await new CompoActualStateService().readState("guild-1", { view: "auto" });
    expect(estimated.stateRows?.[1]?.[0]).toBe("Akatsuki ~");
    const estimatedText = estimated.contentLines.join("\n");
    expect(estimatedText).toContain("~ = target estimated from adjacent HeatMapRef bands, not direct evidence (1 clan): Akatsuki");
    expect(estimatedText).toContain("1 supported (1 estimated) / 0 UNKNOWN");

    // Only the band the projection actually selects decides the label.
    spy.mockResolvedValue(readCurrent(0));
    const otherBand = await new CompoActualStateService().readState("guild-1", { view: "auto" });
    expect(otherBand.stateRows?.[1]?.[0]).toBe("Akatsuki");

    spy.mockResolvedValue(readCurrent(null));
    const direct = await new CompoActualStateService().readState("guild-1", { view: "auto" });
    expect(direct.stateRows?.[1]?.[0]).toBe("Akatsuki");
    expect(direct.contentLines.join("\n")).not.toContain("estimated from adjacent");
    expect(direct.contentLines.join("\n")).not.toContain("(1 estimated)");
  });

  it("renders native TH19 as a delta while RAW remains factual", () => {
    const projection = {
      view: "auto" as const,
      totalWeight: 7_433_000,
      resolvedRosterWeight: 7_319_000,
      missingWeights: 8,
      memberCount: 49,
      missingTo50Count: 1,
      unresolvedWeightCount: 7,
      deferredWeightCount: 1,
      nMissing: 2,
      displayCounts: { TH19: 1, TH18: 6, TH17: 0, TH16: 0, TH15: 40, TH14: 1, "<=TH13": 1 },
      selectedHeatMapRef: null,
      deltaByBucket: {
        TH19: -1,
        TH18: 0,
        TH17: 0,
        TH16: 0,
        TH15: 0,
        TH14: 0,
        TH13: 0,
        TH12: 0,
        TH11: 0,
        TH10_OR_LOWER: 0,
        "<=TH13": 0,
      },
      deviationScore: null,
      targetStatus: "supported" as const,
      calculationCounts: {},
      targetCalculationCounts: {},
    };
    const row = buildActualStateRowForTest({
      clanName: "Akatsuki",
      view: "auto",
      base: {
        resolvedTotalWeight: 7_319_000,
        unresolvedWeightCount: 7,
        unresolvedWeightSlotCount: 1,
        memberCount: 49,
        bucketCounts: {
          TH19: 1,
          TH18: 6,
          TH17: 0,
          TH16: 0,
          TH15: 40,
          TH14: 1,
          TH13: 1,
          TH12: 0,
          TH11: 0,
          TH10: 0,
          TH9: 0,
          TH8_OR_LOWER: 0,
        },
      },
      projection,
      includeTh19: true,
      nativeProjection: projection,
    });
    expect(row).toEqual(["Akatsuki", "7,319,000", "7,433,000", "8", "1", "49", "-1", "0", "0", "0", "0", "0", "0"]);
    expect(buildActualStateRowForTest({
      clanName: "Akatsuki",
      view: "raw",
      base: {
        resolvedTotalWeight: 7_319_000,
        unresolvedWeightCount: 7,
        unresolvedWeightSlotCount: 1,
        deferredWeightCount: 1,
        memberCount: 49,
        bucketCounts: projection.displayCounts as never,
      },
      projection,
      includeTh19: true,
    })).toEqual(["Akatsuki", "7,319,000", "7", "1", "49", "1", "6", "0", "0", "40", "1", "1"]);
  });

  describe("tracked clan composition snapshot", () => {
    async function loadComposition(input: {
      members: Array<{
        clanTag: string;
        playerTag: string;
        weight: number;
        sourceSyncedAt?: Date;
      }>;
      heatMapRefs: ReturnType<typeof makeHeatMapRef>[];
      now?: Date;
    }) {
      prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue(input.members);
      prismaMock.heatMapRef.findMany.mockResolvedValue(input.heatMapRefs);
      prismaMock.weightInputDeferment.findMany.mockResolvedValue([]);
      prismaMock.fwaTrackedClanWarRosterMemberCurrent.findMany.mockResolvedValue([]);
      prismaMock.fwaPlayerCatalog.findMany.mockResolvedValue([]);
      prismaMock.playerCurrent.findMany.mockResolvedValue([]);

      return readTrackedClanCurrentComposition({
        guildId: "guild-1",
        trackedClan: makeTrackedClan("#AAA111", "Alpha Clan"),
        now: input.now ?? new Date("2026-03-09T12:00:00.000Z"),
      });
    }

    it("loads one tracked clan without loading the full tracked-clan list", async () => {
      const result = await loadComposition({
        members: Array.from({ length: 50 }, (_, index) => ({
          clanTag: "#AAA111",
          playerTag: makeValidPlayerTag(index),
          weight: 150000,
          sourceSyncedAt: new Date("2026-03-09T11:00:00.000Z"),
        })),
        heatMapRefs: [
          makeHeatMapRef({
            weightMinInclusive: 7_400_000,
            weightMaxInclusive: 7_600_000,
            th15Count: 50,
          }),
        ],
      });

      expect(result).not.toBeNull();
      expect(prismaMock.trackedClan.findMany).not.toHaveBeenCalled();
      expect(prismaMock.fwaClanMemberCurrent.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { clanTag: { in: ["#AAA111"] } },
        }),
      );
      expect(result?.memberCount).toBe(50);
      expect(result?.displayCounts.TH15).toBe(50);
      expect(result?.selectedHeatMapRefAvailable).toBe(true);
      expect(result?.deviationScore).toBe(0);
      expect(result?.healthy).toBe(true);
      expect(result?.sourceAgeMs).toBe(3_600_000);
    });

    it("fails closed for readiness and downstream goal inputs when TH19 is observed", async () => {
      const result = await loadComposition({
        members: Array.from({ length: 50 }, (_, index) => ({
          clanTag: "#AAA111",
          playerTag: makeValidPlayerTag(index),
          weight: index === 0 ? 181_000 : 175_000,
          sourceSyncedAt: new Date("2026-03-09T11:00:00.000Z"),
        })),
        heatMapRefs: [
          makeHeatMapRef({
            weightMinInclusive: 0,
            weightMaxInclusive: 10_000_000,
            th15Count: 50,
          }),
        ],
      });

      expect(result?.displayCounts.TH19).toBe(1);
      expect(result?.displayCounts.TH18).toBe(49);
      expect(result?.selectedHeatMapRefAvailable).toBe(false);
      expect(result?.deviationScore).toBeNull();
      expect(result?.healthy).toBe(false);
      expect(result?.projection.deltaByBucket.TH18).toBeNull();
    });

    it("counts a tracked roster containing only TH19 without residual classification", async () => {
      const result = await loadComposition({
        members: Array.from({ length: 50 }, (_, index) => ({
          clanTag: "#AAA111",
          playerTag: makeValidPlayerTag(index),
          weight: 181_000,
          sourceSyncedAt: new Date("2026-03-09T11:00:00.000Z"),
        })),
        heatMapRefs: [
          makeHeatMapRef({
            weightMinInclusive: 0,
            weightMaxInclusive: 10_000_000,
            th15Count: 50,
          }),
        ],
      });

      expect(result?.displayCounts.TH19).toBe(50);
      expect(result?.displayCounts.TH18).toBe(0);
      expect(result?.displayCounts["<=TH13"]).toBe(0);
      expect(result?.selectedHeatMapRefAvailable).toBe(false);
      expect(result?.deviationScore).toBeNull();
      expect(result?.healthy).toBe(false);
    });

    it("marks a healthy 50/50 roster with a shared deviation at or below the threshold", async () => {
      const result = await loadComposition({
        members: Array.from({ length: 50 }, (_, index) => ({
          clanTag: "#AAA111",
          playerTag: makeValidPlayerTag(index),
          weight: 150000,
          sourceSyncedAt: new Date("2026-03-09T11:00:00.000Z"),
        })),
        heatMapRefs: [
          makeHeatMapRef({
            weightMinInclusive: 7_400_000,
            weightMaxInclusive: 7_600_000,
            th15Count: 50,
          }),
        ],
      });

      expect(result?.memberCount).toBe(50);
      expect(result?.unresolvedWeightCount).toBe(0);
      expect(result?.selectedHeatMapRefAvailable).toBe(true);
      expect(result?.deviationScore).toBe(0);
      expect(result?.healthy).toBe(true);
    });

    it("marks a complete roster with a large deviation as unhealthy", async () => {
      const result = await loadComposition({
        members: Array.from({ length: 50 }, (_, index) => ({
          clanTag: "#AAA111",
          playerTag: makeValidPlayerTag(index),
          weight: 175000,
          sourceSyncedAt: new Date("2026-03-09T11:00:00.000Z"),
        })),
        heatMapRefs: [
          makeHeatMapRef({
            weightMinInclusive: 8_700_000,
            weightMaxInclusive: 8_900_000,
            th15Count: 50,
          }),
        ],
      });

      expect(result?.memberCount).toBe(50);
      expect(result?.selectedHeatMapRefAvailable).toBe(true);
      expect(result?.deviationScore).toBeGreaterThan(COMPO_ACTUAL_STATE_HEALTHY_DEVIATION_THRESHOLD);
      expect(result?.healthy).toBe(false);
    });

    it("keeps an underfilled roster unhealthy even when deviation is low", async () => {
      const result = await loadComposition({
        members: Array.from({ length: 48 }, (_, index) => ({
          clanTag: "#AAA111",
          playerTag: makeValidPlayerTag(index),
          weight: 150000,
          sourceSyncedAt: new Date("2026-03-09T11:00:00.000Z"),
        })),
        heatMapRefs: [
          makeHeatMapRef({
            weightMinInclusive: 7_000_000,
            weightMaxInclusive: 7_600_000,
            th15Count: 50,
          }),
        ],
      });

      expect(result?.memberCount).toBe(48);
      expect(result?.unresolvedWeightCount).toBe(0);
      expect(result?.selectedHeatMapRefAvailable).toBe(true);
      expect(result?.healthy).toBe(false);
      expect(result?.displayCounts.TH15).toBe(48);
    });

    it("keeps resolved counts when one member weight is unresolved", async () => {
      const result = await loadComposition({
        members: [
          {
            clanTag: "#AAA111",
            playerTag: makeValidPlayerTag(0),
            weight: 0,
            sourceSyncedAt: new Date("2026-03-09T11:00:00.000Z"),
          },
          ...Array.from({ length: 49 }, (_, index) => ({
            clanTag: "#AAA111",
            playerTag: makeValidPlayerTag(index + 1),
            weight: 150000,
            sourceSyncedAt: new Date("2026-03-09T11:00:00.000Z"),
          })),
        ],
        heatMapRefs: [
          makeHeatMapRef({
            weightMinInclusive: 7_200_000,
            weightMaxInclusive: 7_600_000,
            th15Count: 50,
          }),
        ],
      });

      expect(result?.memberCount).toBe(50);
      expect(result?.unresolvedWeightCount).toBe(1);
      expect(result?.displayCounts.TH15).toBe(49);
      expect(result?.selectedHeatMapRefAvailable).toBe(true);
      expect(result?.healthy).toBe(false);
    });

    it("shows n/a when no valid HeatMapRef can be selected", async () => {
      const result = await loadComposition({
        members: Array.from({ length: 50 }, (_, index) => ({
          clanTag: "#AAA111",
          playerTag: makeValidPlayerTag(index),
          weight: 150000,
          sourceSyncedAt: new Date("2026-03-09T11:00:00.000Z"),
        })),
        heatMapRefs: [],
      });

      expect(result?.memberCount).toBe(50);
      expect(result?.selectedHeatMapRefAvailable).toBe(false);
      expect(result?.deviationScore).toBeNull();
      expect(result?.healthy).toBe(false);
    });
  });

  describe("external clan composition snapshot", () => {
    it("collapses catalog counts and selects the matching HeatMapRef from estimated weight", async () => {
      prismaMock.fwaClanCatalog.findFirst.mockResolvedValue({
        clanTag: "#EXT111",
        name: "External Alpha",
        th18Count: 5,
        th17Count: 7,
        th16Count: 8,
        th15Count: 10,
        th14Count: 9,
        th13Count: 4,
        th12Count: 3,
        th11Count: 2,
      th10Count: 1,
      th9Count: 0,
      th8Count: 1,
      thLowCount: 0,
      estimatedWeight: 145000,
        lastSyncedAt: new Date("2026-03-09T11:00:00.000Z"),
      });
      prismaMock.heatMapRef.findMany.mockResolvedValue([
      makeHeatMapRef({
        weightMinInclusive: 140000,
        weightMaxInclusive: 150000,
        th18Count: 5,
        th17Count: 7,
        th16Count: 8,
        th15Count: 10,
        th14Count: 9,
        th13Count: 4,
        th12Count: 3,
        th11Count: 2,
        th10OrLowerCount: 2,
      }),
    ]);

      const result = await readExternalClanCurrentComposition({
        clanTag: "ext111",
        now: new Date("2026-03-09T12:00:00.000Z"),
      });

      expect(result).not.toBeNull();
      expect(result?.displayCounts).toEqual({
        TH19: null,
        TH18: 5,
        TH17: 7,
        TH16: 8,
        TH15: 10,
        TH14: 9,
        "<=TH13": 11,
      });
      expect(result?.memberCount).toBe(50);
      expect(result?.estimatedWeight).toBe(145000);
      expect(result?.sourceAgeMs).toBe(3_600_000);
      expect(result?.selectedHeatMapRefAvailable).toBe(true);
      expect(result?.deviationScore).toBe(0);
      expect(result?.unresolvedWeightCount).toBe(0);
      expect(result?.compositionComplete).toBe(true);
      expect(result?.healthy).toBe(true);
    });

    it("preserves known catalog counts and reports n/a when composition data is incomplete", async () => {
      prismaMock.fwaClanCatalog.findFirst.mockResolvedValue({
        clanTag: "#EXT222",
        name: "External Bravo",
        th18Count: 3,
        th17Count: null,
        th16Count: 6,
        th15Count: 8,
        th14Count: 9,
        th13Count: 1,
        th12Count: 1,
        th11Count: 1,
        th10Count: 1,
        th9Count: 1,
        th8Count: 1,
        thLowCount: 1,
        estimatedWeight: null,
        lastSyncedAt: null,
      });
      prismaMock.heatMapRef.findMany.mockResolvedValue([
        makeHeatMapRef({
          weightMinInclusive: 140000,
          weightMaxInclusive: 150000,
          th15Count: 50,
        }),
      ]);

      const result = await readExternalClanCurrentComposition({
        clanTag: "#EXT222",
        now: new Date("2026-03-09T12:00:00.000Z"),
      });

      expect(result).not.toBeNull();
      expect(result?.displayCounts.TH18).toBe(3);
      expect(result?.displayCounts.TH19).toBeNull();
      expect(result?.displayCounts.TH17).toBeNull();
      expect(result?.displayCounts["<=TH13"]).toBe(7);
      expect(result?.memberCount).toBeNull();
      expect(result?.unresolvedWeightCount).toBe(2);
      expect(result?.estimatedWeight).toBeNull();
      expect(result?.sourceAgeMs).toBeNull();
      expect(result?.selectedHeatMapRefAvailable).toBe(false);
      expect(result?.deviationScore).toBeNull();
      expect(result?.compositionComplete).toBe(false);
      expect(result?.healthy).toBe(false);
    });

    it("preserves the exact member total when estimated weight is missing", async () => {
      prismaMock.fwaClanCatalog.findFirst.mockResolvedValue({
        clanTag: "#EXT333",
        name: "External Charlie",
        th18Count: 4,
        th17Count: 5,
        th16Count: 6,
        th15Count: 7,
        th14Count: 8,
        th13Count: 5,
        th12Count: 4,
        th11Count: 3,
        th10Count: 2,
        th9Count: 1,
        th8Count: 3,
        thLowCount: 2,
        estimatedWeight: null,
        lastSyncedAt: new Date("2026-03-09T11:00:00.000Z"),
      });
      prismaMock.heatMapRef.findMany.mockResolvedValue([
        makeHeatMapRef({
          weightMinInclusive: 140000,
          weightMaxInclusive: 150000,
          th18Count: 4,
          th17Count: 5,
          th16Count: 6,
          th15Count: 7,
          th14Count: 8,
          th13Count: 15,
        }),
      ]);

      const result = await readExternalClanCurrentComposition({
        clanTag: "#EXT333",
        now: new Date("2026-03-09T12:00:00.000Z"),
      });

      expect(result).not.toBeNull();
      expect(result?.memberCount).toBe(50);
      expect(result?.unresolvedWeightCount).toBe(1);
      expect(result?.selectedHeatMapRefAvailable).toBe(false);
      expect(result?.deviationScore).toBeNull();
      expect(result?.healthy).toBe(false);
      expect(result?.compositionComplete).toBe(false);
    });

    it("keeps ACTUAL factual rows and warns when the normalized target query fails", async () => {
      prismaMock.fwaClanCatalog.findFirst.mockResolvedValue({
        clanTag: "#EXT444",
        name: "External Delta",
        th18Count: 1,
        th17Count: 2,
        th16Count: 3,
        th15Count: 4,
        th14Count: 5,
        th13Count: 6,
        th12Count: 7,
        th11Count: 8,
        th10Count: 4,
        th9Count: 3,
        th8Count: 2,
        thLowCount: 5,
        estimatedWeight: 145000,
        lastSyncedAt: new Date("2026-03-09T11:00:00.000Z"),
      });
      prismaMock.heatMapRef.findMany.mockResolvedValue([makeHeatMapRef({
        weightMinInclusive: 140000,
        weightMaxInclusive: 150000,
      })]);
      prismaMock.heatMapRefBucketTarget.findMany.mockRejectedValueOnce(
        new Error("normalized child unavailable"),
      );

      const result = await readExternalClanCurrentComposition({
        clanTag: "#EXT444",
        now: new Date("2026-03-09T12:00:00.000Z"),
      });

      expect(result).not.toBeNull();
      expect(result?.displayCounts.TH18).toBe(1);
      expect(result?.memberCount).toBe(50);
      expect(result?.selectedHeatMapRefAvailable).toBe(false);
      expect(result?.deviationScore).toBeNull();
      expect(result?.healthy).toBe(false);
    });
  });

  describe("weight scheme wiring through the real service", () => {
    const V1_REF = { schemeId: "fwa-defensive-weight", version: "v1", bucketDefinitionVersion: "compo-war-buckets-v1", active: false };
    const V2_REF = { schemeId: "fwa-defensive-weight", version: "v2-synthetic", bucketDefinitionVersion: "compo-war-buckets-v2-synthetic", active: true };

    /** Re-import the service graph with a synthetic active TH20/TH21 scheme and its registered policy. */
    async function loadWithSyntheticActiveScheme(variant: "th20-th21" | "moved-boundaries" = "th20-th21") {
      vi.resetModules();
      const actualScheme = await vi.importActual<typeof import("../src/helper/compoWeightScheme")>("../src/helper/compoWeightScheme");
      const actualPolicy = await vi.importActual<typeof import("../src/helper/nativeProvisionalPolicyRegistry")>("../src/helper/nativeProvisionalPolicyRegistry");
      const v2 = actualScheme.createCompoWeightScheme({
        schemeId: "fwa-defensive-weight",
        version: "v2-synthetic",
        bucketDefinitionVersion: "compo-war-buckets-v2-synthetic",
        optionalDisplayGroupIds: variant === "th20-th21" ? ["TH21", "TH20", "TH19"] : ["TH19"],
        bands: variant === "th20-th21"
          ? [
              { bucket: "TH21", minInclusive: 201000, maxInclusive: 210000 },
              { bucket: "TH20", minInclusive: 191000, maxInclusive: 200000 },
              ...actualScheme.COMPO_WEIGHT_SCHEME_V1.bands,
            ]
          : actualScheme.COMPO_WEIGHT_SCHEME_V1.bands.map((band) =>
              band.bucket === "TH19" ? { ...band, minInclusive: 186000 }
                : band.bucket === "TH18" ? { ...band, maxInclusive: 185000 }
                : band),
      });
      vi.doMock("../src/helper/compoWeightScheme", () => ({
        ...actualScheme,
        ACTIVE_COMPO_WEIGHT_SCHEME: v2,
        COMPO_WEIGHT_SCHEME_REGISTRY: [actualScheme.COMPO_WEIGHT_SCHEME_V1, v2],
      }));
      vi.doMock("../src/helper/nativeProvisionalPolicyRegistry", () => ({
        ...actualPolicy,
        NATIVE_PROVISIONAL_POLICY_BY_SCHEME_VERSION: {
          ...actualPolicy.NATIVE_PROVISIONAL_POLICY_BY_SCHEME_VERSION,
          "v2-synthetic": {
            profileId: "native-provisional-v2-synthetic",
            policyVersion: "native-provisional-v2-synthetic-calculation-1",
            buckets: {
              ...actualPolicy.NATIVE_PROVISIONAL_POLICY_V1.buckets,
              TH21: { deviationPenalty: 8, representativeWeight: 205000 },
              TH20: { deviationPenalty: 7, representativeWeight: 195000 },
            },
          },
        },
      }));
      const service = await import("../src/services/CompoActualStateService");
      const publication = await import("../src/services/NativeHeatMapReferencePublicationService");
      return { service, publication, v2 };
    }

    function seedRoster(clanTag: string, weights: number[]) {
      prismaMock.nativeHeatMapReferenceHead = {};
      prismaMock.trackedClan.findMany.mockResolvedValue([makeTrackedClan(clanTag, "Synthetic-actual")]);
      prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue(
        weights.map((weight, index) => makeMember({ clanTag, playerTag: makeValidPlayerTag(index), weight })),
      );
      prismaMock.heatMapRef.findMany.mockResolvedValue([]);
      prismaMock.fwaTrackedClanWarRosterMemberCurrent.findMany.mockResolvedValue([]);
    }

    function generation(weightScheme: typeof V1_REF, targets: Record<string, number | null>) {
      return {
        status: "CURRENT" as const,
        informationalOnly: true as const,
        reason: null,
        generationId: "gen-wiring",
        fenceToken: 1n,
        profileVersion: "native-reference-v2",
        weightScheme,
        policyVersion: "native-provisional-v1",
        sampleThreshold: 5,
        evaluationAt: new Date("2026-11-23T00:00:00.000Z"),
        createdAt: new Date("2026-11-23T00:00:00.000Z"),
        bands: [{ weightMinInclusive: 0, weightMaxInclusive: 100_000_000 }],
        targets: Object.entries(targets).map(([bucketId, targetCount]) => ({
          bandOrdinal: 0,
          bucketId,
          status: targetCount === null ? ("UNKNOWN" as const) : ("SUPPORTED" as const),
          targetCount,
          qualifyingClanCount: 5,
          sampleCount: 5,
          reasonCode: targetCount === null ? "insufficient_support" : null,
        })),
      };
    }

    const V2_TARGETS = { TH21: 0, TH20: 10, TH19: 0, TH18: 0, TH17: 0, TH16: 0, TH15: 40, TH14: 0, TH13: 0, TH12: 0, TH11: 0, TH10_OR_LOWER: 0 };
    const V1_TARGETS = { TH19: 0, TH18: 0, TH17: 0, TH16: 0, TH15: 50, TH14: 0, TH13: 0, TH12: 0, TH11: 0, TH10_OR_LOWER: 0 };

    it("renders a TH20 roster against a v2 generation using the registered policy, with optional columns", async () => {
      const { service, publication } = await loadWithSyntheticActiveScheme();
      seedRoster("#2RVV0L0VP", [...Array(10).fill(195000), ...Array(40).fill(150000)]);
      vi.spyOn(publication.NativeHeatMapReferencePublicationService.prototype, "readCurrent").mockResolvedValue(generation(V2_REF, V2_TARGETS));

      const auto = await new service.CompoActualStateService().readState("guild-1", { view: "auto" });
      expect(auto.stateRows?.[0]).toEqual([
        "Clan", "Resolved Total", "Planning Total", "Missing", "DF", "Players",
        "TH21", "TH20", "TH19", "TH18", "TH17", "TH16", "TH15", "TH14", "<=TH13",
      ]);
      expect(auto.stateRows?.[1]?.slice(6)).toEqual(["0", "0", "0", "0", "0", "0", "0", "0", "0"]);
      expect(auto.contentLines.join("\n")).toContain("provisional native targets");

      // RAW stays factual: optional columns appear because TH20 is observed, with observed counts.
      const raw = await new service.CompoActualStateService().readState("guild-1", { view: "raw" });
      expect(raw.stateRows?.[0]).toEqual([
        "Clan", "Resolved Total", "Missing", "DF", "Players",
        "TH21", "TH20", "TH19", "TH18", "TH17", "TH16", "TH15", "TH14", "<=TH13",
      ]);
      expect(raw.stateRows?.[1]?.slice(5)).toEqual(["0", "10", "0", "0", "0", "0", "40", "0", "0"]);
    });

    it("RAW hides optional columns when no optional bucket is observed", async () => {
      const { service } = await loadWithSyntheticActiveScheme();
      seedRoster("#2RVV0L0VP", Array(50).fill(150000));
      const raw = await new service.CompoActualStateService().readState("guild-1", { view: "raw" });
      expect(raw.stateRows?.[0]).toEqual(["Clan", "Resolved Total", "Missing", "DF", "Players", "TH18", "TH17", "TH16", "TH15", "TH14", "<=TH13"]);
    });

    it("keeps unsupported targets UNKNOWN for the new bucket", async () => {
      const { service, publication } = await loadWithSyntheticActiveScheme();
      seedRoster("#2RVV0L0VP", [...Array(10).fill(195000), ...Array(40).fill(150000)]);
      vi.spyOn(publication.NativeHeatMapReferencePublicationService.prototype, "readCurrent").mockResolvedValue(
        generation(V2_REF, { ...V2_TARGETS, TH20: null, TH15: 50 }),
      );
      const auto = await new service.CompoActualStateService().readState("guild-1", { view: "auto" });
      const header = auto.stateRows![0]!;
      const row = auto.stateRows![1]!;
      expect(row[header.indexOf("TH20")]).toBe("?");
      expect(row[header.indexOf("TH21")]).toBe("?");
    });

    it("withholds a historical v1 generation after weight boundaries change instead of comparing mismatched counts", async () => {
      const { service, publication } = await loadWithSyntheticActiveScheme();
      seedRoster("#2RVV0L0VP", Array(50).fill(150000));
      vi.spyOn(publication.NativeHeatMapReferencePublicationService.prototype, "readCurrent").mockResolvedValue(generation(V1_REF, V1_TARGETS));
      const auto = await new service.CompoActualStateService().readState("guild-1", { view: "auto" });
      expect(auto.contentLines.join("\n")).not.toContain("provisional native targets");
      expect(auto.stateRows?.[0]).not.toContain("TH20");
    });

    it("never compares active-scheme counts with an available legacy reference (TH20/TH21 accounts)", async () => {
      const { service } = await loadWithSyntheticActiveScheme();
      seedRoster("#2RVV0L0VP", [...Array(3).fill(205000), ...Array(5).fill(195000), ...Array(42).fill(150000)]);
      // A validated legacy reference that would otherwise yield TH15 delta -8 and 0 elsewhere.
      prismaMock.heatMapRef.findMany.mockResolvedValue([makeHeatMapRef({ th15Count: 50 })]);
      prismaMock.nativeHeatMapReferenceHead = undefined;

      const auto = await new service.CompoActualStateService().readState("guild-1", { view: "auto" });
      const header = auto.stateRows![0]!;
      const row = auto.stateRows![1]!;
      expect(header.slice(6)).toEqual(["TH21", "TH20", "TH19", "TH18", "TH17", "TH16", "TH15", "TH14", "<=TH13"]);
      // Factual optional counts survive; every legacy delta is UNKNOWN.
      expect(row.slice(6, 9)).toEqual(["3", "5", "0"]);
      expect(row.slice(9)).toEqual(Array(6).fill("?"));
      expect(auto.contentLines.join("\n")).toContain("incompatible with the active weight scheme");

      const raw = await new service.CompoActualStateService().readState("guild-1", { view: "raw" });
      expect(raw.stateRows![1]!.slice(5)).toEqual(["3", "5", "0", "0", "0", "0", "42", "0", "0"]);
    });

    it("never compares counts classified under changed weight boundaries with legacy targets", async () => {
      const { service } = await loadWithSyntheticActiveScheme("moved-boundaries");
      seedRoster("#2RVV0L0VP", [...Array(1).fill(186500), ...Array(49).fill(183000)]);
      // Under v1 boundaries 183000 is TH18; a legacy TH18=49 target would have produced a misleading 0 delta.
      prismaMock.heatMapRef.findMany.mockResolvedValue([makeHeatMapRef({ th18Count: 49, th15Count: 1 })]);
      prismaMock.nativeHeatMapReferenceHead = undefined;
      const auto = await new service.CompoActualStateService().readState("guild-1", { view: "auto" });
      const header = auto.stateRows![0]!;
      const row = auto.stateRows![1]!;
      expect(header.slice(6)).toEqual(["TH19", "TH18", "TH17", "TH16", "TH15", "TH14", "<=TH13"]);
      expect(row.slice(6)).toEqual(["1", "?", "?", "?", "?", "?", "?"]);
    });

    it("keeps unregistered or absent generation schemes UNKNOWN (no native comparison)", async () => {
      const { service, publication } = await loadWithSyntheticActiveScheme();
      seedRoster("#2RVV0L0VP", Array(50).fill(150000));
      const spy = vi.spyOn(publication.NativeHeatMapReferencePublicationService.prototype, "readCurrent");
      for (const weightScheme of [{ ...V1_REF, version: "v9" }, undefined]) {
        spy.mockResolvedValue({ ...generation(V2_REF, V2_TARGETS), weightScheme } as never);
        const auto = await new service.CompoActualStateService().readState("guild-1", { view: "auto" });
        expect(auto.contentLines.join("\n")).not.toContain("provisional native targets");
      }
    });
  });
});
