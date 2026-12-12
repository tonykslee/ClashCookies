import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

const DIR = "ops/observability/ingress";
const read = (path: string) => readFileSync(path, "utf8").replace(/\r\n/g, "\n");
const OWNER = "18295450";

describe("Grafana ingress configuration", () => {
  const site = read(`${DIR}/logs.caddy`);
  const grafana = read(`${DIR}/docker-compose.grafana.yml`);
  const ingress = read(`${DIR}/docker-compose.ingress.yml`);

  it("is an overlay: the API ingress and base observability files do not reference it", () => {
    for (const path of ["ops/ingress/Caddyfile", "ops/ingress/docker-compose.yml", "ops/observability/docker-compose.yml"]) {
      expect(read(path)).not.toMatch(/logs\.duskhq|grafana:3000|dusk-logs-edge|GF_AUTH_GITHUB/i);
    }
    expect(read(`${DIR}/Caddyfile.with-logs`)).toContain("import /etc/caddy/Caddyfile.api\nimport /etc/caddy/logs.caddy");
  });

  it("publishes no port and shares only a dedicated internal network with Caddy", () => {
    for (const compose of [grafana, ingress]) {
      expect(compose).not.toMatch(/^\s*ports:|network_mode|docker\.sock|privileged/m);
      expect(compose).not.toContain("victoria");
      expect(compose).toContain("external: true");
    }
    const installer = read(`${DIR}/install.sh`);
    expect(installer).toContain('docker network create --driver bridge --internal "$NETWORK"');
    // Skipped by the sandbox below (it needs real root ownership), so pinned here.
    expect(installer).toMatch(/\n {2}check_staging\n/);
    expect(installer).toContain("staging must be root-owned and not group/other writable");
  });

  it("allows only listed GitHub accounts, strictly, with no anonymous access or secret in the repository", () => {
    expect(grafana).toContain('GF_AUTH_GITHUB_ROLE_ATTRIBUTE_PATH: "${DUSK_LOGS_ROLE_PATH:?set DUSK_LOGS_ROLE_PATH}"');
    expect(grafana).toContain('GF_AUTH_GITHUB_ROLE_ATTRIBUTE_STRICT: "true"');
    expect(grafana).toContain('GF_AUTH_GITHUB_SKIP_ORG_ROLE_SYNC: "false"');
    expect(grafana).toContain('GF_AUTH_GITHUB_ORG_MAPPING: ""');
    expect(grafana).toContain("GF_AUTH_GITHUB_CLIENT_SECRET__FILE");
    expect(grafana).not.toMatch(/CLIENT_SECRET:|CLIENT_ID:|ANONYMOUS_ENABLED: "true"/);
  });

  it("refuses password and token login at the public edge and never logs the request", () => {
    expect(site).toContain("header_up -Authorization");
    expect(site).toContain("path /login /login/* /api/login /api/login/*");
    expect(site).toContain("/api/datasources/proxy/*");
    expect(site).toContain("/metrics");
    expect(site).toContain("request delete");
    expect(site).toContain("@urlToken query auth_token=*\n\thandle @urlToken {\n\t\terror 403");
    expect(site.match(/reverse_proxy/g)).toHaveLength(1);
  });
});

