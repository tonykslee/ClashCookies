import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const TAG = "#PYLQ0289";
const CLAN = "#CLANA";
const sourceObservedAt = new Date("2026-04-01T00:00:00.000Z");
const memberIngestedAt = new Date("2026-04-02T00:00:00.000Z");
const catalogIngestedAt = new Date("2026-04-03T00:00:00.000Z");

const prismaMock = vi.hoisted(() => ({
  playerActivity: { findMany: vi.fn() },
  fwaClanMemberCurrent: { findMany: vi.fn() },
  fwaClanCatalog: { findMany: vi.fn() },
  fwaPlayerCatalog: { findMany: vi.fn() },
  externalPlayerWeightCurrent: { findMany: vi.fn() },
  trackedClan: { findMany: vi.fn() },
}));
const playerCurrentServiceMock = vi.hoisted(() => ({ listPlayerCurrentByTags: vi.fn() }));
const defermentServiceMock = vi.hoisted(() => ({
  listOpenDeferredWeightRowsByClanAndPlayerTags: vi.fn(),
  listRetiredDeferredWeightsByGuildAndPlayerTags: vi.fn(),
}));

vi.mock("../src/prisma", () => ({ prisma: prismaMock }));
vi.mock("../src/services/PlayerCurrentService", async () => {
  const actual = await vi.importActual<typeof import("../src/services/PlayerCurrentService")>(
    "../src/services/PlayerCurrentService",
  );
  return { ...actual, playerCurrentService: playerCurrentServiceMock };
});
vi.mock("../src/services/WeightInputDefermentService", async () => {
  return {
    normalizePlayerTag: (value: string) => {
      const normalized = String(value ?? "").trim().toUpperCase().replace(/^#/, "");
      return normalized ? `#${normalized}` : "";
    },
    parseDeferWeightInput: (value: string) => Number(value) || null,
    commitWeightEntryAtomically: vi.fn(),
    readWeightEntryVersion: vi.fn(),
    listOpenDeferredWeightRowsByClanAndPlayerTags:
      defermentServiceMock.listOpenDeferredWeightRowsByClanAndPlayerTags,
    listRetiredDeferredWeightsByGuildAndPlayerTags:
      defermentServiceMock.listRetiredDeferredWeightsByGuildAndPlayerTags,
  };
});

import { dozzleConsoleSink } from "../src/helper/dozzleLogger";
import { buildAccountsRows } from "../src/services/AccountRowsService";
import { resolveDbcPlayerWeight } from "../src/helper/effectiveWeightResolution";
import { traceWeightResolutionShadow } from "../src/services/WeightResolutionShadowTracer";
import { TicketRecruitmentService } from "../src/services/tickets/TicketRecruitmentService";

function arrangeSyntheticAccount(): void {
  playerCurrentServiceMock.listPlayerCurrentByTags.mockResolvedValue(new Map([[TAG, {
    playerTag: TAG,
    playerName: "Synthetic Alpha",
    currentClanTag: CLAN,
    currentClanName: "Synthetic Clan",
    currentWeight: 130000,
    currentWeightSource: "accounts-refresh",
    currentWeightMeasuredAt: new Date("2026-03-30T00:00:00.000Z"),
    lastFetchedAt: new Date("2026-04-04T00:00:00.000Z"),
    lastSource: "accounts-refresh",
  }]]));
  prismaMock.playerActivity.findMany.mockResolvedValue([]);
  prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([{
    playerTag: TAG,
    clanTag: CLAN,
    townHall: 16,
    weight: 140000,
    sourceSyncedAt: memberIngestedAt,
  }]);
  prismaMock.fwaClanCatalog.findMany.mockResolvedValue([{
    clanTag: CLAN,
    weightSubmitDate: sourceObservedAt,
  }]);
  prismaMock.fwaPlayerCatalog.findMany.mockResolvedValue([{
    playerTag: TAG,
    latestTownHall: 16,
    latestKnownWeight: 190000,
    lastSyncedAt: catalogIngestedAt,
  }]);
  prismaMock.externalPlayerWeightCurrent.findMany.mockResolvedValue([{
    playerTag: TAG,
    weight: 200000,
    measuredAt: new Date("2026-04-05T00:00:00.000Z"),
    source: "manual",
  }]);
  prismaMock.trackedClan.findMany.mockResolvedValue([{ tag: CLAN, name: "Synthetic Clan" }]);
  defermentServiceMock.listRetiredDeferredWeightsByGuildAndPlayerTags.mockResolvedValue(new Map());
  defermentServiceMock.listOpenDeferredWeightRowsByClanAndPlayerTags.mockResolvedValue(
    new Map([[CLAN, new Map([[TAG, { deferredWeight: 150000, createdAt: new Date("2026-04-04T00:00:00.000Z"), scopeKey: "guild:synthetic-guild|clan:CLANA" }]])]]),
  );
}

describe("weight resolution shadow tracer", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("DUSK_WEIGHT_RESOLUTION_SHADOW", "1");
    arrangeSyntheticAccount();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it("records source, observation time, ingestion time, and unknown provenance separately", () => {
    const trace = traceWeightResolutionShadow({
      guildId: "guild-1",
      clanTag: CLAN,
      deferScopeKey: "guild:guild-1|clan:CLANA",
      visibleWeight: 200000,
      visibleSource: "ExternalPlayerWeightCurrent",
      memberRowPresent: true,
      memberWeight: 140000,
      memberClanWeightSubmitDate: sourceObservedAt,
      memberIngestedAt,
      catalogWeight: 190000,
      catalogIngestedAt,
      deferredWeight: 150000,
      externalWeight: 200000,
      externalRecordedAt: new Date("2026-04-05T00:00:00.000Z"),
      playerCurrentWeight: 130000,
      playerCurrentRecordedAt: new Date("2026-03-30T00:00:00.000Z"),
    });

    expect(trace).toMatchObject({
      visible: { weight: 200000, source: "ExternalPlayerWeightCurrent" },
      shadow: { weight: 150000, source: "WeightInputDeferment" },
      difference: "value_and_source",
    });
    expect(trace.candidates).toContainEqual(expect.objectContaining({
      source: "FwaClanMemberCurrent",
      sourceObservedAt,
      sourceObservedAtScope: "clan",
      recordedAt: memberIngestedAt,
      recordedAtKind: "ingested",
      provenance: "clan_scope_only",
    }));
    expect(trace.candidates).toContainEqual(expect.objectContaining({
      source: "WeightInputDeferment",
      sourceObservedAt: null,
      recordedAt: null,
      provenance: "unknown",
    }));
    expect(trace.candidates).toContainEqual(expect.objectContaining({
      source: "ExternalPlayerWeightCurrent",
      sourceObservedAt: null,
      recordedAtKind: "manual_entry",
      provenance: "cache_only",
    }));
    expect(trace.candidates).toContainEqual(expect.objectContaining({
      source: "FwaPlayerCatalog",
      sourceObservedAt: null,
      recordedAt: catalogIngestedAt,
      recordedAtKind: "ingested",
      provenance: "unknown",
    }));
  });

  it("uses catalog only when there is no current member row and does not call ingest time an observation", () => {
    const trace = traceWeightResolutionShadow({
      guildId: "guild-1",
      clanTag: CLAN,
      visibleWeight: 190000,
      visibleSource: "FwaPlayerCatalog",
      memberRowPresent: false,
      memberWeight: null,
      memberClanWeightSubmitDate: null,
      memberIngestedAt: null,
      catalogWeight: 165000,
      catalogIngestedAt,
      deferredWeight: null,
      externalWeight: 220000,
      externalRecordedAt: sourceObservedAt,
      playerCurrentWeight: 130000,
      playerCurrentRecordedAt: new Date("2026-03-30T00:00:00.000Z"),
    });

    expect(trace.shadow).toEqual({ weight: 165000, source: "FwaPlayerCatalog" });
    expect(trace.candidates).toContainEqual(expect.objectContaining({
      source: "FwaPlayerCatalog",
      sourceObservedAt: null,
      recordedAt: catalogIngestedAt,
      recordedAtKind: "ingested",
      provenance: "unknown",
    }));
  });

  it.each([
    { fwa: 140000, defer: 150000, expectedWeight: 150000, expectedSource: "WeightInputDeferment" },
    { fwa: 150000, defer: 150000, expectedWeight: 150000, expectedSource: "FwaClanMemberCurrent" },
    { fwa: 160000, defer: 150000, expectedWeight: 160000, expectedSource: "FwaClanMemberCurrent" },
    { fwa: null, defer: null, expectedWeight: 220000, expectedSource: "ExternalPlayerWeightCurrent" },
  ])("shadows the FWA >= active defer resolution rule ($fwa vs $defer)", ({
    fwa,
    defer,
    expectedWeight,
    expectedSource,
  }) => {
    const trace = traceWeightResolutionShadow({
      guildId: "guild-1",
      clanTag: CLAN,
      deferScopeKey: "guild:guild-1|clan:CLANA",
      visibleWeight: null,
      visibleSource: null,
      memberRowPresent: true,
      memberWeight: fwa,
      memberClanWeightSubmitDate: sourceObservedAt,
      memberIngestedAt,
      catalogWeight: 190000,
      catalogIngestedAt,
      deferredWeight: defer,
      externalWeight: 220000,
      externalRecordedAt: sourceObservedAt,
      playerCurrentWeight: 130000,
      playerCurrentRecordedAt: null,
    });

    expect(trace.shadow).toEqual({ weight: expectedWeight, source: expectedSource });
  });

  it("uses authoritative FWA/defer precedence for account output and aggregates without identifiers", async () => {
    const debugSpy = vi.spyOn(dozzleConsoleSink, "debug").mockImplementation(() => undefined);
    const rows = await buildAccountsRows({
      guildId: "synthetic-guild",
      linkedNameByTag: new Map(),
      tags: [TAG],
    });

    expect(rows[0]).toMatchObject({
      tag: TAG,
      name: "Synthetic Alpha",
      weight: 150000,
      weightSource: "WeightInputDeferment",
      clanTag: CLAN,
    });
    expect(debugSpy).toHaveBeenCalledWith(expect.stringContaining(
      "accounts=1 visible_sources=WeightInputDeferment:1 shadow_sources=WeightInputDeferment:1 value_differences=0 source_differences=0 external_current_winner=0",
    ));
    const emitted = debugSpy.mock.calls.map(([message]) => String(message)).join("\n");
    expect(emitted).not.toContain(TAG);
    expect(emitted).not.toContain("Synthetic Alpha");
  });

  it("uses the shared resolver in ticket approval conflict checks", async () => {
    const debugSpy = vi.spyOn(dozzleConsoleSink, "debug").mockImplementation(() => undefined);
    const ticketService = new TicketRecruitmentService();
    const conflict = await ticketService.conflictFor("synthetic-guild", {
      playerTag: TAG,
      claimedWeight: 190000,
    } as never);

    expect(conflict).toMatchObject({ effectiveWeight: 150000, effectiveSource: "WeightInputDeferment" });
    expect(debugSpy).toHaveBeenCalledWith(expect.stringContaining("value_differences=0"));
  });

  it("does not issue the optional clan submission read when shadow mode is disabled", async () => {
    vi.stubEnv("DUSK_WEIGHT_RESOLUTION_SHADOW", "0");
    await buildAccountsRows({ guildId: "synthetic-guild", linkedNameByTag: new Map(), tags: [TAG] });
    expect(prismaMock.fwaClanCatalog.findMany).not.toHaveBeenCalled();
  });
});

