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
// Discrete loss evidence is never debounced and is latched into an incident (see run()).
const LOSS_CODES = new Set(["ingest_loss_reported", "store_rejected_rows"]);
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
  lossHoldSeconds: 3600,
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
    lossHoldSeconds: positiveNumber(env.WATCHDOG_LOSS_HOLD_SECONDS, DEFAULTS.lossHoldSeconds),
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

// A short, secret-free reason for a failed probe: error code, signal, and the first characters of
// stderr with URLs and control characters removed (the notification URL is never part of a probe,
// and this keeps it that way).
function describeError(error) {
  if (!error || typeof error !== "object") return "unknown";
  const parts = [];
  if (error.code !== undefined) parts.push(`code=${error.code}`);
  if (error.signal) parts.push(`signal=${error.signal}`);
  if (error.killed) parts.push("killed");
  const raw = error.stderr ? String(error.stderr) : error.message ? String(error.message) : "";
  const text = raw
    .replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, "<url>")
    .replace(/[^\x20-\x7e]+/g, " ")
    .trim()
    .slice(0, 200);
  if (text) parts.push(`msg=${text}`);
  return parts.join(" ") || "unknown";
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

// Observation only. Any probe may throw and is classified; nothing here repairs or restarts.
async function evaluate(config, probes, state, nowMs) {
  const codes = new Set();
  const detail = {};
  const counters = {};
  const previousCounters = state.counters || {};
  let lossChecked = false;

  const [forwarder, storeHealth, app] = await Promise.all([
    probes.forwarderState().then(
      (value) => ({ state: value }),
      (error) => ({ error: true, reason: describeError(error) }),
    ),
    probes.storeHealth().then(
      (status) => ({ status }),
      (error) => ({ error: true, reason: describeError(error) }),
    ),
    probes.appHealth().then(
      (status) => ({ status }),
      (error) => ({ error: true, reason: describeError(error) }),
    ),
  ]);

  if (forwarder.error) {
    codes.add("forwarder_state_unreadable");
    detail.forwarderError = forwarder.reason;
  } else if (forwarder.state !== "active") {
    codes.add("forwarder_inactive");
    detail.forwarder = forwarder.state;
  }

  const storeUp = !storeHealth.error && storeHealth.status === 200;
  if (!storeUp) {
    codes.add("store_unavailable");
    detail.store = storeHealth.error ? "unreachable" : `http_${storeHealth.status}`;
    if (storeHealth.error) detail.storeError = storeHealth.reason;
  }

  const appUp = !app.error && app.status === 200;
  if (!appUp) {
    // An application incident, reported separately: silence in the log store is expected then.
    codes.add("app_down");
    detail.app = app.error ? "unreachable" : `http_${app.status}`;
    if (app.error) detail.appError = app.reason;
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
      // Cover everything since the last successful check (plus margin), so a delayed or missed run
      // cannot let an isolated loss event fall between two windows.
      const windowSeconds = Number.isFinite(state.lossCheckedMs)
        ? Math.min(86_400, Math.max(60, toSeconds(nowMs - state.lossCheckedMs) + 30))
        : config.lossWindowSeconds;
      const lossEvents = await probes.recentLossEvents(windowSeconds);
      lossChecked = true;
      if (lossEvents > 0) {
        codes.add("ingest_loss_reported");
        detail.forwarderLossEvents = lossEvents;
      }
    } catch {
      codes.add("store_query_failed");
    }

    try {
      const metrics = await probes.storeMetrics();
      for (const key of ["rowsDropped", "insertErrors"]) {
        if (typeof metrics[key] !== "number") {
          // An expected series is missing: never read as healthy, and never overwrite the baseline.
          codes.add("store_metrics_unavailable");
          detail[`${key}Series`] = "missing";
          continue;
        }
        counters[key] = metrics[key];
        const before = previousCounters[key];
        if (typeof before === "number" && metrics[key] > before) {
          codes.add("store_rejected_rows");
          detail[key] = metrics[key] - before;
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

  return { codes: [...codes].sort(), detail, counters, lossChecked };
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
      // Verified against v1.55.0: a window with no matching rows returns HTTP 200 and an empty body.
      const rows = await query("_time:1h source:docker-jsonfile -component:victorialogs-ingest | stats max(_time) as newest");
      if (rows.length === 0) return undefined;
      const value = rows[0].newest;
      if (value === undefined) throw new Error("query_shape");
      if (value === "" || value === null) return undefined;
      const ms = Date.parse(value);
      if (!Number.isFinite(ms)) throw new Error("query_shape");
      return ms;
    },
    recentLossEvents: async (windowSeconds) => {
      const clauses = LOSS_FIELDS.map((field) => `${field}:>0`).join(" OR ");
      const rows = await query(
        `_time:${Math.ceil(windowSeconds)}s component:victorialogs-ingest event:ingest_loss (${clauses}) | stats count() as n`,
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

function notificationBody(kind, codes, detail, previousCodes) {
  if (kind === "recovery") return `recovered; previous=${previousCodes || "unknown"}`;
  if (kind === "ok") return "ok";
  const text = Object.entries(detail)
    .map(([k, v]) => `${k}=${v}`)
    .join(" ");
  return `codes=${codes.join(",")} ${text}`.slice(0, 900);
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

const union = (...lists) => [...new Set(lists.flat())].sort();

// Incident model (state.incident, null when none):
//   codes      codes currently attributed to the open incident
//   lossCodes  discrete loss evidence, latched for config.lossHoldSeconds after the last sighting
//   lossAtMs   last time loss evidence was seen
//   delivered  the opening failure has been accepted by the notification endpoint
//   sentKey    codes of the last accepted failure ping
// Availability codes need two consecutive runs; loss evidence opens an incident immediately and
// cannot clear before it has been delivered. An undelivered incident survives a clean probe.
//
// Healthchecks.io notifies on down/up transitions only: repeated failure pings do not notify
// again. So this sends one failure ping on open, informational updates to the check's log when
// the code set changes (best effort, no new notification), nothing while the incident persists,
// and one success ping on recovery. It never sends a success ping to force another down
// transition.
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

  const result = await evaluate(config, buildProbes(config, deps), state, nowMs);
  const rawCodes = result.codes;
  const previousRaw = Array.isArray(state.rawCodes) ? state.rawCodes : [];
  const lossNow = rawCodes.filter((code) => LOSS_CODES.has(code));
  const availability = rawCodes.filter((code) => !LOSS_CODES.has(code));
  const confirmed = config.confirmRuns > 1 ? availability.filter((code) => previousRaw.includes(code)) : availability;

  let incident = state.incident && typeof state.incident === "object" ? { ...state.incident } : null;
  const evidence = union(confirmed, lossNow);
  if (evidence.length > 0 && !incident) {
    incident = { codes: [], lossCodes: [], lossAtMs: null, delivered: false, sentKey: "", openedMs: nowMs };
  }
  if (incident && lossNow.length > 0) {
    incident.lossCodes = union(incident.lossCodes || [], lossNow);
    incident.lossAtMs = nowMs;
  }
  const holdActive =
    incident && Number.isFinite(incident.lossAtMs) && nowMs - incident.lossAtMs < config.lossHoldSeconds * 1000;
  if (incident && !holdActive) incident.lossCodes = [];
  if (incident) {
    // Codes still attributed to the incident: current evidence, latched loss, and anything not yet reported.
    incident.codes = union(evidence, incident.lossCodes || [], incident.delivered ? [] : incident.codes || []);
  }
  const unconfigured = notifyUrlProblem(config.notifyUrl) === "not_configured";
  // Without a notification URL nothing can be reported off the host, so a clean incident closes
  // locally (the journal keeps the evidence) instead of staying open forever.
  if (incident && unconfigured && evidence.length === 0 && !holdActive) incident = null;

  let action = "none";
  let body = "";
  if (!incident) {
    action = "ok";
    body = notificationBody("ok");
  } else if (incident.codes.length === 0) {
    action = "recovery";
    body = notificationBody("recovery", [], {}, incident.sentKey);
  } else if (!incident.delivered || incident.sentKey !== incident.codes.join(",")) {
    action = "fail";
    body = notificationBody("fail", incident.codes, result.detail);
  }

  let delivery = { ok: true };
  if (action === "ok" && unconfigured) {
    action = "none";
  }
  if (action !== "none") {
    delivery = await notify(config, deps, action, body);
  }

  const essential = action === "recovery" || (action === "fail" && incident && !incident.delivered);
  const next = {
    counters: { ...(state.counters || {}), ...result.counters },
    lossCheckedMs: result.lossChecked ? nowMs : state.lossCheckedMs,
    incident,
    delivery: state.delivery || { consecutiveFailures: 0 },
    lastRunMs: nowMs,
    rawCodes,
  };
  if (action !== "none") {
    if (delivery.ok) {
      next.delivery = { consecutiveFailures: 0 };
      if (action === "fail") {
        incident.delivered = true;
        incident.sentKey = incident.codes.join(",");
      } else if (action === "recovery") {
        next.incident = null;
      }
    } else {
      next.delivery = {
        consecutiveFailures: (next.delivery.consecutiveFailures || 0) + 1,
        lastReason: delivery.reason,
        lastAtMs: nowMs,
      };
    }
  }
  writeState(statePath, next);

  const open = Boolean(next.incident);
  const summary = {
    event: "watchdog_run",
    status: open ? "fail" : "ok",
    codes: incident ? incident.codes : [],
    pendingConfirmation: availability.filter((code) => !confirmed.includes(code)),
    detail: result.detail,
    action,
    delivered: delivery.ok,
    ...(delivery.ok ? {} : { reason: delivery.reason, consecutiveFailures: next.delivery.consecutiveFailures }),
  };
  log(JSON.stringify(summary));
  // Exit 1 only when something essential could not be reported (opening failure or recovery).
  return { exitCode: delivery.ok || !essential ? 0 : 1, summary };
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
