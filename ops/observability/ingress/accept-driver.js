// Disposable acceptance driver for accept-disposable.sh. Runs inside a throwaway container, which
// sits on the ingress "internet" network and the observability network, never on the edge network.
//   serve     stand-in identity provider (9000) and API upstream (8081)
//   seed      write identifiable records into VictoriaLogs through the production record mapper
//   test      outside client through Caddy, plus the tunnel view straight to Grafana
//   promoted, demoted, revoked
//             after access.sh grants Editor, lowers to Viewer and revokes a second account
//   outage    requests while Grafana is stopped (log redaction of proxy errors)
//   rollback  behavior after the overlays are removed
// No dependencies.
const http = require("node:http");
const https = require("node:https");
const fs = require("node:fs");
const assert = require("node:assert/strict");

const OWNER = 18295450;
const MAINTAINER = 5550001;
const STATE = "/state.json";
const SITE = "logs.duskhq.xyz";
const MARKER = "acceptance-marker-7f3a";
const DATASOURCE = { type: "victoriametrics-logs-datasource", uid: "clashcookies-victorialogs" };
const password = process.env.ADMIN_PASSWORD;
const mode = process.argv[2];

function serve() {
  const browser = process.env.BROWSER_LOGS_URL || "";
  const json = (handler) => (req, res) => {
    const send = (status, body, headers = {}) => {
      res.writeHead(status, { "content-type": "application/json", ...headers });
      res.end(JSON.stringify(body));
    };
    let form = "";
    req.on("data", (chunk) => (form += chunk));
    req.on("end", () => handler(new URL(req.url, "http://driver"), req, form, send));
  };
  http
    .createServer(
      json((url, req, form, send) => {
        // Browser runs only: act as the provider's consent page and come straight back.
        if (url.pathname === "/authorize") {
          const state = encodeURIComponent(url.searchParams.get("state"));
          return send(302, {}, { location: `${browser}/login/github?code=SENTINELCODE-${OWNER}&state=${state}` });
        }
        if (url.pathname === "/token") {
          const code = new URLSearchParams(form).get("code") || "";
          if (code.endsWith("-fail")) return send(400, { error: "invalid_grant" });
          return send(200, { access_token: `SENTINELTOKEN-${code.split("-").pop()}`, token_type: "bearer" });
        }
        const id = Number(String(req.headers.authorization || "").split("-").pop());
        if (url.pathname === "/user/teams") return send(200, []);
        if (url.pathname === "/user/emails") return send(200, [{ email: `u${id}@example.test`, primary: true, verified: true }]);
        if (url.pathname === "/user") return send(200, { id, login: `u${id}`, name: `u${id}`, email: `u${id}@example.test` });
        return send(404, {});
      }),
    )
    .listen(9000);
  http.createServer(json((url, req, form, send) => send(200, { standin: "api" }))).listen(8081);
}

function request(mod, options, body) {
  return new Promise((resolve, reject) => {
    const req = mod.request({ timeout: 20000, ...options }, (res) => {
      let text = "";
      res.on("data", (chunk) => (text += chunk));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, text }));
    });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", reject);
    req.end(body);
  });
}
// Outside view: through Caddy, with full certificate verification.
const edge = (host, path, { method = "GET", headers = {}, body } = {}) =>
  request(https, { host: "caddy", servername: host, ca: fs.readFileSync("/ca.crt"), port: 443, path, method, headers: { host, ...headers } }, body);
// Tunnel view: Grafana directly, as the SSH port forward reaches it.
const direct = (path, { method = "GET", headers = {}, body } = {}) =>
  request(http, { host: "grafana", port: 3000, path, method, headers }, body);
const basic = () => ({ authorization: `Basic ${Buffer.from(`admin:${password}`).toString("base64")}` });
const loginBody = () => JSON.stringify({ user: "admin", password });
const jsonFrom = (origin) => ({ "content-type": "application/json", origin });
const cookiesOf = (res) => (res.headers["set-cookie"] || []).map((c) => c.split(";")[0]).filter((c) => !c.endsWith("="));
const session = (res) => cookiesOf(res).find((c) => c.startsWith("grafana_session="));
const pass = (name) => console.log(`PASS  ${name}`);
const sleep = () => new Promise((r) => setTimeout(r, 1000));
const sentinels = new Set(["SENTINELCODE", "SENTINELTOKEN", "SENTINELQUERY", "SENTINELBEARER", "SENTINELCOOKIE", "SENTINELSECRET"]);
const remember = (cookies) => cookies.forEach((c) => sentinels.add(c.slice(c.indexOf("=") + 1)));

