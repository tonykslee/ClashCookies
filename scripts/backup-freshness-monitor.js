"use strict";

const https = require("node:https");
const { URL } = require("node:url");

const B2_AUTHORIZATION_URL = "https://api.backblazeb2.com/b2api/v4/b2_authorize_account";
const B2_API_VERSION = "v4";
const REQUIRED_CAPABILITIES = Object.freeze(["listFiles", "readFileRetentions"]);
const FORBIDDEN_CAPABILITIES = new Set([
  "bypassGovernance",
  "deleteFiles",
  "deleteKeys",
  "listAllBucketNames",
  "listBuckets",
  "listKeys",
  "readFiles",
  "readBuckets",
  "readBucketEncryption",
  "readBucketRetentions",
  "shareFiles",
  "writeFiles",
  "writeFileRetentions",
  "writeBuckets",
  "writeBucketEncryption",
  "writeBucketRetentions",
]);
const RETENTION_DAYS = Object.freeze({ daily: 14, weekly: 56, monthly: 186 });
const RETENTION_SAFETY_MS = 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_LIST_PAGES = 8;
const MAX_FILES_PER_PAGE = 1000;
const MAX_RESPONSE_BYTES = 256 * 1024;
const REQUEST_TIMEOUT_MS = 5_000;
const MAX_REQUEST_ATTEMPTS = 3;
const RETRY_DELAYS_MS = [100, 250];
const EXECUTION_DEADLINE_MS = 45_000;
const HEALTHCHECK_PATH = "/fail";

class FreshnessError extends Error {
  constructor(code, retryable = false) {
    super(code);
    this.name = "FreshnessError";
    this.code = code;
    this.retryable = retryable;
  }
}

function fail(code, retryable = false) {
  return new FreshnessError(code, retryable);
}

function requiredEnv(env, name) {
  const value = String(env[name] ?? "").trim();
  if (!value) throw fail(`missing_${name.toLowerCase()}`);
  return value;
}

function validateHttpsUrl(value, code) {
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw fail(code);
  }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.hash) throw fail(code);
  return parsed;
}

function loadConfig(env = process.env) {
  const bucketName = requiredEnv(env, "B2_BUCKET_NAME");
  const prefix = requiredEnv(env, "B2_PREFIX").replace(/^\/+|\/+$/g, "");
  if (!prefix) throw fail("invalid_b2_prefix");
  const healthcheckUrl = requiredEnv(env, "HEALTHCHECKS_URL");
  validateHttpsUrl(healthcheckUrl, "invalid_healthcheck_url");
  return {
    keyId: requiredEnv(env, "B2_KEY_ID"),
    appKey: requiredEnv(env, "B2_APP_KEY"),
    bucketName,
    prefix,
    healthcheckUrl,
    weeklyUtcDay: 0,
    monthlyUtcDay: 1,
  };
}

function assertWithinDeadline(deadline) {
  if (Date.now() >= deadline) throw fail("deadline_exceeded", true);
}

function isRetryableStatus(status) {
  return status === 408 || status === 429 || status >= 500;
}

function requestJson(url, options, deadline) {
  const parsedUrl = validateHttpsUrl(url, "invalid_api_url");
  const body = options.body === undefined ? "" : JSON.stringify(options.body);
  return new Promise((resolve, reject) => {
    assertWithinDeadline(deadline);
    const request = https.request(
      parsedUrl,
      {
        method: options.method ?? "POST",
        headers: {
          accept: "application/json",
          ...(body ? { "content-type": "application/json", "content-length": Buffer.byteLength(body) } : {}),
          ...(options.headers ?? {}),
        },
        timeout: Math.min(REQUEST_TIMEOUT_MS, Math.max(1, deadline - Date.now())),
      },
      (response) => {
        let responseBytes = 0;
        const chunks = [];
        response.on("data", (chunk) => {
          responseBytes += chunk.length;
          if (responseBytes > MAX_RESPONSE_BYTES) {
            response.destroy();
            reject(fail("provider_response_too_large"));
            return;
          }
          chunks.push(chunk);
        });
        response.on("end", () => {
          const status = response.statusCode ?? 0;
          const text = Buffer.concat(chunks).toString("utf8");
          if (status < 200 || status >= 300) {
            reject(fail(`provider_http_${status}`, isRetryableStatus(status)));
            return;
          }
          try {
            resolve(JSON.parse(text));
          } catch {
            reject(fail("provider_invalid_json"));
          }
        });
      }
    );
    request.on("timeout", () => request.destroy(fail("provider_timeout", true)));
    request.on("error", (error) => reject(error instanceof FreshnessError ? error : fail("provider_network", true)));
    if (body) request.write(body);
    request.end();
  });
}

