#!/usr/bin/env node

"use strict";

const crypto = require("node:crypto");
const readline = require("node:readline");

const TRUSTED_COMPONENTS = new Set([
  "activity-observe",
  "alliance-membership-history",
  "autorole",
  "autorole-scheduler",
  "backup",
  "clan-goals",
  "clan-health",
  "clan-health-drilldown",
  "coc-queue",
  "compo-actual-debug",
  "compo-command",
  "compo-command-error",
  "compo-fill",
  "cwl-alliance-activity",
  "cwl-camping",
  "cwl-event",
  "cwl-fetch-cycle",
  "cwl-mapping",
  "cwl-rotation",
  "cwl-state",
  "defer",
  "deploy-prod",
  "dusk-admin",
  "fwa-accountability",
  "fwa-checklist",
  "fwa-checklist-auto-refresh",
  "fwa-checklist-manual-refresh",
  "fwa-compliance",
  "fwa-feed",
  "fwa-feed-sync",
  "fwa-layout",
  "fwa-mail",
  "fwa-mail-gate",
  "fwa-mail-outcome",
  "fwa-mail-refresh",
  "fwa-mail-refresh-identity",
  "fwa-mail-refresh-reconcile",
  "fwa-mail-status",
  "fwa-match",
  "fwa-match-identity",
  "fwa-match-payload",
  "fwa-matchtype",
  "fwa-points-estimate",
  "fwa-points-fallback",
  "fwa-points-materialization",
  "fwa-police",
  "fwa-sync-row",
  "fwa-sync-validation",
  "fwa-weight",
  "fwa-weight-alert",
  "heatmapref",
  "heatmapref-continuity",
  "heatmapref-reference",
  "heatmapref-resolver",
  "home-away-sync-alert",
  "home-membership",
  "home-membership-analytics",
  "home-roster",
  "interaction",
  "interaction-error",
  "layout",
  "layout-alert",
  "layout-post",
  "layout-publication",
  "layout-relocation",
  "layout-retitle",
  "layout-update",
  "link-list",
  "mail-lifecycle",
  "mail-lifecycle-message-check",
  "mail-lifecycle-reconcile",
  "maintenance-window",
  "membership-participation-backfill",
  "membership-streak",
  "memory-attribution",
  "mirror-sync",
  "points",
  "points-estimate",
  "points-fetch",
  "points-lock",
  "points-sync",
  "poll-cycle",
  "poll-status",
  "polling-mode",
  "raids",
  "raids-overview",
  "raids-roster",
  "recruitment",
  "recruitment-reminder",
  "reminders",
  "remindme",
  "rep-work-activity",
  "rep-work-report",
  "retrospective-auto-post",
  "roster",
  "roster-lifecycle",
  "roster-townhall",
  "scheduled-readiness-post",
  "sheet-refresh",
  "startup",
  "startup:bootstrap",
  "startup:build",
  "startup:commands",
  "startup:discord-rest",
  "startup:login",
  "startup-status",
  "sync-all-spun",
  "sync-assignment",
  "sync-clan-goals",
  "sync-cycle",
  "sync-identity",
  "sync-leader-accounts",
  "sync-readiness",
  "sync-readiness-publish",
  "sync-readiness-schedule",
  "sync-reaction-history",
  "sync-resolution",
  "sync-status",
  "sync-time-announcement",
  "sync-time-fwa-list",
  "sync-time-publish",
  "telemetry",
  "telemetry-fwa-match",
  "telemetry-job",
  "telemetry-v2",
  "todo",
  "todo-last-viewed",
  "todo-refresh",
  "todo-service",
  "todo-snapshot",
  "tracked",
  "tracked-clan",
  "tracked-message",
  "tracked-messages",
  "unlinked",
  "war-events",
  "war-plan-violation",
  "fwa_checklist",
  "fwa_checklist_bases_persistence",
  "fwa_checklist_bases_refresh_state",
  "fwa_checklist_bases_row",
  "fwa_checklist_identity",
  "fwa_checklist_mail_baseline",
  "fwa_checklist_mail_identity_suppressed",
  "fwa_checklist_outcome_projection",
  "fwa_checklist_reaction_matched",
  "fwa_checklist_reaction_observation",
  "fwa_checklist_reaction_received",
  "interactioncreate",
]);
const CATEGORICAL_VALUES = {
  cadence_reason: new Set(["failed_scheduled", "manual", "not_due", "overdue", "scheduled", "staging", "mirror"]),
  error_code: new Set(["database", "discord_api", "invalid", "p2024", "permission_denied", "timeout", "unknown"]),
  event: new Set([
    "activity_observe_clan_fetch",
    "activity_observe_cycle_summary",
    "automatic_cycle_failed",
    "bulk_resolution",
    "command_failed",
    "cycle_complete",
    "cycle_failed",
    "cycle_fetch",
    "cycle_skipped",
    "degraded_mode",
    "delivered",
    "delivery_failed",
    "delivery_sent",
    "delivery_suppressed",
    "enqueue",
    "evaluation_completed",
    "evaluation_failed",
    "evaluation_incomplete",
    "event_resolution_collision",
    "event_resolution_unresolved",
    "handler_run_begin",
    "handler_run_done",
    "handler_run_failed",
    "handler_run_still_running",
    "historical_canonicalization",
    "live_clan_fetch",
    "poller_skipped",
    "reconcile_complete",
    "reconcile_cycle",
    "reconcile_cycle_failed",
    "recovery_summary",
    "refresh_start",
    "report_summary",
    "routing_missing",
    "run_completed",
    "run_failed",
    "run_started",
    "scheduler_started",
    "war_event_poll_cycle",
  ]),
  failure_code: new Set([
    "child_delegate_missing",
    "child_query_failed",
    "conflict",
    "database",
    "discord_api",
    "invalid",
    "lock_unavailable",
    "missing",
    "no_evidence",
    "no_qualifying_evidence",
    "no_source_evidence",
    "p2024",
    "permission_denied",
    "retry_exhausted",
    "stale",
    "th19_integrity",
    "timeout",
    "unknown",
    "unavailable",
  ]),
  job: new Set([
    "activity_observe_cycle",
    "autorole_scheduler",
    "defer",
    "fwa_base_swap_dm_reminder_scheduler",
    "fwa_match_checklist_auto_post_scheduler",
    "layout_alert_scheduler",
    "recruitment_reminder",
    "roster_lifecycle_scheduler",
    "scheduled_sync_post_scheduler",
    "war_event_poll_cycle",
  ]),
  mode: new Set(["active", "development", "mirror", "production", "staging"]),
  operation: new Set(["claim", "delivery", "fetch", "poll", "publish", "reconcile", "refresh", "run", "send", "startup", "sync"]),
  outcome: new Set(["failure", "invalid_context", "partial", "skipped", "started", "success", "unknown"]),
  reason: new Set([
    "already_terminal",
    "ambiguous",
    "concurrent",
    "membership_registry_unavailable",
    "mirror_mode",
    "no_active_tracked_announcement",
    "no_evidence",
    "not_due",
    "permission_denied",
    "stale_saved_pointer",
    "staging",
    "timeout",
    "unavailable",
    "unknown",
  ]),
  result: new Set(["active", "blocked", "failed", "missing", "partial", "skipped", "success", "unknown", "unavailable"]),
  scheduler: new Set([
    "activity_observe_cycle",
    "autorole_scheduler",
    "fwa_match_checklist_auto_post_scheduler",
    "layout_alert_scheduler",
    "recruitment_reminder",
    "scheduled_sync_post_scheduler",
    "user_activity_reminder_scheduler",
  ]),
  source: new Set(["activity_observe_cycle", "coc", "database", "discord", "mirror", "scheduler"]),
  stage: new Set(["after_handler_run", "before_handler_run", "bootstrap", "complete", "dispatch", "handler", "poll", "reconcile", "startup"]),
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
  trigger: new Set(["automatic", "interval", "manual", "recovery", "scheduled", "startup"]),
};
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
  const allowedValues = CATEGORICAL_VALUES[key];
  return allowedValues && allowedValues.has(normalized) ? normalized : undefined;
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
  if (!TRUSTED_COMPONENTS.has(component)) {
    return undefined;
  }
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
      if (Object.prototype.hasOwnProperty.call(CATEGORICAL_VALUES, key)) {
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
