#!/usr/bin/env node

"use strict";

const crypto = require("node:crypto");
const readline = require("node:readline");

const CATEGORICAL_FIELDS = new Set([
  "cadence_reason",
  "error_code",
  "event",
  "failure_code",
  "job",
  "mode",
  "operation",
  "outcome",
  "reason",
  "result",
  "scheduler",
  "source",
  "stage",
  "status",
  "trigger",
]);
const CORRELATION_FIELDS = new Set(["activity_observe_cycle_id", "runId", "run_id"]);
const NUMERIC_FIELDS = new Map([
  ["attempt", [0, 100000]],
  ["count", [0, 100000000]],
  ["duration_ms", [0, 3600000]],
  ["durationMs", [0, 3600000]],
  ["in_flight", [0, 100000]],
  ["interval_minutes", [0, 1000000]],
  ["member_count", [0, 100000]],
  ["observed_clan_count", [0, 100000]],
  ["penalty_ms", [0, 3600000]],
  ["queue_depth", [0, 100000]],
  ["scheduled_at_ms", [0, 4102444800000]],
  ["spacing_ms", [0, 3600000]],
  ["violation_count", [0, 100000]],
]);
const FIELD_ALIASES = new Map([
  ["durationMs", "duration_ms"],
  ["source", "source_kind"],
]);
const ENUM_VALUES = {
  mode: new Set(["active", "development", "mirror", "production", "staging"]),
  outcome: new Set(["failure", "invalid_context", "partial", "skipped", "started", "success", "unknown"]),
  status: new Set([
    "active",
    "blocked",
    "complete",
    "deleted",
    "expired",
    "failed",
    "failure",
    "invalid",
    "missing",
    "noop",
    "partial",
    "running",
    "skipped",
    "started",
    "success",
    "terminal",
    "unavailable",
    "unknown",
  ]),
};
const LEVELS = new Set(["trace", "debug", "info", "warn", "error", "fatal"]);
const SAFE_CATEGORY = /^[A-Za-z][A-Za-z0-9_:-]{0,63}$/;
const RFC3339_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/;
const SAMPLE_SALT = crypto.randomBytes(32);

function option(name, fallback) {
  const prefix = `--${name}=`;
  const argument = process.argv.find((value) => value.startsWith(prefix));
  return argument ? argument.slice(prefix.length) : fallback;
}

const maxRecords = Number(option("max-records", "10000"));
const maxBytes = Number(option("max-bytes", String(5 * 1024 * 1024)));

if (!Number.isInteger(maxRecords) || maxRecords < 1 || !Number.isInteger(maxBytes) || maxBytes < 1) {
  console.error("Invalid sample bounds.");
  process.exit(2);
}

function normalizedTimestamp(value) {
  if (typeof value !== "string" || !RFC3339_UTC.test(value)) {
    return undefined;
  }
  const timestamp = new Date(value);
  return Number.isNaN(timestamp.valueOf()) ? undefined : value;
}

function correlationValue(key, value) {
  if (key === "activity_observe_cycle_id" && !/^activity_observe_cycle:\d{10,20}$/.test(value)) {
    return undefined;
  }
  if (key === "run_id" && !/^c[a-z0-9]{20,32}$/.test(value)) {
    return undefined;
  }
  if (key === "runId" && !/^\d{10,30}:[a-z0-9]{4,16}$/.test(value)) {
    return undefined;
  }
  const kind = key === "activity_observe_cycle_id" ? "activity_observe_cycle" : key === "runId" ? "interaction_run" : "auto_role_run";
  const digest = crypto.createHmac("sha256", SAMPLE_SALT).update(`${kind}\0${value}`).digest("hex").slice(0, 32);
  return { id: `corr_${digest}`, kind };
}

function sanitizeCategory(key, value) {
  if (!SAFE_CATEGORY.test(value)) {
    return undefined;
  }
  const normalized = value.toLowerCase();
  const allowedValues = ENUM_VALUES[key];
  return allowedValues && !allowedValues.has(normalized) ? undefined : normalized;
}

function sanitizeNumber(key, value) {
  const bounds = NUMERIC_FIELDS.get(key);
  if (!bounds || !/^\d{1,13}$/.test(value)) {
    return undefined;
  }
  const numericValue = Number(value);
  return Number.isSafeInteger(numericValue) && numericValue >= bounds[0] && numericValue <= bounds[1]
    ? numericValue
    : undefined;
}