function requestStatus(url, deadline) {
  const parsedUrl = validateHttpsUrl(url, "invalid_healthcheck_url");
  return new Promise((resolve, reject) => {
    assertWithinDeadline(deadline);
    const request = https.request(
      parsedUrl,
      { method: "GET", headers: { accept: "text/plain" }, timeout: Math.min(REQUEST_TIMEOUT_MS, Math.max(1, deadline - Date.now())) },
      (response) => {
        response.resume();
        response.on("end", () => {
          const status = response.statusCode ?? 0;
          if (status < 200 || status >= 300) reject(fail("healthcheck_http", isRetryableStatus(status)));
          else resolve();
        });
      }
    );
    request.on("timeout", () => request.destroy(fail("healthcheck_timeout", true)));
    request.on("error", (error) => reject(error instanceof FreshnessError ? error : fail("healthcheck_network", true)));
    request.end();
  });
}

async function withRetries(operation, deadline) {
  let lastError;
  for (let attempt = 1; attempt <= MAX_REQUEST_ATTEMPTS; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      lastError = error instanceof FreshnessError ? error : fail("provider_error");
      if (!lastError.retryable || attempt === MAX_REQUEST_ATTEMPTS) throw lastError;
      assertWithinDeadline(deadline);
      const delay = RETRY_DELAYS_MS[attempt - 1] ?? RETRY_DELAYS_MS.at(-1);
      await new Promise((resolve) => setTimeout(resolve, Math.min(delay, Math.max(0, deadline - Date.now()))));
    }
  }
  throw lastError ?? fail("provider_error");
}

function assertAllowedUrl(value) {
  const parsed = validateHttpsUrl(value, "invalid_api_url");
  if (!/(^|\.)backblazeb2\.com$/i.test(parsed.hostname)) throw fail("invalid_api_url");
  return parsed.toString().replace(/\/$/, "");
}

function validateAuthorization(response, config, now = new Date()) {
  const storage = response?.apiInfo?.storageApi;
  const allowed = storage?.allowed;
  const capabilities = allowed?.capabilities;
  if (!Array.isArray(capabilities)) throw fail("invalid_authorization");
  const sortedCapabilities = [...capabilities].sort();
  const expectedCapabilities = [...REQUIRED_CAPABILITIES].sort();
  if (sortedCapabilities.length !== expectedCapabilities.length || sortedCapabilities.some((value, index) => value !== expectedCapabilities[index])) {
    if (capabilities.some((capability) => FORBIDDEN_CAPABILITIES.has(capability))) throw fail("monitor_credential_too_privileged");
    throw fail("monitor_credential_capabilities");
  }
  if (allowed.namePrefix !== `${config.prefix}/`) throw fail("monitor_prefix_mismatch");
  if (!Array.isArray(allowed.buckets) || allowed.buckets.length !== 1 || allowed.buckets[0]?.name !== config.bucketName) {
    throw fail("monitor_bucket_mismatch");
  }
  const bucketId = allowed.buckets[0]?.id;
  if (typeof bucketId !== "string" || !bucketId) throw fail("invalid_authorization");
  if (typeof response.authorizationToken !== "string" || !response.authorizationToken) throw fail("invalid_authorization");
  if (typeof storage.apiUrl !== "string") throw fail("invalid_authorization");
  assertAllowedUrl(storage.apiUrl);
  const expiration = response.applicationKeyExpirationTimestamp;
  if (expiration !== null && expiration !== undefined && (!Number.isSafeInteger(expiration) || expiration <= now.getTime())) {
    throw fail("monitor_credential_expired");
  }
  return { apiUrl: storage.apiUrl.replace(/\/$/, ""), authorizationToken: response.authorizationToken, bucketId };
}

