import { describe, expect, it } from "vitest";
import {
  extractCuratedReleaseHighlights,
  fetchCuratedReleaseHighlightsForDeployment,
  fetchVerifiedAutomaticDeploymentRuns,
  parseVerifiedAutomaticDeploymentRun,
} from "../src/services/ReleaseNoteVerifiedDeployment";

const validRun = {
  id: 123456789,
  run_attempt: 2,
  path: ".github/workflows/auto-deploy-prod.yml@refs/heads/main",
  event: "push",
  head_branch: "main",
  head_sha: "a".repeat(40),
  status: "completed",
  conclusion: "success",
  updated_at: "2026-12-27T18:15:00Z",
  html_url: "https://github.com/tonykslee/ClashCookies/actions/runs/123456789",
};

describe("verified automatic production deployment source", () => {
  it("accepts only a successful exact automatic production run and binds its attempt, SHA and completion evidence", () => {
    expect(parseVerifiedAutomaticDeploymentRun(validRun)).toEqual({
      activationId: "github-actions:123456789:2",
      workflowRunId: "123456789",
      workflowRunAttempt: 2,
      productionSha: "a".repeat(40),
      verifiedAt: new Date("2026-12-27T18:15:00Z"),
      verificationEvidence: "https://github.com/tonykslee/ClashCookies/actions/runs/123456789/attempts/2",
    });
  });

  it.each([
    ["wrong workflow", { path: ".github/workflows/deploy-prod.yml@refs/heads/main" }],
    ["manual dispatch", { event: "workflow_dispatch" }],
    ["wrong branch", { head_branch: "dev" }],
    ["incomplete run", { status: "in_progress", conclusion: null }],
    ["failed run", { conclusion: "failure" }],
    ["short SHA", { head_sha: "abc123" }],
    ["malformed evidence URL", { html_url: "https://example.com/run/123456789" }],
    ["invalid completion time", { updated_at: "not-a-date" }],
  ])("rejects %s as activation proof", (_reason, override) => {
    expect(parseVerifiedAutomaticDeploymentRun({ ...validRun, ...override })).toBeNull();
  });

  it("extracts only explicitly curated user-facing Highlights, excluding operational and raw changelog sections", () => {
    const body = `## Highlights

### Faster roster checks
- Leaders can review missing signups from one summary.

## Full changelog (commits)
- abc123 private implementation detail

## Operational notes
- Requires a migration.
`;
    expect(extractCuratedReleaseHighlights(body)).toEqual([
      "### Faster roster checks\n- Leaders can review missing signups from one summary.",
    ]);
  });

  it("accepts the existing promotion PR Included Changes section and ignores code examples", () => {
    const body = `## Included Changes
- Owners can review a weekly release summary.

\`\`\`md
## Highlights
- This is only an example.
\`\`\`

## Validation Evidence
- CI passed.
`;
    expect(extractCuratedReleaseHighlights(body)).toEqual([
      "- Owners can review a weekly release summary.",
    ]);
  });

  it("drops empty template placeholders and duplicate curated highlights", () => {
    const body = `## Highlights
- TODO: add highlights
- New weekly overview
- New weekly overview
`;
    expect(extractCuratedReleaseHighlights(body)).toEqual(["- New weekly overview"]);
  });

  it("drops the promotion template instruction instead of treating it as shipped copy", () => {
    expect(extractCuratedReleaseHighlights("## Included Changes\n- Link this section to the release notes format in docs/release-notes-template.md.\n")).toEqual([]);
  });

  it("does not treat raw PR body prose or commit lists as release copy", () => {
    expect(extractCuratedReleaseHighlights(`Internal implementation overview\n\n## Full changelog\n- abc123 change`)).toEqual([]);
  });

  it("reads only completed successful main push runs newer than the persisted first-seen boundary", async () => {
    const requests: string[] = [];
    const fetcher = async (input: string) => {
      const url = new URL(input);
      requests.push(url.toString());
      return { status: 200, data: { total_count: 2, workflow_runs: [validRun, { ...validRun, id: 123456788, updated_at: "2026-12-26T18:15:00Z", html_url: "https://github.com/tonykslee/ClashCookies/actions/runs/123456788" }] } };
    };
    const result = await fetchVerifiedAutomaticDeploymentRuns({
      after: new Date("2026-12-26T20:00:00Z"),
      now: new Date("2026-12-28T00:00:00Z"),
      fetchImpl: fetcher,
    });
    expect(result).toHaveLength(1);
    expect(result[0]?.workflowRunId).toBe("123456789");
    expect(requests[0]).toContain("api.github.com/repos/tonykslee/ClashCookies/actions/workflows/auto-deploy-prod.yml/runs");
    expect(requests[0]).toContain("event=push");
    expect(requests[0]).toContain("branch=main");
    expect(requests[0]).toContain("status=success");
    expect(requests[0]).toContain("sort=updated");
    expect(requests[0]).toContain("direction=desc");
  });

  it("fails closed when the public workflow response claims success with a wrong workflow identity", async () => {
    const fetcher = async () => ({ status: 200, data: {
      total_count: 1,
      workflow_runs: [{ ...validRun, path: ".github/workflows/deploy-prod.yml@refs/heads/main" }],
    } });
    await expect(fetchVerifiedAutomaticDeploymentRuns({
      after: new Date("2026-12-26T20:00:00Z"),
      now: new Date("2026-12-28T00:00:00Z"),
      fetchImpl: fetcher,
    })).rejects.toThrow(/workflow evidence/);
  });

  it("accepts curated Highlights only from a merged PR tied to the exact deployed SHA", async () => {
    const fetcher = async (input: string) => {
      expect(input).toContain(`/commits/${"a".repeat(40)}/pulls?per_page=100`);
      return { status: 200, data: [{
        number: 42,
        html_url: "https://github.com/tonykslee/ClashCookies/pull/42",
        merged_at: "2026-12-27T18:00:00Z",
        merge_commit_sha: "a".repeat(40),
        base: { ref: "main" },
        body: "## Highlights\n- Leaders can review a weekly summary.\n\n## Internal notes\n- auth detail",
      }, {
        number: 43,
        html_url: "https://github.com/tonykslee/ClashCookies/pull/43",
        merged_at: "2026-12-27T18:00:00Z",
        merge_commit_sha: "b".repeat(40),
        base: { ref: "main" },
        body: "## Highlights\n- Not in the deployed SHA",
      }] };
    };
    await expect(fetchCuratedReleaseHighlightsForDeployment("a".repeat(40), fetcher)).resolves.toEqual([
      "- Leaders can review a weekly summary.",
    ]);
  });
});
