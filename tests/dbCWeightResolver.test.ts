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
      fwaCandidates: [{ source: "FwaClanMemberCurrent", weight: fwa, provenance: "observed" }],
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
});
