#!/usr/bin/env node

"use strict";

const { spawn } = require("node:child_process");
const http = require("node:http");
const https = require("node:https");

const DEFAULT_ENDPOINT =
  "http://127.0.0.1:9428/insert/jsonline?_msg_field=message&_time_field=timestamp&_stream_fields=app,level";
const DEFAULT_HELPER = "/usr/local/libexec/clashcookies-docker-logs";
const MAX_BATCH_RECORDS = 100;
const MAX_BATCH_BYTES = 256 * 1024;
const MAX_PARTIAL_LINE_BYTES = 64 * 1024;
const POST_TIMEOUT_MS = 10_000;
const FLUSH_INTERVAL_MS = 5000;
const INITIAL_RECONNECT_DELAY_MS = 1000;
const MAX_RECONNECT_DELAY_MS = 30_000;
const DOZZLE_LEVELS = new Set(["trace", "debug", "info", "warn", "error", "fatal"]);
const STRUCTURED_FIELD = /([A-Za-z][A-Za-z0-9_.:-]{0,127})=("[^"]*"|'[^']*'|[^\s]+)/g;
const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/;
const SAFE_SINCE = /^(?:\d+(?:\.\d+)?[smhdw]|\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z)$/;
const IDENTIFIER_FIELD = /(?:^|[_:.])(?:id|tag|user|guild|channel|message|interaction|player|clan|war|sync|cycle|run|request|correlation)(?:$|[_:.])/i;
const CAMEL_IDENTIFIER_FIELD = /(?:Id|Tag|User|Guild|Channel|Message|Interaction|Player|Clan|War|Sync|Cycle|Run|Request|Correlation)$/i;
const RESERVED_FIELDS = new Set([
  "app", "app_source", "component", "docker_stream", "level", "message", "source", "structured_conflicts", "timestamp",
]);

function option(name, fallback) {
  const prefix = `--${name}=`;
  const argument = process.argv.find((value) => value.startsWith(prefix));
  return argument ? argument.slice(prefix.length) : fallback;
}

function isLoopbackHost(hostname) {
  return new Set(["localhost", "127.0.0.1", "::1", "[::1]"]).has(hostname.toLowerCase());
}

function validateEndpoint(endpoint) {
  const url = new URL(endpoint);
  if (!/^https?:$/.test(url.protocol) || !isLoopbackHost(url.hostname) || url.username || url.password) {
    throw new Error("VictoriaLogs endpoint must be an unauthenticated loopback HTTP(S) URL.");
  }
  return url;
}

function parseInputLine(line, stream = "unknown") {
  try {
    const parsed = JSON.parse(line);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const raw = typeof parsed.log === "string" ? parsed.log : typeof parsed.message === "string" ? parsed.message : "";
      return { raw, timestamp: parsed.time || parsed.timestamp, stream };
    }
  } catch {
    // docker logs --timestamps emits a plain RFC3339 prefix.
  }

  const timestampMatch = String(line).match(/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z)\s+(.+)$/);
  return timestampMatch ? { raw: timestampMatch[2], timestamp: timestampMatch[1], stream } : undefined;
}

