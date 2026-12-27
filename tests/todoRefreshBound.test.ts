import { describe, expect, it } from "vitest";
import { takeRotating } from "../src/services/TodoSnapshotService";

describe("to-do background refresh bound", () => {
  it("keeps each cycle within the limit and reaches every account in turn", () => {
    const tags = ["#A", "#B", "#C", "#D", "#E"];
    expect(takeRotating(tags, 0, 5)).toEqual(tags);
    const turns = [0, 2, 4].map((offset) => takeRotating(tags, offset, 2));
    expect(turns).toEqual([["#A", "#B"], ["#C", "#D"], ["#E", "#A"]]);
  });
});
