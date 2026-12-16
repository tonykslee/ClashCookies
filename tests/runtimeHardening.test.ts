import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import http from "node:http";
import { AddressInfo } from "node:net";
import { Status } from "discord.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createHealthcheckHandler,
  evaluateReadiness,
  isDiscordGatewayReady,
} from "../src/services/HealthcheckServer";
import {
  RuntimeLifecycle,
  SHUTDOWN_CLEANUP_STEP_TIMEOUT_MS,
  SHUTDOWN_DRAIN_TIMEOUT_MS,
  SHUTDOWN_HARD_DEADLINE_MS,
  installShutdownSignalHandlers,
} from "../src/services/RuntimeLifecycle";
import { closeDuskApiServer } from "../src/services/api/DuskApiServer";

/** A client whose manager still says ready, as discord.js does after a fatal shard close. */
function fakeClient(statuses: Status[]) {
  return {
    isReady: () => true,
    options: { shards: statuses.map((_status, id) => id) },
    ws: { shards: new Map(statuses.map((status, id) => [id, { status }])) },
  } as any;
}

async function healthz(dependencies: Parameters<typeof createHealthcheckHandler>[0]) {
  const response = { end: vi.fn(), setHeader: vi.fn(), statusCode: 0 };
  await createHealthcheckHandler(dependencies)(
    { method: "GET", url: "/healthz" } as never,
    response as never,
  );
  return { status: response.statusCode, body: JSON.parse(response.end.mock.calls[0][0]) };
}

function readiness(lifecycle: RuntimeLifecycle, client: any, checkDatabase = async () => undefined) {
  return {
    checkDatabase,
    isDiscordReady: () => isDiscordGatewayReady(client),
    isShuttingDown: () => lifecycle.isShuttingDown(),
    isStartupComplete: () => lifecycle.isStartupComplete(),
  };
}

describe("/healthz readiness", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("returns 200 only with all shards ready, startup finished and a working database", async () => {
    const lifecycle = new RuntimeLifecycle();
    lifecycle.markStartupComplete();
    await expect(healthz(readiness(lifecycle, fakeClient([Status.Ready, Status.Ready])))).resolves.toMatchObject({
      status: 200,
      body: { status: "ok", checks: { database: "ok", discord: "ok" } },
    });
  });

  it.each([Status.Disconnected, Status.Connecting, Status.Resuming])(
    "returns 503 when one shard has status %s even though the client reports ready",
    async (status) => {
      const lifecycle = new RuntimeLifecycle();
      lifecycle.markStartupComplete();
      await expect(healthz(readiness(lifecycle, fakeClient([Status.Ready, status])))).resolves.toMatchObject({
        status: 503,
        body: { checks: { discord: "not_ready" } },
      });
    },
  );

  it("returns 503 when an expected shard is missing", () => {
    const client = fakeClient([Status.Ready]);
    client.options.shards = [0, 1];
    expect(isDiscordGatewayReady(client)).toBe(false);
  });

  it("returns 503 before startup finishes", async () => {
    await expect(healthz(readiness(new RuntimeLifecycle(), fakeClient([Status.Ready])))).resolves.toMatchObject({
      status: 503,
      body: { reason: "starting" },
    });
  });

  it("returns 503 as soon as shutdown begins, including for a probe already in flight", async () => {
    const lifecycle = new RuntimeLifecycle();
    lifecycle.markStartupComplete();
    let releaseDatabase!: () => void;
    const probe = healthz(
      readiness(lifecycle, fakeClient([Status.Ready]), () => new Promise<undefined>((resolve) => {
        releaseDatabase = () => resolve(undefined);
      })),
    );
    const stopping = lifecycle.shutdown({ cleanup: [] });
    releaseDatabase();
    await expect(probe).resolves.toMatchObject({ status: 503, body: { reason: "shutting_down" } });
    await expect(healthz(readiness(lifecycle, fakeClient([Status.Ready])))).resolves.toMatchObject({ status: 503 });
    await stopping;
  });

  it("reads a hung database as not ready", async () => {
    vi.useFakeTimers();
    const pending = evaluateReadiness({
      checkDatabase: () => new Promise<never>(() => undefined),
      isDiscordReady: () => true,
    });
    await vi.advanceTimersByTimeAsync(2_000);
    await expect(pending).resolves.toMatchObject({ status: "error", checks: { database: "error" } });
  });
});

