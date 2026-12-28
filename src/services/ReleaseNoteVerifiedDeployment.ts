import axios from "axios";

export const AUTOMATIC_PRODUCTION_DEPLOYMENT_WORKFLOW_PATH = ".github/workflows/auto-deploy-prod.yml";
export const RELEASE_NOTE_GITHUB_REPOSITORY = "tonykslee/ClashCookies";

const SHA_RE = /^[a-f0-9]{40}$/i;
const RUN_ID_RE = /^[1-9]\d{0,19}$/;
const MAX_RELEASE_BODY_CHARS = 100_000;
const MAX_CURATED_FRAGMENT_CHARS = 1_200;
const MAX_GITHUB_RESPONSE_CHARS = 1_000_000;
const MAX_WORKFLOW_RUN_PAGES = 10;

export type VerifiedAutomaticDeployment = {
  activationId: string;
  workflowRunId: string;
  workflowRunAttempt: number;
  productionSha: string;
  verifiedAt: Date;
  verificationEvidence: string;
};

/** Safely narrows an unknown GitHub JSON property to a plain object. */
function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

/** Maps only the exact successful ordinary production workflow run to activation proof. */
export function parseVerifiedAutomaticDeploymentRun(value: unknown): VerifiedAutomaticDeployment | null {
  const run = record(value);
  if (!run) return null;
  const id = typeof run.id === "number" && Number.isSafeInteger(run.id) && run.id > 0
    ? String(run.id)
    : typeof run.id === "string" && RUN_ID_RE.test(run.id) ? run.id : null;
  const attempt = run.run_attempt;
  const updatedAt = typeof run.updated_at === "string" ? new Date(run.updated_at) : null;
  const htmlUrl = typeof run.html_url === "string" ? run.html_url : "";
  if (!id || !Number.isSafeInteger(attempt) || Number(attempt) < 1 ||
      run.path !== AUTOMATIC_PRODUCTION_DEPLOYMENT_WORKFLOW_PATH ||
      run.event !== "push" || run.head_branch !== "main" ||
      run.status !== "completed" || run.conclusion !== "success" ||
      typeof run.head_sha !== "string" || !SHA_RE.test(run.head_sha) ||
      !updatedAt || !Number.isFinite(updatedAt.getTime()) ||
      htmlUrl !== `https://github.com/${RELEASE_NOTE_GITHUB_REPOSITORY}/actions/runs/${id}`) {
    return null;
  }
  return {
    activationId: `github-actions:${id}:${attempt}`,
    workflowRunId: id,
    workflowRunAttempt: Number(attempt),
    productionSha: run.head_sha.toLowerCase(),
    verifiedAt: updatedAt,
    verificationEvidence: `${htmlUrl}/attempts/${attempt}`,
  };
}

/** Filters template prompts and empty lines from an explicitly curated copy section. */
function isPlaceholder(line: string): boolean {
  const value = line.replace(/^[-*+]\s*/, "").trim().toLowerCase();
  return !value || /^(todo\b|tbd\b|n\/a\b|none\b|add highlights\b|link this section\b|\{\{.*\}\})/.test(value);
}

/**
 * Reads only an explicitly authored public Highlights section. Raw PR body, commits,
 * operational notes and other internal sections are never used as public draft copy.
 */
