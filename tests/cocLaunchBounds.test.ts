import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runWithCoCQueueContext } from "../src/services/CoCQueueContext";
import {
  CoCQueueFullError,
  CoCQueueRequestTimeoutError,
  CoCQueueSkippedError,
  CoCRequestQueueService,
  cocRequestQueueService,
} from "../src/services/CoCRequestQueueService";
import { CoCService } from "../src/services/CoCService";
import { startFakeClashServer } from "./helpers/fakeClashServer";

const task = (priority: "interactive" | "background", run = async () => "ok") => ({
  priority,
  source: "test",
  operation: "op",
  run,
});

beforeEach(() => {
  vi.stubEnv("COC_API_TOKEN", "synthetic-key");
  vi.spyOn(console, "info").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  cocRequestQueueService.resetForTest();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("interactive queue limit", () => {
  it("accepts 1000 waiting interactive reads and refuses the next one without running it", async () => {
    vi.useFakeTimers();
    const queue = new CoCRequestQueueService();
    const accepted = Array.from({ length: 1000 }, () => queue.enqueue(task("interactive")));
    const refusedRun = vi.fn(async () => "ran");

    await expect(queue.enqueue(task("interactive", refusedRun))).rejects.toBeInstanceOf(CoCQueueFullError);
    const background = queue.enqueue(task("background"));

    await vi.runAllTimersAsync();
    await expect(Promise.all(accepted)).resolves.toHaveLength(1000);
    await expect(background).resolves.toBe("ok");
    expect(refusedRun).not.toHaveBeenCalled();
  });

  it("frees places held by reads that are already past their deadline", async () => {
    vi.useFakeTimers();
    vi.stubEnv("COC_REQUEST_QUEUE_MAX_INTERACTIVE", "2");
    const queue = new CoCRequestQueueService();
    const expired = [1, 2].map(() =>
      queue.enqueue({ ...task("interactive"), freshnessDeadlineMs: Date.now() + 10 }),
    );
    const rejections = expired.map((read) => expect(read).rejects.toBeInstanceOf(CoCQueueSkippedError));
    vi.setSystemTime(Date.now() + 20);
    const next = queue.enqueue(task("interactive"));

    await vi.runAllTimersAsync();
    await Promise.all(rejections);
    await expect(next).resolves.toBe("ok");
  });
});

describe("queued read deadline", () => {
  it("never sends a read whose deadline passed while it waited", async () => {
    const server = await startFakeClashServer(() => ({ body: { tag: "#AAA" } }));
    vi.stubEnv("COC_API_BASE_URL", server.baseUrl);
    const coc = new CoCService();
    try {
      const first = runWithCoCQueueContext({ priority: "interactive", source: "test" }, () =>
        coc.getClan("#AAA"),
      );
      const late = runWithCoCQueueContext(
        { priority: "interactive", source: "test", freshnessDeadlineMs: Date.now() + 20 },
        () => coc.getClan("#BBB"),
      );

      await expect(late).rejects.toBeInstanceOf(CoCQueueSkippedError);
      await first;
      expect(server.requests.map((request) => request.path)).toEqual(["/v1/clans/#AAA"]);
    } finally {
      await server.close();
    }
  });
});

describe("request timeouts", () => {
  it("lets a stalled command read delay the next one by about 5 s", async () => {
    const server = await startFakeClashServer(({ path }) => (path.includes("#AAA") ? { stall: true } : {}));
    vi.stubEnv("COC_API_BASE_URL", server.baseUrl);
    const coc = new CoCService();
    try {
      await runWithCoCQueueContext({ priority: "interactive", source: "test" }, async () => {
        const stalled = coc.getClan("#AAA");
        const next = coc.getClan("#BBB");
        await expect(stalled).rejects.toBeInstanceOf(CoCQueueRequestTimeoutError);
        await next;
      });
      const gapMs = server.requests[1].atMs - server.requests[0].atMs;
      expect(gapMs).toBeGreaterThanOrEqual(4_900);
      expect(gapMs).toBeLessThan(8_000);
    } finally {
      await server.close();
    }
  }, 30_000);

  it("keeps 15 s for background reads", async () => {
    const enqueue = vi.spyOn(cocRequestQueueService, "enqueue").mockResolvedValue({ data: {} } as never);
    const coc = new CoCService();
    await runWithCoCQueueContext({ priority: "background", source: "test" }, () => coc.getClan("#AAA"));
    await runWithCoCQueueContext({ priority: "interactive", source: "test" }, () => coc.getClan("#AAA"));
    expect(enqueue.mock.calls.map(([queued]) => queued.requestTimeoutMs)).toEqual([15_000, 5_000]);
  });
});
