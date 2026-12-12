import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const { notifyUrlProblem, run, sumMetric } = require("../ops/observability/scripts/health-watchdog.js") as {
  notifyUrlProblem: (url: string) => string | undefined;
  run: (options: Record<string, unknown>) => Promise<{ exitCode: number; summary?: Record<string, unknown> }>;
  sumMetric: (text: string, name: string, label?: string) => number | undefined;
};

const SECRET = "https://hc-ping.example.test/secret-token-123";
const NOW = Date.parse("2026-12-12T12:00:00Z");
const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop() as string, { recursive: true, force: true });
});
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), "wd-"));
  dirs.push(d);
  return d;
};

type Scenario = {
  forwarder?: string | Error;
  store?: number | Error;
  app?: number | Error;
  newest?: string | null | "bad";
  queryStatus?: number;
  lossEvents?: number;
  rowsDropped?: number;
  insertErrors?: number;
  freeBytes?: number;
  notify?: number | Error;
};

function harness(stateDir: string, env: Record<string, string> = {}) {
  const posts: { url: string; body: string }[] = [];
  const logs: string[] = [];
  let s: Scenario = {};
  let offset = 0;
  const http = async (url: string, opts: { method?: string; body?: string } = {}) => {
    const u = new URL(url);
    if (url.startsWith("https://hc-ping.example.test")) {
      posts.push({ url, body: String(opts.body ?? "") });
      const n = s.notify ?? 200;
      if (n instanceof Error) throw n;
      return { status: n, text: "OK" };
    }
    if (u.port === "9428" && u.pathname === "/health") {
      const v = s.store ?? 200;
      if (v instanceof Error) throw v;
      return { status: v, text: "OK" };
    }
    if (u.port === "8085") {
      const v = s.app ?? 200;
      if (v instanceof Error) throw v;
      return { status: v, text: "{}" };
    }
    if (u.pathname === "/metrics") {
      return {
        status: 200,
        text: `vl_rows_dropped_total{reason="debug"} ${s.rowsDropped ?? 0}\nvl_rows_dropped_total{reason="too_many_fields"} 0\nvl_http_errors_total{path="/insert/jsonline"} ${s.insertErrors ?? 0}\nvl_http_errors_total{path="/insert/native"} 99\n`,
      };
    }
    if (u.pathname === "/select/logsql/query") {
      if ((s.queryStatus ?? 200) !== 200) return { status: s.queryStatus as number, text: "" };
      const q = new URLSearchParams(String(opts.body)).get("query") as string;
      if (q.includes("stats count() as n")) return { status: 200, text: `{"n":"${s.lossEvents ?? 0}"}\n` };
      const newest = s.newest === undefined ? new Date(NOW + offset - 5000).toISOString() : s.newest;
      if (newest === "bad") return { status: 200, text: "not json" };
      return { status: 200, text: `{"newest":${JSON.stringify(newest ?? "")}}\n` };
    }
    throw new Error(`unexpected ${url}`);
  };
  const exec = (scenario: Scenario = {}, nowOffsetMs = 0) => {
    s = scenario;
    offset = nowOffsetMs;
    return run({
      env: { WATCHDOG_STATE_DIR: stateDir, WATCHDOG_NOTIFY_URL: SECRET, ...env },
      log: (line: string) => logs.push(line),
      deps: {
        http,
        now: () => NOW + nowOffsetMs,
        systemctlState: async () => {
          const v = s.forwarder ?? "active";
          if (v instanceof Error) throw v;
          return v;
        },
        diskFree: () => s.freeBytes ?? 50 * 1024 ** 3,
      },
    });
  };
  return { exec, posts, logs };
}