export function extractCuratedReleaseHighlights(body: unknown): string[] {
  if (typeof body !== "string" || body.length > MAX_RELEASE_BODY_CHARS) return [];
  const lines = body.replace(/\r\n?/g, "\n").split("\n");
  const sections: string[][] = [];
  let active: string[] | null = null;
  let inCodeBlock = false;
  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      inCodeBlock = !inCodeBlock;
      continue;
    }
    if (inCodeBlock) continue;
    const heading = /^##\s+(.+?)\s*#*\s*$/.exec(line);
    if (heading) {
      active = /^(?:highlights|user-facing changes|included changes)$/i.test(heading[1] ?? "")
        ? []
        : null;
      if (active) sections.push(active);
    } else if (active) {
      active.push(line);
    }
  }

  const seen = new Set<string>();
  const result: string[] = [];
  for (const section of sections) {
    const linesSeen = new Set<string>();
    const cleaned = section
      .filter((line) => !/^\s*```/.test(line))
      .map((line) => line.replace(/<[^>]*>/g, "").trimEnd())
      .filter((line) => {
        if (!line.trim()) return true;
        if (isPlaceholder(line)) return false;
        const key = line.trim().toLowerCase().replace(/\s+/g, " ");
        if (linesSeen.has(key)) return false;
        linesSeen.add(key);
        return true;
      })
      .join("\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
    if (!cleaned || isPlaceholder(cleaned) || cleaned.length > MAX_CURATED_FRAGMENT_CHARS) continue;
    const key = cleaned.toLowerCase().replace(/\s+/g, " ");
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(cleaned);
  }
  return result;
}

export type GitHubResponse = { status: number; data: unknown };
export type GitHubFetch = (url: string) => Promise<GitHubResponse>;

class ReleaseNoteGitHubSourceError extends Error {
  constructor(message: string) { super(message); this.name = "ReleaseNoteGitHubSourceError"; }
}

/** Requires a successful HTTP response before returning an external source record. */
async function githubRequest(fetchImpl: GitHubFetch, url: string): Promise<GitHubResponse> {
  const response = await fetchImpl(url);
  if (response.status === 200) return response;
  throw new ReleaseNoteGitHubSourceError(`GitHub release source returned HTTP ${response.status}.`);
}

/** Fetches the public GitHub API without credentials and with bounded response and time limits. */
const defaultGitHubFetch: GitHubFetch = async (url) => {
  const response = await axios.get<unknown>(url, {
    headers: {
      accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28",
      "user-agent": "Dusk-Release-Notes/1.0",
    },
    timeout: 8_000,
    maxContentLength: MAX_GITHUB_RESPONSE_CHARS,
    maxBodyLength: MAX_GITHUB_RESPONSE_CHARS,
    validateStatus: () => true,
  });
  return { status: response.status, data: response.data };
};

/** Verifies that this exact run attempt completed the release job and promoted-revision step. */
async function automaticDeploymentAttemptSucceeded(
  activation: VerifiedAutomaticDeployment,
  fetchImpl: GitHubFetch,
): Promise<boolean> {
  const url = `https://api.github.com/repos/${RELEASE_NOTE_GITHUB_REPOSITORY}/actions/runs/${activation.workflowRunId}/attempts/${activation.workflowRunAttempt}/jobs?per_page=100`;
  const response = await githubRequest(fetchImpl, url);
  const payload = record(response.data);
  if (!payload || !Array.isArray(payload.jobs) || payload.jobs.length > 100 ||
      !Number.isSafeInteger(payload.total_count) || Number(payload.total_count) !== payload.jobs.length) {
    throw new ReleaseNoteGitHubSourceError("GitHub release source job listing was incomplete.");
  }
  const releaseJobs = payload.jobs.map(record).filter((job): job is Record<string, unknown> => job !== null && job.name === "release");
  if (releaseJobs.length !== 1) throw new ReleaseNoteGitHubSourceError("GitHub release source did not contain exactly one release job.");
  const job = releaseJobs[0];
  if (String(job.run_id) !== activation.workflowRunId || job.run_attempt !== activation.workflowRunAttempt ||
      typeof job.head_sha !== "string" || job.head_sha.toLowerCase() !== activation.productionSha ||
      !Array.isArray(job.steps) || job.steps.length > 100) {
    throw new ReleaseNoteGitHubSourceError("GitHub release source job identity was incomplete or contradictory.");
  }
  if (job.status !== "completed" || job.conclusion !== "success") return false;
  const deploySteps = job.steps.map(record).filter((step): step is Record<string, unknown> => step !== null && step.name === "Deploy the promoted revision");
  if (deploySteps.length !== 1) throw new ReleaseNoteGitHubSourceError("GitHub release source did not contain the promoted-revision deployment step.");
  return deploySteps[0]?.status === "completed" && deploySteps[0]?.conclusion === "success";
}

/** Scans the bounded public run history without relying on pagination ordering for completeness. */
export async function fetchVerifiedAutomaticDeploymentRuns(input: {
  after: Date;
  now?: Date;
  knownRunIdentities?: ReadonlySet<string>;
  fetchImpl?: GitHubFetch;
}): Promise<VerifiedAutomaticDeployment[]> {
  if (!Number.isFinite(input.after.getTime())) throw new ReleaseNoteGitHubSourceError("Release source cursor time is invalid.");
  const now = input.now ?? new Date();
  const fetchImpl = input.fetchImpl ?? defaultGitHubFetch;
  const result: VerifiedAutomaticDeployment[] = [];
  for (let page = 1; page <= MAX_WORKFLOW_RUN_PAGES; page += 1) {
    const url = new URL(`https://api.github.com/repos/${RELEASE_NOTE_GITHUB_REPOSITORY}/actions/workflows/auto-deploy-prod.yml/runs`);
    url.searchParams.set("branch", "main");
    url.searchParams.set("event", "push");
    url.searchParams.set("status", "success");
    url.searchParams.set("sort", "updated");
    url.searchParams.set("direction", "desc");
    url.searchParams.set("per_page", "100");
    url.searchParams.set("page", String(page));
    const response = await githubRequest(fetchImpl, url.toString());
    const payload = record(response.data);
    if (!payload || !Array.isArray(payload.workflow_runs) || !Number.isSafeInteger(payload.total_count) || Number(payload.total_count) < 0 || payload.workflow_runs.length > 100) {
      throw new ReleaseNoteGitHubSourceError("GitHub release source run listing was incomplete.");
    }
    if (Number(payload.total_count) > MAX_WORKFLOW_RUN_PAGES * 100) {
      throw new ReleaseNoteGitHubSourceError("GitHub release source history exceeded the bounded scan; reconciliation is required.");
    }
    if (payload.workflow_runs.length === 0 && page * 100 < Number(payload.total_count)) {
      throw new ReleaseNoteGitHubSourceError("GitHub release source run listing ended before the reported history.");
    }
    for (const rawRun of payload.workflow_runs) {
      const run = record(rawRun);
      if (!run) throw new ReleaseNoteGitHubSourceError("GitHub release source workflow evidence was malformed.");
      if (run.status !== "completed" || run.conclusion !== "success") continue;
      const activation = parseVerifiedAutomaticDeploymentRun(rawRun);
      if (!activation) throw new ReleaseNoteGitHubSourceError("GitHub release source workflow evidence was incomplete or contradictory.");
      if (activation.verifiedAt > now) throw new ReleaseNoteGitHubSourceError("GitHub release source reported a future completion time.");
      const identity = `${activation.workflowRunId}:${activation.workflowRunAttempt}`;
      if (input.knownRunIdentities?.has(identity) || activation.verifiedAt <= input.after) continue;
      if (await automaticDeploymentAttemptSucceeded(activation, fetchImpl)) result.push(activation);
    }
    if (page * 100 >= Number(payload.total_count)) return result;
  }
  throw new ReleaseNoteGitHubSourceError("GitHub release source history exceeded the bounded scan; reconciliation is required.");
}

/** Reads only curated Highlights from a merged main PR linked to this exact deployed SHA. */
export async function fetchCuratedReleaseHighlightsForDeployment(
  productionSha: string,
  fetchImpl: GitHubFetch = defaultGitHubFetch,
): Promise<string[]> {
  if (!SHA_RE.test(productionSha)) throw new ReleaseNoteGitHubSourceError("Production release SHA is malformed.");
  const url = `https://api.github.com/repos/${RELEASE_NOTE_GITHUB_REPOSITORY}/commits/${productionSha.toLowerCase()}/pulls?per_page=100`;
  const response = await fetchImpl(url);
  if (response.status === 404) return [];
  if (response.status !== 200) throw new ReleaseNoteGitHubSourceError(`GitHub release source returned HTTP ${response.status}.`);
  const payload = response.data;
  if (!Array.isArray(payload) || payload.length > 100) throw new ReleaseNoteGitHubSourceError("GitHub release source pull request listing was incomplete.");
  const highlights: string[] = [];
  const seen = new Set<string>();
  for (const item of payload) {
    const pr = record(item);
    if (!pr || typeof pr.number !== "number" || !Number.isSafeInteger(pr.number)) {
      throw new ReleaseNoteGitHubSourceError("GitHub release source pull request evidence was malformed.");
    }
    const base = record(pr.base);
    if (pr.merge_commit_sha !== productionSha.toLowerCase() || base?.ref !== "main" || typeof pr.merged_at !== "string") continue;
    if (pr.html_url !== `https://github.com/${RELEASE_NOTE_GITHUB_REPOSITORY}/pull/${pr.number}`) {
      throw new ReleaseNoteGitHubSourceError("GitHub release source pull request URL did not match the repository.");
    }
    for (const highlight of extractCuratedReleaseHighlights(pr.body)) {
      const key = highlight.toLowerCase().replace(/\s+/g, " ");
      if (seen.has(key)) continue;
      seen.add(key);
      highlights.push(highlight);
      if (highlights.length >= 20) return highlights;
    }
  }
  return highlights;
}
