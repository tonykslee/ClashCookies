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
const DAY_MS = 24 * 60 * 60 * 1000;
const FAILURE_NOTIFICATION_RESERVE_MS = 5_000;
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
    let settled = false;
    let wallTimer;
    const finish = (callback, value) => {
      if (settled) return;
      settled = true;
      if (wallTimer) clearTimeout(wallTimer);
      callback(value);
    };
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
        response.on("aborted", () => finish(reject, fail("provider_response_aborted", true)));
        response.on("error", () => finish(reject, fail("provider_network", true)));
        response.on("data", (chunk) => {
          if (settled) return;
          responseBytes += chunk.length;
          if (responseBytes > MAX_RESPONSE_BYTES) {
            response.destroy();
            finish(reject, fail("provider_response_too_large"));
            return;
          }
          chunks.push(chunk);
        });
        response.on("end", () => {
          if (settled) return;
          const status = response.statusCode ?? 0;
          const text = Buffer.concat(chunks).toString("utf8");
          if (status < 200 || status >= 300) {
            finish(reject, fail(`provider_http_${status}`, isRetryableStatus(status)));
            return;
          }
          try {
            finish(resolve, JSON.parse(text));
          } catch {
            finish(reject, fail("provider_invalid_json"));
          }
        });
      }
    );
    wallTimer = setTimeout(() => {
      finish(reject, fail("provider_deadline", true));
      request.destroy();
    }, Math.max(1, deadline - Date.now()));
    request.on("timeout", () => request.destroy(fail("provider_timeout", true)));
    request.on("error", (error) => finish(reject, error instanceof FreshnessError ? error : fail("provider_network", true)));
    if (body) request.write(body);
    request.end();
  });
}

