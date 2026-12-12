import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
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
  metrics?: "missing" | "error";
};

function harness(stateDir: string, env: Record<string, string> = {}) {
  const posts: { url: string; body: string }[] = [];
  const lossWindows: string[] = [];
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
      if (s.metrics === "error") return { status: 500, text: "" };
      if (s.metrics === "missing") return { status: 200, text: "process_resident_memory_bytes 1\n" };
      return {
        status: 200,
        text: `vl_rows_dropped_total{reason="debug"} ${s.rowsDropped ?? 0}\nvl_rows_dropped_total{reason="too_many_fields"} 0\nvl_http_errors_total{path="/insert/jsonline"} ${s.insertErrors ?? 0}\nvl_http_errors_total{path="/insert/native"} 99\n`,
      };
    }
    if (u.pathname === "/select/logsql/query") {
      if ((s.queryStatus ?? 200) !== 200) return { status: s.queryStatus as number, text: "" };
      const q = new URLSearchParams(String(opts.body)).get("query") as string;
      if (q.includes("stats count() as n")) {
        lossWindows.push(/^_time:(\d+)s/.exec(q)?.[1] ?? "");
        return { status: 200, text: `{"n":"${s.lossEvents ?? 0}"}\n` };
      }
      const newest = s.newest === undefined ? new Date(NOW + offset - 5000).toISOString() : s.newest;
      if (newest === "bad") return { status: 200, text: "not json" };
      // Verified live (v1.55.0): an empty window is HTTP 200 with an empty body.
      return { status: 200, text: newest === null ? "" : `{"newest":${JSON.stringify(newest)}}\n` };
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
  return { exec, posts, logs, lossWindows };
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

  it("does not repeat or fake transitions: one failure, one informational update, one recovery", async () => {
    const h = harness(tmp(), { WATCHDOG_CONFIRM_RUNS: "1" });
    await h.exec({ forwarder: "failed" });
    expect(h.posts.map((p) => p.url)).toEqual([`${SECRET}/fail`]);
    // Persisting for many hours produces no reminder pings and never a success ping.
    for (let i = 1; i <= 5; i += 1) await h.exec({ forwarder: "failed" }, i * 4 * 3_600_000);
    expect(h.posts).toHaveLength(1);
    // A changed code set is an informational update to the check's log only (no success ping).
    await h.exec({ forwarder: "failed", freeBytes: 1024 ** 3 }, 25 * 3_600_000);
    expect(h.posts).toHaveLength(2);
    expect(h.posts[1].url).toBe(`${SECRET}/fail`);
    expect(h.posts[1].body).toContain("disk_critical");
    await h.exec({}, 26 * 3_600_000);
    expect(h.posts).toHaveLength(3);
    expect(h.posts[2]).toMatchObject({ url: SECRET });
    expect(h.posts[2].body).toContain("recovered");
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

  it("alerts on a single store-side rejection increment and latches it past the next clean probe", async () => {
    const h = harness(tmp());
    expect((await h.exec({ rowsDropped: 5, insertErrors: 1 })).summary?.codes).toEqual([]);
    h.posts.length = 0;
    // One real rejection: immediately actionable (no two-run confirmation) ...
    const hit = await h.exec({ rowsDropped: 6, insertErrors: 1 }, 300_000);
    expect(hit.summary).toMatchObject({ status: "fail", codes: ["store_rejected_rows"], action: "fail", delivered: true });
    expect(h.posts[0].url).toBe(`${SECRET}/fail`);
    // ... and the counter does not move again, but the incident stays open through the hold.
    const next = await h.exec({ rowsDropped: 6, insertErrors: 1 }, 600_000);
    expect(next.summary).toMatchObject({ status: "fail", codes: ["store_rejected_rows"], action: "none" });
    expect(h.posts).toHaveLength(1);
    // After the hold with clean probes it recovers once.
    const clear = await h.exec({ rowsDropped: 6, insertErrors: 1 }, 300_000 + 3_700_000);
    expect(clear.summary).toMatchObject({ status: "ok", action: "recovery" });
    expect(h.posts.at(-1)?.url).toBe(SECRET);
  });

  it("keeps an undelivered failure through a clean probe until it is reported", async () => {
    const h = harness(tmp(), { WATCHDOG_LOSS_HOLD_SECONDS: "60" });
    await h.exec({ lossEvents: 0, rowsDropped: 1 });
    const outage = await h.exec({ rowsDropped: 2, notify: new Error("down") }, 300_000);
    expect(outage.exitCode).toBe(1);
    expect(outage.summary).toMatchObject({ codes: ["store_rejected_rows"], delivered: false });
    // Evidence is gone and the hold has elapsed, but the failure was never reported.
    const later = await h.exec({ rowsDropped: 2, notify: new Error("down") }, 900_000);
    expect(later.exitCode).toBe(1);
    expect(later.summary).toMatchObject({ status: "fail", codes: ["store_rejected_rows"], action: "fail" });
    const sent = await h.exec({ rowsDropped: 2 }, 1_200_000);
    expect(sent.exitCode).toBe(0);
    expect(sent.summary).toMatchObject({ action: "fail", delivered: true });
    expect(h.posts.at(-1)?.url).toBe(`${SECRET}/fail`);
    const recovered = await h.exec({ rowsDropped: 2 }, 1_500_000);
    expect(recovered.summary).toMatchObject({ status: "ok", action: "recovery" });
  });

  it("retries an undelivered recovery without reopening the incident", async () => {
    const h = harness(tmp(), { WATCHDOG_CONFIRM_RUNS: "1" });
    await h.exec({ forwarder: "inactive" });
    const failed = await h.exec({ notify: 503 }, 300_000);
    expect(failed.exitCode).toBe(1);
    expect(failed.summary).toMatchObject({ action: "recovery", reason: "notify_http_503" });
    const done = await h.exec({}, 600_000);
    expect(done.summary).toMatchObject({ status: "ok", action: "recovery", delivered: true });
    expect((await h.exec({}, 900_000)).summary).toMatchObject({ action: "ok" });
  });

  it("reports forwarder-reported loss immediately and covers the whole gap since the last check", async () => {
    const h = harness(tmp());
    await h.exec({});
    expect(h.lossWindows[0]).toBe("900");
    const loss = await h.exec({ lossEvents: 2 }, 300_000);
    expect(loss.summary?.codes).toEqual(["ingest_loss_reported"]);
    expect(h.lossWindows[1]).toBe("330");
    // A long gap between checks (timer stopped, host busy) widens the window instead of skipping it.
    await h.exec({}, 300_000 + 7_200_000);
    expect(h.lossWindows[2]).toBe("7230");
  });

  it("does not advance the loss window when the query fails, and keeps the counter baseline on metric failures", async () => {
    const h = harness(tmp(), { WATCHDOG_CONFIRM_RUNS: "1" });
    await h.exec({ rowsDropped: 5 });
    const failed = await h.exec({ queryStatus: 500, rowsDropped: 5 }, 300_000);
    expect(failed.summary?.codes).toContain("store_query_failed");
    await h.exec({ rowsDropped: 5 }, 600_000);
    expect(h.lossWindows.at(-1)).toBe("630");

    const bad = await h.exec({ metrics: "error" }, 900_000);
    expect(bad.summary?.codes).toEqual(["store_query_failed"]);
    // A drop that happened during the unreadable interval is still seen against the old baseline.
    const hit = await h.exec({ rowsDropped: 7 }, 1_200_000);
    expect(hit.summary?.codes).toEqual(["store_rejected_rows"]);
    expect(hit.summary?.detail).toMatchObject({ rowsDropped: 2 });
  });

  it("never reads missing expected metrics as healthy, and rebaselines after a store restart", async () => {
    const h = harness(tmp(), { WATCHDOG_CONFIRM_RUNS: "1" });
    await h.exec({ rowsDropped: 5 });
    const missing = await h.exec({ metrics: "missing" }, 300_000);
    expect(missing.summary?.codes).toEqual(["store_metrics_unavailable"]);
    const back = await h.exec({ rowsDropped: 8 }, 600_000);
    expect(back.summary?.codes).toEqual(["store_rejected_rows"]);
    // Counter reset (store restart): lower value is a new baseline, not an alert.
    const reset = await h.exec({ rowsDropped: 0 }, 6_000_000);
    expect(reset.summary?.codes).toEqual([]);
    expect((await h.exec({ rowsDropped: 1 }, 6_300_000)).summary?.codes).toEqual(["store_rejected_rows"]);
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

  it("reports a sanitized reason when the forwarder state cannot be read", async () => {
    const h = harness(tmp(), { WATCHDOG_CONFIRM_RUNS: "1" });
    const error = Object.assign(new Error("Command failed"), {
      code: 1,
      stderr: "Failed to connect to bus: Permission denied\u0000 https://hc-ping.example.test/secret-token-123 " + "x".repeat(500),
    });
    const r = await h.exec({ forwarder: error });
    expect(r.summary?.codes).toContain("forwarder_state_unreadable");
    const reason = String((r.summary?.detail as Record<string, unknown>).forwarderError);
    expect(reason).toContain("code=1");
    expect(reason).toContain("Failed to connect to bus: Permission denied");
    expect(reason).toContain("<url>");
    expect(reason).not.toContain("secret-token-123");
    expect([...reason].some((c) => c.charCodeAt(0) < 32)).toBe(false);
    expect(reason.length).toBeLessThan(260);
    expect(JSON.stringify(h.logs)).not.toContain("secret-token-123");
  });

  it("keeps state private and never touches Docker, the app database or Grafana", () => {
    const source = readFileSync("ops/observability/scripts/health-watchdog.js", "utf8");
    expect(source).not.toMatch(/docker\.sock|\/var\/run\/docker|3000\/|prisma|postgres/i);
    const unit = readFileSync("ops/observability/watchdog/clashcookies-observability-watchdog.service", "utf8");
    expect(unit).toMatch(/^User=clashcookies-watchdog$/m);
    expect(unit).toMatch(/^Group=clashcookies-watchdog$/m);
    expect(unit).toMatch(/^SupplementaryGroups=$/m);
    expect(unit).not.toMatch(/^DynamicUser=/m);
    expect(unit).toMatch(/^MemoryMax=64M$/m);
    expect(unit).toMatch(/^TimeoutStartSec=45s$/m);
    expect(unit).not.toMatch(/^RuntimeMaxSec=/m);
    for (const kept of ["ProtectSystem=strict", "ProtectHome=true", "PrivateTmp=true", "PrivateDevices=true", "NoNewPrivileges=true", "CapabilityBoundingSet=", "MemorySwapMax=0", "TasksMax=32", "UMask=0077"]) {
      expect(unit).toContain(kept);
    }
    expect(unit).toMatch(/^RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6$/m);
    expect(unit).not.toMatch(/docker|Restart=|ExecStartPost|ExecStopPost/i);
    const example = readFileSync("ops/observability/watchdog/watchdog.env.example", "utf8");
    expect(example).toContain(".invalid");
  });
});

describe("observability watchdog installer", () => {
  const STAGED_INSTALLER = "ops/observability/watchdog/install.sh";
  const SERVICE = "clashcookies-observability-watchdog.service";
  const TIMER = "clashcookies-observability-watchdog.timer";
  const toBash = (p: string): string => p.replace(/\\/g, "/");
  const sh = (command: string, ...args: string[]) => spawnSync("bash", ["-c", command, ...args.map(toBash)], { encoding: "utf8" });
  const sha = (file: string): string => sh('sha256sum "$0" | cut -d" " -f1', file).stdout.trim();

  function sandbox() {
    const base = tmp();
    const stage = join(base, "stage");
    const sysRoot = join(base, "sysroot");
    const stub = join(base, "stub");
    mkdirSync(join(stage, "ops/observability/scripts"), { recursive: true });
    mkdirSync(stub, { recursive: true });
    cpSync("ops/observability/watchdog", join(stage, "ops/observability/watchdog"), { recursive: true });
    cpSync("ops/observability/scripts/health-watchdog.js", join(stage, "ops/observability/scripts/health-watchdog.js"));
    sh('chmod -R go-w "$0"', stage);
    const stubCtl = join(base, "systemctl-stub.sh");
    writeFileSync(
      stubCtl,
      `#!/bin/sh
S="${toBash(stub)}"
echo "$*" >> "$S/calls.log"
case "$1" in
  is-enabled) v=$(cat "$S/enabled" 2>/dev/null || echo disabled); echo "$v"; [ "$v" = enabled ] ;;
  is-active) v=$(cat "$S/active" 2>/dev/null || echo inactive); echo "$v"; [ "$v" = active ] ;;
  daemon-reload) [ "$STUB_FAIL" = reload ] && exit 1; exit 0 ;;
  enable) [ "$STUB_FAIL" = enable ] && exit 1; echo enabled > "$S/enabled"; case "$*" in *--now*) echo active > "$S/active";; esac ;;
  disable) [ "$STUB_FAIL" = disable ] && exit 1; echo disabled > "$S/enabled"; echo inactive > "$S/active" ;;
  start) [ "$STUB_FAIL" = start ] && exit 1; echo active > "$S/active" ;;
esac
exit 0
`,
    );
    const stubAnalyze = join(base, "analyze-stub.sh");
    writeFileSync(stubAnalyze, '#!/bin/sh\n[ "$STUB_FAIL" = verify ] && exit 1\nexit 0\n');
    const stubGetent = join(base, "getent-stub.sh");
    writeFileSync(stubGetent, `#!/bin/sh
S="${toBash(stub)}"
[ -f "$S/$1" ] && grep "^$2:" "$S/$1"
`);
    const stubUseradd = join(base, "useradd-stub.sh");
    writeFileSync(
      stubUseradd,
      `#!/bin/sh
S="${toBash(stub)}"
echo "$*" >> "$S/useradd.log"
[ "$STUB_FAIL" = useradd ] && exit 1
for last; do :; done
echo "$last:x:900:900::/nonexistent:/usr/sbin/nologin" >> "$S/passwd"
echo "$last:x:900:" >> "$S/group"
exit 0
`,
    );
    const stubId = join(base, "id-stub.sh");
    writeFileSync(stubId, `#!/bin/sh
S="${toBash(stub)}"
[ -f "$S/ids" ] && { cat "$S/ids"; exit 0; }
grep "^$2:" "$S/passwd" | cut -d: -f4
`);
    const stubChown = join(base, "chown-stub.sh");
    writeFileSync(stubChown, `#!/bin/sh
echo "$*" >> "${toBash(stub)}/chown.log"
[ "$STUB_FAIL" = chown ] && exit 1
exit 0
`);
    sh('chmod +x "$0" "$1" "$2" "$3" "$4" "$5"', stubCtl, stubAnalyze, stubGetent, stubUseradd, stubId, stubChown);
    const uid = sh('stat -c %u "$0"', stage).stdout.trim();
    const run = (args: string[], env: Record<string, string> = {}, installer?: string) =>
      spawnSync("bash", [installer ?? join(stage, STAGED_INSTALLER), ...args], {
        encoding: "utf8",
        env: {
          ...process.env,
          WATCHDOG_ROOT: toBash(sysRoot),
          WATCHDOG_SYSTEMCTL: toBash(stubCtl),
          WATCHDOG_ANALYZE: toBash(stubAnalyze),
          WATCHDOG_NODE: toBash(process.execPath),
          WATCHDOG_GETENT: toBash(stubGetent),
          WATCHDOG_USERADD: toBash(stubUseradd),
          WATCHDOG_ID: toBash(stubId),
          WATCHDOG_CHOWN: toBash(stubChown),
          WATCHDOG_TEST_ALLOW_NONROOT: "1",
          WATCHDOG_TRUSTED_UID: uid,
          WATCHDOG_TRUST_STOP: toBash(base),
          MSYS: "winsymlinks:nativestrict",
          STUB_FAIL: "",
          ...env,
        },
      });
    const pins = (): string[] => [
      `--sha256-script=${sha(join(stage, "ops/observability/scripts/health-watchdog.js"))}`,
      `--sha256-service=${sha(join(stage, "ops/observability/watchdog", SERVICE))}`,
      `--sha256-timer=${sha(join(stage, "ops/observability/watchdog", TIMER))}`,
    ];
    const repoPins = (): string[] => [
      `--sha256-script=${sha("ops/observability/scripts/health-watchdog.js")}`,
      `--sha256-service=${sha(join("ops/observability/watchdog", SERVICE))}`,
      `--sha256-timer=${sha(join("ops/observability/watchdog", TIMER))}`,
    ];
    const opt = join(sysRoot, "opt/clashcookies-observability-watchdog");
    const unit = (name: string) => join(sysRoot, "etc/systemd/system", name);
    const calls = (): string => (existsSync(join(stub, "calls.log")) ? readFileSync(join(stub, "calls.log"), "utf8") : "");
    const setTimer = (enabled: string, active: string) => {
      writeFileSync(join(stub, "enabled"), `${enabled}\n`);
      writeFileSync(join(stub, "active"), `${active}\n`);
    };
    const timerState = () => [join(stub, "enabled"), join(stub, "active")].map((f) => (existsSync(f) ? readFileSync(f, "utf8").trim() : "unset"));
    const editStagedScript = (marker: string) => {
      const file = join(stage, "ops/observability/scripts/health-watchdog.js");
      writeFileSync(file, `${readFileSync(file, "utf8")}\n// ${marker}\n`);
    };
    const currentTarget = (): string => readlinkSync(join(opt, "current"));
    const seed = (name: string, content: string) => writeFileSync(join(stub, name), content);
    const readStub = (name: string): string => (existsSync(join(stub, name)) ? readFileSync(join(stub, name), "utf8") : "");
    const stateDir = join(sysRoot, "var/lib/clashcookies-observability-watchdog");
    const privDir = join(sysRoot, "var/lib/private/clashcookies-observability-watchdog");
    return { base, stage, run, pins, repoPins, opt, unit, calls, setTimer, timerState, editStagedScript, currentTarget, sysRoot, uid, seed, readStub, stateDir, privDir, stub };
  }

  // Windows file modes do not reflect chmod; the Linux CI job exercises this.
  it.skipIf(process.platform === "win32")("refuses a staging directory that is writable by others or not root-owned", () => {
    const sb = sandbox();
    expect(sb.run(["--preflight"]).status).toBe(0);
    sh('chmod g+w "$0"', join(sb.stage, "ops/observability/watchdog"));
    const writable = sb.run(["--preflight"]);
    expect(writable.status).not.toBe(0);
    expect(writable.stderr).toContain("writable by group/other");
    sh('chmod g-w "$0"', join(sb.stage, "ops/observability/watchdog"));
    const foreign = sb.run(["--preflight"], { WATCHDOG_TRUSTED_UID: "999999" });
    expect(foreign.status).not.toBe(0);
    expect(foreign.stderr).toContain("not root-owned");
    sh('chmod g+w "$0"', sb.stage);
    expect(sb.run(["--preflight"]).stderr).toContain("writable by group/other");
  });

  it("prints digests to compare and says they are not proof of authenticity", () => {
    const sb = sandbox();
    const out = sb.run(["--preflight"]);
    expect(out.status).toBe(0);
    expect(out.stdout).toContain("COMPARE these");
    expect(out.stdout).toContain(sha("ops/observability/scripts/health-watchdog.js"));
    expect(out.stdout).toContain("does not prove");
  });

  it("requires externally pinned digests for every installed file and verifies the copies", () => {
    const sb = sandbox();
    const none = sb.run(["--apply"]);
    expect(none.status).not.toBe(0);
    expect(none.stderr).toContain("requires --sha256-script");
    const [script, service, timer] = sb.repoPins();
    const partial = sb.run(["--apply", script, service]);
    expect(partial.status).not.toBe(0);
    for (const [i, kind] of ["script", "service", "timer"].entries()) {
      const bad = [script, service, timer];
      bad[i] = bad[i].replace(/=.*/, `=${"0".repeat(64)}`);
      const r = sb.run(["--apply", ...bad]);
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain(`${kind} `.replace("script ", "script ").trim() === "script" ? "script digest" : `${kind} unit digest`);
    }
    expect(existsSync(join(sb.opt, "current"))).toBe(false);
    expect(existsSync(sb.unit(SERVICE))).toBe(false);
    // Pins taken from the reviewed repository files accept the identical staged files...
    expect(sb.run(["--apply", script, service, timer]).status).toBe(0);
    // ...and a tampered staged file is rejected even though its own digest is self-consistent.
    const other = sandbox();
    other.editStagedScript("tampered");
    const rejected = other.run(["--apply", ...other.repoPins()]);
    expect(rejected.status).not.toBe(0);
    expect(rejected.stderr).toContain("script digest does not match");
    expect(existsSync(join(other.opt, "current"))).toBe(false);
  });

  it("installs without changing the timer state and without touching the secret file", () => {
    const sb = sandbox();
    sb.setTimer("enabled", "active");
    const r = sb.run(["--apply", ...sb.pins()]);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("APPLY OK");
    expect(existsSync(join(sb.sysRoot, "etc/clashcookies/observability-watchdog.env"))).toBe(false);
    expect(sb.timerState()).toEqual(["enabled", "active"]);
    expect(sb.calls()).not.toMatch(/^(enable|disable|start)/m);
    expect(sb.currentTarget()).toContain(sha("ops/observability/scripts/health-watchdog.js").slice(0, 12));
  });

  it("is idempotent: a second identical apply leaves the rollback checkpoint intact", () => {
    const sb = sandbox();
    expect(sb.run(["--apply", ...sb.pins()]).status).toBe(0);
    const latest = readFileSync(join(sb.opt, "backup/LATEST"), "utf8");
    const again = sb.run(["--apply", ...sb.pins()]);
    expect(again.status).toBe(0);
    expect(again.stdout).toContain("ALREADY INSTALLED");
    expect(readFileSync(join(sb.opt, "backup/LATEST"), "utf8")).toBe(latest);
    // The checkpoint still rolls back the original first install (units removed).
    const rb = sb.run(["--rollback"]);
    expect(rb.status).toBe(0);
    expect(existsSync(sb.unit(SERVICE))).toBe(false);
    expect(existsSync(join(sb.opt, "current"))).toBe(false);
  });

  it("upgrades and rolls back to the previous release, units and enabled/active timer", () => {
    const sb = sandbox();
    expect(sb.run(["--apply", ...sb.pins()]).status).toBe(0);
    const v1 = sb.currentTarget();
    const v1Unit = readFileSync(sb.unit(SERVICE), "utf8");
    sb.setTimer("enabled", "active");
    sb.editStagedScript("v2");
    expect(sb.run(["--apply", ...sb.pins()]).status).toBe(0);
    expect(sb.currentTarget()).not.toBe(v1);
    expect(sb.timerState()).toEqual(["enabled", "active"]);
    const rb = sb.run(["--rollback"]);
    expect(rb.status).toBe(0);
    expect(rb.stdout).toContain("ROLLBACK OK");
    expect(sb.currentTarget()).toBe(v1);
    expect(readFileSync(sb.unit(SERVICE), "utf8")).toBe(v1Unit);
    expect(sb.timerState()).toEqual(["enabled", "active"]);
    expect(sb.calls()).toMatch(/disable --now/);
    expect(sb.calls()).toMatch(/^enable /m);
    expect(sb.calls()).toMatch(/^start /m);
    const second = sb.run(["--rollback"]);
    expect(second.status).not.toBe(0);
    expect(second.stderr).toContain("no unconsumed rollback checkpoint");
  });

  it("keeps a previously disabled timer disabled across rollback", () => {
    const sb = sandbox();
    expect(sb.run(["--apply", ...sb.pins()]).status).toBe(0);
    sb.setTimer("disabled", "inactive");
    sb.editStagedScript("v2");
    expect(sb.run(["--apply", ...sb.pins()]).status).toBe(0);
    const rb = sb.run(["--rollback"]);
    expect(rb.status).toBe(0);
    expect(sb.timerState()).toEqual(["disabled", "inactive"]);
    expect(sb.calls()).not.toMatch(/^enable /m);
  });

  it("fails rollback truthfully when the timer cannot be stopped, or restored, and changes nothing first", () => {
    const sb = sandbox();
    expect(sb.run(["--apply", ...sb.pins()]).status).toBe(0);
    const v1 = sb.currentTarget();
    sb.setTimer("enabled", "active");
    sb.editStagedScript("v2");
    expect(sb.run(["--apply", ...sb.pins()]).status).toBe(0);
    const v2 = sb.currentTarget();
    const stuck = sb.run(["--rollback"], { STUB_FAIL: "disable" });
    expect(stuck.status).toBe(2);
    expect(stuck.stderr).toContain("could not stop/disable the timer; nothing was restored");
    expect(stuck.stdout).not.toContain("ROLLBACK OK");
    expect(sb.currentTarget()).toBe(v2);
    expect(existsSync(join(sb.opt, "backup/LATEST"))).toBe(true);

    const restoreFails = sb.run(["--rollback"], { STUB_FAIL: "enable" });
    expect(restoreFails.status).toBe(2);
    expect(restoreFails.stderr).toContain("rollback incomplete");
    expect(restoreFails.stdout).not.toContain("ROLLBACK OK");
    expect(existsSync(join(sb.opt, "backup/LATEST"))).toBe(true);
    expect(v1).not.toBe(v2);
  });

  it("never overwrites a checkpoint taken in the same second", () => {
    const sb = sandbox();
    expect(sb.run(["--apply", ...sb.pins()]).status).toBe(0);
    sb.editStagedScript("v2");
    expect(sb.run(["--apply", ...sb.pins()]).status).toBe(0);
    sb.editStagedScript("v3");
    expect(sb.run(["--apply", ...sb.pins()]).status).toBe(0);
    const names = readdirSync(join(sb.opt, "backup")).filter((n) => !n.startsWith("LATEST"));
    expect(new Set(names).size).toBe(3);
  });

  it("reports a failed systemd verification instead of claiming success", () => {
    const sb = sandbox();
    const r = sb.run(["--apply", ...sb.pins()], { STUB_FAIL: "verify" });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("systemd-analyze verify failed; run --rollback");
    expect(r.stdout).not.toContain("APPLY OK");
    expect(sb.run(["--rollback"]).status).toBe(0);
  });

  it("removes only when the timer can be stopped and keeps the env file", () => {
    const sb = sandbox();
    expect(sb.run(["--apply", ...sb.pins()]).status).toBe(0);
    sh('mkdir -p "$0/etc/clashcookies" && echo placeholder > "$0/etc/clashcookies/observability-watchdog.env"', sb.sysRoot);
    const stuck = sb.run(["--remove"], { STUB_FAIL: "disable" });
    expect(stuck.status).toBe(2);
    expect(existsSync(sb.unit(SERVICE))).toBe(true);
    expect(stuck.stdout).not.toContain("REMOVE OK");
    expect(sb.run(["--remove"]).status).toBe(0);
    expect(existsSync(sb.unit(SERVICE))).toBe(false);
    expect(existsSync(sb.opt)).toBe(false);
    expect(existsSync(join(sb.sysRoot, "etc/clashcookies/observability-watchdog.env"))).toBe(true);
  });

  const GOOD_PW = "clashcookies-watchdog:x:901:901::/nonexistent:/usr/sbin/nologin\n";
  const GOOD_GR = "clashcookies-watchdog:x:901:\n";
  const seedGood = (sb: ReturnType<typeof sandbox>) => {
    sb.seed("passwd", GOOD_PW);
    sb.seed("group", GOOD_GR);
  };

  it("creates the unprivileged static account once, with no login, home or extra groups", () => {
    const sb = sandbox();
    const pre = sb.run(["--preflight"]);
    expect(pre.status).toBe(0);
    expect(pre.stdout).toContain("will be created");
    expect(sb.readStub("useradd.log")).toBe("");
    const r = sb.run(["--apply", ...sb.pins()]);
    expect(r.status).toBe(0);
    const log = sb.readStub("useradd.log");
    for (const arg of ["--system", "--user-group", "--no-create-home", "--home-dir /nonexistent", "--shell /usr/sbin/nologin"]) expect(log).toContain(arg);
    expect(log).not.toMatch(/docker|sudo|wheel|--groups|-G\b|--uid 0/);
    expect(log.trim().split("\n")).toHaveLength(1);
    sb.editStagedScript("v2");
    expect(sb.run(["--apply", ...sb.pins()]).status).toBe(0);
    expect(sb.readStub("useradd.log").trim().split("\n")).toHaveLength(1);
    expect(readFileSync(sb.unit(SERVICE), "utf8")).toMatch(/^User=clashcookies-watchdog$/m);
  });

  it("accepts a valid existing account and refuses one with privileges, without installing anything", () => {
    const ok = sandbox();
    seedGood(ok);
    expect(ok.run(["--preflight"]).stdout).toContain("is a valid unprivileged system account");
    expect(ok.run(["--apply", ...ok.pins()]).status).toBe(0);
    expect(ok.readStub("useradd.log")).toBe("");

    const bad: [string, () => ReturnType<typeof sandbox>, string][] = [
      ["login shell", () => { const b = sandbox(); b.seed("passwd", GOOD_PW.replace("/usr/sbin/nologin", "/bin/bash")); b.seed("group", GOOD_GR); return b; }, "login shell"],
      ["interactive uid", () => { const b = sandbox(); b.seed("passwd", GOOD_PW.replace(":901:901:", ":1001:1001:")); b.seed("group", GOOD_GR.replace(":901:", ":1001:")); return b; }, "non-root system account"],
      ["root account", () => { const b = sandbox(); b.seed("passwd", GOOD_PW.replace(":901:901:", ":0:901:")); b.seed("group", GOOD_GR); return b; }, "non-root system account"],
      ["root primary group", () => { const b = sandbox(); b.seed("passwd", GOOD_PW.replace(":901:901:", ":901:0:")); b.seed("group", GOOD_GR.replace(":901:", ":0:")); return b; }, "root as its primary group"],
      ["supplementary groups", () => { const b = sandbox(); seedGood(b); b.seed("ids", "901 988\n"); return b; }, "supplementary groups"],
      ["shared group", () => { const b = sandbox(); b.seed("passwd", GOOD_PW); b.seed("group", "clashcookies-watchdog:x:901:tilo\n"); return b; }, "other members"],
      ["group without account", () => { const b = sandbox(); b.seed("group", GOOD_GR); return b; }, "without the account"],
    ];
    for (const [name, make, message] of bad) {
      const b = make();
      const pre = b.run(["--preflight"]);
      const r = b.run(["--apply", ...b.pins()]);
      expect(pre.status, name).not.toBe(0);
      expect(r.status, name).not.toBe(0);
      expect(r.stderr, name).toContain(message);
      expect(existsSync(b.unit(SERVICE)), name).toBe(false);
      expect(b.readStub("useradd.log"), name).toBe("");
    }
    const failing = sandbox();
    const f = failing.run(["--apply", ...failing.pins()], { STUB_FAIL: "useradd" });
    expect(f.status).not.toBe(0);
    expect(f.stderr).toContain("useradd failed");
    expect(existsSync(failing.unit(SERVICE))).toBe(false);
  });

  it("refuses a staged unit that still uses DynamicUser or RuntimeMaxSec", () => {
    for (const line of ["DynamicUser=yes", "RuntimeMaxSec=60s"]) {
      const sb = sandbox();
      const file = join(sb.stage, "ops/observability/watchdog", SERVICE);
      writeFileSync(file, readFileSync(file, "utf8").replace(/\[Service\]\r?\n/, `[Service]\n${line}\n`));
      const r = sb.run(["--preflight"]);
      expect(r.status, line).not.toBe(0);
      expect(r.stderr, line).toMatch(/must not use DynamicUser/);
    }
  });

  it.skipIf(process.platform === "win32")("migrates DynamicUser state to the static account and rolls it back", () => {
    const sb = sandbox();
    mkdirSync(sb.privDir, { recursive: true });
    writeFileSync(join(sb.privDir, "state.json"), '{"keep":1}');
    sh('ln -s private/clashcookies-observability-watchdog "$0"', sb.stateDir);
    sb.setTimer("disabled", "inactive");
    const r = sb.run(["--apply", ...sb.pins()]);
    expect(r.status).toBe(0);
    expect(sh('test -L "$0"', sb.stateDir).status).not.toBe(0);
    expect(existsSync(sb.privDir)).toBe(false);
    expect(readFileSync(join(sb.stateDir, "state.json"), "utf8")).toBe('{"keep":1}');
    expect(sb.readStub("chown.log")).toContain("clashcookies-watchdog:clashcookies-watchdog");
    const rb = sb.run(["--rollback"]);
    expect(rb.status).toBe(0);
    expect(sh('test -L "$0"', sb.stateDir).status).toBe(0);
    expect(readFileSync(join(sb.privDir, "state.json"), "utf8")).toBe('{"keep":1}');
    expect(sb.readStub("chown.log")).toContain("root:root");
    expect(rb.stdout).toContain("account clashcookies-watchdog was created");
  });

  it.skipIf(process.platform === "win32")("keeps the checkpoint selectable when the migration fails midway, and can roll back and retry", () => {
    const sb = sandbox();
    mkdirSync(sb.privDir, { recursive: true });
    writeFileSync(join(sb.privDir, "state.json"), '{"keep":1}');
    sh('ln -s private/clashcookies-observability-watchdog "$0"', sb.stateDir);
    sb.setTimer("disabled", "inactive");
    const failed = sb.run(["--apply", ...sb.pins()], { STUB_FAIL: "chown" });
    expect(failed.status).not.toBe(0);
    expect(failed.stderr).toContain("run --rollback to restore it");
    // The state was already moved, and this run's checkpoint is the selectable one.
    expect(sh('test -L "$0"', sb.stateDir).status).not.toBe(0);
    const name = readFileSync(join(sb.opt, "backup/LATEST"), "utf8").trim();
    expect(readFileSync(join(sb.opt, "backup", name, "state.layout"), "utf8").trim()).toBe("dynamic");
    expect(existsSync(sb.unit(SERVICE))).toBe(false);
    const rb = sb.run(["--rollback"]);
    expect(rb.status).toBe(0);
    expect(sh('test -L "$0"', sb.stateDir).status).toBe(0);
    expect(readFileSync(join(sb.privDir, "state.json"), "utf8")).toBe('{"keep":1}');
    expect(sb.timerState()).toEqual(["disabled", "inactive"]);
    // Retry after the cause is fixed.
    const again = sb.run(["--apply", ...sb.pins()]);
    expect(again.status).toBe(0);
    expect(readFileSync(join(sb.stateDir, "state.json"), "utf8")).toBe('{"keep":1}');
    expect(sb.timerState()).toEqual(["disabled", "inactive"]);
  });

  it.skipIf(process.platform === "win32")("does not migrate state while the service is running, and adopts a real state directory", () => {
    const busy = sandbox();
    mkdirSync(busy.privDir, { recursive: true });
    sh('ln -s private/clashcookies-observability-watchdog "$0"', busy.stateDir);
    busy.setTimer("enabled", "active");
    const r = busy.run(["--apply", ...busy.pins()]);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("service is running");
    expect(existsSync(busy.privDir)).toBe(true);
    expect(sh('test -L "$0"', busy.stateDir).status).toBe(0);

    const real = sandbox();
    mkdirSync(real.stateDir, { recursive: true });
    writeFileSync(join(real.stateDir, "state.json"), "{}");
    expect(real.run(["--apply", ...real.pins()]).status).toBe(0);
    expect(real.readStub("chown.log")).toContain("clashcookies-watchdog:clashcookies-watchdog");
    expect(existsSync(join(real.stateDir, "state.json"))).toBe(true);
  });

  it("fails rollback clearly when no checkpoint exists", () => {
    const sb = sandbox();
    const r = sb.run(["--rollback"]);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("no unconsumed rollback checkpoint");
  });
});
