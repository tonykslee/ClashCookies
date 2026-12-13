/**
 * Synthetic `/compo fill` allocation benchmark. Skipped by default; run with `COMPO_FILL_BENCHMARK=1`.
 * It measures the pure allocation only (no database, no Discord), paced as the service paces it. The longest block is
 * observed from outside as the longest gap between event-loop turns. Timings are machine-dependent and not asserted.
 */
import { describe, expect, it } from "vitest";
import { allocateCompoFill, createCompoFillPause } from "../src/helper/compoFillAllocation";
import { referencePopulation, syntheticRosters } from "./helpers/compoCompletionFixture";
import { alliance, CASES } from "./helpers/compoFillBenchmarkFixture";

describe.runIf(Boolean(process.env.COMPO_FILL_BENCHMARK))("compo fill allocation benchmark", () => {
  it.each(CASES)("$label", async ({ label, references, ...shape }) => {
    const population = referencePopulation(syntheticRosters(references, 11));
    const input = alliance({ ...shape, seed: 5 });
    let longest = 0;
    let running = true;
    const started = performance.now();
    let last = started;
    const tick = () => {
      const now = performance.now();
      longest = Math.max(longest, now - last);
      last = now;
      if (running) setImmediate(tick);
    };
    setImmediate(tick);
    const result = await allocateCompoFill({ population, ...input, pause: createCompoFillPause() });
    running = false;
    longest = Math.max(longest, performance.now() - last);
    const pairs = result.moves.filter((move) => move.coordination?.role === "transfer").length;
    process.stdout.write(
      `[benchmark] ${label}: ${Math.round(performance.now() - started)}ms, longest block ${Math.round(longest)}ms, ` +
        `moves=${result.moves.length} pairs=${pairs}\n`,
    );
    expect(result.moves.length).toBeGreaterThan(0);
  }, 600_000);
});
