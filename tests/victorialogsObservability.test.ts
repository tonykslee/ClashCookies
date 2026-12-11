import { createServer, type ClientRequest } from "node:http";
import { PassThrough } from "node:stream";
import { EventEmitter } from "node:events";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { formatDozzleLogLine } from "../src/helper/dozzleLogger";
import { formatError } from "../src/helper/formatError";
import { redactLogText } from "../src/helper/logRedaction";

const {
  MAX_BATCH_BYTES,
  MAX_BATCH_RECORDS,
  MAX_PARTIAL_LINE_BYTES,
  createForwarder,
  parseInputLine,
  toVictoriaLogRecord,
} = require("../ops/observability/scripts/stream-docker-logs.js") as {
  MAX_BATCH_BYTES: number;
  MAX_BATCH_RECORDS: number;
  MAX_PARTIAL_LINE_BYTES: number;
  createForwarder: (options: Record<string, unknown>) => {
    start: () => Promise<void>;
    stop: () => Promise<void>;
    state: Record<string, number | string | null>;
  };
  parseInputLine: (line: string, stream?: string) => { raw: string; timestamp: string; stream: string } | undefined;
  toVictoriaLogRecord: (input: { raw: string; timestamp: string; stream?: string } | undefined) => Record<string, unknown> | undefined;
};

const COMPOSE = "ops/observability/docker-compose.yml";
const OBSERVABILITY_DOCS = "docs/observability.md";
const DIAGNOSTICS = "docs/diagnostics/dusk-operations-dashboard-2290.md";
const DASHBOARD = "ops/observability/grafana/dashboards/dusk-operations.json";
const ACCEPTANCE_SCRIPT = "ops/observability/scripts/accept-disposable-runtime.sh";
const GRAFANA_COMMAND_USAGE_FIXTURE = "tests/fixtures/grafana-command-usage-real-rows.json";
const GRAFANA_NO_DATA_FIXTURE = "tests/fixtures/grafana-no-data-null-value-response.json";
const NO_DATA_VALIDATOR = "ops/observability/scripts/assert-grafana-no-data.py";
// Windows can expose a non-functional `python3` store alias, so probe before using it.
const PYTHON = spawnSync("python3", ["--version"]).status === 0 ? "python3" : "python";