function parseScalar(key, value) {
  const quoted = value.match(/^("|')(.*)\1$/);
  const text = quoted ? quoted[2] : value;
  const isIdentifier = IDENTIFIER_FIELD.test(key) || CAMEL_IDENTIFIER_FIELD.test(key);
  if (/^-?\d+$/.test(text)) {
    const number = Number(text);
    return !isIdentifier && Number.isSafeInteger(number) ? number : text;
  }
  if (!isIdentifier && /^-?\d+\.\d+$/.test(text)) {
    const number = Number(text);
    if (Number.isFinite(number)) return number;
  }
  return text;
}

function parseStructuredFields(raw) {
  const fields = Object.create(null);
  const conflicts = Object.create(null);
  for (const [, key, rawValue] of raw.matchAll(STRUCTURED_FIELD)) {
    const value = parseScalar(key, rawValue);
    if (key === "source" && !Object.hasOwn(fields, "app_source")) {
      fields.app_source = value;
    } else if (RESERVED_FIELDS.has(key) || Object.hasOwn(fields, key)) {
      (conflicts[key] ??= []).push(value);
    } else {
      fields[key] = value;
    }
  }
  // Use one scalar field so arbitrary keys cannot become VictoriaLogs metadata or labels.
  if (Object.keys(conflicts).length > 0) fields.structured_conflicts = JSON.stringify(conflicts);
  return fields;
}

function toVictoriaLogRecord(input) {
  if (!input || typeof input.raw !== "string" || typeof input.timestamp !== "string" || !RFC3339.test(input.timestamp)) {
    return undefined;
  }

  const levelMatch = input.raw.match(/^\[(trace|debug|info|warn|error|fatal)\]\s*/i);
  const level = levelMatch && DOZZLE_LEVELS.has(levelMatch[1].toLowerCase()) ? levelMatch[1].toLowerCase() : "info";
  const withoutLevel = levelMatch ? input.raw.slice(levelMatch[0].length) : input.raw;
  const componentMatch = withoutLevel.match(/^\[([^\]\s]{1,128})\]\s*/);
  const component = componentMatch ? componentMatch[1] : "console";
  const body = componentMatch ? withoutLevel.slice(componentMatch[0].length) : withoutLevel;

  // Normalization only: application source logging owns secret redaction and
  // this record retains the complete operational message and new fields.
  return {
    ...parseStructuredFields(body),
    app: "clashcookies",
    component,
    docker_stream: input.stream ?? "unknown",
    level,
    message: input.raw,
    source: "docker-jsonfile",
    timestamp: input.timestamp,
  };
}

function logSafe(message) {
  process.stderr.write(`[victorialogs-ingest] ${message}\n`);
}

// Frame Docker lines while retaining at most a partial line and the current pipe chunk.
function consumeBoundedLines(stream, streamName, onLine, onOversized, onBlocked) {
  let buffer = "";
  let discardingOversized = false;
  let ended = false;
  stream.setEncoding("utf8");

  function drain() {
    let newline;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, newline);
      if (!discardingOversized && Buffer.byteLength(line, "utf8") > MAX_PARTIAL_LINE_BYTES) {
        onOversized(streamName);
      } else if (!discardingOversized && onLine(line.replace(/\r$/, ""), streamName) === false) {
        // Keep the unconsumed line and the rest of this pipe chunk.
        onBlocked(drain);
        return;
      }
      discardingOversized = false;
      buffer = buffer.slice(newline + 1);
    }
    if (discardingOversized || Buffer.byteLength(buffer, "utf8") > MAX_PARTIAL_LINE_BYTES) {
      buffer = "";
      if (!discardingOversized) onOversized(streamName);
      discardingOversized = true;
    } else if (ended && buffer) {
      if (onLine(buffer.replace(/\r$/, ""), streamName) === false) {
        onBlocked(drain);
        return;
      }
      buffer = "";
    }
  }
  function onData(chunk) {
    buffer += chunk;
    drain();
  }
  function onEnd() {
    ended = true;
    if (!stream.isPaused()) drain();
  }
  stream.on("data", onData);
  stream.once("end", onEnd);
  return {
    drain,
    detach() {
      stream.pause();
      stream.off("data", onData);
      stream.off("end", onEnd);
    },
  };
}

function defaultPostBatch(endpointUrl, records) {
  const body = `${records.map((record) => JSON.stringify(record)).join("\n")}\n`;
  const transport = endpointUrl.protocol === "https:" ? https : http;
  return new Promise((resolve, reject) => {
    function finish(error) {
      clearTimeout(deadline);
      if (error) reject(error);
      else resolve();
    }
    const request = transport.request(
      endpointUrl,
      {
        method: "POST",
        headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) },
      },
      (response) => {
        response.once("close", () => {
          if (!response.complete) finish(new Error("response_incomplete"));
        });
        response.once("error", () => finish(new Error("response_incomplete")));
        response.once("end", () => {
          if (response.statusCode && response.statusCode >= 200 && response.statusCode < 300) finish();
          else finish(new Error(`http_${response.statusCode ?? "unknown"}`));
        });
        response.resume();
      },
    );
    const deadline = setTimeout(() => {
      finish(new Error("timeout"));
      request.destroy();
    }, POST_TIMEOUT_MS);
    request.once("error", finish);
    request.end(body);
  });
}

