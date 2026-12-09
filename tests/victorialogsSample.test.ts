import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const SCRIPT = "ops/observability/scripts/sanitize-victorialogs-sample.js";
const COMPOSE = "ops/observability/docker-compose.yml";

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
    const input = `${JSON.stringify({ log: "[info] [sample] event=one" })}\n${JSON.stringify({ log: "[warn] [sample] event=two" })}\n`;
    const output = execFileSync(process.execPath, [SCRIPT, "--max-records=1", "--max-bytes=10000"], {
      input,
      encoding: "utf8",
    });

    expect(output.trim().split("\n")).toHaveLength(1);
  });

  it("accepts docker logs timestamps and pseudonymizes only verified correlations", () => {
    const input = [
      "2026-12-09T12:00:00.123456789Z [info] [activity-observe] event=cycle_complete source=activity_observe_cycle activity_observe_cycle_id=activity_observe_cycle:1765281600000 scheduled_at_ms=1765281600000",
      "2026-12-09T12:00:01.123456789Z [info] [activity-observe] event=cycle_fetch source=activity_observe_cycle activity_observe_cycle_id=activity_observe_cycle:1765281600000 status=success",
      "2026-12-09T12:00:02.123456789Z [error] [sample] event=failed error=https://user:password@example.invalid/?token=secret event=leaked",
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
});
