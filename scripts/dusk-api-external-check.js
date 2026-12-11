#!/usr/bin/env node
// External acceptance check for the hosted Dusk API. Run it from any machine that is NOT the VPS
// (Node 18+, no install, no ClashCookies checkout needed: this one file is enough).
//
//   DUSK_API_KEY=... node dusk-api-external-check.js \
//     [--base-url https://api.duskhq.xyz/api/v1] [--ip 192.99.70.6] [--ports 8080,8081,8085,...] [--review]
//
// --review prints every published layout and the image hosts instead of running the checks, for the
// owner's private read before any key is shared.
//
// The key is read from the environment only, so it never appears in a process list or shell
// history, and is never printed. Read-only: it sends GET requests and two harmless rejected
// requests (no key, wrong method). Exit code 0 means every check passed.
"use strict";

const dns = require("node:dns").promises;
const http = require("node:http");
const https = require("node:https");
const net = require("node:net");
const tls = require("node:tls");

const DEFAULT_BASE_URL = "https://api.duskhq.xyz/api/v1";
const DEFAULT_PORTS = [8080, 8081, 8085, 5432, 2019, 3000, 9428];
const MIN_CERT_DAYS = 14;
const REQUEST_TIMEOUT_MS = 10_000;
const MIN_TOWNHALL = 8;
// Town halls beyond this do not exist; the total-count check below fails closed if one ever appears.
const MAX_TOWNHALL = 40;

const LAYOUT_FIELDS = ["townhall", "type", "title", "description", "link", "imageUrl", "freshness"];
const CANONICAL_LINK = /^https:\/\/link\.clashofclans\.com\/[a-z]{2}\?action=OpenLayout&id=TH\d{1,3}%3A[A-Za-z0-9_-]{1,32}%3A[A-Za-z0-9_-]{1,256}$/;
const DISCORD_HOST = /(?:^|[./@])(?:discord(?:app)?\.(?:com|net|gg|media)|dsc\.gg)\b/i;
const SNOWFLAKE = /\d{15,}/g;
const EMAIL = /[^\s@]+@[^\s@]+\.[a-z]{2,}/i;
const MARKUP = /<[@#:a/][^>]*>|<t:/i;
const HANDLE = /(?:^|\s)@[\w.]+/;
const PLAYER_TAG = /(?<![\w&])#[0289PYLQGRJCUV]{4,12}(?![\w])/i;
const URL_LIKE = /\b(?:[a-z][a-z0-9+.-]*:\/\/|www\.)\S*/i;

/** Purpose: true for the obvious dummy IDs in command help (123456789012345678, 111111111111111111). */
function isPlaceholderId(digits) {
  return [...digits].every((digit, index) => index === 0 || digit === digits[index - 1] || Number(digit) === (Number(digits[index - 1]) + 1) % 10);
}

/**
 * Purpose: list privacy problems in one parsed response body; an empty list means clean.
 * Command help legitimately shows dummy IDs in its examples; layout text never may contain an ID.
 */
function scanForLeaks(kind, body) {
  const problems = [];
  const report = (path, why) => problems.push(`${path}: ${why}`);
  const generic = (path, text) => {
    const identifiers = text.match(SNOWFLAKE) || [];
    if (identifiers.some((id) => kind === "layouts" || !isPlaceholderId(id))) {
      report(path, "contains a 15+ digit identifier");
    }
    if (DISCORD_HOST.test(text)) report(path, "mentions a Discord host");
    if (EMAIL.test(text)) report(path, "contains an email address");
  };

  const walk = (value, path) => {
    if (typeof value === "string") generic(path, value);
    else if (Array.isArray(value)) value.forEach((item, index) => walk(item, `${path}[${index}]`));
    else if (value && typeof value === "object") {
      for (const [key, inner] of Object.entries(value)) {
        generic(`${path}.${key}`, key);
        walk(inner, `${path}.${key}`);
      }
    }
  };
  walk(body, "$");

  if (kind === "layouts" && body && Array.isArray(body.layouts)) {
    body.layouts.forEach((layout, index) => {
      const at = `$.layouts[${index}]`;
      const extra = Object.keys(layout).filter((key) => !LAYOUT_FIELDS.includes(key));
      if (extra.length > 0) report(at, `unexpected fields: ${extra.join(", ")}`);
      for (const field of ["title", "description"]) {
        const text = layout[field];
        if (typeof text !== "string") continue;
        if (MARKUP.test(text)) report(`${at}.${field}`, "contains mention or markup syntax");
        if (HANDLE.test(text)) report(`${at}.${field}`, "contains an @handle");
        if (PLAYER_TAG.test(text)) report(`${at}.${field}`, "contains a player tag");
        if (URL_LIKE.test(text)) report(`${at}.${field}`, "contains a URL");
      }
      if (layout.link !== null && !CANONICAL_LINK.test(String(layout.link))) {
        report(`${at}.link`, "is not a canonical layout link");
      }
      if (layout.imageUrl !== null) {
        let url = null;
        try {
          url = new URL(String(layout.imageUrl));
        } catch {
          // Reported below.
        }
        if (!url || url.protocol !== "https:" || url.search || url.username || url.password || url.port || DISCORD_HOST.test(url.hostname)) {
          report(`${at}.imageUrl`, "is not a plain public https image URL");
        }
      }
    });
  } else if (kind === "layouts") {
    report("$", "no layouts array");
  }
  return problems;
}

/** Purpose: one bounded HTTP(S) request that returns status, headers and text, or the error. */
function request(urlString, { method = "GET", key = null, allowInsecure = false } = {}) {
  return new Promise((resolve) => {
    const url = new URL(urlString);
    const transport = url.protocol === "https:" ? https : http;
    if (url.protocol === "http:" && !allowInsecure) {
      resolve({ error: "plain http refused" });
      return;
    }
    const headers = { Accept: "application/json", "User-Agent": "dusk-api-external-check" };
    if (key) headers.Authorization = `Bearer ${key}`;
    const req = transport.request(url, { method, headers, timeout: REQUEST_TIMEOUT_MS }, (res) => {
      const chunks = [];
      let size = 0;
      res.on("data", (chunk) => {
        size += chunk.length;
        if (size <= 2_000_000) chunks.push(chunk);
      });
      res.on("end", () =>
        resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString("utf8") }),
      );
    });
    req.on("timeout", () => req.destroy(new Error("timed out")));
    req.on("error", (error) => resolve({ error: error.code || error.message }));
    req.end();
  });
}