describe("DB-C M2 shared resolver synthetic cases", () => {
  it.each([
    [149000, 150000, 150000, "WeightInputDeferment"],
    [150000, 150000, 150000, "FwaClanMemberCurrent"],
    [151000, 150000, 151000, "FwaClanMemberCurrent"],
  ])("applies FWA >= active defer (%i vs %i)", (fwa, defer, expected, source) => {
    const result = resolveDbcPlayerWeight({
      guildId: "g1",
      clanTag: "#CLANA",
      fwaCandidates: [{ source: "FwaClanMemberCurrent", weight: fwa, sourceContext: "#CLANA", provenance: "observed" }],
      deferments: [{ source: "WeightInputDeferment", weight: defer, scopeKey: "guild:g1|clan:CLANA", provenance: "unknown" }],
    });
    expect(result).toMatchObject({ weight: expected, source });
  });

  it.each([
    ["another clan", "#CLANB"],
    ["no clan", undefined],
  ])("does not treat a higher FWA member row from %s as current over an active defer", (_label, sourceContext) => {
    const result = resolveDbcPlayerWeight({
      guildId: "g1",
      clanTag: "#CLANA",
      fwaCandidates: [{ source: "FwaClanMemberCurrent", weight: 200000, sourceContext, provenance: "observed" }],
      deferments: [{ source: "WeightInputDeferment", weight: 150000, scopeKey: "guild:g1|clan:CLANA", provenance: "unknown" }],
    });
    expect(result).toMatchObject({ weight: 150000, source: "WeightInputDeferment" });
  });

  it("prefers clan defer over guild defer and uses only guild-wide defer without clan context", () => {
    const defers = [
      { source: "WeightInputDeferment" as const, weight: 180000, scopeKey: "guild:g1", provenance: "unknown" as const },
      { source: "WeightInputDeferment" as const, weight: 190000, scopeKey: "guild:g1|clan:CLANA", provenance: "unknown" as const },
    ];
    expect(resolveDbcPlayerWeight({ guildId: "g1", clanTag: "#CLANA", deferments: defers })).toMatchObject({ weight: 190000, source: "WeightInputDeferment" });
    expect(resolveDbcPlayerWeight({ guildId: "g1", deferments: defers })).toMatchObject({ weight: 180000, source: "WeightInputDeferment" });
    expect(resolveDbcPlayerWeight({ clanTag: "#CLANA", deferments: defers })).toMatchObject({ weight: null, source: null });
  });

  it("keeps transferred current-clan evidence ahead of old-clan evidence and excludes removed defer cache writes", () => {
    const transfer = resolveDbcPlayerWeight({
      fwaCandidates: [
        { source: "FwaClanMemberCurrent", weight: 130000, sourceContext: "#NEWCLAN", provenance: "observed" },
        { source: "FwaClanMemberCurrent", weight: 220000, sourceContext: "#OLDCLAN", provenance: "observed" },
      ],
    });
    expect(transfer).toMatchObject({ weight: 130000, sourceContext: "#NEWCLAN" });

    const afterRemoval = resolveDbcPlayerWeight({
      guildId: "g1",
      clanTag: "#CLANA",
      playerCurrent: { source: "PlayerCurrent", weight: 180000, sourceContext: "WeightInputDeferment", provenance: "recorded" },
    });
    expect(afterRemoval).toMatchObject({ weight: null, source: null });
  });

  it("allows labeled external last-known data for non-FWA accounts only when authority is absent", () => {
    const result = resolveDbcPlayerWeight({
      external: { source: "ExternalPlayerWeightCurrent", weight: 155000, observedAt: sourceObservedAt, sourceContext: "manual", provenance: "recorded" },
      playerCurrent: { source: "PlayerCurrent", weight: 160000, recordedAt: memberIngestedAt, provenance: "unknown" },
    });
    expect(result).toMatchObject({ weight: 155000, source: "ExternalPlayerWeightCurrent", observedAt: sourceObservedAt, provenance: "recorded" });
  });
});