function parseInputLine(line) {
  try {
    const parsed = JSON.parse(line);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return {
        raw: typeof parsed.log === "string" ? parsed.log : typeof parsed.message === "string" ? parsed.message : "",
        timestamp: parsed.time || parsed.timestamp,
      };
    }
  } catch {
    // Ordinary `docker logs --timestamps` input is handled below.
  }

  const timestampMatch = line.match(/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z)\s+(.+)$/);
  return timestampMatch ? { raw: timestampMatch[2], timestamp: timestampMatch[1] } : undefined;
}

function sanitizeRecord(input) {
  const timestamp = normalizedTimestamp(input.timestamp);
  if (!timestamp) {
    return undefined;
  }

  const levelMatch = input.raw.match(/^\[(trace|debug|info|warn|error|fatal)\]\s*/i);
  const level = levelMatch && LEVELS.has(levelMatch[1].toLowerCase()) ? levelMatch[1].toLowerCase() : undefined;
  if (!level) {
    return undefined;
  }
  const withoutLevel = input.raw.slice(levelMatch[0].length);
  const componentMatch = withoutLevel.match(/^\[([A-Za-z0-9:_-]{1,64})\]\s*/);
  if (!componentMatch) {
    return undefined;
  }
  const component = componentMatch[1].toLowerCase();
  const remainder = withoutLevel.slice(componentMatch[0].length);
  const structuredPrefix = remainder.match(/^(?:[A-Za-z][A-Za-z0-9_]*=[^\s]+\s*)+/);
  const fields = {};
  const correlation = [];

  if (structuredPrefix) {
    const tokens = structuredPrefix[0].trim().match(/[A-Za-z][A-Za-z0-9_]*=[^\s]+/g) || [];
    for (const token of tokens) {
      const separator = token.indexOf("=");
      const key = token.slice(0, separator);
      const value = token.slice(separator + 1);
      if (key === "error") {
        fields.error_present = true;
        break;
      }
      if (CORRELATION_FIELDS.has(key)) {
        const safeCorrelation = correlationValue(key, value);
        if (safeCorrelation) {
          correlation.push(safeCorrelation);
        }
        continue;
      }
      if (CATEGORICAL_FIELDS.has(key)) {
        const safeValue = sanitizeCategory(key, value);
        if (safeValue !== undefined) {
          fields[FIELD_ALIASES.get(key) || key] = safeValue;
        }
        continue;
      }
      if (NUMERIC_FIELDS.has(key)) {
        const safeValue = sanitizeNumber(key, value);
        if (safeValue !== undefined) {
          fields[FIELD_ALIASES.get(key) || key] = safeValue;
        }
        continue;
      }
      break;
    }
  }

  if (correlation.length > 0) {
    fields.correlation_id = correlation[0].id;
    fields.correlation_kind = correlation[0].kind;
  }

  const messageParts = [`[${level}]`, `[${component}]`];
  for (const [key, value] of Object.entries(fields)) {
    messageParts.push(`${key}=${value}`);
  }

  return {
    app: "clashcookies",
    component,
    level,
    message: messageParts.join(" "),
    source: "bounded-sanitized-sample",
    timestamp,
    ...fields,
  };
}

async function main() {
  const input = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  let inputBytes = 0;
  let seen = 0;
  let accepted = 0;
  let dropped = 0;
  let truncated = false;

  for await (const line of input) {
    const lineBytes = Buffer.byteLength(line, "utf8") + 1;
    if (inputBytes + lineBytes > maxBytes || accepted >= maxRecords) {
      truncated = true;
      break;
    }
    inputBytes += lineBytes;
    seen += 1;
    const parsed = parseInputLine(line);
    const sanitized = parsed ? sanitizeRecord(parsed) : undefined;
    if (!sanitized) {
      dropped += 1;
      continue;
    }
    process.stdout.write(`${JSON.stringify(sanitized)}\n`);
    accepted += 1;
  }

  console.error(`sanitized_records=${accepted} dropped_records=${dropped} seen_records=${seen} truncated=${truncated}`);
}

main().catch(() => {
  console.error("Sanitized sample processing failed.");
  process.exitCode = 1;
});
