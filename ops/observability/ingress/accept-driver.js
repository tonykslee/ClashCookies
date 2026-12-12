// Disposable acceptance driver for accept-disposable.sh. Runs inside a throwaway container and is
// both the stand-in identity provider / API upstream and the outside client. No dependencies.
const http = require("node:http");
const https = require("node:https");
const fs = require("node:fs");
const assert = require("node:assert/strict");

const OWNER = 18295450;
const ca = fs.readFileSync("/ca.crt");
const password = process.env.ADMIN_PASSWORD;
let identity = OWNER;

http
  .createServer((req, res) => {
    const send = (body) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    req.resume();
    if (req.url.startsWith("/token")) return send({ access_token: `t-${identity}`, token_type: "bearer" });
    const id = Number(String(req.headers.authorization || "").split("-").pop());
    if (req.url.startsWith("/user/teams")) return send([]);
    if (req.url.startsWith("/user/emails")) return send([{ email: `u${id}@example.test`, primary: true, verified: true }]);
    if (req.url === "/user") return send({ id, login: `u${id}`, name: `u${id}`, email: `u${id}@example.test` });
    res.writeHead(404);
    res.end();
  })
  .listen(9000);
http
  .createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end('{"standin":"api"}');
  })
  .listen(8081);

function request(mod, options, body) {
  return new Promise((resolve, reject) => {
    const req = mod.request({ timeout: 15000, ...options }, (res) => {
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
  request(https, { host: "caddy", servername: host, ca, port: 443, path, method, headers: { host, ...headers } }, body);
// Tunnel view: Grafana directly, as the SSH port forward reaches it.
const direct = (path, { method = "GET", headers = {}, body } = {}) =>
  request(http, { host: "grafana", port: 3000, path, method, headers }, body);
const basic = { authorization: `Basic ${Buffer.from(`admin:${password}`).toString("base64")}` };
const loginBody = JSON.stringify({ user: "admin", password });
const jsonHeaders = (host) => ({ "content-type": "application/json", origin: `https://${host}` });
const cookiesOf = (res) => (res.headers["set-cookie"] || []).map((c) => c.split(";")[0]).filter((c) => !c.endsWith("="));
const session = (res) => cookiesOf(res).find((c) => c.startsWith("grafana_session="));

async function oauth(id) {
  identity = id;
  const start = await edge("logs.localhost", "/login/github");
  assert.equal(start.status, 302, "OAuth start redirects to the provider");
  const target = new URL(start.headers.location);
  assert.equal(target.searchParams.get("redirect_uri"), "https://logs.duskhq.xyz/login/github");
  assert.ok(target.searchParams.get("code_challenge"), "PKCE challenge present");
  const back = `/login/github?code=c&state=${encodeURIComponent(target.searchParams.get("state"))}`;
  return edge("logs.localhost", back, { headers: { cookie: cookiesOf(start).join("; ") } });
}
const pass = (name) => console.log(`PASS  ${name}`);

async function main() {
  for (let i = 0; ; i++) {
    const ready = await edge("logs.localhost", "/login").catch(() => null);
    if (ready && ready.status === 200) break;
    assert.ok(i < 90, "Grafana reachable through the ingress");
    await new Promise((r) => setTimeout(r, 1000));
  }
  pass("TLS chain and hostname verify for the logs site");

  const redirect = await request(http, { host: "caddy", port: 80, path: "/", headers: { host: "logs.localhost" } });
  assert.equal(redirect.status, 308);
  assert.match(redirect.headers.location, /^https:\/\/logs\.localhost/);
  pass("plain http redirects to https");

  for (const path of ["/api/user", "/api/dashboards/uid/dusk-operations", "/api/search", "/api/datasources"]) {
    assert.equal((await edge("logs.localhost", path)).status, 401, path);
  }
  const query = await edge("logs.localhost", "/api/ds/query", { method: "POST", headers: jsonHeaders("logs.localhost"), body: "{}" });
  assert.equal(query.status, 401);
  pass("anonymous requests are rejected");

  assert.equal((await edge("logs.localhost", "/api/user", { headers: basic })).status, 401);
  for (const path of ["/login", "/LOGIN", "//login", "/login/", "/x/../login", "/lo%67in", "/api/login/passwordless/start"]) {
    const res = await edge("logs.localhost", path, { method: "POST", headers: jsonHeaders("logs.localhost"), body: loginBody });
    assert.equal(res.status, 403, path);
    assert.equal(session(res), undefined);
  }
  pass("the correct admin password is useless from outside (basic auth and form login)");

  for (const path of ["/metrics", "/api/health", "/signup", "/api/user/signup", "/api/snapshots", "/api/datasources/proxy/uid/x/insert/jsonline", "/public-dashboards/x", "/api/live/ws"]) {
    assert.equal((await edge("logs.localhost", path)).status, 403, path);
  }
  for (const path of ["/insert/jsonline", "/select/logsql/query"]) {
    const res = await edge("logs.localhost", path);
    assert.notEqual(res.status, 200, path);
  }
  pass("sign-up, sharing, metrics, datasource proxy and ingestion paths are closed");

  const users = async () => JSON.parse((await direct("/api/users", { headers: basic })).text).map((u) => u.login).sort();
  const before = await users();
  const stranger = await oauth(4242);
  assert.equal(session(stranger), undefined, "no session for another GitHub account");
  assert.deepEqual(await users(), before, "no user created for another GitHub account");
  pass("another GitHub account is rejected and no user is created");

  const owner = await oauth(OWNER);
  const cookie = session(owner);
  assert.ok(cookie, `owner gets a session (status ${owner.status}, location ${owner.headers.location})`);
  const flags = owner.headers["set-cookie"].find((c) => c.startsWith("grafana_session="));
  assert.match(flags, /HttpOnly/);
  assert.match(flags, /Secure/);
  const as = { headers: { cookie } };
  const me = JSON.parse((await edge("logs.localhost", "/api/user", as)).text);
  assert.equal(me.isGrafanaAdmin, false);
  const orgs = JSON.parse((await edge("logs.localhost", "/api/user/orgs", as)).text);
  assert.equal(orgs[0].role, "Editor");
  assert.equal((await edge("logs.localhost", "/api/dashboards/uid/dusk-operations", as)).status, 200);
  const ds = await edge("logs.localhost", "/api/ds/query", {
    method: "POST",
    headers: { cookie, ...jsonHeaders("logs.localhost") },
    body: JSON.stringify({ from: "now-5m", to: "now", queries: [{ refId: "A", datasource: { uid: "victorialogs" }, expr: "*", queryType: "instant" }] }),
  });
  assert.ok(![401, 403].includes(ds.status), `owner can query (status ${ds.status})`);
  pass("the owner signs in with GitHub as Editor, with a Secure HttpOnly cookie, and can query");

  const local = await direct("/login", { method: "POST", headers: { "content-type": "application/json" }, body: loginBody });
  assert.equal(local.status, 200);
  assert.ok(session(local));
  assert.doesNotMatch(local.headers["set-cookie"].join(), /Secure/);
  pass("tunnel break-glass password login still works over plain http");

  const api = await edge("api.localhost", "/api/v1/commands");
  assert.equal(api.status, 200);
  assert.match(api.text, /standin/);
  assert.equal((await edge("api.localhost", "/healthz")).status, 404);
  assert.equal((await edge("api.localhost", "/docs")).status, 200);
  assert.equal((await edge("api.localhost", "/login")).status, 404);
  pass("API routes behave as before");
}

main().then(
  () => process.exit(0),
  (error) => {
    console.error(`FAIL  ${error.message}`);
    process.exit(1);
  },
);