function runNoDataValidator(body: string): number | null {
  const directory = mkdtempSync(join(tmpdir(), "grafana-no-data-"));
  try {
    const responsePath = join(directory, "response.json");
    writeFileSync(responsePath, body);
    return spawnSync(PYTHON, [NO_DATA_VALIDATOR, responsePath]).status;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

// Same frame schema as the captured response, with different column data.
function grafanaResponseWithValues(values: unknown[][]): string {
  const response = JSON.parse(readFileSync(GRAFANA_NO_DATA_FIXTURE, "utf8"));
  response.results.A.frames[0].data.values = values;
  return JSON.stringify(response);
}

function mockDockerChild() {
  const child = new EventEmitter() as EventEmitter & {
    stdout: PassThrough;
    stderr: PassThrough;
    kill: ReturnType<typeof vi.fn>;
  };
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = vi.fn(() => {
    void Promise.all([child.stdout, child.stderr].map((stream) => new Promise<void>((resolve) => {
      if (stream.readableEnded) resolve();
      else stream.once("end", resolve);
      stream.end();
    }))).then(() => child.emit("close", 0));
    return true;
  });
  return child;
}

async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 2000;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting for mocked forwarder state.");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe("VictoriaLogs private operational observability", () => {
  it("redacts actual auth and nested private payload material while preserving diagnosis", () => {
    const source =
      '[error] [interaction-error] stage=handler_run_failed command=fwa subcommand=match guild=123 user=456 durationMs=123 Authorization: Bearer synthetic-token secret="multi word secret" url="https://discord.com/api/v10/interactions/789/path-token/callback" private_payload={"content":"do-not-forward","nested":[{"token":"also-secret"}]} error=HTTP 401';
    const line = formatDozzleLogLine("error", source);

    expect(line).toContain("stage=handler_run_failed");
    expect(line).toContain("command=fwa");
    expect(line).toContain("subcommand=match");
    expect(line).toContain("guild=123");
    expect(line).toContain("user=456");
    expect(line).toContain("durationMs=123");
    expect(line).toContain("error=HTTP 401");
    expect(line).toContain("Authorization: [REDACTED_SECRET]");
    expect(line).toContain('secret="[REDACTED_SECRET]"');
    expect(line).toContain("url=\"https://discord.com/api/v10/interactions/789/[REDACTED_AUTH]/callback\"");
    expect(line).toContain("private_payload=[REDACTED_PRIVATE_PAYLOAD]");
    expect(line).not.toContain("synthetic-token");
    expect(line).not.toContain("multi word secret");
    expect(line).not.toContain("path-token");
    expect(line).not.toContain("do-not-forward");
    expect(line).not.toContain("also-secret");
    expect(redactLogText('response={"access_token":"secret","message":"HTTP 401"}')).toContain(
      '"access_token":"[REDACTED_SECRET]"',
    );
    expect(redactLogText("Authorization: Bot bot-token")).toContain("Authorization: [REDACTED_SECRET]");
    expect(redactLogText("Authorization: Basic basic-credential")).toContain("Authorization: [REDACTED_SECRET]");
  });

  it("keeps actionable error summaries without serializing arbitrary response payloads", () => {
    expect(
      formatError({
        message: "request failed",
        code: "ECONNRESET",
        response: { status: 401, data: { error: "invalid_token", access_token: "secret" } },
      }),
    ).toBe("request failed | code=ECONNRESET | http=401 | response=error=invalid_token");
    expect(formatError({ response: { status: 502, data: { private_payload: "hidden" } } })).toContain(
      "http=502 | response=unstructured_response",
    );
    expect(formatError("password=secret operation failed")).toBe("password=[REDACTED_SECRET] operation failed");
  });

  it("uses the actual interaction lifecycle fields in a source log", () => {
    const input = parseInputLine(
      "2026-12-09T12:00:00.123456789Z [info] [interaction] stage=handler_run_done command=fwa subcommand=match handler=fwa.run guild=987654321098765432 user=123456789012345678 interaction=789123456789123456 runId=789123456789123456:abc durationMs=123",
      "stdout",
    );
    const record = toVictoriaLogRecord(input);

    expect(record).toMatchObject({
      app: "clashcookies",
      source: "docker-jsonfile",
      docker_stream: "stdout",
      level: "info",
      component: "interaction",
      stage: "handler_run_done",
      command: "fwa",
      subcommand: "match",
      user: "123456789012345678",
      guild: "987654321098765432",
      interaction: "789123456789123456",
      runId: "789123456789123456:abc",
      durationMs: 123,
      message: expect.stringContaining("durationMs=123"),
    });
  });

  it("keeps the first structured value and separates application provenance from transport metadata", () => {
    const raw = "[warn] [autorole] app_source=literal source=autorole_scheduler event=live_clan_fetch status=failure duration_ms=23 error=upstream status=503 status=504 source=retry component=unexpected";
    const record = toVictoriaLogRecord({ raw, timestamp: "2026-12-11T07:02:38.953166619Z", stream: "stderr" });

    expect(record).toMatchObject({
      app: "clashcookies",
      app_source: "autorole_scheduler",
      component: "autorole",
      docker_stream: "stderr",
      source: "docker-jsonfile",
      status: "failure",
      duration_ms: 23,
      message: raw,
    });
    expect(JSON.parse(String(record?.structured_conflicts))).toEqual({
      app_source: ["literal"],
      status: [503, 504],
      source: ["retry"],
      component: ["unexpected"],
    });
  });

  it("regresses the captured Grafana metric-name and Value response shape", () => {
    const rows = JSON.parse(readFileSync(GRAFANA_COMMAND_USAGE_FIXTURE, "utf8")) as Array<Record<string, unknown>>;
    const metricValue = (row: Record<string, unknown>, name: string) => row.__name__ === name && row.Value === 1;

    expect(rows).toHaveLength(2);
    expect(rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ command: "accounts", user: "123456789012345678" }),
        expect.objectContaining({ command: "todo", user: "222222222222222222" }),
      ]),
    );
    expect(rows.every((row) => metricValue(row, "invocations"))).toBe(true);
  });

  it("accepts the captured null-valued Grafana response as no data", () => {
    expect(runNoDataValidator(readFileSync(GRAFANA_NO_DATA_FIXTURE, "utf8"))).toBe(0);
  });

  it.each([
    ["no frames", JSON.stringify({ results: { A: { status: 200, frames: [] } } })],
    ["empty columns", grafanaResponseWithValues([[], []])],
    ["no columns", grafanaResponseWithValues([])],
    ["several null samples", grafanaResponseWithValues([[1577923200000, 1577923201000], [null, null]])],
  ])("accepts a successful empty Grafana response: %s", (_name, body) => {
    expect(runNoDataValidator(body)).toBe(0);
  });

  it.each([
    ["numeric value", grafanaResponseWithValues([[1577923200000], [42]])],
    ["numeric zero", grafanaResponseWithValues([[1577923200000], [0]])],
    ["value after a null", grafanaResponseWithValues([[1577923200000, 1577923201000], [null, 1]])],
    ["string value", grafanaResponseWithValues([[1577923200000], [""]])],
  ])("rejects a Grafana response containing metric data: %s", (_name, body) => {
    expect(runNoDataValidator(body)).toBe(1);
  });

  it.each([
    ["invalid JSON", "{"],
    ["non-object body", "[]"],
    ["missing results", "{}"],
    ["missing query result", JSON.stringify({ results: {} })],
    ["query error", JSON.stringify({ results: { A: { status: 200, error: "query failed", frames: [] } } })],
    ["error status", JSON.stringify({ results: { A: { status: 500, frames: [] } } })],
    ["missing frames", JSON.stringify({ results: { A: { status: 200 } } })],
    ["empty frame object", JSON.stringify({ results: { A: { status: 200, frames: [{}] } } })],
    ["missing value column", grafanaResponseWithValues([[1577923200000]])],
    ["uneven columns", grafanaResponseWithValues([[1577923200000], []])],
    ["non-list column", grafanaResponseWithValues([[1577923200000], null as unknown as unknown[]])],
  ])("rejects a malformed or failed Grafana response: %s", (_name, body) => {
    expect(runNoDataValidator(body)).toBe(1);
  });

  it("forwards mixed application stdout/stderr, reconnects, and exposes gaps", async () => {
    const receivedBatches: Array<Array<Record<string, unknown>>> = [];
    const server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
      request.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        receivedBatches.push(body.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)));
        response.writeHead(204);
        response.end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Mock receiver did not bind.");

    const first = mockDockerChild();
    const second = mockDockerChild();
    const children = [first, second];
    const invocations: Array<{ since: string; args: string[] }> = [];
    const forwarder = createForwarder({
      endpoint: `http://127.0.0.1:${address.port}/insert/jsonline`,
      initialSince: "1s",
      reconnectDelayMs: 1,
      sleep: async () => undefined,
      sourceFactory: (since: string, invocation: { args: string[] }) => {
        invocations.push({ since, args: invocation.args });
        const child = children.shift();
        if (!child) throw new Error("unexpected third source connection");
        return child;
      },
    });
    const running = forwarder.start();

    first.stdout.write(
      "2026-12-09T12:00:00.123456789Z " +
        formatDozzleLogLine("info", "[interaction] stage=handler_run_begin command=fwa subcommand=match guild=123 user=456 runId=789:abc") +
        "\n",
    );
    first.stderr.write(
      "2026-12-09T12:00:00.223456789Z " +
        formatDozzleLogLine("error", "[interaction-error] stage=handler_run_failed command=fwa subcommand=match guild=123 user=456 runId=789:abc durationMs=321 error=HTTP 500") +
        "\n",
    );
    first.stderr.write("docker: daemon diagnostic that must not be forwarded\n");
    first.stdout.write("x".repeat(MAX_PARTIAL_LINE_BYTES + 1));
    first.stdout.write("\n");
    first.stdout.end();
    first.stderr.end();
    first.emit("close", 1);

    await waitFor(() => invocations.length === 2);
    for (let index = 0; index < 101; index += 1) {
      second.stdout.write(
        `2026-12-09T12:01:${String(index % 60).padStart(2, "0")}.000000001Z ${formatDozzleLogLine("info", `[interaction] stage=handler_run_done command=fwa subcommand=match guild=123 user=456 runId=789:${index} durationMs=${index}`)}\n`,
      );
    }
    await forwarder.stop();
    await running;
    await new Promise<void>((resolve) => server.close(() => resolve()));

    const records = receivedBatches.flat();
    expect(receivedBatches.every((batch) => batch.length <= MAX_BATCH_RECORDS)).toBe(true);
    expect(receivedBatches.every((batch) => Buffer.byteLength(batch.map((record) => JSON.stringify(record)).join("\n") + "\n") <= MAX_BATCH_BYTES)).toBe(true);
    expect(records.some((record) => record.docker_stream === "stdout" && record.stage === "handler_run_begin")).toBe(true);
    expect(records.some((record) => record.docker_stream === "stderr" && record.stage === "handler_run_failed" && record.durationMs === 321)).toBe(true);
    expect(records.some((record) => record.event === "source_gap")).toBe(true);
    expect(records.some((record) => record.event === "ingest_loss" && record.cli_diagnostics === 1 && record.oversized_lines === 1)).toBe(true);
    expect(records.some((record) => typeof record.message === "string" && record.message.includes("daemon diagnostic"))).toBe(false);
    expect(forwarder.state.reconnects).toBe(1);
    expect(invocations[1].since).toBe("2026-12-09T12:00:00.223456789Z");
    expect(records.filter((record) => record.stage === "handler_run_done").length).toBe(101);
  });

  it.each(["http_503", "response_incomplete"])("accounts for %s and forwards the next batch without replay", async (failure) => {
    const batches: Array<Array<Record<string, unknown>>> = [];
    const journal = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const server = createServer((request, response) => {
      let body = "";
      request.setEncoding("utf8");
      request.on("data", (chunk) => { body += chunk; });
      request.on("end", () => {
        batches.push(body.trim().split("\n").map((line) => JSON.parse(line)));
        if (batches.length > 1) {
          response.writeHead(204).end();
        } else if (failure === "http_503") {
          response.writeHead(503).end("synthetic upstream failure");
        } else {
          response.writeHead(200, { "content-length": 32 });
          response.write("partial");
          setImmediate(() => response.socket?.destroy());
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Mock receiver did not bind.");
    const child = mockDockerChild();
    const forwarder = createForwarder({
      endpoint: `http://127.0.0.1:${address.port}/insert/jsonline`,
      sourceFactory: () => child,
    });
    const running = forwarder.start();
    try {
      for (let index = 1; index < MAX_BATCH_RECORDS; index += 1) {
        child.stdout.write(`2026-12-11T07:02:38Z [info] [test] event=first_batch record=${index}\n`);
      }
      await waitFor(() => forwarder.state.failedBatches === 1);
      child.stdout.write("2026-12-11T07:02:39Z [info] [test] event=next_batch\n");
      await forwarder.stop();
      await running;

      expect(forwarder.state.unconfirmedSourceRecords).toBe(MAX_BATCH_RECORDS - 1);
      expect(batches.flat().filter((record) => record.event === "first_batch")).toHaveLength(MAX_BATCH_RECORDS - 1);
      expect(batches.slice(1).flat()).toEqual(expect.arrayContaining([
        expect.objectContaining({ event: "next_batch" }),
        expect.objectContaining({ event: "ingest_loss", failed_batches: 1, unconfirmed_source_records: MAX_BATCH_RECORDS - 1 }),
      ]));
      expect(journal).toHaveBeenCalledWith(expect.stringContaining(`records=${MAX_BATCH_RECORDS} source_records=${MAX_BATCH_RECORDS - 1} reason=${failure}`));
    } finally {
      child.kill();
      void forwarder.stop();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      journal.mockRestore();
    }
  });

  it.each([
    { count: 301, padding: 0, stopWhilePaused: false },
    { count: 41, padding: 16000, stopWhilePaused: true },
  ])("drains a burst of $count records in order within both batch limits", async ({ count, padding, stopWhilePaused }) => {
    const child = mockDockerChild();
    const batches: Array<Array<Record<string, unknown>>> = [];
    let releaseFirst!: () => void;
    const firstPost = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const forwarder = createForwarder({
      sourceFactory: () => child,
      postBatch: async (records: Array<Record<string, unknown>>) => {
        batches.push(records);
        if (batches.length === 1) await firstPost;
      },
    });
    const running = forwarder.start();
    const lines = Array.from({ length: count }, (_, seq) =>
      `2026-12-11T07:16:34.${String(40000000 + seq).padStart(9, "0")}Z [info] [burst] seq=${seq} ${"λ".repeat(padding)}\n`);
    try {
      child.stdout.write(lines.join(""));
      await waitFor(() => child.stdout.isPaused());
      expect(child.stderr.isPaused()).toBe(true);
      expect(forwarder.state.acceptedRecords).toBeLessThan(count);
      child.stderr.write("2026-12-11T07:16:34.050000001Z [warn] [burst] event=stderr_tail\n");

      const stopping = stopWhilePaused ? forwarder.stop() : undefined;
      releaseFirst();
      if (!stopWhilePaused) await waitFor(() => forwarder.state.sourceStderrRecords === 1);
      await (stopping ?? forwarder.stop());
      await running;

      expect(batches.flat().filter((record) => "seq" in record).map((record) => record.seq))
        .toEqual(Array.from({ length: count }, (_, seq) => seq));
      expect(batches.flat().filter((record) => record.event === "stderr_tail")).toHaveLength(1);
      for (const batch of batches) {
        expect(batch.length).toBeLessThanOrEqual(MAX_BATCH_RECORDS);
        expect(Buffer.byteLength(batch.map((record) => JSON.stringify(record) + "\n").join(""))).toBeLessThanOrEqual(MAX_BATCH_BYTES);
      }
      expect(forwarder.state).toMatchObject({ acceptedRecords: count + 1, droppedWhileBusy: 0, failedBatches: 0 });
    } finally {
      releaseFirst();
      await forwarder.stop();
    }
  });

  it("waits for the new POST acknowledgement after a reused socket emits its idle timeout", async () => {
    const http = require("node:http") as typeof import("node:http");
    const request = http.request;
    let injected = false;
    const spy = vi.spyOn(http, "request").mockImplementation((...args) => {
      const pending = Reflect.apply(request, http, args) as ClientRequest;
      pending.once("socket", (socket) => {
        if (!pending.reusedSocket || injected) return;
        pending.once("finish", () => {
          injected = true;
          socket.emit("timeout");
        });
      });
      return pending;
    });
    const received: number[] = [];
    const server = createServer((incoming, response) => {
      let body = "";
      incoming.setEncoding("utf8");
      incoming.on("data", (chunk) => { body += chunk; });
      incoming.on("end", () => {
        for (const line of body.trim().split("\n")) {
          const record = JSON.parse(line);
          if (typeof record.seq === "number") received.push(record.seq);
        }
        response.writeHead(200, { "content-length": 0 }).end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Mock receiver did not bind.");
    const child = mockDockerChild();
    const forwarder = createForwarder({ endpoint: `http://127.0.0.1:${address.port}/insert/jsonline`, sourceFactory: () => child });
    const running = forwarder.start();
    try {
      for (let seq = 0; seq < MAX_BATCH_RECORDS - 1; seq += 1) {
        child.stdout.write(`2026-12-11T07:02:38Z [info] [test] seq=${seq}\n`);
      }
      await waitFor(() => forwarder.state.forwardedRecords === MAX_BATCH_RECORDS);
      child.stdout.write(`2026-12-11T07:02:39Z [info] [test] seq=${MAX_BATCH_RECORDS - 1}\n`);
      await forwarder.stop();
      await running;
      expect(injected).toBe(true);
      expect(forwarder.state).toMatchObject({ failedBatches: 0, unconfirmedSourceRecords: 0 });
      expect(received).toEqual(Array.from({ length: MAX_BATCH_RECORDS }, (_, seq) => seq));
    } finally {
      spy.mockRestore();
      server.closeAllConnections();
      await forwarder.stop();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("keeps the optional service private and uses the fixed host helper", () => {
    const compose = readFileSync(COMPOSE, "utf8");
    const forwarder = readFileSync("ops/observability/scripts/stream-docker-logs.js", "utf8");
    const service = readFileSync("ops/observability/victorialogs-ingest.service", "utf8");
    const helper = readFileSync("ops/observability/clashcookies-docker-logs", "utf8");

    expect(compose).toContain("victoria-logs:v1.55.0@sha256:9f324be6e7f817e672b92a02cbd8accaf60c1caa58a73661af0b02a8d793b4af");
    expect(compose).toContain('"127.0.0.1:9428:9428"');
    expect(compose).toContain("clashcookies-grafana:13.4.0-victorialogs-0.35.0");
    expect(compose).not.toContain("GF_PLUGINS_PREINSTALL");
    expect(compose).not.toContain("docker.sock");
    expect(forwarder).toContain("consumeBoundedLines(child.stderr");
    expect(forwarder).toContain("source_gap");
    expect(forwarder).toContain("MAX_BATCH_RECORDS = 100");
    expect(forwarder).toContain("MAX_BATCH_BYTES = 256 * 1024");
    expect(service).toContain("User=clashcookies-observability");
    expect(service).toContain("MemoryMax=96M");
    expect(service).toContain("--source=authorized-helper");
    expect(helper).toContain("clashcookies-app");
    expect(helper).not.toContain("$2");
    expect(forwarder).not.toContain("sanitize");
  });

  it("documents source redaction, actual fields, command panels, and acceptance", () => {
    const docs = readFileSync(OBSERVABILITY_DOCS, "utf8");
    const diagnostics = readFileSync(DIAGNOSTICS, "utf8");
    const dashboard = readFileSync(DASHBOARD, "utf8");

    expect(docs).toContain("logRedaction.ts");
    expect(docs).toContain("Before");
    expect(docs).toContain("After");
    expect(docs).toContain("docker logs --follow");
    expect(diagnostics).toContain("No production activation");
    expect(diagnostics).toContain("source_gap");
    expect(docs).not.toContain("sanitize-victorialogs-sample.js");
    expect(dashboard).toContain("clashcookies-victorialogs");
    expect(dashboard).toContain("durationMs");
    expect(dashboard).toContain("Command usage");
    expect(dashboard).toContain("stage:command_outcome");
    expect(dashboard).toContain("Forwarder gaps and loss");
    expect(dashboard).toContain("Severity trend");
    expect(dashboard).not.toContain("user_id");
    expect(dashboard).not.toContain("postgres");
    expect(dashboard).toContain("source:docker-jsonfile");
    expect(dashboard).not.toContain("Current source emission is the Compo handler watchdog");
    expect(readFileSync(ACCEPTANCE_SCRIPT, "utf8")).toContain("/api/ds/query");
    expect(readFileSync(ACCEPTANCE_SCRIPT, "utf8")).toContain('python3 "$no_data_validator" "$last_result"');
    expect(readFileSync(ACCEPTANCE_SCRIPT, "utf8")).toContain("--tail=all");
  });
});
