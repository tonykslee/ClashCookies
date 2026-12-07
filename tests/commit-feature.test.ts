import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const bash =
  process.platform === "win32"
    ? "C:\\Program Files\\Git\\bin\\bash.exe"
    : "bash";
const publicationFiles = [
  "scripts/commit-feature.sh",
  "scripts/install-git-hooks.sh",
  ".githooks/pre-commit",
  ".githooks/commit-msg",
];

describe("scripts/commit-feature.sh staging boundary", () => {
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

  // The exported function replaces the GitHub CLI so no test can reach GitHub.
  const publish = () => {
    const result = spawnSync(
      bash,
      [
        "-c",
        "gh() { return 1; }; export -f gh; exec bash scripts/commit-feature.sh",
      ],
      { cwd: repo, env, encoding: "utf8" },
    );
    return {
      status: result.status,
      output: `${result.stdout}${result.stderr}`,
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
    git("push", "-q", "-u", "origin", "dev");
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
});
