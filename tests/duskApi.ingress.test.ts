import { ChildProcess, execFileSync, spawn } from "node:child_process";
import { createHash, createHmac } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync, chmodSync } from "node:fs";
import http from "node:http";
import { AddressInfo, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { runInNewContext } from "node:vm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { Commands } from "../src/Commands";
import { createDuskApiServer, type DuskApiDependencies } from "../src/services/api/DuskApiServer";
import { FwaLayoutService } from "../src/services/FwaLayoutService";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { runChecks, scanForLeaks, reviewReport, fetchAllLayouts } = require("../scripts/dusk-api-external-check.js");

const ROOT = process.cwd();
const read = (path: string) => readFileSync(join(ROOT, path), "utf8");
const KEY = "synthetic-ingress-key-0123456789abcdef";
const BLACKLIST_KEY = "B".repeat(43);
const NOW = new Date("2026-12-11T00:00:00.000Z");
const ID = "123456789012345678";
const caddyBin = process.env.CADDY_BIN || findOnPath("caddy");
const rosterPrisma = vi.hoisted(() => ({
  roster: { findFirst: vi.fn() },
  rosterGroup: { findMany: vi.fn() },
  rosterSignup: { count: vi.fn(), findMany: vi.fn(), groupBy: vi.fn() },
}));
vi.mock("../src/prisma", () => ({ prisma: rosterPrisma }));

/** Purpose: locate an optional executable without failing when it is absent. */
function findOnPath(name: string): string | null {
  try {
    return execFileSync("which", [name], { encoding: "utf8" }).trim() || null;
  } catch {
    return null;
  }
}

/** Purpose: reserve a free loopback port for a child process. */
function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const probe = createServer().listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => resolve(port));
    });
  });
}

