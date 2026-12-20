import { readFileSync } from "node:fs";
import { EventEmitter } from "node:events";

import { afterEach, describe, expect, it, vi } from "vitest";

const monitor = require("../scripts/backup-freshness-monitor.js") as typeof import("../scripts/backup-freshness-monitor.js");
const nativeHttps = require("node:https") as { request: typeof import("node:https").request };

const config = {
  keyId: "monitor-key-id",
  appKey: "monitor-app-key",
  bucketName: "clashcookies-prod-backups",
  prefix: "clashcookies-prod",
  healthcheckUrl: "https://hc.example.invalid/ping/test",
  weeklyUtcDay: 0,
  monthlyUtcDay: 1,
};

const evaluationAt = new Date("2026-11-01T05:37:00.000Z");

function file(retention: string, backupId = "20261101T021500000Z-abc123", overrides: Record<string, unknown> = {}) {
  const datePath = "2026/11/01";
  const stamp = backupId.slice(0, 19);
  const captureTimestamp = Date.UTC(
    Number(stamp.slice(0, 4)),
    Number(stamp.slice(4, 6)) - 1,
    Number(stamp.slice(6, 8)),
    Number(stamp.slice(9, 11)),
    Number(stamp.slice(11, 13)),
    Number(stamp.slice(13, 15)),
    Number(stamp.slice(15, 18))
  );
  const uploadTimestamp = captureTimestamp + 30_000;
  return {
    action: "upload",
    bucketId: "bucket-id",
    fileId: `file-${retention}-${backupId}`,
    fileName: `clashcookies-prod/${retention}/${datePath}/clashcookies-prod-${backupId}.dump.age`,
    contentLength: 29_919_562,
    contentSha1: "none",
    fileInfo: { backupid: backupId, retention, sha256: "b".repeat(64), databaseidentity: "c".repeat(64) },
    fileRetention: {
      isClientAuthorizedToRead: true,
      value: { mode: "governance", retainUntilTimestamp: captureTimestamp + monitor.RETENTION_DAYS[retention] * 86_400_000 + 3_600_000 },
    },
    serverSideEncryption: { algorithm: "AES256", mode: "SSE-B2" },
    uploadTimestamp: String(uploadTimestamp),
    ...overrides,
  };
}

function fixtureApi(files: Record<string, unknown[]>) {
  return {
    authorize: async () => ({ apiUrl: "https://api001.backblazeb2.com", authorizationToken: "token", bucketId: "bucket-id" }),
    listFiles: async (_session: unknown, prefix: string) => files[prefix] ?? [],
  };
}

async function verify(files: Record<string, unknown[]>, date = evaluationAt) {
  const api = fixtureApi(files);
  return monitor.verifyFreshness(config, { now: date, authorizeAccount: api.authorize, listFiles: api.listFiles });
}

