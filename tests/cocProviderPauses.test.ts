import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { inspect } from "node:util";
import { dozzleConsoleSink } from "../src/helper/dozzleLogger";
import { formatError } from "../src/helper/formatError";
import { runWithCoCQueueContext } from "../src/services/CoCQueueContext";
import { CoCRequestQueueService, cocRequestQueueService } from "../src/services/CoCRequestQueueService";
import { CoCService } from "../src/services/CoCService";
import { startFakeClashServer, type FakeClashReply } from "./helpers/fakeClashServer";

// Response shapes follow the live API as public clients handle it: a private war log is a 403
// with no message, while a rejected key says so.
const PRIVATE_WAR_LOG = { status: 403, body: { reason: "accessDenied" } };
const BAD_KEY = { status: 403, body: { reason: "accessDenied", message: "Invalid authorization" } };
const BAD_KEY_IP = {
  status: 403,
  body: { reason: "accessDenied.invalidIp", message: "Invalid authorization: API key does not allow access from IP 1.2.3.4" },
};
const MAINTENANCE = {
  status: 503,
  body: { reason: "inMaintenance", message: "API is currently in maintenance, please come back later" },
};

const KEY = "synthetic-dusk-key";
const PLAYER_TOKEN = "synthetic-player-token";

let logged: unknown[][];
let server: Awaited<ReturnType<typeof startFakeClashServer>> | null = null;

async function serve(reply: (path: string, call: number) => FakeClashReply) {
  let calls = 0;
  server = await startFakeClashServer(({ path }) => reply(path, ++calls));
  vi.stubEnv("COC_API_BASE_URL", server.baseUrl);
  return new CoCService();
}

const asCommand = <T>(run: () => Promise<T>) =>
  runWithCoCQueueContext({ priority: "interactive", source: "test" }, run);

const failureOf = (read: Promise<unknown>) =>
  read.then(
    () => {
      throw new Error("expected the read to fail");
    },
    (err: any) => err,
  );

beforeEach(() => {
  logged = [];
  vi.stubEnv("COC_API_TOKEN", KEY);
  for (const level of ["debug", "info", "log", "warn", "error"] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void logged.push(args));
  }
  // Dozzle lines go through their own sink, bound before any spy on console.
  for (const level of ["debug", "info", "log", "warn", "error"] as const) {
    vi.spyOn(dozzleConsoleSink, level).mockImplementation((...args: unknown[]) => void logged.push(args));
  }
  cocRequestQueueService.resetForTest();
});