describe("ingress configuration contract", () => {
  const caddyfile = read("ops/ingress/Caddyfile");
  const compose = read("ops/ingress/docker-compose.yml");

  it("forwards exactly the allowlisted read-only routes and answers everything else itself", () => {
    expect(caddyfile).toContain(
      "@routes path_regexp ^/api/v1/(commands|fwa/layouts|members/me|clans|rosters|changelog)$",
    );
    expect(caddyfile).toContain(
      "@api path_regexp ^/api/v1/(commands|fwa/layouts|members/me|clans|rosters|changelog|fwa/weight-health|fwa/blacklist-clans|clans/[A-Za-z0-9]+/members|rosters/[A-Za-z0-9_-]+|cwl/clans/[A-Za-z0-9]+/(rotation|round|participants))$",
    );
    expect(caddyfile).toContain("@blacklistRegistry path /api/v1/fwa/blacklist-clans");
    expect(caddyfile).toContain("vars @blacklistRegistry route_label blacklist_clans");
    expect(caddyfile.match(/reverse_proxy/g)).toHaveLength(2);
    // The second proxy is the war archive: off by default and for application credentials only.
    expect(caddyfile).toContain('expression `"{$DUSK_API_ARCHIVE_INGRESS:off}" == "on"`');
    expect(compose).toContain("DUSK_API_ARCHIVE_INGRESS: ${DUSK_API_ARCHIVE_INGRESS:-off}");
    expect(caddyfile).toMatch(/handle \{\s+error "not found" 404/);
    expect(caddyfile).not.toMatch(/healthz|metrics|8080|2019:|5432/);
    expect(caddyfile).toContain("admin off");
    expect(caddyfile).toContain("@notGet not method GET");
  });

  it("drops the whole request object from both the access log and the default (error) logger", () => {
    expect(caddyfile.match(/^\s+request delete$/gm)).toHaveLength(2);
    expect(caddyfile).toContain("log_append route {http.vars.route_label}");
    // Paths carrying a tag or ID are labeled with a constant, never with a captured value.
    expect(caddyfile).toContain("vars @clanMembers route_label clan_members");
    expect(caddyfile).toContain("vars @rosterDetail route_label roster_detail");
    expect(caddyfile).toContain("vars @weightHealth route_label fwa_weight_health");
    // The only capture is one of three fixed words.
    expect(caddyfile).toContain("vars @cwlClan route_label cwl_{http.regexp.cwlClan.1}");
    expect(caddyfile).not.toMatch(/request>/);
  });

  it("publishes only 80 and 443 and never the raw API, health or database ports", () => {
    const published = [...compose.matchAll(/^\s+- "(\d+):(\d+)"$/gm)].map((m) => `${m[1]}:${m[2]}`);
    expect(published.sort()).toEqual(["443:443", "80:80"]);
    expect(compose).not.toMatch(/^\s+- "[^"]*(8080|8081|8085|5432|9428)[^"]*"/m);
    expect(compose).not.toMatch(/network_mode:\s*host|privileged|docker\.sock/);
  });

  it("pins the image and bounds resources and privileges", () => {
    expect(compose).toMatch(/image: .+@sha256:[0-9a-f]{64}/);
    for (const setting of ["read_only: true", "no-new-privileges:true", "cap_drop:", "mem_limit:", "cpus:", "pids_limit:", "max-size: 10m"]) {
      expect(compose).toContain(setting);
    }
  });

  it("joins the existing production network and reaches the app by its deployed name and default port", () => {
    const deploy = read("ops/deploy/deploy-prod.sh");
    const network = /PROD_NETWORK="\$\{PROD_NETWORK:-([^}]+)\}"/.exec(deploy)?.[1];
    const container = /NORMAL_CONTAINER="\$\{NORMAL_CONTAINER:-([^}]+)\}"/.exec(deploy)?.[1];
    expect(network).toBeTruthy();
    expect(compose).toContain(`name: ${network}`);
    expect(compose).toContain("external: true");
    expect(compose).toContain(`DUSK_API_UPSTREAM: ${container}:8081`);
    // The API's own default port, so no DUSK_API_PORT override is needed in the runtime file.
    expect(read("src/services/api/DuskApiServer.ts")).toContain(": 8081;");
  });

  it("keeps the immutable runtime's single published port unchanged", () => {
    const lifecycle = read("scripts/immutable_runtime_lifecycle.py");
    expect(lifecycle.match(/"--publish"/g)).toHaveLength(1);
    expect(lifecycle).toContain('"--publish", f"127.0.0.1:{self.config.host_port}:8080"');
  });
});

describe("interactive API documentation contract", () => {
  const caddyfile = read("ops/ingress/Caddyfile");
  const compose = read("ops/ingress/docker-compose.yml");
  const docsDir = join(ROOT, "ops/ingress/docs");
  const sha = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");

  it("serves exactly five fixed GET-only URLs, matched case-sensitively, from read-only files", () => {
    expect(caddyfile).toContain(
      "@docs path_regexp docs ^/docs(/openapi\\.json|/init\\.js|/assets/(swagger-ui\\.css|swagger-ui-bundle\\.js))?$",
    );
    expect(caddyfile).toContain("@docsNotGet not method GET");
    expect(caddyfile.match(/file_server/g)).toHaveLength(3);
    expect(caddyfile).not.toMatch(/browse|file_server\s+\{|root \* \/(?!srv)/);
    // The API route allow-list, including the separately approved public changelog, is untouched by documentation routes.
    expect(caddyfile).toContain("@routes path_regexp ^/api/v1/(commands|fwa/layouts|members/me|clans|rosters|changelog)$");
    expect(caddyfile.match(/reverse_proxy/g)).toHaveLength(2);
  });

  it("restricts the page to its own origin: no third-party host, eval or framing", () => {
    const csp = /Content-Security-Policy "([^"]+)"/.exec(caddyfile)?.[1] ?? "";
    expect(csp).toContain("default-src 'none'");
    for (const directive of ["script-src 'self'", "connect-src 'self'", "frame-ancestors 'none'", "base-uri 'none'", "form-action 'none'"]) {
      expect(csp).toContain(directive);
    }
    expect(csp).not.toMatch(/unsafe-eval|https?:|\*/);
    expect(csp.match(/script-src [^;]+/)?.[0]).not.toContain("unsafe-inline");
  });

  it("uses the repository's single OpenAPI file by read-only mount and keeps no copy of it", () => {
    expect(compose).toContain("- ../../docs/api/openapi.json:/srv/spec/openapi.json:ro");
    expect(compose).toContain("- ./docs:/srv/docs:ro");
    const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)) : [join(dir, e.name)]));
    expect(files(docsDir).filter((file) => /openapi/i.test(file))).toEqual([]);
    expect(compose).not.toMatch(/docker\.sock|^\s+- "(?!80:80|443:443)\d+:\d+"/m);
  });

  it("pins every served file by SHA-256, including the vendored Swagger UI release", () => {
    const listed = read("ops/ingress/docs/SHA256SUMS").trim().split("\n").map((line) => line.split(/\s+/) as [string, string]);
    expect(listed.map(([, file]) => file).sort()).toEqual(["assets/swagger-ui-bundle.js", "assets/swagger-ui.css", "index.html", "init.js"]);
    for (const [hash, file] of listed) expect(sha(join(docsDir, file)), file).toBe(hash);
    expect(read("ops/ingress/docs/assets/README.md")).toContain("swagger-ui-dist@5.36.0");
    expect(read("ops/ingress/docs/assets/LICENSE")).toContain("Apache License");
  });

  it("starts Swagger UI without persistence, third-party requests or storage access", () => {
    const init = read("ops/ingress/docs/init.js");
    const html = read("ops/ingress/docs/index.html");
    expect(init).toContain("persistAuthorization: false");
    expect(init).toContain("validatorUrl: null");
    expect(init).toContain("request.credentials = \"omit\"");
    expect(init).not.toMatch(/localStorage|sessionStorage|document\.cookie|indexedDB|https?:\/\//);
    expect(html).not.toMatch(/https?:\/\/|<script>|onload=|style=/);
    expect(html.match(/(?:src|href)="([^"]+)"/g)?.every((attribute) => /="\/docs\//.test(attribute))).toBe(true);
    // Only the bundled Swagger UI release's own text mentions other hosts; the bundle makes none by default.
    expect(relative(ROOT, docsDir).replace(/\\/g, "/")).toBe("ops/ingress/docs");
  });

  it("documents member context without exposing a browser credential prompt or Try it out", async () => {
    const spec = JSON.parse(read("docs/api/openapi.json"));
    const swagger = vi.fn();
    runInNewContext(read("ops/ingress/docs/init.js"), {
      document: { getElementById: () => ({ textContent: "" }) },
      window: { SwaggerUIBundle: Object.assign(swagger, { presets: { apis: {} } }), location: { origin: "https://site.invalid" } },
      fetch: async () => ({ ok: true, json: async () => spec }),
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(swagger).toHaveBeenCalledTimes(1);
    const settings = swagger.mock.calls[0][0];
    expect(settings.spec.paths["/api/v1/members/me"].get.summary).toContain("linked accounts");
    expect(Object.keys(settings.spec.components.securitySchemes)).toEqual(["serviceKey"]);
    const allow = settings.plugins[0]().statePlugins.spec.wrapSelectors.allowTryItOutFor(() => true);
    for (const path of [
      "/api/v1/clans/{tag}/members", "/api/v1/rosters", "/api/v1/rosters/{id}",
      "/api/v1/cwl/clans/{tag}/rotation", "/api/v1/cwl/clans/{tag}/round", "/api/v1/cwl/clans/{tag}/participants",
      "/api/v1/fwa/weight-health",
      "/api/v1/fwa/blacklist-clans",
      "/api/v1/fwa/wars",
      "/api/v1/fwa/wars/{warId}/roster",
    ]) {
      expect(settings.spec.paths[path].get.security).toEqual([]);
      expect(allow(path, "get")).toBe(false);
    }
    expect(allow("/api/v1/clans", "get")).toBe(true);
    expect(allow("/api/v1/members/me", "get")).toBe(false);
    expect(allow("/api/v1/commands", "get")).toBe(true);
    expect(allow("/api/v1/fwa/layouts", "get")).toBe(true);
    expect(allow("/api/v1/fwa/weight-health", "get")).toBe(false);
    expect(allow("/api/v1/fwa/blacklist-clans", "get")).toBe(false);
    expect(settings.spec.components.securitySchemes).not.toHaveProperty("blacklistRegistryKey");
  });
});

describe("dusk-api-keys.sh", () => {
  const script = join(ROOT, "ops/ingress/dusk-api-keys.sh");
  const dir = mkdtempSync(join(tmpdir(), "dusk-keys-"));
  let counter = 0;

  /** Purpose: create a private runtime file with the given contents. */
  function envFile(contents: string, mode = 0o600): string {
    const path = join(dir, `runtime-${(counter += 1)}.env`);
    writeFileSync(path, contents);
    chmodSync(path, mode);
    return path;
  }

  /** Purpose: run the script, returning status and both streams. */
  function run(args: string[]) {
    try {
      const stdout = execFileSync("bash", [script, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
      return { status: 0, stdout, stderr: "" };
    } catch (error) {
      const failure = error as { status: number; stdout: string; stderr: string };
      return { status: failure.status, stdout: failure.stdout, stderr: failure.stderr };
    }
  }

  it("generates a strong key, prints it once and keeps every other line intact", () => {
    const original = "TOKEN=abc=def\n# comment\nDUSK_API_ENABLED=true\nDATABASE_URL=postgres://u:p@h/db?x=1";
    const file = envFile(original);
    const result = run([file, "generate"]);
    expect(result.status).toBe(0);
    const key = result.stdout.trim();
    expect(key).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const updated = readFileSync(file, "utf8");
    expect(updated).toBe(`${original}\nDUSK_API_KEYS=${key}\n`);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(result.stderr).not.toContain(key);
    expect(run([file, "status"]).stdout).not.toContain(key);
  });

  it("rotates: add a second key, revoke the first by fingerprint, keep the rest of the file", () => {
    const file = envFile("A=1\nDUSK_API_KEYS=\nB=2\n");
    const first = run([file, "generate"]).stdout.trim();
    const second = run([file, "generate"]).stdout.trim();
    expect(first).not.toBe(second);
    expect(readFileSync(file, "utf8")).toBe(`A=1\nDUSK_API_KEYS=${first},${second}\nB=2\n`);
    const fingerprint = /fingerprint=([0-9a-f]{8})/.exec(run([file, "status"]).stdout)?.[1] as string;
    const revoked = run([file, "revoke", fingerprint]);
    expect(revoked.status).toBe(0);
    expect(readFileSync(file, "utf8")).toBe(`A=1\nDUSK_API_KEYS=${second}\nB=2\n`);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it("refuses to revoke the last key unless explicitly allowed, and an unknown fingerprint", () => {
    const file = envFile("");
    const only = run([file, "generate"]).stdout.trim();
    const fingerprint = /fingerprint=([0-9a-f]{8})/.exec(run([file, "status"]).stdout)?.[1] as string;
    expect(run([file, "revoke", fingerprint]).status).not.toBe(0);
    expect(run([file, "revoke", "00000000"]).status).not.toBe(0);
    expect(readFileSync(file, "utf8")).toContain(only);
    expect(run([file, "revoke", fingerprint, "--allow-empty"]).status).toBe(0);
    expect(readFileSync(file, "utf8")).toContain("DUSK_API_KEYS=\n");
  });

  it("never places a key in the arguments of any process it starts", () => {
    const shims = mkdtempSync(join(tmpdir(), "dusk-shims-"));
    const argvLog = join(shims, "argv.log");
    const tools = ["awk", "sed", "grep", "cat", "tail", "tr", "cut", "openssl", "sha256sum", "mktemp", "chmod", "mv", "rm", "stat", "env"];
    for (const tool of tools) {
      const real = execFileSync("bash", ["-c", `command -v ${tool}`], { encoding: "utf8" }).trim();
      const shim = join(shims, tool);
      writeFileSync(shim, `#!/bin/bash\nprintf '%s\\n' "${tool} $*" >> '${argvLog}'\nexec ${real} "$@"\n`);
      chmodSync(shim, 0o755);
    }
    const file = envFile("A=1\n");
    const runShimmed = (args: string[]) => execFileSync("bash", [script, ...args], { encoding: "utf8", env: { PATH: `${shims}:${process.env.PATH}`, HOME: tmpdir() }, stdio: ["ignore", "pipe", "pipe"] });
    const first = runShimmed([file, "generate"]).trim();
    const second = runShimmed([file, "generate"]).trim();
    const fingerprint = /fingerprint=([0-9a-f]{8})/.exec(run([file, "status"]).stdout)?.[1] as string;
    runShimmed([file, "revoke", fingerprint]);
    runShimmed([file, "status"]);
    const logged = readFileSync(argvLog, "utf8");
    expect(logged.length).toBeGreaterThan(0);
    for (const key of [first, second]) expect(logged).not.toContain(key);
    expect(logged).not.toContain("DUSK_API_KEYS=" + first.slice(0, 10));
    expect(readFileSync(file, "utf8")).toContain(second);
  });

  it("refuses to modify a file holding duplicate or malformed keys, and says so in status", () => {
    const good = "g".repeat(43);
    const duplicate = envFile(`A=1\nDUSK_API_KEYS=${good},${good}\n`);
    const short = envFile("A=1\nDUSK_API_KEYS=tooshort\n");
    const empty = envFile(`A=1\nDUSK_API_KEYS=${good},,${good}x\n`);
    for (const file of [duplicate, short, empty]) {
      const before = readFileSync(file, "utf8");
      expect(run([file, "generate"]).status).not.toBe(0);
      expect(readFileSync(file, "utf8")).toBe(before);
      expect(run([file, "status"]).stdout).toContain("WARNING");
    }
  });

  it("keeps unrelated lines and a missing final newline intact when replacing the key line", () => {
    const file = envFile("A=1\nDUSK_API_KEYS=\nB=two words # keep\nC=");
    const key = run([file, "generate"]).stdout.trim();
    expect(readFileSync(file, "utf8")).toBe(`A=1\nDUSK_API_KEYS=${key}\nB=two words # keep\nC=\n`);
  });

  it("stops at four keys", () => {
    const file = envFile("");
    for (let i = 0; i < 4; i += 1) expect(run([file, "generate"]).status).toBe(0);
    const fifth = run([file, "generate"]);
    expect(fifth.status).not.toBe(0);
    expect(fifth.stdout).toBe("");
  });

  it("refuses a file the immutable runtime would also refuse or that is ambiguous", () => {
    expect(run([envFile("A=1\n", 0o644), "status"]).stderr).toContain("chmod 600");
    expect(run([join(dir, "missing.env"), "status"]).status).not.toBe(0);
    expect(run([envFile("DUSK_API_KEYS=a\nDUSK_API_KEYS=b\n"), "generate"]).stderr).toContain("appears 2 times");
    expect(run([envFile("A=1\n"), "bogus"]).status).not.toBe(0);
  });
});

describe("external check script", () => {
  it("accepts clean layouts and commands", () => {
    expect(
      scanForLeaks("layouts", {
        layouts: [
          {
            townhall: 18,
            type: "ICE",
            title: "TH18 - ICE",
            description: "Anti-3 base",
            link: "https://link.clashofclans.com/en?action=OpenLayout&id=TH18%3AWB%3Aabc",
            imageUrl: "https://i.imgur.com/a.png",
            freshness: { status: "unknown", timestamp: null, basis: null },
          },
        ],
      }),
    ).toEqual([]);
    expect(scanForLeaks("commands", { categories: [{ name: "FWA", commands: [{ usage: "/x tag:#PYLQ0289 <type:text>" }] }] })).toEqual([]);
  });

  it.each([
    ["snowflake in a field name or value", { layouts: [{ title: `by ${ID}` }] }],
    ["Discord host", { layouts: [{ description: "see discord.gg/x" }] }],
    ["email", { layouts: [{ description: "mail me@example.com" }] }],
    ["mention", { layouts: [{ description: "ping <@123>" }] }],
    ["handle", { layouts: [{ description: "thanks @someone" }] }],
    ["player tag", { layouts: [{ description: "from #2PP0LCY" }] }],
    ["URL in text", { layouts: [{ description: "https://example.com/a" }] }],
    ["extra field", { layouts: [{ postedByDiscordUserId: "x" }] }],
    ["non-canonical link", { layouts: [{ link: "https://link.clashofclans.com/en?action=OpenLayout&id=TH18%3AWB%3Aabc&u=1" }] }],
    ["image with query", { layouts: [{ imageUrl: "https://example.com/a.png?token=1" }] }],
    ["Discord image", { layouts: [{ imageUrl: "https://cdn.discordapp.com/a.png" }] }],
  ])("flags a leak: %s", (_name, body) => {
    expect(scanForLeaks("layouts", body).length).toBeGreaterThan(0);
  });

  it("flags identifiers in the commands response", () => {
    expect(scanForLeaks("commands", { categories: [{ description: "guild 918273645091827364" }] }).length).toBeGreaterThan(0);
    // Dummy IDs in help examples are not identifiers.
    expect(scanForLeaks("commands", { categories: [{ description: `x ${ID} 111111111111111111 234567890123456789` }] })).toEqual([]);
  });
});

/** Purpose: stored layout rows whose member-authored fields try every disclosure path. */
function hostileRows() {
  const link = (tail: string) => `https://link.clashofclans.com/en?action=OpenLayout&id=TH18%3AWB%3A${tail}`;
  const record = (n: number, extra: Record<string, unknown>) => ({
    Townhall: 18,
    Type: ["ICE", "RISINGDAWN", "ICE"][n],
    LayoutLink: link("LEGACY"),
    ImageUrl: `https://cdn.discordapp.com/attachments/${ID}/${ID}/legacy.png`,
    LastUpdated: NOW,
    layoutId: "private-row",
    layoutRecord: {
      id: "private-record",
      layoutLink: link("SAFE" + n) + `&discordUserId=${ID}`,
      title: `Base by <@${ID}> #2PP0LCY`,
      description: `Contact @someone or me@example.com, discord.gg/invite, https://example.com/x?t=1 ${ID}`,
      imageUrl: `https://cdn.discordapp.com/attachments/${ID}/${ID}/a.png`,
      postedByDiscordUserId: ID,
      discordGuildId: ID,
      discordChannelId: ID,
      discordMessageId: ID,
      submittedAt: new Date("2026-12-01T00:00:00.000Z"),
      lastConfirmedAt: null,
      lastConfirmedByDiscordUserId: ID,
      createdAt: NOW,
      updatedAt: NOW,
      ...extra,
    },
  });
  return [record(0, {}), record(1, { imageUrl: "https://i.imgur.com/ok.png?sig=secret" }), record(2, { description: "<img src=x onerror=alert(1)>Plain note" })];
}

describe("real API with hostile stored data, checked through the external script", () => {
  const servers: http.Server[] = [];
  const persistent: http.Server[] = [];
  /** Requests that reached the real API handler. */
  let upstreamHits = 0;
  afterEach(async () => {
    await Promise.all(servers.splice(0).map((s) => new Promise<void>((r) => { s.closeAllConnections(); s.close(() => r()); })));
  });

  /** Purpose: serve the real API handler over the same stored-row shapes the database returns. */
  async function serveApi(options: {
    persistent?: boolean;
    rows?: ReturnType<typeof hostileRows>;
    memberContext?: DuskApiDependencies["memberContext"];
    blacklistRegistryKey?: string;
    publicChangelogReader?: DuskApiDependencies["publicChangelogReader"];
  } = {}) {
    const rows = options.rows ?? hostileRows();
    type Where = { Townhall?: number; Type?: string };
    const matching = (where: Where = {}) => rows.filter((row) => (where.Townhall === undefined || row.Townhall === where.Townhall) && (where.Type === undefined || row.Type === where.Type));
    const db = {
      fwaLayouts: {
        findMany: vi.fn(async (args: { take: number; where?: Where }) => matching(args.where).slice(0, args.take)),
        count: vi.fn(async (args: { where?: Where }) => matching(args.where).length),
      },
    };
    const service = new FwaLayoutService({ db: db as never });
    const server = createDuskApiServer({
      keys: [KEY], commands: Commands, layoutsReader: service, memberContext: options.memberContext,
      blacklistRegistryKey: options.blacklistRegistryKey,
      blacklistRegistryReader: { listSnapshotRows: async () => [] },
      publicChangelogReader: options.publicChangelogReader,
      now: () => NOW, recordRequest: () => { upstreamHits += 1; },
    });
    (options.persistent ? persistent : servers).push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return (server.address() as AddressInfo).port;
  }

  it("passes every external acceptance check and publishes no private value", async () => {
    const port = await serveApi();
    const results = await runChecks({ baseUrl: `http://127.0.0.1:${port}/api/v1`, key: KEY, allowInsecure: true });
    expect(results.filter((r: { ok: boolean }) => !r.ok)).toEqual([]);
    const body = await new Promise<string>((resolve) =>
      http.get({ port, path: "/api/v1/fwa/layouts", headers: { Authorization: `Bearer ${KEY}` } }, (res) => {
        let text = "";
        res.on("data", (c) => (text += c));
        res.on("end", () => resolve(text));
      }),
    );
    expect(body).not.toMatch(/\d{15,}|discord|@|private|2PP0LCY|secret|token|<img/i);
    expect(body).toContain("Plain note");
  });

  it("prints every published layout and the image hosts for the owner's private review", async () => {
    const port = await serveApi();
    const lines: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((line: string) => void lines.push(String(line)));
    try {
      expect(await reviewReport(`http://127.0.0.1:${port}/api/v1`, KEY, { allowInsecure: true })).toBe(0);
    } finally {
      spy.mockRestore();
    }
    const text = lines.join("\n");
    expect(text).toContain("Plain note");
    expect(text).toContain("Image hosts");
    expect(text).not.toContain(KEY);
  });

  it("fails the check when no key is supplied, without printing anything secret", async () => {
    const port = await serveApi();
    const results = await runChecks({ baseUrl: `http://127.0.0.1:${port}/api/v1`, key: null, allowInsecure: true });
    expect(results.some((r: { ok: boolean; name: string }) => !r.ok && r.name.includes("DUSK_API_KEY"))).toBe(true);
  });

  /** Purpose: plain, safe rows spread over town halls, to exercise the 100-row page limit. */
  function manyRows(perTownhall: Record<number, number>, leakyDescription?: string) {
    const template = hostileRows()[2];
    const rows: ReturnType<typeof hostileRows> = [];
    for (const [townhall, count] of Object.entries(perTownhall)) {
      for (let n = 0; n < count; n += 1) {
        rows.push({ ...template, Townhall: Number(townhall), Type: "ICE", layoutRecord: { ...template.layoutRecord, layoutLink: `https://link.clashofclans.com/en?action=OpenLayout&id=TH${townhall}%3AWB%3AS${townhall}N${n}`, title: `Base ${townhall}-${n}`, description: "Plain note", imageUrl: null } });
      }
    }
    if (leakyDescription) rows[rows.length - 1] = { ...rows[rows.length - 1], layoutRecord: { ...rows[rows.length - 1].layoutRecord, description: leakyDescription } };
    return rows;
  }

  it("scans and reviews every layout when the endpoint truncates, by partitioning on town hall", async () => {
    const port = await serveApi({ rows: manyRows({ 17: 70, 18: 70 }) });
    const base = `http://127.0.0.1:${port}/api/v1`;
    const all = await fetchAllLayouts(base, KEY, { allowInsecure: true });
    expect(all.error).toBeUndefined();
    expect(all.layouts).toHaveLength(140);
    expect(all.first.meta.truncated).toBe(true);
    const results = await runChecks({ baseUrl: base, key: KEY, allowInsecure: true });
    const privacy = results.find((r: { name: string }) => r.name.startsWith("layouts presentation privacy"));
    expect(privacy.name).toContain("140 of 140");
    expect(privacy.ok).toBe(true);
    const lines: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((line: string) => void lines.push(String(line)));
    try {
      expect(await reviewReport(base, KEY, { allowInsecure: true })).toBe(0);
    } finally {
      spy.mockRestore();
    }
    expect(lines.join("\n")).toContain("ALL 140 of 140 published layouts shown");
  });

  it("finds a leak in a record the first 100-row page does not contain", async () => {
    const clean = (townhall: number, n: number) => ({ townhall, type: "ICE", title: `Base ${n}`, description: null, link: null, imageUrl: null, freshness: { status: "unknown", timestamp: null, basis: null } });
    const stub = http.createServer((req, res) => {
      const url = new URL(req.url as string, "http://x");
      const townhall = url.searchParams.get("townhall");
      const rows = townhall === null ? Array.from({ length: 100 }, (_v, n) => clean(17, n)) : townhall === "17" ? Array.from({ length: 100 }, (_v, n) => clean(17, n)) : townhall === "18" ? [{ ...clean(18, 0), description: "ping me@example.com" }] : [];
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ apiVersion: "v1", layouts: rows, meta: { count: rows.length, total: townhall === null ? 101 : rows.length, truncated: townhall === null } }));
    });
    servers.push(stub);
    await new Promise<void>((resolve) => stub.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(stub.address() as AddressInfo).port}/api/v1`;
    const all = await fetchAllLayouts(base, KEY, { allowInsecure: true });
    expect(all.layouts).toHaveLength(101);
    expect(scanForLeaks("layouts", { layouts: all.layouts }).join()).toContain("email");
    // A partition that does not add up to the reported total is refused rather than trusted.
    const lying = http.createServer((req, res) => {
      const townhall = new URL(req.url as string, "http://x").searchParams.get("townhall");
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ apiVersion: "v1", layouts: townhall ? [] : Array.from({ length: 100 }, (_v, n) => clean(17, n)), meta: { count: townhall ? 0 : 100, total: 250, truncated: townhall === null } }));
    });
    servers.push(lying);
    await new Promise<void>((resolve) => lying.listen(0, "127.0.0.1", resolve));
    const mismatch = await fetchAllLayouts(`http://127.0.0.1:${(lying.address() as AddressInfo).port}/api/v1`, KEY, { allowInsecure: true });
    expect(mismatch.error).toContain("partitions returned 0 layouts but the API reports 250");
  });

  it("fails closed, with instructions, when one town hall alone exceeds a page", async () => {
    const port = await serveApi({ rows: manyRows({ 18: 130 }) });
    const base = `http://127.0.0.1:${port}/api/v1`;
    const all = await fetchAllLayouts(base, KEY, { allowInsecure: true });
    expect(all.layouts).toBeUndefined();
    expect(all.error).toContain("townhall 18 alone has more than");
    const lines: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((line: string) => void lines.push(String(line)));
    try {
      expect(await reviewReport(base, KEY, { allowInsecure: true })).toBe(1);
    } finally {
      spy.mockRestore();
    }
    expect(lines.join("\n")).toContain("review incomplete, do not share the key");
    const results = await runChecks({ baseUrl: base, key: KEY, allowInsecure: true });
    expect(results.find((r: { name: string }) => r.name.startsWith("layouts presentation privacy")).ok).toBe(false);
  });

  it("refuses a plain-http base URL unless the test-only switch is set", async () => {
    const results = await runChecks({ baseUrl: "http://127.0.0.1:1/api/v1", key: KEY, ports: [], ip: "127.0.0.1" });
    expect(results.some((r: { ok: boolean; name: string }) => !r.ok && r.name === "uses https")).toBe(true);
  });

  const live = caddyBin ? describe : describe.skip;
  live("through a real Caddy running the repository Caddyfile", () => {
    let caddy: ChildProcess | null = null;
    let front = 0;
    let apiPort = 0;
    const log: string[] = [];
    const memberConfig = { key: "m".repeat(43), signingSecret: "s".repeat(43), guildId: ID, roleIds: [] };

    /** Purpose: start Caddy with the production Caddyfile, pointed at a local stand-in site and upstream. */
    async function startCaddy(upstreamPort: number, extraEnv: NodeJS.ProcessEnv = {}): Promise<number> {
      const port = await freePort();
      caddy = spawn(caddyBin as string, ["run", "--config", join(ROOT, "ops/ingress/Caddyfile"), "--adapter", "caddyfile"], {
        cwd: tmpdir(),
        env: { PATH: process.env.PATH ?? "", HOME: tmpdir(), DUSK_API_SITE: `http://127.0.0.1:${port}`, DUSK_API_UPSTREAM: `127.0.0.1:${upstreamPort}`, DUSK_API_DOCS_DIR: join(ROOT, "ops/ingress/docs"), DUSK_API_SPEC_DIR: join(ROOT, "docs/api"), ...extraEnv },
        stdio: ["ignore", "pipe", "pipe"],
      });
      caddy.stdout?.on("data", (c) => log.push(String(c)));
      caddy.stderr?.on("data", (c) => log.push(String(c)));
      for (let i = 0; i < 100; i += 1) {
        if (await new Promise<boolean>((r) => { const s = require("node:net").connect(port, "127.0.0.1"); s.on("connect", () => { s.destroy(); r(true); }); s.on("error", () => r(false)); })) return port;
        await new Promise((r) => setTimeout(r, 100));
      }
      throw new Error(`caddy did not start: ${log.join("")}`);
    }

    /** Purpose: fetch raw bytes from the ingress, for hash comparison. */
    function ingressBytes(path: string) {
      return new Promise<{ status: number; body: Buffer }>((resolve, reject) => {
        http.get({ host: "127.0.0.1", port: front, path, agent: false }, (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk) => chunks.push(chunk));
          res.on("end", () => resolve({ status: res.statusCode as number, body: Buffer.concat(chunks) }));
        }).on("error", reject);
      });
    }

    /** Purpose: one raw request to the ingress. */
    function ingress(path: string, options: { method?: string; key?: string | null; body?: string; origin?: string } = {}) {
      return new Promise<{ status: number; headers: http.IncomingHttpHeaders; text: string }>((resolve, reject) => {
        const req = http.request(
          { host: "127.0.0.1", port: front, path, method: options.method ?? "GET", agent: false, headers: { ...(options.key === null ? {} : { Authorization: `Bearer ${options.key ?? KEY}` }), ...(options.origin ? { Origin: options.origin } : {}), ...(options.body ? { "Content-Length": String(Buffer.byteLength(options.body)) } : {}) } },
          (res) => {
            let text = "";
            res.on("data", (c) => (text += c));
            res.on("end", () => resolve({ status: res.statusCode as number, headers: res.headers, text }));
          },
        );
        req.on("error", reject);
        if (options.body) req.write(options.body);
        req.end();
      });
    }

    beforeAll(async () => {
      apiPort = await serveApi({
        persistent: true,
        blacklistRegistryKey: BLACKLIST_KEY,
        publicChangelogReader: async () => [{
          id: "public-note-1",
          title: "Published update",
          body: "Public release note body",
          productionSha: "a".repeat(40),
          publishedAt: NOW,
        }],
        memberContext: {
          config: memberConfig,
          readers: {
            client: { isReady: () => false, guilds: { cache: new Map() } } as never,
            listLinks: async () => ({ links: [], next: null }),
          },
          rosterRoleIds: ["100000000000000003"],
          cwlRoleIds: ["100000000000000003"],
          weightHealthRoleIds: ["100000000000000003"],
        },
      });
      front = await startCaddy(apiPort);
    }, 30_000);
    afterAll(() => {
      caddy?.kill("SIGTERM");
      for (const server of persistent.splice(0)) {
        server.closeAllConnections();
        server.close();
      }
    });

    it("passes the full external acceptance check end to end", async () => {
      const results = await runChecks({ baseUrl: `http://127.0.0.1:${front}/api/v1`, key: KEY, allowInsecure: true });
      expect(results.filter((r: { ok: boolean }) => !r.ok)).toEqual([]);
    });

    it("keeps the war archive closed until turned on, and then forwards application credentials only", async () => {
      const serviceKey = `dusk_sk_${"0".repeat(16)}_${"k".repeat(43)}`;
      const googleToken = "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiIxIn0.c2ln";
      const archiveKey = "A".repeat(43);
      const paths = ["/api/v1/fwa/wars", "/api/v1/fwa/wars/100/roster"];
      let before = upstreamHits;
      for (const path of paths) expect((await ingress(path, { key: serviceKey })).status).toBe(404);
      expect(upstreamHits).toBe(before);

      const running = caddy;
      const closed = front;
      try {
        front = await startCaddy(apiPort, { DUSK_API_ARCHIVE_INGRESS: "on" });
        before = upstreamHits;
        // This stand-in API accepts no applications, so reaching it shows as its 401.
        for (const path of paths) {
          for (const key of [serviceKey, googleToken]) expect((await ingress(path, { key })).status).toBe(401);
        }
        expect(upstreamHits).toBe(before + 4);
        for (const path of paths) {
          for (const key of [archiveKey, KEY, null]) expect((await ingress(path, { key })).status).toBe(404);
        }
        for (const path of ["/api/v1/fwa/wars/", "/api/v1/fwa/WARS", "/api/v1/fwa/wars/0/roster", "/api/v1/fwa/wars/100"]) {
          expect((await ingress(path, { key: serviceKey })).status).toBe(404);
        }
        expect((await ingress("/api/v1/fwa/wars", { key: serviceKey, method: "POST" })).status).toBe(405);
        expect(upstreamHits).toBe(before + 4);
        expect(log.join("")).not.toContain(serviceKey);
      } finally {
        if (caddy !== running) caddy?.kill("SIGTERM");
        caddy = running;
        front = closed;
      }
    }, 30_000);

    it("forwards the allowlisted routes, including the API's own authentication and validation", async () => {
      expect((await ingress("/api/v1/commands")).status).toBe(200);
      expect((await ingress("/api/v1/fwa/layouts?townhall=18&limit=1")).status).toBe(200);
      expect((await ingress("/api/v1/commands", { key: null })).status).toBe(401);
      expect((await ingress("/api/v1/commands", { key: "x".repeat(40) })).status).toBe(401);
      expect((await ingress("/api/v1/fwa/blacklist-clans")).status).toBe(401);
      expect((await ingress("/api/v1/fwa/blacklist-clans", { key: KEY })).status).toBe(401);
      await new Promise((resolve) => setTimeout(resolve, 300));
      log.length = 0;
      const registry = await ingress("/api/v1/fwa/blacklist-clans", { key: BLACKLIST_KEY });
      expect(registry.status).toBe(200);
      expect(JSON.parse(registry.text)).toMatchObject({ complete: true, clans: [] });
      expect(registry.headers["cache-control"]).toBe("no-store");
      await new Promise((resolve) => setTimeout(resolve, 300));
      const registryLogs = log.join("");
      expect(registryLogs).not.toContain(BLACKLIST_KEY);
      expect(registryLogs).not.toMatch(/Authorization|request_id=/i);
      const routeLabels = registryLogs.split("\n").filter((line) => line.includes("handled request")).map((line) => JSON.parse(line).route ?? null);
      expect(routeLabels.filter(Boolean)).toEqual(["blacklist_clans"]);
      expect((await ingress("/api/v1/fwa/blacklist-clans/", { key: BLACKLIST_KEY })).status).toBe(404);
      expect((await ingress("/api/v1/fwa/layouts?bogus=1")).status).toBe(400);
      const before = upstreamHits;
      const member = await ingress("/api/v1/members/me");
      expect(member.status).toBe(401);
      expect(member.headers["cache-control"]).toBe("no-store");
      expect(upstreamHits).toBe(before + 1);
    });

    it("forwards only the exact public changelog GET path and preserves its CORS and preflight behavior", async () => {
      await new Promise((resolve) => setTimeout(resolve, 300));
      log.length = 0;
      const before = upstreamHits;
      const publicReply = await ingress("/api/v1/changelog", { key: null, origin: "https://duskhq.xyz" });
      expect(publicReply.status).toBe(200);
      expect(publicReply.headers["access-control-allow-origin"]).toBe("https://duskhq.xyz");
      expect(publicReply.headers.vary).toContain("Origin");
      expect(JSON.parse(publicReply.text)).toEqual({ updates: [{
        id: "public-note-1",
        title: "Published update",
        body: "Public release note body",
        productionSha: "a".repeat(40),
        publishedAt: NOW.toISOString(),
      }] });
      expect(publicReply.text).not.toMatch(/draft|activationId|verificationEvidence/i);

      const otherOrigin = await ingress("/api/v1/changelog", { key: null, origin: "https://example.com" });
      expect(otherOrigin.status).toBe(200);
      expect(otherOrigin.headers["access-control-allow-origin"]).toBeUndefined();
      expect((await ingress("/api/v1/changelog?draft=true", { key: null })).status).toBe(400);
      await new Promise((resolve) => setTimeout(resolve, 300));
      const routeLabels = log.join("").split("\n").flatMap((line) => {
        try {
          const record = JSON.parse(line) as { msg?: string; route?: string };
          return record.msg === "handled request" ? [record.route ?? null] : [];
        } catch {
          return [];
        }
      });
      expect(routeLabels).toEqual(["changelog", "changelog", "changelog"]);
      for (const method of ["POST", "PUT", "DELETE", "PATCH", "OPTIONS"]) {
        const rejected = await ingress("/api/v1/changelog", { method, key: null });
        expect(rejected.status, method).toBe(405);
        expect(rejected.headers.allow, method).toBe("GET");
      }

      const forwarded = upstreamHits;
      // Caddy answers non-GET methods itself without forwarding them to the API.
      expect(forwarded).toBe(before + 3);
      for (const path of ["/api/v1/changelog/", "/api/v1/Changelog", "/api/v1/changelogx", "/api/v1/updates"]) {
        const reply = await ingress(path, { key: null });
        expect(reply.status, path).toBe(404);
        expect(JSON.parse(reply.text).error.code).toBe("not_found");
      }
      expect(upstreamHits).toBe(forwarded);
    });

    it("forwards the clan and roster routes and logs fixed route names, never a tag or roster ID", async () => {
      await new Promise((resolve) => setTimeout(resolve, 300));
      log.length = 0;
      const before = upstreamHits;
      // Each request stops before any database read: a bad filter, or no member credential.
      expect((await ingress("/api/v1/clans?type=SENT_TYPE")).status).toBe(400);
      for (const path of ["/api/v1/rosters", "/api/v1/rosters/SENTROSTERID", "/api/v1/clans/SENTCLANTAG/members"]) {
        const reply = await ingress(path);
        expect(reply.status, path).toBe(401);
        expect(reply.headers["cache-control"]).toBe("no-store");
      }
      expect(upstreamHits).toBe(before + 4);
      for (const path of ["/api/v1/rosters/", "/api/v1/clans/SENTCLANTAG", "/api/v1/clans/%23ABC/members", "/api/v1/rosters/a/b", "/api/v1/Rosters"]) {
        expect((await ingress(path)).status, path).toBe(404);
      }
      expect(upstreamHits).toBe(before + 4);
      await new Promise((r) => setTimeout(r, 300));
      const output = log.join("");
      expect(output).not.toMatch(/SENT/);
      const routes = output.split("\n").filter((line) => line.includes("handled request")).map((line) => JSON.parse(line).route ?? null);
      expect(routes.filter(Boolean)).toEqual(["clans", "rosters", "roster_detail", "clan_members"]);
      expect(routes.slice(4)).toEqual([null, null, null, null, null]);
    });

    it("forwards the separately allowlisted weight-health path with a fixed log label", async () => {
      log.length = 0;
      const before = upstreamHits;
      const reply = await ingress("/api/v1/fwa/weight-health?tag=SENTCLANTAG");
      expect(reply.status).toBe(401);
      expect(upstreamHits).toBe(before + 1);
      await new Promise((r) => setTimeout(r, 300));
      const output = log.join("");
      expect(output).not.toContain("SENTCLANTAG");
      const routes = output.split("\n").filter((line) => line.includes("handled request")).map((line) => JSON.parse(line).route ?? null);
      expect(routes.filter(Boolean)).toEqual(["fwa_weight_health"]);
    });

    it("forwards the CWL routes under fixed labels, never a clan tag", async () => {
      log.length = 0;
      const before = upstreamHits;
      for (const resource of ["rotation", "round", "participants"]) {
        const reply = await ingress(`/api/v1/cwl/clans/SENTCLANTAG/${resource}?day=SENTDAY`);
        expect(reply.status, resource).toBe(401);
        expect(reply.headers["cache-control"]).toBe("no-store");
      }
      expect(upstreamHits).toBe(before + 3);
      for (const path of ["/api/v1/cwl/clans/SENTCLANTAG", "/api/v1/cwl/clans/SENTCLANTAG/plan", "/api/v1/cwl/clans/SENTCLANTAG/round/", "/api/v1/CWL/clans/SENTCLANTAG/round"]) {
        expect((await ingress(path)).status, path).toBe(404);
      }
      expect(upstreamHits).toBe(before + 3);
      await new Promise((r) => setTimeout(r, 300));
      const output = log.join("");
      expect(output).not.toMatch(/SENT/);
      const routes = output.split("\n").filter((line) => line.includes("handled request")).map((line) => JSON.parse(line).route ?? null);
      expect(routes.filter(Boolean)).toEqual(["cwl_rotation", "cwl_round", "cwl_participants"]);
    });

    it("passes the signed member request through Caddy without caching or logging identity", async () => {
      const stamp = vi.spyOn(Date, "now").mockReturnValue(NOW.getTime());
      const { fetchOwnMemberContext } = require("../docs/api/examples/rising-dawn-member-context.cjs");
      vi.stubEnv("DUSK_API_URL", `http://127.0.0.1:${front}/api/v1`);
      vi.stubEnv("DUSK_MEMBER_API_KEY", memberConfig.key);
      vi.stubEnv("DUSK_MEMBER_API_SIGNING_SECRET", memberConfig.signingSecret);
      vi.stubEnv("DUSK_MEMBER_API_GUILD_ID", memberConfig.guildId);
      const subject = "100000000000000099";
      try {
        expect(await fetchOwnMemberContext({ id: subject })).toMatchObject({
          discord: { userId: subject, status: "unavailable", roles: [] },
          links: { status: "available", accounts: [] },
        });
      } finally {
        stamp.mockRestore();
        vi.unstubAllEnvs();
      }
      expect(log.join("")).not.toMatch(new RegExp(`Dusk-Identity|${subject}|${memberConfig.key}`, "i"));
    });

    it("serves an authorized roster detail through Caddy with no-store and a fixed route label", async () => {
      const rosterId = "synthetic-roster-2391";
      const memberId = "100000000000000099";
      const roleId = "100000000000000003";
      const signingSecret = "s".repeat(43);
      rosterPrisma.roster.findFirst.mockResolvedValue({
        id: rosterId, guildId: ID, rosterType: "FWA", rosterCategory: null,
        title: "Synthetic roster", clanTag: null, startsAt: null, endsAt: null,
        visitorSignupOpensAt: null, timezone: "UTC", displayTimezone: "UTC",
        maxMembers: null, maxAccountsPerUser: 1, minTownhall: null, maxTownhall: null,
        minimumWeight: null, requiredSignupRoleId: null, noRoleSignupLimit: 0,
        rosterRoleId: null, allowMultiSignup: false, sortBy: "name", displayColumns: [],
        importMembers: false, postButtonMode: "signup", lifecycleState: "ACTIVE",
        postedChannelId: null, postedMessageId: null, postedMessageUrl: null,
        postedAt: NOW, createdByDiscordUserId: memberId, updatedByDiscordUserId: memberId,
      });
      rosterPrisma.rosterGroup.findMany.mockResolvedValue([]);
      rosterPrisma.rosterSignup.count.mockResolvedValue(0);
      rosterPrisma.rosterSignup.findMany.mockResolvedValue([]);
      rosterPrisma.rosterSignup.groupBy.mockResolvedValue([]);
      const member = { id: memberId, pending: false, roles: { cache: new Map([[roleId, { id: roleId, name: "Member" }]]) } };
      const guild = { id: ID, available: true, members: { fetch: async () => member } };
      Object.assign(member, { guild });
      const apiPort = await serveApi({
        persistent: true,
        memberContext: {
          config: { key: "m".repeat(43), signingSecret, guildId: ID, roleIds: [] },
          readers: {
            client: { isReady: () => true, guilds: { cache: { get: (id: string) => id === ID ? guild : undefined } } } as never,
            listLinks: async () => ({ links: [], next: null }),
          },
          rosterRoleIds: [roleId],
        },
      });
      const previousCaddy = caddy;
      const previousFront = front;
      log.length = 0;
      const isolatedCaddy = await startCaddy(apiPort);
      front = isolatedCaddy;
      try {
        const now = Math.floor(NOW.getTime() / 1000);
        const marker = "synthetic-roster-log-marker";
        const unsigned = [
          { alg: "HS256", typ: "JWT" },
          { iss: "risingdawn-vercel", aud: "dusk-api", scope: "rosters:read:member", guild: ID, sub: memberId, iat: now, exp: now + 30, jti: "syntheticrosteringress" },
        ].map((part) => Buffer.from(JSON.stringify(part)).toString("base64url")).join(".");
        const token = `${unsigned}.${createHmac("sha256", signingSecret).update(unsigned).digest("base64url")}`;
        const logStart = log.length;
        const { status, headers, text } = await new Promise<{ status: number; headers: http.IncomingHttpHeaders; text: string }>((resolve, reject) => {
          http.get({
            host: "127.0.0.1", port: front, path: `/api/v1/rosters/${rosterId}`, agent: false,
            headers: { Authorization: `Bearer ${"m".repeat(43)}`, "Dusk-Identity": token, "X-Test-Marker": marker },
          }, (res) => {
            let body = "";
            res.on("data", (chunk) => (body += chunk));
            res.on("end", () => resolve({ status: res.statusCode as number, headers: res.headers, text: body }));
          }).on("error", reject);
        });
        expect(status, text).toBe(200);
        expect(headers["cache-control"]).toBe("no-store");
        expect(JSON.parse(text)).toMatchObject({ roster: { id: rosterId, type: "fwa", title: null } });
        let records: Array<{ msg?: string; status?: number; route?: string }> = [];
        let output = "";
        for (let attempt = 0; attempt < 40; attempt += 1) {
          output = log.slice(logStart).join("");
          records = output.split("\n").flatMap((line) => {
            try {
              return [JSON.parse(line) as { msg?: string; status?: number; route?: string }];
            } catch {
              return [];
            }
          });
          if (records.some((record) => record.msg === "handled request" && record.status === 200 && record.route === "roster_detail")) break;
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        const matchingRecords = records.filter((record) => record.msg === "handled request" && record.status === 200 && record.route === "roster_detail");
        expect(matchingRecords).toHaveLength(1);
        expect(output).not.toContain(marker);
        expect(output).not.toContain(rosterId);
      } finally {
        caddy?.kill("SIGTERM");
        caddy = previousCaddy;
        front = previousFront;
      }
    });

    it.each(["/healthz", "/metrics", "/api/v1", "/api/v1/", "/api/v1/commands/", "/API/V1/commands", "/api/v1/commands/../healthz", "/api/v1/commandsx", "/api/v2/commands", "/%2e%2e/healthz", "/api/v1/fwa"])(
      "answers %s itself with a 404 envelope and never asks the bot",
      async (path) => {
        const reply = await ingress(path);
        expect(reply.status).toBe(404);
        expect(JSON.parse(reply.text).error.code).toBe("not_found");
        expect(reply.headers.server).toBeUndefined();
      },
    );

    it("serves the documentation page, pinned assets and the unchanged OpenAPI file without contacting the bot", async () => {
      const upstreamBefore = upstreamHits;
      const page = await ingress("/docs", { key: null });
      expect(page.status).toBe(200);
      expect(page.headers["content-type"]).toContain("text/html");
      expect(page.headers["content-security-policy"]).toContain("connect-src 'self'");
      expect(page.headers["cache-control"]).toBe("no-store");
      expect(page.headers["x-frame-options"]).toBe("DENY");
      expect(page.headers.server).toBeUndefined();
      const spec = await ingress("/docs/openapi.json", { key: null });
      expect(spec.status).toBe(200);
      expect(spec.text).toBe(read("docs/api/openapi.json"));
      const hashes = new Map(read("ops/ingress/docs/SHA256SUMS").trim().split("\n").map((line) => line.split(/\s+/) as [string, string]).map(([hash, file]) => [file, hash]));
      for (const [url, file] of [["/docs/init.js", "init.js"], ["/docs/assets/swagger-ui.css", "assets/swagger-ui.css"], ["/docs/assets/swagger-ui-bundle.js", "assets/swagger-ui-bundle.js"]] as const) {
        const asset = await ingressBytes(url);
        expect(asset.status, url).toBe(200);
        expect(createHash("sha256").update(asset.body).digest("hex"), url).toBe(hashes.get(file));
      }
      expect(upstreamHits).toBe(upstreamBefore);
    });

    it.each([
      "/docs/", "/DOCS", "/Docs", "/docs/index.html", "/docs/SHA256SUMS", "/docs/assets", "/docs/assets/", "/docs/assets/init.js",
      "/docs/assets/README.md", "/docs/assets/LICENSE", "/docs/openapi.json/", "/docs/OPENAPI.json", "/docs/%2e%2e/healthz",
      "/docs/assets/../index.html", "/docs/openapi.json%00", "/docsx", "/docs/x",
    ])("answers %s with the 404 envelope, not a file", async (path) => {
      const reply = await ingress(path, { key: null });
      expect(reply.status).toBe(404);
      expect(JSON.parse(reply.text).error.code).toBe("not_found");
    });

    it.each(["POST", "PUT", "DELETE", "PATCH", "OPTIONS"])("rejects %s on the documentation with 405 and Allow: GET", async (method) => {
      for (const path of ["/docs", "/docs/openapi.json", "/docs/init.js"]) {
        const reply = await ingress(path, { method, key: null });
        expect(reply.status).toBe(405);
        expect(reply.headers.allow).toBe("GET");
      }
    });

    it("never logs documentation requests' targets, queries, headers or the token a visitor tries", async () => {
      log.length = 0;
      await ingress("/docs?SENT_QKEY=SENT_QVAL", { key: "SENT_AUTH" });
      await ingress("/docs/openapi.json?SENT_QKEY=SENT_QVAL", { key: "SENT_AUTH" });
      await ingress("/docs/SENT_PATH_x?SENT_QKEY=SENT_QVAL", { key: "SENT_AUTH" });
      await new Promise((resolve) => setTimeout(resolve, 300));
      const output = log.join("");
      for (const marker of MARKERS) expect(output).not.toContain(marker);
      expect(output).not.toMatch(/"request"|remote_ip|client_ip|"headers"|Authorization/);
      expect(output.split("\n").filter((line) => line.includes("handled request")).length).toBeGreaterThanOrEqual(3);
    });

    it("does not widen the API: documentation never reaches the bot and API routes behave as before", async () => {
      expect((await ingress("/api/v1/commands")).status).toBe(200);
      expect((await ingress("/api/v1/docs")).status).toBe(404);
      expect((await ingress("/api/v1/openapi.json")).status).toBe(404);
    });

    it.each(["POST", "PUT", "DELETE", "PATCH", "OPTIONS"])("rejects %s on a real route with 405 and Allow: GET", async (method) => {
      for (const path of ["/api/v1/commands", "/api/v1/fwa/weight-health"]) {
        const reply = await ingress(path, { method });
        expect(reply.status).toBe(405);
        expect(reply.headers.allow).toBe("GET");
      }
    });

    it("rejects a request body", async () => {
      expect((await ingress("/api/v1/commands", { method: "GET", body: "a".repeat(4000) })).status).toBe(413);
    });

    /** Purpose: markers an attacker controls: target, query, headers, host, method-less probes and credentials. */
    const MARKERS = ["SENT_PATH_x", "SENT_QKEY", "SENT_QVAL", "SENT_AUTH", "SENT_COOKIE", "SENT_HDR", "SENT_UA", "SENT_HOST", "SENT_BODY", "SENT_RAW"];

    /** Purpose: send hostile input over every failure path of one ingress. */
    async function attack(port: number): Promise<void> {
      const send = (path: string, options: http.RequestOptions & { body?: string } = {}) =>
        new Promise<void>((resolve) => {
          const { body, headers, ...rest } = options;
          const req = http.request({ host: "127.0.0.1", port, path, agent: false, method: "GET", ...rest, headers: { Authorization: "Bearer SENT_AUTH", Cookie: "SENT_COOKIE=1", "X-Probe": "SENT_HDR", "User-Agent": "SENT_UA", ...headers } }, (res) => { res.resume(); res.on("end", () => resolve()); });
          req.on("error", () => resolve());
          if (body) req.write(body);
          req.end();
        });
      await send("/api/v1/commands?SENT_QKEY=SENT_QVAL");
      await send("/api/v1/fwa/layouts?townhall=SENT_QVAL&SENT_QKEY=1");
      await send("/api/v1/commands/SENT_PATH_x?SENT_QKEY=SENT_QVAL");
      await send("/SENT_PATH_x");
      await send("/api/v1/commands?SENT_QKEY=SENT_QVAL", { method: "POST" });
      await send("/api/v1/commands?SENT_QKEY=SENT_QVAL", { method: "GET", body: "SENT_BODY".repeat(500), headers: { "Content-Length": String(9 * 500) } });
      await send("/api/v1/commands", { headers: { Host: "SENT_HOST.example" } });
      await new Promise<void>((resolve) => {
        const socket = require("node:net").connect(port, "127.0.0.1", () => {
          socket.write("GET /SENT_RAW?SENT_QKEY=SENT_QVAL HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer SENT_AUTH\r\nBad Header SENT_HDR\r\n\r\n");
          setTimeout(() => { socket.destroy(); resolve(); }, 300);
        });
        socket.on("error", () => resolve());
      });
      await new Promise((r) => setTimeout(r, 300));
    }

    it("never logs request targets, query values, headers, credentials or addresses, but keeps bounded telemetry", async () => {
      log.length = 0;
      expect((await ingress("/api/v1/commands")).status).toBe(200);
      expect((await ingress("/api/v1/fwa/layouts?townhall=18")).status).toBe(200);
      await attack(front);
      const output = log.join("");
      for (const marker of [...MARKERS, KEY, "townhall"]) expect(output).not.toContain(marker);
      expect(output).not.toMatch(/"request"|remote_ip|client_ip|"headers"|Authorization/);
      const lines = output.split("\n").filter((line) => line.includes("handled request")).map((line) => JSON.parse(line));
      expect(lines.length).toBeGreaterThanOrEqual(5);
      for (const line of lines) {
        expect(Object.keys(line).filter((key) => !["level", "ts", "logger", "msg", "bytes_read", "duration", "size", "status", "route", "uuid"].includes(key))).toEqual([]);
      }
      expect(lines.some((line) => line.status === 200 && line.route === "commands")).toBe(true);
      expect(lines.some((line) => line.status === 200 && line.route === "fwa/layouts")).toBe(true);
      expect(lines.every((line) => line.route === null || ["commands", "fwa/layouts"].includes(line.route))).toBe(true);
    });

    it("keeps the same guarantee in the error logger while the app is down", async () => {
      const stopped = await startCaddyFor(await freePort());
      const before = log.length;
      await attack(stopped.port);
      stopped.stop();
      const output = log.slice(before).join("");
      expect(output).toContain('"status":503');
      for (const marker of MARKERS) expect(output).not.toContain(marker);
      expect(output).not.toMatch(/"request"|remote_ip|client_ip|"headers"|Authorization/);
    }, 30_000);

    it("serves nothing and contacts no upstream for an unknown Host", async () => {
      const reply = await ingress("/api/v1/commands").then(() => new Promise<{ status: number; text: string }>((resolve, reject) => {
        http.get({ host: "127.0.0.1", port: front, path: "/api/v1/commands", agent: false, headers: { Host: "other.example", Authorization: `Bearer ${KEY}` } }, (res) => {
          let text = "";
          res.on("data", (c) => (text += c));
          res.on("end", () => resolve({ status: res.statusCode as number, text }));
        }).on("error", reject);
      }));
      expect(reply.text).toBe("");
    });

    it("answers with a clean 503 envelope when the app is down, then recovers", async () => {
      const unusedPort = await freePort();
      const stopped = await startCaddyFor(unusedPort);
      const reply = await stopped.get("/api/v1/commands");
      expect(reply.status).toBe(503);
      expect(JSON.parse(reply.text).error.code).toBe("data_unavailable");
      expect(reply.text).not.toMatch(/127\.0\.0\.1|dial|refused/);
      stopped.stop();
    }, 20_000);

    /** Purpose: a second ingress whose upstream is closed, to prove the outage response. */
    async function startCaddyFor(upstreamPort: number) {
      const previous = caddy;
      const port = await startCaddy(upstreamPort);
      const outage = caddy as ChildProcess | null;
      caddy = previous;
      return {
        port,
        get: (path: string) =>
          new Promise<{ status: number; text: string }>((resolve, reject) => {
            http.get({ host: "127.0.0.1", port, path, agent: false, headers: { Authorization: `Bearer ${KEY}` } }, (res) => {
              let text = "";
              res.on("data", (c) => (text += c));
              res.on("end", () => resolve({ status: res.statusCode as number, text }));
            }).on("error", reject);
          }),
        stop: () => outage?.kill("SIGTERM"),
      };
    }
  });

  it("documents why the live ingress group may be skipped", () => {
    // CI runners do not ship Caddy; the live group runs when `caddy` is on PATH or CADDY_BIN is set.
    expect(typeof caddyBin === "string" || caddyBin === null).toBe(true);
    expect(existsSync(join(ROOT, "ops/ingress/Caddyfile"))).toBe(true);
  });
});
