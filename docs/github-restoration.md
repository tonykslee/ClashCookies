# GitHub restoration checkpoint

**Status:** PR [#2412](https://github.com/tonykslee/ClashCookies/pull/2412) merged to GitHub `dev` at `ae3493aa2526be90b427f5a938d8ab9a327db892` on 2026-12-15. No production deployment was performed.
**Reconciled source:** GitLab `dev` at `fafea41c6d81978b8da65c2b55a02b9de0b56adc`.
**GitHub baseline:** `main` at `c11e3760762d9cbec48623ff619496066f6e5b86`.

## Reconciliation

- The GitLab `dev` tip descends directly from the GitHub `main` baseline and is 39 commits ahead. GitHub `main` has no commits absent from that tip. The current Phase 4A local branch is preserved separately at `8c0763b7`; its remote branch was removed during the fetch, but the local ref and commits remain intact.
- GitHub `dev` now contains the reconciled source. PR head `34e3361f3e56e54c068d15d960fb31ca654d082c` passed CI, Real Docker lifecycle, artifact build/attestation/provenance, genuine SSH delivery, retained-artifact offline verification, coordinator groups A-D, and all public lifecycle jobs. The merge-SHA push at `ae3493aa` passed CI and the full Runtime Artifact Round Trip, including final artifact retrieval/validation. The production-candidate handoff skipped as expected for `dev`.
- T1/T2/T3 now use GitHub `origin` and GitLab fetch-only `gitlab`. Their local `dev` refs fast-forwarded to `ae3493aa`; all feature refs and worktrees were retained. T1 still has 16 worktrees/977 local branches and two dirty worktrees with six changed or untracked paths. T3's Unicode WIP at `0149b18e` and backup runbook at `85552293` remain local and unpublished.
- GitLab issues #1 and #3 were moved to GitHub #2413 and #2414 and closed on GitLab with links. GitHub #2414 is complete; #2413 remains open for a real task publication through the restored scripts. Other open GitHub PRs were left intact.
- Tags are unchanged by this task; latest listed release tag is `v3.0.0`.
- The pre-suspension GitHub CI and Runtime Artifact Round Trip workflows remain the baseline. The reconciled PR head and resulting `dev` push both passed those hosted workflows. [PR artifact run](https://github.com/tonykslee/ClashCookies/actions/runs/49541480180) · [dev CI run](https://github.com/tonykslee/ClashCookies/actions/runs/49544019239) · [dev artifact run](https://github.com/tonykslee/ClashCookies/actions/runs/49544019240).
- The manual GitHub production dispatch also succeeded at `c11e3760` on Dec 13. [Deployment run](https://github.com/tonykslee/ClashCookies/actions/runs/49104845883).

## Workflow decision

Keep the existing GitHub `CI`, `Runtime Artifact Round Trip`, and `Deploy Production` workflows as the restoration baseline. They already provide hosted validation, artifact verification, and an owner-dispatched production path; no GitLab runner or production-host build is required. Keep local checks targeted and keep the broad checks on GitHub Actions.

Retain the application and provider-independent work accumulated since the common commit, including runtime shutdown/readiness and reminder reliability changes, CI selection logic, deployment lifecycle corrections, and regression coverage. Keep `.gitlab-ci.yml` and its diagnostics available on GitLab during recovery; do not trigger or port its pipelines as part of cutover.

Discard no application safeguards on this branch. Do not transplant GitLab runner topology, custom runner provisioning, segmented lifecycle DAG, or its runner-specific cache/artifact mechanics into GitHub. Existing GitHub checks already cover the mainline use case. Review extra lifecycle checks only if GitHub CI evidence identifies a concrete uncovered release risk.

The publication helper now detects GitHub from the `origin` push URL by default while preserving GitLab URL detection. This removes the per-clone provider override that would otherwise block the restored workflow.

## Blockers and release path

- The GitHub repository variable `AUTO_DEPLOY_ENABLED` is `true`. The automatic deployment workflow references `SSH_KNOWN_HOSTS`, `DEPLOY_ROUTINE_PRIVATE_KEY`, `DEPLOY_ROUTINE_KEY_ID`, and `DEPLOY_RECEIVER_CONFIG`; these secrets are present by name in the `production-deploy` environment. Secret values and production receiver readiness were not inspected.
- The automatic workflow has not yet been observed deploying: the mainline run at the baseline SHA was skipped. The manual dispatch succeeded at `c11e3760` and remains the recovery route. A draft promotion PR [#2415](https://github.com/tonykslee/ClashCookies/pull/2415) targets `main`; its GitHub CI and Real Docker lifecycle checks pass, and it remains draft/unmerged. The enabled automatic path is not production-verified because backup identity/recovery, receiver readiness, live health/singleton, and resource headroom were not inspected. Obtain explicit owner authorization before any production access or `main` merge.
- A clean-database probe failed on historical migration `20260305010000_currentwar_clantag_pk` (`P3018`: missing `CurrentWar_pkey`). This known bootstrap compatibility work is tracked in [#2216](https://github.com/tonykslee/ClashCookies/issues/2216). The reconciled change adds no Prisma migrations; its exact existing-schema lifecycle rehearsals passed. Production database state remains unknown.
- Both `dev` and `main` rulesets are active. They require a PR, prohibit non-fast-forward updates, and require the GitHub Actions `checks`, `Real Docker lifecycle`, and `Retrieve and validate runtime artifact` contexts. They do not require a reviewer count; owner review and merge approval remain governed by the existing workflow.
- `gh` is authenticated as `tonykslee` with `repo` and `workflow` scopes. PR #2412 was reviewed, passed exact-head required checks, and merged to `dev`; no protected `main` merge or production change was attempted.

Minimum next release path: complete #2415's promotion checks; obtain authorized, current backup/recovery and receiver/runtime readiness evidence; obtain explicit owner approval to merge #2415 to `main`; then verify the exact automatic deployment run, runtime health, and release identity. Keep the manual `Deploy Production` workflow as the approved recovery option. Do not merge `main` or access production without owner authorization.

## Cutover steps

1. Keep GitLab fetchable as a recovery source. Do not delete its server refs or change its runner configuration until a GitHub production release is verified.
2. Completed: publish PR #2412 from `codex/github-restoration`, verify its exact head, and merge into `dev`.
3. Completed: verify GitHub CI and Runtime Artifact Round Trip on the merge SHA `ae3493aa`.
4. Completed: migrate T1/T2/T3 individually. GitHub is pushable `origin`; GitLab is fetch-only `gitlab`. Fast-forward local `dev` only where ancestry was confirmed; preserve all other branches and WIP.
5. Completed: move active GitLab issues #1/#3 to GitHub #2413/#2414 and update canonical GitHub development/release instructions. Keep GitLab refs and recovery history.
6. In progress: run and review the draft promotion PR #2415; do not merge it until the owner authorizes the production release after readiness evidence is supplied.
7. After an authorized `main` merge, verify the exact automatic deployment run and production behavior. Keep the successful manual route available for recovery.
