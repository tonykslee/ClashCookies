import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dozzleConsoleSink } from "../src/helper/dozzleLogger";
import { CoCRequestQueueService } from "../src/services/CoCRequestQueueService";
import { TelemetryIngestService } from "../src/services/telemetry/ingest";
import {
  runCoCQueueWorkload,
  type WorkloadOptions,
  type WorkloadResult,
} from "./helpers/cocQueueWorkload";

const WAR_INTERVAL_MS = 15 * 60_000;
/** A share this large never comes due, which restores the previous strict interactive priority. */
const STRICT_PRIORITY = "1000000000";

const base = { durationMs: 30 * 60_000, latencyMinMs: 150, latencyMaxMs: 600 };
// Three guilds that each re-issue a 12-account command one second after the reply exceed capacity.
const sustained = { ...base, guilds: 3, accountsPerCommand: 12, thinkMs: 1_000 };
const scenarios: Record<string, WorkloadOptions> = {
  quiet: { ...base, guilds: 0, accountsPerCommand: 12, thinkMs: 0 },
  moderate: { ...base, guilds: 3, accountsPerCommand: 12, thinkMs: 20_000 },
  sustained,
  sustained429: { ...sustained, rateLimitEveryNthCall: 100 },
  burst: { ...base, durationMs: 60_000, guilds: 1, accountsPerCommand: 40, thinkMs: 600_000 },
};

async function measure(name: string, burst?: string): Promise<WorkloadResult> {
  if (burst === undefined) delete process.env.COC_REQUEST_QUEUE_INTERACTIVE_BURST;
  else process.env.COC_REQUEST_QUEUE_INTERACTIVE_BURST = burst;
  vi.setSystemTime(new Date("2026-04-02T00:00:00.000Z"));
  const result = await runCoCQueueWorkload(new CoCRequestQueueService(), scenarios[name]);
  if (process.env.COC_QUEUE_WORKLOAD_REPORT) {
    process.stdout.write(`${name} burst=${burst ?? "default"} ${JSON.stringify(result)}\n`);
  }
  return result;
}

describe("CoC request queue under a synthetic multi-guild workload", () => {
  const originalBurst = process.env.COC_REQUEST_QUEUE_INTERACTIVE_BURST;

  beforeEach(() => {
    vi.useFakeTimers();
    for (const method of ["log", "debug", "info", "warn", "error"] as const) {
      vi.spyOn(dozzleConsoleSink, method).mockImplementation(() => undefined);
    }
    vi.spyOn(TelemetryIngestService.getInstance(), "recordApiTiming").mockImplementation(
      () => undefined,
    );
  });

  afterEach(() => {
    if (originalBurst === undefined) delete process.env.COC_REQUEST_QUEUE_INTERACTIVE_BURST;
    else process.env.COC_REQUEST_QUEUE_INTERACTIVE_BURST = originalBurst;
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("negative control: strict priority expires every poller request under sustained demand", async () => {
    const strict = await measure("sustained", STRICT_PRIORITY);

    expect(strict.background.succeeded).toBe(0);
    expect(strict.background.skippedStale).toBe(strict.background.requested);
  });

  it.each(["sustained", "sustained429"])(
    "%s: pollers progress within their interval without raising the upstream rate",
    async (name) => {
      const strict = await measure(name, STRICT_PRIORITY);
      const fair = await measure(name);

      expect(fair.background.skippedStale).toBe(0);
      expect(fair.background.succeeded).toBeGreaterThan(fair.background.requested * 0.9);
      expect(fair.background.longestStallMs).toBeLessThan(15_000);
      expect(Math.max(...fair.background.warCycleMs)).toBeLessThan(WAR_INTERVAL_MS);

      expect(fair.upstreamCalls).toBeLessThanOrEqual(strict.upstreamCalls);
      expect(fair.maxCallsInAnySecond).toBeLessThanOrEqual(strict.maxCallsInAnySecond);
      expect(fair.minStartGapMs).toBeGreaterThanOrEqual(strict.minStartGapMs);

      // The cost of the share: one dispatch in five, so roughly a quarter more command latency.
      expect(fair.interactive.commandP95Ms).toBeLessThan(strict.interactive.commandP95Ms * 1.3);
    },
  );

  it.each(["moderate", "burst"])(
    "%s: commands stay within the share's bound of strict priority",
    async (name) => {
      const strict = await measure(name, STRICT_PRIORITY);
      const fair = await measure(name);

      expect(fair.background.skippedStale).toBe(0);
      expect(fair.interactive.commandP95Ms).toBeLessThan(strict.interactive.commandP95Ms * 1.3);
      expect(fair.maxCallsInAnySecond).toBeLessThanOrEqual(strict.maxCallsInAnySecond);
    },
  );

  it("leaves a poller-only workload unchanged", async () => {
    const strict = await measure("quiet", STRICT_PRIORITY);
    const fair = await measure("quiet");

    expect(fair).toEqual(strict);
  });
});