function postFailureReason(error) {
  const reason = error?.code ?? error?.message;
  return /^(?:timeout|response_incomplete|http_(?:[1-5]\d{2}|unknown)|E[A-Z0-9_]+|HPE_[A-Z0-9_]+)$/.test(reason)
    ? reason
    : "unknown";
}

function sourceInvocation(sourceMode, since, container, helperPath) {
  if (sourceMode === "docker") {
    return { command: "docker", args: ["logs", "--follow", "--timestamps", "--since", since, container] };
  }
  if (sourceMode === "authorized-helper") {
    return { command: "/usr/bin/sudo", args: ["-n", helperPath, `--since=${since}`] };
  }
  throw new Error(`Unsupported source mode: ${sourceMode}`);
}

function createForwarder(options = {}) {
  const endpointUrl = validateEndpoint(options.endpoint ?? DEFAULT_ENDPOINT);
  const container = options.container ?? "clashcookies-app";
  const initialSince = options.since ?? "1s";
  const sourceMode = options.sourceMode ?? "docker";
  const helperPath = options.helperPath ?? DEFAULT_HELPER;
  const spawnProcess = options.spawnProcess ?? ((command, args) => spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] }));
  const postBatch = options.postBatch ?? ((records) => defaultPostBatch(endpointUrl, records));
  const sleep = options.sleep ?? ((milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)));
  const now = options.now ?? (() => Date.now());
  if (!/^[A-Za-z0-9_.-]{1,128}$/.test(container)) throw new Error("Invalid container name.");
  if (!SAFE_SINCE.test(initialSince)) throw new Error("Invalid initial --since value.");

  const state = {
    acceptedRecords: 0,
    cliDiagnostics: 0,
    discardedLines: 0,
    droppedWhileBusy: 0,
    failedBatches: 0,
    forwardedRecords: 0,
    lastSeenTimestamp: null,
    oversizedLines: 0,
    oversizedRecords: 0,
    reconnects: 0,
    sourceStderrRecords: 0,
    sourceStdoutRecords: 0,
    unconfirmedSourceRecords: 0,
  };
  let batch = [];
  let batchBytes = 0;
  let activeFlush = null;
  let resumeSource = null;
  let currentStop = null;
  let reconnectTimer = null;
  let resolveReconnect = null;
  let lossTimer = null;
  let stopped = false;
  let runPromise = null;
  let lastReportedLoss = "";

  function currentTimestamp() {
    return new Date(now()).toISOString();
  }

  function enqueue(record, kind = "source") {
    const encoded = JSON.stringify(record);
    const encodedBytes = Buffer.byteLength(encoded, "utf8") + 1;
    if (encodedBytes > MAX_BATCH_BYTES) {
      state.oversizedRecords += 1;
      return true;
    }
    if (!activeFlush && (batch.length >= MAX_BATCH_RECORDS || batchBytes + encodedBytes > MAX_BATCH_BYTES)) {
      flush();
    }
    if (batch.length >= MAX_BATCH_RECORDS || batchBytes + encodedBytes > MAX_BATCH_BYTES) {
      return false;
    }
    batch.push(record);
    batchBytes += encodedBytes;
    if (kind === "source") state.acceptedRecords += 1;
    if (batch.length >= MAX_BATCH_RECORDS || batchBytes >= MAX_BATCH_BYTES) flush();
    return true;
  }

  function flush() {
    if (activeFlush) return activeFlush;
    if (batch.length === 0) return Promise.resolve();
    const records = batch;
    batch = [];
    batchBytes = 0;
    activeFlush = Promise.resolve()
      .then(() => postBatch(records))
      .then(() => {
        state.forwardedRecords += records.length;
      })
      .catch((error) => {
        state.failedBatches += 1;
        const sourceRecords = records.filter((record) => record.source === "docker-jsonfile").length;
        state.unconfirmedSourceRecords += sourceRecords;
        logSafe(`event=ingest_failed records=${records.length} source_records=${sourceRecords} reason=${postFailureReason(error)}`);
      })
      .finally(() => {
        activeFlush = null;
        if (batch.length > 0) flush();
        resumeSource?.();
      });
    return activeFlush;
  }

  async function flushAll() {
    while (activeFlush || batch.length > 0) await flush();
  }

  function emitEvent(event, fields = {}) {
    const level = /(?:gap|loss|failed|diagnostic)/.test(event) ? "warn" : "info";
    const fieldText = Object.entries(fields)
      .filter(([, value]) => value !== null && value !== undefined && value !== "")
      .map(([key, value]) => `${key}=${String(value).replace(/[\s\r\n]+/g, "_")}`)
      .join(" ");
    const queued = enqueue(
      {
        ...fields,
        app: "clashcookies",
        component: "victorialogs-ingest",
        event,
        level,
        message: `[${level}] [victorialogs-ingest] event=${event}${fieldText ? ` ${fieldText}` : ""}`,
        source: "forwarder",
        timestamp: currentTimestamp(),
      },
      "forwarder",
    );
    logSafe(`event=${event}${fieldText ? ` ${fieldText}` : ""}`);
    return queued;
  }

  function reportLossEvidence(force = false) {
    const counters = {
      cli_diagnostics: state.cliDiagnostics,
      discarded_lines: state.discardedLines,
      dropped_busy: state.droppedWhileBusy,
      failed_batches: state.failedBatches,
      oversized_lines: state.oversizedLines,
      oversized_records: state.oversizedRecords,
      unconfirmed_source_records: state.unconfirmedSourceRecords,
    };
    const values = Object.values(counters);
    if (!values.some(Boolean)) return;
    const snapshot = values.join(",");
    if (!force && snapshot === lastReportedLoss) return;
    if (emitEvent("ingest_loss", counters)) lastReportedLoss = snapshot;
  }

  function handleLine(line, streamName) {
    const input = parseInputLine(line, streamName);
    if (!input) {
      state.cliDiagnostics += 1;
      return;
    }
    const record = toVictoriaLogRecord(input);
    if (!record) {
      state.discardedLines += 1;
      return;
    }
    if (!enqueue(record)) return false;
    if (!state.lastSeenTimestamp || Date.parse(input.timestamp) >= Date.parse(state.lastSeenTimestamp)) {
      state.lastSeenTimestamp = input.timestamp;
    }
    if (streamName === "stderr") state.sourceStderrRecords += 1;
    else state.sourceStdoutRecords += 1;
  }

  function handleOversizedLine(streamName) {
    state.oversizedLines += 1;
    logSafe(`event=oversized_partial_line stream=${streamName}`);
  }

  function waitForSource(since) {
    let child;
    try {
      const invocation = sourceInvocation(sourceMode, since, container, helperPath);
      child = options.sourceFactory ? options.sourceFactory(since, invocation) : spawnProcess(invocation.command, invocation.args);
    } catch (error) {
      return Promise.resolve({ kind: "error", reason: "source_spawn_failed", detail: error instanceof Error ? error.message : "unknown" });
    }

    return new Promise((resolve) => {
      let settled = false;
      let stopTimer = null;
      let sourceResult = null;
      const streams = [child.stdout, child.stderr].filter(Boolean);
      const readers = [];
      function finish(force = false) {
        if (settled || !sourceResult || (resumeSource && !force)) return;
        settled = true;
        if (stopTimer) clearTimeout(stopTimer);
        resumeSource = null;
        currentStop = null;
        for (const reader of readers) reader.detach();
        resolve(sourceResult);
      }
      // Retry the blocked reader before resuming either pipe.
      function pauseSource(drain) {
        for (const stream of streams) stream.pause();
        resumeSource = () => {
          resumeSource = null;
          drain();
          if (resumeSource) return;
          for (const reader of readers) {
            if (reader.drain !== drain) reader.drain();
            if (resumeSource) return;
          }
          if (sourceResult) {
            finish();
            return;
          }
          for (const stream of streams) stream.resume();
        };
      }
      if (child.stdout) readers.push(consumeBoundedLines(child.stdout, "stdout", handleLine, handleOversizedLine, pauseSource));
      if (child.stderr) readers.push(consumeBoundedLines(child.stderr, "stderr", handleLine, handleOversizedLine, pauseSource));
      function sourceClosed(result) {
        if (settled) return;
        sourceResult ??= result;
        finish();
      }
      currentStop = () => {
        // A blocked or broken Docker CLI cannot hold shutdown indefinitely.
        stopTimer = setTimeout(() => {
          logSafe("event=source_stop_timeout");
          sourceResult = { kind: "stopped", reason: "requested" };
          finish(true);
        }, 5000);
        if (typeof child.kill === "function") child.kill("SIGTERM");
      };
      child.once("error", (error) => sourceClosed({ kind: "error", reason: "source_error", detail: error instanceof Error ? error.message : "unknown" }));
      child.once("close", (code) => sourceClosed({ kind: "close", reason: "source_closed", code: Number.isInteger(code) ? code : "unknown" }));
    });
  }

  async function delayBeforeReconnect(milliseconds) {
    if (stopped) return;
    await new Promise((resolve) => {
      resolveReconnect = resolve;
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        resolveReconnect = null;
        resolve();
      }, milliseconds);
    });
  }

  async function run() {
    let reconnectDelay = INITIAL_RECONNECT_DELAY_MS;
    let attempt = 0;
    while (!stopped) {
      const since = state.lastSeenTimestamp ?? initialSince;
      emitEvent(attempt === 0 ? "source_connected" : "source_reconnect", {
        attempt,
        resume_since: since,
        source_mode: sourceMode,
      });
      const result = await waitForSource(since);
      if (stopped || result.kind === "stopped") break;

      state.reconnects += 1;
      emitEvent("source_gap", {
        last_seen_timestamp: state.lastSeenTimestamp,
        reconnect_delay_ms: reconnectDelay,
        reason: result.reason,
        resume_since: since,
        source_exit_code: result.code,
      });
      reportLossEvidence(true);
      await flushAll();
      await delayBeforeReconnect(reconnectDelay);
      reconnectDelay = Math.min(MAX_RECONNECT_DELAY_MS, reconnectDelay * 2);
      attempt += 1;
    }
    reportLossEvidence(true);
    await flushAll();
  }

  function start() {
    if (runPromise) return runPromise;
    lossTimer = setInterval(() => {
      reportLossEvidence();
      flush();
    }, FLUSH_INTERVAL_MS);
    runPromise = run().finally(() => {
      if (lossTimer) clearInterval(lossTimer);
      lossTimer = null;
    });
    return runPromise;
  }

  async function stop() {
    if (stopped) return runPromise;
    stopped = true;
    if (lossTimer) clearInterval(lossTimer);
    lossTimer = null;
    if (reconnectTimer) clearTimeout(reconnectTimer);
    reconnectTimer = null;
    if (resolveReconnect) resolveReconnect();
    resolveReconnect = null;
    if (currentStop) currentStop();
    if (runPromise) await runPromise;
    else await flushAll();
  }

  return { start, stop, state };
}

