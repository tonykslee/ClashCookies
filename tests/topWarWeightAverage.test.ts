import { describe, expect, it } from "vitest";
import { formatTopWarWeightSummary, summarizeTopCwlSpinWeights, summarizeTopWarWeights } from "../src/helper/topWarWeightAverage";

const member = (playerTag: string, weight: number | null) => ({ playerTag, weight });
const tag = (index: number) => `#${"PYLQGRJCUV0289"[Math.floor(index / 14)]}${"PYLQGRJCUV0289"[index % 14]}YYY`;

describe("summarizeTopWarWeights", () => {
  it("selects the configured top 15 regardless of the roster capacity", () => {
    const result = summarizeTopWarWeights(
      Array.from({ length: 18 }, (_, index) => member(tag(index), (18 - index) * 10_000)),
      15,
    );

    expect(result).toEqual({ target: 15, memberCount: 18, knownCount: 18, selectedCount: 15, average: 110_000, partial: false });
  });

  it("selects the top 30 from a larger registered cohort", () => {
    const result = summarizeTopWarWeights(
      Array.from({ length: 35 }, (_, index) => member(tag(index), (35 - index) * 1_000)),
      30,
    );

    expect(result).toEqual({ target: 30, memberCount: 35, knownCount: 35, selectedCount: 30, average: 20_500, partial: false });
  });

  it("keeps unknown weights out of the average and marks ranking coverage partial", () => {
    const result = summarizeTopWarWeights([member("#PYYY", 200), member("#YYYY", null), member("#LYYY", 100)], 2);

    expect(result).toEqual({ target: 2, memberCount: 3, knownCount: 2, selectedCount: 2, average: 150, partial: true });
  });

  it("treats an observed zero as known and deduplicates player tags", () => {
    const result = summarizeTopWarWeights([member("#pyyy", 0), member("#PYYY", 90), member("#YYYY", 60)], 2);

    expect(result).toEqual({ target: 2, memberCount: 2, knownCount: 2, selectedCount: 2, average: 30, partial: false });
  });

  it("returns no average when every weight is unknown", () => {
    expect(summarizeTopWarWeights([member("#PYYY", null)], 15)).toEqual({
      target: 15,
      memberCount: 1,
      knownCount: 0,
      selectedCount: 0,
      average: null,
      partial: true,
    });
  });

  it("includes registered reserves who have not appeared in a round, with the actual war size", () => {
    const result = summarizeTopCwlSpinWeights({
      registeredPlayerTags: ["#PYYY", "#YYYY", "#LYYY"],
      warSize: 15,
      members: [
        { playerTag: "#PYYY", weight: 200_000 },
        { playerTag: "#YYYY", weight: 180_000 },
        { playerTag: "#LYYY", weight: 999_000 },
      ],
    });

    expect(result).toEqual({ available: true, summary: { target: 15, memberCount: 3, knownCount: 3, selectedCount: 3, average: 459_666.6666666667, partial: true } });
  });

  it("uses only exact registered identities and excludes members only seen in other rosters", () => {
    const result = summarizeTopCwlSpinWeights({
      registeredPlayerTags: ["#PYYY", "#YYYY"],
      warSize: 2,
      members: [
        { playerTag: "#PYYY", weight: 200_000 },
        { playerTag: "#YYYY", weight: 180_000 },
        { playerTag: "#LYYY", weight: 999_000 },
      ],
    });

    expect(result).toEqual({ available: true, summary: { target: 2, memberCount: 2, knownCount: 2, selectedCount: 2, average: 190_000, partial: false } });
  });

  it("uses the actual war size when the registered league-group cohort is larger", () => {
    const registeredPlayerTags = Array.from({ length: 18 }, (_, index) => tag(index));
    const result = summarizeTopCwlSpinWeights({
      registeredPlayerTags,
      warSize: 15,
      members: registeredPlayerTags.map((playerTag, index) => ({ playerTag, weight: (18 - index) * 10_000 })),
    });

    expect(result).toEqual({ available: true, summary: { target: 15, memberCount: 18, knownCount: 18, selectedCount: 15, average: 110_000, partial: false } });
  });

  it("requires a proven exact registration identity set and actual war size", () => {
    expect(summarizeTopCwlSpinWeights({ registeredPlayerTags: null, warSize: 15, members: [] })).toEqual({ available: false, reason: "registration_unavailable" });
    expect(summarizeTopCwlSpinWeights({ registeredPlayerTags: ["#PYYY", "not-a-tag"], warSize: 15, members: [ { playerTag: "#PYYY", weight: 200_000 } ] })).toEqual({ available: false, reason: "registration_unavailable" });
    expect(summarizeTopCwlSpinWeights({ registeredPlayerTags: ["#PYYY"], warSize: null, members: [ { playerTag: "#PYYY", weight: 200_000 } ] })).toEqual({ available: false, reason: "war_size_unavailable" });
  });

  it("marks averages partial when fewer than the target number of registered members have weights", () => {
    const result = summarizeTopCwlSpinWeights({
      registeredPlayerTags: ["#PYYY", "#YYYY", "#LYYY"],
      warSize: 15,
      members: [
        { playerTag: "#PYYY", weight: 200_000 },
        { playerTag: "#YYYY", weight: 180_000 },
        { playerTag: "#LYYY", weight: null },
      ],
    });

    expect(result).toEqual({ available: true, summary: { target: 15, memberCount: 3, knownCount: 2, selectedCount: 2, average: 190_000, partial: true } });
    expect(formatTopWarWeightSummary(result.summary)).toContain("2/15 target slots weighted");
    expect(formatTopWarWeightSummary(result.summary)).toContain("2/3 members weighted");
  });

  it("labels partial known-only results and avoids a false top-N claim", () => {
    const partial = summarizeTopWarWeights([member("#PYYY", 200), member("#YYYY", null)], 1);
    const allMembersFit = summarizeTopWarWeights([member("#PYYY", 200), member("#YYYY", null)], 15);

    expect(formatTopWarWeightSummary(partial)).toContain("known avg weight: 0.2k (unknowns may change ranking; 1/2 members weighted)");
    expect(formatTopWarWeightSummary(allMembersFit)).toContain("1/15 target slots weighted");
    expect(formatTopWarWeightSummary(allMembersFit)).toContain("some weights unknown; 1/2 members weighted");
    expect(formatTopWarWeightSummary(allMembersFit)).not.toContain("unknowns may change ranking");
  });

  it("rounds the mean to one tenth of a thousand for compact display", () => {
    const result = summarizeTopWarWeights([member("#PYYY", 185_440), member("#YYYY", 185_450)], 2);

    expect(result.average).toBe(185_445);
  });
});
