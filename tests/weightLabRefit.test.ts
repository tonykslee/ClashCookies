import { describe, expect, it } from "vitest";
import { proposeRefit, type RefitPair } from "../src/services/weightLabRefit";

const current = { slope: 0.1, starts: { 17: 101_000 } };
/** Weights on a true line 1,000 below `current`, with a little scatter. */
const onLine = (townHall: number, start: number, accounts: number, first = 0): RefitPair[] =>
  Array.from({ length: accounts }, (_, i) => ({ account: first + i, townHall, points: 500_000 + i * 10_000, weight: start + (500_000 + i * 10_000) * 0.1 + (i % 2 ? 100 : -100) }));

describe("weight line refit", () => {
  it("accepts a line that does better on left-out accounts", () => {
    const result = proposeRefit(onLine(17, 100_000, 8), current);
    expect(result).toMatchObject({ accepted: true, rejected: null, dropped: 0 });
    expect(result.model!.slope).toBeCloseTo(0.1, 2);
    expect(result.candidate!.meanMiss).toBeLessThan(result.current!.meanMiss);
  });

  it("drops wild weights and Town Halls that do not fit", () => {
    const scattered = onLine(16, 100_000, 6, 20).map((p, i) => ({ ...p, weight: p.weight + (i % 2 ? 4_000 : -4_000) }));
    const result = proposeRefit([...onLine(17, 100_000, 8), ...scattered, { account: 99, townHall: 17, points: 550_000, weight: 180_000 }], current);
    expect(result.dropped).toBe(1);
    expect(Object.keys(result.model!.starts)).toEqual(["17"]);
    expect(result.accepted).toBe(true);
  });

  it("keeps the current line when the new one is no better or loses a Town Hall", () => {
    expect(proposeRefit(onLine(17, 101_000, 8), { slope: 0.1, starts: { 17: 101_000 } }).rejected).toBe("not_better");
    expect(proposeRefit(onLine(17, 100_000, 2), current)).toMatchObject({ accepted: false, rejected: "would_drop_town_hall", lostTownHalls: [17] });
  });
});
