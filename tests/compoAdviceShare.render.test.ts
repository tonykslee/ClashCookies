/** Purpose: how the similar share is printed beside its health label, and that Details never cuts the evidence. */
import { describe, expect, it } from "vitest";
import { buildCompoAdviceDetailFields, buildCompoAdviceFields } from "../src/helper/compoAdviceRender";
import { readyAdvice } from "./helpers/compoAdviceResultFixture";

const view = (similarCount: number, referenceCount: number) => ({
  ...readyAdvice({ mode: "war" }),
  reference: {
    status: "ELIGIBLE" as const,
    ageDays: 1,
    rosterCount: referenceCount,
    totalWeightRange: null,
    dataDateIso: "2026-12-10T00:00:00.000Z",
    publishedAtIso: null,
    bands: [],
  },
  warScore: {
    status: "SCORED" as const,
    score: 0.5,
    similarCount,
    similarShare: similarCount / referenceCount,
    referenceCount,
    context: { totalWeight: 1, totalWeightDeltaFromMedian: 0, topTenMeanWeight: 1, topTenMeanDeltaFromMedian: 0 },
  } as never,
  fwaStatsUrl: null,
  includePlayerNames: true,
});

describe("similar share", () => {
  it.each([
    [1199, 4000, "Comfortable", "29.9%"],
    [6, 20, "Strong", "30.0%"],
    [339, 2000, "Caution", "16.9%"],
    [17, 100, "Comfortable", "17.0%"],
    [159, 2000, "Concern", "7.9%"],
    [2, 25, "Caution", "8.0%"],
  ])("never rounds %i of %i across a threshold", (count, of, label, printed) => {
    const health = buildCompoAdviceFields(view(count, of))[0]!.value;
    expect(health).toContain(`**${label}**`);
    expect(health).toContain(`(${printed})`);
  });
});

describe("Details length budget", () => {
  it("keeps the evidence when the player lists are very long", () => {
    const tags = Array.from({ length: 6 }, (_, index) => `#P${index}`);
    const base = view(1, 10);
    const fields = buildCompoAdviceDetailFields({
      ...base,
      roster: { ...base.roster, estimatedWeightCount: 3 },
      playerNames: Object.fromEntries(tags.map((tag) => [tag, "N".repeat(2_000)])),
    });
    expect(fields.map((field) => field.name)).toEqual(
      expect.arrayContaining(["Composition health", "Check before acting", "Roster evidence", "Reference and health guide"]),
    );
  });
});