async function authorizeAccount(config, now, deadline, request = requestJson) {
  const basic = Buffer.from(`${config.keyId}:${config.appKey}`, "utf8").toString("base64");
  const response = await withRetries(
    () => request(B2_AUTHORIZATION_URL, { method: "GET", headers: { authorization: `Basic ${basic}` } }, deadline),
    deadline
  );
  return validateAuthorization(response, config, now);
}

async function listFilesForPrefix(session, prefix, deadline, request = requestJson) {
  const files = [];
  let startFileName;
  for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
    const body = { bucketId: session.bucketId, prefix, maxFileCount: MAX_FILES_PER_PAGE };
    if (startFileName !== undefined) body.startFileName = startFileName;
    const response = await withRetries(
      () => request(`${session.apiUrl}/b2api/${B2_API_VERSION}/b2_list_file_names`, { headers: { authorization: session.authorizationToken }, body }, deadline),
      deadline
    );
    if (!Array.isArray(response.files) || response.files.length > MAX_FILES_PER_PAGE) throw fail("incomplete_listing");
    files.push(...response.files);
    if (response.nextFileName === null || response.nextFileName === undefined) return files;
    if (typeof response.nextFileName !== "string" || !response.nextFileName || (startFileName !== undefined && response.nextFileName <= startFileName)) {
      throw fail("incomplete_listing");
    }
    startFileName = response.nextFileName;
  }
  throw fail("incomplete_listing");
}

function utcDatePath(date) {
  if (!(date instanceof Date) || !Number.isFinite(date.getTime())) throw fail("invalid_evaluation_time");
  return date.toISOString().slice(0, 10).replace(/-/g, "/");
}

function expectedClasses(date, config) {
  const classes = ["daily"];
  if (date.getUTCDay() === config.weeklyUtcDay) classes.push("weekly");
  if (date.getUTCDate() === config.monthlyUtcDay) classes.push("monthly");
  return classes;
}