describe("observability watchdog", () => {
  it("is quiet when healthy and unconfigured, and sends a heartbeat when configured", async () => {
    const quiet = harness(tmp(), { WATCHDOG_NOTIFY_URL: "" });
    const r = await quiet.exec();
    expect(r.exitCode).toBe(0);
    expect(r.summary).toMatchObject({ status: "ok", codes: [], action: "none" });
    expect(quiet.posts).toHaveLength(0);

    const h = harness(tmp());
    expect((await h.exec()).exitCode).toBe(0);
    expect(h.posts).toEqual([{ url: SECRET, body: "ok" }]);
  });

  it("confirms across two runs, deduplicates, and reports recovery once", async () => {
    const h = harness(tmp());
    const down = { forwarder: "inactive" };
    const first = await h.exec(down);
    expect(first.summary).toMatchObject({ status: "ok", pendingConfirmation: ["forwarder_inactive"], action: "ok" });
    expect(h.posts.map((p) => p.url)).toEqual([SECRET]);

    h.posts.length = 0;
    const second = await h.exec(down);
    expect(second.summary).toMatchObject({ status: "fail", codes: ["forwarder_inactive"], action: "fail", delivered: true });
    expect(h.posts).toHaveLength(1);
    expect(h.posts[0].url).toBe(`${SECRET}/fail`);
    expect(h.posts[0].body).toContain("codes=forwarder_inactive");

    h.posts.length = 0;
    await h.exec(down);
    await h.exec(down);
    expect(h.posts).toHaveLength(0);

    const recovered = await h.exec({});
    expect(recovered.summary).toMatchObject({ status: "ok", action: "recovery", delivered: true });
    expect(h.posts).toHaveLength(1);
    expect(h.posts[0].url).toBe(SECRET);
    expect(h.posts[0].body).toContain("recovered");
    expect(h.posts[0].body).toContain("forwarder_inactive");
  });

  it("re-notifies a persistent incident only after the reminder interval or a changed code set", async () => {
    const h = harness(tmp(), { WATCHDOG_CONFIRM_RUNS: "1", WATCHDOG_REMINDER_SECONDS: "3600" });
    await h.exec({ forwarder: "failed" });
    expect(h.posts).toHaveLength(1);
    await h.exec({ forwarder: "failed" }, 600_000);
    expect(h.posts).toHaveLength(1);
    await h.exec({ forwarder: "failed" }, 3_700_000);
    expect(h.posts).toHaveLength(2);
    await h.exec({ forwarder: "failed", freeBytes: 1024 ** 3 }, 3_800_000);
    expect(h.posts).toHaveLength(3);
    expect(h.posts[2].body).toContain("disk_critical");
  });

  it("separates application downtime from ingestion failure", async () => {
    const quick = { WATCHDOG_CONFIRM_RUNS: "1" };
    const appDown = harness(tmp(), quick);
    const a = await appDown.exec({ app: 503, newest: new Date(NOW - 3_600_000).toISOString() });
    expect(a.summary?.codes).toEqual(["app_down"]);

    const appDownUnreachable = harness(tmp(), quick);
    expect((await appDownUnreachable.exec({ app: new Error("refused") })).summary?.codes).toEqual(["app_down"]);

    const stale = harness(tmp(), quick);
    const s = await stale.exec({ newest: new Date(NOW - 900_000).toISOString() });
    expect(s.summary?.codes).toEqual(["ingest_stale"]);

    const none = harness(tmp(), quick);
    const n = await none.exec({ newest: null });
    expect(n.summary?.codes).toEqual(["ingest_stale"]);
    expect(n.summary?.detail).toMatchObject({ newestRecordAgeSeconds: "none_in_window" });
  });

  it("classifies store unavailability and query failures distinctly", async () => {
    const quick = { WATCHDOG_CONFIRM_RUNS: "1" };
    const down = await harness(tmp(), quick).exec({ store: new Error("refused") });
    expect(down.summary?.codes).toEqual(["store_unavailable"]);
    expect(down.summary?.detail).toMatchObject({ store: "unreachable" });

    const sick = await harness(tmp(), quick).exec({ store: 500 });
    expect(sick.summary?.codes).toEqual(["store_unavailable"]);

    const queryFail = await harness(tmp(), quick).exec({ queryStatus: 500 });
    expect(queryFail.summary?.codes).toEqual(["store_query_failed"]);

    const garbled = await harness(tmp(), quick).exec({ newest: "bad" });
    expect(garbled.summary?.codes).toEqual(["store_query_failed"]);
  });

  it("detects forwarder-reported loss and store-side rejected rows from a baseline", async () => {
    const h = harness(tmp(), { WATCHDOG_CONFIRM_RUNS: "1" });
    const base = await h.exec({ rowsDropped: 5, insertErrors: 1 });
    expect(base.summary?.codes).toEqual([]);
    const loss = await h.exec({ rowsDropped: 5, insertErrors: 1, lossEvents: 2 });
    expect(loss.summary?.codes).toEqual(["ingest_loss_reported"]);
    const store = await h.exec({ rowsDropped: 9, insertErrors: 3 });
    expect(store.summary?.codes).toEqual(["store_rejected_rows"]);
    expect(store.summary?.detail).toMatchObject({ rowsDropped: 4, insertErrors: 2 });
  });

  it("reports disk headroom at warning and critical thresholds", async () => {
    const quick = { WATCHDOG_CONFIRM_RUNS: "1" };
    expect((await harness(tmp(), quick).exec({ freeBytes: 8 * 1024 ** 3 })).summary?.codes).toEqual(["disk_low"]);
    expect((await harness(tmp(), quick).exec({ freeBytes: 3 * 1024 ** 3 })).summary?.codes).toEqual(["disk_critical"]);
  });

  it("keeps failed notifications pending, retries them, and never logs the secret URL", async () => {
    const h = harness(tmp(), { WATCHDOG_CONFIRM_RUNS: "1" });
    const failed = await h.exec({ forwarder: "inactive", notify: new Error(`connect ECONNREFUSED ${SECRET}`) });
    expect(failed.exitCode).toBe(1);
    expect(failed.summary).toMatchObject({ delivered: false, reason: "notify_unreachable", consecutiveFailures: 1 });
    const again = await h.exec({ forwarder: "inactive", notify: 500 });
    expect(again.exitCode).toBe(1);
    expect(again.summary).toMatchObject({ reason: "notify_http_500", consecutiveFailures: 2 });
    const ok = await h.exec({ forwarder: "inactive" });
    expect(ok.exitCode).toBe(0);
    expect(ok.summary).toMatchObject({ action: "fail", delivered: true });
    expect(h.logs.join("\n")).not.toContain("secret-token");
    expect(h.logs.join("\n")).not.toContain("hc-ping");
  });

  it("fails visibly when an incident cannot be delivered off the host", async () => {
    const none = await harness(tmp(), { WATCHDOG_NOTIFY_URL: "", WATCHDOG_CONFIRM_RUNS: "1" }).exec({ forwarder: "inactive" });
    expect(none.exitCode).toBe(1);
    expect(none.summary).toMatchObject({ status: "fail", reason: "notify_not_configured" });

    const plain = await harness(tmp(), { WATCHDOG_NOTIFY_URL: "http://example.com/x", WATCHDOG_CONFIRM_RUNS: "1" }).exec({ forwarder: "inactive" });
    expect(plain.summary).toMatchObject({ reason: "notify_must_be_https" });
    expect(notifyUrlProblem("http://127.0.0.1:1/x")).toBeUndefined();
    expect(notifyUrlProblem("nope")).toBe("invalid");
  });

  it("refuses to run without a state directory and parses labelled counters", async () => {
    const r = await run({ env: {}, log: () => undefined, deps: {} });
    expect(r.exitCode).toBe(2);
    expect(sumMetric('a{x="1"} 2\na{x="2"} 3\nab 9\n', "a")).toBe(5);
    expect(sumMetric("b 1\n", "a")).toBeUndefined();
  });

  it("keeps state private and never touches Docker, the app database or Grafana", () => {
    const source = readFileSync("ops/observability/scripts/health-watchdog.js", "utf8");
    expect(source).not.toMatch(/docker\.sock|\/var\/run\/docker|3000\/|prisma|postgres/i);
    const unit = readFileSync("ops/observability/watchdog/clashcookies-observability-watchdog.service", "utf8");
    expect(unit).toMatch(/^DynamicUser=yes$/m);
    expect(unit).toMatch(/^MemoryMax=64M$/m);
    expect(unit).toMatch(/^RuntimeMaxSec=60s$/m);
    expect(unit).not.toMatch(/docker|Restart=|ExecStartPost|ExecStopPost/i);
    const example = readFileSync("ops/observability/watchdog/watchdog.env.example", "utf8");
    expect(example).toContain(".invalid");
  });
});

