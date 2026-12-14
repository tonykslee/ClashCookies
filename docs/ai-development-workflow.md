# ClashCookies — Canonical AI development workflow

Repository: [`tilo4/ClashCookies` on GitLab](https://gitlab.com/tilo4/ClashCookies), remote `origin`; base `dev`; owner workstation Windows CMD at `C:\Projects\ClashCookies>`. Applies across providers. [Agent entry](../AGENTS.md) governs context routing; [workflow details](ai-development-details.md) supplies binding task-specific procedures, not a second startup document.

## 1. Scope and intent

ChatGPT investigates relevant code, tests, current dev, issues, related branches/PRs and available evidence. Search/reuse existing work. Before overarching feature, remediation or operational work, establish one authoritative GitLab issue using the [template](../.github/ISSUE_TEMPLATE/overarching-task.md); routine questions do not require one. Preserve original owner wording, expected observable outcomes, non-goals, acceptance scenarios, constraints and milestones. Ask only material clarifications; otherwise state assumptions and proceed. Check actual cause, state ownership and affected consumers; prefer smallest complete solution, not a predetermined implementation.

Use one issue/PR for small work; independently scoped slices share a parent with native sub-issues/dependencies where useful (record reciprocal links if unavailable). Read the issue before each handoff, correction and review. Identify issue/slice in prompts, PR and checkpoints. Stop for material expansion, repeated unsuccessful corrections, new subsystems, conflicting contracts or missing authorization/evidence; obtain owner agreement before expanding scope. Track unrelated work separately.

## 2. Existing role and publication boundaries

- ChatGPT investigates, scopes, writes one focused task, independently reviews actual PR diff and CI, and diagnoses failures. Ordinary feature requests do not authorize ChatGPT to edit code or create feature branches/PRs directly.
- The owner or the assigned coding agent creates new feature branches with `bash ./scripts/start-feature.sh "description"` in an available development slot; it refuses uncommitted, untracked or unpublished work and branches from the freshly fetched `origin/dev`. Reuse existing branches/MRs. The slots are three independent clones: T1 `C:\Projects\ClashCookies`, T2 `C:\Projects\ClashCookies2`, T3 `C:\Projects\ClashCookies3`, one active agent session each. Read [details: branch freshness and CMD](ai-development-details.md) before branch/publication actions.
- Assigned coding agent implements/tests/publishes the scoped slice; preserve local worktrees, existing hooks and scripts. Prepare `AI_COMMIT_MSG` (Conventional Commit) and a substantive `AI_PR_BODY_CUSTOM.md`, at the paths printed by `git rev-parse --git-path <name>`, (problem, solution, scope, tests, risks, screenshots where relevant). Every coding agent (Codex, Claude Code or other) first stages each intended file by path (`git add -- <path>`) and reviews `git diff --cached`; never use `git add -A`, `git add .` or `git commit -a`. The helper commits only the staged changes and refuses untracked or unstaged files; do not delete, discard or stage unrelated work to satisfy it. Publish automatically via the single CMD line:
  
  `bash ./scripts/commit-feature.sh`
  
  It commits, integrates the latest `origin/dev`, pushes and creates or updates the GitLab merge request (called "PR" elsewhere in these documents). Exit code 3 means `origin/dev` was merged into the branch and nothing was published: rerun the affected validation, then run it again. Read details for freshness, publication verification and partial failure. Default immediate return after verified publication: MR URL, exact SHA, targeted results, limitations, CI status. No separate publication approval; local-only mode available.
- ChatGPT independently reviews actual GitLab MR diff, affected behavior, regression coverage, permissions, screenshots, review threads, mergeability and exact-head required CI; review in parallel with CI, correct on same PR and re-review amended head. Diagnose real logs, not summaries. Never use superseded CI as evidence.
- Code/schema/runtime/infrastructure merges require explicit owner approval after review and green exact-head required CI; recheck before merge. Never commit directly to dev/main. Docs-only PRs covering documentation, policy, roadmap, history and progress retain standing approval to merge to dev after exact diff, consistency, required CI, mergeability and review checks. No unrelated code tests for docs-only changes.
- GitLab Issues is the backlog; ChatGPT may manage issue metadata under existing standing authorization. Preserve legacy FB identifiers, links and verified status; no duplicate backlog. See details for issue and checkpoint rules.

## 3. Verification and completion

GitLab CI validates feature MRs against the current target commit and validates integrated `dev`, promotion MRs, `main` and protected schedules. Once commissioned, require the applicable successful pipeline and current target before merging. While commissioning, record local commands, results, head SHA, integrated target SHA and actual pipeline status in the MR. See [runner and merge commissioning](ci-cd-plan.md#12-phase-2-record-2026-12-14).

Before publication, run targeted changed/affected behavior and failure-path regression tests, applicable TypeScript typecheck, changed-file lint and diff checks. Full test/lint/build belongs to CI unless risk or owner request warrants broader local validation. High-risk paths need applicable focused integration, existing-schema migration and recovery evidence; see details validation section. Reproduce material defects before/after where feasible; explain limitations. Never weaken assertions, skip required checks or mask failures. Verify original acceptance scenarios, not only technical implementation. For user-visible changes, follow showcase/screenshot requirements in details and update command/help/permissions references per standards.

Record exact head, tests, CI, satisfied criteria, blockers and next action in issue comments; update checkboxes only with evidence. Reconcile shipped roadmap/history after merges. Distinguish implementation, merge, deployment and operational verification; close overarching issue only when agreed criteria are verified or owner explicitly cancels.

## 4. Release and access

Features merged to dev must be production-ready. Separate owner approval for dev → main (candidate only) and production activation through the existing procedure. [Deployment](deployment.md) and applicable runbooks govern operational steps; no replacement infrastructure. Do not assume live staging, VM, SSH, DB, local filesystem or credentials. Authorization never expands with agent autonomy. No production mutations, migration, backup/timer, issuance, fulfillment or deployment without applicable explicit approval. Read details operations/economy sections when relevant.

## 5. Efficiency and maintenance

Read relevant sections only, reuse verified evidence within its revision, expand for affected dependencies and risk. Keep prompts and reviews concise; don't repeat entire policy in each handoff. Prefer executable safeguards over accumulating instructions. Use existing usage reports where available, track correction cycles and first-pass acceptance, and respect budget constraints. Store domain rules in their authoritative sources and historical evidence separately. No redundant policy copies or new approval gates.