/** Purpose: parse a JSON body; null when it is not JSON. */
function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** Purpose: true when a TCP connection to host:port is accepted within the timeout. */
function isPortOpen(host, port, timeoutMs = 3000) {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    const done = (open) => {
      socket.destroy();
      resolve(open);
    };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.on("connect", () => done(true));
    socket.on("error", () => done(false));
  });
}

/** Purpose: read the served certificate; Node verifies the chain and host name by default. */
function inspectCertificate(host) {
  return new Promise((resolve) => {
    const socket = tls.connect({ host, port: 443, servername: host, timeout: REQUEST_TIMEOUT_MS }, () => {
      const cert = socket.getPeerCertificate();
      resolve({
        authorized: socket.authorized,
        authorizationError: socket.authorizationError || null,
        protocol: socket.getProtocol(),
        daysLeft: cert && cert.valid_to ? Math.floor((Date.parse(cert.valid_to) - Date.now()) / 86_400_000) : null,
        issuer: cert && cert.issuer ? cert.issuer.O || cert.issuer.CN || "unknown" : "unknown",
      });
      socket.end();
    });
    socket.on("timeout", () => socket.destroy(new Error("timed out")));
    socket.on("error", (error) => resolve({ error: error.code || error.message }));
  });
}

/**
 * Purpose: read EVERY published layout. One request returns at most 100 rows; when the answer is
 * truncated this partitions by town hall (the API's own filter) and fails closed unless the pieces add
 * up to the reported total, so a privacy scan or owner review can never silently cover a subset.
 */
async function fetchAllLayouts(api, key, { allowInsecure = false } = {}) {
  const get = async (query) => {
    let response = await request(`${api}/fwa/layouts${query}`, { key, allowInsecure });
    for (let attempt = 0; attempt < 2 && response.status === 429; attempt += 1) {
      const wait = Math.min(Number(response.headers["retry-after"]) || 5, 65);
      await new Promise((resolve) => setTimeout(resolve, wait * 1000));
      response = await request(`${api}/fwa/layouts${query}`, { key, allowInsecure });
    }
    const body = parseJson(response.text);
    if (response.status !== 200 || !body || !Array.isArray(body.layouts) || typeof body.meta?.total !== "number") {
      return { error: response.error || `status ${response.status}` };
    }
    return { body };
  };
  const first = await get("");
  if (first.error) return { error: first.error };
  if (!first.body.meta.truncated) return { layouts: first.body.layouts, total: first.body.meta.total, first: first.body };

  const layouts = [];
  for (let townhall = MIN_TOWNHALL; townhall <= MAX_TOWNHALL; townhall += 1) {
    const part = await get(`?townhall=${townhall}`);
    if (part.error) return { error: `partition townhall=${townhall}: ${part.error}` };
    if (part.body.meta.truncated) {
      return { error: `townhall ${townhall} alone has more than ${part.body.meta.count} layouts; the review cannot be complete. Split by type or raise the API page size in a reviewed change` };
    }
    layouts.push(...part.body.layouts);
  }
  if (layouts.length !== first.body.meta.total) {
    return { error: `partitions returned ${layouts.length} layouts but the API reports ${first.body.meta.total}; data changed or a town hall above ${MAX_TOWNHALL} exists; rerun, and raise MAX_TOWNHALL if needed` };
  }
  return { layouts, total: first.body.meta.total, first: first.body };
}

