#!/usr/bin/env node

"use strict";

// Independent observability health watchdog (#2290).
//
// Runs as a short systemd oneshot. It reads only loopback endpoints and systemd unit state, never
// the Docker socket, Dusk's database, Grafana or any log content. It reports reason codes only,
// never URLs, credentials or log text. It never restarts, repairs or replays anything.

const fs = require("node:fs");
const path = require("node:path");
const { execFile } = require("node:child_process");

const MIB = 1024 * 1024;
const GIB = 1024 * MIB;
const LOSS_FIELDS = [
  "dropped_busy",
  "failed_batches",
  "unconfirmed_source_records",
  "oversized_records",
  "oversized_lines",
  "discarded_lines",
];

const DEFAULTS = Object.freeze({
  forwarderUnit: "victorialogs-ingest.service",
  storeUrl: "http://127.0.0.1:9428",
  appHealthUrl: "http://127.0.0.1:8085/healthz",
  staleSeconds: 300,
  lossWindowSeconds: 900,
  diskPath: "/",
  diskWarnBytes: 10 * GIB,
  diskCriticalBytes: 4 * GIB,
  reminderSeconds: 12 * 3600,
  confirmRuns: 2,
  httpTimeoutMs: 5000,
  notifyUrl: "",
  stateDir: "",
});

function positiveNumber(value, fallback) {
  if (value === undefined || value === "") return fallback;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function loadConfig(env) {
  return {
    forwarderUnit: env.WATCHDOG_FORWARDER_UNIT || DEFAULTS.forwarderUnit,
    storeUrl: (env.WATCHDOG_STORE_URL || DEFAULTS.storeUrl).replace(/\/+$/, ""),
    appHealthUrl: env.WATCHDOG_APP_HEALTH_URL || DEFAULTS.appHealthUrl,
    staleSeconds: positiveNumber(env.WATCHDOG_STALE_SECONDS, DEFAULTS.staleSeconds),
    lossWindowSeconds: positiveNumber(env.WATCHDOG_LOSS_WINDOW_SECONDS, DEFAULTS.lossWindowSeconds),
    diskPath: env.WATCHDOG_DISK_PATH || DEFAULTS.diskPath,
    diskWarnBytes: positiveNumber(env.WATCHDOG_DISK_WARN_BYTES, DEFAULTS.diskWarnBytes),
    diskCriticalBytes: positiveNumber(env.WATCHDOG_DISK_CRITICAL_BYTES, DEFAULTS.diskCriticalBytes),
    reminderSeconds: positiveNumber(env.WATCHDOG_REMINDER_SECONDS, DEFAULTS.reminderSeconds),
    confirmRuns: positiveNumber(env.WATCHDOG_CONFIRM_RUNS, DEFAULTS.confirmRuns) >= 2 ? 2 : 1,
    httpTimeoutMs: positiveNumber(env.WATCHDOG_HTTP_TIMEOUT_MS, DEFAULTS.httpTimeoutMs),
    notifyUrl: (env.WATCHDOG_NOTIFY_URL || "").trim(),
    stateDir: env.WATCHDOG_STATE_DIR || env.STATE_DIRECTORY || "",
  };
}

function notifyUrlProblem(url) {
  if (!url) return "not_configured";
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return "invalid";
  }
  const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname);
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && loopback)) return "must_be_https";
  return undefined;
}