function escaped(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function validateCandidate(file, retentionClass, expectedPrefix, now) {
  if (!file || typeof file !== "object" || file.action !== "upload" || typeof file.fileName !== "string") throw fail("malformed_object");
  const pattern = new RegExp(`^${escaped(expectedPrefix)}clashcookies-prod-([A-Za-z0-9._-]+)\\.dump\\.age$`);
  const match = file.fileName.match(pattern);
  if (!match) throw fail("missing_object");
  const backupId = match[1];
  const metadata = file.fileInfo;
  if (!metadata || typeof metadata !== "object") throw fail("malformed_metadata");
  const sha256 = typeof metadata.sha256 === "string" ? metadata.sha256.toLowerCase() : "";
  if (!/^[a-f0-9]{64}$/.test(sha256) || metadata.backupid !== backupId || metadata.retention !== retentionClass) throw fail("malformed_metadata");
  if (typeof file.fileId !== "string" || !file.fileId || !Number.isSafeInteger(file.contentLength) || file.contentLength <= 0) throw fail("malformed_metadata");
  if (!/^[a-f0-9]{40}$/i.test(String(file.contentSha1 ?? ""))) throw fail("malformed_metadata");
  if (!Number.isSafeInteger(Number(file.uploadTimestamp))) throw fail("malformed_metadata");
  const uploadedAt = Number(file.uploadTimestamp);
  if (uploadedAt > now.getTime()) throw fail("malformed_metadata");
  const encryption = file.serverSideEncryption;
  if (encryption?.algorithm !== "AES256" || encryption?.mode !== "SSE-B2") throw fail("encryption_metadata");
  const retention = file.fileRetention;
  const retainUntil = Number(retention?.value?.retainUntilTimestamp);
  if (retention?.isClientAuthorizedToRead !== true || retention?.value?.mode !== "GOVERNANCE" || !Number.isSafeInteger(retainUntil)) {
    throw fail("retention_metadata");
  }
  const minimumRetention = uploadedAt + RETENTION_DAYS[retentionClass] * DAY_MS + RETENTION_SAFETY_MS;
  if (retainUntil < minimumRetention) throw fail("retention_too_short");
  return { backupId, bytes: file.contentLength, sha256 };
}

async function verifyClass(retentionClass, date, config, session, deadline, listFiles, now) {
  const prefix = `${config.prefix}/${retentionClass}/${utcDatePath(date)}/`;
  const files = await listFiles(session, prefix, deadline);
  const candidates = [];
  for (const file of files) {
    if (!file || typeof file !== "object" || typeof file.fileName !== "string") throw fail("incomplete_listing");
    if (!file.fileName.startsWith(prefix)) continue;
    const expectedName = new RegExp(`^${escaped(prefix)}clashcookies-prod-[A-Za-z0-9._-]+\\.dump\\.age$`);
    if (expectedName.test(file.fileName)) {
      if (file.action !== "upload") throw fail("incomplete_object");
      candidates.push(validateCandidate(file, retentionClass, prefix, now));
    }
  }
  if (candidates.length === 0) throw fail("missing_object");
  if (candidates.length !== 1) throw fail("ambiguous_object");
  return candidates[0];
}

async function verifyFreshness(config, options = {}) {
  const now = options.now instanceof Date ? options.now : new Date();
  const deadline = options.deadline ?? Date.now() + EXECUTION_DEADLINE_MS;
  const authorize = options.authorizeAccount ?? ((value, at, limit) => authorizeAccount(value, at, limit, options.request));
  const listFiles = options.listFiles ?? ((session, prefix, limit) => listFilesForPrefix(session, prefix, limit, options.request));
  const session = await authorize(config, now, deadline);
  const classes = expectedClasses(now, config);
  const verified = [];
  for (const retentionClass of classes) {
    verified.push({ retentionClass, ...(await verifyClass(retentionClass, now, config, session, deadline, listFiles, now)) });
  }
  const identity = verified[0];
  if (verified.some((item) => item.backupId !== identity.backupId || item.bytes !== identity.bytes || item.sha256 !== identity.sha256)) {
    throw fail("mismatched_copy");
  }
  return { date: now.toISOString().slice(0, 10), classes: classes.length, objectCount: verified.length };
}

function healthcheckUrl(baseUrl, failure) {
  const parsed = validateHttpsUrl(baseUrl, "invalid_healthcheck_url");
  if (failure) parsed.pathname = `${parsed.pathname.replace(/\/$/, "")}${HEALTHCHECK_PATH}`;
  return parsed.toString();
}

async function runMonitor(options = {}) {
  const config = options.config ?? loadConfig(options.env ?? process.env);
  const notify = options.notify ?? ((url, failure, deadline) => withRetries(() => requestStatus(healthcheckUrl(url, failure), deadline), deadline));
  const deadline = options.deadline ?? Date.now() + EXECUTION_DEADLINE_MS;
  try {
    const result = await (options.verify ?? ((value) => verifyFreshness(value, { ...options, deadline })))(config);
    await notify(config.healthcheckUrl, false, deadline);
    return result;
  } catch (error) {
    try {
      await notify(config.healthcheckUrl, true, deadline);
    } catch {
      throw fail("notification_failure");
    }
    throw error instanceof FreshnessError ? error : fail("monitor_failed");
  }
}

async function main() {
  try {
    const result = await runMonitor();
    console.log(`[backup-freshness] success date=${result.date} classes=${result.classes} objects=${result.objectCount}`);
  } catch (error) {
    const code = error instanceof FreshnessError && /^[a-z0-9_]+$/.test(error.code) ? error.code : "monitor_failed";
    console.error(`[backup-freshness] failure code=${code}`);
    process.exitCode = 1;
  }
}

module.exports = {
  FreshnessError,
  REQUIRED_CAPABILITIES,
  RETENTION_DAYS,
  expectedClasses,
  healthcheckUrl,
  listFilesForPrefix,
  loadConfig,
  runMonitor,
  validateAuthorization,
  verifyFreshness,
};

if (require.main === module) void main();
