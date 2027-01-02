import { afterEach, describe, expect, it, vi } from "vitest";
import { formatTopWarWeightNoteField, formatTopWarWeightNoteLines, listTopWarWeightNoteGroups } from "../src/helper/topWarWeightAverage";
import type { DbcWeightResolution } from "../src/helper/effectiveWeightResolution";
import { fwaWeightCatalogService } from "../src/services/FwaWeightCatalogService";
import { loadWeightRecordedDates } from "../src/services/weightRecordedDate";

const now = new Date("2027-01-20T00:00:00.000Z");
const daysAgo = (days: number) => new Date(now.getTime() - days * 24 * 60 * 60 * 1000);

const lines = (members: Parameters<typeof listTopWarWeightNoteGroups>[0], target: number) =>
  formatTopWarWeightNoteLines(listTopWarWeightNoteGroups(members, target, now));

describe("top war weight note", () => {
  it("stays silent when every member is weighted and counted weights are at most 10 days old", () => {
    expect(lines([{ playerTag: "#PYYY", weight: 100, recordedAt: daysAgo(10) }], 15)).toEqual([]);
  });

  it("names old and undated top members and every unweighted member, ignoring lower weights", () => {
    expect(
      lines(
        [
          { playerTag: "#PYYY", playerName: "Old_one", weight: 300, recordedAt: daysAgo(11) },
          { playerTag: "#YYYY", playerName: "Undated", weight: 200 },
          { playerTag: "#LYYY", playerName: "Low", weight: 100, recordedAt: daysAgo(90) },
          { playerTag: "#QYYY", weight: null },
        ],
        2,
      ),
    ).toEqual([
      "⚠️ Unweighted (1): #QYYY",
      "⚠️ Top weights over 10 days old (1): Old\\_one",
      "⚠️ Top weights with unknown date (1): Undated",
    ]);
  });

  it("fills a tied last slot with the freshest member and never names more than the target", () => {
    const members = [
      { playerTag: "#PYYY", playerName: "Stale", weight: 100, recordedAt: daysAgo(30) },
      { playerTag: "#YYYY", playerName: "Fresh", weight: 100, recordedAt: daysAgo(1) },
      { playerTag: "#LYYY", playerName: "Undated", weight: 100 },
    ];
    expect(lines(members, 1)).toEqual([]);
    expect(lines(members, 2)).toEqual(["⚠️ Top weights over 10 days old (1): Stale"]);
  });

  it("splits long lists into lines and keeps the roster field within Discord's limit", () => {
    const groups = [{ label: "Unweighted", names: Array.from({ length: 200 }, (_, index) => `Member number ${index}`) }];

    const split = formatTopWarWeightNoteLines(groups);
    expect(split.every((line) => line.length <= 901)).toBe(true);
    expect(split.join(" ")).toContain("Member number 199");

    const field = formatTopWarWeightNoteField(groups);
    expect(field.length).toBeLessThanOrEqual(1024);
    expect(field).toMatch(/Unweighted \(200\): Member number 0, .*\+\d+ more$/);
  });
});

describe("loadWeightRecordedDates", () => {
  afterEach(() => vi.restoreAllMocks());

  const resolution = (source: DbcWeightResolution["source"], patch: Partial<DbcWeightResolution> = {}): DbcWeightResolution => ({
    weight: 100,
    source,
    observedAt: null,
    recordedAt: daysAgo(0),
    sourceContext: null,
    provenance: "unknown",
    status: "last_known",
    ...patch,
  });

  it("uses recording dates and never a copy or sync time", async () => {
    const lookup = vi.spyOn(fwaWeightCatalogService, "getWeightAges").mockResolvedValue(
      new Map([["2QG2", { clanTag: "2QG2", weightSubmitDate: daysAgo(12), ageDays: 12, ageText: "12d" }]]),
    );
    const dates = await loadWeightRecordedDates(
      new Map([
        ["member", resolution("FwaClanMemberCurrent", { sourceContext: "#2QG2" })],
        ["unsubmitted", resolution("FwaClanMemberOffClan", { sourceContext: "#PYYY" })],
        ["manual", resolution("ExternalPlayerWeightCurrent", { observedAt: daysAgo(3) })],
        ["deferred", resolution("WeightInputDeferment", { observedAt: daysAgo(40), recordedAt: daysAgo(4) })],
        ["catalog", resolution("FwaPlayerCatalog")],
        ["cached", resolution("PlayerCurrent", { observedAt: daysAgo(0) })],
        ["cwl", resolution("FwaPlayerCatalog")],
      ]),
      new Map([
        ["cwl", [{ clanTag: "#2QG2", weight: 100 }]],
        ["catalog", [{ clanTag: "#2QG2", weight: 99 }]],
      ]),
      now,
    );

    expect(lookup).toHaveBeenCalledTimes(1);
    expect(dates).toEqual(new Map([["member", daysAgo(12)], ["manual", daysAgo(3)], ["deferred", daysAgo(4)], ["cwl", daysAgo(12)]]));
  });
});
