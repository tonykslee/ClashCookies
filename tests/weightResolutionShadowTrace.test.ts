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
  listOpenDeferredWeightsByClanAndPlayerTags: vi.fn(),
}));

vi.mock("../src/prisma", () => ({ prisma: prismaMock }));
vi.mock("../src/services/PlayerCurrentService", async () => {
  const actual = await vi.importActual<typeof import("../src/services/PlayerCurrentService")>(
    "../src/services/PlayerCurrentService",
  );
  return { ...actual, playerCurrentService: playerCurrentServiceMock };
});
vi.mock("../src/services/WeightInputDefermentService", async () => {
  const actual = await vi.importActual<typeof import("../src/services/WeightInputDefermentService")>(
    "../src/services/WeightInputDefermentService",
  );
  return {
    ...actual,
    listOpenDeferredWeightsByClanAndPlayerTags:
      defermentServiceMock.listOpenDeferredWeightsByClanAndPlayerTags,
  };
});

import { dozzleConsoleSink } from "../src/helper/dozzleLogger";
import { buildAccountsRows } from "../src/services/AccountRowsService";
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
  defermentServiceMock.listOpenDeferredWeightsByClanAndPlayerTags.mockResolvedValue(
    new Map([[CLAN, new Map([[TAG, 150000]])]]),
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
    { fwa: null, defer: null, expectedWeight: null, expectedSource: null },
  ])("shadows the FWA >= active defer resolution rule ($fwa vs $defer)", ({
    fwa,
    defer,
    expectedWeight,
    expectedSource,
  }) => {
    const trace = traceWeightResolutionShadow({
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

  it("uses FWA at or above active defer in the shadow while leaving account output unchanged", async () => {
    const debugSpy = vi.spyOn(dozzleConsoleSink, "debug").mockImplementation(() => undefined);
    const rows = await buildAccountsRows({
      guildId: "synthetic-guild",
      linkedNameByTag: new Map(),
      tags: [TAG],
    });

    // The visible legacy resolver still lets the external row win. Shadow output is diagnostic only.
    expect(rows[0]).toMatchObject({
      tag: TAG,
      name: "Synthetic Alpha",
      weight: 200000,
      weightSource: "ExternalPlayerWeightCurrent",
      clanTag: CLAN,
    });
    expect(debugSpy).toHaveBeenCalledWith(expect.stringContaining(
      "accounts=1 visible_sources=ExternalPlayerWeightCurrent:1 shadow_sources=WeightInputDeferment:1 value_differences=1 source_differences=1 external_current_winner=1",
    ));
    const emitted = debugSpy.mock.calls.map(([message]) => String(message)).join("\n");
    expect(emitted).not.toContain(TAG);
    expect(emitted).not.toContain("Synthetic Alpha");
  });

  it("keeps the ticket approval conflict on the existing visible account result", async () => {
    const debugSpy = vi.spyOn(dozzleConsoleSink, "debug").mockImplementation(() => undefined);
    const ticketService = new TicketRecruitmentService();
    const conflict = await ticketService.conflictFor("synthetic-guild", {
      playerTag: TAG,
      claimedWeight: 190000,
    } as never);

    expect(conflict).toMatchObject({
      conflicts: true,
      outcome: "claim_not_higher_ignored",
      effectiveWeight: 200000,
      effectiveSource: "ExternalPlayerWeightCurrent",
    });
    expect(debugSpy).toHaveBeenCalledWith(expect.stringContaining("external_current_winner=1"));
  });

  it("does not issue the optional clan submission read when shadow mode is disabled", async () => {
    vi.stubEnv("DUSK_WEIGHT_RESOLUTION_SHADOW", "0");
    await buildAccountsRows({ guildId: "synthetic-guild", linkedNameByTag: new Map(), tags: [TAG] });
    expect(prismaMock.fwaClanCatalog.findMany).not.toHaveBeenCalled();
  });
});
