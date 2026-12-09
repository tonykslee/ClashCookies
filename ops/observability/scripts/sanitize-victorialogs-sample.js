#!/usr/bin/env node

"use strict";

const readline = require("node:readline");

const ALLOWED_FIELDS = new Set([
  "attempt",
  "cadence_reason",
  "count",
  "duration_ms",
  "error_code",
  "event",
  "failure_code",
  "in_flight",
  "interval_minutes",
  "job",
  "mode",
  "operation",
  "outcome",
  "penalty_ms",
  "queue_depth",
  "reason",
  "result",
  "scheduler",
  "spacing_ms",
  "stage",
  "status",
  "trigger",
  "violation_count",
]);

const LEVELS = new Set(["trace", "debug", "info", "warn", "error", "fatal"]);
const SAFE_VALUE = /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,127}$/;

function option(name, fallback) {
  const prefix = `--${name}=`;
  const argument = process.argv.find((value) => value.startsWith(prefix));
  return argument ? argument.slice(prefix.length) : fallback;
}

const maxRecords = Number(option("max-records", "10000"));
const maxBytes = Number(option("max-bytes", String(5 * 1024 * 1024)));
const source = option("source", "bounded-sanitized-sample");

if (
  !Number.isInteger(maxRecords) ||
  maxRecords < 1 ||
  !Number.isInteger(maxBytes) ||
  maxBytes < 1 ||
  !SAFE_VALUE.test(source)
) {
  console.error("Invalid sample bounds.");
  process.exit(2);
}

function normalizedTimestamp(value) {
  if (typeof value !== "string" || value.length === 0) {
    return undefined;
  }
  const timestamp = new Date(value);
  return Number.isNaN(timestamp.valueOf()) ? undefined : timestamp.toISOString();
}

function sanitizeValue(key, value) {
  if (key === "error") {
    return "true";
  }
  if (typeof value !== "string" || !SAFE_VALUE.test(value)) {
    return undefined;
  }
  return value;
}

function sanitizeRecord(input) {
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    return undefined;
  }

  const raw = typeof input.log === "string" ? input.log : typeof input.message === "string" ? input.message : "";
  const levelMatch = raw.match(/^\[(trace|debug|info|warn|error|fatal)\]\s*/i);
  const level = levelMatch && LEVELS.has(levelMatch[1].toLowerCase()) ? levelMatch[1].toLowerCase() : "info";
  const withoutLevel = levelMatch ? raw.slice(levelMatch[0].length) : raw;
  const componentMatch = withoutLevel.match(/^\[([A-Za-z0-9:_-]{1,64})\]\s*/);
  const component = componentMatch ? componentMatch[1] : "unclassified";
  const remainder = componentMatch ? withoutLevel.slice(componentMatch[0].length) : withoutLevel;
  const fields = {};
  const tokens = remainder.match(/[A-Za-z][A-Za-z0-9_]*=[^\s]+/g) || [];

  for (const token of tokens) {
    const separator = token.indexOf("=");
    const key = token.slice(0, separator);
    const value = token.slice(separator + 1);
    if (key === "error") {
      fields.error_present = true;
      continue;
    }
    if (!ALLOWED_FIELDS.has(key)) {
      continue;
    }
    const safeValue = sanitizeValue(key, value);
    if (safeValue !== undefined) {
      fields[key] = safeValue;
    }
  }

  const messageParts = [`[${level}]`, `[${component}]`];
  for (const [key, value] of Object.entries(fields)) {
    messageParts.push(`${key}=${value}`);
  }

  const result = {
    app: "clashcookies",
    component,
    level,
    message: messageParts.join(" "),
    source,
  };
  const timestamp = normalizedTimestamp(input.time || input.timestamp);
  if (timestamp) {
    result.timestamp = timestamp;
  }
  Object.assign(result, fields);
  return result;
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
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      dropped += 1;
      continue;
    }
    const sanitized = sanitizeRecord(parsed);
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
