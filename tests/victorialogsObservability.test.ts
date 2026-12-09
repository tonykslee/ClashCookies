import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { formatDozzleLogLine } from "../src/helper/dozzleLogger";
import { formatError } from "../src/helper/formatError";

const { parseInputLine, toVictoriaLogRecord } = require("../ops/observability/scripts/stream-docker-logs.js") as {
  parseInputLine: (line: string) => { raw: string; timestamp: string } | undefined;
  toVictoriaLogRecord: (input: { raw: string; timestamp: string } | undefined) => Record<string, unknown> | undefined;
};

const COMPOSE = "ops/observability/docker-compose.yml";
const OBSERVABILITY_DOCS = "docs/observability.md";
const DIAGNOSTICS = "docs/diagnostics/dusk-operations-dashboard-2290.md";
const DASHBOARD = "ops/observability/grafana/dashboards/dusk-operations.json";

describe("VictoriaLogs private operational observability", () => {
  it("redacts only secrets and private payload fields while preserving diagnosis", () => {
    const source =
      "[error] [interactionCreate] event=command_failed command=/fwa_match duration_ms=123 guild=123 user=456 clan_tag=#ABC123 player_tag=#PLAYER war_id=war-1 error=HTTP 401 private_message=do-not-forward token=secret";
    const line = formatDozzleLogLine("error", source);

    expect(line).toContain("event=command_failed");
    expect(line).toContain("command=/fwa_match");
    expect(line).toContain("guild=123");
    expect(line).toContain("user=456");
    expect(line).toContain("clan_tag=#ABC123");
    expect(line).toContain("player_tag=#PLAYER");
    expect(line).toContain("war_id=war-1");
    expect(line).toContain("duration_ms=123");
    expect(line).toContain("error=HTTP 401");
    expect(line).toContain("private_message=[REDACTED_PRIVATE_PAYLOAD]");
    expect(line).toContain("token=[REDACTED_SECRET]");
    expect(line).not.toContain("do-not-forward");
    expect(line).not.toContain("secret");
    expect(formatDozzleLogLine("info", 'message_content="private text" private_message_content="also private"')).toBe(
      "[info] message_content=[REDACTED_PRIVATE_PAYLOAD] private_message_content=[REDACTED_PRIVATE_PAYLOAD]",
    );
    const jsonLine = formatDozzleLogLine("error", 'response={"access_token":"secret","message":"HTTP 401"}');
    expect(jsonLine).toContain('"access_token":"[REDACTED_SECRET]"');
    expect(jsonLine).toContain('"message":"HTTP 401"');
    expect(jsonLine).not.toContain('"access_token":"secret"');
  });

  it("keeps actionable error summaries without serializing arbitrary response payloads", () => {
    expect(
      formatError({
        message: "request failed",
        code: "ECONNRESET",
        response: { status: 401, data: { error: "invalid_token", access_token: "secret" } },
      }),
    ).toBe("request failed | code=ECONNRESET | http=401 | response=error=invalid_token");
    expect(formatError({ response: { status: 502, data: { private_payload: "hidden" } } })).toContain(
      "http=502 | response=unstructured_response",
    );
    expect(formatError("password=secret operation failed")).toBe("password=[REDACTED_SECRET] operation failed");
  });

  it("forwards complete normalized operational records with generic searchable fields", () => {
    const input = parseInputLine(
      "2026-12-09T12:00:00.123456789Z [error] [interactionCreate] event=command_failed command=/fwa_match user_id=123456 clan_tag=#ABC123 player_tag=#PLAYER war_id=war-1 correlation_id=req-1 duration_ms=123 error=HTTP 401",
    );
    const record = toVictoriaLogRecord(input);

    expect(record).toMatchObject({
      app: "clashcookies",
      source: "docker-jsonfile",
      level: "error",
      component: "interactionCreate",
      event: "command_failed",
      command: "/fwa_match",
      user_id: "123456",
      clan_tag: "#ABC123",
      player_tag: "#PLAYER",
      war_id: "war-1",
      correlation_id: "req-1",
      duration_ms: 123,
      message: expect.stringContaining("error=HTTP 401"),
    });
  });

  it("keeps the optional service private, bounded, and independent of Docker socket access", () => {
    const compose = readFileSync(COMPOSE, "utf8");
    const forwarder = readFileSync("ops/observability/scripts/stream-docker-logs.js", "utf8");

    expect(compose).toContain("victoria-logs:v1.55.0@sha256:9f324be6e7f817e672b92a02cbd8accaf60c1caa58a73661af0b02a8d793b4af");
    expect(compose).toContain("mem_limit: 384m");
    expect(compose).toContain("- -memory.allowedBytes=256MiB");
    expect(compose).toContain('"127.0.0.1:9428:9428"');
    expect(compose).toContain("profiles:");
    expect(compose).toContain("- grafana");
    expect(compose).toContain("clashcookies-grafana:13.4.0-victorialogs-0.35.0");
    expect(compose).not.toContain("GF_PLUGINS_PREINSTALL");
    expect(compose).toContain("mem_limit: 512m");
    expect(compose).toContain('"127.0.0.1:3000:3000"');
    expect(compose).not.toContain("docker.sock");
    expect(forwarder).toContain('spawn("docker", ["logs", "--follow", "--timestamps"');
    expect(forwarder).toContain("MAX_BATCH_RECORDS = 100");
    expect(forwarder).toContain("MAX_BATCH_BYTES = 256 * 1024");
    expect(forwarder).not.toContain("sanitize");
  });

  it("documents source redaction, before/after fidelity, and operational acceptance", () => {
    const docs = readFileSync(OBSERVABILITY_DOCS, "utf8");
    const diagnostics = readFileSync(DIAGNOSTICS, "utf8");
    const dashboard = readFileSync(DASHBOARD, "utf8");

    expect(docs).toContain("logRedaction.ts");
    expect(docs).toContain("Before");
    expect(docs).toContain("After");
    expect(docs).toContain("docker logs --follow");
    expect(diagnostics).toContain("No production activation");
    expect(docs).not.toContain("sanitize-victorialogs-sample.js");
    expect(dashboard).toContain("clashcookies-victorialogs");
    expect(dashboard).toContain("user_id");
    expect(dashboard).toContain("clan_tag");
    expect(dashboard).toContain("player_tag");
    expect(dashboard).not.toContain("postgres");
  });
});
