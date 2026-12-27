import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  cursorUpsert: vi.fn(),
  findKnown: vi.fn(),
  createMany: vi.fn(),
  findPersisted: vi.fn(),
  transaction: vi.fn(),
}));

vi.mock("../src/prisma", () => ({
  prisma: {
    releaseNoteVerifiedActivationCursor: { upsert: mocks.cursorUpsert },
    releaseNoteVerifiedActivation: { findMany: mocks.findKnown },
    $transaction: mocks.transaction,
  },
}));

import { syncVerifiedAutomaticProductionDeployments } from "../src/services/ReleaseNoteAutomaticIntakeService";

const run = {
  id: 123456789,
  run_attempt: 1,
  path: ".github/workflows/auto-deploy-prod.yml",
  event: "push",
  head_branch: "main",
  head_sha: "a".repeat(40),
  status: "completed",
  conclusion: "success",
  updated_at: "2026-12-27T18:15:00Z",
  html_url: "https://github.com/tonykslee/ClashCookies/actions/runs/123456789",
};

describe("automatic verified release intake", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.cursorUpsert.mockResolvedValue({ source: "automatic-production-deployment", firstSeenAt: new Date("2026-12-27T18:00:00Z") });
    mocks.findKnown.mockResolvedValue([]);
    mocks.createMany.mockResolvedValue({ count: 1 });
    mocks.findPersisted.mockImplementation(async () => {
      const input = mocks.createMany.mock.calls.at(-1)?.[0]?.data?.[0];
      return input ? [{ id: "stored-1", ...input, createdAt: new Date("2026-12-27T18:20:00Z"), weeklyDraftId: null }] : [];
    });
    mocks.transaction.mockImplementation(async (callback) => callback({
      releaseNoteVerifiedActivation: { createMany: mocks.createMany, findMany: mocks.findPersisted },
    }));
  });

  it("stores exact successful automatic deployment evidence and curated copy once", async () => {
    const requests: string[] = [];
    const fetchImpl = async (url: string) => {
      requests.push(url);
      if (url.includes("/actions/workflows/")) {
        return { status: 200, data: { total_count: 1, workflow_runs: [run] } };
      }
      if (url.includes("/attempts/")) {
        return { status: 200, data: { total_count: 1, jobs: [{
          id: 7001, run_id: run.id, run_attempt: run.run_attempt, name: "release", head_sha: run.head_sha,
          status: "completed", conclusion: "success", steps: [{ name: "Deploy the promoted revision", status: "completed", conclusion: "success" }],
        }] } };
      }
      return { status: 200, data: [{
        number: 88,
        html_url: "https://github.com/tonykslee/ClashCookies/pull/88",
        merged_at: "2026-12-27T18:00:00Z",
        merge_commit_sha: "a".repeat(40),
        base: { ref: "main" },
        body: "## Highlights\n- Leaders can review a complete weekly summary.\n\n## Full changelog\n- internal commit details",
      }] };
    };
    const result = await syncVerifiedAutomaticProductionDeployments({
      now: new Date("2026-12-27T19:00:00Z"),
      env: { DUSK_RELEASE_ANNOUNCEMENTS_ENABLED: "true", DUSK_PLATFORM_OWNER_ID: "owner" } as NodeJS.ProcessEnv,
      fetchImpl,
    });
    expect(result).toEqual({ status: "imported", imported: 1, pendingCopy: 0 });
    expect(mocks.createMany).toHaveBeenCalledWith({
      data: [expect.objectContaining({
        activationId: "github-actions:123456789:1",
        workflowRunId: "123456789",
        workflowRunAttempt: 1,
        workflowPath: ".github/workflows/auto-deploy-prod.yml",
        productionSha: "a".repeat(40),
        verifiedAt: new Date("2026-12-27T18:15:00Z"),
        verificationEvidence: "https://github.com/tonykslee/ClashCookies/actions/runs/123456789/attempts/1",
        curatedHighlights: "- Leaders can review a complete weekly summary.",
        ownerDiscordUserId: "owner",
      })],
      skipDuplicates: true,
    });
    expect(requests).toHaveLength(3);
    expect(requests.every((url) => url.startsWith("https://api.github.com/"))).toBe(true);
  });

  it("is default-off and does not create cursor or read GitHub when disabled", async () => {
    const fetchImpl = vi.fn();
    await expect(syncVerifiedAutomaticProductionDeployments({ env: {} as NodeJS.ProcessEnv, fetchImpl: fetchImpl as typeof fetch })).resolves.toEqual({
      status: "disabled", imported: 0, pendingCopy: 0,
    });
    expect(mocks.cursorUpsert).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("does not create a second row after the exact workflow run and attempt were stored", async () => {
    mocks.findKnown.mockResolvedValue([{ workflowRunId: "123456789", workflowRunAttempt: 1 }]);
    const fetchImpl = vi.fn(async () => ({ status: 200, data: { total_count: 1, workflow_runs: [run] } }));
    await expect(syncVerifiedAutomaticProductionDeployments({
      now: new Date("2026-12-27T19:00:00Z"),
      env: { DUSK_RELEASE_ANNOUNCEMENTS_ENABLED: "true", DUSK_PLATFORM_OWNER_ID: "owner" } as NodeJS.ProcessEnv,
      fetchImpl,
    })).resolves.toEqual({ status: "current", imported: 0, pendingCopy: 0 });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(mocks.createMany).not.toHaveBeenCalled();
  });

  it("refuses a verified run when the platform owner is not configured", async () => {
    await expect(syncVerifiedAutomaticProductionDeployments({
      env: { DUSK_RELEASE_ANNOUNCEMENTS_ENABLED: "true" } as NodeJS.ProcessEnv,
      fetchImpl: vi.fn(),
    })).rejects.toThrow(/platform owner/);
    expect(mocks.cursorUpsert).not.toHaveBeenCalled();
  });
});
