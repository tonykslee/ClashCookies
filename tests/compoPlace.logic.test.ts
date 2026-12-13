import { describe, expect, it } from "vitest";
import {
  parseWeightInputForTest,
} from "../src/commands/Compo";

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
});