describe("M7c backup freshness verifier", () => {
  it("accepts matching daily, weekly, and monthly copies on a UTC boundary", async () => {
    const id = "20261101T021500000Z-abc123";
    await expect(
      verify({
        "clashcookies-prod/daily/2026/11/01/": [file("daily", id)],
        "clashcookies-prod/weekly/2026/11/01/": [file("weekly", id)],
        "clashcookies-prod/monthly/2026/11/01/": [file("monthly", id)],
      })
    ).resolves.toMatchObject({ date: "2026-11-01", classes: 3, objectCount: 3 });
  });

  it("requires daily objects on ordinary UTC dates and rejects missing or stale results", async () => {
    await expect(verify({})).rejects.toMatchObject({ code: "missing_object" });
    await expect(verify({ "clashcookies-prod/daily/2026/11/01/": [file("daily", "old-id")] }, new Date("2026-11-02T05:37:00.000Z"))).rejects.toMatchObject({
      code: "missing_object",
    });
  });

  it.each(["unverified:" + "aB".repeat(20), "aB".repeat(20), "none"])(
    "accepts the B2 daily listing with contentSha1 %s",
    async (contentSha1) => {
      const prefix = "clashcookies-prod/daily/2026/12/09/";
      const id = "20261209T073933257Z-3fa3de834377";
      const listed = file("daily", id, {
        fileName: `${prefix}clashcookies-prod-${id}.dump.age`,
        contentLength: 45_390_448,
        contentSha1,
      });
      await expect(verify({ [prefix]: [listed] }, new Date("2026-12-09T19:23:54Z")))
        .resolves.toMatchObject({ date: "2026-12-09", classes: 1, objectCount: 1 });
    }
  );

  it.each([
    undefined,
    "unverified:",
    "unverified:none",
    "UNVERIFIED:" + "a".repeat(40),
    "unverified:" + "a".repeat(39),
    "unverified:" + "a".repeat(41),
    "unverified:" + "g".repeat(40),
    "unverified:" + "a".repeat(40) + "\n",
  ])("rejects malformed contentSha1 %j", async (contentSha1) => {
    await expect(verify({
      "clashcookies-prod/daily/2026/11/01/": [file("daily", undefined, { contentSha1 })],
    })).rejects.toMatchObject({ code: "malformed_metadata" });
  });

  it("ties a deployment check to the daily object of one capture window", async () => {
    const api = fixtureApi({ "clashcookies-prod/daily/2026/11/01/": [file("daily")] });
    const check = (start: string, end: string) =>
      monitor.verifyFreshness(config, {
        now: evaluationAt,
        authorizeAccount: api.authorize,
        listFiles: api.listFiles,
        captureWindow: { start: new Date(start), end: new Date(end) },
      });
    await expect(check("2026-11-01T02:14:00Z", "2026-11-01T02:16:00Z")).resolves.toMatchObject({ date: "2026-11-01", classes: 1 });
    await expect(check("2026-11-01T03:00:00Z", "2026-11-01T03:05:00Z")).rejects.toMatchObject({ code: "stale_object" });
    const mismatch = monitor.verifyFreshness(config, { now: evaluationAt, authorizeAccount: api.authorize, listFiles: api.listFiles, captureWindow: { start: new Date("2026-11-01T02:14:00Z"), end: new Date("2026-11-01T02:16:00Z"), databaseIdentitySha256: "d".repeat(64) } });
    await expect(mismatch).rejects.toMatchObject({ code: "database_identity_mismatch" });
    expect(monitor.parseCaptureWindow([])).toBeNull();
    expect(() => monitor.parseCaptureWindow(["--captured-between", "later", "2026-11-01T02:16:00Z"])).toThrow();
    const exact = monitor.parseCaptureWindow(["--captured-between", "2026-11-01T02:14:00Z", "2026-11-01T02:16:00Z", "c".repeat(64), "20261101T021500000Z-abc123"]);
    expect(exact.backupId).toBe("20261101T021500000Z-abc123");
    expect(() => monitor.parseCaptureWindow(["--captured-between", "2026-11-01T02:14:00Z", "2026-11-01T02:16:00Z", "c".repeat(64), "bad id"])).toThrow();
    await expect(monitor.verifyFreshness(config, { now: evaluationAt, authorizeAccount: api.authorize, listFiles: api.listFiles, captureWindow: { start: new Date("2026-11-01T02:14:00Z"), end: new Date("2026-11-01T02:16:00Z"), databaseIdentitySha256: "c".repeat(64), backupId: "20261101T021500000Z-abc123" } })).resolves.toMatchObject({ backupId: "20261101T021500000Z-abc123", bytes: 29_919_562 });
    await expect(monitor.verifyFreshness(config, { now: evaluationAt, authorizeAccount: api.authorize, listFiles: api.listFiles, captureWindow: { start: new Date("2026-11-01T02:14:00Z"), end: new Date("2026-11-01T02:16:00Z"), backupId: "20261101T021500000Z-other" } })).rejects.toMatchObject({ code: "stale_object" });
  });

  it("rejects mismatched retention copies, malformed metadata, and weak retention", async () => {
    await expect(
      verify({
        "clashcookies-prod/daily/2026/11/01/": [file("daily", "20261101T021500000Z-daily111", { contentLength: 29_919_562 })],
        "clashcookies-prod/weekly/2026/11/01/": [file("weekly", "20261101T021500000Z-daily111", { contentLength: 29_919_561 })],
        "clashcookies-prod/monthly/2026/11/01/": [file("monthly", "20261101T021500000Z-daily111")],
      })
    ).rejects.toMatchObject({ code: "mismatched_copy" });
    await expect(verify({ "clashcookies-prod/daily/2026/11/01/": [file("daily", undefined, { fileInfo: {} })] })).rejects.toMatchObject({
      code: "malformed_metadata",
    });
    await expect(
      verify({
        "clashcookies-prod/daily/2026/11/01/": [
          file("daily", undefined, { fileRetention: { isClientAuthorizedToRead: true, value: { mode: "governance", retainUntilTimestamp: Date.parse("2026-11-01T02:15:30.000Z") + monitor.RETENTION_DAYS.daily * 86_400_000 - 1 } } }),
        ],
      })
    ).rejects.toMatchObject({ code: "retention_too_short" });
  });

  it("selects the latest complete same-day set and rejects newer incomplete coverage", async () => {
    const older = "20261101T021500000Z-aaa111";
    const newer = "20261101T031500000Z-bbb222";
    await expect(
      verify({
        "clashcookies-prod/daily/2026/11/01/": [file("daily", older), file("daily", newer)],
        "clashcookies-prod/weekly/2026/11/01/": [file("weekly", newer)],
        "clashcookies-prod/monthly/2026/11/01/": [file("monthly", newer)],
      })
    ).resolves.toMatchObject({ objectCount: 3 });
    await expect(
      verify({
        "clashcookies-prod/daily/2026/11/01/": [file("daily", older), file("daily", newer)],
        "clashcookies-prod/weekly/2026/11/01/": [file("weekly", older)],
        "clashcookies-prod/monthly/2026/11/01/": [file("monthly", older)],
      })
    ).rejects.toMatchObject({ code: "incomplete_retention_coverage" });
  });

  it("rejects invalid capture IDs, future uploads, and absent pagination terminators", async () => {
    await expect(verify({ "clashcookies-prod/daily/2026/11/01/": [file("daily", "not-a-producer-id")] })).rejects.toMatchObject({
      code: "invalid_capture_id",
    });
    await expect(
      verify({ "clashcookies-prod/daily/2026/11/01/": [file("daily", undefined, { uploadTimestamp: String(Date.parse("2026-11-02T00:00:00.000Z")) })] })
    ).rejects.toMatchObject({ code: "invalid_capture_timing" });
    await expect(
      monitor.listFilesForPrefix(
        { apiUrl: "https://api001.backblazeb2.com", authorizationToken: "token", bucketId: "bucket-id" },
        "clashcookies-prod/daily/2026/11/01/",
        Date.now() + 10_000,
        async () => ({ files: [] })
      )
    ).rejects.toMatchObject({ code: "incomplete_listing" });
  });

  it("rejects missing or contradictory bucket identity and out-of-prefix responses", async () => {
    await expect(
      verify({ "clashcookies-prod/daily/2026/11/01/": [file("daily", undefined, { bucketId: "other-bucket" })] })
    ).rejects.toMatchObject({ code: "bucket_mismatch" });
    await expect(
      verify({ "clashcookies-prod/daily/2026/11/01/": [file("daily", undefined, { bucketId: undefined })] })
    ).rejects.toMatchObject({ code: "bucket_mismatch" });
    await expect(
      verify({ "clashcookies-prod/daily/2026/11/01/": [file("daily", undefined, { fileName: "clashcookies-other/daily/2026/11/01/object.dump.age" })] })
    ).rejects.toMatchObject({ code: "prefix_mismatch" });
  });

  it("fails closed on provider errors and rejects privileged or mis-scoped credentials", async () => {
    await expect(
      monitor.verifyFreshness(config, {
        now: evaluationAt,
        authorizeAccount: async () => {
          throw new monitor.FreshnessError("provider_http_503", true);
        },
      })
    ).rejects.toMatchObject({ code: "provider_http_503" });

    const base = {
      authorizationToken: "token",
      apiInfo: {
        storageApi: {
          apiUrl: "https://api001.backblazeb2.com",
          allowed: { buckets: [{ id: "bucket-id", name: config.bucketName }], capabilities: ["listFiles", "readFileRetentions"], namePrefix: "clashcookies-prod/" },
        },
      },
    };
    expect(() => monitor.validateAuthorization({ ...base, apiInfo: { storageApi: { ...base.apiInfo.storageApi, allowed: { ...base.apiInfo.storageApi.allowed, capabilities: ["listFiles", "readFileRetentions", "readFiles"] } } } }, config, evaluationAt)).toThrow("monitor_credential_too_privileged");
    expect(() => monitor.validateAuthorization({ ...base, apiInfo: { storageApi: { ...base.apiInfo.storageApi, allowed: { ...base.apiInfo.storageApi.allowed, namePrefix: "other/" } } } }, config, evaluationAt)).toThrow("monitor_prefix_mismatch");
  });

  it("fails closed when a bounded B2 listing never terminates", async () => {
    let page = 0;
    await expect(
      monitor.listFilesForPrefix(
        { apiUrl: "https://api001.backblazeb2.com", authorizationToken: "token", bucketId: "bucket-id" },
        "clashcookies-prod/daily/2026/11/01/",
        Date.now() + 10_000,
        async () => ({ files: [], nextFileName: `next-${++page}` })
      )
    ).rejects.toMatchObject({ code: "incomplete_listing" });
    expect(page).toBe(8);
  });

  it("keeps Healthchecks failure delivery separate and fails when notification fails", async () => {
    expect(monitor.healthcheckUrl(config.healthcheckUrl, false)).toBe(config.healthcheckUrl);
    expect(monitor.healthcheckUrl(config.healthcheckUrl, true)).toBe(`${config.healthcheckUrl}/fail`);
    await expect(
      monitor.runMonitor({
        config,
        verify: async () => {
          throw new monitor.FreshnessError("missing_object");
        },
        notify: async (_url: string, failure: boolean) => {
          expect(failure).toBe(true);
          throw new Error("synthetic notification error");
        },
      })
    ).rejects.toMatchObject({ code: "missing_object", notificationFailed: true });
  });

  it("bounds slow and truncated provider responses at the HTTP adapter", async () => {
    const request = new EventEmitter() as EventEmitter & { destroy: ReturnType<typeof vi.fn>; end: ReturnType<typeof vi.fn>; write: ReturnType<typeof vi.fn> };
    request.destroy = vi.fn();
    request.end = vi.fn();
    request.write = vi.fn();
    const slowResponse = new EventEmitter() as EventEmitter & { statusCode: number };
    slowResponse.statusCode = 200;
    const originalRequest = nativeHttps.request;
    nativeHttps.request = ((...args: unknown[]) => {
      const callback = args.at(-1) as (response: EventEmitter) => void;
      queueMicrotask(() => callback(slowResponse));
      return request;
    }) as typeof nativeHttps.request;
    try {
      await expect(monitor.requestJson("https://api001.backblazeb2.com/test", { method: "GET" }, Date.now() + 25)).rejects.toMatchObject({
        code: "provider_deadline",
      });
      expect(request.destroy).toHaveBeenCalled();
    } finally {
      nativeHttps.request = originalRequest;
    }

    const truncatedRequest = new EventEmitter() as EventEmitter & { destroy: ReturnType<typeof vi.fn>; end: ReturnType<typeof vi.fn>; write: ReturnType<typeof vi.fn> };
    truncatedRequest.destroy = vi.fn();
    truncatedRequest.end = vi.fn();
    truncatedRequest.write = vi.fn();
    const truncatedResponse = new EventEmitter() as EventEmitter & { statusCode: number };
    truncatedResponse.statusCode = 200;
    nativeHttps.request = ((...args: unknown[]) => {
      const callback = args.at(-1) as (response: EventEmitter) => void;
      queueMicrotask(() => {
        callback(truncatedResponse);
        truncatedResponse.emit("aborted");
      });
      return truncatedRequest;
    }) as typeof nativeHttps.request;
    try {
      await expect(monitor.requestJson("https://api001.backblazeb2.com/test", { method: "GET" }, Date.now() + 1_000)).rejects.toMatchObject({
        code: "provider_response_aborted",
      });
    } finally {
      nativeHttps.request = originalRequest;
    }
  });

  afterEach(() => vi.restoreAllMocks());

  it("uses a schedule-only default-branch workflow with isolated monitor secrets", () => {
    const workflow = readFileSync(".github/workflows/backup-freshness.yml", "utf8");
    expect(workflow).toContain('cron: "37 5 * * *"');
    expect(workflow).toContain("CLASHCOOKIES_M7C_MONITOR_ENABLED");
    expect(workflow).toContain("persist-credentials: false");
    expect(workflow).not.toContain("pull_request:");
    expect(workflow).not.toContain("push:");
    expect(workflow).toContain("CLASHCOOKIES_M7C_B2_KEY_ID");
    expect(workflow).toContain("CLASHCOOKIES_M7C_B2_APP_KEY");
    expect(workflow).toContain("CLASHCOOKIES_M7C_HEALTHCHECKS_URL");
    expect(workflow).not.toContain("AWS_ACCESS_KEY_ID");
    expect(workflow).not.toContain("BACKUP_HEARTBEAT_URL");
  });
});
