import { describe, expect, it } from "vitest";
import { resolveDbcPlayerWeight } from "../src/helper/effectiveWeightResolution";

describe("DB-C M2 weight resolver", () => {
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

  it("keeps clan scope ahead of guild scope and requires an explicit guild for the fallback", () => {
    const deferments = [
      { source: "WeightInputDeferment" as const, weight: 180000, scopeKey: "guild:g1", provenance: "unknown" as const },
      { source: "WeightInputDeferment" as const, weight: 190000, scopeKey: "guild:g1|clan:CLANA", provenance: "unknown" as const },
    ];
    expect(resolveDbcPlayerWeight({ guildId: "g1", clanTag: "#CLANA", deferments })).toMatchObject({ weight: 190000 });
    expect(resolveDbcPlayerWeight({ guildId: "g1", deferments })).toMatchObject({ weight: 180000 });
    expect(resolveDbcPlayerWeight({ clanTag: "#CLANA", deferments })).toMatchObject({ weight: null, source: null });
  });

  it("does not resurrect a removed defer cached in PlayerCurrent, but allows labeled cache fallback", () => {
    expect(resolveDbcPlayerWeight({
      guildId: "g1",
      playerCurrent: { source: "PlayerCurrent", weight: 180000, sourceContext: "WeightInputDeferment", provenance: "recorded" },
    })).toMatchObject({ weight: null, source: null });
    expect(resolveDbcPlayerWeight({
      external: { source: "ExternalPlayerWeightCurrent", weight: 155000, observedAt: new Date("2026-04-01Z"), sourceContext: "manual", provenance: "recorded" },
      playerCurrent: { source: "PlayerCurrent", weight: 160000, provenance: "unknown" },
    })).toMatchObject({ weight: 155000, source: "ExternalPlayerWeightCurrent", provenance: "recorded" });
  });

  it("selects only the requested clan's member row and marks another clan's row as last-known", () => {
    const candidates = [
      { source: "FwaClanMemberCurrent" as const, weight: 260000, sourceContext: "#CLANB", provenance: "unknown" as const },
      { source: "FwaClanMemberCurrent" as const, weight: 170000, sourceContext: "#CLANA", provenance: "unknown" as const },
    ];
    expect(resolveDbcPlayerWeight({ clanTag: "CLANA", fwaCandidates: candidates })).toMatchObject({ weight: 170000, source: "FwaClanMemberCurrent", status: "current", sourceContext: "#CLANA" });
    expect(resolveDbcPlayerWeight({ clanTag: "CLANC", fwaCandidates: [candidates[0]] })).toMatchObject({ weight: 260000, source: "FwaClanMemberOffClan", status: "last_known", sourceContext: "#CLANB" });
  });

  it("does not let last-known catalog data override an active defer", () => {
    expect(resolveDbcPlayerWeight({
      guildId: "g1",
      clanTag: "CLANA",
      fwaCandidates: [{ source: "FwaPlayerCatalog", weight: 260000, provenance: "unknown" }],
      deferments: [{ source: "WeightInputDeferment", weight: 180000, scopeKey: "guild:g1|clan:CLANA", provenance: "unknown" }],
    })).toMatchObject({ weight: 180000, source: "WeightInputDeferment", status: "deferred" });
  });

  it("rejects only ambiguous PlayerCurrent values matching retired defer weights", () => {
    expect(resolveDbcPlayerWeight({ playerCurrent: { source: "PlayerCurrent", weight: 180000, provenance: "unknown" }, legacyDeferWeights: [180000] })).toMatchObject({ weight: null, status: "unknown" });
    expect(resolveDbcPlayerWeight({ playerCurrent: { source: "PlayerCurrent", weight: 181000, provenance: "unknown" }, legacyDeferWeights: [180000] })).toMatchObject({ weight: 181000, source: "PlayerCurrent", status: "last_known" });
    expect(resolveDbcPlayerWeight({ playerCurrent: { source: "PlayerCurrent", weight: 180000, sourceContext: "manual-import", provenance: "recorded" }, legacyDeferWeights: [180000] })).toMatchObject({ weight: 180000, source: "PlayerCurrent", status: "last_known" });
  });
});
