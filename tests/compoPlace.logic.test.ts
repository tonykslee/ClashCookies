import { describe, expect, it } from "vitest";
import {
  parseWeightInputForTest,
} from "../src/commands/Compo";
import { buildCompoPlaceEmbedForTest } from "../src/services/CompoPlaceService";

describe("/compo helpers", () => {
  it("accepts only integer /compo place weights", () => {
    expect(parseWeightInputForTest("145000")).toBe(145000);
    expect(parseWeightInputForTest("145,000")).toBe(145000);
    expect(parseWeightInputForTest("145k")).toBe(145000);
    expect(parseWeightInputForTest("145.5k")).toBe(145500);
    expect(parseWeightInputForTest("145000.5")).toBeNull();
    expect(parseWeightInputForTest("181000")).toBe(181000);
    expect(parseWeightInputForTest("190000")).toBe(190000);
    expect(parseWeightInputForTest("")).toBeNull();
    expect(parseWeightInputForTest("abc")).toBeNull();
  });

  it("builds a placement embed with stable section names", () => {
    const embed = buildCompoPlaceEmbedForTest({
      inputWeight: 145000,
      bucket: "TH15",
      recommended: [
        {
          clanName: "Red Riders-war",
          clanTag: "#R8R8",
          totalWeight: 8100000,
          targetBand: 8100000,
          missingCount: 0,
          remainingToTarget: 0,
          bucketDeltaByHeader: {},
          liveMemberCount: 50,
          vacancySlots: 0,
          hasVacancy: false,
          delta: -2,
        },
      ],
      vacancyList: [
        {
          clanName: "Zero Gravity-war",
          clanTag: "#ZG99",
          totalWeight: 8100000,
          targetBand: 8100000,
          missingCount: 0,
          remainingToTarget: 0,
          bucketDeltaByHeader: {},
          liveMemberCount: 50,
          vacancySlots: 0,
          hasVacancy: false,
        },
      ],
      compositionList: [
        {
          clanName: "The Winners Club-war",
          clanTag: "#TWC1",
          totalWeight: 8100000,
          targetBand: 8100000,
          missingCount: 0,
          remainingToTarget: 0,
          bucketDeltaByHeader: {},
          liveMemberCount: 50,
          vacancySlots: 0,
          hasVacancy: false,
          delta: -4,
        },
      ],
      refreshLine: "Persisted WAR data last refreshed: (not available)",
    }).toJSON();

    expect(embed.title).toBe("Compo Placement Suggestions");
    expect(embed.description).toContain("Mode: **ACTUAL Auto-Detect**");
    expect(embed.description).toContain("Deltas: **resolved roster vs HeatMapRef**");
    expect(embed.description).toContain("Weight: **145,000**");
    expect(embed.description).toContain("Bucket: **TH15**");
    expect(embed.fields?.map((field) => field.name)).toEqual([
      "Recommended",
      "Vacancy",
      "Composition",
    ]);
    expect(embed.fields?.[0]?.value).toContain("Red Riders");
    expect(embed.fields?.[0]?.value).not.toContain("-war");
    expect(embed.fields?.[0]?.value).toContain("needs 2 TH15");
    expect(embed.fields?.[1]?.value).toContain("ZG");
    expect(embed.fields?.[1]?.value).toContain("50/50");
    expect(embed.fields?.[2]?.value).toContain("The Winners Club");
    expect(embed.fields?.[2]?.value).not.toContain("-war");
    expect(embed.fields?.[2]?.value).toContain("-4");
  });

});
