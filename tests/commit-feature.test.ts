import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const bash =
  process.platform === "win32"
    ? "C:\\Program Files\\Git\\bin\\bash.exe"
    : "bash";
const publicationFiles = [
  "scripts/commit-feature.sh",
  "scripts/start-feature.sh",
  "scripts/lib/provider.sh",
  "scripts/install-git-hooks.sh",
  ".githooks/pre-commit",
  ".githooks/commit-msg",
];

describe("scripts/commit-feature.sh", () => {
  let root: string;
  let repo: string;
  let origin: string;
  let env: NodeJS.ProcessEnv;

  const git = (...args: string[]) =>
    execFileSync("git", ["-C", repo, ...args], {
      env,
      encoding: "utf8",
      stdio: "pipe",
    }).trim();

  const write = (path: string, content: string) =>
    writeFileSync(join(repo, path), content);

  const bare = (...args: string[]) =>
    execFileSync("git", ["-C", origin, ...args], {
      env,
      encoding: "utf8",
      stdio: "pipe",
    }).trim();

  const gitPath = (name: string, cwd = repo) =>
    resolve(
      cwd,
      execFileSync("git", ["-C", cwd, "rev-parse", "--git-path", name], {
        env,
        encoding: "utf8",
      }).trim(),
    );

  const hook = (name: string, script: string) => {
    const path = join(origin, "hooks", name);
    writeFileSync(path, `#!/bin/sh\n${script}\n`);
    chmodSync(path, 0o755);
  };

  // A bare repository that records push options and answers like GitLab.
  const fakeGitLab = (createMergeRequest = true) => {
    bare("config", "receive.advertisePushOptions", "true");
    hook(
      "post-receive",
      [
        "i=0",
        ': > push-options',
        'while [ "$i" -lt "${GIT_PUSH_OPTION_COUNT:-0}" ]; do',
        '  printenv "GIT_PUSH_OPTION_$i" >> push-options',
        "  i=$((i+1))",
        "done",
        createMergeRequest
          ? [
              "read -r old new ref",
              'git update-ref refs/merge-requests/1/head "$new"',
              'echo "View merge request: https://gitlab.test/x/y/-/merge_requests/1"',
            ].join("\n")
          : 'echo "WARNINGS: Error creating merge request"',
      ].join("\n"),
    );
  };

  const pushOptions = () =>
    readFileSync(join(origin, "push-options"), "utf8").split("\n");

  const stageChange = (content = "changed\n", subject?: string) => {
    write("tracked.txt", content);
    git("add", "--", "tracked.txt");
    if (subject) writeFileSync(gitPath("AI_COMMIT_MSG"), `${subject}\n`);
  };

  const commitCount = () => Number(git("rev-list", "--count", "dev..HEAD"));

  const advanceDev = (path: string, content: string) => {
    const other = join(root, "other");
    execFileSync("git", ["clone", "-q", "--branch", "dev", origin, other], {
      env,
      stdio: "pipe",
    });
    writeFileSync(join(other, path), content);
    for (const args of [
      ["add", "--", path],
      ["commit", "-q", "-m", "feat(test): advance dev"],
      ["push", "-q", "origin", "dev"],
    ]) {
      execFileSync("git", ["-C", other, ...args], { env, stdio: "pipe" });
    }
  };

  // The exported function replaces the GitHub CLI so no test can reach GitHub.
  const publish = (cwd = repo, script = "scripts/commit-feature.sh") => {
    const result = spawnSync(
      bash,
      ["-c", `gh() { return 1; }; export -f gh; exec bash ${script}`],
      { cwd, env, encoding: "utf8" },
    );
    return {
      status: result.status,
      output: `${result.stdout}${result.stderr}`,
    };
  };

  // Real Git traffic stays on the local bare fixture. Only the GitHub URL
  // reported by git and the CLI's PR metadata are simulated.
  const publishGitHub = (args: string, options: Record<string, string> = {}) => {
    git("config", "clashcookies.provider", "github");
    const ghLog = join(root, "gh-log");
    const result = spawnSync(bash, ["-c", [
      'git() { if [ "$*" = "remote get-url --all origin" ]; then printf "%s\\n" "$TEST_FETCH_URL"; elif [ "$*" = "remote get-url --push --all origin" ]; then printf "%s\\n" "$TEST_PUSH_URL"; else command git "$@"; fi; }',
      'gh() { printf "%s\\n" "$*" >> "$TEST_GH_LOG"; case "$1" in',
      '  api) [ "$2 $3 $4" = "--hostname github.com repos/example/repo/pulls/42" ] || return 99; [ "$TEST_API_STATUS" = 0 ] || return "$TEST_API_STATUS";',
      '       sha="$(command git ls-remote --refs origin "refs/heads/$TEST_PR_BRANCH" | cut -f 1)";',
      '       printf "%s|%s|%s|%s|%s|%s|%s\\n" "$TEST_PR_NUMBER" "$TEST_PR_STATE" "$TEST_BASE_REPO" "$TEST_PR_BASE" "$TEST_HEAD_REPO" "$TEST_PR_BRANCH" "${TEST_PR_SHA:-$sha}"; return 0;;',
      '  pr) case "$2" in view) return 1;; edit|create) return 0;; esac;;',
      'esac; return 99; }',
      'export -f git gh',
      `exec bash scripts/commit-feature.sh ${args}`,
    ].join("\n")], {
      cwd: repo,
      env: {
        ...env,
        TEST_FETCH_URL: "https://github.com/Example/Repo.git",
        TEST_PUSH_URL: "git@github.com:example/repo.git",
        TEST_GH_LOG: ghLog,
        TEST_PR_NUMBER: "42",
        TEST_PR_STATE: "open",
        TEST_PR_BASE: "dev",
        TEST_PR_BRANCH: "feature/test",
        TEST_BASE_REPO: "example/repo",
        TEST_HEAD_REPO: "example/repo",
        TEST_API_STATUS: "0",
        ...options,
      },
      encoding: "utf8",
    });
    return {
      status: result.status,
      output: `${result.stdout}${result.stderr}`,
      ghLog: existsSync(ghLog) ? readFileSync(ghLog, "utf8") : "",
    };
  };

  const expectRefused = (path: string) => {
    const head = git("rev-parse", "HEAD");
    const index = git("diff", "--cached", "--name-status");

    const result = publish();

    expect(result.status).not.toBe(0);
    expect(result.output).toContain("Refusing to publish");
    expect(result.output).toContain(path);
    expect(git("rev-parse", "HEAD")).toBe(head);
    expect(git("diff", "--cached", "--name-status")).toBe(index);
    expect(git("ls-remote", "origin", "refs/heads/feature/test")).toBe("");
  };

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "clashcookies-commit-feature-"));
    repo = join(root, "repo");
    origin = join(root, "origin.git");
    const globalConfig = join(root, "gitconfig");
    writeFileSync(
      globalConfig,
      "[user]\n\tname = Publication Test\n\temail = publication-test@example.invalid\n[core]\n\tautocrlf = false\n",
    );
    env = {
      ...process.env,
      GIT_CONFIG_GLOBAL: globalConfig,
      GIT_CONFIG_NOSYSTEM: "1",
    };

    execFileSync("git", ["init", "-q", "--bare", origin], { env });
    execFileSync("git", ["init", "-q", repo], { env });
    for (const file of publicationFiles) {
      mkdirSync(dirname(join(repo, file)), { recursive: true });
      copyFileSync(join(process.cwd(), file), join(repo, file));
      chmodSync(join(repo, file), 0o755);
    }
    write("tracked.txt", "initial\n");
    write("removed.txt", "initial\n");
    git("add", "-A");
    git("commit", "-q", "-m", "chore(test): initialize fixture");
    git("branch", "-M", "dev");
    git("remote", "add", "origin", origin);
    git("config", "clashcookies.provider", "gitlab");
    git("push", "-q", "-u", "origin", "dev");
    fakeGitLab();
    git("switch", "-q", "-c", "feature/test");
    writeFileSync(
      join(repo, ".git", "AI_COMMIT_MSG"),
      "fix(test): publish staged change\n",
    );
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("refuses an untracked file beside a staged change", () => {
    write("tracked.txt", "changed\n");
    git("add", "--", "tracked.txt");
    write("operator-notes.txt", "local only\n");

    expectRefused("operator-notes.txt");
  });

  it("refuses an untracked file even when Git status is configured to hide it", () => {
    git("config", "status.showUntrackedFiles", "no");
    write("tracked.txt", "changed\n");
    git("add", "--", "tracked.txt");
    write("operator-notes.txt", "local only\n");

    expectRefused("operator-notes.txt");
  });

  it("refuses an unstaged modification", () => {
    write("new.txt", "intended\n");
    git("add", "--", "new.txt");
    write("tracked.txt", "unrelated\n");

    expectRefused("tracked.txt");
  });

  it("refuses a partially staged file", () => {
    write("tracked.txt", "staged\n");
    git("add", "--", "tracked.txt");
    write("tracked.txt", "staged then edited\n");

    expectRefused("tracked.txt");
  });

  it("refuses an unstaged deletion", () => {
    write("tracked.txt", "changed\n");
    git("add", "--", "tracked.txt");
    unlinkSync(join(repo, "removed.txt"));

    expectRefused("removed.txt");
  });

  it("reports no changes on a clean tree", () => {
    const result = publish();

    expect(result.status).not.toBe(0);
    expect(result.output).toContain("No changes to commit.");
  });

  it("commits and pushes exactly the staged changes, leaving excluded files local", () => {
    write(join(".git", "info", "exclude"), "local-only.txt\n");
    write("local-only.txt", "never published\n");
    write("tracked.txt", "changed\n");
    write("new.txt", "intended\n");
    unlinkSync(join(repo, "removed.txt"));
    git("add", "--", "tracked.txt", "new.txt", "removed.txt");

    const result = publish();

    expect(result.status, result.output).toBe(0);
    expect(
      git("show", "--name-status", "--pretty=format:", "HEAD")
        .split("\n")
        .sort(),
    ).toEqual(["A\tnew.txt", "D\tremoved.txt", "M\ttracked.txt"]);
    expect(git("ls-remote", "origin", "refs/heads/feature/test")).toContain(
      git("rev-parse", "HEAD"),
    );
  });

  it("creates a merge request into dev with the title and multiline description", () => {
    stageChange();
    writeFileSync(
      gitPath("AI_PR_BODY_CUSTOM.md"),
      "## Problem\r\n\r\nQuotes \"kept\", dash \u2014 and 100% literal.\r\n",
    );

    const result = publish();

    expect(result.status, result.output).toBe(0);
    expect(result.output).toContain("/-/merge_requests/1");
    const options = pushOptions();
    expect(options).toContain("merge_request.create");
    expect(options).toContain("merge_request.target=dev");
    expect(options).toContain(
      "merge_request.title=fix(test): publish staged change",
    );
    expect(
      options.find((o) => o.startsWith("merge_request.description=")),
    ).toContain(
      "## Problem\\n\\nQuotes \"kept\", dash \u2014 and 100% literal.\\n",
    );
    for (const name of ["AI_COMMIT_MSG", "AI_PR_BODY_CUSTOM.md"]) {
      expect(existsSync(gitPath(name))).toBe(false);
      expect(existsSync(gitPath(`${name}.published`))).toBe(true);
    }
  });

  it("updates the same merge request without renaming it on a follow-up", () => {
    stageChange();
    expect(publish().status).toBe(0);
    stageChange("again\n", "fix(test): follow up");

    const result = publish();

    expect(result.status, result.output).toBe(0);
    expect(commitCount()).toBe(2);
    expect(pushOptions().join("\n")).not.toContain("merge_request.title=");
    expect(pushOptions().join("\n")).not.toContain(
      "merge_request.description=",
    );
  });

  it("does not claim to send a description edited without a new commit", () => {
    stageChange();
    expect(publish().status).toBe(0);
    writeFileSync(gitPath("AI_PR_BODY_CUSTOM.md"), "Corrected text\n");

    const result = publish();

    expect(result.output).toContain("description was NOT sent");
    expect(existsSync(gitPath("AI_PR_BODY_CUSTOM.md"))).toBe(true);
  });

  it("retries a rejected push without creating a second commit", () => {
    hook("pre-receive", "exit 1");
    stageChange();
    expect(publish().status).toBe(1);
    expect(commitCount()).toBe(1);
    rmSync(join(origin, "hooks", "pre-receive"));

    const result = publish();

    expect(result.status, result.output).toBe(0);
    expect(commitCount()).toBe(1);
    expect(pushOptions()).toContain(
      "merge_request.title=fix(test): publish staged change",
    );
  });

  it("reports where to open the merge request when the push succeeded without one", () => {
    fakeGitLab(false);
    stageChange();
    expect(publish().status).toBe(1);

    const rerun = publish();

    expect(rerun.status).toBe(1);
    expect(rerun.output).toContain("merge_requests/new?");
    expect(commitCount()).toBe(1);
    expect(existsSync(gitPath("AI_COMMIT_MSG"))).toBe(true);
  });

  it("keeps the local commit when origin cannot be fetched", () => {
    git("remote", "set-url", "origin", join(root, "missing.git"));
    stageChange();

    const result = publish();

    expect(result.status).toBe(1);
    expect(result.output).toContain("Could not fetch origin/dev");
    expect(commitCount()).toBe(1);
  });

  it("commits while dev has advanced, merges it, and waits for revalidation", () => {
    advanceDev("upstream.txt", "new on dev\n");
    stageChange();

    const merged = publish();

    expect(merged.status, merged.output).toBe(3);
    expect(merged.output).toContain("NOT published");
    expect(git("ls-remote", "origin", "refs/heads/feature/test")).toBe("");

    const published = publish();

    expect(published.status, published.output).toBe(0);
    expect(git("ls-remote", "origin", "refs/heads/feature/test")).toContain(
      git("rev-parse", "HEAD"),
    );
  });

  it("aborts a conflicting merge and keeps the local commit", () => {
    advanceDev("tracked.txt", "conflicting\n");
    stageChange();

    const result = publish();

    expect(result.status).toBe(1);
    expect(result.output).toContain("conflicts");
    expect(git("status", "--porcelain")).toBe("");
    expect(commitCount()).toBe(1);
    expect(git("show", "HEAD:tracked.txt")).toBe("changed");
  });

  it("refuses to publish from dev", () => {
    git("switch", "-q", "dev");

    const result = publish();

    expect(result.status).toBe(1);
    expect(result.output).toContain("Publish from a feature branch");
  });

  it("detects GitHub as the publication provider from origin", () => {
    git("config", "--unset", "clashcookies.provider");
    git("remote", "set-url", "origin", "https://github.com/example/repo.git");

    const result = execFileSync("bash", ["-c", ". scripts/lib/provider.sh; provider_name"], {
      cwd: repo,
      env,
      encoding: "utf8",
    });

    expect(result.trim()).toBe("github");
    expect(commitCount()).toBe(0);
  });

  it("publishes a fast-forward to the verified GitHub PR and never creates one", () => {
    git("push", "-q", "origin", "feature/test");
    stageChange();
    writeFileSync(gitPath("AI_PR_BODY_CUSTOM.md"), "New validation evidence\n");

    const result = publishGitHub("--existing-pr 42");

    expect(result.status, result.output).toBe(0);
    expect(result.output).toContain("https://github.com/example/repo/pull/42");
    expect(bare("rev-parse", "refs/heads/feature/test")).toBe(git("rev-parse", "HEAD"));
    expect(result.ghLog).toContain("pr edit 42 --repo github.com/example/repo");
    expect(result.ghLog).not.toMatch(/pr create|pr view/);
  });

  it.each([
    ["different source branch", { TEST_PR_BRANCH: "feature/original", TEST_PR_SHA: "a".repeat(40) }],
    ["missing PR or unavailable API", { TEST_API_STATUS: "1" }],
    ["wrong PR number", { TEST_PR_NUMBER: "41" }],
    ["closed PR", { TEST_PR_STATE: "closed" }],
    ["wrong target", { TEST_PR_BASE: "main" }],
    ["wrong base repository", { TEST_BASE_REPO: "other/repo" }],
    ["fork source", { TEST_HEAD_REPO: "other/repo" }],
    ["stale PR head", { TEST_PR_SHA: "a".repeat(40) }],
    ["different push repository", { TEST_PUSH_URL: "https://github.com/other/repo.git" }],
  ] satisfies [string, Record<string, string>][])("refuses %s before any local or remote publication write", (_label, options) => {
    git("push", "-q", "origin", "feature/test");
    const head = git("rev-parse", "HEAD");
    const localDev = git("rev-parse", "origin/dev");
    advanceDev("upstream.txt", "new on dev\n");
    stageChange();

    const result = publishGitHub("--existing-pr 42", options);

    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain("Refusing to publish existing PR #42");
    expect(result.ghLog).not.toMatch(/pr (create|edit|view)/);
    expect(git("rev-parse", "HEAD")).toBe(head);
    expect(git("rev-parse", "origin/dev")).toBe(localDev);
    expect(bare("rev-parse", "refs/heads/feature/test")).toBe(head);
    expect(git("diff", "--cached", "--name-only")).toBe("tracked.txt");
  });

  it("does not recreate a deleted existing source branch", () => {
    const head = git("rev-parse", "HEAD");
    stageChange();

    const result = publishGitHub("--existing-pr 42", { TEST_PR_SHA: head });

    expect(result.status, result.output).toBe(1);
    expect(result.ghLog).not.toMatch(/pr (create|edit)/);
    expect(git("ls-remote", "origin", "refs/heads/feature/test")).toBe("");
  });

  it("still allows a genuine new GitHub PR", () => {
    stageChange();

    const result = publishGitHub("");

    expect(result.status, result.output).toBe(0);
    expect(result.ghLog).toContain("pr create --base dev --head feature/test");
  });

  it("refuses a description that GitLab would run as a quick action", () => {
    stageChange();
    writeFileSync(gitPath("AI_PR_BODY_CUSTOM.md"), "Summary\n/merge\n");

    const result = publish();

    expect(result.status).toBe(1);
    expect(result.output).toContain("quick action");
    expect(git("ls-remote", "origin", "refs/heads/feature/test")).toBe("");
  });

  it("keeps publication files separate in a linked worktree", () => {
    stageChange();
    git("stash", "push", "-q");
    const linked = join(root, "linked");
    git("worktree", "add", "-q", "-b", "feature/linked", linked, "dev");
    writeFileSync(join(linked, "linked.txt"), "linked\n");
    execFileSync("git", ["-C", linked, "add", "--", "linked.txt"], { env });
    writeFileSync(
      gitPath("AI_COMMIT_MSG", linked),
      "feat(test): from the linked worktree\n",
    );

    const result = publish(linked);

    expect(result.status, result.output).toBe(0);
    expect(pushOptions()).toContain(
      "merge_request.title=feat(test): from the linked worktree",
    );
    expect(readFileSync(gitPath("AI_COMMIT_MSG"), "utf8")).toContain(
      "publish staged change",
    );
  });

  it("starts a branch at origin/dev only from an available checkout", () => {
    const start = () =>
      publish(repo, "scripts/start-feature.sh 'next task'");
    write("notes.txt", "local\n");
    expect(start().output).toContain("uncommitted or untracked");
    unlinkSync(join(repo, "notes.txt"));

    stageChange();
    git("commit", "-q", "-m", "fix(test): unpublished");
    expect(start().output).toContain("not on origin");
    git("push", "-q", "origin", "feature/test");
    advanceDev("upstream.txt", "new on dev\n");

    const result = start();

    expect(result.status, result.output).toBe(0);
    expect(git("branch", "--show-current")).toBe("feature/next-task");
    expect(git("rev-parse", "HEAD")).toBe(git("rev-parse", "origin/dev"));
    expect(existsSync(gitPath("AI_COMMIT_MSG"))).toBe(false);
  });
});
