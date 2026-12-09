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
      component: "interactionCreate",
      level: "error",
      event: "command_failed",
      duration_ms: "123",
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
      count: "4",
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

  it("keeps the evaluation service private and within its memory budget", () => {
    const compose = readFileSync(COMPOSE, "utf8");

    expect(compose).toContain("victoria-logs:v1.55.0@sha256:9f324be6e7f817e672b92a02cbd8accaf60c1caa58a73661af0b02a8d793b4af");
    expect(compose).toContain("mem_limit: 384m");
    expect(compose).toContain("- -memory.allowedBytes=256MiB");
    expect(compose).toContain('"127.0.0.1:9428:9428"');
    expect(compose).not.toContain("docker.sock");
    expect(compose).not.toContain("uptime-kuma");
    expect(compose).not.toContain("dozzle");
    expect(compose).not.toContain("netdata");
  });
});
