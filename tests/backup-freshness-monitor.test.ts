import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

const monitor = require("../scripts/backup-freshness-monitor.js") as typeof import("../scripts/backup-freshness-monitor.js");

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
  const uploadTimestamp = Date.parse("2026-11-01T02:15:00.000Z");
  return {
    action: "upload",
    fileId: `file-${retention}`,
    fileName: `clashcookies-prod/${retention}/${datePath}/clashcookies-prod-${backupId}.dump.age`,
    contentLength: 29_919_562,
    contentSha1: "a".repeat(40),
    fileInfo: { backupid: backupId, retention, sha256: "b".repeat(64) },
    fileRetention: {
      isClientAuthorizedToRead: true,
      value: { mode: "GOVERNANCE", retainUntilTimestamp: uploadTimestamp + monitor.RETENTION_DAYS[retention] * 86_400_000 + 3_600_000 },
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

  it("rejects mismatched retention copies, malformed metadata, and weak retention", async () => {
    await expect(
      verify({
        "clashcookies-prod/daily/2026/11/01/": [file("daily", "daily-id")],
        "clashcookies-prod/weekly/2026/11/01/": [file("weekly", "weekly-id")],
        "clashcookies-prod/monthly/2026/11/01/": [file("monthly", "daily-id")],
      })
    ).rejects.toMatchObject({ code: "mismatched_copy" });
    await expect(verify({ "clashcookies-prod/daily/2026/11/01/": [file("daily", undefined, { fileInfo: {} })] })).rejects.toMatchObject({
      code: "malformed_metadata",
    });
    await expect(
      verify({
        "clashcookies-prod/daily/2026/11/01/": [
          file("daily", undefined, { fileRetention: { isClientAuthorizedToRead: true, value: { mode: "GOVERNANCE", retainUntilTimestamp: 1 } } }),
        ],
      })
    ).rejects.toMatchObject({ code: "retention_too_short" });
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
    ).rejects.toMatchObject({ code: "notification_failure" });
  });

  it("uses a schedule-only default-branch workflow with isolated monitor secrets", () => {
    const workflow = readFileSync(".github/workflows/backup-freshness.yml", "utf8");
    expect(workflow).toContain('cron: "37 5 * * *"');
    expect(workflow).not.toContain("pull_request:");
    expect(workflow).not.toContain("push:");
    expect(workflow).toContain("CLASHCOOKIES_M7C_B2_KEY_ID");
    expect(workflow).toContain("CLASHCOOKIES_M7C_B2_APP_KEY");
    expect(workflow).toContain("CLASHCOOKIES_M7C_HEALTHCHECKS_URL");
    expect(workflow).not.toContain("AWS_ACCESS_KEY_ID");
    expect(workflow).not.toContain("BACKUP_HEARTBEAT_URL");
  });
});