describe("Grafana ingress installer", () => {
  const bases: string[] = [];
  afterAll(() => bases.forEach((base) => rmSync(base, { recursive: true, force: true })));
  const toBash = (p: string) => p.replace(/\\/g, "/");

  function sandbox() {
    const base = mkdtempSync(join(tmpdir(), "grafana-ingress-"));
    bases.push(base);
    const [stub, etc, dest, live] = ["stub", "etc", "dest", "live"].map((name) => join(base, name));
    for (const dir of [stub, etc, live]) mkdirSync(dir);
    for (const name of ["grafana-admin-password", "grafana-github-client-id", "grafana-github-client-secret"]) {
      writeFileSync(join(etc, name), "SECRET_SENTINEL");
    }
    writeFileSync(join(live, "observability.yml"), "services: {}\n");
    writeFileSync(join(live, "ingress.yml"), "services: {}\n");
    const calls = join(base, "calls.log");
    writeFileSync(calls, "");
    writeFileSync(
      join(stub, "docker"),
      `#!/bin/sh
echo "$*" >> "${toBash(calls)}"
case "$*" in
  *Config.Env*) [ ! -f "${toBash(base)}/running.env" ] || sed -n 's/^DUSK_LOGS_ROLE_PATH="\\(.*\\)"$/GF_AUTH_GITHUB_ROLE_ATTRIBUTE_PATH=\\1/p' "${toBash(base)}/running.env" ;;
  *project.config_files*) case "$2" in
      *grafana*)
        if [ -f "${toBash(base)}/running.env" ]; then echo "${toBash(live)}/observability.yml,${toBash(dest)}/docker-compose.grafana.yml"
        else echo "${toBash(live)}/observability.yml"; fi ;;
      *) echo "${toBash(live)}/ingress.yml" ;;
    esac ;;
  "network disconnect"*) exit 0 ;;
  *com.docker.compose.project\\"*) case "$2" in *grafana*) echo observability;; *) echo dusk-ingress;; esac ;;
  *Config.Image*) echo caddy-image ;;
  "network inspect"*--format*) echo "\${STUB_SHAPE:-bridge true}" ;;
  "network inspect"*) [ -f "${toBash(base)}/network" ] ;;
  "network create"*) : > "${toBash(base)}/network" ;;
  "network rm"*) rm -f "${toBash(base)}/network" ;;
  "ps -a --filter network="*)
    [ -z "$STUB_MEMBER" ] || echo "$STUB_MEMBER"
    for m in clashcookies-grafana dusk-ingress-caddy; do [ ! -f "${toBash(base)}/member-$m" ] || echo "$m"; done ;;
  "port clashcookies-grafana") echo "3000/tcp -> \${STUB_BIND:-127.0.0.1}:3000" ;;
  "port clashcookies-victoria-logs") echo "9428/tcp -> 127.0.0.1:9428" ;;
  "port dusk-ingress-caddy") echo "443/tcp -> 0.0.0.0:443" ;;
  "inspect clashcookies-victoria-logs"*) echo "172.20.0.2 " ;;
  "exec dusk-ingress-caddy wget"*) [ "$STUB_FAIL" = isolation ] ;;
  compose*docker-compose.grafana.yml*" up "*)
    [ "$STUB_FAIL" != grafana-up ] || exit 1
    : > "${toBash(base)}/member-clashcookies-grafana"
    [ "$STUB_FAIL" = stale ] || cp "${toBash(etc)}/logs-ingress.env" "${toBash(base)}/running.env" ;;
  compose*docker-compose.ingress.yml*" up "*) : > "${toBash(base)}/member-dusk-ingress-caddy" ;;
  compose*observability.yml*" up "*) rm -f "${toBash(base)}/member-clashcookies-grafana" "${toBash(base)}/running.env" ;;
  compose*ingress.yml*" up "*) rm -f "${toBash(base)}/member-dusk-ingress-caddy" ;;
  *) exit 0 ;;
esac
`,
    );
    writeFileSync(
      join(stub, "curl"),
      `#!/bin/sh
for last; do :; done
case "$last" in
  http://127.0.0.1:3000/api/users\\?perpage=1000)
    read -r credentials
    [ "$credentials" = 'user = "admin:SECRET_SENTINEL"' ] || exit 22
    printf '%s' '[{"id":1,"login":"admin"},{"id":2,"login":"owner"},{"id":3,"login":"maintainer"}]' ;;
  http://127.0.0.1:3000/api/admin/users/*/logout)
    read -r credentials
    [ "$STUB_FAIL" != logout ] || exit 22
    echo "logout $last" >> "${toBash(calls)}" ;;
  http://127.0.0.1:3000/api/admin/users/*/auth-tokens)
    read -r credentials
    if [ "$STUB_FAIL" = tokens-left ]; then printf '[{"id":9}]'; else printf '[]'; fi ;;
  http://127.0.0.1:3000/api/users)
    read -r credentials
    [ "$credentials" = 'user = "admin:SECRET_SENTINEL"' ] || exit 22
    case "$*" in *SECRET_SENTINEL*) exit 99 ;; esac
    printf '%s' '[{"login":"admin","authLabels":[]},{"login":"owner","authLabels":["GitHub"]}'
    [ -z "$STUB_ACCOUNT" ] || printf ',{"login":"%s","authLabels":[]}' "$STUB_ACCOUNT"
    printf ']' ;;
  http://127.0.0.1:3000/*) exit 0 ;;
  https://api.duskhq.xyz/api/v1/commands) printf 401 ;;
  https://api.duskhq.xyz/docs) printf 200 ;;
  https://logs.duskhq.xyz/api/user) if [ "$STUB_FAIL" = logs ]; then printf 000; else printf 401; fi ;;
  https://logs.duskhq.xyz/metrics) printf 403 ;;
  *) printf 000 ;;
esac
`,
    );
    writeFileSync(
      join(stub, "getent"),
      `#!/bin/sh
case "$2" in
  logs.duskhq.xyz) echo "\${STUB_DNS:-192.0.2.1} STREAM x" ;;
  *) echo "192.0.2.1 STREAM x" ;;
esac
`,
    );
    // Windows resolves python3 to a store placeholder; Linux and the host have the real one.
    if (process.platform === "win32") writeFileSync(join(stub, "python3"), '#!/bin/sh\nexec python "$@"\n');
    spawnSync("bash", ["-c", 'chmod +x "$0"/*', toBash(stub)]);
    const run = (args: string[], env: Record<string, string> = {}, script = "install.sh") =>
      spawnSync("bash", ["-c", 'PATH="$(cd "$0" && pwd):$PATH" exec bash "$@"', toBash(stub), `${DIR}/${script}`, ...args], {
        encoding: "utf8",
        env: {
          ...process.env,
          DUSK_LOGS_DIR: toBash(dest),
          DUSK_LOGS_ETC: toBash(etc),
          DUSK_LOGS_TEST: "1",
          DUSK_LOGS_RETRIES: "1",
          ...env,
        },
      });
    const changes = () => read(calls).split("\n").filter((line) => / up |^network (create|rm)/.test(line));
    const access = (args: string[], env: Record<string, string> = {}) => run(args, env, "access.sh");
    // Enforcement steps in order, since the last call to reset().
    const steps = () =>
      read(calls).split("\n").flatMap((line) => {
        if (/ up /.test(line)) return ["recreate"];
        if (line.startsWith("network disconnect")) return ["disconnect"];
        const logout = line.match(/^logout .*\/users\/(\d+)\/logout$/);
        return logout ? [`logout ${logout[1]}`] : [];
      });
    const reset = () => writeFileSync(calls, "");
    const list = () => read(join(etc, "grafana-access.list")).split("\n").filter((line) => line && !line.startsWith("#"));
    const rolePath = () => read(join(etc, "logs-ingress.env")).match(/^DUSK_LOGS_ROLE_PATH="(.*)"$/m)?.[1];
    return { base, etc, dest, run, access, changes, steps, reset, list, rolePath };
  }

  it("preflight passes without changing anything", () => {
    const box = sandbox();
    const result = box.run(["--preflight", `--owner-id=${OWNER}`]);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("PREFLIGHT OK");
    expect(box.changes()).toEqual([]);
    expect(existsSync(box.dest)).toBe(false);
  });

  it("preflight refuses a missing owner ID, unpointed DNS or a missing secret", () => {
    const box = sandbox();
    expect(box.run(["--preflight"]).stderr).toContain("numeric GitHub user ID");
    expect(box.run(["--apply", `--owner-id=${OWNER}`], { STUB_DNS: "203.0.113.9" }).stderr).toContain("create the A record");
    rmSync(join(box.etc, "grafana-github-client-secret"));
    expect(box.run(["--apply", `--owner-id=${OWNER}`]).stderr).toContain("missing or empty secret file");
    expect(box.changes()).toEqual([]);
  });

  it("applies Grafana first and then Caddy, recreating nothing else and printing no secret", () => {
    const box = sandbox();
    const result = box.run(["--apply", `--owner-id=${OWNER}`]);
    expect(result.status).toBe(0);
    const [network, grafana, caddy, ...rest] = box.changes();
    expect(network).toBe("network create --driver bridge --internal dusk-logs-edge");
    expect(grafana).toMatch(/docker-compose\.grafana\.yml .*up -d --no-deps --no-build grafana$/);
    expect(caddy).toMatch(/docker-compose\.ingress\.yml up -d --no-deps caddy$/);
    expect(rest).toEqual([]);
    expect(read(join(box.etc, "logs-ingress.env"))).toBe(
      `DUSK_LOGS_OWNER_GITHUB_ID=${OWNER}\nDUSK_LOGS_ROLE_PATH="id == \`${OWNER}\` && 'Editor'"\n`,
    );
    expect(box.list()).toEqual([`${OWNER} Editor`]);
    expect(result.stdout + result.stderr).not.toContain("SECRET_SENTINEL");
  });

  it.each([
    ["a network that is not internal", { STUB_SHAPE: "bridge false" }, "not an internal bridge"],
    ["a network with another driver", { STUB_SHAPE: "overlay true" }, "not an internal bridge"],
    ["a network with a foreign member", { STUB_MEMBER: "clashcookies-app" }, "unexpected member: clashcookies-app"],
    ["a Grafana port beyond loopback", { STUB_BIND: "0.0.0.0" }, "publishes beyond loopback"],
    ["an unexpected Grafana account", { STUB_ACCOUNT: "intruder" }, "unexpected local Grafana accounts: intruder"],
  ])("refuses %s without changing or removing anything", (_name, env, message) => {
    const box = sandbox();
    writeFileSync(join(box.base, "network"), "");
    const result = box.run(["--apply", `--owner-id=${OWNER}`], env as Record<string, string>);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(message);
    expect(box.changes()).toEqual([]);
    expect(existsSync(box.dest)).toBe(false);
  });

  it("rollback leaves a network it does not recognize in place", () => {
    const box = sandbox();
    box.run(["--apply", `--owner-id=${OWNER}`]);
    const result = box.run(["--rollback"], { STUB_MEMBER: "something-else" });
    expect(result.stderr).toContain("left network dusk-logs-edge in place");
    expect(existsSync(join(box.base, "network"))).toBe(true);
  });

  it.each(["logs", "grafana-up", "isolation"])("restores the base configuration when apply fails (%s)", (failure) => {
    const box = sandbox();
    const result = box.run(["--apply", `--owner-id=${OWNER}`], { STUB_FAIL: failure });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("previous configuration restored");
    const tail = box.changes().slice(-3);
    expect(tail[0]).toMatch(/ingress\.yml up -d --no-deps caddy$/);
    expect(tail[0]).not.toContain("docker-compose.ingress.yml");
    expect(tail[1]).toMatch(/observability\.yml --profile grafana up -d --no-deps --no-build grafana$/);
    expect(tail[1]).not.toContain("docker-compose.grafana.yml");
    expect(tail[2]).toBe("network rm dusk-logs-edge");
    if (failure === "grafana-up") expect(box.changes().join("\n")).not.toContain("docker-compose.ingress.yml");
  });

  it("rolls back an applied install to the base files", () => {
    const box = sandbox();
    box.run(["--apply", `--owner-id=${OWNER}`]);
    const result = box.run(["--rollback"]);
    expect(result.stdout).toContain("ROLLBACK OK");
    expect(box.changes().at(-1)).toBe("network rm dusk-logs-edge");
    expect(existsSync(join(box.base, "network"))).toBe(false);
  });

  describe("access commands", () => {
    const MAINTAINER = "5550001";
    function installed() {
      const box = sandbox();
      expect(box.run(["--apply", `--owner-id=${OWNER}`]).status).toBe(0);
      box.reset();
      return box;
    }

    it("grants and revokes: recreates Grafana first, then ends every GitHub session", () => {
      const box = installed();
      const granted = box.access(["grant", MAINTAINER, "Viewer", "maintainer"]);
      expect(granted.stderr).toBe("");
      expect(granted.status).toBe(0);
      expect(box.list()).toEqual([`${OWNER} Editor`, `${MAINTAINER} Viewer maintainer`]);
      expect(box.rolePath()).toBe(`id == \`${OWNER}\` && 'Editor' || id == \`${MAINTAINER}\` && 'Viewer'`);
      expect(box.steps()).toEqual(["recreate", "logout 2", "logout 3"]);
      expect(box.access(["list"]).stdout).toMatch(/5550001 +Viewer +maintainer[\s\S]*Applied to the running Grafana: yes/);

      box.reset();
      const revoked = box.access(["revoke", MAINTAINER]);
      expect(revoked.status).toBe(0);
      expect(box.list()).toEqual([`${OWNER} Editor`]);
      expect(box.rolePath()).not.toContain(MAINTAINER);
      expect(box.steps()).toEqual(["recreate", "logout 2", "logout 3"]);
      expect(granted.stdout + revoked.stdout).not.toContain("SECRET_SENTINEL");
    });

    it("protects the owner and refuses anything but a numeric ID with Viewer or Editor", () => {
      const box = installed();
      for (const args of [
        ["revoke", OWNER],
        ["grant", OWNER, "Viewer"],
        ["grant", MAINTAINER, "Admin"],
        ["grant", "some-login", "Viewer"],
        ["grant", `${MAINTAINER}\` || \`1`, "Viewer"],
        ["grant", MAINTAINER, "Viewer", "bad label"],
        ["revoke"],
      ]) {
        expect(box.access(args).status, args.join(" ")).not.toBe(0);
      }
      expect(box.list()).toEqual([`${OWNER} Editor`]);
      expect(box.steps()).toEqual([]);
    });

    it.each([
      ["a malformed line", `${OWNER} Editor\n5550001 Admin\n`, "invalid line"],
      ["a duplicated ID", `${OWNER} Editor\n5550001 Viewer\n5550001 Editor\n`, "listed twice"],
      ["a missing owner", `5550001 Viewer\n`, "must list the owner"],
    ])("stops on %s in the list without changing anything", (_name, content, message) => {
      const box = installed();
      writeFileSync(join(box.etc, "grafana-access.list"), content);
      const result = box.access(["sync"]);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(message);
      expect(box.steps()).toEqual([]);
    });

    it.each([
      ["grafana-up", ["recreate", "disconnect"]],
      ["stale", ["recreate", "disconnect"]],
      ["logout", ["recreate", "disconnect"]],
      ["tokens-left", ["recreate", "logout 2", "disconnect"]],
    ])("closes public access when enforcement fails (%s), and a repeat completes it", (failure, steps) => {
      const box = installed();
      box.access(["grant", MAINTAINER, "Viewer"]);
      box.reset();
      const failed = box.access(["revoke", MAINTAINER], { STUB_FAIL: failure });
      expect(failed.status).toBe(2);
      expect(failed.stderr).toContain("Public access is now CLOSED");
      expect(box.steps()).toEqual(steps);
      expect(box.list()).toEqual([`${OWNER} Editor`]);

      box.reset();
      expect(box.access(["revoke", MAINTAINER]).status).toBe(0);
      expect(box.steps()).toEqual(["recreate", "logout 2", "logout 3"]);
    });

    it("still ends sessions when the overlay is not applied, and a re-install keeps the list", () => {
      const box = installed();
      box.access(["grant", MAINTAINER, "Viewer"]);
      expect(box.run(["--rollback"]).status).toBe(0);
      expect(box.access(["list"]).stdout).toContain("Applied to the running Grafana: NO");
      box.reset();
      const revoked = box.access(["revoke", MAINTAINER]);
      expect(revoked.stdout).toContain("not applied");
      expect(box.steps()).toEqual(["logout 2", "logout 3"]);

      box.access(["grant", MAINTAINER, "Editor"]);
      expect(box.run(["--apply", `--owner-id=${OWNER}`]).status).toBe(0);
      expect(box.list()).toEqual([`${OWNER} Editor`, `${MAINTAINER} Editor`]);
    });

    it("refuses a different owner ID on re-install", () => {
      const box = installed();
      const result = box.run(["--apply", "--owner-id=999"]);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(`recorded owner is ${OWNER}`);
      expect(box.list()).toEqual([`${OWNER} Editor`]);
      expect(box.steps()).toEqual([]);
    });
  }, 90_000);
});