describe("bounded graceful shutdown", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("keeps the worst case inside Docker's default 10s grace period", () => {
    expect(SHUTDOWN_DRAIN_TIMEOUT_MS + 3 * SHUTDOWN_CLEANUP_STEP_TIMEOUT_MS).toBeLessThan(SHUTDOWN_HARD_DEADLINE_MS);
    expect(SHUTDOWN_HARD_DEADLINE_MS).toBeLessThan(10_000);
  });

  it("closes intake, stops timers, drains running work, then cleans up in order", async () => {
    vi.useFakeTimers();
    const lifecycle = new RuntimeLifecycle();
    const order: string[] = [];
    const tick = vi.fn();
    lifecycle.setInterval(tick, 100);
    lifecycle.setTimeout(tick, 100);
    lifecycle.onIntakeClose("intake", () => order.push("intake_closed"));
    const handler = vi.fn(
      () => new Promise<void>((resolve) => setTimeout(() => {
        order.push("handler_done");
        resolve();
      }, 500)),
    );
    const onEvent = lifecycle.intake("interactionCreate", handler);
    void onEvent();

    const stopping = lifecycle.shutdown({ cleanup: [{ name: "client", run: () => order.push("client_destroyed") }] });
    void onEvent();
    lifecycle.setInterval(tick, 100);
    const skipped = vi.fn();
    await lifecycle.run(skipped);
    await vi.advanceTimersByTimeAsync(500);

    await expect(stopping).resolves.toEqual({ drained: true, abandoned: 0 });
    expect(order).toEqual(["intake_closed", "handler_done", "client_destroyed"]);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(tick).not.toHaveBeenCalled();
    expect(skipped).not.toHaveBeenCalled();
  });

  it("gives up on stuck work and a stuck cleanup step within the bound", async () => {
    vi.useFakeTimers();
    const lifecycle = new RuntimeLifecycle();
    void lifecycle.run(() => new Promise<never>(() => undefined));
    const disconnect = vi.fn();
    const stopping = lifecycle.shutdown({
      drainTimeoutMs: 1_000,
      stepTimeoutMs: 100,
      cleanup: [
        { name: "stuck", run: () => new Promise<never>(() => undefined) },
        { name: "prisma", run: disconnect },
      ],
    });
    await vi.advanceTimersByTimeAsync(1_100);
    await expect(stopping).resolves.toEqual({ drained: false, abandoned: 1 });
    expect(disconnect).toHaveBeenCalledTimes(1);
  });

  it("reaches every cleanup step and exits 0 when the drain and all earlier steps hang", async () => {
    vi.useFakeTimers();
    const lifecycle = new RuntimeLifecycle();
    void lifecycle.run(() => new Promise<never>(() => undefined));
    const signals = new EventEmitter();
    const exit = vi.fn();
    const hang = () => new Promise<never>(() => undefined);
    const disconnect = vi.fn(hang);
    installShutdownSignalHandlers({
      lifecycle,
      // The same number of steps the bot registers.
      cleanup: [
        { name: "telemetry_flush", run: hang },
        { name: "discord_client", run: hang },
        { name: "prisma", run: disconnect },
      ],
      signals: signals as any,
      exit,
    });
    signals.emit("SIGTERM");
    await vi.advanceTimersByTimeAsync(SHUTDOWN_HARD_DEADLINE_MS);
    expect(disconnect).toHaveBeenCalledTimes(1);
    expect(exit.mock.calls).toEqual([[0]]);
  });

  it("exits 0 exactly once for repeated signals", async () => {
    const signals = new EventEmitter();
    const exit = vi.fn();
    const cleanup = vi.fn();
    installShutdownSignalHandlers({
      lifecycle: new RuntimeLifecycle(),
      cleanup: [{ name: "client", run: cleanup }],
      signals: signals as any,
      exit,
    });
    signals.emit("SIGTERM");
    signals.emit("SIGINT");
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0));
    expect(exit).toHaveBeenCalledTimes(1);
    expect(cleanup).toHaveBeenCalledTimes(1);
  });

  it("stops the Dusk API from accepting requests while finishing the one in progress", async () => {
    let release!: () => void;
    const server = http.createServer((_request, response) => {
      release = () => response.end("done");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    const inProgress = fetch(url).then((response) => response.text());
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));

    const closing = closeDuskApiServer(server);
    await expect(fetch(url)).rejects.toThrow();
    release();
    await expect(inProgress).resolves.toBe("done");
    await closing;
  });
});

