#!/usr/bin/env node
// Local frontend development only: serves the synthetic examples in docs/api/examples.
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");

const KEY = "local-fixture-key";
const MEMBER_KEY = "m".repeat(43);
const PORT = Number(process.env.DUSK_API_PORT) || 8081;
const memberExamples = require("../docs/api/examples/member-context.json");
const memberCase = process.env.DUSK_FIXTURE_MEMBER_CASE || "member";
if (!Object.hasOwn(memberExamples, memberCase)) throw new Error("Unknown member fixture case.");
const ROUTES = {
  "/api/v1/commands": "commands.json",
  "/api/v1/fwa/layouts": "fwa-layouts.json",
};
const PROTECTED_ROUTES = [
  [/^\/api\/v1\/clans\/[A-Za-z0-9]+\/members$/, "clan-members.json"],
  [/^\/api\/v1\/rosters$/, "rosters.json"],
  [/^\/api\/v1\/rosters\/[A-Za-z0-9_-]+$/, "roster-detail.json"],
  [/^\/api\/v1\/cwl\/clans\/[A-Za-z0-9]+\/rotation$/, "cwl-rotation.json"],
  [/^\/api\/v1\/cwl\/clans\/[A-Za-z0-9]+\/round$/, "cwl-round.json"],
  [/^\/api\/v1\/cwl\/clans\/[A-Za-z0-9]+\/participants$/, "cwl-participants.json"],
  [/^\/api\/v1\/fwa\/weight-health$/, "fwa-weight-health.json"],
];

/** Purpose: read one synthetic example. */
function readFixture(file) {
  return fs.readFileSync(path.join(__dirname, "..", "docs", "api", "examples", file));
}

/** Purpose: send one JSON response in the documented shape. */
function send(response, status, body) {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  response.end(body);
}

/** Purpose: build the stable error envelope used by the real API. */
function errorBody(code, message) {
  return JSON.stringify({ error: { code, message, requestId: "fixture" } });
}

http
  .createServer((request, response) => {
    if (String(request.url).split("?")[0] === "/api/v1/members/me") {
      if (request.headers.authorization !== `Bearer ${MEMBER_KEY}` || !request.headers["dusk-identity"]) {
        return send(response, 401, errorBody("unauthorized", "Valid credentials for this endpoint are required."));
      }
      if (request.method !== "GET") return send(response, 405, errorBody("method_not_allowed", "Only GET is supported."));
      if (request.url !== "/api/v1/members/me") {
        return send(response, 400, errorBody("invalid_request", "Synthetic member fixtures have no continuation."));
      }
      // Loopback synthetic data only. The real HTTP integration tests exercise signature verification.
      return send(response, 200, JSON.stringify(memberExamples[memberCase]));
    }
    const [pathname, search] = String(request.url).split("?");
    const restricted = PROTECTED_ROUTES.find(([pattern]) => pattern.test(pathname));
    if (restricted) {
      if (request.headers.authorization !== `Bearer ${MEMBER_KEY}` || !request.headers["dusk-identity"]) {
        return send(response, 401, errorBody("unauthorized", "Valid credentials for this endpoint are required."));
      }
      return send(response, 200, readFixture(restricted[1]));
    }
    if (request.headers.authorization !== `Bearer ${KEY}`) {
      return send(response, 401, errorBody("unauthorized", "A valid service credential is required."));
    }
    if (pathname === "/api/v1/clans") {
      const type = new URLSearchParams(search).get("type");
      if (type !== "fwa" && type !== "cwl") return send(response, 400, errorBody("invalid_request", "type must be fwa or cwl."));
      return send(response, 200, readFixture(`clans-${type}.json`));
    }
    const file = ROUTES[pathname];
    if (!file) return send(response, 404, errorBody("not_found", "Unknown API route."));
    return send(response, 200, readFixture(file));
  })
  .listen(PORT, "127.0.0.1", () => {
    console.log(`Dusk API fixtures: http://127.0.0.1:${PORT}/api/v1  (key: ${KEY})`);
  });