/**
 * Purpose: run every acceptance check and return the results. `allowInsecure` exists only so the
 * repository's tests can exercise the same checks against a local server; it skips the checks
 * that need real DNS, TLS, port 80 and the VPS address.
 */
async function runChecks({ baseUrl = DEFAULT_BASE_URL, key, ip = null, ports = DEFAULT_PORTS, allowInsecure = false }) {
  const results = [];
  const check = (name, ok, detail = "") => results.push({ name, ok: Boolean(ok), detail: ok ? "" : detail });
  const base = new URL(baseUrl.replace(/\/+$/, ""));
  const root = `${base.protocol}//${base.host}`;
  const api = base.href.replace(/\/+$/, "");

  if (!allowInsecure) {
    check("uses https", base.protocol === "https:", "base URL must be https");
    let addresses = [];
    try {
      addresses = await dns.resolve4(base.hostname);
    } catch (error) {
      check("DNS resolves", false, error.code || error.message);
    }
    if (addresses.length > 0) {
      check("DNS resolves", true);
      if (ip) check(`DNS points at ${ip}`, addresses.includes(ip), `resolved ${addresses.join(", ")}`);
    }
    const cert = await inspectCertificate(base.hostname);
    check("TLS certificate is trusted for the host name", cert.authorized, cert.error || cert.authorizationError);
    check("TLS 1.2 or newer", cert.protocol === "TLSv1.2" || cert.protocol === "TLSv1.3", `negotiated ${cert.protocol}`);
    check(`certificate valid for at least ${MIN_CERT_DAYS} more days`, cert.daysLeft !== null && cert.daysLeft >= MIN_CERT_DAYS, `days left: ${cert.daysLeft}`);

    const plain = await request(`http://${base.hostname}${base.pathname}/commands`, { allowInsecure: true });
    check(
      "plain http only redirects to https",
      plain.status >= 300 && plain.status < 400 && String(plain.headers.location || "").startsWith("https://"),
      plain.error || `status ${plain.status}`,
    );
  }

  const noKey = await request(`${api}/commands`, { allowInsecure });
  check("request without a key is rejected (401)", noKey.status === 401 && parseJson(noKey.text)?.error?.code === "unauthorized", noKey.error || `status ${noKey.status}`);
  const wrongKey = await request(`${api}/commands`, { key: "x".repeat(40), allowInsecure });
  check("request with a wrong key is rejected (401)", wrongKey.status === 401, wrongKey.error || `status ${wrongKey.status}`);

  if (!key) {
    check("DUSK_API_KEY is set for authenticated checks", false, "set DUSK_API_KEY in the environment");
  } else {
    const commands = await request(`${api}/commands`, { key, allowInsecure });
    const commandsBody = parseJson(commands.text);
    check("GET /commands returns 200 with the documented shape", commands.status === 200 && commandsBody?.apiVersion === "v1" && Array.isArray(commandsBody.categories) && commandsBody.categories.length > 0, commands.error || `status ${commands.status}`);
    check("commands response has no leaked identifiers", commandsBody && scanForLeaks("commands", commandsBody).length === 0, commandsBody ? scanForLeaks("commands", commandsBody).join("; ") : "no JSON body");

    const layouts = await request(`${api}/fwa/layouts`, { key, allowInsecure });
    const layoutsBody = parseJson(layouts.text);
    check("GET /fwa/layouts returns 200 with the documented shape", layouts.status === 200 && layoutsBody?.apiVersion === "v1" && Array.isArray(layoutsBody.layouts) && typeof layoutsBody.meta?.total === "number", layouts.error || `status ${layouts.status}`);
    const everything = await fetchAllLayouts(api, key, { allowInsecure });
    const layoutProblems = everything.error ? [everything.error] : scanForLeaks("layouts", { layouts: everything.layouts });
    check(`layouts presentation privacy (${everything.layouts?.length ?? 0} of ${everything.total ?? "?"} layouts scanned)`, layoutProblems.length === 0, layoutProblems.slice(0, 5).join("; "));
    check("responses are not cacheable by shared caches", /no-store/.test(String(commands.headers?.["cache-control"] || "")) && /no-store/.test(String(layouts.headers?.["cache-control"] || "")), "missing Cache-Control: no-store");
    if (!allowInsecure) {
      check("HSTS is sent", Boolean(commands.headers?.["strict-transport-security"]), "missing Strict-Transport-Security");
    }
    check("no server software disclosure", !commands.headers?.["x-powered-by"] && !commands.headers?.server, `server=${commands.headers?.server} x-powered-by=${commands.headers?.["x-powered-by"]}`);

    for (const path of ["/healthz", "/metrics", "/", "/commands/", "/fwa", "/../healthz"]) {
      const probe = await request(`${api}${path === "/" ? "" : path}`, { key, allowInsecure });
      check(`unlisted path ${path} is not served (404)`, probe.status === 404 || probe.status === 400, probe.error || `status ${probe.status}`);
    }
    const root404 = await request(`${root}/healthz`, { key, allowInsecure });
    check("host-level /healthz is not served", root404.status === 404, root404.error || `status ${root404.status}`);
    const post = await request(`${api}/commands`, { method: "POST", key, allowInsecure });
    check("POST is rejected (405)", post.status === 405, post.error || `status ${post.status}`);
  }

  if (!allowInsecure) {
    const address = ip || (await dns.resolve4(base.hostname).catch(() => [null]))[0];
    if (address) {
      for (const port of ports) {
        check(`raw port ${port} is closed on ${address}`, !(await isPortOpen(address, port)), "connection accepted");
      }
    } else {
      check("raw ports checked", false, "no address to test; pass --ip");
    }
  }
  return results;
}