describe("container start signal delivery", () => {
  const script = readFileSync("ops/deploy/container-start.sh", "utf8");

  it("execs Node as the last step, with no npm process in between", () => {
    const commands = script.split(/\r?\n/).filter((line) => line.trim() && !line.trim().startsWith("#"));
    expect(commands.slice(-2)).toEqual([
      "./node_modules/.bin/prisma migrate deploy",
      "exec node dist/ClashCookies.js",
    ]);
    const startRuntime = JSON.parse(readFileSync("package.json", "utf8")).scripts["start:runtime"];
    expect(startRuntime).toBe("prisma migrate deploy && node dist/ClashCookies.js");
  });

  it.skipIf(process.platform === "win32")("delivers SIGTERM to the bot process", async () => {
    const root = mkdtempSync(join(tmpdir(), "cc-start-"));
    try {
      mkdirSync(join(root, "dist"));
      mkdirSync(join(root, "node_modules/.bin"), { recursive: true });
      writeFileSync(join(root, "node_modules/.bin/prisma"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      for (const dir of ["dist", "node_modules"]) {
        writeFileSync(join(root, dir, ".clashcookies-artifact"), "revision=test\n");
      }
      writeFileSync(
        join(root, "dist/ClashCookies.js"),
        'process.on("SIGTERM", () => process.exit(42)); setInterval(() => {}, 1000); console.log("up");',
      );
      writeFileSync(join(root, "start.sh"), script);
      const child = spawn("bash", ["start.sh"], {
        cwd: root,
        env: { ...process.env, CLASHCOOKIES_PREBUILT: "1", BUILD_SHA: "test" },
      });
      try {
        await new Promise<void>((resolve) => child.stdout.on("data", (data) => {
          if (String(data).includes("up")) resolve();
        }));
        child.kill("SIGTERM");
        // 42 only if the handler inside Node ran and its status reached the container's process.
        await expect(new Promise((resolve) => child.on("exit", resolve))).resolves.toBe(42);
      } finally {
        child.kill("SIGKILL");
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("scheduler timers under shutdown", () => {
  it("stops a started reminder scheduler", async () => {
    vi.useFakeTimers();
    try {
      vi.resetModules();
      const { runtimeLifecycle } = await import("../src/services/RuntimeLifecycle");
      const { ReminderSchedulerService } = await import("../src/services/reminders/ReminderSchedulerService");
      const scheduler = new ReminderSchedulerService({} as never, {} as never, 1_000);
      const runCycle = vi
        .spyOn(scheduler, "runCycle")
        .mockResolvedValue({ evaluated: 0, fired: 0, deduped: 0, failed: 0 });
      scheduler.start();
      await runtimeLifecycle.shutdown({ cleanup: [] });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(runCycle).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