describe("observability watchdog installer", () => {
  const INSTALLER = "ops/observability/watchdog/install.sh";
  const toBash = (p: string): string => p.replace(/\\/g, "/");
  function sandbox() {
    const root = tmp();
    const calls = join(root, "calls.log");
    const stub = join(root, "systemctl-stub.sh");
    writeFileSync(stub, `#!/bin/sh\necho "$*" >> "${toBash(calls)}"\n`);
    chmodSync(stub, 0o755);
    const exec = (...args: string[]) =>
      spawnSync("bash", [INSTALLER, ...args], {
        encoding: "utf8",
        env: {
          ...process.env,
          WATCHDOG_ROOT: toBash(join(root, "root")),
          WATCHDOG_SYSTEMCTL: toBash(stub),
          WATCHDOG_NODE: toBash(process.execPath),
          WATCHDOG_TEST_ALLOW_NONROOT: "1",
          MSYS: "winsymlinks:nativestrict",
        },
      });
    const calledWith = (): string => (existsSync(calls) ? readFileSync(calls, "utf8") : "");
    return { root: join(root, "root"), exec, calledWith };
  }
  const sha = (): string =>
    spawnSync("bash", ["-c", "sha256sum ops/observability/scripts/health-watchdog.js | cut -d' ' -f1"], { encoding: "utf8" }).stdout.trim();

  it("passes preflight and refuses non-root use without the test override", () => {
    const sb = sandbox();
    const ok = sb.exec("--preflight");
    expect(ok.status).toBe(0);
    expect(ok.stdout).toContain("PREFLIGHT OK");
    const nonRoot = spawnSync("bash", [INSTALLER, "--preflight"], { encoding: "utf8", env: { ...process.env, WATCHDOG_ROOT: "", WATCHDOG_TEST_ALLOW_NONROOT: "1" } });
    if (typeof process.getuid === "function" && process.getuid() !== 0) expect(nonRoot.status).not.toBe(0);
  });

  it("installs a verified release without enabling the timer or creating the secret file", () => {
    const sb = sandbox();
    const r = sb.exec("--apply", `--script-sha256=${sha()}`);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("APPLY OK");
    expect(r.stdout).toContain("NOT enabled");
    expect(existsSync(join(sb.root, "etc/systemd/system/clashcookies-observability-watchdog.timer"))).toBe(true);
    expect(readlinkSync(join(sb.root, "opt/clashcookies-observability-watchdog/current"))).toContain(sha().slice(0, 12));
    expect(existsSync(join(sb.root, "etc/clashcookies/observability-watchdog.env"))).toBe(false);
    expect(sb.calledWith()).toContain("daemon-reload");
    expect(sb.calledWith()).not.toContain("enable");
  });

  it("rejects a checksum mismatch before changing anything", () => {
    const sb = sandbox();
    const r = sb.exec("--apply", `--script-sha256=${"0".repeat(64)}`);
    expect(r.status).not.toBe(0);
    expect(existsSync(join(sb.root, "opt"))).toBe(false);
    expect(sb.calledWith()).toBe("");
  });

  it("enables the timer only on request and rolls a first install back to nothing", () => {
    const sb = sandbox();
    expect(sb.exec("--apply", "--enable-timer").status).toBe(0);
    expect(sb.calledWith()).toContain("enable --now clashcookies-observability-watchdog.timer");
    const rb = sb.exec("--rollback");
    expect(rb.status).toBe(0);
    expect(rb.stdout).toContain("ROLLBACK OK");
    expect(sb.calledWith()).toContain("disable --now clashcookies-observability-watchdog.timer");
    expect(existsSync(join(sb.root, "etc/systemd/system/clashcookies-observability-watchdog.service"))).toBe(false);
  });

  it("restores the previous release and unit on rollback, and remove keeps the env file", () => {
    const sb = sandbox();
    expect(sb.exec("--apply").status).toBe(0);
    const unit = join(sb.root, "etc/systemd/system/clashcookies-observability-watchdog.service");
    writeFileSync(unit, "# previous local unit\n");
    const current = join(sb.root, "opt/clashcookies-observability-watchdog/current");
    const before = readlinkSync(current);
    expect(sb.exec("--apply").status).toBe(0);
    expect(readFileSync(unit, "utf8")).toContain("DynamicUser=yes");
    expect(sb.exec("--rollback").status).toBe(0);
    expect(readFileSync(unit, "utf8")).toBe("# previous local unit\n");
    expect(readlinkSync(current)).toBe(before);

    mkdirEnv(sb.root);
    expect(sb.exec("--remove").status).toBe(0);
    expect(existsSync(join(sb.root, "etc/clashcookies/observability-watchdog.env"))).toBe(true);
    expect(existsSync(join(sb.root, "opt/clashcookies-observability-watchdog"))).toBe(false);
  });

  it("fails rollback clearly when no backup exists", () => {
    const sb = sandbox();
    const r = sb.exec("--rollback");
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("no backup recorded");
  });
});

function mkdirEnv(root: string): void {
  spawnSync("bash", ["-c", `mkdir -p "${root.replace(/\\/g, "/")}/etc/clashcookies" && echo placeholder > "${root.replace(/\\/g, "/")}/etc/clashcookies/observability-watchdog.env"`]);
}
