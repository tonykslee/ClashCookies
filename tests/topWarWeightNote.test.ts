import { afterEach, describe, expect, it, vi } from "vitest";
import { formatTopWarWeightNote } from "../src/helper/topWarWeightAverage";
import type { DbcWeightResolution } from "../src/helper/effectiveWeightResolution";
import { fwaWeightCatalogService } from "../src/services/FwaWeightCatalogService";
import { loadWeightRecordedDates } from "../src/services/weightRecordedDate";

const now = new Date("2027-01-20T00:00:00.000Z");
const daysAgo = (days: number) => new Date(now.getTime() - days * 24 * 60 * 60 * 1000);

describe("formatTopWarWeightNote", () => {
  it("stays silent when every member is weighted and counted weights are at most 10 days old", () => {
    expect(formatTopWarWeightNote([{ playerTag: "#PYYY", weight: 100, recordedAt: daysAgo(10) }], 15, now)).toBeNull();
  });

  it("counts old and undated top weights and every unweighted member, ignoring lower weights", () => {
    const note = formatTopWarWeightNote(
      [
        { playerTag: "#PYYY", weight: 300, recordedAt: daysAgo(11) },
        { playerTag: "#YYYY", weight: 200 },
        { playerTag: "#LYYY", weight: 100, recordedAt: daysAgo(90) },
        { playerTag: "#QYYY", weight: null },
      ],
      2,
      now,
    );
    expect(note).toBe("⚠️ 1 top weight over 10 days old · 1 top weight with unknown date · 1 unweighted member");
  });

  it("checks every member tied with the last counted weight", () => {
    const members = [
      { playerTag: "#PYYY", weight: 100, recordedAt: daysAgo(1) },
      { playerTag: "#YYYY", weight: 100, recordedAt: daysAgo(30) },
    ];
    expect(formatTopWarWeightNote(members, 1, now)).toBe("⚠️ 1 top weight over 10 days old");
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
        ["deferred", resolution("WeightInputDeferment", { observedAt: daysAgo(4) })],
        ["catalog", resolution("FwaPlayerCatalog")],
        ["cached", resolution("PlayerCurrent", { observedAt: daysAgo(0) })],
      ]),
      now,
    );

    expect(lookup).toHaveBeenCalledTimes(1);
    expect(dates).toEqual(new Map([["member", daysAgo(12)], ["manual", daysAgo(3)], ["deferred", daysAgo(4)]]));
  });
});