async function httpRequest(url, { method = "GET", body, timeoutMs, headers } = {}) {
  const response = await fetch(url, {
    method,
    body,
    headers,
    redirect: "manual",
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await response.text();
  return { status: response.status, text: text.slice(0, 1_000_000) };
}

function defaultSystemctlState(unit, timeoutMs) {
  return new Promise((resolve, reject) => {
    execFile(
      "systemctl",
      ["show", unit, "--property=ActiveState", "--value"],
      { timeout: timeoutMs, windowsHide: true },
      (error, stdout) => (error ? reject(error) : resolve(String(stdout).trim())),
    );
  });
}

function defaultDiskFree(diskPath) {
  const stat = fs.statfsSync(diskPath);
  return Number(stat.bavail) * Number(stat.bsize);
}

function parseJsonLines(text) {
  const rows = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    rows.push(JSON.parse(line));
  }
  return rows;
}

function sumMetric(text, name, labelFilter) {
  let total = 0;
  let seen = false;
  for (const line of text.split("\n")) {
    if (!line.startsWith(name)) continue;
    const rest = line.slice(name.length);
    if (rest[0] !== "{" && rest[0] !== " ") continue;
    if (labelFilter && !rest.includes(labelFilter)) continue;
    const value = Number(line.slice(line.lastIndexOf(" ") + 1));
    if (Number.isFinite(value)) {
      total += value;
      seen = true;
    }
  }
  return seen ? total : undefined;
}

function toSeconds(value) {
  return Math.round(value / 1000);
}

// Pure evaluation. `probe` supplies each observation; any probe may throw and is classified.
async function evaluate(config, probes, previousCounters, nowMs) {
  const codes = new Set();
  const detail = {};
  const counters = {};

  const [forwarder, storeHealth, app] = await Promise.all([
    probes.forwarderState().then(
      (state) => ({ state }),
      () => ({ error: true }),
    ),
    probes.storeHealth().then(
      (status) => ({ status }),
      () => ({ error: true }),
    ),
    probes.appHealth().then(
      (status) => ({ status }),
      () => ({ error: true }),
    ),
  ]);

  if (forwarder.error) {
    codes.add("forwarder_state_unreadable");
  } else if (forwarder.state !== "active") {
    codes.add("forwarder_inactive");
    detail.forwarder = forwarder.state;
  }

  const storeUp = !storeHealth.error && storeHealth.status === 200;
  if (!storeUp) {
    codes.add("store_unavailable");
    detail.store = storeHealth.error ? "unreachable" : `http_${storeHealth.status}`;
  }

  const appUp = !app.error && app.status === 200;
  if (!appUp) {
    // An application incident, reported separately: silence in the log store is expected then.
    codes.add("app_down");
    detail.app = app.error ? "unreachable" : `http_${app.status}`;
  }

  if (storeUp) {
    try {
      const newest = await probes.newestRecordMs();
      const ageSeconds = newest === undefined ? undefined : Math.max(0, toSeconds(nowMs - newest));
      detail.newestRecordAgeSeconds = ageSeconds ?? "none_in_window";
      if (appUp && (ageSeconds === undefined || ageSeconds > config.staleSeconds)) {
        codes.add("ingest_stale");
      }
    } catch {
      codes.add("store_query_failed");
    }

    try {
      const lossEvents = await probes.recentLossEvents();
      if (lossEvents > 0) {
        codes.add("ingest_loss_reported");
        detail.forwarderLossEvents = lossEvents;
      }
    } catch {
      codes.add("store_query_failed");
    }

    try {
      const metrics = await probes.storeMetrics();
      counters.rowsDropped = metrics.rowsDropped;
      counters.insertErrors = metrics.insertErrors;
      for (const key of ["rowsDropped", "insertErrors"]) {
        const before = previousCounters && previousCounters[key];
        const now = counters[key];
        if (typeof before === "number" && typeof now === "number" && now > before) {
          codes.add("store_rejected_rows");
          detail[key] = now - before;
        }
      }
    } catch {
      codes.add("store_query_failed");
    }
  }

  try {
    const free = await probes.diskFreeBytes();
    detail.diskFreeGiB = Math.round((free / GIB) * 10) / 10;
    if (free < config.diskCriticalBytes) codes.add("disk_critical");
    else if (free < config.diskWarnBytes) codes.add("disk_low");
  } catch {
    codes.add("disk_unreadable");
  }

  return { codes: [...codes].sort(), detail, counters };
}

function buildProbes(config, deps) {
  const timeoutMs = config.httpTimeoutMs;
  const query = async (logsql) => {
    const response = await deps.http(`${config.storeUrl}/select/logsql/query`, {
      method: "POST",
      body: new URLSearchParams({ query: logsql }).toString(),
      headers: { "content-type": "application/x-www-form-urlencoded" },
      timeoutMs,
    });
    if (response.status !== 200) throw new Error("query_status");
    return parseJsonLines(response.text);
  };
  return {
    forwarderState: () => deps.systemctlState(config.forwarderUnit, timeoutMs),
    storeHealth: async () => (await deps.http(`${config.storeUrl}/health`, { timeoutMs })).status,
    appHealth: async () => (await deps.http(config.appHealthUrl, { timeoutMs })).status,
    newestRecordMs: async () => {
      // Dusk's own records only: the forwarder's self-events must not mask a silent application.
      const rows = await query("_time:1h source:docker-jsonfile -component:victorialogs-ingest | stats max(_time) as newest");
      const value = rows[0] && rows[0].newest;
      if (value === undefined) throw new Error("query_shape");
      if (value === "" || value === null) return undefined;
      const ms = Date.parse(value);
      if (!Number.isFinite(ms)) throw new Error("query_shape");
      return ms;
    },
    recentLossEvents: async () => {
      const clauses = LOSS_FIELDS.map((field) => `${field}:>0`).join(" OR ");
      const rows = await query(
        `_time:${Math.ceil(config.lossWindowSeconds)}s component:victorialogs-ingest event:ingest_loss (${clauses}) | stats count() as n`,
      );
      const n = Number(rows[0] && rows[0].n);
      if (!Number.isFinite(n)) throw new Error("query_shape");
      return n;
    },
    storeMetrics: async () => {
      const response = await deps.http(`${config.storeUrl}/metrics`, { timeoutMs });
      if (response.status !== 200) throw new Error("metrics_status");
      return {
        rowsDropped: sumMetric(response.text, "vl_rows_dropped_total"),
        insertErrors: sumMetric(response.text, "vl_http_errors_total", 'path="/insert/jsonline"'),
      };
    },
    diskFreeBytes: async () => deps.diskFree(config.diskPath),
  };
}

function readState(statePath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(statePath, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function writeState(statePath, state) {
  const tmp = `${statePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
  fs.renameSync(tmp, statePath);
}

function notificationBody(kind, result, notified) {
  const codes = result.codes.join(",") || "none";
  const detail = Object.entries(result.detail)
    .map(([k, v]) => `${k}=${v}`)
    .join(" ");
  if (kind === "recovery") return `recovered; previous=${(notified && notified.codes) || "unknown"}`;
  if (kind === "ok") return "ok";
  return `codes=${codes} ${detail}`.slice(0, 900);
}

async function notify(config, deps, kind, body) {
  const problem = notifyUrlProblem(config.notifyUrl);
  if (problem) return { ok: false, reason: `notify_${problem}` };
  const url = kind === "fail" ? `${config.notifyUrl.replace(/\/+$/, "")}/fail` : config.notifyUrl;
  try {
    const response = await deps.http(url, { method: "POST", body, timeoutMs: config.httpTimeoutMs });
    return response.status >= 200 && response.status < 300
      ? { ok: true }
      : { ok: false, reason: `notify_http_${response.status}` };
  } catch {
    return { ok: false, reason: "notify_unreachable" };
  }
}

// Returns { exitCode, summary }. Exit 0: healthy, or unhealthy and the incident is delivered or
// already delivered. Exit 1: a needed notification could not be delivered (visible in systemd and
// retried automatically on the next run because state is only advanced after delivery).
async function run(options = {}) {
  const config = loadConfig(options.env || process.env);
  const deps = {
    http: httpRequest,
    systemctlState: defaultSystemctlState,
    diskFree: defaultDiskFree,
    now: () => Date.now(),
    ...(options.deps || {}),
  };
  const log = options.log || ((line) => process.stdout.write(`${line}\n`));
  if (!config.stateDir) {
    log(JSON.stringify({ event: "watchdog_config_error", reason: "state_dir_missing" }));
    return { exitCode: 2 };
  }
  fs.mkdirSync(config.stateDir, { recursive: true, mode: 0o700 });
  const statePath = path.join(config.stateDir, "state.json");
  const state = readState(statePath);
  const nowMs = deps.now();

  const result = await evaluate(config, buildProbes(config, deps), state.counters, nowMs);
  // A code must appear in two consecutive runs before it opens an incident, so a restart or a
  // deploy that outlasts one probe does not page. Recovery is immediate.
  const rawCodes = result.codes;
  const previousRaw = Array.isArray(state.rawCodes) ? state.rawCodes : [];
  result.codes = config.confirmRuns > 1 ? rawCodes.filter((code) => previousRaw.includes(code)) : rawCodes;
  const healthy = result.codes.length === 0;
  const codesKey = result.codes.join(",");
  const notified = state.notified || { status: "ok", codes: "" };

  let action = "none";
  if (healthy) {
    action = notified.status === "fail" ? "recovery" : "ok";
  } else if (
    notified.status !== "fail" ||
    notified.codes !== codesKey ||
    nowMs - (notified.atMs || 0) >= config.reminderSeconds * 1000
  ) {
    action = "fail";
  }

  let delivery = { ok: true };
  if (action === "ok" && notifyUrlProblem(config.notifyUrl) === "not_configured") {
    action = "none";
  }
  if (action !== "none") {
    delivery = await notify(config, deps, action, notificationBody(action, result, notified));
  }

  const next = {
    counters: { ...(state.counters || {}), ...result.counters },
    notified,
    delivery: state.delivery || { consecutiveFailures: 0 },
    lastRunMs: nowMs,
    rawCodes,
    lastCodes: codesKey,
  };
  if (action !== "none") {
    if (delivery.ok) {
      next.delivery = { consecutiveFailures: 0 };
      next.notified = action === "fail" ? { status: "fail", codes: codesKey, atMs: nowMs } : { status: "ok", codes: "" };
    } else {
      next.delivery = {
        consecutiveFailures: (next.delivery.consecutiveFailures || 0) + 1,
        lastReason: delivery.reason,
        lastAtMs: nowMs,
      };
    }
  }
  writeState(statePath, next);

  const summary = {
    event: "watchdog_run",
    status: healthy ? "ok" : "fail",
    codes: result.codes,
    pendingConfirmation: rawCodes.filter((code) => !result.codes.includes(code)),
    detail: result.detail,
    action,
    delivered: delivery.ok,
    ...(delivery.ok ? {} : { reason: delivery.reason, consecutiveFailures: next.delivery.consecutiveFailures }),
  };
  log(JSON.stringify(summary));
  return { exitCode: delivery.ok ? 0 : 1, summary };
}

module.exports = { evaluate, loadConfig, notifyUrlProblem, run, sumMetric, LOSS_FIELDS };

if (require.main === module) {
  run().then(
    ({ exitCode }) => {
      process.exitCode = exitCode;
    },
    (error) => {
      process.stdout.write(`${JSON.stringify({ event: "watchdog_crash", reason: String((error && error.name) || "error") })}\n`);
      process.exitCode = 2;
    },
  );
}
