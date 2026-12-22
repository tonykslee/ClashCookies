# ClashCookies — Canonical AI development workflow

Repository: [`tonykslee/ClashCookies` on GitHub](https://github.com/tonykslee/ClashCookies), remote `origin`; base `dev`; owner workstation Windows CMD at `C:\Projects\ClashCookies>`. GitLab remains a recovery source until a GitHub production release is verified. [Agent entry](../AGENTS.md) governs context routing; [workflow details](ai-development-details.md) supplies binding task-specific procedures, not a second startup document.

## 1. Scope and intent

ChatGPT investigates relevant code, tests, current dev, issues, related branches/PRs and available evidence. Search/reuse existing work. Before overarching feature, remediation or operational work, establish one authoritative GitHub issue using the [template](../.github/ISSUE_TEMPLATE/overarching-task.md); routine questions do not require one. Preserve original owner wording, expected observable outcomes, non-goals, acceptance scenarios, constraints and milestones. Ask only material clarifications; otherwise state assumptions and proceed. Check actual cause, state ownership and affected consumers; prefer smallest complete solution, not a predetermined implementation.

Use one issue/PR for small work; independently scoped slices share a parent with native sub-issues/dependencies where useful (record reciprocal links if unavailable). Read the issue before each handoff, correction and review. Identify issue/slice in prompts, PR and checkpoints. Stop for material expansion, repeated unsuccessful corrections, new subsystems, conflicting contracts or missing authorization/evidence; obtain owner agreement before expanding scope. Track unrelated work separately.

## 2. Existing role and publication boundaries

- For Git provider operations (issues, pull requests, repository metadata, and CI evidence), use the authenticated provider CLI/API before browser control. Browser interaction is a last resort, requires a concrete capability or authentication limitation, and requires the owner's explicit authorization for that specific browser action; record both the reason and authorization. If CLI/API access is unavailable, prefer asking the owner to perform a simple UI action over costly agent-driven browser navigation.
- ChatGPT investigates, scopes, writes one focused task, independently reviews actual PR diff and CI, and diagnoses failures. Ordinary feature requests do not authorize ChatGPT to edit code or create feature branches/PRs directly.
- The owner or the assigned coding agent creates new feature branches with `bash ./scripts/start-feature.sh "description"` in an available development slot; it refuses uncommitted, untracked or unpublished work and branches from the freshly fetched `origin/dev`. Reuse existing branches/PRs. The slots are three independent clones: T1 `C:\Projects\ClashCookies`, T2 `C:\Projects\ClashCookies2`, T3 `C:\Projects\ClashCookies3`, one active agent session each. Read [details: branch freshness and CMD](ai-development-details.md) before branch/publication actions.
- Assigned coding agent implements/tests/publishes the scoped slice; preserve local worktrees, existing hooks and scripts. Prepare `AI_COMMIT_MSG` (Conventional Commit) and a substantive `AI_PR_BODY_CUSTOM.md`, at the paths printed by `git rev-parse --git-path <name>`, (problem, solution, scope, tests, risks, screenshots where relevant). Every coding agent (Codex, Claude Code or other) first stages each intended file by path (`git add -- <path>`) and reviews `git diff --cached`; never use `git add -A`, `git add .` or `git commit -a`. The helper commits only the staged changes and refuses untracked or unstaged files; do not delete, discard or stage unrelated work to satisfy it. Publish automatically via the single CMD line:
  
  `bash ./scripts/commit-feature.sh`
  
  For an existing GitHub PR (including review corrections and integration retries), use `bash ./scripts/commit-feature.sh --existing-pr NUMBER` from its original source branch. Never use the unguarded form to update an existing PR.

  It commits, integrates the latest `origin/dev`, pushes and creates or updates the GitHub pull request. Exit code 3 means `origin/dev` was merged into the branch and nothing was published: rerun the affected validation, then run it again. Read details for freshness, publication verification and partial failure. Default immediate return after verified publication: PR URL, exact SHA, targeted results, limitations, CI status. No separate publication approval; local-only mode available.
- ChatGPT independently reviews actual GitHub PR diff, affected behavior, regression coverage, permissions, screenshots, review threads, mergeability and exact-head required CI. AI agents must not poll CI; use owner-provided status or provider notifications, and make at most one authenticated point-in-time status read when the task requires it. Correct on the same PR and re-review amended head. Diagnose real logs, not summaries. Never use superseded CI as evidence.
- Code/schema/runtime/infrastructure merges require explicit owner approval after review and green exact-head required CI; recheck before merge. Never commit directly to dev/main. Docs-only PRs covering documentation, policy, roadmap, history and progress retain standing approval to merge to dev after exact diff, consistency, required CI, mergeability and review checks. No unrelated code tests for docs-only changes.
- GitHub Issues is the backlog; ChatGPT may manage issue metadata under existing standing authorization. Preserve legacy FB identifiers, links and verified status; no duplicate backlog. See details for issue and checkpoint rules.

### Parallel integration and merger handoff

- **One related spec, one integration branch.** Use `/to-tickets` to identify dependencies. Give each ready ticket an isolated checkout/branch and use `/tdd` where applicable. One designated merger integrates passing slices serially onto the shared feature integration branch as they finish, so dependent tickets can start against the latest integrated work. Review the combined result with `/code-review` and publish one PR to protected `dev`. Do not push directly to `dev`.
- **Independent fixes stay independent.** Publish and land each ready standalone PR promptly through its ordinary `dev` review and checks. If several compatible, already-open PRs are backed up, the merger can combine signed-off heads in one integration PR. Preserve their commit ancestry, review and verify the exact combined result against current `dev`, and let the required CI run once on that combined candidate rather than refreshing every unchanged source PR. A revised source or conflict resolution needs review of what changed. This is backlog recovery, not the default for unrelated work.
- **One coordinator/merger per active queue.** Keep the same session while the work is in flight; hand off through the [merger checkpoint](ai-development-details.md#merger-handoff-checkpoint) if it cannot continue. Record specific blockers and move on with independent ready work. Use GitHub native auto-merge only within the approval for that exact candidate and with existing required checks and protections intact. A changed head or base needs revalidation; never bypass a failing gate or promote/deploy as part of this role.

## 3. Verification and completion

### Evidence-driven completion

- Before implementation, write observable acceptance criteria and expected outcomes in the issue/task. Identify the consumer (for example, a Discord interaction, persisted state, scheduled delivery or deployment gate) and the evidence that can demonstrate the outcome.
- Verify from the consumer's perspective using the smallest reliable scenario: prefer reusable fixtures, simulated Discord interactions and isolated integration environments. Link the acceptance criterion to existing test or verification scenario names as work proceeds; do not create a second feature catalog.
- Passing tests, successful CI and MR publication are evidence about those checks only. They do not by themselves prove that the requested behavior works. For consequential bug fixes, where practical, show the regression test fails against the original defective behavior and passes after the fix; record limitations when reproducing the original is unsafe or impractical.
- Report each test command with its scope and observed counts: `focused — 7 passed, 0 failed, 0 skipped (1 run)`. Say `skips unreported` when the runner gives no skip count. For repeats, state the run count and per-run outcome (or list differing runs); never count repeats as additional unique tests. Label deliberate negative-control failures `expected failures`, give expected and observed counts, and report the restored/follow-up pass separately. Call a run a full-repository suite only when it selected all repository tests; report hosted GitHub Actions CI separately by workflow/check, outcome and exact head.
- Report work as **implemented**, **verified**, **pending verification** or **blocked**, with the evidence or missing dependency. Keep those states distinct from merged, deployed and production-verified.
- Match review and verification to risk: low risk uses implementation plus targeted checks; medium risk adds an independent review when complexity, uncertainty or regression risk warrants it; high risk uses independent review and appropriate integration evidence. Fresh review context can help; multiple agents/models are not a default requirement. Live Discord or production evidence is reserved for behavior that isolated evidence cannot adequately establish and still requires existing authorization.
- Run targeted checks during development and broader validation at the integration/release boundary. Reuse results only for identical code and validation inputs; avoid duplicate CI. AI agents must not monitor or repeatedly poll CI. Preserve existing resource, budget and merge gates.
- Deployment lifecycle changes that affect retained artifacts, activation journals, runtime recovery, rollback, or migration compatibility require exact-head named results from the applicable GitHub Actions lifecycle and artifact checks. Broad suites that report gated skips do not establish these scenarios. Ordinary application PRs use the lighter profile.
- When a meaningful failure occurs, record its root cause, correct it, and decide whether a reusable deterministic check would prevent recurrence. Prefer extending existing tests, scripts or guards over adding instructions; keep checks focused and proportionate, and add or track one when its reliability benefit justifies the maintenance and runtime cost. Keep requirements that cannot reasonably be automated documented.

GitHub Actions validates feature PRs against the current target commit and validates integrated `dev`, promotion PRs and `main`. Require successful exact-head Actions checks and a current target before merging. GitHub-hosted runners handle integration validation and artifact builds; local checks stay targeted. No permanent desktop runner or production-host build is required. See the [GitHub restoration checkpoint](github-restoration.md) for cutover evidence and blockers.

Before publication, run targeted changed/affected behavior and failure-path regression tests, applicable TypeScript typecheck, changed-file lint and diff checks. Full test/lint/build belongs to CI unless risk or owner request warrants broader local validation. High-risk paths need applicable focused integration, existing-schema migration and recovery evidence; see details validation section. Reproduce material defects before/after where feasible; explain limitations. Never weaken assertions, skip required checks or mask failures. Verify original acceptance scenarios, not only technical implementation. For user-visible changes, follow showcase/screenshot requirements in details and update command/help/permissions references per standards.

Record exact head, tests, CI, satisfied criteria, blockers and next action in issue comments; update checkboxes only with evidence. Reconcile shipped roadmap/history after merges. Distinguish implementation, merge, deployment and operational verification; close overarching issue only when agreed criteria are verified or owner explicitly cancels.

## 4. Release and access

Features merged to dev must be production-ready. Separate owner approval for dev → main (candidate only) and production activation through the existing procedure. [Deployment](deployment.md) and applicable runbooks govern operational steps; no replacement infrastructure. Do not assume live staging, VM, SSH, DB, local filesystem or credentials. Authorization never expands with agent autonomy. No production mutations, migration, backup/timer, issuance, fulfillment or deployment without applicable explicit approval. Read details operations/economy sections when relevant.

## 5. Efficiency and maintenance

Read relevant sections only, reuse verified evidence within its revision, expand for affected dependencies and risk. Keep prompts and reviews concise; don't repeat entire policy in each handoff. Prefer executable safeguards over accumulating instructions. Use existing usage reports where available, track correction cycles and first-pass acceptance, and respect budget constraints. Store domain rules in their authoritative sources and historical evidence separately. No redundant policy copies or new approval gates.

### Resume handoff

Use this short template when handing work back or resuming it:

```text
Checkout: <path/worktree>; branch <branch>; base <base SHA>; current HEAD <SHA>
Issue/PR: <link or number>; PR state/target <state> / <branch>
Verified: <acceptance criteria and checks, with exact SHA and outcomes>
Next: <one concrete action>; blockers/owner decision needed: <none or details>
```

Optional example from the [SK1 pilot #2480](https://github.com/tonykslee/ClashCookies/pull/2480), at tested head `9a1606b67344f56e481de82f75c8d043e4c71210` (the skill was later renamed; see the [current `verify` skill](../.agents/skills/verify/SKILL.md)):

> **Skills / entry point:** `verify-dusk`, explicitly invoked as `/verify-dusk` in Claude Code. **Outcome:** PASS; verify ran the complete guarded PostgreSQL harness, whose named war-archive scenario reported 2 cases and 0 skipped, with harness exit 0 and disposable cluster removed. The separately checked row-lock negative control had 2 concurrency cases; both were expected to fail without the lock, and the result checker confirmed those failures were specifically the blocking assertions. One reconstructed manual-prompt comparison also passed (185 s / 16 turns versus 98 s / 7 turns for the skill run). **First-pass evidence:** the manual-prompt run rebuilt database provisioning instead of using the harness; the skill run used the harness. Per-run correction counts were not recorded. **Unknown:** Codex model invocation and token/spend totals were not verified; the account usage limit blocked model runs until Dec 22.

> **Optional direct read:** if the skill registry does not find this skill in a nested checkout, read `.agents/skills/verify/SKILL.md` from the repository root.

### SK1 skills update

The full [Stage C SK1 list and decisions](https://app.notion.com/p/43819d6c5495810885bbccf8e344909a) remains the roadmap. This PR adds the `verify` rename; Pocock `tdd`, `code-review`, `grill-me`, `grilling`, `grill-with-docs`, `domain-modeling`, `to-spec`, `to-tickets`, `diagnosing-bugs`, `retro`, `codebase-design` and `prototype`; P-Stack `in-your-own-words`, `create-verification-skill`, `maintain-verification-skill`, `architect`, `recall` and `sharpen`; and this resume template. Deferred candidates and scheduler/work-item trials remain on the SK1 roadmap; this PR does not install external suites or claim that the full list has been audited. See `.agents/skills/UPSTREAM.md` for source pins, overlap choices and deferrals.