async function seed() {
  const { toVictoriaLogRecord } = require("/forwarder.js");
  const lines = [
    `[info] [interaction] stage=command_outcome command=accounts subcommand=root user=123456789012345678 guild=987654321098765432 interaction=111111111111111111 runId=${MARKER} durationMs=42 status=completed outcome=handler_completed`,
    "[error] [interaction] stage=command_outcome command=todo subcommand=root user=222222222222222222 guild=987654321098765432 interaction=222222222222222222 runId=fixture:second durationMs=91 status=failed outcome=handler_failed errorCategory=upstream_api",
    "[info] [scheduler] event=cycle_complete status=success",
  ];
  const body = lines.map((raw) => JSON.stringify(toVictoriaLogRecord({ raw, timestamp: new Date().toISOString(), stream: "stdout" }))).join("\n");
  const insert = {
    host: "victoria-logs",
    port: 9428,
    method: "POST",
    path: "/insert/jsonline?_msg_field=message&_time_field=timestamp&_stream_fields=app,level",
  };
  for (let i = 0; ; i++) {
    const res = await request(http, insert, `${body}\n`).catch(() => null);
    if (res && res.status === 200) break;
    assert.ok(i < 60, "VictoriaLogs accepted the fixture");
    await sleep();
  }
  // An accepted insert is not searchable yet: VictoriaLogs takes a few seconds to expose it, and a
  // query in that gap returns nothing. Wait until every record is, before anything asserts on them.
  // (VictoriaLogs caps the time range, so the query needs both ends.)
  const now = Math.floor(Date.now() / 1000);
  const count = `start=${now - 3600}&end=${now + 3600}&query=${encodeURIComponent('{app="clashcookies"} | stats count() as n')}`;
  for (let i = 0; ; i++) {
    const res = await request(http, { host: "victoria-logs", port: 9428, path: `/select/logsql/query?${count}` }).catch(() => null);
    const visible = res && res.status === 200 && res.text.trim() ? Number(JSON.parse(res.text).n) : 0;
    if (visible === lines.length) break;
    assert.ok(i < 60, `all ${lines.length} seeded records became searchable (status ${res?.status}: ${res?.text.slice(0, 300)})`);
    await sleep();
  }
}

async function ready(view) {
  for (let i = 0; ; i++) {
    const res = await view().catch(() => null);
    if (res && res.status === 200) return;
    assert.ok(i < 90, "Grafana became reachable");
    await sleep();
  }
}

async function oauth(id, { codeSuffix = `${id}`, state } = {}) {
  const start = await edge(SITE, "/login/github");
  assert.equal(start.status, 302, "OAuth start redirects to the provider");
  const target = new URL(start.headers.location);
  assert.equal(target.searchParams.get("redirect_uri"), `https://${SITE}/login/github`);
  assert.ok(target.searchParams.get("code_challenge"), "PKCE challenge present");
  sentinels.add(target.searchParams.get("state"));
  remember(cookiesOf(start));
  const back = `/login/github?code=SENTINELCODE-${codeSuffix}&state=${encodeURIComponent(state || target.searchParams.get("state"))}`;
  const done = await edge(SITE, back, { headers: { cookie: cookiesOf(start).join("; ") } });
  remember(cookiesOf(done));
  return done;
}

const queryBody = (target) =>
  JSON.stringify({ from: "now-30m", to: "now", queries: [{ ...target, refId: "A", datasource: DATASOURCE, intervalMs: 1000 }] });

// One datasource query as the browser sends it; returns its rows.
async function query(cookie, target) {
  const res = await edge(SITE, "/api/ds/query", { method: "POST", headers: { cookie, ...jsonFrom(`https://${SITE}`) }, body: queryBody(target) });
  assert.equal(res.status, 200, `query status for ${target.expr}: ${res.text.slice(0, 300)}`);
  const result = JSON.parse(res.text).results.A;
  assert.equal(result.error, undefined, `query error for ${target.expr}`);
  const rows = [];
  for (const frame of result.frames || []) {
    const values = frame.data.values;
    const length = Math.max(0, ...values.map((column) => column.length));
    for (let i = 0; i < length; i++) {
      const row = {};
      frame.schema.fields.forEach((field, f) => {
        row[field.name] = values[f][i];
        Object.assign(row, field.labels);
      });
      rows.push(row);
    }
  }
  return rows;
}

