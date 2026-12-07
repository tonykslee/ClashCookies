# ClashCookies — Canonical AI development workflow

Repository: `tonykslee/ClashCookies`; base `dev`; owner workstation Windows CMD at `C:\Projects\ClashCookies>`. Applies across providers. [Agent entry](../AGENTS.md) governs context routing; [workflow details](ai-development-details.md) supplies binding task-specific procedures, not a second startup document.

## 1. Scope and intent

ChatGPT investigates relevant code, tests, current dev, issues, related branches/PRs and available evidence. Search/reuse existing work. Before overarching feature, remediation or operational work, establish one authoritative GitHub issue using the [template](../.github/ISSUE_TEMPLATE/overarching-task.md); routine questions do not require one. Preserve original owner wording, expected observable outcomes, non-goals, acceptance scenarios, constraints and milestones. Ask only material clarifications; otherwise state assumptions and proceed. Check actual cause, state ownership and affected consumers; prefer smallest complete solution, not a predetermined implementation.

Use one issue/PR for small work; independently scoped slices share a parent with native sub-issues/dependencies where useful (record reciprocal links if unavailable). Read the issue before each handoff, correction and review. Identify issue/slice in prompts, PR and checkpoints. Stop for material expansion, repeated unsuccessful corrections, new subsystems, conflicting contracts or missing authorization/evidence; obtain owner agreement before expanding scope. Track unrelated work separately.

## 2. Existing role and publication boundaries

- ChatGPT investigates, scopes, writes one focused task, independently reviews actual PR diff and CI, and diagnoses failures. Ordinary feature requests do not authorize ChatGPT to edit code or create feature branches/PRs directly.
- Owner creates new ordinary feature branches using `bash ./scripts/start-feature.sh "description"` from verified clean current dev; reuse existing branches/PRs. Read [details: branch freshness and CMD](ai-development-details.md) before branch/publication actions.
- Assigned coding agent implements/tests/publishes the scoped slice; preserve local worktrees, existing hooks and scripts. Prepare `.git/AI_COMMIT_MSG` (Conventional Commit) and substantive `.git/AI_PR_BODY_CUSTOM.md` (problem, solution, scope, tests, risks, screenshots where relevant). Publish automatically via the unchanged single CMD line:
  
  `bash ./scripts/commit-feature.sh && gh pr edit --body-file .git/AI_PR_BODY_CUSTOM.md`
  
  Use the verified actual PR number if necessary. Read details for freshness, publication verification, partial failure and optional bounded CI correction rules. Default immediate return after verified publication: PR URL, exact SHA, targeted results, limitations, CI status (pending allowed). No separate publication approval; no autonomous remote CI wait/correction unless explicitly opted in; local-only mode available.
- ChatGPT independently reviews actual GitHub diff, affected behavior, regression coverage, permissions, screenshots, review threads, mergeability and exact-head required CI; review in parallel with CI, correct on same PR and re-review amended head. Diagnose real logs, not summaries. Never use superseded CI as evidence.
- Code/schema/runtime/infrastructure merges require explicit owner approval after review and green exact-head required CI; recheck before merge. Never commit directly to dev/main. Docs-only PRs covering documentation, policy, roadmap, history and progress retain standing approval to merge to dev after exact diff, consistency, required CI, mergeability and review checks. No unrelated code tests for docs-only changes.
- GitHub Issues is the backlog; ChatGPT may manage issue metadata under existing standing authorization. Preserve legacy FB identifiers, links and verified status; no duplicate backlog. See details for issue and checkpoint rules.

## 3. Verification and completion

Before publication, run targeted changed/affected behavior and failure-path regression tests, applicable TypeScript typecheck, changed-file lint and diff checks. Full test/lint/build belongs to CI unless risk or owner request warrants broader local validation. High-risk paths need applicable focused integration, existing-schema migration and recovery evidence; see details validation section. Reproduce material defects before/after where feasible; explain limitations. Never weaken assertions, skip required checks or mask failures. Verify original acceptance scenarios, not only technical implementation. For user-visible changes, follow showcase/screenshot requirements in details and update command/help/permissions references per standards.

Feature PR validation is the authoritative development evidence: it records the PR head, the checkout-tested merge SHA/tree (separate from GitHub's PR `merge_commit_sha` field), trusted workflow/validator inputs, selected profile, and successful run/attempt. A dev merge, ordinary promotion, or main push may reuse that evidence only after independently verifying the exact GitHub run, attempt, repository/base/tree, and workflow/validator bytes fetched at the admitted commit; `workflow_sha` metadata is optional and is not the trust anchor. Missing, stale, failed, skipped, or ambiguous evidence falls back to one fresh applicable validation. Main-only authenticated production artifact generation remains separate and is never reused across events.

Record exact head, tests, CI, satisfied criteria, blockers and next action in issue comments; update checkboxes only with evidence. Reconcile shipped roadmap/history after merges. Distinguish implementation, merge, deployment and operational verification; close overarching issue only when agreed criteria are verified or owner explicitly cancels.

## 4. Release and access

Features merged to dev must be production-ready. Separate owner approval for dev → main (candidate only) and production activation through the existing procedure. [Deployment](deployment.md) and applicable runbooks govern operational steps; no replacement infrastructure. Do not assume live staging, VM, SSH, DB, local filesystem or credentials. Authorization never expands with agent autonomy. No production mutations, migration, backup/timer, issuance, fulfillment or deployment without applicable explicit approval. Read details operations/economy sections when relevant.

## 5. Efficiency and maintenance

Read relevant sections only, reuse verified evidence within its revision, expand for affected dependencies and risk. Keep prompts and reviews concise; don't repeat entire policy in each handoff. Prefer executable safeguards over accumulating instructions. Use existing usage reports where available, track correction cycles and first-pass acceptance, and respect budget constraints. Store domain rules in their authoritative sources and historical evidence separately. No redundant policy copies or new approval gates.