afterEach(async () => {
  await server?.close();
  server = null;
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("Retry-After", () => {
  const rejected = (status: number, retryAfter: string) =>
    Object.assign(new Error("rejected"), {
      response: { status, headers: { "retry-after": retryAfter } },
    });

  async function startTimes(replies: Array<Error | null>) {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-02T00:00:00.000Z"));
    const queue = new CoCRequestQueueService();
    const origin = Date.now();
    const starts: number[] = [];
    const reads = replies.map((reply) =>
      queue
        .enqueue({
          priority: "background",
          source: "test",
          operation: "op",
          run: async () => {
            starts.push(Date.now() - origin);
            if (reply) throw reply;
          },
        })
        .catch(() => undefined),
    );
    await vi.runAllTimersAsync();
    await Promise.all(reads);
    return starts;
  }

  it("allows no new start for the seconds the provider asks", async () => {
    const [first, second] = await startTimes([rejected(429, "7"), null]);
    expect(second - first).toBeGreaterThanOrEqual(7_000);
    expect(second - first).toBeLessThan(8_500);
  });

  it("accepts the date form", async () => {
    const [first, second] = await startTimes([rejected(503, "Thu, 02 Apr 2026 00:00:07 GMT"), null]);
    expect(second - first).toBeGreaterThanOrEqual(7_000);
    expect(second - first).toBeLessThan(7_500);
  });

  it("does not add the pauses of several 429s together", async () => {
    const [, second, third] = await startTimes([rejected(429, "7"), rejected(429, "7"), null]);
    expect(third - second).toBeGreaterThanOrEqual(7_000);
    expect(third - second).toBeLessThan(10_000);
  });
});

describe("long provider pauses", () => {
  function pausedQueue(retryAfter: string) {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-02T00:00:00.000Z"));
    const queue = new CoCRequestQueueService();
    const origin = Date.now();
    const sent: number[] = [];
    const read = (priority: "interactive" | "background", reply?: Error) => {
      const state: { settledAt: number | null; error: any } = { settledAt: null, error: null };
      const done = queue
        .enqueue({
          priority,
          source: "test",
          operation: "op",
          run: async () => {
            sent.push(Date.now() - origin);
            if (reply) throw reply;
          },
        })
        .catch((error: unknown) => void (state.error = error))
        .then(() => void (state.settledAt = Date.now() - origin));
      return { state, done };
    };
    const refusal = Object.assign(new Error("unavailable"), {
      response: { status: 503, headers: { "retry-after": retryAfter } },
    });
    return { queue, sent, read, refusal };
  }

  it("refuses waiting and new command reads at once and sends nothing until the pause ends", async () => {
    const { queue, sent, read, refusal } = pausedQueue("600");
    const first = read("background", refusal);
    // Let it be the one on the wire before command reads join the line.
    await vi.advanceTimersByTimeAsync(0);
    const waiting = read("interactive");
    const poll = read("background");
    await vi.advanceTimersByTimeAsync(1_000);

    const later = read("interactive");
    await vi.advanceTimersByTimeAsync(0);
    for (const refused of [waiting, later]) {
      expect(refused.state.settledAt).not.toBeNull();
      expect(refused.state.settledAt!).toBeLessThanOrEqual(1_000);
      expect(refused.state.error).toMatchObject({ code: "COC_PROVIDER_PAUSED", status: 503 });
    }
    expect(queue.getStatus().degraded).toBe(true);
    expect(logged.filter((line) => String(line[0]).includes("event=provider_paused"))).toHaveLength(1);
    expect(String(logged.find((line) => String(line[0]).includes("event=provider_paused"))![0]))
      .toContain("status=503 pause_ms=600000");

    await vi.advanceTimersByTimeAsync(598_000);
    expect(sent).toHaveLength(1);
    await vi.runAllTimersAsync();
    await Promise.all([first.done, poll.done]);
    expect(sent[1]).toBeGreaterThanOrEqual(600_000);
    expect(queue.getStatus().degraded).toBe(false);
  });

  it("lets a command read wait out a short pause", async () => {
    const { sent, read, refusal } = pausedQueue("7");
    read("interactive", refusal);
    const waiting = read("interactive");
    await vi.runAllTimersAsync();
    await waiting.done;
    expect(waiting.state.error).toBeNull();
    expect(sent[1]).toBeGreaterThanOrEqual(7_000);
  });
});

describe("maintenance", () => {
  it("sends only a probe while the API is in maintenance, then resumes", async () => {
    vi.stubEnv("COC_REQUEST_QUEUE_MAINTENANCE_PROBE_MS", "100");
    const coc = await serve((_path, call) => (call <= 2 ? MAINTENANCE : {}));
    const queue = new CoCRequestQueueService();
    (coc as any).queue = queue;

    await asCommand(async () => {
      const burst = ["#A", "#B", "#C"].map((tag) => failureOf(coc.getClan(tag)));
      for (const error of await Promise.all(burst)) expect(error.response?.status).toBe(503);
      expect(server!.requests).toHaveLength(1);

      await new Promise((resolve) => setTimeout(resolve, 150));
      const probe = [failureOf(coc.getClan("#D")), failureOf(coc.getClan("#E"))];
      await Promise.all(probe);
      expect(server!.requests).toHaveLength(2);

      await new Promise((resolve) => setTimeout(resolve, 150));
      await coc.getClan("#F");
      await Promise.all([coc.getClan("#G"), coc.getClan("#H")]);
    });
    expect(server!.requests).toHaveLength(5);
  });
});

describe("key failures", () => {
  it.each([
    ["rejected key", BAD_KEY],
    ["wrong IP", BAD_KEY_IP],
  ])("reports a %s as Dusk being unavailable, not as a private war log or a bad player token", async (_name, reply) => {
    const coc = await serve(() => reply);
    await asCommand(async () => {
      const war = await failureOf(coc.getCurrentWar("#ABC"));
      expect(war.code).toBe("COC_KEY_REJECTED");
      expect(war.status).toBeUndefined();
      await expect(coc.getClanWarLogResult("#ABC")).resolves.toEqual({ status: "unavailable", statusCode: null });
      const verification = await failureOf(coc.verifyPlayerToken("#ABC", PLAYER_TOKEN));
      expect(verification.code).toBe("COC_KEY_REJECTED");
    });
  });

  it("still shows a private war log as private", async () => {
    const coc = await serve(() => PRIVATE_WAR_LOG);
    await asCommand(async () => {
      await expect(failureOf(coc.getCurrentWar("#ABC"))).resolves.toMatchObject({ status: 403 });
      await expect(coc.getClanWarLogResult("#ABC")).resolves.toEqual({ status: "unavailable", statusCode: 403 });
    });
  });

  it("still reports a genuinely wrong player token", async () => {
    const coc = await serve(() => ({ body: { tag: "#ABC", token: PLAYER_TOKEN, status: "invalid" } }));
    await expect(asCommand(() => coc.verifyPlayerToken("#ABC", PLAYER_TOKEN))).resolves.toMatchObject({
      status: "invalid",
    });
  });

  it.each([
    ["rejected key", () => BAD_KEY],
    [
      "server error that echoes them",
      // Only the verification request carries the player token.
      (path: string) => ({
        status: 500,
        body: { message: `boom ${KEY} ${path.endsWith("/verifytoken") ? PLAYER_TOKEN : ""}` },
      }),
    ],
  ])("keeps the key and player token out of errors and logs on a %s", async (_name, reply) => {
    const coc = await serve(reply);
    const errors = await asCommand(() =>
      Promise.all([
        failureOf(coc.verifyPlayerToken("#ABC", PLAYER_TOKEN)),
        failureOf(coc.getClan("#ABC")),
        failureOf(coc.getPlayerRaw("#ABC")),
      ]),
    );
    expect(logged.length).toBeGreaterThan(0);
    const everything = inspect([errors, errors.map(formatError), logged], { depth: 12, showHidden: true });
    expect(everything).not.toContain(KEY);
    expect(everything).not.toContain(PLAYER_TOKEN);
  });
});