function requestStatus(url, deadline) {
  const parsedUrl = validateHttpsUrl(url, "invalid_healthcheck_url");
  return new Promise((resolve, reject) => {
    assertWithinDeadline(deadline);
    let settled = false;
    let wallTimer;
    const finish = (callback, value) => {
      if (settled) return;
      settled = true;
      if (wallTimer) clearTimeout(wallTimer);
      callback(value);
    };
    const request = https.request(
      parsedUrl,
      { method: "GET", headers: { accept: "text/plain" }, timeout: Math.min(REQUEST_TIMEOUT_MS, Math.max(1, deadline - Date.now())) },
      (response) => {
        response.resume();
        response.on("aborted", () => finish(reject, fail("healthcheck_response_aborted", true)));
        response.on("error", () => finish(reject, fail("healthcheck_network", true)));
        response.on("end", () => {
          if (settled) return;
          const status = response.statusCode ?? 0;
          if (status < 200 || status >= 300) finish(reject, fail("healthcheck_http", isRetryableStatus(status)));
          else finish(resolve);
        });
      }
    );
    wallTimer = setTimeout(() => {
      finish(reject, fail("healthcheck_deadline", true));
      request.destroy();
    }, Math.max(1, deadline - Date.now()));
    request.on("timeout", () => request.destroy(fail("healthcheck_timeout", true)));
    request.on("error", (error) => finish(reject, error instanceof FreshnessError ? error : fail("healthcheck_network", true)));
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
    if (!Object.prototype.hasOwnProperty.call(response, "nextFileName")) throw fail("incomplete_listing");
    if (response.nextFileName === null) return files;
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

function parseProviderTimestamp(value, code = "malformed_metadata") {
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || value <= 0) throw fail(code);
    return value;
  }
  if (typeof value === "string" && /^[0-9]+$/.test(value)) {
    const parsed = Number(value);
    if (Number.isSafeInteger(parsed) && parsed > 0) return parsed;
  }
  throw fail(code);
}

function parseBackupCaptureTimestamp(backupId, expectedDate) {
  const match = /^([0-9]{8}T[0-9]{9}Z)-([A-Za-z0-9._-]+)$/.exec(backupId);
  if (!match) throw fail("invalid_capture_id");
  const stamp = match[1];
  const capture = Date.UTC(
    Number(stamp.slice(0, 4)),
    Number(stamp.slice(4, 6)) - 1,
    Number(stamp.slice(6, 8)),
    Number(stamp.slice(9, 11)),
    Number(stamp.slice(11, 13)),
    Number(stamp.slice(13, 15)),
    Number(stamp.slice(15, 18))
  );
  const date = new Date(capture);
  const canonical = date.toISOString().replace(/[-:.]/g, "");
  if (canonical !== stamp || date.toISOString().slice(0, 10) !== expectedDate.toISOString().slice(0, 10)) {
    throw fail("stale_object");
  }
  return capture;
}

function escaped(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function validateCandidate(file, retentionClass, expectedPrefix, expectedDate, now) {
  if (!file || typeof file !== "object" || file.action !== "upload" || typeof file.fileName !== "string") throw fail("malformed_object");
  const pattern = new RegExp(`^${escaped(expectedPrefix)}clashcookies-prod-([A-Za-z0-9._-]+)\\.dump\\.age$`);
  const match = file.fileName.match(pattern);
  if (!match) throw fail("missing_object");
  const backupId = match[1];
  const captureTimestamp = parseBackupCaptureTimestamp(backupId, expectedDate);
  const metadata = file.fileInfo;
  if (!metadata || typeof metadata !== "object") throw fail("malformed_metadata");
  const sha256 = typeof metadata.sha256 === "string" ? metadata.sha256.toLowerCase() : "";
  const databaseIdentitySha256 = typeof metadata.databaseidentity === "string" ? metadata.databaseidentity.toLowerCase() : "";
  if (!/^[a-f0-9]{64}$/.test(sha256) || (databaseIdentitySha256 !== "" && !/^[a-f0-9]{64}$/.test(databaseIdentitySha256)) || metadata.backupid !== backupId || metadata.retention !== retentionClass) throw fail("malformed_metadata");
  if (typeof file.fileId !== "string" || !file.fileId || !Number.isSafeInteger(file.contentLength) || file.contentLength <= 0) throw fail("malformed_metadata");
  const contentSha1 = file.contentSha1;
  // B2 can label its SHA-1 unverified. Check the metadata format without treating it as an integrity proof.
  if (typeof contentSha1 !== "string" || (contentSha1 !== "none" && !/^(?:unverified:)?[a-fA-F0-9]{40}$/.test(contentSha1))) {
    throw fail("malformed_metadata");
  }
  const uploadedAt = parseProviderTimestamp(file.uploadTimestamp);
  if (captureTimestamp > uploadedAt || uploadedAt > now.getTime()) throw fail("invalid_capture_timing");
  const encryption = file.serverSideEncryption;
  if (encryption?.algorithm !== "AES256" || encryption?.mode !== "SSE-B2") throw fail("encryption_metadata");
  const retention = file.fileRetention;
  let retainUntil;
  try {
    retainUntil = parseProviderTimestamp(retention?.value?.retainUntilTimestamp, "retention_metadata");
  } catch {
    throw fail("retention_metadata");
  }
  if (retention?.isClientAuthorizedToRead !== true || retention?.value?.mode !== "governance") {
    throw fail("retention_metadata");
  }
  const minimumRetention = uploadedAt + RETENTION_DAYS[retentionClass] * DAY_MS;
  if (retainUntil < minimumRetention) throw fail("retention_too_short");
  return { backupId, bytes: file.contentLength, sha256, databaseIdentitySha256, captureTimestamp };
}

async function verifyClass(retentionClass, date, config, session, deadline, listFiles, now) {
  const prefix = `${config.prefix}/${retentionClass}/${utcDatePath(date)}/`;
  const files = await listFiles(session, prefix, deadline);
  const candidates = [];
  for (const file of files) {
    if (!file || typeof file !== "object" || typeof file.fileName !== "string") throw fail("incomplete_listing");
    if (typeof file.bucketId !== "string" || file.bucketId !== session.bucketId) throw fail("bucket_mismatch");
    if (!file.fileName.startsWith(prefix)) throw fail("prefix_mismatch");
    const expectedName = new RegExp(`^${escaped(prefix)}clashcookies-prod-[A-Za-z0-9._-]+\\.dump\\.age$`);
    if (expectedName.test(file.fileName)) {
      if (file.action !== "upload") throw fail("incomplete_object");
      candidates.push(validateCandidate(file, retentionClass, prefix, date, now));
    }
  }
  if (candidates.length === 0) throw fail("missing_object");
  return candidates;
}

async function verifyFreshness(config, options = {}) {
  const now = options.now instanceof Date ? options.now : new Date();
  const deadline = options.deadline ?? Date.now() + EXECUTION_DEADLINE_MS;
  const authorize = options.authorizeAccount ?? ((value, at, limit) => authorizeAccount(value, at, limit, options.request));
  const listFiles = options.listFiles ?? ((session, prefix, limit) => listFilesForPrefix(session, prefix, limit, options.request));
  const session = await authorize(config, now, deadline);
  // A capture window asks whether one specific backup run produced a daily object.
  const window = options.captureWindow;
  const date = window ? window.start : now;
  const classes = window ? ["daily"] : expectedClasses(date, config);
  const verified = [];
  for (const retentionClass of classes) {
    verified.push({ retentionClass, candidates: await verifyClass(retentionClass, date, config, session, deadline, listFiles, now) });
  }
  let daily = verified.find((item) => item.retentionClass === "daily").candidates;
  if (window) {
    daily = daily.filter((item) => item.captureTimestamp >= window.start.getTime() && item.captureTimestamp < window.end.getTime() + 1000);
    if (daily.length === 0) throw fail("stale_object");
    if (window.backupId) daily = daily.filter((item) => item.backupId === window.backupId);
    if (window.backupId && daily.length === 0) throw fail("stale_object");
    if (window.databaseIdentitySha256) daily = daily.filter((item) => item.databaseIdentitySha256 === window.databaseIdentitySha256);
    if (daily.length === 0) throw fail("database_identity_mismatch");
    if (window.databaseIdentitySha256 && daily.length !== 1) throw fail("ambiguous_object");
  }
  const latest = [...daily].sort((left, right) => right.captureTimestamp - left.captureTimestamp)[0];
  if (daily.filter((item) => item.captureTimestamp === latest.captureTimestamp && item.backupId !== latest.backupId).length > 0) {
    throw fail("ambiguous_object");
  }
  const selected = [latest];
  for (const copySet of verified.filter((item) => item.retentionClass !== "daily")) {
    const matching = copySet.candidates.filter((item) => item.backupId === latest.backupId);
    if (matching.length !== 1) throw fail("incomplete_retention_coverage");
    if (copySet.candidates.some((item) => item.captureTimestamp > latest.captureTimestamp && item.backupId !== latest.backupId)) {
      throw fail("incomplete_retention_coverage");
    }
    selected.push(matching[0]);
  }
  if (selected.some((item) => item.bytes !== latest.bytes || item.sha256 !== latest.sha256 || item.databaseIdentitySha256 !== latest.databaseIdentitySha256)) throw fail("mismatched_copy");
  return { date: date.toISOString().slice(0, 10), classes: classes.length, objectCount: selected.length, backupId: latest.backupId, bytes: latest.bytes, sha256: latest.sha256, databaseIdentitySha256: latest.databaseIdentitySha256 };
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
  const verificationDeadline = Math.min(deadline - FAILURE_NOTIFICATION_RESERVE_MS, Date.now() + EXECUTION_DEADLINE_MS - FAILURE_NOTIFICATION_RESERVE_MS);
  const preserveFailure = (error) => {
    const normalized = error instanceof FreshnessError ? error : fail("monitor_failed");
    normalized.notificationFailed = true;
    return normalized;
  };
  const notifyFailure = async (error) => {
    try {
      await notify(config.healthcheckUrl, true, deadline);
    } catch {
      throw preserveFailure(error);
    }
    throw error;
  };
  let result;
  try {
    result = await (options.verify ?? ((value) => verifyFreshness(value, { ...options, deadline: verificationDeadline })))(config);
  } catch (error) {
    return notifyFailure(error);
  }
  try {
    await notify(config.healthcheckUrl, false, deadline);
  } catch {
    return notifyFailure(fail("success_notification_failure"));
  }
  return result;
}

function parseCaptureWindow(args) {
  if (args.length === 0) return null;
  const [flag, start, end, databaseIdentitySha256, backupId] = args;
  const window = { start: new Date(start), end: new Date(end), databaseIdentitySha256, backupId };
  if (flag !== "--captured-between" || ![3, 4, 5].includes(args.length) || Number.isNaN(window.start.getTime()) || Number.isNaN(window.end.getTime()) || window.end < window.start || (databaseIdentitySha256 !== undefined && !/^[a-f0-9]{64}$/.test(databaseIdentitySha256)) || (backupId !== undefined && !/^[0-9]{8}T[0-9]{9}Z-[A-Za-z0-9._-]+$/.test(backupId))) {
    throw fail("invalid_arguments");
  }
  return window;
}

async function main() {
  try {
    const captureWindow = parseCaptureWindow(process.argv.slice(2));
    // A deployment check must not ping the scheduled monitor's dead-man switch.
    const result = captureWindow
      ? await verifyFreshness(loadConfig(process.env), { captureWindow })
      : await runMonitor();
    console.log(`[backup-freshness] success date=${result.date} backupId=${result.backupId} bytes=${result.bytes} sha256=${result.sha256} databaseIdentitySha256=${result.databaseIdentitySha256} objects=${result.objectCount}`);
  } catch (error) {
    const code = error instanceof FreshnessError && /^[a-z0-9_]+$/.test(error.code) ? error.code : "monitor_failed";
    const notification = error?.notificationFailed === true ? " notification=failure" : "";
    console.error(`[backup-freshness] failure code=${code}${notification}`);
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
  parseCaptureWindow,
  requestJson,
  requestStatus,
  runMonitor,
  validateAuthorization,
  verifyFreshness,
};

if (require.main === module) void main();
