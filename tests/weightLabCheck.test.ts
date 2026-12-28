import { describe, expect, it } from "vitest";
import { WEIGHT_CHECK_MODEL, compareWithVillage, resolveStoredWeight, totalWarWeight, villageUpgradePoints } from "../src/services/weightLabCheck";
import { WEIGHT_CHECK_POINTS } from "../src/services/weightLabCheckPoints";
// @ts-expect-error The website module is plain JavaScript without declarations.
import { items } from "../ops/weights/weight-data.mjs";

const village = { buildings: [{ data: 1000001, lvl: 15 }, { data: 1000009, lvl: 20, cnt: 8 }], traps: [{ data: 12000000, lvl: 8, cnt: 5 }] };

describe("Weight Lab weight check", () => {
  it("turns a saved storage reading into the total once, and leaves totals alone", () => {
    expect(totalWarWeight(33_800, 17)).toBe(169_000);
    expect(totalWarWeight(totalWarWeight(33_800, 17), 17)).toBe(169_000);
    expect(totalWarWeight(38_001, 17)).toBe(38_001);
    expect(totalWarWeight(33_800, 8)).toBe(33_800);
    expect(totalWarWeight(14_000, 9)).toBe(70_000);
    expect(totalWarWeight(33_800, 11)).toBe(33_800);
  });

  it("honors persisted input mode and marks ambiguous legacy storage inference", () => {
    expect(totalWarWeight(14_000, 9, "total")).toBe(14_000);
    expect(totalWarWeight(14_000, 9, "auto")).toBe(70_000);
    expect(totalWarWeight(14_000, 9, "storage")).toBe(70_000);
    expect(totalWarWeight(10_000, 8, "storage")).toBe(40_000);
    expect(resolveStoredWeight(14_000, 9, null)).toEqual({ total: 70_000, storageReading: true, ambiguousLegacy: true });
    expect(resolveStoredWeight(14_000, 9, "total")).toEqual({ total: 14_000, storageReading: false, ambiguousLegacy: false });
  });

  it("copies exactly the website's defense, trap and wall upgrade points", () => {
    const expected = Object.fromEntries(
      (Object.values(items) as Array<{ id: number; category: string; staticWeight: Record<string, number> }>)
        .filter((item) => ["defense", "trap", "wall"].includes(item.category))
        .map((item) => [item.id, { ...item.staticWeight }]),
    );
    expect(WEIGHT_CHECK_POINTS).toEqual(expected);
  });

  it("counts standing defenses and traps, skips unfinished ones and refuses unknown levels", () => {
    const points = 8 * WEIGHT_CHECK_POINTS[1000009]![20]! + 5 * WEIGHT_CHECK_POINTS[12000000]![8]!;
    expect(villageUpgradePoints(village)).toBe(points);
    expect(villageUpgradePoints({ ...village, buildings: [...village.buildings, { data: 1000009, lvl: 0 }] })).toBe(points);
    expect(villageUpgradePoints({ buildings: [{ data: 1000009, lvl: 99 }] })).toBeNull();
  });

  it("passes a weight within the tolerance of the fitted line, only at tested Town Halls", () => {
    const estimate = WEIGHT_CHECK_MODEL.starts[15]! + WEIGHT_CHECK_MODEL.slope * villageUpgradePoints(village)!;
    expect(compareWithVillage(village, 15, Math.round(estimate))).toBeNull();
    expect(compareWithVillage(village, 15, Math.floor(estimate + 2000))).toBeNull();
    expect(compareWithVillage(village, 15, Math.ceil(estimate - 2000))).toBeNull();
    expect(compareWithVillage(village, 15, Math.ceil(estimate + 2001))).toBe("too_far");
    expect(compareWithVillage(village, 15, Math.floor(estimate - 2001))).toBe("too_far");
    for (const townHall of [13, 14, 16, 19]) expect(compareWithVillage(village, townHall, Math.round(estimate))).toBe("unsupported_town_hall");
  });
});
