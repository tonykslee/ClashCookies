import type { CompoAdviceReadyResult } from "../../src/services/CompoAdviceService";

/** One rendered-ready advice result, without a reference unless the caller supplies one. */
export function readyAdvice(overrides: Partial<CompoAdviceReadyResult> = {}): CompoAdviceReadyResult {
  return {
    kind: "ready",
    mode: "actual",
    trackedClanTags: ["#AAA111"],
    trackedClanChoices: [{ tag: "#AAA111", name: "Alpha Clan" }],
    clanTag: "#AAA111",
    clanName: "Alpha Clan",
    roster: {
      mode: "actual",
      membership: "confirmed",
      memberCount: 49,
      resolvedWeight: 7_350_000,
      weightGroups: [{ label: "TH15", count: 49 }],
      unknownWeightCount: 2,
      unclassifiedWeightCount: 0,
      fallbackWeightCount: 0,
      deferredWeightCount: 0,
      estimatedWeightCount: 0,
      rushedCount: 0,
    },
    reference: { status: "UNAVAILABLE", ageDays: null, reason: "not_activated" },
    completion: null,
    warScore: null,
    warSnapshotConsistent: true,
    playerNames: {},
    refreshLine: "RAW Data last refreshed: <t:1709900000:F>",
    memberWeights: [],
    target: null,
    partialWeightRange: null,
    partialTotalRange: null,
    partialAdviceStable: true,
    ...overrides,
  };
}
