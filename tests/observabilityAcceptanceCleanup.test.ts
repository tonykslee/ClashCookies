import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const ACCEPTANCE_SCRIPT = "ops/observability/scripts/accept-disposable-runtime.sh";
const HELPER_PATH = "/usr/local/libexec/clashcookies-docker-logs";
const FORWARDER_PATH = "/usr/local/libexec/clashcookies-stream-docker-logs.js";
const SUDOERS_PATH = "/etc/sudoers.d/clashcookies-observability";

// One stand-in for every external command the script touches before and during setup.
// It records each call and never runs anything real.
const MOCK_COMMAND = `#!/usr/bin/env bash
name="\${0##*/}"
call="$name $*"
printf '%s\\n' "$call" >>"$MOCK_LOG"
if [[ "$name" == python3 ]]; then cat >/dev/null; fi
if [[ -n "\${MOCK_FAIL:-}" && "$call" == *"$MOCK_FAIL"* ]]; then exit 1; fi
case "$name" in
  docker)
    case "$*" in
      "ps -a"*) printf '%s\\n' "\${MOCK_CONTAINER:-}" ;;
      *" config") echo 'published: "40000"' ;;
      "create "*) echo fixture-container-id ;;
      "image inspect"*) echo '[]' ;;
    esac
    ;;
  python3)
    if [[ "\${2:-}" == *grafana-password ]]; then echo mock-password >"$2"; fi
    echo 40000
    ;;
  getent) [[ "\${MOCK_USER_EXISTS:-}" == 1 ]] || exit 2 ;;
  sudo)
    if [[ "$*" == "-n test "* ]]; then [[ "\${!#}" == "\${MOCK_EXISTING_PATH:-}" ]] || exit 1; fi
    ;;
  stat) echo "root 755" ;;
esac
exit 0
`;

const MOCKED_COMMANDS = ["docker", "curl", "jq", "python3", "sudo", "sha256sum", "timeout", "node", "getent", "stat", "id", "sleep"];

// Refuses to start the script unless the mocks really shadow the system commands.
const LAUNCHER = `
mock_bin="$(cd "$MOCK_BIN" && pwd)"
export PATH="$mock_bin:$PATH"
for name in ${MOCKED_COMMANDS.join(" ")}; do
  [[ "$(command -v "$name")" == "$mock_bin/$name" ]] || { echo "mock not active: $name" >&2; exit 99; }
done
exec bash "$0"
`;

const MUTATIONS = /^(docker (rm|create|start|run|pull|compose)|sudo (-n )?(rm|useradd|userdel|install))\b/;

let workDir = "";

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), "observability-cleanup-"));
  mkdirSync(join(workDir, "bin"));
  for (const name of MOCKED_COMMANDS) {
    const path = join(workDir, "bin", name);
    writeFileSync(path, MOCK_COMMAND);
    chmodSync(path, 0o755);
  }
});

afterEach(() => {
  rmSync(workDir, { recursive: true, force: true });
});

function runAcceptance(env: Record<string, string> = {}) {
  const log = join(workDir, "calls.log");
  writeFileSync(log, "");
  const result = spawnSync("bash", ["-c", LAUNCHER, ACCEPTANCE_SCRIPT], {
    encoding: "utf8",
    env: {
      ...process.env,
      GITHUB_ACTIONS: "true",
      RUNNER_OS: "Linux",
      MOCK_BIN: join(workDir, "bin"),
      MOCK_LOG: log,
      OBSERVABILITY_EVIDENCE_FILE: join(workDir, "evidence.json"),
      ...env,
    },
  });
  const calls = readFileSync(log, "utf8").split("\n").filter(Boolean);
  return { status: result.status, stderr: result.stderr, calls };
}

/** Calls that delete something, with the compose arguments collapsed. */
function removals(calls: string[]): string[] {
  return calls
    .filter((call) => /^(docker rm|sudo rm|sudo userdel)\b|^docker compose .* down$/.test(call))
    .map((call) => (call.startsWith("docker compose") ? "docker compose down" : call));
}

describe("disposable observability acceptance cleanup safety", () => {
  it.each<[string, Record<string, string>]>([
    ["outside GitHub Actions", { GITHUB_ACTIONS: "" }],
    ["on a non-Linux runner", { RUNNER_OS: "Windows" }],
    ["an existing app container", { MOCK_CONTAINER: "clashcookies-app" }],
    ["an existing VictoriaLogs container", { MOCK_CONTAINER: "clashcookies-victoria-logs" }],
    ["an existing Grafana container", { MOCK_CONTAINER: "clashcookies-grafana" }],
    ["an unreadable container list", { MOCK_FAIL: "docker ps -a" }],
    ["a busy fixed port", { MOCK_FAIL: "python3 -" }],
    ["unavailable sudo", { MOCK_FAIL: "sudo -n true" }],
    ["an existing helper identity", { MOCK_USER_EXISTS: "1" }],
    ["an existing helper file", { MOCK_EXISTING_PATH: HELPER_PATH }],
    ["an existing forwarder file", { MOCK_EXISTING_PATH: FORWARDER_PATH }],
    ["an existing sudoers file", { MOCK_EXISTING_PATH: SUDOERS_PATH }],
  ])("refuses without changing anything: %s", (_name, env) => {
    const { status, stderr, calls } = runAcceptance(env);

    expect(status, stderr).not.toBe(0);
    expect(status, stderr).not.toBe(99);
    expect(calls.filter((call) => MUTATIONS.test(call))).toEqual([]);
  });

  it.each<[string, string, string[]]>([
    ["image build fails", "build grafana", []],
    ["compose up fails", "up -d victoria-logs grafana", ["docker compose down"]],
    ["user creation fails", "sudo useradd", ["docker compose down"]],
    [
      "the first install fails",
      `clashcookies-docker-logs ${HELPER_PATH}`,
      ["docker compose down", "sudo userdel clashcookies-observability"],
    ],
    [
      "a later install fails",
      `stream-docker-logs.js ${FORWARDER_PATH}`,
      ["docker compose down", `sudo rm -f ${HELPER_PATH}`, "sudo userdel clashcookies-observability"],
    ],
    [
      "app container creation fails",
      "docker create",
      [
        "docker compose down",
        `sudo rm -f ${HELPER_PATH}`,
        `sudo rm -f ${FORWARDER_PATH}`,
        `sudo rm -f ${SUDOERS_PATH}`,
        "sudo userdel clashcookies-observability",
      ],
    ],
    [
      "the created app container fails to start",
      "docker start",
      [
        "docker rm -f fixture-container-id",
        "docker compose down",
        `sudo rm -f ${HELPER_PATH}`,
        `sudo rm -f ${FORWARDER_PATH}`,
        `sudo rm -f ${SUDOERS_PATH}`,
        "sudo userdel clashcookies-observability",
      ],
    ],
  ])("removes only what this run created when %s", (_name, failingCall, expected) => {
    const { status, stderr, calls } = runAcceptance({ MOCK_FAIL: failingCall });

    expect(status, stderr).not.toBe(0);
    expect(status, stderr).not.toBe(99);
    expect(calls.some((call) => call.includes(failingCall))).toBe(true);
    expect(removals(calls)).toEqual(expected);
  });
}, 30_000);
