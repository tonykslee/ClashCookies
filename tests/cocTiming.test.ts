import { afterEach, describe, expect, it, vi } from "vitest";
import { CoCRequestQueueService } from "../src/services/CoCRequestQueueService";
import { TelemetryIngestService } from "../src/services/telemetry/ingest";

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("Clash request timing", () => {
  it.each([
    ["success", false],
    ["failure", true],
  ])("records queue wait and provider latency as separate values on %s", async (status, fails) => {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const record = vi.spyOn(TelemetryIngestService.getInstance(), "recordApiTiming");
    const queue = new CoCRequestQueueService();
    const read = (operation: string, ms: number) =>
      queue.enqueue({
        priority: "interactive",
        source: "test",
        operation,
        detail: "tag=#SECRETTAG",
        run: async () => {
          await sleep(ms);
          if (fails) throw new Error("CoC API error 500");
        },
      });

    // The first read holds the line for 1880 ms, then 120 ms of spacing makes the second wait 2 s.
    const reads = [read("getClan", 1880), read("getPlayerRaw", 300)].map((p) => p.catch(() => undefined));
    await vi.runAllTimersAsync();
    await Promise.all(reads);

    const recorded = record.mock.calls.map(([event]) => event);
    expect(recorded.filter((e) => e.operation === "interactive_wait").map((e) => e.durationMs)).toEqual([0, 2000]);
    expect(recorded.filter((e) => e.namespace === "coc_provider")).toEqual([
      expect.objectContaining({ operation: "getClan", durationMs: 1880, status }),
      expect.objectContaining({ operation: "getPlayerRaw", durationMs: 300, status }),
    ]);
    expect(JSON.stringify(recorded)).not.toContain("SECRETTAG");
  });
});
