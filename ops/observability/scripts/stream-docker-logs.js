#!/usr/bin/env node

"use strict";

const { spawn } = require("node:child_process");
const http = require("node:http");
const https = require("node:https");
const readline = require("node:readline");

const DEFAULT_ENDPOINT =
  "http://127.0.0.1:9428/insert/jsonline?_msg_field=message&_time_field=timestamp&_stream_fields=app,level";
const MAX_BATCH_RECORDS = 100;
const MAX_BATCH_BYTES = 256 * 1024;
const FLUSH_INTERVAL_MS = 5000;
const DOZZLE_LEVELS = new Set(["trace", "debug", "info", "warn", "error", "fatal"]);
const STRUCTURED_FIELD = /([A-Za-z][A-Za-z0-9_.:-]{0,127})=("[^"]*"|'[^']*'|[^\s]+)/g;
const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/;
const IDENTIFIER_FIELD = /(?:^|[_:.])(?:id|tag|user|guild|channel|message|interaction|player|clan|war|sync|cycle|run|request|correlation)(?:$|[_:.])/i;

function option(name, fallback) {
  const prefix = `--${name}=`;
  const argument = process.argv.find((value) => value.startsWith(prefix));
  return argument ? argument.slice(prefix.length) : fallback;
}

function parseInputLine(line) {
  try {
    const parsed = JSON.parse(line);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const raw = typeof parsed.log === "string" ? parsed.log : typeof parsed.message === "string" ? parsed.message : "";
      return { raw, timestamp: parsed.time || parsed.timestamp };
    }
  } catch {
    // docker logs --timestamps emits a plain RFC3339 prefix.
  }

  const timestampMatch = String(line).match(/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z)\s+(.+)$/);
  return timestampMatch ? { raw: timestampMatch[2], timestamp: timestampMatch[1] } : undefined;
}

function parseScalar(key, value) {
  const quoted = value.match(/^("|')(.*)\1$/);
  const text = quoted ? quoted[2] : value;
  if (!IDENTIFIER_FIELD.test(key) && /^-?\d+(?:\.\d+)?$/.test(text)) {
    const number = Number(text);
    if (Number.isFinite(number)) return number;
  }
  return text;
}

function parseStructuredFields(raw) {
  const fields = {};
  let match;
  while ((match = STRUCTURED_FIELD.exec(raw))) fields[match[1]] = parseScalar(match[1], match[2]);
  STRUCTURED_FIELD.lastIndex = 0;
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

  // This is normalization only. The source logger has already redacted secrets;
  // all operational text and newly introduced structured fields are retained.
  return {
    ...parseStructuredFields(body),
    app: "clashcookies",
    component,
    level,
    message: input.raw,
    source: "docker-jsonfile",
    timestamp: input.timestamp,
  };
}

function logSafe(message) {
  process.stderr.write(`[victorialogs-ingest] ${message}\n`);
}

async function main() {
  const container = option("container", "clashcookies-app");
  const endpoint = option("endpoint", DEFAULT_ENDPOINT);
  const since = option("since", "1s");
  if (!/^[A-Za-z0-9_.-]{1,128}$/.test(container)) throw new Error("Invalid container name.");

  const endpointUrl = new URL(endpoint);
  if (!/^https?:$/.test(endpointUrl.protocol)) throw new Error("Invalid VictoriaLogs endpoint.");

  let batch = [];
  let batchBytes = 0;
  let inFlight = false;
  let droppedWhileBusy = 0;
  let accepted = 0;
  let discarded = 0;

  function postBatch(records) {
    if (records.length === 0) return Promise.resolve();
    const body = `${records.map((record) => JSON.stringify(record)).join("\n")}\n`;
    const transport = endpointUrl.protocol === "https:" ? https : http;
    return new Promise((resolve, reject) => {
      const request = transport.request(
        endpointUrl,
        { method: "POST", headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) }, timeout: 10_000 },
        (response) => {
          response.resume();
          response.once("end", () => {
            if (response.statusCode && response.statusCode >= 200 && response.statusCode < 300) resolve();
            else reject(new Error(`http_${response.statusCode ?? "unknown"}`));
          });
        },
      );
      request.once("timeout", () => request.destroy(new Error("timeout")));
      request.once("error", reject);
      request.end(body);
    });
  }

  async function flush() {
    if (inFlight || batch.length === 0) return;
    inFlight = true;
    const records = batch;
    batch = [];
    batchBytes = 0;
    try {
      await postBatch(records);
    } catch (error) {
      // Docker's json-file remains the recovery source. This optional forwarder
      // never retains a second raw-log queue when VictoriaLogs is unavailable.
      logSafe(`event=ingest_failed records=${records.length} reason=${error instanceof Error ? error.message : "unknown"}`);
    } finally {
      inFlight = false;
      if (batch.length > 0) void flush();
    }
  }

  function addRecord(record) {
    const encodedBytes = Buffer.byteLength(JSON.stringify(record), "utf8") + 1;
    if (inFlight && (batch.length >= MAX_BATCH_RECORDS || batchBytes + encodedBytes > MAX_BATCH_BYTES)) {
      droppedWhileBusy += 1;
      return;
    }
    batch.push(record);
    batchBytes += encodedBytes;
    accepted += 1;
    if (batch.length >= MAX_BATCH_RECORDS || batchBytes >= MAX_BATCH_BYTES) void flush();
  }

  const docker = spawn("docker", ["logs", "--follow", "--timestamps", "--since", since, container], { stdio: ["ignore", "pipe", "pipe"] });
  const input = readline.createInterface({ input: docker.stdout, crlfDelay: Infinity });
  input.on("line", (line) => {
    const record = toVictoriaLogRecord(parseInputLine(line));
    if (!record) {
      discarded += 1;
      return;
    }
    addRecord(record);
  });
  docker.stderr.on("data", () => undefined);

  const flushTimer = setInterval(() => void flush(), FLUSH_INTERVAL_MS);
  let shuttingDown = false;
  async function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    clearInterval(flushTimer);
    input.close();
    docker.kill("SIGTERM");
    await flush();
    logSafe(`event=stopped signal=${signal} accepted=${accepted} discarded=${discarded} dropped_busy=${droppedWhileBusy}`);
  }

  process.once("SIGINT", () => void shutdown("SIGINT").finally(() => process.exit(0)));
  process.once("SIGTERM", () => void shutdown("SIGTERM").finally(() => process.exit(0)));
  docker.once("error", () => {
    logSafe("event=source_failed reason=docker_unavailable");
    process.exitCode = 1;
  });
  docker.once("close", (code) => {
    if (!shuttingDown) {
      logSafe(`event=source_stopped exit_code=${Number.isInteger(code) ? code : "unknown"}`);
      process.exitCode = code && code !== 0 ? 1 : 0;
    }
  });
}

if (require.main === module) {
  main().catch((error) => {
    logSafe(error instanceof Error ? error.message : "startup_failed");
    process.exitCode = 2;
  });
}

module.exports = { parseInputLine, parseStructuredFields, toVictoriaLogRecord };