/**
 * Purpose: print everything the layouts endpoint publishes so a person can read it before any key is
 * shared. A pattern scan cannot judge free text or who owns an image host; this report is for that.
 */
async function reviewReport(baseUrl, key, { allowInsecure = false } = {}) {
  const all = await fetchAllLayouts(baseUrl.replace(/\/+$/, ""), key, { allowInsecure });
  if (all.error) {
    console.log(`review incomplete, do not share the key: ${all.error}`);
    return 1;
  }
  const hosts = new Map();
  for (const [index, layout] of all.layouts.entries()) {
    console.log(`#${index + 1} TH${layout.townhall} ${layout.type}\n  title: ${JSON.stringify(layout.title)}\n  description: ${JSON.stringify(layout.description)}\n  link: ${layout.link}\n  image: ${layout.imageUrl}`);
    if (layout.imageUrl) {
      const host = new URL(layout.imageUrl).hostname;
      hosts.set(host, (hosts.get(host) || 0) + 1);
    }
  }
  console.log(`\nALL ${all.layouts.length} of ${all.total} published layouts shown. Image hosts (consumers' visitors will load images from these; confirm each is intended):`);
  for (const [host, count] of [...hosts].sort()) console.log(`  ${host}  x${count}`);
  console.log("\nRead every title and description above. Share the key only after the owner confirms.");
  return 0;
}

/** Purpose: parse flags; the key is deliberately not a flag. */
function parseArgs(argv) {
  const options = { baseUrl: DEFAULT_BASE_URL, ip: null, ports: DEFAULT_PORTS, review: false };
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i];
    if (flag === "--review") {
      options.review = true;
      i -= 1;
      continue;
    }
    const value = argv[i + 1];
    if (flag === "--base-url" && value) options.baseUrl = value;
    else if (flag === "--ip" && value) options.ip = value;
    else if (flag === "--ports" && value) options.ports = value.split(",").map(Number).filter((n) => Number.isInteger(n) && n > 0 && n < 65536);
    else throw new Error(`unknown or incomplete argument: ${flag}`);
  }
  return options;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const key = (process.env.DUSK_API_KEY || "").trim() || null;
  if (options.review) {
    process.exitCode = key ? await reviewReport(options.baseUrl, key) : 2;
    if (!key) console.error("set DUSK_API_KEY");
    return;
  }
  const results = await runChecks({ ...options, key });
  for (const { name, ok, detail } of results) {
    console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  -- ${String(detail).replaceAll(key || "\u0000", "[key]")}` : ""}`);
  }
  const failed = results.filter((result) => !result.ok).length;
  console.log(`\n${results.length - failed}/${results.length} checks passed`);
  process.exitCode = failed === 0 ? 0 : 1;
}

if (require.main === module) {
  main().catch((error) => {
    console.error(`check could not run: ${error.message}`);
    process.exitCode = 2;
  });
}

module.exports = { runChecks, scanForLeaks, reviewReport, fetchAllLayouts };