async function main() {
  const forwarder = createForwarder({
    container: option("container", "clashcookies-app"),
    endpoint: option("endpoint", DEFAULT_ENDPOINT),
    helperPath: option("helper", DEFAULT_HELPER),
    since: option("since", "1s"),
    sourceMode: option("source", "docker"),
  });
  let stopping = false;
  const stop = async (signal) => {
    if (stopping) return;
    stopping = true;
    await forwarder.stop();
    logSafe(`event=stopped signal=${signal} accepted=${forwarder.state.acceptedRecords} forwarded=${forwarder.state.forwardedRecords} reconnects=${forwarder.state.reconnects}`);
    process.exit(0);
  };
  process.once("SIGINT", () => void stop("SIGINT"));
  process.once("SIGTERM", () => void stop("SIGTERM"));
  await forwarder.start();
}

if (require.main === module) {
  main().catch((error) => {
    logSafe(error instanceof Error ? error.message : "startup_failed");
    process.exitCode = 2;
  });
}

module.exports = {
  MAX_BATCH_BYTES,
  MAX_BATCH_RECORDS,
  MAX_PARTIAL_LINE_BYTES,
  consumeBoundedLines,
  createForwarder,
  parseInputLine,
  parseStructuredFields,
  toVictoriaLogRecord,
  validateEndpoint,
};