async function test() {
  await ready(() => edge(SITE, "/login"));
  pass("TLS chain and hostname verify for the logs site");

  const redirect = await request(http, { host: "caddy", port: 80, path: "/", headers: { host: SITE } });
  assert.equal(redirect.status, 308);
  assert.equal(redirect.headers.location, `https://${SITE}/`);
  pass("plain http redirects to https");

  const resources = `/api/datasources/uid/${DATASOURCE.uid}/resources/select/logsql/field_names?query=*`;
  for (const path of ["/api/user", "/api/dashboards/uid/dusk-operations", "/api/search", "/api/datasources", "/api/users", resources]) {
    assert.equal((await edge(SITE, path)).status, 401, path);
  }
  const anonymous = await edge(SITE, "/api/ds/query", { method: "POST", headers: jsonFrom(`https://${SITE}`), body: "{}" });
  assert.equal(anonymous.status, 401);
  pass("anonymous requests are rejected");

  const forged = { "x-webauth-user": "admin", "x-jwt-assertion": "SENTINELBEARER", authorization: "Bearer SENTINELBEARER" };
  for (const headers of [basic(), forged, { cookie: "grafana_session=SENTINELCOOKIE; renderKey=SENTINELCOOKIE" }]) {
    assert.equal((await edge(SITE, "/api/user", { headers })).status, 401);
  }
  for (const path of ["/api/user?auth_token=SENTINELQUERY", "/login/github?x=1&auth%5Ftoken=SENTINELQUERY", "/?auth_token=SENTINELQUERY"]) {
    assert.equal((await edge(SITE, path)).status, 403, path);
  }
  for (const path of ["/login", "/LOGIN", "//login", "/login/", "/x/../login", "/lo%67in", "/api/login/passwordless/start"]) {
    const res = await edge(SITE, path, { method: "POST", headers: jsonFrom(`https://${SITE}`), body: loginBody() });
    assert.equal(res.status, 403, path);
    assert.equal(session(res), undefined);
  }
  for (const path of ["/login/generic_oauth", "/login/google"]) {
    const res = await edge(SITE, path);
    assert.equal(session(res), undefined, path);
    assert.doesNotMatch(String(res.headers.location || ""), /^https?:\/\//, `${path} starts no external login`);
  }
  pass("password, token, proxy, JWT, forged-cookie and other-provider logins fail from outside");

  const proxy = `/api/datasources/proxy/uid/${DATASOURCE.uid}/insert/jsonline`;
  for (const path of ["/metrics", "/api/health", "/signup", "/api/user/signup", "/api/snapshots", proxy, "/public-dashboards/x", "/api/live/ws"]) {
    assert.equal((await edge(SITE, path)).status, 403, path);
  }
  for (const path of ["/insert/jsonline", "/select/logsql/query"]) {
    assert.notEqual((await edge(SITE, path)).status, 200, path);
  }
  pass("sign-up, sharing, metrics, datasource proxy and ingestion paths are closed");

  const users = async () => JSON.parse((await direct("/api/users", { headers: basic() })).text).map((u) => u.login).sort();
  const before = await users();
  for (const attempt of [() => oauth(4242), () => oauth(OWNER, { state: "SENTINELQUERY-state" }), () => oauth(OWNER, { codeSuffix: "fail" })]) {
    assert.equal(session(await attempt()), undefined);
  }
  assert.deepEqual(await users(), before, "no user created by a rejected login");
  pass("another GitHub account, a forged state and a failed exchange are rejected, creating no user");

  const owner = await oauth(OWNER);
  const cookie = session(owner);
  assert.ok(cookie, `owner gets a session (status ${owner.status})`);
  const flags = owner.headers["set-cookie"].find((c) => c.startsWith("grafana_session="));
  assert.match(flags, /HttpOnly/);
  assert.match(flags, /Secure/);
  const as = { headers: { cookie } };
  assert.equal(JSON.parse((await edge(SITE, "/api/user", as)).text).isGrafanaAdmin, false);
  assert.equal(JSON.parse((await edge(SITE, "/api/user/orgs", as)).text)[0].role, "Editor");
  pass("the owner signs in with GitHub as Editor, with a Secure HttpOnly cookie");

  // install.sh refuses any account that is neither "admin" nor marked like this.
  const accounts = JSON.parse((await direct("/api/users", { headers: basic() })).text);
  assert.deepEqual(accounts.filter((u) => u.login !== "admin").map((u) => [u.login, u.authLabels]), [[`u${OWNER}`, ["GitHub"]]]);
  pass("the account list marks the owner as a GitHub user, as the installer's account check expects");

  const dashboard = await edge(SITE, "/api/dashboards/uid/dusk-operations", as);
  assert.equal(dashboard.status, 200);
  const panels = JSON.parse(dashboard.text).dashboard.panels.filter((p) => p.targets);
  assert.ok(panels.length >= 8, "provisioned panels present");
  const rows = {};
  for (const panel of panels) rows[panel.title] = await query(cookie, panel.targets[0]);
  const has = (title, check) =>
    assert.ok((rows[title] || []).some(check), `${title} returns the seeded data: ${JSON.stringify(rows[title]).slice(0, 300)}`);
  has("Command usage", (r) => r.command === "accounts" && Number(r.Value) === 1);
  has("Command latency", (r) => r.command === "accounts" && Number(r.Value) === 42);
  has("Command failures", (r) => r.command === "todo" && r.errorCategory === "upstream_api");
  has("Severity trend", (r) => r.level === "error" && Number(r.Value) === 1);
  has("Scheduler execution", (r) => r.event === "cycle_complete");
  has("Data freshness evidence", (r) => r.event === "cycle_complete");
  has("Last forwarded record", (r) => Number(r.Time) > Date.now() - 1800000);
  has("Recent warnings and errors", (r) => JSON.stringify(r).includes("upstream_api"));
  pass(`all ${panels.length} dashboard panel queries succeed through the public edge; seeded panels return the fixture`);

  const explore = await query(cookie, { expr: `"${MARKER}"`, queryType: "instant", maxLines: 100 });
  assert.equal(explore.length, 1, "Explore finds the one seeded record");
  assert.ok(JSON.stringify(explore[0]).includes(MARKER));
  assert.deepEqual(await query(cookie, { expr: '"absent-record-zzz"', queryType: "instant" }), []);
  // Field suggestions, in the request shape the plugin's browser code sends.
  for (const [name, expected] of [["field_names", /command/], ["stream_field_names", /level/]]) {
    const res = await edge(SITE, `/api/datasources/uid/${DATASOURCE.uid}/resources/select/logsql/${name}`, {
      method: "POST",
      headers: { cookie, ...jsonFrom(`https://${SITE}`) },
      body: JSON.stringify({ query: "*", start: `${Date.now() - 1800000}`, end: `${Date.now()}` }),
    });
    assert.equal(res.status, 200, `Explore ${name}: ${res.text.slice(0, 200)}`);
    assert.match(res.text, expected);
  }
  for (const name of ["vmui", "victorialogs/support"]) {
    assert.equal((await edge(SITE, `/api/datasources/uid/${DATASOURCE.uid}/resources/${name}`, as)).status, 200, name);
  }
  pass("Explore search returns the seeded record and field-name suggestions load");

  const local = await direct("/login", { method: "POST", headers: { host: "localhost:3000", ...jsonFrom("http://localhost:3000") }, body: loginBody() });
  assert.equal(local.status, 200);
  assert.ok(session(local));
  assert.doesNotMatch(local.headers["set-cookie"].join(), /Secure/);
  remember(cookiesOf(local));
  pass("tunnel password login still works over plain http with the public root URL");

  // Documented boundary, asserted so it cannot change silently: a session is a bearer credential.
  assert.equal((await edge(SITE, "/api/user", { headers: { cookie: session(local) } })).status, 200);
  pass("note: a session already issued over the tunnel is also accepted at the public edge");

  const api = await edge("api.localhost", "/api/v1/commands");
  assert.equal(api.status, 200);
  assert.match(api.text, /standin/);
  assert.equal((await edge("api.localhost", "/healthz")).status, 404);
  assert.equal((await edge("api.localhost", "/docs")).status, 200);
  assert.equal((await edge("api.localhost", "/login")).status, 404);
  pass("API routes behave as before");

  fs.writeFileSync(STATE, JSON.stringify({ owner: cookie }));
  sentinels.add(password);
  fs.writeFileSync("/sentinels.txt", `${[...sentinels].filter((v) => v && v.length > 7).join("\n")}\n`);
}

const rejected = async (cookie, what) => {
  for (const path of ["/api/user", "/api/dashboards/uid/dusk-operations"]) {
    assert.equal((await edge(SITE, path, { headers: { cookie } })).status, 401, `${what}: ${path}`);
  }
  const res = await edge(SITE, "/api/ds/query", { method: "POST", headers: { cookie, ...jsonFrom(`https://${SITE}`) }, body: "{}" });
  assert.equal(res.status, 401, `${what}: query`);
};

async function signIn(id, role) {
  const cookie = session(await oauth(id));
  assert.ok(cookie, `${id} gets a session`);
  const as = { headers: { cookie } };
  assert.equal(JSON.parse((await edge(SITE, "/api/user", as)).text).isGrafanaAdmin, false);
  assert.equal(JSON.parse((await edge(SITE, "/api/user/orgs", as)).text)[0].role, role, `${id} role`);
  assert.equal((await edge(SITE, "/api/dashboards/uid/dusk-operations", as)).status, 200);
  assert.equal((await edge(SITE, "/api/users", as)).status, 403, `${id} is not an administrator`);
  return cookie;
}

// Sessions from before an access change must be dead. Returns the state saved by the last phase.
async function afterChange() {
  await ready(() => edge(SITE, "/login"));
  const state = JSON.parse(fs.readFileSync(STATE, "utf8"));
  for (const [who, cookie] of Object.entries(state)) await rejected(cookie, `${who} session from before the change`);
  return state;
}

function save(state) {
  fs.writeFileSync(STATE, JSON.stringify(state));
  fs.appendFileSync("/sentinels.txt", `${[...sentinels].filter((v) => v && v.length > 7).join("\n")}\n`);
}

async function promoted() {
  await afterChange();
  save({ owner: await signIn(OWNER, "Editor"), maintainer: await signIn(MAINTAINER, "Editor") });
  assert.equal(session(await oauth(4242)), undefined, "unlisted account still refused");
  pass("a granted account signs in as Editor beside the owner; an unlisted one is refused");
}

async function demoted() {
  await afterChange();
  const maintainer = await signIn(MAINTAINER, "Viewer");
  assert.ok((await query(maintainer, { expr: `"${MARKER}"`, queryType: "instant" })).length, "Viewer panels have data");
  const saved = await edge(SITE, "/api/dashboards/db", {
    method: "POST",
    headers: { cookie: maintainer, ...jsonFrom(`https://${SITE}`) },
    body: JSON.stringify({ dashboard: { title: "viewer-write" }, overwrite: false }),
  });
  assert.equal(saved.status, 403, "Viewer cannot save a dashboard");
  save({ owner: await signIn(OWNER, "Editor"), maintainer });
  pass("lowering to Viewer ends the Editor session; Viewer can read but not write");
}

async function revoked() {
  await afterChange();
  const users = async () => JSON.parse((await direct("/api/users", { headers: basic() })).text).map((u) => u.login).sort();
  const before = await users();
  assert.equal(session(await oauth(MAINTAINER)), undefined, "revoked account cannot sign in again");
  assert.deepEqual(await users(), before);
  await signIn(OWNER, "Editor");
  const local = await direct("/login", { method: "POST", headers: jsonFrom("http://grafana:3000"), body: loginBody() });
  assert.equal(local.status, 200, "tunnel admin login");
  remember(cookiesOf(local));
  save({});
  pass("revocation ends the session and refuses a new one; owner and tunnel login keep working");
}

async function outage() {
  const res = await edge(SITE, "/login/github?code=SENTINELCODE-outage&state=SENTINELQUERY", {
    headers: { cookie: "grafana_session=SENTINELCOOKIE", authorization: "Bearer SENTINELBEARER" },
  });
  assert.equal(res.status, 502);
  assert.equal((await edge("api.localhost", "/api/v1/commands")).status, 200);
  pass("with Grafana stopped the logs site returns 502 and the API is unaffected");
}

async function rollback() {
  await ready(() => direct("/api/health"));
  const login = await direct("/login", { method: "POST", headers: jsonFrom("http://grafana:3000"), body: loginBody() });
  assert.equal(login.status, 200);
  const github = await direct("/login/github");
  assert.doesNotMatch(String(github.headers.location || ""), /provider\.invalid/, "GitHub login removed");
  const headers = { cookie: session(login), ...jsonFrom("http://grafana:3000") };
  const found = await direct("/api/ds/query", { method: "POST", headers, body: queryBody({ expr: `"${MARKER}"`, queryType: "instant" }) });
  assert.ok(found.text.includes(MARKER), "log data survives");
  assert.equal((await direct("/api/dashboards/uid/dusk-operations", { headers })).status, 200);
  assert.equal((await edge("api.localhost", "/api/v1/commands")).status, 200);
  await assert.rejects(edge(SITE, "/login"), "logs site is no longer served");
  pass("rollback: GitHub login and logs site gone; tunnel login, dashboards, data and API remain");
}

if (mode === "serve") serve();
else
  ({ seed, test, promoted, demoted, revoked, outage, rollback })[mode]().catch((error) => {
    console.error(`FAIL  ${error.message}`);
    process.exit(1);
  });
