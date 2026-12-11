#!/usr/bin/env node
// Local frontend development only: serves the synthetic examples in docs/api/examples.
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");

const KEY = "local-fixture-key";
const PORT = Number(process.env.DUSK_API_PORT) || 8081;
const ROUTES = {
  "/api/v1/commands": "commands.json",
  "/api/v1/fwa/layouts": "fwa-layouts.json",
};

/** Purpose: send one JSON response in the documented shape. */
function send(response, status, body) {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  response.end(body);
}

/** Purpose: build the stable error envelope used by the real API. */
function errorBody(code, message) {
  return JSON.stringify({ error: { code, message, requestId: "fixture" } });
}

http
  .createServer((request, response) => {
    if (request.headers.authorization !== `Bearer ${KEY}`) {
      return send(response, 401, errorBody("unauthorized", "A valid service credential is required."));
    }
    const file = ROUTES[String(request.url).split("?")[0]];
    if (!file) return send(response, 404, errorBody("not_found", "Unknown API route."));
    const fixture = path.join(__dirname, "..", "docs", "api", "examples", file);
    return send(response, 200, fs.readFileSync(fixture));
  })
  .listen(PORT, "127.0.0.1", () => {
    console.log(`Dusk API fixtures: http://127.0.0.1:${PORT}/api/v1  (key: ${KEY})`);
  });
