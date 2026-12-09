import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const SCRIPT = "ops/observability/scripts/sanitize-victorialogs-sample.js";
const COMPOSE = "ops/observability/docker-compose.yml";
const OBSERVABILITY_DOCS = "docs/observability.md";

describe("VictoriaLogs bounded sample sanitizer", () => {
  it("retains only bounded operational fields and sanitizes the raw message", () => {
    const input = [
      JSON.stringify({
        time: "2026-12-09T12:00:00.000Z",
        log: "[error] [interactionCreate] event=command_failed duration_ms=123 error=private-token user_id=123456",
      }),
      JSON.stringify({
        time: "2026-12-09T12:00:01.000Z",
        log: "[info] [autorole-scheduler] event=cycle_complete status=success count=4",
      }),
    ].join("\n");

    const output = execFileSync(process.execPath, [SCRIPT, "--max-records=2"], {
      input: `${input}\n`,
      encoding: "utf8",
    });
    const records = output.trim().split("\n").map((line) => JSON.parse(line));

    expect(records).toHaveLength(2);
    expect(records[0]).toMatchObject({
      app: "clashcookies",
      component: "interactioncreate",
      level: "error",
      event: "command_failed",
      duration_ms: 123,
      error_present: true,
    });
    expect(records[0].message).toContain("error_present=true");
    expect(records[0].message).not.toContain("private-token");
    expect(records[0].message).not.toContain("user_id");
    expect(records[0]).not.toHaveProperty("user_id");
    expect(records[1]).toMatchObject({
      component: "autorole-scheduler",
      event: "cycle_complete",
      status: "success",
      count: 4,
    });
  });

  it("enforces record and input bounds", () => {
    const lines = [
      "2026-12-09T12:00:00.000000001Z [info] [activity-observe] event=cycle_complete",
      "2026-12-09T12:00:01.000000001Z [warn] [activity-observe] event=cycle_failed",
    ];
    const input = `${lines.join("\n")}\n`;
    const byRecords = spawnSync(process.execPath, [SCRIPT, "--max-records=1", "--max-bytes=10000"], {
      input,
      encoding: "utf8",
    });
    const recordOutput = byRecords.stdout.trim().split("\n").map((line) => JSON.parse(line));

    expect(byRecords.status).toBe(0);
    expect(recordOutput).toHaveLength(1);
    expect(recordOutput[0]).toMatchObject({ component: "activity-observe", event: "cycle_complete" });
    expect(byRecords.stderr).toContain("truncated=true");

    const maxBytes = Buffer.byteLength(`${lines[0]}\n`, "utf8");
    const byBytes = spawnSync(process.execPath, [SCRIPT, "--max-records=10", `--max-bytes=${maxBytes}`], {
      input,
      encoding: "utf8",
    });
    const byteOutput = byBytes.stdout.trim().split("\n").map((line) => JSON.parse(line));

    expect(byBytes.status).toBe(0);
    expect(byteOutput).toHaveLength(1);
    expect(byteOutput[0]).toMatchObject({ component: "activity-observe", event: "cycle_complete" });
    expect(byBytes.stderr).toContain(`seen_records=1`);
    expect(byBytes.stderr).toContain("truncated=true");
  });

  it("accepts docker logs timestamps and pseudonymizes only verified correlations", () => {
    const input = [
      "2026-12-09T12:00:00.123456789Z [info] [activity-observe] event=cycle_complete source=activity_observe_cycle activity_observe_cycle_id=activity_observe_cycle:1765281600000 scheduled_at_ms=1765281600000",
      "2026-12-09T12:00:01.123456789Z [info] [activity-observe] event=cycle_fetch source=activity_observe_cycle activity_observe_cycle_id=activity_observe_cycle:1765281600000 status=success",
      "2026-12-09T12:00:02.123456789Z [error] [activity-observe] event=cycle_failed error=https://user:password@example.invalid/?token=secret event=leaked",
      "not-a-timestamp [warn] [sample] event=discarded",
    ].join("\n");

    const output = execFileSync(process.execPath, [SCRIPT], { input: `${input}\n`, encoding: "utf8" });
    const records = output.trim().split("\n").map((line) => JSON.parse(line));

    expect(records).toHaveLength(3);
    expect(records[0].timestamp).toBe("2026-12-09T12:00:00.123456789Z");
    expect(records[0].correlation_id).toMatch(/^corr_[0-9a-f]{32}$/);
    expect(records[0].correlation_id).toBe(records[1].correlation_id);
    expect(records[0].correlation_kind).toBe("activity_observe_cycle");
    expect(records[2].error_present).toBe(true);
    expect(records[2].message).not.toContain("https://");
    expect(records[2].message).not.toContain("leaked");
    expect(JSON.stringify(records)).not.toContain("password");
    expect(JSON.stringify(records)).not.toContain("secret");
  });

  it("drops unknown categorical values and untrusted components", () => {
    const categoricalFields = [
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
    ];
    const input = [
      ...categoricalFields.map(
        (field, index) =>
          `2026-12-09T12:00:${String(index).padStart(2, "0")}.000000001Z [info] [activity-observe] event=cycle_complete ${field}=private-token-${field}`,
      ),
      "2026-12-09T12:01:00.000000001Z [info] [secret-component] event=cycle_complete status=success",
    ].join("\n");

    const output = execFileSync(process.execPath, [SCRIPT], { input: `${input}\n`, encoding: "utf8" });
    const records = output.trim().split("\n").map((line) => JSON.parse(line));

    expect(records).toHaveLength(categoricalFields.length);
    for (const record of records) {
      expect(record).toMatchObject({ component: "activity-observe", event: "cycle_complete" });
      expect(JSON.stringify(record)).not.toContain("private-token");
    }
    expect(JSON.stringify(records)).not.toContain("secret-component");
  });

  it("keeps the evaluation service private and within its memory budget", () => {
    const compose = readFileSync(COMPOSE, "utf8");

    expect(compose).toContain("victoria-logs:v1.55.0@sha256:9f324be6e7f817e672b92a02cbd8accaf60c1caa58a73661af0b02a8d793b4af");
    expect(compose).toContain("mem_limit: 384m");
    expect(compose).toContain("- -memory.allowedBytes=256MiB");
    expect(compose).toContain('"127.0.0.1:9428:9428"');
    expect(compose).toContain("profiles:");
    expect(compose).toContain("- grafana");
    expect(compose).toContain("grafana/grafana:13.4.0@sha256:39ea0b320e028714b493a24fe8b3fc6223bbced72c3af22016fa485e74c0d2f5");
    expect(compose).toContain("victoriametrics-logs-datasource@0.35.0");
    expect(compose).toContain("mem_limit: 512m");
    expect(compose).toContain('"127.0.0.1:3000:3000"');
    expect(compose).not.toContain("docker.sock");
    expect(compose).not.toContain("uptime-kuma");
    expect(compose).not.toContain("dozzle");
    expect(compose).not.toContain("netdata");
  });

  it("documents protected stdout and stderr sample acquisition", () => {
    const docs = readFileSync(OBSERVABILITY_DOCS, "utf8");

    expect(docs).toContain("umask 077");
    expect(docs).toContain("mktemp -d");
    expect(docs).toContain("2>&1");
    expect(docs).toContain("trap");
  });
});
